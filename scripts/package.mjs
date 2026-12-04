// Packages the electron-vite build in out/ into a portable Windows app:
//
//   release/AIA II-win-x64/AIA II.exe        <- byte-identical copy of the stock electron.exe
//   release/AIA II-win-x64/resources/app.asar (or resources/app/ if @electron/asar is missing)
//   release/AIA II-win-x64/resources/icon.{ico,png,svg}
//   release/AIA II-win-x64.zip               <- same folder, zipped with Windows' tar.exe
//
// Why no electron-builder / installer / rcedit: Windows Smart App Control blocks
// unsigned executables without cloud reputation. The stock electron.exe has reputation
// (a renamed copy keeps its hash and still runs); an exe whose icon/version resources
// were edited, or a freshly built NSIS installer, gets a new hash and is blocked.
// So the exe is copied verbatim and is asserted to stay byte-identical.
//
// Expects `electron-vite build` to have run already (`npm run dist` does both).
// Flags: --no-zip   skip the zip
//        --folder   force resources/app/ (plain folder) instead of app.asar
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'package.json'))
const args = new Set(process.argv.slice(2))

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const productName = pkg.productName || pkg.name
const exeName = `${productName}.exe`
const releaseDir = path.join(root, 'release')
const appDirName = `${productName}-win-x64`
const target = path.join(releaseDir, appDirName)
const zipPath = path.join(releaseDir, `${appDirName}.zip`)
const outDir = path.join(root, 'out')
const resDir = path.join(root, 'resources')

const log = (...m) => console.log('[package]', ...m)

