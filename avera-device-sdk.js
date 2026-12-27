/* Avera Restaurant Device SDK
 * Small browser SDK for the installable Avera server-selection kiosk.
 * Usage: const device = AveraDeviceSDK.create({ apiBase: 'https://.../api' });
 */
(function (root) {
  'use strict';
  function create(options) {
    options = options || {};
    var apiBase = String(options.apiBase || '/api').replace(/\/$/, '');
    var installPrompt = null;
    var installListeners = [];
    if (typeof window !== 'undefined') {
      window.addEventListener('beforeinstallprompt', function (event) {
        event.preventDefault();
        installPrompt = event;
        installListeners.forEach(function (fn) { try { fn(); } catch (_) {} });
      });
    }
    async function request(path, init) {
      var controller = new AbortController();
      var timeout = setTimeout(function () { controller.abort(); }, 12000);
      try {
        var response = await fetch(apiBase + path, Object.assign({
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          signal: controller.signal
        }, init || {}));
        var data = await response.json().catch(function () { return {}; });
        if (!response.ok) throw new Error(data.error || data.message || ('Request failed (' + response.status + ')'));
        return data;
      } catch (error) {
        if (error.name === 'AbortError') throw new Error('Avera server timed out. Please try again.');
        throw error;
      } finally { clearTimeout(timeout); }
    }
    return {
      getActiveServers: function () {
        return request('/servers/active').then(function (rows) {
          return Array.isArray(rows) ? rows.filter(function (row) { return row && row.status === 'active' && row.id; }) : [];
        });
      },
      prepareCustomerSession: function (session) {
        session = session || {};
        if (!session.serverId) throw new Error('A server must be selected before starting feedback.');
        var url = new URL('/', window.location.origin);
        url.searchParams.set('device', 'restaurant');
        url.searchParams.set('serverId', String(session.serverId));
        if (session.tableNumber) url.searchParams.set('table', String(session.tableNumber));
        window.location.assign(url.toString());
      },
      registerServiceWorker: function () {
        if (!('serviceWorker' in navigator)) return Promise.resolve(null);
        return navigator.serviceWorker.register('/service-worker.js', { updateViaCache: 'none' })
          .catch(function (error) { console.warn('Avera offline shell registration failed:', error); return null; });
      },
      isInstalled: function () {
        return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
          (typeof navigator !== 'undefined' && navigator.standalone === true);
      },
      onInstallAvailable: function (callback) {
        if (typeof callback === 'function') {
          installListeners.push(callback);
          if (installPrompt) callback();
        }
      },
      install: async function () {
        if (installPrompt) {
          var prompt = installPrompt;
          installPrompt = null;
          await prompt.prompt();
          var choice = await prompt.userChoice;
          return choice && choice.outcome === 'accepted' ? 'installed' : 'dismissed';
        }
        var ua = navigator.userAgent || '';
        if (/iPad|iPhone|iPod/.test(ua) && !window.MSStream) return 'ios-help';
        return 'unavailable';
      }
    };
  }
  root.AveraDeviceSDK = { version: '1.0.0', create: create };
})(window);
