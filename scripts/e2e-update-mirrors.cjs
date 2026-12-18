const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { _electron: electron } = require('playwright-core')

const root = path.join(__dirname, '..')
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `shelldeck-mirrors-${process.pid}-`))
const dataDir = path.join(tempDir, 'data')
const userDataDir = path.join(tempDir, 'userdata')
const sourceDir = path.join(tempDir, 'source')
fs.mkdirSync(sourceDir, { recursive: true })

const manifest = {
  schemaVersion: 1,
  appId: 'com.shelldeck.desktop',
  channel: 'stable',
  version: '9.9.9',
  publishedAt: new Date().toISOString(),
  minSupportedVersion: '0.0.1',
  notes: '线路选择测试',
  assets: {
    'win-x64': {
      url: 'https://github.com/tan0105/ShellDeck/releases/latest/download/app.asar',
      size: 1234,
      sha256: '0'.repeat(64),
    },
  },
}
const raw = Buffer.from(JSON.stringify(manifest, null, 2))
fs.writeFileSync(path.join(sourceDir, 'release.json'), raw)
fs.writeFileSync(path.join(sourceDir, 'release.json.sig'), crypto.sign(null, raw, fs.readFileSync(path.join(root, '.release-keys', 'private.pem'))).toString('base64'))

async function main() {
  const packagedExe = process.env.SHELLDECK_UI_EXE || ''
  const app = await electron.launch({
    executablePath: packagedExe || path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe'),
    args: packagedExe ? ['--no-sandbox', `--user-data-dir=${userDataDir}`] : ['.', '--no-sandbox', `--user-data-dir=${userDataDir}`],
    cwd: packagedExe ? path.dirname(packagedExe) : root,
    env: { ...process.env, SHELLDECK_DATA_DIR: dataDir, SHELLDECK_START_HIDDEN: '0' },
    timeout: 60000,
  })
  try {
    const page = await app.firstWindow()
    page.on('pageerror', error => console.log('[mirrors] page error:', error.message))
    await page.waitForSelector('.ssh-workspace', { timeout: 20000 })
    await page.evaluate(async dir => {
      await window.shellDeck.settings.set('update.autoCheck', '0')
      await window.shellDeck.updater.addSource({ name: '线路测试源', type: 'local', baseUrl: dir, priority: 1, enabled: true })
      await window.shellDeck.updater.check()
    }, sourceDir)
    await page.waitForSelector('.ssh-version.available', { timeout: 10000 })
    await page.locator('.ssh-version').click()
    await page.waitForSelector('.update-mirrors')
    const labels = await page.locator('.update-mirror-name').allTextContents()
    for (const name of ['自动（测速最快）', 'GitHub 直连', 'ghproxy.net', 'ghproxy.link']) {
      if (!labels.includes(name)) throw new Error('missing mirror option: ' + name)
    }
    if (await page.locator('.update-mirror').count() !== 7) throw new Error('unexpected mirror count: ' + await page.locator('.update-mirror').count())
    if (!(await page.locator('.update-mirrors button', { hasText: '测速排序' }).isVisible())) throw new Error('speed sort button missing')
    await page.locator('.update-mirror', { hasText: 'ghproxy.net' }).locator('input').click()
    await page.waitForFunction(async () => (await window.shellDeck.settings.get('update.accelerator')) === 'ghproxy-net')
    const selected = (await page.locator('.update-mirror.selected .update-mirror-name').textContent()).trim()
    if (selected !== 'ghproxy.net') throw new Error('mirror selection did not persist: ' + selected)
    if (process.env.SHELLDECK_MIRRORS_BENCHMARK === '1') {
      const snapshot = await page.evaluate(() => window.shellDeck.updater.testMirrors())
      const ranked = snapshot.mirrors.filter(item => item.id !== 'auto')
      for (let index = 1; index < ranked.length; index += 1) {
        const previous = ranked[index - 1]
        const current = ranked[index]
        if (Number(previous.ok) < Number(current.ok)) throw new Error('mirror sort order invalid')
        if (previous.ok && current.ok && Number(previous.bps) < Number(current.bps)) throw new Error('mirror speed order invalid')
      }
      console.log('[mirrors] ranked', JSON.stringify(ranked.map(item => ({ name: item.name, ok: item.ok, bps: item.bps, error: item.error }))))
    }
    await page.screenshot({ path: path.join(tempDir, 'update-mirrors-light.png') })
    await page.locator('.update-dialog .um-close').click()
    await page.locator('.ssh-topactions .theme-toggle').click()
    await page.waitForFunction(() => document.documentElement.classList.contains('theme-dark'))
    await page.locator('.ssh-version').click()
    await page.waitForSelector('.update-mirrors')
    await page.screenshot({ path: path.join(tempDir, 'update-mirrors-dark.png') })
    console.log('[mirrors] ok', JSON.stringify({ labels, screenshotDir: tempDir }))
  } finally {
    await app.close().catch(() => {})
    if (process.env.SHELLDECK_MIRRORS_KEEP_TEMP === '1') console.log('[mirrors] temp retained', tempDir)
    else fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

main().then(() => process.exit(0)).catch(error => {
  console.error('[mirrors] FAILED', error && error.stack ? error.stack : error)
  fs.rmSync(tempDir, { recursive: true, force: true })
  process.exit(1)
})
