#!/usr/bin/env node
/**
 * Empirical probe for Delta Chat 2.73.0 message boundaries.
 *
 * Runs against two disposable profiles (live chatmail relay by default) and
 * prints a single JSON document with PASS/FAIL/UNTESTED claims. When the live
 * relay is unavailable, or when --offline is passed, it falls back to
 * addPseudoTransport profiles and marks network-only claims UNTESTED.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { startDeltaChat } from "@deltachat/stdio-rpc-server";
import { C } from "@deltachat/jsonrpc-client";

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    if (arg === "--keep") out.keep = true;
    else if (arg === "--offline") out.offline = true;
    else if (arg === "--qr") out.useQr = true;
    else if (arg === "--verbose") out.verbose = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg.startsWith("--base-dir=")) out.baseDir = arg.slice("--base-dir=".length);
    else if (arg.startsWith("--relay=")) out.relay = arg.slice("--relay=".length);
    else if (arg.startsWith("--smtp-port=")) out.smtpPort = Number(arg.slice("--smtp-port=".length));
    else if (arg.startsWith("--timeout-ms=")) out.timeoutMs = Number(arg.slice("--timeout-ms=".length));
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`Usage: node probes/message-probe.mjs [options]

  --keep                 keep the temporary profiles after the run
  --offline              use addPseudoTransport instead of a chatmail relay
  --qr                   configure with addTransportFromQr (relay default port 465)
  --base-dir=PATH        use PATH/alice and PATH/bob (profiles are reused if configured)
  --relay=URL            chatmail relay account creation URL (default https://nine.testrun.org/new)
  --smtp-port=PORT       SMTP port for explicit transport config (default 587, STARTTLS)
  --timeout-ms=MS        per-wait timeout (default 45000)
  --verbose              write progress to stderr

Environment equivalents: PROBE_KEEP, PROBE_OFFLINE, PROBE_QR, PROBE_BASE_DIR,
PROBE_RELAY_URL, PROBE_SMTP_PORT, PROBE_TIMEOUT_MS.`);
  process.exit(0);
}

const config = {
  keep: args.keep ?? process.env.PROBE_KEEP === "1",
  offline: args.offline ?? process.env.PROBE_OFFLINE === "1",
  useQr: args.useQr ?? process.env.PROBE_QR === "1",
  baseDir: args.baseDir ?? process.env.PROBE_BASE_DIR ?? null,
  relay: args.relay ?? process.env.PROBE_RELAY_URL ?? "https://nine.testrun.org/new",
  smtpPort: args.smtpPort ?? Number(process.env.PROBE_SMTP_PORT ?? 587),
  timeoutMs: args.timeoutMs ?? Number(process.env.PROBE_TIMEOUT_MS ?? 45000),
  verbose: args.verbose ?? process.env.PROBE_VERBOSE === "1",
};

const startedAt = new Date().toISOString();
const t0 = Date.now();
const runSuffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;

/** @type {Array<{index:number,t:number,who:"A"|"B",accountId:number,event:any}>} */
const events = [];
const claims = [];

