'use strict';
const $ = id => document.getElementById(id);
const el = (tag, text = '', cls = '') => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const badge = (text, cls = '') => el('span', text, 'badge ' + cls);
const states = { genuine:'正版', proxy:'代牌', in_transit:'在途', in_binder:'在牌册中', unowned:'未持有', untracked:'牌友' };
const host = window.__MTG_HOST__ || {};
const params = key => new URLSearchParams(location.search).get(key) || new URLSearchParams(host.search).get(key);
const meta = name => document.querySelector('meta[name="' + name + '"]')?.content || '';
const project = params('project') || meta('viewer-project');
const connection = window.createViewerConnection({
  project, host, meta, inactive: () => hiddenPage || singleton?.isDormant(),
  interruptStream: () => eventController?.abort(),
  stop() {
    cancelMetaRefresh(); clearInterval(pollTimer); clearTimeout(reconnect); eventController?.abort();
    $('token-notice').hidden = $('save-token-reload').hidden = true;
  },
  recover() {
    if (!hasDirtyDraft() && !document.querySelector('dialog[open]')) safeReloadPage();
    else $('token-notice').hidden = false;
  },
});
const { request } = connection;
const manaSymbols = window.MTGManaSymbols?.createRenderer({ project, connection });
async function api(path, query = {}, body) {
  const response = await request('/api/' + path, query, body);
  const data = await connection.readJson(response);
  if (path === 'binders/apply' && response.status === 409 && !data.error_code) connection.showConflict();
  if (!response.ok) throw Object.assign(new Error(data.error || 'HTTP ' + response.status), { code: data.error_code, status: response.status });
  return data;
}

const modal = $('card-modal');
let visible = [], hiddenPage = false, eventController, reconnect;
let selected = '', card, vault, face = 0, artLang = 'en', mode = 'zh', modalSeq = 0;
const pressed = (b, value) => b.setAttribute('aria-pressed', String(value));
const images = new Map(), requests = new Map(), nearby = new Set(), failed = new Set();
const observer = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (entry.isIntersecting && entry.target.isConnected) nearby.add(entry.target);
    else nearby.delete(entry.target);
  }
  pumpImages();
}, { rootMargin:'250px' });

function abortGrid() {
  for (const controller of requests.values()) controller.abort();
}
function clearImages() {
  abortGrid();
  observer.disconnect();
  nearby.clear();
  failed.clear();
  for (const object of images.values()) URL.revokeObjectURL(object);
  images.clear();
}
function putImage(node, src) {
  if (!node.querySelector('img.card-art')) {
    const img = el('img', '', node.className === 'list-card' ? 'card-art preview' : 'card-art');
    img.alt = '';
    img.src = src;
    node.append(img);
  }
}
async function fetchImage(src, controller) {
  try {
    const url = new URL(src, location.href);
    if (url.origin !== location.origin || url.pathname !== '/api/image') throw Error('无效卡图地址');
    const response = await request(url.pathname, Object.fromEntries(url.searchParams), null, controller.signal);
    if (!response.ok) throw Error('卡图不可用');
    const blob = response.blob ? await response.blob() : new Blob([await response.arrayBuffer()]);
    if (!controller.signal.aborted) images.set(src, URL.createObjectURL(blob));
  } catch { if (!controller.signal.aborted) failed.add(src); }
  finally { requests.delete(src); pumpImages(); }
}
function pumpImages() {
  if (modal.open || hiddenPage) return;
  for (const node of nearby) {
    if (failed.has(node.dataset.src)) {
      node.dataset.src = [node.dataset.fallback,node.dataset.last].find(src => src && !failed.has(src)) || '';
    }
    const src = node.dataset.src;
    if (!node.isConnected || !src || failed.has(src)) continue;
    if (images.has(src)) putImage(node, images.get(src));
    else if (requests.size < 4 && !requests.has(src)) {
      const controller = new AbortController();
      requests.set(src, controller);
      void fetchImage(src, controller);
    }
  }
}
function safeExternalLink(value, hostname) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password &&
        (!hostname || url.host === hostname)) return url.href;
  } catch {}
  return '';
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


function deckLink(id, label) {
  if (!/^[A-Za-z0-9_]{1,32}$/.test(String(id))) return el('span', label);
  const link = el('a', label, 'deck-link');
  const sameOrigin = '/decks?' + new URLSearchParams({ deck:id, ...(project && {project}) });
  if (host.inPlaceNav) {
    link.href = sameOrigin;
    link.target = '_self';
    return link;
  }
  const urls = window.MTGViewerSingleton.parseLoopbackBrowserUrls(host.browserUrl || meta('viewer-browser-url'));
  link.href = urls ? urls.decksUrl(String(id)) : sameOrigin;
  if (urls) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }
  if (singleton && !singleton.isTopLevel()) {
    link.target = '_self';
    return link;
  }
  link.target = singleton ? singleton.windowTarget('decks') : '_blank';
  link.rel = 'noopener noreferrer';
  link.onclick = e => {
    if (!e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0 &&
        singleton?.openPeer('decks', link.href, {action:'focus_deck', deckId:String(id)})) e.preventDefault();
  };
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
    box.append(el('p', [vault.error_code, vault.error].filter(Boolean).join(' · ') || '本地牌册未收录', 'asset'));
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
      link.href = '/binders?' + new URLSearchParams({binder:entry.binder_id || 'pool', ...(project && {project})});
      link.onclick = event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault(); modal.close(); focusScope(entry.binder_id || 'pool', entry.page);
      };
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
  const rawVersionImage = face ? selectedSlot?.printing_image_url_back : selectedSlot?.printing_image_url;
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
  const href = safeExternalLink(card?.scryfall_uri, 'scryfall.com');
  external.hidden = !href;
  if (href) external.href = href;
  else external.removeAttribute('href');
  if (card) rules();
}


function resolveCardLink(cardName) {
  const raw = String(cardName || '');
  const name = raw.trim();
  if (!name || name.length > 200 || /[\r\n\t\0]/.test(raw)) return null;
  const loopback = !host.inPlaceNav && window.MTGViewerSingleton?.parseLoopbackBrowserUrls(host.browserUrl || meta('viewer-browser-url'));
  if (loopback) return { href: loopback.cardUrl(name), external: true };
  return { href: '/?' + new URLSearchParams({ card: name, ...(project && { project }) }), external: false };
}
function syncSingleLink(cardName) {
  const link = $('open-single');
  if (!link) return;
  const target = resolveCardLink(cardName);
  link.onclick = null;
  link.hidden = !target;
  if (!target) { link.removeAttribute('href'); return; }
  link.href = target.href;
  if (target.external) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = '在浏览器单卡页打开';
    return;
  }
  if (host.inPlaceNav) {
    link.target = '_self';
    link.removeAttribute('rel');
    link.title = '在单卡页打开';
    return;
  }
  if (singleton && !singleton.isTopLevel()) {
    link.target = '_self';
    link.removeAttribute('rel');
    link.title = '在单卡页打开';
    return;
  }
  link.target = singleton?.isTopLevel() ? singleton.windowTarget('card') : '_blank';
  link.removeAttribute('rel');
  link.title = '在单卡页打开';
  link.onclick = e => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (singleton?.openPeer('card', target.href, { action: 'focus_card', card: String(cardName).trim() })) {
      e.preventDefault();
      modal.close();
    }
  };
}

