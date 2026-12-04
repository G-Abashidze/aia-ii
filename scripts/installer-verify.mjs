// End-to-end check of the NSIS installer: silent per-user install into a temp dir, inspect
// the install (files, size, asar contents, exe version info, shortcuts, "Apps & features"
// registry entry), launch the installed app via scripts/package-verify.mjs, then silent
// uninstall and confirm the install dir, shortcuts and registry entries are gone while the
// user's %APPDATA%\<productName> data is kept.
//
// A silent install briefly creates "<productName>.lnk" on the real Desktop and Start Menu.
// The script refuses to run if those shortcuts or an existing installation are already
// present (so it can never touch a real install), and always uninstalls/cleans up after.
//
// Usage: node scripts/installer-verify.mjs [path\to\AIA-II-Setup-x.y.z.exe]
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'package.json'))
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const productName = pkg.productName || pkg.name
const setup = path.resolve(process.argv[2] || path.join(root, 'release', `AIA-II-Setup-${pkg.version}.exe`))

const log = (...m) => console.log('[installer-verify]', ...m)
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
function check(name, pass, detail = '') {
  results.push({ name, pass: !!pass })
  log(`${pass ? 'OK  ' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`)
  return !!pass
}

function ps(script) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8'
  }).trim()
}
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`

function dirSize(p) {
  let total = 0
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const f = path.join(p, e.name)
    total += e.isDirectory() ? dirSize(f) : fs.statSync(f).size
  }
  return total
}

// ------------------------------------------------------------------ environment probes
const shell = JSON.parse(
  ps(`[pscustomobject]@{ desktop = [Environment]::GetFolderPath('Desktop'); programs = [Environment]::GetFolderPath('Programs'); appdata = $env:APPDATA; localappdata = $env:LOCALAPPDATA } | ConvertTo-Json`)
)
const desktopLnk = path.join(shell.desktop, `${productName}.lnk`)
const startLnk = path.join(shell.programs, `${productName}.lnk`)
const updaterCopy = path.join(shell.localappdata, `${pkg.name}-updater`)
const userDataDir = path.join(shell.appdata, productName)

/** Uninstall entries (HKCU) whose DisplayName is our product. */
function uninstallEntries() {
  const out = ps(
    `@(Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-ItemProperty $_.PSPath; if ($p.DisplayName -eq ${psq(productName)}) { [pscustomobject]@{ key = $_.PSChildName; DisplayName = $p.DisplayName; DisplayVersion = $p.DisplayVersion; Publisher = $p.Publisher; InstallLocation = $p.InstallLocation; QuietUninstallString = $p.QuietUninstallString; DisplayIcon = $p.DisplayIcon; EstimatedSize = $p.EstimatedSize } } }) | ConvertTo-Json -Depth 3`
  )
  if (!out) return []
  const v = JSON.parse(out)
  return Array.isArray(v) ? v : [v]
}

function installKeyExists(guidKey) {
  return ps(`Test-Path ${psq(`HKCU:\\Software\\${guidKey}`)}`) === 'True'
}

function shortcutTarget(lnk) {
  return ps(`$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${psq(lnk)}); "$($s.TargetPath)|$($s.IconLocation)"`)
}

// ------------------------------------------------------------------ preflight
if (process.platform !== 'win32') {
  console.error('[installer-verify] Windows only')
  process.exit(1)
}
if (!fs.existsSync(setup)) {
  console.error(`[installer-verify] ${setup} not found; run npm run dist (or npm run dist:installer) first`)
  process.exit(1)
}
const preexisting = [desktopLnk, startLnk, updaterCopy].filter((p) => fs.existsSync(p))
if (preexisting.length || uninstallEntries().length) {
  console.error(
    `[installer-verify] refusing to run: ${productName} looks installed already (${preexisting.join(', ') || 'uninstall registry entry'}). Uninstall it first.`
  )
  process.exit(1)
}
const userDataExisted = fs.existsSync(userDataDir)

log(`installer: ${setup} (${mb(fs.statSync(setup).size)})`)
const sig = ps(`(Get-AuthenticodeSignature -LiteralPath ${psq(setup)}).Status`)
log(`installer signature status: ${sig}`)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-install-'))
const instDir = path.join(tmp, productName)
const exe = path.join(instDir, `${productName}.exe`)
let entry = null
let uninstalled = false
let sentinel = null

try {
  // ---------------------------------------------------------------- install
  log(`silent install -> ${instDir}`)
  const t0 = Date.now()
  // /D= must be last and unquoted (NSIS rule), hence verbatim arguments.
  const r = spawnSync(setup, ['/S', `/D=${instDir}`], { windowsVerbatimArguments: true, stdio: 'inherit', timeout: 300_000 })
  check('installer exit code 0', r.status === 0, `status=${r.status} in ${((Date.now() - t0) / 1000).toFixed(1)}s`)

  check('installed exe exists', fs.existsSync(exe), exe)
  check('resources/app.asar exists', fs.existsSync(path.join(instDir, 'resources', 'app.asar')))
  check('resources/icon.ico exists', fs.existsSync(path.join(instDir, 'resources', 'icon.ico')))
  check('uninstaller exists', fs.existsSync(path.join(instDir, `Uninstall ${productName}.exe`)))
  check('no default_app.asar', !fs.existsSync(path.join(instDir, 'resources', 'default_app.asar')))
  const size = fs.existsSync(instDir) ? dirSize(instDir) : 0
  check('install size reasonable (< 450 MB)', size > 0 && size < 450 * 1024 * 1024, mb(size))

  const topLevel = fs.existsSync(instDir) ? fs.readdirSync(instDir) : []
  const resources = fs.existsSync(path.join(instDir, 'resources')) ? fs.readdirSync(path.join(instDir, 'resources')) : []
  log(`install dir: ${topLevel.join(', ')}`)
  log(`resources/: ${resources.join(', ')}`)
  const asar = require('@electron/asar')
  const packed = fs.existsSync(path.join(instDir, 'resources', 'app.asar')) ? asar.listPackage(path.join(instDir, 'resources', 'app.asar')) : []
  const bad = packed.filter((f) => /^[\\/](node_modules|src|tests|test-results|release|resources|scripts|docs)([\\/]|$)/.test(f) || f.endsWith('.map'))
  const topAsar = [...new Set(packed.map((f) => f.split(/[\\/]/)[1]))]
  check('app.asar holds only out/ + package.json', bad.length === 0 && topAsar.every((t) => t === 'out' || t === 'package.json'), `top: ${topAsar.join(', ')}; ${packed.length} entries`)
  check('no stray node_modules/src/tests dirs in install', !topLevel.some((d) => ['node_modules', 'src', 'tests', 'test-results', 'release'].includes(d)))

  const vi = JSON.parse(ps(`(Get-Item -LiteralPath ${psq(exe)}).VersionInfo | Select-Object ProductName,FileDescription,ProductVersion,FileVersion,CompanyName,LegalCopyright | ConvertTo-Json`))
  check('exe version info', vi.ProductName === productName && String(vi.FileVersion).startsWith(pkg.version), JSON.stringify(vi))
  // rcedit replaced the stock Electron icon: the exe's shell icon must differ from electron.exe's.
  const stockExe = path.join(path.dirname(require.resolve('electron/package.json')), 'dist', 'electron.exe')
  const iconHash = (f) =>
    ps(
      `Add-Type -AssemblyName System.Drawing; $ms = New-Object IO.MemoryStream; [System.Drawing.Icon]::ExtractAssociatedIcon(${psq(f)}).ToBitmap().Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($ms.ToArray()))`
    )
  if (fs.existsSync(stockExe)) check('exe icon replaced (differs from stock electron.exe)', iconHash(exe) !== iconHash(stockExe))

  check('Desktop shortcut created', fs.existsSync(desktopLnk), desktopLnk)
  check('Start Menu shortcut created', fs.existsSync(startLnk), startLnk)
  for (const lnk of [desktopLnk, startLnk].filter((l) => fs.existsSync(l))) {
    const [target, icon] = shortcutTarget(lnk).split('|')
    check(`shortcut target ok (${path.basename(path.dirname(lnk))})`, path.resolve(target).toLowerCase() === exe.toLowerCase(), `${target} icon=${icon}`)
  }
  const entries = uninstallEntries()
  entry = entries[0] || null
  check('Apps & features entry registered (HKCU)', entries.length === 1 && entry.QuietUninstallString, JSON.stringify(entry))
  check('installer did not keep an updater copy', !fs.existsSync(path.join(updaterCopy, 'installer.exe')), updaterCopy)

  // ---------------------------------------------------------------- launch
  log('launching installed app via scripts/package-verify.mjs')
  const shot = path.join(root, 'release', 'installer-verify.png')
  const v = spawnSync(process.execPath, [path.join(root, 'scripts', 'package-verify.mjs'), '--exe', exe, shot], { stdio: 'inherit', timeout: 180_000 })
  check('installed app launches and renders (package-verify)', v.status === 0)

  // ---------------------------------------------------------------- uninstall
  // Sentinel proves the uninstaller keeps user data (%APPDATA%\<productName>).
  fs.mkdirSync(userDataDir, { recursive: true })
  sentinel = path.join(userDataDir, `.installer-verify-sentinel-${process.pid}`)
  fs.writeFileSync(sentinel, 'kept?')

  if (entry?.QuietUninstallString) {
    log(`silent uninstall: ${entry.QuietUninstallString}`)
    const u = spawnSync(entry.QuietUninstallString, { shell: true, stdio: 'inherit', timeout: 300_000 })
    check('uninstaller exit code 0', u.status === 0, `status=${u.status}`)
    // NSIS uninstallers re-launch themselves from %TEMP%; poll for completion.
    for (let i = 0; i < 120; i++) {
      if (!fs.existsSync(instDir) && uninstallEntries().length === 0) break
      await sleep(500)
    }
    uninstalled = true
  }
  check('install dir removed', !fs.existsSync(instDir))
  check('Desktop shortcut removed', !fs.existsSync(desktopLnk))
  check('Start Menu shortcut removed', !fs.existsSync(startLnk))
  check('uninstall registry entry removed', uninstallEntries().length === 0)
  if (entry) check('install registry key removed', !installKeyExists(entry.key))
  check('updater copy dir absent', !fs.existsSync(updaterCopy))
  check('user data kept (%APPDATA% sentinel survives)', fs.existsSync(sentinel), userDataDir)
} catch (err) {
  check('no exception', false, err?.stack || String(err))
} finally {
  // Safety net: if anything above failed midway, make sure nothing is left on the profile.
  if (!uninstalled) {
    const e = uninstallEntries()[0]
    if (e?.QuietUninstallString) {
      log('cleanup: running uninstaller')
      spawnSync(e.QuietUninstallString, { shell: true, stdio: 'inherit', timeout: 300_000 })
      for (let i = 0; i < 120 && fs.existsSync(instDir); i++) await sleep(500)
    }
  }
  for (const lnk of [desktopLnk, startLnk]) if (fs.existsSync(lnk)) fs.rmSync(lnk, { force: true })
  if (sentinel) fs.rmSync(sentinel, { force: true })
  if (!userDataExisted && fs.existsSync(userDataDir) && fs.readdirSync(userDataDir).length === 0) fs.rmdirSync(userDataDir)
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}

const failed = results.filter((r) => !r.pass)
log(failed.length ? `FAIL (${failed.length}/${results.length}): ${failed.map((f) => f.name).join('; ')}` : `PASS (${results.length} checks)`)
process.exit(failed.length ? 1 : 0)
