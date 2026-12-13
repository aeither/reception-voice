import { loadConfig } from './config.mjs'
import { createRelaySession } from './conversation-relay.mjs'
import { renderDashboard } from './dashboard.mjs'
import { createReceptionClient } from './reception-client.mjs'
import { createTelemetry } from './telemetry.mjs'
import {
  buildConnectActionTwiml,
  buildConversationRelayTwiml,
  sendTwilioSms,
  startTwilioCall,
  verifyTwilioSignature,
} from './twilio-actions.mjs'
import { createVoiceAgent } from './voice-agent.mjs'

export function createApp(env = process.env, deps = {}) {
  const config = loadConfig(env)
  const telemetry = deps.telemetry ?? createTelemetry({ dataDir: config.dataDir })
  const reception = deps.reception ?? createReceptionClient({
    origin: config.receptionOrigin,
    slug: config.receptionShop,
    agentKey: config.receptionAgentKey,
    ownerToken: config.receptionOwnerToken,
    fetchImpl: deps.fetchImpl,
  })
  const sendSms = deps.sendSms ?? (({ to, body }) => sendTwilioSms({
    accountSid: config.twilioAccountSid,
    authToken: config.twilioAuthToken,
    from: config.twilioFromNumber,
    to,
    body,
    fetchImpl: deps.fetchImpl,
  }))
  const agent = deps.agent ?? createVoiceAgent({ config, reception, sendSms, telemetry, fetchImpl: deps.fetchImpl })

  function xmlResponse(xml) {
    return new Response(xml, { headers: { 'Content-Type': 'text/xml; charset=utf-8' } })
  }

  async function readSignedForm(request, expectedUrl) {
    const fields = await request.formData().catch(() => undefined)
    if (!fields) return null
    const params = Object.fromEntries(fields)
    const sig = request.headers.get('x-twilio-signature')
    if (!verifyTwilioSignature(config.twilioAuthToken, sig, expectedUrl.href, params)) {
      return null
    }
    return params
  }

  return {
    config,
    telemetry,
    reception,
    agent,

    async fetch(request, server) {
      const url = new URL(request.url)

      if (url.pathname === '/health' && request.method === 'GET') {
        return new Response('ok', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
      }

      if (url.pathname === '/metrics' && request.method === 'GET') {
        return Response.json({
          shop: config.receptionShop,
          mode: config.anthropicApiKey && config.mode !== 'chat' ? 'stream' : 'chat',
          ...telemetry.snapshot(),
        })
      }

      if (url.pathname === '/' && request.method === 'GET') {
        const shop = await reception.getShop().catch(() => null)
        const html = renderDashboard({ config, metrics: telemetry.snapshot(), shop })
        return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }

      if (url.pathname === '/voice' && request.method === 'POST') {
        const params = await readSignedForm(request, config.voiceUrl)
        if (!params) return new Response('Forbidden', { status: 403 })

        const shop = await reception.getShop().catch(() => null)
        const serviceHints = (shop?.services || []).map((s) => s.nameEn || s.name).filter(Boolean)
        const hints = [shop?.name || 'Lotus Spa', ...serviceHints].join(', ')

        return xmlResponse(buildConversationRelayTwiml({
          socketUrl: config.socketUrl.href,
          actionUrl: config.connectActionUrl.href,
          shopSlug: config.receptionShop,
          shopName: shop?.name || 'Lotus Spa Demo',
          hints,
        }))
      }

      if (url.pathname === '/connect-action' && request.method === 'POST') {
        const params = await readSignedForm(request, config.connectActionUrl)
        if (!params) return new Response('Forbidden', { status: 403 })

        const shop = await reception.getShop().catch(() => null)
        return xmlResponse(buildConnectActionTwiml({
          handoffDataRaw: typeof params.HandoffData === 'string' ? params.HandoffData : '',
          ownerTransferNumber: config.ownerTransferNumber,
          shopName: shop?.name || 'Lotus Spa Demo',
        }))
      }

      if (url.pathname === '/demo-call' && request.method === 'POST') {
        if (!config.allowOutboundDemo) return Response.json({ error: 'disabled' }, { status: 403 })
        const body = await request.json().catch(() => null)
        if (config.outboundDemoPin && body?.pin !== config.outboundDemoPin) {
          return Response.json({ error: 'unauthorized' }, { status: 401 })
        }
        const to = typeof body?.to === 'string' ? body.to.trim() : ''
        if (!/^\+[1-9]\d{6,14}$/.test(to)) {
          return Response.json({ error: 'invalid_phone' }, { status: 400 })
        }
        const callRes = await startTwilioCall({
          accountSid: config.twilioAccountSid,
          authToken: config.twilioAuthToken,
          from: config.twilioFromNumber,
          to,
          voiceUrl: config.voiceUrl.href,
          fetchImpl: deps.fetchImpl,
        })
        return Response.json(callRes, { status: callRes.ok ? 201 : 502 })
      }

      if (url.pathname === '/relay' && request.method === 'GET') {
        const sig = request.headers.get('x-twilio-signature')
        if (!verifyTwilioSignature(config.twilioAuthToken, sig, config.socketUrl.href)) {
          return new Response('Forbidden', { status: 403 })
        }
        if (server?.upgrade(request, { data: { relay: undefined } })) return
        return new Response('WebSocket required', { status: 426 })
      }

      return new Response('Not found', { status: 404 })
    },

    websocket: {
      maxPayloadLength: 32768,
      open(socket) {
        socket.data.relay = createRelaySession({
          generate: agent.generate,
          onSetup: agent.onSetup,
          onEnd: agent.onEnd,
          telemetry,
          send: (event) => socket.send(JSON.stringify(event)),
        })
      },
      message(socket, message) {
        try {
          const event = JSON.parse(String(message))
          if (event && typeof event === 'object') void socket.data.relay.receive(event)
        } catch {
          socket.close(1007, 'Invalid JSON')
        }
      },
      close(socket) {
        socket.data.relay?.close()
      },
    },
  }
}

if (import.meta.main) {
  const app = createApp()
  void app.agent.prewarm?.()
  Bun.serve({
    port: app.config.port,
    fetch: app.fetch,
    websocket: app.websocket,
  })
  console.log(`Reception Voice listening on :${app.config.port} (${app.config.publicOrigin.origin})`)
}
