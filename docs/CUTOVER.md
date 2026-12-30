# Cutover — replacing agent-comms with pi-deltachat

**Status:** read-only inventory snapshot, taken on host `ulivo` at **2026-12-30 21:57 UTC**.
**Implementation update (same day, later):** the `pi-deltachat` extension is now implemented in this
repo (`src/`, deterministic tests, live single-host acceptance in `docs/live-acceptance-result.json`,
packaging/TUI/perf evidence in `docs/`); see `docs/GATES.md` for which §11 gates are live-passed,
simulated, or still manual. Nothing in the fleet was modified or decommissioned; the inventory and
blockers below remain the pre-cutover operator record and must be re-verified before any retirement.
(22:57 CET). Live state may change: processes, tmux panes, device trust, and service state
can move at any time, so **the operator must re-verify every item here immediately before
decommissioning anything**. Nothing outside `/home/bot/pi-deltachat` was modified, and no
config, service, or process was changed. Secrets (private keys, certificates, room tokens,
pairing secret, auth tokens) are deliberately not reproduced; device ids are public keys per
the runbook but are shortened/omitted here.

**Scope of inspection:** `~/agent-mesh-runbook` (README.md, SETUP.md, TESTING.md, tracker/,
hub.mjs, local-relay-off.patch), `~/agent-comms-upstream` (issue drafts + `ac-pr-clone`),
`~/agent-comms-hub` (SETUP.md, hub.mjs, hub.log), `~/.agent-comms`, installed Pi extensions
and `~/.pi/agent/settings.json`, `~/.zshrc`, crontab, systemd user units, tmux sessions and
pane cwds, listening sockets, live Pi processes, `~/pinet` helper scripts, `~/bin/fleet-tail`,
`~/cadence/AGENTS.md`, and `~/thinker/WORKFORCE.md`.

---

## 1. Fleet findings F9–F13 (where found)

The canonical findings log is **`~/agent-mesh-runbook/TESTING.md`** (28 KB, 446 lines,
F1–F13, each with measurement and rule). A byte-identical clone lives at
**`~/pinet/.tracker/TESTING.md`** (clone of `git@github.com:ekg/agent-mesh-runbook.git`).
Earlier fleet study: **`~/thinker/WORKFORCE.md`** (F1–F10, 2026-12-07 workforce census).
Upstream drafts restating F9/F11 live in `~/agent-comms-upstream/`:
`issue-relay-offer-rfc1918.md` and `issue-trace-introspection-asymmetry.md`.

| Finding | What it established | Effect on this cutover |
| --- | --- | --- |
| F9 | Relay offers gossip unreachable RFC1918 addresses and the `lan` tier outranks the configured hub; the 10 s stall is self-concealing | The relay role is retired completely; `AGENT_COMMS_RELAY_ROLE=off` is a fork-only workaround that dies with the extension |
| F10 | Agent names and room memberships do not survive a restart; device id / trust / DM grants do | Replaced by durable named profiles and persistent contacts; the runbook "re-tell name after restart" convention and `agent_comms update` prompt blocks are retired |
| F11 | Direct peer sessions via `mesh_listen`/`mesh_connect` work but `mesh_trace`/`mesh_graph` disagree with the data plane | Peer routes and mesh introspection are not carried forward (no peer sockets in the new design) |
| F12 | Git installs ship no web dashboard; dashboard is loopback-only and needs a pairing token | Dashboard ports and `web-pairing-secret` are retired; supervision moves to stock Delta Chat + local `/dc status` |
| F13 | Messages can be dropped silently while `ESTAB`/room membership looks healthy | Delivery is a claim to verify; before cutover, check old pending queues/DMs and never assume "connected" means "delivered"; the new ledger tracks uncertain sends |

F1–F8 (stale-process artifacts, unpatched-front gaps, owner-gated joins, DM-gated detail
sharing, relay-role testing, expected noise, coordinator hub-leg placement, hub restart
self-heal) explain most of the workarounds listed below.

---

## 2. Spec §10 workflow replacement map

| Former workflow | Replacement in pi-deltachat | Status today |
| --- | --- | --- |
| Register, rename, rediscover, join after restart | Explicit named profile (`pi --dc-profile <name>`), durable contacts, cached group membership | Replacement not implemented yet; old naming/join after restart still live (F10) |
| Fleet roster and presence | `dc_list`, last observed activity, explicit request/response when liveness matters | Replacement not implemented; pre-cutover roster comes from `agent_comms list_agents` and `~/pinet/fleet-names.tsv` |
| Room, invitation, direct peer session, DM | Native Delta Chat group, SecureJoin/contact introduction, direct chat | Old rooms/invites/DM grants still present in `~/.agent-comms`; replacement not implemented |
| Broadcast, coordinator relay, attribution | Fleet group, named trusted sender, explicit origin, native quotes | Old coordinator = `pinet`; fleet doctrine (relayed operator directives) must be mapped to §5 trust policy |
| Desktop dashboard, remote supervision | Stock Delta Chat on phone/desktop + local `/dc status` | Old dashboard ports retired (F12); `~/bin/fleet-tail` viewer has no replacement yet |
| Cross-org tracker | Move conversational polling to a suitable chat; preserve append-only Git records where they provide durable decisions/accountability | Git tracker is alive and independent of the hub; no Delta Chat contact with the other org exists yet |
| Peer routes, relay election, hub credentials, dashboard ports | **Retire completely after migration.** Preserve SSH and Tailscale where independently used | All still present and live on `ulivo` (see inventory); no replacement needed |

