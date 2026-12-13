import { createHash, randomBytes } from 'node:crypto'

const SHOP_CACHE_TTL_MS = 60_000

function hex24(input) {
  return createHash('sha256').update(input).digest('hex').slice(0, 24)
}

/**
 * HTTP client for Reception's hosted shop, availability, booking, and chat endpoints.
 */
export function createReceptionClient({ origin, slug, agentKey = '', ownerToken = '', fetchImpl = fetch }) {
  let cachedShop = null
  let cachedAt = 0

  function authHeaders() {
    return agentKey ? { Authorization: `Bearer ${agentKey}` } : {}
  }

  async function requestJson(path, { method = 'GET', body, headers = {}, timeoutMs = 10_000 } = {}) {
    const url = new URL(path, origin)
    const res = await fetchImpl(url, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      const err = new Error(data.error || `Reception HTTP ${res.status}`)
      err.status = res.status
      err.payload = data
      throw err
    }
    return data
  }

  return {
    async getShop({ force = false } = {}) {
      if (!force && cachedShop && Date.now() - cachedAt < SHOP_CACHE_TTL_MS) {
        return cachedShop
      }
      const shop = await requestJson(`/api/shops/shop?slug=${encodeURIComponent(slug)}`)
      if (ownerToken) {
        const managed = await requestJson(`/api/shops/manage?token=${encodeURIComponent(ownerToken)}`).catch(() => null)
        if (Array.isArray(managed?.knowledge)) {
          shop.facts = managed.knowledge.map((k) => k.text).filter(Boolean)
        }
      }
      cachedShop = shop
      cachedAt = Date.now()
      return shop
    },

    async getAvailability({ serviceId, from, days = 3, partySize = 1 }) {
      const qs = new URLSearchParams({
        service: serviceId,
        days: String(days),
        partySize: String(partySize),
        ...(from ? { from } : {}),
      })
      if (agentKey) {
        return requestJson(`/api/shops/agent-availability?${qs.toString()}`, { headers: authHeaders() })
      }
      qs.set('slug', slug)
      return requestJson(`/api/shops/shop-availability?${qs.toString()}`)
    },

    async createBooking({ serviceId, startsAt, partySize = 1, customerName, phone, locale = 'en', requestId }) {
      if (!agentKey) throw new Error('RECEPTION_AGENT_KEY required for agent-book')
      return requestJson('/api/shops/agent-book', {
        method: 'POST',
        headers: authHeaders(),
        body: { serviceId, startsAt, partySize, customerName, contactHandle: phone, contactChannel: 'phone', locale, requestId },
      })
    },

    async rescheduleBooking({ bookingId, startsAt, expectedScheduleVersion }) {
      if (!agentKey) throw new Error('RECEPTION_AGENT_KEY required for agent-reschedule')
      return requestJson('/api/shops/agent-reschedule', {
        method: 'POST',
        headers: authHeaders(),
        body: {
          bookingId,
          startsAt,
          ...(Number.isInteger(expectedScheduleVersion) ? { expectedScheduleVersion } : {}),
        },
      })
    },

    async cancelBooking({ bookingId, expectedScheduleVersion }) {
      if (!agentKey) throw new Error('RECEPTION_AGENT_KEY required for agent-cancel')
      return requestJson('/api/shops/agent-cancel', {
        method: 'POST',
        headers: authHeaders(),
        body: {
          bookingId,
          ...(Number.isInteger(expectedScheduleVersion) ? { expectedScheduleVersion } : {}),
        },
      })
    },

    /** Fallback or inbox-mirror call into Reception's /api/shops/chat (requires 24-hex IDs). */
    async sendChat({ callSid, message, language = 'en' }) {
      const supported = new Set(['en', 'vi', 'ru', 'ko', 'zh', 'th', 'id'])
      const body = {
        slug,
        clientId: hex24(`reception-phone:${callSid}`),
        requestId: randomBytes(12).toString('hex'),
        message,
        ...(supported.has(language) ? { language } : {}),
      }
      return requestJson('/api/shops/chat', { method: 'POST', body, timeoutMs: 15_000 })
    },
  }
}
