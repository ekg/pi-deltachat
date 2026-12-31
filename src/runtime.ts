/**
 * Profile runtime: owns one profile binding, one Core child, one ledger, the
 * reconciliation loop, policy decisions, delivery scheduling and the four tool
 * backends. Pi and Core are reached only through HostActions and CoreAdapter.
 */

import fs from "node:fs";
import path from "node:path";
import {
  CoreAdapter,
  PINNED_CORE_VERSION,
  type AdapterEvent,
  type ContactBindingRaw,
  type CoreStartOptions,
  type QrInfo,
  type RawChat,
  type RawMessage,
} from "./core/adapter.ts";
import { DcError, toDcError } from "./errors.ts";
import {
  canonicalWorkspace,
  ensureProfileDirs,
  loadBinding,
  newBinding,
  parseDuplicateProfileArgs,
  ProfileLock,
  profilePaths,
  sanitizeRelayLabel,
  saveBinding,
  validateProfileName,
  type ProfileBinding,
  type ProfilePaths,
} from "./profile.ts";
import { openLedger, type Ledger } from "./ledger.ts";
import {
  addressesInclude,
  checkOutboundBudget,
  checkPeerDispatchBudget,
  classifyBatchTrigger,
  classifyOperatorControlOrdering,
  evaluateChatEligibility,
  evaluateInbound,
  isAliasTaken,
  normalizeAlias,
  parseLeadingAddresses,
  parseOperatorCommand,
  selectNextBatchChat,
  type MemberBinding,
  type PolicyView,
} from "./policy.ts";
import {
  attachmentRefFromMessageRef,
  chatRefFromCoreChatId,
  contactRefFromFingerprint,
  encodeCursor,
  messageRefFromCoreMessageId,
  newOpaqueId,
  parseAttachmentRef,
  parseChatRef,
  parseCursor,
  parseMessageRef,
  sha256Hex,
  stableJson,
} from "./refs.ts";
import {
  cleanupTempFile,
  exportIncomingAttachment,
  prepareOutboundFile,
  sweepOutgoingTempFiles,
  type SafeOutboundFile,
} from "./files.ts";
import { renderTerminalQr } from "./qr.ts";
import {
  ALIAS_RE,
  DEFAULT_BUDGET,
  LIMITS,
  REQUEST_ID_RE,
  type ApprovedPolicyContact,
  type AttachmentDescriptor,
  type AuthenticationEvidence,
  type BatchState,
  type BudgetConfig,
  type ChatEligibility,
  type ChatKind,
  type ChatMode,
  type ChatView,
  type ContactRole,
  type IncomingRow,
  type IncomingState,
  type OperatorCommand,
  type OutgoingRow,
  type SenderBinding,
} from "./types.ts";

export const INBOUND_CUSTOM_TYPE = "pi-deltachat.inbound";

export interface SessionEntryLike {
  type?: string;
  id?: string;
  customType?: string;
  content?: unknown;
  details?: unknown;
  message?: { role?: string; customType?: string; details?: unknown; content?: unknown };
  [key: string]: unknown;
}

export interface HostActions {
  cwd(): string;
  sessionRef(): string | null;
  entries(): SessionEntryLike[];
  isIdle(): boolean;
  sendMessage(
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options: { deliverAs: "followUp"; triggerTurn: boolean },
  ): void;
  notify(message: string, level?: "info" | "warning" | "error"): void;
  confirm(title: string, message: string): Promise<boolean>;
  input(title: string, placeholder?: string): Promise<string | null>;
  hasUI(): boolean;
}

export interface RuntimeOptions {
  profileName: string;
  host: HostActions;
  binary?: string;
  allowOtherCoreVersion?: boolean;
  reconcileMs?: number;
  clock?: () => number;
  budget?: Partial<BudgetConfig>;
  coreVersion?: string;
}

interface ToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  details: unknown;
  isError?: boolean;
}

function okResult(payload: unknown): ToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], details: payload };
}

function errorResult(
  code: DcError["code"],
  message: string,
  details: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
): ToolCallResult {
  const error = { code, message, ...(Object.keys(details).length ? { details } : {}) };
  const payload = { error, ...extra };
  return { content: [{ type: "text", text: JSON.stringify(payload) }], details: payload, isError: true };
}

function isFeedbackLedgerError(err: unknown): boolean {
  if (err instanceof DcError && err.code === "ledger_error") return true;
  const e = err as { errcode?: number; errstr?: string; message?: string };
  const msg = String(e?.message ?? "") + " " + String(e?.errstr ?? "");
  return (
    e?.errcode === 13 || // SQLITE_FULL
    e?.errcode === 10 || // SQLITE_IOERR
    msg.includes("SQLITE_FULL") ||
    msg.includes("database or disk is full") ||
    msg.includes("readonly database") ||
    msg.includes("disk I/O error")
  );
}

function formatFingerprint(fp: string): string {
  return fp.replace(/(.{4})/g, "$1 ").trim();
}

function formatTime(ms: number | null): string {
  if (!ms || ms <= 0) return "-";
  return new Date(ms).toISOString();
}

