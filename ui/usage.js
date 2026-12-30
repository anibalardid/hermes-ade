import { $, api, btn, esc, form, format, icon, L } from './core.js'

const number = (n) => (Number.isFinite(n) ? n.toLocaleString(document.documentElement.lang) : '—')
const compact = (n) =>
  n.toLocaleString(document.documentElement.lang, { notation: 'compact', maximumFractionDigits: 1 })
const money = (n) =>
  Number.isFinite(n)
    ? n.toLocaleString(document.documentElement.lang, {
        style: 'currency',
        currency: 'USD',
        maximumFractionDigits: 4,
      })
    : '—'
const label = () => L('Usage and limits', 'Uso y límites')

// Hermes records uncached input, cache reads and cache writes separately.
// ACP totals already include cache; reasoning is part of the output.
function total(row) {
  if (Number.isFinite(row.total)) return row.total
  if (!Number.isFinite(row.input_tokens) || !Number.isFinite(row.output_tokens)) return null
  return row.input_tokens + row.output_tokens + (row.cache_read_tokens ?? 0) + (row.cache_write_tokens ?? 0)
}

function counters(c, data, live) {
  if (data?.session && (recorded(data.session) || data.session.actual_cost_usd != null)) return data.session
  if (live?.total)
    return {
      total: live.total,
      input_tokens: live.input,
      output_tokens: live.output,
      reasoning_tokens: live.reasoning,
      api_call_count: live.calls,
    }
  if (c.tokens?.totalTokens)
    return {
      total: c.tokens.totalTokens,
      input_tokens: c.tokens.inputTokens,
      output_tokens: c.tokens.outputTokens,
      cache_read_tokens: c.tokens.cachedReadTokens,
      cache_write_tokens: c.tokens.cachedWriteTokens,
      reasoning_tokens: c.tokens.thoughtTokens,
    }
  return c.messages.length ? {} : data?.session || {}
}

function summary(bar, c) {
  const row = counters(c, bar.data, bar.live)
  const count = total(row)
  const used = c.usage?.used ?? bar.live?.context_used
  const max = c.usage?.size || bar.live?.context_max
  const parts = [
    max && Number.isFinite(used) ? `${Math.round((100 * used) / max)}% ${L('context', 'contexto')}` : '',
    count ? `${compact(count)} tokens` : '',
    row.actual_cost_usd != null ? money(row.actual_cost_usd) : '',
  ].filter(Boolean)
  const button = $('[data-act=quotas]', bar)
  const text = parts.join(' · ')
  $('span', button).textContent = text ? `${L('Usage', 'Uso')} · ${text}` : label()
  button.title = text ? `${label()} · ${text}` : label()
  button.setAttribute('aria-label', button.title)
}

export function usageBar(bar, c, status) {
  bar.chat = c
  const tools = c.connected ? btn('toolReport', L('Tools', 'Herramientas'), 'wrench') : ''
  const html = `<span class="session-state">${status}</span>${tools}
    <button type="button" data-act="quotas">${icon('activity')}<span class="clip"></span></button>`
  if (bar._html !== html) bar.innerHTML = bar._html = html
  summary(bar, c)
  // One lightweight read when opening a saved chat or settling a turn, never per streamed token.
  if (!c.sid || !c.messages.length || c.state === 'working' || c.pending?.length || bar.stamp === c.updated)
    return
  bar.stamp = c.updated
  bar.live = null
  bar.data = null
  const request = (bar.request = api('sessionUsage', { id: c.id }))
  request
    .then((data) => {
      if (!bar.isConnected || bar.request !== request) return
      bar.data = data
      summary(bar, c)
    })
    .catch(() => {}) // The panel offers a manual refresh and explains missing data.
}

const line = (key, value) =>
  `<div class="usage-line"><span>${esc(key)}</span><strong>${esc(value)}</strong></div>`
const meter = (name, value) =>
  `<progress aria-label="${esc(name)}" value="${Math.min(100, Math.max(0, value))}" max="100"></progress>`
const hint = (text) => `<p class="muted">${esc(text)}</p>`

