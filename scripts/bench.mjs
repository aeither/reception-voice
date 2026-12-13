import { readFileSync } from 'node:fs'
import { createReceptionClient } from '../src/reception-client.mjs'
import { createTelemetry } from '../src/telemetry.mjs'
import { createVoiceAgent } from '../src/voice-agent.mjs'

try {
  const raw = readFileSync('.env', 'utf8')
  for (const line of raw.split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
} catch {}

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY
if (!ANTHROPIC_API_KEY) {
  console.error('Set ANTHROPIC_API_KEY to run the latency benchmark.')
  process.exit(1)
}

const telemetry = createTelemetry()
const reception = createReceptionClient({
  origin: process.env.RECEPTION_ORIGIN || 'https://reception.fulinlabs.com',
  slug: process.env.RECEPTION_SHOP || 'lotus-spa-demo-29324c',
  agentKey: process.env.RECEPTION_AGENT_KEY || '',
  ownerToken: process.env.RECEPTION_OWNER_TOKEN || '',
})
const agent = createVoiceAgent({
  config: { anthropicApiKey: ANTHROPIC_API_KEY, voiceModel: process.env.VOICE_MODEL || 'claude-haiku-5-5', mode: 'stream' },
  reception,
  telemetry,
})

const prompts = [
  ['en', 'Hi, how much is a 60 minute deep tissue massage?'],
  ['it', 'Ciao! Avete disponibilità oggi pomeriggio per un massaggio?'],
  ['vi', 'Cho mình hỏi spa mở cửa đến mấy giờ ạ?'],
  ['fr', 'Bonjour, quel est le tarif pour le forfait couple ?'],
  ['en', 'Do you have free parking and nut-free massage oils?'],
]

const pre0 = performance.now()
await agent.prewarm()
console.log(`prewarm=${Math.round(performance.now() - pre0)}ms`)
await agent.onSetup('CA_BENCH', { from: '+393400000000' })
const ttfts = []
const totals = []
for (const [lang, transcript] of prompts) {
  const t0 = performance.now()
  let ttft = null
  let reply = ''
  for await (const chunk of agent.generate({
    callSid: 'CA_BENCH_' + lang,
    sessionMeta: { from: '+393400000000' },
    transcript,
    lang,
    signal: new AbortController().signal,
  })) {
    if (typeof chunk === 'string' && chunk) {
      if (ttft === null) ttft = Math.round(performance.now() - t0)
      reply += chunk
    }
  }
  const total = Math.round(performance.now() - t0)
  ttfts.push(ttft)
  totals.push(total)
  console.log(`${lang} | TTFT=${ttft}ms | total=${total}ms | ${reply.slice(0, 90)}`)
}
ttfts.sort((a, b) => a - b)
totals.sort((a, b) => a - b)
console.log(JSON.stringify({
  runs: ttfts.length,
  ttftMin: ttfts[0],
  ttftP50: ttfts[Math.floor(ttfts.length / 2)],
  ttftMax: ttfts[ttfts.length - 1],
  totalP50: totals[Math.floor(totals.length / 2)],
}, null, 2))
