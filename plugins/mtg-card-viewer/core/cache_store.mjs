import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DAY = 86400000;
export const validId = id => typeof id === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);
export const validHash = key => typeof key === 'string' && /^[\da-f]{40}$/i.test(key);
export const printingKey = (set, cn, lang) => createHash('sha1').update([set, cn, lang].join('|')).digest('hex');
const digest = name => createHash('sha1').update(name.toLowerCase()).digest('hex');

function atomicWrite(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

export const cacheDirectory = () => process.env.WORKBUDDY_MTG_CACHE_DIR || join(homedir(), '.local/share/workbuddy-mtg-card-viewer-cache');

function cardWithChineseState(record, mtgchDisabled) {
  if (!record || typeof record !== 'object') return null;
  const { card } = record;
  if (!card || typeof card !== 'object' || Array.isArray(card)) return null;
  if (record.zh) return record;
  const { zhChecked, zhCheckedVersion, zhRetryAt, ...entry } = record;
  const { has_zh_print, zh_source } = card;
  const legacyCheck = (zhCheckedVersion || 1) < 2;
  const confirmed = zhChecked && !zhRetryAt && !legacyCheck;
  // A completed legacy lookup can supply a fallback even if it needs another check.
  const zh = { status: confirmed ? (has_zh_print ? 'found' : 'none') : 'unavailable',
    source: zh_source || '', checkedAt: zhChecked ? entry.savedAt : null };
  if (zhRetryAt != null) zh.retryAt = zhRetryAt;
  else if (zhChecked && legacyCheck && !has_zh_print && !mtgchDisabled) zh.retryAt = 0;
  return { ...entry, zh };
}

function printingWithRetry(record, lang, mtgchDisabled) {
  if (!record) return record;
  if (Object.hasOwn(record, 'retryAt')) {
    if (Object.hasOwn(record, 'imageVersion')) return record;
    // Records written before the image version was stored use the lookup outcome.
    const imageVersion = (lang ?? record.lang) === 'zhs' && record.retryAt === null ? 2 : 1;
    return { ...record, imageVersion };
  }
  const { zhPrintingVersion, zhRetryAt, ...entry } = record;
  const imageVersion = zhPrintingVersion || 1;
  // Legacy zhs records with an unresolved language must try mtgch once.
  const unchecked = (lang ?? entry.lang) === 'zhs' && entry.status === 'ok' && entry.resolved_lang !== 'zhs'
    && imageVersion < 2 && !mtgchDisabled;
  return { ...entry, retryAt: zhRetryAt ?? (unchecked ? 0 : null), imageVersion };
}

// Exact English names take precedence. A front face can identify just one full name.
export function readCachedCard(store, name, options) {
  const exact = store.readCard(name, options);
  if (exact || name.includes(' // ')) return exact;
  const full = store.fullNameByFront?.get(name.toLowerCase());
  return full ? store.readCard(full, options) : null;
}

export class CacheStore {
  constructor(dir = cacheDirectory(),
    imageLimit = 500 * 1024 * 1024) {
    this.dir = dir;
    this.imageLimit = imageLimit;
    this.imageUrlById = new Map();
    this.printingImageUrlByKey = new Map();
    this.metaByName = new Map();
    this.fullNameByFront = new Map();
    this.scanned = false;
    this.aliases = readJson(join(dir, 'zh-aliases.json')) || {};
    this.version = 0;
  }

  readCatalog() { return readJson(join(this.dir, 'catalog-names.json')); }
  readPrintings(enName) {
    const record = readJson(join(this.dir, 'printing-lists', digest(enName) + '.json'));
    return record && Date.now() - record.savedAt < 7 * DAY ? record.data : null;
  }

  writePrintings(enName, data) {
    atomicWrite(join(this.dir, 'printing-lists', digest(enName) + '.json'), JSON.stringify({ savedAt: Date.now(), data }));
  }

  readRulings(id) {
    if (!validId(id)) throw new Error('无效的牌张 ID');
    return readJson(join(this.dir, 'rulings', id + '.json'));
  }

  writeRulings(id, rulings) {
    if (!validId(id)) throw new Error('无效的牌张 ID');
    atomicWrite(join(this.dir, 'rulings', id + '.json'), JSON.stringify({ savedAt: Date.now(), rulings }));
  }

  readTranslation(key) {
    if (!validHash(key)) throw new Error('无效的翻译缓存键');
    return readJson(join(this.dir, 'translations', key + '.json'));
  }

  writeTranslation(key, translations) {
    if (!validHash(key)) throw new Error('无效的翻译缓存键');
    atomicWrite(join(this.dir, 'translations', key + '.json'), JSON.stringify({ savedAt: Date.now(), translations }));
  }

  writeCatalog(names) {
    atomicWrite(join(this.dir, 'catalog-names.json'), JSON.stringify({ names, savedAt: Date.now() }));
  }

  addAliases(entries) {
    const aliases = { ...this.aliases, ...entries };
    if (Object.entries(entries).every(([zh, en]) => this.aliases[zh] === en)) return;
    atomicWrite(join(this.dir, 'zh-aliases.json'), JSON.stringify(aliases));
    this.aliases = aliases;
    this.version++;
  }

  register(record) {
    if (!record?.card?.en_name || !validId(record.card.id)) return;
    this.imageUrlById.set(record.card.id, record.images);
    const { en_name, zh_name, color_identity, is_game_changer } = record.card;
    if (en_name.includes(' // ')) {
      const key = en_name.split(' // ')[0].toLowerCase();
      if (!this.fullNameByFront.has(key)) this.fullNameByFront.set(key, en_name);
      else if (this.fullNameByFront.get(key)?.toLowerCase() !== en_name.toLowerCase()) this.fullNameByFront.set(key, null);
    }
    const previous = this.metaByName.get(en_name.toLowerCase());
    if (previous && previous.id !== record.card.id) this.imageUrlById.delete(previous.id);
    if (!previous || previous.id !== record.card.id || previous.zh_name !== zh_name ||
        previous.color_identity !== color_identity || previous.is_game_changer !== is_game_changer) {
      this.metaByName.set(en_name.toLowerCase(), { id: record.card.id, en_name, zh_name, color_identity, is_game_changer });
      this.version++;
    }
  }

  cardMetaById(id) {
    this.scanCards();
    for (const meta of this.metaByName.values()) {
      if (meta.id === id) return { en_name: meta.en_name, zh_name: meta.zh_name || '' };
    }
    return null;
  }

  scanCards() {
    if (this.scanned) return;
    const dir = join(this.dir, 'cards');
    if (statSync(dir, { throwIfNoEntry: false })) {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.json')) continue;
        try { this.register(readJson(join(dir, file))); }
        catch { /* Skip unreadable card cache files on startup. */ }
      }
    }
    this.scanned = true;
  }

  readCard(name, { mtgchDisabled = process.env.MTG_MTGCH_DISABLED === '1' } = {}) {
    const record = readJson(join(this.dir, 'cards', digest(name) + '.json'));
    this.register(record);
    return cardWithChineseState(record, mtgchDisabled);
  }

  writeCard(record) {
    if (!validId(record.card.id)) throw new Error('无效的牌张 ID');
    const cardPath = join(this.dir, 'cards', digest(record.card.en_name) + '.json');
    const previous = this.imageUrlById.get(record.card.id) ?? readJson(cardPath)?.images;
    if (previous) {
      for (const lang of ['en', 'zh']) {
        for (const [face, source] of (previous[lang] || []).entries()) {
          if (source && source !== record.images[lang]?.[face]) {
            rmSync(join(this.dir, 'images', record.card.id + '_' + face + '_' + lang + '.jpg'), { force: true });
          }
        }
      }
    }
    atomicWrite(cardPath, JSON.stringify(record));
    this.register(record);
  }

  imageSource(id, face, lang) {
    if (!validId(id) || ![0, 1].includes(face) || !['en', 'zh'].includes(lang)) return null;
    if (!this.imageUrlById.has(id)) this.scanCards();
    return this.imageUrlById.get(id)?.[lang]?.[face] || null;
  }

  readPrinting(key, { lang, mtgchDisabled = process.env.MTG_MTGCH_DISABLED === '1' } = {}) {
    if (!validHash(key)) throw new Error('无效的版本缓存键');
    if (!this.printingImageUrlByKey.has(key)) {
      const record = readJson(join(this.dir, 'printings', key + '.json'));
      if (record) this.printingImageUrlByKey.set(key, record);
    }
    return printingWithRetry(this.printingImageUrlByKey.get(key), lang, mtgchDisabled);
  }

  writePrinting(key, record, { lang = record.lang, mtgchDisabled } = {}) {
    const previous = this.readPrinting(key, { lang, mtgchDisabled });
    const { imageVersion } = printingWithRetry(record, lang, mtgchDisabled);
    for (const face of [0, 1]) {
      if (previous?.images?.[face] !== record.images?.[face] || previous?.resolved_lang !== record.resolved_lang
          || (previous?.imageVersion || 1) !== imageVersion) {
        rmSync(join(this.dir, 'images', 'print_' + key + '_' + face + '.jpg'), { force: true });
      }
    }
    atomicWrite(join(this.dir, 'printings', key + '.json'), JSON.stringify(record));
    this.printingImageUrlByKey.set(key, record);
    return record;
  }

  readImage(key) {
    const path = join(this.dir, 'images', key);
    try {
      const data = readFileSync(path);
      const stat = statSync(path);
      utimesSync(path, new Date(), stat.mtime);
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  writeImage(key, data) {
    const dir = join(this.dir, 'images');
    atomicWrite(join(dir, key), data);
    const entries = readdirSync(dir).filter(file => file.endsWith('.jpg')).map(file => {
      const path = join(dir, file);
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) return null;
      const { size, atimeMs, mtimeMs } = stat;
      return { path, size, used: atimeMs || mtimeMs };
    }).filter(Boolean);
    let total = entries.reduce((sum, item) => sum + item.size, 0);
    if (total <= this.imageLimit) return;
    for (const item of entries.sort((a, b) => a.used - b.used)) {
      rmSync(item.path, { force: true });
      total -= item.size;
      if (total <= this.imageLimit) break;
    }
  }
}
