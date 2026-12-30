/* 传输核心：PeerJS 信令 + WebRTC 数据通道 + 自建中继 + 严格有序分片文件协议 */

(function (global) {
  'use strict';

  const CHUNK_SIZE = 64 * 1024;
  const HIGH_WATER = 2 * 1024 * 1024;
  const LOW_WATER = 1 * 1024 * 1024;
  const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const PEER_PREFIX = 'crossdrop-';
  const ACK_TIMEOUT = 60000;
  const CONFIRM_TIMEOUT = 120000;

  function randomCode(length) {
    const len = length || 8;
    const bytes = new Uint8Array(len);
    global.crypto.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < len; i += 1) out += ALPHABET[bytes[i] % ALPHABET.length];
    return out;
  }

  function normalizeCode(input) {
    return String(input || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  }

  function isValidCode(code) {
    const raw = normalizeCode(code);
    if (raw.length !== 8) return false;
    for (let i = 0; i < raw.length; i += 1) {
      if (ALPHABET.indexOf(raw[i]) < 0) return false;
    }
    return true;
  }

  function displayCode(code) {
    const raw = String(code || '');
    return raw.length > 4 ? raw.slice(0, 4) + '-' + raw.slice(4) : raw;
  }

  function listenOff(target, type, fn) {
    try {
      if (target && typeof target.off === 'function') target.off(type, fn);
      else if (target && typeof target.removeListener === 'function') target.removeListener(type, fn);
    } catch {
      /* 忽略 */
    }
  }

  function create(options) {
    const opts = options || {};
    const emit = typeof opts.onEvent === 'function' ? opts.onEvent : function () {};
    const getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : function () { return {}; };
    const selfName = typeof opts.name === 'function' ? opts.name : function () { return '未命名设备'; };

    let peer = null;
    let conn = null;
    let code = '';
    let destroyed = false;
    let starting = false;
    let linkMode = 'auto';

    let retryTimer = null;
    let peerBackoff = 2500;
    let idAttempts = 0;
    let emittedCode = '';

    let relayHost = null;
    let rehostTimer = null;
    let rehostDelay = 3000;
    let hostFatal = false;
    let lastHostNoticeAt = 0;

    let guestAttempt = null;
    const guestLinks = new Set();
    let relayFallbackTimer = null;

    let pendingTarget = null;
    let pendingTimer = null;
    let connectTarget = '';

    let sending = false;
    let cancelRequested = false;
    let queueCursor = 0;
    let activeSendId = null;
    let activeBatch = [];
    let remoteSendError = '';

    let current = null;
    let rxChain = Promise.resolve();
    let peerInfo = null;
    let peerAckSupported = false;
    let peerConfirmSupported = false;
    let confirmWaiter = null;
    let incomingBatch = null;
    const ackWaiters = new Map();
    let connectedFlag = false;
    let peerUnavailableAt = 0;

    function status(state, message) {
      emit('status', { state: state, message: message });
    }

    function notice(level, message) {
      emit('notice', { level: level, message: message });
    }

    function emitCode(force) {
      if (!force && emittedCode === code) return;
      emittedCode = code;
      emit('code', { code: code, display: displayCode(code) });
    }

    function sendControl(obj) {
      if (!conn || !conn.open) return false;
      try {
        conn.send(JSON.stringify(obj));
        return true;
      } catch {
        return false;
      }
    }

    function clearIncomingPrompt(emitCancel, reason) {
      const b = incomingBatch;
      incomingBatch = null;
      if (!b) return;
      clearTimeout(b.timer);
      if (emitCancel) emit('recv-confirm-cancelled', { bid: b.bid, reason: reason || 'cancelled' });
    }

    function rejectConfirmWaiter(error) {
      const w = confirmWaiter;
      confirmWaiter = null;
      if (!w) return;
      clearTimeout(w.timer);
      try { w.reject(error || new Error('连接已断开')); } catch { /* 忽略 */ }
    }

    function respondBatch(bid, accept) {
      if (!incomingBatch) return false;
      const b = incomingBatch;
      const targetBid = String(bid || b.bid);
      if (b.bid !== targetBid) return false;
      incomingBatch = null;
      clearTimeout(b.timer);
      sendControl({ t: 'batch-res', bid: b.bid, accept: !!accept });
      return true;
    }

    function waitForBatchDecision(bid) {
      return new Promise(function (resolve, reject) {
        if (confirmWaiter) rejectConfirmWaiter(new Error('已取消'));
        const timer = setTimeout(function () {
          if (confirmWaiter && confirmWaiter.bid === bid) confirmWaiter = null;
          reject(new Error('等待对方确认接收超时，请稍后重试'));
        }, CONFIRM_TIMEOUT + 15000);
        confirmWaiter = {
          bid: bid,
          timer: timer,
          resolve: function () { clearTimeout(timer); resolve(true); },
          reject: function (err) { clearTimeout(timer); reject(err); }
        };
      });
    }

    function peerOptions() {
      const config = getConfig() || {};
      const result = {
        debug: 0,
        config: { iceServers: config.iceServers || [] }
      };
      const signal = config.signaling || {};
      if (signal.mode === 'custom' && signal.host) {
        const raw = String(signal.host).trim();
        result.host = raw.replace(/^(wss?|https?):\/\//i, '').split('/')[0];
        result.port = Number(signal.port) || 443;
        try {
          const parsed = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : 'http://' + raw);
          if (parsed.hostname) result.host = parsed.hostname;
          if (parsed.port && (!signal.port || Number(signal.port) === 443)) result.port = Number(parsed.port);
        } catch {
          /* 使用已清理的 host */
        }
        result.path = signal.path || '/';
        result.key = signal.key || 'peerjs';
        result.secure = signal.secure !== false;
      }
      return result;
    }

    function relayConfig() {
      const config = getConfig() || {};
      const relay = config.relay || {};
      return { url: String(relay.url || '').trim(), token: relay.token || '' };
    }

    function start() {
      if (destroyed) return;
      if (!code) code = randomCode(8);

      const config = getConfig() || {};
      linkMode = config.linkMode || 'auto';
      const relay = relayConfig();
      const canRelay = linkMode !== 'peer' && !!relay.url;
      const usePeer = linkMode !== 'relay';

      if (!usePeer && !canRelay) {
        status('error', '未配置自建服务地址');
        return;
      }

      if (canRelay) startRelayHost();
      if (usePeer) startPeer();
    }

    /* ------------------------------------------------------------ 自建服务主机位 */

    function startRelayHost() {
      if (destroyed || relayHost || linkMode === 'peer') return;
      const relay = relayConfig();
      if (!relay.url) return;
      hostFatal = false;

      const link = global.CDRelay.create({
        url: relay.url,
        token: relay.token,
        role: 'host',
        code: code
      });
      relayHost = link;

      link.on('registered', function () {
        if (destroyed || relayHost !== link) return;
        rehostDelay = 3000;
        emitCode(false);
        if (!(conn && conn.open)) {
          status('ready', linkMode === 'relay' ? '就绪 · 等待对方连接' : '自建服务已就绪，等待对方连接');
        }
      });

      link.on('connection', function (session) {
        if (destroyed || relayHost !== link) {
          try { session.close(true); } catch { /* 忽略 */ }
          return;
        }
        attach(session, false, 'relay');
      });

      link.on('error', function (payload) {
        if (destroyed || relayHost !== link) return;
        const reason = payload && payload.reason;
        if (reason === 'token') {
          hostFatal = true;
          status('error', '自建服务口令不对，请在设置里检查');
          notice('error', '自建服务口令不对，请在设置里检查');
        } else if (reason === 'socket') {
          const now = Date.now();
          if (now - lastHostNoticeAt > 15000) {
            lastHostNoticeAt = now;
            notice('warn', '自建服务暂时连不上，正在自动重试');
          }
        }
      });

      link.on('close', function (payload) {
        if (relayHost !== link) return;
        relayHost = null;
        if (destroyed) return;
        const reason = (payload && payload.reason) || '';
        if (hostFatal || reason === 'token') {
          status('error', '自建服务口令不对，请在设置里检查');
          return;
        }
        if (linkMode === 'peer') return;
        scheduleRelayRehost();
      });
    }

    function scheduleRelayRehost() {
      if (rehostTimer || destroyed || linkMode === 'peer') return;
      rehostTimer = setTimeout(function () {
        rehostTimer = null;
        if (destroyed || linkMode === 'peer') return;
        if (!relayConfig().url) return;
        startRelayHost();
      }, rehostDelay);
      rehostDelay = Math.min(rehostDelay * 2, 30000);
    }

    function closeRelayHost() {
      if (rehostTimer) {
        clearTimeout(rehostTimer);
        rehostTimer = null;
      }
      const old = relayHost;
      relayHost = null;
      if (old) {
        try { old.close(); } catch { /* 忽略 */ }
      }
    }

    /* ------------------------------------------------------------ PeerJS 信令 */

    function startPeer() {
      if (destroyed || peer) return;
      starting = true;
      if (!(conn && conn.open) && linkMode !== 'relay') status('boot', '正在连接信令服务');

      let instance;
      try {
        instance = new global.Peer(PEER_PREFIX + code.toLowerCase(), peerOptions());
      } catch (error) {
        starting = false;
        status('error', '无法初始化连接：' + (error && error.message ? error.message : '未知错误'));
        scheduleRebuild();
        return;
      }

      peer = instance;

      instance.on('open', function () {
        if (destroyed || peer !== instance) return;
        starting = false;
        idAttempts = 0;
        peerBackoff = 2500;
        emitCode(false);
        if (conn && conn.open) {
          status('connected', '已连接');
        } else {
          status('ready', '就绪 · 等待对方连接');
        }
        if (pendingTarget && !(conn && conn.open)) {
          const target = pendingTarget;
          clearPendingTarget();
          setTimeout(function () {
            if (!destroyed && !(conn && conn.open)) connectTo(target);
          }, 0);
        }
      });

      instance.on('connection', function (incoming) {
        if (destroyed || peer !== instance) {
          try { incoming.close(); } catch { /* 忽略 */ }
          return;
        }
        incoming.__cdOwnerPeer = instance;
        attach(incoming, false, 'peer');
      });

      instance.on('disconnected', function () {
        if (destroyed || peer !== instance) return;
        /* 信令断开不影响已建立的 DataConnection，仅在无连接时提示重连 */
        if (!(conn && conn.open)) status('boot', '信令断开，正在重连');
        try {
          instance.reconnect();
        } catch {
          scheduleRebuild();
        }
      });

      instance.on('close', function () {
        if (destroyed || peer !== instance) return;
        peer = null;
        starting = false;
        if (!(conn && conn.open)) status('boot', '信令连接关闭，正在重建');
        scheduleRebuild();
      });

      instance.on('error', function (error) {
        if (destroyed || peer !== instance) return;
        const type = error && error.type;
        if (type !== 'unavailable-id') starting = false;

        if (type === 'unavailable-id') {
          idAttempts += 1;
          if (idAttempts <= 5) {
            /* 连接码与公网上其它用户冲突：换码后主机位与信令都要同步更新 */
            code = randomCode(8);
            closeRelayHost();
            const old = peer;
            peer = null;
            try { old.removeAllListeners(); old.destroy(); } catch { /* 忽略 */ }
            starting = false;
            emitCode(true);
            start();
            return;
          }
          status('error', '连接码被占用，请稍后重试');
          return;
        }

        if (type === 'peer-unavailable') {
          if (conn && conn.open) return;
          clearPendingTarget();
          const now = Date.now();
          if (now - peerUnavailableAt > 2500) {
            peerUnavailableAt = now;
            notice('warn', canRelayNow() ? '直连未找到对方，尝试通过自建服务连接…' : '对方暂时不可达：请确认对方屏幕亮着、App 在前台且右上角显示“就绪”');
          }
          if (relayFallbackTimer && connectTarget) {
            clearTimeout(relayFallbackTimer);
            relayFallbackTimer = null;
            connectRelay(connectTarget);
          } else if (!(conn && conn.open)) {
            status('ready', canRelayNow() ? '直连未找到对方' : '没有找到对方');
          }
          return;
        }

        if (type === 'browser-incompatible') {
          status('error', '当前浏览器不支持 WebRTC');
          return;
        }

        if (type === 'network' || type === 'server-error' || type === 'socket-error' || type === 'socket-closed') {
          if (!(conn && conn.open)) status('error', '信令服务连不上，正在重试');
          scheduleRebuild();
          return;
        }
        notice('error', '连接异常：' + (error && error.message ? error.message : type || '未知错误'));
      });
    }

    function canRelayNow() {
      const config = getConfig() || {};
      return (config.linkMode || linkMode) !== 'peer' && !!relayConfig().url;
    }

    function scheduleRebuild() {
      if (destroyed || retryTimer) return;
      const delay = peerBackoff;
      peerBackoff = Math.min(peerBackoff * 2, 30000);
      retryTimer = setTimeout(function () {
        retryTimer = null;
        rebuildPeer();
      }, delay);
    }

    function rebuildPeer() {
      if (destroyed) return;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      const old = peer;
      peer = null;
      starting = false;
      if (old) {
        try {
          old.removeAllListeners();
          old.destroy();
        } catch {
          /* 已销毁 */
        }
      }
      /* 重建信令只清理属于旧 Peer 的通道，不影响正在用的自建中继连接 */
      if (conn && conn.kind === 'peer' && (!old || conn.__cdOwnerPeer === old)) {
        const staleConn = conn;
        conn = null;
        try { staleConn.close(); } catch { /* 忽略 */ }
      }
      startPeer();
    }

    /* ------------------------------------------------------------ 主动连接 */

    function clearPendingTarget() {
      pendingTarget = null;
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
    }

    function cancelGuestAttempt(closeAttachedToo) {
      const attempt = guestAttempt;
      guestAttempt = null;
      if (attempt) {
        attempt.cancelled = true;
        if (attempt.timer) clearTimeout(attempt.timer);
        if (attempt.link && (!attempt.attached || closeAttachedToo)) {
          try { attempt.link.close(); } catch { /* 忽略 */ }
        }
      }
    }

    function cancelOutgoingPlan() {
      clearPendingTarget();
      if (relayFallbackTimer) {
        clearTimeout(relayFallbackTimer);
        relayFallbackTimer = null;
      }
      cancelGuestAttempt(false);
      connectTarget = '';
    }

    function connectTo(input) {
      const target = normalizeCode(input);
      if (!isValidCode(target)) {
        notice('warn', '连接码是 8 位字符（不含 0、1、I、O），请检查后再试');
        return false;
      }
      if (target === code) {
        notice('warn', '这是你自己的连接码，请填对方的');
        return false;
      }
      if (conn && conn.open) {
        notice('warn', '已经有一个连接了，请先断开');
        return false;
      }
      if (conn || pendingTarget || relayFallbackTimer || (guestAttempt && !guestAttempt.attached)) {
        notice('warn', '正在连接中，请稍候');
        return false;
      }

      const config = getConfig() || {};
      linkMode = config.linkMode || linkMode || 'auto';
      const canRelay = linkMode !== 'peer' && !!relayConfig().url;
      if (linkMode === 'relay' && !canRelay) {
        status('error', '未配置自建服务地址，无法使用自建服务连接');
        return false;
      }

      connectTarget = target;
      status('connecting', '正在连接 ' + displayCode(target));
      emit('connecting', { target: target, display: displayCode(target) });

      const peerReady = !!(peer && peer.open);
      if (linkMode !== 'relay') {
        if (peerReady) {
          const dataConnection = peer.connect(PEER_PREFIX + target.toLowerCase(), {
            reliable: true,
            serialization: 'binary'
          });
          dataConnection.__cdOwnerPeer = peer;
          attach(dataConnection, true, 'peer');
        } else {
          pendingTarget = target;
          pendingTimer = setTimeout(function () {
            pendingTimer = null;
            if (pendingTarget !== target || destroyed || (conn && conn.open)) return;
            pendingTarget = null;
            notice('warn', '信令连接超时，请检查网络或改用自建服务');
            status('ready', '连接超时');
          }, 25000);
          notice('info', '信令还在连接，连上后会自动与对方建立通道');
        }
      }

      if (canRelay) {
        const delay = peerReady ? 4000 : 0;
        relayFallbackTimer = setTimeout(function () {
          relayFallbackTimer = null;
          if (!conn || !conn.open) connectRelay(target);
        }, delay);
      }

      return true;
    }

    function connectRelay(target) {
      if (destroyed || (conn && conn.open)) return;
      const relay = relayConfig();
      if (!relay.url) return;

      /* 清理上一轮尚未建立成功的 guest 连接 */
      cancelGuestAttempt(false);

      const attempt = { target: target, attempts: 0, timer: null, cancelled: false, link: null, attached: false };
      guestAttempt = attempt;

      const isActive = function () {
        return !destroyed && !attempt.cancelled && guestAttempt === attempt && !(conn && conn.open);
      };

      const open = function () {
        attempt.timer = null;
        if (!isActive()) return;
        attempt.attempts += 1;

        let link;
        try {
          link = global.CDRelay.create({
            url: relay.url,
            token: relay.token,
            role: 'guest',
            target: target
          });
        } catch (error) {
          if (isActive()) attempt.timer = setTimeout(open, 2000);
          return;
        }

        attempt.link = link;
        guestLinks.add(link);
        let sessionStarted = false;

        link.on('connection', function (session) {
          if (!isActive()) {
            try { session.close(true); } catch { /* 忽略 */ }
            return;
          }
          sessionStarted = true;
          attempt.attached = true;
          attach(session, true, 'relay');
        });

        link.on('error', function (payload) {
          const reason = payload && payload.reason;
          if (reason === 'token') {
            attempt.cancelled = true;
            status('error', '自建服务口令不对，请在设置里检查');
            notice('error', '自建服务口令不对，请在设置里检查');
          }
        });

        link.on('close', function (payload) {
          guestLinks.delete(link);
          if (relayGuestIs(link)) relayGuestClear(link);
          if (sessionStarted || destroyed || !isActive()) return;

          const reason = (payload && payload.reason) || 'socket';
          if (reason === 'token') {
            attempt.cancelled = true;
            status('error', '自建服务口令不对，请在设置里检查');
            return;
          }
          if (reason === 'busy') {
            attempt.cancelled = true;
            status('ready', '对方正在连接其他设备');
            notice('warn', '对方正在连接或传输其它会话，请稍后再试');
            return;
          }
          if (reason === 'no-host' && attempt.attempts < 4) {
            attempt.timer = setTimeout(open, 1800);
            return;
          }
          if (reason === 'no-host') {
            attempt.cancelled = true;
            status('ready', '没有找到对方');
            notice('warn', '自建服务上没有找到对方：确认双方填的是同一个服务地址和口令');
            return;
          }
          if (attempt.attempts < 4) {
            attempt.timer = setTimeout(open, 2200);
            return;
          }
          attempt.cancelled = true;
          status('ready', '连接失败');
          notice('error', '自建服务连不上：请检查地址、端口、证书与防火墙');
        });
      };

      open();
    }

    function relayGuestIs(link) {
      return guestLinks.has(link);
    }
    function relayGuestClear(link) {
      guestLinks.delete(link);
    }

    /* ------------------------------------------------------------ 数据通道绑定 */

    function attach(dataConnection, outgoing, kind) {
      if (destroyed || !dataConnection) {
        try { if (dataConnection) dataConnection.close(); } catch { /* 忽略 */ }
        return;
      }

      const linkKind = kind || 'peer';
      const previous = conn;
      conn = dataConnection;
      conn.kind = linkKind;

      if (!dataConnection.open) {
        status('busy', outgoing ? '正在建立直连通道…' : '对方正在接入，正在建立通道…');
        if (!outgoing) notice('info', '有设备正在尝试连接你，正在建立通道…');
      }

      if (relayFallbackTimer) {
        clearTimeout(relayFallbackTimer);
        relayFallbackTimer = null;
      }

      if (previous && previous !== dataConnection) {
        try { previous.close(); } catch { /* 旧通道关闭事件会因 conn 已变更而忽略 */ }
      }

      let closedHandled = false;
      let opened = false;
      let lastErrorAt = 0;

      const finishClose = function (message) {
        if (closedHandled) return;
        closedHandled = true;
        clearTimeout(handshakeTimer);
        listenOff(dataConnection, 'open', onOpen);
        listenOff(dataConnection, 'data', onData);
        listenOff(dataConnection, 'close', onClose);
        listenOff(dataConnection, 'error', onError);
        if (conn !== dataConnection) return;

        conn = null;
        peerInfo = null;
        peerAckSupported = false;
        peerConfirmSupported = false;
        rejectAckWaiters(new Error('连接已断开'));
        rejectConfirmWaiter(new Error('连接已断开'));
        clearIncomingPrompt(true, 'disconnected');
        abortCurrent(false);
        status((peer && peer.open) || relayHost ? 'ready' : 'boot', message || '连接已断开');
        emitDisconnected();
      };

      const onOpen = function () {
        if (opened || closedHandled) return;
        if (destroyed || conn !== dataConnection) {
          try { dataConnection.close(); } catch { /* 忽略 */ }
          return;
        }
        opened = true;
        clearTimeout(handshakeTimer);
        clearPendingTarget();
        connectTarget = '';
        if (relayFallbackTimer) {
          clearTimeout(relayFallbackTimer);
          relayFallbackTimer = null;
        }
        /* 其它通道已连上：取消还没完成的 guest 尝试（已绑定的当前 guest 除外） */
        if (guestAttempt) {
          if (guestAttempt.attached && guestAttempt.link && dataConnection.__cdOwnerLink === guestAttempt.link) {
            guestAttempt = null;
          } else {
            cancelGuestAttempt(false);
          }
        }

        connectedFlag = true;
        status('connected', outgoing ? '已连接到对方' : '对方已接入');
        emit('connected', { mine: outgoing, kind: linkKind });
        try {
          dataConnection.send(JSON.stringify({
            t: 'hello',
            name: selfName(),
            platform: navigator.userAgent.indexOf('Electron') >= 0 ? 'desktop' : 'web',
            ack: true,
            confirm: true
          }));
        } catch {
          /* hello 发送失败由后续控制/关闭处理 */
        }
        if (linkKind === 'relay') {
          emit('transport', { relay: true, kind: 'relay', localType: 'relay', remoteType: 'relay' });
        } else {
          inspectTransport(dataConnection, 0);
        }
      };

      const onData = function (data) {
        if (destroyed || closedHandled || conn !== dataConnection) return;
        enqueueIncoming(data);
      };

      const onClose = function () {
        finishClose('连接已断开');
      };

      const onError = function (error) {
        const now = Date.now();
        if (now - lastErrorAt < 3000) return;
        lastErrorAt = now;
        notice('warn', '通道异常：' + (error && error.message ? error.message : '未知错误'));
      };

      dataConnection.on('open', onOpen);
      dataConnection.on('data', onData);
      dataConnection.on('close', onClose);
      dataConnection.on('error', onError);

      if (linkKind === 'relay' && guestAttempt && guestAttempt.link) {
        /* 标记这条 session 属于哪个 guest controller，避免 onOpen 误关自己 */
        dataConnection.__cdOwnerLink = guestAttempt.link;
      }

      const timeout = linkKind === 'relay' ? 15000 : 22000;
      var handshakeTimer = setTimeout(function () {
        if (opened || closedHandled || conn !== dataConnection || dataConnection.open) return;
        try { dataConnection.close(); } catch { /* 忽略 */ }
        finishClose('连接超时');
        notice('warn', linkKind === 'relay'
          ? '自建服务通道没有建立：检查地址、口令与端口是否放通'
          : '直连没有建立：可在设置里填自建服务地址，自动改走中继');
      }, timeout);

      if (dataConnection.open) setTimeout(onOpen, 0);
    }

    function emitDisconnected() {
      if (!connectedFlag) return;
      connectedFlag = false;
      emit('disconnected', {});
    }

    function inspectTransport(sourceConn, attempt) {
      const source = sourceConn || conn;
      const pc = source && source.peerConnection;
      if (!pc || typeof pc.getStats !== 'function') return;
      pc.getStats().then(function (stats) {
        if (destroyed || conn !== source) return;
        let pairId = null;
        stats.forEach(function (report) {
          if (report.type === 'transport' && report.selectedCandidatePairId) pairId = report.selectedCandidatePairId;
        });
        if (!pairId) {
          stats.forEach(function (report) {
            if (report.type === 'candidate-pair' && report.nominated && report.state === 'succeeded') pairId = report.id;
          });
        }
        if (!pairId) {
          stats.forEach(function (report) {
            if (!pairId && report.type === 'candidate-pair' && report.state === 'succeeded') pairId = report.id;
          });
        }
        let remoteType = null;
        let localType = null;
        if (pairId && stats.get(pairId)) {
          const pair = stats.get(pairId);
          const remote = stats.get(pair.remoteCandidateId);
          const local = stats.get(pair.localCandidateId);
          remoteType = remote ? remote.candidateType : null;
          localType = local ? local.candidateType : null;
        }
        if (!remoteType && !localType && (attempt || 0) < 2) {
          setTimeout(function () { inspectTransport(source, (attempt || 0) + 1); }, 1500);
          return;
        }
        emit('transport', { relay: remoteType === 'relay' || localType === 'relay', remoteType: remoteType, localType: localType });
      }).catch(function () {});
    }

    /* ------------------------------------------------------------ 严格有序接收 */

    function toBytes(data) {
      if (data instanceof ArrayBuffer || Object.prototype.toString.call(data) === '[object ArrayBuffer]') return Promise.resolve(new Uint8Array(data));
      if (data && typeof data.arrayBuffer === 'function') {
        return data.arrayBuffer().then(function (buffer) { return new Uint8Array(buffer); });
      }
      if (ArrayBuffer.isView(data)) {
        return Promise.resolve(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      }
      return Promise.resolve(null);
    }

    function enqueueIncoming(data) {
      rxChain = rxChain.then(function () {
        return processIncoming(data);
      }).catch(function (error) {
        return failCurrent(error && error.message ? error.message : '接收数据失败');
      });
    }

    async function processIncoming(data) {
      if (typeof data === 'string') {
        let message = null;
        try {
          message = JSON.parse(data);
        } catch {
          return;
        }
        if (message) await handleControl(message);
        return;
      }
      const bytes = await toBytes(data);
      if (!bytes || !bytes.byteLength || !current) return;
      const target = current;
      if (!target.sink) return;
      if (target.received + bytes.byteLength > target.size) {
        throw new Error('接收字节数超过文件声明大小');
      }
      await target.sink.write(bytes);
      /* write 期间可能已断线取消 */
      if (current !== target || target.finished) return;
      target.received += bytes.byteLength;
      emit('recv-progress', { id: target.id, received: target.received, size: target.size });
    }

    async function handleControl(message) {
      if (!message || !message.t) return;

      if (message.t === 'hello') {
        peerInfo = {
          name: String(message.name || '对方设备').slice(0, 80),
          platform: String(message.platform || 'web').slice(0, 20),
          ack: message.ack === true,
          confirm: message.confirm === true
        };
        peerAckSupported = peerInfo.ack;
        peerConfirmSupported = peerInfo.confirm;
        emit('peer-info', peerInfo);
        return;
      }

      if (message.t === 'batch') {
        const bid = String(message.bid || '');
        const list = Array.isArray(message.files) ? message.files : [];
        if (!bid || !list.length) return;
        if ((getConfig() || {}).autoAccept === true) {
          sendControl({ t: 'batch-res', bid: bid, accept: true });
          return;
        }
        if (incomingBatch) {
          if (incomingBatch.bid !== bid) sendControl({ t: 'batch-res', bid: bid, accept: false, reason: 'busy' });
          return;
        }
        const files = list.slice(0, 2000).map(function (f, idx) {
          const size = Number(f && f.size);
          return {
            id: String((f && f.id) || ('f' + idx)),
            name: String((f && f.name) || 'file').slice(0, 255),
            size: Number.isFinite(size) && size >= 0 ? Math.floor(size) : 0,
            rel: String((f && f.rel) || '').slice(0, 500)
          };
        });
        const total = files.reduce(function (sum, f) { return sum + f.size; }, 0);
        const fromName = peerInfo && peerInfo.name ? peerInfo.name : String(message.from || '对方设备').slice(0, 80);
        incomingBatch = {
          bid: bid,
          timer: setTimeout(function () {
            if (incomingBatch && incomingBatch.bid === bid) {
              clearIncomingPrompt(false, 'timeout');
              sendControl({ t: 'batch-res', bid: bid, accept: false, reason: 'timeout' });
              notice('warn', '接收确认超时，已自动拒绝');
            }
          }, CONFIRM_TIMEOUT)
        };
        emit('recv-confirm', { bid: bid, files: files, count: files.length, total: total, from: fromName });
        return;
      }

      if (message.t === 'batch-res') {
        const w = confirmWaiter;
        if (!w || w.bid !== String(message.bid || '')) return;
        confirmWaiter = null;
        clearTimeout(w.timer);
        if (message.accept === true) {
          w.resolve();
        } else {
          const reasonText = message.reason === 'busy' ? '对方正忙，暂时无法接收' : (message.reason === 'timeout' ? '对方确认超时，已拒绝' : '对方拒绝了接收');
          const err = new Error(reasonText);
          err.declined = true;
          w.reject(err);
        }
        return;
      }

      if (message.t === 'batch-close') {
        if (incomingBatch && (!message.bid || incomingBatch.bid === String(message.bid))) {
          clearIncomingPrompt(true, 'cancelled');
        }
        return;
      }

      if (message.t === 'ack' || message.t === 'nack') {
        const id = String(message.id || '');
        const waiter = ackWaiters.get(id);
        if (!waiter) return;
        ackWaiters.delete(id);
        if (message.t === 'ack') {
          waiter.resolve();
        } else {
          const errText = String(message.error || '对方保存文件失败');
          if (id === activeSendId) remoteSendError = errText;
          waiter.reject(new Error(errText));
        }
        return;
      }

      if (message.t === 'fs') {
        const id = String(message.id || '');
        const size = Number(message.size);
        if (!id || !Number.isFinite(size) || size < 0 || Math.floor(size) !== size) {
          if (id) sendControl({ t: 'nack', id: id, error: '文件参数无效' });
          notice('warn', '收到无效的文件描述，已拒绝');
          return;
        }
        if (current) abortCurrent(false);

        const meta = {
          id: id,
          name: String(message.name || 'file').slice(0, 255),
          size: size,
          mime: String(message.mime || '').slice(0, 120),
          rel: String(message.rel || '').slice(0, 500)
        };
        const target = { id: meta.id, name: meta.name, size: meta.size, received: 0, sink: null, started: false, finished: false };
        current = target;

        let sink;
        try {
          sink = await global.CDPlatform.createSink(meta);
        } catch (error) {
          if (current === target) current = null;
          target.finished = true;
          const errMsg = '无法创建接收文件：' + (error && error.message ? error.message : '未知错误');
          notice('error', errMsg);
          sendControl({ t: 'nack', id: target.id, error: errMsg });
          return;
        }

        if (current !== target || destroyed || target.finished) {
          try { await sink.abort(); } catch { /* 忽略 */ }
          return;
        }
        target.sink = sink;
        target.started = true;
        emit('recv-start', { id: meta.id, name: meta.name, size: meta.size });
        return;
      }

      if (message.t === 'fe') {
        const target = current;
        if (!target || target.id !== String(message.id || '')) return;
        current = null;
        if (target.received !== target.size) {
          const errMsg = '文件不完整：已收 ' + target.received + ' / 应为 ' + target.size;
          await finishFailedTarget(target, errMsg);
          return;
        }
        try {
          const result = await target.sink.close();
          if (result && result.error) throw new Error(result.error);
          target.finished = true;
          emit('recv-end', { id: target.id, name: target.name, size: target.size, path: (result && result.path) || '', ok: true });
          sendControl({ t: 'ack', id: target.id });
        } catch (error) {
          const errMsg = (error && error.message) || '保存文件失败';
          await finishFailedTarget(target, errMsg, true);
        }
        return;
      }

      if (message.t === 'cxl') {
        abortCurrent(false);
        notice('warn', '对方取消了发送');
        return;
      }

      if (message.t === 'done') {
        emit('recv-batch-end', {});
      }
    }

    async function finishFailedTarget(target, message, skipAbort) {
      current = null;
      target.finished = true;
      void skipAbort;
      if (target.sink) {
        try { await target.sink.abort(); } catch { /* 忽略 */ }
      }
      if (target.started) {
        emit('recv-end', { id: target.id, name: target.name, size: target.received, path: '', ok: false, error: message });
      }
      sendControl({ t: 'nack', id: target.id, error: message });
      notice('error', message);
    }

    async function failCurrent(message) {
      const target = current;
      current = null;
      if (!target || target.finished) return;
      await finishFailedTarget(target, message);
    }

    function abortCurrent(silent) {
      const target = current;
      current = null;
      if (!target) return;
      target.finished = true;
      if (target.sink) {
        Promise.resolve(target.sink.abort()).catch(function () {});
      }
      /* createSink 尚未返回时，fs 分支会在 await 后检测 current 变化并自行 abort */
      if (!silent && target.started) emit('recv-abort', { id: target.id, name: target.name });
    }

    function rejectAckWaiters(error) {
      const list = Array.from(ackWaiters.values());
      ackWaiters.clear();
      list.forEach(function (item) {
        try { item.reject(error); } catch { /* 忽略 */ }
      });
    }

    /* ------------------------------------------------------------ 发送 */

    function waitForBuffer(sourceConn) {
      const channel = sourceConn && sourceConn.dataChannel;
      if (!channel) return Promise.resolve();
      if (channel.bufferedAmount < HIGH_WATER) return Promise.resolve();

      try { channel.bufferedAmountLowThreshold = LOW_WATER; } catch { /* 部分实现只读 */ }

      return new Promise(function (resolve) {
        let done = false;
        const finish = function () {
          if (done) return;
          done = true;
          try { channel.removeEventListener('bufferedamountlow', finish); } catch { /* 忽略 */ }
          clearInterval(poll);
          clearTimeout(timer);
          resolve();
        };
        const poll = setInterval(function () {
          if (cancelRequested || !sourceConn.open || conn !== sourceConn || channel.bufferedAmount <= LOW_WATER) finish();
        }, 50);
        const timer = setTimeout(finish, 15000);
        try { channel.addEventListener('bufferedamountlow', finish); } catch { /* 忽略 */ }
      });
    }

    function waitForAck(id) {
      return new Promise(function (resolve, reject) {
        const timer = setTimeout(function () {
          ackWaiters.delete(id);
          reject(new Error('等待对方保存确认超时'));
        }, ACK_TIMEOUT);
        ackWaiters.set(id, {
          resolve: function () { clearTimeout(timer); resolve(); },
          reject: function (err) { clearTimeout(timer); reject(err); }
        });
      });
    }

    async function sendFiles(items) {
      if (!conn || !conn.open) {
        notice('warn', '还没连上对方，先输入对方连接码');
        return false;
      }
      if (sending) {
        notice('warn', '上一批还在发送中');
        return false;
      }

      activeBatch = (items || []).filter(function (item) { return item && item.file; });
      if (!activeBatch.length) return false;

      const sourceConn = conn;
      sending = true;
      cancelRequested = false;
      remoteSendError = '';
      queueCursor = 0;
      emit('send-batch-start', {
        total: activeBatch.reduce(function (sum, item) { return sum + (item.file.size || 0); }, 0),
        count: activeBatch.length
      });

      let waitingConfirmBid = '';
      try {
        /* 对方支持确认协议时：先发送批次清单，等对方点「接收」后再传数据（旧版对端直接传） */
        if (peerConfirmSupported) {
          const bid = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
          waitingConfirmBid = bid;
          const totalSize = activeBatch.reduce(function (sum, item) { return sum + (Number(item.file.size) || 0); }, 0);
          sendControl({
            t: 'batch',
            bid: bid,
            from: selfName(),
            count: activeBatch.length,
            size: totalSize,
            files: activeBatch.map(function (item) {
              return { id: item.id, name: item.name, size: Number(item.file.size) || 0, rel: item.rel || '' };
            })
          });
          emit('send-confirm-wait', { bid: bid });
          await waitForBatchDecision(bid);
          waitingConfirmBid = '';
        }

        for (queueCursor = 0; queueCursor < activeBatch.length; queueCursor += 1) {
          if (cancelRequested) throw new Error('已取消');
          if (remoteSendError) throw new Error(remoteSendError);
          if (conn !== sourceConn || !sourceConn.open) throw new Error('连接已断开');

          const item = activeBatch[queueCursor];
          const file = item.file;
          const size = Number(file.size) || 0;
          activeSendId = item.id;
          emit('send-start', { id: item.id, name: item.name, size: size });

          sourceConn.send(JSON.stringify({
            t: 'fs',
            id: item.id,
            name: item.name,
            size: size,
            mime: file.type || '',
            rel: item.rel || ''
          }));

          let sent = 0;
          while (sent < size) {
            if (cancelRequested) throw new Error('已取消');
            if (remoteSendError) throw new Error(remoteSendError);
            await waitForBuffer(sourceConn);
            if (cancelRequested) throw new Error('已取消');
            if (conn !== sourceConn || !sourceConn.open) throw new Error('连接已断开');

            const end = Math.min(sent + CHUNK_SIZE, size);
            const buffer = await file.slice(sent, end).arrayBuffer();
            if (cancelRequested) throw new Error('已取消');
            if (conn !== sourceConn || !sourceConn.open) throw new Error('连接已断开');
            sourceConn.send(buffer);
            sent += buffer.byteLength;
            emit('send-progress', { id: item.id, sent: sent, size: size });
          }

          sourceConn.send(JSON.stringify({ t: 'fe', id: item.id }));
          /* 新版对端确认落盘后再标记成功；旧版未声明 ACK 能力时兼容直发 */
          if (peerAckSupported) await waitForAck(item.id);
          if (remoteSendError) throw new Error(remoteSendError);

          emit('send-end', { id: item.id, ok: true });
          activeSendId = null;
        }

        if (conn === sourceConn && sourceConn.open) sourceConn.send(JSON.stringify({ t: 'done' }));
        emit('send-batch-end', { ok: true });
        return true;
      } catch (error) {
        const declined = !!(error && error.declined);
        const cancelled = !declined && (cancelRequested || (error && error.message === '已取消'));
        const message = cancelled ? '已取消' : (error && error.message ? error.message : '发送失败');
        if (activeSendId) {
          emit('send-end', { id: activeSendId, ok: false, cancelled: cancelled, declined: declined, error: message });
        }
        if (conn === sourceConn && sourceConn.open) {
          if (waitingConfirmBid && !declined) {
            try { sourceConn.send(JSON.stringify({ t: 'batch-close', bid: waitingConfirmBid })); } catch { /* 忽略 */ }
          }
          if (!declined) {
            try { sourceConn.send(JSON.stringify({ t: 'cxl' })); } catch { /* 忽略 */ }
          }
        }
        emit('send-batch-end', { ok: false, cancelled: cancelled, declined: declined, error: cancelled ? '' : message });
        return false;
      } finally {
        if (confirmWaiter) rejectConfirmWaiter(new Error('发送已结束'));
        sending = false;
        activeSendId = null;
        cancelRequested = false;
      }
    }

    function cancelSend() {
      if (!sending) return false;
      cancelRequested = true;
      if (confirmWaiter) {
        sendControl({ t: 'batch-close', bid: confirmWaiter.bid });
        rejectConfirmWaiter(new Error('已取消'));
      }
      rejectAckWaiters(new Error('已取消'));
      return true;
    }

    function disconnect() {
      if (destroyed) return;
      cancelOutgoingPlan();
      rejectAckWaiters(new Error('连接已断开'));
      rejectConfirmWaiter(new Error('连接已断开'));
      clearIncomingPrompt(true, 'disconnected');

      const active = conn;
      conn = null;
      if (active) {
        try { active.close(); } catch { /* 忽略 */ }
      }
      /* guest 关闭残留套接字；host 只关当前会话，保持 relayHost 在线可继续接客 */
      guestLinks.forEach(function (link) {
        try { link.close(); } catch { /* 忽略 */ }
      });

      peerInfo = null;
      peerAckSupported = false;
      peerConfirmSupported = false;
      abortCurrent(false);
      status((peer && peer.open) || relayHost ? 'ready' : 'boot', '已断开');
      emitDisconnected();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      cancelOutgoingPlan();
      closeRelayHost();
      rejectAckWaiters(new Error('已关闭'));
      rejectConfirmWaiter(new Error('已关闭'));
      clearIncomingPrompt(false, 'disconnected');
      abortCurrent(true);

      const active = conn;
      conn = null;
      if (active) {
        try { active.close(); } catch { /* 忽略 */ }
      }
      guestLinks.forEach(function (link) {
        try { link.close(); } catch { /* 忽略 */ }
      });
      guestLinks.clear();

      try {
        if (peer) {
          peer.removeAllListeners();
          peer.destroy();
        }
      } catch {
        /* 忽略 */
      }
      peer = null;
    }

    function resume() {
      if (destroyed) return;
      if (conn && conn.open) return;
      if (peer) {
        if (peer.disconnected) {
          status('boot', '正在恢复信令连接…');
          try { peer.reconnect(); } catch { rebuildPeer(); }
        } else if (!peer.open && !starting) {
          scheduleRebuild();
        }
      }
    }

    return {
      start: start,
      resume: resume,
      connect: connectTo,
      sendFiles: sendFiles,
      cancelSend: cancelSend,
      disconnect: disconnect,
      respondBatch: respondBatch,
      destroy: destroy,
      getCode: function () { return code; },
      isConnected: function () { return !!(conn && conn.open); },
      isSending: function () { return sending; },
      hasPendingConfirm: function () { return !!incomingBatch; },
      peerInfo: function () { return peerInfo; }
    };
  }

  global.CDTransfer = {
    create: create,
    displayCode: displayCode,
    normalizeCode: normalizeCode,
    isValidCode: isValidCode
  };
})(window);
