import { randomUUID } from 'node:crypto'

const MAX_HISTORY_MESSAGES = 18
const MAX_TOOL_ROUNDS = 4

const VOICE_TOOLS = [
  {
    name: 'check_availability',
    description: 'Check open appointment slots for a spa service on a specific date.',
    input_schema: {
      type: 'object',
      properties: {
        serviceId: { type: 'string', description: 'UUID of the service from the menu.' },
        from: { type: 'string', description: 'Start date in YYYY-MM-DD (shop local date).' },
        days: { type: 'integer', description: 'Number of days to inspect (1-5).' },
        partySize: { type: 'integer', description: 'Number of guests (default 1).' },
      },
      required: ['serviceId'],
    },
  },
  {
    name: 'create_booking',
    description: 'Book an available slot once the caller has chosen service, date/time, party size, and name.',
    input_schema: {
      type: 'object',
      properties: {
        serviceId: { type: 'string', description: 'UUID of the service.' },
        startsAt: { type: 'string', description: 'Exact slot startsAt ISO-8601 timestamp from availability.' },
        partySize: { type: 'integer', description: 'Number of guests (default 1).' },
        customerName: { type: 'string', description: 'Caller full name or first name.' },
        phone: { type: 'string', description: 'Caller phone number (use caller ID if available).' },
        locale: { type: 'string', enum: ['en', 'vi'], description: 'SMS/receipt locale: en or vi.' },
      },
      required: ['serviceId', 'startsAt', 'customerName', 'phone'],
    },
  },
  {
    name: 'reschedule_booking',
    description: 'Move an existing booking from this call to a new open slot.',
    input_schema: {
      type: 'object',
      properties: {
        bookingId: { type: 'string', description: 'UUID of the booking created in this call.' },
        startsAt: { type: 'string', description: 'New startsAt ISO-8601 timestamp from availability.' },
      },
      required: ['bookingId', 'startsAt'],
    },
  },
  {
    name: 'cancel_booking',
    description: 'Cancel an existing booking from this call when the caller asks to cancel.',
    input_schema: {
      type: 'object',
      properties: {
        bookingId: { type: 'string', description: 'UUID of the booking created in this call.' },
      },
      required: ['bookingId'],
    },
  },
  {
    name: 'transfer_to_owner',
    description: 'Warm-transfer or escalate the call to the spa manager for complaints, custom requests, or when the caller asks for a human.',
    input_schema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Short reason code or explanation.' },
        summary: { type: 'string', description: 'Brief 1-sentence summary for the manager.' },
      },
      required: ['reason', 'summary'],
    },
  },
]

function formatLocalNow(timeZone = 'Asia/Ho_Chi_Minh') {
  const now = new Date()
  const fmt = (d) => Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d).map((p) => [p.type, p.value]),
  )
  const today = fmt(now)
  const tomorrow = fmt(new Date(now.getTime() + 86_400_000))
  return `Today is ${today.weekday} ${today.year}-${today.month}-${today.day} ${today.hour}:${today.minute}. Tomorrow is ${tomorrow.weekday} ${tomorrow.year}-${tomorrow.month}-${tomorrow.day}. (${timeZone})`
}

function formatShopContext(shop, availabilityByService) {
  const services = (shop.services || []).map((s) => {
    const slots = availabilityByService.get(s.id) || []
    // Include morning, afternoon, and evening sample slots per day so common times are visible immediately.
    const byDay = new Map()
    for (const slot of slots) {
      if (!byDay.has(slot.day)) byDay.set(slot.day, [])
      byDay.get(slot.day).push(slot)
    }
    const preview = [...byDay.entries()].slice(0, 2).map(([day, list]) => {
      const picks = [list[0], list[Math.floor(list.length / 2)], list[list.length - 1]].filter(Boolean)
      const unique = [...new Map(picks.map((x) => [x.time, x])).values()]
      return `${day}: ${list.length} open (${unique.map((x) => `${x.time}=${x.startsAt}`).join(', ')})`
    }).join(' | ')
    return `- ${s.nameEn || s.name} [id=${s.id}]: ${s.durationMin} min, ${s.price} ${shop.currency}${preview ? ` | ${preview}` : ''}`
  }).join('\n')

  const facts = Array.isArray(shop.facts) && shop.facts.length
    ? `\nShop policies & facts:\n${shop.facts.map((f) => `- ${f}`).join('\n')}`
    : ''

  return `Shop: ${shop.name} (${shop.city}). Hours: ${shop.open}-${shop.close}. Currency: ${shop.currency}.
Services & live slots:
${services || '(loading)'}${facts}`
}

