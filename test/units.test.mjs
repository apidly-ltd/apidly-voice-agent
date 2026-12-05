import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { BudgetGuard } from "../src/budget.js";
import { BookingStore, BusinessTools, loadBusiness, normalizeSlot, spokenSlot } from "../src/business.js";
import { loadConfig } from "../src/config.js";
import { systemPrompt } from "../src/prompt.js";
import { SpeechFilter, parseTagToolCall } from "../src/speech.js";
import { computeSignature, relayTwiml, validSignature, xml } from "../src/twilio.js";
import { acceptKey, decodeFrame, encodeFrame } from "../src/ws.js";

const TUE_0930_LONDON = Date.parse("2027-01-12T09:30:00Z");
const business = loadBusiness(new URL("../business.example.json", import.meta.url).pathname);

describe("websocket framing", () => {
  it("computes the RFC 6455 accept key", () => {
    assert.equal(acceptKey("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  });
  it("round-trips masked client frames of every length class", () => {
    for (const size of [0, 5, 125, 126, 65535, 65536]) {
      const payload = Buffer.alloc(size, 0x61);
      const f = decodeFrame(encodeFrame(0x1, payload, true));
      assert.equal(f.opcode, 0x1);
      assert.equal(f.fin, true);
      assert.equal(f.payload.length, size);
    }
  });
  it("waits for more bytes, and refuses unmasked client frames", () => {
    const full = encodeFrame(0x1, Buffer.from("hello"), true);
    assert.equal(decodeFrame(full.subarray(0, 4)), null);
    assert.equal(decodeFrame(encodeFrame(0x1, Buffer.from("x"))).error, 1002);
  });
});

describe("twilio", () => {
  it("validates signatures, for both wss:// and https:// forms of the relay URL", () => {
    const params = { CallSid: "CA1", From: "+447700900123" };
    const sig = computeSignature("tok", "https://a.example/twiml", params);
    assert.ok(validSignature("tok", sig, "https://a.example/twiml", params));
    assert.ok(!validSignature("tok", sig, "https://a.example/twiml", { ...params, From: "+1" }));
    assert.ok(!validSignature("other", sig, "https://a.example/twiml", params));
    const wsSig = computeSignature("tok", "https://a.example/relay");
    assert.ok(validSignature("tok", wsSig, "wss://a.example/relay"));
    assert.ok(!validSignature("tok", "", "wss://a.example/relay"));
  });
  it("builds ConversationRelay TwiML with escaped attributes", () => {
    const t = relayTwiml({
      wsUrl: "wss://a.example/relay",
      actionUrl: "https://a.example/action",
      greeting: 'Hi & "welcome"',
      relay: { language: "en-US", interruptSensitivity: "medium", voice: "" },
    });
    assert.match(t, /<Connect action="https:\/\/a.example\/action"><ConversationRelay url="wss:\/\/a.example\/relay"/);
    assert.match(t, /welcomeGreeting="Hi &amp; &quot;welcome&quot;"/);
    assert.match(t, /dtmfDetection="true"/);
    assert.doesNotMatch(t, /voice=/);
    assert.equal(xml("<a>"), "&lt;a&gt;");
  });
});

describe("speech filter", () => {
  it("hides <tool> and <think> even when split across chunks, and returns the tool call", () => {
    const f = new SpeechFilter();
    let spoken = "";
    const tools = [];
    for (const piece of ["<thi", "nk>plan</th", "ink>Let me ", "check.<to", 'ol>{"name":"check_availability",', '"arguments":{"day":"today"}}</t', "ool>"]) {
      const out = f.push(piece);
      spoken += out.speak;
      tools.push(...out.tools);
    }
    const tail = f.flush();
    spoken += tail.speak;
    tools.push(...tail.tools);
    assert.equal(spoken, "Let me check.");
    assert.deepEqual(parseTagToolCall(tools[0]), { name: "check_availability", arguments: { day: "today" } });
  });
  it("removes markdown that sounds wrong", () => {
    const f = new SpeechFilter();
    const out = f.push("**Sure!**\n- We open at `9`.\n# Done") ;
    assert.equal(out.speak + f.flush().speak, "Sure! We open at 9. Done");
  });
  it("captures an unclosed tool tag at the end of the stream", () => {
    const f = new SpeechFilter();
    f.push('Bye.<tool>{"name":"end_call","arguments":{}}');
    assert.equal(parseTagToolCall(f.flush().tools[0]).name, "end_call");
  });
  it("rejects malformed tool JSON", () => {
    assert.equal(parseTagToolCall("not json"), null);
    assert.equal(parseTagToolCall('{"arguments":{}}'), null);
  });
});

describe("budget guard", () => {
  const cfg = (o = {}) => ({
    dailyUsd: 1,
    monthlyUsd: 10,
    callMaxSeconds: 120,
    callMaxModelTurns: 3,
    callerDailyCalls: 2,
    voiceUsdPerMinute: 0.5,
    endpointUsdPerHour: 3.6,
    ledgerFile: "",
    ...o,
  });
  it("limits calls per caller per day", () => {
    let t = TUE_0930_LONDON;
    const g = new BudgetGuard(cfg(), { now: () => t, persist: false });
    assert.ok(g.admitCall("+1").ok);
    assert.ok(g.admitCall("+1").ok);
    assert.deepEqual(g.admitCall("+1"), { ok: false, reason: "caller_limit" });
    assert.ok(g.admitCall("+2").ok);
    t += 86_400_000;
    assert.ok(g.admitCall("+1").ok, "a new UTC day resets the count");
  });
  it("stops model turns at the per-call turn and time limits", () => {
    let t = TUE_0930_LONDON;
    const g = new BudgetGuard(cfg(), { now: () => t, persist: false });
    g.startCall("CA1", "+1");
    for (let i = 0; i < 3; i++) {
      assert.ok(g.allowModelTurn("CA1").ok);
      g.recordModel("CA1", 100);
    }
    assert.equal(g.allowModelTurn("CA1").reason, "call_turns");
    g.startCall("CA2", "+2");
    t += 121_000;
    assert.equal(g.allowModelTurn("CA2").reason, "call_time");
  });
  it("counts running calls against the daily budget and books the cost at the end", () => {
    let t = TUE_0930_LONDON;
    const g = new BudgetGuard(cfg({ callMaxSeconds: 600 }), { now: () => t, persist: false });
    g.startCall("CA1", "+1");
    g.recordModel("CA1", 10_000); // 10 s at $3.60/h = $0.01
    t += 60_000; // 1 min at $0.50
    assert.ok(g.allowModelTurn("CA1").ok);
    t += 60_000; // $1.01 so far: over the $1 day
    assert.equal(g.allowModelTurn("CA1").reason, "daily_budget");
    const entry = g.endCall("CA1", "completed");
    assert.equal(entry.usd, 1.01);
    assert.equal(entry.caller, "unknown");
    assert.equal(g.admitCall("+3").reason, "daily_budget");
  });
  it("persists the ledger and stores no full phone numbers", () => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-"));
    const file = join(dir, "ledger.json");
    const g = new BudgetGuard(cfg({ ledgerFile: file }), { now: () => TUE_0930_LONDON });
    g.admitCall("+447700900123");
    g.startCall("CA1", "+447700900123");
    g.endCall("CA1");
    const raw = readFileSync(file, "utf8");
    assert.doesNotMatch(raw, /447700900123/);
    assert.match(raw, /…0123/);
    const again = new BudgetGuard(cfg({ ledgerFile: file }), { now: () => TUE_0930_LONDON });
    assert.equal(again.snapshot().today.calls, 1);
  });
});

describe("business tools", () => {
  const tools = () => new BusinessTools(business, new BookingStore(""), { now: () => TUE_0930_LONDON });
  it("offers only future free slots inside opening hours", () => {
    const t = tools();
    const today = t.checkAvailability({ service: "puncture", day: "today" });
    assert.equal(today.slots[0].slot, "2027-01-12 10:00", "at least 30 minutes from now");
    assert.equal(t.checkAvailability({ day: "sunday" }).slots.length, 0, "closed on Sunday");
    const sat = t.checkAvailability({ service: "service", day: "saturday" });
    assert.equal(sat.slots[0].slot, "2027-01-16 10:00");
    assert.equal(t.checkAvailability({ service: "unicycle" }).ok, false);
  });
  it("books, refuses double booking and overlapping longer services", async () => {
    const t = tools();
    const ok = await t.book({ name: "Sam", service: "puncture", slot: "2027-01-13 09:00" }, "+447700900123");
    assert.ok(ok.ok);
    assert.match(ok.confirmation, /^RB-\d{4}$/);
    assert.equal(ok.when, "Wednesday 13 January at 9 AM");
    const again = await t.book({ name: "Alex", service: "puncture", slot: "2027-01-13 09:00" });
    assert.equal(again.ok, false);
    const overlap = await t.book({ name: "Alex", service: "service", slot: "2027-01-13 08:30" });
    assert.equal(overlap.ok, false, "before opening");
    const longOverlap = await t.book({ name: "Alex", service: "service", slot: "2027-01-13T09:30" });
    assert.ok(longOverlap.ok, "09:30-10:30 does not overlap 09:00-09:30");
    assert.equal((await t.book({ name: "", service: "puncture", slot: "2027-01-13 11:00" })).ok, false);
  });
  it("normalizes and speaks slots", () => {
    assert.equal(normalizeSlot("2027-01-13T9:05:00"), "2027-01-13 09:05");
    assert.equal(normalizeSlot("next tuesday"), null);
    assert.equal(spokenSlot("2027-01-13 14:30"), "Wednesday 13 January at 2:30 PM");
    assert.equal(spokenSlot("2027-01-13 12:00"), "Wednesday 13 January at 12 PM");
  });
});

describe("prompt and config", () => {
  it("puts the date, hours, services and tool format in the prompt", () => {
    const p = systemPrompt({ business, toolMode: "tags", now: TUE_0930_LONDON, caller: "+1", canTransfer: false, secondsLeft: 300 });
    assert.match(p, /Today is Tuesday 12 January, 2027-01-12, local time 09:30/);
    assert.match(p, /Puncture repair \(id puncture/);
    assert.match(p, /<tool>/);
    assert.doesNotMatch(p, /transfer_to_human \{reason\}/);
    assert.match(p, /under 5 minutes/);
  });
  it("refuses to start in production without the protective settings", () => {
    assert.throws(() => loadConfig({ NODE_ENV: "production" }), /TWILIO_AUTH_TOKEN[\s\S]*LLM_BASE_URL[\s\S]*DASHBOARD_TOKEN/);
    assert.throws(() => loadConfig({ HUMAN_PHONE: "07700 900123" }), /E\.164/);
    assert.throws(() => loadConfig({ BUDGET_DAILY_USD: "lots" }), /BUDGET_DAILY_USD/);
    const ok = loadConfig({
      NODE_ENV: "production",
      PUBLIC_URL: "https://v.example",
      TWILIO_AUTH_TOKEN: "t",
      LLM_BASE_URL: "https://apidly.com/api/v1/endpoints/epn_1/openai/v1",
      LLM_API_KEY: "k",
      DASHBOARD_TOKEN: "d",
    });
    assert.equal(ok.llm.toolMode, "tags");
  });
});
