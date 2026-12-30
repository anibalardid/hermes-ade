import { $, $$, api, btn, esc, form, icon, icons, literal, L, notice } from './core.js'
import { fileIcon } from './files.js'

function commands() {
  return {
    stage: [L('Stage', 'Preparar'), 'plus'],
    unstage: [L('Unstage', 'Quitar de preparación'), 'minus'],
    discard: [L('Discard changes', 'Descartar cambios'), 'rotate-ccw'],
    commit: ['Commit', 'check'],
    push: ['Push', 'arrow-up'],
  }
}

function action(op, label, disabled = '') {
  const [name, glyph] = commands()[op]
  return `<button type="button" data-git="${op}" class="${label ? '' : 'only'}"
    title="${esc(disabled || name)}" aria-label="${esc(label || name)}" ${disabled ? 'disabled' : ''}>${icon(glyph)}${label || ''}</button>`
}

const stats = ([plus, minus]) =>
  `<span class="stats"><span class="added">+${plus}</span> <span class="removed">−${minus}</span></span>`

function tree(files, area, flat) {
  const root = { dirs: new Map(), entries: [] }
  for (const file of files) {
    const parts = file.path.replace(/\/$/, '').split('/')
    const name = parts.pop()
    let dir = root
    for (const part of flat ? [] : parts) {
      if (!dir.dirs.has(part)) dir.dirs.set(part, { dirs: new Map(), entries: [] })
      dir = dir.dirs.get(part)
    }
    const code = file.conflict ? 'U' : file[area]
    const tone = 'A?'.includes(code) ? 'added' : 'DU'.includes(code) ? 'removed' : 'dirty'
    const controls =
      file.conflict || file.path.endsWith('/')
        ? ''
        : area === 'index'
          ? action('unstage')
          : (['M', 'D', 'T'].includes(code) ? action('discard') : '') + action('stage')
    const counts = file[area + 'Stats']
    dir.entries.push(`<div class="change" data-entry="${file.id}">
      <button type="button" class="grow" data-git="diff" title="${esc(file.path)}">
      ${fileIcon(name)}<span class="clip">${esc(name)}</span>${flat && parts.length ? `<small class="clip">${esc(parts.join('/'))}</small>` : ''}</button>
      ${counts ? stats(counts) : ''}
      ${controls}<b class="${tone}">${esc(code)}</b></div>`)
  }
  const render = (dir) =>
    [...dir.dirs]
      .map(
        ([part, child]) =>
          `<details open><summary>${icon('chevron-right')}${icon('folder')}<span class="clip">${esc(part)}</span></summary>${render(child)}</details>`,
      )
      .join('') + dir.entries.join('')
  return render(root)
}

