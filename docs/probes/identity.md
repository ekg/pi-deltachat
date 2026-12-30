# Delta Chat 2.73.0 identity-boundary probe

Empirical record of what identifies a contact in `@deltachat/jsonrpc-client` / `@deltachat/stdio-rpc-server` 2.73.0 against Delta Chat core `v2.73.0`: which identifiers are portable across databases, which are per-database row ids, which are localized display text, and which RPC calls and fields can therefore carry a key-bound contact reference.

Short answer: the only stable, portable contact identity reachable over JSON-RPC is the **OpenPGP v4 public-key fingerprint (40 upper-case hex characters)**, and the RPC surface exposes it only indirectly — through a contact's vCard public key (`makeVcard` → `KEY:`), through the SecureJoin QR (`getChatSecurejoinQrCode` → `#<fingerprint>`), through `checkQr()` (grouped display form), and inside the localized text of `getContactEncryptionInfo()`. Contact ids, chat ids and message ids are per-database row ids; display name, auth name and e-mail address are all mutable metadata.

## How the evidence was produced

```sh
node probes/identity-probe.mjs                        # offline checks + live SecureJoin over nine.testrun.org
DC_PROBE_OFFLINE=1 node probes/identity-probe.mjs     # local keys only, no network
DC_TEST_RELAY=example.org node probes/identity-probe.mjs
DC_PROBE_STRANGER=0 node probes/identity-probe.mjs    # skip the optional 3rd (unknown sender) account
DC_PROBE_KEEP=1 node probes/identity-probe.mjs        # keep the temp account dir for inspection
```

The probe starts one `deltachat-rpc-server` over `startDeltaChat()` in a fresh directory under `os.tmpdir()`, prints one PASS/FAIL/SKIP line per claim, then one JSON document, removes every account it created, closes the server and deletes the temp dir. Exit code is 1 if any executed claim FAILs. It needs no secrets: live accounts are created anonymously from the relay's `dcaccount:` QR (`addTransportFromQr(accountId, "dcaccount:https://<relay>/new")`), and addresses, invite links, invite numbers and auth codes are redacted in the output.

Two runs back the claims below:

