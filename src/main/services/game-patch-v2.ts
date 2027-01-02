import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import extract from 'extract-zip';
import type { DownloadProgress, InstalledBuild, InstalledPatch, PatchBase, PatchStatus } from '../../types/launcher';
import type { MinioConfig } from '../../types/config';
import { getObjectStream } from './minio-client';
import { registerActiveStream, unregisterActiveStream } from './mc-downloader';
import key from './game-patch-key.json';

type FileSpec = { bytes: number; sha256: string; baseSha256: string | null };
type Component = { name: string; bytes: number; sha256: string; files: Record<string, FileSpec> };
type Offer = { patch: InstalledPatch; fetch: Component[]; size: number };
type Commit = (patch?: InstalledPatch) => void;
const GUARD = '.hub-patch-swap';
const PAKS = 'ZionGame/Content/Paks/ZionHubPatch';
const LUA = 'ZionGame/Saved/PersistentDownloadDir/';
const HASH = /^[a-f0-9]{64}$/;
const LIMIT = 32 * 1024 * 1024;
const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const serial = (version: string) => Number(version.split('.').at(-1));

function check(ok: unknown, reason = '签名补丁格式异常'): asserts ok {
  if (!ok) throw new Error(reason);
}

// 只接受仓库固定的 Windows CNG ECDSA P-256 公钥。签名覆盖原始清单的摘要及协议域。
function authenticate(hash: string, signature: string) {
  const blob = Buffer.from(key.publicKey, 'base64');
  check(blob.length === 72 && blob.toString('ascii', 0, 4) === 'ECS1' && blob.readUInt32LE(4) === 32,
    '尚未配置游戏补丁签名公钥，请升级 Hub');
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
    x: blob.subarray(8, 40).toString('base64url'), y: blob.subarray(40).toString('base64url') } });
  check(HASH.test(hash) && typeof signature === 'string' && verify('sha256',
    Buffer.from('ZionPatchV2:' + hash), { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64')), '游戏补丁签名无效');
}

function safe(root: string, rel: string): string {
  let file = root;
  check(stat(root)?.isDirectory(), '游戏目录异常');
  for (const part of rel.split('/')) {
    check(/^[\w.-]+$/.test(part) && !part.endsWith('.') && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part),
      '补丁路径非法 ' + rel);
    file = path.join(file, part);
    check(!stat(file)?.isSymbolicLink(), '补丁路径含链接 ' + file);
  }
  return file;
}

function kind(name: string, base: PatchBase): string {
  if (/^ZionGame\/Script\/.+\.as$/.test(name)) return 'AngelScript';
  if (/^ZionGame\/Saved\/PersistentDownloadDir\/Content\/Script\/.+\.lua$/.test(name)) return 'Lua';
  if (name === 'ZionGame/Binaries/Win64/' + (base.config === 'Test' ? 'ZionGame-Win64-Test.exe' : 'ZionGame.exe')) return 'Win64';
  if (['pak', 'sig', 'utoc', 'ucas'].some(ext => name === PAKS + '/ZionPatch' + base.baseCL + '_1_P.' + ext)) return 'Content';
  throw new Error('不支持的补丁路径 ' + name);
}

function files(build: InstalledBuild, patch?: InstalledPatch, checksums?: Buffer): Component[] {
  if (!patch?.signed) return [];
  const { manifest, signature } = patch.signed;
  check(sha(manifest) === patch.manifestSha256, '本地签名清单被修改');
  authenticate(patch.manifestSha256, signature);
  const data = JSON.parse(manifest);
  check(['config','baseCL','baseVersion','baseChecksumsSha256','version','stream','targetCL']
    .every(k => data[k] === patch[k as keyof InstalledPatch]) &&
    data.schema === 2 && data.platform === 'Win64' && data.compatibility === 'client-only' &&
    data.target === patch.targetCL && Number.isSafeInteger(patch.targetCL) && patch.targetCL > patch.baseCL &&
    /^\/\/ZionDepot\/release\/zion_(?:client_)?release_[\w.-]+$/.test(patch.stream) &&
    patch.version === patch.baseVersion + '.' + serial(patch.version) && Number.isSafeInteger(serial(patch.version)) &&
    serial(patch.version) > 0 && Array.isArray(data.skipped) && !data.skipped.length &&
    Array.isArray(data.coveredCLs) && data.coveredCLs.at(-1) === patch.targetCL &&
    data.coveredCLs.every((n: number, i: number) => Number.isSafeInteger(n) && n > (data.coveredCLs[i-1] ?? patch.baseCL)) &&
    Array.isArray(data.components) && data.components.length <= 4);
  const hashes = new Map<string, string>();
  const raw = checksums ?? fs.readFileSync(safe(build.installDir, 'checksums.txt'));
  check(sha(raw) === patch.baseChecksumsSha256, '基包校验清单不符');
  for (const line of raw.toString().replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^([a-f0-9]{64})\s+(.+)$/i.exec(line);
    if (m) hashes.set(m[2], m[1].toLowerCase());
  }
  const seen = new Set<string>();
  const kinds = new Set<string>();
  for (const pack of data.components as Component[]) {
    check(!kinds.has(pack.name) && HASH.test(pack.sha256) && Number.isSafeInteger(pack.bytes) &&
      pack.bytes > 0 && pack.bytes <= 16 * 1024 ** 3);
    kinds.add(pack.name);
    const entries = Object.entries(pack.files);
    check(entries.length > 0 && entries.length <= 4096 && (pack.name !== 'Content' || entries.length === 4));
    let total = 0;
    for (const [name, spec] of entries) {
      safe(build.installDir, name);
      check(kind(name, patch) === pack.name && !seen.has(name.toLowerCase()) && HASH.test(spec.sha256) &&
        Number.isSafeInteger(spec.bytes) && spec.bytes > 0);
      seen.add(name.toLowerCase());
      const base = hashes.get(name.replace(LUA, 'ZionGame/'));
      check(pack.name === 'Content' ? spec.baseSha256 === null && !base :
        base && spec.baseSha256 === base && (!name.startsWith(LUA) || !hashes.has(name)), '原始文件不匹配 ' + name);
      total += spec.bytes;
    }
    check(total <= pack.bytes);
  }
  return data.components;
}

// 同步文件操作期间不能让另一条 IPC 消息读到半安装状态。分块读取以限制内存。
function hashFile(file: string): string | undefined {
  const s = stat(file);
  if (!s) return;
  check(s.isFile(), '补丁文件异常 ' + file);
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(s.size + 1, 1024 * 1024));
    let n;
    while ((n = fs.readSync(fd, buf)) > 0) hash.update(buf.subarray(0, n));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function intact(root: string, pack: Component) {
  return Object.entries(pack.files).every(([name, spec]) => {
    const file = safe(root, name);
    return stat(file)?.size === spec.bytes && hashFile(file) === spec.sha256;
  });
}

// UnLua 会优先加载持久目录。只接受当前已安装清单的文件，不能把目标版本当成授权来源。
export function checkLua(build: InstalledBuild) {
  checkLuaDirectory(build.installDir, files(build, build.patch));
}

export function checkLuaDirectory(root: string, packs: Component[] = []) {
  const allowed = new Set(packs.filter(p => p.name === 'Lua').flatMap(p => Object.keys(p.files)));
  const visit = (rel: string): void => {
    const dir = safe(root, rel);
    if (!stat(dir)) return;
    check(stat(dir)?.isDirectory(), 'Lua 目录异常 ' + dir);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = rel + '/' + entry.name;
      check(!entry.isSymbolicLink(), 'Lua 目录含链接 ' + name);
      if (entry.isDirectory()) visit(name);
      else if (/\.lua$/i.test(entry.name)) {
        check(entry.isFile() && allowed.has(name), '未登记的 Lua 覆盖冲突，请先移出 ' + path.join(root, name));
      }
    }
  };
  visit(LUA + 'Content/Script');
}

