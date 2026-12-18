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
const {
  checkDccDestination, currentDccDirectory, dccDirectory, relinkLegacy, validateDccDirectory,
} = require('../dist/main/services/dcc-directories.js');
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

function publicRelease(version = '1.10.2') {
  const bytes = Buffer.from('test core');
  const name = 'ZionDCCTools-Maya-' + version + '-win64.zip';
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const manifest = {
    product: 'ZionDCCTools', dcc: 'Maya', distribution: 'release-zip-only',
    sourceCommit: 'a'.repeat(40), version, assets: [{ name, size: bytes.length, sha256 }],
  };
  return { manifest, name, bytes, checksum: sha256 + '  ' + name + '\n' };
}

function mockGithub(t, data) {
  const base = 'https://github.com/blackbladestudio/ZionDCCTools/releases';
  const calls = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    const address = String(url);
    calls.push([address, options.redirect, options.headers]);
    const asset = address.split('/').pop();
    if (address === base + '/latest/download/release.json') {
      return Response.redirect(data.latest || base + '/download/v' + data.manifest.version + '/release.json');
    }
    if (address.startsWith(base + '/download/')) {
      return Response.redirect(data.cdn || 'https://release-assets.githubusercontent.com/' + asset);
    }
    if (asset === 'release.json') return Response.json(data.manifest);
    return new Response(asset.endsWith('.sha256') ? data.checksum : data.bytes);
  });
  return { base, calls };
}

test('自动选择较新的正式版，锁定已确认的核心包，脚本和资源仍使用内网版本', async t => {
  const { paths, register, write } = fixture(t);
  const dist = require('../dist/main/services/dcc-distribution.js');
  let catalog = release();
  t.mock.method(dist, 'getDccRelease', async () => catalog);
  const data = publicRelease();
  const { base, calls } = mockGithub(t, data);
  const fresh = await checkDccTool(tool, paths);
  assert.equal(fresh.studioVersion, '1.3.0');
  assert.equal(fresh.status.latestVersion, '1.10.2');
  assert.equal(fresh.status.downloadBytes, data.bytes.length + 100);
  assert.equal(fresh.files[1], catalog.assets[1]);
  register('1.9.9');
  write(path.join(paths.root, 'LegacyHH', 'files', 'deploy', 'database.db'));
  const update = await checkDccTool(tool, paths);
  assert.equal(update.status.action, 'update');
  assert.deepEqual(update.files, data.manifest.assets);
  data.manifest.version = '1.10.3';
  const output = path.join(paths.temp, 'core');
  await downloadDccAsset(tool, update.status.latestVersion, update.files[0], output, () => {}, 'github');
  assert.deepEqual(fs.readFileSync(output), data.bytes);
  assert.equal(fs.readFileSync(output + '.sha256', 'utf8'), data.checksum);
  assert.deepEqual(calls.slice(-4).filter(c => c[1] === 'manual').map(c => c[0]),
    ['.sha256', ''].map(s => base + '/download/v1.10.2/' + data.name + s));
  assert.ok(calls.every(([url, mode, headers]) => !headers && mode === (url.startsWith(base) ? 'manual' : 'error')));
  data.manifest.version = '1.10.2';
  catalog = release('1.11.0');
  const newer = await checkDccTool(tool, paths);
  assert.equal(newer.status.latestVersion, '1.11.0');
  assert.equal(newer.studioVersion, undefined);
  data.cdn = 'https://example.org/asset';
  catalog = release();
  const fallback = await checkDccTool(tool, paths);
  assert.equal(fallback.status.latestVersion, '1.3.0');
  assert.equal(fallback.status.action, null);
  assert.match(fallback.status.notice, /内网版本/);
  assert.ok(!calls.some(([url]) => url.includes('example.org')));
});

