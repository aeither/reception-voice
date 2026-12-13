/**
 * Manages a single Twilio ConversationRelay WebSocket lifecycle:
 * setup (initial + reconnect), prompt turns, barge-in interrupts, DTMF, and handoff.
 */
export function createRelaySession({ send, generate, onSetup, onEnd, telemetry }) {
  let callSid
  let activeTurn
  let sessionMeta = {}

  function abortActiveTurn() {
    if (!activeTurn) return false
    activeTurn.interrupted = true
    activeTurn.controller.abort()
    activeTurn = undefined
    return true
  }

  async function runTurn({ transcript, lang = 'unknown', via = 'prompt' }) {
    abortActiveTurn()
    const startedAt = performance.now()
    const controller = new AbortController()
    const turnState = { controller, interrupted: false }
    activeTurn = turnState

    let ttftMs = null
    let spoken = ''
    let handoffData = null
    const toolsUsed = []

    try {
      for await (const chunk of generate({
        callSid,
        sessionMeta,
        transcript,
        lang,
        via,
        signal: controller.signal,
        onTool: (name) => toolsUsed.push(name),
      })) {
        if (controller.signal.aborted) break
        if (chunk && typeof chunk === 'object' && chunk.type === 'handoff') {
          handoffData = chunk.handoffData ?? { reason: 'owner_handoff' }
          continue
        }
        if (typeof chunk === 'string' && chunk.length > 0) {
          if (ttftMs === null) ttftMs = Math.round(performance.now() - startedAt)
          spoken += chunk
          send({ type: 'text', token: chunk, last: false, interruptible: true })
        }
      }

      if (!controller.signal.aborted) {
        send({ type: 'text', token: '', last: true })
        if (handoffData) {
          telemetry?.recordHandoff(callSid, handoffData)
          send({ type: 'end', handoffData: JSON.stringify(handoffData) })
        }
      }
    } catch {
      if (!controller.signal.aborted) {
        telemetry?.recordError()
        const fallback = 'Sorry, I missed that for a moment. Could you please say it again?'
        if (ttftMs === null) ttftMs = Math.round(performance.now() - startedAt)
        spoken = fallback
        send({ type: 'text', token: fallback, last: true, interruptible: true })
      }
    } finally {
      const totalMs = Math.round(performance.now() - startedAt)
      telemetry?.recordTurn(callSid, {
        lang,
        userText: transcript,
        agentText: spoken,
        ttftMs,
        totalMs,
        interrupted: turnState.interrupted,
        tools: toolsUsed,
      })
      if (activeTurn === turnState) activeTurn = undefined
    }
  }

  return {
    close() {
      abortActiveTurn()
      if (callSid) {
        telemetry?.recordEnd(callSid)
        onEnd?.(callSid)
      }
    },

    async receive(event) {
      if (!event || typeof event !== 'object') return

      if (event.type === 'setup') {
        abortActiveTurn()
        callSid = typeof event.callSid === 'string' ? event.callSid : undefined
        sessionMeta = {
          callSid,
          sessionId: typeof event.sessionId === 'string' ? event.sessionId : '',
          from: typeof event.from === 'string' ? event.from : '',
          to: typeof event.to === 'string' ? event.to : '',
          direction: typeof event.direction === 'string' ? event.direction : 'inbound',
          connectionType: typeof event.connectionType === 'string' ? event.connectionType : 'initial',
          customParameters: event.customParameters && typeof event.customParameters === 'object' ? event.customParameters : {},
        }
        if (callSid) {
          telemetry?.recordSetup(callSid, sessionMeta)
          void onSetup?.(callSid, sessionMeta)
        }
        return
      }

      if (event.type === 'interrupt') {
        abortActiveTurn()
        return
      }

      if (event.type === 'error') {
        telemetry?.recordError()
        return
      }

      if (!callSid) return

      if (event.type === 'dtmf') {
        const digit = typeof event.digit === 'string' ? event.digit.trim() : ''
        if (digit === '0') {
          abortActiveTurn()
          const handoff = { reason: 'owner_handoff', via: 'dtmf_0', callSid, callerPhone: sessionMeta.from || '' }
          telemetry?.recordHandoff(callSid, handoff)
          send({ type: 'text', token: 'Connecting you with the spa manager now.', last: true, interruptible: false })
          send({ type: 'end', handoffData: JSON.stringify(handoff) })
        } else if (digit === '1') {
          await runTurn({
            transcript: 'Please summarize my appointment details clearly.',
            lang: 'en',
            via: 'dtmf_1',
          })
        }
        return
      }

      if (event.type !== 'prompt' || event.last !== true) return
      const transcript = typeof event.voicePrompt === 'string' ? event.voicePrompt.trim() : ''
      if (!transcript) return
      const lang = typeof event.lang === 'string' && event.lang ? event.lang : 'unknown'
      await runTurn({ transcript, lang, via: 'prompt' })
    },
  }
}