export function verifyInstalled(build: InstalledBuild) {
  const packs = files(build, build.patch);
  checkLuaDirectory(build.installDir, packs);
  check(packs.every(p => intact(build.installDir, p)) &&
    (packs.some(p => p.name === 'Content') || !stat(safe(build.installDir, PAKS))),
    '代码或资源补丁校验失败，请修复或移除补丁');
}

async function read(config: MinioConfig, key: string, limit: number) {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of await getObjectStream(config, key)) {
    bytes += part.length;
    check(bytes <= limit, '签名补丁清单过大');
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

function advances(old: InstalledPatch, next: InstalledPatch) {
  check(old.stream === next.stream && (old.manifestSha256 === next.manifestSha256 ||
    (serial(next.version) > serial(old.version) && next.targetCL > old.targetCL)), '签名补丁回退或历史冲突');
}

export async function offer(build: InstalledBuild, base: PatchBase, config: MinioConfig, folder: string): Promise<Offer | undefined> {
  const root = build.installDir;
  // 完整同步会清理安装目录中的非整包文件，最高序号需要跨同基包重装保留。
  const history = safe(path.dirname(root), '.hub-v2-' + base.config + '-' + base.baseVersion + '-' + base.baseChecksumsSha256);
  let raw;
  try { raw = await read(config, folder + '/latest.json', 16384); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'NoSuchKey') throw e;
    check(!build.patch?.signed && !stat(history), '签名补丁索引缺失，拒绝降级');
    return;
  }
  const { schema, version, manifestSha256, signature } = JSON.parse(raw);
  check(schema === 2 && typeof version === 'string' && /^\d+\.\d+\.\d+\.[1-9]\d*$/.test(version));
  authenticate(manifestSha256, signature);
  const manifest = await read(config, folder + '/' + version + '/Patch.json', LIMIT);
  const { stream, targetCL } = JSON.parse(manifest);
  const patch = { ...base, stream, targetCL, version, manifestSha256, signed: { manifest, signature } };
  const packs = files(build, patch);
  if (build.patch) advances(build.patch, patch);
  const accepted = stat(history) && JSON.parse(fs.readFileSync(history, 'utf8'));
  if (accepted) advances(accepted, patch);
  if (accepted?.manifestSha256 !== patch.manifestSha256) {
    const tmp = history + '.' + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify({ version, stream, targetCL, manifestSha256 }), { flag: 'wx', flush: true });
    fs.renameSync(tmp, history);
  }
  const fetch = packs.filter(p => !intact(root, p));
  const size = fetch.reduce((n, p) => n + p.bytes, 0);
  // 一个 ZIP 加解压目录和同卷事务副本，另留出原件备份与可能的损坏件保留空间。
  let requiredBytes = size * 2 + 1024 * 1024;
  for (const name of new Set([...packs, ...files(build, build.patch)].flatMap(p => Object.keys(p.files)))) {
    if (!name.startsWith(PAKS)) requiredBytes += 2 * (stat(safe(root, name))?.size ?? 0);
  }
  return { patch: { ...patch, components: packs.map(p => p.name), requiredBytes }, fetch, size };
}

