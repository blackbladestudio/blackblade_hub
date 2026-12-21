const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const activity = require('../dist/main/services/hub-activity');

test('Windows helper sends READY over stdout before Hub authorizes it and quits', {
  skip: process.platform !== 'win32', timeout: 60_000,
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hub handshake '));
  t.after(async () => {
    activity.cancelRestart();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  });
  // Exercise the real Windows spawn and pipe. This stand-in can only report its PID.
  await fs.mkdir(path.join(root, 'tools'));
  await fs.writeFile(path.join(root, 'tools', 'apply-hub-update.ps1'), [
    '[IO.File]::WriteAllText((Join-Path $PWD "helper.pid"), [string]$PID)',
    '[Console]::WriteLine("READY")',
    'for ($i=0; $i -lt 100 -and !(Test-Path proceed); $i++) { Start-Sleep -Milliseconds 50 }',
  ].join('\r\n'));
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
    } : id === './hub-activity' ? activity : require(id),
  });
  let quit = false;
  await api.applyUpdate({ file, status: { updateInfo: { version: '1.0.0', sha256 } } }, 'idle',
    { isVisible: () => false }, true, () => true, () => { quit = true; });
  assert.equal(quit, true);
  const helper = await fs.readFile(path.join(root, 'helper.pid'), 'utf8');
  assert.match(helper, /^\d+$/);
  assert.equal(await fs.readFile(path.join(root, 'proceed'), 'utf8'), helper);
});
