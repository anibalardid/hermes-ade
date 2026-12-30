import { $$, L, icon } from './core.js'

// Each preview uses the same colors as the live workspace.
const colors = ['bg', 'rail', 'raised', 'line', 'fg', 'dim', 'amber', 'code']
const dark = {
  Graphite: ['141517', '1a1b1e', '222327', '303136', 'e9e8e5', 'aeb0b6', 'ffbd66', '101113'],
  Ocean: ['101a24', '152331', '1c2d3d', '304354', 'e2efff', 'adc2d6', '76c7ff', '0d1620'],
  Pine: ['101b19', '15231f', '1b2e28', '30483e', 'e0f2eb', 'aac6b9', '6de0c0', '0d1614'],
  Ember: ['20171a', '291e21', '33262a', '49363a', 'fae9e6', 'd0b6b6', 'ff9e97', '1b1215'],
  Midnight: ['0d1117', '10161e', '1c242e', '303b48', 'e6edf3', 'a2afbd', '58a6ff', '090d12'],
  Mocha: ['1e1e2e', '181825', '303047', '454560', 'e0e2ff', 'babed9', 'cba6f7', '141420'],
  Fjord: ['252e3a', '202733', '333f50', '475569', 'eceff4', 'bdcada', '88c0d0', '1b212b'],
  Dune: ['25221d', '1f1d19', '35312a', '494438', 'f4ecd3', 'c8bfa7', 'e6c462', '191815'],
  Lagoon: ['002b36', '00232c', '073642', '23505b', 'e2f1ee', 'a2bfc3', '66d8ca', '001e27'],
  Carbon: ['090909', '101010', '202020', '343434', 'fafafa', 'bdbdbd', 'bcdf84', '050505'],
}
const light = {
  Linen: ['fffdf7', 'f7f3e9', 'fffaf0', 'ddd7ca', '342b22', '675d50', '8c4a05', 'faf6ec'],
  Glacier: ['fbfdff', 'edf3f9', 'f6faff', 'd5dfe9', '1a2e41', '4c6176', '095fa6', 'f1f6fb'],
  Sage: ['fbfefb', 'eaf3ee', 'f5faf6', 'd0e0d6', '17382c', '4b665a', '066754', 'eff7f1'],
  Rose: ['fffcfc', 'f8eef0', 'fff7f8', 'e8d7db', '3d252d', '70505d', 'a12e54', 'fbf1f4'],
  Paper: ['ffffff', 'f6f8fa', 'eff3f6', 'd0d7de', '1f2328', '535f6b', '0969da', 'f6f8fa'],
  Latte: ['eff1f5', 'e6e9ef', 'fafbff', 'c6ccda', '35374d', '565972', '7130bd', 'e6e9ef'],
  Sand: ['fdf6e3', 'eee8d5', 'fffbef', 'dcd4bd', '33484e', '526364', '87550b', 'f5efdc'],
  Mint: ['f5fcfb', 'e1f1f1', 'edfaf8', 'c9dfdd', '153837', '456563', '006d73', 'e6f5f3'],
  Apricot: ['fffbf7', 'f8eee6', 'fff4eb', 'e4d2c6', '382a25', '715748', 'a83f12', 'faf1ea'],
  Silver: ['fafafa', 'eeeeef', 'ffffff', 'd9d9dc', '202025', '575760', '3d485c', 'f2f2f3'],
}
const palettes = { ...dark, ...light }
const names = Object.keys(palettes)
function paint(el, name) {
  el.dataset.scheme = Object.hasOwn(light, name) ? 'light' : 'dark'
  colors.forEach((key, i) => el.style.setProperty('--' + key, '#' + palettes[name][i]))
}
export function applyTheme(name) {
  const root = document.documentElement
  name = names.includes(name) ? name : names[0]
  if (root.dataset.theme === name) return
  root.dataset.theme = name
  paint(root, name)
  window.dispatchEvent(new Event('ade-theme'))
}
export function themePicker() {
  return [L('Dark', 'Oscuros'), L('Light', 'Claros')]
    .map(
      (group, i) =>
        `<h3>${group}</h3><div class="themes">${Object.keys(i ? light : dark)
          .map(
            (name) =>
              `<button type="button" data-palette="${name}"><span class="sample" aria-hidden="true"><i></i><i></i><i></i></span><span>${name}${icon('check')}</span></button>`,
          )
          .join('')}</div>`,
    )
    .join('')
}
export function setupThemes(el) {
  const choices = $$('[data-palette]', el)
  function select(name) {
    el.theme = name
    for (const b of choices) b.setAttribute('aria-pressed', String(b.dataset.palette === name))
    applyTheme(name)
  }
  for (const b of choices) {
    paint(b, b.dataset.palette)
    b.onclick = () => select(b.dataset.palette)
  }
  select(document.documentElement.dataset.theme)
}
export function terminalTheme() {
  const styles = getComputedStyle(document.documentElement)
  const color = (key) => styles.getPropertyValue('--' + key).trim()
  const theme = {
    background: color('code'),
    foreground: color('fg'),
    cursor: color('amber'),
    cursorAccent: color('code'),
    selectionBackground: color('amber') + '55',
  }
  for (const key of ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan']) {
    theme[key] = color(key)
    theme['bright' + key[0].toUpperCase() + key.slice(1)] = theme[key]
  }
  theme.brightBlack = color('dim')
  return theme
}
