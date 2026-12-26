# Security

## Reporting a vulnerability

Email **hello@apidly.com** with "SECURITY: apidly-voice-agent" in the subject, with steps to reproduce.
Please do not open a public issue for a vulnerability. We aim to reply within 3 working days.

## Design

- **Only Twilio can start a session.** `X-Twilio-Signature` is checked on `POST /twiml`, `POST /action` and the
  WebSocket handshake on `/relay` (HMAC-SHA1 with your auth token, constant-time compare). In production the
  server will not start without `TWILIO_AUTH_TOKEN`; `ALLOW_UNSIGNED_WEBHOOKS=1` exists for local tunnels only.
- **Money is checked in code, not in the prompt.** The spend guard runs before a call is connected and before
  every model turn. The model gets no tool that can change a limit. The Apidly endpoint's monthly spending cap
  is a second, server-side limit.
- **Least-privilege model key.** Use an Apidly API key limited to one endpoint (`apidly api-keys create
  voice-agent --endpoint ID`): it can only call that endpoint and cannot read or change anything else.
- **Caller data.** The spend ledger stores a hash of the caller's number for the per-caller limit and only the
  last four digits for display. Transcripts are kept in memory for the last 5 calls (for the dashboard) and are
  never written to disk. Bookings and messages are stored in `data/` because that is their purpose; protect
  that directory as you would any customer list.
- **Caller speech is untrusted.** It reaches the model as user text and the dashboard renders it with
  `textContent` only. Tool arguments are validated (services, slots and names are checked against
  `business.json` and the diary) before anything is saved.
- **Dashboard** data needs `Authorization: Bearer DASHBOARD_TOKEN`; pages are served with a strict
  Content-Security-Policy (`script-src 'self'`, no inline script).
- **Limits on input.** Webhook bodies are capped at 64 KB and WebSocket messages at 1 MB; unmasked or malformed
  frames close the connection.
- **No secrets in logs.** Environment values are never logged.
