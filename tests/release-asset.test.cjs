const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {releaseAsset} = require('../dist/main/services/release-asset');

function mock(events) {
  return options => {
    assert.equal(options.url,'https://inner.blackblade.com/hub-releases/p4v-feishu/latest.json');
    assert.equal(options.credentials,'omit');
    assert.equal(options.referrerPolicy,'no-referrer');
    assert.equal(options.cache,'no-store');
    assert.equal(options.redirect,'manual');
    const req = new EventEmitter();
    req.abort = () => req.emit('error',new Error('cancelled'));
    req.end = req.followRedirect = () => {
      const next = events.shift();
      if (!next) return req.emit('error',new Error('failed'));
      if (next.location) return req.emit('redirect',next.status||302,'GET',next.location);
      const res = Object.assign(new EventEmitter(),{headers:{},statusCode:next.status||200});
      req.emit('response',res);
      for(const data of next.body||[]) res.emit('data',Buffer.from(data));
      res.emit(next.aborted?'aborted':'end');
    };
    return req;
  };
}
const get = (...events) => releaseAsset('p4v-feishu','latest.json',3,mock(events));
const link={location:'https://release-assets.githubusercontent.com/d?temp=1'};
const ok={body:['ab','c']};
test('私有发布只重定向一次，且不携带凭据',async ()=>{
  assert.equal((await get(link,ok)).toString(),'abc');
  await assert.rejects(get(link,link,ok),/下载失败/);
});
test('私有发布支持直接文件并拒绝越界链接、超限、异常状态及路径',async ()=>{
  assert.equal((await get(ok)).toString(),'abc');
  for(const bad of [{location:'https://release-assets.githubusercontent.com.invalid/x'},
    {location:'https://test@release-assets.githubusercontent.com/x'},
    {location:'http://release-assets.githubusercontent.com/x'},{...link,status:301},
    {body:['ab','cd']},{status:404},{status:206},{aborted:true}]) {
    await assert.rejects(get(bad,ok),/下载失败/);
  }
  await assert.rejects(releaseAsset('x','../x.exe',1,mock([])),/无效/);
});
test('仅对临时网络中断重试，不重试证书错误',async ()=>{
  for (const [message,attempts] of [['net::ERR_CONNECTION_CLOSED',3],['net::ERR_CERT_AUTHORITY_INVALID',1]]) {
    let calls=0;
    const request=()=>{
      ++calls;
      const req = new EventEmitter();
      req.abort=()=>{};
      req.end=()=>req.emit('error',new Error(message));
      return req;
    };
    await assert.rejects(releaseAsset('p4v-feishu','latest.json',3,request),/下载失败/);
    assert.equal(calls,attempts);
  }
});
