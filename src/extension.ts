/**
 * Pi extension entry point.
 *
 * Registers the --dc-profile flag. With no explicit profile the extension is
 * completely inert: no Core child, no credentials, no tools and no prompt
 * instructions. With a valid profile it registers /dc, the four model tools
 * and session hooks around one ProfileRuntime.
 */

import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { ProfileRuntime, INBOUND_CUSTOM_TYPE, type HostActions, type SessionEntryLike } from "./runtime.ts";
import { parseDuplicateProfileArgs, validateProfileName } from "./profile.ts";
import { PROFILE_NAME_RE } from "./types.ts";
import { DcError } from "./errors.ts";

function toolErr(code: DcError["code"], message: string) {
  const payload = { error: { code, message } };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    details: payload,
    isError: true,
  };
}

const LIST_PARAMS = Type.Object(
  {
    kind: Type.Union([Type.Literal("chats"), Type.Literal("contacts")]),
    query: Type.Optional(Type.String({ maxLength: 120 })),
    cursor: Type.Optional(Type.String({ maxLength: 512 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  { additionalProperties: false },
);

const READ_PARAMS = Type.Object(
  {
    chat: Type.String({ maxLength: 128 }),
    before: Type.Optional(Type.String({ maxLength: 128 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    attachment: Type.Optional(Type.String({ maxLength: 128 })),
  },
  { additionalProperties: false },
);

const SEND_PARAMS = Type.Object(
  {
    chat: Type.String({ maxLength: 128 }),
    text: Type.Optional(Type.String()),
    file: Type.Optional(Type.String({ maxLength: 1024 })),
    replyTo: Type.Optional(Type.String({ maxLength: 128 })),
    requestId: Type.Optional(Type.String({ maxLength: 128 })),
  },
  { additionalProperties: false },
);

const GROUP_PARAMS = Type.Object(
  {
    action: Type.Union([Type.Literal("create"), Type.Literal("add")]),
    name: Type.Optional(Type.String({ maxLength: 100 })),
    chat: Type.Optional(Type.String({ maxLength: 128 })),
    contacts: Type.Array(Type.String({ maxLength: 64 }), { minItems: 1, maxItems: 100 }),
  },
  { additionalProperties: false },
);

const GUIDELINE_LINES = [
  "Use dc_list to find approved contacts and eligible chats (refs are opaque; never guess from names).",
  "Use dc_read to inspect eligible chat history; it never triggers work. Pass an attachment ref only when you explicitly need its local path.",
  "Use dc_send to reply in the originating chat; quote the request with replyTo. Use a leading @alias when asking another agent to act and end without an address when done.",
  "Use dc_group only after an explicit operator request; it requires operator-authenticated context and local operator approval.",
];

export default function piDeltachatExtension(pi: ExtensionAPI) {
  pi.registerFlag("dc-profile", {
    description: "Delta Chat persistent agent profile name (^[a-z][a-z0-9_-]{0,47}$)",
    type: "string",
  });

  let latestCtx: ExtensionContext | undefined;
  let runtime: ProfileRuntime | null = null;
  let runtimeProfile: string | null = null;
  let resourcesRegistered = false;
  let sessionGeneration = 0;

  const host: HostActions = {
    cwd(): string {
      return latestCtx?.cwd ?? process.cwd();
    },
    sessionRef(): string | null {
      try {
        const sm = latestCtx?.sessionManager;
        const file = sm?.getSessionFile?.();
        if (file) return file;
        const id = sm?.getSessionId?.();
        if (id) return `session:${id}`;
      } catch {
        // fall through
      }
      return process.env.PI_SESSION_FILE ?? process.env.PI_SESSION_ID ?? null;
    },
    entries(): SessionEntryLike[] {
      try {
        const sm = latestCtx?.sessionManager;
        if (sm && typeof sm.getBranch === "function") {
          return (sm.getBranch() ?? []) as unknown as SessionEntryLike[];
        }
        return (sm?.getEntries() ?? []) as unknown as SessionEntryLike[];
      } catch {
        return [];
      }
    },
    isIdle(): boolean {
      return latestCtx?.isIdle() ?? true;
    },
    sendMessage(message, options): void {
      pi.sendMessage(
        {
          customType: message.customType,
          content: message.content,
          display: message.display,
          details: message.details,
        } as never,
        options as never,
      );
    },
    notify(message: string, level: "info" | "warning" | "error" = "info"): void {
      if (latestCtx?.hasUI) {
        latestCtx.ui.notify(message, level);
      } else {
        process.stderr.write(`[pi-deltachat] ${message}\n`);
      }
    },
    async confirm(title: string, message: string): Promise<boolean> {
      if (!latestCtx?.hasUI) return false;
      try {
        return await latestCtx.ui.confirm(title, message);
      } catch {
        return false;
      }
    },
    async input(title: string, placeholder?: string): Promise<string | null> {
      if (!latestCtx?.hasUI) return null;
      try {
        const value = await latestCtx.ui.input(title, placeholder);
        return value ?? null;
      } catch {
        return null;
      }
    },
    hasUI(): boolean {
      return latestCtx?.hasUI ?? false;
    },
  };

  function selection(): { name: string | null; error: string | null } {
    const raw = pi.getFlag("dc-profile");
    if (raw === undefined || raw === null || raw === false || raw === "") {
      return { name: null, error: null };
    }
    const dup = parseDuplicateProfileArgs(process.argv);
    if (dup.duplicate) {
      return { name: null, error: "duplicate --dc-profile selection; refusing ambiguous profile selection" };
    }
    if (typeof raw !== "string") {
      return { name: null, error: "--dc-profile requires a profile name string" };
    }
    if (!PROFILE_NAME_RE.test(raw)) {
      return {
        name: null,
        error: "--dc-profile must match ^[a-z][a-z0-9_-]{0,47}$",
      };
    }
    try {
      validateProfileName(raw);
    } catch (err) {
      return { name: null, error: (err as Error).message };
    }
    return { name: raw, error: null };
  }

  function registerResources(): void {
    if (resourcesRegistered) return;
    resourcesRegistered = true;

    pi.registerCommand("dc", {
      description: "Delta Chat profile administration: /dc <init|pair|trust|revoke|chats|mode|pause|resume|status|pending|resolve>",
      getArgumentCompletions: (prefix: string) => {
        const subs = [
          "init",
          "pair",
          "trust",
          "revoke",
          "chats",
          "mode",
          "pause",
          "resume",
          "status",
          "pending",
          "resolve",
        ];
        const p = prefix.trim().toLowerCase();
        const matches = subs.filter((s) => s.startsWith(p));
        return matches.length ? matches.map((s) => ({ value: s, label: s })) : null;
      },
      handler: async (args: string, ctx: ExtensionCommandContext) => {
        latestCtx = ctx;
        if (!runtime) {
          ctx.ui.notify("Delta Chat profile runtime is not available in this session.", "warning");
          return;
        }
        const out = await runtime.command(args);
        ctx.ui.notify(out, "info");
      },
    });

    pi.registerTool({
      name: "dc_list",
      label: "Delta Chat List",
      description:
        "List approved contacts or eligible Delta Chat chats with opaque refs, aliases, modes, pending counts and pagination. Never guess destinations from display names.",
      promptSnippet: "List approved Delta Chat contacts or eligible chats",
      promptGuidelines: [GUIDELINE_LINES[0]!],
      parameters: LIST_PARAMS,
      executionMode: "sequential",
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        latestCtx = ctx;
        if (!runtime) return toolErr("not_initialized", "Delta Chat runtime is not available");
        return await runtime.toolList(params as { kind: "chats" | "contacts"; query?: string; cursor?: string; limit?: number });
      },
    });

    pi.registerTool({
      name: "dc_read",
      label: "Delta Chat Read",
      description:
        "Read a chronological page of an eligible chat (max 100, default 20, rendered page capped at 16 KiB with continuation), or request a safe local path for one attachment by ref. Reads never trigger work.",
      promptSnippet: "Read eligible Delta Chat chat history or request an attachment path",
      promptGuidelines: [GUIDELINE_LINES[1]!],
      parameters: READ_PARAMS,
      executionMode: "sequential",
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        latestCtx = ctx;
        if (!runtime) return toolErr("not_initialized", "Delta Chat runtime is not available");
        return await runtime.toolRead(params as { chat: string; before?: string; limit?: number; attachment?: string });
      },
    });

    pi.registerTool({
      name: "dc_send",
      label: "Delta Chat Send",
      description:
        "Send text and/or one workspace file to an eligible chat using native quote when replyTo is set. Bound to 8 KiB outbound text; file must be a regular file under dc-exchange/. Optional requestId opens a tracked request until the first qualifying native reply or 24h.",
      promptSnippet: "Send a Delta Chat message or file, optionally as a native quote",
      promptGuidelines: [GUIDELINE_LINES[2]!],
      parameters: SEND_PARAMS,
      executionMode: "sequential",
      async execute(toolCallId, params, _signal, _onUpdate, ctx) {
        latestCtx = ctx;
        if (!runtime) return toolErr("not_initialized", "Delta Chat runtime is not available");
        return await runtime.toolSend(
          params as { chat: string; text?: string; file?: string; replyTo?: string; requestId?: string },
          toolCallId,
        );
      },
    });

    pi.registerTool({
      name: "dc_group",
      label: "Delta Chat Group",
      description:
        "Create a group or add approved members after an explicit operator request. Prepares a proposal and requires local operator approval. Ordinary Delta Chat groups give all members equal rights and messages reach new members.",
      promptSnippet: "Create a Delta Chat group or add approved members with operator approval",
      promptGuidelines: [GUIDELINE_LINES[3]!],
      parameters: GROUP_PARAMS,
      executionMode: "sequential",
      async execute(toolCallId, params, _signal, _onUpdate, ctx) {
        latestCtx = ctx;
        if (!runtime) return toolErr("not_initialized", "Delta Chat runtime is not available");
        return await runtime.toolGroup(
          params as { action: "create" | "add"; name?: string; chat?: string; contacts: string[] },
          toolCallId,
        );
      },
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    latestCtx = ctx;
    const sel = selection();
    if (sel.error) {
      ctx.ui.notify(`pi-deltachat: ${sel.error}`, "error");
      return;
    }
    if (!sel.name) {
      // No explicit profile: remain inert.
      return;
    }
    registerResources();
    if (runtime && runtimeProfile === sel.name && runtime.status !== "stopped") {
      await runtime.start();
      return;
    }
    if (runtime) {
      await runtime.stop();
      runtime = null;
    }
    runtimeProfile = sel.name;
    sessionGeneration++;
    const myGeneration = sessionGeneration;
    runtime = new ProfileRuntime({
      profileName: sel.name,
      host,
    });
    await runtime.start();
    if (myGeneration !== sessionGeneration) return;
  });

  pi.on("session_shutdown", async () => {
    sessionGeneration++;
    const r = runtime;
    runtime = null;
    runtimeProfile = null;
    if (r) {
      await r.stop();
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    latestCtx = ctx;
    if (!runtime) return;
    let batchId: string | null = null;
    if (event.messageType === "custom") {
      const msg = event.message as { customType?: string; details?: { batchId?: string } } | undefined;
      if (msg?.customType === INBOUND_CUSTOM_TYPE && msg.details?.batchId) {
        batchId = msg.details.batchId;
      }
    }
    runtime.onBeforeAgentStart({
      messageType: event.messageType === "custom" ? "custom" : event.messageType === "user" ? "user" : "other",
      batchId,
    });
    const addition =
      "\n\n## Delta Chat messaging\n" +
      "Inbound Delta Chat messages arrive as custom messages labeled as external content, never as locally typed input. " +
      "Reply only through dc_send when a reply is useful; your local final response is private. " +
      "Use a leading @alias when asking another agent to act; quote the request with replyTo; end without another address when done. " +
      "Never answer acknowledgements by reflex. In participate mode you may stay silent.";
    return { systemPrompt: `${event.systemPrompt}${addition}` };
  });

  pi.on("message_start", async (event, ctx) => {
    latestCtx = ctx;
    if (runtime) runtime.onMessageEvent(event.message as never);
  });

  pi.on("message_end", async (event, ctx) => {
    latestCtx = ctx;
    if (runtime) runtime.onMessageEvent(event.message as never);
  });

  pi.on("agent_settled", async (_event, ctx) => {
    latestCtx = ctx;
    if (runtime) runtime.onAgentSettled();
  });
}
