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
const hiddenSelection = (p) => (p ? `<span class="hidden-selection clip">${esc(p.name)}</span>` : '')

function branchRow({ name, worktree }) {
  const kind = worktree ? 'Worktree' : L('Branch', 'Rama')
  const copy = worktree
    ? L('Copy worktree path', 'Copiar ruta del worktree')
    : L('Copy branch name', 'Copiar nombre de la rama')
  const value = worktree || name
  return `<button type="button" class="git-ref child" data-act="copyRef" data-val="${esc(value)}" title="${esc(copy)} · ${esc(value)}" aria-label="${esc(copy)} · ${esc(name)}">
    ${icon(worktree ? 'folder' : 'git-branch')}<span class="clip">${esc(name)}</span><small>${kind}</small></button>`
}

export function projectTree({ ordered, groups, layout, active, modeFor, status, machine }) {
  const children = new Map()
  for (const p of ordered) {
    if (!p.parent) groups.get(p.group).push(p)
    else {
      if (!children.has(p.parent)) children.set(p.parent, [])
      children.get(p.parent).push(p)
    }
  }

  function row(p, toggle = '', hidden) {
    const mode = modeFor(p.id)
    const description = `${p.name} · ${status[mode]} · ${machine(p)} · ${L('Drag or use ⌥↑ / ⌥↓ to reorder', 'Arrastra o usa ⌥↑ / ⌥↓ para reordenar')}`
    const selected = active?.id === p.id
    const leading = p.parent ? icon('folder') : toggle ? '' : '<span class="project-bullet"></span>'
    return `<div draggable="true" data-project="${esc(p.id)}" data-state="${mode}" class="project${selected || hidden ? ' active' : ''}${p.parent ? ' child' : ''}">
      ${toggle}<button type="button" class="grow" data-act="project" data-val="${esc(p.id)}" title="${esc(description)}" aria-label="${esc(p.name)}" aria-description="${esc(status[mode])}" ${selected ? 'aria-current="true"' : ''}>
        ${leading}<span class="project-title"><span class="clip">${esc(p.name)}</span>${hiddenSelection(hidden)}</span>
        ${mode !== 'idle' && (toggle || p.parent) ? '<span class="project-status"></span>' : ''}
        ${p.parent ? `<small>${p.worktree === false ? L('Folder', 'Carpeta') : 'Worktree'}</small>` : ''}
      </button>
      ${only('projectSettings', L('Project settings', 'Ajustes del proyecto'), 'ellipsis', p.id)}
      ${p.parent ? '' : only('worktree', L('New worktree and branch', 'Nuevo worktree y rama'), 'git-branch', p.id)}
    </div>`
  }

  function family(p) {
    const attached = children.get(p.id) || []
    const paths = new Set(attached.map((c) => c.root))
    const branches = (refs.get(p.id) || []).filter((r) => !paths.has(r.worktree))
    const closed = layout.collapsedProjects?.includes(p.id)
    const label = closed
      ? L('Show worktrees and branches', 'Mostrar worktrees y ramas')
      : L('Hide worktrees and branches', 'Ocultar worktrees y ramas')
    const toggle =
      attached.length || branches.length
        ? disclosure('toggleProject', p.id, closed, label + ' · ' + p.name)
        : ''
    const hidden = closed && active?.parent === p.id ? active : null
    const rows = closed ? '' : attached.map((c) => row(c)).join('') + branches.map(branchRow).join('')
    return `<div class="project-family">${row(p, toggle, hidden)}${rows}</div>`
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
