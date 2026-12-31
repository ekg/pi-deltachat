# Release gates (§11) and acceptance evidence

Status vocabulary:

- **LIVE PASS** — executed against real Delta Chat Core v2.73.0 and the real
  `nine.testrun.org` chatmail relay with real Pi 1.12.0 turns/tools. No inbound
  listener, no shared filesystem. In the single-host acceptance run the model is
  a deterministic local OpenAI-compatible mock and the "phone" is a stock Core
  profile under a separate directory; this is **not** a physical Android device
  or a second physical host.
- **SIMULATED PASS** — deterministic fake Core/Pi tests in `npm test`
  (`test/*.test.ts`), reproduced in CI without network or model calls.
- **UNTESTED / MANUAL** — not executed in this environment; listed explicitly.

Evidence files: `docs/live-acceptance-result.json` (timestamps, passes,
timings), `docs/probes/identity.md`, `docs/probes/messages.md`,
`docs/PACKAGING.md`, `docs/PERFORMANCE.md`, `docs/REVIEW.md`.

## §1 First demonstration

| Step | Result | Evidence |
| --- | --- | --- |
| Start theory on host A and lean on host B in separate workspaces; no inbound connections; same install; no shared FS/VPN/hub | **LIVE PASS (single-host topology)** — separate agent dirs, workspaces and processes on one host (no sockets/listeners). **UNTESTED** on two physical machines | `scripts/live-acceptance.mjs`/`live-acceptance-result.json`; `docs/PACKAGING.md` |
| Enroll Erik from the phone, introduce agents, create regular group `Plateau`, add both contacts | **LIVE PASS with stock Core phone stand-in** (SecureJoin QR display, `/dc pair <invite>`, 3-agent group). **UNTESTED / MANUAL** on a physical Android device; never claimed from mock | live result; identity probe ID-16..19 |
| Erik writes `@theory identify the weakest assumption… Ask @lean…`; theory requests with fresh `requestId`; lean inspects fixture, quotes request and replies; theory wakes on reply and concludes without another address; no human dispatch | **LIVE PASS** (real Pi tool loop: `dc_list`, `dc_read`, `read`, `dc_send`; native quote parent resolves on recipient; ledger request answered; exactly 3 agent messages) | live result checks; unit vertical-slice test |
| Stop lean, send DM, restart existing profile within retention, see one answer | **LIVE PASS** (graceful stop → offline DM → restart same profile/session dir → exactly 1 reply; identity unchanged) | live result |
| Repeat while killing the extension after Core downloaded the message; inspect uncertain handoff locally | **LIVE PASS** for SIGKILL after Core downloaded + ledger queued before dispatch (restart → exactly 1 answer; orphan Core exits on stdin EOF). **SIMULATED PASS** for ambiguous post-dispatch handoff → `uncertain`, exposed by `/dc pending`, never auto-replayed; **live ambiguous kill not isolated** | live result; runtime/ledger tests |
| From phone pause, read history, resume; stale backlog not burst | **LIVE PASS** (`/dc pause` direct reply, paused group message held, `/dc status` direct reply, `/dc resume`, stale item `stale_review`, fresh message works) | live result |
| Stop both agents; phone retains chats; no background Pi service | **LIVE PASS** (phone retains `Plateau` history; no Pi/Core process; profile locks released) | live result |
| Real model reasoning (not deterministic mock) | **UNTESTED** — plumbing was exercised with a scripted mock model to avoid paid calls; any compatible Pi model uses the same tools/messages | README/operator guide |

## §11 additional gates

