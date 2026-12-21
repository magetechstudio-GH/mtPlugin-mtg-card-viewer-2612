import { setTimeout as delay } from 'node:timers/promises';
import { canonicalReversibleName, DAY, imageKey, isReversibleDuplicateName, printingKey, readCachedCard, symbolKey, validId } from './cache_store.mjs';

import { USER_AGENT } from './version.mjs';

const api = 'https://api.scryfall.com';
const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
const front = name => name.split(' // ')[0].toLowerCase();
const image = uris => uris?.normal || uris?.large || uris?.small || uris?.border_crop || null;
const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const nonEmptyString = value => typeof value === 'string' && value.trim().length > 0;
const WUBRG = ['W', 'U', 'B', 'R', 'G'];
const WUBRG_SET = new Set(WUBRG);

export function sanitizeSearchName(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || [...cleaned].length > 200) return '';
  return cleaned;
}

export function normalizeColorIdentity(raw) {
  if (Array.isArray(raw)) {
    if (!raw.length) return 'C';
    const colors = new Set();
    for (const item of raw) {
      if (typeof item !== 'string') return '';
      const up = item.trim().toUpperCase();
      if (!WUBRG_SET.has(up)) return '';
      colors.add(up);
    }
    return WUBRG.filter(c => colors.has(c)).join('');
  }
  if (typeof raw === 'string') {
    const up = raw.trim().toUpperCase();
    if (!up) return '';
    if (up === 'C') return 'C';
    if (!/^[WUBRG]+$/.test(up)) return '';
    const colors = new Set(up);
    return WUBRG.filter(c => colors.has(c)).join('');
  }
  return '';
}
const validOtherFaces = item => item.other_faces === undefined
  || (Array.isArray(item.other_faces) && item.other_faces.every(isRecord));

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const RETRY_MS = 10 * 60 * 1000;
const CHINESE_UNAVAILABLE = '中文印刷查询暂不可用';
const mtgchOrigin = 'https://mtgch.com';
const mtgchImages = 'https://images.mtgch.com';
const allowedOrigins = new Set(['https://cards.scryfall.io', mtgchImages]);

export const MAX_SYMBOL_BYTES = 128 * 1024;
const SYMBOL_RETRY_MS = 5 * 60 * 1000;
const ALLOWED_SVG_TAGS = new Set(['svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'polygon', 'polyline',
  'line', 'defs', 'linearGradient', 'radialGradient', 'stop', 'clipPath']);
const ALLOWED_SVG_ATTRS = new Set(['xmlns', 'viewBox', 'width', 'height', 'id', 'd', 'cx', 'cy', 'r',
  'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'points', 'fill', 'fill-rule', 'fill-opacity', 'stroke',
  'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-opacity', 'opacity',
  'transform', 'clip-rule', 'offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform']);

export function normalizeSymbol(raw) {
  if (typeof raw !== 'string') return null;
  let code = raw.trim();
  if (code.startsWith('{') && code.endsWith('}')) code = code.slice(1, -1).trim();
  return /^[A-Za-z0-9/½∞]{1,16}$/.test(code) ? '{' + code.toUpperCase() + '}' : null;
}

export function allowedSymbolUrl(source) {
  if (typeof source !== 'string' || source.includes('?') || source.includes('#') || !URL.canParse(source)) return null;
  const url = new URL(source);
  return url.protocol === 'https:' && url.origin === 'https://svgs.scryfall.io' && !url.username && !url.password
    && !url.search && !url.hash && /^\/card-symbols\/[A-Za-z0-9._-]+\.svg$/.test(url.pathname) ? url : null;
}

