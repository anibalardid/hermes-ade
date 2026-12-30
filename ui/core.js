import {
  createIcons,
  Activity,
  Bot,
  Folder,
  FolderPlus,
  FolderTree,
  List,
  FileCode,
  FileText,
  ChevronsDownUp,
  ArrowDown,
  GitCommitHorizontal,
  MessageSquarePlus,
  File,
  Globe,
  Plus,
  X,
  Search,
  Terminal,
  Settings,
  Laptop,
  Server,
  History,
  GitBranch,
  PanelLeft,
  PanelRight,
  ChevronRight,
  ChevronDown,
  ArrowUp,
  ArrowLeft,
  RefreshCw,
  Columns2,
  Rows2,
  Archive,
  Pencil,
  Check,
  RotateCcw,
  Square,
  ExternalLink,
  Keyboard,
  Bell,
  MonitorSmartphone,
  Menu,
  TriangleAlert,
  Shield,
  Ellipsis,
  Palette,
  Copy,
  Minus,
  FileDiff,
  Circle,
  CircleCheck,
  CircleAlert,
  Clock,
  ListPlus,
  Mic,
  Volume2,
  Wrench,
  Trash2,
} from 'lucide'
export const $ = (selector, root = document) => root.querySelector(selector)
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]
export const icons = () =>
  createIcons({
    icons: {
      Activity,
      Bot,
      Folder,
      FolderPlus,
      FolderTree,
      List,
      FileCode,
      FileText,
      ChevronsDownUp,
      ArrowDown,
      GitCommitHorizontal,
      MessageSquarePlus,
      File,
      Globe,
      Plus,
      X,
      Search,
      Terminal,
      Settings,
      Laptop,
      Server,
      History,
      GitBranch,
      PanelLeft,
      PanelRight,
      ChevronRight,
      ChevronDown,
      ArrowUp,
      ArrowLeft,
      RefreshCw,
      Columns2,
      Rows2,
      Archive,
      Pencil,
      Check,
      RotateCcw,
      Square,
      ExternalLink,
      Keyboard,
      Bell,
      MonitorSmartphone,
      Menu,
      TriangleAlert,
      Shield,
      Ellipsis,
      Palette,
      Copy,
      Minus,
      FileDiff,
      Circle,
      CircleCheck,
      CircleAlert,
      Clock,
      ListPlus,
      Mic,
      Volume2,
      Wrench,
      Trash2,
    },
    attrs: { width: 16, height: 16, 'stroke-width': 1.7 },
  })
export const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )
export const icon = (k) => `<i data-lucide="${k}"></i>`
export const btn = (action, name, glyph = '', value = '', cls = '') =>
  `<button type="button" class="${cls}" data-act="${action}" data-val="${esc(value)}" title="${esc(name)}" aria-label="${esc(name)}">${glyph ? icon(glyph) : ''}${cls.includes('only') ? '' : esc(name)}</button>`
export const options = (values, current) =>
  values
    .map((v) => {
      const [key, label] = Array.isArray(v) ? v : [v, v]
      return `<option value="${esc(key)}"${key === current ? ' selected' : ''}>${esc(label)}</option>`
    })
    .join('')
export const literal = 'autocorrect="off" autocapitalize="off" spellcheck="false"'
export function copyField(label, text) {
  return `<label>${esc(label)}<span class="copy-field"><input ${literal} readonly value="${esc(text)}">
    <button type="button" data-copy>${icon('copy')}${L('Copy', 'Copiar')}</button></span></label>`
}

export function wireCopy(root) {
  for (const button of $$('[data-copy]', root)) {
    button.onclick = async () => {
      const field = button.previousElementSibling
      field.select()
      try {
        await navigator.clipboard.writeText(field.value)
        button.textContent = L('Copied', 'Copiado')
      } catch {
        button.textContent = L('Use ⌘C', 'Usa ⌘C')
      }
    }
  }
}
export const input = (name, title, value = '', extra = 'required') =>
  `<label>${esc(title)}<input ${literal} name="${name}" value="${esc(value)}" ${extra}></label>`
export const select = (name, title, values, current) =>
  `<label>${esc(title)}<select name="${name}">${options(values, current)}</select></label>`
