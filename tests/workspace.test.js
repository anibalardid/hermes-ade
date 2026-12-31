import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, writeFile, readFile, mkdir, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, webkit } from 'playwright'

async function until(fn) {
  for (let i = 0; i < 100; i++) {
    const result = await fn()
    if (result) return result
    await delay(150)
  }
  throw Error('Expected state was not reached')
}

test('isolated desktop service and browser', async (t) => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'ade-test-'))
  const root = join(home, "Dev's repo")
  const env = {
    ...process.env,
    PATH: join(home, 'bin') + ':' + process.env.PATH,
    ADE_HOME: home,
    ADE_PORT: String(50000 + Math.floor(Math.random() * 9000)),
  }
  delete env.ADE_TAILNET_URL
  const legacyURL = 'https://ade.example.ts.net'
  const tailnetURL = legacyURL + ':8443'
  await mkdir(root)
  await mkdir(join(home, 'bin'))
  await writeFile(
    join(home, 'bin', 'tailscale'),
    `#!/bin/sh
test "$TAILSCALE_BE_CLI" = 1 || exit 1
if [ "$1" = "serve" ] && [ "$2" = "--bg" ]; then
  test "$3" = "--https=8443" || exit 1
  test "$4" = "http://127.0.0.1:$ADE_PORT" || exit 1
  cp "$ADE_HOME/private.json" "$ADE_HOME/serve.json"
  exit
fi
if [ "$1" = "serve" ]; then
  cat "$ADE_HOME/serve.json"
else
  echo '{"BackendState":"Running","Self":{"DNSName":"ade.example.ts.net.","HostName":"Workspace"},"TailscaleIPs":["100.64.0.1"],"CurrentTailnet":{"Name":"Studio"}}'
fi`,
    { mode: 0o700 },
  )
  const serve = join(home, 'serve.json')
  const serveRoute = (port) => ({
    TCP: { [port]: { HTTPS: true } },
    Web: {
      [`ade.example.ts.net:${port}`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${env.ADE_PORT}` } } },
    },
  })
  const route = serveRoute(8443)
  await writeFile(
    join(home, 'bin', 'ssh'),
    `#!/bin/sh
set -eu
test "$1" = "-T"
test "$2" = "-oBatchMode=yes"
test "$3" = "-oStrictHostKeyChecking=yes"
while [ "$1" != "--" ]; do shift; done
test "$2" = "test@fixture"
test "$#" = 3
export HERMES_HOME="$ADE_HOME/ssh-home"
export ADE_TEST_HOST_USAGE=1
exec /bin/sh -c "$3"
`,
    { mode: 0o700 },
  )
  await writeFile(join(root, 'demo.rs'), 'fn main() {}\n')
  await symlink(home, join(root, 'escape'))
  const git = (...args) => execFileSync('git', args, { cwd: root })
  git('init', '-q')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'commit.gpgsign', 'false')
  git('init', '--bare', '-q', join(home, 'remote.git'))
  git('remote', 'add', 'origin', join(home, 'remote.git'))
  git('add', 'demo.rs')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Initial',
  )
  let child, browser, endpoint
  const start = async () => {
    child = spawn('target/debug/hermes-aded', [], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    const lines = createInterface({ input: child.stderr })
    const [ready] = await once(lines, 'line')
    lines.close()
    assert.match(ready, /listening/)
    endpoint = JSON.parse(await readFile(join(home, 'endpoint.json')))
  }
  const stop = async () => {
    if (child && child.exitCode === null && !child.signalCode) {
      const done = once(child, 'exit')
      child.kill()
      await done
    }
  }
  t.after(async () => {
    await browser?.close()
    await stop()
    await rm(home, { recursive: true, force: true })
  })
  await start()
  const api = async (op, args = {}, token = endpoint.key, origin = endpoint.origin, identity = {}) => {
    const response = await fetch(endpoint.origin + '/v1', {
      method: 'POST',
      headers: { origin, authorization: 'Bearer ' + token, 'content-type': 'application/json', ...identity },
      body: JSON.stringify({ ...args, op }),
    })
    const value = await response.json()
    if (!response.ok) throw Error(value.error)
    return value
  }
  const user = { 'tailscale-user-login': 'device@example.invalid' }
  const mobile = (op, args, key = '') => api(op, args, key, tailnetURL, user)
  await t.test('web app manifest, install icons and worker are served with the UI', async () => {
    const asset = async (file, mime) => {
      const response = await fetch(endpoint.origin + file)
      assert.equal(response.status, 200)
      assert.ok(response.headers.get('content-type').startsWith(mime))
      return response
    }
    const manifest = await (await asset('/manifest.webmanifest', 'application/manifest+json')).json()
    assert.equal(manifest.start_url, '/')
    assert.equal(manifest.display, 'standalone')
    assert.deepEqual(
      manifest.icons.map((icon) => icon.sizes),
      ['192x192', '512x512'],
    )
    for (const { src, sizes } of [...manifest.icons, { src: '/apple-touch-icon.png', sizes: '180x180' }]) {
      const png = Buffer.from(await (await asset(src, 'image/png')).arrayBuffer())
      assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, sizes)
    }
    await asset('/sw.js', 'text/javascript')
  })
  await t.test('desktop access requires an explicit private Serve route', async () => {
    const enable = () => api('mobileAccess', { url: tailnetURL, confirmed: true })
    assert.equal((await api('state')).mobile, null)
    await assert.rejects(api('invite'), /off/)
    await writeFile(serve, '{}')
    await writeFile(join(home, 'private.json'), JSON.stringify(route))
    const setup = () => api('mobileAccess', { url: tailnetURL, confirmed: true, setupServe: true })
    assert.equal((await api('tailnet')).serve, 'off')
    assert.equal((await api('tailnet')).url, tailnetURL)
    await assert.rejects(enable(), /Serve/)
    await assert.rejects(api('mobileAccess', { url: tailnetURL, setupServe: true }), /Confirm/)
    await setup()
    assert.equal((await api('state')).mobile, tailnetURL)
    await api('mobileAccess', { url: null, confirmed: true })
    await writeFile(serve, JSON.stringify({ TCP: { 443: { HTTPS: true } } }))
    await assert.rejects(setup(), /configuration changed/)
    await writeFile(serve, JSON.stringify({ ...route, AllowFunnel: { 'ade.example.ts.net:443': true } }))
    assert.equal((await api('tailnet')).serve, 'public')
    await assert.rejects(setup(), /configuration changed/)
    await assert.rejects(enable(), /Serve/)
    await writeFile(serve, JSON.stringify(serveRoute(443)))
    assert.equal((await api('tailnet')).url, legacyURL)
    await api('mobileAccess', { url: legacyURL, confirmed: true })
    await assert.rejects(enable(), /Serve/)
    await assert.rejects(
      api('mobileAccess', { url: legacyURL + ':8888', confirmed: true }),
      /Invalid private URL/,
    )
    const oldToken = await api('pair', { code: await api('invite'), name: 'existing' }, '', legacyURL, user)
    const old = serveRoute(443)
    await writeFile(
      serve,
      JSON.stringify({ TCP: { ...old.TCP, ...route.TCP }, Web: { ...old.Web, ...route.Web } }),
    )
    assert.equal((await api('tailnet')).url, tailnetURL)
    await assert.rejects(api('mobileAccess', { url: tailnetURL }), /Confirm/)
    await enable()
    const existing = await api('state', {}, oldToken, legacyURL, user)
    assert.equal(existing.mobile, tailnetURL)
    await assert.rejects(mobile('state', {}, oldToken), /Unauthorized/)
    await assert.rejects(
      api('pair', { code: await api('invite'), name: 'wrong port' }, '', legacyURL, user),
      /Unauthorized/,
    )
    await api('revoke', { id: existing.devices[0].id })
    await assert.rejects(api('state', {}, oldToken, legacyURL, user), /Unauthorized/)
    await writeFile(serve, JSON.stringify(route))
  })
  await t.test('origin, revocation and single-use pairing', async () => {
    await assert.rejects(api('state', {}, 'bad'), /Unauthorized/)
    await assert.rejects(api('state', {}, endpoint.key, 'https://other.invalid'), /Unauthorized/)
    const code = await api('invite')
    await assert.rejects(api('pair', { code, name: 'untrusted' }, '', tailnetURL), /Unauthorized/)
    const token = await mobile('pair', { code, name: 'phone' })
    await assert.rejects(api('state', {}, token, legacyURL, user), /Unauthorized/)
    await assert.rejects(api('state', {}, token, tailnetURL), /Unauthorized/)
    await assert.rejects(mobile('pair', { code, name: 'duplicate' }), /expired/)
    const s = await mobile('state', {}, token)
    assert.equal(s.desktop, false)
    await assert.rejects(mobile('profileSettings', { action: 'list' }, token), /unavailable/)
    await assert.rejects(mobile('directories', { root: home }, token), /unavailable/)
    await assert.rejects(mobile('shutdown', { confirmed: true }, token), /unavailable/)
    assert.ok(!JSON.stringify(s).includes(token))
    await assert.rejects(mobile('invite', {}, token), /unavailable/)
    await assert.rejects(mobile('tailnet', {}, token), /unavailable/)
    await assert.rejects(mobile('mobileAccess', { url: null, confirmed: true }, token), /unavailable/)
    await api('revoke', { id: s.devices[0].id })
    await assert.rejects(mobile('state', {}, token), /Unauthorized/)
  })
  const fake = join(home, 'hermes')
  await writeFile(
    fake,
    `#!/bin/sh
if [ "$1" = profile ]; then echo 'default  test  running';exit;fi
if [ "$3" = auth ]; then echo 'Test login'; read -r answer; test "$answer" = "ok"; exit; fi
if [ "$1" = --version ]; then echo 'Hermes Agent v1.0.8';exit;fi
if [ "$4" = --check ]; then echo 'Hermes ACP check OK';exit;fi
if [ "$3" != acp ]; then exit 1;fi
exec python3 -u '${process.cwd().replaceAll("'", "'\\''")}/tests/agent.py'
`,
    { mode: 0o700 },
  )
  browser = process.env.ADE_WEBKIT
    ? await webkit.launch()
    : await chromium.launch({ executablePath: chromium.executablePath() })
  const page = await browser.newPage({ viewport: { width: 1360, height: 840 }, locale: 'en-US' })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(6000)
  await page.addInitScript((key) => (window.adeKey = key), endpoint.key)
  await page.goto(endpoint.origin)
  const click = (action, parent = '') => page.locator(`${parent} [data-act="${action}"]`).first().click()
  const submit = () => page.locator('dialog [type=submit]').click()
  const section = (id) => page.locator(`dialog [data-section="${id}"]`).click()
  const field = (name) => page.locator(`dialog [name="${name}"]`)
  const checkHeights = async () => {
    const heights = await page
      .locator('dialog input:not([type=checkbox]),dialog select')
      .evaluateAll((els) => els.map((el) => el.offsetHeight))
    assert.ok(heights.length >= 4)
    assert.deepEqual([...new Set(heights)], [38])
  }
  const snap = async (name) => {
    if (process.env.ADE_SCREENSHOTS)
      await page.screenshot({
        animations: 'disabled',
        path: join(process.env.ADE_SCREENSHOTS, name + '.png'),
      })
  }
  await t.test('welcome, settings navigation and verified installation defaults', async () => {
    await page.getByRole('heading', { name: 'Welcome to Hermes ADE' }).waitFor()
    await snap('welcome')
    await click('configureHermes')
    await field('exe').waitFor()
    await page.keyboard.press('Escape')
    await section('notifications')
    await field('alerts').waitFor()
    assert.equal(await page.locator('#testNotification').count(), 0)
    assert.equal(await field('alertSound').isChecked(), true)
    assert.equal(await page.locator('#requestNotifications').count(), 0)
    await click('dismiss', 'dialog footer')
    await click('settings')
    await section('notifications')
    await page.locator('[name=alerts]').uncheck()
    await field('alertSound').uncheck()
    await section('keys')
    await section('notifications')
    assert.equal(await field('alerts').isChecked(), false)
    assert.equal(await field('alertSound').isChecked(), false)
    await page.getByPlaceholder('Search settings').fill('font')
    await field('font').waitFor()
    await field('font').selectOption('Monaco')
    assert.match(await page.locator('.font-preview').evaluate((el) => el.style.fontFamily), /Monaco/)
    await field('fontSize').selectOption('14')
    await snap('font')
    await page.getByPlaceholder('Search settings').fill('')
    await section('hermes')
    await click('installation', 'dialog')
    await checkHeights()
    await field('exe').fill('/missing/hermes')
    await click('validate', 'dialog')
    await page.getByText(/executable not found/i).waitFor()
    await field('exe').fill(fake)
    await click('validate', 'dialog')
    await page.getByText(/ACP check passed/).waitFor()
    await snap('hermes-settings')
    await submit()
    await page.locator('#installations .lucide-pencil').waitFor()
    await snap('settings')
    await section('general')
    for (const width of [1440, 768, 390]) {
      await page.setViewportSize({ width, height: 844 })
      assert.ok(await page.locator('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth))
      await snap(`settings-${width}`)
    }
    await page.setViewportSize({ width: 1360, height: 840 })
    await submit()
    await until(async () => (await api('state')).layout.installations?.length === 1)
  })
  await t.test('profile settings, separate voice providers and temporary credential prompt', async () => {
    const url = endpoint.origin + '/v1'
    const values = {
      'model.default': 'fast',
      'model.provider': 'cloud',
      'agent.reasoning_effort': 'medium',
      'display.personality': '',
      'agent.coding_instructions': '',
      'agent.system_prompt': '',
      'memory.memory_enabled': true,
      'memory.user_profile_enabled': true,
      'tts.provider': 'edge',
      'tts.edge.voice': 'en-US-AriaNeural',
      'tts.openai.voice': 'nova',
      'tts.xai.voice_id': 'eve',
      'tts.xai.language': 'es',
      'stt.provider': 'local',
      'stt.enabled': true,
      'stt.language': 'en',
      'stt.streaming': false,
    }
    let saved, creation
    await page.route(url, (route) => {
      const q = route.request().postDataJSON()
      if (q.op !== 'profileSettings' || ['connect', 'poll', 'stop'].includes(q.action))
        return route.continue()
      if (q.action === 'list')
        return route.fulfill({
          json: {
            profiles: [
              { id: 'default', name: 'Studio', model: 'fast', provider: 'cloud' },
              { id: 'hermes-robot', name: '' },
            ],
          },
        })
      if (q.action === 'read')
        return route.fulfill({
          json: {
            values,
            version: 'v1',
            providers: ['cloud', 'xai-oauth'],
            oauth: ['cloud', 'xai-oauth'],
            models: { cloud: ['fast'], 'xai-oauth': ['grok-4.6', 'grok-test'] },
            labels: { 'xai-oauth': 'xAI Grok' },
            connections: [{ provider: 'cloud', id: 'fixture', method: 'oauth', removable: true }],
            efforts: ['low', 'medium', 'high'],
            personalities: { focused: 'Short replies' },
            files: ['SOUL.md'],
            choices: { tts: ['edge', 'openai', 'xai'], stt: ['local'] },
          },
        })
      if (q.action === 'file') return route.fulfill({ json: { text: 'Instructions <em>' } })
      if (q.action === 'create') {
        creation = route
        return
      }
      saved = q
      return route.fulfill({ json: {} })
    })
    try {
      await click('settings')
      await section('profiles')
      const open = async (name) => page.click(`[data-profile=${name}]`)
      await field('profileId').waitFor()
      assert.deepEqual(await field('profileId').locator('option').allTextContents(), [
        'Studio',
        'Hermes Robot',
      ])
      for (const width of [1440, 768, 390]) {
        await page.setViewportSize({ width, height: 844 })
        assert.ok(await page.locator('.pref-body').evaluate((el) => el.scrollWidth <= el.clientWidth))
        await snap(`profiles-${width}`)
      }
      await open('voice')
      await field('tts.provider').selectOption('xai')
      assert.equal(await field('tts.xai.language').inputValue(), 'es')
      await field('tts.xai.voice_id').selectOption('__custom__')
      await page.locator('[data-custom]').fill('my-voice')
      await field('tts.provider').selectOption('openai')
      await field('tts.openai.voice').selectOption('echo')
      await field('stt.language').selectOption('es')
      await snap('voice')
      await submit()
      await field('profileId').waitFor()
      assert.deepEqual(saved.changes, {
        'tts.provider': 'openai',
        'tts.openai.voice': 'echo',
        'stt.language': 'es',
      })
      assert.equal(saved.version, 'v1')
      await page.setViewportSize({ width: 1360, height: 840 })
      await open('agent')
      await field('display.personality').selectOption('focused')
      await page.click('[data-file="SOUL.md"]')
      await page.getByText('Instructions <em>').waitFor()
      await snap('agent')
      await page.keyboard.press('Escape')
      await open('model')
      await field('model.provider').selectOption('xai-oauth')
      assert.equal(await field('model.default').locator('option[value=fast]').count(), 0)
      await field('model.default').selectOption('grok-4.6')
      await field('agent.reasoning_effort').selectOption('high')
      await snap('profile-model')
      await submit()
      await field('profileId').waitFor()
      assert.deepEqual(saved.changes, {
        'agent.reasoning_effort': 'high',
        'model.provider': 'xai-oauth',
        'model.default': 'grok-4.6',
      })
      await open('connect')
      await page.locator('[data-remove-credential]').waitFor()
      await snap('profile-providers')
      await page.click('[data-update]')
      assert.equal(await field('model.provider').inputValue(), 'cloud')
      await page.click('[data-remove-credential]')
      await page.keyboard.press('Escape')
      assert.equal(saved.action, 'save')
      await page.click('[data-remove-credential]')
      await submit()
      await until(() => saved.action === 'remove')
      assert.equal(saved.credential, 'fixture')
      assert.equal(saved.confirmed, true)
      assert.equal(await field('method').inputValue(), 'oauth')
      await submit()
      await page.locator('.auth-terminal .xterm').waitFor()
      await page.keyboard.type('ok')
      await page.keyboard.press('Enter')
      await page.getByText(/Connected. You can close/).waitFor()
      await page.keyboard.press('Escape')
      await field('profileId').waitFor()
      await open('create')
      await field('name').fill('astra')
      await submit()
      await until(() => creation)
      assert.equal(await page.locator('dialog [type=submit]').isDisabled(), true)
      await page.getByText('Creating profile…').waitFor()
      await snap('creating-profile')
      await creation.fulfill({ json: {} })
      await field('profileId').waitFor()
      await page.keyboard.press('Escape')
      await page.locator('dialog[open]').waitFor({ state: 'detached' })
    } finally {
      await page.unroute(url)
      await page.setViewportSize({ width: 1360, height: 840 })
    }
  })
  await t.test('menu bar recovery and macOS notification permission states', async () => {
    await page.evaluate(() => {
      window.requests = []
      window.ipc = { postMessage: (msg) => window.requests.push(msg) }
    })
    const received = () => page.evaluate(() => window.requests)
    const permission = (detail) =>
      page.evaluate(
        (detail) => window.dispatchEvent(new CustomEvent('ade-notifications', { detail })),
        detail,
      )
    await click('settings')
    await page.click('#restoreIcon')
    assert.ok((await received()).includes('restore-icon'))
    await section('notifications')
    assert.equal(await field('alerts').isChecked(), false)
    assert.ok((await received()).includes('notifications:status'))
    assert.equal(await field('alertSound').isChecked(), false)
    await field('alertSound').check()
    assert.ok(!(await received()).includes('notifications:request'))
    await permission('undetermined')
    await field('alerts').check()
    for (const width of [1440, 768, 390]) {
      await page.setViewportSize({ width, height: 844 })
      assert.ok(await page.locator('.pref-body').evaluate((el) => el.scrollWidth <= el.clientWidth))
      await snap(`notifications-${width}`)
    }
    await page.setViewportSize({ width: 1360, height: 840 })
    await page.click('#requestNotifications')
    assert.ok((await received()).includes('notifications:request'))
    assert.ok(await page.isDisabled('#requestNotifications'))
    await permission('denied')
    assert.ok(await page.isDisabled('#testNotification'))
    assert.ok(await page.isHidden('#requestNotifications'))
    await page
      .locator('#notificationHelp')
      .getByText(/enable notifications/)
      .waitFor()
    await page.click('#notificationSettings')
    assert.ok((await received()).includes('notifications:settings'))
    await page.click('#refreshNotifications')
    await permission('allowed')
    assert.equal(await page.textContent('#permissionStatus'), 'Allowed')
    await page.click('#testNotification')
    assert.ok((await received()).includes('notifications:test-sound'))
    assert.ok(await page.isDisabled('#testNotification'))
    await permission('sent')
    assert.match(await page.textContent('#testResult'), /sent/i)
    await field('alertSound').uncheck()
    await page.click('#testNotification')
    assert.ok((await received()).includes('notifications:test-silent'))
    await permission('failed')
    assert.match(await page.textContent('#testResult'), /failed/i)
    assert.ok(await page.isEnabled('#testNotification'))
    assert.ok(await page.isHidden('#requestNotifications'))
    await page.evaluate(() => delete window.ipc)
    await click('dismiss', 'dialog footer')
    assert.equal((await api('state')).layout.alerts, false)
    assert.equal((await api('state')).layout.alertSound, false)
  })
  await t.test('color previews, Tailnet detection, QR and device removal', async () => {
    await click('settings')
    await section('appearance')
    for (const scheme of ['dark', 'light']) {
      const palettes = page.locator(`button[data-scheme="${scheme}"]`)
      assert.equal(await palettes.count(), 10)
      for (const palette of await palettes.all()) {
        await palette.click()
        assert.equal(
          await page.locator('html').getAttribute('data-theme'),
          await palette.getAttribute('data-palette'),
        )
      }
    }
    await snap('appearance')
    await section('devices')
    await page.getByText('Private HTTPS', { exact: true }).waitFor()
    assert.equal(await page.inputValue('#network .copy-field input'), tailnetURL)
    await page.click('#access')
    await submit()
    await page.locator('#access').filter({ hasText: 'Enable' }).waitFor()
    await writeFile(serve, '{}')
    await page.click('#detect')
    await page.getByText('Not configured', { exact: true }).waitFor()
    assert.ok(await page.isDisabled('#pairDevice'))
    await page.click('#access')
    await page.getByText(/Configure Tailscale Serve on port 8443/).waitFor()
    await submit()
    await page.locator('#pairDevice:enabled').waitFor()
    await page.click('#networkHelp summary')
    await page.locator('#networkHelp li').last().waitFor()
    await snap('network-help')
    await page.click('#networkHelp summary')
    for (const [width, height] of [
      [1440, 900],
      [768, 500],
      [390, 660],
    ]) {
      await page.setViewportSize({ width, height })
      assert.ok(
        await page
          .locator('dialog')
          .evaluate((el) => el.offsetHeight <= innerHeight && el.scrollWidth <= el.clientWidth),
      )
      await snap('devices-' + width)
    }
    await page.setViewportSize({ width: 1360, height: 840 })
    await page.click('#pairDevice')
    await submit()
    await page.locator('canvas[width="248"]').waitFor()
    const link = new URL(await page.locator('dialog input').inputValue())
    assert.equal(link.origin, tailnetURL)
    const device = await mobile('pair', { name: 'Tablet', code: link.hash.slice(1) })
    await page.locator('.device-row').waitFor()
    await page.click('.device-row button')
    await submit()
    await page.locator('#connections p').waitFor()
    await assert.rejects(mobile('state', {}, device), /Unauthorized/)
    await page.keyboard.press('Escape')
    await page.locator('html[data-theme=Graphite]').waitFor()
  })
  await t.test('native settings, profile feedback and recovery in Add project', async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('ade-settings')))
    await section('notifications')
    await field('alerts').waitFor()
    await click('dismiss', 'dialog footer')
    await click('add')
    assert.equal(await field('exe').inputValue(), fake)
    await checkHeights()
    const report = page.locator('.profile-picker [role=status]')
    await report.getByText('1 profile loaded').waitFor()
    const url = endpoint.origin + '/v1'
    let response
    await page.route(url, async (route) => {
      if (route.request().postDataJSON()?.op === 'profiles') response = route
      else await route.continue()
    })
    await click('discover')
    await until(() => response)
    assert.equal(await report.textContent(), 'Loading profiles…')
    assert.ok(await page.locator('[data-act=discover]').isDisabled())
    await field('exe').fill('/missing/hermes')
    await response.fulfill({ json: { profiles: ['stale'] } })
    await page.unroute(url)
    await click('discover')
    await report.getByText(/executable not found/i).waitFor()
    assert.ok(await page.locator('dialog [type=submit]').isDisabled())
    await field('exe').fill(fake)
    await click('discover')
    await report.getByText('1 profile loaded').waitFor()
    assert.equal(await field('profile').inputValue(), 'default')
    await field('name').fill('Studio')
    await snap('new-project')
  })
  await t.test(
    'directory picker preserves the form on cancel and selects local and SSH directories',
    async () => {
      await field('root').fill(home)
      await click('browseDirectory')
      await page.locator('.folders').getByText("Dev's repo").waitFor()
      await click('dismiss', 'dialog footer')
      assert.equal(await field('root').inputValue(), home)
      assert.equal(await field('name').inputValue(), 'Studio')
      await field('host').fill('test@fixture')
      await click('browseDirectory')
      await page.locator('.folders').getByText("Dev's repo").click()
      await page.locator('.folders').getByText('.git', { exact: true }).waitFor()
      await page.locator('[data-up]').click()
      await page.locator('.folders').getByText("Dev's repo").waitFor()
      await snap('folders')
      await page.locator('.folders').getByText("Dev's repo").click()
      await submit()
      assert.ok((await field('root').inputValue()).endsWith("/Dev's repo"))
      await field('host').fill('')
      await field('root').fill(home)
      await page.evaluate(() => {
        window.ipc = {
          postMessage: (msg) => {
            window.lastRequest = msg
          },
        }
      })
      await click('browseDirectory')
      assert.equal(await page.evaluate(() => window.lastRequest), 'folder:' + home)
      await page.evaluate(
        (detail) => window.dispatchEvent(new CustomEvent('ade-directory', { detail })),
        root,
      )
      await page.evaluate(() => {
        delete window.ipc
      })
      assert.equal(await field('root').inputValue(), root)
      await click('discover')
      await page.getByText('1 profile loaded').waitFor()
    },
  )
  await submit()
  await page.locator('.project.active').waitFor()
  const project = (await api('state')).projects
  const p = Object.values(project)[0]
  assert.ok(p)
  await t.test('rename a group and choose an existing or new group', async () => {
    await click('renameGroup')
    await field('name').fill('My studio')
    await submit()
    await page.locator('.group-heading').getByText('My studio').waitFor()
    await click('add')
    assert.equal(await field('name').getAttribute('autocorrect'), 'off')
    assert.equal(await field('group').inputValue(), 'My studio')
    await field('group').selectOption('')
    await field('newGroup').fill('Other')
    await field('group').selectOption('My studio')
    assert.ok(await field('newGroup').isDisabled())
    await click('dismiss', 'dialog footer')
    await page.locator('dialog[open]').waitFor({ state: 'detached' })
  })
  await t.test('a state poll during an in-flight save keeps the newest revision', async () => {
    let held,
      polled = false
    const url = endpoint.origin + '/v1'
    await page.route(url, async (route) => {
      const op = route.request().postDataJSON().op
      if (op === 'layout' && !held) {
        const response = await route.fetch()
        held = () => route.fulfill({ response })
        return
      }
      if (op === 'state' && held) {
        const response = await route.fetch()
        await route.fulfill({ response })
        polled = true
        return
      }
      await route.continue()
    })
    await page.keyboard.press('Meta+b')
    await until(() => polled)
    await held()
    await page.unroute(url)
    await page.keyboard.press('Meta+b')
    await until(async () => (await api('state')).layout.leftHidden === false)
    assert.equal(await page.locator('.failure').count(), 0)
  })
  await t.test('Git retries without review data and rejects incomplete snapshots', async () => {
    const url = endpoint.origin + '/v1'
    let incomplete = false
    await page.route(url, (route) => {
      const q = route.request().postDataJSON()
      if (q.op === 'git' && (q.review || incomplete)) return route.fulfill({ json: {} })
      return route.continue()
    })
    try {
      await click('git', '#inspector')
      await page.locator('#panel .changes').waitFor()
      incomplete = true
      await click('refresh', '#panel')
      await page.getByText(/Incomplete Git status/).waitFor()
      assert.equal(await page.locator('[data-git=commit]').count(), 0)
    } finally {
      await page.unroute(url)
      await click('files', '#inspector')
    }
  })
  await t.test('file viewer, draft, save, Git and stale writes', async () => {
    await click('openFile', '.tree')
    const text = page.locator('.source textarea')
    assert.equal(await text.getAttribute('readonly'), '')
    const original = await text.inputValue()
    await page.click('#toggle')
    await text.press('x')
    await page.click('#undoFile')
    assert.equal(await text.inputValue(), original)
    await text.fill('discard this')
    await snap('editing')
    await page.click('#cancelFile')
    await page.keyboard.press('Escape')
    assert.equal(await text.inputValue(), 'discard this')
    await page.click('#cancelFile')
    await submit()
    assert.equal(await text.inputValue(), original)
    assert.ok(await text.evaluate((el) => el.readOnly))
    assert.equal(await readFile(join(root, 'demo.rs'), 'utf8'), original)
    await page.click('#toggle')
    await text.fill('fn demo() {}\n')
    await page.click('#toggle')
    await page.keyboard.press('Meta+s')
    await until(async () => (await readFile(join(root, 'demo.rs'), 'utf8')).includes('demo'))
    await click('git', '#inspector')
    await page.locator('[data-git=diff][title="demo.rs"]').waitFor()
    assert.equal(await page.locator('.diff, #panel pre').count(), 0)
    await page.locator('[data-git=diff][title="demo.rs"]').click()
    await page.getByText('+fn demo() {}').waitFor()
    await snap('editor')
    await assert.rejects(api('read', { project: p.id, path: 'escape/endpoint.json' }), /Outside/)
    await assert.rejects(
      api('write', { project: p.id, path: 'demo.rs', original: 'stale', text: 'replace' }),
      /changed/,
    )
  })
  await t.test('Git tree, explicit actions, staged and unstaged diffs, local push', async () => {
    await mkdir(join(root, 'src'))
    const path = 'src/new file.txt'
    await writeFile(join(root, path), 'first\n')
    await page.keyboard.press('Meta+p')
    assert.equal(await page.locator('#panel .search').evaluate((el) => document.activeElement === el), true)
    await page.locator('[data-folder=src] summary').click()
    await page.locator('.tree [data-val="src/new file.txt"]').waitFor()
    await snap('explorer')
    await page.click('[data-collapse]')
    await page.fill('#panel .search', 'NEW FILE')
    await page.locator('.results [data-val="src/new file.txt"]').waitFor()
    assert.deepEqual((await api('files', { project: p.id, query: 'escape' })).matches, [])
    await writeFile(join(root, 'src', 'notes.md'), '# Review\n\n[New file](new%20file.txt)')
    await page.fill('#panel .search', 'notes.md')
    await page.locator('.results [data-val="src/notes.md"]').waitFor()
    await page.press('#panel .search', 'Enter')
    await page.click('#preview')
    await page.locator('.markdown-preview h1').getByText('Review').waitFor()
    await page.locator('.markdown-preview a').click()
    await page.locator('textarea[aria-label="new file.txt"]').waitFor()
    await page.keyboard.press('Meta+w')
    await page.locator('#preview').waitFor()
    await page.keyboard.press('Meta+w')
    await rm(join(root, 'src', 'notes.md'))
    await click('git', '#inspector')
    const row = (area) => page.locator(`[data-area=${area}] .change`).filter({ hasText: 'new file.txt' })
    const action = async (area, name) => row(area).locator(`[data-git=${name}]`).click()
    await click('refresh', '#inspector')
    await action('work', 'diff')
    await page.getByText('+first', { exact: true }).waitFor()
    assert.equal(await page.getByText('+fn demo() {}').count(), 0)
    await action('work', 'stage')
    await page.keyboard.press('Escape')
    assert.equal(git('diff', '--cached', '--name-only').length, 0)
    await assert.rejects(api('stage', { project: p.id, path }), /Confirmation/)
    await action('work', 'stage')
    await submit()
    await action('index', 'unstage')
    await submit()
    await action('work', 'stage')
    await submit()
    await row('index').waitFor()
    await writeFile(join(root, path), 'second\n')
    await click('refresh', '#inspector')
    await action('work', 'diff')
    await page.getByText('+second', { exact: true }).waitFor()
    await row('index').waitFor()
    await page.locator('.diff-tools [data-split]').click()
    await page.locator('.diff .pair .added').waitFor()
    await page.locator('.recent div').first().waitFor()
    await page.locator('.commit-message').fill('test: add fixture')
    const commitDrafts = async () => (await api('state')).layout.spaces[p.id].commitDrafts
    await until(async () => Object.values((await commitDrafts()) || {}).includes('test: add fixture'))
    assert.equal(await row('work').locator('.stats').textContent(), '+1 −1')
    await page.fill('#panel .search', 'demo.rs')
    assert.equal(await row('work').count(), 0)
    assert.equal(await page.locator('.git-heading [data-git=stage]').count(), 0)
    await page.fill('#panel .search', '')
    await page.click('[data-git=mode]')
    await row('work').locator('small').getByText('src').waitFor()
    await snap('git')
    await action('index', 'diff')
    await page.getByText('+first', { exact: true }).waitFor()
    await action('work', 'discard')
    await page.keyboard.press('Escape')
    assert.equal(await readFile(join(root, path), 'utf8'), 'second\n')
    await action('work', 'discard')
    await submit()
    await row('work').waitFor({ state: 'detached' })
    assert.equal(await readFile(join(root, path), 'utf8'), 'first\n')
    await page.click('[data-git=commit]')
    assert.equal(await field('message').inputValue(), 'test: add fixture')
    await submit()
    await until(() => git('log', '-1', '--format=%s').toString().trim() === 'test: add fixture')
    await until(async () => !Object.keys(await commitDrafts()).length)
    await page.click('[data-git=push]')
    await page.keyboard.press('Escape')
    assert.equal(git('--git-dir=' + join(home, 'remote.git'), 'branch').length, 0)
    await page.click('[data-git=push]')
    await submit()
    await page.locator('dialog[open]').waitFor({ state: 'detached' })
    assert.equal(
      git('--git-dir=' + join(home, 'remote.git'), 'rev-parse', 'HEAD').toString(),
      git('rev-parse', 'HEAD').toString(),
    )
    await click('files', '#inspector')
  })
  await t.test('shortcut conflict, command palette and sandboxed browser', async () => {
    await click('settings')
    await section('keys')
    await field('chat').press('Meta+t')
    await page.getByText(/Already used by/).waitFor()
    await page.click('[data-edit-key=chat]')
    await snap('edit-key')
    await page.keyboard.press('Meta+Shift+u')
    await submit()
    assert.equal(await field('chat').inputValue(), '⌘⇧U')
    await page.click('[data-clear-key=chat]')
    await submit()
    await until(async () => (await api('state')).layout.keys.chat === '')
    await page.keyboard.press('Meta+n')
    assert.equal(await page.locator('dialog[open]').count(), 0)
    await click('settings')
    await section('keys')
    assert.equal(await field('chat').inputValue(), '')
    await page.click('[data-clear-key=chat]:has(.lucide-refresh-cw)')
    assert.equal(await field('chat').inputValue(), '⌘N')
    await page.locator('[data-clear-key=chat] .lucide-x').waitFor()
    await snap('shortcuts')
    await click('defaults', 'dialog')
    await submit()
    for (const query of ['', 'Browser']) {
      await page.keyboard.press('Meta+k')
      await page.fill('dialog input', query)
      await page.keyboard.press('Escape')
      assert.equal(await page.locator('dialog[open]').count(), 0)
    }
    await page.keyboard.press('Meta+k')
    await page.fill('dialog input', 'Browser')
    await page.press('dialog input', 'Enter')
    await page.route('https://sample.invalid/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<h1>Preview</h1>' }),
    )
    await page.fill('input[type=url]', 'sample.invalid')
    await page.press('input[type=url]', 'Enter')
    await page.frameLocator('iframe').getByText('Preview').waitFor()
    assert.equal(await page.inputValue('input[type=url]'), 'https://sample.invalid/')
    assert.equal(await page.locator('iframe').getAttribute('sandbox'), 'allow-scripts allow-forms')
    await page.fill('input[type=url]', 'javascript:alert(1)')
    await page.click('.browser-bar button[type=submit]')
    await page.getByText(/Enter a valid/).waitFor()
    assert.equal(await page.locator('iframe').getAttribute('src'), 'https://sample.invalid/')
    let held
    await page.route('http://localhost:8123/**', (route) => {
      held = route
    })
    await page.fill('input[type=url]', 'localhost:8123/test')
    await page.click('.browser-bar button[type=submit]')
    await page
      .locator('.browser-status')
      .getByText(/Loading/)
      .waitFor()
    await until(() => held)
    await held.fulfill({ contentType: 'text/html', headers: { 'X-Frame-Options': 'DENY' }, body: 'Denied' })
    assert.equal(await page.locator('.browser-bar a').getAttribute('href'), 'http://localhost:8123/test')
    await page.getByText(/Some sites block/).waitFor()
    await click('backUrl')
    await page.frameLocator('iframe').getByText('Preview').waitFor()
    await page.locator('.tab.active [data-act=tab]').click({ button: 'middle' })
    await page.locator('iframe').waitFor({ state: 'detached' })
  })
  await t.test('split PTYs survive a client reload', async () => {
    await page.keyboard.press('Meta+t')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.locator('.pane').waitFor()
    assert.equal(await page.locator('#view > .bar').count(), 0)
    await page.keyboard.press('Meta+d')
    await page.locator('.split.right').waitFor()
    const leftPane = page.locator('.pane').first()
    const original = await leftPane.getAttribute('data-pane')
    await assert.rejects(api('restartShell', { project: p.id, id: original }), /still running/)
    const interrupt = async (route) => {
      const q = route.request().postDataJSON()
      if (q.op === 'poll' && q.id === original) return route.abort()
      await route.continue()
    }
    await page.route('**/v1', interrupt)
    await leftPane.getByText('Reconnecting…').waitFor()
    await api('input', { id: original, text: 'echo LIVE$((4+4))\r' })
    await page.unroute('**/v1', interrupt)
    await until(async () => (await leftPane.locator('.xterm-rows').textContent()).includes('LIVE8'))
    assert.equal(await leftPane.getAttribute('data-pane'), original)
    const rightPane = page.locator('.pane').last()
    const other = await rightPane.getAttribute('data-pane')
    await until(async () => (await api('state')).layout.spaces[p.id].tabs.at(-1)?.focus === other)
    await page.goto('about:blank')
    await api('stop', { id: original })
    await api('stop', { id: other })
    await writeFile(join(home, 'panes', original), 'SAVED SCROLLBACK\r\n')
    let restores = 0
    const race = async (route) => {
      const q = route.request().postDataJSON()
      if (q.op === 'restartShell' && q.id === original && ++restores === 1)
        return route.fulfill({ status: 503, json: { error: 'Host unavailable' } })
      if (q.op === 'restartShell' && q.id === other) await api('restartShell', { id: other, project: p.id })
      await route.continue()
    }
    await page.route('**/v1', race)
    await page.goto(endpoint.origin)
    await leftPane.locator('.xterm-rows').filter({ hasText: 'SAVED SCROLLBACK' }).waitFor()
    await rightPane.locator('header [role=status]:empty').waitFor({ state: 'attached' })
    assert.equal(await leftPane.locator('header [role=status]').textContent(), 'Disconnected')
    await leftPane.getByRole('button', { name: 'Retry' }).click()
    await leftPane.locator('header [role=status]:empty').waitFor({ state: 'attached' })
    assert.equal(restores, 2)
    for (const [pane, id] of [
      [rightPane, other],
      [leftPane, original],
    ]) {
      await pane.locator('header [role=status]:empty').waitFor({ state: 'attached' })
      assert.equal(await pane.getAttribute('data-pane'), id)
      await pane.locator('.xterm-helper-textarea').focus()
      await page.keyboard.type('echo RESUMED$((4+5))')
      await page.keyboard.press('Enter')
      await pane.locator('.xterm-rows').filter({ hasText: 'RESUMED9' }).waitFor()
    }
    await page.unroute('**/v1', race)
    assert.equal((await leftPane.locator('.xterm-rows').textContent()).split('SAVED SCROLLBACK').length, 2)
    // Force the old readiness marker out of the viewport before resizing and restoring.
    await api('input', { id: original, text: 'seq 100; echo SCROLLED$((5+5))\r' })
    const rows = leftPane.locator('.xterm-rows')
    await rows.filter({ hasText: 'SCROLLED10' }).waitFor()
    assert.doesNotMatch(await rows.textContent(), /RESUMED9/)
    await leftPane.locator('[data-act=down]').click()
    await page.locator('.split.down').waitFor()
    assert.equal(await page.locator('.split.down > .pane').first().getAttribute('data-pane'), original)
    assert.equal(await page.locator('.pane').count(), 3)
    for (const pane of await page.locator('.pane').all()) {
      const actions = pane.locator('header button.only')
      assert.deepEqual(await actions.evaluateAll((nodes) => nodes.map((n) => n.dataset.act)), [
        'right',
        'down',
        'closePane',
      ])
      assert.equal(await pane.locator('header svg').count(), 3)
    }
    assert.equal((await api('shutdown')).busy, true)
    const id = await page.locator('.pane.selected').getAttribute('data-pane')
    await api('input', { id, text: 'echo ADE$((10+2))\r' })
    await until(async () =>
      Buffer.from((await api('poll', { id })).bytes)
        .toString()
        .includes('ADE12'),
    )
    await until(async () => (await api('state')).layout.spaces[p.id].tabs.at(-1)?.focus === id)
    await page.reload()
    await page.locator('.split.down').waitFor()
    assert.equal(await page.locator('.pane.selected').getAttribute('data-pane'), id)
    await page.evaluate(() => document.fonts.load('14px "Hermes Symbols"', '\ue0b0'))
    assert.ok(
      await page.evaluate(() =>
        [...document.fonts].some((f) => f.family.includes('Hermes Symbols') && f.status === 'loaded'),
      ),
    )
    await api('input', { id, text: "printf ' main   ✓ á ñ\\n'\r" })
    await until(async () => (await page.locator('.pane.selected .xterm-rows').textContent()).includes(''))
    await snap('terminal')
    await click('settings')
    await section('appearance')
    await page.click('[data-palette=Glacier]')
    await submit()
    await page.locator('.pane.selected .xterm-rows').waitFor()
    assert.equal(await page.locator('.pane.selected').getAttribute('data-pane'), id)
    assert.equal(
      await page.locator('.pane.selected').evaluate((el) => getComputedStyle(el).backgroundColor),
      'rgb(241, 246, 251)',
    )
    await snap('terminal-light')
    await page.locator('.pane.selected header [role=status]:empty').waitFor({ state: 'attached' })
    await page.locator('.pane.selected .xterm-helper-textarea').focus()
    // Wait for the nested shell's prompt, not the echo of its launch command.
    await api('input', { id, text: "PS1='INNER'$((4+3)) /bin/sh -i; echo BACK$((7+6))\r" })
    await page.locator('.pane.selected .xterm-rows').filter({ hasText: 'INNER7' }).waitFor()
    await page.keyboard.press('Control+d')
    await until(async () =>
      Buffer.from((await api('poll', { id })).bytes)
        .toString()
        .includes('BACK13'),
    )
    assert.equal(await page.locator('.pane').count(), 3)
    await page.keyboard.press('Control+d')
    for (const [count, expected] of [
      [2, original],
      [1, other],
    ]) {
      await until(async () => (await page.locator('.pane').count()) === count)
      const pane = page.locator('.pane.selected')
      assert.equal(await pane.getAttribute('data-pane'), expected)
      await pane.locator('header [role=status]:empty').waitFor({ state: 'attached' })
      await pane.locator('.xterm-helper-textarea:focus').waitFor({ state: 'attached' })
      // A resize can move RESUMED9 into scrollback. Verify fresh input and output.
      await page.keyboard.type('echo READY$((6+5))')
      await page.keyboard.press('Enter')
      await pane.locator('.xterm-rows').filter({ hasText: 'READY11' }).waitFor()
      await page.keyboard.press('Control+d')
    }
    await page.locator('.terminals').waitFor({ state: 'detached' })
    assert.equal(await page.locator('dialog[open]').count(), 0)
  })
  await t.test('ACP approval, Markdown, history and activity', async () => {
    await page.keyboard.press('Meta+n')
    assert.equal(await field('target').inputValue(), 'current')
    await until(async () =>
      (await field('target').locator('option').first().textContent()).includes(
        git('branch', '--show-current').toString().trim(),
      ),
    )
    await field('target').selectOption('new')
    await field('branch').fill('feat/demo')
    assert.ok((await field('root').inputValue()).endsWith('-feat-demo'))
    await field('target').selectOption('current')
    await snap('new-chat')
    await submit()
    await page.locator('[data-act=send]').waitFor()
    const actions = page.locator('#controls [data-act=send], #controls [data-act=enqueue]')
    assert.deepEqual(
      await actions.evaluateAll((buttons) =>
        buttons.map((b) => [b.dataset.act, b.textContent, b.title, b.getAttribute('aria-label')]),
      ),
      [
        ['enqueue', '', 'Send to queue', 'Send to queue'],
        ['send', '', 'Send', 'Send'],
      ],
    )
    await page.setViewportSize({ width: 320, height: 844 })
    const [queue, send] = await actions.evaluateAll((buttons) =>
      buttons.map((b) => [b.offsetLeft, b.offsetTop]),
    )
    assert.equal(send[1], queue[1])
    assert.ok(queue[0] < send[0] && send[0] > 160)
    const controls = await page.locator('#controls button').evaluateAll((buttons) =>
      buttons.map((b) => {
        const { top, height, right } = b.getBoundingClientRect()
        return { top, height, right }
      }),
    )
    assert.equal(controls.length, 5)
    assert.ok(controls.every((b) => b.top === controls[0].top && b.height === 44 && b.right <= 320))
    await page.setViewportSize({ width: 1360, height: 840 })
    await page.keyboard.press('Meta+k')
    await page.fill('dialog input', 'queue')
    await page.keyboard.press('ArrowDown')
    assert.equal(await page.locator('dialog :focus').textContent(), 'Send to queue')
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('dialog[open]').count(), 0)
    const url = endpoint.origin + '/v1'
    const chatId = Object.keys((await api('state')).chats)[0]
    const commands = []
    await page.route(url, (route) => {
      const q = route.request().postDataJSON()
      if (q.op !== 'runCommand') return route.continue()
      commands.push(q)
      if (q.command === 'denied') return route.fulfill({ status: 400, json: { error: 'denied' } })
      return route.fulfill({ json: { stdout: '<script>sample</script>', stderr: 'diagnostic', code: 2 } })
    })
    await page.fill('#prompt', '!')
    await page.press('#prompt', 'Enter')
    await page
      .locator('#commandMode')
      .filter({ hasText: /Run command/ })
      .waitFor()
    assert.equal(await page.locator('#controls [data-act=enqueue]').isVisible(), false)
    await page.keyboard.press('Meta+k')
    assert.equal(await page.locator('dialog [data-act=enqueue]').count(), 0)
    await page.keyboard.press('Escape')
    assert.equal(await page.inputValue('#prompt'), '!')
    await page.fill('#prompt', '! printf test')
    await page.press('#prompt', 'Enter')
    await page.locator('.direct-command').getByText('diagnostic').waitFor()
    assert.equal(await page.locator('.direct-command script').count(), 0)
    assert.match(await page.locator('.direct-command').textContent(), /exit 2/)
    assert.equal(await page.inputValue('#prompt'), '')
    await page.fill('#prompt', '!denied')
    await click('send')
    await page.locator('#requests [role=alert]').waitFor()
    assert.equal(await page.inputValue('#prompt'), '!denied')
    assert.deepEqual(
      commands.map((q) => [q.id, q.command]),
      [
        [chatId, 'printf test'],
        [chatId, 'denied'],
      ],
    )
    assert.equal((await api('state')).chats[chatId].messages.length, 0)
    await page.fill('#prompt', '')
    await page.unroute(url)
    await page.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text) => {
            window.copied = text
          },
        },
      }),
    )
    await click('copySession', '#tabs')
    const reference = `ade:${chatId}`
    assert.equal(await page.evaluate(() => window.copied), reference)
    await page.locator('.tab.active [data-act=tab]').click({ button: 'right' })
    assert.equal(await page.locator('dialog .copy-field').count(), 0)
    assert.equal(await page.locator('dialog').evaluate((el) => getComputedStyle(el).animationName), 'none')
    await page.getByRole('menuitem', { name: 'Copy session ID' }).click()
    assert.equal(await page.locator('dialog .copy-field input').first().inputValue(), reference)
    assert.equal(await page.locator('dialog .copy-field input').last().inputValue(), 'demo')
    await page.keyboard.press('Escape')
    await page.evaluate(() => {
      navigator.clipboard.writeText = async () => {
        throw Error('Clipboard unavailable')
      }
    })
    await click('copySession', '#tabs')
    await page.locator('dialog .copy-field').first().waitFor()
    assert.equal(await page.evaluate(() => document.activeElement.value), reference)
    await page.keyboard.press('Escape')
    await assert.rejects(api('permission', { id: chatId, enabled: true }), /confirmation required/)
    await click('permissions')
    await field('permission').selectOption('yolo')
    await page.getByText(/delete files without asking/).waitFor()
    await snap('permissions')
    await submit()
    await page.getByText('Gateway unavailable').waitFor()
    assert.equal((await api('state')).chats[chatId].yolo, null)
    await page.keyboard.press('Escape')
    let held
    await page.route(url, async (route) => {
      if (route.request().postDataJSON().op === 'send') held = route
      else await route.continue()
    })
    await page.fill('#prompt', 'Review changes')
    await page.press('#prompt', 'Enter')
    await until(() => held)
    assert.equal(await page.locator('#progress').textContent(), 'Sending…')
    const working = page.locator('.transcript .turn-card.working')
    assert.equal(await working.locator('.turn-phase').innerText(), 'Sending…')
    assert.ok(await working.locator('.turn-ghost').isVisible())
    assert.ok(await page.locator('#progress').isHidden())
    assert.ok(await page.locator('[data-act=send]').isDisabled())
    let liveRequest
    const liveEvents = [
      { kind: 'think' },
      { kind: 'read', title: 'read_file', input: 'demo.rs', output: 'Sample source' },
      { kind: 'execute', title: 'terminal', input: 'pwd', output: root },
    ]
    let lookups = 0
    await page.unroute(url)
    await page.route(url, (route) => {
      const q = route.request().postDataJSON()
      if (q.op !== 'proxyActivity' || q.id !== chatId || q.turn !== 0) return route.continue()
      if (!q.liveTime && !liveRequest) {
        liveRequest = route
        return
      }
      if (q.liveTime) {
        assert.equal(q.liveTime, sent)
        lookups++
      }
      return route.fulfill({
        json: { 0: { time: sent, events: q.liveTime ? liveEvents : metadata() } },
      })
    })
    await held.continue()
    const waiting = page.locator('#progress summary')
    // The wait state now lives on the turn card, so #progress stays mounted but
    // hidden while a turn is working. Its content must still be there.
    await waiting.waitFor({ state: 'attached' })
    await page.locator('.project[data-state=working]').waitFor()
    await page.locator('.rail[data-state=working]').waitFor()
    const sent = (await api('state')).chats[chatId].messages.at(-1).time
    const metadata = () => liveEvents.map(({ kind, title }) => ({ kind, title }))
    await page
      .locator('#progress [role=timer]')
      .filter({ hasText: /[1-9]\d* s/ })
      .waitFor({ state: 'attached' })
    await until(() => liveRequest)
    assert.equal(await working.count(), 1)
    assert.equal(await working.locator('.turn-phase').innerText(), 'Sent · Waiting for Hermes…')
    assert.ok(await working.locator('.turn-ghost').isVisible())
    assert.match(await working.locator('.turn-timer').innerText(), /[1-9]\d* s/)
    assert.ok(await page.locator('#progress').isHidden())
    await snap('turn-waiting')
    assert.equal(await page.locator('#progress details[open]').count(), 0)
    await liveRequest.fulfill({
      json: { 0: { time: sent, events: metadata(), update: 'Checking files <em>' } },
    })
    await page.locator('.agent-update').getByText('Checking files <em>').waitFor()
    assert.match(await waiting.textContent(), /Last activity/)
    const live = page.locator('.transcript .user + .turn-card .turn')
    await live.getByText('1 command').waitFor()
    assert.equal(lookups, 0)
    await live.getByText('1 command').click()
    await live.getByText('$ pwd').waitFor()
    assert.ok(await live.getByText('Sample source').isHidden())
    await live.getByRole('button', { name: '1 read', exact: true }).click()
    await live.getByText('Sample source').waitFor()
    assert.equal(lookups, 1)
    liveEvents.push({ kind: 'read', title: 'read_file', input: 'next.rs', output: 'New source' })
    await live.getByText('New source').waitFor({ timeout: 10000 })
    const reads = live.getByRole('button', { name: '2 reads', exact: true })
    await reads.waitFor()
    await live.getByText('$ pwd').waitFor()
    await live.getByText('1 thought').click()
    await live.getByText(/Reasoning phase 1/).waitFor()
    await reads.click()
    assert.ok(await live.getByText('Sample source').isHidden())
    await snap('waiting')
    await live.locator('summary').click({ position: { x: 6, y: 12 } })
    await page.unroute(url)
    await writeFile(join(home, 'waiting'), '')
    await working.getByText('Thinking…').waitFor()
    await snap('turn-thinking')
    assert.equal(await waiting.count(), 0)
    await page.locator('.tab.active .dot.idle').waitFor()
    await page.locator('.project[data-state=idle]').waitFor()
    assert.equal((await api('state')).chats[chatId].state, 'working')
    assert.ok(!JSON.stringify(await api('state')).includes('private test content'))
    await writeFile(join(home, 'thinking'), '')
    await working.getByText('Using tool: Inspect files').waitFor()
    const summary = page.locator('.turn > summary')
    assert.equal(await summary.textContent(), 'Work · 1 read, 1 thought')
    await summary.click({ position: { x: 6, y: 12 } })
    await snap('working')
    await writeFile(join(home, 'tool'), '')
    await page.locator('[data-act=reply]').waitFor()
    assert.equal(await working.count(), 0)
    await page.locator('.project[data-state=attention]').waitFor()
    await page.locator('.rail[data-state=attention]').waitFor()
    assert.equal(await page.locator('#progress').textContent(), 'Waiting for approval')
    await snap('approval')
    await page.locator('.tab.active .dot.idle').waitFor()
    assert.ok(await page.locator('[data-act=reply]').first().isVisible())
    await click('model')
    await field('model').selectOption('second')
    await submit()
    await page.getByText(/Change pending/).waitFor()
    await click('reply')
    await page.locator('.assistant strong').waitFor()
    await page.locator('.project[data-state=completed]').waitFor()
    await page.locator('.rail[data-state=completed]').waitFor()
    await page.locator('.tab.active .dot.completed').waitFor()
    await click('settings')
    await delay(2100)
    assert.ok(await page.locator('.tab.active .dot.completed').isVisible())
    await page.keyboard.press('Escape')
    await page.locator('.tab.active .dot.idle').waitFor()
    await page.locator('.project[data-state=idle]').waitFor()
    await until(async () => {
      const data = await api('state')
      return data.layout.seen?.[chatId] === data.chats[chatId].updated
    })
    await page.getByRole('button', { name: 'second', exact: true }).waitFor()
    let catalog
    const modelRoute = async (route) => {
      const q = route.request().postDataJSON()
      if (q.op !== 'modelOptions') return route.fallback()
      catalog = route
    }
    await page.route('**/v1', modelRoute)
    try {
      await click('model')
      await until(() => catalog)
      assert.equal(await field('provider').count(), 1)
      const original = await field('provider').elementHandle()
      await catalog.fulfill({
        json: {
          providers: [
            { slug: 'cloud', name: 'Cloud', models: ['fast:latest'] },
            { slug: 'xai-oauth', name: 'xAI Grok', models: ['grok-4.6'] },
          ],
        },
      })
      await field('provider').selectOption('xai-oauth')
      assert.ok(await original.evaluate((el) => el.isConnected))
      await field('model').selectOption('xai-oauth:grok-4.6')
      assert.equal(await field('model').locator('option[value="cloud:fast:latest"]').count(), 0)
      await snap('chat-grok')
      await page.keyboard.press('Escape')
    } finally {
      await page.unroute('**/v1', modelRoute)
    }
    assert.ok(await page.locator('#progress').isHidden())
    assert.equal(await page.locator('.assistant strong').textContent(), 'Done')
    await page
      .locator('.turn-metrics')
      .filter({ hasText: /Response time: .* s · 1,200 tokens/ })
      .waitFor()
    let speech
    await page.route(url, (route) => {
      if (route.request().postDataJSON().op !== 'speak') return route.continue()
      speech = route
    })
    await click('speak')
    await until(() => speech)
    assert.equal(speech.request().postDataJSON().id, chatId)
    assert.equal(speech.request().postDataJSON().text, undefined)
    await page.getByRole('button', { name: 'Stop reading' }).click()
    await speech.fulfill({ json: { error: 'speech' } })
    // WebKit may require a second gesture after synthesis. Reuse the same audio.
    await page.evaluate(() => {
      window.nativeAudio = window.Audio
      window.played = []
      window.Audio = class {
        async play() {
          window.played.push(this.src)
          if (window.played.length === 1) throw new DOMException('Gesture required', 'NotAllowedError')
          this.onended()
        }
        pause() {}
      }
    })
    speech = null
    await click('speak')
    await until(() => speech)
    await speech.fulfill({ json: { clips: ['first', 'second'] } })
    await page.getByRole('button', { name: 'Play audio' }).click()
    await page.getByRole('button', { name: /Read aloud with/ }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.played), ['first', 'first', 'second'])
    await page.evaluate(() => {
      window.Audio = window.nativeAudio
    })
    await page.unroute(url)
    assert.equal(
      await summary.textContent(),
      'Work · 1 command, 1 edit, 1 read, 1 search, 1 thought, 1 tool · 1 failed',
    )
    await page.locator('.turn .tool-title').filter({ hasText: 'web_search: fixture' }).waitFor()
    await page.getByText('$ pwd', { exact: true }).waitFor()
    await page.locator('.turn').getByText(root, { exact: true }).waitFor()
    await page.getByText('File summary', { exact: true }).waitFor()
    await snap('turn')
    const readSession = (id) =>
      JSON.parse(
        execFileSync('target/debug/hermes-ade', ['session', id], { env, encoding: 'utf8', stdio: 'pipe' }),
      )
    const transcript = readSession(reference)
    assert.equal(transcript.hermesSessionId, 'demo')
    assert.deepEqual(readSession('demo'), transcript)
    assert.equal(transcript.messages.at(-1).content, '**Done**')
    assert.ok(!JSON.stringify(transcript).includes('private test content'))
    assert.ok(!JSON.stringify(transcript).includes('File summary'))
    assert.throws(() => readSession(reference.slice(0, -1)), /Session not found/)
    const mentioned = [
      'Dockerfile',
      'src/buildtool',
      '.env.local',
      'src/schema.graphql',
      'src/guía rápida.md',
      'src/config.dev',
      'src/fixture.unusual',
    ]
    for (const name of mentioned) await writeFile(join(root, name), name)
    await page.fill('#prompt', 'Text only')
    await page.press('#prompt', 'Enter')
    await page.getByText('Only an answer', { exact: true }).waitFor()
    await page
      .locator('.turn-metrics')
      .last()
      .filter({ hasText: /475 tokens/ })
      .waitFor()
    await page.locator('.assistant td').getByText('Passed').waitFor()
    await page.locator('.assistant blockquote a[href="https://example.invalid/docs"]').waitFor()
    await page.locator('.assistant a[href="https://example.invalid/security"]').waitFor()
    await page.locator('.assistant a[href="demo.rs"] code').waitFor()
    await page.locator('.assistant a[href="docs/NOTES.md"]').waitFor()
    await page.locator('.assistant a[href="https://example.invalid/Dockerfile"]').waitFor()
    // The same text with and without a scheme must resolve differently once
    // this turn's project listing has arrived.
    await page.locator('.assistant a[data-file-ref][href="config.dev"]').waitFor()
    await page.locator('.assistant a[href="src/fixture.unusual"] code').filter({ hasText: '#L4' }).waitFor()
    await page.locator('.assistant a[href="https://config.dev"]').waitFor()
    await page.locator('.assistant a[href="https://docs.rs"]').waitFor()
    await page.locator('.assistant a[href="https://react.dev/learn"]').waitFor()
    await page.locator('.assistant a[href="http://localhost:3000"]').waitFor()
    await page.locator('.assistant a[data-file-ref] code').filter({ hasText: 'src/new file.txt' }).waitFor()
    assert.equal(
      await page
        .locator('.assistant a')
        .filter({ hasText: /npm run|object\.method|other\.txt|test@/ })
        .count(),
      0,
    )
    for (const host of ['config.dev', 'docs.rs']) {
      await page.route(`https://${host}/`, (route) => route.fulfill({ contentType: 'text/html', body: host }))
      await page.locator(`.assistant a[href="https://${host}"]`).click()
      await page.frameLocator('iframe').getByText(host).waitFor()
      await click('close', '.tab.active')
    }
    for (const name of mentioned) {
      const label = name.replace(/^src\/(?=buildtool|schema|config)/, '')
      await page.locator('.assistant a[data-file-ref]').filter({ hasText: label }).first().click()
      await page.locator(`.editor-bar [title="${name}"]`).waitFor()
      assert.equal(await page.inputValue('.source textarea'), name)
      await click('close', '.tab.active')
    }
    for (const name of mentioned) await rm(join(root, name))
    await writeFile(join(root, 'src', 'SECURITY.md'), 'Security policy\n')
    await page.locator('.assistant a[href="SECURITY.md"]').click()
    await page.locator('.editor-bar [title="src/SECURITY.md"]').waitFor()
    assert.equal(await page.inputValue('.source textarea'), 'Security policy\n')
    assert.equal(await page.locator('iframe').count(), 0)
    await click('close', '.tab.active')
    await rm(join(root, 'src', 'SECURITY.md'))
    await page.locator('.assistant a[href="SECURITY.md"]').click()
    await page.getByText('File not found in this project: SECURITY.md').waitFor()
    await page.locator('.assistant .snippet [data-act=copyCode]').waitFor()
    assert.equal(await page.locator('.assistant script,.assistant a[href^="javascript:"]').count(), 0)
    await snap('rich')
    await page.fill('#prompt', 'unsent draft')
    for (const [key, expected] of [
      ['ArrowUp', 'Text only'],
      ['ArrowUp', 'Review changes'],
      ['ArrowDown', 'Text only'],
      ['ArrowDown', 'unsent draft'],
    ]) {
      await page.press('#prompt', key)
      assert.equal(await page.inputValue('#prompt'), expected)
    }
    await page.fill('#prompt', 'first\nlast')
    await page.press('#prompt', 'ArrowUp')
    assert.equal(await page.inputValue('#prompt'), 'first\nlast')
    const selection = () =>
      page.evaluate(() => [document.activeElement.selectionStart, document.activeElement.selectionEnd])
    await page.press('#prompt', 'Home')
    assert.deepEqual(await selection(), [0, 0])
    await page.press('#prompt', 'End')
    assert.deepEqual(await selection(), [10, 10])
    await page.press('#prompt', 'Shift+Home')
    assert.deepEqual(await selection(), [0, 10])
    await page.fill('#prompt', 'Review this:')
    const prose = page.locator('.prompt-editor textarea').first()
    const code = page.locator('.prompt-code textarea')
    const font = () => prose.evaluate((el) => getComputedStyle(el).fontFamily)
    const normal = await font()
    await page.keyboard.type('```')
    assert.equal(await font(), normal)
    assert.equal(await prose.inputValue(), 'Review this:')
    assert.equal(await code.inputValue(), '')
    assert.ok(await code.evaluate((el) => el === document.activeElement))
    await page.keyboard.press('Backspace')
    assert.equal(await code.count(), 1)
    await page.keyboard.type('const a = 1')
    await page.keyboard.press('Enter')
    await page.keyboard.type('<div>')
    assert.equal(await code.inputValue(), 'const a = 1\n<div>')
    await page.keyboard.press('Home')
    assert.deepEqual(await selection(), [0, 0])
    await page.keyboard.press('End')
    assert.deepEqual(await selection(), [17, 17])
    await snap('code-block')
    await page.keyboard.press('Escape')
    await page.keyboard.type('Another:')
    await page.keyboard.type('```')
    await page.keyboard.type('second')
    await page.locator('.prompt-code .exit-block').last().click()
    assert.equal(await code.count(), 2)
    await page.keyboard.type('End.')
    const draft = 'Review this:\n```\nconst a = 1\n<div>\n```\nAnother:\n```\nsecond\n```\nEnd.'
    await until(async () =>
      Object.values((await api('state')).layout.spaces).some((s) => s.tabs.some((t) => t.draft === draft)),
    )
    await prose.press('ArrowUp')
    assert.equal(await page.inputValue('#prompt'), 'Text only')
    await page.press('#prompt', 'ArrowDown')
    assert.equal(await code.first().inputValue(), 'const a = 1\n<div>')
    assert.equal(await code.last().inputValue(), 'second')
    assert.equal(await page.inputValue('#prompt'), 'End.')
    await page.locator('.prompt-code .unwrap-block').last().click()
    await page.locator('.prompt-code .unwrap-block').click()
    assert.equal(await code.count(), 0)
    assert.ok((await page.inputValue('#prompt')).includes('const a = 1\n<div>'))
    await page.fill('#prompt', '```js\nalert(1)\n```')
    assert.equal(await code.inputValue(), 'alert(1)')
    await page.locator('.prompt-code .unwrap-block').click()
    await page.fill('#prompt', '')
    assert.equal(await code.count(), 0)
    await page.fill('#prompt', 'Review:')
    await click('git', '#inspector')
    await page.locator('[data-git=diff][title="demo.rs"]').click()
    await page.locator('.diff [data-act=lineDraft]').first().click()
    await field('note').fill('Explain this line')
    await submit()
    await page.locator('#prompt').waitFor()
    assert.equal(await page.inputValue('#prompt'), 'Review:\n\ndemo.rs:1 — Explain this line')
    await page.fill('#prompt', '')
    await page.locator('.unreported').waitFor()
    await page.route(url, (route) => {
      const q = route.request().postDataJSON()
      if (q.op !== 'toolReport') return route.continue()
      return route.fulfill({
        json: {
          calls: q.turn > 0 ? ['web_search'] : null,
          provider: 'ollama-cloud',
          terminal: 'local',
          tools: { web: ['web_extract'] },
          catalog: { web: ['web_extract'], demo: ['mcp_demo_lookup'] },
          servers: [{ name: 'Demo', status: 'connected', count: 3 }],
        },
      })
    })
    await click('toolReport', '.unreported')
    await page.getByText('web_search', { exact: true }).waitFor()
    const report = await page.locator('.tool-report').textContent()
    assert.match(report, /Gateway: This Mac/)
    assert.match(report, /The proxy can omit tool calls/)
    assert.match(report, /Gateway profile settings/)
    assert.match(report, /Model provider: ollama-cloud/)
    assert.match(report, /Terminal: local/)
    assert.match(report, /web_search\): Not listed/)
    assert.match(report, /web_extract\): Direct/)
    await page.getByText('Full catalog (2)').click()
    await page.getByText('mcp_demo_lookup', { exact: false }).last().waitFor()
    await page.getByText('Demo · connected · 3').waitFor()
    await snap('tools')
    await page.keyboard.press('Escape')
    await page.unroute(url)
    assert.equal(await summary.count(), 1)
    await page.keyboard.press('Meta+w')
    await page.keyboard.press('Meta+Shift+h')
    await page.fill('#historyFilters [name=from]', '2099-01-01')
    assert.equal(await page.locator('.history:visible').count(), 0)
    await page.click('#historyFilters [type=reset]')
    assert.ok(await page.locator('.history:visible').count())
    await page.selectOption('#historyFilters [name=order]', 'asc')
    await snap('history-dates')
    await page.selectOption('#historyFilters [name=order]', 'desc')
    await page.fill('#historySearch', 'ade:missing')
    await page.press('#historySearch', 'Home')
    assert.deepEqual(await selection(), [0, 0])
    await page.press('#historySearch', 'End')
    assert.deepEqual(await selection(), [11, 11])
    assert.equal(await page.locator('.history:visible').count(), 0)
    await page.fill('#historySearch', reference)
    const savedMessages = (await api('state')).chats[chatId].messages
    const secondTurn = savedMessages.findIndex((m) => m.role === 'user' && m.content === 'Text only')
    const time = savedMessages[secondTurn].time
    const activityUrl = endpoint.origin + '/activity'
    const multiline = `python3 -c "\n    print('<script>')\n    print('end')\n"`
    let detailRequests = 0
    await page.route(activityUrl, (route) => {
      const { id, turn } = route.request().postDataJSON()
      assert.equal(id, chatId)
      if (turn != null) {
        assert.equal(turn, secondTurn)
        detailRequests++
        if (detailRequests === 1) return route.fulfill({ status: 502, json: { error: 'offline' } })
      }
      return route.fulfill({
        json: {
          0: { time: savedMessages[0].time, events: [{ kind: 'edit', title: 'duplicate' }] },
          [secondTurn]: {
            time,
            events: [
              { kind: 'think' },
              {
                kind: 'execute',
                title: 'terminal',
                time,
                ...(turn == null
                  ? {}
                  : { input: 'printf ADE_CHECK_OK', output: 'ADE_CHECK_OK', exitCode: 0 }),
              },
              { kind: 'edit', title: 'write_file', time, input: turn == null ? null : 'demo.rs' },
              {
                kind: 'read',
                title: 'read_file',
                time,
                output: turn == null ? null : '<script>example</script>',
              },
              {
                kind: 'execute',
                title: 'terminal',
                time,
                protected: 'file',
                programs: ['grep', 'curl'],
                exitCode: 0,
              },
              { kind: 'execute', title: 'terminal', time, input: multiline, output: 'first\n  second\n```' },
              { kind: 'other', title: 'mcp_demo', time },
            ],
          },
        },
      })
    })
    await page.evaluate(() => {
      window.ipc = { postMessage() {} }
    })
    await click('openChat', '#historyRows')
    await page.locator('.assistant strong').waitFor()
    const remote = page.locator('.turn[data-remote] > summary')
    await remote.waitFor()
    assert.equal(await remote.textContent(), 'Work · 3 commands, 1 edit, 1 read, 1 thought, 1 tool')
    const marker = () => remote.evaluate((el) => getComputedStyle(el, '::before').content)
    assert.match(await marker(), /\+/)
    assert.equal(detailRequests, 0)
    const toggleAll = () => remote.click({ position: { x: 6, y: 12 } })
    await toggleAll()
    assert.match(await marker(), /−/)
    assert.equal(await summary.count(), 2)
    assert.equal(await page.getByText('duplicate', { exact: true }).count(), 0)
    assert.equal(await page.locator('.unreported').count(), 0)
    await page.getByText('Details unavailable. Close and reopen to retry.').waitFor()
    await toggleAll()
    await toggleAll()
    await page.getByText('$ printf ADE_CHECK_OK', { exact: true }).waitFor()
    await page.getByText('ADE_CHECK_OK', { exact: true }).waitFor()
    await page.getByText('→ write_file', { exact: true }).waitFor()
    await page.getByText('<script>example</script>', { exact: true }).waitFor()
    const details = page.locator('.turn[data-remote]')
    await details.getByText(/sensitive file/).waitFor()
    assert.match(await details.textContent(), /grep, curl.*exit 0/)
    const blocks = details.locator('.snippet pre code')
    assert.deepEqual(await blocks.allTextContents(), [multiline, 'first\n  second\n```'])
    await page.evaluate(() => {
      navigator.clipboard.writeText = async (text) => (window.copied = text)
    })
    await details.locator('[data-act=copyCode]').first().click()
    assert.equal(await page.evaluate(() => window.copied), multiline)
    assert.equal(await page.locator('.turn script').count(), 0)
    await snap('remote-activity')
    await toggleAll()
    assert.equal(await page.getByText('ADE_CHECK_OK', { exact: true }).isVisible(), false)
    await toggleAll()
    await page.getByText('ADE_CHECK_OK', { exact: true }).waitFor()
    assert.equal(detailRequests, 2)
    await page.evaluate(() => delete window.ipc)
    await page.unroute(activityUrl)
    await page.fill('#historySearch', '')
    await click('archive', '#historyRows')
    await page.locator('.assistant').first().waitFor({ state: 'detached' })
    await click('archived')
    await click('archive', '#historyRows')
    await page.locator('.history').waitFor({ state: 'detached' })
    await click('archived')
    await click('openChat', '#historyRows')
    await page.locator('.assistant strong').waitFor()
    await click('activity')
    await page.getByText('1 session', { exact: true }).waitFor()
    const sizes = await page
      .locator('#filters input,#filters select')
      .evaluateAll((rows) => rows.map((e) => [e.offsetHeight, e.offsetWidth]))
    assert.equal(new Set(sizes.map((s) => s.join(':'))).size, 1)
    await snap('activity')
    await page.fill('#filters [name=query]', 'absent')
    assert.equal(await page.locator('.sessionRow:visible').count(), 0)
    await page.fill('#filters [name=query]', reference)
    assert.equal(await page.locator('.sessionRow:visible').count(), 1)
    await click('reset')
    await click('openChat', '#activityRows')
    await click('settings')
    await field('lang').selectOption('es')
    await submit()
    await page.getByText('Actividad de agentes', { exact: true }).waitFor()
    await snap('chat')
    await page.setViewportSize({ width: 820, height: 900 })
    await snap('tablet')
    await page.setViewportSize({ width: 390, height: 844 })
    await until(async () =>
      page.locator('.tab.active [data-act=copySession]').evaluate((button) => {
        const rect = button.getBoundingClientRect()
        return rect.left >= 0 && rect.right <= innerWidth
      }),
    )
    await snap('mobile')
    assert.equal(await page.evaluate(() => document.body.scrollWidth), 390)
    await click('rightPanel', '#header')
    await page.locator('#inspector:visible').waitFor()
  })
  await t.test(
    'usage distinguishes context, cache, cost, model limits and unavailable readings',
    async () => {
      await page.setViewportSize({ width: 1360, height: 840 })
      const url = endpoint.origin + '/v1'
      let fail = false
      await page.route(url, (route) => {
        const { op, detail } = route.request().postDataJSON()
        if (op === 'sessionUsage' && detail)
          return route.fulfill({
            json: {
              source: 'proxy',
              session: {
                model: 'fast',
                input_tokens: 100,
                output_tokens: 40,
                reasoning_tokens: 15,
                cache_read_tokens: 500,
                cache_write_tokens: 10,
                actual_cost_usd: 0,
                estimated_cost_usd: 1,
              },
              children: [
                { model: 'helper', input_tokens: 4, output_tokens: 5 },
                { model: 'Unused', input_tokens: 0, output_tokens: 0 },
              ],
              providers: [
                {
                  slug: 'local',
                  name: 'Local',
                  models: ['small'],
                  windows: [{ label: 'Unused', remaining: 42 }],
                },
                {
                  slug: 'cloud',
                  name: 'Cloud',
                  models: ['fast', 'long:<em>'],
                  windows: fail
                    ? []
                    : [
                        { account: 1, label: 'Weekly', remaining: 72.5 },
                        { model: 'long:<em>', label: 'Unrelated', remaining: 0 },
                        { label: 'Expired', remaining: 0, reset: '2001-01-01' },
                      ],
                },
              ],
            },
          })
        if (op !== 'providerUsage') return route.continue()
        if (fail) return route.fulfill({ status: 503, json: { error: 'offline' } })
        return route.fulfill({
          json: {
            live: { context_used: 30, context_max: 120 },
            providers: [
              {
                name: 'Cloud',
                slug: 'cloud',
                models: ['fast', 'long:<em>'],
                windows: [
                  { account: 1, label: 'Other host', remaining: 82.5 },
                  { label: 'Expired', remaining: 0, reset: '2001-01-01' },
                ],
              },
            ],
          },
        })
      })
      try {
        await click('quotas')
        const report = page.locator('.usage-report')
        await page.locator('dialog [role=status]').filter({ hasText: 'Actualizado' }).waitFor()
        const text = await report.textContent()
        for (const expected of [
          '650',
          'Gasto real',
          '0,00',
          'helper',
          '9 tokens',
          '72,5%',
          'Weekly',
          'Coincidencia por ID',
        ])
          assert.ok(text.includes(expected), expected)
        assert.doesNotMatch(text, /Expired|Unused|Unrelated|Other host|long:|small|Sin cuota informada/)
        assert.equal(await report.locator('progress').first().getAttribute('value'), '25')
        await snap('usage')
        for (const width of [768, 390, 320]) {
          await page.setViewportSize({ width, height: 780 })
          assert.ok(await report.evaluate((el) => el.scrollWidth <= el.clientWidth))
          await snap(`usage-${width}`)
        }
        fail = true
        await page.locator('dialog footer button').click()
        await page.getByText('Faltan datos de Hermes.').waitFor()
        assert.doesNotMatch(await report.textContent(), /Weekly/)
        assert.match(await report.textContent(), /Cloudfast.*Cuota disponible—/s)
        assert.match(await report.textContent(), /650/)
      } finally {
        await page.keyboard.press('Escape')
        await page.unroute(url)
      }
    },
  )
  await t.test('worktree, directory isolation and layout conflict', async () => {
    await page.setViewportSize({ width: 1360, height: 840 })
    await click('settings')
    await field('lang').selectOption('en')
    await submit()
    await page.getByRole('button', { name: 'Collapse group · My studio' }).waitFor()
    const rootBranch = git('branch', '--show-current').toString().trim()
    git('branch', 'feature/layout')
    git('branch', 'unopened')
    const external = join(home, 'external checkout')
    git('worktree', 'add', '-q', '-b', 'other/agent', external)
    git('worktree', 'add', '-q', '--detach', join(home, 'detached'))
    await writeFile(join(root, 'only-root.txt'), 'root')
    await writeFile(join(external, 'only-worktree.txt'), 'worktree')
    await click('worktree', '#projects')
    await field('branch').fill('test-branch')
    await field('root').fill(join(home, 'branch'))
    await submit()
    await page.locator('.project.child.active').waitFor()
    const tree = Object.values((await api('state')).projects).find((item) => item.parent === p.id)
    assert.equal(await api('branch', { project: tree.id }), 'test-branch')
    const family = page.locator('.project-family').filter({ has: page.locator(`[data-project="${p.id}"]`) })
    await family.locator('.git-ref').getByText('other/agent').waitFor()
    assert.equal(await family.locator('.root-ref .ref-name').textContent(), rootBranch)
    assert.equal(await family.locator('.root-ref small').textContent(), 'Project')
    assert.equal(await family.getByText('test-branch', { exact: true }).count(), 1)
    assert.equal(await family.getByText('feature/layout').count(), 0)
    await assert.rejects(
      api('openWorktree', { project: p.id, worktree: external, branch: 'stale' }),
      /Worktree changed/,
    )
    const detached = family.locator('.git-ref').filter({ hasText: /detached @ / })
    assert.equal(await detached.locator('small').textContent(), 'Worktree')
    assert.match(await detached.locator('.open-ref').getAttribute('title'), /No branch/)
    assert.equal(await family.locator('.project.child small').textContent(), 'Worktree')
    assert.equal(await family.locator('.git-ref').count(), 2)
    await snap('project-tree')
    const parent = family.locator(`[data-project="${p.id}"]`)
    assert.equal(await family.locator('.root-ref[data-removal]').count(), 0)
    let profiles
    const holdProfiles = (route) => {
      if (route.request().postDataJSON().op !== 'profiles') return route.continue()
      profiles = route
    }
    await page.route('**/v1', holdProfiles)
    const actions = page.getByRole('menu')
    const items = () => actions.getByRole('menuitem').allTextContents()
    const removeItem = actions.getByRole('menuitem', { name: 'Remove worktree' })
    const projectItems = ['Open', 'Copy path', 'New worktree', 'Settings']
    await parent.locator('.grow').click({ button: 'right' })
    assert.deepEqual(await items(), projectItems)
    await page.keyboard.press('Escape')
    await family.locator('.root-ref .open-ref').press('Shift+F10')
    assert.deepEqual(await items(), projectItems)
    await page.keyboard.press('Escape')
    await parent.hover()
    await parent.locator('[data-act=projectMenu]').click()
    await actions.waitFor({ timeout: 900 })
    assert.deepEqual(await items(), projectItems)
    assert.equal(profiles, undefined)
    await actions.getByRole('menuitem', { name: 'Settings' }).click()
    await field('name').waitFor({ timeout: 900 })
    assert.equal(await actions.count(), 0)
    await field('name').fill('Unsaved edit')
    await until(() => profiles)
    await profiles.fulfill({ json: { profiles: ['default', 'fresh'] } })
    await field('profile').locator('option[value=fresh]').waitFor({ state: 'attached' })
    assert.equal(await field('name').inputValue(), 'Unsaved edit')
    await page.unroute('**/v1', holdProfiles)
    await page.keyboard.press('Escape')
    const remove = async (worktree, overrides = {}) => {
      const row = (await api('branches', { project: p.id })).find((r) => r.worktree === worktree)
      return api('removeWorktree', {
        project: p.id,
        branch: row.name,
        head: row.head,
        worktree,
        confirmed: true,
        ...overrides,
      })
    }
    await assert.rejects(remove(root), /main worktree|project directory/)
    await assert.rejects(remove(external), /untracked/)
    await assert.rejects(remove(tree.root, { head: 'stale' }), /Worktree changed/)
    await assert.rejects(remove(tree.root, { confirmed: false }), /Confirm removal/)
    await detached.click({ button: 'right' })
    assert.deepEqual(await items(), ['Open', 'Copy path', 'Remove worktree'])
    await removeItem.click()
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    assert.equal(await realpath(join(home, 'detached')), join(home, 'detached'))
    await click('toggleProject', '#projects')
    assert.equal(await page.locator('#projects .child').count(), 0)
    assert.equal(await page.locator('.hidden-selection').textContent(), tree.name)
    await click('toggleGroup')
    assert.equal(await page.locator('.project').count(), 0)
    assert.equal(await page.locator('.hidden-selection').textContent(), tree.name)
    await until(async () => (await api('state')).layout.collapsedGroups?.includes('My studio'))
    await page.reload()
    await page.locator('.group-heading [aria-expanded=false]').waitFor()
    await click('toggleGroup')
    await page.locator('.project [aria-expanded=false]').waitFor()
    const projectName = family.locator(`[data-project="${p.id}"] .grow`)
    await projectName.click()
    await family.locator('.root-ref.active').waitFor()
    await page.locator('#prompt').waitFor()
    const tabIDs = () =>
      page.locator('#tabs [data-tab]').evaluateAll((tabs) => tabs.map((t) => t.dataset.tab))
    const original = await tabIDs()
    const selected = await page.locator('#tabs .active').getAttribute('data-tab')
    const filesPanel = async (dir, present, absent) => {
      await page.locator(`#panel [data-act=openFile][data-val="${present}"]`).waitFor()
      assert.equal(await page.locator('#panel .bar strong').getAttribute('title'), dir)
      assert.equal(await page.locator(`#panel [data-act=openFile][data-val="${absent}"]`).count(), 0)
    }
    const gitPanel = async (name, present, absent) => {
      await page.locator('#panel .changes').getByText(present, { exact: true }).waitFor()
      assert.equal(await page.locator('#panel .bar strong').textContent(), name)
      assert.equal(await page.locator('#panel .changes').getByText(absent, { exact: true }).count(), 0)
    }
    await click('files', '#inspector')
    await filesPanel(root, 'only-root.txt', 'only-worktree.txt')
    await family.getByText('other/agent', { exact: true }).click()
    await page.locator('#view article h1').getByText('other/agent').waitFor()
    assert.deepEqual(await tabIDs(), [])
    await filesPanel(external, 'only-worktree.txt', 'only-root.txt')
    await click('git', '#inspector')
    await gitPanel('other/agent', 'only-worktree.txt', 'only-root.txt')
    await click('terminal', '#view')
    await page.locator('.pane.selected').waitFor()
    const externalTabs = await tabIDs()
    const externalPane = await page.locator('.pane.selected').getAttribute('data-pane')
    await api('input', { id: externalPane, text: `printf 'PWD=%s\\n' "$(pwd -P)"\r` })
    await until(async () =>
      Buffer.from((await api('poll', { id: externalPane })).bytes)
        .toString()
        .includes(`PWD=${external}`),
    )
    await projectName.click()
    await gitPanel(rootBranch, 'only-root.txt', 'only-worktree.txt')
    assert.deepEqual(await tabIDs(), original)
    await family.getByText('other/agent', { exact: true }).click()
    await gitPanel('other/agent', 'only-worktree.txt', 'only-root.txt')
    await snap('worktree-terminal')
    const target = join(home, 'feature directory')
    await click('worktree', '#projects')
    await field('existing').selectOption('feature/layout')
    await field('root').fill(root)
    await submit()
    await page
      .locator('dialog output')
      .getByText(/new absolute worktree path/)
      .waitFor()
    assert.deepEqual(await tabIDs(), externalTabs)
    await field('root').fill(target)
    await submit()
    await page.locator('#view article h1').getByText('feature/layout').waitFor()
    assert.deepEqual(await tabIDs(), [])
    assert.equal(git('-C', target, 'branch', '--show-current').toString().trim(), 'feature/layout')
    assert.equal(git('branch', '--show-current').toString().trim(), rootBranch)
    await family.getByText('other/agent', { exact: true }).click()
    await page.locator(`[data-pane="${externalPane}"]`).waitFor()
    assert.deepEqual(await tabIDs(), externalTabs)
    await until(async () => {
      const { layout, projects } = await api('state')
      return projects[layout.project].root === external
    })
    await page.reload()
    await page.locator(`[data-pane="${externalPane}"]`).waitFor()
    assert.deepEqual(await tabIDs(), externalTabs)
    await family.locator('.root-ref .ref-name').click()
    await page.locator('#prompt').waitFor()
    assert.deepEqual(await tabIDs(), original)
    assert.equal(await page.locator('#tabs .active').getAttribute('data-tab'), selected)
    assert.equal(await family.getByText('other/agent', { exact: true }).count(), 1)
    await snap('worktree-tabs')
    await assert.rejects(remove(external), /terminals/)
    const clean = family.locator('.project.child').filter({ hasText: 'feature/layout' })
    await clean.click({ button: 'right' })
    const worktreeItems = await items()
    assert.deepEqual(worktreeItems, ['Open', 'Copy path', 'Settings', 'Remove worktree'])
    await page.keyboard.press('End')
    assert.ok(await removeItem.evaluate((b) => b === document.activeElement))
    await page.keyboard.press('Escape')
    await clean.hover()
    await clean.locator('[data-act=projectMenu]').click()
    assert.deepEqual(await items(), worktreeItems)
    await snap('worktree-menu')
    await removeItem.click()
    await page.locator('dialog').getByText('feature/layout', { exact: true }).waitFor()
    await submit()
    await page.locator('dialog').waitFor({ state: 'hidden' })
    await family.getByText('feature/layout', { exact: true }).waitFor({ state: 'detached' })
    await assert.rejects(realpath(target), { code: 'ENOENT' })
    git('show-ref', '--verify', 'refs/heads/feature/layout')
    await page.reload()
    await detached.waitFor()
    assert.equal(await family.getByText('feature/layout', { exact: true }).count(), 0)
    await detached.hover()
    await detached.locator('[data-act=projectMenu]').click()
    assert.deepEqual(await items(), ['Open', 'Copy path', 'Remove worktree'])
    await removeItem.click()
    await submit()
    await detached.waitFor({ state: 'detached' })
    await assert.rejects(realpath(join(home, 'detached')), { code: 'ENOENT' })
    await click('worktree', '#projects')
    await field('existing').selectOption('feature/layout')
    await field('root').fill(target)
    await submit()
    await page.locator('#view article h1').getByText('feature/layout').waitFor()
    assert.equal(await clean.count(), 1)
    // The registered row appears before the Git refresh confirms this new checkout.
    await until(() => clean.getAttribute('data-removal'))
    await clean.click({ button: 'right' })
    await removeItem.click()
    await submit()
    await page.locator('#prompt').waitFor()
    assert.deepEqual(await tabIDs(), original)
    await clean.waitFor({ state: 'detached' })
    await click('history', '#inspector')
    const sub = await api('add', { parent: p.id, name: 'Other', root: home, profile: 'default' })
    assert.equal(sub.worktree, false)
    await api('renameGroup', { group: 'My studio', name: 'Renamed' })
    assert.ok(Object.values((await api('state')).projects).every((item) => item.group === 'Renamed'))
    assert.notEqual(sub.root, tree.root)
    assert.equal(await api('read', { project: tree.id, path: 'demo.rs' }), 'fn main() {}\n')
    await assert.rejects(api('layout', { layout: {}, revision: 0 }), /another device/)
    await api('projectSettings', { project: p.id, name: 'Studio', profile: 'default', group: 'Work' })
    assert.equal((await api('state')).projects[tree.id].group, 'Work')
    await assert.rejects(
      api('chat', { project: p.id, profile: 'default', permission: 'yolo' }),
      /Permission unavailable/,
    )
    await assert.rejects(
      api('chat', { project: p.id, profile: 'default', permission: 'auto' }),
      /Permission unavailable/,
    )
  })
  assert.deepEqual(errors, [])
  assert.equal(await page.locator('.failure').count(), 0)
  await t.test('reordering keeps children with their project across reload', async () => {
    const other = await api('add', {
      root: join(root, 'src'),
      exe: fake,
      name: 'Library',
      group: 'Work',
      profile: 'default',
    })
    assert.deepEqual(await api('branches', { project: other.id }), [])
    const first = page.locator('.project:not(.child)').first()
    const last = page.locator('.project:not(.child)').last()
    await page.locator(`[data-project="${other.id}"]`).waitFor()
    const target = await last.getAttribute('data-project')
    const firstParent = async () =>
      (await api('state')).layout.projectOrder?.find((id) => id === p.id || id === other.id)
    await last.dragTo(first, { targetPosition: { x: 18, y: 3 } })
    assert.equal(await first.getAttribute('data-project'), target)
    await until(async () => (await firstParent()) === target)
    await page.addInitScript(() => {
      window.nativeEvents = []
      window.ipc = { postMessage: (msg) => window.nativeEvents.push(msg) }
    })
    await page.reload()
    await first.waitFor()
    assert.equal(await first.getAttribute('data-project'), target)
    await page
      .locator(`[data-project="${p.id}"] ~ .project.child`)
      .getByText('test-branch', { exact: true })
      .waitFor()
    await first.locator('.grow').press('Alt+ArrowDown')
    await until(async () => (await firstParent()) !== target)
  })
  await t.test('number shortcuts follow sidebar and tab order, including after drag and reload', async () => {
    const previous = await api('state')
    const keys = previous.layout.keys
    for (let n = 1; n <= 9; n++) {
      delete keys[`altTab${n}`]
      keys[`project${n}`] = `⌘${n}`
    }
    keys.model = '⌘⇧U'
    await api('layout', { revision: previous.revision, layout: previous.layout })
    await page.reload()
    await click('settings')
    await section('keys')
    assert.equal(await field('model').inputValue(), '⌘⇧U')
    assert.equal(await field('project1').inputValue(), '⌃1')
    assert.equal(await field('altTab1').inputValue(), '⌘1')
    await page.keyboard.press('Escape')
    const rows = page.locator('[data-project]')
    const order = await rows.evaluateAll((els) => els.map((el) => el.dataset.project))
    for (const n of [2, 3, order.indexOf(p.id) + 1]) {
      await page.keyboard.press(`Control+${n}`)
      await page.locator(`[data-project="${order[n - 1]}"].active`).waitFor()
    }
    const tabs = page.locator('#tabs [data-tab]')
    const ids = await tabs.evaluateAll((els) => els.map((el) => el.dataset.tab))
    assert.ok(ids.length >= 2)
    await tabs.last().dragTo(tabs.first(), { targetPosition: { x: 5, y: 12 } })
    const moved = ids.pop()
    ids.unshift(moved)
    await until(async () => (await tabs.first().getAttribute('data-tab')) === moved)
    for (const [mod, n] of [
      ['Alt', 2],
      ['Meta', 1],
      ['Meta', 2],
      ['Alt', 1],
    ]) {
      await page.keyboard.press(`${mod}+${n}`)
      await page.locator(`[data-tab="${ids[n - 1]}"].active`).waitFor()
    }
    await page.fill('#prompt', 'Draft before reload')
    await click('reloadUI')
    await until(() => page.evaluate(() => window.nativeEvents.includes('saved:reload')))
    const saved = (await api('state')).layout.spaces[p.id]
    assert.deepEqual(
      saved.tabs.map((t) => t.id),
      ids,
    )
    assert.equal(saved.tabs[0].draft, 'Draft before reload')
    await page.reload()
    assert.equal(await page.locator('#prompt').inputValue(), 'Draft before reload')
    assert.equal(await tabs.first().getAttribute('data-tab'), moved)
  })
  await t.test(
    'queue waits for approval, survives a reload, cancels by ID and pauses after errors',
    async () => {
      const id = (await api('state')).layout.spaces[p.id].tabs[0].chat
      const chat = async () => (await api('state')).chats[id]
      await page.fill('#prompt', 'Wait for permission')
      // Simulate an icon refresh between pointerdown and click. The button must keep the click.
      await page.locator('[data-act=send]').evaluate((button) => {
        button.addEventListener(
          'pointerdown',
          (event) => {
            const icon = button.querySelector('svg')
            const replacement = icon.cloneNode(true)
            icon.replaceWith(replacement)
            window.sendTarget = event.target === button && getComputedStyle(replacement).pointerEvents
          },
          { once: true },
        )
      })
      await click('send')
      assert.equal(await page.evaluate(() => window.sendTarget), 'none')
      await page.locator('[data-act=reply]').waitFor()
      await until(() => page.evaluate(() => window.nativeEvents.includes('tray:[1,0,0]')))
      const add = async (text) => {
        await page.fill('#prompt', text)
        await click('enqueue')
        await page.locator('#queue li').filter({ hasText: text }).waitFor()
      }
      await page.fill('#prompt', 'Queue one')
      await page.keyboard.press('Meta+k')
      await page.fill('dialog input', 'queue')
      await page.press('dialog input', 'Enter')
      await page.locator('#queue li').filter({ hasText: 'Queue one' }).waitFor()
      await add('Do not run')
      await add('Queue two')
      await page.locator('#queue li').nth(1).getByRole('button').click()
      await until(async () => (await chat()).outbox.length === 2)
      await page.reload()
      await page.locator('#queue li').nth(1).waitFor()
      await snap('queue')
      await page.setViewportSize({ width: 390, height: 844 })
      await page.locator('#workspace.no-left.no-right').waitFor()
      await snap('queue-mobile')
      await page.setViewportSize({ width: 1360, height: 840 })
      assert.deepEqual(
        (await chat()).outbox.map((item) => item.text),
        ['Queue one', 'Queue two'],
      )
      await click('model')
      await field('model').selectOption('first')
      await submit()
      await until(async () => (await chat()).queued.model === 'first')
      await click('reply')
      await until(async () => !(await chat()).outbox.length && (await chat()).state === 'completed')
      const userTexts = async () =>
        (await chat()).messages.filter((m) => m.role === 'user').map((m) => m.content)
      assert.deepEqual((await userTexts()).slice(-3), ['Wait for permission', 'Queue one', 'Queue two'])
      await until(async () => (await chat()).messages.at(-2).turnTokens === 80)
      assert.equal((await chat()).messages.at(-4).turnTokens, 250)
      assert.equal((await chat()).options[0].currentValue, 'first')
      await until(() => page.evaluate(() => window.nativeEvents.includes('tray:[0,1,0]')))
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('ade-tray', { detail: 'completed' })))
      await until(() =>
        page.evaluate(
          () =>
            window.nativeEvents.at(-1) === 'tray:[0,0,0]' ||
            window.nativeEvents.slice(-2).includes('tray:[0,0,0]'),
        ),
      )
      await api('send', { id, text: 'Approval before error' })
      await until(async () => (await chat()).pending.length)
      await api('enqueue', { id, text: 'Simulate error' })
      await api('enqueue', { id, text: 'Queue two' })
      await api('reply', { id, request: 83, option: 'yes' })
      await page.locator('[data-act=resumeQueue]').waitFor()
      assert.equal((await chat()).outbox.length, 1)
      await click('resumeQueue')
      await until(async () => (await chat()).state === 'completed')
      assert.equal((await userTexts()).at(-1), 'Queue two')
    },
  )
  await t.test(
    'Hermes questions require confirmation and keep replies separate from drafts and approvals',
    async () => {
      const id = (await api('state')).layout.spaces[p.id].tabs[0].chat
      const panel = page.locator('#clarify')
      const confirm = panel.getByRole('button', { name: 'Confirm' })
      const custom = panel.locator('textarea')
      await page.fill('#prompt', 'Keep this draft')
      await api('send', { id, text: 'Ask about export' })
      await panel.getByText('Export format?').waitFor()
      assert.ok(await confirm.isDisabled())
      assert.equal(await page.locator('[data-act=reply]').count(), 0)
      const [question] = (await api('state')).chats[id].pending
      const request = { id, request: question.id, questionId: question.questionId }
      await assert.rejects(api('reply', { ...request, option: 'yes' }), /Invalid answer/)
      await assert.rejects(api('reply', { ...request, answer: 'PDF', questionId: 'expired' }), /expired/)
      await panel.getByLabel('PDF').check()
      assert.ok(await confirm.isEnabled())
      await snap('clarify')
      await confirm.click()
      await panel.getByText('Include which files?').waitFor()
      await assert.rejects(api('reply', { ...request, answer: 'PDF' }), /expired/)
      await panel.getByLabel('PDF').check()
      await panel.getByLabel('JSON').check()
      await confirm.click()
      await panel.getByText('Alternative format?').waitFor()
      await panel.getByText('Other…').click()
      assert.ok(await custom.evaluate((el) => el === document.activeElement))
      await custom.fill('  ')
      assert.ok(await confirm.isDisabled())
      await custom.fill('HTML with links')
      await panel.getByText('Back to options').click()
      await panel.getByText('Other…').click()
      assert.equal(await custom.inputValue(), 'HTML with links')
      await confirm.click()
      await panel.getByText('Any notes?').waitFor()
      await custom.fill('For the team')
      await confirm.click()
      await panel.getByText('Anything else?').waitFor()
      await panel.getByText('Skip').click()
      await page.getByText('Export confirmed', { exact: true }).waitFor()
      assert.equal(await page.locator('#prompt').inputValue(), 'Keep this draft')
      await page.fill('#prompt', '')
    },
  )
  await t.test('SSH command transport with a local stand-in and exact session ownership', async () => {
    const remote = await api('add', {
      host: 'test@fixture',
      exe: fake,
      root,
      profile: 'default',
      group: 'Remote',
      name: 'Studio',
    })
    assert.notEqual(remote.id, p.id)
    const remoteId = await api('chat', { project: remote.id, profile: 'default', permission: 'profile' })
    const remoteChat = async () => (await api('state')).chats[remoteId]
    await until(async () => (await remoteChat()).connected)
    const sshHome = join(home, 'ssh-home')
    await mkdir(sshHome, { recursive: true })
    const dbPath = join(sshHome, 'state.db')
    execFileSync('python3', [
      '-c',
      `import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("CREATE TABLE sessions(id,parent_session_id,session_key,end_reason,cwd,input_tokens,output_tokens,cache_read_tokens)")
    db.execute("INSERT INTO sessions VALUES('demo',NULL,'test',NULL,?,100,40,80)", (sys.argv[2],))`,
      dbPath,
      remote.root,
    ])
    await api('send', { id: remoteId, text: 'Review changes' })
    await until(async () => (await remoteChat()).pending.length === 1)
    await api('reply', { id: remoteId, request: 83, option: 'yes' })
    await until(async () => (await remoteChat()).state === 'completed')
    const activity = (await remoteChat()).messages
    assert.equal(activity.filter((m) => m.role === 'thought').length, 1)
    assert.equal(activity.filter((m) => m.role === 'tool').length, 5)
    const cmd = activity.find((m) => m.kind === 'execute')
    assert.equal(cmd.startContent[0].content.text, '$ pwd')
    assert.equal(cmd.content[0].content.text, root)
    assert.ok(!JSON.stringify(activity).includes('private test content'))
    await until(async () => (await remoteChat()).messages[0].turnTokens === 220)
    execFileSync('python3', [
      '-c',
      `import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("UPDATE sessions SET input_tokens=175,output_tokens=65")`,
      dbPath,
    ])
    await api('send', { id: remoteId, text: 'Queue one' })
    await until(async () => (await remoteChat()).messages.at(-2).turnTokens === 100)
    const saved = (await remoteChat()).messages
    const turn = saved.length - 2
    execFileSync('python3', [
      '-c',
      `
import sqlite3,sys
db=sqlite3.connect(sys.argv[1])
db.executescript("""
CREATE TABLE messages(id,session_id,role,timestamp,content,tool_name,tool_call_id,tool_calls,reasoning,reasoning_content);
""")
db.executemany("INSERT INTO messages VALUES(?,'demo',?,?,?,?,NULL,NULL,NULL,NULL)",[
 (1,'user',float(sys.argv[2]),'Queue one',None),
 (2,'tool',float(sys.argv[2]),'SSH result','read_file'),
 (3,'assistant',float(sys.argv[3]),'Only an answer',None)])
db.commit()`,
      dbPath,
      String(saved[turn].time / 1000),
      String(saved[turn + 1].time / 1000),
    ])
    const recovered = await api('proxyActivity', { id: remoteId, turn })
    assert.equal(recovered[turn].events[0].output, 'SSH result')
    assert.equal(recovered[turn].source, 'history')
    assert.equal(await api('read', { project: remote.id, path: 'demo.rs' }), 'fn demo() {}\n')
    assert.equal(await api('history', { project: remote.id, profile: 'default' }), 1)
    const external = Object.values((await api('state')).chats).filter((c) => c.external)
    assert.equal(external.length, 1)
    assert.equal(external[0].project, remote.id)
    assert.equal(external[0].sid, 'matching')
    await api('retry', { id: external[0].id })
    const chat = await until(async () => {
      const c = (await api('state')).chats[external[0].id]
      return c.state !== 'working' && c
    })
    assert.equal(chat.messages[0].content, 'Earlier turn')
    await until(async () => (await api('state')).chats[chat.id].pending.length === 1)
    await api('reply', { id: chat.id, request: 99, option: 'deny' })
    await assert.rejects(api('reply', { id: chat.id, request: 99, option: 'deny' }), /expired/)
  })
  await t.test('mobile browser pairing and revocation through an isolated proxy', async (t) => {
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 } })
    t.after(() => phone.close())
    phone.setDefaultTimeout(7000)
    const origin = tailnetURL
    await phone.route(origin + '/**', async (route) => {
      const req = route.request()
      const target = endpoint.origin + new URL(req.url()).pathname
      const response = await fetch(target, {
        method: req.method(),
        body: req.postData(),
        headers: {
          origin,
          ...user,
          authorization: req.headers().authorization || '',
          'content-type': req.headers()['content-type'] || 'text/plain',
        },
      })
      await route.fulfill({
        status: response.status,
        contentType: response.headers.get('content-type'),
        body: Buffer.from(await response.arrayBuffer()),
      })
    })
    const link = origin + '/#' + (await api('invite'))
    await phone.goto(link)
    await phone.locator('dialog [name=code]').waitFor()
    assert.equal(phone.url(), origin + '/')
    assert.equal(await phone.inputValue('dialog [name=code]'), new URL(link).hash.slice(1))
    await phone.reload()
    await phone.fill('dialog [name=code]', link)
    await phone.fill('dialog [name=name]', 'Second phone')
    await phone.click('dialog [type=submit]')
    await phone.locator('#prompt').waitFor()
    await phone.reload()
    await phone.locator('#prompt').waitFor()
    await phone.setViewportSize({ width: 1024, height: 768 })
    await phone.locator('.rail.bottom [data-act=settings]').click()
    await phone.locator('[data-section=devices]').click()
    assert.equal(await phone.inputValue('#pref-devices input'), origin)
    assert.equal(await phone.locator('#pairDevice, #access').count(), 0)
    await phone.keyboard.press('Escape')
    const device = (await api('state')).devices.find((d) => d.name === 'Second phone')
    await api('revoke', { id: device.id })
    await phone.locator('dialog [name=code]').waitFor()
    assert.equal(await phone.evaluate(() => localStorage.getItem('ade-device')), null)
    const outstanding = await api('invite')
    await api('mobileAccess', { url: null, confirmed: true })
    await assert.rejects(mobile('pair', { name: 'Expired', code: outstanding }), /Unauthorized/)
  })
  await t.test('Spanish group actions, aligned controls and mobile project creation', async () => {
    await page.setViewportSize({ width: 1360, height: 840 })
    await click('settings')
    await field('lang').selectOption('es')
    await submit()
    const work = page
      .locator('.project-group')
      .filter({ has: page.locator('[data-act=toggleGroup][data-val=Work]') })
    await work.locator('.root-ref small').getByText('Proyecto', { exact: true }).first().waitFor()
    const remote = page
      .locator('.project-group')
      .filter({ has: page.locator('[data-act=toggleGroup][data-val=Remote]') })
    const x = async (selector) => {
      const box = await work.locator(selector).first().boundingBox()
      return box.x + box.width / 2
    }
    assert.ok((await x('[data-act=renameGroup]')) < (await x('[data-act=addToGroup]')))
    assert.equal(await x('[data-act=addToGroup]'), await x('[data-act=worktree]'))
    await snap('projects-es')
    await page.setViewportSize({ width: 390, height: 844 })
    await click('left', '#header')
    await remote.getByRole('button', { name: 'Contraer grupo · Remote' }).click()
    const add = remote.getByRole('button', { name: 'Agregar proyecto a Remote' })
    assert.ok((await add.boundingBox()).width >= 44)
    await snap('projects-mobile-es')
    await add.click()
    assert.equal(await field('group').inputValue(), 'Remote')
    await field('name').fill('Herramientas')
    const tools = join(home, 'tools')
    await mkdir(tools)
    await field('root').fill(tools)
    await submit()
    await remote.locator('.project.active').getByText('Herramientas').waitFor({ state: 'attached' })
    const data = await api('state')
    assert.equal(Object.values(data.projects).find((v) => v.name === 'Herramientas').group, 'Remote')
    assert.deepEqual(errors, [])
  })
  await page.close()
  let realChat
  if (process.env.ADE_REAL_HERMES)
    await t.test('real Hermes ACP: no model request', async () => {
      const real = await api('add', { name: 'Integration', group: 'Local', root, profile: 'default' })
      const diagnostic = await api('validate', { exe: 'hermes', host: '', profile: 'default' })
      assert.ok(diagnostic.version && diagnostic.profiles.includes('default'))
      const id = await api('chat', { project: real.id, profile: 'default', permission: 'profile' })
      realChat = id
      const c = await until(async () => {
        const c = (await api('state')).chats[id]
        return c.state !== 'working' && c
      })
      assert.equal(c.error ?? null, null)
      assert.ok(c.connected && c.sid)
      const result = await api('runCommand', { id, command: 'pwd' })
      assert.equal(result.code, 0)
      assert.equal(result.stdout.trim(), real.root)
      assert.equal((await api('state')).chats[id].messages.length, c.messages.length)
      assert.equal(typeof c.yolo, 'boolean')
      assert.ok(c.options.some((o) => o.id === 'model'))
      await api('history', { project: real.id, profile: 'default' })
    })
  const pane = await api('shell', { project: p.id })
  await api('input', { id: pane, text: 'echo SNAPSHOT$((3+4))\r' })
  await until(async () =>
    (await readFile(join(home, 'panes', pane), 'utf8').catch(() => '')).includes('SNAPSHOT7'),
  )
  const interrupted = Object.values((await api('state')).chats).find((c) => c.project === p.id && c.connected)
  await api('send', { id: interrupted.id, text: 'Wait across restart' })
  await until(async () => (await api('state')).chats[interrupted.id].pending.length)
  await api('enqueue', { id: interrupted.id, text: 'Review before resuming' })
  const before = await api('state')
  const shutdown = once(child, 'exit')
  assert.equal((await api('shutdown', { confirmed: true })).busy, false)
  await shutdown
  await start()
  const after = await api('state')
  assert.deepEqual(after.layout, before.layout)
  assert.equal(after.chats[interrupted.id].queuePaused, true)
  assert.deepEqual(after.chats[interrupted.id].outbox, before.chats[interrupted.id].outbox)
  const output = await api('poll', { id: pane })
  assert.ok(output.snapshot)
  assert.match(Buffer.from(output.bytes).toString(), /SNAPSHOT7/)
  await assert.rejects(api('input', { id: pane, text: 'pwd\r' }), /disconnected/)
  await api('restartShell', { id: pane, project: p.id })
  const history = await api('poll', { id: pane })
  assert.equal(history.replay, true)
  assert.deepEqual(history.bytes.slice(0, output.bytes.length), output.bytes)
  await api('input', { id: pane, text: 'echo FRESH$((4+5))\r' })
  const resumed = await until(async () => {
    const log = await api('poll', { id: pane, offset: history.next })
    return Buffer.from(log.bytes).toString().includes('FRESH9') && log
  })
  assert.doesNotMatch(Buffer.from(resumed.bytes).toString(), /SNAPSHOT7/)
  await api('stop', { id: pane })
  assert.ok(Object.values(after.chats).every((c) => !c.connected))
  await t.test('restore only the selected chat without replaying prompts or resuming its queue', async () => {
    await writeFile(join(home, 'restore'), '')
    const state = await api('state')
    const space = state.layout.spaces[p.id]
    const tab = { id: 'restore', type: 'chat', project: p.id, chat: interrupted.id, draft: 'Unsent text' }
    state.layout.project = p.id
    space.tabs = [tab]
    space.active = tab.id
    await api('layout', { revision: state.revision, layout: state.layout })
    const resumed = await browser.newPage({ locale: 'en-US' })
    resumed.setDefaultTimeout(5000)
    await resumed.addInitScript((key) => (window.adeKey = key), endpoint.key)
    await resumed.goto(endpoint.origin)
    await resumed.locator('[data-act=send]').waitFor()
    await resumed.reload()
    await resumed.locator('[data-act=send]').waitFor()
    const restored = (await api('state')).chats
    assert.equal(Object.values(restored).filter((c) => c.connected).length, 1)
    assert.equal(restored[interrupted.id].sid, interrupted.sid)
    assert.equal(restored[interrupted.id].queuePaused, true)
    assert.deepEqual(restored[interrupted.id].outbox, before.chats[interrupted.id].outbox)
    assert.deepEqual(restored[interrupted.id].messages, before.chats[interrupted.id].messages)
    assert.equal(await resumed.inputValue('#prompt'), 'Unsent text')
    assert.equal(await readFile(join(home, 'loads'), 'utf8'), 'load\n')
    await api('dequeue', { id: interrupted.id, item: after.chats[interrupted.id].outbox[0].id })
    let attempts = 0
    await resumed.route(endpoint.origin + '/v1', (route) => {
      if (route.request().postDataJSON().op === 'retry' && ++attempts === 1)
        return route.fulfill({ status: 503, json: { error: 'Temporarily offline' } })
      return route.continue()
    })
    await api('send', { id: interrupted.id, text: 'Drop connection' })
    await until(async () => (await readFile(join(home, 'loads'), 'utf8')) === 'load\nload\n')
    await resumed.locator('[data-act=send]').waitFor()
    assert.equal(attempts, 2)
    const recovered = (await api('state')).chats[interrupted.id]
    assert.equal(recovered.connected, true)
    assert.equal(recovered.messages.at(-1).content, 'Drop connection')
    assert.deepEqual(recovered.messages.slice(0, -1), restored[interrupted.id].messages)
    assert.equal(await resumed.inputValue('#prompt'), 'Unsent text')
    await resumed.close()
  })
  await t.test(
    'tab menu targets the clicked tab, confirms shell shutdown and preserves drafts',
    async (t) => {
      const state = await api('state')
      const space = state.layout.spaces[p.id]
      const shell = await api('shell', { project: p.id })
      const [chat] = space.tabs
      space.tabs.push(
        { id: 'terminal', type: 'terminal', tree: { id: shell }, project: p.id },
        { id: 'file', type: 'file', path: 'demo.rs', original: 'before', draft: 'edited', project: p.id },
      )
      state.layout.lang = 'en'
      await api('layout', { revision: state.revision, layout: state.layout })
      const client = await browser.newPage({ viewport: { width: 390, height: 790 } })
      t.after(() => client.close())
      client.setDefaultTimeout(5000)
      await client.addInitScript((key) => (window.adeKey = key), endpoint.key)
      await client.goto(endpoint.origin)
      const tab = (id) => client.locator(`[data-tab="${id}"] [data-act=tab]`)
      const choose = async (id, name) => {
        await tab(id).click({ button: 'right' })
        await client.getByRole('menuitem', { name, exact: true }).click()
      }
      const submit = () => client.locator('dialog [type=submit]').click()
      await tab('terminal').press('Shift+F10')
      assert.equal(await client.getByRole('menuitem', { name: 'Copy session ID' }).count(), 0)
      await client.keyboard.press('ArrowDown')
      await client.keyboard.press('Enter')
      await client.fill('dialog [name=title]', 'Build <logs>')
      await submit()
      await until(async () => (await api('state')).layout.spaces[p.id].tabs[1].label === 'Build <logs>')
      await client.reload()
      await client.getByRole('button', { name: 'Build <logs>' }).waitFor()
      assert.equal(await client.inputValue('#prompt'), 'Unsent text')
      await choose(chat.id, 'Rename tab')
      await client.fill('dialog [name=title]', 'Release notes')
      await submit()
      await client.getByRole('button', { name: 'Release notes' }).first().waitFor()
      assert.equal((await api('state')).chats[chat.chat].title, 'Release notes')
      await choose('terminal', 'Close tabs to the right')
      await client.getByText(/Unsaved edits/).waitFor()
      await submit()
      await tab('file').waitFor({ state: 'detached' })
      await choose(chat.id, 'Reopen last closed tab')
      assert.equal(await client.inputValue('.source textarea'), 'edited')
      await choose(chat.id, 'Close other tabs')
      await client.getByText(/All shells/).waitFor()
      await client.keyboard.press('Escape')
      assert.equal(await client.locator('.tab').count(), 3)
      assert.ok(!(await api('poll', { id: shell })).exited)
      await choose(chat.id, 'Close other tabs')
      await submit()
      await tab('terminal').waitFor({ state: 'detached' })
      assert.equal(await client.inputValue('#prompt'), 'Unsent text')
      await assert.rejects(api('input', { id: shell, text: '' }), /disconnected/)
      await choose(chat.id, 'Close all tabs')
      await tab(chat.id).waitFor({ state: 'detached' })
      await client.keyboard.press('Meta+Shift+t')
      assert.equal(await client.inputValue('#prompt'), 'Unsent text')
      assert.equal((await api('state')).chats[chat.chat].connected, true)
    },
  )
  await t.test('history orders by activity and includes the entire local end date', async (t) => {
    const client = await browser.newPage({
      viewport: { width: 390, height: 790 },
      timezoneId: 'America/Los_Angeles',
    })
    t.after(() => client.close())
    client.setDefaultTimeout(5000)
    const state = await api('state')
    const base = state.chats[interrupted.id]
    state.layout.lang = 'es'
    state.layout.project = p.id
    state.chats = Object.fromEntries(
      ['2026-05-03T07:00:00Z', '2026-05-03T06:59:59.999Z', '2026-05-02T07:00:00Z'].map((updated, i) => {
        const id = `chat-${i}`
        return [
          id,
          { ...base, id, project: p.id, updated, archived: false, state: i === 1 ? 'attention' : 'idle' },
        ]
      }),
    )
    state.layout.spaces[p.id].tabs = []
    await client.route(endpoint.origin + '/v1', (route) => {
      const { op } = route.request().postDataJSON()
      return route.fulfill({ json: op === 'state' ? state : op === 'layout' ? ++state.revision : [] })
    })
    await client.addInitScript((key) => (window.adeKey = key), endpoint.key)
    await client.goto(endpoint.origin)
    await client.locator('#view article').waitFor()
    await client.keyboard.press('Meta+Shift+h')
    const rows = () =>
      client
        .locator('#historyRows [data-act=openChat]')
        .evaluateAll((nodes) => nodes.map((n) => n.dataset.val))
    const filters = client.locator('#historyFilters')
    await filters.waitFor()
    assert.deepEqual(await rows(), ['chat-0', 'chat-1', 'chat-2'])
    await filters.locator('[name=order]').selectOption('asc')
    await filters.locator('[name=from]').fill('2026-05-02')
    await filters.locator('[name=to]').fill('2026-05-02')
    assert.deepEqual(await rows(), ['chat-2', 'chat-1'])
    if (process.env.ADE_SCREENSHOTS)
      await client.screenshot({ path: join(process.env.ADE_SCREENSHOTS, 'history-mobile.png') })
    await filters.locator('[type=reset]').click()
    assert.deepEqual(await rows(), ['chat-2', 'chat-1', 'chat-0'])
  })
  await t.test('dictation revises only the selection, keeps code and never sends a draft', async (t) => {
    const client = await browser.newPage({ viewport: { width: 390, height: 790 } })
    t.after(() => client.close())
    client.setDefaultTimeout(5000)
    const state = await api('state')
    const space = state.layout.spaces[p.id]
    const draft = 'Intro\n```js\nlet n = 1\n```\nHello world!'
    const first = { id: 'first', project: p.id, type: 'chat', chat: interrupted.id, draft }
    const second = { ...first, id: 'second', draft: 'Another draft', chat: 'another' }
    state.chats.another = { ...state.chats[first.chat], id: second.chat, yolo: true }
    state.layout.lang = 'es'
    space.tabs = [first, second]
    space.active = first.id
    const sent = []
    await client.route(endpoint.origin + '/v1', (route) => {
      const q = route.request().postDataJSON()
      if (['send', 'enqueue', 'runCommand'].includes(q.op)) sent.push(q.op)
      if (q.op === 'layout') {
        state.layout = q.layout
        return route.fulfill({ json: ++state.revision })
      }
      return route.fulfill({ json: q.op === 'state' ? state : [] })
    })
    await client.addInitScript((key) => {
      window.adeKey = key
      window.SpeechRecognition = class {
        start() {
          window.voice = this
          this.onstart()
        }
        result(...phrases) {
          this.onresult({ results: phrases.map((transcript) => [{ transcript }]) })
        }
        stop() {
          this.onend()
        }
        abort() {
          this.aborted = true
          this.onend()
        }
      }
    }, endpoint.key)
    await client.goto(endpoint.origin)
    const mic = client.locator('#dictate')
    const text = client.locator('#prompt')
    await text.focus()
    await text.evaluate((el) => el.setSelectionRange(6, 11))
    await mic.click()
    assert.equal(await client.evaluate(() => window.voice.lang), 'es-ES')
    assert.equal(await client.textContent('#voiceStatus'), 'Escuchando…')
    await client.evaluate(() => window.voice.result('her'))
    assert.equal(await text.inputValue(), 'Hello her!')
    await client.evaluate(() => window.voice.result('Hermes', 'ADE'))
    assert.equal(await text.inputValue(), 'Hello Hermes ADE!')
    await client.click('#controls [data-act=enqueue]')
    await client.getByText('Detén el dictado antes de enviar.').waitFor()
    await mic.click()
    await until(() => state.layout.spaces[p.id].tabs[0].draft === draft.replace('world', 'Hermes ADE'))
    await client.reload()
    assert.equal(await text.inputValue(), 'Hello Hermes ADE!')
    assert.equal(await client.inputValue('.prompt-code textarea'), 'let n = 1')
    await mic.click()
    await client.evaluate(() => window.voice.onerror({ error: 'not-allowed' }))
    await client.getByText(/Permite el acceso al micrófono/).waitFor()
    assert.equal(await mic.getAttribute('aria-pressed'), 'false')
    await mic.click()
    await client.click('[data-tab=second] [data-act=tab]')
    assert.ok(await client.evaluate(() => window.voice.aborted))
    await client.evaluate(() => window.voice.result('late'))
    assert.equal(await text.inputValue(), 'Another draft')
    await client.setViewportSize({ width: 320, height: 790 })
    const warning = client.locator('#controls .warning span')
    assert.equal(await warning.textContent(), 'YOLO')
    assert.ok(await warning.evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth))
    await client.evaluate(() => (window.SpeechRecognition = window.webkitSpeechRecognition = undefined))
    await mic.click()
    await client.getByText(/Usa el dictado del teclado/).waitFor()
    await client.addInitScript(() => {
      window.adeDictation = true
      window.ipc = {
        postMessage(msg) {
          if (msg.startsWith('dictate:')) window.request = JSON.parse(msg.slice(8))
        },
      }
      window.reply = (event, id = window.request.id) =>
        window.dispatchEvent(new CustomEvent('ade-speech', { detail: { id, event } }))
    })
    await until(() => state.layout.spaces[p.id].active === second.id)
    await client.reload()
    await text.focus()
    await text.evaluate((el) => el.setSelectionRange(el.value.length, el.value.length))
    await mic.click()
    assert.ok(await client.evaluate(() => window.request.start))
    await client.evaluate(() => window.reply({ text: 'unrelated' }, 'wrong'))
    assert.equal(await text.inputValue(), 'Another draft')
    await client.evaluate(() => window.reply({ text: 'hola' }))
    await mic.click()
    assert.equal(await client.evaluate(() => window.request.start), false)
    await client.evaluate(() => {
      window.reply({ text: 'hola mundo' })
      window.reply({ end: true })
    })
    assert.equal(await text.inputValue(), 'Another draft hola mundo')
    await mic.click()
    await client.keyboard.press('Escape')
    assert.equal(await client.evaluate(() => window.request.start), false)
    await client.evaluate(() => window.reply({ text: 'late' }))
    assert.equal(await text.inputValue(), 'Another draft hola mundo')
    await mic.click()
    await client.evaluate(() => window.reply({ error: 'dictation-disabled' }))
    await client.getByText(/Teclado.*Dictado/).waitFor()
    assert.deepEqual(sent, [])
  })
  await browser.close()
  assert.deepEqual((await api('state')).chats[interrupted.id].outbox, [])
  if (realChat)
    await t.test('reconnect the same Hermes session after service restart', async () => {
      await api('retry', { id: realChat })
      const c = await until(async () => {
        const c = (await api('state')).chats[realChat]
        return c.state !== 'working' && c
      })
      assert.equal(c.error ?? null, null)
      assert.equal(c.sid, before.chats[realChat].sid)
      assert.ok(c.connected)
    })
})
