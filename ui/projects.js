import { api, btn, esc, icon, L } from './core.js'

// Keep Git discovery independent of chat polling and of the saved layout.
const refs = new Map()
const queued = new Set()
const loading = new Set()

export function loadBranches(id, changed, refresh = false) {
  if (!refresh && refs.has(id)) return
  if (!refs.has(id)) refs.set(id, [])
  queued.add(id)
  async function next() {
    if (loading.size >= 3) return
    const project = [...queued].find((id) => !loading.has(id))
    if (!project) return
    queued.delete(project)
    loading.add(project)
    try {
      const rows = await api('branches', { project })
      if (Array.isArray(rows)) refs.set(project, rows)
    } catch {
      // A disconnected host must not hide the worktrees already in the workspace.
    } finally {
      loading.delete(project)
      next()
    }
    changed()
  }
  next()
}

export function setCollapsed(layout, key, value, collapsed) {
  const items = new Set(layout[key])
  if (collapsed) items.add(value)
  else items.delete(value)
  layout[key] = [...items]
}

function disclosure(action, value, closed, label, content = '') {
  return `<button type="button" class="disclosure" data-act="${action}" data-val="${esc(value)}"
    aria-expanded="${!closed}" aria-label="${esc(label)}" title="${esc(label)}">${icon('chevron-right')}${content}</button>`
}

const only = (action, label, glyph, value) => btn(action, label, glyph, value, 'only')
function actions(label, value) {
  return `<button type="button" class="only" data-act="projectMenu" data-val="${esc(value)}" aria-haspopup="menu" title="${esc(label)}" aria-label="${esc(label)}">${icon('ellipsis')}</button>`
}
const hiddenSelection = (p) => (p ? `<span class="hidden-selection clip">${esc(p.name)}</span>` : '')
const refName = (name) => `<span class="ref-name">${esc(name).replaceAll('/', '/<wbr>')}</span>`
const branchNote = (detached) => (detached ? L(' · No branch', ' · Sin rama') : '')

function branchRow(parent, { name, worktree, detached }, selected, removal = '') {
  const root = worktree === parent.root
  const kind = root ? L('Project', 'Proyecto') : 'Worktree'
  const open = root
    ? L('Open project directory', 'Abrir directorio del proyecto')
    : L('Open worktree', 'Abrir worktree')
  const note = branchNote(detached)
  const value = root ? parent.id : JSON.stringify([parent.id, name, worktree])
  return `<div class="child ${root ? 'root-ref' : 'git-ref'}${selected ? ' active' : ''}"${removal}>
    <button type="button" class="open-ref" data-act="${root ? 'project' : 'openRef'}" data-val="${esc(value)}" title="${esc(open)} · ${esc(worktree)}${note}" aria-label="${esc(open)} · ${esc(name)}${note}" ${selected ? 'aria-current="true"' : ''}>
      ${icon('folder')}${refName(name)}<small>${kind}</small>
    </button>${actions(root ? L('Project actions', 'Acciones del proyecto') : L('Worktree actions', 'Acciones del worktree'), worktree)}</div>`
}

export function projectTree({ ordered, groups, layout, active, modeFor, status, machine, desktop }) {
  function removal(parent, ref) {
    return desktop && ref?.removable ? ` data-removal="${esc(JSON.stringify([parent, ref]))}"` : ''
  }
  const children = new Map()
  for (const p of ordered) {
    if (!p.parent) groups.get(p.group).push(p)
    else {
      if (!children.has(p.parent)) children.set(p.parent, [])
      children.get(p.parent).push(p)
    }
  }

  function row(p, { toggle = '', hidden, ref, showRoot } = {}) {
    const mode = modeFor(p.id)
    const detail = status[mode] + branchNote(ref?.detached)
    const description = `${p.name} · ${p.root} · ${detail} · ${machine(p)} · ${L('Drag or use ⌥↑ / ⌥↓ to reorder', 'Arrastra o usa ⌥↑ / ⌥↓ para reordenar')}`
    const selected = active?.id === p.id
    const leading = p.parent ? icon('folder') : toggle ? '' : '<span class="project-bullet"></span>'
    return `<div draggable="true" data-project="${esc(p.id)}" data-state="${mode}"${removal(p.parent, ref)} class="project${selected || hidden ? ' active' : ''}${p.parent ? ' child' : ''}">
      ${toggle}<button type="button" class="grow" data-act="project" data-val="${esc(p.id)}" title="${esc(description)}" aria-label="${esc(p.name)}" aria-description="${esc(detail)}" ${selected && !showRoot ? 'aria-current="true"' : ''}>
        ${leading}<span class="project-title">${p.parent ? refName(p.name) : `<span class="clip">${esc(p.name)}</span>`}${ref && ref.name !== p.name ? refName(ref.name) : ''}${hiddenSelection(hidden)}</span>
        ${mode !== 'idle' && (toggle || p.parent) ? '<span class="project-status"></span>' : ''}
        ${p.parent ? `<small>${ref || p.worktree !== false ? 'Worktree' : L('Folder', 'Carpeta')}</small>` : ''}
      </button>
      ${actions(!p.parent ? L('Project actions', 'Acciones del proyecto') : ref || p.worktree ? L('Worktree actions', 'Acciones del worktree') : L('Folder actions', 'Acciones de la carpeta'), p.id)}
      ${p.parent ? '' : only('worktree', L('New worktree', 'Nuevo worktree'), 'git-branch', p.id)}
    </div>`
  }

  function family(p) {
    const attached = children.get(p.id) || []
    const paths = new Set(attached.map((c) => c.root))
    const rows = (refs.get(p.id) || []).filter((r) => r.worktree)
    const byPath = new Map(rows.map((r) => [r.worktree, r]))
    const root = byPath.get(p.root)
    const branches = rows.filter((r) => r !== root && !paths.has(r.worktree))
    const closed = layout.collapsedProjects?.includes(p.id)
    const label = closed ? L('Show worktrees', 'Mostrar worktrees') : L('Hide worktrees', 'Ocultar worktrees')
    const toggle =
      attached.length || rows.length ? disclosure('toggleProject', p.id, closed, label + ' · ' + p.name) : ''
    const hidden = closed && (active?.parent === p.id ? active : active?.id === p.id && root)
    const content = closed
      ? ''
      : (root ? branchRow(p, root, active?.id === p.id) : '') +
        attached.map((c) => row(c, { ref: byPath.get(c.root) })).join('') +
        branches.map((r) => branchRow(p, r, false, removal(p.id, r))).join('')
    return `<div class="project-family">${row(p, { toggle, hidden, showRoot: root && !closed })}${content}</div>`
  }

  return [...groups]
    .map(([name, parents]) => {
      const closed = layout.collapsedGroups?.includes(name)
      const hidden = closed && active?.group === name ? active : null
      const label = closed ? L('Expand group', 'Expandir grupo') : L('Collapse group', 'Contraer grupo')
      const content = `${icon('folder')}<span class="group-name"><span class="clip">${esc(name)}</span>${hiddenSelection(hidden)}</span><span class="project-count">${parents.length}</span>`
      return `<section class="project-group"><h3 class="group-heading${hidden ? ' active' : ''}">
      ${disclosure('toggleGroup', name, closed, label + ' · ' + name, content)}
      ${only('renameGroup', L('Rename group', 'Renombrar grupo') + ' · ' + name, 'pencil', name)}
      ${only('addToGroup', L('Add project to ', 'Agregar proyecto a ') + name, 'plus', name)}
    </h3>${closed ? '' : parents.map(family).join('')}</section>`
    })
    .join('')
}
