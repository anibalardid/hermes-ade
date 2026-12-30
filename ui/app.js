import {
  $,
  $$,
  api,
  esc,
  icons,
  icon,
  btn,
  copyField,
  wireCopy,
  input,
  literal,
  select,
  options,
  form,
  modal,
  back,
  L,
  language,
  format,
  uid,
  safe,
  notice,
  confirmAction,
  filtered,
  hasKey,
  pair,
  installHelp,
} from './core.js'
import { terminal, startShell, detach, leaves, replacePane, terminalFont } from './terminal.js'
import { editor, files, markdown, toolBlock } from './files.js'
import { browser } from './browser.js'
import { applyTheme, setupThemes, themePicker } from './themes.js'
import { deviceFields, setupDevices, updateDevices } from './devices.js'
import { git, showDiff } from './git.js'
import { composer } from './composer.js'
import { discardSettledAnswers, isQuestion, showQuestion } from './clarify.js'
import { dictation } from './dictation.js'
import { usageBar, showUsage } from './usage.js'
import { bindActivity, recoverActivity, turnActivity, waitingDetails } from './activity.js'
import { setupProfiles, profileName, profileOptions, loadProfileNames } from './profiles.js'
import { loadBranches, projectTree, setCollapsed } from './projects.js'
import './style.css'

const view = $('#view'),
  left = $('#projects'),
  right = $('#inspector'),
  workspace = $('#workspace')
const small = matchMedia('(max-width: 820px)')
let state,
  layout,
  drawer = '',
  activity = false,
  filters = {},
  archived = false,
  historyQuery = ''
const historyFilters = { from: '', to: '', order: 'desc' }
let pending = false,
  saving = false,
  conflict = false,
  saveTimer,
  fetching = false
const project = () => state?.projects[layout.project]
const space = (id = layout.project) => (layout.spaces[id] ??= { tabs: [], closed: [] })
const current = () => project() && space().tabs.find((t) => t.id === space().active)
const chat = () => state.chats[current()?.chat]
const agentName = (c) => profileName(state.projects[c.project], c.profile)
const projects = () => {
  const order = new Map((layout.projectOrder || []).map((id, i) => [id, i]))
  return Object.values(state.projects)
    .filter((p) => !layout.removedWorktrees?.includes(p.id))
    .sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity))
}
const sessions = () =>
  Object.values(state.chats).sort(
    (a, b) =>
      Number(b.state === 'attention') - Number(a.state === 'attention') ||
      new Date(b.updated) - new Date(a.updated),
  )
const unread = (c) =>
  !c.archived &&
  c.state === 'completed' &&
  (!c.stopReason || c.stopReason === 'end_turn') &&
  c.updated > (layout.seen?.[c.id] || 0)
function markRead(c) {
  if (c && unread(c)) {
    layout.seen ??= {}
    layout.seen[c.id] = c.updated
    save()
  }
}
// A streaming turn changes updated on every chunk. Only a new prompt or
// state transition should light up a working tab again.
function signalKey(c) {
  if (c.state === 'working')
    return `working:${c.messages.findLast((m) => m.role === 'user')?.time ?? c.started}`
  if (c.state === 'attention') return `attention:${c.updated}:${c.pending[0]?.id ?? c.error}`
  return `completed:${c.updated}`
}
function indicator(c) {
  if (c.state === 'completed') return unread(c) ? 'completed' : 'idle'
  if (c.archived || c.state === 'idle') return 'idle'
  return layout.seenSignals?.[c.id] === signalKey(c) ? 'idle' : c.state
}
let readingSignal, readTimer
function visibleSignal() {
  if (
    !state ||
    activity ||
    modal.open ||
    document.hidden ||
    !document.hasFocus() ||
    (small.matches && drawer)
  )
    return
  const c = chat()
  if (c && indicator(c) !== 'idle') return `${c.id}:${signalKey(c)}`
}
function watchRead() {
  const signal = visibleSignal()
  if (readingSignal === signal) return
  clearTimeout(readTimer)
  readingSignal = signal
  if (!signal) return
  readTimer = setTimeout(() => {
    readingSignal = undefined
    if (visibleSignal() !== signal) return
    const c = chat()
    if (unread(c)) markRead(c)
    else {
      layout.seenSignals ??= {}
      layout.seenSignals[c.id] = signalKey(c)
      save()
    }
    sidebar()
    tabs()
    icons()
  }, 2000)
}
window.addEventListener('focus', watchRead)
window.addEventListener('blur', watchRead)
document.addEventListener('visibilitychange', watchRead)
new MutationObserver(watchRead).observe(modal, { attributes: true, attributeFilter: ['open'] })
const title = (c) => c?.title || L('New chat', 'Nuevo chat')
const sessionId = (c) => `ade:${c.id}`
const sessionSearch = (c) => esc(`${sessionId(c)} ${c.sid || ''}`)
const machine = (p) => p.host || L('This Mac', 'Este Mac')
const status = () => ({
  idle: L('Idle', 'Inactivo'),
  working: L('Working', 'En curso'),
  attention: L('Needs attention', 'Requiere atención'),
  completed: L('Completed', 'Finalizado'),
})
const types = () => ({
  chat: [L('Agent chat', 'Chat de agente'), 'bot'],
  terminal: ['Terminal', 'terminal'],
  file: [L('File', 'Archivo'), 'file'],
  browser: [L('Browser', 'Navegador'), 'globe'],
})
const panels = () => ({ files: L('Files', 'Archivos'), git: 'Git', history: L('History', 'Historial') })
const dot = (c, mode = c.state) => `<span class="dot ${esc(mode)}" title="${esc(status()[c.state])}"></span>`
const empty = (text) => `<p class="empty">${esc(text)}</p>`
const only = (action, label, glyph, value) => btn(action, label, glyph, value, 'only')

function save(delay = 0) {
  pending = true
  clearTimeout(saveTimer)
  saveTimer = setTimeout(flush, delay)
}
function flush() {
  if (!saving && pending && !conflict) saving = writeLayout()
  return saving
}
async function writeLayout() {
  try {
    while (pending) {
      pending = false
      // A state poll can replace the object while this write is in flight.
      const revision = await api('layout', { revision: state.revision, layout })
      state.revision = revision
    }
  } catch (e) {
    conflict = true
    const bar = document.createElement('div')
    bar.className = 'failure'
    bar.textContent =
      L(
        'Layout not saved. Copy any drafts before reloading. ',
        'Diseño sin guardar. Copia los borradores antes de recargar. ',
      ) + e.message
    bar.appendChild(document.createElement('button')).textContent = L('Reload', 'Recargar')
    $('button', bar).onclick = () => location.reload()
    document.body.append(bar)
  } finally {
    saving = false
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flush()
})
window.adeExit = async (action) => {
  const exit = () => window.ipc?.postMessage(`saved:${action}`)
  await flush()
  if (conflict)
    return confirmAction(
      L('Discard unsaved changes?', '¿Descartar cambios sin guardar?'),
      L(
        'The workspace could not be saved. Copy your drafts first.',
        'No se pudo guardar el espacio de trabajo. Copia antes tus borradores.',
      ),
      exit,
      L('Discard', 'Descartar'),
    )
  exit()
}

