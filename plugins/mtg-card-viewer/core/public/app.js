'use strict';
const $ = id => document.getElementById(id);
const el = (tag, text = '', cls = '') => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const badge = (text, cls = '') => el('span', text, 'badge ' + cls);
const hints = { owned:'已持有', proxy_or_transit:'代牌/在途', precon_maybe:'预组可能', friend_deck_only:'朋友套牌', none:'未入库' };
const states = { genuine:'正版', proxy:'代牌', in_transit:'在途', unowned:'未持有', untracked:'未追踪' };
const host = window.__MTG_HOST__ || {};
const params = key => new URLSearchParams(location.search).get(key) || new URLSearchParams(host.search).get(key);
const meta = name => document.querySelector('meta[name="' + name + '"]').content;
const project = params('project') || meta('viewer-project');
async function request(path, query, body, signal) {
  const token = meta('viewer-token');
  const transport = (path === '/api/image' && host.imageFetch) || host.fetch || fetch;
  const response = await transport(path + '?' + new URLSearchParams({ ...query, ...(project && { project }) }), {
    signal,
    method: body ? 'POST' : 'GET',
    headers: { ...(token && { 'X-Viewer-Token': token }), ...(body && { 'Content-Type': 'application/json' }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 409) $('conflict').hidden = false;
  return response;
}
async function api(path, query = {}, body) {
  const response = await request('/api/' + path, query, body);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'HTTP ' + response.status);
  return data;
}

let cards = [], selected = '', pinned = false, card, vault, face = 0, artLang = 'en', mode = 'zh';
let detailSeq = 0, pollSeq = 0, timer, etag = '', boundId = '', serverId = '';
const visibleCards = () => cards.filter(c => !$('owned').checked || c.in_vault_hint === 'owned');
function current(c) {
  const names = [c.en_name, c.en_name.split(' // ')[0]].map(s => s.toLowerCase());
  return names.includes(selected.toLowerCase()) || names.includes(card?.en_name.toLowerCase());
}
function renderList() {
  $('count').textContent = cards.length;
  const rows = visibleCards().map(c => {
    const b = el('button', '', 'mention');
    b.setAttribute('aria-pressed', String(current(c)));
    const name = el('span', '', 'name');
    name.title = [c.zh_name, c.en_name].filter(Boolean).join(' · ');
    name.append(el('span', c.zh_name || c.en_name, 'zh'));
    if (c.zh_name) name.append(el('span', c.en_name, 'en'));
    b.append(name);
    if (c.color_identity) b.append(badge(c.color_identity, 'identity'));
    b.append(badge(hints[c.in_vault_hint] || hints.none, c.in_vault_hint));
    if (c.is_game_changer) b.append(badge('GC', 'gc'));
    b.onclick = () => selectCard(c.en_name);
    return b;
  });
  $('mentions').replaceChildren(...rows);
  $('list-status').textContent = rows.length ? '' : cards.length ? '本对话暂无已持有的牌。' : '当前对话暂未检测到万智牌，可直接在上框搜索。';
}
let lastFocusSeq = 0, hasSnapshot = false, streamController, reconnectTimer, retryMs = 500, suspended = false;
function applyFocus(focus, keepSelection = false) {
  if (!focus?.card || !(focus.seq > lastFocusSeq)) return;
  lastFocusSeq = focus.seq;
  if (!keepSelection) selectCard(focus.card);
}

async function subscribe() {
  if (host.skipSse) return;
  if (suspended || streamController) return;
  const controller = new AbortController();
  streamController = controller;
  try {
    const response = await request('/api/events', {}, undefined, controller.signal);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!controller.signal.aborted) {
      const { value, done } = await reader.read();
      if (done || controller.signal.aborted) break;
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        retryMs = 500;
        const lines = frame.split('\n');
        const data = lines.find(line => line.startsWith('data:'));
        if (data && lines.includes('event: focus')) applyFocus(JSON.parse(data.slice(5)));
      }
    }
  } catch {
    // Polling continues while the event stream reconnects.
  } finally {
    controller.abort();
    if (streamController === controller) {
      reconnectTimer = setTimeout(() => {
        streamController = null;
        void subscribe();
      }, retryMs);
      retryMs = Math.min(retryMs * 2, 10000);
    }
  }
}

