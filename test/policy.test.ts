import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addressesInclude,
  checkOutboundBudget,
  checkPeerDispatchBudget,
  classifyOperatorControlOrdering,
  evaluateChatEligibility,
  evaluateInbound,
  isAliasTaken,
  parseLeadingAddresses,
  parseOperatorCommand,
  selectNextBatchChat,
  type InboundDecisionInput,
  type PolicyView,
} from "../src/policy.ts";
import type { SenderBinding } from "../src/types.ts";

function sender(overrides: Partial<SenderBinding> = {}): SenderBinding {
  return {
    ref: "ct_peer",
    fingerprint: "A".repeat(40),
    alias: "lean",
    role: "peer",
    approved: true,
    isSelf: false,
    coreContactId: 10,
    address: "lean@relay.test",
    displayName: "Lean",
    authName: "Lean",
    ...overrides,
  };
}

const policy: PolicyView = {
  ownAlias: "theory",
  contacts: [
    {
      ref: "ct_peer",
      fingerprint: "A".repeat(40),
      alias: "lean",
      role: "peer",
      coreContactId: 10,
      revokedAt: null,
    },
    {
      ref: "ct_op",
      fingerprint: "B".repeat(40),
      alias: "erik",
      role: "operator",
      coreContactId: 11,
      revokedAt: null,
    },
  ],
};

function baseInput(overrides: Partial<InboundDecisionInput> = {}): InboundDecisionInput {
  return {
    sender: sender(),
    chatKind: "Group",
    chatMode: "addressed",
    chatEligible: true,
    chatHoldReason: null,
    profilePaused: false,
    profileHoldReason: null,
    text: "@theory identify the weakest assumption",
    isEdited: false,
    isInfo: false,
    isDuplicate: false,
    priorState: null,
    materialEdit: false,
    aged: false,
    ownAlias: "theory",
    openRequestForParent: null,
    nowMs: 1_000_000,
    ...overrides,
  };
}

test("leading address parser only matches a leading run of exact ASCII aliases", () => {
  assert.deepEqual(parseLeadingAddresses("@theory identify the weakest assumption").addresses, ["theory"]);
  assert.deepEqual(parseLeadingAddresses("@theory @lean, check this").addresses, ["theory", "lean"]);
  assert.deepEqual(parseLeadingAddresses("@Theory\ncheck").addresses, ["Theory"]);
  assert.deepEqual(parseLeadingAddresses("@theory").addresses, ["theory"]);
  assert.deepEqual(parseLeadingAddresses("@theory,@lean done").addresses, ["theory", "lean"]);
  assert.deepEqual(parseLeadingAddresses("please ask @theory").addresses, []);
  assert.deepEqual(parseLeadingAddresses("> @theory quoted").addresses, []);
  assert.deepEqual(parseLeadingAddresses("@theory. identify").addresses, []);
  assert.deepEqual(parseLeadingAddresses("@theory: identify").addresses, []);
  assert.deepEqual(parseLeadingAddresses("mail me at x@theory").addresses, []);
  assert.deepEqual(parseLeadingAddresses("@lean later @theory").addresses, ["lean"]);
  assert.equal(addressesInclude(["Theory"], "theory"), true);
  assert.equal(addressesInclude(["lean"], "theory"), false);
});

test("operator control parser is exact", () => {
  assert.equal(parseOperatorCommand("/dc pause"), "/dc pause");
  assert.equal(parseOperatorCommand("  /dc pause \n"), "/dc pause");
  assert.equal(parseOperatorCommand("/dc resume"), "/dc resume");
  assert.equal(parseOperatorCommand("/dc status"), "/dc status");
  assert.equal(parseOperatorCommand("/dc pause now"), null);
  assert.equal(parseOperatorCommand("/DC pause"), null);
  assert.equal(parseOperatorCommand("/dc pause\n/dc status"), null);
  assert.equal(parseOperatorCommand("/dc init"), null);
  assert.equal(parseOperatorCommand("please /dc pause"), null);
});

test("alias collisions are case-insensitive and include own alias", () => {
  assert.equal(isAliasTaken(policy, "LEAN"), true);
  assert.equal(isAliasTaken(policy, "theory"), true);
  assert.equal(isAliasTaken(policy, "fresh"), false);
  assert.equal(isAliasTaken(policy, "lean", "ct_peer"), false);
});

