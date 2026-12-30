import hljs from 'highlight.js'
import MarkdownIt from 'markdown-it'
import tlds from 'tlds' with { type: 'json' }
import { $, $$, api, btn, icon, icons, L, esc, notice, safe, literal, confirmAction } from './core.js'

export function fileIcon(name) {
  return icon(
    /\.(md|txt|rst|csv)$/i.test(name)
      ? 'file-text'
      : /\.(js|jsx|tsx?|py|rs|go|css|html|json|toml|sh|swift|ya?ml)$/i.test(name)
        ? 'file-code'
        : 'file',
  )
}

function fileRow(path, active, status, search = false) {
  const name = path.split('/').at(-1)
  const tone = status === 'A' || status === '?' ? 'added' : status === 'U' ? 'removed' : 'dirty'
  return `<button type="button" data-act="openFile" data-val="${esc(path)}" title="${esc(path)}" aria-current="${active === path}">
    ${fileIcon(name)}<span class="clip">${esc(name)}</span>${search ? `<small class="clip">${esc(path.slice(0, -name.length))}</small>` : ''}
    ${status ? `<b class="${tone}">${esc(status)}</b>` : ''}</button>`
}

export async function files(body, p, space, active, searchable, save) {
  const expanded = new Set(space.expanded)
  const parents = active?.split('/') || []
  parents.pop()
  while (parents.length) {
    expanded.add(parents.join('/'))
    parents.pop()
  }
  const searchLabel = searchable
    ? L('Find by name or path', 'Buscar por nombre o ruta')
    : L('Filter loaded files', 'Filtrar archivos cargados')
  const collapse = L('Collapse folders', 'Contraer carpetas')
  body.innerHTML = `<div class="bar"><strong class="clip" title="${esc(p.root)}">${esc(p.name)}</strong>
    ${btn('filePath', L('Open by path', 'Abrir por ruta'), 'file', '', 'only')}
    <button class="only" title="${collapse}" aria-label="${collapse}" data-collapse>${icon('chevrons-down-up')}</button>
    ${btn('refresh', L('Refresh', 'Actualizar'), 'refresh-cw', '', 'only')}</div>
    <input ${literal} class="search" type="search" aria-label="${searchLabel}" placeholder="${searchLabel}">
    <div class="tree git-tree"></div><div class="tree results" hidden aria-live="polite"></div>`
  const tree = $('.tree', body),
    results = $('.results', body),
    search = $('.search', body)
  const remember = () => {
    space.expanded = [...expanded]
    save()
  }
  async function load(node, path) {
    node.textContent = L('Loading…', 'Cargando…')
    const rows = await api('files', { project: p.id, path, decorate: true })
    if (!node.isConnected) return
    node.innerHTML =
      rows
        .map(({ name, directory, status }) => {
          const key = path ? `${path}/${name}` : name
          if (!directory) return fileRow(key, active, status)
          return `<details data-folder="${esc(key)}"><summary>${icon('chevron-right')}${icon('folder')}<span class="clip">${esc(name)}</span>${status ? '<span class="dirty">•</span>' : ''}</summary><div></div></details>`
        })
        .join('') || `<p class="empty">${L('Empty directory', 'Directorio vacío')}</p>`
    for (const dir of $$(':scope > details', node)) {
      const key = dir.dataset.folder,
        children = $('div', dir)
      dir.ontoggle = () => {
        if (!dir.isConnected) return
        if (expanded.has(key) !== dir.open) {
          if (dir.open) expanded.add(key)
          else expanded.delete(key)
          remember()
        }
        if (dir.open && !children.hasChildNodes())
          load(children, key).catch((e) => (children.textContent = e.message))
      }
      dir.open = expanded.has(key)
    }
    icons()
  }
  $('[data-collapse]', body).onclick = () => {
    expanded.clear()
    for (const dir of $$('details', tree)) dir.open = false
    remember()
    search.value = ''
    search.oninput()
  }
  let timer
  search.oninput = () => {
    clearTimeout(timer)
    const query = search.value.trim()
    tree.hidden = !!query
    results.hidden = !query
    if (!query) return
    results.textContent = L('Searching…', 'Buscando…')
    timer = setTimeout(async () => {
      if (!body.isConnected) return
      try {
        const { matches, limited } = searchable
          ? await api('files', { project: p.id, query })
          : {
              matches: $$('[data-act=openFile]', tree)
                .map((b) => b.dataset.val)
                .filter((path) => path.toLowerCase().includes(query.toLowerCase())),
            }
        if (!body.isConnected || query !== search.value.trim()) return
        results.innerHTML =
          matches.map((path) => fileRow(path, active, '', true)).join('') ||
          `<p class="empty">${L('No matches', 'Sin resultados')}</p>`
        if (limited)
          results.innerHTML += `<p class="empty">${L('Partial results. Refine your search.', 'Resultados parciales. Refina la búsqueda.')}</p>`
        icons()
      } catch (e) {
        if (query === search.value.trim()) results.textContent = e.message
      }
    }, 180)
  }
  search.onkeydown = (e) => {
    if (e.key === 'Enter' && !results.hidden) {
      const buttons = $$('button', results)
      const exact = buttons.find((b) => b.dataset.val === search.value.trim())
      ;(exact || buttons[0])?.click()
    }
    if (e.key === 'ArrowDown' && !results.hidden) {
      e.preventDefault()
      $('button', results)?.focus()
    }
  }
  results.onkeydown = (e) => {
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return
    e.preventDefault()
    if (e.key === 'ArrowUp') (e.target.previousElementSibling || search).focus()
    else e.target.nextElementSibling?.focus()
  }
  await load(tree, '')
}