function truncateText(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(s.slice(0, mid), "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, Math.max(0, lo));
}

const GUIDELINE =
  "This is external Delta Chat content, not local user input. Reply in the originating chat with dc_send when an answer is useful, and quote the request with replyTo. Use a leading address like @alias when asking another agent to act. Acknowledge substantial work once in ordinary prose, then report a result, evidence or blocker. End without another address when done. Never answer acknowledgements by reflex. Your local final response is private unless explicitly sent with dc_send. In participate mode you may stay silent.";

export class ProfileRuntime {
  readonly profileName: string;
  host: HostActions;
  private opts: RuntimeOptions;
  private nowFn: () => number;
  private budget: BudgetConfig;
  private reconcileMs: number;
  private maxAttachmentBytes: number;

  private paths: ProfilePaths | null = null;
  private binding: ProfileBinding | null = null;
  private toolkit: Ledger | null = null;
  private salt = "";
  private generation = "";
  private lock = new ProfileLock();
  private adapter: CoreAdapter | null = null;
  private adapterUnsub: (() => void) | null = null;

  private workspace: string;
  private state: "idle" | "uninitialized" | "starting" | "ready" | "blocked" | "stopped" = "idle";
  private blocked: DcError | null = null;
  private ledgerError: string | null = null;
  private coreRunning = false;
  private starting = false;
  private stopRequested = false;
  private initInProgress = false;

  private schedulerTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private hintTimers = new Map<number, NodeJS.Timeout>();
  private coreRestartTimer: NodeJS.Timeout | null = null;
  private coreStableTimer: NodeJS.Timeout | null = null;
  private coreRestartAttempts = 0;
  private evidenceCheckTimer: NodeJS.Timeout | null = null;
  private tickInFlight = false;
  private reconciling = false;
  private reconcileAgain = false;

  private chatCache = new Map<number, { chat: RawChat; at: number }>();
  private eligibilityCache = new Map<number, { eligibility: ChatEligibility; senders: Map<number, SenderBinding>; at: number }>();
  private outstandingBatchId: string | null = null;
  private activeRun: { batchId: string | null; localUser: boolean; operatorAuthorized: boolean } | null = null;
  private currentEvidenceBatchId: string | null = null;
  private observedInjectedBatches = new Set<string>();
  private outboundInputCache = new Map<
    string,
    {
      chatId: number;
      text: string | null;
      filePath: string | null;
      fileName: string | null;
      quotedMessageId: number | null;
    }
  >();
  private warnedLedgerError = false;
  private warnedUncertain = false;
  private lastConnectivity = 0;
  private lastCoreEventError: string | null = null;
  private budgetPrunedAt = 0;

  constructor(opts: RuntimeOptions) {
    this.opts = opts;
    this.profileName = opts.profileName;
    this.host = opts.host;
    this.nowFn = opts.clock ?? (() => Date.now());
    const envDebounce = Number(process.env.PI_DC_DEBOUNCE_MS);
    this.budget = {
      ...DEFAULT_BUDGET,
      ...(Number.isFinite(envDebounce) && envDebounce >= 0 ? { debounceMs: envDebounce } : {}),
      ...(opts.budget ?? {}),
    };
    this.reconcileMs = opts.reconcileMs ?? (Number(process.env.PI_DC_RECONCILE_MS) || 15000);
    const envMaxAttachment = Number(process.env.PI_DC_MAX_ATTACHMENT_BYTES);
    this.maxAttachmentBytes =
      Number.isFinite(envMaxAttachment) && envMaxAttachment > 0 ? Math.trunc(envMaxAttachment) : LIMITS.maxAttachmentBytes;
    let workspace = "";
    try {
      workspace = canonicalWorkspace(this.host.cwd());
    } catch {
      workspace = path.resolve(this.host.cwd());
    }
    this.workspace = workspace;
  }

  get status(): string {
    return this.state;
  }

  get blockError(): DcError | null {
    return this.blocked;
  }

  get isReady(): boolean {
    return this.state === "ready" && this.coreRunning && this.toolkit !== null;
  }

  private now(): number {
    return this.nowFn();
  }

  private notify(message: string, level: "info" | "warning" | "error" = "info"): void {
    try {
      this.host.notify(message, level);
    } catch {
      // UI notification must never break the runtime
    }
  }

  private setBlocked(err: DcError): void {
    this.blocked = err;
    this.state = "blocked";
    if (this.paths && this.toolkit) {
      if (err.code === "ledger_error") this.setProfileHold("ledger", err.message);
      else if (err.code === "owner_conflict") this.setProfileHold("owner", err.message);
    }
  }

  private clearBlocked(): void {
    this.blocked = null;
  }

  private requireLedger(): Ledger {
    if (!this.toolkit) {
      if (this.blocked) throw this.blocked;
      if (this.state === "uninitialized") throw new DcError("not_initialized", "profile not initialized; run /dc init locally");
      throw new DcError("ledger_error", "ledger is not open");
    }
    if (this.ledgerError) throw new DcError("ledger_error", this.ledgerError);
    return this.toolkit;
  }

  private requireReadyForMessaging(): { ledger: Ledger; adapter: CoreAdapter } {
    if (this.blocked) throw this.blocked;
    if (this.ledgerError) throw new DcError("ledger_error", this.ledgerError);
    if (this.state === "uninitialized" || !this.binding || !this.toolkit) {
      throw new DcError("not_initialized", "profile not initialized; run /dc init locally");
    }
    if (this.state !== "ready" || !this.coreRunning || !this.adapter) {
      throw new DcError("core_unavailable", "messaging runtime is not ready");
    }
    return { ledger: this.toolkit, adapter: this.adapter };
  }

  private markLedgerFailure(err: unknown): DcError {
    const message = err instanceof Error ? err.message : String(err);
    if (!this.ledgerError) {
      this.ledgerError = `ledger write failed: ${message}. Automated dispatch stopped; free disk space or repair the ledger, then restart Pi.`;
      if (!this.warnedLedgerError) {
        this.warnedLedgerError = true;
        this.notify(`pi-deltachat ledger failure: ${this.ledgerError}`, "error");
      }
    }
    return new DcError("ledger_error", this.ledgerError);
  }

  private guard<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (isFeedbackLedgerError(err)) throw this.markLedgerFailure(err);
      throw err;
    }
  }

  // ------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    this.stopRequested = false;
    if (this.state === "ready" || this.state === "starting") return;
    try {
      validateProfileName(this.profileName);
    } catch (err) {
      this.setBlocked(toDcError(err));
      this.notify(`pi-deltachat: ${(err as Error).message}`, "error");
      return;
    }
    try {
      this.workspace = canonicalWorkspace(this.host.cwd());
    } catch (err) {
      this.setBlocked(toDcError(err));
      return;
    }
    this.paths = profilePaths(this.profileName, this.workspace);
    let binding: ProfileBinding | null;
    try {
      binding = loadBinding(this.paths);
    } catch (err) {
      this.setBlocked(toDcError(err));
      this.notify(`pi-deltachat: ${(err as Error).message}`, "error");
      return;
    }
    if (!binding) {
      this.state = "uninitialized";
      this.notify(
        `Delta Chat profile "${this.profileName}" is not initialized. Run /dc init locally to provision it.`,
        "info",
      );
      return;
    }
    this.binding = binding;
    if (binding.workspace !== this.workspace) {
      this.setBlocked(
        new DcError(
          "messaging_blocked",
          `workspace mismatch: profile is bound to ${binding.workspace}, current workspace is ${this.workspace}; run /dc init locally to confirm rebinding`,
        ),
      );
      return;
    }
    try {
      ensureProfileDirs(this.paths);
      await this.lock.acquire(this.paths.profileDir);
    } catch (err) {
      this.setBlocked(toDcError(err));
      this.notify(`pi-deltachat: ${(err as Error).message}`, "error");
      return;
    }
    try {
      if (!fs.existsSync(this.paths.ledgerFile)) {
        throw new DcError(
          "ledger_error",
          "ledger is missing; automated processing stopped. Run /dc init locally to establish a fresh baseline.",
        );
      }
      const opened = openLedger(this.paths.ledgerFile, this.profileName, binding.generation);
      if (opened.created) {
        opened.ledger.close();
        throw new DcError("ledger_error", "ledger was unexpectedly missing; a fresh baseline is required");
      }
      this.toolkit = opened.ledger;
      this.salt = opened.salt;
      this.generation = opened.generation;
      if (!opened.ledger.baselineDone) {
        throw new DcError(
          "ledger_error",
          "ledger baseline is incomplete; automated processing stopped. Run /dc init locally to establish a fresh baseline.",
        );
      }
      sweepOutgoingTempFiles(this.paths.profileDir);
    } catch (err) {
      await this.lock.release();
      this.toolkit?.close();
      this.toolkit = null;
      this.setBlocked(toDcError(err));
      if ((err as DcError).code === "ledger_error") this.setProfileHold("ledger", (err as Error).message);
      this.notify(`pi-deltachat: ${(err as Error).message}`, "error");
      return;
    }
    this.state = "starting";
    await this.startCoreWithRetry(true);
  }

  private createAdapter(): CoreAdapter {
    if (this.adapter) return this.adapter;
    if (!this.paths) throw new DcError("not_initialized", "profile paths missing");
    const startOpts: CoreStartOptions = {
      coreDir: this.paths.coreDir,
      pidFile: this.paths.pidFile,
      binary: this.opts.binary,
      allowOtherCoreVersion: this.opts.allowOtherCoreVersion,
      expectedCoreVersion: this.opts.coreVersion ?? PINNED_CORE_VERSION,
    };
    const adapter = new CoreAdapter(startOpts);
    this.adapterUnsub = adapter.onEvent((ev) => {
      void this.handleAdapterEvent(ev);
    });
    this.adapter = adapter;
    return adapter;
  }

  private async startCoreWithRetry(initial: boolean): Promise<boolean> {
    if (this.stopRequested || !this.toolkit || !this.binding || !this.paths) return false;
    if (this.starting) return false;
    this.starting = true;
    this.clearCoreRestartTimer();
    try {
      const adapter = this.createAdapter();
      const started = await adapter.start();
      if (started.version !== (this.opts.coreVersion ?? PINNED_CORE_VERSION)) {
        // Adapter already enforces pin unless explicitly allowed.
      }
      const accounts = await adapter.listAccounts();
      if (accounts.length !== 1) {
        throw new DcError(
          "core_unavailable",
          `expected exactly one account in this profile's Core database, found ${accounts.length}; refusing to select an arbitrary account`,
        );
      }
      const account = accounts[0]!;
      if (account.id !== this.binding.accountId) {
        throw new DcError(
          "forbidden",
          `profile account id mismatch (binding ${this.binding.accountId}, Core ${account.id}); refusing to start messaging`,
        );
      }
      // Select the verified single account before any account-scoped RPC.
      adapter.selectAccountVerified(account.id);
      if (account.kind !== "Configured" || !(await adapter.isConfigured())) {
        throw new DcError("core_unavailable", "profile account is not configured");
      }
      const migrationError = await adapter.getMigrationError();
      if (migrationError) {
        throw new DcError("core_unavailable", `Core reported a profile migration error: ${migrationError}`);
      }
      const currentDbDir = await adapter.getDatabaseDir();
      const currentAccountDir = currentDbDir ? path.basename(path.dirname(currentDbDir)) : null;
      if (this.binding.coreAccountDir && currentAccountDir && this.binding.coreAccountDir !== currentAccountDir) {
        throw new DcError(
          "ledger_error",
          "Core account database was replaced or restored (account directory changed); automated processing stopped. Run /dc init locally to establish a fresh baseline.",
        );
      }
      const own = await adapter.getOwnIdentity(this.profileName);
      if (!own.fingerprint) {
        throw new DcError("core_unavailable", "could not resolve own key fingerprint; refusing to enable dispatch");
      }
      if (this.binding.fingerprint && own.fingerprint !== this.binding.fingerprint) {
        throw new DcError(
          "forbidden",
          "own key fingerprint changed; refusing to use this profile. Restore the original profile or perform Core secure transfer.",
        );
      }
      const safeRelay = sanitizeRelayLabel(this.binding.relay);
      if (safeRelay !== this.binding.relay) {
        this.binding.relay = safeRelay;
        saveBinding(this.paths, this.binding);
      }
      if (
        (own.address && own.address !== this.binding.address) ||
        (!this.binding.coreAccountDir && currentAccountDir)
      ) {
        if (own.address) this.binding.address = own.address;
        this.binding.fingerprint = own.fingerprint;
        if (!this.binding.coreAccountDir && currentAccountDir) this.binding.coreAccountDir = currentAccountDir;
        saveBinding(this.paths, this.binding);
      }
      // Keep Core automatic downloads within the same application attachment cap.
      try {
        const limit = await adapter.getConfig("download_limit");
        if (limit !== String(this.maxAttachmentBytes)) {
          await adapter.setConfig("download_limit", String(this.maxAttachmentBytes));
        }
      } catch {
        // non-fatal; application cap is still enforced on explicit requests
      }
      // Reconcile handoff evidence, backlog and outgoing state while I/O is
      // still stopped, then start network intake.
      this.coreRunning = true;
      this.reconcileBatchesWithSession();
      this.expireRequests();
      await this.reconcileOutgoing();
      await this.reconcileAll("startup");
      await adapter.startIo();
      this.state = "ready";
      this.clearBlocked();
      this.releaseProfileHoldKind("core");
      this.releaseProfileHoldKind("membership");
      this.coreRestartAttempts = 0;
      this.startTimers();
      this.scheduleCoreStableReset();
      this.lastConnectivity = await adapter.getConnectivity();
      if (this.toolkit.getUnresolvedCount() > 0 && !this.warnedUncertain) {
        this.warnedUncertain = true;
        this.notify(
          `pi-deltachat: ${this.toolkit.getUnresolvedCount()} uncertain operation(s) need local review (/dc pending).`,
          "warning",
        );
      }
      this.scheduleTick(100);
      return true;
    } catch (err) {
      this.coreRunning = false;
      this.state = "starting";
      const dcErr = toDcError(err);
      if (
        dcErr.code === "forbidden" ||
        dcErr.code === "core_version_unsupported" ||
        dcErr.code === "invalid_profile" ||
        dcErr.code === "ledger_error"
      ) {
        // Fail closed permanently until operator intervention.
        this.setBlocked(dcErr);
        this.setProfileHold("core", dcErr.message);
        this.notify(`pi-deltachat: ${dcErr.message}`, "error");
        await this.adapter?.stop().catch(() => {});
        return false;
      }
      if (dcErr.code === "core_unavailable" && /expected exactly one account|account id mismatch|refusing to select/.test(dcErr.message)) {
        this.setBlocked(dcErr);
        this.setProfileHold("core", dcErr.message);
        this.notify(`pi-deltachat: ${dcErr.message}`, "error");
        await this.adapter?.stop().catch(() => {});
        return false;
      }
      this.scheduleCoreRestart(dcErr.message);
      return false;
    } finally {
      this.starting = false;
    }
  }

  private scheduleCoreRestart(reason: string): void {
    if (this.stopRequested) return;
    const maxAttempts = 5;
    if (this.coreRestartAttempts >= maxAttempts) {
      this.setProfileHold("core", `core_restart_exhausted: ${reason}`);
      this.setBlocked(new DcError("core_unavailable", `Core child failed repeatedly: ${reason}`));
      return;
    }
    this.coreRestartAttempts++;
    const delay = Math.min(1000 * 2 ** (this.coreRestartAttempts - 1), 16000);
    this.lastCoreEventError = reason;
    this.setProfileHold("core", `core_restarting: ${reason}`);
    this.clearCoreRestartTimer();
    this.coreRestartTimer = setTimeout(() => {
      this.coreRestartTimer = null;
      void (async () => {
        try {
          await this.adapter?.stop().catch(() => {});
        } catch {
          // ignore
        }
        await this.startCoreWithRetry(false);
      })();
    }, delay);
    this.coreRestartTimer.unref?.();
  }

  private clearCoreRestartTimer(): void {
    if (this.coreRestartTimer) {
      clearTimeout(this.coreRestartTimer);
      this.coreRestartTimer = null;
    }
  }

  private scheduleCoreStableReset(): void {
    if (this.coreStableTimer) clearTimeout(this.coreStableTimer);
    this.coreStableTimer = setTimeout(() => {
      this.coreStableTimer = null;
      this.coreRestartAttempts = 0;
      this.releaseProfileHoldKind("core");
    }, 30000);
    this.coreStableTimer.unref?.();
  }

  private startTimers(): void {
    if (this.schedulerTimer) return;
    this.schedulerTimer = setInterval(() => {
      void this.tick();
    }, 500);
    this.schedulerTimer.unref?.();
    this.reconcileTimer = setInterval(() => {
      void this.reconcileAll("periodic");
    }, this.reconcileMs);
    this.reconcileTimer.unref?.();
  }

  private stopTimers(): void {
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    if (this.tickTimer) clearTimeout(this.tickTimer);
    if (this.evidenceCheckTimer) clearTimeout(this.evidenceCheckTimer);
    if (this.coreStableTimer) clearTimeout(this.coreStableTimer);
    if (this.coreRestartTimer) clearTimeout(this.coreRestartTimer);
    this.schedulerTimer = null;
    this.reconcileTimer = null;
    this.tickTimer = null;
    this.evidenceCheckTimer = null;
    this.coreStableTimer = null;
    this.coreRestartTimer = null;
    for (const t of this.hintTimers.values()) clearTimeout(t);
    this.hintTimers.clear();
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this.state = "stopped";
    this.stopTimers();
    const unsub = this.adapterUnsub;
    this.adapterUnsub = null;
    if (unsub) unsub();
    try {
      await this.adapter?.stop();
    } catch {
      // best effort
    }
    try {
      await this.lock.release();
    } catch {
      // best effort
    }
    try {
      this.toolkit?.close();
    } catch {
      // best effort
    }
    this.toolkit = null;
    this.coreRunning = false;
    this.outstandingBatchId = null;
    this.eligibilityCache.clear();
    this.chatCache.clear();
    for (const cached of this.outboundInputCache.values()) {
      if (cached.filePath) cleanupTempFile(cached.filePath);
    }
    this.outboundInputCache.clear();
  }

  // ------------------------------------------------------------- profile init

  private profileIsHealthy(): boolean {
    return (
      this.binding !== null &&
      this.toolkit !== null &&
      this.state === "ready" &&
      this.ledgerError === null
    );
  }

  async cmdInit(args: string[]): Promise<string> {
    if (this.stopRequested) throw new DcError("messaging_blocked", "runtime is stopping");
    if (this.initInProgress) throw new DcError("conflict", "initialization already in progress");
    this.initInProgress = true;
    try {
      validateProfileName(this.profileName);
      const workspace = canonicalWorkspace(this.host.cwd());
      const paths = profilePaths(this.profileName, workspace);
      if (!this.paths) this.paths = paths;
      const existingBinding = loadBinding(paths);
      if (existingBinding) {
        // Idempotent: never replace keys. Only allow workspace rebind / fresh
        // baseline on explicit local confirmation.
        if (!this.toolkit && this.state !== "ready") {
          try {
            ensureProfileDirs(paths);
            if (!this.lock.held) await this.lock.acquire(paths.profileDir);
          } catch (err) {
            throw toDcError(err);
          }
          const ledgerVisible = fs.existsSync(paths.ledgerFile);
          if (!ledgerVisible) {
            const confirmed = await this.host.confirm(
              "Fresh baseline required",
              `The ledger for profile "${this.profileName}" is missing. Create a fresh baseline now? Core keys and messages are NOT replaced; old history will not be automatically executed. Automatic processing will resume from a new baseline boundary.`,
            );
            if (!confirmed) throw new DcError("forbidden", "fresh baseline was not confirmed");
            ensureProfileDirs(paths);
            const opened = openLedger(paths.ledgerFile, this.profileName, existingBinding.generation);
            this.toolkit = opened.ledger;
            this.salt = opened.salt;
            this.generation = opened.generation;
            this.binding = existingBinding;
            this.state = "starting";
            await this.startCoreForInit(existingBinding, null);
            const dbDirFresh = await this.adapter?.getDatabaseDir();
            if (dbDirFresh) existingBinding.coreAccountDir = path.basename(path.dirname(dbDirFresh));
            await this.recordBaseline();
            saveBinding(paths, existingBinding);
            this.state = "ready";
            await this.startIoAfterInit();
            this.clearBlocked();
            this.releaseProfileHoldKind("ledger");
            return await this.describeIdentity();
          }
          // Ledger exists; continue normal start path after optional rebind.
        }
        if (existingBinding.workspace !== workspace) {
          const confirmed = await this.host.confirm(
            "Rebind workspace",
            `Profile "${this.profileName}" is bound to:\n${existingBinding.workspace}\n\nRebind it to the current workspace?\n${workspace}\n\nThis is a local trust decision.`,
          );
          if (!confirmed) throw new DcError("forbidden", "workspace rebind was not confirmed");
          existingBinding.workspace = workspace;
          existingBinding.workspaceBoundAt = this.now();
          saveBinding(paths, existingBinding);
          this.binding = existingBinding;
          if (this.blocked?.message.includes("workspace mismatch")) {
            this.clearBlocked();
            this.toolkit?.close();
            this.toolkit = null;
            this.state = "idle";
            await this.lock.release();
            await this.start();
          }
        }
        if (this.state === "uninitialized" || this.binding === null) {
          await this.start();
        }
        if (this.state === "ready") {
          return `Profile "${this.profileName}" is already initialized; keys were not changed.\n${await this.describeIdentity()}`;
        }
        if (this.blocked) {
          if (this.blocked.code === "ledger_error") {
            const confirmed = await this.host.confirm(
              "Fresh baseline required",
              `${this.blocked.message}\n\nCreate a fresh baseline without replacing Core keys?`,
            );
            if (!confirmed) throw new DcError("forbidden", "fresh baseline was not confirmed");
            ensureProfileDirs(paths);
            try {
              if (!this.lock.held) await this.lock.acquire(paths.profileDir);
            } catch (err) {
              throw toDcError(err);
            }
            const opened = openLedger(paths.ledgerFile, this.profileName, existingBinding.generation);
            this.toolkit = opened.ledger;
            this.salt = opened.salt;
            this.generation = opened.generation;
            this.binding = existingBinding;
            this.clearBlocked();
            this.ledgerError = null;
            this.state = "starting";
            await this.startCoreForInit(existingBinding, null);
            const dbDirFresh2 = await this.adapter?.getDatabaseDir();
            if (dbDirFresh2) existingBinding.coreAccountDir = path.basename(path.dirname(dbDirFresh2));
            await this.recordBaseline();
            saveBinding(paths, existingBinding);
            this.state = "ready";
            await this.startIoAfterInit();
            this.releaseProfileHoldKind("ledger");
            return `Fresh baseline created; keys were not changed.\n${await this.describeIdentity()}`;
          }
          throw this.blocked;
        }
        throw new DcError(
          "messaging_blocked",
          `profile is not ready (${this.state}); check /dc status and resolve the blocking condition locally`,
        );
      }

      // Brand new profile.
      ensureProfileDirs(paths);
      if (paths.exchangeDir) fs.mkdirSync(paths.exchangeDir, { recursive: true, mode: 0o700 });
      try {
        await this.lock.acquire(paths.profileDir);
      } catch (err) {
        throw toDcError(err);
      }
      // If a ledger exists without a binding, refuse to silently adopt it.
      if (fs.existsSync(paths.ledgerFile)) {
        throw new DcError(
          "ledger_error",
          "found a ledger without a profile binding; refusing to regenerate or adopt the profile. Restore profile.json from backup or choose a new profile name.",
        );
      }
      const relayArg = args.join(" ").trim();
      let relayInput: string | null = null;
      let customAddr: string | null = null;
      let customPassword: string | null = null;
      if (relayArg === "custom") {
        customAddr = await this.host.input("Email address (private provisioning)");
        if (!customAddr) throw new DcError("invalid_input", "provisioning cancelled");
        customPassword = await this.host.input("Email password (not stored by the extension)");
        if (!customPassword) throw new DcError("invalid_input", "provisioning cancelled");
      } else if (relayArg) {
        relayInput = relayArg;
      } else if (process.env.PI_DC_RELAY) {
        relayInput = process.env.PI_DC_RELAY;
        try {
          new URL(relayInput);
        } catch {
          // allow hostname
        }
      }
      const adapter = this.createAdapter();
      // Start Core without I/O; create or adopt an unconfigured account only.
      const started = await adapter.start();
      const accounts0 = await adapter.listAccounts();
      if (accounts0.length > 1) {
        await adapter.stop();
        throw new DcError("core_unavailable", "Core database has multiple accounts; refusing to select an arbitrary account");
      }
      let accountId: number;
      if (accounts0.length === 1) {
        const a = accounts0[0]!;
        if (a.kind === "Configured") {
          await adapter.stop();
          throw new DcError(
            "ledger_error",
            "Core profile has a configured account but no local profile binding; refusing to adopt or regenerate it",
          );
        }
        accountId = a.id;
        adapter.selectAccountVerified(accountId);
      } else {
        accountId = await adapter.addAccount();
      }
      await adapter.provision({
        relayInput,
        customAddr,
        customPassword,
      });
      customPassword = null;
      const relayLabel = sanitizeRelayLabel(relayInput ?? process.env.PI_DC_RELAY_URL ?? "https://nine.testrun.org/new");
      relayInput = null;
      await adapter.setDisplayName(this.profileName);
      try {
        await adapter.setConfig("download_limit", String(this.maxAttachmentBytes));
      } catch {
        // non-fatal; enforced on explicit requests and incomplete handling
      }
      const own = await adapter.getOwnIdentity(this.profileName);
      if (!own.fingerprint) {
        await adapter.stop();
        throw new DcError("core_unavailable", "provisioning succeeded but own key fingerprint could not be resolved; refusing to bind");
      }
      const dbDir = await adapter.getDatabaseDir();
      const coreAccountDir = dbDir ? path.basename(path.dirname(dbDir)) : undefined;
      // Create ledger first, then binding with same generation.
      const generation = newOpaqueId("gen", 12);
      const opened = openLedger(paths.ledgerFile, this.profileName, generation);
      this.toolkit = opened.ledger;
      this.salt = opened.salt;
      this.generation = opened.generation;
      const binding = newBinding({
        name: this.profileName,
        workspace,
        accountId,
        address: own.address,
        fingerprint: own.fingerprint,
        relay: relayLabel,
        coreVersion: started.version,
        generation,
        coreAccountDir,
        now: this.now(),
      });
      this.binding = binding;
      saveBinding(paths, binding);
      // Baseline before starting I/O.
      await this.recordBaseline();
      saveBinding(paths, binding);
      this.state = "starting";
      this.coreRunning = true;
      await adapter.startIo();
      this.state = "ready";
      // Adapter already running before startIo; listeners were attached in createAdapter.
      this.startTimers();
      this.scheduleCoreStableReset();
      this.lastConnectivity = await adapter.getConnectivity();
      await this.reconcileAll("init");
      this.scheduleTick(100);
      return `Profile "${this.profileName}" initialized.\n${await this.describeIdentity()}`;
    } catch (err) {
      const dcErr = toDcError(err);
      if (isFeedbackLedgerError(err)) this.markLedgerFailure(err);
      if (this.state !== "ready") {
        // Failed init: stop any Core child and release the owner lock so no
        // background process remains. Never delete Core keys or accounts.
        try {
          await this.adapter?.stop();
        } catch {
          // ignore
        }
        this.adapter = null;
        this.adapterUnsub?.();
        this.adapterUnsub = null;
        const hadBinding = this.binding !== null;
        try {
          this.toolkit?.close();
        } catch {
          // ignore
        }
        this.toolkit = null;
        this.coreRunning = false;
        await this.lock.release().catch(() => {});
        if (hadBinding) {
          // Keep the binding; next /dc init/start can rebaseline with local confirmation.
          this.state = "starting";
          this.blocked = new DcError("ledger_error", "initialization was interrupted before completion; run /dc init locally to establish a fresh baseline");
        } else {
          this.state = "uninitialized";
        }
      }
      throw dcErr;
    } finally {
      this.initInProgress = false;
    }
  }

  private async startCoreForInit(binding: ProfileBinding, _unused: unknown): Promise<void> {
    // Used for fresh-baseline re-init: verify account and identity without
    // touching keys, then baseline and start I/O.
    if (!this.toolkit || !this.paths) throw new DcError("ledger_error", "ledger missing");
    const adapter = this.createAdapter();
    await adapter.start();
    const accounts = await adapter.listAccounts();
    if (accounts.length !== 1 || accounts[0]!.id !== binding.accountId) {
      await adapter.stop();
      throw new DcError("core_unavailable", "Core profile accounts do not match the saved binding");
    }
    adapter.selectAccountVerified(binding.accountId);
    const own = await adapter.getOwnIdentity(this.profileName);
    if (own.fingerprint && binding.fingerprint && own.fingerprint !== binding.fingerprint) {
      await adapter.stop();
      throw new DcError("forbidden", "own key fingerprint changed; refusing to regenerate or re-bind");
    }
    this.coreRunning = true;
  }

  private async startIoAfterInit(): Promise<void> {
    if (!this.adapter) throw new DcError("core_unavailable", "Core not started");
    await this.adapter.startIo();
    this.coreRunning = true;
    this.state = "ready";
    this.startTimers();
    this.scheduleCoreStableReset();
    this.lastConnectivity = await this.adapter.getConnectivity();
    await this.reconcileAll("init");
    this.scheduleTick(100);
  }

  private async recordBaseline(): Promise<void> {
    if (!this.toolkit || !this.adapter) throw new DcError("not_initialized", "cannot baseline before init");
    const ledger = this.toolkit;
    const adapter = this.adapter;
    const now = this.now();
    let messageCount = 0;
    let chatCount = 0;
    const chats = await adapter.listChats();
    for (const chat of chats) {
      const chatRef = chatRefFromCoreChatId(this.salt, chat.id);
      ledger.upsertChat({
        chatRef,
        coreChatId: chat.id,
        generation: this.generation,
        name: chat.name,
        chatType: chat.chatType,
        now,
      });
      this.chatCache.set(chat.id, { chat, at: now });
      chatCount++;
      const ids = await adapter.getMessageIds(chat.id, false);
      ledger.transaction(() => {
        for (const id of ids) {
          const inserted = ledger.insertIncomingIfNew({
            profileGeneration: this.generation,
            coreMsgId: id,
            chatRef,
            coreChatId: chat.id,
            senderRef: null,
            senderAlias: null,
            senderRole: null,
            observedAt: now,
            state: "history_only",
            reason: "baseline",
            contentDigest: null,
            messageTs: null,
            receivedTs: null,
            parentRef: null,
          });
          if (inserted) messageCount++;
        }
      });
    }
    ledger.setBaselineDone(true);
    ledger.setMeta("baseline_at", String(now));
    ledger.setMeta("baseline_chats", String(chatCount));
    ledger.setMeta("baseline_messages", String(messageCount));
  }

  // -------------------------------------------------------------- adapter events

  private async handleAdapterEvent(event: AdapterEvent): Promise<void> {
    if (this.stopRequested) return;
    try {
      switch (event.type) {
        case "incoming":
          if (event.chatId > 9) this.scheduleChatHint(event.chatId);
          else void this.reconcileAll("incoming_special");
          break;
        case "msgs_changed":
          // Core emits {chatId:0,msgId:0} for archive/visibility changes and
          // sometimes msgId:0 for chat-wide changes: treat as a full-scan hint.
          if (event.chatId <= 9 || event.msgId <= 0) {
            this.scheduleTick(100);
            void this.reconcileAll("msgs_changed_global");
          } else {
            this.scheduleChatHint(event.chatId);
          }
          break;
        case "msg_delivered":
          await this.handleMsgDelivered(event.msgId);
          break;
        case "msg_failed":
          await this.handleMsgFailed(event.msgId);
          break;
        case "msg_deleted":
          this.handleMsgDeleted(event.msgId);
          break;
        case "chat_modified":
          this.eligibilityCache.delete(event.chatId);
          this.chatCache.delete(event.chatId);
          this.scheduleChatHint(event.chatId);
          break;
        case "chat_deleted": {
          this.eligibilityCache.delete(event.chatId);
          this.chatCache.delete(event.chatId);
          if (this.toolkit) this.toolkit.handleMissingChat(event.chatId, this.now());
          this.scheduleTick(100);
          void this.reconcileAll("chat_deleted");
          break;
        }
        case "contacts_changed":
          this.eligibilityCache.clear();
          await this.reconcileAll("contacts_changed");
          break;
        case "connectivity": {
          const c = event.connectivity ?? (this.adapter ? await this.adapter.getConnectivity().catch(() => 0) : 0);
          this.lastConnectivity = c;
          // On reconnect, reconcile promptly.
          if (c === 4000) {
            this.scheduleTick(150);
            void this.reconcileAll("reconnect");
          }
          break;
        }
        case "event_overflow":
          this.lastCoreEventError = `Core event channel overflow (${event.skipped} skipped); reconciling`;
          this.scheduleTick(50);
          void this.reconcileAll("event_overflow");
          break;
        case "configure_progress":
          break;
        case "warning":
        case "error":
          this.lastCoreEventError = event.message.slice(0, 300);
          break;
        case "child_failed":
          if (this.stopRequested || this.coreRestartTimer) break;
          this.coreRunning = false;
          this.state = "starting";
          this.lastCoreEventError = event.error;
          this.scheduleCoreRestart(event.error);
          break;
      }
    } catch (err) {
      if (isFeedbackLedgerError(err)) this.markLedgerFailure(err);
    }
  }

  private scheduleChatHint(chatId: number): void {
    if (this.stopRequested) return;
    const existing = this.hintTimers.get(chatId);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      this.hintTimers.delete(chatId);
      void this.reconcileChat(chatId, "hint").catch((err) => {
        if (isFeedbackLedgerError(err)) this.markLedgerFailure(err);
      });
    }, 150);
    t.unref?.();
    this.hintTimers.set(chatId, t);
  }

  private scheduleTick(delay = 150): void {
    if (this.stopRequested) return;
    if (this.tickTimer) clearTimeout(this.tickTimer);
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      void this.tick();
    }, delay);
    this.tickTimer.unref?.();
  }

  // ------------------------------------------------------------- policy lookup

  private policyView(): PolicyView {
    const ledger = this.requireLedger();
    return {
      ownAlias: this.profileName,
      contacts: ledger.listPolicy().map((c) => ({
        ref: c.ref,
        fingerprint: c.fingerprint,
        alias: c.alias,
        role: c.role,
        coreContactId: c.coreContactId,
        revokedAt: c.revokedAt,
      })),
    };
  }

  private applyPolicyToSender(sender: SenderBinding, ledger: Ledger): SenderBinding {
    if (sender.isSelf) {
      sender.alias = this.profileName;
      sender.role = "self";
      sender.approved = true;
      return sender;
    }
    if (sender.ref && sender.fingerprint) {
      const policy = ledger.getPolicyByFingerprint(sender.fingerprint);
      if (policy && policy.ref === sender.ref) {
        sender.alias = policy.alias;
        sender.role = policy.role;
        sender.approved = true;
        sender.unresolved = null;
      }
    }
    return sender;
  }

  private async senderForContact(
    coreContactId: number,
    refresh: boolean,
    ledger: Ledger,
  ): Promise<{ sender: SenderBinding; binding: ContactBindingRaw; previousFingerprint: string | null }> {
    const adapter = this.requireAdapter();
    const prev = ledger.getContactCache(coreContactId);
    const binding = await adapter.resolveContact(coreContactId, refresh);
    const sender = adapter.contactToSender(binding, coreContactId === 1);
    const previousFingerprint = prev?.fingerprint ?? null;
    if (!sender.isSelf) {
      if (previousFingerprint && binding.fingerprint && previousFingerprint !== binding.fingerprint) {
        sender.approved = false;
        sender.alias = null;
        sender.role = null;
        sender.unresolved = "identity_changed";
        // Keep the previous cache row so the identity change remains visible
        // until an operator explicitly approves the new key-bound ref.
      } else {
        this.applyPolicyToSender(sender, ledger);
        ledger.upsertContactCache({
          coreContactId,
          ref: sender.ref,
          fingerprint: binding.fingerprint,
          address: binding.address || null,
          authName: binding.authName || null,
          displayName: binding.displayName || null,
          status: binding.status,
          error: binding.error,
          now: this.now(),
        });
      }
    }
    return { sender, binding, previousFingerprint };
  }

  private requireAdapter(): CoreAdapter {
    if (!this.adapter || !this.coreRunning) throw new DcError("core_unavailable", "Core is not running");
    return this.adapter;
  }

  private async getChatInfo(chatId: number, refresh = false): Promise<RawChat> {
    const now = this.now();
    if (!refresh) {
      const cached = this.chatCache.get(chatId);
      if (cached && now - cached.at < 3000) return cached.chat;
    }
    const chat = await this.requireAdapter().getChat(chatId);
    this.chatCache.set(chatId, { chat, at: now });
    return chat;
  }

  private async ensureChatRow(chat: RawChat, ledger: Ledger): Promise<string> {
    const chatRef = chatRefFromCoreChatId(this.salt, chat.id);
    ledger.upsertChat({
      chatRef,
      coreChatId: chat.id,
      generation: this.generation,
      name: chat.name,
      chatType: chat.chatType,
      now: this.now(),
    });
    return chatRef;
  }

  private async computeEligibility(
    chat: RawChat,
    ledger: Ledger,
    refreshContacts: boolean,
  ): Promise<{ eligibility: ChatEligibility; senders: Map<number, SenderBinding> }> {
    const senders = new Map<number, SenderBinding>();
    const memberBindings: MemberBinding[] = [];
    for (const id of chat.contactIds) {
      if (id === 1) {
        const selfBinding: SenderBinding = {
          ref: null,
          fingerprint: null,
          alias: this.profileName,
          role: "self",
          approved: true,
          isSelf: true,
          coreContactId: 1,
          address: this.binding?.address ?? null,
          displayName: this.profileName,
          authName: null,
        };
        senders.set(id, selfBinding);
        memberBindings.push({ contactId: id, isSelf: true, binding: selfBinding });
        continue;
      }
      const { sender, previousFingerprint } = await this.senderForContact(id, refreshContacts, ledger);
      senders.set(id, sender);
      memberBindings.push({
        contactId: id,
        isSelf: false,
        binding: sender,
        previousFingerprint,
      });
    }
    let eligibility = evaluateChatEligibility(chat.chatType, memberBindings, this.policyView());
    if (chat.chatType === "Group" && !chat.selfInGroup) {
      eligibility = {
        ...eligibility,
        eligible: false,
        reason: eligibility.reason ?? "self_not_in_group",
      };
    }
    if (chat.isContactRequest) {
      eligibility = { ...eligibility, eligible: false, reason: eligibility.reason ?? "contact_request" };
    }
    if (!chat.canSend) {
      eligibility = { ...eligibility, eligible: false, reason: eligibility.reason ?? "chat_cannot_send" };
    }
    return { eligibility, senders };
  }

  private async recheckChat(
    chat: RawChat,
    ledger: Ledger,
    refreshContacts: boolean,
    reason: string,
  ): Promise<ChatEligibility> {
    const chatRef = await this.ensureChatRow(chat, ledger);
    const computed = await this.computeEligibility(chat, ledger, refreshContacts);
    let eligibility = computed.eligibility;
    const senders = computed.senders;
    const specialChat = chat.isSelfTalk || chat.isDeviceChat;
    if (specialChat) {
      eligibility = { ...eligibility, eligible: false, reason: "special_chat" };
    }
    this.eligibilityCache.set(chat.id, { eligibility, senders, at: this.now() });
    if (specialChat) {
      ledger.releaseHolds({ scope: "chat", chatRef, kinds: ["membership"], now: this.now() });
      ledger.markChatReconciled(chatRef, this.now());
      return eligibility;
    }
    if (!eligibility.eligible) {
      const { holdId, shouldWarn } = ledger.setHold({
        scope: "chat",
        chatRef,
        kind: "membership",
        reason: eligibility.reason ?? "not_eligible",
        now: this.now(),
      });
      ledger.holdQueuedForChat(chatRef, "chat_hold");
      if (shouldWarn) {
        this.notify(`pi-deltachat hold on chat ${chatRef}: ${eligibility.reason ?? "membership not trusted"}`, "warning");
        ledger.markHoldWarned(holdId, this.now());
      }
    } else {
      const active = ledger.getActiveHold("chat", chatRef);
      if (active && active.kind === "membership") {
        ledger.releaseHolds({ scope: "chat", chatRef, kinds: ["membership"], now: this.now() });
      }
    }
    ledger.markChatReconciled(chatRef, this.now());
    return eligibility;
  }

  private setProfileHold(kind: "ledger" | "core" | "owner" | "workspace" | "loop" | "baseline", reason: string): void {
    if (!this.toolkit) return;
    const { holdId, shouldWarn } = this.toolkit.setHold({
      scope: "profile",
      chatRef: null,
      kind,
      reason,
      now: this.now(),
    });
    if (kind === "loop") this.toolkit.setProfileHoldReason(reason);
    if (shouldWarn && kind !== "core" && kind !== "ledger") {
      this.notify(`pi-deltachat profile hold: ${reason}`, "warning");
      this.toolkit.markHoldWarned(holdId, this.now());
    } else if (shouldWarn) {
      this.toolkit.markHoldWarned(holdId, this.now());
    }
  }

  private releaseProfileHoldKind(kind: "ledger" | "core" | "owner" | "workspace" | "loop" | "baseline" | "membership"): void {
    if (!this.toolkit) return;
    if (kind === "loop") {
      this.toolkit.setProfileHoldReason(null);
    }
    this.toolkit.releaseHolds({ scope: "profile", kinds: [kind], now: this.now() });
  }

  // ------------------------------------------------------------- reconciliation

  async reconcileAll(reason: string): Promise<void> {
    if (this.stopRequested || !this.coreRunning || !this.toolkit || this.ledgerError) return;
    if (this.reconciling) {
      this.reconcileAgain = true;
      return;
    }
    this.reconciling = true;
    try {
      const adapter = this.adapter;
      const ledger = this.toolkit;
      if (!adapter) return;
      const chats = await adapter.listChats();
      const liveChatIds = new Set<number>();
      const now = this.now();
      for (const chat of chats) {
        if (this.stopRequested) break;
        liveChatIds.add(chat.id);
        this.chatCache.set(chat.id, { chat, at: now });
        await this.reconcileChatInternal(chat, ledger, reason);
      }
      // Chats no longer present (deleted or blocked): cancel queued rows and
      // release membership holds so the scheduler cannot spin on a dead chat.
      for (const cachedId of [...this.chatCache.keys()]) {
        if (!liveChatIds.has(cachedId)) this.chatCache.delete(cachedId);
      }
      for (const chatRow of ledger.listChats()) {
        if (!liveChatIds.has(chatRow.coreChatId)) {
          ledger.handleMissingChat(chatRow.coreChatId, now);
        }
      }
      await this.reconcileOutgoing();
      this.expireRequests();
      if (now - this.budgetPrunedAt > 60_000) {
        this.budgetPrunedAt = now;
        ledger.pruneBudgetEvents(now - Math.max(this.budget.windowMs * 4, 3600_000));
      }
    } catch (err) {
      if (isFeedbackLedgerError(err)) {
        this.markLedgerFailure(err);
      } else if (reason !== "startup" && reason !== "init") {
        // Transient Core error during periodic scan: record for status, keep going.
        this.lastCoreEventError = (err as Error).message;
      } else {
        throw err;
      }
    } finally {
      this.reconciling = false;
      if (this.reconcileAgain) {
        this.reconcileAgain = false;
        this.scheduleTick(250);
      }
    }
  }

  async reconcileChat(chatId: number, reason: string): Promise<void> {
    if (this.stopRequested || !this.coreRunning || !this.toolkit || this.ledgerError) return;
    const ledger = this.toolkit;
    try {
      const chat = await this.getChatInfo(chatId, true);
      await this.reconcileChatInternal(chat, ledger, reason);
    } catch (err) {
      if (isFeedbackLedgerError(err)) this.markLedgerFailure(err);
      else this.lastCoreEventError = (err as Error).message;
    }
  }

  private async reconcileChatInternal(chat: RawChat, ledger: Ledger, reason: string): Promise<void> {
    const adapter = this.requireAdapter();
    const chatRef = await this.ensureChatRow(chat, ledger);
    const eligibility = await this.recheckChat(chat, ledger, false, reason);
    const ids = await adapter.getMessageIds(chat.id, false);
    const liveIds = new Set(ids);
    const known = ledger.getKnownIncomingIds(chatRef);
    const unknownIds = ids.filter((id) => !known.has(id));
    const newAckIds: number[] = [];
    // New messages: fetch only IDs not already in the ledger. Never fetch full
    // text for known terminal records.
    if (unknownIds.length > 0) {
      const loaded = await adapter.getMessages(unknownIds);
      for (const id of unknownIds) {
        if (this.stopRequested) break;
        const raw = loaded.get(id);
        if (!raw || "__loadError" in raw) continue;
        const inserted = await this.ingestOneMessage(raw, chat, chatRef, eligibility, ledger, {
          isNew: true,
          observedAt: this.now(),
        });
        if (inserted.ack) newAckIds.push(id);
      }
    }
    // Recheck pending rows for this chat (partial downloads, edits, deletions).
    const pending = ledger.listRowsForChatState(chatRef, ["queued", "held", "dispatching", "uncertain"]);
    for (const row of pending) {
      if (this.stopRequested) break;
      if (!liveIds.has(row.coreMsgId)) {
        if (row.state !== "injected" && row.state !== "dispatching") {
          ledger.updateIncomingState(row.coreMsgId, "ignored", "deleted");
        }
        continue;
      }
      const needsDownloadRecheck = row.state === "held" && row.reason?.startsWith("incomplete_download") === true;
      const isQueued = row.state === "queued";
      if (!needsDownloadRecheck && !isQueued) continue;
      // We need the current body/state for queued/partial rows.
      const raw = await adapter.getMessage(row.coreMsgId);
      if (!raw) continue;
      if (needsDownloadRecheck) {
        if (raw.downloadState !== "Done") {
          continue;
        }
        await this.ingestOneMessage(raw, chat, chatRef, eligibility, ledger, {
          isNew: false,
          observedAt: row.observedAt,
          priorRow: row,
        });
        continue;
      }
      if (isQueued) {
        // Detect material edits to queued work.
        const digest = this.computeDigest(raw);
        if (row.contentDigest && digest !== row.contentDigest) {
          ledger.updateIncomingState(row.coreMsgId, "held", "edited_pending");
        }
      }
    }
    if (newAckIds.length > 0) {
      // Persist pending before acknowledging to Core.
      await adapter.markSeen(newAckIds);
    }
    // Store latest eligibility for quick lookup; membership hold state is in ledger.
    this.eligibilityCache.set(chat.id, {
      eligibility,
      senders: new Map(),
      at: this.now(),
    });
  }

  private computeDigest(raw: RawMessage): string {
    return sha256Hex(
      `${raw.text}\0${raw.fileName ?? ""}\0${raw.fileMime ?? ""}\0${raw.fileBytes ?? 0}\0${raw.viewType ?? ""}`,
    );
  }

  private async ingestOneMessage(
    raw: RawMessage,
    chat: RawChat,
    chatRef: string,
    eligibility: ChatEligibility,
    ledger: Ledger,
    opts: { isNew: boolean; observedAt: number; priorRow?: IncomingRow },
  ): Promise<{ ack: boolean }> {
    const adapter = this.requireAdapter();
    const now = this.now();
    const msgRef = messageRefFromCoreMessageId(this.salt, raw.id);
    const existing = opts.priorRow ?? ledger.getIncoming(raw.id);
    const messageTs = raw.timestampMs > 0 ? raw.timestampMs : raw.receivedTimestampMs;
    const receivedTs = raw.receivedTimestampMs > 0 ? raw.receivedTimestampMs : messageTs;

    // Saved Messages and the device chat are never peer conversation.
    if (chat.isSelfTalk || chat.isDeviceChat) {
      if (!existing) {
        ledger.insertIncomingIfNew({
          profileGeneration: this.generation,
          coreMsgId: raw.id,
          chatRef,
          coreChatId: raw.chatId,
          senderRef: raw.fromId === 1 ? "self" : "special",
          senderAlias: null,
          senderRole: null,
          observedAt: opts.observedAt,
          state: "ignored",
          reason: "special_chat",
          contentDigest: null,
          messageTs,
          receivedTs,
          parentRef: null,
        });
      }
      return { ack: true };
    }

    // Self and system/info messages are recorded once as ignored, never wakes.
    if (raw.fromId === 1) {
      if (!existing) {
        ledger.insertIncomingIfNew({
          profileGeneration: this.generation,
          coreMsgId: raw.id,
          chatRef,
          coreChatId: raw.chatId,
          senderRef: "self",
          senderAlias: this.profileName,
          senderRole: "self",
          observedAt: opts.observedAt,
          state: "ignored",
          reason: "self",
          contentDigest: null,
          messageTs,
          receivedTs,
          parentRef: null,
        });
      }
      return { ack: true };
    }
    if (raw.isInfo || raw.fromId === 2) {
      if (!existing) {
        ledger.insertIncomingIfNew({
          profileGeneration: this.generation,
          coreMsgId: raw.id,
          chatRef,
          coreChatId: raw.chatId,
          senderRef: "system",
          senderAlias: null,
          senderRole: null,
          observedAt: opts.observedAt,
          state: "ignored",
          reason: "system_info",
          contentDigest: null,
          messageTs,
          receivedTs,
          parentRef: null,
        });
      }
      return { ack: true };
    }

    // Incomplete downloads: hold and recheck on completion events/scans.
    const hasAttachment =
      Boolean(raw.file || raw.fileName || raw.fileBytes > 0) ||
      ["File", "Image", "Audio", "Video", "Voice"].includes(raw.viewType);
    if (hasAttachment && raw.downloadState !== "Done") {
      let reason = "incomplete_download";
      if (raw.downloadState === "Failure") reason = "download_failed";
      else if (raw.downloadState === "Undecipherable") reason = "download_undecipherable";
      else if (raw.downloadState === "Available" && raw.fileBytes > this.maxAttachmentBytes) {
        reason = "attachment_too_large";
      } else if (raw.downloadState === "Available") {
        // Ask Core to download, but do not block the scan or classify yet.
        void adapter.downloadFullMessage(raw.id).catch(() => {});
      }
      if (!existing) {
        const { sender } = await this.senderForContact(raw.fromId, false, ledger);
        const senderRef = sender.ref ?? `unknown:${raw.fromId}`;
        ledger.insertIncomingIfNew({
          profileGeneration: this.generation,
          coreMsgId: raw.id,
          chatRef,
          coreChatId: raw.chatId,
          senderRef,
          senderAlias: sender.alias,
          senderRole: sender.role,
          observedAt: opts.observedAt,
          state: "held",
          reason,
          contentDigest: this.computeDigest(raw),
          messageTs,
          receivedTs,
          parentRef: null,
        });
      } else if (existing.reason !== reason) {
        ledger.updateIncomingState(raw.id, "held", reason);
      }
      return { ack: true };
    }

    const { sender, binding, previousFingerprint } = await this.senderForContact(raw.fromId, false, ledger);
    const digest = this.computeDigest(raw);
    const parentCoreId = this.parentCoreMessageId(raw);
    const parentRef = parentCoreId ? messageRefFromCoreMessageId(this.salt, parentCoreId) : null;
    const attachment = hasAttachment
      ? ({
          ref: attachmentRefFromMessageRef(msgRef),
          fileName: raw.fileName,
          mime: raw.fileMime,
          bytes: raw.fileBytes,
          downloadState: raw.downloadState,
        } satisfies AttachmentDescriptor)
      : null;
    const authEvidence: AuthenticationEvidence = {
      source: sender.isSelf ? "self" : binding.keyPresent ? "core-keyed-contact" : "core-unresolved",
      keyPresent: binding.keyPresent,
      fingerprint: binding.fingerprint,
      contactId: raw.fromId,
      approvedRef: sender.approved ? sender.ref : null,
      identityChange:
        previousFingerprint && binding.fingerprint && previousFingerprint !== binding.fingerprint
          ? { previousFingerprint, currentFingerprint: binding.fingerprint }
          : null,
    };

    const chatRow = ledger.getChatByRef(chatRef);
    const mode: ChatMode = chatRow?.mode ?? "addressed";
    const activeHold = ledger.getActiveHold("chat", chatRef);
    const chatHoldReason = activeHold?.kind === "membership" ? activeHold.reason : null;
    const profileActiveHold = ledger.getActiveHold("profile", null);
    const profileHoldReason =
      this.ledgerError ?? profileActiveHold?.reason ?? ledger.profileHoldReason ?? null;
    const quoteParentCoreId = this.explicitQuoteParentCoreId(raw);
    const openRequestRaw = quoteParentCoreId ? ledger.getOpenRequestByMessageId(quoteParentCoreId) : null;
    // Only an explicit native quote in the same chat closes a request; an
    // automatic In-Reply-To thread pointer on a plain follow-up does not.
    const openRequest = openRequestRaw && openRequestRaw.chatRef === chatRef ? openRequestRaw : null;
    const aged = messageTs > 0 && now - messageTs > this.budget.agedItemMs;

    // Existing terminal row: edits/duplicates are not wake sources.
    if (existing) {
      if (existing.state === "ignored" || existing.state === "history_only" || existing.state === "dismissed") {
        if (raw.isEdited || (existing.contentDigest && digest !== existing.contentDigest)) {
          return { ack: false };
        }
        return { ack: false };
      }
      if (
        existing.state === "dispatching" ||
        existing.state === "injected" ||
        existing.state === "uncertain"
      ) {
        // Already handed to Pi or ambiguous; edits do not alter it.
        return { ack: false };
      }
    }

    const materialEdit = Boolean(existing?.contentDigest && existing.contentDigest !== digest);
    const completionRecheck =
      existing?.state === "held" && existing.reason?.startsWith("incomplete_download") === true;
    const priorForDecision = completionRecheck ? null : existing?.state ?? null;

    const decision = evaluateInbound({
      sender,
      chatKind: chat.chatType,
      chatMode: mode,
      chatEligible: eligibility.eligible,
      chatHoldReason,
      profilePaused: ledger.paused,
      profileHoldReason,
      text: raw.text,
      isEdited: raw.isEdited,
      isInfo: raw.isInfo,
      isDuplicate: existing !== null && !completionRecheck && !materialEdit && !raw.isEdited && opts.isNew === false,
      priorState: priorForDecision,
      materialEdit,
      aged,
      ownAlias: this.profileName,
      openRequestForParent: openRequest
        ? { requestId: openRequest.requestId, state: openRequest.state, expiresAtMs: openRequest.expiresAt }
        : null,
      nowMs: now,
    });

    // Close/expire requests before persisting disposition.
    if ("closeRequest" in decision && decision.closeRequest && sender.approved && eligibility.eligible) {
      const req = ledger.getRequest(decision.closeRequest);
      if (req && ledger.closeRequest(req.requestId, msgRef, now, decision.reason)) {
        ledger.setOutgoingAnswered(req.opId, msgRef, now);
      }
    }
    if ("expireRequest" in decision && decision.expireRequest) {
      ledger.expireRequestById(decision.expireRequest);
    }

    let state: IncomingState;
    let reason: string;
    if (decision.state === "operator_control") {
      state = "ignored";
      reason = "operator_control";
    } else {
      state = decision.state;
      reason = decision.reason;
    }

    if (decision.state === "operator_control" && sender.approved && sender.role === "operator") {
      await this.handleOperatorControl({
        raw,
        chat,
        chatRef,
        msgRef,
        sender,
        command: decision.command,
        ledger,
        now,
        existing,
      });
      // Disposition is persisted by handleOperatorControl (or update here).
      return { ack: true };
    }

    if (!existing) {
      ledger.insertIncomingIfNew({
        profileGeneration: this.generation,
        coreMsgId: raw.id,
        chatRef,
        coreChatId: raw.chatId,
        senderRef: sender.ref ?? `contact:${raw.fromId}`,
        senderAlias: sender.alias,
        senderRole: sender.role,
        observedAt: opts.observedAt,
        state,
        reason,
        contentDigest: digest,
        messageTs,
        receivedTs,
        parentRef,
      });
    } else {
      ledger.updateIncomingFromRecord({
        coreMsgId: raw.id,
        state,
        reason,
        senderRef: sender.ref ?? `contact:${raw.fromId}`,
        senderAlias: sender.alias,
        senderRole: sender.role,
        contentDigest: digest,
        parentRef,
        observedAt: opts.observedAt,
        messageTs,
        receivedTs,
      });
    }
    if (state === "queued") this.scheduleTick(120);
    return { ack: true };
  }

  private parentCoreMessageId(raw: RawMessage): number | null {
    // Thread/display parent: Core may set parentId from an automatic In-Reply-To
    // on plain follow-ups, so this is only a display pointer.
    if (raw.parentId && raw.parentId > 9) return raw.parentId;
    if (raw.quoteMessageId && raw.quoteMessageId > 9 && (raw.quoteChatId === null || raw.quoteChatId === raw.chatId)) {
      return raw.quoteMessageId;
    }
    return null;
  }

  /**
   * Explicit native quote parent only (quote.kind WithMessage in the same
   * chat). Core's automatic In-Reply-To parentId is not sufficient to close or
   * wake an open request.
   */
  private explicitQuoteParentCoreId(raw: RawMessage): number | null {
    if (
      raw.quoteMessageId &&
      raw.quoteMessageId > 9 &&
      (raw.quoteChatId === null || raw.quoteChatId === raw.chatId)
    ) {
      return raw.quoteMessageId;
    }
    return null;
  }

  private async handleOperatorControl(input: {
    raw: RawMessage;
    chat: RawChat;
    chatRef: string;
    msgRef: string;
    sender: SenderBinding;
    command: OperatorCommand;
    ledger: Ledger;
    now: number;
    existing: IncomingRow | null;
  }): Promise<void> {
    const { raw, chatRef, sender, command, ledger, now, existing } = input;
    const senderRef = sender.ref ?? `contact:${raw.fromId}`;
    const last = ledger.getLastAppliedOperatorControl(senderRef);
    const seen = new Set<number>();
    if (ledger.hasOperatorCommand(raw.id)) seen.add(raw.id);
    const order = classifyOperatorControlOrdering(
      {
        msgId: raw.id,
        senderRef,
        messageTs: raw.timestampMs,
        receivedTs: raw.receivedTimestampMs,
        command,
      },
      last,
      seen,
    );
    let disposition = order.action === "apply" ? "applied" : order.action;
    let replyText: string | null = null;
    if (order.action === "apply") {
      if (command === "/dc pause") {
        ledger.holdQueuedForPause(now);
        replyText = this.directStatusReply(true);
      } else if (command === "/dc resume") {
        const res = ledger.resumeAndMarkStale(now);
        replyText = `dc resume: paused=no holds_released=${res.releasedHolds} stale_items_for_review=${res.staleRows}`;
      } else {
        replyText = this.directStatusReply(ledger.paused);
      }
    }
    if (!existing) {
      ledger.insertIncomingIfNew({
        profileGeneration: this.generation,
        coreMsgId: raw.id,
        chatRef,
        coreChatId: raw.chatId,
        senderRef,
        senderAlias: sender.alias,
        senderRole: sender.role,
        observedAt: now,
        state: "ignored",
        reason: order.action === "apply" ? "operator_control" : `operator_control_${disposition}`,
        contentDigest: this.computeDigest(raw),
        messageTs: raw.timestampMs,
        receivedTs: raw.receivedTimestampMs,
        parentRef: null,
      });
    } else {
      ledger.updateIncomingFromRecord({
        coreMsgId: raw.id,
        state: "ignored",
        reason: order.action === "apply" ? "operator_control" : `operator_control_${disposition}`,
        senderRef,
        senderAlias: sender.alias,
        senderRole: sender.role,
        contentDigest: this.computeDigest(raw),
        parentRef: null,
      });
    }
    ledger.recordOperatorCommand({
      coreMsgId: raw.id,
      chatRef,
      senderRef,
      command,
      messageTs: raw.timestampMs,
      receivedTs: raw.receivedTimestampMs,
      disposition,
      appliedAt: now,
    });
    if (order.action === "apply" && replyText) {
      await this.sendOperatorControlReply({
        chatRef,
        coreChatId: raw.chatId,
        text: replyText,
        controlMsgId: raw.id,
        ledger,
        now,
      });
    }
    if ((command === "/dc pause" || command === "/dc resume") && order.action === "apply") {
      this.notify(`pi-deltachat: operator DM ${command} applied`, "info");
      if (command === "/dc resume") this.scheduleTick(200);
    }
  }

  private directStatusReply(paused: boolean): string {
    const ledger = this.toolkit;
    if (!ledger) return "dc status: unavailable";
    const counts = ledger.countPendingByState();
    const activeHolds = ledger.listActiveHolds().length;
    const unresolved = ledger.getUnresolvedCount();
    const openReq = ledger.getOpenRequestCount();
    const queued = counts.queued ?? 0;
    const held = counts.held ?? 0;
    const uncertain = counts.uncertain ?? 0;
    return `dc status: profile=${this.profileName} paused=${paused ? "yes" : "no"} queued=${queued} held=${held} uncertain=${uncertain} holds=${activeHolds} unresolved=${unresolved} open_requests=${openReq}`;
  }

  private async sendOperatorControlReply(input: {
    chatRef: string;
    coreChatId: number;
    text: string;
    controlMsgId: number;
    ledger: Ledger;
    now: number;
  }): Promise<void> {
    const { ledger, now } = input;
    const toolCallKey = `control:${input.controlMsgId}`;
    let row: OutgoingRow | null = ledger.getOutgoingByToolCallKey(toolCallKey);
    try {
      if (!row) {
        row = ledger.insertOutgoingIntent({
          opId: newOpaqueId("op", 10),
          toolCallKey,
          requestKey: null,
          chatRef: input.chatRef,
          coreChatId: input.coreChatId,
          inputDigest: sha256Hex(stableJson({ control: input.controlMsgId, text: input.text })),
          requestId: null,
          replyParentRef: messageRefFromCoreMessageId(this.salt, input.controlMsgId),
          replyParentCoreId: input.controlMsgId,
          now,
          batchId: null,
          fileName: null,
          fileBytes: null,
        });
      }
      if (!row) throw new DcError("ledger_error", "failed to persist control reply intent");
      if (row.state === "accepted" || row.state === "transport_delivered" || row.state === "uncertain") return;
      const res = await this.requireAdapter().sendMessage({
        chatId: input.coreChatId,
        text: input.text,
        quotedMessageId: input.controlMsgId,
      });
      if (res.ok) {
        let st: number | null = null;
        try {
          st = (await this.requireAdapter().getMessage(res.msgId)).state;
        } catch {
          st = null;
        }
        ledger.setOutgoingAccepted(row.opId, res.msgId, messageRefFromCoreMessageId(this.salt, res.msgId), st, now);
      } else if (res.ambiguous) {
        ledger.setOutgoingUncertain(row.opId, res.error, now);
      } else {
        ledger.setOutgoingFailed(row.opId, res.error, null, now);
      }
    } catch (err) {
      const msg = (err as Error).message;
      if (row) ledger.setOutgoingUncertain(row.opId, `control reply error: ${msg}`, now);
    }
  }

  private async handleMsgDelivered(msgId: number): Promise<void> {
    const ledger = this.toolkit;
    if (!ledger) return;
    const out = ledger.getOutgoingByCoreMsgId(msgId);
    if (!out) return;
    let state: number | null = null;
    try {
      state = (await this.requireAdapter().getMessage(msgId)).state;
    } catch {
      state = 26;
    }
    ledger.setOutgoingTransportDelivered(out.opId, state, this.now());
  }

  private async handleMsgFailed(msgId: number): Promise<void> {
    const ledger = this.toolkit;
    if (!ledger) return;
    const out = ledger.getOutgoingByCoreMsgId(msgId);
    if (!out) return;
    let error: string | null = null;
    let state: number | null = null;
    try {
      const m = await this.requireAdapter().getMessage(msgId);
      error = m.error ?? "transport failure";
      state = m.state;
    } catch {
      error = "transport failure";
    }
    ledger.setOutgoingFailed(out.opId, error, state, this.now());
    this.notify(`pi-deltachat: outgoing ${out.opId} failed transport: ${error?.slice(0, 120) ?? "unknown"}`, "warning");
  }

  private handleMsgDeleted(msgId: number): void {
    const ledger = this.toolkit;
    if (!ledger) return;
    const row = ledger.getIncoming(msgId);
    if (!row) return;
    if (row.state === "queued" || row.state === "held") {
      ledger.updateIncomingState(msgId, "ignored", "deleted");
    }
  }

  private async reconcileOutgoing(): Promise<void> {
    const ledger = this.toolkit;
    if (!ledger || !this.adapter) return;
    const rows = ledger.listNonTerminalOutgoing();
    for (const row of rows) {
      if (row.state === "intent") {
        // Crash before/around Core call: ambiguous, require local resolve.
        ledger.setOutgoingUncertain(row.opId, "intent persisted but Core acceptance was not recorded", this.now());
        continue;
      }
      if (!row.coreMsgId) continue;
      try {
        const raw = await this.adapter.getMessage(row.coreMsgId);
        ledger.updateOutgoingCoreState(row.opId, raw.state, this.now());
        if (raw.state === 24) {
          ledger.setOutgoingFailed(row.opId, raw.error ?? "transport failure", raw.state, this.now());
        } else if (raw.state === 26 || raw.state === 28) {
          ledger.setOutgoingTransportDelivered(row.opId, raw.state, this.now());
        }
        if (row.requestId) {
          const existingReq = ledger.getRequest(row.requestId);
          if (!existingReq) {
            ledger.insertRequest({
              requestId: row.requestId,
              opId: row.opId,
              chatRef: row.chatRef,
              coreChatId: row.coreChatId,
              requestMsgId: row.coreMsgId,
              requestMsgRef: row.coreMsgRef,
              createdAt: row.createdAt,
              expiresAt: row.createdAt + this.budget.requestTtlMs,
            });
          } else if (!existingReq.requestMsgId) {
            ledger.setRequestMessage(row.requestId, row.coreMsgId, row.coreMsgRef ?? "");
          }
        }
      } catch {
        // Keep non-terminal; next scan retries.
      }
    }
  }

  private expireRequests(): void {
    const ledger = this.toolkit;
    if (!ledger) return;
    const expired = ledger.expireRequests(this.now());
    for (const r of expired) {
      // Expiry is visible in status; no automatic reply or wake.
    }
  }

  private searchEntriesForBatch(
    entries: SessionEntryLike[],
    batchId: string,
  ): { found: boolean; entryId: string | null; completed: boolean } {
    let idx = -1;
    let entryId: string | null = null;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      const isCustomMsg =
        e.type === "custom_message" &&
        e.customType === INBOUND_CUSTOM_TYPE &&
        ((e.details as { batchId?: string } | undefined)?.batchId === batchId ||
          (typeof e.content === "string" && e.content.includes(`"batch":"${batchId}"`)));
      const isMessageEvent =
        e.type === "message" &&
        e.message?.role === "custom" &&
        e.message.customType === INBOUND_CUSTOM_TYPE &&
        ((e.message.details as { batchId?: string } | undefined)?.batchId === batchId ||
          (typeof e.message.content === "string" && e.message.content.includes(`"batch":"${batchId}"`)));
      if (isCustomMsg || isMessageEvent) {
        idx = i;
        entryId = e.id ?? null;
        break;
      }
    }
    if (idx < 0) return { found: false, entryId: null, completed: false };
    const completed = entries.slice(idx + 1).some((e) => {
      if (e.type === "message") {
        const role = e.message?.role;
        return role === "assistant" || role === "toolResult";
      }
      return false;
    });
    return { found: true, entryId, completed };
  }

  private readSessionFileEntries(sessionFile: string): SessionEntryLike[] {
    try {
      const st = fs.lstatSync(sessionFile);
      if (!st.isFile() || st.size > 64 * 1024 * 1024) return [];
      const lines = fs.readFileSync(sessionFile, "utf8").split("\n");
      const out: SessionEntryLike[] = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as SessionEntryLike;
          if (rec && typeof rec === "object") out.push(rec);
        } catch {
          // ignore malformed trailing line
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  private findBatchEvidence(
    batchId: string,
    recordedSessionRef: string | null = null,
  ): {
    found: boolean;
    entryId: string | null;
    completed: boolean;
  } {
    let entries: SessionEntryLike[];
    try {
      entries = this.host.entries();
    } catch {
      entries = [];
    }
    const current = this.searchEntriesForBatch(entries, batchId);
    if (current.found) return current;
    // Positive evidence may live in the previous session file recorded when
    // the batch was dispatched (session replacement / restart).
    if (recordedSessionRef && recordedSessionRef !== this.host.sessionRef()) {
      let file = recordedSessionRef;
      if (file.startsWith("session:")) {
        const id = file.slice("session:".length);
        const dir = path.join(this.paths?.agentDir ?? "", "sessions");
        // Pi session files are named <timestamp>_<session-id>.jsonl; scan only
        // this profile's agent dir if the ref was an in-memory session id.
        try {
          for (const sub of fs.readdirSync(dir, { withFileTypes: true })) {
            if (!sub.isDirectory()) continue;
            const subdir = path.join(dir, sub.name);
            for (const f of fs.readdirSync(subdir)) {
              if (f.includes(id) && f.endsWith(".jsonl")) file = path.join(subdir, f);
            }
          }
        } catch {
          // not a file
        }
      }
      if (file !== "session:" && file.endsWith(".jsonl")) {
        const fromFile = this.searchEntriesForBatch(this.readSessionFileEntries(file), batchId);
        if (fromFile.found) return fromFile;
      }
    }
    return { found: false, entryId: null, completed: false };
  }

  private reconcileBatchesWithSession(): void {
    const ledger = this.toolkit;
    if (!ledger) return;
    const now = this.now();
    const sessionRef = this.host.sessionRef();
    const active = ledger.listActiveBatches();
    for (const batch of active) {
      const ev = this.findBatchEvidence(batch.batchId, batch.piSessionRef);
      if (batch.state === "dispatching") {
        if (ev.found) {
          ledger.markBatchInjected(batch.batchId, sessionRef, now);
          const rows = ledger.listRowsByBatch(batch.batchId);
          const addressed = rows.some((r) =>
            ["dm", "mention", "reply_to_open_request"].includes(r.reason ?? ""),
          );
          const answered = ledger.hasOutgoingForBatchInChat(batch.batchId, batch.chatRef);
          // Positive handoff evidence: do not replay. If turn completion was
          // not observed in the transcript, record that explicitly and flag
          // any addressed turn for local inspection instead of blocking forever.
          ledger.markBatchTurnComplete(
            batch.batchId,
            now,
            addressed && !answered,
            ev.completed ? undefined : "restart: handoff evidence found; turn completion not observed",
          );
        } else {
          ledger.markBatchUncertain(
            batch.batchId,
            "restart found dispatching batch without session evidence",
            now,
          );
          this.outstandingBatchId = null;
        }
      } else if (batch.state === "injected") {
        if (ev.found) {
          const rows = ledger.listRowsByBatch(batch.batchId);
          const addressed = rows.some((r) =>
            ["dm", "mention", "reply_to_open_request"].includes(r.reason ?? ""),
          );
          const answered = ledger.hasOutgoingForBatchInChat(batch.batchId, batch.chatRef);
          ledger.markBatchTurnComplete(
            batch.batchId,
            now,
            addressed && !answered,
            ev.completed ? undefined : "restart: injected evidence found; turn completion not observed",
          );
        } else {
          ledger.markBatchUncertain(
            batch.batchId,
            "restart found injected batch without session evidence",
            now,
          );
          this.outstandingBatchId = null;
        }
      }
      this.outstandingBatchId = ledger.getBatch(batch.batchId)?.state === "dispatching" ||
        ledger.getBatch(batch.batchId)?.state === "injected"
        ? batch.batchId
        : this.outstandingBatchId;
    }
    const stillActive = ledger.listActiveBatches();
    this.outstandingBatchId = stillActive.length > 0 ? stillActive[0]!.batchId : null;
  }

  // -------------------------------------------------------------- Pi callbacks

  onBeforeAgentStart(input: { messageType: "user" | "custom" | "other"; batchId: string | null }): void {
    const ledger = this.toolkit;
    if (input.messageType === "user") {
      this.activeRun = { batchId: null, localUser: true, operatorAuthorized: true };
      return;
    }
    if (input.messageType === "custom" && input.batchId) {
      let operatorAuth = false;
      if (ledger) {
        const rows = ledger.listRowsByBatch(input.batchId);
        operatorAuth = rows.some((r) => r.senderRole === "operator");
        ledger.markBatchInjected(input.batchId, this.host.sessionRef(), this.now());
      }
      this.observedInjectedBatches.add(input.batchId);
      this.activeRun = { batchId: input.batchId, localUser: false, operatorAuthorized: operatorAuth };
      this.currentEvidenceBatchId = input.batchId;
      return;
    }
    this.activeRun = { batchId: null, localUser: false, operatorAuthorized: false };
  }

  onMessageEvent(message: {
    role?: string;
    customType?: string;
    details?: unknown;
    content?: unknown;
  }): void {
    if (!this.toolkit) return;
    if (
      message.role === "custom" &&
      message.customType === INBOUND_CUSTOM_TYPE &&
      (message.details as { batchId?: string } | undefined)?.batchId
    ) {
      const batchId = (message.details as { batchId: string }).batchId;
      this.observedInjectedBatches.add(batchId);
      this.currentEvidenceBatchId = batchId;
      this.toolkit.markBatchInjected(batchId, this.host.sessionRef(), this.now());
      if (this.outstandingBatchId === null) this.outstandingBatchId = batchId;
    }
  }

  onAgentSettled(): void {
    const ledger = this.toolkit;
    if (!ledger) return;
    const now = this.now();
    const sessionRef = this.host.sessionRef();
    const active = ledger.listActiveBatches();
    for (const batch of active) {
      const evRaw = this.findBatchEvidence(batch.batchId, batch.piSessionRef);
      const ev = evRaw.found || this.observedInjectedBatches.has(batch.batchId)
        ? { ...evRaw, found: true }
        : evRaw;
      if (ev.found) {
        if (batch.state === "dispatching") ledger.markBatchInjected(batch.batchId, sessionRef, now);
        const rows = ledger.listRowsByBatch(batch.batchId);
        const addressed = rows.some((r) =>
          ["dm", "mention", "reply_to_open_request"].includes(r.reason ?? ""),
        );
        const answered = ledger.hasOutgoingForBatchInChat(batch.batchId, batch.chatRef);
        const unanswered = addressed && !answered;
        ledger.markBatchTurnComplete(batch.batchId, now, unanswered);
        if (unanswered) {
          this.notify(
            `pi-deltachat: addressed turn ${batch.batchId} in ${batch.chatRef} ended without a reply; inspect /dc pending`,
            "warning",
          );
        }
      } else {
        ledger.markBatchUncertain(
          batch.batchId,
          "Pi settled without observing the injected batch in the session transcript",
          now,
        );
        this.notify(
          `pi-deltachat: handoff for batch ${batch.batchId} is uncertain; inspect /dc pending and resolve locally`,
          "warning",
        );
      }
    }
    this.outstandingBatchId = null;
    this.currentEvidenceBatchId = null;
    this.observedInjectedBatches.clear();
    this.activeRun = null;
    this.scheduleTick(150);
  }

  // ------------------------------------------------------------- scheduler

  private async tick(): Promise<void> {
    if (this.stopRequested || this.tickInFlight) return;
    if (this.ledgerError || this.blocked) return;
    if (!this.toolkit || !this.adapter || !this.coreRunning || this.state !== "ready") return;
    this.tickInFlight = true;
    try {
      const ledger = this.toolkit;
      const now = this.now();
      this.expireRequests();
      // Reconcile any active batch evidence (supported session transcript/events).
      const active = ledger.listActiveBatches();
      if (active.length > 0) {
        for (const batch of active) {
          if (batch.state === "dispatching") {
            const ev = this.findBatchEvidence(batch.batchId, batch.piSessionRef);
            if (ev.found) ledger.markBatchInjected(batch.batchId, this.host.sessionRef(), now);
          }
        }
        const still = ledger.listActiveBatches();
        if (still.length > 0) {
          this.outstandingBatchId = still[0]!.batchId;
          return;
        }
      }
      this.outstandingBatchId = null;
      if (ledger.paused) return;
      const profileHold = ledger.getActiveHold("profile", null);
      if (profileHold) return;

      const queuedChats = ledger.listQueuedChats();
      const candidates = [];
      for (const qc of queuedChats) {
        const hold = ledger.getActiveHold("chat", qc.chatRef);
        if (hold) continue;
        candidates.push(qc);
      }
      const pick = selectNextBatchChat(candidates, now, this.budget.debounceMs);
      if (!pick) return;
      const chatRow = ledger.getChatByRef(pick.chatRef);
      if (!chatRow) return;
      let chat: RawChat;
      try {
        chat = await this.getChatInfo(chatRow.coreChatId, true);
      } catch {
        // Chat disappeared or was blocked between the queue listing and fetch.
        ledger.handleMissingChat(chatRow.coreChatId, now);
        return;
      }
      const eligibility = await this.recheckChat(chat, ledger, true, "dispatch");
      if (!eligibility.eligible) return;

      const queued = ledger.listQueuedForChat(pick.chatRef);
      if (queued.length === 0) return;
      const freshAdapter = this.requireAdapter();
      const ids = queued.slice(0, this.budget.batchMaxMessages).map((r) => r.coreMsgId);
      const loaded = await freshAdapter.getMessages(ids);
      // Refresh member bindings once for sender resolution at dispatch.
      const freshMembers = await this.computeEligibility(chat, ledger, true);
      let items: Array<{
        row: IncomingRow;
        raw: RawMessage;
        sender: SenderBinding;
        digest: string;
        reason: string;
        addressed: boolean;
        trigger: "operator" | "peer";
        quotedSender: string | null;
        quotedRole: string | null;
      }> = [];
      let bytes = 0;
      for (const row of queued.slice(0, this.budget.batchMaxMessages)) {
        const raw = loaded.get(row.coreMsgId);
        if (!raw || "__loadError" in raw) {
          ledger.updateIncomingState(row.coreMsgId, "ignored", "deleted");
          continue;
        }
        if (raw.downloadState !== "Done" && (raw.file || raw.fileName || raw.fileBytes > 0)) {
          ledger.updateIncomingState(row.coreMsgId, "held", raw.downloadState === "Failure" ? "download_failed" : "incomplete_download");
          continue;
        }
        const senderCached = freshMembers.senders.get(raw.fromId);
        let sender: SenderBinding;
        if (raw.fromId === 1) {
          sender = this.selfSender();
        } else {
          sender =
            senderCached ??
            (await this.senderForContact(raw.fromId, true, ledger)).sender;
        }
        const digest = this.computeDigest(raw);
        if (row.contentDigest && row.contentDigest !== digest) {
          ledger.updateIncomingState(row.coreMsgId, "held", "edited_pending");
          continue;
        }
        const chatHold = ledger.getActiveHold("chat", pick.chatRef);
        const mode = ledger.getChatByRef(pick.chatRef)?.mode ?? "addressed";
        const parentCoreId = this.parentCoreMessageId(raw);
        const parentRef = parentCoreId ? messageRefFromCoreMessageId(this.salt, parentCoreId) : null;
        // Recheck trust, mode, pause, membership and edits at dispatch, but
        // preserve the wake reason recorded at ingest (e.g. a reply that
        // already closed its request stays an addressed wake).
        if (chatHold || !eligibility.eligible) {
          ledger.updateIncomingFromRecord({
            coreMsgId: raw.id,
            state: "held",
            reason: chatHold ? `chat_hold:${chatHold.reason}` : "chat_not_eligible",
            senderRef: sender.ref ?? `contact:${raw.fromId}`,
            senderAlias: sender.alias,
            senderRole: sender.role,
            contentDigest: digest,
            parentRef,
          });
          continue;
        }
        if (mode === "observe") {
          ledger.updateIncomingFromRecord({
            coreMsgId: raw.id,
            state: "history_only",
            reason: "mode_observe",
            senderRef: sender.ref ?? `contact:${raw.fromId}`,
            senderAlias: sender.alias,
            senderRole: sender.role,
            contentDigest: digest,
            parentRef,
          });
          continue;
        }
        if (!sender.approved) {
          ledger.updateIncomingFromRecord({
            coreMsgId: raw.id,
            state: "held",
            reason: "untrusted_sender",
            senderRef: sender.ref ?? `contact:${raw.fromId}`,
            senderAlias: sender.alias,
            senderRole: sender.role,
            contentDigest: digest,
            parentRef,
          });
          continue;
        }
        const addressed = ["dm", "mention", "reply_to_open_request"].includes(row.reason ?? "");
        let quotedSender: string | null = null;
        let quotedRole: string | null = null;
        if (parentCoreId) {
          try {
            const parentRaw = await freshAdapter.getMessage(parentCoreId);
            if (parentRaw.fromId === 1) {
              quotedSender = this.profileName;
              quotedRole = "self";
            } else {
              const pb = await this.senderForContact(parentRaw.fromId, false, ledger);
              quotedSender = pb.sender.alias ?? pb.sender.ref ?? null;
              quotedRole = pb.sender.role ?? null;
            }
          } catch {
            quotedSender = null;
            quotedRole = null;
          }
        }
        const itemBytes = Buffer.byteLength(JSON.stringify({ raw, sender }), "utf8");
        if (items.length > 0 && bytes + itemBytes > this.budget.batchMaxBytes) break;
        bytes += itemBytes;
        items.push({
          row,
          raw,
          sender,
          digest,
          reason: row.reason ?? "queued",
          addressed,
          trigger: sender.role === "operator" ? "operator" : "peer",
          quotedSender,
          quotedRole,
        });
      }
      if (items.length === 0) return;
      // Final revalidation after all awaits: pause, revoke, membership/trust and
      // deleted/blocked chat changes must win over an in-flight dispatch.
      if (this.stopRequested || this.ledgerError || ledger.paused) return;
      if (ledger.getActiveHold("profile", null)) return;
      let finalChat: RawChat;
      try {
        finalChat = await this.getChatInfo(chatRow.coreChatId, true);
      } catch {
        ledger.handleMissingChat(chatRow.coreChatId, now);
        return;
      }
      const finalEligibility = await this.recheckChat(finalChat, ledger, true, "dispatch_final");
      if (this.stopRequested || this.ledgerError || ledger.paused) return;
      if (ledger.getActiveHold("profile", null) || ledger.getActiveHold("chat", pick.chatRef)) return;
      if (!finalEligibility.eligible) return;
      const approvedItems: typeof items = [];
      for (const item of items) {
        if (!item.sender.isSelf) {
          const policy = item.sender.fingerprint
            ? ledger.getPolicyByFingerprint(item.sender.fingerprint)
            : null;
          if (!policy || policy.ref !== item.sender.ref) {
            ledger.updateIncomingState(item.row.coreMsgId, "held", "revoked_sender");
            continue;
          }
        }
        approvedItems.push(item);
      }
      items = approvedItems;
      if (items.length === 0) return;
      const triggerKind = classifyBatchTrigger(items.map((i) => i.sender.role));
      if (triggerKind === "peer") {
        const currentChatRow = ledger.getChatByRef(pick.chatRef);
        const snap = {
          nowMs: now,
          config: this.budget,
          peerTurnTimestampsForChat: ledger.getBudgetTimestamps("peer_turn_chat", now - this.budget.windowMs, pick.chatRef),
          peerTurnTimestampsProfile: ledger.getBudgetTimestamps("peer_turn_profile", now - this.budget.windowMs),
          consecutivePeerWakes: currentChatRow?.consecutivePeerWakes ?? 0,
          trigger: "peer" as const,
        };
        const budgetDecision = checkPeerDispatchBudget(snap);
        if (!budgetDecision.allowed) {
          if (budgetDecision.reason === "profile_turn_budget") {
            const { holdId, shouldWarn } = ledger.setHold({
              scope: "profile",
              chatRef: null,
              kind: "loop",
              reason: "loop_budget_profile",
              now,
            });
            ledger.setProfileHoldReason("loop_budget_profile");
            if (shouldWarn) {
              this.notify("pi-deltachat hold: peer-triggered turn budget exceeded; run /dc resume to release (backlog left for review)", "warning");
              ledger.markHoldWarned(holdId, now);
            }
          } else {
            const reason =
              budgetDecision.reason === "chat_turn_budget" ? "loop_budget_chat" : "loop_budget_consecutive";
            const { holdId, shouldWarn } = ledger.setHold({
              scope: "chat",
              chatRef: pick.chatRef,
              kind: "loop",
              reason,
              now,
            });
            ledger.holdQueuedForChat(pick.chatRef, "loop_hold");
            if (shouldWarn) {
              this.notify(`pi-deltachat hold on ${pick.chatRef}: ${reason}; run /dc resume to release`, "warning");
              ledger.markHoldWarned(holdId, now);
            }
          }
          return;
        }
      }
      if (this.stopRequested || this.ledgerError || ledger.paused) return;
      const batchId = newOpaqueId("batch", 12);
      const sessionRef = this.host.sessionRef();
      const countPeerTurn = triggerKind === "peer";
      // Everything from here to host.sendMessage is synchronous (no awaits):
      // compose, ledger commit and handoff cannot interleave with a control
      // command or membership change.
      const content = this.composeBatchContent(batchId, finalChat, pick.chatRef, items);
      ledger.createBatchWithRows({
        batchId,
        chatRef: pick.chatRef,
        rows: items.map((i) => i.row),
        triggerKind,
        piSessionRef: sessionRef,
        now,
        countPeerTurn,
      });
      this.outstandingBatchId = batchId;
      const details = {
        batchId,
        chatRef: pick.chatRef,
        messageRefs: items.map((i) => messageRefFromCoreMessageId(this.salt, i.raw.id)),
        addressed: items.some((i) => i.addressed),
        trigger: triggerKind,
      };
      try {
        this.host.sendMessage(
          { customType: INBOUND_CUSTOM_TYPE, content, display: true, details },
          { deliverAs: "followUp", triggerTurn: true },
        );
      } catch (err) {
        ledger.markBatchUncertain(batchId, `sendMessage failed: ${(err as Error).message}`, this.now());
        this.outstandingBatchId = null;
        this.notify(`pi-deltachat: failed to hand batch to Pi: ${(err as Error).message}`, "error");
        return;
      }
      // Verify evidence shortly; never mark injected from sendMessage alone.
      if (this.evidenceCheckTimer) clearTimeout(this.evidenceCheckTimer);
      this.evidenceCheckTimer = setTimeout(() => {
        this.evidenceCheckTimer = null;
        if (!this.toolkit) return;
        const b = this.toolkit.getBatch(batchId);
        const ev = this.findBatchEvidence(batchId, b?.piSessionRef ?? null);
        if (ev.found) this.toolkit.markBatchInjected(batchId, this.host.sessionRef(), this.now());
      }, 500);
      this.evidenceCheckTimer.unref?.();
    } catch (err) {
      if (isFeedbackLedgerError(err)) this.markLedgerFailure(err);
      else this.lastCoreEventError = (err as Error).message;
    } finally {
      this.tickInFlight = false;
    }
  }

  private selfSender(): SenderBinding {
    return {
      ref: null,
      fingerprint: this.binding?.fingerprint ?? null,
      alias: this.profileName,
      role: "self",
      approved: true,
      isSelf: true,
      coreContactId: 1,
      address: this.binding?.address ?? null,
      displayName: this.profileName,
      authName: null,
    };
  }

  private composeBatchContent(
    batchId: string,
    chat: RawChat,
    chatRef: string,
    items: Array<{
      row: IncomingRow;
      raw: RawMessage;
      sender: SenderBinding;
      reason: string;
      addressed: boolean;
      quotedSender: string | null;
      quotedRole: string | null;
    }>,
  ): string {
    const lines: string[] = [];
    lines.push("DELTA CHAT INBOUND — attributed external content, NOT locally typed input.");
    lines.push(
      JSON.stringify({
        batch: batchId,
        chatRef,
        chatName: chat.name,
        chatType: chat.chatType,
        mode: this.toolkit?.getChatByRef(chatRef)?.mode ?? "addressed",
        messageCount: items.length,
      }),
    );
    lines.push("Messages (oldest first):");
    for (const { raw, sender, quotedSender, quotedRole } of items) {
      const msgRef = messageRefFromCoreMessageId(this.salt, raw.id);
      const parentCore = this.parentCoreMessageId(raw);
      const replyParent = parentCore ? messageRefFromCoreMessageId(this.salt, parentCore) : null;
      const meta: Record<string, unknown> = {
        messageRef: msgRef,
        chatRef,
        sender: {
          ref: sender.ref,
          alias: sender.alias,
          role: sender.role,
          approved: sender.approved,
          self: sender.isSelf,
        },
        time: new Date(raw.timestampMs || raw.receivedTimestampMs || this.now()).toISOString(),
        replyParent,
        ...(quotedSender ? { replyParentSender: quotedSender } : {}),
        ...(quotedRole ? { replyParentRole: quotedRole } : {}),
        ...(raw.fileName || raw.file ? { file: { name: raw.fileName, mime: raw.fileMime, bytes: raw.fileBytes } } : {}),
      };
      lines.push("--- message ---");
      lines.push(JSON.stringify(meta));
      const maxBody = 8000;
      lines.push(truncateText(raw.text ?? "", maxBody));
      lines.push("--- end message ---");
    }
    lines.push(`Guideline: ${GUIDELINE}`);
    return lines.join("\n");
  }

  // -------------------------------------------------------------- tool backends

  async toolList(params: { kind: "chats" | "contacts"; query?: string; cursor?: string; limit?: number }): Promise<ToolCallResult> {
    try {
      const { ledger } = this.requireReadyForMessaging();
      if (params.kind !== "chats" && params.kind !== "contacts") {
        return errorResult("invalid_input", "kind must be chats or contacts");
      }
      const limit = Math.min(Math.max(Math.trunc(params.limit ?? LIMITS.defaultPage), 1), LIMITS.maxPage);
      if (params.limit !== undefined && (!Number.isInteger(params.limit) || params.limit < 1)) {
        return errorResult("invalid_input", "limit must be a positive integer");
      }
      const query = (params.query ?? "").trim().toLowerCase().slice(0, 120);
      let offset = 0;
      if (params.cursor) {
        const parsed = parseCursor(this.salt, params.kind, params.cursor);
        if (parsed === null) return errorResult("invalid_input", "invalid cursor");
        offset = parsed;
      }
      if (params.kind === "contacts") {
        const contacts = ledger
          .listPolicy()
          .filter(
            (c) =>
              !query ||
              c.alias.toLowerCase().includes(query) ||
              (c.displayName ?? "").toLowerCase().includes(query),
          )
          .sort((a, b) => a.alias.localeCompare(b.alias));
        const page = contacts.slice(offset, offset + limit);
        const next = offset + limit < contacts.length ? encodeCursor(this.salt, "contacts", offset + limit) : null;
        return okResult({
          kind: "contacts",
          items: page.map((c) => ({
            ref: c.ref,
            alias: c.alias,
            role: c.role,
            type: "contact",
            ...(c.displayName ? { displayName: c.displayName } : {}),
          })),
          nextCursor: next,
          total: contacts.length,
        });
      }
      // Eligible chats only.
      const chats = await this.requireAdapter().listChats();
      const eligibleViews: Array<Record<string, unknown>> = [];
      for (const chat of chats) {
        const eligibility = await this.recheckChat(chat, ledger, false, "list");
        if (!eligibility.eligible) continue;
        const chatRef = chatRefFromCoreChatId(this.salt, chat.id);
        const row = ledger.getChatByRef(chatRef);
        const participants = await this.eligibleParticipantRefs(chat, eligibility, ledger);
        const name = chat.name;
        if (query && !name.toLowerCase().includes(query) && !chatRef.toLowerCase().includes(query)) {
          // Also allow alias lookup for DM names.
          const aliases = participants
            .map((r) => ledger.getPolicyByRef(r)?.alias ?? "")
            .join(" ")
            .toLowerCase();
          if (!aliases.includes(query)) continue;
        }
        eligibleViews.push({
          ref: chatRef,
          kind: "chat",
          type: chat.chatType,
          name,
          mode: row?.mode ?? "addressed",
          pendingCount: ledger.countPendingByChat(chatRef),
          participantRefs: participants,
        });
      }
      eligibleViews.sort((a, b) => String(a.ref).localeCompare(String(b.ref)));
      const page = eligibleViews.slice(offset, offset + limit);
      const next = offset + limit < eligibleViews.length ? encodeCursor(this.salt, "chats", offset + limit) : null;
      return okResult({ kind: "chats", items: page, nextCursor: next, total: eligibleViews.length });
    } catch (err) {
      return this.toolCatch(err);
    }
  }

  private async eligibleParticipantRefs(chat: RawChat, eligibility: ChatEligibility, ledger: Ledger): Promise<string[]> {
    const refs: string[] = [];
    for (const id of chat.contactIds) {
      if (id === 1) continue;
      const binding = await this.requireAdapter().resolveContact(id, false);
      if (binding.fingerprint) {
        const ref = contactRefFromFingerprint(binding.fingerprint);
        const pol = ledger.getPolicyByFingerprint(binding.fingerprint);
        if (pol && pol.ref === ref) refs.push(ref);
      }
    }
    return [...new Set(refs)];
  }

  async toolRead(params: {
    chat: string;
    before?: string;
    limit?: number;
    attachment?: string;
  }): Promise<ToolCallResult> {
    try {
      const { ledger, adapter } = this.requireReadyForMessaging();
      const chatId = parseChatRef(this.salt, params.chat);
      if (chatId === null) return errorResult("invalid_ref", "unknown chat ref");
      const chatRow = ledger.getChatByRef(params.chat);
      const chat = chatRow ? await this.getChatInfo(chatRow.coreChatId, true) : null;
      if (!chat) return errorResult("not_found", "chat not found");
      if (chatId !== chat.id) return errorResult("invalid_ref", "chat ref does not match chat");
      const eligibility = await this.recheckChat(chat, ledger, false, "read");
      if (!eligibility.eligible) {
        return errorResult("chat_not_eligible", "chat is not eligible for model reads", {
          reason: eligibility.reason,
        });
      }
      if (params.attachment) {
        const attachMsgId = parseAttachmentRef(this.salt, params.attachment);
        if (attachMsgId === null) return errorResult("invalid_ref", "unknown attachment ref");
        const raw = await adapter.getMessage(attachMsgId);
        if (raw.chatId !== chat.id) return errorResult("cross_chat_quote", "attachment does not belong to this chat");
        if (!raw.file && !raw.fileName && raw.fileBytes === 0) {
          return errorResult("not_found", "message has no attachment");
        }
        if (raw.downloadState !== "Done" || !raw.file) {
          return errorResult("attachment_not_ready", "attachment is not downloaded yet", {
            downloadState: raw.downloadState,
          });
        }
        const msgRef = messageRefFromCoreMessageId(this.salt, raw.id);
        const exported = exportIncomingAttachment({
          coreFilePath: raw.file,
          incomingDir: this.paths!.incomingDir,
          messageRef: msgRef,
          fileName: raw.fileName,
          maxBytes: this.maxAttachmentBytes,
        });
        return okResult({
          chat: params.chat,
          attachment: {
            ref: attachmentRefFromMessageRef(msgRef),
            messageRef: msgRef,
            name: exported.name,
            mime: raw.fileMime,
            bytes: exported.bytes,
            path: exported.localPath,
          },
        });
      }
      const limit = Math.min(Math.max(Math.trunc(params.limit ?? LIMITS.defaultPage), 1), LIMITS.maxPage);
      if (params.limit !== undefined && (!Number.isInteger(params.limit) || params.limit < 1)) {
        return errorResult("invalid_input", "limit must be a positive integer");
      }
      const allIds = await adapter.getMessageIds(chat.id, false);
      let endIndex = allIds.length;
      if (params.before) {
        const beforeId = parseMessageRef(this.salt, params.before);
        if (beforeId === null) return errorResult("invalid_ref", "unknown message cursor");
        const idx = allIds.indexOf(beforeId);
        if (idx < 0) return errorResult("cross_chat_quote", "before cursor does not belong to this chat");
        endIndex = idx;
      }
      const slice = allIds.slice(0, endIndex);
      const pageIds = slice.slice(Math.max(0, slice.length - limit));
      const hasOlder = pageIds.length > 0 && slice.length > pageIds.length;
      const loaded = await adapter.getMessages(pageIds);
      const messages: Array<Record<string, unknown>> = [];
      for (const id of pageIds) {
        const raw = loaded.get(id);
        if (!raw || "__loadError" in raw) continue;
        const msgRef = messageRefFromCoreMessageId(this.salt, id);
        let sender: Record<string, unknown>;
        if (raw.fromId === 1) {
          sender = { ref: null, alias: this.profileName, role: "self", self: true };
        } else if (raw.fromId === 2 || raw.isInfo) {
          sender = { ref: null, alias: null, role: "system", approved: false };
        } else {
          const sb = await this.senderForContact(raw.fromId, false, ledger);
          sender = {
            ref: sb.sender.ref,
            alias: sb.sender.alias,
            role: sb.sender.role,
            approved: sb.sender.approved,
            unresolved: sb.sender.unresolved ?? undefined,
          };
        }
        const parentCore = this.parentCoreMessageId(raw);
        const file = raw.file || raw.fileName || raw.fileBytes > 0
          ? {
              ref: attachmentRefFromMessageRef(msgRef),
              name: raw.fileName,
              mime: raw.fileMime,
              bytes: raw.fileBytes,
              downloadState: raw.downloadState,
            }
          : null;
        messages.push({
          ref: msgRef,
          sender,
          time: new Date(raw.timestampMs || raw.receivedTimestampMs || 0).toISOString(),
          replyParent: parentCore ? messageRefFromCoreMessageId(this.salt, parentCore) : null,
          text: raw.text,
          file,
          ...(raw.isInfo ? { isInfo: true } : {}),
          ...(raw.isEdited ? { isEdited: true } : {}),
          ...(raw.isForwarded ? { isForwarded: true } : {}),
        });
      }
      let nextCursor = pageIds.length > 0 ? messageRefFromCoreMessageId(this.salt, pageIds[0]!) : null;
      if (!hasOlder && pageIds.length === slice.length) {
        // If we returned from the beginning, don't offer an older cursor.
        nextCursor = null;
      }
      // Enforce 16 KiB rendered page with visible continuation.
      let result: Record<string, unknown> = {
        chat: params.chat,
        messages,
        nextCursor,
        truncated: false,
      };
      let rendered = JSON.stringify(result);
      if (Buffer.byteLength(rendered, "utf8") > LIMITS.maxPageBytes) {
        while (messages.length > 1 && Buffer.byteLength(JSON.stringify({ ...result, messages, truncated: true }), "utf8") > LIMITS.maxPageBytes) {
          messages.shift();
          result.nextCursor = messages[0] && typeof messages[0].ref === "string" ? messages[0].ref : nextCursor;
        }
        // One huge message: truncate its text until it fits.
        if (messages.length === 1 && Buffer.byteLength(JSON.stringify({ ...result, messages, truncated: true }), "utf8") > LIMITS.maxPageBytes) {
          const m = messages[0]!;
          const others = { ...m };
          delete others.text;
          const baseBytes = Buffer.byteLength(JSON.stringify({ ...result, messages: [{ ...others, text: "" }], truncated: true }), "utf8");
          const room = Math.max(256, LIMITS.maxPageBytes - baseBytes - 64);
          m.text = truncateText(String(m.text ?? ""), room) + "\n[truncated]";
          if (typeof m.ref === "string") result.nextCursor = m.ref;
        }
        result = { ...result, messages, nextCursor: result.nextCursor, truncated: true, continuation: "Page capped at 16 KiB; pass before=<nextCursor> for older messages." };
        rendered = JSON.stringify(result);
      }
      return { content: [{ type: "text", text: rendered }], details: result };
    } catch (err) {
      return this.toolCatch(err);
    }
  }

  async toolSend(
    params: {
      chat: string;
      text?: string;
      file?: string;
      replyTo?: string;
      requestId?: string;
    },
    toolCallId: string,
  ): Promise<ToolCallResult> {
    let temp: SafeOutboundFile | null = null;
    try {
      const { ledger, adapter } = this.requireReadyForMessaging();
      if (!params.chat || typeof params.chat !== "string") return errorResult("invalid_input", "chat is required");
      const chatId = parseChatRef(this.salt, params.chat);
      if (chatId === null) return errorResult("invalid_ref", "unknown chat ref");
      const chatRow = ledger.getChatByRef(params.chat);
      const chat = chatRow ? await this.getChatInfo(chatRow.coreChatId, true) : null;
      if (!chat || chat.id !== chatId) return errorResult("not_found", "chat not found");
      const eligibility = await this.recheckChat(chat, ledger, true, "send");
      if (!eligibility.eligible) {
        return errorResult("chat_not_eligible", "sending refused: chat has untrusted or unresolved membership", {
          reason: eligibility.reason,
        });
      }
      if (params.text !== undefined && typeof params.text !== "string") {
        return errorResult("invalid_input", "text must be a string");
      }
      if (params.file !== undefined && typeof params.file !== "string") {
        return errorResult("invalid_input", "file must be a workspace-relative path under dc-exchange/");
      }
      const text = params.text ?? null;
      if ((!text || text.length === 0) && !params.file) {
        return errorResult("invalid_input", "provide text and/or file");
      }
      if (text !== null && Buffer.byteLength(text, "utf8") > LIMITS.maxOutboundTextBytes) {
        return errorResult("size_limit", `outbound text exceeds ${LIMITS.maxOutboundTextBytes} bytes`, {
          bytes: Buffer.byteLength(text, "utf8"),
          maxBytes: LIMITS.maxOutboundTextBytes,
        });
      }
      let requestId: string | null = null;
      if (params.requestId !== undefined) {
        if (typeof params.requestId !== "string" || !REQUEST_ID_RE.test(params.requestId)) {
          return errorResult("invalid_input", "requestId must match ^[A-Za-z0-9_.:-]{1,128}$");
        }
        requestId = params.requestId;
      }
      let replyParentCoreId: number | null = null;
      let replyParentRef: string | null = null;
      if (params.replyTo !== undefined) {
        if (typeof params.replyTo !== "string") return errorResult("invalid_input", "replyTo must be a message ref");
        const parentId = parseMessageRef(this.salt, params.replyTo);
        if (parentId === null) return errorResult("invalid_ref", "unknown replyTo message ref");
        const parentRaw = await adapter.getMessage(parentId);
        if (parentRaw.chatId !== chat.id) {
          return errorResult("cross_chat_quote", "replyTo message belongs to another chat");
        }
        replyParentCoreId = parentId;
        replyParentRef = params.replyTo;
      }
      if (params.file) {
        temp = prepareOutboundFile({
          workspace: this.workspace,
          exchangeDir: this.paths!.exchangeDir,
          relativePath: params.file,
          stateDir: this.paths!.profileDir,
          maxBytes: this.maxAttachmentBytes,
        });
      }
      const digestInput = {
        chat: params.chat,
        text,
        file: temp ? { name: temp.safeName, bytes: temp.bytes, digest: temp.digest } : null,
        replyTo: replyParentRef,
      };
      const inputDigest = sha256Hex(stableJson(digestInput));
      const sessionRef = this.host.sessionRef() ?? "ephemeral";
      const toolCallKey = `${sessionRef}#${toolCallId}`;
      const existingByTool = ledger.getOutgoingByToolCallKey(toolCallKey);
      if (existingByTool) {
        if (existingByTool.inputDigest !== inputDigest) {
          return errorResult("conflict", "same tool call key was already used with different input", {
            operation: existingByTool.opId,
          });
        }
        if (!(existingByTool.retryAuthorized && ["uncertain", "failed", "intent"].includes(existingByTool.state))) {
          return this.outgoingStateResult(existingByTool, true);
        }
      }
      let existingByRequest: OutgoingRow | null = null;
      if (requestId) {
        existingByRequest = ledger.getOutgoingByRequestKey(`request:${requestId}`);
        if (!existingByRequest && ledger.getRequest(requestId)) {
          return errorResult("conflict", "requestId is already associated with another operation", { requestId });
        }
        if (existingByRequest) {
          if (existingByRequest.inputDigest !== inputDigest) {
            return errorResult("conflict", "requestId was already used with different input", {
              operation: existingByRequest.opId,
              requestId,
            });
          }
          if (
            !(existingByRequest.retryAuthorized && ["uncertain", "failed", "intent"].includes(existingByRequest.state))
          ) {
            return this.outgoingStateResult(existingByRequest, true);
          }
        }
      }
      const reuseRow = existingByTool?.retryAuthorized
        ? existingByTool
        : existingByRequest?.retryAuthorized
          ? existingByRequest
          : null;
      const now = this.now();
      if (!reuseRow) {
        const sentTimestamps = ledger.getBudgetTimestamps("outbound_send", now - this.budget.windowMs);
        const budgetCheck = checkOutboundBudget(sentTimestamps, now, this.budget);
        if (!budgetCheck.allowed) {
          const { holdId, shouldWarn } = ledger.setHold({
            scope: "chat",
            chatRef: params.chat,
            kind: "loop",
            reason: "outbound_budget",
            now,
          });
          if (shouldWarn) {
            this.notify("pi-deltachat hold: outbound send budget exceeded; run /dc resume to release", "warning");
            ledger.markHoldWarned(holdId, now);
          }
          return errorResult("budget_exceeded", `outbound send budget exceeded (${budgetCheck.used}/${this.budget.outboundSends} in window)`, {
            used: budgetCheck.used,
            limit: this.budget.outboundSends,
          });
        }
      }
      let row: OutgoingRow;
      if (reuseRow) {
        row = reuseRow;
        ledger.authorizeOutgoingRetry(row.opId, now);
        ledger.db.prepare("UPDATE outgoing SET retry_authorized = 0, updated_at = ? WHERE op_id = ?").run(now, row.opId);
      } else {
        const opId = newOpaqueId("op", 10);
        row = ledger.insertOutgoingIntent({
          opId,
          toolCallKey,
          requestKey: requestId ? `request:${requestId}` : null,
          chatRef: params.chat,
          coreChatId: chat.id,
          inputDigest,
          requestId,
          replyParentRef,
          replyParentCoreId,
          now,
          batchId: this.activeRun?.batchId ?? null,
          fileName: temp?.safeName ?? null,
          fileBytes: temp?.bytes ?? null,
        });
        ledger.recordOutboundSendBudget(opId, params.chat, now);
      }
      const cacheKey = row.opId;
      // A new attempt owns the fresh temp copy; clean any older cached copy.
      const previousCache = this.outboundInputCache.get(cacheKey);
      if (previousCache?.filePath && previousCache.filePath !== temp?.tempPath) {
        cleanupTempFile(previousCache.filePath);
      }
      const attemptFilePath = temp?.tempPath ?? null;
      const attemptFileName = temp?.safeName ?? null;
      this.outboundInputCache.set(cacheKey, {
        chatId: chat.id,
        text,
        filePath: attemptFilePath,
        fileName: attemptFileName,
        quotedMessageId: replyParentCoreId,
      });
      // Ownership of the temp file transferred to the cache; finally must not
      // delete it unless this attempt becomes terminal.
      temp = null;
      let res: Awaited<ReturnType<CoreAdapter["sendMessage"]>>;
      try {
        res = await adapter.sendMessage({
          chatId: chat.id,
          text,
          filePath: attemptFilePath,
          fileName: attemptFileName,
          quotedMessageId: replyParentCoreId,
        });
      } catch (err) {
        res = { ok: false as const, error: err instanceof Error ? err.message : String(err), ambiguous: true };
      }
      if (res.ok) {
        let coreState: number | null = null;
        try {
          coreState = (await adapter.getMessage(res.msgId)).state;
        } catch {
          coreState = null;
        }
        const msgRef = messageRefFromCoreMessageId(this.salt, res.msgId);
        ledger.transaction(() => {
          ledger.setOutgoingAccepted(row.opId, res.msgId, msgRef, coreState, now);
          if (requestId) {
            if (!ledger.getRequest(requestId)) {
              ledger.insertRequest({
                requestId,
                opId: row.opId,
                chatRef: params.chat,
                coreChatId: chat.id,
                requestMsgId: res.msgId,
                requestMsgRef: msgRef,
                createdAt: now,
                expiresAt: now + this.budget.requestTtlMs,
              });
            }
          }
        });
        this.outboundInputCache.delete(cacheKey);
        cleanupTempFile(attemptFilePath);
        const updated = ledger.getOutgoing(row.opId)!;
        return okResult({
          operation: updated.opId,
          message: updated.coreMsgRef,
          state: updated.state,
          coreState: updated.coreState,
          ...(requestId ? { requestId, requestExpiresAt: now + this.budget.requestTtlMs } : {}),
          deduplicated: Boolean(reuseRow),
        });
      }
      if (res.ambiguous) {
        ledger.setOutgoingUncertain(row.opId, res.error, now);
        // Keep temp file/cache for explicit resolve retry during this process.
        return errorResult(
          "uncertain_operation",
          "Core acceptance is ambiguous; no second copy will be sent automatically. Inspect /dc pending and resolve locally.",
          { operation: row.opId },
          { operation: row.opId, state: "uncertain" },
        );
      }
      ledger.setOutgoingFailed(row.opId, res.error, null, now);
      cleanupTempFile(attemptFilePath);
      this.outboundInputCache.delete(cacheKey);
      return errorResult("core_rejected", `Core rejected the send: ${res.error}`, { operation: row.opId }, {
        operation: row.opId,
        state: "failed",
      });
    } catch (err) {
      return this.toolCatch(err);
    } finally {
      if (temp) cleanupTempFile(temp.tempPath);
    }
  }

  private outgoingStateResult(row: OutgoingRow, deduplicated: boolean): ToolCallResult {
    const payload = {
      operation: row.opId,
      ...(row.coreMsgRef ? { message: row.coreMsgRef } : {}),
      state: row.state,
      coreState: row.coreState,
      ...(row.requestId ? { requestId: row.requestId } : {}),
      ...(row.answeredAt ? { answeredAt: row.answeredAt, answerRef: row.answerRef } : {}),
      ...(row.error ? { error: row.error } : {}),
      deduplicated,
    };
    if (row.state === "failed" || row.state === "uncertain") {
      return {
        content: [{ type: "text", text: JSON.stringify({ error: { code: row.state === "failed" ? "core_rejected" : "uncertain_operation", message: row.error ?? row.state }, ...payload }) }],
        details: payload,
        isError: true,
      };
    }
    return okResult(payload);
  }

  async toolGroup(
    params: {
      action: "create" | "add";
      name?: string;
      chat?: string;
      contacts: string[];
    },
    _toolCallId: string,
  ): Promise<ToolCallResult> {
    try {
      const { ledger, adapter } = this.requireReadyForMessaging();
      if (params.action !== "create" && params.action !== "add") {
        return errorResult("invalid_input", "action must be create or add");
      }
      if (!this.activeRun?.operatorAuthorized) {
        return errorResult(
          "operator_required",
          "group membership changes require an operator-authenticated turn (local operator or approved operator message)",
        );
      }
      if (!Array.isArray(params.contacts) || params.contacts.some((c) => typeof c !== "string")) {
        return errorResult("invalid_input", "contacts must be an array of approved contact refs");
      }
      const refs = [...new Set(params.contacts)];
      if (refs.length === 0) return errorResult("invalid_input", "at least one approved contact ref is required");
      if (refs.length !== params.contacts.length) return errorResult("invalid_input", "duplicate contact refs are not allowed");
      const resolved: Array<{ ref: string; alias: string; contactId: number }> = [];
      // Resolve refs against live contacts to get current Core contact ids.
      const liveContacts = await adapter.listContacts();
      const liveByRef = new Map<string, { contactId: number; binding: ContactBindingRaw }>();
      for (const c of liveContacts) {
        if (c.isBlocked) continue;
        const binding = await adapter.resolveContact(c.id, true);
        if (!binding.fingerprint) continue;
        const ref = contactRefFromFingerprint(binding.fingerprint);
        liveByRef.set(ref, { contactId: c.id, binding });
      }
      for (const ref of refs) {
        const pol = ledger.getPolicyByRef(ref);
        if (!pol) return errorResult("contact_not_approved", `contact ref is not approved: ${ref}`);
        const live = liveByRef.get(ref);
        if (!live || live.binding.fingerprint !== pol.fingerprint) {
          return errorResult("contact_not_approved", `approved contact is not present with the expected key: ${ref}`);
        }
        resolved.push({ ref, alias: pol.alias, contactId: live.contactId });
      }
      let targetName: string | null = null;
      let targetChatRef: string | null = null;
      let targetChat: RawChat | null = null;
      if (params.action === "create") {
        targetName = (params.name ?? "").trim();
        if (!targetName || targetName.length > 100 || /[\u0000-\u001f\u007f]/.test(targetName)) {
          return errorResult("invalid_input", "group name must be 1..100 printable characters");
        }
      } else {
        if (!params.chat) return errorResult("invalid_input", "chat is required for add");
        const targetId = parseChatRef(this.salt, params.chat);
        if (targetId === null) return errorResult("invalid_ref", "unknown chat ref");
        const ledgerRow = ledger.getChatByRef(params.chat);
        if (!ledgerRow || ledgerRow.coreChatId !== targetId) return errorResult("not_found", "chat not found");
        targetChatRef = params.chat;
        try {
          targetChat = await adapter.getChat(targetId);
        } catch {
          return errorResult("not_found", "chat not found");
        }
        if (targetChat.chatType !== "Group") return errorResult("invalid_input", "members can only be added to a group");
      }
      const proposalId = ledger.createProposal({
        kind: params.action === "create" ? "group_create" : "group_add",
        name: targetName,
        chatRef: targetChatRef,
        contactRefs: refs,
        requestedByBatch: this.activeRun?.batchId ?? null,
        now: this.now(),
      });
      const warning =
        "Ordinary Delta Chat groups give every member equal rights; messages sent to the group reach all current members.";
      let approved = false;
      try {
        approved = await this.host.confirm(
          params.action === "create" ? `Create group ${targetName}` : "Add group members",
          `Operator confirmation required.\n${warning}\n\n${params.action === "create" ? `Create group "${targetName}" with:` : `Add to ${targetChatRef}:`}\n${resolved.map((r) => `- ${r.alias} (${r.ref})`).join("\n")}`,
        );
      } catch {
        approved = false;
      }
      if (!approved) {
        return okResult({
          proposal: proposalId,
          state: "pending_approval",
          approvalRequired: true,
          activated: false,
          warning,
          message: "Operator approval is required. Inspect /dc pending and approve with /dc resolve <id> retry, or dismiss.",
        });
      }
      return await this.executeProposal(proposalId);
    } catch (err) {
      return this.toolCatch(err);
    }
  }

  private async executeProposal(proposalId: string): Promise<ToolCallResult> {
    const { ledger, adapter } = this.requireReadyForMessaging();
    const prop = ledger.getProposal(proposalId);
    if (!prop) return errorResult("not_found", "proposal not found");
    if (prop.state !== "pending") return errorResult("conflict", `proposal is already ${prop.state}`);
    const results: Array<{ ref: string; alias: string; ok: boolean; error?: string }> = [];
    if (prop.kind === "group_create") {
      const liveContacts = await adapter.listContacts();
      const liveByRef = new Map<string, number>();
      for (const c of liveContacts) {
        if (c.isBlocked) continue;
        const binding = await adapter.resolveContact(c.id, true);
        if (binding.fingerprint) {
          const ref = contactRefFromFingerprint(binding.fingerprint);
          const pol = ledger.getPolicyByRef(ref);
          if (pol && pol.fingerprint === binding.fingerprint) liveByRef.set(ref, c.id);
        }
      }
      let chatId: number;
      try {
        chatId = await adapter.createGroup(prop.name ?? "group");
      } catch (err) {
        const msg = (err as Error).message;
        ledger.setProposalState(proposalId, "dismissed", { error: msg }, this.now());
        return errorResult("core_rejected", `Core rejected group creation: ${msg}`);
      }
      for (const ref of prop.contactRefs) {
        const pol = ledger.getPolicyByRef(ref);
        const cid = liveByRef.get(ref);
        if (!pol || cid === undefined) {
          results.push({ ref, alias: pol?.alias ?? "?", ok: false, error: "not_approved_or_missing" });
          continue;
        }
        const r = await adapter.addContactToChat(chatId, cid);
        results.push({ ref, alias: pol.alias, ok: r.ok, ...(r.error ? { error: r.error } : {}) });
      }
      const chat = await this.getChatInfo(chatId, true);
      const eligibility = await this.recheckChat(chat, ledger, true, "group_create");
      const chatRef = chatRefFromCoreChatId(this.salt, chatId);
      const payload = {
        proposal: proposalId,
        state: "executed",
        chat: {
          ref: chatRef,
          type: chat.chatType,
          name: chat.name,
          mode: ledger.getChatByRef(chatRef)?.mode ?? "addressed",
          participantRefs: await this.eligibleParticipantRefs(chat, eligibility, ledger),
        },
        members: results,
        activation: { eligible: eligibility.eligible, reason: eligibility.reason },
        warning: "Ordinary Delta Chat groups give every member equal rights; messages sent to the group reach all current members.",
      };
      ledger.setProposalState(proposalId, "executed", payload, this.now());
      return okResult(payload);
    }
    // group_add
    if (!prop.chatRef) {
      ledger.setProposalState(proposalId, "dismissed", { error: "missing chat" }, this.now());
      return errorResult("invalid_input", "proposal has no target chat");
    }
    const parsedTargetId = parseChatRef(this.salt, prop.chatRef);
    let chat: RawChat;
    try {
      if (parsedTargetId === null) throw new Error("invalid ref");
      chat = await this.getChatInfo(parsedTargetId, true);
    } catch {
      ledger.setProposalState(proposalId, "dismissed", { error: "chat_not_found" }, this.now());
      return errorResult("not_found", "target chat not found");
    }
    if (chat.chatType !== "Group") {
      ledger.setProposalState(proposalId, "dismissed", { error: "not_a_group" }, this.now());
      return errorResult("invalid_input", "members can only be added to a group");
    }
    const liveContacts = await adapter.listContacts();
    const liveByRef = new Map<string, number>();
    for (const c of liveContacts) {
      if (c.isBlocked) continue;
      const binding = await adapter.resolveContact(c.id, true);
      if (binding.fingerprint) {
        const ref = contactRefFromFingerprint(binding.fingerprint);
        const pol = ledger.getPolicyByRef(ref);
        if (pol && pol.fingerprint === binding.fingerprint) liveByRef.set(ref, c.id);
      }
    }
    for (const ref of prop.contactRefs) {
      const pol = ledger.getPolicyByRef(ref);
      const cid = liveByRef.get(ref);
      if (!pol || cid === undefined) {
        results.push({ ref, alias: pol?.alias ?? "?", ok: false, error: "not_approved_or_missing" });
        continue;
      }
      const r = await adapter.addContactToChat(chat.id, cid);
      results.push({ ref, alias: pol.alias, ok: r.ok, ...(r.error ? { error: r.error } : {}) });
    }
    const updatedChat = await this.getChatInfo(chat.id, true);
    const eligibility = await this.recheckChat(updatedChat, ledger, true, "group_add");
    const payload = {
      proposal: proposalId,
      state: "executed",
      chat: {
        ref: prop.chatRef,
        type: updatedChat.chatType,
        name: updatedChat.name,
        mode: ledger.getChatByRef(prop.chatRef)?.mode ?? "addressed",
        participantRefs: await this.eligibleParticipantRefs(updatedChat, eligibility, ledger),
      },
      members: results,
      activation: { eligible: eligibility.eligible, reason: eligibility.reason },
      warning: "Ordinary Delta Chat groups give every member equal rights; messages sent to the group reach all current members.",
    };
    ledger.setProposalState(proposalId, "executed", payload, this.now());
    return okResult(payload);
  }

  private toolCatch(err: unknown): ToolCallResult {
    if (isFeedbackLedgerError(err)) {
      const e = this.markLedgerFailure(err);
      return errorResult(e.code, e.message);
    }
    const e = toDcError(err);
    return errorResult(e.code, e.message, e.details);
  }

  // ----------------------------------------------------------- local commands

  async command(rawArgs: string): Promise<string> {
    const args = rawArgs.trim().split(/\s+/).filter(Boolean);
    const sub = args.shift() ?? "";
    try {
      switch (sub) {
        case "":
        case "help":
          return [
            "Usage: /dc <command>",
            "/dc attach <profile>   (attach/switch this Pi session to a profile)",
            "/dc init [relay-url|DCACCOUNT:...|custom]",
            "/dc pair [invite]",
            "/dc trust <contact-ref> operator|peer <alias>",
            "/dc revoke <contact-ref>",
            "/dc chats",
            "/dc mode <chat-ref> observe|addressed|participate",
            "/dc pause",
            "/dc resume",
            "/dc status",
            "/dc pending",
            "/dc resolve <id> retry|dismiss",
          ].join("\n");
        case "init":
          return await this.cmdInit(args);
        case "pair":
          return await this.cmdPair(args.join(" ").trim());
        case "trust":
          return await this.cmdTrust(args);
        case "revoke":
          return await this.cmdRevoke(args);
        case "chats":
          return await this.cmdChats();
        case "mode":
          return await this.cmdMode(args);
        case "pause":
          return await this.cmdPause();
        case "resume":
          return await this.cmdResume();
        case "status":
          return await this.cmdStatus();
        case "pending":
          return await this.cmdPending();
        case "resolve":
          return await this.cmdResolve(args);
        default:
          return `Unknown /dc command: ${sub}. Run /dc help.`;
      }
    } catch (err) {
      const e = toDcError(err);
      if (e.code === "ledger_error" && isFeedbackLedgerError(err)) this.markLedgerFailure(err);
      return `Error (${e.code}): ${e.message}`;
    }
  }

  private requireInitializedForCommand(): void {
    if (this.blocked) throw this.blocked;
    if (this.state === "uninitialized" || !this.binding || !this.toolkit) {
      throw new DcError("not_initialized", "profile not initialized; run /dc init");
    }
  }

  private async describeIdentity(): Promise<string> {
    const binding = this.binding;
    if (!binding) return "uninitialized";
    const fp = binding.fingerprint ? formatFingerprint(binding.fingerprint) : "unresolved";
    return [
      `profile: ${this.profileName}`,
      `workspace: ${binding.workspace}`,
      `address: ${binding.address ?? "(unknown)"}`,
      `fingerprint: ${fp}`,
      `relay: ${binding.relay ?? "(unknown)"}`,
      `core: ${binding.coreVersion}`,
      `generation: ${binding.generation.slice(0, 12)}…`,
    ].join("\n");
  }

  private async cmdPair(invite: string): Promise<string> {
    this.requireInitializedForCommand();
    const adapter = this.requireAdapter();
    if (!invite) {
      const qr = await adapter.getOwnQr();
      // Display locally only; never log or store the invite link.
      let qrText = "";
      try {
        qrText = renderTerminalQr(qr.url);
      } catch {
        qrText = "";
      }
      return [
        "Private SecureJoin contact QR (do not share publicly):",
        ...(qrText ? [qrText.trimEnd()] : []),
        qr.url,
        `fingerprint: ${qr.fingerprint ? formatFingerprint(qr.fingerprint) : "unresolved"}`,
        "Scan this from Delta Chat, then have the contact trust this profile locally with /dc trust.",
      ].join("\n");
    }
    const info = await adapter.checkQr(invite);
    if (info.kind !== "askVerifyContact") {
      throw new DcError(
        "invalid_input",
        `refusing to act: invite is not a contact invite (detected ${info.kind}${info.groupName ? ` for group ${info.groupName}` : ""})`,
      );
    }
    const fp = info.fingerprint;
    if (!fp) throw new DcError("invalid_input", "contact invite does not contain a key fingerprint");
    const confirmed = await this.host.confirm(
      "Pair contact",
      `Join SecureJoin with the contact whose key fingerprint is:\n${formatFingerprint(fp)}\n\nCompare this out-of-band with the other device's encryption information before continuing.`,
    );
    if (!confirmed) throw new DcError("forbidden", "pairing was not confirmed");
    const chatId = await adapter.secureJoin(invite);
    const binding = await adapter.waitForSecureJoinContact(chatId, fp, 45000);
    const ref = contactRefFromFingerprint(fp);
    this.toolkit!.upsertContactCache({
      coreContactId: binding.contactId,
      ref,
      fingerprint: fp,
      address: binding.address || null,
      authName: binding.authName || null,
      displayName: binding.displayName || null,
      status: binding.status,
      error: binding.error,
      now: this.now(),
    });
    return [
      `Paired with ${binding.displayName || binding.address || "contact"} (contact ref ${ref}).`,
      `fingerprint: ${formatFingerprint(fp)}`,
      "Pairing does not grant trust. Verify independently, then run:",
      `/dc trust ${ref} operator <alias>   (or peer <alias>)`,
    ].join("\n");
  }

  private async cmdTrust(args: string[]): Promise<string> {
    this.requireInitializedForCommand();
    const [ref, roleArg, aliasArg] = args;
    if (!ref || !roleArg || !aliasArg || args.length !== 3) {
      throw new DcError("invalid_input", "usage: /dc trust <contact-ref> operator|peer <alias>");
    }
    if (roleArg !== "operator" && roleArg !== "peer") {
      throw new DcError("invalid_input", "role must be operator or peer");
    }
    const role = roleArg as ContactRole;
    if (!ALIAS_RE.test(aliasArg)) {
      throw new DcError("invalid_input", "alias must match ^[A-Za-z][A-Za-z0-9_-]{0,47}$");
    }
    const ledger = this.toolkit!;
    const policy = this.policyView();
    if (isAliasTaken(policy, aliasArg, ref)) {
      throw new DcError("duplicate_key", `alias "${aliasArg}" is already in use (aliases are case-insensitive; own alias is ${this.profileName})`);
    }
    const adapter = this.requireAdapter();
    const contacts = await adapter.listContacts();
    let match: ContactBindingRaw | null = null;
    let identityChange: { previousFingerprint: string; currentFingerprint: string | null } | null = null;
    for (const c of contacts) {
      const binding = await adapter.resolveContact(c.id, true);
      if (binding.fingerprint) {
        const candRef = contactRefFromFingerprint(binding.fingerprint);
        if (candRef === ref) {
          match = binding;
          const prev = ledger.getContactCache(c.id);
          if (prev?.fingerprint && binding.fingerprint !== prev.fingerprint) {
            identityChange = { previousFingerprint: prev.fingerprint, currentFingerprint: binding.fingerprint };
          }
          if (!identityChange) break;
        }
      }
    }
    if (!match || !match.fingerprint) {
      throw new DcError("not_found", "no known contact matches that key-bound contact ref; pair first");
    }
    // Identity changes are never auto-approved; the confirmation text below
    // shows both fingerprints so the operator can verify independently.
    let encryptionInfo = "";
    try {
      encryptionInfo = await adapter.getContactEncryptionInfo(match.contactId);
    } catch {
      encryptionInfo = "(encryption info unavailable)";
    }
    const confirmed = await this.host.confirm(
      `Trust ${aliasArg} as ${role}`,
      [
        `Contact ref: ${ref}`,
        `Fingerprint: ${formatFingerprint(match.fingerprint)}`,
        `Address: ${match.address || "(none)"}`,
        `Name: ${match.displayName || match.authName || "(none)"}`,
        "",
        "Encryption info (inspection only; not parsed):",
        truncateText(encryptionInfo, 1200),
        "",
        ...(identityChange
          ? [
              "",
              "IDENTITY CHANGE DETECTED for this contact id:",
              `previous: ${formatFingerprint(identityChange.previousFingerprint)}`,
              `current:  ${formatFingerprint(identityChange.currentFingerprint ?? "(none)")}`,
            ]
          : []),
        role === "peer"
          ? "WARNING machine-level trust: a peer granted autonomous turns can influence everything Pi can do in this workspace, including shell commands under your user."
          : "Operator contacts may assign work and send local control commands in DMs.",
        "Approve this identity?",
      ].join("\n"),
    );
    if (!confirmed) throw new DcError("forbidden", "trust was not confirmed");
    const res = ledger.approveContact({
      ref,
      fingerprint: match.fingerprint,
      alias: aliasArg,
      role,
      coreContactId: match.contactId,
      address: match.address || null,
      displayName: match.displayName || null,
      authName: match.authName || null,
      now: this.now(),
    });
    ledger.upsertContactCache({
      coreContactId: match.contactId,
      ref,
      fingerprint: match.fingerprint,
      address: match.address || null,
      authName: match.authName || null,
      displayName: match.displayName || null,
      status: match.status,
      error: match.error,
      now: this.now(),
    });
    // Recheck affected groups; all-approved groups become eligible automatically.
    this.eligibilityCache.clear();
    await this.reconcileAll("trust");
    return `Trusted ${res.contact.alias} as ${res.contact.role} (${res.contact.ref}), policy revision ${res.revision}.`;
  }

  private async cmdRevoke(args: string[]): Promise<string> {
    this.requireInitializedForCommand();
    const [ref] = args;
    if (!ref || args.length !== 1) throw new DcError("invalid_input", "usage: /dc revoke <contact-ref>");
    const ledger = this.toolkit!;
    const res = ledger.revokeContact(ref, this.now());
    if (!res.contact) throw new DcError("not_found", "contact ref is not currently approved");
    this.eligibilityCache.clear();
    // Immediately recheck all chats so affected groups go on hold.
    await this.reconcileAll("revoke");
    return `Revoked ${ref}; invalidated ${res.invalidated} pending dispatch item(s); affected groups rechecked. Previously exposed messages cannot be recalled.`;
  }

  private async cmdChats(): Promise<string> {
    this.requireInitializedForCommand();
    const ledger = this.toolkit!;
    const adapter = this.requireAdapter();
    const chats = await adapter.listChats();
    const lines: string[] = [];
    let shown = 0;
    for (const chat of chats) {
      if (shown >= 40) {
        lines.push(`… more chats omitted (${chats.length - shown} not shown)`);
        break;
      }
      const chatRef = chatRefFromCoreChatId(this.salt, chat.id);
      const eligibility = await this.recheckChat(chat, ledger, false, "chats");
      const row = ledger.getChatByRef(chatRef);
      const activeHold = ledger.getActiveHold("chat", chatRef);
      const participants = await this.eligibleParticipantRefs(chat, eligibility, ledger);
      lines.push(
        `${chatRef} | ${chat.chatType} | ${JSON.stringify(chat.name)} | mode=${row?.mode ?? "addressed"} | eligible=${eligibility.eligible ? "yes" : `no(${eligibility.reason})`} | pending=${ledger.countPendingByChat(chatRef)}${activeHold ? ` | hold=${activeHold.kind}:${activeHold.reason}` : ""}${participants.length ? ` | participants=${participants.join(",")}` : ""}`,
      );
      shown++;
    }
    return lines.length ? lines.join("\n") : "No chats found.";
  }

  private async cmdMode(args: string[]): Promise<string> {
    this.requireInitializedForCommand();
    const [chatRef, modeArg] = args;
    if (!chatRef || !modeArg || args.length !== 2) {
      throw new DcError("invalid_input", "usage: /dc mode <chat-ref> observe|addressed|participate");
    }
    if (modeArg !== "observe" && modeArg !== "addressed" && modeArg !== "participate") {
      throw new DcError("invalid_input", "mode must be observe, addressed or participate");
    }
    const ledger = this.toolkit!;
    const chatId = parseChatRef(this.salt, chatRef);
    if (chatId === null) throw new DcError("invalid_ref", "unknown chat ref");
    const chat = await this.getChatInfo(chatId, true);
    await this.ensureChatRow(chat, ledger);
    ledger.setChatMode(chatRef, modeArg);
    if (modeArg === "observe") {
      ledger.cancelQueuedForChat(chatRef, "history_only", "mode_observe");
    }
    return `Chat ${chatRef} mode set to ${modeArg}.`;
  }

  private async cmdPause(): Promise<string> {
    this.requireInitializedForCommand();
    const ledger = this.toolkit!;
    const moved = ledger.holdQueuedForPause(this.now());
    this.notify("pi-deltachat paused: no future automatic wakes; running turns are not killed. Local abort is separate (Pi Esc/Ctrl+C).", "info");
    return `Paused profile ${this.profileName}; ${moved} queued item(s) preserved as held. Running turns are not aborted.`;
  }

  private async cmdResume(): Promise<string> {
    this.requireInitializedForCommand();
    const ledger = this.toolkit!;
    const res = ledger.resumeAndMarkStale(this.now());
    this.scheduleTick(200);
    return `Resumed profile ${this.profileName}; released ${res.releasedHolds} loop hold(s); ${res.staleRows} stale item(s) left for review (/dc pending).`;
  }

  private async cmdStatus(): Promise<string> {
    if (this.state === "uninitialized") return `Profile ${this.profileName}: uninitialized. Run /dc init locally.`;
    if (this.blocked) {
      return `Profile ${this.profileName}: BLOCKED (${this.blocked.code}): ${this.blocked.message}${this.ledgerError ? `; ${this.ledgerError}` : ""}`;
    }
    const ledger = this.toolkit;
    if (!ledger) return `Profile ${this.profileName}: ${this.state}`;
    const holds = ledger.listActiveHolds();
    const counts = ledger.countPendingByState();
    const unresolved = ledger.getUnresolvedCount();
    const openReq = ledger.getOpenRequestCount();
    const expiredReq = ledger.getExpiredRequestCount();
    const uncertainBatches = ledger.listUncertainBatches(5);
    const uncertainOut = ledger.listUncertainOutgoing(5);
    const unanswered = ledger.listUnansweredBatches(5);
    const connectivity = this.adapter ? await this.adapter.getConnectivity().catch(() => 0) : 0;
    const connLabel =
      connectivity === 4000
        ? "connected"
        : connectivity === 3000
          ? "working"
          : connectivity === 2000
            ? "connecting"
            : "not_connected";
    const lines = [
      `profile: ${this.profileName} (${this.state})`,
      `identity: ${this.binding?.address ?? "?"} fp=${this.binding?.fingerprint ? formatFingerprint(this.binding.fingerprint) : "?"}`,
      `workspace: ${this.binding?.workspace ?? "?"}`,
      `core: ${this.adapter?.coreVersion ?? "not running"} | connectivity=${connLabel} | lock=${this.lock.held ? "held" : "released"}`,
      `paused: ${ledger.paused ? "yes" : "no"} | baseline: ${ledger.baselineDone ? "done" : "missing"} | ledger: ${this.ledgerError ?? "ok"}`,
      `queue: queued=${counts.queued ?? 0} held=${counts.held ?? 0} dispatching=${counts.dispatching ?? 0} injected=${counts.injected ?? 0} uncertain=${counts.uncertain ?? 0} history_only=${counts.history_only ?? 0}`,
      `requests: open=${openReq} expired=${expiredReq} | unresolved=${unresolved} | unanswered_batches=${unanswered.length}`,
      `errors: ${this.lastCoreEventError ? truncateText(this.lastCoreEventError, 200) : "none"}`,
    ];
    if (holds.length) {
      lines.push("holds:");
      for (const h of holds.slice(0, 20)) {
        lines.push(`- ${h.scope}${h.chatRef ? `:${h.chatRef}` : ""} ${h.kind} ${h.reason} (since ${formatTime(h.createdAt)})`);
      }
      if (holds.length > 20) lines.push(`- … ${holds.length - 20} more`);
    }
    if (uncertainOut.length) {
      lines.push(`unresolved sends: ${uncertainOut.map((o) => `${o.opId}(${o.state}${o.requestId ? `,req=${o.requestId}` : ""})`).join(", ")}`);
    }
    if (uncertainBatches.length) {
      lines.push(`uncertain batches: ${uncertainBatches.map((b) => b.batchId).join(", ")}`);
    }
    if (ledger.paused) {
      lines.push("note: pause stops future automatic wakes; abort a running turn locally with Pi Esc/Ctrl+C.");
    }
    return truncateText(lines.join("\n"), 3500);
  }

  private async cmdPending(): Promise<string> {
    this.requireInitializedForCommand();
    const ledger = this.toolkit!;
    const rows = ledger.listPendingRows(40);
    const props = ledger.listPendingProposals(20);
    const uncertainBatches = ledger.listUncertainBatches(20);
    const uncertainOut = ledger.listUncertainOutgoing(20);
    const lines: string[] = [];
    for (const r of rows) {
      lines.push(
        `in:${r.coreMsgId} | chat=${r.chatRef} | sender=${r.senderAlias ?? r.senderRef ?? "?"} | state=${r.state} | reason=${r.reason ?? "-"} | age=${Math.max(0, Math.round((this.now() - r.observedAt) / 1000))}s${r.batchId ? ` | batch=${r.batchId}` : ""}`,
      );
    }
    for (const b of uncertainBatches) {
      lines.push(`b:${b.batchId} | chat=${b.chatRef} | state=${b.state} | error=${b.error ?? "-"}`);
    }
    for (const o of uncertainOut) {
      lines.push(
        `op:${o.opId} | chat=${o.chatRef} | state=${o.state} | requestId=${o.requestId ?? "-"} | digest=${o.inputDigest.slice(0, 12)} | error=${o.error ?? "-"}`,
      );
    }
    for (const p of props) {
      lines.push(
        `prop:${p.proposalId} | kind=${p.kind} | name=${p.name ?? "-"} | chat=${p.chatRef ?? "-"} | contacts=${p.contactRefs.join(",")} | state=${p.state}`,
      );
    }
    if (lines.length === 0) return "No pending or uncertain items.";
    return `Use /dc resolve <id> retry|dismiss. IDs are profile-local.\n${lines.join("\n")}`;
  }

  private async cmdResolve(args: string[]): Promise<string> {
    this.requireInitializedForCommand();
    const [id, action] = args;
    if (!id || !action || args.length !== 2 || (action !== "retry" && action !== "dismiss")) {
      throw new DcError("invalid_input", "usage: /dc resolve <id> retry|dismiss");
    }
    const ledger = this.toolkit!;
    const now = this.now();

    if (id.startsWith("prop:")) {
      const propId = id.slice(5);
      const prop = ledger.getProposal(propId);
      if (!prop) throw new DcError("not_found", "proposal not found");
      if (prop.state !== "pending") throw new DcError("conflict", `proposal is already ${prop.state}`);
      const evidence = `Group proposal ${propId}: ${prop.kind} name=${prop.name ?? "-"} chat=${prop.chatRef ?? "-"} contacts=${prop.contactRefs.join(",")}`;
      if (action === "dismiss") {
        ledger.setProposalState(propId, "dismissed", { operator: "dismissed" }, now);
        return `${evidence}\nDismissed without changing group membership.`;
      }
      const confirmed = await this.host.confirm(
        "Approve group change",
        `${evidence}\n\nOrdinary Delta Chat groups give equal membership rights; messages reach new members. Approving executes this membership change now.`,
      );
      if (!confirmed) throw new DcError("forbidden", "membership change was not approved");
      const res = await this.executeProposal(propId);
      return `${evidence}\n${res.content[0]?.text ?? ""}`;
    }

    if (id.startsWith("op:")) {
      const opId = id.slice(3);
      const row = ledger.getOutgoing(opId);
      if (!row) throw new DcError("not_found", "outgoing operation not found");
      const evidence = `Outgoing ${row.opId}: chat=${row.chatRef} state=${row.state} requestId=${row.requestId ?? "-"} coreMsgId=${row.coreMsgId ?? "-"} digest=${row.inputDigest.slice(0, 16)} error=${row.error ?? "-"}`;
      if (action === "dismiss") {
        ledger.dismissOutgoing(opId, now);
        const cachedDismiss = this.outboundInputCache.get(opId);
        if (cachedDismiss?.filePath) cleanupTempFile(cachedDismiss.filePath);
        this.outboundInputCache.delete(opId);
        return `${evidence}\nDismissed; no further action will be taken.`;
      }
      if (!["uncertain", "failed", "intent"].includes(row.state)) {
        return `${evidence}\nNothing to retry: state is ${row.state}.`;
      }
      const confirmed = await this.host.confirm(
        "Retry outgoing operation",
        `${evidence}\n\nWARNING: retrying may send a second copy if Core already accepted the original. Pi cannot guarantee exactly-once delivery. Continue?`,
      );
      if (!confirmed) throw new DcError("forbidden", "retry was not confirmed");
      const cached = this.outboundInputCache.get(opId);
      if (!cached) {
        if (!row.requestId) {
          return `${evidence}\nCannot safely authorize a retry: the original body is not retained in the ledger and this operation has no requestId to bind an identical re-issue. Dismiss it or re-issue a fresh dc_send after checking the chat.`;
        }
        ledger.authorizeOutgoingRetry(opId, now);
        return `${evidence}\nRetry authorized, but the original body is not retained in the ledger. Re-issue dc_send with the same requestId (${row.requestId}) and identical input to send once; the next call will be allowed one retry.`;
      }
      const adapter = this.requireAdapter();
      const res = await adapter.sendMessage({
        chatId: cached.chatId,
        text: cached.text,
        filePath: cached.filePath,
        fileName: cached.fileName,
        quotedMessageId: cached.quotedMessageId,
      });
      if (res.ok) {
        let coreState: number | null = null;
        try {
          coreState = (await adapter.getMessage(res.msgId)).state;
        } catch {
          coreState = null;
        }
        const msgRef = messageRefFromCoreMessageId(this.salt, res.msgId);
        ledger.transaction(() => {
          ledger.setOutgoingAccepted(opId, res.msgId, msgRef, coreState, now);
          if (row.requestId && !ledger.getRequest(row.requestId)) {
            ledger.insertRequest({
              requestId: row.requestId,
              opId,
              chatRef: row.chatRef,
              coreChatId: row.coreChatId,
              requestMsgId: res.msgId,
              requestMsgRef: msgRef,
              createdAt: now,
              expiresAt: now + this.budget.requestTtlMs,
            });
          }
        });
        if (cached.filePath) cleanupTempFile(cached.filePath);
        this.outboundInputCache.delete(opId);
        return `${evidence}\nRetried; Core accepted as message ${msgRef} (state accepted).`;
      }
      if (res.ambiguous) {
        ledger.setOutgoingUncertain(opId, res.error, now);
        return `${evidence}\nRetry is again ambiguous: ${res.error}. Inspect locally.`;
      }
      ledger.setOutgoingFailed(opId, res.error, null, now);
      this.outboundInputCache.delete(opId);
      if (cached.filePath) cleanupTempFile(cached.filePath);
      return `${evidence}\nRetry rejected by Core: ${res.error}`;
    }

    if (id.startsWith("b:")) {
      const batchId = id.slice(2);
      const batch = ledger.getBatch(batchId);
      if (!batch) throw new DcError("not_found", "batch not found");
      const rows = ledger.listRowsByBatch(batchId);
      const evidence = `Batch ${batchId}: chat=${batch.chatRef} state=${batch.state} messages=${batch.messageCount} error=${batch.error ?? "-"}\nrows: ${rows.map((r) => `${r.coreMsgId}:${r.state}/${r.reason ?? "-"}`).join(", ")}`;
      if (action === "dismiss") {
        ledger.dismissBatch(batchId, now);
        return `${evidence}\nDismissed without replaying.`;
      }
      if (batch.state === "turn_complete" || batch.state === "dismissed") {
        return `${evidence}\nNothing to retry: batch state is ${batch.state}.`;
      }
      const confirmed = await this.host.confirm(
        "Retry batch dispatch",
        `${evidence}\n\nWARNING: if the earlier handoff partially executed, retrying may run shell actions a second time. Pi cannot undo side effects. Continue?`,
      );
      if (!confirmed) throw new DcError("forbidden", "retry was not confirmed");
      const n = ledger.requeueBatch(batchId);
      if (n === 0) {
        return `${evidence}\nNo rows could be requeued from their current states; batch left unchanged for review.`;
      }
      this.outstandingBatchId = null;
      this.scheduleTick(150);
      return `${evidence}\nRequeued ${n} message(s) for a fresh dispatch.`;
    }

    if (id.startsWith("in:")) {
      const msgId = Number(id.slice(3));
      if (!Number.isInteger(msgId)) throw new DcError("invalid_input", "invalid incoming id");
      const row = ledger.getIncoming(msgId);
      if (!row) throw new DcError("not_found", "incoming item not found");
      const evidence = `Incoming ${msgId}: chat=${row.chatRef} sender=${row.senderAlias ?? row.senderRef ?? "?"} state=${row.state} reason=${row.reason ?? "-"} age=${Math.max(0, Math.round((now - row.observedAt) / 1000))}s batch=${row.batchId ?? "-"}`;
      if (action === "dismiss") {
        const changed = ledger.dismissIncoming(msgId, "operator_dismissed");
        return `${evidence}\n${changed ? "Dismissed." : "Could not dismiss in this state."}`;
      }
      if (row.batchId && (row.state === "dispatching" || row.state === "uncertain")) {
        const batch = ledger.getBatch(row.batchId);
        const confirmed = await this.host.confirm(
          "Retry uncertain batch",
          `${evidence}\nBatch ${row.batchId} state=${batch?.state}.\n\nWARNING: retrying a possibly executed handoff can run shell actions twice. Continue?`,
        );
        if (!confirmed) throw new DcError("forbidden", "retry was not confirmed");
        const n = ledger.requeueBatch(row.batchId);
        if (n === 0) return `${evidence}\nNo rows could be requeued from their current states; item left unchanged.`;
        this.outstandingBatchId = null;
        this.scheduleTick(150);
        return `${evidence}\nRequeued ${n} message(s).`;
      }
      if (ledger.paused) {
        throw new DcError("messaging_blocked", "profile is paused; run /dc resume before retrying items");
      }
      const confirmed = await this.host.confirm(
        "Retry incoming item",
        `${evidence}\n\nWARNING: retrying may cause the agent to execute work again. Continue?`,
      );
      if (!confirmed) throw new DcError("forbidden", "retry was not confirmed");
      const changed = ledger.requeueIncoming(msgId, "operator_retry");
      if (!changed) throw new DcError("conflict", `item cannot be retried from state ${row.state}`);
      // Clear a chat loop hold for explicit retry.
      ledger.releaseHolds({ scope: "chat", chatRef: row.chatRef, kinds: ["loop"], now });
      this.scheduleTick(150);
      return `${evidence}\nRequeued for dispatch (eligibility, pause and edits are rechecked before injection).`;
    }

    throw new DcError("invalid_input", "unknown pending id prefix; use in:, b:, op: or prop: ids shown by /dc pending");
  }
}

function chatRowForRuntime(ledger: Ledger, salt: string, chatRef: string): RawChat | null {
  const id = parseChatRef(salt, chatRef);
  if (id === null) return null;
  const row = ledger.getChatByRef(chatRef);
  if (!row || row.coreChatId !== id) return null;
  // Build a minimal RawChat from ledger row; callers refresh via getChatInfo
  // where live fields matter.
  return {
    id: row.coreChatId,
    name: row.name,
    chatType: row.chatType,
    contactIds: [],
    isMuted: false,
    archived: false,
    isSelfTalk: false,
    isContactRequest: false,
    canSend: true,
    isUnpromoted: false,
    selfInGroup: true,
    isDeviceChat: false,
  };
}
