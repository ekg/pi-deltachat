/**
 * Opaque, profile-local reference helpers.
 *
 * - Contact refs are derived from the OpenPGP key fingerprint: key-bound and
 *   opaque, and only resolvable against contacts known in this local profile.
 * - Chat/message/attachment refs are authenticated with a random per-profile
 *   salt stored in the ledger, so refs from another profile or garbage never
 *   resolve. They are opaque strings, not names or addresses.
 */

import { createHmac, createHash, randomBytes } from "node:crypto";

const REF_SALT_BYTES = 24;

export function newRefSalt(): string {
  return randomBytes(REF_SALT_BYTES).toString("base64url");
}

export function newOpaqueId(prefix: string, bytes = 12): string {
  return `${prefix}_${randomBytes(bytes).toString("base64url")}`;
}

export function normalizeFingerprint(fp: string): string {
  return fp.replace(/\s+/g, "").toUpperCase();
}

export function isValidFingerprint(fp: string): boolean {
  return /^[0-9A-F]{40}$/.test(normalizeFingerprint(fp));
}

/** Stable key-bound contact ref, deterministic across profiles for the same key. */
export function contactRefFromFingerprint(fingerprint: string): string {
  const norm = normalizeFingerprint(fingerprint);
  const digest = createHash("sha256").update(`pi-deltachat:contact:v1:${norm}`).digest("base64url");
  return `ct_${digest.slice(0, 16)}`;
}

function mac(salt: string, data: string): string {
  return createHmac("sha256", Buffer.from(salt, "base64url")).update(data).digest("base64url").slice(0, 10);
}

export function chatRefFromCoreChatId(salt: string, coreChatId: number): string {
  return `ch_${coreChatId.toString(36)}_${mac(salt, `chat:${coreChatId}`)}`;
}

export function parseChatRef(salt: string, ref: string): number | null {
  const m = /^ch_([0-9a-z]+)_([A-Za-z0-9_-]{10})$/.exec(ref);
  if (!m) return null;
  const id = Number.parseInt(m[1]!, 36);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  if (mac(salt, `chat:${id}`) !== m[2]) return null;
  return id;
}

export function messageRefFromCoreMessageId(salt: string, coreMessageId: number): string {
  return `m_${coreMessageId.toString(36)}_${mac(salt, `msg:${coreMessageId}`)}`;
}

export function parseMessageRef(salt: string, ref: string): number | null {
  const m = /^m_([0-9a-z]+)_([A-Za-z0-9_-]{10})$/.exec(ref);
  if (!m) return null;
  const id = Number.parseInt(m[1]!, 36);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  if (mac(salt, `msg:${id}`) !== m[2]) return null;
  return id;
}

export function attachmentRefFromMessageRef(messageRef: string): string {
  return `at_${messageRef.slice(2)}`;
}

export function parseAttachmentRef(salt: string, ref: string): number | null {
  if (!ref.startsWith("at_")) return null;
  return parseMessageRef(salt, `m_${ref.slice(3)}`);
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
    .join(",")}}`;
}

export function encodeCursor(salt: string, kind: string, offset: number): string {
  const payload = `${kind}:${offset}`;
  return `cur_${Buffer.from(payload, "utf8").toString("base64url")}_${mac(salt, `cursor:${payload}`)}`;
}

export function parseCursor(salt: string, kind: string, cursor: string): number | null {
  const m = /^cur_([A-Za-z0-9_-]+)_([A-Za-z0-9_-]{10})$/.exec(cursor);
  if (!m) return null;
  let payload: string;
  try {
    payload = Buffer.from(m[1]!, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (mac(salt, `cursor:${payload}`) !== m[2]) return null;
  const [k, off] = payload.split(":");
  if (k !== kind) return null;
  const n = Number(off);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}
