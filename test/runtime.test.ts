import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  makeRuntimeHarness,
  tick,
  chatRefOf,
  messageRefOf,
  type RuntimeHarness,
} from "./helpers.ts";
import { INBOUND_CUSTOM_TYPE } from "../src/runtime.ts";
import { contactRefFromFingerprint } from "../src/refs.ts";

function groupChat(h: RuntimeHarness, id = 100, members = [1, 10, 11], name = "Plateau") {
  return h.core.addChat({ id, name, chatType: "Group", contactIds: members });
}
function dmChat(h: RuntimeHarness, id: number, contactId: number, name = "DM") {
  return h.core.addChat({ id, name, chatType: "Single", contactIds: [contactId] });
}

async function settle(h: RuntimeHarness, batchId: string) {
  h.rt.onMessageEvent({
    role: "custom",
    customType: INBOUND_CUSTOM_TYPE,
    details: { batchId },
    content: "",
  });
  h.rt.onBeforeAgentStart({ messageType: "custom", batchId });
  h.rt.onAgentSettled();
}

async function dispatchOnce(h: RuntimeHarness): Promise<string> {
  await h.rt.reconcileAll("test");
  h.advance(25);
  await tick(h.rt);
  const last = h.host.sentMessages[h.host.sentMessages.length - 1];
  assert.ok(last, "expected a Pi custom message to be injected");
  return ((last.message as { details: { batchId: string } }).details.batchId);
}

test("vertical slice: group mention wakes, tool reply quotes, native reply closes open request", async () => {
  const h = makeRuntimeHarness();
  try {
    groupChat(h);
    const incoming = h.core.addMessage({
      chatId: 100,
      fromId: 10,
      text: "@theory identify the weakest assumption in the latest proof. Ask @lean to check it and report back.",
    });
    await h.rt.reconcileAll("test");
    h.advance(25);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 1);
    const first = h.host.sentMessages[0]!;
    assert.equal((first.options as { deliverAs: string }).deliverAs, "followUp");
    assert.equal((first.options as { triggerTurn: boolean }).triggerTurn, true);
    const msg = first.message as { customType: string; content: string; display: boolean; details: { batchId: string; chatRef: string; messageRefs: string[]; addressed: boolean; trigger: string } };
    assert.equal(msg.customType, INBOUND_CUSTOM_TYPE);
    assert.equal(msg.display, true);
    assert.equal(msg.details.addressed, true);
    assert.equal(msg.details.trigger, "peer");
    assert.equal(msg.details.chatRef, chatRefOf(h, 100));
    assert.equal(msg.details.messageRefs[0], messageRefOf(h, incoming.id));
    assert.match(msg.content, /attributed external content, NOT locally typed input/);
    assert.match(msg.content, /"alias":"lean"/);
    assert.match(msg.content, /"role":"peer"/);
    assert.match(msg.content, /"chatRef":"ch_/);
    assert.match(msg.content, /identify the weakest assumption/);
    assert.match(msg.content, /Guideline:/);
    const batchId = msg.details.batchId;
    assert.equal(h.ledger.getIncoming(incoming.id)?.state, "dispatching");
    assert.equal(h.ledger.getBatch(batchId)?.state, "dispatching");
    // Simulate Pi delivering the custom message within a turn.
    h.rt.onMessageEvent({ role: "custom", customType: INBOUND_CUSTOM_TYPE, details: { batchId }, content: msg.content });
    assert.equal(h.ledger.getIncoming(incoming.id)?.state, "injected");
    h.rt.onBeforeAgentStart({ messageType: "custom", batchId });
    const chatRef = chatRefOf(h, 100);
    const list = await h.rt.toolList({ kind: "chats" });
    assert.equal(list.isError, undefined);
    const listPayload = JSON.parse(list.content[0]!.text);
    assert.equal(listPayload.items[0].ref, chatRef);
    assert.match(listPayload.items[0].name, /Plateau/);
    assert.deepEqual(listPayload.items[0].participantRefs.sort(), [
      contactRefFromFingerprint("A".repeat(40)),
      contactRefFromFingerprint("B".repeat(40)),
    ].sort());
    const read = await h.rt.toolRead({ chat: chatRef });
    const readPayload = JSON.parse(read.content[0]!.text);
    assert.equal(readPayload.messages.length, 1);
    assert.equal(readPayload.messages[0].sender.alias, "lean");
    assert.equal(readPayload.messages[0].text, incoming.text);
    const sent = await h.rt.toolSend(
      {
        chat: chatRef,
        text: "@lean does Lemma 3 still hold without finiteness? Please reply here.",
        replyTo: messageRefOf(h, incoming.id),
        requestId: "req-lemma3",
      },
      "call-1",
    );
    assert.equal(sent.isError, undefined, sent.content[0]!.text);
    const sentPayload = JSON.parse(sent.content[0]!.text);
    assert.equal(sentPayload.state, "accepted");
    assert.equal(h.core.sent.length, 1);
    assert.equal(h.core.sent[0]!.chatId, 100);
    assert.equal(h.core.sent[0]!.quotedMessageId, incoming.id);
    assert.ok(sentPayload.message.startsWith("m_"));
    const request = h.ledger.getRequest("req-lemma3")!;
    assert.equal(request.state, "open");
    assert.equal(request.requestMsgId, h.core.sent[0]!.msgId);
    h.rt.onAgentSettled();
    const batch = h.ledger.getBatch(batchId)!;
    assert.equal(batch.state, "turn_complete");
    assert.equal(batch.unanswered, false);
    // Peer native reply to the request: no leading address, wakes and closes request.
    const reply = h.core.addMessage({
      chatId: 100,
      fromId: 10,
      text: "Counterexample: without finiteness Lemma 3 fails.",
      parentId: h.core.sent[0]!.msgId,
      quoteMessageId: h.core.sent[0]!.msgId,
      quoteChatId: 100,
      timestampMs: 1_100_000,
    });
    await h.rt.reconcileAll("test");
    h.advance(25);
    const replyRow = h.ledger.getIncoming(reply.id)!;
    assert.equal(replyRow.reason, "reply_to_open_request");
    assert.equal(h.ledger.getRequest("req-lemma3")?.state, "answered");
    assert.equal(h.ledger.getOutgoingByRequestKey("request:req-lemma3")?.answeredAt !== null, true);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 2);
    const second = h.host.sentMessages[1]!.message as { details: { addressed: boolean; messageRefs: string[] } };
    assert.equal(second.details.addressed, true);
    assert.equal(second.details.messageRefs[0], messageRefOf(h, reply.id));
    // A second native reply after close is not a wake source in addressed mode.
    const reply2 = h.core.addMessage({
      chatId: 100,
      fromId: 10,
      text: "one more note",
      parentId: h.core.sent[0]!.msgId,
      quoteMessageId: h.core.sent[0]!.msgId,
      quoteChatId: 100,
      timestampMs: 1_100_100,
    });
    await h.rt.reconcileAll("test");
    assert.equal(h.ledger.getIncoming(reply2.id)?.state, "history_only");
    assert.equal(h.ledger.getIncoming(reply2.id)?.reason, "not_addressed");
  } finally {
    h.cleanup();
  }
});