async function poll(listOnly = false) {
  if (suspended) return;
  clearTimeout(timer);
  const seq = ++pollSeq;
  try {
    const result = await api('conversation-cards', { etag, sort:$('sort').value,
      ...(host.getConversationId && { conversationId:host.getConversationId() }) });
    if (seq !== pollSeq) return;
    serverId = result.conversationId;
    if (boundId && serverId !== boundId) {
      lastFocusSeq = 0;
      selected = ''; pinned = false; card = null; detailSeq++;
      $('detail').hidden = true; $('status').textContent = '';
      $('conversation').open = false;
    }
    boundId = serverId;
    applyFocus(result.focus, !hasSnapshot && pinned);
    hasSnapshot = true;
    void subscribe();
    if (!result.unchanged) {
      etag = result.etag;
      cards = result.cards;
      renderList();
      const latest = visibleCards().reduce((best, c) =>
        !best || c.last_step > best.last_step || (c.last_step === best.last_step && c.last_order > best.last_order) ? c : best, null);
      if (listOnly !== true && !lastFocusSeq && !pinned && latest && latest.en_name !== selected) selectCard(latest.en_name, false);
    }
  } catch (error) {
    if (seq === pollSeq) $('list-status').textContent = '读取对话失败 · ' + error.message;
  } finally {
    if (seq === pollSeq) timer = setTimeout(poll, 1500);
  }
}

function assets() {
  const box = $('assets');
  box.replaceChildren();
  $('ownership').replaceChildren(...(vault.owned ? [badge('已持有 ✓','owned')] : []));
  if (vault.vault_initialized === false) {
    box.append(el('p', '当前项目尚未创建本地牌册。运行 /mtg-init 后点击「刷新库存」即可查看持有状态。', 'asset'));
    return;
  }
  if (!vault.found) {
    box.append(el('p', vault.error || '本地牌册未收录', 'asset'));
    return;
  }
  function group(title, rows, render, fold = false) {
    const area = el(fold ? 'details' : 'div');
    area.append(el(fold ? 'summary' : 'h3', title + ' (' + rows.length + ')'));
    for (const row of rows) area.append(render(row));
    box.append(area);
  }
  const join = values => values.filter(Boolean).join(' · ');
  const deck = r => {
    const node = el('p', join([r.deck_id, r.deck_title || r.deck_short_name, r.deck_author,
      r.role === 'commander' ? '指挥官' : '主牌', r.collector_number, r.note]), 'asset');
    node.append(badge(states[r.physical_status] || r.physical_status, r.physical_status));
    return node;
  };
  group('我的套牌', vault.own_deck_cards, deck);
  group('卡本现货', vault.binder_items, r => {
    const node = el('p', join([r.qty + (r.qty_at_least ? '+' : '') + ' 张', r.bucket, r.collector_number, r.source, r.notes]), 'asset');
    node.append(badge(r.qty_verified ? '已核' : '待核', r.qty_verified ? 'owned' : 'unverified'));
    return node;
  });
  group('朋友套牌（仅参考，不计入持有）', vault.friend_deck_cards, deck, true);
  group('闲置代牌', vault.idle_proxies, r => el('p', join([r.qty + ' 张', r.status_label, r.notes]), 'asset'));
  group('在途（ordered）', vault.in_transit_items, r => el('p', join([r.qty + ' 张', r.status_label, r.target_deck_id, r.note]), 'asset'));
  group('预组可能清单', vault.precon_maybe_items, r => badge('可能存在（预组：' + r.precon_sources + '）', 'precon_maybe'));
}

