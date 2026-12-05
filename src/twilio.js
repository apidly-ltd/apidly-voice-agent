// Twilio pieces: webhook signature check, TwiML for the call, and an optional SMS confirmation.

import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Twilio's request signature: HMAC-SHA1 (key = auth token) over the full URL followed by every POST
 * parameter as name + value, sorted by name; base64. https://www.twilio.com/docs/usage/security
 */
export function computeSignature(authToken, url, params = {}) {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + (params[k] ?? ""), url);
  return createHmac("sha1", authToken).update(Buffer.from(data, "utf8")).digest("base64");
}

/**
 * Checks `X-Twilio-Signature`. For the WebSocket handshake Twilio signs the wss:// URL; some proxies
 * rewrite the scheme, so both wss:// and https:// forms of the same URL are accepted.
 */
export function validSignature(authToken, signature, url, params = {}) {
  if (!authToken || !signature) return false;
  const candidates = new Set([url]);
  if (url.startsWith("wss://")) candidates.add(`https://${url.slice(6)}`);
  if (url.startsWith("https://")) candidates.add(`wss://${url.slice(8)}`);
  const given = Buffer.from(signature);
  for (const u of candidates) {
    const expected = Buffer.from(computeSignature(authToken, u, params));
    if (expected.length === given.length && timingSafeEqual(expected, given)) return true;
  }
  return false;
}

export const xml = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

/** TwiML that hands the call to ConversationRelay. Attributes per twilio.com/docs/voice/twiml/connect/conversationrelay. */
export function relayTwiml({ wsUrl, actionUrl, greeting, relay, parameters = {} }) {
  const attrs = {
    url: wsUrl,
    welcomeGreeting: greeting,
    welcomeGreetingInterruptible: "speech",
    language: relay.language,
    ttsProvider: relay.ttsProvider || undefined,
    voice: relay.voice || undefined,
    transcriptionProvider: relay.transcriptionProvider || undefined,
    interruptible: "any",
    interruptSensitivity: relay.interruptSensitivity,
    dtmfDetection: "true",
    reportInputDuringAgentSpeech: "dtmf",
    hints: relay.hints || undefined,
  };
  const attrText = Object.entries(attrs)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}="${xml(v)}"`)
    .join(" ");
  const params = Object.entries(parameters)
    .map(([k, v]) => `<Parameter name="${xml(k)}" value="${xml(v)}"/>`)
    .join("");
  return (
    `<?xml version="1.0" encoding="UTF-8"?><Response>` +
    `<Connect action="${xml(actionUrl)}"><ConversationRelay ${attrText}>${params}</ConversationRelay></Connect>` +
    `</Response>`
  );
}

export function sayTwiml(text, { language = "en-US", hangup = true } = {}) {
  return (
    `<?xml version="1.0" encoding="UTF-8"?><Response><Say language="${xml(language)}">${xml(text)}</Say>` +
    (hangup ? "<Hangup/>" : "") +
    `</Response>`
  );
}

export function dialTwiml(number, { say, callerId } = {}) {
  const cid = callerId ? ` callerId="${xml(callerId)}"` : "";
  return (
    `<?xml version="1.0" encoding="UTF-8"?><Response>` +
    (say ? `<Say>${xml(say)}</Say>` : "") +
    `<Dial${cid}>${xml(number)}</Dial></Response>`
  );
}

/** Sends one SMS through the Twilio REST API. Returns false (and sends nothing) when not configured. */
export async function sendSms({ accountSid, authToken, from }, to, body, fetchImpl = fetch) {
  if (!accountSid || !authToken || !from || !to) return false;
  const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: to, From: from, Body: body.slice(0, 600) }),
    signal: AbortSignal.timeout(8000),
  });
  return res.ok;
}
