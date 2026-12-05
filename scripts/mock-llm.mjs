// A stand-in for an OpenAI-compatible endpoint (what vLLM serves on an Apidly serverless endpoint),
// so the agent can be tested with no account, no key and no GPU. It streams Server-Sent Events like
// vLLM, can emit tool calls in either mode, and can act like a cold or a paused endpoint.
//
//   node scripts/mock-llm.mjs            # listens on :8090, base URL http://localhost:8090/v1

import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

/** Deterministic "model": reads the conversation and decides what a good agent would say. */
export function scriptedReply(messages, { toolMode }) {
  const last = messages[messages.length - 1];
  const text = String(last?.content ?? "");
  const lower = text.toLowerCase();
  const toolResult =
    last?.role === "tool"
      ? { name: findCallName(messages, last.tool_call_id), body: safe(last.content) }
      : /^\[tool result (\w+)\] (.*)$/s.test(text)
        ? { name: text.match(/^\[tool result (\w+)\]/)[1], body: safe(text.replace(/^\[tool result \w+\] /s, "")) }
        : null;

  if (toolResult?.name === "check_availability") {
    const slots = toolResult.body.slots ?? [];
    if (!slots.length) return { say: "Sorry, that day is full. Would another day work?" };
    return { say: `I can do ${slots[0].spoken}, or ${slots[1]?.spoken ?? "later that day"}. Which suits you?` };
  }
  if (toolResult?.name === "book_appointment") {
    const b = toolResult.body;
    if (!b.ok) return { say: "Sorry, that time just went. Shall I find the next one?" };
    return { say: `You're booked for a ${b.service.toLowerCase()} on ${b.when}. Your reference is ${b.confirmation.replace("-", "").split("").join(" ")}. Anything else?` };
  }
  if (toolResult?.name === "take_message") return { say: "I've passed that on. Anything else?" };
  if (toolResult) return { say: "Okay." };

  if (/\b(person|human|someone|manager)\b/.test(lower)) {
    return { say: "Of course.", tool: { name: "transfer_to_human", arguments: { reason: "caller asked for a person" } } };
  }
  if (/\b(that's all|thats all|no thanks|bye|goodbye|nothing else)\b/.test(lower)) {
    return { say: "Thanks for calling Riverside Bike Repair. Goodbye!", tool: { name: "end_call", arguments: {} } };
  }
  const offered = lastOfferedSlots(messages);
  if (offered.length && /\b(first|second|that one|the earlier|the later)\b/.test(lower)) {
    const slot = /\b(second|later)\b/.test(lower) ? offered[1] ?? offered[0] : offered[0];
    const name = (text.match(/name is ([A-Z][a-z]+)/) ?? text.match(/it'?s ([A-Z][a-z]+)/))?.[1];
    if (!name) return { say: "Great. Can I take your first name?" };
    return { say: `Thanks ${name}, booking that now.`, tool: { name: "book_appointment", arguments: { name, service: lastService(messages), slot: slot.slot } } };
  }
  const service = /puncture|flat/.test(lower) ? "puncture" : /service/.test(lower) ? "service" : /brake/.test(lower) ? "brakes" : /e-?bike/.test(lower) ? "ebike" : null;
  if (service) {
    const day = (lower.match(/\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday)\b/) ?? [])[1] ?? "tomorrow";
    return { say: "Let me check.", tool: { name: "check_availability", arguments: { service, day } } };
  }
  if (/\bsaturday\b/.test(lower)) return { say: "On Saturdays we're open ten till four." };
  if (/\b(open|hours|close)\b/.test(lower)) return { say: "We're open nine to six on weekdays, late till seven on Thursdays, and ten to four on Saturdays." };
  return { say: "Sure. Would you like to book a repair, or leave a message?" };
}

function safe(s) {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

function findCallName(messages, id) {
  for (let i = messages.length - 1; i >= 0; i--) for (const c of messages[i].tool_calls ?? []) if (c.id === id) return c.function.name;
  return "";
}

function lastOfferedSlots(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const raw = m.role === "tool" ? m.content : String(m.content ?? "").startsWith("[tool result check_availability]") ? m.content.replace(/^\[tool result \w+\] /, "") : null;
    if (raw) {
      const body = safe(raw);
      if (body.slots) return body.slots;
    }
  }
  return [];
}

function lastService(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    for (const c of m.tool_calls ?? []) if (c.function.name === "check_availability") return safe(c.function.arguments).service;
    const tag = String(m.content ?? "").match(/<tool>(.*?)<\/tool>/s);
    if (tag) {
      const t = safe(tag[1]);
      if (t.name === "check_availability") return t.arguments.service;
    }
  }
  return "puncture";
}

export function startMockLlm({ port = 0, coldStarts = 0, coldMs = 0, paused = false, tokenDelayMs = 0, firstTokenDelayMs = 0 } = {}) {
  // coldStarts: the next N requests get 503. coldMs: every request gets 503 until this long after the first one
  // (a worker booting after scale-to-zero).
  const state = { requests: [], coldLeft: coldStarts, paused, firstAt: 0, calls: 0 };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    state.requests.push({ method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });

    if (state.paused) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "endpoint_paused", message: "This endpoint is paused: it reached its monthly spending cap." } }));
      return;
    }
    state.firstAt ||= Date.now();
    const booting = coldMs > 0 && Date.now() - state.firstAt < coldMs;
    if (state.coldLeft > 0 || booting) {
      if (state.coldLeft > 0) state.coldLeft -= 1;
      res.writeHead(503, { "content-type": "application/json", "retry-after": "1" });
      res.end(JSON.stringify({ error: { code: "no_ready_worker", message: "The worker is not ready to answer yet." } }));
      return;
    }
    if (req.method === "GET" && req.url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }));
      return;
    }
    if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
      res.writeHead(404).end();
      return;
    }
    const body = JSON.parse(raw);
    const native = Array.isArray(body.tools) && body.tools.length > 0;
    const reply = scriptedReply(body.messages, { toolMode: native ? "native" : "tags" });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const sendChunk = (delta, extra = {}) =>
      res.write(`data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", choices: [{ index: 0, delta, ...extra }] })}\n\n`);
    if (firstTokenDelayMs) await sleep(firstTokenDelayMs);
    let content = reply.say;
    if (reply.tool && !native) content += `<tool>${JSON.stringify(reply.tool)}</tool>`;
    // Split into small pieces, including inside the tag, to exercise the stream parser.
    for (const piece of content.match(/.{1,5}/gs) ?? []) {
      if (res.destroyed) return;
      sendChunk({ content: piece });
      if (tokenDelayMs) await sleep(tokenDelayMs);
    }
    if (reply.tool && native) {
      const args = JSON.stringify(reply.tool.arguments);
      const id = `call_${++state.calls}`;
      sendChunk({ tool_calls: [{ index: 0, id, type: "function", function: { name: reply.tool.name, arguments: "" } }] });
      sendChunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(0, 10) } }] });
      sendChunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(10) } }] });
    }
    sendChunk({}, { finish_reason: reply.tool && native ? "tool_calls" : "stop" });
    res.write(`data: ${JSON.stringify({ id: "mock", choices: [], usage: { prompt_tokens: 400, completion_tokens: 30, total_tokens: 430 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () => {
      const { port: p } = server.address();
      resolve({
        url: `http://127.0.0.1:${p}/v1`,
        state,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
      });
    })
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const port = Number(process.env.PORT ?? 8090);
  startMockLlm({ port, tokenDelayMs: 15 }).then(({ url }) => console.log(`Mock OpenAI-compatible model at ${url}`));
}
