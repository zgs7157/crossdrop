'use strict';

const { app, BrowserWindow, ipcMain, shell, dialog, Menu, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { createReceiver } = require('./receiver');

const APP_DIR = path.join(__dirname, '..');
let mainWindow = null;
let settings = null;
let quitting = false;

const receiver = createReceiver({
  getRootDir: () => (settings && settings.saveDir) || path.join(app.getPath('downloads'), 'CrossDrop')
});

/* ---------------------------------------------------------------- 设置存储 */

function settingsFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function defaultSettings() {
  return {
    saveDir: '',
    signalMode: 'cloud',
    signalHost: '',
    signalPort: 443,
    signalPath: '/',
    signalKey: 'peerjs',
    signalSecure: true,
    useStun: true,
    turnUrl: '',
    turnUser: '',
    turnSecret: '',
    relayUrl: '',
    relayToken: '',
    linkMode: 'auto',
    autoAccept: false
  };
}

function sanitizePatch(patch) {
  if (!patch || typeof patch !== 'object') return {};
  const allowed = Object.keys(defaultSettings());
  const out = {};
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) out[key] = patch[key];
  }
  if (out.autoAccept !== undefined) out.autoAccept = out.autoAccept === true;
  if (out.signalMode && !['cloud', 'custom'].includes(out.signalMode)) delete out.signalMode;
  if (out.linkMode && !['auto', 'relay', 'peer'].includes(out.linkMode)) delete out.linkMode;
  if (out.signalPort !== undefined) {
    const p = Number(out.signalPort);
    out.signalPort = Number.isInteger(p) && p > 0 && p <= 65535 ? p : 443;
  }
  for (const key of ['saveDir', 'signalHost', 'signalPath', 'turnUrl', 'turnUser', 'turnSecret', 'relayUrl', 'relayToken', 'signalKey']) {
    if (out[key] !== undefined) out[key] = String(out[key]);
  }
  if (out.saveDir && !path.isAbsolute(out.saveDir)) delete out.saveDir;
  return out;
}

function loadSettings() {
  const base = defaultSettings();
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    settings = Object.assign(base, raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
  } catch {
    settings = base;
  }
  settings = Object.assign(base, sanitizePatch(settings));
  if (!settings.saveDir || !path.isAbsolute(settings.saveDir)) {
    settings.saveDir = path.join(app.getPath('downloads'), 'CrossDrop');
  }
  return settings;
}

async function persistSettings(patch) {
  if (!settings) loadSettings();
  const clean = sanitizePatch(patch);
  settings = Object.assign({}, settings, clean);
  await fsp.mkdir(path.dirname(settingsFile()), { recursive: true });
  await fsp.writeFile(settingsFile(), JSON.stringify(settings, null, 2), 'utf8');
  return settings;
}

/* ------------------------------------------------------------ 接收文件落盘 IPC */

ipcMain.handle('recv:begin', (_event, payload) => receiver.begin(payload));
ipcMain.handle('recv:chunk', (_event, payload) => receiver.writeChunk(payload && payload.id, payload && payload.data));
ipcMain.handle('recv:end', (_event, id) => receiver.end(id));
ipcMain.handle('recv:abort', (_event, id) => receiver.abort(id));

/* ------------------------------------------------------------------- 窗口 */

function createWindow() {
  const iconPath = path.join(APP_DIR, 'build', 'icon.ico');
  const options = {
    width: 1160,
    height: 850,
    minWidth: 900,
    minHeight: 660,
    backgroundColor: '#F2F9F7',
    title: 'CrossDrop 跨网快传',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  };
  if (fs.existsSync(iconPath)) {
    const image = nativeImage.createFromPath(iconPath);
    if (!image.isEmpty()) options.icon = image;
  }

  mainWindow = new BrowserWindow(options);
  mainWindow.loadFile(path.join(APP_DIR, 'src', 'index.html'));
  mainWindow.once('ready-to-show', () => { if (!mainWindow.isDestroyed()) mainWindow.show(); });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/* ------------------------------------------------------------------ 生命周期 */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.setAppUserModelId('com.zgs7157.crossdrop');

  app.on('before-quit', (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    receiver.closeAll().catch(() => {}).then(() => app.quit());
  });

  app.whenReady().then(() => {
    loadSettings();
    Menu.setApplicationMenu(null);

    ipcMain.handle('system:info', () => ({
      platform: process.platform,
      version: app.isPackaged ? app.getVersion() : require('../package.json').version,
      saveDir: settings.saveDir,
      desktop: true
    }));

    ipcMain.handle('settings:get', () => settings || loadSettings());

    ipcMain.handle('settings:set', async (_event, patch) => persistSettings(patch));

    ipcMain.handle('dialog:pickSaveDir', async () => {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '选择接收文件的保存位置',
        defaultPath: settings.saveDir || app.getPath('downloads'),
        properties: ['openDirectory', 'createDirectory']
      });
      if (result.canceled || !result.filePaths.length) return null;
      return result.filePaths[0];
    });

    ipcMain.handle('shell:show', (_event, target) => {
      if (typeof target === 'string' && target.length) shell.showItemInFolder(target);
      return true;
    });

    ipcMain.handle('shell:openPath', async (_event, target) => {
      if (typeof target !== 'string' || !target.length) return false;
      const error = await shell.openPath(target);
      return !error;
    });

    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
