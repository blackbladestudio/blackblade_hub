import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import extract from 'extract-zip';
import * as v2 from './game-patch-v2';
import type { MinioConfig } from '../../types/config';
import type { DownloadProgress, InstalledBuild, InstalledPatch, PatchBase, PatchStatus } from '../../types/launcher';
import { ensureClient, getObjectStream } from './minio-client';
import { registerActiveStream, unregisterActiveStream } from './mc-downloader';

// 与 automation/tools/zion_game_patch.py 和 zion_patch_store.py 的发布格式一致。
const PAKS = 'ZionGame/Content/Paks';
const MANAGED = 'ZionHubPatch';
const HASH = /^[0-9a-f]{64}$/;
type Files = NonNullable<InstalledPatch['files']>;
const TRANSACTION = '.hub-patch-swap';
type Commit = (patch?: InstalledPatch) => void;

function requirePatch(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readBase(build: InstalledBuild): PatchBase {
  requirePatch(!build.syncIncomplete, '整包同步未完成，请重新同步整包');
  const { installDir } = build;
  return parseBase(build, fs.readFileSync(path.join(installDir, 'version.txt')), fs.readFileSync(path.join(installDir, 'checksums.txt')));
}

function parseBase(build: InstalledBuild, text: Buffer, checksums: Buffer): PatchBase {
  const { variant } = build;
  requirePatch(variant === 'Test' || variant === 'Development', '仅支持 Test 和 Development 补丁');
  const version = text.toString('utf8').trim();
  const fields = Object.fromEntries(version.split(/\r?\n/).map(line => line.split('=')));
  const match = /^(\d+\.\d+\.\d+)-([1-9]\d*)$/.exec(fields.VERSION);
  requirePatch(match && fields.CL === match[2] && Number.isSafeInteger(+match[2]) &&
    fields.CONFIG === variant && fields.PLATFORM === 'Win64' && match[1] === build.version &&
    (!fields.MAJOR_VERSION || fields.MAJOR_VERSION === match[1]), '基包版本或配置不符，请重新同步整包');
  return {
    config: variant, baseVersion: match[1], baseCL: +match[2],
    baseChecksumsSha256: sha256(checksums),
  };
}

function checkBase(base: PatchBase, patch: InstalledPatch): void {
  requirePatch(patch.config === base.config && patch.baseVersion === base.baseVersion &&
    patch.baseCL === base.baseCL && patch.baseChecksumsSha256 === base.baseChecksumsSha256,
    '补丁与本地基包的版本、配置或校验清单不匹配');
}

function names(baseCL: number): string[] {
  requirePatch(Number.isSafeInteger(baseCL) && baseCL > 0, '无效的补丁基包 CL');
  return ['pak', 'sig', 'utoc', 'ucas'].map(ext => `ZionPatch${baseCL}_1_P.${ext}`);
}

// UE 递归搜索整个 Paks。拒绝跟随联接点，避免漏查冲突或修改目录外的文件。
export function checkManualPatches(root: string, managed = false): void {
  const visit = (dir: string, primary: boolean): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      requirePatch(!entry.isSymbolicLink(), `Paks 中存在目录联接或链接，请先检查 ${file}`);
      if (primary && entry.name.toLowerCase() === MANAGED.toLowerCase()) {
        requirePatch(managed, '补丁目录未登记，请先检查 ZionHubPatch 目录');
        continue;
      }
      requirePatch(!/^ZionPatch\d+_\d+_P\./i.test(entry.name),
        `检测到手动安装的补丁，请先移出 Paks 再使用 Hub 补丁 ${file}`);
      if (entry.isDirectory()) visit(file, false);
    }
  };
  for (const folder of [PAKS, 'ZionGame/Saved/Paks', 'Engine/Content/Paks']) {
    let dir = root;
    for (const part of folder.split('/')) {
      dir = path.join(dir, part);
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!stat) break;
      requirePatch(stat.isDirectory(), `游戏目录异常 ${dir}`);
      if (part === 'Paks') visit(dir, folder === PAKS);
    }
  }
}

function liveDirectory(root: string): string {
  let paks = root;
  for (const part of PAKS.split('/')) {
    paks = path.join(paks, part);
    requirePatch(fs.lstatSync(paks).isDirectory(), '游戏目录异常，请检查基包');
  }
  return path.join(paks, MANAGED);
}

