import { $, btn, esc, L, literal, modal, uid } from './core.js'

function address(value) {
  const text = value.trim()
  if (!text || /[\\\r\n]/.test(text)) return
  const local = /^(?:localhost|127(?:\.\d+){3}|\[::1\])(?=[:/?#]|$)/i.test(text)
  const scheme = /^[a-z][\w+.-]*:/i.test(text) && !/^[\w.-]+:\d+(?:[/?#]|$)/.test(text)
  if (scheme && !/^https?:\/\//i.test(text)) return
  try {
    const url = new URL(scheme ? text : (local ? 'http://' : 'https://') + text)
    if (url.origin !== location.origin && !url.username && !url.password) return url.href
  } catch {
    // Report the same validation message for malformed hosts and unsupported protocols.
  }
}

export function browser(container, tab, save) {
  const native = window.adeBrowser && window.ipc
  container.innerHTML = `<form class="bar browser-bar" novalidate>
    ${btn('backUrl', L('Back', 'Atrás'), 'arrow-left', '', 'only')}
    ${btn('refreshUrl', L('Reload', 'Recargar'), 'refresh-cw', '', 'only')}
    <input ${literal} type="url" aria-label="URL" placeholder="${L('Enter a web address', 'Escribe una dirección web')}" value="${esc(tab.url)}">
    <button type="submit">${L('Go', 'Ir')}</button>
    <a hidden target="_blank" rel="noopener noreferrer">${L('Open externally', 'Abrir fuera')}</a>
    </form><div class="browser-status" role="status"></div><div class="browser-page"></div>`
  const bar = $('.browser-bar', container)
  const input = $('input', bar)
  const external = $('a', bar)
  const back = $('[data-act=backUrl]', bar)
  const reload = $('[data-act=refreshUrl]', bar)
  const status = $('.browser-status', container)
  const page = $('.browser-page', container)
  let request, timer
  const post = (data) => native.postMessage('browser:' + JSON.stringify({ id: request, ...data }))
  const bounds = () => {
    const { x, y, width, height } = page.getBoundingClientRect()
    const drawer = innerWidth <= 820 && $('#workspace:not(.no-left.no-right)')
    return { x, y, width, height, visible: !modal.open && !drawer && width > 0 && height > 0 }
  }
  function show(text, error = false) {
    clearTimeout(timer)
    status.classList.toggle('removed', error)
    status.textContent = text
  }
  function loading() {
    show(L('Loading…', 'Cargando…'))
    timer = setTimeout(
      () =>
        show(
          L(
            'The page did not respond. Check the address or open it externally.',
            'La página no respondió. Revisa la dirección o ábrela fuera de Hermes ADE.',
          ),
          true,
        ),
      15000,
    )
  }
  function onPage({ detail }) {
    if (detail.id !== request) return
    if (detail.error) return show(L('Unable to open this page.', 'No se pudo abrir la página.'), true)
    if (detail.url && address(detail.url)) {
      external.href = detail.url
      if (document.activeElement !== input) input.value = detail.url
    }
    if (detail.loading) loading()
    else show('')
  }
  const resize = () => {
    if (request) post(bounds())
  }
  const observer = new ResizeObserver(resize)
  const overlay = new MutationObserver(resize)
  if (native) {
    window.addEventListener('ade-browser', onPage)
    observer.observe(page)
    overlay.observe(modal, { attributes: true, attributeFilter: ['open'] })
    overlay.observe($('#workspace'), { attributes: true, attributeFilter: ['class'] })
  }
  function load(value, remember = false) {
    const url = address(value)
    if (!url) {
      show(L('Enter a valid HTTP or HTTPS address.', 'Escribe una dirección HTTP o HTTPS válida.'), true)
      input.focus()
      return
    }
    if (remember && tab.url && tab.url !== url) tab.visited.push(tab.url)
    input.value = tab.url = external.href = url
    external.hidden = reload.disabled = false
    back.disabled = !tab.visited.length
    loading()
    request = uid()
    if (native) post({ url, ...bounds() })
    else {
      const frame = document.createElement('iframe')
      frame.title = L('Browser', 'Navegador')
      frame.sandbox = 'allow-scripts allow-forms'
      frame.referrerPolicy = 'no-referrer'
      // A sandboxed iframe fires load even when the site refuses embedding.
      frame.onload = () => {
        if (frame.isConnected)
          show(
            L(
              'Blank page? Some sites block previews. Use Open externally.',
              '¿Página en blanco? Algunos sitios bloquean la vista previa. Usa Abrir fuera.',
            ),
          )
      }
      frame.src = url
      page.replaceChildren(frame)
    }
    if (remember) save()
  }
  bar.onsubmit = (e) => {
    e.preventDefault()
    load(input.value, true)
  }
  reload.onclick = () => load(tab.url)
  back.onclick = () => {
    load(tab.visited.pop())
    save()
  }
  back.disabled = reload.disabled = true
  if (tab.url) load(tab.url)
  else input.focus()
  return () => {
    clearTimeout(timer)
    observer.disconnect()
    overlay.disconnect()
    window.removeEventListener('ade-browser', onPage)
    if (native && request) post({ close: true })
    request = null
  }
}
