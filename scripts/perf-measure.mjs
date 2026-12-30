#!/usr/bin/env node
/**
 * Runtime performance measurement for pi-deltachat.
 *
 * Provisions N disposable profiles on a real chatmail relay through the real
 * extension's `/dc init` in Pi RPC mode, then measures concurrent startup to
 * `/dc status` ready, idle RSS, Core child count, idle CPU, and graceful
 * stop/restart-to-ready for N=1 and N=10 (configurable).
 *
 * Writes docs/PERFORMANCE.md and prints a JSON summary.
 *
 * Usage:
 *   node scripts/perf-measure.mjs [--profiles=1,10] [--relay=URL] [--keep]
 *     [--settle-ms=10000] [--cpu-window-ms=10000]
 *
 * The script never fabricates numbers: a provisioning or readiness failure
 * aborts non-zero without writing docs/PERFORMANCE.md.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SCRIPT_DIR = path.dirname(new URL(import.meta.url).pathname);
const EXTENSION_PATH = path.resolve(SCRIPT_DIR, "..");
const DOCS_PATH = path.join(EXTENSION_PATH, "docs", "PERFORMANCE.md");
const LIVE_RESULT_PATH = path.join(EXTENSION_PATH, "docs", "live-acceptance-result.json");

const argv = process.argv.slice(2);
const KEEP = argv.includes("--keep");

function option(name, fallback) {
  const prefix = `--${name}=`;
  const eq = argv.find((a) => a.startsWith(prefix));
  if (eq !== undefined) return eq.slice(prefix.length);
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith("--")) return argv[i + 1];
  return fallback;
}

function positiveIntOption(name, fallback) {
  const raw = option(name, String(fallback));
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a non-negative number, got: ${raw}`);
  return n;
}

const RELAY = option("relay", process.env.PI_DC_RELAY_URL ?? "https://nine.testrun.org/new").replace(/\/+$/, "");
const PROFILE_COUNTS = [...new Set(
  option("profiles", "1,10")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0),
)];
if (PROFILE_COUNTS.length === 0) throw new Error("--profiles must list positive integers, e.g. --profiles=1,10");
const SETTLE_MS = positiveIntOption("settle-ms", 10000);
const CPU_WINDOW_MS = positiveIntOption("cpu-window-ms", 10000);
if (CPU_WINDOW_MS <= 0) throw new Error("--cpu-window-ms must be > 0");

const PI_CLI = process.env.PI_CLI ??
  "/home/bot/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent/dist/cli.js";
if (!fs.existsSync(PI_CLI)) throw new Error(`Pi CLI not found: ${PI_CLI}`);
const PI_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(path.dirname(PI_CLI), "..", "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
})();

const CLK_TCK = (() => {
  const r = spawnSync("getconf", ["CLK_TCK"], { encoding: "utf8" });
  const n = Number((r.stdout ?? "").trim());
  return Number.isFinite(n) && n > 0 ? n : 100;
})();

const ACTIVE_AGENTS = new Set();
const SPAWNED_PIDS = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs, label, intervalMs = 100) {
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

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function corePidFromProfile(profile) {
  const file = path.join(profile.agentDir, "deltachat", profile.name, "core.pid");
  try {
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    return Number.isInteger(rec.pid) && rec.pid > 1 ? rec.pid : null;
  } catch {
    return null;
  }
}

function readBinding(profile) {
  const file = path.join(profile.agentDir, "deltachat", profile.name, "profile.json");
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Core processes whose DC_ACCOUNTS_PATH lives under the given directory. */
function scanCorePidsUnder(rootDir) {
  const found = [];
  let entries;
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return found;
  }
  const prefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const env = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
      const line = env.split("\0").find((item) => item.startsWith("DC_ACCOUNTS_PATH="));
      if (!line) continue;
      const value = line.slice("DC_ACCOUNTS_PATH=".length);
      if (value.startsWith(prefix)) found.push(pid);
    } catch {
      // Not readable, not ours, or already gone.
    }
  }
  return found;
}

