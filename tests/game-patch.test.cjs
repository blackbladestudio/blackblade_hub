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
const baseIndex = paks + '/pakchunk0-Windows.utoc';
const baseChecksums = sha('base') + '  ' + paks + '/global.utoc\n' + sha('toc') + '  ' + baseIndex + '\n';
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

function assertInstalled(installed, pointer) {
  const { files, installId, ...remote } = installed;
  assert.deepEqual(remote, pointer);
  assert.equal(Object.keys(files).length, 4);
  assert.match(installId, /^[a-f0-9-]{36}$/);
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
  fs.writeFileSync(path.join(dir, 'checksums.txt'), baseChecksums);
  fs.writeFileSync(path.join(dir, baseIndex), 'toc');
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
    const pointer = { baseCL: 26605, baseVersion: build.version, config: variant, baseChecksumsSha256: sha(baseChecksums),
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
  assertInstalled(f.build.patch, first);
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
  assertInstalled(f.build.patch, first);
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
  assertInstalled(f.build.patch, first);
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
  assertInstalled(manager.loadState().installed.Test.patch, first);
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

function remoteBase(f, t) {
  const objectKey = prefix + '/Test/2.4.10/';
  const build = { variant: 'Test', version: '2.4.10', isDirectory: true, objectKey, exeRelativePath: 'ZionGame.exe' };
  const launcher = { installDir: f.root, prefix };
  const toc = paks + '/global.utoc';
  const checksums = baseChecksums;
  const data = { 'version.txt': version, 'checksums.txt': checksums, [toc]: 'base', [baseIndex]: 'toc', 'ZionGame.exe': 'game' };
  fs.writeFileSync(path.join(f.dir, 'ZionGame.exe'), 'game');
  const objects = Object.entries(data).map(([key, text]) => {
    f.keys.set(objectKey + key, Buffer.from(text));
    return { key, size: Buffer.byteLength(text) };
  });
  t.mock.method(minio, 'getBuilds', async () => ({ builds: [build] }));
  t.mock.method(mc, 'mcListObjects', async () => objects);
  return { build, launcher, toc, checksums };
}

test('同步中断后禁止启动和重装补丁，重试按远端摘要修复同大小混版文件', async t => {
  const f = fixture(t);
  const { build, launcher, toc, checksums } = remoteBase(f, t);
  const first = f.publish(1);
  await f.install(first);
  manager.saveState({ installed: { Test: f.build }, installBaseDir: f.root });
  const file = path.join(f.dir, toc);
  t.mock.method(mc, 'mcMirror', async () => {
    fs.writeFileSync(file, 'next');
    throw new Error('interrupted');
  });
  const sync = () => manager.syncBuild(build, config, launcher, null);
  await assert.rejects(sync(), /interrupted/);
  assert.equal(manager.loadState().installed.Test.syncIncomplete, true);
  assert.throws(() => manager.launchBuild('Test'), /整包同步未完成/);
  await assert.rejects(manager.checkPatch('Test', config, prefix), /整包同步未完成/);
  await assert.rejects(manager.updatePatch('Test', config, prefix, first.manifestSha256, null), /整包同步未完成/);
  const check = await manager.checkForUpdates(config, launcher);
  assert.ok(check.find(v => v.variant === 'Test').needsSync);
  mc.mcMirror.mock.mockImplementation(async () => {});
  t.mock.method(minio, 'getPartialObjectStream', async (_, key, start, size) => {
    assert.equal(key, build.objectKey + toc);
    return Readable.from([f.keys.get(key).subarray(start, start + size)]);
  });
  const indexKey = build.objectKey + 'checksums.txt';
  f.keys.set(indexKey, Buffer.from(checksums.replace('global.utoc', 'absent.utoc')));
  await assert.rejects(sync(), /整包清单与文件不符/);
  assert.equal(manager.loadState().installed.Test.syncIncomplete, true);
  f.keys.set(indexKey, Buffer.from(checksums));
  await sync();
  assert.equal(fs.readFileSync(file, 'utf8'), 'base');
  assert.equal(fs.readFileSync(path.join(f.dir, 'checksums.txt'), 'utf8'), checksums);
  assert.equal(manager.loadState().installed.Test.syncIncomplete, undefined);
  assert.equal(manager.loadState().installed.Test.patch, undefined);
});

test('同版本缺件、截断、旧记录能修复，同大小损坏由文件校验发现并阻止启动', async t => {
  const f = fixture(t);
  const { launcher } = remoteBase(f, t);
  const first = f.publish(1);
  const file = path.join(f.live, 'ZionPatch26605_1_P.ucas');
  const check = () => patch.checkPatch(f.build, config, prefix);
  await f.install(first);
  for (const breakFile of [
    () => fs.truncateSync(file, 0), () => fs.unlinkSync(file), () => { delete f.build.patch.files; },
    () => fs.rmSync(f.live, {recursive: true}),
  ]) {
    breakFile();
    assert.throws(() => patch.assertLaunchablePatch(f.build), /修复/);
    assert.equal((await check()).repair, true);
    assert.equal((await check()).latest.version, first.version);
    await f.install(first);
    await patch.verifyPatch(f.build);
  }
  fs.writeFileSync(file, 'ucas-X');
  manager.saveState({ installed: { Test: f.build }, installBaseDir: f.root });
  const result = await manager.forceCheckUpdates(config, launcher, { variant: 'Test' });
  assert.match(result.find(it => it.variant === 'Test').patchError, /ucas/);
  assert.throws(() => manager.launchBuild('Test'), /修复/);
  await manager.updatePatch('Test', config, prefix, first.manifestSha256, null);
  await patch.verifyPatch(manager.loadState().installed.Test);
  assert.equal(fs.readFileSync(file, 'utf8'), 'ucas-1');
});

test('递归检查手动补丁，移除 Hub 补丁保留其他目录并报告冲突路径', async t => {
  const f = fixture(t);
  await f.install(f.publish(1));
  const manual = path.join(path.dirname(f.live), 'Old', 'Bak');
  fs.cpSync(f.live, manual, { recursive: true });
  await assert.rejects(f.install(f.publish(2)), /手动安装.*Old.*Bak/);
  assert.throws(() => patch.assertLaunchablePatch(f.build), /手动安装/);
  patch.removePatch(f.build, value => { f.build.patch = value; });
  assert.equal(fs.readdirSync(manual).length, 4);
  assert.throws(() => patch.assertLaunchablePatch(f.build), /手动安装/);
  assert.equal(fs.existsSync(f.live), false);
});

test('启动检查发现补丁时不触发整包更新', async t => {
  const f = fixture(t);
  const { launcher } = remoteBase(f, t);
  const ptr = f.publish(1);
  const results = await manager.checkForUpdates(config, launcher);
  const item = results.find(it => it.variant === 'Test');
  assert.equal(item.needsSync, false);
  assert.equal(item.patchVersion, ptr.version);
});

test('子进程在首次安装、替换及移除的提交前后退出，重新读取状态自动恢复', async t => {
  const f = fixture(t);
  const file = path.join(f.live, 'ZionPatch26605_1_P.pak');
  function interrupt(ptr, committed, stopAfterOld = false, stopDuringRecovery = false) {
    const child = require('node:child_process').spawnSync(process.execPath, ['-'], { windowsHide: true,
      input: "const patch=require('./dist/main/services/game-patch');const manager=require('./dist/main/services/game-manager');" +
        "const minio=require('./dist/main/services/minio-client');const fs=require('node:fs');" +
        "const keys=new Map(" + JSON.stringify([...f.keys].map(([k, b]) => [k, b.toString('base64')])) + ");" +
        "const get=k=>Buffer.from(keys.get(k),'base64');minio.getObjectStream=async(_,k)=>require('node:stream').Readable.from([get(k)]);" +
        "minio.ensureClient=()=>({statObject:async(_,k)=>({size:get(k).length})});" +
        "const state=manager.loadState(),build=state.installed.Test;" +
        (stopAfterOld ? "const rename=fs.renameSync;fs.renameSync=(a,b)=>{rename(a,b);if(b.endsWith('old'))process.exit(71)};" : "") +
        "const commit=p=>{" + (committed ? "build.patch=p;manager.saveState(state);" : "") + "process.exit(71)};" +
        (ptr ? "patch.installPatch(build,{},'ProjectZion/Win64','" + ptr.manifestSha256 + "',()=>{},async()=>{},commit);"
          : "patch.removePatch(build,commit);"), encoding: 'utf8' });
    assert.equal(child.status, 71, child.stderr);
    assert.ok(fs.existsSync(path.join(f.dir, '.hub-patch-swap')));
    if (stopDuringRecovery) {
      const rename = fs.renameSync;
      const hook = t.mock.method(fs, 'renameSync', (a, b) => {
        rename(a, b);
        if (b.endsWith('next')) throw new Error('recovery interrupted');
      });
      assert.throws(() => patch.recoverSwap(f.build), /recovery interrupted/);
      hook.mock.restore();
      assert.ok(!fs.existsSync(f.live));
    }
    const recovered = manager.loadState().installed.Test;
    assert.deepEqual(fs.readdirSync(f.dir).filter(name => name.startsWith('.hub-')), []);
    patch.assertLaunchablePatch(recovered);
    return recovered.patch?.version;
  }
  const first = f.publish(1);
  assert.equal(interrupt(first, false), undefined);
  assert.equal(fs.existsSync(file), false);
  assert.equal(interrupt(first, true), first.version);
  const next = f.publish(2);
  assert.equal(interrupt(next, false, true), first.version);
  f.build.patch = manager.loadState().installed.Test.patch;
  assert.equal(interrupt(next, false, false, true), first.version);
  assert.equal(fs.readFileSync(file, 'utf8'), 'pak-1');
  assert.equal(interrupt(next, true), next.version);
  assert.equal(interrupt(null, false), next.version);
  assert.equal(fs.readFileSync(file, 'utf8'), 'pak-2');
  assert.equal(interrupt(null, true), undefined);
  assert.equal(fs.existsSync(file), false);
});

test('真实容器摘要与清单不匹配时拒绝补丁，手动冲突不会误标补丁损坏', async t => {
  const f = fixture(t);
  const { launcher } = remoteBase(f, t);
  const ptr = f.publish(1);
  fs.writeFileSync(path.join(f.dir, baseIndex), 'bad');
  await assert.rejects(f.install(ptr), /基包索引/);
  assert.ok(!fs.existsSync(f.live));
  fs.writeFileSync(path.join(f.dir, baseIndex), 'toc');
  await f.install(ptr);
  manager.saveState({ installed: { Test: f.build }, installBaseDir: f.root });
  for (const folder of ['ZionGame/Saved/Paks', 'Engine/Content/Paks']) {
    const manual = path.join(f.dir, folder, 'nested');
    fs.mkdirSync(manual, { recursive: true });
    const file = path.join(manual, 'ZionPatch26605_1_P.pak');
    fs.writeFileSync(file, 'manual');
    const result = await manager.forceCheckUpdates(config, launcher, {variant: 'Test'});
    assert.match(result.find(it => it.variant === 'Test').patchError, /手动安装/);
    fs.unlinkSync(file);
    patch.assertLaunchablePatch(manager.loadState().installed.Test);
  }
});

test('整包同步遇到未知文件时保留补丁和原状态，Paks 整体缺失仍允许撤销记录', async t => {
  const f = fixture(t);
  const { build, launcher } = remoteBase(f, t);
  const ptr = f.publish(1);
  await f.install(ptr);
  manager.saveState({ installed: { Test: f.build }, installBaseDir: f.root });
  const unknown = path.join(f.live, 'user.txt');
  fs.writeFileSync(unknown, 'test');
  await assert.rejects(manager.syncBuild(build, config, launcher, null), /未知文件/);
  const saved = manager.loadState().installed.Test;
  assert.equal(saved.syncIncomplete, undefined);
  assertInstalled(saved.patch, ptr);
  assert.equal(fs.readFileSync(unknown, 'utf8'), 'test');
  fs.renameSync(path.dirname(f.live), path.join(f.root, 'moved'));
  await manager.removePatch('Test', ptr.manifestSha256);
  assert.equal(manager.loadState().installed.Test.patch, undefined);
});
