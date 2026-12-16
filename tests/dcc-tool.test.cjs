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
const { downloadDccAsset } = require('../dist/main/services/dcc-distribution.js');
const source = require('../dist/main/services/dcc-maya.json');
const { minio } = require('../dist/config.default.json');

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
    product: 'ZionDCCTools', dcc: 'Maya', version, legacyVersion: '1.0.1',
    assets: files.map(name => ({ name, size: 100, sha256: 'c'.repeat(64) })),
  };
}

function mockStorage(t, reply) {
  const paths = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, minio.endpoint);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    const prefix = '/' + minio.bucket + '/' + source.prefix + '/';
    assert.ok(target.pathname.startsWith(prefix));
    paths.push(target.pathname.slice(prefix.length));
    return reply();
  });
  return paths;
}

test('首次安装包含 LegacyHH，已有资源库时升级仅下载核心包', t => {
  const { paths, register, write } = fixture(t);
  const fresh = selectDccRelease(release(), readInstallation(paths));
  assert.equal(fresh.status.action, 'install');
  assert.equal(fresh.status.includesLegacy, true);
  assert.equal(fresh.status.downloadBytes, 200);
  register('1.2.9');
  write(path.join(paths.root, 'LegacyHH', 'files', 'deploy', 'database.db'));
  const update = selectDccRelease(release('1.10.0'), readInstallation(paths));
  assert.equal(update.status.action, 'update');
  assert.equal(update.status.installedVersion, '1.2.9');
  assert.equal(update.status.downloadBytes, 100);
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

test('拒绝其他产品、草稿、预发布、缺失资源或摘要、重复或无效附件', t => {
  const local = readInstallation(fixture(t).paths);
  const good = release();
  for (const overrides of [
    { product: 'Other' }, { dcc: 'Blender' }, { draft: true }, { prerelease: true }, { version: '1.3.0-rc1' },
    { legacyVersion: '../1.0.1' }, { assets: good.assets.slice(0, 1) },
    { assets: good.assets.concat(good.assets[0]) },
    { assets: good.assets.map(a => ({ ...a, size: -1 })) },
    { assets: good.assets.map(a => ({ ...a, sha256: undefined })) },
    { assets: good.assets.map(a => ({ ...a, name: '../' + a.name })) },
  ]) assert.throws(() => selectDccRelease({ ...good, ...overrides }, local));
});

test('仅接受受信公钥签发的内网清单，篡改版本或更换签名时禁止安装', async t => {
  const { paths } = fixture(t);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const trusted = source.publicKey;
  t.after(() => { source.publicKey = trusted; });
  const bytes = Buffer.from(JSON.stringify(release()));
  const signature = crypto.sign('sha256', bytes, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  const catalog = { payload: bytes.toString('base64'), signature: signature.toString('base64') };
  const requests = mockStorage(t, () => Response.json(catalog));
  assert.match((await checkDccTool(tool, paths)).status.error, /签名校验失败/);
  source.publicKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  assert.equal((await checkDccTool(tool, paths)).status.action, 'install');
  catalog.payload = Buffer.from(JSON.stringify(release('2.0.0'))).toString('base64');
  const { status } = await checkDccTool(tool, paths);
  assert.equal(status.action, null);
  assert.match(status.error, /签名校验失败/);
  assert.deepEqual(requests, ['latest.json', 'latest.json', 'latest.json']);
});

test('内网离线时保留本机版本，提示连接 VPN，无外网回退', async t => {
  const { paths, register } = fixture(t);
  register('1.1.2');
  const requests = mockStorage(t, () => { throw new TypeError('fetch failed'); });
  const { status } = await checkDccTool(tool, paths);
  assert.equal(status.installedVersion, '1.1.2');
  assert.equal(status.action, null);
  assert.match(status.error, /内网或 VPN/);
  assert.deepEqual(requests, ['latest.json']);
});

test('固定确认时的内网版本，生成离线校验文件并拒绝被替换、截断或超长的包', async t => {
  const { paths } = fixture(t);
  const body = Buffer.from('data');
  const asset = { name: 'file.zip', size: 4, sha256: crypto.createHash('sha256').update(body).digest('hex') };
  let result = body;
  const requests = mockStorage(t, () => new Response(result));
  const download = name => downloadDccAsset(tool, '1.3.0', asset, path.join(paths.temp, name), () => {});
  await download('ok');
  assert.deepEqual(requests, ['v1.3.0/file.zip']);
  assert.equal(fs.readFileSync(path.join(paths.temp, 'ok.sha256'), 'utf8'), asset.sha256 + '  file.zip\n');
  result = Buffer.from('oops');
  await assert.rejects(download('bad'), /校验失败/);
  result = Buffer.from('x');
  await assert.rejects(download('short'), /校验失败/);
  result = Buffer.from('large');
  await assert.rejects(download('long'), /超出预期大小/);
  assert.equal(fs.existsSync(path.join(paths.temp, 'bad.sha256')), false);
});

test('脚本校验失败时清理临时文件，不执行安装程序', async t => {
  const { paths } = fixture(t);
  const plan = selectDccRelease(release(), readInstallation(paths));
  const requests = mockStorage(t, () => new Response('test'));
  await assert.rejects(installDccTool(tool, paths, plan, () => {}), /安装脚本校验失败/);
  assert.deepEqual(requests, ['v1.3.0/install_zion_dcc_tools.ps1']);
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
