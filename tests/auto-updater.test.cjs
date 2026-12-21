const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');

const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const installer = Buffer.from('MZ installer fixture');
const digest = createHash('sha256').update(installer).digest('hex');
const release = {
  tag_name: 'v1.9.10', body: 'notes', assets: [{
    name: 'BlackBlade.Hub.Setup.1.9.10.exe', id: 42, size: installer.length, digest: 'sha256:' + digest,
  }],
};

async function load(t, fetch) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-updater-test-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const opened = [];
  const exports = {};
  const code = await fs.readFile(path.join(__dirname, '../dist/main/services/auto-updater.js'), 'utf8');
  vm.runInNewContext(code, {
    exports, fetch, AbortSignal, URL, Error, console, Buffer,
    process: { env: { STUDIO_HUB_GITHUB_TOKEN: 'test-token' } },
    require: id => id === 'electron' ? {
      app: { getVersion: () => '1.9.9', getPath: () => temp },
      shell: { openPath: async file => { opened.push(file); return ''; } },
    } : id === './hub-signing-key.json' ? { publicKey } : require(id),
  });
  return { updater: exports, temp, opened };
}

const base = 'https://github.com/blackbladestudio/blackblade_hub/releases';
const cdn = 'https://release-assets.githubusercontent.com/';
const manifest = { version: '1.9.10', name: release.assets[0].name, size: installer.length, sha256: digest, notes: 'notes' };
manifest.signature = sign(null, Buffer.from(JSON.stringify(['BlackBladeHub/windows-x64', manifest.version,
  manifest.name, manifest.size, digest, manifest.notes])), keys.privateKey).toString('base64');
release.assets.push({ name: 'hub-update.json', id: 43 });

test('uses public links even if the API is rate limited, pins the version, never sends credentials', async t => {
  const requests = [];
  const { updater, opened } = await load(t, async (url, options) => {
    const address = String(url);
    requests.push([address, options.redirect, options.headers]);
    if (address.startsWith('https://api.github.com/')) return new Response(null, { status: 403 });
    if (address === base + '/latest') return Response.redirect(base + '/tag/v1.9.10');
    if (address === cdn + 'manifest') return Response.json(manifest);
    if (address === cdn + 'installer') return new Response(installer);
    return Response.redirect(cdn + (address.endsWith('.json') ? 'manifest' : 'installer'));
  });
  const status = await updater.checkForUpdates();
  assert.equal(status.available, true);
  assert.equal(status.updateInfo.version, '1.9.10');
  const staged = await updater.downloadInstaller(status);
  const pinned = base + '/download/v1.9.10/';
  assert.deepEqual(requests.map(r => r[0]), [
    base + '/latest', pinned + 'hub-update.json', cdn + 'manifest', pinned + manifest.name, cdn + 'installer',
  ]);
  assert.ok(requests.every(([url, mode, headers]) => !headers && mode === (url.startsWith(cdn) ? 'error' : 'manual')));
  assert.deepEqual(await fs.readFile(staged), installer);
});

test('only newer stable tags from this repository can trigger a download', async t => {
  let location;
  const { updater } = await load(t, async () => Response.redirect(location));
  for (const tag of ['1.9.9', '1.9.8']) {
    location = base + '/tag/v' + tag;
    const status = await updater.checkForUpdates();
    assert.equal(status.available, false);
    assert.equal(status.error, undefined);
  }
  for (location of [base + '/tag/v2.0.0-rc1', 'https://example.org/tag/v2.0.0', base + '/tag/v2.0.0?x']) {
    assert.match((await updater.checkForUpdates()).error, /正式版地址无效/);
  }
});

test('invalid, oversized and redirected manifests fail closed, network errors allow retry', async t => {
  let response;
  const { updater } = await load(t, async url => {
    if (!response) throw new TypeError('offline');
    if (url === base + '/latest') return Response.redirect(base + '/tag/v1.9.10');
    return response;
  });
  assert.ok((await updater.checkForUpdates()).error);
  for (const bad of [{ version: '1.9.11' }, { name: 'other.exe' }, { size: 0 }, { size: 1e10 }, { sha256: undefined }]) {
    response = Response.json({ ...manifest, ...bad });
    assert.match((await updater.checkForUpdates()).error, /校验值/);
  }
  response = new Response(Buffer.alloc(65537));
  assert.match((await updater.checkForUpdates()).error, /过大/);
  response = Response.redirect('https://example.org/manifest');
  assert.match((await updater.checkForUpdates()).error, /跳转地址/);
  for (const bad of [{ signature: undefined }, { sha256: 'f'.repeat(64) }, { notes: 'tampered' }]) {
    response = Response.json({ ...manifest, ...bad });
    assert.match((await updater.checkForUpdates()).error, /签名/);
  }
  response = Response.json(manifest);
  assert.equal((await updater.checkForUpdates()).available, true);
});