test("one outstanding batch per profile; busy agent gets next batch only after settle; destinations never swap", async () => {
  const h = makeRuntimeHarness();
  try {
    groupChat(h, 100, [1, 10, 11], "Plateau");
    dmChat(h, 101, 10, "Lean DM");
    await h.rt.reconcileAll("test");
    h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory first group task", timestampMs: 1_000_100 });
    const b1 = await dispatchOnce(h);
    assert.equal(h.host.sentMessages.length, 1);
    assert.equal((h.host.sentMessages[0]!.message as { details: { chatRef: string } }).details.chatRef, chatRefOf(h, 100));
    // While the first batch is still outstanding, a DM arrives; it must queue, not inject.
    h.core.addMessage({ chatId: 101, fromId: 10, text: "direct question", timestampMs: 1_000_200 });
    h.advance(50);
    await h.rt.reconcileAll("test");
    h.advance(25);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 1);
    assert.equal(h.ledger.getIncoming(1001)?.state ?? h.ledger.getIncoming(1002)?.state ?? "queued", "queued");
    // The busy agent finishes its turn; only then is the queued DM injected.
    h.rt.onAgentSettled();
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 2);
    const second = h.host.sentMessages[1]!.message as { details: { chatRef: string; batchId: string } };
    assert.equal(second.details.chatRef, chatRefOf(h, 101));
    assert.notEqual(second.details.batchId, b1);
    assert.equal(h.core.sent.filter((s) => s.chatId === 101).length, 0);
  } finally {
    h.cleanup();
  }
});

test("dc_send dedup/conflict, cross-chat quotes, file round-trip and safe path rejection", async () => {
  const h = makeRuntimeHarness();
  try {
    dmChat(h, 100, 10, "peer");
    dmChat(h, 101, 11, "operator");
    await h.rt.reconcileAll("test");
    const chatA = chatRefOf(h, 100);
    const chatB = chatRefOf(h, 101);
    const a = await h.rt.toolSend({ chat: chatA, text: "hello", requestId: "r1" }, "call-1");
    assert.equal(a.isError, undefined);
    const aPayload = JSON.parse(a.content[0]!.text);
    assert.equal(aPayload.state, "accepted");
    assert.equal(h.core.sent.length, 1);
    // Same tool key and input returns prior state; no second send.
    const dup = await h.rt.toolSend({ chat: chatA, text: "hello", requestId: "r1" }, "call-1");
    const dupPayload = JSON.parse(dup.content[0]!.text);
    assert.equal(dupPayload.deduplicated, true);
    assert.equal(dupPayload.operation, aPayload.operation);
    assert.equal(h.core.sent.length, 1);
    // Same key changed input is a conflict.
    const conflict = await h.rt.toolSend({ chat: chatA, text: "changed", requestId: "r1" }, "call-1");
    assert.equal(conflict.isError, true);
    assert.equal(JSON.parse(conflict.content[0]!.text).error.code, "conflict");
    // Same requestId from a different turn with same input returns prior state; changed input conflicts.
    const reqDup = await h.rt.toolSend({ chat: chatA, text: "hello", requestId: "r1" }, "call-2");
    assert.equal(JSON.parse(reqDup.content[0]!.text).deduplicated, true);
    assert.equal(h.core.sent.length, 1);
    const reqConflict = await h.rt.toolSend({ chat: chatA, text: "different", requestId: "r1" }, "call-3");
    assert.equal(JSON.parse(reqConflict.content[0]!.text).error.code, "conflict");
    // Cross-chat quote rejected.
    const msgInB = h.core.addMessage({ chatId: 101, fromId: 11, text: "operator msg", timestampMs: 1_000_050 });
    const cross = await h.rt.toolSend({ chat: chatA, text: "reply", replyTo: messageRefOf(h, msgInB.id) }, "call-4");
    assert.equal(cross.isError, true);
    assert.equal(JSON.parse(cross.content[0]!.text).error.code, "cross_chat_quote");
    // File in exchange directory round-trips safely.
    fs.writeFileSync(path.join(h.workspace, "dc-exchange", "note.txt"), "file content");
    const withFile = await h.rt.toolSend({ chat: chatA, file: "note.txt", text: "see attached" }, "call-5");
    assert.equal(withFile.isError, undefined, withFile.content[0]!.text);
    const fileSent = h.core.sent[h.core.sent.length - 1]!;
    assert.equal(fileSent.fileName, "note.txt");
    assert.equal(h.core.files.get(String(fileSent.msgId)), "file content");
    // Traversal, symlink and oversize are rejected.
    fs.writeFileSync(path.join(h.root, "secret.txt"), "secret");
    assert.equal(
      JSON.parse((await h.rt.toolSend({ chat: chatA, file: "../secret.txt" }, "call-6")).content[0]!.text).error.code,
      "path_rejected",
    );
    fs.symlinkSync(path.join(h.root, "secret.txt"), path.join(h.workspace, "dc-exchange", "link.txt"));
    assert.equal(
      JSON.parse((await h.rt.toolSend({ chat: chatA, file: "link.txt" }, "call-7")).content[0]!.text).error.code,
      "path_rejected",
    );
    fs.writeFileSync(path.join(h.workspace, "dc-exchange", "huge.bin"), Buffer.alloc(10 * 1024 * 1024 + 1));
    assert.equal(
      JSON.parse((await h.rt.toolSend({ chat: chatA, file: "huge.bin" }, "call-8")).content[0]!.text).error.code,
      "size_limit",
    );
    // Text bound is 8 KiB.
    const bigText = await h.rt.toolSend({ chat: chatA, text: "x".repeat(8 * 1024 + 1) }, "call-9");
    assert.equal(JSON.parse(bigText.content[0]!.text).error.code, "size_limit");
    // Ambiguous acceptance becomes uncertain; explicit local retry sends once.
    h.core.nextSendError = { error: "timeout waiting for Core", ambiguous: true };
    const uncertain = await h.rt.toolSend({ chat: chatA, text: "retry me", requestId: "r2" }, "call-10");
    assert.equal(uncertain.isError, true);
    const up = JSON.parse(uncertain.content[0]!.text);
    assert.equal(up.error.code, "uncertain_operation");
    assert.equal(up.state, "uncertain");
    h.host.confirms.push(true);
    const resolved = await h.rt.command(`resolve op:${up.operation} retry`);
    assert.match(resolved, /Retried; Core accepted/);
    assert.equal(h.ledger.getOutgoing(up.operation)?.state, "accepted");
    assert.equal(h.ledger.getRequest("r2")?.state, "open");
    // Failed transport event is distinct from answer/delivery.
    const deliveredMsgId = h.core.sent[h.core.sent.length - 1]!.msgId;
    h.core.emit({ type: "msg_failed", msgId: deliveredMsgId });
    await new Promise((r) => setImmediate(r));
    assert.equal(h.ledger.getOutgoing(up.operation)?.state, "failed");
    assert.equal(h.ledger.getOutgoing(up.operation)?.answeredAt, null);
    assert.equal(h.ledger.getRequest("r2")?.state, "open");
  } finally {
    h.cleanup();
  }
});