let navigation = [], selectedSlot;
const refreshButton = $('refresh');
const refreshTokens = new Map();
function syncRefreshButton() {
  refreshButton.disabled = refreshTokens.has(selected);
}
function clearRefreshes() {
  refreshTokens.clear();
  syncRefreshButton();
}
async function openCard(name, refresh = false, slot) {
  syncSingleLink(name);
  if (!refresh) selectedSlot = slot || visible.find(c => c.en_name === name);
  const seq = ++modalSeq;
  if (!modal.open) {
    refreshTokens.clear();
    modalBase = captureServerBase();
    navigation = visible.slice();
    if (!navigation.includes(selectedSlot)) navigation = [selectedSlot];
    modal.showModal();
    abortGrid();
  }
  const index = navigation.indexOf(selectedSlot);
  $('position').textContent = '第 ' + (index + 1) + ' / ' + navigation.length + ' 张';
  $('previous').disabled = index <= 0; $('next').disabled = index >= navigation.length - 1;
  if (refresh) {
    failedPrintingArt.clear();
    if (printingFallback) { printingFallback = false; artLang = 'printing'; }
  }
  if (name !== selected || !refresh) { face = 0; mode = 'zh'; printingFallback = false; artLang = 'printing'; resetRulings(); }
  void displayArt(null);
  selected = name; card = null; $('detail').hidden = true;
  $('status').textContent = '正在读取 ' + name + '…';
  const refreshToken = refresh ? Symbol() : null;
  if (refreshToken) refreshTokens.set(name, refreshToken);
  syncRefreshButton();
  try {
    const result = await api('card', { name, refresh: refresh ? '1' : '0' });
    if (seq !== modalSeq) return;
    card = result.card; vault = result.vault;
    const refreshRulings = refresh && rulingsBox.open && card?.id;
    if (rulingsId !== card?.id) resetRulings(card?.id);
    if (!card?.faces[face]) face = 0;
    if (artLang === 'zh' && !card?.faces[face]?.image_url_zh) artLang = 'en';
    $('status').textContent = result.error ? '牌面暂不可用 · ' + result.error : '';
    if (refreshRulings) rulingsBox.open = true;
    else if (refresh) manaSymbols?.resetFailed();
    const loading = refreshRulings ? loadRulings(true) : null;
    renderDetail(); assets();
    document.querySelector('.info-pane').scrollTop = 0;
    if (loading) await loading;
  } catch (e) {
    if (seq === modalSeq) $('status').textContent = e.message;
  } finally {
    if (refreshToken) {
      if (refreshTokens.get(name) === refreshToken) refreshTokens.delete(name);
      syncRefreshButton();
    }
  }
}
modal.onclose = () => {
  if (modal.open) return;
  clearRefreshes();
  syncSingleLink('');
  ++modalSeq; resetRulings(); void displayArt(null); pumpImages();
};
modal.onclick = e => { if (e.target === modal) modal.close(); };
$('previous').onclick = () => previewEntry(navigation[navigation.indexOf(selectedSlot)-1]);
$('next').onclick = () => previewEntry(navigation[navigation.indexOf(selectedSlot)+1]);
$('dismiss').onclick = () => modal.close();
refreshButton.onclick = () => {
  if (!refreshButton.disabled) return openCard(selected, true);
};
$('stock').onclick = async () => {
  const seq = modalSeq;
  try {
    const result = await api('stock', { name:selected });
    if (seq === modalSeq) { vault = result; assets(); renderDetail(); }
  } catch (e) { if (seq === modalSeq) $('status').textContent = e.message; }
};
for (const lang of ['printing','en','zh']) $('art-' + lang).onclick = () => { printingFallback = false; artLang = lang; renderDetail(); };
$('flip').onclick = () => {
  face = (face + 1) % card.faces.length;
  if (artLang === 'zh' && !card.faces[face].image_url_zh) artLang = 'en';
  renderDetail();
};
for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => { mode = b.dataset.mode; rules(); };
$('zoom').onclick = () => { if (!artObject) return; $('large').src = artObject; $('lightbox').showModal(); };
$('close').onclick = () => $('lightbox').close();
$('lightbox').onclick = e => { if (e.target === $('lightbox')) $('lightbox').close(); };
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* Try the selection-based clipboard API. */ }
  const area = document.createElement('textarea');
  try {
    area.readOnly = true;
    area.value = text;
    area.className = 'clipboard-fallback';
    document.body.append(area);
    area.select();
    return document.execCommand('copy');
  } catch { return false; }
  finally { area.remove(); }
}
$('copy').onclick = async () => {
  const text = window.MTGManaSymbols ? window.MTGManaSymbols.extractText($('rule-text')) : $('rule-text').innerText;
  $('copy-status').textContent = await copyText(text) ? '已复制' : '请划选正文复制';
  $('copy').focus();
};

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
window.addEventListener('storage', e => {
  if (e.key === 'viewer-theme') { manualTheme = e.newValue; syncTheme(); }
});

let copyFeedbackTimer;
function syncWideLink(currentScope) {
  const link = $('open-wide'), copy = $('copy-wide');
  clearTimeout(copyFeedbackTimer);
  copy.textContent = '复制大屏链接';
  const fallback = $('wide-url-fallback');
  fallback.hidden = true;
  fallback.value = '';
  link.hidden = copy.hidden = true;
  link.removeAttribute('href');
  const base = host.browserUrl || meta('viewer-browser-url');
  const urls = window.MTGViewerSingleton?.parseLoopbackBrowserUrls(base);
  if (!urls) return;
  link.href = urls.bindersUrl(currentScope);
  link.hidden = copy.hidden = false;
}

$('copy-wide').onclick = async () => {
  const button = $('copy-wide'), link = $('open-wide');
  if (link.hidden) return;
  const href = link.href;
  const copied = await copyText(href);
  if (link.hidden || link.href !== href) return;
  const fallback = $('wide-url-fallback');
  fallback.hidden = copied;
  if (!copied) {
    fallback.value = href;
    fallback.focus();
    fallback.select();
  }
  button.textContent = copied ? '已复制' : '请手动复制';
  clearTimeout(copyFeedbackTimer);
  copyFeedbackTimer = setTimeout(() => { button.textContent = '复制大屏链接'; }, 1500);
};


