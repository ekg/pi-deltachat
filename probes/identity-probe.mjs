#!/usr/bin/env node
/**
 * identity-probe.mjs — empirical probe of the identity boundary of Delta Chat Core 2.73.0.
 *
 * What it proves (see docs/probes/identity.md for the full write-up):
 *   - a contact's stable, portable identity is its OpenPGP v4 public key fingerprint
 *     (SHA-1 over the public key packet, RFC 4880 §12.2), reachable over JSON-RPC only
 *     through vCard (`makeVcard`/`parseVcard`) or the SecureJoin QR (`checkQr`);
 *   - contact ids, chat ids and message ids are per-database row ids and are not comparable
 *     across databases;
 *   - display name, auth name, e-mail address and chat id are not identities.
 *
 * Usage:
 *   node probes/identity-probe.mjs                 # offline checks + live SecureJoin over the relay
 *   DC_PROBE_OFFLINE=1 node probes/identity-probe.mjs   # local keys only, no network
 *   DC_TEST_RELAY=example.org node probes/identity-probe.mjs
 *   DC_PROBE_STRANGER=0 node probes/identity-probe.mjs  # skip the 3rd (unknown sender) account
 *   DC_PROBE_KEEP=1 node probes/identity-probe.mjs      # keep the temp account dir
 *
 * No secrets are required: chatmail accounts are created anonymously via the relay's
 * `dcaccount:` QR. Addresses are masked and invite links redacted in the output.
 * Exit code is 0 when no executed check FAILed.
 */
import { startDeltaChat } from "@deltachat/stdio-rpc-server";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const RELAY = process.env.DC_TEST_RELAY || "nine.testrun.org";
const OFFLINE = process.env.DC_PROBE_OFFLINE === "1";
const WANT_STRANGER = process.env.DC_PROBE_STRANGER !== "0";
const KEEP_DIR = process.env.DC_PROBE_KEEP === "1";

const ACCOUNT_QR = `dcaccount:https://${RELAY}/new`;
const WAIT_MS = 120000;
const POLL_MS = 500;
const CONFIGURE_MS = 150000;

// ---------------------------------------------------------------- redaction

function maskAddr(addr) {
  const at = addr.indexOf("@");
  if (at <= 0) return "<addr>";
  return `${addr.slice(0, 2)}***${addr.slice(at)}`;
}

/** Mask every e-mail address inside free text (relay addresses leak in encryption info). */
function redactText(text) {
  return String(text).replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, (m) => maskAddr(m));
}

/** Keep the public fingerprint, drop everything secret in an invite link. */
function redactQr(qr) {
  const [head, fragment] = qr.split("#");
  if (!fragment) return redactText(head);
  const parts = fragment.split("&").map((kv) => {
    const eq = kv.indexOf("=");
    if (eq < 0) return /^[0-9A-Fa-f]{40}$/.test(kv) ? kv : "<redacted>";
    const key = kv.slice(0, eq);
    const value = kv.slice(eq + 1);
    if (key === "v") return kv; // protocol version
    if (key === "n") return "n=<display-name>";
    if (/^[0-9A-Fa-f]{40}$/.test(value)) return kv;
    return `${key}=<redacted>`;
  });
  return `${head}#${parts.join("&")}`;
}

// --------------------------------------------- OpenPGP v4 fingerprint (RFC 4880)

/** Split an OpenPGP message into packets (new- and old-format headers). */
function readOpenpgpPackets(buf) {
  const packets = [];
  let off = 0;
  while (off < buf.length) {
    const first = buf[off];
    if ((first & 0x80) === 0) throw new Error(`not an OpenPGP packet at offset ${off}`);
    if (first & 0x40) {
      const tag = first & 0x3f;
      off++;
      const l1 = buf[off++];
      let len;
      if (l1 < 192) len = l1;
      else if (l1 < 224) len = ((l1 - 192) << 8) + buf[off++] + 192;
      else if (l1 === 255) {
        len = buf.readUInt32BE(off);
        off += 4;
      } else throw new Error("partial body lengths are not supported");
      packets.push({ tag, body: buf.subarray(off, off + len) });
      off += len;
    } else {
      const tag = (first >> 2) & 0x0f;
      const ltype = first & 0x03;
      off++;
      let len;
      if (ltype === 0) len = buf[off++];
      else if (ltype === 1) {
        len = buf.readUInt16BE(off);
        off += 2;
      } else if (ltype === 2) {
        len = buf.readUInt32BE(off);
        off += 4;
      } else throw new Error("indeterminate packet length");
      packets.push({ tag, body: buf.subarray(off, off + len) });
      off += len;
    }
  }
  return packets;
}

