import { timingSafeEqual } from 'node:crypto';
import { validBinderId } from './vault_client.mjs';
import { safeUrl } from './tactics_guide.mjs';

export const binderBodyLimit = 512 * 1024;
export function tokenMatches(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function invalid(field, code = 'INVALID_INPUT') {
  throw Object.assign(new Error('无效的牌册请求字段 ' + field), { code });
}
function plain(value) {
  return value !== null && typeof value === 'object' &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value)) && !Object.hasOwn(value, '__proto__');
}

const binderFields = ['name', 'page_rows', 'page_cols', 'pages', 'sort_order', 'notes'];
const location = ['binder_id', 'page', 'pocket'];
const cardFields = ['en_name', 'qty', 'set_code', 'collector_number', 'lang', 'finish', 'note'];
const createEntry = ['tmp_id', 'entry_id', ...location, 'slot_order', ...cardFields];
const fields = new Map(Object.entries({
  create_binder: ['tmp_id', 'binder_id', ...binderFields],
  update_binder: ['binder_id', ...binderFields, 'layout_mode', 'overflow'],
  delete_binder: ['binder_id', 'move_to_pool'],
  add_entry: createEntry, create_entry: createEntry,
  update_entry: ['entry_id', ...cardFields],
  delete_entry: ['entry_id'],
  move_entry: ['entry_id', ...location, 'slot_order'],
  reorder_slot: [...location, 'entry_ids'],
}));

const integers = new Map(Object.entries({
  page_rows: [1, 8], page_cols: [1, 8], pages: [1, 200], sort_order: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  page: [1, Number.MAX_SAFE_INTEGER], pocket: [1, Number.MAX_SAFE_INTEGER], qty: [1, Number.MAX_SAFE_INTEGER], slot_order: [0, Number.MAX_SAFE_INTEGER],
}));
const limits = { name: 64, en_name: 200, note: 300, notes: 500, set_code: 10, collector_number: 32, lang: 3, finish: 7 };
const choices = { layout_mode: ['preserve', 'reflow'], overflow: ['reject', 'pool'], finish: ['', 'nonfoil', 'foil', 'etched', 'glossy'] };
const tempBinder = /^tmp_bd_[A-Za-z0-9_-]+$/;
const tempEntry = /^tmp_be_[A-Za-z0-9_-]+$/;
const entryId = /^(?:be_[0-9a-f]{2,37}|tmp_be_[A-Za-z0-9_-]+)$/;

function fieldValue(key, value, kind) {
  if (value === null && ['page', 'pocket', 'set_code', 'collector_number', 'binder_id'].includes(key)) return null;
  if (integers.has(key)) {
    const [min, max] = integers.get(key);
    if (!Number.isSafeInteger(value) || value < min || value > max) invalid(key);
    return value;
  }
  if (key === 'move_to_pool') {
    if (typeof value !== 'boolean') invalid(key);
    return value;
  }
  if (key === 'entry_ids') {
    if (!Array.isArray(value)) invalid(key);
    return value.map(id => fieldValue('entry_id', id, kind));
  }
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]|^　|　$/u.test(value)) invalid(key);
  value = value.normalize('NFC');
  if (limits[key] && [...value].length > limits[key]) invalid(key);
  if (['name', 'en_name'].includes(key) && (!value || value !== value.trim())) invalid(key);
  if (['set_code', 'lang', 'finish'].includes(key)) value = value.trim().toLowerCase();
  if (key === 'collector_number') {
    value = value.trim();
    if (!value || /[\s/\\|]/u.test(value)) invalid(key, 'INVALID_PRINTING_ATTR');
  }
  if (key === 'set_code' && !/^[a-z0-9]{2,10}$/.test(value)) invalid(key, 'INVALID_PRINTING_ATTR');
  if (key === 'lang' && !/^(?:[a-z]{2,3})?$/.test(value)) invalid(key, 'INVALID_PRINTING_ATTR');
  if (choices[key] && !choices[key].includes(value)) invalid(key);
  if (key === 'tmp_id' && !(kind === 'create_binder' ? tempBinder : tempEntry).test(value)) invalid(key);
  if (key === 'binder_id' && !validBinderId(value) && !tempBinder.test(value)) invalid(key);
  if (key === 'entry_id' && !entryId.test(value)) invalid(key);
  return value;
}