export async function git(body, p, openDiff, refresh, space, save) {
  const valid = (s) =>
    Array.isArray(s?.files) &&
    s.files.every((f) => typeof f?.path === 'string') &&
    ['branch', 'head', 'target', 'remote'].every((k) => typeof s.repo?.[k] === 'string')
  let snapshot = await api('git', { project: p.id, review: true })
  if (!body.isConnected) return
  if (!valid(snapshot)) snapshot = await api('git', { project: p.id })
  if (!body.isConnected) return
  if (!valid(snapshot))
    throw Error(
      L(
        'Incomplete Git status. Retry, or restart the background service after finishing active work.',
        'Estado de Git incompleto. Reintenta o reinicia el servicio cuando termines las tareas activas.',
      ),
    )
  const { files, repo, top } = snapshot
  const recent = Array.isArray(snapshot.recent) ? snapshot.recent.filter(Array.isArray) : []
  files.forEach((file, id) => (file.id = id))
  const branch = repo.branch || repo.head.slice(0, 8)
  const destination = repo.remote + '/' + repo.target.replace(/^refs\/heads\//, '')
  const staged = files.filter((f) => f.index && !f.conflict)
  const work = files.filter((f) => f.work && !f.conflict)
  const conflicts = files.filter((f) => f.conflict)
  function group(area, title, items, op, all) {
    return items.length
      ? `<section data-area="${area}"><div class="git-heading">
      <button type="button" data-git="toggle" aria-expanded="true">${icon('chevron-right')}${title}<small>${items.length}</small></button>
      ${op && !conflicts.length ? action(op, all) : ''}</div>
      <div class="git-tree">${tree(items, area, space.flatChanges)}</div></section>`
      : ''
  }
  const commitDisabled = !top
    ? L('Open the repository root to commit', 'Abre la raíz del repositorio para hacer commit')
    : conflicts.length
      ? L('Resolve conflicts first', 'Resuelve los conflictos primero')
      : !staged.length
        ? L('Stage files first', 'Primero prepara archivos')
        : ''
  const pushDisabled =
    repo.remote && repo.remote !== '.'
      ? ''
      : L('Configure a remote branch first', 'Configura una rama remota primero')
  function groups(query = '') {
    const matching = (items) => items.filter((f) => f.path.toLowerCase().includes(query))
    // A filtered list must never offer a bulk operation on invisible paths.
    return (
      group('conflicts', L('Conflicts', 'Conflictos'), matching(conflicts)) +
        group(
          'index',
          L('Staged', 'Preparados'),
          matching(staged),
          !query && 'unstage',
          L('Unstage all', 'Quitar todo'),
        ) +
        group(
          'work',
          L('Changes', 'Cambios'),
          matching(work),
          !query && 'stage',
          L('Stage all', 'Preparar todo'),
        ) ||
      `<p class="empty">${query ? L('No matches', 'Sin resultados') : L('No changes', 'Sin cambios')}</p>`
    )
  }
  const filter = L('Filter changes', 'Filtrar cambios')
  const draftKey = repo.branch ? `branch:${repo.branch}` : `head:${repo.head}`
  const drafts = (space.commitDrafts ??= {})
  const messageLabel = L('Commit message', 'Mensaje del commit')
  const mode = space.flatChanges ? L('Tree view', 'Vista de árbol') : L('List view', 'Vista de lista')
  body.innerHTML = `<div class="bar">${icon('git-branch')}<strong class="clip" title="${esc(branch)}">${esc(branch)}</strong>
    <button class="only" data-git="mode" title="${mode}" aria-label="${mode}">${icon(space.flatChanges ? 'folder-tree' : 'list')}</button>
    ${btn('worktree', L('New worktree and branch', 'Nuevo worktree y rama'), 'plus', '', 'only')}
    ${btn('refresh', L('Refresh', 'Actualizar'), 'refresh-cw', '', 'only')}</div>
    ${repo.remote ? `<div class="destination clip" title="${esc(destination)}">${icon('arrow-up')} ${esc(destination)}</div>` : ''}
    <textarea class="commit-message" ${literal} rows="2" maxlength="4096" placeholder="${messageLabel}" aria-label="${messageLabel}">${esc(drafts[draftKey] || '')}</textarea>
    <div class="git-actions">${action('commit', 'Commit', commitDisabled)}${action('push', 'Push', pushDisabled)}</div>
    ${files.length ? `<input class="search" type="search" ${literal} aria-label="${filter}" placeholder="${filter}">` : ''}
    <div class="changes">${groups()}</div>
    ${
      recent?.length
        ? `<details class="recent" open><summary>${L('Recent commits', 'Commits recientes')}</summary>
    ${recent
      .map(([id, subject, url]) => {
        const hash = `<code>${esc(id)}</code>`
        return `<div title="${esc(subject)}">${icon('git-commit-horizontal')}<span class="clip">${esc(subject)}</span>${url?.startsWith('https://') ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" aria-label="${L('Open commit', 'Abrir commit')} ${esc(id)}">${hash}${icon('external-link')}</a>` : hash}</div>`
      })
      .join('')}</details>`
        : ''
    }`
  icons()
  const input = $('.search', body)
  const draft = $('.commit-message', body)
  draft.oninput = () => {
    if (draft.value) drafts[draftKey] = draft.value
    else delete drafts[draftKey]
    save(150)
  }
  function highlight(path, staged) {
    for (const row of $$('.change', body))
      row.classList.toggle(
        'selected',
        files[row.dataset.entry].path === path &&
          (row.closest('[data-area]').dataset.area === 'index') === staged,
      )
  }
  function selection() {
    const active = space.tabs.find((t) => t.id === space.active)
    if (active?.type === 'diff') highlight(active.path, active.staged)
  }
  selection()
  if (input)
    input.oninput = () => {
      $('.changes', body).innerHTML = groups(input.value.trim().toLowerCase())
      selection()
      icons()
    }
  body.onclick = (e) => {
    const b = e.target.closest('[data-git]')
    if (!b) return
    const op = b.dataset.git
    if (op === 'mode') {
      space.flatChanges = !space.flatChanges
      save()
      return refresh()
    }
    const section = b.closest('[data-area]')
    if (op === 'toggle') {
      const list = $('.git-tree', section)
      list.hidden = !list.hidden
      b.setAttribute('aria-expanded', String(!list.hidden))
      return
    }
    const file = files[b.closest('[data-entry]')?.dataset.entry]
    if (op === 'diff') {
      const staged = section.dataset.area === 'index'
      highlight(file.path, staged)
      return openDiff(file.path, staged)
    }
    const label = b.getAttribute('aria-label')
    const paths = file || op === 'push' ? undefined : (op === 'stage' ? work : staged).map((f) => f.path)
    const target =
      file?.path || (op === 'push' ? `${repo.head.slice(0, 8)} → ${destination}` : paths.join('\n'))
    const extra =
      op === 'discard'
        ? `<p class="removed">${L('Unstaged edits to this file will be lost permanently.', 'Se perderán definitivamente los cambios sin preparar de este archivo.')}</p>`
        : op === 'commit'
          ? `<label>${messageLabel}<textarea ${literal} name="message" maxlength="4096" rows="3" required>${esc(draft.value)}</textarea></label>`
          : ''
    const dialog = form(
      `${L('Confirm', 'Confirmar')}: ${label}`,
      `<small>${esc(p.root)} · ${esc(branch)}</small><pre class="git-target">${esc(target)}</pre>${extra}`,
      async ({ message }) => {
        await api(op, {
          project: p.id,
          repo,
          path: file?.path,
          stamp: file?.stamp,
          message,
          paths,
          confirmed: true,
        })
        if (op === 'commit') {
          delete drafts[draftKey]
          save()
        }
        refresh()
        notice(`${label} · ${L('Done', 'Listo')}`)
      },
      label,
    )
    const message = $('textarea', dialog)
    if (message) {
      message.oninput = () => {
        draft.value = message.value
        draft.oninput()
      }
      message.focus()
    }
  }
}

function diffRows(lines, split) {
  let left,
    right,
    plus = 0,
    minus = 0
  const output = [],
    removed = [],
    added = []
  const reference = L('Add line to chat draft', 'Añadir línea al borrador del chat')
  function cell(line, old, next) {
    if (!line) return '<div></div>'
    const cls = line[0] === '+' ? 'added' : line[0] === '-' ? 'removed' : ''
    const number = (n) => `<span class="line-no">${n ?? ''}</span>`
    const link = next
      ? `<button data-act="lineDraft" data-val="${next}" title="${reference}" aria-label="${reference}: ${next}">${next}</button>`
      : number()
    return `<div class="diff-line ${cls}">${split ? (next ? link : number(old)) : number(old) + link}<code>${esc(line)}</code></div>`
  }
  function flush() {
    for (let i = 0; i < Math.max(removed.length, added.length); i++)
      output.push(`<div class="pair">${removed[i] || cell()}${added[i] || cell()}</div>`)
    removed.length = added.length = 0
  }
  for (const line of lines) {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (hunk) {
      flush()
      left = Number(hunk[1])
      right = Number(hunk[2])
      output.push(`<div class="hunk">${esc(line)}</div>`)
    } else if (left === undefined) continue
    else if (line.startsWith('-')) {
      minus++
      ;(split ? removed : output).push(cell(line, left++))
    } else if (line.startsWith('+')) {
      plus++
      ;(split ? added : output).push(cell(line, null, right++))
    } else if (line.startsWith(' ')) {
      flush()
      output.push(
        split
          ? `<div class="pair">${cell(line, left++)}${cell(line, null, right++)}</div>`
          : cell(line, left++, right++),
      )
    } else if (line) {
      flush()
      output.push(`<div class="meta">${esc(line)}</div>`)
    }
  }
  flush()
  return { html: output.join(''), counts: [plus, minus] }
}

export async function showDiff(container, tab, review, save) {
  const label = tab.staged ? L('Staged', 'Preparados') : L('Changes', 'Cambios')
  const spaceLabel = L('Ignore whitespace', 'Ignorar espacios')
  container.innerHTML = `<div class="bar diff-bar">${icon('file-diff')}<span class="clip" title="${esc(tab.path)}">${esc(tab.path)}</span><small>${label}</small>
    ${btn('openFile', L('Open file', 'Abrir archivo'), 'file', tab.path, 'only')}
    ${btn('refresh', L('Refresh', 'Actualizar'), 'refresh-cw', '', 'only')}</div>
    <div class="bar diff-tools" hidden><span class="grow"></span>
    <small class="line-help">${icon('message-square-plus')}${L('Click a line number to comment', 'Haz clic en un número de línea para comentar')}</small>
    ${review ? `<button data-space aria-pressed="${!!tab.ignoreSpace}">${spaceLabel}</button>` : ''}
    <button data-split></button>
    <button class="only" data-jump="-1" aria-label="${L('Previous change', 'Cambio anterior')}">${icon('arrow-up')}</button>
    <button class="only" data-jump="1" aria-label="${L('Next change', 'Cambio siguiente')}">${icon('arrow-down')}</button></div>
    <div class="diff scroll">${L('Loading…', 'Cargando…')}</div>`
  const pre = $('.diff', container)
  try {
    const diff = await api('diff', {
      project: tab.project,
      path: tab.path,
      staged: tab.staged,
      ignoreSpace: review && tab.ignoreSpace,
    })
    if (!pre.isConnected) return
    const tools = $('.diff-tools', container)
    tools.hidden = false
    if (review)
      $('[data-space]', tools).onclick = () => {
        tab.ignoreSpace = !tab.ignoreSpace
        save()
        showDiff(container, tab, review, save)
        icons()
      }
    const lines = diff.split('\n')
    const mode = $('[data-split]', tools)
    const jumps = $$('[data-jump]', tools)
    if (!diff || lines.length > 10000 || !diff.includes('\n@@ ')) {
      $('.line-help', tools).hidden = true
      for (const b of [mode, ...jumps]) b.hidden = true
      pre.textContent = diff || L('No differences to show', 'No hay diferencias para mostrar')
      return
    }
    function draw() {
      const { html, counts } = diffRows(lines, tab.split)
      pre.innerHTML = html
      $('.grow', tools).innerHTML = stats(counts)
      mode.innerHTML = tab.split
        ? `${icon('rows-2')}${L('Unified', 'Unificada')}`
        : `${icon('columns-2')}${L('Split', 'Dividida')}`
      const hunks = $$('.hunk', pre)
      for (const b of jumps) {
        b.disabled = hunks.length < 2
        b.onclick = () => {
          const next = b.dataset.jump === '1'
          const top = pre.getBoundingClientRect().top
          const target = next
            ? hunks.find((h) => h.getBoundingClientRect().top > top + 4) || hunks[0]
            : hunks.findLast((h) => h.getBoundingClientRect().top < top - 4) || hunks.at(-1)
          pre.scrollTop += target.getBoundingClientRect().top - top
        }
      }
      icons()
    }
    mode.onclick = () => {
      tab.split = !tab.split
      save()
      draw()
    }
    draw()
  } catch (e) {
    pre.textContent = e.message
  }
}
