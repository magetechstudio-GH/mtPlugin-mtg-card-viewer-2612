import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DAY = 86400000;
export const validId = id => typeof id === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);
export const validHash = key => typeof key === 'string' && /^[\da-f]{40}$/i.test(key);
export const printingKey = (set, cn, lang) => createHash('sha1').update([set, cn, lang].join('|')).digest('hex');
const digest = name => createHash('sha1').update(name.toLowerCase()).digest('hex');

export function canonicalReversibleName(name) {
  if (typeof name !== 'string') return '';
  if (!name.includes('/')) return name;
  const normalized = name.normalize('NFC').trim().replace(/\s+/gu, ' ')
    .replace(/(?<!\/) \/ (?!\/)/g, ' // ').replace(/ *\/\/ */g, ' // ');
  if (!normalized.includes(' // ')) return name;
  const parts = normalized.split(' // ').map(part => part.trim());
  if (parts.some(part => !part)) return name;
  const seen = new Set(), unique = [];
  for (const part of parts) {
    const key = part.toLowerCase();
    if (!seen.has(key)) unique.push(part);
    seen.add(key);
  }
  return unique.length < parts.length ? unique.join(' // ') : name;
}

export const isReversibleDuplicateName = name => typeof name === 'string' && canonicalReversibleName(name) !== name;

export function isPoisonedCardRecord(record) {
  const card = record?.card;
  if (!card || typeof card !== 'object' || Array.isArray(card) || validId(card.oracle_id)) return false;
  if (card.layout === 'reversible_card' || isReversibleDuplicateName(card.en_name)) return true;
  return Boolean(card.has_zh_print && (record.zh?.source === 'scryfall' || card.zh_source === 'scryfall')
    && card.zh_name && Array.isArray(card.faces) && card.faces.length
    && !card.faces.some(face => typeof face?.printed_name === 'string' && face.printed_name.trim()));
}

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

export const symbolKey = canonical => createHash('sha1').update(canonical).digest('hex');
export const imageKey = source => createHash('sha1').update(source).digest('hex');

// Exact English names take precedence. A front face can identify just one full name.
export function readCachedCard(store, name) {
  const canon = canonicalReversibleName(name);
  const exact = store.readCard(canon);
  if (exact) return exact;
  if (canon !== name) {
    const legacy = store.readCard(name);
    if (legacy) return legacy;
  }
  if (canon.includes(' // ')) return null;
  store.scanCards?.({ onlyIfDirectoryChanged: true });
  const full = store.fullNameByFront?.get(canon.toLowerCase());
  return full ? store.readCard(full) : null;
}