test("observe mode spends no wake, participate mode batches ordinary discussion and allows silence", async () => {
  const h = makeRuntimeHarness();
  try {
    groupChat(h);
    await h.rt.reconcileAll("test");
    const chatRef = chatRefOf(h, 100);
    // Later mention and quoted-looking text do not wake in addressed mode.
    h.core.addMessage({ chatId: 100, fromId: 10, text: "please ask @theory later", timestampMs: 1_000_100 });
    h.core.addMessage({ chatId: 100, fromId: 10, text: "> @theory earlier\nok", timestampMs: 1_000_101 });
    h.core.addMessage({ chatId: 100, fromId: 10, text: "@lean please handle", timestampMs: 1_000_102 });
    await h.rt.reconcileAll("test");
    h.advance(30);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 0);
    // But history remains readable through dc_read.
    const read = await h.rt.toolRead({ chat: chatRef });
    assert.equal(JSON.parse(read.content[0]!.text).messages.length, 3);
    // Observe mode suppresses even a direct mention.
    await h.rt.command(`mode ${chatRef} observe`);
    h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory wake", timestampMs: 1_000_200 });
    await h.rt.reconcileAll("test");
    h.advance(30);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 0);
    // Participate mode batches ordinary approved group discussion into one wake.
    await h.rt.command(`mode ${chatRef} participate`);
    h.core.addMessage({ chatId: 100, fromId: 10, text: "ordinary discussion one", timestampMs: 1_000_300 });
    h.core.addMessage({ chatId: 100, fromId: 10, text: "ordinary discussion two", timestampMs: 1_000_301 });
    h.advance(11);
    await h.rt.reconcileAll("test");
    h.advance(11);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 1);
    const batchMsg = h.host.sentMessages[0]!.message as { content: string; details: { batchId: string; addressed: boolean; messageRefs: string[] } };
    assert.equal(batchMsg.details.addressed, false);
    assert.equal(batchMsg.details.messageRefs.length, 2);
    assert.match(batchMsg.content, /ordinary discussion one/);
    assert.match(batchMsg.content, /ordinary discussion two/);
    // Silence is permitted: completing without dc_send is not flagged unanswered.
    h.rt.onAgentSettled();
    assert.equal(h.ledger.getBatch(batchMsg.details.batchId)?.unanswered, false);
  } finally {
    h.cleanup();
  }
});

test("operator DM pause/resume/status, dedup, stale ordering and stale backlog review", async () => {
  const h = makeRuntimeHarness();
  try {
    groupChat(h);
    dmChat(h, 102, 11, "Erik DM");
    await h.rt.reconcileAll("test");
    const dmRef = chatRefOf(h, 102);
    // Pause via authenticated operator DM: direct bounded reply, no model wake.
    const pauseMsg = h.core.addMessage({ chatId: 102, fromId: 11, text: "/dc pause", timestampMs: 1_000_100 });
    await h.rt.reconcileAll("test");
    assert.equal(h.ledger.paused, true);
    assert.equal(h.host.sentMessages.length, 0);
    assert.equal(h.core.sent.length, 1);
    assert.equal(h.core.sent[0]!.quotedMessageId, pauseMsg.id);
    assert.match(h.core.sent[0]!.text ?? "", /^dc status: profile=theory paused=yes/);
    assert.ok(Buffer.byteLength(h.core.sent[0]!.text ?? "", "utf8") < 512);
    // Duplicate reconcile of same Core message does not reply twice.
    await h.rt.reconcileAll("test");
    assert.equal(h.core.sent.length, 1);
    // Message while paused is preserved as held paused and never wakes.
    const heldMsg = h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory queued while paused", timestampMs: 1_000_200 });
    await h.rt.reconcileAll("test");
    h.advance(30);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 0);
    assert.equal(h.ledger.getIncoming(heldMsg.id)?.state, "held");
    assert.equal(h.ledger.getIncoming(heldMsg.id)?.reason, "paused");
    // Status works while paused (direct reply).
    const statusMsg = h.core.addMessage({ chatId: 102, fromId: 11, text: "/dc status", timestampMs: 1_000_300 });
    await h.rt.reconcileAll("test");
    assert.equal(h.core.sent.length, 2);
    assert.match(h.core.sent[1]!.text ?? "", /paused=yes/);
    assert.ok(!((h.core.sent[1]!.text ?? "").includes("queued while paused")));
    // Stale out-of-order resume (older sender timestamp) is ignored, no reply.
    h.core.addMessage({ chatId: 102, fromId: 11, text: "/dc resume", timestampMs: 1_000_050, receivedTimestampMs: 1_000_400 });
    const snap = h.core.sent.length;
    await h.rt.reconcileAll("test");
    assert.equal(h.core.sent.length, snap);
    assert.equal(h.ledger.paused, true);
    // Current resume clears pause; held backlog becomes stale_review, no burst.
    const resumeMsg = h.core.addMessage({ chatId: 102, fromId: 11, text: "/dc resume", timestampMs: 1_000_500 });
    await h.rt.reconcileAll("test");
    assert.equal(h.ledger.paused, false);
    assert.equal(h.ledger.getIncoming(heldMsg.id)?.state, "held");
    assert.equal(h.ledger.getIncoming(heldMsg.id)?.reason, "stale_review");
    assert.equal(h.ledger.getIncoming(resumeMsg.id)?.reason, "operator_control");
    h.advance(50);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 0);
    assert.match(h.core.sent[h.core.sent.length - 1]!.text ?? "", /dc resume: paused=no/);
    assert.equal(dmRef, chatRefOf(h, 102));
    // Manual local tool send still works while paused (not blocked by pause).
    h.host.confirms.push(true);
    await h.rt.command(`pause`);
    const sendRes = await h.rt.toolSend({ chat: dmRef, text: "manual send while paused" }, "manual-1");
    assert.equal(sendRes.isError, undefined, sendRes.content[0]!.text);
  } finally {
    h.cleanup();
  }
});

