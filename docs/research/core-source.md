# chatmail/core v2.73.0 source & RPC research notes

Scope: immutable source links and exact semantics for the `pi-deltachat` Core adapter.
Pinned package versions in this repo (`package.json` / `package-lock.json`):

- `@deltachat/jsonrpc-client`: `2.73.0`
- `@deltachat/stdio-rpc-server`: `2.73.0`
- `@deltachat/stdio-rpc-server-linux-x64`: `2.73.0`
- installed Node: `v25.4.0`, npm: `11.13.0`

Source inspected from the `v2.73.0` tag tarball (`https://github.com/chatmail/core/archive/refs/tags/v2.73.0.tar.gz`).
All GitHub links below point to `https://github.com/chatmail/core/blob/v2.73.0/...`, which is immutable for that tag.
Generated TypeScript bindings inspected locally in `node_modules/@deltachat/jsonrpc-client/generated/` (`client.ts`, `types.ts`, `constants.ts`).

## Core version reported by `getSystemInfo`

Probe (no account created; temp `DC_ACCOUNTS_PATH`, only `getSystemInfo` / account-listing calls):

```json
{
  "arch": "64",
  "debug_assertions": "Off",
  "deltachat_core_version": "v2.73.0",
  "level": "awesome",
  "num_cpus": "16",
  "sqlite_version": "3.54.1"
}
```

`get_selected_account_id` returned `null` and `get_all_account_ids` returned `[]`; no accounts or relay connections were created.

