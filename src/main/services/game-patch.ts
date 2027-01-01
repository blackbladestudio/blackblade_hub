import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import extract from 'extract-zip';
import type { MinioConfig } from '../../types/config';
import type { DownloadProgress, InstalledBuild, InstalledPatch, PatchBase, PatchStatus } from '../../types/launcher';
import { ensureClient, getObjectStream } from './minio-client';
import { registerActiveStream, unregisterActiveStream } from './mc-downloader';

// 与 automation/tools/zion_game_patch.py 和 zion_patch_store.py 的发布格式一致。
const PAKS = 'ZionGame/Content/Paks';
const MANAGED = 'ZionHubPatch';
const HASH = /^[0-9a-f]{64}$/;
type Files = Record<string, { bytes: number; sha256: string }>;
type Commit = (patch?: InstalledPatch) => void;

function requirePatch(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readBase(build: InstalledBuild): PatchBase {
  const { installDir, variant } = build;
  requirePatch(variant === 'Test' || variant === 'Development', '仅支持 Test 和 Development 补丁');
  const version = fs.readFileSync(path.join(installDir, 'version.txt'), 'utf8').trim();
  const fields = Object.fromEntries(version.split(/\r?\n/).map(line => line.split('=')));
  const match = /^(\d+\.\d+\.\d+)-([1-9]\d*)$/.exec(fields.VERSION);
  requirePatch(match && fields.CL === match[2] && Number.isSafeInteger(+match[2]) &&
    fields.CONFIG === variant && fields.PLATFORM === 'Win64' && match[1] === build.version &&
    (!fields.MAJOR_VERSION || fields.MAJOR_VERSION === match[1]), '基包版本或配置不符，请重新同步整包');
  return {
    config: variant, baseVersion: match[1], baseCL: +match[2],
    baseChecksumsSha256: sha256(fs.readFileSync(path.join(installDir, 'checksums.txt'))),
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

// 只能切换 Hub 自己的目录。UE 递归扫描 Paks，暂存和备份必须留在扫描范围外。
function managedDir(build: InstalledBuild, removing = false): string {
  let paks = build.installDir;
  for (const part of PAKS.split('/')) {
    paks = path.join(paks, part);
    requirePatch(fs.lstatSync(paks).isDirectory(), '游戏目录异常，请检查基包');
  }
  if (!removing) {
    requirePatch(!fs.readdirSync(paks).some(file => /^ZionPatch\d+_\d+_P\./i.test(file)),
      '检测到手动安装的补丁，请先移出 Paks 再使用 Hub 补丁');
  }
  const dir = path.join(paks, MANAGED);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!build.patch) {
    requirePatch(!stat, '补丁目录未登记，请先检查 ZionHubPatch 目录');
  } else if (stat) {
    requirePatch(stat.isDirectory(), '补丁目录异常');
    const expected = new Set(names(build.patch.baseCL));
    for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
      requirePatch(file.isFile() && expected.delete(file.name), '补丁目录存在未知文件，已停止操作');
    }
    requirePatch(removing || !expected.size, '补丁文件缺失，请先移除补丁');
  } else {
    requirePatch(removing, '补丁目录缺失，请先移除补丁记录');
  }
  return dir;
}

export function assertLaunchablePatch(build: InstalledBuild): void {
  if (build.patch) {
    checkBase(readBase(build), build.patch);
    managedDir(build);
  } else if (fs.existsSync(path.join(build.installDir, PAKS, MANAGED))) {
    throw new Error('检测到未登记的 ZionHubPatch 目录，请先检查补丁文件');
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
  const base = readBase(build);
  managedDir(build);
  if (build.patch) checkBase(base, build.patch);
  const status: PatchStatus = { baseVersion: base.baseVersion, baseCL: base.baseCL };
  const folder = prefixFor(prefix, base);
  let pointer: InstalledPatch;
  try {
    pointer = await metadata(config, `${folder}/latest.json`, 16384);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'NoSuchKey') return status;
    throw e;
  }
  checkBase(base, pointer);
  const { version, targetCL, manifestSha256, zipSha256, stream } = pointer;
  requirePatch(typeof version === 'string' && version.startsWith(base.baseVersion + '.') &&
    /^[1-9]\d*$/.test(version.slice(base.baseVersion.length + 1)) &&
    Number.isSafeInteger(targetCL) && targetCL > base.baseCL &&
    typeof stream === 'string' && /^\/\/ZionDepot\/release\/zion_(?:client_)?release_[\w.-]+$/.test(stream) &&
    HASH.test(manifestSha256) && HASH.test(zipSha256), '无效的 Release 补丁索引');
  if (build.patch) {
    if (build.patch.manifestSha256 === manifestSha256) return status;
    requirePatch(build.patch.stream === stream && targetCL > build.patch.targetCL && version !== build.patch.version,
      '补丁历史冲突，已阻止覆盖当前版本');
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
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(path.join(staged, name))) hash.update(chunk);
    requirePatch(hash.digest('hex') === file.sha256, `补丁文件校验失败 ${name}`);
  }
  return staged;
}

// 切换时不再等待网络。状态写入失败也要把原目录放回去。
function swap(build: InstalledBuild, commit: Commit, next?: { dir: string; patch: InstalledPatch }): void {
  const live = managedDir(build, !next);
  const backup = fs.existsSync(live) ? fs.mkdtempSync(path.join(build.installDir, '.hub-old-')) : null;
  const old = backup && path.join(backup, MANAGED);
  let moved = false;
  try {
    if (old) fs.renameSync(live, old);
    if (next) {
      fs.renameSync(next.dir, live);
      moved = true;
    }
    commit(next?.patch);
  } catch (e) {
    if (next && moved) fs.renameSync(live, next.dir);
    if (old && fs.existsSync(old)) fs.renameSync(old, live);
    throw e;
  } finally {
    if (backup && old && !fs.existsSync(old)) fs.rmdirSync(backup);
  }
  if (backup) discard(backup);
}

function discard(work: string): void {
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 2 });
  } catch {
    console.warn('[launcher] 补丁临时目录清理失败', work);
  }
}

export function removePatch(build: InstalledBuild, commit: Commit): void {
  requirePatch(build.patch, '当前未安装补丁');
  swap(build, commit);
}

export async function installPatch(
  build: InstalledBuild, config: MinioConfig, prefix: string, expectedHash: string,
  progress: (event: DownloadProgress) => void, beforeSwap: () => Promise<void>, commit: Commit,
): Promise<void> {
  const { variant } = build;
  const { latest } = await checkPatch(build, config, prefix);
  requirePatch(latest && latest.manifestSha256 === expectedHash, '补丁版本已变化，请刷新后重试');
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
    await beforeSwap();
    checkBase(readBase(build), patch);
    swap(build, commit, { dir, patch });
  } finally {
    discard(work);
  }
}
