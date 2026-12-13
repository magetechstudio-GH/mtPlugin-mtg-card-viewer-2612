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
const states = { genuine:'正版', proxy:'代牌', in_transit:'在途', in_binder:'在牌册中', unowned:'未持有', untracked:'未追踪' };
const host = window.__MTG_HOST__ || {};
const params = key => new URLSearchParams(location.search).get(key) || new URLSearchParams(host.search).get(key);
const meta = name => document.querySelector('meta[name="' + name + '"]')?.content || '';
const project = params('project') || meta('viewer-project');
const connection = window.createViewerConnection({
  project, host, meta, inactive: () => suspended || singleton?.isDormant(),
  interruptStream: () => streamController?.abort(),
  stop() { clearTimeout(timer); clearTimeout(reconnectTimer); streamController?.abort(); },
  async recover() {
    const retryCard = (cardOfflineFailure || $('detail').inert) ? selected : '';
    const retryPinned = pinned;
    await poll(true);
    if (connection.offline || connection.conflict || suspended || singleton?.isDormant()) return;
    if (retryCard) void selectCard(retryCard, retryPinned);
    else if (selected && (card || vault)) renderDetail();
  },
});
const { request } = connection;
const manaSymbols = window.MTGManaSymbols?.createRenderer({ project, connection });
async function api(path, query = {}, body) {
  const response = await request('/api/' + path, query, body);
  const data = await connection.readJson(response);
  if (!response.ok) throw new Error(data.error || 'HTTP ' + response.status);
  return data;
}

let cards = [], selected = '', pinned = false, card, vault, face = 0, artLang = 'en', mode = 'zh';
let detailSeq = 0, pollSeq = 0, timer, etag = '', boundId = '', serverId = '';
let cardOfflineFailure = false;
const refreshButton = $('refresh');
const refreshTokens = new Map();
function syncRefreshButton() {
  refreshButton.disabled = refreshTokens.has(selected);
}
function startRefresh(name) {
  const token = Symbol();
  refreshTokens.set(name, token);
  syncRefreshButton();
  return token;
}
function finishRefresh(name, token) {
  if (refreshTokens.get(name) === token) refreshTokens.delete(name);
  syncRefreshButton();
}
function refreshRulings() {
  const name = selected;
  const token = rulingsId && startRefresh(name);
  const loading = loadRulings(true);
  if (card || vault) renderDetail();
  if (rulingsId) return loading.finally(() => finishRefresh(name, token));
}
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
    if (c.color_identity) {
      const identity = badge('', 'identity');
      manaSymbols.renderColorIdentity(identity, c.color_identity);
      b.append(identity);
    }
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
  if (host.skipSse || connection.conflict || suspended || singleton?.isDormant()) return;
  if (streamController) return;
  const controller = new AbortController();
  streamController = controller;
  try {
    const response = await request('/api/events', {}, undefined, controller.signal);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    retryMs = 500;
    if (!await connection.connected(controller.signal)) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!controller.signal.aborted) {
      const { value, done } = await connection.read(reader, controller.signal);
      if (done || controller.signal.aborted) break;
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const lines = frame.split('\n');
        const data = lines.find(line => line.startsWith('data:'));
        if (data && lines.includes('event: focus')) applyFocus(JSON.parse(data.slice(5)));
      }
    }
  } catch {
    // Retry below while this page owns the stream.
  } finally {
    controller.abort();
    if (!connection.conflict && !suspended && streamController === controller) {
      reconnectTimer = setTimeout(() => {
        streamController = null;
        void subscribe();
      }, retryMs);
      retryMs = Math.min(retryMs * 2, 10000);
    }
  }
}

