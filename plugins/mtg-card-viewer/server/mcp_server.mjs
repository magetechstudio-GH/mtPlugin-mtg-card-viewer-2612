console.log = console.info = console.error.bind(console);
const { connectStdio, RpcError } = await import('./mcp_transport.mjs');
const { createHash, randomBytes } = await import('node:crypto');
const { appendFileSync, chmodSync, existsSync, mkdirSync, realpathSync, renameSync, statSync } = await import('node:fs');
const { fileURLToPath } = await import('node:url');
const { join, isAbsolute } = await import('node:path');
const { CacheStore, cacheDirectory } = await import('../core/cache_store.mjs');
const { VaultClient, buildWriteCommandPrefixes, isInitialized, validBinderScope, validDeckId } = await import('../core/vault_client.mjs');
const { Translator } = await import('../core/translator.mjs');
const { ScryfallClient } = await import('../core/scryfall_client.mjs');
const { createApi } = await import('../core/api_handlers.mjs');
const { startHttp } = await import('./http_server.mjs');
const { SessionMentions } = await import('./session_mentions.mjs');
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
  tool('mtg_open_viewer', '打开面板，登记本轮回复提及的全部单卡并在原面板聚焦主牌，返回固定面板链接', { card, cards }),
  tool('mtg_lookup_card', '读取单卡规则、裁定概览和项目库存，登记提及', { card }, ['card']),
  tool('mtg_get_rulings', '读取官方裁定及可用的简体中文翻译，登记提及', { card }, ['card']),
  tool('mtg_record_mentions', '登记本轮牌名并返回项目链接', { cards }, ['cards']),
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
    if (['roots', 'env', 'explicit'].includes(fields.source)) row.source = fields.source;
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

let supportsRoots = false, initialized = false, sessionJob = null, boundSession, running, closed = false;
logLifecycle('start');
process.on('exit', code => logLifecycle('exit', { code }));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  logLifecycle('signal', { signal: sig });
  closed = true;
  process.exitCode = sig === 'SIGTERM' ? 143 : 130;
  running?.close();
  setTimeout(() => process.exit(process.exitCode), 1000).unref();
});
for (const [name, event] of [['uncaughtException', 'uncaught_exception'], ['unhandledRejection', 'unhandled_rejection']]) {
  process.on(name, error => {
    logLifecycle(event, {}, error);
    process.exit(1);
  });
}

const envWorkspace = () => [process.env.CODEBUDDY_PROJECT_DIR, process.env.CLAUDE_PROJECT_DIR,
  process.env.WORKBUDDY_WORKSPACE_DIR, process.env.MTG_WORKBUDDY_REPO_DIR];

async function bindHttp(session, { rebind = false } = {}) {
  if (closed) return null;
  if (session.http?.server.listening) return session.http;
  if (session.httpJob) return session.httpJob;
  const gen = ++session.httpGen;
  const fields = { project_id: session.projectId };
  if (rebind) logLifecycle('rebind_start', fields);
  const onError = error => logLifecycle('http_error', fields, error);
  session.http = null;
  const job = startHttp({ projectId: session.projectId, api: session.api, token: session.token, onError })
    .then(http => {
      if (closed) { http.server.close(); return null; }
      session.http = http;
      running = http.server;
      logLifecycle('http_listening', { ...fields, port: http.port, preferred_port: http.preferredPort,
        port_fallback: http.portFallback, source: session.source });
      http.server.once('close', () => {
        if (closed || gen !== session.httpGen) return;
        logLifecycle('http_closed_unexpected', fields);
        session.http = null;
        if (running === http.server) running = null;
      });
      return http;
    }, error => { onError(error); throw error; })
    .finally(() => { if (session.httpJob === job) session.httpJob = null; });
  session.httpJob = job;
  return job;
}