test('拒绝错误仓库、非正式标签、清单与版本不符、混入私有资源或不安全文件名', async t => {
  const { getGithubCore } = require('../dist/main/services/dcc-distribution.js');
  const data = publicRelease();
  const { base, calls } = mockGithub(t, data);
  for (const url of ['https://example.org/download/v1.10.2/release.json',
    base + '/download/v1.10.2-rc1/release.json', base + '/download/v1.10.2/release.json?x']) {
    data.latest = url;
    await assert.rejects(getGithubCore(), /地址无效/);
  }
  assert.equal(calls.length, 3);
  data.latest = base + '/download/v1.10.2/release.json';
  const good = data.manifest;
  const asset = good.assets[0];
  for (const extra of [
    { product: 'other' }, { dcc: 'Blender' }, { prerelease: true }, { draft: true }, { version: '1.10.1' },
    { legacyVersion: '1.0.1' }, { assets: [asset, asset] }, { assets: [{ ...asset, name: '../bad' }] },
    { assets: [{ ...asset, size: 2 ** 30 }] }, { assets: [{ ...asset, sha256: 'bad' }] },
  ]) {
    data.manifest = { ...good, ...extra };
    await assert.rejects(getGithubCore(), /清单无效/);
  }
});

test('校验文件不匹配、同大小篡改、截断或超长时不交给安装脚本', async t => {
  const { paths } = fixture(t);
  const data = publicRelease();
  mockGithub(t, data);
  const original = data.checksum;
  const download = name => downloadDccAsset(tool, data.manifest.version, data.manifest.assets[0],
    path.join(paths.temp, name), () => {}, 'github');
  data.checksum = 'bad';
  await assert.rejects(download('bad-checksum'), /校验失败/);
  data.checksum = original;
  for (const [name, length] of [['tampered', 9], ['short', 8], ['long', 10]]) {
    data.bytes = Buffer.alloc(length);
    await assert.rejects(download(name), /校验失败/);
    assert.equal(fs.existsSync(path.join(paths.temp, name + '.sha256')), false);
  }
  await assert.rejects(downloadDccAsset(tool, '1.3.0', release().assets[1],
    path.join(paths.temp, 'legacy'), () => {}, 'github'), /只允许/);
});

