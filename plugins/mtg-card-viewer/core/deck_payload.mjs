import { canonicalReversibleName } from './cache_store.mjs';
import { validDeckId } from './vault_client.mjs';
import { cardMetadata, enrichPrinting, plain, printingAttributes, printingField, printingMetadata, tokenMatches } from './payload_utils.mjs';
import { normalizeTags } from './tag_utils.mjs';

export const deckBodyLimit = 256 * 1024;

const choices = {
  status: ['genuine', 'proxy', 'in_transit', 'unowned'],
  source: ['binder', 'new', 'idle_proxy', 'proxy_new', 'in_transit', 'unowned'],
  out_dest: ['binder', 'idle_proxy', 'remove', null],
};

function invalid(field, code = 'INVALID_INPUT') {
  throw Object.assign(new Error('无效的套牌请求字段 ' + field), { code });
}

function text(value, key, limit) {
  if (typeof value !== 'string' || [...value].length > limit || /[\x00-\x1f\x7f]|^　|　$/u.test(value)) invalid(key);
  return value;
}

function printingSpec(raw) {
  if (raw === null) return null;
  if (!plain(raw)) invalid('printing', 'INVALID_PRINTING_SPEC');
  const spec = {};
  for (const key of printingAttributes) spec[key] = printingField(key, raw[key], invalid);
  if (Object.hasOwn(raw, 'qty')) {
    if (!Number.isSafeInteger(raw.qty) || raw.qty < 1) invalid('qty', 'INVALID_PRINTING_QTY');
    spec.qty = raw.qty;
  }
  for (const key of printingMetadata) {
    if (Object.hasOwn(raw, key)) spec[key] = text(raw[key], key, 200);
  }
  return spec;
}

const categories = ['生物', '鹏洛客', '结界', '神器', '瞬间与法术', '战役', '地牌'];
const cardText = ['zh_name', 'mana_cost', 'primary_category', 'color_identity', 'scryfall_uri'];
const cardFlags = ['is_mdfc', 'is_enchantment', 'is_saga'];
const newCopy = item => item.source === 'new' || item.source === 'proxy_new';

function slotName(value) {
  if (!text(value, 'en_name', 200) || value !== value.trim()) invalid('en_name');
  return value.normalize('NFC');
}

function cardName(value) {
  const name = slotName(value).replace(/\s+/gu, ' ').replace(/(?<!\/) \/ (?!\/)/g, ' // ').replace(/ *\/\/ */g, ' // ');
  return text(name, 'en_name', 200);
}

const front = name => name.toLowerCase().split(' // ')[0];
function sameCard(a, b) {
  return a.toLowerCase() === b.toLowerCase() ||
    ((!a.includes(' // ') || !b.includes(' // ')) && front(a) === front(b));
}

// The front alone can resolve to a full name, but cannot prove a submitted back face.
function matchesLookup(requested, card) {
  if (!card?.en_name) return false;
  const actual = canonicalReversibleName(cardName(card.en_name)).toLowerCase();
  return requested.toLowerCase() === actual || requested.toLowerCase() === front(actual);
}

function swapCards(raw, incoming) {
  if (!Array.isArray(raw) || raw.length > 100) invalid('upsert_cards');
  const seen = [];
  return raw.map(entry => {
    if (!plain(entry)) invalid('upsert_cards');
    const card = { en_name: canonicalReversibleName(cardName(entry.en_name)) };
    if (seen.some(prev => sameCard(prev, card.en_name)) || !incoming.some(item => sameCard(item.en_name, card.en_name))) invalid('upsert_cards');
    seen.push(card.en_name);
    for (const [field, value] of Object.entries(entry)) {
      if (field === 'en_name') continue;
      if (cardText.includes(field)) {
        card[field] = text(value, field, 200).normalize('NFC');
      } else if (cardFlags.includes(field)) {
        if (value !== 0 && value !== 1) invalid(field);
        card[field] = value;
      } else invalid(field);
    }
    if (card.primary_category && !categories.includes(card.primary_category)) invalid('primary_category');
    if (card.color_identity && !/^(?:C|W?U?B?R?G?)$/.test(card.color_identity)) invalid('color_identity');
    if (card.scryfall_uri && !/^https:\/\/scryfall\.com\/[^\s\\]*$/.test(card.scryfall_uri)) invalid('scryfall_uri');
    return card;
  });
}

const total = items => items.reduce((sum, item) => sum + BigInt(item.qty), 0n);

function allocations(raw, qty) {
  const badSpec = () => invalid('printing_allocations', 'INVALID_PRINTING_SPEC');
  if (!Array.isArray(raw) || !raw.length) badSpec();
  const seen = new Set();
  const result = raw.map(row => {
    if (!plain(row)) badSpec();
    if (!Number.isSafeInteger(row.qty) || row.qty < 1) invalid('qty', 'INVALID_PRINTING_QTY');
    let spec, key;
    if (Object.hasOwn(row, 'unassigned')) {
      if (row.unassigned !== true || Object.keys(row).length !== 2) badSpec();
      spec = { unassigned: true, qty: row.qty };
      key = 'unassigned';
    } else {
      if (!printingAttributes.every(field => Object.hasOwn(row, field))) badSpec();
      spec = printingSpec(row);
      key = JSON.stringify(printingAttributes.map(field => spec[field]));
    }
    if (seen.has(key)) badSpec();
    seen.add(key);
    return spec;
  });
  if (total(result) !== BigInt(qty)) invalid('printing_allocations', 'INVALID_PRINTING_QTY');
  return result;
}