async function bindSession(explicit, request, { warm = false } = {}) {
  if (boundSession) {
    await bindHttp(boundSession, { rebind: true });
    return boundSession;
  }
  let repoDir, source = 'roots';
  if (supportsRoots) {
    try {
      const { roots } = await request('roots/list', {});
      for (const root of roots || []) {
        if (!root.uri?.startsWith('file:')) continue;
        try { repoDir = directory(fileURLToPath(root.uri)); } catch { continue; }
        if (repoDir) break;
      }
    } catch { /* Continue with the documented workspace sources. */ }
  }
  if (!repoDir) {
    for (const candidate of envWorkspace()) {
      repoDir = directory(candidate);
      if (repoDir) break;
    }
    source = 'env';
  }
  if (!repoDir) { repoDir = directory(explicit); source = 'explicit'; }
  if (!repoDir) {
    if (warm) { logLifecycle('warm_bind_skipped', { reason: 'no_workspace' }); return null; }
    throw new RpcError(-32602, '必须先设定一个工作区/项目目录并与用户确认；请在首次调用传入存在的项目绝对目录 repo_dir');
  }
  const projectId = createHash('sha256').update(repoDir).digest('hex').slice(0,12);
  const store = new CacheStore(join(cacheDirectory(), projectId));
  store.scanCards();
  const vault = new VaultClient(repoDir);
  let sessionId = process.env.CODEBUDDY_SESSION_ID?.trim() || process.env.CLAUDE_SESSION_ID?.trim() || undefined;
  if (sessionId && !/^[a-zA-Z0-9._-]{1,246}$/.test(sessionId)) {
    // Keep unsafe IDs distinct and leave room for the .json.tmp suffix.
    sessionId = '~' + createHash('sha256').update(sessionId).digest('hex');
  }
  const mentions = new SessionMentions(cacheDirectory(), projectId, sessionId);
  const scryfall = new ScryfallClient(store);
  const token = randomBytes(32).toString('hex');
  const session = { repoDir, projectId, source, store, vault, scryfall, token, vaultRefreshed: false,
    vaultRefreshJob: null, http: null, httpJob: null, httpGen: 0,
    ensureRefreshed() {
      if ((session.vaultRefreshed && vault.ok) || !isInitialized(repoDir)) return false;
      session.vaultRefreshJob ??= vault.refresh().then(() => {
        session.vaultRefreshed = vault.ok;
        return vault.ok;
      }).finally(() => { session.vaultRefreshJob = null; });
      return session.vaultRefreshJob;
    },
  };
  session.api = createApi({ writeToken: token, store, vault, scryfall, session: mentions,
    translator: new Translator(store), projectId, ensureReady: session.ensureRefreshed });
  boundSession = session;
  await bindHttp(session);
  return session;
}

async function call(name, args, ctx) {
  validate(name, args);
  let session;
  while (!session) {
    const observed = sessionJob;
    if (observed) session = await observed;
    if (!session && (sessionJob === observed || !sessionJob)) {
      const job = bindSession(args.repo_dir, ctx.request).catch(error => {
        if (sessionJob === job) sessionJob = null;
        throw error;
      });
      sessionJob = job;
      session = await job;
    }
  }
  const { api, vault, projectId, scryfall } = session;
  ctx.signal.throwIfAborted();
  if (args.repo_dir && directory(args.repo_dir) !== session.repoDir) throw new RpcError(-32602, '当前进程已绑定另一项目');
  const http = await bindHttp(session, { rebind: !session.http });
  ctx.signal.throwIfAborted();
  if (!http) throw new Error('本地查牌服务已关闭');
  await session.ensureRefreshed();
  ctx.signal.throwIfAborted();
  const link = name => http.baseUrl + '/?' + new URLSearchParams(name ? { card: name, project: projectId } : { project: projectId });
  const panelUrl = link();
  const deckLink = id => http.baseUrl + '/decks?' + new URLSearchParams(id ? { deck: id, project: projectId } : { project: projectId });
  const binderLink = id => http.baseUrl + '/binders?' + new URLSearchParams(id ? { binder: id, project: projectId } : { project: projectId });
  const base = { binders_url: binderLink(), decks_url: deckLink(), base_url: http.baseUrl, project_id: projectId, panel_url: panelUrl, viewer_url: panelUrl };
  const record = (names, focusCard) => api.record(names, name, { focusCard }).map(row => ({
    en_name: row.en_name, zh_name: row.zh_name || '', url: panelUrl, direct_url: link(row.en_name),
  }));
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
      if (status.vault_initialized) {
        await vault.refresh();
        if (!vault.ok) throw new Error(vault.error);
      }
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
      const detail = await api.routes.get('GET /api/card')({ name: args.card });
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
      const result = await api.routes.get('GET /api/rulings')({ id: detail.card.id, name: detail.card.en_name, zhName: detail.card.zh_name });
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

connectStdio(async (method, params, ctx) => {
  if (ctx.notification) {
    if (method === 'notifications/initialized' && initialized && !closed && !sessionJob) {
      if (supportsRoots || envWorkspace().some(Boolean)) {
        const warmJob = new Promise(resolve => setImmediate(resolve))
          .then(() => closed ? null : bindSession(undefined, ctx.request, { warm: true }))
          .catch(error => { logLifecycle('warm_bind_failed', {}, error); return null; })
          .then(session => {
            if (!session && sessionJob === warmJob) sessionJob = null;
            return session;
          });
        sessionJob = warmJob;
      } else logLifecycle('warm_bind_skipped', { reason: 'no_workspace' });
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
  closed = true;
  running?.close();
});
