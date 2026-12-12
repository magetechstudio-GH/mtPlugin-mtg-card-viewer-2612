(() => {
  'use strict';
  if (typeof window === 'undefined') return;

  // A window name survives navigation. Readiness belongs to the receiving document.
  const readyTarget = Symbol.for('mtg-viewer:ready-target');
  const validKind = kind => kind === 'card' || kind === 'decks' || kind === 'binders';
  const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 128;
  const validSeq = seq => Number.isInteger(seq) && seq >= 0;
  const validDeck = id => typeof id === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(id);
  const validBinder = id => id === 'pool' || id === 'decks' || id === 'all' || (typeof id === 'string' && /^bd_[0-9a-f]{2,29}$/.test(id));
  const paths = { card: '/', decks: '/decks', binders: '/binders' };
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
      return {
        baseUrl: base.href,
        bindersUrl(id) {
          const target = new URL(base);
          target.pathname = '/binders';
          if (validBinder(id)) target.searchParams.set('binder', id);
          return target.href;
        },
        decksUrl(id) {
          const target = new URL(base);
          target.pathname = '/decks';
          if (validDeck(id)) target.searchParams.set('deck', id);
          return target.href;
        },
        cardUrl(raw) {
          const target = new URL(base);
          target.pathname = '/';
          const name = cardName(raw);
          if (name) target.searchParams.set('card', name);
          return target.href;
        },
      };
    } catch { return null; }
  }

  // Browser capabilities may be missing, or their getters may deny access in a frame.
  function attempt(fn) {
    try { return fn(); } catch { return undefined; }
  }
  function randomId() {
    return attempt(() => typeof window.crypto?.randomUUID === 'function' && window.crypto.randomUUID()) ||
      Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }
  function normalizedCommand(cmd) {
    if (cmd?.action === 'focus_binder' && validBinder(cmd.binderId)) return { action: cmd.action, binderId: cmd.binderId };
    if (cmd?.action === 'focus_deck' && validDeck(cmd.deckId)) return { action: cmd.action, deckId: cmd.deckId };
    const card = cmd?.action === 'focus_card' && cardName(cmd.card);
    return card ? { action: cmd.action, card } : null;
  }
  function isNewer(a, b) {
    return a.seq > b.seq || (a.seq === b.seq && (a.ts > b.ts || (a.ts === b.ts && a.id > b.id)));
  }

  function createController({ kind, scope = 'default', probeTimeoutMs = 80, onSuspend, onResume, onCommand, onDormantChange, canYield = () => true, initialCommand = null }) {
    if (!validKind(kind)) throw new TypeError('Invalid viewer kind');
    scope = String(scope || 'default');
    const id = randomId();
    const topLevel = attempt(() => typeof window.top !== 'undefined' && window.top === window) === true;
    const storage = topLevel && attempt(() => window.localStorage);
    const messageKey = 'mtg-viewer-msg:' + scope;
    const ownerKey = k => 'mtg-viewer-owner:' + scope + ':' + k;
    const peerWindows = new Map(), nonces = new Set();
    let channel, storageListener = false, nonceSeq = 0;
    let dormant = false, suspendedByPagehide = false, destroyed = false;
    let myClaim, maxSeenSeq = 0, claimRetries = 0;
    let probing = false, probeTimer, probeOwner = null;

    function listen(method, type, handler) {
      return attempt(() => {
        if (typeof window[method] !== 'function') return false;
        window[method](type, handler);
        return true;
      });
    }
    function readOwner(k) {
      return attempt(() => {
        if (typeof storage?.getItem !== 'function') return;
        const owner = JSON.parse(storage.getItem(ownerKey(k)));
        if (owner && (owner.id === '' || validId(owner.id)) && validSeq(owner.seq) && Number.isFinite(owner.ts)) return owner;
      });
    }
    function write(key, value) {
      return attempt(() => {
        if (typeof storage?.setItem !== 'function') return false;
        storage.setItem(key, JSON.stringify(value));
        return true;
      });
    }
    function markDocument(value) {
      if (topLevel) attempt(() => {
        if (typeof window.document === 'object') window.document[readyTarget] = value ? { target: value, id } : null;
      });
    }
    function setName(value) {
      markDocument(value);
      if (topLevel) attempt(() => { window.name = value; });
    }
    function send(type, extra = {}) {
      const message = { type, scope, kind, ...myClaim, ...extra };
      if (channel) return attempt(() => { channel.postMessage(message); return true; });
      return storageListener && write(messageKey, { ...message, _nonce: id + ':' + ++nonceSeq });
    }
    function claim() {
      const seq = Math.max(readOwner(kind)?.seq || 0, maxSeenSeq) + 1;
      maxSeenSeq = seq;
      myClaim = { id, seq, ts: Date.now() };
      write(ownerKey(kind), myClaim);
      setName(windowTarget(kind, scope));
      send('claim');
    }
    function receive(msg) {
      if (destroyed || suspendedByPagehide || !msg || msg.scope !== scope || !validKind(msg.kind) ||
          !validId(msg.id) || msg.id === id || !validSeq(msg.seq) || !Number.isFinite(msg.ts) ||
          ('targetKind' in msg && !validKind(msg.targetKind)) || ('ownerId' in msg && !validId(msg.ownerId))) return;
      if (msg.type === 'command') {
        const cmd = normalizedCommand(msg.command);
        if (!dormant && !probing && cmd && msg.targetKind === kind && validId(msg.ownerId) && msg.ownerId === id) onCommand?.(cmd);
        return;
      }
      if (msg.type === 'probe') {
        if (msg.kind === kind && !dormant && !probing) send('owner');
        return;
      }
      if (msg.type === 'release') {
        if (probing && msg.kind === kind && probeOwner?.id === msg.id) probeOwner = null;
        return;
      }
      if (msg.type === 'busy') {
        if (dormant || probing || msg.kind !== kind || !myClaim || !isNewer(myClaim, msg) ||
            (msg.ownerId !== undefined && msg.ownerId !== id) || (msg.claimSeq !== undefined && msg.claimSeq !== myClaim.seq)) return;
        const command = normalizedCommand(initialCommand);
        if (command) send('command', { targetKind: kind, ownerId: msg.id, command });
        const owner = readOwner(kind);
        if (owner?.id === id) write(ownerKey(kind), { id: msg.id, seq: msg.seq, ts: msg.ts });
        yieldPage('peer_dirty');
        return;
      }
      if (msg.type !== 'claim' && msg.type !== 'owner') return;
      maxSeenSeq = Math.max(maxSeenSeq, msg.seq);
      if (msg.kind !== kind || dormant || !myClaim) return;
      if (probing) {
        if (!probeOwner || isNewer(msg, probeOwner)) probeOwner = { id: msg.id, seq: msg.seq, ts: msg.ts };
        return;
      }
      if (msg.type === 'claim') {
        if (!isNewer(msg, myClaim)) { send('owner'); return; }
        if (!canYield()) {
          send('busy', { ownerId: msg.id, claimSeq: msg.seq });
          return;
        }
        yieldPage();
      } else if (isNewer(msg, myClaim) && claimRetries < 3) {
        claimRetries++;
        claim();
      }
    }
    function onStorage(event) {
      if (event.key !== messageKey) return;
      const msg = attempt(() => JSON.parse(event.newValue));
      if (typeof msg?._nonce !== 'string' || !msg._nonce || nonces.has(msg._nonce)) return;
      nonces.add(msg._nonce);
      if (nonces.size > 64) nonces.delete(nonces.values().next().value);
      receive(msg);
    }
    function openChannel() {
      if (channel || storageListener) return;
      channel = attempt(() => {
        const Channel = window.BroadcastChannel ?? (typeof BroadcastChannel === 'function' && BroadcastChannel);
        if (typeof Channel !== 'function') return;
        const bc = new Channel('mtg-viewer:' + scope);
        bc.onmessage = e => receive(e.data);
        return bc;
      });
      if (!channel && storage) storageListener = listen('addEventListener', 'storage', onStorage);
    }
    function closeChannel() {
      attempt(() => channel?.close());
      channel = undefined;
      if (storageListener) listen('removeEventListener', 'storage', onStorage);
      storageListener = false;
    }
    function pagehide() {
      if (destroyed || suspendedByPagehide) return;
      suspendedByPagehide = true;
      if (topLevel) {
        cancelProbe();
        markDocument('');
        if (!dormant) {
          const owner = readOwner(kind);
          if (owner?.id === id) write(ownerKey(kind), { ...owner, id: '' });
          send('release');
        }
        closeChannel();
      }
      onSuspend?.();
    }
    function cancelProbe() {
      probing = false;
      probeOwner = null;
      if (probeTimer !== undefined) {
        attempt(() => typeof window.clearTimeout === 'function' ? window.clearTimeout(probeTimer) : clearTimeout(probeTimer));
        probeTimer = undefined;
      }
    }
    function yieldPage(reason) {
      const clean = canYield();
      dormant = true;
      setName('');
      onSuspend?.();
      const detail = clean ? reason : 'superseded_dirty';
      onDormantChange?.(true, detail ? { reason: detail } : undefined);
      if (clean) attempt(() => window.close());
    }
    function staySuspended() {
      dormant = true;
      setName('');
      onDormantChange?.(true, canYield() ? undefined : { reason: 'superseded_dirty' });
    }
    function resumeClaim() {
      claimRetries = 0;
      claim();
      onResume?.();
    }
    function pageshow() {
      if (destroyed || dormant || !suspendedByPagehide || probing) return;
      suspendedByPagehide = false;
      if (!topLevel) { onResume?.(); return; }
      openChannel();
      const owner = readOwner(kind);
      if (owner?.id && owner.id !== id && isNewer(owner, myClaim)) {
        staySuspended();
        return;
      }
      const confirmedRelease = owner?.id === '' && owner.seq === myClaim.seq && owner.ts === myClaim.ts;
      if (confirmedRelease || (!channel && !storageListener)) { resumeClaim(); return; }
      probeOwner = null;
      const onTimeout = () => {
        if (!probing) return;
        probing = false;
        probeTimer = undefined;
        const hasActiveOwner = Boolean(probeOwner);
        probeOwner = null;
        if (hasActiveOwner) staySuspended();
        else resumeClaim();
      };
      const scheduled = attempt(() => {
        if (typeof window.setTimeout === 'function') return { id: window.setTimeout(onTimeout, probeTimeoutMs) };
        if (typeof setTimeout === 'function') return { id: setTimeout(onTimeout, probeTimeoutMs) };
      });
      if (!scheduled) { staySuspended(); return; }
      probing = true;
      probeTimer = scheduled.id;
      if (!send('probe')) {
        cancelProbe();
        resumeClaim();
      }
    }
    function reclaim() {
      if (!topLevel || destroyed) return;
      cancelProbe();
      dormant = false;
      suspendedByPagehide = false;
      claimRetries = 0;
      openChannel();
      claim();
      onDormantChange?.(false);
      onResume?.();
    }
    function openPeer(targetKind, url, command) {
      if (!topLevel || destroyed || !validKind(targetKind)) return false;
      const targetName = windowTarget(targetKind, scope);
      const path = paths[targetKind];
      // An inaccessible or foreign window must never receive a fallback navigation.
      function inspect(win) {
        return attempt(() => {
          if (win.closed) return { closed: true };
          const { origin, pathname, href } = win.location;
          if (origin === 'null') {
            if (pathname !== 'blank' && href !== 'about:blank') return;
          } else if (origin && origin !== location.origin) return;
          const samePeer = origin === location.origin && pathname === path && win.name === targetName;
          const stamp = samePeer && win.document?.[readyTarget];
          return { samePeer, ownerId: stamp?.target === targetName && validId(stamp.id) ? stamp.id : undefined };
        });
      }
      let win = peerWindows.get(targetKind);
      let peer = win && inspect(win);
      if (win && !peer) { peerWindows.delete(targetKind); return false; }
      if (!peer?.samePeer) {
        peerWindows.delete(targetKind);
        win = attempt(() => typeof window.open === 'function' && window.open('', targetName));
        if (!win) return false;
        peer = inspect(win);
        if (!peer || peer.closed) return false;
      }
      if (!peer.ownerId || !send('command', { targetKind, command, ownerId: peer.ownerId })) {
        if (!attempt(() => { win.location.replace(url); return true; })) return false;
      }
      peerWindows.set(targetKind, win);
      attempt(() => typeof win.focus === 'function' && win.focus());
      return true;
    }
    function destroy() {
      if (destroyed) return;
      pagehide();
      if (!dormant) setName('');
      destroyed = true;
      listen('removeEventListener', 'pagehide', pagehide);
      listen('removeEventListener', 'pageshow', pageshow);
      peerWindows.clear();
    }
    listen('addEventListener', 'pagehide', pagehide);
    listen('addEventListener', 'pageshow', pageshow);
    if (topLevel) { openChannel(); claim(); }
    return { id, isDormant: () => dormant, isTopLevel: () => topLevel,
      windowTarget: k => windowTarget(k, scope), openPeer, reclaim, destroy };
  }

  function wirePeerLink(link, kind, { project, browserUrl, controller, binderId, inPlace = false }) {
    if (!link || !validKind(kind)) return;
    const loopback = parseLoopbackBrowserUrls(browserUrl);
    const params = new URLSearchParams();
    if (project) params.set('project', project);
    if (validBinder(binderId)) params.set('binder', binderId);
    const sameOrigin = paths[kind] + (params.size ? '?' + params : '');
    if (inPlace) {
      link.href = sameOrigin;
      link.target = '_self';
      link.removeAttribute('rel');
      link.onclick = null;
      return;
    }
    link.href = loopback ? loopback[kind + 'Url'](binderId) : sameOrigin;
    if (loopback) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      return;
    }
    // A framed page cannot open a popup, so an unopted host still switches in place.
    if (controller && !controller.isTopLevel()) {
      link.target = '_self';
      link.removeAttribute('rel');
      link.onclick = null;
      return;
    }
    if (!controller) {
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