function fail(msg) {
  console.error(`[package] ERROR: ${msg}`)
  process.exit(1)
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function rmrf(p) {
  // retries cover OneDrive/AV/indexer handles that linger for a moment
  fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}

function dirSize(p) {
  let total = 0
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const f = path.join(p, e.name)
    total += e.isDirectory() ? dirSize(f) : fs.statSync(f).size
  }
  return total
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`

// ---------------------------------------------------------------- electron dist
function electronDist() {
  const electronPkgDir = path.dirname(require.resolve('electron/package.json'))
  const version = JSON.parse(fs.readFileSync(path.join(electronPkgDir, 'package.json'), 'utf8')).version
  const dist = path.join(electronPkgDir, 'dist')
  if (fs.existsSync(path.join(dist, 'electron.exe'))) return { dist, version, cleanup: () => {} }

  // Fallback: extract the cached official zip with Windows' tar.exe (no native addons).
  const cacheRoot = path.join(process.env.LOCALAPPDATA || '', 'electron', 'Cache')
  const zipName = `electron-v${version}-win32-x64.zip`
  let zip = null
  if (fs.existsSync(cacheRoot)) {
    for (const d of fs.readdirSync(cacheRoot)) {
      const cand = path.join(cacheRoot, d, zipName)
      if (fs.existsSync(cand)) zip = cand
    }
  }
  if (!zip) fail(`Electron binary not found in ${dist} and no cached ${zipName}. Run: node scripts/install-electron.mjs`)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-electron-'))
  log(`extracting ${zip}`)
  execFileSync(winTar(), ['-x', '-f', zip, '-C', tmp], { stdio: 'inherit' })
  return { dist: tmp, version, cleanup: () => rmrf(tmp) }
}

function winTar() {
  const t = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  if (!fs.existsSync(t)) fail(`Windows tar.exe not found at ${t}`)
  return t
}

// ---------------------------------------------------------------- build output
// The build may be rewritten concurrently (watch mode / another rebuild); wait until
// out/ is complete and stable, then snapshot it into a staging dir.
function snapshotOut(stagingOut) {
  const required = ['main/index.js', 'preload/index.js', 'renderer/index.html']
  for (let attempt = 1; attempt <= 20; attempt++) {
    const missing = required.filter((f) => !fs.existsSync(path.join(outDir, f)))
    if (missing.length === 0) {
      const before = fingerprint(outDir)
      sleep(1500)
      if (before === fingerprint(outDir)) {
        rmrf(stagingOut)
        fs.cpSync(outDir, stagingOut, { recursive: true })
        if (fingerprint(stagingOut, true) === fingerprint(outDir, true) && rendererAssetsOk(stagingOut)) return
      }
    }
    log(`out/ incomplete or changing (attempt ${attempt}), waiting...`)
    sleep(3000)
  }
  fail('out/ never became complete and stable. Run `npm run build` and retry.')
}

function fingerprint(dir, sizesOnly = false) {
  const parts = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const f = path.join(d, e.name)
      if (e.isDirectory()) walk(f)
      else {
        const s = fs.statSync(f)
        parts.push(`${path.relative(dir, f)}:${s.size}${sizesOnly ? '' : ':' + s.mtimeMs}`)
      }
    }
  }
  walk(dir)
  return parts.join('|')
}

function rendererAssetsOk(stagingOut) {
  const html = fs.readFileSync(path.join(stagingOut, 'renderer', 'index.html'), 'utf8')
  const refs = [...html.matchAll(/(?:src|href)="\.?\/?([^"#?]+)"/g)].map((m) => m[1]).filter((r) => !/^[a-z]+:/i.test(r))
  return refs.every((r) => fs.existsSync(path.join(stagingOut, 'renderer', r)))
}

// ---------------------------------------------------------------- icons
function ensureIcons() {
  const svg = path.join(resDir, 'icon.svg')
  const outs = ['icon.png', 'icon.ico'].map((f) => path.join(resDir, f))
  const stale = outs.some((f) => !fs.existsSync(f) || (fs.existsSync(svg) && fs.statSync(f).mtimeMs < fs.statSync(svg).mtimeMs))
  if (stale && fs.existsSync(svg)) {
    log('rendering icons from resources/icon.svg')
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'package-icon.mjs')], { stdio: 'inherit' })
    if (r.status !== 0) log('WARNING: icon rendering failed; continuing with whatever icons exist')
  }
}

// ---------------------------------------------------------------- main
async function main() {
  if (process.platform !== 'win32') fail('this packager targets Windows x64 only')
  fs.mkdirSync(releaseDir, { recursive: true })
  ensureIcons()

  const staging = path.join(releaseDir, '.staging')
  rmrf(staging)
  fs.mkdirSync(staging, { recursive: true })
  const stagingApp = path.join(staging, 'app')
  fs.mkdirSync(stagingApp)
  snapshotOut(path.join(stagingApp, 'out'))
  const appPkg = {
    name: pkg.name,
    productName,
    version: pkg.version,
    description: pkg.description,
    author: pkg.author,
    license: pkg.license,
    main: pkg.main
  }
  fs.writeFileSync(path.join(stagingApp, 'package.json'), JSON.stringify(appPkg, null, 2) + '\n')
  if (!fs.existsSync(path.join(stagingApp, pkg.main))) fail(`main entry ${pkg.main} missing from build output`)
  const nativeAddons = fs.readdirSync(stagingApp, { recursive: true }).filter((f) => String(f).endsWith('.node'))
  if (nativeAddons.length) log(`WARNING: native addons in build output (likely blocked by Smart App Control): ${nativeAddons.join(', ')}`)

  // Fresh target folder.
  try {
    rmrf(target)
  } catch (err) {
    fail(`cannot remove ${target} (${err.code}). Is "${exeName}" still running? Close it and retry.`)
  }

  const { dist, version, cleanup } = electronDist()
  log(`copying Electron ${version} runtime`)
  fs.cpSync(dist, target, { recursive: true })
  cleanup()

  const stockExe = path.join(target, 'electron.exe')
  const appExe = path.join(target, exeName)
  const stockHash = sha256(stockExe)
  fs.renameSync(stockExe, appExe)
  if (sha256(appExe) !== stockHash) fail('exe hash changed during copy (must stay byte-identical for Smart App Control)')

  const targetRes = path.join(target, 'resources')
  rmrf(path.join(targetRes, 'default_app.asar'))

  let asar = null
  if (!args.has('--folder')) {
    try {
      asar = require('@electron/asar')
    } catch {
      asar = null
    }
  }
  if (asar) {
    await asar.createPackage(stagingApp, path.join(targetRes, 'app.asar'))
    log('app installed as resources/app.asar')
  } else {
    fs.cpSync(stagingApp, path.join(targetRes, 'app'), { recursive: true })
    log('app installed as resources/app/')
  }
  rmrf(staging)

  for (const f of ['icon.ico', 'icon.png', 'icon.svg']) {
    const src = path.join(resDir, f)
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(targetRes, f))
    else log(`WARNING: resources/${f} missing`)
  }
  const shortcutScript = path.join(root, 'scripts', 'create-shortcuts.ps1')
  if (fs.existsSync(shortcutScript)) fs.copyFileSync(shortcutScript, path.join(target, 'create-shortcuts.ps1'))

  log(`folder: ${target} (${mb(dirSize(target))})`)

  if (!args.has('--no-zip')) {
    rmrf(zipPath)
    // bsdtar: -a picks the format from the .zip extension
    execFileSync(winTar(), ['-a', '-c', '-f', zipPath, '-C', releaseDir, appDirName], { stdio: 'inherit' })
    log(`zip:    ${zipPath} (${mb(fs.statSync(zipPath).size)})`)
  }
  log(`done. Run: "${appExe}"`)
}

main().catch((err) => fail(err?.stack || String(err)))
