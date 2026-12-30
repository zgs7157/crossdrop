/* 平台适配：桌面端（Electron 预加载 API）/ 原生手机 App（内嵌桥接）/ 浏览器端（纯前端降级） */
(function (global) {
  'use strict';

  const bridge = global.crossdrop;
  const IS_DESKTOP = !!(bridge && bridge.isDesktop);
  const IS_ANDROID_NATIVE = !!(global.CDNativeAndroid && typeof global.CDNativeAndroid.postMessage === 'function');
  const IS_IOS_NATIVE = !!(
    global.__CROSSDROP_IOS_NATIVE__ ||
    (global.webkit && global.webkit.messageHandlers && global.webkit.messageHandlers.cdBridge)
  );
  const IS_NATIVE_MOBILE = !IS_DESKTOP && (IS_ANDROID_NATIVE || IS_IOS_NATIVE);
  const LS_KEY = 'crossdrop.settings.v1';
  const APP_VERSION = '1.2.0';

  if (IS_NATIVE_MOBILE) {
    global.__CROSSDROP_NATIVE__ = IS_ANDROID_NATIVE ? 'android' : 'ios';
  }

  let settings = {};
  let info = {};
  let desktopInfo = null;

  function webDefaults() {
    return {
      saveDir: '',
      signalMode: 'cloud',
      signalHost: '',
      signalPort: 443,
      signalPath: '/',
      signalKey: 'peerjs',
      signalSecure: true,
      useStun: true,
      turnUrl: '',
      turnUser: '',
      turnSecret: '',
      relayUrl: '',
      relayToken: '',
      linkMode: 'auto',
      autoAccept: false
    };
  }

  function detectPlatform() {
    const ua = navigator.userAgent;
    if (/Android/i.test(ua)) return 'Android 浏览器';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS 浏览器';
    if (/Macintosh/i.test(ua)) return 'macOS 浏览器';
    return '浏览器';
  }

  /* ---------------- 原生手机桥（异步 RPC） ---------------- */
  const pendingCalls = Object.create(null);
  let rpcSeq = 0;

  function nativePost(msg) {
    if (IS_ANDROID_NATIVE) {
      global.CDNativeAndroid.postMessage(JSON.stringify(msg));
    } else if (IS_IOS_NATIVE) {
      global.webkit.messageHandlers.cdBridge.postMessage(msg);
    }
  }

  function nativeCall(method, params, timeoutMs) {
    return new Promise(function (resolve, reject) {
      rpcSeq += 1;
      const id = 'nr' + rpcSeq;
      const ms = timeoutMs || 120000;
      const timer = setTimeout(function () {
        delete pendingCalls[id];
        reject(new Error('原生操作超时：' + method));
      }, ms);
      pendingCalls[id] = {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); }
      };
      nativePost({ id: id, method: method, params: params || {} });
    });
  }

  global.CDMobileBridge = {
    _resolve: function (id, ok, data) {
      const p = pendingCalls[id];
      if (!p) return;
      delete pendingCalls[id];
      if (ok) p.resolve(data);
      else p.reject(new Error((data && data.error) || (typeof data === 'string' ? data : '') || '原生操作失败'));
    }
  };

  const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let b64Table = null;
  function getB64Table() {
    if (!b64Table) {
      b64Table = new Uint8Array(256);
      for (let i = 0; i < B64_CHARS.length; i += 1) b64Table[B64_CHARS.charCodeAt(i)] = i;
    }
    return b64Table;
  }

  function bytesToBase64(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const len = bytes.byteLength;
    const parts = [];
    let i = 0;
    for (; i + 2 < len; i += 3) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      parts.push(B64_CHARS[(n >> 18) & 63], B64_CHARS[(n >> 12) & 63], B64_CHARS[(n >> 6) & 63], B64_CHARS[n & 63]);
    }
    const rem = len - i;
    if (rem === 1) {
      const n = bytes[i] << 16;
      parts.push(B64_CHARS[(n >> 18) & 63], B64_CHARS[(n >> 12) & 63], '==');
    } else if (rem === 2) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
      parts.push(B64_CHARS[(n >> 18) & 63], B64_CHARS[(n >> 12) & 63], B64_CHARS[(n >> 6) & 63], '=');
    }
    return parts.join('');
  }

  function base64ToBytes(b64) {
    const clean = String(b64 || '').replace(/[\r\n\s]/g, '');
    if (!clean.length) return new Uint8Array(0);
    const table = getB64Table();
    let pad = 0;
    if (clean.charAt(clean.length - 1) === '=') pad += 1;
    if (clean.length >= 2 && clean.charAt(clean.length - 2) === '=') pad += 1;
    const len = Math.floor((clean.length * 3) / 4) - pad;
    const out = new Uint8Array(len);
    let o = 0;
    for (let i = 0; i < clean.length; i += 4) {
      const c0 = table[clean.charCodeAt(i)] || 0;
      const c1 = table[clean.charCodeAt(i + 1)] || 0;
      const c2 = table[clean.charCodeAt(i + 2)] || 0;
      const c3 = table[clean.charCodeAt(i + 3)] || 0;
      const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
      if (o < len) { out[o++] = (n >> 16) & 255; }
      if (o < len) { out[o++] = (n >> 8) & 255; }
      if (o < len) { out[o++] = n & 255; }
    }
    return out;
  }

  /* 把原生文件描述包装成 transfer.js 需要的 File 形态（支持任意大偏移流式切片） */
  function makeNativeFile(entry) {
    const token = String(entry.token || '');
    const size = Math.max(0, Math.floor(Number(entry.size) || 0));
    const name = String(entry.name || 'file');
    const rawRel = String(entry.rel || '').replace(/^[/\\]+|[/\\]+$/g, '');
    const webkitPath = rawRel ? rawRel + '/' + name : name;
    return {
      name: name,
      size: size,
      type: String(entry.type || ''),
      webkitRelativePath: webkitPath,
      slice: function (start, end) {
        const s = Math.max(0, Math.min(size, Math.floor(Number(start) || 0)));
        const e = Math.max(s, Math.min(size, end === undefined || end === null ? size : Math.floor(Number(end))));
        const len = e - s;
        return {
          arrayBuffer: async function () {
            if (len === 0) return new ArrayBuffer(0);
            const res = await nativeCall('readChunk', { token: token, offset: s, length: len }, 600000);
            const bytes = base64ToBytes(res && res.data);
            if (bytes.byteLength !== len) {
              throw new Error('读取源文件长度不符（期望 ' + len + ' 字节，实得 ' + bytes.byteLength + '），源文件可能已被移动或修改');
            }
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          }
        };
      }
    };
  }

  const activeRecvIds = new Set();
  let sendingBatch = false;
  let lastAwake = null;

  function syncKeepAwake() {
    if (!IS_NATIVE_MOBILE) return;
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const want = sendingBatch || activeRecvIds.size > 0 || !hidden;
    if (want === lastAwake) return;
    lastAwake = want;
    nativeCall('setKeepAwake', { active: want }, 15000).catch(function () {});
  }

  if (IS_NATIVE_MOBILE && typeof document !== 'undefined' && typeof global.addEventListener === 'function') {
    document.addEventListener('visibilitychange', syncKeepAwake);
    global.addEventListener('pageshow', syncKeepAwake);
    global.addEventListener('pagehide', syncKeepAwake);
  }

  function onTransferEvent(type, payload) {
    if (!IS_NATIVE_MOBILE) return;
    if (type === 'send-batch-start') sendingBatch = true;
    else if (type === 'send-batch-end') sendingBatch = false;
    else if (type === 'recv-start' && payload && payload.id) activeRecvIds.add(String(payload.id));
    else if ((type === 'recv-end' || type === 'recv-abort') && payload && payload.id) activeRecvIds.delete(String(payload.id));
    else if (type === 'disconnected') activeRecvIds.clear();
    syncKeepAwake();
  }

  /* ---------------- 初始化与设置 ---------------- */
  async function init() {
    if (IS_DESKTOP) {
      desktopInfo = await bridge.getSystemInfo();
      settings = await bridge.getSettings();
      info = {
        desktop: true,
        nativeMobile: false,
        platform: desktopInfo.platform === 'win32' ? 'Windows 桌面版' : desktopInfo.platform,
        version: desktopInfo.version,
        saveDir: desktopInfo.saveDir
      };
    } else if (IS_NATIVE_MOBILE) {
      let saved = {};
      try {
        saved = await nativeCall('getSettings', {});
      } catch {
        saved = {};
      }
      settings = Object.assign(webDefaults(), saved || {});
      syncKeepAwake();
      info = {
        desktop: false,
        nativeMobile: true,
        platform: IS_ANDROID_NATIVE ? 'Android 手机版' : 'iPhone 版',
        version: APP_VERSION,
        saveDir: settings.saveDir || (IS_ANDROID_NATIVE ? '下载/CrossDrop' : '文件 App › CrossDrop')
      };
      if (!settings.saveDir) settings.saveDir = info.saveDir;
    } else {
      info = { desktop: false, nativeMobile: false, platform: detectPlatform(), version: APP_VERSION, saveDir: '浏览器默认下载目录' };
      try {
        settings = Object.assign(webDefaults(), JSON.parse(localStorage.getItem(LS_KEY) || '{}'));
      } catch {
        settings = webDefaults();
      }
    }
    return { settings, info };
  }

  function getSettings() {
    return settings;
  }

  async function saveSettings(patch) {
    settings = Object.assign({}, settings, patch);
    if (IS_DESKTOP) {
      settings = await bridge.setSettings(patch);
    } else if (IS_NATIVE_MOBILE) {
      try {
        const saved = await nativeCall('saveSettings', patch || {});
        if (saved && typeof saved === 'object') settings = Object.assign(settings, saved);
      } catch {
        /* 原生持久化失败不影响本次会话使用 */
      }
    } else {
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(settings));
      } catch {
        /* 隐私模式下写入失败，本次会话仍生效 */
      }
    }
    if (patch && patch.saveDir) info.saveDir = settings.saveDir;
    return settings;
  }

  /* 只弹出目录选择框并返回路径，不立即写设置；由调用方决定何时保存 */
  async function pickSaveDir() {
    if (IS_DESKTOP) return bridge.pickSaveDir();
    if (IS_NATIVE_MOBILE) {
      const res = await nativeCall('pickSaveDir', {}, 600000);
      const dir = res && res.dir ? String(res.dir) : '';
      return dir || null;
    }
    return null;
  }

  async function createSink(meta) {
    if (IS_DESKTOP) {
      const session = await bridge.recvBegin({ name: meta.name, size: meta.size, rel: meta.rel || '' });
      let ended = false;
      return {
        async write(bytes) {
          if (ended) return;
          const ok = await bridge.recvChunk(session.id, bytes);
          if (ok === false) throw new Error('接收会话已关闭，无法继续写入');
        },
        async close() {
          if (ended) return { path: session.path };
          ended = true;
          const result = await bridge.recvEnd(session.id);
          if (result && result.error) throw new Error(result.error);
          return { path: (result && result.path) || session.path };
        },
        async abort() {
          ended = true;
          try {
            await bridge.recvAbort(session.id);
          } catch {
            /* 已清理 */
          }
        }
      };
    }

    if (IS_NATIVE_MOBILE) {
      const session = await nativeCall('recvBegin', {
        name: meta.name,
        size: meta.size,
        rel: meta.rel || '',
        mime: meta.mime || ''
      }, 120000);
      let ended = false;
      return {
        async write(bytes) {
          if (ended) return;
          const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          if (!u8.byteLength) return;
          const res = await nativeCall('recvChunk', {
            sessionId: session.sessionId,
            data: bytesToBase64(u8)
          }, 180000);
          if (!res || res.ok !== true) throw new Error((res && res.error) || '原生文件写入失败');
        },
        async close() {
          if (ended) return { path: session.path || '' };
          ended = true;
          const res = await nativeCall('recvEnd', { sessionId: session.sessionId }, 180000);
          return { path: (res && res.path) || session.path || '' };
        },
        async abort() {
          if (ended) return;
          ended = true;
          try {
            await nativeCall('recvAbort', { sessionId: session.sessionId }, 60000);
          } catch {
            /* 原生侧已清理 */
          }
        }
      };
    }

    const parts = [];
    const name = meta.name || 'file';
    let ended = false;
    return {
      async write(bytes) {
        if (!ended) parts.push(bytes);
      },
      async close() {
        if (ended) return { path: '浏览器下载：' + name };
        ended = true;
        const blob = new Blob(parts, { type: 'application/octet-stream' });
        parts.length = 0;
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 180000);
        return { path: '浏览器下载：' + name };
      },
      async abort() {
        ended = true;
        parts.length = 0;
      }
    };
  }

  async function pickNativeFiles(isFolder) {
    if (!IS_NATIVE_MOBILE) return [];
    const res = await nativeCall(isFolder ? 'pickFolder' : 'pickFiles', {}, 600000);
    const list = res && Array.isArray(res.files) ? res.files : [];
    return list.map(makeNativeFile);
  }

  function releaseNativeTokens() {
    if (!IS_NATIVE_MOBILE) return;
    nativeCall('releaseTokens', {}, 15000).catch(function () {});
    activeRecvIds.clear();
    sendingBatch = false;
    lastAwake = null;
    nativeCall('setKeepAwake', { active: false }, 15000).catch(function () {});
  }

  function openInFolder(target) {
    if (IS_DESKTOP && target) bridge.showItemInFolder(target);
    else if (IS_NATIVE_MOBILE && target) nativeCall('openReceived', { path: target }, 30000).catch(function () {});
  }

  function openPath(target) {
    if (IS_DESKTOP && target) bridge.openPath(target);
    else if (IS_NATIVE_MOBILE && target) nativeCall('openReceived', { path: target }, 30000).catch(function () {});
  }

  function formatBytes(value) {
    const n = Number(value) || 0;
    if (n < 1024) return n + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let size = n / 1024;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
      size /= 1024;
      unit += 1;
    }
    return (size >= 100 ? size.toFixed(0) : size.toFixed(size >= 10 ? 1 : 2)) + ' ' + units[unit];
  }

  function formatSpeed(bytesPerSecond) {
    const n = Number(bytesPerSecond) || 0;
    if (!n) return '—';
    return formatBytes(n) + '/s';
  }

  global.CDPlatform = {
    isDesktop: IS_DESKTOP,
    isNativeMobile: IS_NATIVE_MOBILE,
    nativePlatform: IS_ANDROID_NATIVE ? 'android' : (IS_IOS_NATIVE ? 'ios' : ''),
    init: init,
    getSettings: getSettings,
    saveSettings: saveSettings,
    pickSaveDir: pickSaveDir,
    createSink: createSink,
    pickNativeFiles: pickNativeFiles,
    releaseNativeTokens: releaseNativeTokens,
    onTransferEvent: onTransferEvent,
    openInFolder: openInFolder,
    openPath: openPath,
    formatBytes: formatBytes,
    formatSpeed: formatSpeed,
    info: function () { return info; }
  };
})(window);
