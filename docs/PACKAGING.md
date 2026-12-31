# Packaging and packed-artifact verification

This document records how `pi-deltachat` is built, packed, installed into a clean isolated
Pi agent directory, and verified in RPC and interactive TUI modes, with evidence from the
runs on `ulivo` on 2026-12-30. It also records packaging gaps found during verification;
none of them were fixed in `src/`.

## What "packed artifact" means here

The artifact is the tarball produced by `npm pack` (default
`pi-deltachat-0.1.0.tgz`). The verification installs that tarball into a fresh temporary
`--agent-dir` under `/tmp` and never loads the repository with `-e`. Pi records the package
in `<agent-dir>/settings.json`, installs it and its runtime dependencies under
`<agent-dir>/npm/node_modules/`, and the extension is loaded from
`<agent-dir>/npm/node_modules/pi-deltachat/src/extension.ts`.

The packed artifact is separate from a repo checkout with `-e`:

- `-e /path/to/pi-deltachat` loads TypeScript from the repo and resolves dependencies from
  the repo's `node_modules/`.
- The packed artifact has no path back to the repo: only the files in `npm pack` output and
  the versions resolved for its `dependencies` are present in the temp agent dir.

## Pinned versions and environment

| Component | Version / value |
| --- | --- |
| Host | `ulivo`, Linux `6.8.0-90-generic` x64 |
| Repo state | working tree with hot `/dc attach` + `/reload` reattach support (post-review fixes and final docs); `npm pack` packs the working tree |
| Node.js | `v25.4.0` |
| npm | `11.13.0` |
| Pi | `1.12.0` (managed install at `/home/bot/.pi/agent/install/releases/1.12.0`) |
| `pi-deltachat` | `0.1.0` |
| Delta Chat Core RPC server | `2.73.0` (`PINNED_CORE_VERSION = "v2.73.0"`) |
| `@deltachat/jsonrpc-client` | `2.73.0` (exact dependency) |
| `@deltachat/stdio-rpc-server` | `2.73.0` (exact dependency) |
| `qrcode-terminal` | `0.12.0` (exact dependency) |
| TypeScript / `@types/node` | `5.9.3` / `25.0.3` |
| tmux | `3.4` (`/usr/bin/tmux`) |
| Chatmail relay | `https://nine.testrun.org/new` (default in `profile.ts`/`adapter.ts` and used for `/dc init`) |
| Mock model | local OpenAI-compatible HTTP server started by `scripts/pack-tui-check.mjs`; no paid model calls |

## Exact commands

### Build and unit checks

```bash
npm install                 # dependency tree (repo)
npm run typecheck           # tsc --noEmit
npm test                    # node --test test/*.test.ts
npm run pack:check          # npm pack --dry-run
```

Observed on the verification host:

- `npm run typecheck`: PASS (no diagnostics)
- `npm test`: PASS, 64 tests / 64 pass / 0 fail
- `npm run pack:check`: PASS, 33 files in the final verification run (includes `docs/PACKAGING.md`, `docs/REVIEW.md`, probes and scripts)

### Pack

```bash
mkdir -p /tmp/pack-artifact
npm pack --pack-destination /tmp/pack-artifact
```

`npm pack` prints the tarball name and details; the script uses the same command and
records the resulting path, byte size and `sha256`. Do not commit the tarball. The
repository has no `*.tgz` ignore rule, so keep the tarball outside the repo or delete it.

### Install the packed artifact into a clean agent dir

```bash
AGENT_DIR=/tmp/pi-dc-pack-check-XXXX/agent
TARBALL=/tmp/pi-dc-pack-check-XXXX/tarball/pi-deltachat-0.1.0.tgz

pi --agent-dir "$AGENT_DIR" install "npm:pi-deltachat@file:$TARBALL"
```

This is the install command used for all packed-artifact checks. It mirrors a normal
`pi install npm:pi-deltachat@<version>` install, except the package source is the local
tarball rather than the npm registry. It runs Pi's own npm install into
`<agent-dir>/npm/`, writes `npm:pi-deltachat@file:<tarball>` to
`<agent-dir>/settings.json`, and pulls the package dependencies (including the pinned
Core binary) from npm.