function logVerbose(...parts) {
  if (config.verbose) console.error(...parts);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms: ${label}`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function recordClaim(id, description, status, evidence) {
  claims.push({ id, description, status, evidence });
}

function checkClaim(id, description, condition, evidence) {
  recordClaim(id, description, condition ? "PASS" : "FAIL", evidence);
}

function untestedClaim(id, description, reason) {
  recordClaim(id, description, "UNTESTED", { reason });
}

function emptyMessageData(overrides = {}) {
  return {
    text: null,
    html: null,
    viewtype: null,
    file: null,
    filename: null,
    location: null,
    overrideSenderName: null,
    quotedMessageId: null,
    quotedText: null,
    ...overrides,
  };
}

function pickMessage(message) {
  if (!message) return null;
  const vcard = message.vcardContact
    ? {
        addr: message.vcardContact.addr,
        displayName: message.vcardContact.displayName,
        color: message.vcardContact.color,
        keyLength: message.vcardContact.key?.length ?? 0,
        keyPrefix: message.vcardContact.key?.slice(0, 16) ?? null,
        profileImage: message.vcardContact.profileImage,
        timestamp: message.vcardContact.timestamp,
      }
    : null;
  return {
    id: message.id,
    chatId: message.chatId,
    fromId: message.fromId,
    state: message.state,
    error: message.error,
    text: message.text,
    isInfo: message.isInfo,
    systemMessageType: message.systemMessageType,
    infoContactId: message.infoContactId,
    isEdited: message.isEdited,
    originalMsgId: message.originalMsgId,
    savedMessageId: message.savedMessageId,
    parentId: message.parentId,
    quote: message.quote,
    viewType: message.viewType,
    downloadState: message.downloadState,
    fileBytes: message.fileBytes,
    fileName: message.fileName,
    fileMime: message.fileMime,
    file: message.file ? path.basename(message.file) : null,
    vcardContact: vcard,
    sender: message.sender
      ? {
          id: message.sender.id,
          address: message.sender.address,
          authName: message.sender.authName,
          displayName: message.sender.displayName,
          name: message.sender.name,
        }
      : null,
  };
}

function pickFullChat(chat) {
  if (!chat) return null;
  return {
    id: chat.id,
    name: chat.name,
    chatType: chat.chatType,
    archived: chat.archived,
    pinned: chat.pinned,
    isMuted: chat.isMuted,
    isContactRequest: chat.isContactRequest,
    canSend: chat.canSend,
    isSelfTalk: chat.isSelfTalk,
    isDeviceChat: chat.isDeviceChat,
    contactIds: chat.contactIds,
    freshMessageCounter: chat.freshMessageCounter,
  };
}

const LOW_SIGNAL_EVENT_KINDS = new Set([
  "Info",
  "Warning",
  "ConnectivityChanged",
  "ImapConnected",
  "SmtpConnected",
  "ImapInboxIdle",
  "ImapMessageDeleted",
  "AccountsItemChanged",
  "AccountsChanged",
  "TransportsModified",
  "ConfigSynced",
]);

function summarizeEvents(since, { who = null, includeLowSignal = false } = {}) {
  return events
    .slice(since)
    .filter((entry) => (who ? entry.who === who : true))
    .filter((entry) => includeLowSignal || !LOW_SIGNAL_EVENT_KINDS.has(entry.event.kind))
    .map(({ t, who: w, event }) => ({ t, who: w, ...event }));
}

async function waitForEvent(predicate, { since = 0, timeoutMs = config.timeoutMs, label = "event" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (let i = since; i < events.length; i++) {
      if (predicate(events[i])) return events[i];
    }
    await sleep(60);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function waitForIncomingMessage({
  who,
  dc,
  accountId,
  chatId = null,
  verify = null,
  since = 0,
  timeoutMs = config.timeoutMs,
  label = "incoming message",
}) {
  const deadline = Date.now() + timeoutMs;
  const checked = new Set();
  while (Date.now() < deadline) {
    for (let i = since; i < events.length; i++) {
      const entry = events[i];
      if (entry.who !== who || entry.event.kind !== "IncomingMsg") continue;
      if (chatId !== null && entry.event.chatId !== chatId) continue;
      const key = `${i}:${entry.event.msgId}`;
      if (checked.has(key)) continue;
      try {
        const message = await dc.rpc.getMessage(accountId, entry.event.msgId);
        if (!verify || (await verify(message, entry))) return { entry, message };
        checked.add(key);
      } catch {
        // The message may be mid-deletion; retry until timeout.
      }
    }
    await sleep(75);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function waitForMessageState(dc, accountId, msgId, predicate, { timeoutMs = config.timeoutMs, label = "message state" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      last = await dc.rpc.getMessage(accountId, msgId);
      if (predicate(last)) return last;
    } catch (err) {
      lastErr = err;
    }
    await sleep(100);
  }
  throw new Error(`timeout waiting for ${label}: ${lastErr?.message ?? JSON.stringify(pickMessage(last))}`);
}

async function listChatMessages(dc, accountId, chatId) {
  const ids = await dc.rpc.getMessageIds(accountId, chatId, false, false);
  const messages = [];
  for (const id of ids) {
    try {
      messages.push(await dc.rpc.getMessage(accountId, id));
    } catch (err) {
      messages.push({ id, loadError: err.message });
    }
  }
  return { ids, messages };
}

async function getChatFlags(dc, accountId) {
  const out = {};
  for (const flags of [0, 1, 2, 3]) {
    out[flags] = await dc.rpc.getChatlistEntries(accountId, flags, null, null);
  }
  return out;
}

function sortedUnique(values) {
  return [...new Set(values)].sort((a, b) => a - b);
}

function sameArray(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

async function fullScan(dc, accountId) {
  const unarchived = await dc.rpc.getChatlistEntries(accountId, 2, null, null);
  const archived = await dc.rpc.getChatlistEntries(accountId, 1, null, null);
  const chatIds = sortedUnique([...unarchived, ...archived]).filter((id) => id > C.DC_CHAT_ID_LAST_SPECIAL);
  const chats = [];
  let totalMessageIds = 0;
  for (const chatId of chatIds) {
    const full = await dc.rpc.getFullChatById(accountId, chatId);
    const messageIds = await dc.rpc.getMessageIds(accountId, chatId, false, false);
    totalMessageIds += messageIds.length;
    chats.push({ id: chatId, full: pickFullChat(full), messageIds });
  }
  return {
    chatIds,
    chats,
    cost: {
      chatlistCalls: 2,
      chatCount: chatIds.length,
      rpcCalls: 2 + chatIds.length * 2,
      totalMessageIds,
      notes:
        "getChatlistEntries flags 2 (unarchived, no archive-link pseudo entry) + flags 1 (archived); " +
        "one getFullChatById and one getMessageIds per chat; no pagination; excludes hidden=1 messages " +
        "and blocked chats (blocked=1); includes saved-messages and device chats (id > 9).",
    },
  };
}

function attachEvents(who, dc) {
  dc.on("ALL", (accountId, event) => {
    events.push({ index: events.length, t: Date.now() - t0, who, accountId, event });
  });
}

async function getOrCreateAccount(dc) {
  const existing = await dc.rpc.getAllAccounts();
  if (existing.length > 0) return existing[0].id;
  return dc.rpc.addAccount();
}

async function configureViaRelay(dc, accountId, relayUrl, { useQr, smtpPort }) {
  if (useQr) {
    await withTimeout(dc.rpc.addTransportFromQr(accountId, `DCACCOUNT:${relayUrl}`), 60000, "addTransportFromQr");
    return;
  }

  const relay = new URL(relayUrl);
  const response = await fetch(relayUrl, { method: "POST" });
  if (!response.ok) throw new Error(`relay account creation returned HTTP ${response.status}`);
  const credentials = await response.json();
  if (!credentials.email || !credentials.password) {
    throw new Error("relay account creation response did not include email/password");
  }
  const host = relay.hostname;
  await withTimeout(
    dc.rpc.addOrUpdateTransport(accountId, {
      addr: credentials.email,
      password: credentials.password,
      imapServer: host,
      imapPort: 993,
      imapFolder: null,
      imapSecurity: "ssl",
      imapUser: null,
      smtpServer: host,
      smtpPort,
      smtpSecurity: "starttls",
      smtpUser: null,
      smtpPassword: null,
      certificateChecks: "strict",
    }),
    60000,
    "addOrUpdateTransport",
  );
}

async function setupProfile(dc, accountLabel, displayName, { forceOffline, useRelay }) {
  const accountId = await getOrCreateAccount(dc);
  const alreadyConfigured = await dc.rpc.isConfigured(accountId);
  const setupEventStart = events.length;
  if (!alreadyConfigured) {
    try {
      if (forceOffline || !useRelay) {
        await dc.rpc.addPseudoTransport(accountId, `${accountLabel}@localhost`);
      } else {
        await configureViaRelay(dc, accountId, config.relay, { useQr: config.useQr, smtpPort: config.smtpPort });
      }
    } catch (err) {
      if (forceOffline || !useRelay) throw err;
      logVerbose(`live configuration failed for ${accountLabel}, using pseudo transport:`, err.message);
      if (!(await dc.rpc.isConfigured(accountId))) {
        await dc.rpc.addPseudoTransport(accountId, `${accountLabel}@localhost`);
      }
    }
  }
  await dc.rpc.setConfig(accountId, "displayname", displayName);
  const transports = await dc.rpc.listTransports(accountId);
  const usedPseudo = transports.length > 0 && !transports[0].imapServer && !transports[0].smtpServer;
  await dc.rpc.startIo(accountId);
  return {
    accountId,
    addr: transports[0]?.addr,
    alreadyConfigured,
    usedPseudo,
    setupEventStart,
  };
}

async function findSingleChat(dc, accountId, otherAddr) {
  const contacts = await dc.rpc.getContacts(accountId, 0, null);
  const contact = contacts.find((c) => c.address === otherAddr);
  if (!contact) return null;
  const chatId = await dc.rpc.getChatIdByContactId(accountId, contact.id);
  if (!chatId) return null;
  const full = await dc.rpc.getFullChatById(accountId, chatId);
  if (full.chatType === "Single" && full.canSend && !full.isContactRequest) {
    return { chatId, contactId: contact.id, full };
  }
  return null;
}

async function establishContact(A, B, accountA, accountB, addrA, addrB) {
  const existingA = await findSingleChat(A, accountA, addrB);
  const existingB = await findSingleChat(B, accountB, addrA);
  if (existingA && existingB) {
    return {
      chatA: existingA.chatId,
      chatB: existingB.chatId,
      contactIdOnA: existingA.contactId,
      contactIdOnB: existingB.contactId,
      via: "reused-existing-single-chat",
      events: [],
    };
  }

  const since = events.length;
  const qr = await A.rpc.getChatSecurejoinQrCode(accountA, null);
  const returnedChatB = await B.rpc.secureJoin(accountB, qr);
  const inviter = await waitForEvent(
    (entry) => entry.who === "A" && entry.event.kind === "SecurejoinInviterProgress" && entry.event.progress === 1000,
    { since, timeoutMs: 60000, label: "SecurejoinInviterProgress 1000" },
  );
  const joiner = await waitForEvent(
    (entry) => entry.who === "B" && entry.event.kind === "SecurejoinJoinerProgress" && entry.event.progress === 1000,
    { since, timeoutMs: 60000, label: "SecurejoinJoinerProgress 1000" },
  );
  await sleep(500);

  const chatA = inviter.event.chatId || (await findSingleChat(A, accountA, addrB))?.chatId;
  const chatB = returnedChatB || joiner.event.chatId || (await findSingleChat(B, accountB, addrA))?.chatId;
  const fullA = await A.rpc.getFullChatById(accountA, chatA);
  const fullB = await B.rpc.getFullChatById(accountB, chatB);
  return {
    chatA,
    chatB,
    contactIdOnA: inviter.event.contactId ?? (await findSingleChat(A, accountA, addrB))?.contactId,
    contactIdOnB: joiner.event.contactId ?? (await findSingleChat(B, accountB, addrA))?.contactId,
    via: "securejoin",
    events: summarizeEvents(since),
    fullA: pickFullChat(fullA),
    fullB: pickFullChat(fullB),
    inviterEvent: inviter.event,
    joinerEvent: joiner.event,
  };
}

function getInstalledVersion(packageName) {
  try {
    const pkgPath = new URL(`../node_modules/${packageName}/package.json`, import.meta.url);
    return JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;
  } catch {
    return null;
  }
}

async function runOfflineChecks(B, accountB, baseDir) {
  const offlineReason = "offline-pseudo mode (live relay unavailable or --offline): no transport, no inbound/outbound network events";
  await B.rpc.setConfig(accountB, "download_limit", "1024");
  const setValue = await B.rpc.getConfig(accountB, "download_limit");
  await B.rpc.setConfig(accountB, "download_limit", "0");
  const resetValue = await B.rpc.getConfig(accountB, "download_limit");
  checkClaim(
    "config-download-limit-setter",
    "download_limit can be safely set/reset as a decimal byte string",
    setValue === "1024" && resetValue === "0",
    { setValue, resetValue },
  );

  const contactId = await B.rpc.createContact(accountB, `offline-peer-${runSuffix}@localhost`, "offline-peer");
  const chatId = await B.rpc.createChatByContactId(accountB, contactId);
  const since = events.length;
  await B.rpc.setChatMuteDuration(accountB, chatId, { kind: "Forever" });
  const muteEvent = await waitForEvent((entry) => entry.who === "B" && entry.event.kind === "ChatModified" && entry.event.chatId === chatId, { since, label: "offline ChatModified" });
  const flagsMuted = await getChatFlags(B, accountB);
  await B.rpc.setChatVisibility(accountB, chatId, "Archived");
  const flagsArchived = await getChatFlags(B, accountB);
  await B.rpc.setChatVisibility(accountB, chatId, "Normal");
  await B.rpc.setChatMuteDuration(accountB, chatId, { kind: "NotMuted" });
  const scan = await fullScan(B, accountB);

  const mutedIncluded = flagsMuted[0].includes(chatId) && flagsMuted[2].includes(chatId);
  const archivedIncluded = flagsArchived[1].includes(chatId) && flagsArchived[3].includes(chatId);
  const archivedHiddenFrom0 = !flagsArchived[0].includes(chatId) && flagsArchived[0].includes(C.DC_CHAT_ID_ARCHIVED_LINK);
  const archivedHiddenFrom2 = !flagsArchived[2].includes(chatId) && !flagsArchived[2].includes(C.DC_CHAT_ID_ARCHIVED_LINK);
  const scanIncludes = scan.chatIds.includes(chatId);
  checkClaim(
    "scan-flags-muted-and-archived",
    "getChatlistEntries flags 0/2 include muted chats, flags 1/3 return archived chats, flags 0 adds ARCHIVED_LINK=6, flags 2 suppresses it",
    mutedIncluded && archivedIncluded && archivedHiddenFrom0 && archivedHiddenFrom2 && scanIncludes,
    { chatId, flagsMuted, flagsArchived, muteEvent: muteEvent.event, scan: { chatIds: scan.chatIds, cost: scan.cost } },
  );

  const sendError = await B.rpc.sendMsg(accountB, chatId, emptyMessageData({ text: "offline-key-missing" })).then(
    () => null,
    (err) => err.message,
  );
  checkClaim(
    "offline-pseudo-limits",
    "offline pseudo transport can prove config and scan flags but cannot produce network message events",
    sendError !== null && sendError.toLowerCase().includes("key"),
    { sendError, note: "contact has no key, so sendMsg fails locally; no IncomingMsg/MsgDelivered/MsgFailed/partial-download events are possible without a transport" },
  );

  const liveOnly = [
    ["securejoin-events", "SecureJoin handshake events and established chats"],
    ["incoming-event-basics", "Inbound IncomingMsg/MsgsChanged/IncomingMsgBunch event order for a text message"],
    ["outbound-text-state", "sendMsg returns local ID, OutPending -> OutDelivered, fromId SELF=1, MsgDelivered event"],
    ["native-quote-parentid", "Native quoted reply parentId/quote resolution on sender and recipient"],
    ["implicit-inreplyto-parentid", "Follow-up without quote gets parentId from In-Reply-To but quote is null"],
    ["edit-isEdited-originalMsgId", "Edit updates text/isEdited in place and originalMsgId stays null"],
    ["file-small-send", "copyToBlobDir + filename small file send/receive"],
    ["partial-download-states", "Partial download Available/InProgress/Done and fileBytes"],
    ["system-info-messages", "isInfo/systemMessageType/infoContactId system messages"],
    ["vcard-contact-message", "Vcard message surfaces vcardContact; SecureJoin handshake does not"],
    ["bounded-full-scan", "Bounded full scan includes archived, muted, and contact request chats"],
    ["scan-contact-request", "Contact request chat is in flags 0/2 and bounded full scan; acceptChat emits ChatModified"],
    ["msgfailed-and-error", "MsgFailed event and Message.error field on local send failure"],
    ["disconnected-io", "stopIo keeps OutPending until startIo delivers; isSendingFinished false while pending"],
  ];
  for (const [id, description] of liveOnly) untestedClaim(id, description, offlineReason);
  return { offlineReason };
}

async function main() {
  const baseDir = config.baseDir || fs.mkdtempSync(path.join(os.tmpdir(), "pi-dc-message-probe-"));
  const dirA = path.join(baseDir, "alice");
  const dirB = path.join(baseDir, "bob");
  fs.mkdirSync(baseDir, { recursive: true });
  logVerbose("baseDir:", baseDir);

  let A = null;
  let B = null;
  let cleanupDone = false;

  try {
    A = startDeltaChat(dirA, { muteStdErr: true });
    B = startDeltaChat(dirB, { muteStdErr: true });
    attachEvents("A", A);
    attachEvents("B", B);

    const setupA = await setupProfile(A, "alice", "probe-alice", { forceOffline: config.offline, useRelay: !config.offline });
    const setupB = await setupProfile(B, "bob", "probe-bob", { forceOffline: config.offline, useRelay: !config.offline });
    const accountA = setupA.accountId;
    const accountB = setupB.accountId;
    const addrA = setupA.addr;
    const addrB = setupB.addr;
    const offlineMode = config.offline || setupA.usedPseudo || setupB.usedPseudo;
    const freshProfiles = !setupA.alreadyConfigured && !setupB.alreadyConfigured;
    await sleep(300);

    // Pinned versions and core version observed from getInfo().
    const infoA = await A.rpc.getInfo(accountA);
    const jsonrpcVersion = getInstalledVersion("@deltachat/jsonrpc-client");
    const serverVersion = getInstalledVersion("@deltachat/stdio-rpc-server");
    checkClaim(
      "versions-pinned",
      "pinned JSON-RPC client/server are 2.73.0 and core reports v2.73.0",
      jsonrpcVersion === "2.73.0" && serverVersion === "2.73.0" && infoA.deltachat_core_version === "v2.73.0",
      {
        jsonrpcClient: jsonrpcVersion,
        stdioRpcServer: serverVersion,
        core: infoA.deltachat_core_version,
        node: process.version,
        relay: offlineMode ? (setupA.usedPseudo ? "pseudo" : config.relay) : config.relay,
      },
    );

    const configKeys = ["download_limit", "media_quality", "delete_device_after", "mdns_enabled", "bcc_self", "sync_msgs", "bot", "displayname"];
    const defaultsB = await B.rpc.batchGetConfig(accountB, configKeys);
    const blobDirA = await A.rpc.getBlobDir(accountA);
    checkClaim(
      "config-download-keys-defaults",
      "download-related config keys expose documented defaults via batchGetConfig/getInfo",
      defaultsB.download_limit === "0" && defaultsB.media_quality === "0" && defaultsB.delete_device_after === "0" && infoA.download_limit === "0" && typeof blobDirA === "string",
      {
        batchGetConfig: defaultsB,
        getInfo: {
          download_limit: infoA.download_limit,
          media_quality: infoA.media_quality,
          delete_device_after: infoA.delete_device_after,
          mdns_enabled: infoA.mdns_enabled,
          bcc_self: infoA.bcc_self,
          sync_msgs: infoA.sync_msgs,
          bot: infoA.bot,
        },
        blobDirA,
      },
    );

    // ConfigureProgress evidence (fresh live configuration only).
    const configureProgressEventsB = events
      .filter((entry) => entry.who === "B" && entry.event.kind === "ConfigureProgress")
      .map((entry) => ({ t: entry.t, ...entry.event }));
    if (offlineMode) {
      untestedClaim("configure-progress-events", "ConfigureProgress events during live relay configuration", "pseudo transport or reused profile; no live configure() call");
    } else if (!freshProfiles) {
      untestedClaim("configure-progress-events", "ConfigureProgress events during live relay configuration", "profiles were reused; configure() not called in this run");
    } else {
      const rawSetupBEvents = events
        .slice(setupB.setupEventStart)
        .filter((entry) => entry.who === "B")
        .map((entry) => entry.event);
      const progressValues = configureProgressEventsB.map((event) => event.progress);
      const relatedSetupKinds = ["ImapConnected", "SmtpConnected", "TransportsModified", "AccountsItemChanged", "MsgsChanged"];
      checkClaim(
        "configure-progress-events",
        "addOrUpdateTransport emits ConfigureProgress (intermediate values and 1000) plus ImapConnected/SmtpConnected/TransportsModified",
        progressValues.includes(1000) && progressValues.some((p) => p > 0 && p < 1000),
        {
          progressValues,
          commentValues: configureProgressEventsB.map((event) => event.comment),
          relatedEvents: rawSetupBEvents
            .filter((event) => relatedSetupKinds.includes(event.kind))
            .map((event) => ({ kind: event.kind, msg: event.msg, chatId: event.chatId, msgId: event.msgId })),
          observedSetupKinds: [...new Set(rawSetupBEvents.map((event) => event.kind))].filter((kind) => !["Info", "Warning", "ConnectivityChanged"].includes(kind)),
          configurationPath: config.useQr ? "addTransportFromQr(DCACCOUNT:...)" : "HTTP POST relay /new + addOrUpdateTransport (SMTP STARTTLS port from --smtp-port)",
        },
      );
    }

    if (offlineMode) {
      await runOfflineChecks(B, accountB, baseDir);
    } else {
      // SecureJoin creates the key contacts in a chatmail profile.
      const contact = await establishContact(A, B, accountA, accountB, addrA, addrB);
      const chatA = contact.chatA;
      const chatB = contact.chatB;
      const contactIdOnA = contact.contactIdOnA;
      const contactIdOnB = contact.contactIdOnB;

      if (contact.via === "securejoin") {
        const joinerProgress = events
          .filter((entry) => entry.who === "B" && entry.event.kind === "SecurejoinJoinerProgress")
          .map((entry) => entry.event.progress);
        const inviterEvent = contact.inviterEvent;
        const joinerEvent = contact.joinerEvent;
        checkClaim(
          "securejoin-events",
          "SecureJoin handshake emits Inviter/Joiner progress events, ChatModified/ContactsChanged, and establishes sendable chats",
          inviterEvent?.progress === 1000 && joinerEvent?.progress === 1000 && joinerProgress.includes(400) && contact.fullA?.canSend === true && contact.fullB?.canSend === true && contact.fullA?.isContactRequest === false,
          {
            via: contact.via,
            inviterEvent,
            joinerEvent,
            joinerProgress,
            chatA,
            chatB,
            fullA: contact.fullA,
            fullB: contact.fullB,
            eventKinds: [...new Set(contact.events.map((event) => event.kind))],
            events: contact.events.filter((event) => ["SecurejoinInviterProgress", "SecurejoinJoinerProgress", "ContactsChanged", "ChatModified", "MsgDelivered", "IncomingMsgBunch", "MsgDeleted", "MsgsChanged", "IncomingMsg"].includes(event.kind)),
          },
        );
      } else {
        untestedClaim("securejoin-events", "SecureJoin handshake events and established chats", `reused existing chat (${contact.via})`);
      }

      const initialA = await listChatMessages(A, accountA, chatA);
      const initialB = await listChatMessages(B, accountB, chatB);
      const allInitial = [...initialA.messages, ...initialB.messages];
      const infoA = initialA.messages.find((m) => m.isInfo && m.systemMessageType === "ChatE2ee");
      const infoB = initialB.messages.find((m) => m.isInfo && m.systemMessageType === "ChatE2ee");
      checkClaim(
        "securejoin-no-visible-vcard-message",
        "SecureJoin handshake messages are not visible via getMessageIds and carry no vcardContact; visible initial message is ChatE2ee info with infoContactId=null",
        infoA?.isInfo === true &&
          infoA?.systemMessageType === "ChatE2ee" &&
          infoA?.infoContactId === null &&
          infoB?.isInfo === true &&
          infoB?.systemMessageType === "ChatE2ee" &&
          allInitial.every((m) => !m.vcardContact) &&
          allInitial.every((m) => m.systemMessageType !== "SecurejoinMessage"),
        {
          initialMessageIdsA: initialA.ids,
          initialMessageIdsB: initialB.ids,
          chatE2eeAtA: pickMessage(infoA),
          chatE2eeAtB: pickMessage(infoB),
          visibleTypes: allInitial.map((m) => ({ viewType: m.viewType, isInfo: m.isInfo, systemMessageType: m.systemMessageType, vcardContact: logVcardPresence(m.vcardContact) })),
        },
      );

      // 1) Plain text A -> B: event order and fields.
      const pTextStart = events.length;
      const text = `hello-probe-${runSuffix}`;
      const textId = await A.rpc.sendMsg(accountA, chatA, emptyMessageData({ text }));
      const textImmediateA = await A.rpc.getMessage(accountA, textId);
      await waitForEvent((entry) => entry.who === "A" && entry.event.kind === "MsgDelivered" && entry.event.msgId === textId, { since: pTextStart, label: "MsgDelivered for text" });
      const incomingText = await waitForIncomingMessage({
        who: "B",
        dc: B,
        accountId: accountB,
        chatId: chatB,
        verify: (message) => message.text === text,
        since: pTextStart,
        label: "IncomingMsg for text",
      });
      await sleep(600);
      const textDeliveredA = await A.rpc.getMessage(accountA, textId);
      const textB = await B.rpc.getMessage(accountB, incomingText.message.id);
      const bobTextMsgId = textB.id;
      const textEventsA = summarizeEvents(pTextStart, { who: "A" });
      const textEventsB = summarizeEvents(pTextStart, { who: "B" });

      const aMsgsChangedIndex = textEventsA.findIndex((event) => event.kind === "MsgsChanged" && event.msgId === textId);
      const aDeliveredIndex = textEventsA.findIndex((event) => event.kind === "MsgDelivered" && event.msgId === textId);
      const bIncomingIndex = textEventsB.findIndex((event) => event.kind === "IncomingMsg" && event.msgId === bobTextMsgId);
      const bBunchIndex = textEventsB.findIndex((event) => event.kind === "IncomingMsgBunch");
      const bHasMsgsChangedForIncoming = textEventsB.some((event) => event.kind === "MsgsChanged" && event.msgId === bobTextMsgId);

      checkClaim(
        "outbound-text-state",
        "sendMsg returns the local message ID; state starts OutPending(20), becomes OutDelivered(26) after MsgDelivered; fromId is SELF(1) on sender",
        textId === textImmediateA.id &&
          textImmediateA.state === C.DC_STATE_OUT_PENDING &&
          textImmediateA.fromId === C.DC_CONTACT_ID_SELF &&
          textDeliveredA.state === C.DC_STATE_OUT_DELIVERED &&
          textDeliveredA.error === null &&
          textDeliveredA.fromId === C.DC_CONTACT_ID_SELF &&
          aMsgsChangedIndex >= 0 &&
          aDeliveredIndex >= 0 &&
          aMsgsChangedIndex < aDeliveredIndex,
        {
          returnedId: textId,
          immediate: pickMessage(textImmediateA),
          delivered: pickMessage(textDeliveredA),
          constants: { SELF: C.DC_CONTACT_ID_SELF, OutPending: C.DC_STATE_OUT_PENDING, OutDelivered: C.DC_STATE_OUT_DELIVERED },
          eventOrder: textEventsA.map((event) => ({ t: event.t, kind: event.kind, chatId: event.chatId, msgId: event.msgId })),
        },
      );

      checkClaim(
        "incoming-event-basics",
        "Fresh inbound text emits IncomingMsg (not MsgsChanged for that msgId) followed by IncomingMsgBunch; recipient state is InFresh(10) and fromId is the contact ID",
        incomingText.entry.event.chatId === chatB &&
          incomingText.entry.event.msgId === bobTextMsgId &&
          bIncomingIndex >= 0 &&
          bBunchIndex >= 0 &&
          bIncomingIndex < bBunchIndex &&
          !bHasMsgsChangedForIncoming &&
          textB.fromId === contactIdOnB &&
          textB.fromId !== C.DC_CONTACT_ID_SELF &&
          textB.state === C.DC_STATE_IN_FRESH &&
          textB.downloadState === "Done" &&
          textB.error === null,
        {
          incomingEvent: incomingText.entry.event,
          message: pickMessage(textB),
          contactIdOnB,
          events: textEventsB,
          hasMsgsChangedForIncomingMsgId: bHasMsgsChangedForIncoming,
        },
      );

      // 2) Bob sends text, Alice replies with native quote (quotedMessageId).
      const pBobStart = events.length;
      const bobText = `reply-from-bob-${runSuffix}`;
      const bobLocalId = await B.rpc.sendMsg(accountB, chatB, emptyMessageData({ text: bobText }));
      await waitForEvent((entry) => entry.who === "B" && entry.event.kind === "MsgDelivered" && entry.event.msgId === bobLocalId, { since: pBobStart, label: "MsgDelivered for bob text" });
      const bobIncomingAtA = await waitForIncomingMessage({
        who: "A",
        dc: A,
        accountId: accountA,
        chatId: chatA,
        verify: (message) => message.text === bobText,
        since: pBobStart,
        label: "IncomingMsg for bob text",
      });
      const bobMsgIdAtA = bobIncomingAtA.message.id;

      const pQuoteStart = events.length;
      const quoteText = `quoted-reply-${runSuffix}`;
      const quoteId = await A.rpc.sendMsg(accountA, chatA, emptyMessageData({ text: quoteText, quotedMessageId: bobMsgIdAtA }));
      const quoteImmediateA = await A.rpc.getMessage(accountA, quoteId);
      await waitForEvent((entry) => entry.who === "A" && entry.event.kind === "MsgDelivered" && entry.event.msgId === quoteId, { since: pQuoteStart, label: "MsgDelivered for quote" });
      const quoteIncomingAtB = await waitForIncomingMessage({
        who: "B",
        dc: B,
        accountId: accountB,
        chatId: chatB,
        verify: (message) => message.text === quoteText,
        since: pQuoteStart,
        label: "IncomingMsg for quote",
      });
      await sleep(400);
      const quoteAtA = await A.rpc.getMessage(accountA, quoteId);
      const quoteAtB = await B.rpc.getMessage(accountB, quoteIncomingAtB.message.id);

      checkClaim(
        "native-quote-parentid",
        "quotedMessageId sets quote.kind=WithMessage and resolves parentId/quote.messageId to the parent message local ID on both sender and recipient",
        quoteImmediateA.state === C.DC_STATE_OUT_PENDING &&
          quoteAtA.parentId === bobMsgIdAtA &&
          quoteAtA.quote?.kind === "WithMessage" &&
          quoteAtA.quote?.messageId === bobMsgIdAtA &&
          quoteAtA.quote?.text === bobText &&
          quoteAtB.parentId === bobLocalId &&
          quoteAtB.quote?.kind === "WithMessage" &&
          quoteAtB.quote?.messageId === bobLocalId &&
          quoteAtB.quote?.text === bobText &&
          quoteAtB.quote?.chatId === chatB,
        {
          parentLocalIdOnA: bobMsgIdAtA,
          parentLocalIdOnB: bobLocalId,
          immediateAtA: pickMessage(quoteImmediateA),
          atA: pickMessage(quoteAtA),
          atB: pickMessage(quoteAtB),
        },
      );

      // 2b) A plain follow-up without quotedMessageId still gets parentId from automatic In-Reply-To threading.
      const pFollowStart = events.length;
      const followText = `followup-no-quote-${runSuffix}`;
      const followId = await A.rpc.sendMsg(accountA, chatA, emptyMessageData({ text: followText }));
      await waitForEvent((entry) => entry.who === "A" && entry.event.kind === "MsgDelivered" && entry.event.msgId === followId, { since: pFollowStart, label: "MsgDelivered for followup" });
      const followIncomingB = await waitForIncomingMessage({
        who: "B",
        dc: B,
        accountId: accountB,
        chatId: chatB,
        verify: (message) => message.text === followText,
        since: pFollowStart,
        label: "IncomingMsg for followup",
      });
      await sleep(300);
      const followAtA = await A.rpc.getMessage(accountA, followId);
      const followAtB = await B.rpc.getMessage(accountB, followIncomingB.message.id);
      checkClaim(
        "implicit-inreplyto-parentid",
        "A follow-up without quotedMessageId has quote=null but parentId set by automatic In-Reply-To threading to the previous chat message",
        followAtA.quote === null &&
          followAtA.parentId === quoteId &&
          followAtB.quote === null &&
          followAtB.parentId === quoteAtB.id,
        {
          atA: pickMessage(followAtA),
          atB: pickMessage(followAtB),
          expectedParentAtA: quoteId,
          expectedParentAtB: quoteAtB.id,
        },
      );

      // 3) Edit own message: MsgsChanged for original message; isEdited true; originalMsgId stays null.
      const pEditStart = events.length;
      const editedText = `hello-edited-${runSuffix}`;
      await A.rpc.sendEditRequest(accountA, textId, editedText);
      const editEventAtB = await waitForEvent(
        (entry) => entry.who === "B" && entry.event.kind === "MsgsChanged" && entry.event.chatId === chatB && entry.event.msgId === bobTextMsgId,
        { since: pEditStart, label: "MsgsChanged for edit at B" },
      );
      await sleep(400);
      const editedAtA = await A.rpc.getMessage(accountA, textId);
      const editedAtB = await B.rpc.getMessage(accountB, bobTextMsgId);
      const editEventsA = summarizeEvents(pEditStart, { who: "A" });
      const editEventsB = summarizeEvents(pEditStart, { who: "B" });
      checkClaim(
        "edit-isEdited-originalMsgId",
        "sendEditRequest updates text and isEdited=true in place on both sides, emits MsgsChanged for the original msgId (no IncomingMsg), and originalMsgId remains null",
        editedAtA.text === editedText &&
          editedAtA.isEdited === true &&
          editedAtA.originalMsgId === null &&
          editedAtB.text === editedText &&
          editedAtB.isEdited === true &&
          editedAtB.originalMsgId === null &&
          editEventAtB.event.msgId === bobTextMsgId &&
          !editEventsB.some((event) => event.kind === "IncomingMsg"),
        {
          atA: pickMessage(editedAtA),
          atB: pickMessage(editedAtB),
          editEventAtB: editEventAtB.event,
          eventsAtA: editEventsA,
          eventsAtB: editEventsB,
          note: "originalMsgId is the Saved Messages starred column (get_original_msg_id), not the edit parent; edits carry no originalMsgId on the original message",
        },
      );

      // 4) Small file via copyToBlobDir + filename.
      const smallPath = path.join(baseDir, "probe-small.txt");
      const smallContent = `small probe content ${runSuffix}\n`;
      fs.writeFileSync(smallPath, smallContent);
      const smallBlob = await A.rpc.copyToBlobDir(accountA, smallPath);
      const pSmallStart = events.length;
      const smallId = await A.rpc.sendMsg(accountA, chatA, emptyMessageData({ file: smallBlob, filename: "probe-small.txt" }));
      const smallImmediateA = await A.rpc.getMessage(accountA, smallId);
      await waitForEvent((entry) => entry.who === "A" && entry.event.kind === "MsgDelivered" && entry.event.msgId === smallId, { since: pSmallStart, label: "MsgDelivered for small file" });
      const smallIncomingB = await waitForIncomingMessage({
        who: "B",
        dc: B,
        accountId: accountB,
        chatId: chatB,
        verify: (message) => message.fileName === "probe-small.txt" && message.viewType === "File",
        since: pSmallStart,
        label: "IncomingMsg for small file",
      });
      await sleep(300);
      const smallAtA = await A.rpc.getMessage(accountA, smallId);
      const smallAtB = await B.rpc.getMessage(accountB, smallIncomingB.message.id);
      checkClaim(
        "file-small-send",
        "copyToBlobDir + filename sends a File message; recipient gets DownloadState Done, same fileBytes/fileName/MIME",
        path.dirname(smallBlob) === blobDirA &&
          smallImmediateA.state === C.DC_STATE_OUT_PENDING &&
          smallAtA.viewType === "File" &&
          smallAtA.fileBytes === Buffer.byteLength(smallContent) &&
          smallAtA.fileName === "probe-small.txt" &&
          smallAtB.viewType === "File" &&
          smallAtB.downloadState === "Done" &&
          smallAtB.fileBytes === Buffer.byteLength(smallContent) &&
          smallAtB.fileName === "probe-small.txt" &&
          smallAtB.fileMime === "text/plain" &&
          typeof smallAtB.file === "string",
        {
          copiedBlobPathInBlobDir: path.dirname(smallBlob) === blobDirA,
          senderImmediate: pickMessage(smallImmediateA),
          sender: pickMessage(smallAtA),
          recipient: pickMessage(smallAtB),
        },
      );

      // 5) Large file -> Pre/Post message; receiver with small download_limit sees Available, then explicit download.
      await B.rpc.setConfig(accountB, "download_limit", "1000");
      const limitSet = await B.rpc.getConfig(accountB, "download_limit");
      const largePath = path.join(baseDir, "probe-large.bin");
      const largeBytes = 200000;
      fs.writeFileSync(largePath, Buffer.alloc(largeBytes, 0x5a));
      const largeBlob = await A.rpc.copyToBlobDir(accountA, largePath);
      const pLargeStart = events.length;
      const largeId = await A.rpc.sendMsg(accountA, chatA, emptyMessageData({ file: largeBlob, filename: "probe-large.bin" }));
      const largeImmediateA = await A.rpc.getMessage(accountA, largeId);
      await waitForEvent((entry) => entry.who === "A" && entry.event.kind === "MsgDelivered" && entry.event.msgId === largeId, { since: pLargeStart, label: "MsgDelivered for large file" });
      const largePreIncoming = await waitForIncomingMessage({
        who: "B",
        dc: B,
        accountId: accountB,
        chatId: chatB,
        verify: (message) => message.fileName === "probe-large.bin" && message.downloadState === "Available",
        since: pLargeStart,
        label: "Available pre-message at B",
      });
      await sleep(1200);
      const largePreB = await B.rpc.getMessage(accountB, largePreIncoming.message.id);
      const largeEventsA = summarizeEvents(pLargeStart, { who: "A" });
      const largeEventsB = summarizeEvents(pLargeStart, { who: "B" });
      const smtpSentForLarge = largeEventsA.filter((event) => event.kind === "SmtpMessageSent").length;

      const pDownloadStart = events.length;
      await B.rpc.downloadFullMessage(accountB, largePreB.id);
      let afterDownloadCall = null;
      try {
        afterDownloadCall = await B.rpc.getMessage(accountB, largePreB.id);
      } catch (err) {
        afterDownloadCall = { error: err.message };
      }
      const doneB = await waitForMessageState(B, accountB, largePreB.id, (message) => message.downloadState === "Done", { label: "partial download Done" });
      await sleep(500);
      const downloadEventsB = summarizeEvents(pDownloadStart, { who: "B" });
      const msgsChangedForDownload = downloadEventsB.filter((event) => event.kind === "MsgsChanged" && event.msgId === largePreB.id);
      const observedInProgress = afterDownloadCall?.downloadState === "InProgress" || msgsChangedForDownload.length >= 2;

      checkClaim(
        "partial-download-states",
        "Large encrypted attachment splits into pre/post; with download_limit < attachment, pre-message is Available with fileBytes and file=null; downloadFullMessage transitions InProgress -> Done emitting MsgsChanged",
        largeImmediateA.state === C.DC_STATE_OUT_PENDING &&
          smtpSentForLarge >= 2 &&
          largePreB.downloadState === "Available" &&
          largePreB.viewType === "Text" &&
          largePreB.fileBytes === largeBytes &&
          largePreB.fileName === "probe-large.bin" &&
          largePreB.file === null &&
          observedInProgress &&
          doneB.downloadState === "Done" &&
          doneB.viewType === "File" &&
          doneB.fileBytes === largeBytes &&
          typeof doneB.file === "string" &&
          doneB.text === "" &&
          msgsChangedForDownload.length >= 2 &&
          !downloadEventsB.some((event) => event.kind === "IncomingMsg"),
        {
          downloadLimitDuringTest: limitSet,
          senderImmediate: pickMessage(largeImmediateA),
          preMessageAtB: pickMessage(largePreB),
          afterDownloadCall,
          finalAtB: pickMessage(doneB),
          senderEvents: largeEventsA.map((event) => ({ t: event.t, kind: event.kind, msgId: event.msgId, chatId: event.chatId })),
          recipientEvents: largeEventsB.map((event) => ({ t: event.t, kind: event.kind, msgId: event.msgId, chatId: event.chatId, file: event.file })),
          downloadEvents: downloadEventsB.map((event) => ({ t: event.t, kind: event.kind, msgId: event.msgId, chatId: event.chatId, file: event.file })),
          msgChangedForDownloadCount: msgsChangedForDownload.length,
          smtpSentForLarge,
          note: "Pre-message viewType is Text initially; after full download viewType becomes File and text becomes empty. Post-message was not auto-downloaded because receiver download_limit=1000 < 200000 bytes.",
        },
      );

      let downloadDoneError = null;
      try {
        await B.rpc.downloadFullMessage(accountB, largePreB.id);
      } catch (err) {
        downloadDoneError = err.message;
      }
      checkClaim(
        "partial-download-on-done-error",
        "downloadFullMessage on a Done message rejects with 'Nothing to download.'",
        typeof downloadDoneError === "string" && /Nothing to download/i.test(downloadDoneError),
        { error: downloadDoneError },
      );

      // DownloadState Failure / Undecipherable are defined but require missing server data / bad ciphertext.
      untestedClaim(
        "partial-download-failure-undecipherable",
        "downloadState Failure and Undecipherable values",
        "not triggered live; requires post-message missing on server or undecipherable ciphertext (source-defined in src/download.rs: DownloadState::Failure=20, Undecipherable=30; set on download failure/set_state_to_failure and decryption failure)",
      );

      await B.rpc.setConfig(accountB, "download_limit", "0");
      const limitRestored = await B.rpc.getConfig(accountB, "download_limit");
      checkClaim(
        "config-download-limit-setter",
        "download_limit can be safely set/reset as a decimal byte string and changes future message handling",
        limitSet === "1000" && limitRestored === "0",
        { setValue: limitSet, restoredValue: limitRestored, key: "download_limit", defaultObserved: defaultsB.download_limit },
      );

      // 6) System/info messages + group ChatModified + infoContactId.
      const pGroupStart = events.length;
      const groupNameInitial = `probe-group-${runSuffix}`;
      const groupChatA = await A.rpc.createGroupChat(accountA, groupNameInitial, true);
      await A.rpc.addContactToChat(accountA, groupChatA, contactIdOnA);
      await A.rpc.setChatName(accountA, groupChatA, `${groupNameInitial}-v1`);
      const groupHelloText = `group-hello-${runSuffix}`;
      const groupHelloId = await A.rpc.sendMsg(accountA, groupChatA, emptyMessageData({ text: groupHelloText }));
      await waitForEvent((entry) => entry.who === "A" && entry.event.kind === "MsgDelivered" && entry.event.msgId === groupHelloId, { since: pGroupStart, label: "MsgDelivered for group hello" });
      const groupIncomingB = await waitForIncomingMessage({
        who: "B",
        dc: B,
        accountId: accountB,
        chatId: null,
        verify: (message) => message.text === groupHelloText,
        since: pGroupStart,
        label: "IncomingMsg for group hello at B",
      });
      const groupChatB = groupIncomingB.message.chatId;
      await sleep(400);
      const groupFullBInitial = await B.rpc.getFullChatById(accountB, groupChatB);
      const groupEventsB = summarizeEvents(pGroupStart, { who: "B" });
      const groupCreatedChatModified = groupEventsB.some((event) => event.kind === "ChatModified" && event.chatId === groupChatB);

      const pRenameStart = events.length;
      const groupNameFinal = `${groupNameInitial}-renamed`;
      await A.rpc.setChatName(accountA, groupChatA, groupNameFinal);
      const renameIncomingB = await waitForIncomingMessage({
        who: "B",
        dc: B,
        accountId: accountB,
        chatId: groupChatB,
        verify: (message) => message.isInfo && message.systemMessageType === "GroupNameChanged",
        since: pRenameStart,
        label: "GroupNameChanged info at B",
      });
      await sleep(400);
      const renameAtB = await B.rpc.getMessage(accountB, renameIncomingB.message.id);
      const groupEventsBRename = summarizeEvents(pRenameStart, { who: "B" });
      const renameChatModified = groupEventsBRename.some((event) => event.kind === "ChatModified" && event.chatId === groupChatB);
      const groupFullBFinal = await B.rpc.getFullChatById(accountB, groupChatB);
      const groupChatE2eeB = (await listChatMessages(B, accountB, groupChatB)).messages.find((m) => m.isInfo && m.systemMessageType === "ChatE2ee");

      checkClaim(
        "system-info-messages",
        "System/info messages expose isInfo/systemMessageType/infoContactId: local ChatE2ee has infoContactId=null; remote GroupNameChanged has infoContactId=author contact ID; group emits ChatModified",
        groupFullBInitial.chatType === "Group" &&
          groupCreatedChatModified &&
          renameChatModified &&
          renameAtB.isInfo === true &&
          renameAtB.systemMessageType === "GroupNameChanged" &&
          renameAtB.infoContactId === contactIdOnB &&
          renameAtB.fromId === contactIdOnB &&
          renameAtB.text.includes(groupNameFinal) &&
          groupChatE2eeB?.infoContactId === null &&
          groupFullBFinal.name === groupNameFinal &&
          groupFullBFinal.canSend === true,
        {
          groupChatA,
          groupChatB,
          groupNameInitial,
          groupNameFinal,
          groupFullBInitial: pickFullChat(groupFullBInitial),
          groupFullBFinal: pickFullChat(groupFullBFinal),
          renameInfoMessage: pickMessage(renameAtB),
          groupChatE2ee: pickMessage(groupChatE2eeB),
          groupCreationChatModifiedObserved: groupCreatedChatModified,
          renameChatModifiedObserved: renameChatModified,
          groupEventsB: groupEventsB.map((event) => ({ t: event.t, kind: event.kind, chatId: event.chatId, msgId: event.msgId })),
          renameEventsB: groupEventsBRename.map((event) => ({ t: event.t, kind: event.kind, chatId: event.chatId, msgId: event.msgId })),
        },
      );

      // 7) VCard message populates vcardContact.
      const vcardText = await A.rpc.makeVcard(accountA, [contactIdOnA]);
      const vcardPath = path.join(baseDir, "probe-contact.vcf");
      fs.writeFileSync(vcardPath, vcardText);
      const vcardBlob = await A.rpc.copyToBlobDir(accountA, vcardPath);
      const pVcardStart = events.length;
      const vcardId = await A.rpc.sendMsg(accountA, chatA, emptyMessageData({ viewtype: "Vcard", file: vcardBlob, filename: "probe-contact.vcf" }));
      await waitForEvent((entry) => entry.who === "A" && entry.event.kind === "MsgDelivered" && entry.event.msgId === vcardId, { since: pVcardStart, label: "MsgDelivered for vcard" });
      const vcardIncomingB = await waitForIncomingMessage({
        who: "B",
        dc: B,
        accountId: accountB,
        chatId: chatB,
        verify: (message) => message.viewType === "Vcard",
        since: pVcardStart,
        label: "Vcard message at B",
      });
      await sleep(300);
      const vcardAtA = await A.rpc.getMessage(accountA, vcardId);
      const vcardAtB = await B.rpc.getMessage(accountB, vcardIncomingB.message.id);
      checkClaim(
        "vcard-contact-message",
        "A Vcard message surfaces Message.vcardContact with addr/displayName/color/key/timestamp; a Vcard is unrelated to SecureJoin handshake messages",
        vcardAtB.viewType === "Vcard" &&
          vcardAtB.vcardContact !== null &&
          vcardAtB.vcardContact.addr === addrB &&
          typeof vcardAtB.vcardContact.key === "string" &&
          vcardAtB.vcardContact.key.length > 0 &&
          typeof vcardAtB.vcardContact.color === "string" &&
          vcardAtB.vcardContact.displayName.length > 0 &&
          vcardAtB.downloadState === "Done" &&
          vcardAtB.fileMime === "text/vcard",
        {
          atSender: pickMessage(vcardAtA),
          atRecipient: pickMessage(vcardAtB),
        },
      );

      // 8) ContactsChanged explicit: createContact -> contactId, deleteContact -> null.
      const pContactsStart = events.length;
      const tmpContactId = await A.rpc.createContact(accountA, `probe-tmp-${runSuffix}@example.invalid`, "probe-tmp");
      const contactsChangedCreate = await waitForEvent(
        (entry) => entry.who === "A" && entry.event.kind === "ContactsChanged" && entry.event.contactId === tmpContactId,
        { since: pContactsStart, label: "ContactsChanged create" },
      );
      await A.rpc.deleteContact(accountA, tmpContactId);
      const contactsChangedDelete = await waitForEvent(
        (entry) => entry.who === "A" && entry.event.kind === "ContactsChanged" && entry.event.contactId === null,
        { since: pContactsStart, label: "ContactsChanged delete" },
      );
      const allContactsChanged = events
        .filter((entry) => entry.event.kind === "ContactsChanged")
        .map((entry) => ({ who: entry.who, contactId: entry.event.contactId }));
      checkClaim(
        "contacts-changed-event",
        "ContactsChanged fires with contactId on contact creation and null on contact deletion; also fires during SecureJoin/incoming last-seen updates",
        contactsChangedCreate.event.contactId === tmpContactId &&
          contactsChangedDelete.event.contactId === null &&
          allContactsChanged.some((event) => event.contactId === tmpContactId) &&
          allContactsChanged.some((event) => event.contactId === null) &&
          allContactsChanged.some((event) => event.who === "B" && event.contactId === contactIdOnB),
        {
          createdContactId: tmpContactId,
          createEvent: contactsChangedCreate.event,
          deleteEvent: contactsChangedDelete.event,
          observedContactsChanged: allContactsChanged,
        },
      );

      // 9) Durable scan flags with muted + archived.
      const flagsInitial = await getChatFlags(B, accountB);
      const pMuteStart = events.length;
      await B.rpc.setChatMuteDuration(accountB, chatB, { kind: "Forever" });
      const muteEventB = await waitForEvent((entry) => entry.who === "B" && entry.event.kind === "ChatModified" && entry.event.chatId === chatB, { since: pMuteStart, label: "ChatModified mute" });
      const fullMutedB = await B.rpc.getFullChatById(accountB, chatB);
      const flagsMuted = await getChatFlags(B, accountB);

      const pArchiveStart = events.length;
      await B.rpc.setChatVisibility(accountB, chatB, "Archived");
      const fullArchivedB = await B.rpc.getFullChatById(accountB, chatB);
      const flagsArchived = await getChatFlags(B, accountB);
      const archiveEventsB = summarizeEvents(pArchiveStart, { who: "B" });
      const scanArchived = await fullScan(B, accountB);

      await B.rpc.setChatVisibility(accountB, chatB, "Normal");
      await B.rpc.setChatMuteDuration(accountB, chatB, { kind: "NotMuted" });
      const flagsRestored = await getChatFlags(B, accountB);
      const fullRestoredB = await B.rpc.getFullChatById(accountB, chatB);

      const initialNormal = flagsInitial[0].includes(chatB) && flagsInitial[2].includes(chatB) && !flagsInitial[1].includes(chatB) && !flagsInitial[3].includes(chatB);
      const mutedIncluded = fullMutedB.isMuted === true && flagsMuted[0].includes(chatB) && flagsMuted[2].includes(chatB) && !flagsMuted[1].includes(chatB);
      const archivedRules =
        fullArchivedB.archived === true &&
        !flagsArchived[0].includes(chatB) &&
        flagsArchived[0].includes(C.DC_CHAT_ID_ARCHIVED_LINK) &&
        !flagsArchived[2].includes(chatB) &&
        !flagsArchived[2].includes(C.DC_CHAT_ID_ARCHIVED_LINK) &&
        flagsArchived[1].includes(chatB) &&
        flagsArchived[3].includes(chatB) &&
        sameArray(flagsArchived[1], flagsArchived[3]);
      const scanIncludesArchivedMuted = scanArchived.chatIds.includes(chatB) && scanArchived.chats.some((chat) => chat.id === chatB && chat.full.archived === true && chat.full.isMuted === true);
      const restored = fullRestoredB.archived === false && fullRestoredB.isMuted === false && flagsRestored[0].includes(chatB) && flagsRestored[2].includes(chatB) && !flagsRestored[1].includes(chatB);

      checkClaim(
        "scan-flags-muted-and-archived",
        "getChatlistEntries flags 0/2 include muted chats, flags 1/3 return archived chats, flags 0 adds ARCHIVED_LINK=6, flags 2 suppresses it; muting emits ChatModified, archiving emits MsgsChanged(0,0) but not ChatModified",
        initialNormal && mutedIncluded && archivedRules && scanIncludesArchivedMuted && restored && muteEventB.event.chatId === chatB && !archiveEventsB.some((event) => event.kind === "ChatModified"),
        {
          chatB,
          flagsInitial,
          flagsMuted,
          flagsArchived,
          flagsRestored,
          fullMuted: pickFullChat(fullMutedB),
          fullArchived: pickFullChat(fullArchivedB),
          fullRestored: pickFullChat(fullRestoredB),
          muteEvent: muteEventB.event,
          archiveEvents: archiveEventsB.map((event) => ({ t: event.t, kind: event.kind, chatId: event.chatId, msgId: event.msgId })),
          scanArchived: { chatIds: scanArchived.chatIds, cost: scanArchived.cost },
        },
      );

      // Full scan bounded proof: union of flags=2 and flags=1, excluding pseudo IDs <=9.
      const expectedScanIds = sortedUnique([...flagsRestored[2], ...flagsRestored[1]]).filter((id) => id > C.DC_CHAT_ID_LAST_SPECIAL);
      const scanRestored = await fullScan(B, accountB);
      const scanHasAllExpected = sameArray(scanRestored.chatIds, expectedScanIds);
      const scanHasAllChatData = scanRestored.chats.every((chat) => chat.full && Array.isArray(chat.messageIds));
      const scanExcludesSpecial = scanRestored.chatIds.every((id) => id > C.DC_CHAT_ID_LAST_SPECIAL);
      checkClaim(
        "bounded-full-scan",
        "Bounded full scan = getChatlistEntries(flags=2) U getChatlistEntries(flags=1), filter id>9, then getFullChatById + getMessageIds(false,false) per chat; enumerates all non-blocked chats incl archived, muted, contact requests, saved/device chats",
        scanHasAllExpected && scanHasAllChatData && scanExcludesSpecial && scanRestored.chatIds.includes(chatB),
        {
          formula: "[...new Set([...getChatlistEntries(acc,2,null,null), ...getChatlistEntries(acc,1,null,null)])].filter(id => id > 9).map(id => ({full: getFullChatById(acc,id), messageIds: getMessageIds(acc,id,false,false)}))",
          expectedChatIds: expectedScanIds,
          scannedChatIds: scanRestored.chatIds,
          chats: scanRestored.chats.map((chat) => ({ id: chat.id, name: chat.full.name, archived: chat.full.archived, isMuted: chat.full.isMuted, isContactRequest: chat.full.isContactRequest, isSelfTalk: chat.full.isSelfTalk, isDeviceChat: chat.full.isDeviceChat, messageCount: chat.messageIds.length })),
          cost: scanRestored.cost,
          exclusions: {
            pseudoChatIdsFiltered: [C.DC_CHAT_ID_ARCHIVED_LINK, C.DC_CHAT_ID_ALLDONE_HINT],
            note: "getChatlistEntries excludes blocked chats (blocked=1); hidden=1 messages (drafts, hidden sync/edit/system) are absent from getMessageIds; flags 0 adds ARCHIVED_LINK=6 when archived chats exist; flags 3 behaves like flags 1; getChatlistEntries also has query_contact_id branch that includes archived but requires a contact ID.",
          },
        },
      );

      // 10) Contact request chat: delete contact/chat on B, A sends two messages before accept.
      const pReqStart = events.length;
      await B.rpc.deleteChat(accountB, chatB);
      await B.rpc.deleteContact(accountB, contactIdOnB);
      await sleep(500);

      const reqText1 = `contact-request-1-${runSuffix}`;
      await A.rpc.sendMsg(accountA, chatA, emptyMessageData({ text: reqText1 }));
      const reqIncoming1 = await waitForIncomingMessage({
        who: "B",
        dc: B,
        accountId: accountB,
        chatId: null,
        verify: (message) => message.text === reqText1,
        since: pReqStart,
        label: "contact request first IncomingMsg",
      });
      const reqChatB = reqIncoming1.message.chatId;
      const reqFull1 = await B.rpc.getFullChatById(accountB, reqChatB);
      const flagsWithRequest = await getChatFlags(B, accountB);
      const scanWithRequest = await fullScan(B, accountB);

      const reqText2 = `contact-request-2-${runSuffix}`;
      const pReqSecondStart = events.length;
      await A.rpc.sendMsg(accountA, chatA, emptyMessageData({ text: reqText2 }));
      // Second message in an existing contact request chat is not "fresh", so core emits MsgsChanged instead of IncomingMsg.
      const reqEvent2 = await waitForEvent(
        (entry) => entry.who === "B" && entry.event.kind === "MsgsChanged" && entry.event.chatId === reqChatB && entry.event.msgId !== reqIncoming1.message.id,
        { since: pReqSecondStart, label: "MsgsChanged for second contact request message" },
      );
      const reqMessage2 = await waitForMessageState(B, accountB, reqEvent2.event.msgId, (message) => message.text === reqText2, { label: "second contact request message text" });
      await sleep(400);
      const reqEvents2 = summarizeEvents(pReqSecondStart, { who: "B" });
      const flagsRequest = {
        in0: flagsWithRequest[0].includes(reqChatB),
        in2: flagsWithRequest[2].includes(reqChatB),
        in1: flagsWithRequest[1].includes(reqChatB),
        in3: flagsWithRequest[3].includes(reqChatB),
      };
      const scanRequestIncludes = scanWithRequest.chatIds.includes(reqChatB) && scanWithRequest.chats.some((chat) => chat.id === reqChatB && chat.full.isContactRequest === true);

      const pAcceptStart = events.length;
      await B.rpc.acceptChat(accountB, reqChatB);
      const acceptEvent = await waitForEvent((entry) => entry.who === "B" && entry.event.kind === "ChatModified" && entry.event.chatId === reqChatB, { since: pAcceptStart, label: "ChatModified accept" });
      await sleep(300);
      const reqFullAfterAccept = await B.rpc.getFullChatById(accountB, reqChatB);

      checkClaim(
        "scan-contact-request",
        "Contact requests are included in flags 0/2 and the bounded full scan (isContactRequest=true, canSend=false); a second message before accept emits MsgsChanged (not IncomingMsg); acceptChat emits ChatModified and flips isContactRequest to false",
        reqFull1.isContactRequest === true &&
          reqFull1.canSend === false &&
          flagsRequest.in0 &&
          flagsRequest.in2 &&
          !flagsRequest.in1 &&
          !flagsRequest.in3 &&
          scanRequestIncludes &&
          reqEvent2.event.kind === "MsgsChanged" &&
          !reqEvents2.some((event) => event.kind === "IncomingMsg" && event.msgId === reqEvent2.event.msgId) &&
          reqMessage2.text === reqText2 &&
          acceptEvent.event.chatId === reqChatB &&
          reqFullAfterAccept.isContactRequest === false &&
          reqFullAfterAccept.canSend === true,
        {
          reqChatB,
          firstIncoming: reqIncoming1.entry.event,
          fullBeforeAccept: pickFullChat(reqFull1),
          flagsWithRequest,
          flagsRequest,
          scanChatIdsWithRequest: scanWithRequest.chatIds,
          secondMessageEvent: reqEvent2.event,
          secondMessage: pickMessage(reqMessage2),
          eventsForSecond: reqEvents2,
          acceptEvent: acceptEvent.event,
          fullAfterAccept: pickFullChat(reqFullAfterAccept),
          note: "deleteContact emits ContactsChanged(null) and resets contact origin; new message from known address created a new contact request chat on B even while an older group chat still referenced the same address (observed).",
        },
      );

      // 11) stopIo -> OutPending, no delivery, isSendingFinished false; startIo -> delivered.
      const pStopStart = events.length;
      await A.rpc.stopIo(accountA);
      await sleep(400);
      const pendingText = `while-offline-${runSuffix}`;
      const pendingId = await A.rpc.sendMsg(accountA, chatA, emptyMessageData({ text: pendingText }));
      const pendingImmediate = await A.rpc.getMessage(accountA, pendingId);
      const pendingMsgsChanged = await waitForEvent((entry) => entry.who === "A" && entry.event.kind === "MsgsChanged" && entry.event.msgId === pendingId, { since: pStopStart, label: "MsgsChanged while stopped" });
      await sleep(1800);
      const pendingAfter = await A.rpc.getMessage(accountA, pendingId);
      const pendingDeliveredEvents = events.slice(pStopStart).filter((entry) => entry.who === "A" && entry.event.kind === "MsgDelivered" && entry.event.msgId === pendingId);
      const sendingFinishedWhileStopped = await A.rpc.isSendingFinished();
      const bIncomingWhileStopped = events.slice(pStopStart).filter((entry) => entry.who === "B" && entry.event.kind === "IncomingMsg").length;

      const pResumeStart = events.length;
      await A.rpc.startIo(accountA);
      const resumedDelivered = await waitForEvent((entry) => entry.who === "A" && entry.event.kind === "MsgDelivered" && entry.event.msgId === pendingId, { since: pResumeStart, label: "MsgDelivered after startIo" });
      const resumedIncomingB = await waitForIncomingMessage({
        who: "B",
        dc: B,
        accountId: accountB,
        chatId: reqChatB,
        verify: (message) => message.text === pendingText,
        since: pResumeStart,
        label: "IncomingMsg after startIo",
      });
      await sleep(400);
      const deliveredAfterResume = await A.rpc.getMessage(accountA, pendingId);
      const sendingFinishedAfterResume = await A.rpc.isSendingFinished();
      const resumeEventsA = summarizeEvents(pResumeStart, { who: "A" });

      checkClaim(
        "disconnected-io",
        "stopIo leaves sendMsg at OutPending(20) with error=null, no MsgDelivered, isSendingFinished()=false; startIo later emits SmtpMessageSent/MsgDelivered and state becomes OutDelivered(26), isSendingFinished()=true",
        pendingImmediate.state === C.DC_STATE_OUT_PENDING &&
          pendingAfter.state === C.DC_STATE_OUT_PENDING &&
          pendingAfter.error === null &&
          pendingDeliveredEvents.length === 0 &&
          sendingFinishedWhileStopped === false &&
          bIncomingWhileStopped === 0 &&
          resumedDelivered.event.msgId === pendingId &&
          deliveredAfterResume.state === C.DC_STATE_OUT_DELIVERED &&
          deliveredAfterResume.error === null &&
          sendingFinishedAfterResume === true &&
          resumedIncomingB.message.text === pendingText,
        {
          pendingId,
          immediate: pickMessage(pendingImmediate),
          after1800ms: pickMessage(pendingAfter),
          msgsChangedWhileStopped: pendingMsgsChanged.event,
          deliveredEventsWhileStopped: pendingDeliveredEvents.length,
          sendingFinishedWhileStopped,
          bIncomingCountWhileStopped: bIncomingWhileStopped,
          resumeEventsA: resumeEventsA.map((event) => ({ t: event.t, kind: event.kind, msgId: event.msgId, msg: event.msg })),
          deliveredAfterResume: pickMessage(deliveredAfterResume),
          resumedIncomingAtB: pickMessage(resumedIncomingB.message),
          sendingFinishedAfterResume,
        },
      );

      // 12) MsgFailed: draft with blob removed before send.
      const pFailStart = events.length;
      const failPath = path.join(baseDir, "probe-fail.bin");
      fs.writeFileSync(failPath, Buffer.alloc(1234, 0x7a));
      const failBlob = await A.rpc.copyToBlobDir(accountA, failPath);
      await A.rpc.miscSetDraft(accountA, chatA, `draft-to-fail-${runSuffix}`, failBlob, "probe-fail.bin", null, "File");
      const draft = await A.rpc.getDraft(accountA, chatA);
      const draftStateBeforeSend = draft?.state;
      const failMsgId = draft?.id;
      let failSendError = null;
      if (draft?.file) fs.rmSync(draft.file);
      try {
        await A.rpc.miscSendDraft(accountA, chatA);
      } catch (err) {
        failSendError = err.message;
      }
      const msgFailedEvent = await waitForEvent(
        (entry) => entry.who === "A" && entry.event.kind === "MsgFailed" && entry.event.msgId === failMsgId,
        { since: pFailStart, label: "MsgFailed event" },
      );
      // Recreate the blob so getMessage() can stat the local file and return state/error.
      if (draft?.file) fs.writeFileSync(draft.file, Buffer.alloc(1234, 0x7a));
      const failedMessage = await A.rpc.getMessage(accountA, failMsgId);
      const failedInfo = await A.rpc.getMessageInfoObject(accountA, failMsgId);
      const failDeliveredEvents = events.slice(pFailStart).filter((entry) => entry.who === "A" && entry.event.kind === "MsgDelivered" && entry.event.msgId === failMsgId);
      const sendingFinishedAfterFail = await A.rpc.isSendingFinished();

      checkClaim(
        "msgfailed-and-error",
        "Missing draft blob causes MsgFailed {chatId,msgId}; state is OutFailed(24), Message.error and getMessageInfoObject.error are populated; no MsgDelivered is emitted; draft before send was OutDraft(19)",
        draftStateBeforeSend === C.DC_STATE_OUT_DRAFT &&
          typeof failSendError === "string" &&
          msgFailedEvent.event.chatId === chatA &&
          msgFailedEvent.event.msgId === failMsgId &&
          failedMessage.state === C.DC_STATE_OUT_FAILED &&
          typeof failedMessage.error === "string" &&
          failedMessage.error.length > 0 &&
          failedInfo.error === failedMessage.error &&
          failDeliveredEvents.length === 0 &&
          sendingFinishedAfterFail === true,
        {
          draftId: failMsgId,
          draftStateBeforeSend,
          sendError: failSendError,
          msgFailedEvent: msgFailedEvent.event,
          failedMessage: pickMessage(failedMessage),
          infoObject: { error: failedInfo.error, rfc724Mid: failedInfo.rfc724Mid },
          deliveredEvents: failDeliveredEvents.length,
          sendingFinishedAfterFail,
          constants: { OutDraft: C.DC_STATE_OUT_DRAFT, OutPending: C.DC_STATE_OUT_PENDING, OutFailed: C.DC_STATE_OUT_FAILED, OutDelivered: C.DC_STATE_OUT_DELIVERED },
          note: "Failure was injected by deleting the draft's blob file before miscSendDraft; core marks the pre-existing OutPending message OutFailed and emits MsgFailed synchronously.",
        },
      );

      // State constants summary claim (draft 19, pending 20, delivered 26, failed 24, inbound fresh 10; noticed 13 observed on local info).
      checkClaim(
        "message-state-constants",
        "Observed Message.state numeric mapping matches C constants: OutDraft=19, OutPending=20, OutFailed=24, OutDelivered=26, InFresh=10, InNoticed=13",
        draftStateBeforeSend === C.DC_STATE_OUT_DRAFT &&
          pendingImmediate.state === C.DC_STATE_OUT_PENDING &&
          textDeliveredA.state === C.DC_STATE_OUT_DELIVERED &&
          failedMessage.state === C.DC_STATE_OUT_FAILED &&
          textB.state === C.DC_STATE_IN_FRESH &&
          infoB?.state === C.DC_STATE_IN_NOTICED,
        {
          constants: {
            UNDEFINED: C.DC_STATE_UNDEFINED,
            IN_FRESH: C.DC_STATE_IN_FRESH,
            IN_NOTICED: C.DC_STATE_IN_NOTICED,
            IN_SEEN: C.DC_STATE_IN_SEEN,
            OUT_DRAFT: C.DC_STATE_OUT_DRAFT,
            OUT_PENDING: C.DC_STATE_OUT_PENDING,
            OUT_FAILED: C.DC_STATE_OUT_FAILED,
            OUT_DELIVERED: C.DC_STATE_OUT_DELIVERED,
            OUT_MDN_RCVD: C.DC_STATE_OUT_MDN_RCVD,
          },
          observed: {
            draft: draftStateBeforeSend,
            pending: pendingImmediate.state,
            delivered: textDeliveredA.state,
            failed: failedMessage.state,
            inboundFresh: textB.state,
            chatE2eeInfoInNoticed: infoB?.state ?? null,
          },
        },
      );

      // Explicit isSendingFinished claim summary.
      checkClaim(
        "is-sending-finished",
        "isSendingFinished() is false while a message is queued Offline (stopIo) and true after queue drains (delivered or failed)",
        sendingFinishedWhileStopped === false &&
          sendingFinishedAfterResume === true &&
          sendingFinishedAfterFail === true,
        {
          whileStopped: sendingFinishedWhileStopped,
          afterResume: sendingFinishedAfterResume,
          afterFailed: sendingFinishedAfterFail,
          note: "RPC docs: checks all accounts and transports in that account-manager process; this probe uses one process per profile.",
        },
      );

      // Event kinds coverage summary claim.
      const observedKinds = new Set(events.map((entry) => entry.event.kind));
      const requiredKinds = ["IncomingMsg", "MsgsChanged", "IncomingMsgBunch", "ChatModified", "MsgDelivered", "MsgFailed", "ContactsChanged", "ConfigureProgress"];
      checkClaim(
        "event-kinds-coverage",
        "All requested event kinds were observed at least once in the live run: IncomingMsg, MsgsChanged, IncomingMsgBunch, ChatModified, MsgDelivered, MsgFailed, ContactsChanged, ConfigureProgress",
        requiredKinds.every((kind) => observedKinds.has(kind)),
        {
          observedKinds: [...observedKinds].sort(),
          missingKinds: requiredKinds.filter((kind) => !observedKinds.has(kind)),
          counts: Object.fromEntries(requiredKinds.map((kind) => [kind, events.filter((entry) => entry.event.kind === kind).length])),
        },
      );
    }
  } finally {
    try {
      A?.close();
      B?.close();
    } catch {}
    await sleep(200);
    if (!config.keep && !cleanupDone) {
      cleanupDone = true;
      if (!config.baseDir) {
        fs.rmSync(baseDir, { recursive: true, force: true });
      } else {
        // An explicit base dir is for reuse/inspection; remove only if not --keep? Keep explicit dirs safe.
        logVerbose("keeping explicit base dir:", baseDir);
      }
    }
  }

  const summary = {
    pass: claims.filter((claim) => claim.status === "PASS").length,
    fail: claims.filter((claim) => claim.status === "FAIL").length,
    untested: claims.filter((claim) => claim.status === "UNTESTED").length,
    total: claims.length,
  };
  const output = {
    probe: "message-probe",
    startedAt,
    durationMs: Date.now() - t0,
    node: process.version,
    mode: config.offline ? "offline-requested" : "live-or-fallback",
    profileLayout: config.baseDir ? "explicit-base-dir" : config.keep ? "temp-dir-kept" : "temp-dir-cleaned",
    claims,
    summary,
    eventCounts: Object.fromEntries(
      [...new Set(events.map((entry) => entry.event.kind))].sort().map((kind) => [kind, events.filter((entry) => entry.event.kind === kind).length]),
    ),
    note:
      "This probe writes temp profiles under os.tmpdir() by default and removes them unless --keep or --base-dir is used. " +
      "Live mode creates at most two chatmail accounts via POST /new and configures them with addOrUpdateTransport on SMTP STARTTLS 587 because outbound port 465 timed out in this environment; use --qr or --smtp-port to test other paths.",
  };
  console.log(JSON.stringify(output, null, 2));
  process.exitCode = summary.fail > 0 ? 2 : 0;
}

function logVcardPresence(vcard) {
  return vcard ? { present: true, addr: vcard.addr } : null;
}

main().catch((err) => {
  console.error("probe fatal error:", err?.stack || err);
  const summary = {
    pass: claims.filter((claim) => claim.status === "PASS").length,
    fail: claims.filter((claim) => claim.status === "FAIL").length,
    untested: claims.filter((claim) => claim.status === "UNTESTED").length,
    total: claims.length,
  };
  console.log(
    JSON.stringify(
      {
        probe: "message-probe",
        startedAt,
        durationMs: Date.now() - t0,
        fatal: String(err?.stack || err),
        claims,
        summary,
      },
      null,
      2,
    ),
  );
  process.exitCode = 1;
});
