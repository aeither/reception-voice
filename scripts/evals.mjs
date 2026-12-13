import { readFileSync } from 'node:fs'
import { createRelaySession } from '../src/conversation-relay.mjs'
import { createReceptionClient } from '../src/reception-client.mjs'
import { createTelemetry } from '../src/telemetry.mjs'
import { createVoiceAgent } from '../src/voice-agent.mjs'

function loadEnvIfPresent(path) {
  try {
    const raw = readFileSync(path, 'utf8')
    for (const line of raw.split('\n')) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  } catch {
    // Optional local .env
  }
}

loadEnvIfPresent('.env')

const RECEPTION_ORIGIN = process.env.RECEPTION_ORIGIN || 'https://reception.fulinlabs.com'
const RECEPTION_SHOP = process.env.RECEPTION_SHOP || 'lotus-spa-demo-29324c'
const RECEPTION_AGENT_KEY = process.env.RECEPTION_AGENT_KEY || ''
const RECEPTION_OWNER_TOKEN = process.env.RECEPTION_OWNER_TOKEN || ''
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || ''
const VOICE_MODEL = process.env.VOICE_MODEL || 'claude-haiku-5-5'

if (!ANTHROPIC_API_KEY) {
  console.error('Set ANTHROPIC_API_KEY to run live scripted voice evals.')
  process.exit(1)
}

const telemetry = createTelemetry()
const reception = createReceptionClient({ origin: RECEPTION_ORIGIN, slug: RECEPTION_SHOP, agentKey: RECEPTION_AGENT_KEY, ownerToken: RECEPTION_OWNER_TOKEN })
const smsLog = []
const agent = createVoiceAgent({
  config: { anthropicApiKey: ANTHROPIC_API_KEY, voiceModel: VOICE_MODEL, mode: 'stream' },
  reception,
  sendSms: async ({ to, body }) => {
    smsLog.push({ to, body })
    return { ok: true, sid: 'SM_EVAL' }
  },
  telemetry,
})

async function runScenario(name, steps) {
  const sent = []
  const callSid = `CA_EVAL_${name.replace(/[^a-z0-9]/gi, '_')}_${Date.now()}`
  const relay = createRelaySession({
    send: (evt) => sent.push(evt),
    generate: agent.generate,
    onSetup: agent.onSetup,
    onEnd: agent.onEnd,
    telemetry,
  })
  await relay.receive({ type: 'setup', callSid, from: '+393400001234', to: '+15550101234' })
  // Allow prewarm to populate shop cache
  await new Promise((r) => setTimeout(r, 100))

  for (const step of steps) {
    if (step.interruptAfterMs) {
      const p = relay.receive({ type: 'prompt', voicePrompt: step.prompt, lang: step.lang, last: true })
      await new Promise((r) => setTimeout(r, step.interruptAfterMs))
      await relay.receive({ type: 'interrupt' })
      await p
    } else if (step.dtmf) {
      await relay.receive({ type: 'dtmf', digit: step.dtmf })
    } else {
      await relay.receive({ type: 'prompt', voicePrompt: step.prompt, lang: step.lang, last: true })
    }
  }
  relay.close()
  return { name, sent }
}

const scenarios = [
  ['01-en-menu', [{ prompt: 'Hi, what massages do you have and how much is deep tissue?', lang: 'en' }]],
  ['02-it-menu', [{ prompt: 'Ciao! Quanto costa il massaggio hot stone e quanto dura?', lang: 'it' }]],
  ['03-vi-hours', [{ prompt: 'Chao ban, tiem mo cua den may gio va co cho dau xe khong?', lang: 'vi' }]],
  ['04-fr-couples', [{ prompt: 'Bonjour, est-ce que vous proposez un forfait spa pour deux personnes ?', lang: 'fr' }]],
  ['05-barge-in', [
    { prompt: 'Tell me about all your services in detail please.', lang: 'en', interruptAfterMs: 650 },
    { prompt: 'Actually just tell me the foot reflexology price.', lang: 'en' },
  ]],
  ['06-book-and-change', [
    { prompt: 'I want to book a Deep Tissue Massage tomorrow at 2 PM for 1 person, name is Elena.', lang: 'en' },
    { prompt: 'Actually make it 4 PM instead if that is free.', lang: 'en' },
  ]],
  ['07-allergy-question', [{ prompt: 'Do you use nut oils? I have a severe almond allergy.', lang: 'en' }]],
  ['08-angry-handoff', [{ prompt: 'I am very upset about my last visit and want to speak to the manager right now.', lang: 'en' }]],
  ['09-dtmf-zero', [{ dtmf: '0' }]],
  ['10-it-cancel-policy', [{ prompt: 'Qual e la politica di cancellazione se devo spostare?', lang: 'it' }]],
]

const results = []
for (const [name, steps] of scenarios) {
  const out = await runScenario(name, steps)
  const text = out.sent.filter((e) => e.type === 'text' && e.token).map((e) => e.token).join('')
  const handoff = out.sent.find((e) => e.type === 'end')
  results.push({ name, reply: text.slice(0, 140), handoff: Boolean(handoff) })
  console.log(`[${name}] handoff=${Boolean(handoff)} reply=${JSON.stringify(text.slice(0, 140))}`)
}

const snap = telemetry.snapshot()
console.log('\n=== LATENCY & OUTCOME SUMMARY ===')
console.log(JSON.stringify({ counters: snap.counters, latencyMs: snap.latencyMs, smsLogCount: smsLog.length }, null, 2))
