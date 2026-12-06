// Pre-flight check for a deployment: reads the same environment as the server and reports what is
// missing or wrong BEFORE a judge or a customer calls. Pure function over an injected fetch, so the
// tests run with no network. `npm run doctor` is the command-line wrapper (scripts/doctor.mjs).

import { loadConfig } from "./config.js";
import { loadBusiness } from "./business.js";

const OK = "ok";
const WARN = "warn";
const FAIL = "fail";

/**
 * @param {Record<string,string|undefined>} env
 * @param {{ fetch?: typeof fetch, timeoutMs?: number }} [opts]
 * @returns {Promise<{ checks: {level: string, name: string, detail: string}[], failed: boolean }>}
 */
export async function runDoctor(env, { fetch: f = globalThis.fetch, timeoutMs = 10000 } = {}) {
  const checks = [];
  const add = (level, name, detail) => checks.push({ level, name, detail });

  let cfg;
  try {
    cfg = loadConfig(env);
    add(OK, "configuration", cfg.production ? "production settings are complete" : "loads (NODE_ENV is not production)");
  } catch (e) {
    add(FAIL, "configuration", e.message.replace(/\n/g, " "));
    return { checks, failed: true };
  }

  try {
    const b = loadBusiness(cfg.businessFile);
    add(OK, "business file", `${cfg.businessFile}: ${b.name ?? "unnamed business"}`);
  } catch (e) {
    add(FAIL, "business file", `${cfg.businessFile}: ${e.message}`);
  }

  if (cfg.publicUrl) {
    add(OK, "Twilio webhook", `set "A call comes in" to POST ${cfg.publicUrl}/twiml`);
    try {
      const res = await f(`${cfg.publicUrl}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
      add(res.ok ? OK : FAIL, "server reachable", `${cfg.publicUrl}/healthz answered ${res.status}`);
    } catch (e) {
      add(FAIL, "server reachable", `${cfg.publicUrl}/healthz: ${e.message}`);
    }
  } else {
    add(WARN, "Twilio webhook", "PUBLIC_URL is empty: fine for local runs, required for a real number");
  }

  if (cfg.llm.baseUrl && cfg.llm.apiKey) {
    try {
      const res = await f(`${cfg.llm.baseUrl}/models`, {
        headers: { authorization: `Bearer ${cfg.llm.apiKey}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 503) {
        const wait = res.headers.get("retry-after");
        const paused = (await res.text()).includes("endpoint_paused");
        add(
          paused ? FAIL : WARN,
          "model endpoint",
          paused
            ? "endpoint is paused (spending cap reached): callers will get the message-taker"
            : `a worker is starting${wait ? ` (retry in ${wait}s)` : ""}: scale-to-zero cold start, run again`,
        );
      } else if (!res.ok) {
        add(FAIL, "model endpoint", `${cfg.llm.baseUrl}/models answered ${res.status}${res.status === 401 ? " (check LLM_API_KEY)" : ""}`);
      } else {
        const body = await res.json().catch(() => ({}));
        const ids = (body.data ?? []).map((m) => m.id);
        add(
          ids.includes(cfg.llm.model) ? OK : FAIL,
          "model endpoint",
          ids.includes(cfg.llm.model)
            ? `serves ${cfg.llm.model}`
            : `serves ${ids.join(", ") || "nothing"}, not LLM_MODEL=${cfg.llm.model}`,
        );
      }
    } catch (e) {
      add(FAIL, "model endpoint", e.message);
    }
  } else {
    add(WARN, "model endpoint", "LLM_BASE_URL / LLM_API_KEY not set: only the mock model works");
  }

  const b = cfg.budget;
  if (b.dailyUsd * 31 < b.monthlyUsd) add(WARN, "budget", "BUDGET_DAILY_USD x 31 is below BUDGET_MONTHLY_USD: the monthly limit can never bind");
  if (b.dailyUsd > b.monthlyUsd) add(WARN, "budget", "BUDGET_DAILY_USD is above BUDGET_MONTHLY_USD");
  if (!env.VOICE_USD_PER_MIN) add(WARN, "budget rates", "VOICE_USD_PER_MIN is the default 0.10: set it from Twilio's price page so spend estimates are honest");
  if (!env.ENDPOINT_USD_PER_HOUR) add(WARN, "budget rates", "ENDPOINT_USD_PER_HOUR is the default 1.00: set it from the endpoint's price in the console");
  if (b.callerDailyCalls > 20) add(WARN, "budget", "CALLER_DAILY_CALLS is high for a public number");
  if (cfg.twilio.allowUnsigned) add(FAIL, "signatures", "ALLOW_UNSIGNED_WEBHOOKS=1 turns off the Twilio signature check: remove it");
  if (cfg.twilio.smsFrom) add(WARN, "SMS", "TWILIO_SMS_FROM is set: US long-code SMS needs A2P 10DLC registration, or confirmations will be blocked");
  if (cfg.humanPhone) add(WARN, "transfers", `${cfg.humanPhone} will ring on a transfer: it must be answered during judging`);

  return { checks, failed: checks.some((c) => c.level === FAIL) };
}

export function formatReport({ checks, failed }) {
  const mark = { ok: "PASS", warn: "WARN", fail: "FAIL" };
  const lines = checks.map((c) => `${mark[c.level]}  ${c.name}: ${c.detail}`);
  lines.push(failed ? "\nNot ready: fix the FAIL lines." : "\nReady (check any WARN lines).");
  return lines.join("\n");
}
