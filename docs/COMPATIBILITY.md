# Compatibility notes and pinned versions

Tested environment: Linux x64 (16 CPUs, Node v25.4.0, npm 11.13.0), Pi 1.12.0
(`@earendil-works/pi-coding-agent`), Core `v2.73.0`, chatmail relay
`nine.testrun.org`. No runtime downloads happen on session start; the Core
prebuild and npm dependencies are installed with the package.

## Pinned versions

| Component | Pinned version | Source / evidence |
| --- | --- | --- |
| Pi coding agent | `1.12.0` | npm `@earendil-works/pi-coding-agent@1.12.0`; tag [`v1.12.0`](https://github.com/earendil-works/pi/tree/v1.12.0) (commit `145f6b3a1f9239e82e587ad60a17290227ae1b55`) |
| Node.js | `25.4.0` | measured; `node:sqlite` and native TypeScript stripping used. `engines.node >= 24` |
| `@deltachat/jsonrpc-client` | `2.73.0` | npm package; source tag [`chatmail/core v2.73.0`](https://github.com/chatmail/core/tree/v2.73.0) (commit `4ecb17b65c18ab5780cb341d1097fac70cca216d`) |
| `@deltachat/stdio-rpc-server` | `2.73.0` | npm package + platform optional dependency `@deltachat/stdio-rpc-server-linux-x64@2.73.0` (26 MB prebuild, no download at runtime) |
| Delta Chat Core | `v2.73.0` | `rpc.getSystemInfo().deltachat_core_version === "v2.73.0"`; adapter refuses a different version unless `PI_DC_ALLOW_OTHER_CORE_VERSION=1` and an explicitly configured binary |
| `qrcode-terminal` | `0.12.0` | terminal QR rendering for `/dc pair`; no network use |
| TypeScript (dev) | `5.9.3` | `npm run typecheck` only; Pi transpiles extension TS with jiti |
| `@types/node` (dev) | `25.0.3` | dev only |
| Host-provided peers | `@earendil-works/pi-coding-agent@*`, `@earendil-works/pi-ai@*`, `typebox@*` | declared in `peerDependencies` only per Pi package rules; typebox `1.4.13` supplied by Pi |
| Node built-in SQLite | SQLite `3.54.1` (Core) / Node `node:sqlite` | application ledger uses built-in `node:sqlite`; Core uses its bundled SQLite |

`package-lock.json` locks the full dependency tree. The packed artifact test and
clean-install procedure are recorded in [`PACKAGING.md`](PACKAGING.md).

## Boundary probe evidence

The executable probes live in `probes/` and are independent of the extension:

| Boundary | Probe | Evidence document | Result |
| --- | --- | --- | --- |
| Identity | `probes/identity-probe.mjs` | [`docs/probes/identity.md`](probes/identity.md) | Offline **15 PASS / 0 FAIL / 1 SKIP**; live **22 PASS / 0 FAIL** through ID-22 (optional third-account phase not asserted); key derivation verified live in acceptance: vCard `KEY` public key → RFC 4880 fingerprint equals QR fingerprint |
| Inbound/outbound/scan | `probes/message-probe.mjs` | [`docs/probes/messages.md`](probes/messages.md) | Live run: **25 PASS / 0 FAIL / 1 UNTESTED** (17159 ms); offline fallback 5 PASS / 15 UNTESTED as marked |
| Pi extension API | isolated `/tmp` probe + `scripts/pack-tui-check.mjs` | [`docs/research/pi-api.md`](research/pi-api.md) | Verified flag parsing, dynamic command/tools after startup, hot `/dc attach` + `/reload` reattach, `sendMessage` custom-message persistence with `details`, RPC/TUI lifecycle, reload behavior |
| Core source | tag `v2.73.0` tarball + local generated types | [`docs/research/core-source.md`](research/core-source.md) | Method signatures, source links, gaps |
| Live extension acceptance | `scripts/live-acceptance.mjs` | [`docs/live-acceptance-result.json`](live-acceptance-result.json) | Real relay, real Core, real Pi tool loop with deterministic mock model; see result file |

### Identity boundary — exact methods and fields

| Claim | RPC method(s) | Fields actually returned / observed | Notes |
| --- | --- | --- | --- |
| SecureJoin two profiles | `getChatSecurejoinQrCode(accountId, null)`, `checkQr`, `secureJoin`, `getChatContacts`, `makeVcard` | QR text `https://i.delta.chat/#<40-hex>&v=3&i=…&s=…&a=…&n=…`; `checkQr` for `askVerifyContact` returns `kind`, `contact_id`, `fingerprint` (human-readable grouped hex with spaces/newlines), `invitenumber`, `authcode`, `is_v3` | `checkQr` fingerprint is normalized by stripping whitespace; live joins verified fingerprint equality |
| Bind received message to stable key | `getContact(accountId, id)` | `id`, `address`, `authName`, `displayName`, `name`, `isBlocked`, `isBot`, no key/fingerprint | Ordinary contact object **lacks fingerprint**; never authorize from it alone |
| Extract key-bound identifier | `makeVcard(accountId, [contactId])` | `KEY:data:application/pgp-keys;base64\\,<OpenPGP cert>` | Decode base64, parse first OpenPGP public-key packet tag 6; v4 fingerprint = SHA-1(`0x99 || len16 || body`); v5 = SHA-256(`0x9A || len32 || body`). Standard key identifier, not custom crypto. Verified equal to QR fingerprint for self and live peers |
| Human-readable encryption info | `getContactEncryptionInfo` / `getChatEncryptionInfo` | Localized multi-line text (self+contact fingerprints, relay list) | Used for operator inspection only; **never parsed** for authorization (locale/stock-string dependent; rejects special contacts) |
| Forwarded quote / command | `getMessage` | `fromId` is immediate sender contact id; `quote.kind="WithMessage"` or `JustText`, `isForwarded`; `process message.parentId` from `In-Reply-To` only | Policy ignores quoted text for addressing and only accepts operator control commands from the authenticated immediate operator in a DM |
| Local vs portable identifiers | all | `accountId`, `contactId`, `chatId`, `messageId` are SQLite row ids local to one profile database; OpenPGP fingerprint is portable key identity | Extension refs: contact ref = `ct_` + truncated SHA-256 of fingerprint; chat/message/attachment refs are HMAC-authenticated with a random per-profile salt in the ledger, so refs from another profile never resolve |

**RPC gap:** Core v2.73.0 exposes no structured fingerprint on `Contact`; the
smallest supported path is `makeVcard` + standard fingerprint computation,
cross-checked against SecureJoin QR fingerprints. The extension computes the
fingerprint in `src/core/adapter.ts`, caches only the hash/ref and metadata in
the ledger, and compares on every dispatch/eligibility recheck. No Core binding
change was required; the ordinary contact object is never used as identity.

### Inbound / scan behavior used

- Events are hints: `IncomingMsg` (fresh important messages, no paired
  `MsgsChanged`), `MsgsChanged` (edits, downloads, archive `{0,0}`, local info),
  `IncomingMsgBunch` (batch end), `ChatModified`, `MsgDelivered`, `MsgFailed`,
  `MsgDeleted`, `ContactsChanged`, `ConnectivityChanged`,
  `EventChannelOverflow` (contextId 0; adapter treats as full reconcile hint).
- `get_next_msgs` / `wait_next_msgs` are deprecated in 2.73.0 and are not used.
- Durable scan formula: `getChatlistEntries(flags 0) ∪ getChatlistEntries(flags 1 ARCHIVED_ONLY)`,
  filter `id > 9`, `getFullChatById`, `getMessageIds(chatId, false, false)`.
  Flags 0/2 include muted and contact-request chats; flags 1 includes archived
  chats; synthetic `ARCHIVED_LINK`/`ALLDONE_HINT` are filtered by `id > 9`.
  The extension unions normal + archived and only calls `getMessages` for IDs
  not already recorded or pending states, never for known terminal records.
- `markseenMsgs` is called only after the SQLite ledger row is committed.
- Partial downloads (`downloadState` `Available`/`InProgress`/`Failure`/`Undecipherable`)
  are held and rechecked on `MsgsChanged` and periodic scans. Core
  `download_limit` is set to the 10 MiB application cap at init/start; changes
  affect future messages only. Explicit attachment reads reject unavailable or
  oversized files.
- Edits: Core 2.73.0 has no `MsgEdited`; receiving an edit updates the original
  message in place and emits `MsgsChanged` for the original id, setting
  `isEdited=true`; `originalMsgId` is unrelated (Saved Messages). The extension
  re-fetches only pending/queued rows, holds material edits to pending work
  (`edited_pending`), and ignores edits as wake sources.
- SecureJoin handshake messages are hidden/trash and are not returned by
  `getMessageIds`; the only visible initial message is a `ChatE2ee` info
  message.

### Outbound behavior used

- `sendMsg` returns the local message id immediately (`state=20` pending, then
  `MsgDelivered` → `26`, `MsgFailed` → `24` with `error`). Core retries
  transient SMTP failures (`>6` retries → `OutFailed`).
- Native quote uses `MessageData.quotedMessageId`; Core sets `In-Reply-To` and
  `Param::Quote`. On the recipient, `parentId`/`quote.messageId` resolve to the
  recipient's local id of the quoted message; `quote.chatId` can differ on
  "Reply Privately" (extension rejects cross-chat `replyTo`).
- Core also sets `In-Reply-To` to the latest visible message for plain
  follow-ups, so `parentId` may be present without `quote`; request matching
  requires the parent id to equal our recorded open request message id.
- `MsgDelivered`/state `26` means delivered to server; state `28`/read receipts
  do **not** prove a remote answer or completion. Extension states distinguish
  `intent`, `accepted`, `uncertain`, `failed`, `transport_delivered` and
  separate `answered_at`/request state.
- File sending passes through `dc-exchange/` validation, copies through an open
  descriptor to an owner-only temp file, then calls `sendMsg` with the copy;
  Core copies into its blob dir.

### Pi extension behavior used (Pi 1.12.0)

- `--dc-profile` registered with `pi.registerFlag`; read in `session_start`
  (factory only sees default). Repeated flags are detected from `process.argv`
  and rejected as ambiguous.
- Extension TS loads via jiti with no build step; host packages are
  peerDependencies only. Local package installs do not npm-install dependencies,
  so run `npm install` before `pi install /path/to/pi-deltachat`.
- Commands receive raw args and run even while RPC streaming; extension
  commands are handled without model/auth. The local `/dc` command is always
  registered (even with no profile) so an existing session can run `/dc attach
  <profile>`; no `dc_*` tools, Core child, state or prompt instructions exist
  until a profile is attached or `--dc-profile` is supplied. Dynamic
  `registerTool()` after startup exposes the four tools in the same session;
  an explicit per-session attachment record (`deltachat/sessions/`) lets
  `/reload` reattach without a restart or `--dc-profile` flag.
- Tools use strict TypeBox schemas with `additionalProperties: false`; errors
  return `isError: true` with stable JSON `{error:{code,message,details?}}`.
- Inbound handoff uses `pi.sendMessage({customType:"pi-deltachat.inbound",
  content, display:true, details:{batchId,...}}, {deliverAs:"followUp",
  triggerTurn:true})`. `custom_message` entries persist `details`; handoff is
  marked injected only after observing the batch id in `message_start/end` or
  session entries (`getBranch()`, with session-file fallback on restart).
  `agent_settled` marks turn completion separately; no automatic broadcast of
  the model's final local response.
- `/reload` emits `session_shutdown` on the old instance before re-importing a
  fresh extension instance and re-applying flags; the runtime stops timers and
  listeners, stops Core I/O, closes RPC, reaps the child, then releases the
  abstract-socket owner lock.

### Core profile ownership facts

- `DC_ACCOUNTS_PATH` contains `accounts.toml`, `accounts.lock` (Core's own
  lock), `<uuid>/dc.db`, `-wal`, and `dc.db-blobs`. Core spawns under
  `umask 077`; directories are `0700`, files `0600`.
- The extension never selects an arbitrary first account: it verifies exactly
  one account exists and matches the binding's `accountId`, checks
  `getMigrationError()`, and refuses on mismatch. State lives under
  `<Pi agent dir>/deltachat/<profile>/` (`profile.json`, `ledger.sqlite`,
  `core/`, `incoming/`, `core.pid`).

## Known gaps / untested items

- Contact fingerprint requires vCard key decoding because Core v2.73.0 has no
  structured fingerprint RPC; non-v4/v5 keys (e.g. v6) fall back to `null` and
  fail closed.
- Core cannot enumerate hidden rows (`hidden=1`) or blocked chats via
  `getChatlistEntries`/`getMessageIds`; the extension cannot audit drafts or
  blocked chats (documented in the message probe).
- `DownloadState.Failure`/`Undecipherable`, permanent SMTP 5xx, and MDN/read
  receipt state 28 are source-backed/unit-covered but not all live-triggered.
- Phone walkthrough on a physical Android device, two physical hosts, and
  reboot with the old hub unreachable are manual gates (see `GATES.md`).
- Core migration/backup RPCs (`exportBackup`/`importBackup`/`provideBackup`/
  `getBackupQr`) are documented in the operator guide but are not invoked by
  the extension; migration is an operator procedure using stock Delta Chat
  transfer while the original owner is stopped.