const initialBinder = params('binder');
let scope = initialBinder || 'pool', view = 'list', pageNumber = 1;
let server = { binders:[], entries:[], state_revision:null };
let model = server, readOnly = true, dormant = false, saving = false, snapshotRequest = 0;
let quick = 'all', pageGroups = [], external = false, verified = '', pollTimer, metaTimer;
let metaGeneration = 0;
const colors = new Set(), cmcs = new Set();
const deckStatuses = new Set();
const draftKey = 'mtg-binder-draft:' + (project || 'default');
let draft = { revision:null, items:[] };
try {
  const saved = JSON.parse(sessionStorage.getItem(draftKey));
  if (saved?.items?.length && typeof saved.revision === 'string') draft = saved;
} catch {}
const hasDirtyDraft = () => draft.items.length > 0;
const preventUnload = e => { e.preventDefault(); e.returnValue = ''; };
let protecting = false;
function protectDraft() {
  if (protecting === hasDirtyDraft()) return;
  protecting = hasDirtyDraft();
  if (protecting) window.addEventListener('beforeunload', preventUnload);
  else window.removeEventListener('beforeunload', preventUnload);
}
protectDraft();
function persist(operationsChanged = true) {
  if (operationsChanged) verified = '';
  protectDraft();
  try {
    if (hasDirtyDraft()) sessionStorage.setItem(draftKey, JSON.stringify(draft));
    else sessionStorage.removeItem(draftKey);
    return true;
  } catch { $('binder-status').textContent = '浏览器无法保存会话草稿，请在关闭页面前确认保存。'; return false; }
}
function safeReloadPage() {
  if (connection.conflict) return;
  if (!persist(false) && hasDirtyDraft()) return;
  const url = new URL(location.href);
  if (project && !url.searchParams.has('project')) {
    url.searchParams.set('project', project);
    history.replaceState(null, '', url);
  }
  window.removeEventListener('beforeunload', preventUnload);
  protecting = false;
  (host.reload || (() => location.reload()))();
}
$('token-reload').onclick = $('save-token-reload').onclick = safeReloadPage;
const option = (value, label) => { const node = el('option', label); node.value = value; return node; };
function button(label, action, cls) {
  const node = el('button', label, cls);
  node.type = 'button'; node.onclick = action;
  return node;
}
const canEdit = () => !readOnly && !dormant && !saving;
function editButton(label, action) {
  const node = button(label, () => { if (canEdit()) action(); });
  node.disabled = !canEdit(); return node;
}
const sum = rows => rows.reduce((n, row) => n + row.qty, 0);
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const labelOf = row => [row.zh_name, row.en_name].filter(Boolean).join(' · ');
const printOf = row => row.set_code && row.collector_number ? printingLabel(row) : '未指定版本';
const binderBy = id => model.binders.find(b => b.binder_id === id);
const isDeckEntry = row => row?.entry_kind === 'deck' || Boolean(row?.read_only);
const entryScope = row => isDeckEntry(row) ? 'decks' : (row?.binder_id || 'pool');
const deckLabel = row => [String(row.deck_id ?? ''), row.deck_title || row.deck_short_name].filter(Boolean).join(' · ') || '未知套牌';
const scopeName = id => binderBy(id)?.name || (id === 'all' ? '全部馆藏' : id === 'decks' ? '套牌池' : '未入册牌仓');
const where = e => isDeckEntry(e) ? deckLabel(e) : e.binder_id ? scopeName(e.binder_id) + ' P' + e.page + '-#' + e.pocket : '未入册牌仓';
const slotOf = ({binder_id,page,pocket}) => ({binder_id,page,pocket});
const pool = {binder_id:null,page:null,pocket:null};
const inSlot = (a,b) => !isDeckEntry(a) && !isDeckEntry(b) && a.binder_id === b.binder_id && a.page === b.page && a.pocket === b.pocket;
const order = (a,b) => a.page-b.page || a.pocket-b.pocket || a.slot_order-b.slot_order || a.entry_id.localeCompare(b.entry_id);
const occupants = (rows,loc) => rows.filter(e => !isDeckEntry(e) && inSlot(e,loc)).sort(order);
const entryFields = ['en_name','qty','set_code','collector_number','lang','finish','note','binder_id','page','pocket','slot_order'];
const binderFields = ['name','page_rows','page_cols','pages','notes','sort_order'];
const pick = (row,fields) => row ? Object.fromEntries(fields.map(k => [k,row[k] ?? null])) : null;
function snapshotFor(op, state) {
  // Capture only values this operation will replace. Cache enrichment does not change these values.
  const entry = state.entries.find(e => e.entry_id === op.entry_id);
  const binder = state.binders.find(b => b.binder_id === op.binder_id);
  const snap = {};
  if (op.entry_id) {
    const fields = op.op === 'update_entry' ? entryFields.filter(k => Object.hasOwn(op,k) && (k !== 'en_name' || op.en_name !== entry?.en_name))
      : op.op === 'move_entry' ? ['binder_id','page','pocket'] : entryFields;
    snap.entry = pick(entry,fields);
  }
  if (op.op === 'create_binder' || (op.op === 'update_binder' && op.name)) {
    snap.nameOwner = state.binders.find(b => b.binder_id !== op.binder_id && b.name.toLowerCase() === op.name.toLowerCase())?.binder_id || null;
  }
  if (op.binder_id && !op.binder_id.startsWith('tmp_')) {
    const fields = op.op === 'delete_binder' ? binderFields : op.op === 'update_binder'
      ? binderFields.filter(k => Object.hasOwn(op,k)) : ['pages','page_rows','page_cols'];
    snap.binder = pick(binder,fields);
    if (op.op === 'delete_binder' || op.layout_mode === 'reflow' || ['pages','page_rows','page_cols'].some(k => k in op)) {
      snap.contents = state.entries.filter(e => !isDeckEntry(e) && e.binder_id === op.binder_id).sort(order)
        .map(e => [e.entry_id,e.page,e.pocket,e.slot_order,...(op.op === 'delete_binder' ? [e.qty] : [])]);
    }
  }
  if (op.op === 'reorder_slot') snap.ids = occupants(state.entries,op).map(e => e.entry_id);
  return snap;
}
function virtualState(items = draft.items) {
  const binders = server.binders.map(b => ({...b})), entries = server.entries.map(e => ({...e}));
  const spill = new Map(), deleted = new Set();
  for (const {op,metadata} of items) {
    const binder = binders.find(b => b.binder_id === op.binder_id);
    const entry = entries.find(e => !isDeckEntry(e) && e.entry_id === op.entry_id);
    switch (op.op) {
      case 'create_binder':
        binders.push({...op,binder_id:op.tmp_id}); break;
      case 'update_binder': {
        if (!binder) break;
        Object.assign(binder,op);
        if ('overflow' in op) spill.set(op.binder_id,op.overflow);
        if (op.layout_mode === 'reflow') {
          const slots = new Map(), size = binder.page_rows * binder.page_cols;
          for (const row of entries.filter(e => !isDeckEntry(e) && e.binder_id === op.binder_id).sort(order)) {
            const key = row.page + '/' + row.pocket;
            if (!slots.has(key)) slots.set(key,slots.size);
            row.page = Math.floor(slots.get(key)/size)+1; row.pocket = slots.get(key)%size+1;
          }
        }
        break;
      }
      case 'delete_binder': deleted.add(op.binder_id); break;
      case 'add_entry': {
        const example = entries.find(e => e.en_name === op.en_name);
        entries.push({...pick(example,['zh_name','cmc','type_line','primary_category','mana_cost','color_identity','image_url_en','image_url_zh','is_game_changer','separate_images']),
          ...metadata,...op,entry_id:op.tmp_id,slot_order:(occupants(entries,op).at(-1)?.slot_order ?? -1)+1,dirty:true});
        break;
      }
      case 'delete_entry': if (entry) entries.splice(entries.indexOf(entry),1); break;
      case 'update_entry': if (entry) Object.assign(entry,op,{dirty:true}); break;
      case 'move_entry': if (entry) Object.assign(entry,slotOf(op),{slot_order:(occupants(entries,op).at(-1)?.slot_order ?? -1)+1,dirty:true}); break;
      case 'reorder_slot': {
        const positions = new Map(op.entry_ids.map((id,i) => [id,i]));
        for (const row of entries) if (!isDeckEntry(row) && positions.has(row.entry_id)) Object.assign(row,{slot_order:positions.get(row.entry_id),dirty:true});
        break;
      }
    }
  }
  for (const row of entries) {
    if (isDeckEntry(row)) continue;
    const b = binders.find(b => b.binder_id === row.binder_id);
    if (b && (deleted.has(b.binder_id) || (spill.get(b.binder_id) === 'pool' &&
        (row.page > b.pages || row.pocket > b.page_rows*b.page_cols)))) Object.assign(row,pool,{dirty:true});
    if (row.dirty) {
      const q = new URLSearchParams({set:row.set_code,cn:row.collector_number,lang:row.lang || '',face:'0',name:row.en_name});
      row.printing_image_url = row.set_code ? '/api/image?' + q : null;
      q.set('face','1');
      row.printing_image_url_back = row.set_code && row.separate_images ? '/api/image?' + q : null;
    }
  }
  return {binders:binders.filter(b => !deleted.has(b.binder_id)),entries};
}
function captureServerBase() {
  return { revision: server.state_revision, state: { binders: server.binders.map(b => ({ ...b })), entries: server.entries.map(e => ({ ...e })) } };
}
function stage(operations, metadata, baseCtx = null) {
  if (!canEdit() || !operations.length) return;
  const fresh = !hasDirtyDraft();
  const refState = baseCtx?.state || server;
  if (fresh) {
    draft.revision = baseCtx?.revision ?? server.state_revision;
  }
  if (baseCtx?.revision && baseCtx.revision !== server.state_revision) external = true;
  for (const op of operations) {
    const item = {op,base:snapshotFor(op,refState)};
    if (op.entry_id && !op.entry_id.startsWith('tmp_')) {
      item.originalEntry = pick(refState.entries.find(e => e.entry_id === op.entry_id),entryFields);
    }
    if (op.binder_id && !op.binder_id.startsWith('tmp_')) {
      item.originalBinder = pick(refState.binders.find(b => b.binder_id === op.binder_id),binderFields);
    }
    if (metadata && op.op === 'add_entry') item.metadata = metadata;
    draft.items.push(item);
  }
  persist(); render();
}
function clearDraft() {
  cancelMetaRefresh();
  draft = {revision:null,items:[],uncertain:false}; external = false; persist(); render();
}
const tempId = kind => 'tmp_' + kind + '_' + crypto.randomUUID().replaceAll('-','');
function counts() {
  const kinds = {create_binder:0,update_binder:0,delete_binder:0,add_entry:1,update_entry:2,move_entry:3,reorder_slot:3,delete_entry:4};
  const n = [0,0,0,0,0];
  for (const {op} of draft.items) n[kinds[op.op]]++;
  return '有 ' + draft.items.length + ' 项未保存修改：容器 ' + n[0] + ' · 新增 ' + n[1] + ' · 修改 ' + n[2] + ' · 移动 ' + n[3] + ' · 删除 ' + n[4];
}
const categories = {地牌:'Land',生物:'Creature',神器:'Artifact',结界:'Enchantment',瞬间:'Instant',法术:'Sorcery',鹏洛客:'Planeswalker',战役:'Battle'};
const identity = row => [...'WUBRG'].filter(c => row.color_identity?.includes(c));
function colorMatch(row) {
  if (!colors.size) return true;
  const ids = identity(row), selected = [...colors].filter(c => c !== 'C');
  if (!selected.length) return !ids.length;
  if ($('color-mode').value === 'subset') return ids.every(c => colors.has(c));
  return selected.every(c => ids.includes(c)) && ($('color-mode').value !== 'exact' || ids.length === selected.length);
}
function categoryMatch(row,key) {
  const front = (row.type_line || '').split(' // ')[0].split(' — ')[0];
  return front.split(/\s+/).includes(categories[key]) || front === key || row.primary_category === key;
}
function frontManaValue(cost) {
  let value = 0;
  for (const [,symbol] of (cost || '').split(' // ')[0].matchAll(/\{([^}]+)\}/g)) {
    const first = symbol.split('/')[0];
    if (/^\d+$/.test(first)) value += Number(first);
    else if (/^[WUBRGCS]$/.test(first)) value++;
  }
  return value;
}
function bucketOf(row) {
  const value = row.cmc ?? frontManaValue(row.mana_cost);
  return value >= 7 ? '7+' : String(Math.floor(value));
}
function tokenMatch(token, fields) {
  return fields.some(field => {
    if (field.includes(token)) return true;
    if (!/^\p{Script=Latin}{3,}$/u.test(token)) return false;
    let index = 0;
    for (const letter of field) if (letter === token[index] && ++index === token.length) return true;
    return false;
  });
}
function matches(row) {
  if (scope === 'decks' && deckStatuses.size && !deckStatuses.has(row.physical_status)) return false;
  if (!colorMatch(row) || (cmcs.size && !cmcs.has(bucketOf(row)))) return false;
  if ($('category').value && !categoryMatch(row,$('category').value)) return false;
  if (quick === 'gc' && !row.is_game_changer || quick === 'printed' && !row.set_code || quick === 'unspecified' && row.set_code) return false;
  const fields = ['en_name','zh_name','set_code','collector_number','lang','finish','note','deck_id','deck_title','deck_short_name']
    .map(k => String(row[k] ?? '').toLowerCase());
  fields.push(states[row.physical_status] || '');
  return $('search').value.trim().toLowerCase().split(/\s+/).every(t => tokenMatch(t,fields));
}
function hasFilters() {
  return (scope === 'decks' && deckStatuses.size) || colors.size || cmcs.size || $('category').value || quick !== 'all' || $('search').value.trim();
}
function groupKey(row) {
  switch ($('group').value) {
    case 'mana': return '法术力值 ' + bucketOf(row);
    case 'category': return Object.keys(categories).find(c => categoryMatch(row,c)) || row.primary_category || '未分类';
    case 'color': return identity(row).join('') || '无色';
    case 'flat': return '全部牌张';
    default:
      if (isDeckEntry(row)) return scope === 'decks' ? deckLabel(row) : '套牌池 · ' + deckLabel(row);
      return scopeName(row.binder_id) + (row.page ? ' · 第 ' + row.page + ' 页' : '');
  }
}
function previewEntry(row) {
  if (!row) return;
  $('edit-current').hidden = isDeckEntry(row);
  $('edit-current').disabled = isDeckEntry(row) || !canEdit();
  return openCard(row.en_name,false,row);
}
function picture(row) {
  const node = button('',() => previewEntry(row),'picture');
  node.setAttribute('aria-label','预览 ' + labelOf(row));
  node.append(el('span',row.zh_name || row.en_name,'placeholder'));
  const urls = [...new Set([row.printing_image_url,row.image_url_en,row.image_url_zh].filter(Boolean))];
  if (urls.length) {
    node.dataset.src = urls[0]; node.dataset.fallback = urls[1] || ''; node.dataset.last = urls[2] || '';
    observer.observe(node);
  }
  return node;
}
const statusBadge = row => badge(states[row.physical_status] || row.physical_status, row.physical_status);
const commanderBadges = row => row.role === 'commander' ? [badge('指挥官','commander')] : [];
function cardRow(row) {
  const tr = el('tr','',row.dirty ? 'is-dirty' : '');
  const cell = (...nodes) => { const td = el('td'); td.append(...nodes); tr.append(td); };
  const stepper = el('div','','bar stepper');
  const deck = isDeckEntry(row);
  if (deck) stepper.append(el('strong',row.qty));
  else {
    const step = delta => stage([{op:'update_entry',entry_id:row.entry_id,qty:row.qty+delta}]);
    const minus = editButton('−',() => step(-1)); minus.disabled ||= row.qty <= 1;
    stepper.append(minus,el('strong',row.qty),editButton('+',() => step(1)));
    if (row.qty_at_least) stepper.append(badge('≥'));
  }
  cell(stepper);
  cell(button(labelOf(row),() => previewEntry(row),'card-name'),...commanderBadges(row),
    el('p',row.type_line || row.primary_category || '','meta'));
  const cost = el('span', '', 'mana-cost');
  manaSymbols.renderManaCost(cost, row.mana_cost || '');
  cell(cost);
  cell(badge(printOf(row)),...(row.over_allocated ? [badge('版本超额','unverified')] : []));
  if (deck) cell(deckLink(row.deck_id,deckLabel(row)),statusBadge(row));
  else cell(badge(where(row)));
  cell(el('span',row.note || ''));
  if (deck) cell(deckLink(row.deck_id,'查看套牌 ↗'));
  else {
    const actions = el('div','','bar');
    actions.append(editButton('编辑',() => openEntry(row)),editButton('移除',() => stage([{op:'delete_entry',entry_id:row.entry_id}])));
    cell(actions);
  }
  return tr;
}
function tile(row) {
  const node = el('article','','tile' + (row.dirty ? ' is-dirty' : ''));
  node.append(picture(row),button(labelOf(row),() => previewEntry(row),'card-name'),el('p',printOf(row),'meta'));
  if (isDeckEntry(row)) {
    node.append(deckLink(row.deck_id,deckLabel(row)),badge('×' + row.qty),statusBadge(row),...commanderBadges(row));
  } else node.append(el('span',where(row),'meta'),badge('×' + row.qty),editButton('编辑',() => openEntry(row)));
  return node;
}
function groupedView() {
  const groups = new Map();
  const locationGroups = $('group').value === 'location';
  const binderIndex = new Map(model.binders.map((b,i) => [b.binder_id,i]));
  const rank = row => isDeckEntry(row) ? binderIndex.size + 1 : (binderIndex.get(row.binder_id) ?? binderIndex.size);
  for (const row of visible) {
    const key = locationGroups ? JSON.stringify([entryScope(row),row.page,row.deck_id]) : groupKey(row);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(row);
  }
  const sorted = [...groups.values()].sort(([a],[b]) => locationGroups
    ? rank(a) - rank(b) || a.page - b.page || String(a.deck_id).localeCompare(String(b.deck_id),'en',{numeric:true})
    : groupKey(a).localeCompare(groupKey(b),'zh',{numeric:true}));
  visible = sorted.flat();
  for (const rows of sorted) {
    const section = el('section','','group'), heading = el('h2',groupKey(rows[0]));
    heading.append(el('small',sum(rows) + ' 张')); section.append(heading);
    if (view === 'grid') {
      const grid = el('div','','grid'); grid.append(...rows.map(tile)); section.append(grid);
    } else {
      const scroll = el('div','','table-scroll'), table = el('table','','entry-table'), head = el('thead'), tr = el('tr');
      for (const label of ['数量','牌名 / 类别','法术力','印刷版本','位置','备注','操作']) tr.append(el('th',label));
      head.append(tr); const body = el('tbody'); body.append(...rows.map(cardRow)); table.append(head,body); scroll.append(table); section.append(scroll);
    }
    $('groups').append(section);
  }
  if (!groups.size) $('groups').append(el('p',hasFilters() ? '没有符合筛选的牌张。' : '这里还没有牌张。'));
}


