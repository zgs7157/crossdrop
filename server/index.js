'use strict';

/*
 * CrossDrop 自建服务：信令 + 中继二合一。
 *
 *   node server/index.js --port 9000 --token 你的口令
 *
 * 只依赖 ws，不依赖任何第三方云服务。
 * 既可整仓运行，也可把 server/ 单独解压部署运行。
 */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer } = require('ws');

const MAX_PAYLOAD = 1024 * 1024 * 4;
const MAX_PARTNER_BUFFER = 16 * 1024 * 1024;
const LOW_PARTNER_BUFFER = 8 * 1024 * 1024;
const INTERNAL_CLOSE = '__relay_close';

function arg(argv, name, fallback) {
  const index = argv.indexOf('--' + name);
  if (index >= 0 && argv[index + 1]) return argv[index + 1];
  const inline = argv.find((item) => item.startsWith('--' + name + '='));
  if (inline) return inline.split('=').slice(1).join('=');
  return fallback;
}

function resolveVersion() {
  /* 独立 zip 解压后 package.json 与 index.js 同级；整仓运行时上级还有根 package.json */
  try {
    const local = require('./package.json').version;
    if (local) return local;
  } catch {
    /* 继续找上级 */
  }
  try {
    return require('../package.json').version || 'unknown';
  } catch {
    return 'unknown';
  }
}

