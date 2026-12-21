const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

test('Windows Hub authorizes only the ready worker and it survives Electron exit', {
  skip: process.platform !== 'win32', timeout: 65_000,
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hub handshake '));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const tools = path.join(root, 'tools');
  await fs.mkdir(tools);
  await fs.copyFile(path.join(__dirname, '../tools/start-hub-update.ps1'), path.join(tools, 'start-hub-update.ps1'));
  // Replace only the installer worker. The real launcher must give it an independent lifetime.
  await fs.writeFile(path.join(tools, 'apply-hub-update.ps1'), [
    'param([int]$ParentId,[string]$Exe,[string]$Installer,[string]$Digest,[string]$Version,[string]$Restore)',
    '$ErrorActionPreference = "Stop"',
    '$parent = Get-Process -Id $ParentId',
    '$null = $parent.Handle',
    '[IO.File]::WriteAllText((Join-Path $PWD "ready.tmp"), [string]$PID)',
    'Move-Item ready.tmp ready.pid',
    'if (!$parent.WaitForExit(10000)) { exit 1 }',
    'if ((Get-Content proceed -Raw) -ne [string]$PID) { exit 2 }',
    '[IO.File]::WriteAllText((Join-Path $PWD "done"), $Restore)',
  ].join('\r\n'));
  await promisify(execFile)(require('electron'), [
    '--user-data-dir=' + path.join(root, 'profile'), path.join(__dirname, 'hub-restart-parent.cjs'), root,
  ], { windowsHide: true, timeout: 50_000 });
  const worker = await fs.readFile(path.join(root, 'ready.pid'), 'utf8');
  assert.match(worker, /^\d+$/);
  assert.equal(await fs.readFile(path.join(root, 'proceed'), 'utf8'), worker);
  for (let i = 0; i < 100; i++) {
    if (await fs.readFile(path.join(root, 'done'), 'utf8').catch(() => '') === 'tray') return;
    await sleep(100);
  }
  assert.fail('Worker disappeared when the parent exited');
});
