'use strict';

/* 网页版冒烟测试：通过本地 HTTP 提供 src/，无 Electron 预加载桥（纯浏览器环境）运行 */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');
const { app, BrowserWindow, session } = require('electron');

const ROOT = path.join(__dirname, '..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png' };

app.setPath('userData', path.join(os.tmpdir(), 'crossdrop-webtest-' + Date.now()));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  let srv = null;
  try {
    srv = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const file = path.resolve(ROOT, 'src', rel);
      if (!file.startsWith(path.resolve(ROOT, 'src') + path.sep) && file !== path.join(ROOT, 'src', 'index.html')) {
        res.writeHead(403); res.end(); return;
      }
      fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
        res.end(data);
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;

    const blockedBeacons = [];
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://static.cloudflareinsights.com/*', 'https://traffic-stats-5dv.pages.dev/*'] }, (details, cb) => {
      blockedBeacons.push(details.url);
      cb({ cancel: true });
    });

    const win = new BrowserWindow({ show: false, width: 1100, height: 800 });
    const cspErrors = [];
    win.webContents.on('console-message', (_e, level, message) => {
      const text = String(message || '');
      if (/content security policy/i.test(text)) cspErrors.push(text);
      void level;
    });
    await win.loadURL('http://127.0.0.1:' + port + '/');

    let code = '';
    for (let i = 0; i < 60; i += 1) {
      code = await win.webContents.executeJavaScript('window.CDApp && window.CDApp.code()');
      if (code && code.length === 8) break;
      await sleep(500);
    }
    const audit = await win.webContents.executeJavaScript(`({
      desktop: window.CDPlatform.isDesktop,
      version: document.getElementById('versionText').textContent,
      extras: window.__crossdropWebExtrasLoaded === true,
      cfScriptCount: document.querySelectorAll('script[src*="cloudflareinsights"]').length,
      status: CDApp.status(),
      code: CDApp.code()
    })`);
    console.log('WEB AUDIT ' + JSON.stringify(audit));
    if (audit.desktop !== false || audit.version !== 'CrossDrop 1.0.2 · 浏览器' && !audit.version.includes('1.0.2')) throw new Error('网页版平台/版本异常');
    if (!audit.extras || audit.cfScriptCount !== 1) throw new Error('网页版统计脚本未按预期加载');
    if (audit.code.length !== 8) throw new Error('网页版未分配到连接码');
    if (cspErrors.length) throw new Error('网页版存在 CSP 违规：' + cspErrors.join(' | '));
    if (!blockedBeacons.length) throw new Error('网页版访问统计 beacon 未发起请求');

    console.log('E2E WEB RESULT: PASS');
    win.destroy();
    srv.close();
    app.exit(0);
  } catch (error) {
    console.error('E2E WEB RESULT: FAIL — ' + (error && error.stack ? error.stack : error));
    if (srv) srv.close();
    app.exit(1);
  }
}

app.whenReady().then(run);
setTimeout(() => { console.error('E2E WEB RESULT: FAIL watchdog'); app.exit(2); }, 120000).unref();
