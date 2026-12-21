const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

test('tray exit quits without handing the staged package to the installer', async () => {
  const events = [];
  let menu, window;
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(), quit: () => events.push('quit'),
  });
  const electron = {
    app,
    BrowserWindow: class extends EventEmitter {
      constructor() {
        super();
        window = this;
        this.webContents = Object.assign(new EventEmitter(), {
          isDestroyed: () => false, send: (_, event) => events.push(event.phase),
        });
      }
      loadFile() {}
      isDestroyed() { return false; }
      isVisible() { return false; }
    },
    Menu: { setApplicationMenu() {}, buildFromTemplate: items => items },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
    Tray: class extends EventEmitter {
      setToolTip() {}
      setContextMenu(items) { menu = items; }
    },
  };
  const modules = {
    electron, path,
    './config': { bootstrapConfig() {}, loadConfig: () => ({ updates: { autoInstall: true } }) },
    './ipc': { registerAllHandlers() {} }, './ipc/bb_cli': { cliRunning: () => false },
    './services/game-manager': {},
    './services/hub-activity': require('../dist/main/services/hub-activity'),
    './services/hub-updates': require('../dist/main/services/hub-updates'),
    '../types/config': require('../dist/types/config'),
    './services/auto-updater': {
      checkForUpdates: async () => ({ available: true, updateInfo: { version: '3.0.0', sha256: 'test' } }),
      downloadInstaller: async () => 'staged.exe',
    },
    './services/hub-restart': {
      lastFailedUpdate: () => '', cleanupDownloads: async () => {},
      applyUpdate: async () => events.push('install'),
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../dist/main/index.js'), 'utf8'), {
    __dirname, exports: {}, require: id => modules[id], setInterval: () => ({ unref() {} }),
    process: { argv: ['--hub-restore=tray'], resourcesPath: __dirname },
  });
  await new Promise(resolve => setImmediate(resolve));
  window.webContents.emit('did-finish-load');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['downloading', 'ready']);
  await menu.find(item => item.label === '退出').click();
  assert.deepEqual(events, ['downloading', 'ready', 'quit']);
});