function slotNote(value, key) {
  const note = text(value, key, 300);
  if (/[\u0085\u2028\u2029]/u.test(note)) invalid(key);
  return note.trim();
}

function swapEntries(raw, side) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 100) invalid(side);
  return raw.map(row => {
    if (!plain(row)) invalid(side);
    const { role = 'main', qty } = row;
    if (role === 'commander') invalid('role', 'COMMANDER_EDIT_UNSUPPORTED');
    if (role !== 'main') invalid('role');
    if (!Number.isSafeInteger(qty) || qty < 1) invalid('qty');
    const outgoing = side === 'outgoing';
    const en_name = outgoing ? slotName(row.en_name) : canonicalReversibleName(cardName(row.en_name));
    const item = { en_name, role, qty };
    if (Object.hasOwn(row, 'printing_allocations')) {
      if (!outgoing || Object.hasOwn(row, 'printing')) invalid('printing_allocations', 'INVALID_PRINTING_SPEC');
      item.printing_allocations = allocations(row.printing_allocations, qty);
    }
    if (Object.hasOwn(row, 'printing')) {
      if (row.printing === null) invalid('printing', 'INVALID_PRINTING_SPEC');
      item.printing = printingSpec(row.printing);
      const amount = item.printing.qty ?? qty;
      if (amount > qty || (outgoing && amount !== qty)) invalid('qty', 'INVALID_PRINTING_QTY');
    }
    if (outgoing) {
      if (!choices.out_dest.includes(row.out_dest)) invalid('out_dest');
      item.out_dest = row.out_dest;
    } else {
      if (typeof row.source !== 'string') invalid('source');
      if (row.source.startsWith('deck:')) invalid('source', 'CROSS_DECK_UNSUPPORTED');
      if (!choices.source.includes(row.source)) invalid('source');
      item.source = row.source;
      if (Object.hasOwn(row, 'category')) {
        if (!categories.includes(text(row.category, 'category', 40))) invalid('category');
        item.category = row.category;
      }
      for (const key of ['note', 'slot_note']) {
        if (Object.hasOwn(row, key)) item[key] = slotNote(row[key], key);
      }
      if (Object.hasOwn(row, 'transit_note')) item.transit_note = text(row.transit_note, 'transit_note', 300);
    }
    return item;
  });
}

export function validateDeckPayload(body, token, writeToken) {
  if (!writeToken || !tokenMatches(token, writeToken)) invalid('token', 'VIEWER_TOKEN_INVALID');
  if (!plain(body)) invalid('body');
  if (Buffer.byteLength(JSON.stringify(body)) > deckBodyLimit) invalid('body', 'PAYLOAD_TOO_LARGE');
  const { op, deck_id, expected_revision, en_name, role } = body;
  if (!validDeckId(deck_id)) invalid('deck_id');
  if (typeof expected_revision !== 'string' || !/^[a-f0-9]{64}$/i.test(expected_revision)) invalid('expected_revision');
  if (!['update_slot', 'transit_arrive', 'swap', 'update_tags'].includes(op)) invalid('op');
  for (const key of ['dry_run', 'skip_enrich']) {
    if (Object.hasOwn(body, key) && typeof body[key] !== 'boolean') invalid(key);
  }
  const payload = { op, deck_id, expected_revision: expected_revision.toLowerCase() };
  if (op === 'update_tags') {
    if (!Array.isArray(body.tags)) invalid('tags');
    try { payload.tags = normalizeTags(body.tags); }
    catch { invalid('tags'); }
    if (Object.hasOwn(body, 'reason')) {
      if (typeof body.reason !== 'string' || [...body.reason].length > 200) invalid('reason');
      payload.reason = body.reason;
    }
    return { dryRun: body.dry_run ?? false, skipEnrich: true, payload };
  }
  // The route skips the entire enrichment hook when skipEnrich is true. Frozen
  // swaps and new copies still need that hook for local verification only.
  const localOnly = body.skip_enrich && (op === 'swap' || (op === 'update_slot' && newCopy(body) && body.printing));
  if (localOnly) payload.skip_enrich = true;
  const result = { dryRun: body.dry_run ?? false, skipEnrich: Boolean(body.skip_enrich && !localOnly), payload };
  if (op === 'swap') {
    payload.outgoing = swapEntries(body.outgoing, 'outgoing');
    payload.incoming = swapEntries(body.incoming, 'incoming');
    if (total(payload.outgoing) !== total(payload.incoming)) invalid('qty', 'SWAP_QTY_MISMATCH');
    if (Object.hasOwn(body, 'upsert_cards')) {
      const cards = swapCards(body.upsert_cards, payload.incoming);
      if (localOnly) payload.upsert_cards = cards;
    }
  } else {
    if (!text(en_name, 'en_name', 200) || en_name !== en_name.trim()) invalid('en_name');
    if (!['commander', 'main'].includes(role)) invalid('role');
    Object.assign(payload, { en_name, role });
  }
  if (Object.hasOwn(body, 'reason')) {
    // Only the engine knows whether the outgoing slot contains a genuine card.
    if (typeof body.reason !== 'string' || [...body.reason].length > 200) invalid('reason');
    payload.reason = body.reason;
  }
  if (op === 'swap') return result;
  if (Object.hasOwn(body, 'slot_note')) payload.slot_note = slotNote(body.slot_note, 'slot_note');
  if (op === 'transit_arrive') {
    if (!Number.isSafeInteger(body.order_id) || body.order_id < 1) invalid('order_id');
    payload.order_id = body.order_id;
  } else {
    for (const [key, values] of Object.entries(choices)) {
      if (!Object.hasOwn(body, key)) continue;
      if (!values.includes(body[key])) invalid(key);
      payload[key] = body[key];
    }
    if (Object.hasOwn(body, 'transit_note')) payload.transit_note = text(body.transit_note, 'transit_note', 300);
    if (Object.hasOwn(body, 'printing')) payload.printing = printingSpec(body.printing);
  }
  return result;
}