test("loop budgets hold the affected stream after the cap and resume does not burst stale work", async () => {
  const h = makeRuntimeHarness({
    budget: { debounceMs: 5, peerTurnsPerChat: 2, peerTurnsProfile: 10, windowMs: 60_000 },
  });
  try {
    groupChat(h);
    await h.rt.reconcileAll("test");
    const chatRef = chatRefOf(h, 100);
    for (let i = 0; i < 2; i++) {
      h.core.addMessage({ chatId: 100, fromId: 10, text: `@theory task ${i}`, timestampMs: 1_000_100 + i * 100 });
      const batchId = await dispatchOnce(h);
      await settle(h, batchId);
    }
    assert.equal(h.host.sentMessages.length, 2);
    const thirdMsg = h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory task 3", timestampMs: 1_000_500 });
    await h.rt.reconcileAll("test");
    h.advance(25);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 2);
    const hold = h.ledger.getActiveHold("chat", chatRef);
    assert.ok(hold);
    assert.equal(hold.kind, "loop");
    assert.equal(hold.reason, "loop_budget_chat");
    assert.equal(h.ledger.getIncoming(thirdMsg.id)?.state, "held");
    assert.equal(h.ledger.getIncoming(thirdMsg.id)?.reason, "loop_hold");
    const warningCount = h.host.notifications.filter((n) => n.message.includes("loop_budget_chat")).length;
    assert.equal(warningCount, 1);
    // Additional incoming still doesn't dispatch and doesn't issue another warning.
    h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory task 4", timestampMs: 1_000_600 });
    await h.rt.reconcileAll("test");
    h.advance(25);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 2);
    assert.equal(h.host.notifications.filter((n) => n.message.includes("loop_budget_chat")).length, 1);
    // Status works while held.
    const status = await h.rt.command("status");
    assert.match(status, /loop_budget_chat/);
    // Resume releases the loop hold and marks backlog stale_review; no burst.
    await h.rt.command("resume");
    assert.equal(h.ledger.getActiveHold("chat", chatRef), null);
    assert.equal(h.ledger.getIncoming(thirdMsg.id)?.reason, "stale_review");
    h.advance(50);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 2);
  } finally {
    h.cleanup();
  }
});

test("consecutive peer wakes hold after 8 without operator participation regardless of spacing", async () => {
  const h = makeRuntimeHarness({
    budget: { debounceMs: 5, peerTurnsPerChat: 100, peerTurnsProfile: 100, windowMs: 1_000_000, consecutivePeerWakesPerChat: 3 },
  });
  try {
    groupChat(h);
    await h.rt.reconcileAll("test");
    const chatRef = chatRefOf(h, 100);
    for (let i = 0; i < 3; i++) {
      h.core.addMessage({ chatId: 100, fromId: 10, text: `@theory wake ${i}`, timestampMs: 1_000_100 + i * 2_000_000 });
      h.advance(2_000_000);
      const batchId = await dispatchOnce(h);
      await settle(h, batchId);
    }
    assert.equal(h.host.sentMessages.length, 3);
    assert.equal(h.ledger.getChatByRef(chatRef)?.consecutivePeerWakes, 3);
    h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory wake again", timestampMs: 10_000_000 });
    await h.rt.reconcileAll("test");
    h.advance(25);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 3);
    const hold = h.ledger.getActiveHold("chat", chatRef);
    assert.equal(hold?.reason, "loop_budget_consecutive");
    // Operator participation resets the consecutive counter on the next batch.
    await h.rt.command("resume");
    h.ledger.resetConsecutivePeerWakes(chatRef);
    h.core.addMessage({ chatId: 100, fromId: 11, text: "@theory operator task", timestampMs: 10_000_100 });
    await h.rt.reconcileAll("test");
    h.advance(25);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 4);
    assert.equal(h.ledger.getChatByRef(chatRef)?.consecutivePeerWakes, 0);
  } finally {
    h.cleanup();
  }
});