// 允许缺件时修复和移除，未知文件一律不动。
function inspectDirectory(dir: string, baseCL: number): void {
  requirePatch(fs.lstatSync(dir).isDirectory(), '补丁目录异常');
  const expected = new Set(names(baseCL));
  for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
    requirePatch(file.isFile() && expected.delete(file.name), '补丁目录存在未知文件，已停止操作');
  }
}

function managedDir(build: InstalledBuild, removing = false): string {
  const dir = liveDirectory(build.installDir);
  if (!removing) {
    checkManualPatches(build.installDir, !!build.patch);
    v2.checkLua(build);
  }
  if (fs.lstatSync(dir, { throwIfNoEntry: false })) {
    requirePatch(build.patch, '补丁目录未登记，请先检查 ZionHubPatch 目录');
    inspectDirectory(dir, build.patch.baseCL);
  }
  return dir;
}

function patchIntact(dir: string, patch: InstalledPatch): boolean {
  return !patch.needsRepair && names(patch.baseCL).every(name => {
    const spec = patch.files?.[name];
    return spec && spec.bytes > 0 && HASH.test(spec.sha256) &&
      fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })?.size === spec.bytes;
  });
}

export async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// 大型 ucas 仅在整包中断恢复时重新读盘。安装补丁前核实基包实际使用的容器索引。
async function verifyBaseTocs(root: string): Promise<void> {
  const dir = path.join(root, PAKS);
  const expected = new Set(fs.readdirSync(dir).filter(name => /^(global|pakchunk[\w-]+-Windows)\.utoc$/i.test(name)));
  requirePatch(expected.has('global.utoc') && expected.size > 1, '基包容器索引缺失，请重新同步整包');
  const checksums = fs.readFileSync(path.join(root, 'checksums.txt'), 'utf8').replace(/^\uFEFF/, '');
  for (const line of checksums.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+ZionGame\/Content\/Paks\/((?:global|pakchunk[\w-]+-Windows)\.utoc)$/i.exec(line);
    if (!match) continue;
    const [, hash, name] = match;
    const file = path.join(dir, name);
    requirePatch(expected.delete(name) && fs.lstatSync(file).isFile() && await hashFile(file) === hash.toLowerCase(),
      `基包索引 ${name} 与校验清单不匹配，请重新同步整包`);
  }
  requirePatch(!expected.size, '基包容器索引与校验清单不匹配，请重新同步整包');
}

export class PatchHashError extends Error {}

export async function verifyPatch(build: InstalledBuild): Promise<void> {
  assertLaunchablePatch(build);
  if (!build.patch || build.patch.signed) return;
  const dir = liveDirectory(build.installDir);
  for (const name of names(build.patch.baseCL)) {
    if (await hashFile(path.join(dir, name)) !== build.patch.files![name].sha256) {
      throw new PatchHashError(`补丁文件校验失败 ${name}，请修复补丁`);
    }
  }
}

export function assertLaunchablePatch(build: InstalledBuild): void {
  assertRecovered(build.installDir, build.patch);
  requirePatch(!build.syncIncomplete, '整包同步未完成，请重新同步整包');
  if (build.patch) {
    checkBase(readBase(build), build.patch);
    if (build.patch.signed) {
      managedDir(build);
      try { v2.verifyInstalled(build); }
      catch (e) { throw new PatchHashError(String(e)); }
      return;
    }
    requirePatch(patchIntact(managedDir(build), build.patch), '补丁损坏或缺少校验记录，请修复或移除补丁');
  } else if (build.variant !== 'Shipping') {
    checkManualPatches(build.installDir);
    v2.checkLua(build);
  }
}

function prefixFor(prefix: string, base: PatchBase): string {
  const root = prefix.replace(/\/+$/, '');
  requirePatch(root.endsWith('/Win64'), '未配置 Win64 游戏路径');
  return `${path.posix.dirname(root)}/Patches/Win64/${base.config}/${base.baseVersion}`;
}

async function metadata(config: MinioConfig, key: string, limit: number, hash?: string) {
  const source = await getObjectStream(config, key);
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of source) {
    length += chunk.length;
    requirePatch(length <= limit, '补丁清单过大');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  requirePatch(!hash || sha256(bytes) === hash, '补丁清单 SHA256 不匹配');
  return JSON.parse(bytes.toString('utf8'));
}

