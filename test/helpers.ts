/**
 * Deterministic test fakes for CI: a fake Core adapter and fake Pi host.
 * No network, model calls or real operator secrets.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProfileRuntime, type HostActions, type SessionEntryLike } from "../src/runtime.ts";
import { openLedger, type Ledger } from "../src/ledger.ts";
import { newBinding, profilePaths, saveBinding, ensureProfileDirs, canonicalWorkspace, type ProfileBinding } from "../src/profile.ts";
import { contactRefFromFingerprint, messageRefFromCoreMessageId } from "../src/refs.ts";
import type { ContactBindingRaw, RawChat, RawMessage } from "../src/core/adapter.ts";
import type { BudgetConfig } from "../src/types.ts";

export interface FakeContact {
  contactId: number;
  fingerprint: string;
  ref: string;
  alias?: string;
  displayName: string;
  address: string;
  authName?: string;
  isBlocked?: boolean;
  isBot?: boolean;
}

export interface FakeMessage extends RawMessage {}

export class FakeCore {
  chatSeq = 100;
  msgSeq = 1000;
  contacts = new Map<number, FakeContact>();
  chats = new Map<number, RawChat>();
  messages = new Map<number, RawMessage>();
  messageIdsByChat = new Map<number, number[]>();
  sent: Array<{ chatId: number; text: string | null; filePath: string | null; fileName: string | null; quotedMessageId: number | null; msgId: number }> = [];
  seen: number[] = [];
  listeners = new Set<(ev: unknown) => void>();
  files = new Map<string, string>();
  nextSendError: { error: string; ambiguous: boolean } | null = null;
  downloadRequested: number[] = [];
  startIoCount = 0;
  stopIoCount = 0;
  connectivity = 4000;

  addContact(c: Omit<FakeContact, "ref"> & { ref?: string }): FakeContact {
    const ref = c.ref ?? contactRefFromFingerprint(c.fingerprint);
    const full = { ...c, ref };
    this.contacts.set(c.contactId, full);
    return full;
  }

  addChat(input: { id: number; name: string; chatType: "Single" | "Group"; contactIds: number[]; selfInGroup?: boolean; isMuted?: boolean; archived?: boolean }): RawChat {
    const chat: RawChat = {
      id: input.id,
      name: input.name,
      chatType: input.chatType,
      contactIds: input.contactIds,
      isMuted: input.isMuted ?? false,
      archived: input.archived ?? false,
      isSelfTalk: false,
      isContactRequest: false,
      canSend: true,
      isUnpromoted: false,
      selfInGroup: input.selfInGroup ?? true,
      isDeviceChat: false,
    };
    this.chats.set(input.id, chat);
    if (!this.messageIdsByChat.has(input.id)) this.messageIdsByChat.set(input.id, []);
    return chat;
  }

  addMessage(input: {
    chatId: number;
    fromId: number;
    text: string;
    id?: number;
    timestampMs?: number;
    receivedTimestampMs?: number;
    parentId?: number | null;
    quoteMessageId?: number | null;
    quoteChatId?: number | null;
    isInfo?: boolean;
    isEdited?: boolean;
    isForwarded?: boolean;
    downloadState?: RawMessage["downloadState"];
    fileName?: string | null;
    fileMime?: string | null;
    fileBytes?: number;
    file?: string | null;
    viewType?: string;
  }): RawMessage {
    const id = input.id ?? this.msgSeq++;
    const raw: RawMessage = {
      id,
      chatId: input.chatId,
      fromId: input.fromId,
      timestampMs: input.timestampMs ?? 1_000_000,
      receivedTimestampMs: input.receivedTimestampMs ?? input.timestampMs ?? 1_000_000,
      text: input.text,
      isEdited: input.isEdited ?? false,
      isInfo: input.isInfo ?? false,
      isForwarded: input.isForwarded ?? false,
      isBot: false,
      subject: "",
      parentId: input.parentId ?? null,
      quoteMessageId: input.quoteMessageId ?? null,
      quoteChatId: input.quoteChatId ?? null,
      state: input.fromId === 1 ? 26 : 16,
      error: null,
      downloadState: input.downloadState ?? "Done",
      file: input.file ?? null,
      fileMime: input.fileMime ?? null,
      fileName: input.fileName ?? null,
      fileBytes: input.fileBytes ?? 0,
      viewType: input.viewType ?? (input.file || input.fileName ? "File" : "Text"),
      originalMsgId: null,
      vcardContact: null,
    };
    this.messages.set(id, raw);
    const list = this.messageIdsByChat.get(input.chatId) ?? [];
    if (!list.includes(id)) list.push(id);
    list.sort((a, b) => (this.messages.get(a)?.timestampMs ?? 0) - (this.messages.get(b)?.timestampMs ?? 0) || a - b);
    this.messageIdsByChat.set(input.chatId, list);
    return raw;
  }

  removeMessage(id: number): void {
    const m = this.messages.get(id);
    if (!m) return;
    this.messages.delete(id);
    const list = this.messageIdsByChat.get(m.chatId) ?? [];
    this.messageIdsByChat.set(m.chatId, list.filter((x) => x !== id));
  }

  // CoreAdapter surface -----------------------------------------------------
  async start() {
    return { version: "v2.73.0", systemInfo: { deltachat_core_version: "v2.73.0" } };
  }
  async stop() {}
  onEvent(fn: (ev: unknown) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(ev: unknown) {
    for (const l of this.listeners) l(ev);
  }
  async listAccounts() {
    return [{ kind: "Configured", id: 1, displayName: "test", profileImage: null, color: "#000" }];
  }
  async isConfigured() {
    return true;
  }
  async getMigrationError() {
    return null;
  }
  selectAccountVerified() {}
  async getOwnIdentity(profileName = "") {
    return { address: "theory@relay.test", fingerprint: "F".repeat(40), displayName: profileName };
  }
  async getOwnQr() {
    return { url: `https://i.delta.chat/#${"F".repeat(40)}&v=3&i=x&s=y&a=theory%40relay.test&n=`, fingerprint: "F".repeat(40) };
  }
  async checkQr(qr: string) {
    return { kind: qr.includes("group") ? "askVerifyGroup" : "askVerifyContact", contactId: 10, fingerprint: "A".repeat(40), groupName: null, isV3: true };
  }
  async secureJoin() {
    return 500;
  }
  async waitForSecureJoinContact() {
    return this.binding(10);
  }
  async getConfig(key: string) {
    return key === "download_limit" ? "10485760" : null;
  }
  async setConfig() {}
  async provision() {}
  async listTransports() {
    return [{ addr: "theory@relay.test" }];
  }
  async listContacts() {
    return [...this.contacts.values()].map((c) => ({
      id: c.contactId,
      address: c.address,
      color: "#000",
      authName: c.authName ?? c.displayName,
      status: "",
      displayName: c.displayName,
      name: c.displayName.slice(0, 2),
      profileImage: null,
      isBlocked: c.isBlocked ?? false,
      lastSeen: 0,
      freshness: "Normal" as const,
      isBot: c.isBot ?? false,
    }));
  }
  async getContact(id: number) {
    const c = this.contacts.get(id);
    if (!c) throw new Error(`contact ${id} not found`);
    return {
      id,
      address: c.address,
      color: "#000",
      authName: c.authName ?? c.displayName,
      status: "",
      displayName: c.displayName,
      name: c.displayName.slice(0, 2),
      profileImage: null,
      isBlocked: c.isBlocked ?? false,
      lastSeen: 0,
      freshness: "Normal" as const,
      isBot: c.isBot ?? false,
    };
  }
  binding(id: number): ContactBindingRaw {
    const c = this.contacts.get(id);
    if (!c) throw new Error(`contact ${id} not found`);
    return {
      contactId: id,
      address: c.address,
      authName: c.authName ?? c.displayName,
      displayName: c.displayName,
      name: c.displayName.slice(0, 2),
      isBlocked: c.isBlocked ?? false,
      isBot: c.isBot ?? false,
      fingerprint: c.fingerprint,
      keyPresent: true,
      status: "keyed",
      error: null,
    };
  }
  async resolveContact(id: number) {
    return this.binding(id);
  }
  contactToSender(binding: ContactBindingRaw, isSelf: boolean) {
    if (isSelf) {
      return {
        ref: null,
        fingerprint: null,
        alias: null,
        role: "self" as const,
        approved: true,
        isSelf: true,
        coreContactId: binding.contactId,
        address: binding.address || null,
        displayName: binding.displayName || null,
        authName: binding.authName || null,
      };
    }
    return {
      ref: contactRefFromFingerprint(binding.fingerprint ?? ""),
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
  async getChat(id: number) {
    const c = this.chats.get(id);
    if (!c) throw new Error(`chat ${id} not found`);
    return { ...c };
  }
  async listChats() {
    return [...this.chats.values()].map((c) => ({ ...c }));
  }
  async getMessageIds(chatId: number) {
    return [...(this.messageIdsByChat.get(chatId) ?? [])];
  }
  async getMessages(ids: number[]) {
    const out = new Map();
    for (const id of ids) {
      const m = this.messages.get(id);
      out.set(id, m ? { ...m } : { __loadError: "missing" });
    }
    return out;
  }
  async getMessage(id: number) {
    const m = this.messages.get(id);
    if (!m) throw new Error(`message ${id} not found`);
    return { ...m };
  }
  async sendMessage(input: { chatId: number; text?: string | null; filePath?: string | null; fileName?: string | null; quotedMessageId?: number | null }) {
    if (this.nextSendError) {
      const e = this.nextSendError;
      this.nextSendError = null;
      return { ok: false as const, error: e.error, ambiguous: e.ambiguous };
    }
    if (!this.chats.has(input.chatId)) return { ok: false as const, error: "chat not found", ambiguous: false };
    const id = this.msgSeq++;
    let text = input.text ?? "";
    let fileSize = 0;
    if (input.filePath) {
      const content = fs.readFileSync(input.filePath);
      fileSize = content.length;
      this.files.set(String(id), content.toString("utf8"));
      text = text || `[file:${input.fileName}]`;
    }
    const raw = this.addMessage({
      id,
      chatId: input.chatId,
      fromId: 1,
      text,
      timestampMs: 1_000_000,
      parentId: input.quotedMessageId ?? null,
      fileName: input.fileName ?? null,
      fileBytes: fileSize,
      viewType: input.filePath ? "File" : "Text",
    });
    this.sent.push({
      chatId: input.chatId,
      text: input.text ?? null,
      filePath: input.filePath ?? null,
      fileName: input.fileName ?? null,
      quotedMessageId: input.quotedMessageId ?? null,
      msgId: id,
    });
    return { ok: true as const, msgId: id, raw };
  }
  async markSeen(ids: number[]) {
    this.seen.push(...ids);
  }
  async downloadFullMessage(id: number) {
    this.downloadRequested.push(id);
  }
  async startIo() {
    this.startIoCount++;
  }
  async stopIo() {
    this.stopIoCount++;
  }
  async getConnectivity() {
    return this.connectivity;
  }
  async isSendingFinished() {
    return true;
  }
  async getContactEncryptionInfo() {
    return "Encryption info (localized text, inspection only)";
  }
  async getBlobDir() {
    return null;
  }
  async createGroup(name: string) {
    const id = this.chatSeq++;
    this.addChat({ id, name, chatType: "Group", contactIds: [1] });
    return id;
  }
  async addContactToChat(chatId: number, contactId: number) {
    const chat = this.chats.get(chatId);
    if (!chat) return { ok: false, error: "chat not found" };
    if (!chat.contactIds.includes(contactId)) chat.contactIds.push(contactId);
    return { ok: true };
  }
  async getChatContacts(chatId: number) {
    return this.chats.get(chatId)?.contactIds ?? [];
  }
}

export class FakeHost implements HostActions {
  cwdValue: string;
  entriesList: SessionEntryLike[] = [];
  sentMessages: Array<{ message: unknown; options: unknown }> = [];
  notifications: Array<{ message: string; level: string }> = [];
  confirms: boolean[] = [];
  confirmCalls: Array<{ title: string; message: string }> = [];
  inputs: string[] = [];
  idle = true;
  autoPersist = true;
  session = "session:test-1";

  constructor(cwd: string) {
    this.cwdValue = cwd;
  }

  cwd() {
    return this.cwdValue;
  }
  sessionRef() {
    return this.session;
  }
  entries() {
    return this.entriesList;
  }
  isIdle() {
    return this.idle;
  }
  sendMessage(message: { customType: string; content: string; display: boolean; details?: unknown }, options: { deliverAs: "followUp"; triggerTurn: boolean }) {
    this.sentMessages.push({ message, options });
    // Simulate Pi persisting the custom message entry on message_end when idle/processed.
    if (this.autoPersist) {
      const details = (message.details ?? {}) as { batchId?: string };
      this.entriesList.push({
        type: "custom_message",
        id: `entry-${this.entriesList.length + 1}`,
        customType: message.customType,
        content: message.content,
        display: message.display,
        details,
      });
    }
  }
  notify(message: string, level: "info" | "warning" | "error" = "info") {
    this.notifications.push({ message, level });
  }
  async confirm(title: string, message: string) {
    this.confirmCalls.push({ title, message });
    if (this.confirms.length === 0) return false;
    return this.confirms.shift()!;
  }
  async input(title: string, _placeholder?: string) {
    const v = this.inputs.shift();
    return v ?? null;
  }
  hasUI() {
    return true;
  }
}

export interface RuntimeHarness {
  rt: ProfileRuntime;
  host: FakeHost;
  core: FakeCore;
  ledger: Ledger;
  binding: ProfileBinding;
  workspace: string;
  root: string;
  now: () => number;
  advance: (ms: number) => void;
  cleanup: () => void;
}

/**
 * Build a ready ProfileRuntime wired to deterministic fakes, bypassing Core
 * startup only for unit tests. Production startup always goes through start().
 */
