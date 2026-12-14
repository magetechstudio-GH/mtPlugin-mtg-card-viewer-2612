import { validDeckId } from './vault_client.mjs';
import { enrichPrinting, plain, printingAttributes, printingField, printingMetadata, tokenMatches } from './payload_utils.mjs';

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

export function validateDeckPayload(body, token, writeToken) {
  if (!writeToken || !tokenMatches(token, writeToken)) invalid('token', 'VIEWER_TOKEN_INVALID');
  if (!plain(body)) invalid('body');
  if (Buffer.byteLength(JSON.stringify(body)) > deckBodyLimit) invalid('body', 'PAYLOAD_TOO_LARGE');
  const { op, deck_id, expected_revision, en_name, role } = body;
  if (!validDeckId(deck_id)) invalid('deck_id');
  if (typeof expected_revision !== 'string' || !/^[a-f0-9]{64}$/i.test(expected_revision)) invalid('expected_revision');
  if (!['update_slot', 'transit_arrive'].includes(op)) invalid('op');
  for (const key of ['dry_run', 'skip_enrich']) {
    if (Object.hasOwn(body, key) && typeof body[key] !== 'boolean') invalid(key);
  }
  if (!text(en_name, 'en_name', 200) || en_name !== en_name.trim()) invalid('en_name');
  if (!['commander', 'main'].includes(role)) invalid('role');
  const payload = { op, deck_id, expected_revision: expected_revision.toLowerCase(), en_name, role };
  if (Object.hasOwn(body, 'reason')) {
    // Only the engine knows whether the outgoing slot contains a genuine card.
    if (typeof body.reason !== 'string' || [...body.reason].length > 200) invalid('reason');
    payload.reason = body.reason;
  }
  if (Object.hasOwn(body, 'slot_note')) {
    const note = text(body.slot_note, 'slot_note', 300);
    if (/[\u0085\u2028\u2029]/u.test(note)) invalid('slot_note');
    payload.slot_note = note.trim();
  }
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
  return { dryRun: body.dry_run ?? false, skipEnrich: body.skip_enrich ?? false, payload };
}

export async function enrichDeckPayload(payload, dictionary, cached, scryfall) {
  if (!payload.printing) return payload;
  // Resolve the search name without changing the exact slot key used by the engine.
  const name = dictionary().names.get(payload.en_name.toLowerCase())?.en_name || payload.en_name;
  const { printings } = await scryfall.getCardPrintings(cached(name)?.card?.en_name || name);
  enrichPrinting(payload.printing, printings);
  return payload;
}
