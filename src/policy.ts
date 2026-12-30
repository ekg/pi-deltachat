/**
 * Pure policy module: sender authorization, group eligibility, addressing,
 * reply/request routing, modes, hold/pause decisions and loop budgets.
 * No Core, Pi, filesystem or network imports. Time is supplied by the caller.
 */

import type {
  BudgetConfig,
  ChatEligibility,
  ChatKind,
  ChatMode,
  ContactRole,
  IncomingState,
  OperatorCommand,
  RequestState,
  SenderBinding,
} from "./types.ts";
import { DEFAULT_BUDGET } from "./types.ts";

export interface PolicyContactLike {
  ref: string;
  fingerprint: string;
  alias: string;
  role: ContactRole;
  coreContactId: number | null;
  revokedAt: number | null;
}

export interface PolicyView {
  ownAlias: string;
  contacts: PolicyContactLike[];
}

export function normalizeAlias(alias: string): string {
  return alias.trim().toLowerCase();
}

export function findApprovedByRef(policy: PolicyView, ref: string | null): PolicyContactLike | null {
  if (!ref) return null;
  return policy.contacts.find((c) => c.ref === ref && c.revokedAt === null) ?? null;
}

export function isAliasTaken(policy: PolicyView, alias: string, exceptRef?: string): boolean {
  const norm = normalizeAlias(alias);
  if (norm === normalizeAlias(policy.ownAlias)) return true;
  return policy.contacts.some((c) => c.revokedAt === null && c.ref !== exceptRef && normalizeAlias(c.alias) === norm);
}

/**
 * Parse a leading run of exact ASCII aliases:
 *   @theory @lean, do the thing
 * The run starts at index 0 and each alias must be followed by whitespace,
 * a comma, or end of text. Later mentions, quoted text and body substrings are
 * not addresses.
 */
export function parseLeadingAddresses(text: string): { addresses: string[]; remainder: string } {
  const addresses: string[] = [];
  let pos = 0;
  const re = /^@([A-Za-z][A-Za-z0-9_-]{0,47})(?=$|[\s,])/;
  while (pos < text.length) {
    const slice = text.slice(pos);
    const m = re.exec(slice);
    if (!m) break;
    addresses.push(m[1]!);
    pos += m[0].length;
    // consume separator whitespace/comma between leading addresses
    const sep = /^[\s,]+/.exec(text.slice(pos));
    if (sep) pos += sep[0].length;
    else break;
  }
  return { addresses, remainder: text.slice(pos) };
}

export function addressesInclude(addresses: string[], alias: string): boolean {
  const norm = normalizeAlias(alias);
  return addresses.some((a) => normalizeAlias(a) === norm);
}

/** Exact operator control parser. Only whitespace around the exact command is tolerated. */
export function parseOperatorCommand(text: string): OperatorCommand | null {
  const trimmed = text.trim();
  if (trimmed === "/dc pause") return "/dc pause";
  if (trimmed === "/dc resume") return "/dc resume";
  if (trimmed === "/dc status") return "/dc status";
  return null;
}

export interface MemberBinding {
  contactId: number;
  isSelf: boolean;
  binding: SenderBinding;
  previousFingerprint?: string | null;
}

/**
 * A group or DM is eligible only when every non-self member is a currently
 * approved key-bound identity with no unresolved identity change.
 */
