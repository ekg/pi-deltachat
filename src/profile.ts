/**
 * Profile ownership, state paths, owner-only filesystem checks, canonical
 * workspace binding and the OS-backed exclusive owner lock.
 */

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DcError } from "./errors.ts";
import { PROFILE_NAME_RE } from "./types.ts";
import { newOpaqueId } from "./refs.ts";

export interface ProfilePaths {
  agentDir: string;
  stateRoot: string;
  profileDir: string;
  bindingFile: string;
  ledgerFile: string;
  coreDir: string;
  incomingDir: string;
  exchangeDir: string; // within workspace
  pidFile: string;
}

export interface ProfileBinding {
  version: 1;
  name: string;
  generation: string;
  workspace: string;
  workspaceBoundAt: number;
  accountId: number;
  address: string | null;
  fingerprint: string | null;
  relay: string | null;
  createdAt: number;
  coreVersion: string;
  /** Local Core account directory basename (UUID) for replacement/restore detection. */
  coreAccountDir?: string;
}

export function resolveAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR
    ? path.resolve(process.env.PI_CODING_AGENT_DIR)
    : path.join(os.homedir(), ".pi", "agent");
}


/** Reduce a provisioning input to a non-secret relay label for binding/status. */
export function sanitizeRelayLabel(value: string | null | undefined): string {
  if (!value) return "https://nine.testrun.org/new";
  let s = value.trim();
  if (/^dclogin:/i.test(s)) return "dclogin";
  if (/^dcaccount:/i.test(s)) s = s.slice("DCACCOUNT:".length).trim();
  if (s === "custom") return "custom";
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      // Drop userinfo, query and fragment (possible tokens/credentials).
      return `${u.protocol}//${u.host}${u.pathname}`;
    } catch {
      return "relay";
    }
  }
  return s.replace(/[A-Za-z0-9._%+-]+:[^@/\s]+@/g, "").replace(/[?#].*$/, "");
}

export function validateProfileName(name: string): void {
  if (!PROFILE_NAME_RE.test(name)) {
    throw new DcError(
      "invalid_profile",
      "profile name must match ^[a-z][a-z0-9_-]{0,47}$",
      { profile: name },
    );
  }
}

export function profilePaths(profileName: string, workspace: string): ProfilePaths {
  validateProfileName(profileName);
  const agentDir = resolveAgentDir();
  const stateRoot = path.join(agentDir, "deltachat");
  const profileDir = path.join(stateRoot, profileName);
  return {
    agentDir,
    stateRoot,
    profileDir,
    bindingFile: path.join(profileDir, "profile.json"),
    ledgerFile: path.join(profileDir, "ledger.sqlite"),
    coreDir: path.join(profileDir, "core"),
    incomingDir: path.join(profileDir, "incoming"),
    exchangeDir: path.join(workspace, "dc-exchange"),
    pidFile: path.join(profileDir, "core.pid"),
  };
}

export function canonicalWorkspace(cwd: string): string {
  try {
    return fs.realpathSync(cwd);
  } catch (err) {
    throw new DcError("invalid_input", `cannot resolve workspace: ${(err as Error).message}`);
  }
}

function assertNotSymlink(p: string, kind: "dir" | "file"): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) throw new DcError("path_rejected", `refusing symlink path: ${p}`);
  if (kind === "dir" && !st.isDirectory()) throw new DcError("path_rejected", `expected directory: ${p}`);
  if (kind === "file" && !st.isFile()) throw new DcError("path_rejected", `expected regular file: ${p}`);
}

function ensureOwnerDir(p: string): void {
  assertNotSymlink(p, "dir");
  fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  assertNotSymlink(p, "dir");
  fs.chmodSync(p, 0o700);
}

/** Create/validate all state directories with 0700 and no symlinks. */
export function ensureProfileDirs(paths: ProfilePaths): void {
  // Check the state root itself and each managed directory under it.
  assertNotSymlink(paths.stateRoot, "dir");
  ensureOwnerDir(paths.stateRoot);
  ensureOwnerDir(paths.profileDir);
  ensureOwnerDir(paths.coreDir);
  ensureOwnerDir(paths.incomingDir);
}

export function ensureNoSymlinkFile(p: string): void {
  assertNotSymlink(p, "file");
}

export function readJsonFileNoSymlink<T>(p: string): T | null {
  assertNotSymlink(p, "file");
  let raw: string;
  try {
    raw = fs.readFileSync(p, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new DcError("ledger_error", `cannot read ${p}: ${(err as Error).message}`);
  }
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new DcError("ledger_error", `unreadable profile state: ${(err as Error).message}`, { path: p });
  }
}

