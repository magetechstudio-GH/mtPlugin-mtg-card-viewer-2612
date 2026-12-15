import { randomBytes } from 'node:crypto';
import { Server } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { binderBodyLimit } from '../core/binder_payload.mjs';
import { deckBodyLimit } from '../core/deck_payload.mjs';
import { tokenMatches } from '../core/payload_utils.mjs';

const pages = new Map([['/', '/index.html'], ['/decks', '/decks.html'], ['/binders', '/binders.html']]);
const manualGetRoutes = new Set(['/', '/decks', '/binders', '/favicon.ico', '/api/health', '/api/events',
  '/api/vault/status', '/api/search', '/api/card', '/api/card/printings', '/api/stock', '/api/rulings',
  '/api/image', '/api/symbol', '/api/decks', '/api/deck', '/api/binders', '/api/binder']);
const manualPostRoutes = new Set(['/api/viewer-page', '/api/binders/apply', '/api/decks/apply']);
const csp = "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'";
const assets = new Map([['/styles.css', 'text/css'], ['/app.js', 'application/javascript'],
  ['/mana_symbols.js', 'application/javascript'], ['/keyword_tooltips.js', 'application/javascript'],
  ['/card_detail.js', 'application/javascript'],
  ['/viewer_connection.js', 'application/javascript'], ['/viewer_singleton.js', 'application/javascript'], ['/binders.css', 'text/css'], ['/binders.js', 'application/javascript'], ['/decks.css', 'text/css'], ['/decks.js', 'application/javascript']]);
const asset = path => new URL('../core/public' + path, import.meta.url);
const conflict = '该链接属于另一项目，请在当前对话重新打开';
const retryPage = '请刷新页面后重试';
const viewerKinds = new Set(['card', 'decks', 'binders']);
const validPageId = id => typeof id === 'string' && id.length > 0 && id.length <= 128;
const validBinder = id => ['pool', 'decks', 'all'].includes(id) || (typeof id === 'string' && /^bd_[0-9a-f]{2,29}$/.test(id));
function sendEvent(res, event, data) {
  if (!res.writableEnded && !res.destroyed) res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}

export function preferredPort(projectId) {
  return 48000 + (parseInt(projectId.slice(0, 4), 16) % 1000 || 0);
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = error => { server.off('listening', onListen); reject(error); };
    const onListen = () => { server.off('error', onError); resolve(); };
    server.once('error', onError).once('listening', onListen).listen(port, '127.0.0.1');
  });
}

async function readBody(req, limit = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('请求内容过长'), { status: 413, code: 'PAYLOAD_TOO_LARGE' });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw Object.assign(new Error('无效的 JSON'), { status: 400, code: 'INVALID_INPUT' }); }
}

const abortError = () => Object.assign(new Error('服务正在关闭'), { name: 'AbortError' });

class ViewerServer extends Server {
  streams = new Set();
  streamReleases = new Map();
  closing = false;
  closed = false;
  activeWrites = 0;
  writeDrainWaiters = new Set();
  drainPending = false;
  forceTimer = null;

  constructor(listener, closeGraceMs, onDrainWrites) {
    super(listener);
    this.closeGraceMs = closeGraceMs;
    this.onDrainWrites = onDrainWrites;
    this.once('close', () => {
      this.closed = true;
      clearTimeout(this.forceTimer);
      this.forceTimer = null;
    });
  }

  beginWrite() { this.activeWrites++; }

  endWrite() {
    this.activeWrites = Math.max(0, this.activeWrites - 1);
    if (this.activeWrites) return;
    for (const resolve of this.writeDrainWaiters) resolve();
    this.writeDrainWaiters.clear();
    if (this.closing) this.scheduleForceClose();
  }

  async whenWritesDrained() {
    do {
      while (this.activeWrites) await new Promise(resolve => this.writeDrainWaiters.add(resolve));
      // HTTP 超时后，写入子进程可能仍在提交。
      if (this.onDrainWrites) await this.onDrainWrites();
    } while (this.activeWrites);
  }

  scheduleForceClose() {
    if (!this.closing || this.closed || this.forceTimer || this.drainPending) return;
    this.drainPending = true;
    this.whenWritesDrained().finally(() => {
      this.drainPending = false;
      if (!this.closing || this.closed || this.activeWrites || this.forceTimer) return;
      // res.end() 后同一连接上排队的 503 还没发出，等本轮响应刷出再回收空闲连接。
      setImmediate(() => this.closeIdleConnections?.()).unref();
      this.forceTimer = setTimeout(() => {
        this.forceTimer = null;
        this.closeAllConnections?.();
      }, this.closeGraceMs);
      this.forceTimer.unref();
    });
  }