test('不覆盖已注册的 Git 源码目录或工作树', t => {
  const { paths, register, write } = fixture(t);
  register('1.3.0');
  write(path.join(paths.root, '.git'), 'gitdir: other');
  assert.throws(() => checkDccDestination(paths.root, false), /Git 工作区/);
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

test('识别旧目录、Maya 注册位置及修复记录，自定义路径不会重复拼接工具名', t => {
  const { paths, write } = fixture(t);
  const dir = dccDirectory(path.join(paths.temp, 'Studio Hub'), tool);
  const oldDir = path.join(paths.temp, 'LocalAppData', 'BlackBlade', tool.name);
  const custom = path.join(paths.temp, '美术 工具', tool.name);
  const record = path.join(paths.temp, 'last.txt');
  const load = () => currentDccDirectory(tool, paths.maya, record, oldDir, dir);
  assert.equal(load(), dir);
  assert.equal(dccDirectory(custom, tool), custom);
  write(path.join(oldDir, 'Maya', 'VERSION'), '1.3.0');
  assert.equal(load(), oldDir);
  write(record, custom);
  assert.equal(load(), custom);
  write(path.join(paths.maya, 'modules', 'ZionTools.mod'), '+ ZionTools 1.3.0 ' + path.join(dir, 'Maya', 'ZionTools'));
  assert.equal(load(), dir);
});

test('禁止在 Hub 资源目录、旧工具子目录或无关文件上安装', t => {
  const { paths, write } = fixture(t);
  const hub = path.join(paths.temp, 'Hub');
  const target = path.join(hub, tool.name);
  validateDccDirectory(target, hub, paths.root);
  for (const bad of [path.join(hub, 'resources', tool.name), path.join(hub, 'locales', tool.name),
    path.join(paths.root, 'Maya', tool.name), path.join(paths.temp, 'a&b', tool.name)]) {
    assert.throws(() => validateDccDirectory(bad, hub, paths.root));
  }
  for (const name of ['Maya', 'Maya.staging', 'Maya.prev', 'LegacyHH', 'LegacyHH.prev']) {
    const dest = path.join(paths.temp, name, tool.name);
    write(path.join(dest, name, 'keep.txt'), 'personal');
    assert.throws(() => checkDccDestination(dest, true), /其他文件/);
    assert.equal(fs.readFileSync(path.join(dest, name, 'keep.txt'), 'utf8'), 'personal');
  }
});

test('更换目录只更新受管资源库引用，保留用户配置和自定义路径', async t => {
  const { paths, write } = fixture(t);
  const config = path.join(paths.maya, 'ZionTools_UserData', 'hh_framework.json');
  const dir = path.join(paths.temp, 'Custom', 'LegacyHH');
  write(config, JSON.stringify({ root: path.join(paths.root, 'LegacyHH'), custom: true }));
  await relinkLegacy(paths.maya, paths.root, dir);
  assert.deepEqual(JSON.parse(fs.readFileSync(config)), { root: dir.replaceAll('\\', '/'), custom: true });
  await relinkLegacy(paths.maya, paths.root, 'unused');
  assert.equal(JSON.parse(fs.readFileSync(config)).root, dir.replaceAll('\\', '/'));
});

test('主进程锁定已确认的版本与目录，取消、伪造路径与重复操作无副作用', async t => {
  const { paths } = fixture(t);
  const hub = path.join(paths.temp, 'Hub');
  const custom = path.join(paths.temp, '美术 工具');
  const target = path.join(custom, tool.name);
  const defaultDir = path.join(hub, tool.name);
  const handlers = {};
  let confirmed = false;
  let picked;
  let installs = 0;
  const electron = {
    app: { isPackaged: true, getPath: key => key === 'exe' ? path.join(hub, 'Hub.exe') : paths.temp },
    BrowserWindow: { fromWebContents: () => ({}) },
    ipcMain: { handle: (name, callback) => { handlers[name] = callback; } },
    dialog: { showOpenDialog: async () => ({ canceled: !picked, filePaths: picked ? [picked] : [] }),
      showMessageBox: async (_window, options) => {
      assert.equal(options.defaultId, options.cancelId);
      assert.ok(options.detail.includes(target));
      return { response: confirmed ? 0 : options.cancelId };
    } },
  };
  const service = {
    readInstallation,
    checkDccTool: async () => ({ status: { action: 'install', latestVersion: '1.3.0', downloadBytes: 100 } }),
    installDccTool: async (_tool, location) => { assert.equal(location.root, target); installs++; },
  };
  const exports = {};
  const ipc = path.join(__dirname, '../dist/main/ipc/dcc-tool.js');
  const requireIpc = require('node:module').createRequire(ipc);
  vm.runInNewContext(fs.readFileSync(ipc, 'utf8'), {
    exports, process: { env: { LOCALAPPDATA: paths.temp } }, require: name => {
      if (name === 'electron') return electron;
      if (name === '../services/dcc-tool') return service;
      return requireIpc(name);
    },
  });
  exports.registerDccToolHandlers();
  const install = (version = '1.3.0', root = target) => handlers['dcc-tool:install']({}, tool.id, version, root);
  const status = choice => handlers['dcc-tool:status']({}, tool.id, choice);
  assert.equal((await install()).success, false);
  await assert.rejects(handlers['dcc-tool:status']({}, 'unknown'));
  assert.equal((await status()).installDir, defaultDir);
  assert.equal((await status('browse')).installDir, defaultDir);
  picked = custom;
  assert.equal((await status('browse')).installDir, target);
  assert.equal((await status()).installDir, target);
  assert.equal((await status('default')).installDir, defaultDir);
  await status('browse');
  assert.equal((await install('1.3.0', defaultDir)).success, false);
  assert.equal((await install('2.0.0')).success, false);
  assert.equal(await install(), null);
  assert.equal(installs, 0);
  assert.equal(fs.existsSync(path.join(paths.temp, 'dcc-' + tool.id + '.txt')), false);
  confirmed = true;
  const first = install();
  assert.equal((await install()).success, false);
  assert.equal((await first).success, true);
  assert.equal((await install()).success, false);
  assert.equal(installs, 1);
  exports.registerDccToolHandlers();
  assert.equal((await status()).installDir, target);
  assert.equal((await status('default')).installDir, defaultDir);
  assert.equal((await status('current')).installDir, target);
});
