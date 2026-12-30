# REVIEW — pi-deltachat vs specification

Reviewed the current working tree (`src/*.ts`, `src/core/adapter.ts`, `test/*.ts`,
`docs/OPERATOR.md`, `docs/GATES.md`, `docs/research/*.md`, `docs/probes/messages.md`,
`scripts/live-acceptance.mjs`). Another session made uncommitted edits to
`src/runtime.ts`/`src/ledger.ts` during this review; line numbers refer to the
working tree at the time of writing, and already-corrected items (cross-chat
request closure, restart evidence for existing batches, temp cleanup on
`/dc resolve op: dismiss`, init error cleanup in most paths) are not repeated.

## Merge verdict: BLOCK (P1 findings below)

## Findings (prioritized)

### P1-1 — Provisioning credentials can be persisted and printed
- **Location:** `src/runtime.ts:824-838`, `src/runtime.ts:901`, `src/runtime.ts:3391-3396`; `src/core/adapter.ts:643-644`
- **Why it matters:** `/dc init DCLOGIN:...` sets `relayInput = relayArg`; `newBinding({relay: relayInput ...})` persists the raw value (including DCLOGIN credentials/QR tokens, or any `https://user:pass@...` URL) into `profile.json`, and `describeIdentity()` prints it in `/dc init` output. This contradicts `docs/OPERATOR.md` ("Credentials live in Core's database" and "no secrets in ... logs/stored"; `/dc init custom` password "not stored by the extension"). Separately, `provision()` accepts `http:` although its error says "must be an https URL", so the `/new` account response (email/password) can cross plaintext HTTP.
- **Minimal fix:** Before saving/displaying, reduce relay to a non-secret label (URL hostname/origin or `"dclogin"`/`"custom"`), clear `relayInput` after provisioning, and reject `http:` unless an explicit dev-only override is set.

### P1-2 — An inbound message edited before first observation is dropped
- **Location:** `src/policy.ts:243-248`; `src/runtime.ts:1676-1679`
- **Why it matters:** `evaluateInbound()` returns `{state:"ignored", reason:"edit"}` whenever `isEdited` is true and `priorState` is null or non-pending. If a peer sends an addressed request and edits it before the next reconcile scan (or the extension was down), the first observed row already has `isEdited=true` and no ledger row; it is permanently ignored, so the agent never sees the work. The "edits are never wake sources" rule should suppress re-wakes of already-observed messages, not lose never-observed content.
- **Minimal fix:** Only suppress `isEdited` when an existing/prior row exists. For an unseen edited row (`existing === null && priorState == null`), either process as a fresh message or hold it with `reason:"edited_unseen"` for operator review; add a test for edit-before-first-scan.

### P1-3 — Request closing/waking uses Core's automatic `In-Reply-To` instead of an explicit native quote
- **Location:** `src/runtime.ts:1762-1768`, `src/runtime.ts:1608`, `src/runtime.ts:1638-1641`, `src/runtime.ts:1690`; `src/policy.ts:271-282`, `src/policy.ts:317-324`; evidence `docs/probes/messages.md` §"Native reply resolution summary" and Reconciliation recommendation #4
- **Why it matters:** Core sets `parentId` from `In-Reply-To`, and Core automatically sets `In-Reply-To` on plain follow-ups to the latest non-hidden message even without a quote. `parentCoreMessageId()` prefers `raw.parentId` over the explicit `quoteMessageId`. Consequently an ordinary plain message from any approved member right after our request (Core auto-threads it to our request) is classified as `reply_to_open_request`, closes the request, and wakes the agent in `addressed` mode. The probe explicitly says to match `quote.kind === "WithMessage"` for native replies and treat `parentId` as a local thread pointer only.
- **Minimal fix:** Track the explicit quote parent separately (`quoteMessageId` with `quoteChatId === null || quoteChatId === raw.chatId`) and use that for `openRequestForParent`/`closeRequest`; retain `parentId` only for display `replyParent` fallback.

