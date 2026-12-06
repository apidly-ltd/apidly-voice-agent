import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatReport, runDoctor } from "../src/doctor.js";

const prod = {
  NODE_ENV: "production",
  PUBLIC_URL: "https://voice.example.com",
  TWILIO_AUTH_TOKEN: "t",
  LLM_BASE_URL: "https://apidly.example/v1",
  LLM_API_KEY: "k",
  LLM_MODEL: "Qwen/Qwen3-8B",
  DASHBOARD_TOKEN: "d",
  VOICE_USD_PER_MIN: "0.12",
  ENDPOINT_USD_PER_HOUR: "0.9",
};

const reply = (status, body = "", headers = {}) => ({
  ok: status < 400,
  status,
  headers: { get: (n) => headers[n.toLowerCase()] ?? null },
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  json: async () => body,
});

const fakeFetch = (models) => async (url) => (url.endsWith("/healthz") ? reply(200, { ok: true }) : models(url));
const by = (r) => Object.fromEntries(r.checks.map((c) => [c.name, c]));

describe("doctor", () => {
  it("passes a complete deployment", async () => {
    const r = await runDoctor(prod, { fetch: fakeFetch(() => reply(200, { data: [{ id: "Qwen/Qwen3-8B" }] })) });
    assert.equal(r.failed, false);
    assert.match(by(r)["Twilio webhook"].detail, /POST https:\/\/voice\.example\.com\/twiml/);
    assert.equal(by(r)["model endpoint"].level, "ok");
    assert.match(formatReport(r), /^PASS {2}configuration/m);
  });

  it("fails on missing production settings and names them", async () => {
    const r = await runDoctor({ NODE_ENV: "production" }, { fetch: fakeFetch(() => reply(200)) });
    assert.equal(r.failed, true);
    assert.match(by(r).configuration.detail, /PUBLIC_URL/);
  });

  it("tells a paused endpoint from a cold start and from a wrong key or model", async () => {
    const run = (models) => runDoctor(prod, { fetch: fakeFetch(models) });
    assert.equal(by(await run(() => reply(503, '{"error":"endpoint_paused"}')))["model endpoint"].level, "fail");
    const cold = by(await run(() => reply(503, "{}", { "retry-after": "20" })))["model endpoint"];
    assert.equal(cold.level, "warn");
    assert.match(cold.detail, /20s/);
    assert.match(by(await run(() => reply(401)))["model endpoint"].detail, /LLM_API_KEY/);
    assert.match(by(await run(() => reply(200, { data: [{ id: "other" }] })))["model endpoint"].detail, /not LLM_MODEL/);
  });

  it("fails when the server or the endpoint cannot be reached", async () => {
    const down = async () => {
      throw new Error("ECONNREFUSED");
    };
    const r = await runDoctor(prod, { fetch: down });
    assert.equal(by(r)["server reachable"].level, "fail");
    assert.equal(by(r)["model endpoint"].level, "fail");
  });

  it("warns about default rates and refuses unsigned webhooks", async () => {
    const env = { ...prod, ALLOW_UNSIGNED_WEBHOOKS: "1" };
    delete env.VOICE_USD_PER_MIN;
    const r = await runDoctor(env, { fetch: fakeFetch(() => reply(200, { data: [{ id: "Qwen/Qwen3-8B" }] })) });
    assert.equal(r.failed, true);
    assert.equal(by(r).signatures.level, "fail");
    assert.ok(r.checks.some((c) => c.level === "warn" && /VOICE_USD_PER_MIN/.test(c.detail)));
  });
});