function operation(raw) {
  if (!plain(raw)) invalid('operations');
  const kind = raw.op ?? raw.type;
  if (!fields.has(kind)) invalid('op');
  const op = { op: kind };
  for (const key of fields.get(kind)) {
    if (Object.hasOwn(raw, key)) op[key] = fieldValue(key, raw[key], kind);
  }
  if (kind === 'create_binder' && !op.name) invalid('name');
  if (['update_binder', 'delete_binder'].includes(kind) && !op.binder_id) invalid('binder_id');
  if (['update_entry', 'delete_entry', 'move_entry'].includes(kind) && !op.entry_id) invalid('entry_id');
  if (['create_entry', 'add_entry'].includes(kind) && !op.en_name) invalid('en_name');
  if (kind === 'reorder_slot' && !op.entry_ids) invalid('entry_ids');
  return op;
}

export function validateBatch(body, token, writeToken) {
  if (writeToken && !tokenMatches(token ?? body?._viewer_token, writeToken)) invalid('token', 'FORBIDDEN');
  if (!plain(body)) invalid('body');
  if (Buffer.byteLength(JSON.stringify(body)) > binderBodyLimit) invalid('body', 'PAYLOAD_TOO_LARGE');
  if (typeof body.expected_revision !== 'string' || !/^[a-f0-9]{64}$/i.test(body.expected_revision)) invalid('expected_revision');
  if (!Array.isArray(body.operations) || !body.operations.length || body.operations.length > 500) invalid('operations');
  return { expected_revision: body.expected_revision.toLowerCase(), operations: body.operations.map(operation), upsert_cards: [] };
}

export function scryfallUrl(raw) {
  const url = safeUrl(raw);
  return url.startsWith('https://scryfall.com/') ? url : '';
}

// Match the project engine's front-face primary categories for newly catalogued cards.
const categories = new Map(Object.entries({ Land: '地牌', Creature: '生物', Planeswalker: '鹏洛客', Battle: '战役',
  Enchantment: '结界', Artifact: '神器', Instant: '瞬间与法术', Sorcery: '瞬间与法术' }));

function cardMetadata(name, known, card) {
  const face = card?.faces?.[0];
  const types = (face?.type_line || '').split(' ');
  const category = [...categories].find(([type]) => types.includes(type))?.[1] || '';
  return { en_name: name, zh_name: card?.zh_name || known?.zh_name || '',
    mana_cost: face?.mana_cost ?? (card?.mana_cost || known?.mana_cost || ''), primary_category: category || known?.primary_category || '',
    color_identity: card?.color_identity || known?.color_identity || '', scryfall_uri: scryfallUrl(card?.scryfall_uri),
    is_mdfc: Number(card?.layout === 'modal_dfc'), is_basic_land: Number(types.includes('Basic') && types.includes('Land')),
    is_saga: Number(types.includes('Saga')), is_enchantment: Number(types.includes('Enchantment')) };
}

export async function enrichBatch(batch, dictionary, cached, scryfall) {
  const resolved = new Map(), lists = new Map(), cards = new Map();
  for (const op of batch.operations) {
    if (!op.en_name) continue;
    const known = dictionary().names.get(op.en_name.toLowerCase());
    const name = known?.en_name || op.en_name;
    if (!resolved.has(name)) {
      let card = cached(name)?.card;
      if (!card || !card.faces?.[0]?.type_line || !card.color_identity) {
        try { card = await scryfall.getCardDetails(name) || card; }
        catch { /* The engine can still resolve a card already in the project. */ }
      }
      resolved.set(name, card);
    }
    const card = resolved.get(name);
    op.en_name = known?.source === 'vault' ? known.en_name : card?.en_name || name;
    if (known || card) cards.set(op.en_name, cardMetadata(op.en_name, known, card));
    if (!op.set_code || !op.collector_number) continue;
    if (!lists.has(name)) lists.set(name, (await scryfall.getCardPrintings(card?.en_name || name)).printings);
    const strippedCn = op.collector_number.replace(/^0+(?=[1-9])/, '');
    const printing = lists.get(name).find(p => p.set_code === op.set_code && p.collector_number === op.collector_number)
      || (strippedCn !== op.collector_number
        ? lists.get(name).find(p => p.set_code === op.set_code && p.collector_number === strippedCn)
        : undefined);
    // The engine accepts trusted printing metadata on the operation itself.
    if (printing) for (const key of ['set_name', 'rarity', 'released_at', 'scryfall_id']) op[key] = printing[key];
  }
  batch.upsert_cards = [...cards.values()];
  return batch;
}
