import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const MAX_RECENT_CALLS = 50
const MAX_LATENCIES = 500

function percentile(sorted, p) {
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[idx])
}

export function maskPhone(phone) {
  if (typeof phone !== 'string' || !phone.trim()) return 'unknown'
  const clean = phone.trim()
  if (clean.length <= 4) return '****'
  return `${clean.slice(0, 3)}***${clean.slice(-4)}`
}

/**
 * Tracks per-call transcripts, TTFT latencies, interruptions, bookings, and handoffs.
 */
export function createTelemetry({ dataDir = '' } = {}) {
  const calls = new Map()
  const recentOrder = []
  const ttftSamples = []
  const totalSamples = []
  const counters = {
    callsTotal: 0,
    turnsTotal: 0,
    interruptionsTotal: 0,
    bookingsCreated: 0,
    bookingsChanged: 0,
    smsSent: 0,
    handoffsTotal: 0,
    errorsTotal: 0,
  }

  let logPath = ''
  if (dataDir) {
    mkdirSync(dataDir, { recursive: true })
    logPath = join(dataDir, 'calls.jsonl')
  }

  function persist(entry) {
    if (!logPath) return
    try {
      appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
    } catch {
      // Logging must never disrupt an active voice call.
    }
  }

  function ensureCall(callSid, meta = {}) {
    let call = calls.get(callSid)
    if (!call) {
      counters.callsTotal += 1
      call = {
        callSid,
        startedAt: new Date().toISOString(),
        caller: maskPhone(meta.from),
        languages: [],
        turns: [],
        bookings: [],
        smsSent: 0,
        interruptedTurns: 0,
        handoff: null,
        endedAt: null,
      }
      calls.set(callSid, call)
      recentOrder.unshift(callSid)
      if (recentOrder.length > MAX_RECENT_CALLS) {
        const evicted = recentOrder.pop()
        if (evicted) calls.delete(evicted)
      }
    }
    return call
  }

  function pushSample(arr, value) {
    if (!Number.isFinite(value) || value < 0) return
    arr.push(value)
    if (arr.length > MAX_LATENCIES) arr.shift()
  }

  return {
    recordSetup(callSid, meta) {
      ensureCall(callSid, meta)
    },

    recordTurn(callSid, turn) {
      const call = ensureCall(callSid)
      counters.turnsTotal += 1
      if (turn.interrupted) {
        counters.interruptionsTotal += 1
        call.interruptedTurns += 1
      }
      if (turn.lang && !call.languages.includes(turn.lang)) call.languages.push(turn.lang)
      pushSample(ttftSamples, turn.ttftMs)
      pushSample(totalSamples, turn.totalMs)
      call.turns.push({
        at: new Date().toISOString(),
        lang: turn.lang || 'unknown',
        userText: String(turn.userText || '').slice(0, 240),
        agentText: String(turn.agentText || '').slice(0, 320),
        ttftMs: turn.ttftMs ?? null,
        totalMs: turn.totalMs ?? null,
        interrupted: Boolean(turn.interrupted),
        tools: turn.tools ?? [],
      })
      if (call.turns.length > 30) call.turns.shift()
    },

    recordBooking(callSid, action, booking) {
      const call = ensureCall(callSid)
      if (action === 'create') counters.bookingsCreated += 1
      else counters.bookingsChanged += 1
      call.bookings.push({ action, id: booking?.id ?? null, status: booking?.status ?? null, startsAt: booking?.startsAt ?? null })
    },

    recordSms(callSid, ok) {
      const call = ensureCall(callSid)
      if (ok) {
        counters.smsSent += 1
        call.smsSent += 1
      }
    },

    recordHandoff(callSid, handoff) {
      const call = ensureCall(callSid)
      counters.handoffsTotal += 1
      call.handoff = handoff
    },

    recordError() {
      counters.errorsTotal += 1
    },

    recordEnd(callSid) {
      const call = calls.get(callSid)
      if (!call || call.endedAt) return
      call.endedAt = new Date().toISOString()
      persist(call)
    },

    snapshot() {
      const sortedTtft = [...ttftSamples].sort((a, b) => a - b)
      const sortedTotal = [...totalSamples].sort((a, b) => a - b)
      const mean = (arr) => (arr.length ? Math.round(arr.reduce((sum, x) => sum + x, 0) / arr.length) : null)
      return {
        counters: { ...counters },
        latencyMs: {
          samples: sortedTtft.length,
          ttftMean: mean(sortedTtft),
          ttftP50: percentile(sortedTtft, 50),
          ttftP95: percentile(sortedTtft, 95),
          totalMean: mean(sortedTotal),
          totalP50: percentile(sortedTotal, 50),
          totalP95: percentile(sortedTotal, 95),
        },
        recentCalls: recentOrder.slice(0, 12).map((id) => calls.get(id)).filter(Boolean),
      }
    },
  }
}