export const uid = () => crypto.randomUUID()
export const format = (d) =>
  d
    ? new Date(d).toLocaleString(document.documentElement.lang, {
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    : '—'
export const L = (en, es) => (document.documentElement.lang === 'es' ? es : en)
export function language(lang) {
  document.documentElement.lang = lang || (navigator.language.startsWith('es') ? 'es' : 'en')
  window.ipc?.postMessage(document.documentElement.lang)
}
language()
let timer
export function notice(message, duration = 6000) {
  const n = $('#notice')
  n.textContent = String(message)
  n.hidden = false
  clearTimeout(timer)
  timer = setTimeout(() => (n.hidden = true), duration)
}
export const safe =
  (fn) =>
  (...args) =>
    Promise.resolve()
      .then(() => fn(...args))
      .catch((e) => notice(e.message))
let token = window.adeKey || localStorage.getItem('ade-device')
delete window.adeKey
export async function api(op, args = {}) {
  const native =
    window.ipc &&
    {
      proxyActivity: '/activity',
      profileSettings: '/profile-settings',
      git: '/git-review',
      branches: window.adeVersion && '/worktrees',
      openWorktree: window.adeVersion && '/worktrees',
      removeWorktree: window.adeVersion && '/worktrees',
      speak: '/speak',
      sessionUsage: '/session-usage',
      providerUsage: '/provider-usage',
      modelOptions: '/model-options',
      sessionModel: '/session-model',
      fileReferences: '/file-references',
      runCommand: '/command',
      webStatus: '/web-status',
    }[op]
  const response = await fetch(native || '/v1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ ...args, op }),
  })
  const result = await response.json()
  if (!response.ok) {
    if (response.status === 401) {
      localStorage.removeItem('ade-device')
      token = null
    }
    throw new Error(result.error || response.statusText)
  }
  return result
}
export const modal = $('#modal')
// Restore the original controls, including unsaved values, after a nested dialog.
export function back() {
  const parent = $('form', modal)?.parentForm
  if (!parent) return false
  modal.replaceChildren(parent)
  icons()
  parent.focusTarget?.focus()
  return true
}
modal.oncancel = (e) => {
  if ($('form.pairing', modal) || back()) e.preventDefault()
}
export function form(
  title,
  fields,
  submit,
  accept = L('Save', 'Guardar'),
  parent = modal.open ? $('form.settings', modal) : null,
) {
  if (parent) parent.focusTarget = document.activeElement
  modal.innerHTML = `<form><header><h2>${esc(title)}</h2>${btn('dismiss', L('Close', 'Cerrar'), 'x', '', 'only')}</header>${fields}<output></output>${submit ? `<footer>${btn('dismiss', L('Cancel', 'Cancelar'))}<button class="primary" type="submit">${esc(accept)}</button></footer>` : ''}</form>`
  const el = $('form', modal)
  el.parentForm = parent
  el.onsubmit = async (e) => {
    e.preventDefault()
    if (!submit) return
    const button = $('[type=submit]', el)
    if (button.disabled) return
    button.disabled = true
    try {
      await submit(Object.fromEntries(new FormData(el)), el)
      if (el.isConnected && !back()) modal.close()
    } catch (e) {
      if (el.isConnected) $('output', el).textContent = e.message
      else notice(e.message)
    } finally {
      button.disabled = false
    }
  }
  if (!modal.open) modal.showModal()
  icons()
  $('input:not([type=checkbox]),select', el)?.focus()
  return el
}
export const confirmAction = (title, text, action, label) => form(title, `<p>${esc(text)}</p>`, action, label)
export function installHelp() {
  if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) return ''
  return `<details class="install-help"><summary>${L('Install Hermes ADE', 'Instalar Hermes ADE')}</summary>
    <p>iPhone / iPad · ${L('In Safari, tap Share → Add to Home Screen.', 'En Safari, pulsa Compartir → Añadir a pantalla de inicio.')}</p>
    <p>Android · ${L('In Chrome, open the menu → Add to Home screen → Install.', 'En Chrome, abre el menú → Añadir a pantalla de inicio → Instalar.')}</p>
    <p>${L('Open the installed app. If prompted, pair it with a new link from your Mac.', 'Abre la app instalada. Si te lo pide, vincúlala con un enlace nuevo desde el Mac.')}</p></details>`
}
export function pair(onReady) {
  if (location.protocol !== 'https:') {
    $('#view').innerHTML =
      `<article class="welcome"><img src="/hermes.svg" alt="" width="72"><h1>Hermes ADE</h1><p>${L('This is the Mac’s local service. For browser access, connect to Tailscale and open the private HTTPS URL in Hermes ADE → Settings → Web & devices on your Mac.', 'Este es el servicio local del Mac. Para entrar desde el navegador, conecta Tailscale y abre la URL HTTPS privada que aparece en Hermes ADE → Ajustes → Web y dispositivos en tu Mac.')}</p></article>`
    return
  }
  const code = location.hash.slice(1)
  history.replaceState(null, '', '/')
  const el = form(
    'Hermes ADE',
    `<p>${L('Connect to Tailscale. On your Mac, go to Settings → Web & devices → Pair device.', 'Conéctate a Tailscale. En tu Mac, abre Ajustes → Web y dispositivos → Vincular dispositivo.')}</p>` +
      input('name', L('Device name', 'Nombre del dispositivo')) +
      input(
        'code',
        L('Single-use link or code', 'Enlace o código de un solo uso'),
        code,
        'required autocomplete="off" type="password"',
      ) +
      installHelp(),
    async (q) => {
      q.code = q.code.trim()
      if (q.code.startsWith(location.origin + '/#')) q.code = q.code.slice(location.origin.length + 2)
      if (!/^[a-f0-9]{48}$/.test(q.code))
        throw Error(L('Use the link from this Mac.', 'Usa el enlace de este Mac.'))
      token = await api('pair', q)
      localStorage.setItem('ade-device', token)
      el.elements.code.value = ''
      await onReady()
    },
    L('Pair device', 'Vincular dispositivo'),
  )
  el.classList.add('pairing')
  for (const button of $$('[data-act=dismiss]', el)) button.remove()
  $('header', el).insertAdjacentHTML('afterbegin', '<img src="/hermes.svg" alt="" width="42" height="42">')
}
export const hasKey = () => !!token
export function filtered(el, query, selector = '[data-act]') {
  const normal = (s) =>
    s
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .toLowerCase()
  const words = normal(query).trim().split(/\s+/)
  for (const row of $$(selector, el))
    row.hidden = !words.every((w) => normal(row.textContent + ' ' + (row.dataset.search || '')).includes(w))
}
