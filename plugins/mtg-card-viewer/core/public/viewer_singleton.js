(() => {
  'use strict';
  if (typeof window === 'undefined') return;
  const readyTarget = Symbol.for('mtg-viewer:ready-target');
  // Keep the public three-argument boolean API even when a host wraps openPeer.
  const openFailures = new WeakMap();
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
    function failOpen(reason) {
      openFailures.set(controller, reason);
      return false;
    }
    function openPeer(targetKind, url, command) {
      openFailures.delete(controller);
      if (!topLevel || destroyed || !validKind(targetKind) || typeof url !== 'string' || !url.trim()) {
        return failOpen('ignored');
      }
      const targetName = targetFor(targetKind);
      let win, winLoc, origin, pathname, href;
      try {
        win = window.open('', targetName);
        if (!win || win.closed) return failOpen('blocked');
      } catch { return failOpen('blocked'); }
      try {
        winLoc = win.location;
        ({ origin, pathname, href } = winLoc);
        if (typeof origin !== 'string') return failOpen('blocked');
        if (origin === 'null') {
          if (pathname !== 'blank' && href !== 'about:blank') return failOpen('cross_origin');
        } else if (origin === '') {
          if (href !== 'about:blank') return failOpen('cross_origin');
        } else if (origin !== location.origin) {
          return failOpen('cross_origin');
        }
      } catch (err) {
        return failOpen(err?.name === 'SecurityError' ? 'cross_origin' : 'blocked');
      }
      try {
        if (typeof winLoc.replace !== 'function') return failOpen('blocked');
        const ready = origin === location.origin && pathname === paths[targetKind] &&
          win.name === targetName && win.document?.[readyTarget] === targetName;
        if (!ready || (command != null && attempt(() => win.__mtgViewerFocus(command)) !== true)) winLoc.replace(url);
        if (win.closed) return failOpen('blocked');
        attempt(() => win.focus());
        return true;
      } catch { return failOpen('blocked'); }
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
    const controller = { id: pageId, pageId, isDormant: () => dormant, isTopLevel: () => topLevel, windowTarget: targetFor,
      openPeer, reclaim, destroy, eventQuery, receive, busyChanged: () => sendState({ busy: !canYield() }) };
    return controller;
  }
  function resolveSameOriginUrl(url) {
    const resolved = attempt(() => new URL(url, location.href));
    return resolved && (resolved.protocol === 'http:' || resolved.protocol === 'https:') &&
      resolved.origin !== 'null' && resolved.origin === location.origin ? resolved : null;
  }
  function navigateSameWindow(href) {
    const resolved = resolveSameOriginUrl(href);
    if (!resolved) return;
    if (typeof location.assign === 'function') location.assign(resolved.href);
    else location.href = resolved.href;
  }
  function navigatePeer(e, kind, { controller, href, command = null, onOpened, canNavigateSameWindow, onSameWindowBlocked }) {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    openFailures.delete(controller);
    const opened = typeof controller.openPeer === 'function' && controller.openPeer(kind, href, command);
    // Never let the browser navigate a named window that we could not verify.
    e.preventDefault();
    if (opened) {
      onOpened?.();
      return;
    }
    const reason = openFailures.get(controller) || 'blocked';
    openFailures.delete(controller);
    if (reason === 'ignored') return;
    if (reason === 'cross_origin') {
      const resolved = resolveSameOriginUrl(href);
      if (!resolved) return;
      // The noopener feature would return null even when the new window opened.
      const alt = attempt(() => window.open(resolved.href, '_blank'));
      const altReady = alt && typeof alt === 'object' &&
        attempt(() => alt.closed === false && typeof alt.focus === 'function' &&
          typeof alt.location === 'object' && alt.location !== null) === true;
      if (altReady) {
        attempt(() => { alt.opener = null; });
        attempt(() => alt.focus());
        onOpened?.();
        return;
      }
    }
    if (canNavigateSameWindow?.() === false) {
      onSameWindowBlocked?.();
      return;
    }
    navigateSameWindow(href);
  }
  function wirePeerTarget(link, kind, options) {
    if (!link || !validKind(kind)) return;
    const { href, external = false, controller, inPlace = false, title, externalTitle } = options;
    link.href = href;
    const label = external ? externalTitle ?? title : title;
    if (label != null) link.title = label;
    if (inPlace || (!external && controller && !controller.isTopLevel())) {
      link.target = '_self';
      link.removeAttribute('rel');
      link.onclick = null;
      return;
    }
    if (external || !controller) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      if (typeof link.onclick === 'function') link.onclick = null;
      return;
    }
    link.target = controller.windowTarget(kind);
    link.removeAttribute('rel');
    link.onclick = e => navigatePeer(e, kind, options);
  }
  function wirePeerLink(link, kind, { project, browserUrl, binderId, inPlace = false, ...options }) {
    if (!link || !validKind(kind)) return;
    const loopback = inPlace ? null : parseLoopbackBrowserUrls(browserUrl);
    const params = new URLSearchParams();
    if (project) params.set('project', project);
    if (validBinder(binderId)) params.set('binder', binderId);
    const href = loopback ? loopback[kind + 'Url'](binderId) : paths[kind] + (params.size ? '?' + params : '');
    const command = validBinder(binderId) ? { action: 'focus_binder', binderId } : null;
    wirePeerTarget(link, kind, { ...options, href, external: Boolean(loopback), inPlace, command });
  }
  function wireCardLink(link, raw, { project, browserUrl, inPlace = false, ...options }) {
    if (!link) return;
    const name = cardName(raw);
    link.onclick = null;
    link.hidden = !name;
    if (!name) { link.removeAttribute('href'); return; }
    const loopback = inPlace ? null : parseLoopbackBrowserUrls(browserUrl);
    const href = loopback ? loopback.cardUrl(name) : '/?' + new URLSearchParams({ card: name, ...(project && { project }) });
    wirePeerTarget(link, 'card', { ...options, href, external: Boolean(loopback), inPlace,
      command: { action: 'focus_card', card: name }, title: '在单卡页打开', externalTitle: '在浏览器单卡页打开' });
  }
  window.MTGViewerSingleton = { wirePeerTarget, wirePeerLink, wireCardLink, windowTarget, parseLoopbackBrowserUrls, createController };
})();
