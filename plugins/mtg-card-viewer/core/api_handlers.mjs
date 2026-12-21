import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { withTacticsFile, buildTacticsGuide, safeUrl } from './tactics_guide.mjs';
import { detectImageMime, normalizeColorIdentity, normalizeSymbol, printingFields, sanitizeSearchName, validateSvgBytes } from './scryfall_client.mjs';
import { canonicalReversibleName, isReversibleDuplicateName, readCachedCard, validId } from './cache_store.mjs';
import { CardMatcher, cleanZh, normalizeSearchText, preferredZh } from './card_matcher.mjs';
import { validateBatch, enrichBatch, scryfallUrl } from './binder_payload.mjs';
import { validateDeckPayload, enrichDeckPayload } from './deck_payload.mjs';
import { isInitialized, validBinderScope, validDeckId } from './vault_client.mjs';

export function parseManaValue(cost, isLand = false) {
  if (isLand) return 0;
  let value = 0;
  for (const [, symbol] of (cost || '').matchAll(/\{([^}]+)\}/g)) {
    const first = symbol.toUpperCase().split('/')[0];
    if (/^\d+$/.test(first)) value += Number(first);
    else if (/^[WUBRGCS]$/.test(first)) value++;
  }
  return value;
}

export function deckStats(cards) {
  const stats = { total_cards: 0, unique_cards: new Set(cards.map(c => c.en_name)).size,
    true_land_count: 0, mdfc_land_count: 0, gc_count: 0, proxy_count: 0, in_transit_count: 0,
    in_binder_count: 0, unowned_count: 0,
    mana_curve: Object.fromEntries(['0','1','2','3','4','5','6','7+'].map(key => [key, 0])) };
  for (const c of cards) {
    stats.total_cards += c.qty;
    if (c.note_section_label === '地牌') stats.true_land_count += c.qty;
    else {
      if (c.is_mdfc) stats.mdfc_land_count += c.qty;
      stats.mana_curve[c.cmc >= 7 ? '7+' : Math.floor(c.cmc)] += c.qty;
    }
    if (c.is_game_changer) stats.gc_count++;
    const inBinder = c.physical_status === 'unowned' && Array.isArray(c.binder_entries) && c.binder_entries.length > 0;
    if (inBinder) stats.in_binder_count += c.qty;
    else if (c.physical_status === 'unowned') stats.unowned_count += c.qty;
    if (c.physical_status === 'proxy') stats.proxy_count += c.qty;
    if (c.physical_status === 'in_transit') stats.in_transit_count += c.qty;
  }
  stats.land_count = stats.true_land_count + stats.mdfc_land_count;
  return stats;
}

const ERROR_STATUS = new Map(Object.entries({
  INVALID_INPUT: 400, INVALID_PRINTING_ATTR: 400, BINDER_NOT_EMPTY: 400, BINDER_CAPACITY_TOO_SMALL: 400,
  BINDER_REORDER_MISMATCH: 400, BINDER_NAME_CONFLICT: 400, FORBIDDEN: 403, BINDER_NOT_FOUND: 404,
  ENTRY_NOT_FOUND: 404, CARD_NOT_FOUND: 404, VAULT_CONFLICT: 409, SCHEMA_MIGRATION_REQUIRED: 409, EXTERNAL_DRIFT: 409,
  PAYLOAD_TOO_LARGE: 413, UNSUPPORTED_MEDIA_TYPE: 415, INVARIANT_VIOLATION: 422, PRINTING_OVERFLOW: 422,
  VAULT_LOCKED: 423, VAULT_WRITE_TIMEOUT: 504,
  CATEGORY_REQUIRED: 400, REASON_REQUIRED: 400, COMMANDER_EDIT_UNSUPPORTED: 400, CROSS_DECK_UNSUPPORTED: 400,
  SWAP_QTY_MISMATCH: 400, DUPLICATE_SWAP_ENTRY: 400, INVALID_PRINTING_QTY: 400, INVALID_PRINTING_SPEC: 400,
  FRIEND_DECK_READONLY: 403, VIEWER_TOKEN_INVALID: 403,
  DECK_NOT_FOUND: 404, SLOT_NOT_FOUND: 404,
  TRANSIT_MULTI_ORDER: 409, AMBIGUOUS_PRINTING: 409, AMBIGUOUS_CARD_ALIAS: 409,
  STATUS_MISMATCH: 422, PRINTING_STOCK_INSUFFICIENT: 422, FRIEND_DECK_PRINTING: 422, UNOWNED_DECK_PRINTING: 422,
}));