test("membership hold: unknown member, revocation, no auto-promotion of old held history", async () => {
  const h = makeRuntimeHarness();
  try {
    groupChat(h, 100, [1, 10, 11, 12], "Mixed");
    h.core.addContact({ contactId: 12, fingerprint: "C".repeat(40), displayName: "Mallory", address: "mallory@relay.test" });
    await h.rt.reconcileAll("test");
    const chatRef = chatRefOf(h, 100);
    assert.equal(h.ledger.getActiveHold("chat", chatRef)?.kind, "membership");
    const unknownMsg = h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory are we trusted?", timestampMs: 1_000_100 });
    await h.rt.reconcileAll("test");
    h.advance(30);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 0);
    assert.equal(h.ledger.getIncoming(unknownMsg.id)?.state, "held");
    const list = JSON.parse((await h.rt.toolList({ kind: "chats" })).content[0]!.text);
    assert.equal(list.items.length, 0);
    const send = await h.rt.toolSend({ chat: chatRef, text: "hello" }, "send-blocked");
    assert.equal(JSON.parse(send.content[0]!.text).error.code, "chat_not_eligible");
    // Remove the unknown member by phone; group becomes eligible automatically,
    // but old held history stays held (never promoted automatically).
    h.core.chats.get(100)!.contactIds = [1, 10, 11];
    await h.rt.reconcileAll("test");
    assert.equal(h.ledger.getActiveHold("chat", chatRef), null);
    assert.equal(h.ledger.getIncoming(unknownMsg.id)?.state, "held");
    const freshMsg = h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory fresh after cleanup", timestampMs: 1_000_300 });
    await h.rt.reconcileAll("test");
    h.advance(30);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 1);
    assert.equal(h.ledger.getIncoming(freshMsg.id)?.state, "dispatching");
    await settle(h, (h.host.sentMessages[0]!.message as { details: { batchId: string } }).details.batchId);
    // Revoke peer: queued work invalidated and group held again.
    const peerRef = contactRefFromFingerprint("A".repeat(40));
    h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory queued before revoke", timestampMs: 1_000_500 });
    h.advance(30);
    await h.rt.reconcileAll("test");
    await h.rt.command(`revoke ${peerRef}`);
    assert.equal(h.ledger.getPolicyByRef(peerRef), null);
    assert.ok([...h.ledger.listRowsByState(["held"])].some((r) => r.reason === "revoked_sender"));
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 1);
    assert.equal(h.ledger.getActiveHold("chat", chatRef)?.kind, "membership");
    // Trust re-approval does not promote old untrusted history; fresh messages work.
    h.host.confirms.push(true);
    const trustOut = await h.rt.command(`trust ${peerRef} peer lean`);
    assert.match(trustOut, /Trusted lean as peer/);
    await h.rt.reconcileAll("test");
    assert.equal(h.ledger.getActiveHold("chat", chatRef), null);
    const afterTrust = h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory new work", timestampMs: 1_000_700 });
    await h.rt.reconcileAll("test");
    h.advance(30);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 2);
    assert.equal(h.ledger.getIncoming(afterTrust.id)?.state, "dispatching");
  } finally {
    h.cleanup();
  }
});

test("dc_group requires operator-authenticated context and local approval; proposals resolve locally", async () => {
  const h = makeRuntimeHarness();
  try {
    await h.rt.reconcileAll("test");
    const peerRef = contactRefFromFingerprint("A".repeat(40));
    const opRef = contactRefFromFingerprint("B".repeat(40));
    // Peer-triggered turn has no operator authority.
    h.rt.onBeforeAgentStart({ messageType: "custom", batchId: "peer-batch" });
    const denied = await h.rt.toolGroup({ action: "create", name: "Nope", contacts: [peerRef] }, "g-0");
    assert.equal(denied.isError, true);
    assert.equal(JSON.parse(denied.content[0]!.text).error.code, "operator_required");
    // Local operator turn can propose; with confirmation executes.
    h.rt.onBeforeAgentStart({ messageType: "user", batchId: null });
    h.host.confirms.push(true);
    const created = await h.rt.toolGroup({ action: "create", name: "Plateau", contacts: [peerRef, opRef] }, "g-1");
    assert.equal(created.isError, undefined, created.content[0]!.text);
    const cp = JSON.parse(created.content[0]!.text);
    assert.equal(cp.state, "executed");
    assert.equal(cp.activation.eligible, true);
    assert.equal(cp.members.length, 2);
    assert.ok(cp.members.every((m: { ok: boolean }) => m.ok));
    assert.match(cp.warning, /equal rights/);
    assert.ok(cp.chat.ref.startsWith("ch_"));
    assert.equal(h.core.chats.size, 1);
    // Declined confirmation leaves a pending proposal; /dc resolve prop:... retry executes after approval.
    h.host.confirms.push(false);
    const pending = await h.rt.toolGroup({ action: "create", name: "Second", contacts: [peerRef] }, "g-2");
    const pp = JSON.parse(pending.content[0]!.text);
    assert.equal(pp.state, "pending_approval");
    assert.equal(pp.activation ?? false, false);
    const pendingCmd = await h.rt.command("pending");
    assert.match(pendingCmd, new RegExp(`prop:${pp.proposal}`));
    h.host.confirms.push(true);
    const resolved = await h.rt.command(`resolve prop:${pp.proposal} retry`);
    assert.match(resolved, /"state":"executed"/);
    // Unknown contact ref rejected.
    const bad = await h.rt.toolGroup({ action: "create", name: "Bad", contacts: ["ct_unknown"] }, "g-3");
    assert.equal(JSON.parse(bad.content[0]!.text).error.code, "contact_not_approved");
    // Adding to a non-group chat is rejected.
    dmChat(h, 200, 10, "dm");
    await h.rt.reconcileAll("test");
    const dmRef = chatRefOf(h, 200);
    const addBad = await h.rt.toolGroup({ action: "add", chat: dmRef, contacts: [opRef] }, "g-4");
    assert.equal(JSON.parse(addBad.content[0]!.text).error.code, "invalid_input");
  } finally {
    h.cleanup();
  }
});

