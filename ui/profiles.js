import { Terminal } from '@xterm/xterm'
import { $, $$, api, esc, form, icon, icons, input, L, modal, options, select } from './core.js'

const names = new Map()
const scope = (target) => JSON.stringify([target?.host || '', target?.exe])
export function profileName(target, id) {
  return (
    names.get(scope(target))?.get(id) ||
    (id === 'default' ? 'Hermes' : id.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()))
  )
}
export function profileOptions(target, ids = target?.profiles || ['default']) {
  const pairs = ids.map((id) => [id, profileName(target, id)])
  return pairs.map(([id, name]) => [
    id,
    pairs.some(([other, label]) => other !== id && label === name) ? `${name} (${id})` : name,
  ])
}
function remember(target, profiles) {
  names.set(scope(target), new Map(profiles.map((p) => [p.id, p.name?.trim()])))
}
export async function loadProfileNames(target, refresh) {
  if (!target || names.has(scope(target))) return
  names.set(scope(target), new Map())
  try {
    const { profiles } = await request({
      project: target.id,
      exe: target.exe,
      host: target.host,
      action: 'list',
    })
    if (names.get(scope(target)).size) return
    remember(target, profiles)
    refresh()
  } catch {
    // Older installations may only expose profile IDs.
  }
}

const messages = () => ({
  installation: L(
    'Check the saved Hermes installation and its runtime.',
    'Verifica la instalación guardada y el entorno de Hermes.',
  ),
  create: L(
    'Could not create the profile. Check the ID is available.',
    'No se pudo crear el perfil. Comprueba que el ID esté disponible.',
  ),
  conflict: L(
    'The profile changed. Reopen it before saving.',
    'El perfil cambió. Vuelve a abrirlo antes de guardar.',
  ),
  inline: L(
    'Move inline credentials to Hermes auth before switching providers.',
    'Pasa las credenciales del modelo a Hermes auth antes de cambiar de proveedor.',
  ),
  file: L(
    'This file is missing, linked or too large.',
    'El archivo no existe, es un enlace o es demasiado grande.',
  ),
  model: L('Check the provider and model IDs.', 'Revisa los identificadores de proveedor y modelo.'),
})
async function request(args) {
  const result = await api('profileSettings', args)
  if (result?.error)
    throw Error(
      messages()[result.error] ||
        L(
          'Hermes refused this change. Check the profile and values.',
          'Hermes rechazó la operación. Revisa el perfil y los valores.',
        ),
    )
  return result
}