export async function checkPatch(build: InstalledBuild, config: MinioConfig, prefix: string): Promise<PatchStatus> {
  assertRecovered(build.installDir, build.patch);
  const base = readBase(build);
  const dir = managedDir(build);
  if (build.patch) checkBase(base, build.patch);
  const folder = prefixFor(prefix, base);
  const signed = await v2.offer(build, base, config, folder.replace('/Patches/Win64/', '/PatchesV2/Win64/'));
  if (signed) return v2.status(build, signed, { baseVersion: base.baseVersion, baseCL: base.baseCL });
  return legacyOffer(build, base, dir, folder, config);
}

async function legacyOffer(build: InstalledBuild, base: PatchBase, dir: string, folder: string, config: MinioConfig): Promise<PatchStatus> {
  const status: PatchStatus = { baseVersion: base.baseVersion, baseCL: base.baseCL };
  if (build.patch && !patchIntact(dir, build.patch)) status.repair = true;
  let pointer: InstalledPatch;
  try {
    pointer = await metadata(config, `${folder}/latest.json`, 16384);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'NoSuchKey') {
      requirePatch(!status.repair, '本地补丁损坏，暂无可用补丁，请移除补丁');
      return status;
    }
    throw e;
  }
  checkBase(base, pointer);
  const { version, targetCL, manifestSha256, zipSha256, stream } = pointer;
  requirePatch(typeof version === 'string' && version.startsWith(base.baseVersion + '.') &&
    /^[1-9]\d*$/.test(version.slice(base.baseVersion.length + 1)) &&
    Number.isSafeInteger(targetCL) && targetCL > base.baseCL &&
    typeof stream === 'string' && /^\/\/ZionDepot\/release\/zion_(?:client_)?release_[\w.-]+$/.test(stream) &&
    HASH.test(manifestSha256) && zipSha256 && HASH.test(zipSha256), '无效的 Release 补丁索引');
  if (build.patch) {
    if (build.patch.manifestSha256 === manifestSha256) {
      if (!status.repair) return status;
    } else {
      requirePatch(build.patch.stream === stream && targetCL > build.patch.targetCL &&
        Number(version.split('.').at(-1)) > Number(build.patch.version.split('.').at(-1)),
        '补丁历史冲突，已阻止覆盖当前版本');
    }
  }
  const { size } = await ensureClient(config).statObject(config.bucket, `${folder}/${version}/Patch.zip`);
  requirePatch(Number.isSafeInteger(size) && size > 0, '补丁包大小异常');
  status.latest = { ...base, version, targetCL, manifestSha256, zipSha256, stream, size };
  return status;
}

async function readManifest(config: MinioConfig, folder: string, patch: InstalledPatch, size: number): Promise<Files> {
  const data = await metadata(config, `${folder}/Patch.json`, 32 * 1024 * 1024, patch.manifestSha256);
  checkBase(patch, data);
  requirePatch(data.version === patch.version && data.targetCL === patch.targetCL && data.stream === patch.stream &&
    data.zipSha256 === patch.zipSha256 && data.target === patch.targetCL &&
    Array.isArray(data.skipped) && !data.skipped.length && Array.isArray(data.coveredCLs) &&
    data.coveredCLs.at(-1) === patch.targetCL, '补丁清单与发布记录不匹配');
  const files: Files = data.files;
  const expected = names(patch.baseCL);
  requirePatch(files && Object.keys(files).length === expected.length, '补丁文件数量不符');
  let total = 0;
  for (const name of expected) {
    const file = files[name];
    requirePatch(file && Number.isSafeInteger(file.bytes) && file.bytes > 0 && HASH.test(file.sha256),
      '补丁文件清单异常');
    total += file.bytes;
  }
  // 发布端使用 ZIP_STORED，解压总量不会超过下载大小。
  requirePatch(total <= size, '补丁文件大小不符');
  return files;
}

async function unpack(zip: string, work: string, files: Files): Promise<string> {
  const pending = new Set(Object.keys(files).map(name => `${PAKS}/${name}`));
  await extract(zip, {
    dir: work,
    onEntry(entry) {
      const kind = (entry.externalFileAttributes >>> 16) & 0xf000;
      requirePatch(pending.delete(entry.fileName) && (kind === 0 || kind === 0x8000) &&
        entry.compressionMethod === 0 && entry.uncompressedSize === files[path.basename(entry.fileName)].bytes,
        '补丁包存在未知、重复或异常文件');
    },
  });
  requirePatch(!pending.size, '补丁包不完整');
  const staged = path.join(work, PAKS);
  for (const [name, file] of Object.entries(files)) {
    requirePatch(await hashFile(path.join(staged, name)) === file.sha256, `补丁文件校验失败 ${name}`);
  }
  return staged;
}

