console.log = console.info = console.error.bind(console);
const { connectStdio, RpcError } = await import('./mcp_transport.mjs');
const { createHash } = await import('node:crypto');
const { appendFileSync, chmodSync, existsSync, mkdirSync, realpathSync, renameSync, statSync } = await import('node:fs');
const { fileURLToPath } = await import('node:url');
const { join, isAbsolute } = await import('node:path');
const { cacheDirectory } = await import('../core/cache_store.mjs');
const { buildWriteCommandPrefixes, validBinderScope, validDeckId } = await import('../core/vault_client.mjs');
const { createViewerSession } = await import('./viewer_session.mjs');
const { recordWorkspaceBinding, resolveCachedWorkspace } = await import('./session_mentions.mjs');
const { startHttp } = await import('./http_server.mjs');
const { PLUGIN_VERSION } = await import('../core/version.mjs');

if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('需要 Node 20 或更高版本');
const versions = ['2024-11-05', '2025-03-26'];
const string = description => ({ type: 'string', minLength: 1, description });
const card = string('英文或已知中文牌名');
const cards = { type: 'array', items: card, description: '本轮提及的牌名清单' };
function tool(name, description, properties, required = []) {
  return { name, description, inputSchema: { type: 'object', properties: { ...properties,
    repo_dir: string('工作区绝对目录，宿主未提供目录时首次调用必填') }, required, additionalProperties: false } };
}
const tools = [
  tool('mtg_vault_status', '获取工作区真实目录并检查建册状态，返回面板链接和内置引擎写入命令前缀', {}),
  tool('mtg_list_binders', '列出项目牌册、未入册牌仓与套牌池', {}),
  tool('mtg_open_binder_viewer', '打开牌册页面并聚焦牌册、未入册牌仓、套牌池或全部条目', { binder_id: string('牌册 ID、pool、decks 或 all') }),
  tool('mtg_list_decks', '列出项目套牌与可点击的不可变 ID 链接', {}),
  tool('mtg_open_deck_viewer', '打开卡表面板并聚焦指定套牌', {
    deck_id: string('要聚焦的套牌 ID'), deck_ids: { type: 'array', items: string('套牌 ID') },
  }),
  tool('mtg_open_viewer', '登记本轮回复提及的全部单卡并设置会话主牌焦点，返回面板与逐牌直达链接', { card, cards }),
  tool('mtg_lookup_card', '读取单卡规则、裁定概览和项目库存，登记提及并返回该牌直达链接', { card }, ['card']),
  tool('mtg_get_rulings', '读取官方裁定及可用的简体中文翻译，登记提及并返回该牌直达链接', { card }, ['card']),
  tool('mtg_record_mentions', '登记本轮牌名并返回逐牌直达链接与项目面板链接', { cards }, ['cards']),
  tool('mtg_vault_search', '搜索卡本、套牌、代牌、在途与含出处的预组可能清单', {
    query: { type: 'string', description: '牌名片段，留空返回全部' },
    color: string('指定颜色'), within_colors: string('限定标识色范围'),
  }),
];

function validate(name, args) {
  const schema = tools.find(item => item.name === name)?.inputSchema;
  if (!schema || !args || typeof args !== 'object' || Array.isArray(args)) throw new RpcError(-32602, '无效的工具或参数');
  for (const k of schema.required) if (!(k in args)) throw new RpcError(-32602, '缺少参数 ' + k);
  for (const [key, value] of Object.entries(args)) {
    const field = Object.hasOwn(schema.properties, key) && schema.properties[key];
    const valid = field && (field.type === 'array' ? Array.isArray(value) && value.every(s => typeof s === 'string' && s.trim()) :
      typeof value === 'string' && (!field.minLength || value.trim()));
    if (!valid) throw new RpcError(-32602, '无效的参数 ' + key);
  }
}
function normalizeDeckId(id) {
  return /^\d$/.test(id) ? id.padStart(2, '0') : id.toLowerCase();
}
function directory(path) {
  if (!path || !isAbsolute(path)) return null;
  try { return statSync(path).isDirectory() ? realpathSync(path) : null; } catch { return null; }
}
const lifecycleEvents = new Set(['start', 'initialize', 'warm_bind_skipped', 'warm_bind_failed', 'http_listening',
  'http_error', 'http_closed_unexpected', 'rebind_start', 'stdin_close', 'signal', 'uncaught_exception',
  'unhandled_rejection', 'exit']);

