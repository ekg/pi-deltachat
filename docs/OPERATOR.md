# Operator guide

`pi-deltachat` gives one named Pi agent one persistent Delta Chat profile, one
workspace, one active Pi session and one local Core child over private stdio.
People use stock Delta Chat (Android or desktop). There is no hub, daemon,
HTTP listener, peer socket or agent-comms dependency.

## Install and pin

```bash
git clone https://github.com/ekg/pi-deltachat.git
cd pi-deltachat
npm ci                      # pinned lockfile; installs @deltachat/* + linux-x64 Core prebuild
npm run typecheck
npm test                    # deterministic fakes; no relay, no model calls
pi install /path/to/pi-deltachat
```

Local package installs are not npm-installed by Pi; run `npm ci` first.
Genuine version pins and Core compatibility are in
[`COMPATIBILITY.md`](COMPATIBILITY.md). An explicitly configured compatible
Core binary can be supplied with `PI_DC_CORE_BINARY=/path/to/deltachat-rpc-server`
(the version must still be `v2.73.0` unless `PI_DC_ALLOW_OTHER_CORE_VERSION=1`).

With **no** `--dc-profile` and no saved session attachment, the extension is
inert: no Core child, no credentials, no state files, no model tools and no
prompt instructions. Only the local `/dc` admin command (for `/dc attach
<profile>`, `/dc status`, help) is registered so an existing session can
hot-attach without restarting. Fresh sessions never auto-enroll from the
workspace path.

## Select a profile and initialize it

Profile names match `^[a-z][a-z0-9_-]{0,47}$`. Repeated/ambiguous
`--dc-profile` flags are rejected. Run each agent in its intended workspace:

```bash
cd ~/work/theory
pi --dc-profile theory
cd ~/work/lean
pi --dc-profile lean
```

### Hot attach in an existing Pi session

You do **not** have to start a new Pi session just to get an identity. In any
running Pi session, keep the conversation and run locally:

```text
/dc attach theory
/dc status
```

- If the profile is already initialized, `/dc attach` starts its Core child and
  makes the four `dc_*` tools and Delta Chat guidance available immediately in
  the same session (`registerTool` and `registerFlag` are not needed at
  startup). `/dc init`, `/dc pair`, `/dc trust`, etc. then work as usual.
- If the profile is new/uninitialized, `/dc attach theory` attaches it without
  spawning Core; run `/dc init` next.
- The attachment is stored per Pi session under
  `<Pi agent dir>/deltachat/sessions/<sha256(session-ref)>.json` (owner-only,
  `0600`). `/reload` tears down the old instance and the new `session_start`
  reattaches the same profile from that record, preserving the session. A
  fresh session has no record and stays inert.
- Explicit `--dc-profile <name>` overrides a saved session attachment and
  updates the record; `/dc attach <other>` stops/rebinds the current profile
  (same session, tools follow the new runtime). One process still owns one
  active profile at a time.
- No profile is ever selected from cwd, hostname or model text; `/dc attach`
  is a local operator command only and is rejected in non-local/model paths.
- In interactive TUI, `/dc` has argument completions, so the first Enter after
  typing `/dc attach ...` may be consumed by the completion menu (press Escape
  then Enter, or Enter twice).

In the Pi TUI (or persistent RPC client), create the profile once:

```text
/dc init
```

`/dc init` provisions a disposable chatmail account on `nine.testrun.org` by
default (POST `/new`, IMAP 993 SSL, SMTP 587 STARTTLS; override the account
endpoint with `PI_DC_RELAY_URL`, SMTP port with `PI_DC_SMTP_PORT`). You can also
pass a relay URL or QR:

```text
/dc init https://nine.testrun.org/new
/dc init DCACCOUNT:https://nine.testrun.org/new
/dc init DCLOGIN:...
/dc init custom     # prompts locally for private address/password; not stored by the extension
```

