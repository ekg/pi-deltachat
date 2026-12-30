#!/usr/bin/env node
/**
 * Deterministic OpenAI-compatible mock model server for live plumbing tests.
 * It is NOT a model: it executes a small scripted policy over the Pi
 * conversation (including real dc_* tool calls) so acceptance tests can run
 * without paid model calls. Pass --role theory|lean to choose the script.
 *
 * Usage:
 *   node scripts/mock-model-server.mjs --role theory --port 18081
 *   MOCK_LOG=/tmp/mock.jsonl node scripts/mock-model-server.mjs ...
 */

import http from "node:http";
import fs from "node:fs";

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const role = arg("role", "theory");
const port = Number(arg("port", "18081"));
const logPath = process.env.MOCK_LOG || "";

function log(rec) {
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, JSON.stringify(rec) + "\n");
  } catch {
    // ignore
  }
}

let seq = 0;
function nextCallId() {
  return `call_mock_${++seq}`;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
      .join("\n");
  }
  return "";
}

function parseInbound(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    const text = contentText(m.content);
    const lines = text.split("\n");
    const metaIdx = lines.findIndex((l) => l.startsWith("{") && l.includes('"chatRef"') && l.includes('"batch"'));
    if (metaIdx < 0) continue;
    let meta = null;
    try {
      meta = JSON.parse(lines[metaIdx]);
    } catch {
      continue;
    }
    const blocks = [];
    for (let j = metaIdx + 1; j < lines.length; j++) {
      if (lines[j].startsWith("{") && lines[j].includes('"messageRef"') && lines[j].includes('"sender"')) {
        try {
          const bmeta = JSON.parse(lines[j]);
          const bodyLines = [];
          for (let k = j + 1; k < lines.length; k++) {
            if (lines[k] === "--- end message ---") break;
            bodyLines.push(lines[k]);
          }
          blocks.push({ meta: bmeta, body: bodyLines.join("\n") });
        } catch {
          // ignore malformed
        }
      }
    }
    const lastBlock = blocks[blocks.length - 1] ?? { meta: null, body: "" };
    return {
      index: i,
      batchMeta: meta,
      blocks,
      meta: lastBlock.meta ?? meta,
      body: lastBlock.body,
      fullText: text,
    };
  }
  return null;
}

function toolMessagesAfter(messages, userIndex) {
  const out = [];
  for (let i = userIndex + 1; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "assistant") {
      const calls = m.tool_calls ?? [];
      out.push({ role: "assistant", content: contentText(m.content), calls });
    } else if (m.role === "tool") {
      out.push({ role: "tool", callId: m.tool_call_id, content: contentText(m.content) });
    } else if (m.role === "user") {
      break;
    }
  }
  return out;
}

function lastAssistantCall(trace) {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i].role === "assistant" && trace[i].calls.length > 0) {
      return trace[i].calls[0];
    }
    if (trace[i].role === "tool") continue;
  }
  return null;
}

function toolResults(trace) {
  return trace.filter((x) => x.role === "tool").map((x) => x.content);
}

function parseToolJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    const idx = text.indexOf("{");
    if (idx >= 0) {
      try {
        return JSON.parse(text.slice(idx));
      } catch {
        // ignore
      }
    }
    return null;
  }
}

function toolCall(name, argsObj) {
  return {
    id: nextCallId(),
    type: "function",
    function: { name, arguments: JSON.stringify(argsObj) },
  };
}

