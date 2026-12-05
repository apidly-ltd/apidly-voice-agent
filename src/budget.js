// The spend guard. A public phone number can be called by anyone, as often as they like, so every call
// and every model turn is checked against limits before it costs money:
//   - per call: maximum length and maximum model turns,
//   - per caller: maximum calls per day,
//   - per day and per month: estimated spend (voice minutes + model time on the endpoint).
// The estimates use the rates you configure. The Apidly endpoint's own monthly spending cap is the
// second layer: when it pauses the endpoint, the agent switches to taking a message (see session.js).

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
const monthKey = (t) => new Date(t).toISOString().slice(0, 7);
const round = (n) => Math.round(n * 1e6) / 1e6;

export function callerHash(number) {
  return createHash("sha256").update(String(number ?? "")).digest("hex").slice(0, 16);
}

export function maskNumber(number) {
  const s = String(number ?? "");
  return s.length > 4 ? `…${s.slice(-4)}` : "unknown";
}

export class BudgetGuard {
  constructor(cfg, { now = Date.now, persist = true } = {}) {
    this.cfg = cfg;
    this.now = now;
    this.persist = persist && Boolean(cfg.ledgerFile);
    this.active = new Map();
    this.ledger = this.#load();
  }

  #load() {
    const empty = { days: {}, months: {}, recent: [] };
    if (!this.persist) return empty;
    try {
      const data = JSON.parse(readFileSync(this.cfg.ledgerFile, "utf8"));
      return { ...empty, ...data };
    } catch {
      return empty;
    }
  }

  #save() {
    if (!this.persist) return;
    mkdirSync(dirname(this.cfg.ledgerFile), { recursive: true });
    const tmp = `${this.cfg.ledgerFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.ledger, null, 2));
    renameSync(tmp, this.cfg.ledgerFile);
  }

  #day() {
    const k = dayKey(this.now());
    this.ledger.days[k] ??= { usd: 0, calls: 0, callers: {} };
    // Keep 40 days.
    const keys = Object.keys(this.ledger.days).sort();
    while (keys.length > 40) delete this.ledger.days[keys.shift()];
    return this.ledger.days[k];
  }

  /** Cost of a call that is still running, up to now. */
  #liveUsd(call) {
    const seconds = (this.now() - call.startedAt) / 1000;
    return (seconds / 60) * this.cfg.voiceUsdPerMinute + call.modelUsd;
  }

  #spent() {
    let live = 0;
    for (const c of this.active.values()) live += this.#liveUsd(c);
    const day = this.#day().usd + live;
    const month = (this.ledger.months[monthKey(this.now())] ?? 0) + live;
    return { day, month };
  }

  #overall() {
    const { day, month } = this.#spent();
    if (month >= this.cfg.monthlyUsd) return "monthly_budget";
    if (day >= this.cfg.dailyUsd) return "daily_budget";
    return null;
  }

  /** Before a call is connected (incoming-call webhook). Counts the call when it is admitted. */
  admitCall(from) {
    const reason = this.#overall();
    if (reason) return { ok: false, reason };
    const day = this.#day();
    const h = callerHash(from);
    if ((day.callers[h] ?? 0) >= this.cfg.callerDailyCalls) return { ok: false, reason: "caller_limit" };
    day.callers[h] = (day.callers[h] ?? 0) + 1;
    day.calls += 1;
    this.#save();
    return { ok: true };
  }

  startCall(callSid, from) {
    if (!this.active.has(callSid)) {
      this.active.set(callSid, { callSid, from, startedAt: this.now(), modelMs: 0, modelUsd: 0, modelTurns: 0 });
    }
    return this.active.get(callSid);
  }

  /** Before each model turn. */
  allowModelTurn(callSid) {
    const call = this.active.get(callSid);
    if (!call) return { ok: false, reason: "unknown_call" };
    if (call.modelTurns >= this.cfg.callMaxModelTurns) return { ok: false, reason: "call_turns" };
    if (this.now() - call.startedAt >= this.cfg.callMaxSeconds * 1000) return { ok: false, reason: "call_time" };
    const reason = this.#overall();
    if (reason) return { ok: false, reason };
    return { ok: true };
  }

  /** Seconds left before the per-call limit. */
  secondsLeft(callSid) {
    const call = this.active.get(callSid);
    if (!call) return 0;
    return Math.max(0, this.cfg.callMaxSeconds - (this.now() - call.startedAt) / 1000);
  }

  /**
   * After each model turn. Apidly bills endpoint workers per second, not per request, so the estimate
   * is the time the model spent on this turn at the endpoint's hourly price (an upper bound for one
   * request on one worker; idle time before scale-to-zero is covered by the endpoint's own cap).
   */
  recordModel(callSid, ms) {
    const call = this.active.get(callSid);
    if (!call) return;
    call.modelTurns += 1;
    call.modelMs += ms;
    call.modelUsd = (call.modelMs / 3_600_000) * this.cfg.endpointUsdPerHour;
  }

  endCall(callSid, outcome = "completed") {
    const call = this.active.get(callSid);
    if (!call) return null;
    this.active.delete(callSid);
    const seconds = Math.max(0, (this.now() - call.startedAt) / 1000);
    const usd = round(this.#liveUsdAt(call, seconds));
    const day = this.#day();
    day.usd = round(day.usd + usd);
    const mk = monthKey(this.now());
    this.ledger.months[mk] = round((this.ledger.months[mk] ?? 0) + usd);
    const entry = {
      at: new Date(call.startedAt).toISOString(),
      caller: maskNumber(call.from),
      seconds: Math.round(seconds),
      modelTurns: call.modelTurns,
      modelSeconds: Math.round(call.modelMs / 100) / 10,
      usd,
      outcome,
    };
    this.ledger.recent.unshift(entry);
    this.ledger.recent.length = Math.min(this.ledger.recent.length, 50);
    this.#save();
    return entry;
  }

  #liveUsdAt(call, seconds) {
    return (seconds / 60) * this.cfg.voiceUsdPerMinute + call.modelUsd;
  }

  snapshot() {
    const { day, month } = this.#spent();
    return {
      today: { usd: round(day), limit: this.cfg.dailyUsd, calls: this.#day().calls },
      month: { usd: round(month), limit: this.cfg.monthlyUsd },
      perCall: {
        maxSeconds: this.cfg.callMaxSeconds,
        maxModelTurns: this.cfg.callMaxModelTurns,
        callerDailyCalls: this.cfg.callerDailyCalls,
      },
      rates: { voiceUsdPerMinute: this.cfg.voiceUsdPerMinute, endpointUsdPerHour: this.cfg.endpointUsdPerHour },
      active: [...this.active.values()].map((c) => ({
        caller: maskNumber(c.from),
        seconds: Math.round((this.now() - c.startedAt) / 1000),
        modelTurns: c.modelTurns,
        usd: round(this.#liveUsd(c)),
      })),
      recent: this.ledger.recent.slice(0, 20),
    };
  }
}