function pocketView(loc, rows) {
  const hit = rows.some(matches), active = hasFilters();
  const node = el('article','','pocket' + (rows.length ? '' : ' empty') + (active ? hit ? ' is-hit' : ' dim' : ''));
  node.append(el('small','#' + loc.pocket));
  if (!rows.length) { node.append(editButton('+ 放入此格',() => openEntry(null,loc))); return node; }
  node.append(picture(rows[0]),badge('×' + sum(rows)));
  if (rows.length > 1) node.append(badge('含 ' + rows.length + ' 条'));
  const list = el('ol');
  for (const row of rows) {
    const item = el('li');
    item.append(button(labelOf(row) + ' · ' + printOf(row) + ' ×' + row.qty,() => previewEntry(row),'card-name'));
    list.append(item);
  }
  node.append(list,editButton('整理格位',() => openSlot(loc))); return node;
}
function binderView(rows) {
  const b = binderBy(scope);
  if (!b) {
    const notice = el('section','','panel'); notice.append(el('h2','选择一本实体牌册'),el('p','按页翻看格位，查看每格收纳的牌张。'));
    const links = el('div','','bar');
    for (const b of model.binders) links.append(button(b.name,() => focusScope(b.binder_id)));
    if (!model.binders.length) links.append(editButton('+ 新建牌册',() => openBinder()));
    notice.append(links); $('groups').append(notice); return;
  }
  $('pager').hidden = false;
  const mode = $('spread-mode').value, hits = new Set(visible.map(e => e.page));
  pageGroups = [];
  for (let i=1;i<=b.pages;) {
    const group = [i++];
    if (mode !== 'single' && !(mode === 'book' && group[0] === 1) && i <= b.pages) group.push(i++);
    if (!$('hit-pages').checked || group.some(n => hits.has(n))) pageGroups.push(group);
  }
  let index = pageGroups.findIndex(group => group.includes(pageNumber));
  if (index < 0) index = 0;
  const current = pageGroups[index] || [];
  pageNumber = current[0] || 1;
  $('page-select').replaceChildren(...pageGroups.map(g => option(g[0],'第 ' + g.join('–') + ' 页')));
  $('page-select').value = String(pageNumber);
  $('prev-page').disabled = index <= 0; $('next-page').disabled = index >= pageGroups.length-1;
  if (!current.length) { $('groups').append(el('p','没有含筛选命中的页面。')); return; }
  const spread = el('div','','spread');
  const slots = new Map();
  for (const row of rows.filter(e => current.includes(e.page)).sort(order)) {
    const key = row.page + '/' + row.pocket;
    if (!slots.has(key)) slots.set(key,[]);
    slots.get(key).push(row);
  }
  for (const page of current) {
    const section = el('section','','binder-page'), pockets = el('div','','pockets');
    pockets.style.gridTemplateColumns = 'repeat(' + b.page_cols + ', minmax(0, 1fr))';
    for (let pocket=1;pocket<=b.page_rows*b.page_cols;pocket++)
      pockets.append(pocketView({binder_id:scope,page,pocket},slots.get(page+'/'+pocket) || []));
    section.append(el('h2','第 ' + page + ' 页'),pockets); spread.append(section);
  }
  $('groups').append(spread);
}
function focusScope(id, page = 1) {
  scope = id; pageNumber = page || 1;
  if (!server.state_revision && !server.migration_required && !hasDirtyDraft()) return;
  render();
  const url = new URL(location.href); url.searchParams.set('binder',scope);
  history.replaceState(null,'',url);
}
const displayCount = rows => sum(rows) + ' 张（共 ' + new Set(rows.map(e => e.en_name)).size + ' 种）';
function render() {
  model = virtualState();
  if (!['pool','decks','all'].includes(scope) && !binderBy(scope)) scope = 'pool';
  if (scope === 'decks' && view === 'binder') view = 'list';
  const totals = new Map();
  for (const e of model.entries) {
    const id = entryScope(e);
    totals.set(id,(totals.get(id) || 0)+e.qty);
  }
  $('binder-select').replaceChildren(...model.binders.map(b => option(b.binder_id,
    b.name + ' (' + b.page_rows + '×' + b.page_cols + '·' + b.pages + '页 · ' + (totals.get(b.binder_id) || 0) + '张)')),
    option('pool','未入册牌仓 (pool)'),option('decks','套牌池 (decks)'),option('all','全部馆藏 (all)'));
  $('binder-select').value = scope; $('scope-title').textContent = scopeName(scope);
  $('new-binder').disabled = !canEdit();
  $('add-card').disabled = !canEdit() || scope === 'decks';
  $('decks-pool-notice').hidden = $('deck-status-row').hidden = scope !== 'decks';
  $('edit-binder').disabled = !canEdit() || !binderBy(scope);
  $('migration-banner').hidden = !server.migration_required;
  $('external-update-banner').hidden = !(external && hasDirtyDraft());
  $('draft-bar').hidden = !hasDirtyDraft(); $('draft-count').textContent = counts();
  $('draft-preview').disabled = readOnly || saving; $('draft-discard').disabled = saving;
  $('group').disabled = view === 'binder';
  $('view-binder').disabled = scope === 'decks';
  for (const key of ['list','grid','binder']) pressed($('view-'+key),key === view);
  for (const b of $('colors').children) pressed(b,colors.has(b.value));
  for (const b of $('cmcs').children) pressed(b,cmcs.has(b.value));
  for (const b of $('deck-statuses').children) pressed(b,deckStatuses.has(b.value));
  for (const b of $('quick').children) pressed(b,quick === b.value);
  $('color-hint').hidden = !($('color-mode').value === 'subset' && colors.has('C') && colors.size > 1);
  const rows = model.entries.filter(e => scope === 'all' || entryScope(e) === scope).sort(order);
  visible = rows.filter(matches);
  $('shown').textContent = '显示 ' + displayCount(visible) + ' / 总计 ' + displayCount(rows);
  $('pager').hidden = true; clearImages(); $('groups').replaceChildren();
  if (view === 'binder') binderView(rows); else groupedView();
  syncWideLink(scope);
}
function chips(id,values,click) {
  for (const [value,label] of values) {
    const chip = button(label,() => { click(value); render(); });
    chip.value = value; $(id).append(chip);
  }
}
const pairs = values => values.map(v => [v,v]);
function toggle(set,value) { if (set.has(value)) set.delete(value); else set.add(value); }
function renderColorChips() {
  const labels = { W:'白 W', U:'蓝 U', B:'黑 B', R:'红 R', G:'绿 G', C:'无色 C' };
  $('colors').replaceChildren();
  chips('colors', pairs([...'WUBRGC']), value => {
    if ($('color-mode').value !== 'subset' && !colors.has(value)) {
      if (value === 'C') colors.clear(); else colors.delete('C');
    }
    toggle(colors, value);
  });
  for (const chip of $('colors').children) {
    chip.setAttribute('aria-label', labels[chip.value]);
    pressed(chip, colors.has(chip.value));
    manaSymbols.renderColorIdentity(chip, chip.value);
  }
}
renderColorChips();
chips('deck-statuses',['genuine','proxy','in_transit'].map(v => [v,states[v]]),v => toggle(deckStatuses,v));
chips('cmcs',pairs(['0','1','2','3','4','5','6','7+']),value => toggle(cmcs,value));
chips('quick',[['all','全部'],['gc','仅 GC'],['printed','已定版本'],['unspecified','未定版本']],v => { quick = v; });
$('color-mode').onchange = () => {
  if ($('color-mode').value !== 'subset' && colors.size > 1) colors.delete('C');
  render();
};
for (const key of Object.keys(categories)) $('category').append(option(key,key));
$('clear').onclick = () => {
  colors.clear(); cmcs.clear(); deckStatuses.clear(); quick = 'all'; $('category').value = $('search').value = '';
  $('color-mode').value = 'include'; render();
};
$('group').onchange = $('category').onchange = $('search').oninput = render;
for (const key of ['list','grid','binder']) $('view-'+key).onclick = () => { view = key; render(); };
$('binder-select').onchange = () => focusScope($('binder-select').value);
$('spread-mode').onchange = $('hit-pages').onchange = render;
$('page-select').onchange = () => { pageNumber = Number($('page-select').value); render(); };
for (const [id,delta] of [['prev-page',-1],['next-page',1]]) $(id).onclick = () => {
  const i = pageGroups.findIndex(g => g.includes(pageNumber));
  if (pageGroups[i+delta]) { pageNumber = pageGroups[i+delta][0]; render(); }
};
document.addEventListener('keydown',e => {
  if (e.key === '/' && !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey &&
      !document.querySelector('dialog[open]') && !e.target.closest('input,select,textarea')) { e.preventDefault(); $('search').focus(); }
});
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => $(b.dataset.close).close();
function show(id) { if (!$(id).open) $(id).showModal(); }
function num(id) { return Number($(id).value); }