### P1-4 — An uncertain batch whose rows reached `injected` cannot be retried
- **Location:** `src/ledger.ts:1115-1134`, `src/ledger.ts:1244-1256`, `src/ledger.ts:892-909`; `src/runtime.ts:3815-3835`, `src/runtime.ts:3849-3865`
- **Why it matters:** `markBatchUncertain()` only changes rows in `state='dispatching'` to `uncertain`; rows already marked `injected` stay `injected` (reachable when restart evidence is missing for an injected batch, or `agent_settled` does not observe a previously injected batch). `requeueBatch()` only requeues `dispatching`/`uncertain`, so `/dc resolve b:<id> retry` reports "Requeued 0 message(s)" while marking the batch dismissed; `/dc resolve in:<msg> retry` likewise refuses (`requeueIncoming`/`dismissIncoming` exclude `injected`). This breaks `docs/OPERATOR.md` "Uncertain handoff ... `/dc resolve b:<id> retry|dismiss`".
- **Minimal fix:** When marking a batch uncertain because evidence was lost, also convert `injected` rows to `uncertain` (or make `requeueBatch` requeue `injected` rows of an uncertain batch); make `b: retry` refuse/report if `n === 0`; allow explicit `in:` resolution of injected rows belonging to an uncertain batch.

### P1-5 — `injected` rows are treated as pending forever
- **Location:** `src/ledger.ts:983-990`, `src/ledger.ts:1070-1078`, `src/ledger.ts:1231-1241`; `src/runtime.ts:2678`, `src/runtime.ts:3690`
- **Why it matters:** `markBatchTurnComplete()` only sets `turn_completed_at`; incoming rows remain `state='injected'`. `listPendingRows()` and `countPendingByChat()` include `state='injected'` unconditionally. Every completed turn therefore permanently adds to `pendingCount` exposed by `dc_list`/`/dc chats`, and `/dc pending` (oldest-first, `LIMIT 40`) becomes filled with historical completed messages, crowding out actual queued/held/uncertain rows. `docs/OPERATOR.md` defines `/dc pending` as pending/held/uncertain incoming rows.
- **Minimal fix:** Either transition completed rows to a terminal state (e.g. `done`/`completed`) or filter pending queries/counts with `NOT (state='injected' AND turn_completed_at IS NOT NULL)`; add tests asserting pending counts return to zero after turn completion.

### P1-6 — A deleted/blocked chat with queued rows wedges the scheduler
- **Location:** `src/runtime.ts:1064-1067`, `src/runtime.ts:1368-1371`, `src/runtime.ts:2322`, `src/runtime.ts:2519-2522`; `src/ledger.ts:951-...` (`listQueuedChats`)
- **Why it matters:** `listChats()` omits blocked chats and deleted chats; queued ledger rows remain. `tick()` selects the queue's least-recently-dispatched chat, then `getChatInfo(chatRow.coreChatId, true)` throws for the deleted chat. The only catch records `lastCoreEventError` and leaves the rows `queued`, so the same chat is deterministically selected every 500 ms, starving all other chats indefinitely. `reconcileAll()`'s comment says it releases membership holds for chats no longer present, but the code only deletes `chatCache`; `chat_deleted` only deletes caches.
- **Minimal fix:** On `ChatDeleted` or in `reconcileAll` for chats missing from the live list, hold/cancel that chat's queued rows and release its membership hold; in `tick()`, catch per-chat `getChatInfo` failures and quarantine/skip that chat instead of spinning.

### P1-7 — Failed `/dc init` after `state="ready"` leaves a half-live runtime reported as initialized
- **Location:** `src/runtime.ts:912-914`, `src/runtime.ts:925-940`
- **Why it matters:** The brand-new init path sets `this.state = "ready"` and `this.coreRunning = true` before `await adapter.startIo()`. If `startIo()` (or a later init step) throws, the catch block's `if (this.state !== "ready")` cleanup is skipped: the Core child, profile lock and ledger stay open, timers were never started, and a retry of `/dc init` returns "already initialized; keys were not changed" because `binding` exists and `state==="ready"`.
- **Minimal fix:** Set `state="ready"`/`coreRunning=true` only after `startIo()` succeeds (track init completion explicitly, or reset to blocked `ledger_error` on any post-binding init failure).

