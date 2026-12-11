import { setTimeout as delay } from 'node:timers/promises';
import { DAY, printingKey, readCachedCard, validId } from './cache_store.mjs';

import { USER_AGENT } from './version.mjs';

const api = 'https://api.scryfall.com';
const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
const front = name => name.split(' // ')[0].toLowerCase();
const image = uris => uris?.normal || uris?.large || uris?.small || uris?.border_crop || null;
const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const nonEmptyString = value => typeof value === 'string' && value.trim().length > 0;
const validOtherFaces = item => item.other_faces === undefined
  || (Array.isArray(item.other_faces) && item.other_faces.every(isRecord));

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const RETRY_MS = 10 * 60 * 1000;
const mtgchOrigin = 'https://mtgch.com';
const mtgchImages = 'https://images.mtgch.com';
const allowedOrigins = new Set(['https://cards.scryfall.io', mtgchImages]);

export function detectImageMime(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_IMAGE_BYTES) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  if (view.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (view.toString('latin1', 0, 4) === 'RIFF' && view.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function allowedImageUrl(source) {
  if (!URL.canParse(source)) return null;
  const url = new URL(source);
  return url.protocol === 'https:' && allowedOrigins.has(url.origin) && !url.username && !url.password ? url : null;
}

function allowedMtgchImage(uris) {
  if (Array.isArray(uris)) {
    for (const entry of uris) {
      const source = allowedMtgchImage(entry);
      if (source) return source;
    }
    return null;
  }
  const candidates = isRecord(uris) ? [uris.normal, uris.large, uris.small, uris.border_crop] : [uris];
  return candidates.find(source => typeof source === 'string' && allowedImageUrl(source)?.origin === mtgchImages) || null;
}

async function readImageBytes(response) {
  if (!response) return null;
  if (Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) {
    await response.body?.cancel();
    return null;
  }
  let bytes;
  if (response.body) {
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_IMAGE_BYTES) return null; // Leaving the iterator cancels the stream.
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks, size);
  } else {
    bytes = Buffer.from(await response.arrayBuffer());
  }
  return detectImageMime(bytes) ? bytes : null;
}

function mtgchFaces(item) {
  return [item, ...(Array.isArray(item.other_faces) ? item.other_faces.filter(isRecord) : [])]
    .sort((a, b) => (a.face_index ?? 0) - (b.face_index ?? 0));
}

function normalizeMtgchText(text, name) {
  const clean = text.replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
  return name ? clean.replaceAll('CARDNAME', () => name) : clean;
}

function mtgchPrinting(item, card) {
  if (typeof item?.oracle_id !== 'string' || item.oracle_id.toLowerCase() !== card.oracle_id.toLowerCase()) return null;
  const entries = mtgchFaces(item);
  const matched = card.faces.map((face, i) => entries.find(entry =>
    (entry.face_name || (entries.length === 1 && entry.name) || '').toLowerCase() === face.name.toLowerCase())
    || (entries.length === card.faces.length ? entries[i] : null));
  const sharedImage = !card.separate_images
    ? (allowedMtgchImage(item.zhs_image?.image_uris)
      || matched.map(m => allowedMtgchImage(m?.zhs_image?.image_uris)).find(Boolean)
      || entries.map(entry => allowedMtgchImage(entry?.zhs_image?.image_uris)).find(Boolean)
      || null)
    : null;
  const faceNames = matched.map(m => m?.zhs_oracle?.face_name || m?.zhs_card?.face_name
    || (matched.length === 1 && (m?.zhs_oracle?.name || m?.zhs_card?.name)) || '');
  const printed_name = item.zhs_oracle?.name || item.zhs_card?.name || faceNames.filter(Boolean).join(' // ');
  const card_faces = matched.map((m, i) => ({
    printed_name: faceNames[i],
    printed_type_line: m?.zhs_oracle?.type_line || m?.zhs_card?.type_line || '',
    printed_text: normalizeMtgchText(m?.zhs_oracle?.oracle_text || m?.zhs_card?.printed_text || '', faceNames[i] || printed_name),
    image_uris: { normal: card.separate_images ? allowedMtgchImage(m?.zhs_image?.image_uris) : sharedImage },
  }));
  if (!card_faces.some(f => f.printed_text || f.image_uris.normal)) return null;
  const aliases = [item.zhs_oracle?.name, item.zhs_card?.name,
    ...matched.flatMap(m => [m?.zhs_oracle?.face_name, m?.zhs_card?.face_name])].filter(Boolean);
  return { printed_name, card_faces, aliases, set: (item.set || '').toLowerCase(),
    set_name: item.set_translated_name || item.set_name || '', image_source: item.zhs_image?.source || '' };
}

function chineseRetryDue(record) {
  return Number.isFinite(record?.zhRetryAt) && Date.now() >= record.zhRetryAt;
}

const hasChineseText = print => nonEmptyString(print?.printed_name)
  || (Array.isArray(print?.card_faces) && print.card_faces.some(face => nonEmptyString(face?.printed_name)));

