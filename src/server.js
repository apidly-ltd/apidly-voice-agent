// HTTP + WebSocket server.
//   POST /twiml        Twilio "A call comes in" webhook: budget check, warm the model, return ConversationRelay TwiML
//   WS   /relay        ConversationRelay session (one CallSession per call)
//   POST /action       <Connect action>: after the session ends, transfer to a person or hang up
//   GET  /healthz      liveness
//   GET  /dashboard    live spend and transcript page (data from /api/status, bearer DASHBOARD_TOKEN)

import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BudgetGuard } from "./budget.js";
import { BookingStore, BusinessTools, loadBusiness } from "./business.js";
import { LlmClient } from "./llm.js";
import { CallSession } from "./session.js";
import { dialTwiml, relayTwiml, sayTwiml, sendSms, validSignature } from "./twilio.js";
import { acceptUpgrade } from "./ws.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 64 * 1024;
const STATIC = {
  "/dashboard": ["dashboard.html", "text/html; charset=utf-8"],
  "/dashboard.js": ["dashboard.js", "text/javascript; charset=utf-8"],
  "/dashboard.css": ["dashboard.css", "text/css; charset=utf-8"],
};

const REFUSALS = {
  daily_budget: "Sorry, our phone assistant is closed for today. Please call back tomorrow. Goodbye.",
  monthly_budget: "Sorry, our phone assistant is closed for now. Please call back during opening hours. Goodbye.",
  caller_limit: "Sorry, this number has reached today's limit of calls to our assistant. Please call back tomorrow. Goodbye.",
};

