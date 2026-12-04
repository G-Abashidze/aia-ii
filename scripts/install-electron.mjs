// Downloads the Electron binary for the installed `electron` package version.
//
// Electron's own lazy installer unzips with an unsigned native addon, which
// Windows Smart App Control / WDAC policies block ("An Application Control policy
// has blocked this file"). This script does the same job with the checksum-verified
// download from @electron/get and the tar.exe that ships with Windows.
//
// Usage: node scripts/install-electron.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const electronDir = path.dirname(require.resolve('electron/package.json'));
const requireFromElectron = createRequire(path.join(electronDir, 'package.json'));
const { version } = require('electron/package.json');

const dist = path.join(electronDir, 'dist');
const exe = path.join(dist, 'electron.exe');
const versionFile = path.join(dist, 'version');
const pathFile = path.join(electronDir, 'path.txt');

function installedVersion() {
  try {
    return fs.readFileSync(versionFile, 'utf8').trim().replace(/^v/, '');
  } catch {
    return null;
  }
}

if (process.platform !== 'win32') {
  console.error('This helper is only needed on Windows; run `npx install-electron` elsewhere.');
  process.exit(1);
}

if (fs.existsSync(exe) && installedVersion() === version) {
  fs.writeFileSync(pathFile, 'electron.exe');
  console.log(`Electron ${version} is already installed.`);
  process.exit(0);
}

const { downloadArtifact } = requireFromElectron('@electron/get');
console.log(`Downloading Electron ${version} (${process.arch})...`);
const zipPath = await downloadArtifact({
  version,
  artifactName: 'electron',
  platform: 'win32',
  arch: process.arch,
  checksums: require(path.join(electronDir, 'checksums.json')),
});

fs.mkdirSync(dist, { recursive: true });
console.log(`Extracting ${zipPath}`);
const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
execFileSync(tar, ['-xf', zipPath, '-C', dist], { stdio: 'inherit' });
fs.writeFileSync(pathFile, 'electron.exe');

if (!fs.existsSync(exe) || installedVersion() !== version) {
  console.error('Extraction finished but electron.exe / version file is missing or mismatched.');
  process.exit(1);
}
console.log(`Electron ${version} installed at ${dist}`);
