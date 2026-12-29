'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function poll(label, fn, timeout = 5000, interval = 40) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastErr = error;
    }
    await sleep(interval);
  }
  throw new Error('超时：' + label + (lastErr ? ' / ' + lastErr.message : ''));
}

function loadScript(relPath, extras) {
  const sandbox = Object.assign({
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    Blob,
    navigator: { userAgent: 'node-test' },
    crypto: crypto.webcrypto
  }, extras || {});
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, relPath), 'utf8'), sandbox, { filename: relPath });
  return sandbox;
}

class FakeLink {
  constructor() {
    this.open = false;
    this.handlers = {};
    this.sent = [];
    this.kind = 'peer';
    this.dataChannel = { bufferedAmount: 0, bufferedAmountLowThreshold: 0, addEventListener() {}, removeEventListener() {} };
    this.remote = null;
    this.networkDelivery = false;
  }
  on(type, fn) { (this.handlers[type] || (this.handlers[type] = [])).push(fn); }
  off(type, fn) {
    const list = this.handlers[type] || [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  emit(type, payload) {
    (this.handlers[type] || []).slice().forEach((fn) => fn(payload));
  }
  send(data) {
    this.sent.push(data);
    if (this.networkDelivery && this.remote) {
      const target = this.remote;
      setTimeout(() => {
        if (!this.open || !target.open) return;
        const copy = typeof data === 'string' ? data : data.slice(0);
        target.emit('data', copy);
      }, 1);
    }
  }
  close() {
    if (!this.open && this.closedOnce) return;
    const wasOpen = this.open;
    this.open = false;
    this.closedOnce = true;
    this.emit('close');
    if (this.networkDelivery && this.remote && this.remote.open) {
      this.remote.open = false;
      this.remote.closedOnce = true;
      setTimeout(() => this.remote.emit('close'), 1);
    } else if (!wasOpen) {
      /* 连接中关闭也要触发对端清理（若对端也未打开） */
    }
  }
}

function makeLinkPair() {
  const a = new FakeLink();
  const b = new FakeLink();
  a.remote = b;
  b.remote = a;
  a.networkDelivery = true;
  b.networkDelivery = true;
  return [a, b];
}

function makeMockPeerClass(network, opts) {
  const autoOpen = !opts || opts.autoOpen !== false;
  const onConnect = opts && opts.onConnect;
  return class MockPeer {
    constructor(id) {
      this.id = id;
      this.open = false;
      this.destroyed = false;
      this.handlers = {};
      this.conns = new Set();
      network.byId.set(id, this);
      network.peers.push(this);
      if (autoOpen) {
        setTimeout(() => {
          if (this.destroyed) return;
          this.open = true;
          this.emit('open');
        }, 5);
      }
    }
    on(type, fn) { (this.handlers[type] || (this.handlers[type] = [])).push(fn); }
    off(type, fn) {
      const list = this.handlers[type] || [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    }
    emit(type, payload) {
      (this.handlers[type] || []).slice().forEach((fn) => fn(payload));
    }
    removeAllListeners() { this.handlers = {}; }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.open = false;
      if (network.byId.get(this.id) === this) network.byId.delete(this.id);
      this.conns.forEach((c) => c.close());
      this.conns.clear();
    }
    reconnect() {}
    connect(targetId) {
      network.connectCalls.push({ from: this.id, to: targetId });
      const pair = makeLinkPair();
      const out = pair[0];
      const inc = pair[1];
      this.conns.add(out);
      out.__peerMock = this;
      const targetPeer = network.byId.get(targetId);
      if (!targetPeer || targetPeer.destroyed) {
        setTimeout(() => { out.close(); this.emit('error', { type: 'peer-unavailable' }); }, 10);
        return out;
      }
      targetPeer.conns.add(inc);
      inc.__peerMock = targetPeer;
      if (onConnect) onConnect(out, inc, this, targetPeer);
      targetPeer.emit('connection', inc);
      setTimeout(() => {
        if (this.destroyed || targetPeer.destroyed || out.closedOnce || inc.closedOnce) return;
        out.open = true;
        out.emit('open');
        inc.open = true;
        inc.emit('open');
      }, 8);
      return out;
    }
  };
}

function makeFileItem(id, name, buffer, rel) {
  return {
    id,
    name,
    rel: rel || '',
    file: {
      name,
      size: buffer.length,
      type: 'application/octet-stream',
      slice(start, end) {
        const view = buffer.subarray(start, end);
        return { arrayBuffer: async () => view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) };
      }
    }
  };
}

function createHarness(options) {
  const opts = options || {};
  const network = { byId: new Map(), peers: [], connectCalls: [] };
  const instances = [];

  function createEngine(label, engineOpts) {
    const cfg = Object.assign({ linkMode: 'peer', relay: { url: '', token: '' }, autoAccept: true }, engineOpts || {});
    const events = [];
    const sinks = new Map();
    const sinkDelays = (engineOpts && engineOpts.sinkDelays) || { create: 0, close: 0, write: 0 };
    const failSink = (engineOpts && engineOpts.failSink) || (() => false);

    const sandbox = loadScript('src/transfer.js', {
      Peer: makeMockPeerClass(network, engineOpts && engineOpts.peerOpts),
      CDRelay: { create: (relayOpts) => (engineOpts && engineOpts.relayFactory ? engineOpts.relayFactory(relayOpts) : { on() {}, close() {} }) },
      CDPlatform: {
        createSink: async (meta) => {
          if (sinkDelays.create) await sleep(sinkDelays.create);
          const rec = { meta, chunks: [], closed: false, aborted: false };
          sinks.set(meta.id, rec);
          return {
            write: async (bytes) => {
              if (sinkDelays.write) await sleep(sinkDelays.write);
              if (failSink('write', meta)) throw new Error('磁盘写入失败');
              rec.chunks.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
            },
            close: async () => {
              if (sinkDelays.close) await sleep(sinkDelays.close);
              if (failSink('close', meta)) throw new Error('磁盘写入失败');
              rec.closed = true;
              return { path: 'mock/' + meta.name };
            },
            abort: async () => { rec.aborted = true; }
          };
        }
      }
    });
    const engine = sandbox.CDTransfer.create({
      name: () => label,
      getConfig: () => cfg,
      onEvent: (type, payload) => events.push({ type, payload })
    });
    instances.push(engine);
    return { engine, events, sinks, label, get cfg() { return cfg; } };
  }

  return {
    network,
    createEngine,
    cleanup: () => { instances.forEach((e) => e.destroy()); }
  };
}

module.exports = { sleep, poll, loadScript, FakeLink, makeLinkPair, createHarness, makeFileItem };
