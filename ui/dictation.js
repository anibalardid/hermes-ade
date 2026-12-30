import { $, L, notice, uid } from './core.js'

// Keep the recognizer and insertion range local to the mounted composer.
export function dictation(editor, button, status) {
  let field, cancel, stop
  const label = L('Dictate message', 'Dictar mensaje')
  const native = window.adeDictation && window.ipc
  editor.addEventListener('focusin', (e) => {
    if (e.target.matches('textarea') && e.target !== field) {
      cancel?.()
      field = e.target
    }
  })

  function start() {
    const Speech = window.SpeechRecognition || window.webkitSpeechRecognition
    if (!native && !Speech) {
      $('#prompt', editor).focus()
      return notice(
        L(
          'Speech recognition is unavailable here. Use your keyboard’s dictation.',
          'El reconocimiento de voz no está disponible aquí. Usa el dictado del teclado.',
        ),
      )
    }
    if (!field?.isConnected) field = $('#prompt', editor)
    const id = uid(),
      target = field
    const start = target.selectionStart
    let end = target.selectionEnd,
      recognition,
      timer,
      finished = false
    const before = target.value.slice(0, start),
      after = target.value.slice(end)
    function finish(error) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      window.removeEventListener('ade-speech', speech)
      window.removeEventListener('pagehide', abort)
      document.removeEventListener('visibilitychange', visibility)
      editor.removeEventListener('input', edited)
      cancel = stop = null
      status.textContent = ''
      button.disabled = false
      button.setAttribute('aria-pressed', 'false')
      button.setAttribute('aria-label', label)
      button.title = label
      if (error === 'dictation-disabled')
        return notice(
          L(
            'Enable Dictation in System Settings → Keyboard → Dictation.',
            'Activa el dictado en Ajustes del Sistema → Teclado → Dictado.',
          ),
        )
      if (error === 'no-speech')
        return notice(
          L(
            'No speech detected. Check the microphone input.',
            'No se detectó voz. Revisa la entrada del micrófono.',
          ),
        )
      if (error)
        notice(
          error === 'not-allowed' || error === 'service-not-allowed'
            ? L(
                'Allow microphone and speech recognition access, then try again.',
                'Permite el acceso al micrófono y al reconocimiento de voz y vuelve a intentarlo.',
              )
            : L(
                'Dictation stopped. Check your microphone and speech service.',
                'El dictado se detuvo. Revisa el micrófono y el servicio de voz.',
              ),
        )
    }
    const post = (start) => native.postMessage('dictate:' + JSON.stringify({ id, start }))
    function abort() {
      finish()
      if (native) post(false)
      else recognition?.abort()
    }
    function visibility() {
      if (document.hidden) abort()
    }
    function edited(e) {
      if (e.isTrusted) abort()
    }
    function speech({ detail }) {
      if (detail.id === id) update(detail.event)
    }
    function update({ text, error, listening, end: done }) {
      if (finished) return
      if (!target.isConnected) return abort()
      if (error || done) return finish(error)
      if (listening) status.textContent = L('Listening…', 'Escuchando…')
      if (!text?.trim()) return
      // Both recognizers revise the current phrase; replace only the dictated range.
      const value = (/\S$/.test(before) ? ' ' : '') + text.trim() + (/^[\p{L}\p{N}]/u.test(after) ? ' ' : '')
      target.setRangeText(value, start, end, 'end')
      end = start + value.length
      target.dispatchEvent(new Event('input', { bubbles: true }))
      target.scrollTop = target.scrollHeight
    }
    cancel = abort
    stop = () => {
      button.disabled = true
      status.textContent = L('Finishing…', 'Finalizando…')
      clearTimeout(timer)
      timer = setTimeout(abort, 4000)
      if (native) post(false)
      else recognition.stop()
    }
    status.textContent = L('Starting microphone…', 'Iniciando micrófono…')
    button.title = L('Stop dictation', 'Detener dictado')
    button.setAttribute('aria-label', button.title)
    button.setAttribute('aria-pressed', 'true')
    window.addEventListener('pagehide', abort)
    document.addEventListener('visibilitychange', visibility)
    editor.addEventListener('input', edited)
    timer = setTimeout(stop, 60000)
    try {
      if (native) {
        window.addEventListener('ade-speech', speech)
        return post(true)
      }
      recognition = new Speech()
      recognition.lang = L('en-US', 'es-ES')
      recognition.continuous = true
      recognition.interimResults = true
      recognition.onstart = () => update({ listening: true })
      recognition.onresult = (e) =>
        update({ text: Array.from(e.results, (result) => result[0].transcript.trim()).join(' ') })
      recognition.onerror = (e) => finish(e.error)
      recognition.onend = () => finish()
      recognition.start()
    } catch {
      finish('unavailable')
    }
  }
  button.onclick = () => (stop ? stop() : start())
  return {
    cancel: () => cancel?.(),
    get active() {
      return !!stop
    },
  }
}