`/dc init` displays address, key fingerprint, relay, Core version and
workspace. Repeating `/dc init` never replaces keys. State is under
`<Pi agent dir>/deltachat/<name>/` with `0700` directories and `0600` files;
symlinks are rejected. The extension takes an exclusive OS-backed lock
(Linux abstract Unix socket) before starting Core, and binds the canonical
workspace realpath. A second live owner, a symlinked state path, a changed key,
a workspace mismatch, a missing ledger or a changed account fails closed.
`/dc init` can rebind the workspace or establish a fresh ledger baseline after
explicit local confirmation; it never regenerates keys.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `PI_CODING_AGENT_DIR` | Pi agent directory (state root is `<dir>/deltachat/<profile>/`); normally set by Pi's `--agent-dir` |
| `PI_DC_CORE_BINARY` | Explicit compatible `deltachat-rpc-server` path |
| `PI_DC_ALLOW_OTHER_CORE_VERSION=1` | Permit an explicitly configured Core version other than `v2.73.0` |
| `PI_DC_RELAY_URL` | Default chatmail account URL for `/dc init` (default `https://nine.testrun.org/new`) |
| `PI_DC_SMTP_PORT` | SMTP port during chatmail provisioning (default `587`; `465` selects SSL) |
| `PI_DC_RECONCILE_MS` | Periodic full reconciliation interval (default `15000`) |
| `PI_DC_MAX_ATTACHMENT_BYTES` | Application attachment cap in bytes (default `10485760` = 10 MiB); also used for Core `download_limit` and outgoing file validation |
| `PI_DC_DEBOUNCE_MS` | Per-chat wake debounce override for testing (default `2000`; never set low in production) |
| `PI_DC_CORE_LOG` | Core stderr log level passed as `RUST_LOG` (default `error`; Core stderr is buffered in memory, not logged) |

## Pair and trust (local decisions)

Pairing establishes a contact. **Granting authority is a separate local
decision.** Never bootstrap trust from the first incoming message. Verify the
fingerprint independently against the other device's encryption information.

1. On the agent host, show a private SecureJoin contact QR and link:

   ```text
   /dc pair
   ```

   The link/QR is shown only in local command output; it is not logged, stored,
   sent to the model or written to the ledger.

2. On the other device/agent, scan or paste the invite. From another agent's
   local command:

   ```text
   /dc pair <invite>
   ```

   The extension calls `checkQr` and accepts only `askVerifyContact`, confirms
   the type locally, then runs `secureJoin` in Core and verifies the resulting
   contact key fingerprint against the QR fingerprint. Group invites are
   refused here; manage ordinary groups from Delta Chat.

3. Inspect the authenticated identity and grant a role (local confirmation
   required; aliases are case-insensitive and unique, including the profile's
   own name):

   ```text
   /dc trust <contact-ref> operator <alias>
   /dc trust <contact-ref> peer <alias>
   ```

   The confirmation shows the full fingerprint, address, display name and
   Core's localized encryption-info text (for inspection only; it is never
   parsed for authorization). Identity changes are shown with old/new
   fingerprints and are never auto-approved. A peer can influence everything
   Pi can do in the workspace — treat as machine-level trust and use separate
   OS identities/workspaces for different trust domains. Do not put outside
   collaborators into an autonomous fleet group in v1.

4. Revoke immediately:

   ```text
   /dc revoke <contact-ref>
   ```

   Queued dispatches from that contact are invalidated, pending batches are
   rechecked, and affected groups go on hold. Previously exposed messages
   cannot be recalled.

A group is eligible automatically only when every current non-self member is a
currently approved key-bound identity with no unresolved identity change. Any
unknown/untrusted member, revoked member or identity change places the group on
hold and shows the reason in `/dc status`. Adding someone on the phone does not
grant machine access. Old held/untrusted history is never promoted
automatically when trust changes.

## Local `/dc` commands

Local commands originate from actual local user input (TUI or the controlling
RPC client). Incoming chat text is never evaluated as a Pi slash command.

| Command | Behavior |
| --- | --- |
| `/dc attach <profile>` | Hot-attach or switch this Pi session to a named profile without restarting; persists the attachment per session so `/reload` reattaches. With no profile attached, `/dc status` explains this command |
| `/dc init [relay-url\|DCACCOUNT:...\|DCLOGIN:...\|custom]` | Provision once, show identity; idempotent; local confirmation to rebind workspace or create fresh baseline |
| `/dc pair [invite]` | Display private SecureJoin contact QR+link, or confirm and scan a privately supplied contact invite |
| `/dc trust <contact-ref> operator\|peer <alias>` | Show verified identity, require local confirmation, refuse alias collisions |
| `/dc revoke <contact-ref>` | Revoke, invalidate queued dispatches, recheck groups |
| `/dc chats` | Inspect chats with opaque refs, type, name, mode, eligibility, pending count, hold, participant refs |
| `/dc mode <chat-ref> observe\|addressed\|participate` | Persist per-chat mode (`addressed` default) |
| `/dc pause` | Stop future automatic wakes; queued items preserved as held; **does not kill** a running turn |
| `/dc resume` | Release pause and loop holds; backlog becomes `stale_review` for local review; no stale burst |
| `/dc status` | Identity, connection, queue, holds, errors, unresolved sends, open/expired requests, unanswered batches |
| `/dc pending` | List pending/held/uncertain incoming rows, batches, outgoing ops and group proposals with profile-local ids |
| `/dc resolve <id> retry\|dismiss` | Show evidence + duplicate-effect warning, require local confirmation, then retry/dismiss |

