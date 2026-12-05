// End-to-end: real HTTP + WebSocket server, mock OpenAI-compatible model, mock ConversationRelay client.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { testConfig } from "../src/config.js";
import { LlmClient, LlmError } from "../src/llm.js";
import { createApp } from "../src/server.js";
import { computeSignature } from "../src/twilio.js";
import { startMockLlm } from "../scripts/mock-llm.mjs";
import { runCall } from "../scripts/mock-relay.mjs";

const TUE_0930_LONDON = Date.parse("2027-01-12T09:30:00Z");

async function harness({ mock: mockOpts = {}, cfg: over = {}, deps = {} } = {}) {
  const mock = await startMockLlm(mockOpts);
  const dir = mkdtempSync(join(tmpdir(), "voice-agent-test-"));
  const base = testConfig();
  const cfg = testConfig({
    llm: { ...base.llm, baseUrl: mock.url, apiKey: "k", model: "mock", firstTokenFillerMs: 5000, coldStartMaxMs: 10000, ...(over.llm ?? {}) },
    budget: { ...base.budget, ledgerFile: join(dir, "ledger.json"), ...(over.budget ?? {}) },
    bookingsFile: join(dir, "bookings.json"),
    humanPhone: over.humanPhone ?? "+447700900999",
    twilio: { ...base.twilio, ...(over.twilio ?? {}) },
    publicUrl: over.publicUrl ?? "",
    dashboardToken: over.dashboardToken ?? "",
  });
  const sent = [];
  let t0 = TUE_0930_LONDON;
  const start = Date.now();
  const app = createApp(cfg, {
    log: () => {},
    endDelay: () => 20,
    now: () => t0 + (Date.now() - start),
    sms: async (to, body) => {
      sent.push({ to, body });
      return true;
    },
    ...deps,
  });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const { port } = app.server.address();
  return {
    app,
    mock,
    cfg,
    sent,
    http: `http://127.0.0.1:${port}`,
    ws: `ws://127.0.0.1:${port}/relay`,
    close: async () => {
      app.server.closeAllConnections?.();
      await new Promise((r) => app.server.close(r));
      await mock.close();
    },
  };
}

const chatRequests = (mock) => mock.state.requests.filter((r) => r.url.endsWith("/chat/completions"));

