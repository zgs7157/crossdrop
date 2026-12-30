'use strict';

/* 手机原生桥端到端测试：
 *  - 窗口 A 模拟 Android 原生桥（window.CDNativeAndroid），窗口 B 模拟 iOS 原生桥（webkit.messageHandlers）
 *  - 两边都从真实磁盘 outbox 目录按偏移读取源文件（虚拟 File.slice().arrayBuffer()）
 *  - 两边都把接收数据流式写入真实 .part 文件并在字节核对后改名
 *  - 走本地自建中继（linkMode=relay），验证：接收确认前零落盘 -> 拒绝不写入可重发 -> 接受后 SHA-256 一致 */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { app, BrowserWindow } = require('electron');

const PORT = 19321;
const TOKEN = 'e2e-mobile-token';
const TMP = path.join(os.tmpdir(), 'cd-mobile-e2e-' + Date.now());
fs.mkdirSync(path.join(TMP, 'userData'), { recursive: true });
app.setPath('userData', path.join(TMP, 'userData'));
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

const RESULT_FILE = process.env.CD_MOBILE_E2E_RESULT || path.join(TMP, 'result.txt');
const logLines = [];
function log(msg) {
  logLines.push(msg);
  try { fs.writeFileSync(RESULT_FILE, logLines.join('\n'), 'utf8'); } catch (_) {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function poll(label, fn, timeout = 90000, interval = 250) {
  const start = Date.now();
  let lastErr = '';
  while (Date.now() - start < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e && e.message ? e.message : String(e);
    }
    await sleep(interval);
  }
  throw new Error('超时等待：' + label + (lastErr ? ' / ' + lastErr : ''));
}

function writePatternFile(filePath, size) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'w');
  const chunkSize = 1024 * 1024;
  const buf = Buffer.alloc(chunkSize);
  let offset = 0;
  while (offset < size) {
    const len = Math.min(chunkSize, size - offset);
    for (let i = 0; i < len; i += 1) {
      buf[i] = ((offset + i) * 31 + ((offset + i) >>> 13)) % 256;
    }
    fs.writeSync(fd, buf, 0, len);
    offset += len;
  }
  fs.closeSync(fd);
}

function sha256(filePath) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function listFilesRecursive(dir) {
  const out = [];
  const walk = (d, rel) => {
    if (!fs.existsSync(d)) return;
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      const r = rel ? rel + '/' + f : f;
      if (fs.statSync(p).isDirectory()) walk(p, r);
      else out.push({ rel: r, path: p });
    }
  };
  walk(dir, '');
  return out;
}

async function createMobileWindow(name, kind) {
  const root = path.join(TMP, name);
  fs.mkdirSync(path.join(root, 'inbox'), { recursive: true });
  fs.mkdirSync(path.join(root, 'outbox'), { recursive: true });
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({
    relayUrl: 'ws://127.0.0.1:' + PORT + '/ws',
    relayToken: TOKEN,
    linkMode: 'relay',
    autoAccept: false
  }), 'utf8');

  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, 'native-preload.js'),
      contextIsolation: false,
      nodeIntegration: true,
      sandbox: false,
      backgroundThrottling: false,
      additionalArguments: ['--cd-root=' + root, '--cd-kind=' + kind]
    }
  });
  win.webContents.on('console-message', (ev, level, msg) => {
    if (level >= 2) log(`[${name} console] ${msg}`);
  });
  await win.loadFile(path.join(__dirname, '..', '..', 'src', 'index.html'));
  await poll(name + ' CDApp 就绪', () => win.webContents.executeJavaScript('!!(window.CDApp && CDPlatform && CDPlatform.isNativeMobile)'));
  log(`${name} 原生模式就绪：kind=${kind} isNativeMobile=${await win.webContents.executeJavaScript('CDPlatform.isNativeMobile')} nativePlatform=${await win.webContents.executeJavaScript('CDPlatform.nativePlatform')}`);
  return { win, root };
}

function startRelayServer() {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', '..', 'server', 'index.js'), '--port', String(PORT), '--token', TOKEN], {
    env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stdout.on('data', (d) => log('server> ' + String(d).trim()));
  proc.stderr.on('data', (d) => log('server! ' + String(d).trim()));
  return proc;
}

