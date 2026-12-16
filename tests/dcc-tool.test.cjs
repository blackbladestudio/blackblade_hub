const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { DCC_TOOLS: [tool] } = require('../dist/types/dcc-tools.js');
const {
  checkDccTool, installDccTool, readInstallation, selectDccRelease,
} = require('../dist/main/services/dcc-tool.js');
const { downloadDccAsset } = require('../dist/main/services/dcc-github.js');

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-dcc-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, '美术工具');
  const maya = path.join(temp, 'Documents', 'maya');
  const paths = { root, maya, temp };
  function write(file, content = '') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  function register(version) {
    const moduleDir = path.join(root, 'Maya', 'ZionTools');
    write(path.join(root, 'Maya', 'VERSION'), version + '\r\n');
    write(path.join(moduleDir, 'scripts', 'ZionInitMenu.py'));
    write(path.join(maya, 'modules', 'ZionTools.mod'),
      '+ ZionTools ' + version + ' ' + moduleDir.replaceAll('\\', '/') + '\r\nscripts: ./scripts\r\n');
  }
  return { paths, register, write };
}

function release(version = '1.3.0') {
  const files = ['ZionDCCTools-Maya-' + version + '-win64.zip', 'ZionDCCTools-Maya-LegacyHH-1.0.1-win64.zip'];
  return {
    tag_name: 'v' + version, draft: false, prerelease: false,
    assets: files.flatMap(name => [name, name + '.sha256']).map((name, i) => ({ id: i + 1, name, size: 100 })),
  };
}

function mockApi(t, fetch) {
  const token = process.env.BLACKBLADE_GITHUB_TOKEN;
  process.env.BLACKBLADE_GITHUB_TOKEN = 'test-token';
  t.after(() => {
    if (token === undefined) delete process.env.BLACKBLADE_GITHUB_TOKEN;
    else process.env.BLACKBLADE_GITHUB_TOKEN = token;
  });
  t.mock.method(global, 'fetch', fetch);
}

test('首次安装包含 LegacyHH，已有资源库时升级仅下载核心包', t => {
  const { paths, register, write } = fixture(t);
  const fresh = selectDccRelease(release(), readInstallation(paths));
  assert.equal(fresh.status.action, 'install');
  assert.equal(fresh.status.includesLegacy, true);
  assert.equal(fresh.status.downloadBytes, 400);
  register('1.2.9');
  write(path.join(paths.root, 'LegacyHH', 'files', 'deploy', 'database.db'));
  const update = selectDccRelease(release('1.10.0'), readInstallation(paths));
  assert.equal(update.status.action, 'update');
  assert.equal(update.status.installedVersion, '1.2.9');
  assert.equal(update.status.downloadBytes, 200);
  assert.ok(update.files.every(file => !file.name.includes('LegacyHH')));
});

test('识别文档目录中的旧库，已是最新版时不重复安装，不提供降级', t => {
  const { paths, register, write } = fixture(t);
  register('1.3.0');
  const plan = () => selectDccRelease(release(), readInstallation(paths)).status;
  assert.equal(plan().action, 'repair');
  write(path.join(paths.maya, 'ZionTools_UserData', 'LegacyHH', 'files', 'deploy', 'database.db'));
  assert.equal(plan().action, null);
  write(path.join(paths.maya, 'modules', 'ZionTools.mod'), '+ ZionTools 1.3.0 C:/other');
  assert.equal(plan().action, 'repair');
  register('1.4.0');
  assert.equal(plan().action, null);
});

test('拒绝草稿、预发布、缺失校验文件、重复或无效附件', t => {
  const local = readInstallation(fixture(t).paths);
  const good = release();
  for (const overrides of [
    { draft: true }, { prerelease: true }, { tag_name: 'v1.3.0-rc1' },
    { assets: good.assets.slice(0, 1) }, { assets: good.assets.slice(0, 3) },
    { assets: good.assets.concat(good.assets[0]) },
    { assets: good.assets.map(a => ({ ...a, id: -1 })) },
  ]) assert.throws(() => selectDccRelease({ ...good, ...overrides }, local));
});

