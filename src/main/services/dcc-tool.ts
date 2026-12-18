import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DccTool } from '../../types/dcc-tools';
import type { DccToolStatus } from '../../types/ipc';
import { compareVersions } from './assethive';
import {
  downloadDccAsset, getDccInstaller, getDccRelease, type DccRelease,
  getGithubCore,
} from './dcc-distribution';
import { checkDccDestination, relinkLegacy } from './dcc-directories';

const VERSION = /^\d+\.\d+\.\d+$/;
const execFileAsync = promisify(execFile);

export interface DccPaths {
  root: string;
  maya: string;
  previousRoot?: string;
}

export function readInstallation({ root, maya, previousRoot }: DccPaths) {
  const core = path.join(root, 'Maya');
  const mod = path.join(maya, 'modules', 'ZionTools.mod');
  const libraries = [path.join(root, 'LegacyHH')];
  if (!previousRoot) libraries.push(path.join(maya, 'ZionTools_UserData', 'LegacyHH'));
  const legacy = libraries.find(dir => existsSync(path.join(dir, 'files', 'deploy', 'database.db')));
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
  return { version, registered, legacy, damaged: !registered && (existsSync(core) || (!previousRoot && existsSync(mod))) };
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

export type DccPlan = ReturnType<typeof selectDccRelease> & { studioVersion?: string };

export async function checkDccTool(tool: DccTool, paths: DccPaths): Promise<DccPlan> {
  const local = readInstallation(paths);
  try {
    const release = await getDccRelease(tool);
    const studio = selectDccRelease(release, local);
    // 必须先验证内网发布。仅当公开核心包更新时替换核心，保留内网资源和安装脚本。
    const github = await getGithubCore().catch(() => null);
    if (!github) studio.status.notice = '未能获取 GitHub 正式版，当前显示内网版本。请稍后刷新。';
    if (github && compareVersions(github.version, release.version) > 0) {
      const legacy = release.assets.find(asset => asset.name.includes('LegacyHH'))!;
      const plan = selectDccRelease({ ...release, version: github.version, assets: [github.asset, legacy] }, local);
      return { ...plan, studioVersion: release.version };
    }
    return studio;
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
  // 下载包和解压目录都跟随所选磁盘，写入失败时不回退到系统盘。
  checkDccDestination(paths.root, status.includesLegacy);
  const created = !existsSync(paths.root);
  let dir: string;
  try {
    await mkdir(paths.root, { recursive: true });
    dir = await mkdtemp(path.join(paths.root, '.hub-dcc-'));
  } catch {
    throw new Error('无法写入安装位置，请点击「更改」选择有写入权限的目录。');
  }
  try {
    progress('正在验证安装程序', 0);
    const script = path.join(dir, 'install.ps1');
    const studioVersion = plan.studioVersion ?? status.latestVersion;
    await writeFile(script, await getDccInstaller(tool, studioVersion));
    // 只下载确认时的版本，安装期间不重新选择来源或降级。
    await writeFile(path.join(dir, 'release.json'), JSON.stringify({ version: status.latestVersion }));
    let received = 0;
    let last = -1;
    for (const file of files) {
      const github = plan.studioVersion !== undefined && file === files[0];
      const version = github ? status.latestVersion : studioVersion;
      await downloadDccAsset(tool, version, file, path.join(dir, file.name), count => {
        received += count;
        const percent = Math.floor(90 * received / status.downloadBytes);
        if (percent === last) return;
        last = percent;
        progress(file.name.includes('LegacyHH') ? '正在下载 LegacyHH' : '正在下载 Maya 工具', percent);
      }, github ? 'github' : 'studio');
    }
    progress('正在校验、解压并注册 Maya 模块', 92);
    checkDccDestination(paths.root, status.includesLegacy);
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-LocalReleaseDir', dir, '-InstallRoot', path.join(paths.root, 'Maya'),
      '-LegacyInstallDir', local.legacy || path.join(paths.root, 'LegacyHH')];
    if (local.legacy) args.push('-SkipLegacyHH');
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
    if (paths.previousRoot && result.legacy) {
      await relinkLegacy(paths.maya, paths.previousRoot, result.legacy);
    }
    progress('安装完成', 100);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (created) await rmdir(paths.root).catch(() => {});
  }
}