export function status(build: InstalledBuild, found: Offer, result: PatchStatus): PatchStatus {
  if (build.patch?.manifestSha256 === found.patch.manifestSha256) {
    if (!found.fetch.length && !build.patch?.needsRepair) return result;
    result.repair = true;
  }
  result.latest = { ...found.patch, size: found.size };
  return result;
}

type Move = { name: string; old?: string; next?: string };
type Journal = { id: string; removing: boolean; previous?: string; base: PatchBase; moves: Move[] };

function trash(dir: string) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 }); }
  catch { console.warn('补丁临时目录清理失败', dir); }
}

function fingerprint(file: string, resource: boolean, base: PatchBase): string | undefined {
  if (!resource || !stat(file)) return hashFile(file);
  check(stat(file)?.isDirectory(), '补丁资源目录异常');
  return sha(JSON.stringify(fs.readdirSync(file).sort().map(name => {
    check(kind(PAKS + '/' + name, base) === 'Content');
    return [name, hashFile(safe(file, name))];
  })));
}

function writeMarker(guard: string, installId: string) {
  const tmp = path.join(guard, randomUUID());
  fs.writeFileSync(tmp, installId, { flag: 'wx', flush: true });
  fs.renameSync(tmp, safe(guard, 'v2'));
}

// 旧 Hub 要求此目录中存在 V1 transaction.json，遇到 V2 标记会阻止启动、移除及整包覆盖。
export function ready(root: string, patch?: InstalledPatch) {
  const guard = safe(root, GUARD);
  return patch?.signed && patch.installId && stat(guard)?.isDirectory() && !stat(safe(guard, 'txn')) &&
    stat(safe(guard, 'v2'))?.isFile() &&
    fs.readFileSync(safe(guard, 'v2'), 'utf8') === patch.installId;
}

