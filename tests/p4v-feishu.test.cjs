const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { parseP4vCatalog, verifyP4vBinary } = require('../dist/main/services/p4v-feishu');

const keys = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const pub = keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
const bytes = Buffer.from('example EXE');
const sample = {
  product:'P4V-Feishu', file:'P4V-Feishu.exe', version:'1.0.2',
  size:bytes.length, sha256:createHash('sha256').update(bytes).digest('hex'), sourceCommit:'a'.repeat(40),
};
function catalog(extra={}) {
  const data = Buffer.from(JSON.stringify({...sample,...extra}));
  return Buffer.from(JSON.stringify({payload:data.toString('base64'),
    signature:sign('sha256',data,{key:keys.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64')}));
}

test('P4V 清单只接受绑定公钥和准确的产品、版本、文件、大小、摘要',()=>{
  const pkg = parseP4vCatalog(catalog(), pub);
  verifyP4vBinary(bytes,pkg);
  assert.throws(()=>parseP4vCatalog(catalog()));
  const changed = JSON.parse(catalog());
  changed.payload = JSON.parse(catalog({version:'1.9.9'})).payload;
  assert.throws(()=>parseP4vCatalog(Buffer.from(JSON.stringify(changed)),pub));
  for(const patch of [{product:'other'},{file:'../x.exe'},{version:'1.2.3-rc'},{size:0},{size:4194305},
    {sha256:'test'},{sourceCommit:'invalid'}]) assert.throws(()=>parseP4vCatalog(catalog(patch),pub));
  assert.throws(()=>verifyP4vBinary(bytes.subarray(1),pkg));
  assert.throws(()=>verifyP4vBinary(Buffer.alloc(bytes.length),pkg));
});
test('Toolbox 仅提供插件管理，渲染层无法指定安装目录或外部下载地址',()=>{
  const html = readFileSync('dist/renderer/index.html','utf8');
  assert.equal(html.match(/id="card-p4v-feishu"/g)?.length,1);
  const bridge = readFileSync('dist/preload/index.js','utf8');
  assert.match(bridge,/manageP4vPlugin: \(\) => .*invoke\('p4v-feishu:manage'\)/);
  assert.doesNotMatch(html,/p4-links\/bind|P4V-Feishu\.exe/);
});
