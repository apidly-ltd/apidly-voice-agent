// Plays the Twilio side of a ConversationRelay call over a real WebSocket: sends `setup`, then caller
// turns as `prompt` messages, and collects the agent's `text` tokens until each turn ends (last: true)
// or the agent sends `end`. Used by the tests and by `npm run simulate`.

/**
 * @param {string} wsUrl
 * @param {Array<string | {say?: string, dtmf?: string, interruptAfterChars?: number}>} turns
 */
export async function runCall(wsUrl, turns, { from = "+447700900123", callSid = `CA${Date.now()}`, onEvent = () => {}, turnTimeoutMs = 20000, endWaitMs = 3000 } = {}) {
  const ws = new WebSocket(wsUrl);
  const events = [];
  let current = "";
  let waiter = null;
  let ended = null;

  const settle = (value) => {
    if (waiter) {
      const w = waiter;
      waiter = null;
      w(value);
    }
  };

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    events.push(msg);
    onEvent(msg);
    if (msg.type === "text") {
      current += msg.token;
      if (waiter?.interruptAt && current.length >= waiter.interruptAt) settle({ text: current, interrupted: true });
      else if (msg.last) settle({ text: current });
    } else if (msg.type === "end") {
      ended = msg;
      settle({ text: current, end: msg });
    }
  });

  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error(`could not connect to ${wsUrl}`)), { once: true });
  });

  const send = (obj) => ws.send(JSON.stringify(obj));
  send({ type: "setup", sessionId: "VX1", callSid, from, to: "+15550000000", direction: "inbound", customParameters: {} });

  const wait = (interruptAt) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("agent did not finish its turn in time")), turnTimeoutMs);
      waiter = (v) => {
        clearTimeout(t);
        resolve(v);
      };
      waiter.interruptAt = interruptAt;
    });

  const transcript = [];
  for (const raw of turns) {
    if (ended) break;
    const turn = typeof raw === "string" ? { say: raw } : raw;
    current = "";
    const p = wait(turn.interruptAfterChars);
    if (turn.dtmf) {
      transcript.push({ who: "caller", text: `[keypad ${turn.dtmf}]` });
      send({ type: "dtmf", digit: turn.dtmf });
    } else {
      transcript.push({ who: "caller", text: turn.say });
      send({ type: "prompt", voicePrompt: turn.say, lang: "en-US", last: true });
    }
    const res = await p;
    if (res.interrupted) {
      // What the caller heard before talking over the agent.
      send({ type: "interrupt", utteranceUntilInterrupt: res.text, durationUntilInterruptMs: 900 });
      transcript.push({ who: "agent", text: `${res.text.trim()} [caller interrupts]` });
      continue;
    }
    transcript.push({ who: "agent", text: res.text.trim() });
    if (res.end) break;
  }
  if (!ended && endWaitMs > 0) {
    // The agent sends `end` after its goodbye has had time to be spoken.
    await new Promise((resolve) => {
      const t = setTimeout(resolve, endWaitMs);
      waiter = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }
  ws.close();
  await new Promise((r) => setTimeout(r, 30));
  return { transcript, events, end: ended ? JSON.parse(ended.handoffData) : null };
}
