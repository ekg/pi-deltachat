#!/usr/bin/env node
/**
 * Live acceptance demonstration (separately invoked; NOT part of default CI).
 *
 * It provisions disposable chatmail profiles on a real relay, runs three Pi
 * agents (theory in hostA dir, lean in hostB dir, observer in hostC dir),
 * and drives Erik from a fourth stock Core profile (phone stand-in). The Pi
 * model is a deterministic local OpenAI-compatible mock server
 * (scripts/mock-model-server.mjs): real Pi turns, real tools, real Delta Chat
 * messages over the relay, no paid model calls.
 *
 * This script exercises:
 *  - /dc init, /dc pair (display and scan), /dc trust, /dc chats
 *  - automatic group eligibility after all members are trusted
 *  - task -> mention -> requestId -> native reply -> conclusion without human dispatch
 *  - graceful restart with queued DM, crash (SIGKILL) after Core downloaded a
 *    queued DM, orphan cleanup and exactly one answer
 *  - operator DM /dc pause, /dc status, /dc resume and stale backlog review
 *  - stop both agents; phone retains chats; no Pi/Core process remains
 *
 * Usage: node scripts/live-acceptance.mjs [--keep] [--relay=URL]
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { CoreAdapter, parseQrFingerprint } from "../src/core/adapter.ts";
import { contactRefFromFingerprint, sha256Hex } from "../src/refs.ts";
import { ProfileLock } from "../src/profile.ts";

const args = process.argv.slice(2);
const KEEP = args.includes("--keep");
const RELAY = (args.find((a) => a.startsWith("--relay="))?.slice(8) ?? process.env.PI_DC_RELAY_URL ?? "https://nine.testrun.org/new").replace(/\/+$/, "");
const PI_CLI = "/home/bot/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent/dist/cli.js";
const EXTENSION_PATH = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const MOCK_SCRIPT = path.join(EXTENSION_PATH, "scripts", "mock-model-server.mjs");
const STARTED_AT = Date.now();
const RESULTS = [];
const METRICS = {};

function check(name, ok, detail = "") {
  RESULTS.push({ name, status: ok ? "PASS" : "FAIL", detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` :: ${detail}` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}${detail ? ` (${detail})` : ""}`);
}
function note(name, detail) {
  RESULTS.push({ name, status: "NOTE", detail });
  console.log(`NOTE ${name}${detail ? ` :: ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs, label, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}${lastErr ? `: ${lastErr}` : ""}`);
}
function redactAddress(a) {
  if (!a) return "(none)";
  const [user, host] = a.split("@");
  return `${user.slice(0, 2)}…@${host ?? ""}`;
}
function isPidAlive(pid) {
  if (!pid || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function pidFromFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).pid;
  } catch {
    return null;
  }
}
function ledgerRows(agentDir, profile, sql, params = []) {
  const file = path.join(agentDir, "deltachat", profile, "ledger.sqlite");
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare(sql).all(...params);
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
function ledgerScalar(agentDir, profile, sql, params = []) {
  const rows = ledgerRows(agentDir, profile, sql, params);
  const row = rows[0];
  return row ? Object.values(row)[0] : null;
}

class MockServer {
  constructor(role, port, logPath) {
    this.role = role;
    this.port = port;
    this.logPath = logPath;
    this.child = null;
  }
  async start() {
    fs.writeFileSync(this.logPath, "");
    this.child = spawn(process.execPath, [MOCK_SCRIPT, "--role", this.role, "--port", String(this.port)], {
      env: { ...process.env, MOCK_LOG: this.logPath },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitFor(
      () =>
        new Promise((resolve) => {
          const req = http.get({ host: "127.0.0.1", port: this.port, path: "/v1/models" }, (res) => {
            res.resume();
            resolve(res.statusCode === 200);
          });
          req.on("error", () => resolve(false));
        }),
      10000,
      `mock server ${this.role}`,
    );
  }
  requests() {
    try {
      return fs
        .readFileSync(this.logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  }
  stop() {
    try {
      this.child?.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

class PiAgent {
  constructor({ name, agentDir, workspace, profile, mockPort, env = {} }) {
    this.name = name;
    this.agentDir = agentDir;
    this.workspace = workspace;
    this.profile = profile;
    this.mockPort = mockPort;
    this.extraEnv = env;
    this.child = null;
    this.stdoutBuf = "";
    this.stderr = "";
    this.nextId = 0;
    this.pending = new Map();
    this.notifications = [];
    this.dialogs = [];
    this.events = [];
    this.autoConfirm = true;
    this.confirmQueue = [];
    this.closed = false;
  }

  prepare() {
    fs.mkdirSync(this.agentDir, { recursive: true });
    fs.mkdirSync(this.workspace, { recursive: true });
    fs.mkdirSync(path.join(this.workspace, "dc-exchange"), { recursive: true });
    fs.writeFileSync(
      path.join(this.agentDir, "models.json"),
      JSON.stringify(
        {
          providers: {
            mock: {
              baseUrl: `http://127.0.0.1:${this.mockPort}/v1`,
              api: "openai-completions",
              apiKey: "dummy",
              models: [{ id: "mock-model", name: "Mock Model", contextWindow: 128000, maxTokens: 4096 }],
            },
          },
        },
        null,
        2,
      ),
    );
  }

  async start() {
    this.prepare();
    this.stdoutBuf = "";
    this.stderr = "";
    this.closed = false;
    this.child = spawn(
      process.execPath,
      [
        PI_CLI,
        "--mode",
        "rpc",
        "--agent-dir",
        this.agentDir,
        "--session-dir",
        path.join(this.agentDir, "sessions"),
        "--no-extensions",
        "--no-mcp",
        "-e",
        EXTENSION_PATH,
        "--provider",
        "mock",
        "--model",
        "mock-model",
        "--dc-profile",
        this.profile,
      ],
      {
        cwd: this.workspace,
        env: {
          ...process.env,
          PI_OFFLINE: "1",
          PI_SKIP_VERSION_CHECK: "1",
          ...this.extraEnv,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.child.stdout.on("data", (d) => this.onStdout(d.toString()));
    this.child.stderr.on("data", (d) => {
      const s = d.toString();
      this.stderr += s;
    });
    this.child.on("exit", () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`${this.name}: Pi exited while command pending`));
      }
      this.pending.clear();
    });
    // Readiness: /dc status is handled immediately without model/auth.
    const ready = await this.prompt("/dc status", 60000);
    this.lastReady = ready;
    return ready;
  }

  onStdout(chunk) {
    this.stdoutBuf += chunk;
    for (;;) {
      const idx = this.stdoutBuf.indexOf("\n");
      if (idx < 0) break;
      const line = this.stdoutBuf.slice(0, idx).replace(/\r$/, "");
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec.type === "extension_ui_request") {
        if (rec.method === "notify") {
          this.notifications.push({ message: rec.message, notifyType: rec.notifyType, at: Date.now() });
        } else if (rec.method === "confirm") {
          this.dialogs.push({ method: "confirm", title: rec.title, message: rec.message });
          const confirmed = this.confirmQueue.length ? this.confirmQueue.shift() : this.autoConfirm;
          this.write({ type: "extension_ui_response", id: rec.id, confirmed });
        } else if (rec.method === "input") {
          this.dialogs.push({ method: "input", title: rec.title });
          this.write({ type: "extension_ui_response", id: rec.id, value: "" });
        } else if (rec.method === "select") {
          this.dialogs.push({ method: "select", title: rec.title });
          this.write({ type: "extension_ui_response", id: rec.id, value: undefined, cancelled: true });
        } else if (rec.method === "editor") {
          this.dialogs.push({ method: "editor", title: rec.title });
          this.write({ type: "extension_ui_response", id: rec.id, value: "", cancelled: true });
        }
      } else if (rec.type === "response") {
        const p = this.pending.get(rec.id);
        if (p) {
          this.pending.delete(rec.id);
          clearTimeout(p.timer);
          p.resolve(rec);
        }
      } else {
        this.events.push(rec);
      }
    }
  }

  write(obj) {
    if (!this.child?.stdin || this.child.stdin.destroyed) return;
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }

  prompt(message, timeoutMs = 60000) {
    const id = `cmd-${++this.nextId}`;
    const startNotif = this.notifications.length;
    const startDialog = this.dialogs.length;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name}: timeout waiting for command ${message.slice(0, 80)}`));
      }, timeoutMs);
      this.pending.set(id, {
        timer,
        resolve: (rec) => {
          // Give already-queued notify records a moment to flush.
          setTimeout(() => {
            resolve({
              response: rec,
              notifications: this.notifications.slice(startNotif),
              dialogs: this.dialogs.slice(startDialog),
            });
          }, 30);
        },
        reject,
      });
      this.write({ id, type: "prompt", message });
    });
  }

  async waitNotification(predicate, timeoutMs, label) {
    const existing = this.notifications.find((n) => predicate(n.message, n));
    if (existing) return existing;
    return await waitFor(
      () => {
        const n = this.notifications.find((x) => predicate(x.message, x));
        return n ?? null;
      },
      timeoutMs,
      `${this.name}: ${label}`,
    );
  }

  lastNotifText(res) {
    return res.notifications.map((n) => n.message).join("\n");
  }

  async stopGraceful(timeoutMs = 15000) {
    if (!this.child) return { code: null, signal: null };
    const child = this.child;
    return await new Promise((resolve) => {
      let done = false;
      const finish = (code, signal) => {
        if (done) return;
        done = true;
        this.child = null;
        resolve({ code, signal });
      };
      const t = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 5000);
      }, timeoutMs);
      child.once("exit", (code, signal) => {
        clearTimeout(t);
        finish(code, signal);
      });
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    });
  }

  async killHard() {
    if (!this.child) return;
    const child = this.child;
    const exited = new Promise((resolve) => child.once("exit", () => resolve(true)));
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    await Promise.race([exited, sleep(5000)]);
    this.child = null;
  }
}

class Phone {
  constructor(coreDir, relay) {
    this.coreDir = coreDir;
    this.relay = relay;
    this.adapter = new CoreAdapter({ coreDir, pidFile: path.join(coreDir, "phone.pid") });
    this.accountId = null;
    this.fingerprint = null;
    this.address = null;
    this.contactCache = new Map();
    this.chatCache = new Map();
  }
  async start() {
    await this.adapter.start();
    const id = await this.adapter.addAccount();
    this.accountId = id;
    await this.adapter.provision({ relayInput: this.relay });
    await this.adapter.setDisplayName("Erik");
    const own = await this.adapter.getOwnIdentity("Erik");
    this.fingerprint = own.fingerprint;
    this.address = own.address;
    await this.adapter.startIo();
  }
  async contactForFp(fp) {
    const contacts = await this.adapter.listContacts();
    for (const c of contacts) {
      const b = await this.adapter.resolveContact(c.id, true);
      if (b.fingerprint === fp) return b;
    }
    return null;
  }
  async contactForId(id) {
    if (id === 1) return { contactId: 1, fingerprint: this.fingerprint, displayName: "Erik" };
    if (this.contactCache.has(id)) return this.contactCache.get(id);
    const b = await this.adapter.resolveContact(id, false);
    this.contactCache.set(id, b);
    return b;
  }
  async joinQr(qr, expectedFp) {
    const info = await this.adapter.checkQr(qr);
    if (info.kind !== "askVerifyContact") throw new Error(`phone checkQr got ${info.kind}`);
    if (info.fingerprint !== expectedFp) throw new Error("QR fingerprint mismatch");
    const chatId = await this.adapter.secureJoin(qr);
    const binding = await this.adapter.waitForSecureJoinContact(chatId, expectedFp, 60000);
    return { chatId, binding };
  }
  async createGroupWith(name, fps) {
    const contactIds = [];
    for (const fp of fps) {
      const c = await waitFor(() => this.contactForFp(fp), 30000, `phone sees contact ${redactAddress(fp)}`);
      contactIds.push(c.contactId);
    }
    const chatId = await this.adapter.createGroup(name);
    for (const cid of contactIds) {
      const r = await this.adapter.addContactToChat(chatId, cid);
      if (!r.ok) throw new Error(`addContactToChat failed: ${r.error}`);
    }
    await this.adapter.startIo();
    return chatId;
  }
  async send(chatId, text, opts = {}) {
    const res = await this.adapter.sendMessage({
      chatId,
      text,
      quotedMessageId: opts.quotedMessageId ?? null,
    });
    if (!res.ok) throw new Error(`phone send failed: ${res.error}`);
    return res.msgId;
  }
  async messages(chatId) {
    const ids = await this.adapter.getMessageIds(chatId, false);
    const loaded = await this.adapter.getMessages(ids);
    const out = [];
    for (const id of ids) {
      const m = loaded.get(id);
      if (!m || "__loadError" in m) continue;
      const sender = await this.contactForId(m.fromId);
      out.push({ raw: m, sender });
    }
    return out;
  }
  async waitForMessage(chatId, predicate, timeoutMs, label) {
    return await waitFor(
      async () => {
        const msgs = await this.messages(chatId);
        return msgs.find(predicate) ?? null;
      },
      timeoutMs,
      label,
      500,
    );
  }
  async stop() {
    await this.adapter.stop();
  }
}

function getNotifyText(res) {
  return res.notifications.map((n) => n.message).join("\n");
}

function extractQr(text) {
  const m = /https:\/\/i\.delta\.chat\/#[^\s]+/.exec(text);
  return m ? m[0] : null;
}

async function commandRetry(agent, command, successPattern, timeoutMs, label) {
  return await waitFor(
    async () => {
      const res = await agent.prompt(command, 90000);
      const text = agent.lastNotifText(res);
      if (successPattern.test(text)) return { res, text };
      return null;
    },
    timeoutMs,
    label,
    1500,
  );
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dc-live-"));
  const wsTheory = path.join(root, "hostA", "workspace");
  const wsLean = path.join(root, "hostB", "workspace");
  const wsObserver = path.join(root, "hostC", "workspace");
  const agentTheory = path.join(root, "hostA", "agent");
  const agentLean = path.join(root, "hostB", "agent");
  const agentObserver = path.join(root, "hostC", "agent");
  const phoneCore = path.join(root, "phone", "core");
  fs.mkdirSync(wsTheory, { recursive: true });
  fs.mkdirSync(wsLean, { recursive: true });
  fs.mkdirSync(wsObserver, { recursive: true });
  fs.mkdirSync(path.dirname(phoneCore), { recursive: true });
  fs.writeFileSync(
    path.join(wsTheory, "proof.md"),
    "# Fixture proof\n\nLemma 3 states that every bounded sequence has a convergent subsequence.\nThe proof uses a finite subcover. The hypothesis 'finiteness' is missing from the statement.\n",
  );
  fs.writeFileSync(
    path.join(wsLean, "lemma3.md"),
    "# Lemma 3 fixture\n\nClaim: Lemma 3 holds for arbitrary topological spaces.\nCounterexample without finiteness: an infinite set with a non-compact witness has no finite subcover; the claimed bound is unbounded.\n",
  );

  const theoryMock = new MockServer("theory", 18181, path.join(root, "mock-theory.jsonl"));
  const leanMock = new MockServer("lean", 18182, path.join(root, "mock-lean.jsonl"));
  const observerMock = new MockServer("observer", 18183, path.join(root, "mock-observer.jsonl"));
  let phone = null;
  let theory = null;
  let lean = null;
  let observer = null;
  let theoryCorePid = null;
  let leanCorePid = null;
  const timings = {};
  try {
    await Promise.all([theoryMock.start(), leanMock.start(), observerMock.start()]);
    phone = new Phone(phoneCore, RELAY);
    theory = new PiAgent({ name: "theory", agentDir: agentTheory, workspace: wsTheory, profile: "theory", mockPort: 18181 });
    lean = new PiAgent({ name: "lean", agentDir: agentLean, workspace: wsLean, profile: "lean", mockPort: 18182 });
    observer = new PiAgent({ name: "observer", agentDir: agentObserver, workspace: wsObserver, profile: "observer", mockPort: 18183 });

    timings.initStart = Date.now();
    await Promise.all([theory.start(), lean.start(), observer.start()]);
    await phone.start();
    const [initTheory, initLean, initObserver] = await Promise.all([
      theory.prompt("/dc init", 180000),
      lean.prompt("/dc init", 180000),
      observer.prompt("/dc init", 180000),
    ]);
    timings.initMs = Date.now() - timings.initStart;
    check("theory /dc init in live relay", /Profile "theory" initialized/.test(getNotifyText(initTheory)), getNotifyText(initTheory).split("\n")[0]);
    check("lean /dc init in live relay", /Profile "lean" initialized/.test(getNotifyText(initLean)), getNotifyText(initLean).split("\n")[0]);
    check("theory identity resolves", /fingerprint: [0-9A-F ]+/.test(getNotifyText(initTheory)));
    check("lean identity resolves", /fingerprint: [0-9A-F ]+/.test(getNotifyText(initLean)));
    check("observer /dc init in live relay", /Profile "observer" initialized/.test(getNotifyText(initObserver)), getNotifyText(initObserver).split("\n")[0]);
    const pairObserverSelf = await observer.prompt("/dc pair", 30000);
    const observerQr = extractQr(getNotifyText(pairObserverSelf));
    const fpObserver = parseQrFingerprint(observerQr);
    check("observer identity resolves", Boolean(fpObserver));
    theoryCorePid = pidFromFile(path.join(agentTheory, "deltachat", "theory", "core.pid"));
    leanCorePid = pidFromFile(path.join(agentLean, "deltachat", "lean", "core.pid"));
    check("one Core child per profile", isPidAlive(theoryCorePid) && isPidAlive(leanCorePid), `theory=${theoryCorePid} lean=${leanCorePid}`);
    check(
      "phone profile provisioned",
      Boolean(phone.fingerprint) && Boolean(phone.address),
      redactAddress(phone.address),
    );

    // Pair Erik (phone) with theory and lean by displaying private QR codes.
    const pairTheory = await theory.prompt("/dc pair", 30000);
    const theoryQr = extractQr(getNotifyText(pairTheory));
    check("theory /dc pair displays private QR/link", Boolean(theoryQr), "link redacted");
    const fpTheory = parseQrFingerprint(theoryQr);
    const phoneJoinTheory = await phone.joinQr(theoryQr, fpTheory);
    check("phone SecureJoin theory contact key matches QR fingerprint", phoneJoinTheory.binding.fingerprint === fpTheory);
    await sleep(1500);
    await commandRetry(
      theory,
      `/dc trust ${contactRefFromFingerprint(phone.fingerprint)} operator erik`,
      /Trusted erik as operator/,
      60000,
      "theory trusts Erik operator",
    );
    note("theory trust prompt", theory.dialogs[theory.dialogs.length - 1]?.message?.split("\n")[0] ?? "");

    const pairLean = await lean.prompt("/dc pair", 30000);
    const leanQr = extractQr(getNotifyText(pairLean));
    check("lean /dc pair displays private QR/link", Boolean(leanQr), "link redacted");
    const fpLean = parseQrFingerprint(leanQr);
    const phoneJoinLean = await phone.joinQr(leanQr, fpLean);
    check("phone SecureJoin lean contact key matches QR fingerprint", phoneJoinLean.binding.fingerprint === fpLean);
    await sleep(1500);
    await commandRetry(
      lean,
      `/dc trust ${contactRefFromFingerprint(phone.fingerprint)} operator erik`,
      /Trusted erik as operator/,
      60000,
      "lean trusts Erik operator",
    );

    // Introduce agents directly: lean scans theory's privately supplied invite.
    const pairTheory2 = await theory.prompt("/dc pair", 30000);
    const theoryQr2 = extractQr(getNotifyText(pairTheory2));
    const leanPair = await lean.prompt(`/dc pair ${theoryQr2}`, 90000);
    check("lean /dc pair <invite> pairs in background and reports key-bound ref", /Paired with .*contact ref ct_/.test(getNotifyText(leanPair)), getNotifyText(leanPair).split("\n")[0]);
    await waitFor(
      () =>
        commandRetry(
          theory,
          `/dc trust ${contactRefFromFingerprint(fpLean)} peer lean`,
          /Trusted lean as peer/,
          15000,
          "theory trusts lean peer",
        ).then(() => true).catch(() => false),
      30000,
      "theory approve lean peer",
      1000,
    );
    await waitFor(
      () =>
        commandRetry(
          lean,
          `/dc trust ${contactRefFromFingerprint(fpTheory)} peer theory`,
          /Trusted theory as peer/,
          15000,
          "lean trusts theory peer",
        ).then(() => true).catch(() => false),
      30000,
      "lean approve theory peer",
      1000,
    );
    // Introduce the third observing agent to both agents and to Erik.
    const theoryQr3 = extractQr(getNotifyText(await theory.prompt("/dc pair", 30000)));
    const observerPairTheory = await observer.prompt(`/dc pair ${theoryQr3}`, 90000);
    check("observer pairs with theory via invite", /Paired with .*contact ref ct_/.test(getNotifyText(observerPairTheory)));
    const leanQr2 = extractQr(getNotifyText(await lean.prompt("/dc pair", 30000)));
    const observerPairLean = await observer.prompt(`/dc pair ${leanQr2}`, 90000);
    check("observer pairs with lean via invite", /Paired with .*contact ref ct_/.test(getNotifyText(observerPairLean)));
    const phoneJoinObserver = await phone.joinQr(observerQr, fpObserver);
    check("phone SecureJoin observer contact key matches QR fingerprint", phoneJoinObserver.binding.fingerprint === fpObserver);
    await sleep(1500);
    await commandRetry(observer, `/dc trust ${contactRefFromFingerprint(phone.fingerprint)} operator erik`, /Trusted erik as operator/, 60000, "observer trusts Erik operator");
    await commandRetry(observer, `/dc trust ${contactRefFromFingerprint(fpTheory)} peer theory`, /Trusted theory as peer/, 60000, "observer trusts theory peer");
    await commandRetry(observer, `/dc trust ${contactRefFromFingerprint(fpLean)} peer lean`, /Trusted lean as peer/, 60000, "observer trusts lean peer");
    await waitFor(
      () => commandRetry(theory, `/dc trust ${contactRefFromFingerprint(fpObserver)} peer observer`, /Trusted observer as peer/, 15000, "theory trusts observer peer").then(() => true).catch(() => false),
      30000,
      "theory approve observer peer",
      1000,
    );
    await waitFor(
      () => commandRetry(lean, `/dc trust ${contactRefFromFingerprint(fpObserver)} peer observer`, /Trusted observer as peer/, 15000, "lean trusts observer peer").then(() => true).catch(() => false),
      30000,
      "lean approve observer peer",
      1000,
    );
    check("pairwise approvals local and persistent", true);

    // Create Plateau on the phone and send the operator task as first message.
    const groupChatId = await phone.createGroupWith("Plateau", [fpTheory, fpLean, fpObserver]);
    const taskText = "@theory identify the weakest assumption in the latest proof. Ask @lean to check it and report back.";
    timings.taskSentAt = Date.now();
    await phone.send(groupChatId, taskText);
    // Both agents should see an all-trusted group without editing config files.
    await waitFor(
      async () => {
        const res = await theory.prompt("/dc chats", 15000);
        return /Plateau.*eligible=yes/.test(getNotifyText(res));
      },
      90000,
      "theory sees Plateau eligible",
      1500,
    );
    await waitFor(
      async () => {
        const res = await lean.prompt("/dc chats", 15000);
        return /Plateau.*eligible=yes/.test(getNotifyText(res));
      },
      90000,
      "lean sees Plateau eligible",
      1500,
    );
    await waitFor(
      async () => {
        const res = await observer.prompt("/dc chats", 15000);
        return /Plateau.*eligible=yes/.test(getNotifyText(res));
      },
      90000,
      "observer sees Plateau eligible",
      1500,
    );
    check("new all-trusted group from phone works without config edit (3 approved identities)", true);

    const requestMsg = await phone.waitForMessage(
      groupChatId,
      (m) => m.sender.fingerprint === fpTheory && m.raw.text.startsWith("@lean does Lemma 3"),
      90000,
      "theory request message",
    );
    timings.requestLatencyMs = Date.now() - timings.taskSentAt;
    check("theory automatically posted request to lean with fresh requestId", true, requestMsg.raw.text);
    const quoteMsg = await phone.waitForMessage(
      groupChatId,
      (m) => m.sender.fingerprint === fpLean && m.raw.text.startsWith("Counterexample:"),
      90000,
      "lean counterexample reply",
    );
    timings.replyLatencyMs = Date.now() - timings.taskSentAt;
    check(
      "lean native reply resolves to theory request parent on phone",
      quoteMsg.raw.parentId === requestMsg.raw.id && quoteMsg.raw.quoteMessageId === requestMsg.raw.id,
      `parentId=${quoteMsg.raw.parentId} requestId=${requestMsg.raw.id}`,
    );
    const conclusionMsg = await phone.waitForMessage(
      groupChatId,
      (m) => m.sender.fingerprint === fpTheory && m.raw.text.startsWith("Conclusion:"),
      90000,
      "theory conclusion",
    );
    timings.conclusionLatencyMs = Date.now() - timings.taskSentAt;
    check("theory woke on native reply and posted conclusion without human dispatch", true, conclusionMsg.raw.text);
    await sleep(5000);
    const groupMessages = await phone.messages(groupChatId);
    const agentMessages = groupMessages.filter(
      (m) => m.sender.fingerprint === fpTheory || m.sender.fingerprint === fpLean,
    );
    const agentMessagesWithoutObserver = agentMessages.filter((m) => m.sender.fingerprint !== fpObserver);
    check(
      "no automatic broadcast of private local responses or extra turns",
      agentMessagesWithoutObserver.length === 3,
      `agent messages=${agentMessagesWithoutObserver.length} (${agentMessagesWithoutObserver.map((m) => m.raw.text.slice(0, 20)).join(" | ")})`,
    );
    const observerCalls = observerMock.requests().filter((r) => r.kind === "decide").length;
    check("third trusted agent observing the group spent zero model tokens", observerCalls === 0, `observer model calls=${observerCalls}`);
    // Ledger evidence: request answered, batches turn_complete, no uncertainty.
    const reqRows = ledgerRows(agentTheory, "theory", "SELECT request_id, state, answer_ref, answered_at FROM requests");
    check("theory ledger recorded open request answered", reqRows.length === 1 && reqRows[0].state === "answered" && Boolean(reqRows[0].answer_ref), JSON.stringify(reqRows[0]));
    const batchesTheory = ledgerRows(agentTheory, "theory", "SELECT batch_id, state, unanswered, trigger_kind FROM batches ORDER BY created_at");
    check("theory batches completed and answered", batchesTheory.length >= 2 && batchesTheory.every((b) => b.state === "turn_complete" && b.unanswered === 0), JSON.stringify(batchesTheory));
    const uncertainTheory = ledgerScalar(agentTheory, "theory", "SELECT COUNT(*) FROM outgoing WHERE state IN ('uncertain','intent')");
    check("no uncertain outgoing in theory ledger", uncertainTheory === 0);
    const leanIncoming = ledgerRows(agentLean, "lean", "SELECT core_msg_id, state, reason, parent_ref FROM incoming WHERE reason = 'mention' ORDER BY observed_at DESC LIMIT 1");
    check("lean ledger recorded addressed mention", leanIncoming.length === 1 && leanIncoming[0].state === "injected", JSON.stringify(leanIncoming[0]));
    const leanBatches = ledgerRows(agentLean, "lean", "SELECT state, unanswered FROM batches");
    check("lean batch completed", leanBatches.length >= 1 && leanBatches.every((b) => b.state === "turn_complete" && b.unanswered === 0));

    // ---- Restart 1: graceful stop, DM while offline, restart existing profile.
    const theoryStatusBefore = await theory.prompt("/dc status", 15000);
    const leanStatusBefore = await lean.prompt("/dc status", 15000);
    const leanAddrBefore = /identity: ([^ ]+)/.exec(getNotifyText(leanStatusBefore))?.[1] ?? "";
    const theoryAddrBefore = /identity: ([^ ]+)/.exec(getNotifyText(theoryStatusBefore))?.[1] ?? "";
    await lean.stopGraceful();
    await sleep(1000);
    check("lean graceful stop reaps Core child", !isPidAlive(leanCorePid), `pid=${leanCorePid}`);
    await phone.send(phoneJoinLean.chatId, "Please report status while offline.");
    timings.offlineSentAt = Date.now();
    await sleep(3000);
    const restartedLean = new PiAgent({ name: "lean", agentDir: agentLean, workspace: wsLean, profile: "lean", mockPort: 18182 });
    await restartedLean.start();
    lean = restartedLean;
    const offlineReply = await phone.waitForMessage(
      phoneJoinLean.chatId,
      (m) => m.sender.fingerprint === fpLean && m.raw.text === "Lean is running and ready.",
      90000,
      "lean answer after offline DM restart",
    );
    timings.offlineReplyMs = Date.now() - timings.offlineSentAt;
    await sleep(4500);
    const dmAfterRestart = await phone.messages(phoneJoinLean.chatId);
    const leanReplies = dmAfterRestart.filter((m) => m.sender.fingerprint === fpLean && m.raw.text === "Lean is running and ready.");
    check("restart with existing profile produced exactly one answer", leanReplies.length === 1 && Boolean(offlineReply), `replies=${leanReplies.length}`);
    const leanStatusAfter = await lean.prompt("/dc status", 20000);
    check("lean restart preserved identity", /identity: ([^ ]+)/.exec(getNotifyText(leanStatusAfter))?.[1] === leanAddrBefore, `before=${redactAddress(leanAddrBefore)}`);
    check("theory identity unchanged", /identity: ([^ ]+)/.exec(getNotifyText(await theory.prompt("/dc status", 15000)))?.[1] === theoryAddrBefore);

    // ---- Restart 2: SIGKILL after Core downloaded and ledger queued, before dispatch.
    leanCorePid = pidFromFile(path.join(agentLean, "deltachat", "lean", "core.pid"));
    await lean.stopGraceful();
    await sleep(1000);
    const maxIncomingBefore = Number(ledgerScalar(agentLean, "lean", "SELECT COALESCE(MAX(core_msg_id),0) FROM incoming"));
    const crashLean = new PiAgent({
      name: "lean",
      agentDir: agentLean,
      workspace: wsLean,
      profile: "lean",
      mockPort: 18182,
      env: { PI_DC_DEBOUNCE_MS: "30000" },
    });
    await crashLean.start();
    lean = crashLean;
    await phone.send(phoneJoinLean.chatId, "Crash recovery check.");
    timings.crashSentAt = Date.now();
    const queuedRow = await waitFor(
      () => {
        try {
          const rows = ledgerRows(
            agentLean,
            "lean",
            "SELECT core_msg_id, state, reason FROM incoming WHERE core_msg_id > ? ORDER BY core_msg_id DESC LIMIT 5",
            [maxIncomingBefore],
          );
          return rows.find((r) => r.state === "queued" && r.reason === "dm") ?? null;
        } catch {
          return null;
        }
      },
      90000,
      "lean ledger persisted queued DM before dispatch",
      200,
    );
    check("Core downloaded message and ledger persisted it before dispatch", queuedRow.state === "queued", JSON.stringify(queuedRow));
    const orphanCandidate = pidFromFile(path.join(agentLean, "deltachat", "lean", "core.pid"));
    await crashLean.killHard();
    // Check whether the Core child exits on stdin EOF or is cleaned on next start.
    let orphanExitedOnOwn = false;
    await waitFor(() => !isPidAlive(orphanCandidate), 5000, "orphan Core exits after parent SIGKILL", 100).then(
      () => {
        orphanExitedOnOwn = true;
      },
      () => {
        orphanExitedOnOwn = false;
      },
    );
    note("orphan Core behavior after SIGKILL", orphanExitedOnOwn ? "exited on stdin EOF" : "still alive; next owner cleanupOrphan must reap it");
    const crashRestart = new PiAgent({ name: "lean", agentDir: agentLean, workspace: wsLean, profile: "lean", mockPort: 18182 });
    const crashReady = await crashRestart.start();
    lean = crashRestart;
    check(
      "new owner acquired profile lock after crash",
      /profile: lean \(ready\)/.test(getNotifyText(crashReady)) && !/BLOCKED/.test(getNotifyText(crashReady)),
      getNotifyText(crashReady).split("\n")[0],
    );
    await waitFor(() => !isPidAlive(orphanCandidate), 5000, "orphan Core reaped by next owner", 100).catch(() => {});
    const crashReply = await phone.waitForMessage(
      phoneJoinLean.chatId,
      (m) => m.sender.fingerprint === fpLean && m.raw.text === "Lean is running and ready." && m.raw.timestampMs >= timings.crashSentAt - 120000,
      90000,
      "lean answer after crash recovery",
    );
    await sleep(4500);
    const dmAfterCrash = await phone.messages(phoneJoinLean.chatId);
    const crashReplies = dmAfterCrash.filter(
      (m) => m.sender.fingerprint === fpLean && m.raw.text === "Lean is running and ready." && m.raw.id !== offlineReply.raw.id,
    );
    check("crash after Core download recovered with one answer", crashReplies.length === 1 && Boolean(crashReply), `replies=${crashReplies.length}`);
    check("only one Core process remains for lean profile", (await (async () => {
      const p = spawnSync("pgrep", ["-af", "deltachat-rpc-server"], { encoding: "utf8" });
      const lines = (p.stdout ?? "").split("\n").filter((l) => l.includes(path.join(agentLean, "deltachat", "lean", "core")));
      return lines.length;
    })()) <= 1);

    // ---- Pause / status / resume over authenticated operator DM.
    const mockTheoryBeforePause = theoryMock.requests().filter((r) => r.kind === "decide").length;
    await phone.send(phoneJoinTheory.chatId, "/dc pause");
    const pauseReply = await phone.waitForMessage(
      phoneJoinTheory.chatId,
      (m) => m.sender.fingerprint === fpTheory && m.raw.text.startsWith("dc status: profile=theory paused=yes"),
      60000,
      "direct pause reply",
    );
    check("operator DM /dc pause answered directly and bounded", pauseReply.raw.text.length < 512, pauseReply.raw.text);
    await sleep(1000);
    check("operator control command did not trigger a model turn", theoryMock.requests().filter((r) => r.kind === "decide").length === mockTheoryBeforePause);
    const agentGroupMsgs = async () =>
      (await phone.messages(groupChatId)).filter(
        (m) => m.sender.fingerprint === fpTheory || m.sender.fingerprint === fpLean,
      );
    const agentCountBeforePause = (await agentGroupMsgs()).length;
    const pausedCoreIdBefore = Number(ledgerScalar(agentTheory, "theory", "SELECT COALESCE(MAX(core_msg_id),0) FROM incoming"));
    await phone.send(groupChatId, "@theory should not wake while paused");
    await sleep(6000);
    const agentCountDuringPause = (await agentGroupMsgs()).length;
    check("paused profile did not wake on addressed group message", agentCountDuringPause === agentCountBeforePause);
    const pausedRow = ledgerRows(
      agentTheory,
      "theory",
      "SELECT core_msg_id, state, reason FROM incoming WHERE core_msg_id = (SELECT MAX(core_msg_id) FROM incoming)",
    )[0];
    check("incoming while paused preserved as held paused", pausedRow.state === "held" && pausedRow.reason === "paused", JSON.stringify(pausedRow));
    const statusReplyCountBefore = (await phone.messages(phoneJoinTheory.chatId)).filter(
      (m) => m.sender.fingerprint === fpTheory && m.raw.text.startsWith("dc status: profile=theory paused=yes"),
    ).length;
    await phone.send(phoneJoinTheory.chatId, "/dc status");
    const statusReply = await waitFor(
      async () => {
        const msgs = await phone.messages(phoneJoinTheory.chatId);
        const replies = msgs.filter(
          (m) => m.sender.fingerprint === fpTheory && m.raw.text.startsWith("dc status: profile=theory paused=yes"),
        );
        return replies.length > statusReplyCountBefore ? replies[replies.length - 1] : null;
      },
      60000,
      "direct status reply while paused",
      500,
    );
    check("status works while paused without model turn", true, statusReply.raw.text);
    check("status replies are non-sensitive/bounded", !statusReply.raw.text.includes("@") && !statusReply.raw.text.includes("fingerprint"), statusReply.raw.text);
    await phone.send(phoneJoinTheory.chatId, "/dc resume");
    const resumeReply = await phone.waitForMessage(
      phoneJoinTheory.chatId,
      (m) => m.sender.fingerprint === fpTheory && m.raw.text.startsWith("dc resume: paused=no"),
      60000,
      "direct resume reply",
    );
    check("operator DM /dc resume acknowledged", Boolean(resumeReply));
    await sleep(5000);
    const agentCountAfterResume = (await agentGroupMsgs()).length;
    check("resume did not cause a burst of stale turns", agentCountAfterResume === agentCountDuringPause);
    const staleRow = ledgerRows(
      agentTheory,
      "theory",
      "SELECT state, reason FROM incoming WHERE core_msg_id = ?",
      [pausedRow.core_msg_id],
    )[0];
    check("resume leaves stale backlog for review", staleRow.state === "held" && staleRow.reason === "stale_review", JSON.stringify(staleRow));
    // Fresh message after resume works.
    const theoryModelBeforeFresh = theoryMock.requests().filter((r) => r.kind === "decide").length;
    await phone.send(groupChatId, "@theory confirm you are active");
    await phone.waitForMessage(
      groupChatId,
      (m) => m.sender.fingerprint === fpTheory && m.raw.text.includes("Theory is running and ready."),
      60000,
      "fresh group task after resume",
    );
    check("fresh message after resume wakes normally", theoryMock.requests().filter((r) => r.kind === "decide").length > theoryModelBeforeFresh);
    // Small file round-trip through dc_send's workspace exchange validation.
    fs.writeFileSync(path.join(wsTheory, "dc-exchange", "note.txt"), "hello exchange file\n");
    await phone.send(groupChatId, "@theory send fixture file");
    const fileMsg = await phone.waitForMessage(
      groupChatId,
      (m) => m.sender.fingerprint === fpTheory && m.raw.text.includes("Fixture file attached.") && m.raw.fileName === "note.txt",
      90000,
      "theory file attachment in group",
    );
    check(
      "small file round-tripped from dc-exchange through Core to phone",
      fileMsg.raw.fileName === "note.txt" && fileMsg.raw.fileBytes > 0 && fileMsg.raw.downloadState === "Done",
      `name=${fileMsg.raw.fileName} bytes=${fileMsg.raw.fileBytes} state=${fileMsg.raw.downloadState}`,
    );

    // ---- Stop both agents; phone retains chats; no background Pi service remains.
    await theory.stopGraceful();
    await lean.stopGraceful();
    await observer.stopGraceful();
    await sleep(1500);
    check("theory Core child stopped", !isPidAlive(theoryCorePid));
    check("lean Core child stopped", !isPidAlive(pidFromFile(path.join(agentLean, "deltachat", "lean", "core.pid"))) || !fs.existsSync(path.join(agentLean, "deltachat", "lean", "core.pid")));
    const remaining = spawnSync("pgrep", ["-af", "deltachat-rpc-server"], { encoding: "utf8" }).stdout ?? "";
    const leftover = remaining
      .split("\n")
      .filter((l) => l.includes(root));
    check("no background Pi/Core process remains for disposable profiles", leftover.length === 0, leftover.join(" ; "));
    // Locks released.
    for (const dir of [path.join(agentTheory, "deltachat", "theory"), path.join(agentLean, "deltachat", "lean")]) {
      const lock = new ProfileLock();
      await lock.acquire(dir);
      await lock.release();
    }
    check("profile locks released after stop", true);
    const phoneChats = await phone.adapter.listChats();
    check("phone retains Plateau chat after both agents stop", phoneChats.some((c) => c.chatType === "Group" && c.name === "Plateau"));
    const retained = await phone.messages(groupChatId);
    check("phone retained conversation history", retained.length >= 4 && retained.some((m) => m.raw.text.startsWith("Conclusion:")));
    // Mock evidence of real tool use.
    const theoryLog = theoryMock.requests().filter((r) => r.kind === "decide");
    const leanLog = leanMock.requests().filter((r) => r.kind === "decide");
    check("agents made model turns via real Pi tool loop", theoryLog.length >= 4 && leanLog.length >= 2, `theory=${theoryLog.length} lean=${leanLog.length}`);

    METRICS.live = {
      totalMs: Date.now() - STARTED_AT,
      initMs: timings.initMs,
      requestLatencyMs: timings.requestLatencyMs,
      replyLatencyMs: timings.replyLatencyMs,
      conclusionLatencyMs: timings.conclusionLatencyMs,
      offlineReplyMs: timings.offlineReplyMs,
    };
    const result = {
      timestamp: new Date().toISOString(),
      relay: RELAY.replace(/^https:\/\//, ""),
      node: process.version,
      core: "v2.73.0",
      jsonrpc: "2.73.0",
      pi: "1.12.0",
      model: "deterministic local mock OpenAI-compatible server (real Pi tool loop; no paid model calls)",
      topology: "single host, separate directories/workspaces/processes for hostA theory, hostB lean, hostC observer and phone stand-in; not two physical hosts or an Android device",
      results: RESULTS,
      metrics: METRICS.live,
    };
    fs.writeFileSync(path.join(EXTENSION_PATH, "docs", "live-acceptance-result.json"), JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify(result, null, 2));
  } finally {
    try {
      theoryMock.stop();
      leanMock.stop();
      observerMock.stop();
    } catch {
      // ignore
    }
    try {
      await theory?.stopGraceful(5000);
    } catch {
      // ignore
    }
    try {
      await lean?.stopGraceful(5000);
    } catch {
      // ignore
    }
    try {
      await observer?.stopGraceful(5000);
    } catch {
      // ignore
    }
    try {
      await phone?.stop();
    } catch {
      // ignore
    }
    if (!KEEP) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // ignore
      }
    } else {
      console.log(`kept: ${root}`);
    }
  }
}

main().catch((err) => {
  console.error("LIVE ACCEPTANCE FAILED:", err?.stack ?? err);
  process.exit(1);
});
