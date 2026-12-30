/**
 * Sole Core adapter. Only this module imports @deltachat/*.
 *
 * One named agent owns one Core child process over private stdio. The adapter
 * exposes normalized data and normalized events; policy, ledger and Pi code
 * never see Core types.
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { StdioDeltaChat, C, type T } from "@deltachat/jsonrpc-client";
import { getRPCServerPath } from "@deltachat/stdio-rpc-server";
import { DcError } from "../errors.ts";
import {
  contactRefFromFingerprint,
  isValidFingerprint,
  messageRefFromCoreMessageId,
  normalizeFingerprint,
} from "../refs.ts";
import type { ChatKind, SenderBinding } from "../types.ts";

export const PINNED_CORE_VERSION = "v2.73.0";

export type AdapterEvent =
  | { type: "incoming"; chatId: number; msgId: number }
  | { type: "msgs_changed"; chatId: number; msgId: number }
  | { type: "msg_delivered"; chatId: number; msgId: number }
  | { type: "msg_failed"; chatId: number; msgId: number }
  | { type: "msg_deleted"; chatId: number; msgId: number }
  | { type: "chat_modified"; chatId: number }
  | { type: "chat_deleted"; chatId: number }
  | { type: "contacts_changed"; contactId: number | null }
  | { type: "connectivity"; connectivity: number | null }
  | { type: "configure_progress"; progress: number; comment: string | null }
  | { type: "child_failed"; error: string; code: number | null; signal: string | null }
  | { type: "warning"; message: string }
  | { type: "error"; message: string }
  | { type: "event_overflow"; skipped: number };

export interface CoreStartOptions {
  coreDir: string;
  pidFile?: string;
  binary?: string;
  allowOtherCoreVersion?: boolean;
  expectedCoreVersion?: string;
}

export interface ContactBindingRaw {
  contactId: number;
  address: string;
  authName: string;
  displayName: string;
  name: string;
  isBlocked: boolean;
  isBot: boolean;
  fingerprint: string | null;
  keyPresent: boolean;
  status: "keyed" | "no_key" | "error";
  error: string | null;
}

export interface RawChat {
  id: number;
  name: string;
  chatType: ChatKind;
  contactIds: number[];
  isMuted: boolean;
  archived: boolean;
  isSelfTalk: boolean;
  isContactRequest: boolean;
  canSend: boolean;
  isUnpromoted: boolean;
  selfInGroup: boolean;
  isDeviceChat: boolean;
}

export interface RawMessage {
  id: number;
  chatId: number;
  fromId: number;
  timestampMs: number;
  receivedTimestampMs: number;
  text: string;
  isEdited: boolean;
  isInfo: boolean;
  isForwarded: boolean;
  isBot: boolean;
  subject: string;
  parentId: number | null;
  quoteMessageId: number | null;
  quoteChatId: number | null;
  state: number;
  error: string | null;
  downloadState: T.DownloadState;
  file: string | null;
  fileMime: string | null;
  fileName: string | null;
  fileBytes: number;
  viewType: string;
  originalMsgId: number | null;
  vcardContact: T.VcardContact | null;
}

export interface QrInfo {
  kind: string;
  contactId: number | null;
  fingerprint: string | null;
  groupName: string | null;
  isV3: boolean;
}

export interface CoreRecordLike {
  [key: string]: unknown;
}

class TimeoutError extends Error {}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isTransportRpcError(err: unknown): boolean {
  if (!(err instanceof Error)) return true;
  const msg = err.message.toLowerCase();
  if (
    msg.includes("timed out") ||
    msg.includes("not connected") ||
    msg.includes("server quit") ||
    msg.includes("epipe") ||
    msg.includes("closed") ||
    msg.includes("transport")
  ) {
    return true;
  }
  const anyErr = err as unknown as { code?: unknown; rpcError?: unknown; response?: unknown };
  // yerpc rejects JSON-RPC error responses with an Error carrying the RPC
  // error message/code. A transport-level rejection usually has no RPC payload.
  if (anyErr.rpcError !== undefined || anyErr.response !== undefined) return false;
  if (typeof anyErr.code === "number") return false;
  return false;
}

/** Parse a QR code's first fragment component (the key fingerprint). */
export function parseQrFingerprint(qr: string): string | null {
  const hash = qr.indexOf("#");
  if (hash < 0) return null;
  const frag = qr.slice(hash + 1).split("&")[0] ?? "";
  const fp = normalizeFingerprint(decodeURIComponent(frag));
  return isValidFingerprint(fp) ? fp : null;
}

