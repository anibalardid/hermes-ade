import { execFileSync } from 'node:child_process'
import { mkdirSync, copyFileSync, writeFileSync, mkdtempSync, existsSync, renameSync, rmSync } from 'node:fs'

// Build next to the destination. Overwriting a mapped, signed executable can
// invalidate the running client or daemon while projects are still active.
const target = 'Hermes ADE.app'
const { packages } = JSON.parse(
  execFileSync('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1']),
)
const version = packages.find((pkg) => pkg.name === 'hermes-ade').version
const stage = mkdtempSync('./.ade-build-')
const app = `${stage}/${target}`
const alerts = `${app}/Contents/Helpers/Hermes ADE Alerts.app`
const iconset = `${stage}/Hermes.iconset`
mkdirSync(iconset)
for (const size of [16, 32, 128, 256, 512]) {
  for (const scale of [1, 2]) {
    const output = `${iconset}/icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`
    execFileSync('sips', ['-Z', String(size * scale), 'macos/Hermes.png', '--out', output])
  }
}
execFileSync('iconutil', ['-c', 'icns', iconset])
function bundle(path, executable, id, helper = false) {
  const dir = `${path}/Contents/MacOS`
  mkdirSync(dir, { recursive: true })
  mkdirSync(`${path}/Contents/Resources`)
  copyFileSync(`${stage}/Hermes.icns`, `${path}/Contents/Resources/Hermes.icns`)
  writeFileSync(
    `${path}/Contents/Info.plist`,
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>${executable}</string>
<key>CFBundleIdentifier</key><string>${id}</string>
<key>CFBundleIconFile</key><string>Hermes.icns</string>
<key>CFBundleName</key><string>Hermes ADE${helper ? ' Alerts' : ''}</string>
<key>CFBundleVersion</key><string>2</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>NSHighResolutionCapable</key><true/>
${
  helper
    ? ''
    : `<key>NSMicrophoneUsageDescription</key><string>Use the microphone to dictate a chat draft when you press the microphone button.</string>
<key>NSSpeechRecognitionUsageDescription</key><string>Convert speech to an editable draft. Apple may process audio when on-device recognition is unavailable.</string>`
}
${helper ? '<key>LSUIElement</key><true/>' : ''}
</dict></plist>`,
  )
  return dir
}
const dest = bundle(app, 'hermes-ade', 'local.hermes.ade')
copyFileSync('ui/SymbolsNerdFontMono-OFL.txt', `${app}/Contents/Resources/SymbolsNerdFontMono-OFL.txt`)
const helper = bundle(alerts, 'alerts', 'local.hermes.ade.alerts', true)
for (const binary of ['hermes-ade', 'hermes-aded'])
  copyFileSync(`target/release/${binary}`, `${dest}/${binary}`)
execFileSync('swiftc', ['-O', 'macos/Alerts.swift', '-o', `${helper}/alerts`], { stdio: 'inherit' })
execFileSync('swiftc', ['-O', 'macos/Dictation.swift', '-o', `${dest}/dictate`], { stdio: 'inherit' })
for (const path of [alerts, `${dest}/dictate`, app])
  execFileSync('codesign', ['--force', '--sign', '-', path], { stdio: 'inherit' })
execFileSync('codesign', ['--verify', '--strict', '--deep', app], { stdio: 'inherit' })
execFileSync(`${dest}/dictate`, ['--check'])
if (process.argv.includes('--check')) {
  rmSync(stage, { recursive: true })
  process.exit(0)
}
const old = `${stage}/previous.app`
if (existsSync(target)) {
  if (!existsSync(`${target}/Contents/MacOS/hermes-ade`)) throw Error(`Unexpected bundle: ${target}`)
  renameSync(target, old)
}
try {
  renameSync(app, target)
} catch (error) {
  if (existsSync(old)) renameSync(old, target)
  throw error
}
rmSync(stage, { recursive: true })
