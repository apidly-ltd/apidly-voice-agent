#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { createApp } from "./server.js";

let cfg;
try {
  cfg = loadConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const { server } = createApp(cfg);
server.listen(cfg.port, () => {
  const base = cfg.publicUrl || `http://localhost:${cfg.port}`;
  console.log(`Voice agent listening on :${cfg.port}`);
  console.log(`  Twilio "A call comes in" webhook: POST ${base}/twiml`);
  console.log(`  Model: ${cfg.llm.model} at ${cfg.llm.baseUrl || "(LLM_BASE_URL not set: calls go straight to message-taking)"}`);
  console.log(`  Budget: $${cfg.budget.dailyUsd}/day, $${cfg.budget.monthlyUsd}/month, ${cfg.budget.callMaxSeconds}s per call`);
  if (!cfg.twilio.authToken) console.warn("  WARNING: TWILIO_AUTH_TOKEN not set, webhook signatures are NOT checked (local use only)");
});

const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
