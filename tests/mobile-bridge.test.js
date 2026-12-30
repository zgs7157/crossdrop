'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const platformCode = fs.readFileSync(path.join(__dirname, '..', 'src', 'platform.js'), 'utf8');
const webExtrasCode = fs.readFileSync(path.join(__dirname, '..', 'src', 'web-extras.js'), 'utf8');

function byteAt(pos) {
  // 无需分配 GB 内存即可生成任意偏移确定字节序列
  return Number(BigInt(pos) * 131n >> 7n) & 255 ^ Number(BigInt(pos) & 0xffn);
}

function makeSandbox(platformKind) {
  const calls = [];
  const nativeFiles = Object.create(null);
  let sessionCounter = 0;
  const sessions = Object.create(null);
  const keepAwakeLog = [];
  let savedSettings = {};

  function handleNative(msg) {
    calls.push(msg.method);
    const p = msg.params || {};
    switch (msg.method) {
      case 'getSettings':
        return { signalMode: 'cloud', linkMode: 'auto', ...savedSettings };
      case 'saveSettings':
        savedSettings = { ...savedSettings, ...p };
        return savedSettings;
      case 'pickSaveDir':
        return p.__empty ? { dir: '' } : { dir: 'Download/CrossDrop' };
      case 'pickFiles':
      case 'pickFolder':
        return {
          files: [
            { token: 'tok1', name: 'big.bin', size: 6 * 1024 * 1024 * 1024, rel: msg.method === 'pickFolder' ? '资料/子目录' : '', type: 'application/octet-stream' }
          ]
        };
      case 'readChunk': {
        const len = p.length;
        const out = new Uint8Array(len);
        for (let i = 0; i < len; i += 1) out[i] = byteAt(p.offset + i);
        let binary = '';
        const CH = 8192;
        for (let i = 0; i < out.length; i += CH) binary += String.fromCharCode.apply(null, out.subarray(i, i + CH));
        return { data: Buffer.from(binary, 'binary').toString('base64') };
      }
      case 'recvBegin': {
        sessionCounter += 1;
        const sid = 's' + sessionCounter;
        sessions[sid] = { expected: p.size, chunks: [], closed: false, aborted: false };
        return { sessionId: sid, path: 'content://media/ext/downloads/' + sid };
      }
      case 'recvChunk': {
        const s = sessions[p.sessionId];
        if (!s || s.closed) return { ok: false, error: '会话已关闭' };
        s.chunks.push(Buffer.from(p.data, 'base64'));
        return { ok: true };
      }
      case 'recvEnd': {
        const s = sessions[p.sessionId];
        if (!s) return null;
        s.closed = true;
        const total = Buffer.concat(s.chunks);
        return { path: 'content://media/ext/downloads/' + p.sessionId + '-done', total: total.length, bytes: total.toString('hex').slice(0, 32) };
      }
      case 'recvAbort': {
        if (sessions[p.sessionId]) sessions[p.sessionId].aborted = true;
        return { ok: true };
      }
      case 'setKeepAwake':
        keepAwakeLog.push(!!p.active);
        return { ok: true };
      case 'releaseTokens':
        return { ok: true };
      case 'openReceived':
        return { ok: true };
      default:
        throw new Error('unexpected method ' + msg.method);
    }
  }

  function dispatch(msg) {
    setImmediate(() => {
      try {
        const res = handleNative(msg);
        sandbox.CDMobileBridge._resolve(msg.id, true, res);
      } catch (e) {
        sandbox.CDMobileBridge._resolve(msg.id, false, { error: e.message });
      }
    });
  }

  const docListeners = {};
  const winListeners = {};
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setImmediate,
    Uint8Array,
    ArrayBuffer,
    Promise,
    Set,
    Math,
    JSON,
    Number,
    String,
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: { userAgent: platformKind === 'android' ? 'Mozilla/5.0 (Linux; Android 14) CrossDropAndroid' : 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) CrossDropiOS' },
    document: {
      visibilityState: 'visible',
      createElement: () => ({ setAttribute: () => {} }),
      head: { appendChild: () => { throw new Error('web-extras should not inject script on native mobile'); } },
      readyState: 'complete',
      addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); }
    },
    addEventListener: (ev, fn) => { (winListeners[ev] = winListeners[ev] || []).push(fn); },
    _docListeners: docListeners,
    _winListeners: winListeners
  };
  sandbox.window = sandbox;
  if (platformKind === 'android') {
    sandbox.CDNativeAndroid = { postMessage: (json) => dispatch(JSON.parse(json)) };
  } else {
    sandbox.__CROSSDROP_IOS_NATIVE__ = true;
    sandbox.webkit = { messageHandlers: { cdBridge: { postMessage: (msg) => dispatch(msg) } } };
  }
  vm.createContext(sandbox);
  vm.runInContext(platformCode, sandbox);
  return { sandbox, calls, sessions, keepAwakeLog };
}