async function sync(force = false) {
  if (fetching && !force) return
  fetching = true
  try {
    const data = await api('state', force ? {} : { seq: state?.seq })
    if (!data) {
      if (chat() && $('.transcript')) reconnect(chat())
      return
    }
    if (data.seq < state?.seq) return
    const initial = !state
    const previousProject = project()
    const replace = initial || (!saving && !pending && !conflict && data.revision > state.revision)
    if (!replace) data.revision = state.revision
    const devicesChanged = JSON.stringify(state?.devices) !== JSON.stringify(data.devices)
    state = data
    discardSettledAnswers(state.chats)
    const prefs = $('form.settings', modal) || $('form', modal)?.parentForm
    if (devicesChanged && modal.open && prefs?.loadNetwork) {
      updateDevices(prefs, state, () => sync(true))
      if ($('#expires', modal)) back()
    }
    if (replace) {
      layout = { spaces: {}, keys: {}, panel: 'files', ...data.layout }
      language(layout.lang)
      applyTheme(layout.theme)
      if (initial && !layout.lang) {
        layout.lang = document.documentElement.lang
        save()
      }
      render()
    } else {
      if (previousProject?.name !== project()?.name) render()
      sidebar()
      tabs()
      if (activity) activityRows()
      else if (chat()) messages()
      if (layout.panel === 'history') historyRows()
      icons()
    }
    if (data.focus && data.chats[data.focus]) {
      modal.close()
      openChat(data.focus)
    }
  } finally {
    fetching = false
  }
}
function elapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`
}
function tickTurn() {
  const timer = $('.turn-card.working .turn-timer')
  if (!timer) return
  timer.textContent = elapsed(Date.now() - Number(timer.dataset.since))
}
async function boot() {
  try {
    await sync(true)
  } catch (e) {
    if (!hasKey() && location.protocol === 'https:') return pair(boot)
    if (location.protocol === 'https:' && !state) {
      view.innerHTML = `<article><h1>Hermes ADE</h1>
        <p>${L('Cannot reach the workspace. Check that your Mac is awake and Tailscale is connected.', 'No se pudo acceder al espacio de trabajo. Comprueba que el Mac esté activo y que Tailscale esté conectado.')}</p>
        <button class="primary">${L('Retry', 'Reintentar')}</button></article>`
      $('button', view).onclick = () => location.reload()
      return
    }
    throw e
  }
  const refresh = setInterval(async () => {
    $('#progress')?.tick?.()
    tickTurn()
    try {
      await sync()
      document.body.classList.remove('offline')
    } catch (e) {
      if (!hasKey()) {
        clearInterval(refresh)
        location.reload()
        return
      }
      if (!document.body.classList.contains('offline')) notice(e.message)
      document.body.classList.add('offline')
    }
  }, 800)
}
if (location.protocol === 'https:' && !window.ipc) {
  navigator.serviceWorker?.register('/sw.js').catch(() => {
    notice(L('Could not register the web app.', 'No se pudo registrar la aplicación web.'))
  })
  const viewport = window.visualViewport
  if (viewport && navigator.maxTouchPoints) {
    const fit = () => {
      if (viewport.scale !== 1) return
      workspace.style.height = `${viewport.height}px`
      workspace.style.top = `${viewport.offsetTop}px`
    }
    viewport.addEventListener('resize', fit)
    viewport.addEventListener('scroll', fit)
    fit()
  }
}
if (hasKey()) safe(boot)()
else pair(boot)

function geometry() {
  watchRead()
  workspace.style.setProperty('--left', `${layout.leftSize || 239}px`)
  workspace.style.setProperty('--right', `${layout.rightSize || 292}px`)
  for (const side of ['left', 'right'])
    workspace.classList.toggle('no-' + side, small.matches ? drawer !== side : !!layout[side + 'Hidden'])
}
small.onchange = () => {
  drawer = ''
  if (layout) geometry()
}
for (const side of ['left', 'right']) {
  const grip = $('#' + side + 'Grip')
  grip.onpointerdown = (e) => {
    grip.setPointerCapture(e.pointerId)
    grip.onpointermove = (ev) => {
      layout[side + 'Size'] = Math.round(
        Math.min(innerWidth * 0.35, Math.max(195, side === 'left' ? ev.clientX : innerWidth - ev.clientX)),
      )
      geometry()
    }
    grip.onlostpointercapture = () => {
      grip.onpointermove = null
      save()
    }
  }
}
function toggle(side) {
  if (small.matches) drawer = drawer === side ? '' : side
  else {
    layout[side + 'Hidden'] = !layout[side + 'Hidden']
    save()
  }
  geometry()
}
function reorder(id, target, after) {
  const from = state.projects[id],
    to = state.projects[target]
  if (!from || !to || id === target || from.parent !== to.parent || from.group !== to.group) return
  const rows = projects()
    .map((p) => p.id)
    .filter((key) => key !== id)
  rows.splice(rows.indexOf(target) + Number(after), 0, id)
  layout.projectOrder = rows
  save()
  sidebar()
  icons()
}
let dragging,
  trayStatus,
  pressingProject = false
function clearDrop() {
  for (const row of $$('[data-drop]', left)) delete row.dataset.drop
}
left.ondragstart = (e) => {
  // WebKit ends a drag without firing pointerup or pointercancel.
  pressingProject = false
  const row = e.target.closest('[data-project]')
  if (!row) return
  dragging = row.dataset.project
  e.dataTransfer.effectAllowed = 'move'
  e.dataTransfer.setData('text/plain', dragging)
}
left.ondragover = (e) => {
  clearDrop()
  const row = e.target.closest('[data-project]')
  const from = state.projects[dragging],
    to = state.projects[row?.dataset.project]
  if (!from || !to || from === to || from.parent !== to.parent || from.group !== to.group) return
  e.preventDefault()
  e.dataTransfer.dropEffect = 'move'
  const rect = row.getBoundingClientRect()
  row.dataset.drop = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}
left.ondrop = (e) => {
  if (!dragging) return
  e.preventDefault()
  const row = e.target.closest('[data-drop]')
  const id = dragging
  dragging = null
  if (row) reorder(id, row.dataset.project, row.dataset.drop === 'after')
  clearDrop()
}
left.ondragend = () => {
  dragging = null
  clearDrop()
  sidebar()
  icons()
}
left.onkeydown = (e) => {
  if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) return projectMenu(e)
  if (!e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key) || e.target.dataset.act !== 'project') return
  e.preventDefault()
  const p = state.projects[e.target.dataset.val]
  const siblings = projects().filter((item) => item.parent === p.parent && item.group === p.group)
  const down = e.key === 'ArrowDown'
  const target = siblings[siblings.indexOf(p) + (down ? 1 : -1)]
  if (target) {
    reorder(p.id, target.id, down)
    $(`[data-project="${p.id}"] .grow`, left).focus()
  }
}
function redrawProjects() {
  sidebar()
  icons()
}

// Replacing a pressed button before pointerup loses the click in WebKit.
left.addEventListener('pointerdown', () => (pressingProject = true))
function releaseProject() {
  if (!pressingProject) return
  pressingProject = false
  requestAnimationFrame(redrawProjects)
}
window.addEventListener('pointerup', releaseProject, true)
window.addEventListener('pointercancel', releaseProject, true)
window.addEventListener('blur', releaseProject)

function refreshBranches(p = project()) {
  if (p && state.projectBranches) loadBranches(p.parent || p.id, redrawProjects, true)
}

function toggleProjects(action, value) {
  const group = action === 'toggleGroup'
  const key = group ? 'collapsedGroups' : 'collapsedProjects'
  const expand = layout[key]?.includes(value)
  setCollapsed(layout, key, value, !expand)
  save()
  if (expand && !group) refreshBranches(state.projects[value])
  redrawProjects()
}

function sidebar() {
  if (dragging || pressingProject) return
  const chats = sessions().filter((c) => !c.archived && !layout.removedWorktrees?.includes(c.project))
  const count = chats.filter((c) => c.state === 'attention').length
  const busy = chats.filter((c) => c.state === 'working').length
  const summary = 'tray:' + JSON.stringify([count, chats.filter(unread).length, busy])
  if (trayStatus !== summary) {
    trayStatus = summary
    window.ipc?.postMessage(summary)
  }
  const summarize = (list) => {
    const modes = list.map(indicator)
    return ['attention', 'working', 'completed'].find((key) => modes.includes(key)) || 'idle'
  }
  const overall = summarize(chats)
  const glyphs = { idle: 'circle', working: 'clock', attention: 'circle-alert', completed: 'circle-check' }
  const groups = new Map()
  for (const p of Object.values(state.projects)) {
    if (p.parent) continue
    groups.set(p.group, [])
    if (
      state.projectBranches &&
      !layout.collapsedGroups?.includes(p.group) &&
      (!p.host || p.id === layout.project || p.id === project()?.parent)
    )
      loadBranches(p.id, redrawProjects)
  }
  const tree = projectTree({
    ordered: projects(),
    groups,
    layout,
    active: activity ? null : project(),
    modeFor: (id) =>
      summarize(chats.filter((c) => c.project === id || state.projects[c.project]?.parent === id)),
    status: status(),
    machine,
    desktop: state.desktop,
  })
  const html = `<header><img src="/hermes.svg" width="32" alt=""><strong>Hermes <span>ADE</span></strong>${only('left', L('Hide projects', 'Ocultar proyectos'), 'panel-left')}</header>
 <div class="rail">${btn('palette', L('Search', 'Buscar'), 'search')}<kbd>${esc(bindings().palette)}</kbd></div>
 <div class="rail ${activity ? 'active' : ''}" data-state="${overall}">${btn('activity', L('Agent Activity', 'Actividad de agentes'), overall === 'idle' || overall === 'working' ? 'activity' : glyphs[overall])}${count || busy ? `<b title="${esc(status()[overall])}">${count || busy}</b>` : ''}</div>
 <div class="rail">${btn('add', L('Add project', 'Agregar proyecto'), 'folder-plus')}</div>
 <section class="scroll project-tree">${tree}</section>
 <div class="rail bottom">${btn('settings', L('Settings', 'Ajustes'), 'settings')}<kbd>${esc(bindings().settings)}</kbd>${window.ipc ? only('reloadUI', L('Reload UI', 'Recargar interfaz'), 'refresh-cw') : ''}</div>`
  if (left.dataset.signature !== html) {
    window.ipc?.postMessage(bindings().settings === '⌘,' ? 'settings:default' : 'settings:custom')
    const pos = $('.scroll', left)?.scrollTop || 0
    const focus = left.contains(document.activeElement) ? document.activeElement.dataset : null
    left.innerHTML = html
    left.dataset.signature = html
    $('.scroll', left).scrollTop = pos
    if (focus?.act)
      $$('[data-act]', left)
        .find((b) => b.dataset.act === focus.act && b.dataset.val === focus.val)
        ?.focus({ preventScroll: true })
  }
}
function sessionDetails(c) {
  const el = form(
    L('Session IDs', 'Identificadores de sesión'),
    copyField(L('ADE session ID', 'ID de sesión de ADE'), sessionId(c)) +
      (c.sid ? copyField(L('Hermes session ID', 'ID de sesión de Hermes'), c.sid) : '') +
      `<small>${L('An ID identifies the conversation. Access still requires permission on the host.', 'El ID identifica la conversación. Para acceder hace falta permiso en el equipo.')}</small>`,
  )
  wireCopy(el)
  $('input', el).select()
}
function tabTitle(t) {
  return (
    t.label ||
    (t.chat ? title(state.chats[t.chat]) : t.path?.split('/').at(-1) || t.path || t.url || types()[t.type][0])
  )
}

function contextMenu(label, valid) {
  const menu = document.createElement('div')
  menu.className = 'context-menu'
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', label)
  function item(label, run, glyph, disabled = false) {
    const b = document.createElement('button')
    b.setAttribute('role', 'menuitem')
    b.disabled = disabled
    b.innerHTML = (glyph ? icon(glyph) : '') + esc(label)
    b.onclick = safe(() => {
      modal.close()
      if (valid()) return run()
    })
    menu.append(b)
    return b
  }
  const divider = () => menu.append(document.createElement('hr'))
  function show(event, anchor) {
    event.preventDefault()
    const rect = anchor.getBoundingClientRect()
    const pointer = event.type === 'contextmenu' && (event.clientX || event.clientY)
    const x = pointer ? event.clientX : rect.left
    const y = pointer ? event.clientY : rect.bottom
    modal.replaceChildren(menu)
    icons()
    modal.showModal()
    $('button', menu).focus()
    modal.style.setProperty('--menu-x', `${Math.max(6, Math.min(x, innerWidth - modal.offsetWidth - 6))}px`)
    modal.style.setProperty('--menu-y', `${Math.max(6, Math.min(y, innerHeight - modal.offsetHeight - 6))}px`)
  }
  menu.onkeydown = (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const items = $$('button:enabled', menu)
    const i = items.indexOf(document.activeElement)
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? -1 : i + (e.key === 'ArrowDown' ? 1 : -1)
    items.at(next % items.length).focus()
  }
  return { item, divider, show }
}
function tabMenu(event) {
  const row = event.target.closest('[data-tab]')
  const s = space()
  const tab = s.tabs.find((t) => t.id === row?.dataset.tab)
  if (!tab) return
  const other = s.tabs.filter((t) => t !== tab)
  const right = s.tabs.slice(s.tabs.indexOf(tab) + 1)
  const { item, divider, show } = contextMenu(tabTitle(tab), () => s === space() && s.tabs.includes(tab))
  item(L('Close tab', 'Cerrar pestaña'), () => closeTab(tab.id), 'x')
  if (tab.chat)
    item(L('Copy session ID', 'Copiar ID de sesión'), () => sessionDetails(state.chats[tab.chat]), 'copy')
  item(
    L('Rename tab', 'Cambiar título'),
    () => {
      if (tab.chat) return dispatch('rename', tab.chat)
      const el = form(
        L('Rename tab', 'Cambiar título'),
        input('title', L('Title', 'Título'), tabTitle(tab), 'maxlength="120"'),
        ({ title }) => {
          tab.label = title.trim()
          save()
          tabs()
          icons()
        },
      )
      el.elements.title.select()
    },
    'pencil',
  )
  divider()
  item(L('Close other tabs', 'Cerrar otras pestañas'), () => closeTabs(other), '', !other.length)
  item(
    L('Close tabs to the right', 'Cerrar pestañas a la derecha'),
    () => closeTabs(right),
    '',
    !right.length,
  )
  item(L('Close all tabs', 'Cerrar todas las pestañas'), () => closeTabs([...s.tabs]))
  divider()
  item(L('Reopen last closed tab', 'Reabrir última pestaña'), reopen, 'rotate-ccw', !s.closed.length)
  show(event, row)
}
modal.addEventListener('click', (e) => {
  if (e.target === modal && $('.context-menu', modal)) modal.close()
})
const openingRefs = new Set()
let selectedRef
async function openRef(id, name, worktree, dest, profile, createBranch = false) {
  const parent = state.projects[id]
  const key = JSON.stringify([id, worktree || dest])
  selectedRef = key
  if (openingRefs.has(key)) return
  openingRefs.add(key)
  try {
    const root = await api('openWorktree', { project: id, branch: name, worktree, dest, createBranch })
    if (worktree && selectedRef !== key) return
    const saved = Object.values(state.projects).find(
      (p) => p.host === parent.host && p.exe === parent.exe && p.root === root,
    )
    const target =
      saved ||
      (await api('add', {
        parent: id,
        name,
        root,
        profile: profile || parent.profile,
        worktree: true,
      }))
    state.projects[target.id] = target
    if (layout.removedWorktrees?.includes(target.id)) {
      layout.removedWorktrees = layout.removedWorktrees.filter((key) => key !== target.id)
      save()
    }
    if (selectedRef === key) go(target.id)
    else refreshBranches(parent)
    return target
  } catch (error) {
    refreshBranches(parent)
    throw error
  } finally {
    openingRefs.delete(key)
  }
}
async function copyRef(value) {
  try {
    await navigator.clipboard.writeText(value)
    notice(L('Copied', 'Copiado'), 1500)
  } catch {
    const el = form(L('Copy', 'Copiar'), copyField(L('Path', 'Ruta'), value))
    wireCopy(el)
    $('input', el).select()
  }
}
async function copySession(c) {
  try {
    await navigator.clipboard.writeText(sessionId(c))
    notice(L('Session ID copied', 'ID de sesión copiado'), 1800)
  } catch {
    sessionDetails(c)
  }
}
const tabBar = $('#tabs')
tabBar.oncontextmenu = tabMenu
tabBar.onkeydown = (e) => {
  if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) tabMenu(e)
}
let middleTab
tabBar.onmousedown = (e) => {
  if (e.button !== 1) return
  middleTab = e.target.closest('[data-tab]')?.dataset.tab
  if (middleTab) e.preventDefault()
}
tabBar.onmouseup = (e) => {
  if (e.button !== 1) return
  if (middleTab && middleTab === e.target.closest('[data-tab]')?.dataset.tab) closeTab(middleTab)
  middleTab = null
}
let draggedTab
function clearTabDrop() {
  for (const row of $$('[data-drop]', tabBar)) delete row.dataset.drop
}
tabBar.ondragstart = (e) => {
  const id = e.target.closest('[data-tab]')?.dataset.tab
  if (!id) return
  draggedTab = id
  e.dataTransfer.effectAllowed = 'move'
  e.dataTransfer.setData('text/plain', id)
}
tabBar.ondragover = (e) => {
  clearTabDrop()
  const row = e.target.closest('[data-tab]')
  if (!draggedTab || !row || row.dataset.tab === draggedTab) return
  e.preventDefault()
  e.dataTransfer.dropEffect = 'move'
  const rect = row.getBoundingClientRect()
  row.dataset.drop = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
}
tabBar.ondragend = () => {
  draggedTab = null
  clearTabDrop()
}
tabBar.ondrop = (e) => {
  if (!draggedTab) return
  e.preventDefault()
  const row = e.target.closest('[data-drop]')
  const list = space().tabs
  const from = list.findIndex((t) => t.id === draggedTab)
  const target = list.find((t) => t.id === row?.dataset.tab)
  const after = row?.dataset.drop === 'after'
  tabBar.ondragend()
  if (from < 0 || !target) return
  const [tab] = list.splice(from, 1)
  list.splice(list.indexOf(target) + Number(after), 0, tab)
  save()
  tabs()
  icons()
}
function tabs() {
  watchRead()
  if (draggedTab) return
  const p = project()
  const heading = p && !activity && current() ? 'h1' : 'strong'
  $('#header').innerHTML =
    `${only('left', L('Projects', 'Proyectos'), 'panel-left')}<${heading} class="clip">${esc(activity ? L('Agent Activity', 'Actividad de agentes') : p?.name || 'Hermes ADE')}</${heading}>
 ${p && !activity ? `<span class="path clip">${esc(p.root)}</span><small>${icon(p.host ? 'server' : 'laptop')}${esc(machine(p))}</small>` : ''}
 ${only('rightPanel', L('Inspector', 'Inspector'), 'panel-right')}`
  const nav = $('#tabs')
  nav.hidden = activity || !p
  if (nav.hidden) return
  const html =
    space()
      .tabs.map((t) => {
        const c = state.chats[t.chat],
          name = tabTitle(t)
        const diff = t.type === 'diff'
        const suffix = diff && t.staged ? L(' (staged)', ' (preparado)') : ''
        const copy = c ? only('copySession', L('Copy session ID', 'Copiar ID de sesión'), 'copy', c.id) : ''
        return `<div draggable="true" data-tab="${esc(t.id)}" class="tab ${t.id === space().active ? 'active' : ''}">${c ? dot(c, indicator(c)) : ''}${btn('tab', name + suffix, diff ? 'file-diff' : types()[t.type][1], t.id, 'grow')}${copy}${only('close', L('Close', 'Cerrar'), 'x', t.id)}</div>`
      })
      .join('') + only('choose', L('New tab', 'Nueva pestaña'), 'plus')
  if (nav._html !== html) {
    const pos = nav.scrollLeft
    nav.innerHTML = nav._html = html
    nav.scrollLeft = pos
  }
}
function revealActiveTab() {
  $('#tabs .active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
new ResizeObserver(revealActiveTab).observe($('#tabs'))
let closeBrowser
function render(keepTree = false) {
  stopReading()
  microphone?.cancel()
  microphone = null
  if (modal.open && $('.context-menu', modal)) modal.close()
  closeBrowser?.()
  closeBrowser = null
  detach()
  geometry()
  sidebar()
  tabs()
  if (!keepTree) inspector()
  const p = project(),
    t = current()
  view.className = ''
  view.innerHTML = ''
  if (activity) showActivity()
  else if (!p) {
    view.innerHTML = `<article class="welcome"><img src="/hermes.svg" alt="" width="88">
    <h1>${L('Welcome to Hermes ADE', 'Te damos la bienvenida a Hermes ADE')}</h1>
    <p>${L('Connect your Hermes profile to a folder on this Mac or an SSH host. Chats, terminals and files stay together in each project.', 'Conecta tu perfil de Hermes a una carpeta en este Mac o en un servidor SSH. Cada proyecto conserva sus chats, terminales y archivos.')}</p>
    <div>${state.desktop ? btn('configureHermes', L('Configure Hermes', 'Configurar Hermes'), 'settings') : ''}${btn('add', L('Add project', 'Agregar proyecto'), 'folder-plus', '', 'primary')}</div>
    <small>${dot({ state: 'completed' })}${L('Background service running', 'Servicio en segundo plano activo')}</small></article>`
  } else if (!t) {
    view.innerHTML = `<article><h1>${esc(p.name)}</h1><p>${esc(p.root)}</p>${choices()}</article>`
  } else if (t.type === 'chat') showChat()
  else if (t.type === 'terminal')
    terminal(view, t, p, save, layout, (id) => {
      if (leaves(t.tree).length === 1) return closeTab(t.id, true)
      return pane('closePane', id)
    })
  else if (t.type === 'file') editor(view, t, () => save(150), bindings().save)
  else if (t.type === 'diff') showDiff(view, t, state.fileSearch, save)
  else if (t.type === 'browser')
    closeBrowser = browser(view, t, () => {
      save()
      tabs()
      icons()
    })
  icons()
  revealActiveTab()
}
function go(id, tab, keepTree = false) {
  selectedRef = null
  const destination = state.projects[id]
  if (destination && (!tab || id !== layout.project)) {
    setCollapsed(layout, 'collapsedGroups', destination.group, false)
    setCollapsed(layout, 'collapsedProjects', destination.parent || id, false)
    refreshBranches(destination)
  }
  layout.project = id
  activity = false
  drawer = ''
  if (tab) {
    if (!space().tabs.some((t) => t.id === tab.id)) space().tabs.push(tab)
    space().active = tab.id
  }
  save()
  render(keepTree)
  if (destination && !tab) $('#projects [aria-current=true]')?.scrollIntoView({ block: 'nearest' })
}
function openTab(type, props = {}, pid = layout.project) {
  go(pid, { id: uid(), project: pid, type, ...props })
}
function showTerminal(tab) {
  if (layout.project === tab.project) return go(tab.project, tab)
  // A slow shell startup must not pull the user back to a previous checkout.
  const owner = space(tab.project)
  owner.tabs.push(tab)
  owner.active = tab.id
  save()
}
function openChat(id) {
  const c = state.chats[id]
  if (c.archived) {
    archived = true
    panel('history')
    notice(L('Restore the conversation first.', 'Primero restaura la conversación.'))
    return
  }
  const tab = layout.spaces[c.project]?.tabs.find((t) => t.chat === id)
  if (tab) go(c.project, tab)
  else {
    const closed = layout.spaces[c.project]?.closed
    const index = closed?.findIndex((t) => t.chat === id)
    if (index >= 0) go(c.project, closed.splice(index, 1)[0])
    else openTab('chat', { chat: id }, c.project)
  }
}
function closeTab(id = current()?.id, exited = false) {
  return closeTabs(
    space().tabs.filter((t) => t.id === id),
    exited,
  )
}
function closeTabs(targets, exited = false) {
  if (!targets.length) return
  const s = space()
  const dirty = (t) => t.type === 'file' && t.draft !== t.original
  const terminals = targets.filter((t) => t.tree)
  const close = () => {
    if (space() !== s || !targets.every((t) => s.tabs.includes(t))) return
    const index = s.tabs.findIndex((t) => t.id === s.active)
    for (const t of terminals)
      for (const n of leaves(t.tree)) api('stop', { id: n.id }).catch((e) => notice(e.message))
    s.closed = [...targets, ...s.closed].filter((t, i) => i < 12 || dirty(t) || (t.chat && t.draft))
    s.tabs = s.tabs.filter((t) => !targets.includes(t))
    if (!s.tabs.some((t) => t.id === s.active)) s.active = s.tabs[Math.min(s.tabs.length - 1, index)]?.id
    save()
    render()
  }
  if (!exited && (terminals.length || targets.some(dirty)))
    return confirmAction(
      targets.length === 1
        ? L('Close tab?', '¿Cerrar pestaña?')
        : L(`Close ${targets.length} tabs?`, `¿Cerrar ${targets.length} pestañas?`),
      [
        terminals.length &&
          L(
            `All shells in the selected terminal tabs (${terminals.length}) will stop.`,
            `Se detendrán las consolas de las pestañas de terminal seleccionadas (${terminals.length}).`,
          ),
        targets.some(dirty) &&
          L(
            'Unsaved edits will remain in the closed tabs. Reopen them to continue.',
            'Los cambios sin guardar se conservarán en las pestañas cerradas. Vuelve a abrirlas para continuar.',
          ),
      ]
        .filter(Boolean)
        .join(' '),
      close,
      L('Close', 'Cerrar'),
    )
  return close()
}
async function reopen() {
  const closed = space().closed
  const t = closed[0]
  if (!t) return
  if (t.tree) {
    const tree = await startShell(t.project)
    const index = closed.indexOf(t)
    if (index < 0 || space(t.project).closed !== closed) return api('stop', { id: tree.id })
    closed.splice(index, 1)
    t.tree = tree
    t.focus = t.tree.id
    return showTerminal(t)
  }
  closed.shift()
  if (t.chat && space().tabs.some((open) => open.chat === t.chat)) openChat(t.chat)
  else go(t.project, t)
}
async function pane(action, id) {
  const t = current()
  if (!t?.tree) return
  id = id || t.focus || leaves(t.tree)[0].id
  if (action === 'restartPane') {
    t.focus = id
    render()
    save()
    return
  }
  const split = ['right', 'down'].includes(action)
  const next = action === 'closePane' ? null : await startShell(t.project)
  if (!layout.spaces[t.project]?.tabs.includes(t) || !leaves(t.tree).some((n) => n.id === id)) {
    if (next) await api('stop', { id: next.id })
    return
  }
  if (!next && !t.tree.children) return closeTab(t.id, true)
  if (!split) api('stop', { id }).catch(() => {})
  t.tree = replacePane(t.tree, id, split ? { direction: action, children: [{ id }, next] } : next)
  if (next || t.focus === id) t.focus = next?.id || leaves(t.tree)[0].id
  render()
  save()
}

function pickDirectory(parent, host) {
  const root = parent.elements.root
  const title = L('Choose directory', 'Elegir directorio')
  if (!host && window.ipc) {
    window.addEventListener(
      'ade-directory',
      ({ detail }) => {
        if (parent.isConnected && detail) root.value = detail
        root.focus()
      },
      { once: true },
    )
    window.ipc.postMessage('folder:' + root.value)
    return
  }

  let current
  const el = form(
    title,
    `<small>${icon(host ? 'server' : 'laptop')}${esc(machine({ host }))}</small>
     <div class="bar"><button type="button" data-up aria-label="${L('Parent directory', 'Directorio superior')}">${icon('arrow-up')}</button><code></code></div>
     <div class="choices folders" aria-live="polite"></div>`,
    () => {
      root.value = current.path
    },
    L('Choose', 'Elegir'),
    parent,
  )
  const list = $('.folders', el),
    up = $('[data-up]', el),
    choose = $('[type=submit]', el)
  async function navigate(path) {
    up.disabled = choose.disabled = true
    $('output', el).textContent = ''
    $('code', el).textContent = path
    list.textContent = L('Loading directories…', 'Cargando directorios…')
    try {
      current = await api('directories', { host, root: path })
      list.innerHTML =
        current.folders
          .map((name, i) => `<button type="button" data-index="${i}">${icon('folder')}${esc(name)}</button>`)
          .join('') || empty(L('No subdirectories', 'Sin subdirectorios'))
      list.scrollTop = 0
      icons()
    } catch (e) {
      $('output', el).textContent = e.message
      if (!current && path !== '~') return navigate('~')
      list.innerHTML = current
        ? `<button type="button" data-index="back">${icon('arrow-left')}${L('Back', 'Volver')}</button>`
        : ''
      icons()
    }
    if (current) {
      $('code', el).textContent = current.path
      up.disabled = current.parent === current.path
      choose.disabled = false
    }
  }
  up.onclick = () => navigate(current.parent)
  list.onclick = (e) => {
    const index = e.target.closest('button')?.dataset.index
    if (index !== undefined)
      navigate(
        index === 'back' ? current.path : `${current.path.replace(/\/$/, '')}/${current.folders[index]}`,
      )
  }
  navigate(root.value || '~')
}

function groupField(current) {
  const names = [
    ...new Set(
      projects()
        .filter((p) => !p.parent)
        .map((p) => p.group),
    ),
  ]
  const label = L('Project group', 'Grupo de proyectos')
  if (!names.length) return input('group', label, L('Projects', 'Proyectos'))
  return (
    select('group', label, [...names, ['', L('+ New group…', '+ Nuevo grupo…')]], current) +
    input('newGroup', L('New group name', 'Nombre del nuevo grupo'), '', 'disabled')
  )
}
function setupGroup(el) {
  const { group, newGroup } = el.elements
  if (!newGroup) return
  const toggle = () => {
    newGroup.parentElement.hidden = newGroup.disabled = !!group.value
    newGroup.required = !group.value
    if (!group.value) newGroup.focus()
  }
  group.onchange = toggle
  toggle()
}
function addProject(group) {
  const installations = layout.installations || []
  const defaultInstall = installations[0]
  const fields =
    (group ? groupField(group) : '') +
    (installations.length
      ? select(
          'installation',
          L('Hermes installation', 'Instalación de Hermes'),
          [...installations.map((i, n) => [String(n), i.name]), ['custom', L('Custom', 'Personalizada')]],
          '0',
        )
      : '') +
    (group ? '' : groupField(project()?.group)) +
    input(
      'host',
      L('SSH destination (empty for this Mac)', 'Destino SSH (vacío para este Mac)'),
      defaultInstall?.host || '',
      'placeholder="user@host"',
    ) +
    input('exe', L('Hermes executable', 'Ejecutable de Hermes'), defaultInstall?.exe || 'hermes')
  const profileField = select(
    'profile',
    L('Profile', 'Perfil'),
    profileOptions(defaultInstall),
    defaultInstall?.profile,
  )
  const browse = state.desktop
  const el = form(
    L('Add project', 'Agregar proyecto'),
    fields +
      `<section class="profile-picker"><div class="field-row">${profileField}
        ${btn('discover', L('Load profiles', 'Cargar perfiles'), 'refresh-cw')}</div>
        <small role="status"></small></section>` +
      input('name', L('Name', 'Nombre')) +
      '<div class="field-row">' +
      input(
        'root',
        L('Absolute directory', 'Directorio absoluto'),
        '',
        'required placeholder="~/Projects/…"',
      ) +
      (browse ? btn('browseDirectory', L('Browse…', 'Explorar…'), 'folder') : '') +
      '</div>',
    async (q) => {
      const added = await api('add', { ...q, group: q.group || q.newGroup })
      state.projects[added.id] = added
      go(added.id)
    },
    L('Add', 'Agregar'),
  )
  setupGroup(el)
  if (browse) $('[data-act=browseDirectory]', el).onclick = () => pickDirectory(el, el.elements.host.value)
  const { host, exe, profile } = el.elements
  const load = $('[data-act=discover]', el),
    submit = $('[type=submit]', el)
  const status = $('.profile-picker small', el)
  let request = 0
  const reset = () => {
    request++
    load.disabled = false
    profile.disabled = submit.disabled = true
    profile.innerHTML = options([['', L('Select a profile', 'Selecciona un perfil')]])
    status.className = ''
    status.textContent = L('Load profiles for this installation.', 'Carga los perfiles de esta instalación.')
    $('output', el).textContent = ''
  }
  const discover = async () => {
    const id = ++request
    load.disabled = profile.disabled = submit.disabled = true
    status.className = ''
    status.textContent = L('Loading profiles…', 'Cargando perfiles…')
    $('output', el).textContent = ''
    try {
      const found = await api('profiles', { host: host.value, exe: exe.value })
      const { profiles } = found
      if (id !== request) return
      profile.innerHTML = options(profileOptions({ ...found, host: host.value }), profile.value)
      profile.disabled = submit.disabled = false
      status.className = 'added'
      status.textContent =
        profiles.length === 1
          ? L('1 profile loaded', '1 perfil cargado')
          : L(`${profiles.length} profiles loaded`, `${profiles.length} perfiles cargados`)
    } catch (e) {
      if (id !== request) return
      reset()
      status.className = 'warning'
      status.textContent = L('Could not load profiles: ', 'No se pudieron cargar los perfiles: ') + e.message
    } finally {
      if (id === request) load.disabled = false
    }
  }
  load.onclick = discover
  if (defaultInstall)
    el.elements.installation.onchange = (e) => {
      const chosen = installations[e.target.value]
      el.elements.host.value = chosen?.host || ''
      el.elements.exe.value = chosen?.exe || 'hermes'
      el.elements.profile.innerHTML = options(profileOptions(chosen), chosen?.profile)
      discover()
    }
  host.oninput = exe.oninput = reset
  discover()
}
const removeLabel = () => L('Remove worktree', 'Eliminar worktree')
function projectMenu(event) {
  const row = event.target.closest('.project, .root-ref, .git-ref')
  if (!row) return
  releaseProject()
  const open = $('[data-act=project], [data-act=openRef]', row)
  const ref = open.dataset.act === 'openRef' ? JSON.parse(open.dataset.val) : null
  const id = ref ? ref[0] : open.dataset.val
  const p = state.projects[id]
  if (!p) return
  const { item, divider, show } = contextMenu(ref ? ref[1] : p.name, () => !!state.projects[id])
  item(L('Open', 'Abrir'), () => (ref ? openRef(...ref) : go(id)), 'folder')
  item(L('Copy path', 'Copiar ruta'), () => copyRef(ref ? ref[2] : p.root), 'copy')
  if (!ref) {
    divider()
    if (!p.parent) item(L('New worktree', 'Nuevo worktree'), () => newChat(p, true), 'git-branch')
    item(L('Settings', 'Ajustes'), () => projectSettings(id), 'settings')
  }
  if (row.dataset.removal) {
    divider()
    item(removeLabel(), () => removeWorktree(...JSON.parse(row.dataset.removal)), 'trash-2').className =
      'removed'
  }
  show(event, event.target.closest('button') || row)
}
left.oncontextmenu = projectMenu
function removeWorktree(parent, { name, worktree, head }) {
  const p = state.projects[parent]
  const target = projects().find((item) => item.parent === parent && item.root === worktree)
  const el = form(
    L('Remove worktree?', '¿Eliminar worktree?'),
    `<strong>${esc(name)}</strong><small>${esc(machine(p))} · ${esc(worktree)}</small>
     <p>${L('Git will delete this directory. Your branches and chat history will be kept.', 'Git eliminará este directorio. Se conservarán las ramas y el historial de chats.')}</p>`,
    async () => {
      await flush()
      if (conflict) throw Error(L('Reload the workspace first.', 'Primero recarga el espacio de trabajo.'))
      try {
        await api('removeWorktree', { project: parent, branch: name, worktree, head, confirmed: true })
      } catch (e) {
        const reason = {
          "Close the worktree's terminals first": 'Cierra primero las terminales del worktree.',
          'Save file drafts first': 'Guarda primero los cambios en los archivos.',
          'Worktree has connected agents, pending requests or queued messages':
            'Hay agentes conectados, solicitudes pendientes o mensajes en cola en este worktree.',
          'Worktree changed. Refresh the project and try again.':
            'El worktree cambió. Actualiza el proyecto e inténtalo de nuevo.',
          'Worktree has changes, untracked or ignored files. Move or save them first.':
            'Hay cambios o archivos sin seguimiento o ignorados. Guárdalos fuera del worktree antes de eliminarlo.',
          'Create a branch for this detached commit before removing the worktree.':
            'Crea una rama para conservar este commit antes de eliminar el worktree.',
        }[e.message]
        throw Error(L(e.message, reason || e.message))
      } finally {
        refreshBranches(p)
      }
      // Keep the registration and drafts for a future checkout at the same path.
      if (target) {
        layout.removedWorktrees ??= []
        layout.removedWorktrees.push(target.id)
        if (layout.project === target.id) go(parent)
        else {
          save()
          sidebar()
          icons()
        }
        await flush()
      }
      notice(L('Worktree removed', 'Worktree eliminado'), 2000)
    },
    removeLabel(),
  )
  $('footer [data-act=dismiss]', el).focus()
}
async function projectSettings(id) {
  const p = state.projects[id]
  const el = form(
    L('Project settings', 'Ajustes del proyecto'),
    `<small>${esc(machine(p))} · ${esc(p.root)}</small>` +
      input('name', L('Name', 'Nombre'), p.name) +
      (p.parent ? '' : groupField(p.group)) +
      select('profile', L('Default profile', 'Perfil predeterminado'), profileOptions(p), p.profile),
    async (q) => {
      await api('projectSettings', { project: id, ...q, group: q.group || q.newGroup })
      await sync(true)
    },
  )
  setupGroup(el)
  const field = el.elements.profile
  try {
    const data = await api('profiles', { host: p.host, exe: p.exe })
    if (!el.isConnected || !modal.open) return
    const ids = [...new Set([...data.profiles, field.value])]
    field.innerHTML = options(profileOptions(p, ids), field.value)
  } catch {
    if (el.isConnected && modal.open)
      $('output', el).textContent = L(
        'Could not refresh profiles. Showing saved profiles.',
        'No se pudieron actualizar los perfiles. Se muestran los guardados.',
      )
  }
}
function permissionModes() {
  const modes = [['profile', L('Profile default', 'Predeterminado del perfil')]]
  if (state.desktop) modes.push(['yolo', 'YOLO'])
  return modes
}
const worktreePath = (p, branch) => `${p.root}-${branch.replaceAll('/', '-')}`
function newChat(p = project(), worktreeOnly = false) {
  if (!p) return addProject()
  const currentBranch = L('Current branch', 'Rama actual')
  const newTree = L('New worktree and branch', 'Nuevo worktree y rama')
  const el = form(
    worktreeOnly ? L('New worktree', 'Nuevo worktree') : L('Agent chat', 'Chat de agente'),
    `<p>${esc(machine(p))} · ${esc(p.root)}</p>` +
      (worktreeOnly
        ? ''
        : select(
            'target',
            L('Workspace', 'Espacio de trabajo'),
            [['current', currentBranch], ...(!p.parent ? [['new', newTree]] : [])],
            'current',
          )) +
      (p.parent
        ? ''
        : `<fieldset class="tree-fields">
        ${worktreeOnly ? select('existing', L('Branch', 'Rama'), [['', L('New branch', 'Nueva rama')]], '') : ''}
        ${input('branch', L('New branch', 'Nueva rama'))}
        ${input('root', L('New worktree directory', 'Directorio del nuevo worktree'))}
        <small>${L('Git will create a separate directory. The current checkout stays unchanged.', 'Git creará otro directorio. La carpeta actual quedará intacta.')}</small>
      </fieldset>`) +
      select('profile', L('Profile', 'Perfil'), profileOptions(p), p.profile) +
      (worktreeOnly ? '' : select('permission', L('Permissions', 'Permisos'), permissionModes(), 'profile')),
    async (q) => {
      if (q.existing) return openRef(p.id, q.existing, '', q.root, q.profile)
      const create = async () => {
        let target = p
        if (worktreeOnly || q.target === 'new') {
          if (
            layout.removedWorktrees?.some(
              (id) => state.projects[id]?.parent === p.id && state.projects[id].root === q.root,
            )
          ) {
            target = await openRef(p.id, q.branch, '', q.root, q.profile, true)
          } else {
            target = await api('add', {
              parent: p.id,
              profile: q.profile,
              branch: q.branch,
              name: q.branch,
              root: q.root,
            })
            state.projects[target.id] = target
            go(target.id)
          }
          if (worktreeOnly) return
          modal.close()
        }
        const id = await api('chat', {
          project: target.id,
          profile: q.profile,
          permission: q.permission,
          confirmed: q.permission === 'yolo',
        })
        await sync(true)
        openChat(id)
      }
      if (q.permission === 'yolo')
        confirmAction(
          'YOLO',
          L(
            'Hermes may execute commands and delete files without asking. This applies to this conversation.',
            'Hermes puede ejecutar comandos y eliminar archivos sin preguntar. Se aplica a esta conversación.',
          ),
          create,
          L('Enable YOLO', 'Activar YOLO'),
        )
      else await create()
    },
    worktreeOnly ? L('Create worktree', 'Crear worktree') : L('Start chat', 'Iniciar chat'),
  )
  const { target, branch, root, existing } = el.elements
  if (target) {
    api('branch', { project: p.id })
      .then((name) => {
        target.options[0].text = `${currentBranch} · ${name}`
      })
      .catch(() => {
        target.options[0].text = L('Current directory', 'Directorio actual')
      })
  }
  if (branch) {
    const fields = $('.tree-fields', el)
    const toggle = () => (fields.hidden = fields.disabled = target?.value === 'current')
    toggle()
    if (target) target.onchange = toggle
    let suggested = ''
    branch.oninput = () => {
      if (root.value !== suggested) return
      const name = existing?.value || branch.value
      suggested = name ? worktreePath(p, name) : ''
      root.value = suggested
    }
    if (existing) {
      existing.onchange = () => {
        branch.closest('label').hidden = branch.disabled = !!existing.value
        branch.oninput()
      }
      api('branches', { project: p.id })
        .then((rows) => {
          for (const row of rows) if (!row.worktree) existing.add(new Option(row.name, row.name))
        })
        .catch((e) => ($('output', el).textContent = e.message))
    }
  }
}
const sending = new Map()
const sendErrors = new Map()
const reconnecting = new Map()
// Only restore an existing session when its chat is on screen. The service
// verifies the profile and directory and serializes claims across clients.
async function reconnect(c) {
  if (layout.removedWorktrees?.includes(c.project)) return
  if (c.connected) {
    reconnecting.delete(c.id)
    return
  }
  if (!c.sid || c.archived || c.state === 'working' || c.pending.length || document.hidden) return
  if (c.error && !/^(Service interrupted|Hermes (ACP )?disconnected\b|Broken pipe)/.test(c.error)) return
  const retry = reconnecting.get(c.id) || { attempts: 0, next: 0 }
  if (Date.now() < retry.next) return
  retry.next = Infinity
  reconnecting.set(c.id, retry)
  if (c.error && c.phase)
    sendErrors.set(
      c.id,
      L(
        'Connection interrupted. Check the last message before sending again.',
        'Se interrumpió la conexión. Revisa el último mensaje antes de volver a enviarlo.',
      ),
    )
  try {
    await api('retry', { id: c.id })
  } catch (error) {
    if (error.message !== 'Already connected' && chat()?.id === c.id) notice(error.message)
  }
  // Recheck on successful state polls. Leave persistent failures to Reconnect.
  retry.next = Date.now() + [3000, 12000, Infinity][retry.attempts++]
  await sync(true).catch(() => {}) // Normal polling also observes the outcome.
}
// Direct commands belong to this window, outside model context and the queue.
const commandRuns = new Map()

function commandMode() {
  const enabled = current()?.draft?.startsWith('!')
  $('#commandMode').hidden = !enabled
  const queue = $('#controls [data-act=enqueue]')
  if (queue) queue.hidden = !!enabled || chat().pending.some(isQuestion)
  const button = $('#controls [data-act=send]')
  if (button) {
    button.title = enabled ? L('Run command', 'Ejecutar comando') : L('Send', 'Enviar')
    button.setAttribute('aria-label', button.title)
  }
}

let promptEditor, microphone
function showChat() {
  const t = current(),
    c = chat()
  view.innerHTML = `<div class="scroll transcript"></div>
  <div id="progress" role="status" aria-live="polite"></div>
  <div class="compose"><section id="requests"></section><section id="queue" aria-live="polite"></section>
  <section id="clarify"></section>
  <small id="commandMode" hidden>${icon('terminal')}${L('Run command', 'Ejecutar comando')} · ${esc(machine(project()))} · ${esc(project().root)}</small>
  <div class="prompt-editor" data-placeholder="${L('Message', 'Mensaje para')} ${esc(agentName(c))}…"></div>
 <footer id="controls">
   <div class="chat-settings"></div>
   <span id="voiceStatus" role="status"></span>
   <button type="button" id="dictate" class="only" aria-pressed="false" title="${L('Dictate message', 'Dictar mensaje')}" aria-label="${L('Dictate message', 'Dictar mensaje')}">${icon('mic')}</button>
   <div class="send-actions"></div>
 </footer></div><div id="usage"></div>`
  const editor = $('.prompt-editor')
  if (state.desktop)
    loadProfileNames(project(), () => {
      if (!editor.isConnected) return
      messages()
      icons()
    })
  microphone = dictation(editor, $('#dictate'), $('#voiceStatus'))
  bindActivity($('.transcript'), c.id)
  let history, index
  promptEditor = composer(editor, t.draft || '', (value) => {
    history = null
    t.draft = value
    commandMode()
    save(150)
  })
  editor.onkeydown = (e) => {
    const text = e.target
    if (e.isComposing || !text.matches('textarea')) return
    if (microphone.active && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
      microphone.cancel()
      return
    }
    const block = text.closest('.prompt-code')
    if (block) {
      if (e.key === 'Escape') {
        e.preventDefault()
        promptEditor.focus(block.nextElementSibling, 0)
        return
      }
      if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) return
    }
    if (
      ['ArrowUp', 'ArrowDown'].includes(e.key) &&
      !e.shiftKey &&
      !e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      text.selectionStart === text.selectionEnd
    ) {
      const up = e.key === 'ArrowUp'
      const remaining = up ? text.value.slice(0, text.selectionStart) : text.value.slice(text.selectionEnd)
      if (remaining.includes('\n')) return
      const fields = $$('textarea', editor)
      const adjacent = fields[fields.indexOf(text) + (up ? -1 : 1)]
      if (adjacent) {
        e.preventDefault()
        promptEditor.focus(adjacent, up ? adjacent.value.length : 0)
        return
      }
      if (!up && !history) return
      if (!history) {
        history = chat()
          .messages.filter((m) => m.role === 'user' && m.content)
          .map((m) => m.content)
        if (!history.length) {
          history = null
          return
        }
        index = history.push(t.draft || '') - 1
      }
      e.preventDefault()
      index = Math.max(0, Math.min(history.length - 1, index + (up ? -1 : 1)))
      t.draft = history[index]
      promptEditor.set(t.draft)
      commandMode()
      const field = up ? editor.firstElementChild : promptEditor.last()
      promptEditor.focus(field, up && t.draft.includes('\n') ? 0 : field.value.length)
      if (index === history.length - 1) history = null
      save(150)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !small.matches) {
      e.preventDefault()
      safe(send)()
    }
  }
  messages()
  if (!small.matches && !c.pending.some(isQuestion)) promptEditor.last().focus()
}
async function send(enqueue = false) {
  if (layout.removedWorktrees?.includes(layout.project)) return
  if (microphone?.active)
    return notice(L('Stop dictation before sending.', 'Detén el dictado antes de enviar.'))
  const t = current(),
    c = chat(),
    text = t.draft
  if (!text?.trim() || sending.has(c.id) || c.pending.some(isQuestion)) return
  const direct = text.startsWith('!')
  const command = direct ? text.slice(1).trimStart() : ''
  if (direct && !command) return notice(L('Enter a command after !', 'Escribe un comando después de !'))
  if (direct && enqueue)
    return notice(
      L('Run commands directly, outside the queue.', 'Ejecuta los comandos directamente, fuera de la cola.'),
    )
  if (direct && !window.ipc && !state.chatTools)
    return notice(
      L('Update the background service to run commands.', 'Actualiza el servicio para ejecutar comandos.'),
    )
  if (enqueue && !state.promptQueue) {
    notice(
      L(
        'Queue requires the new service. Finish active work before restarting it from Service.',
        'La cola requiere el servicio nuevo. Termina el trabajo activo antes de reiniciarlo desde Servicio.',
      ),
    )
    return
  }
  if (
    !c.connected ||
    (!enqueue &&
      (c.state === 'working' || c.pending.length || Object.keys(c.queued).length || c.outbox?.length))
  ) {
    notice(
      L(
        'Not sent. Your draft is saved until the agent is ready.',
        'Sin enviar. El borrador se conserva hasta que el agente esté listo.',
      ),
    )
    return
  }
  sending.set(c.id, direct || enqueue ? null : { index: c.messages.length, time: Date.now() })
  sendErrors.delete(c.id)
  messages()
  icons()
  try {
    if (direct) {
      const result = await api('runCommand', { id: c.id, command })
      const runs = commandRuns.get(c.id) || []
      runs.push({ after: c.messages.length, command, ...result })
      commandRuns.set(c.id, runs.slice(-30))
    } else await api(enqueue ? 'enqueue' : 'send', { id: c.id, text })
    if (t.draft === text) {
      t.draft = ''
      if (t === current() && $('#prompt')) {
        const focused = document.activeElement.closest('.prompt-editor')
        promptEditor.set('')
        if (focused) promptEditor.last().focus()
      }
      save()
    }
    await sync(true).catch((e) => notice(e.message))
  } catch (e) {
    sendErrors.set(
      c.id,
      direct
        ? L(
            'Command not confirmed. Check the session and its permissions before retrying.',
            'Ejecución sin confirmar. Comprueba la sesión y sus permisos antes de reintentar.',
          )
        : L('Send not confirmed: ', 'Envío sin confirmar: ') + e.message,
    )
    return
  } finally {
    sending.delete(c.id)
    messages()
    icons()
  }
}
function progress(c) {
  if (sending.has(c.id) && current().draft?.startsWith('!'))
    return L('Running command…', 'Ejecutando comando…')
  if (sending.has(c.id)) return L('Sending…', 'Enviando…')
  if (c.pending.some(isQuestion)) return L('Waiting for an answer', 'Esperando respuesta')
  if (c.pending.length) return L('Waiting for approval', 'Esperando aprobación')
  if (c.state !== 'working') return ''
  if (!c.connected) return L('Connecting to Hermes…', 'Conectando con Hermes…')
  if (c.phase === 'thinking') return L('Thinking…', 'Pensando…')
  if (c.phase === 'responding') return L('Writing a response…', 'Escribiendo una respuesta…')
  if (c.phase === 'tool') {
    for (let i = c.messages.length - 1; i >= 0; i--) {
      const m = c.messages[i]
      if (m.role === 'user') break
      if (m.role === 'tool' && !['completed', 'failed'].includes(m.status))
        return L('Using tool: ', 'Usando herramienta: ') + (m.title || m.kind || 'Hermes')
    }
    return L('Processing tool results…', 'Procesando resultados de herramientas…')
  }
  return L('Sent · Waiting for Hermes…', 'Enviado · Esperando a Hermes…')
}
function permissionLabel(c) {
  if (!c.connected || c.yolo == null) return L('Unconfirmed', 'Sin confirmar')
  return c.yolo ? 'YOLO' : L('Profile', 'Perfil')
}
let reading
function stopReading() {
  if (!reading) return
  reading.audio.pause()
  reading = null
}
async function readReply(index) {
  const c = chat()
  const previous = reading
  if (previous?.index === index && previous.blocked) {
    previous.blocked = false
    previous.play()
    messages()
    icons()
    return
  }
  stopReading()
  if (previous?.index === index) {
    messages()
    icons()
    return
  }
  const current = (reading = { index, audio: new Audio(), loading: true })
  const redraw = () => {
    messages()
    icons()
  }
  const finish = (error) => {
    if (reading !== current) return
    stopReading()
    redraw()
    if (error) notice(error)
  }
  const failure = L(
    'Could not play this reply. Check the profile’s voice settings and credentials.',
    'No se pudo reproducir la respuesta. Revisa la voz y las credenciales del perfil.',
  )
  redraw()
  try {
    const { clips, error } = await api('speak', { id: c.id, index, time: c.messages[index].time })
    if (reading !== current) return
    if (error === 'length')
      return finish(L('This reply exceeds 32,000 characters.', 'La respuesta supera los 32 000 caracteres.'))
    if (!clips?.length) return finish(failure)
    current.loading = false
    redraw()
    current.play = () =>
      current.audio.play().catch((error) => {
        if (reading !== current) return
        if (error.name !== 'NotAllowedError') return finish(failure)
        current.blocked = true
        redraw()
      })
    const next = () => {
      if (reading !== current) return
      if (!clips.length) return finish()
      current.audio.src = clips.shift()
      current.play()
    }
    current.audio.onended = next
    current.audio.onerror = () => finish(failure)
    next()
  } catch {
    finish(failure)
  }
}
function turnMetrics(prompt, remote) {
  const ms = prompt.durationMs ?? (remote?.time === prompt.time ? remote?.elapsedMs : null)
  if (!Number.isFinite(ms) || ms < 0) return ''
  const duration = ms < 1000 ? '<1 s' : elapsed(ms)
  const tokens = prompt.turnTokens
  const usage =
    Number.isSafeInteger(tokens) && tokens > 0
      ? ` · ${tokens.toLocaleString(document.documentElement.lang)} ${tokens === 1 ? 'token' : 'tokens'}`
      : ''
  const label = L('Response time', 'Tiempo de respuesta')
  return `<small class="turn-metrics">${label}: ${prompt.durationMs == null ? '≈ ' : ''}${esc(duration)}${usage}</small>`
}
function transcript(c, remoteTurns, fileNames) {
  const html = []
  const model = c.options?.find((o) => o.id === 'model')?.currentValue || c.models?.currentModelId
  const chip = model ? `<span class="turn-chip">${esc(model)}</span>` : ''
  function turnCard(start, time, working, body, status = '', controls = '') {
    const phase = working
      ? `<span class="turn-state turn-phase" role="status">${esc(progress(c))}</span><b class="turn-timer" role="timer" data-since="${esc(time)}"></b>`
      : `<span class="turn-state">${status}</span>`
    html.push(`<section class="turn-card${working ? ' working' : ''}" data-index="turn-${start}">
      <header class="turn-head"><span class="turn-dot"></span><b>${esc(agentName(c))}</b>${chip}<small>${format(time)}</small>${phase}${controls}</header>
      ${body}
    </section>`)
  }
  const ghost = '<div class="turn-ghost" aria-hidden="true"></div>'
  const runs = commandRuns.get(c.id) || []
  function showCommands(index) {
    for (const run of runs) {
      if (run.after !== index) continue
      const block = run.command.includes('\n') || run.command.length > 100
      html.push(`<section class="direct-command turn-body">
        <div class="tool-title"><code>${block ? '→ terminal' : `$ ${esc(run.command)}`}</code><span class="${run.code ? 'warning' : ''}"> · ${L('exit', 'salida')} ${esc(run.code)}</span></div>
        ${block ? toolBlock(run.command, L('Command', 'Comando'), 'bash') : ''}
        ${run.stdout ? `<pre>${esc(run.stdout)}</pre>` : ''}${run.stderr ? `<pre class="warning">${esc(run.stderr)}</pre>` : ''}
      </section>`)
    }
  }
  showCommands(0)
  for (let start = 0; start < c.messages.length;) {
    const events = [],
      reply = []
    let end = start,
      replied = -1
    while (end < c.messages.length && (end === start || c.messages[end].role !== 'user')) {
      const m = c.messages[end]
      if (m.role === 'tool' || m.role === 'thought') events.push(m)
      else if (m.role === 'image')
        reply.push(`<img alt="${L('Attachment', 'Adjunto')}" src="${esc(m.content)}">`)
      else {
        const user = m.role === 'user'
        const body = markdown(m.content, fileNames, project().root, user)
        if (user)
          html.push(
            `<section class="message user"><header><b>${esc(L('You', 'Tú'))}</b><small>${format(m.time)}</small>${only('copyMessage', L('Copy Markdown', 'Copiar Markdown'), 'copy', end)}</header>${body}</section>`,
          )
        else {
          if (replied < 0) replied = end
          reply.push(`<section class="message ${esc(m.role)}">${body}</section>`)
        }
      }
      end++
    }
    const remote = remoteTurns?.[start]
    if (
      remote?.live &&
      remote.time === c.messages[start].time &&
      remote.update &&
      c.state === 'working' &&
      end === c.messages.length &&
      !reply.length
    )
      reply.push(`<div class="agent-update">${esc(remote.update)}</div>`)
    let work = ''
    if (events.length) work = turnActivity(events, start)
    else if (remote?.events.length && remote.time === c.messages[start].time)
      work = turnActivity(
        remote.events,
        start,
        remote.source || 'proxy',
        remote.live && end === c.messages.length && c.phase === 'waiting',
      )
    else if (
      reply.length &&
      c.messages[start].role === 'user' &&
      /^\/(new|clear|reset)$/.test(c.messages[start].content.trim())
    )
      work = `<div class="turn">${L('Session reset command', 'Comando de reinicio de sesión')}</div>`
    else if (reply.length && (end < c.messages.length || c.state === 'completed' || c.state === 'idle'))
      work = `<div class="unreported">${L('Hermes sent no activity details for this reply.', 'Hermes no envió detalles de actividad para esta respuesta.')}
        ${c.connected && state.toolReport && c.messages[start].role === 'user' ? btn('toolReport', L('Check tools', 'Consultar herramientas'), '', start) : ''}</div>`
    const last = end === c.messages.length
    const working = last && c.state === 'working' && c.connected
    if (working || work || reply.length) {
      const turnState = last ? status()[c.state] : c.state === 'working' ? '' : status().completed
      const time = c.messages[working || replied < 0 ? start : replied].time
      const copy =
        replied < 0 ? '' : only('copyMessage', L('Copy Markdown', 'Copiar Markdown'), 'copy', replied)
      const playing = reading?.index === replied
      const blocked = playing && reading.blocked
      const playLabel = L('Play audio', 'Reproducir audio')
      const speaker =
        c.messages[replied]?.role === 'assistant' && !(last && c.state === 'working')
          ? only(
              'speak',
              blocked
                ? playLabel
                : playing
                  ? L('Stop reading', 'Detener lectura')
                  : L('Read aloud with the Hermes voice provider', 'Leer con el proveedor de voz de Hermes'),
              playing && !blocked ? 'square' : 'volume-2',
              replied,
            )
          : ''
      const idle = blocked
        ? playLabel
        : playing && reading.loading
          ? L('Preparing audio…', 'Preparando audio…')
          : esc(turnState)
      const content = reply.length
        ? `<div class="turn-content">${reply.join('')}${working ? '' : turnMetrics(c.messages[start], remote)}</div>`
        : working
          ? ghost
          : ''
      turnCard(start, time, working, work + content, idle, speaker + copy)
    }
    showCommands(end)
    start = end
  }
  // Show the same card while the send is in flight, without adding a message
  // to history. A state poll may receive the real turn before the POST returns.
  const pending = sending.get(c.id)
  if (pending?.index === c.messages.length && c.state !== 'working')
    turnCard(pending.index, pending.time, true, ghost)
  return html.join('')
}
function messages() {
  const c = chat(),
    list = $('.transcript')
  if (!c || !list) return
  reconnect(c)
  const editor = $('.prompt-editor')
  editor.dataset.placeholder = `${L('Message', 'Mensaje para')} ${agentName(c)}…`
  if (editor.childElementCount === 1) $('#prompt', editor).placeholder = editor.dataset.placeholder
  const bottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80
  const follow = bottom || !list.dataset.loaded
  const expanded = $$('details[open]', list).map((d) => d.dataset.index)
  const refreshActivity = () => {
    messages()
    icons()
  }
  const removed = layout.removedWorktrees?.includes(c.project)
  const canCheck = !removed && ((state.desktop && window.ipc) || state.chatTools)
  if (canCheck) recoverActivity(c, list, refreshActivity)
  // Refresh once per completed turn, never per streamed token or word.
  if (
    !removed &&
    state.fileSearch &&
    c.messages.length &&
    c.state !== 'working' &&
    list.indexed !== c.messages.length
  ) {
    const count = (list.indexed = c.messages.length)
    api('fileReferences', { id: c.id })
      .then((names) => {
        if (!list.isConnected || list.indexed !== count) return
        list.fileNames = new Set(names)
        messages()
        icons()
      })
      .catch(() => {}) // Explicit paths and links still work while the host is offline.
  }
  const html = transcript(c, list.remoteTurns, list.fileNames)
  const stamp = `${c.id}:${c.updated}:${html.length}:${agentName(c)}`
  if (list.dataset.stamp !== stamp || list._html !== html) {
    list.innerHTML =
      html || `<article>${icon('bot')}<h2>${esc(agentName(c))}</h2><p>${esc(project().root)}</p></article>`
    list._html = html
    tickTurn()
    list.dataset.stamp = stamp
    for (const d of $$('details', list)) d.open = expanded.includes(d.dataset.index)
    list.dataset.loaded = '1'
  }
  // The caller replaces icon placeholders after messages(), changing each turn's height in WebKit.
  if (follow)
    queueMicrotask(() => {
      list.scrollTop = list.scrollHeight
    })
  if (removed) {
    $('.compose').hidden = true
    $('#usage').textContent = L(
      'Worktree removed. Recreate it at the same path to resume.',
      'Worktree eliminado. Vuelve a crearlo en la misma ruta para continuar.',
    )
    return
  }
  const model = c.options?.find((o) => o.id === 'model')?.currentValue || c.models?.currentModelId
  const busy = c.state === 'working' || c.pending.length
  const queue = c.outbox || []
  const paused = c.queuePaused && queue.length
  const pendingChange = Object.keys(c.queued).length
  const resume = paused && c.connected && !busy && !pendingChange
  const queueHTML = queue.length
    ? `<header><strong>${paused ? L('Queue paused', 'Cola en pausa') : L('Queued', 'En cola')} · ${queue.length}</strong>
    ${resume ? btn('resumeQueue', L('Resume', 'Reanudar')) : ''}</header>
    <ol>${queue
      .map(
        (item) => `<li><span class="clip" title="${esc(item.text)}">${esc(item.text)}</span>
    ${only('dequeue', L('Remove from queue', 'Quitar de la cola'), 'x', item.id)}</li>`,
      )
      .join('')}</ol>`
    : ''
  const outbox = $('#queue')
  if (outbox._html !== queueHTML) outbox.innerHTML = outbox._html = queueHTML
  const line = $('#progress'),
    phase = progress(c)
  const asking = c.pending.some(isQuestion)
  line.hidden = !phase || asking
  if (
    c.connected &&
    c.state === 'working' &&
    c.phase === 'waiting' &&
    !sending.has(c.id) &&
    !c.pending.length &&
    c.messages.at(-1)?.role === 'user'
  ) {
    const context = [machine(project()), agentName(c), model].filter(Boolean).join(' · ')
    waitingDetails(line, c, phase, context, list, c.sid && canCheck && refreshActivity)
  } else {
    line.tick = null
    if (line.textContent !== phase) line.textContent = phase
  }
  $('#requests').innerHTML =
    (sendErrors.has(c.id) ? `<p role="alert">${esc(sendErrors.get(c.id))}</p>` : '') +
    (c.error ? `<p>${esc(c.error)}</p>` : '') +
    c.pending
      .map((r, i) =>
        isQuestion(r)
          ? ''
          : `<div><strong>${esc(r.params.toolCall.title)}</strong><pre>${esc(JSON.stringify(r.params.toolCall.rawInput || r.params.toolCall.content || '', null, 2))}</pre>${r.params.options.map((o, j) => btn('reply', o.name, '', `${i}:${j}`)).join('')}</div>`,
      )
      .join('')
  if (microphone?.active && asking) microphone.cancel()
  showQuestion($('#clarify'), c, (answer) => api('reply', answer).then(() => sync(true)))
  const modelName = esc(model || L('Profile model', 'Modelo del perfil'))
  const permission = `${commands().permissions[1]}: ${permissionLabel(c)}`
  const settingsHTML = `<button data-act="model" title="${modelName}" aria-label="${modelName}">${icon('bot')}<span class="clip">${modelName}</span>${icon('chevron-down')}</button>
    <button data-act="permissions" class="${c.connected && c.yolo ? 'warning' : ''}" title="${permission}" aria-label="${permission}">${icon('shield')}<span class="clip">${permissionLabel(c)}</span>${icon('chevron-down')}</button>`
  const settings = $('.chat-settings', view)
  if (settings._html !== settingsHTML) settings.innerHTML = settings._html = settingsHTML
  const actionsHTML = `${c.connected ? only('enqueue', L('Send to queue', 'Enviar en cola'), 'list-plus') : ''}
    ${!c.connected ? (busy ? '' : only('retry', L('Reconnect', 'Reconectar'), 'refresh-cw')) : busy ? only('cancel', L('Stop', 'Detener'), 'square') : only('send', L('Send', 'Enviar'), 'arrow-up')}`
  const actions = $('.send-actions', view)
  if (actions._html !== actionsHTML) actions.innerHTML = actions._html = actionsHTML
  const sendButton = $('[data-act=send]', view)
  if (sendButton) sendButton.disabled = sending.has(c.id) || !!pendingChange || !!queue.length
  const enqueueButton = $('[data-act=enqueue]', view)
  if (enqueueButton) enqueueButton.disabled = sending.has(c.id)
  commandMode()
  usageBar(
    $('#usage'),
    c,
    `${dot(c)}${esc(asking ? phase : status()[c.state])} · ${esc(agentName(c))}${pendingChange ? L(' · Change pending', ' · Cambio pendiente') : ''}`,
  )
}
async function toolReport(turn) {
  const { id, profile } = chat()
  const host = project().host
  const gateway = host ? `SSH · ${host}` : L('This Mac', 'Este Mac')
  const el = form(
    L('Hermes tools', 'Herramientas de Hermes'),
    `<section class="tool-report">
      <h3>${L('Gateway connection', 'Conexión al gateway')}</h3>
      <p>Gateway: ${esc(gateway)} · ${L('Profile', 'Perfil')}: ${esc(profileName(project(), profile))}</p>
      <p>${L(
        'If the gateway forwards messages to a remote agent, its provider, terminal and tools may differ. The proxy can omit tool calls.',
        'Si el gateway reenvía mensajes a un agente remoto, su proveedor, terminal y herramientas pueden ser distintos. El proxy puede omitir las llamadas a herramientas.',
      )}</p>
      <div></div></section>`,
  )
  const body = $('.tool-report > div', el)
  if (!state.toolReport) {
    body.textContent = L(
      'The running service cannot list tools. When your agents and terminals are idle, choose Service → Restart Background Service on the Mac.',
      'El servicio actual no puede listar herramientas. Cuando hayas terminado de usar los agentes y las terminales, elige Servicio → Reiniciar servicio en segundo plano en el Mac.',
    )
    return
  }
  body.textContent = L('Checking the session…', 'Consultando la sesión…')
  try {
    const { tools, catalog, servers, calls, provider, terminal } = await api('toolReport', {
      id,
      turn: turn ? Number(turn) : undefined,
    })
    const names = new Set(Object.values(tools).flat())
    const listed = new Set(Object.values(catalog || {}).flat())
    const available = (name) => {
      if (names.has(name)) return L('Direct', 'Directa')
      if (listed.has(name)) return L('In catalog', 'En el catálogo')
      return catalog ? L('Not listed', 'No figura en la sesión') : L('Unconfirmed', 'Sin confirmar')
    }
    const groups = (list) =>
      Object.entries(list)
        .map(([group, names]) => `<p><strong>${esc(group)}</strong><br>${esc(names.join(', '))}</p>`)
        .join('') || L('No tools listed', 'Sin herramientas listadas')
    const result =
      calls === null
        ? L(
            'Hermes could not match this reply to its history. Tool use is unconfirmed.',
            'No se pudo identificar esta respuesta en el historial de Hermes. El uso de herramientas queda sin confirmar.',
          )
        : calls.length
          ? calls.join(', ')
          : L(
              'Hermes has no tool calls recorded for this turn.',
              'Hermes no tiene llamadas a herramientas registradas para este turno.',
            )
    body.innerHTML = `${turn ? `<h3>${L('Recorded for this turn', 'Registro de este turno')}</h3><p>${esc(result)}</p>` : ''}
      <h3>${L('Gateway profile settings', 'Configuración del perfil del gateway')}</h3>
      <p>${[provider && `${L('Model provider', 'Proveedor del modelo')}: ${esc(provider)}`, terminal && `Terminal: ${esc(terminal)}`].filter(Boolean).join('<br>')}</p>
      <h3>${L('Profile web access', 'Acceso web del perfil')}</h3>
      <p>${L('Web search', 'Búsqueda web')} (web_search): ${available('web_search')}<br>${L('URL extraction', 'Lectura de URL')} (web_extract): ${available('web_extract')}</p>
      <h3>MCP</h3>${servers.map((s) => `<p>${esc([s.name, s.status, s.count].filter((v) => v != null).join(' · '))}</p>`).join('') || L('No servers listed', 'Sin servidores listados')}
      <h3>${L('Tools reported by the gateway', 'Herramientas que informa el gateway')}</h3>
      <p>${L('Availability does not confirm use in a reply.', 'La disponibilidad actual no confirma su uso en una respuesta.')}</p>
      <details><summary>${L('Direct tools', 'Herramientas directas')} (${names.size})</summary>${groups(tools)}</details>
      ${catalog ? `<details><summary>${L('Full catalog', 'Catálogo completo')} (${listed.size})</summary>${groups(catalog)}</details>` : `<p>${L('Full catalog unavailable.', 'Catálogo completo no disponible.')}</p>`}`
  } catch (e) {
    body.textContent =
      L('Could not check Hermes tools: ', 'No se pudieron consultar las herramientas de Hermes: ') + e.message
  }
}
function permissions() {
  const c = chat()
  if (!c) return
  const title = commands().permissions[1]
  if (!c.connected)
    return form(
      title,
      empty(
        L(
          'Connect to Hermes to check or change permissions.',
          'Conéctate a Hermes para consultar o cambiar los permisos.',
        ),
      ),
    )
  const el = form(
    title,
    `<p>${L('Current mode', 'Modo actual')}: <strong>${permissionLabel(c)}</strong> · ${esc(agentName(c))}</p>` +
      select(
        'permission',
        L('For this conversation', 'Para esta conversación'),
        permissionModes(),
        c.yolo && state.desktop ? 'yolo' : 'profile',
      ) +
      `<p id="permission-info"></p>`,
    async ({ permission }) => {
      const enabled = permission === 'yolo'
      mode.disabled = true
      try {
        await api('permission', { id: c.id, enabled, confirmed: enabled })
      } finally {
        mode.disabled = false
        await sync(true)
        $('strong', el).textContent = permissionLabel(state.chats[c.id])
      }
    },
  )
  const mode = el.elements.permission
  const update = () => {
    const enable = mode.value === 'yolo'
    const apply = $('[type=submit]', el)
    apply.disabled = state.chats[c.id].yolo === enable
    apply.textContent = enable ? L('Enable YOLO', 'Activar YOLO') : L('Use profile', 'Usar perfil')
    const info = $('#permission-info', el)
    info.className = enable ? 'warning' : 'muted'
    info.textContent = enable
      ? L(
          'Hermes may execute commands and delete files without asking in this chat.',
          'Hermes puede ejecutar comandos y borrar archivos sin preguntar en este chat.',
        )
      : L(
          'Disable session YOLO and follow the profile’s approval rules.',
          'Desactiva YOLO en esta sesión y aplica las reglas de aprobación del perfil.',
        )
  }
  mode.onchange = update
  update()
}
async function modelPicker() {
  const c = chat()
  if (!c) return
  const opts = (c.options || []).filter((o) => ['model', 'reasoning_effort'].includes(o.id))
  const model = opts.find((o) => o.id === 'model')
  let approval
  const el = form(
    L('Model and reasoning', 'Modelo y razonamiento'),
    (model ? select('provider', L('Provider', 'Proveedor'), []) : '') +
      opts
        .map((o) =>
          select(
            o.id,
            o.id === 'model' ? L('Model', 'Modelo') : L('Reasoning', 'Razonamiento'),
            o === model ? [] : o.options.map((v) => [v.value, v.name]),
            o.currentValue,
          ),
        )
        .join('') || empty(L('No options reported by Hermes.', 'Hermes no informó opciones.')),
    opts.length
      ? async (q) => {
          for (const o of opts) {
            if (q[o.id] === o.currentValue) continue
            if (
              o === model &&
              !state.liveModels &&
              window.ipc &&
              !o.options.some((v) => v.value === q.model)
            ) {
              if (c.state === 'working' || c.pending.length)
                throw Error(
                  L(
                    'Wait for the turn to finish before using a new provider.',
                    'Espera a que termine el turno para usar un proveedor nuevo.',
                  ),
                )
              const result = await api('sessionModel', { id: c.id, value: q.model, ...approval })
              if (result.confirm) {
                const { message, ...challenge } = result
                approval = challenge
                $('[type=submit]', el).textContent = L('Confirm switch', 'Confirmar cambio')
                throw Error(message)
              }
            } else await api('configure', { id: c.id, config: o.id, value: q[o.id] })
          }
          await sync(true)
        }
      : null,
  )
  if (!model) return
  const { provider, model: field } = el.elements
  const sessionsLabel = L('Session models', 'Modelos de la sesión')
  function populate(providers) {
    const selected = field.value || model.currentValue
    const groups = new Map(
      providers.map((p) => [
        p.slug,
        {
          name: p.name,
          models: p.models.map((m) => [`${p.slug}:${m}`, m]),
        },
      ]),
    )
    let active
    for (const [slug, group] of groups) if (group.models.some(([key]) => key === selected)) active = slug
    // ACP values use provider:model, but the model itself may contain colons.
    for (const { value, name } of model.options) {
      const split = value.indexOf(':')
      const slug = split > 0 ? value.slice(0, split) : ''
      if (providers.length && slug && (value !== selected || active !== undefined)) continue
      if (!groups.has(slug)) {
        const label = slug && name?.includes(' · ') ? name.split(' · ')[0] : slug
        groups.set(slug, { name: label || sessionsLabel, models: [] })
      }
      groups.get(slug).models.push([value, slug ? value.slice(split + 1) : name])
      if (value === selected) active = slug
    }
    if (selected && active === undefined) {
      if (!groups.has('')) groups.set('', { name: sessionsLabel, models: [] })
      groups.get('').models.push([selected, selected])
      active = ''
    }
    provider.innerHTML = options(
      [...groups].map(([id, group]) => [id, group.name]),
      active,
    )
    provider.onchange = () => {
      field.innerHTML = options(groups.get(provider.value)?.models || [], selected)
    }
    provider.onchange()
  }
  populate([])
  if (!c.connected) return
  el.onchange = () => {
    approval = undefined
    $('output', el).textContent = ''
    $('[type=submit]', el).textContent = L('Save', 'Guardar')
  }
  try {
    const result = await api('modelOptions', { id: c.id })
    if (!el.isConnected || !modal.open) return
    const providers = result.providers.filter((p) => p.models.length)
    if (!providers.length) throw Error()
    populate(providers)
  } catch {
    provider.title = L('Showing saved session models.', 'Se muestran los modelos guardados de la sesión.')
  }
}

function panel(name) {
  if (name === 'git') refreshBranches()
  layout.panel = name
  layout.rightHidden = false
  drawer = 'right'
  geometry()
  inspector()
  save()
}
function inspector() {
  right.innerHTML = `<header>${Object.entries(panels())
    .map(([key, label]) => btn(key, label, '', '', layout.panel === key ? 'active' : ''))
    .join(
      '',
    )}${only('rightPanel', L('Hide', 'Ocultar'), 'panel-right')}</header><section class="scroll" id="panel"></section>`
  const body = $('#panel')
  if (!project()) {
    body.innerHTML = empty(L('Select a project', 'Selecciona un proyecto'))
    return
  }
  if (layout.panel === 'history') {
    body.innerHTML = `<div class="bar"><input ${literal} id="historySearch" type="search" placeholder="${L('Search history', 'Buscar historial')}" value="${esc(historyQuery)}">${only('archived', L('Archived', 'Archivados'), 'archive')}${only('import', L('Import Hermes sessions', 'Importar sesiones de Hermes'), 'refresh-cw')}</div>
    <form id="historyFilters">
      ${input('from', L('From', 'Desde'), historyFilters.from, 'type="date"')}
      ${input('to', L('To', 'Hasta'), historyFilters.to, 'type="date"')}
      <div class="field-row">${select(
        'order',
        L('Last activity', 'Última actividad'),
        [
          ['desc', L('Newest first', 'Más recientes')],
          ['asc', L('Oldest first', 'Más antiguos')],
        ],
        historyFilters.order,
      )}
      <button type="reset">${L('Clear dates', 'Borrar fechas')}</button></div>
    </form><div id="historyRows"></div>`
    const dates = $('#historyFilters')
    dates.onsubmit = (e) => e.preventDefault()
    dates.oninput = () => {
      Object.assign(historyFilters, Object.fromEntries(new FormData(dates)))
      historyRows()
    }
    dates.onreset = (e) => {
      e.preventDefault()
      dates.elements.from.value = dates.elements.to.value = ''
      dates.oninput()
    }
    $('#historySearch').oninput = (e) => {
      historyQuery = e.target.value
      historyRows()
    }
    historyRows()
  } else {
    body.innerHTML = empty(L('Loading…', 'Cargando…'))
    const load =
      layout.panel === 'files'
        ? files(body, project(), space(), current()?.path, state.fileSearch, save)
        : git(body, project(), openDiff, refreshChanges, space(), save)
    load.catch((e) => (body.innerHTML = empty(e.message) + btn('refresh', L('Retry', 'Reintentar'))))
  }
  icons()
}
async function openFile(path) {
  const p = project()
  const existing = space().tabs.find((t) => t.type === 'file' && t.path === path)
  if (existing) return go(p.id, existing)
  const closed = space().closed
  const index = closed.findIndex((t) => t.type === 'file' && t.path === path && t.draft !== t.original)
  if (index >= 0) return go(p.id, closed.splice(index, 1)[0])
  const original = await api('read', { project: p.id, path })
  if (layout.project !== p.id) return
  openTab('file', { path, original, draft: original }, p.id)
}
async function openReference(path, webUrl) {
  const p = project()
  try {
    return await openFile(path)
  } catch (error) {
    if (!state.fileSearch || !/No such file or directory/.test(error.message)) throw error
  }
  const { matches, limited } = await api('files', { project: p.id, query: path })
  if (project()?.id !== p.id) return
  const paths = matches.filter((name) => name === path || name.endsWith('/' + path))
  if (!limited && paths.length === 1) return openFile(paths[0])
  if (!limited && !paths.length && webUrl) return dispatch('browser', webUrl)
  if (!limited && !paths.length)
    return notice(
      L(`File not found in this project: ${path}`, `Archivo no encontrado en este proyecto: ${path}`),
    )
  panel('files')
  const search = $('#panel .search')
  search.value = path
  search.oninput()
  search.focus()
}
function openDiff(path, staged) {
  const tab = space().tabs.find((t) => t.type === 'diff' && t.path === path && t.staged === staged)
  go(layout.project, tab || { id: uid(), project: layout.project, type: 'diff', path, staged }, true)
}
function lineDraft(line) {
  const t = current()
  const ref = `${t.path}:${line}`
  const chats = sessions().filter((c) => c.project === t.project && !c.archived)
  const label = L('Add line to chat draft', 'Añadir línea al borrador del chat')
  if (!chats.length) {
    const el = form(
      label,
      copyField(L('Line reference', 'Referencia de línea'), ref) +
        btn('chat', L('Start chat', 'Iniciar chat'), 'bot'),
    )
    return wireCopy(el)
  }
  form(
    label,
    `<code>${esc(ref)}</code>` +
      select(
        'id',
        L('Conversation', 'Conversación'),
        chats.map((c) => [c.id, `${title(c)} · ${agentName(c)}`]),
      ) +
      `<label>${L('Comment', 'Comentario')}<textarea name="note" rows="3" required></textarea></label>`,
    ({ id, note }) => {
      if (state.chats[id]?.project !== t.project || state.chats[id].archived)
        throw Error(L('Chat unavailable', 'Chat no disponible'))
      openChat(id)
      const tab = current()
      tab.draft = (tab.draft ? tab.draft + '\n\n' : '') + `${ref} — ${note.trim()}`
      promptEditor.set(tab.draft)
      promptEditor.last().focus()
      save(150)
    },
    L('Add to draft', 'Añadir al borrador'),
  )
}
function refreshChanges() {
  refreshBranches()
  inspector()
  if (!activity && current()?.type === 'diff') showDiff(view, current(), state.fileSearch, save)
  icons()
}
function related() {
  const p = project()
  return Object.values(state.projects).filter((x) => x.id === p.id || x.parent === p.id)
}
function historyRows() {
  const rows = $('#historyRows')
  if (!rows || !project()) return
  const ids = related().map((p) => p.id)
  const { from, to, order } = historyFilters
  const start = from ? +new Date(`${from}T00:00`) : -Infinity
  const end = to ? +new Date(`${to}T23:59:59.999`) : Infinity
  const stamp = (c) => +new Date(c.updated ?? c.started)
  const html = Object.values(state.chats)
    .filter((c) => ids.includes(c.project) && !!c.archived === archived)
    .filter((c) => (!from && !to) || (stamp(c) >= start && stamp(c) <= end))
    .sort((a, b) => (order === 'asc' ? 1 : -1) * (stamp(a) - stamp(b)))
    .map((c) => {
      const p = state.projects[c.project],
        open = layout.spaces[p.id]?.tabs.some((t) => t.chat === c.id)
      return `<div class="history" data-search="${esc(p.root)} ${sessionSearch(c)}">
   <div class="rail">${dot(c)}${btn('openChat', title(c), '', c.id, 'grow')}${only('rename', L('Rename', 'Renombrar'), 'pencil', c.id)}${only('archive', archived ? L('Restore', 'Restaurar') : L('Archive', 'Archivar'), archived ? 'rotate-ccw' : 'archive', c.id)}</div>
   <small>${esc(p.name)} · ${esc(agentName(c))} ${open ? L(' · Open', ' · Abierto') : ''}</small>
   <small>${L('Started', 'Inicio')}: ${format(c.started)}</small><small>${L('Last activity', 'Última actividad')}: ${format(c.updated)}</small></div>`
    })
    .join('')
  rows.innerHTML =
    `<h3>${archived ? L('Archived', 'Archivados') : L('Conversations', 'Conversaciones')}</h3>` +
    (html ||
      empty(
        start > end
          ? L(
              'The end date must be on or after the start date.',
              'La fecha final debe ser igual o posterior a la inicial.',
            )
          : L('No conversations', 'Sin conversaciones'),
      ))
  filtered(rows, historyQuery, '.history')
  icons()
}
async function importHistory() {
  for (const p of related())
    for (const profile of p.profiles) await api('history', { project: p.id, profile })
  await sync(true)
  notice(L('History updated', 'Historial actualizado'))
}
function showActivity() {
  const values = (key) => [
    ...new Set(projects().flatMap((p) => (key === 'host' ? [machine(p)] : p.profiles))),
  ]
  const filter = (key, label, rows) => select(key, label, [['', L('All', 'Todos')], ...rows], filters[key])
  view.innerHTML = `<div class="activity">
 <div class="bar"><h1>${L('Agent Activity', 'Actividad de agentes')}</h1>${only('exitActivity', L('Close', 'Cerrar'), 'x')}</div>
 <form id="filters">${input('query', L('Search', 'Buscar'), filters.query, 'type="search"')}${filter('state', L('Status', 'Estado'), Object.entries(status()))}${filter(
   'project',
   L('Project', 'Proyecto'),
   projects().map((p) => [p.id, p.name]),
 )}${filter('profile', L('Profile', 'Perfil'), profileOptions(project(), values('profile')))}${filter('host', L('Host', 'Servidor'), values('host'))}${btn('reset', L('Reset', 'Limpiar'), 'rotate-ccw')}</form>
 <div id="activityRows"></div></div>`
  $('#filters').onsubmit = (e) => e.preventDefault()
  $('#filters').oninput = (e) => {
    filters = Object.fromEntries(new FormData(e.currentTarget))
    activityRows()
  }
  activityRows()
}
function activityRows() {
  const rows = sessions()
    .filter((c) => !c.archived)
    .map((c) => {
      const p = state.projects[c.project]
      if (
        (filters.state && filters.state !== c.state) ||
        (filters.project && ![p.id, p.parent].includes(filters.project)) ||
        (filters.profile && filters.profile !== c.profile) ||
        (filters.host && filters.host !== machine(p))
      )
        return ''
      return `<button class="sessionRow" data-act="openChat" data-val="${esc(c.id)}" data-search="${sessionSearch(c)}"><span>${dot(c)}${esc(status()[c.state])}</span>
   <span><strong>${esc(title(c))}</strong><small>${esc(p.name)} · ${esc(p.root)}</small></span><span>${esc(agentName(c))}<small>${esc(machine(p))}</small></span><small>${format(c.updated)}</small></button>`
    })
    .join('')
  const list = $('#activityRows')
  list.innerHTML = rows
  filtered(list, filters.query || '')
  const count = $$('.sessionRow:not([hidden])', list).length
  const unit = count === 1 ? L('session', 'sesión') : L('sessions', 'sesiones')
  list.insertAdjacentHTML('afterbegin', `<h3>${count} ${unit}</h3>`)
  if (!count) list.innerHTML += empty(L('No matching sessions', 'Sin sesiones coincidentes'))
}
function installation(index) {
  const parent = $('form.settings', modal)
  const list = parent.installations
  const saved = list[index]
  const el = form(
    L('Configure Hermes', 'Configurar Hermes'),
    input(
      'name',
      L('Installation name', 'Nombre de la instalación'),
      saved?.name || (!list.length ? machine({}) : ''),
    ) +
      input(
        'host',
        L('SSH destination (empty for this Mac)', 'Destino SSH (vacío para este Mac)'),
        saved?.host || '',
        'placeholder="user@host"',
      ) +
      input('exe', L('Hermes executable', 'Ejecutable de Hermes'), saved?.exe || 'hermes') +
      select(
        'profile',
        L('Default profile', 'Perfil predeterminado'),
        profileOptions(saved),
        saved?.profile,
      ) +
      `<label class="check"><input name="preferred" type="checkbox" ${!list.length || index === 0 ? 'checked' : ''}>${L('Use for new projects', 'Usar en proyectos nuevos')}</label>` +
      `<div class="rail">${btn('validate', L('Validate configuration', 'Validar configuración'), 'refresh-cw')}${saved ? btn('removeInstallation', L('Remove', 'Quitar'), 'archive') : ''}</div>
    <section class="diagnostic" aria-live="polite"></section>
    <small>${L('Checks the executable, profiles and ACP on the selected host. No message is sent to a model.', 'Comprueba el ejecutable, los perfiles y ACP en el equipo seleccionado. No se envían mensajes al modelo.')}</small>`,
    async (q) => {
      if (!q.name.trim()) throw Error(L('Enter a name', 'Ingresa un nombre'))
      if (!verified) await check()
      if (!el.isConnected || !verified) return
      const entry = {
        name: q.name.trim(),
        host: q.host,
        exe: verified.exe,
        profile: el.elements.profile.value,
        profiles: verified.profiles,
        version: verified.version,
        model: verified.model,
      }
      if (saved) list.splice(index, 1)
      list.splice(q.preferred ? 0 : index || list.length, 0, entry)
      drawInstallations(parent)
    },
    L('Apply', 'Aplicar'),
  )
  let verified,
    attempt = 0
  const report = $('.diagnostic', el),
    validate = $('[data-act=validate]', el)
  const reset = () => {
    attempt++
    verified = null
    report.textContent = ''
    $('output', el).textContent = ''
    validate.disabled = false
  }
  for (const key of ['host', 'exe', 'profile']) el.elements[key].oninput = reset
  async function check() {
    reset()
    const current = attempt
    validate.disabled = true
    const q = Object.fromEntries(new FormData(el))
    report.textContent = L('Checking Hermes…', 'Comprobando Hermes…')
    try {
      const found = await api('profiles', q)
      if (current !== attempt)
        throw Error(
          L('Configuration changed. Validate again.', 'La configuración cambió. Vuelve a validarla.'),
        )
      el.elements.profile.innerHTML = options(profileOptions({ ...found, host: q.host }), q.profile)
      const result = await api('validate', {
        host: q.host,
        exe: found.exe,
        profile: el.elements.profile.value,
      })
      if (current !== attempt)
        throw Error(
          L('Configuration changed. Validate again.', 'La configuración cambió. Vuelve a validarla.'),
        )
      verified = result
      report.innerHTML = `<strong class="added">${icon('check')} ${L('ACP check passed', 'Verificación de ACP correcta')}</strong><small>${esc(result.version)}</small><code>${esc(result.exe)}</code><small>${L('Profiles', 'Perfiles')}: ${esc(result.profiles.join(', '))}</small><small>${L('Default model', 'Modelo predeterminado')}: ${esc(result.model || '—')}</small>`
      icons()
    } catch (e) {
      if (current === attempt) report.textContent = ''
      throw e
    } finally {
      if (current === attempt) validate.disabled = false
    }
  }
  validate.onclick = () => check().catch((e) => ($('output', el).textContent = e.message))
  if (saved)
    $('[data-act=removeInstallation]', el).onclick = () => {
      list.splice(index, 1)
      drawInstallations(parent)
      back()
    }
}
function drawInstallations(el) {
  const list = el.installations
  $('#installations', el).innerHTML =
    list
      .map(
        (i, n) =>
          `<button type="button" data-act="installation" data-val="${n}">${icon(i.host ? 'server' : 'laptop')}<span><b>${esc(i.name)}</b> ${n === 0 ? L('· Default', '· Predeterminada') : ''}<small>${esc(machine(i))} · ${esc(profileName(i, i.profile))} · ${esc(i.model)}</small><code>${esc(i.exe)}</code></span>${icon('pencil')}</button>`,
      )
      .join('') +
    btn(
      'installation',
      list.length ? L('Add installation', 'Agregar instalación') : L('Configure Hermes', 'Configurar Hermes'),
      'plus',
    )
  if (el.isConnected) icons()
}
window.addEventListener('ade-settings', () => {
  if (state?.desktop && !modal.open) settings()
})
window.addEventListener('ade-icon', ({ detail }) => {
  const result = $('#iconResult', modal)
  if (result)
    result.textContent = detail
      ? L(
          'Icon restored. If hidden, check System Settings → Menu Bar.',
          'Icono restaurado. Si sigue oculto, revisa Ajustes del Sistema → Barra de menús.',
        )
      : L(
          'Could not restore the icon. Reopen Hermes ADE.',
          'No se pudo restaurar el icono. Vuelve a abrir Hermes ADE.',
        )
})
function checkNotifications(request = false) {
  const section = $('#pref-notifications', modal)
  if (!modal.open || !section || section.hidden || !window.ipc || !state.desktop) return
  if (section.dataset.testing) return
  $('#permissionStatus', section).textContent = request
    ? L('Waiting for macOS…', 'Esperando a macOS…')
    : L('Checking…', 'Comprobando…')
  $('#requestNotifications', section).disabled = true
  $('#refreshNotifications', section).disabled = true
  $('#testNotification', section).disabled = true
  window.ipc.postMessage(request ? 'notifications:request' : 'notifications:status')
}
window.addEventListener('ade-notifications', ({ detail }) => {
  const section = $('#pref-notifications', modal)
  if (!section || !$('#permissionStatus', section)) return
  const test = $('#testNotification', section)
  delete section.dataset.testing
  $('#refreshNotifications', section).disabled = false
  if (detail === 'sent' || detail === 'failed') {
    test.disabled = false
    $('#testResult', section).textContent =
      detail === 'sent'
        ? L('Test notification sent to macOS.', 'Notificación de prueba enviada a macOS.')
        : L(
            'Test failed. Check macOS settings and try again.',
            'La prueba falló. Revisa los ajustes de macOS e inténtalo de nuevo.',
          )
    return
  }
  test.disabled = !['allowed', 'quiet'].includes(detail)
  if (test.disabled) $('#testResult', section).textContent = ''
  const labels = {
    allowed: L('Allowed', 'Permitidas'),
    quiet: L('Allowed, banners off', 'Permitidas, sin avisos en pantalla'),
    denied: L('Denied', 'Denegadas'),
    undetermined: L('Not requested', 'Sin solicitar'),
  }
  $('#permissionStatus', section).textContent = labels[detail] || L('Unavailable', 'No disponible')
  const button = $('#requestNotifications', section)
  button.hidden = ['allowed', 'quiet', 'denied'].includes(detail)
  button.disabled = false
  $('#notificationHelp', section).textContent =
    detail === 'denied' || detail === 'quiet'
      ? L(
          'Open System Settings → Notifications → Hermes ADE Alerts and enable notifications and banners.',
          'Abre Ajustes del Sistema → Notificaciones → Hermes ADE Alerts y activa las notificaciones y los avisos en pantalla.',
        )
      : L(
          'macOS also controls banners and sounds for Hermes ADE Alerts.',
          'macOS también controla los avisos y sonidos de Hermes ADE Alerts.',
        )
})
window.addEventListener('focus', () => {
  checkNotifications()
  if (state) refreshBranches()
})
window.addEventListener('ade-tray', (event) => {
  if (!state?.desktop || modal.open) return
  if (event.detail === 'clear') {
    sessions().forEach(markRead)
    sidebar()
    tabs()
    icons()
  } else if (event.detail === 'completed') {
    const latest = sessions().find(unread)
    if (latest) openChat(latest.id)
  } else if (['activity', 'attention'].includes(event.detail)) {
    safe(dispatch)(event.detail)
  }
})
modal.addEventListener('close', () => {
  if (layout && !modal.open) applyTheme(layout.theme)
})
function settings(initial = 'general') {
  const keys = bindings()
  const native = state.desktop && window.ipc
  const sections = [
    [
      'general',
      'General',
      'settings',
      select(
        'lang',
        L('Language', 'Idioma'),
        [
          ['en', 'English'],
          ['es', 'Español'],
        ],
        document.documentElement.lang,
      ) +
        (native
          ? `<div class="setting-line native-setting"><span>${L('Menu bar icon', 'Icono de la barra de menús')}<small id="iconResult" role="status">${L('Restore the winged H if it disappears.', 'Recupera la H alada si desaparece.')}</small></span>
          <button type="button" id="restoreIcon">${icon('refresh-cw')}${L('Restore icon', 'Restaurar icono')}</button></div>`
          : '') +
        (window.adeVersion
          ? `<div class="setting-line"><span>Hermes ADE</span><span>v${esc(window.adeVersion)}</span></div>`
          : '') +
        `<div class="setting-line"><span>${L('Background service', 'Servicio en segundo plano')}<small>hermes-aded · ${L('Protocol', 'Protocolo')} v${esc(state.version)}</small></span><span class="added">${dot({ state: 'completed' })}${L('Running', 'Activo')}</span></div>` +
        (state.desktop ? '' : btn('forget', L('Sign out', 'Cerrar sesión'))),
    ],
    [
      'notifications',
      L('Notifications', 'Notificaciones'),
      'bell',
      `<label class="setting-line"><span>${L('Agent notifications', 'Notificaciones de agentes')}<small>${L('Notify me when an agent finishes or needs attention, even when the window is hidden.', 'Avisarme cuando un agente termine o necesite atención, incluso con la ventana oculta.')}</small></span>
      <input role="switch" type="checkbox" name="alerts" ${layout.alerts !== false ? 'checked' : ''}></label>` +
        `<label class="setting-line"><span>${L('Notification sound', 'Sonido de notificaciones')}<small>${L('Play the default macOS sound when an agent notification arrives.', 'Reproducir el sonido predeterminado de macOS al recibir una notificación de agente.')}</small></span>
        <input role="switch" type="checkbox" name="alertSound" ${layout.alertSound !== false ? 'checked' : ''}></label>` +
        (native
          ? `<div class="setting-line native-setting"><span>${L('macOS permission', 'Permiso de macOS')}<small role="status" id="permissionStatus"></small></span>
        <button type="button" id="refreshNotifications">${icon('refresh-cw')}${L('Refresh', 'Actualizar')}</button></div>
        <p id="notificationHelp"></p>
        <div class="notification-actions">
          <button type="button" class="primary" id="requestNotifications" disabled>${L('Request permission', 'Solicitar permiso')}</button>
          <button type="button" id="testNotification" disabled>${icon('bell')}${L('Send test notification', 'Enviar notificación de prueba')}</button>
          <button type="button" id="notificationSettings">${icon('external-link')}${L('Open System Settings', 'Abrir Ajustes del Sistema')}</button>
        </div><small id="testResult" role="status"></small>`
          : `<p>${L('Open Hermes ADE on the Mac to manage notification permissions.', 'Abre Hermes ADE en el Mac para gestionar los permisos de notificaciones.')}</p>`),
    ],
    [
      'appearance',
      L('Appearance', 'Apariencia'),
      'palette',
      `<p>${L('Preview a theme across the workspace. Save to keep it.', 'Prueba un tema en todo el espacio de trabajo. Guarda para conservarlo.')}</p>${themePicker()}`,
    ],
    state.desktop && [
      'hermes',
      'Hermes',
      'bot',
      `<p>${L('Installations for new projects. Existing projects keep their host and executable.', 'Instalaciones para proyectos nuevos. Los existentes conservan su equipo y ejecutable.')}</p><div id="installations"></div>`,
    ],
    state.desktop && [
      'profiles',
      L('Agent profiles', 'Perfiles de agente'),
      'server',
      `<div id="profile-manager"></div>`,
    ],
    [
      'terminal',
      'Terminal',
      'terminal',
      select(
        'font',
        L('Font family', 'Familia tipográfica'),
        [
          ...new Set(
            [
              'Menlo',
              'Monaco',
              'SF Mono',
              'Courier New',
              'JetBrains Mono',
              'Fira Code',
              'Source Code Pro',
              'Cascadia Code',
              'IBM Plex Mono',
              layout.font,
            ].filter(Boolean),
          ),
        ],
        layout.font || 'Menlo',
      ) +
        select(
          'fontSize',
          L('Font size', 'Tamaño de letra'),
          [11, 12, 13, 14, 15, 16, 18, 20, 22, 24].map((n) => [String(n), `${n} px`]),
          String(layout.fontSize || 13),
        ) +
        `<pre class="font-preview"><span>$</span> ~/hermes  <span> main </span> git status\n╰─  src/    README.md</pre>
      <small>${L('Nerd Font symbols are included for shell prompts.', 'Incluye símbolos de Nerd Fonts para el prompt de la terminal.')}</small>`,
    ],
    [
      'keys',
      commands().keys[1],
      'keyboard',
      `<div class="field-row"><label><input ${literal} name="search" type="search" placeholder="${L('Search shortcuts', 'Buscar atajos')}" aria-label="${L('Search shortcuts', 'Buscar atajos')}"></label>${btn('defaults', L('Reset defaults', 'Restaurar valores'), 'rotate-ccw')}</div>
      <div class="keylist">${Object.entries(commands())
        .map(
          ([k, [, name]]) =>
            `<div class="key-row"><label>${esc(name)}<input ${literal} name="${k}" readonly value="${esc(keys[k])}" placeholder="${L('None', 'Ninguno')}"></label>
            <button type="button" class="only" data-edit-key="${k}" title="${L('Edit', 'Editar')}" aria-label="${L('Edit', 'Editar')} ${esc(name)}">${icon('pencil')}</button>
            <button type="button" class="only" data-clear-key="${k}" title="${L('Clear shortcut', 'Borrar atajo')}" aria-label="${L('Clear shortcut', 'Borrar atajo')}: ${esc(name)}">${icon('x')}</button></div>`,
        )
        .join('')}</div>`,
    ],
    [
      'devices',
      L('Web & devices', 'Web y dispositivos'),
      'monitor-smartphone',
      state.desktop
        ? deviceFields()
        : copyField(L('Private web URL', 'URL web privada'), location.origin) + installHelp(),
    ],
  ].filter(Boolean)
  const search = L('Search settings', 'Buscar ajustes')
  const fields = `<div class="preferences">
    <div class="pref-nav"><input ${literal} type="search" aria-label="${search}" placeholder="${search}">
    ${sections.map(([id, name, glyph]) => `<button type="button" data-section="${id}">${icon(glyph)}${name}</button>`).join('')}</div>
    <div class="pref-body">${sections.map(([id, name, , content]) => `<section hidden id="pref-${id}"><h2>${name}</h2>${content}</section>`).join('')}
    <p hidden class="no-results">${L('No matching settings', 'Sin ajustes coincidentes')}</p></div></div>`
  const el = form(L('Settings', 'Ajustes'), fields, (q) => {
    if (state.desktop) layout.installations = el.installations
    layout.keys = keys
    layout.theme = el.theme
    layout.font = q.font.trim()
    layout.fontSize = Number(q.fontSize)
    layout.alerts = !!q.alerts
    layout.alertSound = !!q.alertSound
    layout.lang = q.lang
    language(q.lang)
    drawer = ''
    render()
    save()
  })
  el.classList.add('settings')
  if (native) {
    $('#restoreIcon', el).onclick = () => window.ipc.postMessage('restore-icon')
    $('#requestNotifications', el).onclick = () => checkNotifications(true)
    $('#refreshNotifications', el).onclick = () => checkNotifications()
    $('#testNotification', el).onclick = () => {
      $('#pref-notifications', el).dataset.testing = 'true'
      $('#testNotification', el).disabled = true
      $('#refreshNotifications', el).disabled = true
      $('#testResult', el).textContent = L('Sending test…', 'Enviando prueba…')
      window.ipc.postMessage(
        $('[name=alertSound]', el).checked ? 'notifications:test-sound' : 'notifications:test-silent',
      )
    }
    $('#notificationSettings', el).onclick = () => window.ipc.postMessage('notifications:settings')
  }
  setupThemes(el)
  if (state.desktop)
    el.loadNetwork = setupDevices(
      el,
      () => state,
      () => sync(true),
    )
  else wireCopy($('#pref-devices', el))
  const nav = $('.pref-nav', el)
  const buttons = $$('button', nav)
  function show(id) {
    if (id === 'profiles' && !$('#profile-manager', el).children.length) {
      setupProfiles(el, layout.installations || [], projects(), async (p) => {
        await api('projectSettings', { project: p.id, name: p.name, profile: p.profile, group: p.group })
        await sync(true)
      })
    }
    if (id === 'devices' && el.loadNetwork && !$('#network', el).textContent) el.loadNetwork()
    for (const b of buttons) {
      const active = b.dataset.section === id
      b.setAttribute('aria-pressed', String(active))
      $('#pref-' + b.dataset.section, el).hidden = !active
    }
    $('.no-results', el).hidden = !!id
    $('.pref-body', el).scrollTop = 0
    if (id === 'notifications' && native) checkNotifications()
  }
  for (const b of buttons) b.onclick = () => show(b.dataset.section)
  const searchBox = $('input', nav)
  searchBox.oninput = () => {
    for (const b of buttons)
      b.dataset.search =
        $('#pref-' + b.dataset.section, el).textContent +
        (b.dataset.section === 'profiles'
          ? ' Hermes OAuth API token TTS STT ' +
            L(
              'voice model provider memory personality reasoning',
              'voz modelo proveedor memoria personalidad esfuerzo',
            )
          : '') +
        (b.dataset.section === 'devices' ? ' Tailscale Tailnet QR URL PWA' : '')
    filtered(nav, searchBox.value, 'button')
    show(buttons.find((b) => !b.hidden)?.dataset.section)
  }
  searchBox.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      buttons.find((b) => !b.hidden)?.focus()
    }
  }
  const preview = $('.font-preview', el)
  const refreshFont = () => {
    preview.style.fontFamily = terminalFont(el.elements.font.value)
    preview.style.fontSize = `${el.elements.fontSize.value}px`
  }
  el.elements.font.oninput = el.elements.fontSize.onchange = refreshFont
  refreshFont()
  shortcuts(el, keys)
  show(initial)
  if (state.desktop) {
    el.installations = structuredClone(
      layout.installations ?? [
        ...new Map(
          projects().map((p) => [
            p.host + '\n' + p.exe,
            { name: machine(p), host: p.host, exe: p.exe, profile: p.profile, profiles: p.profiles },
          ]),
        ).values(),
      ],
    )
    drawInstallations(el)
  }
}
const positions = Array.from({ length: 9 }, (_, i) => i + 1)
const commands = () => ({
  palette: ['⌘K', L('Command palette', 'Paleta de comandos')],
  file: ['⌘P', L('Open file', 'Abrir archivo')],
  find: ['⌘F', L('Find', 'Buscar')],
  activity: ['⌘⇧A', L('Agent Activity', 'Actividad de agentes')],
  attention: ['⌘⇧J', L('Next request', 'Siguiente solicitud')],
  history: ['⌘⇧H', panels().history],
  left: ['⌘B', L('Toggle projects', 'Mostrar u ocultar proyectos')],
  rightPanel: ['⌘L', L('Toggle inspector', 'Mostrar u ocultar inspector')],
  worktree: ['⌘⇧N', L('New worktree', 'Nuevo worktree')],
  settings: ['⌘,', L('Settings', 'Ajustes')],
  keys: ['⌘⇧/', L('Keyboard shortcuts', 'Atajos de teclado')],
  choose: ['⌘T', L('New tab', 'Nueva pestaña')],
  chat: ['⌘N', types().chat[0]],
  close: ['⌘W', L('Close tab', 'Cerrar pestaña')],
  reopen: ['⌘⇧T', L('Reopen tab', 'Reabrir pestaña')],
  next: ['⌃Tab', L('Next tab', 'Pestaña siguiente')],
  previous: ['⌃⇧Tab', L('Previous tab', 'Pestaña anterior')],
  ...Object.fromEntries(positions.map((n) => [`tab${n}`, [`⌥${n}`, L(`Tab ${n}`, `Pestaña ${n}`)]])),
  ...Object.fromEntries(
    positions.map((n) => [`altTab${n}`, [`⌘${n}`, L(`Tab ${n} (alternate)`, `Pestaña ${n} (alternativo)`)]]),
  ),
  ...Object.fromEntries(positions.map((n) => [`project${n}`, [`⌃${n}`, L(`Project ${n}`, `Proyecto ${n}`)]])),
  right: ['⌘D', L('Split right', 'Dividir a la derecha')],
  down: ['⌘⇧D', L('Split down', 'Dividir hacia abajo')],
  focus: ['⌘⇧I', L('Focus composer', 'Escribir mensaje')],
  model: ['⌘⇧M', L('Change model', 'Cambiar modelo')],
  permissions: ['⌘⇧Y', L('Permissions', 'Permisos')],
  save: ['⌘S', L('Save file', 'Guardar archivo')],
})
function chord(e) {
  const key = /^Digit\d$/.test(e.code)
    ? e.code.at(-1)
    : e.code === 'Slash'
      ? '/'
      : e.key.length === 1
        ? e.key.toUpperCase()
        : e.key
  return (
    (e.metaKey ? '⌘' : '') + (e.ctrlKey ? '⌃' : '') + (e.altKey ? '⌥' : '') + (e.shiftKey ? '⇧' : '') + key
  )
}
function bindings() {
  const saved = { ...layout.keys }
  // Older clients persisted every default when saving any preference.
  for (const n of positions) {
    if (`altTab${n}` in saved) continue
    if (saved[`project${n}`] === `⌘${n}`) delete saved[`project${n}`]
    const taken = Object.values(saved)
    if (taken.includes(`⌘${n}`)) saved[`altTab${n}`] = ''
    if (taken.includes(`⌃${n}`)) saved[`project${n}`] ??= ''
  }
  return { ...Object.fromEntries(Object.entries(commands()).map(([k, [v]]) => [k, v])), ...saved }
}
function shortcuts(el, keys) {
  const list = $('.keylist', el)
  const defaults = commands()
  function updateButton(key) {
    const b = $(`[data-clear-key="${key}"]`, list)
    const clear = !!keys[key]
    b.title = clear ? L('Clear shortcut', 'Borrar atajo') : L('Restore default', 'Restaurar predeterminado')
    b.setAttribute('aria-label', `${b.title}: ${defaults[key][1]}`)
    b.innerHTML = icon(clear ? 'x' : 'refresh-cw')
  }
  for (const k of Object.keys(defaults)) updateButton(k)
  icons()
  el.elements.search.oninput = (e) => filtered(list, e.target.value, '.key-row')
  function assign(key, value) {
    keys[key] = el.elements.namedItem(key).value = value
    updateButton(key)
    if (el.isConnected) icons()
    $('output', el).textContent = ''
  }
  function capture(e, k, root, update) {
    if (e.key === 'Escape' || (e.key === 'Tab' && !e.ctrlKey)) return
    e.preventDefault()
    e.stopPropagation()
    const clear = ['Delete', 'Backspace'].includes(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey
    if (
      !clear &&
      ((!e.metaKey && !e.ctrlKey && !e.altKey) || ['Meta', 'Shift', 'Alt', 'Control'].includes(e.key))
    )
      return
    const value = clear ? '' : chord(e),
      other = value && Object.keys(commands()).find((key) => key !== k && keys[key] === value)
    $('output', root).textContent = other
      ? `${L('Already used by', 'Ya asignado a')}: ${commands()[other][1]}`
      : ''
    if (!other) update(value)
    if (root !== el) $('[type=submit]', root).disabled = !!other
  }
  list.onkeydown = (e) => {
    if (e.target.matches('input')) capture(e, e.target.name, el, (value) => assign(e.target.name, value))
  }
  list.onclick = (e) => {
    const button = e.target.closest('button')
    if (!button) return
    const { editKey: k, clearKey } = button.dataset
    if (clearKey) {
      const value = keys[clearKey] ? '' : defaults[clearKey][0]
      const taken = value && Object.keys(defaults).find((k) => k !== clearKey && keys[k] === value)
      if (taken)
        return ($('output', el).textContent =
          `${L('Already used by', 'Ya asignado a')}: ${defaults[taken][1]}`)
      return assign(clearKey, value)
    }
    const dialog = form(
      commands()[k][1],
      `<p>${L('Press a shortcut with ⌘, ⌃ or ⌥. Press Delete to clear it.', 'Pulsa una combinación con ⌘, ⌃ u ⌥. Pulsa Suprimir para borrar el atajo.')}</p>
      <input name="binding" readonly aria-label="${L('Shortcut', 'Atajo')}" placeholder="${L('None', 'Ninguno')}" value="${esc(keys[k])}">`,
      (q) => assign(k, q.binding),
      L('Apply', 'Aplicar'),
    )
    const field = dialog.elements.binding
    field.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        $('[type=submit]', dialog).click()
      } else capture(e, k, dialog, (value) => (field.value = value))
    }
  }
  $('[data-act=defaults]', el).onclick = () => {
    for (const [key, [val]] of Object.entries(defaults)) {
      keys[key] = el.elements.namedItem(key).value = val
      updateButton(key)
    }
    icons()
    $('output', el).textContent = ''
  }
}
const choices = () =>
  `<div class="choices">${Object.entries(types())
    .map(([key, [label, glyph]]) => btn(key, label, glyph))
    .join('')}</div>`
function chooser(palette = false) {
  const keys = bindings()
  const queue = $('#controls [data-act=enqueue]:not([hidden]):enabled')
  const rows = Object.entries(commands())
    .filter(([k]) => k !== 'palette' && !/\d$/.test(k))
    .map(
      ([k, [, name]]) =>
        `<button type="button" data-act="${k}">${esc(name)}<kbd>${esc(keys[k])}</kbd></button>`,
    )
    .join('')
  const el = form(
    commands()[palette ? 'palette' : 'choose'][1],
    palette
      ? `<input ${literal} type="search" placeholder="${L('Search commands and projects', 'Buscar comandos y proyectos')}"><div class="choices">${projects()
          .map((p) => btn('project', p.name, 'folder', p.id))
          .join(
            '',
          )}${rows}${queue ? btn('enqueue', queue.title) : ''}${btn('add', L('Add project', 'Agregar proyecto'))}${btn('terminal', 'Terminal')}${btn('browser', types().browser[0])}</div>`
      : choices(),
  )
  const list = $('.choices', el)
  if (palette) $('input', el).oninput = (e) => filtered(list, e.target.value)
  else $('button', list).focus()
  el.onkeydown = (e) => {
    if (e.isComposing) return
    if (e.key === 'Escape') {
      e.preventDefault()
      return modal.close()
    }
    if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return
    e.preventDefault()
    const items = $$('button:not([hidden])', list)
    const i = items.indexOf(document.activeElement)
    if (e.key === 'Enter') items[Math.max(0, i)]?.click()
    else items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
  }
}
function dispatch(action, value) {
  if (action === 'speak') return readReply(Number(value))
  if (
    [
      'discover',
      'browseDirectory',
      'defaults',
      'refreshUrl',
      'backUrl',
      'validate',
      'removeInstallation',
    ].includes(action)
  )
    return
  if (action === 'dismiss' && back()) return
  if (action === 'installation') return installation(value === '' ? undefined : Number(value))
  if (action === 'configureHermes') {
    settings('hermes')
    return installation($('form.settings', modal).installations.length ? 0 : undefined)
  }
  if (modal.open) modal.close()
  if (action === 'dismiss') return
  if (action === 'reloadUI') return window.adeExit('reload')
  if (/^project[1-9]$/.test(action)) {
    const row = $$('[data-project]', left)[Number(action.at(-1)) - 1]
    if (row) go(row.dataset.project)
    return
  }
  if (/^(tab|altTab)[1-9]$/.test(action)) {
    const tab = project() && space().tabs[Number(action.at(-1)) - 1]
    if (tab) go(layout.project, tab)
    return
  }
  if (
    !project() &&
    ![
      'add',
      'project',
      'settings',
      'palette',
      'keys',
      'activity',
      'exitActivity',
      'left',
      'rightPanel',
      'forget',
    ].includes(action)
  )
    return addProject()
  if (action in panels()) return panel(action)
  switch (action) {
    case 'add':
      return addProject()
    case 'addToGroup':
      return addProject(value)
    case 'toggleGroup':
    case 'toggleProject':
      return toggleProjects(action, value)
    case 'openRef':
      return openRef(...JSON.parse(value))
    case 'renameGroup':
      return form(
        L('Rename group', 'Renombrar grupo'),
        input('name', L('Group name', 'Nombre del grupo'), value),
        async (q) => {
          await api('renameGroup', { group: value, name: q.name })
          if (layout.collapsedGroups?.includes(value)) {
            setCollapsed(layout, 'collapsedGroups', value, false)
            setCollapsed(layout, 'collapsedGroups', q.name.trim(), true)
            save()
          }
          await sync(true)
        },
      )
    case 'worktree':
      return newChat(state.projects[value || project().parent || project().id], true)
    case 'project':
      return go(value)
    case 'choose':
      return chooser()
    case 'palette':
      return chooser(true)
    case 'keys':
      return settings('keys')
    case 'settings':
      return settings()
    case 'activity':
      selectedRef = null
      activity = true
      drawer = ''
      return render()
    case 'exitActivity':
      activity = false
      return render()
    case 'reset':
      filters = {}
      return showActivity()
    case 'attention': {
      const pending = sessions().filter((c) => !c.archived && c.state === 'attention')
      if (pending.length) return openChat(pending[(pending.indexOf(chat()) + 1) % pending.length].id)
      return notice(L('No pending requests', 'Sin solicitudes pendientes'))
    }
    case 'left':
      return toggle('left')
    case 'rightPanel':
      return toggle('right')
    case 'copySession':
      return copySession(state.chats[value])
    case 'tab':
      return go(
        layout.project,
        space().tabs.find((t) => t.id === value),
      )
    case 'close':
      return closeTab(value || undefined)
    case 'reopen':
      return reopen()
    case 'next':
    case 'previous': {
      const tabs = space().tabs
      if (tabs.length)
        return go(
          layout.project,
          tabs[(tabs.indexOf(current()) + tabs.length + (action === 'next' ? 1 : -1)) % tabs.length],
        )
      return
    }
    case 'terminal': {
      const id = project().id
      return startShell(id).then((tree) =>
        showTerminal({ id: uid(), project: id, type: 'terminal', tree, focus: tree.id }),
      )
    }
    case 'right':
    case 'down':
    case 'restartPane':
      return pane(action, value)
    case 'closePane':
      if (leaves(current().tree).length === 1) return closeTab()
      return confirmAction(
        L('Stop shell?', '¿Detener la consola?'),
        L('Running commands may be interrupted.', 'Se pueden interrumpir los comandos en ejecución.'),
        () => pane(action, value),
        L('Stop', 'Detener'),
      )
    case 'browser':
      return openTab('browser', { url: value || '', visited: [] })
    case 'file':
      if (!state.fileSearch) return dispatch('filePath')
      panel('files')
      $('#panel .search').focus()
      return
    case 'filePath':
      return form(
        commands().file[1],
        input('path', L('Project-relative path', 'Ruta relativa al proyecto')) +
          btn('files', L('Browse files', 'Explorar archivos'), 'folder'),
        (q) => openFile(q.path),
        L('Open', 'Abrir'),
      )
    case 'openFile':
      return openFile(value)
    case 'lineDraft':
      return lineDraft(value)
    case 'refresh':
      return refreshChanges()
    case 'save':
      return $('#saveFile')?.click()
    case 'find':
      return form(
        commands().find[1],
        input('query', L('Text', 'Texto')),
        (q) => {
          const text = $('.source textarea')
          if (!text) {
            window.find(q.query)
            return
          }
          const i = text.value.indexOf(q.query, text.selectionEnd)
          if (i < 0) throw Error(L('No match', 'Sin coincidencias'))
          modal.close()
          text.focus()
          text.setSelectionRange(i, i + q.query.length)
        },
        commands().find[1],
      )
    case 'chat':
      return newChat()
    case 'openChat':
      return openChat(value)
    case 'focus':
      return $('#clarify :is(textarea,input):not([hidden] *), #prompt')?.focus()
    case 'model':
      return modelPicker()
    case 'quotas':
      return showUsage(chat(), $('#usage'), agentName(chat()))
    case 'toolReport':
      return toolReport(value)
    case 'permissions':
      return permissions()
    case 'send':
      return send()
    case 'enqueue':
      return send(true)
    case 'dequeue':
      return api('dequeue', { id: chat().id, item: value }).then(() => sync(true))
    case 'resumeQueue':
    case 'retry':
    case 'cancel':
      return api(action, { id: chat().id }).then(() => sync(true))
    case 'reply': {
      const [i, j] = value.split(':'),
        c = chat(),
        r = c.pending[i]
      return api('reply', { id: c.id, request: r.id, option: r.params.options[j].optionId }).then(() =>
        sync(true),
      )
    }
    case 'import':
      return importHistory()
    case 'archived':
      archived = !archived
      return historyRows()
    case 'rename':
      return form(
        L('Rename conversation', 'Renombrar conversación'),
        input('title', L('Title', 'Título'), title(state.chats[value])),
        async (q) => {
          await api('rename', { id: value, ...q })
          await sync(true)
        },
      )
    case 'archive':
      return api('archive', { id: value, archived: !state.chats[value].archived }).then(async () => {
        await sync(true)
        const c = state.chats[value],
          s = layout.spaces[c.project]
        if (c.archived && s) {
          s.tabs = s.tabs.filter((t) => t.chat !== value)
          if (!s.tabs.some((t) => t.id === s.active)) s.active = s.tabs[0]?.id
          save()
          render()
        }
      })
    case 'forget':
      localStorage.removeItem('ade-device')
      return location.reload()
  }
}
document.addEventListener(
  'click',
  safe((e) => {
    const b = e.target.closest('[data-act]')
    if (b?.dataset.act === 'projectMenu') return projectMenu(e)
    if (b?.dataset.act === 'copyCode' || b?.dataset.act === 'copyMessage') {
      const source =
        b.dataset.act === 'copyCode'
          ? $('pre code', b.closest('.snippet')).textContent
          : chat().messages[b.dataset.val].content
      return navigator.clipboard.writeText(source).then(() => notice(L('Copied', 'Copiado'), 1500))
    }
    if (b) return dispatch(b.dataset.act, b.dataset.val)
    if (e.target.matches('.transcript img')) form(L('Image', 'Imagen'), `<img src="${esc(e.target.src)}">`)
    if (small.matches && e.target.closest('main') && drawer) {
      drawer = ''
      geometry()
    }
  }),
)
document.addEventListener('click', (e) => {
  const a = e.target.closest('.transcript a,.markdown-preview a')
  if (a) {
    e.preventDefault()
    const href = a.getAttribute('href')
    if (a.dataset.domain && state.fileSearch) safe(openReference)(a.textContent, a.dataset.domain)
    else if (/^https?:\/\//i.test(href)) safe(dispatch)('browser', a.href)
    else if (href && !/^(?:[a-z][\w+.-]*:|\/|#|\?)/i.test(href)) {
      const base = a.closest('.markdown-preview') ? current().path.split('/').slice(0, -1).join('/') : ''
      safe(() => {
        const path = (base ? base + '/' : '') + decodeURIComponent(href.split(/[?#]/)[0]).replace(/^\.\//, '')
        return a.hasAttribute('data-file-ref') && !base ? openReference(path) : openFile(path)
      })()
    } else
      notice(
        L(
          'Only web links and project files can be opened.',
          'Solo se pueden abrir enlaces web y archivos del proyecto.',
        ),
      )
  }
})
document.addEventListener(
  'keydown',
  (e) => {
    const field = e.target
    if (
      (e.key === 'Home' || e.key === 'End') &&
      !e.defaultPrevented &&
      !e.isComposing &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      field.matches?.('input,textarea') &&
      field.selectionStart != null &&
      !field.closest('.xterm')
    ) {
      e.preventDefault()
      const pos = e.key === 'Home' ? 0 : field.value.length
      const anchor = !e.shiftKey
        ? pos
        : field.selectionDirection === 'backward'
          ? field.selectionEnd
          : field.selectionStart
      field.setSelectionRange(
        Math.min(anchor, pos),
        Math.max(anchor, pos),
        pos < anchor ? 'backward' : 'forward',
      )
      field.scrollTop = pos ? field.scrollHeight : 0
      field.scrollLeft = pos ? field.scrollWidth : 0
      return
    }
    if (!layout || modal.open || e.defaultPrevented) return
    if (e.key === 'Escape') {
      if (microphone?.active) {
        e.preventDefault()
        e.stopPropagation()
        microphone.cancel()
        return
      }
      drawer = ''
      geometry()
      return
    }
    const action = Object.entries(bindings()).find(([, key]) => key === chord(e))?.[0]
    if (action) {
      e.preventDefault()
      e.stopPropagation()
      safe(dispatch)(action)
    }
  },
  true,
)