/**
 * RFC 4880 §12.2 v4 fingerprint: SHA-1 over 0x99 || 16-bit packet body length || body.
 * Core 2.73 stores the same value (`Fingerprint::hex()` = upper-case hex in src/key.rs).
 */
export function v4FingerprintOfPublicKeyPacket(body) {
  if (body[0] !== 4) throw new Error(`unsupported OpenPGP key version ${body[0]}`);
  const hash = createHash("sha1");
  hash.update(Buffer.from([0x99, (body.length >> 8) & 0xff, body.length & 0xff]));
  hash.update(body);
  return hash.digest("hex").toUpperCase();
}

/** Computes the primary-key fingerprint from the binary OpenPGP key carried in a vCard. */
export function fingerprintFromVcard(vcardText) {
  const unfolded = vcardText.replace(/\r?\n[ \t]/g, ""); // RFC 6350 line folding
  const keyLine = unfolded.split(/\r?\n/).find((line) => line.startsWith("KEY:"));
  if (!keyLine) return null;
  const base64 = /base64[,\\]*([A-Za-z0-9+/=]+)\s*$/.exec(keyLine);
  if (!base64) throw new Error("KEY property is not a base64 data URI");
  const packets = readOpenpgpPackets(Buffer.from(base64[1], "base64"));
  const primary = packets.find((p) => p.tag === 6);
  if (!primary) throw new Error("vCard key has no public key packet (tag 6)");
  return v4FingerprintOfPublicKeyPacket(primary.body);
}

/**
 * `checkQr()` returns the fingerprint in Core's human-readable form: hex groups of 4,
 * line break after 20 characters (Fingerprint::human_readable() in src/key.rs).
 */
function normalizeFingerprint(text) {
  return String(text).replace(/[^0-9a-fA-F]/g, "").toUpperCase();
}

// ---------------------------------------------------------------- utilities

async function waitFor(fn, label, ms = WAIT_MS) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const value = await fn();
    if (value) return { value, ms: Date.now() - start };
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  throw new Error(`timeout after ${ms}ms waiting for ${label}`);
}