export function evaluateChatEligibility(
  chatKind: ChatKind,
  members: MemberBinding[],
  policy: PolicyView,
): ChatEligibility {
  const memberRefs: string[] = [];
  const unknownMembers: ChatEligibility["unknownMembers"] = [];
  const identityChanges: ChatEligibility["identityChanges"] = [];

  for (const m of members) {
    if (m.isSelf) continue;
    const b = m.binding;
    if (b.fingerprint && m.previousFingerprint && b.fingerprint !== m.previousFingerprint) {
      identityChanges.push({
        contactId: m.contactId,
        ref: b.ref ?? "unknown",
        previous: m.previousFingerprint,
        current: b.fingerprint,
      });
    }
    if (!b.ref || !b.fingerprint || !b.approved) {
      unknownMembers.push({
        contactId: m.contactId,
        ref: b.ref,
        name: b.displayName ?? b.authName ?? b.address ?? `contact-${m.contactId}`,
        address: b.address,
        reason: b.unresolved ?? "not_approved",
      });
      continue;
    }
    const approved = findApprovedByRef(policy, b.ref);
    if (!approved || approved.fingerprint !== b.fingerprint) {
      unknownMembers.push({
        contactId: m.contactId,
        ref: b.ref,
        name: b.displayName ?? b.authName ?? b.address ?? `contact-${m.contactId}`,
        address: b.address,
        reason: "not_approved",
      });
      continue;
    }
    if (approved.coreContactId !== null && approved.coreContactId !== m.contactId) {
      // Key-bound identity moved to a new Core contact; still the same key.
      // Allowed, but group member must resolve to an approved key.
    }
    if (approved.role !== "operator" && approved.role !== "peer") {
      unknownMembers.push({
        contactId: m.contactId,
        ref: b.ref,
        name: approved.alias,
        address: b.address,
        reason: "invalid_role",
      });
      continue;
    }
    memberRefs.push(b.ref);
  }

  if (identityChanges.length > 0) {
    return {
      eligible: false,
      reason: `identity_changed:${identityChanges[0]!.contactId}`,
      memberRefs,
      unknownMembers,
      identityChanges,
    };
  }
  if (unknownMembers.length > 0) {
    return {
      eligible: false,
      reason: `untrusted_member:${unknownMembers[0]!.ref ?? unknownMembers[0]!.contactId}`,
      memberRefs,
      unknownMembers,
      identityChanges,
    };
  }
  if (members.filter((m) => !m.isSelf).length === 0) {
    return {
      eligible: false,
      reason: "no_other_member",
      memberRefs,
      unknownMembers: [{ contactId: 0, ref: null, name: "self-talk", address: null, reason: "no_other_member" }],
      identityChanges,
    };
  }
  if (chatKind !== "Single" && chatKind !== "Group") {
    return { eligible: false, reason: "unsupported_chat_kind", memberRefs, unknownMembers, identityChanges };
  }
  return { eligible: true, reason: null, memberRefs, unknownMembers, identityChanges };
}

export type InboundDecision =
  | { state: "ignored"; reason: string }
  | { state: "history_only"; reason: string; closeRequest?: string | null; expireRequest?: string | null }
  | { state: "held"; reason: string }
  | {
      state: "queued";
      reason: string;
      addressed: boolean;
      closeRequest?: string | null;
      expireRequest?: string | null;
      trigger: "operator" | "peer";
    }
  | { state: "operator_control"; command: OperatorCommand; reason: string };

export interface OpenRequestRef {
  requestId: string;
  state: RequestState;
  expiresAtMs: number;
}

export interface InboundDecisionInput {
  sender: SenderBinding;
  chatKind: ChatKind;
  chatMode: ChatMode;
  chatEligible: boolean;
  chatHoldReason: string | null;
  profilePaused: boolean;
  profileHoldReason: string | null;
  text: string;
  isEdited: boolean;
  isInfo: boolean;
  isDuplicate: boolean;
  priorState: IncomingState | null;
  materialEdit: boolean;
  aged: boolean;
  ownAlias: string;
  /** Open request whose request message is the native reply parent, if any. */
  openRequestForParent: OpenRequestRef | null;
  nowMs: number;
}

function priorIsPendingForEdit(state: IncomingState | null): boolean {
  return state === "queued" || state === "held" || state === "history_only";
}

