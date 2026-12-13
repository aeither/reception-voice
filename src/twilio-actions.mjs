import twilio from 'twilio'

/**
 * Validates Twilio's X-Twilio-Signature header for HTTP webhooks and WebSocket upgrades.
 */
export function verifyTwilioSignature(authToken, signature, url, fields = {}) {
  if (!authToken || !signature) return false
  return Boolean(twilio.validateRequest(authToken, signature, url, fields))
}

/**
 * Generates TwiML connecting an inbound call to Twilio ConversationRelay with
 * automatic multilingual detection (Deepgram STT + ElevenLabs TTS), barge-in,
 * backchannel ignoring, echo filtering, and automatic WebSocket reconnect.
 */
export function buildConversationRelayTwiml({
  socketUrl,
  actionUrl,
  shopSlug,
  shopName = 'Lotus Spa',
  hints = '',
}) {
  const response = new twilio.twiml.VoiceResponse()
  const connect = response.connect({ action: actionUrl, method: 'POST' })
  const relay = connect.conversationRelay({
    url: socketUrl,
    welcomeGreeting: `Hello, thank you for calling ${shopName}. Speak in any language — how can I help you today?`,
    welcomeGreetingInterruptible: 'speech',
    language: 'multi',
    transcriptionProvider: 'Deepgram',
    ttsProvider: 'ElevenLabs',
    turnDetection: 'true',
    interruptible: 'speech',
    ignoreBackchannel: 'true',
    echoPromptFiltering: 'true',
    dtmfDetection: 'true',
    applicationReconnect: 'true',
    ...(hints ? { hints } : {}),
  })
  relay.parameter({ name: 'shopSlug', value: shopSlug })
  return response.toString()
}

/**
 * Handles Twilio's <Connect action="..."> callback when ConversationRelay ends.
 * Performs a warm <Dial> transfer if handoffData requested an owner handoff and a
 * transfer number is configured; otherwise delivers a polite closing message.
 */
export function buildConnectActionTwiml({ handoffDataRaw = '', ownerTransferNumber = '', shopName = 'Lotus Spa' }) {
  const response = new twilio.twiml.VoiceResponse()
  let parsed = null
  if (handoffDataRaw) {
    try {
      parsed = JSON.parse(handoffDataRaw)
    } catch {
      parsed = { reason: handoffDataRaw }
    }
  }

  if (parsed?.reason === 'owner_handoff' && ownerTransferNumber) {
    response.say('Connecting you with the spa manager now. One moment please.')
    response.dial(ownerTransferNumber)
    return response.toString()
  }

  if (parsed?.reason === 'owner_handoff') {
    response.say(`Thank you for calling ${shopName}. Our manager has received your request and will call you back shortly. Goodbye.`)
    response.hangup()
    return response.toString()
  }

  response.hangup()
  return response.toString()
}

function twilioBasicAuth(accountSid, authToken) {
  return 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64')
}

/**
 * Sends a booking confirmation SMS via Twilio Programmable Messaging REST API.
 */
export async function sendTwilioSms({ accountSid, authToken, from, to, body, fetchImpl = fetch }) {
  if (!accountSid || !authToken || !from || !to) {
    return { ok: false, error: 'twilio_sms_not_configured' }
  }
  try {
    const form = new URLSearchParams({ From: from, To: to, Body: body })
    const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: twilioBasicAuth(accountSid, authToken),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(8000),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      return { ok: false, status: res.status, errorCode: data.code ?? null, error: data.message || `HTTP ${res.status}` }
    }
    return { ok: true, sid: data.sid ?? null }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'sms_failed' }
  }
}

/**
 * Triggers an outbound call connected to our ConversationRelay webhook.
 */
export async function startTwilioCall({ accountSid, authToken, from, to, voiceUrl, fetchImpl = fetch }) {
  if (!accountSid || !authToken || !from || !to || !voiceUrl) {
    return { ok: false, error: 'twilio_call_not_configured' }
  }
  try {
    const form = new URLSearchParams({ From: from, To: to, Url: voiceUrl, Method: 'POST' })
    const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Calls.json`, {
      method: 'POST',
      headers: {
        Authorization: twilioBasicAuth(accountSid, authToken),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(8000),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      return { ok: false, status: res.status, errorCode: data.code ?? null, error: data.message || `HTTP ${res.status}` }
    }
    return { ok: true, callSid: data.sid ?? null, status: data.status ?? null }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'call_failed' }
  }
}