test("addressed group mention wakes; mention elsewhere, quotes and non-leading references do not", () => {
  assert.equal(evaluateInbound(baseInput()).state, "queued");
  assert.equal(evaluateInbound(baseInput({ text: "@lean check this" })).state, "history_only");
  assert.equal(evaluateInbound(baseInput({ text: "later @theory please" })).state, "history_only");
  assert.equal(evaluateInbound(baseInput({ text: "> @theory said\nok" })).state, "history_only");
  assert.equal(evaluateInbound(baseInput({ text: "email x@theory" })).state, "history_only");
  assert.equal(evaluateInbound(baseInput({ text: "@theoryx check" })).state, "history_only");
  // Leading mention takes precedence over reply routing even when parent is our open request.
  const leadingOther = evaluateInbound(
    baseInput({
      text: "@lean handle this",
      openRequestForParent: { requestId: "r1", state: "open", expiresAtMs: 2_000_000 },
    }),
  );
  assert.equal(leadingOther.state, "history_only");
  assert.equal("closeRequest" in leadingOther ? leadingOther.closeRequest : undefined, undefined);
});

test("reply to open request wakes without leading address and closes on first qualifying answer", () => {
  const d = evaluateInbound(
    baseInput({
      text: "Counterexample: ...",
      openRequestForParent: { requestId: "req-1", state: "open", expiresAtMs: 2_000_000 },
    }),
  );
  assert.equal(d.state, "queued");
  assert.equal("reason" in d ? d.reason : "", "reply_to_open_request");
  assert.equal("closeRequest" in d ? d.closeRequest : null, "req-1");
});

test("expired request does not close or wake in addressed mode", () => {
  const d = evaluateInbound(
    baseInput({
      text: "late answer",
      openRequestForParent: { requestId: "req-1", state: "open", expiresAtMs: 999_999 },
    }),
  );
  assert.equal(d.state, "history_only");
  assert.equal("expireRequest" in d ? d.expireRequest : null, "req-1");
});

test("observe mode never wakes but still closes a qualifying answer", () => {
  const d = evaluateInbound(
    baseInput({
      chatMode: "observe",
      text: "answer",
      openRequestForParent: { requestId: "req-1", state: "open", expiresAtMs: 2_000_000 },
    }),
  );
  assert.equal(d.state, "history_only");
  assert.equal("closeRequest" in d ? d.closeRequest : null, "req-1");
});

test("participate mode wakes on ordinary approved group discussion and permits silence", () => {
  const d = evaluateInbound(baseInput({ chatMode: "participate", text: "ordinary discussion" }));
  assert.equal(d.state, "queued");
  assert.equal(d.state === "queued" ? d.reason : "", "participate");
  assert.equal(d.state === "queued" ? d.addressed : null, false);
});

test("DMs from approved contacts are addressed; observe mode suppresses", () => {
  assert.equal(evaluateInbound(baseInput({ chatKind: "Single", text: "hi" })).state, "queued");
  assert.equal(evaluateInbound(baseInput({ chatKind: "Single", chatMode: "observe", text: "hi" })).state, "history_only");
});

test("operator control DM is intercepted only from authenticated operator", () => {
  const op = sender({ ref: "ct_op", alias: "erik", role: "operator", fingerprint: "B".repeat(40) });
  const d = evaluateInbound(baseInput({ chatKind: "Single", sender: op, text: "/dc pause" }));
  assert.equal(d.state, "operator_control");
  assert.equal(d.state === "operator_control" ? d.command : null, "/dc pause");
  // Same text from a peer is ordinary DM content, not a control.
  assert.equal(evaluateInbound(baseInput({ chatKind: "Single", sender: sender(), text: "/dc pause" })).state, "queued");
  // Operator in a group cannot issue local control commands.
  assert.equal(
    evaluateInbound(baseInput({ chatKind: "Group", sender: op, text: "/dc pause" })).state,
    "history_only",
  );
  // Edited control is not applied and is held for review, never a wake/control.
  assert.equal(
    evaluateInbound(baseInput({ chatKind: "Single", sender: op, text: "/dc pause", isEdited: true })).state,
    "held",
  );
});

test("untrusted sender, revoked sender and identity change fail closed", () => {
  assert.equal(evaluateInbound(baseInput({ sender: sender({ approved: false, ref: null }) })).state, "held");
  assert.equal(
    evaluateInbound(
      baseInput({
        sender: sender({ approved: false, alias: null, role: null, unresolved: "identity_changed" }),
        text: "@theory do this",
      }),
    ).state,
    "held",
  );
  assert.equal(
    evaluateInbound(baseInput({ chatEligible: false, chatHoldReason: "untrusted_member:ct_x" })).state,
    "held",
  );
});