// 只用于整包同步。重新核对原版本签名和远端清单后，允许补齐丢失的事务目录。
// 已存在的未完成事务必须先按日志恢复，不得用新标记覆盖。
export function validateRecovery(build: InstalledBuild, checksums: Buffer) {
  const patch = build.patch;
  check(patch?.signed && patch.installId && /^[a-f0-9-]{36}$/.test(patch.installId), '签名安装记录不完整');
  const packs = files(build, patch, checksums);
  checkLuaDirectory(build.installDir, packs);
  const root = build.installDir;
  const guard = safe(root, GUARD);
  const missingMarker = stat(guard)?.isDirectory() && !stat(safe(guard, 'v2'));
  if (missingMarker) {
    const allowed = new Set(packs.filter(p => p.name === 'Win64' || p.name === 'AngelScript')
      .flatMap(p => Object.values(p.files).map(f => f.baseSha256)));
    check(fs.readdirSync(guard).every(name => allowed.has(name) && stat(safe(guard, name))?.isFile()),
      '备份目录含未知文件或未完成的补丁事务');
  } else if (stat(guard)) check(ready(root, patch), '补丁事务未恢复');
  const id = patch.installId;
  return (version: Buffer) => {
    const temp = fs.mkdtempSync(path.join(root, '.hub-recover-'));
    try {
      for (const [name, data] of [['checksums.txt', checksums], ['version.txt', version]] as const) {
        const live = safe(root, name);
        if (hashFile(live) === sha(data)) continue;
        const staged = path.join(temp, name);
        fs.writeFileSync(staged, data, { flag: 'wx', flush: true });
        fs.renameSync(staged, live);
      }
      if (!stat(guard)) {
        writeMarker(temp, id);
        fs.renameSync(temp, guard);
      } else if (missingMarker) {
        check(!stat(safe(guard, 'txn')) && !stat(safe(guard, 'v2')), '恢复时补丁目录发生变化');
        writeMarker(guard, id);
      }
    } finally { if (stat(temp)) trash(temp); }
  };
}

export function recover(build: InstalledBuild): boolean {
  const root = build.installDir;
  const guard = safe(root, GUARD);
  if (!stat(guard)?.isDirectory() || !stat(safe(guard, 'v2'))) return false;
  const txn = safe(guard, 'txn');
  if (!stat(txn)) {
    check(ready(root, build.patch), '补丁安装记录与目录不匹配');
    return true;
  }
  const journal: Journal = JSON.parse(fs.readFileSync(safe(txn, 'journal.json'), 'utf8'));
  const { id, removing, previous, base, moves } = journal;
  check(/^[a-f0-9-]{36}$/.test(id) && typeof removing === 'boolean' && base.config === build.variant &&
    base.baseVersion === build.version && HASH.test(base.baseChecksumsSha256) &&
    base.baseChecksumsSha256 === hashFile(safe(root, 'checksums.txt')), '事务与基包不匹配');
  const committed = removing ? !build.patch : build.patch?.installId === id;
  check(committed || previous === build.patch?.installId, '补丁恢复遇到安装状态冲突');
  for (const [i, op] of [...moves.entries()].reverse()) {
    const resource = op.name === PAKS;
    check(resource || kind(op.name, base) !== 'Content');
    const live = safe(root, op.name);
    const old = safe(txn, 'old' + i);
    const next = safe(txn, 'next' + i);
    const read = (f: string) => fingerprint(f, resource, base);
    if (!committed) {
      // 每一步都用暂存文件和实际摘要判定，恢复过程中再次断电仍可继续。
      if (op.next && !stat(next)) {
        check(read(live) === op.next, '恢复遇到外部修改 ' + op.name);
        fs.renameSync(live, next);
      }
      if (stat(old)) {
        check(!stat(live) && op.old && read(old) === op.old, '无法还原 ' + op.name);
        fs.renameSync(old, live);
      }
    }
    check(read(live) === (committed ? op.next : op.old), '补丁恢复校验失败 ' + op.name);
  }
  const active = build.patch?.signed && build.patch.installId;
  if (active) writeMarker(guard, active);
  const retired = path.join(root, '.hub-retired-' + randomUUID());
  fs.renameSync(active ? txn : guard, retired);
  trash(retired);
  return true;
}