test('私有仓库不可用时保留本机版本，禁止安装', async t => {
  const { paths, register } = fixture(t);
  register('1.1.2');
  mockApi(t, async () => new Response('', { status: 404 }));
  const { status } = await checkDccTool(tool, paths);
  assert.equal(status.installedVersion, '1.1.2');
  assert.equal(status.action, null);
  assert.match(status.error, /仓库权限/);
});

test('下载时仅向 GitHub API 发送凭据，并拒绝校验不符的文件', async t => {
  const { paths } = fixture(t);
  const body = Buffer.from('data');
  const asset = { id: 42, name: 'file.zip', size: 4, digest: 'sha256:' + crypto.createHash('sha256').update(body).digest('hex') };
  let result = body;
  mockApi(t, async (url, options) => {
    if (String(url).startsWith('https://api.github.com/')) {
      assert.equal(options.headers.Authorization, 'Bearer test-token');
      return Response.redirect('https://release-assets.githubusercontent.com/file');
    }
    assert.equal(options.headers, undefined);
    return new Response(result);
  });
  const download = name => downloadDccAsset(tool.repository, asset, path.join(paths.temp, name), () => {});
  await download('ok');
  result = Buffer.from('oops');
  await assert.rejects(download('bad'), /校验失败/);
  result = Buffer.from('x');
  await assert.rejects(download('short'), /校验失败/);
});

test('脚本校验失败时清理临时文件，不执行安装程序', async t => {
  const { paths } = fixture(t);
  const plan = selectDccRelease(release(), readInstallation(paths));
  mockApi(t, async url => {
    assert.match(url, /install_zion_dcc_tools\.ps1\?ref=[0-9a-f]{40}$/);
    return Response.json({ content: Buffer.from('test').toString('base64') });
  });
  await assert.rejects(installDccTool(tool, paths, plan, () => {}), /安装脚本校验失败/);
  assert.deepEqual(fs.readdirSync(paths.temp), []);
});

test('主进程仅安装已查询且明确确认的版本，取消与重复操作无副作用', async () => {
  const handlers = {};
  let confirmed = false;
  let installs = 0;
  const electron = {
    app: { getPath: () => 'unused' },
    BrowserWindow: { fromWebContents: () => ({}) },
    ipcMain: { handle: (name, callback) => { handlers[name] = callback; } },
    dialog: { showMessageBox: async (_window, options) => {
      assert.equal(options.defaultId, options.cancelId);
      return { response: confirmed ? 0 : options.cancelId };
    } },
  };
  const service = {
    checkDccTool: async () => ({ status: { action: 'install', latestVersion: '1.3.0', downloadBytes: 100 } }),
    installDccTool: async () => { installs++; },
  };
  const exports = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../dist/main/ipc/dcc-tool.js'), 'utf8'), {
    exports, process, require: name => {
      if (name === 'electron') return electron;
      if (name === '../services/dcc-tool') return service;
      if (name === '../../types/dcc-tools') return require('../dist/types/dcc-tools.js');
      return require(name);
    },
  });
  exports.registerDccToolHandlers();
  const install = (version = '1.3.0') => handlers['dcc-tool:install']({}, tool.id, version);
  assert.equal((await install()).success, false);
  await assert.rejects(handlers['dcc-tool:status']({}, 'unknown'));
  await handlers['dcc-tool:status']({}, tool.id);
  assert.equal((await install('2.0.0')).success, false);
  assert.equal(await install(), null);
  assert.equal(installs, 0);
  confirmed = true;
  const first = install();
  assert.equal((await install()).success, false);
  assert.equal((await first).success, true);
  assert.equal((await install()).success, false);
  assert.equal(installs, 1);
});
