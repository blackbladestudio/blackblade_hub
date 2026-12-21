const test = require('node:test');
const assert = require('node:assert/strict');
const {releaseAsset} = require('../dist/main/services/release-asset');
const get = () => releaseAsset('p4v-feishu','latest.json',3);
test('私有发布附件只重定向一次，且不携带凭据',async t=>{
  const calls=[];
  t.mock.method(global,'fetch',async(url,opts)=>{
    calls.push([String(url),opts]);
    return calls.length===1 ? Response.redirect('https://release-assets.githubusercontent.com/d?temp=1') : new Response('abc');
  });
  assert.equal((await get()).toString(),'abc');
  assert.equal(calls[0][0],'https://inner.blackblade.com/hub-releases/p4v-feishu/latest.json');
  assert.equal(calls[1][1].redirect,'error');
  for(const [,opts] of calls){
    assert.equal(opts.credentials,'omit');
    assert.equal(opts.headers,undefined);
  }
});
test('私有发布支持直接文件并拒绝越界链接、超限、异常状态及路径',async t=>{
  const mock=t.mock.method(global,'fetch',async()=>new Response('xyz'));
  assert.equal((await get()).toString(),'xyz');
  for(const response of [Response.redirect('https://release-assets.githubusercontent.com.invalid/x'),
    Response.redirect('https://test@release-assets.githubusercontent.com/x'),new Response('abcd'),
    new Response(null,{status:404}),new Response(null,{status:206})]){
    mock.mock.mockImplementation(async()=>response);
    await assert.rejects(get,/下载失败/);
  }
  await assert.rejects(releaseAsset('x','../x.exe',1),/无效/);
});
