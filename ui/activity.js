import { api, esc, icons, L } from './core.js'
import { toolBlock } from './files.js'

function labels() {
  return {
    execute: L(['command', 'commands'], ['comando', 'comandos']),
    edit: L(['edit', 'edits'], ['edición', 'ediciones']),
    read: L(['read', 'reads'], ['lectura', 'lecturas']),
    search: L(['search', 'searches'], ['búsqueda', 'búsquedas']),
    think: L(['thought', 'thoughts'], ['fase de razonamiento', 'fases de razonamiento']),
    other: L(['tool', 'tools'], ['herramienta', 'herramientas']),
  }
}

function kind(m) {
  if (m.role === 'thought') return 'think'
  if (/^(web_search|search_files|tool_search|session_search)\b/i.test(m.title)) return 'search'
  if (/^(web_extract|skill_view|skills_list|vision_analyze|browser_snapshot)\b/i.test(m.title)) return 'read'
  if (/^skill_manage\b/i.test(m.title)) return 'edit'
  if (/^(delegate_task|image_generate|text_to_speech|browser_\w+)\b/i.test(m.title)) return 'other'
  return ['execute', 'edit', 'read', 'search', 'think'].includes(m.kind) ? m.kind : 'other'
}

function counts(events, interactive = false) {
  const totals = new Map()
  for (const m of events) totals.set(kind(m), (totals.get(kind(m)) || 0) + 1)
  return Object.entries(labels())
    .filter(([key]) => totals.has(key))
    .map(([key, names]) => {
      const n = totals.get(key)
      const label = `${n} ${names[n === 1 ? 0 : 1]}`
      return interactive
        ? `<button type="button" data-kind="${key}" aria-expanded="false">${label}</button>`
        : label
    })
    .join(', ')
}

function activityName(name) {
  const names = new Map([
    ['process_manage', L('Process management', 'Gestión de procesos')],
    ['terminal', L('Terminal command', 'Comando de terminal')],
    ['read_file', L('File read', 'Lectura de archivo')],
    ['write_file', L('File write', 'Escritura de archivo')],
    ['search_files', L('File search', 'Búsqueda en archivos')],
    ['web_search', L('Web search', 'Búsqueda web')],
    ['delegate_task', L('Delegated task', 'Tarea delegada')],
  ])
  return names.get(name) || name
}

