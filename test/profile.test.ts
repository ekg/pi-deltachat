import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  canonicalWorkspace,
  ensureProfileDirs,
  loadBinding,
  newBinding,
  parseDuplicateProfileArgs,
  ProfileLock,
  profilePaths,
  saveBinding,
  validateProfileName,
} from "../src/profile.ts";
import { DcError } from "../src/errors.ts";

function withTempAgentDir(fn: (agentDir: string, workspace: string) => Promise<void> | void) {
  return async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dc-profile-"));
    const agentDir = path.join(root, "agent");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      await fn(agentDir, workspace);
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

test("profile name validation matches the specified regex", () => {
  validateProfileName("theory");
  validateProfileName("a");
  validateProfileName("lean_2-bot");
  assert.throws(() => validateProfileName("Theory"), /profile name/);
  assert.throws(() => validateProfileName("1bot"), /profile name/);
  assert.throws(() => validateProfileName("a".repeat(49)), /profile name/);
  assert.throws(() => validateProfileName("../x"), /profile name/);
  validateProfileName("a".repeat(48));
});

test("duplicate --dc-profile flags are detected even though Pi keeps last", () => {
  assert.deepEqual(parseDuplicateProfileArgs(["pi", "--dc-profile", "a"]), { values: ["a"], duplicate: false });
  assert.deepEqual(parseDuplicateProfileArgs(["pi", "--dc-profile", "a", "--dc-profile", "b"]), {
    values: ["a", "b"],
    duplicate: true,
  });
  assert.deepEqual(parseDuplicateProfileArgs(["pi", "--dc-profile=a", "--dc-profile=b"]), {
    values: ["a", "b"],
    duplicate: true,
  });
  assert.deepEqual(parseDuplicateProfileArgs(["pi", "--dc-profile"]), { values: [""], duplicate: false });
  assert.deepEqual(parseDuplicateProfileArgs(["pi"]), { values: [], duplicate: false });
});

test(
  "state directories and binding files are owner-only and reject symlinks",
  withTempAgentDir((_agentDir, workspace) => {
    const ws = canonicalWorkspace(workspace);
    const paths = profilePaths("theory", ws);
    ensureProfileDirs(paths);
    for (const d of [paths.stateRoot, paths.profileDir, paths.coreDir, paths.incomingDir]) {
      assert.equal(fs.statSync(d).mode & 0o777, 0o700);
    }
    const binding = newBinding({
      name: "theory",
      workspace: ws,
      accountId: 1,
      address: "theory@relay.test",
      fingerprint: "A".repeat(40),
      relay: "nine.testrun.org",
      coreVersion: "v2.73.0",
      now: 123,
    });
    saveBinding(paths, binding);
    assert.equal(fs.statSync(paths.bindingFile).mode & 0o777, 0o600);
    assert.deepEqual(loadBinding(paths), binding);

    // Symlink state file rejected.
    const real = path.join(paths.profileDir, "real.json");
    fs.renameSync(paths.bindingFile, real);
    fs.symlinkSync(real, paths.bindingFile);
    assert.throws(() => loadBinding(paths), (e: unknown) => e instanceof DcError && e.code === "path_rejected");
    fs.unlinkSync(paths.bindingFile);
    fs.renameSync(real, paths.bindingFile);

    // Corrupt binding never regenerates: it throws.
    fs.writeFileSync(paths.bindingFile, "{not json");
    assert.throws(() => loadBinding(paths), /unreadable profile state/);
    fs.writeFileSync(paths.bindingFile, JSON.stringify({ ...binding, name: "other" }));
    assert.throws(() => loadBinding(paths), /does not match profile directory/);

    // Symlink profile directory rejected.
    const stateRoot = path.dirname(paths.profileDir);
    fs.rmSync(paths.profileDir, { recursive: true, force: true });
    fs.symlinkSync(workspace, paths.profileDir);
    assert.throws(() => ensureProfileDirs(paths), (e: unknown) => e instanceof DcError && e.code === "path_rejected");
  }),
);

test("exclusive OS lock rejects a second owner and releases on normal close", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dc-lock-"));
  const dir = path.join(root, "profile");
  fs.mkdirSync(dir, { recursive: true });
  try {
    const a = new ProfileLock();
    const b = new ProfileLock();
    await a.acquire(dir);
    assert.equal(a.held, true);
    await assert.rejects(() => b.acquire(dir), (e: unknown) => e instanceof DcError && e.code === "owner_conflict");
    await a.release();
    assert.equal(a.held, false);
    await b.acquire(dir);
    await b.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("OS lock is released when its owner process is killed (crash release)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dc-lock-crash-"));
  const dir = path.join(root, "profile");
  fs.mkdirSync(dir, { recursive: true });
  const profileModule = new URL("../src/profile.ts", import.meta.url).href;
  const script = `
    import { ProfileLock } from ${JSON.stringify(profileModule)};
    const lock = new ProfileLock();
    await lock.acquire(${JSON.stringify(dir)});
    process.stdout.write("LOCKED\\n");
    setInterval(() => {}, 1000);
  `;
  try {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("child did not acquire lock")), 10000);
      child.stdout.on("data", (d: Buffer) => {
        if (d.toString().includes("LOCKED")) {
          clearTimeout(t);
          resolve();
        }
      });
      child.on("exit", (code) => {
        clearTimeout(t);
        reject(new Error(`child exited early with ${code}`));
      });
    });
    // A second process must be rejected while the child holds the lock.
    const second = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { ProfileLock } from ${JSON.stringify(profileModule)}; const l=new ProfileLock(); try { await l.acquire(${JSON.stringify(dir)}); process.stdout.write("ACQUIRED"); } catch(e) { process.stdout.write("DENIED:"+e.code); }`,
      ],
      { encoding: "utf8", timeout: 10000 },
    );
    assert.match(second.stdout, /DENIED:owner_conflict/);
    // Kill -9 the owner: kernel releases the abstract socket name.
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const parentLock = new ProfileLock();
    await parentLock.acquire(dir);
    await parentLock.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("relay labels strip credentials, query strings and DCLOGIN tokens", async () => {
  // sanitizeRelayLabel is exported from src/profile.ts; use dynamic import for CJS-free test.
  const { sanitizeRelayLabel } = await import("../src/profile.ts");
  assert.equal(sanitizeRelayLabel("DCLOGIN:user@example.org:secret"), "dclogin");
  assert.equal(sanitizeRelayLabel("dcaccount:https://nine.testrun.org/new"), "https://nine.testrun.org/new");
  assert.equal(sanitizeRelayLabel("https://user:pass@nine.testrun.org/new?token=abc#frag"), "https://nine.testrun.org/new");
  assert.equal(sanitizeRelayLabel("nine.testrun.org"), "nine.testrun.org");
  assert.equal(sanitizeRelayLabel("custom"), "custom");
  assert.equal(sanitizeRelayLabel(null), "https://nine.testrun.org/new");
  assert.equal(sanitizeRelayLabel("user:secret@relay.example"), "relay.example");
});

test("session profile selection is owner-only, keyed by hash, and load is side-effect free", async () => {
  const fsmod = await import("node:fs");
  const osmod = await import("node:os");
  const pathmod = await import("node:path");
  const {
    loadSessionSelection,
    saveSessionSelection,
  } = await import("../src/profile.ts");
  const root = fsmod.mkdtempSync(pathmod.join(osmod.tmpdir(), "pi-dc-selsel-"));
  const agentDir = pathmod.join(root, "agent");
  fsmod.mkdirSync(agentDir, { recursive: true });
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    // No selection: null, and no deltachat state directory created.
    assert.equal(loadSessionSelection("session:abc"), null);
    assert.equal(fsmod.existsSync(pathmod.join(agentDir, "deltachat")), false);
    saveSessionSelection("session:abc", {
      version: 1,
      profile: "theory",
      workspace: "/tmp/ws",
      attachedAt: 1234,
    });
    const sessionsDir = pathmod.join(agentDir, "deltachat", "sessions");
    assert.equal(fsmod.statSync(sessionsDir).mode & 0o777, 0o700);
    const files = fsmod.readdirSync(sessionsDir);
    assert.equal(files.length, 1);
    assert.ok(!files[0]!.includes("abc"), "session key is hashed, not stored as filename");
    assert.equal(fsmod.statSync(pathmod.join(sessionsDir, files[0]!)).mode & 0o777, 0o600);
    const loaded = loadSessionSelection("session:abc");
    assert.equal(loaded?.profile, "theory");
    assert.equal(loaded?.workspace, "/tmp/ws");
    assert.equal(loadSessionSelection("session:other"), null);
    // Invalid stored profile name fails closed.
    fsmod.writeFileSync(
      pathmod.join(sessionsDir, files[0]!),
      JSON.stringify({ version: 1, profile: "Bad Name", workspace: "/tmp", attachedAt: 1 }),
    );
    assert.throws(() => loadSessionSelection("session:abc"), /unreadable session profile selection/);
    // Symlink selection file rejected.
    const real = pathmod.join(sessionsDir, "real.json");
    fsmod.renameSync(pathmod.join(sessionsDir, files[0]!), real);
    const linkName = pathmod.join(sessionsDir, files[0]!);
    fsmod.symlinkSync(real, linkName);
    assert.throws(
      () => loadSessionSelection("session:abc"),
      (e: unknown) => e instanceof DcError && e.code === "path_rejected",
    );
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    fsmod.rmSync(root, { recursive: true, force: true });
  }
});