function invalidPrinting() {
  throw Object.assign(new Error('未找到该牌对应的官方印刷版本，请重新选择'), { code: 'INVALID_PRINTING_ATTR' });
}

async function verifyPrinting(item, name, scryfall, localOnly) {
  if (!item.printing || (localOnly && !newCopy(item))) return;
  const list = localOnly ? scryfall?.store?.readPrintings?.(name) : await scryfall.getCardPrintings(name);
  const rows = list?.printings ?? [];
  const spec = item.printing;
  const submittedId = spec.scryfall_id;
  for (const key of printingMetadata) delete spec[key];
  enrichPrinting(spec, rows);
  // enrichPrinting copies the metadata keys only on a match, even for a
  // directory row without an ID. Keep the exact inventory number unchanged.
  if (newCopy(item) && (!rows.length || !Object.hasOwn(spec, 'scryfall_id') ||
      (localOnly && submittedId && submittedId !== spec.scryfall_id))) invalidPrinting();
  for (const key of printingMetadata) if (spec[key] == null) delete spec[key];
}

async function enrichSwap(payload, dictionary, cached, scryfall, localOnly) {
  const names = dictionary().names;
  const suppliedList = payload.upsert_cards ?? [];
  const findSupplied = enName => {
    const exact = suppliedList.find(c => c.en_name.toLowerCase() === enName.toLowerCase());
    if (exact) return exact;
    const matches = suppliedList.filter(c => sameCard(c.en_name, enName));
    return matches.length === 1 ? matches[0] : undefined;
  };
  const cards = new Map();
  for (const item of payload.incoming) {
    item.en_name = canonicalReversibleName(item.en_name);
    const frozen = findSupplied(item.en_name);
    const requested = frozen?.en_name.includes(' // ') ? frozen.en_name : item.en_name;
    const known = names.get(requested.toLowerCase());
    if (known && !matchesLookup(requested, known)) invalid('en_name', 'CARD_NOT_FOUND');
    const name = known?.en_name || requested;
    let card = cached(name)?.card;
    if (!localOnly && known?.source !== 'vault' && (!card?.faces?.[0]?.type_line || !card.color_identity)) {
      try {
        const lookup = scryfall.getCardDetails ?? scryfall.lookupCard;
        const details = await lookup.call(scryfall, name);
        if (matchesLookup(name, details)) card = details;
      } catch { /* Only local data is available. */ }
    }
    if (!matchesLookup(name, card)) card = null;
    // Without an upsert, the engine can still resolve a frozen name against
    // existing vault keys or its built-in basic lands.
    if (!known && !card && (frozen || !localOnly)) invalid('en_name', 'CARD_NOT_FOUND');
    const canonical = canonicalReversibleName(card?.en_name || name);
    if ((known || card) && known?.source !== 'vault') {
      const metadata = cardMetadata(canonical, known, card);
      delete metadata.is_basic_land;
      if (item.category) metadata.primary_category = item.category;
      cards.set(metadata.en_name.toLowerCase(), metadata);
    }
    await verifyPrinting(item, canonical, scryfall, localOnly);
  }
  payload.upsert_cards = swapCards([...cards.values()], payload.incoming);
  return payload;
}

export async function enrichDeckPayload(payload, dictionary, cached, scryfall) {
  if (payload.op === 'update_tags') return payload;
  const localOnly = payload.skip_enrich === true;
  if (payload.op === 'swap') return enrichSwap(payload, dictionary, cached, scryfall, localOnly);
  if (!payload.printing) return payload;
  // Resolve the search name without changing the exact slot key used by the engine.
  const name = dictionary().names.get(payload.en_name.toLowerCase())?.en_name || payload.en_name;
  await verifyPrinting(payload, canonicalReversibleName(cached(name)?.card?.en_name || name), scryfall, localOnly);
  return payload;
}
