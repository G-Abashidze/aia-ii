// Smoke-tests the packaged app: launches release/<productName>-win-x64/<productName>.exe
// through playwright-core with a throwaway user-data dir, waits for the window,
// checks app.isPackaged + rendered content, saves a screenshot, closes it.
//
// Usage: node scripts/package-verify.mjs [screenshot.png]
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'package.json'))
const { _electron } = require('playwright-core')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const productName = pkg.productName || pkg.name
const appDir = path.join(root, 'release', `${productName}-win-x64`)
const exe = path.join(appDir, `${productName}.exe`)
const shot = path.resolve(process.argv[2] || path.join(root, 'release', 'package-verify.png'))

if (!fs.existsSync(exe)) {
  console.error(`[verify] ${exe} not found; run npm run dist first`)
  process.exit(1)
}

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-verify-'))
const env = { ...process.env, AIA_USER_DATA_DIR: userData }
delete env.ELECTRON_RUN_AS_NODE

let app
let ok = false
try {
  app = await _electron.launch({ executablePath: exe, args: [], env, cwd: appDir, timeout: 60_000 })
  const win = await app.firstWindow({ timeout: 60_000 })
  await win.waitForLoadState('domcontentloaded')
  // Give React a moment to mount something into the root.
  await win.waitForFunction(
    () => {
      const r = document.getElementById('root') || document.body
      return r && r.children.length > 0 && r.innerText.trim().length > 0
    },
    null,
    { timeout: 30_000 }
  )
  const info = await app.evaluate(({ app }) => ({
    isPackaged: app.isPackaged,
    name: app.getName(),
    version: app.getVersion(),
    appPath: app.getAppPath(),
    exePath: app.getPath('exe'),
    userData: app.getPath('userData'),
    resourcesPath: process.resourcesPath
  }))
  const title = await win.title()
  const text = (await win.evaluate(() => (document.getElementById('root') || document.body).innerText)).slice(0, 200)
  await win.screenshot({ path: shot })
  console.log('[verify]', JSON.stringify({ ...info, title, textSample: text.replace(/\s+/g, ' ') }, null, 2))
  ok = info.isPackaged === true && info.appPath.includes(appDir) && info.userData === userData
  if (!ok) console.error('[verify] unexpected app info')
  console.log(`[verify] screenshot: ${shot}`)
} catch (err) {
  console.error('[verify] FAILED:', err?.message || err)
} finally {
  await app?.close().catch(() => {})
  fs.rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}
console.log(ok ? '[verify] PASS' : '[verify] FAIL')
process.exit(ok ? 0 : 1)