async function poll(listOnly = false) {
  if (suspended || connection.conflict) return;
  if (connection.offline) { void subscribe(); return; }
  clearTimeout(timer);
  const seq = ++pollSeq;
  try {
    const result = await api('conversation-cards', { etag, sort:$('sort').value,
      ...(host.getConversationId && { conversationId:host.getConversationId() }) });
    if (seq !== pollSeq) return;
    serverId = result.conversationId;
    if (boundId && serverId !== boundId) {
      lastFocusSeq = 0;
      selected = ''; pinned = false; card = null; vault = null; detailSeq++;
      refreshTokens.clear();
      syncRefreshButton();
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
    if (error.networkOffline) void subscribe();
    if (seq === pollSeq) $('list-status').textContent = '读取对话失败 · ' + error.message;
  } finally {
    if (seq === pollSeq && !connection.conflict && !connection.offline) timer = setTimeout(poll, 1500);
  }
}

function printingLabel(p) {
  const language = { en:'英', zhs:'简中', zht:'繁中', ja:'日' }[p.lang] || p.lang;
  const finish = { nonfoil:'平', foil:'闪', etched:'蚀刻闪', glossy:'亮面' }[p.finish] || p.finish;
  return [p.set_code.toUpperCase() + ' #' + p.collector_number, language, finish].filter(Boolean).join(' · ');
}

function showPrintings(node, rows = [], qty) {
  let remaining = qty;
  for (const p of rows) {
    node.append(el('span', printingLabel(p) + ' ×' + p.qty, 'printing-detail'));
    remaining -= p.qty;
  }
  if (remaining > 0) node.append(el('span', '其余 ' + remaining + ' 张未指定版本', 'printing-detail'));
  return node;
}

function resolveDeckLink(deckId) {
  const id = String(deckId ?? '');
  if (!/^[A-Za-z0-9_]{1,32}$/.test(id)) return { href: '', external: false };
  if (typeof host.deckHref === 'function') {
    try {
      const raw = host.deckHref(id);
      if (typeof raw === 'string' && /^\/(?![/\\])/.test(raw) && !/[\t\r\n]/.test(raw)
          && new URL(raw, location.href).origin === location.origin) return { href: raw, external: false };
    } catch { /* Use the project route if the host cannot provide a link. */ }
  }
  const loopback = !host.inPlaceNav && window.MTGViewerSingleton?.parseLoopbackBrowserUrls(host.browserUrl || meta('viewer-browser-url'));
  if (loopback) return { href: loopback.decksUrl(id), external: true };
  return { href: '/decks?' + new URLSearchParams({ deck: id, ...(project && { project }) }), external: false };
}

function buildDeckHref(deckId) {
  return resolveDeckLink(deckId).href;
}

function deckLink(id, label) {
  const { href, external } = resolveDeckLink(id);
  if (!href) return el('span', label);
  const link = el('a', label, 'deck-link');
  link.href = href;
  if (external) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = '在浏览器套牌页打开';
  } else if (host.inPlaceNav) {
    link.target = '_self';
    link.title = '在套牌页打开';
  } else if (singleton && !singleton.isTopLevel()) {
    link.target = '_self';
    link.title = '在套牌页打开';
  } else {
    link.target = singleton?.isTopLevel() ? singleton.windowTarget('decks') : '_blank';
    link.title = '在套牌页打开';
    link.onclick = e => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      if (singleton?.openPeer('decks', href, { action: 'focus_deck', deckId: id })) e.preventDefault();
    };
  }
  return link;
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
  const hasBinderStock = (vault.binder_entries || []).length > 0 || (vault.binder_items || []).some(row => row.qty >= 1);
  const deck = r => {
    const node = el('p', '', 'asset');
    const label = join([String(r.deck_id ?? ''), r.deck_title || r.deck_short_name]);
    if (label) node.append(deckLink(r.deck_id, label));
    node.append(el('span', (label ? ' · ' : '') + join([r.deck_author,
      r.role === 'commander' ? '指挥官' : '主牌', r.qty + ' 张',
      r.physical_status === 'unowned' ? '' : r.collector_number, r.note])));
    const status = r.physical_status === 'unowned' && hasBinderStock ? 'in_binder' : r.physical_status;
    node.append(badge(states[status] || status, status === 'in_binder' ? 'in-binder' : status));
    return node;
  };
  group('我的套牌', vault.own_deck_cards, r => r.physical_status === 'unowned' ? deck(r) : showPrintings(deck(r), r.printings, r.qty), true);
  group('卡本现货', vault.binder_items, r => {
    const node = el('p', join([r.qty + (r.qty_at_least ? '+' : '') + ' 张', r.bucket, r.collector_number, r.source, r.notes]), 'asset');
    node.append(badge(r.qty_verified ? '已核' : '待核', r.qty_verified ? 'owned' : 'unverified'));
    for (const entry of vault.binder_entries || []) {
      const where = entry.binder_id ? entry.binder_name + ' P' + entry.page + '-#' + entry.pocket : '未入册牌仓';
      const link = el('a', where + ' ×' + entry.qty, 'deck-link');
      wireLink(link, 'binders', entry.binder_id || 'pool');
      node.append(el('span', ' · '), link);
    }
    return showPrintings(node, r.printings, r.qty);
  });
  group('朋友套牌（仅参考，不计入持有）', vault.friend_deck_cards, deck, true);
  group('闲置代牌', vault.idle_proxies, r => showPrintings(el('p', join([r.qty + ' 张', r.status_label, r.notes]), 'asset'), r.printings, r.qty));
  group('在途（ordered）', vault.in_transit_items, r => {
    const node = el('p', join([r.qty + ' 张', r.status_label]), 'asset');
    if (r.target_deck_id != null) node.append(el('span', ' · '), deckLink(r.target_deck_id, String(r.target_deck_id)));
    if (r.note) node.append(el('span', ' · ' + r.note));
    return node;
  });
  const unboundQty = vault.in_transit_items.filter(r => r.target_deck_id == null).reduce((n,r) => n + r.qty, 0);
  if (unboundQty || vault.unbound_transit_printings?.length) {
    box.append(showPrintings(el('p', '未绑定套牌的在途版本', 'asset'), vault.unbound_transit_printings, unboundQty));
  }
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
  const sourceNote = card.zh_source === 'mtgch'
    ? ['mtgch.com', card.zh_print_set_name].filter(Boolean).join(' · ')
    : card.zh_print_set_name;
  const printedLabel = (card.zh_source === 'mtgch' ? '中文规则' : '中文印刷文字') + (sourceNote ? '（' + sourceNote + '）' : '');
  const mixed = chinese && !card.separate_images && !card.faces.every(hasChineseText);
  for (const i of indices) {
    const f = card.faces[i];
    const printed = chinese && hasChineseText(f);
    const label = printed ? printedLabel : '英文 Oracle';
    if (!mixed && i === indices[0]) box.append(el('h3', label));
    if (indices.length > 1) box.append(el('strong', chinese ? f.printed_name || f.name : f.name));
    if (mixed) box.append(el('small', label));
    const text = printed ? cleanPrintedText(card, f) : f.oracle_text;
    const paragraph = el('p');
    manaSymbols.renderText(paragraph, text || '此面无规则文字');
    box.append(paragraph);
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
    rulingsList.append(aiNotice('原文无中文，AI 翻译暂不可用（显示英文原文）', '重试翻译', refreshRulings));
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
    const paragraph = el('p', '', 'ruling-comment');
    manaSymbols.renderText(paragraph, text);
    item.append(paragraph, date);
    rulingsList.append(item);
  }
  if (!rulingsData.rulings.length) rulingsList.append(el('p', '此牌暂无官方规则裁定。', 'rulings-status'));
}