export function setupProfiles(parent, installs, projects, refreshProjects) {
  const root = $('#profile-manager', parent)
  const targets = installs.map((p, installation) => ({ ...p, installation }))
  const same = (a, b) => a.host === b.host && a.exe === b.exe
  for (const p of projects) if (!targets.some((i) => same(i, p))) targets.push({ ...p, project: p.id })
  if (!targets.length) {
    root.textContent = L(
      'Save an installation under Hermes first.',
      'Primero guarda una instalación en Hermes.',
    )
    return
  }
  root.innerHTML = `<div class="field-row">${select(
    'profileHost',
    L('Installation', 'Instalación'),
    targets.map((t, i) => [
      String(i),
      [...new Set([t.name, t.host || L('This Mac', 'Este Mac')])].join(' · '),
    ]),
  )}
    <button type="button" aria-label="${L('Refresh profiles', 'Actualizar perfiles')}">${icon('refresh-cw')}</button></div>
    <small role="status"></small><div class="profile-list"></div>`
  const host = $('select', root),
    status = $('[role=status]', root),
    list = $('.profile-list', root)
  let generation = 0
  async function load(preferred) {
    const ticket = ++generation
    const target = targets[host.value]
    const { installation, project, exe, host: destination } = target
    const call = (action, extra = {}) =>
      request({ installation, project, exe, host: destination, action, ...extra })
    status.textContent = L('Reading Hermes profiles…', 'Consultando perfiles de Hermes…')
    list.replaceChildren()
    try {
      const { profiles } = await call('list')
      if (ticket !== generation) return
      remember(target, profiles)
      const ids = profiles.map((p) => p.id)
      const entry = parent.installations.find((i) => same(i, target))
      if (entry) entry.profiles = ids
      status.textContent = ''
      list.innerHTML = `<div class="field-row">${select(
        'profileId',
        L('Profile', 'Perfil'),
        profileOptions(target, ids),
        preferred || target.profile,
      )}
        <button type="button" data-profile="create">${icon('plus')}${L('New', 'Nuevo')}</button></div><div class="profile-actions"></div>
        <p>${L('Changes saved here apply directly to Hermes. Active chats keep their current session.', 'Los cambios se guardan directamente en Hermes. Los chats activos conservan su sesión.')}</p>`
      const picker = $('select', list),
        actions = $('.profile-actions', list)
      function draw() {
        const p = profiles.find((p) => p.id === picker.value)
        if (!p) return
        const row = (id, glyph, title, summary) =>
          `<button type="button" data-profile="${id}">${icon(glyph)}<span>${title}<small>${esc(summary)}</small></span>${icon('chevron-right')}</button>`
        actions.innerHTML =
          row('rename', 'pencil', L('Display name', 'Nombre visible'), profileName(target, p.id)) +
          row(
            'model',
            'bot',
            L('Model and reasoning', 'Modelo y razonamiento'),
            [p.provider, p.model].filter(Boolean).join(' · ') || L('Choose a model', 'Elegir modelo'),
          ) +
          row(
            'connect',
            'shield',
            L('Providers and credentials', 'Proveedores y credenciales'),
            L('Manage connections or add a provider', 'Gestiona conexiones o agrega un proveedor'),
          ) +
          row(
            'agent',
            'file-text',
            L('Personality and memory', 'Personalidad y memoria'),
            L('Instructions, SOUL.md and memory files', 'Instrucciones, SOUL.md y archivos de memoria'),
          ) +
          row(
            'voice',
            'volume-2',
            L('Voice', 'Voz'),
            L('Speech synthesis, transcription and devices', 'Síntesis, transcripción y dispositivos'),
          )
        icons()
      }
      picker.onchange = () => {
        generation++
        status.textContent = ''
        draw()
      }
      draw()
      list.onclick = async (e) => {
        const button = e.target.closest('[data-profile]')
        if (!button) return
        const page = button.dataset.profile,
          profile = picker.value
        const p = profiles.find((p) => p.id === profile)
        const title = $('span', button)?.firstChild.textContent
        const run = (action, extra) => call(action, { profile, ...extra })
        if (page === 'create' || page === 'rename') {
          const create = page === 'create'
          return form(
            create ? L('New profile', 'Nuevo perfil') : title,
            input(
              'name',
              create ? L('Profile ID', 'ID del perfil') : L('Display name', 'Nombre visible'),
              create ? '' : profileName(target, profile),
              create
                ? 'required pattern="[a-z][a-z0-9_\\-]{0,62}" placeholder="code-review"'
                : 'required maxlength="64"',
            ) +
              `<small>${create ? L('Use lowercase letters, numbers, hyphens or underscores. Credentials are not copied.', 'Usa minúsculas, números, guiones o guiones bajos. Las credenciales no se copian.') : L('The ID stays the same to preserve chats and connections.', 'El ID se conserva para mantener los chats y las conexiones.')}</small>`,
            async ({ name }, el) => {
              const submit = $('[type=submit]', el)
              const original = submit.textContent
              const field = el.elements.namedItem('name')
              field.readOnly = true
              $('output', el).textContent = ''
              submit.setAttribute('aria-busy', 'true')
              submit.textContent = create
                ? L('Creating profile…', 'Creando perfil…')
                : L('Renaming…', 'Renombrando…')
              try {
                await run(page, { name: name.trim() })
              } catch (err) {
                field.readOnly = false
                submit.removeAttribute('aria-busy')
                submit.textContent = original
                throw err
              }
              const existing = projects.find((i) => same(i, target))
              await load(create ? name.trim() : profile)
              if (create && existing)
                try {
                  await refreshProjects(existing)
                } catch {
                  status.textContent = L(
                    'Profile created. Refresh project settings to use it.',
                    'Perfil creado. Actualiza los ajustes del proyecto para usarlo.',
                  )
                }
            },
            create ? L('Create', 'Crear') : L('Rename', 'Renombrar'),
          )
        }
        const wait = ++generation
        status.textContent = L('Reading settings…', 'Consultando configuración…')
        try {
          const data = await run('read', { page })
          if (wait !== generation || !parent.isConnected || !modal.open || picker.value !== profile) return
          status.textContent = ''
          edit(page, `${title} · ${profileName(target, profile)}`, data, run, () => load(profile))
        } catch (err) {
          if (wait === generation) status.textContent = err.message
        }
      }
    } catch (err) {
      if (ticket === generation) status.textContent = err.message
    }
  }
  host.onchange = $('button', root).onclick = () => load()
  icons()
  load()
}

