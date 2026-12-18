const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { Server, utils } = require('ssh2')
const { OPEN_MODE, Stats, STATUS_CODE } = require('ssh2/lib/protocol/SFTP.js')
const { _electron: electron } = require('playwright-core')

const root = path.join(__dirname, '..')
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `shelldeck-editor-${process.pid}-`))
const remoteRoot = path.join(tempDir, 'remote')
const dataDir = path.join(tempDir, 'data')
const userDataDir = path.join(tempDir, 'userdata')
const screenshotDir = path.join(tempDir, 'screenshots')
fs.mkdirSync(remoteRoot, { recursive: true })
fs.mkdirSync(screenshotDir, { recursive: true })

const files = {
  'empty.conf': '',
  'single.conf': 'single line\n',
  'nginx.conf': Array.from({ length: 155 }, (_, index) => {
    if (index === 0) return '# nginx regression fixture'
    if (index === 76) return `long_directive_${index} = "${'value-'.repeat(45)}";`
    return index % 9 === 0 ? `server_${index} {` : index % 9 === 4 ? '}' : `setting_${index} = ${index};`
  }).join('\n') + '\n',
  'long-lines.conf': Array.from({ length: 120 }, (_, index) => `line_${String(index + 1).padStart(3, '0')}=${'x'.repeat(700)}`).join('\n') + '\n',
  'large.conf': Array.from({ length: 3000 }, (_, index) => `large_line_${String(index + 1).padStart(4, '0')} = ${'abcdefghij'.repeat(12)};`).join('\n') + '\n',
}
for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(remoteRoot, name), content, 'utf8')
fs.mkdirSync(path.join(remoteRoot, 'nested'), { recursive: true })
fs.writeFileSync(path.join(remoteRoot, 'nested', 'inner.conf'), 'nested reconnect fixture\nsecond line\n', 'utf8')
fs.mkdirSync(path.join(remoteRoot, 'paste-target'), { recursive: true })
fs.writeFileSync(path.join(remoteRoot, 'paste-target', 'overwrite-single.txt'), 'remote old single\n', 'utf8')
const largeLogLines = Array.from({ length: 180000 }, (_, index) => `2026-01-01 12:00:00 [INFO] large log line ${index + 1} ${'x'.repeat(24)}`)
fs.writeFileSync(path.join(remoteRoot, 'large.log'), largeLogLines.join('\n'), 'utf8')
const hugeLogLines = Array.from({ length: 360000 }, (_, index) => `2026-01-01 12:00:00 [INFO] huge log line ${index + 1} ${'y'.repeat(24)}`)
fs.writeFileSync(path.join(remoteRoot, 'huge.log'), hugeLogLines.join('\n'), 'utf8')
const localPasteDir = path.join(tempDir, 'local-folder')
fs.mkdirSync(path.join(localPasteDir, 'sub'), { recursive: true })
fs.writeFileSync(path.join(localPasteDir, 'root.txt'), 'local root\n', 'utf8')
fs.writeFileSync(path.join(localPasteDir, 'sub', 'nested.txt'), 'local nested\n', 'utf8')
const localOverwriteSingle = path.join(tempDir, 'overwrite-single.txt')
fs.writeFileSync(localOverwriteSingle, 'local new single\n', 'utf8')