export function assertRecovered(root: string, patch?: InstalledPatch): void {
  if (patch?.signed) {
    requirePatch(v2.ready(root, patch), '代码补丁事务未恢复，请重启 Hub。若备份或标记缺失，请重新同步目录版整包');
    return;
  }
  requirePatch(!fs.lstatSync(path.join(root, TRANSACTION), { throwIfNoEntry: false }),
    '补丁事务恢复失败，请检查 .hub-patch-swap 目录并重启 Hub');
}

// 状态文件的原子替换是提交点。未提交时按相反顺序还原目录，恢复过程本身也能再次中断。
export function recoverSwap(build: InstalledBuild): void {
  const txn = path.join(build.installDir, TRANSACTION);
  const stat = fs.lstatSync(txn, { throwIfNoEntry: false });
  if (!stat) return;
  requirePatch(stat.isDirectory(), '补丁事务目录异常');
  // V2 标记缺失时交给签名整包恢复，不能按旧版 transaction.json 处理。
  if (v2.recover(build) || build.patch?.signed) return;
  const live = liveDirectory(build.installDir);
  const old = path.join(txn, 'old');
  const pending = path.join(txn, 'next');
  const receipt = path.join(txn, 'transaction.json');
  requirePatch(fs.lstatSync(receipt).isFile() &&
    fs.readdirSync(txn).every(name => ['old', 'next', 'transaction.json'].includes(name)), '补丁事务目录异常');
  const { id, baseCL, removing } = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  requirePatch(typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) && typeof removing === 'boolean' &&
    Number.isSafeInteger(baseCL) && baseCL > 0 && (!build.patch || build.patch.baseCL === baseCL), '补丁事务记录异常');
  for (const dir of [old, pending, live]) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) inspectDirectory(dir, baseCL);
  }
  const committed = removing ? !build.patch : build.patch?.installId === id;
  if (!committed) {
    if (!removing && !fs.existsSync(pending)) fs.renameSync(live, pending);
    if (fs.existsSync(old)) {
      requirePatch(!fs.existsSync(live), '补丁恢复遇到目录冲突，请检查 ZionHubPatch');
      fs.renameSync(old, live);
    }
  }
  // 先原子移出恢复路径，再清理，避免中途退出把清理当成第二次回滚。
  const retired = path.join(build.installDir, '.hub-retired-' + randomUUID());
  fs.renameSync(txn, retired);
  discard(retired);
}

function swap(build: InstalledBuild, commit: Commit, next?: { dir: string; work: string; patch: InstalledPatch }): void {
  const live = managedDir(build, !next);
  const txn = path.join(build.installDir, TRANSACTION);
  const temp = next?.work ?? fs.mkdtempSync(path.join(build.installDir, '.hub-prepare-'));
  const id = randomUUID();
  const baseCL = (next?.patch ?? build.patch)!.baseCL;
  if (next) next.patch.installId = id;
  try {
    fs.writeFileSync(path.join(temp, 'transaction.json'), JSON.stringify({ id, baseCL, removing: !next }), { flush: true });
    if (next) {
      fs.renameSync(next.dir, path.join(temp, 'next'));
      fs.rmdirSync(path.join(temp, 'ZionGame/Content'));
      fs.rmdirSync(path.join(temp, 'ZionGame'));
    }
    fs.renameSync(temp, txn);
  } catch (error) {
    discard(temp);
    throw error;
  }
  try {
    if (fs.existsSync(live)) fs.renameSync(live, path.join(txn, 'old'));
    if (next) fs.renameSync(path.join(txn, 'next'), live);
    commit(next?.patch);
  } catch (error) {
    recoverSwap(build);
    throw error;
  }
  recoverSwap({ ...build, patch: next?.patch });
}

function discard(work: string): void {
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 2 });
  } catch {
    console.warn('[launcher] 补丁临时目录清理失败', work);
  }
}

export function needsBaseRecovery(build: InstalledBuild): boolean {
  if (!build.patch?.signed) return false;
  if (build.syncIncomplete || !v2.ready(build.installDir, build.patch)) return true;
  try {
    checkBase(readBase(build), build.patch);
    liveDirectory(build.installDir);
    return false;
  } catch { return true; }
}

