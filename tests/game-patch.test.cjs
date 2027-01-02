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

// 使用一次性验收密钥，不在仓库内保存任何可签名的密钥。
function signedFixture(t) {
  const f = fixture(t);
  const crypto = require('node:crypto');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const key = require('../dist/main/services/game-patch-key.json');
  const original = key.publicKey;
  key.publicKey = Buffer.concat([Buffer.from('4543533120000000','hex'), ...[jwk.x,jwk.y].map(s=>Buffer.from(s,'base64url'))]).toString('base64');
  t.after(() => { key.publicKey = original; });
  const folder = 'ProjectZion/PatchesV2/Win64/Test/2.4.10/';
  const paths = {
    AngelScript: 'ZionGame/Script/UI/View.as',
    Lua: 'ZionGame/Saved/PersistentDownloadDir/Content/Script/UI/View.lua',
    Win64: 'ZionGame/Binaries/Win64/ZionGame-Win64-Test.exe',
  };
  const base = name => paths[name].replace('Saved/PersistentDownloadDir/', '');
  const file = name => path.join(f.dir, paths[name]);
  let sums = baseChecksums;
  for (const name in paths) {
    const original = 'original-' + name;
    sums += sha(original) + '  ' + base(name) + '\n';
    fs.mkdirSync(path.dirname(path.join(f.dir, base(name))), {recursive:true});
    fs.writeFileSync(path.join(f.dir, base(name)), original);
    f.keys.set(prefix + '/Test/2.4.10/' + base(name), Buffer.from(original));
  }
  fs.writeFileSync(path.join(f.dir, 'checksums.txt'), sums);
  const legacy = () => f.publish(1,{pointer:{baseChecksumsSha256:sha(sums)}});
  const latest = folder + 'latest.json';
  function publish(n, names = Object.keys(paths), mutate = () => {}) {
    const version = '2.4.10.' + n, targetCL = 26605+n;
    const components = names.map(name => {
      const entries = name === 'Content' ? ['pak','sig','utoc','ucas'].map(ext =>
        [paks+'/ZionHubPatch/ZionPatch26605_1_P.'+ext,Buffer.from(ext+'-1')]) :
        [[paths[name],Buffer.from(name + '-' + n)]];
      const zip = storedZip(entries);
      f.keys.set(folder + version + '/' + name + '.zip', zip);
      return { name, bytes:zip.length, sha256:sha(zip), files:Object.fromEntries(entries.map(([key,data])=>
        [key,{bytes:data.length,sha256:sha(data),baseSha256:name==='Content'?null:sha('original-'+name)}])) };
    });
    const data = {schema:2,baseVersion:'2.4.10',baseCL:26605,baseChecksumsSha256:sha(sums),version,config:'Test',
      compatibility:'client-only',platform:'Win64',stream:'//ZionDepot/release/zion_client_release_20261230',
      components,targetCL,target:targetCL,skipped:[],coveredCLs:[targetCL]};
    mutate(data);
    const manifest = Buffer.from(JSON.stringify(data)), manifestSha256 = sha(manifest);
    const signature = crypto.sign('sha256',Buffer.from('ZionPatchV2:'+manifestSha256),
      {key:privateKey,dsaEncoding:'ieee-p1363'}).toString('base64');
    const pointer = {schema:2,version,manifestSha256,signature};
    f.keys.set(latest, Buffer.from(JSON.stringify(pointer)));
    f.keys.set(folder+version+'/Patch.json', manifest);
    return pointer;
  }
  return {...f, latest, legacy, file, publish, check:()=>patch.checkPatch(f.build,config,prefix),
    remove:()=>patch.removePatch(f.build,()=>{f.build.patch=undefined})};
}

test('签名版从旧四件套迁移，复用资源，累计升级撤下旧文件，离线移除恢复原程序', async t => {
  const f = signedFixture(t);
  await f.install(f.legacy());
  const v2 = f.publish(2,['Content','AngelScript','Lua','Win64']);
  const content = [...f.keys.keys()].find(k=>k.endsWith('/Content.zip'));
  f.keys.delete(content);
  await f.install(v2);
  await patch.verifyPatch(f.build);
  assert.equal(fs.readFileSync(f.file('Win64'),'utf8'),'Win64-2');
  assert.equal((await f.check()).latest,undefined);
  await f.install(f.publish(3,['AngelScript']));
  assert.equal(fs.readFileSync(f.file('Win64'),'utf8'),'original-Win64');
  assert.equal(fs.existsSync(f.file('Lua')),false);
  assert.equal(fs.existsSync(f.live),false);
  f.remove();
  assert.equal(fs.readFileSync(f.file('AngelScript'),'utf8'),'original-AngelScript');
  assert.equal(fs.existsSync(path.join(f.dir,'.hub-patch-swap')),false);
  f.keys.delete(f.latest);
  await assert.rejects(f.check(),/拒绝降级/);
});

