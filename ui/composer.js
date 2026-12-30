import { $, $$, L, esc, literal } from './core.js'

// Only the saved draft and the outgoing message contain Markdown fences.
// Each code field owns its content independently of the surrounding prose.
export function composer(root, initial, changed) {
  const placeholder = root.dataset.placeholder
  const fields = () => $$('textarea', root)
  const last = () => $('#prompt', root)

  function size(field) {
    field.rows = Math.min(10, Math.max(field.closest('.prompt-code') ? 3 : 1, field.value.split('\n').length))
    if (root.childElementCount === 1) field.rows = Math.max(3, field.rows)
  }
  function prose(value) {
    const field = document.createElement('textarea')
    field.setAttribute('aria-label', L('Message', 'Mensaje'))
    field.setAttribute('autocorrect', 'off')
    field.setAttribute('autocapitalize', 'off')
    field.spellcheck = false
    field.value = value
    return field
  }
  function code(value, language, fence = '```') {
    const block = document.createElement('section')
    block.className = 'prompt-code'
    block.dataset.language = language
    block.dataset.fence = fence
    const label = L('Code block', 'Bloque de código')
    block.innerHTML = `<header><span class="clip">${esc(language.trim() || label)}</span>
      <button type="button" class="exit-block">${L('Exit block', 'Salir del bloque')} <kbd>Esc</kbd></button>
      <button type="button" class="unwrap-block">${L('Remove block', 'Quitar bloque')}</button></header>
      <textarea ${literal} aria-label="${label}" placeholder="${L('Write code or text…', 'Escribe código o texto…')}"></textarea>`
    $('textarea', block).value = value
    $('.exit-block', block).onclick = () => focus(block.nextElementSibling, 0)
    $('.unwrap-block', block).onclick = () => {
      const before = block.previousElementSibling,
        after = block.nextElementSibling
      const parts = [before.value, $('textarea', block).value, after.value].filter(Boolean)
      const pos = before.value.length
      before.value = parts.join('\n')
      after.remove()
      block.remove()
      refresh()
      focus(before, pos)
      changed(read())
    }
    return block
  }
  function focus(field, pos) {
    field.focus()
    field.setSelectionRange(pos, pos)
  }
  function refresh() {
    const tail = root.lastElementChild
    tail.id = 'prompt'
    tail.placeholder =
      root.childElementCount === 1 ? placeholder : L('Continue writing…', 'Continúa escribiendo…')
    fields().forEach(size)
  }
  function read() {
    const parts = []
    for (const part of root.children) {
      if (part.matches('textarea')) {
        if (part.value) parts.push(part.value)
        continue
      }
      const value = $('textarea', part).value
      let fence = part.dataset.fence
      for (const match of value.matchAll(/^ {0,3}(`{3,})[ \t]*$/gm)) {
        if (match[1].length >= fence.length) fence = match[1] + '`'
      }
      parts.push(fence + part.dataset.language + '\n' + value + '\n' + fence)
    }
    return parts.join('\n')
  }
  function parse(value) {
    const parts = []
    let offset = 0
    for (const match of value.matchAll(/^ {0,3}(`{3,})([^`\n]*)\n([\s\S]*?)^ {0,3}\1`*[ \t]*$/gm)) {
      parts.push(prose(value.slice(offset, match.index).replace(/\n$/, '')))
      parts.push(code(match[3].replace(/\n$/, ''), match[2], match[1]))
      offset = match.index + match[0].length + 1
    }
    parts.push(prose(value.slice(offset)))
    return parts
  }
  function set(value) {
    root.replaceChildren(...parse(value))
    refresh()
  }
  root.oninput = (e) => {
    const field = e.target,
      pos = field.selectionStart
    if (!field.closest('.prompt-code') && !e.isComposing && field.value.includes('```')) {
      if ((e.data === '`' || e.data === '```') && field.value.slice(pos - 3, pos) === '```') {
        const block = code('', '')
        const after = prose(field.value.slice(pos))
        field.value = field.value.slice(0, pos - 3).replace(/\n$/, '')
        field.removeAttribute('id')
        field.placeholder = ''
        field.after(block, after)
        refresh()
        focus($('textarea', block), 0)
      } else {
        const parts = parse(field.value)
        if (parts.length > 1) {
          field.replaceWith(...parts)
          refresh()
          focus(parts.at(-1), parts.at(-1).value.length)
        }
      }
    }
    if (field.isConnected) size(field)
    changed(read())
  }
  set(initial)
  return { set, last, focus }
}