app.whenReady().then(async () => {
  let server = null;
  let A = null;
  let B = null;
  let exitCode = 1;
  try {
    server = startRelayServer();
    await sleep(1200);

    A = await createMobileWindow('android-device', 'android');
    B = await createMobileWindow('ios-device', 'ios');

    const codeA = await poll('A 房间码', () => A.win.webContents.executeJavaScript('CDApp.code()'));
    await poll('B 房间码', () => B.win.webContents.executeJavaScript('CDApp.code()'));
    log('房间码 A=' + codeA);

    // A 连 B
    const codeB = await B.win.webContents.executeJavaScript('CDApp.code()');
    await A.win.webContents.executeJavaScript(`CDApp.connect(${JSON.stringify(codeB)})`);
    await poll('双向已连接', async () => {
      const ca = await A.win.webContents.executeJavaScript('CDApp.connected()');
      const cb = await B.win.webContents.executeJavaScript('CDApp.connected()');
      return ca && cb;
    }, 45000);
    log('两台原生模拟设备已通过本地中继建立连接');

    // ---- 场景 1：iOS B 发文件夹（48MB 视频 + 1KB 说明 + 子目录嵌套 + 0字节文件） -> Android A 接收确认 ----
    writePatternFile(path.join(B.root, 'outbox', '旅行视频.mp4'), 48 * 1024 * 1024);
    writePatternFile(path.join(B.root, 'outbox', '相册', 'photo-01.jpg'), 1024 * 333);
    writePatternFile(path.join(B.root, 'outbox', '相册', '说明.txt'), 2048);
    fs.writeFileSync(path.join(B.root, 'outbox', '零字节.bin'), Buffer.alloc(0));

    // 点击真实“文件夹”按钮触发原生 pickFolder 链路
    await B.win.webContents.executeJavaScript(`document.getElementById('btnPickFolder').click()`);
    await poll('B 原生选目录进入队列', async () => (await B.win.webContents.executeJavaScript('CDApp.queue().length')) >= 1, 15000);
    const qB = await B.win.webContents.executeJavaScript('CDApp.queue()');
    log('B 选中文件数：' + qB.length + '（' + qB.map((x) => x.name + ':' + x.size).join(', ') + '）');

    // 先只放 1 个文件测拒绝流程？直接把整个 outbox 选上测确认与零落盘
    await B.win.webContents.executeJavaScript('CDApp.send()');
    await poll('A 弹出接收确认', async () => {
      const p = await A.win.webContents.executeJavaScript('CDApp.pendingConfirm()');
      return !!p;
    }, 30000);
    await sleep(1200);
    const inboxBeforeAccept = listFilesRecursive(path.join(A.root, 'inbox')).filter((f) => !f.rel.endsWith('.part'));
    if (inboxBeforeAccept.length !== 0) throw new Error('用户确认前就出现了完成文件！');
    log('确认前 A 收件箱完成文件数为 0（符合预期）');

    // 第一次拒绝 -> 发送方回到 pending，接收方不落盘
    await A.win.webContents.executeJavaScript('CDApp.respondRecv(false)');
    await sleep(1500);
    const qAfterReject = await B.win.webContents.executeJavaScript('CDApp.queue()');
    log('拒绝后 B 发送队列状态：' + qAfterReject.map((x) => x.name + '=' + x.state).join(','));
    if (!qAfterReject.some((x) => x.state === 'pending')) {
      throw new Error('拒绝接收后发送队列未保留 pending 可重发状态：' + JSON.stringify(qAfterReject));
    }
    const aFilesAfterReject = listFilesRecursive(path.join(A.root, 'inbox')).filter((f) => !f.rel.endsWith('.part'));
    if (aFilesAfterReject.length !== 0) throw new Error('拒绝后 A 仍产生了完成文件！');

    // 重新发送并确认接收
    await B.win.webContents.executeJavaScript('CDApp.send()');
    await poll('A 第二次弹出确认', () => A.win.webContents.executeJavaScript('!!CDApp.pendingConfirm()'), 30000);
    await A.win.webContents.executeJavaScript('CDApp.respondRecv(true)');
    await poll('A 全部接收完成', async () => {
      const r = await A.win.webContents.executeJavaScript('CDApp.recv()');
      if (!r.length) return false;
      const done = r.filter((x) => x.state === 'done').length;
      const failed = r.filter((x) => x.state === 'error').length;
      if (failed > 0) throw new Error('A 有 ' + failed + ' 个文件接收失败：' + JSON.stringify(r));
      return done === qB.length;
    }, 180000, 400);

    const aFiles = listFilesRecursive(path.join(A.root, 'inbox'));
    if (aFiles.some((f) => f.rel.endsWith('.part'))) throw new Error('A 目录残留 .part 临时文件');
    for (const f of aFiles) {
      const orig = path.join(B.root, 'outbox', f.rel);
      if (!fs.existsSync(orig)) throw new Error('A 多出了未知文件：' + f.rel);
      if (sha256(orig) !== sha256(f.path)) throw new Error('SHA-256 不一致：' + f.rel);
    }
    if (aFiles.length !== qB.length) throw new Error(`A 收到文件数 ${aFiles.length} != 预期 ${qB.length}（缺少相对子目录？检查 rel 传递）`);
    log(`场景1通过：B(iOS)->A(Android) 共 ${aFiles.length} 个文件（含相对目录/0字节/中文名/48MB大文件）全部 SHA-256 一致，零临时残留`);

    // 清空 A 队列避免影响场景2
    await A.win.webContents.executeJavaScript(`document.getElementById('btnClearQueue').click()`).catch(() => {});

    // ---- 场景 2：Android A 发 120MB 大文件 -> iOS B 流式落盘并校验 ----
    const bigSize = 120 * 1024 * 1024 + 777; // 故意非 64KB 整数倍
    writePatternFile(path.join(A.root, 'outbox', '超大安装包.bin'), bigSize);

    // 重新走 B 的“选文件”？不，由 A 发送新选文件：先清 A 队列再用按钮选文件（outbox 现在只有这一个文件）
    await A.win.webContents.executeJavaScript(`document.getElementById('btnPick').click()`);
    await poll('A 原生选文件进入队列', async () => {
      const q = await A.win.webContents.executeJavaScript('CDApp.queue()');
      return q.some((x) => x.name === '超大安装包.bin' && x.size === bigSize);
    }, 20000);

    await A.win.webContents.executeJavaScript('CDApp.send()');
    await poll('B 弹出确认', () => B.win.webContents.executeJavaScript('!!CDApp.pendingConfirm()'), 30000);
    await B.win.webContents.executeJavaScript('CDApp.respondRecv(true)');
    await poll('B 120MB 接收完成', async () => {
      const r = await B.win.webContents.executeJavaScript('CDApp.recv()');
      const big = r.find((x) => x.name === '超大安装包.bin');
      if (!big) return false;
      if (big.state === 'error') throw new Error('B 接收报错：' + JSON.stringify(big));
      return big.state === 'done';
    }, 240000, 500);

    const bFiles = listFilesRecursive(path.join(B.root, 'inbox'));
    if (bFiles.some((f) => f.rel.endsWith('.part'))) throw new Error('B 目录残留 .part 临时文件');
    const receivedBig = bFiles.find((f) => f.rel === '超大安装包.bin');
    if (!receivedBig) throw new Error('B 收件箱未找到 超大安装包.bin：' + JSON.stringify(bFiles));
    const origBigHash = sha256(path.join(A.root, 'outbox', '超大安装包.bin'));
    const gotBigHash = sha256(receivedBig.path);
    if (origBigHash !== gotBigHash) throw new Error('120MB 文件 SHA-256 不一致！');
    log(`场景2通过：A(Android)->B(iOS) 120MB+777B 非整除大文件 SHA-256 完全一致（${gotBigHash.slice(0, 16)}…）`);

    log('ALL MOBILE BRIDGE E2E PASSED');
    exitCode = 0;
  } catch (err) {
    log('E2E FAILED: ' + (err && err.stack ? err.stack : String(err)));
  } finally {
    try { if (A) A.win.destroy(); } catch (_) {}
    try { if (B) B.win.destroy(); } catch (_) {}
    try { if (server) server.kill(); } catch (_) {}
    log('exitCode=' + exitCode);
    fs.writeFileSync(RESULT_FILE, logLines.join('\n'), 'utf8');
    // 保留失败现场方便排查，成功也清理过大的临时文件以免占满系统盘
    if (exitCode === 0) {
      try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
      try { fs.writeFileSync(process.env.CD_MOBILE_E2E_RESULT || path.join(os.tmpdir(), 'cd-mobile-e2e-last.txt'), logLines.join('\n'), 'utf8'); } catch (_) {}
    }
    app.exit(exitCode);
  }
});