function log(step, value = '') {
  console.log(`[editor] ${step}${value ? ': ' + value : ''}`)
}
function setClipboardPaths(paths) {
  const list = Array.isArray(paths) ? paths : [paths]
  if (!list.length) return
  const json = JSON.stringify(list)
  const encoded = Buffer.from(json, 'utf8').toString('base64')
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', `$json=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')); $paths=$json | ConvertFrom-Json; Set-Clipboard -LiteralPath $paths`], { windowsHide: true, timeout: 10000 })
}
function setClipboardPath(target) {
  setClipboardPaths([target])
}
async function waitForFileContent(target, expected, timeout = 15000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      if (fs.readFileSync(target, 'utf8') === expected) return
    } catch { /* Keep waiting for the upload to finish. */ }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`file content did not update: ${target}`)
}

function localPath(remotePath) {
  const normalized = path.posix.normalize(String(remotePath || '/'))
  const resolved = path.resolve(remoteRoot, `.${normalized}`)
  if (resolved !== remoteRoot && !resolved.startsWith(remoteRoot + path.sep)) throw new Error('path outside test root')
  return resolved
}

function attrsFor(filePath, useLstat = false) {
  const stat = useLstat ? fs.lstatSync(filePath) : fs.statSync(filePath)
  return new Stats({ mode: stat.mode, size: stat.size, uid: 0, gid: 0, atime: stat.atimeMs / 1000, mtime: stat.mtimeMs / 1000 })
}

function failRequest(sftp, id, error) {
  const code = error && error.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE
  sftp.status(id, code, error && error.message ? error.message : 'SFTP failure')
}

function fsFlags(flags) {
  if ((flags & OPEN_MODE.TRUNC) && (flags & OPEN_MODE.APPEND)) return 'a'
  if (flags & OPEN_MODE.APPEND) return 'a'
  if (flags & OPEN_MODE.TRUNC) return 'w'
  if ((flags & OPEN_MODE.READ) && (flags & OPEN_MODE.WRITE)) return 'r+'
  if (flags & OPEN_MODE.WRITE) return 'r+'
  return 'r'
}

function attachSftp(sftp) {
  const handles = new Map()
  let nextHandle = 1
  const addHandle = value => {
    const id = Buffer.from(String(nextHandle++))
    handles.set(id.toString('hex'), value)
    return id
  }
  const getHandle = id => handles.get(Buffer.from(id).toString('hex'))

  sftp.on('OPEN', (id, remotePath, flags) => {
    try {
      const target = localPath(remotePath)
      const mode = fsFlags(flags)
      const fd = fs.openSync(target, mode, 0o644)
      sftp.handle(id, addHandle({ fd, path: target }))
    } catch (error) { failRequest(sftp, id, error) }
  })
  sftp.on('CLOSE', (id, handle) => {
    const item = getHandle(handle)
    try {
      if (!item) throw new Error('invalid handle')
      if (item.fd !== undefined && item.fd !== null) fs.closeSync(item.fd)
      handles.delete(Buffer.from(handle).toString('hex'))
      sftp.status(id, STATUS_CODE.OK)
    } catch (error) { failRequest(sftp, id, error) }
  })
  sftp.on('READ', (id, handle, offset, length) => {
    try {
      const item = getHandle(handle)
      if (!item) throw new Error('invalid handle')
      const buffer = Buffer.alloc(length)
      const read = fs.readSync(item.fd, buffer, 0, length, Number(offset))
      if (!read) sftp.status(id, STATUS_CODE.EOF)
      else sftp.data(id, buffer.subarray(0, read))
    } catch (error) { failRequest(sftp, id, error) }
  })
  sftp.on('WRITE', (id, handle, offset, data) => {
    try {
      const item = getHandle(handle)
      if (!item) throw new Error('invalid handle')
      fs.writeSync(item.fd, data, 0, data.length, Number(offset))
      sftp.status(id, STATUS_CODE.OK)
    } catch (error) { failRequest(sftp, id, error) }
  })
  sftp.on('FSTAT', (id, handle) => {
    try {
      const item = getHandle(handle)
      if (!item) throw new Error('invalid handle')
      sftp.attrs(id, attrsFor(item.path))
    } catch (error) { failRequest(sftp, id, error) }
  })
  sftp.on('STAT', (id, remotePath) => {
    try { sftp.attrs(id, attrsFor(localPath(remotePath))) } catch (error) { failRequest(sftp, id, error) }
  })
  sftp.on('LSTAT', (id, remotePath) => {
    try { sftp.attrs(id, attrsFor(localPath(remotePath), true)) } catch (error) { failRequest(sftp, id, error) }
  })
  sftp.on('REALPATH', (id, remotePath) => {
    try {
      const normalized = path.posix.normalize(String(remotePath || '/'))
      sftp.name(id, [{ filename: normalized, attrs: attrsFor(localPath(normalized)) }])
    } catch (error) { failRequest(sftp, id, error) }
  })
  sftp.on('MKDIR', (id, remotePath, attrs) => {
    try {
      fs.mkdirSync(localPath(remotePath), { mode: attrs?.mode ? attrs.mode & 0o777 : 0o755 })
      sftp.status(id, STATUS_CODE.OK)
    } catch (error) { failRequest(sftp, id, error) }
  })
  sftp.on('OPENDIR', (id, remotePath) => {
    try { sftp.handle(id, addHandle({ dir: localPath(remotePath), sent: false })) } catch (error) { failRequest(sftp, id, error) }
  })
  sftp.on('READDIR', (id, handle) => {
    try {
      const item = getHandle(handle)
      if (!item || !item.dir) throw new Error('invalid handle')
      if (item.sent) { sftp.status(id, STATUS_CODE.EOF); return }
      item.sent = true
      const entries = fs.readdirSync(item.dir, { withFileTypes: true }).map(entry => ({
        filename: entry.name,
        attrs: attrsFor(path.join(item.dir, entry.name), entry.isSymbolicLink()),
      }))
      sftp.name(id, entries)
    } catch (error) { failRequest(sftp, id, error) }
  })
  sftp.on('error', () => {})
}

async function startSftpServer() {
  const hostKey = utils.generateKeyPairSync('rsa', { bits: 2048 })
  const clients = new Set()
  let connectionCount = 0
  let expectedPassword = 'testpw'
  let closed = false
  const server = new Server({ hostKeys: [hostKey.private] }, connection => {
    connectionCount += 1
    clients.add(connection)
    connection.on('close', () => clients.delete(connection))
    connection.on('error', () => {})
    connection.on('authentication', context => {
      if (context.method === 'password' && context.username === 'tester' && context.password === expectedPassword) context.accept()
      else context.reject(['password'])
    })
    connection.on('ready', () => {
      connection.on('session', accept => {
        const session = accept()
        session.on('sftp', acceptSftp => attachSftp(acceptSftp()))
      })
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    port: server.address().port,
    connectionCount: () => connectionCount,
    setPassword: password => { expectedPassword = password },
    disconnectAll: () => {
      for (const connection of clients) {
        try { connection._sock.destroy() } catch { connection.end() }
      }
      return clients.size
    },
    close: async () => {
      if (closed) return
      closed = true
      for (const connection of clients) connection.end()
      if (!server.listening) return
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function setWindowContentSize(app, width, height) {
  await app.evaluate(({ BrowserWindow }, size) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.setContentSize(size.width, size.height)
    window.center()
  }, { width, height })
  await app.evaluate(async () => new Promise(resolve => setTimeout(resolve, 80)))
}

async function setTheme(page, dark) {
  const isDark = await page.evaluate(() => document.documentElement.classList.contains('theme-dark'))
  if (isDark !== dark) await page.locator('.ssh-topactions .theme-toggle').click()
  await page.waitForFunction(value => document.documentElement.classList.contains('theme-dark') === value, dark)
}

async function openEditor(page, name, expected) {
  const row = page.locator('.filetile tbody tr', { hasText: name }).first()
  await row.locator('.ssh-fileactions .ssh-link', { hasText: '编辑' }).click()
  await page.waitForSelector('.ssh-editor-dialog')
  await page.waitForFunction(value => {
    const textarea = document.querySelector('.ssh-editor-dialog .ssh-editor')
    const save = [...document.querySelectorAll('.ssh-editor-dialog .um-dialog-actions button')].find(button => button.textContent.includes('保存'))
    return textarea && textarea.value === value && save && !save.disabled
  }, expected, { timeout: 15000 })
  await page.waitForTimeout(120)
}

async function closeEditor(page) {
  await page.locator('.ssh-editor-dialog .um-dialog-actions button', { hasText: '取消' }).click()
  await page.waitForSelector('.ssh-editor-dialog', { state: 'detached' })
}

async function waitDisconnected(page) {
  await page.locator('.filetile .ssh-error').filter({ hasText: '操作时会自动重连' }).waitFor({ state: 'visible', timeout: 15000 })
}

async function editorMetrics(page) {
  return page.evaluate(() => {
    const textarea = document.querySelector('.ssh-editor-dialog .ssh-editor')
    const gutter = document.querySelector('.ssh-editor-dialog .ssh-editor-lines')
    const shell = document.querySelector('.ssh-editor-dialog .ssh-editor-shell')
    const dialog = document.querySelector('.ssh-editor-dialog')
    const rect = element => {
      const box = element.getBoundingClientRect()
      return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom }
    }
    const style = getComputedStyle(textarea)
    return {
      viewport: { width: innerWidth, height: innerHeight },
      dialog: rect(dialog),
      shell: rect(shell),
      textarea: rect(textarea),
      gutter: rect(gutter),
      textareaClientHeight: textarea.clientHeight,
      textareaOffsetHeight: textarea.offsetHeight,
      textareaScrollHeight: textarea.scrollHeight,
      textareaClientWidth: textarea.clientWidth,
      textareaScrollWidth: textarea.scrollWidth,
      gutterClientHeight: gutter.clientHeight,
      gutterOffsetHeight: gutter.offsetHeight,
      scrollTop: textarea.scrollTop,
      scrollLeft: textarea.scrollLeft,
      gutterScrollTop: gutter.scrollTop,
      selectionStart: textarea.selectionStart,
      selectionEnd: textarea.selectionEnd,
      valueLength: textarea.value.length,
      lineCount: textarea.value.split('\n').length,
      displayedLineCount: Number([...document.querySelectorAll('.ssh-editor-tools span')].map(node => node.textContent).find(text => text.includes('行'))?.match(/\d+/)?.[0] || 0),
      firstLine: textarea.value.split('\n')[0],
      lineHeight: parseFloat(style.lineHeight),
      fontSize: parseFloat(style.fontSize),
      paddingTop: parseFloat(style.paddingTop),
      gutterPaddingTop: parseFloat(getComputedStyle(gutter).paddingTop),
      gutterLineHeight: parseFloat(getComputedStyle(gutter).lineHeight),
      color: style.color,
      background: style.backgroundColor,
      pageOverflow: document.documentElement.scrollWidth - innerWidth,
    }
  })
}

function assertEditorLayout(metrics, context, expectedLines) {
  const failures = []
  const check = (condition, message) => { if (!condition) failures.push(message) }
  check(metrics.textareaOffsetHeight >= 300, `textarea too short: ${metrics.textareaOffsetHeight}`)
  check(Math.abs(metrics.textareaOffsetHeight - metrics.gutterOffsetHeight) <= 2, `textarea/gutter height mismatch: ${metrics.textareaOffsetHeight}/${metrics.gutterOffsetHeight}`)
  check(metrics.textareaClientHeight >= 280, `textarea visible height too small: ${metrics.textareaClientHeight}`)
  check(metrics.textarea.width >= 400, `textarea too narrow: ${metrics.textarea.width}`)
  check(metrics.scrollTop === 0, `vertical scroll did not reset: ${metrics.scrollTop}`)
  check(metrics.scrollLeft === 0, `horizontal scroll did not reset: ${metrics.scrollLeft}`)
  check(metrics.selectionStart === 0 && metrics.selectionEnd === 0, `caret not at start: ${metrics.selectionStart}/${metrics.selectionEnd}`)
  check(metrics.gutterScrollTop === 0, `gutter scroll did not reset: ${metrics.gutterScrollTop}`)
  check(metrics.lineCount === expectedLines, `line count mismatch: ${metrics.lineCount}/${expectedLines}`)
  check(metrics.displayedLineCount === expectedLines, `displayed line count mismatch: ${metrics.displayedLineCount}/${expectedLines}`)
  check(metrics.dialog.x >= -1 && metrics.dialog.y >= -1 && metrics.dialog.right <= metrics.viewport.width + 1 && metrics.dialog.bottom <= metrics.viewport.height + 1, 'dialog is outside viewport')
  check(metrics.textarea.x >= metrics.shell.x && metrics.textarea.right <= metrics.shell.right + 1 && metrics.textarea.y >= metrics.shell.y && metrics.textarea.bottom <= metrics.shell.bottom + 1, 'textarea is outside shell')
  check(metrics.pageOverflow <= 1, `page horizontal overflow: ${metrics.pageOverflow}`)
  check(metrics.lineHeight > 0 && metrics.fontSize >= 13, `invalid editor typography: ${metrics.fontSize}/${metrics.lineHeight}`)
  check(Math.abs(metrics.paddingTop - metrics.gutterPaddingTop) <= 0.1, `top padding mismatch: ${metrics.paddingTop}/${metrics.gutterPaddingTop}`)
  check(Math.abs(metrics.lineHeight - metrics.gutterLineHeight) <= 0.1, `line height mismatch: ${metrics.lineHeight}/${metrics.gutterLineHeight}`)
  if (failures.length) throw new Error(`${context}: ${failures.join('; ')}`)
}

async function main() {
  const sftpServer = await startSftpServer()
  const packagedExe = process.env.SHELLDECK_EDITOR_EXE || ''
  const useDev = process.env.SHELLDECK_EDITOR_DEV === '1'
  const electronExe = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
  const executablePath = packagedExe || (useDev ? electronExe : path.join(root, 'release', 'ShellDeck', 'runtime', 'ShellDeckRuntime.exe'))
  const isPackaged = !useDev
  if (!fs.existsSync(executablePath)) throw new Error(`test executable missing: ${executablePath}; run npm run dist first`)
  let app
  try {
    app = await electron.launch({
      executablePath,
      args: isPackaged
        ? ['--no-sandbox', `--user-data-dir=${userDataDir}`]
        : ['.', '--no-sandbox', `--user-data-dir=${userDataDir}`],
      cwd: isPackaged ? path.dirname(executablePath) : root,
      env: { ...process.env, SHELLDECK_DATA_DIR: dataDir, SHELLDECK_START_HIDDEN: '0' },
      timeout: 60000,
    })
    const page = await app.firstWindow()
    const rendererErrors = []
    page.on('pageerror', error => rendererErrors.push(error.message))
    page.on('console', message => {
      if (message.type() === 'error') rendererErrors.push(message.text())
    })
    await page.waitForSelector('.ssh-workspace', { timeout: 25000 })
    await page.evaluate(() => window.shellDeck.settings.set('update.autoCheck', '0'))
    await setWindowContentSize(app, 1440, 900)
    await setTheme(page, false)

    await page.locator('button.ssh-newserver').click()
    const inputs = page.locator('.sd-dialog input')
    await inputs.nth(0).fill('编辑器回归测试机')
    await inputs.nth(1).fill('127.0.0.1')
    await inputs.nth(2).fill(String(sftpServer.port))
    await inputs.nth(3).fill('tester')
    await inputs.nth(4).fill('testpw')
    await page.locator('.sd-dialog .um-primary').click()
    await page.waitForSelector('.ssh-serverrow')
    await page.locator('.ssh-serverrow').first().click({ button: 'right' })
    await page.locator('.server-menu button', { hasText: '打开文件' }).click()
    await page.waitForSelector('.filetile')
    await page.waitForFunction(() => document.querySelector('.filetile .ssh-filetable')?.textContent.includes('large.conf'), null, { timeout: 20000 })

    await page.locator('.filetile tbody tr', { hasText: 'large.log' }).locator('.ssh-fileactions .ssh-link', { hasText: '查看' }).click()
    await page.waitForSelector('.large-viewer-dialog', { timeout: 20000 })
    await page.waitForFunction(() => document.querySelector('.large-viewer-head')?.textContent.includes('180000 行'), null, { timeout: 20000 })
    const renderedLines = await page.locator('.large-viewer-line').count()
    assert(renderedLines > 0 && renderedLines < 300, `large viewer rendered too many lines: ${renderedLines}`)
    const lastRendered = await page.locator('.large-viewer-line').last().textContent()
    assert(lastRendered.includes('large log line 180000'), 'large log viewer did not open at the tail')
    await page.locator('.large-viewer-tools input').fill('large log line 12345')
    await page.locator('.large-viewer-tools button', { hasText: '查找' }).click()
    await page.waitForFunction(() => document.querySelector('.large-viewer-line.match')?.textContent.includes('large log line 12345'), null, { timeout: 10000 })
    await page.screenshot({ path: path.join(screenshotDir, 'large-viewer-light.png') })
    await page.locator('.large-viewer-dialog .um-close').click()
    await page.waitForSelector('.large-viewer-dialog', { state: 'detached' })
    await page.locator('.ssh-topactions .theme-toggle').click()
    await page.waitForFunction(() => document.documentElement.classList.contains('theme-dark'))
    await page.locator('.filetile tbody tr', { hasText: 'large.log' }).locator('.ssh-fileactions .ssh-link', { hasText: '查看' }).click()
    await page.waitForSelector('.large-viewer-dialog', { timeout: 20000 })
    await page.waitForSelector('.large-viewer', { timeout: 20000 })
    const darkViewerColor = await page.evaluate(() => getComputedStyle(document.querySelector('.large-viewer')).backgroundColor)
    assert.equal(darkViewerColor, 'rgb(43, 43, 43)', 'dark large viewer background mismatch: ' + darkViewerColor)
    await page.screenshot({ path: path.join(screenshotDir, 'large-viewer-dark.png') })
    await page.locator('.large-viewer-dialog .um-close').click()
    await page.locator('.ssh-topactions .theme-toggle').click()
    await page.waitForFunction(() => !document.documentElement.classList.contains('theme-dark'))
    log('10.3 MB log opened in virtual read-only viewer')

    await page.locator('.filetile tbody tr', { hasText: 'huge.log' }).locator('.ssh-fileactions .ssh-link', { hasText: '查看' }).click()
    await page.waitForSelector('.large-viewer-dialog', { timeout: 20000 })
    await page.waitForSelector('.large-viewer', { timeout: 20000 })
    const readLoadedLineCount = () => page.evaluate(() => Number((document.querySelector('.large-viewer-head')?.textContent || '').match(/(\d+) 行/)?.[1] || 0))
    const linesBeforeEarlier = await readLoadedLineCount()
    assert(linesBeforeEarlier > 0 && linesBeforeEarlier < 100000, `huge log initial chunk line count unexpected: ${linesBeforeEarlier}`)
    await page.locator('.large-viewer-tools button', { hasText: '加载更早' }).click()
    await page.waitForFunction(count => {
      const current = Number((document.querySelector('.large-viewer-head')?.textContent || '').match(/(\d+) 行/)?.[1] || 0)
      return current > count
    }, linesBeforeEarlier, { timeout: 20000 })
    log('huge log tail-first chunk loading ok')
    await page.locator('.large-viewer-dialog .um-close').click()
    await page.waitForSelector('.large-viewer-dialog', { state: 'detached' })

    const cases = [
      { theme: 'light', width: 1440, height: 900, file: 'nginx.conf' },
      { theme: 'dark', width: 1880, height: 1000, file: 'nginx.conf' },
      { theme: 'light', width: 1024, height: 680, file: 'empty.conf' },
      { theme: 'light', width: 1024, height: 680, file: 'single.conf' },
      { theme: 'dark', width: 1024, height: 680, file: 'long-lines.conf' },
      { theme: 'light', width: 1880, height: 1000, file: 'large.conf' },
    ]
    const summary = []
    for (const testCase of cases) {
      await setTheme(page, testCase.theme === 'dark')
      await setWindowContentSize(app, testCase.width, testCase.height)
      const expected = files[testCase.file]
      await openEditor(page, testCase.file, expected)
      const metrics = await editorMetrics(page)
      const context = `${testCase.theme}/${testCase.width}x${testCase.height}/${testCase.file}`
      assertEditorLayout(metrics, context, expected.split('\n').length)
      if (testCase.file === 'nginx.conf') {
        await page.locator('.ssh-editor').evaluate(textarea => {
          textarea.scrollTop = 500
          textarea.scrollLeft = 100
          textarea.dispatchEvent(new Event('scroll'))
        })
        const manualScroll = await editorMetrics(page)
        assert(manualScroll.scrollTop > 0 && manualScroll.scrollLeft > 0, 'manual scroll fixture did not scroll')
        assert(Math.abs(manualScroll.gutterScrollTop - manualScroll.scrollTop) <= 1, 'gutter did not follow manual scroll')
        await page.locator('.ssh-editor-tools input').fill('120')
        await page.locator('.ssh-editor-tools input').press('Enter')
        await page.waitForFunction(() => document.querySelector('.ssh-editor').scrollTop > 0)
        const jumped = await editorMetrics(page)
        assert(jumped.scrollTop > 0, 'line jump did not scroll the editor')
        assert(Math.abs(jumped.gutterScrollTop - jumped.scrollTop) <= 1, 'gutter did not follow line jump')
        await closeEditor(page)
        await openEditor(page, testCase.file, expected)
        const reopened = await editorMetrics(page)
        assertEditorLayout(reopened, `${context}/reopen`, expected.split('\n').length)
        summary.push({ context: context + '/reopen', textarea: reopened.textareaOffsetHeight, gutter: reopened.gutterOffsetHeight, scrollTop: reopened.scrollTop, scrollLeft: reopened.scrollLeft })
      } else {
        summary.push({ context, textarea: metrics.textareaOffsetHeight, gutter: metrics.gutterOffsetHeight, scrollTop: metrics.scrollTop, scrollLeft: metrics.scrollLeft })
      }
      if (testCase.file === 'long-lines.conf') assert(metrics.textareaScrollWidth > metrics.textareaClientWidth, 'long-line fixture did not create horizontal scrolling')
      if (testCase.file === 'large.conf') assert(metrics.textareaScrollHeight > metrics.textareaClientHeight, 'large fixture did not create vertical scrolling')
      if ((testCase.file === 'nginx.conf' && testCase.theme === 'light') || testCase.file === 'long-lines.conf' || testCase.file === 'large.conf') {
        await page.screenshot({ path: path.join(screenshotDir, `${testCase.theme}-${testCase.width}x${testCase.height}-${testCase.file}.png`) })
      }
      await closeEditor(page)
    }

    await setTheme(page, false)
    await setWindowContentSize(app, 1440, 900)
    await openEditor(page, 'long-lines.conf', files['long-lines.conf'])
    const beforeResize = await editorMetrics(page)
    await setWindowContentSize(app, 1880, 1000)
    const afterResize = await editorMetrics(page)
    assert(afterResize.textareaOffsetHeight > beforeResize.textareaOffsetHeight, 'editor height did not grow after window resize')
    assertEditorLayout(afterResize, 'resize/1440x900-to-1880x1000', files['long-lines.conf'].split('\n').length)
    await closeEditor(page)
    log('open-editor resize ok', `${beforeResize.textareaOffsetHeight}->${afterResize.textareaOffsetHeight}`)

    const savedContent = '// editor regression save check\n' + files['nginx.conf']
    await openEditor(page, 'nginx.conf', files['nginx.conf'])
    await page.locator('.ssh-editor').fill(savedContent)
    await page.locator('.ssh-editor-dialog .um-dialog-actions .um-primary').click()
    await page.waitForSelector('.ssh-editor-dialog', { state: 'detached', timeout: 15000 })
    assert.equal(fs.readFileSync(path.join(remoteRoot, 'nginx.conf'), 'utf8'), savedContent, 'saved SFTP content mismatch')
    await openEditor(page, 'nginx.conf', savedContent)
    const savedMetrics = await editorMetrics(page)
    assertEditorLayout(savedMetrics, 'save-and-reopen', savedContent.split('\n').length)
    assert(savedMetrics.firstLine.startsWith('// editor regression save check'), 'saved first line was not shown')
    await closeEditor(page)

    await page.locator('.filetile .ssh-filebtn', { hasText: 'nested' }).click()
    await page.waitForFunction(() => document.querySelector('.filetile .ssh-filetable')?.textContent.includes('inner.conf'))
    const lastCrumb = (await page.locator('.filetile .ssh-crumb').last().textContent()).trim()
    assert.equal(lastCrumb, 'nested', 'nested directory was not opened')

    const connectionBeforeDrop = sftpServer.connectionCount()
    await page.evaluate(() => {
      window.__sftpClosedEvents = []
      window.shellDeck.on('sftp:closed', payload => window.__sftpClosedEvents.push(payload))
    })
    assert(sftpServer.disconnectAll() > 0, 'no active SFTP connection to drop')
    await waitDisconnected(page)
    await page.screenshot({ path: path.join(screenshotDir, 'reconnect-disconnected.png') })
    const closedEvents = await page.evaluate(() => window.__sftpClosedEvents)
    assert(closedEvents.some(payload => payload.sessionId), 'sftp:closed event was not delivered')
    await page.locator('.ssh-filebar button', { hasText: '刷新' }).click()
    await page.waitForFunction(() => {
      const error = document.querySelector('.filetile .ssh-error')
      return !error && document.querySelector('.filetile .ssh-filetable')?.textContent.includes('inner.conf')
    }, null, { timeout: 20000 })
    assert(sftpServer.connectionCount() > connectionBeforeDrop, 'refresh did not reconnect')
    assert.equal((await page.locator('.filetile .ssh-crumb').last().textContent()).trim(), 'nested', 'refresh lost the current directory')
    log('disconnect -> refresh auto reconnect ok')

    sftpServer.disconnectAll()
    await waitDisconnected(page)
    await openEditor(page, 'inner.conf', 'nested reconnect fixture\nsecond line\n')
    const editedInner = 'nested reconnect fixture\nsecond line\nsaved after disconnect\n'
    await page.locator('.ssh-editor').fill(editedInner)
    sftpServer.disconnectAll()
    await waitDisconnected(page)
    await page.locator('.ssh-editor-dialog .um-dialog-actions .um-primary').click()
    await page.waitForSelector('.ssh-editor-dialog', { state: 'detached', timeout: 20000 })
    assert.equal(fs.readFileSync(path.join(remoteRoot, 'nested', 'inner.conf'), 'utf8'), editedInner, 'save after disconnect did not reconnect and write')
    log('disconnect -> edit and save auto reconnect ok')

    sftpServer.disconnectAll()
    await waitDisconnected(page)
    await page.locator('.ssh-filebar button').filter({ hasText: /^新建文件$/ }).click()
    await page.waitForSelector('.ssh-name-dialog')
    await page.locator('.ssh-name-dialog input').fill('reconnected.txt')
    await page.locator('.ssh-name-dialog .um-primary').click()
    await page.waitForSelector('.ssh-editor-dialog')
    assert(fs.existsSync(path.join(remoteRoot, 'nested', 'reconnected.txt')), 'create file did not reconnect and write')
    await closeEditor(page)
    await page.waitForFunction(() => document.querySelector('.filetile .ssh-filetable')?.textContent.includes('reconnected.txt'))
    assert.equal((await page.locator('.filetile .ssh-crumb').last().textContent()).trim(), 'nested', 'create lost the current directory')
    log('disconnect -> create file auto reconnect ok')

    await page.locator('.filetile .ssh-crumb', { hasText: '根目录' }).click()
    await page.waitForFunction(() => document.querySelector('.filetile .ssh-filetable')?.textContent.includes('paste-target'))
    await page.locator('.filetile .ssh-filebtn', { hasText: 'paste-target' }).click()
    await page.waitForFunction(() => document.querySelector('.filetile .ssh-filetable')?.textContent.includes('overwrite-single.txt'))
    const previousFiles = await page.evaluate(() => window.shellDeck.clipboard.readFilePaths())
    const previousText = await page.evaluate(() => window.shellDeck.clipboard.read())
    try {
      setClipboardPath(localPasteDir)
      const nativePaths = await page.evaluate(() => window.shellDeck.clipboard.readFilePaths())
      assert.deepEqual(nativePaths, [localPasteDir], 'native clipboard folder path was not readable')
      await page.locator('.filetile .ssh-filetablewrap').click({ position: { x: 200, y: 20 } })
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.paste())
      await page.waitForFunction(() => document.querySelector('.filetile .ssh-filetable')?.textContent.includes('local-folder'), null, { timeout: 30000 })
      await waitForFileContent(path.join(remoteRoot, 'paste-target', 'local-folder', 'root.txt'), 'local root\n')
      assert(fs.existsSync(path.join(remoteRoot, 'paste-target', 'local-folder', 'sub', 'nested.txt')), 'local nested file missing')
      log('local folder paste uploaded recursively ok')

      fs.writeFileSync(path.join(localPasteDir, 'root.txt'), 'local root overwritten\n', 'utf8')
      setClipboardPath(localPasteDir)
      await page.locator('.filetile .ssh-filetablewrap').click({ position: { x: 200, y: 20 } })
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.paste())
      await page.waitForSelector('.ssh-file-conflict')
      await page.locator('.ssh-file-conflict button', { hasText: '全部覆盖' }).click()
      await waitForFileContent(path.join(remoteRoot, 'paste-target', 'local-folder', 'root.txt'), 'local root overwritten\n')
      log('folder upload overwrite ok')

      setClipboardPath(localOverwriteSingle)
      await page.locator('.filetile .ssh-filetablewrap').click({ position: { x: 200, y: 20 } })
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.paste())
      await page.waitForSelector('.ssh-file-conflict')
      await page.locator('.ssh-file-conflict button', { hasText: '全部覆盖' }).click()
      await waitForFileContent(path.join(remoteRoot, 'paste-target', 'overwrite-single.txt'), 'local new single\n')
      log('single file upload overwrite ok')
      await page.waitForFunction(() => !document.querySelector('.ssh-transfers'), null, { timeout: 15000 })
    } finally {
      if (previousFiles.length) setClipboardPaths(previousFiles)
      else await page.evaluate(text => window.shellDeck.clipboard.write(text), previousText)
    }

    sftpServer.disconnectAll()
    await waitDisconnected(page)
    const connectionBeforeFailure = sftpServer.connectionCount()
    sftpServer.setPassword('wrong-password')
    await page.locator('.ssh-filebar button').filter({ hasText: /^刷新$/ }).click()
    await page.waitForFunction(() => document.querySelector('.filetile .ssh-error')?.textContent.includes('认证失败'), null, { timeout: 20000 })
    assert.equal(sftpServer.connectionCount(), connectionBeforeFailure + 1, 'failed reconnect should be attempted exactly once')
    assert(await page.locator('.ssh-filebar button').filter({ hasText: /^刷新$/ }).isDisabled(), 'session controls should stop after failed reconnect')
    log('failed reconnect stops without retry loop')

    if (rendererErrors.length) throw new Error('renderer errors: ' + rendererErrors.join(' | '))
    log('matrix ok')
    for (const item of summary) log('geometry', JSON.stringify(item))
    log('line jump, reopen reset, resize and save roundtrip ok')
    log('screenshots', screenshotDir)
  } finally {
    if (app) await app.close().catch(() => {})
    await sftpServer.close().catch(() => {})
    if (process.env.SHELLDECK_EDITOR_KEEP_TEMP === '1') log('temp retained', tempDir)
    else fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

main().then(() => process.exit(0)).catch(error => {
  console.error('[editor] FAILED', error && error.stack ? error.stack : error)
  fs.rmSync(tempDir, { recursive: true, force: true })
  process.exit(1)
})