async function loadRulings(refresh = false) {
  if (refresh) manaSymbols?.resetFailed();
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
    retry.onclick = refreshRulings;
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

let artRequest, artObject, artController, printingFallback = false;
const failedPrintingArt = new Set();
async function displayArt(src) {
  if (artRequest === src) return;
  artController?.abort();
  const controller = artController = new AbortController();
  artRequest = src;
  $('art').removeAttribute('src');
  if (artObject) URL.revokeObjectURL(artObject);
  artObject = null;
  if (!src) return;
  try {
    const url = new URL(src, location.href);
    if (url.origin !== location.origin || url.pathname !== '/api/image') return;
    const response = await request(url.pathname, Object.fromEntries(url.searchParams), null, controller.signal);
    if (!response.ok) throw Error();
    const blob = response.blob ? await response.blob() : new Blob([await response.arrayBuffer()]);
    if (!controller.signal.aborted) $('art').src = artObject = URL.createObjectURL(blob);
  } catch {
    if (!controller.signal.aborted) {
      artRequest = null;
      if (artLang === 'printing' && card?.faces[face]?.image_url_en && src !== card.faces[face].image_url_en) {
        failedPrintingArt.add(src);
        printingFallback = true;
        artLang = 'en';
        renderDetail();
      } else $('zoom').hidden = true;
    }
  }
}
function renderDetail() {
  $('detail').hidden = false;
  $('rules').hidden = !card;
  rulingsBox.hidden = !card?.id;
  const f = card?.faces[face];
  const multiFaceShared = card?.faces?.length > 1 && !card.separate_images;
  $('title').textContent = (multiFaceShared ? card.zh_name || f?.printed_name : f?.printed_name || card?.zh_name)
    || vault.zh_name || card?.en_name || selected;
  const manaCost = card?.faces.length > 1 ? f?.mana_cost : f?.mana_cost || card?.mana_cost || vault.mana_cost;
  $('subtitle').textContent = (multiFaceShared ? card.en_name || f?.name : f?.name) || selected;
  manaSymbols.renderManaCost($('mana'), manaCost || '');
  $('mana').hidden = !manaCost;
  $('type-line').textContent = [f?.printed_type_line, f?.type_line].filter(Boolean).join(' · ');
  const traits = $('traits');
  traits.replaceChildren();
  const color = vault.color_identity || card?.color_identity;
  if (color) {
    const identity = badge('', 'identity');
    const icons = el('span', '', 'mana-identity-icons');
    manaSymbols.renderColorIdentity(icons, color);
    identity.append(el('span', '标识色'), icons);
    traits.append(identity);
  }
  if (f?.power != null) traits.append(badge(f.power + '/' + f.toughness));
  if (f?.loyalty != null) traits.append(badge('忠诚 ' + f.loyalty));
  const legality = card?.commander_legal;
  if (legality) traits.append(badge(({ legal: 'EDH 合法', banned: 'EDH 禁牌' })[legality] || 'Commander · ' + legality));
  if (vault.is_game_changer || card?.is_game_changer) traits.append(badge('GC', 'gc'));
  const p = [...(vault.own_deck_cards || []), ...(vault.binder_items || []), ...(vault.idle_proxies || [])]
    .find(row => row.printings?.length)?.printings[0] || vault.unbound_transit_printings?.[0];
  const rawVersionImage = p && '/api/image?' + new URLSearchParams({ set: p.set_code, cn: p.collector_number,
    lang: p.lang || '', face, name: p.en_name || card?.en_name || selected });
  const versionImage = rawVersionImage && !failedPrintingArt.has(rawVersionImage) ? rawVersionImage : null;
  $('art-printing').hidden = !versionImage;
  const selectedArt = artLang === 'printing' && !versionImage ? 'en' : artLang;
  const img = selectedArt === 'printing' ? versionImage : f?.['image_url_' + selectedArt];
  $('zoom').hidden = !img;
  void displayArt(img);
  if (img) $('art').alt = (f?.name || selected) + ({ printing:' 牌册版本卡图', zh:' 中文卡图', en:' 英文卡图' })[selectedArt];
  $('art-en').disabled = !f?.image_url_en;
  $('art-zh').disabled = !f?.image_url_zh;
  for (const lang of ['printing','en','zh']) $('art-' + lang).setAttribute('aria-pressed', String(lang === selectedArt));
  $('flip').hidden = !card?.separate_images;
  const external = $('external');
  external.hidden = !card?.scryfall_uri?.startsWith('https://scryfall.com/');
  if (!external.hidden) external.href = card.scryfall_uri;
  if (card) rules();
}

async function selectCard(name, manual = true, refresh = false) {
  const seq = ++detailSeq;
  cardOfflineFailure = false;
  pinned = manual;
  const same = selected === name;
  selected = name;
  const refreshToken = refresh ? startRefresh(name) : null;
  if (!refresh) syncRefreshButton();
  syncWideLink(name);
  if (refresh) {
    manaSymbols?.resetFailed();
    failedPrintingArt.clear();
    if (printingFallback) { printingFallback = false; artLang = 'printing'; }
    artRequest = null;
  }
  if (!same) { face = 0; mode = 'zh'; printingFallback = false; artLang = 'printing'; resetRulings(); }
  card = null;
  // Keep the previous layout in place while the next card loads.
  $('detail').inert = true;
  $('status').textContent = '正在读取 ' + name + '…';
  renderList();
  try {
    const data = await api('card', { name, refresh:refresh ? '1' : '0' });
    if (seq !== detailSeq) return;
    card = data.card;
    syncWideLink(card?.en_name || selected);
    if (rulingsId !== card?.id) resetRulings(card?.id);
    vault = data.vault;
    if (!card?.faces[face]) face = 0;
    if (artLang === 'zh' && !card?.faces[face]?.image_url_zh) artLang = 'en';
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
    cardOfflineFailure = Boolean(error?.networkOffline);
    $('detail').hidden = true;
    $('status').textContent = '读取失败 · ' + error.message + '。可点顶部刷新重试。';
  } finally {
    if (refreshToken) finishRefresh(name, refreshToken);
  }
}

for (const lang of ['printing','en','zh']) $('art-' + lang).onclick = () => { printingFallback = false; artLang = lang; renderDetail(); };
$('flip').onclick = () => {
  face = (face + 1) % card.faces.length;
  if (artLang === 'zh' && !card.faces[face].image_url_zh) artLang = 'en';
  renderDetail();
};
for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => { mode = b.dataset.mode; rules(); };
$('zoom').onclick = () => { $('large').src = $('art').src; $('lightbox').showModal(); };
$('close').onclick = () => $('lightbox').close();
$('lightbox').onclick = e => { if (e.target === $('lightbox')) $('lightbox').close(); };
$('copy').onclick = async () => {
  const text = window.MTGManaSymbols ? window.MTGManaSymbols.extractText($('rule-text')) : $('rule-text').innerText;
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
  if (singleton?.isDormant()) return;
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
refreshButton.onclick = () => {
  if (refreshButton.disabled) return;
  poll();
  if (rulingsBox.open) {
    if (failedPrintingArt.size) {
      failedPrintingArt.clear();
      if (printingFallback) { printingFallback = false; artLang = 'printing'; }
    }
    return refreshRulings();
  }
  if (selected) return selectCard(selected, pinned, true);
};
$('extract').onclick = async () => {
  try {
    const { cards } = await api('mentions/extract', {}, { text: $('paste-text').value });
    $('paste-result').textContent = '识别到 ' + cards.length + ' 张牌';
    await poll(true);
  } catch (error) { $('paste-result').textContent = error.message; }
};
function onSuspend() {
  suspended = true;
  pollSeq++;
  detailSeq++;
  refreshTokens.clear();
  syncRefreshButton();
  clearTimeout(timer);
  clearTimeout(debounce);
  clearTimeout(reconnectTimer);
  streamController?.abort();
  streamController = null;
  if ($('lightbox').open) $('lightbox').close();
  void displayArt(null);
}
function onResume() {
  if (connection.conflict) return;
  suspended = false;
  if (connection.offline) { void subscribe(); return; }
  if (selected && $('detail').inert) void selectCard(selected, pinned);
  else if (card || vault) renderDetail();
  void poll();
}
const singleton = window.MTGViewerSingleton?.createController({
  kind: 'card', scope: project || 'default', onSuspend, onResume: onResume,
  onCommand(cmd) { if (cmd?.action === 'focus_card' && cmd.card) void selectCard(cmd.card, true); },
  onDormantChange(dormant) {
    const notice = $('singleton-dormant');
    if (notice) notice.hidden = !dormant;
    for (const selector of ['header', 'main']) {
      const section = document.querySelector(selector);
      if (section) section.hidden = dormant;
    }
  },
});
function syncWideLink(cardName = selected) {
  const link = $('open-wide');
  if (!link) return;
  const loopback = window.MTGViewerSingleton?.parseLoopbackBrowserUrls(host.browserUrl || meta('viewer-browser-url'));
  if (!loopback) {
    link.hidden = true;
    link.removeAttribute('href');
    return;
  }
  link.href = loopback.cardUrl(cardName || '');
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.hidden = false;
}
function wireLink(link, kind, binderId) {
  window.MTGViewerSingleton?.wirePeerLink(link, kind, { project, controller: singleton,
    browserUrl: host.browserUrl || meta('viewer-browser-url'), binderId, inPlace: Boolean(host.inPlaceNav) });
}
wireLink($('nav-binders'), 'binders');
wireLink($('nav-decks'), 'decks');
syncWideLink();
const reclaim = $('singleton-reclaim');
if (reclaim) reclaim.onclick = () => singleton?.reclaim();
if (!singleton) {
  window.addEventListener('pagehide', onSuspend);
  window.addEventListener('pageshow', () => { if (suspended) onResume(); });
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !suspended && !singleton?.isDormant()) void poll();
});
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
