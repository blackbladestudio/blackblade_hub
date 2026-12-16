import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DccTool } from '../../types/dcc-tools';
import type { DccToolStatus } from '../../types/ipc';
import { compareVersions } from './assethive';
import { downloadDccAsset, githubJson, type DccAsset } from './dcc-github';

// 固定审核过的安装脚本，避免将私有仓库脚本打包到公开 Hub，或直接运行远端分支上的新代码。
const INSTALLER_COMMIT = '6190a63b355a6bd3029a85d0b13fc93b1cb90fbe';
const INSTALLER_SHA256 = '9b6fbf6b58491bb73ac8873d52b7784bafefd5acd1377def160848996ff16ec9';
const VERSION = /^\d+\.\d+\.\d+$/;
const execFileAsync = promisify(execFile);

interface Release {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: DccAsset[];
}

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

export function selectDccRelease(release: Release, local: ReturnType<typeof readInstallation>) {
  const version = release.tag_name?.replace(/^v/i, '');
  if (!VERSION.test(version) || release.draft || release.prerelease || !Array.isArray(release.assets)) {
    throw new Error('未找到有效的正式发布版本');
  }
  const files: DccAsset[] = [];
  function addPair(zip: string): void {
    for (const name of [zip, zip + '.sha256']) {
      const matches = release.assets.filter(asset => asset?.name === name);
      const asset = matches[0];
      if (matches.length !== 1 || !Number.isSafeInteger(asset.id) || asset.id <= 0 ||
          !Number.isSafeInteger(asset.size) || asset.size <= 0) {
        throw new Error(`发布文件缺失或无效：${name}`);
      }
      files.push(asset);
    }
  }
  addPair(`ZionDCCTools-Maya-${version}-win64.zip`);
  const legacy = release.assets.filter(asset => /^ZionDCCTools-Maya-LegacyHH-\d+\.\d+\.\d+-win64\.zip$/.test(asset?.name));
  if (legacy.length > 1) throw new Error('发布包中包含多个 LegacyHH 版本');
  const includesLegacy = !local.legacy && legacy.length === 1;
  if (includesLegacy) addPair(legacy[0].name);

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
    const release = await githubJson(`repos/${tool.repository}/releases/latest`);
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

export async function getDccInstaller(repository: string): Promise<Buffer> {
  const file = await githubJson(`repos/${repository}/contents/hub/install_zion_dcc_tools.ps1?ref=${INSTALLER_COMMIT}`);
  const script = Buffer.from(file.content, 'base64');
  if (createHash('sha256').update(script).digest('hex') !== INSTALLER_SHA256) {
    throw new Error('安装脚本校验失败');
  }
  return script;
}

export async function installDccTool(
  tool: DccTool, paths: DccPaths, plan: DccPlan, progress: (label: string, percent: number) => void,
): Promise<void> {
  const { status, files } = plan;
  const local = readInstallation(paths);
  if (!status.action || !status.latestVersion || local.version !== status.installedVersion) {
    throw new Error('本机安装状态已变化，请刷新后重试');
  }
  const dir = await mkdtemp(path.join(paths.temp, 'hub-dcc-'));
  try {
    progress('正在验证安装程序', 0);
    const script = path.join(dir, 'install.ps1');
    await writeFile(script, await getDccInstaller(tool.repository));
    // 使用已确认版本的固定附件 ID 与离线安装参数，避免确认后 latest 发生变化。
    await writeFile(path.join(dir, 'release.json'), JSON.stringify({ version: status.latestVersion }));
    let received = 0;
    let last = -1;
    for (const file of files) {
      await downloadDccAsset(tool.repository, file, path.join(dir, file.name), count => {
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
