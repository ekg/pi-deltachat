/**
 * Safe file handling for outbound attachments (workspace exchange directory)
 * and inbound attachments (Core blob copy to owner-only profile directory).
 */

import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { DcError } from "./errors.ts";
import { LIMITS } from "./types.ts";

export interface SafeOutboundFile {
  tempPath: string;
  safeName: string;
  bytes: number;
  digest: string;
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Reject any symlink component from root to target. */
export function assertNoSymlinkComponents(root: string, target: string): void {
  const rel = path.relative(root, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new DcError("path_rejected", "path escapes allowed directory");
  }
  let cur = root;
  const rootStat = lstatOrNull(cur);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new DcError("path_rejected", "allowed directory is missing or not a real directory");
  }
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    const st = lstatOrNull(cur);
    if (!st) break;
    if (st.isSymbolicLink()) throw new DcError("path_rejected", `symlinks are not allowed: ${part}`);
  }
}

export function sanitizeFileName(name: string | null | undefined): string {
  const base = path.basename(name ?? "file");
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  const fallback = cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "file";
  // Keep only a modest extension if it looks safe.
  const dot = fallback.lastIndexOf(".");
  if (dot > 0 && dot < fallback.length - 1) {
    const stem = fallback.slice(0, dot);
    const ext = fallback.slice(dot + 1).replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
    return ext ? `${stem}.${ext}` : stem;
  }
  return fallback;
}

/**
 * Validate a workspace-relative path strictly beneath <workspace>/dc-exchange,
 * reject traversal/links/special files/size excess, and copy it through an
 * already-open descriptor into an owner-only temp file to close replacement
 * races before Core reads it.
 */