// Keep provider-specific presets in step with Hermes Desktop. Custom IDs stay editable.
const voicePresets = {
  'tts.edge.voice':
    'es-ES-ElviraNeural es-ES-AlvaroNeural es-MX-DaliaNeural es-MX-JorgeNeural es-AR-ElenaNeural es-AR-TomasNeural en-US-AriaNeural en-US-JennyNeural en-US-AndrewNeural en-US-BrianNeural en-US-GuyNeural en-GB-SoniaNeural',
  'tts.openai.model': 'gpt-4o-mini-tts tts-1 tts-1-hd',
  'tts.openai.voice': 'alloy ash coral echo fable nova onyx sage shimmer ballad verse marin cedar',
  'tts.xai.voice_id': 'eve ara rex sal leo',
  'tts.gemini.model': 'gemini-2.5-flash-preview-tts gemini-2.5-pro-preview-tts',
  'tts.gemini.voice':
    'Zephyr Puck Charon Kore Fenrir Leda Orus Aoede Callirrhoe Autonoe Enceladus Iapetus Umbriel Algieba Despina Erinome Algenib Rasalgethi Laomedeia Achernar Alnilam Schedar Gacrux Pulcherrima Achird Zubenelgenubi Vindemiatrix Sadachbia Sadaltager Sulafat',
  'tts.elevenlabs.model_id':
    'eleven_v3 eleven_ttv_v3 eleven_multilingual_v2 eleven_turbo_v2 eleven_turbo_v2_5 eleven_flash_v2 eleven_flash_v2_5',
  'tts.minimax.model': 'speech-02-hd speech-02-turbo',
  'tts.mistral.model': 'voxtral-mini-tts-2603',
  'tts.kittentts.model':
    'KittenML/kitten-tts-nano-0.8-int8 KittenML/kitten-tts-micro-0.8-int8 KittenML/kitten-tts-mini-0.8-int8',
  'tts.kittentts.voice': 'Jasper',
  'tts.piper.voice': 'en_US-lessac-medium en_US-amy-medium en_US-ryan-high en_GB-alan-medium',
  'tts.neutts.model': 'neuphonic/neutts-air-q4-gguf neuphonic/neutts-air-q8-gguf neuphonic/neutts-air',
  'stt.local.model': 'tiny base small medium large-v3 turbo',
  'stt.groq.model': 'whisper-large-v3-turbo whisper-large-v3',
  'stt.elevenlabs.model_id': 'scribe_v2 scribe_v1',
  'stt.openai.model': 'whisper-1 gpt-4o-mini-transcribe gpt-4o-transcribe gpt-transcribe',
  'stt.xai.model': 'grok-voice-transcribe-2.0 grok-voice-transcribe-1.0',
  'stt.mistral.model': 'voxtral-mini-latest voxtral-mini-2602',
  'stt.gemini.model': 'gemini-transcribe-1',
}
function customSelect(key, label, items, value, empty) {
  const choices = [...new Set([...items, value])].filter(Boolean)
  const rows = choices.map((item) => [item, item])
  if (key.endsWith('.language')) {
    const languages = new Intl.DisplayNames([document.documentElement.lang], { type: 'language' })
    for (const row of rows) if (/^[a-z]{2}$/.test(row[0])) row[1] = languages.of(row[0])
  }
  return select(key, label, [['', empty], ...rows, ['__custom__', L('Custom…', 'Personalizado…')]], value)
}

