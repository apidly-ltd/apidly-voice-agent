// Streaming client for any OpenAI-compatible chat API. Built for an Apidly serverless endpoint running
// vLLM (base URL https://apidly.com/api/v1/endpoints/EPN_ID/openai/v1), which can scale to zero:
// a cold endpoint holds the request or answers 503 + Retry-After while a worker starts, and an endpoint
// paused by its monthly spending cap answers 503 `endpoint_paused`. Both are handled here.

export class LlmError extends Error {
  constructor(code, message, { status, retryAfterMs } = {}) {
    super(message);
    this.code = code; // paused | cold | auth | rate | timeout | network | bad_response | aborted | not_configured
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const SESSION_ID = /[^A-Za-z0-9._:-]/g;

export class LlmClient {
  constructor(cfg, { fetchImpl = fetch, now = Date.now, sleep = defaultSleep } = {}) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
    this.now = now;
    this.sleep = sleep;
    this.lastOkAt = 0;
    this.warming = null;
  }

  get configured() {
    return Boolean(this.cfg.baseUrl);
  }

  /** True when a request succeeded recently, so a worker is probably ready. */
  get probablyWarm() {
    return this.now() - this.lastOkAt < 120_000;
  }

  #headers(sessionId) {
    const h = { "content-type": "application/json", accept: "text/event-stream" };
    if (this.cfg.apiKey) h.authorization = `Bearer ${this.cfg.apiKey}`;
    // Sticky session on Apidly endpoints: every turn of one call reaches the same worker, so vLLM's
    // prefix cache keeps the system prompt and history warm.
    if (sessionId) h["x-session-id"] = String(sessionId).replace(SESSION_ID, "").slice(0, 128);
    return h;
  }

  /**
   * Starts a worker before the caller says anything: called from the incoming-call webhook, so the
   * worker boots while Twilio plays the greeting. Never throws.
   */
  warm() {
    if (!this.configured || this.probablyWarm) return Promise.resolve(true);
    if (this.warming) return this.warming;
    const deadline = this.now() + this.cfg.coldStartMaxMs;
    const attempt = async () => {
      while (this.now() < deadline) {
        const left = Math.max(1, deadline - this.now());
        const res = await this.fetch(`${this.cfg.baseUrl}/models`, { headers: this.#headers(), signal: AbortSignal.timeout(left) });
        await res.body?.cancel?.();
        if (res.ok) {
          this.lastOkAt = this.now();
          return true;
        }
        // 503 while a worker starts: wait as asked, then ask again. Anything else: stop.
        if (res.status !== 503) return false;
        const ra = Number(res.headers.get("retry-after"));
        await this.sleep(Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 3000, left));
      }
      return false;
    };
    this.warming = attempt()
      .catch(() => false)
      .finally(() => {
        this.warming = null;
      });
    return this.warming;
  }

  /**
   * One streamed chat completion. `onDelta(text)` gets content as it arrives; `onWait(info)` is told
   * when the endpoint is starting a worker so the caller can hear something.
   * @returns {Promise<{text: string, toolCalls: {id: string, name: string, arguments: object}[], usage: object|null, ms: number}>}
   */
  async chat({ messages, tools, sessionId, signal, onDelta = () => {}, onWait = () => {} }) {
    if (!this.configured) throw new LlmError("not_configured", "LLM_BASE_URL is not set");
    const body = {
      model: this.cfg.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: this.cfg.maxTokens,
      temperature: this.cfg.temperature,
    };
    if (this.cfg.disableThinking) body.chat_template_kwargs = { enable_thinking: false };
    if (tools?.length) {
      body.tools = tools;
      body.tool_choice = "auto";
    }
    const started = this.now();
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new LlmError("aborted", "aborted");
      let res;
      try {
        res = await this.fetch(`${this.cfg.baseUrl}/chat/completions`, {
          method: "POST",
          headers: this.#headers(sessionId),
          body: JSON.stringify(body),
          signal: anySignal(signal, AbortSignal.timeout(this.cfg.requestTimeoutMs)),
        });
      } catch (err) {
        if (signal?.aborted) throw new LlmError("aborted", "aborted");
        if (err?.name === "TimeoutError") throw new LlmError("timeout", "the model did not answer in time");
        throw new LlmError("network", `could not reach the model: ${err?.message ?? err}`);
      }
      if (res.ok) {
        const out = await readStream(res, onDelta, signal);
        this.lastOkAt = this.now();
        return { ...out, ms: this.now() - started };
      }
      const err = await classify(res);
      const elapsed = this.now() - started;
      if (err.code === "cold" && elapsed + err.retryAfterMs < this.cfg.coldStartMaxMs) {
        onWait({ attempt, retryAfterMs: err.retryAfterMs });
        await this.sleep(err.retryAfterMs, signal);
        continue;
      }
      throw err;
    }
  }
}