/** Bounds a blocking RPC call so a slow or rate-limiting relay degrades instead of hanging. */
async function withTimeout(promise, label, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms in ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function packageVersion(specifier) {
  const url = new URL(`../node_modules/${specifier}/package.json`, import.meta.url);
  try {
    return JSON.parse(readFileSync(url, "utf8")).version;
  } catch {
    return null;
  }
}

class Report {
  #rows;
  #checks;
  constructor() {
    this.#rows = [];
    this.#checks = [];
    this.evidence = {};
    this.versions = {};
    this.relay = { configured: RELAY, live: !OFFLINE };
    this.cleanup = {};
  }
  record(id, title, status, detail) {
    this.#checks.push({ id, title, status, detail });
    const tag = status.toUpperCase();
    const text = typeof detail === "string" ? detail : JSON.stringify(detail);
    console.log(`${tag.padEnd(4)} ${id} ${title}${text ? ` :: ${text}` : ""}`);
  }
  pass(id, title, detail) {
    this.record(id, title, "pass", detail);
  }
  fail(id, title, detail) {
    this.record(id, title, "fail", detail);
  }
  skip(id, title, detail) {
    this.record(id, title, "skip", detail);
  }
  /** `ok` selects PASS/FAIL, so a check reads as one assertion in the source. */
  check(id, title, ok, detail) {
    this.record(id, title, ok ? "pass" : "fail", detail);
  }
  note(id, title, detail) {
    this.record(id, title, "info", detail);
  }
  get counts() {
    const counts = { pass: 0, fail: 0, skip: 0, info: 0 };
    for (const c of this.#checks) counts[c.status]++;
    return counts;
  }
  toJSON() {
    return {
      probe: "identity",
      generatedAt: new Date().toISOString(),
      versions: this.versions,
      relay: this.relay,
      counts: this.counts,
      checks: this.#checks,
      evidence: this.evidence,
      cleanup: this.cleanup,
    };
  }
}

/** Creates a local account that only has a pseudo transport: configured, no network. */
async function addOfflineAccount(api, name) {
  const accountId = await api.addAccount();
  await api.setConfig(accountId, "displayname", `Probe ${name}`);
  await api.addPseudoTransport(accountId, `${name}@offline.test`);
  const self = await api.getContact(accountId, 1);
  const vcard = await api.makeVcard(accountId, [1]);
  return { accountId, name, addr: self.address, vcard, fingerprint: fingerprintFromVcard(vcard) };
}

// ---------------------------------------------------------------- offline phase

async function offlinePhase(api, report) {
  const alice = await addOfflineAccount(api, "alice");
  const bob = await addOfflineAccount(api, "bob");
  const carol = await addOfflineAccount(api, "carol");
  const dave = await addOfflineAccount(api, "dave");
  const eve = await addOfflineAccount(api, "eve");

  report.evidence.selfFingerprints = {
    alice: alice.fingerprint,
    bob: bob.fingerprint,
    carol: carol.fingerprint,
  };

  // ID-02: own key fingerprint from the vCard == fingerprint in own SecureJoin QR fragment
  const ownQr = await api.getChatSecurejoinQrCode(alice.accountId, null);
  const qrFragmentFingerprint = ownQr.split("#")[1].split("&")[0].toUpperCase();
  report.evidence.ownInviteQr = redactQr(ownQr);
  report.check(
    "ID-02",
    "self fingerprint from makeVcard(self) equals the fingerprint in the own SecureJoin QR",
    alice.fingerprint === qrFragmentFingerprint,
    { vcardFingerprint: alice.fingerprint, qrFragmentFingerprint }
  );

  // ID-03: checkQr() exposes the same fingerprint, in human-readable grouped form
  const scanFromBob = await api.checkQr(bob.accountId, ownQr);
  report.evidence.checkQrAskVerifyContact = {
    kind: scanFromBob.kind,
    contact_id: scanFromBob.contact_id,
    fingerprint: scanFromBob.fingerprint,
    is_v3: scanFromBob.is_v3,
    invitenumber: "<redacted>",
    authcode: "<redacted>",
  };
  const scanFromSelf = await api.checkQr(alice.accountId, ownQr);
  report.check(
    "ID-03",
    "checkQr() fingerprint normalizes to the inviter's key fingerprint (grouped display form)",
    scanFromBob.kind === "askVerifyContact" &&
      normalizeFingerprint(scanFromBob.fingerprint) === alice.fingerprint &&
      /[ \n]/.test(scanFromBob.fingerprint),
    {
      raw: scanFromBob.fingerprint,
      normalized: normalizeFingerprint(scanFromBob.fingerprint),
      selfScanKind: scanFromSelf.kind,
      selfScanContactId: scanFromSelf.contact_id,
    }
  );

  // ID-04: the Contact object carries no key material and no fingerprint
  const contactSample = await api.getContact(bob.accountId, scanFromBob.contact_id);
  const contactKeys = Object.keys(contactSample).sort();
  report.evidence.contactObject = {
    keys: contactKeys,
    sample: {
      ...contactSample,
      address: maskAddr(contactSample.address),
      profileImage: contactSample.profileImage ? "<blob path>" : null,
    },
  };
  report.check(
    "ID-04",
    "Contact object exposes no fingerprint or key field",
    !contactKeys.some((k) => /finger|key|verified|pgp/i.test(k)),
    contactKeys
  );

  // ID-05: getInfo() has no per-contact identity, only key counters
  const info = await api.getInfo(alice.accountId);
  const infoKeys = Object.keys(info).sort();
  report.evidence.getInfo = { keys: infoKeys, totalKeys: infoKeys.length };
  report.check(
    "ID-05",
    "getInfo() keys carry no per-contact identity (only key counters)",
    infoKeys.filter((k) => /finger|fpr/i.test(k)).length === 0,
    { keyCounterKeys: infoKeys.filter((k) => /key/i.test(k)) }
  );

  // ID-06: same key, new address -> same contact row, address updated
  const [carolInDave] = await api.importVcardContents(dave.accountId, carol.vcard);
  const carriedAddr = carol.addr.replace("carol@", "carol-relay2@");
  const movedVcard = carol.vcard.replaceAll(carol.addr, carriedAddr);
  const [afterMove] = await api.importVcardContents(dave.accountId, movedVcard);
  const movedContact = await api.getContact(dave.accountId, afterMove);
  const movedFingerprint = fingerprintFromVcard(await api.makeVcard(dave.accountId, [afterMove]));
  report.evidence.addressChange = {
    before: { contactId: carolInDave, addr: maskAddr(carol.addr) },
    after: { contactId: afterMove, addr: maskAddr(movedContact.address), fingerprint: movedFingerprint },
    originalFingerprint: carol.fingerprint,
  };
  report.check(
    "ID-06",
    "same key with a new address resolves to the same contact id (contact is key-bound)",
    carolInDave === afterMove && movedContact.address === carriedAddr && movedFingerprint === carol.fingerprint,
    { contactIdBefore: carolInDave, contactIdAfter: afterMove, addrAfter: maskAddr(movedContact.address) }
  );

  // ID-07: different key on an already used address -> a second contact row
  const bobAtCarriedAddr = bob.vcard.replaceAll(bob.addr, carriedAddr);
  const [collisionId] = await api.importVcardContents(dave.accountId, bobAtCarriedAddr);
  const collisionFingerprint = fingerprintFromVcard(await api.makeVcard(dave.accountId, [collisionId]));
  const lookupId = await api.lookupContactIdByAddr(dave.accountId, carriedAddr);
  report.evidence.addressCollision = {
    contacts: [
      { contactId: afterMove, fingerprint: carol.fingerprint, addr: maskAddr(carriedAddr) },
      { contactId: collisionId, fingerprint: collisionFingerprint, addr: maskAddr(carriedAddr) },
    ],
    lookupContactIdByAddr: lookupId,
  };
  report.check(
    "ID-07",
    "different key on the same address creates a second contact id (address is not an identity)",
    collisionId !== afterMove && collisionFingerprint === bob.fingerprint && lookupId !== undefined,
    {
      contactIds: [afterMove, collisionId],
      sameAddr: maskAddr(carriedAddr),
      lookupContactIdByAddrReturnsOne: lookupId,
    }
  );

  // ID-08: identical display names on two contacts stay two distinct contacts
  const namedVcard = (vcard) => vcard.replace(/FN:[^\r\n]*/, "FN:Operator Alpha");
  const [firstOp] = await api.importVcardContents(dave.accountId, namedVcard(bob.vcard));
  const [secondOp] = await api.importVcardContents(dave.accountId, namedVcard(carol.vcard));
  const opA = await api.getContact(dave.accountId, firstOp);
  const opB = await api.getContact(dave.accountId, secondOp);
  report.evidence.identicalDisplayNames = [opA, opB].map((c) => ({
    contactId: c.id,
    displayName: c.displayName,
    authName: c.authName,
    name: c.name,
    addr: maskAddr(c.address),
    fingerprint: c.id === firstOp ? bob.fingerprint : carol.fingerprint,
  }));
  report.check(
    "ID-08",
    "two contacts with the same display name remain distinct (display name is not an identity)",
    firstOp !== secondOp && opA.displayName === opB.displayName && opA.displayName === "Operator Alpha",
    { contactIds: [firstOp, secondOp], displayName: opA.displayName }
  );

  // ID-09: importing your own vCard resolves to ContactId::SELF (1)
  const [selfImport] = await api.importVcardContents(alice.accountId, alice.vcard);
  report.check("ID-09", "importing the own vCard resolves to ContactId::SELF (1)", selfImport === 1, {
    returnedContactId: selfImport,
  });

  // ID-10: createContact() yields an address contact without key material
  const addressContactId = await api.createContact(eve.accountId, "operator@unknown.test", "Operator Alpha");
  const addressVcard = await api.makeVcard(eve.accountId, [addressContactId]);
  const addressEncInfo = await api.getContactEncryptionInfo(eve.accountId, addressContactId);
  let sendError = null;
  try {
    const chatId = await api.createChatByContactId(eve.accountId, addressContactId);
    await api.miscSendTextMessage(eve.accountId, chatId, "cannot be encrypted");
  } catch (err) {
    sendError = err.message;
  }
  report.evidence.addressContact = {
    contactId: addressContactId,
    contact: {
      ...(await api.getContact(eve.accountId, addressContactId)),
      profileImage: "<blob path>",
    },
    vcardHasKey: /KEY:/.test(addressVcard),
    encryptionInfo: addressEncInfo,
    sendError,
  };
  report.check(
    "ID-10",
    "createContact() makes an address contact without a key: no fingerprint, cannot be messaged",
    !/KEY:/.test(addressVcard) && !/[0-9a-fA-F]{20}/.test(addressEncInfo) && /key is missing/i.test(sendError ?? ""),
    { encryptionInfo: addressEncInfo, sendError }
  );

  // ID-11: contact ids are per-database row ids, not portable
  const [bobContactInAlice] = await api.importVcardContents(alice.accountId, bob.vcard);
  const [aliceContactInBob] = await api.importVcardContents(bob.accountId, alice.vcard);
  const aliceContact = await api.getContact(alice.accountId, bobContactInAlice);
  const bobContact = await api.getContact(bob.accountId, aliceContactInBob);
  report.evidence.contactIdLocality = {
    aliceDb: { contactId: bobContactInAlice, shows: maskAddr(aliceContact.address) },
    bobDb: { contactId: aliceContactInBob, shows: maskAddr(bobContact.address) },
    selfIdInEveryDb: 1,
  };
  report.check(
    "ID-11",
    "contact ids are local row ids: the same integer names different peers in different databases",
    bobContactInAlice === aliceContactInBob && aliceContact.address === bob.addr && bobContact.address === alice.addr,
    { aliceDbContactId: bobContactInAlice, bobDbContactId: aliceContactInBob }
  );

  // ID-12: the fingerprint is portable across databases
  const bobFingerprintSeenByAlice = fingerprintFromVcard(await api.makeVcard(alice.accountId, [bobContactInAlice]));
  report.check(
    "ID-12",
    "fingerprint computed from the peer's vCard in another database matches the peer's own fingerprint",
    bobFingerprintSeenByAlice === bob.fingerprint,
    { inAliceDb: bobFingerprintSeenByAlice, ownInBobDb: bob.fingerprint }
  );

  // ID-13: a quoted message carries only a display name, no contact id and no fingerprint
  const chatWithBob = await api.createChatByContactId(alice.accountId, bobContactInAlice);
  const sentId = await api.miscSendTextMessage(alice.accountId, chatWithBob, "operator message");
  const [quotedId] = await api.miscSendMsg(alice.accountId, chatWithBob, "reply with quote", null, null, null, sentId);
  const quoted = await api.getMessage(alice.accountId, quotedId);
  const quoteKeys = quoted.quote ? Object.keys(quoted.quote).sort() : [];
  report.evidence.quotedReply = { fromId: quoted.fromId, quote: quoted.quote };
  report.check(
    "ID-13",
    "message quote exposes only authorDisplayName/authorDisplayColor, never an id or fingerprint",
    quoted.quote?.kind === "WithMessage" &&
      !quoteKeys.some((k) => /authorid|fromid|fingerprint|contactid/i.test(k)),
    { quoteKind: quoted.quote?.kind, quoteKeys, authorDisplayName: quoted.quote?.authorDisplayName }
  );

  // ID-14: forwarding drops the original sender; fromId becomes SELF
  const selfChat = await api.createChatByContactId(alice.accountId, 1);
  await api.forwardMessages(alice.accountId, [sentId], selfChat);
  const forwardedIds = await api.getMessageIds(alice.accountId, selfChat, false, false);
  let forwarded = null;
  for (const id of forwardedIds) {
    const msg = await api.getMessage(alice.accountId, id);
    if (msg.isForwarded) forwarded = msg;
  }
  report.evidence.forwardedMessage = forwarded
    ? { id: forwarded.id, fromId: forwarded.fromId, isForwarded: forwarded.isForwarded, text: forwarded.text }
    : null;
  report.check(
    "ID-14",
    "a forwarded message loses the original sender (fromId is SELF, isForwarded is true)",
    forwarded !== null && forwarded.isForwarded === true && forwarded.fromId === 1,
    forwarded ? { fromId: forwarded.fromId, isForwarded: forwarded.isForwarded } : "no forwarded message found"
  );

  // ID-15: getContactEncryptionInfo() is localized display text, but contains the fingerprint
  const encInfo = await api.getContactEncryptionInfo(alice.accountId, bobContactInAlice);
  const encInfoNormalized = normalizeFingerprint(encInfo);
  report.evidence.encryptionInfo = redactText(encInfo);
  report.check(
    "ID-15",
    "getContactEncryptionInfo() contains the peer and own fingerprint as localized display text",
    encInfoNormalized.includes(bob.fingerprint) && encInfoNormalized.includes(alice.fingerprint),
    { containsPeerFingerprint: encInfoNormalized.includes(bob.fingerprint), localized: true }
  );

  return { alice, bob, carol, dave, eve };
}

// ---------------------------------------------------------------- live phase

async function addRelayAccount(api, name, trackedAccountIds) {
  const accountId = await api.addAccount();
  trackedAccountIds.push(accountId);
  const start = Date.now();
  await withTimeout(api.addTransportFromQr(accountId, ACCOUNT_QR), `configure ${name}`, CONFIGURE_MS);
  await api.setConfig(accountId, "displayname", `Probe ${name}`);
  const self = await api.getContact(accountId, 1);
  const vcard = await api.makeVcard(accountId, [1]);
  return {
    accountId,
    name,
    addr: self.address,
    vcard,
    fingerprint: fingerprintFromVcard(vcard),
    configureMs: Date.now() - start,
  };
}

async function findContactByAddr(api, accountId, addr) {
  const contacts = await api.getContacts(accountId, 0, addr);
  return contacts.find((c) => c.address === addr) ?? null;
}

async function livePhase(api, report, trackedAccountIds) {
  let alice, bob, carol;
  try {
    alice = await addRelayAccount(api, "alice", trackedAccountIds);
    bob = await addRelayAccount(api, "bob", trackedAccountIds);
  } catch (err) {
    report.skip("ID-16", "live relay accounts", `relay ${RELAY} unavailable: ${err.message}`);
    return;
  }
  report.evidence.liveAccounts = [alice, bob].map((a) => ({
    name: a.name,
    accountId: a.accountId,
    addr: maskAddr(a.addr),
    configureMs: a.configureMs,
    selfFingerprint: a.fingerprint,
  }));
  report.check(
    "ID-16",
    "chatmail accounts configured from the account QR (no secrets, anonymous)",
    alice.fingerprint !== bob.fingerprint && (await api.isConfigured(alice.accountId)) === true,
    { relay: RELAY, configureMs: [alice.configureMs, bob.configureMs] }
  );

  // ID-17: the invite QR fingerprint is the inviter's key fingerprint, before any message flows
  const inviteQr = await api.getChatSecurejoinQrCode(alice.accountId, null);
  const scanned = await api.checkQr(bob.accountId, inviteQr);
  report.evidence.liveInviteQr = redactQr(inviteQr);
  report.evidence.liveCheckQr = {
    kind: scanned.kind,
    contact_id: scanned.contact_id,
    fingerprint: scanned.fingerprint,
    is_v3: scanned.is_v3,
    invitenumber: "<redacted>",
    authcode: "<redacted>",
  };
  report.check(
    "ID-17",
    "checkQr() on the invite QR yields the inviter's key fingerprint before the handshake",
    scanned.kind === "askVerifyContact" && normalizeFingerprint(scanned.fingerprint) === alice.fingerprint,
    { kind: scanned.kind, scanContactId: scanned.contact_id }
  );

  // ID-18: SecureJoin completes
  const joinStart = Date.now();
  const bobChatId = await api.secureJoin(bob.accountId, inviteQr);
  const joinCallMs = Date.now() - joinStart;
  const bobSeesAlice = await waitFor(() => findContactByAddr(api, bob.accountId, alice.addr), "bob sees alice");
  const aliceSeesBob = await waitFor(() => findContactByAddr(api, alice.accountId, bob.addr), "alice sees bob");
  const handshakeMs = Date.now() - joinStart;
  report.evidence.liveSecureJoin = {
    bobChatId,
    joinCallMs,
    handshakeMs,
    bobContactIdForAlice: bobSeesAlice.value.id,
    aliceContactIdForBob: aliceSeesBob.value.id,
    bobContactSeenByBob: {
      ...bobSeesAlice.value,
      address: maskAddr(bobSeesAlice.value.address),
      profileImage: null,
    },
  };
  report.check(
    "ID-18",
    "SecureJoin handshake completes and both databases hold a contact for the peer",
    bobChatId > 9 && aliceSeesBob.value.address === bob.addr && bobSeesAlice.value.address === alice.addr,
    { joinCallMs, handshakeMs, bobChatId }
  );

  const bobContactIdForAlice = bobSeesAlice.value.id;
  const aliceContactIdForBob = aliceSeesBob.value.id;

  // ID-19: cross-database key identity — the joiner's vCard key == inviter's key
  const aliceFingerprintInBobDb = fingerprintFromVcard(await api.makeVcard(bob.accountId, [bobContactIdForAlice]));
  const bobFingerprintInAliceDb = fingerprintFromVcard(await api.makeVcard(alice.accountId, [aliceContactIdForBob]));
  report.evidence.crossDbFingerprints = {
    aliceOwn: alice.fingerprint,
    aliceInBobDb: aliceFingerprintInBobDb,
    bobOwn: bob.fingerprint,
    bobInAliceDb: bobFingerprintInAliceDb,
  };
  report.check(
    "ID-19",
    "after SecureJoin each side derives the same peer fingerprint from the peer's vCard key",
    aliceFingerprintInBobDb === alice.fingerprint && bobFingerprintInAliceDb === bob.fingerprint,
    { alice: aliceFingerprintInBobDb === alice.fingerprint, bob: bobFingerprintInAliceDb === bob.fingerprint }
  );

  // ID-20: an integer contact id from one database does not name the same peer in another
  const bobDbRowAtAliceId = await api.getContact(bob.accountId, aliceContactIdForBob).catch(() => null);
  const integerIsSharedAcrossDbs =
    bobContactIdForAlice === aliceContactIdForBob // 10 = alice in bob's db and = bob in alice's db
      ? false
      : bobDbRowAtAliceId?.address === alice.addr;
  report.check(
    "ID-20",
    "contact ids are local row ids: an id value from one database names a different peer in the other",
    !integerIsSharedAcrossDbs,
    {
      bobDbContactIdForAlice: bobContactIdForAlice,
      aliceDbContactIdForBob: aliceContactIdForBob,
      bobDbRowAtAliceId: bobDbRowAtAliceId ? maskAddr(bobDbRowAtAliceId.address) : null,
    }
  );

  // ID-21: message fromId/authName and encryption info after the handshake
  const aliceChatWithBob = await api.createChatByContactId(alice.accountId, aliceContactIdForBob);
  await api.miscSendTextMessage(alice.accountId, aliceChatWithBob, "identity probe ping");
  const ping = await waitFor(async () => {
    const ids = await api.getMessageIds(bob.accountId, bobChatId, false, false);
    for (const id of ids) {
      const msg = await api.getMessage(bob.accountId, id);
      if (msg.text === "identity probe ping") return msg;
    }
    return null;
  }, "bob receives ping", 90000);
  const bobContactForAlice = await api.getContact(bob.accountId, ping.value.fromId);
  const bobEncInfo = await api.getContactEncryptionInfo(bob.accountId, ping.value.fromId);
  report.evidence.incomingMessage = {
    id: ping.value.id,
    chatId: ping.value.chatId,
    fromId: ping.value.fromId,
    fromIdIsContactId: ping.value.fromId === bobContactIdForAlice,
    contact: {
      ...bobContactForAlice,
      address: maskAddr(bobContactForAlice.address),
      profileImage: null,
    },
    encryptionInfo: redactText(bobEncInfo),
  };
  report.check(
    "ID-21",
    "an incoming message identifies the sender only by a local contact id plus display/auth name",
    ping.value.fromId === bobContactIdForAlice &&
      bobContactForAlice.authName === "Probe alice" &&
      normalizeFingerprint(bobEncInfo).includes(alice.fingerprint),
    { fromId: ping.value.fromId, authName: bobContactForAlice.authName }
  );

  // ID-22: relay addresses come from the key's signed notation, not from the identity
  report.check(
    "ID-22",
    "relay addresses are listed from the key (Relays:), so addresses are mutable key metadata",
    /Relays:/i.test(bobEncInfo) && redactText(bobEncInfo).includes(maskAddr(alice.addr)),
    { relaysShown: /Relays:/i.test(bobEncInfo) }
  );

  // ID-23/24: unknown sender (a stranger that only has your vCard) and its quote/forward behaviour
  if (WANT_STRANGER) {
    try {
      carol = await addRelayAccount(api, "carol", trackedAccountIds);
    } catch (err) {
      report.skip("ID-23", "unknown sender (contact request)", `could not create 3rd account: ${err.message}`);
      carol = null;
    }
  } else {
    report.skip("ID-23", "unknown sender (contact request)", "disabled via DC_PROBE_STRANGER=0");
  }

  if (carol) {
    const [carolContactForBob] = await api.importVcardContents(carol.accountId, bob.vcard);
    const carolChatWithBob = await api.createChatByContactId(carol.accountId, carolContactForBob);
    await api.miscSendTextMessage(carol.accountId, carolChatWithBob, "hello from stranger");

    const requestChat = await waitFor(async () => {
      const chatIds = await api.getChatlistEntries(bob.accountId, 0, null, null);
      for (const chatId of chatIds) {
        const info = await api.getBasicChatInfo(bob.accountId, chatId);
        if (info.isContactRequest) return { chatId, info };
      }
      return null;
    }, "bob has a contact request chat", 120000);

    const strangerIds = await api.getChatContacts(bob.accountId, requestChat.value.chatId);
    const strangerId = strangerIds.find((id) => id > 9);
    const stranger = await api.getContact(bob.accountId, strangerId);
    const strangerFingerprint = fingerprintFromVcard(await api.makeVcard(bob.accountId, [strangerId]));
    const lookupStranger = await api.lookupContactIdByAddr(bob.accountId, carol.addr);
    report.evidence.unknownSender = {
      contactRequestChat: {
        chatId: requestChat.value.chatId,
        name: requestChat.value.info.name,
        isContactRequest: requestChat.value.info.isContactRequest,
        ms: requestChat.value.ms,
      },
      contact: { ...stranger, address: maskAddr(stranger.address), profileImage: null },
      fingerprintInBobDb: strangerFingerprint,
      carolOwnFingerprint: carol.fingerprint,
      lookupContactIdByAddr: lookupStranger,
      encryptionInfo: redactText(await api.getContactEncryptionInfo(bob.accountId, strangerId)),
    };
    report.check(
      "ID-23",
      "a message from an unknown sender creates a contact request keyed by the sender's key",
      requestChat.value.info.isContactRequest === true &&
        strangerFingerprint === carol.fingerprint &&
        stranger.authName === "Probe carol" &&
        lookupStranger === null,
      {
        isContactRequest: requestChat.value.info.isContactRequest,
        fingerprintMatchesSender: strangerFingerprint === carol.fingerprint,
        authName: stranger.authName,
        lookupContactIdByAddr: lookupStranger,
      }
    );

    // ID-24: quoting and forwarding that unknown sender's message
    const strangerMsg = await waitFor(async () => {
      const ids = await api.getMessageIds(bob.accountId, requestChat.value.chatId, false, false);
      for (const id of ids) {
        const msg = await api.getMessage(bob.accountId, id);
        if (msg.text === "hello from stranger") return msg;
      }
      return null;
    }, "bob has the stranger's message", 60000);
    const [replyId] = await api.miscSendMsg(
      bob.accountId,
      requestChat.value.chatId,
      "quoted reply to stranger",
      null,
      null,
      null,
      strangerMsg.value.id
    );
    const replyMsg = await api.getMessage(bob.accountId, replyId);
    const bobSelfChat = await api.createChatByContactId(bob.accountId, 1);
    await api.forwardMessages(bob.accountId, [strangerMsg.value.id], bobSelfChat);
    const bobSelfIds = await api.getMessageIds(bob.accountId, bobSelfChat, false, false);
    let forwardedStranger = null;
    for (const id of bobSelfIds) {
      const msg = await api.getMessage(bob.accountId, id);
      if (msg.isForwarded) forwardedStranger = msg;
    }
    report.evidence.strangerQuoteAndForward = {
      incomingFromId: strangerMsg.value.fromId,
      quote: replyMsg.quote,
      forwarded: forwardedStranger
        ? { id: forwardedStranger.id, fromId: forwardedStranger.fromId, isForwarded: forwardedStranger.isForwarded }
        : null,
    };
    report.check(
      "ID-24",
      "quote and forward of an unknown sender's message expose no portable sender identity",
      replyMsg.quote?.kind === "WithMessage" &&
        !/fingerprint|fromId/i.test(JSON.stringify(Object.keys(replyMsg.quote))) &&
        forwardedStranger?.fromId === 1 &&
        forwardedStranger?.isForwarded === true,
      {
        quoteKeys: replyMsg.quote ? Object.keys(replyMsg.quote).sort() : [],
        quoteAuthor: replyMsg.quote?.authorDisplayName,
        forwardedFromId: forwardedStranger?.fromId,
      }
    );
  }
}

// ---------------------------------------------------------------- main

async function main() {
  const report = new Report();
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "dc-identity-probe-"));
  report.evidence.tempDir = tempDir;
  console.log(`INFO temp account dir: ${tempDir}`);

  const dc = startDeltaChat(tempDir, { muteStdErr: true });
  const api = dc.rpc;
  let accountIds = [];
  let exitCode = 0;
  try {
    const systemInfo = await api.getSystemInfo();
    report.versions = {
      deltachat_core: systemInfo.deltachat_core_version,
      sqlite: systemInfo.sqlite_version,
      node: process.version,
      jsonrpc_client: packageVersion("@deltachat/jsonrpc-client"),
      stdio_rpc_server: packageVersion("@deltachat/stdio-rpc-server"),
    };
    report.check(
      "ID-01",
      "core, sqlite and npm package versions are the pinned 2.73.0 set",
      report.versions.deltachat_core === "v2.73.0" &&
        report.versions.jsonrpc_client === "2.73.0" &&
        report.versions.stdio_rpc_server === "2.73.0",
      report.versions
    );

    const offline = await offlinePhase(api, report);
    accountIds.push(
      offline.alice.accountId,
      offline.bob.accountId,
      offline.carol.accountId,
      offline.dave.accountId,
      offline.eve.accountId
    );

    if (OFFLINE) {
      report.skip("ID-16", "live relay accounts", "skipped via DC_PROBE_OFFLINE=1");
    } else {
      await livePhase(api, report, accountIds);
    }
  } catch (err) {
    report.fail("ID-99", "probe run completed", err?.stack ?? String(err));
  } finally {
    const counts = report.counts;
    report.cleanup.accountsRemoved = true;
    for (const id of new Set(accountIds)) {
      try {
        await api.removeAccount(id);
      } catch (err) {
        report.cleanup.accountsRemoved = false;
        console.log(`WARN could not remove account ${id}: ${err.message}`);
      }
    }
    try {
      dc.close();
    } catch {
      /* server already gone */
    }
    if (KEEP_DIR) {
      report.cleanup.tempDirRemoved = false;
    } else {
      try {
        rmSync(tempDir, { recursive: true, force: true });
        report.cleanup.tempDirRemoved = true;
      } catch {
        report.cleanup.tempDirRemoved = false;
      }
    }
    exitCode = counts.fail > 0 ? 1 : 0;
    console.log(`INFO checks: ${counts.pass} pass, ${counts.fail} fail, ${counts.skip} skip, ${counts.info} info`);
    console.log("--- IDENTITY PROBE JSON ---");
    console.log(JSON.stringify(report.toJSON(), null, 2));
    console.log("--- END IDENTITY PROBE JSON ---");
    console.log(exitCode === 0 ? "DONE: identity probe finished without failures" : "DONE: identity probe finished with FAILURES");
  }
  process.exit(exitCode);
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  main();
}
