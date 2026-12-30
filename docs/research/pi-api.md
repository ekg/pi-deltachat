# Pi 1.12.0 Extension API Reference (for `pi-deltachat`)

Verified against Pi **1.12.0** installed at
`~/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent`
(Node v25.4.0). All signatures below are copied from the shipped
`dist/core/extensions/types.d.ts` and behavior was checked both in the docs and
by running isolated probes in `/tmp` (see [Validation log](#validation-log)).

Installed docs used:

- `docs/extensions.md` — events, context, `ExtensionAPI`, tools, UI, modes
- `docs/packages.md` — package manifest, dependencies, `pi install` / `-e`
- `docs/cli.md` — CLI options, extension flags, help
- `docs/rpc.md`, `docs/rpc-commands.md`, `docs/rpc-extension-ui.md`, `docs/json.md`
- `docs/session-format.md`, `docs/message-types.md`
- Upstream links referenced by those docs:
  [`packages/coding-agent/src/core/extensions/types.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/extensions/types.ts),
  [`packages/coding-agent/src/modes/rpc/rpc-types.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/modes/rpc/rpc-types.ts),
  [`packages/coding-agent/src/core/session-manager.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts)

Local type-definition anchors (in this install):

- `dist/core/extensions/types.d.ts` — `ExtensionAPI`, `ExtensionContext`, `ExtensionUIContext`, `ToolDefinition`, events
- `dist/core/extensions/loader.js` — jiti loading, `registerFlag`/`getFlag`, `registerTool`/`registerCommand` validation
- `dist/core/extensions/runner.js` — event dispatch, command resolution/suffixes
- `dist/core/agent-session.js` — `sendCustomMessage`, persistence, reload, command arg parsing
- `dist/core/agent-session-services.js` — CLI flag value application
- `dist/cli/args.js` — unknown/extension flag parsing

---

## 1. Package manifest, loading, TypeScript, imports

### Manifest (`package.json`)

```json
{
  "name": "pi-deltachat",
  "version": "0.1.0",
  "type": "module",
  "keywords": ["pi-package", "deltachat", "pi-extension"],
  "pi": { "extensions": ["./src/extension.ts"] },
  "dependencies": {
    "@deltachat/jsonrpc-client": "2.73.0",
    "@deltachat/stdio-rpc-server": "2.73.0"
  },
  "peerDependencies": {
    "@earendil-works/pi-coding-agent": "*",
    "@earendil-works/pi-ai": "*",
    "typebox": "*"
  },
  "devDependencies": { "@types/node": "25.0.3", "typescript": "5.9.3" }
}
```

Rules from [`docs/packages.md`](file:///home/bot/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent/docs/packages.md):

- `pi.extensions` paths are relative to the package root and may use globs. The first existing match is loaded by the package resolver; extension files export `default function (pi: ExtensionAPI)`.
- **Runtime deps imported by the extension go in `dependencies`** (`@deltachat/jsonrpc-client`, `@deltachat/stdio-rpc-server`). `pi install` from npm/git installs them; `devDependencies` are not installed.
- **Host-provided packages belong in `peerDependencies` with `"*"`**: `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-tui`, `typebox`. Do **not** put them in `dependencies`. Pi emits this warning if you do:
  > `Host-provided extension packages must be declared in peerDependencies with a "*" range, not dependencies: ... Installed copies can bypass the extension loader and create duplicate runtime modules.`
  (see `dist/core/resource-loader.js:43-54`).
- `keywords: ["pi-package"]` is what makes the package discoverable in the package gallery; harmless otherwise.
- `pi.changelogPath` is optional (defaults to `CHANGELOG.md`).

### How `pi install` and `pi -e` load TS

- `pi install /path/to/pi-deltachat` records a local package in `~/.pi/agent/settings.json` (`--local`/`-l` → `.pi/settings.json`). Local paths are resolved to an absolute/relative path and **loaded from the resolved path without copying**. Local packages are **not** npm-installed or modified: run `npm install` in the package first so `node_modules/` exists (verified: `pi install /tmp/pi-pkg-test` wrote `"packages": ["../pi-pkg-test"]` relative to the settings file and loaded the manifest entry).
- `pi -e <path>` loads an extension file **or directory** for one invocation (repeatable). A directory with `package.json` `pi.extensions` resolves those entries; a directory without a manifest falls back to `index.ts`/`index.js`; discovery in `.pi/extensions/` is one level deep. `-ne`/`--no-extensions` disables discovery but explicit `-e` paths still load.
- Extension TS is loaded through **jiti** (`dist/core/extensions/loader.js:508-537`, `jiti.import(path, { default: true })` with `moduleCache: false`). Pi **transpiles TS on the fly; no build step is required** for the extension or its local `.ts` imports. The default export must be a function (sync or async); a non-function export produces `Extension does not export a valid factory function: <path>`.
- An async factory is awaited before startup continues (`session_start`, `resources_discover`, queued provider registrations).
- On `/reload`, `resourceLoader.reload()` calls `clearExtensionCache()` (`dist/core/resource-loader.js:380-382`) and re-imports/re-executes the extension module and factory (see §6).

### Allowed imports in extension TS

From `docs/extensions.md` ("Available Imports") plus `getAliases()` in `loader.js:44-90`:

| Specifier | Notes |
|---|---|
| `@earendil-works/pi-coding-agent` | Mapped to Pi's own `index.js`; extension types (`ExtensionAPI`, `ExtensionContext`, `SessionStartEvent`, …) and helpers (`isToolCallEventType`, `truncateHead`, `defineTool`, `CustomEditor`, `withFileMutationQueue`, …). |
| `@earendil-works/pi-agent-core` | Agent message/tool types (`AgentToolResult`, `AgentToolUpdateCallback`, `ToolExecutionMode`). |
| `@earendil-works/pi-ai` | Mapped to the extension view (`pi-ai-extension-view.js`): compat entrypoint plus TypeBox `Type`/`Static`/`TSchema`; also `StringEnum`, model/transcript helpers. New code should import `Type` from `typebox`. Subpaths `/compat`, `/models`, `/oauth`, `/providers/all` are aliased too. |
| `@earendil-works/pi-tui` | TUI components (`Text`, `Box`, `Input`, `SelectList`, …) and `AutocompleteItem`. |
| `typebox`, `typebox/compile`, `typebox/value` | Mapped to Pi's copy of TypeBox (`1.4.13` in this install). Legacy `@sinclair/typebox` aliases to the same module. |
| `node:*` | Full Node built-ins (`node:fs`, `node:path`, `node:child_process`, …). |
| Other npm packages | Resolved from `node_modules/` beside/above the extension, i.e. the package's own `dependencies`. Pi does not alias them. |

Extension modules are ESM; the repo's `"type": "module"` is compatible. Only the default factory export is used by the loader; you may still have named exports for tests.

**Pitfall:** `@earendil-works/pi-ai`'s TypeBox re-exports are legacy; use `import { Type, type Static } from "typebox"` and `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"`. Keep the `typebox` peerDependency declared so the import maps to Pi's copy.

---

## 2. CLI flags (`--dc-profile`)

### Exact API

```ts
registerFlag(
  name: string,
  options:
    | { description?: string; type: "boolean"; default?: boolean }
    | { description?: string; type: "string"; default?: string }
): void;

getFlag(name: string): boolean | string | undefined;
```

(`types.d.ts:1311-1321`.) `name` is given **without** leading dashes; `registerFlag("dc-profile", { description, type: "string" })` produces the CLI option `--dc-profile <value>` and appears in `pi --help` under `Extension CLI Flags`:

```text
Extension CLI Flags:
  --dc-profile <value>        Delta Chat profile name
```

### Parsing behavior (`dist/cli/args.js:278-294`, `dist/core/agent-session-services.js:1-47`)

- Unknown long options are collected into `unknownFlags` as `Map<string, string | true>`:
  - `--dc-profile work` → value `"work"` (next arg consumed if it does not start with `-` or `@`).
  - `--dc-profile=work` → value `"work"` (use this for values starting with `-` or `@`).
  - `--dc-profile` with no consumable value → `true`; for a `string` flag this becomes the startup error `Error: Extension flag "--dc-profile" requires a value` and the process **exits 1 before a session starts**.
  - `--dc-profile -weird` → `-weird` is rejected earlier as `Unknown option: -weird` (short options are not extension flags).
- After extensions are loaded, `applyExtensionFlagValues()` matches parsed names against `extension.flags`:
  - boolean flag → `true` regardless of value;
  - string flag with string value → stored in `runtime.flagValues`;
  - string flag without value → error diagnostic as above;
  - parsed option not registered by any loaded extension → `Error: Unknown option: --dc-profile` and exit 1.
  - **Pitfall:** if the extension fails to load (factory throws), its flags are not registered, so `--dc-profile work` then reports `Unknown option: --dc-profile` in addition to the load error. (Verified in `/tmp`.)
- Repeated flag: last value wins (`Map.set` overwrite). There is no array/multi-value flag type and no built-in "ambiguous selection" handling — a single string value is all Pi provides.
- Duplicate flag names registered by two different extensions: both extensions stay loaded, but `DefaultResourceLoader.detectExtensionConflicts()` reports `Flag "--dc-profile" conflicts with <other extension path>` as an extension error; help takes the first extension's flag and flag application iterates in order (last type registration effectively wins for type checks). Avoid sharing the name.
- Defaults: `registerFlag` stores `default` in `pendingFlagValues` during load and commits to `runtime.flagValues`; CLI values are applied afterwards. So:
  - **During the factory**, `pi.getFlag(name)` returns the `default` (or `undefined` if none). It does **not** see the CLI value. Verified: with `--dc-profile work` and no default, factory read `undefined`, `session_start` read `work`.
  - **In `session_start` (and later)** it returns the CLI value, else the default, else `undefined`.
  - Read the flag in `session_start` (like `examples/extensions/ssh.ts:116,187` and `plan-mode/index.ts:58,355`). The ssh example explicitly comments: *"Resolved lazily on session_start (CLI flags not available during factory)"*.
- On `/reload`, previous flag values are captured from the old runner and re-applied to the new runtime (`agent-session.js:3204-3240`), so `--dc-profile` survives reload.
- Extension flags load for `pi --help`, `pi -p`, `--mode rpc`, etc. (`-e` + installed packages). Project-local `.pi/extensions` flags only load after project trust.

### Suggested pattern for `pi-deltachat`

```ts
const PROFILE_FLAG = "dc-profile"; // CLI: --dc-profile <name>

export default function (pi: ExtensionAPI) {
  pi.registerFlag(PROFILE_FLAG, {
    description: "Delta Chat profile name (selects the persistent profile)",
    type: "string",
  });

  pi.on("session_start", async (_event, ctx) => {
    const profile = pi.getFlag(PROFILE_FLAG);
    // typeof profile === "string" when supplied; undefined when omitted.
    // Decide explicit handling for missing/unknown/ambiguous profile here
    // (e.g. ctx.ui.select in TUI/RPC or an error notify) — Pi does not decide.
  });
}
```

**Pitfalls:**
- Do not read `getFlag` in the factory to choose which child process/Dir to start; use `session_start`, or re-read after startup.
- Omitted string flag is `undefined`; if you give a `default`, you cannot distinguish "user passed the default value" from "user omitted the flag" via `getFlag`. If you need to distinguish, omit `default` and apply your default in `session_start`.
- A string flag cannot receive a value beginning with `-` or `@` as a separate argv token; require `--dc-profile=value` for those.
- Flag parsing happens even in RPC mode, before stdin is read. Passing a bad flag exits 1 with the error on stderr and no RPC output.

---

## 3. Commands (`/dc`)

### Exact API

```ts
registerCommand(
  name: string,
  options: {
    description?: string;
    getArgumentCompletions?: (argumentPrefix: string) =>
      | AutocompleteItem[]
      | null
      | Promise<AutocompleteItem[] | null>;
    handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  }
): void;
```

`AutocompleteItem` (from `@earendil-works/pi-tui`): `{ value: string; label: string; description?: string; trigger?: string }`.

### Argument parsing (`dist/core/agent-session.js:1876-1898`)

```js
const spaceIndex = text.indexOf(" ");
const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);
```

- `handler(args, ctx)` receives the **raw substring after the first space**, untrimmed, with no quote/shell/token split. Parse it yourself (`args.trim().split(/\s+/)` etc.).
- `/dc` → `args === ""`; `/dc status` → `"status"`; `/dc  status` → `" status"`; `/dc session on` → `"session on"`.
- Commands are checked before `input` hooks, skill/template expansion, and `before_agent_start`. The `input` event is **not** fired for a command invocation. In RPC mode a `prompt` whose message starts with `/` also dispatches extension commands immediately, **even while a run is streaming** (and before model/auth validation — so `/dc status` works headlessly with no model configured; verified).
- Handler errors are caught by Pi and reported through the extension error channel; the command still counts as handled.
- Duplicate command names across extensions are kept; Pi assigns suffixes in load order (`/review:1`, `/review:2`). `Runner.getCommand()` matches `invocationName`, and `pi.getCommands()` returns `name` (may be suffixed). Use a unique name such as `dc`.
- A command can be invoked by the LLM/tooling through `pi.sendUserMessage("/dc status", { expandPromptTemplates: true })`; without that flag it is treated as plain text.

### `getArgumentCompletions`

```ts
pi.registerCommand("dc", {
  description: "Delta Chat control",
  getArgumentCompletions: (prefix) => {
    const items = ["status", "profiles", "on", "off", "send"].map((v) => ({ value: v, label: v }));
    const filtered = items.filter((i) => i.value.startsWith(prefix.trimStart()));
    return filtered.length > 0 ? filtered : null;
  },
  handler: async (args, ctx) => { /* ... */ },
});
```

- May be sync or async; return `null` for no completions. Only used by interactive autocomplete (TUI); harmless in RPC.
- `prefix` is the text the editor is completing (the argument part after the command name).

### `ctx.ui` exact signatures (`types.d.ts:89-165`)

```ts
interface ExtensionUIDialogOptions {
  signal?: AbortSignal;       // programmatically dismiss
  timeout?: number;           // ms; auto-dismiss with countdown in TUI
  blockedKind?: "permission" | "question" | "auth";
}

interface ExtensionUIContext {
  select(title: string, options: string[], opts?: ExtensionUIDialogOptions): Promise<string | undefined>;
  confirm(title: string, message: string, opts?: ExtensionUIDialogOptions): Promise<boolean>;
  input(title: string, placeholder?: string, opts?: ExtensionUIDialogOptions): Promise<string | undefined>;
  editor(title: string, prefill?: string): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;

  setStatus(key: string, text: string | undefined): void;
  setWidget(key: string, content: string[] | undefined, options?: { placement?: "aboveEditor" | "belowEditor" }): void;
  // (component-factory overloads exist for TUI)
  setTitle(title: string): void;
  setWorkingMessage(message?: string): void;
  setEditorText(text: string): void;
  getEditorText(): string;
  pasteToEditor(text: string): void;
  custom<T>(...): Promise<T>;       // TUI only
  addAutocompleteProvider(...): void;
  setEditorComponent(...): void; getEditorComponent(): ...;
  readonly theme: Theme;
  getAllThemes(): { name: string; path: string | undefined }[];
  getTheme(name: string): Theme | undefined;
  setTheme(theme: string | Theme): { success: boolean; error?: string };
  getToolsExpanded(): boolean; setToolsExpanded(expanded: boolean): void;
  onTerminalInput(handler): () => void;
}
```

**Return values on cancel/timeout:** `select`/`input`/`editor` → `undefined`; `confirm` → `false`. Use `opts.signal.aborted` to distinguish timeout/abort from user cancel.

### TUI vs RPC vs print/json (`docs/extensions.md#mode-behavior`, `docs/rpc-extension-ui.md`)

| Mode | `ctx.mode` | `ctx.hasUI` | Dialog methods | `notify`/`setStatus`/`setWidget`/`setTitle`/`setEditorText` |
|---|---|---|---|---|
| Interactive TUI | `"tui"` | `true` | TUI dialogs/components | TUI rendering |
| `--mode rpc` | `"rpc"` | `true` | `extension_ui_request`/`response` subprotocol | `extension_ui_request` fire-and-forget records |
| `--mode json` | `"json"` | `false` | no-op / default values | no-ops |
| `-p` print | `"print"` | `false` | no-op / default values | no-ops |

In RPC mode:
- Dialog calls emit
  `{"type":"extension_ui_request","id":"<uuid>","method":"select|confirm|input|editor", ...}`
  on stdout and block until the client writes
  `{"type":"extension_ui_response","id":"<same id>", ...}` on stdin.
  - `select`/`input`/`editor` expect `"value": string` (or `"cancelled": true`).
  - `confirm` expects `"confirmed": boolean` (or `"cancelled": true`).
  - If the request carries `"timeout": ms`, Pi auto-resolves (`undefined`/`false`) without a client response.
- `notify` emits `{"method":"notify","message":..., "notifyType":"info|warning|error"}` with no expected response.
- TUI-only methods are no-ops or degraded in RPC: `custom()` → `undefined`, `onTerminalInput()` → no-op unsubscribe, `setWorkingMessage`/`setWorkingVisible`/`setWorkingIndicator`/`setHiddenThinkingLabel`/`setFooter`/`setHeader`/`addAutocompleteProvider`/`setEditorComponent`/`setToolsExpanded` → no-op, `getEditorText()` → `""`, `getEditorComponent()` → `undefined`, `getToolsExpanded()` → `false`, `getAllThemes()` → `[]`, `getTheme()` → `undefined`, `setTheme()` → `{ success: false, error: "Theme switching not supported in RPC mode" }`.
- Guard with `ctx.mode === "tui"` for TUI-only APIs and `ctx.hasUI` for dialog/notify methods. `pi-deltachat`'s `/dc` command should use `notify` for status output and only use `select`/`confirm`/`input`/`editor` when `ctx.hasUI` (and be ready for a client to answer or cancel).

Command handlers receive `ExtensionCommandContext` (adds session control; event handlers get plain `ExtensionContext`):

```ts
interface ExtensionCommandContext extends ExtensionContext {
  getSystemPromptOptions(): BuildSystemPromptOptions;
  waitForIdle(): Promise<void>;
  newSession(options?): Promise<{ cancelled: boolean }>;
  fork(entryId, options?): Promise<{ cancelled: boolean }>;
  navigateTree(targetId, options?): Promise<{ cancelled: boolean }>;
  switchSession(sessionPath, options?): Promise<{ cancelled: boolean }>;
  reload(): Promise<void>;
}
```

`ctx.reload()` is terminal for the handler: `await ctx.reload(); return;`. Captured `pi`/`ctx` from the old instance are stale after replacement/reload.

---

## 4. Custom tools (`pi.registerTool`)

### Exact definition (`types.d.ts:491-563`)

```ts
pi.registerTool<TParams extends TSchema = TSchema, TDetails = unknown, TState = any>({
  name: string,
  label: string,
  description: string,
  promptSnippet?: string,
  promptGuidelines?: string[],
  parameters: TParams,                       // TypeBox/JSON Schema object schema
  prepareArguments?: (args: unknown) => Static<TParams>, // before validation
  outputSchema?: TSchema,
  exposure?: "direct" | "model-only" | "codemode" | "deferred" | "hidden", // default "direct"
  defaultActive?: boolean,                   // default true for direct/model-only
  executionMode?: "sequential" | "parallel", // per-tool override
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean },
  async execute(
    toolCallId: string,
    params: Static<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: AgentToolResult<TDetails>) => void) | undefined,
    ctx: ExtensionToolContext,               // ExtensionContext + tools + executeTool()
  ): Promise<AgentToolResult<TDetails>>,
  renderCall?(args, theme, context): Component,
  renderResult?(result, options, theme, context): Component,
}): void
```

`AgentToolResult` (`@earendil-works/pi-agent-core`):

```ts
interface AgentToolResult<T = JsonValue | undefined> {
  content: (TextContent | ImageContent)[]; // required, model-facing
  details: T;                              // required; use undefined when nothing to store
  structuredContent?: JsonValue;           // only with outputSchema
  usage?: Usage;                           // nested model usage accounting
  isError?: boolean;                       // report failure without throwing
  terminate?: boolean;                     // stop after batch when all results terminate
}
```

Result rules (from `docs/extensions.md#custom-tools` and `Tool Definition`):
- Every result, including `onUpdate` partials, needs `content` and `details`; the `TDetails` type must match across partial and final results.
- To signal failure: **throw** from `execute` (Pi catches it and reports an error result to the LLM, keeping execution going), or return `{ ..., isError: true }` to keep `details`/`structuredContent`. Merely putting error text in `content` does **not** set `isError`.
- Every `ToolResultMessage` gets `isError: boolean`; `tool_result` handlers can patch `content`, `details`, `structuredContent`, `isError`, `usage`; replacing `content` alone drops `structuredContent`.
- `executionMode: "sequential"` serializes sibling tool calls from one assistant message; default is `"parallel"` (preflight `tool_call` sequential, then concurrent execution; `tool_result`/`tool_execution_end` may interleave in completion order while final tool-result message events are emitted in assistant source order). Use sequential if your tool mutates shared in-memory/DC session state or must not race with itself. (Example: `examples/extensions/tic-tac-toe.ts:875`.)
- Registering a `direct` tool activates it unless `defaultActive: false`. `promptSnippet` opts into the `<tools>` prompt section; `promptGuidelines` bullets must each name the tool (they are appended without a tool-name prefix).
- Tools cannot be unregistered; re-registering with `exposure: "hidden"` withdraws one. `pi.registerTool` may be called after startup too.

### Strict schema with `additionalProperties: false`

```ts
import { Type, type Static } from "typebox";

const dcSendSchema = Type.Object(
  {
    profile: Type.Optional(Type.String({ description: "Profile to send from" })),
    to: Type.String({ description: "Recipient address or chat id" }),
    text: Type.String({ description: "Message text" }),
  },
  { additionalProperties: false },
);
type DcSendInput = Static<typeof dcSendSchema>;

pi.registerTool({
  name: "dc_send",
  label: "DC Send",
  description: "Send a Delta Chat message through pi-deltachat",
  promptSnippet: "Send a Delta Chat message to a contact or chat id",
  promptGuidelines: ["Use dc_send to send Delta Chat messages; do not shell out to curl."],
  parameters: dcSendSchema,
  executionMode: "sequential",
  async execute(toolCallId, params, signal, onUpdate, ctx) {
    // ...
  },
});
```

Validation facts (`docs/extensions.md#tool-parameter-schemas-and-typebox`, verified with `@earendil-works/pi-schema` `compile(schema, { coerce: true })`):

- TypeBox emits plain JSON Schema, so `Type.Object({...}, { additionalProperties: false })` becomes
  `{"type":"object","required":[...],"properties":{...},"additionalProperties":false}` and is validated as such.
- Before checking, loosely typed args are coerced: numeric strings → numbers, `"true"` → `true`, single value → one-item array, `null` in an optional property dropped. Extra object keys are **not** stripped: `{text:"ok", extra:1}` fails with `path: "/extra", keyword: "additionalProperties", message: "unknown field"` (model sees e.g. `- extra: unknown field`).
- `Type.Refine()` is not run — enforce refined constraints inside `execute()`.
- `Type.BigInt()`, `Type.Undefined()`, `Type.Void()` reject every value (JSON cannot represent them). Codecs are not decoded; `execute()` receives the JSON value.
- Formats registered with TypeBox `Format.Set()` are not checked; standard JSON formats plus `url` and `json-pointer-uri-fragment` are.
- Property names are literal names (not regexes); `additionalProperties` applies only to undeclared properties.
- `prepareArguments(args)` runs before validation to adapt old shapes on resumed sessions; keep the public schema strict.
- Unknown tools and invalid arguments skip `tool_call`/`tool_result`; use `tool_execution_end` to observe every finalized call (it gets an error result). Validation failures are returned to the model as strings such as `- path: missing` or `- limit: expected number, got string`.

### Transcript, persistence, events

- The call appears in the assistant message content as a `ToolCall` block:
  `{ type: "toolCall", id, name, arguments: Record<string, any>, namespace? }` (`docs/message-types.md`).
- The result is a `ToolResultMessage` in a `type: "message"` session entry:
  `{ role: "toolResult", toolCallId, toolName, content, details, isError, usage?, nestedCalls?, timestamp }`. `details` is persisted in the session JSONL and is the recommended place for branch-aware extension state (rebuild from `ctx.sessionManager.getBranch()`, not `getEntries()`).
- Event order for an executing call: `tool_execution_start` → `tool_call` (mutable `event.input`, can block) → `tool_execution_update` (`onUpdate` partials) → `tool_result` (can patch result) → `tool_execution_end` → final `toolResult` message events.
- `tool_execution_start/update/end` carry `{ toolCallId, toolName, args, parentToolCallId? }`; end also carries `result`, `isError`, `durationMs?`.
- `tool_call` handler can return `{ block: true, reason?: string, terminate?: boolean }`. Blocked/aborted calls skip execution and `tool_result`; `tool_execution_end` still fires with an error result.
- Custom tool call args are typed through `isToolCallEventType<"dc_send", DcSendInput>("dc_send", event)` (built-ins narrow without type params).
- Output truncation: tools must truncate large outputs (`truncateHead`/`truncateTail` from `@earendil-works/pi-coding-agent`; defaults `DEFAULT_MAX_BYTES` 50KB / `DEFAULT_MAX_LINES` 2000) to avoid context overflow.
- File-mutating tools should use `withFileMutationQueue(absolutePath, fn)` to join the built-in write/edit per-file queue. (Not needed for a DC-send tool unless it also edits files.)

**Pitfall:** without `additionalProperties: false`, extra object keys from the model pass validation and remain on `params` at runtime (the static `Static<typeof schema>` type does not list them). Declare `additionalProperties: false` if unexpected fields must be rejected; otherwise read only the declared fields.

---

## 5. Message injection (`pi.sendMessage`) and batch-id handoff

### Exact API (`types.d.ts:1334-1342`)

```ts
sendMessage<T = unknown>(
  message: {
    customType: string;                              // required
    content: string | (TextContent | ImageContent)[]; // required
    display: boolean;                                // required
    details?: T;                                     // optional, not sent to the LLM
  },
  options?: {
    triggerTurn?: boolean;
    deliverAs?: "steer" | "followUp" | "nextTurn";
  }
): void; // fire-and-forget
```

`sendUserMessage(content, { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean }): void` sends a real `user` message instead (appears as if typed; starts/queues a run; rejected while streaming without `deliverAs`).

Implementation: `AgentSession.sendCustomMessage()` (`agent-session.js:2036-2097`). It creates

```ts
{ role: "custom", customType, content, display, details, timestamp: Date.now() }
```

and dispatches by state:

| State | Options | Effect |
|---|---|---|
| Idle, `triggerTurn: true` | any except `nextTurn` | Appends and **starts a run** (`_startRun({ messageType: "custom", message })`); `before_agent_start.messageType === "custom"` and `event.message` is the `CustomMessage`. Persisted as `custom_message` on `message_end`. |
| Idle, no `triggerTurn` | — | Appends immediately (`_appendCustomMessage`): persists `custom_message` entry, then emits `message_start` and `message_end` for the custom message. No LLM turn. |
| Idle or busy, `deliverAs: "nextTurn"` | any | Queued in `_pendingNextTurnMessages`; consumed and appended with the next run (before/with the next user or custom start). Never triggers a run itself. |
| Busy/streaming, `triggerTurn !== false` | `deliverAs: "steer"` (default if omitted) | `agent.steer(msg)` — delivered after the current assistant turn's tool calls finish, before the next LLM call. |
| Busy/streaming, `triggerTurn !== false` | `deliverAs: "followUp"` | `agent.followUp(msg)` — delivered when the agent has no more tool calls. |
| Busy/streaming, `triggerTurn: false` | — | Deferred via `_pendingCustomMessages`; appended at the end of the current turn (never between a tool call and its result). |
| During `agent_settled` emission, `triggerTurn: true` | — | Deferred until settled handlers finish (non-reentrant), then starts the run. |

- The call returns `void`; the underlying method is `async`, and rejections are surfaced as an extension error (`send_message`), not thrown to the caller.
- **`custom_message` persistence** (`session-manager.js:999-1011`; `docs/session-format.md#custommessageentry`):

```json
{"type":"custom_message","id":"9030eca3","parentId":"37398207","timestamp":"2026-12-30T21:55:29.810Z",
 "customType":"dc-test","content":"hello batch","display":true,"details":{"batchId":"b-1"}}
```

  - Fields: `content` (string or `(TextContent|ImageContent)[]`), `display` (true = styled in TUI, false = hidden), `details` (optional, **persisted**; never sent to the LLM). `customType` identifies your extension.
  - `CustomMessage.role === "custom"`; `convertToLlm()` converts its `content` to a **user-role** model message for requests. `details` is not sent to the model.
  - Verified via RPC `get_entries`: `details` round-trips intact (`{"batchId":"b-1"}`) and the entry's `id`/`parentId` are stable.
- **Events for the handoff:**
  - `message_start` and `message_end` fire for custom messages too: `event.message` is the `CustomMessage` (`role: "custom"`, `customType`, `content`, `display`, `details`, `timestamp`). This is true both for the immediate idle-append path (verified: our probe's RPC stream showed `message_start` then `message_end` for the `dc-test` message) and when the message enters the agent run (triggerTurn/steer/followUp/nextTurn).
  - `message_end` handlers may return `{ message }` to replace the finalized message (same `role` required); persistence of `custom_message` happens on `message_end` in `_handleAgentEvent`.
  - If a queued message is cleared/aborted before delivery, no `message_start`/`message_end` and no entry appear.
- **Proving the handoff later:**
  - In any event/tool/command handler: `ctx.sessionManager.getBranch()` (active branch) or `getEntries()` (all entries, append order, includes abandoned branches), then filter:
    `entry.type === "custom_message" && entry.customType === "dc-inbound" && (entry.details as any)?.batchId === id`.
    `ReadonlySessionManager` methods: `getCwd`, `getSessionDir`, `getSessionId`, `getSessionFile`, `getLeafId`, `getLeafEntry`, `getEntry`, `getLabel`, `getBranch`, `buildContextEntries`, `buildSessionProjection`, `getHeader`, `getEntries`, `getTree`, `getSessionName`.
  - In RPC: `{"type":"get_entries","since":"<entryId>"}` returns entries with `details` and `leafId`; `message_start`/`message_end` records stream the same `message` object (`details` included).
  - In the TUI transcript, `display: true` shows a styled custom message; `registerMessageRenderer(customType, (message, { expanded, outputPad }, theme) => Component)` can customize rendering and access `message.details`. For **TUI-only, non-LLM** content use `pi.appendEntry(customType, data)` (entry `type: "custom"`, `data`) with `registerEntryRenderer`.

### Suggested batch handoff pattern

```ts
const BATCH_TYPE = "dc-inbound"; // customType for inbound handoff messages

// When a Delta Chat batch is about to be handed to Pi:
pi.sendMessage(
  {
    customType: BATCH_TYPE,
    content: `<delta-chat batch ${batchId}>\n${batch.text}`, // sent to model
    display: true,                                          // show in TUI
    details: { batchId, chatId, from, receivedAt },         // persisted, not sent to model
  },
  { deliverAs: "followUp", triggerTurn: true },
);

// Later (e.g. in agent_settled, a tool, or a command) prove/read handoff:
const handedOff = ctx.sessionManager
  .getBranch()
  .filter((e): e is Extract<typeof e, { type: "custom_message" }> =>
    e.type === "custom_message" && e.customType === BATCH_TYPE)
  .some((e) => (e.details as { batchId?: string } | undefined)?.batchId === batchId);
```

Alternatively listen for `message_end` (`event.message.role === "custom" && event.message.customType === BATCH_TYPE`) to update ledger/in-flight state synchronously.

**Pitfalls:**
- `sendMessage` is async internally: do not assume the entry exists immediately after the call — poll/await the `message_end`/`agent_settled` event or re-read `getEntries()` later. In our RPC probe the entry was present by the time the next command was processed, but ordering across concurrent commands is not guaranteed.
- While streaming with `deliverAs: "steer"`/`"followUp"`, the message is queued in the agent; it persists only when delivered. `clear_queue`/abort can drop it.
- `sendMessage` with `triggerTurn: true` while idle starts a run with `before_agent_start.messageType === "custom"`; handlers that assume a user prompt (`event.prompt`) must branch on `messageType`.
- Calling `pi.sendMessage` from a stale extension instance (after `session_shutdown`/reload/session replacement) throws (`This extension ctx is stale after session replacement or reload...`).
- `details` must be JSON-serializable (it is written to session JSONL).
- Use `pi.sendUserMessage` only if you want the content to behave like a typed user message (input hooks, command/template expansion); for external chat handoff, custom messages + `details` are the traceable choice.

---

## 6. Lifecycle events, reload safety, child-process teardown

### Lifecycle (docs `extensions.md#lifecycle-overview`)

Input path: extension commands run first (no `input` event); otherwise `input` → skill/template expansion → `before_agent_start` → `agent_start` → turns (`turn_start` → model request with `context`/`context_with_system`/provider hooks/message events → tool hooks → `turn_end`) → `agent_end` → possibly more runs (retry, recovery, compaction retry, queued messages) → `agent_before_settle` → `agent_settled`.

- `agent_end` is **not** a final-idle signal. Use **`agent_settled`** (`{ aborted: boolean }`) for "Pi will not continue automatically". In RPC/JSON streams the same rule applies.
- `before_agent_start` fires before `agent_start`/turn processing; Pi counts as busy while a run starts (including `before_agent_start` and compaction check).
- `message_start`/`message_end` fire for every message including custom and tool results; `message_update` only for streaming assistant updates.
- `tool_result` fires after execution, before `tool_execution_end` and final tool-result message events; handlers chain (partial patches `content`, `details`, `structuredContent`, `isError`, `usage`).

### Session/session-replacement events (exact shapes)

```ts
interface SessionStartEvent {
  type: "session_start";
  reason: "startup" | "reload" | "new" | "resume" | "fork";
  previousSessionFile?: string; // present for "new" | "resume" | "fork"
}

interface SessionShutdownEvent {
  type: "session_shutdown";
  reason: "quit" | "reload" | "new" | "resume" | "fork";
  targetSessionFile?: string; // for session replacement flows
}
```

- `resources_discover` runs after `session_start` with `reason: "startup" | "reload"`.
- `/compact` and `/tree` do not replace the runtime (`session_before_compact`/`session_compact`/`session_compact_failed`, `session_before_tree`/`session_tree`).
- Model change: `thinking_level_select` then `model_select`; `/name`/`setSessionName`: `session_info_changed`.

### `/reload` and `/new` / `/resume` / `/fork`: instance semantics (verified in code)

`AgentSession.reload()` (`agent-session.js:3197-3245`):

1. Refuses while streaming (`Wait for the current response to finish before reloading.`) or compacting.
2. Captures `previousFlagValues = oldRunner.getFlagValues()`.
3. `await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" })` — handlers run sequentially (snapshot in load order, each awaited; errors isolated and reported). `session_shutdown` is emitted **before** the runner is invalidated.
4. `oldRunner.invalidate()` — old `pi`/`ctx` become stale; further calls throw the stale-context error.
5. `settingsManager.reload()`, `resourceLoader.reload()` → `clearExtensionCache()` → module re-imported and factory re-invoked (**a fresh extension instance** is created).
6. `_buildRuntime({ flagValues: previousFlagValues, ... })` — CLI flag values preserved across reload.
7. New runner emits `session_start` `{ reason: "reload" }`, then `resources_discover` `{ reason: "reload" }`.

Session replacement (`AgentSessionRuntime.teardownCurrent`, `agent-session-runtime.js:122-134`): `session.abort()` first, then `session_shutdown` with `reason` + `targetSessionFile`, then dispose; the new runtime is created, and after rebinding, `session_start` fires with `reason: "new"|"resume"|"fork"` and `previousSessionFile`. `withSession()` callbacks from `ctx.newSession()`/`fork()`/`switchSession()` run against the replacement context after the old shutdown; never use captured old `pi`/`ctx`/`sessionManager` there.

**Consequence for duplicate listeners:** registering `pi.on(...)` in the factory does **not** duplicate listeners on `/reload` — the old runner is discarded and the new instance registers fresh. The real reload hazards are external resources: a second DC child process, duplicate polling timers, or old async callbacks calling `pi.*` (which now throw stale errors). Register all handlers once in the factory, start long-lived resources only in `session_start`, and tear them down idempotently in `session_shutdown`. `pi.on` returns an unsubscribe function; dispatch snapshots handlers, so unsubscribing during an event does not affect the in-flight dispatch.

Checklist for a reload-safe extension:
- No child processes/sockets/timers started in the factory (per `docs/extensions.md#long-lived-resources-and-shutdown`); defer to `session_start` or first use.
- All resource handles are per-instance closures; `session_shutdown` stops them (idempotent: safe on `quit`, `reload`, `new`, `resume`, `fork`).
- Before every `pi.*` call from asynchronous callbacks (poll timer, child stdout/notification handlers), check a `closed`/`generation` flag set in `session_shutdown`; also catch stale-context errors and stop.
- Increment a generation counter on `session_start` and `session_shutdown` and re-check it after each `await` before mutating state, injecting messages, or writing files (this is the main pattern `pi-dc-bridge`'s extension uses).

### Recommended shutdown order for a child process (DC JSON-RPC server)

1. In `session_shutdown`: set `shuttingDown = true` and bump `generation` (stops timers/listeners from issuing new work).
2. Stop accepting inbound notifications / clear poll interval; unsubscribe DC listeners.
3. Abort in-flight operations (`AbortController`) and wait for the current batch to finish writing its ledger, bounded by a deadline (e.g. 2–5 s).
4. Close Delta Chat cleanly: close stdin/`dc.stop()` if the client exposes it, then `child.kill("SIGTERM")`; wait for `exit` with a timeout (e.g. 2–5 s), then `child.kill("SIGKILL")`. Do not call `pi.sendMessage`/`pi.appendEntry` after this point.
5. Return from the handler; the runner finishes and (for quit) exits. On reload, Pi immediately constructs the new instance and emits `session_start` — a new child is started there. Make sure the old child has actually exited (or is at least detached from the profile lock) before the new instance tries to open the same Delta Chat profile; bounded await on `exit` in `session_shutdown` is the place to do it.

Notes:
- `session_shutdown` handlers are awaited sequentially by the runner; a rejection is caught and reported (doesn't block later handlers), but a hung handler delays teardown. Keep a hard timeout inside any awaits.
- `ctx.shutdown()` requests graceful Pi shutdown (deferred until idle in TUI; in RPC mode runs when the session is idle and no command is in flight, otherwise deferred until the command response/active run settles; emits `session_shutdown`). Print mode: no-op.
- `ctx.abort()` aborts the current agent operation, retry, compaction, branch summary, and any before-settle continuation; it is fire-and-forget (`void abort()`), safe to call when idle (no-op). It does **not** run `session_shutdown`.
- `ctx.isIdle()` is `false` while an agent run is active (including `before_agent_start`), retrying, compacting, or processing queued continuations; `ctx.hasPendingMessages()` reports queued steering/follow-up; `ctx.signal` is the active run's `AbortSignal` (undefined when idle / in session events / commands while idle).
- `ctx.mode` / `ctx.hasUI` are per-session and available in every handler; `session_start` is the right place to capture them (as `pi-dc-bridge` does).

---

## 7. Headless testing in persistent RPC mode

### Starting Pi in RPC mode with the extension

```bash
pi --mode rpc --no-session \
  --agent-dir /tmp/pi-dc-agent \
  --no-extensions --no-mcp \
  -e /path/to/pi-deltachat/src/extension.ts \
  --dc-profile test-profile
```

- `--no-extensions --no-mcp` isolates the test from globally installed extensions/MCP; `-e` still loads explicitly.
- `--agent-dir` isolates settings/auth/sessions; `--no-session` keeps session state in memory (use `--session-dir /tmp/...` without `--no-session` if you need to inspect the on-disk JSONL).
- Or install once into the isolated dir (`pi --agent-dir /tmp/pi-dc-agent install /path/to/pi-deltachat`) and then run `pi --agent-dir /tmp/pi-dc-agent --mode rpc ...` without `-e`.
- RPC mode rejects `@file` prompt args. Normal CLI flags (including extension flags) work. Extension flags are applied before stdin is read.
- Protocol: strict JSONL on stdin/stdout. Split stdout on **LF only** (strip optional CR); do not use Node `readline` (it splits on `U+2028`/`U+2029`). Diagnostics and extension load errors go to stderr; stdout is reserved for protocol records.

### Driving `/dc` and asserting handoff (raw JSONL)

Send commands on stdin (one JSON object per line):

```json
{"id":"c1","type":"prompt","message":"/dc status"}
{"id":"c2","type":"get_entries"}
{"id":"c3","type":"get_state"}
{"id":"c4","type":"get_messages"}
{"id":"c5","type":"get_commands"}
```

Observed behavior (from our isolated `/tmp` probe with a minimal extension mirroring `pi-deltachat`):

```json
{"id":"c1","type":"response","command":"prompt","success":true,"data":{"disposition":"handled"}}
{"id":"c3","type":"response","command":"get_state","success":true,"data":{"isStreaming":false,"sessionId":"...","messageCount":1,"pendingMessageCount":0,"steeringMode":"one-at-a-time","followUpMode":"one-at-a-time", ...}}
{"id":"c2","type":"response","command":"get_entries","success":true,"data":{"entries":[{"type":"thinking_level_change",...},{"type":"custom_message","customType":"dc-test","content":"hello batch","display":true,"details":{"batchId":"b-1"},"id":"9030eca3","parentId":"37398207","timestamp":"..."}],"leafId":"9030eca3"}}
```

- `prompt` responses arrive as soon as the prompt is accepted/handled, **not** in request order relative to other commands (responses for `get_entries`/`get_state` arrived before `prompt` in our probe). Always correlate by `id`.
- `data.disposition` is `"handled"` (extension command or `input` handler consumed it), `"queued"`, or `"started"`. **For `"handled"` no run starts — do not wait for `agent_settled`** (it would time out). For `"started"`/`"queued"`, consume events until `agent_settled`.
- Extension commands execute **immediately even during streaming**, and before model/auth validation. A `/dc status` test can pass with no provider credentials configured (our probe had none; stderr only warned `No models available`). To test LLM-driven flows you need a configured model (`--model`, `--provider`, `--api-key`) or a fake provider.
- `prompt` while streaming requires `streamingBehavior: "steer" | "followUp"`; extension commands ignore that requirement.
- Handoff verification in RPC: stream `message_start`/`message_end` records for `role: "custom"` (details included) and/or call `get_entries` (optionally with `"since": "<lastEntryId>"`); `get_entries` includes `custom_message` entries with `details`, plus `leafId`.
- Extension UI records:
  - fire-and-forget: `{"type":"extension_ui_request","id":"...","method":"notify","message":"...","notifyType":"info"}` (also `setStatus`, `setWidget`, `setTitle`, `set_editor_text`); no response needed.
  - dialogs: `select`/`confirm`/`input`/`editor` requests; answer on stdin with `{"type":"extension_ui_response","id":"<same id>","value":"..."}` (or `"confirmed": true/false`, or `{"cancelled":true}`). If the extension passed `timeout`, Pi auto-resolves at expiry.
  - For headless tests, prefer `notify` in commands, or answer dialog requests in your test harness.
- Error records: `{"type":"extension_error","extensionPath":...,"event":...,"error":...}` when an extension handler throws.
- Shutdown: close stdin for orderly shutdown (Pi disposes the runtime, waits for pending work and emits `session_shutdown`), or send a single SIGTERM/SIGHUP. Give it time before SIGKILL; SIGKILL skips `session_shutdown`.

### Using `RpcClient` (`@earendil-works/pi-coding-agent`)

```ts
import { RpcClient } from "@earendil-works/pi-coding-agent";

const client = new RpcClient({
  cliPath: "/home/bot/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
  args: ["--no-session", "--agent-dir", "/tmp/pi-dc-agent", "-e", "/path/to/src/extension.ts", "--dc-profile", "test"],
});

const off = client.onEvent((event) => {
  if (event.type === "extension_ui_request" && event.method === "notify") console.log("UI:", event.message);
});
await client.start();
try {
  const disposition = await client.prompt("/dc status"); // "handled" | "started" | "queued"
  const { entries } = await client.getEntries();
  // find custom_message with details.batchId
} finally {
  off();
  await client.stop();
}
```

- `RpcClientOptions`: `{ cliPath?, cwd?, env?, provider?, model?, args? }`. **`cliPath` defaults to the relative string `"dist/cli.js"`** and the client spawns `node <cliPath> --mode rpc` (`rpc-client.js:31-46`); pass an absolute `cliPath` to `.../pi-coding-agent/dist/cli.js` (or the repo's built `dist/cli.js`) unless your `cwd` is that package root.
- Methods: `start()`, `stop()`, `onEvent(fn)`, `getStderr()`, `prompt(message, images?, streamingBehavior?)`, `steer`, `followUp`, `abort`, `clearQueue`, `newSession`, `getState`, `getEntries(since?)`, `getTree`, `getMessages`, `getCommands`, `getLastAssistantText`, `waitForIdle(timeout?)` (resolves on `agent_settled`), `collectEvents(timeout?)`, `promptAndWait(message, images?, timeout?)`, plus model/thinking/compaction/bash/session helpers.
- **Limitation:** `RpcClient` has no public method to send `extension_ui_response`; `extension_ui_request` records are simply forwarded to `onEvent` listeners. Dialog methods (`select`/`confirm`/`input`/`editor`) called by the extension will therefore hang until their `timeout` if the test uses `RpcClient`. For dialog-heavy tests, spawn the child yourself with `node:child_process` and write JSONL (`examples/rpc-extension-ui.ts` is the shipped reference client for dialogs), or keep headless command paths on `notify`.
- Race: install listeners before `prompt()`; `promptAndWait()` does this internally. For handled commands do not call `waitForIdle()` (no `agent_settled` will arrive).
- `examples/rpc-client.ts` in the Pi distribution shows the minimal typed client; `examples/rpc-extension-ui.ts` shows the raw protocol client handling all UI requests.

---

## Validation log

All probes ran outside the repo (`/tmp`), with a throwaway extension/package; no repo files were touched except this doc.

| Check | Result |
|---|---|
| `pi -e /tmp/pi-pkg-test --help` and `pi install /tmp/pi-pkg-test` | `--dc-profile <value>  Delta Chat profile name` listed under `Extension CLI Flags`; install wrote `{"packages":["../pi-pkg-test"]}` to the isolated agent dir |
| RPC with `-e ./ext.ts --dc-profile work`, prompt `/dc status` | `session_start` read `profile=work`; factory `getFlag` was `undefined` (no default); notify emitted as `extension_ui_request`; `prompt` response `{"disposition":"handled"}`; args parsed as `status` |
| Same with `--dc-profile=eqform` | `profile=eqform` |
| Same with `--dc-profile a --dc-profile b` | `profile=b` (last wins) |
| `--dc-profile` with no value | stderr `Error: Extension flag "--dc-profile" requires a value`, exit 1, no stdout |
| `--nope` | stderr `Error: Unknown option: --nope`, exit 1 |
| broken extension + `--dc-profile work` | stderr `Error: Unknown option: --dc-profile` and `Failed to load extension ...: boom`, exit 1 |
| `sendMessage({customType:"dc-test", display:true, details:{batchId:"b-1"}})` in `session_start` (idle, no triggerTurn) | RPC stream: `message_start` + `message_end` with `role:"custom"` and `details`; `get_entries` returned `{"type":"custom_message",...,"details":{"batchId":"b-1"}}` |
| TypeBox `Type.Object({text: Type.String()}, {additionalProperties:false})` + `@earendil-works/pi-schema` `compile(...,{coerce:true}).parse` | valid `{text:123}` coerced to `{text:"123"}`; `{text:"ok", extra:1}` rejected `path: "/extra", keyword: "additionalProperties", message: "unknown field"`; missing required rejected `path: "/text", keyword: "required", message: "missing"` |

---

## Consolidated pitfalls checklist

1. **Flags:** read `pi.getFlag` in `session_start`, not factory; string flag with no value exits 1; value starting with `-`/`@` needs `--flag=value`; no default means `undefined` (distinguish omitted vs default by omitting `default`); last repeated flag wins.
2. **TS/imports:** no build step needed (jiti); keep host packages in `peerDependencies` `"*"`; import `Type` from `typebox`; local `pi install` does not install npm deps (`npm install` first).
3. **Commands:** args are raw untrimmed text after the first space; commands bypass `input` event; duplicate names get numeric suffixes; in RPC a handled prompt produces no run/`agent_settled`.
4. **Tools:** set `additionalProperties: false` explicitly; extra args then fail with `unknown field`; `Type.Refine` not evaluated; throw or return `isError: true` for failures; `details` must be consistent and JSON-safe; use `executionMode: "sequential"` if sharing mutable state; truncate output.
5. **`sendMessage`:** fire-and-forget; `display` required; `details` persists in `custom_message` entries and is not sent to LLM; queued messages persist only when delivered; `triggerTurn` runs a `custom`-typed `before_agent_start`; while streaming default is `steer`; `deliverAs: "nextTurn"` never triggers a run; stale instance calls throw.
6. **Reload/lifecycle:** `agent_settled` is the idle signal, not `agent_end`; `/reload` emits `session_shutdown` → invalidates old instance → re-imports/factory → `session_start` (`reason:"reload"`), preserving flag values; no duplicate listeners if registered in factory, but stop timers/child processes in `session_shutdown` and guard async callbacks with a generation/closed flag; abort first on session replacement.
7. **RPC tests:** JSONL LF framing (avoid `readline`); correlate responses by `id` (out-of-order possible); `handled` ≠ `agent_settled`; `RpcClient` cannot answer UI dialogs (use raw child or `notify` paths); pass absolute `cliPath`; `/dc` commands run without model/auth.