function applyChineseLookup(record, { zh, source, retry }) {
  // Preheated records contain the complete English aggregate, including face layout.
  const card = { ...record.card, has_zh_print: Boolean(zh), zh_source: source,
    zh_image_source: zh?.image_source || '', zh_print_set: zh?.set || '', zh_print_set_name: zh?.set_name || '' };
  delete card.zh_error;
  const sources = [];
  const aliases = Object.fromEntries((zh?.aliases || []).map(alias => [alias, card.en_name]));
  card.faces = card.faces.map((face, i) => {
    const z = zh?.card_faces?.[i] || (card.faces.length === 1 ? zh : null);
    sources.push(image(z?.image_uris) || image(zh?.image_uris));
    if (z?.printed_name) aliases[z.printed_name] = card.en_name;
    return { ...face, printed_name: z?.printed_name || '', printed_text: z?.printed_text || '',
      printed_type_line: z?.printed_type_line || '', image_url_zh: sources[i] ? imageRoute(card.id, i, 'zh') : null };
  });
  card.zh_name = zh?.printed_name || card.faces.map(f => f.printed_name).filter(Boolean).join(' // ');
  if (card.zh_name) aliases[card.zh_name] = card.en_name;
  const updated = { ...record, card, zhChecked: true, zhCheckedVersion: retry ? 1 : 2, images: { ...record.images, zh: sources } };
  if (retry) updated.zhRetryAt = Date.now() + RETRY_MS;
  else delete updated.zhRetryAt;
  return { updated, aliases };
}

const oracleQuery = ids => '(' + ids.map(id => 'oracleid:' + id).join(' OR ') + ') lang:zhs';
function* oracleBatches(ids) {
  let batch = [];
  for (const id of new Set(ids)) {
    if (!validId(id)) continue;
    if (batch.length === 16 || oracleQuery([...batch, id]).length > 900) {
      yield batch;
      batch = [];
    }
    batch.push(id);
  }
  if (batch.length) yield batch;
}

function isPoisonedShellCard(card) {
  return Boolean(card?.has_zh_print) && (card.zh_source === 'scryfall' || !card.zh_source)
    && !nonEmptyString(card.zh_name)
    && !(Array.isArray(card.faces) && card.faces.some(face => nonEmptyString(face?.printed_name)));
}

function retryAfterMs(value) {
  let seconds = 15;
  if (/^\d+$/.test(value)) seconds = Number(value);
  else if (value && /GMT$/i.test(value) && Number.isFinite(Date.parse(value))) seconds = (Date.parse(value) - Date.now()) / 1000;
  return Math.min(60, Math.max(1, seconds)) * 1000;
}

const slowPaths = new Set(['/cards/search', '/cards/named', '/cards/random', '/cards/collection']);
function isSlowScryfallPath(url) {
  return url.origin === api && slowPaths.has(url.pathname);
}

function scryfallRetryAfterMs(value) {
  let ms = 30000;
  if (/^\d+$/.test(value)) ms = Number(value) * 1000;
  else if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(value)) {
    const date = Date.parse(/GMT$/i.test(value) ? value : value + ' GMT');
    if (Number.isFinite(date)) ms = date - Date.now();
  }
  return Math.min(120000, Math.max(5000, ms));
}

function scryfallRateLimited() {
  return Object.assign(new Error('Scryfall 请求过于频繁，请稍后重试（HTTP 429）'), {
    status: 429, code: 'SCRYFALL_RATE_LIMITED',
  });
}

async function waitForInterval(lastStart, interval) {
  let remaining;
  while ((remaining = interval - (performance.now() - lastStart)) > 0) await delay(Math.ceil(remaining));
}

async function withImageSlot(pool, limit, signal, fn) {
  signal?.throwIfAborted();
  if (pool.active < limit) {
    pool.active++;
  } else {
    await new Promise((grant, reject) => {
      function onAbort() {
        const index = pool.waiters.indexOf(waiter);
        if (index < 0) return;
        pool.waiters.splice(index, 1);
        reject(signal.reason);
      }
      const waiter = { grant, signal, onAbort };
      pool.waiters.push(waiter);
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
    });
  }
  try {
    signal?.throwIfAborted();
    return await fn();
  } finally {
    const next = pool.waiters.shift();
    if (next) {
      next.signal?.removeEventListener('abort', next.onAbort);
      next.grant();
    } else {
      pool.active--;
    }
  }
}

// Match Python str.strip()/re \s, including NEL and the four ASCII separators.
const stripPrintingField = value => value.replace(/^[\p{White_Space}\x1c-\x1f]+|[\p{White_Space}\x1c-\x1f]+$/gu, '');

function collectorNumberCandidates(cn) {
  const stripped = cn.replace(/^0+(?=[1-9])/, '');
  return stripped && stripped !== cn ? [cn, stripped] : [cn];
}

export function printingFields(setCode, collectorNumber, language) {
  if ([setCode, collectorNumber, language].some(value => typeof value !== 'string')) return null;
  const set = stripPrintingField(setCode).toLowerCase();
  const cn = stripPrintingField(collectorNumber);
  const lang = stripPrintingField(language).toLowerCase();
  if (!/^[a-z0-9]{2,10}$/.test(set) || !cn || cn === '.' || cn === '..' || [...cn].length > 32 || /[\x00-\x1f\x7f\p{White_Space}/\\|]/u.test(cn)
      || !/^(?:[a-z]{2,3})?$/.test(lang)) return null;
  return { set, cn, lang };
}