export function makeRuntimeHarness(options: {
  profileName?: string;
  budget?: Partial<BudgetConfig>;
  approvedContacts?: Array<{ fingerprint: string; alias: string; role: "operator" | "peer"; contactId: number }>;
  setup?: (core: FakeCore) => void;
} = {}): RuntimeHarness {
  const profileName = options.profileName ?? "theory";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dc-runtime-"));
  const agentDir = path.join(root, "agent");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(path.join(workspace, "dc-exchange"), { recursive: true });
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const canonical = canonicalWorkspace(workspace);
  const paths = profilePaths(profileName, canonical);
  ensureProfileDirs(paths);
  const binding = newBinding({
    name: profileName,
    workspace: canonical,
    accountId: 1,
    address: "theory@relay.test",
    fingerprint: "F".repeat(40),
    relay: "nine.testrun.org",
    coreVersion: "v2.73.0",
    now: 1000,
  });
  saveBinding(paths, binding);
  const opened = openLedger(paths.ledgerFile, profileName, binding.generation);
  const ledger = opened.ledger;
  ledger.setBaselineDone(true);
  const core = new FakeCore();
  // Self contact + default approved contacts.
  const approved = options.approvedContacts ?? [
    { fingerprint: "A".repeat(40), alias: "lean", role: "peer" as const, contactId: 10 },
    { fingerprint: "B".repeat(40), alias: "erik", role: "operator" as const, contactId: 11 },
  ];
  core.addContact({ contactId: 1, fingerprint: "F".repeat(40), displayName: profileName, address: "theory@relay.test" });
  for (const c of approved) {
    const contact = core.addContact({
      contactId: c.contactId,
      fingerprint: c.fingerprint,
      displayName: c.alias,
      address: `${c.alias}@relay.test`,
      alias: c.alias,
    });
    ledger.approveContact({
      ref: contact.ref,
      fingerprint: c.fingerprint,
      alias: c.alias,
      role: c.role,
      coreContactId: c.contactId,
      address: contact.address,
      displayName: contact.displayName,
      authName: contact.displayName,
      now: 1000,
    });
  }
  if (options.setup) options.setup(core);
  const host = new FakeHost(canonical);
  let current = 1_000_000;
  const rt = new ProfileRuntime({
    profileName,
    host,
    clock: () => current,
    budget: { debounceMs: 10, ...(options.budget ?? {}) },
  });
  // Wire private test seam.
  const anyRt = rt as unknown as Record<string, unknown>;
  anyRt.paths = paths;
  anyRt.binding = binding;
  anyRt.toolkit = ledger;
  anyRt.salt = opened.salt;
  anyRt.generation = opened.generation;
  anyRt.workspace = canonical;
  anyRt.adapter = core;
  anyRt.state = "ready";
  anyRt.coreRunning = true;
  anyRt.adapterUnsub = core.onEvent((ev) => {
    void (anyRt.handleAdapterEvent as (e: unknown) => Promise<void>).call(rt, ev);
  });
  return {
    rt,
    host,
    core,
    ledger,
    binding,
    workspace,
    root,
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    cleanup: () => {
      try {
        const anyRt = rt as unknown as {
          stopRequested?: boolean;
          stopTimers?: () => void;
        };
        anyRt.stopRequested = true;
        anyRt.stopTimers?.();
      } catch {
        // ignore
      }
      try {
        ledger.close();
      } catch {
        // ignore
      }
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

export async function tick(rt: ProfileRuntime): Promise<void> {
  await (rt as unknown as { tick: () => Promise<void> }).tick();
}

export function chatRefOf(harness: RuntimeHarness, coreChatId: number): string {
  return harness.ledger.getChatByCoreId(coreChatId)?.chatRef ?? "";
}

export function messageRefOf(harness: RuntimeHarness, coreMsgId: number): string {
  const anyRt = harness.rt as unknown as { salt: string };
  return messageRefFromCoreMessageId(anyRt.salt, coreMsgId);
}
