const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { crc32 } = require('node:zlib');
const { Readable } = require('node:stream');
const minio = require('../dist/main/services/minio-client');
const mc = require('../dist/main/services/mc-downloader');
const manager = require('../dist/main/services/game-manager');
const patch = require('../dist/main/services/game-patch');

const sha = value => createHash('sha256').update(value).digest('hex');
const prefix = 'ProjectZion/Win64';
const paks = 'ZionGame/Content/Paks';
const config = { bucket: 'builds-client' };
const version = 'VERSION=2.4.10-26605\r\nCL=26605\r\nPLATFORM=Win64\r\nCONFIG=Test\r\n';

// 与流水线一致的 ZIP_STORED 小样本，不依赖 UE、Python 或在线存储。
function storedZip(files) {
  const entries = [], directory = [];
  let offset = 0;
  for (const [name, bytes] of files) {
    const file = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(file.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    entries.push(header, file, bytes);
    directory.push(record, file);
    offset += header.length + file.length + bytes.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...entries, index, end]);
}

function fixture(t, variant = 'Test') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-game-'));
  const dir = path.join(root, variant);
  const live = path.join(dir, paks, 'ZionHubPatch');
  const original = process.env.APPDATA;
  process.env.APPDATA = root;
  t.after(() => {
    if (original === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = original;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  fs.mkdirSync(path.dirname(live), { recursive: true });
  fs.writeFileSync(path.join(dir, 'version.txt'), version.replace('Test', variant));
  fs.writeFileSync(path.join(dir, 'checksums.txt'), 'original');
  fs.writeFileSync(path.join(dir, paks, 'global.utoc'), 'base');
  const build = { version: '2.4.10', variant, installDir: dir };
  manager.saveState({ installed: { [variant]: build }, installBaseDir: root });
  const keys = new Map();
  const folder = `ProjectZion/Patches/Win64/${variant}/2.4.10`;
  const read = key => {
    if (!keys.has(key)) throw Object.assign(new Error(key), { code: 'NoSuchKey' });
    return keys.get(key);
  };
  t.mock.method(minio, 'getObjectStream', async (_, key) => Readable.from([read(key)]));
  t.mock.method(minio, 'ensureClient', () => ({
    statObject: async (bucket, key) => {
      assert.equal(bucket, config.bucket);
      return { size: read(key).length };
    },
  }));
  function publish(n, options = {}) {
    const files = {}, entries = [];
    for (const ext of ['pak', 'sig', 'utoc', 'ucas']) {
      const name = `ZionPatch26605_1_P.${ext}`;
      const bytes = Buffer.from(`${ext}-${n}`);
      entries.push([`${paks}/${name}`, bytes]);
      files[name] = { bytes: bytes.length, sha256: options.badFile ? sha('bad') : sha(bytes) };
    }
    if (options.extra) entries.push(options.extra);
    const zip = storedZip(entries);
    const pointer = { baseCL: 26605, baseVersion: build.version, config: variant, baseChecksumsSha256: sha('original'),
      stream: '//ZionDepot/release/zion_client_release_20261230', targetCL: 26605 + n,
      version: '2.4.10.' + n, zipSha256: sha(zip), ...options.pointer };
    const manifest = Buffer.from(JSON.stringify({ ...pointer, target: pointer.targetCL, coveredCLs: [pointer.targetCL],
      skipped: [], files, ...options.manifest }));
    pointer.manifestSha256 = sha(manifest);
    keys.set(folder + '/latest.json', Buffer.from(JSON.stringify(pointer)));
    keys.set(`${folder}/${pointer.version}/Patch.json`, options.badManifest ? Buffer.from('{}') : manifest);
    keys.set(`${folder}/${pointer.version}/Patch.zip`, options.badZip ? Buffer.alloc(zip.length) : zip);
    return pointer;
  }
  const install = (offer, commit = value => { build.patch = value; }, guard = async () => {}) =>
    patch.installPatch(build, config, prefix, offer.manifestSha256, () => {}, guard, commit);
  return { root, dir, live, build, keys, install, publish };
}

test('发现、安装、跳版更新与离线移除只操作专属目录，保持基包版本', async t => {
  const f = fixture(t);
  const check = () => patch.checkPatch(f.build, config, prefix + '/');
  assert.deepEqual(await check(), { baseVersion: '2.4.10', baseCL: 26605 });
  const first = f.publish(1);
  assert.ok((await check()).latest.size > 0);
  await f.install(first);
  assert.deepEqual(f.build.patch, first);
  assert.equal((await check()).latest, undefined);
  const latest = f.publish(3);
  await f.install(latest);
  assert.equal(fs.readdirSync(f.live).length, 4);
  assert.equal(fs.readFileSync(path.join(f.live, 'ZionPatch26605_1_P.utoc'), 'utf8'), 'utoc-3');
  patch.assertLaunchablePatch(f.build);
  f.publish(2);
  await assert.rejects(check(), /历史冲突/);
  f.keys.clear();
  patch.removePatch(f.build, value => { f.build.patch = value; });
  assert.equal(f.build.patch, undefined);
  assert.equal(fs.existsSync(f.live), false);
  assert.equal(fs.readFileSync(path.join(f.dir, paks, 'global.utoc'), 'utf8'), 'base');
  assert.equal(fs.readFileSync(path.join(f.dir, 'version.txt'), 'utf8'), version);
});

test('以本地配置查询，拒绝混用基包、流、配置及过期的安装请求', async t => {
  const f = fixture(t, 'Development');
  const first = f.publish(1);
  f.publish(2);
  await assert.rejects(f.install(first), /版本已变化/);
  for (const pointer of [
    { config: 'Test' }, { baseCL: 12 }, { baseVersion: '2.4.9' }, { baseChecksumsSha256: sha('other') },
    { stream: '//ZionDepot/mainline/zion-client-mainline' }, { version: '2.4.10.2/other' }, { targetCL: 26605 },
  ]) await assert.rejects(f.install(f.publish(2, { pointer })), /不匹配|无效/);
  await f.install(f.publish(2));
  fs.writeFileSync(path.join(f.dir, 'checksums.txt'), 'changed');
  assert.throws(() => patch.assertLaunchablePatch(f.build), /不匹配/);
  assert.throws(() => manager.checkPatch('Shipping', config, prefix), /不支持/);
});

test('清单、ZIP、单文件或文件集合异常均不得替换旧版，提交失败自动恢复', async t => {
  const f = fixture(t);
  const first = f.publish(1);
  await f.install(first);
  for (const [options, message] of [
    [{ badManifest: true }, /SHA256/], [{ badZip: true }, /ZIP/], [{ badFile: true }, /文件校验/],
    [{ extra: ['ZionGame.exe', Buffer.from('other')] }, /异常文件/],
    [{ manifest: { skipped: [1] } }, /发布记录/],
    [{ manifest: { config: 'Development' } }, /不匹配/],
  ]) await assert.rejects(f.install(f.publish(2, options)), message);
  const second = f.publish(2);
  await assert.rejects(f.install(second, () => { throw new Error('write failed'); }), /write failed/);
  await assert.rejects(f.install(second, undefined, async () => { throw new Error('running'); }), /running/);
  assert.throws(() => patch.removePatch(f.build, () => { throw new Error('save failed'); }), /save failed/);
  assert.deepEqual(f.build.patch, first);
  assert.equal(fs.readFileSync(path.join(f.live, 'ZionPatch26605_1_P.pak'), 'utf8'), 'pak-1');
  assert.deepEqual(fs.readdirSync(f.dir).filter(n => n.startsWith('.hub-')), []);
  fs.writeFileSync(path.join(f.live, 'user.txt'), '');
  assert.throws(() => patch.removePatch(f.build, () => {}), /未知文件/);
  assert.ok(fs.existsSync(path.join(f.live, 'user.txt')));
});

test('下载期间基包被替换或存在手动补丁时拒绝安装', async t => {
  const f = fixture(t);
  const first = f.publish(1);
  const loose = path.join(f.dir, paks, 'ZionPatch26605_1_P.pak');
  fs.writeFileSync(loose, 'manual');
  await assert.rejects(f.install(first), /手动安装/);
  fs.unlinkSync(loose);
  await assert.rejects(f.install(first, undefined, async () => {
    fs.writeFileSync(path.join(f.dir, 'checksums.txt'), 'replaced');
  }), /不匹配/);
  assert.equal(fs.existsSync(f.live), false);
});

test('取消补丁下载不留下半个补丁或影响已安装版本', async t => {
  const f = fixture(t);
  const first = f.publish(1);
  await f.install(first);
  const second = f.publish(2);
  const read = minio.getObjectStream.mock;
  const normal = read.calls.find(c => c.arguments[1].endsWith('Patch.zip')).arguments[1];
  let aborted = false;
  read.mockImplementation(async (_, key) => {
    const data = f.keys.get(key);
    if (!key.endsWith('Patch.zip')) return Readable.from([data]);
    assert.notEqual(key, normal);
    return Readable.from((async function* () {
      yield data.subarray(0, 16);
      await new Promise(resolve => setImmediate(resolve));
      yield data.subarray(16);
    })());
  });
  await assert.rejects(patch.installPatch(f.build, config, prefix, second.manifestSha256,
    () => { aborted = mc.abortMirror(); }, async () => {}, () => assert.fail('unexpected commit')));
  assert.ok(aborted);
  assert.deepEqual(f.build.patch, first);
  assert.deepEqual(fs.readdirSync(f.dir).filter(n => n.startsWith('.hub-')), []);
});

test('启动、卸载和整包同步与补丁互斥，整包写入前撤下补丁和状态', async t => {
  const f = fixture(t);
  const first = f.publish(1);
  const download = manager.updatePatch('Test', config, prefix, first.manifestSha256, null);
  assert.throws(() => manager.launchBuild('Test'), /正在修改/);
  assert.throws(() => manager.uninstallBuild('Test'), /正在修改/);
  await assert.rejects(manager.updatePatch('Test', config, prefix, first.manifestSha256, null), /正在修改/);
  await download;
  assert.deepEqual(manager.loadState().installed.Test.patch, first);
  const build = { variant: 'Test', version: '2.4.11', isDirectory: true, objectKey: prefix + '/Test/2.4.11/' };
  const launcher = { installDir: f.root };
  t.mock.method(mc, 'mcListObjects', async () => []);
  await assert.rejects(manager.installBuild(build, config, launcher, null), /远端整包为空/);
  assert.ok(fs.existsSync(f.live));
  mc.mcListObjects.mock.mockImplementation(async () => [{ key: build.objectKey + 'version.txt', size: 15 }]);
  t.mock.method(mc, 'mcMirror', async () => { throw new Error('mirror interrupted'); });
  await assert.rejects(manager.syncBuild(build, config, launcher, null), /mirror interrupted/);
  assert.equal(fs.existsSync(f.live), false);
  assert.equal(manager.loadState().installed.Test.patch, undefined);
});