export function createApp(cfg, deps = {}) {
  const log = deps.log ?? defaultLog;
  const now = deps.now ?? Date.now;
  const businessPath =
    isAbsolute(cfg.businessFile) || existsSync(cfg.businessFile) ? cfg.businessFile : join(HERE, "..", cfg.businessFile);
  const business = deps.business ?? loadBusiness(businessPath);
  if (cfg.timezone) business.timezone = cfg.timezone;
  const budget = deps.budget ?? new BudgetGuard(cfg.budget, { now });
  const llm = deps.llm ?? new LlmClient(cfg.llm, { now });
  const store = deps.store ?? new BookingStore(cfg.bookingsFile);
  const sms = deps.sms ?? ((to, body) => sendSms({ ...cfg.twilio, from: cfg.twilio.smsFrom }, to, body));
  const tools = new BusinessTools(business, store, { now, sms });
  const transcripts = new Map(); // callSid -> lines; the last few calls stay in memory only, never on disk
  const sessions = new Set();

  const publicBase = (req) => {
    if (cfg.publicUrl) return cfg.publicUrl;
    const proto = req.headers["x-forwarded-proto"] ?? "http";
    return `${proto}://${req.headers.host}`;
  };

  const signed = (req, url, params) => {
    if (!cfg.twilio.authToken) return cfg.twilio.allowUnsigned || !cfg.production;
    return validSignature(cfg.twilio.authToken, req.headers["x-twilio-signature"], url, params);
  };

  const onTranscript = (line) => {
    if (!line.callSid) return;
    if (!transcripts.has(line.callSid)) {
      transcripts.set(line.callSid, []);
      while (transcripts.size > 5) transcripts.delete(transcripts.keys().next().value);
    }
    const list = transcripts.get(line.callSid);
    list.push({ who: line.who, text: line.text, at: line.at });
    if (list.length > 200) list.shift();
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://local");
      if (req.method === "GET" && url.pathname === "/healthz") return send(res, 200, "application/json", '{"ok":true}');

      if (req.method === "POST" && (url.pathname === "/twiml" || url.pathname === "/voice")) {
        const params = await readForm(req);
        const base = publicBase(req);
        if (!signed(req, base + req.url, params)) return send(res, 403, "text/plain", "invalid signature");
        const admit = budget.admitCall(params.From);
        if (!admit.ok) {
          log("info", `call refused: ${admit.reason}`);
          return send(res, 200, "text/xml", sayTwiml(REFUSALS[admit.reason], { language: cfg.relay.language }));
        }
        llm.warm(); // start a worker while the greeting plays
        const wsUrl = `${base.replace(/^http/, "ws")}/relay`;
        return send(
          res,
          200,
          "text/xml",
          relayTwiml({ wsUrl, actionUrl: `${base}/action`, greeting: business.greeting, relay: cfg.relay })
        );
      }

      if (req.method === "POST" && url.pathname === "/action") {
        const params = await readForm(req);
        if (!signed(req, publicBase(req) + req.url, params)) return send(res, 403, "text/plain", "invalid signature");
        let handoff = {};
        try {
          handoff = JSON.parse(params.HandoffData || "{}");
        } catch {
          handoff = {};
        }
        if (handoff.reason === "transfer" && cfg.humanPhone) {
          return send(res, 200, "text/xml", dialTwiml(cfg.humanPhone));
        }
        if (params.ErrorCode || params.SessionStatus === "failed") {
          // The relay session itself failed (for example our server was unreachable): do not drop the caller.
          log("warn", `relay session failed: ${params.ErrorCode ?? ""} ${params.ErrorMessage ?? ""}`);
          return send(
            res,
            200,
            "text/xml",
            cfg.humanPhone
              ? dialTwiml(cfg.humanPhone, { say: "Sorry, our assistant is having trouble. Connecting you to the team." })
              : sayTwiml("Sorry, our assistant is having trouble right now. Please call back in a few minutes. Goodbye.", { language: cfg.relay.language })
          );
        }
        return send(res, 200, "text/xml", '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      }

      if (req.method === "GET" && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        return send(res, 200, type, readFileSync(join(HERE, "..", "public", file)), {
          "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          "cache-control": "no-cache",
        });
      }

      if (req.method === "GET" && url.pathname === "/api/status") {
        const auth = req.headers.authorization ?? "";
        if (cfg.dashboardToken ? auth !== `Bearer ${cfg.dashboardToken}` : cfg.production) {
          return send(res, 401, "application/json", '{"error":"unauthorized"}');
        }
        const body = {
          business: business.name,
          model: cfg.llm.model,
          modelWarm: llm.probablyWarm,
          budget: budget.snapshot(),
          bookings: store.data.bookings.slice(-10).reverse(),
          messages: store.data.messages.slice(-10).reverse(),
          transcripts: [...transcripts.entries()].reverse().map(([callSid, lines]) => ({ callSid, lines })),
        };
        return send(res, 200, "application/json", JSON.stringify(body), { "cache-control": "no-store" });
      }

      send(res, 404, "text/plain", "not found");
    } catch (err) {
      log("error", err?.stack ?? String(err));
      if (!res.headersSent) send(res, err?.status ?? 500, "text/plain", err?.status ? err.message : "error");
    }
  });

  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url, "http://local");
    if (url.pathname !== "/relay") {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    const wsUrl = `${publicBase(req).replace(/^http/, "ws")}${req.url}`;
    if (!signed(req, wsUrl, {})) {
      log("warn", "WebSocket refused: bad or missing X-Twilio-Signature");
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const ws = acceptUpgrade(req, socket);
    if (!ws) return;
    const session = new CallSession({ ws, cfg, llm, budget, tools, business, log, now, onTranscript, endDelay: deps.endDelay });
    sessions.add(session);
    ws.on("message", (data, isText) => isText && session.handleRaw(data));
    ws.on("close", () => {
      sessions.delete(session);
      const entry = session.close();
      if (entry) log("info", `call ended: ${entry.seconds}s, ${entry.modelTurns} model turns, $${entry.usd} est., ${entry.outcome}`);
    });
    ws.on("error", (err) => log("warn", `ws error: ${err.message}`));
  });

  return { server, budget, llm, store, tools, sessions, business };
}

function send(res, status, type, body, headers = {}) {
  res.writeHead(status, { "content-type": type, "x-content-type-options": "nosniff", ...headers });
  res.end(body);
}

function readForm(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")))));
    req.on("error", reject);
  });
}

function defaultLog(level, msg) {
  if (level === "debug" && !process.env.DEBUG) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${msg}`;
  (level === "error" || level === "warn" ? console.error : console.log)(line);
}
