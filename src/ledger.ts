/**
 * Local SQLite delivery ledger.
 *
 * Core is the message store; this ledger keeps only references, processing
 * facts, dedup keys, holds, requests and budget counters. Message bodies are
 * never written here.
 */

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type {
  ActiveHoldView,
  ApprovedPolicyContact,
  BatchState,
  ChatKind,
  ChatMode,
  IncomingRow,
  IncomingState,
  OperatorCommand,
  OutgoingRow,
  OutgoingState,
  RequestState,
} from "./types.ts";
import { DcError } from "./errors.ts";
import { newOpaqueId, newRefSalt } from "./refs.ts";

const SCHEMA_VERSION = "1";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS policy (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  alias TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('operator','peer')),
  core_contact_id INTEGER,
  address TEXT,
  display_name TEXT,
  auth_name TEXT,
  approved_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS policy_active_ref ON policy(ref) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS policy_active_alias ON policy(lower(alias)) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS policy_fingerprint ON policy(fingerprint);

CREATE TABLE IF NOT EXISTS contacts_cache (
  core_contact_id INTEGER PRIMARY KEY,
  ref TEXT,
  fingerprint TEXT,
  address TEXT,
  auth_name TEXT,
  display_name TEXT,
  status TEXT NOT NULL,
  error TEXT,
  resolved_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chats (
  chat_ref TEXT PRIMARY KEY,
  core_chat_id INTEGER NOT NULL UNIQUE,
  generation TEXT NOT NULL,
  name TEXT NOT NULL,
  chat_type TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'addressed' CHECK (mode IN ('observe','addressed','participate')),
  created_at INTEGER NOT NULL,
  last_dispatched_at INTEGER,
  consecutive_peer_wakes INTEGER NOT NULL DEFAULT 0,
  last_reconciled_at INTEGER
);

CREATE TABLE IF NOT EXISTS holds (
  hold_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('profile','chat')),
  chat_ref TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('membership','loop','ledger','workspace','core','owner','baseline')),
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  warned_at INTEGER,
  released_at INTEGER
);
CREATE INDEX IF NOT EXISTS holds_active ON holds(scope, chat_ref) WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS incoming (
  profile_generation TEXT NOT NULL,
  core_msg_id INTEGER NOT NULL,
  chat_ref TEXT NOT NULL,
  core_chat_id INTEGER NOT NULL,
  sender_ref TEXT,
  sender_alias TEXT,
  sender_role TEXT,
  observed_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  batch_id TEXT,
  pi_session_ref TEXT,
  content_digest TEXT,
  message_ts INTEGER,
  received_ts INTEGER,
  parent_ref TEXT,
  injected_at INTEGER,
  turn_completed_at INTEGER,
  PRIMARY KEY (profile_generation, core_msg_id)
);
CREATE INDEX IF NOT EXISTS incoming_state ON incoming(state, chat_ref);
CREATE INDEX IF NOT EXISTS incoming_batch ON incoming(batch_id);
CREATE INDEX IF NOT EXISTS incoming_chat ON incoming(chat_ref, core_msg_id);