let editingBinder, editingBinderBase;
function openBinder(b) {
  if (!canEdit()) return;
  ++snapshotRequest;
  editingBinder = b; editingBinderBase = captureServerBase();
  $('binder-heading').textContent = b ? '牌册设置' : '新建牌册';
  $('binder-name').value = b?.name || ''; $('binder-notes').value = b?.notes || '';
  $('rows').value = b?.page_rows || 3; $('cols').value = b?.page_cols || 3; $('pages').value = b?.pages || 20;
  $('layout').value = 'preserve'; $('overflow').value = 'reject';
  $('delete-binder').hidden = $('layout-controls').hidden = !b;
  capacityWarning(); show('binder-modal');
}
function capacityWarning() {
  const rows = model.entries.filter(e => editingBinder && e.binder_id === editingBinder.binder_id).sort(order);
  const size = num('rows')*num('cols'), pages = num('pages');
  const keys = new Set();
  const outside = rows.filter(e => {
    keys.add(e.page + '/' + e.pocket);
    return $('layout').value === 'reflow' ? keys.size > size*pages : e.page > pages || e.pocket > size;
  });
  $('capacity-warning').textContent = outside.length ? outside.length + ' 条超出新容量（' + sum(outside) + ' 张）。请选择重排、扩大容量或移回牌仓。' : '';
  return outside.length;
}
for (const [r,c] of [[2,2],[3,3],[4,3],[4,4]]) $('presets').append(button(r+'×'+c,() => {
  $('rows').value = r; $('cols').value = c; capacityWarning();
}));
for (const id of ['rows','cols','pages','layout','overflow']) $(id).oninput = capacityWarning;
$('new-binder').onclick = () => openBinder(); $('edit-binder').onclick = () => openBinder(binderBy(scope));
$('binder-form').onsubmit = e => {
  e.preventDefault(); if (!canEdit()) return;
  const values = {name:$('binder-name').value.trim(),page_rows:num('rows'),page_cols:num('cols'),pages:num('pages'),notes:$('binder-notes').value};
  if (!values.name || (capacityWarning() && $('overflow').value === 'reject')) return;
  const b = editingBinder;
  if (b) {
    const changes = Object.fromEntries(Object.entries(values).filter(([k,v]) => b[k] !== v));
    if (Object.keys(changes).length || $('layout').value === 'reflow') {
      if (['page_rows','page_cols','pages'].some(k => k in changes) || $('layout').value === 'reflow')
        Object.assign(changes,{layout_mode:$('layout').value,overflow:$('overflow').value});
      stage([{op:'update_binder',binder_id:b.binder_id,...changes}],null,editingBinderBase);
    }
  } else {
    const id = tempId('bd'); stage([{op:'create_binder',tmp_id:id,...values}],null,editingBinderBase); focusScope(id);
  }
  $('binder-modal').close();
};
$('delete-binder').onclick = () => {
  if (!canEdit() || !editingBinder) return;
  const id = editingBinder.binder_id, qty = sum(model.entries.filter(e => e.binder_id === id));
  if (!window.confirm('删除《' + editingBinder.name + '》并将 ' + qty + ' 张牌移回未入册牌仓？')) return;
  stage([{op:'delete_binder',binder_id:id,move_to_pool:true}],null,editingBinderBase); $('binder-modal').close(); focusScope('pool');
};
let editingEntry, editingEntryBase, chosenCard, catalog = [], searchTimer, lookupSeq = 0, printingSeq = 0;
const langs = ['en','zhs','zht','ja','de','fr','it','es','pt','ko','ru','la','grc','ar','sa','he','ph'];
const finishes = ['nonfoil','foil','etched','glossy'];
function choices(id, values, selected) {
  $(id).replaceChildren(option('','未指定'),...[...new Set([...values,selected].filter(Boolean))].map(v => option(v,v)));
  $(id).value = selected || '';
}
function printingChanged() {
  const set = $('set-code').value.trim().toLowerCase(), cn = $('collector-number').value.trim();
  const strippedCn = cn.replace(/^0+(?=[1-9])/, '');
  const match = catalog.find(p => p.set_code === set && p.collector_number === cn)
    || (strippedCn !== cn ? catalog.find(p => p.set_code === set && p.collector_number === strippedCn) : undefined);
  $('printings').value = match ? String(catalog.indexOf(match)) : '';
  for (const [id,values] of [['lang',match?.langs || langs],['finish',match?.finishes || finishes]]) {
    const old = $(id).value;
    choices(id,values,set && cn ? old : '');
    $(id).disabled = !set || !cn;
  }
}
async function loadPrintings(name) {
  const seq = ++printingSeq;
  catalog = []; $('printings').replaceChildren(option('','手动填写 / 未指定')); $('printing-status').textContent = name ? '正在读取版本…' : '';
  if (!name) return;
  try {
    const data = await api('card/printings',{name});
    if (seq !== printingSeq) return;
    catalog = data.printings || [];
    catalog.forEach((p,i) => $('printings').append(option(i,[printingLabel(p),p.set_name,p.langs?.join('/'),p.finishes?.join('/')].filter(Boolean).join(' · '))));
    $('printing-status').textContent = data.error || (data.truncated ? '仅显示前三页版本，可手填系列与编号。' : '');
    printingChanged();
  } catch (e) { if (seq === printingSeq) $('printing-status').textContent = e.message; }
}
$('printings').onchange = () => {
  const p = $('printings').value !== '' && catalog[num('printings')];
  $('set-code').value = p?.set_code || ''; $('collector-number').value = p?.collector_number || ''; printingChanged();
};
$('set-code').oninput = $('collector-number').oninput = printingChanged;
$('clear-printing').onclick = () => { $('set-code').value = $('collector-number').value = ''; printingChanged(); };
function entryDestination() {
  return $('dest').value === 'pool' ? {...pool} : {binder_id:$('dest').value,page:num('entry-page'),pocket:num('entry-pocket')};
}
function showOccupants() {
  const b = binderBy($('dest').value); $('coordinates').hidden = !b;
  for (const [id,max] of [['entry-page',b?.pages],['entry-pocket',b && b.page_rows*b.page_cols]]) {
    $(id).disabled = !b; $(id).required = !!b; $(id).max = max || 1;
  }
  const names = b && occupants(model.entries,entryDestination()).map(e => labelOf(e) + ' ×' + e.qty);
  $('occupants').textContent = b ? (names.length ? '格内已有 ' + names.join('、') : '当前为空格') : '';
}
$('dest').onchange = () => { $('entry-page').value = $('entry-pocket').value = 1; showOccupants(); };
$('entry-page').oninput = $('entry-pocket').oninput = showOccupants;
function openEntry(row, dest, baseCtx = null) {
  if (!canEdit() || isDeckEntry(row)) return;
  ++snapshotRequest;
  editingEntry = row; editingEntryBase = baseCtx || captureServerBase(); chosenCard = row || null; lookupSeq++; clearTimeout(searchTimer); catalog = [];
  $('entry-heading').textContent = row ? '编辑牌张' : '添加牌张'; $('entry-error').textContent = '';
  $('entry-name').value = row?.en_name || ''; $('entry-name').readOnly = !!row; $('suggestions').replaceChildren();
  $('qty').value = row?.qty || 1; $('note').value = row?.note || '';
  $('set-code').value = row?.set_code || ''; $('collector-number').value = row?.collector_number || '';
  choices('lang',langs,row?.lang); choices('finish',finishes,row?.finish); printingChanged();
  const at = dest || row || (binderBy(scope) ? {binder_id:scope,page:pageNumber,pocket:1} : pool);
  $('dest').replaceChildren(option('pool','未入册牌仓'),...model.binders.map(b => option(b.binder_id,b.name)));
  $('dest').value = at.binder_id || 'pool'; $('entry-page').value = at.page || 1; $('entry-pocket').value = at.pocket || 1;
  showOccupants(); show('entry-modal'); void loadPrintings(row?.en_name);
}
async function enrichSelection(selection) {
  // Search results can contain only a name. Fill the draft wall and filters as detail arrives.
  try {
    const {card} = await api('card',{name:selection.en_name});
    const front = card?.faces?.[0];
    if (!front) return;
    const mana = front.mana_cost ?? card.mana_cost;
    const metadata = {zh_name:card.zh_name || selection.zh_name, type_line:front.type_line, mana_cost:mana,
      color_identity:card.color_identity, is_game_changer:card.is_game_changer,
      cmc:card.layout === 'modal_dfc' ? front.cmc ?? frontManaValue(mana) : card.cmc,
      image_url_en:front.image_url_en, image_url_zh:front.image_url_zh, separate_images:card.separate_images};
    const known = Object.fromEntries(Object.entries(metadata).filter(([,value]) => value != null));
    Object.assign(selection,known);
    const pending = draft.items.filter(i => i.op.op === 'add_entry' && i.op.en_name === selection.en_name);
    if (pending.length) {
      for (const item of pending) item.metadata = {...item.metadata,...known};
      persist(false); render();
    }
  } catch { /* Offline cards remain editable by name. */ }
}
$('entry-name').oninput = () => {
  const seq = ++lookupSeq, q = $('entry-name').value.trim();
  clearTimeout(searchTimer); chosenCard = null; $('suggestions').replaceChildren(); $('clear-printing').onclick(); void loadPrintings('');
  if (!q) return;
  searchTimer = setTimeout(async () => {
    try {
      const {results} = await api('search',{q});
      if (seq !== lookupSeq) return;
      for (const card of results) $('suggestions').append(button(labelOf(card),() => {
        chosenCard = card; $('entry-name').value = card.en_name; $('suggestions').replaceChildren(); $('entry-error').textContent = '';
        void loadPrintings(card.en_name); void enrichSelection(card);
      }));
      if (!results.length) $('entry-error').textContent = '未找到此牌，请核对牌名。';
    } catch (e) { if (seq === lookupSeq) $('entry-error').textContent = e.message; }
  },200);
};
$('entry-form').onsubmit = e => {
  e.preventDefault(); if (!canEdit()) return;
  if (!chosenCard) { $('entry-error').textContent = '请从搜索结果选择牌张。'; return; }
  const set_code = $('set-code').value.trim().toLowerCase() || null, collector_number = $('collector-number').value.trim() || null;
  if (!!set_code !== !!collector_number) { $('entry-error').textContent = '请同时填写系列代码和收藏编号，或清除版本。'; return; }
  const fields = {qty:num('qty'),set_code,collector_number,lang:$('lang').value,finish:$('finish').value,note:$('note').value};
  const loc = entryDestination(), row = editingEntry, ops = [];
  if (row) {
    const changes = Object.fromEntries(Object.entries(fields).filter(([k,v]) => row[k] !== v));
    if (Object.keys(changes).length) {
      if (['set_code','collector_number','lang','finish'].some(k => k in changes))
        Object.assign(changes,{en_name:row.en_name,set_code,collector_number,lang:fields.lang,finish:fields.finish});
      ops.push({op:'update_entry',entry_id:row.entry_id,...changes});
    }
    if (!inSlot(row,loc)) ops.push({op:'move_entry',entry_id:row.entry_id,...loc});
  } else ops.push({op:'add_entry',tmp_id:tempId('be'),en_name:chosenCard.en_name,...fields,...loc});
  const metadata = Object.fromEntries(Object.entries(chosenCard).filter(([key,value]) =>
    ['zh_name','color_identity','cmc','type_line','mana_cost','primary_category','is_game_changer','image_url_en','image_url_zh','separate_images'].includes(key) && value != null));
  stage(ops,metadata,editingEntryBase);
  $('entry-modal').close(); if ($('slot-modal').open) openSlot(slotLocation);
};
$('add-card').onclick = () => openEntry();
$('edit-current').onclick = () => { const row = selectedSlot, base = modalBase; modal.close(); openEntry(row,null,base); };
let slotLocation, slotBase, modalBase;
function openSlot(loc) {
  if (!canEdit()) return;
  ++snapshotRequest;
  slotLocation = loc; slotBase = captureServerBase(); const rows = occupants(model.entries,loc);
  $('slot-heading').textContent = where(loc) + ' · 整理格位';
  $('slot-entries').replaceChildren();
  rows.forEach((row,i) => {
    const item = el('li',labelOf(row) + ' · ' + printOf(row) + ' ×' + row.qty);
    const actions = el('div','','bar');
    for (const [label,delta] of [['↑',-1],['↓',1]]) {
      const other = i+delta, arrow = editButton(label,() => {
        const ids = rows.map(e => e.entry_id); [ids[i],ids[other]] = [ids[other],ids[i]];
        stage([{op:'reorder_slot',...loc,entry_ids:ids}],null,slotBase); openSlot(loc);
      });
      arrow.disabled ||= !rows[other]; actions.append(arrow);
    }
    actions.append(editButton('编辑',() => openEntry(row,null,slotBase)),editButton('移走',() => openEntry(row,pool,slotBase)));
    item.append(actions); $('slot-entries').append(item);
  });
  $('slot-add').onclick = () => openEntry(null,loc,slotBase); show('slot-modal');
}


