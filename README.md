# Apidly voice agent

[![CI](https://github.com/apidly-ltd/apidly-voice-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/apidly-ltd/apidly-voice-agent/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/apidly-ltd/apidly-voice-agent/badge)](https://securityscorecards.dev/viewer/?uri=github.com/apidly-ltd/apidly-voice-agent)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)
[![Docs](https://img.shields.io/badge/docs-apidly.com-informational)](https://apidly.com/docs)

**Quickstart (no accounts, no dependencies, Node 22+):** `git clone https://github.com/apidly-ltd/apidly-voice-agent && cd apidly-voice-agent && npm test && npm run simulate`

A phone line that answers like a person, books like a receptionist, and knows what each call costs.

It is a real-time voice agent on **Twilio ConversationRelay**. The model is an **open-weight LLM
(for example Qwen3 8B) served by vLLM on your own [Apidly](https://apidly.com) serverless endpoint**, called through
its OpenAI-compatible API. A **spend guard** checks every call and every model turn against your limits, and the
call never just goes silent: if the model cannot be used, a scripted message-taker takes over.

The example business is a bike repair shop (`business.example.json`). Change that one file for a salon,
a clinic front desk, a garage or a plumber.

![Architecture](docs/architecture.png)

## What a caller gets

- **A natural call.** Answers stream to Twilio token by token as the model writes them, so speech starts
  after the first few words. Callers can talk over the agent; the agent stops, and remembers only the part
  the caller actually heard (ConversationRelay's `utteranceUntilInterrupt`), so it never assumes they heard
  something they cut off.
- **Real work, not chat.** It checks free times, books a slot (texting a confirmation by SMS when configured),
  takes a message, or transfers to a person (`<Dial>` after the session, or keypad `0` at any time).
- **No dead air.** The incoming-call webhook wakes the model's worker while Twilio plays the greeting. If the
  first words are slow, the caller hears "One moment." If the endpoint is still starting a worker, they hear
  "Sorry for the wait, I'm just getting set up." instead of silence.
- **A graceful way out.** If the endpoint is paused by its spending cap, the key is wrong, the model does not
  answer in time, or today's budget is used up, the agent switches to a scripted message-taker (name, message,
  call back on the number they called from) that uses no model at all.

## What the owner gets

- **Their own model.** Calls go to an endpoint you create on your Apidly account, running an open-weight model
  you choose. The agent uses only the standard `/chat/completions` API, so any OpenAI-compatible server works.
- **A spend guard** (`src/budget.js`), checked before money is spent:
  - per call: maximum length (`CALL_MAX_SECONDS`) and model turns (`CALL_MAX_MODEL_TURNS`);
  - per caller: calls per day (`CALLER_DAILY_CALLS`), so one number cannot run up the bill;
  - per day and month: estimated spend (`BUDGET_DAILY_USD`, `BUDGET_MONTHLY_USD`) from voice minutes and model
    time at the rates you set. Over the daily budget, new calls hear a short notice and are not connected.
  - The Apidly endpoint's **monthly spending cap** is the second layer, enforced by Apidly: at the cap it
    pauses the endpoint (charges are checked every minute), and the agent switches to taking messages.
- **A live dashboard** at `/dashboard`: spend today and this month against the limits, the call in progress
  with its running cost, the live transcript, bookings, messages and recent calls.

![Dashboard](docs/media/dashboard.png)

## Run it on your computer (no accounts needed)

Node 22 or newer. There are no dependencies to install.

```bash
npm test              # 36 tests: WebSocket framing, signatures, spend guard, tools, full calls
npm run simulate      # a whole booking call: mock model <- agent -> mock ConversationRelay
node scripts/simulate.mjs --cold       # endpoint scaled to zero: 503 + Retry-After, agent fills the wait
node scripts/simulate.mjs --paused     # endpoint paused by its spending cap: agent takes a message
node scripts/simulate.mjs --interrupt  # caller talks over the agent
node scripts/simulate.mjs --native     # OpenAI tool calling instead of tool tags
node scripts/simulate.mjs --budget     # daily budget used: call refused before connecting
npm run chat          # type as the caller (mock model, or your real endpoint if LLM_BASE_URL is set)
node scripts/demo-dashboard.mjs        # fills the dashboard with simulated calls: http://127.0.0.1:8799/dashboard
```

The mock model (`scripts/mock-llm.mjs`) streams Server-Sent Events like vLLM and can behave like a cold or a
paused endpoint. The mock Twilio side (`scripts/mock-relay.mjs`) speaks the ConversationRelay WebSocket messages
(`setup`, `prompt`, `interrupt`, `dtmf`; it receives `text` and `end`).

## Put it on a real phone number

1. **Model endpoint on Apidly.** In the console: *Endpoints > New endpoint > From a model* (for example
   `Qwen/Qwen3-8B`), minimum workers 0, maximum 1 or 2, and a monthly spending cap. Or with the CLI:

   ```bash
   apidly endpoints create --model Qwen/Qwen3-8B --min-workers 0 --max-workers 1 --dry-run   # prices it, creates nothing
   apidly endpoints create --model Qwen/Qwen3-8B --min-workers 0 --max-workers 1
   apidly endpoints update EPN_ID --monthly-cap 50
   apidly api-keys create voice-agent --endpoint EPN_ID          # an invoke-only key for this endpoint only
   ```

   The base URL is `https://apidly.com/api/v1/endpoints/EPN_ID/openai/v1`. `curl -H "Authorization: Bearer KEY"
   $BASE/models` shows the model name to put in `LLM_MODEL`. Every request carries `X-Session-Id: <CallSid>`,
   so all turns of one call reach the same worker and vLLM's prefix cache stays warm.
2. **Deploy this server** anywhere with HTTPS and WebSockets (Dockerfile and `render.yaml` included). Set the
   variables from `.env.example`; in production the server refuses to start without `TWILIO_AUTH_TOKEN`,
   `PUBLIC_URL`, the model settings and `DASHBOARD_TOKEN`.
3. **Twilio.** Buy a voice number. Under *Voice configuration > A call comes in*, choose *Webhook*,
   `https://YOUR-SERVER/twiml`, HTTP POST. ConversationRelay needs an upgraded (not trial) account.
4. Run `npm run doctor` (with your `.env`): it checks the settings, that the server answers on `PUBLIC_URL`, that the
   endpoint serves `LLM_MODEL` (and tells a paused endpoint from a cold start), and warns about default price rates.
5. Call the number.

## Tool calling: two modes

- `TOOL_MODE=tags` (default) works with any chat model and any vLLM launch flags: the model writes
  `<tool>{"name": ..., "arguments": {...}}</tool>`; the stream filter hides it from speech, runs it, and gives
  the result back.
- `TOOL_MODE=native` sends OpenAI `tools` and reads streamed `tool_calls`. It needs vLLM started with
  `--enable-auto-tool-choice --tool-call-parser <parser for your model>`.

For Qwen3 models the agent sends `chat_template_kwargs: {"enable_thinking": false}` (set
`LLM_DISABLE_THINKING=0` to keep thinking on); any `<think>` text is dropped from speech either way.

## Files

| Path | What it does |
| --- | --- |
| `src/server.js` | `/twiml` webhook, `/relay` WebSocket, `/action`, dashboard and status API |
| `src/session.js` | one call: streaming turns, tools, interruptions, keypad, fallbacks, ending |
| `src/llm.js` | streaming OpenAI-compatible client; cold start (503 + Retry-After), paused endpoint, timeouts |
| `src/budget.js` | spend guard and ledger (stores only the last 4 digits of a caller's number) |
| `src/speech.js` | turns the token stream into speakable text; captures tool tags |
| `src/business.js` | opening hours, free slots, bookings, messages; tool definitions |
| `src/prompt.js` | system prompt written for speech |
| `src/twilio.js` | `X-Twilio-Signature` check, TwiML, SMS |
| `src/doctor.js` | pre-flight check behind `npm run doctor` |
| `src/ws.js` | small RFC 6455 WebSocket server (no dependencies) |

## Security

See [SECURITY.md](SECURITY.md). In short: Twilio signatures are checked on the webhook, the `/action` callback
and the WebSocket handshake; the model key can be an invoke-only key for one endpoint; transcripts stay in
memory (last 5 calls) and are never written to disk; the dashboard needs a token.

## License

Apache-2.0. Copyright 2026 APIDLY LTD. Built for the Twilio Voice AI Hackathon (Dec 2026 - Jan 2027).

<!-- apidly-family -->
---

Part of [Apidly](https://apidly.com) by APIDLY LTD. Docs: [apidly.com/docs](https://apidly.com/docs). More open source: [CLI](https://github.com/apidly-ltd/apidly-cli) · [examples](https://github.com/apidly-ltd/apidly-examples) · [GPU benchmarks](https://github.com/apidly-ltd/apidly-gpu-benchmarks) · [LangChain, LlamaIndex, Vercel AI SDK](https://github.com/apidly-ltd/apidly-integrations) · [JavaScript SDK](https://github.com/apidly-ltd/apidly-js) · [MCP server](https://github.com/apidly-ltd/apidly-mcp) · [Python SDK](https://github.com/apidly-ltd/apidly-python) · [GPU budget desk](https://github.com/apidly-ltd/gpu-budget-desk) · [n8n node](https://github.com/apidly-ltd/n8n-nodes-apidly) · [GitHub Action](https://github.com/apidly-ltd/setup-apidly) · [Terraform provider](https://github.com/apidly-ltd/terraform-provider-apidly).
