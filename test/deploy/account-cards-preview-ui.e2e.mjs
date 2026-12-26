/** Playwright smoke test for a temporary gateway and mocked RFB. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import { startGateway } from '../harness.mjs'

const { chromium } = await import(process.env.VM2API_PLAYWRIGHT_MODULE || 'playwright')
const dist = path.resolve(process.argv[2] || 'web/dist')
const vmId = 'vm-sim-01'
const seed = 'JBSWY3DPEHPK3PXP'
const account = 'sample@example.test'

async function within(promise, timeoutMs, message) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
const mailbox = 'test-box@example.test'

function simulatedRfb(socket) {
  let phase = 0
  const name = Buffer.from('Test desktop')
  const init = Buffer.alloc(24)
  init.writeUInt16BE(80, 0)
  init.writeUInt16BE(60, 2)
  init.set([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0], 4)
  init.writeUInt32BE(name.length, 20)
  const replies = [Buffer.from([1, 1]), Buffer.alloc(4), Buffer.concat([init, name])]
  socket.on('message', () => {
    if (phase < replies.length) socket.send(replies[phase++])
  })
  socket.send(Buffer.from('RFB 003.008\n'))
}

const gw = await startGateway({ env: { KIN_BACKUP_DISABLED: '1' } })
const ui = http.createServer((req, res) => {
  const upstream = http.request(gw.baseUrl + req.url, { method: req.method, headers: req.headers }, (response) => {
    res.writeHead(response.statusCode, response.headers)
    response.pipe(res)
  })
  upstream.on('error', () => res.destroy())
  res.once('close', () => upstream.destroy())
  req.pipe(upstream)
})
const display = new WebSocketServer({ noServer: true })
ui.on('upgrade', (req, socket, head) => {
  const path = new URL(req.url, 'http://localhost').pathname
  if (path !== '/api/panel/vms/' + vmId + '/browser/display') return socket.destroy()
  display.handleUpgrade(req, socket, head, (peer) => display.emit('connection', peer))
})

const inbox = http.createServer((req, res) => {
  assert.equal(req.headers.referer, undefined)
  res.end('Simulated inbox content')
})
let browser
try {
  fs.cpSync(dist, path.join(gw.project, 'web/dist'), { recursive: true })
  await new Promise((resolve) => inbox.listen(0, '127.0.0.1', resolve))
  await new Promise((resolve) => ui.listen(0, '127.0.0.1', resolve))
  const uiUrl = 'http://127.0.0.1:' + ui.address().port
  const inboxUrl = 'http://127.0.0.1:' + inbox.address().port + '/read-mail?fixture=a--b'
  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))

  await page.goto(uiUrl + '/cc#/login')
  await page.getByLabel('密码', { exact: true }).fill('testpass')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('link', { name: '账号卡密管理', exact: true }).click()
  await page.getByRole('heading', { name: '账号卡密管理' }).waitFor()

  const openImport = page.getByRole('button', { name: '批量导入', exact: true })
  await openImport.click()
  async function assertFullscreen(title) {
    const dialog = page.getByRole('dialog', { name: title })
    await dialog.waitFor()
    const bounds = await dialog.evaluate((el) => [el.offsetWidth, el.offsetHeight])
    assert.deepEqual(bounds, [1280, 900])
  }
  await assertFullscreen('批量导入卡密')

  await page.getByLabel('套餐', { exact: true }).fill('Plus')
  await page
    .getByLabel('卡密文本')
    .fill(
      [
        '模拟批次',
        account + '----sample secret---' + seed,
        account + '-duplicate-' + seed,
        'second@example.test--other secret-----' + seed,
      ].join('\n'),
    )
  await page.getByRole('button', { name: '导入', exact: true }).click()
  await page.getByText('导入 2 条，跳过重复 1 条，忽略无关 1 行').waitFor()
  const record = page.getByRole('row', { name: new RegExp(account) })
  await record
    .getByRole('button', { name: /^\d{6}$/ })
    .first()
    .waitFor()
  assert.match(await record.innerText(), /\d{1,2} 秒/)
  const originalCode = await record.getByRole('button', { name: /^\d{6}$/ }).innerText()
  await record
    .getByRole('button', { name: new RegExp('^(?!' + originalCode + '$)\\d{6}$') })
    .waitFor({ timeout: 32_000 })
  await record.getByRole('button', { name: '查看密码' }).click()
  const password = page.getByRole('textbox', { name: '账号密码' })
  await password.waitFor()
  assert.equal(await password.inputValue(), 'sample secret')
  await page.getByRole('button', { name: '关闭', exact: true }).click()

  await page.getByRole('checkbox', { name: '全选本页账号' }).click()
  await page.getByRole('button', { name: '修改套餐', exact: true }).click()
  await page.getByLabel('套餐', { exact: true }).fill('Pro')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await record.getByText('Pro', { exact: true }).waitFor()
  await page.getByRole('button', { name: '设置降智', exact: true }).click()
  await page.getByRole('dialog').getByLabel('降智状态').selectOption('degraded')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  const rowStatus = record.getByLabel(account + '的降智状态')
  await page.waitForFunction(
    (id) => document.querySelector('select[aria-label="' + id + '的降智状态"]')?.value === 'degraded',
    account,
  )
  await rowStatus.selectOption('normal')
  await page.waitForFunction(
    (id) => document.querySelector('select[aria-label="' + id + '的降智状态"]')?.value === 'normal',
    account,
  )
  await record.getByRole('button', { name: '添加邮箱' }).click()
  await page.getByLabel('邮箱和查看链接').fill(mailbox + '-----' + inboxUrl)
  await page.getByRole('button', { name: '保存', exact: true }).click()
  const inboxTab = context.waitForEvent('page')
  await record.getByRole('link', { name: mailbox }).click()
  const opened = await inboxTab
  await opened.getByText('Simulated inbox content').waitFor()
  assert.equal(opened.url(), inboxUrl)
  await opened.close()

  await record.getByRole('button', { name: '替换 2FA' }).click()
  const qr = fs.readFileSync(new URL('../fixtures/account-card-totp.png', import.meta.url))
  await page.getByRole('textbox', { name: '二维码或新密钥' }).evaluate(
    (input, bytes) => {
      const clipboard = new DataTransfer()
      clipboard.items.add(new File([new Uint8Array(bytes)], 'totp.png', { type: 'image/png' }))
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }))
    },
    [...qr],
  )
  await page.getByText('2FA 已替换', { exact: true }).waitFor()

  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  await page.setViewportSize({ width: 1280, height: 900 })
  if (process.env.VM2API_CARDS_SCREENSHOT) await page.screenshot({ path: process.env.VM2API_CARDS_SCREENSHOT })
  await page.getByRole('button', { name: '删除降智账号', exact: true }).click()
  await page.getByRole('button', { name: '确认删除', exact: true }).click()
  await page.getByRole('row', { name: /second@example.test/ }).waitFor({ state: 'hidden' })
  await record.waitFor()
  await page.getByRole('checkbox', { name: '全选本页账号' }).click()
  await page.getByRole('button', { name: '删除选中' }).click()
  await page.getByRole('button', { name: '确认删除' }).click()
  await page.getByText('暂无账号卡密').waitFor()

  await page.goto(uiUrl + '/cc#/vm')
  await page.getByRole('button', { name: '鹈鹕测试', exact: true }).waitFor()
  const capacity = await page.request.get(uiUrl + '/api/panel/vms/capacity')
  assert.equal(capacity.status(), 200)
  assert.equal(typeof (await capacity.json()).data.eligible_accounts, 'number')
  await page.getByRole('button', { name: '添加账号', exact: true }).click()
  await assertFullscreen('添加 OAuth 账号')
  await page.keyboard.press('Escape')

  const vmPath = '/api/panel/vms/' + vmId
  const browserCalls = []
  const viewers = []
  const running = { ready: true, browser_open: true, display_running: true }
  const reply = (route, data) => route.fulfill({ json: { ok: true, data } })
  await page.route('**' + vmPath, (route) =>
    reply(route, {
      vm: {
        id: vmId,
        name: 'Synthetic Docker account',
        family: 'codex',
        platform: 'openai',
        status: 'running',
        browser_environment: { schema: 1, kernel: 'standard', name: 'Chromium' },
      },
    }),
  )
  await page.route('**' + vmPath + '/browser/**', (route) => {
    const action = new URL(route.request().url()).pathname.split('/').at(-1)
    if (action !== 'status') browserCalls.push(action)
    if (action === 'ticket') {
      viewers.push(route.request().postDataJSON().viewer)
      return reply(route, { ...running, ticket: String(viewers.length) })
    }
    return reply(route, running)
  })
  let displayConnections = 0
  let firstStarted, firstClosed
  const blackConnectionStarted = new Promise((resolve) => {
    firstStarted = resolve
  })
  const blackConnectionClosed = new Promise((resolve) => {
    firstClosed = resolve
  })
  display.on('connection', (socket) => {
    if (++displayConnections === 1) {
      socket.once('close', firstClosed)
      firstStarted()
    } else simulatedRfb(socket)
  })
  await page.goto(uiUrl + '/cc#/vm/' + vmId)
  await page.getByRole('tab', { name: '浏览器', exact: true }).click()
  await page.getByText('Docker 在线', { exact: true }).waitFor()
  const open = page.getByRole('button', { name: '打开 Docker 窗口' })
  const viewerDialog = page.getByRole('dialog', { name: 'Docker browser' })
  const firstTicket = page.waitForResponse((response) => response.url().endsWith('/browser/ticket'))
  await open.click()
  await firstTicket
  try {
    await within(blackConnectionStarted, 5500, 'black preview never opened a WebSocket')
  } catch (error) {
    console.error('First preview state', {
      displayConnections,
      browserCalls,
      errors,
      text: await viewerDialog.innerText(),
    })
    throw error
  }
  await viewerDialog.getByText('正在连接预览…').waitFor()
  await viewerDialog.getByRole('button', { name: 'Close viewer' }).click()
  await viewerDialog.waitFor({ state: 'hidden' })
  await open.click()
  try {
    await viewerDialog.getByText('已连接', { exact: true }).waitFor()
  } catch (error) {
    console.error('Preview state', { displayConnections, browserCalls, errors, text: await viewerDialog.innerText() })
    throw error
  }
  await within(blackConnectionClosed, 3000, 'black preview was not closed')
  assert.deepEqual(browserCalls, ['ticket', 'ticket'])
  assert.match(viewers[0], /^[a-f0-9]{32}$/)
  assert.equal(viewers[0], viewers[1])
  assert.deepEqual(errors, [])
  console.log(
    'Playwright verified resident account controls, card management, TOTP replacement and black preview reconnect',
  )
} finally {
  await browser?.close()
  for (const client of display.clients) client.terminate()
  display.close()
  ui.closeAllConnections()
  ui.close()
  inbox.closeAllConnections()
  inbox.close()
  await gw.stop()
  fs.rmSync(gw.project, { recursive: true, force: true })
}