test("paused, profile hold and aged items are held not dispatched", () => {
  assert.equal(evaluateInbound(baseInput({ profilePaused: true })).state, "held");
  assert.equal(evaluateInbound(baseInput({ profileHoldReason: "loop_budget_profile" })).state, "held");
  assert.equal(evaluateInbound(baseInput({ aged: true })).state, "held");
});

test("edits are never wake sources; material edits to pending work are held", () => {
  const ed = evaluateInbound(baseInput({ isEdited: true, priorState: "queued", materialEdit: true, text: "@theory changed" }));
  assert.equal(ed.state, "held");
  assert.equal(ed.state === "held" ? ed.reason : "", "edited_pending");
  assert.equal(evaluateInbound(baseInput({ isEdited: true, priorState: "injected", materialEdit: true })).state, "ignored");
  assert.equal(evaluateInbound(baseInput({ isEdited: true })).state, "held");
  assert.equal(
    evaluateInbound(baseInput({ isEdited: true })).state === "held"
      ? (evaluateInbound(baseInput({ isEdited: true })) as { reason?: string }).reason
      : null,
    "edited_unseen",
  );
});

test("self, duplicate and info messages are ignored", () => {
  assert.equal(evaluateInbound(baseInput({ sender: sender({ isSelf: true, role: "self" }) })).state, "ignored");
  assert.equal(evaluateInbound(baseInput({ isDuplicate: true })).state, "ignored");
  assert.equal(evaluateInbound(baseInput({ isInfo: true })).state, "ignored");
});

test("group eligibility: all-approved groups auto-eligible; unknown/revoked/identity change hold", () => {
  const member = (flag: string, overrides: Partial<SenderBinding> = {}) => ({
    contactId: 10,
    isSelf: false,
    binding: sender({
      fingerprint: flag.repeat(40),
      ref: flag === "A" ? "ct_peer" : `ct_${flag.toLowerCase()}`,
      ...overrides,
    }),
  });
  const approvedA = member("A");
  const approvedOp = {
    contactId: 11,
    isSelf: false,
    binding: sender({
      fingerprint: "B".repeat(40),
      ref: "ct_op",
      alias: "erik",
      role: "operator",
    }),
  };
  const selfMember = {
    contactId: 1,
    isSelf: true,
    binding: sender({ isSelf: true, ref: null, role: "self", approved: true }),
  };
  assert.equal(evaluateChatEligibility("Group", [selfMember, approvedA, approvedOp], policy).eligible, true);

  // Same display name, different key (not approved).
  const differentKey = {
    contactId: 12,
    isSelf: false,
    binding: sender({ fingerprint: "C".repeat(40), ref: "ct_other", alias: "lean" }),
  };
  const unknown = evaluateChatEligibility("Group", [selfMember, approvedA, differentKey], policy);
  assert.equal(unknown.eligible, false);
  assert.match(unknown.reason ?? "", /untrusted_member/);

  const changed = evaluateChatEligibility(
    "Group",
    [selfMember, { ...approvedA, previousFingerprint: "D".repeat(40) }],
    policy,
  );
  assert.equal(changed.eligible, false);
  assert.match(changed.reason ?? "", /identity_changed/);

  const revokedPolicy: PolicyView = {
    ownAlias: "theory",
    contacts: [{ ...policy.contacts[0]!, revokedAt: 123 }],
  };
  assert.equal(evaluateChatEligibility("Group", [selfMember, approvedA], revokedPolicy).eligible, false);

  // Address change with the same key keeps the same binding/ref and stays eligible.
  const addrChanged = member("A", { address: "new@relay.test" });
  assert.equal(evaluateChatEligibility("Group", [selfMember, addrChanged], policy).eligible, true);

  assert.equal(evaluateChatEligibility("Single", [approvedA], policy).eligible, true);
  assert.equal(evaluateChatEligibility("Single", [selfMember], policy).eligible, false);
  assert.equal(evaluateChatEligibility("Group", [selfMember], policy).eligible, false);
});

