import { describe, expect, test } from 'bun:test'
import twilio from 'twilio'
import { createRelaySession } from '../src/conversation-relay.mjs'
import { createReceptionClient } from '../src/reception-client.mjs'
import { createApp } from '../src/server.mjs'
import { createTelemetry } from '../src/telemetry.mjs'
import { buildConnectActionTwiml, buildConversationRelayTwiml } from '../src/twilio-actions.mjs'
import { createVoiceAgent } from '../src/voice-agent.mjs'

const AUTH_TOKEN = 'test_auth_token_1234567890'
const BASE_ENV = {
  PORT: '0',
  PUBLIC_ORIGIN: 'https://voice.example.com',
  TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000000',
  TWILIO_AUTH_TOKEN: AUTH_TOKEN,
  TWILIO_FROM_NUMBER: '+15550101234',
  OWNER_TRANSFER_NUMBER: '+15550109999',
  RECEPTION_ORIGIN: 'https://reception.example.com',
  RECEPTION_SHOP: 'lotus-spa-demo',
  RECEPTION_AGENT_KEY: 'chao_sk_test',
}

function makeSignature(url, params = {}) {
  return twilio.getExpectedTwilioSignature(AUTH_TOKEN, url, params)
}

function mockSseResponse(events) {
  const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

describe('Twilio TwiML & signature enforcement', () => {
  test('buildConversationRelayTwiml enables multilingual Deepgram + ElevenLabs + barge-in', () => {
    const xml = buildConversationRelayTwiml({
      socketUrl: 'wss://voice.example.com/relay',
      actionUrl: 'https://voice.example.com/connect-action',
      shopSlug: 'lotus-spa-demo',
      shopName: 'Lotus Spa Demo',
      hints: 'Deep Tissue Massage, Hot Stone',
    })
    expect(xml).toContain('<Connect action="https://voice.example.com/connect-action" method="POST">')
    expect(xml).toContain('url="wss://voice.example.com/relay"')
    expect(xml).toContain('language="multi"')
    expect(xml).toContain('transcriptionProvider="Deepgram"')
    expect(xml).toContain('ttsProvider="ElevenLabs"')
    expect(xml).toContain('turnDetection="true"')
    expect(xml).toContain('ignoreBackchannel="true"')
    expect(xml).toContain('echoPromptFiltering="true"')
    expect(xml).toContain('applicationReconnect="true"')
    expect(xml).toContain('<Parameter name="shopSlug" value="lotus-spa-demo"/>')
  })

  test('buildConnectActionTwiml dials owner on owner_handoff', () => {
    const xml = buildConnectActionTwiml({
      handoffDataRaw: JSON.stringify({ reason: 'owner_handoff', summary: 'Angry guest' }),
      ownerTransferNumber: '+15550109999',
      shopName: 'Lotus Spa Demo',
    })
    expect(xml).toContain('<Dial>+15550109999</Dial>')
  })

  test('POST /voice rejects unsigned requests and accepts valid Twilio signatures', async () => {
    const app = createApp(BASE_ENV, {
      reception: {
        getShop: async () => ({ name: 'Lotus Spa Demo', services: [{ nameEn: 'Deep Tissue Massage' }] }),
      },
    })

    const unsigned = await app.fetch(new Request('https://voice.example.com/voice', {
      method: 'POST',
      body: new URLSearchParams({ CallSid: 'CA123' }),
    }))
    expect(unsigned.status).toBe(403)

    const fields = { CallSid: 'CA123', From: '+15550100001' }
    const sig = makeSignature('https://voice.example.com/voice', fields)
    const signed = await app.fetch(new Request('https://voice.example.com/voice', {
      method: 'POST',
      headers: { 'x-twilio-signature': sig },
      body: new URLSearchParams(fields),
    }))
    expect(signed.status).toBe(200)
    const text = await signed.text()
    expect(text).toContain('<ConversationRelay')
  })
})

describe('ConversationRelay session state machine', () => {
  test('streams tokens, aborts on interrupt, handles DTMF 0 handoff', async () => {
    const sent = []
    const telemetry = createTelemetry()
    let aborted = false

    const relay = createRelaySession({
      send: (evt) => sent.push(evt),
      telemetry,
      generate: async function* ({ transcript, signal }) {
        if (transcript.includes('long')) {
          yield 'First sentence. '
          await new Promise((resolve) => {
            signal.addEventListener('abort', () => {
              aborted = true
              resolve()
            })
          })
          return
        }
        yield 'Booked for 4 PM.'
      },
    })

    await relay.receive({ type: 'setup', callSid: 'CA_TEST_1', from: '+15550100002' })
    const longTurn = relay.receive({ type: 'prompt', voicePrompt: 'Tell me a long story', lang: 'en', last: true })
    await new Promise((r) => setTimeout(r, 15))
    await relay.receive({ type: 'interrupt' })
    await longTurn

    expect(aborted).toBe(true)
    expect(sent.some((e) => e.type === 'text' && e.token === 'First sentence. ')).toBe(true)
    expect(sent.some((e) => e.type === 'text' && e.last === true)).toBe(false)

    await relay.receive({ type: 'prompt', voicePrompt: 'Book 4 PM', lang: 'en', last: true })
    expect(sent.some((e) => e.type === 'text' && e.token === 'Booked for 4 PM.')).toBe(true)
    expect(sent.some((e) => e.type === 'text' && e.last === true)).toBe(true)

    await relay.receive({ type: 'dtmf', digit: '0' })
    const endEvt = sent.find((e) => e.type === 'end')
    expect(endEvt).toBeTruthy()
    expect(JSON.parse(endEvt.handoffData).reason).toBe('owner_handoff')
    expect(telemetry.snapshot().counters.interruptionsTotal).toBe(1)
  })
})

describe('Reception client 24-hex chat compatibility & streaming tool execution', () => {
  test('sendChat sends 24-hex clientId and requestId', async () => {
    let capturedBody = null
    const client = createReceptionClient({
      origin: 'https://reception.example.com',
      slug: 'lotus-spa-demo',
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(init.body)
        return Response.json({ reply: 'Ciao!' })
      },
    })

    const res = await client.sendChat({ callSid: 'CA_HEX_TEST', message: 'Ciao', language: 'it' })
    expect(res.reply).toBe('Ciao!')
    expect(capturedBody.clientId).toMatch(/^[0-9a-f]{24}$/)
    expect(capturedBody.requestId).toMatch(/^[0-9a-f]{24}$/)
    expect(capturedBody.language).toBeUndefined()
  })

  test('voiceAgent streams Anthropic SSE, books slot on Reception, and triggers SMS confirmation', async () => {
    const smsSent = []
    const bookedCalls = []
    const telemetry = createTelemetry()
    let anthropicCall = 0

    const mockReception = {
      getShop: async () => ({
        name: 'Lotus Spa Demo',
        city: 'Da Nang',
        currency: 'VND',
        open: '09:00',
        close: '21:00',
        services: [{ id: '11111111-1111-4111-8111-111111111111', nameEn: 'Deep Tissue Massage', durationMin: 60, price: 650000 }],
      }),
      getAvailability: async () => ({
        shop: { timeZone: 'Asia/Ho_Chi_Minh' },
        slots: [{ day: '2026-12-14', time: '16:00', startsAt: '2026-12-14T16:00:00+07:00' }],
      }),
      createBooking: async (payload) => {
        bookedCalls.push(payload)
        return {
          booking: {
            id: '22222222-2222-4222-8222-222222222222',
            status: 'confirmed',
            startsAt: payload.startsAt,
            scheduleVersion: 1,
          },
        }
      },
    }

    const agent = createVoiceAgent({
      config: { anthropicApiKey: 'sk-ant-mock', voiceModel: 'claude-haiku-5-5', mode: 'stream' },
      reception: mockReception,
      sendSms: async (sms) => {
        smsSent.push(sms)
        return { ok: true, sid: 'SM123' }
      },
      telemetry,
      fetchImpl: async () => {
        anthropicCall += 1
        if (anthropicCall === 1) {
          return mockSseResponse([
            { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'create_booking' } },
            {
              type: 'content_block_delta',
              index: 0,
              delta: {
                type: 'input_json_delta',
                partial_json: JSON.stringify({
                  serviceId: '11111111-1111-4111-8111-111111111111',
                  startsAt: '2026-12-14T16:00:00+07:00',
                  partySize: 1,
                  customerName: 'Marco',
                  phone: '+393401234567',
                  locale: 'en',
                }),
              },
            },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
          ])
        }
        return mockSseResponse([
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Perfetto Marco, ' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ho confermato il massaggio per le 16.' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        ])
      },
    })

    await agent.onSetup('CA_VOICE_1', { from: '+393401234567' })
    const chunks = []
    for await (const chunk of agent.generate({
      callSid: 'CA_VOICE_1',
      sessionMeta: { from: '+393401234567' },
      transcript: 'Vorrei prenotare un deep tissue alle 16, sono Marco',
      lang: 'it',
      signal: new AbortController().signal,
    })) {
      chunks.push(chunk)
    }

    expect(chunks.join('')).toBe('Perfetto Marco, ho confermato il massaggio per le 16.')
    expect(bookedCalls.length).toBe(1)
    expect(bookedCalls[0].customerName).toBe('Marco')
    expect(smsSent.length).toBe(1)
    expect(smsSent[0].to).toBe('+393401234567')
  })

  test('live Bun.serve rejects unsigned WebSocket upgrade and handles signed ConversationRelay session', async () => {
    const app = createApp(BASE_ENV, {
      reception: {
        getShop: async () => ({ name: 'Lotus Spa Demo', city: 'Da Nang', currency: 'VND', open: '09:00', close: '21:00', services: [] }),
        sendChat: async ({ message }) => ({ reply: `Echo: ${message}` }),
      },
    })
    const server = Bun.serve({ port: 0, fetch: app.fetch, websocket: app.websocket })
    try {
      const wsRes = await fetch(`http://127.0.0.1:${server.port}/relay`)
      expect(wsRes.status).toBe(403)

      const sig = makeSignature('wss://voice.example.com/relay')
      const received = []
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}/relay`, {
          headers: { 'x-twilio-signature': sig },
        })
        ws.addEventListener('open', () => {
          ws.send(JSON.stringify({ type: 'setup', callSid: 'CA_WS_LIVE', from: '+15550100003' }))
          ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Hello', lang: 'en', last: true }))
        })
        ws.addEventListener('message', (evt) => {
          const msg = JSON.parse(String(evt.data))
          received.push(msg)
          if (msg.type === 'text' && msg.last === true) {
            ws.close()
            resolve()
          }
        })
        ws.addEventListener('error', reject)
      })
      expect(received.some((m) => m.type === 'text' && m.token === 'Echo: Hello')).toBe(true)
    } finally {
      server.stop(true)
    }
  })
})