function cleanPrintedText(card, face) {
  const text = face.printed_text;
  if (!text || card.layout !== 'modal_dfc' || card.faces.length !== 2) return text;

  const other = card.faces[0] === face ? card.faces[1] : card.faces[0];
  const type = other.printed_type_line?.trim();
  if (!type) return text;

  // The printed corner labels the opposite face, then gives its cost or mana ability.
  const corner = text.match(/(?:^|\r?\n)([^\r\n]+)\r?\n([^\r\n]+)(?:\r?\n)?$/);
  if (!corner) return text;
  const label = corner[1].trim();
  if (label !== type && label !== type.split(/[～—]/, 1)[0].trim()) return text;

  const reminder = corner[2].trim();
  const tapForMana = /^\{T\}\s*[：:]\s*加\s*(?:\{[WUBRGC]\}\s*)+(?:[或、]\s*\{[WUBRGC]\}\s*)*[。.]?$/;
  if (!reminder || (reminder !== other.mana_cost && !tapForMana.test(reminder))) return text;
  return text.slice(0, corner.index);
}

function aiNotice(message, action, onClick) {
  const notice = el('div', '', 'ai-notice');
  notice.append(el('span', message));
  if (action) {
    const button = el('button', action);
    button.onclick = onClick;
    notice.append(button);
  }
  return notice;
}

function rules() {
  const box = $('rule-text');
  box.replaceChildren();
  const indices = card.separate_images ? [face] : card.faces.map((_, i) => i);
  const hasChineseText = f => card.has_zh_print && /[\u3400-\u9fff]/.test(f.printed_text || '');
  const chineseAvailable = card.faces.some(hasChineseText);
  const displayMode = chineseAvailable ? mode : 'en';
  const chinese = displayMode === 'zh';
  const printedLabel = '中文印刷文字' + (card.zh_print_set_name ? '（' + card.zh_print_set_name + '）' : '');
  const mixed = chinese && !card.separate_images && !card.faces.every(hasChineseText);
  for (const i of indices) {
    const f = card.faces[i];
    const printed = chinese && hasChineseText(f);
    const label = printed ? printedLabel : '英文 Oracle';
    if (!mixed && i === indices[0]) box.append(el('h3', label));
    if (indices.length > 1) box.append(el('strong', chinese ? f.printed_name || f.name : f.name));
    if (mixed) box.append(el('small', label));
    const text = printed ? cleanPrintedText(card, f) : f.oracle_text;
    box.append(el('p', text || '此面无规则文字'));
  }
  for (const b of document.querySelectorAll('[data-mode]')) {
    b.disabled = b.dataset.mode === 'zh' && !chineseAvailable;
    b.setAttribute('aria-pressed', String(b.dataset.mode === displayMode));
  }
  $('copy-status').textContent = '';
}

const rulingsBox = $('rulings-box');
const rulingsList = $('rulings-list');
let rulingsData = null, rulingsShowOriginal = false;
let rulingsId, rulingsCount = null, rulingsLoading = false, rulingsSeq = 0;

function updateRulingsLabel() {
  const action = rulingsBox.open ? '收起规则' : '展开规则';
  $('rulings-label').textContent = rulingsCount === null ? action : action + ' (' + rulingsCount + ')';
}

function resetRulings(id) {
  rulingsSeq++;
  rulingsId = id;
  rulingsData = null;
  rulingsShowOriginal = false;
  rulingsCount = null;
  rulingsLoading = false;
  rulingsBox.open = false;
  rulingsList.replaceChildren();
  updateRulingsLabel();
}