export async function prepareBaseRecovery(build: InstalledBuild, config: MinioConfig, prefix: string) {
  requirePatch(build.patch?.signed, '缺少已签名的安装记录');
  const fetch = async (name: string, limit: number) => {
    const key = [prefix, build.variant, build.version, name].join('/');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of await getObjectStream(config, key)) {
      size += chunk.length;
      requirePatch(size <= limit, '远端基包清单过大');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
  const version = await fetch('version.txt', 16384);
  const checksums = await fetch('checksums.txt', 64 * 1024 * 1024);
  checkBase(parseBase(build, version, checksums), build.patch);
  const restore = v2.validateRecovery(build, checksums);
  return () => restore(version);
}

export function removePatch(build: InstalledBuild, commit: Commit): void {
  requirePatch(build.patch, '当前未安装补丁');
  assertRecovered(build.installDir, build.patch);
  if (build.patch.signed) {
    checkBase(readBase(build), build.patch);
    if (fs.lstatSync(path.join(build.installDir, PAKS, MANAGED), { throwIfNoEntry: false })) managedDir(build, true);
    return v2.swap(build, commit);
  }
  // 整个 Paks 已缺失时只需撤销记录，允许随后同步整包。
  if (!fs.lstatSync(path.join(build.installDir, PAKS, MANAGED), { throwIfNoEntry: false })) {
    commit();
    return;
  }
  swap(build, commit);
}

export async function installPatch(
  build: InstalledBuild, config: MinioConfig, prefix: string, expectedHash: string,
  progress: (event: DownloadProgress) => void, beforeSwap: () => Promise<void>, commit: Commit,
): Promise<void> {
  const { variant } = build;
  assertRecovered(build.installDir, build.patch);
  const base = readBase(build);
  const live = managedDir(build);
  if (build.patch) checkBase(base, build.patch);
  const remote = prefixFor(prefix, base).replace('/Patches/Win64/', '/PatchesV2/Win64/');
  const signed = await v2.offer(build, base, config, remote);
  if (signed) {
    requirePatch(signed.patch.manifestSha256 === expectedHash, '补丁版本已变化，请刷新后重试');
    await v2.ensureBackups(build, config, prefix);
    return v2.install(build, config, remote, signed, progress, async () => {
      await verifyBaseTocs(build.installDir);
      requirePatch((await v2.offer(build, base, config, remote))?.patch.manifestSha256 === expectedHash,
        '补丁版本已变化，请刷新后重试');
      await beforeSwap();
      checkBase(readBase(build), signed.patch);
      managedDir(build);
    }, commit);
  }
  const { latest } = await legacyOffer(build, base, live, prefixFor(prefix, base), config);
  requirePatch(latest && !latest.signed && latest.manifestSha256 === expectedHash, '补丁版本已变化，请刷新后重试');
  const { size, ...patch } = latest;
  const folder = `${prefixFor(prefix, patch)}/${patch.version}`;
  const files = await readManifest(config, folder, patch, size);
  const work = fs.mkdtempSync(path.join(build.installDir, '.hub-patch-'));
  try {
    const zip = path.join(work, 'Patch.zip');
    const source = await getObjectStream(config, `${folder}/Patch.zip`);
    const hash = createHash('sha256');
    let downloaded = 0;
    let last = -1;
    registerActiveStream(source);
    try {
      await pipeline(source, async function* (chunks) {
        for await (const chunk of chunks) {
          downloaded += chunk.length;
          requirePatch(downloaded <= size, '补丁下载大小异常');
          hash.update(chunk);
          const percent = Math.floor(downloaded * 100 / size);
          if (percent !== last) {
            progress({ variant, phase: 'downloading', percent, downloadedBytes: downloaded,
              totalBytes: size, message: `下载补丁 ${patch.version}` });
            last = percent;
          }
          yield chunk;
        }
      }, fs.createWriteStream(zip, { flags: 'wx' }));
    } finally {
      unregisterActiveStream(source);
    }
    requirePatch(downloaded === size && hash.digest('hex') === patch.zipSha256, '补丁 ZIP 校验失败');
    progress({ variant, phase: 'verifying', percent: -1, message: '正在解压并校验补丁' });
    const dir = await unpack(zip, work, files);
    fs.unlinkSync(zip);
    await verifyBaseTocs(build.installDir);
    requirePatch(!await v2.offer(build, base, config, remote), '补丁版本已变化，请刷新后重试');
    await beforeSwap();
    checkBase(readBase(build), patch);
    swap(build, commit, { dir, work, patch: { ...patch, files } });
  } finally {
    discard(work);
  }
}
