# `pi-dc-bridge` (boodeenet) — comparison notes

Searched GitHub on 2026-12-30 (GitHub Search API). Found:

- Repository: <https://github.com/boodeenet/pi-dc-bridge>
- Description: "DeltaChat to pi.dev bridge"
- Owner: `boodeenet`; language: **Elixir**; license: The Unlicense; default branch: `master`
- Created 2026-12-26, last pushed 2026-12-26 (repo is new; 0 stars at time of check; version `0.1.2` in its `package.json`)
- The repository is **two things at once**:
  1. an Elixir/OTP service (`lib/pi_dc_bridge/*`, `config/`, release scripts, Podman `Containerfile`) that owns `deltachat-rpc-server` and runs `pi --mode rpc` child processes, and
  2. a Pi package (`package.json` with `pi.extensions: ["./extensions/deltachat-bridge.ts"]`) for interactive pi sessions.

Sources inspected:

- README: <https://github.com/boodeenet/pi-dc-bridge/blob/master/README.md>
- Extension package manifest: <https://github.com/boodeenet/pi-dc-bridge/blob/master/package.json>
- Companion Pi extension source (3,599 lines, single file): <https://github.com/boodeenet/pi-dc-bridge/blob/master/extensions/deltachat-bridge.ts>
- Control API / extension behavior reference: <https://github.com/boodeenet/pi-dc-bridge/blob/master/docs/control-api.md>
- Configuration reference: <https://github.com/boodeenet/pi-dc-bridge/blob/master/docs/configuration.md>
- Behavior / chat handling: <https://github.com/boodeenet/pi-dc-bridge/blob/master/docs/behavior.md>
- Devlog: <https://github.com/boodeenet/pi-dc-bridge/blob/master/docs/devlog.md>
- Agent notes: <https://github.com/boodeenet/pi-dc-bridge/blob/master/AGENTS.md>
- Smoke test referenced by docs: `scripts/extension_smoke.mjs` (fake control API + fake pi)

---

## What `pi-dc-bridge` does

### 1. Elixir/OTP bridge service (the main product)

- Owns one `deltachat-rpc-server` process and links a Delta Chat account (`addr`/`password`, unencrypted backup, or chatmail `DCACCOUNT:`/`DCLOGIN:` QR). Linked account id is persisted in `data_dir/account.id`.
- Runs **one `pi --mode rpc` process per Delta Chat chat**. Each chat has its own working directory (`default_cwd` plus per-chat `chats` overrides), queue, steering mode (`steer`, `follow_up`, `queue`), and run state.
- Chat commands handled in the bridge process, per-chat allowlisted: `/cd`, `/pwd`, `/mode`, `/abort`, `/stop`, `/new`, `/model`, `/status`, `/help`.
- Attachments/images in both directions (size limits, sanitized names); one edited "progress message" per run; ack/error replies; allowlist of addresses or chat ids.
- Local HTTP control API (`send_control_port`, default `4567`, bearer token): `GET /health`, `POST /send`, `POST /sessions` (provision a group for an external pi session, returns `chat_id` + `join_qr`), `POST /inbox/register`, `POST /inbox/unregister`, `GET /inbox?chat_id=...&after=...` (cursor-based inbox with `epoch`/`seq`). External chat ids/addresses route to external pi sessions.
- Prometheus metrics endpoint, rotating file logging, systemd/FreeBSD rc.d install scripts, Podman image.
- Config precedence: CLI flags > env vars > JSON config file (`--config` / `PI_DC_CONFIG`) > defaults. Secrets are redacted; config kept mode `0600`.

### 2. Companion Pi extension (`extensions/deltachat-bridge.ts`)

The extension is **not** a Delta Chat client. It is a thin, TUI-only poller that talks to the local bridge's HTTP control API. Its manifest:

```json
{
  "name": "pi-dc-bridge",
  "version": "0.1.2",
  "keywords": ["pi-package"],
  "pi": { "extensions": ["./extensions/deltachat-bridge.ts"] },
  "peerDependencies": { "@earendil-works/pi-coding-agent": "*" }
}
```

No npm `dependencies`: the extension imports only `node:crypto`, `node:fs`, `node:os`, `node:path` and types from `@earendil-works/pi-coding-agent`.

