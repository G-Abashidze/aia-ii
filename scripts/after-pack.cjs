// electron-builder afterPack hook: drop Electron's default_app.asar (the stock "drop an app
// here" app), which electronDist copies along but the packaged app never uses.
const fs = require('node:fs')
const path = require('node:path')

exports.default = async function afterPack(context) {
  const f = path.join(context.appOutDir, 'resources', 'default_app.asar')
  if (fs.existsSync(f)) fs.rmSync(f, { force: true })
}
