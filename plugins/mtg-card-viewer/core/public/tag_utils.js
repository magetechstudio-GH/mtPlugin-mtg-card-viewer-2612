'use strict';

window.MTGTags = (() => {
  const SINGLE_VALUE_KEYS = ['位置', '牌盒', '用途'];
  const PURPOSE_PRESETS = ['自用', '交换', '展示'];
  const CONTROL_OR_LINE_RE = /[\x00-\x1f\x7f\u0085\u2028\u2029]/u;
  const KEY_FORBIDDEN_RE = /[\s:：]/u;

  function invalidTag(message) {
    throw Object.assign(new Error(message), { code: 'INVALID_INPUT' });
  }

  function parseTag(raw) {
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

  function normalizeTags(rawList) {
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

  function splitStructuredTags(tags, keys = SINGLE_VALUE_KEYS) {
    const keySet = new Set(keys);
    const values = { 位置: '', 牌盒: '', 用途: '' };
    for (const key of keys) values[key] = '';
    const extra = [];
    for (const raw of Array.isArray(tags) ? tags : []) {
      let parsed;
      try {
        parsed = parseTag(raw);
      } catch {
        const fallback = String(raw ?? '').trim();
        if (fallback) extra.push(fallback);
        continue;
      }
      if (parsed.key && keySet.has(parsed.key)) values[parsed.key] = parsed.value;
      else extra.push(parsed.tag);
    }
    return { values, extra };
  }

  function formatExtraTags(extra) {
    if (!Array.isArray(extra)) return '';
    return extra
      .map(item => String(item ?? '').trim())
      .filter(Boolean)
      .map(item => item.replace(/[\\,，]/g, '\\$&'))
      .join(', ');
  }

  function splitExtraText(extraText) {
    const text = String(extraText ?? '');
    const items = [];
    let buf = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\\' && i + 1 < text.length && /[\\,，]/.test(text[i + 1])) {
        buf += text[++i];
      } else if (ch === ',' || ch === '，') {
        const trimmed = buf.trim();
        if (trimmed) items.push(trimmed);
        buf = '';
      } else {
        buf += ch;
      }
    }
    const tail = buf.trim();
    if (tail) items.push(tail);
    return items;
  }

  function buildTagsFromForm({ kv = {}, extraText = '' } = {}) {
    const rawItems = splitExtraText(extraText);
    for (const [rawKey, rawVal] of Object.entries(kv || {})) {
      if (rawVal == null) continue;
      const val = String(rawVal).trim();
      const key = String(rawKey).trim();
      if (key && val) rawItems.push(key + ':' + val);
    }
    return normalizeTags(rawItems);
  }

  function renderTagBadges(container, tags, { el: makeEl, replace = true } = {}) {
    if (!container) return [];
    const create = makeEl || ((tag, text = '', cls = '') => {
      const node = document.createElement(tag);
      node.textContent = text;
      if (cls) node.className = cls;
      return node;
    });
    const badges = [];
    for (const raw of Array.isArray(tags) ? tags : []) {
      let label = String(raw ?? '').trim();
      let key = '';
      if (!label) continue;
      try {
        const parsed = parseTag(raw);
        label = parsed.tag;
        key = parsed.key;
      } catch { /* Render unexpected legacy strings safely as plain text. */ }
      const node = create('span', label, 'badge tag-badge');
      if (node.dataset) node.dataset.tagKey = key;
      node.setAttribute?.('data-tag-key', key);
      badges.push(node);
    }
    if (replace) container.replaceChildren(...badges);
    else if (badges.length) container.append(...badges);
    return badges;
  }

  return {
    SINGLE_VALUE_KEYS,
    PURPOSE_PRESETS,
    parseTag,
    normalizeTags,
    splitStructuredTags,
    formatExtraTags,
    splitExtraText,
    buildTagsFromForm,
    renderTagBadges,
  };
})();
