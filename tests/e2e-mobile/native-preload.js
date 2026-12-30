'use strict';

/* 测试用：在 contextIsolation=false 下把 Node fs 包装成与 Android/iOS 完全相同的原生桥协议。
 * 所有文件读写都走真实磁盘（.part 流式写入 + 字节核对后改名），与 Kotlin/Swift 行为一致。 */

const fs = require('node:fs');
const path = require('node:path');

function argVal(prefix, fallback) {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const ROOT = argVal('--cd-root=', path.join(__dirname, 'tmp-native'));
const KIND = argVal('--cd-kind=', 'android');
const inboxDir = path.join(ROOT, 'inbox');
const outboxDir = path.join(ROOT, 'outbox');
fs.mkdirSync(inboxDir, { recursive: true });
fs.mkdirSync(outboxDir, { recursive: true });

const settingsFile = path.join(ROOT, 'settings.json');
function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch (_) { return {}; }
}
function writeSettings(s) {
  fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2), 'utf8');
}

let tokenSeq = 1;
const tokens = new Map(); // token -> {path,size,name,rel}
const sessions = new Map(); // sessionId -> {fd, partPath, expected, written, dirUrl}
let seq = 1;

function sanitize(seg) {
  let s = String(seg || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '');
  if (!s || s === '..') s = 'file';
  return s.slice(0, 160);
}

function uniquePath(dir, desired) {
  const ext = path.extname(desired);
  const base = desired.slice(0, desired.length - ext.length);
  let cand = path.join(dir, desired);
  let i = 1;
  while (fs.existsSync(cand) && i < 10000) {
    cand = path.join(dir, `${base} (${i})${ext}`);
    i += 1;
  }
  return cand;
}

function makeFileMeta(absPath, rel) {
  const st = fs.statSync(absPath);
  const name = path.basename(absPath);
  const token = 'tk' + (tokenSeq++);
  tokens.set(token, { path: absPath, size: st.size, name });
  return { token, name, size: st.size, rel: rel || '', type: 'application/octet-stream' };
}

function handleNative(method, params) {
  params = params || {};
  switch (method) {
    case 'getSettings':
      return readSettings();
    case 'saveSettings': {
      const merged = Object.assign({}, readSettings(), params);
      writeSettings(merged);
      return merged;
    }
    case 'pickFiles': {
      // 单选或多选：从 outbox 根目录取普通文件（排除子目录，模拟用户点选文件）
      const items = fs.readdirSync(outboxDir).filter((f) => fs.statSync(path.join(outboxDir, f)).isFile());
      return { files: items.map((f) => makeFileMeta(path.join(outboxDir, f), '')) };
    }
    case 'pickFolder': {
      // 选整个 outbox 目录，带相对路径（模拟 SAF 目录树 / iOS 文件夹选择）
      const files = [];
      const walk = (dir, rel) => {
        for (const f of fs.readdirSync(dir)) {
          const p = path.join(dir, f);
          if (fs.statSync(p).isDirectory()) walk(p, rel ? rel + '/' + f : f);
          else files.push(makeFileMeta(p, rel));
        }
      };
      walk(outboxDir, '');
      return { files };
    }
    case 'pickSaveDir':
      return { dir: '目录：模拟保存目录' };
    case 'readChunk': {
      const entry = tokens.get(String(params.token));
      if (!entry) throw new Error('文件句柄已失效');
      const len = Number(params.length) || 0;
      const off = Number(params.offset) || 0;
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(entry.path, 'r');
      let read = 0;
      try {
        read = fs.readSync(fd, buf, 0, len, off);
      } finally {
        fs.closeSync(fd);
      }
      if (read !== len) throw new Error(`源文件读取不完整 ${read}/${len}`);
      return { data: buf.toString('base64') };
    }
    case 'recvBegin': {
      const name = sanitize(params.name || 'file');
      const relRaw = String(params.rel || '').replace(/\\/g, '/');
      const parts = relRaw.split('/').filter((x) => x && x !== '.' && x !== '..').slice(0, 12).map(sanitize);
      const dir = path.join.apply(path, [inboxDir].concat(parts));
      fs.mkdirSync(dir, { recursive: true });
      const partPath = path.join(dir, `.cd_${Math.random().toString(36).slice(2, 10)}.part`);
      const fd = fs.openSync(partPath, 'w');
      const sessionId = 'rs' + (++seq);
      sessions.set(sessionId, { fd, partPath, dirPath: dir, name, expected: Number(params.size) || 0, written: 0 });
      return { sessionId, path: partPath };
    }
    case 'recvChunk': {
      const s = sessions.get(String(params.sessionId));
      if (!s) throw new Error('接收会话不存在');
      const buf = Buffer.from(String(params.data || ''), 'base64');
      if (s.written + buf.length > s.expected) {
        try { fs.closeSync(s.fd); } catch (_) {}
        try { fs.unlinkSync(s.partPath); } catch (_) {}
        sessions.delete(String(params.sessionId));
        throw new Error('接收数据超过声明大小');
      }
      fs.writeSync(s.fd, buf, 0, buf.length);
      s.written += buf.length;
      return { ok: true };
    }
    case 'recvEnd': {
      const sid = String(params.sessionId);
      const s = sessions.get(sid);
      if (!s) throw new Error('接收会话不存在或重复关闭');
      sessions.delete(sid);
      fs.closeSync(s.fd);
      if (s.written !== s.expected) {
        try { fs.unlinkSync(s.partPath); } catch (_) {}
        throw new Error(`文件不完整（${s.written}/${s.expected}），已清理`);
      }
      const finalPath = uniquePath(s.dirPath, s.name);
      fs.renameSync(s.partPath, finalPath);
      return { path: finalPath, ok: true };
    }
    case 'recvAbort': {
      const sid = String(params.sessionId);
      const s = sessions.get(sid);
      if (s) {
        sessions.delete(sid);
        try { fs.closeSync(s.fd); } catch (_) {}
        try { fs.unlinkSync(s.partPath); } catch (_) {}
      }
      return { ok: true };
    }
    case 'setKeepAwake':
    case 'openReceived':
    case 'releaseTokens':
      return { ok: true };
    default:
      throw new Error('未知桥方法 ' + method);
  }
}

// 模拟 Android JavascriptInterface（异步 resolve）或 iOS WKScriptMessageHandler
if (KIND === 'ios') {
  window.__CROSSDROP_IOS_NATIVE__ = true;
  if (!window.webkit) window.webkit = {};
  window.webkit.messageHandlers = {
    cdBridge: {
      postMessage(payload) {
        setTimeout(() => {
          try {
            const res = handleNative(payload.method, payload.params);
            window.CDMobileBridge._resolve(payload.id, true, res);
          } catch (err) {
            window.CDMobileBridge._resolve(payload.id, false, { error: err.message });
          }
        }, 0);
      }
    }
  };
} else {
  window.CDNativeAndroid = {
    postMessage(raw) {
      setTimeout(() => {
        let payload = null;
        try { payload = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (err) { return; }
        try {
          const res = handleNative(payload.method, payload.params);
          window.CDMobileBridge._resolve(payload.id, true, res);
        } catch (err) {
          window.CDMobileBridge._resolve(payload.id, false, { error: err.message });
        }
      }, 0);
    }
  };
}
