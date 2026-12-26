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
const host = window.__MTG_HOST__ || {};
const params = key => new URLSearchParams(location.search).get(key) || new URLSearchParams(host.search).get(key);
const meta = name => document.querySelector('meta[name="' + name + '"]')?.content || '';
const project = params('project') || meta('viewer-project');
const connection = window.createViewerConnection({
  project, host, meta, inactive: () => suspended || singleton?.isDormant(),
  eventQuery: state => singleton?.eventQuery(state),
  stop() { clearTimeout(timer); },
  onEvent: receiveEvent,
  onStreamState: schedulePoll,
  async recover() {
    const retryCard = (cardOfflineFailure || $('detail').inert) ? selected : '';
    const retryPinned = pinned;
    const previousCards = cards;
    await poll(true);
    if (connection.offline || connection.conflict || suspended || singleton?.isDormant()) return;
    if (cards === previousCards && !pollRetryDelay) renderList();
    if (retryCard) void selectCard(retryCard, retryPinned);
    else if (selected && (card || vault)) detail.render();
  },
});
const { request, subscribe } = connection;
const manaSymbols = window.MTGManaSymbols?.createRenderer({ project, connection });
async function api(path, query = {}, body) {
  const response = await request('/api/' + path, query, body);
  const data = await connection.readJson(response);
  if (!response.ok) throw new Error(data.error || 'HTTP ' + response.status);
  return data;
}

let cards = [], selected = '', pinned = false, card, vault;
const detail = window.MTGCardDetail.create({
  state: () => ({ selected, card, vault, selectedSlot: undefined }), api, request, manaSymbols, el, badge, deckLink,
  wireBinderLink: (link, entry) => wireLink(link, 'binders', entry.binder_id || 'pool'),
  missingVaultText: vault => vault.error || '本地牌册未收录',
  versionImage, retryRulings: refreshRulings, untrackedLabel: '未追踪',
});
let detailSeq = 0, pollSeq = 0, timer, etag = '', boundId = '', serverId = '';
const pollInterval = 1500, maxPollRetryDelay = 12000;
let pollRetryDelay = 0;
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
  const token = detail.rulingsId() && startRefresh(name);
  const loading = detail.loadRulings(true);
  if (card || vault) detail.render();
  if (detail.rulingsId()) return loading.finally(() => finishRefresh(name, token));
}
const visibleCards = () => cards.filter(c => !$('owned').checked || c.in_vault_hint === 'owned');
function current(c) {
  const names = [c.en_name, c.en_name.split(' // ')[0]].map(s => s.toLowerCase());
  return names.includes(selected.toLowerCase()) || names.includes(card?.en_name?.toLowerCase());
}
// The rail uses the same authenticated image transport as the large card.
// Only visible thumbnails hold a blob. A compact chip has no image viewport.
const thumbnails = new Map();
function releaseThumbnail(node) {
  const entry = thumbnails.get(node);
  if (!entry) return;
  entry.controller.abort();
  if (entry.url) URL.revokeObjectURL(entry.url);
  node.replaceChildren();
  thumbnails.delete(node);
}
async function loadThumbnail(node) {
  if (suspended || connection.offline || connection.conflict || !node.isConnected || thumbnails.has(node)) return;
  const entry = { controller: new AbortController() };
  thumbnails.set(node, entry);
  const { signal } = entry.controller;
  try {
    const url = new URL(node.dataset.src, location.href);
    if (url.origin !== location.origin || url.pathname !== '/api/image') return;
    const { id, face, lang } = Object.fromEntries(url.searchParams);
    if (!id || face !== '0' || !['en', 'zh'].includes(lang)) return;
    const response = await request('/api/image', { id, face, lang }, null, signal);
    if (!response.ok || signal.aborted) return;
    const blob = response.blob ? await response.blob() : new Blob([await response.arrayBuffer()]);
    if (signal.aborted) return;
    const image = el('img');
    image.alt = '';
    image.decoding = 'async';
    image.onerror = () => image.remove();
    image.src = entry.url = URL.createObjectURL(blob);
    node.append(image);
  } catch { /* Leave the card outline in place when artwork is unavailable. */ }
}
const thumbObserver = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (isIntersecting) void loadThumbnail(target);
    else releaseThumbnail(target);
  }
});
function clearThumbnails() {
  thumbObserver.disconnect();
  for (const node of thumbnails.keys()) releaseThumbnail(node);
}

