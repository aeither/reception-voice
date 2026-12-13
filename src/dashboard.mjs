function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/**
 * Renders a public status, architecture, and live telemetry page for judges.
 */
export function renderDashboard({ config, metrics, shop }) {
  const { counters, latencyMs, recentCalls } = metrics
  const services = (shop?.services || []).map((s) =>
    `<li><strong>${escapeHtml(s.nameEn || s.name)}</strong> — ${s.durationMin} min · ${s.price.toLocaleString('en-US')} ${escapeHtml(shop.currency)}</li>`
  ).join('')

  const callsHtml = recentCalls.length
    ? recentCalls.map((c) => {
        const lastTurn = c.turns[c.turns.length - 1]
        return `<tr>
          <td><code>${escapeHtml(c.callSid.slice(0, 12))}...</code></td>
          <td>${escapeHtml(c.languages.join(', ') || 'auto')}</td>
          <td>${c.turns.length}</td>
          <td>${lastTurn?.ttftMs ?? '—'} ms</td>
          <td>${c.bookings.length}</td>
          <td>${c.interruptedTurns}</td>
          <td>${c.handoff ? 'Transferred' : c.endedAt ? 'Completed' : 'Active'}</td>
        </tr>`
      }).join('')
    : '<tr><td colspan="7" class="muted">No calls recorded yet in this process.</td></tr>'

  const phoneDisplay = config.twilioFromNumber
    ? `<code>${escapeHtml(config.twilioFromNumber)}</code>`
    : '<span class="muted">Pending Twilio number provisioning</span>'

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Reception Voice — Twilio ConversationRelay AI Agent</title>
  <style>
    :root { color-scheme: dark; --bg: #0b1016; --card: #121a24; --border: #233042; --fg: #e7eef7; --muted: #93a4ba; --accent: #f22f46; --ok: #2bd48f; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.5; }
    main { max-width: 980px; margin: 0 auto; padding: 32px 20px 64px; }
    h1 { margin: 0 0 6px; font-size: 1.9rem; }
    .sub { color: var(--muted); margin: 0 0 24px; }
    .pill { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 0.78rem; font-weight: 600; background: rgba(43,212,143,0.14); color: var(--ok); border: 1px solid rgba(43,212,143,0.35); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin: 20px 0; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
    .k { font-size: 0.78rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .v { font-size: 1.5rem; font-weight: 700; margin-top: 4px; }
    section { margin-top: 24px; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; }
    .muted { color: var(--muted); }
    code { background: #182331; padding: 2px 6px; border-radius: 6px; font-size: 0.85em; }
    a { color: #7cc4ff; }
    ul { margin: 8px 0 0; padding-left: 20px; }
  </style>
</head>
<body>
  <main>
    <span class="pill">Live · Twilio ConversationRelay + Reception</span>
    <h1>Reception Voice — Lotus Spa Demo</h1>
    <p class="sub">Real-time multilingual AI phone receptionist built for the Twilio Voice AI Hackathon (Track 1). Handles automatic language detection, barge-in interruptions, live slot checks, bookings, SMS receipts, and warm owner handoff.</p>

    <div class="grid">
      <div class="card"><div class="k">TTFT p50 / p95</div><div class="v">${latencyMs.ttftP50 ?? '—'} / ${latencyMs.ttftP95 ?? '—'} ms</div></div>
      <div class="card"><div class="k">Calls / Turns</div><div class="v">${counters.callsTotal} / ${counters.turnsTotal}</div></div>
      <div class="card"><div class="k">Bookings Created</div><div class="v">${counters.bookingsCreated}</div></div>
      <div class="card"><div class="k">Interruptions Handled</div><div class="v">${counters.interruptionsTotal}</div></div>
    </div>

    <section class="card">
      <h2 style="margin-top:0">Endpoints &amp; Telephony Stack</h2>
      <ul>
        <li><strong>Dial-in number:</strong> ${phoneDisplay}</li>
        <li><strong>TwiML webhook:</strong> <code>POST ${escapeHtml(config.voiceUrl.href)}</code> (Deepgram <code>multi</code> STT + ElevenLabs <code>multi</code> TTS + Twilio Turn Detection + Barge-in)</li>
        <li><strong>WebSocket relay:</strong> <code>${escapeHtml(config.socketUrl.href)}</code> (X-Twilio-Signature validated)</li>
        <li><strong>Booking backend:</strong> <a href="${escapeHtml(config.receptionPublicOrigin)}/s/${escapeHtml(config.receptionShop)}" target="_blank" rel="noreferrer">${escapeHtml(config.receptionPublicOrigin)}/s/${escapeHtml(config.receptionShop)}</a></li>
        <li><strong>Telemetry JSON:</strong> <a href="/metrics"><code>GET /metrics</code></a> · <strong>Health:</strong> <a href="/health"><code>GET /health</code></a></li>
      </ul>
    </section>

    <section class="card">
      <h2 style="margin-top:0">Synthetic Demo Spa Menu (${escapeHtml(shop?.name || config.receptionShop)})</h2>
      <ul>${services || '<li class="muted">Menu loads dynamically from Reception.</li>'}</ul>
    </section>

    <section class="card">
      <h2 style="margin-top:0">Recent Voice Sessions</h2>
      <table>
        <thead><tr><th>Call SID</th><th>Languages</th><th>Turns</th><th>Last TTFT</th><th>Bookings</th><th>Interrupts</th><th>Outcome</th></tr></thead>
        <tbody>${callsHtml}</tbody>
      </table>
    </section>
  </main>
</body>
</html>`
}
