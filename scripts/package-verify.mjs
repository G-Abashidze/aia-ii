// Smoke-tests a packaged app: launches "<productName>.exe" through playwright-core with a
// throwaway user-data dir (AIA_USER_DATA_DIR), waits for the window to render, checks
// app.isPackaged, that the app runs from that install and that resources/icon.ico (the
// window icon) exists, saves a screenshot, closes it.
//
// Usage: node scripts/package-verify.mjs [--exe "<path to AIA II.exe>"] [screenshot.png]
//   default exe: release/win-unpacked/<productName>.exe (from `npm run dist`)
// scripts/installer-verify.mjs runs this against a freshly installed copy.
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

const argv = process.argv.slice(2)
let exe = path.join(root, 'release', 'win-unpacked', `${productName}.exe`)
const exeIdx = argv.indexOf('--exe')
if (exeIdx !== -1) {
  exe = path.resolve(argv[exeIdx + 1])
  argv.splice(exeIdx, 2)
}
const appDir = path.dirname(exe)
const shot = path.resolve(argv[0] || path.join(root, 'release', 'package-verify.png'))

if (!fs.existsSync(exe)) {
  console.error(`[verify] ${exe} not found; run npm run dist first`)
  process.exit(1)
}

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-verify-'))
const env = { ...process.env, AIA_USER_DATA_DIR: userData }
delete env.ELECTRON_RUN_AS_NODE

const norm = (p) => path.resolve(p).toLowerCase()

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
  const info = await app.evaluate(({ app }) => {
    const fs = process.getBuiltinModule('node:fs')
    const path = process.getBuiltinModule('node:path')
    const icon = path.join(process.resourcesPath, 'icon.ico')
    return {
      isPackaged: app.isPackaged,
      name: app.getName(),
      version: app.getVersion(),
      appPath: app.getAppPath(),
      exePath: app.getPath('exe'),
      userData: app.getPath('userData'),
      resourcesPath: process.resourcesPath,
      iconPath: icon,
      iconExists: fs.existsSync(icon)
    }
  })
  const title = await win.title()
  const text = (await win.evaluate(() => (document.getElementById('root') || document.body).innerText)).slice(0, 200)
  await win.screenshot({ path: shot })
  console.log('[verify]', JSON.stringify({ ...info, title, textSample: text.replace(/\s+/g, ' ') }, null, 2))
  const checks = {
    isPackaged: info.isPackaged === true,
    runsFromExe: norm(info.exePath) === norm(exe),
    appInsideInstall: norm(info.appPath).startsWith(norm(appDir)),
    userDataOverride: norm(info.userData) === norm(userData),
    windowIcon: info.iconExists === true
  }
  ok = Object.values(checks).every(Boolean)
  console.log('[verify] checks', JSON.stringify(checks))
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