test('零下载签名撤回能移除 V1 或混合 V2 的全部覆盖，撤回后仍可更新', async t => {
  const f = signedFixture(t);
  await f.install(f.legacy());
  for (const n of [2, 4]) {
    const ptr = f.publish(n, []);
    assert.equal((await f.check()).latest.size, 0);
    await f.install(ptr);
    patch.assertLaunchablePatch(f.build);
    assert.equal(fs.existsSync(f.live), false);
    assert.equal(fs.existsSync(f.file('Lua')), false);
    assert.equal(fs.readFileSync(f.file('Win64'), 'utf8'), 'original-Win64');
    assert.equal(fs.readFileSync(f.file('AngelScript'), 'utf8'), 'original-AngelScript');
    if (n === 2) await f.install(f.publish(3, ['AngelScript','Content','Lua','Win64']));
  }
  f.remove();
  patch.assertLaunchablePatch(f.build);
});

test('签名、基包、路径、回放均严格校验，不能回退到旧协议', async t => {
  const f = signedFixture(t);
  f.legacy();
  const ptr = f.publish(2);
  f.keys.set(f.latest,Buffer.from(JSON.stringify({...ptr,signature:'AA=='})));
  await assert.rejects(f.check(),/签名/);
  f.publish(2,['AngelScript'],d=>{d.config='Development'});
  await assert.rejects(f.check());
  f.publish(2,['Win64'],d=>{d.components[0].files={'ZionGame/Script/../bad.exe':{}}});
  await assert.rejects(f.check());
  f.publish(3);
  await f.check();
  f.publish(2);
  await assert.rejects(f.check(),/回退/);
  f.keys.delete(f.latest);
  await assert.rejects(f.check(),/拒绝降级/);
});

test('同大小损坏会阻止启动，只重取损坏组件，恢复缺失备份',async t=>{
  const f=signedFixture(t);
  const ptr=f.publish(2);
  await f.install(ptr);
  fs.writeFileSync(f.file('Win64'),'Win64-X');
  assert.throws(()=>patch.assertLaunchablePatch(f.build),/校验失败/);
  fs.unlinkSync(path.join(f.dir,'.hub-patch-swap',sha('original-Win64')));
  const status=await f.check();
  const zip=[...f.keys.entries()].find(([k])=>k.endsWith('Win64.zip'))[1];
  assert.equal(status.latest.size,zip.length);
  assert.ok(status.repair);
  await f.install(ptr);
  await patch.verifyPatch(f.build);
  f.remove();
  assert.equal(fs.readFileSync(f.file('Win64'),'utf8'),'original-Win64');
});

test('替换中断与提交失败可回滚，提交后清理中断可重试',async t=>{
  const f=signedFixture(t);
  await f.install(f.publish(2));
  const next=f.publish(3);
  const rename=fs.renameSync;
  const hook=t.mock.method(fs,'renameSync',(a,b)=>{
    if(b===f.file('Win64') && a.endsWith('next2')) throw Error('busy');
    rename(a,b);
  });
  await assert.rejects(f.install(next),/busy/);
  hook.mock.restore();
  await patch.verifyPatch(f.build);
  await assert.rejects(f.install(next,()=>{throw Error('commit failed')}),/commit failed/);
  await patch.verifyPatch(f.build);
  const cleanup=t.mock.method(fs,'renameSync',(a,b)=>{
    if(path.basename(b).startsWith('.hub-retired-'))throw Error('cleanup');
    rename(a,b);
  });
  await assert.rejects(f.install(next),/cleanup/);
  cleanup.mock.restore();
  assert.throws(()=>patch.assertLaunchablePatch(f.build),/事务/);
  patch.recoverSwap(f.build);
  patch.recoverSwap(f.build);
  await patch.verifyPatch(f.build);
  assert.equal(f.build.patch.version,'2.4.10.3');
});

