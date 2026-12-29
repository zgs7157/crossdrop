'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const WebSocket = require('ws');
const { createRelayServer } = require('../server');
const { sleep, poll, loadScript } = require('./helpers');

function rawClient(url) {
  const ws = new WebSocket(url);
  const inbox = [];
  const rawLog = [];
  ws.on('message', (d, isBinary) => {
    rawLog.push({ data: isBinary ? Buffer.from(d) : d.toString(), isBinary });
    if (!isBinary) {
      try { inbox.push(JSON.parse(d.toString())); } catch { inbox.push({ raw: d.toString() }); }
    } else {
      inbox.push({ binary: Buffer.from(d) });
    }
  });
  return { ws, inbox, rawLog };
}

function httpJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
  });
}

const base = (inst) => `ws://127.0.0.1:${inst.port}/ws`;

module.exports = function register(registerTest) {
  registerTest('服务端：鉴权拒绝、无主机提示、一对一 busy 隔离与防串线', async () => {
    const inst = createRelayServer({ port: 0, host: '127.0.0.1', token: 'secret', logger: () => {} });
    await inst.ready;
    const clients = [];
    try {
      const bad = rawClient(base(inst) + '?role=host&code=badbad22&token=wrong');
      clients.push(bad.ws);
      await poll('收到 token 错误帧', () => bad.inbox.find((m) => m.t === 'error'));
      assert.equal(bad.inbox.find((m) => m.t === 'error').reason, 'token');

      const missing = rawClient(base(inst) + '?role=guest&target=notthere&token=secret');
      clients.push(missing.ws);
      await poll('收到 no-host', () => missing.inbox.find((m) => m.t === 'error'));
      assert.equal(missing.inbox.find((m) => m.t === 'error').reason, 'no-host');

      const host = rawClient(base(inst) + '?role=host&code=abcd2345&token=secret');
      clients.push(host.ws);
      await poll('host 注册', () => host.inbox.find((m) => m.t === 'registered'));

      const g1 = rawClient(base(inst) + '?role=guest&target=abcd2345&token=secret');
      clients.push(g1.ws);
      await poll('g1 配对 ready', () => g1.inbox.some((m) => m.t === 'ready') && host.inbox.filter((m) => m.t === 'ready').length === 1);
      await sleep(100);
      let health = await httpJson(inst.port, '/health');
      assert.equal(health.pairs, 1);
      assert.equal(health.version, require('../server/package.json').version);

      /* 第二人挤入：必须 busy，不能顶掉也不能与 g1 串线 */
      const g2 = rawClient(base(inst) + '?role=guest&target=abcd2345&token=secret');
      clients.push(g2.ws);
      await poll('g2 收到 busy', () => g2.inbox.find((m) => m && m.t === 'error' && m.reason === 'busy'));
      await sleep(150);

      g1.ws.send('from-g1-only');
      host.ws.send('reply-to-g1');
      await sleep(150);
      assert.ok(host.rawLog.some((m) => !m.isBinary && m.data === 'from-g1-only'));
      assert.ok(g1.rawLog.some((m) => !m.isBinary && m.data === 'reply-to-g1'));
      assert.ok(!g2.rawLog.some((m) => m.data === 'from-g1-only' || m.data === 'reply-to-g1'), 'busy 客户端收不到会话数据');
      health = await httpJson(inst.port, '/health');
      assert.equal(health.pairs, 1);

      /* 内部拆会话指令只解绑，不转发给对端应用层 */
      const beforeHostStr = host.rawLog.filter((m) => !m.isBinary).length;
      host.ws.send(JSON.stringify({ t: '__relay_close' }));
      await poll('g1 收到对端关闭', () => g1.inbox.some((m) => m.t === 'peer-close'));
      await sleep(150);
      assert.ok(!g1.rawLog.some((m) => typeof m.data === 'string' && m.data.includes('__relay_close')), '内部帧未泄露给对端');
      assert.ok(host.rawLog.filter((m) => !m.isBinary).length >= beforeHostStr, 'host 套接字未关闭');
      health = await httpJson(inst.port, '/health');
      assert.equal(health.hosts, 1, 'host 注册保持在线');
      assert.equal(health.pairs, 0);

      /* g1 迟到 close 不影响新 guest G3 */
      g1.ws.close();
      const g3 = rawClient(base(inst) + '?role=guest&target=abcd2345&token=secret');
      clients.push(g3.ws);
      await poll('G3 可接入', () => g3.inbox.some((m) => m.t === 'ready'));
      await sleep(150);
      g3.ws.send('from-g3');
      await sleep(120);
      assert.ok(host.rawLog.some((m) => !m.isBinary && m.data === 'from-g3'));
      assert.ok(!g1.rawLog.some((m) => !m.isBinary && m.data === 'from-g3'));
      health = await httpJson(inst.port, '/health');
      assert.equal(health.pairs, 1);
      assert.equal(health.totalSessions, 2, '只有 g1 与 g3 两次成功配对计入累计会话');
    } finally {
      clients.forEach((ws) => { try { ws.terminate(); } catch {} });
      await inst.close();
    }
  });

  registerTest('relay-link：同一 host 多次接待会话无监听器叠加，手动断开保持主机在线', async () => {
    const inst = createRelayServer({ port: 0, host: '127.0.0.1', token: 't2', logger: () => {} });
    await inst.ready;
    const sandbox = loadScript('src/relay-link.js', { WebSocket });
    const CDRelay = sandbox.CDRelay;

    assert.equal(CDRelay.buildUrl('http://example.com:9000', { token: 'a b' }), 'ws://example.com:9000/ws?token=a+b');
    assert.equal(CDRelay.buildUrl('wss://example.com/custom', { code: 'ABC' }), 'wss://example.com/custom?code=ABC');

    let host = null;
    const guests = [];
    try {
      host = CDRelay.create({ url: base(inst), role: 'host', code: 'hostcode1', token: 't2' });
      await poll('host registered', () => true, 100, 10); /* 立即检查事件回调 */
      await new Promise((resolve) => host.on('registered', resolve));

      const sessions = [];
      host.on('connection', (s) => sessions.push(s));

      const g1 = CDRelay.create({ url: base(inst), role: 'guest', target: 'hostcode1', token: 't2' });
      guests.push(g1);
      const g1Session = await new Promise((resolve) => g1.on('connection', resolve));
      await poll('host 产生会话1', () => sessions.length === 1);

      let countOnH1 = 0;
      sessions[0].on('data', () => { countOnH1 += 1; });
      let countOnG1 = 0;
      g1Session.on('data', () => { countOnG1 += 1; });
      await poll('两端 open', () => sessions[0].open && g1Session.open);
      sessions[0].send(new Uint8Array([7, 7, 7]).buffer);
      g1Session.send('{"t":"hello","name":"x"}');
      await poll('双向数据到达', () => countOnH1 === 1 && countOnG1 === 1);

      /* 主动 close 会话：只断开 guest，host 套接字不重建 */
      sessions[0].close();
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(sessions[0].open, false);
      assert.equal(host.open, true, 'host 控制器保持连接');
      let health = await httpJson(inst.port, '/health');
      assert.equal(health.hosts, 1);
      assert.equal(health.pairs, 0);

      const g2 = CDRelay.create({ url: base(inst), role: 'guest', target: 'hostcode1', token: 't2' });
      guests.push(g2);
      const g2Session = await new Promise((resolve) => g2.on('connection', resolve));
      await poll('host 产生会话2', () => sessions.length === 2);
      await poll('会话2 open', () => sessions[1].open && g2Session.open);

      let countOnH2 = 0;
      sessions[1].on('data', () => { countOnH2 += 1; });
      g2Session.send('ping-second-session');
      await poll('会话2 数据到达', () => countOnH2 === 1);
      assert.equal(countOnH1, 1, '旧会话关闭后不再收到新会话数据（无监听器泄漏）');
      assert.equal(countOnG1, 1, '新会话数据不串到旧 guest');
      health = await httpJson(inst.port, '/health');
      assert.equal(health.hosts, 1);
    } finally {
      guests.forEach((g) => g.close());
      if (host) host.close();
      await sleep(80);
      await inst.close();
    }
  });

  registerTest('relay-link：连接建立前就 close 的 WebSocket 不会事后偷连', async () => {
    let openedCount = 0;
    let closedCount = 0;
    class FakeWS {
      constructor() { this.readyState = 0; setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; openedCount += 1; if (this.onopen) this.onopen(); } }, 30); }
      send() {}
      close() { closedCount += 1; this.readyState = 3; if (this.onclose) setTimeout(() => this.onclose({ code: 1000 }), 5); }
    }
    const sandbox = loadScript('src/relay-link.js', { WebSocket: FakeWS });
    const link = sandbox.CDRelay.create({ url: 'ws://127.0.0.1:1/ws', role: 'guest', target: 'abc' });
    await sleep(10);
    link.close();
    await sleep(60);
    assert.equal(openedCount, 0);
    assert.ok(closedCount >= 1);
  });

  registerTest('服务端打包：ZIP 根结构正确，解压到无上级 package.json 目录独立启动并返回版本', async () => {
    execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'package-server.js')], { stdio: 'pipe' });
    const zipPath = path.join(__dirname, '..', 'CrossDrop-Server-' + require('../server/package.json').version + '.zip');
    assert.ok(fs.existsSync(zipPath) && fs.statSync(zipPath).size > 3000);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-standalone-'));
    const extractDir = path.join(tmpRoot, 'srv');
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xf', zipPath, '-C', extractDir], { stdio: 'pipe' });
    assert.deepEqual(fs.readdirSync(extractDir).sort(), ['README.md', 'index.js', 'package.json']);
    fs.symlinkSync(path.join(__dirname, '..', 'node_modules'), path.join(extractDir, 'node_modules'), 'junction');

    const proc = spawn(process.execPath, ['index.js', '--port', '0', '--token', 'x'], { cwd: extractDir, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    try {
      await poll('独立服务输出监听端口', () => /监听端口 \d+/.exec(stdout), 8000);
      const port = Number(/监听端口 (\d+)/.exec(stdout)[1]);
      const health = await httpJson(port, '/health');
      assert.equal(health.ok, true);
      assert.equal(health.version, require('../server/package.json').version);
      /* /healthabc 不应误判为健康接口 */
      const notHealth = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/health-foo' }, (res) => {
          let b = '';
          res.on('data', (c) => { b += c; });
          res.on('end', () => { try { JSON.parse(b); resolve('json'); } catch { resolve('text'); } });
        }).on('error', reject);
      });
      assert.equal(notHealth, 'text');
    } finally {
      proc.kill();
      await new Promise((r) => { proc.on('close', r); setTimeout(r, 1500); });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
};