function buildSystemPrompt({ shopContext, timeZone, callerPhone, detectedLang, bookings }) {
  const localNow = formatLocalNow(timeZone)
  const bookingLines = bookings.length
    ? `\nBookings already confirmed on this call:\n${bookings.map((b) => `- bookingId=${b.id} status=${b.status} startsAt=${b.startsAt} version=${b.scheduleVersion ?? 0}`).join('\n')}`
    : ''

  return `You are Reception Voice, the warm, fast AI phone receptionist for Lotus Spa Demo.
${localNow} Caller phone from Twilio: ${callerPhone || 'unknown'}. Detected caller language hint: ${detectedLang || 'auto'}.

SPOKEN VOICE RULES:
- Reply in the exact language the caller just spoke (English, Italian, Vietnamese, French, Spanish, etc.).
- Keep every spoken reply to 1-3 short, natural conversational sentences.
- CRITICAL: Never output thoughts, date calculations, notes about the caller, or pre-tool narration. If a tool is needed, emit the tool_use block directly with ZERO preceding text, then speak ONLY the final answer after the tool result returns.
- NEVER use markdown, bullet lists, asterisks, emojis, or URLs. Everything you output is read aloud by TTS.
- Speak prices and times naturally (for example, "650 thousand dong", "4 PM").
- If caller phone is already known from Twilio, use it automatically for create_booking and confirm you can text the confirmation to that number.
- Never invent services, prices, or time slots. Use ONLY the live data below or from check_availability.
- When a booking is confirmed or rescheduled, state the service, day, and time clearly, and mention that an SMS confirmation is on the way.
- If the caller asks for a human manager or has a complaint, call transfer_to_owner first (with zero preceding text) and then speak a polite 1-sentence handoff.

${shopContext}${bookingLines}`
}

/**
 * Parses an Anthropic SSE response stream into text delta chunks and assembled content blocks.
 */
async function* streamAnthropicTurn({ apiKey, model, system, messages, tools, signal, fetchImpl }) {
  const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: 450,
      thinking: { type: 'disabled' },
      stream: true,
      system,
      messages,
      tools,
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  })

  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => '')
    throw new Error(`Anthropic HTTP ${res.status}: ${errText.slice(0, 180)}`)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const blocks = []
  let stopReason = 'end_turn'

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let nl
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload || payload === '[DONE]') continue

        let evt
        try {
          evt = JSON.parse(payload)
        } catch {
          continue
        }

        if (evt.type === 'content_block_start' && evt.content_block) {
          const idx = evt.index ?? blocks.length
          if (evt.content_block.type === 'text') {
            blocks[idx] = { type: 'text', text: evt.content_block.text || '' }
          } else if (evt.content_block.type === 'tool_use') {
            blocks[idx] = {
              type: 'tool_use',
              id: evt.content_block.id,
              name: evt.content_block.name,
              inputJson: '',
            }
          }
        } else if (evt.type === 'content_block_delta' && evt.delta) {
          const idx = evt.index ?? blocks.length - 1
          const blk = blocks[idx]
          if (evt.delta.type === 'text_delta' && typeof evt.delta.text === 'string' && evt.delta.text) {
            if (blk) blk.text += evt.delta.text
            yield { type: 'text', text: evt.delta.text }
          } else if (evt.delta.type === 'input_json_delta' && typeof evt.delta.partial_json === 'string') {
            if (blk) blk.inputJson += evt.delta.partial_json
          }
        } else if (evt.type === 'message_delta' && evt.delta?.stop_reason) {
          stopReason = evt.delta.stop_reason
        }
      }
    }
  } finally {
    reader.releaseLock()
  }

  const content = blocks.filter(Boolean).map((blk) => {
    if (blk.type === 'tool_use') {
      let input = {}
      try {
        input = blk.inputJson ? JSON.parse(blk.inputJson) : {}
      } catch {
        input = {}
      }
      return { type: 'tool_use', id: blk.id, name: blk.name, input }
    }
    return { type: 'text', text: blk.text }
  })

  yield { type: 'done', content, stopReason }
}