CREATE TABLE IF NOT EXISTS batches (
  batch_id TEXT PRIMARY KEY,
  profile_generation TEXT NOT NULL,
  chat_ref TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  message_count INTEGER NOT NULL,
  trigger_kind TEXT NOT NULL,
  pi_session_ref TEXT,
  injected_at INTEGER,
  completed_at INTEGER,
  unanswered INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX IF NOT EXISTS batches_state ON batches(state);

CREATE TABLE IF NOT EXISTS outgoing (
  op_id TEXT PRIMARY KEY,
  tool_call_key TEXT NOT NULL UNIQUE,
  request_key TEXT,
  chat_ref TEXT NOT NULL,
  core_chat_id INTEGER NOT NULL,
  input_digest TEXT NOT NULL,
  request_id TEXT,
  reply_parent_ref TEXT,
  reply_parent_core_id INTEGER,
  core_msg_id INTEGER,
  core_msg_ref TEXT,
  state TEXT NOT NULL,
  core_state INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  accepted_at INTEGER,
  delivered_at INTEGER,
  answered_at INTEGER,
  answer_ref TEXT,
  retry_authorized INTEGER NOT NULL DEFAULT 0,
  batch_id TEXT,
  file_name TEXT,
  file_bytes INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS outgoing_request_key ON outgoing(request_key) WHERE request_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS outgoing_core_msg ON outgoing(core_msg_id);
CREATE INDEX IF NOT EXISTS outgoing_state ON outgoing(state);

CREATE TABLE IF NOT EXISTS requests (
  request_id TEXT PRIMARY KEY,
  op_id TEXT NOT NULL,
  chat_ref TEXT NOT NULL,
  core_chat_id INTEGER NOT NULL,
  request_msg_id INTEGER,
  request_msg_ref TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','answered','expired','dismissed')),
  answered_at INTEGER,
  answer_ref TEXT,
  closed_reason TEXT
);
CREATE INDEX IF NOT EXISTS requests_state ON requests(state, expires_at);

CREATE TABLE IF NOT EXISTS operator_commands (
  core_msg_id INTEGER PRIMARY KEY,
  chat_ref TEXT NOT NULL,
  sender_ref TEXT NOT NULL,
  command TEXT NOT NULL,
  message_ts INTEGER NOT NULL,
  received_ts INTEGER NOT NULL,
  disposition TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS budget_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('peer_turn_chat','peer_turn_profile','outbound_send')),
  chat_ref TEXT,
  ref_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (kind, ref_id)
);
CREATE INDEX IF NOT EXISTS budget_events_kind_at ON budget_events(kind, at);

CREATE TABLE IF NOT EXISTS proposals (
  proposal_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('group_create','group_add')),
  name TEXT,
  chat_ref TEXT,
  contact_refs TEXT NOT NULL,
  requested_by_batch TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','executed','dismissed')),
  result TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
`;

function ensureOwnerDir(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) throw new DcError("path_rejected", `refusing symlink state directory: ${dir}`);
    if (!st.isDirectory()) throw new DcError("path_rejected", `state path is not a directory: ${dir}`);
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    } else {
      throw err;
    }
  }
}

function ensureOwnerFile(file: string): void {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) throw new DcError("path_rejected", `refusing symlink state file: ${file}`);
    if (!st.isFile()) throw new DcError("path_rejected", `state path is not a regular file: ${file}`);
    if ((st.mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

export interface LedgerOpenResult {
  ledger: Ledger;
  created: boolean;
  salt: string;
  generation: string;
}

export function openLedger(
  dbPath: string,
  profileName: string,
  existingGeneration: string | null,
): LedgerOpenResult {
  ensureOwnerDir(path.dirname(dbPath));
  ensureOwnerFile(dbPath);
  try {
    const fd = fs.openSync(dbPath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") {
      throw new DcError("path_rejected", `refusing symlink ledger: ${dbPath}`);
    }
    throw new DcError("ledger_error", `cannot open ledger file: ${(err as Error).message}`);
  }

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000; PRAGMA synchronous = FULL;");
    db.exec(SCHEMA);
  } catch (err) {
    throw new DcError("ledger_error", `cannot initialize ledger: ${(err as Error).message}`);
  }

  const ledger = new Ledger(db, dbPath, profileName);
  const version = ledger.getMeta("schema_version");
  if (version === null) {
    const generation = existingGeneration ?? newOpaqueId("gen", 12);
    const salt = newRefSalt();
    ledger.transaction(() => {
      ledger.setMeta("schema_version", SCHEMA_VERSION);
      ledger.setMeta("profile_name", profileName);
      ledger.setMeta("profile_generation", generation);
      ledger.setMeta("ref_salt", salt);
      ledger.setMeta("paused", "0");
      ledger.setMeta("baseline_done", "0");
      ledger.setMeta("policy_revision", "0");
      ledger.setMeta("profile_hold_reason", "");
      ledger.setMeta("created_at", String(Date.now()));
    });
    return { ledger, created: true, salt, generation };
  }
  if (version !== SCHEMA_VERSION) {
    ledger.close();
    throw new DcError("ledger_error", `unsupported ledger schema version ${version}`);
  }
  const name = ledger.getMeta("profile_name");
  const generation = ledger.getMeta("profile_generation");
  const salt = ledger.getMeta("ref_salt");
  if (!name || !generation || !salt || name !== profileName) {
    ledger.close();
    throw new DcError("ledger_error", "ledger profile binding mismatch");
  }
  if (existingGeneration && existingGeneration !== generation) {
    ledger.close();
    throw new DcError("ledger_error", "ledger generation does not match profile binding");
  }
  return { ledger, created: false, salt, generation };
}

export class Ledger {
  db: DatabaseSync;
  path: string;
  profileName: string;
  private inTransaction = false;

  constructor(db: DatabaseSync, dbPath: string, profileName: string) {
    this.db = db;
    this.path = dbPath;
    this.profileName = profileName;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // best effort on shutdown
    }
  }

  transaction<T>(fn: () => T): T {
    if (this.inTransaction) return fn();
    this.inTransaction = true;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  get generation(): string {
    return this.getMeta("profile_generation") ?? "";
  }

  get salt(): string {
    return this.getMeta("ref_salt") ?? "";
  }

  get paused(): boolean {
    return this.getMeta("paused") === "1";
  }

  setPaused(paused: boolean): void {
    this.setMeta("paused", paused ? "1" : "0");
  }

  get baselineDone(): boolean {
    return this.getMeta("baseline_done") === "1";
  }

  setBaselineDone(done: boolean): void {
    this.setMeta("baseline_done", done ? "1" : "0");
  }

  get profileHoldReason(): string | null {
    const v = this.getMeta("profile_hold_reason");
    return v ? v : null;
  }

  setProfileHoldReason(reason: string | null): void {
    this.setMeta("profile_hold_reason", reason ?? "");
  }

  // ---------------------------------------------------------------- policy

  private mapPolicy(row: Record<string, unknown>): ApprovedPolicyContact {
    return {
      ref: row.ref as string,
      fingerprint: row.fingerprint as string,
      alias: row.alias as string,
      role: row.role as "operator" | "peer",
      coreContactId: (row.core_contact_id as number | null) ?? null,
      address: (row.address as string | null) ?? null,
      displayName: (row.display_name as string | null) ?? null,
      authName: (row.auth_name as string | null) ?? null,
      approvedAt: row.approved_at as number,
      revokedAt: (row.revoked_at as number | null) ?? null,
    };
  }

  listPolicy(includeRevoked = false): ApprovedPolicyContact[] {
    const sql = includeRevoked
      ? "SELECT * FROM policy ORDER BY approved_at ASC, id ASC"
      : "SELECT * FROM policy WHERE revoked_at IS NULL ORDER BY approved_at ASC, id ASC";
    return (this.db.prepare(sql).all() as Array<Record<string, unknown>>).map((r) => this.mapPolicy(r));
  }

  getPolicyByRef(ref: string, includeRevoked = false): ApprovedPolicyContact | null {
    const row = this.db
      .prepare(
        includeRevoked
          ? "SELECT * FROM policy WHERE ref = ? ORDER BY id DESC LIMIT 1"
          : "SELECT * FROM policy WHERE ref = ? AND revoked_at IS NULL LIMIT 1",
      )
      .get(ref) as Record<string, unknown> | undefined;
    return row ? this.mapPolicy(row) : null;
  }

  getPolicyByFingerprint(fp: string): ApprovedPolicyContact | null {
    const row = this.db
      .prepare("SELECT * FROM policy WHERE fingerprint = ? AND revoked_at IS NULL LIMIT 1")
      .get(fp) as Record<string, unknown> | undefined;
    return row ? this.mapPolicy(row) : null;
  }

  getPolicyByAlias(alias: string): ApprovedPolicyContact | null {
    const row = this.db
      .prepare("SELECT * FROM policy WHERE lower(alias) = lower(?) AND revoked_at IS NULL LIMIT 1")
      .get(alias) as Record<string, unknown> | undefined;
    return row ? this.mapPolicy(row) : null;
  }

  approveContact(input: {
    ref: string;
    fingerprint: string;
    alias: string;
    role: "operator" | "peer";
    coreContactId: number | null;
    address: string | null;
    displayName: string | null;
    authName: string | null;
    now: number;
  }): { contact: ApprovedPolicyContact; revision: number } {
    return this.transaction(() => {
      const existing = this.getPolicyByRef(input.ref, true);
      const aliasConflict = this.db
        .prepare("SELECT * FROM policy WHERE lower(alias) = lower(?) AND revoked_at IS NULL AND ref != ?")
        .get(input.alias, input.ref) as Record<string, unknown> | undefined;
      if (aliasConflict) {
        throw new DcError("duplicate_key", `alias already in use: ${input.alias}`, { alias: input.alias });
      }
      // A different active ref cannot hold the same fingerprint.
      const fpConflict = this.db
        .prepare("SELECT * FROM policy WHERE fingerprint = ? AND revoked_at IS NULL AND ref != ?")
        .get(input.fingerprint, input.ref) as Record<string, unknown> | undefined;
      if (fpConflict) {
        throw new DcError("duplicate_key", "fingerprint already approved under another ref");
      }
      if (existing) {
        this.db
          .prepare(
            `UPDATE policy SET fingerprint = ?, alias = ?, role = ?, core_contact_id = ?, address = ?,
             display_name = ?, auth_name = ?, approved_at = ?, revoked_at = NULL WHERE id = ?`,
          )
          .run(
            input.fingerprint,
            input.alias,
            input.role,
            input.coreContactId,
            input.address,
            input.displayName,
            input.authName,
            input.now,
            this.findPolicyRowId(input.ref, true),
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO policy(ref, fingerprint, alias, role, core_contact_id, address, display_name, auth_name, approved_at, revoked_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            input.ref,
            input.fingerprint,
            input.alias,
            input.role,
            input.coreContactId,
            input.address,
            input.displayName,
            input.authName,
            input.now,
          );
      }
      const revision = Number(this.getMeta("policy_revision") ?? "0") + 1;
      this.setMeta("policy_revision", String(revision));
      const contact = this.getPolicyByRef(input.ref);
      if (!contact) throw new DcError("ledger_error", "failed to read approved policy row");
      return { contact, revision };
    });
  }

  private findPolicyRowId(ref: string, includeRevoked: boolean): number {
    const row = this.db
      .prepare(
        includeRevoked
          ? "SELECT id FROM policy WHERE ref = ? ORDER BY id DESC LIMIT 1"
          : "SELECT id FROM policy WHERE ref = ? AND revoked_at IS NULL LIMIT 1",
      )
      .get(ref) as { id: number } | undefined;
    if (!row) throw new DcError("not_found", `unknown contact ref: ${ref}`);
    return row.id;
  }

  revokeContact(ref: string, now: number): { contact: ApprovedPolicyContact | null; invalidated: number; revision: number } {
    return this.transaction(() => {
      const active = this.getPolicyByRef(ref);
      if (!active) return { contact: null, invalidated: 0, revision: Number(this.getMeta("policy_revision") ?? "0") };
      this.db.prepare("UPDATE policy SET revoked_at = ? WHERE id = ?").run(now, this.findPolicyRowId(ref, false));
      const inv = this.db
        .prepare(
          "UPDATE incoming SET state = 'held', reason = 'revoked_sender', batch_id = NULL WHERE sender_ref = ? AND state = 'queued'",
        )
        .run(ref);
      // Requests created by/for the revoked contact are dismissed? Requests are
      // ours; keep them open for audit but do not accept answers from revoked.
      const revision = Number(this.getMeta("policy_revision") ?? "0") + 1;
      this.setMeta("policy_revision", String(revision));
      return { contact: this.getPolicyByRef(ref, true), invalidated: Number(inv.changes ?? 0), revision };
    });
  }

  get policyRevision(): number {
    return Number(this.getMeta("policy_revision") ?? "0");
  }

  // --------------------------------------------------------- contacts cache

  upsertContactCache(input: {
    coreContactId: number;
    ref: string | null;
    fingerprint: string | null;
    address: string | null;
    authName: string | null;
    displayName: string | null;
    status: "keyed" | "no_key" | "error";
    error?: string | null;
    now: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO contacts_cache(core_contact_id, ref, fingerprint, address, auth_name, display_name, status, error, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(core_contact_id) DO UPDATE SET ref=excluded.ref, fingerprint=excluded.fingerprint,
           address=excluded.address, auth_name=excluded.auth_name, display_name=excluded.display_name,
           status=excluded.status, error=excluded.error, resolved_at=excluded.resolved_at`,
      )
      .run(
        input.coreContactId,
        input.ref,
        input.fingerprint,
        input.address,
        input.authName,
        input.displayName,
        input.status,
        input.error ?? null,
        input.now,
      );
  }

  getContactCache(coreContactId: number): {
    coreContactId: number;
    ref: string | null;
    fingerprint: string | null;
    address: string | null;
    authName: string | null;
    displayName: string | null;
    status: string;
    error: string | null;
    resolvedAt: number;
  } | null {
    const r = this.db.prepare("SELECT * FROM contacts_cache WHERE core_contact_id = ?").get(coreContactId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      coreContactId: r.core_contact_id as number,
      ref: (r.ref as string | null) ?? null,
      fingerprint: (r.fingerprint as string | null) ?? null,
      address: (r.address as string | null) ?? null,
      authName: (r.auth_name as string | null) ?? null,
      displayName: (r.display_name as string | null) ?? null,
      status: r.status as string,
      error: (r.error as string | null) ?? null,
      resolvedAt: r.resolved_at as number,
    };
  }

  // ------------------------------------------------------------------ chats

  upsertChat(input: {
    chatRef: string;
    coreChatId: number;
    generation: string;
    name: string;
    chatType: ChatKind;
    now: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO chats(chat_ref, core_chat_id, generation, name, chat_type, mode, created_at)
         VALUES (?, ?, ?, ?, ?, 'addressed', ?)
         ON CONFLICT(chat_ref) DO UPDATE SET name=excluded.name, chat_type=excluded.chat_type`,
      )
      .run(input.chatRef, input.coreChatId, input.generation, input.name, input.chatType, input.now);
  }

  getChatByRef(ref: string): {
    chatRef: string;
    coreChatId: number;
    name: string;
    chatType: ChatKind;
    mode: ChatMode;
    lastDispatchedAt: number | null;
    consecutivePeerWakes: number;
    lastReconciledAt: number | null;
  } | null {
    const r = this.db.prepare("SELECT * FROM chats WHERE chat_ref = ?").get(ref) as Record<string, unknown> | undefined;
    return r ? this.mapChat(r) : null;
  }

  getChatByCoreId(id: number): {
    chatRef: string;
    coreChatId: number;
    name: string;
    chatType: ChatKind;
    mode: ChatMode;
    lastDispatchedAt: number | null;
    consecutivePeerWakes: number;
    lastReconciledAt: number | null;
  } | null {
    const r = this.db.prepare("SELECT * FROM chats WHERE core_chat_id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? this.mapChat(r) : null;
  }

  private mapChat(r: Record<string, unknown>) {
    return {
      chatRef: r.chat_ref as string,
      coreChatId: r.core_chat_id as number,
      name: r.name as string,
      chatType: r.chat_type as ChatKind,
      mode: r.mode as ChatMode,
      lastDispatchedAt: (r.last_dispatched_at as number | null) ?? null,
      consecutivePeerWakes: r.consecutive_peer_wakes as number,
      lastReconciledAt: (r.last_reconciled_at as number | null) ?? null,
    };
  }

  listChats(): Array<ReturnType<Ledger["mapChat"]>> {
    return (this.db.prepare("SELECT * FROM chats ORDER BY chat_ref").all() as Array<Record<string, unknown>>).map((r) =>
      this.mapChat(r),
    );
  }

  setChatMode(ref: string, mode: ChatMode): boolean {
    const res = this.db.prepare("UPDATE chats SET mode = ? WHERE chat_ref = ?").run(mode, ref);
    return Number(res.changes ?? 0) > 0;
  }

  markChatDispatched(ref: string, now: number): void {
    this.db.prepare("UPDATE chats SET last_dispatched_at = ? WHERE chat_ref = ?").run(now, ref);
  }

  markChatReconciled(ref: string, now: number): void {
    this.db.prepare("UPDATE chats SET last_reconciled_at = ? WHERE chat_ref = ?").run(now, ref);
  }

  incrementConsecutivePeerWakes(ref: string): number {
    this.db.prepare("UPDATE chats SET consecutive_peer_wakes = consecutive_peer_wakes + 1 WHERE chat_ref = ?").run(ref);
    const r = this.db.prepare("SELECT consecutive_peer_wakes FROM chats WHERE chat_ref = ?").get(ref) as
      | { consecutive_peer_wakes: number }
      | undefined;
    return r?.consecutive_peer_wakes ?? 0;
  }

  resetConsecutivePeerWakes(ref: string): void {
    this.db.prepare("UPDATE chats SET consecutive_peer_wakes = 0 WHERE chat_ref = ?").run(ref);
  }

  // ------------------------------------------------------------------ holds

  getActiveHold(scope: "profile" | "chat", chatRef: string | null): ActiveHoldView | null {
    const r = (
      scope === "profile"
        ? this.db
            .prepare("SELECT * FROM holds WHERE scope = 'profile' AND released_at IS NULL ORDER BY created_at DESC LIMIT 1")
            .get()
        : this.db
            .prepare(
              "SELECT * FROM holds WHERE scope = 'chat' AND chat_ref = ? AND released_at IS NULL ORDER BY created_at DESC LIMIT 1",
            )
            .get(chatRef)
    ) as Record<string, unknown> | undefined;
    return r ? this.mapHold(r) : null;
  }

  listActiveHolds(): ActiveHoldView[] {
    return (
      this.db.prepare("SELECT * FROM holds WHERE released_at IS NULL ORDER BY created_at ASC").all() as Array<
        Record<string, unknown>
      >
    ).map((r) => this.mapHold(r));
  }

  private mapHold(r: Record<string, unknown>): ActiveHoldView {
    return {
      holdId: r.hold_id as string,
      scope: r.scope as "profile" | "chat",
      chatRef: (r.chat_ref as string | null) ?? null,
      kind: r.kind as ActiveHoldView["kind"],
      reason: r.reason as string,
      createdAt: r.created_at as number,
    };
  }

  /**
   * Create or refresh an active hold. Returns shouldWarn=true only the first
   * time this hold transition occurs (at most one local warning per hold).
   */
  setHold(input: {
    scope: "profile" | "chat";
    chatRef: string | null;
    kind: ActiveHoldView["kind"];
    reason: string;
    now: number;
  }): { holdId: string; shouldWarn: boolean } {
    const existing = this.getActiveHold(input.scope, input.chatRef);
    if (existing) {
      if (existing.kind === input.kind && existing.reason === input.reason) {
        return { holdId: existing.holdId, shouldWarn: false };
      }
      this.db.prepare("UPDATE holds SET kind = ?, reason = ? WHERE hold_id = ?").run(input.kind, input.reason, existing.holdId);
      const warned = this.db
        .prepare("SELECT warned_at FROM holds WHERE hold_id = ?")
        .get(existing.holdId) as { warned_at: number | null } | undefined;
      return { holdId: existing.holdId, shouldWarn: warned?.warned_at == null };
    }
    const holdId = newOpaqueId("hold", 8);
    this.db
      .prepare("INSERT INTO holds(hold_id, scope, chat_ref, kind, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(holdId, input.scope, input.chatRef, input.kind, input.reason, input.now);
    return { holdId, shouldWarn: true };
  }

  markHoldWarned(holdId: string, now: number): void {
    this.db.prepare("UPDATE holds SET warned_at = ? WHERE hold_id = ?").run(now, holdId);
  }

  releaseHold(holdId: string, now: number): void {
    this.db.prepare("UPDATE holds SET released_at = ? WHERE hold_id = ? AND released_at IS NULL").run(now, holdId);
  }

  releaseHolds(filter: {
    scope?: "profile" | "chat";
    chatRef?: string | null;
    kinds?: ActiveHoldView["kind"][];
    now: number;
  }): number {
    const active = this.listActiveHolds().filter((h) => {
      if (filter.scope && h.scope !== filter.scope) return false;
      if (filter.chatRef !== undefined && h.chatRef !== filter.chatRef) return false;
      if (filter.kinds && !filter.kinds.includes(h.kind)) return false;
      return true;
    });
    for (const h of active) this.releaseHold(h.holdId, filter.now);
    return active.length;
  }

  // --------------------------------------------------------------- incoming

  insertIncomingIfNew(row: {
    profileGeneration: string;
    coreMsgId: number;
    chatRef: string;
    coreChatId: number;
    senderRef: string | null;
    senderAlias: string | null;
    senderRole: string | null;
    observedAt: number;
    state: IncomingState;
    reason: string | null;
    contentDigest: string | null;
    messageTs: number | null;
    receivedTs: number | null;
    parentRef: string | null;
  }): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO incoming(profile_generation, core_msg_id, chat_ref, core_chat_id, sender_ref, sender_alias,
           sender_role, observed_at, state, reason, content_digest, message_ts, received_ts, parent_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.profileGeneration,
        row.coreMsgId,
        row.chatRef,
        row.coreChatId,
        row.senderRef,
        row.senderAlias,
        row.senderRole,
        row.observedAt,
        row.state,
        row.reason,
        row.contentDigest,
        row.messageTs,
        row.receivedTs,
        row.parentRef,
      );
    return Number(res.changes ?? 0) > 0;
  }

  getIncoming(coreMsgId: number): IncomingRow | null {
    const r = this.db
      .prepare("SELECT * FROM incoming WHERE profile_generation = ? AND core_msg_id = ?")
      .get(this.generation, coreMsgId) as Record<string, unknown> | undefined;
    return r ? this.mapIncoming(r) : null;
  }

  private mapIncoming(r: Record<string, unknown>): IncomingRow {
    return {
      profileGeneration: r.profile_generation as string,
      coreMsgId: r.core_msg_id as number,
      chatRef: r.chat_ref as string,
      coreChatId: r.core_chat_id as number,
      senderRef: (r.sender_ref as string | null) ?? null,
      senderAlias: (r.sender_alias as string | null) ?? null,
      senderRole: (r.sender_role as string | null) ?? null,
      observedAt: r.observed_at as number,
      state: r.state as IncomingState,
      reason: (r.reason as string | null) ?? null,
      batchId: (r.batch_id as string | null) ?? null,
      piSessionRef: (r.pi_session_ref as string | null) ?? null,
      contentDigest: (r.content_digest as string | null) ?? null,
      messageTs: (r.message_ts as number | null) ?? null,
      receivedTs: (r.received_ts as number | null) ?? null,
      parentRef: (r.parent_ref as string | null) ?? null,
      injectedAt: (r.injected_at as number | null) ?? null,
      turnCompletedAt: (r.turn_completed_at as number | null) ?? null,
    };
  }

  updateIncomingState(
    coreMsgId: number,
    state: IncomingState,
    reason: string | null,
    extra: { batchId?: string | null; piSessionRef?: string | null; injectedAt?: number | null } = {},
  ): void {
    this.db
      .prepare(
        `UPDATE incoming SET state = ?, reason = ?,
           batch_id = COALESCE(?, batch_id),
           pi_session_ref = COALESCE(?, pi_session_ref),
           injected_at = COALESCE(?, injected_at)
         WHERE profile_generation = ? AND core_msg_id = ?`,
      )
      .run(
        state,
        reason,
        extra.batchId ?? null,
        extra.piSessionRef ?? null,
        extra.injectedAt ?? null,
        this.generation,
        coreMsgId,
      );
  }

  /**
   * Queue a row only if it is in a state that an operator retry may requeue.
   * Returns true if changed.
   */
  requeueIncoming(coreMsgId: number, reason = "operator_retry"): boolean {
    const res = this.db
      .prepare(
        `UPDATE incoming SET state = 'queued', reason = ?, batch_id = NULL, injected_at = NULL, turn_completed_at = NULL
         WHERE profile_generation = ? AND core_msg_id = ? AND state IN ('held','uncertain','history_only','ignored')`,
      )
      .run(reason, this.generation, coreMsgId);
    return Number(res.changes ?? 0) > 0;
  }

  dismissIncoming(coreMsgId: number, reason = "operator_dismissed"): boolean {
    const res = this.db
      .prepare(
        `UPDATE incoming SET state = 'dismissed', reason = ?, batch_id = NULL
         WHERE profile_generation = ? AND core_msg_id = ? AND state NOT IN ('dispatching','injected')`,
      )
      .run(reason, this.generation, coreMsgId);
    return Number(res.changes ?? 0) > 0;
  }

  holdQueuedForPause(now: number): number {
    const res = this.db
      .prepare("UPDATE incoming SET state = 'held', reason = 'paused' WHERE state = 'queued' AND batch_id IS NULL")
      .run();
    this.setPaused(true);
    this.setMeta("paused_at", String(now));
    return Number(res.changes ?? 0);
  }

  /**
   * Resume clears loop holds and converts held pause/loop backlog to
   * stale_review, so release never produces a burst of stale turns.
   */
  resumeAndMarkStale(now: number): { releasedHolds: number; staleRows: number; releasedProfileHold: boolean } {
    return this.transaction(() => {
      this.setPaused(false);
      const holds = this.listActiveHolds();
      let releasedProfileHold = false;
      let releasedHolds = 0;
      for (const h of holds) {
        if (h.kind === "loop") {
          this.releaseHold(h.holdId, now);
          releasedHolds++;
          if (h.scope === "profile" && h.chatRef === null) releasedProfileHold = true;
        }
      }
      if (releasedProfileHold) this.setProfileHoldReason(null);
      if (this.profileHoldReason?.startsWith("loop_")) this.setProfileHoldReason(null);
      const res = this.db
        .prepare(
          `UPDATE incoming SET state = 'held', reason = 'stale_review', batch_id = NULL
           WHERE state = 'queued' AND batch_id IS NULL OR
                 (state = 'held' AND (reason = 'paused' OR reason = 'loop_hold' OR reason LIKE 'profile_hold:%'))`,
        )
        .run();
      return { releasedHolds, staleRows: Number(res.changes ?? 0), releasedProfileHold };
    });
  }

  listQueuedChats(): Array<{ chatRef: string; observedAt: number[]; lastDispatchedAt: number | null }> {
    const rows = this.db
      .prepare(
        `SELECT i.chat_ref AS chat_ref, i.observed_at AS observed_at, c.last_dispatched_at AS last_dispatched_at
         FROM incoming i LEFT JOIN chats c ON c.chat_ref = i.chat_ref
         WHERE i.state = 'queued' AND i.batch_id IS NULL
         ORDER BY i.chat_ref, i.observed_at ASC, i.core_msg_id ASC`,
      )
      .all() as Array<{ chat_ref: string; observed_at: number; last_dispatched_at: number | null }>;
    const map = new Map<string, { chatRef: string; observedAt: number[]; lastDispatchedAt: number | null }>();
    for (const r of rows) {
      let entry = map.get(r.chat_ref);
      if (!entry) {
        entry = { chatRef: r.chat_ref, observedAt: [], lastDispatchedAt: r.last_dispatched_at };
        map.set(r.chat_ref, entry);
      }
      entry.observedAt.push(r.observed_at);
    }
    return [...map.values()];
  }

  listQueuedForChat(chatRef: string): IncomingRow[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM incoming WHERE state = 'queued' AND batch_id IS NULL AND chat_ref = ?
           ORDER BY observed_at ASC, core_msg_id ASC`,
        )
        .all(chatRef) as Array<Record<string, unknown>>
    ).map((r) => this.mapIncoming(r));
  }

  private pendingWhere(): string {
    return `(state IN ('queued','held','dispatching','uncertain') OR (state = 'injected' AND turn_completed_at IS NULL))`;
  }

  listPendingRows(limit = 100): IncomingRow[] {
    return (
      this.db
        .prepare(`SELECT * FROM incoming WHERE ${this.pendingWhere()} ORDER BY observed_at ASC, core_msg_id ASC LIMIT ?`)
        .all(limit) as Array<Record<string, unknown>>
    ).map((r) => this.mapIncoming(r));
  }

  /** Cancel queued rows and release membership holds for a deleted/blocked chat. */
  handleMissingChat(coreChatId: number, now: number): { cancelled: number; chatRef: string | null } {
    const chat = this.getChatByCoreId(coreChatId);
    if (!chat) return { cancelled: 0, chatRef: null };
    const res = this.db
      .prepare(
        "UPDATE incoming SET state = 'ignored', reason = 'chat_unavailable', batch_id = NULL WHERE chat_ref = ? AND state = 'queued'",
      )
      .run(chat.chatRef);
    this.releaseHolds({ scope: "chat", chatRef: chat.chatRef, kinds: ["membership"], now });
    return { cancelled: Number(res.changes ?? 0), chatRef: chat.chatRef };
  }

  listRowsByState(states: IncomingState[], limit = 200): IncomingRow[] {
    if (states.length === 0) return [];
    const placeholders = states.map(() => "?").join(",");
    return (
      this.db
        .prepare(
          `SELECT * FROM incoming WHERE profile_generation = ? AND state IN (${placeholders})
           ORDER BY observed_at ASC, core_msg_id ASC LIMIT ?`,
        )
        .all(this.generation, ...states, limit) as Array<Record<string, unknown>>
    ).map((r) => this.mapIncoming(r));
  }


  updateIncomingFromRecord(input: {
    coreMsgId: number;
    state: IncomingState;
    reason: string | null;
    senderRef: string | null;
    senderAlias: string | null;
    senderRole: string | null;
    contentDigest: string | null;
    parentRef: string | null;
    observedAt?: number | null;
    messageTs?: number | null;
    receivedTs?: number | null;
    batchId?: string | null;
  }): void {
    this.db
      .prepare(
        `UPDATE incoming SET state = ?, reason = ?, sender_ref = ?, sender_alias = ?, sender_role = ?,
           content_digest = COALESCE(?, content_digest), parent_ref = COALESCE(?, parent_ref),
           observed_at = COALESCE(?, observed_at), message_ts = COALESCE(?, message_ts),
           received_ts = COALESCE(?, received_ts), batch_id = COALESCE(?, batch_id)
         WHERE profile_generation = ? AND core_msg_id = ?`,
      )
      .run(
        input.state,
        input.reason,
        input.senderRef,
        input.senderAlias,
        input.senderRole,
        input.contentDigest,
        input.parentRef,
        input.observedAt ?? null,
        input.messageTs ?? null,
        input.receivedTs ?? null,
        input.batchId ?? null,
        this.generation,
        input.coreMsgId,
      );
  }

  listOutgoingByBatch(batchId: string): OutgoingRow[] {
    return (
      this.db
        .prepare("SELECT * FROM outgoing WHERE batch_id = ? ORDER BY created_at ASC")
        .all(batchId) as Array<Record<string, unknown>>
    ).map((r) => this.mapOutgoing(r));
  }

  hasOutgoingForBatchInChat(batchId: string, chatRef: string): boolean {
    const r = this.db
      .prepare("SELECT 1 AS x FROM outgoing WHERE batch_id = ? AND chat_ref = ? AND state != 'failed' LIMIT 1")
      .get(batchId, chatRef) as { x: number } | undefined;
    return !!r;
  }

  listRowsByBatch(batchId: string): IncomingRow[] {
    return (
      this.db
        .prepare("SELECT * FROM incoming WHERE batch_id = ? ORDER BY core_msg_id ASC")
        .all(batchId) as Array<Record<string, unknown>>
    ).map((r) => this.mapIncoming(r));
  }

  countPendingByChat(chatRef: string): number {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n FROM incoming WHERE chat_ref = ? AND ${this.pendingWhere()}`)
      .get(chatRef) as { n: number };
    return r.n;
  }

  countPendingByState(): Record<string, number> {
    const rows = this.db
      .prepare("SELECT state, COUNT(*) AS n FROM incoming GROUP BY state")
      .all() as Array<{ state: string; n: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.state] = r.n;
    return out;
  }


  getKnownIncomingIds(chatRef: string): Set<number> {
    const rows = this.db
      .prepare("SELECT core_msg_id FROM incoming WHERE chat_ref = ?")
      .all(chatRef) as Array<{ core_msg_id: number }>;
    return new Set(rows.map((r) => r.core_msg_id));
  }

  holdQueuedForChat(chatRef: string, reason: string): number {
    const res = this.db
      .prepare(
        "UPDATE incoming SET state = 'held', reason = ?, batch_id = NULL WHERE chat_ref = ? AND state = 'queued' AND batch_id IS NULL",
      )
      .run(reason, chatRef);
    return Number(res.changes ?? 0);
  }

  cancelQueuedForChat(chatRef: string, state: IncomingState, reason: string): number {
    const res = this.db
      .prepare(
        "UPDATE incoming SET state = ?, reason = ?, batch_id = NULL WHERE chat_ref = ? AND state = 'queued' AND batch_id IS NULL",
      )
      .run(state, reason, chatRef);
    return Number(res.changes ?? 0);
  }

  requeueBatch(batchId: string): number {
    return this.transaction(() => {
      const rows = this.listRowsByBatch(batchId);
      let n = 0;
      for (const r of rows) {
        if (r.state === "dispatching" || r.state === "uncertain" || r.state === "injected") {
          const res = this.db
            .prepare(
              "UPDATE incoming SET state = 'queued', reason = 'operator_retry', batch_id = NULL, injected_at = NULL, turn_completed_at = NULL WHERE profile_generation = ? AND core_msg_id = ? AND state IN ('dispatching','uncertain','injected')",
            )
            .run(this.generation, r.coreMsgId);
          n += Number(res.changes ?? 0);
        }
      }
      if (n > 0) {
        this.db
          .prepare("UPDATE batches SET state = 'dismissed', error = 'operator_retry_superseded', completed_at = ? WHERE batch_id = ?")
          .run(Date.now(), batchId);
      }
      return n;
    });
  }

  expireRequestById(requestId: string): boolean {
    const res = this.db
      .prepare("UPDATE requests SET state = 'expired', closed_reason = 'ttl' WHERE request_id = ? AND state = 'open'")
      .run(requestId);
    return Number(res.changes ?? 0) > 0;
  }

  listRowsForChatState(chatRef: string, states: IncomingState[]): IncomingRow[] {
    if (states.length === 0) return [];
    const ph = states.map(() => "?").join(",");
    return (
      this.db
        .prepare(
          `SELECT * FROM incoming WHERE chat_ref = ? AND state IN (${ph}) ORDER BY observed_at ASC, core_msg_id ASC`,
        )
        .all(chatRef, ...states) as Array<Record<string, unknown>>
    ).map((r) => this.mapIncoming(r));
  }

  // ---------------------------------------------------------------- batches

  createBatchWithRows(input: {
    batchId: string;
    chatRef: string;
    rows: IncomingRow[];
    triggerKind: "operator" | "peer";
    piSessionRef: string | null;
    now: number;
    countPeerTurn: boolean;
  }): void {
    this.transaction(() => {
      for (const r of input.rows) {
        const cur = this.getIncoming(r.coreMsgId);
        if (!cur || cur.state !== "queued" || cur.batchId !== null) {
          throw new DcError("conflict", `incoming ${r.coreMsgId} is no longer queued`);
        }
        const res = this.db
          .prepare(
            `UPDATE incoming SET state = 'dispatching', batch_id = ?, reason = COALESCE(reason, 'batch'), pi_session_ref = ?
             WHERE profile_generation = ? AND core_msg_id = ? AND state = 'queued' AND batch_id IS NULL`,
          )
          .run(input.batchId, input.piSessionRef, this.generation, r.coreMsgId);
        if (Number(res.changes ?? 0) !== 1) {
          throw new DcError("conflict", `incoming ${r.coreMsgId} is no longer queued`);
        }
      }
      this.db
        .prepare(
          `INSERT INTO batches(batch_id, profile_generation, chat_ref, created_at, state, message_count, trigger_kind, pi_session_ref)
           VALUES (?, ?, ?, ?, 'dispatching', ?, ?, ?)`,
        )
        .run(
          input.batchId,
          this.generation,
          input.chatRef,
          input.now,
          input.rows.length,
          input.triggerKind,
          input.piSessionRef,
        );
      if (input.countPeerTurn) {
        this.db
          .prepare("INSERT OR IGNORE INTO budget_events(kind, chat_ref, ref_id, at) VALUES ('peer_turn_chat', ?, ?, ?)")
          .run(input.chatRef, input.batchId, input.now);
        this.db
          .prepare("INSERT OR IGNORE INTO budget_events(kind, chat_ref, ref_id, at) VALUES ('peer_turn_profile', NULL, ?, ?)")
          .run(input.batchId, input.now);
        this.db
          .prepare("UPDATE chats SET consecutive_peer_wakes = consecutive_peer_wakes + 1 WHERE chat_ref = ?")
          .run(input.chatRef);
      } else if (input.triggerKind === "operator") {
        this.db.prepare("UPDATE chats SET consecutive_peer_wakes = 0 WHERE chat_ref = ?").run(input.chatRef);
      }
      this.db.prepare("UPDATE chats SET last_dispatched_at = ? WHERE chat_ref = ?").run(input.now, input.chatRef);
    });
  }

  markBatchInjected(batchId: string, sessionRef: string | null, now: number): void {
    this.transaction(() => {
      const b = this.getBatch(batchId);
      if (!b) return;
      if (b.state === "dispatching" || b.state === "uncertain") {
        this.db
          .prepare("UPDATE batches SET state = 'injected', injected_at = ?, pi_session_ref = COALESCE(?, pi_session_ref) WHERE batch_id = ?")
          .run(now, sessionRef, batchId);
      }
      this.db
        .prepare(
          `UPDATE incoming SET state = 'injected', injected_at = ?, pi_session_ref = COALESCE(?, pi_session_ref)
           WHERE batch_id = ? AND state = 'dispatching'`,
        )
        .run(now, sessionRef, batchId);
    });
  }

  markBatchTurnComplete(batchId: string, now: number, unanswered: boolean, note?: string): void {
    this.transaction(() => {
      this.db
        .prepare(
          "UPDATE batches SET state = 'turn_complete', completed_at = ?, unanswered = ?, error = COALESCE(error, ?) WHERE batch_id = ? AND state IN ('injected','uncertain')",
        )
        .run(now, unanswered ? 1 : 0, note ?? null, batchId);
      this.db
        .prepare("UPDATE incoming SET turn_completed_at = ? WHERE batch_id = ? AND state = 'injected'")
        .run(now, batchId);
    });
  }

  markBatchUncertain(batchId: string, reason: string, now: number): void {
    this.transaction(() => {
      this.db
        .prepare("UPDATE batches SET state = 'uncertain', error = ?, completed_at = COALESCE(completed_at, ?) WHERE batch_id = ?")
        .run(reason, now, batchId);
      // Include rows already observed as injected: if the batch as a whole is
      // uncertain, explicit local retry/dismiss must be able to address them.
      this.db
        .prepare(
          "UPDATE incoming SET state = 'uncertain', reason = ? WHERE batch_id = ? AND state IN ('dispatching','injected')",
        )
        .run(reason, batchId);
    });
  }

  dismissBatch(batchId: string, now: number): void {
    this.transaction(() => {
      this.db.prepare("UPDATE batches SET state = 'dismissed', completed_at = ? WHERE batch_id = ?").run(now, batchId);
      this.db
        .prepare("UPDATE incoming SET state = 'dismissed', reason = 'operator_dismissed' WHERE batch_id = ?")
        .run(batchId);
    });
  }

  getBatch(batchId: string): {
    batchId: string;
    chatRef: string;
    createdAt: number;
    state: BatchState;
    messageCount: number;
    triggerKind: string;
    piSessionRef: string | null;
    injectedAt: number | null;
    completedAt: number | null;
    unanswered: boolean;
    error: string | null;
  } | null {
    const r = this.db.prepare("SELECT * FROM batches WHERE batch_id = ?").get(batchId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      batchId: r.batch_id as string,
      chatRef: r.chat_ref as string,
      createdAt: r.created_at as number,
      state: r.state as BatchState,
      messageCount: r.message_count as number,
      triggerKind: r.trigger_kind as string,
      piSessionRef: (r.pi_session_ref as string | null) ?? null,
      injectedAt: (r.injected_at as number | null) ?? null,
      completedAt: (r.completed_at as number | null) ?? null,
      unanswered: Boolean(r.unanswered),
      error: (r.error as string | null) ?? null,
    };
  }

  listActiveBatches(): Array<NonNullable<ReturnType<Ledger["getBatch"]>>> {
    const rows = this.db
      .prepare("SELECT batch_id FROM batches WHERE state IN ('dispatching','injected') ORDER BY created_at ASC")
      .all() as Array<{ batch_id: string }>;
    return rows.map((r) => this.getBatch(r.batch_id)).filter((b): b is NonNullable<typeof b> => b !== null);
  }

  listUncertainBatches(limit = 50): Array<NonNullable<ReturnType<Ledger["getBatch"]>>> {
    const rows = this.db
      .prepare("SELECT batch_id FROM batches WHERE state = 'uncertain' ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{ batch_id: string }>;
    return rows.map((r) => this.getBatch(r.batch_id)).filter((b): b is NonNullable<typeof b> => b !== null);
  }

  listUnansweredBatches(limit = 50): Array<NonNullable<ReturnType<Ledger["getBatch"]>>> {
    const rows = this.db
      .prepare("SELECT batch_id FROM batches WHERE unanswered = 1 ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{ batch_id: string }>;
    return rows.map((r) => this.getBatch(r.batch_id)).filter((b): b is NonNullable<typeof b> => b !== null);
  }

  // --------------------------------------------------------------- outgoing

  private mapOutgoing(r: Record<string, unknown>): OutgoingRow {
    return {
      opId: r.op_id as string,
      toolCallKey: r.tool_call_key as string,
      requestKey: (r.request_key as string | null) ?? null,
      chatRef: r.chat_ref as string,
      coreChatId: r.core_chat_id as number,
      inputDigest: r.input_digest as string,
      requestId: (r.request_id as string | null) ?? null,
      replyParentRef: (r.reply_parent_ref as string | null) ?? null,
      coreMsgId: (r.core_msg_id as number | null) ?? null,
      coreMsgRef: (r.core_msg_ref as string | null) ?? null,
      state: r.state as OutgoingState,
      coreState: (r.core_state as number | null) ?? null,
      error: (r.error as string | null) ?? null,
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
      acceptedAt: (r.accepted_at as number | null) ?? null,
      deliveredAt: (r.delivered_at as number | null) ?? null,
      answeredAt: (r.answered_at as number | null) ?? null,
      answerRef: (r.answer_ref as string | null) ?? null,
      retryAuthorized: Boolean(r.retry_authorized),
      batchId: (r.batch_id as string | null) ?? null,
    };
  }

  insertOutgoingIntent(input: {
    opId: string;
    toolCallKey: string;
    requestKey: string | null;
    chatRef: string;
    coreChatId: number;
    inputDigest: string;
    requestId: string | null;
    replyParentRef: string | null;
    replyParentCoreId: number | null;
    now: number;
    batchId: string | null;
    fileName: string | null;
    fileBytes: number | null;
  }): OutgoingRow {
    this.db
      .prepare(
        `INSERT INTO outgoing(op_id, tool_call_key, request_key, chat_ref, core_chat_id, input_digest, request_id,
           reply_parent_ref, reply_parent_core_id, state, created_at, updated_at, batch_id, file_name, file_bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'intent', ?, ?, ?, ?, ?)`,
      )
      .run(
        input.opId,
        input.toolCallKey,
        input.requestKey,
        input.chatRef,
        input.coreChatId,
        input.inputDigest,
        input.requestId,
        input.replyParentRef,
        input.replyParentCoreId,
        input.now,
        input.now,
        input.batchId,
        input.fileName,
        input.fileBytes,
      );
    return this.getOutgoing(input.opId)!;
  }

  getOutgoing(opId: string): OutgoingRow | null {
    const r = this.db.prepare("SELECT * FROM outgoing WHERE op_id = ?").get(opId) as Record<string, unknown> | undefined;
    return r ? this.mapOutgoing(r) : null;
  }

  getOutgoingByToolCallKey(key: string): OutgoingRow | null {
    const r = this.db.prepare("SELECT * FROM outgoing WHERE tool_call_key = ?").get(key) as
      | Record<string, unknown>
      | undefined;
    return r ? this.mapOutgoing(r) : null;
  }

  getOutgoingByRequestKey(key: string): OutgoingRow | null {
    const r = this.db.prepare("SELECT * FROM outgoing WHERE request_key = ?").get(key) as
      | Record<string, unknown>
      | undefined;
    return r ? this.mapOutgoing(r) : null;
  }

  getOutgoingByCoreMsgId(coreMsgId: number): OutgoingRow | null {
    const r = this.db
      .prepare("SELECT * FROM outgoing WHERE core_msg_id = ? AND state != 'dismissed' ORDER BY created_at DESC LIMIT 1")
      .get(coreMsgId) as Record<string, unknown> | undefined;
    return r ? this.mapOutgoing(r) : null;
  }

  listOutgoing(limit = 200): OutgoingRow[] {
    return (
      this.db.prepare("SELECT * FROM outgoing ORDER BY created_at DESC LIMIT ?").all(limit) as Array<
        Record<string, unknown>
      >
    ).map((r) => this.mapOutgoing(r));
  }

  listNonTerminalOutgoing(): OutgoingRow[] {
    return (
      this.db
        .prepare("SELECT * FROM outgoing WHERE state IN ('intent','accepted','uncertain') ORDER BY created_at ASC")
        .all() as Array<Record<string, unknown>>
    ).map((r) => this.mapOutgoing(r));
  }

  listUncertainOutgoing(limit = 50): OutgoingRow[] {
    return (
      this.db
        .prepare("SELECT * FROM outgoing WHERE state = 'uncertain' ORDER BY created_at DESC LIMIT ?")
        .all(limit) as Array<Record<string, unknown>>
    ).map((r) => this.mapOutgoing(r));
  }

  setOutgoingAccepted(opId: string, coreMsgId: number, coreMsgRef: string, coreState: number | null, now: number): void {
    this.db
      .prepare(
        `UPDATE outgoing SET state = 'accepted', core_msg_id = ?, core_msg_ref = ?, core_state = ?, accepted_at = ?, updated_at = ?
         WHERE op_id = ?`,
      )
      .run(coreMsgId, coreMsgRef, coreState, now, now, opId);
  }

  setOutgoingUncertain(opId: string, error: string, now: number): void {
    this.db
      .prepare("UPDATE outgoing SET state = 'uncertain', error = ?, updated_at = ? WHERE op_id = ? AND state IN ('intent','accepted')")
      .run(error, now, opId);
  }

  setOutgoingFailed(opId: string, error: string | null, coreState: number | null, now: number): void {
    this.db
      .prepare(
        "UPDATE outgoing SET state = 'failed', error = COALESCE(?, error), core_state = COALESCE(?, core_state), updated_at = ? WHERE op_id = ?",
      )
      .run(error, coreState, now, opId);
  }

  setOutgoingTransportDelivered(opId: string, coreState: number | null, now: number): void {
    this.db
      .prepare(
        `UPDATE outgoing SET state = CASE WHEN state = 'failed' THEN state ELSE 'transport_delivered' END,
           core_state = COALESCE(?, core_state), delivered_at = COALESCE(delivered_at, ?), updated_at = ?
         WHERE op_id = ? AND state NOT IN ('dismissed','uncertain','intent')`,
      )
      .run(coreState, now, now, opId);
  }

  updateOutgoingCoreState(opId: string, coreState: number | null, now: number): void {
    this.db.prepare("UPDATE outgoing SET core_state = ?, updated_at = ? WHERE op_id = ?").run(coreState, now, opId);
  }

  setOutgoingAnswered(opId: string, answerRef: string, now: number): void {
    this.db
      .prepare("UPDATE outgoing SET answered_at = COALESCE(answered_at, ?), answer_ref = COALESCE(answer_ref, ?), updated_at = ? WHERE op_id = ?")
      .run(now, answerRef, now, opId);
  }

  authorizeOutgoingRetry(opId: string, now: number): void {
    this.db.prepare("UPDATE outgoing SET retry_authorized = 1, updated_at = ? WHERE op_id = ?").run(now, opId);
  }

  dismissOutgoing(opId: string, now: number): void {
    this.db.prepare("UPDATE outgoing SET state = 'dismissed', updated_at = ? WHERE op_id = ?").run(now, opId);
  }

  // --------------------------------------------------------------- requests

  insertRequest(input: {
    requestId: string;
    opId: string;
    chatRef: string;
    coreChatId: number;
    requestMsgId: number | null;
    requestMsgRef: string | null;
    createdAt: number;
    expiresAt: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO requests(request_id, op_id, chat_ref, core_chat_id, request_msg_id, request_msg_ref, created_at, expires_at, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
      )
      .run(
        input.requestId,
        input.opId,
        input.chatRef,
        input.coreChatId,
        input.requestMsgId,
        input.requestMsgRef,
        input.createdAt,
        input.expiresAt,
      );
  }

  setRequestMessage(requestId: string, coreMsgId: number, coreMsgRef: string): void {
    this.db
      .prepare("UPDATE requests SET request_msg_id = ?, request_msg_ref = ? WHERE request_id = ?")
      .run(coreMsgId, coreMsgRef, requestId);
  }

  getRequest(requestId: string): {
    requestId: string;
    opId: string;
    chatRef: string;
    coreChatId: number;
    requestMsgId: number | null;
    requestMsgRef: string | null;
    createdAt: number;
    expiresAt: number;
    state: RequestState;
    answeredAt: number | null;
    answerRef: string | null;
    closedReason: string | null;
  } | null {
    const r = this.db.prepare("SELECT * FROM requests WHERE request_id = ?").get(requestId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      requestId: r.request_id as string,
      opId: r.op_id as string,
      chatRef: r.chat_ref as string,
      coreChatId: r.core_chat_id as number,
      requestMsgId: (r.request_msg_id as number | null) ?? null,
      requestMsgRef: (r.request_msg_ref as string | null) ?? null,
      createdAt: r.created_at as number,
      expiresAt: r.expires_at as number,
      state: r.state as RequestState,
      answeredAt: (r.answered_at as number | null) ?? null,
      answerRef: (r.answer_ref as string | null) ?? null,
      closedReason: (r.closed_reason as string | null) ?? null,
    };
  }

  getOpenRequestByMessageId(coreMsgId: number): ReturnType<Ledger["getRequest"]> {
    const r = this.db
      .prepare("SELECT request_id FROM requests WHERE request_msg_id = ? AND state = 'open' ORDER BY created_at DESC LIMIT 1")
      .get(coreMsgId) as { request_id: string } | undefined;
    return r ? this.getRequest(r.request_id) : null;
  }

  closeRequest(requestId: string, answerRef: string, now: number, reason: string): boolean {
    const res = this.db
      .prepare(
        "UPDATE requests SET state = 'answered', answered_at = ?, answer_ref = ?, closed_reason = ? WHERE request_id = ? AND state = 'open'",
      )
      .run(now, answerRef, reason, requestId);
    return Number(res.changes ?? 0) > 0;
  }

  expireRequests(now: number): Array<{ requestId: string; opId: string; chatRef: string }> {
    const rows = this.db
      .prepare("SELECT request_id, op_id, chat_ref FROM requests WHERE state = 'open' AND expires_at <= ?")
      .all(now) as Array<{ request_id: string; op_id: string; chat_ref: string }>;
    for (const r of rows) {
      this.db.prepare("UPDATE requests SET state = 'expired', closed_reason = 'ttl' WHERE request_id = ?").run(r.request_id);
    }
    return rows.map((r) => ({ requestId: r.request_id, opId: r.op_id, chatRef: r.chat_ref }));
  }

  listOpenRequests(): Array<NonNullable<ReturnType<Ledger["getRequest"]>>> {
    const rows = this.db.prepare("SELECT request_id FROM requests WHERE state = 'open' ORDER BY created_at ASC").all() as Array<{
      request_id: string;
    }>;
    return rows.map((r) => this.getRequest(r.request_id)).filter((r): r is NonNullable<typeof r> => r !== null);
  }

  listRecentRequests(limit = 50): Array<NonNullable<ReturnType<Ledger["getRequest"]>>> {
    const rows = this.db
      .prepare("SELECT request_id FROM requests ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{ request_id: string }>;
    return rows.map((r) => this.getRequest(r.request_id)).filter((r): r is NonNullable<typeof r> => r !== null);
  }

  // ------------------------------------------------------ operator commands

  recordOperatorCommand(input: {
    coreMsgId: number;
    chatRef: string;
    senderRef: string;
    command: OperatorCommand;
    messageTs: number;
    receivedTs: number;
    disposition: string;
    appliedAt: number;
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO operator_commands(core_msg_id, chat_ref, sender_ref, command, message_ts, received_ts, disposition, applied_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.coreMsgId,
        input.chatRef,
        input.senderRef,
        input.command,
        input.messageTs,
        input.receivedTs,
        input.disposition,
        input.appliedAt,
      );
  }

  hasOperatorCommand(coreMsgId: number): boolean {
    const r = this.db.prepare("SELECT 1 AS x FROM operator_commands WHERE core_msg_id = ?").get(coreMsgId) as
      | { x: number }
      | undefined;
    return !!r;
  }

  getLastAppliedOperatorControl(senderRef: string): {
    senderRef: string;
    messageTs: number;
    msgId: number;
    command: OperatorCommand;
  } | null {
    const r = this.db
      .prepare(
        `SELECT * FROM operator_commands WHERE sender_ref = ? AND disposition = 'applied'
         ORDER BY message_ts DESC, core_msg_id DESC LIMIT 1`,
      )
      .get(senderRef) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      senderRef: r.sender_ref as string,
      messageTs: r.message_ts as number,
      msgId: r.core_msg_id as number,
      command: r.command as OperatorCommand,
    };
  }

  // ---------------------------------------------------------------- budgets

  recordOutboundSendBudget(opId: string, chatRef: string, now: number): void {
    this.db
      .prepare("INSERT OR IGNORE INTO budget_events(kind, chat_ref, ref_id, at) VALUES ('outbound_send', ?, ?, ?)")
      .run(chatRef, opId, now);
  }

  hasOutboundSendBudget(opId: string): boolean {
    const r = this.db
      .prepare("SELECT 1 AS x FROM budget_events WHERE kind = 'outbound_send' AND ref_id = ?")
      .get(opId) as { x: number } | undefined;
    return !!r;
  }

  getBudgetTimestamps(kind: "peer_turn_chat" | "peer_turn_profile" | "outbound_send", since: number, chatRef?: string): number[] {
    const rows = (
      chatRef !== undefined
        ? this.db
            .prepare("SELECT at FROM budget_events WHERE kind = ? AND chat_ref = ? AND at > ? ORDER BY at ASC")
            .all(kind, chatRef, since)
        : this.db
            .prepare("SELECT at FROM budget_events WHERE kind = ? AND at > ? ORDER BY at ASC")
            .all(kind, since)
    ) as Array<{ at: number }>;
    return rows.map((r) => r.at);
  }

  pruneBudgetEvents(before: number): void {
    this.db.prepare("DELETE FROM budget_events WHERE at < ?").run(before);
  }

  // -------------------------------------------------------------- proposals

  createProposal(input: {
    kind: "group_create" | "group_add";
    name: string | null;
    chatRef: string | null;
    contactRefs: string[];
    requestedByBatch: string | null;
    now: number;
  }): string {
    const id = newOpaqueId("prop", 10);
    this.db
      .prepare(
        `INSERT INTO proposals(proposal_id, kind, name, chat_ref, contact_refs, requested_by_batch, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, input.kind, input.name, input.chatRef, JSON.stringify(input.contactRefs), input.requestedByBatch, input.now);
    return id;
  }

  getProposal(id: string): {
    proposalId: string;
    kind: "group_create" | "group_add";
    name: string | null;
    chatRef: string | null;
    contactRefs: string[];
    requestedByBatch: string | null;
    state: "pending" | "executed" | "dismissed";
    result: unknown;
    createdAt: number;
    resolvedAt: number | null;
  } | null {
    const r = this.db.prepare("SELECT * FROM proposals WHERE proposal_id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      proposalId: r.proposal_id as string,
      kind: r.kind as "group_create" | "group_add",
      name: (r.name as string | null) ?? null,
      chatRef: (r.chat_ref as string | null) ?? null,
      contactRefs: JSON.parse(r.contact_refs as string) as string[],
      requestedByBatch: (r.requested_by_batch as string | null) ?? null,
      state: r.state as "pending" | "executed" | "dismissed",
      result: r.result ? JSON.parse(r.result as string) : null,
      createdAt: r.created_at as number,
      resolvedAt: (r.resolved_at as number | null) ?? null,
    };
  }

  setProposalState(id: string, state: "executed" | "dismissed", result: unknown, now: number): void {
    this.db
      .prepare("UPDATE proposals SET state = ?, result = ?, resolved_at = ? WHERE proposal_id = ?")
      .run(state, JSON.stringify(result ?? null), now, id);
  }

  listPendingProposals(limit = 50): Array<NonNullable<ReturnType<Ledger["getProposal"]>>> {
    const rows = this.db
      .prepare("SELECT proposal_id FROM proposals WHERE state = 'pending' ORDER BY created_at ASC LIMIT ?")
      .all(limit) as Array<{ proposal_id: string }>;
    return rows.map((r) => this.getProposal(r.proposal_id)).filter((p): p is NonNullable<typeof p> => p !== null);
  }

  // ------------------------------------------------------------- aggregates

  getUnresolvedCount(): number {
    const a = this.db
      .prepare("SELECT COUNT(*) AS n FROM incoming WHERE state = 'uncertain'")
      .get() as { n: number };
    const b = this.db
      .prepare("SELECT COUNT(*) AS n FROM outgoing WHERE state = 'uncertain'")
      .get() as { n: number };
    const c = this.db
      .prepare("SELECT COUNT(*) AS n FROM batches WHERE state = 'uncertain'")
      .get() as { n: number };
    return a.n + b.n + c.n;
  }

  getOpenRequestCount(): number {
    const r = this.db.prepare("SELECT COUNT(*) AS n FROM requests WHERE state = 'open'").get() as { n: number };
    return r.n;
  }

  getExpiredRequestCount(): number {
    const r = this.db.prepare("SELECT COUNT(*) AS n FROM requests WHERE state = 'expired'").get() as { n: number };
    return r.n;
  }

  getLastObservedActivity(): number | null {
    const a = this.db.prepare("SELECT MAX(observed_at) AS t FROM incoming").get() as { t: number | null };
    const b = this.db.prepare("SELECT MAX(updated_at) AS t FROM outgoing").get() as { t: number | null };
    const vals = [a.t, b.t].filter((v): v is number => typeof v === "number");
    return vals.length ? Math.max(...vals) : null;
  }
}

export function verifyMetaBindings(
  ledger: Ledger,
  binding: { name: string; generation: string },
): boolean {
  return ledger.getMeta("profile_name") === binding.name && ledger.getMeta("profile_generation") === binding.generation;
}
