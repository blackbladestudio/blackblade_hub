import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DccTool } from '../../types/dcc-tools';

export function sameDirectory(a: string, b: string): boolean {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export function dccDirectory(parent: string, tool: DccTool): string {
  if (!path.isAbsolute(parent)) throw new Error('请选择有效的安装目录。');
  return path.basename(parent).toLowerCase() === tool.name.toLowerCase()
    ? path.resolve(parent) : path.join(parent, tool.name);
}

// 正常安装后 Maya 注册文件就是当前生效的路径。保留上次成功安装的位置以便注册文件损坏时修复。
export function currentDccDirectory(
  tool: DccTool, maya: string, record: string, oldDir: string, defaultDir: string,
): string {
  const mod = path.join(maya, 'modules', 'ZionTools.mod');
  if (existsSync(mod)) {
    const line = readFileSync(mod, 'utf8').match(/^\+\s+ZionTools\s+\S+\s+(.+)$/m);
    if (line && path.isAbsolute(line[1].trim())) {
      const moduleDir = path.resolve(line[1].trim());
      const root = path.dirname(path.dirname(moduleDir));
      if (sameDirectory(path.join(root, 'Maya', 'ZionTools'), moduleDir) &&
          sameDirectory(dccDirectory(root, tool), root)) return root;
    }
  }
  if (existsSync(record)) {
    const dir = readFileSync(record, 'utf8').trim();
    if (path.isAbsolute(dir) && sameDirectory(dccDirectory(dir, tool), dir)) return dir;
  }
  if (existsSync(path.join(oldDir, 'Maya', 'VERSION'))) return oldDir;
  return defaultDir;
}

export function validateDccDirectory(root: string, hub: string, current: string): void {
  // 注册脚本使用 Windows 批处理展开路径，不能让命令控制字符进入脚本。
  if (!path.isAbsolute(root) || /[&^%!"<>|\r\n]/.test(root) || root.startsWith('\\\\')) {
    throw new Error('请选择本地磁盘上的目录，路径中请勿包含 &、^、%、! 等特殊字符。');
  }
  if (['resources', 'locales'].some(dir => contains(path.join(hub, dir), root)) ||
      (!sameDirectory(current, root) && (contains(current, root) || contains(root, current)))) {
    throw new Error('请在 Hub 资源目录和现有工具目录之外选择安装位置。');
  }
}

// 官方脚本会替换这些子目录。拒绝覆盖已有的无关内容、链接或未完成的备份。
export function checkDccDestination(root: string, includesLegacy: boolean): void {
  if (existsSync(path.join(root, '.git')) || existsSync(path.join(root, 'Maya', '.git'))) {
    throw new Error('此目录是 Git 工作区，请点击「更改」选择独立的安装位置。');
  }
  const targets = ['Maya', ...(includesLegacy ? ['LegacyHH'] : [])];
  for (const name of ['', ...targets.flatMap(dir => [dir, dir + '.staging', dir + '.prev'])]) {
    const dir = path.join(root, name);
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info) continue;
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('安装位置被文件或链接占用，请更换目录。');
    if (!name || readdirSync(dir).length === 0) continue;
    if (name === 'Maya' && (existsSync(path.join(dir, 'InstallZionTools.bat')) ||
        existsSync(path.join(dir, 'ZionTools', 'scripts', 'ZionInitMenu.py')))) continue;
    if (name === 'LegacyHH' && existsSync(path.join(dir, '.zion_legacy_hh_release.json'))) continue;
    throw new Error(name + ' 已有其他文件或备份，请更换安装目录或先检查该目录。');
  }
}

// 官方注册脚本只会首次创建配置。改装时仅切换原来指向旧工具包的引用，保留自定义资源库和用户设置。
export async function relinkLegacy(maya: string, previous: string, legacy: string): Promise<void> {
  const file = path.join(maya, 'ZionTools_UserData', 'hh_framework.json');
  if (!existsSync(file)) return;
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    // 无法确认关联位置时原样保留手工编辑过的配置。
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (typeof data?.root !== 'string' || !sameDirectory(data.root, path.join(previous, 'LegacyHH'))) return;
  data.root = legacy.replace(/\\/g, '/');
  const temp = file + '.hub-tmp';
  await writeFile(temp, JSON.stringify(data, null, 2), { flag: 'wx' });
  await rename(temp, file);
}