/**
 * Creates the streaming voice orchestrator backed by Reception API + Twilio SMS/handoff.
 */
export function createVoiceAgent({ config, reception, sendSms, telemetry, fetchImpl = fetch }) {
  const calls = new Map()
  let prewarmCache = { at: 0, shop: null, availability: new Map() }

  function getCallState(callSid) {
    let state = calls.get(callSid)
    if (!state) {
      state = { history: [], bookings: [], from: '', lang: 'en' }
      calls.set(callSid, state)
    }
    return state
  }

  async function ensureShopContext() {
    if (prewarmCache.shop && Date.now() - prewarmCache.at < 45_000) {
      return prewarmCache
    }
    const shop = await reception.getShop()
    const availability = new Map()
    const topServices = (shop.services || []).slice(0, 3)
    await Promise.all(topServices.map(async (svc) => {
      try {
        const res = await reception.getAvailability({ serviceId: svc.id, days: 2, partySize: 1 })
        if (res.shop?.timeZone && !shop.timeZone) shop.timeZone = res.shop.timeZone
        if (Array.isArray(res.slots)) availability.set(svc.id, res.slots)
      } catch {
        // Tool call can still fetch availability dynamically if preload fails.
      }
    }))
    prewarmCache = { at: Date.now(), shop, availability }
    return prewarmCache
  }

  async function executeTool(callSid, state, name, input) {
    if (name === 'check_availability') {
      const days = input.from ? Math.min(3, Math.max(1, Number(input.days ?? 1))) : Math.min(3, Math.max(1, Number(input.days ?? 2)))
      const res = await reception.getAvailability({
        serviceId: input.serviceId,
        from: input.from,
        days,
        partySize: Math.max(1, Number(input.partySize ?? 1)),
      })
      return { result: { slots: (res.slots || []).slice(0, 48), shopTimeZone: res.shop?.timeZone } }
    }

    if (name === 'create_booking') {
      const phone = (input.phone || state.from || '').trim() || '+15550100000'
      const res = await reception.createBooking({
        serviceId: input.serviceId,
        startsAt: input.startsAt,
        partySize: Math.max(1, Number(input.partySize ?? 1)),
        customerName: input.customerName || 'Guest',
        phone,
        locale: input.locale === 'vi' ? 'vi' : 'en',
        requestId: randomUUID(),
      })
      const booking = res.booking
      if (booking) {
        state.bookings.push(booking)
        telemetry?.recordBooking(callSid, 'create', booking)
        if (sendSms && state.from && !state.from.startsWith('client:')) {
          const smsText = `Lotus Spa Demo: booking confirmed for ${input.customerName || 'Guest'} at ${booking.startsAt}. Ref: ${booking.id.slice(0, 8)}.`
          const smsRes = await sendSms({ to: state.from, body: smsText })
          telemetry?.recordSms(callSid, smsRes.ok)
        }
      }
      return { result: { ok: true, booking } }
    }

    if (name === 'reschedule_booking') {
      const existing = state.bookings.find((b) => b.id === input.bookingId)
      const res = await reception.rescheduleBooking({
        bookingId: input.bookingId,
        startsAt: input.startsAt,
        expectedScheduleVersion: existing?.scheduleVersion,
      })
      if (res.booking) {
        if (existing) Object.assign(existing, res.booking)
        else state.bookings.push(res.booking)
        telemetry?.recordBooking(callSid, 'reschedule', res.booking)
      }
      return { result: { ok: true, booking: res.booking } }
    }

    if (name === 'cancel_booking') {
      const existing = state.bookings.find((b) => b.id === input.bookingId)
      const res = await reception.cancelBooking({
        bookingId: input.bookingId,
        expectedScheduleVersion: existing?.scheduleVersion,
      })
      if (res.booking) {
        if (existing) Object.assign(existing, res.booking)
        telemetry?.recordBooking(callSid, 'cancel', res.booking)
      }
      return { result: { ok: true, booking: res.booking } }
    }

    if (name === 'transfer_to_owner') {
      const handoffData = {
        reason: 'owner_handoff',
        detail: input.reason || 'caller_request',
        summary: input.summary || 'Caller requested a manager.',
        callerPhone: state.from || '',
        callSid,
      }
      return { result: { ok: true, transferring: true }, handoffData }
    }

    return { result: { error: `Unknown tool: ${name}` } }
  }

  return {
    prewarm() {
      return ensureShopContext().catch(() => undefined)
    },

    async onSetup(callSid, meta) {
      const state = getCallState(callSid)
      if (meta.from) state.from = meta.from
      await ensureShopContext().catch(() => undefined)
    },

    onEnd(callSid) {
      calls.delete(callSid)
    },

    async *generate({ callSid, sessionMeta, transcript, lang, signal, onTool }) {
      const state = getCallState(callSid)
      if (sessionMeta?.from && !state.from) state.from = sessionMeta.from
      if (lang && lang !== 'unknown') state.lang = lang

      if (!config.anthropicApiKey || config.mode === 'chat') {
        const res = await reception.sendChat({ callSid, message: transcript, language: state.lang.slice(0, 2) || 'en' })
        if (res?.reply) yield res.reply
        else if (res?.waitingForStaff) yield 'I have forwarded your message to our team. A staff member will assist you shortly.'
        return
      }

      const { shop, availability } = await ensureShopContext()
      const shopContext = formatShopContext(shop, availability)
      const system = buildSystemPrompt({
        shopContext,
        timeZone: shop.timeZone || 'Asia/Ho_Chi_Minh',
        callerPhone: state.from,
        detectedLang: state.lang,
        bookings: state.bookings,
      })

      state.history.push({ role: 'user', content: transcript })
      if (state.history.length > MAX_HISTORY_MESSAGES) {
        state.history = state.history.slice(-MAX_HISTORY_MESSAGES)
      }

      const turnMessages = [...state.history]
      let finalText = ''
      let pendingHandoff = null

      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        if (round > 0 && finalText && !/\s$/.test(finalText)) {
          finalText += ' '
          yield ' '
        }
        let roundDone = null
        for await (const evt of streamAnthropicTurn({
          apiKey: config.anthropicApiKey,
          model: config.voiceModel,
          system,
          messages: turnMessages,
          tools: VOICE_TOOLS,
          signal,
          fetchImpl,
        })) {
          if (signal.aborted) return
          if (evt.type === 'text') {
            finalText += evt.text
            yield evt.text
          } else if (evt.type === 'done') {
            roundDone = evt
          }
        }

        if (!roundDone) break
        turnMessages.push({ role: 'assistant', content: roundDone.content })

        const toolUses = roundDone.content.filter((b) => b.type === 'tool_use')
        if (roundDone.stopReason !== 'tool_use' || !toolUses.length) {
          break
        }

        const toolResults = []
        for (const tu of toolUses) {
          onTool?.(tu.name)
          try {
            const out = await executeTool(callSid, state, tu.name, tu.input || {})
            if (out.handoffData) pendingHandoff = out.handoffData
            toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: JSON.stringify(out.result) })
          } catch (error) {
            toolResults.push({
              type: 'tool_result',
              tool_use_id: tu.id,
              content: JSON.stringify({ error: error instanceof Error ? error.message : 'tool_failed' }),
            })
          }
        }
        turnMessages.push({ role: 'user', content: toolResults })
      }

      if (finalText.trim()) {
        state.history.push({ role: 'assistant', content: finalText.trim() })
      }
      if (pendingHandoff) {
        yield { type: 'handoff', handoffData: pendingHandoff }
      }
    },
  }
}
