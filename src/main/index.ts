import { app, BrowserWindow, Menu, Tray, nativeImage } from 'electron';
import path from 'path';
import { bootstrapConfig, loadConfig } from './config';
import { registerAllHandlers } from './ipc';
import * as gameManager from './services/game-manager';
import { checkForUpdates, downloadInstaller } from './services/auto-updater';
import { HubUpdates } from './services/hub-updates';
import { hasHubWork } from './services/hub-activity';
import { applyUpdate, cleanupDownloads, lastFailedUpdate } from './services/hub-restart';
import { cliRunning } from './ipc/bb_cli';
import { DEFAULT_UPDATES } from '../types/config';

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let shuttingDown = false;

function quitHub() {
  isQuitting = true;
  app.quit();
}

const preferences = () => ({ ...DEFAULT_UPDATES, ...loadConfig().updates });
const updates = new HubUpdates({
  preferences, check: checkForUpdates, download: downloadInstaller,
  lastFailed: lastFailedUpdate,
  active: () => shuttingDown || !mainWindow || mainWindow.isDestroyed() || hasHubWork() || cliRunning(),
  hidden: () => !!mainWindow && (!mainWindow.isVisible() || mainWindow.isMinimized()),
  notify: event => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('updater:status', event);
    }
  },
  apply: (pending, mode, allowed) => applyUpdate(pending, mode, mainWindow!, preferences().restoreWindow, allowed, quitHub),
});

export function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

function getIconPath(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'assets', 'icon.ico');
  }
  return path.join(__dirname, '..', '..', 'assets', 'icon.ico');
}

function createTray(): void {
  const iconPath = getIconPath();
  const icon = nativeImage.createFromPath(iconPath);
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '显示窗口',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    { type: 'separator' },
    {
      label: '退出',
      click: async () => {
        if (!await updates.onExit()) quitHub();
      },
    },
  ]);

  tray.setToolTip('BlackBlade Hub');
  tray.setContextMenu(contextMenu);

  tray.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.hide();
      } else {
        mainWindow.show();
        mainWindow.focus();
      }
    }
  });
}

function createWindow(): void {
  const restore = process.argv.find(arg => arg.startsWith('--hub-restore='))?.split('=')[1];
  mainWindow = new BrowserWindow({
    show: restore !== 'tray' && restore !== 'minimized',
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 620,
    title: 'BlackBlade Hub',
    backgroundColor: '#080b10',
    frame: false,
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  if (!app.isPackaged) mainWindow.webContents.openDevTools();
  if (restore === 'minimized') { mainWindow.showInactive(); mainWindow.minimize(); }
  if (restore === 'maximized') mainWindow.maximize();
  mainWindow.on('show', () => updates.resetIdle());
  mainWindow.on('restore', () => updates.resetIdle());
  mainWindow.on('session-end', () => { shuttingDown = true; });
  mainWindow.webContents.once('did-finish-load', () => {
    if (app.isPackaged) void updates.tick();
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
}

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    bootstrapConfig();
    registerAllHandlers(getMainWindow, status => updates.installNow(status));
    createWindow();
    createTray();
    if (app.isPackaged) {
      void cleanupDownloads().catch(() => {});
      let last = JSON.stringify(preferences());
      setInterval(() => {
        const current = JSON.stringify(preferences());
        if (current !== last) { updates.preferencesChanged(); last = current; }
        void updates.tick();
      }, 30_000).unref();
    }

    const config = loadConfig();
    if (config.minio?.endpoint && config.launcher?.prefix) {
      gameManager.checkForUpdates(config.minio, config.launcher).then((results) => {
        const updates = results.filter((r) => r.needsSync);
        if (updates.length > 0) {
          for (const r of updates) {
            console.log(`[hub] ${r.variant} 有新版本: ${r.remoteVersion} (当前: ${r.localVersion})`);
          }
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('launcher-update-available', updates.map((r) => ({
              variant: r.variant,
              localVersion: r.localVersion,
              remoteVersion: r.remoteVersion,
            })));
          }
        }
      }).catch((err) => {
        console.warn('[hub] 启动时版本检测失败:', err.message);
      });
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
