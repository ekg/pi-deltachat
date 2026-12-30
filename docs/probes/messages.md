# Delta Chat 2.73.0 message-boundary probe

Empirical record for inbound events, durable scanning, outbound sends, partial downloads, and core config in `@deltachat/jsonrpc-client` / `@deltachat/stdio-rpc-server` 2.73.0 and core `v2.73.0`.

## How the evidence was produced

```sh
node probes/message-probe.mjs                 # live relay, temp profiles cleaned up
node probes/message-probe.mjs --keep          # keep temp profiles for inspection
node probes/message-probe.mjs --base-dir=/tmp/dc-probe   # reuse /tmp/dc-probe/{alice,bob}
node probes/message-probe.mjs --offline       # addPseudoTransport fallback, no account creation
```

The probe prints one JSON document with PASS/FAIL/UNTESTED per claim and exits non-zero if any claim FAILs or the probe aborts. It creates two disposable profiles under `os.tmpdir()` and removes them after closing the RPC servers unless `--keep` or an explicit `--base-dir` is used. In live mode it creates at most two chatmail accounts via the relay's `/new` endpoint, reuses them on `--base-dir`, waits with bounded timeouts, and never prints passwords.

Latest live run (2026-12-30, Node v25.4.0, relay `https://nine.testrun.org/new`): **25 PASS / 0 FAIL / 1 UNTESTED** in 17159 ms. Offline fallback run: **5 PASS / 0 FAIL / 15 UNTESTED** (network claims are explicitly marked UNTESTED, not silently failed).

### Transport note for this environment

The relay autoconfig advertises IMAP 993/143/443 and SMTP 465/587/443. From this host, outbound TCP 465 timed out, so the probe's default live path performs the relay's documented `POST /new` account request (the same request `DCACCOUNT:` QR handling performs in core) and then calls `addOrUpdateTransport()` with IMAP 993 `ssl` and SMTP 587 `starttls`. `--qr` switches to `addTransportFromQr("DCACCOUNT:...")` for environments where 465 is reachable. Configuration still goes through the real `ConfigureProgress`/`ImapConnected`/`SmtpConnected` path.

## Pinned versions

