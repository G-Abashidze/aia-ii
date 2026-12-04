// Builds the Windows x64 distributables with electron-builder (config: electron-builder.yml):
//
//   release/AIA-II-Setup-<version>.exe       <- NSIS installer (per-user, unsigned unless CSC_LINK is set)
//   release/AIA-II-<version>-win-x64.zip     <- portable zip (unzip anywhere, run "AIA II.exe")
//   release/win-unpacked/                    <- the unpacked app both are made from
//
// Expects `electron-vite build` to have run already (`npm run dist` does both). out/ may be
// rewritten concurrently by another build, so it is snapshotted (complete + stable) into a
// temp staging app dir first, and electron-builder packs that snapshot (directories.app).
//
// Flags: --nsis   installer only
//        --zip    portable zip only
//        --dir    unpacked folder only (fastest, for smoke tests)
// Signing: set CSC_LINK (+ CSC_KEY_PASSWORD) to sign; see the CODE SIGNING block in electron-builder.yml.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'package.json'))
const args = new Set(process.argv.slice(2))

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const releaseDir = path.join(root, 'release')
const outDir = path.join(root, 'out')
const resDir = path.join(root, 'resources')

const log = (...m) => console.log('[dist]', ...m)

function fail(msg) {
  console.error(`[dist] ERROR: ${msg}`)
  process.exit(1)
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function rmrf(p) {
  // retries cover OneDrive/AV/indexer handles that linger for a moment
  fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`

function dirSize(p) {
  let total = 0
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const f = path.join(p, e.name)
    total += e.isDirectory() ? dirSize(f) : fs.statSync(f).size
  }
  return total
}

// ---------------------------------------------------------------- build output snapshot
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
  for (const f of outs) if (!fs.existsSync(f)) fail(`missing ${path.relative(root, f)}`)
}

// ---------------------------------------------------------------- main
async function main() {
  if (process.platform !== 'win32') fail('this packager targets Windows x64 only')
  fs.mkdirSync(releaseDir, { recursive: true })
  ensureIcons()

  let targets = ['nsis', 'zip'].filter((t) => args.has(`--${t}`))
  if (args.has('--dir')) targets = ['dir']
  if (targets.length === 0) targets = ['nsis', 'zip']

  const electronPkgDir = path.dirname(require.resolve('electron/package.json'))
  const electronVersion = JSON.parse(fs.readFileSync(path.join(electronPkgDir, 'package.json'), 'utf8')).version
  const electronDist = path.join(electronPkgDir, 'dist')
  if (!fs.existsSync(path.join(electronDist, 'electron.exe'))) {
    fail(`Electron binary not found in ${electronDist}. Run: node scripts/install-electron.mjs`)
  }

  // Staging app dir outside the project (and outside release/, which electron-builder excludes).
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-dist-'))
  try {
    snapshotOut(path.join(staging, 'out'))
    const appPkg = {
      name: pkg.name,
      productName: pkg.productName,
      version: pkg.version,
      description: pkg.description,
      author: pkg.author,
      license: pkg.license,
      main: pkg.main
    }
    fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify(appPkg, null, 2) + '\n')
    if (!fs.existsSync(path.join(staging, pkg.main))) fail(`main entry ${pkg.main} missing from build output`)
    const nativeAddons = fs.readdirSync(staging, { recursive: true }).filter((f) => String(f).endsWith('.node'))
    if (nativeAddons.length) log(`WARNING: native addons in build output: ${nativeAddons.join(', ')}`)

    // Old artifacts of the previous hand-rolled packager (scripts/package.mjs).
    for (const stale of [`${pkg.productName}-win-x64`, `${pkg.productName}-win-x64.zip`]) {
      try {
        rmrf(path.join(releaseDir, stale))
      } catch (err) {
        log(`WARNING: could not remove old release/${stale} (${err.code})`)
      }
    }

    const { build, Platform, Arch } = require('electron-builder')
    log(`building ${targets.join(' + ')} (Electron ${electronVersion}, unsigned unless CSC_LINK is set)`)
    const artifacts = await build({
      projectDir: root,
      targets: Platform.WINDOWS.createTarget(targets, Arch.x64),
      publish: 'never',
      config: {
        directories: { app: staging },
        electronDist,
        electronVersion
      }
    })

    const unpacked = path.join(releaseDir, 'win-unpacked')
    if (fs.existsSync(unpacked)) log(`unpacked: ${unpacked} (${mb(dirSize(unpacked))})`)
    for (const a of artifacts.filter((f) => !f.endsWith('.blockmap'))) {
      log(`artifact: ${a} (${mb(fs.statSync(a).size)})`)
    }
  } finally {
    rmrf(staging)
  }
}

main().catch((err) => fail(err?.stack || String(err)))