const metaDelays = [1500,3000,5000,6000,6000,6000,6000,6000];
const metadataFields = ['zh_name','mana_cost','cmc','color_identity','type_line','image_url_en','image_url_zh',
  'printing_image_url','printing_image_url_back','separate_images','has_zh_print','scryfall_uri'];
const readEntries = () => api('binder', scope === 'all' ? { id: 'all' } : { id: 'all', priority: scope });
function cancelMetaRefresh() {
  ++metaGeneration;
  clearTimeout(metaTimer);
}
function scheduleMetaRefresh(generation, attempt) {
  if (attempt >= metaDelays.length) return;
  const revision = server.state_revision;
  const inactive = () => generation !== metaGeneration || revision !== server.state_revision || hiddenPage || connection.offline
    || connection.conflict || singleton?.isDormant();
  const deferForDialog = () => {
    if (!document.querySelector('dialog[open]')) return false;
    scheduleMetaRefresh(generation, attempt + 1);
    return true;
  };
  metaTimer = setTimeout(async () => {
    if (inactive() || deferForDialog() || saving) return;
    try {
      const detail = await readEntries();
      if (inactive() || detail.state_revision !== server.state_revision ||
          (detail.deck_pool_revision ?? null) !== (server.deck_pool_revision ?? null) || deferForDialog() || saving) return;
      const byId = new Map(detail.entries.map(entry => [entry.entry_id, entry]));
      let changed = false;
      for (const entry of server.entries) {
        const update = byId.get(entry.entry_id);
        if (!update) continue;
        for (const key of metadataFields) {
          if (key in update && entry[key] !== update[key]) {
            entry[key] = update[key];
            changed = true;
          }
        }
      }
      if (changed) render();
      if (detail.prefetching) scheduleMetaRefresh(generation, attempt + 1);
    } catch (error) { if (!inactive() && !saving) $('binder-status').textContent = error.message; }
  }, metaDelays[attempt]);
}