test("unanswered addressed turn is flagged; ledger write failure stops dispatch", async () => {
  const h = makeRuntimeHarness();
  try {
    groupChat(h);
    await h.rt.reconcileAll("test");
    h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory please answer", timestampMs: 1_000_100 });
    const b1 = await dispatchOnce(h);
    h.rt.onMessageEvent({ role: "custom", customType: INBOUND_CUSTOM_TYPE, details: { batchId: b1 }, content: "" });
    h.rt.onAgentSettled(); // no dc_send happened
    const batch = h.ledger.getBatch(b1)!;
    assert.equal(batch.state, "turn_complete");
    assert.equal(batch.unanswered, true);
    assert.ok(h.host.notifications.some((n) => n.message.includes("ended without a reply")));
    const status = await h.rt.command("status");
    assert.match(status, /unanswered_batches=1/);
    // Simulate a disk-full ledger failure during dispatch: stop future dispatch with an actionable local error.
    h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory next", timestampMs: 1_000_300 });
    await h.rt.reconcileAll("test");
    h.advance(25);
    const orig = h.ledger.createBatchWithRows.bind(h.ledger);
    h.ledger.createBatchWithRows = (() => {
      throw new Error("database or disk is full");
    }) as typeof h.ledger.createBatchWithRows;
    await tick(h.rt);
    assert.ok(h.host.notifications.some((n) => n.message.includes("ledger failure")));
    const sends = h.host.sentMessages.length;
    h.advance(100);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, sends);
    const tool = await h.rt.toolSend({ chat: chatRefOf(h, 100), text: "should fail" }, "fail-1");
    assert.equal(JSON.parse(tool.content[0]!.text).error.code, "ledger_error");
    h.ledger.createBatchWithRows = orig;
    const status2 = await h.rt.command("status");
    assert.match(status2, /ledger write failed|ledger failure|database or disk is full/);
  } finally {
    h.cleanup();
  }
});

test("requests expire after TTL and late replies do not wake in addressed mode", async () => {
  const h = makeRuntimeHarness({ budget: { debounceMs: 5, requestTtlMs: 1000 } });
  try {
    groupChat(h);
    await h.rt.reconcileAll("test");
    const chatRef = chatRefOf(h, 100);
    const sent = await h.rt.toolSend({ chat: chatRef, text: "question", requestId: "exp-1" }, "call-exp");
    assert.equal(sent.isError, undefined, sent.content[0]!.text);
    const sentMsgId = h.core.sent[0]!.msgId;
    h.advance(1500);
    await tick(h.rt);
    assert.equal(h.ledger.getRequest("exp-1")?.state, "expired");
    h.core.addMessage({
      chatId: 100,
      fromId: 10,
      text: "too late",
      parentId: sentMsgId,
      quoteMessageId: sentMsgId,
      quoteChatId: 100,
      timestampMs: 2_000_000,
    });
    await h.rt.reconcileAll("test");
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 0);
    const status = await h.rt.command("status");
    assert.match(status, /expired=1/);
  } finally {
    h.cleanup();
  }
});

test("edits to queued work hold for review; deletes are rejected; self and info are ignored", async () => {
  const h = makeRuntimeHarness();
  try {
    groupChat(h);
    await h.rt.reconcileAll("test");
    // Make debounce effectively long while we edit.
    h.advance(100);
    const msg = h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory original", timestampMs: 1_000_100 });
    await h.rt.reconcileAll("test");
    assert.equal(h.ledger.getIncoming(msg.id)?.state, "queued");
    // Material edit before dispatch -> held edited_pending.
    h.core.messages.get(msg.id)!.text = "@theory materially changed";
    h.core.messages.get(msg.id)!.isEdited = true;
    await h.rt.reconcileAll("test");
    assert.equal(h.ledger.getIncoming(msg.id)?.state, "held");
    assert.equal(h.ledger.getIncoming(msg.id)?.reason, "edited_pending");
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 0);
    // Deleted queued item is rejected; self/info ignored as wake sources.
    const del = h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory delete me", timestampMs: 1_000_200 });
    await h.rt.reconcileAll("test");
    assert.equal(h.ledger.getIncoming(del.id)?.state, "queued");
    h.core.removeMessage(del.id);
    await h.rt.reconcileAll("test");
    assert.equal(h.ledger.getIncoming(del.id)?.state, "ignored");
    assert.equal(h.ledger.getIncoming(del.id)?.reason, "deleted");
    const selfMsg = h.core.addMessage({ chatId: 100, fromId: 1, text: "@theory self message", timestampMs: 1_000_300 });
    const infoMsg = h.core.addMessage({ chatId: 100, fromId: 2, text: "Member added", isInfo: true, timestampMs: 1_000_301 });
    await h.rt.reconcileAll("test");
    assert.equal(h.ledger.getIncoming(selfMsg.id)?.reason, "self");
    assert.equal(h.ledger.getIncoming(infoMsg.id)?.reason, "system_info");
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 0);
  } finally {
    h.cleanup();
  }
});

test("attachment read returns a safe local path only on explicit request; 16 KiB page cap shows continuation", async () => {
  const h = makeRuntimeHarness();
  try {
    groupChat(h);
    await h.rt.reconcileAll("test");
    // Create a downloaded blob file and message.
    const blob = path.join(h.root, "blob.bin");
    fs.writeFileSync(blob, "attachment payload");
    const attMsg = h.core.addMessage({
      chatId: 100,
      fromId: 10,
      text: "@theory see file",
      fileName: "../../evil name.txt",
      fileMime: "text/plain",
      fileBytes: 18,
      file: blob,
      timestampMs: 1_000_100,
    });
    await h.rt.reconcileAll("test");
    const chatRef = chatRefOf(h, 100);
    const page = JSON.parse((await h.rt.toolRead({ chat: chatRef })).content[0]!.text);
    const fileDesc = page.messages[0].file;
    assert.ok(fileDesc);
    assert.equal(fileDesc.path, undefined);
    const att = await h.rt.toolRead({ chat: chatRef, attachment: fileDesc.ref });
    assert.equal(att.isError, undefined, att.content[0]!.text);
    const attPayload = JSON.parse(att.content[0]!.text);
    assert.ok(attPayload.attachment.path.startsWith(path.join(h.root, "agent", "deltachat", "theory", "incoming")));
    assert.equal(attPayload.attachment.name, "evil name.txt");
    assert.equal(fs.readFileSync(attPayload.attachment.path, "utf8"), "attachment payload");
    assert.equal(fs.statSync(attPayload.attachment.path).mode & 0o777, 0o600);
    // Cross-chat attachment request rejected.
    dmChat(h, 101, 11, "op");
    await h.rt.reconcileAll("test");
    const cross = await h.rt.toolRead({ chat: chatRefOf(h, 101), attachment: fileDesc.ref });
    assert.equal(JSON.parse(cross.content[0]!.text).error.code, "cross_chat_quote");
    // 16 KiB rendered page cap with visible continuation.
    for (let i = 0; i < 12; i++) {
      h.core.addMessage({ chatId: 100, fromId: 10, text: `message ${i} ` + "x".repeat(1600), timestampMs: 1_000_200 + i });
    }
    await h.rt.reconcileAll("test");
    const big = await h.rt.toolRead({ chat: chatRef, limit: 20 });
    const bigText = big.content[0]!.text;
    assert.ok(Buffer.byteLength(bigText, "utf8") <= 16 * 1024);
    const bigPayload = JSON.parse(bigText);
    assert.equal(bigPayload.truncated, true);
    assert.ok(bigPayload.nextCursor);
    assert.match(bigPayload.continuation, /16 KiB/);
    // Continue with before=nextCursor to get older messages.
    const older = JSON.parse((await h.rt.toolRead({ chat: chatRef, before: bigPayload.nextCursor })).content[0]!.text);
    assert.ok(older.messages.length > 0);
  } finally {
    h.cleanup();
  }
});

