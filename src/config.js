// Reads and checks the environment once at start-up. Every value has a safe default for local runs,
// and the server refuses to start in production without the values that protect money and callers.

const num = (env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${name} must be a number between ${min} and ${max} (got "${raw}")`);
  }
  return n;
};

const str = (env, name, fallback = "") => {
  const v = env[name];
  return v === undefined || v === "" ? fallback : String(v).trim();
};

const E164 = /^\+[1-9]\d{6,14}$/;

export function loadConfig(env = process.env) {
  const production = env.NODE_ENV === "production";
  const cfg = {
    production,
    port: num(env, "PORT", 8080, { min: 0, max: 65535 }),
    publicUrl: str(env, "PUBLIC_URL", "").replace(/\/+$/, ""),

    twilio: {
      accountSid: str(env, "TWILIO_ACCOUNT_SID"),
      authToken: str(env, "TWILIO_AUTH_TOKEN"),
      smsFrom: str(env, "TWILIO_SMS_FROM"),
      allowUnsigned: env.ALLOW_UNSIGNED_WEBHOOKS === "1",
    },

    relay: {
      language: str(env, "LANGUAGE", "en-US"),
      ttsProvider: str(env, "TTS_PROVIDER"),
      voice: str(env, "TTS_VOICE"),
      transcriptionProvider: str(env, "STT_PROVIDER"),
      interruptSensitivity: str(env, "INTERRUPT_SENSITIVITY", "medium"),
    },

    llm: {
      baseUrl: str(env, "LLM_BASE_URL", "").replace(/\/+$/, ""),
      apiKey: str(env, "LLM_API_KEY"),
      model: str(env, "LLM_MODEL", "Qwen/Qwen3-8B"),
      toolMode: str(env, "TOOL_MODE", "tags"),
      maxTokens: num(env, "LLM_MAX_TOKENS", 220, { min: 16, max: 4096 }),
      temperature: num(env, "LLM_TEMPERATURE", 0.4, { min: 0, max: 2 }),
      firstTokenFillerMs: num(env, "FILLER_AFTER_MS", 1200, { min: 200, max: 10000 }),
      coldStartMaxMs: num(env, "COLD_START_MAX_MS", 45000, { min: 1000, max: 300000 }),
      requestTimeoutMs: num(env, "LLM_TIMEOUT_MS", 30000, { min: 1000, max: 300000 }),
      disableThinking: env.LLM_DISABLE_THINKING !== "0",
    },

    budget: {
      dailyUsd: num(env, "BUDGET_DAILY_USD", 5),
      monthlyUsd: num(env, "BUDGET_MONTHLY_USD", 50),
      callMaxSeconds: num(env, "CALL_MAX_SECONDS", 300, { min: 30, max: 3600 }),
      callMaxModelTurns: num(env, "CALL_MAX_MODEL_TURNS", 30, { min: 1, max: 500 }),
      callerDailyCalls: num(env, "CALLER_DAILY_CALLS", 5, { min: 1, max: 1000 }),
      voiceUsdPerMinute: num(env, "VOICE_USD_PER_MIN", 0.1),
      endpointUsdPerHour: num(env, "ENDPOINT_USD_PER_HOUR", 1.0),
      ledgerFile: str(env, "LEDGER_FILE", "data/ledger.json"),
    },

    businessFile: str(env, "BUSINESS_FILE", "business.example.json"),
    bookingsFile: str(env, "BOOKINGS_FILE", "data/bookings.json"),
    humanPhone: str(env, "HUMAN_PHONE"),
    dashboardToken: str(env, "DASHBOARD_TOKEN"),
    timezone: str(env, "BUSINESS_TZ", ""),
  };

  const problems = [];
  if (!["tags", "native"].includes(cfg.llm.toolMode)) problems.push('TOOL_MODE must be "tags" or "native"');
  if (cfg.humanPhone && !E164.test(cfg.humanPhone)) problems.push("HUMAN_PHONE must be E.164, e.g. +447700900123");
  if (cfg.twilio.smsFrom && !E164.test(cfg.twilio.smsFrom)) problems.push("TWILIO_SMS_FROM must be E.164");
  if (cfg.llm.baseUrl && !/^https?:\/\//.test(cfg.llm.baseUrl)) problems.push("LLM_BASE_URL must start with https://");
  if (cfg.publicUrl && !/^https?:\/\//.test(cfg.publicUrl)) problems.push("PUBLIC_URL must start with https://");
  if (production) {
    if (!cfg.publicUrl.startsWith("https://")) problems.push("PUBLIC_URL (https) is required in production");
    if (!cfg.twilio.authToken && !cfg.twilio.allowUnsigned) {
      problems.push("TWILIO_AUTH_TOKEN is required in production (it checks that webhooks really come from Twilio)");
    }
    if (!cfg.llm.baseUrl || !cfg.llm.apiKey) problems.push("LLM_BASE_URL and LLM_API_KEY are required in production");
    if (!cfg.dashboardToken) problems.push("DASHBOARD_TOKEN is required in production");
  }
  if (problems.length) throw new Error(`Configuration problems:\n- ${problems.join("\n- ")}`);
  return cfg;
}

/** Config for tests and the simulator: no network, temp files. */
export function testConfig(overrides = {}) {
  const base = loadConfig({});
  return deepMerge(base, overrides);
}

function deepMerge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) && a[k] && typeof a[k] === "object" ? deepMerge(a[k], v) : v;
  }
  return out;
}