function syncSelection(reveal = false) {
  const list = visibleCards();
  const index = list.findIndex(current);
  const rows = $('mentions').children;
  $('previous').hidden = $('next').hidden = !list.length || (index >= 0 && list.length === 1);
  for (let i = 0; i < rows.length; i++) rows[i].setAttribute('aria-pressed', String(i === index));
  if (index < 0) return;
  if (card || vault) {
    const cost = card?.faces.length > 1 ? card.faces[0].mana_cost : card?.faces[0]?.mana_cost || card?.mana_cost || vault?.mana_cost;
    if (cost && cost !== list[index].mana_cost) {
      list[index].mana_cost = cost;
      manaSymbols.renderManaCost(rows[index].querySelector('.mention-cost'), cost);
    }
  }
  if (reveal) rows[index].scrollIntoView({ block:'nearest', inline:'nearest', container:'nearest' });
}
function renderList() {
  $('count').textContent = cards.length;
  const focused = document.activeElement?.dataset?.mention;
  clearThumbnails();
  const rows = visibleCards().map(c => {
    const b = el('button', '', 'mention');
    b.dataset.mention = c.en_name;
    const name = el('span', '', 'name');
    b.title = name.title = [c.zh_name, c.en_name].filter(Boolean).join(' · ');
    name.append(el('span', c.zh_name || c.en_name, 'zh'));
    if (c.zh_name) name.append(el('span', c.en_name, 'en'));
    const info = el('span', '', 'mention-info');
    const cost = el('span', '', 'mention-cost');
    cost.title = '法术力费用';
    manaSymbols.renderManaCost(cost, c.mana_cost);
    info.append(cost);
    if (c.color_identity) {
      const identity = badge('', 'identity');
      identity.title = '标识色';
      manaSymbols.renderColorIdentity(identity, c.color_identity);
      info.append(identity);
    }
    info.append(badge(hints[c.in_vault_hint] || hints.none, c.in_vault_hint));
    if (c.is_game_changer) info.append(badge('GC', 'gc'));
    const thumb = el('span', '', 'mention-thumb');
    thumb.setAttribute('aria-hidden', 'true');
    if (c.image_url) {
      thumb.dataset.src = c.image_url;
      thumbObserver.observe(thumb);
    }
    b.append(name, info, thumb);
    b.onclick = () => selectCard(c.en_name);
    return b;
  });
  $('mentions').replaceChildren(...rows);
  rows.find(b => b.dataset.mention === focused)?.focus({ preventScroll:true });
  $('list-status').textContent = rows.length ? '' : cards.length ? '本对话暂无已持有的牌。' : '当前对话暂未检测到万智牌。可搜索中英文牌名，或按 / 开始查牌。';
  $('start-search').hidden = Boolean(selected || rows.length);
  syncSelection(true);
}
function stepCard(delta, moveFocus = false) {
  const list = visibleCards();
  if (!list.length) return;
  const index = list.findIndex(current);
  const next = index < 0 ? 0 : (index + delta + list.length) % list.length;
  if (moveFocus) $('mentions').children[next].focus({ preventScroll:true });
  return selectCard(list[next].en_name);
}
$('previous').onclick = () => stepCard(-1);
$('next').onclick = () => stepCard(1);
$('conversation').ontoggle = () => syncSelection(true);
$('art').onerror = () => { if ($('art').src) $('zoom').hidden = true; };
let lastFocusSeq = 0, hasSnapshot = false, suspended = false, extracting = 0;
function applyFocus(focus, keepSelection = false) {
  if (!focus?.card || !(focus.seq > lastFocusSeq)) return;
  lastFocusSeq = focus.seq;
  if (!keepSelection) selectCard(focus.card);
}