  close(callback) {
    this.closing = true;
    for (const stream of [...this.streams]) {
      this.streamReleases.get(stream)?.();
      stream.end();
    }
    this.closeIdleConnections?.();
    const result = super.close(callback);
    if (!this.activeWrites) this.scheduleForceClose();
    return result;
  }
}

export async function startHttp({ projectId, api, token = randomBytes(32).toString('hex'),
  manualPort, readOnly = false, allowedOrigins = process.env.WORKBUDDY_ALLOWED_ORIGINS || '', onError,
  portRetryDelaysMs = [50, 100, 200, 350], closeGraceMs = 150, signal, onDrainWrites }) {
  const manual = manualPort !== undefined;
  const conflictMsg = manual ? '此地址现在属于另一项目，请核对终端显示的面板链接' : conflict;
  const viewerMode = manual ? (readOnly ? 'manual-readonly' : 'manual') : 'mcp';
  const origins = new Set((manual ? '' : allowedOrigins).split(',').map(s => s.trim()).filter(s => s && s !== 'null' && s !== '*'));
  let boundPort = 0;
  const active = new Map();
  function verifyWriteRequest(req, port) {
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return { status: 415, error: '需要 application/json', error_code: 'UNSUPPORTED_MEDIA_TYPE' };
    }
    const site = req.headers['sec-fetch-site'], origin = req.headers.origin;
    const local = ['127.0.0.1', 'localhost', '[::1]'].some(host => origin === 'http://' + host + ':' + port);
    if ((site !== undefined && site !== 'same-origin') || (origin !== undefined && !local && !origins.has(origin))) {
      return { status: 403, error: '无权保存牌册', error_code: 'FORBIDDEN_ORIGIN' };
    }
    if (!tokenMatches(req.headers['x-viewer-token'], token)) {
      return { status: 403, error: '牌册写入令牌已失效，请刷新页面后重试', error_code: 'VIEWER_TOKEN_INVALID' };
    }
  }
  async function handle(req, res) {
    function send(status, type, body) {
      if (type.startsWith('text/html')) res.setHeader('Content-Security-Policy', csp);
      res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      res.end(body);
    }
    const json = (status, value) => send(status, 'application/json; charset=utf-8', JSON.stringify(value));
    res.setHeader('Cache-Control', 'no-store');
    const port = boundPort || server.address()?.port;
    if (req.headersDistinct.host?.length !== 1 || !['127.0.0.1', 'localhost', '[::1]'].some(host => req.headers.host === host + ':' + port)) {
      return json(403, { error: '非法 Host' });
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    if (manual && !(req.method === 'GET' && (manualGetRoutes.has(path) || assets.has(path))) &&
        !(req.method === 'POST' && manualPostRoutes.has(path))) {
      return json(403, { error: '独立面板不支持此接口' });
    }
    if (url.searchParams.getAll('project').some(id => id !== projectId)) {
      if (pages.has(path)) return send(409, 'text/html; charset=utf-8', '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><h1>' + conflictMsg + '</h1></html>');
      return json(409, { error: conflictMsg });
    }
    if (req.method === 'GET' && pages.has(path)) {
      let html = readFileSync(asset(pages.get(path)), 'utf8')
        .replace('name="viewer-mode" content=""', 'name="viewer-mode" content="' + viewerMode + '"')
        .replace('name="viewer-token" content=""', 'name="viewer-token" content="' + token + '"')
        .replace('name="viewer-project" content=""', 'name="viewer-project" content="' + projectId + '"');
      for (const name of assets.keys()) {
        html = html.replace('"' + name + '"', '"' + name + '?v=' + statSync(asset(name)).mtimeMs + '&amp;project=' + projectId + '"');
      }
      return send(200, 'text/html; charset=utf-8', html);
    }
    if (req.method === 'GET' && path === '/favicon.ico') return send(204, 'image/x-icon');
    if (req.method === 'GET' && assets.has(path)) return send(200, assets.get(path), readFileSync(asset(path)));
    if (!path.startsWith('/api/')) return json(404, { error: '未知路径' });
    const allowed = origins.has(req.headers.origin);
    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Viewer-Token');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
        return send(204, 'text/plain', '');
      }
    }
    const binderWrite = req.method === 'POST' && path.startsWith('/api/binders/');
    const deckWrite = req.method === 'POST' && path === '/api/decks/apply';
    const vaultWrite = binderWrite || deckWrite;
    const viewerWrite = req.method === 'POST' && path === '/api/viewer-page';
    function rejectWrite() {
      res.setHeader('Connection', 'close');
      return json(503, { error: '本地查牌服务正在关闭', error_code: 'SERVER_CLOSING' });
    }
    if (vaultWrite || viewerWrite) {
      const invalid = verifyWriteRequest(req, port);
      if (invalid) return json(invalid.status, { error: vaultWrite ? invalid.error : retryPage, error_code: invalid.error_code });
      if (vaultWrite && readOnly) return json(403, { error: '独立面板当前为只读模式，已禁止写入', error_code: 'READ_ONLY_MODE' });
      if (vaultWrite && server.closing) return rejectWrite();
    } else if (!(allowed || req.headers['x-viewer-token'] === token || ['none', 'same-origin'].includes(req.headers['sec-fetch-site']))) {
      return json(403, { error: '请从本项目查牌面板访问' });
    }
    if (viewerWrite) {
      const { pageId, kind, busy, release } = (await readBody(req, 1024).catch(error => {
        if (error.status) error.message = retryPage;
        throw error;
      })) ?? {};
      if (!viewerKinds.has(kind) || !validPageId(pageId) ||
          (busy !== undefined && typeof busy !== 'boolean') || (release !== undefined && typeof release !== 'boolean')) {
        return json(400, { error: retryPage, error_code: 'INVALID_INPUT' });
      }
      const current = active.get(kind);
      if (current?.pageId !== pageId) return json(200, { active: false });
      if (release) {
        active.delete(kind);
        current.res.end();
      } else if (busy !== undefined) current.busy = busy;
      return json(200, { active: !release });
    }
    if (req.method === 'GET' && path === '/api/events') {
      const { searchParams } = url;
      const kind = searchParams.get('kind'), pageId = searchParams.get('pageId');
      const busy = searchParams.get('busy') ?? '0';
      const claim = searchParams.get('claim') === '1';
      const participates = searchParams.get('embedded') !== '1' && kind !== null && pageId !== null;
      if (participates && (!viewerKinds.has(kind) || !validPageId(pageId) || (busy !== '0' && busy !== '1'))) {
        return json(400, { error: retryPage, error_code: 'INVALID_INPUT' });
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Content-Type-Options': 'nosniff' });
      res.flushHeaders();
      if (participates) {
        const current = active.get(kind);
        if (current && current.pageId !== pageId) {
          if (!claim) {
            sendEvent(res, 'superseded', { reason: 'replaced' });
            res.end();
            return;
          }
          if (current.busy) {
            sendEvent(res, 'superseded', { reason: 'peer_dirty' });
            res.end();
            const binderId = searchParams.get('binder');
            if (validBinder(binderId)) sendEvent(current.res, 'command', { action: 'focus_binder', binderId });
            return;
          }
          sendEvent(current.res, 'superseded', { reason: 'replaced' });
          if (!current.res.writableEnded && !current.res.destroyed) current.res.end();
        }
        active.set(kind, { pageId, busy: busy === '1', res });
      }
      const unsubscribes = [];
      let heartbeat;
      const release = () => {
        clearInterval(heartbeat);
        for (const unsubscribe of unsubscribes.splice(0)) unsubscribe?.();
        server.streams.delete(res);
        server.streamReleases.delete(res);
        if (active.get(kind)?.res === res) active.delete(kind);
      };
      server.streams.add(res);
      server.streamReleases.set(res, release);
      res.once('close', release);
      try {
        const emit = (event, data) => sendEvent(res, event, data);
        emit('snapshot', api.eventSnapshot());
        unsubscribes.push(api.onFocusChange(({ card, seq }) => emit('focus', { card, seq })));
        unsubscribes.push(api.onDeckFocusChange?.(focus => emit('deck_focus', focus)));
        unsubscribes.push(api.onBinderFocusChange?.(focus => emit('binder_focus', focus)));
        unsubscribes.push(api.onDeckUpdate?.(payload => emit('deck_updated', payload)));
        unsubscribes.push(api.onBinderUpdate?.(({ revision }) => emit('binder_updated', { revision })));
        unsubscribes.push(api.onMentionsChange?.(change => emit('mentions_changed', change)));
        heartbeat = setInterval(() => res.write(': ping\n\n'), 25000);
        heartbeat.unref?.();
      } catch (error) {
        release();
        throw error;
      }
      return;
    }
    const handler = api.routes.get(req.method + ' ' + path);
    if (!handler) return json(404, { error: '未知接口' });
    const query = Object.fromEntries(url.searchParams);
    let readiness;
    if (query.refresh === '1') {
      const reference = path === '/api/rulings' ? query.id : path === '/api/symbol' ? query.code : query.name;
      if (!reference?.trim()) return json(400, { error: path === '/api/symbol' ? '缺少法术力符号' : '缺少牌名或 ID' });
      if (api.ensureReady && path !== '/api/rulings' && path !== '/api/symbol') {
        readiness = Promise.resolve(api.ensureReady());
        await readiness;
      }
    }
    const isMedia = path === '/api/image' || path === '/api/symbol';
    const mediaRequest = isMedia ? new AbortController() : null;
    let mediaTimeout, mediaTimedOut = false, clientClosed = false;
    if (mediaRequest) {
      mediaTimeout = setTimeout(() => { mediaTimedOut = true; mediaRequest.abort(); }, 12000);
      res.once('close', () => { clearTimeout(mediaTimeout); clientClosed = true; mediaRequest.abort(); });
    }
    let input = query;
    if (vaultWrite) {
      try { input = await readBody(req, deckWrite ? deckBodyLimit : binderBodyLimit); }
      catch (error) {
        if (server.closing && error.status !== 413) return rejectWrite();
        throw error;
      }
      if (server.closing) return rejectWrite();
      server.beginWrite();
    } else if (req.method === 'POST') input = await readBody(req);
    try {
      const result = await handler(input, vaultWrite ? { token: req.headers['x-viewer-token'] } : mediaRequest?.signal, readiness);
      clearTimeout(mediaTimeout);
      if (res.destroyed) return;
      if (!(result instanceof Response)) return json(200, result);
      for (const [name, value] of result.headers) res.setHeader(name, value);
      return send(result.status, result.headers.get('content-type'), Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      clearTimeout(mediaTimeout);
      if (vaultWrite) return sendError(res, error);
      if (!mediaRequest) throw error;
      if (clientClosed || res.destroyed) return;
      // 媒体下载内部另有 12 秒 AbortSignal.timeout，与这里的定时器存在竞态，两侧的超时都要认。
      if (error?.name === 'TimeoutError' || (mediaTimedOut && error?.name === 'AbortError')) {
        if (path === '/api/symbol') {
          throw Object.assign(new Error('符号图下载超时，请稍后重试'), { status: 504, code: 'SYMBOL_TIMEOUT' });
        }
        throw Object.assign(new Error('卡图下载超时，请稍后重试'), { status: 504, code: 'IMAGE_TIMEOUT' });
      }
      throw error;
    } finally {
      if (vaultWrite) server.endWrite();
    }
  }
  function sendError(res, error) {
    if (res.destroyed || res.writableEnded || res.headersSent) {
      if (!res.destroyed && !res.writableEnded) res.destroy();
      return onError?.(error);
    }
    if (error.status === 413) res.setHeader('Connection', 'close');
    res.writeHead(error.status || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: error.status ? error.message : '本地查牌服务读取失败',
      ...(error.status && error.code && { error_code: error.code }) }));
  }
  const server = new ViewerServer((req, res) => {
    handle(req, res).catch(error => sendError(res, error));
  }, closeGraceMs, onDrainWrites);
  const preferred = manual ? manualPort : preferredPort(projectId);
  let portFallback = false;
  async function bind(port) {
    if (signal?.aborted) throw abortError();
    await listen(server, port);
    if (signal?.aborted) {
      server.close();
      throw abortError();
    }
    boundPort = server.address().port;
  }
  for (let attempt = 0; ; attempt++) {
    try { await bind(preferred); break; }
    catch (error) {
      if (manual || error.code !== 'EADDRINUSE') throw error;
      if (signal?.aborted) throw abortError();
      if (attempt === portRetryDelaysMs.length) {
        portFallback = true;
        await bind(0);
        break;
      }
      await delay(portRetryDelaysMs[attempt], undefined, { signal });
    }
  }
  server.on('error', err => onError?.(err));
  const port = boundPort;
  return { server, baseUrl: 'http://127.0.0.1:' + port, port, preferredPort: preferred, portFallback };
}