export function prepareOutboundFile(input: {
  workspace: string;
  exchangeDir: string;
  relativePath: string;
  stateDir: string;
  maxBytes?: number;
}): SafeOutboundFile {
  const maxBytes = input.maxBytes ?? LIMITS.maxAttachmentBytes;
  const rel = input.relativePath;
  if (!rel || typeof rel !== "string" || rel.includes("\0") || rel.includes("\\")) {
    throw new DcError("path_rejected", "invalid file path");
  }
  if (path.isAbsolute(rel)) throw new DcError("path_rejected", "absolute paths are not allowed");
  const normalized = rel.replace(/^\.\//, "");
  if (normalized.split("/").some((p) => p === ".." || p === "")) {
    throw new DcError("path_rejected", "path traversal is not allowed");
  }
  const workspace = fs.realpathSync(input.workspace);
  const exchange = path.resolve(workspace, path.basename(input.exchangeDir) === "dc-exchange" ? "dc-exchange" : path.relative(workspace, input.exchangeDir));
  const exchangeStat = lstatOrNull(exchange);
  if (!exchangeStat) throw new DcError("not_found", "workspace dc-exchange directory does not exist");
  if (exchangeStat.isSymbolicLink() || !exchangeStat.isDirectory()) {
    throw new DcError("path_rejected", "dc-exchange must be a real directory");
  }
  const exchangeReal = fs.realpathSync(exchange);
  if (path.relative(workspace, exchangeReal).startsWith("..")) {
    throw new DcError("path_rejected", "dc-exchange resolves outside the workspace");
  }
  const target = path.resolve(exchangeReal, normalized);
  if (target !== exchangeReal && !target.startsWith(exchangeReal + path.sep)) {
    throw new DcError("path_rejected", "path escapes dc-exchange");
  }
  assertNoSymlinkComponents(exchangeReal, target);
  const st = lstatOrNull(target);
  if (!st) throw new DcError("not_found", "file not found in dc-exchange");
  if (st.isSymbolicLink()) throw new DcError("path_rejected", "symlink files are not allowed");
  if (!st.isFile()) throw new DcError("unsafe_file", "only regular files are allowed");
  if (st.size > maxBytes) {
    throw new DcError("size_limit", `file exceeds the ${maxBytes} byte attachment cap`, { bytes: st.size, maxBytes });
  }

  let fd: number;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ELOOP") throw new DcError("path_rejected", "symlink files are not allowed");
    throw new DcError("unsafe_file", `cannot open file safely: ${e.message}`);
  }
  const outDir = path.join(input.stateDir, "outgoing");
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(outDir, 0o700);
  const safeName = sanitizeFileName(path.basename(target));
  const tempName = `out-${Date.now()}-${randomBytes(6).toString("hex")}-${safeName}`;
  const tempPath = path.join(outDir, tempName);
  let outFd: number | null = null;
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) throw new DcError("unsafe_file", "only regular files are allowed");
    if (fst.size > maxBytes) {
      throw new DcError("size_limit", `file exceeds the ${maxBytes} byte attachment cap`, { bytes: fst.size, maxBytes });
    }
    outFd = fs.openSync(
      tempPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    fs.fchmodSync(outFd, 0o600);
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new DcError("size_limit", `file exceeds the ${maxBytes} byte attachment cap`, { bytes: total, maxBytes });
      }
      hash.update(buf.subarray(0, n));
      fs.writeSync(outFd, buf, 0, n);
    }
    fs.fsyncSync(outFd);
    return { tempPath, safeName, bytes: total, digest: hash.digest("hex") };
  } catch (err) {
    if (outFd !== null) {
      try {
        fs.closeSync(outFd);
      } catch {
        // ignore
      }
      outFd = null;
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // ignore
    }
    throw err;
  } finally {
    if (outFd !== null) {
      try {
        fs.closeSync(outFd);
      } catch {
        // ignore
      }
    }
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

export function cleanupTempFile(p: string | null | undefined): void {
  if (!p) return;
  try {
    fs.unlinkSync(p);
  } catch {
    // ignore
  }
}

/**
 * Copy an incoming Core blob to the owner-only incoming directory under a
 * generated safe filename. Never open/execute/inject contents.
 */
export function exportIncomingAttachment(input: {
  coreFilePath: string;
  incomingDir: string;
  messageRef: string;
  fileName: string | null;
  maxBytes?: number;
}): { localPath: string; bytes: number; name: string } {
  const maxBytes = input.maxBytes ?? LIMITS.maxAttachmentBytes;
  const safeName = sanitizeFileName(input.fileName);
  const safeRef = input.messageRef.replace(/[^A-Za-z0-9_-]/g, "_");
  const destName = `${safeRef}-${safeName}`;
  fs.mkdirSync(input.incomingDir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(input.incomingDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new DcError("path_rejected", "incoming attachment directory is not safe");
  }
  fs.chmodSync(input.incomingDir, 0o700);
  const dest = path.join(input.incomingDir, destName);
  const existing = lstatOrNull(dest);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new DcError("path_rejected", "incoming attachment destination is not a regular file");
    }
    if (existing.size > maxBytes) throw new DcError("attachment_too_large", "attachment exceeds application cap");
    return { localPath: dest, bytes: existing.size, name: safeName };
  }
  const srcStat = lstatOrNull(input.coreFilePath);
  if (!srcStat) throw new DcError("not_found", "attachment file is not available");
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw new DcError("unsafe_file", "Core attachment is not a regular file");
  }
  if (srcStat.size > maxBytes) {
    throw new DcError("attachment_too_large", `attachment exceeds the ${maxBytes} byte application cap`, {
      bytes: srcStat.size,
      maxBytes,
    });
  }
  let inFd: number;
  try {
    inFd = fs.openSync(input.coreFilePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    throw new DcError("unsafe_file", `cannot open attachment safely: ${(err as Error).message}`);
  }
  let outFd: number | null = null;
  try {
    const fst = fs.fstatSync(inFd);
    if (!fst.isFile()) throw new DcError("unsafe_file", "Core attachment is not a regular file");
    if (fst.size > maxBytes) throw new DcError("attachment_too_large", "attachment exceeds application cap");
    outFd = fs.openSync(
      dest,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    fs.fchmodSync(outFd, 0o600);
    const buf = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const n = fs.readSync(inFd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) throw new DcError("attachment_too_large", "attachment exceeds application cap");
      fs.writeSync(outFd, buf, 0, n);
    }
    fs.fsyncSync(outFd);
    return { localPath: dest, bytes: total, name: safeName };
  } catch (err) {
    if (outFd !== null) {
      try {
        fs.closeSync(outFd);
      } catch {
        // ignore
      }
      outFd = null;
    }
    try {
      fs.unlinkSync(dest);
    } catch {
      // ignore
    }
    throw err;
  } finally {
    if (outFd !== null) {
      try {
        fs.closeSync(outFd);
      } catch {
        // ignore
      }
    }
    try {
      fs.closeSync(inFd);
    } catch {
      // ignore
    }
  }
}

/** Remove stale owner-only outgoing temp copies left by an interrupted process. */
export function sweepOutgoingTempFiles(stateDir: string): number {
  const dir = path.join(stateDir, "outgoing");
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return 0;
  let removed = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      try {
        const fst = fs.lstatSync(p);
        if (fst.isFile()) {
          fs.unlinkSync(p);
          removed++;
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return removed;
}
