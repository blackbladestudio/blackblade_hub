// 只用于开发机离线验收 Jenkins 候选。创建新副本，临时密钥只存在于本进程，不写入 Hub。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const readline = require('node:readline/promises');
const minio = require('../../dist/main/services/minio-client');
const patch = require('../../dist/main/services/game-patch');
const { Readable } = require('node:stream');

async function main() {
  const [baseDir, candidateDir, expected, parent, mode] = process.argv.slice(2);
  assert(parent && /^[a-f0-9]{64}$/.test(expected), '需要干净基包目录、候选目录、Jenkins 清单摘要、验收父目录');
  const base = fs.realpathSync(baseDir);
  const folder = fs.realpathSync(candidateDir);
  const dest = fs.realpathSync(parent);
  assert(!dest.toLowerCase().startsWith(base.toLowerCase()), '验收目录不能放在基包内');
  const manifest = fs.readFileSync(path.join(folder, 'Patch.json'));
  assert.equal(crypto.createHash('sha256').update(manifest).digest('hex'), expected);
  const data = JSON.parse(manifest.toString('utf8'));
  assert.equal(data.schema, 2);
  assert(['Test', 'Development'].includes(data.config));
  assert(!fs.existsSync(path.join(base, '.hub-patch-swap')), '请使用干净基包');
  assert.equal(await patch.hashFile(path.join(base,'checksums.txt')), data.baseChecksumsSha256);
  const root = fs.mkdtempSync(path.join(dest, 'ZionPatchQA-'));
  const installDir = path.join(root, data.config);
  console.log('验收副本', installDir);
  fs.cpSync(base, installDir, { recursive: true, filter(source) {
    assert(!fs.lstatSync(source).isSymbolicLink(), '基包含链接 ' + source);
    const name = path.relative(base, source).replaceAll('\\','/').toLowerCase();
    return !['symbols','ziongame/saved','ziongame/content/paks/zionhubpatch'].includes(name) && !name.startsWith('.hub-');
  } });
  const build = { installDir, version: data.baseVersion, variant: data.config };
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  require('../../dist/main/services/game-patch-key.json').publicKey = Buffer.concat([
    Buffer.from('4543533120000000', 'hex'), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')
  ]).toString('base64');
  const signature = crypto.sign('sha256', Buffer.from('ZionPatchV2:' + expected),
    { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  const pointer = Buffer.from(JSON.stringify({ schema: 2, version: data.version, manifestSha256: expected, signature }));
  minio.getObjectStream = async (_, key) => {
    const name = path.posix.basename(key);
    if (name === 'latest.json') return Readable.from([pointer]);
    if (name === 'Patch.json') return Readable.from([manifest]);
    assert(/^(Content|AngelScript|Lua|Win64)\.zip$/.test(name));
    return fs.createReadStream(path.join(folder, name));
  };
  const commit = value => { build.patch = value; };
  await patch.installPatch(build, {}, 'ProjectZion/Win64', expected, () => {}, async () => {}, commit);
  await patch.verifyPatch(build);
  console.log('已验证候选文件', data.version, build.patch.components);
  if (mode !== '--files-only') {
    const rl = readline.createInterface({input: process.stdin, output: process.stdout});
    try { await rl.question('请在副本中执行客户端验收，完全退出游戏后按回车恢复基包。'); }
    finally { rl.close(); }
  }
  patch.removePatch(build, commit);
  for (const pack of data.components) {
    for (const [name, spec] of Object.entries(pack.files)) {
      const file = path.join(installDir, name);
      if (['Content', 'Lua'].includes(pack.name)) assert(!fs.existsSync(file));
      else assert.equal(await patch.hashFile(file), spec.baseSha256);
    }
  }
  console.log('已恢复基包。请单独核验恢复后的实际行为。');
}

main().catch(e => { console.error(e); process.exitCode = 1; });