test('拒绝磁盘不足、下载损坏、下载时变版与用户已有覆盖',async t=>{
  const f=signedFixture(t);
  const ptr=f.publish(2);
  const disk=t.mock.method(fs,'statfsSync',()=>({bavail:0,bsize:1}));
  await assert.rejects(f.install(ptr),/空间不足/);
  disk.mock.restore();
  const k=[...f.keys.keys()].find(k=>k.endsWith('/Lua.zip'));
  const bytes=f.keys.get(k);
  f.keys.set(k,Buffer.alloc(bytes.length));
  await assert.rejects(f.install(ptr),/组件校验/);
  f.keys.set(k,bytes);
  const mock=minio.getObjectStream.mock;
  mock.mockImplementation(async(_,key)=>{
    if(key===k)f.publish(3);
    return Readable.from([f.keys.get(key)]);
  });
  await assert.rejects(f.install(ptr),/版本已变化/);
  fs.mkdirSync(path.dirname(f.file('Lua')),{recursive:true});
  fs.writeFileSync(f.file('Lua'),'local');
  await assert.rejects(f.install(f.publish(3)),/冲突/);
  assert.equal(fs.readFileSync(f.file('Lua'),'utf8'),'local');
  assert.equal(fs.readFileSync(f.file('AngelScript'),'utf8'),'original-AngelScript');
});

test('进程在切换脚本后或状态提交后退出，下次启动保持同一个完整版本', async t => {
  const f = signedFixture(t);
  await f.install(f.publish(2));
  const pub = require('../dist/main/services/game-patch-key.json').publicKey;
  const run = committed => {
    manager.saveState({ installed: { Test: f.build }, installBaseDir: f.root });
    const child = require('node:child_process').spawnSync(process.execPath, ['-'], { windowsHide: true, encoding: 'utf8',
      input: "const fs=require('node:fs'),manager=require('./dist/main/services/game-manager');" +
        "require('./dist/main/services/game-patch-key.json').publicKey=" + JSON.stringify(pub) + ";" +
        "const patch=require('./dist/main/services/game-patch'),state=manager.loadState(),build=state.installed.Test;" +
        "const rename=fs.renameSync;fs.renameSync=(a,b)=>{rename(a,b);" +
        (committed ? "" : "if(b.endsWith('View.as'))process.exit(73);") + "};" +
        "patch.removePatch(build,()=>{delete build.patch;manager.saveState(state);process.exit(73)});" });
    assert.equal(child.status,73,child.stderr);
    const restored = manager.loadState().installed.Test;
    patch.assertLaunchablePatch(restored);
    assert.equal(fs.readFileSync(f.file('AngelScript'),'utf8'),committed?'original-AngelScript':'AngelScript-2');
    assert.equal(fs.readFileSync(f.file('Win64'),'utf8'),committed?'original-Win64':'Win64-2');
    assert.equal(fs.existsSync(f.file('Lua')),!committed);
  };
  run(false);
  run(true);
});

test('整包校验使用原件视图，开始同步先恢复脚本、主程序并撤下持久覆盖', async t => {
  const f = signedFixture(t);
  const {build,launcher} = remoteBase(f,t);
  const sums = fs.readFileSync(path.join(f.dir,'checksums.txt'));
  f.keys.set(build.objectKey+'checksums.txt',sums);
  mc.mcListObjects.mock.mockImplementation(async()=>[...f.keys.entries()].filter(([k])=>k.startsWith(build.objectKey))
    .map(([k,bytes])=>({key:k,size:bytes.length})));
  await f.install(f.publish(2));
  manager.saveState({installed:{Test:f.build},installBaseDir:f.root});
  const [item] = await manager.forceCheckUpdates(config,launcher,{variant:'Test'});
  assert.equal(item.needsSync,false);
  assert.equal(item.patchError,undefined);
  t.mock.method(mc,'mcMirror',async()=>{
    assert.equal(fs.readFileSync(f.file('Win64'),'utf8'),'original-Win64');
    assert.equal(fs.readFileSync(f.file('AngelScript'),'utf8'),'original-AngelScript');
    assert.equal(fs.existsSync(f.file('Lua')),false);
    throw Error('after restore');
  });
  await assert.rejects(manager.syncBuild(build,config,launcher,null),/after restore/);
  const installed=manager.loadState().installed.Test;
  assert.equal(installed.patch,undefined);
  assert.equal(installed.syncIncomplete,true);
});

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
    if (!data) throw Object.assign(Error(key), {code:'NoSuchKey'});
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

