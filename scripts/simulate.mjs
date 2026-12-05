#!/usr/bin/env node
// Runs a whole phone call on this computer with no Twilio account and no GPU:
// mock model (OpenAI-compatible SSE) <- agent server -> mock ConversationRelay client.
//
//   node scripts/simulate.mjs              booking call (tags mode)
//   node scripts/simulate.mjs --native     same call with OpenAI tool calling
//   node scripts/simulate.mjs --cold       endpoint scaled to zero: first requests get 503 + Retry-After
//   node scripts/simulate.mjs --paused     endpoint paused by its spending cap: agent takes a message
//   node scripts/simulate.mjs --interrupt  caller talks over the agent
//   node scripts/simulate.mjs --budget     per-day budget already used: call refused before connecting
//   node scripts/simulate.mjs --real       use LLM_BASE_URL / LLM_API_KEY / LLM_MODEL from the environment

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig, testConfig } from "../src/config.js";
import { createApp } from "../src/server.js";
import { startMockLlm } from "./mock-llm.mjs";
import { runCall } from "./mock-relay.mjs";

const args = new Set(process.argv.slice(2));
const dir = mkdtempSync(join(tmpdir(), "voice-agent-sim-"));
const real = args.has("--real");

const mock = real ? null : await startMockLlm({ coldMs: args.has("--cold") ? 2500 : 0, paused: args.has("--paused"), tokenDelayMs: 8 });
const base = real ? loadConfig() : testConfig();
const cfg = testConfig({
  ...base,
  production: false,
  publicUrl: "",
  twilio: { ...base.twilio, authToken: "" },
  llm: real ? base.llm : { ...base.llm, baseUrl: mock.url, apiKey: "test", model: "mock-model", toolMode: args.has("--native") ? "native" : "tags" },
  budget: { ...base.budget, ledgerFile: join(dir, "ledger.json"), dailyUsd: args.has("--budget") ? 0 : base.budget.dailyUsd },
  bookingsFile: join(dir, "bookings.json"),
  humanPhone: "+447700900999",
});

// A fixed Tuesday morning in London, so "tomorrow" always has free times in the demo.
const now = real && !args.has("--fixed-clock") ? Date.now : (() => { const t0 = Date.parse("2027-01-12T09:30:00Z"), s0 = Date.now(); return () => t0 + (Date.now() - s0); })();
const app = createApp(cfg, { log: () => {}, endDelay: () => 300, now });
await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
const { port } = app.server.address();
const http = `http://127.0.0.1:${port}`;

const color = { caller: "\x1b[36m", agent: "\x1b[32m", sys: "\x1b[90m", reset: "\x1b[0m" };
const print = (who, text) => console.log(`${color[who] ?? ""}${who.padEnd(6)}${color.reset} ${text}`);

try {
  // 1. Twilio's incoming-call webhook.
  const twiml = await (await fetch(`${http}/twiml`, { method: "POST", body: new URLSearchParams({ From: "+447700900123", To: "+15550000000", CallSid: "CAsim" }) })).text();
  if (!twiml.includes("<ConversationRelay")) {
    print("sys", "Call refused before connecting (no relay, no model cost):");
    print("agent", twiml.match(/<Say[^>]*>(.*)<\/Say>/)?.[1] ?? twiml);
  } else {
    print("sys", `TwiML: <Connect><ConversationRelay url="${twiml.match(/url="([^"]+)"/)[1]}" .../>`);
    print("agent", "(welcome greeting, spoken by Twilio) Thanks for calling Riverside Bike Repair, this is Robin...");

    const turns = args.has("--paused")
      ? ["Hi, can I book a puncture repair for tomorrow?", "It's Sam", "My back tyre is flat, please call me when you can"]
      : args.has("--interrupt")
        ? [{ say: "What are your opening hours?", interruptAfterChars: 25 }, "Sorry, just Saturday?", "Can I book a puncture repair for Saturday?", "The first one, my name is Sam", "No thanks, that's all"]
        : ["Hi, I've got a flat tyre. Can I book a puncture repair for tomorrow?", "The first one, my name is Sam", "No thanks, that's all"];

    const started = Date.now();
    const result = await runCall(`ws://127.0.0.1:${port}/relay`, turns, { callSid: "CAsim", turnTimeoutMs: 60000 });
    for (const line of result.transcript) print(line.who, line.text);
    if (result.end) print("sys", `end -> handoffData ${JSON.stringify(result.end)}`);
    print("sys", `call took ${((Date.now() - started) / 1000).toFixed(1)} s on this computer`);
  }
  await new Promise((r) => setTimeout(r, 100));
  const status = await (await fetch(`${http}/api/status`)).json();
  print("sys", `spend today (estimate): $${status.budget.today.usd} of $${status.budget.today.limit}; calls ${status.budget.today.calls}`);
  if (status.budget.recent[0]) print("sys", `last call: ${JSON.stringify(status.budget.recent[0])}`);
  if (status.bookings[0]) print("sys", `booking saved: ${JSON.stringify(status.bookings[0])}`);
  if (status.messages[0]) print("sys", `message saved: ${JSON.stringify(status.messages[0])}`);
  if (mock) print("sys", `model requests: ${mock.state.requests.filter((r) => r.url.endsWith("/chat/completions")).length} (X-Session-Id: ${mock.state.requests.find((r) => r.headers["x-session-id"])?.headers["x-session-id"] ?? "-"})`);
} finally {
  app.server.closeAllConnections?.();
  await new Promise((r) => app.server.close(r));
  await mock?.close();
  rmSync(dir, { recursive: true, force: true });
}
