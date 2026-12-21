// Disposable Electron parent for hub-restart.test.cjs. No installer or registry access.
const { app } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');

app.whenReady().then(async () => {
  const root = process.argv.at(-1);
  const file = path.join(root, 'fixture.txt');
  await fs.writeFile(file, 'fixture');
  const sha256 = createHash('sha256').update('fixture').digest('hex');
  const api = {};
  const code = await fs.readFile(path.join(__dirname, '../dist/main/services/hub-restart.js'), 'utf8');
  vm.runInNewContext(code, {
    exports: api, setTimeout, clearTimeout, Error,
    process: { pid: process.pid, env: process.env, platform: process.platform, resourcesPath: root },
    require: id => id === 'electron' ? {
      app: { isPackaged: true, getPath: () => path.join(root, 'BlackBladeHub.exe') },
    } : id === './hub-activity' ? require('../dist/main/services/hub-activity') : require(id),
  });
  await api.applyUpdate({ file, status: { updateInfo: { version: '1.0.0', sha256 } } }, 'idle',
    { isVisible: () => false }, true, () => true, () => app.quit());
}).catch(error => { console.error(error); app.exit(1); });