describe("LLM client against an OpenAI-compatible stream", () => {
  let mock;
  before(async () => {
    mock = await startMockLlm();
  });
  after(() => mock.close());
  const client = (o = {}) =>
    new LlmClient({ baseUrl: mock.url, apiKey: "k", model: "m", maxTokens: 50, temperature: 0, coldStartMaxMs: 8000, requestTimeoutMs: 5000, disableThinking: true, ...o });

  it("streams content and assembles native tool calls from fragments", async () => {
    const deltas = [];
    const out = await client().chat({
      messages: [{ role: "user", content: "Can I book a brake adjustment on Friday?" }],
      tools: [{ type: "function", function: { name: "check_availability", parameters: {} } }],
      sessionId: "CA 123/x",
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(out.text, "Let me check.");
    assert.ok(deltas.length > 1, "streamed in pieces");
    assert.deepEqual(out.toolCalls[0].arguments, { service: "brakes", day: "friday" });
    const req = mock.state.requests.at(-1);
    assert.equal(req.headers.authorization, "Bearer k");
    assert.equal(req.headers["x-session-id"], "CA123x", "sticky session header is sanitized");
    assert.equal(req.body.stream, true);
    assert.deepEqual(req.body.chat_template_kwargs, { enable_thinking: false });
  });

  it("waits through a cold start (503 + Retry-After) and says so once", async () => {
    mock.state.coldLeft = 1;
    let waits = 0;
    const out = await client().chat({ messages: [{ role: "user", content: "hours?" }], onWait: () => waits++ });
    assert.equal(waits, 1);
    assert.match(out.text, /open/);
  });

  it("reports a paused endpoint (monthly spending cap) without retrying", async () => {
    mock.state.paused = true;
    const before = mock.state.requests.length;
    await assert.rejects(client().chat({ messages: [{ role: "user", content: "hi" }] }), (e) => e instanceof LlmError && e.code === "paused");
    assert.equal(mock.state.requests.length - before, 1);
    mock.state.paused = false;
  });

  it("gives up on a cold start that outlasts COLD_START_MAX_MS", async () => {
    mock.state.coldLeft = 100;
    await assert.rejects(client({ coldStartMaxMs: 1500 }).chat({ messages: [{ role: "user", content: "hi" }] }), (e) => e.code === "cold");
    mock.state.coldLeft = 0;
  });
});

describe("phone calls end to end", () => {
  it("books a repair in tags mode, texts a confirmation, and hangs up cleanly", async () => {
    const h = await harness();
    try {
      const twiml = await (await fetch(`${h.http}/twiml`, { method: "POST", body: new URLSearchParams({ From: "+447700900123" }) })).text();
      assert.match(twiml, /<ConversationRelay url="ws:\/\/127\.0\.0\.1:\d+\/relay"/);
      assert.match(twiml, /welcomeGreeting="Thanks for calling Riverside Bike Repair/);
      const res = await runCall(h.ws, ["I have a flat. Can I book a puncture repair for tomorrow?", "The first one, my name is Sam", "No thanks, that's all"]);
      const agent = res.transcript.filter((l) => l.who === "agent").map((l) => l.text);
      assert.match(agent[0], /^Let me check\. I can do Wednesday 13 January at 9 AM/);
      assert.doesNotMatch(agent.join(" "), /<tool>|\{"name"/, "tool tags are never spoken");
      assert.match(agent[1], /booked for a puncture repair on Wednesday 13 January at 9 AM/);
      assert.deepEqual(res.end, { reason: "completed", callSid: res.end.callSid });
      assert.equal(h.app.store.data.bookings[0].slot, "2027-01-13 09:00");
      assert.equal(h.sent[0].to, "+447700900123");
      assert.match(h.sent[0].body, /Puncture repair booked for Wednesday 13 January at 9 AM/);
      const reqs = chatRequests(h.mock);
      assert.ok(reqs.every((r) => r.headers["x-session-id"] === reqs[0].headers["x-session-id"]), "one sticky session per call");
      assert.ok(!reqs[0].body.tools, "tags mode sends no tools array");
      await new Promise((r) => setTimeout(r, 50));
      const recent = h.app.budget.snapshot().recent[0];
      assert.equal(recent.outcome, "completed");
      assert.ok(recent.modelTurns >= 4);
    } finally {
      await h.close();
    }
  });

  it("does the same with OpenAI tool calling (TOOL_MODE=native)", async () => {
    const h = await harness({ cfg: { llm: { toolMode: "native" } } });
    try {
      const res = await runCall(h.ws, ["Can I book a full service on Saturday?", "The second one, my name is Ana", "bye"]);
      assert.match(res.transcript[3].text, /booked for a full service on Saturday 16 January at 10:30 AM/);
      const reqs = chatRequests(h.mock);
      assert.ok(reqs[0].body.tools.some((t) => t.function.name === "transfer_to_human"));
      const withTool = reqs.find((r) => r.body.messages.some((m) => m.role === "tool"));
      const asst = withTool.body.messages.find((m) => m.tool_calls);
      assert.equal(asst.tool_calls[0].function.name, "check_availability");
    } finally {
      await h.close();
    }
  });

  it("keeps only what the caller heard when they interrupt", async () => {
    const h = await harness({ mock: { tokenDelayMs: 15 } });
    try {
      const res = await runCall(h.ws, [{ say: "What are your opening hours?", interruptAfterChars: 12 }, "Just Saturday?"]);
      assert.match(res.transcript[1].text, /\[caller interrupts\]$/);
      const last = chatRequests(h.mock).at(-1).body.messages;
      const asst = last.filter((m) => m.role === "assistant").at(-1);
      assert.ok(asst.content.endsWith("..."), "interrupted reply is cut where the caller stopped it");
      assert.ok(asst.content.length < 30);
      assert.equal(last.at(-1).content, "Just Saturday?");
      assert.match(res.transcript[3].text, /Saturdays we're open ten till four/);
    } finally {
      await h.close();
    }
  });

  it("takes a message without the model when the endpoint is paused by its spending cap", async () => {
    const h = await harness({ mock: { paused: true } });
    try {
      const res = await runCall(h.ws, ["Can I book a puncture repair?", "This is Priya.", "Please call me back about my wheel"]);
      assert.match(res.transcript[1].text, /take a message/);
      assert.match(res.transcript[3].text, /Thanks, Priya\./);
      assert.match(res.transcript[5].text, /call you back on the number ending 0 1 2 3/);
      assert.equal(res.end.reason, "message_taken");
      assert.equal(h.app.store.data.messages[0].message, "Please call me back about my wheel");
      assert.equal(chatRequests(h.mock).length, 1, "no model calls after the pause is seen");
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(h.app.budget.snapshot().recent[0].outcome, "fallback_paused");
    } finally {
      await h.close();
    }
  });

  it("says something while the endpoint starts a worker", async () => {
    const h = await harness({ mock: { coldMs: 1500 } });
    try {
      const res = await runCall(h.ws, ["Are you open on Thursday evening?"]);
      assert.match(res.transcript[1].text, /^Sorry for the wait, I'm just getting set up\. /);
    } finally {
      await h.close();
    }
  });

  it("transfers to a person on keypad 0 and the action webhook dials them", async () => {
    const h = await harness();
    try {
      const res = await runCall(h.ws, [{ dtmf: "0" }]);
      assert.equal(res.end.reason, "transfer");
      const twiml = await (
        await fetch(`${h.http}/action`, { method: "POST", body: new URLSearchParams({ HandoffData: JSON.stringify(res.end) }) })
      ).text();
      assert.match(twiml, /<Dial>\+447700900999<\/Dial>/);
      const hang = await (await fetch(`${h.http}/action`, { method: "POST", body: new URLSearchParams({ HandoffData: '{"reason":"completed"}' }) })).text();
      assert.match(hang, /<Hangup\/>/);
      const failed = await (await fetch(`${h.http}/action`, { method: "POST", body: new URLSearchParams({ SessionStatus: "failed", ErrorCode: "64105" }) })).text();
      assert.match(failed, /<Say>Sorry, our assistant is having trouble\. Connecting you to the team\.<\/Say><Dial>/);
    } finally {
      await h.close();
    }
  });

  it("ends the call politely at the per-call model-turn limit", async () => {
    const h = await harness({ cfg: { budget: { callMaxModelTurns: 1 } } });
    try {
      const res = await runCall(h.ws, ["What are your hours?", "And on Saturday?"]);
      assert.match(res.transcript[3].text, /I have to end the call now/);
      assert.equal(res.end.reason, "call_turns");
    } finally {
      await h.close();
    }
  });

  it("refuses calls before connecting once the daily budget or the caller's limit is reached", async () => {
    const h = await harness({ cfg: { budget: { callerDailyCalls: 1 } } });
    try {
      const call = () => fetch(`${h.http}/twiml`, { method: "POST", body: new URLSearchParams({ From: "+15551230000" }) }).then((r) => r.text());
      assert.match(await call(), /ConversationRelay/);
      assert.match(await call(), /reached today(?:'|&apos;)s limit of calls/);
    } finally {
      await h.close();
    }
    const h2 = await harness({ cfg: { budget: { dailyUsd: 0 } } });
    try {
      const twiml = await (await fetch(`${h2.http}/twiml`, { method: "POST", body: new URLSearchParams({ From: "+1" }) })).text();
      assert.match(twiml, /<Say[^>]*>Sorry, our phone assistant is closed for today/);
      assert.equal(h2.mock.state.requests.length, 0, "a refused call never touches the model");
    } finally {
      await h2.close();
    }
  });

  it("checks Twilio signatures on the webhook and the WebSocket when a token is set", async () => {
    const h = await harness({ cfg: { twilio: { authToken: "secret" }, publicUrl: "https://voice.example", dashboardToken: "dash" } });
    try {
      const params = { From: "+447700900123", CallSid: "CA1" };
      const bad = await fetch(`${h.http}/twiml`, { method: "POST", body: new URLSearchParams(params) });
      assert.equal(bad.status, 403);
      const good = await fetch(`${h.http}/twiml`, {
        method: "POST",
        headers: { "x-twilio-signature": computeSignature("secret", "https://voice.example/twiml", params) },
        body: new URLSearchParams(params),
      });
      assert.equal(good.status, 200);
      assert.match(await good.text(), /url="wss:\/\/voice\.example\/relay"/);
      await assert.rejects(runCall(h.ws, ["hi"]), /could not connect/);
      const status = await fetch(`${h.http}/api/status`);
      assert.equal(status.status, 401);
      const ok = await fetch(`${h.http}/api/status`, { headers: { authorization: "Bearer dash" } });
      assert.equal((await ok.json()).business, "Riverside Bike Repair");
    } finally {
      await h.close();
    }
  });
});
