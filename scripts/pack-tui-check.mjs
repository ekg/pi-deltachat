#!/usr/bin/env node
/**
 * Packed-artifact verification for pi-deltachat.
 *
 * Packs the repository, installs the tarball into an isolated --agent-dir
 * under /tmp, then verifies:
 *   1. inert startup with no --dc-profile (only local /dc attach, no Core/tools/state)
 *   2. uninitialized profile (--dc-profile): /dc status, four dc_* tools, no Core
 *   3. /dc init on a disposable profile over the real chatmail relay
 *      (default https://nine.testrun.org/new), identity + owner-only state files
 *   4. persistent RPC: two sequential starts/stops, /dc status ready, /dc chats,
 *      exactly one Core child while running and zero after stop
 *   5. interactive TUI through an isolated tmux server: /dc status, /reload,
 *      one Core child after reload, Ctrl+C twice to quit, and no leftover
 *      Pi/Core process
 *
 * Usage:
 *   node scripts/pack-tui-check.mjs [--keep] [--skip-tui] [--root=<dir>] [--relay=<url>]
 *
 * Environment:
 *   PI_BIN      Pi executable (default: pi from PATH)
 *   TMUX_BIN    tmux executable (default: tmux from PATH)
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, "..");
const PI_BIN = process.env.PI_BIN || "pi";
const TMUX_BIN = process.env.TMUX_BIN || "tmux";
const ARGS = process.argv.slice(2);
const KEEP = ARGS.includes("--keep");
const SKIP_TUI = ARGS.includes("--skip-tui");
const ROOT_ARG = ARGS.find((a) => a.startsWith("--root="))?.slice("--root=".length);
const RELAY = (ARGS.find((a) => a.startsWith("--relay="))?.slice("--relay=".length) ?? process.env.PI_DC_RELAY_URL ?? "https://nine.testrun.org/new").replace(/\/+$/, "");
// POST target used by adapter.provision: origin + "/new" when the URL has no path.
const RELAY_ACCOUNT_URL = RELAY.endsWith("/new") ? RELAY : `${RELAY}/new`;

const PROFILE = "dcpack";
const TUI_SESSION = "pi-dc-pack-tui";
const TUI_SOCKET = `pi-dc-pack-${process.pid}`;
const STARTED_AT = new Date();

const results = [];
const summary = {};

function check(name, ok, detail = "") {
  results.push({ name, status: ok ? "PASS" : "FAIL", detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` :: ${detail}` : ""}`);
  return ok;
}
function note(name, detail = "") {
  results.push({ name, status: "NOTE", detail });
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
function runSync(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  return { status: res.status, signal: res.signal, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error };
}
function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
function redactAddress(addr) {
  if (!addr) return "(none)";
  const [user, host] = addr.split("@");
  return `${user.slice(0, 2)}……@${host ?? ""}`;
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

// ---------------------------------------------------------------- process scan

function scanProc() {
  const out = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+/g, " ").trim();
      let environ = [];
      try {
        environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean);
      } catch {
        // process may have exited or be inaccessible
      }
      out.push({ pid, cmdline, environ });
    } catch {
      // process exited while scanning
    }
  }
  return out;
}

function corePidsUnder(agentDir) {
  const prefix = `DC_ACCOUNTS_PATH=${path.join(agentDir, "deltachat")}${path.sep}`;
  return scanProc()
    .filter((p) => p.cmdline.includes("deltachat-rpc-server") && p.environ.some((e) => e.startsWith(prefix)))
    .map((p) => p.pid);
}

function corePidForProfile(agentDir, profile) {
  const marker = `DC_ACCOUNTS_PATH=${path.join(agentDir, "deltachat", profile, "core")}`;
  return scanProc()
    .filter((p) => p.cmdline.includes("deltachat-rpc-server") && p.environ.includes(marker))
    .map((p) => p.pid);
}

function piPidsForAgentDir(agentDir) {
  return scanProc()
    .filter((p) => p.pid !== process.pid && p.cmdline.includes(agentDir) && /pi-coding-agent|cli\.js|\/bin\/pi\b/.test(p.cmdline))
    .map((p) => ({ pid: p.pid, cmdline: p.cmdline }));
}

function killQuiet(pid) {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // already gone
  }
}

// ------------------------------------------------------------- mock model HTTP

async function startMockModelServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.method === "GET" && req.url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model", owned_by: "mock" }] }));
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch {
        // ignore non-JSON
      }
      const tools = (parsed?.tools ?? []).map((t) => t.function?.name ?? t.name).filter(Boolean);
      const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
      const system = messages.find((m) => m.role === "system");
      requests.push({
        at: new Date().toISOString(),
        url: req.url,
        tools,
        messageCount: messages.length,
        systemText: typeof system?.content === "string" ? system.content : JSON.stringify(system?.content ?? ""),
        promptText: messages.filter((m) => m.role === "user").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n"),
      });
      const id = `chatcmpl-mock-${requests.length}`;
      const created = Math.floor(Date.now() / 1000);
      const model = "mock-model";
      if (parsed?.stream === false) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id,
          object: "chat.completion",
          created,
          model,
          choices: [{ index: 0, message: { role: "assistant", content: "mock ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const chunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      chunk({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant", content: "mock ok" }, finish_reason: null }] });
      chunk({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    requests,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// ------------------------------------------------------------------ RPC client

class RpcSession {
  constructor({ agentDir, workspace, profile = null, name = "rpc" }) {
    this.agentDir = agentDir;
    this.workspace = workspace;
    this.profile = profile;
    this.name = name;
    this.child = null;
    this.buf = "";
    this.stderr = "";
    this.nextId = 0;
    this.pending = new Map();
    this.notifications = [];
    this.dialogs = [];
    this.events = [];
    this.records = [];
  }

  args() {
    const args = [
      "--mode",
      "rpc",
      "--agent-dir",
      this.agentDir,
      "--session-dir",
      path.join(this.agentDir, "sessions"),
      "--provider",
      "mock",
      "--model",
      "mock-model",
    ];
    if (this.profile) args.push("--dc-profile", this.profile);
    return args;
  }

  async start() {
    this.child = spawn(PI_BIN, this.args(), {
      cwd: this.workspace,
      env: { ...process.env, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (d) => this.onStdout(d.toString("utf8")));
    this.child.stderr.on("data", (d) => (this.stderr += d.toString("utf8")));
    this.child.on("exit", () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`${this.name}: Pi exited while a command was pending`));
      }
      this.pending.clear();
    });
    const commands = await this.command({ type: "get_commands" }, 60000);
    return commands;
  }

  onStdout(chunk) {
    this.buf += chunk;
    for (;;) {
      const idx = this.buf.indexOf("\n");
      if (idx < 0) break;
      const line = this.buf.slice(0, idx).replace(/\r$/, "");
      this.buf = this.buf.slice(idx + 1);
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      this.records.push(rec);
      if (rec.type === "extension_ui_request") {
        if (rec.method === "notify") {
          this.notifications.push({ message: String(rec.message ?? ""), notifyType: rec.notifyType });
        } else if (rec.method === "confirm") {
          this.dialogs.push(rec);
          this.write({ type: "extension_ui_response", id: rec.id, confirmed: false, cancelled: true });
        } else if (rec.method === "select" || rec.method === "input" || rec.method === "editor") {
          this.dialogs.push(rec);
          this.write({ type: "extension_ui_response", id: rec.id, cancelled: true });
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

  command(obj, timeoutMs = 60000) {
    const id = `req-${++this.nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name}: timeout waiting for ${obj.type}`));
      }, timeoutMs);
      this.pending.set(id, { timer, resolve, reject });
      this.write({ ...obj, id });
    });
  }

  async prompt(message, { timeoutMs = 60000, waitSettled = false } = {}) {
    const startNotif = this.notifications.length;
    const startEvent = this.events.length;
    const responsePromise = this.command({ type: "prompt", message }, timeoutMs);
    if (waitSettled) {
      const settledPromise = waitFor(
        () => this.events.slice(startEvent).find((e) => e.type === "agent_settled"),
        timeoutMs,
        `${this.name}: agent_settled after prompt`,
        100,
      );
      const [response, settled] = await Promise.all([responsePromise, settledPromise]);
      await sleep(80);
      return { response, settled, notifications: this.notifications.slice(startNotif) };
    }
    const response = await responsePromise;
    await sleep(120);
    return { response, notifications: this.notifications.slice(startNotif) };
  }

  async notificationText(res) {
    return res.notifications.map((n) => n.message).join("\n");
  }

  async stop(timeoutMs = 15000) {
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
      const timer = setTimeout(() => {
        killQuiet(child.pid);
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 5000);
      }, timeoutMs);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        finish(code, signal);
      });
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    });
  }
}

// ---------------------------------------------------------------- state helpers

function installPackageIntoTempAgent(agentDir, tarball) {
  return runSync(
    PI_BIN,
    ["--agent-dir", agentDir, "install", `npm:pi-deltachat@file:${tarball}`],
    { cwd: REPO, timeout: 180000 },
  );
}

function writeModelsJson(agentDir, baseUrl) {
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          mock: {
            baseUrl,
            api: "openai-completions",
            apiKey: "dummy",
            models: [{ id: "mock-model", name: "Mock Model", contextWindow: 128000, maxTokens: 4096 }],
          },
        },
      },
      null,
      2,
    ) + "\n",
  );
}

function walkState(dir) {
  const out = [];
  function walk(current) {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const st = fs.lstatSync(full);
      out.push({ path: full, rel: path.relative(dir, full), isDir: st.isDirectory(), isSymlink: st.isSymbolicLink(), mode: st.mode & 0o777 });
      if (st.isDirectory() && !st.isSymbolicLink()) walk(full);
    }
  }
  walk(dir);
  return out;
}

function statePermsReport(stateDir) {
  const entries = walkState(stateDir);
  const bad = entries.filter((e) => e.isSymlink || (e.isDir ? e.mode !== 0o700 : e.mode !== 0o600));
  return { entries, bad };
}

const TMUX = (args, opts = {}) => runSync(TMUX_BIN, ["-L", TUI_SOCKET, ...args], opts);
function tuiCapture() {
  return TMUX(["capture-pane", "-pt", TUI_SESSION, "-S", "-250"]).stdout;
}
function removeTuiSocket() {
  const socketDir = `/tmp/tmux-${typeof process.getuid === "function" ? process.getuid() : 0}`;
  try {
    fs.rmSync(path.join(socketDir, TUI_SOCKET), { force: true });
  } catch {
    // ignore
  }
}
async function tuiSend(line) {
  TMUX(["send-keys", "-t", TUI_SESSION, "-l", line]);
  await sleep(350);
  // Argument completions open a selection menu; Escape cancels it so Enter submits.
  TMUX(["send-keys", "-t", TUI_SESSION, "Escape"]);
  await sleep(200);
  TMUX(["send-keys", "-t", TUI_SESSION, "C-m"]);
}

// ------------------------------------------------------------------ main flow

async function main() {
  const root = ROOT_ARG ? path.resolve(ROOT_ARG) : fs.mkdtempSync(path.join(os.tmpdir(), "pi-dc-pack-check-"));
  if (!ROOT_ARG) fs.mkdirSync(root, { recursive: true });
  const tarballDir = path.join(root, "tarball");
  const agentDir = path.join(root, "agent");
  const workspace = path.join(root, "workspace");
  const extractDir = path.join(root, "extracted");
  const stateDir = path.join(agentDir, "deltachat");
  fs.mkdirSync(tarballDir, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  summary.root = root;
  summary.startedAt = STARTED_AT.toISOString();
  summary.relay = RELAY_ACCOUNT_URL;

  const versions = {
    node: process.version,
    npm: runSync("npm", ["--version"]).stdout.trim(),
    pi: runSync(PI_BIN, ["--version"]).stdout.trim(),
    tmux: runSync(TMUX_BIN, ["-V"]).stdout.trim(),
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
  };
  summary.versions = versions;
  note("environment", JSON.stringify(versions));

  let mock = null;
  let rpc = null;
  let tuiStarted = false;
  const cleanupPids = new Set();

  try {
    // ---- 1. npm pack -------------------------------------------------------
    const pack = runSync("npm", ["pack", "--pack-destination", tarballDir], { cwd: REPO, timeout: 120000 });
    const tarName = pack.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.endsWith(".tgz"))
      .pop();
    check("npm pack creates a tarball", pack.status === 0 && Boolean(tarName), tarName ? `${tarName} (${fs.statSync(path.join(tarballDir, tarName)).size} bytes)` : pack.stderr.slice(-300));
    if (pack.status !== 0 || !tarName) throw new Error("npm pack failed");
    const tarball = path.join(tarballDir, tarName);
    summary.tarball = { path: tarball, name: tarName, bytes: fs.statSync(tarball).size, sha256: sha256File(tarball) };
    note("tarball sha256", summary.tarball.sha256);

    // ---- 2. clean isolated install from the packed artifact ---------------
    const install = installPackageIntoTempAgent(agentDir, tarball);
    check(
      "pi install accepts packed tarball via npm:pi-deltachat@file:<tarball>",
      install.status === 0,
      (install.stdout + install.stderr).trim().split("\n").slice(-3).join(" | "),
    );
    if (install.status !== 0) throw new Error("packed install failed");
    const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
    check("clean agent settings records the packed package", JSON.stringify(settings.packages ?? []).includes("npm:pi-deltachat@file:"), JSON.stringify(settings.packages));
    const installedRoot = path.join(agentDir, "npm", "node_modules", "pi-deltachat");
    const installedPkg = JSON.parse(fs.readFileSync(path.join(installedRoot, "package.json"), "utf8"));
    check("installed package is pi-deltachat@0.1.0 under the agent dir", installedPkg.name === "pi-deltachat" && installedPkg.version === "0.1.0", `${installedPkg.name}@${installedPkg.version}`);
    const coreBinary = path.join(agentDir, "npm", "node_modules", "@deltachat", "stdio-rpc-server-linux-x64", "deltachat-rpc-server");
    check("packed install includes pinned Core binary", fs.existsSync(coreBinary), coreBinary);

    // Compare every packed regular file with the installed copy.
    fs.mkdirSync(extractDir, { recursive: true });
    const extract = runSync("tar", ["-xzf", tarball, "-C", extractDir], { timeout: 60000 });
    if (extract.status !== 0) throw new Error(`tar extract failed: ${extract.stderr}`);
    const extractedRoot = path.join(extractDir, "package");
    const packedFiles = [];
    (function walk(dir, base) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, base);
        else if (entry.isFile()) packedFiles.push(path.relative(base, full));
      }
    })(extractedRoot, extractedRoot);
    const mismatched = packedFiles.filter((rel) => {
      const installed = path.join(installedRoot, rel);
      return !fs.existsSync(installed) || sha256File(installed) !== sha256File(path.join(extractedRoot, rel));
    });
    check(
      "installed package files match the packed tarball byte-for-byte",
      mismatched.length === 0 && packedFiles.length > 0,
      mismatched.length ? `mismatched: ${mismatched.slice(0, 5).join(",")}` : `${packedFiles.length} files identical`,
    );
    summary.installed = { root: installedRoot, files: packedFiles.length };

    // Mock model used only to prove tool registration and keep TUI model-valid.
    mock = await startMockModelServer();
    writeModelsJson(agentDir, mock.baseUrl);
    summary.mockBaseUrl = mock.baseUrl;

    // ---- 3. RPC with no --dc-profile: inert installed extension ------------
    rpc = new RpcSession({ agentDir, workspace, profile: null, name: "rpc-noprofile" });
    const noProfileCommands = await rpc.start();
    const noProfileCmdList = (noProfileCommands.data?.commands ?? []).map((c) => c.name);
    check("no --dc-profile: only the local /dc attach command is registered", noProfileCmdList.includes("dc"), `commands=${noProfileCmdList.join(",")}`);
    check("no --dc-profile: no extension load error on stderr", !/Failed to load extension|Error:/.test(rpc.stderr), rpc.stderr.trim().split("\n")[0] || "(stderr empty)");
    const noProfileStatus = await rpc.prompt("/dc status");
    const noProfileStatusText = await rpc.notificationText(noProfileStatus);
    check(
      "no --dc-profile: /dc status explains how to hot-attach",
      /No Delta Chat profile attached/.test(noProfileStatusText) && /\/dc attach <profile-name>/.test(noProfileStatusText),
      noProfileStatusText.split("\n")[0],
    );
    check("no --dc-profile: no Core child process", corePidsUnder(agentDir).length === 0, `pids=${corePidsUnder(agentDir).join(",") || "none"}`);
    check("no --dc-profile: no Delta Chat state dir created", !fs.existsSync(stateDir), `exists=${fs.existsSync(stateDir)}`);
    const noProfileTurn = await rpc.prompt("hello", { waitSettled: true, timeoutMs: 90000 });
    const noProfileTools = mock.requests[mock.requests.length - 1]?.tools ?? [];
    check(
      "no --dc-profile: model turn works and no dc_* tools are registered",
      Boolean(noProfileTurn.settled) && noProfileTools.length > 0 && !noProfileTools.some((t) => t.startsWith("dc_")),
      `tools=${noProfileTools.join(",")}`,
    );
    check("no --dc-profile: still no Core child process after a model turn", corePidsUnder(agentDir).length === 0, `pids=${corePidsUnder(agentDir).join(",") || "none"}`);
    await rpc.stop();
    await sleep(500);
    check("no --dc-profile: no Core child after stop", corePidsUnder(agentDir).length === 0);
    check("no --dc-profile: still no Delta Chat state dir", !fs.existsSync(stateDir));

    // ---- 4. RPC with --dc-profile on an uninitialized profile --------------
    rpc = new RpcSession({ agentDir, workspace, profile: PROFILE, name: "rpc-uninit" });
    const uninitCommands = await rpc.start();
    const dcCommand = (uninitCommands.data?.commands ?? []).find((c) => c.name === "dc");
    check(
      "--dc-profile: /dc command registered from packed-installed extension",
      Boolean(dcCommand) && dcCommand.sourceInfo?.path === path.join(installedRoot, "src", "extension.ts"),
      dcCommand ? `path=${dcCommand.sourceInfo?.path}` : "missing",
    );
    const uninitStatus = await rpc.prompt("/dc status");
    const uninitStatusText = await rpc.notificationText(uninitStatus);
    check(
      "--dc-profile uninitialized: /dc status reports uninitialized",
      /Profile dcpack: uninitialized\. Run \/dc init locally\./.test(uninitStatusText),
      uninitStatusText.split("\n")[0],
    );
    const modelTurn = await rpc.prompt("hello", { waitSettled: true, timeoutMs: 90000 });
    const lastReq = mock.requests[mock.requests.length - 1];
    const expectedTools = ["dc_list", "dc_read", "dc_send", "dc_group"];
    const registeredTools = expectedTools.filter((t) => lastReq?.tools?.includes(t));
    check(
      "--dc-profile uninitialized: four dc_* tools are registered",
      registeredTools.length === expectedTools.length,
      `tools=${(lastReq?.tools ?? []).join(",")}`,
    );
    check(
      "--dc-profile uninitialized: system prompt carries Delta Chat guidance",
      Boolean(lastReq?.systemText?.includes("## Delta Chat messaging")),
      lastReq?.systemText?.includes("## Delta Chat messaging") ? "present" : "missing",
    );
    check("--dc-profile uninitialized: mock model turn completes", Boolean(modelTurn.settled) && modelTurn.response?.success === true, JSON.stringify(modelTurn.response?.data));
    check("--dc-profile uninitialized: no Core child process", corePidsUnder(agentDir).length === 0, `pids=${corePidsUnder(agentDir).join(",") || "none"}`);
    check("--dc-profile uninitialized: no Delta Chat state dir created", !fs.existsSync(stateDir));
    await rpc.stop();
    await sleep(500);
    check("--dc-profile uninitialized: no Core after stop", corePidsUnder(agentDir).length === 0);

    // ---- 5. /dc init on a disposable profile over the real relay -----------
    rpc = new RpcSession({ agentDir, workspace, profile: PROFILE, name: "rpc-init" });
    await rpc.start();
    const initStart = Date.now();
    const initPrompt = await rpc.prompt(`/dc init ${RELAY_ACCOUNT_URL}`, { timeoutMs: 240000 });
    summary.initMs = Date.now() - initStart;
    const initText = await rpc.notificationText(initPrompt);
    const initOk = /Profile "dcpack" initialized\./.test(initText) && /address: .+@/.test(initText) && /fingerprint: [0-9A-F ]+/.test(initText);
    check("/dc init through packed-installed package succeeds on real relay", initOk, initText.split("\n").slice(0, 3).join(" | "));
    if (!initOk) throw new Error(`/dc init failed or unexpected output: ${initText}`);
    const binding = JSON.parse(fs.readFileSync(path.join(stateDir, PROFILE, "profile.json"), "utf8"));
    summary.identity = { address: redactAddress(binding.address), fingerprint: `${String(binding.fingerprint).slice(0, 8)}…`, relay: binding.relay, coreVersion: binding.coreVersion, workspace: binding.workspace };
    check("init binding records nine.testrun.org relay", String(binding.relay).includes("nine.testrun.org"), binding.relay);
    check("init binding records canonical workspace", binding.workspace === fs.realpathSync(workspace), binding.workspace);
    check("init binding records pinned Core version v2.73.0", binding.coreVersion === "v2.73.0", binding.coreVersion);
    const corePid = Number(JSON.parse(fs.readFileSync(path.join(stateDir, PROFILE, "core.pid"), "utf8")).pid);
    summary.initCorePid = corePid;
    check("init leaves exactly one Core child for the profile", corePidForProfile(agentDir, PROFILE).length === 1 && corePidForProfile(agentDir, PROFILE)[0] === corePid, `pid=${corePid}`);
    const perms = statePermsReport(stateDir);
    const dirs = perms.entries.filter((e) => e.isDir);
    const files = perms.entries.filter((e) => !e.isDir);
    check(
      "in init state dirs are 0700 and files are 0600 (no symlinks)",
      perms.entries.length > 0 && perms.bad.length === 0,
      perms.bad.length ? `bad: ${perms.bad.map((b) => `${b.rel}:${b.mode.toString(8)}`).slice(0, 5).join(", ")}` : `${dirs.length} dirs, ${files.length} files`,
    );
    summary.stateFiles = perms.entries.map((e) => `${e.rel} ${e.isDir ? "dir" : "file"} ${e.mode.toString(8)}`);

    // Stop Pi through the normal RPC shutdown path (stdin EOF).
    const initExit = await rpc.stop();
    await sleep(800);
    check("/dc init: Pi exits cleanly on RPC stdin EOF", initExit.code === 0 || initExit.code === null, `exit=${JSON.stringify(initExit)}`);
    check("init: no Core child remains after Pi stops", corePidForProfile(agentDir, PROFILE).length === 0 && !isPidAlive(corePid), `pid=${corePid} alive=${isPidAlive(corePid)}`);

    // ---- 6. persistent RPC: two sequential starts/stops --------------------
    summary.rpcRuns = [];
    for (let i = 1; i <= 2; i++) {
      const runInfo = { run: i };
      rpc = new RpcSession({ agentDir, workspace, profile: PROFILE, name: `rpc-persist-${i}` });
      await rpc.start();
      const status = await rpc.prompt("/dc status", { timeoutMs: 30000 });
      const statusText = await rpc.notificationText(status);
      const ready = /profile: dcpack \(ready\)/.test(statusText) && statusText.includes(`identity: ${binding.address}`) && statusText.includes("core: v2.73.0");
      check(`persistent RPC run ${i}: /dc status ready with same identity`, ready, statusText.split("\n").slice(0, 3).join(" | "));
      const chats = await rpc.prompt("/dc chats", { timeoutMs: 30000 });
      const chatsText = await rpc.notificationText(chats);
      check(`persistent RPC run ${i}: /dc chats returns without error`, chatsText.trim().length > 0 && !/^Error \(/m.test(chatsText), chatsText.split("\n")[0]?.slice(0, 160) ?? "(empty)");
      const pids = corePidForProfile(agentDir, PROFILE);
      runInfo.corePids = pids;
      check(`persistent RPC run ${i}: exactly one Core child while running`, pids.length === 1, `pids=${pids.join(",")}`);
      if (i === 1) {
        // Probe whether RPC mode supports /reload via prompt. Pi 1.12.0 has no RPC reload command;
        // extension commands are handled, other slash text goes to the model.
        const beforePid = pids[0];
        const reloadProbe = await rpc.prompt("/reload", { waitSettled: true, timeoutMs: 60000 });
        const disposition = reloadProbe.response?.data?.disposition;
        const afterPids = corePidForProfile(agentDir, PROFILE);
        note(
          "RPC /reload probe",
          `disposition=${disposition} (handled means a command ran; started means it was sent to the model), corePids ${beforePid} -> ${afterPids.join(",") || "none"}`,
        );
        const probeStatus = await rpc.prompt("/dc status", { timeoutMs: 30000 });
        const probeText = await rpc.notificationText(probeStatus);
        check(`persistent RPC run ${i}: profile still ready after /reload probe`, /profile: dcpack \(ready\)/.test(probeText), probeText.split("\n")[0]);
      }
      const exit = await rpc.stop();
      await sleep(800);
      runInfo.exit = exit;
      check(`persistent RPC run ${i}: Pi exits cleanly`, exit.code === 0 || exit.code === null, `exit=${JSON.stringify(exit)}`);
      const after = corePidForProfile(agentDir, PROFILE);
      check(`persistent RPC run ${i}: zero Core children after stop`, after.length === 0, `pids=${after.join(",") || "none"}`);
      summary.rpcRuns.push(runInfo);
    }

    // ---- 6b. hot attach in an existing no-profile RPC session -------------
    rpc = new RpcSession({ agentDir, workspace, profile: null, name: "rpc-hotattach" });
    const hotCommands = await rpc.start();
    check(
      "hot attach: /dc command available without --dc-profile",
      Boolean((hotCommands.data?.commands ?? []).find((c) => c.name === "dc")),
    );
    const hotBefore = await rpc.prompt("/dc status");
    const hotBeforeText = await rpc.notificationText(hotBefore);
    check("hot attach: no profile attached initially", /No Delta Chat profile attached/.test(hotBeforeText), hotBeforeText.split("\n")[0]);
    const hotPreTurn = await rpc.prompt("hello before attach", { waitSettled: true, timeoutMs: 90000 });
    const hotPreTools = mock.requests[mock.requests.length - 1]?.tools ?? [];
    check(
      "hot attach: no dc_* tools before attach",
      Boolean(hotPreTurn.settled) && !hotPreTools.some((t) => t.startsWith("dc_")),
      `tools=${hotPreTools.join(",")}`,
    );
    const hotAttach = await rpc.prompt(`/dc attach ${PROFILE}`, { timeoutMs: 90000 });
    const hotAttachText = await rpc.notificationText(hotAttach);
    check(
      "hot attach: /dc attach attaches initialized profile and reports ready",
      /Profile "dcpack" attached and ready/.test(hotAttachText) && /profile: dcpack \(ready\)/.test(hotAttachText),
      hotAttachText.split("\n").slice(0, 3).join(" | "),
    );
    const hotAfter = await rpc.prompt("/dc status", { timeoutMs: 30000 });
    const hotAfterText = await rpc.notificationText(hotAfter);
    check("hot attach: /dc status ready without restarting Pi", /profile: dcpack \(ready\)/.test(hotAfterText), hotAfterText.split("\n")[0]);
    const hotCorePids = corePidForProfile(agentDir, PROFILE);
    check("hot attach: exactly one Core child after attach", hotCorePids.length === 1, `pids=${hotCorePids.join(",")}`);
    const hotPostTurn = await rpc.prompt("hello after attach", { waitSettled: true, timeoutMs: 90000 });
    const hotPostReq = mock.requests[mock.requests.length - 1];
    check(
      "hot attach: dc_* tools and guidance appear in same session",
      Boolean(hotPostTurn.settled) &&
        expectedTools.every((t) => hotPostReq?.tools?.includes(t)) &&
        Boolean(hotPostReq?.systemText?.includes("## Delta Chat messaging")),
      `tools=${(hotPostReq?.tools ?? []).join(",")}`,
    );
    const selectionDir = path.join(stateDir, "sessions");
    const selectionFiles = fs.existsSync(selectionDir) ? fs.readdirSync(selectionDir).filter((f) => f.endsWith(".json")) : [];
    check(
      "hot attach: per-session selection persisted owner-only for /reload",
      selectionFiles.length >= 1 && selectionFiles.every((f) => (fs.statSync(path.join(selectionDir, f)).mode & 0o777) === 0o600),
      `files=${selectionFiles.length}`,
    );
    const hotExit = await rpc.stop();
    await sleep(600);
    check("hot attach: Pi exits cleanly", hotExit.code === 0 || hotExit.code === null, `exit=${JSON.stringify(hotExit)}`);
    check("hot attach: zero Core children after stop", corePidForProfile(agentDir, PROFILE).length === 0);

    // ---- 7. interactive TUI via isolated tmux server ------------------------
    if (SKIP_TUI) {
      note("TUI checks", "skipped by --skip-tui");
    } else {
      TMUX(["kill-server"]);
      const tuiCmd = `cd ${JSON.stringify(workspace)} && exec env PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 ${JSON.stringify(PI_BIN)} --agent-dir ${JSON.stringify(agentDir)} --provider mock --model mock-model`;
      TMUX(["new-session", "-d", "-s", TUI_SESSION, "-x", "160", "-y", "50", tuiCmd]);
      tuiStarted = true;
      await waitFor(
        () => {
          const cap = tuiCapture();
          return cap.includes("mock-model") && cap.includes("pi-deltachat@") && cap.includes("src/extension.ts");
        },
        40000,
        "TUI startup showing packed-installed extension",
      );
      check("TUI starts interactively with the packed-installed package", true, "extension listed in startup header");
      check("TUI without --dc-profile is inert before attach", corePidForProfile(agentDir, PROFILE).length === 0);
      await tuiSend("/dc status");
      await waitFor(() => tuiCapture().includes("No Delta Chat profile attached"), 40000, "TUI no-profile status");
      check("TUI no-profile /dc status explains hot attach", true);
      await tuiSend(`/dc attach ${PROFILE}`);
      await waitFor(() => tuiCapture().includes(`profile: ${PROFILE} (ready)`), 90000, "TUI hot attach ready");
      check("TUI /dc attach attaches profile in existing session", tuiCapture().includes(`Profile "${PROFILE}" attached and ready`), "hot attach notification observed");
      const statusCap = tuiCapture();
      const statusLines = statusCap.split("\n").filter((l) => /profile:|identity:|core:|workspace:/.test(l)).slice(-6);
      check("TUI /dc status reports ready after hot attach", statusCap.includes(`profile: ${PROFILE} (ready)`), statusLines.join(" | "));
      const tuiCoreBefore = corePidForProfile(agentDir, PROFILE);
      summary.tui = { corePidsBeforeReload: tuiCoreBefore };
      check("TUI: exactly one Core child while running", tuiCoreBefore.length === 1, `pids=${tuiCoreBefore.join(",")}`);

      await tuiSend("/reload");
      await waitFor(() => tuiCapture().includes("Reloaded keybindings"), 40000, "TUI /reload completion");
      // Wait until the old runtime's Core child is gone and the reloaded runtime has exactly one Core child.
      const oldCorePid = tuiCoreBefore[0];
      await waitFor(
        () => !isPidAlive(oldCorePid) && corePidForProfile(agentDir, PROFILE).length === 1,
        40000,
        "one new Core child after TUI reload and old Core teardown",
      );
      const tuiCoreAfter = corePidForProfile(agentDir, PROFILE);
      summary.tui.corePidsAfterReload = tuiCoreAfter;
      check("TUI: exactly one Core child after /reload", tuiCoreAfter.length === 1 && tuiCoreAfter[0] !== oldCorePid, `before=${tuiCoreBefore.join(",")} after=${tuiCoreAfter.join(",")}`);
      // The new Core child (above) plus post-reload /dc status ready prove the
      // hot-attached profile was reattached from the saved session selection.
      check("TUI: pre-reload Core child was torn down", !isPidAlive(oldCorePid), `oldPid=${oldCorePid} alive=${isPidAlive(oldCorePid)}`);

      const capBeforePostStatus = tuiCapture();
      const readyMarker = `profile: ${PROFILE} (ready)`;
      const countOccurrences = (haystack, needle) => haystack.split(needle).length - 1;
      const beforeCount = countOccurrences(capBeforePostStatus, readyMarker);
      await tuiSend("/dc status");
      await waitFor(
        () => countOccurrences(tuiCapture(), readyMarker) > beforeCount,
        40000,
        "TUI /dc status ready after reload",
      );
      check("TUI: /dc status works after /reload", true, `status notifications before=${beforeCount} after=${countOccurrences(tuiCapture(), readyMarker)}`);
      const tuiCorePostStatus = corePidForProfile(agentDir, PROFILE);
      check("TUI: still exactly one Core child after post-reload status", tuiCorePostStatus.length === 1, `pids=${tuiCorePostStatus.join(",")}`);

      // Quit with Ctrl+C twice (Pi 1.12.0 has no /exit; /quit also exists).
      TMUX(["send-keys", "-t", TUI_SESSION, "C-c"]);
      await sleep(250);
      TMUX(["send-keys", "-t", TUI_SESSION, "C-c"]);
      // tmux session should disappear and the Pi/Core processes should exit.
      await waitFor(() => {
        const has = TMUX(["has-session", "-t", TUI_SESSION]);
        return has.status !== 0;
      }, 30000, "TUI Ctrl+C twice closes tmux session");
      await sleep(1000);
      const tuiCoreEnd = corePidForProfile(agentDir, PROFILE);
      const tuiPiEnd = piPidsForAgentDir(agentDir);
      check("TUI: no Core process remains after Ctrl+C twice", tuiCoreEnd.length === 0, `pids=${tuiCoreEnd.join(",") || "none"}`);
      check("TUI: no Pi process remains after Ctrl+C twice", tuiPiEnd.length === 0, tuiPiEnd.map((p) => p.pid).join(",") || "none");
      tuiStarted = false;
      TMUX(["kill-server"]);
      removeTuiSocket();
    }
  } finally {
    for (const pid of cleanupPids) killQuiet(pid);
    if (tuiStarted) {
      try {
        TMUX(["send-keys", "-t", TUI_SESSION, "C-c"]);
        await sleep(300);
        TMUX(["send-keys", "-t", TUI_SESSION, "C-c"]);
      } catch {
        // ignore
      }
      try {
        TMUX(["kill-server"]);
      } catch {
        // ignore
      }
      removeTuiSocket();
    }
    if (rpc?.child) {
      try {
        await rpc.stop(5000);
      } catch {
        // ignore
      }
    }
    if (mock) await mock.close();
    // Safety net: only processes whose environment points inside our temp root.
    for (const pid of corePidsUnder(agentDir)) killQuiet(pid);
    for (const p of piPidsForAgentDir(agentDir)) killQuiet(p.pid);
    await sleep(400);
    const leftovers = [...corePidsUnder(agentDir), ...piPidsForAgentDir(agentDir).map((p) => p.pid)];
    summary.leftovers = leftovers;
    if (!KEEP) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // ignore
      }
    } else {
      console.log(`kept root: ${root}`);
    }
  }

  summary.finishedAt = new Date().toISOString();
  summary.results = results;
  const failed = results.filter((r) => r.status === "FAIL");
  summary.ok = failed.length === 0;
  console.log("\n=== SUMMARY ===");
  console.log(JSON.stringify(summary, null, 2));
  if (failed.length > 0) {
    console.error(`\n${failed.length} check(s) FAILED: ${failed.map((f) => f.name).join("; ")}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("PACK CHECK FAILED:", err?.stack ?? err);
  console.log("\n=== SUMMARY (partial) ===");
  console.log(JSON.stringify({ root: summary.root, startedAt: summary.startedAt, ok: false, error: String(err?.message ?? err), results, leftovers: summary.leftovers ?? null }, null, 2));
  process.exitCode = 1;
});
