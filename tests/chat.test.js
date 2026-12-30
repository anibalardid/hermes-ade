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
