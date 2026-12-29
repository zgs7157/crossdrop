'use strict';

const assert = require('node:assert/strict');
const { sleep, poll, createHarness, makeFileItem, FakeLink } = require('./helpers');

module.exports = function register(registerTest) {
  registerTest('传输：多文件连发（0字节/慢建句柄/慢关闭/中文台湾字样）全部落盘且逐一确认', async () => {
    const h = createHarness();
    try {
      const a = h.createEngine('A', { linkMode: 'peer', sinkDelays: { create: 6, close: 12, write: 1 } });
      const b = h.createEngine('B', { linkMode: 'peer', sinkDelays: { create: 6, close: 18, write: 1 } });
      a.engine.start();
      b.engine.start();
      await poll('两端 Peer 信令就绪', () => a.engine.getCode() && b.engine.getCode() && a.events.some((e) => e.type === 'code'));

      assert.equal(a.engine.connect(b.engine.getCode()), true);
      await poll('直连建立并交换 hello', () => a.engine.isConnected() && b.engine.isConnected() && a.engine.peerInfo() && b.engine.peerInfo());

      const specs = [
        ['1', '空文件.bin', 0],
        ['2', '台湾-TW-测试.txt', 4],
        ['3', 'video-台湾.bin', 180123],
        ['4', 'tiny', 1],
        ['5', 'hash.bin', 131123]
      ];
      const items = specs.map(([id, name, size], idx) => {
        const buf = Buffer.alloc(size);
        for (let i = 0; i < size; i += 1) buf[i] = (i * 31 + idx) % 251;
        return { item: makeFileItem(id, name, buf), buf };
      });

      const ok = await a.engine.sendFiles(items.map((x) => x.item));
      assert.equal(ok, true, 'sendFiles 应成功');
      await poll('全部接收完成事件', () => b.events.filter((e) => e.type === 'recv-end').length === specs.length, 10000);

      const ends = b.events.filter((e) => e.type === 'recv-end').map((e) => e.payload);
      assert.equal(ends.filter((e) => e.ok).length, specs.length);
      for (const spec of items) {
        const rec = b.sinks.get(spec.item.id);
        assert.ok(rec, 'sink 存在 ' + spec.item.id);
        assert.equal(rec.closed, true, spec.item.name + ' 已关闭');
        assert.equal(rec.aborted, false);
        const actual = Buffer.concat(rec.chunks);
        assert.equal(actual.length, spec.buf.length, spec.item.name + ' 字节数');
        assert.ok(actual.equals(spec.buf), spec.item.name + ' 内容一致');
      }
      assert.equal(a.events.filter((e) => e.type === 'send-end' && e.payload.ok).length, specs.length);
      assert.equal(a.events.filter((e) => e.type === 'send-batch-end' && e.payload.ok).length, 1);
      assert.equal(b.events.some((e) => e.type === 'recv-abort'), false);

      /* 紧跟着第二批（沿用相同 id 也不串批） */
      b.events.length = 0;
      const more = [makeFileItem('1', '第二批.bin', Buffer.from('second-batch-payload'))];
      assert.equal(await b.engine.sendFiles(more), true);
      await poll('第二批完成', () => b.events.some((e) => e.type === 'send-end' && e.payload.ok));
      await poll('A 收到第二批', () => a.events.some((e) => e.type === 'recv-end' && e.payload.ok));
      const recA = a.sinks.get('1');
      assert.equal(Buffer.concat(recA.chunks).toString(), 'second-batch-payload');
    } finally {
      h.cleanup();
    }
  });

  registerTest('传输：异步 Blob 分片先于 fe 完成，不会提前关文件', async () => {
    const h = createHarness();
    try {
      const a = h.createEngine('A');
      a.engine.start();
      await poll('信令开', () => a.engine.getCode());
      const peer = Array.from(h.network.byId.values()).find((p) => p.id.endsWith(a.engine.getCode().toLowerCase()));
      const link = new FakeLink();
      link.open = true;
      peer.emit('connection', link);
      await sleep(30);

      const fsMsg = JSON.stringify({ t: 'fs', id: 'blob1', name: 'blob.bin', size: 5 });
      const part1 = new Uint8Array([1, 2]);
      const blobLike = { arrayBuffer: () => new Promise((r) => setTimeout(() => r(new Uint8Array([3, 4, 5]).buffer), 45)) };
      link.emit('data', fsMsg);
      await sleep(20);
      link.emit('data', part1.buffer);
      link.emit('data', blobLike);
      link.emit('data', JSON.stringify({ t: 'fe', id: 'blob1' }));

      await poll('blob 文件接收成功', () => a.events.some((e) => e.type === 'recv-end' && e.payload.ok), 3000);
      const rec = a.sinks.get('blob1');
      assert.equal(Buffer.concat(rec.chunks).toString('hex'), '0102030405');
      const ack = link.sent.map((s) => { try { return JSON.parse(s); } catch { return null; } }).find((m) => m && m.t === 'ack');
      assert.ok(ack && ack.id === 'blob1');
    } finally {
      h.cleanup();
    }
  });

  registerTest('传输：截断文件绝不报成功，abort 部分文件并回 NACK', async () => {
    const h = createHarness();
    try {
      const a = h.createEngine('A');
      a.engine.start();
      await poll('信令开', () => a.engine.getCode());
      const peer = Array.from(h.network.byId.values()).find((p) => p.id.endsWith(a.engine.getCode().toLowerCase()));
      const link = new FakeLink();
      link.open = true;
      peer.emit('connection', link);
      await sleep(30);

      link.emit('data', JSON.stringify({ t: 'fs', id: 'bad1', name: 'bad.bin', size: 100 }));
      link.emit('data', new Uint8Array([1, 2, 3]).buffer);
      link.emit('data', JSON.stringify({ t: 'fe', id: 'bad1' }));
      await poll('失败结束事件', () => a.events.some((e) => e.type === 'recv-end' && !e.payload.ok));

      const rec = a.sinks.get('bad1');
      assert.equal(rec.closed, false);
      assert.equal(rec.aborted, true);
      const endEv = a.events.find((e) => e.type === 'recv-end').payload;
      assert.match(endEv.error, /不完整/);
      const nack = link.sent.map((s) => { try { return JSON.parse(s); } catch { return null; } }).find((m) => m && m.t === 'nack');
      assert.ok(nack && nack.id === 'bad1');
    } finally {
      h.cleanup();
    }
  });

  registerTest('传输：接收端保存失败通过 NACK 让发送端返回失败，不再假报成功', async () => {
    const h = createHarness();
    try {
      const a = h.createEngine('A');
      const b = h.createEngine('B', { failSink: (stage) => stage === 'close' });
      a.engine.start();
      b.engine.start();
      await poll('码生成', () => a.engine.getCode() && b.engine.getCode());
      a.engine.connect(b.engine.getCode());
      await poll('双端连接与 ACK 能力协商', () => a.engine.isConnected() && a.engine.peerInfo() && a.engine.peerInfo().ack);

      const ok = await a.engine.sendFiles([makeFileItem('nf1', 'will-fail.bin', Buffer.alloc(1000, 7))]);
      assert.equal(ok, false, '对端落盘失败 sendFiles 必须 false');
      const badSendEnd = a.events.find((e) => e.type === 'send-end' && !e.payload.ok);
      assert.ok(badSendEnd && /失败/.test(badSendEnd.payload.error));
      await poll('B 标记接收失败', () => b.events.some((e) => e.type === 'recv-end' && !e.payload.ok));
      assert.equal(b.sinks.get('nf1').closed, false);
    } finally {
      h.cleanup();
    }
  });

  registerTest('传输：背压阻塞时取消发送 1 秒内响应，标为取消而非错误并通知对方', async () => {
    const h = createHarness();
    try {
      const a = h.createEngine('A');
      a.engine.start();
      await poll('信令开', () => a.engine.getCode());
      const peer = Array.from(h.network.byId.values()).find((p) => p.id.endsWith(a.engine.getCode().toLowerCase()));
      const link = new FakeLink();
      link.open = true;
      link.dataChannel.bufferedAmount = 4 * 1024 * 1024; /* 模拟通道拥塞 */
      peer.emit('connection', link);
      await sleep(30);

      const p = a.engine.sendFiles([makeFileItem('c1', 'huge.bin', Buffer.alloc(2 * 1024 * 1024))]);
      await sleep(60);
      const t0 = Date.now();
      assert.equal(a.engine.cancelSend(), true);
      const result = await p;
      assert.ok(Date.now() - t0 < 1000, '取消响应超时');
      assert.equal(result, false);
      const batchEnd = a.events.filter((e) => e.type === 'send-batch-end').pop().payload;
      assert.equal(batchEnd.cancelled, true);
      const itemEnd = a.events.filter((e) => e.type === 'send-end').pop().payload;
      assert.equal(itemEnd.cancelled, true);
      assert.ok(link.sent.some((s) => typeof s === 'string' && JSON.parse(s).t === 'cxl'));
    } finally {
      h.cleanup();
    }
  });

  registerTest('连接码：unavailable-id 换码后同步发 code 事件并换绑中继主机', async () => {
    const h = createHarness();
    const relayLinks = [];
    try {
      const relayFactory = (o) => {
        const handlers = {};
        const obj = {
          opts: o,
          closed: false,
          on(t, f) { (handlers[t] || (handlers[t] = [])).push(f); },
          off() {},
          fire(t, p) { (handlers[t] || []).forEach((f) => f(p)); },
          close() { this.closed = true; }
        };
        relayLinks.push(obj);
        return obj;
      };
      const a = h.createEngine('A', { linkMode: 'auto', relay: { url: 'ws://127.0.0.1:19000/ws' }, relayFactory, peerOpts: { autoOpen: false } });
      a.engine.start();
      const oldCode = a.engine.getCode();
      await sleep(20);
      assert.equal(relayLinks.length, 1);
      const peer = h.network.peers[h.network.peers.length - 1];
      peer.emit('error', { type: 'unavailable-id' });
      await sleep(30);
      const newCode = a.engine.getCode();
      assert.notEqual(newCode, oldCode);
      const codeEvents = a.events.filter((e) => e.type === 'code').map((e) => e.payload.code);
      assert.ok(codeEvents.includes(newCode), 'UI 收到新码事件');
      assert.equal(relayLinks.length, 2);
      assert.equal(relayLinks[0].closed, true);
      assert.equal(relayLinks[1].opts.code, newCode);
    } finally {
      h.cleanup();
    }
  });

  registerTest('中继口令错误：致命 token 关闭后不进入 3 秒死循环重注册', async () => {
    const h = createHarness();
    const relayLinks = [];
    try {
      const relayFactory = (o) => {
        const handlers = {};
        const obj = {
          on(t, f) { (handlers[t] || (handlers[t] = [])).push(f); },
          close() {},
          fireClose(reason) { (handlers.close || []).slice().forEach((f) => f({ reason })); }
        };
        relayLinks.push(obj);
        return obj;
      };
      const a = h.createEngine('A', { linkMode: 'relay', relay: { url: 'ws://127.0.0.1:19000/ws', token: 'bad' }, relayFactory });
      a.engine.start();
      await sleep(20);
      relayLinks[0].fireClose('token');
      await sleep(3300);
      assert.equal(relayLinks.length, 1);
      assert.ok(a.events.some((e) => e.type === 'status' && /口令不对/.test(e.payload.message)));
    } finally {
      h.cleanup();
    }
  });

  registerTest('手动断开取消未完成的直连 fallback，4 秒后不会偷连中继', async () => {
    const h = createHarness();
    const relayLinks = [];
    try {
      const relayFactory = (o) => {
        const obj = { role: o.role, on() {}, close() {} };
        relayLinks.push(obj);
        return obj;
      };
      const a = h.createEngine('A', { linkMode: 'auto', relay: { url: 'ws://127.0.0.1:19000/ws' }, relayFactory });
      a.engine.start();
      await poll('peer open', () => h.network.peers.some((p) => p.open));
      const peer = h.network.peers.find((p) => p.open);
      const target = '7K3F92QM';
      assert.equal(a.engine.connect(target), true);
      await sleep(40);
      assert.equal(a.engine.connect(target), false, '连接中重复点击被拒绝');
      a.engine.disconnect();
      await sleep(80);
      const guestCountAfterDisconnect = relayLinks.filter((l) => l.role === 'guest').length;
      await sleep(4300);
      assert.equal(relayLinks.filter((l) => l.role === 'guest').length, guestCountAfterDisconnect, '断开后不再有新 guest 中继连接产生');
      assert.equal(peer.destroyed, false, '仅断开数据通道，信令保持可用');
    } finally {
      h.cleanup();
    }
  });

  registerTest('Peer 信令重建不影响已连上的自建中继数据通道', async () => {
    const h = createHarness();
    const hostLinks = [];
    try {
      const relayFactory = (o) => {
        const handlers = {};
        const obj = {
          role: o.role,
          on(t, f) { (handlers[t] || (handlers[t] = [])).push(f); },
          fire(t, p) { (handlers[t] || []).forEach((f) => f(p)); },
          close() {}
        };
        hostLinks.push(obj);
        return obj;
      };
      const a = h.createEngine('A', { linkMode: 'auto', relay: { url: 'ws://127.0.0.1:19000/ws' }, relayFactory });
      a.engine.start();
      await sleep(20);
      const host = hostLinks.find((l) => l.role === 'host');
      host.fire('registered', {});
      const session = new FakeLink();
      session.kind = 'relay';
      session.open = false;
      host.fire('connection', session);
      session.open = true;
      session.emit('open');
      await sleep(20);
      assert.equal(a.engine.isConnected(), true);

      const peer = h.network.peers.find((p) => p.id.startsWith('crossdrop-'));
      const beforeEvents = a.events.length;
      peer.emit('error', { type: 'socket-error' });
      await sleep(2800);
      assert.equal(a.engine.isConnected(), true, '中继会话仍在');
      const badStatuses = a.events.slice(beforeEvents).filter((e) => e.type === 'status' && (e.payload.state === 'error' || e.payload.message === '连接已断开'));
      assert.equal(badStatuses.length, 0, '没有把活跃连接状态覆盖成错误/断开');
    } finally {
      h.cleanup();
    }
  });
};