module.exports = function register(registerTest) {
  for (const kind of ['android', 'ios']) {
    registerTest(`mobile-bridge (${kind}): 初始化、原生设置持久化、web-extras 跳过`, async () => {
      const { sandbox } = makeSandbox(kind);
      const P = sandbox.CDPlatform;
      assert.strictEqual(P.isNativeMobile, true);
      assert.strictEqual(P.isDesktop, false);
      assert.strictEqual(P.nativePlatform, kind);
      const init = await P.init();
      assert.strictEqual(init.info.version, '1.2.0');
      assert.strictEqual(init.info.saveDir, kind === 'android' ? '下载/CrossDrop' : '文件 App › CrossDrop');
      assert.ok(init.settings.signalMode === 'cloud');
      const saved = await P.saveSettings({ relayUrl: 'ws://192.168.1.10:9000/ws', linkMode: 'auto' });
      assert.strictEqual(saved.relayUrl, 'ws://192.168.1.10:9000/ws');
      vm.runInContext(webExtrasCode, sandbox); // 若误注入第三方脚本会因 mock 抛错失败
    });

    registerTest(`mobile-bridge (${kind}): 超 4GB 大偏移与 64KB 边界虚拟文件切片精确`, async () => {
      const { sandbox } = makeSandbox(kind);
      await sandbox.CDPlatform.init();
      const files = await sandbox.CDPlatform.pickNativeFiles(true);
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].webkitRelativePath, '资料/子目录/big.bin');
      const offsets = [
        [0, 1],
        [1, 3],
        [65535, 65536 + 1],
        [65536, 65536 * 2 + 65537],
        [5 * 1024 * 1024 * 1024 + 123456789, 5 * 1024 * 1024 * 1024 + 123456789 + 65537]
      ];
      for (const [s, e] of offsets) {
        const buf = new Uint8Array(await files[0].slice(s, e).arrayBuffer());
        assert.strictEqual(buf.byteLength, e - s);
        assert.strictEqual(buf.buffer.byteLength, e - s, 'ArrayBuffer 不能带额外尾随字节');
        for (let i = 0; i < buf.length; i += Math.max(1, Math.floor(buf.length / 64))) {
          assert.strictEqual(buf[i], byteAt(s + i), `offset ${s + i} mismatch`);
        }
      }
      const empty = await files[0].slice(100, 100).arrayBuffer();
      assert.strictEqual(empty.byteLength, 0);
    });

    registerTest(`mobile-bridge (${kind}): createSink 流式写入、完成落盘、中止与异常传递`, async () => {
      const { sandbox, sessions } = makeSandbox(kind);
      const P = sandbox.CDPlatform;
      await P.init();
      const total = 65536 * 3 + 17;
      const raw = new Uint8Array(total);
      for (let i = 0; i < total; i += 1) raw[i] = (i * 7) & 255;
      const sink = await P.createSink({ name: 'recv.mp4', size: total, rel: 'a/b', mime: 'video/mp4' });
      await sink.write(raw.subarray(0, 1));
      await sink.write(raw.subarray(1, 65537));
      await sink.write(raw.subarray(65537));
      const done = await sink.close();
      assert.ok(done.path.endsWith('-done'));
      const sess = Object.values(sessions)[0];
      const merged = Buffer.concat(sess.chunks);
      assert.strictEqual(merged.length, total);
      assert.ok(merged.equals(Buffer.from(raw)));

      const sink2 = await P.createSink({ name: 'half.bin', size: 100 });
      await sink2.write(new Uint8Array(50).fill(3));
      await sink2.abort();
      await sink2.write(new Uint8Array(50)); // abort 后 write 忽略
      assert.strictEqual(Object.values(sessions)[1].aborted, true);
      assert.strictEqual(Buffer.concat(Object.values(sessions)[1].chunks).length, 50);
    });

    registerTest(`mobile-bridge (${kind}): 前台保活、退后台释放与传输状态合并无重复抖动`, async () => {
      const { sandbox, keepAwakeLog } = makeSandbox(kind);
      const P = sandbox.CDPlatform;
      await P.init();
      await new Promise((r) => setTimeout(r, 60));
      // 初始化后前台保持亮屏（true 只调用一次）
      assert.deepStrictEqual(keepAwakeLog, [true]);
      P.onTransferEvent('send-batch-start', {});
      P.onTransferEvent('send-batch-start', {});
      P.onTransferEvent('recv-start', { id: 'a' });
      P.onTransferEvent('send-batch-end', {});
      P.onTransferEvent('recv-end', { id: 'a' });
      P.onTransferEvent('disconnected', {});
      await new Promise((r) => setTimeout(r, 60));
      assert.deepStrictEqual(keepAwakeLog, [true]);
      // 退到后台：释放防息屏
      sandbox.document.visibilityState = 'hidden';
      (sandbox._docListeners.visibilitychange || []).forEach((fn) => fn());
      await new Promise((r) => setTimeout(r, 60));
      assert.deepStrictEqual(keepAwakeLog, [true, false]);
      // 回到前台：恢复防息屏
      sandbox.document.visibilityState = 'visible';
      (sandbox._docListeners.visibilitychange || []).forEach((fn) => fn());
      await new Promise((r) => setTimeout(r, 60));
      assert.deepStrictEqual(keepAwakeLog, [true, false, true]);
    });
  }
};