function readProcStat(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rparen = stat.lastIndexOf(")");
    if (rparen < 0) return null;
    const rest = stat.slice(rparen + 2).trim().split(/\s+/);
    const ppid = Number(rest[1]);
    const utime = Number(rest[11]);
    const stime = Number(rest[12]);
    if (!Number.isFinite(ppid) || !Number.isFinite(utime) || !Number.isFinite(stime)) return null;
    return { ppid, utime, stime };
  } catch {
    return null;
  }
}

function readRssMiB(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
    if (!m) return null;
    return Number(m[1]) / 1024;
  } catch {
    return null;
  }
}

function readOsName() {
  try {
    const text = fs.readFileSync("/etc/os-release", "utf8");
    const m = /^PRETTY_NAME=(?:"([^"]+)"|(.+))$/m.exec(text);
    if (m) return (m[1] ?? m[2]).trim();
  } catch {
    // fall through
  }
  return `${os.type()} ${os.release()}`;
}

function notificationsText(notifications) {
  return notifications.map((n) => n.message).join("\n");
}

class PiRpcProcess {
  constructor({ name, agentDir, workspace }) {
    this.profile = name;
    this.agentDir = agentDir;
    this.workspace = workspace;
    this.child = null;
    this.pid = null;
    this.stdoutBuf = "";
    this.stderr = "";
    this.nextId = 0;
    this.pending = new Map();
    this.notifications = [];
    this.extensionErrors = [];
    this.exitInfo = null;
  }

  get alive() {
    return Boolean(this.child) && this.exitInfo === null && isPidAlive(this.pid);
  }