function imageRoute(id, face, lang) {
  return '/api/image?' + new URLSearchParams({ id, face, lang });
}

function englishRecord(en) {
  const faces = en.card_faces || [en];
  const images = faces.map(f => image(f.image_uris) || image(en.image_uris));
  const card = {
    id: en.id, oracle_id: en.oracle_id, en_name: en.name, zh_name: '',
    has_zh_print: false, zh_print_set: '', zh_print_set_name: '',
    layout: en.layout, separate_images: faces.length > 1 && faces.every(f => image(f.image_uris)),
    mana_cost: en.mana_cost || faces[0].mana_cost || '', cmc: en.cmc ?? null, scryfall_uri: en.scryfall_uri || '',
    commander_legal: en.legalities?.commander || '', prices: en.prices || {}, is_game_changer: Boolean(en.game_changer),
    color_identity: Array.isArray(en.color_identity) ? [...'WUBRG'].filter(c => en.color_identity.includes(c)).join('') || 'C' : '',
    faces: faces.map((f, i) => ({
      name: f.name, cmc: f.cmc ?? null, printed_name: '', printed_type_line: '', printed_text: '',
      type_line: f.type_line || '', oracle_text: f.oracle_text || '', mana_cost: f.mana_cost || '',
      power: f.power ?? null, toughness: f.toughness ?? null, loyalty: f.loyalty ?? null,
      image_url_en: images[i] ? imageRoute(en.id, i, 'en') : null, image_url_zh: null,
    })),
  };
  return { savedAt: Date.now(), zhChecked: false, card, images: { en: images, zh: [] } };
}

export class ScryfallClient {
  constructor(store, { fetchImpl = globalThis.fetch, mtgchMinIntervalMs = 1050, mtgchMaxQueueWaitMs = 5000,
    scryfallIntervalMs = 100, scryfallSlowIntervalMs = 500, scryfallMaxImages = 6,
    mtgchDisabled = process.env.MTG_MTGCH_DISABLED === '1' } = {}) {
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.mtgchDisabled = mtgchDisabled;
    this.mtgchMinIntervalMs = mtgchMinIntervalMs;
    this.mtgchMaxQueueWaitMs = mtgchMaxQueueWaitMs;
    this.mtgchTurn = Promise.resolve();
    this.mtgchPending = 0;
    this.mtgchLastStart = -Infinity;
    this.mtgchCooldownUntil = 0;
    this.scryfallIntervalMs = scryfallIntervalMs;
    this.scryfallSlowIntervalMs = scryfallSlowIntervalMs;
    this.scryfallMaxImages = scryfallMaxImages;
    this.scryfallImages = { active: 0, waiters: [] };
    this.mtgchImages = { active: 0, waiters: [] };
    this.slowTurn = Promise.resolve();
    this.lastSlowStart = -Infinity;
    this.scryfallCooldownUntil = 0;
    this.turn = Promise.resolve();
    this.lastStart = -Infinity;
    this.catalog = store.readCatalog() || { names: [], savedAt: 0 };
    this.pending = new Map();
    this.chinesePrefetchTurn = Promise.resolve();
    this.chineseInFlight = new Set();
    this.batchZhsCache = new Map();
    this.cardOpSeq = 0;
    this.cardCommittedSeq = new Map();
    this.pendingPrintings = new Map();
    this.pendingRulings = new Map();
  }

  async request(url, options = {}) {
    options.signal?.throwIfAborted();
    if (Date.now() < this.scryfallCooldownUntil) throw scryfallRateLimited();
    const slow = isSlowScryfallPath(new URL(url));
    let response, cooldownError;
    const skip = () => {
      if (Date.now() < this.scryfallCooldownUntil) cooldownError = scryfallRateLimited();
      return options.signal?.aborted || cooldownError;
    };
    const enterTurn = () => {
      this.turn = this.turn.then(async () => {
        if (skip()) return;
        await waitForInterval(this.lastStart, this.scryfallIntervalMs);
        if (skip()) return;
        const init = { ...options, headers: { ...headers, ...options.headers },
          signal: options.signal || AbortSignal.timeout(12000), redirect: 'error' };
        this.lastStart = performance.now();
        if (slow) this.lastSlowStart = this.lastStart;
        // Start fetch here. Its result and any synchronous error belong to the caller.
        response = (async () => this.fetchImpl(url, init))();
      });
      return this.turn;
    };
    if (slow) {
      this.slowTurn = this.slowTurn.then(async () => {
        if (skip()) return;
        await waitForInterval(this.lastSlowStart, this.scryfallSlowIntervalMs);
        if (!skip()) await enterTurn();
      });
      await this.slowTurn;
    } else {
      await enterTurn();
    }
    if (!response) {
      options.signal?.throwIfAborted();
      throw cooldownError;
    }
    const result = await response;
    if (result.status === 429) {
      this.scryfallCooldownUntil = Math.max(this.scryfallCooldownUntil,
        Date.now() + scryfallRetryAfterMs(result.headers?.get?.('retry-after')));
      throw scryfallRateLimited();
    }
    if (result.status === 404) return null;
    if (!result.ok) throw new Error('Scryfall HTTP ' + result.status);
    return result;
  }

  async json(path, options) { return (await this.request(api + path, options))?.json() ?? null; }

