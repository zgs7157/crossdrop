/* 自建服务的连接端点：持久 WebSocket 上拆分独立会话，避免多会话复用时监听器叠加 */

(function (global) {
  'use strict';

  function buildUrl(base, params) {
    let raw = String(base || '').trim();
    if (!raw) return '';
    if (!/^(wss?|https?):\/\//i.test(raw)) raw = 'ws://' + raw;

    const url = new URL(raw);
    if (url.protocol === 'https:') url.protocol = 'wss:';
    if (url.protocol === 'http:') url.protocol = 'ws:';
    if (!url.pathname || url.pathname === '/') url.pathname = '/ws';

    Object.keys(params || {}).forEach(function (key) {
      const value = params[key];
      if (value === undefined || value === null || value === '') return;
      url.searchParams.set(key, String(value));
    });
    return url.toString();
  }

  function makeEmitter() {
    const handlers = {};
    return {
      on: function (type, fn) {
        if (!handlers[type]) handlers[type] = [];
        handlers[type].push(fn);
      },
      off: function (type, fn) {
        const list = handlers[type];
        if (!list) return;
        if (!fn) {
          handlers[type] = [];
          return;
        }
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      fire: function (type, payload) {
        const list = (handlers[type] || []).slice();
        for (let i = 0; i < list.length; i += 1) {
          try {
            list[i](payload);
          } catch {
            /* 单个回调异常不影响其它监听 */
          }
        }
      }
    };
  }

  function create(options) {
    const opts = options || {};
    const isHost = opts.role === 'host';
    const bus = makeEmitter();
    const controller = {
      kind: 'relay-controller',
      on: bus.on,
      off: bus.off,
      get open() {
        return !closedByUs && !!socket && socket.readyState === 1;
      },
      close: closeController,
      destroy: closeController
    };

    let socket = null;
    let closedByUs = false;
    let closeFired = false;
    let lastErrorReason = '';
    let lastSessionReason = '';
    let current = null;
    let msgChain = Promise.resolve();

    function makeSession() {
      const sBus = makeEmitter();
      let sessionOpen = false;
      let sessionClosed = false;

      const dataChannelShim = {
        bufferedAmountLowThreshold: 0,
        get bufferedAmount() {
          if (!sessionOpen || sessionClosed || !socket) return 0;
          return Number(socket.bufferedAmount) || 0;
        },
        addEventListener: function () {},
        removeEventListener: function () {}
      };

      const session = {
        kind: 'relay',
        get open() {
          return sessionOpen && !sessionClosed && !!socket && socket.readyState === 1;
        },
        dataChannel: dataChannelShim,
        send: function (data) {
          if (!session.open) throw new Error('中继连接已断开');
          socket.send(data);
        },
        close: function (force) {
          if (force) {
            closeController();
            return;
          }
          endSession('local', true);
        },
        on: sBus.on,
        off: sBus.off
      };

      function endSession(reason, notifyPeer) {
        if (sessionClosed) return;
        sessionClosed = true;
        sessionOpen = false;
        lastSessionReason = reason || 'closed';
        if (current && current.session === session) current = null;
        if (notifyPeer && socket && socket.readyState === 1) {
          try {
            socket.send(JSON.stringify({ t: '__relay_close' }));
          } catch {
            /* 套接字已断开 */
          }
        }
        sBus.fire('close', { reason: lastSessionReason, session: true });
        /* guest 端一条 WebSocket 只服务一段会话，会话结束后关闭套接字释放资源 */
        if (!isHost) closeSocketOnly();
      }

      return {
        session: session,
        openNow: function () {
          if (sessionClosed) return;
          sessionOpen = true;
          sBus.fire('open', {});
        },
        end: endSession,
        deliver: function (payload) {
          if (!sessionClosed) sBus.fire('data', payload);
        },
        deliverError: function (err) {
          if (!sessionClosed) sBus.fire('error', err);
        }
      };
    }

    function closeSocketOnly() {
      if (!socket) return;
      try {
        socket.close();
      } catch {
        /* 已关闭 */
      }
    }

    function closeController() {
      if (closedByUs) return;
      closedByUs = true;
      if (current) current.end('local', true);
      closeSocketOnly();
    }

    function fireControllerClose(reason, code) {
      if (closeFired) return;
      closeFired = true;
      bus.fire('close', {
        reason: reason || lastErrorReason || lastSessionReason || (closedByUs ? 'local' : 'socket'),
        code: code || 0
      });
    }

    const url = buildUrl(opts.url, {
      role: opts.role === 'guest' ? 'guest' : 'host',
      code: opts.code,
      target: opts.target,
      token: opts.token
    });

    if (!url) {
      setTimeout(function () {
        lastErrorReason = 'no-url';
        bus.fire('error', { reason: 'no-url' });
        fireControllerClose('no-url');
      }, 0);
      return controller;
    }

    try {
      socket = new global.WebSocket(url);
    } catch (error) {
      setTimeout(function () {
        lastErrorReason = 'socket';
        bus.fire('error', { reason: 'socket', message: String(error) });
        fireControllerClose('socket');
      }, 0);
      return controller;
    }

    socket.binaryType = 'arraybuffer';

    socket.onopen = function () {
      /* 等对端配对：服务端返回 registered / ready 后才算可用 */
      if (closedByUs) closeSocketOnly();
    };

    socket.onmessage = function (event) {
      /* 串行处理，保证控制消息、ready 与二进制帧的先后顺序 */
      msgChain = msgChain.then(function () {
        return handleMessage(event.data);
      }).catch(function () {});
    };

    async function handleMessage(data) {
      if (closedByUs) return;

      if (typeof data === 'string') {
        let message = null;
        try {
          message = JSON.parse(data);
        } catch {
          if (current) current.deliver(data);
          return;
        }
        if (!message || typeof message !== 'object') return;

        if (message.t === 'registered') {
          bus.fire('registered', message);
          return;
        }
        if (message.t === 'ready') {
          if (current) current.end('replaced', false);
          const holder = makeSession();
          current = holder;
          bus.fire('connection', holder.session);
          holder.openNow();
          return;
        }
        if (message.t === 'peer-close') {
          const reason = message.reason || 'peer';
          if (current) current.end(reason, false);
          if (!isHost) closeSocketOnly();
          return;
        }
        if (message.t === 'error') {
          lastErrorReason = message.reason || 'error';
          bus.fire('error', { reason: lastErrorReason, message: message.message || '' });
          return;
        }
        if (message.t === '__relay_close') return;
        if (current) current.deliver(data);
        return;
      }

      let buffer = data;
      if (data instanceof ArrayBuffer || Object.prototype.toString.call(data) === '[object ArrayBuffer]') {
        buffer = data;
      } else if (data && typeof data.arrayBuffer === 'function') {
        buffer = await data.arrayBuffer();
      } else if (ArrayBuffer.isView(data)) {
        buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      }
      if (current) current.deliver(buffer);
    }

    socket.onclose = function (event) {
      const reason = lastErrorReason || (closedByUs ? 'local' : lastSessionReason || 'socket');
      if (current) current.end(reason, false);
      fireControllerClose(reason, event && event.code);
    };

    socket.onerror = function (error) {
      if (closedByUs) return;
      /* token/no-host/busy 等服务端明确错误已通过 JSON 上报，onclose 会汇总 */
      if (!lastErrorReason) {
        bus.fire('error', { reason: 'socket', message: (error && error.message) || '连接失败' });
      }
    };

    return controller;
  }

  global.CDRelay = { create: create, buildUrl: buildUrl };
})(window);