Pi integration approach (from `docs/control-api.md` "External pi extension" and the source):

- **One command only**: `pi.registerCommand("deltachat", ...)` (`/deltachat status|show`, session/global on/off toggles, config editing). No `registerTool`, no `registerFlag`, no `registerShortcut`, no `renderMessageRenderer`, no `appendEntry`.
- **Five event hooks** registered in the factory: `session_start`, `session_shutdown`, `agent_start`, `message_end`, `agent_settled`. Handlers are written with loose `(event: any, ctx: any)` types. It does not read `pi.getFlag`.
- **Activation is TUI-only**: on `session_start` it captures `ctx.mode`; any non-empty mode other than `"tui"` (`rpc`, `json`, `print`) makes the session inert (no polling, no register/provision/send, no state writes, one stderr line). Explicitly: *"The extension activates in `tui` sessions and stays inert in `json`, `print` and `rpc` modes."*
- **Configuration**: environment variables first, then untracked `~/.pi/agent/deltachat-bridge.json` (override with `DELTACHAT_BRIDGE_CONFIG`). Includes `url`, `token`, `enabled`, `address`/`chat_id`, `group_name`, `lazy_group`, `poll_ms` (default 2000), `notify` (`high`/`low`/`none`), `long_run_ms` (60000). A long list of `PI_DC_BRIDGE_*` aliases is accepted. No CLI flags; the token is never logged.
- **Group-per-pi-session provisioning**: with no explicit `address`/`chat_id`, the extension reuses a stored group or calls `POST /sessions` with a resolved name (env/file override > pi session name > cwd basename > `"pi"`), surfaces the `join_qr` via notification, and persists `{chat_id, name}`. Default is lazy provisioning: it idles until the first notification that passes `notify` should be sent, then provisions; a session that never notifies has no group and cannot receive messages.
- **Inbound injection**: polls `GET /inbox?address=...` or `?chat_id=...&after=<cursor>` on a `setInterval`. Incoming text is injected with `pi.sendUserMessage(text, { deliverAs: "steer" })` — a real user message (not `pi.sendMessage` custom message). Idle starts a turn; busy steers.
- **Outbound capture**: `agent_start` records `runStartedAt`; `message_end` extracts the latest assistant text; `agent_settled` posts that text to `POST /send` (skipping empty text; at most one send per settle). `notify` level gates terminal-originated replies (`high` always, `low` only for runs ≥ `long_run_ms`, `none` never); runs that received a Delta Chat message are always answered. `runSuppressed` handles session/global disabled states.
- **Inbox registration**: after a successful poll it calls `POST /inbox/register` at most every 60 s and immediately on an `epoch` change; on `session_shutdown` it calls `POST /inbox/unregister` with a 5-second deadline. Registration expires server-side after 5 minutes if pi dies. Cursor `after` advances only after a successful injection (even if shutdown races it) so a restarted session doesn't re-inject; a failed `sendUserMessage` retries next tick.
- **State persistence**: local JSON state file `~/.pi/agent/deltachat-bridge-state.json` (schema v3; per-session key derived from `sessionManager.getSessionId()` with safe sanitization + hash suffix; stores per-target `epoch`/`after` cursors and group `chat_id`/`name`/`url`; prunes entries older than 7 days; atomic temp-file + rename writes; `<state>.lock` directory lock with owner nonce/pid and 5 s timeout; legacy sibling migration). This is file-based because the extension uses `pi` state only as session identity, not `pi.appendEntry`.
- **Async race hardening**: `pollGeneration` and `sessionGeneration` counters incremented on start/stop, re-checked after every `await` before injection, registration, provisioning, state writes, or config restart. `session_shutdown` marks the instance inert and unregisters. Restart-on-config-save waits bounded (5 s) for in-flight polls.
- **Diagnostics**: routed through `ctx.ui.notify` when a UI is available (to avoid corrupting TUI output with stderr), stderr fallback only without UI or post-shutdown; repeated identical outage warnings suppressed.
- **Testing**: `scripts/extension_smoke.mjs` runs an isolated smoke test against a fake control API and a fake pi, exercising epoch reset, cursor persistence across extension reload, etc. Live smoke via `scripts/smoke.exs` with real `deltachat-rpc-server` and `pi --mode rpc`.

---

