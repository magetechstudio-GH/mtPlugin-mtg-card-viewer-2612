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
const manual = meta('viewer-mode') === 'manual';
if (manual) {
  for (const id of ['nav-decks', 'nav-binders', 'paste', 'conversation']) $(id).hidden = true;
  $('card-tab').textContent = '独立查牌 · 只读';
  $('server-offline').textContent = '独立查牌服务已断开。请在终端用原命令重新启动，本页会自动重连。';
  $('conflict').textContent = '此地址现在属于另一项目，请核对终端显示的查牌链接。';
}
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
    await poll(true);
    if (connection.offline || connection.conflict || suspended || singleton?.isDormant()) return;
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
  if (manual || (connection.streamConnected && !pollRetryDelay) || connection.conflict || connection.offline ||
      document.hidden || suspended || singleton?.isDormant()) return;
  timer = setTimeout(poll, pollRetryDelay || pollInterval);
}

async function poll(listOnly = false) {
  if (manual) return;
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
      cards = result.cards;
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

function deckLink(id, label) {
  if (manual) return el('span', label);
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
  const refreshToken = refresh ? startRefresh(name) : null;
  if (!refresh) syncRefreshButton();
  syncWideLink(name);
  if (refresh) manaSymbols?.resetFailed();
  detail.resetForCard({ keepView: same, refresh });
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
    detail.render(); detail.renderAssets(); renderList();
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
  suspended = true;
  pollSeq++;
  detailSeq++;
  refreshTokens.clear();
  syncRefreshButton();
  clearTimeout(timer);
  clearTimeout(debounce);
  connection.stopStream();
  if ($('lightbox').open) $('lightbox').close();
  detail.clearArt();
}
function onResume() {
  if (connection.conflict) return;
  suspended = false;
  void subscribe();
  if (connection.offline) return;
  if (selected && $('detail').inert) void selectCard(selected, pinned);
  else if (card || vault) detail.render();
  void poll();
}
const singleton = window.MTGViewerSingleton?.createController({
  kind: 'card', scope: manual ? 'manual:' + project : project || 'default', onSuspend, onResume, reportPageState: connection.reportPageState,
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
  if (manual) {
    link.removeAttribute('href');
    link.className = '';
    return;
  }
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
  connection.updateStreamVisibility();
  if (document.hidden) clearTimeout(timer);
  else if (!suspended && !singleton?.isDormant() && !connection.streamConnected) void poll();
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
void subscribe();
