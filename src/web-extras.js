/* 网页版专用扩展：桌面端（Electron 预加载桥）直接跳过，不加载第三方脚本也不上报启动信息 */
(function () {
  'use strict';
  if (window.crossdrop && window.crossdrop.isDesktop) return;
  if (window.__CROSSDROP_NATIVE__ || window.CDNativeAndroid || window.__CROSSDROP_IOS_NATIVE__) return;
  if (window.__crossdropWebExtrasLoaded) return;
  window.__crossdropWebExtrasLoaded = true;

  /* Cloudflare Web Analytics */
  (function () {
    var CF_TOKEN = '9b53cad0095b46e289840c5963dbe399';
    if (!CF_TOKEN) return;
    var s = document.createElement('script');
    s.defer = true;
    s.src = 'https://static.cloudflareinsights.com/beacon.min.js';
    s.setAttribute('data-cf-beacon', '{"token":"' + CF_TOKEN + '"}');
    document.head.appendChild(s);
  })();

  /* 自建访问统计收集端（仅网页来源，服务端已配置允许本站 Origin） */
  (function () {
    var ENDPOINT = 'https://traffic-stats-5dv.pages.dev/collect';
    function sid() {
      try {
        var id = localStorage.getItem('ts-vid');
        if (!id) {
          id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
          localStorage.setItem('ts-vid', id);
        }
        return id;
      } catch (e) {
        return 'anon';
      }
    }
    function send() {
      try {
        var data = {
          site: location.hostname,
          path: location.pathname,
          referrer: document.referrer || '',
          visitor_id: sid()
        };
        if (navigator.sendBeacon) {
          navigator.sendBeacon(ENDPOINT, new Blob([JSON.stringify(data)], { type: 'application/json' }));
        } else {
          fetch(ENDPOINT, { method: 'POST', body: JSON.stringify(data), keepalive: true });
        }
      } catch (e) {
        /* 统计失败不影响工具 */
      }
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', send);
    } else {
      send();
    }
  })();
})();