`get_system_info()` signature: `async fn get_system_info(&self) -> BTreeMap<&'static str, String>` in [deltachat-jsonrpc/src/api.rs#L173](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L173) ("Returns general system info."). Implementation is [src/context.rs#L344](https://github.com/chatmail/core/blob/v2.73.0/src/context.rs#L344); it sets `deltachat_core_version` to `format!("v{DC_VERSION_STR}")`. Per-account `get_info(account_id)` ([api.rs#L367](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L367), implementation [src/context.rs#L805](https://github.com/chatmail/core/blob/v2.73.0/src/context.rs#L805)) additionally reports `database_dir`, `blobdir`, `download_limit`, `mdns_enabled`, `bcc_self`, `bot`, `database_version`, etc.

---

## 1. RPC methods: account / provisioning / securejoin / IO / connectivity / migration / backup

RPC methods are defined in the `#[rpc(all_positional)] impl CommandApi` block of [deltachat-jsonrpc/src/api.rs](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs). JSON-RPC method names are the Rust snake_case names; the generated TS client exposes camelCase wrappers in `node_modules/@deltachat/jsonrpc-client/generated/client.ts` (generated from the Rust RPC bindings; the JS base client is checked in at [deltachat-jsonrpc-bindings/typescript/src/client.ts](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc-bindings/typescript/src/client.ts)). All account-scoped methods take explicit `account_id: u32`.

### Account management

| TS client method / RPC method | Signature (Rust in `api.rs`) | Notes & immutable source |
|---|---|---|
| `addAccount()` / `add_account` | `async fn add_account(&self) -> Result<u32>` | Returns new account ID. Opens new DB and **selects it** automatically (`new_account()` calls `select_account(id)`); emits `AccountsChanged`. [api.rs#L208](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L208), [accounts.rs#L157](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L157), [accounts.rs#L812](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L812) |
| `migrateAccount(pathToDb)` / `migrate_account` | `async fn migrate_account(&self, path_to_db: String) -> Result<u32>` | "Imports/migrated an existing account from a database path into this account manager. Returns the ID of new account." Moves `dbfile`, blobdir and WAL into new UUID dir; restores old selected account on failure. [api.rs#L214](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L214), [accounts.rs#L234](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L234) |
| `removeAccount(accountId)` / `remove_account` | `async fn remove_account(&self, account_id: u32) -> Result<()>` | Stops IO, closes DB, removes account directory and accounts.toml entry; emits `AccountsChanged`. [api.rs#L222](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L222), [accounts.rs#L197](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L197) |
| `getAllAccountIds()` / `get_all_account_ids` | `async fn get_all_account_ids(&self) -> Vec<u32>` | Ordered by `accounts_order` plus any missing IDs. [api.rs#L232](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L232), [accounts.rs#L304](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L304) |
| `selectAccount(id)` / `select_account` | `async fn select_account(&self, id: u32) -> Result<()>` | "Select account in account manager, this saves the last used account to accounts.toml". Fails if ID does not exist. [api.rs#L237](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L237), [accounts.rs#L878](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L878) |
| `getSelectedAccountId()` / `get_selected_account_id` | `async fn get_selected_account_id(&self) -> Option<u32>` | "Get the selected account from the account manager (on startup it is read from accounts.toml)". Returns `None` when selected is 0. [api.rs#L242](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L242), [accounts.rs#L140](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L140) |
| `getAllAccounts()` / `get_all_accounts` | `async fn get_all_accounts(&self) -> Result<Vec<Account>>` | "Get a list of all configured accounts." Returns enum `Account::Configured { id, displayName, profileImage, color, privateTag }` or `Account::Unconfigured { id }`; `kind` values are `Configured` / `Unconfigured`. [api.rs#L255](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L255), [types/account.rs#L11](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/account.rs#L11) |
| `getAccountInfo(accountId)` / `get_account_info` | `async fn get_account_info(&self, account_id: u32) -> Result<Account>` | Error if account no longer exists. [api.rs#L340](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L340) |
| `setAccountsOrder(order)` / `set_accounts_order` | `async fn set_accounts_order(&self, order: Vec<u32>) -> Result<()>` | Missing IDs appended; unknown IDs ignored; emits `AccountsChanged`. [api.rs#L250](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L250) |

### Provisioning / transport & config

| TS client method / RPC method | Signature | Notes & immutable source |
|---|---|---|
| `addTransportFromQr(accountId, qr)` / `add_transport_from_qr` | `async fn add_transport_from_qr(&self, account_id: u32, qr: String) -> Result<()>` | "Adds a new email account as a transport using the server encoded in the QR code." Accepts `DCACCOUNT:` and `DCLOGIN:` QR; stops IO before, restarts IO on success and on error if already configured. [api.rs#L553](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L553), [configure.rs#L171](https://github.com/chatmail/core/blob/v2.73.0/src/configure.rs#L171) |
| `initTransports(accountId, qr \| null)` / `init_transports` | `async fn init_transports(&self, account_id: u32, qr: Option<String>) -> Result<()>` | Exact doc: "Adds an initial transport on the chatmail relay that answers fastest and lets the profile add further ones in the background. A `DCACCOUNT:` or `DCLOGIN:` `qr` code adds a single transport while securejoin codes add the inviter's relays to the candidates. Does nothing if the profile already has a transport." Source: if already configured returns `Ok(())`; `DCACCOUNT`/`DCLOGIN` delegates to `add_transport_from_qr`; AskVerify* adds the inviter's `addrs` as relay candidates and continues onboarding; sets `autorelay=true` and `ConfigureProgress(1000)` then `start_io()`. [api.rs#L565](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L565), [configure.rs#L204](https://github.com/chatmail/core/blob/v2.73.0/src/configure.rs#L204) |
| `configure(accountId)` / `configure` | `async fn configure(&self, account_id: u32) -> Result<()>` | Deprecated. Quote: "Configures this account with the currently set parameters. Setup the credential config before calling this. Deprecated as of 2025-02; use `add_transport_from_qr()` or `add_or_update_transport()` instead." Stops IO, calls legacy `Context::configure()` (reads legacy `addr`/`mail_*` config via `EnteredLoginParam::load_legacy`), restarts IO on success / if configured on error. [api.rs#L484](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L484), [configure.rs#L79](https://github.com/chatmail/core/blob/v2.73.0/src/configure.rs#L79) |
| `addOrUpdateTransport(accountId, param)` / `add_or_update_transport` | `async fn add_or_update_transport(&self, account_id: u32, param: EnteredLoginParam) -> Result<()>` | Preferred non-QR provisioning; emits `ConfigureProgress` (0=error, 1..999 progress, 1000 success); stops/starts IO. `EnteredLoginParam` fields: `addr`, `password`, optional `imapServer`, `imapPort`, `imapFolder`, `imapSecurity`, `imapUser`, `smtpServer`, `smtpPort`, `smtpSecurity`, `smtpUser`, `smtpPassword`, `certificateChecks`. [api.rs#L536](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L536), [types/login_param.rs#L12](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/login_param.rs#L12) |
| `addTransport(accountId, param)` / `add_transport` | alias for `add_or_update_transport` | "Deprecated 2025-04. Alias for [Self::add_or_update_transport()]." [api.rs#L546](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L546) |
| `setConfigFromQr(accountId, qrContent)` / `set_config_from_qr` | `async fn set_config_from_qr(&self, account_id: u32, qr_content: String) -> Result<()>` | Quote: "Set configuration values from a QR code (technically from the URI stored in it). Before this function is called, `check_qr()` should be used to get the QR code type. \"DCACCOUNT:\" and \"DCLOGIN:\" QR codes configure the account, but I/O mustn't be started for such QR codes, consider using [`Self::add_transport_from_qr`] which also restarts I/O." Also handles Proxy, Withdraw*/Revive* token actions. [api.rs#L432](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L432), [qr.rs#L815](https://github.com/chatmail/core/blob/v2.73.0/src/qr.rs#L815) |
| `checkQr(accountId, qrContent)` / `check_qr` | `async fn check_qr(&self, account_id: u32, qr_content: String) -> Result<QrObject>` | Wraps `qr::check_qr`; returns `QrObject`. [api.rs#L437](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L437), [qr.rs#L329](https://github.com/chatmail/core/blob/v2.73.0/src/qr.rs#L329) |
| `setConfig` / `set_config` | `async fn set_config(&self, account_id: u32, key: String, value: Option<String>) -> Result<()>` | `None` deletes/resets value. Keys starting `ui.` go through `set_ui_config`; other keys parsed with `Config::from_str` (snake_case); unknown key error `unknown key ...`. Also `batch_set_config`, `get_config`, `batch_get_config`, `get_all_ui_config_keys`. [api.rs#L407](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L407), [api.rs#L2768](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L2768) |
| `getConfig(accountId, key)` / `get_config` | `async fn get_config(&self, account_id: u32, key: String) -> Result<Option<String>>` | Resolves configured value or `Config` default from strum props (e.g. `download_limit` defaults to `"0"`). [api.rs#L445](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L445), [config.rs#L532](https://github.com/chatmail/core/blob/v2.73.0/src/config.rs#L532) |
| `listTransports` / `list_transports` | `async fn list_transports(&self, account_id: u32) -> Result<Vec<EnteredLoginParam>>` | Lists current profile's transports. [api.rs#L573](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L573) |
| `deleteTransport` / `delete_transport` | `async fn delete_transport(&self, account_id: u32, addr: String) -> Result<()>` | "The last transport cannot be removed. If the removed transport was the one used for sending, another one is chosen automatically." [api.rs#L590](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L590), [configure.rs#L276](https://github.com/chatmail/core/blob/v2.73.0/src/configure.rs#L276) |
| `stopOngoingProcess` / `stop_ongoing_process` | `async fn stop_ongoing_process(&self, account_id: u32) -> Result<()>` | Cancels an ongoing configure/imex/backup operation. [api.rs#L596](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L596) |

`isConfigured(accountId)` / `is_configured`: `async fn is_configured(&self, account_id: u32) -> Result<bool>`; quote: "Checks if the context is already configured." Implementation is `self.sql.exists("SELECT COUNT(*) FROM transports")`, i.e. true iff at least one transport exists. [api.rs#L361](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L361), [configure.rs#L71](https://github.com/chatmail/core/blob/v2.73.0/src/configure.rs#L71).

`configure` legacy config docs ([config.rs#L44](https://github.com/chatmail/core/blob/v2.73.0/src/config.rs#L44)): `addr` and `mail_*` keys are deprecated as of 2026-04 in favor of `add_transport{from_qr}()` / `list_transports()`.

### IO & connectivity

| Method | Signature | Notes & source |
|---|---|---|
| `startIo(accountId)` / `start_io` | `async fn start_io(&self, account_id: u32) -> Result<()>` | "Starts background tasks for a single account." Calls `ctx.start_io()`. [api.rs#L326](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L326), [context.rs#L529](https://github.com/chatmail/core/blob/v2.73.0/src/context.rs#L529). If account is not configured, logs warning and returns without starting scheduler. |
| `stopIo(accountId)` / `stop_io` | `async fn stop_io(&self, account_id: u32) -> Result<()>` | "Stops background tasks for a single account." [api.rs#L333](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L333), [context.rs#L546](https://github.com/chatmail/core/blob/v2.73.0/src/context.rs#L546) |
| `startIoForAllAccounts` / `stopIoForAllAccounts` | `async fn start_io_for_all_accounts(&self) -> Result<()>` / `stop_io_for_all_accounts` | Account-manager level wrappers. [api.rs#L268](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L268) |
| `getConnectivity(accountId)` / `get_connectivity` | `async fn get_connectivity(&self, account_id: u32) -> Result<u32>` | Returns `DC_CONNECTIVITY_*`: `1000` NotConnected, `2000` Connecting, `3000` Working, `4000` Connected. Quote: "Meant as a rough overview that can be shown e.g. in the title of the main screen. If the connectivity changes, a #DC_EVENT_CONNECTIVITY_CHANGED will be emitted." [api.rs#L2014](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L2014), [scheduler/connectivity.rs#L17](https://github.com/chatmail/core/blob/v2.73.0/src/scheduler/connectivity.rs#L17), [scheduler/connectivity.rs#L257](https://github.com/chatmail/core/blob/v2.73.0/src/scheduler/connectivity.rs#L257) |
| `getConnectivityHtml(accountId)` / `get_connectivity_html` | `async fn get_connectivity_html(&self, account_id: u32) -> Result<String>` | HTML overview; changes emit `ConnectivityChanged`. [api.rs#L2028](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L2028) |
| `maybeNetwork()` / `maybe_network` | `async fn maybe_network(&self) -> Result<()>` | "Indicate that the network likely has come back. or just that the network conditions might have changed". [api.rs#L1990](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1990) |

Connectivity combination ([scheduler/connectivity.rs#L220](https://github.com/chatmail/core/blob/v2.73.0/src/scheduler/connectivity.rs#L220)): if any relay is `Working`, overall is `Working`; otherwise max of transport states (`Connected` > `Connecting` > `NotConnected`); `start` and `stop` of scheduler emit `ConnectivityChanged` ([scheduler.rs#L81](https://github.com/chatmail/core/blob/v2.73.0/src/scheduler.rs#L81), [scheduler.rs#L120](https://github.com/chatmail/core/blob/v2.73.0/src/scheduler.rs#L120)).

### Migration error

`getMigrationError(accountId)` / `get_migration_error`: `async fn get_migration_error(&self, account_id: u32) -> Result<Option<String>>`.
Quote ([api.rs#L385](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L385)):

> "If there was an error while the account was opened and migrated to the current version, then this function returns it.
> This function is useful because the key-contacts migration could fail due to bugs and then the account will not work properly.
> After opening an account, the UI should call this function and show the error string if one is returned."

Set in [src/sql.rs#L203](https://github.com/chatmail/core/blob/v2.73.0/src/sql.rs#L203) when `run_migrations` fails; message begins `"Updating Delta Chat failed. Please send this message to the Delta Chat developers..."`. Stored/read in [src/log.rs#L74](https://github.com/chatmail/core/blob/v2.73.0/src/log.rs#L74). It is in-memory per opened `Context`, not persisted config.

### SecureJoin

| Method | Signature | Notes & source |
|---|---|---|
| `getChatSecurejoinQrCode(accountId, chatId \| null)` / `get_chat_securejoin_qr_code` | `async fn get_chat_securejoin_qr_code(&self, account_id: u32, chat_id: Option<u32>) -> Result<String>` | Quote: "Get QR code text that will offer a [SecureJoin](https://securejoin.delta.chat/) invitation. To reset invitations, pass the link to `set_config_from_qr()`. If `chat_id` is a group chat ID, SecureJoin QR code for the group is returned. If `chat_id` is unset, setup contact QR code is returned." [api.rs#L828](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L828), [securejoin.rs#L74](https://github.com/chatmail/core/blob/v2.73.0/src/securejoin.rs#L74) |
| `secureJoin(accountId, qr)` / `secure_join` | `async fn secure_join(&self, account_id: u32, qr: String) -> Result<u32>` | Quote: "Continue the SecureJoin protocol started on another device with `get_chat_securejoin_qr_code()`. This function is typically called when `check_qr()` returns type=AskVerifyContact or type=AskVerifyGroup. The function returns immediately and the handshake runs in background, sending and receiving several messages. During the handshake, info messages are added to the chat, showing progress, success or errors. ... **returns**: The chat ID of the joined chat". [api.rs#L856](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L856) |
| `secureJoinWithUxInfo(accountId, qr, source, uipath)` / `secure_join_with_ux_info` | `async fn secure_join_with_ux_info(&self, account_id: u32, qr: String, source: Option<SecurejoinSource>, uipath: Option<SecurejoinUiPath>) -> Result<u32>` | Same as `secure_join` plus optional stats info (`source`: `Unknown`/`ExternalLink`/`InternalLink`/`Clipboard`/`ImageLoaded`/`Scan`; `uipath`: `Unknown`/`QrIcon`/`NewContact`). [api.rs#L876](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L876), [types/qr.rs#L371](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/qr.rs#L371) |

QR construction details ([securejoin.rs#L120-L178](https://github.com/chatmail/core/blob/v2.73.0/src/securejoin.rs#L120)): QR is `https://i.delta.chat/#<UPPER_HEX_FINGERPRINT>&v=3&i=<invitenumber>&s=<authcode>&a=<urlencoded addr>[&r=<extra relays>]&n=<name>`; for group/OutBroadcast adds `x=<grpid>` and `g=<group name>`; for OutBroadcast uses `j=` for invitenumber and `b=<name>`. `chat_id` must reference a `Group` or `OutBroadcast` chat owned by self, else `get_securejoin_qr` errors (`Can't generate SecureJoin QR code...`). If no self address configured, errors `No self addr configured`. It saves invite/auth tokens and syncs them ([securejoin.rs#L125-L130](https://github.com/chatmail/core/blob/v2.73.0/src/securejoin.rs#L125)).

`check_qr` accepted schemes ([qr.rs#L329](https://github.com/chatmail/core/blob/v2.73.0/src/qr.rs#L329)): `OPENPGP4FPR:` (case-insensitive), `https://i.delta.chat/#`, `https://i.delta.chat#`, `DCACCOUNT:` (case-insensitive; bare domain or `https://...` account creation POST), `DCLOGIN:` (case-insensitive), `https://t.me/socks`, `ss://`, `DCBACKUP` prefix, generic URL (`Proxy` for `http(s)` URL with port and empty path/query, else `Url`), fallback `Qr::Text`. `DCACCOUNT:` with `https://` POSTs empty to URL and parses JSON `{email,password}` ([qr.rs#L767](https://github.com/chatmail/core/blob/v2.73.0/src/qr.rs#L767)).

### Backup / migration

| Method | Signature | Notes & source |
|---|---|---|
| `exportBackup(accountId, destination, passphrase \| null)` / `export_backup` | `async fn export_backup(&self, account_id: u32, destination: String, passphrase: Option<String>) -> Result<()>` | Calls `imex::imex(ImexMode::ExportBackup, destination, passphrase)`. `destination` is a **directory** (created if needed); produces `delta-chat-backup-<day>-<number>-<addr>.tar`; emits `ImexProgress` and `ImexFileWritten { path }`. [api.rs#L1883](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1883), [imex.rs#L40](https://github.com/chatmail/core/blob/v2.73.0/src/imex.rs#L40) |
| `importBackup(accountId, path, passphrase \| null)` / `import_backup` | `async fn import_backup(&self, account_id: u32, path: String, passphrase: Option<String>) -> Result<()>` | Calls `imex::imex(ImexMode::ImportBackup, path, passphrase)`; `path` is the `.tar` **file**. Requires `!context.is_configured()` and `!scheduler.is_running()` ("Cannot import backups to accounts in use", "Cannot import backup, IO is running"). Current DB contents are lost. [api.rs#L1899](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1899), [imex.rs#L201](https://github.com/chatmail/core/blob/v2.73.0/src/imex.rs#L201) |
| `provideBackup(accountId)` / `provide_backup` | `async fn provide_backup(&self, account_id: u32) -> Result<()>` | Quote: "Offers a backup for remote devices to retrieve. Can be canceled by stopping the ongoing process. Success or failure can be tracked via the `ImexProgress` event which should either reach `1000` for success or `0` for failure. This **stops IO** while it is running. Returns once a remote device has retrieved the backup, or is canceled." [api.rs#L1913](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1913), [imex/transfer.rs#L134](https://github.com/chatmail/core/blob/v2.73.0/src/imex/transfer.rs#L134) |
| `getBackupQr(accountId)` / `get_backup_qr` | `async fn get_backup_qr(&self, account_id: u32) -> Result<String>` | Quote: "Returns the text of the QR code for the running [`CommandApi::provide_backup`]. This QR code text can be used in [`CommandApi::get_backup`] on a second device... This call will block until the QR code is ready, even if there is no concurrent call to `provide_backup`, but will fail after 60 seconds to avoid deadlocks." Returns `DCBACKUP5:<auth_token>&<json node_addr>` via `qr::format_backup`. [api.rs#L1951](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1951), [qr.rs#L397](https://github.com/chatmail/core/blob/v2.73.0/src/qr.rs#L397) |
| `getBackup(accountId, qrText)` / `get_backup` | `async fn get_backup(&self, account_id: u32, qr_text: String) -> Result<()>` | Quote: "Gets a backup from a remote provider. ... Do not forget to call start_io on the account after a successful import, otherwise it will not connect to the email server." Only `Qr::Backup2` accepted; otherwise error "QR code for backup must be of type DCBACKUP2". [api.rs#L1977](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1977), [imex/transfer.rs#L429](https://github.com/chatmail/core/blob/v2.73.0/src/imex/transfer.rs#L429) |

Backup details:
- `ImexMode::ExportBackup` doc: "The backup contains all contacts, chats, images and other data and device independent settings. The backup does not contain device dependent settings as ringtones or LED notification settings. The name of the backup is `delta-chat-backup-<day>-<number>-<addr>.tar`." ([imex.rs#L40-L45](https://github.com/chatmail/core/blob/v2.73.0/src/imex.rs#L40))
- `passphrase` passed as empty string when `None`; `export_database` always executes `ATTACH DATABASE ? AS backup KEY ?` and the doc says "Set passphrase to empty string to export the database unencrypted." ([imex.rs#L420](https://github.com/chatmail/core/blob/v2.73.0/src/imex.rs#L420), [imex.rs#L566](https://github.com/chatmail/core/blob/v2.73.0/src/imex.rs#L566)). Export requires IO not running (`"cannot export backup, IO is running"`), sets `bcc_self=1`, sets `backup_version=DCBACKUP_VERSION`, and runs housekeeping before export.
- Backup version constant `DCBACKUP_VERSION = 5` ([qr.rs#L38](https://github.com/chatmail/core/blob/v2.73.0/src/qr.rs#L38)); import rejects `backup_version > 5` with "This profile is from a newer version of Delta Chat..." ([imex.rs#L611](https://github.com/chatmail/core/blob/v2.73.0/src/imex.rs#L611)).
- `provide_backup` uses iroh QUIC (`/deltachat/backup` ALPN, relay disabled) with provider node address + auth token in QR; database exported to `dc_database_backup.sqlite` in account dir and blobs streamed; emits `ImexProgress(1)` / `ImexProgress(1000)` or `0` on error/cancel ([imex/transfer.rs#L134-L360](https://github.com/chatmail/core/blob/v2.73.0/src/imex/transfer.rs#L134)).
- `provide_backup` uses `scheduler.pause()` (stops running IO and resumes when guard drops); it is also cancelled by `stop_ongoing_process` ([imex/transfer.rs#L155-L170](https://github.com/chatmail/core/blob/v2.73.0/src/imex/transfer.rs#L155), [api.rs#L596](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L596)).

---

## 2. Identity / key-contacts model

### Contact IDs

`ContactId(u32)` doc ([src/contact.rs#L78-L96](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L78)):
- `ContactId::UNDEFINED = 0`
- `ContactId::SELF = 1` ("The owner of the account")
- `ContactId::INFO = 2` (info/system messages)
- `ContactId::DEVICE = 5` (device messages; `DEVICE_ADDR = "device@localhost"`)
- `LAST_SPECIAL = 9`; `is_special()` is `<= 9`
- Normal contacts have DB row IDs `> 9` (SQLite `contacts.id`). Contact IDs are per-account DB row IDs and are stable within that account DB/backup.

`get_contact(account_id, contact_id)` returns `ContactObject` ([api.rs#L1593](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1593)); fields ([types/contact.rs#L33](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/contact.rs#L33)): `address`, `color`, `authName`, `status`, `displayName`, `id`, `name`, `profileImage`, `isBlocked`, `lastSeen`, `freshness`, `isBot`. Note: **no `fingerprint`, `publicKey`, or `isKeyContact` field**.

`get_contact_ids(account_id, list_flags, query)` / `get_contacts` / `get_contacts_by_ids` ([api.rs#L1667](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1667), [api.rs#L1682](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1682)): doc for `get_contact_ids`: "Returns ids of known and unblocked contacts. * `list_flags` - A combination of flags: - `DC_GCL_ADD_SELF` - Add SELF unless filtered by other parameters. * `query` - A string to filter the list." Implementation `Contact::get_all` ([contact.rs#L1158](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L1158)) only selects rows with `fingerprint<>''` (key-contacts) and `blocked=0`, `origin >= IncomingReplyTo` (or `Origin::Unknown` when `bot` config is true or query looks like an email address). `DC_GCL_ADD_SELF = 0x02` ([constants.rs#L58](https://github.com/chatmail/core/blob/v2.73.0/src/constants.rs#L58)) is numerically the same as `DC_GCL_NO_SPECIALS`, but is a separate parameter for contact listing.

### Key-contacts vs address-contacts

`Contact` struct fields ([contact.rs#L519-L549](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L519)) include `fingerprint: Option<String>` documented:

> "OpenPGP key fingerprint. Non-empty iff the contact is a key-contact, identified by this fingerprint."

`is_key_contact()` ([contact.rs#L1463](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L1463)): `self.fingerprint.is_some() || self.id == ContactId::SELF`. `fingerprint()` returns `Option<Fingerprint>`, "`None` for address-contacts." `public_key()` returns `Option<SignedPublicKey>`; for a key-contact the key may still be missing if only fingerprint known from QR.

`Contact::add_or_lookup_ext` ([contact.rs#L951-L1140](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L951)): if `fingerprint` non-empty, looks up key-contact by `contacts.fingerprint`; otherwise by `addr COLLATE NOCASE` for address-contacts. Doc quote: "Lookup a contact and create it if it does not exist yet. If `fingerprint` is non-empty, a key-contact with this fingerprint is added / looked up. Otherwise, an address-contact with `addr` is added / looked up." Therefore:
- A key-contact identity is the OpenPGP fingerprint, not the email address; the same address can map to multiple key-contacts with different fingerprints (plus a legacy address-contact with `fingerprint=''`).
- `Origin` enum ([contact.rs#L576](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L576)): manually created > securejoin invited/joined > address book > outgoing/incoming headers > unhandled QR > hidden > mailinglist > unknown. `Origin::IncomingReplyTo` and above are "known" and shown in contact list.
- `get_all` ordering: `origin >= CreateChat DESC, last_seen DESC, id DESC`. Self is excluded by address match and appended only if `DC_GCL_ADD_SELF` set.
- `lookup_contact_id_by_addr` is deprecated 2026-12 and doc warns: "**POTENTIAL SECURITY ISSUE**: If there are multiple contacts with this address (e.g. an address-contact and a key-contact), this looks up the most recently seen contact... **DO NOT** internally represent contacts by their email address and do not use this function to look them up... Instead, you should internally represent contacts by their ids." ([api.rs#L1764-L1782](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1764)). `create_contact` is also deprecated 2026-12.

### vCard, public key, fingerprint

- `make_vcard(account_id, contacts: Vec<u32>) -> String` ([api.rs#L1825](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1825), [contact.rs#L307](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L307)): builds vCards for given contact IDs. For each contact, public key is `c.public_key()` minimized with `minimize_autocrypt_certificate(&k).to_base64()` (OpenPGP certificate bytes, base64, not ASCII armor). `timestamp` is set to current time "Use the current time to not reveal our or contact's online time." Output has trailing CRLF trimmed. Profile image included base64 if any.
- `parse_vcard(path) -> Vec<VcardContact>` ([api.rs#L1787](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1787)), `import_vcard(path)` / `import_vcard_contents(account_id, vcard)` ([api.rs#L1800](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1800), [api.rs#L1815](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1815)). `VcardContact` fields ([types/contact.rs#L80](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/contact.rs#L80)): `addr`, `displayName`, `key` ("Public PGP key in Base64."), `profileImage`, `color`, `timestamp`. **No fingerprint field**; the RPC `VcardContact::from` computes fingerprint internally only to derive color, then discards it. Import doc: "Returns the ids of created/modified contacts in order they appear in the vCard. Contacts without a valid key are skipped." Import requires key (`key.context("vCard contact has no key")?`), imports public key into `public_keys` keyed by fingerprint, creates/updates key-contact with `Origin::CreateChat`, emits `ContactsChanged(Some(id))`. Note `import_vcard_contents` does not take a file; it accepts vCard text directly.
- `MessageObject.vcard_contact` returns the first parsed vCard contact for `Viewtype::Vcard` messages, populated via `message.vcard_contacts(context)` ([message.rs#L699](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L699)).
- `get_contact_encryption_info(account_id, contact_id) -> String` ([api.rs#L1748](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1748), implementation [contact.rs#L1350](https://github.com/chatmail/core/blob/v2.73.0/src/contact.rs#L1350)): quote: "Get encryption info for a contact. Get a multi-line encryption info, containing your fingerprint and the fingerprint of the contact, used e.g. to compare the fingerprints out-of-band." Implementation asserts `!contact_id.is_special()` (`"Can not provide encryption info for special contact"`), returns `stock_str::encr_none` if no fingerprint, else builds localized multi-line string:
  - `{stock_str::messages_are_e2ee}` or `{stock_str::encr_none}`
  - `\n{stock_str::finger_prints}:`
  - self fingerprint and contact fingerprint, each formatted with `Fingerprint::human_readable()`, sorted lexicographically: if `fingerprint_self < fingerprint_other`, self first, else contact first.
  - optional `\n\nRelays:` + relay addresses if public key has relay addresses.
  The stock strings are localized and can be overridden by `set_stock_strings`; **not structured**.
- `get_chat_encryption_info(account_id, chat_id) -> String` ([api.rs#L817](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L817), [chat.rs#L1080](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L1080)): multi-line encryption preferences and fingerprints of all chat members (also localized).
- Fingerprint representation ([key.rs#L568](https://github.com/chatmail/core/blob/v2.73.0/src/key.rs#L568)):
  - `Fingerprint(Vec<u8>)`: 20 bytes for v4 keys, 32 bytes for v6 keys.
  - `hex()`: uppercase hex, no spaces.
  - `human_readable()`: split into groups of 4 hex chars separated by spaces, newline every 20 chars (i.e. every 5 groups). Used in `QrObject` fingerprints and `get_encrinfo`.
  - `FromStr` / `parse`: uppercases, strips all non-hex characters (so spaces/newlines accepted), requires 20 or 32 bytes.

### QR fingerprint semantics & RPC gap

`QrObject` ([types/qr.rs#L9](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/qr.rs#L9)) serializes with `#[serde(tag = "kind")]`, enum-level `rename_all = "camelCase"` (so variant `kind` values are camelCase like `askVerifyContact`), but **variant fields are not renamed** (they are `contact_id`, `invitenumber`, `authcode`, `is_v3`, `grpname`, `grpid`; only some variants like `Backup2` expose `node_addr`/`auth_token`; generated TS confirms snake_case fields). Fingerprint fields appear only on `AskVerifyContact`, `AskVerifyGroup`, `AskJoinBroadcast`, `WithdrawVerifyContact`, `WithdrawVerifyGroup`, `WithdrawJoinBroadcast`, `ReviveVerifyContact`, `ReviveVerifyGroup`, `ReviveJoinBroadcast`. The conversion does `fingerprint.human_readable()` ([types/qr.rs#L203](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/qr.rs#L203)), so the RPC string contains spaces/newlines (not raw hex). The same `fingerprint` in the QR text itself is raw uppercase hex (`self_fingerprint` = `dc_fingerprint().hex()`).

**RPC gaps for a structured verified key identifier (v2.73.0):**
1. No RPC method returns a contact's key fingerprint or public key in structured form. `ContactObject` has no fingerprint/key fields; `VcardContact` has only base64 `key`.
2. The only ways to obtain an existing contact's key/fingerprint via RPC are:
   - `make_vcard(account_id, [contact_id])` and decode `VcardContact.key` (base64 minimized OpenPGP certificate) client-side to compute fingerprint; or
   - `get_contact_encryption_info` / `get_chat_encryption_info` and parse localized multi-line text (locale- and stock-string-dependent; ordering sorted lexicographically, self vs contact).
3. `check_qr` exposes a `fingerprint` string only for securejoin/withdraw/revive QR variants; it is human-readable formatted, not canonical hex, and is tied to the scanned QR, not to current contact DB state. It cannot be used to query/verify an existing contact's current key after import.
4. `QrObject` drops some `Qr` data: `Qr::AskVerify*` has `addrs: Vec<String>` (inviter relay addresses) but `QrObject` does not expose `addrs`; `Qr::Login { address, options }` exposes only `address` in `QrObject::Login`; `Qr::Backup2` exposes node_addr as JSON string.
5. `get_contacts`/`get_contact_ids` list only key-contacts (`fingerprint<>''`); there is no RPC to list legacy address-contacts. `get_contact` by ID works for any contact.
6. `get_contact_encryption_info` rejects special contact IDs (`SELF`, `INFO`, `DEVICE`), so it cannot print self's fingerprint; `make_vcard` on SELF was not verified live (source path appears to allow it via `Contact::public_key` for SELF).

---

## 3. Inbound, events, chatlist, message list, downloads

### Event transport

- Event envelope: `Event { event: EventType, contextId: u32 }` ([types/events.rs#L9](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L9)); generated TS `Event = { event: EventType; contextId: U32 }`.
- `get_next_event() -> Event` blocks until one event; `get_next_event_batch() -> Vec<Event>` waits for at least one and returns up to 100 events ([api.rs#L186](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L186), [api.rs#L195](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L195)). The JS `BaseDeltaChat` event loop (`eventLoop()`) calls `rpc.getNextEventBatch()` and emits each `event.event.kind` plus `"ALL"`, and context-binned events ([deltachat-jsonrpc-bindings/typescript/src/client.ts#L54](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc-bindings/typescript/src/client.ts#L54); local copy `node_modules/@deltachat/jsonrpc-client/src/client.ts`).
- Event channel capacity 10,000; when overflowing, oldest event is dropped and receiver gets `EventType::EventChannelOverflow { n }` ([src/events.rs#L28-L45](https://github.com/chatmail/core/blob/v2.73.0/src/events.rs#L28), [src/events.rs#L77](https://github.com/chatmail/core/blob/v2.73.0/src/events.rs#L77)). Note the overflow event is constructed with `id: 0` (so `contextId: 0`), not the account ID.

### EventType variants (Core + JSON-RPC)

Core payload definitions: [src/events/payload.rs#L14](https://github.com/chatmail/core/blob/v2.73.0/src/events/payload.rs#L14); RPC JSON shape conversion: [deltachat-jsonrpc/src/api/types/events.rs#L28](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L28).

| Variant (kind) | Payload fields (JSON camelCase) | Notes / source |
|---|---|---|
| `IncomingMsg` | `{ chatId, msgId }` | Doc: "There is a fresh message. Typically, the user will show a notification when receiving this message. There is no extra #DC_EVENT_MSGS_CHANGED event sent together with this event." [events.rs#L149](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L149), [payload.rs#L144](https://github.com/chatmail/core/blob/v2.73.0/src/events/payload.rs#L144) |
| `IncomingMsgBunch` | no fields | "Downloading a bunch of messages just finished. This is an event to allow the UI to only show one notification per message bunch..." Emitted once per IMAP fetch batch if `received_msgs` non-empty ([imap.rs#L763](https://github.com/chatmail/core/blob/v2.73.0/src/imap.rs#L763)) |
| `MsgsChanged` | `{ chatId, msgId }` | "Messages or chats changed. One or more messages or chats changed for various reasons in the database: - Messages sent, received or removed - Chats created, deleted or archived - A draft has been set". Unset IDs are 0. [events.rs#L82](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L82) |
| `MsgsNoticed` | `{ chatId }` | "Messages were seen or noticed. chat id is always set." [events.rs#L164](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L164) |
| `MsgDelivered` | `{ chatId, msgId }` | "A single message is sent successfully. State changed from DC_STATE_OUT_PENDING to DC_STATE_OUT_DELIVERED, see `Message.state`." Emitted by `MsgId::set_delivered` only when `UPDATE msgs SET state=26, error='' WHERE id=? AND state=20` changes a row. [events.rs#L171](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L171), [message.rs#L143](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L143) |
| `MsgFailed` | `{ chatId, msgId }` | "A single message could not be sent. State changed from DC_STATE_OUT_PENDING or DC_STATE_OUT_DELIVERED to DC_STATE_OUT_FAILED, see `Message.state`." [events.rs#L182](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L182), [message.rs#L2017](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L2017) |
| `MsgRead` | `{ chatId, msgId }` | "A single message is read by the receiver. State changed from DC_STATE_OUT_DELIVERED to DC_STATE_OUT_MDN_RCVD". |
| `MsgReadCountChanged` | `{ chatId, msgId }` | Like `MsgRead` but also fires on subsequent MDNs. |
| `MsgDeleted` | `{ chatId, msgId }` | "A single message was deleted... message may be removed from DB, moved to trash or hidden." [events.rs#L225](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L225) |
| `ChatModified` | `{ chatId }` | "Chat changed. The name or the image of a chat group was changed or members were added or removed. ... This event does not include ephemeral timer modification, which is a separate event." [events.rs#L241](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L241) |
| `ContactsChanged` | `{ contactId: Option<u32> }` | "Contact(s) created, renamed, blocked or deleted." `contactId` optional; set for added contact. [events.rs#L270](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L270) |
| `ConfigureProgress` | `{ progress: u16, comment: Option<String> }` | "Inform about the configuration progress started by configure(). 0=error, 1-999=progress in permille, 1000=success and done". [events.rs#L285](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L285) |
| `ConnectivityChanged` | no fields | "The connectivity to the server changed. This means that you should refresh the connectivity view and possibly the connectivtiy HTML; see getConnectivity() and getConnectivityHtml() for details." [events.rs#L352](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L352) |
| `ChatlistChanged` | no fields | "Inform that set of chats or the order of the chats in the chatlist has changed. Sometimes this is emitted together with `UIChatlistItemChanged`." [events.rs#L412](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L412) |
| `ChatlistItemChanged` | `{ chatId: Option<u32> }` | "Inform that a single chat list item changed and needs to be rerendered. If `chat_id` is set to None, then all currently visible chats need to be rerendered..." [events.rs#L417](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L417) |
| `ImexProgress` | `{ progress: u16 }` | "Inform about the import/export progress started by imex(). 0=error, 1-999=progress in permille, 1000=success and done". [events.rs#L298](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L298) |
| `ImexFileWritten` | `{ path: String }` | Emitted on export for the final backup tar path. |
| `SecurejoinInviterProgress` | `{ contactId, chatType, chatId, progress }` | Inviter side; progress always 1000. [events.rs#L320](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L320) |
| `SecurejoinJoinerProgress` | `{ contactId, progress }` | Joiner side: 400 = request-with-auth sent, 1000 = vg-member-added/vc-contact-confirm received. [events.rs#L340](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/events.rs#L340) |
| `AccountsChanged`, `AccountsItemChanged`, `TransportsModified` | no fields | Account manager / transport list changes. |
| `EventChannelOverflow` | `{ n: u64 }` | Skipped event count; as noted above constructed with context ID 0. |

**`MsgEdited`?** There is **no** `MsgEdited` event in Core or JSON-RPC v2.73.0. `send_edit_request(account_id, msg_id, new_text)` ([api.rs#L2407](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L2407), [chat.rs#L2756](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2756)) updates the original message in DB via `save_text_edit_to_db`, which calls `context.emit_msgs_changed(original_msg.chat_id, original_msg.id)` and sets `Param::IsEdited`; `MessageObject.isEdited` then true. It also sends a hidden edit copy with `Param::TextEditFor` and `EDITED_PREFIX` ("✏️") so non-Delta clients see the edit. Requirements: own message (`from_id == SELF`), not info, not HTML, not call, non-empty original/new text; unchanged text returns Ok without send. Receiving a text edit calls `save_text_edit_to_db` and emits `MsgsChanged` ([receive_imf.rs#L2078](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L2078)). So adapter should treat `MsgsChanged` + refetch `get_message` for edited messages.

### IncomingMsg vs MsgsChanged selection

`ChatId::emit_msg_event(context, msg_id, important)` ([chat.rs#L622](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L622)):

- `important == true` → `EventType::IncomingMsg`
- `important == false` → `EventType::MsgsChanged`

In `receive_imf` new-message path ([receive_imf.rs#L855-L870](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L855)):

```
let fresh = received_msg.state == MessageState::InFresh
    && mime_parser.is_system_message != SystemMessage::CallAccepted
    && mime_parser.is_system_message != SystemMessage::CallEnded;
...
let important = mime_parser.incoming
    && !is_empty
    && fresh
    && !is_old_contact_request
    && !skip_bot_notify;
```

where `skip_bot_notify = is_bot && is_pre_message`; `is_empty` (no parts, or first part is text with empty msg and no quote, except pre-messages); `is_old_contact_request` is true for messages in an already-existing `Blocked::Request` chat (not created by this message) ([receive_imf.rs#L564-L586](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L564)). **Muted state is not part of `important`**; muted chats still get `IncomingMsg` (subject to above conditions), and the UI is expected to call `is_chat_muted` / inspect `ChatListItem.isMuted` and suppress notification. `set_chat_mute_duration` doc ([api.rs#L1195](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1195)) says: "The UI can then call is_chat_muted() when receiving a new message to decide whether it should trigger an notification... muted chats should be excluded from global badge counter (get_fresh_msgs() skips muted chats therefore)".

`get_fresh_msgs(account_id)` ([api.rs#L600](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L600), [context.rs#L1040](https://github.com/chatmail/core/blob/v2.73.0/src/context.rs#L1040)): doc "Returns the message IDs of all _fresh_ messages of any chat... Messages belonging to muted chats or to the contact requests are not returned... To get the number of fresh messages for a single chat, muted or not, use `get_fresh_msg_cnt()`." SQL: `state=InFresh`, `hidden=0`, `chat_id>9`, `contacts.blocked=0`, `chats.blocked=0`, `NOT(chats.muted_until=-1 OR chats.muted_until>now)`, sorted `timestamp DESC, id DESC`. `get_fresh_msg_cnt(chat_id)` counts `InFresh AND hidden=0 AND chat_id=?` without mute/blocked filter (for ArchiveLink it counts distinct archived chats with fresh messages).

### Chatlist flags, muted and archived

Constants ([src/constants.rs#L53-L58](https://github.com/chatmail/core/blob/v2.73.0/src/constants.rs#L53), generated `C.DC_GCL_*` in local `generated/constants.ts`):
- `DC_GCL_ARCHIVED_ONLY = 1`
- `DC_GCL_NO_SPECIALS = 2`
- `DC_GCL_ADD_ALLDONE_HINT = 4`
- `DC_GCL_FOR_FORWARDING = 8`
- (`DC_GCL_ADD_SELF = 2` for contact listing, separate API)

`get_chatlist_entries(account_id, list_flags: Option<u32>, query_string: Option<String>, query_contact_id: Option<u32>) -> Vec<u32>` calls `Chatlist::try_load(&ctx, list_flags.unwrap_or(0), query_string, query_contact_id)` ([api.rs#L718](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L718), [chatlist.rs#L91](https://github.com/chatmail/core/blob/v2.73.0/src/chatlist.rs#L91)). Only chat IDs are returned; use `get_chatlist_items_by_entries(account_id, entries)` to fetch flags/summary ([api.rs#L740](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L740)).

Exact `try_load` doc ([chatlist.rs#L57-L90](https://github.com/chatmail/core/blob/v2.73.0/src/chatlist.rs#L57)):

> "The list is already sorted and starts with the most recent chat in use. ... By default, the function adds some special entries to the list. These special entries can be identified by the ID returned by chatlist.get_chat_id():
> - ChatId::ARCHIVED_LINK (6) - this special chat is present if the user has archived *any* chat ... The UI should show a link as "Show archived chats", if the user clicks this item, the UI should show a list of all archived chats ... using the DC_GCL_ARCHIVED_ONLY flag.
> - ChatId::ALLDONE_HINT (7) - this special chat is present if DC_GCL_ADD_ALLDONE_HINT is added to listflags and if there are only archived chats.
>
> The `listflags` is a combination of flags:
> - if the flag DC_GCL_ARCHIVED_ONLY is set, only archived chats are returned. if DC_GCL_ARCHIVED_ONLY is not set, only unarchived chats are returned and the pseudo-chat ChatId::ARCHIVED_LINK is added if there are *any* archived chats
> - the flag DC_GCL_FOR_FORWARDING sorts "Saved messages" to the top of the chatlist and hides the device-chat, contact requests and incoming broadcasts. typically used on forwarding, may be combined with DC_GCL_NO_SPECIALS
> - if the flag DC_GCL_NO_SPECIALS is set, archive link is not added to the list ... (not needed when DC_GCL_ARCHIVED_ONLY is already set)
> - if the flag DC_GCL_ADD_ALLDONE_HINT is set, ChatId::ALLDONE_HINT is added as needed.
>
> `query`: ... When `is:unread` is contained in the query, the chatlist is filtered such that only chats with unread messages show up.
> `query_contact_id`: An optional contact ID for filtering the list. Only chats including this contact ID are returned."

Observed SQL branch order and behavior in `try_load` ([chatlist.rs#L130-L274](https://github.com/chatmail/core/blob/v2.73.0/src/chatlist.rs#L130)):
1. **`query_contact_id` set**: returns chats shared with that contact, `c.id>9`, `c.blocked!=1`; **does not filter archived**; ignores other flags/query; no archive link insertion.
2. **else `DC_GCL_ARCHIVED_ONLY`**: `c.id>9 AND c.blocked!=1 AND c.archived=1`; comment says includes archived device-chat; no archive link.
3. **else `query` set**: trims; if empty errors `"query mustn't be empty"`; filters chat name or address with LIKE, `c.id>9`, `c.id!=device_chat_if_forwarding`, `c.blocked!=1`, optional `is:unread` (`state=InFresh AND hidden=0`); **does not filter archived**, does not add archive link.
4. **else normal**:
   - if `DC_GCL_FOR_FORWARDING`: filters `c.blocked=0`, excludes archived (`NOT c.archived=ChatVisibility::Archived`, i.e. 1), excludes `Chattype::InBroadcast` except chats containing SELF, sorts pinned first and Saved Messages (`c.id=sort_id_up`) first; still adds `ARCHIVED_LINK` unless `NO_SPECIALS`.
   - otherwise: `c.id>9 AND c.id!=skip_id AND (c.blocked=0 OR c.blocked=2) AND NOT c.archived=1` (pinned chats sorted first) → **normal list includes contact requests (`blocked=2`)**, excludes blocked (`1`), excludes archived, **does not filter `muted_until`**.
   - After normal/forwarding query: if `!flag_no_specials && get_archived_cnt>0`, if `ids.is_empty() && flag_add_alldone_hint` push `ALLDONE_HINT (7)`, then `ids.insert(0, ARCHIVED_LINK (6))`. `get_archived_cnt` counts `chats WHERE blocked!=1 AND archived=1` ([chatlist.rs#L394](https://github.com/chatmail/core/blob/v2.73.0/src/chatlist.rs#L394)).
5. Muted chats: chatlist SQL never checks `muted_until`; muted chats are returned in normal (and archived) lists. Their muted status is a flag on the item: `isMuted = chat.is_muted()` in `get_chat_list_item_by_id` ([types/chat_list.rs#L151](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/chat_list.rs#L151)) and in `FullChat`/`BasicChat` (`isMuted`, [types/chat.rs#L48](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/chat.rs#L48)).
6. Archived automatic behavior: incoming fresh message in an archived **unmuted** chat unarchives it; if muted, stays archived and if first unread message in that archived muted chat, emits `MsgsChanged` for `ARCHIVED_LINK` ([chat.rs#L570-L618](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L570)). `marknoticed_chat(ARCHIVED_LINK)` marks all archived chats' fresh messages as noticed.

`ChatListItemFetchResult` ([types/chat_list.rs#L17](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/chat_list.rs#L17)):
- `kind: "ChatListItem"` with `id`, `name`, `profileImage` (`avatarPath` deprecated), `color`, `chatType`, `lastUpdated`, `summaryText1`, `summaryText2`, `summaryStatus` (u32 message state), `freshMessageCounter`, `isSelfTalk`, `isDeviceTalk`, `isSendingLocation`, `isSelfInGroup` (deprecated), `isArchived`/`archived`, `isPinned`/`pinned`, `isMuted`, `isContactRequest`, `dmChatContact`, `freshness`, `lastMessageType`, `lastMessageId`.
- `kind: "ArchiveLink"` with `freshMessageCounter`.
- `kind: "Error"` with `id`, `error` (per-entry failure captured in `get_chatlist_items_by_entries`, not a whole-call error).

`ChatModified` events are emitted for mute changes (`set_muted`), visibility changes, rename/description/profile image/member changes, etc. `set_chat_mute_duration(account_id, chat_id, duration)` `duration` enum: `"NotMuted"`, `"Forever"`, or `{"Until": {"duration": <seconds>}}`? Check generated `MuteDuration` ([types/chat.rs#L170](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/chat.rs#L170)): Rust variants `NotMuted`, `Forever`, `Until { duration: u32 }`; RPC serializes unit variants as strings and struct variant likely `{"Until": {"duration": ...}}`; `try_into_core_type` converts `duration` seconds from now (`SystemTime::now() + Duration::from_secs(duration)`) ([types/chat.rs#L176](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/chat.rs#L176)). Chat mute is stored in `chats.muted_until` (0 not muted, -1 forever, else unix timestamp) ([chat.rs#L3768](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L3768)).

### Message list: `get_message_ids`

Signature: `get_message_ids(account_id, chat_id, _info_only: bool, add_daymarker: bool) -> Result<Vec<u32>>` ([api.rs#L1284](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1284)).

Doc quote:

> "Get all message IDs belonging to a chat. The list is already sorted and starts with the oldest message. Clients should not try to re-sort the list as this would be an expensive action and would result in inconsistencies between clients. Note that the messages are not necessarily sorted by their ID or by their displayed timestamp; UIs need to handle both the case of descending message IDs and of decreasing timestamps. Optionally, 'daymarkers' added to the ID array may help to implement virtual lists. ... * `_info_only`: Deprecated, pass `false` here. * `add_daymarker` - If `true`, add day markers as `MsgId::DAYMARKER` to the result, e.g. [1234, 1237, 9, 1239]. The day marker timestamp is the midnight one for the corresponding (following) day in the local timezone."

Implementation `get_chat_msgs_ext` ([chat.rs#L2863](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2863)): selects `msgs WHERE chat_id=? AND hidden=0`, sorts by `(timestamp, id)` ascending (oldest first); inserts `ChatItem::DayMarker` (RPC ID `MsgId::DAYMARKER = 9`) before each local-calendar day when `add_daymarker` true. **Hidden messages excluded** (reactions, sync messages, webxdc status updates, edit copies, etc.). `_info_only` is ignored. `get_message_list_items` returns `MessageListItem` (`kind: "message" {msg_id}` or `kind: "dayMarker" {timestamp}` where timestamp is day-marker midnight in milliseconds) ([api.rs#L1333](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1333), [types/message.rs#L581](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L581)). `get_message(account_id, msg_id)` loads any non-trash message directly (including hidden ones) via `MessageObject::from_msg_id` ([api.rs#L1353](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1353)). `get_existing_msg_ids` checks `msgs WHERE id=? AND chat_id!=3` ([message.rs#L1957](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1957)). `get_messages`/`message_ids_to_search_results` exist for batches/search.

### `download_full_message`, `download_state`

Download state enum ([src/download.rs#L43](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L43), RPC string enum [types/message.rs#L361](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L361)): `Done` (0), `Available` (10, "Message is partially downloaded and can be fully downloaded at request."), `Failure` (20), `Undecipherable` (30), `InProgress` (1000). `MessageObject.downloadState` is this enum string ([types/message.rs#L144](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L144)).

Assignment in `receive_imf` ([receive_imf.rs#L1956](https://github.com/chatmail/core/blob/v2.73.0/src/receive_imf.rs#L1956)): trashed message → `Done`; `decryption_error` → `Undecipherable`; `PreMessageMode::Pre` → `Available`; otherwise `Done`. Pre-message/post-message metadata and threshold: [`PRE_MSG_ATTACHMENT_SIZE_THRESHOLD = 140_000`](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L24) ("Current value is a bit less than the minimum auto-download setting from the UIs (which is 160 KiB)"); `MessageObject.fileBytes` for pre-message is the size of the file to be downloaded.

`download_full_message(account_id, message_id) -> Result<()>` ([api.rs#L1534](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1534), [download.rs#L61](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L61)):
- Doc quote: "Asks the core to start downloading a message fully. This function is typically called when the user hits the 'Download' button that is shown by the UI in case `download_state` is `'Available'` or `'Failure'`. On success, the @ref DC_MSG "view type of the message" may change or the message may be replaced completely by one or more messages with other message IDs. ... To reflect these changes a @ref DC_EVENT_MSGS_CHANGED event will be emitted."
- Errors: `Done` or `Undecipherable` → `"Nothing to download."`; `InProgress` → `"Download already in progress."`; missing `rfc724_mid` → `"Download not possible, message has no rfc724_mid"`.
- On `Available`/`Failure`: sets state `InProgress`, inserts `(rfc724_mid, msg_id)` into `download` table, interrupts inbox scheduler. Actual fetch happens on subsequent IMAP loop; state updates emit `MsgsChanged`; if download fails and `available_post_msgs` contains the mid, state becomes `Failure` so it can be retried ([download.rs#L228-L235](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L228), [download.rs#L310-L340](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L310)).
- No RPC push event specific to download completion; rely on `MsgsChanged` and refetch message.

### `markseen_msgs`

Signature: `markseen_msgs(account_id, msg_ids: Vec<u32>) -> Result<()>` ([api.rs#L1260](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1260), [message.rs#L1806](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1806)).

RPC doc ([api.rs#L1233-L1259](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L1233)):

> "Mark messages as presented to the user. Typically, UIs call this function on scrolling through the message list, when the messages are presented at least for a little moment. ... - For single chats, the IMAP state is updated, MDN is sent (if set_config()-options `mdns_enabled` is set) and the internal state is changed to @ref DC_STATE_IN_SEEN to reflect these actions. - For contact requests, no IMAP or MDNs is done and the internal state is not changed therefore. See also marknoticed_chat(). - ... This function updates `last_msg_id` configuration value to the maximum of the current value and IDs passed to this function. ... One #DC_EVENT_MSGS_NOTICED event is emitted per modified chat."

Actual code ([message.rs#L1806-L1950](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1806)): empty list → no-op; always updates `Config::LastMsgId` to max of old and passed IDs (even for nonexistent IDs); per ID: loads row only `WHERE m.id=? AND m.chat_id>9`; starts ephemeral timer; then only if `state` is `InFresh` or `InNoticed`, sets state `InSeen`, queues IMAP markseen, and queues MDN if `chats.blocked == Blocked::Not && !hidden && wants_mdn && cmd == SystemMessage::Unknown && mdns_enabled` (or `BccSelf` MDN to SELF). Then emits `MsgsNoticed(chat_id)` for each modified chat (excluding hidden) plus `ChatlistItemChanged`. **Discrepancy observed:** unlike the RPC doc, the code does not explicitly skip `Blocked::Request` chats for the state transition; only IMAP/MDN is restricted by `Blocked::Not`. Existing test `test_markseen_msgs` ([message/message_tests.rs#L210](https://github.com/chatmail/core/blob/v2.73.0/src/message/message_tests.rs#L210)) comments "that has no effect in contact request" but asserts chatlist length/blocked state, not message state. Treat as unverified/known doc mismatch until live-probed.

---

## 4. Outbound messages

### `send_msg` and `MessageData`

Signature: `send_msg(account_id: u32, chat_id: u32, data: MessageData) -> Result<u32>` ([api.rs#L2394](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L2394)). Returns message ID of created message immediately; network delivery is asynchronous via SMTP queue.

`MessageData` struct ([types/message.rs#L612](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L612)): `text: Option<String>`, `html: Option<String>`, `viewtype: Option<MessageViewtype>`, `file: Option<String>`, `filename: Option<String>`, `location: Option<(f64,f64)>`, `overrideSenderName: Option<String>`, `quotedMessageId: Option<u32>`, `quotedText: Option<String>`. Field doc: "Quoted message id. Takes preference over `quoted_text` (see below)." Behaviour in `create_message` ([types/message.rs#L632](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L632)):
- Viewtype: `viewtype` if given, else `File` if file set, else `Text`.
- `text` missing → empty string; `html` sets HTML; `file` copied/deduplicated into blob dir (`<hash>.<ext>`); `location` sets lat/lon; `overrideSenderName` sets override.
- Quote: if `quoted_message_id` set, loads `Message::load_from_db(id)` and calls `set_quote(Some(&quoted_message))`; error context `"Failed to load quoted message"` / `"Failed to set quote"`. Else if `quoted_text` set, calls `set_quote_text(Some((text, protect=false)))` without In-Reply-To.
- `set_quote` ([message.rs#L1262](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1262)): requires quoted message has non-empty `rfc724_mid` ("Message without Message-Id cannot be quoted"); sets `in_reply_to = quote.rfc724_mid`; quote text is `quote.get_text()` or if empty a 500-char truncated summary; `ProtectQuote` set if quoted message had `GuaranteeE2ee`. The quote becomes `Param::Quote` and In-Reply-To header.
- `chat::send_msg` ([chat.rs#L2402](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2402)): rejects special chat ID; `prepare_send_msg` sets state `OutPending` (after drafts/usability checks), creates SMTP jobs, emits `MsgsChanged` if jobs non-empty and not hidden, interrupts SMTP; if sending preparation fails, `set_msg_failed` may mark it `OutFailed` and emit `MsgFailed`; failures during MIME rendering/encryption return RPC error while message is marked failed ([chat.rs#L2529](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2529), [chat.rs#L2635](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2635)).
- `send_msg` doc quote ([chat.rs#L2392](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2392)): "Sends a message object to a chat. Sends the event #DC_EVENT_MSGS_CHANGED on success. However, this does not imply, the message really reached the recipient - sending may be delayed eg. due to network problems."

### `MessageObject` and `parent_id` on received replies

`MessageObject` [types/message.rs#L34](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L34) / generated `Message` includes `id`, `chatId`, `fromId`, `quote: MessageQuote | null`, `parentId: u32 | null`, `text`, `isEdited`, `hasLocation`, `hasHtml`, `viewType`, `state` (u32), `error`, `timestamp`, `sortTimestamp`, `receivedTimestamp`, `hasDeviatingTimestamp`, `subject`, `isInfo`, `isForwarded`, `isBot`, `systemMessageType`, `infoContactId`, `duration`, `dimensionsHeight`, `dimensionsWidth`, `overrideSenderName`, `sender: Contact`, `file`, `fileMime`, `fileBytes`, `fileName`, `webxdcHref`, `downloadState`, `originalMsgId`, `savedMessageId`, `isPinned`, `reactions`, `vcardContact`.

`parentId` is computed in `MessageObject::from_msg_id`: `message.parent(context).await?.map(|m| m.get_id().to_u32())` ([types/message.rs#L150](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api/types/message.rs#L150)). `Message::parent` ([message.rs#L1313](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1313)):

> "Returns parent message according to the `In-Reply-To` header if it exists in the database and is not trashed.
> `References` header is not taken into account."

`in_reply_to` is loaded from DB `mime_in_reply_to` column via `parse_message_id` (single message-id extraction) ([message.rs#L556](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L556)). Thus `parentId` is `null` if no In-Reply-To, if parent is absent/trashed, or if the reply only set `References` (core's receive-side `get_parent_message` for chat assignment considers both In-Reply-To and References, but `Message::parent` for RPC `parentId` does not). `MessageQuote` is `JustText { text }` when quoted text exists but parent not found; `WithMessage { text, messageId, chatId, authorDisplayName, authorDisplayColor, overrideSenderName, image, isForwarded, viewType }` when quoted message exists (`quoted_message()` returns parent only if `Param::Quote` set and not forwarded; [message.rs#L1302](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1302)). `MessageQuote::WithMessage.chatId` doc notes quoted message may be from a different chat, e.g. "Reply Privately".

### Outgoing states (`DC_STATE_OUT_*`) and retry behavior

`MessageState` enum ([message.rs#L1410](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1410), generated constants `C.DC_STATE_*`):

| Constant | Value | Doc quote / meaning |
|---|---|---|
| `DC_STATE_UNDEFINED` | 0 | "Undefined message state." |
| `DC_STATE_IN_FRESH` | 10 | "Incoming *fresh* message. Fresh messages are neither noticed nor seen and are typically shown in notifications." |
| `DC_STATE_IN_NOTICED` | 13 | "Incoming *noticed* message. E.g. chat opened but message not yet read..." |
| `DC_STATE_IN_SEEN` | 16 | "Incoming message, really *seen* by the user. Marked as read on IMAP and MDN may be sent." |
| `DC_STATE_OUT_DRAFT` | 19 | "Message saved as draft." |
| `DC_STATE_OUT_PENDING` | 20 | "The user has pressed the 'send' button but the message is not yet sent and is pending in some way. Maybe we're offline (no checkmark). This state means that the message is being (re-)sent to all chat members..." |
| `DC_STATE_OUT_FAILED` | 24 | "*Unrecoverable* error (*recoverable* errors result in pending messages)." |
| `DC_STATE_OUT_DELIVERED` | 26 | "Outgoing message successfully delivered to server (one checkmark). Note, that already delivered messages may get into the OutFailed state if we get such a hint from the server." |
| `DC_STATE_OUT_MDN_RCVD` | 28 | "Outgoing message read by the recipient (two checkmarks; this requires goodwill on the receiver's side). Not used in the db for new messages." (`get_state()` derives `OutMdnRcvd` when `msgs_mdns` has row; [message.rs#L146-155](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L146)) |

- `MsgDelivered` emitted when a message transitions `OutPending` → `OutDelivered` via `set_delivered()` (only if SQL update from state 20 succeeds) ([message.rs#L143](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L143)); SMTP `send_msg_to_smtp` calls it after successful send when no pending `smtp2` job remains for the msg ([smtp.rs#L621](https://github.com/chatmail/core/blob/v2.73.0/src/smtp.rs#L621)). `MsgFailed` emitted by `set_msg_failed()` if current state `can_fail()` (`OutPending | OutDelivered | OutFailed`); sets state `OutFailed`, stores error string in `MessageObject.error`, emits `MsgFailed` ([message.rs#L1980](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1980)).
- Retry behavior: SMTP jobs live in `smtp2`; `send_msg_to_smtp` doc: "Sends message identified by `smtp` table rowid over SMTP connection. Removes row if the message should not be retried, otherwise increments retry count." ([smtp.rs#L449](https://github.com/chatmail/core/blob/v2.73.0/src/smtp.rs#L449)). Retry count is incremented only after SMTP connection succeeds; if `retries > 6` the row is deleted and `set_msg_failed(..., "Number of retries exceeded the limit.")` ([smtp.rs#L454-L499](https://github.com/chatmail/core/blob/v2.73.0/src/smtp.rs#L454)). In practice up to 6 SMTP send attempts after successful connections; connection failures return early without incrementing retries.
- SMTP result classifications: `Success`; `Failure` for permanent server errors (except `5.5.0` workaround treated as retry) and local `send::Error::Other`; `Retry` for transient 4xx, network errors, missing connection, `5.5.0` permanent workaround ([smtp.rs#L259-L389](https://github.com/chatmail/core/blob/v2.73.0/src/smtp.rs#L259)). On `Failure`, RPC/SMTP calls `set_msg_failed` and `MsgFailed` emitted; job removed. On `Retry`, job stays and SMTP loop retries later.
- SMTP loop: when `send_smtp_messages` fails, sets retry timeout starting `Some(30)` seconds and after sleeping grows `timeout = max(t, slept + rand(slept/2..=slept))`; success resets timeout and waits for next interrupt ([scheduler.rs#L600-L690](https://github.com/chatmail/core/blob/v2.73.0/src/scheduler.rs#L600)). `interrupt_smtp()` wakes loop immediately on new send (`send_msg` calls it).
- `is_sending_finished()` ([api.rs#L2762](https://github.com/chatmail/core/blob/v2.73.0/deltachat-jsonrpc/src/api.rs#L2762), [accounts.rs#L509](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L509)): doc "Returns true if all accounts have empty outgoing message queue. This API is intended to be used by UIs to request that operating system does not put the application in background while there are still outgoing messages that are not sent out." Implementation checks `smtp::queue::is_empty` for every account, where `is_empty` is `!sql.exists("SELECT COUNT(*) FROM smtp2")` ([smtp/queue.rs#L320](https://github.com/chatmail/core/blob/v2.73.0/src/smtp/queue.rs#L320)). It is **global across all accounts**, takes no account ID, and becomes true when SMTP queue rows are removed (after `MsgDelivered`/`MsgFailed`), not when the UI has received the event.
- `set_msg_failed` error text also stored in `MessageObject.error`; a later `update_msg_state` with state >= OutPending clears `error` ([message.rs#L1985](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L1985)).

---

## 5. Config: `download_limit`, auto-download, `download_state`

`Config` enum docs ([src/config.rs#L43](https://github.com/chatmail/core/blob/v2.73.0/src/config.rs#L43)). Relevant keys:

- `DownloadLimit` ([config.rs#L383-L396](https://github.com/chatmail/core/blob/v2.73.0/src/config.rs#L383)) — direct quote:

  > "Defines the max. size (in bytes) of messages downloaded automatically.
  > For messages with large attachments, two messages are sent: a Pre-Message containing metadata and text and a Post-Message additionally containing the attachment. NB: Some "extra" metadata like avatars and gossiped encryption keys is stripped from post-messages to save traffic. Pre-Messages are shown as placeholder messages. They can be downloaded fully using `MsgId::download_full()` later. Post-Messages are automatically downloaded if they are smaller than the download_limit. Other messages are always auto-downloaded.
  > 0 = no limit. Changes only affect future messages."

  Strum default `"0"`; `get_config("download_limit")` returns `Some("0")` if unset because `Context::get_config` falls back to strum default ([config.rs#L532](https://github.com/chatmail/core/blob/v2.73.0/src/config.rs#L532)). `get_info` reports it as string.

- `MdnsEnabled` default `"1"`: "True if Message Delivery Notifications (read receipts) should be sent and requested. MDNs to self used for seen status synchronization between devices are sent in any case when multi-device mode (bcc_self) is enabled." ([config.rs#L183](https://github.com/chatmail/core/blob/v2.73.0/src/config.rs#L183)).
- `DeleteDeviceAfter`: seconds after which device message deleted; 0 default never ([config.rs#L195](https://github.com/chatmail/core/blob/v2.73.0/src/config.rs#L195)).
- `MediaQuality` default `"0"` (Balanced=0, Worse=1).
- `BccSelf` default `"0"`, auto-enabled on backup import/export/second device/sync message.
- `Bot`: bot account flag; affects `receive_imf` event importance and pre-message/post-message download behavior.
- `Displayname`, `Selfavatar`, `PrivateTag` (profile metadata); `IsMuted` profile-level config (not per-chat mute; per-chat mute is `chats.muted_until`).
- `ui.*` keys are handled separately via UI config (`set_ui_config`/`get_ui_config`), not `Config::from_str`.

Auto-download code in IMAP fetch ([src/imap.rs#L585-L694](https://github.com/chatmail/core/blob/v2.73.0/src/imap.rs#L585)):
```rust
let download_limit: Option<u32> = context
    .get_config_parsed(Config::DownloadLimit)
    .await?
    .filter(|&l| 0 < l); // 0 or unset -> None (no limit)
```
For each prefetched mail that `prefetch_should_download()` accepts (`!blocked_contact && (is_legacy_securejoin || is_encrypted)`; `\Draft` skipped; [imap.rs#L1556](https://github.com/chatmail/core/blob/v2.73.0/src/imap.rs#L1556)):
- If header has `Chat-Is-Post-Message`:
  - record mid in `available_post_msgs`;
  - if `Bot` config true **and** (`limit is None || size <= limit`) → fetch in first `uids_fetch` batch (immediate);
  - else if `limit is None || size <= limit` → `download_later.push` (fetched after small messages, same IMAP cycle via `download` table);
  - else (`size > limit`) → skip automatic download (post-message remains available to request via `download_full_message`; `largest_uid_skipped` advances UID next).
- Else (not post-message):
  - if `limit is None || size <= limit` → `uids_fetch.push` (fetch now);
  - else `download_later.push` and `largest_uid_skipped = Some(uid)`; still later fetched by `download_msgs` in same sync cycle (`INSERT OR IGNORE INTO download (rfc724_mid, msg_id) VALUES (?,0)` at [imap.rs#L784](https://github.com/chatmail/core/blob/v2.73.0/src/imap.rs#L784); scheduler calls `download_msgs` after fetch at [scheduler.rs#L549](https://github.com/chatmail/core/blob/v2.73.0/src/scheduler.rs#L549)).
- `DownloadLimit` only changes future messages (doc explicitly says so).

Pre-message semantics: when outgoing message has file and `will_be_encrypted()` and file >= 140,000 bytes, core splits into Pre-Message + Post-Message ([chat.rs#L2538](https://github.com/chatmail/core/blob/v2.73.0/src/chat.rs#L2538), [download.rs#L20](https://github.com/chatmail/core/blob/v2.73.0/src/download.rs#L20)); Pre-Message stored with `download_state=Available`, Post-Message replaces attachment or is fetched per limit. `MessageObject.text` for pre-message includes download info via `additional_text` (`get_additional_text`, [message.rs#L639](https://github.com/chatmail/core/blob/v2.73.0/src/message.rs#L639)); if `fileBytes` is set on a pre-message it is the intended post-message attachment size.

---

## 6. Core database location, `accounts.toml`, multi-account / profile ownership

### `DC_ACCOUNTS_PATH` and default paths

RPC server entry point [deltachat-rpc-server/src/main.rs#L99](https://github.com/chatmail/core/blob/v2.73.0/deltachat-rpc-server/src/main.rs#L99):
```rust
let path = std::env::var("DC_ACCOUNTS_PATH").unwrap_or_else(|_| "accounts".to_string());
let writable = true;
let accounts = Accounts::new(PathBuf::from(&path), writable).await?;
```
So if `DC_ACCOUNTS_PATH` is unset, the server uses relative directory `accounts` (relative to server process cwd). `@deltachat/stdio-rpc-server` sets `DC_ACCOUNTS_PATH: directory` in the spawned server's environment (`node_modules/@deltachat/stdio-rpc-server/index.js`, `DeltaChatOverJsonRpc` constructor).

On startup ([accounts.rs#L64-L112](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L64)):
- If accounts dir does not exist: create it and create `accounts.toml` (and `accounts.lock` on non-iOS).
- If dir exists but `accounts.toml` missing: must be empty (`"{dir:?} is not empty"` error), otherwise error.
- If dir exists with `accounts.toml`: parse it; errors if malformed.
- `accounts.toml` is locked by `accounts.lock` via `fd_lock` on non-iOS ([accounts.rs#L628-L659](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L628)): second process using same accounts dir fails with `"Delta Chat is already running... (accounts.lock file is already locked)"`. iOS skips lock.

### `accounts.toml` format

[accounts.rs#L578-L603](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L578): `CONFIG_NAME = "accounts.toml"`, `LOCKFILE_NAME = "accounts.lock"`, `DB_NAME = "dc.db"`. `InnerConfig` serialized TOML fields ([accounts.rs#L596-L608](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L596)):
```toml
selected_account = 1
next_id = 2
accounts = [
  { id = 1, dir = "<uuid-v4>", uuid = "<uuid-v4>" },
]
accounts_order = [1]
```
- `AccountConfig` doc ([accounts.rs#L931](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L931)): `id` unique numeric ID; `dir` "Root directory for all data for this account. The path is relative to the account manager directory."; `uuid` universally unique identifier.
- Previous versions stored absolute `dir` paths; on load `from_file` converts absolute to relative by stripping parent ([accounts.rs#L730-L755](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L730)).
- New account (`Config::new_account`, [accounts.rs#L812](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L812)): id = current `next_id` (starts 1), `dir = Uuid::new_v4().to_string()`, pushes id to `accounts_order`, syncs, then `select_account(id)`; new account is selected automatically.
- `selected_account` 0 means none; `get_selected_account_id()` maps 0 → `None` ([accounts.rs#L140](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L140)); `select_account(id)` validates id exists and syncs immediately ([accounts.rs#L878](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L878)).

### Database & blob location

Account DB path = `accounts_dir.join(account.dir).join("dc.db")` ([accounts.rs#L941-L944](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L941)), i.e. `<DC_ACCOUNTS_PATH>/<uuid>/dc.db`. `Context::new_closed` derives blobdir as `<db filename>-blobs` in same directory, i.e. `<DC_ACCOUNTS_PATH>/<uuid>/dc.db-blobs` ([context.rs#L383-L400](https://github.com/chatmail/core/blob/v2.73.0/src/context.rs#L383)); WAL file is `dc.db-wal` (`derive_walfile`, [context.rs#L1229](https://github.com/chatmail/core/blob/v2.73.0/src/context.rs#L1229)). `get_info(account_id)` returns `database_dir` (full `dc.db` path), `blobdir`, and `database_version` for verification. `Account::Configured` state and `get_all_accounts` derive display name/avatar/color/private tag from config.

`remove_account` deletes the entire `<uuid>/` directory (with retry) and removes accounts.toml entry ([accounts.rs#L197-L231](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L197)). `migrate_account(path)` expects `path` (DB file) and `blobdir` (`<path parent>/<dbname>-blobs`) to exist, creates new UUID account dir, renames db/blob/wal into it, returns new ID ([accounts.rs#L234-L300](https://github.com/chatmail/core/blob/v2.73.0/src/accounts.rs#L234)).

### Multi-account selection and profile ownership implications

- Core owns `accounts.toml`, `accounts.lock` and all account directories under `DC_ACCOUNTS_PATH`. External processes should not edit them while RPC server runs (lockfile + concurrent DB access).
- Account IDs are determined by `next_id` in `accounts.toml`, not by UUID; they persist across server restarts but are local to that accounts directory. A backup/import creates a new account ID in the target accounts manager (import flow uses `add_account`/migrate/`get_backup` on an account context; `getAllAccountIds` should be queried).
- `select_account` persists only UI selection; it does **not** change which account is used by RPC calls—every account-scoped RPC takes `account_id` explicitly. `get_selected_account_id` can be used as default when the adapter chooses a profile; `get_all_accounts` returns all profile metadata.
- For profile ownership, the safe contract is: give the RPC server a dedicated `DC_ACCOUNTS_PATH`; use `addAccount`/`initTransports`/`addTransportFromQr`/`selectAccount`/`removeAccount`/backup RPCs; check `getMigrationError` after opening an account; never share an accounts dir between two live server processes (lock) and never point two independent services at the same path.
- `getSystemInfo` reports `deltachat_core_version` `v2.73.0`; package-level `@deltachat/stdio-rpc-server` binary is also `2.73.0` (probe output). No pinned Core version mismatch observed.

---

## Explicit unknowns / unverified items

- **Live network behavior not tested by this worker** (per task instruction, another agent handles live tests): account creation on relays (`initTransports`/`addTransportFromQr` with `DCACCOUNT:`), `configure` legacy flow, SecureJoin handshake end-to-end, backup QR transfer (`provideBackup`/`getBackup`), SMTP retry timing and actual `MsgDelivered`/`MsgFailed` event ordering, `markseen_msgs` MDN side effects. All statements above about those are from v2.73.0 source, not live relay probes.
- **Markseen contact-request discrepancy**: RPC doc says contact requests do not change internal state; source path in `markseen_msgs` does not explicitly exclude `Blocked::Request` from `InFresh`/`InNoticed → InSeen`, while restricting IMAP/MDN queues to `Blocked::Not`. Needs a live/local probe to confirm actual state/flags for contact-request chats.
- **`get_chat_securejoin_qr_code` on unconfigured account**: source calls `key::ensure_secret_key_exists` with `.ok()` and `get_self_addrs().next().context("No self addr configured")?`; behavior when no transport/self addr exists is inferred from code, not executed.
- **`get_contact_encryption_info` for SELF**: source asserts `!contact_id.is_special()`, so SELF fails; `make_vcard`/`parse_vcard` round-trip for SELF and key decoding to fingerprint was not executed.
- **`QrObject` field casing**: confirmed from Rust `From<Qr> for QrObject` and local generated `types.ts` that variant fields are snake_case (`contact_id`, `fingerprint`, `invitenumber`, `authcode`, `grpname`, `grpid`, `is_v3`, `node_addr`, `auth_token`), while variant `kind` values are camelCase (e.g. `askVerifyContact`, `backup2`, `backupTooNew`, `webrtcInstance`). `Login` exposes only `address` (no `options`). `QrObject` has no `addrs` relay list. Do not assume camelCase field names for `Qr` results.
- **`get_messages` / `get_message_summary_text` exact batch behavior** was not expanded beyond signatures; use `get_message_ids` + `get_message` as the verified path.
- **Exact MuteDuration JSON shape**: generated types confirm enum `NotMuted | Forever | Until { duration: u32 }` transformed by `try_into_core_type` to `SystemTime::now() + duration` seconds; exact serde representation of `Until` (externally tagged default: `{"Until": {"duration": ...}}`) inferred from Rust derive, not live-probed.
- **Event-channel overflow context ID**: source constructs overflow event with `id: 0`; the adapter must not assume `contextId` is an account ID for `EventChannelOverflow`.

---

## Most important adapter findings / RPC gaps summary

1. **Provisioning**: use `addAccount()` → `initTransports(accountId, qr?)` for initial onboarding (or `addTransportFromQr` for `DCACCOUNT:`/`DCLOGIN:`), `checkQr` before dispatching QR, `isConfigured`/`ConfigureProgress` for state. `configure` is deprecated and reads legacy config keys.
2. **Identity**: contacts are key-contacts identified by OpenPGP fingerprint, but the RPC exposes **no structured fingerprint/public-key field** on `Contact`/`VcardContact`; only `make_vcard` (decode base64 key), localized `get_contact_encryption_info`/`get_chat_encryption_info` text, and `checkQr` fingerprint (human-readable formatting, only on invite QR variants). `QrObject` also drops `Qr::AskVerify*.addrs` and `Login.options`.
3. **Events**: consume `getNextEventBatch`; `MsgEdited` does not exist—edits emit `MsgsChanged`, `IncomingMsg` is emitted only for "important" fresh incoming messages (not all `MsgsChanged`), `IncomingMsgBunch` follows a received batch, `MsgDelivered`/`MsgFailed` reflect state transitions, `ConnectivityChanged` requires refetching `getConnectivity`/`getConnectivityHtml`. Muted state is not excluded from `IncomingMsg`; adapter must check `is_chat_muted`/`isMuted`. Overflow events have `contextId: 0`.
4. **Chatlist**: `get_chatlist_entries` with flags 0 includes contact requests (`blocked=2`) and muted chats but excludes archived; `DC_GCL_ARCHIVED_ONLY=1` lists archived; `ARCHIVED_LINK=6` / `ALLDONE_HINT=7` are synthetic entries; `isMuted`, `archived`, `pinned`, `isContactRequest` are flags on `get_chatlist_items_by_entries` items. Query branches (`query`/`query_contact_id`) do not filter archived; empty query errors.
5. **Messages/downloads**: `get_message_ids` excludes hidden messages and returns oldest-first with optional daymarker ID 9; `download_full_message` only starts async download and emits `MsgsChanged`; pre-message `Available` + `fileBytes`/text placeholder; `download_limit` default 0=no limit, controls automatic post-message download (bot special-case; atomic messages still auto-downloaded after small ones). `markseen_msgs` updates `last_msg_id` and emits `MsgsNoticed`; verify contact-request behavior if it matters.
6. **Outbound**: `send_msg` returns immediately; state starts `OutPending` then `OutDelivered`/`OutFailed`; `quotedMessageId` sets `In-Reply-To` + quote; received `parentId` is computed from `In-Reply-To` only (not `References`); `is_sending_finished` is global across all accounts and checks empty `smtp2` queue; core retries transient SMTP failures with backoff and fails after >6 retries.
7. **Profile ownership**: `DC_ACCOUNTS_PATH` contains `accounts.toml` + `accounts.lock` + `<uuid>/dc.db` + `<uuid>/dc.db-blobs`; server locks directory; `addAccount` auto-selects new ID; account IDs are `next_id` from `accounts.toml`; `selectAccount` persists selection but all RPCs need explicit account ID; `getMigrationError` must be checked after opening an account; backups include DB+blobs and import requires an unconfigured/non-IO account and a follow-up `start_io`.