function originals(build: InstalledBuild) {
  return files(build, build.patch).filter(p => ['AngelScript','Win64'].includes(p.name))
    .flatMap(p => Object.entries(p.files));
}

export function baseStats(build: InstalledBuild, map: Map<string, { size: number; mtimeMs: number }>) {
  for (const [name, spec] of originals(build)) {
    const backup = safe(build.installDir, GUARD + '/' + spec.baseSha256);
    const s = stat(backup);
    if (s?.isFile() && hashFile(backup) === spec.baseSha256) {
      map.set(name.toLowerCase(), { size: s.size, mtimeMs: s.mtimeMs });
    }
  }
}

export async function ensureBackups(build: InstalledBuild, config: MinioConfig, prefix: string) {
  if (!build.patch?.signed) return;
  check(ready(build.installDir, build.patch), '补丁目录未恢复');
  for (const [name, spec] of originals(build)) {
    const backup = safe(build.installDir, GUARD + '/' + spec.baseSha256);
    if (hashFile(backup) === spec.baseSha256) continue;
    const tmp = backup + '.' + randomUUID();
    try {
      const key = [prefix.replace(/\/+$/, ''), build.variant, build.version, name].join('/');
      await pipeline(await getObjectStream(config, key), fs.createWriteStream(tmp, { flags: 'wx' }));
      check(hashFile(tmp) === spec.baseSha256, '基包原件已变化，无法自动恢复 ' + name);
      fs.renameSync(tmp, backup);
    } finally { fs.rmSync(tmp, { force: true }); }
  }
}

export function swap(build: InstalledBuild, commit: Commit, patch?: InstalledPatch, staged?: string) {
  const root = build.installDir;
  const base = patch ?? build.patch!;
  const { config, baseCL, baseVersion, baseChecksumsSha256 } = base;
  const guard = safe(root, GUARD);
  const active = !!build.patch?.signed;
  check(active ? ready(root, build.patch) : !stat(guard), '补丁事务未恢复');
  const old = files(build, build.patch);
  checkLuaDirectory(build.installDir, old);
  const next = files(build, patch);
  const id = randomUUID();
  if (patch) patch.installId = id;
  const moves: Move[] = [];
  const temp = fs.mkdtempSync(path.join(root, '.hub-prepare-'));
  const backupRoot = active ? guard : temp;
  const txn = active ? temp : path.join(temp, 'txn');
  try {
    if (!active) {
      writeMarker(temp, 'pending');
      fs.mkdirSync(txn);
    }
    function plan(name: string, source?: string, wanted?: string) {
      const live = safe(root, name);
      const resource = name === PAKS;
      const before = fingerprint(live, resource, base);
      const dest = path.join(txn, 'next' + moves.length);
      if (source) {
        if (resource) fs.renameSync(source, dest);
        else {
          fs.mkdirSync(path.dirname(live), { recursive: true });
          fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
          check(hashFile(dest) === wanted, '暂存文件校验失败 ' + name);
        }
      }
      moves.push({ name, old: before, next: fingerprint(dest, resource, base) });
    }
    const content = next.find(p => p.name === 'Content');
    if (content && !intact(root, content)) {
      check(staged && intact(staged, content), '资源包未就绪');
      plan(PAKS, safe(staged, PAKS));
    } else if (!content && stat(safe(root, PAKS))) {
      check(build.patch && (!active || old.some(p => p.name === 'Content')), '资源目录冲突');
      plan(PAKS);
    }
    const mapping = (packs: Component[]) => new Map(packs.filter(p => p.name !== 'Content').flatMap(p => Object.entries(p.files)));
    const from = mapping(old);
    const to = mapping(next);
    const names = [...new Set([...from.keys(), ...to.keys()])];
    names.sort((a, b) => Number(a.endsWith('.exe')) - Number(b.endsWith('.exe')));
    for (const name of names) {
      const live = safe(root, name);
      const previous = from.get(name);
      const target = to.get(name);
      const lua = name.startsWith(LUA);
      const original = (target ?? previous)!.baseSha256!;
      const before = hashFile(live);
      if (!previous) check(before === (lua ? undefined : original), '本地原件或覆盖文件冲突 ' + name);
      if (previous && before && before !== previous.sha256 && before !== (lua ? undefined : original)) {
        // 修复同大小损坏时也保留手工修改，不能随事务清理掉用户的文件。
        const conflict = path.join(path.dirname(root), '.hub-conflict-' + id, name);
        fs.mkdirSync(path.dirname(conflict), { recursive: true });
        fs.copyFileSync(live, conflict, fs.constants.COPYFILE_EXCL);
      }
      const backup = safe(backupRoot, original);
      if (!lua) {
        if (!previous && !stat(backup)) fs.copyFileSync(live, backup, fs.constants.COPYFILE_EXCL);
        check(hashFile(backup) === original, '缺少有效基包备份 ' + name);
      }
      const wanted = target?.sha256 ?? (lua ? undefined : original);
      if (wanted === before) continue;
      if (target) check(staged && stat(safe(staged, name))?.isFile(), '文件已变化，请重试 ' + name);
      plan(name, target ? safe(staged!, name) : lua ? undefined : backup, wanted);
    }
    const journal: Journal = { id, removing: !patch, previous: build.patch?.installId,
      base: { config, baseCL, baseVersion, baseChecksumsSha256 }, moves };
    fs.writeFileSync(path.join(txn, 'journal.json'), JSON.stringify(journal), { flush: true });
    fs.renameSync(temp, active ? path.join(guard, 'txn') : guard);
  } catch (e) { trash(temp); throw e; }
  try {
    for (const [i, op] of moves.entries()) {
      const live = safe(root, op.name);
      check(fingerprint(live, op.name === PAKS, base) === op.old, '安装文件已变化 ' + op.name);
      if (op.old) fs.renameSync(live, safe(guard, 'txn/old' + i));
      if (op.next) fs.renameSync(safe(guard, 'txn/next' + i), live);
      check(fingerprint(live, op.name === PAKS, base) === op.next, '安装校验失败 ' + op.name);
    }
    if (patch) verifyInstalled({ ...build, patch });
    commit(patch);
  } catch (e) { recover(build); throw e; }
  recover({ ...build, patch });
}

