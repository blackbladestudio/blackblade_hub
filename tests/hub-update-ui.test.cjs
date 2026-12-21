const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync } = require('esbuild');

const fs = require('node:fs/promises');
const tick = () => new Promise(resolve => setImmediate(resolve));

function header(dialogs = {}) {
  const label = {};
  const button = {
    disabled: false,
    style: {
      setProperty(name, value) { this[name] = value; },
      removeProperty(name) { delete this[name]; },
    },
    classList: { toggle() {} },
    addEventListener(type, fn) { this[type] = fn; },
  };
  let notify;
  const studioHub = { onHubUpdate: fn => { notify = fn; } };
  const api = {};
  const code = buildSync({
    entryPoints: [path.join(__dirname, '../src/renderer/modules/hub-updater.ts')],
    bundle: true, write: false, format: 'cjs',
  }).outputFiles[0].text;
  vm.runInNewContext(code, {
    module: api, window: { studioHub }, ...dialogs,
    document: { getElementById: id => id === 'btn-check-update' ? button : label },
  });
  api.exports.initHubUpdater();
  return { button, label, notify, studioHub };
}

test('header button supports offline retry, no update, cancellation and manual installation', async () => {
  const html = await fs.readFile(path.join(__dirname, '../dist/renderer/index.html'), 'utf8');
  assert.match(html, /<div id="update-indicator">\s*<button[^>]+id="btn-check-update"/);
  assert.doesNotMatch(html, /hub-autoInstall/);
  assert.match(html, /hub-autoDownload/);
  const messages = [], downloads = [];
  let status = { error: 'offline' }, accepted = false;
  const { button, label, notify, studioHub } = header({
    alert: text => messages.push(text),
  });
  studioHub.updaterCheck = async () => status;
  studioHub.updaterDownloadAndInstall = async version => {
    if (!accepted) return { success: false, cancelled: true };
    downloads.push(version);
    return { success: true };
  };
  notify({ phase: 'error' });
  await tick();
  assert.equal(button.disabled, false);
  assert.match(label.textContent, /重试/);
  assert.deepEqual(messages, []);
  status = { available: false, currentVersion: '1.9.9' };
  button.click();
  await tick();
  assert.equal(label.textContent, '已是最新 · v1.9.9');
  assert.match(button.title, /检查 Hub 更新/);
  assert.match(messages[0], /最新版本/);
  status = { available: true, updateInfo: { version: '1.9.10', notes: 'Test update' } };
  notify({ phase: 'ready', version: '1.9.10' });
  button.click();
  await tick();
  assert.equal(label.textContent, '已下载 · 安装 v1.9.10');
  assert.equal(messages.length, 1);
  assert.deepEqual(downloads, []);
  accepted = true;
  button.click();
  button.click();
  await tick();
  assert.deepEqual(downloads, ['1.9.10']);
  assert.equal(button.disabled, false);
});

test('header shows last check, progress and verified status without prompting', () => {
  const { notify, button, label } = header();
  notify({ phase: 'current', version: '2.4.3' });
  assert.match(label.textContent, /已是最新.*v2\.4\.3/);
  assert.match(button.title, /上次检查.*\d/);
  notify({ phase: 'downloading', version: '2.5.0', percent: 67 });
  assert.match(label.textContent, /67%/);
  assert.equal(button.style['--download-progress'], '67%');
  notify({ phase: 'ready', version: '2.5.0' });
  assert.equal(label.textContent, '已下载 · 安装 v2.5.0');
  assert.match(button.title, /点击确认安装/);
  assert.doesNotMatch(button.title, /自动安装|5 分钟/);
  assert.equal(button.style['--download-progress'], undefined);
  notify({ phase: 'error' });
  assert.match(label.textContent, /重试/);
});

test('manual download can show progress while the button prevents repeated clicks', async () => {
  const { button, notify, label, studioHub } = header();
  studioHub.updaterCheck = async () => ({ available: true, updateInfo: { version: '2.5.0' } });
  studioHub.updaterDownloadAndInstall = async version => {
    assert.equal(button.disabled, true);
    notify({ phase: 'downloading', version, percent: 44 });
    assert.match(label.textContent, /44%/);
    return { success: true };
  };
  button.click();
  await tick();
  assert.equal(button.disabled, false);
  assert.match(label.textContent, /已启动/);
});