const highlight = (source, lang) =>
  lang && hljs.getLanguage(lang)
    ? hljs.highlight(source, { language: lang, ignoreIllegals: true }).value
    : esc(source)
const md = new MarkdownIt({ html: false, linkify: true, highlight })
// Keep Markdown links and explicit URLs intact. Resolve bare domains alongside
// filenames so linkify cannot split a quoted path like "docs/my notes.md".
md.core.ruler.disable('linkify')
md.linkify.tlds(tlds)
function reference(text, label, { names, root }) {
  if (/^https?:\/\/\S+$/i.test(text)) return `<a href="${esc(text)}">${label}</a>`
  if (/^(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?:\/\S*)?$/i.test(text))
    return `<a href="http://${esc(text)}">${label}</a>`
  const relative = root && text.startsWith(root + '/') ? text.slice(root.length + 1) : text
  const path = relative.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/, '')
  const name = path.split('/').at(-1)
  const known = names?.has(name)
  if (!known && !/[./]/.test(path)) return label
  const documentName = /^[A-Z][A-Z0-9_-]+\.[a-z]+$/.test(path)
  const domain = text.includes('.') && md.linkify.match(text)?.[0]
  if (domain?.raw === text && !domain.schema && !documentName && !(known && path === name)) {
    const url = esc('https://' + text)
    if (/[/:?#]/.test(text)) return `<a href="${url}">${label}</a>`
    // A click during indexing must also check the project before navigating.
    return `<a href="${names ? url : esc(text)}" data-domain="${url}">${label}</a>`
  }
  if (!name || /^(?:\/|[a-z][\w+.-]*:)/i.test(path) || path.split('/').includes('..')) return label
  if (!known && (!/^[\p{L}\p{M}\d._+/-]+$/u.test(path) || !/\.[\p{L}_]/u.test(name))) return label
  const href = path.split('/').map(encodeURIComponent).join('/')
  return `<a href="${esc(href)}" data-file-ref>${label}</a>`
}
const mention = /(^|[\s([{"'“])([^\s<>"'“”,;]+)/gu
function references(text, env) {
  let html = '',
    end = 0
  for (const match of text.matchAll(mention)) {
    const word = match[2].replace(/[.,;!?:)\]}]+$/, '')
    const start = match.index + match[1].length
    html += esc(text.slice(end, start)) + reference(word, esc(word), env)
    end = start + word.length
  }
  return html + esc(text.slice(end))
}
md.renderer.rules.link_open = (tokens, i, options, env, renderer) => {
  env.inLink = true
  return renderer.renderToken(tokens, i, options)
}
md.renderer.rules.link_close = (tokens, i, options, env, renderer) => {
  env.inLink = false
  return renderer.renderToken(tokens, i, options)
}
md.renderer.rules.text = (tokens, i, _, env) => {
  const text = tokens[i].content
  if (env.inLink) return esc(text)
  return text
    .split(/(["“'][^"“”'\n]+["”'])/)
    .map((part, index) => {
      if (index % 2) {
        const path = part.slice(1, -1)
        if (env.names?.has(path.split('/').at(-1)))
          return esc(part[0]) + reference(path, esc(path), env) + esc(part.at(-1))
      }
      return references(part, env)
    })
    .join('')
}
const inline = md.renderer.rules.code_inline
md.renderer.rules.code_inline = (tokens, i, options, env, renderer) => {
  const label = inline(tokens, i, options, env, renderer)
  return env.inLink ? label : reference(tokens[i].content, label, env)
}
md.renderer.rules.image = (tokens, i) => esc(tokens[i].content)
md.renderer.rules.softbreak = (_, i, options, env) => (env.user ? '<br>\n' : '\n')
md.renderer.rules.table_open = () => '<div class="table-scroll" tabindex="0"><table>'
md.renderer.rules.table_close = () => '</table></div>'
const fence = md.renderer.rules.fence
function snippet(label, body) {
  return `<div class="snippet"><div><span class="clip">${esc(label)}</span>${btn('copyCode', L('Copy code', 'Copiar código'), 'copy')}</div>${body}</div>`
}
// Tool data is literal, even when a program prints Markdown delimiters.
export function toolBlock(source, label, language) {
  return snippet(label, `<pre><code>${highlight(source, language)}</code></pre>`)
}
md.renderer.rules.fence = (tokens, i, ...args) => {
  const language = tokens[i].info.trim().split(/\s+/)[0] || L('Code', 'Código')
  return snippet(language, fence(tokens, i, ...args))
}
export const markdown = (source, names, root, user = false) => md.render(source || '', { names, root, user })

export async function editor(container, tab, save, shortcut) {
  const name = tab.path.split('/').at(-1)
  const ext = name.split('.').at(-1).toLowerCase()
  const lang =
    {
      rs: 'rust',
      md: 'markdown',
      toml: 'ini',
      py: 'python',
      sh: 'bash',
      tsx: 'typescript',
      jsx: 'javascript',
      vue: 'html',
    }[ext] || ext
  const code = () => highlight(tab.draft, lang) + '\n'
  container.innerHTML = `<div class="bar editor-bar"><span class="clip" title="${esc(tab.path)}">${esc(tab.path)}</span><small class="dirty"></small>${btn('git', L('Changes', 'Cambios'), 'git-branch', '', 'only')}${lang === 'markdown' ? `<button id="preview" aria-pressed="false">${L('Preview', 'Vista previa')}</button>` : ''}<button id="toggle"></button>
 <button id="undoFile" title="${L('Undo', 'Deshacer')} ⌘Z">${icon('rotate-ccw')}${L('Undo', 'Deshacer')}</button>
 <button id="cancelFile">${L('Cancel', 'Cancelar')}</button>
 <button id="saveFile" class="primary">${L('Save', 'Guardar')} ${esc(shortcut)}</button></div>
 <div class="markdown-preview message scroll" hidden></div>
 <div class="source"><pre class="lines"></pre><div><pre class="paint" aria-hidden="true"></pre><textarea spellcheck="false" autocorrect="off" autocapitalize="off" wrap="off" aria-label="${esc(name)}"></textarea></div></div>
 <footer><span id="position"></span><span>${esc(hljs.getLanguage(lang)?.name || L('Plain text', 'Texto plano'))} · UTF-8</span><span id="mode"></span></footer>`
  const text = $('textarea', container),
    paint = $('.paint', container),
    lines = $('.lines', container),
    button = $('#saveFile', container),
    undo = $('#undoFile', container),
    cancel = $('#cancelFile', container)
  let writing = false,
    edited = false
  text.value = tab.draft
  text.setSelectionRange(tab.cursor || 0, tab.cursor || 0)
  function cursor() {
    if ((tab.cursor || 0) !== text.selectionStart) save()
    tab.cursor = text.selectionStart
    const before = text.value.slice(0, tab.cursor).split('\n')
    $('#position', container).textContent =
      `${L('Ln', 'Lín.')} ${before.length}, Col ${before.at(-1).length + 1}`
  }
  function draw() {
    const dirty = tab.draft !== tab.original
    text.readOnly = !tab.edit
    $('.dirty', container).textContent = dirty ? L('Unsaved', 'Sin guardar') : ''
    button.hidden = cancel.hidden = !dirty && !tab.edit
    button.disabled = !dirty || writing
    cancel.disabled = writing
    undo.hidden = !tab.edit || $('.source', container).hidden
    undo.disabled = !edited || writing
    $('#toggle', container).textContent = tab.edit ? L('View', 'Ver') : L('Edit', 'Editar')
    $('#mode', container).textContent = tab.edit ? L('Editing', 'Edición') : L('Read only', 'Solo lectura')
    paint.innerHTML = code()
    lines.textContent = text.value
      .split('\n')
      .map((_, i) => i + 1)
      .join('\n')
    cursor()
    text.onscroll()
  }
  text.scrollTop = tab.scrollTop || 0
  text.scrollLeft = tab.scrollLeft || 0
  text.onscroll = () => {
    lines.scrollTop = paint.scrollTop = text.scrollTop
    paint.scrollLeft = text.scrollLeft
    if ((tab.scrollTop || 0) !== text.scrollTop || (tab.scrollLeft || 0) !== text.scrollLeft) {
      tab.scrollTop = text.scrollTop
      tab.scrollLeft = text.scrollLeft
      save()
    }
  }
  text.onkeyup = text.onclick = cursor
  const preview = $('#preview', container)
  if (preview)
    preview.onclick = () => {
      const output = $('.markdown-preview', container)
      output.hidden = !output.hidden
      preview.setAttribute('aria-pressed', String(!output.hidden))
      $('.source', container).hidden = !output.hidden
      $('#toggle', container).hidden = !output.hidden
      undo.hidden = !tab.edit || !output.hidden
      output.innerHTML = output.hidden ? '' : markdown(tab.draft)
      icons()
    }
  text.oninput = () => {
    edited = true
    tab.draft = tab.original.includes('\r\n') ? text.value.replaceAll('\n', '\r\n') : text.value
    draw()
    save()
  }
  undo.onclick = () => {
    text.focus()
    if (!document.execCommand('undo')) undo.disabled = true
  }
  cancel.onclick = () => {
    const reset = () => {
      if ($('.source', container).hidden) preview.click()
      tab.edit = edited = false
      text.value = tab.draft = tab.original
      draw()
      save()
    }
    if (tab.draft === tab.original) return reset()
    confirmAction(
      L('Discard unsaved changes?', '¿Descartar los cambios sin guardar?'),
      L(`Restore the last saved version of ${name}?`, `¿Restaurar la última versión guardada de ${name}?`),
      reset,
      L('Discard', 'Descartar'),
    )
  }
  $('#toggle', container).onclick = () => {
    tab.edit = !tab.edit
    draw()
    text.focus()
    save()
  }
  button.onclick = safe(async () => {
    const value = tab.draft
    writing = true
    draw()
    try {
      await api('write', { project: tab.project, path: tab.path, original: tab.original, text: value })
      tab.original = value
      save()
      notice(L('Saved', 'Guardado'))
    } finally {
      writing = false
      if (button.isConnected) draw()
    }
  })
  draw()
}
