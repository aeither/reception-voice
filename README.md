# Reception Voice

**Multilingual AI phone receptionist for small spas and local service businesses**, built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/) (Track 1: The Voice AI Agent).

Reception Voice connects a real phone line to [Reception](https://reception.fulinlabs.com) using **Twilio ConversationRelay**, enabling callers to speak naturally in **any language** (English, Italian, Vietnamese, French, and more), interrupt mid-sentence, check real-time availability, book or reschedule appointments, receive SMS confirmations, and warm-transfer to the spa manager on request.

- **Live status & telemetry:** `https://voice.fulinlabs.com/` (`GET /health`, `GET /metrics`)
- **Synthetic demo spa:** [Lotus Spa Demo](https://reception.fulinlabs.com/s/lotus-spa-demo-29324c) (synthetic services, hours, and policies — no real customer data)
- **License:** [MIT](LICENSE)

---

## Architecture

```mermaid
flowchart LR
    Caller["Caller (Any Language / DTMF)"] <-->|"PSTN Voice + SMS"| Twilio["Twilio Programmable Voice + ConversationRelay"]
    Twilio -->|"POST /voice (X-Twilio-Signature)"| Server["Bun Voice Server (voice.fulinlabs.com)"]
    Twilio <-->|"WSS /relay (Deepgram multi STT + ElevenLabs multi TTS)"| Server
    Twilio -->|"POST /connect-action (HandoffData)"| Transfer["Warm Dial Transfer / Callback"]
    Server <-->|"SSE Stream (claude-haiku-5-5, thinking disabled)"| LLM["Anthropic Streaming Brain"]
    Server <-->|"REST Tools (availability, book, reschedule, cancel)"| Reception["Reception Backend (PostgreSQL)"]
    Server -->|"REST Messages API"| SMS["Twilio SMS Receipt"]
```

### How it works

1. **TwiML & ConversationRelay (`POST /voice`)**: Validates `X-Twilio-Signature`, then connects the call via `<Connect action=".../connect-action"><ConversationRelay ...>` with:
   - `language="multi"`, `transcriptionProvider="Deepgram"`, `ttsProvider="ElevenLabs"` for real-time automatic language detection and multilingual speech synthesis.
   - `turnDetection="true"`, `interruptible="speech"`, `ignoreBackchannel="true"`, `echoPromptFiltering="true"` for natural turn-taking and immediate barge-in without false interruptions from backchannels ("uh-huh", "okay").
   - `applicationReconnect="true"` so brief network drops replay buffered events into the existing call state.
2. **Signed WebSocket Relay (`GET /relay` -> `wss://.../relay`)**: Validates the Twilio signature on the upgrade request, pre-warms the shop catalog, policies, and live slots on `setup`, streams LLM text tokens as `{ type: "text", token, last: false, interruptible: true }`, and immediately aborts the active `AbortController` on `interrupt` events.
3. **Reception Tool Calls & SMS Confirmation**: Books, reschedules, and cancels real slots against Reception's PostgreSQL-backed REST API (`agent-availability`, `agent-book`, `agent-reschedule`, `agent-cancel`), and automatically triggers a Twilio SMS confirmation to the caller when booked.
4. **Warm Owner Handoff (`POST /connect-action` + DTMF `0`)**: Pressing `0` or requesting a human manager sends `{ type: "end", handoffData }` to ConversationRelay so `<Connect action>` warm-transfers via `<Dial>` (or plays a polite callback summary if no transfer number is configured).

---

## Measured Latency & Evals

Measured on the deployed `netcup-vps` instance (`RECEPTION_ORIGIN=http://127.0.0.1:4102`, `VOICE_MODEL=claude-haiku-5-5`, `thinking: disabled`):

| Suite | Metric | Measured Result |
|---|---|---|
| `bun run bench` (5 multilingual turns: EN, IT, VI, FR, EN) | Time to First Token (TTFT) | **min 456 ms · p50 798 ms · max 988 ms** |
| `bun run bench` | Full turn completion (p50) | **989 ms** |
| `bun run eval` (10 scripted scenarios, 11 turns) | Time to First Token (p50) | **582 ms** |
| `bun run eval` | Full turn completion (p50) | **837 ms** |
| `bun run eval` | Errors / Interruptions / Handoffs | **0 errors · 1 barge-in abort · 2 handoffs (tool + DTMF 0) · 1 booking + SMS** |

---

## Local Setup & Verification

```bash
bun install
cp .env.example .env
# Fill TWILIO_AUTH_TOKEN, PUBLIC_ORIGIN, RECEPTION_ORIGIN, RECEPTION_SHOP,
# RECEPTION_AGENT_KEY, ANTHROPIC_API_KEY (optional; falls back to /api/shops/chat)
bun test
bun start
```

### Scripts

- `bun test` — runs unit and live `Bun.serve` WebSocket signature + ConversationRelay session tests (`7 pass, 0 fail`).
- `bun run bench` — measures streaming TTFT and total turn latency across EN/IT/VI/FR prompts.
- `bun run eval` — runs 10 scripted call scenarios (multilingual menu/hours/policies, mid-sentence barge-in, booking + reschedule, allergy question, angry caller handoff, and DTMF `0` transfer).

---

## Project Structure

- [`src/server.mjs`](src/server.mjs) — HTTP + WebSocket entrypoint (`/`, `/health`, `/metrics`, `/voice`, `/connect-action`, `/relay`, `/demo-call`)
- [`src/conversation-relay.mjs`](src/conversation-relay.mjs) — ConversationRelay protocol state machine (`setup`, `prompt`, `interrupt`, `dtmf`, `end`)
- [`src/voice-agent.mjs`](src/voice-agent.mjs) — streaming Anthropic SSE orchestrator, shop context prewarmer, and Reception tool executor
- [`src/reception-client.mjs`](src/reception-client.mjs) — Reception API client (agent availability/booking + 24-hex `/api/shops/chat` fallback)
- [`src/twilio-actions.mjs`](src/twilio-actions.mjs) — `X-Twilio-Signature` validation, TwiML builders, SMS, and outbound call helpers
- [`src/telemetry.mjs`](src/telemetry.mjs) — in-memory + JSONL call metrics (`TTFT p50/p95`, interruptions, bookings, handoffs)
- [`src/dashboard.mjs`](src/dashboard.mjs) — public live status and telemetry page
- [`tests/unit.test.mjs`](tests/unit.test.mjs) — unit & WebSocket integration tests
- [`scripts/evals.mjs`](scripts/evals.mjs) — 10 scripted end-to-end voice scenarios
- [`scripts/bench.mjs`](scripts/bench.mjs) — multilingual TTFT latency benchmark
