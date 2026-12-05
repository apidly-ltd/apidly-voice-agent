#!/usr/bin/env node
// Fills the dashboard with simulated calls (mock model, no accounts) and keeps one call open, so you can
// see the page at http://localhost:8799/dashboard. Ctrl+C to stop.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { testConfig } from "../src/config.js";
import { createApp } from "../src/server.js";
import { startMockLlm } from "./mock-llm.mjs";
import { runCall } from "./mock-relay.mjs";

const port = Number(process.env.PORT ?? 8799);
const mock = await startMockLlm({ tokenDelayMs: 5 });
const dir = mkdtempSync(join(tmpdir(), "voice-agent-demo-"));
const base = testConfig();
const cfg = testConfig({
  llm: { ...base.llm, baseUrl: mock.url, model: "qwen3-8b (mock)" },
  budget: { ...base.budget, ledgerFile: join(dir, "ledger.json"), voiceUsdPerMinute: 0.1, endpointUsdPerHour: 1.2 },
  bookingsFile: join(dir, "bookings.json"),
  humanPhone: "+447700900999",
});
const t0 = Date.parse("2027-01-12T09:30:00Z");
const s0 = Date.now();
const app = createApp(cfg, { log: () => {}, endDelay: () => 100, now: () => t0 + (Date.now() - s0) * 20 });
await new Promise((r) => app.server.listen(port, "127.0.0.1", r));
const ws = `ws://127.0.0.1:${port}/relay`;
const admit = (from) => fetch(`http://127.0.0.1:${port}/twiml`, { method: "POST", body: new URLSearchParams({ From: from }) });

await admit("+447700900123");
await runCall(ws, ["Hi, I've got a flat tyre. Can I book a puncture repair for tomorrow?", "The first one, my name is Sam", "No thanks, that's all"], { from: "+447700900123", callSid: "CAdemo1" });
await admit("+447700900456");
await runCall(ws, ["Can I book a full service on Saturday?", "The second one, my name is Ana", "bye"], { from: "+447700900456", callSid: "CAdemo2" });

// A call in progress.
await admit("+447700900789");
const live = new WebSocket(ws);
await new Promise((r) => live.addEventListener("open", r, { once: true }));
live.send(JSON.stringify({ type: "setup", callSid: "CAdemo3", from: "+447700900789" }));
live.send(JSON.stringify({ type: "prompt", voicePrompt: "Do you fix e-bikes? Mine needs a check on Thursday.", last: true }));

console.log(`Dashboard: http://127.0.0.1:${port}/dashboard`);