function edit(page, title, data, run, reload) {
  const v = data.values
  const area = (key, label) =>
    `<label>${label}<textarea name="${key}" rows="5" maxlength="32000">${esc(v[key])}</textarea></label>`
  const flag = (key, label) =>
    `<label class="check"><input type="checkbox" name="${key}" ${v[key] ? 'checked' : ''}>${label}</label>`
  const providerLabel = (id) => data.labels?.[id] || id
  const configured = new Set([...(data.configured || []), ...(data.connections || []).map((c) => c.provider)])
  const providerGroup = (title, ids) => {
    const rows = ids
      .filter(Boolean)
      .map((id) => [id, providerLabel(id)])
      .sort((a, b) => a[1].localeCompare(b[1]))
    return rows.length
      ? `<optgroup label="${esc(title)}">${options(rows, v['model.provider'])}</optgroup>`
      : ''
  }
  const other = [...new Set([v['model.provider'], ...data.providers])].filter((id) => !configured.has(id))
  const provider = `<label>${L('Provider', 'Proveedor')}<select name="model.provider" required>
    ${options([['', L('Choose a provider', 'Elige un proveedor')]])}
    ${providerGroup(L('Configured', 'Configurados'), [...configured])}
    ${providerGroup(L('Other providers', 'Otros proveedores'), other)}
  </select></label>`
  const automatic = L('Automatic', 'Automático')
  const voice = (key, label, items) =>
    customSelect(
      key,
      label,
      items ||
        (key.endsWith('.language')
          ? 'es en fr de it pt ja ko zh ru ar hi nl pl tr sv ca uk'.split(' ')
          : voicePresets[key]?.split(' ') || []),
      v[key],
      automatic,
    )
  const pick = (key, label, items) =>
    select(key, label, [['', automatic], ...[...new Set([...items, v[key]])].filter(Boolean)], v[key])
  let fields = ''
  if (page === 'model')
    fields =
      provider +
      '<div class="profile-model"></div>' +
      pick('agent.reasoning_effort', L('Reasoning effort', 'Esfuerzo de razonamiento'), data.efforts) +
      `<small>${L('Available effort levels depend on the model. Switching providers clears the previous endpoint.', 'El esfuerzo disponible depende del modelo. Al cambiar de proveedor se elimina la ruta anterior.')}</small>`
  if (page === 'agent')
    fields =
      pick('display.personality', L('Personality', 'Personalidad'), Object.keys(data.personalities)) +
      `<small class="personality"></small>` +
      area(
        'agent.system_prompt',
        L('System instructions without a personality', 'Instrucciones del sistema sin personalidad'),
      ) +
      area('agent.coding_instructions', L('Coding instructions', 'Instrucciones de programación')) +
      flag('memory.memory_enabled', L('Remember agent notes', 'Recordar notas del agente')) +
      flag(
        'memory.user_profile_enabled',
        L('Remember user preferences', 'Recordar preferencias del usuario'),
      ) +
      `<h3>${L('Profile files', 'Archivos del perfil')}</h3><small>${L('Read only', 'Solo lectura')} · ${esc(data.memory || 'Hermes')}</small>
    <div class="profile-files">${data.files.map((f) => `<button type="button" data-file="${esc(f)}">${esc(f.split('/').at(-1))}</button>`).join('')}</div><pre hidden class="profile-text"></pre>`
  if (page === 'voice') {
    const block = (key, label) =>
      `<h3>${label}</h3>` +
      pick(key + '.provider', L('Provider', 'Proveedor'), data.choices[key]) +
      `<div class="voice-${key}"></div>`
    fields =
      block('tts', L('Read aloud', 'Lectura en voz alta')) +
      block('stt', L('Hermes transcription', 'Transcripción de Hermes')) +
      flag('stt.enabled', L('Enable transcription', 'Activar transcripción')) +
      voice('stt.language', L('Default language', 'Idioma predeterminado')) +
      flag('stt.streaming', L('Streaming transcription', 'Transcripción en directo')) +
      `<small>${L('ADE uses device dictation for drafts. The speaker button uses this profile’s speech service, which may send text to a provider and incur charges.', 'ADE usa el dictado del dispositivo para borradores. El altavoz usa el servicio de voz de este perfil, que puede enviar texto a un proveedor y generar cargos.')}</small>
      <details><summary>${L('Hermes voice sessions', 'Sesiones de voz de Hermes')}</summary><div class="voice-session">` +
      voice('voice.input_device', L('Input device', 'Dispositivo de entrada'), data.choices.input) +
      voice('voice.output_device', L('Output device', 'Dispositivo de salida'), data.choices.output) +
      flag('voice.auto_tts', L('Read replies automatically in Hermes', 'Leer automáticamente en Hermes')) +
      flag('voice.beep_enabled', L('Audio cues', 'Avisos sonoros')) +
      flag('voice.barge_in', L('Allow interruptions', 'Permitir interrupciones')) +
      flag('voice.concise_responses', L('Concise replies', 'Respuestas breves')) +
      area('voice.instructions', L('Voice instructions', 'Instrucciones de voz')) +
      '</div></details>'
  }
  if (page === 'connect')
    fields =
      `<h3>${L('Configured providers', 'Proveedores configurados')}</h3><div class="connections"></div>
       <h3>${L('Connect a provider', 'Conectar un proveedor')}</h3>` +
      provider +
      select('method', L('Authentication', 'Autenticación'), [
        ['api-key', L('API key or token', 'Clave API o token')],
        ['oauth', 'OAuth'],
      ]) +
      `<small>${L('Hermes manages the connection. Enter credentials only when prompted. Some providers share logins across profiles.', 'Hermes gestiona la conexión. Introduce credenciales solo cuando las solicite. Algunos proveedores comparten cuentas entre perfiles.')}</small>`
  const el = form(
    title,
    fields,
    async (q) => {
      if (page === 'connect')
        return login(
          title,
          run,
          { provider: q['model.provider'], method: q.method, preferred: el.preferred },
          el.parentForm,
        )
      const changes = {}
      for (const node of el.elements) {
        if (
          !Object.hasOwn(v, node.name) ||
          node.disabled ||
          (node.tagName === 'SELECT' && node.value === '__custom__')
        )
          continue
        const value = node.type === 'checkbox' ? node.checked : node.value
        if (value !== v[node.name]) changes[node.name] = value
      }
      if (Object.keys(changes).length) {
        await run('save', { changes, version: data.version })
        await reload()
      }
    },
    page === 'connect' ? L('Connect', 'Conectar') : L('Save profile', 'Guardar perfil'),
  )
  el.classList.add('profile-editor')
  el.addEventListener('change', ({ target }) => {
    if (target.tagName !== 'SELECT') return
    target.parentElement.querySelector('input[data-custom]')?.remove()
    if (target.value === '__custom__') {
      const field = document.createElement('input')
      field.dataset.custom = ''
      field.required = true
      field.name = target.name
      field.setAttribute('aria-label', L('Custom value', 'Valor personalizado'))
      target.parentElement.append(field)
      field.focus()
    }
  })
  if (page === 'agent') {
    const field = el.elements.namedItem('display.personality')
    field.onchange = () => ($('.personality', el).textContent = data.personalities[field.value] || '')
    field.onchange()
  }
  if (page === 'model' || page === 'connect') {
    const field = el.elements.namedItem('model.provider')
    field.onchange = () => {
      if (page === 'model') {
        const models = Array.isArray(data.models[field.value]) ? data.models[field.value] : []
        const current = field.value === v['model.provider'] ? v['model.default'] : ''
        const box = $('.profile-model', el)
        box.innerHTML = customSelect(
          'model.default',
          L('Model', 'Modelo'),
          models,
          current,
          L('Choose a model', 'Elige un modelo'),
        )
        $('select', box).required = true
      } else {
        el.preferred = false
        $('output', el).textContent = ''
        const oauth = data.oauth.includes(field.value)
        el.elements.method.value = oauth ? 'oauth' : 'api-key'
        el.elements.method.querySelector('[value=oauth]').disabled = !oauth
      }
    }
    field.onchange()
    if (page === 'connect') connections(el, data, run, providerLabel)
  }
  if (page === 'voice')
    for (const section of ['tts', 'stt']) {
      const field = el.elements.namedItem(section + '.provider')
      const labels = {
        voice: L('Voice', 'Voz'),
        voice_id: L('Voice ID', 'ID de voz'),
        model: L('Model', 'Modelo'),
        model_id: L('Model ID', 'ID de modelo'),
        instructions: L('Instructions', 'Instrucciones'),
        initial_prompt: L('Initial prompt', 'Instrucciones iniciales'),
        language: L('Language override', 'Idioma específico'),
      }
      field.onchange = () => {
        const prefix = `${section}.${field.value}.`
        const group = $('.voice-' + section, el)
        group.innerHTML = Object.keys(v)
          .filter((k) => k.startsWith(prefix))
          .map((k) => {
            const label = labels[k.slice(prefix.length)]
            return /instructions|initial_prompt/.test(k) ? area(k, label) : voice(k, label)
          })
          .join('')
        const model = $('[name="tts.openai.model"]', group)
        const speaker = $('[name="tts.openai.voice"]', group)
        if (model && speaker) {
          model.onchange = (event) => {
            const legacy = ['tts-1', 'tts-1-hd'].includes(model.value)
            for (const option of speaker.options)
              option.disabled = legacy && ['ballad', 'verse', 'marin', 'cedar'].includes(option.value)
            if (event && speaker.selectedOptions[0]?.disabled) speaker.value = 'alloy'
          }
          model.onchange()
        }
      }
      field.onchange()
    }
  for (const button of $$('[data-file]', el))
    button.onclick = async () => {
      const box = $('.profile-text', el)
      box.hidden = false
      box.textContent = L('Reading…', 'Leyendo…')
      const file = (box.dataset.file = button.dataset.file)
      try {
        const result = await run('file', { file })
        if (box.dataset.file === file) box.textContent = result.text || L('Empty file', 'Archivo vacío')
      } catch (err) {
        if (box.dataset.file === file) box.textContent = err.message
      }
    }
}

