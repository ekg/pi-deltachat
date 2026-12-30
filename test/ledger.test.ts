import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openLedger, type Ledger } from "../src/ledger.ts";
import { DcError } from "../src/errors.ts";
import { chatRefFromCoreChatId, contactRefFromFingerprint, messageRefFromCoreMessageId } from "../src/refs.ts";

function tempLedger(name = "p1"): { dir: string; file: string; ledger: Ledger; generation: string; salt: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dc-ledger-"));
  const file = path.join(dir, "ledger.sqlite");
  const opened = openLedger(file, name, null);
  return { dir, file, ledger: opened.ledger, generation: opened.generation, salt: opened.salt };
}

function rowInput(ledger: Ledger, generation: string, chatRef: string, msgId: number, extra: Record<string, unknown> = {}) {
  return {
    profileGeneration: generation,
    coreMsgId: msgId,
    chatRef,
    coreChatId: 10,
    senderRef: "ct_peer",
    senderAlias: "lean",
    senderRole: "peer",
    observedAt: 1000,
    state: "queued" as const,
    reason: "dm",
    contentDigest: "digest",
    messageTs: 1000,
    receivedTs: 1000,
    parentRef: null,
    ...extra,
  };
}

test("ledger creation is owner-only and binding/generation are enforced", () => {
  const t = tempLedger();
  try {
    const mode = fs.statSync(t.dir).mode & 0o777;
    assert.equal(mode, 0o700);
    const fileMode = fs.statSync(t.file).mode & 0o777;
    assert.equal(fileMode, 0o600);
    assert.ok(t.generation.length > 5);
    assert.ok(t.salt.length > 10);
    assert.equal(t.ledger.getMeta("schema_version"), "1");
    t.ledger.setMeta("k", "v");
    t.ledger.close();
    const reopened = openLedger(t.file, "p1", t.generation);
    assert.equal(reopened.created, false);
    assert.equal(reopened.ledger.getMeta("k"), "v");
    assert.equal(reopened.salt, t.salt);
    reopened.ledger.close();
    assert.throws(() => openLedger(t.file, "other", null), /profile binding mismatch/);
    assert.throws(() => openLedger(t.file, "p1", "wrong-generation"), /generation/);
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("incoming IDs are inserted once per generation", () => {
  const t = tempLedger();
  try {
    const chatRef = chatRefFromCoreChatId(t.salt, 10);
    const input = rowInput(t.ledger, t.generation, chatRef, 42);
    assert.equal(t.ledger.insertIncomingIfNew(input), true);
    assert.equal(t.ledger.insertIncomingIfNew(input), false);
    const got = t.ledger.getIncoming(42)!;
    assert.equal(got.state, "queued");
    assert.equal(got.senderAlias, "lean");
    assert.equal(t.ledger.countPendingByChat(chatRef), 1);
    assert.ok(t.ledger.getKnownIncomingIds(chatRef).has(42));
  } finally {
    t.ledger.close();
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("policy approval refuses alias collisions, revoke invalidates queued dispatches", () => {
  const t = tempLedger();
  try {
    const chatRef = chatRefFromCoreChatId(t.salt, 10);
    const fp = "A".repeat(40);
    const ref = contactRefFromFingerprint(fp);
    const res = t.ledger.approveContact({
      ref,
      fingerprint: fp,
      alias: "Lean",
      role: "peer",
      coreContactId: 10,
      address: "lean@relay.test",
      displayName: "Lean",
      authName: "Lean",
      now: 100,
    });
    assert.equal(res.revision, 1);
    assert.equal(t.ledger.listPolicy().length, 1);
    assert.throws(
      () =>
        t.ledger.approveContact({
          ref: "ct_other",
          fingerprint: "B".repeat(40),
          alias: "lean",
          role: "peer",
          coreContactId: 11,
          address: null,
          displayName: null,
          authName: null,
          now: 101,
        }),
      /alias already in use/,
    );
    t.ledger.insertIncomingIfNew(rowInput(t.ledger, t.generation, chatRef, 5, { senderRef: ref }));
    t.ledger.insertIncomingIfNew(rowInput(t.ledger, t.generation, chatRef, 6, { senderRef: ref, state: "held" }));
    const rev = t.ledger.revokeContact(ref, 200);
    assert.equal(rev.invalidated, 1);
    assert.equal(rev.contact?.revokedAt, 200);
    assert.equal(t.ledger.getIncoming(5)?.state, "held");
    assert.equal(t.ledger.getIncoming(5)?.reason, "revoked_sender");
    assert.equal(t.ledger.getIncoming(6)?.state, "held");
    assert.equal(t.ledger.getPolicyByRef(ref), null);
    // Alias is free after revoke.
    t.ledger.approveContact({
      ref: "ct_other",
      fingerprint: "B".repeat(40),
      alias: "lean",
      role: "peer",
      coreContactId: 11,
      address: null,
      displayName: null,
      authName: null,
      now: 201,
    });
    assert.equal(t.ledger.listPolicy().length, 1);
    assert.equal(t.ledger.policyRevision, 3);
  } finally {
    t.ledger.close();
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("chats persist modes and consecutive wake counters", () => {
  const t = tempLedger();
  try {
    const chatRef = chatRefFromCoreChatId(t.salt, 10);
    t.ledger.upsertChat({ chatRef, coreChatId: 10, generation: t.generation, name: "Plateau", chatType: "Group", now: 100 });
    assert.equal(t.ledger.setChatMode(chatRef, "participate"), true);
    assert.equal(t.ledger.getChatByRef(chatRef)?.mode, "participate");
    assert.equal(t.ledger.incrementConsecutivePeerWakes(chatRef), 1);
    assert.equal(t.ledger.incrementConsecutivePeerWakes(chatRef), 2);
    t.ledger.resetConsecutivePeerWakes(chatRef);
    assert.equal(t.ledger.getChatByRef(chatRef)?.consecutivePeerWakes, 0);
  } finally {
    t.ledger.close();
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("holds warn at most once per hold and release cleanly", () => {
  const t = tempLedger();
  try {
    const a = t.ledger.setHold({ scope: "chat", chatRef: "ch_x", kind: "membership", reason: "untrusted", now: 1 });
    assert.equal(a.shouldWarn, true);
    t.ledger.markHoldWarned(a.holdId, 2);
    const b = t.ledger.setHold({ scope: "chat", chatRef: "ch_x", kind: "membership", reason: "untrusted", now: 3 });
    assert.equal(b.shouldWarn, false);
    assert.equal(b.holdId, a.holdId);
    const c = t.ledger.setHold({ scope: "chat", chatRef: "ch_x", kind: "membership", reason: "identity_changed", now: 4 });
    assert.equal(c.holdId, a.holdId);
    assert.equal(c.shouldWarn, false);
    assert.equal(t.ledger.listActiveHolds().length, 1);
    t.ledger.releaseHold(a.holdId, 5);
    assert.equal(t.ledger.listActiveHolds().length, 0);
  } finally {
    t.ledger.close();
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("pause preserves pending as held; resume clears loop holds and leaves stale review without a burst", () => {
  const t = tempLedger();
  try {
    const chatRef = chatRefFromCoreChatId(t.salt, 10);
    t.ledger.upsertChat({ chatRef, coreChatId: 10, generation: t.generation, name: "Plateau", chatType: "Group", now: 1 });
    t.ledger.insertIncomingIfNew(rowInput(t.ledger, t.generation, chatRef, 1, { state: "queued" }));
    t.ledger.insertIncomingIfNew(rowInput(t.ledger, t.generation, chatRef, 2, { state: "queued" }));
    const loopHold = t.ledger.setHold({ scope: "chat", chatRef, kind: "loop", reason: "loop_budget_chat", now: 10 });
    const coreHold = t.ledger.setHold({ scope: "profile", chatRef: null, kind: "core", reason: "core_restarting", now: 10 });
    t.ledger.holdQueuedForPause(20);
    assert.equal(t.ledger.paused, true);
    assert.equal(t.ledger.getIncoming(1)?.state, "held");
    assert.equal(t.ledger.getIncoming(1)?.reason, "paused");
    const res = t.ledger.resumeAndMarkStale(30);
    assert.equal(t.ledger.paused, false);
    assert.equal(res.releasedHolds, 1);
    assert.equal(res.staleRows, 2);
    assert.equal(t.ledger.getIncoming(1)?.state, "held");
    assert.equal(t.ledger.getIncoming(1)?.reason, "stale_review");
    assert.equal(t.ledger.getIncoming(2)?.reason, "stale_review");
    // Loop hold released, core hold preserved.
    const active = t.ledger.listActiveHolds();
    assert.equal(active.length, 1);
    assert.equal(active[0]!.holdId, coreHold.holdId);
    assert.notEqual(active[0]!.holdId, loopHold.holdId);
    assert.equal(t.ledger.listQueuedChats().length, 0);
  } finally {
    t.ledger.close();
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("batch lifecycle: unique batch id, conflict rollback, inject/complete/uncertain/requeue", () => {
  const t = tempLedger();
  try {
    const chatRef = chatRefFromCoreChatId(t.salt, 10);
    t.ledger.upsertChat({ chatRef, coreChatId: 10, generation: t.generation, name: "Plateau", chatType: "Group", now: 1 });
    t.ledger.insertIncomingIfNew(rowInput(t.ledger, t.generation, chatRef, 11));
    const rows = t.ledger.listQueuedForChat(chatRef);
    t.ledger.createBatchWithRows({
      batchId: "batch-1",
      chatRef,
      rows,
      triggerKind: "peer",
      piSessionRef: "sess-1",
      now: 100,
      countPeerTurn: true,
    });
    assert.equal(t.ledger.getIncoming(11)?.state, "dispatching");
    assert.equal(t.ledger.getIncoming(11)?.batchId, "batch-1");
    assert.equal(t.ledger.getBatch("batch-1")?.state, "dispatching");
    assert.equal(t.ledger.getBudgetTimestamps("peer_turn_chat", 0, chatRef).length, 1);
    assert.equal(t.ledger.getBudgetTimestamps("peer_turn_profile", 0).length, 1);
    assert.equal(t.ledger.getChatByRef(chatRef)?.consecutivePeerWakes, 1);
    // Same rows cannot be claimed twice.
    assert.throws(
      () =>
        t.ledger.createBatchWithRows({
          batchId: "batch-2",
          chatRef,
          rows,
          triggerKind: "peer",
          piSessionRef: "sess-1",
          now: 101,
          countPeerTurn: true,
        }),
      /no longer queued/,
    );
    t.ledger.markBatchInjected("batch-1", "sess-1", 110);
    assert.equal(t.ledger.getBatch("batch-1")?.state, "injected");
    assert.equal(t.ledger.getIncoming(11)?.state, "injected");
    t.ledger.markBatchTurnComplete("batch-1", 120, true);
    assert.equal(t.ledger.getBatch("batch-1")?.state, "turn_complete");
    assert.equal(t.ledger.getBatch("batch-1")?.unanswered, true);
    assert.equal(t.ledger.getIncoming(11)?.turnCompletedAt, 120);
    // Uncertain batch can be requeued for explicit retry.
    t.ledger.insertIncomingIfNew(rowInput(t.ledger, t.generation, chatRef, 12));
    t.ledger.createBatchWithRows({
      batchId: "batch-3",
      chatRef,
      rows: t.ledger.listQueuedForChat(chatRef),
      triggerKind: "operator",
      piSessionRef: "sess-1",
      now: 200,
      countPeerTurn: false,
    });
    t.ledger.markBatchUncertain("batch-3", "ambiguous", 210);
    assert.equal(t.ledger.getIncoming(12)?.state, "uncertain");
    assert.equal(t.ledger.requeueBatch("batch-3"), 1);
    assert.equal(t.ledger.getIncoming(12)?.state, "queued");
    assert.equal(t.ledger.listQueuedForChat(chatRef).length, 1);
  } finally {
    t.ledger.close();
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("outgoing dedup keys, states, requests and answers stay distinct", () => {
  const t = tempLedger();
  try {
    const chatRef = chatRefFromCoreChatId(t.salt, 10);
    const msgRef = messageRefFromCoreMessageId(t.salt, 77);
    const row = t.ledger.insertOutgoingIntent({
      opId: "op-1",
      toolCallKey: "sess#call-1",
      requestKey: "request:req-1",
      chatRef,
      coreChatId: 10,
      inputDigest: "digest-1",
      requestId: "req-1",
      replyParentRef: null,
      replyParentCoreId: null,
      now: 1000,
      batchId: "batch-1",
      fileName: null,
      fileBytes: null,
    });
    assert.equal(row.state, "intent");
    assert.equal(t.ledger.getOutgoingByToolCallKey("sess#call-1")?.opId, "op-1");
    assert.equal(t.ledger.getOutgoingByRequestKey("request:req-1")?.opId, "op-1");
    assert.throws(() => {
      t.ledger.insertOutgoingIntent({
        opId: "op-2",
        toolCallKey: "sess#call-2",
        requestKey: "request:req-1",
        chatRef,
        coreChatId: 10,
        inputDigest: "digest-2",
        requestId: "req-1",
        replyParentRef: null,
        replyParentCoreId: null,
        now: 1001,
        batchId: null,
        fileName: null,
        fileBytes: null,
      });
    }, /UNIQUE/);
    t.ledger.setOutgoingAccepted("op-1", 77, msgRef, 20, 1010);
    t.ledger.insertRequest({
      requestId: "req-1",
      opId: "op-1",
      chatRef,
      coreChatId: 10,
      requestMsgId: 77,
      requestMsgRef: msgRef,
      createdAt: 1010,
      expiresAt: 2000,
    });
    assert.equal(t.ledger.getOpenRequestByMessageId(77)?.requestId, "req-1");
    t.ledger.setOutgoingTransportDelivered("op-1", 26, 1020);
    assert.equal(t.ledger.getOutgoing("op-1")?.state, "transport_delivered");
    // Transport delivery is not a remote answer.
    assert.equal(t.ledger.getOutgoing("op-1")?.answeredAt, null);
    assert.equal(t.ledger.getRequest("req-1")?.state, "open");
    // A read receipt state (28) still is not an answer.
    t.ledger.updateOutgoingCoreState("op-1", 28, 1030);
    t.ledger.setOutgoingTransportDelivered("op-1", 28, 1030);
    assert.equal(t.ledger.getOutgoing("op-1")?.answeredAt, null);
    // Native reply closes open request and marks the outgoing answered.
    assert.equal(t.ledger.closeRequest("req-1", "m_reply", 1040, "reply_to_open_request"), true);
    assert.equal(t.ledger.closeRequest("req-1", "m_reply2", 1041, "reply_to_open_request"), false);
    t.ledger.setOutgoingAnswered("op-1", "m_reply", 1040);
    const out = t.ledger.getOutgoing("op-1")!;
    assert.equal(out.answeredAt, 1040);
    assert.equal(out.answerRef, "m_reply");
    assert.equal(out.state, "transport_delivered");
    // Transport failure is distinct.
    t.ledger.setOutgoingFailed("op-1", "smtp 500", 24, 1050);
    assert.equal(t.ledger.getOutgoing("op-1")?.state, "failed");
    assert.equal(t.ledger.getOutgoing("op-1")?.error, "smtp 500");
    // Request expiry.
    t.ledger.insertRequest({
      requestId: "req-2",
      opId: "op-1",
      chatRef,
      coreChatId: 10,
      requestMsgId: 78,
      requestMsgRef: messageRefFromCoreMessageId(t.salt, 78),
      createdAt: 1000,
      expiresAt: 1100,
    });
    const expired = t.ledger.expireRequests(1200);
    assert.equal(expired.length, 1);
    assert.equal(t.ledger.getRequest("req-2")?.state, "expired");
    assert.equal(t.ledger.getExpiredRequestCount(), 1);
  } finally {
    t.ledger.close();
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("operator control ordering persistence, budgets and proposals", () => {
  const t = tempLedger();
  try {
    t.ledger.recordOperatorCommand({
      coreMsgId: 1,
      chatRef: "ch_x",
      senderRef: "ct_op",
      command: "/dc pause",
      messageTs: 100,
      receivedTs: 110,
      disposition: "applied",
      appliedAt: 110,
    });
    t.ledger.recordOperatorCommand({
      coreMsgId: 1,
      chatRef: "ch_x",
      senderRef: "ct_op",
      command: "/dc pause",
      messageTs: 100,
      receivedTs: 110,
      disposition: "applied",
      appliedAt: 111,
    });
    assert.equal(t.ledger.hasOperatorCommand(1), true);
    assert.equal(t.ledger.getLastAppliedOperatorControl("ct_op")?.msgId, 1);
    t.ledger.recordOperatorCommand({
      coreMsgId: 2,
      chatRef: "ch_x",
      senderRef: "ct_op",
      command: "/dc status",
      messageTs: 90,
      receivedTs: 120,
      disposition: "ignore_stale",
      appliedAt: 120,
    });
    assert.equal(t.ledger.getLastAppliedOperatorControl("ct_op")?.msgId, 1);

    t.ledger.recordOutboundSendBudget("op-1", "ch_x", 1000);
    t.ledger.recordOutboundSendBudget("op-1", "ch_x", 1001);
    assert.equal(t.ledger.hasOutboundSendBudget("op-1"), true);
    assert.equal(t.ledger.getBudgetTimestamps("outbound_send", 0).length, 1);
    t.ledger.pruneBudgetEvents(1001);
    assert.equal(t.ledger.getBudgetTimestamps("outbound_send", 0).length, 0);

    const pid = t.ledger.createProposal({
      kind: "group_create",
      name: "Plateau",
      chatRef: null,
      contactRefs: ["ct_peer"],
      requestedByBatch: "batch-1",
      now: 100,
    });
    assert.equal(t.ledger.getProposal(pid)?.state, "pending");
    t.ledger.setProposalState(pid, "executed", { ok: true }, 200);
    assert.equal(t.ledger.getProposal(pid)?.state, "executed");
    assert.deepEqual(t.ledger.getProposal(pid)?.result, { ok: true });
  } finally {
    t.ledger.close();
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test("symlink ledger is rejected", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dc-ledger-"));
  try {
    const target = path.join(dir, "target");
    fs.writeFileSync(target, "");
    const link = path.join(dir, "ledger.sqlite");
    fs.symlinkSync(target, link);
    assert.throws(() => openLedger(link, "p1", null), (err: unknown) => err instanceof DcError && err.code === "path_rejected");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("completed injected rows stop being pending; uncertain injected batches can be requeued", () => {
  const t = tempLedger();
  try {
    const chatRef = chatRefFromCoreChatId(t.salt, 10);
    t.ledger.upsertChat({ chatRef, coreChatId: 10, generation: t.generation, name: "Plateau", chatType: "Group", now: 1 });
    t.ledger.insertIncomingIfNew(rowInput(t.ledger, t.generation, chatRef, 21));
    t.ledger.createBatchWithRows({
      batchId: "b-inj",
      chatRef,
      rows: t.ledger.listQueuedForChat(chatRef),
      triggerKind: "peer",
      piSessionRef: "sess",
      now: 10,
      countPeerTurn: true,
    });
    t.ledger.markBatchInjected("b-inj", "sess", 20);
    assert.equal(t.ledger.countPendingByChat(chatRef), 1);
    assert.equal(t.ledger.listPendingRows().length, 1);
    t.ledger.markBatchTurnComplete("b-inj", 30, false);
    assert.equal(t.ledger.countPendingByChat(chatRef), 0);
    assert.equal(t.ledger.listPendingRows().length, 0);
    // Injected row of an uncertain batch becomes uncertain and can be requeued.
    t.ledger.insertIncomingIfNew(rowInput(t.ledger, t.generation, chatRef, 22));
    t.ledger.createBatchWithRows({
      batchId: "b-inj2",
      chatRef,
      rows: t.ledger.listQueuedForChat(chatRef),
      triggerKind: "peer",
      piSessionRef: "sess",
      now: 40,
      countPeerTurn: true,
    });
    t.ledger.markBatchInjected("b-inj2", "sess", 50);
    t.ledger.markBatchUncertain("b-inj2", "evidence lost", 60);
    assert.equal(t.ledger.getIncoming(22)?.state, "uncertain");
    assert.equal(t.ledger.getBatch("b-inj2")?.state, "uncertain");
    assert.equal(t.ledger.requeueBatch("b-inj2"), 1);
    assert.equal(t.ledger.getIncoming(22)?.state, "queued");
    // Requeue with no eligible rows leaves the batch unchanged.
    assert.equal(t.ledger.requeueBatch("b-inj2"), 0);
    assert.equal(t.ledger.getBatch("b-inj2")?.state, "dismissed");
    // Deleted/blocked chat cancels queued rows and releases membership holds.
    const hold = t.ledger.setHold({ scope: "chat", chatRef, kind: "membership", reason: "x", now: 70 });
    assert.ok(hold.holdId);
    const miss = t.ledger.handleMissingChat(10, 80);
    assert.equal(miss.cancelled, 1);
    assert.equal(t.ledger.getIncoming(22)?.state, "ignored");
    assert.equal(t.ledger.getIncoming(22)?.reason, "chat_unavailable");
    assert.equal(t.ledger.getActiveHold("chat", chatRef), null);
  } finally {
    t.ledger.close();
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});
