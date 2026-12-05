#!/usr/bin/env node
// Talk to the agent by typing, with your real model and no phone: the same session code as a call,
// driven over a local WebSocket. Good for tuning the prompt and business.json before buying a number.
//
//   export LLM_BASE_URL=https://apidly.com/api/v1/endpoints/EPN_ID/openai/v1 LLM_API_KEY=... LLM_MODEL=qwen3-8b
//   node scripts/chat.mjs           (or: npm run chat)
// Without LLM_BASE_URL it uses the built-in mock model.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { loadConfig, testConfig } from "../src/config.js";
import { createApp } from "../src/server.js";
import { startMockLlm } from "./mock-llm.mjs";

const base = loadConfig({ ...process.env, NODE_ENV: "development" });
const mock = base.llm.baseUrl ? null : await startMockLlm({ tokenDelayMs: 10 });
const dir = mkdtempSync(join(tmpdir(), "voice-agent-chat-"));
const cfg = testConfig({
  ...base,
  publicUrl: "",
  twilio: { ...base.twilio, authToken: "" },
  llm: mock ? { ...base.llm, baseUrl: mock.url, model: "mock" } : base.llm,
  budget: { ...base.budget, ledgerFile: join(dir, "ledger.json") },
  bookingsFile: join(dir, "bookings.json"),
});
const app = createApp(cfg, { log: (lvl, m) => lvl !== "debug" && console.error(`\x1b[90m[${lvl}] ${m}\x1b[0m`), endDelay: () => 200 });
await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
const { port } = app.server.address();

console.log(`\x1b[90mModel: ${cfg.llm.model} at ${cfg.llm.baseUrl}${mock ? " (mock)" : ""}. Type /quit to hang up.\x1b[0m`);
console.log(`\x1b[32magent\x1b[0m  ${app.business.greeting}`);

const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
ws.send(JSON.stringify({ type: "setup", callSid: `CAchat${Date.now()}`, from: process.env.CALLER ?? "+447700900123" }));

const rl = createInterface({ input: process.stdin, output: process.stdout });
let line = "";
let resolveTurn = () => {};
ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.type === "text") {
    if (!line) process.stdout.write("\x1b[32magent\x1b[0m  ");
    process.stdout.write(msg.token);
    line += msg.token;
    if (msg.last) {
      process.stdout.write("\n");
      line = "";
      resolveTurn();
    }
  } else if (msg.type === "end") {
    console.log(`\x1b[90m[call ended: ${msg.handoffData}]\x1b[0m`);
    resolveTurn("end");
  }
});

const prompt = () => process.stdout.write("\x1b[36mcaller\x1b[0m ");
prompt();
for await (const raw of rl) {
  const text = raw.trim();
  if (text === "/quit") break;
  if (!text) {
    prompt();
    continue;
  }
  if (!process.stdin.isTTY) process.stdout.write(`${text}\n`);
  const done = new Promise((r) => (resolveTurn = r));
  ws.send(JSON.stringify(/^\d$|^[*#]$/.test(text) ? { type: "dtmf", digit: text } : { type: "prompt", voicePrompt: text, last: true }));
  if ((await done) === "end") break;
  prompt();
}
rl.close();
ws.close();
await new Promise((r) => setTimeout(r, 100));
console.log(`\x1b[90m${JSON.stringify(app.budget.snapshot().recent[0] ?? {})}\x1b[0m`);
app.server.closeAllConnections?.();
app.server.close();
await mock?.close();
