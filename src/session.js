// One phone call over ConversationRelay. Twilio does speech-to-text, text-to-speech and turn-taking;
// this class decides what to say. Message types: twilio.com/docs/voice/conversationrelay/websocket-messages
//
// Flow per caller turn: budget check -> stream the model's answer into `text` tokens as they arrive
// -> run any tool calls -> let the model answer the tool result. If the model cannot be used (the
// endpoint is paused by its spending cap, a key is wrong, it does not answer in time, or the call's
// budget is used up), the call is not dropped: a scripted message-taker takes over without the model.

import { TOOL_DEFS } from "./business.js";
import { LlmError } from "./llm.js";
import { systemPrompt } from "./prompt.js";
import { SpeechFilter, parseTagToolCall, speakingMs } from "./speech.js";

const MAX_TOOL_ROUNDS = 3;

const LINES = {
  filler: "One moment.",
  warming: "Sorry for the wait, I'm just getting set up.",
  fallback: "Sorry, I can't check the diary right now, but I can take a message for the team. What's your name?",
  timeUp: "I'm sorry, I have to end the call now. If you need anything else, please call back. Goodbye.",
  loop: "Sorry, I'm having trouble with that. Let me take a message instead. What's your name?",
};

export class CallSession {
  constructor({ ws, cfg, llm, budget, tools, business, log = () => {}, now = Date.now, onTranscript = () => {}, endDelay = speakingMs }) {
    this.endDelay = endDelay;
    this.ws = ws;
    this.cfg = cfg;
    this.llm = llm;
    this.budget = budget;
    this.tools = tools;
    this.business = business;
    this.log = log;
    this.now = now;
    this.onTranscript = onTranscript;

    this.callSid = null;
    this.from = "";
    this.history = [];
    this.mode = "agent"; // agent | message | ending
    this.turnId = 0;
    this.controller = null;
    this.spokenThisTurn = "";
    this.warmingSaid = false;
    this.fallback = { step: null, name: "" };
    this.timers = new Set();
    this.streaming = false;
    this.roundStart = 0;
    this.interruptedAt = null;
    this.outcome = "completed";
    this.idle = Promise.resolve();
  }

