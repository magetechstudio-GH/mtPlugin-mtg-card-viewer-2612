import { canonicalReversibleName } from './cache_store.mjs';
import { validBinderId } from './vault_client.mjs';
import { cardMetadata, enrichPrinting, plain, printingAttributes, printingField, tokenMatches } from './payload_utils.mjs';
import { normalizeTags } from './tag_utils.mjs';

export { scryfallUrl, tokenMatches } from './payload_utils.mjs';
export const binderBodyLimit = 512 * 1024;

function invalid(field, code = 'INVALID_INPUT') {
  throw Object.assign(new Error('无效的牌册请求字段 ' + field), { code });
}

const binderFields = ['name', 'page_rows', 'page_cols', 'pages', 'sort_order', 'notes', 'tags'];
const location = ['binder_id', 'page', 'pocket'];
const cardFields = ['en_name', 'qty', 'set_code', 'collector_number', 'lang', 'finish', 'note', 'tags'];
const createEntry = ['tmp_id', 'entry_id', ...location, 'slot_order', ...cardFields];
const fields = new Map(Object.entries({
  create_binder: ['tmp_id', 'binder_id', ...binderFields],
  update_binder: ['binder_id', ...binderFields, 'layout_mode', 'overflow'],
  delete_binder: ['binder_id', 'move_to_pool'],
  add_entry: createEntry, create_entry: createEntry,
  split_entry: ['entry_id', 'tmp_id', 'qty'],
  update_entry: ['entry_id', ...cardFields],
  delete_entry: ['entry_id'],
  move_entry: ['entry_id', ...location, 'slot_order'],
  reorder_slot: [...location, 'entry_ids'],
}));

const integers = new Map(Object.entries({
  page_rows: [1, 8], page_cols: [1, 8], pages: [1, 200], sort_order: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  page: [1, Number.MAX_SAFE_INTEGER], pocket: [1, Number.MAX_SAFE_INTEGER], qty: [1, Number.MAX_SAFE_INTEGER], slot_order: [0, Number.MAX_SAFE_INTEGER],
}));
const limits = { name: 64, en_name: 200, note: 300, notes: 500 };
const choices = { layout_mode: ['preserve', 'reflow'], overflow: ['reject', 'pool'] };
const tempBinder = /^tmp_bd_[A-Za-z0-9_-]+$/;
const tempEntry = /^tmp_be_[A-Za-z0-9_-]+$/;
const entryId = /^(?:be_[0-9a-f]{2,37}|tmp_be_[A-Za-z0-9_-]+)$/;

function fieldValue(key, value, kind) {
  if (value === null && ['page', 'pocket', 'set_code', 'collector_number', 'binder_id'].includes(key)) return null;
  if (printingAttributes.includes(key)) return printingField(key, value, invalid);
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
  if (key === 'tags') {
    try { return normalizeTags(value); }
    catch { invalid('tags'); }
  }
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]|^　|　$/u.test(value)) invalid(key);
  value = value.normalize('NFC');
  if (limits[key] && [...value].length > limits[key]) invalid(key);
  if (['name', 'en_name'].includes(key) && (!value || value !== value.trim())) invalid(key);
  if (choices[key] && !choices[key].includes(value)) invalid(key);
  if (key === 'tmp_id' && !(kind === 'create_binder' ? tempBinder : tempEntry).test(value)) invalid(key);
  if (key === 'binder_id' && !validBinderId(value) && !tempBinder.test(value)) invalid(key);
  if (key === 'entry_id' && !entryId.test(value)) invalid(key);
  return value;
}

function operation(raw) {
  if (!plain(raw)) invalid('operations');
  const kind = raw.op ?? raw.type;
  const allowed = fields.get(kind);
  if (!allowed) invalid('op');
  if (kind === 'split_entry') {
    for (const key of Object.keys(raw)) {
      if (key !== 'op' && !allowed.includes(key)) invalid(key);
    }
  }
  const op = { op: kind };
  for (const key of allowed) {
    if (Object.hasOwn(raw, key)) op[key] = fieldValue(key, raw[key], kind);
    else if (kind === 'split_entry') invalid(key);
  }
  if (kind === 'split_entry' && op.entry_id === op.tmp_id) invalid('tmp_id');
  if (kind === 'create_binder' && !op.name) invalid('name');
  // Partial updates need the current dimensions from the engine.
  if (kind === 'create_binder' || (kind === 'update_binder' && op.page_rows && op.page_cols)) {
    if ((op.page_rows ?? 3) * (op.page_cols ?? 3) > 12) invalid('page_rows × page_cols（每页最多 12 格）');
  }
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

export async function enrichBatch(batch, dictionary, cached, scryfall) {
  const resolved = new Map(), lists = new Map(), cards = new Map();
  for (const op of batch.operations) {
    if (!op.en_name) continue;
    const names = dictionary().names;
    const canonical = canonicalReversibleName(op.en_name);
    const known = names.get(op.en_name.toLowerCase()) || names.get(canonical.toLowerCase());
    const name = known?.en_name || canonical;
    if (!resolved.has(name)) {
      let card = cached(name)?.card;
      if (!card || !card.faces?.[0]?.type_line || !card.color_identity) {
        try { card = await scryfall.getCardDetails(name) || card; }
        catch { /* The engine can still resolve a card already in the project. */ }
      }
      resolved.set(name, card);
    }
    const card = resolved.get(name);
    op.en_name = known?.source === 'vault' ? (known.vault_en_name || known.en_name) : card?.en_name || name;
    if (known || card) cards.set(op.en_name, cardMetadata(op.en_name, known, card));
    if (!op.set_code || !op.collector_number) continue;
    if (!lists.has(name)) lists.set(name, (await scryfall.getCardPrintings(card?.en_name || name)).printings);
    enrichPrinting(op, lists.get(name));
  }
  batch.upsert_cards = [...cards.values()];
  return batch;
}
