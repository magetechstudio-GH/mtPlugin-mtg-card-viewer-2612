export const SINGLE_VALUE_KEYS = Object.freeze(['位置', '牌盒', '用途']);
export const PURPOSE_PRESETS = Object.freeze(['自用', '交换', '展示']);

const CONTROL_OR_LINE_RE = /[\x00-\x1f\x7f\u0085\u2028\u2029]/u;
const KEY_FORBIDDEN_RE = /[\s:：]/u;

function invalidTag(message) {
  throw Object.assign(new Error(message), { code: 'INVALID_INPUT' });
}

export function parseTag(raw) {
  if (typeof raw !== 'string') invalidTag('标签必须为字符串');
  if (CONTROL_OR_LINE_RE.test(raw)) invalidTag('标签包含非法控制字符或换行');
  const text = raw.normalize('NFC').trim();
  if (!text) invalidTag('标签不能为空');
  const colonIdx = text.search(/[:：]/);
  if (colonIdx >= 0) {
    const key = text.slice(0, colonIdx).trim();
    const val = text.slice(colonIdx + 1).trim();
    if (!key || !val) invalidTag('键值标签的键与值均不能为空');
    if (KEY_FORBIDDEN_RE.test(key) || [...key].length > 24) {
      invalidTag('标签键名不能包含空白或冒号，且长度不超过 24 个字符');
    }
    const canonical = key + ':' + val;
    if ([...canonical].length > 64) invalidTag('单个标签长度不能超过 64 个字符');
    return { tag: canonical, key, value: val };
  }
  if ([...text].length > 64) invalidTag('单个标签长度不能超过 64 个字符');
  return { tag: text, key: '', value: text };
}

export function normalizeTags(rawList) {
  if (!Array.isArray(rawList) || rawList.length > 100) {
    invalidTag('标签列表必须为长度不超过 100 的数组');
  }
  const items = [];
  for (const raw of rawList) {
    const parsed = parseTag(raw);
    if (SINGLE_VALUE_KEYS.includes(parsed.key)) {
      const idx = items.findIndex(item => item.key === parsed.key);
      if (idx >= 0) items[idx] = parsed;
      else items.push(parsed);
    } else {
      const tagCf = parsed.tag.toLowerCase();
      if (!items.some(item => item.tag.toLowerCase() === tagCf)) items.push(parsed);
    }
  }
  if (items.length > 20) invalidTag('单个对象最多可挂 20 个标签');
  return items.map(item => item.tag);
}