export function writeOwnerFileNoSymlink(p: string, data: string): void {
  assertNotSymlink(p, "file");
  const dir = path.dirname(p);
  ensureOwnerDir(dir);
  const tmp = path.join(dir, `.${path.basename(p)}.${newOpaqueId("tmp", 6)}`);
  const fd = fs.openSync(
    tmp,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, data, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  // rename replaces atomically; target symlink is replaced, not followed, but
  // we reject it before writing.
  fs.renameSync(tmp, p);
  assertNotSymlink(p, "file");
  fs.chmodSync(p, 0o600);
}

export function loadBinding(paths: ProfilePaths): ProfileBinding | null {
  const parsed = readJsonFileNoSymlink<ProfileBinding>(paths.bindingFile);
  if (!parsed) return null;
  if (
    parsed.version !== 1 ||
    typeof parsed.name !== "string" ||
    typeof parsed.generation !== "string" ||
    typeof parsed.workspace !== "string" ||
    typeof parsed.accountId !== "number" ||
    !Number.isInteger(parsed.accountId) ||
    parsed.accountId <= 0
  ) {
    throw new DcError("ledger_error", "profile binding is invalid; refusing to regenerate it");
  }
  if (parsed.name !== path.basename(paths.profileDir)) {
    throw new DcError("ledger_error", "profile binding name does not match profile directory");
  }
  return parsed;
}

export function saveBinding(paths: ProfilePaths, binding: ProfileBinding): void {
  writeOwnerFileNoSymlink(paths.bindingFile, JSON.stringify(binding, null, 2));
}

export function newBinding(input: {
  name: string;
  workspace: string;
  accountId: number;
  address: string | null;
  fingerprint: string | null;
  relay: string | null;
  coreVersion: string;
  generation?: string;
  coreAccountDir?: string;
  now?: number;
}): ProfileBinding {
  const now = input.now ?? Date.now();
  return {
    version: 1,
    name: input.name,
    generation: input.generation ?? newOpaqueId("gen", 12),
    workspace: input.workspace,
    workspaceBoundAt: now,
    accountId: input.accountId,
    address: input.address,
    fingerprint: input.fingerprint,
    relay: input.relay,
    createdAt: now,
    coreVersion: input.coreVersion,
    ...(input.coreAccountDir ? { coreAccountDir: input.coreAccountDir } : {}),
  };
}

/**
 * Exclusive local OS-backed lock using a Linux abstract-namespace Unix socket.
 * The kernel releases the name automatically on process crash, so there is no
 * stale lock file to clean up. Incoming connections are not accepted as IPC.
 */
export class ProfileLock {
  private server: net.Server | null = null;
  private address: string | null = null;

  async acquire(profileDir: string): Promise<void> {
    if (this.server) return;
    const canonical = path.resolve(profileDir);
    const digest = createHash("sha256").update(canonical).digest("hex").slice(0, 24);
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const name = `\0pi-deltachat-lock-${uid}-${digest}`;
    const server = net.createServer((socket) => {
      // Not an IPC endpoint: immediately refuse any connection.
      socket.destroy();
    });
    server.on("error", () => {
      // handled by listen promise below
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener("listening", onListening);
        if (err.code === "EADDRINUSE") {
          reject(
            new DcError(
              "owner_conflict",
              `profile ${path.basename(profileDir)} is already owned by another live process`,
            ),
          );
        } else {
          reject(new DcError("unsupported", `cannot acquire profile lock: ${err.message}`));
        }
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen({ path: name });
    });
    // Do not keep the Node event loop alive solely for the lock registration;
    // Pi's own process lifetime owns this instance.
    server.unref();
    this.server = server;
    this.address = name;
  }

  get held(): boolean {
    return this.server !== null;
  }

  async release(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.address = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // net.Server.close waits for existing connections; we destroy them all.
      // With no connections it resolves immediately.
      setTimeout(resolve, 500).unref?.();
    });
  }
}

export function ownerOnlyMode(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch {
    return null;
  }
}


export interface SessionSelection {
  version: 1;
  profile: string;
  workspace: string;
  attachedAt: number;
}

function sessionSelectionFile(sessionKey: string): string {
  const hash = createHash("sha256").update(sessionKey).digest("hex");
  return path.join(resolveAgentDir(), "deltachat", "sessions", `${hash}.json`);
}

/**
 * Load the explicit profile attached to this Pi session (if any). This never
 * creates directories or state; a fresh session with no selection stays inert.
 */
export function loadSessionSelection(sessionKey: string): SessionSelection | null {
  const agentDir = resolveAgentDir();
  assertNotSymlink(path.join(agentDir, "deltachat"), "dir");
  assertNotSymlink(path.join(agentDir, "deltachat", "sessions"), "dir");
  const parsed = readJsonFileNoSymlink<SessionSelection>(sessionSelectionFile(sessionKey));
  if (!parsed) return null;
  if (
    parsed.version !== 1 ||
    typeof parsed.profile !== "string" ||
    !PROFILE_NAME_RE.test(parsed.profile) ||
    typeof parsed.workspace !== "string" ||
    typeof parsed.attachedAt !== "number"
  ) {
    throw new DcError("ledger_error", "unreadable session profile selection; refusing to attach automatically");
  }
  return parsed;
}

export function saveSessionSelection(sessionKey: string, selection: SessionSelection): void {
  const agentDir = resolveAgentDir();
  const stateRoot = path.join(agentDir, "deltachat");
  ensureOwnerDir(stateRoot);
  ensureOwnerDir(path.join(stateRoot, "sessions"));
  writeOwnerFileNoSymlink(sessionSelectionFile(sessionKey), JSON.stringify(selection, null, 2));
}

export function parseDuplicateProfileArgs(argv: string[]): { values: string[]; duplicate: boolean } {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dc-profile") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        values.push(next);
        i++;
      } else {
        values.push("");
      }
    } else if (arg.startsWith("--dc-profile=")) {
      values.push(arg.slice("--dc-profile=".length));
    }
  }
  return { values, duplicate: values.length > 1 };
}
