'use strict';

window.MTGManaSymbols = (() => {
  const KNOWN_SYMBOLS = new Set([
    'T', 'Q', 'E', 'P', 'PW', 'CHAOS', 'A', 'TK', 'X', 'Y', 'Z', '0', '½',
    ...Array.from({ length: 20 }, (_, i) => String(i + 1)), '100', '1000000', '∞',
    'W/U', 'W/B', 'B/R', 'B/G', 'U/B', 'U/R', 'R/G', 'R/W', 'G/W', 'G/U',
    'B/G/P', 'B/R/P', 'G/U/P', 'G/W/P', 'R/G/P', 'R/W/P', 'U/B/P', 'U/R/P', 'W/B/P', 'W/U/P',
    'C/W', 'C/U', 'C/B', 'C/R', 'C/G', '2/W', '2/U', '2/B', '2/R', '2/G',
    'H', 'W/P', 'U/P', 'B/P', 'R/P', 'G/P', 'C/P', 'HW', 'HR', 'W', 'U', 'B', 'R', 'G', 'C', 'S', 'L', 'D',
  ]);
  const colors = { W: '白', U: '蓝', B: '黑', R: '红', G: '绿', C: '无色' };

  function normalizeSymbol(raw) {
    if (typeof raw !== 'string') return null;
    let code = raw.trim();
    if (code.startsWith('{') && code.endsWith('}')) code = code.slice(1, -1).trim();
    code = code.replace(/[a-z]/g, c => c.toUpperCase());
    return KNOWN_SYMBOLS.has(code) ? code : null;
  }

  function fallbackSpan(token) {
    const span = document.createElement('span');
    span.className = 'mana-fallback';
    span.textContent = token;
    return span;
  }

  function replaceNode(oldNode, nextNode) {
    if (oldNode.replaceWith) oldNode.replaceWith(nextNode);
    else oldNode.parentNode?.replaceChild(nextNode, oldNode);
  }

  function isSvgBytes(bytes) {
    if (!bytes?.byteLength || bytes.byteLength > 128 * 1024) return false;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return /<svg\b/i.test(text) && !/<script|<!/i.test(text);
  }

  function createRenderer({ project = '', connection = null } = {}) {
    const failed = new Set(), retryOnNext = new Set();
    let retryGen = 0;
    const blobCache = new Map(), resolvedBlobs = new Map(), blobUrls = new Set();

    function revokeAll() {
      for (const url of blobUrls) URL.revokeObjectURL(url);
      blobUrls.clear();
      blobCache.clear();
      resolvedBlobs.clear();
    }
    window.addEventListener?.('pagehide', revokeAll);

    function resetFailed() {
      retryGen++;
      for (const code of failed) retryOnNext.add(code);
      failed.clear();
      revokeAll();
    }

    function loadBlob(code) {
      if (blobCache.has(code)) return blobCache.get(code);
      const refresh = retryOnNext.has(code);
      const job = Promise.resolve().then(async () => {
        const response = await connection.requestSymbol(code, { refresh, retry: refresh ? retryGen : 0 });
        const buf = await response?.arrayBuffer();
        // A reset or pagehide can invalidate a pending download.
        if (blobCache.get(code) !== job) return null;
        if (!isSvgBytes(buf)) throw new Error('无效的符号图');
        const url = URL.createObjectURL(new Blob([buf], { type: 'image/svg+xml' }));
        blobUrls.add(url);
        resolvedBlobs.set(code, url);
        retryOnNext.delete(code);
        return url;
      }).catch(() => {
        if (blobCache.get(code) === job) {
          blobCache.delete(code);
          failed.add(code);
          retryOnNext.delete(code);
        }
        return null;
      });
      blobCache.set(code, job);
      return job;
    }

    function icon(token, label) {
      const img = document.createElement('img');
      img.className = 'mana-icon';
      img.alt = token;
      img.title = label || token;
      img.decoding = 'async';
      return img;
    }

    function makeBlobImg(code, token, label, blobUrl) {
      const img = icon(token, label);
      img.onerror = () => {
        if (resolvedBlobs.get(code) === blobUrl) {
          URL.revokeObjectURL(blobUrl);
          blobUrls.delete(blobUrl);
          blobCache.delete(code);
          resolvedBlobs.delete(code);
          failed.add(code);
        }
        replaceNode(img, fallbackSpan(token));
      };
      img.src = blobUrl;
      return img;
    }

    function symbolNode(code, token, label) {
      if (failed.has(code)) return fallbackSpan(token);
      if (connection?.usesCustomTransport) {
        if (resolvedBlobs.has(code)) return makeBlobImg(code, token, label, resolvedBlobs.get(code));
        const holder = fallbackSpan(token);
        loadBlob(code).then(url => {
          if (url && holder.isConnected !== false && blobUrls.has(url)) {
            replaceNode(holder, makeBlobImg(code, token, label, url));
          }
        });
        return holder;
      }
      const gen = retryGen;
      const img = icon(token, label);
      img.onload = () => {
        if (gen !== retryGen) return;
        retryOnNext.delete(code);
      };
      img.onerror = () => {
        if (gen !== retryGen) return;
        failed.add(code);
        retryOnNext.delete(code);
        if (img.isConnected !== false) replaceNode(img, fallbackSpan(token));
      };
      img.src = '/api/symbol?' + new URLSearchParams({ code,
        ...(retryOnNext.has(code) && { refresh: '1', _r: String(retryGen) }), ...(project && { project }) });
      return img;
    }

    function appendText(parent, text) {
      for (const part of String(text ?? '').split(/(\{[^}\s]{1,16}\})/g)) {
        if (!part) continue;
        const code = part.startsWith('{') && part.endsWith('}') && normalizeSymbol(part);
        parent.append(code ? symbolNode(code, part) : document.createTextNode(part));
      }
    }

    function renderText(container, text) {
      container.replaceChildren();
      appendText(container, text);
    }

    function appendManaCost(parent, manaCost) {
      if (manaCost) appendText(parent, manaCost);
    }

    function renderManaCost(container, manaCost) {
      container.replaceChildren();
      appendManaCost(container, manaCost);
    }

    function renderColorIdentity(container, colorIdentity) {
      container.replaceChildren();
      if (!colorIdentity) return;
      if (!/^[WUBRGC]+$/.test(colorIdentity)) {
        container.append(document.createTextNode(colorIdentity));
        return;
      }
      for (const code of Object.keys(colors)) {
        if (!colorIdentity.includes(code)) continue;
        const token = '{' + code + '}';
        container.append(symbolNode(code, token, colors[code] + ' ' + token));
      }
    }

    return { appendText, renderText, appendManaCost, renderManaCost, renderColorIdentity, resetFailed };
  }

  const tagName = node => (node.tagName || node.tag || '').toUpperCase();
  const blocks = new Set(['H3', 'STRONG', 'SMALL', 'P', 'DIV', 'LI']);
  function extractText(node) {
    if (tagName(node) === 'IMG') return node.alt || '';
    const children = node.childNodes || node.children;
    if (!children?.length) return node.nodeValue ?? node.textContent ?? '';
    let text = '', previousBlock = false;
    for (const child of children) {
      const block = blocks.has(tagName(child));
      if (text && (previousBlock || block)) text += '\n';
      text += extractText(child);
      previousBlock = block;
    }
    return text;
  }

  return { KNOWN_SYMBOLS, normalizeSymbol, createRenderer, extractText };
})();
