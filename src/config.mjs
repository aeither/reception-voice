/**
 * Loads and validates runtime environment configuration for Reception Voice.
 */
export function loadConfig(env = process.env) {
  const publicOriginRaw = env.PUBLIC_ORIGIN?.trim()
  const receptionOriginRaw = env.RECEPTION_ORIGIN?.trim()
  const receptionShop = env.RECEPTION_SHOP?.trim()
  const twilioAuthToken = env.TWILIO_AUTH_TOKEN?.trim()

  if (!publicOriginRaw || !receptionOriginRaw || !receptionShop || !twilioAuthToken) {
    throw new Error('Set TWILIO_AUTH_TOKEN, PUBLIC_ORIGIN, RECEPTION_ORIGIN and RECEPTION_SHOP before starting.')
  }

  const publicOrigin = new URL(publicOriginRaw)
  if (publicOrigin.protocol !== 'https:') {
    throw new Error('PUBLIC_ORIGIN must use HTTPS.')
  }

  const receptionOrigin = new URL(receptionOriginRaw)
  const voiceUrl = new URL('/voice', publicOrigin)
  const connectActionUrl = new URL('/connect-action', publicOrigin)
  const socketUrl = new URL('/relay', publicOrigin)
  socketUrl.protocol = 'wss:'

  return {
    port: Number(env.PORT ?? 4120),
    publicOrigin,
    voiceUrl,
    connectActionUrl,
    socketUrl,
    twilioAccountSid: env.TWILIO_ACCOUNT_SID?.trim() || '',
    twilioAuthToken,
    twilioFromNumber: env.TWILIO_FROM_NUMBER?.trim() || '',
    ownerTransferNumber: env.OWNER_TRANSFER_NUMBER?.trim() || '',
    receptionOrigin: receptionOrigin.origin,
    receptionPublicOrigin: env.RECEPTION_PUBLIC_ORIGIN?.trim() || receptionOrigin.origin,
    receptionShop,
    receptionAgentKey: env.RECEPTION_AGENT_KEY?.trim() || '',
    receptionOwnerToken: env.RECEPTION_OWNER_TOKEN?.trim() || '',
    anthropicApiKey: env.ANTHROPIC_API_KEY?.trim() || '',
    voiceModel: env.VOICE_MODEL?.trim() || 'claude-haiku-5-5',
    mode: env.RECEPTION_MODE?.trim() === 'chat' ? 'chat' : 'stream',
    dataDir: env.DATA_DIR?.trim() || '',
    allowOutboundDemo: env.ALLOW_OUTBOUND_DEMO === 'true',
    outboundDemoPin: env.OUTBOUND_DEMO_PIN?.trim() || '',
  }
}