| Component | Version | Evidence |
| --- | --- | --- |
| `@deltachat/jsonrpc-client` | 2.73.0 | `node_modules/@deltachat/jsonrpc-client/package.json` |
| `@deltachat/stdio-rpc-server` | 2.73.0 | `node_modules/@deltachat/stdio-rpc-server/package.json` |
| `deltachat-rpc-server` prebuild (linux-x64) | 2.73.0 | optional dependency |
| Delta Chat core | `v2.73.0` | `getInfo(accountId).deltachat_core_version` |
| Probe | `probes/message-probe.mjs` | this document's source of PASS/FAIL evidence |
| Source snapshot | [`chatmail/core` tag `v2.73.0`](https://github.com/chatmail/core/tree/v2.73.0) | immutable links below |

## Claim summary (live run)

| Claim | Result | Key observed fact |
| --- | --- | --- |
| `versions-pinned` | PASS | client/server 2.73.0, core `v2.73.0` |
| `config-download-keys-defaults` | PASS | `download_limit="0"`, `media_quality="0"`, `delete_device_after="0"`, `mdns_enabled="1"`, `bcc_self="0"`, `sync_msgs="1"`, `bot="0"` |
| `configure-progress-events` | PASS | progress `[1,200,500,550,600,850,900,910,920,940,1000]`, all comments `null`; `ImapConnected`, `SmtpConnected`, `TransportsModified` |
| `securejoin-events` | PASS | inviter 1000; joiner 400 then 1000; `ChatModified`, `ContactsChanged`, `MsgDelivered`, `IncomingMsgBunch`; both chats `canSend=true` |
| `securejoin-no-visible-vcard-message` | PASS | only visible initial message is `ChatE2ee` info (`isInfo=true`, `infoContactId=null`); no `vcardContact` or `SecurejoinMessage` surfaced |
| `outbound-text-state` | PASS | `sendMsg` returned local id; immediate `state=20`, after `MsgDelivered` `state=26`, `error=null`, `fromId=1` (SELF) |
| `incoming-event-basics` | PASS | inbound text: `IncomingMsg` then `IncomingMsgBunch`; no `MsgsChanged` for that `msgId`; recipient `state=10`, `fromId=contact` |
| `native-quote-parentid` | PASS | `quote.kind="WithMessage"`, `parentId`/`quote.messageId` = local parent id on each side |
| `implicit-inreplyto-parentid` | PASS | plain follow-up has `quote=null` but `parentId` set by automatic `In-Reply-To` |
| `edit-isEdited-originalMsgId` | PASS | text and `isEdited=true` in place; `originalMsgId=null`; `MsgsChanged` for original id, no `IncomingMsg` |
| `file-small-send` | PASS | `copyToBlobDir` path in blob dir; recipient `viewType="File"`, `downloadState="Done"`, exact `fileBytes`/`fileName`/`fileMime` |
| `partial-download-states` | PASS | pre-message `Available`, `fileBytes=200000`, `file=null`; `downloadFullMessage` -> `InProgress` -> `Done` with two `MsgsChanged` |
| `partial-download-on-done-error` | PASS | `downloadFullMessage` on `Done` rejects `Nothing to download.` |
| `partial-download-failure-undecipherable` | UNTESTED | needs missing server post-message or undecipherable ciphertext; source-defined |
| `config-download-limit-setter` | PASS | `setConfig("download_limit","1000")` read back `"1000"`, restored `"0"` |
| `system-info-messages` | PASS | `ChatE2ee` `infoContactId=null`; remote `GroupNameChanged` `infoContactId=10` (author), `fromId=10`; group `ChatModified` |
| `vcard-contact-message` | PASS | `viewType="Vcard"` -> `vcardContact` populated (`addr`, `displayName`, `color`, `key`, `timestamp`); MIME `text/vcard` |
| `contacts-changed-event` | PASS | `createContact` -> `contactId=12`; `deleteContact` -> `contactId=null`; also observed on SecureJoin/incoming updates |
| `scan-flags-muted-and-archived` | PASS | muted in flags 0/2; archived only in 1/3; flags 0 adds `6`, flags 2 suppresses it; archiving emits `MsgsChanged(0,0)` not `ChatModified` |
| `bounded-full-scan` | PASS | `flags 2 ∪ flags 1`, filter `id>9`; 4 chats -> 10 RPC calls / 13 message ids |
| `scan-contact-request` | PASS | contact request in flags 0/2 and scan; second msg before accept -> `MsgsChanged`; `acceptChat` -> `ChatModified` |
| `disconnected-io` | PASS | `stopIo` send stays `state=20`, `error=null`, no `MsgDelivered`, `isSendingFinished=false`; `startIo` -> 26 |
| `msgfailed-and-error` | PASS | missing draft blob -> `MsgFailed`, `state=24`, `Message.error` + `getMessageInfoObject.error` set, no `MsgDelivered` |
| `message-state-constants` | PASS | 19/20/24/26 and 10/13 match `C` constants |
| `is-sending-finished` | PASS | false while stopped/pending; true after delivered and after failed |
| `event-kinds-coverage` | PASS | all requested kinds observed at least once |

## Inbound events

All event payloads below are the fields delivered by `dc.on("ALL", (accountId, event) => ...)` / `getNextEventBatch()` in 2.73.0; JSON keys are camelCase as generated (see [events.rs](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L28-L348)).

| EventType kind | Fields observed | Trigger observed | Ordering / notes |
| --- | --- | --- | --- |
| `ConfigureProgress` | `{progress, comment}` | `addOrUpdateTransport` (successful relay configure) | Values `1,200,500,550,600,850,900,910,920,940,1000`, comments `null`. Source: success emits `1000` ([configure.rs:127-132](https://github.com/chatmail/core/blob/v2.73.0/src/configure.rs#L127-L132)); failure emits `progress=0` with a comment ([configure.rs:133-141](https://github.com/chatmail/core/blob/v2.73.0/src/configure.rs#L133-L141)) — failure path not live-tested. |
| `IncomingMsg` | `{chatId, msgId}` | fresh inbound text/quote/file/pre-message/group text; remote `GroupNameChanged` info | Emitted instead of `MsgsChanged` when `important` is true ([chat.rs:624-631](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L624-L631), [receive_imf.rs:846-871](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L846-L871)). Docs: no extra `MsgsChanged` together ([events.rs:146-157](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L146-L157)); observed no `MsgsChanged` for that `msgId`. `important` is false for empty text, old contact requests, pre-messages when bot — see `is_old_contact_request` ([receive_imf.rs:586](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L586)). |
| `MsgsChanged` | `{chatId, msgId}` (both may be `0`) | sender enqueue (`sendMsg`); recipient edit update; download state change (`Available`→`InProgress`→`Done`); second message in existing contact request; local `ChatE2ee` info; archive visibility emits `{0,0}` | Sender outbound: emitted synchronously before `sendMsg` returns ([chat.rs:2419-2429](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2419-L2429)). Edit: emitted on sender and receiver for the original msgId ([chat.rs:2790-2815](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2790-L2815), [receive_imf.rs:2077-2078](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L2077-L2078)). Download state changes emit it ([download.rs:94-121](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L94-L121)). |
| `IncomingMsgBunch` | `{}` | emitted after each IMAP batch that received at least one message | Observed after `IncomingMsg`/other message events in the same batch: text batch order was `ContactsChanged` (optional), `IncomingMsg`, `ChatlistChanged`, `ChatlistItemChanged`, `IncomingMsgBunch`. Emitted whenever `received_msgs` is non-empty ([imap.rs:761-767](https://github.com/chatmail/core/blob/v2.73.0/src/imap.rs#L761-L767)), including batches whose only visible effect was `MsgsChanged` (edit) or handshake `MsgDeleted`; it is not a per-message event. |
| `ChatModified` | `{chatId}` | SecureJoin handshake, received group creation/rename, `setChatMuteDuration`, `acceptChat` | Observed both remote creates ([receive_imf.rs:2394](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L2394), [receive_imf.rs:2754](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L2754)) and local mute/accept ([chat.rs:3819-3835](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L3819-L3835), [chat.rs:459-461](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L459-L461)). `setChatVisibility`/archive does **not** emit it, only `MsgsChanged(0,0)`, `ChatlistChanged`, `ChatlistItemChanged` ([chat.rs:524-558](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L524-L558)). |
| `MsgDelivered` | `{chatId, msgId}` | sender after SMTP accepted the message | Order observed: `MsgsChanged` → `ChatlistChanged`/`ChatlistItemChanged` → `SmtpMessageSent` → `MsgDelivered` → `ChatlistItemChanged`. Emitted after state `OutPending`→`OutDelivered` ([message.rs:147-172](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L147-L172)). For a large pre+post send, two `SmtpMessageSent` events were observed and one `MsgDelivered` only after the post-message job finished. A hidden edit request also got its own `MsgDelivered` id on the sender. |
| `MsgFailed` | `{chatId, msgId}` | missing draft blob on `miscSendDraft` (injected failure) | Observed synchronously before `miscSendDraft` rejected; state `24`, `error` populated, no `MsgDelivered`. Emitted by `set_msg_failed` ([message.rs:2001-2033](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L2001-L2033)). |
| `ContactsChanged` | `{contactId: number \| null}` | `createContact` (id), `deleteContact` (null), SecureJoin handshake (id and null), incoming message `update_last_seen` (sender id) | Explicit probe: create -> `12`, delete -> `null`. Source: delete emits `None` ([contact.rs:1400-1424](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L1400-L1424)); last-seen update emits `Some(contact_id)` ([contact.rs:1858-1884](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L1858-L1884)). |
| `SecurejoinInviterProgress` | `{contactId, chatType, chatId, progress}` | inviter after joiner completes handshake | Observed `progress=1000`, `chatType="Single"`, `chatId=12`, `contactId=11`; source always uses 1000 ([securejoin.rs:38-52](https://github.com/chatmail/core/blob/v2.73.0/src/securejoin.rs#L38-L52), [securejoin.rs:640-668](https://github.com/chatmail/core/blob/v2.73.0/src/securejoin.rs#L640-L668)). |
| `SecurejoinJoinerProgress` | `{contactId, progress}` | joiner while handshake runs | Observed `400` then `1000`; `400=RequestWithAuthSent`, `1000=Succeeded` ([securejoin/bob.rs:498-513](https://github.com/chatmail/core/blob/v2.73.0/src/securejoin/bob.rs#L498-L513), events docs [events.rs:335-348](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L335-L348)). |
| Also observed (not requested) | — | — | `ChatlistChanged`, `ChatlistItemChanged`, `SmtpMessageSent`, `ImapConnected`, `SmtpConnected`, `TransportsModified`, `AccountsItemChanged`, `AccountsChanged`, `NewBlobFile`, `MsgDeleted`, `ChatDeleted`, `ConfigSynced`, `ConnectivityChanged`. |

### Partial download fields

`DownloadState` JSON-RPC values are strings; core values are integers ([download.rs:20-59](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L20-L59)):

| JSON-RPC `downloadState` | Core value | Live observation |
| --- | --- | --- |
| `"Done"` | 0 | Normal full messages and completed download |
| `"Available"` | 10 | Pre-message placeholder after receiving a large attachment post-message was suppressed by `download_limit=1000` |
| `"InProgress"` | 1000 | Immediately after `downloadFullMessage` returned (before fetch completed) |
| `"Failure"` | 20 | **UNTESTED live**; set when server post-message fetch fails (`set_state_to_failure`, [download.rs:312-334](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L312-L334)) |
| `"Undecipherable"` | 30 | **UNTESTED live**; defined for undecipherable messages |

Large file path (`200000` bytes attachment, encrypted, threshold `140000` = [`PRE_MSG_ATTACHMENT_SIZE_THRESHOLD`](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L24)):

1. Sender immediate `getMessage`: `state=20`, `viewType="File"`, `fileBytes=200000`, `fileName="probe-large.bin"`, `fileMime="application/octet-stream"`, local blob path. Two `SmtpMessageSent` events; one `MsgDelivered` after both jobs.
2. Recipient pre-message: `downloadState="Available"`, `viewType="Text"`, `text=" [probe-large.bin – 195.31 KiB]"` (leading space observed), `fileBytes=200000` (exact bytes), `fileName="probe-large.bin"`, `file=null`, `fileMime=null`, `state=10`. Post-message was not auto-downloaded while `download_limit="1000"`; no second `IncomingMsg`/`MsgsChanged` transition happened after 1.2 s.
3. `downloadFullMessage(accountId, msgId)`: returned; immediate `getMessage` showed `downloadState="InProgress"`; events were `MsgsChanged{chatId,msgId}` (InProgress), `ChatlistItemChanged`, `NewBlobFile`, `MsgsChanged{chatId,msgId}` (Done), `ChatlistChanged`, `ChatlistItemChanged`. No `IncomingMsg` on completion (non-bot path emits `MsgsChanged`, [receive_imf.rs:2220-2234](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L2220-L2234)).
4. Final recipient: `downloadState="Done"`, `viewType="File"`, `text=""`, `fileBytes=200000`, `fileName="probe-large.bin"`, `fileMime="application/octet-stream"`, `file` set to the recipient's blob path.
5. Calling `downloadFullMessage` again on `Done` rejects with `"Nothing to download."` ([download.rs:63-70](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L63-L70)).

`fileBytes` is defined so that on a pre-message it is the size of the file to be downloaded ([message.rs:92-95](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L92-L95)).

### Edits (`sendEditRequest`)

- Sender: `sendEditRequest(accountId, msgId, newText)` updates the original row immediately (`isEdited=true`, new text) and emits `MsgsChanged{chatId, msgId}` for the original message; it then sends a hidden edit message with its own local `msgId` (observed `MsgDelivered` for that hidden id after SMTP).
- Recipient: `MsgsChanged{chatId, originalMsgId}` only; no `IncomingMsg`; after re-fetch `text` is the new text, `isEdited=true`, `originalMsgId=null`.
- `originalMsgId` is **not** the edit parent. It maps to the `msgs.starred` column and is documented as "Returns original message ID for message from Saved Messages" ([message.rs:500-514](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L500-L514), [message.rs:1323-1335](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1323-L1335)). Use `isEdited` and re-fetch `text` for edits.
- `sendEditRequest` only accepts own, non-info, non-HTML, non-call, non-empty text messages ([chat.rs:2755-2774](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2755-L2774)).

### Own sends, sender identity, and states

- Sender `Message.fromId` is `1` (`C.DC_CONTACT_ID_SELF`); sender `Message.sender` shows local profile (`displayName="Me"` observed, `address`, `authName`). Recipient `fromId` is the sender's contact id in the recipient DB (e.g. `10`), never `1`; recipient `sender.displayName` is the authorized/display name (`probe-alice` observed).
- Message IDs are per-profile SQLite row IDs. The same logical parent had local id `18` on Alice and `19` on Bob in the live run; never reconcile across profiles by raw ID.
- Edits/download updates/info messages can have numeric states: observed normal inbound `10` (InFresh), local `ChatE2ee` info `13` (InNoticed), outbound pending `20`, failed `24`, delivered `26`, draft `19`. `OutMdnRcvd=28` is applied dynamically when an `msgs_mdns` row exists for an `OutDelivered` message ([message.rs:147-153](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L147-L153), [message.rs:1492-1497](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1492-L1497)); not live-tested.
- Full enum: [message.rs:1408-1453](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1408-L1453).

### System/info messages

Observed fields (`Message` shape generated in [message.rs:34-111](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L34-L111)):

| Scenario | `isInfo` | `systemMessageType` | `infoContactId` | `fromId` | `state` | Event |
| --- | --- | --- | --- | --- | --- | --- |
| New encrypted chat notice `ChatE2ee` | `true` | `"ChatE2ee"` | `null` | `2` (`INFO`) | `13` (InNoticed) | Local creation emits `MsgsChanged`; not `IncomingMsg` |
| Remote group rename `GroupNameChanged` | `true` | `"GroupNameChanged"` | `10` (Alice's contact id) | `10` | `10` (InFresh) | `ChatModified` (group) + `IncomingMsg` for the info message |
| Normal text/file/quote | `false` | `"Unknown"` | `null` | sender contact | `10` inbound / sender `20`/`26` | `IncomingMsg` or sender `MsgsChanged`/`MsgDelivered` |

`SystemMessageType` enum in `types.d.ts` includes `GroupNameChanged`, `GroupDescriptionChanged`, `GroupImageChanged`, `MemberAddedToGroup`, `MemberRemovedFromGroup`, `SecurejoinMessage`, `SecurejoinWait`, `SecurejoinWaitTimeout`, `ChatE2ee`, `ChatProtectionEnabled/Disabled`, `MultiDeviceSync`, `WebxdcStatusUpdate`, `MessagePinned/Unpinned`, etc. `infoContactId` resolution is source-defined in `get_info_contact_id` ([message.rs:1041-1088](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1041-L1088)); it is `None` for `ChatE2ee` and set to the acting contact for group/member changes.

### SecureJoin and `vcardContact`

- Live SecureJoin (`getChatSecurejoinQrCode(accountId, null)` -> `secureJoin(accountId, qr)`): inviter 1000 event and joiner 400/1000 events; both resulting chats `chatType="Single"`, `canSend=true`, `isContactRequest=false`, `contactIds` populated. Handshake messages are hidden/trash (`MsgDeleted` observed for temp handshake message; `Unencrypted message (TRASH)` for `vc-pubkey` request in core log) and are **not** returned by `getMessageIds`. The only initial visible message on each side was the `ChatE2ee` info message.
- `vcardContact` is populated only for a user-sent `Viewtype::Vcard` message (not SecureJoin). Live `makeVcard` -> file -> `copyToBlobDir` -> `sendMsg({viewtype:"Vcard", file, filename:"probe-contact.vcf"})` produced on the recipient: `viewType="Vcard"`, `fileMime="text/vcard"`, `downloadState="Done"`, `vcardContact={addr, displayName, color, key: <base64 string>, profileImage, timestamp}`. Source: `vcard_contacts()` only reads `Viewtype::Vcard` ([message.rs:699-710](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L699-L710)); JSON-RPC maps the first vCard into `vcardContact` ([message.rs:197-201](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L197-L201), [message.rs:270](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L270)).

## Durable scan

### `getChatlistEntries(accountId, flags, null, null)` observed

Live Bob profile with saved-messages chat `10`, device chat `11`, 1:1 chat `12`, group chat `13` (all real IDs `> 9`):

| State of chat 12 | flags `0` | flags `1` (`ARCHIVED_ONLY`) | flags `2` (`NO_SPECIALS`) | flags `3` (`ARCHIVED_ONLY|NO_SPECIALS`) |
| --- | --- | --- | --- | --- |
| Normal | `[12,13,11,10]` | `[]` | `[12,13,11,10]` | `[]` |
| Muted forever | `[12,13,11,10]` | `[]` | `[12,13,11,10]` | `[]` |
| Muted + archived | `[6,13,11,10]` | `[12]` | `[13,11,10]` | `[12]` |
| Restored normal | `[12,13,11,10]` | `[]` | `[12,13,11,10]` | `[]` |
| New contact request `14` (unarchived) | `[14,13,11,10]` | `[]` | `[14,13,11,10]` | `[]` |

Conclusions:

- **Muted chats are included** in normal chatlist flags 0/2; `isMuted` is a field on `getFullChatById`, not a filter.
- **Archived chats are excluded** from flags 0/2 and returned by flags 1/3. Flags 3 behaves like flags 1 (the archived branch ignores `NO_SPECIALS`; source [chatlist.rs:152-177](https://github.com/chatmail/core/blob/v2.73.0/src/chatlist.rs#L152-L177)).
- Flags 0 inserts pseudo entry `6` (`DC_CHAT_ID_ARCHIVED_LINK`) when any archived chat exists; flags 2 suppresses it ([chatlist.rs:267-272](https://github.com/chatmail/core/blob/v2.73.0/src/chatlist.rs#L267-L272)). Flags 4 can add `7` (`DC_CHAT_ID_ALLDONE_HINT`); do not use flags 4 in a full scan.
- **Contact requests** (`blocked=2`) are included in flags 0/2 because the normal query allows `(blocked=0 OR blocked=2)` ([chatlist.rs:252-265](https://github.com/chatmail/core/blob/v2.73.0/src/chatlist.rs#L252-L265)); `getFullChatById` exposes `isContactRequest=true` and `canSend=false` until accepted.
- **Blocked chats** (`blocked=1`) are excluded by all branches (`c.blocked!=1` / `blocked=0 OR blocked=2`) and cannot be enumerated through `getChatlistEntries`; this is a documented gap for "all chats" via public RPC.
- Saved messages (`isSelfTalk=true`, id 10) and device messages (`isDeviceChat=true`, id 11) are included because they are real rows with `c.id>9`; the pseudo IDs `6`/`7` must be filtered (`id > C.DC_CHAT_ID_LAST_SPECIAL` = `id > 9`).
- Flags 8 (`FOR_FORWARDING`) sorts Saved messages first and hides device chat/contact requests/incoming broadcasts ([chatlist.rs:76-78](https://github.com/chatmail/core/blob/v2.73.0/src/chatlist.rs#L76-L78)); never use it for scanning.
- `query_contact_id` branch includes archived chats (`ORDER BY c.archived DESC`) for a given contact ([chatlist.rs:138-151](https://github.com/chatmail/core/blob/v2.73.0/src/chatlist.rs#L138-L151)), but requires a contact id and is not a global enumeration.
- JSON-RPC `getChatlistEntries` simply calls `Chatlist::try_load` with `list_flags.unwrap_or(0)` and iterates chat IDs ([api.rs:718-738](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L718-L738)); flags constants are in generated `C` (`DC_GCL_ARCHIVED_ONLY=1`, `DC_GCL_NO_SPECIALS=2`, `DC_GCL_ADD_ALLDONE_HINT=4`, `DC_GCL_FOR_FORWARDING=8`).

### `getMessageIds(accountId, chatId, infoOnly, addDaymarker)`

- `infoOnly` is deprecated and ignored (`_info_only` parameter) in 2.73.0; pass `false`. `addDaymarker` inserts pseudo id `9` (`DC_MSG_ID_DAYMARKER`) between days; pass `false` to keep raw message IDs and avoid collision with special ids ([api.rs:1284-1307](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1284-L1307)).
- It queries `msgs WHERE chat_id=? AND hidden=0`, then returns IDs sorted by `(timestamp, id)` oldest first ([chat.rs:2863-2921](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2863-L2921)). Consequences:
  - Drafts (`OutDraft=19`, `hidden=1`), hidden edit requests, multi-device sync/hidden system messages and other hidden rows are **not returned**; there is no public RPC to enumerate hidden messages or the trash.
  - Visible info messages (e.g. `ChatE2ee`, `GroupNameChanged`) are returned (observed).
  - Failed outgoing messages are returned once visible (`MsgFailed` draft became visible at id 32 and included in `getMessageIds`).
  - Order is timestamp-first, not ID order; do not re-sort or assume monotonic IDs.
  - Deleted messages moved to trash (`chat_id=3`) are not returned for the original chat; `getExistingMsgIds` can verify whether IDs still exist ([api.rs:1309-1324](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1309-L1324)).

### Bounded full scan (recommended)

```js
const unarchived = await rpc.getChatlistEntries(accountId, 2, null, null); // NO_SPECIALS
const archived   = await rpc.getChatlistEntries(accountId, 1, null, null); // ARCHIVED_ONLY
const chatIds = [...new Set([...unarchived, ...archived])]
  .filter((id) => id > C.DC_CHAT_ID_LAST_SPECIAL) // drop 6/7 pseudo entries
  .sort((a, b) => a - b);

const chats = [];
for (const chatId of chatIds) {
  const full = await rpc.getFullChatById(accountId, chatId);
  const messageIds = await rpc.getMessageIds(accountId, chatId, false, false);
  chats.push({ chatId, full, messageIds });
}
```

Why this is bounded and complete for non-blocked chats:

- Union of flags 2 and 1 covers every non-blocked chat exactly once (muted, contact request, archived, saved-messages, device); flags 2 avoids the `6` pseudo entry from flags 0, and the `id > 9` filter also drops `7`.
- One `getFullChatById` per chat gives `archived`, `isMuted`, `isContactRequest`, `canSend`, `contactIds`, `freshMessageCounter`; one `getMessageIds(..., false, false)` gives all visible message IDs in that chat.
- The live probe confirmed this scan while chat 12 was muted+archived (it appeared with `archived=true, isMuted=true`) and while contact request chat 14 existed (`isContactRequest=true`), and matched the union exactly (`expectedChatIds === scannedChatIds`).

Worst-case cost notes:

- RPC calls: 2 chatlist calls + 2 calls per chat (`getFullChatById` + `getMessageIds`) = `2 + 2C`; live example `C=4` chats -> 10 calls and 13 IDs total.
- Payload/time is linear in `C + M` visible messages (`getMessageIds` returns the whole per-chat ID array; no pagination, no `since`, no server-side cursor). For a very large archive, memory and JSON-RPC serialization of all IDs in one response can be significant; process one chat at a time and avoid retaining all `Message` objects.
- Each `getMessage`/`getMessages` fetch loads full message rows on demand; do not fetch all message bodies unless needed. `getChatlistEntries` itself loads all chat rows and sorts; it is O(C) plus a subquery for last visible message per chat.
- `getMessageIds` silently omits hidden rows and `getChatlistEntries` silently omits blocked chats, so this scan cannot be used to audit hidden/draft/sync messages or blocked chats. There is no RPC that lists all chat IDs by ID range or all blocked chats.

### Reconciliation recommendation

1. Treat the bounded scan as the authoritative snapshot. Persist per-account `(chatId, messageId)` state plus message fields needed by the agent (`text`, `fromId`, `timestamp`, `isEdited`, `viewType`, `downloadState`, `parentId`, `quote`, `isInfo`, `systemMessageType`, `infoContactId`, state).
2. Use events for incremental updates, but re-read via `getMessage`/`getFullChatById` instead of trusting event payloads alone:
   - `IncomingMsg {chatId,msgId}` -> fetch `getMessage`; also consider chat updated. Do **not** expect a paired `MsgsChanged`.
   - `MsgsChanged {chatId,msgId}` -> if `msgId > 0` fetch that message (text edits, download state transitions, local info, second contact-request message); if `msgId === 0`/`chatId === 0` re-scan the affected chat(s) or all chats (archive/visibility emits `{0,0}`).
   - `IncomingMsgBunch` -> end-of-IMAP-batch marker; useful to coalesce work/notifications, not to identify a message. It can fire for a batch with no `IncomingMsg` (e.g. edit, download, SecureJoin cleanup).
   - `ChatModified {chatId}` -> re-fetch `getFullChatById` (mute, accept, group changes, SecureJoin); note archive changes do **not** send `ChatModified`.
   - `MsgDelivered {chatId,msgId}` -> sender-side SMTP acceptance only; re-fetch state (`26`). For large split messages wait for `MsgDelivered` on the original ID after both SMTP jobs.
   - `MsgFailed {chatId,msgId}` -> re-fetch message and `getMessageInfoObject`; surface `Message.error`.
   - `ContactsChanged {contactId?}` -> refresh contact cache for `contactId`, or all contacts when `null`.
   - `ConfigureProgress` -> configure/setup UI only; `progress=1000` success, `0` error with `comment`.
3. Periodic reconciliation: run the bounded scan on startup and on demand; for each chat compare `getMessageIds` against the stored set (add/remove) and re-fetch messages whose `state`/`isEdited`/`downloadState` may have changed. Because hidden messages are not enumerated, do not use the scan to detect drafts/deletes of hidden rows; rely on events (`MsgDeleted`) and direct error handling for drafts.
4. For native replies, match `quote.kind === "WithMessage"` and `quote.messageId` for UI/reply context; treat `parentId` as a local thread pointer that may be set for ordinary follow-ups (automatic `In-Reply-To`) and may be `null` if the parent is absent/trashed. `parentId` is a local DB id, not portable across profiles.
5. Do not use `IncomingMsg` alone as "a new message exists": a fresh inbound message with empty text, a pre-message when `bot=1`, an old contact request follow-up, and hidden/system updates can emit `MsgsChanged` instead; the authoritative check is always `getMessage`/`getMessageIds`.

## Outbound methods and state mapping

| Method | Observed return/fields | Notes |
| --- | --- | --- |
| `sendMsg(accountId, chatId, MessageData)` | returns local `msgId` (u32) | MessageData fields are all required in JSON: `text, html, viewtype, file, filename, location, overrideSenderName, quotedMessageId, quotedText`. Returned ID equals `getMessage().id`. Emits `MsgsChanged` synchronously before return ([chat.rs:2402-2431](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2402-L2431)). |
| `sendMsg({text})` | immediate `state=20`, `error=null`, `fromId=1`, `viewType="Text"`, `downloadState="Done"` | After `MsgDelivered`: `state=26`, `error=null`. `MsgDelivered` follows `SmtpMessageSent` and `ChatlistItemChanged`. |
| `sendMsg({quotedMessageId})` | `parentId` and `quote.kind="WithMessage"` on sender immediately; on recipient after receive `parentId` is the recipient's local parent ID and `quote.messageId` is that same local ID | `quote.chatId` is recipient's chat id; `quote.text`, `authorDisplayName`, `authorDisplayColor`, `viewType`, `image`, `isForwarded` populated. Source maps `parent()` and `quoted_message()` ([message.rs:1302-1321](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1302-L1321), [message.rs:150-183](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L150-L183)). If parent is missing, `quote.kind` falls back to `"JustText"` with `text` only. |
| `sendMsg({file, filename})` after `copyToBlobDir` | local `file` path inside blob dir, `viewType="File"` (or detected), `fileBytes`, `fileName` preserved, `fileMime`; recipient gets its own blob path | `copyToBlobDir` returns `<blobDir>/<hash>.<ext>`; pre-copy hashing deduplicates by content. Sending a path outside blob dir copies it; passing a blob path avoids extra copy ([`src/message.rs` set_file_and_deduplicate](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1108-L1143)). |
| `sendEditRequest(accountId, msgId, newText)` | returns null; original message id unchanged | Updates original text and `isEdited=true` immediately on sender; sends hidden edit message with new ID; recipient gets `MsgsChanged` for original id. |
| `miscSetDraft` / `getDraft` / `miscSendDraft` | draft `state=19`; send returns/error | `getDraft` returns `Message` with `state=19` (OutDraft), `id`, `file`. Deleting the draft blob before `miscSendDraft` produced `MsgFailed` and `state=24` with `error` (see below). |
| `downloadFullMessage(accountId, msgId)` | returns null, transitions `Available`/`Failure` -> `InProgress`; done state later `Done` | Emits `MsgsChanged` for InProgress and Done ([download.rs:63-121](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L63-L121)). On `Done`/`Undecipherable` rejects `"Nothing to download."`; on `InProgress` rejects `"Download already in progress."`. |
| `isSendingFinished()` | boolean | False while the outgoing queue in that account-manager process is non-empty (observed while `stopIo` pending); true after delivered queue drained and after a failed send. It is a process/global queue check, not a per-message state API. |
| `stopIo` / `startIo` | null | With IO stopped, `sendMsg` succeeds and enqueues with `state=20`, `error=null`; no `MsgDelivered`/B receive; `isSendingFinished()=false`. `startIo` emits `SmtpMessageSent` then `MsgDelivered` and state becomes `26`. |

### Native reply resolution summary

- Core sets `Message.in_reply_to` from `quotedMessageId` ([message.rs:1262-1294](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1262-L1294)) and serializes it as `In-Reply-To`.
- JSON-RPC `parentId` is `message.parent(context)` = lookup of the `In-Reply-To` Message-ID in the local DB; it is local and optional ([message.rs:1309-1321](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1302-L1321), [message.rs:150](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L150)).
- JSON-RPC `quote` is present only when `Param::Quote` (quoted text) is set; it calls `quoted_message()` = `parent()` only if `Param::Quote` exists and not forwarded; otherwise `JustText` ([message.rs:1302-1321](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1302-L1321)).
- Even without `quotedMessageId`, core sets `In-Reply-To` to the latest non-hidden, non-info, fully downloaded message in the chat at send time ([chat.rs:1622-1646](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L1622-L1646), parent query [chat.rs:1025-1052](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L1025-L1052)). That is why a plain follow-up got `parentId` set but `quote=null`. Live: quote parent was local `18` on Alice and local `19` on Bob; plain follow-up parent was `19` on Alice and `20` on Bob.

### `MsgFailed` and error field

Observed injected failure: `miscSetDraft` with a file blob, then remove the draft blob, then `miscSendDraft`:

- RPC rejected: `Failed to create send jobs: failed to get .../blob size in bytes: No such file or directory (os error 2)`.
- Event: `MsgFailed {chatId, msgId}` synchronously (`msgId` = draft id).
- After restoring the file so `getMessage` can stat it: `state=24` (`OutFailed`), `error="failed to get ... size in bytes"`, `fromId=1`, `viewType="File"`, `fileBytes=1234`; `getMessageInfoObject.error` matches `Message.error`; no `MsgDelivered`; `isSendingFinished()=true`.
- Production triggers for `set_msg_failed`:
  - local MIME/render failure in `create_send_msg_jobs` / `render_mime_message_and_pre_message` ([chat.rs:2631-2640](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2631-L2640) / [chat.rs:2662-2679](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2662-L2679));
  - forced unencrypted send to an encrypted chat ([chat.rs:2677-2679](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2677-L2679));
  - permanent SMTP 5xx error ([smtp.rs:310-350](https://github.com/chatmail/core/blob/v2.73.0/src/smtp.rs#L310-L350), [smtp.rs:405-419](https://github.com/chatmail/core/blob/v2.73.0/src/smtp.rs#L405-L419));
  - retry counter > 6 ([smtp.rs:489-500](https://github.com/chatmail/core/blob/v2.73.0/src/smtp.rs#L489-L500)).
- Transient/unreachable network: `stopIo` kept `state=20`, `error=null`; core treats connection failures as retry/pending, not `OutFailed`. A message sent to a nonexistent recipient on the relay was accepted by SMTP (`MsgDelivered`, no `MsgFailed`/bounce observed within the probe window).

## Core config relevant to automatic download

Observed on fresh configured profiles via `batchGetConfig` and `getInfo`:

| Key | Observed default | Meaning / source | Safe configuration |
| --- | --- | --- | --- |
| `download_limit` | `"0"` (also `getInfo().download_limit="0"`) | Max size in **bytes** of automatically downloaded Post-Messages/attachments; `0` = no limit; changes only affect future messages ([config.rs:383-396](https://github.com/chatmail/core/blob/v2.73.0/src/config.rs#L383-L396), [context.rs:900-905](https://github.com/chatmail/core/blob/v2.73.0/src/context.rs#L900-L905)). | Read with `getConfig(accountId, "download_limit")` / `getInfo(accountId).download_limit`; set with `setConfig(accountId, "download_limit", String(bytes))` (e.g. `"100000"`); `"0"` disables the limit. Use a non-negative decimal integer string. Validate before setting; restore `"0"` when done. |
| `media_quality` | `"0"` (Balanced; `1` = Worse) | Media encoding quality, not a download size gate ([config.rs](https://github.com/chatmail/core/blob/v2.73.0/src/config.rs#L188-L193)). | Optional; not needed for download policy. |
| `delete_device_after` | `"0"` | Local auto-deletion timer in seconds; `0` = never ([config.rs](https://github.com/chatmail/core/blob/v2.73.0/src/config.rs#L195-L201)). | Leave `"0"` unless retention policy is intentional. |
| `mdns_enabled` | `"1"` | Read-receipt/MDN behavior (`should_request_mdns`) | Usually leave default; MDNs are distinct from `MsgDelivered`/state 26. |
| `bcc_self` | `"0"` | Multi-device self-copy switch | Leave unless multi-device sync configured. |
| `sync_msgs` | `"1"` | Multi-device sync messages | Leave default for normal clients. |
| `bot` | `"0"` | Bot mode; affects pre-message `IncomingMsg` suppression and how Post-Messages are queued (bot fetches Post-Messages immediately if within limit, otherwise non-bot queues `download_later` after small messages) ([imap.rs:661-690](https://github.com/chatmail/core/blob/v2.73.0/src/imap.rs#L661-L690)). | Set `"1"` only when implementing bot behavior intentionally. |
| `displayname` | `null`/unset (set by probe to `probe-alice`/`probe-bob`) | Profile display name | `setConfig("displayname", "...")`. |

How automatic download actually works in 2.73.0 ([imap.rs:585-588](https://github.com/chatmail/core/blob/v2.73.0/src/imap.rs#L585-L588), [imap.rs:661-690](https://github.com/chatmail/core/blob/v2.73.0/src/imap.rs#L661-L690)):

- Pre-Message is small and always fetched; its `Message` has `downloadState="Available"`, `file=null`, `fileBytes` = attachment size; Post-Message carries the attachment and has the `Chat-Is-Post-Message` header.
- Post-Message: if `bot=1` and size <= limit (or limit 0), fetch immediately in the same batch; otherwise if size <= limit (or limit 0) it goes to `download_later` and is fetched after small messages; if size > limit it is **not** queued automatically and the message stays `Available` until `downloadFullMessage`.
- Non-Post-Message (ordinary text, quotes, small messages): if size > limit it goes to `download_later` and is still fetched later (`Other messages are always auto-downloaded`, config.rs comment). `download_limit` therefore primarily gates large Post-Message attachments, not text.
- `download_limit` is read from config at fetch time; changes only affect future messages (per config doc). No dedicated RPC method exists; use the documented string config key. Live proof: `setConfig("download_limit","1000")` -> 200000-byte attachment stayed `Available`; `downloadFullMessage` then succeeded; `getConfig` returned `"1000"` and restored `"0"`.

## Source references (immutable tag links)

- Config: [`src/config.rs` DownloadLimit](https://github.com/chatmail/core/blob/v2.73.0/src/config.rs#L383-L396), [`src/context.rs` getInfo download_limit](https://github.com/chatmail/core/blob/v2.73.0/src/context.rs#L900-L905), [`src/imap.rs` prefetch/download_limit](https://github.com/chatmail/core/blob/v2.73.0/src/imap.rs#L580-L694), [`src/imap.rs` IncomingMsgBunch](https://github.com/chatmail/core/blob/v2.73.0/src/imap.rs#L761-L767)
- Download states: [`src/download.rs` enum](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L20-L59), [`download_full`/`update_download_state`](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L61-L121), [failure handling](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L312-L334)
- Chatlist/scan: [`src/chatlist.rs` flags and SQL](https://github.com/chatmail/core/blob/v2.73.0/src/chatlist.rs#L62-L105), [archived/normal/blocked SQL](https://github.com/chatmail/core/blob/v2.73.0/src/chatlist.rs#L138-L275), [`src/chat.rs` get_chat_msgs_ext](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2863-L2921), [`deltachat-jsonrpc/src/api.rs` get_chatlist_entries](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L718-L738), [get_message_ids](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1284-L1307)
- Events/receive: [`deltachat-jsonrpc/src/api/types/events.rs`](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L80-L348), [`src/receive_imf.rs` important/old contact request](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L580-L590), [message event emission](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L846-L871), [`src/chat.rs` emit_msg_event](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L622-L632), [`src/message.rs` set_delivered](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L147-L172), [set_msg_failed](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L2001-L2033)
- Messages/threading/edits: [`deltachat-jsonrpc/src/api/types/message.rs` MessageObject](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L34-L111), [parent/quote mapping](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L145-L210), [`src/message.rs` parent/quoted_message/originalMsgId](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1302-L1335), [MessageState enum](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1408-L1453), [`src/chat.rs` automatic In-Reply-To](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L1622-L1668), [parent query](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L1025-L1052), [send_edit_request](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2755-L2808), [`src/receive_imf.rs` edit handling](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L2039-L2078)
- Contacts/chat state: [`src/contact.rs` delete](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L1400-L1424), [update_last_seen](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L1858-L1884), [`src/chat.rs` accept](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L440-L466), [mute](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L3814-L3844), [visibility/archive](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L520-L568)
- SecureJoin/vCard: [`src/securejoin.rs` inviter progress](https://github.com/chatmail/core/blob/v2.73.0/src/securejoin.rs#L38-L52), [joiner/confirm steps](https://github.com/chatmail/core/blob/v2.73.0/src/securejoin.rs#L640-L704), [`src/securejoin/bob.rs` progress enum and ChatModified](https://github.com/chatmail/core/blob/v2.73.0/src/securejoin/bob.rs#L280-L310), [`src/message.rs` vcard_contacts](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L699-L710)
- Configure: [`src/configure.rs` progress emission](https://github.com/chatmail/core/blob/v2.73.0/src/configure.rs#L55-L66), [success/error progress](https://github.com/chatmail/core/blob/v2.73.0/src/configure.rs#L127-L144), [`src/qr.rs` DCACCOUNT /new request](https://github.com/chatmail/core/blob/v2.73.0/src/qr.rs#L762-L805)

## Gaps and untested items

- `DownloadState.Failure` and `Undecipherable` were not triggered live; they require a missing server Post-Message or undecipherable ciphertext. Values and transition paths are source-backed.
- `ConfigureProgress` failure (`progress=0` with `comment`) was not exercised live; success path values are observed.
- `MsgFailed` from permanent SMTP 5xx or retry exhaustion was not triggered live (relay accepted a nonexistent recipient and no async bounce arrived in the probe window; retry exhaustion takes multiple exponential backoff intervals). The event/state/error mapping was exercised with a deterministic local render failure (removed draft blob).
- `blocked=1` chats are excluded from `getChatlistEntries`; no public RPC scan was found to enumerate them. Hidden rows (`hidden=1`) are excluded from `getMessageIds`; drafts and hidden sync/edit/system messages cannot be enumerated by scan.
- `getChatlistEntries` with `query_contact_id` was source-reviewed only; not live-tested.
- `OutMdnRcvd` (28), `MsgRead`, `MsgReadCountChanged`, MDN behavior, and `originalMsgId`/`savedMessageId` Saved-Messages semantics were not live-tested; source-backed only.
- The live transport used SMTP 587 STARTTLS because outbound 465 timed out here; `--qr` / `addTransportFromQr` and port 465 were not exercised in this environment.
- Offline `addPseudoTransport` fallback can prove config defaults and chatlist flags/mute/archive/scan formula on a local keyless chat, but cannot produce incoming events, SecureJoin handshakes, delivery/failure events, or partial downloads; it reports those claims UNTESTED with the reason. It also shows `sendMsg` to a keyless chat fails locally (`key is missing`) rather than emitting `MsgFailed`.
