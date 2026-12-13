(() => {
  'use strict';
  if (typeof window === 'undefined') return;
  const readyTarget = Symbol.for('mtg-viewer:ready-target');
  const paths = { card: '/', decks: '/decks', binders: '/binders' };
  const validKind = kind => typeof kind === 'string' && Object.hasOwn(paths, kind);
  const validDeck = id => typeof id === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(id);
  const validBinder = id => ['pool', 'decks', 'all'].includes(id) || (typeof id === 'string' && /^bd_[0-9a-f]{2,29}$/.test(id));
  function cardName(raw) {
    if (typeof raw !== 'string' || /[\r\n\t\0]/.test(raw)) return '';
    const name = raw.trim();
    return name.length <= 200 ? name : '';
  }
  function windowTarget(kind, scope) {
    if (!validKind(kind)) return '';
    return 'mtg-viewer:' + kind + ':' + encodeURIComponent(String(scope || 'default')).replace(/[^A-Za-z0-9_:-]/g, '_');
  }
  function parseLoopbackBrowserUrls(rawUrl) {
    try {
      const port = typeof rawUrl === 'string' && /^http:\/\/127\.0\.0\.1:(\d+)(?:[/?#]|$)/.exec(rawUrl)?.[1];
      if (!port || Number(port) < 1 || Number(port) > 65535) return null;
      const url = new URL(rawUrl);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !Object.values(paths).includes(url.pathname) ||
          url.username || url.password) return null;
      const base = new URL('/', url);
      if (url.searchParams.has('project')) base.searchParams.set('project', url.searchParams.get('project'));
      const target = (kind, key, value) => {
        const page = new URL(base);
        page.pathname = paths[kind];
        if (value) page.searchParams.set(key, value);
        return page.href;
      };
      return { baseUrl: base.href, bindersUrl: id => target('binders', 'binder', validBinder(id) && id),
        decksUrl: id => target('decks', 'deck', validDeck(id) && id), cardUrl: raw => target('card', 'card', cardName(raw)) };
    } catch { return null; }
  }
  function attempt(fn) {
    try { return fn(); } catch { return undefined; }
  }
  function normalizedCommand(cmd) {
    if (cmd?.action === 'focus_binder' && validBinder(cmd.binderId)) return { action: cmd.action, binderId: cmd.binderId };
    if (cmd?.action === 'focus_deck' && validDeck(cmd.deckId)) return { action: cmd.action, deckId: cmd.deckId };
    const card = cmd?.action === 'focus_card' && cardName(cmd.card);
    return card ? { action: cmd.action, card } : null;
  }
  function createController({ kind, scope = 'default', onSuspend, onResume, onCommand, onDormantChange,
    canYield = () => true, initialCommand = null, reportPageState }) {
    if (!validKind(kind)) throw new TypeError('Invalid viewer kind');
    const targetFor = k => windowTarget(k, scope);
    const pageId = attempt(() => window.crypto?.randomUUID()) || Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    const topLevel = attempt(() => window.top === window) === true;
    const name = targetFor(kind);
    let dormant = false, hidden = false, destroyed = false, reclaimPending = false;
    function markReady(ready) {
      if (!topLevel) return;
      attempt(() => { window.name = ready ? name : ''; });
      attempt(() => { window.document[readyTarget] = ready ? name : null; });
    }
    function focus(command) {
      const cmd = normalizedCommand(command);
      if (!cmd || dormant || hidden || destroyed) return false;
      onCommand?.(cmd);
      return true;
    }
    function eventQuery({ initial }) {
      if (!topLevel) return { embedded: '1' };
      const binder = initial && initialCommand?.binderId;
      const claim = initial || reclaimPending ? '1' : '0';
      reclaimPending = false;
      return { kind, pageId, busy: canYield() ? '0' : '1', claim, ...(validBinder(binder) && { binder }) };
    }
    function receive(event, data) {
      if (event === 'command') { focus(data); return true; }
      if (event !== 'superseded') return false;
      const clean = canYield();
      let reason = data.reason;
      if (!clean && reason === 'replaced') reason = 'superseded_dirty';
      if (!clean && reason === 'peer_dirty') reason = 'peer_dirty_self_dirty';
      dormant = true;
      markReady(false);
      onSuspend?.();
      onDormantChange?.(true, { reason });
      if (clean) attempt(() => window.close());
      return true;
    }
    function sendState(state, options) {
      if (topLevel && !dormant && !hidden) void reportPageState?.({ pageId, kind, ...state }, options);
    }
    function pagehide() {
      if (hidden) return;
      sendState({ release: true }, { keepalive: true });
      hidden = true;
      markReady(false);
      onSuspend?.();
    }
    function pageshow(event) {
      if (topLevel && event?.persisted === true) {
        dormant = true;
        markReady(false);
        onDormantChange?.(true);
      } else if (!topLevel && hidden) onResume?.();
      hidden = false;
    }
    function reclaim() {
      if (!topLevel || destroyed) return;
      reclaimPending = true;
      hidden = dormant = false;
      markReady(true);
      onDormantChange?.(false);
      onResume?.();
    }
    function openPeer(targetKind, url, command) {
      if (!topLevel || destroyed || !validKind(targetKind)) return false;
      const targetName = targetFor(targetKind);
      return attempt(() => {
        const win = window.open('', targetName);
        if (!win || win.closed) return false;
        const { origin, pathname, href } = win.location;
        if (origin === 'null' ? pathname !== 'blank' && href !== 'about:blank' : origin && origin !== location.origin) return false;
        const ready = origin === location.origin && pathname === paths[targetKind] &&
          win.name === targetName && win.document?.[readyTarget] === targetName;
        if (!ready || (command != null && attempt(() => win.__mtgViewerFocus(command)) !== true)) win.location.replace(url);
        attempt(() => win.focus());
        return true;
      }) === true;
    }
    const lifecycle = Object.entries({ pagehide, pageshow });
    function destroy() {
      if (destroyed) return;
      pagehide();
      destroyed = true;
      for (const [type, handler] of lifecycle) attempt(() => window.removeEventListener(type, handler));
    }
    for (const [type, handler] of lifecycle) attempt(() => window.addEventListener(type, handler));
    if (topLevel) {
      markReady(true);
      attempt(() => { window.__mtgViewerFocus = focus; });
    }
    return { id: pageId, pageId, isDormant: () => dormant, isTopLevel: () => topLevel, windowTarget: targetFor,
      openPeer, reclaim, destroy, eventQuery, receive, busyChanged: () => sendState({ busy: !canYield() }) };
  }
  function wirePeerLink(link, kind, { project, browserUrl, controller, binderId, inPlace = false }) {
    if (!link || !validKind(kind)) return;
    const loopback = inPlace ? null : parseLoopbackBrowserUrls(browserUrl);
    const params = new URLSearchParams();
    if (project) params.set('project', project);
    if (validBinder(binderId)) params.set('binder', binderId);
    link.href = loopback ? loopback[kind + 'Url'](binderId) : paths[kind] + (params.size ? '?' + params : '');
    if (inPlace || (!loopback && controller && !controller.isTopLevel())) {
      link.target = '_self';
      link.removeAttribute('rel');
      link.onclick = null;
      return;
    }
    if (loopback || !controller) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      return;
    }
    link.target = controller.windowTarget(kind);
    link.onclick = e => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      const command = validBinder(binderId) ? { action: 'focus_binder', binderId } : null;
      if (controller.openPeer(kind, link.href, command)) e.preventDefault();
    };
  }
  window.MTGViewerSingleton = { wirePeerLink, windowTarget, parseLoopbackBrowserUrls, createController };
})();