function createRelayServer(options) {
  const opts = options || {};
  const PORT = Number(opts.port ?? process.env.CROSSDROP_PORT ?? 9000);
  const HOST = opts.host || '0.0.0.0';
  const TOKEN = opts.token ?? process.env.CROSSDROP_TOKEN ?? '';
  const CERT = opts.cert || '';
  const KEY = opts.key || '';
  const logger = opts.logger || console.log;

  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
    throw new Error('无效端口：' + PORT);
  }

  function log(...args) {
    logger(new Date().toISOString(), ...args);
  }

  function handleHttp(req, res) {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      /* 用默认路径 */
    }

    if (pathname === '/health') {
      let activePairs = 0;
      hosts.forEach((host) => {
        if (host.partner && host.partner.readyState === 1) activePairs += 1;
      });
      const payload = {
        ok: true,
        service: 'crossdrop-relay',
        hosts: hosts.size,
        pairs: activePairs,
        totalSessions,
        uptime: Math.round(process.uptime()),
        version: resolveVersion()
      };
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(payload));
      return;
    }

    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(
      [
        'CrossDrop 自建服务正在运行。',
        '',
        'WebSocket 地址：ws://<本机地址>:' + (server.address() ? server.address().port : PORT) + '/ws',
        TOKEN ? '访问口令：已开启（客户端设置里填写同一个口令）' : '访问口令：未设置',
        '健康检查：/health',
        '',
        '客户端设置里填上面的「自建服务地址」，连接方式可选「先直连，连不上自动走中继」。'
      ].join('\n')
    );
  }

  const serverFactory = CERT && KEY ? https : http;
  let server;
  if (CERT && KEY) {
    server = serverFactory.createServer({
      cert: fs.readFileSync(path.resolve(CERT)),
      key: fs.readFileSync(path.resolve(KEY))
    }, handleHttp);
  } else {
    server = serverFactory.createServer(handleHttp);
  }

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_PAYLOAD });
  const hosts = new Map();
  let totalSessions = 0;
  let closed = false;
  const pausedClients = new Set();

  function sendJson(ws, payload) {
    if (ws && ws.readyState === 1) {
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        /* 对端已断 */
      }
    }
  }

  /* 对称解绑：只有仍是彼此 partner 时才清指针，杜绝旧连接 close 事件误清新配对 */
  function linkPartner(ws) {
    const partner = ws.partner;
    ws.partner = null;
    if (!partner) return;
    if (partner.partner === ws) partner.partner = null;
    if (partner.readyState === 1) {
      sendJson(partner, { t: 'peer-close', reason: ws.closeReason || 'closed' });
    }
  }

  wss.on('connection', (ws, req) => {
    ws.partner = null;
    ws.closeReason = '';
    ws.alive = true;
    ws.pausedByUs = false;
    ws.on('pong', () => { ws.alive = true; });
    /* 任何阶段都兜底处理 error，避免未监听 error 导致进程崩溃 */
    ws.on('error', () => {});

    let params;
    try {
      params = new URL(req.url || '/ws', 'http://localhost').searchParams;
    } catch {
      params = new URLSearchParams();
    }

    if (TOKEN && params.get('token') !== TOKEN) {
      sendJson(ws, { t: 'error', reason: 'token' });
      ws.close(4001, 'token');
      return;
    }

    const role = params.get('role') === 'guest' ? 'guest' : 'host';
    const code = String(params.get('code') || '').toLowerCase();
    const target = String(params.get('target') || '').toLowerCase();
    ws.role = role;

    ws.on('close', (closeCode) => {
      ws.closeReason = closeCode === 4001 ? 'token' : closeCode === 4003 ? 'superseded' : 'closed';
      pausedClients.delete(ws);
      if (role === 'host') {
        if (hosts.get(code) === ws) hosts.delete(code);
        log('host 下线', code, '当前在线主机', hosts.size);
      } else {
        log('guest 下线', target);
      }
      linkPartner(ws);
    });

    if (role === 'host') {
      if (!/^[a-z0-9-]{1,64}$/.test(code)) {
        sendJson(ws, { t: 'error', reason: 'code', message: '连接码格式无效' });
        ws.close(4002, 'code');
        return;
      }

      const previous = hosts.get(code);
      if (previous && previous !== ws) {
        previous.closeReason = 'superseded';
        linkPartner(previous);
        try { previous.close(4003, 'superseded'); } catch { /* 已关闭 */ }
      }

      hosts.set(code, ws);
      log('host 上线', code, '当前在线主机', hosts.size);
      sendJson(ws, { t: 'registered', code });
    } else {
      let host = hosts.get(target);
      if (host && host.readyState !== 1) {
        linkPartner(host);
        hosts.delete(target);
        host = null;
      }
      if (!host) {
        sendJson(ws, { t: 'error', reason: 'no-host' });
        ws.close(4004, 'no-host');
        return;
      }

      /* 清理已处于关闭状态但 close 回调尚未跑的旧 guest */
      if (host.partner && host.partner.readyState >= 2) {
        linkPartner(host.partner);
      }
      if (host.partner && host.partner.readyState === 1) {
        sendJson(ws, { t: 'error', reason: 'busy', message: '对方已有会话' });
        ws.close(4005, 'busy');
        return;
      }

      totalSessions += 1;
      host.partner = ws;
      ws.partner = host;
      log('配对成功', target, '累计会话', totalSessions);
      sendJson(host, { t: 'ready', side: 'host' });
      sendJson(ws, { t: 'ready', side: 'guest' });
    }

    ws.on('message', (data, isBinary) => {
      const partner = ws.partner;
      if (!partner || partner.readyState !== 1) return;

      /* 内部拆会话指令只由服务端消费，绝不当业务数据转发给对方 */
      if (!isBinary && data.length <= 512) {
        try {
          const parsed = JSON.parse(data.toString());
          if (parsed && parsed.t === INTERNAL_CLOSE) {
            linkPartner(ws);
            return;
          }
        } catch {
          /* 普通非 JSON 文本，正常转发 */
        }
      }

      try {
        partner.send(data, { binary: isBinary });
        /* 接收端消费慢时暂停上游 TCP，避免服务器内存无限上涨 */
        if (partner.bufferedAmount > MAX_PARTNER_BUFFER && ws._socket && !ws.pausedByUs) {
          ws.pausedByUs = true;
          pausedClients.add(ws);
          ws._socket.pause();
        }
      } catch {
        /* 发送失败由 close 流程收尾 */
      }
    });
  });

  /* 心跳：清理掉线连接，避免主机位或占用锁被占死 */
  const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (ws.alive === false) {
        ws.terminate();
        return;
      }
      ws.alive = false;
      try { ws.ping(); } catch { /* 忽略 */ }
    });
  }, 20000);
  if (heartbeat.unref) heartbeat.unref();

  const backpressureTimer = setInterval(() => {
    pausedClients.forEach((ws) => {
      const partner = ws.partner;
      if (ws.readyState !== 1 || !ws._socket || !partner || partner.readyState !== 1) {
        ws.pausedByUs = false;
        pausedClients.delete(ws);
        if (ws._socket) { try { ws._socket.resume(); } catch { /* 忽略 */ } }
        return;
      }
      if (partner.bufferedAmount <= LOW_PARTNER_BUFFER) {
        ws.pausedByUs = false;
        pausedClients.delete(ws);
        try { ws._socket.resume(); } catch { /* 忽略 */ }
      }
    });
  }, 200);
  if (backpressureTimer.unref) backpressureTimer.unref();

  server.on('close', () => {
    clearInterval(heartbeat);
    clearInterval(backpressureTimer);
  });

  const ready = new Promise((resolve, reject) => {
    server.once('listening', () => {
      log('CrossDrop 服务已启动');
      log('监听端口 ' + server.address().port + ' （WebSocket: /ws）');
      resolve(server.address());
    });
    server.once('error', (error) => {
      if (!server.listening) reject(error);
    });
  });

  server.listen(PORT, HOST);

  return {
    server,
    wss,
    ready,
    get port() { return server.address() ? server.address().port : PORT; },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      clearInterval(heartbeat);
      clearInterval(backpressureTimer);
      pausedClients.clear();
      wss.clients.forEach((ws) => {
        try { ws.terminate(); } catch { /* 忽略 */ }
      });
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        try { wss.close(finish); } catch { finish(); }
        try { server.close(finish); } catch { finish(); }
        const timer = setTimeout(finish, 1500);
        if (timer.unref) timer.unref();
      });
    }
  };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  try {
    const inst = createRelayServer({
      port: Number(arg(argv, 'port', process.env.CROSSDROP_PORT || 9000)),
      host: arg(argv, 'host', '0.0.0.0'),
      token: arg(argv, 'token', process.env.CROSSDROP_TOKEN || ''),
      cert: arg(argv, 'cert', ''),
      key: arg(argv, 'key', '')
    });
    inst.ready.catch((error) => {
      console.error('[crossdrop] 启动失败：' + error.message);
      process.exit(1);
    });
  } catch (error) {
    console.error('[crossdrop] 启动失败：' + error.message);
    process.exit(1);
  }
}

module.exports = { createRelayServer, resolveVersion, INTERNAL_CLOSE };
