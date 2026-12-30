import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium, webkit } from 'playwright'

async function workspace(t) {
  const browser = process.env.ADE_WEBKIT
    ? await webkit.launch()
    : await chromium.launch({ executablePath: chromium.executablePath() })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.setDefaultTimeout(3000)
  const tabs = ['a', 'b'].map((id) => ({ id, type: 'chat', project: 'p', chat: id }))
  tabs[0].draft = 'Pending line\n'.repeat(9)
  const data = {
    seq: 1,
    revision: 1,
    projects: { p: { id: 'p', root: '/studio', name: 'Studio', group: 'Work', profile: 'default' } },
    layout: { lang: 'en', project: 'p', spaces: { p: { tabs, active: 'a', closed: [] } } },
    chats: {},
    devices: [],
  }
  for (const { id } of tabs)
    data.chats[id] = {
      id,
      project: 'p',
      profile: 'default',
      title: id,
      state: 'completed',
      updated: 1,
      pending: [],
      queued: {},
      messages: Array(12)
        .fill([
          { role: 'user', content: 'Report', time: 1 },
          { role: 'assistant', content: 'A line of output.\n\n'.repeat(3) + 'Final line.', time: 2 },
        ])
        .flat(),
    }
  await page.addInitScript(() => (window.adeKey = 'test'))
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname
    if (path !== '/v1') {
      const file = {
        '/': 'ui/index.html',
        '/app.js': 'dist/app.js',
        '/app.css': 'dist/app.css',
        '/hermes.svg': 'ui/hermes.svg',
      }[path]
      return file ? route.fulfill({ path: file }) : route.fulfill({ status: 404 })
    }
    const q = route.request().postDataJSON()
    return route.fulfill({
      json: q.op === 'state' ? (q.seq === data.seq ? null : data) : q.op === 'layout' ? ++data.revision : [],
    })
  })
  return { data, page, open: () => page.goto('http://127.0.0.1:48200/') }
}

test('sent messages keep line breaks without changing Markdown in replies', async (t) => {
  const { data, page, open } = await workspace(t)
  data.chats.a.messages = [
    { role: 'user', content: 'First line\n**Second line**\nThird line', time: 1 },
    { role: 'assistant', content: 'One\nparagraph', time: 2 },
  ]
  await open()
  assert.equal(await page.locator('.user p').innerText(), 'First line\nSecond line\nThird line')
  assert.equal(await page.locator('.user strong').innerText(), 'Second line')
  assert.equal(await page.locator('.assistant p').innerText(), 'One paragraph')
})

test('response metrics stay with their turn and never use the session total', async (t) => {
  const { data, page, open } = await workspace(t)
  data.layout.lang = 'es'
  data.layout.spaces.p.tabs[0].draft = ''
  const chat = data.chats.a
  chat.title = 'Revisar el historial'
  chat.tokens = { totalTokens: 99123 }
  chat.messages = [
    {
      role: 'user',
      content: 'Revisa el historial.\nResume los cambios.',
      time: 1000,
      durationMs: 62900,
      turnTokens: 12345,
    },
    { role: 'assistant', content: 'El historial conserva los cambios de cada proyecto.', time: 2500 },
    { role: 'user', content: '¿Incluye los borradores?', time: 65000, durationMs: 550 },
    { role: 'assistant', content: 'Los borradores se guardan por separado.', time: 65100 },
  ]
  await open()
  const metrics = page.locator('.turn-metrics')
  assert.equal(await metrics.first().innerText(), 'Tiempo de respuesta: 1 min 2 s · 12.345 tokens')
  assert.equal(await metrics.last().innerText(), 'Tiempo de respuesta: <1 s')
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 840 })
    assert.ok(await metrics.first().evaluate((el) => el.scrollWidth <= el.clientWidth))
    if (process.env.ADE_SCREENSHOTS)
      await page.screenshot({ path: `${process.env.ADE_SCREENSHOTS}/metrics-${width}.png` })
  }
})

test('returning to a chat shows the last line after the composer fits its draft', async (t) => {
  const { data, page, open } = await workspace(t)
  await open()
  for (const id of ['b', 'a']) {
    await page.locator(`[data-tab="${id}"] .grow`).click()
    await page.locator(`[data-tab="${id}"].active`).waitFor()
    const gap = await page.locator('.transcript').evaluate(async (list) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return list.scrollHeight - list.clientHeight - list.scrollTop
    })
    assert.ok(Math.abs(gap) <= 1, `tab ${id} is ${gap}px above the bottom`)
  }
  const list = page.locator('.transcript')
  await list.evaluate((el) => (el.scrollTop = 200))
  data.chats.a.messages.push({ role: 'assistant', content: 'More output', time: 3 })
  data.seq++
  await list.getByText('More output', { exact: false }).waitFor()
  assert.equal(await list.evaluate((el) => el.scrollTop), 200)
})

test('Spanish custom answers survive tab switches, and disappear when resolved elsewhere', async (t) => {
  const { data, page, open } = await workspace(t)
  data.layout.lang = 'es'
  const chat = data.chats.a
  chat.title = 'Exportar historial'
  chat.state = 'attention'
  chat.connected = true
  chat.messages = [
    { role: 'user', content: 'Prepara el historial del proyecto para compartirlo con el equipo.', time: 1 },
    {
      role: 'assistant',
      content: 'Encontré 12 conversaciones. Puedo agruparlas por fecha e incluir los enlaces a los archivos.',
      time: 2,
    },
  ]
  chat.pending = [
    {
      id: 20,
      questionId: 'q',
      method: 'elicitation/create',
      params: {
        message: '¿En qué formato quieres exportar el historial?',
        requestedSchema: {
          properties: { answer: { type: 'string', enum: ['Markdown (Recommended)', 'PDF', 'JSON'] } },
        },
      },
    },
  ]
  await open()
  const panel = page.locator('#clarify')
  await panel.getByText('Recomendado').click()
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 840 })
    assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth))
    if (process.env.ADE_SCREENSHOTS)
      await page.screenshot({ path: `${process.env.ADE_SCREENSHOTS}/question-${width}.png` })
  }
  await panel.getByText('Otra…').click()
  const text = panel.locator('textarea')
  await text.fill('HTML con enlaces')
  await text.press('Enter')
  assert.equal(await text.inputValue(), 'HTML con enlaces\n')
  if (process.env.ADE_SCREENSHOTS)
    await page.screenshot({ path: `${process.env.ADE_SCREENSHOTS}/custom.png` })
  await page.setViewportSize({ width: 1280, height: 800 })
  for (const id of ['b', 'a']) await page.locator(`[data-tab="${id}"] .grow`).click()
  assert.equal(await text.inputValue(), 'HTML con enlaces\n')
  await panel.getByText('Volver a las opciones').click()
  assert.ok(await panel.getByLabel(/Markdown/).isChecked())
  chat.pending = []
  chat.state = 'completed'
  data.seq++
  await page.locator('#prompt').waitFor()
  assert.equal(await page.locator('#prompt').inputValue(), 'Pending line\n'.repeat(9))
})