export async function install(build: InstalledBuild, config: MinioConfig, folder: string, found: Offer,
  progress: (e: DownloadProgress) => void, validate: () => Promise<void>, commit: Commit) {
  const { patch, size } = found;
  const disk = fs.statfsSync(build.installDir);
  check(disk.bavail * disk.bsize >= patch.requiredBytes!, '补丁安装空间不足');
  const work = fs.mkdtempSync(path.join(build.installDir, '.hub-download-'));
  let downloaded = 0;
  try {
    for (const pack of found.fetch) {
      const zip = path.join(work, pack.name + '.zip');
      const source = await getObjectStream(config, folder + '/' + patch.version + '/' + pack.name + '.zip');
      registerActiveStream(source);
      let bytes = 0;
      try {
        await pipeline(source, async function* (chunks) {
          for await (const chunk of chunks) {
            bytes += chunk.length;
            downloaded += chunk.length;
            check(bytes <= pack.bytes, '补丁下载大小异常');
            progress({ variant: build.variant, phase: 'downloading', percent: Math.floor(downloaded * 100 / size),
              downloadedBytes: downloaded, totalBytes: size, message: '下载补丁 ' + pack.name });
            yield chunk;
          }
        }, fs.createWriteStream(zip, { flags: 'wx' }));
      } finally { unregisterActiveStream(source); }
      check(bytes === pack.bytes && hashFile(zip) === pack.sha256, '组件校验失败 ' + pack.name);
      const pending = new Set(Object.keys(pack.files));
      await extract(zip, { dir: work, onEntry(entry) {
        const mode = entry.externalFileAttributes >>> 16 & 0xf000;
        check(pending.delete(entry.fileName) && (mode === 0 || mode === 0x8000) &&
          entry.compressionMethod === 0 && entry.uncompressedSize === pack.files[entry.fileName].bytes,
          '补丁包内容与清单不符');
      } });
      check(!pending.size && intact(work, pack), '补丁解压校验失败');
      fs.unlinkSync(zip);
    }
    progress({ variant: build.variant, phase: 'verifying', percent: -1, message: '校验原件及签名，请勿启动游戏' });
    await validate();
    swap(build, commit, patch, work);
  } finally { trash(work); }
}
