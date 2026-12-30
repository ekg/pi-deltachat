import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  assertNoSymlinkComponents,
  cleanupTempFile,
  exportIncomingAttachment,
  prepareOutboundFile,
  sanitizeFileName,
} from "../src/files.ts";
import { DcError } from "../src/errors.ts";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dc-files-"));
  const workspace = path.join(root, "ws");
  const exchange = path.join(workspace, "dc-exchange");
  const state = path.join(root, "state");
  fs.mkdirSync(exchange, { recursive: true });
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  return { root, workspace, exchange, state };
}

test("outbound file copy is safe, owner-only and race-closed via an open descriptor", () => {
  const { root, workspace, exchange, state } = setup();
  try {
    const src = path.join(exchange, "data.bin");
    fs.writeFileSync(src, "hello world");
    const res = prepareOutboundFile({ workspace, exchangeDir: exchange, relativePath: "data.bin", stateDir: state });
    assert.equal(res.bytes, 11);
    assert.equal(res.safeName, "data.bin");
    assert.equal(res.digest, createHash("sha256").update("hello world").digest("hex"));
    assert.equal(fs.readFileSync(res.tempPath, "utf8"), "hello world");
    assert.equal(fs.statSync(res.tempPath).mode & 0o777, 0o600);
    cleanupTempFile(res.tempPath);
    assert.equal(fs.existsSync(res.tempPath), false);
    // Original unchanged.
    assert.equal(fs.readFileSync(src, "utf8"), "hello world");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("outbound rejects traversal, absolute paths, symlinks, special files, oversize", () => {
  const { root, workspace, exchange, state } = setup();
  try {
    fs.writeFileSync(path.join(exchange, "ok.txt"), "ok");
    fs.writeFileSync(path.join(root, "secret.txt"), "secret");
    assert.throws(
      () => prepareOutboundFile({ workspace, exchangeDir: exchange, relativePath: "../secret.txt", stateDir: state }),
      (e: unknown) => e instanceof DcError && e.code === "path_rejected",
    );
    assert.throws(
      () => prepareOutboundFile({ workspace, exchangeDir: exchange, relativePath: "/etc/passwd", stateDir: state }),
      (e: unknown) => e instanceof DcError && e.code === "path_rejected",
    );
    assert.throws(
      () => prepareOutboundFile({ workspace, exchangeDir: exchange, relativePath: "a/../../secret.txt", stateDir: state }),
      (e: unknown) => e instanceof DcError && e.code === "path_rejected",
    );
    const fileLink = path.join(exchange, "link.txt");
    fs.symlinkSync(path.join(root, "secret.txt"), fileLink);
    assert.throws(
      () => prepareOutboundFile({ workspace, exchangeDir: exchange, relativePath: "link.txt", stateDir: state }),
      (e: unknown) => e instanceof DcError && e.code === "path_rejected",
    );
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, "x.txt"), "x");
    const dirLink = path.join(exchange, "dirlink");
    fs.symlinkSync(outsideDir, dirLink);
    assert.throws(
      () => prepareOutboundFile({ workspace, exchangeDir: exchange, relativePath: "dirlink/x.txt", stateDir: state }),
      (e: unknown) => e instanceof DcError && e.code === "path_rejected",
    );
    fs.mkdirSync(path.join(exchange, "subdir"));
    assert.throws(
      () => prepareOutboundFile({ workspace, exchangeDir: exchange, relativePath: "subdir", stateDir: state }),
      (e: unknown) => e instanceof DcError && e.code === "unsafe_file",
    );
    const big = path.join(exchange, "big.bin");
    fs.writeFileSync(big, Buffer.alloc(100, 1));
    assert.throws(
      () => prepareOutboundFile({ workspace, exchangeDir: exchange, relativePath: "big.bin", stateDir: state, maxBytes: 50 }),
      (e: unknown) => e instanceof DcError && e.code === "size_limit",
    );
    assert.throws(
      () => prepareOutboundFile({ workspace, exchangeDir: exchange, relativePath: "missing.txt", stateDir: state }),
      (e: unknown) => e instanceof DcError && e.code === "not_found",
    );
    // Exchange directory itself as symlink is refused.
    const linkExchange = path.join(workspace, "dc-exchange-link");
    fs.symlinkSync(outsideDir, linkExchange);
    assert.throws(
      () =>
        prepareOutboundFile({
          workspace,
          exchangeDir: linkExchange,
          relativePath: "x.txt",
          stateDir: state,
        }),
      (e: unknown) => e instanceof DcError && (e.code === "path_rejected" || e.code === "not_found"),
    );
    assertNoSymlinkComponents(exchange, path.join(exchange, "ok.txt"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sanitizeFileName strips paths and control characters", () => {
  assert.equal(sanitizeFileName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeFileName("a\u0000b\nc.txt"), "a_b_c.txt");
  assert.equal(sanitizeFileName(".."), "file");
  assert.equal(sanitizeFileName(""), "file");
  assert.ok(sanitizeFileName("x".repeat(300)).length <= 80);
  assert.equal(sanitizeFileName("report.pdf"), "report.pdf");
});

test("incoming attachment export is owner-only, bounded and never follows symlinks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dc-incoming-"));
  try {
    const blobDir = path.join(root, "blobs");
    const incoming = path.join(root, "state", "incoming");
    fs.mkdirSync(blobDir, { recursive: true });
    const blob = path.join(blobDir, "abcdef");
    fs.writeFileSync(blob, "attachment bytes");
    const res = exportIncomingAttachment({
      coreFilePath: blob,
      incomingDir: incoming,
      messageRef: "m_abc_def",
      fileName: "../../evil.txt",
    });
    assert.equal(res.bytes, 16);
    assert.equal(res.name, "evil.txt");
    assert.equal(path.dirname(res.localPath), incoming);
    assert.equal(fs.statSync(res.localPath).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(res.localPath, "utf8"), "attachment bytes");
    // Idempotent second request returns the existing safe path.
    const again = exportIncomingAttachment({
      coreFilePath: blob,
      incomingDir: incoming,
      messageRef: "m_abc_def",
      fileName: "../../evil.txt",
    });
    assert.equal(again.localPath, res.localPath);
    // Oversize rejected without creating destination.
    const bigBlob = path.join(blobDir, "big");
    fs.writeFileSync(bigBlob, Buffer.alloc(100, 2));
    assert.throws(
      () =>
        exportIncomingAttachment({
          coreFilePath: bigBlob,
          incomingDir: incoming,
          messageRef: "m_big",
          fileName: "big.bin",
          maxBytes: 10,
        }),
      (e: unknown) => e instanceof DcError && e.code === "attachment_too_large",
    );
    // Symlink source rejected.
    const link = path.join(blobDir, "link");
    fs.symlinkSync(blob, link);
    assert.throws(
      () =>
        exportIncomingAttachment({
          coreFilePath: link,
          incomingDir: incoming,
          messageRef: "m_link",
          fileName: "link.bin",
        }),
      (e: unknown) => e instanceof DcError && e.code === "unsafe_file",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