function receiveEvent(event, data) {
  if (singleton?.receive(event, data)) return;
  if (event === 'focus') applyFocus(data);
  if (event === 'snapshot') {
    applyFocus(data.focus, !hasSnapshot && pinned);
    hasSnapshot = true;
  }
  if (event === 'snapshot' || event === 'mentions_changed' || event === 'binder_updated') void poll(extracting > 0);
}
function schedulePoll() {
  clearTimeout(timer);
  if ((connection.streamConnected && !pollRetryDelay) || connection.conflict || connection.offline ||
      document.hidden || suspended || singleton?.isDormant()) return;
  timer = setTimeout(poll, pollRetryDelay || pollInterval);
}

async function poll(listOnly = false) {
  if (suspended || connection.conflict || connection.offline) return;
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
    if (!result.unchanged) {
      etag = result.etag;
      cards = result.cards.map(row => ({ ...row }));
      renderList();
      const latest = visibleCards().reduce((best, c) =>
        !best || c.last_step > best.last_step || (c.last_step === best.last_step && c.last_order > best.last_order) ? c : best, null);
      if (listOnly !== true && !lastFocusSeq && !pinned && latest && latest.en_name !== selected) selectCard(latest.en_name, false);
    } else if (pollRetryDelay) renderList();
    pollRetryDelay = 0;
  } catch (error) {
    if (seq === pollSeq) {
      pollRetryDelay = Math.min(pollRetryDelay * 2 || pollInterval, maxPollRetryDelay);
      $('list-status').textContent = '读取对话失败 · ' + error.message;
    }
  } finally {
    if (seq === pollSeq) schedulePoll();
  }
}

function resolveDeckLink(deckId) {
  const id = String(deckId ?? '');
  if (!/^[A-Za-z0-9_]{1,32}$/.test(id)) return '';
  if (typeof host.deckHref === 'function') {
    try {
      const raw = host.deckHref(id);
      if (typeof raw === 'string' && /^\/(?![/\\])/.test(raw) && !/[\t\r\n]/.test(raw)
          && new URL(raw, location.href).origin === location.origin) return raw;
    } catch { /* Use the project route if the host cannot provide a link. */ }
  }
  return '/decks?' + new URLSearchParams({ deck: id, ...(project && { project }) });
}

function deckLink(id, label) {
  const href = resolveDeckLink(id);
  if (!href) return el('span', label);
  const link = el('a', label, 'deck-link');
  if (window.MTGViewerSingleton) {
    window.MTGViewerSingleton.wirePeerTarget(link, 'decks', {
      href, controller: singleton, inPlace: Boolean(host.inPlaceNav),
      command: { action: 'focus_deck', deckId: id }, title: '在套牌页打开',
    });
  } else {
    link.href = href;
    link.title = '在套牌页打开';
    link.target = host.inPlaceNav ? '_self' : '_blank';
    if (!host.inPlaceNav) {
      link.rel = 'noopener noreferrer';
      link.onclick = () => true; // Leave navigation to the native link without the singleton script.
    }
  }
  return link;
}

function versionImage({ vault, face, card, selected }) {
  const p = [...(vault.own_deck_cards || []), ...(vault.binder_items || []), ...(vault.idle_proxies || [])]
    .find(row => row.printings?.length)?.printings[0] || vault.unbound_transit_printings?.[0];
  return p && '/api/image?' + new URLSearchParams({ set: p.set_code, cn: p.collector_number,
    lang: p.lang || '', face, name: p.en_name || card?.en_name || selected });
}