| Run | Command | Result |
| --- | --- | --- |
| offline (2026-12-30, Node v25.4.0) | `DC_PROBE_OFFLINE=1 node probes/identity-probe.mjs` | **15 PASS / 0 FAIL / 1 SKIP**, exit 0 |
| live acceptance (2026-12-30, Node v25.4.0, relay `nine.testrun.org`) | `node probes/identity-probe.mjs` | **22 PASS / 0 FAIL** through `ID-22`; the run was terminated during the optional 3rd-account phase, so `ID-23`/`ID-24` were not asserted by that run (see [Unknown sender](#unknown-sender-contact-request)) |

Offline accounts use `addPseudoTransport(accountId, "<name>@offline.test")`, which only inserts a transport row with empty server lists ([transport.rs:700](https://github.com/chatmail/core/blob/v2.73.0/src/transport.rs#L700-L714)): such accounts are configured and own real keys, but no message is ever delivered. Everything about key identity, vCard import and local quoting is therefore testable offline; the SecureJoin handshake itself needs a real relay.

## Pinned versions

| Component | Version | Evidence |
| --- | --- | --- |
| `@deltachat/jsonrpc-client` | 2.73.0 | `node_modules/@deltachat/jsonrpc-client/package.json` |
| `@deltachat/stdio-rpc-server` | 2.73.0 | `node_modules/@deltachat/stdio-rpc-server/package.json` |
| `deltachat-rpc-server` prebuild (linux-x64) | 2.73.0 | optional dependency resolved by `getRPCServerPath()` |
| Delta Chat core | `v2.73.0` | `getSystemInfo().deltachat_core_version` |
| SQLite | 3.54.1 | `getSystemInfo().sqlite_version` |
| account database schema | `database_version` `173` | `getInfo(accountId)` |
| Source snapshot | [`chatmail/core` tag `v2.73.0`](https://github.com/chatmail/core/tree/v2.73.0) | immutable links below; every file cited was diffed against the tag (`md5`) before citing |

## Claim summary

| Claim | Status | Key observed fact |
| --- | --- | --- |
| `ID-01` versions pinned to 2.73.0 | PASS | core `v2.73.0`, client/server 2.73.0 |
| `ID-02` own fingerprint from `makeVcard(self)` == fragment in own SecureJoin QR | PASS | 40 upper-case hex, identical in both places |
| `ID-03` `checkQr()` fingerprint normalizes to the inviter's key fingerprint | PASS | returns grouped display text (`XXXX XXXX …`, newline after 20 chars) |
| `ID-04` `Contact` object has no fingerprint/key field | PASS | fields: `address, authName, color, displayName, freshness, id, isBlocked, isBot, lastSeen, name, profileImage, status` |
| `ID-05` `getInfo()` has no per-contact identity | PASS | 52 keys, only counters `private_key_count`/`public_key_count` |
| `ID-06` same key + new address → same contact id | PASS | contact id stays `10`, `address` updated |
| `ID-07` different key + same address → second contact id | PASS | ids `10` and `11` share `carol-relay2@…`; `lookupContactIdByAddr` returns one of them |
| `ID-08` identical display names stay distinct contacts | PASS | both `displayName="Operator Alpha"`, ids `10`/`11`, different fingerprints |
| `ID-09` importing own vCard resolves to `ContactId::SELF` | PASS | returns `1` |
| `ID-10` `createContact()` makes a keyless address contact | PASS | vCard has no `KEY:`, `getContactEncryptionInfo` → `"No encryption."`, send fails `Cannot send to Chat#10: key is missing` |
| `ID-11` contact ids are per-database row ids | PASS | both databases used `10` for *different* peers |
| `ID-12` fingerprint is portable across databases | PASS | fingerprint from peer's vCard in another DB == peer's own fingerprint |
| `ID-13` message quote carries only a display name | PASS | `quote.kind="WithMessage"`, `authorDisplayName`/`authorDisplayColor` only |
| `ID-14` forward drops the original sender | PASS | `isForwarded=true`, `fromId=1` (SELF) |
| `ID-15` `getContactEncryptionInfo()` contains both fingerprints as localized text | PASS | peer + own fingerprint, `Me:`/`Relays:` labels are stock strings |
| `ID-16` chatmail accounts configured from the account QR | PASS | `configureMs ≈ 70.5 s` per account |
| `ID-17` `checkQr()` yields the inviter's fingerprint before any message flows | PASS | `kind="askVerifyContact"`, normalized fingerprint == inviter's key |
| `ID-18` SecureJoin handshake completes | PASS | `secureJoin` returned in `1 ms`, both contacts present after `1505 ms` |
| `ID-19` cross-database key identity after SecureJoin | PASS | joiner's vCard for inviter → same fingerprint; and vice versa |
| `ID-20` contact ids differ per database for the same peer | PASS | bob's id for alice `10`, alice's id for bob `11` |
| `ID-21` inbound message names the sender only by local id + auth name | PASS | `fromId=10`, `authName="Probe alice"`, fingerprint only via vCard/encinfo |
| `ID-22` relay addresses come from the key | PASS | `Relays:` section in encryption info, taken from the key notation |
| `ID-23` unknown sender creates a keyed contact request | OBSERVED, not asserted in the acceptance run | see [Unknown sender](#unknown-sender-contact-request) |
| `ID-24` quote/forward of an unknown sender's message | OBSERVED offline for quote/forward, live for the request | probe asserts it; acceptance run stopped before it |

## The portable identity: OpenPGP v4 fingerprint

Core stores a contact's key fingerprint as upper-case hex in `contacts.fingerprint` ([migrations.rs:43](https://github.com/chatmail/core/blob/v2.73.0/src/sql/migrations.rs#L43-L49)) and the keys themselves in `public_keys.fingerprint TEXT NOT NULL UNIQUE` ([migrations.rs:51-56](https://github.com/chatmail/core/blob/v2.73.0/src/sql/migrations.rs#L51-L56)). The value is `Fingerprint::hex()` = `hex::encode_upper` of the rPGP fingerprint bytes ([key.rs:568-601](https://github.com/chatmail/core/blob/v2.73.0/src/key.rs#L568-L601)).

It can be reproduced from the public key a contact's vCard carries. The vCard `KEY:` value is a `data:application/pgp-keys;base64,` URI wrapping the **binary** key (`minimize_autocrypt_certificate(&k).to_base64()`, [contact.rs:307-344](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L307-L344)), whose first packet is an RFC 4880 v4 public-key packet:

```js
// RFC 4880 §12.2 — SHA-1 over 0x99 || 16-bit packet length || packet body
const hash = createHash("sha1");
hash.update(Buffer.from([0x99, (body.length >> 8) & 0xff, body.length & 0xff]));
hash.update(body);
const fingerprint = hash.digest("hex").toUpperCase(); // 40 hex chars
```

`probes/identity-probe.mjs` computes this and compares it with Core's own fingerprint in four places (own key vs own QR `ID-02`, invite scan `ID-03`, cross-database after SecureJoin `ID-19`, stranger's incoming key `ID-23`). All four match, and keys generated by core 2.73 are v4 (observed packet version byte `4`), so the standard SHA-1 fingerprint — not a custom construction — is the identity.

### RPC paths that expose it

| RPC call | Field / carrier | Format | Machine-usable? | Notes |
| --- | --- | --- | --- | --- |
| `makeVcard(accountId, [contactId])` | `KEY:data:application/pgp-keys;base64,…` | base64 of binary OpenPGP key → local SHA-1 → 40 hex | **yes** (recommended) | works for SELF (`[1]`) and any contact id; empty for keyless address contacts |
| `getChatSecurejoinQrCode(accountId, chatId\|null)` | URL fragment `https://i.delta.chat/#<FPR>&v=3&…` | compact 40-char upper-case hex | yes | fingerprint is always **self**, generated by `get_securejoin_qr()` ([securejoin.rs:74-135](https://github.com/chatmail/core/blob/v2.73.0/src/securejoin.rs#L74-L135)); `chatId` must be a group/out-broadcast, not a 1:1 chat |
| `checkQr(accountId, qrContent)` | `fingerprint` on `askVerifyContact`, `askVerifyGroup`, `askJoinBroadcast`, `withdrawVerify*`, `reviveVerify*` | **human-readable**: hex groups of 4, newline after 20 chars | after normalization (strip non-hex, upper-case) | the JSON string is `fingerprint.human_readable()` ([types/qr.rs:205-222](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/qr.rs#L205-L222)); only for QR content, i.e. not for arbitrary contacts |
| `getContactEncryptionInfo(accountId, contactId)` | inside the returned text | human-readable, grouped | fragile | localized labels (`Me:`, `Fingerprints:`, `Relays:`), contains **both** fingerprints; it is display text, not an API ([contact.rs:1350-1393](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L1350-L1393)) |
| `parseVcard(path)` | `key` field per contact | base64 of binary OpenPGP key | yes, after local SHA-1 | returns `{addr, displayName, key, profileImage, color, timestamp}`; the fingerprint is computed internally for `color` but not returned ([types/contact.rs:80-114](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/contact.rs#L80-L114)) |

### Sample output (offline run, redacted)

```text
PASS ID-02 self fingerprint from makeVcard(self) equals the fingerprint in the own SecureJoin QR
     :: {"vcardFingerprint":"C0ECCEEAAF76A294D4C3359D7B8BA921DDC8E8B1",
         "qrFragmentFingerprint":"C0ECCEEAAF76A294D4C3359D7B8BA921DDC8E8B1"}
PASS ID-03 checkQr() fingerprint normalizes to the inviter's key fingerprint (grouped display form)
     :: {"raw":"C0EC CEEA AF76 A294 D4C3\n359D 7B8B A921 DDC8 E8B1",
         "normalized":"C0ECCEEAAF76A294D4C3359D7B8BA921DDC8E8B1",
         "selfScanKind":"withdrawVerifyContact","selfScanContactId":1}
```

```jsonc
// checkQr(bob, aliceInviteQr)  — invitenumber/authcode redacted
{
  "kind": "askVerifyContact",
  "contact_id": 10,
  "fingerprint": "4590 69AE 5824 84DD 1A7D\n3724 3C36 EB41 AA9F F80B",
  "is_v3": true,
  "invitenumber": "<redacted>",
  "authcode": "<redacted>"
}
// the invite itself, query values redacted, fingerprint kept
// https://i.delta.chat/#459069AE582484DD1A7D37243C36EB41AA9FF80B&v=3&i=<redacted>&s=<redacted>&a=<redacted>&n=<display-name>
```

Note that scanning your **own** invite QR returns `kind="withdrawVerifyContact"` with `contact_id=1` (SELF) — a self-scan is a "revoke own invite", not a contact — and that the live run above produced the same `checkQr()` shape with a different fingerprint.

## Not an identity: everything else the contact object offers

`getContact()`/`getContacts()` return exactly these fields ([types/contact.rs:33-77](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/contact.rs#L33-L77)):

| Field | Origin | Verdict |
| --- | --- | --- |
| `id` | local row id, 1 = SELF, 2 = INFO, 5 = DEVICE, ≤ 9 special, first real contact is 10 | **local** (row id, differs per database, `ID-11`, `ID-20`) |
| `address` | mutable; follows the key on vCard merge and comes from relay/key metadata | **not identity** (two contacts may share it, `ID-07`; it changes with the same key, `ID-06`) |
| `name` | local user edit (`changeContactName`) | **not identity** |
| `authName` | display name from the From header / vCard `FN` | **not identity** (`ID-08`: identical values on two contacts) |
| `displayName` | `name \|\| authName \|\| address` | **not identity** |
| `status`, `color`, `profileImage`, `lastSeen`, `freshness`, `isBlocked`, `isBot` | local/presentation | not identity |

There is **no** `fingerprint`, `key` or `verified` field on `Contact` (`ID-04`), and `getInfo()` has no per-contact identity at all — 52 keys, of which only `private_key_count`/`public_key_count` relate to keys (`ID-05`).

## Local vs portable identifiers

| Identifier | Scope | Evidence |
| --- | --- | --- |
| contact id | one account database (row id) | `ID-11`: both DBs used `10` for different peers; `ID-20`: live peers got `10` in bob's DB and `11` in alice's DB |
| chat id | one account database | live: `secureJoin` returned 1:1 chat id `12` in bob's database; chat ids are row ids with no cross-database meaning |
| message id | one account database | live: the same message was id `17` for the sender and id `12` for the recipient; quotes carry local `messageId` + `chatId` |
| `DC_CONTACT_ID_SELF` = 1 | every database | `ID-09`, self contact is always `1` |
| vCard public key fingerprint | **portable** | `ID-02`, `ID-12`, `ID-19`, `ID-23` |
| QR fragment fingerprint | portable, self only | `ID-02` |
| `checkQr().fingerprint` | portable after normalization | `ID-03`, `ID-17` |
| e-mail address | global-ish but mutable & non-unique | `ID-06`, `ID-07` |
| display/auth name | local & from headers | `ID-08` |

## Key-bound contact identity in Core

The database and Core agree that a contact **is** its key when a key is known:

- lookup by fingerprint: `SELECT … FROM contacts WHERE fingerprint=?1 AND (?1<>'' OR addr=?2 COLLATE NOCASE)` — with a non-empty fingerprint the address is ignored ([contact.rs:1043](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L1043-L1052) inside [`add_or_lookup_ext`](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L983-L1150));
- the e-mail address is updated when the same key appears with another address and the origin is at least as good ([contact.rs:1068-1071](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L1068-L1071)) → `ID-06`;
- a different key on an existing address inserts a **new** row → `ID-07` (observed ids `10` and `11` sharing one address);
- a fingerprint equal to the own key short-circuits to `ContactId::SELF` ([contact.rs:998-1006](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L998-L1006)) → `ID-09`;
- vCard import takes `Origin::CreateChat`, requires a key and derives the fingerprint from it ([contact.rs:436-467](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L436-L467));
- `is_key_contact()` is "has a non-empty fingerprint, or is SELF" ([contact.rs:1461-1476](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L1461-L1476)); the contact list hides keyless rows (`AND c.fingerprint<>''` in `Contact::get_all`, [contact.rs:1180-1195](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L1180-L1195)).

`lookupContactIdByAddr()` is explicitly **not** an identity lookup: its own doc comment calls it a "POTENTIAL SECURITY ISSUE" and advises representing contacts by ids ([contact.rs:888-905](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L888-L905), RPC wrapper [api.rs:1776-1784](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1776-L1784)). Empirically it returned one of two contacts sharing an address (`ID-07`), and `null` for a contact request (below).

## SecureJoin live evidence

```text
PASS ID-16 chatmail accounts configured from the account QR
     :: {"relay":"nine.testrun.org","configureMs":[70512,70503]}
PASS ID-17 checkQr() on the invite QR yields the inviter's key fingerprint before the handshake
     :: {"kind":"askVerifyContact","scanContactId":10}
PASS ID-18 SecureJoin handshake completes and both databases hold a contact for the peer
     :: {"joinCallMs":1,"handshakeMs":1505,"bobChatId":12}
PASS ID-19 after SecureJoin each side derives the same peer fingerprint from the peer's vCard key
     :: {"alice":true,"bob":true}
PASS ID-20 contact ids are local row ids: an id value from one database names a different peer in the other
     :: {"bobDbContactIdForAlice":10,"aliceDbContactIdForBob":11,"bobDbRowAtAliceId":null}
PASS ID-21 an incoming message identifies the sender only by a local contact id plus display/auth name
     :: {"fromId":10,"authName":"Probe alice"}
PASS ID-22 relay addresses are listed from the key (Relays:), so addresses are mutable key metadata
     :: {"relaysShown":true}
```

Observed sequence and timings (earlier exploratory live run, same code path):

1. `addAccount()` + `addTransportFromQr(accountId, "dcaccount:https://nine.testrun.org/new")` ⇒ configured in ≈ **70.5 s** per account (relay account creation + autoconfig + first login).
2. `getChatSecurejoinQrCode(alice, null)` ⇒ `https://i.delta.chat/#<FPR>&v=3&i=…&s=…&a=…&n=…`.
3. `checkQr(bob, qr)` ⇒ `askVerifyContact` with `contact_id` (a fresh contact row in bob's DB), `fingerprint`, `is_v3: true`. The joiner's contact row is created **from the QR**, before any message: the QR carries the inviter's key fingerprint and address ([qr.rs:424-600](https://github.com/chatmail/core/blob/v2.73.0/src/qr.rs#L424-L600)).
4. `secureJoin(bob, qr)` returned after **1–2 ms** (it only starts the handshake; see RPC doc "returns immediately and the handshake runs in background", [api.rs:839-848](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L839-L848)). The inviter's contact for the joiner appeared after **1.5–2.0 s**; the joiner's chat fills with `ChatE2ee` info messages (`fromId=2` = `DC_CONTACT_ID_INFO`) and `Establishing connection, please wait…`.
5. `makeVcard(bob, [aliceContactId])` → `KEY:` → SHA-1 equals alice's own `makeVcard(alice, [1])` fingerprint (and symmetrically for bob) — this is the identity proof across two databases.

Sample values after the handshake (redacted):

```jsonc
// alice's DB, contact for bob created by the handshake
{ "id": 11, "address": "65***@nine.testrun.org", "authName": "Probe Bob", "name": "",
  "displayName": "Probe Bob", "status": "", "isBlocked": false, "isBot": false,
  "lastSeen": 1798668057, "freshness": "RecentlySeen", "color": "#aa0093", "profileImage": null }

// getContactEncryptionInfo(bob, aliceContactId) — addresses masked, labels are stock strings
"Messages are end-to-end encrypted.\nFingerprints:\n\nProbe Alice:\n58D4 4193 2CED C6EC D986\n1C9E 1B1A 52B6 CC73 1CCE\n\nMe:\n9FED DDE0 4D0E 88A3 8A32\n3C6F 5A27 C439 E8A5 640B\n\nRelays:\n2k***@nine.testrun.org"
```

The `Relays:` list is read from a signature notation `relays@chatmail.at` inside the contact's key ([pgp.rs:723-747](https://github.com/chatmail/core/blob/v2.73.0/src/pgp.rs#L723-L747)), i.e. addresses are signed metadata *inside* the key identity — a contact can gain or lose relay addresses without changing its fingerprint. That is why the recommended reference is the fingerprint, not the address.

## Address, name and key collisions

| Case | Observed | Method |
| --- | --- | --- |
| same key, new address | same contact id (`10`), `address` updated, fingerprint unchanged | `importVcardContents` with the address rewritten (`ID-06`) |
| different key, same address | **two** contacts (`10`, `11`) with identical `address` | `importVcardContents` with another key on an existing address (`ID-07`) |
| identical display name on two contacts | two contacts, both `displayName="Operator Alpha"`, different fingerprints, different addresses | `ID-08`; the vCard `FN` lands in `authName` because import uses `Origin::CreateChat` |
| own key imported | resolves to `ContactId::SELF` (`1`), no new row | `ID-09` |
| keyless contact | `makeVcard` has no `KEY:`, `getContactEncryptionInfo` = `"No encryption."`, sending fails with `Cannot send to Chat#10: key is missing` | `ID-10` (`createContact`, deprecated 2026-12) |

## Unknown sender (contact request)

Observed in an exploratory live run (the same code the probe asserts in `ID-23`/`ID-24`; the acceptance run was terminated while creating the 3rd relay account, so these are recorded as observed, not as asserted by that run):

```text
bob chat from unknown sender after 1008 ms: {"id":12,"name":"Probe carol","isContactRequest":true,"chatType":"Single"}
bob lookupContactIdByAddr(carol) -> null
```

Flow: carol imports bob's vCard (she can message because she has its key), sends a message; bob's database creates a key-contact from the incoming Autocrypt key and a **contact request** chat (`isContactRequest: true`), the chat name being carol's `authName`. Because the new row's origin is `IncomingUnknownFrom` (0x10, [contact.rs:576-652](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L576-L652)) and `lookup_id_by_addr` requires `Origin::IncomingReplyTo` (0x100), the address lookup returns `null` even though a contact row exists — one more reason not to resolve identities by address. The sender's key is retrievable with `getChatContacts(bob, chatId)` → `makeVcard` → fingerprint, which matched carol's own fingerprint in the exploratory run.

Quote and forward behaviour (asserted offline as `ID-13`/`ID-14`, and re-asserted for the stranger in `ID-24`):

```jsonc
// reply quoting a message: identity is a display name only
{ "kind": "WithMessage", "messageId": 11, "chatId": 11,
  "authorDisplayName": "Me", "authorDisplayColor": "#c50000",
  "overrideSenderName": null, "image": null, "isForwarded": false, "viewType": "Text",
  "text": "operator message" }
// forwardMessages(...): the original sender is gone
{ "id": 13, "fromId": 1, "isForwarded": true, "quote": null }
```

`MessageQuote` is built from the *local* contact row of the quoted message ([types/message.rs:115-176](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L115-L176)): there is no author id, no address and no fingerprint in a quote, and when the quoted message is not in the database only `{kind:"JustText", text}` is returned. So a forwarded or quoted message can never carry a verifiable identity — the display name in a quote is attacker-controlled text.

## Gaps in the 2.73.0 RPC surface

| # | Gap | Consequence | Mitigation used in the recommendation |
| --- | --- | --- | --- |
| g1 | `Contact` has no `fingerprint`/`key` field (`ID-04`) | identity needs `makeVcard` + local SHA-1 | one `makeVcard` per resolved contact, cached |
| g2 | no lookup-by-fingerprint RPC | finding a contact for a known key means enumerating `getContactIds`/`getContacts` and hashing each | keep our own binding table, enumerate only on miss |
| g3 | `checkQr().fingerprint` is human-readable grouped text (`ID-03`) and only exists for QR content | must normalize (`/[^0-9a-fA-F]/g` + upper-case); cannot be used for arbitrary contacts | normalize and compare against the 40-hex form |
| g4 | `getContactEncryptionInfo()` is localized display text containing both fingerprints | unsafe as an API; label parsing breaks per locale | use only for human display / out-of-band comparison |
| g5 | quotes and forwards carry no identity at all (`ID-13`, `ID-14`) | a quoted "operator" message is unauthenticated | never bind a quote to a contact; re-verify with the enclosing message's `fromId` |
| g6 | keyless address contacts exist and are hidden from `getContacts` (`ID-10`) | `fromId` may point to a row with no fingerprint | treat "no fingerprint" as unidentified, refuse to bind |
| g7 | `lookupContactIdByAddr()` is ambiguous by design and origin-filtered (`ID-07`, unknown sender) | address lookups can silently pick the wrong row | never resolve identity by address |
| g8 | a new key on a known address creates a *second* contact (`ID-07`) | a key change looks like a new peer | treat a changed fingerprint as a new identity and require explicit re-binding |
| g9 | contact ids are row ids; `deleteContact` may hide rows (`origin=Hidden`), and enumerations filter on origin | a stored contact id can become unresolvable | verify the binding on use, re-resolve from the fingerprint on mismatch |

## Recommendation: key-bound contact reference design

**Key identity (portable):** the full OpenPGP v4 fingerprint, 40 upper-case hex characters, normalized once at every boundary:

```js
const normalizeFingerprint = (s) => String(s).replace(/[^0-9a-fA-F]/g, "").toUpperCase();
// derive from a contact:
const vcard = await rpc.makeVcard(accountId, [contactId]);   // KEY: → binary OpenPGP key
const fingerprint = fingerprintFromVcard(vcard);             // SHA-1 over the public key packet
```

**Profile-local reference (opaque, stored):** derive a stable app-level reference from the fingerprint and never from a row id, e.g. `dckey:<fingerprint>` (or a truncated hash for display), and keep one binding row per (account, fingerprint):

```text
binding = { ref: "dckey:<40-hex>", accountId, fingerprint, contactId, chatId?, firstSeenAt, lastVerifiedAt }
```

`contactId`/`chatId` are **caches with verification**, not identity:

1. **Resolve on use** — before trusting a binding, `getContact(accountId, contactId)` and `makeVcard(accountId, [contactId])`; if the fingerprint differs or the call fails, drop the cached ids and re-resolve.
2. **Resolve on miss** — `getContactIds(accountId, 0, null)` → `getContacts(accountId, 0, null)` → `makeVcard(accountId, ids)` (batch: `makeVcard` accepts a list; each contact contributes one `KEY:`), hash each, match on the fingerprint. Cache the result.
3. **Bind only from proofs** — (a) a SecureJoin QR: `checkQr()` `fingerprint` normalized, and after the handshake confirm with `makeVcard` on the peer's contact id; (b) an inbound message: `getMessage(msgId).fromId` → `makeVcard` → fingerprint; (c) `importVcardContents` from an operator-provided vCard: the returned contact ids → `makeVcard` → fingerprint.
4. **Refuse ambiguous cases** — no fingerprint (keyless contact, `ID-10`), fingerprint mismatch against the binding, fingerprint seen under a different binding (address reuse, `ID-07`): stop and ask the operator instead of re-binding.
5. **Never** treat as identity: `contactId`, `chatId`, `messageId`, `address`, `name`, `authName`, `displayName`, `quote.authorDisplayName`, the whole `getContactEncryptionInfo()` string, or an invite QR scanned by its own owner (`withdrawVerify*`).

RPC support for the design, per step:

| Step | RPC calls | Fields used |
| --- | --- | --- |
| fingerprint of a known contact | `makeVcard` | `KEY:` base64 → local SHA-1 |
| fingerprint from a scanned invitation | `checkQr` | `kind` (`askVerifyContact`/`askVerifyGroup`/`askJoinBroadcast`), `fingerprint` (normalize), `contact_id`, `is_v3` |
| fingerprint of this profile | `makeVcard(accountId, [1])` or `getChatSecurejoinQrCode` fragment | `KEY:` / `#<fpr>` |
| inbound sender → contact | `getMessage` | `fromId` (local), `chatId` (local) |
| contact list for a resolution pass | `getContactIds`, `getContacts`, `getContactsByIds` | `id`, `address` (metadata only, never identity) |
| verify key material | `makeVcard`, `parseVcard` | `key` base64, `addr`, `displayName` |
| human out-of-band comparison | `getContactEncryptionInfo` | display only |
| accept/bind a contact | `secureJoin`, `importVcardContents`, `acceptChat` | returned ids → re-derive fingerprint |

## Untested / untestable in this environment

| Area | Why | Status |
| --- | --- | --- |
| `ID-23`/`ID-24` in the probe itself | the acceptance run was terminated while creating the 3rd relay account (≈ 70 s per account; relay account creation slowed/limited afterwards). The probe now bounds that step (`CONFIGURE_MS = 150 s`) and reports `SKIP` with the reason instead of hanging; the same code path was verified in an exploratory run (see above) | OBSERVED, needs a re-run to be asserted |
| key rotation of an established peer (same address, new key, existing chat) | needs a second key for a live address; only the vCard simulation (`ID-07`) was done, which shows Core creates a second contact row | UNTESTED |
| group invite QR (`askVerifyGroup`) fingerprint | `QrObject::AskVerifyGroup` carries the same `fingerprint` field ([types/qr.rs:26-41](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/qr.rs#L26-L41)); not exercised live | UNTESTED (source-verified) |
| v5/v6 keys (32-byte fingerprint) | core 2.73 generates v4 keys (packet version `4`, 20-byte fingerprint); `Fingerprint::new` accepts 20 or 32 bytes ([key.rs:570-577](https://github.com/chatmail/core/blob/v2.73.0/src/key.rs#L570-L577)) | UNTESTED (source-verified) |
| non-English locale for `getContactEncryptionInfo()` | stock strings were not set in the probe, so labels came out English | UNTESTED (documented as localized) |
| multi-transport relay change on a live profile | costs several relay accounts; offline `ID-06` covers the address/key relation and `ID-22` shows relays are key metadata | UNTESTED live |
| relay rate limits / account expiry | nine.testrun.org allowed at least 11 disposable accounts from this host during probing, then became slow; the relay's actual limits were not measured | NOT MEASURED |

## Redaction

All addresses are printed as `xx***@domain`; invite links keep the public fingerprint fragment and replace `i=`/`s=`/`a=`/`n=` values; `invitenumber`/`authcode` are never printed. No profile passwords or private keys are printed — only fingerprints, contact/chat/message ids and the public key inside `makeVcard()` output, which the probe does not echo. The probe's JSON report follows the same rules.