**Local abort is separate from pause.** Use Pi's Esc / Ctrl+C (or RPC `abort`)
to abort a running turn. `/dc pause` only stops future automatic wakes.

Authenticated **operator DMs** additionally support only these exact texts
through a separate parser: `/dc pause`, `/dc resume`, `/dc status`. Replies are
direct, bounded, non-sensitive summaries (no bodies, addresses, fingerprints or
invite links), work while paused/held, are deduplicated by Core message id and
ignore stale/out-of-order controls using sender timestamp + local id ordering.
No other chat text is treated as a command.

## Model tools

All refs are opaque, profile-local strings returned by the tools. Never guess a
destination from a display name. Strict schemas (`additionalProperties: false`)
return compact JSON and stable typed errors (`{error:{code,message,details?}}`).

| Tool | Inputs | Result |
| --- | --- | --- |
| `dc_list` | `kind: "chats"\|"contacts"`, optional `query`, `cursor`, `limit` | Approved contacts or eligible chats: refs, aliases, role/type, mode, pending count, participant refs; paginated (default 20, max 100) |
| `dc_read` | `chat`, optional `before`, `limit`, `attachment` | Chronological page (default 20, max 100, rendered page capped at 16 KiB with `truncated` + `nextCursor` continuation), message ref, actual sender, time, reply parent, text, file descriptors; explicit attachment ref returns a safe owner-only local path. Reads never trigger work |
| `dc_send` | `chat`, `text` and/or `file`, optional `replyTo`, `requestId` | Local operation ref (`op_...`), Core message ref when accepted, truthful state and Core state; native quote for `replyTo`; rejects cross-chat quotes; text limited to 8 KiB |
| `dc_group` | `action: "create"\|"add"`, `name`/`chat`, approved `contacts` | Operator-authenticated context only; prepares a proposal and requires local operator approval; returns actual member results and activation state. Groups give all members equal rights and messages reach new members |

### Delivery and recovery semantics

- **Incoming:** each Core message id is inserted once per ledger generation
  before Core `markseenMsgs`. Dispositions: `ignored`, `history_only`, `held`,
  `queued`, `dispatching`, `injected`, `uncertain`, `dismissed`. Initial
  enrollment baselines existing history (`history_only/baseline`) before Core
  I/O starts. Self, info/system, duplicates and edits are never wake sources;
  material edits to pending work are held for review; deleted pending items are
  rejected. Items older than 24h are held as `aged`.
- **Dispatch:** debounce 2s per chat; fair least-recently-dispatched coalescing
  across chats; one outstanding injected batch per profile. A unique batch id is
  committed as `dispatching` before calling `pi.sendMessage` with
  `deliverAs:"followUp", triggerTurn:true`. Handoff is marked `injected` only
  after observing the batch id in `message_start/end` or the session transcript
  (current branch, with previous session-file fallback on restart).
  `agent_settled` records turn completion separately. Addressed batches with no
  reply in the originating chat are flagged `unanswered` locally.
- **Uncertain handoff:** if a committed `dispatching` batch has no positive
  session evidence after restart or `agent_settled`, it becomes `uncertain` and
  is exposed in `/dc status` and `/dc pending`. It is **never replayed
  automatically**; `/dc resolve b:<id> retry|dismiss` requires local
  confirmation and warns about duplicate side effects.
- **Outgoing:** intent is persisted before calling Core. Pi tool-call id plus
  profile-scoped `requestId` deduplicate retries: same key+input returns prior
  state; changed input is a conflict. Core acceptance returns its local id and
  Core retries transport. Ambiguous acceptance becomes `uncertain`; no second
  copy is sent automatically. Local acceptance, transport failure
  (`MsgFailed`), transport delivery (`MsgDelivered`), remote answer (native
  reply closing an open request), and completion are distinct; read receipts
  prove none of the last two. `/dc resolve op:<id> retry` requires local
  confirmation; if the process no longer holds the input, it authorizes one
  retry by re-issuing `dc_send` with the same `requestId` and identical input.
- **Requests:** `dc_send` with `requestId` opens a request for 24h. A native
  reply from an approved sender in an eligible chat closes it on the first
  qualifying answer; a leading address takes precedence over reply routing.
  Expired requests are surfaced in `/dc status`; ordinary chat remains
  readable.