function renderRulings() {
  rulingsList.replaceChildren();
  if (rulingsData.translation_error) {
    rulingsList.append(aiNotice('原文无中文，AI 翻译暂不可用（显示英文原文）', '重试翻译', () => loadRulings(true)));
  } else if (rulingsData.translated) {
    rulingsList.append(aiNotice(rulingsShowOriginal ? '原文无中文，当前显示英文原文' : '原文无中文，AI 翻译',
      rulingsShowOriginal ? '查看中文翻译' : '查看英文原文', () => {
        rulingsShowOriginal = !rulingsShowOriginal;
        renderRulings();
      }));
  }
  for (const { comment, comment_zh, published_at } of rulingsData.rulings) {
    const item = el('div', '', 'ruling-item');
    const date = el('time', '(' + published_at + ')', 'ruling-date');
    date.dateTime = published_at;
    const text = rulingsShowOriginal || rulingsData.translation_error ? comment : comment_zh || comment;
    item.append(el('p', text, 'ruling-comment'), date);
    rulingsList.append(item);
  }
  if (!rulingsData.rulings.length) rulingsList.append(el('p', '此牌暂无官方规则裁定。', 'rulings-status'));
}

async function loadRulings(refresh = false) {
  if (!rulingsId || (!refresh && (rulingsLoading || rulingsCount !== null))) return;
  const seq = ++rulingsSeq;
  rulingsLoading = true;
  rulingsCount = null;
  updateRulingsLabel();
  rulingsList.replaceChildren(el('p', '正在加载并翻译官方规则裁定…', 'rulings-status'));
  try {
    const data = await api('rulings', { id: rulingsId, name: card?.en_name || '',
      zhName: card?.zh_name || vault?.zh_name || '', refresh: refresh ? '1' : '0' });
    if (seq !== rulingsSeq) return;
    if (data.error) throw new Error(data.error);
    rulingsData = data;
    rulingsCount = data.rulings.length;
    renderRulings();
  } catch (error) {
    if (seq !== rulingsSeq) return;
    const message = el('p', '官方规则裁定加载失败 · ' + error.message, 'rulings-status');
    const retry = el('button', '重试');
    retry.onclick = () => loadRulings(true);
    message.append(retry);
    rulingsList.replaceChildren(message);
  } finally {
    if (seq === rulingsSeq) {
      rulingsLoading = false;
      updateRulingsLabel();
    }
  }
}

rulingsBox.ontoggle = () => {
  updateRulingsLabel();
  if (rulingsBox.open) return loadRulings();
};

let artRequest, artObject;
async function displayArt(src) {
  if (artRequest === src) return;
  artRequest = src;
  $('art').removeAttribute('src');
  if (artObject) URL.revokeObjectURL(artObject);
  artObject = null;
  if (!src) return;
  try {
    const url = new URL(src, location.href);
    if (url.origin !== location.origin || url.pathname !== '/api/image') return;
    const response = await request(url.pathname, Object.fromEntries(url.searchParams));
    if (!response.ok) throw Error();
    const blob = response.blob ? await response.blob() : new Blob([await response.arrayBuffer()]);
    if (artRequest === src) $('art').src = artObject = URL.createObjectURL(blob);
  } catch {
    if (artRequest === src) { artRequest = null; $('zoom').hidden = true; }
  }
}
function renderDetail() {
  $('detail').hidden = false;
  $('rules').hidden = !card;
  rulingsBox.hidden = !card?.id;
  const f = card?.faces[face];
  $('title').textContent = f?.printed_name || card?.zh_name || vault.zh_name || card?.en_name || selected;
  const manaCost = card?.faces.length > 1 ? f?.mana_cost : f?.mana_cost || card?.mana_cost || vault.mana_cost;
  $('subtitle').textContent = f?.name || selected;
  $('mana').textContent = manaCost || '';
  $('mana').hidden = !manaCost;
  $('type-line').textContent = [f?.printed_type_line, f?.type_line].filter(Boolean).join(' · ');
  const traits = $('traits');
  traits.replaceChildren();
  const color = vault.color_identity || card?.color_identity;
  if (color) traits.append(badge('标识色 ' + color, 'identity'));
  if (f?.power != null) traits.append(badge(f.power + '/' + f.toughness));
  if (f?.loyalty != null) traits.append(badge('忠诚 ' + f.loyalty));
  const legality = card?.commander_legal;
  if (legality) traits.append(badge(({ legal: 'EDH 合法', banned: 'EDH 禁牌' })[legality] || 'Commander · ' + legality));
  if (vault.is_game_changer || card?.is_game_changer) traits.append(badge('GC', 'gc'));
  const img = f?.['image_url_' + artLang];
  $('zoom').hidden = !img;
  void displayArt(img);
  if (img) { $('art').alt = f.name + (artLang === 'zh' ? ' 中文卡图' : ' 英文卡图'); }
  $('art-en').disabled = !f?.image_url_en;
  $('art-zh').disabled = !f?.image_url_zh;
  for (const lang of ['en','zh']) $('art-' + lang).setAttribute('aria-pressed', String(lang === artLang));
  $('flip').hidden = !card?.separate_images;
  const external = $('external');
  external.hidden = !card?.scryfall_uri?.startsWith('https://scryfall.com/');
  if (!external.hidden) external.href = card.scryfall_uri;
  if (card) rules();
}