function connections(el, data, run, label) {
  const box = $('.connections', el)
  const rows = data.connections || []
  const method = (c) =>
    c.method === 'oauth'
      ? 'OAuth'
      : c.method === 'api-key'
        ? L('API key or token', 'Clave API o token')
        : L('External', 'Externa')
  const name = (c) => `${label(c.provider)}${c.count > 1 ? ` · #${c.position}` : ''}`
  const edit = L('Update', 'Actualizar')
  const remove = L('Remove', 'Eliminar')
  const prefer = L('Use first', 'Usar primero')
  box.innerHTML =
    rows
      .map(
        (c, i) => `<div data-connection="${i}">
    <span><b>${esc(name(c))}</b><small>${method(c)}${c.inherited ? L(' · Inherited', ' · Heredada') : !c.removable ? L(' · Managed externally', ' · Gestión externa') : ''}</small></span>
    ${c.position > 1 && c.removable ? `<button type="button" data-prefer>${prefer}</button>` : ''}
    <button type="button" data-update>${edit}</button>
    ${c.removable ? `<button type="button" data-remove-credential aria-label="${remove} · ${esc(name(c))}">${icon('trash-2')}</button>` : ''}
    </div>`,
      )
      .join('') || `<small>${L('No connections found.', 'No se encontraron conexiones.')}</small>`
  icons()
  box.onclick = (e) => {
    const button = e.target.closest('button')
    if (!button) return
    const row = rows[button.closest('[data-connection]').dataset.connection]
    if (button.hasAttribute('data-update')) {
      const provider = el.elements.namedItem('model.provider')
      provider.value = row.provider
      provider.onchange()
      if (row.method !== 'external') el.elements.method.value = row.method
      el.preferred = true
      $('output', el).textContent = L(
        'Hermes will try the new credential first. You can remove the previous one after checking it works.',
        'Hermes probará primero la credencial nueva. Puedes eliminar la anterior después de comprobar que funciona.',
      )
      el.elements.method.focus()
      return
    }
    const deleting = button.hasAttribute('data-remove-credential')
    const action = deleting ? 'remove' : 'prefer'
    const text = deleting
      ? L(
          'Hermes will remove this credential and its saved source. Other profiles sharing this login may lose access.',
          'Hermes eliminará esta credencial y su origen guardado. Otros perfiles que compartan esta conexión podrían perder el acceso.',
        )
      : L(
          'Hermes will try this credential before the others for this provider.',
          'Hermes probará esta credencial antes que las demás para este proveedor.',
        )
    const verb = deleting ? remove : prefer
    form(
      `${verb} · ${name(row)}`,
      `<p>${text}</p>`,
      async () => {
        await run(action, { provider: row.provider, credential: row.id, confirmed: true })
        box.textContent = L('Refreshing…', 'Actualizando…')
        try {
          connections(el, await run('read', { page: 'connect' }), run, label)
        } catch (err) {
          box.textContent = err.message
        }
      },
      verb,
      el,
    )
  }
}