- **Loop limits (persisted):** 6 peer-triggered turns per chat / 20 profile per
  rolling 10 minutes, 30 outbound tool sends per 10 minutes, and a hold after 8
  consecutive peer wakes in one chat without operator participation regardless
  of spacing. Excess creates a hold, leaves backlog visible and warns locally
  at most once per hold. `/dc resume` clears loop holds and leaves stale items
  for review; operator control DMs remain available; manual local turns still
  work. No automatic replies to holds/errors.
- **Ledger retention:** deduplication/processing records are retained while
  source messages remain replayable; v1 does not automatically compact
  terminal records (safe manual boundary: retire the profile or establish a
  fresh baseline with local confirmation). Budget-event rows older than the
  rolling window are pruned; message bodies are never stored in the ledger.
- **Ledger failure (e.g. disk full):** dispatch stops with an actionable local
  error; `/dc status` exposes it; Pi remains usable locally. Core child failures
  are retried with bounded backoff (1/2/4/8/16s, up to 5 attempts) by the single
  owner; exhaustion leaves Pi usable locally.

## Conversation modes and addressing

- `observe` — no automatic wakes; history available via `dc_read`.
- `addressed` (default) — approved DMs; leading group mentions (`@alias` run at
  the very start followed by whitespace/comma/end, case-insensitive); native
  replies to this agent's open request when there is no leading address.
- `participate` — also batches ordinary approved group discussion into one wake
  and permits silence.

Later mentions, quoted text and body substrings do not address anyone. The
injected custom message is attributed external content (metadata + body
separate), never local typed input; model guidance says to reply with `dc_send`
quoting the request, use a leading address only when asking another agent to
act, and end without an address when done. The model's local final response is
private and is never forwarded automatically.

## File exchange

- Outbound files must be regular files beneath `<workspace>/dc-exchange/`
  (default). Absolute paths, traversal, symlinks, special files and files over
  the 10 MiB cap are rejected. The file is copied through an already-open
  descriptor into an owner-only temp file before Core reads it to close path
  replacement races.
- Incoming attachments are copied only on an explicit `dc_read` attachment
  request, with sanitized generated names and `0600` permissions under the
  profile's `incoming/` directory. Attachments are never auto-opened, executed
  or injected into model context.
- Core `download_limit` is kept at 10 MiB so large post-message attachments do
  not download automatically; oversized/unavailable attachments are surfaced.

## Migration, backup, recovery

- **Backup/move a profile:** stop the original owner first (`session_shutdown`
  unsubscribes, stops dispatch, closes RPC, reaps Core, releases lock). Use
  Core's supported secure transfer (stock Delta Chat backup or
  `provideBackup`/`getBackup` QR); never copy a live profile directory between
  machines and never share live Core directories. After transfer, verify the
  key fingerprint matches the local binding, review workspace/rebind and all
  trust refs, and only then enable dispatch. The ledger is separate from Core's
  database; on database loss/replacement/restore the extension stops automated
  processing and `/dc init` requires local confirmation to establish a fresh
  baseline. Do not regenerate keys on an unreadable profile.
- **Uncertain operations:** run `/dc pending`; inspect chat/sender/state/age and
  operation digest; use `/dc resolve <id> retry|dismiss` after reading the
  duplicate-effect warning. For incoming items held for membership, edits or
  aging, `retry` rechecks trust, pause and edits before injection; `dismiss`
  marks them dismissed.
- **Crash/restart:** queued work survives reload/restart; an in-flight handoff
  is reconciled from session evidence; ambiguous handoffs are exposed, never
  replayed. A crashed owner releases the abstract-socket lock automatically;
  the next owner reaps a matching orphan Core process (verified: Core also
  exits on stdin EOF after parent SIGKILL).
- **Hot attach / `/reload`:** `/dc attach <profile>` is an in-process local
  attachment; `/reload` runs `session_shutdown` on the old instance (stops
  Core, releases lock) then the fresh instance reattaches from the per-session
  record if one exists, leaving one Core child. Use `--dc-profile` when
  launching a brand-new session with no saved attachment.
- **Stopping agents:** quit Pi or send shutdown; no background Pi/Core service
  remains. Phones retain their Delta Chat chats and history. Do not kill a
  running turn with `/dc pause`; pause only stops future wakes.

## Privacy notes

- No secrets in Git, CLI args, model context or logs. Core credentials live in
  Core's database; the extension stores `profile.json`, ledger processing facts
  (no message bodies), refs/digests, holds and budget counters.
- `/dc pair` output contains a private invite link/QR: display locally only.
  Do not paste it into logs, issues or model prompts.
- Model providers receive injected plaintext from chats. Keep private DMs and
  unrelated projects in separate profiles when hard context isolation matters.
- Logs/status expose bounded counts, refs, aliases, fingerprints and error
  summaries; raw message bodies and invite links are not logged by default.
