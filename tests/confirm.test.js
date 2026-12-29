'use strict';

const assert = require('node:assert/strict');
const { sleep, poll, createHarness, makeFileItem, FakeLink } = require('./helpers');

async function connectPair(h, aOpts, bOpts) {
  const a = h.createEngine('发送方A', aOpts || {});
  const b = h.createEngine('接收方B', bOpts || {});
  a.engine.start();
  b.engine.start();
  await poll('两端 Peer 就绪', () => a.events.some((e) => e.type === 'code') && b.events.some((e) => e.type === 'code'));
  assert.equal(a.engine.connect(b.engine.getCode()), true);
  await poll('直连建立并交换 hello', () => a.engine.isConnected() && b.engine.isConnected() && a.engine.peerInfo() && b.engine.peerInfo());
  return [a, b];
}

module.exports = function register(registerTest) {
  registerTest('接收确认：未同意前不建句柄不收数据，同意后完整落盘并互相同步批次清单', async () => {
    const h = createHarness();
    try {
      const [a, b] = await connectPair(h, {}, { autoAccept: false });
      const specs = [
        makeFileItem('c1', '资料-1.bin', Buffer.from('first-confirmed-payload')),
        makeFileItem('c2', '空.txt', Buffer.alloc(0))
      ];
      const p = a.engine.sendFiles(specs);
      const prompt = await poll('B 收到批次确认请求', () => {
        const e = b.events.find((ev) => ev.type === 'recv-confirm');
        return e ? e.payload : null;
      });

      assert.equal(prompt.count, 2);
      assert.equal(prompt.total, specs[0].file.size + specs[1].file.size);
      assert.equal(prompt.from, '发送方A');
      assert.deepEqual(Array.from(prompt.files, (f) => f.name), ['资料-1.bin', '空.txt']);
      assert.equal(b.engine.hasPendingConfirm(), true);
      assert.equal(a.events.some((e) => e.type === 'send-confirm-wait'), true);

      await sleep(100);
      assert.equal(b.sinks.size, 0, '对方未点接收前绝不能创建文件句柄');
      assert.equal(b.events.filter((e) => e.type === 'recv-start').length, 0);

      assert.equal(b.engine.respondBatch(prompt.bid, true), true);
      assert.equal(b.engine.respondBatch(prompt.bid, true), false, '重复应答无效');
      assert.equal(await p, true, '同意后发送应成功');

      await poll('两个文件接收完成', () => b.events.filter((e) => e.type === 'recv-end' && e.payload.ok).length === 2, 8000);
      assert.equal(Buffer.concat(b.sinks.get('c1').chunks).toString(), 'first-confirmed-payload');
      assert.equal(b.sinks.get('c2').closed, true);
    } finally {
      h.cleanup();
    }
  });

  registerTest('接收确认：拒绝后发送端收到明确拒绝且不产生数据，原队列可直接重发成功', async () => {
    const h = createHarness();
    try {
      const [a, b] = await connectPair(h, {}, { autoAccept: false });
      const items = [makeFileItem('r1', '拒绝测试.bin', Buffer.from('reject-me-please'))];

      const first = a.engine.sendFiles(items);
      const prompt1 = await poll('第一次确认请求', () => {
        const e = b.events.find((ev) => ev.type === 'recv-confirm');
        return e ? e.payload : null;
      });
      assert.equal(b.engine.respondBatch(prompt1.bid, false), true);

      assert.equal(await first, false, '被拒绝时 sendFiles 返回 false');
      await poll('A 收到 declined 批次结束', () => a.events.some((ev) => ev.type === 'send-batch-end' && ev.payload.declined === true));
      assert.equal(a.events.some((ev) => ev.type === 'send-end' && ev.payload.ok === true), false);
      assert.equal(b.sinks.size, 0, '拒绝后接收端零落盘');
      assert.equal(b.engine.hasPendingConfirm(), false);

      const second = a.engine.sendFiles(items);
      const prompt2 = await poll('第二次确认请求', () => {
        const list = b.events.filter((ev) => ev.type === 'recv-confirm');
        return list.length >= 2 ? list[1].payload : null;
      });
      assert.equal(b.engine.respondBatch(prompt2.bid, true), true);
      assert.equal(await second, true, '拒绝后再次发送同一批文件可成功');
      await poll('重发后落盘', () => b.events.some((e) => e.type === 'recv-end' && e.payload.ok));
      assert.equal(Buffer.concat(b.sinks.get('r1').chunks).toString(), 'reject-me-please');
    } finally {
      h.cleanup();
    }
  });

  registerTest('接收确认：等待确认时取消发送或断开会双向关闭提示且不残留', async () => {
    const h = createHarness();
    try {
      const [a, b] = await connectPair(h, {}, { autoAccept: false });
      const p = a.engine.sendFiles([makeFileItem('k1', 'cancel-while-wait.bin', Buffer.from('x'.repeat(4096)))]);
      await poll('B 弹出确认', () => b.engine.hasPendingConfirm());

      assert.equal(a.engine.cancelSend(), true);
      assert.equal(await p, false);
      await poll('B 收到提示关闭事件', () => b.events.some((e) => e.type === 'recv-confirm-cancelled' && e.payload.reason === 'cancelled'));
      assert.equal(b.engine.hasPendingConfirm(), false);
      assert.equal(b.sinks.size, 0, '取消后无半截文件句柄');
      assert.equal(a.events.some((e) => e.type === 'send-batch-end' && e.payload.cancelled === true), true);

      /* 再发一次挂起后由接收端主动断开，同样要关掉弹窗并通知双方 */
      const p2 = a.engine.sendFiles([makeFileItem('k2', 'disc.bin', Buffer.from('disc'))]);
      await poll('B 第二次弹出确认', () => b.engine.hasPendingConfirm());
      b.engine.disconnect();
      assert.equal(await p2, false);
      await poll('B 因断连清除待确认提示', () => !b.engine.hasPendingConfirm() && b.events.filter((e) => e.type === 'recv-confirm-cancelled').length >= 2);
    } finally {
      h.cleanup();
    }
  });

  registerTest('接收确认：autoAccept 自动同意不弹窗；旧版对端（未声明 confirm）自动跳过确认直传', async () => {
    const h = createHarness();
    try {
      const [a, b] = await connectPair(h, {}, { autoAccept: true });
      assert.equal(await a.engine.sendFiles([makeFileItem('aa1', 'auto.bin', Buffer.from('auto-accepted'))]), true);
      await poll('autoAccept 自动落盘', () => b.events.some((e) => e.type === 'recv-end' && e.payload.ok));
      assert.equal(b.events.some((e) => e.type === 'recv-confirm'), false, 'autoAccept 开启时不发确认事件');

      /* 模拟旧版 1.0.2 对端：hello 里没有 confirm 字段，发送端应直接发 fs 而不发 batch */
      const c = h.createEngine('LegacySender', { linkMode: 'peer' });
      c.engine.start();
      await poll('C 信令就绪', () => c.engine.getCode());
      const peer = Array.from(h.network.byId.values()).find((p) => p.id.endsWith(c.engine.getCode().toLowerCase()));
      const link = new FakeLink();
      link.open = true;
      /* 模拟 1.0.2 旧端：收到 fe 会回 ack，但不会回 batch-res */
      const origSend = link.send.bind(link);
      link.send = (data) => {
        origSend(data);
        if (typeof data === 'string') {
          try {
            const m = JSON.parse(data);
            if (m.t === 'fe') setTimeout(() => link.handlers.data.slice().forEach((fn) => fn(JSON.stringify({ t: 'ack', id: m.id }))), 3);
          } catch { /* 非 JSON */ }
        }
      };
      peer.emit('connection', link);
      await sleep(40);
      link.emit('data', JSON.stringify({ t: 'hello', name: 'CrossDrop-1.0.2', ack: true }));
      await sleep(20);

      assert.equal(await c.engine.sendFiles([makeFileItem('lg1', 'legacy.bin', Buffer.from('legacy-ok'))]), true);
      const ctrlTypes = link.sent.filter((s) => typeof s === 'string').map((s) => { try { return JSON.parse(s).t; } catch { return null; } });
      assert.equal(ctrlTypes.includes('batch'), false, '旧版对端不应收到 batch 帧');
      assert.equal(ctrlTypes.includes('fs'), true, '旧版对端直接收到 fs');
      const bins = link.sent.filter((s) => typeof s !== 'string');
      assert.ok(bins.length >= 1, '向旧版对端发送了数据块');
    } finally {
      h.cleanup();
    }
  });
};