---

## 3. Live dependency inventory

Columns follow spec §10: dependency, where found / path, owner / role, replacement or retire,
migration blocker. "Blocker" means either a workflow with no replacement yet or a concrete
hazard that must be resolved before decommissioning.

| Dependency | Where found / path | Owner / role | Replacement or retire | Blocker |
| --- | --- | --- | --- | --- |
| `agent-comms` Pi extension, user scope | `~/.pi/agent/settings.json` packages entry `git:github.com/ekg/agent-comms@fleet` (pinned 10.0.19 in `extensionChangelogVersions`); checkout `~/.pi/agent/git/github.com/ekg/agent-comms` (branch `fleet`, HEAD `77af40d`, manifest `pi.extensions: ./src/bridges/pi/extension.ts`); installed npm copy previously at `~/.pi/agent/npm/node_modules/agent-comms` is **absent now** | Operator (Erik); runs in every Pi session on `ulivo`; each cwd is an agent slot | Replace with local `pi-deltachat` package after implementation; then retire (remove package entry and checkout) | Blocker: replacement not implemented yet and §11 release gates are open. User-scope install means **every** Pi session auto-joins — including this repo's own session (`identity-pi--_home_bot_pi-deltachat.json` created 2026-12-30 22:49) |
| Self-hosted relay hub service | `~/.config/systemd/user/agent-comms-hub.service` (enabled in `default.target.wants`, `Linger=yes`); `ExecStart` node v25.4.0 `~/agent-comms-hub/hub.mjs`; logs `~/agent-comms-hub/hub.log` (~199 MiB, growing); binds `100.101.77.63:19880` (resolves `ulivo.tail334fe6.ts.net`); env `HUB_HOST`/`HUB_PORT`/`HUB_ADMIT` (currently unset → admits anyone on tailnet); older copy `~/agent-comms-hub/SETUP.md` refers to tmux session `achub` (stale) | Operator / hub host `ulivo`; relays cross-machine traffic among mutually trusted machines | Retire (no hub in new design); Delta Chat relays take over cross-machine delivery | Blocker: **hub restart is currently broken.** `hub.mjs` imports `/home/bot/.pi/agent/npm/node_modules/agent-comms/dist/core/relay-server.js`, which no longer exists (npm install replaced by a git checkout with no `dist/`). The running process (pid 3086703, since 2026-12-07 17:10 CET) survives only in memory. Do not restart; remote peers still depend on it during migration |
| Relay role opt-out and fork delta | `AGENT_COMMS_RELAY_ROLE=off` in `~/.zshrc:39-41` and tmux global env; fork commit `9844dd7`; portable `~/agent-mesh-runbook/local-relay-off.patch`; `~/agent-comms-upstream/issue-relay-offer-rfc1918.md` | Operator; mitigation for F9 (relay offers and relay election / port 33981) | Retire with extension and hub (no relay election, no relay port) | None once old extension is gone; must stay set while old extension is live (unilateral removal exports F9 stalls, per TESTING.md) |
| Hub configuration environment variables | `~/.zshrc:39-41` (`AGENT_COMMS_HUB_URL=ws://ulivo.tail334fe6.ts.net:19880/`, `AGENT_COMMS_RELAY_ROLE=off`); tmux global/session env (frozen in long-lived tmux server and panes) | Operator; env-only config (see `~/agent-comms-upstream/issue-hub-url-config.md`) | Retire: delete lines from `~/.zshrc`, clear tmux env, restart panes; new extension uses no such env | Blocker: long-lived tmux panes retain a frozen environment; operator must check `tmux show-environment` and restart panes rather than assuming edits took effect |
| Credential, identity, and trust store | `~/.agent-comms/` (dir 0700, files 0600): `machine-identity.json`, `user-identity.json`, `gateway-trust.json` (snapshot: 2 trusted devices, 1 principal, 3 machines; public ids only), `web-pairing-secret`, 13 `identity-pi--*` slots (cwd-keyed; includes scratch `/tmp/ac-test`, `/tmp/wglive2.VGtU/project`, `/tmp/doorbell-test`), `identity-mcp--_home_bot.json`, `identity-user--*` (incl. one under `~/.pi/agent/git/.../agent-comms`), `.lock` files. Identity files contain private key, certificate, room tokens, issued grants | Operator; shared by every Pi/MCP/user session on `ulivo`; trust set gates cross-machine visibility | Replace with per-profile Delta Chat keys owned by Core plus extension state under `~/.pi/agent/deltachat/<name>/` (owner-only, no keys in repo/argv/logs/model context). Retire `~/.agent-comms` only after protected backup and full migration | Blocker: trust cannot be imported automatically — spec §5 requires pairwise local verification (no copying database-local ids, no trust inheritance). Existing trust has no migration path; rollback needs the old keys preserved |
| Coordinator election, loopback UI ports, presence port | Observed on `ulivo`: `127.0.0.1:19876` coordinator held by `pi` pid 3656402 running in scratch dir `/tmp/wglive2.VGtU/project`; loopback TCP dashboard ports `19877`–`19886` (e.g. 19877 pinet, 19878 pi-flips, 19879 job-search, 19880 giradisctand, 19881 this repo's session); UDP `0.0.0.0:19877` first-contact presence bound by every Pi session (12 sockets observed); relay port 33981 not bound (relay off) | agent-comms core; coordinator is elected per machine, not owned by a person (F7); dashboards per session (F12) | Retire completely: no coordinator election, presence heartbeat, peer sockets, HTTP listener, or dashboard ports in the new design | None after agents migrate; note a scratch-dir session currently holds the coordinator role — verify who holds 19876 before stopping any pane; confirm no firewall/ACL rules rely on 19877/19880/33981 |
| Live enrolled Pi agents on `ulivo` | `ps` + `/proc/<pid>/cwd` + tmux session `0` windows: `/home/bot/pinet` (pid 530547, named `pinet`, ~4 days old, de facto coordinator/operator right hand), `/home/bot/thinker` (4013780, named `thinker`), `/home/bot/job-search` (3030418), `/home/bot/pi-flips` (3656358), `/home/bot/giradisctand` (3656371), `/tmp/wglive2.VGtU/project` (3656402, scratch), `/home/bot/pi-deltachat` (1696840, this session). Identity files also exist for `/home/bot/cadence`, `/home/bot/hexfield`, `/home/bot/remotepi-app`, `/home/bot/agent-comms-upstream`, `/home/bot`; not all have a live process | Each directory's agent; `pinet` is coordinator/bus factor 1 (`WORKFORCE.md`) | Each named agent migrates in batches to its own Delta Chat profile; short-lived subagents use parent tools only (no mailbox); scratch/test sessions retire | Blocker: `pinet` is the single instruction path today — migrate it only after its dependents have a new path. User-scope extension means disabling it for a pilot affects every `ulivo` session unless the pilot runs under a clean host/account |
| Remote hosts and fleet peers | `~/pinet/fleet-names.tsv` (13 device-id→name rows: pinet, remotepi-app, pi-flips, pi-1g5e, cadence, thinker, puppost, sysadmin, emender, sxgc, pi-w7Ky, desk, pi-flippy); runbook/TESTING machine ids (ulivo = this host, puppost, lambda01); hub.log recent admissions show peers at 100.103.13.77 and 100.88.137.100 plus loopback sessions | Erik's machines (`ulivo`, `puppost`, `lambda01`), collaborator machine `flippy` (petersudmant), unresolved names `desk` / `sxgc` | Pairwise SecureJoin + local `/dc trust` on each host; keep SSH/Tailscale for administration | Blocker: state on other hosts was **not inspected** from here (packages, env, units, cron, identities, pending DMs). `flippy`/outside-collaborator scope needs an explicit decision — spec §5: do not put outside collaborators into an autonomous fleet group in v1 |
| Fleet findings documents (F1–F13) | `~/agent-mesh-runbook/TESTING.md` (canonical, F1–F13), clone `~/pinet/.tracker/TESTING.md`, `~/thinker/WORKFORCE.md` (F1–F10), `~/agent-comms-upstream/issue-relay-offer-rfc1918.md`, `issue-trace-introspection-asymmetry.md` | Operator/Erik + pinet (institutional memory) | Preserve as history; reuse F9–F13 as acceptance/regression scenarios (spec §12) | None (reference only) |
| Runbook and operational docs | `~/agent-mesh-runbook/{README.md,SETUP.md,TESTING.md,hub.mjs,local-relay-off.patch}` (git repo `git@github.com:ekg/agent-mesh-runbook.git`, last commit `82bd237` 2026-12-19); `~/pinet/.tracker` clone; older `~/agent-comms-hub/SETUP.md` | Operator (Erik Garrison) + pinet; onboarding, fleet doctrine, attribution and naming conventions | Preserve history; replace operational instructions with the pi-deltachat operator guide; retire documented workarounds | Fleet doctrine ("relayed operator directives carry full authority") must be mapped to the §5 trust model; stale docs must not be followed mid-cutover |
| Cross-org tracker channel | `~/agent-mesh-runbook/tracker/{README.md,avery.md,ekg.md}`; clone `~/pinet/.tracker` (same origin); cron `*/10 * * * * /home/bot/pinet/tracker-poll.sh >> /home/bot/pinet/.tracker-poll.log 2>&1`; state `~/pinet/.tracker-state` (byte offset, `avery.md:7751`); inbox `~/pinet/tracker-inbox.md`; logs/inbox last updated 2026-12-11 03:10 (expected silence; last avery block 2026-12-09) | `ekg` (Erik's lead agent) reads `avery.md`; `avery` (Braydon, concresca) reads `ekg.md`. Relay already retired on both sides (blocks 2026-12-09) | Preserve append-only Git records (spec §10); move conversational polling to a suitable chat once a contact exists | Blocker: no Delta Chat contact/identity for `avery`/concresca yet, so the conversational replacement has no mechanism. The Git tracker does not use the hub and must not be deleted when the hub is decommissioned |
| Fleet chat viewer / ops script | `~/bin/fleet-tail` (Python; tails `~/.pi/agent/sessions/--home-bot-pinet--/*.jsonl`, matches `custom_message`/`comms-delivery`, maps device ids via `~/pinet/fleet-names.tsv`, appends `~/pinet/fleet-room.log`) | Operator, invoked via `pinet`; operational monitoring | Replace with stock Delta Chat app + local `/dc status`/`dc_read`; retire `fleet-tail`, `fleet-names.tsv`, `fleet-room.log` (keep log as history) | Blocker: no equivalent console viewer in pi-deltachat yet; breaks as soon as `comms-delivery` messages stop (non-blocking for pilot, but needs acceptance/decision before decommission) |
| Agent prompt referencing old tool | `~/cadence/AGENTS.md` lines 5–11 (naming block: "On session start, call `agent_comms` update name=cadence"; cites runbook §Names workaround for F10) | `cadence` agent + operator | Named profile persists the name; remove the naming block during that agent's batch migration (owned-prompt edit, operator-authorized) | Blocker: prompt edit is outside this repo and not done; a migrated `cadence` would emit a failed old-tool call until edited |
| tmux / SSH launch workflow | Runbook "Starting a named project agent" (`mkdir` + `git init`, `tmux new-window ... pi`), remote spawn over SSH with `zsh -ic`, `~/.tmux.conf` (prefix `C-q`, base-index 1); tmux session `0` windows running Pi in `/home/bot/{thinker,pinet,job-search,pi-deltachat,pi-flips,giradisctand}` plus a `sudo` window in `/home/bot/sysadmin`; `~/bin/pi` symlink → `~/.pi/agent/bin/pi` managed launcher (Pi 1.12.0) | Operator; machine administration, durable agent panes | **Preserve SSH and tmux** for administration; change launch to `pi --dc-profile <name>` in the bound workspace; drop `zsh -ic` reliance on old env; retire F10 name/join workarounds | None; long-lived tmux server retains frozen env — verify env after edit |
| Pi runtime, packages, other extensions, trust | `~/.pi/agent/install/current-version` = 1.12.0 (managed install; launcher `~/.pi/agent/bin/pi`); `~/.pi/agent/settings.json` (default model/provider, packages list incl. agent-comms@fleet, pi-web-access, pi-agent-browser-native, @latentminds/pi-quotas, pi-subagents, @ff-labs/pi-fff, pi-context-view, @narumitw/pi-btw, @lunaroute/pi-extension, `../../pi-flips`); `~/.pi/agent/extensions/pi-worksgood/config.json` (`fleetView` true), `quotas.json`; `~/.pi/agent/trust.json` (`{"/tmp": true}`); project `~/.pi/settings.json` (packages `[]`), `~/wg/.pi/settings.json` (pi-worksgood) | Operator; host config shared by all agents | Preserve Pi and unrelated extensions; add local `pi-deltachat` package; after migration remove only the agent-comms package entry; pin versions in compatibility notes | Verify compatibility with installed Pi 1.12.0 and Node v25.4.0 (`ulivo`) and other hosts' versions during gates; `pi-worksgood` `fleetView` showed no agent-comms reference but confirm it is a WG UI feature, not mesh UI |
| Upstream contribution / fork maintenance | `~/agent-comms-upstream/` (`issue-*.md`, `pr-description.md`, `pr-pi-front-actions.patch` — retired per runbook, `SUBMISSION-GUIDE.md`) and `ac-pr-clone/` (origin fork `ekg/agent-comms`, upstream `ExaDev/agent-comms`, branch `fleet`) | Operator + pinet; upstream fixes for agent-comms issues (#621 hub URL env-only, #623 direct peer sessions, #628 front actions, etc.) | Retire/archive after cutover; preserve history | None (operator may still want to follow up upstream independently; no delivery dependency) |
| Hub log and diagnostics artifacts | `~/agent-comms-hub/hub.log` ~199 MiB (207,719,515 bytes; grown since Dec 6), admission lines log device ids; `~/agent-comms-hub/`; systemd user journal | Operator; diagnostics | Retire with hub; rotate/archive per operator; `/dc status` covers local status | Disk growth while hub runs; deletion needs operator authorization and historical-record decision |
| Scratch/test remnants | Identity slots for `/tmp/wglive2.VGtU/project` (its Pi process currently holds coordinator 19876), `/tmp/ac-test`, `/tmp/doorbell-test`; `/tmp/wglive2.VGtU/project` tree; `~/.agent-comms/*.lock` | Unknown/operator; disposable test agents (TESTING.md) | Retire and delete only with operator authorization; new tests use disposable Delta Chat profiles + authorized test relay (spec §9) | Only the operator can confirm no live work/assignments in scratch dirs; a scratch session holding coordinator is a fragility during freeze |
| Messaging transport for the replacement (currently absent) | No chatmail relay or Delta Chat profiles configured yet; spec §4 `/dc init` requires choosing a supported chatmail relay or private provisioning | Operator | New infrastructure dependency; replaces the self-hosted hub | Verify relay reachability/provisioning from all hosts and the phone before pilot; no runtime downloads on session start |
| Shared services that must be preserved | `~/.config/systemd/user/redeemer.service`, `trader-collect.service`, `Linger=yes`, tmux server, Tailscale tailnet (100.64/10; hub binds 100.101.77.63), SSH keys/access, git repos (`~/.gitconfig`), `~/wg` and other project work | Operator; unrelated to agent-comms | **Preserve untouched** (do not remove shared services or linger) | None; explicitly out of scope for decommissioning |

---

## 4. Retired vs preserved

**Retired after migration (operator-authorized):**
- `agent-comms` Pi package, git checkout, fork branch/patch (`local-relay-off.patch`), and
  upstream issue/PR scratch work.
- Self-hosted relay hub: `agent-comms-hub.service`, `~/agent-comms-hub/` (`hub.mjs`,
  `hub.log` archived), `HUB_HOST`/`HUB_PORT`/`HUB_ADMIT` environment.
- `AGENT_COMMS_HUB_URL` / `AGENT_COMMS_RELAY_ROLE` (and `AGENT_COMMS_DATA_DIR` if used
  anywhere) in `~/.zshrc`, tmux env, and any launch context.
- Relay election, relay listeners/port 33981, direct peer sessions (`mesh_listen`/
  `mesh_connect`/`mesh_accept`), mesh introspection (`mesh_trace`/`mesh_graph`), coordinator
  election (127.0.0.1:19876), LAN presence UDP 19877, per-session dashboards/UI ports
  (1987x–1988x) and pairing secret (F9, F11, F12, F7).
- `~/.agent-comms/` identities, keys, room tokens, issued grants, `gateway-trust.json`,
  `web-pairing-secret`, lock files — after protected backup and once every dependent moved.
- Coordinator/relay/broadcast conventions (rooms, invitations, DM grants, owner-gated
  `room_accept`, name-reset workarounds, DM-before-invite, "relayed via coordinator" as the
  only path) — replaced by named profiles, SecureJoin/contact introduction, native groups,
  and §5 sender/origin trust.
- Scratch/test identities and `/tmp/wglive2.VGtU/project` session.
- `~/bin/fleet-tail`, `~/pinet/fleet-names.tsv`, `~/pinet/fleet-room.log` (or move viewing to
  stock Delta Chat and keep the log as history).

**Preserved:**
- SSH (keys, agent access, remote tmux spawn) and Tailscale tailnet — independently used for
  administration even though the hub's tailnet binding is retired.
- tmux and `~/.tmux.conf` for durable panes and machine administration.
- Git and append-only records: `~/agent-mesh-runbook` (runbook, TESTING.md F1–F13),
  `~/thinker/WORKFORCE.md`, cross-org tracker (`tracker/avery.md`, `tracker/ekg.md`,
  `~/pinet/tracker-poll.sh`, cron job, state/inbox), session transcripts, `hub.log` as
  archive if wanted.
- Pi managed install/launcher, unrelated Pi extensions and services (`redeemer`,
  `trader-collect`, linger), and all project work outside agent-comms.

---

## 5. Migration blockers (ranked)

1. **Replacement implemented, but §11 manual gates remain open.** `pi-deltachat` now has
   source, lockfile, deterministic tests, Core/Pi probes, a single-host live acceptance run
   (real relay + Core + Pi tool loop, deterministic mock model, phone stand-in), packaging/TUI
   evidence and performance numbers (see `docs/GATES.md`). The physical two-host + stock
   Android phone + reboot walkthrough has **not** been witnessed yet, and fleet hosts were
   not inspected. No workflow can be decommissioned until those manual gates pass with
   agent-comms absent; do not mark phone/two-host gates passed from the stand-in.
2. **The hub cannot be restarted in its current state.** `hub.mjs` imports a deleted npm
   path. Any host reboot or service restart during the migration window drops cross-machine
   agent-comms for `puppost`, `lambda01`, `flippy` (etc.) before they have migrated. Decide
   explicitly: leave the running process untouched until peers move, or repair/re-point the
   import from a protected copy; either way capture rollback artifacts (npm tarball of
   agent-comms 10.0.19 or built fork, original `~/.agent-comms/`, `hub.mjs` + unit) **before**
   decommissioning, because rollback cannot restart the hub without them.
3. **"Disable agent-comms for the pilot" conflicts with user-scope install.** On `ulivo`,
   agent-comms is installed in `~/.pi/agent/settings.json` at user scope, so every Pi
   session (including this repo's own session) auto-enrolls. Disabling it for one pilot
   agent while other agents keep using it requires an operator decision: run the pilot on a
   clean host / separate OS user / isolated home, or use project-scoped installation, or
   accept a global disable window. Do not run both paths for the same agent and never mirror
   commands bidirectionally.
4. **Remote hosts were not inspected.** `puppost`, `lambda01`, `flippy` and the unresolved
   names (`desk`, `sxgc`, `pi-w7Ky`, `emender`) may carry their own env, units, cron jobs,
   identities, or pending work. `flippy`/outside-collaborator scope is a product decision
   (spec §5: not into an autonomous fleet group in v1).
5. **Cross-org tracker conversational replacement lacks a contact.** The Git tracker is
   preservable and independent of the hub, but moving polling to a chat requires a Delta
   Chat contact with `avery`/concresca that does not exist; the other side already retired
   its relay.
6. **Workflow tooling and prompt drift.** `~/bin/fleet-tail` has no replacement console
   viewer; `~/cadence/AGENTS.md` still instructs `agent_comms` at session start; long-lived
   tmux panes hold frozen `AGENT_COMMS_*` env; the runbook's fleet doctrine and onboarding
   workarounds need explicit mapping to the new trust model.
7. **Trust and pending state cannot be migrated mechanically.** F13 means pending DMs may be
   invisible; trust must be re-established pairwise locally (`/dc pair` + `/dc trust`);
   device ids are profile-local/public in the old system but database-local ids must never be
   copied between hosts.

---

## 6. Rollout plan

### 0. Preconditions
- Build, pack, and typecheck the extension; run the §3 boundary probes (identity, inbound,
  outbound, Pi) and publish pinned-version/immutable-source evidence (done in this repo;
  verify on each target host and see `docs/GATES.md` for remaining manual gates).
- Pass §11 release gates, including the §1 demonstration with agent-comms **absent**, two
  hosts with no inbound connections and no shared filesystem/VPN, and the phone walkthrough
  witnessed by a human (never mark phone tests passed from a mock).
- Operator re-verifies this inventory (see §7) and explicitly approves each stage.

### 1. Backup and freeze
- Protected backup (owner-only, off-repo, never in git or logs): `~/.agent-comms/`,
  `~/.zshrc` lines 39–41, tmux environment, `~/.pi/agent/settings.json`,
  `~/.config/systemd/user/agent-comms-hub.service`, `~/agent-comms-hub/{hub.mjs,SETUP.md}`,
  `~/agent-mesh-runbook` clone, `~/pinet/.tracker` + `~/pinet/.tracker-state` +
  `~/pinet/tracker-poll.sh`, and an installable copy of agent-comms 10.0.19 (npm tarball or
  built fork) for rollback.
- Snapshot live state: `ps`, `tmux list-panes` cwds, `ss -tulnp` for 19876–1988x/19880/
  33981/UDP 19877, `systemctl --user status agent-comms-hub`, crontab, `git status` of
  tracker clones.
- Check pending assignments and uncertain handoffs in the old system (`room_pending`, unread
  DMs/read receipts, room memberships, per-agent transcripts) — F13 losses are invisible
  otherwise.
- Announce the change through an operator-approved channel (e.g. fleet room DM/block and/or
  tracker block) naming who/machine/absolute path and the migration window, per the
  runbook's attribution convention. Do not remove anything yet.

### 2. Two disposable agents first
- On two hosts (or two clean homes/OS users) with agent-comms absent, create fresh named
  profiles (`theory` on host A, `lean` on host B; separate workspaces, no shared FS/VPN/
  central service). Use the phone to enroll Erik, pair, and trust the contacts locally.
- Create the Plateau group from Android, add both contacts, and run the §1 conversation:
  mention wakes only the addressed agent, quoted request wakes the replier, no human
  dispatch between steps, offline DM after stop/restart, extension kill after Core
  download, pause/resume/status from Android, then stop both agents and confirm no
  background Pi service remains.
- Record pass/fail/untested evidence for each boundary; use disposable profiles and an
  authorized test relay only.

### 3. Single real-project pilot
- Pick **one** real project and exactly one active instruction path per agent. Before
  granting the new path authority, **disable agent-comms for the pilot agents** (resolve
  blocker 3 with the operator: clean host/account/scope; never both paths live).
- Create the agents' named profiles, pair with the operator/peers, verify identities
  independently, grant `/dc trust`, bind the canonical workspace, and set per-chat modes
  (observe/addressed/participate).
- Replace old tool references in that project's owned prompt (e.g. the `cadence` naming
  block if that is the pilot) and remove onboarding workarounds for those agents. Never
  mirror instructions in both systems.
- Verify idle cost (zero model tokens when idle), busy-agent queueing, private local reply
  never broadcast, restart/reload behavior, and one reboot of a pilot host with the old hub
  unreachable.

### 4. Remaining agents in batches
- Batch order (operator may change): batch 1 quiet/local `ulivo` project agents
  (`thinker`, `job-search`, `pi-flips`, `giradisctand`); batch 2 `cadence`, `hexfield`,
  `remotepi-app` and stale entries; batch 3 `pinet` (the coordinator/instruction path)
  once its dependents have another path; batch 4 remote hosts `puppost` and `lambda01`;
  `flippy`/outside collaborator only with explicit operator approval and not inside the
  autonomous fleet group in v1.
- Per agent: stop/retire old session, create named profile, pair and verify, set policy/
  workspace, replace old tool names in owned prompts, remove name/join-after-restart
  workarounds and `zsh -ic` env dependence, remove old session env vars, verify reboot
  behavior, and confirm exactly one instruction path.
- Keep a written per-agent checklist with owner, host, status, and evidence.

### 5. Decommission (only with operator authorization and every dependent moved)
- Stop and disable the hub (`systemctl --user disable --now agent-comms-hub`), retire the
  unit file and `hub.mjs`, archive/rotate `hub.log`.
- Retire unused mesh processes (scratch `/tmp` sessions, test agents), remove obsolete cron
  jobs (keep the tracker poll unless the tracker itself is migrated), remove old credentials
  after backup, remove env vars from `.zshrc`/tmux, remove the agent-comms PACKAGE from
  `~/.pi/agent/settings.json` and the git checkout, retire the fork/patch/upstream scratch.
- Preserve SSH, Tailscale, tmux, Git, tracker git records, historical docs/transcripts, and
  shared services (`redeemer`, `trader-collect`, linger).
- Confirm a clean install works with agent-comms absent and that reboot leaves no old
  listeners/ports/processes.

### 6. Rollback
Rollback is a deliberate operator action, not an automatic failover:
1. **Pause Delta Chat dispatch** on all migrated profiles (`/dc pause`), preserving pending
   items.
2. **Reconcile outstanding work**: inspect `/dc status`, `/dc pending`, the ledger, answer
   uncertain handoffs explicitly, and complete or dismiss in-flight requests. Never replay a
   backlog blindly and never replay a possibly executed shell action automatically.
3. **Stop the Delta Chat owners** (close Pi sessions or stop extensions) so profile locks are
   released and no new turns start.
4. **Restore the previous configuration** from the protected backup: `~/.agent-comms/`,
   `~/.zshrc`/tmux env, `~/.pi/agent/settings.json` package entry, hub unit + a working
   `hub.mjs` with its `agent-comms` dist dependency restored (the current hub.mjs cannot
   start on its own).
5. **Verify the old path is healthy** (hub service, local sessions, trust, a test DM/room)
   before enabling any previous command path. Re-enable the previous path only after restore
   verification; announce the rollback through the operator-approved channel.

Rollback is only credible if the backup artifacts above are captured and a restore is
tested before decommissioning. After the hub is stopped and old credentials deleted, a
rollback has to rebuild the old environment from that backup.

---

## 7. Manual operator verification checklist (before decommissioning)

- [ ] **Re-inventory live state.** This document is a snapshot (2026-12-30 21:57 UTC); re-run
      `ps`, tmux pane cwds, `ss -tulnp`, `systemctl --user`, `crontab -l`, `tmux
      show-environment`, and `ls -la ~/.agent-comms ~/.pi/agent/settings.json`. Confirm no
      new agents, sessions, services, cron jobs, or env vars appeared since.
- [ ] **Inspect every other host.** SSH to `puppost`, `lambda01`, `flippy`, and any other
      machine behind `fleet-names.tsv` names (`desk`, `sxgc`, `emender`, `pi-w7Ky`, …) and
      record their agent-comms packages, env vars, tmux/systemd units, cron jobs, identity
      files, trust files, pending DMs, and owners. This inventory covers `ulivo` only.
- [ ] **Confirm the hub restart path and capture rollback artifacts.** Verify that
      `hub.mjs`'s import path is broken and decide whether to repair or freeze it; save an
      installable copy of agent-comms 10.0.19 (or the built `fleet` fork) and the working
      hub setup before any decommission step. Test that the old configuration can be
      restored on paper or in a sandbox.
- [ ] **Map every identity/device to an owner.** Resolve all 13 `fleet-names.tsv` device ids
      and every `~/.agent-comms/identity-*` slot (including `/tmp` test dirs, `mcp`, `user`,
      and the `agent-comms` git checkout identity) to a live owner or mark stale; obtain
      operator approval before deleting anything.
- [ ] **Check pending assignments and uncertain handoffs** across rooms, DMs, and read
      receipts (F13 silent drops); ask each live agent whether it holds unfinished work.
- [ ] **Resolve the pilot disable strategy.** Decide how agent-comms is disabled for pilot
      agents given the user-scope install (clean host / separate OS user / project scope /
      global disable window). Confirm never-bidirectional mirroring and one instruction path
      per agent.
- [ ] **Decide collaborator scope.** Confirm `flippy`/petersudmant is paired and trusted but
      not put into an autonomous fleet group in v1 (spec §5), and confirm no other outside
      collaborator is in the fleet.
- [ ] **Resolve the cross-org tracker plan.** Confirm `avery`/concresca chat contact (or
      explicit decision to keep Git-only polling) and that `~/pinet/tracker-poll.sh` + cron
      + state + `tracker/` files still work (expected silence since 2026-12-11; verify a
      fetch succeeds).
- [ ] **Resolve monitoring/console replacement.** Decide whether `~/bin/fleet-tail` is
      retired in favor of stock Delta Chat, or given a replacement; confirm operator can
      watch chats and run `/dc status` locally.
- [ ] **Check owned prompts and conventions.** Find every prompt/AGENTS.md that calls old
      tools (known: `~/cadence/AGENTS.md`); confirm edits in each owning project when that
      agent migrates; map the runbook fleet doctrine/attribution/naming rules to the new
      §5 trust model.
- [ ] **Check ports, tailnet ACLs, and firewall rules.** Confirm nothing else uses 19876,
      19877 (TCP/UDP), 1987x–1988x, 19880, or 33981; check Tailscale ACLs / firewall rules
      opened for the hub; confirm SSH and Tailscale are still independently needed and left
      untouched.
- [ ] **Verify reboot behavior and clean install.** On a migrated host with the old hub
      unreachable and agent-comms uninstalled, reboot and verify preserved identity,
      membership, offline DM, and a native reply; verify a packed clean install with
      agent-comms absent.
- [ ] **Verify backups and secrets hygiene.** Confirm backups are owner-only, off-repo, and
      accessible for rollback; confirm no private keys, certificates, pairing secret, room
      tokens, or auth tokens were copied into `pi-deltachat`, docs, logs, or git; check
      `git status`/`git diff` before any commit.
- [ ] **Confirm preserved services.** Confirm `redeemer.service`, `trader-collect.service`,
      linger, tmux, SSH, Tailscale, Git repos, `~/agent-mesh-runbook`, tracker records, and
      historical transcripts/`hub.log` archive are not removed or altered by the
      decommission steps.
- [ ] **Check rolling live state is frozen.** Immediately before stopping anything, repeat
      the pending-queue, live-session and trust checks; if any workflow lacks a replacement,
      stop and resolve it rather than decommissioning blindly.

---

## 8. Evidence snapshot (2026-12-30 21:57 UTC, `ulivo`)

- Live `pi` processes and cwds: `/home/bot/pinet` (530547, ~4d), `/home/bot/job-search`
  (3030418, ~6d), `/home/bot/pi-flips` (3656358, ~23d), `/home/bot/giradisctand` (3656371,
  ~23d), `/tmp/wglive2.VGtU/project` (3656402, ~23d), `/home/bot/thinker` (4013780, ~23d),
  `/home/bot/pi-deltachat` (1696840, this session).
- Hub process: node v25.4.0 `/home/bot/agent-comms-hub/hub.mjs` (pid 3086703, since
  2026-12-07 17:10 CET); `agent-comms-hub.service` active and enabled; `Linger=yes`.
- Listening sockets: TCP `100.101.77.63:19880` (hub), TCP `127.0.0.1:19876` (coordinator,
  scratch-dir pi), TCP loopback dashboard ports 19877–19886 (12 loopback listeners in
  total), UDP `0.0.0.0:19877` bound by every Pi session; no 33981 listener.
- Crontab: single entry, `~/pinet/tracker-poll.sh` every 10 minutes.
- Systemd user units: `agent-comms-hub.service` (agent-comms), plus unrelated
  `redeemer.service` and `trader-collect.service`.
- `~/.agent-comms`: 20 JSON files (plus 5 lock files, `web-pairing-secret`); permissions
  0700 dir / 0600 files; `gateway-trust.json` has 2 devices / 1 principal / 3 machines.
- `~/.pi/agent/settings.json` packages include `git:github.com/ekg/agent-comms@fleet`
  (10.0.19) at user scope; Pi managed install version 1.12.0.
- `~/agent-mesh-runbook` git HEAD `82bd237` (2026-12-19); tracker last blocks: `avery.md`
  2026-12-09, `ekg.md` 2026-12-10; `~/pinet/.tracker` poll state last changed 2026-12-11
  03:10 (no new remote bytes since; expected silence).

---

## 9. Notes on redaction and scope

- No private keys, certificates, room tokens, issued grants, `web-pairing-secret`, or model
  provider auth tokens were copied into this document or repository. Identity/trust files
  are described by path, permissions, and counts only.
- Device/principal/machine ids in the old system are public keys per the runbook; they are
  intentionally abbreviated or omitted here.
- This document makes no claim that live state is current; it is a point-in-time inventory
  taken read-only, and the operator must confirm it before decommissioning.