function decide(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const inbound = parseInbound(messages);
  if (!inbound) {
    return { content: "mock model ready" };
  }
  const trace = toolMessagesAfter(messages, inbound.index);
  const lastCall = lastAssistantCall(trace);
  const results = toolResults(trace);
  const chatRef = inbound.meta?.chatRef ?? inbound.batchMeta?.chatRef;
  const messageRef = inbound.meta?.messageRef;
  const senderAlias = inbound.meta?.sender?.alias ?? "unknown";
  const senderRole = inbound.meta?.sender?.role ?? "unknown";
  const text = inbound.body.trim();
  log({
    role,
    kind: "decide",
    senderAlias,
    senderRole,
    text,
    chatRef,
    messageRef,
    traceLen: trace.length,
    lastCall: lastCall?.function?.name ?? null,
  });

  const isTheoryIdentify = role === "theory" && text.includes("identify the weakest assumption");
  const isTheoryReply = role === "theory" && /counterexample|lemma 3 fails/i.test(text);
  const isLeanTask = role === "lean" && text.startsWith("@lean");
  const isOperatorDm = senderAlias === "erik" && senderRole === "operator";
  const isSendFile = role === "theory" && text.includes("send fixture file");

  const conclusionText =
    "Conclusion: the weakest assumption is finiteness. Without it the counterexample invalidates Lemma 3; please add finiteness as an explicit hypothesis.";

  if (lastCall) {
    const lastResult = results[results.length - 1] ?? "";
    const failed = lastResult.includes('"error"') || lastResult.trim().startsWith("Error");
    const callName = lastCall.function.name;
    if (callName === "read") {
      if (failed) return { content: "I could not read the fixture; reporting blocker." };
      if (isTheoryIdentify) {
        return { content: "", toolCalls: [toolCall("dc_list", { kind: "chats" })] };
      }
      if (isLeanTask) {
        return { content: "", toolCalls: [toolCall("dc_read", { chat: chatRef, before: messageRef })] };
      }
      return { content: "", toolCalls: [toolCall("dc_read", { chat: chatRef })] };
    }
    if (callName === "dc_list") {
      if (isTheoryIdentify) {
        return {
          content: "",
          toolCalls: [
            toolCall("dc_send", {
              chat: chatRef,
              text: "@lean does Lemma 3 still hold without finiteness? Please reply here.",
              requestId: `lemma3-${Date.now()}`,
            }),
          ],
        };
      }
      return { content: "", toolCalls: [toolCall("dc_read", { chat: chatRef })] };
    }
    if (callName === "dc_read") {
      if (isLeanTask) {
        return {
          content: "",
          toolCalls: [
            toolCall("dc_send", {
              chat: chatRef,
              replyTo: messageRef,
              text: "Counterexample: without finiteness Lemma 3 fails. Take an infinite set with a non-compact witness; the claimed bound is unbounded.",
            }),
          ],
        };
      }
      if (role === "lean" && isOperatorDm) {
        return {
          content: "",
          toolCalls: [
            toolCall("dc_send", {
              chat: chatRef,
              replyTo: messageRef,
              text: "Lean is running and ready.",
            }),
          ],
        };
      }
      if (role === "theory" && isOperatorDm) {
        return {
          content: "",
          toolCalls: [
            toolCall("dc_send", {
              chat: chatRef,
              replyTo: messageRef,
              text: "Theory is running and ready.",
            }),
          ],
        };
      }
      return { content: "", toolCalls: [toolCall("dc_send", { chat: chatRef, text: "Acknowledged." })] };
    }
    if (callName === "dc_send") {
      return { content: `Done (${role}).` };
    }
    return { content: `Unhandled tool result for ${callName}.` };
  }

  // First step for a new inbound batch.
  if (isSendFile) {
    return {
      content: "",
      toolCalls: [toolCall("dc_send", { chat: chatRef, text: "Fixture file attached.", file: "note.txt" })],
    };
  }
  if (isTheoryIdentify) {
    return { content: "", toolCalls: [toolCall("read", { path: "proof.md" })] };
  }
  if (isTheoryReply) {
    return { content: "", toolCalls: [toolCall("dc_send", { chat: chatRef, text: conclusionText })] };
  }
  if (isLeanTask) {
    return { content: "", toolCalls: [toolCall("read", { path: "lemma3.md" })] };
  }
  if (isOperatorDm) {
    return {
      content: "",
      toolCalls: [
        toolCall("dc_send", {
          chat: chatRef,
          replyTo: messageRef,
          text: role === "lean" ? "Lean is running and ready." : "Theory is running and ready.",
        }),
      ],
    };
  }
  return { content: `No action for (${role}).` };
}

function sseChunk(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function respond(res, decision, model) {
  const id = `chatcmpl-mock-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const toolCalls = decision.toolCalls ?? [];
  // Streaming response (Pi's openai-completions uses stream: true).
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  if (decision.content) {
    sseChunk(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: decision.content }, finish_reason: null }],
    });
  } else if (toolCalls.length === 0) {
    sseChunk(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
    });
  }
  if (toolCalls.length > 0) {
    toolCalls.forEach((call, index) => {
      sseChunk(res, {
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index,
                  id: call.id,
                  type: "function",
                  function: { name: call.function.name, arguments: call.function.arguments },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
    });
    sseChunk(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    });
  } else {
    sseChunk(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    });
  }
  sseChunk(res, {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (req.method === "GET" && req.url?.includes("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }));
      return;
    }
    if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    let body;
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad json" } }));
      return;
    }
    const decision = decide(body);
    log({ role, kind: "response", decision });
    respond(res, decision, body.model ?? "mock-model");
  });
});

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`mock-model-server role=${role} port=${port}\n`);
});