test('private repository fallback does not forward the API token to the CDN', async t => {
  const requests = [];
  const { updater, opened } = await load(t, async (url, options) => {
    requests.push([String(url), options.headers]);
    if (requests.length === 1) return new Response(null, { status: 404 });
    if (requests.length === 2) return Response.json(release);
    if (requests.length === 3) return Response.json(manifest);
    if (requests.length === 4) return Response.redirect('https://release-assets.githubusercontent.com/installer');
    return new Response(installer);
  });

  const status = await updater.checkForUpdates();
  assert.equal(status.available, true);
  assert.equal(status.updateInfo.version, '1.9.10');
  const staged = await updater.downloadInstaller(status);
  assert.match(requests[0][0], /\/releases\/latest$/);
  assert.equal(requests[0][1], undefined);
  assert.match(requests[3][0], /\/releases\/assets\/42$/);
  assert.equal(requests[1][1].Authorization, 'Bearer test-token');
  assert.equal(requests[2][1].Authorization, 'Bearer test-token');
  assert.equal(requests[4][1], undefined);
  assert.deepEqual(await fs.readFile(staged), installer);
});

test('rejects a same-size corrupted installer and removes the temporary download', async t => {
  const { updater, opened, temp } = await load(t, async () => new Response(Buffer.alloc(installer.length)));
  await assert.rejects(updater.downloadInstaller({
    available: true, updateInfo: updater.parseRelease(release),
  }), /安装包校验失败/);
  assert.deepEqual(opened, []);
  assert.deepEqual(await fs.readdir(path.join(temp, 'hub-updates')), []);
});

test('public downloads reject foreign redirects, truncated and oversized installers', async t => {
  let response;
  const { updater, opened, temp } = await load(t, async url =>
    url === base + '/latest' ? Response.redirect(base + '/tag/v1.9.10')
      : url.endsWith('.json') ? Response.json(manifest) : response);
  const status = await updater.checkForUpdates();
  response = Response.redirect('https://example.org/setup.exe');
  await assert.rejects(updater.downloadInstaller(status), /跳转地址/);
  for (const size of [installer.length - 1, installer.length, installer.length + 1]) {
    response = new Response(Buffer.alloc(size));
    await assert.rejects(updater.downloadInstaller(status), /校验失败|超出/);
  }
  assert.deepEqual(opened, []);
  assert.deepEqual(await fs.readdir(path.join(temp, 'hub-updates')), []);
});

test('IPC binds the checked version to the requesting window and consumes it once', async () => {
  const handlers = {};
  const status = { available: true, updateInfo: manifest };
  let checks = 0, downloads = 0;
  const service = {
    checkForUpdates: async () => { checks++; return status; },
    downloadAndInstall: async info => { assert.equal(info, status); downloads++; },
  };
  const exports = {};
  vm.runInNewContext(await fs.readFile(path.join(__dirname, '../dist/main/ipc/updater.js'), 'utf8'), {
    exports, require: id => id === 'electron' ? {
      ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    } : service,
  });
  exports.registerUpdaterHandlers(service.downloadAndInstall);
  const event = { sender: {} };
  const run = handlers['updater:download-and-install'];
  await handlers['updater:check'](event);
  assert.equal((await run({ sender: {} }, manifest.version)).success, false);
  assert.equal((await run(event, '1.9.11')).success, false);
  assert.equal((await run(event, manifest.version)).success, true);
  assert.equal((await run(event, manifest.version)).success, false);
  assert.equal(checks, 1);
  assert.equal(downloads, 1);
});

test('header button supports offline retry, no update, cancellation and manual installation', async () => {
  const html = await fs.readFile(path.join(__dirname, '../dist/renderer/index.html'), 'utf8');
  assert.match(html, /<div id="update-indicator">\s*<button[^>]+id="btn-check-update"/);
  const code = require('esbuild').buildSync({
    entryPoints: [path.join(__dirname, '../src/renderer/modules/hub-updater.ts')],
    bundle: true, write: false, format: 'cjs',
  }).outputFiles[0].text;
  const mod = { exports: {} }, messages = [], downloads = [];
  const button = { disabled: false, classList: { toggle() {} }, addEventListener: (_, fn) => { button.click = fn; } };
  const label = {};
  let status = { error: 'offline' }, accepted = false;
  vm.runInNewContext(code, {
    exports: mod.exports, module: mod, Error,
    document: { getElementById: id => id === 'btn-check-update' ? button : label },
    window: { studioHub: {
      onHubUpdate: fn => fn({ phase: 'error' }),
      updaterCheck: async () => status,
      updaterDownloadAndInstall: async version => { downloads.push(version); return { success: true }; },
    } },
    alert: text => messages.push(text), confirm: () => accepted,
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  mod.exports.initHubUpdater();
  await tick();
  assert.equal(button.disabled, false);
  assert.match(label.textContent, /重试/);
  assert.deepEqual(messages, []);
  status = { available: false, currentVersion: '1.9.9' };
  button.click();
  await tick();
  assert.match(label.textContent, /检查 Hub 更新/);
  assert.match(messages[0], /最新版本/);
  status = { available: true, updateInfo: manifest };
  button.click();
  await tick();
  assert.match(label.textContent, /1\.9\.10/);
  assert.deepEqual(downloads, []);
  accepted = true;
  button.click();
  button.click();
  await tick();
  assert.deepEqual(downloads, ['1.9.10']);
  assert.equal(button.disabled, false);
});