// Sticky matches consume every character. Only static geometry, without text or entity expansion.
export function validateSvgBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_SYMBOL_BYTES || bytes.includes(0)) return false;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return false; }
  if (text.includes('<!') || text.includes('<?') || /(?![ \t\r\n])[\p{White_Space}\uFEFF]/u.test(text)) return false;
  const tag = /[ \t\r\n]*<(\/?)([a-zA-Z]+)(?=[ \t\r\n/>])/y;
  const attribute = /[ \t\r\n]+([a-zA-Z0-9-]+)[ \t\r\n]*=[ \t\r\n]*(?:"([^"]*)"|'([^']*)')/y;
  const end = /[ \t\r\n]*(\/?)>/y;
  const stack = [];
  let cursor = 0;
  while (cursor < text.length) {
    tag.lastIndex = cursor;
    const match = tag.exec(text);
    if (!match) return cursor > 0 && !stack.length && /^[ \t\r\n]*$/.test(text.slice(cursor));
    if (!ALLOWED_SVG_TAGS.has(match[2])) return false;
    const [, closing, name] = match;
    if (closing) {
      end.lastIndex = tag.lastIndex;
      const close = end.exec(text);
      if (!close || close[1] || stack.pop() !== name) return false;
      cursor = end.lastIndex;
      continue;
    }
    if (!stack.length && (cursor !== 0 || name !== 'svg')) return false;
    const attrs = new Map();
    cursor = tag.lastIndex;
    while (true) {
      attribute.lastIndex = cursor;
      const attr = attribute.exec(text);
      if (!attr) break;
      const key = attr[1], value = attr[2] ?? attr[3];
      if (!ALLOWED_SVG_ATTRS.has(key) || attrs.has(key)
          || /[&<>\x00-\x1f\x7f]|url[ \t\r\n]*\(|javascript:|vbscript:|data:/i.test(value)) return false;
      attrs.set(key, value);
      cursor = attribute.lastIndex;
    }
    if (!stack.length && (attrs.get('xmlns') !== 'http://www.w3.org/2000/svg'
        || !/[^ \t\r\n]/.test(attrs.get('viewBox') || ''))) return false;
    end.lastIndex = cursor;
    const finish = end.exec(text);
    if (!finish) return false;
    if (!finish[1]) stack.push(name);
    cursor = end.lastIndex;
  }
  return cursor > 0 && stack.length === 0;
}

function validSymbologyMap(raw) {
  return Object.fromEntries(Object.entries(raw || {}).filter(([key, url]) =>
    normalizeSymbol(key) === key && allowedSymbolUrl(url)));
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, cancelled]).finally(() => signal.removeEventListener('abort', onAbort));
}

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

async function readLimitedBytes(response, limit) {
  if (!response) return null;
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    return null;
  }
  let bytes;
  if (response.body) {
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > limit) return null; // Leaving the iterator cancels the stream.
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks, size);
  } else {
    bytes = Buffer.from(await response.arrayBuffer());
  }
  return bytes.length <= limit ? bytes : null;
}

async function readImageBytes(response) {
  const bytes = await readLimitedBytes(response, MAX_IMAGE_BYTES);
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
  if (!validId(card?.oracle_id) || typeof item?.oracle_id !== 'string' || item.oracle_id.toLowerCase() !== card.oracle_id.toLowerCase()) return null;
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
  const isFlavorPrint = nonEmptyString(item.flavor_name) || entries.some(entry => nonEmptyString(entry?.flavor_name));
  const aliases = isFlavorPrint
    ? [item.zhs_oracle?.name, ...matched.map(m => m?.zhs_oracle?.face_name)].filter(Boolean)
    : [item.zhs_oracle?.name, item.zhs_card?.name,
       ...matched.flatMap(m => [m?.zhs_oracle?.face_name, m?.zhs_card?.face_name])].filter(Boolean);
  return { lang: 'zhs', printed_name, card_faces, aliases,
    skipFaceAliases: isFlavorPrint, flavor_only: isFlavorPrint && !aliases.length, set: (item.set || '').toLowerCase(),
    set_name: item.set_translated_name || item.set_name || '', image_source: item.zhs_image?.source || '' };
}

const hasChineseText = print => nonEmptyString(print?.printed_name)
  || (Array.isArray(print?.card_faces) && print.card_faces.some(face => nonEmptyString(face?.printed_name)));

const hasFlavorName = print => nonEmptyString(print?.flavor_name)
  || (Array.isArray(print?.card_faces) && print.card_faces.some(face => nonEmptyString(face?.flavor_name)));
const hasUnverifiedIdentity = print => Boolean(
  print?.id || print?.name || print?.scryfall_uri || print?.object
  || (Array.isArray(print?.card_faces) && print.card_faces.some(face => face?.name))
);