async function selectCard(name, manual = true, refresh = false) {
  const seq = ++detailSeq;
  pinned = manual;
  const same = selected === name;
  selected = name;
  if (!same) { face = 0; mode = 'zh'; artLang = 'en'; resetRulings(); }
  card = null;
  // Keep the previous layout in place while the next card loads.
  $('detail').inert = true;
  $('status').textContent = '正在读取 ' + name + '…';
  renderList();
  try {
    const data = await api('card', { name, refresh:refresh ? '1' : '0' });
    if (seq !== detailSeq) return;
    card = data.card;
    if (rulingsId !== card?.id) resetRulings(card?.id);
    vault = data.vault;
    if (!card?.faces[face]) face = 0;
    if (!card?.faces[face]?.image_url_zh) artLang = 'en';
    $('status').textContent = data.error ? '牌面暂不可用 · ' + data.error : '';
    if (data.error) {
      const retry = el('button', '重试');
      retry.onclick = () => selectCard(name, pinned, true);
      $('status').append(retry);
    }
    $('detail').inert = false;
    renderDetail(); assets(); renderList();
    if (refresh) poll();
  } catch (error) {
    if (seq !== detailSeq) return;
    $('detail').hidden = true;
    $('status').textContent = '读取失败 · ' + error.message + '。可点顶部刷新重试。';
  }
}

for (const lang of ['en','zh']) $('art-' + lang).onclick = () => { artLang = lang; renderDetail(); };
$('flip').onclick = () => {
  face = (face + 1) % card.faces.length;
  if (!card.faces[face].image_url_zh) artLang = 'en';
  renderDetail();
};
for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => { mode = b.dataset.mode; rules(); };
$('zoom').onclick = () => { $('large').src = $('art').src; $('lightbox').showModal(); };
$('close').onclick = () => $('lightbox').close();
$('lightbox').onclick = e => { if (e.target === $('lightbox')) $('lightbox').close(); };
$('copy').onclick = async () => {
  const text = $('rule-text').innerText;
  try {
    await navigator.clipboard.writeText(text);
    $('copy-status').textContent = '已复制';
    return;
  } catch { /* A preview iframe can deny the Clipboard API. */ }
  const area = document.createElement('textarea');
  area.readOnly = true;
  area.value = text;
  area.style.cssText = 'position:fixed;left:-9999px;top:0';
  document.body.append(area);
  area.select();
  try { $('copy-status').textContent = document.execCommand('copy') ? '已复制' : '请划选正文复制'; }
  catch { $('copy-status').textContent = '请划选正文复制'; }
  finally { area.remove(); $('copy').focus(); }
};