test('未登记的 Lua 即使不在目标组件中也阻止检查、安装、启动及整包清理', async t => {
  const f = signedFixture(t);
  const { build, launcher } = remoteBase(f, t);
  const ptr = f.publish(2, ['AngelScript']);
  const stray = f.file('Lua');
  fs.mkdirSync(path.dirname(stray), { recursive: true });
  fs.writeFileSync(stray, 'manual');
  await assert.rejects(f.check(), /Lua 覆盖冲突.*View.lua/);
  await assert.rejects(f.install(ptr), /Lua 覆盖冲突/);
  assert.throws(() => patch.assertLaunchablePatch(f.build), /Lua 覆盖冲突/);
  fs.renameSync(stray, path.join(f.root, 'saved.lua'));
  await f.install(ptr);
  manager.saveState({ installed: { Test: f.build }, installBaseDir: f.root });
  fs.writeFileSync(stray, 'manual');
  assert.throws(() => patch.assertLaunchablePatch(f.build), /Lua 覆盖冲突/);
  await assert.rejects(manager.syncBuild(build, config, launcher, null), /Lua 覆盖冲突/);
  assert.equal(fs.readFileSync(stray, 'utf8'), 'manual');
  assert.equal(manager.loadState().installed.Test.patch.version, '2.4.10.2');
});

for (const damage of ['checksums.txt', 'version.txt', paks, '.hub-patch-swap', '.hub-patch-swap/v2']) {
  test('签名补丁损坏可通过整包校验恢复并保留存档 ' + damage, async t => {
    const f = signedFixture(t);
    const { build, launcher } = remoteBase(f, t);
    const prefix = build.objectKey;
    const sums = fs.readFileSync(path.join(f.dir, 'checksums.txt'));
    const objects = () => [...f.keys].filter(([k]) => k.startsWith(prefix))
      .map(([key, data]) => ({ key, size: data.length }));
    mc.mcListObjects.mock.mockImplementation(async () => objects());
    await f.install(f.publish(2, ['Content','AngelScript','Win64','Lua']));
    manager.saveState({ installed: { Test: f.build }, installBaseDir: f.root });
    const save = path.join(f.dir, 'ZionGame/Saved/SaveGames/player.sav');
    fs.mkdirSync(path.dirname(save), { recursive: true });
    fs.writeFileSync(save, 'progress');
    fs.renameSync(path.join(f.dir, damage), path.join(f.root, 'damaged'));
    assert.throws(() => patch.assertLaunchablePatch(f.build));
    const sync = () => manager.syncBuild(build, config, launcher, null);
    // 同名基包已替换时不得改写本地安装记录。
    if (damage === 'checksums.txt') {
      await assert.rejects(sync(), /校验清单不匹配/);
      assert.equal(manager.loadState().installed.Test.syncIncomplete, undefined);
      assert.equal(fs.readFileSync(f.file('Win64'), 'utf8'), 'Win64-2');
    }
    f.keys.set(prefix + 'checksums.txt', sums);
    if (damage === '.hub-patch-swap') {
      const key = prefix + 'ZionGame/Script/UI/View.as';
      const original = f.keys.get(key);
      f.keys.set(key, Buffer.from('other'));
      await assert.rejects(sync(), /基包原件已变化/);
      assert.equal(manager.loadState().installed.Test.syncIncomplete, true);
      assert.equal(manager.loadState().installed.Test.patch.version, '2.4.10.2');
      assert.throws(() => manager.launchBuild('Test'), /整包同步未完成/);
      f.keys.set(key, original);
    }
    const [status] = await manager.forceCheckUpdates(config, launcher, {variant:'Test'});
    assert.ok(status.needsSync);
    let interrupted = damage === '.hub-patch-swap';
    t.mock.method(mc, 'mcMirror', async () => {
      assert.equal(manager.loadState().installed.Test.syncIncomplete, true);
      assert.equal(fs.existsSync(f.file('Lua')), false);
      assert.equal(fs.readFileSync(f.file('Win64'), 'utf8'), 'original-Win64');
      if (interrupted) { interrupted = false; throw Error('mirror interrupted'); }
      for (const {key} of objects()) {
        const file = path.join(f.dir, key.slice(prefix.length));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, f.keys.get(key));
      }
    });
    if (interrupted) {
      await assert.rejects(sync(), /mirror interrupted/);
      assert.throws(() => manager.launchBuild('Test'), /整包同步未完成/);
    }
    const restored = await sync();
    assert.equal(restored.syncIncomplete, undefined);
    assert.equal(restored.patch, undefined);
    assert.equal(fs.existsSync(f.live), false);
    assert.equal(fs.readFileSync(save, 'utf8'), 'progress');
    assert.equal(fs.readFileSync(f.file('AngelScript'), 'utf8'), 'original-AngelScript');
    patch.assertLaunchablePatch(restored);
  });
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
        "const get=k=>{if(!keys.has(k))throw Object.assign(Error(k),{code:'NoSuchKey'});return Buffer.from(keys.get(k),'base64')};" +
        "minio.getObjectStream=async(_,k)=>require('node:stream').Readable.from([get(k)]);" +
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