| # | Gate | Result | Evidence / gaps |
| --- | --- | --- | --- |
| 1 | No profile flag = zero active messaging resources (only local `/dc attach` admin command; no Core/tools/instructions/state) and hot attach in an existing session; repeated reloads/restarts leave one listener/one child; competing process cannot take over | **SIMULATED PASS + LIVE PASS (restarts/one child/one owner) + PACKAGED HOT-ATTACH/TUI RELOAD PASS** | unit profile lock (second owner `owner_conflict`, SIGKILL crash release); live one Core child per profile, restart, orphan exit; packaging RPC hot attach and TUI `/dc attach` + `/reload` checks in `docs/PACKAGING.md` |
| 2 | Same name different key, unauthorized group member, forged alias in body, forwarded operator command from unknown, revoked peer, wrong-profile DB fail closed; valid trusted peer relay works | **SIMULATED PASS**; **LIVE PASS** for untrusted member hold, revoked member hold/re-trust, trusted peers/group eligibility. Forged alias/forwarded command/wrong-profile refs are table-driven unit cases | `test/policy.test.ts`, `test/refs.test.ts`, `test/runtime.test.ts`; live result membership/revocation checks; probe ID-06..12/13-15 |
| 3 | New all-trusted group created on phone works without config edit; third agent observing spends zero tokens; mention in quotation or later in sentence wakes nobody | **LIVE PASS** for phone-created all-trusted 3-agent group and zero observer model calls; **SIMULATED PASS** for quote/later-mention rules; physical Android **UNTESTED/MANUAL** | live result (`observer model calls=0`, group eligible); policy tests |
| 4 | Concurrent DM/group traffic never swaps destinations; busy agent finishes turn before new work; private local response never broadcast automatically | **SIMULATED PASS** (one outstanding batch, busy queue, destination assertions, 3-send group count) + **LIVE PASS** for no automatic broadcast/extra agent messages | runtime tests "one outstanding batch…", vertical slice; live result |
| 5 | Simultaneous sends, duplicates, edits, partial downloads, disconnected relay, reconnect, dropped event, stale history, disk full, crashes before/after each ledger/Pi/Core boundary; every observed assignment has a visible disposition | **SIMULATED PASS** for duplicate/conflict/dedup, edits, deletes, baseline stale history, simulated disk full, ledger crash/requeue/uncertain, lock crash; **LIVE PASS** for offline delivery, restart/crash recovery, partial downloads/disconnected relay/reconnect/msgfailed (message probe), event loss via periodic scan + overflow reconcile code; **UNTESTED** exhaustive kill at every single boundary | `test/ledger.test.ts`, `test/runtime.test.ts`, `test/files.test.ts`; `docs/probes/messages.md` (25 PASS/0 FAIL/1 UNTESTED); live result |
| 6 | Two deliberately chatty agents stop within bounds after reload; pause/status work while held; release does not burst stale turns | **SIMULATED PASS** (per-chat 6 / profile 20 / outbound 30 / consecutive 8 counters persisted in SQLite; hold warning once; pause/resume stale review; status while held) + **LIVE PASS** pause/status/resume/stale backlog; **TUI reload** see PACKAGING | runtime tests; ledger persistence tests; live result; `docs/PACKAGING.md` |
| 7 | Small file round-trip; reject oversized, link escapes, ambiguous chat names, cross-chat replies, conflicting request IDs; logs contain no credentials/invite links/raw bodies | **SIMULATED PASS** for all rejection cases and owner-only copy; **LIVE PASS** small `dc-exchange/note.txt` round-trip through Core to phone (20 bytes, Done); **manual grep/audit** for logs and docs | files/runtime tests; live result; message probe file test; `docs/REVIEW.md` |
| 8 | Start on two hosts with old hub unreachable and agent-comms uninstalled; reboot one host; preserved identity, membership, offline DM, native reply; no old tracker dependency | **SIMULATED/LIVE PARTIAL** — extension has no agent-comms imports or dependency; offline DM/native reply/reconnect tested live on one host. **UNTESTED / MANUAL** on two physical hosts, with agent-comms actually uninstalled, and across a host reboot | grep/dependency audit; live result; `docs/CUTOVER.md` rollback/migration procedure |
| 9 | Deliver source, lockfile, tests, compatibility evidence, measured results, operator guide, recovery instructions, cutover inventory; distinguish simulated/live/manual | **PASS (delivered)** — see repository files; physical gates remain open and are marked above | `src/`, `package-lock.json`, `test/`, `probes/`, `docs/`, `scripts/` |

## Honest summary

- **Live, reproduced on this host:** `scripts/live-acceptance.mjs` — 54 PASS /
  0 FAIL / 2 NOTE checks (latest run `2026-12-31T09:49Z`, 71.4 s): real
  relay/Core/Delta Chat messages, real Pi RPC sessions and tool execution, two
  working agent profiles plus an observing third agent and a stock-Core phone
  stand-in, deterministic mock model, disposable profiles. See
  `docs/live-acceptance-result.json` for exact checks and timings.
- **Live Core/Pi probes:** `probes/message-probe.mjs` (25 PASS / 0 FAIL / 1
  UNTESTED) and `probes/identity-probe.mjs` (offline 15 PASS / 0 FAIL / 1 SKIP;
  live 22 PASS / 0 FAIL through ID-22, optional third-account phase not
  asserted).
- **Deterministic CI:** `npm test` — 64 tests, 64 pass, 0 fail (policy,
  ledger, files, refs, profile locks, runtime with fake Core/Pi; no relay, no
  model calls).
- **Not yet witnessed by a human and therefore not claimed passed:** physical
  Android Delta Chat phone walkthrough, two physical hosts with no shared
  filesystem/VPN, host reboot with agent-comms/hub absent, real (paid) model
  reasoning, exhaustive crash injection at every single side-effect boundary.
