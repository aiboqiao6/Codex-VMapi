/** Run against the local console. Ant mutations are intercepted; no real account is opened or tested. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
const { chromium } = await import(process.env.VM2API_PLAYWRIGHT_MODULE || 'playwright')
const key = JSON.parse(fs.readFileSync('.runtime/host-secrets.json')).VM2API_API_KEY
const browser = await chromium.launch({ headless: true })
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  await context.addInitScript((token) => {
    localStorage.setItem('kin_console_token', token)
  }, key)
  const page = await context.newPage(),
    errors = [],
    operations = []
  page.on('pageerror', (e) => errors.push(e.message))
  let profile = null,
    offline = false
  await page.route('http://127.0.0.1:8790/api/ant/**', async (route) => {
    const req = route.request(),
      method = req.method(),
      action = req.url().split('/').pop()
    const headers = {
      'access-control-allow-origin': 'http://127.0.0.1:8789',
      'access-control-allow-headers': 'Authorization, Content-Type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    }
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers })
    if (offline)
      return route.fulfill({ status: 503, headers, json: { ok: false, error: { message: 'Ant Browser 未响应' } } })
    let data
    if (method === 'GET')
      data = {
        connected: true,
        profile,
        networkAllowed: true,
        hardware: { logicalCpus: '12', deviceRamGb: '32', timezone: 'America/Los_Angeles' },
        limitations: '浏览器映射 Linux、逻辑核心数、语言与时区；其他硬件不能完全复刻。',
      }
    else {
      assert.equal(req.postData(), '{}')
      operations.push(action)
      if (action === 'sync')
        profile = {
          profileId: 'fake-test-profile',
          profileName: '网关 · vm-02',
          running: false,
          debugReady: false,
          coreId: 'test-core',
        }
      if (action === 'start') profile.running = true
      if (action === 'stop') profile.running = false
      data =
        action === 'export'
          ? {
              payload: {
                profile: { profileName: 'offline-export', fingerprintArgs: ['--fingerprint=123'] },
                autoLaunch: false,
              },
              format: 'Ant POST /api/profiles',
              note: '测试 JSON',
            }
          : { profile }
    }
    await route.fulfill({ status: 200, headers, json: { ok: true, data } })
  })
  await page.goto('http://127.0.0.1:8789/console#/vm/vm-02')
  await page.getByRole('tab', { name: '浏览器', exact: true }).click({ timeout: 15000 })
  await page.getByText('尚未创建', { exact: true }).waitFor()
  await page.getByRole('button', { name: '创建浏览器环境', exact: true }).click()
  await page.getByText('已关闭', { exact: true }).waitFor()
  await page.getByRole('button', { name: '打开浏览器', exact: true }).click()
  await page.getByText('运行中', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '同步 Docker 配置' }).isDisabled(), true)
  await page.getByRole('button', { name: '关闭浏览器', exact: true }).click()
  await page.getByText('已关闭', { exact: true }).waitFor()
  await page.getByRole('button', { name: '查看 / 导出 JSON' }).click()
  const json = await page.getByRole('textbox', { name: 'Ant 浏览器环境 JSON' }).inputValue()
  assert.equal(JSON.parse(json).autoLaunch, false)
  await page.getByRole('button', { name: '复制 JSON', exact: true }).click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), json)
  const pendingDownload = page.waitForEvent('download')
  await page.getByRole('button', { name: '下载 JSON', exact: true }).click()
  assert.equal((await pendingDownload).suggestedFilename(), 'vm-02-ant-profile.json')
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.querySelectorAll('[data-sonner-toast]').length === 0)
  await page.screenshot({ path: '.runtime/ant-browser-desktop.png', fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({ path: '.runtime/ant-browser-mobile.png', fullPage: true })
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  assert.equal(overflow, false, 'mobile horizontal overflow')
  offline = true
  await page.getByRole('button', { name: '刷新状态', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: 'Ant Browser 未响应' }).waitFor()
  assert.deepEqual(operations, ['sync', 'start', 'stop', 'export'])
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify({
      create: true,
      open: true,
      close: true,
      export: true,
      clipboard: true,
      download: true,
      mobile: true,
      offlineError: true,
      realAntMutations: 0,
    }),
  )
} finally {
  await browser.close()
}