async function readSnapshot() {
  for (let attempt=0;attempt<3;attempt++) {
    const list = await api('binders');
    if (list.vault_initialized === false) return {...list,entries:[]};
    const detail = await readEntries();
    if (detail.state_revision === list.state_revision) return {...list,entries:detail.entries,
      deck_pool_revision:detail.deck_pool_revision ?? list.deck_pool_revision ?? null,prefetching:Boolean(detail.prefetching)};
  }
  throw Error('读取期间牌册持续变化，请刷新重试。');
}
function useSnapshot(state) {
  cancelMetaRefresh();
  server = state; readOnly = !!state.migration_required || !state.state_revision;
  if (state.prefetching) scheduleMetaRefresh(metaGeneration, 0);
  $('binder-status').textContent = state.vault_initialized === false ? '当前项目尚未创建牌册，请先运行 /mtg-init。' : '';
}
async function reload() {
  const seq = ++snapshotRequest;
  try {
    const state = await readSnapshot();
    if (seq !== snapshotRequest || saving || ['entry-modal','binder-modal','slot-modal'].some(id => $(id).open)) return;
    if (!state.migration_required && hasDirtyDraft() && server.state_revision && state.state_revision !== draft.revision) {
      external = true; $('external-update-banner').hidden = false; return;
    }
    useSnapshot(state); external = hasDirtyDraft() && draft.revision !== state.state_revision; render();
  } catch (e) { if (seq === snapshotRequest) $('binder-status').textContent = e.message; }
}
function describeItem({op}) {
  const labels = {create_binder:'新建牌册',update_binder:'更新牌册',delete_binder:'删除牌册',add_entry:'新增',update_entry:'修改',move_entry:'移动',delete_entry:'删除',reorder_slot:'整理格位'};
  const entry = model.entries.find(e => e.entry_id === op.entry_id) || server.entries.find(e => e.entry_id === op.entry_id);
  const target = op.en_name || entry?.en_name || op.name || binderBy(op.binder_id)?.name || server.binders.find(b => b.binder_id === op.binder_id)?.name || op.entry_id || '';
  const values = [];
  if (op.qty !== undefined) values.push('×' + op.qty);
  if ('set_code' in op) values.push(printOf(op));
  if ('note' in op) values.push('备注「' + op.note + '」');
  if ('page_rows' in op || 'page_cols' in op || 'pages' in op) {
    const b = {...binderBy(op.binder_id),...op};
    values.push(b.page_rows + '×' + b.page_cols + ' · ' + b.pages + ' 页');
  }
  if ('pocket' in op) values.push(where(op));
  return [labels[op.op],target,...values].filter(Boolean).join(' · ');
}
const batch = () => ({expected_revision:draft.revision,operations:draft.items.map(item => item.op)});
function syncSaveControls() {
  $('confirm-save').disabled = saving || readOnly || !verified || verified !== JSON.stringify(batch());
  $('retry-preview').disabled = saving || readOnly || !hasDirtyDraft() || draft.items.some(i => i.conflict);
  $('save-modal').querySelector('[data-close]').disabled = saving;
}
function remapReferences(first, oldId, newId) {
  for (const {op} of draft.items.slice(first)) {
    if (op.binder_id === oldId) op.binder_id = newId;
    if (op.entry_id === oldId) op.entry_id = newId;
    if (op.entry_ids) op.entry_ids = op.entry_ids.map(id => id === oldId ? newId : id);
  }
}
function resolveItem(item,keep) {
  if (saving) return;
  let index = draft.items.indexOf(item);
  const {op} = item;
  const latest = snapshotFor(op,server);
  if (keep && ((op.op === 'delete_entry' && !latest.entry) || (op.op === 'delete_binder' && !latest.binder))) keep = false;
  if (keep) {
    if ('nameOwner' in latest && (!op.name || latest.nameOwner)) {
      $('save-status').textContent = '请输入一个可用的牌册名称。'; return;
    }
    if (item.originalBinder && !latest.binder && !op.binder_id.startsWith('tmp_')) {
      const id = tempId('bd'), create = {op:'create_binder',tmp_id:id,...item.originalBinder};
      remapReferences(index,op.binder_id,id);
      draft.items.splice(index++,0,{op:create,base:snapshotFor(create,server)});
    }
    if (item.originalEntry && !latest.entry && !op.entry_id.startsWith('tmp_')) {
      const id = tempId('be'), original = {...item.originalEntry};
      delete original.slot_order;
      if (original.binder_id && !binderBy(original.binder_id)) Object.assign(original,pool);
      const create = {op:'add_entry',tmp_id:id,...original};
      remapReferences(index,op.entry_id,id);
      draft.items.splice(index++,0,{op:create,base:snapshotFor(create,server)});
    }
    if (op.op === 'reorder_slot') {
      const prior = virtualState(draft.items.slice(0,index));
      const ids = occupants(prior.entries,op).map(e => e.entry_id);
      op.entry_ids = [...op.entry_ids.filter(id => ids.includes(id)),...ids.filter(id => !op.entry_ids.includes(id))];
    }
    item.base = snapshotFor(item.op,server); delete item.conflict; delete item.uncertain;
  } else {
    draft.items.splice(index,1);
    const removed = new Set([item.op.tmp_id].filter(Boolean));
    if (removed.size) draft.items = draft.items.filter(({op}) => {
      if (!removed.has(op.entry_id) && !removed.has(op.binder_id)) {
        if (op.entry_ids) op.entry_ids = op.entry_ids.filter(id => !removed.has(id));
        return true;
      }
      if (op.tmp_id) removed.add(op.tmp_id);
      return false;
    });
  }
  persist(); render();
  if (!hasDirtyDraft()) { clearDraft(); $('save-modal').close(); return; }
  showSaveItems();
  if (!draft.items.some(i => i.conflict)) void applyDraft(true);
}
function showSaveItems() {
  $('save-details').replaceChildren(...draft.items.map(item => el('li',describeItem(item))));
  $('save-conflicts').replaceChildren();
  for (const item of draft.items.filter(i => i.conflict)) {
    const latest = snapshotFor(item.op,server);
    const row = el('div'); row.append(el('p','冲突：外部已修改 · ' + describeItem(item)));
    if (item.uncertain) row.append(el('p','上次写入超时，服务端可能已完成保存；请核对当前牌册，避免重复写入。'));
    for (const [key,current] of Object.entries(latest)) {
      const previous = item.base[key];
      if (same(previous,current)) continue;
      if (key === 'entry' || key === 'binder') {
        if (!current) row.append(el('p', key === 'entry' ? '该条目已删除。保留修改会恢复条目，原牌册不存在时放入未入册牌仓。' : '该牌册已删除。保留修改会按原规格恢复牌册。'));
        else for (const [field,value] of Object.entries(current)) {
          if (previous?.[field] !== value) row.append(el('p',field + '：' + (previous?.[field] ?? '—') + ' → ' + (value ?? '—')));
        }
      } else if (key === 'nameOwner' && current) {
        const label = el('label','名称已被使用，请改名以保留草稿。'), input = el('input');
        input.maxLength = 64; input.value = item.op.name; label.append(input); row.append(label);
        input.oninput = () => { item.op.name = input.value.trim(); persist(); };
      } else row.append(el('p',key === 'ids' ? '格内成员或顺序已变化。' : '牌册内的条目或格位已变化。'));
    }
    row.append(button('保留我的修改',() => resolveItem(item,true)),button('采用最新值',() => resolveItem(item,false)));
    $('save-conflicts').append(row);
  }
  syncSaveControls();
}
async function applyDraft(dryRun) {
  if (saving || readOnly || !hasDirtyDraft()) return;
  const payload = batch(), signature = JSON.stringify(payload);
  if (!dryRun && signature !== verified) return;
  $('save-token-reload').hidden = true;
  show('save-modal'); showSaveItems();
  if (draft.items.some(i => i.conflict)) { $('save-status').textContent = '请逐项核对冲突后重新预览。'; return; }
  saving = true; verified = ''; syncSaveControls(); ++snapshotRequest;
  const wasUncertain = Boolean(draft.uncertain);
  if (!dryRun) { draft.uncertain = true; persist(false); }
  $('save-status').textContent = dryRun ? '正在核对服务端变更…' : '正在写入…';
  let repeatPreview = false;
  try {
    const result = await api('binders/apply',{}, {...payload,dry_run:dryRun,_viewer_token:meta('viewer-token')});
    if (dryRun) {
      verified = signature;
      $('save-status').textContent = '预演通过 · ' + (result.changes ?? payload.operations.length) + ' 项变更' +
        (result.total_qty_changed ? ' · 牌张库存数量有变化' : '') + '。';
      for (const warning of result.warnings || []) $('save-details').append(el('li',String(warning)));
    } else {
      const target = result.binder_id_map?.[scope] || scope;
      // Clear immediately after the write receipt, even if the following read fails.
      clearDraft(); scope = target; readOnly = true; $('save-modal').close();
      useSnapshot(await readSnapshot()); focusScope(target);
      $('binder-status').textContent = '牌册变更已保存。';
    }
  } catch (e) {
    $('save-status').textContent = e.message;
    const invalidToken = e.status === 403 && e.code === 'VIEWER_TOKEN_INVALID';
    if (invalidToken || (!dryRun && e.status >= 400 && e.status < 500)) {
      draft.uncertain = wasUncertain; persist(false);
    }
    if (invalidToken) {
      $('save-status').textContent = '本地查牌服务已重启，当前页面写入令牌已失效。未保存草稿已自动保留，请刷新页面后再确认保存。';
      $('save-token-reload').hidden = false;
    } else if (!dryRun && (e.status === 504 || e.code === 'VAULT_WRITE_TIMEOUT')) {
      draft.uncertain = true; persist();
      $('save-status').textContent = '写入超时，服务端可能已完成保存；请先重新预览并核对当前牌册，防止重复写入。';
    } else if (e.status === 409 && e.code === 'VAULT_CONFLICT') {
      try {
        const state = await readSnapshot();
        if (state.state_revision === draft.revision) throw Error('版本冲突，最新快照尚未就绪，请重新预览。');
        useSnapshot(state);
        const uncertain = Boolean(draft.uncertain);
        draft.uncertain = false;
        for (const item of draft.items) {
          const next = snapshotFor(item.op,state);
          if (uncertain) { item.conflict = true; item.uncertain = true; item.base = next; }
          else if (!same(item.base,next)) item.conflict = true;
          else item.base = next;
        }
        draft.revision = state.state_revision; external = false;
        persist(); showSaveItems(); repeatPreview = !uncertain && !readOnly && !draft.items.some(i => i.conflict);
        $('save-status').textContent = uncertain
          ? '上次写入超时且服务端状态已变化，已暂停自动重放；请逐项核对是否已入库。'
          : (repeatPreview ? '已保留草稿，正在重新预演。' : '已保留草稿，请核对外部变更。');
      } catch (failure) { $('save-status').textContent = failure.message; }
    } else if (!hasDirtyDraft()) $('binder-status').textContent = '已写入，重新读取失败：' + e.message;
  } finally {
    saving = false; render(); syncSaveControls();
  }
  if (repeatPreview) return applyDraft(true);
}
$('save-modal').addEventListener('cancel',e => { if (saving) e.preventDefault(); });
$('draft-preview').onclick = $('retry-preview').onclick = () => applyDraft(true);
$('confirm-save').onclick = () => applyDraft(false);
$('draft-discard').onclick = async () => {
  if (saving || !window.confirm('放弃全部未保存修改？')) return;
  clearDraft(); await reload();
};
$('reload').onclick = () => {
  manaSymbols?.resetFailed();
  renderColorChips();
  return reload();
};
async function revisionChanged(revision) {
  if (revision === server.state_revision && (!hasDirtyDraft() || revision === draft.revision) || saving) return;
  if (hasDirtyDraft()) { external = true; $('external-update-banner').hidden = false; }
  else await reload();
}
async function refreshDeckPoolOnly() {
  const seq = ++snapshotRequest;
  const detail = await api('binder', { id: 'decks' });
  if (seq !== snapshotRequest || saving || ['entry-modal','binder-modal','slot-modal'].some(id => $(id).open)) return;
  server = {
    ...server,
    entries: [...server.entries.filter(e => !isDeckEntry(e)), ...detail.entries],
    deck_pool_revision: detail.deck_pool_revision ?? server.deck_pool_revision ?? null,
    prefetching: Boolean(server.prefetching || detail.prefetching),
  };
  if (detail.prefetching) {
    cancelMetaRefresh();
    scheduleMetaRefresh(metaGeneration, 0);
  }
  render();
}
async function poll() {
  if (connection.offline || connection.conflict || document.hidden || hiddenPage || saving) return;
  try {
    const list = await api('binders');
    if (hiddenPage || saving) return;
    const deckChanged = list.deck_pool_revision !== undefined && server.deck_pool_revision !== undefined &&
      list.deck_pool_revision !== server.deck_pool_revision;
    if (list.state_revision !== server.state_revision || (hasDirtyDraft() && list.state_revision !== draft.revision)) {
      await revisionChanged(list.state_revision);
      if (deckChanged && hasDirtyDraft() && !hiddenPage && !saving) await refreshDeckPoolOnly();
    } else if (deckChanged) await reload();
  } catch (e) { $('binder-status').textContent = e.message; }
}
async function focusRequested(id) {
  if (!id) return;
  if (['pool','decks','all'].includes(id) || binderBy(id) || !server.state_revision) { focusScope(id); return; }
  // A peer may focus a binder created since our last directory read.
  try {
    const seq = ++snapshotRequest, state = await readSnapshot();
    if (seq !== snapshotRequest || saving || !state.binders.some(b => b.binder_id === id)) return;
    if (hasDirtyDraft()) external ||= draft.revision !== state.state_revision;
    useSnapshot(state); focusScope(id);
  } catch (error) { $('binder-status').textContent = error.message; }
}
function receiveEvent(text) {
  const lines = text.split('\n'), line = lines.find(s => s.startsWith('data:'));
  if (!line) return;
  const event = JSON.parse(line.slice(5));
  if (lines.includes('event: binder_focus') && event.binder_id) void focusRequested(event.binder_id);
  if (lines.includes('event: binder_updated')) void revisionChanged(event.revision);
}
async function subscribe() {
  if (host.skipSse || connection.conflict || hiddenPage || singleton?.isDormant()) return;
  const controller = eventController = new AbortController();
  try {
    const res = await request('/api/events',{},null,controller.signal);
    if (!res.ok) throw Error();
    if (!await connection.connected(controller.signal)) return;
    const reader = res.body.getReader(), decoder = new TextDecoder();
    let buffer = '';
    while (!controller.signal.aborted) {
      const {value,done} = await connection.read(reader, controller.signal); if (done || controller.signal.aborted) break;
      buffer += decoder.decode(value,{stream:true});
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        receiveEvent(buffer.slice(0,end)); buffer = buffer.slice(end+2);
      }
    }
  } catch { /* Reconnect while active. */ }
  finally {
    controller.abort();
    if (!connection.conflict && !hiddenPage && eventController === controller) reconnect = setTimeout(subscribe,1500);
  }
}
function onSuspend() {
  hiddenPage = true; ++snapshotRequest; cancelMetaRefresh(); clearInterval(pollTimer); clearTimeout(reconnect); eventController?.abort(); clearImages();
  clearRefreshes();
  for (const id of ['lightbox','card-modal','slot-modal','binder-modal','entry-modal']) if ($(id).open) $(id).close();
}
function start() {
  if (connection.conflict) return;
  hiddenPage = false; clearInterval(pollTimer); clearTimeout(reconnect); eventController?.abort();
  void subscribe();
  if (!connection.offline) void reload();
  pollTimer = setInterval(poll,60000);
}
document.addEventListener('visibilitychange',() => { if (!document.hidden) void poll(); });
const singleton = window.MTGViewerSingleton.createController({
  kind:'binders',scope:project || 'default',canYield:() => !hasDirtyDraft(),
  initialCommand:initialBinder ? {action:'focus_binder',binderId:initialBinder} : null,
  onSuspend,onResume:start,
  onCommand(cmd) { if (cmd?.action === 'focus_binder') void focusRequested(cmd.binderId); },
  onDormantChange(value,detail) {
    dormant = value; $('singleton-dormant').hidden = !value;
    $('singleton-dormant-text').textContent = detail?.reason === 'superseded_dirty'
      ? '另一标签页已接管。草稿已保留，可在此接管继续编辑，或预览并安全保存。'
      : detail?.reason === 'peer_dirty' ? '另一标签页有未保存的草稿，请在那里继续编辑。' : '牌册已在另一标签页打开。';
    document.querySelector('header.toolbar').hidden = document.querySelector('main').hidden = value;
    // Restore a reloaded dirty tab even if it was superseded during its first read.
    if (value && hasDirtyDraft() && !server.state_revision) void reload();
    render();
  }
});
for (const kind of ['card','decks']) window.MTGViewerSingleton.wirePeerLink($('nav-'+kind),kind,{
  project,controller:singleton,browserUrl:host.browserUrl || meta('viewer-browser-url'),inPlace:Boolean(host.inPlaceNav)
});
$('singleton-reclaim').onclick = () => singleton.reclaim();
if (!singleton.isDormant()) start();