const lifecycleErrorNames = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
  'URIError', 'AggregateError', 'AbortError', 'TimeoutError']);
const lifecycleErrorCodes = new Set(['EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'ECONNREFUSED',
  'ECONNRESET', 'EPIPE', 'ENOENT', 'EPERM', 'EMFILE', 'ETIMEDOUT', 'ERR_SERVER_NOT_RUNNING',
  'ERR_STREAM_DESTROYED', 'ERR_INVALID_ARG_TYPE', 'VAULT_ERROR', 'VAULT_LOCKED', 'VAULT_WRITE_TIMEOUT']);

function logLifecycle(event, fields = {}, error) {
  try {
    if (!lifecycleEvents.has(event)) return;
    const row = { ts: new Date().toISOString(), pid: process.pid, event };
    if (typeof fields.project_id === 'string' && /^[a-f0-9]{12}$/.test(fields.project_id)) row.project_id = fields.project_id;
    for (const key of ['port', 'preferred_port', 'code']) if (Number.isInteger(fields[key])) row[key] = fields[key];
    if (typeof fields.port_fallback === 'boolean') row.port_fallback = fields.port_fallback;
    if (fields.reason === 'no_workspace') row.reason = fields.reason;
    if (['no_roots_or_env', 'roots_empty', 'roots_failed'].includes(fields.detail)) row.detail = fields.detail;
    if (['roots', 'env', 'explicit', 'session', 'cache'].includes(fields.source)) row.source = fields.source;
    if (['SIGINT', 'SIGTERM'].includes(fields.signal)) row.signal = fields.signal;
    const errorName = error?.name, errorCode = error?.code;
    if (lifecycleErrorNames.has(errorName)) row.error_name = errorName;
    if (lifecycleErrorCodes.has(errorCode)) row.error_code = errorCode;
    const dir = cacheDirectory(), file = join(dir, 'mcp-lifecycle.log');
    const line = JSON.stringify(row) + '\n';
    if (event === 'start') mkdirSync(dir, { recursive: true });
    if (existsSync(file) && statSync(file).size + Buffer.byteLength(line) > 256 * 1024) {
      chmodSync(file, 0o600);
      renameSync(file, file + '.1');
    }
    appendFileSync(file, line, { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch { /* Diagnostics must not interrupt stdio. */ }
}

let supportsRoots = false, initialized = false, sessionJob = null, boundSession = null, standbySession = null, running, closed = false;
const drainingSessions = new Set();
const RECLAIM_DELAYS_MS = [500, 1000, 2000, 3000, 5000];
const MAX_ROOTS_RETRIES = 3;
let pendingRootsWarm = false;
const shutdownController = new AbortController();

function beginShutdown({ fromSignal = false, exitCode } = {}) {
  if (closed) return;
  closed = true;
  if (exitCode !== undefined) process.exitCode = exitCode;
  shutdownController.abort();
  if (fromSignal) transport.close();
  const sessions = [boundSession, standbySession].filter(Boolean);
  for (const session of sessions) cancelPortReclaim(session);
  for (const server of new Set([running, ...sessions.map(s => s.http?.server)])) server?.close();
  const armExit = () => setTimeout(() => process.exit(process.exitCode ?? 0), fromSignal ? 1000 : 500).unref();
  Promise.allSettled([...drainingSessions, ...sessions.map(drainWrites)]).then(armExit);
}

async function drainWrites(session) {
  const http = session.http ?? await session.httpJob?.catch(() => null);
  if (http?.server.listening) http.server.close();
  await Promise.allSettled([http?.server.whenWritesDrained(), session.vault.whenWritesDrained()]);
}

function detachAndDrainSession(session) {
  session.closing = true;
  cancelPortReclaim(session);
  session.http?.server.close();
  if (running === session.http?.server) running = null;
  const drain = drainWrites(session);
  drainingSessions.add(drain);
  drain.finally(() => drainingSessions.delete(drain));
  return drain;
}

logLifecycle('start');
process.on('exit', code => logLifecycle('exit', { code }));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  logLifecycle('signal', { signal: sig });
  beginShutdown({ fromSignal: true, exitCode: sig === 'SIGTERM' ? 143 : 130 });
});
for (const [name, event] of [['uncaughtException', 'uncaught_exception'], ['unhandledRejection', 'unhandled_rejection']]) {
  process.on(name, error => {
    logLifecycle(event, {}, error);
    process.exit(1);
  });
}

const envWorkspace = () => [process.env.CODEBUDDY_PROJECT_DIR, process.env.CLAUDE_PROJECT_DIR,
  process.env.WORKBUDDY_WORKSPACE_DIR, process.env.MTG_WORKBUDDY_REPO_DIR];

function cancelPortReclaim(session) {
  clearTimeout(session.reclaimTimer);
  session.reclaimTimer = null;
  session.reclaimAbort?.abort();
  session.reclaimAbort = null;
}

function markHttpObserved(session, http) {
  http.markObserved();
  if (session.http === http) cancelPortReclaim(session);
}

function httpOptions(session) {
  return { projectId: session.projectId, api: session.api, token: session.token,
    onObserved: () => cancelPortReclaim(session),
    onError: error => logLifecycle('http_error', { project_id: session.projectId }, error),
    onDrainWrites: () => session.vault.whenWritesDrained() };
}

function installHttp(session, http) {
  const gen = ++session.httpGen;
  session.http = http;
  running = http.server;
  http.server.once('close', () => {
    if (closed || session.closing || gen !== session.httpGen || session.http !== http) return;
    cancelPortReclaim(session);
    logLifecycle('http_closed_unexpected', { project_id: session.projectId });
    session.http = null;
    if (running === http.server) running = null;
  });
  logLifecycle('http_listening', { project_id: session.projectId, port: http.port,
    preferred_port: http.preferredPort, port_fallback: http.portFallback, source: session.source });
}

function scheduleReclaim(session, fallbackHttp, attempt = 0) {
  if (closed || session.closing || attempt >= RECLAIM_DELAYS_MS.length || fallbackHttp?.observed) return;
  session.reclaimTimer = setTimeout(async () => {
    session.reclaimTimer = null;
    const probeAbort = session.reclaimAbort = new AbortController();
    const abort = () => probeAbort.abort();
    shutdownController.signal.addEventListener('abort', abort, { once: true });
    const options = httpOptions(session);
    try {
      const probe = await startHttp({ ...options, portRetryDelaysMs: [], allowPortFallback: false,
        signal: probeAbort.signal });
      // No yield between the last observation check and the listener swap.
      const eligible = fallbackHttp
        ? session.http === fallbackHttp && !fallbackHttp.observed &&
          !fallbackHttp.server.streams.size && !fallbackHttp.server.activeWrites
        : session === standbySession && session.http === null;
      if (closed || probeAbort.signal.aborted || session.closing || session.httpJob ||
          (session !== boundSession && session !== standbySession) || !eligible) {
        probe.server.close();
        return;
      }
      installHttp(session, probe);
      fallbackHttp?.server.close();
    } catch (error) {
      if (error.code !== 'EADDRINUSE' && error.name !== 'AbortError') options.onError(error);
      else if (!probeAbort.signal.aborted) scheduleReclaim(session, fallbackHttp, attempt + 1);
    } finally {
      shutdownController.signal.removeEventListener('abort', abort);
      if (session.reclaimAbort === probeAbort) session.reclaimAbort = null;
    }
  }, RECLAIM_DELAYS_MS[attempt]);
  session.reclaimTimer.unref?.();
}

async function bindHttp(session, { rebind = false } = {}) {
  if (closed || session.closing) return null;
  if (session.http?.server.listening) return session.http;
  const standby = session === standbySession;
  if (session.httpJob) {
    const http = await session.httpJob;
    if (standby || http?.server.listening) return http;
    // Promotion may have joined a preferred-port-only attempt.
    return bindHttp(session);
  }
  cancelPortReclaim(session);
  if (rebind) logLifecycle('rebind_start', { project_id: session.projectId });
  const options = httpOptions(session);
  session.http = null;
  const job = startHttp({ ...options, signal: shutdownController.signal, allowPortFallback: !standby })
    .then(http => {
      if (closed || session.closing) { http.server.close(); return null; }
      installHttp(session, http);
      if (http.portFallback) scheduleReclaim(session, http);
      return http;
    }, error => {
      if (closed || session.closing) return null;
      if (standby && error.code === 'EADDRINUSE') {
        if (session === standbySession) scheduleReclaim(session, null);
        return null;
      }
      options.onError(error);
      throw error;
    })
    .finally(() => { if (session.httpJob === job) session.httpJob = null; });
  session.httpJob = job;
  return job;
}

function currentSessionId() {
  let sessionId = process.env.CODEBUDDY_SESSION_ID?.trim() || process.env.CLAUDE_SESSION_ID?.trim() || undefined;
  if (sessionId && !/^[a-zA-Z0-9._-]{1,246}$/.test(sessionId)) {
    // Keep unsafe IDs distinct and leave room for the session filename suffix.
    sessionId = '~' + createHash('sha256').update(sessionId).digest('hex');
  }
  return sessionId;
}

function cachedWorkspace() {
  return resolveCachedWorkspace(cacheDirectory(), currentSessionId(), directory);
}

async function authoritativeWorkspace(request) {
  let repoDir, rootsStatus, source = 'roots';
  if (supportsRoots) {
    try {
      const { roots } = await request('roots/list', {});
      rootsStatus = 'roots_empty';
      for (const root of roots || []) {
        if (!root.uri?.startsWith('file:')) continue;
        try { repoDir = directory(fileURLToPath(root.uri)); } catch { continue; }
        if (repoDir) break;
      }
    } catch { rootsStatus = 'roots_failed'; }
    if (closed) return {};
  }
  if (!repoDir) {
    for (const candidate of envWorkspace()) {
      repoDir = directory(candidate);
      if (repoDir) break;
    }
    source = 'env';
  }
  return { repoDir, source, rootsStatus };
}

function missingWorkspace() {
  return new RpcError(-32602, '必须先设定一个工作区/项目目录并与用户确认；请在首次调用传入存在的项目绝对目录 repo_dir');
}

async function bindSession(explicit, request, warm, rootsRetries = 0) {
  if (closed) return null;
  if (boundSession?.locked) {
    if (explicit && directory(explicit) !== boundSession.repoDir) throw new RpcError(-32602, '当前进程已绑定另一项目');
    await bindHttp(boundSession, { rebind: warm || !boundSession.http });
    return boundSession;
  }
  let target;
  if (boundSession && explicit) {
    target = { repoDir: directory(explicit), source: 'explicit' };
    if (!target.repoDir) throw missingWorkspace();
  } else {
    target = await authoritativeWorkspace(request);
    if (closed) return null;
  }
  let { repoDir, source, rootsStatus } = target;
  if (!repoDir && warm) {
    const { sessionDir, lastDir } = cachedWorkspace();
    repoDir = sessionDir || lastDir;
    source = sessionDir ? 'session' : 'cache';
    if (!repoDir) {
      logLifecycle('warm_bind_skipped', { reason: 'no_workspace', detail: rootsStatus || 'no_roots_or_env' });
      return null;
    }
  } else if (!repoDir) {
    repoDir = boundSession?.repoDir || directory(explicit);
    source = boundSession ? 'session' : 'explicit';
    if (!repoDir) throw missingWorkspace();
  }

  let session = boundSession || standbySession;
  if (session && (session.repoDir !== repoDir || (source === 'cache' && boundSession))) {
    boundSession = standbySession = null;
    await detachAndDrainSession(session);
    if (closed) return null;
    session = null;
  }
  // A roots notification can supersede the selected workspace during lookup or while old writes drain.
  if (pendingRootsWarm && (warm || source === 'roots' || (source === 'session' && !explicit))) {
    pendingRootsWarm = false;
    if (rootsRetries < MAX_ROOTS_RETRIES) return bindSession(explicit, request, warm, rootsRetries + 1);
  }
  const sessionId = currentSessionId();
  const confirmed = source !== 'cache' && source !== 'session';
  if (!session) {
    session = { ...createViewerSession(repoDir, { sessionId }), source, locked: false,
      http: null, httpJob: null, httpGen: 0, reclaimTimer: null, reclaimAbort: null, closing: false };
  }
  if (source === 'cache') {
    standbySession = session;
    // Leave the preferred-only attempt joinable by the first tool call.
    if (!session.reclaimTimer && !session.reclaimAbort) {
      bindHttp(session).catch(error => logLifecycle('warm_bind_failed', {}, error));
    }
    return null;
  }
  const rebind = session === boundSession && !session.http;
  if (session === standbySession) cancelPortReclaim(session);
  boundSession = session;
  standbySession = null;
  session.locked = confirmed || !warm;
  session.source = source;
  if (confirmed) {
    try { recordWorkspaceBinding(cacheDirectory(), repoDir, sessionId); }
    catch { /* An unavailable cache must not interrupt stdio. */ }
  }
  await bindHttp(session, { rebind });
  if (explicit && directory(explicit) !== repoDir) throw new RpcError(-32602, '当前进程已绑定另一项目');
  return session;
}

function enqueueSession(task) {
  const job = (sessionJob || Promise.resolve()).then(task);
  const tail = job.catch(() => {}).finally(() => {
    if (sessionJob !== tail) return;
    sessionJob = null;
    if (pendingRootsWarm && !boundSession?.locked && !closed) scheduleWarmBind();
    pendingRootsWarm = false;
  });
  sessionJob = tail;
  return job;
}

function scheduleWarmBind() {
  if (!initialized || closed || boundSession?.locked) return;
  enqueueSession(async () => {
    await new Promise(resolve => setImmediate(resolve));
    await bindSession(undefined, transport.request, true);
  }).catch(error => logLifecycle('warm_bind_failed', {}, error));
}

async function call(name, args, ctx) {
  validate(name, args);
  const session = await enqueueSession(() => {
    ctx.signal.throwIfAborted();
    return bindSession(args.repo_dir, ctx.request, false);
  });
  ctx.signal.throwIfAborted();
  const http = session?.http;
  if (!http || closed) throw new Error('本地查牌服务已关闭');
  markHttpObserved(session, http);
  const { api, vault, projectId, scryfall } = session;
  const link = name => http.baseUrl + '/?' + new URLSearchParams(name ? { card: name, project: projectId } : { project: projectId });
  const panelUrl = link();
  const deckLink = id => http.baseUrl + '/decks?' + new URLSearchParams(id ? { deck: id, project: projectId } : { project: projectId });
  const binderLink = id => http.baseUrl + '/binders?' + new URLSearchParams(id ? { binder: id, project: projectId } : { project: projectId });
  const base = { binders_url: binderLink(), decks_url: deckLink(), base_url: http.baseUrl, project_id: projectId, panel_url: panelUrl, viewer_url: panelUrl };
  await session.ensureRefreshed();
  ctx.signal.throwIfAborted();
  const record = (names, focusCard) => api.record(names, name, { focusCard }).map(row => {
    const cardUrl = link(row.en_name);
    return { en_name: row.en_name, zh_name: row.zh_name || '', url: cardUrl, direct_url: cardUrl };
  });
  const status = api.vaultStatus();
  switch (name) {
    case 'mtg_vault_status': {
      const schema = await vault.status();
      let guidance = '项目牌册就绪';
      if (!status.vault_initialized) guidance = '请先展示 workspace_dir 的完整路径并取得用户明确确认，再在该项目建册、导入或只查牌。';
      else if (schema.vault_error) guidance = '项目牌册读取失败（' + (schema.vault_error_code || 'VAULT_ERROR') + '）：' + schema.vault_error;
      else if (schema.migration_required) guidance = '先执行 schema migrate --dry-run 核对迁移预览，再执行 schema migrate --apply。';
      if (http.portFallback) guidance += ' 首选端口已占用，请使用本次返回的面板链接。';
      return { ...base, preferred_port: http.preferredPort, port_fallback: http.portFallback, ...status, ...schema, ...await buildWriteCommandPrefixes(vault.repoDir, vault.python),
        workspace_dir: vault.repoDir, workspace_confirmation_required: !status.vault_initialized,
        python_available: Boolean(await vault.python), guidance };
    }
    case 'mtg_list_binders':
    case 'mtg_open_binder_viewer': {
      const id = args.binder_id ?? 'pool';
      if (!validBinderScope(id)) throw new Error('无效的牌册 ID');
      const data = await vault.listBinders();
      if (name === 'mtg_list_binders') return { ...base, ...status, ...data };
      if (!['pool', 'decks', 'all'].includes(id) && !data.binders.some(b => b.binder_id === id)) throw new Error('BINDER_NOT_FOUND 未知牌册 ID ' + id);
      api.setBinderFocus(id);
      return { ...base, ...status, binder_id: id, binder_url: binderLink(id) };
    }
    case 'mtg_list_decks':
    case 'mtg_open_deck_viewer': {
      const requested = [...(args.deck_id ? [args.deck_id] : []), ...(args.deck_ids || [])];
      if (requested.some(id => !validDeckId(id))) throw new Error('无效的套牌 ID 或超过 50 个');
      const ids = [...new Set(requested.map(normalizeDeckId))];
      if (ids.length > 50) throw new Error('无效的套牌 ID 或超过 50 个');
      const { decks } = await vault.listDecks();
      const linked = decks.map(d => ({ ...d, deck_url: deckLink(d.deck_id) }));
      if (name === 'mtg_list_decks') return { ...base, ...status, decks: linked };
      const byId = new Map(linked.map(d => [d.deck_id, d]));
      const missing = ids.filter(id => !byId.has(id));
      if (missing.length) throw new Error('DECK_NOT_FOUND 未知套牌 ID ' + missing.join(', '));
      const focus = args.deck_id && byId.get(ids[0]);
      if (focus) api.setDeckFocus(focus.deck_id);
      return { ...base, ...status, deck_url: focus?.deck_url || base.decks_url,
        deck_links: ids.length ? ids.map(id => byId.get(id)) : linked };
    }
    case 'mtg_open_viewer':
    case 'mtg_record_mentions': {
      const names = [...(args.card ? [args.card] : []), ...(args.cards || [])];
      return { ...base, card_links: record(names, name === 'mtg_open_viewer' ? names[0] : undefined) };
    }
    case 'mtg_lookup_card':
    case 'mtg_get_rulings': {
      const detail = await api.cardDetail({ name: args.card });
      ctx.signal.throwIfAborted();
      const card_links = record([detail.card?.en_name || args.card], detail.card?.en_name);
      const links = { ...base, card_links };
      const vaultErr = detail.vault?.error ? {
        vault_error: detail.vault.error,
        ...(detail.vault.error_code ? { vault_error_code: detail.vault.error_code } : {}),
      } : {};
      if (!detail.card) {
        if (name === 'mtg_get_rulings') throw new Error(detail.error || '找不到此牌');
        return { ...links, ...detail, ...vaultErr };
      }
      if (name === 'mtg_lookup_card') {
        try {
          const rulings = await scryfall.getCardRulings(detail.card.id);
          return { ...links, ...detail, ...vaultErr, rulings_count: rulings.length, latest_ruling: rulings[0] || null };
        } catch (error) { return { ...links, ...detail, ...vaultErr, rulings_error: error.message }; }
      }
      const result = await api.rulings({ id: detail.card.id, name: detail.card.en_name, zhName: detail.card.zh_name });
      return { ...links, ...result, rulings: result.rulings.map(row => row.ai_translated ?
        { ...row, comment_zh: '原文无中文，AI 翻译\n' + row.comment_zh } : row) };
    }
    case 'mtg_vault_search': {
      if (!status.vault_initialized) return { ...status, results: [], guidance: '请在绑定项目运行 /mtg-init' };
      const command = ['inventory','search', args.query || '', '--scope','all'];
      if (args.color) command.push('--color', args.color);
      if (args.within_colors) command.push('--within-colors', args.within_colors);
      const rows = await vault.command(command);
      return { ...status, results: rows.map(row => row.location === 'precon_maybe_items' ?
        { ...row, label: '可能存在（预组：' + row.precon_sources + '）' } : row) };
    }
  }
}

const transport = connectStdio(async (method, params, ctx) => {
  if (ctx.notification) {
    if (!initialized || closed || boundSession?.locked) return;
    if (method === 'notifications/initialized') {
      const cached = cachedWorkspace();
      if (supportsRoots || envWorkspace().some(directory) || cached.sessionDir || cached.lastDir) scheduleWarmBind();
      else logLifecycle('warm_bind_skipped', { reason: 'no_workspace', detail: 'no_roots_or_env' });
    } else if (method === 'notifications/roots/list_changed') {
      supportsRoots = true;
      if (sessionJob) pendingRootsWarm = true;
      else scheduleWarmBind();
    }
    return;
  }
  if (method === 'ping') return {};
  if (method === 'initialize') {
    if (initialized || typeof params.protocolVersion !== 'string') throw new RpcError(-32602, '无效的初始化请求');
    initialized = true;
    logLifecycle('initialize');
    supportsRoots = Boolean(params.capabilities?.roots);
    return { protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions.at(-1),
      capabilities: { tools: {} }, serverInfo: { name: 'mtg-card-viewer', version: PLUGIN_VERSION } };
  }
  if (!initialized) throw new RpcError(-32002, '需要 initialize');
  if (method === 'tools/list') return { tools };
  if (method !== 'tools/call') throw new RpcError(-32601, 'Method not found');
  try {
    const data = await call(params.name, params.arguments ?? {}, ctx);
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  } catch (error) {
    if (error instanceof RpcError) throw error;
    return { isError: true, content: [{ type: 'text', text: error.message }] };
  }
}, () => {
  logLifecycle('stdin_close');
  beginShutdown();
});
