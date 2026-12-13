import { randomBytes } from 'node:crypto';
import { Server } from 'node:http';
import { readFileSync, statSync } from 'node:fs';

import { binderBodyLimit, tokenMatches } from '../core/binder_payload.mjs';

const pages = new Map([['/', '/index.html'], ['/decks', '/decks.html'], ['/binders', '/binders.html']]);
const csp = "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'";
const assets = new Map([['/styles.css', 'text/css'], ['/app.js', 'application/javascript'],
  ['/mana_symbols.js', 'application/javascript'], ['/card_detail.js', 'application/javascript'],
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

class ViewerServer extends Server {
  streams = new Set();

  close(callback) {
    for (const stream of this.streams) stream.end();
    return super.close(callback);
  }
}

export async function startHttp({ projectId, api, token = randomBytes(32).toString('hex'), allowedOrigins = process.env.WORKBUDDY_ALLOWED_ORIGINS || '', onError }) {
  const origins = new Set(allowedOrigins.split(',').map(s => s.trim()).filter(s => s && s !== 'null' && s !== '*'));
  const active = new Map();
  function verifyWriteRequest(req) {
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return { status: 415, error: '需要 application/json', error_code: 'UNSUPPORTED_MEDIA_TYPE' };
    }
    const site = req.headers['sec-fetch-site'], origin = req.headers.origin;
    const local = ['127.0.0.1', 'localhost', '[::1]'].some(host => origin === 'http://' + host + ':' + server.address().port);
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
    const port = server.address().port;
    if (req.headersDistinct.host?.length !== 1 || !['127.0.0.1', 'localhost', '[::1]'].some(host => req.headers.host === host + ':' + port)) {
      return json(403, { error: '非法 Host' });
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    if (url.searchParams.getAll('project').some(id => id !== projectId)) {
      if (pages.has(path)) return send(409, 'text/html; charset=utf-8', '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><h1>' + conflict + '</h1></html>');
      return json(409, { error: conflict });
    }
    if (req.method === 'GET' && pages.has(path)) {
      let html = readFileSync(asset(pages.get(path)), 'utf8')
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
    const viewerWrite = req.method === 'POST' && path === '/api/viewer-page';
    if (binderWrite || viewerWrite) {
      const invalid = verifyWriteRequest(req);
      if (invalid) return json(invalid.status, { error: binderWrite ? invalid.error : retryPage, error_code: invalid.error_code });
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
      server.streams.add(res);
      const unsubscribes = [];
      let heartbeat;
      const release = () => {
        clearInterval(heartbeat);
        for (const unsubscribe of unsubscribes.splice(0)) unsubscribe?.();
        server.streams.delete(res);
        if (active.get(kind)?.res === res) active.delete(kind);
      };
      res.once('close', release);
      try {
        const emit = (event, data) => sendEvent(res, event, data);
        emit('snapshot', api.eventSnapshot());
        unsubscribes.push(api.onFocusChange(({ card, seq }) => emit('focus', { card, seq })));
        unsubscribes.push(api.onDeckFocusChange?.(focus => emit('deck_focus', focus)));
        unsubscribes.push(api.onBinderFocusChange?.(focus => emit('binder_focus', focus)));
        unsubscribes.push(api.onBinderUpdate?.(({ revision }) => emit('binder_updated', { revision })));
        unsubscribes.push(api.onMentionsChange?.(change => emit('mentions_changed', change)));
        heartbeat = setInterval(() => res.write(': ping\n\n'), 25000);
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
    let result;
    try {
      result = await handler(req.method === 'POST' ? await readBody(req, binderWrite ? binderBodyLimit : undefined) : query,
        binderWrite ? { token: req.headers['x-viewer-token'] } : mediaRequest?.signal, readiness);
    } catch (error) {
      clearTimeout(mediaTimeout);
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
    }
    clearTimeout(mediaTimeout);
    if (res.destroyed) return;
    if (!(result instanceof Response)) return json(200, result);
    for (const [name, value] of result.headers) res.setHeader(name, value);
    return send(result.status, result.headers.get('content-type'), Buffer.from(await result.arrayBuffer()));
  }
  const server = new ViewerServer((req,res) => {
    handle(req,res).catch(error => {
      if (res.destroyed || res.writableEnded || res.headersSent) {
        if (!res.destroyed && !res.writableEnded) res.destroy();
        return onError?.(error);
      }
      if (error.status === 413) res.setHeader('Connection', 'close');
      res.writeHead(error.status || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.status ? error.message : '本地查牌服务读取失败',
        ...(error.status && error.code && { error_code: error.code }) }));
    });
  });
  const preferred = preferredPort(projectId);
  let portFallback = false;
  try { await listen(server, preferred); }
  catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    portFallback = true;
    await listen(server, 0);
  }
  server.on('error', err => onError?.(err));
  const port = server.address().port;
  return { server, baseUrl: 'http://127.0.0.1:' + port, port, preferredPort: preferred, portFallback };
}