  /** Parses and dispatches one WebSocket message from Twilio. */
  handleRaw(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.log("warn", "non-JSON message ignored");
      return;
    }
    this.handle(msg);
  }

  handle(msg) {
    switch (msg.type) {
      case "setup":
        return this.#onSetup(msg);
      case "prompt":
        if (msg.last === false) return; // partial prompts are off by default; act on final text only
        return this.#startTurn(String(msg.voicePrompt ?? "").trim());
      case "interrupt":
        return this.#onInterrupt(msg);
      case "dtmf":
        return this.#onDtmf(String(msg.digit ?? ""));
      case "error":
        this.log("warn", `ConversationRelay error: ${msg.description}`);
        return;
      case "info":
        return;
      default:
        this.log("debug", `unhandled message type ${msg.type}`);
    }
  }

  #onSetup(msg) {
    this.callSid = msg.callSid || msg.sessionId || `local-${this.now()}`;
    this.from = msg.from || "";
    this.budget.startCall(this.callSid, this.from);
    this.#transcript("system", "call connected");
    // Hard stop a little after the per-call limit, whatever state the call is in.
    this.#later(() => this.#end({ reason: "call_time" }, LINES.timeUp), (this.cfg.budget.callMaxSeconds + 15) * 1000);
    this.llm.warm();
  }

  #startTurn(text) {
    if (!text || this.mode === "ending") return;
    this.#transcript("caller", text);
    this.#abortTurn();
    const turn = ++this.turnId;
    this.spokenThisTurn = "";
    const run = this.mode === "message" ? this.#fallbackStep(text) : this.#agentTurn(turn, text);
    this.idle = run.catch((err) => this.log("error", `turn failed: ${err?.stack ?? err}`));
    return this.idle;
  }

  /**
   * Stops the running turn. If the model was mid-answer, the part the caller actually heard goes into
   * the history now (synchronously), before the next caller turn is added, so the model sees
   * "assistant said X..., then caller said Y" in the right order.
   */
  #abortTurn() {
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
      if (this.streaming) {
        this.streaming = false;
        const prior = this.spokenThisTurn.slice(0, this.roundStart);
        let heard = this.interruptedAt ?? this.spokenThisTurn;
        if (prior && heard.startsWith(prior)) heard = heard.slice(prior.length);
        heard = heard.trim();
        if (heard) {
          this.history.push({ role: "assistant", content: `${heard}...` });
          this.#transcript("agent", `${heard} [interrupted]`);
        }
      }
    }
    this.interruptedAt = null;
  }

  #live(turn) {
    return turn === this.turnId && this.mode !== "ending" && this.ws.open;
  }

  #say(token, turn, { last = false } = {}) {
    if (turn !== undefined && !this.#live(turn)) return;
    if (token) this.spokenThisTurn += token;
    this.ws.sendJson({ type: "text", token, last, interruptible: true });
  }

  /** Keeps a space between sentences from two model rounds ("Let me check." + the answer). */
  #spaced(text) {
    return this.spokenThisTurn && !/\s$/.test(this.spokenThisTurn) && !/^\s/.test(text) && /[.!?,]$/.test(this.spokenThisTurn)
      ? ` ${text}`
      : text;
  }

  #sayLine(line, turn) {
    this.#say(line, turn, { last: true });
    this.#transcript("agent", line);
  }

  async #agentTurn(turn, text) {
    const allowed = this.budget.allowModelTurn(this.callSid);
    if (!allowed.ok) return this.#onBudgetStop(allowed.reason, turn);

    this.history.push({ role: "user", content: text });
    const controller = new AbortController();
    this.controller = controller;
    const native = this.cfg.llm.toolMode === "native";
    const tools = TOOL_DEFS.filter((t) => this.cfg.humanPhone || t.function.name !== "transfer_to_human");

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const filter = new SpeechFilter();
      const tagCalls = [];
      const spokenBefore = this.spokenThisTurn.length;
      this.roundStart = spokenBefore;
      this.streaming = true;
      let fillerSaid = false;
      const filler = setTimeout(() => {
        if (!fillerSaid && this.spokenThisTurn.length === spokenBefore && this.#live(turn)) {
          fillerSaid = true;
          this.#say(`${LINES.filler} `, turn);
        }
      }, this.cfg.llm.firstTokenFillerMs);

      let res;
      try {
        res = await this.llm.chat({
          messages: [{ role: "system", content: this.#system() }, ...this.history],
          tools: native ? tools : undefined,
          sessionId: this.callSid,
          signal: controller.signal,
          onDelta: (d) => {
            const out = filter.push(d);
            if (out.speak) this.#say(this.#spaced(out.speak), turn);
            tagCalls.push(...out.tools);
          },
          onWait: () => {
            if (!this.warmingSaid && this.#live(turn)) {
              this.warmingSaid = true;
              this.#say(`${LINES.warming} `, turn);
            }
          },
        });
      } catch (err) {
        clearTimeout(filler);
        if (err instanceof LlmError && err.code === "aborted") return; // #abortTurn already recorded what was heard
        this.log("warn", `model unavailable (${err?.code ?? "error"}): ${err?.message ?? err}`);
        this.outcome = `fallback_${err?.code ?? "error"}`;
        return this.#enterFallback(turn);
      } finally {
        clearTimeout(filler);
        if (this.controller === controller) this.streaming = false;
      }
      const tail = filter.flush();
      if (tail.speak) this.#say(this.#spaced(tail.speak), turn);
      tagCalls.push(...tail.tools);
      this.budget.recordModel(this.callSid, res.ms);
      if (!this.#live(turn)) return;

      const calls = native
        ? res.toolCalls
        : tagCalls.map(parseTagToolCall).filter(Boolean).map((c, i) => ({ id: `tag_${round}_${i}`, ...c }));
      const spokenNow = this.spokenThisTurn.slice(spokenBefore).trim();
      if (spokenNow) this.#transcript("agent", spokenNow);

      if (native) {
        const msg = { role: "assistant", content: spokenNow || null };
        if (calls.length) {
          msg.tool_calls = calls.map((c) => ({
            id: c.id,
            type: "function",
            function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
          }));
        }
        this.history.push(msg);
      } else {
        this.history.push({ role: "assistant", content: res.text || spokenNow });
      }

      if (!calls.length) {
        // An empty answer would leave the caller in silence.
        if (!this.spokenThisTurn.trim()) this.#sayLine("Sorry, could you say that again?", turn);
        else this.#say("", turn, { last: true });
        return;
      }

      for (const call of calls) {
        const result = await this.#runTool(call, turn);
        if (result === STOP) return;
        this.#transcript("tool", `${call.name} ${JSON.stringify(call.arguments)} -> ${JSON.stringify(result)}`);
        if (native) {
          this.history.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        } else {
          this.history.push({ role: "user", content: `[tool result ${call.name}] ${JSON.stringify(result)}` });
        }
      }
      if (!this.#live(turn)) return;
      const again = this.budget.allowModelTurn(this.callSid);
      if (!again.ok) return this.#onBudgetStop(again.reason, turn);
    }
    this.outcome = "fallback_tool_loop";
    this.mode = "message";
    this.fallback = { step: "name", name: "" };
    this.#sayLine(LINES.loop, turn);
  }

  async #runTool(call, turn) {
    const args = call.arguments ?? {};
    switch (call.name) {
      case "check_availability":
        return this.tools.checkAvailability(args);
      case "book_appointment":
        return this.tools.book(args, this.from);
      case "take_message":
        return this.tools.takeMessage(args, this.from);
      case "transfer_to_human":
        if (!this.cfg.humanPhone) return { ok: false, error: "No one is available. Offer to take a message." };
        this.outcome = "transferred";
        this.#endAfterSpeech({ reason: "transfer", detail: String(args.reason ?? "").slice(0, 200) }, "Connecting you now.", turn);
        return STOP;
      case "end_call":
        this.#endAfterSpeech({ reason: "completed" }, this.spokenThisTurn ? "" : "Goodbye.", turn);
        return STOP;
      default:
        return { ok: false, error: `Unknown tool ${call.name}` };
    }
  }

  #system() {
    return systemPrompt({
      business: this.business,
      toolMode: this.cfg.llm.toolMode,
      now: this.now(),
      caller: this.from,
      canTransfer: Boolean(this.cfg.humanPhone),
      secondsLeft: this.budget.secondsLeft(this.callSid),
    });
  }

  #onBudgetStop(reason, turn) {
    this.log("info", `budget stop: ${reason}`);
    this.outcome = `budget_${reason}`;
    if (reason === "call_time" || reason === "call_turns") return this.#end({ reason }, LINES.timeUp, turn);
    // Daily or monthly budget reached mid-call: no more model turns, but the caller can still leave a message.
    return this.#enterFallback(turn);
  }

  // ---- scripted message-taker (no model) ----

  #enterFallback(turn) {
    this.mode = "message";
    this.fallback = { step: "name", name: "" };
    this.#sayLine(LINES.fallback, turn);
  }

  async #fallbackStep(text) {
    const turn = this.turnId;
    if (this.fallback.step === "name") {
      this.fallback.name = text.replace(/^(it'?s|this is|my name is|i'?m)\s+/i, "").replace(/[.!?]+$/, "").slice(0, 60);
      this.fallback.step = "message";
      this.#sayLine(`Thanks, ${this.fallback.name}. What would you like me to pass on?`, turn);
      return;
    }
    if (this.fallback.step === "message") {
      this.tools.takeMessage({ name: this.fallback.name, message: text }, this.from);
      const ending = this.from && this.from.length > 4 ? ` on the number ending ${this.from.slice(-4).split("").join(" ")}` : "";
      if (!this.outcome.startsWith("fallback") && !this.outcome.startsWith("budget")) this.outcome = "message";
      this.#endAfterSpeech({ reason: "message_taken" }, `Got it. The team will call you back${ending}. Goodbye.`, turn, true);
    }
  }

  // ---- interruptions and keypad ----

  #onInterrupt(msg) {
    const heard = typeof msg.utteranceUntilInterrupt === "string" ? msg.utteranceUntilInterrupt.trim() : null;
    this.interruptedAt = heard;
    const wasStreaming = this.streaming;
    this.#abortTurn();
    // The answer had finished streaming but was still being spoken: keep only what the caller heard.
    if (!wasStreaming) this.#trimLastAssistant(heard);
  }

  #trimLastAssistant(heard) {
    if (heard === null) return;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const m = this.history[i];
      if (m.role !== "assistant" || m.tool_calls) continue;
      m.content = heard ? `${heard}...` : "(interrupted before speaking)";
      return;
    }
  }

  #onDtmf(digit) {
    if (!digit) return;
    if (digit === "0" && this.cfg.humanPhone && this.mode !== "ending") {
      this.#abortTurn();
      this.outcome = "transferred";
      this.#transcript("caller", "[pressed 0]");
      return this.#endAfterSpeech({ reason: "transfer", detail: "caller pressed 0" }, "Connecting you to the team now.", ++this.turnId);
    }
    return this.#startTurn(`(The caller pressed ${digit} on the keypad.)`);
  }

  // ---- ending ----

  #endAfterSpeech(handoff, line, turn, force = false) {
    if (line) this.#say(line, force ? undefined : turn, { last: true });
    else this.#say("", force ? undefined : turn, { last: true });
    if (line) this.#transcript("agent", line);
    const ms = this.endDelay(this.spokenThisTurn);
    this.mode = "ending";
    this.#abortTurn();
    this.#later(() => this.#sendEnd(handoff), ms);
  }

  #end(handoff, line, turn) {
    if (this.mode === "ending") return;
    this.#endAfterSpeech(handoff, line, turn, true);
  }

  #sendEnd(handoff) {
    if (!this.ws.open) return;
    this.ws.sendJson({ type: "end", handoffData: JSON.stringify({ ...handoff, callSid: this.callSid }) });
  }

  #later(fn, ms) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    this.timers.add(t);
  }

  #transcript(who, text) {
    this.onTranscript({ callSid: this.callSid, who, text, at: new Date(this.now()).toISOString() });
  }

  /** WebSocket closed: stop work and book the call's cost. */
  close() {
    this.#abortTurn();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.mode = "ending";
    if (!this.callSid) return null;
    return this.budget.endCall(this.callSid, this.outcome);
  }
}

const STOP = Symbol("stop");