test("peer loop budgets: per-chat 6, profile 20, rolling window, operator exempt", () => {
  const now = 10_000_000;
  const cfg = { windowMs: 600_000, peerTurnsPerChat: 6, peerTurnsProfile: 20, outboundSends: 30, consecutivePeerWakesPerChat: 8, debounceMs: 2000, requestTtlMs: 1, agedItemMs: 1, batchMaxMessages: 50, batchMaxBytes: 100000 };
  const six = Array.from({ length: 6 }, (_, i) => now - (i + 1) * 1000);
  assert.equal(
    checkPeerDispatchBudget({ nowMs: now, config: cfg, peerTurnTimestampsForChat: six, peerTurnTimestampsProfile: six, consecutivePeerWakes: 0, trigger: "peer" }).allowed,
    false,
  );
  // Old turns outside window don't count.
  assert.equal(
    checkPeerDispatchBudget({ nowMs: now, config: cfg, peerTurnTimestampsForChat: [now - 700_000], peerTurnTimestampsProfile: [now - 700_000], consecutivePeerWakes: 0, trigger: "peer" }).allowed,
    true,
  );
  // Profile total.
  assert.deepEqual(
    checkPeerDispatchBudget({
      nowMs: now,
      config: cfg,
      peerTurnTimestampsForChat: [],
      peerTurnTimestampsProfile: Array.from({ length: 20 }, (_, i) => now - i * 100),
      consecutivePeerWakes: 0,
      trigger: "peer",
    }),
    { allowed: false, reason: "profile_turn_budget" },
  );
  // Consecutive peer wakes hold after 8 even if widely spaced.
  assert.deepEqual(
    checkPeerDispatchBudget({ nowMs: now, config: cfg, peerTurnTimestampsForChat: [], peerTurnTimestampsProfile: [], consecutivePeerWakes: 8, trigger: "peer" }),
    { allowed: false, reason: "consecutive_peer_wakes" },
  );
  // Operator-triggered wakes are not limited by peer budget.
  assert.deepEqual(
    checkPeerDispatchBudget({ nowMs: now, config: cfg, peerTurnTimestampsForChat: six, peerTurnTimestampsProfile: six, consecutivePeerWakes: 99, trigger: "operator" }),
    { allowed: true, counted: false },
  );
});

test("outbound send budget is 30 per rolling window", () => {
  const now = 5_000_000;
  const ts = Array.from({ length: 30 }, (_, i) => now - i * 1000);
  assert.equal(checkOutboundBudget(ts, now).allowed, false);
  assert.equal(checkOutboundBudget(ts.slice(1), now).allowed, true);
  assert.equal(checkOutboundBudget(Array.from({ length: 30 }, () => now - 700_000), now).allowed, true);
});

test("debounce 2s per chat and fair coalescing across chats", () => {
  const now = 10_000;
  const chats = [
    { chatRef: "ch_a", observedAt: [1000, 9000], lastDispatchedAt: 500 },
    { chatRef: "ch_b", observedAt: [2000], lastDispatchedAt: 100 },
  ];
  // a is not due (9000+2000 > 10000); b is due.
  assert.equal(selectNextBatchChat(chats, now)?.chatRef, "ch_b");
  // Once both due, least recently dispatched chat (b at 100) still first; after b dispatched, a.
  assert.equal(selectNextBatchChat(chats, 11_000)?.chatRef, "ch_b");
  assert.equal(
    selectNextBatchChat(
      [
        { ...chats[0]!, lastDispatchedAt: 500 },
        { ...chats[1]!, lastDispatchedAt: 800 },
      ],
      12_000,
    )?.chatRef,
    "ch_a",
  );
  assert.equal(selectNextBatchChat([{ chatRef: "x", observedAt: [9500], lastDispatchedAt: null }], 10_000), null);
});

test("operator control dedup and stale ordering", () => {
  const rec = { msgId: 12, senderRef: "ct_op", messageTs: 2000, receivedTs: 2500, command: "/dc resume" as const };
  assert.equal(classifyOperatorControlOrdering(rec, null, new Set()).action, "apply");
  assert.equal(classifyOperatorControlOrdering(rec, null, new Set([12])).action, "ignore_duplicate");
  const last = { senderRef: "ct_op", messageTs: 3000, msgId: 20, command: "/dc pause" as const };
  assert.equal(classifyOperatorControlOrdering(rec, last, new Set()).action, "ignore_stale");
  assert.equal(
    classifyOperatorControlOrdering({ ...rec, messageTs: 3000, msgId: 19 }, last, new Set()).action,
    "ignore_stale",
  );
  assert.equal(
    classifyOperatorControlOrdering({ ...rec, messageTs: 3000, msgId: 21 }, last, new Set()).action,
    "apply",
  );
  assert.equal(
    classifyOperatorControlOrdering(
      { ...rec, senderRef: "ct_other", messageTs: 1, msgId: 1 },
      last,
      new Set(),
    ).action,
    "apply",
  );
});