See [Install pitfalls](#install-pitfalls-and-gaps) for why the plain local tarball path
`pi install <tarball>` is not usable.

### RPC mode

```bash
cd "$WORKSPACE"
PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 pi --mode rpc \
  --agent-dir "$AGENT_DIR" --session-dir "$AGENT_DIR/sessions" \
  --provider mock --model mock-model \
  --dc-profile dcpack
```

The harness writes `<agent-dir>/models.json` pointing at its local mock server only so
model turns can run and expose the registered tool list; `/dc status`, `/dc chats` and
`/dc init` execute as extension commands before model/auth validation. JSONL records are
sent on stdin (`get_commands`, `prompt`); responses and `extension_ui_request` notifications
are read from stdout. The script starts the mock model server on `127.0.0.1:0`.

### TUI mode (tmux)

```bash
tmux -L "$SOCKET" new-session -d -s pi-dc-pack-tui -x 160 -y 50 \
  "cd $WORKSPACE && exec env PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 pi \
     --agent-dir $AGENT_DIR --dc-profile dcpack \
     --provider mock --model mock-model"
tmux -L "$SOCKET" send-keys -t pi-dc-pack-tui -l '/dc status'
tmux -L "$SOCKET" send-keys -t pi-dc-pack-tui Escape   # dismiss argument completion menu
tmux -L "$SOCKET" send-keys -t pi-dc-pack-tui C-m
tmux -L "$SOCKET" capture-pane -pt pi-dc-pack-tui -S -250
# then /reload the same way, capture again, and send C-c twice to quit
```

`pi-deltachat` registers argument completions for `/dc`. In Pi 1.12.0's interactive TUI
the completion menu is open after typing `/dc status`, so a single Enter is consumed by the
menu instead of submitting. The harness cancels the menu with Escape before `C-m`; a person
can press Enter twice or Escape then Enter. This is a TUI/autocompletion interaction, not an
RPC issue.

### Full automated check

```bash
node scripts/pack-tui-check.mjs
# options: --keep (keep temp root), --skip-tui, --root=<dir>, --relay=<url>
```

The script creates a fresh `mkdtemp` root under `/tmp`, packs, installs, runs RPC
no-profile/uninitialized/init/persistent checks, drives the TUI in an isolated tmux server
(`tmux -L pi-dc-pack-<pid>`), and cleans up its temp root, mock server, tmux server and
processes (Core/Pi processes are only matched by `DC_ACCOUNTS_PATH` or argv inside its own
temp root). Exit code is `0` only when no check fails.

## Install pitfalls and gaps

These were observed with Pi `1.12.0` and are not fixed here (no `src/` or Pi changes were
made):

1. **`pi install <tarball>` (plain local path) does not unpack the tarball.**
   Pi treats a non-`npm:`/`git:` source as a local path. For a file it loads that file as
   one extension, so a `.tgz` is handed to the extension loader directly:

   ```text
   $ pi --agent-dir /tmp/agent install /tmp/tarball/pi-deltachat-0.1.0.tgz
   Installing /tmp/tarball/pi-deltachat-0.1.0.tgz...
   Installed /tmp/tarball/pi-deltachat-0.1.0.tgz
   $ cat /tmp/agent/settings.json
   { "packages": ["../tarball/pi-deltachat-0.1.0.tgz"] }
   $ pi --agent-dir /tmp/agent --mode rpc --no-session
   Error: Failed to load extension "/tmp/tarball/pi-deltachat-0.1.0.tgz":
     Failed to load extension: Unknown file extension ".tgz" for /tmp/tarball/pi-deltachat-0.1.0.tgz
   ```

   Use `npm:pi-deltachat@file:<absolute-tarball>` instead, or unpack the tarball into a
   directory and `pi install <directory>` (local packages are loaded in place and need
   their dependencies installed separately). Documenting or changing Pi's handling of
   local tarballs is a Pi-side decision.

2. **`pi install npm:<tarball>` (without `name@`) installs but records an unusable source.**
   It records `npm:/abs/path.tgz`; Pi's npm package paths are derived from `npm:<name>` under
   `<agent-dir>/npm/node_modules/<name>`, so the recorded entry does not resolve to the
   installed package. Use the `npm:pi-deltachat@file:<tarball>` form.

3. **RPC mode has no `/reload` command in Pi 1.12.0.**
   The RPC protocol has `prompt` and extension commands but no reload record, and built-in
   slash commands such as `/reload` are handled by the interactive TUI only. Sending
   `{"type":"prompt","message":"/reload"}` in RPC mode is accepted with
   `data.disposition = "started"` and reaches the model as normal user input; it does not
   reload extensions. In this check the Core child PID was unchanged
   (`1949992 -> 1949992`) and the profile stayed ready. Extension reload was verified only
   through the interactive TUI `/reload`. If RPC clients need reload, Pi would need an RPC
   command or an extension command that calls `ctx.reload()`.

4. **TUI `/exit` is not a Pi command.**
   Pi 1.12.0 documents `/quit`; Ctrl+C twice also shuts down (first clears the editor,
   second within ~500 ms shuts down). The automated TUI check quits with Ctrl+C twice.
   `/quit` was also verified manually during development.

5. **Argument completion can swallow the first Enter in the TUI** (see TUI commands
   above). This is a Pi TUI autocomplete behavior triggered by the extension's
   `getArgumentCompletions`; in RPC mode it has no effect.

## Verification results

Command: `node scripts/pack-tui-check.mjs` (run on `ulivo`, 2026-12-30).
Evidence run: started `2026-12-30T22:35:01.036Z`, finished `2026-12-30T22:35:14.319Z`
(temp root `/tmp/pi-dc-pack-check-mOxmHJ`, removed by the script; `leftovers: []`;
50 PASS, 0 FAIL, 3 NOTE incl. environment, tarball hash and RPC reload probe).

Tarball for that run (includes this document and the other `docs/` + `scripts/` files
present at the time; editing any repo file changes the hash): `pi-deltachat-0.1.0.tgz`,
`250233` bytes, `sha256 dab5bd2cb760d51d46add3b671f605292f3dd1a7a5c42f8fcc983727e83a09fb`.
Rerun the script to measure the hash of the current tree.

### Packed artifact and clean install

| Status | Check | Evidence |
| --- | --- | --- |
| PASS | `npm pack` creates a tarball | `pi-deltachat-0.1.0.tgz` in the temp root |
| PASS | clean agent install from packed tarball | `pi --agent-dir <tmp> install "npm:pi-deltachat@file:<tarball>"` -> `added 14 packages`, exit 0 |
| PASS | clean agent settings records packed package | `["npm:pi-deltachat@file:.../pi-deltachat-0.1.0.tgz"]` |
| PASS | installed package is `pi-deltachat@0.1.0` under the agent dir | `<tmp>/agent/npm/node_modules/pi-deltachat/package.json` |
| PASS | packed install includes pinned Core binary | `<tmp>/agent/npm/node_modules/@deltachat/stdio-rpc-server-linux-x64/deltachat-rpc-server` |
| PASS | installed files match the packed tarball byte-for-byte | 33 files identical (sha256 per file) |

### No `--dc-profile`: installed extension is inert

RPC session with no `-e`, installed package via settings, no `--dc-profile`.

| Status | Check | Evidence |
| --- | --- | --- |
| PASS | only local `/dc` admin command registered | `get_commands` returns `dc,llama,mcp`; no `dc_*` tools |
| PASS | no extension load error on stderr | stderr empty |
| PASS | no Core child process | process scan by `DC_ACCOUNTS_PATH` under the temp agent dir: none |
| PASS | `/dc status` explains hot attach and no state dir exists | `No Delta Chat profile attached. Use /dc attach <profile-name>.`; `<tmp>/agent/deltachat` absent |
| PASS | model turn works and no `dc_*` tools are registered | model request `tools=read,bash,edit,write` |
| PASS | no Core child and no state dir after stop | process scan none, state dir absent |

### `--dc-profile` on an uninitialized profile

| Status | Check | Evidence |
| --- | --- | --- |
| PASS | `/dc` registered from packed-installed extension | `sourceInfo.path=<tmp>/agent/npm/node_modules/pi-deltachat/src/extension.ts` |
| PASS | `/dc status` reports uninitialized | `Profile dcpack: uninitialized. Run /dc init locally.` |
| PASS | four `dc_*` tools are registered | model request `tools=read,bash,edit,write,dc_list,dc_read,dc_send,dc_group` |
| PASS | system prompt carries Delta Chat guidance | `## Delta Chat messaging` present in system message |
| PASS | mock model turn completes | `prompt` response `{"disposition":"started"}` + `agent_settled` |
| PASS | no Core child and no state dir | process scan none; `<tmp>/agent/deltachat` absent |

### `/dc init` on a disposable profile over `nine.testrun.org`

Run through the packed-installed package via RPC `prompt`
`{"type":"prompt","message":"/dc init https://nine.testrun.org/new"}` on fresh temp dirs.

| Status | Check | Evidence |
| --- | --- | --- |
| PASS | `/dc init` succeeds | `Profile "dcpack" initialized.`; init took 786 ms |
| PASS | identity resolves | address `q4qmet9po@nine.testrun.org` (redacted in script summary as `q4……@nine.testrun.org`), fingerprint `CFDF 67D9 5115 52A1 D1E4 632C 4119 E8DC 175A 9FCC` |
| PASS | binding records nine.testrun.org relay | `profile.json` relay `https://nine.testrun.org/new` |
| PASS | binding records canonical workspace | `profile.json` workspace equals `realpath(workspace)` |
| PASS | binding records pinned Core version | `coreVersion = v2.73.0` |
| PASS | exactly one Core child while initialized | one process with `DC_ACCOUNTS_PATH=<tmp>/agent/deltachat/dcpack/core`, PID in `core.pid` |
| PASS | state dirs 0700 and files 0600, no symlinks | 5 dirs, 11 files; includes `profile.json`, `ledger.sqlite`, `core.pid`, `core/accounts.toml`, `core/accounts.lock`, `core/<uuid>/dc.db{,-wal,-shm}` and blob files |
| PASS | Pi exits cleanly on RPC stdin EOF | exit `{"code":0,"signal":null}` |
| PASS | no Core remains after Pi stops | `core.pid` PID no longer alive; process scan none |

Owner-only state file modes observed after init:

```text
dcpack dir 700
dcpack/core dir 700
dcpack/core/<account-uuid> dir 700
dcpack/core/<account-uuid>/dc.db file 600
dcpack/core/<account-uuid>/dc.db-wal file 600
dcpack/core/<account-uuid>/dc.db-shm file 600
dcpack/core/<account-uuid>/dc.db-blobs dir 700
dcpack/core/<account-uuid>/dc.db-blobs/<hash>.jpg|png file 600
dcpack/core/accounts.lock file 600
dcpack/core/accounts.toml file 600
dcpack/core.pid file 600
dcpack/incoming dir 700
dcpack/ledger.sqlite file 600
dcpack/profile.json file 600
```

### Hot attach in an existing RPC session (no restart)

New packed check (`scripts/pack-tui-check.mjs`): start Pi RPC with **no** `--dc-profile` and a
persistent session dir, then attach the already-initialized profile in-process:

| Status | Check | Evidence |
| --- | --- | --- |
| PASS | `/dc` command available without `--dc-profile` | `get_commands` includes `dc` |
| PASS | initially inert | `/dc status` reports `No Delta Chat profile attached`; no `dc_*` tools on model turn |
| PASS | `/dc attach dcpack` attaches existing profile without restarting Pi | notification `Profile "dcpack" attached and ready`; `/dc status` reports `profile: dcpack (ready)` |
| PASS | exactly one Core child after attach | `core.pid` PID alive, one child |
| PASS | tools + prompt guidance appear in same session | next model request tools include `dc_list, dc_read, dc_send, dc_group` and system prompt has `## Delta Chat messaging` |
| PASS | per-session selection persisted owner-only | `<agent-dir>/deltachat/sessions/*.json` mode `0600` |
| PASS | clean stop | exit 0; zero Core children after stop |

### Interactive TUI hot attach + `/reload` reattach

| Status | Check | Evidence |
| --- | --- | --- |
| PASS | TUI starts inert without `--dc-profile` | no Core child; `/dc status` explains attach |
| PASS | `/dc attach dcpack` in TUI attaches profile | notification observed; `profile: dcpack (ready)` |
| PASS | `/reload` reattaches from saved session selection with no flag | old Core PID torn down; exactly one new Core child; `/dc status` ready after reload; no restart of the Pi session |

### Persistent RPC: two sequential starts/stops

Same initialized profile, packed-installed package, two full Pi RPC processes one after
another.

| Status | Check | Evidence |
| --- | --- | --- |
| PASS | run 1 `/dc status` ready with same identity | `profile: dcpack (ready)`, `identity: <same address> fp=...`, `core: v2.73.0` |
| PASS | run 1 `/dc chats` returns without error | `ch_a_pnIQ44NcOw` Single "Saved messages" mode=addressed eligible=no(special_chat) pending=0 |
| PASS | run 1 exactly one Core child while running | one PID (1959570) |
| NOTE | RPC `/reload` probe | `disposition=started`; Core PID `1959570 -> 1959570`; treated as model input, not a reload (gap 3) |
| PASS | run 1 still ready after `/reload` probe | `/dc status` ready |
| PASS | run 1 Pi exits cleanly; zero Core children after stop | exit `{"code":0,"signal":null}`; process scan none |
| PASS | run 2 `/dc status` ready with same identity | same address/fingerprint as init |
| PASS | run 2 `/dc chats` returns without error | same `Saved messages` chat ref |
| PASS | run 2 exactly one Core child while running | one PID (1959762) |
| PASS | run 2 Pi exits cleanly; zero Core children after stop | exit `{"code":0,"signal":null}`; process scan none |

### Interactive TUI through tmux

`tmux -L pi-dc-pack-<pid>` isolated server, packed-installed package, initialized profile.

| Status | Check | Evidence |
| --- | --- | --- |
| PASS | TUI starts interactively with packed-installed package | startup `[Extensions]` lists `pi-deltachat@...:src/extension.ts`; model `mock-model` shown |
| PASS | `/dc status` reports ready | `profile: dcpack (ready)`, `identity: ...`, `workspace: ...`, `core: v2.73.0` connectivity=connected lock=held |
| PASS | exactly one Core child while running | one PID (1959932) |
| PASS | `/reload` completes | `Reloaded keybindings, extensions, skills, prompts, themes, and context files` |
| PASS | pre-reload Core child torn down | old PID 1959932 no longer alive |
| PASS | exactly one Core child after `/reload` | new PID 1960103 only |
| PASS | `/dc status` works after `/reload` | new status notification observed after reload |
| PASS | still exactly one Core child after post-reload status | one PID (1960103) |
| PASS | Ctrl+C twice quits; no Core/Pi remains | tmux session gone; process scans none |

### Cleanup

`leftovers: []`; temp root removed (`--keep` not used); mock server, tmux server and its
socket file cleaned up; no Pi/Core process under the temp root remained.

## RPC vs TUI vs packed artifact summary

| Aspect | Packed artifact | RPC mode | TUI mode |
| --- | --- | --- | --- |
| How loaded | `npm:pi-deltachat@file:<tarball>` installed under `<agent-dir>/npm/node_modules/pi-deltachat`; no `-e`, no repo path | Same installed package; `--mode rpc` reads JSONL on stdin, writes JSONL on stdout | Same installed package; interactive TUI in terminal/tmux |
| No `--dc-profile` | Installed but inert: local `/dc` admin command only, no `dc_*` tools, no Core, no state dir; `/dc attach` persists per-session selection | Verified via `get_commands`, `/dc status`, one model turn, hot attach | Verified via TUI `/dc attach` + `/reload` reattach |
| With `--dc-profile` | `/dc` command and four tools come from the packed install path | `prompt` runs `/dc ...` immediately; notifications via `extension_ui_request.notify`; `get_commands` shows `dc` | Commands typed into editor; output via `ui.notify` in transcript; `[Extensions]` header shows package |
| `/reload` | Not applicable | Not supported by Pi 1.12.0 RPC (no RPC reload record; `/reload` prompt goes to model) | Supported: `Reloaded keybindings, extensions, ...`; session shutdown stops old Core and new session reattaches hot-attached profile from per-session selection with one new Core |
| Core child count | One per running initialized profile | Verified 1 while running, 0 after stop in both runs | Verified 1 before reload, 1 after reload, 0 after Ctrl+C twice |
| Session stop | — | Stdin EOF -> clean shutdown, exit 0 | Ctrl+C twice (or `/quit`) -> clean shutdown |

## Gaps to consider (not fixed here)

- Pi 1.12.0 cannot install a local `.tgz` tarball with `pi install <tarball>`; only
  `npm:pi-deltachat@file:<tarball>` works for a packed artifact. Consider documenting the
  supported form in the repository README or adding a Pi-side tarball install feature.
- Pi 1.12.0 RPC has no reload operation; a client that needs extension reload through
  RPC cannot trigger it through `prompt("/reload")`.
- The `/dc` argument completion menu consumes the first Enter in the TUI; consider whether
  completions are worth this friction or whether Pi should distinguish "complete" from
  "submit" when the typed arg already matches.
- `npm pack` includes `docs/`, `probes/`, and `scripts/` (per `package.json` `files`), so
  the artifact contains this document and test scripts in addition to `src/`; `npm pack`
  size changes as docs/scripts change. Keep tarballs out of git.