export function createApi({ store, vault, scryfall, session, translator, projectId, tacticsDir, ensureReady, writeToken = '' }) {
  const routes = new Map();
  const get = (path, handler) => routes.set('GET ' + path, handler);
  const fail = (status, error) => Response.json({ error }, { status });
  let matcher, dictionaryKey;
  function dictionary() {
    store?.scanCards?.({ onlyIfDirectoryChanged: true });
    const key = [vault.version, scryfall?.catalog?.savedAt, store?.version].join('/');
    if (dictionaryKey !== key) {
      matcher = new CardMatcher(vault.dictionary, scryfall?.catalog?.names, store?.aliases, store?.metaByName);
      dictionaryKey = key;
    }
    return matcher;
  }

  const tacticsCache = new Map();
  async function deckTactics(deck, cards) {
    const names = dictionary().names;
    const notesHash = createHash('sha256').update(JSON.stringify([deck.deck_id,deck.notes_markdown,cards])).digest('hex');
    return withTacticsFile(tacticsRoot, deck.repo_txt_file, async (fileKey, read) => {
      const key = JSON.stringify([...fileKey, notesHash, dictionaryKey]);
      if (tacticsCache.has(key)) return tacticsCache.get(key);
      const pending = (async () => {
        const snapshot = await read();
        const combos = Array.isArray(snapshot.spellbook_combos) ? snapshot.spellbook_combos.filter(Boolean) : [];
        const tactics = combos.map(c => ({ id:String(c.id ?? ''), url:safeUrl(c.url,true),
          uses:(Array.isArray(c.uses) ? c.uses : []).map(u => typeof u === 'string' ? u : u?.card).filter(n=>typeof n === 'string'),
          produces:(Array.isArray(c.produces) ? c.produces : []).filter(n=>typeof n === 'string') }));
        return { tactics, tactics_guide:buildTacticsGuide(snapshot,deck,cards,names) };
      })();
      tacticsCache.set(key,pending);
      if (tacticsCache.size > 64) tacticsCache.delete(tacticsCache.keys().next().value);
      try { return await pending; }
      catch (err) { tacticsCache.delete(key); throw err; }
    });
  }

  const checkInitialized = () => vault.checkInitialized ? vault.checkInitialized() : isInitialized(vault.repoDir);
  const tacticsRoot = tacticsDir || (vault?.repoDir ? join(vault.repoDir, 'tactics') : '');
  function vaultStatus() {
    const initialized = checkInitialized();
    return { project_id: projectId, vault_initialized: initialized,
      vault_mode: vault.repoDir ? (initialized ? 'project' : 'uninitialized') : 'standalone' };
  }

  get('/api/vault/status', vaultStatus);

  const inFlight = new Set(), cooldownUntil = new Map(), zhCooldownUntil = new Map();
  const cached = name => readCachedCard(store, name);
  const safeCached = name => {
    try { return cached(name); } catch { return null; }
  };
  const hasChinesePrefetch = typeof scryfall?.prefetchChinese === 'function' && typeof scryfall.needsChinese === 'function';
  const needsChinese = record => hasChinesePrefetch && scryfall.needsChinese(record, { requireOracleId: true });
  const rateLimited = () => Number.isFinite(scryfall.scryfallCooldownUntil) && Date.now() < scryfall.scryfallCooldownUntil;
  function prefetch(names, { maxEnglish = 150, maxChinese = 128, maxFallback = 16, onComplete } = {}) {
    const now = Date.now(), active = () => names.some(name => inFlight.has(name.toLowerCase()));
    for (const map of [cooldownUntil, zhCooldownUntil]) {
      for (const [key, until] of map) if (until <= now) map.delete(key);
    }
    const remaining = Math.max(0, 200 - inFlight.size);
    if (!remaining || !names.length || rateLimited()) return active();
    // A missing record can be warmed. Skip an unreadable one for this batch.
    const readForPrefetch = name => {
      try { return cached(name) ?? null; } catch { return undefined; }
    };
    const englishBatch = [], chineseCandidates = [], tracked = new Set();
    for (const name of names) {
      if (tracked.size >= remaining) break;
      const key = name.toLowerCase();
      if (inFlight.has(key) || tracked.has(key)) continue;
      const record = readForPrefetch(name);
      if (record === undefined) continue;
      const fresh = scryfall.fresh(record);
      const english = !fresh && englishBatch.length < maxEnglish && !cooldownUntil.has(key);
      const chinese = hasChinesePrefetch && chineseCandidates.length < maxChinese && !zhCooldownUntil.has(key)
        && (fresh ? needsChinese(record) : english);
      if (english) englishBatch.push(name);
      if (chinese) chineseCandidates.push(name);
      if (english || chinese) tracked.add(key);
      if (englishBatch.length === maxEnglish && (!hasChinesePrefetch || chineseCandidates.length === maxChinese)) break;
    }
    if (tracked.size) {
      for (const key of tracked) inFlight.add(key);
      const warm = async () => {
        if (englishBatch.length) {
          try { await scryfall.prefetchCollection(englishBatch); }
          catch { /* Collection may have committed earlier batches. Recheck each record below. */ }
          if (!rateLimited()) for (const name of englishBatch) {
            if (!scryfall.fresh(readForPrefetch(name))) cooldownUntil.set(name.toLowerCase(), Date.now() + 300000);
          }
        }
        if (rateLimited()) return;
        const ready = chineseCandidates.filter(name => needsChinese(readForPrefetch(name)));
        if (!ready.length) return;
        let summary;
        try { summary = await scryfall.prefetchChinese(ready, { maxBatchCards: maxChinese, maxFallbackCards: maxFallback }); }
        finally {
          for (const name of ready) {
            const key = name.toLowerCase();
            const contains = set => set?.has(key) || set?.has(name);
            if (!needsChinese(readForPrefetch(name)) || contains(summary?.deferredByBudget) || contains(summary?.rateLimited)) continue;
            const wait = contains(summary?.yielded) ? 30000 : 600000;
            zhCooldownUntil.set(key, Date.now() + wait);
          }
        }
      };
      Promise.resolve().then(warm).finally(() => {
        for (const key of tracked) inFlight.delete(key);
        onComplete?.();
      }).catch(() => {});
    }
    return active();
  }
  const engineError = (e, status = 503) => Response.json({ error: e.message, error_code: e.code || 'VAULT_ERROR',
    ...(e.details ? { details: e.details } : {}) }, { status });
  get('/api/decks', async () => {
    try {
      const data = await vault.listDecks();
      return { ...data, decks: data.decks.map(deck => Array.isArray(deck.commanders) ? {
        ...deck, commanders: deck.commanders.map(cmd => ({ ...cmd, zh_name: preferredZh(safeCached(cmd.en_name)?.card?.zh_name, cmd.zh_name) })),
      } : deck) };
    } catch (e) { return engineError(e); }
  });
  get('/api/deck', async ({ id }) => {
    if (!validDeckId(id)) return fail(400, '无效的套牌 ID');
    let data;
    try { data = await vault.getDeck(id); } catch (e) { return vaultError(e); }
    if (!data.deck) return data;
    const stale = [];
    const guideCards = [];
    const cards = data.cards.map(c => {
      const record = safeCached(c.en_name);
      if (!scryfall.fresh(record) || needsChinese(record)) stale.push(c.en_name);
      const card = record?.card, face = card?.faces?.[0];
      const zh_name = preferredZh(card?.zh_name, c.zh_name);
      guideCards.push({en_name:c.en_name, full_name:card?.en_name, zh_name, vault_zh_name:cleanZh(c.zh_name),
        role:c.role, qty:c.qty, note_section_label:c.note_section_label, mana_cost:face?.mana_cost || card?.mana_cost || c.mana_cost,
        type_line:face?.type_line || c.primary_category, cmc:card?.cmc ?? c.cmc});
      const printings = c.printings || [];
      const binder_entries = Array.isArray(c.binder_entries) ? c.binder_entries : [];
      const printingUrls = {};
      if (printings.length) {
        const p = printings[0];
        const params = new URLSearchParams({ set: p.set_code, cn: p.collector_number,
          lang: p.lang || '', face: '0', name: c.en_name });
        printingUrls.printing_image_url = '/api/image?' + params;
        if (card?.separate_images || c.is_mdfc) {
          params.set('face', '1');
          printingUrls.printing_image_url_back = '/api/image?' + params;
        }
      }
      return { ...c, printings, binder_entries, ...printingUrls, card_id: card?.id || null, zh_name,
        cmc: card?.cmc ?? parseManaValue(c.mana_cost, c.note_section_label === '地牌'),
        type_line: face?.type_line || c.primary_category, image_url_en: face?.image_url_en || null,
        image_url_zh: face?.image_url_zh || null, separate_images: Boolean(card?.separate_images),
        has_zh_print: Boolean(card?.has_zh_print) };
    });
    const prefetching = prefetch(stale);
    const can_edit = Boolean(data.deck.is_owner_deck && !data.migration_required && data.deck_edit_revision);
    return { ...data, cards, can_edit, stats: deckStats(cards), missing_meta_count: cards.filter(c => !c.card_id).length,
      prefetching, ...await deckTactics(data.deck, guideCards) };
  });

  const binderUpdated = new Set(), deckUpdated = new Set();
  function subscribe(listeners, fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  function vaultError(error) {
    return engineError(error, ERROR_STATUS.get(error.code) ?? (error.code?.startsWith('BINDER_') ? 422 : 503));
  }
  get('/api/binders', async () => {
    try { return await vault.listBinders(); } catch (error) { return vaultError(error); }
  });
  get('/api/binder', async ({ id = 'pool', priority } = {}) => {
    if (!validBinderScope(id)) return vaultError({ code: 'INVALID_INPUT', message: '无效的牌册 ID' });
    try {
      const data = await vault.getBinder(id);
      const stale = [], priorityNames = [];
      let missing = 0;
      const entries = data.entries.map(e => {
        const record = safeCached(e.en_name), card = record?.card, face = card?.faces?.[0];
        if (!card) missing++;
        if (!scryfall.fresh(record) || needsChinese(record)) {
          const entryScope = e.entry_kind === 'deck' ? 'decks' : (e.binder_id || 'pool');
          const prioritized = validBinderScope(priority) && priority === entryScope;
          (prioritized ? priorityNames : stale).push(e.en_name);
        }
        const type = face?.type_line || e.primary_category || '';
        const isLand = /\bLand\b|地牌/.test(type.split(' — ')[0]);
        const mana = face?.mana_cost ?? (card?.mana_cost || e.mana_cost || '');
        const mdfc = card?.layout === 'modal_dfc' || Boolean(e.is_mdfc);
        const separate = card?.separate_images ?? mdfc;
        let printUrl = null, backUrl = null;
        if (e.set_code && e.collector_number) {
          const params = new URLSearchParams({ set: e.set_code, cn: e.collector_number, lang: e.lang || '', face: '0', name: e.en_name });
          printUrl = '/api/image?' + params;
          params.set('face', '1');
          if (separate) backUrl = '/api/image?' + params;
        }
        return { ...e, zh_name: preferredZh(card?.zh_name, e.zh_name), mana_cost: mana,
          cmc: (mdfc ? face?.cmc : card?.cmc) ?? parseManaValue(mana.split(' // ')[0], isLand),
          color_identity: card?.color_identity || e.color_identity || '', type_line: type,
          image_url_en: face?.image_url_en || null, image_url_zh: face?.image_url_zh || null,
          printing_image_url: printUrl, printing_image_url_back: backUrl, separate_images: separate,
          has_zh_print: Boolean(card?.has_zh_print), scryfall_uri: scryfallUrl(card?.scryfall_uri) || scryfallUrl(e.scryfall_uri) };
      });
      return { ...data, entries, missing_meta_count: missing, prefetching: prefetch([...priorityNames, ...stale]) };
    } catch (error) { return vaultError(error); }
  });
  get('/api/card/printings', ({ name, refresh }) => {
    if (!name?.trim()) return fail(400, '缺少牌名');
    const resolved = resolveCardRef(name).scryfallName;
    return scryfall.getCardPrintings(resolved, { refresh: refresh === '1' });
  });
  routes.set('POST /api/binders/apply', async (body, context) => {
    try {
      const batch = validateBatch(body, context?.token, writeToken);
      await enrichBatch(batch, dictionary, cached, scryfall);
      const dryRun = Boolean(body.dry_run);
      const result = await vault.applyBinderChanges(batch, { dryRun });
      if (!dryRun) for (const fn of binderUpdated) fn({ revision: result.state_revision });
      return result;
    } catch (error) { return vaultError(error); }
  });

  routes.set('POST /api/decks/apply', async (body, context) => {
    try {
      const { dryRun, skipEnrich, payload } = validateDeckPayload(body, context?.token, writeToken);
      if (!skipEnrich) await enrichDeckPayload(payload, dictionary, safeCached, scryfall);
      const result = await vault.applyDeckChanges(payload, { dryRun });
      if (!dryRun) {
        for (const fn of deckUpdated) fn({ deck_id: result.deck_id, revision: result.deck_edit_revision });
        for (const fn of binderUpdated) fn({ revision: result.binder_state_revision });
      }
      return result;
    } catch (error) { return vaultError(error); }
  });

  get('/api/conversation-cards', ({ etag, sort }) => {
    const dict = dictionary();
    const conversationId = session.id;
    const { card, seq } = session.getFocus();
    const focus = { card, seq };
    const token = [session.id, session.state.version, seq, dictionaryKey, sort].join(':');
    const cards = session.listMentions().map(row => ({ ...row, ...dict.names.get(row.en_name.toLowerCase()) }));
    setImmediate(() => {
      const previousDictionaryKey = dictionaryKey;
      try {
        prefetch(cards.map(row => row.en_name), { onComplete() {
          dictionary();
          if (dictionaryKey !== previousDictionaryKey) session.notifyMentions();
        } });
      } catch { /* Conversation warming is best effort. */ }
    });
    if (etag === token) return { conversationId, etag: token, focus, unchanged: true };
    // Use only the in-memory indexes here. The existing prefetch owns cache reads.
    for (const row of cards) {
      const key = row.en_name.toLowerCase();
      const full = store?.fullNameByFront?.get(key)?.toLowerCase();
      const meta = store?.metaByName?.get(key) || (full && store.metaByName.get(full));
      const id = meta?.id;
      const images = store?.imageUrlById?.get(id);
      const lang = images?.en?.[0] || !images ? 'en' : images.zh?.[0] ? 'zh' : '';
      row.image_url = validId(id) && lang ? '/api/image?' + new URLSearchParams({ id, face: '0', lang }) : null;
      row.mana_cost = meta?.mana_cost || row.mana_cost || vault.lookups?.get(key)?.value?.mana_cost || '';
    }
    if (sort !== 'order') cards.sort((a,b) => b.last_step - a.last_step || b.last_order - a.last_order);
    return { conversationId, etag: token, cards, focus };
  });

  routes.set('POST /api/mentions/extract', async (body, context, justRefreshed) => {
    const text = body?.text;
    if (typeof text !== 'string' || !text.trim()) return fail(400, '请粘贴文本');
    await scryfall.ensureCatalogNames();
    if (!justRefreshed && checkInitialized()) await vault.refresh();
    const cards = session.extractAndRecord(text, dictionary());
    return { cards };
  });

  function resolveCardRef(raw, dict = dictionary()) {
    const trimmed = raw.trim();
    const canon = canonicalReversibleName(trimmed);
    const matched = dict.names.get(trimmed.toLowerCase()) || (canon !== trimmed && dict.names.get(canon.toLowerCase()));
    return {
      scryfallName: matched?.en_name || canon,
      vaultName: matched?.vault_en_name || matched?.en_name || canon,
    };
  }

  async function cardDetail({ name, refresh }) {
    if (!name?.trim()) return fail(400, '缺少牌名');
    const { scryfallName, vaultName } = resolveCardRef(name);
    const opts = { refresh: refresh === '1' };
    const [remote, local] = await Promise.all([
      scryfall.getCardDetails(scryfallName, opts).then(card => ({ card }), error => ({ card: null, error: error.message })),
      vault.lookupCard(vaultName, opts),
    ]);
    if (remote.card) remote.card = { ...remote.card, color_identity: local.color_identity || remote.card.color_identity,
      zh_name: preferredZh(remote.card.zh_name, local.zh_name) };
    return { ...remote, vault: local };
  }
  get('/api/card', cardDetail);

  get('/api/stock', ({ name }) => name?.trim() ? vault.lookupCard(resolveCardRef(name).vaultName, { refresh: true }) : fail(400, '缺少牌名'));

  async function rulings({ id, name = '', zhName = '', refresh }) {
    if (!validId(id)) return fail(400, '无效的牌张 ID');
    try {
      const rulings = await scryfall.getCardRulings(id, { refresh: refresh === '1' });
      if (translator && rulings.length) {
        const meta = (!name || !zhName) ? store.cardMetaById(id) : null;
        const result = await translator.translateRulings(rulings, {
          cardName: name || meta?.en_name || '', zhName: zhName || meta?.zh_name || '', refresh: refresh === '1',
        });
        return { id, ...result };
      }
      return { id, rulings };
    } catch (error) {
      return { id, rulings: [], error: error.message };
    }
  }
  get('/api/rulings', rulings);

  const remoteSearchCache = new Map();
  const remoteSearchInflight = new Map();
  const REMOTE_SEARCH_TTL_MS = 60000;
  const REMOTE_SEARCH_MAX_CACHE = 64;
  const REMOTE_SEARCH_BUDGET_MS = 2500;
  const TIER_RANK = { exact: 3, strong: 2, fuzzy: 1 };

  function sourceRankOf(source) {
    if (source === 'vault') return 3;
    if (source === 'catalog') return 2;
    return 1;
  }

  function remoteTierFor(enName, zhName, parsedQuery) {
    for (const candidate of [enName, zhName]) {
      if (!candidate) continue;
      const p = normalizeSearchText(candidate);
      if (!p.norm) continue;
      if (p.norm === parsedQuery.norm || (parsedQuery.compact.length >= 2 && p.compact === parsedQuery.compact)) {
        return { tier: 'exact', score: 990 };
      }
    }
    return { tier: 'strong', score: 700 };
  }

  async function fetchRemoteSearch(rawQ, parsed, localStrongCount, callerSignal) {
    const cacheKey = (parsed.isHan ? 'zh:' : 'en:') + rawQ.toLowerCase().replace(/\s+/g, ' ');
    const now = Date.now();
    const cachedHit = remoteSearchCache.get(cacheKey);
    if (cachedHit && cachedHit.expiresAt > now) {
      return cachedHit.items;
    }
    if (cachedHit) remoteSearchCache.delete(cacheKey);

    let entry = remoteSearchInflight.get(cacheKey);
    if (entry?.controller.signal.aborted) {
      remoteSearchInflight.delete(cacheKey);
      entry = undefined;
    }
    if (!entry) {
      const controller = new AbortController();
      const { signal } = controller;
      const deadline = Date.now() + REMOTE_SEARCH_BUDGET_MS;
      // The abort deadline can be the only live handle while a search is queued.
      const budgetTimer = setTimeout(() => controller.abort(), REMOTE_SEARCH_BUDGET_MS);
      const waiters = new Set();

      const job = (async () => {
        try {
          let items = [];
          let hadError = false;
          if (parsed.isHan) {
            if (typeof scryfall.searchChinese === 'function') {
              try { items = await scryfall.searchChinese(rawQ, { signal }); }
              catch { hadError = true; items = []; }
            }
          } else {
            if (typeof scryfall.autocomplete === 'function') {
              try {
                const auto = await scryfall.autocomplete(rawQ, { signal });
                if (Array.isArray(auto)) items.push(...auto);
              } catch { hadError = true; }
            }
            const autoUnique = new Set(items.map(i => typeof i?.en_name === 'string' ? i.en_name.toLowerCase() : '').filter(Boolean));
            const combinedEst = localStrongCount + autoUnique.size;
            const remaining = deadline - Date.now();
            if (!signal.aborted && remaining > 500 && combinedEst < 5 && autoUnique.size < 2 && parsed.compact.length >= 3
                && typeof scryfall.fuzzyNamed === 'function') {
              try {
                const fuzzy = await scryfall.fuzzyNamed(rawQ, { signal });
                if (fuzzy && !signal.aborted) items.push(fuzzy);
              } catch { hadError = true; }
            }
          }
          if (signal.aborted || !Array.isArray(items)) return [];
          const sanitized = [];
          for (const item of items) {
            const en_name = sanitizeSearchName(item?.en_name);
            if (!en_name) continue;
            const zh_name = sanitizeSearchName(cleanZh(item?.zh_name || ''));
            const color_identity = normalizeColorIdentity(item?.color_identity);
            const source = item?.source === 'mtgch' ? 'mtgch' : 'scryfall';
            sanitized.push({ en_name, zh_name, color_identity, source,
              ...(item?.from_reversible ? { from_reversible: true } : {}) });
          }
          if (!signal.aborted && !hadError) {
            if (remoteSearchCache.size >= REMOTE_SEARCH_MAX_CACHE) {
              remoteSearchCache.delete(remoteSearchCache.keys().next().value);
            }
            remoteSearchCache.set(cacheKey, { expiresAt: Date.now() + REMOTE_SEARCH_TTL_MS, items: sanitized });
          }
          return sanitized;
        } catch {
          return [];
        } finally {
          clearTimeout(budgetTimer);
          if (remoteSearchInflight.get(cacheKey) === entry) remoteSearchInflight.delete(cacheKey);
        }
      })();

      entry = { job, controller, waiters };
      remoteSearchInflight.set(cacheKey, entry);
    }

    if (callerSignal?.aborted) {
      if (entry.waiters.size === 0) {
        if (remoteSearchInflight.get(cacheKey) === entry) remoteSearchInflight.delete(cacheKey);
        entry.controller.abort();
      }
      return [];
    }
    const token = Symbol();
    entry.waiters.add(token);
    if (!callerSignal) {
      return entry.job.finally(() => { entry.waiters.delete(token); });
    }
    let onAbort;
    const aborted = new Promise(resolve => {
      onAbort = () => {
        entry.waiters.delete(token);
        if (entry.waiters.size === 0) {
          if (remoteSearchInflight.get(cacheKey) === entry) remoteSearchInflight.delete(cacheKey);
          entry.controller.abort();
        }
        resolve([]);
      };
      callerSignal.addEventListener('abort', onAbort, { once: true });
    });
    return Promise.race([entry.job, aborted]).finally(() => {
      callerSignal.removeEventListener('abort', onAbort);
      entry.waiters.delete(token);
    });
  }

  get('/api/search', async ({ q = '' }, signal) => {
    const rawQ = String(q ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 120);
    const parsed = normalizeSearchText(rawQ);
    if (!parsed.norm || !parsed.compact || !parsed.tokens.length) return { results: [] };
    await scryfall.ensureCatalogNames();
    const dict = dictionary();
    const local = dict.searchDetailed(rawQ, 40);
    const shortHan = parsed.isHan && [...parsed.compact].length === 1;
    const shortLatin = !parsed.isHan && parsed.compact.length < 2;
    const remoteItems = (shortHan || shortLatin || local.strongCount >= 10)
      ? []
      : await fetchRemoteSearch(rawQ, parsed, local.strongCount, signal);

    // Phase 1: collect all known full DFC names from both local dictionary and this remote batch.
    const combinedFronts = new Map();
    const reversibleVaultCanonicals = new Set();
    const fullCasing = new Map();
    const nameKey = name => name.normalize('NFC').trim().replace(/\s+/gu, ' ')
      .replace(/(?<!\/) \/ (?!\/)/g, ' // ').replace(/ *\/\/ */g, ' // ').toLowerCase();
    const registerFront = fullName => {
      if (isReversibleDuplicateName(fullName)) return;
      const lower = nameKey(fullName);
      if (!lower.includes(' // ')) return;
      const f = lower.split(' // ')[0];
      if (!combinedFronts.has(f)) combinedFronts.set(f, new Set());
      combinedFronts.get(f).add(lower);
      if (!fullCasing.has(lower)) fullCasing.set(lower, fullName);
    };
    // Vault cards come first. Keep the original lookup key even for legacy "Front / Back" names.
    for (const card of dict.cards.values()) {
      if (isReversibleDuplicateName(card.vault_en_name)) {
        reversibleVaultCanonicals.add(nameKey(card.en_name));
        continue;
      }
      if (card.en_name.includes('/')) registerFront(card.en_name);
    }
    for (const item of remoteItems) {
      if (item.from_reversible || isReversibleDuplicateName(item.en_name)
          || reversibleVaultCanonicals.has(nameKey(canonicalReversibleName(item.en_name)))) continue;
      registerFront(item.en_name);
    }

    // Phase 2: resolve BOTH local and remote identities through combinedFronts without silent ambiguity collapse.
    const resolveUniqueFull = enName => {
      const lower = nameKey(enName);
      const fronts = combinedFronts.get(lower);
      const key = fronts?.size === 1 ? fronts.values().next().value : lower;
      const canonicalEn = fullCasing.get(key) || enName;
      return { canonicalEn, canonicalLower: canonicalEn.toLowerCase() };
    };

    const merged = new Map();
    const upsert = (card, tier, score, nameLen) => {
      const key = card.en_name.toLowerCase();
      const tierRank = TIER_RANK[tier] || 1;
      const sourceRank = sourceRankOf(card.source);
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, { card, tierRank, sourceRank, score, nameLen });
      } else {
        const keepLocal = prev.sourceRank >= sourceRank;
        const primary = keepLocal ? prev.card : card;
        const secondary = keepLocal ? card : prev.card;
        const combinedCard = {
          ...primary,
          zh_name: primary.zh_name || secondary.zh_name || '',
          color_identity: primary.color_identity || secondary.color_identity || '',
        };
        merged.set(key, {
          card: combinedCard,
          tierRank: Math.max(prev.tierRank, tierRank),
          sourceRank: Math.max(prev.sourceRank, sourceRank),
          score: Math.max(prev.score, score),
          nameLen: Math.min(prev.nameLen, nameLen),
        });
      }
    };

    for (const entry of local.entries) {
      const { canonicalEn } = resolveUniqueFull(canonicalReversibleName(entry.card.en_name));
      const localCard = canonicalEn === entry.card.en_name ? entry.card : { ...entry.card, en_name: canonicalEn };
      upsert(localCard, entry.tier, entry.score, entry.nameLen);
    }

    for (const item of remoteItems) {
      const { canonicalEn, canonicalLower } = resolveUniqueFull(canonicalReversibleName(item.en_name));
      const localCard = dict.cards.get(canonicalLower) || dict.cards.get(item.en_name.toLowerCase()) || null;
      const resolvedZh = localCard?.zh_name || item.zh_name || '';
      const resolvedColor = localCard?.color_identity || item.color_identity || '';
      const card = localCard
        ? { ...localCard, en_name: canonicalEn, zh_name: resolvedZh, color_identity: resolvedColor }
        : { en_name: canonicalEn, zh_name: resolvedZh, color_identity: resolvedColor, in_vault_hint: 'none', is_game_changer: false, source: item.source };
      const { tier, score } = remoteTierFor(card.en_name, card.zh_name, parsed);
      upsert(card, tier, score, card.en_name.length);
    }

    const sorted = [...merged.values()].sort((a, b) =>
      b.tierRank - a.tierRank
      || b.sourceRank - a.sourceRank
      || b.score - a.score
      || a.nameLen - b.nameLen
      || a.card.en_name.localeCompare(b.card.en_name)
    );
    return { results: sorted.slice(0, 20).map(entry => entry.card) };
  });

  get('/api/symbol', async ({ code, refresh }, signal) => {
    if (!normalizeSymbol(code)) return fail(400, '无效的法术力符号');
    const bytes = await scryfall?.getSymbolSvg?.(code, { signal, refresh: refresh === '1' });
    if (!validateSvgBytes(bytes)) return fail(404, '未找到法术力符号');
    return new Response(bytes, { headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'Cache-Control': 'private, max-age=604800, immutable',
    } });
  });

  get('/api/image', async ({ id, set, cn, face = '0', lang, name }, signal) => {
    if (!['0','1'].includes(face)) return fail(404, '未知卡图');
    const headers = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' };
    let bytes;
    if (id !== undefined) {
      lang ??= 'en';
      if (!validId(id) || !['en','zh'].includes(lang)) return fail(404, '未知卡图');
      bytes = await scryfall.getCardImage(id, Number(face), lang, signal);
    } else if (printingFields(set, cn, lang || '')) {
      const result = await scryfall.getPrintingImage(set, cn, lang || '', Number(face), { expectedName: name || '', signal });
      bytes = result?.bytes;
      if (result?.fallback) headers['X-Printing-Lang-Fallback'] = result.resolvedLang;
    }
    const mime = detectImageMime(bytes);
    if (!mime) return fail(404, '未知卡图');
    return new Response(bytes, { headers: { ...headers, 'Content-Type': mime } });
  });
  get('/api/health', () => ({ ok: true, ...vaultStatus(), catalog_count: scryfall.catalog.names.length,
    vault_dict_count: vault.dictionary.length, translator_configured: translator.configured,
    translator_provider: translator.provider }));

  if (ensureReady) {
    const needsDictionary = new Set(['GET /api/search', 'GET /api/conversation-cards',
      'POST /api/mentions/extract', 'POST /api/binders/apply', 'POST /api/decks/apply', 'GET /api/card/printings']);
    for (const [key, handler] of routes) {
      if (key === 'GET /api/health' || key === 'GET /api/symbol') continue;
      routes.set(key, async (input, context, readiness) => {
        const justRefreshed = await (readiness ?? ensureReady());
        if (needsDictionary.has(key) && vault?.error && !vault.ok) {
          const error = { message: vault.error, code: vault.errorCode };
          return key === 'POST /api/decks/apply' ? vaultError(error) : engineError(error);
        }
        return handler(input, context, justRefreshed);
      });
    }
  }

  function record(names, source, { focusCard } = {}) {
    const dict = dictionary();
    const resolve = name => {
      const canon = resolveCardRef(name, dict).scryfallName;
      return dict.names.get(canon.toLowerCase()) || store.metaByName.get(canon.toLowerCase()) || { en_name: canon };
    };
    const cards = names.map(resolve);
    const unique = new Map(cards.map(card => [card.en_name.toLowerCase(), card]));
    return session.recordMentions([...unique.values()], source, { focusCard: focusCard && canonicalReversibleName(resolve(focusCard).en_name) });
  }
  return { setBinderFocus(id) {
    if (!validBinderScope(id)) throw new Error('无效的牌册 ID');
    session.setBinderFocus(id);
  }, onBinderFocusChange: fn => session.onBinderFocusChange(fn), onBinderUpdate: fn => subscribe(binderUpdated, fn),
    onDeckUpdate: fn => subscribe(deckUpdated, fn),
    setDeckFocus: id => session.setDeckFocus(id), onDeckFocusChange: cb => session.onDeckFocusChange(cb),
    eventSnapshot() {
      const { card, seq } = session.getFocus();
      return { focus: { card, seq }, deck_focus: session.getDeckFocus(), binder_focus: session.getBinderFocus(),
        mentions_version: session.state.version };
    },
    onFocusChange: listener => session.onFocusChange(listener),
    onMentionsChange: listener => session.onMentionsChange(listener),
    routes, cardDetail, rulings, prefetch, vaultStatus, record, dictionary, ensureReady };
}