export function evaluateInbound(input: InboundDecisionInput): InboundDecision {
  const { sender } = input;

  if (sender.isSelf) return { state: "ignored", reason: "self" };
  if (input.isDuplicate) return { state: "ignored", reason: "duplicate" };
  if (input.isInfo || sender.role === "self") return { state: "ignored", reason: "system_info" };

  // Edits are never wake sources. Material edits to not-yet-dispatched work
  // are held for local review; edits to terminal work are ignored.
  if (input.isEdited) {
    if (input.priorState && priorIsPendingForEdit(input.priorState) && input.materialEdit) {
      return { state: "held", reason: "edited_pending" };
    }
    // A message first observed in edited form is not yet known to us; never
    // lose it silently and never treat an edit as an automatic wake. Hold for
    // explicit local review instead.
    if (!input.priorState) return { state: "held", reason: "edited_unseen" };
    return { state: "ignored", reason: "edit" };
  }

  const isDm = input.chatKind === "Single";

  // Operator control DMs: separate small exact parser, direct response.
  if (isDm && sender.approved && sender.role === "operator") {
    const command = parseOperatorCommand(input.text);
    if (command) return { state: "operator_control", command, reason: "operator_control" };
  }

  if (!sender.approved || !sender.ref) {
    return { state: "held", reason: sender.unresolved ? `untrusted:${sender.unresolved}` : "untrusted_sender" };
  }
  if (!input.chatEligible) {
    return { state: "held", reason: input.chatHoldReason ? `chat_hold:${input.chatHoldReason}` : "chat_not_eligible" };
  }
  if (input.aged) return { state: "held", reason: "aged" };
  if (input.profilePaused) return { state: "held", reason: "paused" };
  if (input.profileHoldReason) return { state: "held", reason: `profile_hold:${input.profileHoldReason}` };

  // Check reply-to-open-request even in observe mode (answer still closes it),
  // but leading addresses take precedence over reply routing.
  const leading = parseLeadingAddresses(input.text);
  const hasLeading = leading.addresses.length > 0;
  const mentionMe = addressesInclude(leading.addresses, input.ownAlias);
  const request = input.openRequestForParent;
  const requestOpen = request && request.state === "open";
  const requestExpired = requestOpen && request.expiresAtMs <= input.nowMs;
  const replyQualifies = !hasLeading && !!requestOpen && !requestExpired;

  let closeRequest: string | null = null;
  let expireRequest: string | null = null;
  if (requestOpen && requestExpired) expireRequest = request.requestId;
  if (replyQualifies) closeRequest = request.requestId;

  if (input.chatMode === "observe") {
    return { state: "history_only", reason: "mode_observe", closeRequest };
  }

  // Approved DM is always addressed unless observed.
  if (isDm) {
    return {
      state: "queued",
      reason: "dm",
      addressed: true,
      closeRequest,
      expireRequest,
      trigger: sender.role === "operator" ? "operator" : "peer",
    };
  }

  // Group routing.
  if (hasLeading) {
    if (mentionMe) {
      return {
        state: "queued",
        reason: "mention",
        addressed: true,
        closeRequest,
        expireRequest,
        trigger: sender.role === "operator" ? "operator" : "peer",
      };
    }
    // A leading address takes precedence over reply routing: this message is
    // addressed to someone else, so it neither wakes us nor closes our request.
    return { state: "history_only", reason: "addressed_elsewhere" };
  }

  if (replyQualifies) {
    return {
      state: "queued",
      reason: "reply_to_open_request",
      addressed: true,
      closeRequest,
      expireRequest,
      trigger: sender.role === "operator" ? "operator" : "peer",
    };
  }

  if (input.chatMode === "participate") {
    return {
      state: "queued",
      reason: "participate",
      addressed: false,
      expireRequest,
      trigger: sender.role === "operator" ? "operator" : "peer",
    };
  }

  return { state: "history_only", reason: "not_addressed", expireRequest };
}

export interface PeerBudgetSnapshot {
  nowMs: number;
  config?: BudgetConfig;
  peerTurnTimestampsForChat: number[];
  peerTurnTimestampsProfile: number[];
  consecutivePeerWakes: number;
  trigger: "operator" | "peer";
}

export type PeerBudgetDecision =
  | { allowed: true; counted: boolean }
  | {
      allowed: false;
      reason: "chat_turn_budget" | "profile_turn_budget" | "consecutive_peer_wakes";
    };