async function selectCard(name, manual = true, refresh = false) {
  const seq = ++detailSeq;
  cardOfflineFailure = false;
  pinned = manual;
  const same = selected === name;
  selected = name;
  $('start-search').hidden = true;
  const refreshToken = refresh ? startRefresh(name) : null;
  if (!refresh) syncRefreshButton();
  if (refresh) manaSymbols?.resetFailed();
  detail.resetForCard({ keepView: same, refresh });
  card = null; vault = null;
  // Keep the previous layout in place while the next card loads.
  $('detail').inert = true;
  $('status').textContent = '正在读取 ' + name + '…';
  if (refresh) renderList();
  else syncSelection(true);
  try {
    const data = await api('card', { name, refresh:refresh ? '1' : '0' });
    if (seq !== detailSeq) return;
    card = data.card;
    detail.syncCardId(card?.id);
    vault = data.vault;
    detail.syncFace();
    $('status').textContent = data.error ? '牌面暂不可用 · ' + data.error : '';
    if (data.error) {
      const retry = el('button', '重试');
      retry.onclick = () => selectCard(name, pinned, true);
      $('status').append(retry);
    }
    $('detail').inert = false;
    detail.render(); detail.renderAssets(); syncSelection();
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


let options = [], active = -1, searchSeq = 0, debounce;
const input = $('search');
$('start-search').onclick = () => input.focus();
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
  const inList = e.target.closest('.mention');
  const vertical = ['ArrowUp','ArrowDown'].includes(e.key);
  const horizontal = ['ArrowLeft','ArrowRight'].includes(e.key);
  if ((vertical && ($('conversation').open || inList)) || (horizontal && inList)) {
    if (!$('mentions').children.length) return;
    e.preventDefault();
    stepCard(e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 1, Boolean(inList));
  }
});
$('sort').onchange = poll;
$('owned').onchange = renderList;
$('stock').onclick = async () => {
  const seq = detailSeq;
  try {
    const result = await api('stock', { name: selected });
    if (seq === detailSeq) { vault = result; detail.renderAssets(); detail.render(); await poll(true); }
  } catch (error) { $('status').textContent = error.message; }
};
refreshButton.onclick = () => {
  if (refreshButton.disabled) return;
  poll();
  if ($('rulings-box').open) {
    detail.retryFailedPrintingArt();
    return refreshRulings();
  }
  if (selected) return selectCard(selected, pinned, true);
};
$('extract').onclick = async () => {
  extracting++;
  try {
    const { cards } = await api('mentions/extract', {}, { text: $('paste-text').value });
    $('paste-result').textContent = '识别到 ' + cards.length + ' 张牌';
    await poll(true);
  } catch (error) { $('paste-result').textContent = error.message; }
  finally { extracting--; }
};
function onSuspend() {
  detail.hideKeywordTooltip?.();
  suspended = true;
  pollSeq++;
  detailSeq++;
  refreshTokens.clear();
  syncRefreshButton();
  clearTimeout(timer);
  clearTimeout(debounce);
  connection.stopStream();
  if ($('lightbox').open) $('lightbox').close();
  clearThumbnails();
  detail.clearArt();
}
function onResume() {
  if (connection.conflict) return;
  suspended = false;
  void subscribe();
  if (connection.offline) return;
  renderList();
  if (selected && $('detail').inert) void selectCard(selected, pinned);
  else if (card || vault) detail.render();
  void poll();
}
const singleton = window.MTGViewerSingleton?.createController({
  kind: 'card', scope: project || 'default', onSuspend, onResume, reportPageState: connection.reportPageState,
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
function wireLink(link, kind, binderId) {
  window.MTGViewerSingleton?.wirePeerLink(link, kind, { project, controller: singleton,
    binderId, inPlace: Boolean(host.inPlaceNav) });
}
wireLink($('nav-binders'), 'binders');
wireLink($('nav-decks'), 'decks');
const reclaim = $('singleton-reclaim');
if (reclaim) reclaim.onclick = () => singleton?.reclaim();
if (!singleton) {
  window.addEventListener('pagehide', onSuspend);
  window.addEventListener('pageshow', () => { if (suspended) onResume(); });
}
document.addEventListener('visibilitychange', () => {
  connection.updateStreamVisibility();
  if (document.hidden) clearTimeout(timer);
  else if (!suspended && !singleton?.isDormant() && !connection.streamConnected) void poll();
});
if (host.hidePaste) $('paste').hidden = true;
// Keep in sync with cardName() in viewer_singleton.js (app.js may run without viewer_singleton.js).
function sanitizeCardParam(raw) {
  if (typeof raw !== 'string' || /[\r\n\t\0]/.test(raw)) return '';
  const name = raw.trim();
  return name.length <= 200 ? name : '';
}
const initialCard = sanitizeCardParam(params('card'));
if (initialCard) selectCard(initialCard);
poll();
void subscribe();
