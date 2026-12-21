import { createHash, verify } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { promisify } from 'node:util';
import policy from './p4v-feishu.json';
import { studioObject } from './studio-object';

const run = promisify(execFile);
const FILE = 'P4V-Feishu.exe';
const VERSION = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;
export interface P4vPackage { version: string; sha256: string; size: number; sourceCommit: string }

export function parseP4vCatalog(bytes: Buffer, publicKey = policy.publicKey): P4vPackage {
  try {
    const { payload, signature } = JSON.parse(bytes.toString('utf8'));
    const data = Buffer.from(payload, 'base64');
    if (verify('sha256', data, {
      key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki', dsaEncoding: 'ieee-p1363',
    }, Buffer.from(signature, 'base64'))) {
      const { product, file, version, size, sha256, sourceCommit } = JSON.parse(data.toString('utf8'));
      if (product === policy.product && file === FILE && typeof version === 'string' && VERSION.test(version)
        && Number.isSafeInteger(size) && size > 0 && size <= 4 * 1024 * 1024
        && typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256)
        && typeof sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(sourceCommit)) {
        return { version, size, sha256, sourceCommit };
      }
    }
  } catch { /* 格式和签名错误均拒绝安装 */ }
  throw new Error('P4V 插件发布清单无效，请联系工具管理员。');
}

export async function latestP4vPackage(): Promise<P4vPackage> {
  const raw = await buffer(studioObject(policy.prefix + '/latest.json', 16384, 8000));
  return parseP4vCatalog(raw);
}

export function verifyP4vBinary(bytes: Buffer, pkg: P4vPackage): void {
  if (bytes.length !== pkg.size || createHash('sha256').update(bytes).digest('hex') !== pkg.sha256) {
    throw new Error('P4V 安装包校验失败，已取消安装。');
  }
}

export async function downloadP4vPackage(pkg: P4vPackage): Promise<Buffer> {
  if (!VERSION.test(pkg.version)) throw new Error('无效版本');
  const data = await buffer(studioObject(policy.prefix + '/v' + pkg.version + '/' + FILE, pkg.size));
  verifyP4vBinary(data, pkg);
  return data;
}

// 仅读取当前 Windows 用户的 P4V 菜单。安装器自行处理冲突、备份和运行中的 P4V。
export async function hasP4vMenu(): Promise<boolean> {
  const script = String.raw`
    $ErrorActionPreference='Stop'
    $file=Join-Path $env:USERPROFILE '.p4qt\htmlwindows.xml'
    if (!(Test-Path -LiteralPath $file) -or (Get-Item -LiteralPath $file).Length -eq 0) { return }
    $xml=New-Object System.Xml.XmlDocument
    $xml.XmlResolver=$null
    $settings=New-Object System.Xml.XmlReaderSettings
    $settings.DtdProcessing='Prohibit'
    $reader=[System.Xml.XmlReader]::Create($file,$settings)
    try { $xml.Load($reader) } finally { $reader.Dispose() }
    $entries=@($xml.SelectNodes('//HtmlWindow') | Where-Object {
      $_.Definition.Name -ceq '关联飞书工作项' -and
      $_.Definition.Url -ceq 'https://inner.blackblade.com/p4-links/bind' -and
      $_.Definition.Argument -ceq '%c' -and $_.AddToContext -eq 'true'
    })
    if ($entries.Count -eq 1) { [Console]::Write('ready') }`;
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const { stdout } = await run(ps, ['-NoProfile','-NonInteractive','-Command',script], { windowsHide:true, timeout:10000 });
    return stdout.trim() === 'ready';
  } catch { throw new Error('无法检查当前用户的 P4V 菜单，请检查 htmlwindows.xml。'); }
}

export async function applyP4vPackage(pkg: P4vPackage, remove: boolean): Promise<void> {
  const data = await downloadP4vPackage(pkg);
  const folder = await mkdtemp(path.join(tmpdir(), 'bb-p4v-'));
  try {
    const exe = path.join(folder, FILE);
    await writeFile(exe, data, {flag:'wx'});
    verifyP4vBinary(await readFile(exe), pkg);
    try {
      await run(exe,[remove ? '--uninstall' : '--install','--quiet'],{timeout:60000,windowsHide:true});
    } catch (err) {
      if ((err as {code?: number}).code === 3) throw new Error('请先保存工作并退出 P4V，关闭其他安装窗口后再试。');
      throw new Error('操作失败，请检查菜单冲突、HTML Tools 设置及配置文件写入权限。');
    }
    if (await hasP4vMenu() === remove) throw new Error('菜单校验未通过，请检查 P4V 配置。');
  } finally {
    await rm(folder,{recursive:true,force:true,maxRetries:3,retryDelay:200});
  }
}
