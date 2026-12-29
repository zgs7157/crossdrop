'use strict';

/* Electron 多窗口回归测试：真实 UI + IPC 落盘 + 自建中继服务 */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const { app, BrowserWindow, session } = require('electron');

const LOG_FILE = path.join(__dirname, '..', 'e2e-regression.log');
try { fs.unlinkSync(LOG_FILE); } catch {}
function log() {
  const line = '[' + new Date().toISOString().slice(11, 23) + '] ' + Array.from(arguments).join(' ') + '\n';
  fs.appendFileSync(LOG_FILE, line, 'utf8');
  process.stdout.write(line);
}

const TMP = path.join(os.tmpdir(), 'crossdrop-reg-' + Date.now());
const OUT = path.join(TMP, 'out');
const OUT2 = path.join(TMP, 'out2');
fs.mkdirSync(path.join(TMP, 'userData'), { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(OUT2, { recursive: true });
app.setPath('userData', path.join(TMP, 'userData'));

require('../electron/main.js');
const { createRelayServer } = require('../server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function poll(label, fn, timeout = 45000, interval = 300) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await sleep(interval);
  }
  throw new Error('等待超时：' + label + (lastErr ? ' / ' + lastErr.message : ''));
}

function evalJs(win, code) {
  return win.webContents.executeJavaScript(code, true);
}

function watch(tag, win) {
  win.webContents.on('console-message', (event, level, message) => {
    const text = event && typeof event === 'object' && event.message ? event.message : message;
    log(tag + ' console[' + level + ']> ' + text);
  });
  win.webContents.on('render-process-gone', (e, details) => {
    log(tag + ' render-process-gone ' + JSON.stringify(details));
  });
}

async function makeWindow(tag) {
  const win = new BrowserWindow({
    show: false,
    width: 1160,
    height: 850,
    webPreferences: {
      backgroundThrottling: false,
      preload: path.join(__dirname, '..', 'electron', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  watch(tag, win);
  await win.loadFile(path.join(__dirname, '..', 'src', 'index.html'));
  await poll(tag + ' 引擎就绪', async () => {
    return evalJs(win, '!!(window.CDApp && window.CDApp.code() && window.CDApp.code().length === 8)');
  }, 30000);
  return win;
}

function expectedHash(size, seed) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) buf[i] = (i * 17 + seed) % 251;
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function fileHash(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

function health(port) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

async function run() {
  let server = null;
  const windows = [];
  try {
    server = createRelayServer({ port: 0, host: '127.0.0.1', token: 'reg-token', logger: () => {} });
    await server.ready;
    log('中继服务已启动，端口 ' + server.port);

    const a = await poll('主窗口 A', () => BrowserWindow.getAllWindows()[0], 30000, 250);
    windows.push(a);
    watch('A', a);
    if (a.webContents.isLoading()) await new Promise((r) => a.webContents.once('did-finish-load', r));

    const settings = {
      saveDir: OUT,
      relayUrl: 'ws://127.0.0.1:' + server.port + '/ws',
      relayToken: 'reg-token',
      linkMode: 'relay',
      signalMode: 'custom',
      signalHost: '127.0.0.1',
      signalPort: 9,
      signalSecure: false
    };
    await evalJs(a, 'window.crossdrop.setSettings(' + JSON.stringify(settings) + ')');
    await a.webContents.reload();
    await new Promise((r) => a.webContents.once('did-finish-load', r));

    const b = await makeWindow('B');
    windows.push(b);

    /* 桌面端绝不能触发任何网页统计脚本 */
    for (const [tag, w] of [['A', a], ['B', b]]) {
      const audit = await evalJs(w, '({ ts: localStorage.getItem("ts-vid"), norm: typeof window.__normalizeRegion, cfScripts: document.querySelectorAll("script[src*=cloudflareinsights]").length, version: document.getElementById("versionText").textContent })');
      log(tag + ' 脚本审计 ' + JSON.stringify(audit));
      if (audit.ts !== null || audit.norm !== 'undefined' || audit.cfScripts !== 0 || !audit.version.includes(require('../package.json').version)) {
        throw new Error(tag + ' 桌面端存在网页脚本污染或版本不对');
      }
    }

    let trackingRequests = 0;
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://static.cloudflareinsights.com/*', 'https://traffic-stats-5dv.pages.dev/*'] }, (_d, cb) => {
      trackingRequests += 1;
      cb({ cancel: true });
    });

    const codeA = await poll('A 连接码', () => evalJs(a, 'CDApp.code()'));
    await poll('B 连接码', () => evalJs(b, 'CDApp.code()'));
    await poll('A 就绪', async () => (await evalJs(a, 'CDApp.status()')).includes('就绪'));
    log('A 连接码 ' + codeA);

    assertConnect: {
      const ok = await evalJs(b, 'CDApp.connect(' + JSON.stringify(codeA) + ')');
      if (!ok) throw new Error('B connect 返回 false');
    }
    await poll('A-B 中继通道建立', async () => (await evalJs(a, 'CDApp.connected()')) && (await evalJs(b, 'CDApp.connected()')), 30000, 400);
    log('A-B 已连接');

    /* 1. 多文件混合批次（特殊文件名 + 0字节 + 8MB 跨片） */
    await evalJs(a, `(function(){
      function mk(size, seed){ const u = new Uint8Array(size); for(let i=0;i<size;i++) u[i]=(i*17+seed)%251; return u; }
      const f1 = new File([mk(65537,1)], '台湾-TW-样本.bin');
      const f2 = new File([mk(0,2)], 'empty.txt');
      const f3 = new File([mk(23,3)], '.gitignore');
      const f4 = new File([mk(44,4)], 'CON.txt');
      const f5 = new File([mk(${8 * 1024 * 1024 + 123},5)], 'big.bin');
      const f6 = new File([mk(777,6)], 'inner.txt');
      Object.defineProperty(f6, 'webkitRelativePath', { value: '资料/子目录/inner.txt', configurable: true });
      CDApp.addFiles([f1,f2,f3,f4,f5,f6]);
    })()`);
    await evalJs(a, 'CDApp.send()');
    await poll('B 首批弹出确认框且未收数据', async () => {
      const st = await evalJs(b, '({ open: document.getElementById("recvConfirmDialog").open, bid: CDApp.pendingConfirm(), recv: CDApp.recv().length })');
      const btnText = await evalJs(a, 'document.getElementById("btnSend").textContent');
      return st.open && st.bid && st.recv === 0 && btnText.includes('等待确认') ? st : null;
    }, 10000, 100);
    await sleep(200);
    b.show();
    await sleep(500);
    const shot = await b.webContents.capturePage();
    fs.writeFileSync(path.join(__dirname, '..', 'docs', 'screenshot-4-confirm.png'), shot.toPNG());
    b.hide();
    log('接收确认弹窗截图已保存，点击「接收」');
    await evalJs(b, 'document.getElementById("btnConfirmAccept").click()');
    await poll('首批确认后弹窗关闭', () => evalJs(b, '!document.getElementById("recvConfirmDialog").open'), 5000, 100);
    await poll('首批 6 个全部发送完成', async () => {
      const q = await evalJs(a, 'CDApp.queue()');
      return q.length === 6 && q.every((x) => x.state === 'done') && !(await evalJs(a, 'CDApp.isSending()'));
    }, 60000, 500);
    await poll('B 收到 6 个 done', async () => (await evalJs(b, 'CDApp.recv()')).filter((x) => x.state === 'done').length === 6, 15000);

    const recvList = await evalJs(b, 'CDApp.recv()');
    const findRecv = (name) => recvList.find((x) => x.name === name && x.state === 'done');
    const checks = [
      [findRecv('台湾-TW-样本.bin'), 65537, expectedHash(65537, 1)],
      [findRecv('empty.txt'), 0, expectedHash(0, 2)],
      [findRecv('.gitignore'), 23, expectedHash(23, 3)],
      [findRecv('big.bin'), 8 * 1024 * 1024 + 123, expectedHash(8 * 1024 * 1024 + 123, 5)]
    ];
    for (const [item, size, hash] of checks) {
      if (!item || !fs.existsSync(item.path)) throw new Error('缺少接收文件：' + JSON.stringify(item));
      if (fs.statSync(item.path).size !== size || fileHash(item.path) !== hash) {
        throw new Error('文件大小或哈希不一致：' + item.name + ' ' + item.path);
      }
      if (item.name === '台湾-TW-样本.bin' && path.basename(item.path) !== '台湾-TW-样本.bin') {
        throw new Error('文件名被篡改：' + item.path);
      }
    }
    const conItem = findRecv('CON.txt');
    if (!conItem || !fs.existsSync(conItem.path) || path.basename(conItem.path) === 'CON.txt') {
      throw new Error('Windows 保留名未正确转义：' + JSON.stringify(conItem));
    }
    const innerExpected = path.join(OUT, '资料', '子目录', 'inner.txt');
    if (!fs.existsSync(innerExpected) || fileHash(innerExpected) !== expectedHash(777, 6)) {
      throw new Error('文件夹相对路径未还原：' + innerExpected);
    }
    log('首批 6 文件落盘与哈希全部通过，文件名未被篡改');

    /* 1b. 界面点击「拒绝」：发送端恢复 pending、接收端零落盘零列表项，移除按钮清理 */
    await evalJs(a, `CDApp.addFiles([new File([new Uint8Array(321).fill(7)], '拒绝-不该落盘.txt')])`);
    await evalJs(a, 'CDApp.send()');
    await poll('B 弹出拒绝测试确认框', () => evalJs(b, 'Boolean(document.getElementById("recvConfirmDialog").open && CDApp.pendingConfirm())'), 10000, 100);
    const descText = await evalJs(b, 'document.getElementById("confirmDesc").textContent + "|" + document.getElementById("confirmFileList").textContent');
    if (!descText.includes('拒绝-不该落盘.txt')) throw new Error('确认弹窗未展示待确认文件名：' + descText);
    await evalJs(b, 'document.getElementById("btnConfirmReject").click()');
    await poll('A 拒绝后队列恢复 pending 可重发', async () => {
      const q = await evalJs(a, 'CDApp.queue()');
      const item = q.find((x) => x.name === '拒绝-不该落盘.txt');
      return item && item.state === 'pending' && !(await evalJs(a, 'CDApp.isSending()')) ? item : null;
    }, 10000, 150);
    await sleep(300);
    if (await evalJs(b, 'document.getElementById("recvConfirmDialog").open')) throw new Error('拒绝后接收端确认弹窗未关闭');
    const afterRejectRecv = await evalJs(b, 'CDApp.recv()');
    if (afterRejectRecv.some((x) => x.name === '拒绝-不该落盘.txt')) throw new Error('拒绝后接收列表不应出现该文件');
    if (walkFiles(OUT).some((p) => path.basename(p).includes('拒绝-不该落盘') || p.endsWith('.part'))) {
      throw new Error('拒绝后磁盘上出现了被拒绝文件或 .part 残留');
    }
    await evalJs(a, `(function(){
      const item = CDApp.queue().find(x => x.name === '拒绝-不该落盘.txt');
      if (item) { const btn = document.querySelector('.queue-item[data-id="' + item.id + '"] .item-action'); if (btn) btn.click(); }
    })()`);
    log('界面「拒绝」确认 + 队列保留 + 零落盘验证通过');

    /* 2. 同批次同名文件自动改名 */
    await evalJs(a, `(function(){
      const u1 = new Uint8Array(111).fill(11);
      const u2 = new Uint8Array(222).fill(22);
      CDApp.addFiles([new File([u1], '同名.txt'), new File([u2], '同名.txt')]);
    })()`);
    await evalJs(a, 'CDApp.send()');
    await poll('B 同名批次确认框', () => evalJs(b, 'Boolean(document.getElementById("recvConfirmDialog").open && CDApp.pendingConfirm())'), 10000, 100);
    await evalJs(b, 'document.getElementById("btnConfirmAccept").click()');
    await poll('同名两文件发送完成', async () => (await evalJs(a, 'CDApp.queue()')).every((x) => x.state === 'done') && !(await evalJs(a, 'CDApp.isSending()')), 30000);
    await sleep(300);
    const samePaths = (await evalJs(b, 'CDApp.recv()')).filter((x) => x.name === '同名.txt' && x.state === 'done').map((x) => x.path);
    if (samePaths.length !== 2 || samePaths[0] === samePaths[1] || !samePaths.every((p) => fs.existsSync(p))) {
      throw new Error('同名文件未分别保存：' + JSON.stringify(samePaths));
    }
    log('同名文件分别保存通过：' + samePaths.join(' | '));

    /* 3. 第三人挤入同一个码：收到 busy，绝不影响现有 A-B 会话 */
    const c = await makeWindow('C');
    windows.push(c);
    await evalJs(c, 'CDApp.connect(' + JSON.stringify(codeA) + ')');
    await poll('C 提示对方正忙', async () => {
      const st = await evalJs(c, 'CDApp.status()');
      return st.includes('其他设备') || !(await evalJs(c, 'CDApp.connected()')) && st.includes('连接');
    }, 15000, 300);
    await sleep(800);
    if (!(await evalJs(a, 'CDApp.connected()')) || !(await evalJs(b, 'CDApp.connected()')) || (await evalJs(c, 'CDApp.connected()'))) {
      throw new Error('第三人挤入后原连接或隔离状态异常');
    }
    c.close();
    log('第三人 busy 隔离通过，原会话未受影响');

    /* 4. 手动断开后主机位仍在，立即重连同主机并反向传文件 */
    const beforeHosts = (await health(server.port)).hosts;
    await evalJs(a, 'CDApp.disconnect()');
    await evalJs(b, 'CDApp.disconnect()');
    await poll('两端断开 UI 复位', async () => {
      const okA = !(await evalJs(a, 'CDApp.connected()')) && (await evalJs(a, 'document.getElementById("sessionBar").hidden')) && !(await evalJs(a, 'document.getElementById("btnConnect").disabled'));
      const okB = !(await evalJs(b, 'CDApp.connected()'));
      return okA && okB;
    }, 5000, 100);
    await sleep(200);
    const afterHealth = await health(server.port);
    if (afterHealth.hosts !== 2 || afterHealth.pairs !== 0) {
      throw new Error('手动断开后 A/B 主机注册应保持 2 个在线：before=' + beforeHosts + ' after=' + JSON.stringify(afterHealth));
    }
    log('断开后主机仍在线 hosts=' + afterHealth.hosts + '，立即重连');

    await evalJs(b, 'CDApp.connect(' + JSON.stringify(codeA) + ')');
    await poll('同主机立即重连成功', async () => (await evalJs(a, 'CDApp.connected()')) && (await evalJs(b, 'CDApp.connected()')), 6000, 200);
    await evalJs(b, `(function(){
      const u = new Uint8Array(100003); for(let i=0;i<u.length;i++) u[i]=(i*17+7)%251;
      CDApp.addFiles([new File([u], 'reverse-台湾.bin')]);
      CDApp.send();
    })()`);
    await poll('A 反向文件确认框弹出', () => evalJs(a, 'Boolean(document.getElementById("recvConfirmDialog").open && CDApp.pendingConfirm())'), 10000, 100);
    await evalJs(a, 'document.getElementById("btnConfirmAccept").click()');
    await poll('反向文件接收完成', async () => {
      const list = await evalJs(a, 'CDApp.recv()');
      const f = list.filter((x) => x.name === 'reverse-台湾.bin');
      return f.length === 1 && f[0].state === 'done' ? f[0] : null;
    }, 15000).then((item) => {
      if (fs.statSync(item.path).size !== 100003 || fileHash(item.path) !== expectedHash(100003, 7)) {
        throw new Error('重连后反向文件校验失败');
      }
    });
    log('同主机重连 + 反向文件哈希通过（无重复监听）');

    /* 5. 等待对方确认时取消：发送端回 pending，接收端确认弹窗自动关闭且无残留 */
    const cancelName = 'cancel-unique-32mb.bin';
    await evalJs(a, `(function(){
      const u = new Uint8Array(32 * 1024 * 1024); for(let i=0;i<u.length;i+=4096) u[i]=i%255;
      CDApp.addFiles([new File([u], '${cancelName}')]);
      CDApp.send();
    })()`);
    await poll('B 取消测试确认框弹出', () => evalJs(b, 'Boolean(document.getElementById("recvConfirmDialog").open && CDApp.pendingConfirm())'), 10000, 100);
    await evalJs(a, 'CDApp.cancel()');
    await poll('取消后发送结束', () => evalJs(a, '!CDApp.isSending()'), 15000, 100);
    await poll('取消后接收端确认弹窗自动关闭', () => evalJs(b, '!document.getElementById("recvConfirmDialog").open'), 5000, 100);
    await sleep(600);
    const cancelQueue = (await evalJs(a, 'CDApp.queue()')).find((x) => x.name === cancelName);
    if (!cancelQueue || cancelQueue.state !== 'pending') {
      throw new Error('取消后队列状态应为 pending 可重发：' + JSON.stringify(cancelQueue));
    }
    const btnState = await evalJs(a, '({ text: document.getElementById("btnSend").textContent, disabled: document.getElementById("btnSend").disabled })');
    if (btnState.text !== '发送全部' || btnState.disabled) throw new Error('取消后发送按钮状态异常：' + JSON.stringify(btnState));
    const leftovers = walkFiles(OUT).filter((p) => p.includes('cancel-unique-32mb') || p.endsWith('.part'));
    if (leftovers.length) throw new Error('取消后存在残留文件：' + leftovers.join(', '));
    log('取消发送状态与残留清理通过');

    /* 6. 保存设置重启引擎后 UI 状态复位，保存目录随“保存”生效、取消不生效 */
    await evalJs(a, 'document.getElementById("btnSettings").click()');
    await evalJs(a, `document.getElementById("inpSaveDir").value = ${JSON.stringify(OUT2)}; document.getElementById("btnSaveSettings").click()`);
    await poll('保存设置后连接状态复位', async () => {
      return !(await evalJs(a, 'CDApp.connected()')) && (await evalJs(a, 'document.getElementById("sessionBar").hidden')) && !(await evalJs(a, 'document.getElementById("btnConnect").disabled')) && !(await evalJs(a, 'document.getElementById("settingsDialog").open'));
    }, 8000, 100);
    const newDir = await evalJs(a, 'CDApp.saveDir()');
    if (path.resolve(newDir) !== path.resolve(OUT2)) throw new Error('保存目录未随表单保存：' + newDir);
    await poll('新引擎拿到中继连接码并重新就绪', async () => (await evalJs(a, 'CDApp.status()')).includes('就绪'), 15000);

    await evalJs(a, 'document.getElementById("btnSettings").click()');
    await evalJs(a, `document.getElementById("inpSaveDir").value = ${JSON.stringify(path.join(TMP, 'should-not-save'))}; document.getElementById("settingsDialog").close("cancel")`);
    if (path.resolve(await evalJs(a, 'CDApp.saveDir()')) !== path.resolve(OUT2)) throw new Error('取消设置后目录仍被改动');
    log('设置保存/取消与 UI 复位通过');

    if (trackingRequests !== 0) throw new Error('桌面端发出了网页统计请求：' + trackingRequests);
    const partLeft = walkFiles(OUT).concat(walkFiles(OUT2)).filter((p) => p.endsWith('.part'));
    if (partLeft.length) throw new Error('最终仍存在 .part 残留：' + partLeft.join(', '));

    log('E2E REGRESSION RESULT: PASS');
    server.close().then(() => app.exit(0));
  } catch (error) {
    log('E2E REGRESSION RESULT: FAIL — ' + (error && error.stack ? error.stack : error));
    if (server) server.close();
    app.exit(1);
  }
}

const watchdog = setTimeout(() => {
  log('E2E REGRESSION RESULT: FAIL — 看门狗超时 240s');
  app.exit(2);
}, 240000);
watchdog.unref();

app.whenReady().then(run);
