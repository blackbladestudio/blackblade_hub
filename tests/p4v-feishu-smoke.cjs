// 在临时 Hub 配置下验收内网签名、真实渲染、IPC 和取消路径。不会执行安装程序。
const { app, BrowserWindow, dialog } = require('electron');
const { buildSync } = require('esbuild');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const root = mkdtempSync(path.join(tmpdir(),'bb-p4v-smoke-'));
app.setPath('userData',root);
app.disableHardwareAcceleration();
app.on('quit',()=>{ try {rmSync(root,{force:true,recursive:true})} catch {} });
app.whenReady().then(async()=>{
  const plugin = require('../dist/main/services/p4v-feishu.js');
  const pkg = await plugin.latestP4vPackage();
  const bytes = await plugin.downloadP4vPackage(pkg);
  plugin.verifyP4vBinary(bytes,pkg);
  const {registerP4vPlugin} = require('../dist/main/ipc/p4v-feishu.js');
  registerP4vPlugin();
  let called = false;
  dialog.showMessageBox = async (_win, options) => {
    called = true;
    assert.ok(options.message.includes(pkg.version));
    return {response:options.cancelId};
  };
  const win = new BrowserWindow({show:false,width:1280,height:800,webPreferences:{
    contextIsolation:true,nodeIntegration:false,preload:path.resolve(__dirname,'../dist/preload/index.js')
  }});
  const html = readFileSync(path.resolve(__dirname,'../dist/renderer/index.html'),'utf8');
  const card = html.match(/<button[^>]+id="card-p4v-feishu"[\s\S]*?<\/button>/)[0];
  await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<meta charset="utf-8">'+card));
  const bundle = buildSync({
    entryPoints:[path.resolve(__dirname,'../src/renderer/modules/p4v-feishu.ts')],
    bundle:true,platform:'browser',write:false,globalName:'plugin'
  }).outputFiles[0].text;
  const execute = js=>win.webContents.executeJavaScript(js);
  await execute(bundle+'\nplugin.initP4vFeishu()');
  for (let i=0;i<100;i++) {
    if (!await execute("document.querySelector('#desc-p4v-feishu').textContent.includes('检查安装状态')")) break;
    await new Promise(resolve=>setTimeout(resolve,150));
  }
  const label = await execute("document.querySelector('#desc-p4v-feishu').textContent");
  assert.match(label,/安装 v|管理|更新至/);
  await execute("document.querySelector('#card-p4v-feishu').onclick()");
  assert.ok(called);
  console.log('Hub P4V 工具卡片、真实内网下载、验签和取消操作通过', label, pkg.version, bytes.length);
  win.destroy();
  app.quit();
}).catch(e=>{ console.error(e.message); app.exit(1); });