// Keep this disclosure mounted across state polls. It belongs to one prompt,
// and its optional history lookup must never block sending or stopping.
export function waitingDetails(line, chat, phase, context, list, refresh) {
  const turn = chat.messages.length - 1
  const sent = chat.messages[turn].time
  if (line.firstElementChild?.dataset.sent === String(sent)) return
  line.innerHTML = `<details data-sent="${esc(sent)}">
    <summary><span>${esc(phase)}</span> <time role="timer" aria-live="off"></time></summary>
    <div>${esc(context)}</div><div class="live-activity"></div>
  </details>`
  const details = line.firstElementChild
  const timer = details.querySelector('time')
  const status = details.querySelector('summary span')
  const activity = details.querySelector('.live-activity')
  const empty = L(
    'No activity reported yet. Some agents only report when they finish.',
    'Aún no hay actividad registrada. Algunos agentes solo informan al terminar.',
  )
  activity.textContent = empty
  let nextCheck = sent + 1000
  let latest = list.remoteTurns?.[turn]?.time === sent ? list.remoteTurns[turn] : null
  function showProgress() {
    const last = latest?.events.findLast((e) => e.title)
    const since = Math.max(0, Math.floor((Date.now() - (last?.time || sent)) / 1000))
    const age = since < 60 ? `${since} s` : `${Math.floor(since / 60)} min ${since % 60} s`
    if (last) {
      status.textContent = `${L('Last activity', 'Última actividad')}: ${activityName(last.title)} · ${last.time ? L(`${age} ago`, `hace ${age}`) + ' · ' : ''}Total`
    } else if (latest?.update) status.textContent = L('Progress received · Total', 'Avance recibido · Total')
    else if (since >= 30)
      status.textContent = L('No public updates yet · Total', 'Aún sin novedades públicas · Total')
  }
  line.tick = async () => {
    if (document.hidden || !details.isConnected) return
    const seconds = Math.max(0, Math.floor((Date.now() - sent) / 1000))
    timer.textContent = seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`
    showProgress()
    if (!refresh || Date.now() < nextCheck) return
    nextCheck = Infinity
    try {
      const expanded = !!list.querySelector(`.turn[data-remote="${turn}"][open]`)
      const result = (
        await api('proxyActivity', { id: chat.id, turn, liveTime: expanded ? sent : undefined })
      )[turn]
      if (!details.isConnected || (result && result.time !== sent)) return
      if (!result?.events.length && !result?.update) return
      activity.textContent = ''
      list.remoteTurns ??= {}
      const previous = list.remoteTurns[turn]
      if (
        previous?.time === sent &&
        (previous.events.length > result.events.length ||
          (previous.events.length === result.events.length && previous.update === result.update))
      )
        return
      latest = result
      showProgress()
      list.remoteTurns[turn] = { ...result, live: true, expanded }
      refresh()
    } catch {
      activity.textContent = L(
        'Could not check activity. Retrying…',
        'No se pudo consultar la actividad. Reintentando…',
      )
    } finally {
      nextCheck = Date.now() + 5000
    }
  }
  line.tick()
}

const text = (v) => (v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v, null, 2))
function contentText(parts) {
  return parts
    ?.map?.((part) => part.content?.text ?? part.text ?? (part.type === 'diff' ? text(part) : ''))
    .filter(Boolean)
    .join('\n')
}
const needsBlock = (value) => value.includes('\n') || value.length > 100
function row(m, phase) {
  const type = kind(m)
  const duration = Number.isFinite(m.duration) ? ` · ${m.duration.toFixed(1)} s` : ''
  if (type === 'think') {
    const time = m.time ? ` · ${new Date(m.time).toLocaleTimeString(document.documentElement.lang)}` : ''
    return `<div class="thought" data-step="think">${L('Reasoning phase', 'Fase de razonamiento')} ${phase}${time}${duration}</div>`
  }
  const status = {
    pending: L('Pending', 'Pendiente'),
    in_progress: L('In progress', 'En curso'),
    failed: L('Failed', 'Falló'),
  }[m.status]
  const title = m.title || labels()[type][0]
  const command = type === 'execute' && !/^(execute_code|process|process_manage)\b/.test(title)
  const start = contentText(m.startContent)
  const input = text(
    m.input ??
      m.rawInput?.command ??
      m.rawInput?.code ??
      m.rawInput ??
      (start ? start.replace(/^\$ /, '') : m.locations?.length ? m.locations : ''),
  )
  const raw = m.rawOutput
  const result = contentText(m.content) || text(raw?.output ?? raw ?? m.content)
  const output = text(m.output ?? (start === result ? '' : result))
  const shell = command && (input || title.replace(/^terminal(?::\s*|$)/, ''))
  const block = shell && needsBlock(shell)
  const programs = m.programs?.length ? `: ${m.programs.join(', ')}` : ''
  const heading = m.protected
    ? `→ ${title}${programs}`
    : block
      ? '→ terminal'
      : shell
        ? `$ ${shell}`
        : `→ ${title}`
  const code = m.exitCode ?? raw?.exit_code
  const exit = Number.isInteger(code) ? ` · ${L('exit', 'salida')} ${code}` : ''
  const header = `<div class="tool-title"><code>${esc(heading)}</code><span class="${m.status === 'failed' ? 'warning' : ''}">${status ? ` · ${status}` : ''}${exit}${duration}</span></div>`
  if (m.protected) {
    const reason =
      m.protected === 'file'
        ? L(
            'Input and output hidden: sensitive file referenced.',
            'Entrada y salida ocultas: se hace referencia a un archivo sensible.',
          )
        : L(
            'Input and output hidden: possible credentials.',
            'Entrada y salida ocultas: posibles credenciales.',
          )
    return `<div class="tool-step" data-step="${type}">${header}<div>${reason}</div></div>`
  }
  const args = !command && input && input !== title ? input : ''
  return `<div class="tool-step" data-step="${type}">${header}
    ${block ? toolBlock(shell, L('Command', 'Comando'), 'bash') : ''}
    ${args ? (needsBlock(args) ? toolBlock(args, L('Input', 'Entrada')) : `<pre class="tool-input">${esc(args)}</pre>`) : ''}
    ${output ? (needsBlock(output) ? toolBlock(output, L('Output', 'Salida')) : `<pre>${esc(output)}</pre>`) : ''}</div>`
}

function steps(events) {
  const html = []
  let phase = 0
  const exploring = (m) => ['read', 'search'].includes(kind(m))
  for (let i = 0; i < events.length;) {
    let end = i + 1
    if (exploring(events[i])) {
      while (end < events.length && exploring(events[end])) end++
      html.push(
        `<div class="explored">→ ${L('Explored', 'Exploración')}: ${counts(events.slice(i, end))}</div>`,
      )
    }
    for (; i < end; i++) html.push(row(events[i], kind(events[i]) === 'think' ? ++phase : 0))
  }
  return html.join('')
}

export function turnActivity(events, start, source, live = false) {
  const failed = events.filter((m) => m.status === 'failed').length
  const failures = failed
    ? ` <span class="warning">· ${failed} ${L('failed', failed === 1 ? 'fallo' : 'fallos')}</span>`
    : ''
  const lazy = source && events.some((m) => kind(m) !== 'think')
  const history =
    source === 'history'
      ? L('Hermes history', 'Historial de Hermes')
      : L('Remote history', 'Historial remoto')
  const recent = live ? events.filter((e) => e.title).slice(-3) : []
  return `<details class="turn" data-index="turn-${start}" ${lazy ? `data-remote="${start}"` : ''}>
    <summary title="${L('Toggle all activity', 'Mostrar u ocultar toda la actividad')}"><b>${L('Work', 'Trabajo')}</b> · ${counts(events, true)}${failures}</summary>
    ${source ? `<div class="turn-source">${history}</div>` : ''}
    <div class="turn-body">${lazy ? L('Loading activity…', 'Cargando actividad…') : steps(events)}</div>
  </details>${recent.length ? `<div class="last-tool">${L('Recent activity: ', 'Actividad reciente: ')}${recent.map((e) => esc(e.title)).join(' → ')}</div>` : ''}`
}

// A desktop turn can be re-rendered while expanded. Keep its request in
// this view only; never add tool output to the saved chat or draft.
export function bindActivity(list, id) {
  const requests = new WeakMap()
  const filters = new Map()
  function filter(target) {
    const selected = filters.get(target.dataset.index)
    for (const button of target.querySelectorAll('[data-kind]'))
      button.setAttribute('aria-expanded', target.open && (!selected || selected.has(button.dataset.kind)))
    for (const step of target.querySelectorAll('[data-step], .explored'))
      step.hidden = !!selected && !selected.has(step.dataset.step)
  }
  list.addEventListener('click', (event) => {
    const button = event.target.closest('.turn > summary button[data-kind]')
    if (!button) return
    event.preventDefault()
    const target = button.closest('.turn')
    const index = target.dataset.index
    const selected =
      filters.get(index) ||
      new Set(Array.from(target.querySelectorAll('[data-kind][aria-expanded="true"]'), (b) => b.dataset.kind))
    const key = button.dataset.kind
    if (!selected.delete(key)) selected.add(key)
    filters.set(index, selected)
    target.open = !!selected.size
    filter(target)
  })
  list.addEventListener(
    'toggle',
    async ({ target }) => {
      if (!target.matches('.turn')) return
      if (!target.open) filters.delete(target.dataset.index)
      filter(target)
      if (!target.open || !target.hasAttribute('data-remote')) return
      const turn = Number(target.dataset.remote)
      const summary = list.remoteTurns?.[turn]
      if (!summary) return
      const body = target.querySelector('.turn-body')
      try {
        if (!summary.expanded && !requests.has(summary))
          requests.set(
            summary,
            api('proxyActivity', { id, turn, liveTime: summary.live ? summary.time : undefined }),
          )
        const detail = summary.expanded ? summary : (await requests.get(summary))[turn]
        if (!target.isConnected || !target.open) return
        if (
          detail?.time !== summary.time ||
          detail.events.length < summary.events.length ||
          (!summary.live && detail.events.length !== summary.events.length)
        )
          throw Error()
        body.innerHTML = steps(detail.events)
      } catch {
        requests.delete(summary)
        body.innerHTML = `<p>${L('Details unavailable. Close and reopen to retry.', 'Detalle no disponible. Cierra y vuelve a abrir para reintentar.')}</p>${steps(summary.events)}`
      }
      filter(target)
      icons()
    },
    true,
  )
}

export function recoverActivity(c, list, refresh) {
  if (!c.sid || c.state === 'working' || c.pending.length) return
  const stamp = `${c.id}:${c.sid}:${c.messages.length}:${c.messages.at(-1)?.time}`
  if (list.activityStamp === stamp) return
  if (!c.messages.some((m, i) => m.role === 'user' && c.messages[i + 1]?.role === 'assistant')) return
  list.activityStamp = stamp
  api('proxyActivity', { id: c.id })
    .then((turns) => {
      if (!list.isConnected || list.activityStamp !== stamp || !Object.keys(turns).length) return
      list.remoteTurns = { ...list.remoteTurns, ...turns }
      refresh()
    })
    .catch(() => {
      // Missing proxy history must never prevent reading or sending messages.
    })
}