  ensureCatalogNames() {
    if (Date.now() - this.catalog.savedAt <= 7 * DAY) return Promise.resolve(this.catalog.names);
    this.catalogJob ??= this.json('/catalog/card-names').then(data => {
      if (Array.isArray(data?.data) && data.data.length) {
        this.store.writeCatalog(data.data);
        this.catalog = { names: data.data, savedAt: Date.now() };
      }
    }).catch(() => {}).finally(() => { this.catalogJob = null; });
    return this.catalogJob.then(() => this.catalog.names);
  }

  async prefetchCollection(names) {
    const missing = [...new Set(names)].filter(name => {
      try { return !this.fresh(this.store.readCard(name)); }
      catch { return false; }
    });
    const batch = async group => {
      const result = await this.json('/cards/collection', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifiers: group.map(name => ({ name })) }),
      });
      for (const en of result?.data || []) {
        try {
          // A concurrent detail request may already have fetched the Chinese printing.
          if (!this.fresh(this.store.readCard(en.name))) this.store.writeCard(englishRecord(en));
        } catch { /* A cache failure for this card must not discard the rest of the response. */ }
      }
      return result?.data || [];
    };
    for (let i = 0; i < missing.length; i += 75) {
      const group = missing.slice(i, i + 75);
      const found = new Set((await batch(group)).map(en => front(en.name)));
      const retry = group.filter(name => name.includes(' // ') && !found.has(front(name)));
      if (retry.length) await batch(retry.map(name => name.split(' // ')[0]));
    }
  }

  fresh(record) { return record && Date.now() - record.savedAt <= 30 * DAY; }

  needsChinese(record, { requireOracleId = false } = {}) {
    if (!this.fresh(record) || (requireOracleId && !validId(record.card?.oracle_id))) return false;
    if (Number.isFinite(record.zhRetryAt) && record.zhRetryAt > Date.now()) return false;
    const upgrade = record.zhRetryAt == null && (record.zhCheckedVersion || 1) < 2
      && !this.mtgchDisabled && !record.card.has_zh_print;
    return !record.zhChecked || chineseRetryDue(record) || upgrade
      || (record.zhRetryAt == null && isPoisonedShellCard(record.card));
  }

  hasPendingCard(enName) {
    return [enName.toLowerCase(), front(enName)].some(key =>
      this.pending.has(key + ':false') || this.pending.has(key + ':true'));
  }

  backgroundRecord({ enName, savedAt }) {
    const current = this.store.readCard(enName);
    return current && current.savedAt === savedAt && !this.hasPendingCard(enName)
      && this.needsChinese(current, { requireOracleId: true }) ? current : null;
  }

  commitBackgroundChinese(item, opSeq, lookup) {
    const current = this.backgroundRecord(item);
    if (!current) return false;
    const { updated, aliases } = applyChineseLookup(current, lookup);
    return this.commitCard(updated, opSeq, { degraded: lookup.retry, aliases }) === updated.card;
  }

  prefetchChinese(names, options) {
    const run = async () => {
      const summary = { attempted: new Set(), resolved: new Set(), deferredByBudget: new Set(),
        yielded: new Set(), rateLimited: new Set(), failed: new Set() };
      try { await this.runChinesePrefetch(names, options, summary); }
      catch {
        // A local cache error can occur before a network batch starts.
        for (const name of names) {
          const key = name.toLowerCase();
          if (![summary.resolved, summary.yielded, summary.rateLimited, summary.deferredByBudget].some(set => set.has(key))) {
            summary.failed.add(key);
          }
        }
      }
      return summary;
    };
    this.chinesePrefetchTurn = this.chinesePrefetchTurn.then(run, run);
    return this.chinesePrefetchTurn;
  }

  async runChinesePrefetch(names, { maxBatchCards = 128, maxFallbackCards = 16 } = {}, summary) {
    const byOracle = new Map(), byName = new Map();
    const now = Date.now();
    for (const [oid, entry] of this.batchZhsCache) if (entry.until <= now) this.batchZhsCache.delete(oid);
    for (const name of new Set(names)) {
      let record;
      try { record = readCachedCard(this.store, name); }
      catch {
        summary.failed.add(name.toLowerCase());
        continue;
      }
      if (!this.needsChinese(record, { requireOracleId: true })) continue;
      const enName = record.card.en_name, oid = record.card.oracle_id.toLowerCase();
      const key = name.toLowerCase(), canonical = enName.toLowerCase();
      if (now < this.scryfallCooldownUntil) {
        summary.rateLimited.add(key);
        continue;
      }
      if (this.hasPendingCard(enName) || this.chineseInFlight.has(oid)) {
        summary.yielded.add(key);
        continue;
      }
      if (byName.has(canonical)) {
        byName.get(canonical).keys.add(key);
        continue;
      }
      if (byName.size >= maxBatchCards) break;
      const item = { enName, savedAt: record.savedAt, keys: new Set([key]) };
      byName.set(canonical, item);
      if (!byOracle.has(oid)) byOracle.set(oid, []);
      byOracle.get(oid).push(item);
    }

    const mark = (items, set) => {
      for (const item of items) for (const key of item.keys) set.add(key);
    };
    const unresolved = new Set(byOracle.keys());
    const markRateLimited = () => {
      for (const oid of unresolved) mark(byOracle.get(oid), summary.rateLimited);
      summary.deferredByBudget.clear();
    };
    const remember = (oid, state) => this.batchZhsCache.set(oid, { state, until: Date.now() + RETRY_MS });
    const commit = (oid, seq, lookup) => {
      for (const item of byOracle.get(oid)) {
        const saved = this.commitBackgroundChinese(item, seq, lookup);
        if (!saved) mark([item], summary.yielded);
        else if (!lookup.retry) mark([item], summary.resolved);
      }
      unresolved.delete(oid);
    };
    for (const oid of unresolved) this.chineseInFlight.add(oid);
    try {
      const missing = [...unresolved].filter(oid => !this.batchZhsCache.has(oid));
      for (const batch of oracleBatches(missing)) {
        if (Date.now() < this.scryfallCooldownUntil) {
          markRateLimited();
          return;
        }
        const params = new URLSearchParams({ q: oracleQuery(batch), unique: 'cards', order: 'released', dir: 'desc' });
        const seq = ++this.cardOpSeq;
        for (const oid of batch) mark(byOracle.get(oid), summary.attempted);
        try {
          const data = await this.json('/cards/search?' + params);
          if (data !== null && !Array.isArray(data?.data)) throw new Error('无法读取中文印刷列表');
          const seen = new Set();
          for (const print of data?.data || []) {
            const oid = typeof print?.oracle_id === 'string' && print.oracle_id.toLowerCase();
            if (print?.lang !== 'zhs' || !batch.includes(oid) || !unresolved.has(oid)) continue;
            seen.add(oid);
            if (hasChineseText(print)) {
              commit(oid, seq, { zh: print, source: 'scryfall', retry: false });
              this.batchZhsCache.delete(oid);
            } else remember(oid, 'shell');
          }
          if (!data?.has_more) for (const oid of batch) if (!seen.has(oid)) remember(oid, 'no_zhs');
        } catch (error) {
          if (error?.code === 'SCRYFALL_RATE_LIMITED') markRateLimited();
          else for (const oid of batch) if (unresolved.has(oid)) mark(byOracle.get(oid), summary.failed);
          return;
        }
      }

      const shell = oid => this.batchZhsCache.get(oid)?.state === 'shell';
      const fallback = [...unresolved].sort((a, b) => Number(shell(b)) - Number(shell(a)));
      const withinBudget = fallback.slice(0, maxFallbackCards);
      for (const oid of fallback.slice(maxFallbackCards)) mark(byOracle.get(oid), summary.deferredByBudget);
      for (const oid of withinBudget) {
        if (Date.now() < this.scryfallCooldownUntil) { markRateLimited(); break; }
        if (this.pending.size || (!this.mtgchDisabled && (this.mtgchPending || Date.now() < this.mtgchCooldownUntil))) {
          for (const remaining of withinBudget) if (unresolved.has(remaining)) mark(byOracle.get(remaining), summary.yielded);
          break;
        }
        const items = byOracle.get(oid);
        const current = items.map(item => this.backgroundRecord(item)).find(Boolean);
        if (!current) {
          mark(items, summary.yielded);
          unresolved.delete(oid);
          continue;
        }
        mark(items, summary.attempted);
        const seq = ++this.cardOpSeq;
        try {
          const lookup = await this.lookupChinese(current.card, {
            skipZhs: this.batchZhsCache.get(oid)?.state === 'no_zhs', stopOnMtgchRateLimit: true,
          });
          if (lookup.mtgchRateLimited) {
            for (const remaining of unresolved) mark(byOracle.get(remaining), summary.yielded);
            summary.deferredByBudget.clear();
            break;
          }
          if (lookup.rateLimited || Date.now() < this.scryfallCooldownUntil) { markRateLimited(); break; }
          commit(oid, seq, lookup);
          if (!lookup.retry) this.batchZhsCache.delete(oid);
        } catch (error) {
          if (error?.code === 'SCRYFALL_RATE_LIMITED') markRateLimited();
          else mark(items, summary.failed);
          break;
        }
      }
    } finally {
      for (const oid of byOracle.keys()) this.chineseInFlight.delete(oid);
    }
  }

  async prefetchCards(names, options) {
    await this.prefetchCollection(names);
    return this.prefetchChinese(names, options);
  }

  async getCardPrintings(name, { refresh = false } = {}) {
    try {
      const cached = !refresh && this.store.readPrintings(name);
      if (cached) return cached;
      const escaped = name.replace(/["\\]/g, '\\$&');
      const params = new URLSearchParams({ q: '!"' + escaped + '"', unique: 'prints',
        include_multilingual: 'true', order: 'released', dir: 'desc' });
      const byPrinting = new Map();
      let hasMore = false;
      for (let page = 1; page <= 3; page++) {
        if (page > 1) params.set('page', page);
        const list = await this.json('/cards/search?' + params);
        if (!Array.isArray(list?.data)) throw new Error('找不到此牌的印刷版本');
        for (const card of list.data) {
          const key = JSON.stringify([card.set, card.collector_number]);
          const item = byPrinting.get(key) || { set_code: card.set, set_name: card.set_name,
            collector_number: card.collector_number, released_at: card.released_at, rarity: card.rarity,
            finishes: [], langs: [], scryfall_id: card.id };
          item.finishes = [...new Set([...item.finishes, ...(card.finishes || [])])];
          if (card.lang && !item.langs.includes(card.lang)) item.langs.push(card.lang);
          item.langs.sort();
          byPrinting.set(key, item);
        }
        hasMore = Boolean(list.has_more);
        if (!hasMore) break;
      }
      const result = { printings: [...byPrinting.values()], truncated: hasMore };
      this.store.writePrintings(name, result);
      return result;
    } catch (error) { return { printings: [], truncated: false, error: error.message }; }
  }

  async getCardRulings(id, { refresh = false } = {}) {
    if (this.pendingRulings.has(id)) return this.pendingRulings.get(id);
    const cached = this.store.readRulings(id);
    if (!refresh && this.fresh(cached)) return cached.rulings;
    const request = this.fetchRulings(id).catch(error => {
      if (cached) return cached.rulings;
      throw error;
    }).finally(() => this.pendingRulings.delete(id));
    this.pendingRulings.set(id, request);
    return request;
  }

  async fetchRulings(id) {
    const path = '/cards/' + id + '/rulings';
    const rulings = [];
    for (let page = 1; ; page++) {
      const list = await this.json(page === 1 ? path : path + '?page=' + page);
      if (!Array.isArray(list?.data)) throw new Error('无法读取 Scryfall 裁定列表');
      for (const { source, published_at, comment } of list.data) {
        rulings.push({ source, published_at, comment });
      }
      if (!list.has_more) break;
    }
    rulings.sort((a, b) => b.published_at.localeCompare(a.published_at));
    this.store.writeRulings(id, rulings);
    return rulings;
  }

  async mtgchRequest(path, params, signal) {
    const wait = this.mtgchMaxQueueWaitMs;
    if (this.mtgchDisabled) return { outcome: 'unavailable' };
    if (Date.now() < this.mtgchCooldownUntil) return { outcome: 'unavailable', rateLimited: true };
    if (this.mtgchPending * this.mtgchMinIntervalMs > wait) return { outcome: 'unavailable' };
    const deadline = performance.now() + wait;
    this.mtgchPending++;
    let expired = false;
    let timer;
    const job = this.mtgchTurn.then(async () => {
      if (expired) return { outcome: 'unavailable' };
      if (Date.now() < this.mtgchCooldownUntil) return { outcome: 'unavailable', rateLimited: true };
      const interval = this.mtgchMinIntervalMs - (performance.now() - this.mtgchLastStart);
      if (interval > 0 && performance.now() + interval > deadline) return { outcome: 'unavailable' };
      if (interval > 0) await delay(Math.ceil(interval));
      if (expired || signal?.aborted) return { outcome: 'unavailable' };
      clearTimeout(timer);
      this.mtgchLastStart = performance.now();
      const timeout = AbortSignal.timeout(10000);
      const response = await this.fetchImpl(mtgchOrigin + '/api/v2/' + path + '?' + new URLSearchParams(params), {
        redirect: 'error', headers, signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      if (response.status === 404) return { outcome: 'miss' };
      if (response.status === 429) {
        this.mtgchCooldownUntil = Date.now() + retryAfterMs(response.headers.get('retry-after'));
        return { outcome: 'unavailable', rateLimited: true };
      }
      if (!response.ok) return { outcome: 'unavailable' };
      const data = await response.json();
      if (!isRecord(data)) return { outcome: 'unavailable' };
      const valid = path === 'result'
        ? Array.isArray(data.items) && data.items.every(item => isRecord(item) && nonEmptyString(item.oracle_id) && validOtherFaces(item))
        : nonEmptyString(data.name) && nonEmptyString(data.set) && nonEmptyString(data.collector_number) && validOtherFaces(data);
      return valid ? { outcome: 'hit', data } : { outcome: 'unavailable' };
    }).catch(() => ({ outcome: 'unavailable' })).finally(() => {
      clearTimeout(timer);
      this.mtgchPending--;
    });
    this.mtgchTurn = job;
    return Promise.race([job, new Promise(resolve => {
      timer = setTimeout(() => { expired = true; resolve({ outcome: 'unavailable' }); }, wait);
    })]);
  }

  async chinese(oracle, lang) {
    const params = new URLSearchParams({ q: 'oracleid:' + oracle + ' lang:' + lang, unique: 'prints', order: 'released', dir: 'desc' });
    const response = await this.request(api + '/cards/search?' + params);
    if (!response) return null;
    const data = await response.json();
    if (!Array.isArray(data?.data)) throw new Error('无法读取中文印刷列表');
    // 带 lang 的印次不一定真有中文文本：Scryfall 里存在 printed_name 为空的空壳印次
    // （例如 Dragon Tempest 的 pl24、Talisman of Impulse 的 mrd）。取 data[0] 会把
    // 「有中文印次」误当成「有中文」，得到空牌名，而且不再回落到 mtgch。
    // 双面牌的顶层 printed_name 是空的、中文名在 card_faces 里，两面都要看，
    // 否则会把合法的双面中文印次也判成空壳。列表按 released 降序，
    // find 取到的第一条带中文名的就是最新的有效印次；全为空则回落到下一来源。
    return data.data.find(hasChineseText) || null;
  }

  async lookupChinese(card, { skipZhs = false, stopOnMtgchRateLimit = false } = {}) {
    const simplified = !skipZhs && await this.chinese(card.oracle_id, 'zhs');
    if (simplified) return { zh: simplified, source: 'scryfall' };
    const result = validId(card.oracle_id) ? await this.mtgchRequest('result', {
      q: 'oracle_id:' + card.oracle_id, unique: 'oracle_id', prefer: 'chinese,newest', page_size: '1',
    }) : { outcome: 'miss' };
    if (stopOnMtgchRateLimit && result.rateLimited) {
      return { zh: null, source: '', retry: true, mtgchRateLimited: true };
    }
    const zh = result.outcome === 'hit' && mtgchPrinting(result.data?.items?.[0], card);
    if (zh) return { zh, source: 'mtgch' };
    try {
      const traditional = await this.chinese(card.oracle_id, 'zht');
      const retry = result.outcome === 'unavailable' && !(this.mtgchDisabled && traditional);
      return { zh: traditional, source: traditional ? 'scryfall' : '', retry };
    } catch (error) {
      return { zh: null, source: '', retry: true, rateLimited: error?.code === 'SCRYFALL_RATE_LIMITED' };
    }
  }

  getCardDetails(name, { refresh = false } = {}) {
    const key = name.toLowerCase() + ':' + refresh;
    if (!this.pending.has(key)) this.pending.set(key, this.loadCard(name, refresh).finally(() => this.pending.delete(key)));
    return this.pending.get(key);
  }

  commitCard(entry, opSeq, { degraded = false, aliases } = {}) {
    const name = entry.card.en_name;
    const canonical = name.toLowerCase();
    const current = this.store.readCard(name);
    if (opSeq < (this.cardCommittedSeq.get(canonical) || 0)) return current?.card || entry.card;
    if (degraded && current?.zhChecked && !current.zhRetryAt && (current.zhCheckedVersion || 1) >= 2
        && this.fresh(current) && !isPoisonedShellCard(current.card))
      return current.card;
    if (aliases) this.store.addAliases(aliases);
    this.store.writeCard(entry);
    this.cardCommittedSeq.set(canonical, opSeq);
    return entry.card;
  }

  async loadCard(name, refresh) {
    const opSeq = ++this.cardOpSeq;
    let old = this.store.readCard(name);
    if (!old) {
      this.store.scanCards();
      old = readCachedCard(this.store, name);
    }
    let record = old;
    if (!refresh && old?.zhRetryAt > Date.now()) return old.card;
    try {
      if (refresh || !this.fresh(old)) {
        const named = mode => this.json('/cards/named?' + new URLSearchParams({ [mode]: name }));
        const en = await named('exact') || await named('fuzzy');
        if (!en) throw new Error('Scryfall 未找到此牌');
        record = englishRecord(en);
      }
      if (!this.needsChinese(record)) return record.card;
      let lookup;
      try { lookup = await this.lookupChinese(record.card); }
      catch {
        const fallback = old || record;
        const card = { ...fallback.card, zh_error: '中文印刷查询暂不可用' };
        return this.commitCard({ ...fallback, card, zhChecked: false, zhCheckedVersion: 1, zhRetryAt: Date.now() + RETRY_MS },
          opSeq, { degraded: true });
      }
      const { updated, aliases } = applyChineseLookup(record, lookup);
      return this.commitCard(updated, opSeq, { degraded: lookup.retry, aliases });
    } catch (error) {
      if (old?.zhChecked) return old.card;
      if (!record) throw error;
      const card = this.commitCard(record, opSeq, { degraded: true });
      return card === record.card ? { ...card, zh_error: '中文印刷查询暂不可用' } : card;
    }
  }

  async loadPrinting(key, set, cn, lang) {
    const deferChinese = () => {
      const previous = this.store.readPrinting(key);
      const record = previous?.status === 'ok' ? previous : { status: 'unavailable' };
      return this.store.writePrinting(key, { ...record, savedAt: Date.now(),
        zhPrintingVersion: 1, zhRetryAt: Date.now() + RETRY_MS });
    };
    let anyRetry = false;
    for (const candidate of collectorNumberCandidates(cn)) {
      const path = api + '/cards/' + [set, candidate].map(encodeURIComponent).join('/');
      let localized, retry = false;
      if (lang) {
        try {
          const response = await this.request(path + '/' + encodeURIComponent(lang));
          if (response) localized = await response.json();
        } catch (error) {
          if (lang !== 'zhs') throw error;
          if (error.code === 'SCRYFALL_RATE_LIMITED') return deferChinese();
          retry = true;
        }
      }
      if (lang === 'zhs' && !localized && !retry) {
        const result = await this.mtgchRequest('card', { set, collector_number: candidate });
        retry = result.outcome === 'unavailable';
        const data = result.data;
        if (result.outcome === 'hit' && data.set.toLowerCase() === set && data.collector_number === candidate) {
          const faces = mtgchFaces(data);
          const images = faces.map(f => allowedMtgchImage(f.zhs_image?.image_uris));
          if (images.some(Boolean)) {
            const sharedLayout = data.separate_images === false || ['split', 'adventure', 'flip', 'room'].includes(data.layout);
            if (sharedLayout) {
              const shared = images[0] || images.find(Boolean);
              images.fill(shared);
            }
            return this.store.writePrinting(key, { savedAt: Date.now(), status: 'ok', id: data.scryfall_id || '',
              en_name: data.name, set_code: set, collector_number: cn, lang, resolved_lang: 'zhs',
              zhPrintingVersion: 2, images, separate_images: !sharedLayout && Boolean(images[1] && images[0] !== images[1]) });
          }
        }
      }
      let data = localized;
      if (!data) {
        try {
          const response = await this.request(path);
          if (response) data = await response.json();
        } catch (error) {
          if (lang !== 'zhs') throw error;
          return deferChinese();
        }
      }
      if (data) {
        const record = { savedAt: Date.now(), status: 'ok' };
        if (lang === 'zhs') {
          record.zhPrintingVersion = retry ? 1 : 2;
          if (retry) record.zhRetryAt = Date.now() + RETRY_MS;
        }
        const faces = data.card_faces || [data];
        Object.assign(record, { id: data.id, en_name: data.name, set_code: set,
          collector_number: cn, lang, resolved_lang: data.lang || 'en',
          images: faces.map(f => image(f.image_uris) || image(data.image_uris)),
          separate_images: faces.length > 1 && faces.every(f => image(f.image_uris)) });
        return this.store.writePrinting(key, record);
      }
      anyRetry ||= retry;
    }
    const record = { savedAt: Date.now(), status: 'not_found', cnFallbackVersion: 1 };
    if (lang === 'zhs') {
      record.zhPrintingVersion = anyRetry ? 1 : 2;
      if (anyRetry) record.zhRetryAt = Date.now() + RETRY_MS;
    }
    return this.store.writePrinting(key, record);
  }

  async downloadImage(url, signal) {
    const timeout = AbortSignal.timeout(12000);
    signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const mtgch = url.origin === mtgchImages;
    const pool = mtgch ? this.mtgchImages : this.scryfallImages;
    return withImageSlot(pool, mtgch ? 4 : this.scryfallMaxImages, signal, async () => {
      const response = await this.fetchImpl(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'error', signal });
      if (!response.ok) {
        try { await response.body?.cancel?.(); } catch { /* Preserve the HTTP status if the stream already failed. */ }
        if (!mtgch && response.status !== 404) throw new Error('Scryfall HTTP ' + response.status);
        return null;
      }
      return readImageBytes(response);
    });
  }

  async getPrintingImage(setCode, collectorNumber, lang, face = 0, { expectedName = '', signal } = {}) {
    const fields = printingFields(setCode, collectorNumber, lang);
    if (!fields || ![0, 1].includes(face)) return null;
    const { set, cn } = fields;
    lang = fields.lang;
    signal?.throwIfAborted();
    const key = printingKey(set, cn, lang);
    let record = this.store.readPrinting(key);
    const ttl = record?.status === 'not_found' ? DAY : 30 * DAY;
    const upgrade = lang === 'zhs' && record?.status === 'ok' && record.zhRetryAt == null
      && !this.mtgchDisabled && (record.zhPrintingVersion || 1) < 2 && record.resolved_lang !== 'zhs';
    const legacyNotFound = record?.status === 'not_found' && collectorNumberCandidates(cn).length > 1
      && (record.cnFallbackVersion || 0) < 1;
    if (!record || Date.now() - record.savedAt >= ttl || chineseRetryDue(record) || upgrade || legacyNotFound) {
      // Metadata is shared across faces and callers. Each image download keeps its own signal.
      if (!this.pendingPrintings.has(key)) {
        this.pendingPrintings.set(key, this.loadPrinting(key, set, cn, lang)
          .finally(() => this.pendingPrintings.delete(key)));
      }
      record = await this.pendingPrintings.get(key);
    }
    signal?.throwIfAborted();
    if (record.status !== 'ok') return null;
    if (expectedName && front(record.en_name) !== front(expectedName)) return null;
    const source = record.images[face];
    const url = allowedImageUrl(source);
    if (!url) return null;
    const file = 'print_' + key + '_' + face + '.jpg';
    let bytes = this.store.readImage(file);
    if (!detectImageMime(bytes)) {
      bytes = await this.downloadImage(url, signal);
      if (!bytes) return null;
      if (source !== this.store.readPrinting(key)?.images?.[face]) return null;
      this.store.writeImage(file, bytes);
    }
    const resolvedLang = record.resolved_lang;
    return { bytes, resolvedLang, fallback: Boolean(lang && resolvedLang && lang !== resolvedLang) };
  }

  async getCardImage(id, face, lang, signal) {
    const source = this.store.imageSource(id, face, lang);
    const url = allowedImageUrl(source);
    if (!url) return null;
    const key = id + '_' + face + '_' + lang + '.jpg';
    const cached = this.store.readImage(key);
    if (detectImageMime(cached)) return cached;
    const bytes = await this.downloadImage(url, signal);
    if (!bytes) return null;
    if (source !== this.store.imageSource(id, face, lang)) return null;
    this.store.writeImage(key, bytes);
    return bytes;
  }

  async autocomplete(q) {
    const data = await this.json('/cards/autocomplete?' + new URLSearchParams({ q }));
    return (data?.data || []).map(en_name => ({ en_name, zh_name: '', color_identity: '', source: 'scryfall' }));
  }
}
