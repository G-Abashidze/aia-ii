// Renders resources/icon.svg -> resources/icon.png (512px) and resources/icon.ico
// (multi-size, PNG-compressed entries) without any native tooling: the SVG is
// rasterized by the already-installed Electron (hidden window + <canvas>), and the
// ICO container is written by hand.
//
// Usage: node scripts/package-icon.mjs
// (When run under Electron it acts as the render worker; don't call it that way.)
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const resDir = join(root, 'resources')
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]
const PNG_SIZE = 512

if (process.versions.electron && process.type === 'browser') {
  // Not awaited: Electron fires 'ready' only after the ESM entry finishes evaluating,
  // so a top-level await on app.whenReady() would deadlock.
  renderInElectron().catch((err) => {
    console.error(err)
    process.exit(1)
  })
} else {
  runFromNode()
}

function runFromNode() {
  const require = createRequire(import.meta.url)
  const electronExe = require('electron') // path string to electron.exe
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const r = spawnSync(electronExe, [fileURLToPath(import.meta.url)], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000
  })
  if (r.status !== 0) {
    throw new Error(`icon render failed (exit ${r.status}, signal ${r.signal})`)
  }
  const marker = r.stdout.toString('utf8').split('\n').find((l) => l.startsWith('ICONJSON '))
  if (!marker) throw new Error('icon render produced no output')
  /** @type {Record<string,string>} size -> base64 PNG */
  const pngs = JSON.parse(marker.slice('ICONJSON '.length))
  const png512 = Buffer.from(pngs[PNG_SIZE], 'base64')
  writeFileSync(join(resDir, 'icon.png'), png512)
  const ico = buildIco(ICO_SIZES.map((s) => ({ size: s, png: Buffer.from(pngs[s], 'base64') })))
  writeFileSync(join(resDir, 'icon.ico'), ico)
  console.log(`[icon] wrote resources/icon.png (${png512.length} B) and resources/icon.ico (${ico.length} B, ${ICO_SIZES.join('/')})`)
}

/** ICO = ICONDIR(6) + n * ICONDIRENTRY(16) + PNG payloads (Vista+ PNG-in-ICO). */
function buildIco(entries) {
  const header = Buffer.alloc(6 + 16 * entries.length)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(entries.length, 4)
  let offset = header.length
  entries.forEach(({ size, png }, i) => {
    const e = 6 + 16 * i
    header.writeUInt8(size >= 256 ? 0 : size, e) // width (0 = 256)
    header.writeUInt8(size >= 256 ? 0 : size, e + 1) // height
    header.writeUInt8(0, e + 2) // palette colors
    header.writeUInt8(0, e + 3) // reserved
    header.writeUInt16LE(1, e + 4) // color planes
    header.writeUInt16LE(32, e + 6) // bits per pixel
    header.writeUInt32LE(png.length, e + 8)
    header.writeUInt32LE(offset, e + 12)
    offset += png.length
  })
  return Buffer.concat([header, ...entries.map((x) => x.png)])
}

async function renderInElectron() {
  const { app, BrowserWindow } = createRequire(import.meta.url)('electron')
  app.disableHardwareAcceleration()
  await app.whenReady()
  const svg = readFileSync(join(resDir, 'icon.svg'), 'utf8')
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: false } })
  await win.loadURL('data:text/html,<!doctype html><title>icon</title>')
  const sizes = [...ICO_SIZES, PNG_SIZE]
  const result = await win.webContents.executeJavaScript(`(async () => {
    const svg = ${JSON.stringify(svg)};
    const img = new Image();
    img.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
    await img.decode();
    const out = {};
    for (const s of ${JSON.stringify(sizes)}) {
      const c = document.createElement('canvas');
      c.width = s; c.height = s;
      const ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, s, s);
      out[s] = c.toDataURL('image/png').split(',')[1];
    }
    return out;
  })()`)
  process.stdout.write('ICONJSON ' + JSON.stringify(result) + '\n')
  win.destroy()
  app.exit(0)
}