async function classify(res) {
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    // not JSON
  }
  const code = payload?.error?.code ?? payload?.code ?? "";
  const message = payload?.error?.message ?? payload?.message ?? `HTTP ${res.status}`;
  const ra = Number(res.headers.get("retry-after"));
  const retryAfterMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : 3000;
  if (res.status === 503 && /endpoint_(paused|stopped)/.test(code)) {
    return new LlmError("paused", message, { status: res.status });
  }
  if (res.status === 503 || res.status === 502 || res.status === 504) {
    return new LlmError("cold", message, { status: res.status, retryAfterMs });
  }
  if (res.status === 401 || res.status === 403) return new LlmError("auth", message, { status: res.status });
  if (res.status === 429) return new LlmError("rate", message, { status: res.status, retryAfterMs });
  if (res.status === 402) return new LlmError("paused", message, { status: res.status });
  return new LlmError("bad_response", message, { status: res.status });
}

/** Reads an OpenAI-style SSE stream: content deltas, tool-call deltas (by index) and the usage chunk. */
export async function readStream(res, onDelta, signal) {
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  let pending = "";
  let text = "";
  let usage = null;
  const calls = [];
  const handle = (line) => {
    if (!line.startsWith("data:")) return false;
    const data = line.slice(5).trim();
    if (data === "[DONE]") return true;
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return false;
    }
    if (chunk.usage) usage = chunk.usage;
    const delta = chunk.choices?.[0]?.delta ?? {};
    if (typeof delta.content === "string" && delta.content) {
      text += delta.content;
      onDelta(delta.content);
    }
    for (const tc of delta.tool_calls ?? []) {
      const i = tc.index ?? calls.length;
      calls[i] ??= { id: "", name: "", args: "" };
      if (tc.id) calls[i].id = tc.id;
      if (tc.function?.name) calls[i].name += tc.function.name;
      if (tc.function?.arguments) calls[i].args += tc.function.arguments;
    }
    return false;
  };
  try {
    for (;;) {
      if (signal?.aborted) throw new LlmError("aborted", "aborted");
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let nl;
      let finished = false;
      while ((nl = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, nl).replace(/\r$/, "");
        pending = pending.slice(nl + 1);
        if (handle(line)) finished = true;
      }
      if (finished) break;
    }
    if (pending) handle(pending.trim());
  } catch (err) {
    if (signal?.aborted || err?.name === "AbortError") throw new LlmError("aborted", "aborted");
    if (err instanceof LlmError) throw err;
    throw new LlmError("network", `stream broke: ${err?.message ?? err}`);
  } finally {
    reader.cancel().catch(() => {});
  }
  const toolCalls = calls
    .filter((c) => c?.name)
    .map((c, i) => ({ id: c.id || `call_${i}`, name: c.name, arguments: parseArgs(c.args) }));
  return { text, toolCalls, usage };
}

function parseArgs(s) {
  if (!s) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function anySignal(...signals) {
  const list = signals.filter(Boolean);
  return list.length === 1 ? list[0] : AbortSignal.any(list);
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new LlmError("aborted", "aborted"));
      },
      { once: true }
    );
  });
}