export function parseQrAddress(qr: string): string | null {
  const m = /[?&#]a=([^&]+)/.exec(qr);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
}

interface KeyPacketInfo {
  tag: number;
  bodyOffset: number;
  bodyLength: number;
  version: number | null;
}

function parseFirstPacket(data: Buffer): KeyPacketInfo | null {
  if (data.length < 3) return null;
  const b0 = data[0]!;
  if ((b0 & 0x80) === 0) return null;
  let tag: number;
  let bodyOffset = 1;
  let bodyLength = 0;
  if ((b0 & 0x40) !== 0) {
    tag = b0 & 0x3f;
    const b1 = data[1];
    if (b1 === undefined) return null;
    if (b1 < 192) {
      bodyLength = b1;
      bodyOffset = 2;
    } else if (b1 < 224) {
      if (data.length < 3) return null;
      bodyLength = ((b1 - 192) << 8) + data[2]! + 192;
      bodyOffset = 3;
    } else if (b1 === 255) {
      if (data.length < 6) return null;
      bodyLength = data.readUInt32BE(2);
      bodyOffset = 6;
    } else {
      // partial body length: unsupported for a key packet identifier
      return null;
    }
  } else {
    tag = (b0 >> 2) & 0x0f;
    const lenType = b0 & 0x03;
    if (lenType === 0) {
      bodyLength = data[1]!;
      bodyOffset = 2;
    } else if (lenType === 1) {
      if (data.length < 4) return null;
      bodyLength = data.readUInt16BE(1);
      bodyOffset = 3;
    } else if (lenType === 2) {
      if (data.length < 6) return null;
      bodyLength = data.readUInt32BE(1);
      bodyOffset = 5;
    } else {
      return null;
    }
  }
  if (bodyOffset + bodyLength > data.length) return null;
  const version = data[bodyOffset] ?? null;
  return { tag, bodyOffset, bodyLength, version };
}

/**
 * Extract the OpenPGP public key fingerprint from a vCard KEY property.
 * This is the standard RFC 4880/9580 key identifier (SHA-1 for v4, SHA-256 for
 * v5) — not a custom cryptographic construction.
 */
export function fingerprintFromVcard(vcard: string): { fingerprint: string; version: number } | null {
  const m = /^KEY[;:][^\r\n]*?base64\\*,([A-Za-z0-9+/=\r\n ]+)/m.exec(vcard.replace(/\r?\n[ \t]/g, ""));
  if (!m) return null;
  const b64 = m[1]!.replace(/\s+/g, "");
  let data: Buffer;
  try {
    data = Buffer.from(b64, "base64");
  } catch {
    return null;
  }
  const p = parseFirstPacket(data);
  if (!p || p.tag !== 6) return null;
  const body = data.subarray(p.bodyOffset, p.bodyOffset + p.bodyLength);
  if (p.version === 4) {
    const prefix = Buffer.alloc(3);
    prefix[0] = 0x99;
    prefix.writeUInt16BE(p.bodyLength, 1);
    return {
      fingerprint: createHash("sha1").update(Buffer.concat([prefix, body])).digest("hex").toUpperCase(),
      version: 4,
    };
  }
  if (p.version === 5) {
    const prefix = Buffer.alloc(5);
    prefix[0] = 0x9a;
    prefix.writeUInt32BE(p.bodyLength, 1);
    return {
      fingerprint: createHash("sha256").update(Buffer.concat([prefix, body])).digest("hex").toUpperCase(),
      version: 5,
    };
  }
  return null;
}

function sanitizeDisplayName(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

export class CoreAdapter {
  private opts: CoreStartOptions;
  private child: ChildProcess | null = null;
  private dc: StdioDeltaChat | null = null;
  private accountId: number | null = null;
  private listeners = new Set<(event: AdapterEvent) => void>();
  private stopping = false;
  private started = false;
  private version: string | null = null;
  private stderrTail = "";
  private contactCache = new Map<number, { binding: ContactBindingRaw; expiresAt: number }>();
  private systemInfo: Record<string, string> = {};
  private spawnCount = 0;

  constructor(opts: CoreStartOptions) {
    this.opts = opts;
  }

  get activeAccountId(): number | null {
    return this.accountId;
  }

  get coreVersion(): string | null {
    return this.version;
  }

  get pathToServerBinary(): string | null {
    return this.opts.binary ?? null;
  }

  get recentStderr(): string {
    return this.stderrTail;
  }

  onEvent(listener: (event: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: AdapterEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // listeners must not break the Core loop
      }
    }
  }

  private resolveBinary(): string {
    if (this.opts.binary) return this.opts.binary;
    if (process.env.PI_DC_CORE_BINARY) return process.env.PI_DC_CORE_BINARY;
    try {
      return getRPCServerPath();
    } catch (err) {
      throw new DcError("core_unavailable", `cannot locate Core RPC server: ${(err as Error).message}`);
    }
  }

  private cleanupOrphan(): void {
    const pidFile = this.opts.pidFile;
    if (!pidFile) return;
    try {
      const raw = fs.readFileSync(pidFile, "utf8");
      const parsed = JSON.parse(raw) as { pid?: number; coreDir?: string };
      const pid = parsed.pid;
      if (typeof pid === "number" && pid > 1 && pid !== process.pid) {
        let matches = false;
        try {
          const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
          const environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
          const accountEnv = `DC_ACCOUNTS_PATH=${this.opts.coreDir}`;
          matches = cmdline.includes("deltachat-rpc-server") && environ.split("\0").includes(accountEnv);
        } catch {
          matches = false;
        }
        if (matches) {
          try {
            process.kill(pid, "SIGTERM");
          } catch {
            // already gone
          }
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            try {
              process.kill(pid, 0);
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
            } catch {
              break;
            }
          }
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // gone
          }
        }
      }
    } catch {
      // no pid file / stale
    }
    try {
      fs.unlinkSync(pidFile);
    } catch {
      // ignore
    }
  }

  private safeEnv(): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {};
    for (const key of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
      if (process.env[key] !== undefined) out[key] = process.env[key];
    }
    out.DC_ACCOUNTS_PATH = this.opts.coreDir;
    out.RUST_LOG = process.env.PI_DC_CORE_LOG ?? "error";
    return out;
  }

  async start(): Promise<{ version: string; systemInfo: Record<string, string> }> {
    if (this.started) {
      return { version: this.version ?? "", systemInfo: this.systemInfo };
    }
    this.stopping = false;
    fs.mkdirSync(this.opts.coreDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.opts.coreDir, 0o700);
    } catch {
      // best effort
    }
    const binary = this.resolveBinary();
    if (!fs.existsSync(binary)) {
      throw new DcError("core_unavailable", `Core binary not found: ${binary}`);
    }
    this.cleanupOrphan();
    this.stderrTail = "";

    // Run under umask 077 so every Core-created database/WAL/blob file is
    // owner-only, without changing Pi's process-wide umask. On Linux sh execs
    // the binary in the same PID, so orphan checks still match.
    const useShell = process.platform !== "win32" && fs.existsSync("/bin/sh");
    const child = useShell
      ? spawn("/bin/sh", ["-c", 'umask 077; exec "$1"', "sh", binary], {
          env: this.safeEnv(),
          stdio: ["pipe", "pipe", "pipe"],
        })
      : spawn(binary, [], {
          env: this.safeEnv(),
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
    this.child = child;
    this.spawnCount++;

    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4096);
    });
    child.on("error", (err) => {
      if (!this.stopping) {
        this.emit({ type: "child_failed", error: `Core spawn error: ${err.message}`, code: null, signal: null });
      }
    });
    child.on("exit", (code, signal) => {
      if (this.child === child) this.child = null;
      if (!this.stopping) {
        this.emit({
          type: "child_failed",
          error: `Core exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
          code,
          signal,
        });
      }
    });

    // Start the JSON-RPC event loop before any I/O or commands.
    const dc = new StdioDeltaChat(child.stdin, child.stdout, true);
    this.dc = dc;
    // Prevent an unhandled rejection when the child dies mid-poll.
    const eventTask = (dc as unknown as { eventTask?: Promise<void> }).eventTask;
    if (eventTask && typeof eventTask.catch === "function") {
      eventTask.catch((err: unknown) => {
        if (!this.stopping) {
          this.emit({ type: "child_failed", error: `Core event loop stopped: ${(err as Error).message}`, code: null, signal: null });
        }
      });
    }
    dc.on("ALL" as never, ((accId: number, event: T.EventType) => {
      if (event.kind === "EventChannelOverflow") {
        this.emit({ type: "event_overflow", skipped: event.n });
        return;
      }
      if (this.accountId !== null && accId !== this.accountId) return;
      this.handleCoreEvent(event);
    }) as never);

    this.started = true;
    try {
      const info = await withTimeout(dc.rpc.getSystemInfo(), 15000, "getSystemInfo");
      this.systemInfo = info;
      this.version = info.deltachat_core_version ?? null;
      const expected = this.opts.expectedCoreVersion ?? PINNED_CORE_VERSION;
      if (this.version !== expected && !this.opts.allowOtherCoreVersion && process.env.PI_DC_ALLOW_OTHER_CORE_VERSION !== "1") {
        await this.hardStopChild();
        throw new DcError(
          "core_version_unsupported",
          `Core version ${this.version ?? "unknown"} does not match pinned ${expected}; set PI_DC_ALLOW_OTHER_CORE_VERSION=1 to permit an explicitly configured compatible Core`,
        );
      }
      if (this.opts.pidFile) {
        fs.mkdirSync(path.dirname(this.opts.pidFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(
          this.opts.pidFile,
          JSON.stringify({ pid: child.pid, coreDir: this.opts.coreDir, binary, startedAt: Date.now() }),
          { mode: 0o600 },
        );
      }
    } catch (err) {
      this.started = false;
      await this.hardStopChild();
      if (err instanceof DcError) throw err;
      throw new DcError("core_unavailable", `Core failed to start: ${(err as Error).message}`);
    }
    return { version: this.version ?? "", systemInfo: this.systemInfo };
  }

  private handleCoreEvent(event: T.EventType): void {
    switch (event.kind) {
      case "IncomingMsg":
        this.emit({ type: "incoming", chatId: event.chatId, msgId: event.msgId });
        break;
      case "MsgsChanged":
        this.emit({ type: "msgs_changed", chatId: event.chatId, msgId: event.msgId });
        break;
      case "MsgDelivered":
        this.emit({ type: "msg_delivered", chatId: event.chatId, msgId: event.msgId });
        break;
      case "MsgFailed":
        this.emit({ type: "msg_failed", chatId: event.chatId, msgId: event.msgId });
        break;
      case "MsgDeleted":
        this.emit({ type: "msg_deleted", chatId: event.chatId, msgId: event.msgId });
        break;
      case "ChatModified":
        this.emit({ type: "chat_modified", chatId: event.chatId });
        break;
      case "ChatDeleted":
        this.emit({ type: "chat_deleted", chatId: event.chat_id });
        break;
      case "ContactsChanged":
        this.contactCache.clear();
        this.emit({ type: "contacts_changed", contactId: event.contactId ?? null });
        break;
      case "ConnectivityChanged":
        this.emit({ type: "connectivity", connectivity: null });
        break;
      case "ConfigureProgress":
        this.emit({ type: "configure_progress", progress: event.progress, comment: event.comment ?? null });
        break;
      case "Warning":
        this.emit({ type: "warning", message: event.msg });
        break;
      case "Error":
        this.emit({ type: "error", message: event.msg });
        break;
      default:
        // Informational/other events are not messaging triggers.
        break;
    }
  }

  private rpc(): NonNullable<CoreAdapter["dc"]>["rpc"] {
    if (!this.dc || !this.started) throw new DcError("core_unavailable", "Core is not running");
    return this.dc.rpc;
  }

  private needAccount(): number {
    if (this.accountId === null) throw new DcError("not_initialized", "Core account is not selected");
    return this.accountId;
  }

  async listAccountIds(): Promise<number[]> {
    return await withTimeout(this.rpc().getAllAccountIds(), 10000, "getAllAccountIds");
  }

  async listAccounts(): Promise<T.Account[]> {
    return await withTimeout(this.rpc().getAllAccounts(), 10000, "getAllAccounts");
  }

  async addAccount(): Promise<number> {
    const id = await withTimeout(this.rpc().addAccount(), 10000, "addAccount");
    this.accountId = id;
    return id;
  }

  selectAccountVerified(id: number): void {
    this.accountId = id;
  }

  async isConfigured(): Promise<boolean> {
    return await withTimeout(this.rpc().isConfigured(this.needAccount()), 10000, "isConfigured");
  }

  async getAccountInfo(): Promise<T.Account> {
    return await withTimeout(this.rpc().getAccountInfo(this.needAccount()), 10000, "getAccountInfo");
  }

  async getMigrationError(): Promise<string | null> {
    return await withTimeout(this.rpc().getMigrationError(this.needAccount()), 10000, "getMigrationError");
  }

  async setDisplayName(name: string): Promise<void> {
    // displayname is a Core config key; record it so contacts see the alias.
    await withTimeout(this.rpc().setConfig(this.needAccount(), "displayname", name), 10000, "setConfig displayname");
  }

  async getConfig(key: string): Promise<string | null> {
    return await withTimeout(this.rpc().getConfig(this.needAccount(), key), 10000, `getConfig ${key}`);
  }

  async setConfig(key: string, value: string | null): Promise<void> {
    await withTimeout(this.rpc().setConfig(this.needAccount(), key, value), 10000, `setConfig ${key}`);
  }

  /**
   * Provision the single account. Supports:
   *  - DCACCOUNT:/DCLOGIN: QR text
   *  - a chatmail relay URL/host (https://relay/new)
   *  - built-in automatic chatmail relay selection when relayInput is absent
   */
  async provision(input: {
    relayInput?: string | null;
    customAddr?: string | null;
    customPassword?: string | null;
  }): Promise<void> {
    const accountId = this.needAccount();
    const rpc = this.rpc();
    const addTransport = async (param: T.EnteredLoginParam) => {
      await withTimeout(rpc.addOrUpdateTransport(accountId, param), 120000, "addOrUpdateTransport");
    };
    if (input.customAddr && input.customPassword) {
      await addTransport({
        addr: input.customAddr,
        password: input.customPassword,
        imapServer: null,
        imapPort: null,
        imapFolder: null,
        imapSecurity: null,
        imapUser: null,
        smtpServer: null,
        smtpPort: null,
        smtpSecurity: null,
        smtpUser: null,
        smtpPassword: null,
        certificateChecks: null,
      });
    } else {
      let qr = input.relayInput?.trim() ?? "";
      if (!qr && process.env.PI_DC_RELAY_URL) qr = process.env.PI_DC_RELAY_URL.trim();
      if (!qr) qr = "https://nine.testrun.org/new";
      if (qr.startsWith("DCLOGIN:")) {
        // Private provisioning login QR supplied by the operator.
        await withTimeout(rpc.addTransportFromQr(accountId, qr), 120000, "addTransportFromQr");
      } else {
        let relayUrl: string;
        if (qr.startsWith("DCACCOUNT:")) {
          relayUrl = qr.slice("DCACCOUNT:".length).trim();
        } else {
          relayUrl = qr;
        }
        if (!/^https?:\/\//i.test(relayUrl)) relayUrl = `https://${relayUrl}`;
        const url = new URL(relayUrl);
        if (url.protocol !== "https:" && !(url.protocol === "http:" && process.env.PI_DC_ALLOW_INSECURE_HTTP === "1")) {
          throw new DcError(
            "invalid_input",
            "chatmail relay must be an https URL (set PI_DC_ALLOW_INSECURE_HTTP=1 only for explicit local development)",
          );
        }
        // Use the relay's documented /new account endpoint and configure
        // explicit working ports (993 SSL / 587 STARTTLS). This mirrors what
        // DCACCOUNT QR provisioning does in Core without depending on port 465.
        const accountUrl = url.pathname && url.pathname !== "/" ? url.toString() : `${url.origin}/new`;
        let credentials: { email?: unknown; password?: unknown };
        try {
          const response = await withTimeout(fetch(accountUrl, { method: "POST" }), 30000, "relay account creation");
          if (!response.ok) {
            throw new Error(`relay account creation returned HTTP ${response.status}`);
          }
          credentials = (await response.json()) as { email?: unknown; password?: unknown };
        } catch (err) {
          throw new DcError("core_unavailable", `chatmail relay provisioning failed: ${(err as Error).message}`);
        }
        if (typeof credentials.email !== "string" || typeof credentials.password !== "string") {
          throw new DcError("core_unavailable", "relay account creation response did not include email/password");
        }
        const smtpPort = Number(process.env.PI_DC_SMTP_PORT ?? "587");
        await addTransport({
          addr: credentials.email,
          password: credentials.password,
          imapServer: url.hostname,
          imapPort: 993,
          imapFolder: null,
          imapSecurity: "ssl",
          imapUser: null,
          smtpServer: url.hostname,
          smtpPort,
          smtpSecurity: smtpPort === 465 ? "ssl" : "starttls",
          smtpUser: null,
          smtpPassword: null,
          certificateChecks: "strict",
        });
      }
    }
    // Configure writes may still be settling; verify.
    const configured = await this.isConfigured();
    if (!configured) {
      throw new DcError("core_unavailable", "Core provisioning finished but the account is not configured");
    }
    // We control I/O start explicitly after the baseline boundary is recorded.
    try {
      await withTimeout(rpc.stopIo(accountId), 10000, "stopIo after provisioning");
    } catch {
      // account may not have I/O running
    }
  }

  async listTransports(): Promise<T.EnteredLoginParam[]> {
    return await withTimeout(this.rpc().listTransports(this.needAccount()), 10000, "listTransports");
  }

  async getOwnIdentity(profileName = ""): Promise<{ address: string | null; fingerprint: string | null; displayName: string | null }> {
    const accountId = this.needAccount();
    let address: string | null = null;
    try {
      const transports = await withTimeout(this.rpc().listTransports(accountId), 10000, "listTransports");
      address = transports[0]?.addr ?? null;
    } catch {
      address = null;
    }
    if (!address) {
      try {
        address = await this.getConfig("addr");
      } catch {
        address = null;
      }
    }
    let fingerprint: string | null = null;
    try {
      const qr = await withTimeout(this.rpc().getChatSecurejoinQrCode(accountId, null), 10000, "getChatSecurejoinQrCode");
      fingerprint = parseQrFingerprint(qr);
      if (!address) address = parseQrAddress(qr);
    } catch {
      fingerprint = null;
    }
    if (!fingerprint) {
      try {
        const vcard = await withTimeout(this.rpc().makeVcard(accountId, [1]), 10000, "makeVcard self");
        fingerprint = fingerprintFromVcard(vcard)?.fingerprint ?? null;
      } catch {
        fingerprint = null;
      }
    }
    let displayName: string | null = null;
    try {
      const info = await this.getAccountInfo();
      displayName = info.kind === "Configured" ? (info.displayName ?? null) : null;
    } catch {
      displayName = null;
    }
    if (!displayName && profileName) displayName = profileName;
    return { address, fingerprint, displayName };
  }

  async getOwnQr(): Promise<{ url: string; fingerprint: string | null }> {
    const qr = await withTimeout(this.rpc().getChatSecurejoinQrCode(this.needAccount(), null), 10000, "getChatSecurejoinQrCode");
    return { url: qr, fingerprint: parseQrFingerprint(qr) };
  }

  async checkQr(qr: string): Promise<QrInfo> {
    const parsed = await withTimeout(this.rpc().checkQr(this.needAccount(), qr), 10000, "checkQr");
    const anyParsed = parsed as unknown as Record<string, unknown>;
    return {
      kind: String(anyParsed.kind ?? "unknown"),
      contactId: typeof anyParsed.contact_id === "number" ? anyParsed.contact_id : null,
      fingerprint: typeof anyParsed.fingerprint === "string" ? normalizeFingerprint(anyParsed.fingerprint) : null,
      groupName: typeof anyParsed.grpname === "string" ? anyParsed.grpname : typeof anyParsed.name === "string" ? anyParsed.name : null,
      isV3: Boolean(anyParsed.is_v3),
    };
  }

  async secureJoin(qr: string): Promise<number> {
    return await withTimeout(this.rpc().secureJoin(this.needAccount(), qr), 15000, "secureJoin");
  }

  /**
   * Poll until the contact with the expected key appears in the joined chat.
   * SecureJoin's handshake runs in Core's background; never trust by name.
   */
  async waitForSecureJoinContact(
    chatId: number,
    expectedFingerprint: string,
    timeoutMs = 45000,
  ): Promise<ContactBindingRaw> {
    const expected = normalizeFingerprint(expectedFingerprint);
    const deadline = Date.now() + timeoutMs;
    let lastReason = "handshake pending";
    while (Date.now() < deadline) {
      try {
        const members = await this.rpc().getChatContacts(this.needAccount(), chatId);
        for (const id of members) {
          if (id === C.DC_CONTACT_ID_SELF || id <= C.DC_CONTACT_ID_LAST_SPECIAL) continue;
          const binding = await this.resolveContact(id, true);
          if (binding.fingerprint === expected) return binding;
          lastReason = binding.error ?? binding.status;
        }
      } catch (err) {
        lastReason = (err as Error).message;
      }
      await new Promise((r) => setTimeout(r, 750));
    }
    throw new DcError("not_found", `SecureJoin did not verify expected key within ${timeoutMs}ms: ${lastReason}`);
  }

  async listContacts(): Promise<T.Contact[]> {
    const contacts = await withTimeout(this.rpc().getContacts(this.needAccount(), 0, null), 10000, "getContacts");
    return contacts.filter((c) => c.id > C.DC_CONTACT_ID_LAST_SPECIAL);
  }

  async getContact(contactId: number): Promise<T.Contact> {
    return await withTimeout(this.rpc().getContact(this.needAccount(), contactId), 10000, "getContact");
  }

  async getContactsByIds(ids: number[]): Promise<Record<string, T.Contact>> {
    if (ids.length === 0) return {};
    return await withTimeout(this.rpc().getContactsByIds(this.needAccount(), ids), 10000, "getContactsByIds");
  }

  async resolveContact(contactId: number, refresh = false): Promise<ContactBindingRaw> {
    if (contactId === C.DC_CONTACT_ID_SELF) {
      return {
        contactId,
        address: "",
        authName: "",
        displayName: "",
        name: "",
        isBlocked: false,
        isBot: false,
        fingerprint: null,
        keyPresent: false,
        status: "no_key",
        error: "self",
      };
    }
    if (!refresh) {
      const cached = this.contactCache.get(contactId);
      if (cached && cached.expiresAt > Date.now()) return cached.binding;
    }
    let binding: ContactBindingRaw;
    try {
      const contact = await this.getContact(contactId);
      let fingerprint: string | null = null;
      let error: string | null = null;
      let keyPresent = false;
      try {
        const vcard = await withTimeout(this.rpc().makeVcard(this.needAccount(), [contactId]), 10000, "makeVcard");
        const parsed = fingerprintFromVcard(vcard);
        if (parsed) {
          fingerprint = parsed.fingerprint;
          keyPresent = true;
        } else {
          error = "vcard_missing_key";
        }
      } catch (err) {
        error = `vcard_error:${(err as Error).message}`;
      }
      const status: ContactBindingRaw["status"] = fingerprint ? "keyed" : error ? "error" : "no_key";
      binding = {
        contactId,
        address: contact.address,
        authName: contact.authName ?? "",
        displayName: sanitizeDisplayName(contact.displayName),
        name: sanitizeDisplayName(contact.name),
        isBlocked: contact.isBlocked,
        isBot: contact.isBot,
        fingerprint,
        keyPresent,
        status,
        error,
      };
    } catch (err) {
      binding = {
        contactId,
        address: "",
        authName: "",
        displayName: "",
        name: "",
        isBlocked: false,
        isBot: false,
        fingerprint: null,
        keyPresent: false,
        status: "error",
        error: `contact_error:${(err as Error).message}`,
      };
    }
    this.contactCache.set(contactId, { binding, expiresAt: Date.now() + 30000 });
    return binding;
  }

  contactToSender(binding: ContactBindingRaw, isSelf: boolean): SenderBinding {
    if (isSelf) {
      return {
        ref: null,
        fingerprint: null,
        alias: null,
        role: "self",
        approved: true,
        isSelf: true,
        coreContactId: binding.contactId,
        address: binding.address || null,
        displayName: binding.displayName || null,
        authName: binding.authName || null,
      };
    }
    return {
      ref: binding.fingerprint ? contactRefFromFingerprint(binding.fingerprint) : null,
      fingerprint: binding.fingerprint,
      alias: null,
      role: null,
      approved: false,
      isSelf: false,
      coreContactId: binding.contactId,
      address: binding.address || null,
      displayName: binding.displayName || null,
      authName: binding.authName || null,
      unresolved: binding.fingerprint ? null : binding.status,
    };
  }

  async getChat(chatId: number): Promise<RawChat> {
    const c = await withTimeout(this.rpc().getFullChatById(this.needAccount(), chatId), 10000, "getFullChatById");
    return {
      id: c.id,
      name: c.name,
      chatType: c.chatType as ChatKind,
      contactIds: c.contactIds,
      isMuted: c.isMuted,
      archived: c.archived,
      isSelfTalk: c.isSelfTalk,
      isContactRequest: c.isContactRequest,
      canSend: c.canSend,
      isUnpromoted: c.isUnpromoted,
      selfInGroup: (c as unknown as { selfInGroup?: boolean }).selfInGroup !== false,
      isDeviceChat: (c as unknown as { isDeviceChat?: boolean }).isDeviceChat === true,
    };
  }

  /**
   * Enumerate all chats, including archived chats, without relying on read
   * badges or a single high-water mark. Normal + archived lists are unioned;
   * special IDs (trash/archive link) are excluded.
   */
  async listChats(): Promise<RawChat[]> {
    const accountId = this.needAccount();
    const ids = new Set<number>();
    const flagSets = [0, C.DC_GCL_ARCHIVED_ONLY];
    for (const flags of flagSets) {
      try {
        const entries = await withTimeout(
          this.rpc().getChatlistEntries(accountId, flags, null, null),
          15000,
          `getChatlistEntries(${flags})`,
        );
        for (const id of entries) if (id > C.DC_CHAT_ID_LAST_SPECIAL) ids.add(id);
      } catch (err) {
        // Archived list may be unavailable on some versions; failure to read
        // either list is fatal for reconciliation coverage.
        throw new DcError("core_unavailable", `chat list scan failed (flags=${flags}): ${(err as Error).message}`);
      }
    }
    const out: RawChat[] = [];
    for (const id of [...ids].sort((a, b) => a - b)) {
      try {
        out.push(await this.getChat(id));
      } catch {
        // chat deleted between listing and fetching
      }
    }
    return out;
  }

  async getMessageIds(chatId: number, infoOnly = false): Promise<number[]> {
    const ids = await withTimeout(
      this.rpc().getMessageIds(this.needAccount(), chatId, infoOnly, false),
      15000,
      "getMessageIds",
    );
    return ids.filter((id) => id > C.DC_MSG_ID_LAST_SPECIAL);
  }

  async getMessages(ids: number[]): Promise<Map<number, RawMessage | { __loadError: string }>> {
    const out = new Map<number, RawMessage | { __loadError: string }>();
    const batchSize = 50;
    for (let i = 0; i < ids.length; i += batchSize) {
      const chunk = ids.slice(i, i + batchSize);
      const loaded = await withTimeout(
        this.rpc().getMessages(this.needAccount(), chunk),
        20000,
        "getMessages",
      );
      for (const id of chunk) {
        const raw = loaded[id];
        if (!raw) {
          out.set(id, { __loadError: "missing" });
        } else if (raw.kind === "loadingError") {
          out.set(id, { __loadError: raw.error });
        } else {
          out.set(id, this.normalizeMessage(raw));
        }
      }
    }
    return out;
  }

  async getMessage(id: number): Promise<RawMessage> {
    const m = await withTimeout(this.rpc().getMessage(this.needAccount(), id), 10000, "getMessage");
    return this.normalizeMessage(m);
  }

  private normalizeMessage(m: T.Message): RawMessage {
    const quote = m.quote;
    return {
      id: m.id,
      chatId: m.chatId,
      fromId: m.fromId,
      timestampMs: (m.timestamp ?? 0) * 1000,
      receivedTimestampMs: (m.receivedTimestamp ?? 0) * 1000,
      text: m.text ?? "",
      isEdited: Boolean(m.isEdited),
      isInfo: Boolean(m.isInfo),
      isForwarded: Boolean(m.isForwarded),
      isBot: Boolean(m.isBot),
      subject: m.subject ?? "",
      parentId: m.parentId ?? null,
      quoteMessageId: quote && quote.kind === "WithMessage" ? quote.messageId : null,
      quoteChatId: quote && quote.kind === "WithMessage" ? quote.chatId : null,
      state: m.state ?? 0,
      error: m.error ?? null,
      downloadState: m.downloadState ?? "Unknown",
      file: m.file ?? null,
      fileMime: m.fileMime ?? null,
      fileName: m.fileName ?? null,
      fileBytes: m.fileBytes ?? 0,
      viewType: String(m.viewType ?? ""),
      originalMsgId: m.originalMsgId ?? null,
      vcardContact: m.vcardContact ?? null,
    };
  }

  async sendMessage(input: {
    chatId: number;
    text?: string | null;
    filePath?: string | null;
    fileName?: string | null;
    quotedMessageId?: number | null;
  }): Promise<{ ok: true; msgId: number } | { ok: false; error: string; ambiguous: boolean }> {
    const accountId = this.needAccount();
    const data: T.MessageData = {
      text: input.text ?? null,
      html: null,
      viewtype: null,
      file: input.filePath ?? null,
      filename: input.fileName ?? null,
      location: null,
      overrideSenderName: null,
      quotedMessageId: input.quotedMessageId ?? null,
      quotedText: null,
    };
    try {
      const msgId = await withTimeout(this.rpc().sendMsg(accountId, input.chatId, data), 30000, "sendMsg");
      return { ok: true, msgId };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { ok: false, error, ambiguous: err instanceof TimeoutError || isTransportRpcError(err) };
    }
  }

  async getMessageRef(coreMsgId: number, salt: string): Promise<string> {
    return messageRefFromCoreMessageId(salt, coreMsgId);
  }

  async markSeen(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    try {
      await withTimeout(this.rpc().markseenMsgs(this.needAccount(), ids), 10000, "markseenMsgs");
    } catch {
      // best-effort acknowledgement after ledger commit
    }
  }

  async downloadFullMessage(msgId: number): Promise<void> {
    try {
      await withTimeout(this.rpc().downloadFullMessage(this.needAccount(), msgId), 30000, "downloadFullMessage");
    } catch {
      // recheck on next scan
    }
  }

  async startIo(): Promise<void> {
    await withTimeout(this.rpc().startIo(this.needAccount()), 10000, "startIo");
  }

  async stopIo(): Promise<void> {
    await withTimeout(this.rpc().stopIo(this.needAccount()), 10000, "stopIo");
  }

  async getConnectivity(): Promise<number> {
    try {
      return await withTimeout(this.rpc().getConnectivity(this.needAccount()), 10000, "getConnectivity");
    } catch {
      return C.DC_CONNECTIVITY_NOT_CONNECTED;
    }
  }

  async isSendingFinished(): Promise<boolean> {
    try {
      return await withTimeout(this.rpc().isSendingFinished(), 10000, "isSendingFinished");
    } catch {
      return true;
    }
  }

  async getContactEncryptionInfo(contactId: number): Promise<string> {
    return await withTimeout(
      this.rpc().getContactEncryptionInfo(this.needAccount(), contactId),
      10000,
      "getContactEncryptionInfo",
    );
  }

  async getDatabaseDir(): Promise<string | null> {
    try {
      const info = await withTimeout(this.rpc().getInfo(this.needAccount()), 10000, "getInfo");
      return info.database_dir ?? null;
    } catch {
      return null;
    }
  }

  async getBlobDir(): Promise<string | null> {
    try {
      const info = await withTimeout(this.rpc().getInfo(this.needAccount()), 10000, "getInfo");
      return info.blobdir ?? null;
    } catch {
      return null;
    }
  }

  async createGroup(name: string): Promise<number> {
    return await withTimeout(this.rpc().createGroupChat(this.needAccount(), name, false), 10000, "createGroupChat");
  }

  async addContactToChat(chatId: number, contactId: number): Promise<{ ok: boolean; error?: string }> {
    try {
      await withTimeout(this.rpc().addContactToChat(this.needAccount(), chatId, contactId), 10000, "addContactToChat");
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async getContactIds(): Promise<number[]> {
    const contacts = await this.listContacts();
    return contacts.map((c) => c.id);
  }

  async getChatContacts(chatId: number): Promise<number[]> {
    return await withTimeout(this.rpc().getChatContacts(this.needAccount(), chatId), 10000, "getChatContacts");
  }

  private async hardStopChild(): Promise<void> {
    const child = this.child;
    this.dc = null;
    this.child = null;
    this.started = false;
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      child.once("exit", finish);
      setTimeout(finish, 2000);
    });
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1500);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    if (this.opts.pidFile) {
      try {
        fs.unlinkSync(this.opts.pidFile);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Shutdown order inside adapter: stop Core I/O, close RPC, reap child.
   * Listener unsubscribe and lock release live in the runtime owner.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    const dc = this.dc;
    if (dc && this.accountId !== null && this.started) {
      try {
        await withTimeout(dc.rpc.stopIo(this.accountId), 3000, "stopIo shutdown");
      } catch {
        // proceed
      }
    }
    await this.hardStopChild();
  }
}