  spawn() {
    fs.mkdirSync(this.agentDir, { recursive: true });
    fs.mkdirSync(this.workspace, { recursive: true });
    this.stdoutBuf = "";
    this.stderr = "";
    this.exitInfo = null;
    const env = { ...process.env, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };
    delete env.PI_CODING_AGENT_DIR;
    delete env.PI_CODING_AGENT_SESSION_DIR;
    delete env.PI_DC_RELAY;
    const child = spawn(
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
        "--dc-profile",
        this.profile,
      ],
      { cwd: this.workspace, env, stdio: ["pipe", "pipe", "pipe"] },
    );
    this.child = child;
    this.pid = child.pid;
    ACTIVE_AGENTS.add(this);
    if (Number.isInteger(child.pid)) SPAWNED_PIDS.add(child.pid);
    child.stdout.on("data", (chunk) => this.onStdout(chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-8192);
    });
    child.on("exit", (code, signal) => {
      this.exitInfo = { code, signal };
      if (Number.isInteger(this.pid)) SPAWNED_PIDS.delete(this.pid);
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`${this.profile}: Pi exited while command pending (code=${code ?? "null"}, signal=${signal ?? "null"})`));
      }
      this.pending.clear();
    });
    return this.pid;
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
          this.notifications.push({ message: String(rec.message ?? ""), notifyType: rec.notifyType, at: Date.now() });
        } else if (rec.method === "confirm") {
          this.write({ type: "extension_ui_response", id: rec.id, confirmed: false });
        } else if (rec.method === "input") {
          this.write({ type: "extension_ui_response", id: rec.id, value: "" });
        } else if (rec.method === "select" || rec.method === "editor") {
          this.write({ type: "extension_ui_response", id: rec.id, cancelled: true });
        }
      } else if (rec.type === "response") {
        const p = this.pending.get(rec.id);
        if (p) {
          this.pending.delete(rec.id);
          clearTimeout(p.timer);
          p.resolve({ response: rec, notifications: this.notifications.slice(p.startNotif) });
        }
      } else if (rec.type === "extension_error") {
        this.extensionErrors.push(rec);
      }
    }
  }

  write(obj) {
    if (!this.child?.stdin || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  prompt(message, timeoutMs = 120000) {
    const id = `c-${++this.nextId}`;
    const startNotif = this.notifications.length;
    return new Promise((resolve, reject) => {
      if (!this.alive) {
        reject(new Error(`${this.profile}: Pi is not running; cannot send prompt`));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.profile}: timeout waiting for command ${message.slice(0, 80)}`));
      }, timeoutMs);
      this.pending.set(id, { timer, startNotif, resolve, reject });
      if (!this.write({ id, type: "prompt", message })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`${this.profile}: failed to write RPC command`));
      }
    });
  }

  async stopGraceful(timeoutMs = 20000) {
    const child = this.child;
    if (!child || this.exitInfo) {
      ACTIVE_AGENTS.delete(this);
      return this.exitInfo ?? { code: null, signal: null };
    }
    return await new Promise((resolve) => {
      let done = false;
      let termTimer = null;
      let killTimer = null;
      const finish = (code, signal) => {
        if (done) return;
        done = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        ACTIVE_AGENTS.delete(this);
        resolve({ code, signal });
      };
      child.once("exit", (code, signal) => finish(code, signal));
      if (this.exitInfo) {
        finish(this.exitInfo.code, this.exitInfo.signal);
        return;
      }
      termTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }, timeoutMs);
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, timeoutMs + 5000);
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    });
  }

  killHard() {
    const child = this.child;
    if (!child || this.exitInfo) {
      ACTIVE_AGENTS.delete(this);
      return;
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    ACTIVE_AGENTS.delete(this);
  }
}

function readyRegex(profileName) {
  const escaped = profileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`profile: ${escaped} \\(ready\\)`);
}

async function waitForReady(agent, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  const ready = readyRegex(agent.profile);
  let lastText = "";
  let lastErr = "";
  while (Date.now() < deadline) {
    if (!agent.alive) {
      throw new Error(
        `${agent.profile}: Pi exited before ready${agent.stderr ? `; stderr: ${agent.stderr.trim().slice(-600)}` : ""}`,
      );
    }
    let res;
    try {
      res = await agent.prompt("/dc status", Math.max(1000, deadline - Date.now()));
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      if (!agent.alive) {
        throw new Error(
          `${agent.profile}: Pi exited before ready: ${lastErr}${agent.stderr ? `; stderr: ${agent.stderr.trim().slice(-600)}` : ""}`,
        );
      }
      await sleep(100);
      continue;
    }
    lastText = notificationsText(res.notifications);
    if (ready.test(lastText)) return lastText;
    if (/BLOCKED|Error \(/.test(lastText)) {
      throw new Error(`${agent.profile}: blocked before ready: ${lastText}`);
    }
    await sleep(100);
  }
  throw new Error(
    `${agent.profile}: timeout waiting for ready; last status: ${lastText || "(none)"}${lastErr ? `; last error: ${lastErr}` : ""}`,
  );
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    min: round(sorted[0], 1),
    mean: round(sum / values.length, 1),
    max: round(sorted[sorted.length - 1], 1),
  };
}

async function provisionProfiles(profiles) {
  const startedAt = Date.now();
  const perProfileMs = [];
  for (const profile of profiles) {
    const agent = new PiRpcProcess(profile);
    profile.agent = agent;
    agent.spawn();
    // Wait until the RPC loop and extension session_start are ready for commands.
    try {
      await agent.prompt("/dc status", 60000);
    } catch (err) {
      throw new Error(
        `Pi RPC not ready for ${profile.name}: ${err instanceof Error ? err.message : String(err)}` +
          `${agent.stderr ? `; stderr: ${agent.stderr.trim().slice(-600)}` : ""}`,
      );
    }
    const initStart = Date.now();
    const res = await agent.prompt(`/dc init ${RELAY}`, 180000);
    const ms = Date.now() - initStart;
    const text = notificationsText(res.notifications);
    if (!/Profile ".*" initialized/.test(text)) {
      throw new Error(
        `provisioning failed for ${profile.name}: ${text || "(no notification)"}${agent.stderr ? `; stderr: ${agent.stderr.trim().slice(-600)}` : ""}`,
      );
    }
    perProfileMs.push(ms);
    profile.coreVersion = readBinding(profile)?.coreVersion ?? null;
  }
  return {
    totalMs: Date.now() - startedAt,
    perProfileMs: perProfileMs.map((v) => round(v, 1)),
  };
}

async function startAndMeasureReady(profiles) {
  const wallStart = Date.now();
  const measured = await Promise.all(
    profiles.map(async (profile) => {
      const agent = new PiRpcProcess(profile);
      profile.agent = agent;
      const spawnAt = Date.now();
      agent.spawn();
      await waitForReady(agent, 180000);
      const readyAt = Date.now();
      return { profile: profile.name, spawnToReadyMs: readyAt - spawnAt, readyAt };
    }),
  );
  const wallClockMs = Math.max(...measured.map((m) => m.readyAt)) - wallStart;
  return {
    wallClockMs: round(wallClockMs, 1),
    perProfileMs: measured.map((m) => round(m.spawnToReadyMs, 1)),
    stats: stats(measured.map((m) => m.spawnToReadyMs)),
  };
}

function activeProcesses(profiles) {
  return profiles.map((profile) => {
    const piPid = profile.agent?.pid ?? null;
    const corePid = corePidFromProfile(profile);
    const piAlive = isPidAlive(piPid);
    const coreAlive = isPidAlive(corePid);
    const coreStat = corePid ? readProcStat(corePid) : null;
    return {
      profile: profile.name,
      piPid,
      corePid,
      piAlive,
      coreAlive,
      corePpid: coreStat?.ppid ?? null,
      coreParentIsPi: Boolean(coreStat && piPid && coreStat.ppid === piPid),
    };
  });
}

async function measureIdle(profiles, scenarioRoot, settleMs, cpuWindowMs) {
  if (settleMs > 0) await sleep(settleMs);
  const procs = activeProcesses(profiles);
  for (const p of procs) {
    if (!p.piAlive) throw new Error(`Pi process not alive during idle measurement: ${p.profile}`);
    if (!p.coreAlive) throw new Error(`Core child not alive during idle measurement: ${p.profile}`);
  }
  const expectedCorePids = procs.map((p) => p.corePid);
  const scannedCorePids = scanCorePidsUnder(scenarioRoot);
  const unexpectedCorePids = scannedCorePids.filter((pid) => !expectedCorePids.includes(pid));
  if (scannedCorePids.length !== profiles.length || unexpectedCorePids.length > 0) {
    throw new Error(
      `Core child count mismatch: expected ${profiles.length} under ${scenarioRoot}, found ${scannedCorePids.length}` +
        `${unexpectedCorePids.length ? ` (unexpected pids: ${unexpectedCorePids.join(",")})` : ""}`,
    );
  }

  let totalRssRaw = 0;
  const rssPerProfile = procs.map((p) => {
    const piRss = readRssMiB(p.piPid);
    const coreRss = readRssMiB(p.corePid);
    if (piRss === null || coreRss === null) {
      throw new Error(`could not read VmRSS for ${p.profile} (pi=${p.piPid}, core=${p.corePid})`);
    }
    totalRssRaw += piRss + coreRss;
    return {
      profile: p.profile,
      piRssMiB: round(piRss, 1),
      coreRssMiB: round(coreRss, 1),
      totalRssMiB: round(piRss + coreRss, 1),
    };
  });

  const before = new Map();
  for (const p of procs) {
    const piStat = readProcStat(p.piPid);
    const coreStat = readProcStat(p.corePid);
    if (!piStat || !coreStat) throw new Error(`process exited before idle CPU window: ${p.profile}`);
    before.set(p.profile, {
      pi: piStat.utime + piStat.stime,
      core: coreStat.utime + coreStat.stime,
    });
  }
  const cpuStart = Date.now();
  await sleep(cpuWindowMs);
  const cpuElapsedMs = Date.now() - cpuStart;
  const cpuPerProfile = [];
  for (const p of procs) {
    const piStat = readProcStat(p.piPid);
    const coreStat = readProcStat(p.corePid);
    if (!piStat || !coreStat) throw new Error(`process exited during idle CPU window: ${p.profile}`);
    const prev = before.get(p.profile);
    const piTicks = piStat.utime + piStat.stime - prev.pi;
    const coreTicks = coreStat.utime + coreStat.stime - prev.core;
    const deltaTicks = piTicks + coreTicks;
    const percent = (deltaTicks / CLK_TCK / (cpuElapsedMs / 1000)) * 100;
    cpuPerProfile.push({
      profile: p.profile,
      percent: round(percent, 2),
      deltaTicks,
      piDeltaTicks: piTicks,
      coreDeltaTicks: coreTicks,
    });
  }
  const totalDeltaTicks = cpuPerProfile.reduce((sum, item) => sum + item.deltaTicks, 0);
  const totalCpuPercent = (totalDeltaTicks / CLK_TCK / (cpuElapsedMs / 1000)) * 100;
  const meanPerProfileCpu = cpuPerProfile.reduce((sum, item) => sum + item.percent, 0) / cpuPerProfile.length;

  return {
    settleMs,
    rssMiB: {
      total: round(totalRssRaw, 1),
      meanPerProfile: round(totalRssRaw / profiles.length, 1),
      perProfile: rssPerProfile,
    },
    coreChildCount: scannedCorePids.length,
    coreChildrenWithPiParent: procs.filter((p) => p.coreParentIsPi).length,
    cpu: {
      windowMs: cpuElapsedMs,
      clockTicksPerSecond: CLK_TCK,
      percentTotal: round(totalCpuPercent, 2),
      percentPerProfileMean: round(meanPerProfileCpu, 2),
      totalDeltaTicks,
      perProfile: cpuPerProfile,
    },
  };
}

async function stopAllProfiles(profiles, scenarioRoot) {
  const startedAt = Date.now();
  const tracked = profiles.map((profile) => ({
    profile: profile.name,
    piPid: profile.agent?.pid ?? null,
    corePid: corePidFromProfile(profile),
  }));
  await Promise.all(profiles.map((profile) => profile.agent?.stopGraceful(20000)));
  await waitFor(
    () =>
      tracked.every((item) => !isPidAlive(item.piPid) && !isPidAlive(item.corePid)) &&
      scanCorePidsUnder(scenarioRoot).length === 0,
    20000,
    "all Pi and Core processes for scenario to exit",
  );
  for (const profile of profiles) profile.agent = null;
  return { stopMs: round(Date.now() - startedAt, 1) };
}

async function runScenario(profileCount, root) {
  const scenarioRoot = path.join(root, `n${profileCount}`);
  const profiles = Array.from({ length: profileCount }, (_, index) => {
    const pad = String(index + 1).padStart(2, "0");
    const base = path.join(scenarioRoot, `p${pad}`);
    return {
      name: `perf${profileCount}-${pad}`,
      agentDir: path.join(base, "agent"),
      workspace: path.join(base, "workspace"),
    };
  });
  for (const profile of profiles) {
    fs.mkdirSync(profile.agentDir, { recursive: true });
    fs.mkdirSync(profile.workspace, { recursive: true });
  }

  const provisioning = await provisionProfiles(profiles);
  const coreVersion = profiles.map((p) => p.coreVersion).find(Boolean) ?? null;
  await stopAllProfiles(profiles, scenarioRoot);

  const startup = await startAndMeasureReady(profiles);
  const idle = await measureIdle(profiles, scenarioRoot, SETTLE_MS, CPU_WINDOW_MS);
  const stopBeforeRestart = await stopAllProfiles(profiles, scenarioRoot);
  const restart = await startAndMeasureReady(profiles);
  const stopAfterRestart = await stopAllProfiles(profiles, scenarioRoot);

  return {
    profiles: profileCount,
    profileNames: profiles.map((p) => p.name),
    coreVersion,
    provisioning,
    startup,
    idle,
    stopBeforeRestartMs: stopBeforeRestart.stopMs,
    restart,
    stopAfterRestartMs: stopAfterRestart.stopMs,
  };
}

function readLiveMetricsReference() {
  try {
    const parsed = JSON.parse(fs.readFileSync(LIVE_RESULT_PATH, "utf8"));
    return parsed?.metrics ?? null;
  } catch {
    return null;
  }
}

function fmt(value, digits = 1) {
  if (value === null || value === undefined || Number.isNaN(value)) return "n/a";
  return typeof value === "number" ? String(round(value, digits)) : String(value);
}

function renderPerformanceDoc(summary) {
  const scenarios = summary.scenarios;
  const headers = scenarios.map((s) => `N=${s.profiles}`);
  const row = (label, fn) => `| ${label} | ${scenarios.map((s) => fn(s)).join(" | ")} |`;
  const live = summary.messageLatency.referenceMetrics;
  const liveLine = live
    ? `Reference metrics currently in that file: requestLatencyMs=${fmt(live.requestLatencyMs, 0)}, replyLatencyMs=${fmt(live.replyLatencyMs, 0)}, conclusionLatencyMs=${fmt(live.conclusionLatencyMs, 0)}, offlineReplyMs=${fmt(live.offlineReplyMs, 0)}.`
    : "See that file for the measured latency metrics from the separate live acceptance run.";

  const lines = [
    "# Performance measurements — pi-deltachat",
    "",
    `Measured: ${summary.environment.timestamp}`,
    `Host: ${summary.environment.hostCpuCount} × ${summary.environment.hostCpuModel} (${summary.environment.osName}, ${summary.environment.platform} ${summary.environment.osRelease}, ${summary.environment.arch}), ${summary.environment.totalMemoryMiB} MiB RAM`,
    `Runtime: Node ${summary.environment.node}, Pi ${summary.environment.pi}, Delta Chat Core ${summary.environment.core}, relay \`${summary.environment.relay ?? summary.relay}\``,
    `Configuration: named profiles (${scenarios.map((s) => `N=${s.profiles}`).join(", ")}), each own Pi RPC process, agent directory and workspace; model: no model configured (\`/dc\` commands are local and need no agent turn)`,
    "",
    "## Measured values",
    "",
    `| Metric | ${headers.join(" | ")} |`,
    `| --- | ${headers.map(() => "---:").join(" | ")} |`,
    row("Profiles sampled", (s) => String(s.profiles)),
    row("Concurrent startup to `/dc status` ready, wall clock (ms)", (s) => fmt(s.startup.wallClockMs)),
    row("Startup per profile, mean / max (ms)", (s) => `${fmt(s.startup.stats.mean)} / ${fmt(s.startup.stats.max)}`),
    row("Idle RSS, Pi + Core total (MiB)", (s) => fmt(s.idle.rssMiB.total)),
    row("Idle RSS per profile, mean (MiB)", (s) => fmt(s.idle.rssMiB.meanPerProfile)),
    row("Core child processes", (s) => String(s.idle.coreChildCount)),
    row(`Idle CPU over ~${fmt(summary.cpuWindowRequestedMs / 1000, 0)} s window, all processes (%)`, (s) => fmt(s.idle.cpu.percentTotal, 2)),
    row("Idle CPU per profile, mean (%)", (s) => fmt(s.idle.cpu.percentPerProfileMean, 2)),
    row("Graceful stop → restart to ready, wall clock (ms)", (s) => fmt(s.restart.wallClockMs)),
    row("Restart per profile, mean / max (ms)", (s) => `${fmt(s.restart.stats.mean)} / ${fmt(s.restart.stats.max)}`),
    row("Disposable profile provisioning total (s)", (s) => fmt(s.provisioning.totalMs / 1000, 1)),
    "",
    "Sample sizes: one concurrent run per configuration; per-profile startup, idle RSS/CPU and restart samples are N per configuration. No repeated trials.",
    "",
    "## Message latency",
    "",
    "Live message latency was not sampled by `scripts/perf-measure.mjs`. See `docs/live-acceptance-result.json` for measured request/reply/conclusion latencies from the separate live acceptance run (different setup and timing; not directly comparable).",
    "",
    liveLine,
    "",
    "## Methodology",
    "",
    "- `scripts/perf-measure.mjs` uses a temporary root under `/tmp` (removed unless `--keep`) and provisions disposable accounts on the real relay.",
    "- Provisioning: each profile is initialized through the real extension `/dc init <relay>` in Pi RPC mode with an isolated `--agent-dir`, workspace, `--no-extensions`, `--no-mcp`, and `-e <repo>`. Provisioning processes are stopped before measurements.",
    "- Startup: N Pi RPC processes are spawned concurrently. Per-profile time is spawn → `/dc status` output containing `profile: <name> (ready)`; wall clock is first spawn → last profile ready.",
    `- Idle: after all profiles are ready, wait ${fmt(summary.settleMsRequestedMs / 1000, 1)} s; read VmRSS from \`/proc/<pid>/status\` for each Pi process and its Core child; count Core children from per-profile \`core.pid\` files and cross-check against \`/proc/<pid>/environ\` \`DC_ACCOUNTS_PATH\` under the temp root; sample utime+stime from \`/proc/<pid>/stat\` over ~${fmt(summary.cpuWindowRequestedMs / 1000, 0)} s (CLK_TCK=${summary.environment.clockTicksPerSecond}) for aggregate and per-profile idle CPU percent.`,
    "- Restart: gracefully stop all profiles (close RPC stdin, wait for Pi and Core to exit), then restart all N concurrently and measure spawn → `/dc status` ready. This includes initial Core startup and the startup reconcile scan.",
    "- All processes and the temporary directory are cleaned up at the end unless `--keep`.",
    "",
    "## Limitations",
    "",
    "- Single host: shared CPU, disk and page cache; not multi-host or fleet-wide. Values include Node/Pi startup baseline, not Delta Chat Core alone.",
    "- Disposable test-relay profiles have no paired contacts, groups, or message history, so reconciliation scans a nearly empty profile; populated profiles may scan more.",
    "- One run per configuration and no repeated trials or confidence intervals; idle CPU is quantized by the kernel tick resolution.",
    "- No model is configured and no agent turns or messages are generated; live message latency is only the separate reference in `docs/live-acceptance-result.json`.",
    "- Disposable accounts remain on the relay after the run (test relay); the local temp root is deleted unless `--keep`.",
    "- **No performance improvement over agent-comms is claimed.** This document reports measured pi-deltachat values on this host only; no agent-comms benchmark or comparison was run.",
    "",
  ];
  return lines.join("\n");
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dc-perf-"));
  const summary = {
    timestamp: new Date().toISOString(),
    relay: RELAY,
    environment: {
      timestamp: new Date().toISOString(),
      hostCpuCount: os.cpus().length,
      hostCpuModel: os.cpus()[0]?.model ?? "unknown",
      platform: os.platform(),
      osRelease: os.release(),
      osName: readOsName(),
      arch: os.arch(),
      totalMemoryMiB: round(os.totalmem() / (1024 * 1024), 0),
      node: process.version,
      pi: PI_VERSION,
      core: "unknown",
      relay: RELAY,
      clockTicksPerSecond: CLK_TCK,
    },
    settleMsRequestedMs: SETTLE_MS,
    cpuWindowRequestedMs: CPU_WINDOW_MS,
    scenarios: [],
    messageLatency: {
      measuredByThisScript: false,
      referenceFile: "docs/live-acceptance-result.json",
      referenceMetrics: readLiveMetricsReference(),
      note: "Optional live message latency was not sampled here; see docs/live-acceptance-result.json.",
    },
  };

  try {
    for (const count of PROFILE_COUNTS) {
      console.error(`perf: running scenario N=${count} ...`);
      const scenario = await runScenario(count, root);
      summary.scenarios.push(scenario);
      console.error(
        `perf: N=${count} startup=${scenario.startup.wallClockMs}ms restart=${scenario.restart.wallClockMs}ms ` +
          `rss=${scenario.idle.rssMiB.total}MiB cpu=${scenario.idle.cpu.percentTotal}%`,
      );
    }
    const coreVersions = [...new Set(summary.scenarios.map((s) => s.coreVersion).filter(Boolean))];
    summary.environment.core = coreVersions.length ? coreVersions.join(",") : "unknown";
    fs.writeFileSync(DOCS_PATH, renderPerformanceDoc(summary), "utf8");
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    for (const agent of [...ACTIVE_AGENTS]) {
      try {
        await agent.stopGraceful(3000);
      } catch {
        // ignore
      }
    }
    for (const pid of SPAWNED_PIDS) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }
    for (const pid of scanCorePidsUnder(root)) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }
    if (!KEEP) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // ignore
      }
    } else {
      console.error(`kept: ${root}`);
    }
  }
}

main().catch((err) => {
  console.error("PERF MEASURE FAILED:", err?.stack ?? err);
  process.exit(1);
});