const recorded = (r) =>
  r && (total(r) || r.api_call_count || r.actual_cost_usd > 0 || r.estimated_cost_usd > 0)

function details(c, data, live) {
  const r = counters(c, data, live)
  const used = c.usage?.used ?? live?.context_used
  const max = c.usage?.size || live?.context_max
  const context = L('Context window', 'Ventana de contexto')
  const percent = max > 0 && Number.isFinite(used) ? (used * 100) / max : null
  const cost = r.actual_cost_usd ?? r.estimated_cost_usd
  const model = recorded(data?.session)
    ? [data.session.billing_provider, data.session.model].filter(Boolean).join(' · ')
    : live?.total && live.model
  const models = data?.models?.filter(recorded)
  const children = data?.children?.filter(recorded)
  const read = r.cache_read_tokens
  const prompt = r.input_tokens + read + (r.cache_write_tokens ?? 0)
  const hit = !r.total && prompt > 0 ? (100 * read) / prompt : live?.cache_hit_pct
  return `<div class="usage-model">${esc(model || c.profile)}</div>
    ${hint([c.profile, data?.source === 'proxy' ? L('Hermes proxy', 'Proxy de Hermes') : L('Project host', 'Equipo del proyecto')].join(' · '))}
    ${line(context, percent == null ? '—' : `${live?.estimated && !c.usage ? '≈ ' : ''}${number(used)} / ${number(max)} · ${number(Math.round(percent))}%`)}
    ${
      percent == null
        ? hint(L('Hermes did not report the current window.', 'Hermes no informó la ventana actual.'))
        : meter(context, percent) +
          hint(`${number(Math.max(0, max - used))} ${L('tokens remaining', 'tokens disponibles')}`)
    }
    <section class="usage-totals">
    ${line(L('Session tokens', 'Tokens de la sesión'), number(total(r)))}
    ${line(r.actual_cost_usd != null ? L('Spent', 'Gasto real') : L('Estimated cost', 'Costo estimado'), money(cost))}
    ${line(L('Input', 'Entrada'), number(r.input_tokens))}${line(L('Output', 'Salida'), number(r.output_tokens))}
    ${line(L('Cache read', 'Lectura de caché'), number(read) + (Number.isFinite(hit) ? ` · ${number(Math.round(hit))}%` : ''))}
    ${line(L('Cache write', 'Escritura de caché'), number(r.cache_write_tokens))}
    ${line(L('Reasoning tokens', 'Tokens de razonamiento'), number(r.reasoning_tokens))}
    ${line(L('API calls', 'Llamadas a la API'), number(r.api_call_count))}
    </section>
    ${data?.proxyUnavailable ? hint(L('Proxy unavailable. Only host counters are shown.', 'Proxy no disponible. Solo se muestran datos del equipo.')) : ''}
    ${hint(L('A dash means no data. Estimates may exclude subscription fees.', 'Una raya indica que falta el dato. Las estimaciones pueden excluir el costo de suscripciones.'))}
    ${models?.length ? `<h3>${L('Usage by model', 'Uso por modelo')}</h3>${models.map(usageRow).join('')}` : ''}
    ${line(L('Subagents', 'Subagentes'), number(children?.length))}
    ${children?.map(usageRow).join('') || ''}
    ${data?.partial ? hint(L('Only recent subagents are listed.', 'Solo se muestran los subagentes recientes.')) : ''}`
}

function usageRow(row) {
  const name =
    [row.billing_provider, row.model, row.task].filter(Boolean).join(' · ') ||
    L('Unknown model', 'Modelo sin identificar')
  const cost = row.actual_cost_usd ?? row.estimated_cost_usd
  return line(
    name,
    `${number(total(row))} tokens${cost == null ? '' : ' · ' + (row.actual_cost_usd == null ? '≈ ' : '') + money(cost)}`,
  )
}