async function login(title, run, args, parent) {
  const { login } = await run('connect', args)
  const stop = () => run('stop', { login }).catch(() => {})
  if (!modal.open || $('form', modal)?.parentForm !== parent) return stop()
  const el = form(
    title,
    `<div class="auth-terminal"></div><small role="status">${L('Follow the Hermes prompt. Closing cancels the connection.', 'Sigue las indicaciones de Hermes. Al cerrar se cancela la conexión.')}</small>`,
    null,
    undefined,
    parent,
  )
  el.classList.add('profile-editor')
  const term = new Terminal({ cols: 80, rows: 16, fontSize: 12, scrollback: 100 })
  term.open($('.auth-terminal', el))
  term.focus()
  let input = '',
    closed = false,
    done = false
  term.onData((text) => {
    if (!done) input += text
  })
  const watch = new MutationObserver(() => {
    if (modal.open && el.isConnected) return
    watch.disconnect()
    closed = true
    term.dispose()
    if (!done) stop()
  })
  watch.observe(modal, { childList: true, attributes: true, attributeFilter: ['open'] })
  async function poll() {
    if (closed) return
    try {
      const pending = run('poll', { login, input })
      input = ''
      const result = await pending
      if (closed) return
      if (result.bytes.length) term.write(new Uint8Array(result.bytes))
      if (result.done == null) return setTimeout(poll, 120)
      done = true
      $('header button', el).focus()
      $('[role=status]', el).textContent = result.done
        ? L('Connected. You can close this window.', 'Conectado. Puedes cerrar esta ventana.')
        : L(
            'Connection failed. Check the provider and method.',
            'Error de conexión. Revisa el proveedor y el método.',
          )
    } catch {
      if (!closed) $('[role=status]', el).textContent = L('Connection interrupted.', 'Conexión interrumpida.')
    }
  }
  poll()
}