export class CacheStore {
  constructor(dir = join(cacheDirectory(), 'shared-v3'),
    imageLimit = 500 * 1024 * 1024) {
    this.dir = dir;
    this.imageLimit = imageLimit;
    this.imageUrlById = new Map();
    this.imageBytes = 0;
    this.imageWrites = 0;
    this.metaByName = new Map();
    this.fullNameByFront = new Map();
    this.fileToName = new Map();
    this.cardStamps = new Map();
    this.aliases = Object.create(null);
    this.aliasesByName = new Map();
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

  releaseAliases(name, old, aliases = []) {
    for (const alias of old) {
      if (aliases.includes(alias) || this.aliases[alias]?.toLowerCase() !== name) continue;
      delete this.aliases[alias];
      for (const [otherName, otherAliases] of this.aliasesByName) {
        if (otherName !== name && otherAliases.includes(alias)) {
          this.aliases[alias] = this.metaByName.get(otherName).en_name;
          break;
        }
      }
    }
  }

  unregister(name) {
    const prev = this.metaByName.get(name);
    this.metaByName.delete(name);
    if (prev?.id && ![...this.metaByName.values()].some(meta => meta.id === prev.id)) {
      this.imageUrlById.delete(prev.id);
    }
    const old = this.aliasesByName.get(name);
    this.aliasesByName.delete(name);
    this.releaseAliases(name, old || []);
    let changed = false;
    if (name.includes(' // ')) {
      const front = name.split(' // ')[0];
      const before = this.fullNameByFront.get(front);
      const matches = [...this.metaByName].filter(([key, meta]) =>
        key.startsWith(front + ' // ') && !isReversibleDuplicateName(meta.en_name));
      if (!matches.length) this.fullNameByFront.delete(front);
      else this.fullNameByFront.set(front, matches.length === 1 ? matches[0][1].en_name : null);
      changed = before !== this.fullNameByFront.get(front);
    }
    if (prev || old || changed) this.version++;
  }

  register(record) {
    if (!record?.card?.en_name || !validId(record.card.id)) return false;
    const name = record.card.en_name.toLowerCase();
    if (isPoisonedCardRecord(record)) {
      this.unregister(name);
      return false;
    }
    const duplicateReversible = isReversibleDuplicateName(record.card.en_name);
    this.imageUrlById.set(record.card.id, record.images);
    const { en_name, zh_name, color_identity, is_game_changer } = record.card;
    const zh_name_is_flavor = Boolean(record.card.zh_name_is_flavor);
    if (en_name.includes(' // ') && !duplicateReversible) {
      const key = en_name.split(' // ')[0].toLowerCase();
      if (!this.fullNameByFront.has(key)) this.fullNameByFront.set(key, en_name);
      else if (this.fullNameByFront.get(key)?.toLowerCase() !== en_name.toLowerCase()) this.fullNameByFront.set(key, null);
    }
    const previous = this.metaByName.get(name);
    const aliases = duplicateReversible ? [] : record.aliases || [];
    const old = this.aliasesByName.get(name) || [];
    if (old.length !== aliases.length || aliases.some((alias, i) => alias !== old[i])) {
      this.releaseAliases(name, old, aliases);
      for (const alias of aliases) this.aliases[alias] = en_name;
      this.aliasesByName.set(name, aliases);
      this.version++;
    }
    if (previous && previous.id !== record.card.id) this.imageUrlById.delete(previous.id);
    if (!previous || previous.id !== record.card.id || previous.zh_name !== zh_name ||
        previous.zh_name_is_flavor !== zh_name_is_flavor || previous.color_identity !== color_identity || previous.is_game_changer !== is_game_changer) {
      this.metaByName.set(name, { id: record.card.id, en_name, zh_name, zh_name_is_flavor, color_identity, is_game_changer });
      this.version++;
    }
    return true;
  }

  cardMetaById(id) {
    this.scanCards({ onlyIfDirectoryChanged: true });
    for (const meta of this.metaByName.values()) {
      if (meta.id === id) return { en_name: meta.en_name, zh_name: meta.zh_name || '' };
    }
    return null;
  }

  // Internal reads follow atomic replacements. An explicit scan also checks in-place edits.
  scanCards({ onlyIfDirectoryChanged = false } = {}) {
    const dir = join(this.dir, 'cards');
    const stamp = statSync(dir, { bigint: true, throwIfNoEntry: false })?.mtimeNs;
    if (stamp == null || (onlyIfDirectoryChanged && stamp === this.cardsStamp)) return;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const path = join(dir, file);
        // Atomic replacement can publish a file written before our last scan.
        const { mtimeNs, ino } = statSync(path, { bigint: true });
        const previous = this.cardStamps.get(file);
        if (previous?.mtimeNs === mtimeNs && previous.ino === ino) continue;
        const record = readJson(path);
        const prevName = this.fileToName.get(file);
        if (!record || !this.register(record)) {
          if (prevName) this.unregister(prevName);
          this.fileToName.delete(file);
        } else {
          const nextName = record.card.en_name.toLowerCase();
          if (prevName && prevName !== nextName) this.unregister(prevName);
          this.fileToName.set(file, nextName);
        }
        this.cardStamps.set(file, { mtimeNs, ino });
      } catch { /* Skip unreadable card cache files. */ }
    }
    this.cardsStamp = stamp;
  }

  readCard(name) {
    const file = digest(name) + '.json';
    const prevName = this.fileToName.get(file);
    const record = readJson(join(this.dir, 'cards', file));
    const poisoned = isPoisonedCardRecord(record);
    if (!record?.card || typeof record.card !== 'object' || Array.isArray(record.card) || poisoned) {
      if (prevName) {
        this.unregister(prevName);
        this.fileToName.delete(file);
      }
      this.unregister(name.toLowerCase());
      if (poisoned && typeof record.card.en_name === 'string') this.unregister(record.card.en_name.toLowerCase());
      return null;
    }
    if (this.register(record)) {
      const nextName = record.card.en_name.toLowerCase();
      if (prevName && prevName !== nextName) this.unregister(prevName);
      this.fileToName.set(file, nextName);
    }
    return record;
  }

  writeCard(record) {
    if (!validId(record.card.id)) throw new Error('无效的牌张 ID');
    const path = join(this.dir, 'cards', digest(record.card.en_name) + '.json');
    let oldRecord;
    try { oldRecord = readJson(path); }
    catch { /* An unreadable previous record must not block a replacement. */ }
    const oldAliases = oldRecord && !isPoisonedCardRecord(oldRecord) && Array.isArray(oldRecord.aliases)
      ? oldRecord.aliases : [];
    const flavorNames = record.card.zh_name_is_flavor
      ? new Set([record.card.zh_name, ...(record.card.faces || []).map(face => face?.printed_name)]
          .filter(value => typeof value === 'string' && value.trim()).map(value => value.trim()))
      : null;
    const aliases = [...new Set([
      ...(flavorNames ? oldAliases.filter(alias => !flavorNames.has(alias)) : oldAliases),
      ...(record.aliases ?? []),
    ])];
    const saved = { ...record, aliases };
    atomicWrite(path, JSON.stringify(saved));
    if (this.register(saved)) this.fileToName.set(digest(record.card.en_name) + '.json', record.card.en_name.toLowerCase());
  }

  imageSource(id, face, lang) {
    if (!validId(id) || ![0, 1].includes(face) || !['en', 'zh'].includes(lang)) return null;
    this.scanCards({ onlyIfDirectoryChanged: true });
    return this.imageUrlById.get(id)?.[lang]?.[face] || null;
  }

  readPrinting(key) {
    if (!validHash(key)) throw new Error('无效的版本缓存键');
    return readJson(join(this.dir, 'printings', key + '.json')) ?? undefined;
  }

  writePrinting(key, record) {
    if (!validHash(key)) throw new Error('无效的版本缓存键');
    atomicWrite(join(this.dir, 'printings', key + '.json'), JSON.stringify(record));
    return record;
  }

  readSymbology() { return readJson(join(this.dir, 'symbology.json')); }

  writeSymbology(symbols) {
    atomicWrite(join(this.dir, 'symbology.json'), JSON.stringify({ savedAt: Date.now(), symbols }));
  }

  readSymbol(key) {
    if (!validHash(key)) throw new Error('无效的符号缓存键');
    try { return readFileSync(join(this.dir, 'symbols', key + '.svg')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  writeSymbol(key, data) {
    if (!validHash(key)) throw new Error('无效的符号缓存键');
    atomicWrite(join(this.dir, 'symbols', key + '.svg'), data);
  }

  readImage(key) {
    if (!validHash(key)) throw new Error('无效的卡图缓存键');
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
    if (!validHash(key)) throw new Error('无效的卡图缓存键');
    const dir = join(this.dir, 'images');
    const path = join(dir, key);
    const oldSize = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    atomicWrite(path, data);
    this.imageBytes += data.byteLength - oldSize;
    this.imageWrites++;
    const now = Date.now();
    if (this.imageScanAt != null && now - this.imageScanAt < 30000
        && this.imageBytes < this.imageLimit * 0.8 && this.imageWrites < 32) return;

    const entries = readdirSync(dir).filter(validHash).map(file => {
      const path = join(dir, file);
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) return null;
      const { size, atimeMs, mtimeMs } = stat;
      return { path, size, used: atimeMs || mtimeMs };
    }).filter(Boolean);
    this.imageScanAt = now;
    this.imageWrites = 0;
    this.imageBytes = entries.reduce((sum, item) => sum + item.size, 0);
    if (this.imageBytes <= this.imageLimit) return;
    for (const item of entries.sort((a, b) => a.used - b.used)) {
      rmSync(item.path, { force: true });
      this.imageBytes -= item.size;
      if (this.imageBytes <= this.imageLimit) break;
    }
  }
}