function limits(data, providers) {
  const groups = new Map()
  const inventory = data?.source === 'proxy' ? data.providers || [] : providers || []
  for (const row of [data?.session, ...(data?.models || []), ...(data?.children || [])]) {
    if (!row?.model || !recorded(row)) continue
    const matches = inventory.filter(
      (p) => p.models.includes(row.model) || row.model.startsWith(`${p.slug}:`),
    )
    const slug = row.billing_provider || (new Set(matches.map((p) => p.slug)).size === 1 && matches[0].slug)
    if (!slug) continue
    const model = row.model.startsWith(`${slug}:`) ? row.model.slice(slug.length + 1) : row.model
    if (!groups.has(slug))
      groups.set(slug, { name: slug, models: new Set(), windows: new Map(), inferred: true })
    const group = groups.get(slug)
    if (row.billing_provider || row.model.startsWith(`${slug}:`)) group.inferred = false
    group.models.add(model)
    for (const p of inventory.filter((p) => p.slug === slug)) {
      group.name = p.name
      for (const w of p.windows) {
        if (w.reset && Date.parse(w.reset) <= Date.now()) continue
        if (w.model && w.model !== model) continue
        group.windows.set(`${w.account}:${w.label}`, w)
      }
    }
  }
  return Array.from(groups.values(), ({ name, models, windows, inferred }) => {
    const rows = Array.from(windows.values(), (w) => {
      const title = [w.account && `#${w.account}`, w.label || L('Account', 'Cuenta')]
        .filter(Boolean)
        .join(' · ')
      return (
        line(title, `${number(+w.remaining.toFixed(1))}% ${L('remaining', 'disponible')}`) +
        meter(title, w.remaining) +
        (w.reset && Number.isFinite(Date.parse(w.reset))
          ? hint(`${L('Resets', 'Se restablece')}: ${format(w.reset)}`)
          : '')
      )
    }).join('')
    const source = inferred
      ? hint(L('Matched by model ID in the catalog.', 'Coincidencia por ID de modelo en el catálogo.'))
      : ''
    return `<section class="provider">${line(name, [...models].join(', '))}${source}${rows || line(L('Remaining quota', 'Cuota disponible'), '—')}</section>`
  }).join('')
}

export function showUsage(c, bar, profile) {
  const el = form(
    label(),
    `<section class="usage-report"></section><footer>
    <small role="status"></small><button type="button">${icon('refresh-cw')}${L('Refresh', 'Actualizar')}</button></footer>`,
  )
  const body = $('.usage-report', el),
    refresh = $('footer button', el),
    status = $('footer small', el)
  function draw() {
    const windows = limits(bar.data, bar.providers)
    body.innerHTML =
      details({ ...c, profile }, bar.data, bar.live) +
      (windows ? `<h3>${L('Provider limits', 'Límites del proveedor')}</h3>${windows}` : '')
    if (bar.isConnected) summary(bar, c)
  }
  async function load() {
    refresh.disabled = true
    status.textContent = L('Checking Hermes…', 'Consultando Hermes…')
    c = bar.chat
    const request = (bar.request = {})
    const results = await Promise.allSettled(
      ['sessionUsage', 'providerUsage'].map(async (op) => {
        const data = await api(op, { id: c.id, detail: true })
        if (!el.isConnected || bar.request !== request) return
        if (op === 'sessionUsage') bar.data = data
        else {
          bar.live = data.live
          bar.providers = data.providers
        }
        draw()
      }),
    )
    if (!el.isConnected) return
    refresh.disabled = false
    if (bar.request !== request) {
      status.textContent = L('Session changed. Refresh to update.', 'La sesión cambió. Pulsa Actualizar.')
      return
    }
    if (results[0].status === 'rejected') bar.data = null
    if (results[1].status === 'rejected') bar.providers = bar.live = null
    if (results.some((r) => r.status === 'rejected')) draw()
    status.textContent =
      !bar.data?.session ||
      !bar.providers?.length ||
      bar.data.proxyUnavailable ||
      (bar.data.source === 'proxy' && !bar.data.providers)
        ? L('Some data is unavailable.', 'Faltan datos de Hermes.')
        : `${L('Updated', 'Actualizado')} · ${new Date().toLocaleTimeString(document.documentElement.lang)}`
  }
  draw()
  refresh.onclick = load
  load()
}