## Comparison with `pi-deltachat`'s single persistent profile design

> Baseline for this comparison: the task assignment and the current `package.json` in `/home/bot/pi-deltachat` (uncommitted skeleton): description "Persistent named Pi agents over Delta Chat", `pi.extensions: ["./src/extension.ts"]`, runtime deps `@deltachat/jsonrpc-client@2.73.0` and `@deltachat/stdio-rpc-server@2.73.0`, peer deps for host packages, and the planned surface: `--dc-profile` flag, `/dc` command, a strict-schema custom tool, and `pi.sendMessage` handoff with a batch id recorded in `details`. There is no fuller written spec in the repo yet, so this compares against that stated design rather than a detailed document.

| Dimension | `pi-dc-bridge` | `pi-deltachat` (this repo's design) |
|---|---|---|
| Process topology | External Elixir/OTP daemon owns `deltachat-rpc-server`; one `pi --mode rpc` child per Delta Chat chat; plus an optional companion extension for TUI sessions | One Pi extension package; the extension itself obtains a Delta Chat client (`@deltachat/jsonrpc-client` over `@deltachat/stdio-rpc-server`, or a spawned DC RPC child) and manages a single persistent named profile per Pi process |
| Identity / selection | One bridge Delta Chat account; chats/addresses mapped to pi processes via config and the HTTP control API | Named profiles selected with `--dc-profile <name>`; one profile per extension instance/session |
| Transport into Pi | HTTP control API (`/inbox` polling, `/send`, `/inbox/register`) plus a bridge-spawned `pi --mode rpc` child per chat | Direct Delta Chat JSON-RPC in the extension; no HTTP daemon, no per-chat Pi processes |
| Injection into Pi | `pi.sendUserMessage(text, { deliverAs: "steer" })` for the companion extension; bridge-managed `prompt`/`steer`/`follow_up`/`clear_queue` JSONL commands for its spawned pi children | `pi.sendMessage({ customType, content, display, details: { batchId, ... } }, { deliverAs: "followUp", triggerTurn: true })` — a custom message whose `details.batchId` is persisted in the `custom_message` session entry to prove handoff |
| Outbound path | `POST /send` from the extension on `agent_settled`, using the latest assistant text captured on `message_end`; bridge child processes read JSONL events (`agent_settled`, message events, text deltas) | Custom tool with strict TypeBox schema + `execute(...)` for LLM-initiated sends; plus `/dc` command and programmatic handoff from the ledger |
| LLM-facing tool | None | Custom tool (`executionMode: "sequential"`, `additionalProperties: false`) so the model can send messages deterministically |
| Commands | `/deltachat` (status, toggles, config editing) | `/dc` (status, profile/session control, send, etc.) with `getArgumentCompletions` |
| CLI flags | None; config via env + `~/.pi/agent/deltachat-bridge.json` | `pi.registerFlag("dc-profile", { type: "string" })`; read via `pi.getFlag` in `session_start` |
| Mode support | TUI-only; inert in `rpc`, `json`, `print` | Must work in TUI and be testable in persistent RPC mode (`ctx.ui.notify` + `extension_ui_request`/`response` protocol) |
| State storage | `~/.pi/agent/deltachat-bridge-state.json` v3 with directory lock/atomic rename; bridge also keeps `data_dir/account.id`, `accounts/` SQLite | Expected to persist a ledger/queue in repo-local or profile-scoped files, with batch ids also traceable in session entries via `details` |
| Session handoff proof | None beyond `agent_settled` + `/send` response; no id placed in Pi session history | Explicit requirement: batch id is discoverable later in `ctx.sessionManager.getEntries()` / `message_start`/`message_end` (via `details`) or RPC `get_entries` |
| Multi-chat concurrency | Bridge runs many chats concurrently as separate Erlang processes/OS processes; per-chat work dirs | Single persistent profile; concurrency handled inside the extension with sequential tool execution and ledger |
| Language / footprint | Elixir/OTP service (ERTS release, Podman image, systemd/rc.d scripts) + 3.6k-line single TS extension | Pure TypeScript/NPM package; small dependency surface (`@deltachat/*` only) |
| Testing approach | `mix test` + Node extension smoke test against fake control API + live Elixir smoke with real DC/pi | Node `--test` unit tests + headless Pi RPC probe driving `/dc` and `get_entries` |
| Deployment | Long-running daemon (OTP release/container) plus pi extension install | `pi install /path/to/pi-deltachat` (or `pi -e`) in the user's Pi |

### What is genuinely different in the `pi-dc-bridge` approach

1. **External daemon vs in-extension client.** `pi-dc-bridge` separates Delta Chat connectivity into an Elixir service so multiple independent pi processes/chats share one Delta Chat account and one process supervisor. `pi-deltachat` inverts this: the Pi extension owns its Delta Chat connection for one persistent profile, which avoids the HTTP hop, the daemon deployment, and per-chat pi process spawning, at the cost of Delta Chat lifecycle living inside Pi's extension lifecycle (reload/shutdown handling becomes critical).
2. **`sendUserMessage` vs `sendMessage` handoff.** The bridge extension injects real user messages (steering a TUI conversation) and captures assistant replies from `message_end`/`agent_settled`. The single-profile design uses `pi.sendMessage` custom messages with a batch id in `details`, which keeps the handoff traceable in the session log (`custom_message` entries) and does not re-enter input hooks/commands for external content.
3. **No tool surface vs custom tool.** `pi-dc-bridge` gives the model no Delta Chat tool; the bridge or the extension decides what gets sent. `pi-deltachat` exposes a strict-schema custom tool so the model can send messages itself with validated arguments.
4. **TUI-only vs mode-portable.** The bridge extension deliberately disables itself outside `tui`. `pi-deltachat` is designed to be exercised in persistent RPC mode headlessly (commands via `/dc`, notifications via `ctx.ui.notify`, optional dialogs through `extension_ui_request`/`response`), so it must stay functional with `ctx.mode === "rpc"`.
5. **Config surface.** `pi-dc-bridge` uses env vars + a JSON file, with a long alias table and precedence rules. `pi-deltachat` uses `--dc-profile` (plus its own profile config), so flag parsing, default handling, and missing/ambiguous selection live in the extension rather than in env parsing.

### Patterns from `pi-dc-bridge` worth borrowing

- **Generation counters** on `session_start`/`session_shutdown` and re-check after every `await` before injecting messages, mutating state, or touching files (prevents a reloaded session's poll/child callback from corrupting the new session).
- **Idempotent teardown with a bounded deadline** in `session_shutdown` (5 s in the bridge) and no `pi.*` calls after shutdown; stop timers/in-flight work first, then release external resources.
- **Cursor advances only after successful handoff** (persisted), so restarts don't double-inject and failed injections retry.
- **Atomic file writes + lock with owner nonce/pid and stale detection** for its state file — useful if the ledger is a file rather than `pi.appendEntry`.
- **Redacting secrets**: never log the token; mask secrets in `/dc status` output.
- **Diagnostics through `ctx.ui.notify` when UI exists**, stderr only when no UI is available (keeps RPC/TUI protocol clean).
- **Isolated smoke test with a fake Delta Chat backend and real RPC-driven pi** (`scripts/extension_smoke.mjs` idea) to test epoch/cursor/reload behavior deterministically.
- **Explicit "inert/disabled" state** (global/session toggles) that suppresses polling/sends and settles without side effects.

### Things `pi-dc-bridge` does not solve for `pi-deltachat` (gaps to handle)

- No `pi.registerFlag` / `pi.getFlag` usage or guidance for profile selection; `pi-deltachat` must define missing/unknown/ambiguous `--dc-profile` behavior itself (e.g. `notify` an error, or `ctx.ui.select` when `ctx.hasUI`, deterministic default when omitted).
- No custom tool/schema design; `pi-deltachat` must ensure `additionalProperties: false`, consistent `details`, `executionMode: "sequential"`, and error signaling (`throw` or `isError: true`).
- No batch-id handoff in session entries (`details` in `custom_message`); the bridge only posts replies on settle. `pi-deltachat` must verify persistence via `getEntries()`/`message_*` events as documented in `docs/research/pi-api.md`.
- No RPC-mode operation for the companion extension (it is intentionally inert in `rpc`), whereas `pi-deltachat` needs a headless RPC test path.
- Single-profile scope: the bridge's multi-chat model maps each chat to a separate Pi session/process; it does not model multiple named profiles inside one extension.