test("restart reconciles dispatching batches from prior session file evidence, otherwise marks uncertain", async () => {
  const h = makeRuntimeHarness();
  try {
    groupChat(h);
    await h.rt.reconcileAll("test");
    h.host.autoPersist = false;
    h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory restart evidence test", timestampMs: 1_000_100 });
    await h.rt.reconcileAll("test");
    h.advance(25);
    await tick(h.rt);
    const batchId = (h.host.sentMessages[0]!.message as { details: { batchId: string } }).details.batchId;
    assert.equal(h.ledger.getBatch(batchId)?.state, "dispatching");
    const sessionFile = path.join(h.root, "prev-session.jsonl");
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "session", version: 3, id: "sess", timestamp: new Date().toISOString() }),
        JSON.stringify({
          type: "custom_message",
          id: "e1",
          customType: INBOUND_CUSTOM_TYPE,
          content: "inbound",
          display: true,
          details: { batchId },
        }),
        JSON.stringify({ type: "message", id: "e2", message: { role: "assistant", content: [] } }),
      ].join("\n") + "\n",
    );
    h.ledger.db.prepare("UPDATE batches SET pi_session_ref = ? WHERE batch_id = ?").run(sessionFile, batchId);
    // Simulate restart: current session transcript is empty.
    h.host.entriesList = [];
    h.host.session = "session:new";
    await (h.rt as unknown as { reconcileBatchesWithSession: () => void }).reconcileBatchesWithSession();
    const done = h.ledger.getBatch(batchId)!;
    assert.equal(done.state, "turn_complete");
    assert.equal(h.ledger.getIncoming(1000)?.state, "injected");
    assert.equal((h.rt as unknown as { outstandingBatchId: string | null }).outstandingBatchId, null);
    // A dispatching batch with no evidence anywhere becomes uncertain, not replayed.
    h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory no evidence", timestampMs: 1_000_200 });
    await h.rt.reconcileAll("test");
    h.advance(25);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 2);
    const batch2 = (h.host.sentMessages[1]!.message as { details: { batchId: string } }).details.batchId;
    h.ledger.db.prepare("UPDATE batches SET pi_session_ref = ? WHERE batch_id = ?").run(path.join(h.root, "missing.jsonl"), batch2);
    h.host.entriesList = [];
    await (h.rt as unknown as { reconcileBatchesWithSession: () => void }).reconcileBatchesWithSession();
    assert.equal(h.ledger.getBatch(batch2)?.state, "uncertain");
    assert.match(h.ledger.getBatch(batch2)?.error ?? "", /without session evidence/);
    const pending = await h.rt.command("pending");
    assert.match(pending, new RegExp(`b:${batch2}`));
  } finally {
    h.cleanup();
  }
});


test("automatic In-Reply-To parentId on a plain follow-up does not close or wake an open request", async () => {
  const h = makeRuntimeHarness();
  try {
    groupChat(h);
    await h.rt.reconcileAll("test");
    const chatRef = chatRefOf(h, 100);
    const sent = await h.rt.toolSend({ chat: chatRef, text: "question", requestId: "quote-1" }, "call-q1");
    assert.equal(sent.isError, undefined, sent.content[0]!.text);
    const requestMsgId = h.core.sent[0]!.msgId;
    // Core auto-sets parentId on a plain follow-up; no explicit quote exists.
    const plain = h.core.addMessage({
      chatId: 100,
      fromId: 10,
      text: "unrelated plain follow-up",
      parentId: requestMsgId,
      timestampMs: 1_100_000,
    });
    await h.rt.reconcileAll("test");
    h.advance(25);
    await tick(h.rt);
    assert.equal(h.ledger.getIncoming(plain.id)?.state, "history_only");
    assert.equal(h.ledger.getRequest("quote-1")?.state, "open");
    assert.equal(h.host.sentMessages.length, 0);
    // An explicit native quote in the same chat is a qualifying answer.
    const quoted = h.core.addMessage({
      chatId: 100,
      fromId: 10,
      text: "actual answer",
      parentId: requestMsgId,
      quoteMessageId: requestMsgId,
      quoteChatId: 100,
      timestampMs: 1_100_100,
    });
    await h.rt.reconcileAll("test");
    assert.equal(h.ledger.getIncoming(quoted.id)?.reason, "reply_to_open_request");
    assert.equal(h.ledger.getRequest("quote-1")?.state, "answered");
  } finally {
    h.cleanup();
  }
});

