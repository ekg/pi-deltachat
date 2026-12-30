import { test } from "node:test";
import assert from "node:assert/strict";
import {
  attachmentRefFromMessageRef,
  chatRefFromCoreChatId,
  contactRefFromFingerprint,
  encodeCursor,
  messageRefFromCoreMessageId,
  newRefSalt,
  parseAttachmentRef,
  parseChatRef,
  parseCursor,
  parseMessageRef,
  sha256Hex,
  stableJson,
} from "../src/refs.ts";
import { fingerprintFromVcard, parseQrAddress, parseQrFingerprint } from "../src/core/adapter.ts";

test("profile-local refs are authenticated and reject cross-profile or tampered values", () => {
  const saltA = newRefSalt();
  const saltB = newRefSalt();
  const chatA = chatRefFromCoreChatId(saltA, 42);
  assert.equal(parseChatRef(saltA, chatA), 42);
  assert.equal(parseChatRef(saltB, chatA), null);
  assert.equal(parseChatRef(saltA, chatA.slice(0, -1) + "x"), null);
  assert.equal(parseChatRef(saltA, "ch_1_aaaaaaaaaa"), null);

  const msgA = messageRefFromCoreMessageId(saltA, 777);
  assert.equal(parseMessageRef(saltA, msgA), 777);
  assert.equal(parseMessageRef(saltB, msgA), null);
  const att = attachmentRefFromMessageRef(msgA);
  assert.equal(parseAttachmentRef(saltA, att), 777);
  assert.equal(parseAttachmentRef(saltB, att), null);
  assert.equal(parseAttachmentRef(saltA, "at_bogus"), null);
});

test("contact refs are deterministic key-bound hashes, not names/addresses", () => {
  const fp = "A".repeat(40);
  const a = contactRefFromFingerprint(fp);
  const b = contactRefFromFingerprint(fp.toLowerCase());
  assert.equal(a, b);
  assert.match(a, /^ct_[A-Za-z0-9_-]{16}$/);
  assert.notEqual(a, contactRefFromFingerprint("B".repeat(40)));
  assert.ok(!a.includes("A".repeat(8)));
});

test("list cursors are authenticated and kind-bound", () => {
  const salt = newRefSalt();
  const cursor = encodeCursor(salt, "chats", 20);
  assert.equal(parseCursor(salt, "chats", cursor), 20);
  assert.equal(parseCursor(salt, "contacts", cursor), null);
  assert.equal(parseCursor(salt, "chats", cursor.slice(0, -1) + "x"), null);
  assert.equal(parseCursor(newRefSalt(), "chats", cursor), null);
});

test("fingerprintFromVcard computes the RFC 4880 v4 fingerprint from the key packet", () => {
  // Sample vCard emitted by Core v2.73.0 make_vcard for a disposable profile.
  const vcard =
    "BEGIN:VCARD\r\nVERSION:4.0\r\nEMAIL:test@example.org\r\nFN:test@example.org\r\nKEY:data:application/pgp-keys;base64\\,xjMEazV92hYJKwYBBAHaRw8BAQdAgeMbmXUv3tPW2KqkN0bXtCxql+t//lFPB5Ow3J4WBjDCswQfFggAZQWCazV92hYhBI/pkslyUkNCqdPdjYsb6dCRnjX6AhsDAh4JBAsJCAcFFQgJCgsDFgIBAycJAgIZASsUgAAAAAASABByZWxheXNAY2hhdG1haWwuYXR0ZXN0QGV4YW1wbGUub3JnAAB1LwD+JTcezeyp9GyJd/XkbcJFl/2kkFMcS6cpdQ3fRqjNkh8BAOFvUOQssyyg6koURN0gtRPGA5L9FLFZyRavo/FMZeMAzRI8dGVzdEBleGFtcGxlLm9yZz7CkQQTFggAOQWCazV92hYhBI/pkslyUkNCqdPdjYsb6dCRnjX6AhsDAh4JBAsJCAcFFQgJCgsDFgIBAycJAgIZAQAKCRCLG+nQkZ41+qafAQCLxKJ+A7w9/rXWgx803B7qiSFJBnCVfZoLN+voOggPfgEAicNpPvyvihyrb6O2Zb2my5Uwr4mR0mJOZLzwq1EewgPOOARrNX3aEgorBgEEAZdVAQUBAQdA94yND+Fo9hyztufQw/orSQ6xYW7OrCUAbNQnrpr5FgEDAQgHwngEGBYIACAFAms1fdoCGwwWIQSP6ZLJclJDQqnT3Y2LG+nQkZ41+gAKCRCLG+nQkZ41+lTWAPwKU44kaOWXhjJFay7TQfcdiOzZ//sT/NlsViq2oMHnywEAwhn1yPUg3ZVnuFoMj5UpVVCvf2jnjQiHaJ8ne29BHA0=\r\nREV:20261230T215538Z\r\nEND:VCARD";
  const parsed = fingerprintFromVcard(vcard);
  assert.ok(parsed);
  assert.equal(parsed.version, 4);
  assert.equal(parsed.fingerprint, "8FE992C972524342A9D3DD8D8B1BE9D0919E35FA");
  assert.equal(fingerprintFromVcard("BEGIN:VCARD\r\nEND:VCARD"), null);
});

test("QR fingerprint/address parsing handles raw hex fragments and rejection", () => {
  const fp = "8FE992C972534342A9D3DD8D8B1BE9D0919E35FA";
  const qr = `https://i.delta.chat/#${fp}&v=3&i=invite&s=auth&a=test%40example.org&n=`;
  assert.equal(parseQrFingerprint(qr), fp);
  assert.equal(parseQrAddress(qr), "test@example.org");
  assert.equal(parseQrFingerprint("https://i.delta.chat/#notafingerprint&v=3"), null);
  assert.equal(parseQrFingerprint("DCACCOUNT:https://nine.testrun.org/new"), null);
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(stableJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
});
