import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DccTool } from '../../types/dcc-tools';
import type { DccToolStatus } from '../../types/ipc';
import { compareVersions } from './assethive';
import { downloadDccAsset, getDccInstaller, getDccRelease, type DccRelease } from './dcc-distribution';

const VERSION = /^\d+\.\d+\.\d+$/;
const execFileAsync = promisify(execFile);

export interface DccPaths {
  root: string;
  maya: string;
  temp: string;
}

export function readInstallation({ root, maya }: DccPaths) {
  const core = path.join(root, 'Maya');
  const mod = path.join(maya, 'modules', 'ZionTools.mod');
  const legacy = [path.join(root, 'LegacyHH'), path.join(maya, 'ZionTools_UserData', 'LegacyHH')]
    .find(dir => existsSync(path.join(dir, 'files', 'deploy', 'database.db')));
  let version: string | null = null;
  let registered = false;
  if (existsSync(path.join(core, 'VERSION'))) {
    const value = readFileSync(path.join(core, 'VERSION'), 'utf8').trim();
    if (VERSION.test(value)) version = value;
  }
  if (version && existsSync(mod) && existsSync(path.join(core, 'ZionTools', 'scripts', 'ZionInitMenu.py'))) {
    const line = readFileSync(mod, 'utf8').match(/^\+\s+ZionTools\s+(\S+)\s+(.+)$/m);
    registered = line?.[1] === version &&
      path.normalize(line[2].trim()).toLowerCase() === path.join(core, 'ZionTools').toLowerCase();
  }
  return { version, registered, legacy, damaged: !registered && (existsSync(core) || existsSync(mod)) };
}

export function selectDccRelease(release: DccRelease, local: ReturnType<typeof readInstallation>) {
  const { version, legacyVersion, assets } = release;
  if (release.product !== 'ZionDCCTools' || release.dcc !== 'Maya' || release.draft || release.prerelease ||
      typeof version !== 'string' || !VERSION.test(version) || typeof legacyVersion !== 'string' ||
      !VERSION.test(legacyVersion) || !Array.isArray(assets) || assets.length !== 2) {
    throw new Error('未找到有效的正式发布版本');
  }
  function required(name: string) {
    const asset = assets.find(item => item?.name === name);
    if (!asset || !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
        typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(asset.sha256)) {
      throw new Error(`发布文件缺失或无效：${name}`);
    }
    return asset;
  }
  const core = required(`ZionDCCTools-Maya-${version}-win64.zip`);
  const legacy = required(`ZionDCCTools-Maya-LegacyHH-${legacyVersion}-win64.zip`);
  const includesLegacy = !local.legacy;
  const files = includesLegacy ? [core, legacy] : [core];

  const order = local.version ? compareVersions(version, local.version) : 1;
  let action: DccToolStatus['action'] = null;
  if (order >= 0) {
    if (local.damaged || (order === 0 && includesLegacy)) action = 'repair';
    else if (order > 0) action = local.version ? 'update' : 'install';
  }
  const status: DccToolStatus = {
    installedVersion: local.version, latestVersion: version, action, includesLegacy,
    downloadBytes: files.reduce((sum, file) => sum + file.size, 0),
  };
  return { status, files };
}

export type DccPlan = ReturnType<typeof selectDccRelease>;

export async function checkDccTool(tool: DccTool, paths: DccPaths): Promise<DccPlan> {
  const local = readInstallation(paths);
  try {
    const release = await getDccRelease(tool);
    return selectDccRelease(release, local);
  } catch (error) {
    return {
      files: [],
      status: {
        installedVersion: local.version, latestVersion: null, action: null, includesLegacy: false, downloadBytes: 0,
        error: error instanceof Error ? error.message : '查询版本失败',
      },
    };
  }
}

export async function installDccTool(
  tool: DccTool, paths: DccPaths, plan: DccPlan, progress: (label: string, percent: number) => void,
): Promise<void> {
  const { status, files } = plan;
  const local = readInstallation(paths);
  if (!status.action || !status.latestVersion || local.version !== status.installedVersion ||
      status.includesLegacy !== !local.legacy) {
    throw new Error('本机安装状态已变化，请刷新后重试');
  }
  const dir = await mkdtemp(path.join(paths.temp, 'hub-dcc-'));
  try {
    progress('正在验证安装程序', 0);
    const script = path.join(dir, 'install.ps1');
    await writeFile(script, await getDccInstaller(tool, status.latestVersion));
    // 只下载确认时的版本，使用对应的签名清单校验，避免安装期间版本发生变化。
    await writeFile(path.join(dir, 'release.json'), JSON.stringify({ version: status.latestVersion }));
    let received = 0;
    let last = -1;
    for (const file of files) {
      await downloadDccAsset(tool, status.latestVersion, file, path.join(dir, file.name), count => {
        received += count;
        const percent = Math.floor(90 * received / status.downloadBytes);
        if (percent === last) return;
        last = percent;
        progress(file.name.includes('LegacyHH') ? '正在下载 LegacyHH' : '正在下载 Maya 工具', percent);
      });
    }
    progress('正在校验、解压并注册 Maya 模块', 92);
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-LocalReleaseDir', dir, '-InstallRoot', path.join(paths.root, 'Maya')];
    if (local.legacy) args.push('-LegacyInstallDir', local.legacy, '-SkipLegacyHH');
    // 离线脚本无需凭据。Windows PowerShell 需自行解析模块目录，避免继承 PowerShell 7 的不兼容模块。
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(?:BLACKBLADE_GITHUB_TOKEN|GITHUB_TOKEN|GH_TOKEN|STUDIO_HUB_GITHUB_TOKEN|PSModulePath)$/i.test(key)));
    await execFileAsync('powershell.exe', args, { windowsHide: true, env, cwd: dir }).catch((error) => {
      throw new Error(error.stderr?.trim() || '安装失败，请关闭 Maya 并检查目录权限');
    });
    const result = readInstallation(paths);
    if (!result.registered || result.version !== status.latestVersion || (status.includesLegacy && !result.legacy)) {
      throw new Error('安装后的 Maya 模块校验失败，请刷新后重试');
    }
    progress('安装完成', 100);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