export function checkPeerDispatchBudget(snapshot: PeerBudgetSnapshot): PeerBudgetDecision {
  if (snapshot.trigger !== "peer") return { allowed: true, counted: false };
  const cfg = snapshot.config ?? DEFAULT_BUDGET;
  const cutoff = snapshot.nowMs - cfg.windowMs;
  const inChat = snapshot.peerTurnTimestampsForChat.filter((t) => t > cutoff).length;
  const profile = snapshot.peerTurnTimestampsProfile.filter((t) => t > cutoff).length;
  if (inChat >= cfg.peerTurnsPerChat) return { allowed: false, reason: "chat_turn_budget" };
  if (profile >= cfg.peerTurnsProfile) return { allowed: false, reason: "profile_turn_budget" };
  if (snapshot.consecutivePeerWakes >= cfg.consecutivePeerWakesPerChat) {
    return { allowed: false, reason: "consecutive_peer_wakes" };
  }
  return { allowed: true, counted: true };
}

export function outboundSendsInWindow(timestamps: number[], nowMs: number, config: BudgetConfig = DEFAULT_BUDGET): number {
  const cutoff = nowMs - config.windowMs;
  return timestamps.filter((t) => t > cutoff).length;
}

export function checkOutboundBudget(
  timestamps: number[],
  nowMs: number,
  config: BudgetConfig = DEFAULT_BUDGET,
): { allowed: boolean; used: number } {
  const used = outboundSendsInWindow(timestamps, nowMs, config);
  return { allowed: used < config.outboundSends, used };
}

export interface PendingChatSummary {
  chatRef: string;
  observedAt: number[];
  lastDispatchedAt: number | null;
}

/**
 * Debounce 2s per chat, then choose fairly across chats: least recently
 * dispatched chat first, then oldest arrival, then ref for determinism.
 */
export function selectNextBatchChat(
  chats: PendingChatSummary[],
  nowMs: number,
  debounceMs: number = DEFAULT_BUDGET.debounceMs,
): { chatRef: string; dueAt: number } | null {
  const ready: Array<{ chatRef: string; dueAt: number; lastDispatchedAt: number }> = [];
  for (const chat of chats) {
    if (chat.observedAt.length === 0) continue;
    const latest = Math.max(...chat.observedAt);
    const dueAt = latest + debounceMs;
    if (dueAt <= nowMs) {
      ready.push({ chatRef: chat.chatRef, dueAt, lastDispatchedAt: chat.lastDispatchedAt ?? 0 });
    }
  }
  if (ready.length === 0) return null;
  ready.sort((a, b) => {
    if (a.lastDispatchedAt !== b.lastDispatchedAt) return a.lastDispatchedAt - b.lastDispatchedAt;
    if (a.dueAt !== b.dueAt) return a.dueAt - b.dueAt;
    return a.chatRef < b.chatRef ? -1 : a.chatRef > b.chatRef ? 1 : 0;
  });
  const pick = ready[0]!;
  return { chatRef: pick.chatRef, dueAt: pick.dueAt };
}

/**
 * Deduplicate and order operator controls. A control is stale if its sender
 * timestamp is older than the last applied control from the same operator, or
 * if equal-timestamped and its local Core id is not strictly newer.
 */
export interface OperatorControlRecord {
  msgId: number;
  senderRef: string;
  messageTs: number;
  receivedTs: number;
  command: OperatorCommand;
}

export interface OperatorControlLast {
  senderRef: string;
  messageTs: number;
  msgId: number;
  command: OperatorCommand;
}

export function classifyOperatorControlOrdering(
  record: OperatorControlRecord,
  last: OperatorControlLast | null,
  seenMsgIds: Set<number>,
): { action: "apply" | "ignore_stale" | "ignore_duplicate"; reason: string } {
  if (seenMsgIds.has(record.msgId)) return { action: "ignore_duplicate", reason: "duplicate_control" };
  if (!last || last.senderRef !== record.senderRef) return { action: "apply", reason: "first_control" };
  if (record.messageTs < last.messageTs) return { action: "ignore_stale", reason: "older_sender_timestamp" };
  if (record.messageTs === last.messageTs && record.msgId <= last.msgId) {
    return { action: "ignore_stale", reason: "same_timestamp_lower_id" };
  }
  return { action: "apply", reason: "newer_control" };
}

export function classifyBatchTrigger(roles: Array<ContactRole | "self" | null>): "operator" | "peer" {
  return roles.some((r) => r === "operator") ? "operator" : "peer";
}
