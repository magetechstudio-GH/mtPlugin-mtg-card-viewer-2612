import { timingSafeEqual } from 'node:crypto';
import { safeUrl } from './tactics_guide.mjs';

export function tokenMatches(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function plain(value) {
  return value !== null && typeof value === 'object' &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value)) && !Object.hasOwn(value, '__proto__');
}

export const printingAttributes = ['set_code', 'collector_number', 'lang', 'finish'];
export const printingMetadata = ['set_name', 'rarity', 'released_at', 'scryfall_id'];
const limits = { set_code: 10, collector_number: 32, lang: 3, finish: 7 };

export function printingField(key, value, invalid) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]|^　|　$/u.test(value)) invalid(key);
  value = value.normalize('NFC');
  if ([...value].length > limits[key]) invalid(key);
  if (['set_code', 'lang', 'finish'].includes(key)) value = value.trim().toLowerCase();
  if (key === 'collector_number') {
    value = value.trim();
    if (!value || /[\s/\\|]/u.test(value)) invalid(key, 'INVALID_PRINTING_ATTR');
  }
  if (key === 'set_code' && !/^[a-z0-9]{2,10}$/.test(value)) invalid(key, 'INVALID_PRINTING_ATTR');
  if (key === 'lang' && !/^(?:[a-z]{2,3})?$/.test(value)) invalid(key, 'INVALID_PRINTING_ATTR');
  if (key === 'finish' && !['', 'nonfoil', 'foil', 'etched', 'glossy'].includes(value)) invalid(key);
  return value;
}

export function enrichPrinting(op, printings) {
  const strippedCn = op.collector_number.replace(/^0+(?=[1-9])/, '');
  const printing = printings.find(p => p.set_code === op.set_code && p.collector_number === op.collector_number)
    || (strippedCn !== op.collector_number
      ? printings.find(p => p.set_code === op.set_code && p.collector_number === strippedCn)
      : undefined);
  // The engine accepts trusted printing metadata on the operation itself.
  if (printing) for (const key of printingMetadata) op[key] = printing[key];
}

export function scryfallUrl(raw) {
  const url = safeUrl(raw);
  return url.startsWith('https://scryfall.com/') ? url : '';
}

// Match the project engine's front-face primary categories for newly catalogued cards.
const categories = new Map(Object.entries({ Land: '地牌', Creature: '生物', Planeswalker: '鹏洛客', Battle: '战役',
  Enchantment: '结界', Artifact: '神器', Instant: '瞬间与法术', Sorcery: '瞬间与法术' }));

export function cardMetadata(name, known, card) {
  const face = card?.faces?.[0];
  const types = (face?.type_line || '').split(' ');
  const category = [...categories].find(([type]) => types.includes(type))?.[1] || '';
  return { en_name: name, zh_name: card?.zh_name || known?.zh_name || '',
    mana_cost: face?.mana_cost ?? (card?.mana_cost || known?.mana_cost || ''), primary_category: category || known?.primary_category || '',
    color_identity: card?.color_identity || known?.color_identity || '', scryfall_uri: scryfallUrl(card?.scryfall_uri),
    is_mdfc: Number(card?.layout === 'modal_dfc'), is_basic_land: Number(types.includes('Basic') && types.includes('Land')),
    is_saga: Number(types.includes('Saga')), is_enchantment: Number(types.includes('Enchantment')) };
}