### P2-1 — Startup reconcile is a no-op
- **Location:** `src/runtime.ts:527-537`, `src/runtime.ts:1348-1349`
- **Why it matters:** `startCoreWithRetry()` calls `await this.reconcileAll("startup")` while `this.coreRunning` is still false; the guard at `reconcileAll` returns immediately. `coreRunning` is only set after `await adapter.startIo()`. Offline messages already in Core are therefore not ingested before I/O starts and wait for the periodic scan (default 15 s; longer if `PI_DC_RECONCILE_MS` is raised). Same pattern occurs on Core child restart.
- **Minimal fix:** Move `reconcileAll` after `startIo`/`coreRunning = true` (or allow an explicit startup scan before I/O without the `coreRunning` guard).

### P2-2 — Outbound temp-file lifecycle leaks and can drop a file on retry
- **Location:** `src/runtime.ts:2932-2940`, `src/runtime.ts:2945-2954`, `src/runtime.ts:2971-2982`, `src/runtime.ts:2966`, `src/runtime.ts:2988-2992`
- **Why it matters:** `prepareOutboundFile()` copies the workspace file before the dedupe and budget checks. Conflict returns (`existingByTool` digest mismatch, `requestId` already associated, `existingByRequest` digest mismatch) and `budget_exceeded` return without `cleanupTempFile()`, leaving owner-only copies of workspace files in `<profile>/outgoing/` (also never GC'd at startup). Additionally, when `existingByTool` matches and `retryAuthorized` is true, the code cleans and nulls `temp` at 2940 before the reuse send; `adapter.sendMessage({filePath: temp?.tempPath ?? null})` then sends text without the attachment (and caches `filePath:null`).
- **Minimal fix:** Use a single `finally`/helper to clean temp on every non-reused return path; only clean before send when returning prior state, and keep `temp` for the retry send; add a startup sweep for stale files under `outgoing/`.

### P2-3 — Pause/revoke can race an in-flight dispatch
- **Location:** `src/runtime.ts:2307-2309`, `src/runtime.ts:2472-2478`
- **Why it matters:** `tick()` checks `ledger.paused` and profile holds at the top, then performs multiple awaits (`getChatInfo`, `recheckChat`, `getMessages`, `computeEligibility`, `senderForContact`, `composeBatchContent`). An operator DM `/dc pause` (or `/dc revoke` handled by a concurrent `reconcileChat`) can commit during those awaits; before `createBatchWithRows()` the code re-checks only `stopRequested` and `ledgerError`. A batch can therefore be committed/injected after pause or revoke.
- **Minimal fix:** Immediately before `createBatchWithRows()`, re-read `ledger.paused`, profile holds, chat holds and recheck eligibility (ideally inside the same ledger transaction), and abort/requeue if now blocked.

### P2-4 — Core `canSend`/`isContactRequest` are fetched but ignored
- **Location:** `src/core/adapter.ts:71-76`, `src/core/adapter.ts:916-920`; `src/runtime.ts:1232-1267`, `src/runtime.ts:3893-3899`
- **Why it matters:** `computeEligibility()`/`recheckChat()` only inspect member approval. A Single chat from an approved contact that Core still marks `isContactRequest=true`/`canSend=false` is treated as eligible for waking, `dc_read`, and `dc_send`; Core will reject sends or the agent will repeatedly try. `chatRowForRuntime()` also fabricates `canSend:true`/`isContactRequest:false` for group proposals.
- **Minimal fix:** Include `chat.isContactRequest || !chat.canSend` in eligibility/hold reasons (or explicitly accept the contact request as part of trust), and refresh live chat state before send/membership changes.

### P2-5 — `op: retry` authorization is unusable for requestId-less operations
- **Location:** `src/runtime.ts:3745-3768`, `src/runtime.ts:2962-2966`
- **Why it matters:** When the in-memory input is gone, `/dc resolve op:<id> retry` only sets `retry_authorized` and instructs re-issuing `dc_send` with "the same requestId and identical input". If the original operation had no `requestId` (allowed for `dc_send`, and true for operator-control replies), a later `dc_send` cannot match the row (new tool call key, no request key), so the authorization is dead; re-issuing creates a new untracked send and a duplicate risk.
- **Minimal fix:** Refuse/clearly explain retry authorization for requestId-less rows, or add a digest/toolCallKey-scoped one-shot retry lookup; include the required requestId in evidence when present.

### P2-6 — Archive/visibility and `ChatDeleted` events do not trigger reconciliation
- **Location:** `src/runtime.ts:1046-1048`, `src/runtime.ts:1064-1067`, `src/runtime.ts:1396-1403`
- **Why it matters:** Core emits `MsgsChanged {chatId:0,msgId:0}` for archive/visibility changes (`docs/probes/messages.md`), which maps to `scheduleChatHint(0)` -> `reconcileChat(0)` -> `getChatInfo(0,...)` throws and is swallowed as `lastCoreEventError`; no full scan runs. `chat_deleted` likewise only clears caches. Any resulting state change is picked up only by the periodic scan (or never for queued rows, see P1-6).
- **Minimal fix:** Treat `msgs_changed` with `chatId <= C.DC_CHAT_ID_LAST_SPECIAL` or `msgId === 0` as a signal to `reconcileAll`; handle `chat_deleted` by reconciling/cleaning that chat's rows and holds.

## Implemented and tested (brief)

- **Inertness & flag/profile selection:** `--dc-profile` validation, duplicate/ambiguous flag rejection, no-profile inertness; `src/extension.ts`, `src/profile.ts`; unit tests (`test/profile.test.ts`).
- **Profile safety & ownership:** owner-only 0700/0600 state, symlink rejection, canonical workspace binding, binding/generation mismatch fail-closed, abstract-socket exclusive lock including SIGKILL crash release; `test/profile.test.ts`, `test/ledger.test.ts`, live acceptance.
- **Core lifecycle:** pinned `v2.73.0` check, single-account/account-id verification, migration-error check, own fingerprint binding, umask 077 child, restricted env, pid/orphan cleanup, stop/reap; adapter/runtime; live acceptance and profile lock tests.
- **Enrollment/trust:** `/dc pair` (`askVerifyContact` only, QR fingerprint verification), `/dc trust` fingerprint confirmation + alias uniqueness, `/dc revoke` invalidation, key-bound refs from vCard OpenPGP fingerprint, identity-change/revocation fail closed; `test/refs.test.ts`, `test/policy.test.ts`, `test/runtime.test.ts`, live acceptance.
- **Group eligibility/membership:** all non-self members approved key-bound; unknown/revoked/identity-change holds; no auto-promotion of old held history; phone-created all-trusted group works without config edit; third observer spends zero tokens; `dc_group` operator-context + local approval + proposal lifecycle; runtime tests and live acceptance.
- **Conversation policy & loops:** observe/addressed/participate modes, exact leading-address parser, quote/substring rejection, DM addressing, self/info/aged handling, request TTL, 6/20/30/8 persisted budgets and holds, stale-review resume; policy/runtime/ledger tests and live pause/status/resume.
- **Ledger/dedupe/recovery:** SQLite ledger with no message bodies (digests only), per-generation incoming insert-once, batch ID committed before handoff, `message_start/end` + transcript/file evidence, restart evidence reconciliation, ambiguous sends kept `uncertain` and never auto-replayed, tool-call + `requestId` dedupe/conflict, distinct accepted/failed/transport-delivered/answered states, disk-full ledger failure stops dispatch; runtime/ledger tests + live acceptance.
- **Tools & bounds:** strict TypeBox schemas with `additionalProperties:false`, sequential execution, typed errors, 8 KiB outbound text, 10 MiB attachment cap, default 20/max 100 pagination, 16 KiB rendered read cap with continuation and single-message truncation; `test/runtime.test.ts`, `test/files.test.ts`.
- **File safety:** `dc-exchange` traversal/absolute/symlink/special/size rejection, descriptor-copy race closure, sanitized owner-only incoming export, explicit attachment `dc_read` path only, Core `download_limit` set to attachment cap; `test/files.test.ts`, runtime tests, live file round-trip.
- **Event handling/evidence:** event mapping (`IncomingMsg`, `MsgsChanged`, `MsgDelivered`, `MsgFailed`, `ContactsChanged`, `ChatModified`, overflow), periodic bounded scan (normal + archived), partial-download hold/recheck, `MsgFailed` distinct from answer; `docs/probes/messages.md` (25 PASS / 0 FAIL / 1 UNTESTED), runtime tests.
- **Operator control DMs:** exact `/dc pause|resume|status` parser only from approved operator in Single chat; deduplicated by Core message id; stale ordering by sender timestamp + Core id; direct bounded non-sensitive replies; works while paused; runtime/ledger/policy tests + live acceptance.
- **Docs/evidence:** README, OPERATOR, COMPATIBILITY, GATES (honest LIVE/SIMULATED/UNTESTED labels), PERFORMANCE, probes, live-acceptance result. (Minor doc gap: `docs/PACKAGING.md` is referenced by README/GATES but not present in the current tree; `scripts/pack-tui-check.mjs` exists.)

## Coverage gaps observed
- No unit test for: edit-before-first-observation (P1-2), uncertain batch retry after rows are `injected` (P1-4), pending counts/list excluding completed `injected` rows (P1-5), deleted-chat queued-row handling (P1-6), DCLOGIN credential redaction (P1-1), startup reconcile execution (P2-1), or successful `dc_group add`.
- Live acceptance uses a deterministic mock model and a stock-Core phone stand-in on one host; physical phone, two physical hosts, reboot, and real model reasoning remain honestly marked UNTESTED/MANUAL in `docs/GATES.md`.

## Verification commands for supervisor
- `npm run typecheck`
- `npm test` (unit/fake Core; no relay/model calls)
- Optional after fixes: `node probes/message-probe.mjs` (live disposable Core), `npm run test:live` (single-host live acceptance; not run here per static-review instruction)
## Resolution status after review (implemented in the working tree)

- **P1-1 fixed:** provisioning inputs are reduced to a non-secret relay label via `sanitizeRelayLabel` before binding/status; DCLOGIN tokens, userinfo and query strings are never persisted or printed; `http:` requires explicit `PI_DC_ALLOW_INSECURE_HTTP=1`; test in `test/profile.test.ts`.
- **P1-2 fixed:** unseen edited messages are held as `edited_unseen` for explicit local review instead of dropped; dispatch preserves them on retry; test in `test/runtime.test.ts` and `test/policy.test.ts`.
- **P1-3 fixed:** open-request close/wake now requires an explicit same-chat native quote (`quote.kind === "WithMessage"`), not Core's automatic `In-Reply-To` parentId; tests cover plain-follow-up vs explicit quote.
- **P1-4 fixed:** `markBatchUncertain` converts `injected` rows to `uncertain`; `requeueBatch` requeues them; `b:` retry reports when no rows can be requeued and leaves the batch unchanged; tests in `test/ledger.test.ts` and `test/runtime.test.ts`.
- **P1-5 fixed:** pending queries/counts exclude `injected` rows with `turn_completed_at`; `test/ledger.test.ts` verifies pending counts return to zero after turn completion.
- **P1-6 fixed:** missing/deleted/blocked chats cancel queued rows and release membership holds (`handleMissingChat`), full reconcile checks ledger chats not in the live list, and `tick()` quarantines chats whose live fetch fails instead of spinning; tests in `test/ledger.test.ts` and `test/runtime.test.ts`.
- **P1-7 fixed:** brand-new init only marks state `ready` after `startIo()` succeeds; failure cleanup stops child, closes ledger and releases lock.
- **P2-1 fixed:** startup sets `coreRunning` before the pre-I/O reconcile scan, so offline Core backlog is ingested before `startIo()`.
- **P2-2 fixed:** outbound temp copies are owned/cleaned across all return paths, retry preserves the fresh file copy, startup sweeps stale `outgoing/` files; file-retry/conflict tests added.
- **P2-3 fixed:** dispatch performs a final async chat/membership recheck, re-filters revoked senders, rechecks pause/profile/chat holds, and then composes/commits/hands off synchronously with no intervening awaits; `composeBatchContent` is synchronous.
- **P2-4 fixed:** eligibility rejects Core `isContactRequest` and `!canSend` chats; `dc_group add` fetches the live chat instead of a fabricated row; add success test added.
- **P2-5 fixed:** `op: retry` without retained input now refuses safely when there is no `requestId` to bind an identical re-issue.
- **P2-6 fixed:** `MsgsChanged {chatId<=9 or msgId<=0}` triggers full reconciliation; `ChatDeleted` cancels the chat's queued rows/holds and reconciles.
- **Docs gap fixed:** `docs/PACKAGING.md` now exists (packed-artifact/RPC/TUI evidence).
- Retest status: `npm run typecheck` and `npm test` pass with the added regression tests; final live acceptance was rerun after the fixes (see `docs/live-acceptance-result.json`).