let options = [], active = -1, searchSeq = 0, debounce;
const input = $('search');
function showOptions() {
  const list = $('suggestions');
  list.hidden = !options.length;
  input.setAttribute('aria-expanded', String(!list.hidden));
  input.removeAttribute('aria-activedescendant');
  list.replaceChildren(...options.map((item, i) => {
    const b = el('button', [item.zh_name, item.en_name].filter(Boolean).join(' · '));
    b.id = 'option-' + i; b.setAttribute('role','option');
    b.setAttribute('aria-selected', String(i === active));
    if (i === active) input.setAttribute('aria-activedescendant', b.id);
    b.onmousedown = e => e.preventDefault();
    b.onclick = () => choose(item.en_name);
    return b;
  }));
  if (active >= 0) $('option-' + active)?.scrollIntoView({ block:'nearest' });
}
function dismiss() { clearTimeout(debounce); searchSeq++; options = []; active = -1; showOptions(); }
function choose(name) { dismiss(); input.value = ''; input.blur(); selectCard(name); }
input.oninput = () => {
  dismiss();
  const q = input.value.trim(), seq = searchSeq;
  if (q) debounce = setTimeout(async () => {
    try {
      const result = await api('search', { q });
      if (seq === searchSeq) { options = result.results; showOptions(); }
    } catch (error) { if (seq === searchSeq) $('status').textContent = error.message; }
  }, 160);
};
input.onblur = dismiss;
input.onkeydown = e => {
  if (e.isComposing) return;
  if (e.key === 'Escape') { dismiss(); input.blur(); }
  if (options.length && ['ArrowDown','ArrowUp'].includes(e.key)) {
    e.preventDefault();
    active = active < 0 ? (e.key === 'ArrowDown' ? 0 : options.length - 1) :
      (active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    showOptions();
  }
  if (e.key === 'Enter' && input.value.trim()) { e.preventDefault(); choose(options[Math.max(0,active)]?.en_name || input.value.trim()); }
};
document.addEventListener('keydown', e => {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.target.closest('input,select,textarea') || $('lightbox').open) return;
  if (e.key === '/') { e.preventDefault(); input.focus(); }
  if (e.key.toLowerCase() === 'f' && !$('detail').inert && !$('detail').hidden && !$('flip').hidden) $('flip').click();
  if (['ArrowUp','ArrowDown'].includes(e.key) && $('conversation').open) {
    const list = visibleCards();
    if (!list.length) return;
    e.preventDefault();
    const index = list.findIndex(current);
    const next = index < 0 ? 0 : (index + (e.key === 'ArrowUp' ? -1 : 1) + list.length) % list.length;
    selectCard(list[next].en_name);
    $('mentions').children[next]?.scrollIntoView({ block:'nearest' });
  }
});
$('sort').onchange = poll;
$('owned').onchange = renderList;
$('stock').onclick = async () => {
  const seq = detailSeq;
  try {
    const result = await api('stock', { name: selected });
    if (seq === detailSeq) { vault = result; assets(); renderDetail(); await poll(true); }
  } catch (error) { $('status').textContent = error.message; }
};
$('refresh').onclick = () => {
  poll();
  if (rulingsBox.open) return loadRulings(true);
  if (selected) return selectCard(selected, pinned, true);
};
$('extract').onclick = async () => {
  try {
    const { cards } = await api('mentions/extract', {}, { text: $('paste-text').value });
    $('paste-result').textContent = '识别到 ' + cards.length + ' 张牌';
    await poll(true);
  } catch (error) { $('paste-result').textContent = error.message; }
};
window.addEventListener('pagehide', () => {
  suspended = true;
  pollSeq++;
  clearTimeout(timer);
  clearTimeout(reconnectTimer);
  streamController?.abort();
  streamController = null;
});
window.addEventListener('pageshow', () => {
  if (suspended) { suspended = false; void poll(); }
});
document.addEventListener('visibilitychange', poll);
const themeQuery = window.matchMedia('(prefers-color-scheme: dark)');
let manualTheme;
try { manualTheme = localStorage.getItem('viewer-theme'); } catch {}
function syncTheme() {
  const theme = manualTheme || (themeQuery.matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
  $('theme').textContent = theme === 'dark' ? '浅色' : '深色';
}
$('theme').onclick = () => {
  manualTheme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('viewer-theme', manualTheme); } catch {}
  syncTheme();
};
syncTheme();
themeQuery.addEventListener('change', syncTheme);
if (host.hidePaste) $('paste').hidden = true;
if (params('card')) selectCard(params('card'));
poll();
