import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { $, api, btn, L, esc, icons, notice } from './core.js'
import { terminalTheme } from './themes.js'

export const leaves = (tree) => (tree.children ? tree.children.flatMap(leaves) : [tree])
export function replacePane(root, id, next) {
  if (!root.children) return root.id === id ? next : root
  const children = root.children.map((c) => replacePane(c, id, next)).filter(Boolean)
  return children.length === 1 ? children[0] : { ...root, children }
}
export const startShell = async (project) => ({ id: await api('shell', { project }) })
let mounted = []
export function detach() {
  for (const dispose of mounted) dispose()
  mounted = []
}

export function terminalFont(name) {
  const preferred = name?.trim() || 'Menlo'
  return `"Hermes Symbols", ${JSON.stringify(preferred)}, Menlo, "Symbols Nerd Font Mono", monospace`
}
export function terminal(container, tab, p, save, layout, onExit) {
  const title = esc(`${p.host || L('This Mac', 'Este Mac')} · ${p.root}`)
  const render = (node) =>
    node.children
      ? `<div class="split ${node.direction === 'right' ? 'right' : 'down'}">${node.children.map(render).join('')}</div>`
      : `<section class="pane" data-pane="${esc(node.id)}"><header>
          <span class="clip" title="${title}">${title}</span><small role="status"></small>
          ${btn('right', L('Split right', 'Dividir a la derecha'), 'columns-2', node.id, 'only')}
          ${btn('down', L('Split down', 'Dividir hacia abajo'), 'rows-2', node.id, 'only')}
          ${btn('closePane', L('Close pane', 'Cerrar panel'), 'x', node.id, 'only')}
        </header><div class="screen"></div></section>`
  container.innerHTML = `<div class="terminals">${render(tab.tree)}</div>`
  const panes = [...container.querySelectorAll('.pane')]
  for (const pane of panes) {
    const id = pane.dataset.pane
    const term = new Terminal({
      disableStdin: true,
      fontFamily: terminalFont(layout.font),
      fontSize: layout.fontSize || 13,
      scrollback: 5000,
      theme: terminalTheme(),
      minimumContrastRatio: 4.5,
    })
    const recolor = () => (term.options.theme = terminalTheme())
    window.addEventListener('ade-theme', recolor)
    const fit = new FitAddon()
    term.loadAddon(fit)
    const screen = $('.screen', pane)
    const status = $('[role=status]', pane)
    term.open(screen)
    const select = () => {
      for (const el of panes) el.classList.toggle('selected', el === pane)
      if (tab.focus !== id) {
        tab.focus = id
        save()
      }
    }
    pane.onpointerdown = select
    screen.onfocusin = select
    if ((tab.focus || panes[0].dataset.pane) === id) {
      select()
      term.focus()
    }
    let stopped = false,
      offset = 0,
      restoring = false,
      timer,
      chain = Promise.resolve()
    term.onData((text) => {
      if (!term.options.disableStdin)
        chain = chain.then(() => api('input', { id, text })).catch((e) => notice(e.message))
    })
    term.attachCustomKeyEventHandler((e) => !(e.metaKey || (e.ctrlKey && e.key === 'Tab')))
    term.onResize(({ cols, rows }) => {
      if (!stopped) api('resize', { id, cols, rows }).catch(() => {})
    })
    const obs = new ResizeObserver(() => {
      if (screen.clientWidth && screen.clientHeight) fit.fit()
    })
    obs.observe(screen)
    const restore = async (snapshot) => {
      term.options.disableStdin = true
      status.textContent = L('Starting shell…', 'Iniciando consola…')
      try {
        await api('restartShell', { project: p.id, id, cols: term.cols, rows: term.rows })
      } catch (e) {
        if (stopped) return
        // A second window can win the race to restore this same pane.
        if (e.message !== 'Shell is still running') {
          if (snapshot && !offset) term.write(new Uint8Array(snapshot))
          status.textContent = L('Disconnected', 'Desconectada')
          status.title = e.message
          pane
            .querySelector('header')
            .insertAdjacentHTML('beforeend', btn('restartPane', L('Retry', 'Reintentar'), 'refresh-cw', id))
          icons()
          return
        }
      }
      if (stopped) return
      // The new PTY starts at zero and includes the saved output as replay.
      if (offset) term.reset()
      offset = 0
      return poll()
    }
    const poll = async () => {
      if (stopped) return
      try {
        const result = await api('poll', { id, offset })
        if (stopped) return
        if (result.snapshot) return restore(result.bytes)
        if (result.exited) return onExit(id)
        offset = result.next
        const bytes = new Uint8Array(result.bytes)
        if (result.replay) {
          term.options.disableStdin = true
          status.textContent = L('Restoring output…', 'Restaurando salida…')
          return term.write(bytes, poll)
        }
        restoring = false
        status.textContent = ''
        term.options.disableStdin = false
        if (bytes.length) term.write(bytes)
        timer = setTimeout(poll, bytes.length ? 25 : 130)
      } catch (e) {
        if (stopped) return
        term.options.disableStdin = true
        if (e.message === 'Terminal disconnected') {
          // Allow a close from another device to remove the pane first.
          if (restoring) return restore()
          restoring = true
        }
        status.textContent = L('Reconnecting…', 'Reconectando…')
        timer = setTimeout(poll, 1200)
      }
    }
    status.textContent = L('Connecting…', 'Conectando…')
    poll()
    mounted.push(() => {
      stopped = true
      window.removeEventListener('ade-theme', recolor)
      clearTimeout(timer)
      obs.disconnect()
      term.dispose()
    })
  }
}