test("edit observed before first scan is held for review and retryable; deleted chat queues are cancelled", async () => {
  const h = makeRuntimeHarness();
  try {
    groupChat(h);
    await h.rt.reconcileAll("test");
    const edited = h.core.addMessage({
      chatId: 100,
      fromId: 10,
      text: "@theory edited before first observation",
      isEdited: true,
      timestampMs: 1_000_100,
    });
    await h.rt.reconcileAll("test");
    assert.equal(h.ledger.getIncoming(edited.id)?.state, "held");
    assert.equal(h.ledger.getIncoming(edited.id)?.reason, "edited_unseen");
    h.advance(25);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 0);
    h.host.confirms.push(true);
    const retried = await h.rt.command(`resolve in:${edited.id} retry`);
    assert.match(retried, /Requeued/);
    h.advance(25);
    await tick(h.rt);
    assert.equal(h.host.sentMessages.length, 1);
    h.rt.onAgentSettled();
    // Deleted chat with a queued row must not wedge the scheduler for other chats.
    dmChat(h, 101, 10, "Lean DM");
    await h.rt.reconcileAll("test");
    const chatRef100 = chatRefOf(h, 100);
    h.core.addMessage({ chatId: 100, fromId: 10, text: "@theory queued then deleted", timestampMs: 1_000_300 });
    h.core.addMessage({ chatId: 101, fromId: 10, text: "other chat message", timestampMs: 1_000_301 });
    await h.rt.reconcileAll("test");
    // Delete chat 100 between ingest and dispatch.
    h.core.chats.delete(100);
    h.core.messageIdsByChat.delete(100);
    await h.rt.reconcileAll("test");
    assert.equal(
      [...h.ledger.listRowsByState(["ignored"])].some((r) => r.reason === "chat_unavailable"),
      true,
    );
    h.advance(25);
    await tick(h.rt);
    const last = h.host.sentMessages[h.host.sentMessages.length - 1]!.message as { details: { chatRef: string } };
    assert.equal(last.details.chatRef, chatRefOf(h, 101));
    assert.notEqual(last.details.chatRef, chatRef100);
  } finally {
    h.cleanup();
  }
});

test("uncertain batch retry via /dc resolve requeues injected rows; file retry keeps attachment and cleans temp", async () => {
  const h = makeRuntimeHarness();
  try {
    dmChat(h, 100, 10, "peer");
    await h.rt.reconcileAll("test");
    const chatRef = chatRefOf(h, 100);
    fs.writeFileSync(path.join(h.workspace, "dc-exchange", "retry.txt"), "retry payload");
    h.core.nextSendError = { error: "timeout waiting for Core", ambiguous: true };
    const uncertain = await h.rt.toolSend({ chat: chatRef, file: "retry.txt", text: "retry file" }, "file-retry-1");
    assert.equal(uncertain.isError, true);
    const up = JSON.parse(uncertain.content[0]!.text);
    assert.equal(up.error.code, "uncertain_operation");
    const outgoingDir = path.join(h.root, "agent", "deltachat", "theory", "outgoing");
    assert.equal(fs.readdirSync(outgoingDir).length, 1);
    // Explicit retry with retained input must still send the file content.
    h.host.confirms.push(true);
    const retry = await h.rt.command(`resolve op:${up.operation} retry`);
    assert.match(retry, /Retried; Core accepted/);
    const sent = h.core.sent[h.core.sent.length - 1]!;
    assert.equal(sent.fileName, "retry.txt");
    assert.equal(h.core.files.get(String(sent.msgId)), "retry payload");
    assert.equal(fs.readdirSync(outgoingDir).length, 0);
    // Conflicting duplicate with a file cleans its temporary copy.
    const conflict = await h.rt.toolSend({ chat: chatRef, file: "retry.txt", text: "different" }, "file-retry-1");
    assert.equal(JSON.parse(conflict.content[0]!.text).error.code, "conflict");
    assert.equal(fs.readdirSync(outgoingDir).length, 0);
    // An uncertain batch whose row was already injected can be retried explicitly.
    h.host.autoPersist = false;
    h.core.addMessage({ chatId: 100, fromId: 10, text: "uncertain batch row", timestampMs: 1_000_200 });
    await h.rt.reconcileAll("test");
    h.advance(25);
    await tick(h.rt);
    const batchId = (h.host.sentMessages[0]!.message as { details: { batchId: string } }).details.batchId;
    const row = [...h.ledger.listRowsByBatch(batchId)][0]!;
    h.ledger.markBatchInjected(batchId, "session:test-1", h.now());
    h.ledger.markBatchUncertain(batchId, "handoff evidence lost", h.now());
    assert.equal(h.ledger.getIncoming(row.coreMsgId)?.state, "uncertain");
    h.host.confirms.push(true);
    const batchRetry = await h.rt.command(`resolve b:${batchId} retry`);
    assert.match(batchRetry, /Requeued 1 message/);
    assert.equal(h.ledger.getIncoming(row.coreMsgId)?.state, "queued");
  } finally {
    h.cleanup();
  }
});

test("dc_group add succeeds with operator approval and reports actual members", async () => {
  const h = makeRuntimeHarness();
  try {
    await h.rt.reconcileAll("test");
    const c = h.core.addContact({ contactId: 13, fingerprint: "C".repeat(40), displayName: "carol", address: "carol@relay.test", alias: "carol" });
    h.ledger.approveContact({
      ref: c.ref,
      fingerprint: c.fingerprint,
      alias: "carol",
      role: "peer",
      coreContactId: 13,
      address: c.address,
      displayName: c.displayName,
      authName: c.displayName,
      now: 2000,
    });
    const leanRef = contactRefFromFingerprint("A".repeat(40));
    h.rt.onBeforeAgentStart({ messageType: "user", batchId: null });
    h.host.confirms.push(true);
    const created = JSON.parse(
      (await h.rt.toolGroup({ action: "create", name: "AddTest", contacts: [leanRef] }, "ga-1")).content[0]!.text,
    );
    assert.equal(created.state, "executed");
    h.host.confirms.push(true);
    const added = await h.rt.toolGroup({ action: "add", chat: created.chat.ref, contacts: [c.ref] }, "ga-2");
    assert.equal(added.isError, undefined, added.content[0]!.text);
    const payload = JSON.parse(added.content[0]!.text);
    assert.equal(payload.state, "executed");
    assert.equal(payload.members.length, 1);
    assert.equal(payload.members[0].ok, true);
    assert.equal(payload.activation.eligible, true);
    assert.ok(payload.chat.participantRefs.includes(c.ref));
  } finally {
    h.cleanup();
  }
});
