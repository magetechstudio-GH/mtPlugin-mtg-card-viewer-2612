import { canonicalReversibleName, isReversibleDuplicateName } from './cache_store.mjs';
import { readFileSync } from 'node:fs';
const stop = new Set(JSON.parse(readFileSync(new URL('./stopwords.json', import.meta.url))).map(s => s.toLowerCase()));
const firstToken = /^(?:[a-z0-9]+|.)/iu;
const token = /[a-z0-9]+|[^\sa-z0-9]/giu;
const deckLine = /^\s*\d+x?\s+([A-Za-z][^(\n]+)/;
const mana = /\{(?:[WUBRGCXYZST\d]+(?:\/[WUBRGP\d]+)?)\}/i;
const jargon = /指挥官|套牌|换入|换出|抓牌|反击|法术力|施放/;
const han = /\p{Script=Han}/u;
const front = s => s.split(' // ')[0];
const MAX_SEARCH_QUERY = 120;
const controlChars = /[\p{Cc}\p{Cf}]+/gu;
const nonWordSearch = /[^\p{L}\p{N}]+/gu;
const hasAlphaNum = /[\p{L}\p{N}]/u;
const fullwidthAscii = /[\uFF01-\uFF5E]/g;
const latinCompactRe = /^[a-z0-9]+$/;
const freqScratch = new Int16Array(128);
export const cleanZh = value => typeof value === 'string' ? value.trim().replace(/\*+$/, '').trim() : '';
export const preferredZh = (cachedZh, vaultZh) => cleanZh(cachedZh) || cleanZh(vaultZh);

export function normalizeSearchText(raw) {
  if (typeof raw !== 'string') return { raw: '', norm: '', compact: '', tokens: [], isHan: false };
  const cleaned = raw.replace(controlChars, ' ').trim().slice(0, MAX_SEARCH_QUERY);
  if (!cleaned) return { raw: '', norm: '', compact: '', tokens: [], isHan: false };
  const ascii = cleaned.normalize('NFC').replace(fullwidthAscii, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  const folded = ascii.normalize('NFD').replace(/\p{Diacritic}/gu, '').normalize('NFC').toLowerCase();
  const norm = folded.replace(nonWordSearch, ' ').replace(/\s+/g, ' ').trim();
  const compact = norm.replace(/\s+/g, '');
  if (!norm || !compact || !hasAlphaNum.test(compact)) return { raw: '', norm: '', compact: '', tokens: [], isHan: false };
  const tokens = norm.split(' ').filter(Boolean);
  return { raw: ascii.toLowerCase(), norm, compact, tokens, isHan: han.test(norm) };
}

function charFreqWithin(a, b, maxDist) {
  const touched = [];
  for (let i = 0; i < a.length; i++) {
    const code = a.charCodeAt(i);
    if (code >= 128) return true;
    if (freqScratch[code] === 0) touched.push(code);
    freqScratch[code]++;
  }
  for (let i = 0; i < b.length; i++) {
    const code = b.charCodeAt(i);
    if (code >= 128) {
      for (const c of touched) freqScratch[c] = 0;
      return true;
    }
    if (freqScratch[code] === 0) touched.push(code);
    freqScratch[code]--;
  }
  let pos = 0, neg = 0;
  for (const c of touched) {
    const diff = freqScratch[c];
    if (diff > 0) pos += diff;
    else if (diff < 0) neg -= diff;
    freqScratch[c] = 0;
  }
  return Math.max(pos, neg) <= maxDist;
}

function boundedOSA(a, b, maxDist) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (!charFreqWithin(a, b, maxDist)) return maxDist + 1;
  const inf = maxDist + 1;
  let prev2 = new Int16Array(n + 1);
  let prev = new Int16Array(n + 1);
  let curr = new Int16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j <= maxDist ? j : inf;
  for (let i = 1; i <= m; i++) {
    const lo = Math.max(1, i - maxDist);
    const hi = Math.min(n, i + maxDist);
    curr.fill(inf);
    if (i <= maxDist) curr[0] = i;
    let rowMin = curr[0];
    const ai = a.charCodeAt(i - 1);
    const aiPrev = i > 1 ? a.charCodeAt(i - 2) : -1;
    for (let j = lo; j <= hi; j++) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      let val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && aiPrev === bj) {
        val = Math.min(val, prev2[j - 2] + 1);
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return inf;
    const tmp = prev2; prev2 = prev; prev = curr; curr = tmp;
  }
  return prev[n];
}

function subsequenceScore(qChars, target, isHan, wordStarts) {
  const tChars = isHan ? Array.from(target) : target;
  const qLen = qChars.length, tLen = tChars.length;
  if (!qLen || qLen > tLen) return 0;
  let qi = 0, first = -1, last = -1, wordHits = 0;
  for (let ti = 0; ti < tLen && qi < qLen; ti++) {
    if (tChars[ti] === qChars[qi]) {
      if (first < 0) first = ti;
      if (wordStarts && wordStarts.has(ti)) wordHits++;
      last = ti;
      qi++;
    }
  }
  if (qi < qLen) return 0;
  const span = last - first + 1;
  const maxSpan = isHan ? qLen * 3 + 2 : qLen * 3 + 4;
  if (span > maxSpan) return 0;
  const density = Math.round((qLen / span) * 40);
  const boundaryBonus = Math.min(30, wordHits * 10) + (first === 0 ? 15 : 0);
  return 360 + Math.min(80, density + boundaryBonus);
}

function lines(text) {
  const result = [];
  let block = null;
  let body = [];
  for (const line of text.split(/\r?\n/)) {
    const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (block) {
      if (fence && fence[1].startsWith(block.marker) && !fence[2].trim()) {
        if (['', 'txt'].includes(block.lang) && body.filter(s => deckLine.test(s)).length >= 3)
          result.push(...body.filter(s => deckLine.test(s)));
        block = null;
      } else body.push(line);
    } else if (fence) {
      block = { marker: fence[1], lang: fence[2].trim().toLowerCase() };
      body = [];
    } else result.push(line);
  }
  return result;
}

function nearby(line, hit, strong) {
  const start = Math.max(0, hit.start - 30);
  const end = hit.end + 30;
  return mana.test(line.slice(start, end)) ||
    strong.some(other => other.card !== hit.card && other.end >= start && other.start <= end);
}

export class CardMatcher {
  constructor(vault = [], catalog = [], aliases = {}, meta = new Map()) {
    this.names = new Map();
    this.buckets = new Map();
    this.cards = new Map();
    this.messageHits = new WeakMap();
    const addName = (name, card) => {
      const key = name.trim().toLowerCase();
      if (!key || this.names.has(key)) return;
      this.names.set(key, card);
      const prefix = key.match(firstToken)[0];
      if (!this.buckets.has(prefix)) this.buckets.set(prefix, new Set());
      this.buckets.get(prefix).add(key.length);
    };
    const metaByFront = new Map();
    for (const item of meta.values()) {
      if (isReversibleDuplicateName(item.en_name) || !item.en_name?.includes(' // ')) continue;
      const key = front(item.en_name).toLowerCase();
      metaByFront.set(key, metaByFront.has(key) ? null : item);
    }
    const add = (en_name, source, row = {}) => {
      const canonical = canonicalReversibleName(en_name);
      const key = canonical.toLowerCase();
      const existing = this.cards.get(key);
      if (existing) {
        if (canonical !== en_name) addName(en_name, existing);
        return existing;
      }
      const cached = meta.get(key) || (!canonical.includes(' // ') && metaByFront.get(key));
      const cachedZh = cleanZh(cached?.zh_name), vaultZh = cleanZh(row.zh_name);
      const card = { source, in_vault_hint: 'none', ...row, en_name: canonical, zh_name: preferredZh(cachedZh, vaultZh),
        color_identity: row.color_identity || cached?.color_identity || '',
        is_game_changer: row.is_game_changer ?? cached?.is_game_changer ?? false };
      if (cached?.zh_name_is_flavor && cachedZh) card.zh_name_is_flavor = true;
      if (source === 'vault' && canonical !== en_name) card.vault_en_name = en_name;
      this.cards.set(key, card);
      if (canonical !== en_name) addName(en_name, card);
      for (const name of [canonical, front(canonical), vaultZh, front(vaultZh)]) addName(name, card);
      if (!card.zh_name_is_flavor) {
        addName(cachedZh, card);
        addName(front(cachedZh), card);
      }
      return card;
    };
    for (const row of vault) if (!isReversibleDuplicateName(row.en_name)) add(row.en_name, 'vault', row);
    for (const row of vault) {
      if (!isReversibleDuplicateName(row.en_name)) continue;
      const card = add(row.en_name, 'vault', row);
      addName(cleanZh(row.zh_name), card);
    }
    const reversibleLinks = [];
    const link = name => {
      const canon = canonicalReversibleName(name);
      if (canon !== name) reversibleLinks.push([name, canon]);
      return canon;
    };
    for (const { en_name } of meta.values()) {
      const canon = link(en_name);
      if (canon.includes(' // ')) add(canon, 'catalog');
    }
    for (const name of catalog) {
      const canon = link(name);
      if (canon.includes(' // ') && !this.names.has(canon.toLowerCase())) add(canon, 'catalog');
    }
    for (const name of catalog) {
      if (!isReversibleDuplicateName(name) && !this.names.has(name.toLowerCase())) add(name, 'catalog');
    }
    for (const [raw, canon] of reversibleLinks) addName(raw, add(canon, 'catalog'));
    for (const [zh, en] of Object.entries(aliases)) {
      const card = add(canonicalReversibleName(en), 'catalog');
      const clean = cleanZh(zh);
      if (!card.zh_name) card.zh_name = clean;
      addName(clean, card);
    }
    for (const [key, lengths] of this.buckets) this.buckets.set(key, [...lengths].sort((a, b) => b - a));
  }

  ensureSearchIndex() {
    if (this._searchIndexReady) return;
    this._searchIndexReady = true;
    this.searchIndex = [];
    for (const [name, card] of this.names) {
      const parsed = normalizeSearchText(name);
      if (!parsed.norm || !parsed.compact) continue;
      let wordStarts = null;
      if (!parsed.isHan && parsed.tokens.length > 1) {
        wordStarts = new Set();
        let pos = 0;
        for (const w of parsed.tokens) { wordStarts.add(pos); pos += w.length; }
      }
      this.searchIndex.push({
        raw: name, norm: parsed.norm, compact: parsed.compact,
        words: parsed.tokens, isHan: parsed.isHan, wordStarts, card,
      });
    }
    this.cardSearchIndex = [];
    this.frontToFullNames = new Map();
    const frontCards = new Map();
    for (const [key, card] of this.cards) {
      if (key.includes(' // ')) {
        const f = front(key);
        if (!this.frontToFullNames.has(f)) this.frontToFullNames.set(f, new Set());
        this.frontToFullNames.get(f).add(key);
        if (!frontCards.has(f)) frontCards.set(f, new Set());
        frontCards.get(f).add(card);
      }
      if (card.zh_name && !card.zh_name_is_flavor) {
        const combined = normalizeSearchText(card.en_name + ' ' + card.zh_name);
        if (combined.norm) {
          this.cardSearchIndex.push({ norm: combined.norm, words: combined.tokens, card });
        }
      }
    }
    this.uniqueFrontToCard = new Map();
    for (const [f, set] of frontCards) {
      this.uniqueFrontToCard.set(f, set.size === 1 ? [...set][0] : null);
    }
  }

  searchDetailed(q, limit = 20) {
    this.ensureSearchIndex();
    const cap = Math.min(40, Math.max(1, Math.floor(Number(limit) || 20)));
    const parsed = normalizeSearchText(q);
    const { raw: key, norm: qNorm, compact: qCompact, tokens: qTokens, isHan: qIsHan } = parsed;
    if (!qNorm || !qCompact || !qTokens.length) return { results: [], entries: [], strongCount: 0 };

    const bestByCard = new Map();
    const record = (card, tier, score, nameLen) => {
      const prev = bestByCard.get(card);
      if (!prev || score > prev.score || (score === prev.score && nameLen < prev.nameLen)) {
        bestByCard.set(card, { card, tier, score, nameLen });
      }
    };

    // Pass 1: high-confidence exact, prefix, substring, and multi-token matches.
    const multiToken = qTokens.length >= 2;
    for (const entry of this.searchIndex) {
      const { raw, norm, compact, words, card } = entry;
      const len = raw.length;
      if (raw === key || norm === qNorm || (qCompact.length >= 2 && compact === qCompact)) {
        record(card, 'exact', 1000, len);
        continue;
      }
      if (raw.startsWith(key) || norm.startsWith(qNorm)) {
        record(card, 'strong', 880, len);
        continue;
      }
      if (qCompact.length >= 2 && compact.startsWith(qCompact)) {
        record(card, 'strong', 840, len);
        continue;
      }
      if (!multiToken && words.some(w => w.startsWith(qNorm))) {
        record(card, 'strong', 800, len);
        continue;
      }
      if (raw.includes(key) || norm.includes(qNorm)) {
        record(card, 'strong', 720, len);
        continue;
      }
      if (qCompact.length >= 2 && compact.includes(qCompact)) {
        record(card, 'strong', 680, len);
        continue;
      }
      if (multiToken) {
        let allHit = true, prefixHits = 0;
        for (const tok of qTokens) {
          if (words.some(w => w.startsWith(tok))) { prefixHits++; continue; }
          if (norm.includes(tok)) continue;
          allHit = false;
          break;
        }
        if (allHit) record(card, 'strong', 560 + Math.min(40, prefixHits * 10), len);
      }
    }

    if (multiToken) {
      for (const entry of this.cardSearchIndex) {
        if (bestByCard.has(entry.card)) continue;
        let allHit = true;
        for (const tok of qTokens) {
          if (!entry.norm.includes(tok)) { allHit = false; break; }
        }
        if (allHit) record(entry.card, 'strong', 540, entry.card.en_name.length);
      }
    }

    const strongCount = bestByCard.size;

    // Pass 2: fuzzy recall (subsequence + bounded Damerau-Levenshtein) only when high-confidence hits < cap.
    if (bestByCard.size < cap) {
      const qChars = qIsHan ? Array.from(qCompact) : qCompact;
      const canSubseq = qIsHan ? qChars.length >= 2 : (latinCompactRe.test(qCompact) && qCompact.length >= 3);
      const canOsa = !qIsHan && latinCompactRe.test(qCompact) && qCompact.length >= 4;
      const maxDist = qCompact.length >= 8 ? 2 : 1;

      for (const entry of this.searchIndex) {
        const existing = bestByCard.get(entry.card);
        if (existing && existing.tier !== 'fuzzy') continue;
        const { raw, compact, words, isHan, wordStarts, card } = entry;
        const len = raw.length;
        if (canSubseq && isHan === qIsHan) {
          const s = subsequenceScore(qChars, compact, qIsHan, wordStarts);
          if (s > 0) {
            record(card, 'fuzzy', s, len);
            continue;
          }
        }
        if (canOsa && !isHan) {
          if (Math.abs(compact.length - qCompact.length) <= maxDist) {
            const dist = boundedOSA(qCompact, compact, maxDist);
            if (dist <= maxDist) {
              record(card, 'fuzzy', 320 - dist * 50, len);
              continue;
            }
          }
          if (multiToken && words.length >= qTokens.length) {
            let totalDist = 0, matchedAll = true;
            for (const tok of qTokens) {
              if (words.some(w => w.startsWith(tok) || w.includes(tok))) continue;
              if (tok.length < 4) { matchedAll = false; break; }
              let bestTokDist = 2;
              for (const w of words) {
                if (Math.abs(w.length - tok.length) > 1) continue;
                const d = boundedOSA(tok, w, 1);
                if (d < bestTokDist) { bestTokDist = d; if (d === 0) break; }
              }
              if (bestTokDist > 1 || totalDist + bestTokDist > 2) { matchedAll = false; break; }
              totalDist += bestTokDist;
            }
            if (matchedAll && totalDist > 0) {
              record(card, 'fuzzy', 280 - totalDist * 35, len);
            }
          }
        }
      }
    }

    const entries = [...bestByCard.values()].sort((a, b) =>
      b.score - a.score
      || ((b.card.source === 'vault' ? 1 : 0) - (a.card.source === 'vault' ? 1 : 0))
      || a.nameLen - b.nameLen
      || a.card.en_name.localeCompare(b.card.en_name)
    ).slice(0, cap);

    return { results: entries.map(e => e.card), entries, strongCount };
  }

  search(q, limit = 20) {
    const cap = Math.min(20, Math.max(1, Math.floor(Number(limit) || 20)));
    return this.searchDetailed(q, cap).results;
  }

  lineHits(raw) {
    // Collapse Markdown card links to one explicit mention, including their bilingual label.
    const viewerLink = /http:\/\/127\.0\.0\.1:\d+\/\?[^\s)\]<>]+/gi;
    const extractCardFromLink = link => {
      try {
        return new URL(link).searchParams.get('card') || '';
      } catch {
        return '';
      }
    };
    const linked = raw
      .replace(/\[([^\]\n]*)\]\((http:\/\/127\.0\.0\.1:\d+\/\?[^)\s]+)\)/gi, (_, label, link) => {
        const name = extractCardFromLink(link);
        if (name) return ' [[' + name + ']] ';
        const trimmed = label.trim();
        const paren = /^.+?\s*\(([^()]+)\)$/.exec(trimmed);
        const explicit = paren ? paren[1].trim() : trimmed;
        if (explicit && this.names.has(explicit.toLowerCase())) return ' [[' + explicit + ']] ';
        return ' ' + label + ' ';
      })
      .replace(viewerLink, link => {
        const name = extractCardFromLink(link);
        return name ? ' [[' + name + ']] ' : ' ';
      });
    let line = linked
      .replace(/(?:https?:\/\/|file:\/\/\/|(?:^|\s)\/(?:Users|home|tmp)\/)[^\s<>）)]+/gi, ' ')
      .replace(/<[^>]+>/g, ' ');
    const lower = line.toLowerCase();
    const hits = [];
    const explicit = [...line.matchAll(/\[\[([^[\]]+)\]\]/g)];
    for (const m of explicit) {
      const name = m[1].trim();
      const canonical = canonicalReversibleName(name);
      const card = this.names.get(name.toLowerCase()) || this.names.get(canonical.toLowerCase()) || (!han.test(name) && /[a-z]/i.test(name) ?
        { en_name: canonical, zh_name: '', color_identity: '', in_vault_hint: 'none' } : null);
      if (card && !(han.test(name) && [...name].length === 1)) hits.push({ card, start: m.index, end: m.index + m[0].length, strong: true });
    }
    let until = 0;
    for (const m of lower.matchAll(token)) {
      const start = m.index;
      if (start < until || explicit.some(e => start >= e.index && start < e.index + e[0].length)) continue;
      for (const length of this.buckets.get(m[0]) || []) {
        const end = start + length;
        if (end > lower.length) continue;
        const key = lower.slice(start, end);
        const card = this.names.get(key);
        if (!card || (/[a-z0-9]$/i.test(key) && /[a-z0-9_]/i.test(lower[end] || '')) ||
            (/^[a-z0-9]/i.test(key) && /[a-z0-9_]/i.test(lower[start - 1] || ''))) continue;
        const zh = han.test(key);
        if (zh && [...key].length === 1) continue;
        const before = line.slice(0, start);
        const after = line.slice(end);
        const wrap = [['「','」'], ['《','》'], ['“','”'], ['‘','’'], ['"','"'], ["'","'"], ['`','`'], ['**','**']]
          .some(([a,b]) => before.endsWith(a) && after.startsWith(b));
        const list = /^\s*(?:[-*+]|\d+[.)]|\d+x?)\s+(?:\*\*|`)?$/.test(before);
        const deck = /^\s*\d+x?\s+$/.test(before);
        const bilingual = !zh && (/\p{Script=Han}\s*[(（]\s*$/u.test(before) && /^\s*[)）]/.test(after) ||
          /^\s*[(（]\s*\p{Script=Han}+[)）]/u.test(after));
        const strong = zh ? wrap || list || [...key].length >= 3 :
          !stop.has(key) || deck || (list && wrap) || bilingual;
        hits.push({ card, start, end, zh, strong });
        until = end;
        break;
      }
    }
    hits.sort((a, b) => a.start - b.start);
    // Treat both names in a bilingual parenthesis as a single high-confidence occurrence.
    const merged = [];
    for (const hit of hits) {
      const prev = merged.at(-1);
      if (prev?.card === hit.card && prev.zh !== hit.zh &&
          /^\s*[(（]\s*$/.test(line.slice(prev.end, hit.start)) && /^\s*[)）]/.test(line.slice(hit.end))) {
        prev.end = hit.end + 1;
        prev.strong = true;
      } else merged.push(hit);
    }
    const strong = merged.filter(h => h.strong);
    return merged.filter(h => h.strong || nearby(line, h, strong) ||
      (!h.zh && jargon.test(line.slice(Math.max(0, h.start - 30), h.end + 30))))
      .map(h => ({ card: h.card, matched_by: line.slice(h.start, h.end) }));
  }

  match(messages) {
    const found = new Map();
    let ordinal = 0;
    for (const message of messages) {
      const { step_index, text } = message;
      let hits = this.messageHits.get(message);
      if (!hits) {
        hits = lines(text).flatMap(line => this.lineHits(line));
        this.messageHits.set(message, hits);
      }
      for (const { card, matched_by } of hits) {
        const key = card.en_name.toLowerCase();
        const item = found.get(key) || { ...card, matched_by, mentions: 0, first_step: step_index };
        item.mentions++;
        item.last_order = ++ordinal;
        item.last_step = step_index;
        found.set(key, item);
      }
    }
    return [...found.values()];
  }
}