function applyChineseLookup(record, { zh, source, retry }) {
  // Preheated records contain the complete English aggregate, including face layout.
  const zhLang = zh?.lang === 'zht' ? 'zht' : (zh?.lang === 'zhs' || source === 'mtgch') ? 'zhs' : '';
  const card = { ...record.card, has_zh_print: Boolean(zh), zh_source: source, zh_print_lang: zh ? zhLang : '',
    zh_image_source: zh?.image_source || '', zh_print_set: zh?.set || '', zh_print_set_name: zh?.set_name || '' };
  delete card.zh_error;
  const sources = [];
  const suppressAutoAliases = Boolean(zh?.flavor_only || zh?.skipFaceAliases || (source === 'scryfall' && hasFlavorName(zh)));
  const aliases = new Set(zh?.flavor_only ? [] : (zh?.aliases || []));
  card.faces = card.faces.map((face, i) => {
    const z = zh?.card_faces?.[i] || (card.faces.length === 1 ||
      (card.layout === 'reversible_card' && !zh?.card_faces) ? zh : null);
    sources.push(image(z?.image_uris) || image(zh?.image_uris));
    if (!suppressAutoAliases && z?.printed_name) aliases.add(z.printed_name);
    return { ...face, printed_name: z?.printed_name || '', printed_text: z?.printed_text || '',
      printed_type_line: z?.printed_type_line || '', image_url_zh: sources[i] ? imageRoute(card.id, i, 'zh') : null };
  });
  card.zh_name = zh?.printed_name || card.faces.map(f => f.printed_name).filter(Boolean).join(' // ');
  if (!suppressAutoAliases && card.zh_name) aliases.add(card.zh_name);
  if (suppressAutoAliases && !aliases.size) card.zh_name_is_flavor = true;
  else delete card.zh_name_is_flavor;
  const checkedAt = Date.now();
  const state = retry ? { status: 'unavailable', source, checkedAt, retryAt: checkedAt + RETRY_MS }
    : { status: zh ? 'found' : 'none', source, checkedAt };
  return { ...record, card, zh: state, aliases: [...aliases], images: { ...record.images, zh: sources } };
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

export function inspectCardOracleId(raw) {
  if (!raw || typeof raw !== 'object') return { status: 'missing', id: '' };
  const top = raw.oracle_id;
  if (top != null && !validId(top)) return { status: 'invalid', id: '' };
  const ids = new Map();
  if (top != null) ids.set(top.toLowerCase(), top);
  for (const face of Array.isArray(raw.card_faces) ? raw.card_faces : []) {
    const id = face?.oracle_id;
    if (id == null) continue;
    if (!validId(id)) return { status: 'invalid', id: '' };
    if (!ids.has(id.toLowerCase())) ids.set(id.toLowerCase(), id);
  }
  if (ids.size === 1) return { status: 'valid', id: ids.values().next().value };
  if (ids.size > 1) return { status: 'conflict', id: '' };
  return { status: top === null ? 'invalid' : 'missing', id: '' };
}

export function cardOracleId(raw) {
  return inspectCardOracleId(raw).id;
}

function englishRecord(en) {
  const faces = en.card_faces || [en];
  const images = faces.map(f => image(f.image_uris) || image(en.image_uris));
  const card = {
    id: en.id, oracle_id: cardOracleId(en) || undefined, en_name: canonicalReversibleName(en.name), zh_name: '', zh_print_lang: '',
    has_zh_print: false, zh_print_set: '', zh_print_set_name: '',
    layout: en.layout, separate_images: faces.length > 1 && faces.every(f => image(f.image_uris)),
    mana_cost: en.mana_cost || faces[0].mana_cost || '', cmc: en.cmc ?? faces[0]?.cmc ?? null, scryfall_uri: en.scryfall_uri || '',
    commander_legal: en.legalities?.commander || '', prices: en.prices || {}, is_game_changer: Boolean(en.game_changer),
    color_identity: Array.isArray(en.color_identity) ? [...'WUBRG'].filter(c => en.color_identity.includes(c)).join('') || 'C' : '',
    faces: faces.map((f, i) => ({
      name: f.name, cmc: f.cmc ?? null, printed_name: '', printed_type_line: '', printed_text: '',
      type_line: f.type_line || '', oracle_text: f.oracle_text || '', mana_cost: f.mana_cost || '',
      power: f.power ?? null, toughness: f.toughness ?? null, loyalty: f.loyalty ?? null,
      image_url_en: images[i] ? imageRoute(en.id, i, 'en') : null, image_url_zh: null,
    })),
  };
  return { savedAt: Date.now(), zh: { status: 'unavailable', source: '', checkedAt: null },
    card, images: { en: images, zh: [] } };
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
    this.scryfallSymbols = { active: 0, waiters: [] };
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
    this.symbology = store.readSymbology() || { symbols: {}, savedAt: 0 };
    this.symbologyJob = null;
    this.symbologyRetryAt = 0;
    this.symbologyTimeoutError = null;
    this.pendingSymbols = new Map();
    this.symbolCooldownUntil = new Map();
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
        response.catch(() => {});
      });
      return this.turn;
    };
    if (slow) {
      this.slowTurn = this.slowTurn.then(async () => {
        if (skip()) return;
        await waitForInterval(this.lastSlowStart, this.scryfallSlowIntervalMs);
        if (!skip()) await enterTurn();
      });
      await raceWithSignal(this.slowTurn, options.signal);
    } else {
      await raceWithSignal(enterTurn(), options.signal);
    }
    if (!response) {
      options.signal?.throwIfAborted();
      throw cooldownError;
    }
    const result = await raceWithSignal(response, options.signal);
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

  async ensureSymbology(options) {
    return (await this.symbologyResult(options)).symbols;
  }

  async symbologyResult({ signal, force = false } = {}) {
    signal?.throwIfAborted();
    const previous = validSymbologyMap(this.symbology.symbols);
    if (!force && Date.now() < this.scryfallCooldownUntil) {
      return { symbols: previous, timedOutError: null, rateLimited: true };
    }
    if (!force && Date.now() < this.symbologyRetryAt) {
      return { symbols: previous, timedOutError: this.symbologyTimeoutError };
    }
    if (!force && Object.keys(previous).length && this.symbology.savedAt > 0 && Date.now() - this.symbology.savedAt <= 30 * DAY) {
      return { symbols: previous, timedOutError: null };
    }
    this.symbologyJob ??= this.refreshSymbology(previous).finally(() => { this.symbologyJob = null; });
    return raceWithSignal(this.symbologyJob, signal);
  }

  async refreshSymbology(previous) {
    const symTimeout = AbortSignal.timeout(12000);
    try {
      // End the wait even if the API queue has not yet reached this request.
      const data = await raceWithSignal(this.json('/symbology', { signal: symTimeout }), symTimeout);
      symTimeout.throwIfAborted();
      const symbols = {};
      for (const item of Array.isArray(data?.data) ? data.data : []) {
        const code = normalizeSymbol(item?.symbol);
        const url = allowedSymbolUrl(item?.svg_uri);
        if (code && url) symbols[code] = url.href;
      }
      if (!Object.keys(symbols).length) throw new Error('符号词典为空');
      this.store.writeSymbology(symbols);
      this.symbology = { symbols, savedAt: Date.now() };
      this.symbologyRetryAt = 0;
      this.symbologyTimeoutError = null;
      return { symbols, timedOutError: null };
    } catch (error) {
      if (error?.code === 'SCRYFALL_RATE_LIMITED') {
        return { symbols: previous, timedOutError: null, rateLimited: true };
      }
      const timedOutError = symTimeout.aborted ? symTimeout.reason : error?.name === 'TimeoutError' ? error : null;
      this.symbologyRetryAt = Date.now() + SYMBOL_RETRY_MS;
      this.symbologyTimeoutError = timedOutError;
      return { symbols: previous, timedOutError };
    }
  }

  async getSymbolSvg(rawCode, { signal, refresh = false } = {}) {
    const canonical = normalizeSymbol(rawCode);
    if (!canonical) return null;
    signal?.throwIfAborted();
    const key = symbolKey(canonical);
    if (!refresh) {
      const cached = this.store.readSymbol(key);
      if (validateSvgBytes(cached)) return cached;
      if (Date.now() < (this.symbolCooldownUntil.get(key) || 0)) return null;
    } else this.symbolCooldownUntil.delete(key);

    let job = this.pendingSymbols.get(key);
    if (!job) {
      job = this.downloadSymbol(canonical, key, refresh).finally(() => this.pendingSymbols.delete(key));
      this.pendingSymbols.set(key, job);
    }
    return raceWithSignal(job, signal);
  }

  async downloadSymbol(canonical, key, refresh) {
    // Arm the dictionary deadline first so a queued request expires before its first waiter.
    const dictionary = this.symbologyResult({ force: refresh });
    const jobTimeout = AbortSignal.timeout(12000);
    const fail = () => {
      this.symbolCooldownUntil.set(key, Date.now() + SYMBOL_RETRY_MS);
      return null;
    };
    try {
      const { symbols, timedOutError, rateLimited } = await raceWithSignal(dictionary, jobTimeout);
      const url = allowedSymbolUrl(symbols[canonical]);
      if (!url && timedOutError) throw timedOutError;
      if (!url && rateLimited) return null;
      if (!url) return fail();
      if (Date.now() < this.scryfallCooldownUntil) return null;
      const bytes = await withImageSlot(this.scryfallSymbols, this.scryfallMaxImages, jobTimeout, async () => {
        if (Date.now() < this.scryfallCooldownUntil) return null;
        const response = await this.fetchImpl(url, {
          headers: { 'User-Agent': USER_AGENT }, redirect: 'error', signal: jobTimeout,
        });
        if (response.status === 429) {
          this.scryfallCooldownUntil = Math.max(this.scryfallCooldownUntil,
            Date.now() + scryfallRetryAfterMs(response.headers?.get?.('retry-after')));
          try { await response.body?.cancel?.(); } catch {}
          return null;
        }
        if (!response.ok) {
          try { await response.body?.cancel?.(); } catch {}
          return fail();
        }
        const buf = await readLimitedBytes(response, MAX_SYMBOL_BYTES);
        jobTimeout.throwIfAborted();
        return validateSvgBytes(buf) ? buf : fail();
      });
      if (bytes) {
        this.store.writeSymbol(key, bytes);
        this.symbolCooldownUntil.delete(key);
      }
      return bytes;
    } catch (error) {
      if (error?.name === 'TimeoutError' || jobTimeout.aborted) throw error?.name === 'TimeoutError' ? error : jobTimeout.reason;
      return error?.code === 'SCRYFALL_RATE_LIMITED' ? null : fail();
    }
  }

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
    const missing = [...new Set(Array.from(names, canonicalReversibleName))].filter(name => {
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
          if (!this.fresh(this.store.readCard(canonicalReversibleName(en.name)))) this.store.writeCard(englishRecord(en));
        } catch { /* A cache failure for this card must not discard the rest of the response. */ }
      }
      return result?.data || [];
    };
    for (let i = 0; i < missing.length; i += 75) {
      const group = missing.slice(i, i + 75);
      const found = new Set((await batch(group)).map(en => front(canonicalReversibleName(en.name))));
      const retry = group.filter(name => name.includes(' // ') && !found.has(front(name)));
      if (retry.length) await batch(retry.map(name => name.split(' // ')[0]));
    }
  }

  fresh(record) { return record && Date.now() - record.savedAt <= 30 * DAY; }

  needsChinese(record, { requireOracleId = false } = {}) {
    if (!this.fresh(record) || (requireOracleId && !validId(record.card?.oracle_id))) return false;
    if (Number.isFinite(record.zh.retryAt)) return record.zh.retryAt <= Date.now();
    return record.zh.checkedAt == null || isPoisonedShellCard(record.card);
  }

  hasPendingCard(enName) {
    const keys = [enName.toLowerCase(), front(enName)];
    if (isReversibleDuplicateName(enName)) keys.push(canonicalReversibleName(enName).toLowerCase());
    return keys.some(key =>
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
    const updated = applyChineseLookup(current, lookup);
    return this.commitCard(updated, opSeq, { degraded: lookup.retry }) === updated.card;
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
            const oid = cardOracleId(print).toLowerCase();
            if (print?.lang !== 'zhs' || !oid || !batch.includes(oid) || !unresolved.has(oid)) continue;
            seen.add(oid);
            if (hasChineseText(print) && !hasFlavorName(print)) {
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
    const timeoutWait = new Promise(resolve => {
      timer = setTimeout(() => { expired = true; resolve({ outcome: 'unavailable' }); }, wait);
    });
    if (!signal) return Promise.race([job, timeoutWait]);
    if (signal.aborted) { expired = true; clearTimeout(timer); return { outcome: 'unavailable' }; }
    let onAbort;
    const abortWait = new Promise(resolve => {
      onAbort = () => { expired = true; clearTimeout(timer); resolve({ outcome: 'unavailable' }); };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return Promise.race([job, timeoutWait, abortWait]).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  }

  async chinese(oracle, lang) {
    if (!validId(oracle)) return null;
    const target = oracle.toLowerCase();
    const params = new URLSearchParams({ q: 'oracleid:' + oracle + ' lang:' + lang, unique: 'prints', order: 'released', dir: 'desc' });
    const response = await this.request(api + '/cards/search?' + params);
    if (!response) return null;
    const data = await response.json();
    if (!Array.isArray(data?.data)) throw new Error('无法读取中文印刷列表');
    // Only text-only stubs may omit identity. Real printings must match the requested Oracle ID.
    const valid = data.data.filter(print => {
      if (!hasChineseText(print)) return false;
      if (Object.hasOwn(print, 'lang') && print.lang !== undefined && print.lang !== lang) return false;
      const info = inspectCardOracleId(print);
      if (info.status === 'missing') return !hasUnverifiedIdentity(print);
      return info.status === 'valid' && info.id.toLowerCase() === target;
    });
    return valid.find(print => !hasFlavorName(print)) || valid[0] || null;
  }

  async lookupChinese(card, { skipZhs = false, stopOnMtgchRateLimit = false } = {}) {
    if (!validId(card?.oracle_id)) return { zh: null, source: '', retry: false };
    const simplified = !skipZhs && await this.chinese(card.oracle_id, 'zhs');
    if (simplified) return { zh: simplified, source: 'scryfall' };
    const result = await this.mtgchRequest('result', {
      q: 'oracle_id:' + card.oracle_id, unique: 'oracle_id', prefer: 'chinese,newest', page_size: '1',
    });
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
    const lookupName = canonicalReversibleName(name.trim()) || name.trim();
    const key = lookupName.toLowerCase() + ':' + refresh;
    if (!this.pending.has(key)) this.pending.set(key, this.loadCard(lookupName, refresh).finally(() => this.pending.delete(key)));
    return this.pending.get(key);
  }

  commitCard(entry, opSeq, { degraded = false } = {}) {
    const name = entry.card.en_name;
    const canonical = name.toLowerCase();
    const current = this.store.readCard(name);
    if (opSeq < (this.cardCommittedSeq.get(canonical) || 0)) return current?.card || entry.card;
    if (degraded && (current?.zh.status === 'found' || current?.zh.status === 'none')
        && !(current.zh.retryAt > Date.now())
        && this.fresh(current) && !isPoisonedShellCard(current.card))
      return current.card;
    this.store.writeCard(entry);
    this.cardCommittedSeq.set(canonical, opSeq);
    return entry.card;
  }

  async loadCard(name, refresh) {
    const lookupName = canonicalReversibleName(name.trim()) || name.trim();
    const opSeq = ++this.cardOpSeq;
    const old = readCachedCard(this.store, lookupName);
    let record = old;
    if (!refresh && old?.zh.retryAt > Date.now()) return old.card;
    try {
      if (refresh || !this.fresh(old)) {
        const named = mode => this.json('/cards/named?' + new URLSearchParams({ [mode]: lookupName }));
        const en = await named('exact') || await named('fuzzy');
        if (!en) throw new Error('Scryfall 未找到此牌');
        record = englishRecord(en);
      }
      if (!this.needsChinese(record)) return record.card;
      let lookup;
      try { lookup = await this.lookupChinese(record.card); }
      catch {
        const fallback = old || record;
        const card = { ...fallback.card, zh_error: CHINESE_UNAVAILABLE };
        const zh = { status: 'unavailable', source: fallback.zh.source, checkedAt: null, retryAt: Date.now() + RETRY_MS };
        return this.commitCard({ ...fallback, card, zh }, opSeq, { degraded: true });
      }
      const updated = applyChineseLookup(record, lookup);
      return this.commitCard(updated, opSeq, { degraded: lookup.retry });
    } catch (error) {
      if (old?.zh.checkedAt != null) return old.card;
      if (!record) throw error;
      const card = this.commitCard(record, opSeq, { degraded: true });
      return card === record.card ? { ...card, zh_error: CHINESE_UNAVAILABLE } : card;
    }
  }

  async loadPrinting(key, set, cn, lang) {
    const save = record => this.store.writePrinting(key, record);
    const deferChinese = () => {
      const previous = this.store.readPrinting(key);
      const record = previous?.status === 'ok' ? previous : { status: 'unavailable' };
      const savedAt = Date.now();
      return save({ ...record, savedAt, retryAt: savedAt + RETRY_MS });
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
            return save({ savedAt: Date.now(), status: 'ok', id: data.scryfall_id || '', retryAt: null,
              en_name: data.name, set_code: set, collector_number: cn, lang, resolved_lang: 'zhs',
              images, separate_images: !sharedLayout && Boolean(images[1] && images[0] !== images[1]) });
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
        const savedAt = Date.now();
        const faces = data.card_faces || [data];
        return save({ savedAt, status: 'ok', retryAt: retry ? savedAt + RETRY_MS : null,
          id: data.id, en_name: data.name, set_code: set,
          collector_number: cn, lang, resolved_lang: data.lang || 'en',
          images: faces.map(f => image(f.image_uris) || image(data.image_uris)),
          separate_images: faces.length > 1 && faces.every(f => image(f.image_uris)) });
      }
      anyRetry ||= retry;
    }
    const savedAt = Date.now();
    return save({ savedAt, status: anyRetry ? 'unavailable' : 'not_found',
      retryAt: anyRetry ? savedAt + RETRY_MS : null });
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
    const retryDue = Number.isFinite(record?.retryAt) && Date.now() >= record.retryAt;
    if (!record || Date.now() - record.savedAt >= ttl || retryDue) {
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
    const file = imageKey(source);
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
    const key = imageKey(source);
    const cached = this.store.readImage(key);
    if (detectImageMime(cached)) return cached;
    const bytes = await this.downloadImage(url, signal);
    if (!bytes) return null;
    if (source !== this.store.imageSource(id, face, lang)) return null;
    this.store.writeImage(key, bytes);
    return bytes;
  }

  async autocomplete(q, { signal } = {}) {
    const data = await this.json('/cards/autocomplete?' + new URLSearchParams({ q }), signal ? { signal } : undefined);
    if (!Array.isArray(data?.data)) return [];
    const byKey = new Map();
    for (const value of data.data) {
      const raw = sanitizeSearchName(value);
      const en_name = canonicalReversibleName(raw);
      if (!en_name) continue;
      const key = en_name.toLowerCase();
      const existing = byKey.get(key);
      if (existing) {
        if (existing.from_reversible && raw === en_name) existing.from_reversible = false;
      } else if (byKey.size < 20) {
        byKey.set(key, { en_name, zh_name: '', color_identity: '', source: 'scryfall',
          ...(raw !== en_name ? { from_reversible: true } : {}) });
      }
    }
    return [...byKey.values()];
  }

  async searchChinese(q, { signal } = {}) {
    const result = await this.mtgchRequest('result', {
      q, unique: 'oracle_id', prefer: 'chinese,newest', page_size: '12',
    }, signal);
    if (result.outcome === 'unavailable') {
      throw Object.assign(new Error('中文搜索服务暂不可用'), { code: 'SEARCH_UNAVAILABLE' });
    }
    if (result.outcome !== 'hit' || !Array.isArray(result.data?.items)) return [];
    const results = [], seen = new Set();
    for (const item of result.data.items) {
      if (!isRecord(item)) continue;
      const raw = sanitizeSearchName(item.name);
      const en_name = canonicalReversibleName(raw);
      if (!en_name || seen.has(en_name.toLowerCase())) continue;
      seen.add(en_name.toLowerCase());
      const rawZh = item.zhs_oracle?.name || item.zhs_card?.name
        || item.zhs_oracle?.face_name || item.zhs_card?.face_name || '';
      const zh_name = sanitizeSearchName(typeof rawZh === 'string' ? rawZh.replace(/\*+$/, '') : '');
      const color_identity = normalizeColorIdentity(item.color_identity);
      results.push({ en_name, zh_name, color_identity, source: 'mtgch',
        ...(raw !== en_name ? { from_reversible: true } : {}) });
      if (results.length >= 12) break;
    }
    return results;
  }

  async fuzzyNamed(q, { signal } = {}) {
    const data = await this.json('/cards/named?' + new URLSearchParams({ fuzzy: q }), signal ? { signal } : undefined);
    if (!isRecord(data)) return null;
    const raw = sanitizeSearchName(data.name);
    const en_name = canonicalReversibleName(raw);
    if (!en_name) return null;
    return { en_name, zh_name: '', color_identity: normalizeColorIdentity(data.color_identity), source: 'scryfall',
      ...(raw !== en_name ? { from_reversible: true } : {}) };
  }
}
