import { $, $$, L, esc, icon, safe } from './core.js'

// Keep unfinished answers in this window, separate from the normal prompt and queue.
const drafts = new Map()
export const isQuestion = (r) => r.method === 'elicitation/create'

export function discardSettledAnswers(chats) {
  for (const [id, draft] of drafts) {
    if (!chats[id]?.pending.some((r) => r.questionId === draft.questionId)) drafts.delete(id)
  }
}

export function showQuestion(panel, chat, reply) {
  const request = chat.pending.find(isQuestion)
  if (panel.questionId === request?.questionId) return
  panel.questionId = request?.questionId
  panel.replaceChildren()
  if (!request) return

  const { questionId, params } = request
  const schema = params.requestedSchema.properties.answer
  const multi = schema.type === 'array'
  const options = (multi ? schema.items : schema).enum || []
  let draft = drafts.get(chat.id)
  if (draft?.questionId !== questionId) {
    draft = { questionId, selected: [], custom: !options.length, text: '' }
    drafts.set(chat.id, draft)
  }
  const choices = options.map((label, index) => {
    const name = label.replace(/\s*\(Recommended\)$/i, '')
    const badge = name !== label ? `<small>${L('Recommended', 'Recomendado')}</small>` : ''
    return `<label><input type="${multi ? 'checkbox' : 'radio'}" name="choice" value="${index}" ${draft.selected.includes(index) ? 'checked' : ''}><span>${esc(name)}</span>${badge}</label>`
  })
  panel.innerHTML = `<strong id="question">${esc(params.message)}</strong>
    <div class="answers">
      <div role="${multi ? 'group' : 'radiogroup'}" aria-labelledby="question">${choices.join('')}</div>
      <button type="button" class="other">${L('Other…', 'Otra…')}</button>
    </div>
    <div class="custom">
      <textarea rows="3" aria-labelledby="question" placeholder="${L('Type your answer…', 'Escribe tu respuesta…')}"></textarea>
      ${options.length ? `<button type="button" class="back">${icon('arrow-left')}${L('Back to options', 'Volver a las opciones')}</button>` : ''}
    </div>
    <footer><button type="button" class="skip">${L('Skip', 'Omitir')}</button>
    <button type="button" class="primary">${L('Confirm', 'Confirmar')}${icon('arrow-up')}</button></footer>`
  const text = $('textarea', panel)
  const confirm = $('.primary', panel)
  const skip = $('.skip', panel)
  const other = $('.other', panel)
  const back = $('.back', panel)
  const answers = $('.answers', panel)
  text.value = draft.text
  function update() {
    answers.hidden = draft.custom
    $('.custom', panel).hidden = !draft.custom
    confirm.disabled = skip.disabled || (draft.custom ? !draft.text.trim() : !draft.selected.length)
  }
  answers.onchange = () => {
    draft.selected = $$('input:checked', panel).map((el) => Number(el.value))
    update()
  }
  text.oninput = () => {
    draft.text = text.value
    update()
  }
  other.onclick = () => {
    draft.custom = true
    update()
    text.focus()
  }
  if (back)
    back.onclick = () => {
      draft.custom = false
      update()
      other.focus()
    }
  const submit = safe(async (omit) => {
    if (skip.disabled) return
    const values = draft.custom ? [draft.text.trim()] : draft.selected.map((i) => options[i])
    skip.disabled = true
    update()
    try {
      await reply({
        id: chat.id,
        request: request.id,
        questionId,
        ...(omit ? { skip: true } : { answer: multi ? values : values[0] }),
      })
    } finally {
      skip.disabled = false
      if (panel.questionId === questionId) update()
    }
  })
  skip.onclick = () => submit(true)
  confirm.onclick = () => submit(false)
  update()
}
