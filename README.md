# pi-deltachat

One Pi extension that replaces `agent-comms` for persistent named agents over real Delta Chat profiles.

A named agent owns one Delta Chat profile, one workspace, one active Pi session and one local Core child over private stdio. People use stock Delta Chat on Android or desktop; no special app, message envelope, agent-only chat format or model-specific prompt syntax is required.

The extension itself provides:

- `--dc-profile <name>` (no flag = inert: no Core, credentials, tools or prompt instructions; only the local `/dc attach <profile>` admin command is available)
- `/dc init|pair|trust|revoke|chats|mode|pause|resume|status|pending|resolve`
- four strict-schema model tools: `dc_list`, `dc_read`, `dc_send`, `dc_group`
- durable SQLite delivery ledger with dedupe, holds, requests, loop budgets and crash recovery
- local OS-backed profile ownership, owner-only state, safe workspace file exchange
- no hub, daemon, HTTP listener, peer sockets, presence heartbeat, custom cryptography or agent-comms dependency

## Quick start

```bash
npm ci
npm run typecheck
npm test
pi install /path/to/pi-deltachat

cd /path/to/theory-workspace
pi --dc-profile theory
# in Pi:
/dc init
/dc pair
```

Already in an existing Pi session? Keep the conversation and hot-attach:

```text
/dc attach theory     # attach existing/new profile to this session now
/dc init              # only if it is not initialized yet
/dc pair
```

The attachment is persisted per Pi session, so `/reload` reattaches the same
profile without restarting the session. A fresh session with no flag and no
saved attachment stays inert; nothing auto-enrolls from the workspace path.

Then on the other device/agent scan the private invite (or run `/dc pair <invite>` from another agent), verify the fingerprint out of band, and grant authority locally:

```text
/dc trust <contact-ref> operator erik     # the person
/dc trust <contact-ref> peer lean         # another agent
```

Create a regular group on the phone, add both contacts, and write:

```text
@theory identify the weakest assumption in the latest proof. Ask @lean to check it and report back.
```

Theory wakes on the leading address, can call `dc_send` with a leading `@lean` and a fresh `requestId`; Lean wakes on the leading mention, quotes the request with a native reply; Theory wakes on the native reply to its open request and posts its conclusion without another address. No human dispatch is needed between steps.

## Documentation

| Document | Contents |
| --- | --- |
| [`docs/OPERATOR.md`](docs/OPERATOR.md) | Install, commands, tools, trust model, pause/abort, file exchange, migration, recovery, privacy |
| [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md) | Pinned versions, immutable source links, exact RPC methods/fields, probe results, Core RPC gaps |
| [`docs/GATES.md`](docs/GATES.md) | §11 release gate matrix with PASS/FAIL/UNTESTED and simulated vs live vs manual evidence |
| [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) | Measured idle RSS, child count, CPU, startup and restart scan times for 1 and 10 profiles |
| [`docs/PACKAGING.md`](docs/PACKAGING.md) | Packed-artifact clean install, persistent RPC and TUI checks |
| [`docs/REVIEW.md`](docs/REVIEW.md) | Independent static review findings and resolution status |
| [`docs/CUTOVER.md`](docs/CUTOVER.md) | Fleet inventory, F9–F13 findings, replacement map, rollout/rollback plan and blockers |
| [`docs/live-acceptance-result.json`](docs/live-acceptance-result.json) | Machine-readable live acceptance result with timings |
| [`docs/probes/`](docs/probes/) | Identity and message boundary probes; [`docs/research/`](docs/research/) Pi/Core source notes |

## Tests

```bash
npm run typecheck          # tsc --noEmit
npm test                   # deterministic fakes only: policy, ledger, files, locks, runtime, Pi via fakes
node probes/identity-probe.mjs   # live disposable Core profiles (relay); no extension state
node probes/message-probe.mjs    # live inbound/outbound/scan/partial-download probe (25 checks)
npm run test:live          # full single-host live acceptance: real relay/Core/Pi tool loop,
                           # deterministic local mock model, phone stand-in; creates disposable accounts
npm run perf               # measurement script for 1 and 10 profiles (see docs/PERFORMANCE.md)
```

The default `npm test` makes no relay connections and no model calls. The live
scripts use disposable chatmail profiles on an authorized test relay and a
deterministic local OpenAI-compatible mock model (no paid model calls). A
physical Android phone walkthrough, two physical hosts, and host reboot remain
manual gates; see `docs/GATES.md` — never treat a mock/stand-in result as a
phone test.

## State and safety

- State: `<Pi agent dir>/deltachat/<profile>/` (`profile.json`, `ledger.sqlite`,
  `core/`, `incoming/`, `core.pid`) plus per-session attachment records in
  `<Pi agent dir>/deltachat/sessions/`; owner-only (`0700` dirs, `0600` files),
  symlinks rejected.
- One OS-backed abstract-socket lock per profile; a second live owner exits the
  messaging path with a clear error; crash releases the lock.
- Core is spawned under `umask 077` and owns keys, transport, contacts, messages,
  attachments, group state and SMTP retries. The ledger keeps references,
  processing facts and digests — not a second archive of message bodies.
- Peer and operator trust is local and key-bound (OpenPGP fingerprint from the
  vCard key, cross-checked against SecureJoin QR fingerprints). Display names,
  addresses and local numeric ids are never used as identity.
- A peer granted autonomous turns can influence everything Pi can do in the
  workspace; use separate OS identities/workspaces for different trust domains.

## License

MIT
