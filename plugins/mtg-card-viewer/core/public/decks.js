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
const isInBinder = c => c.physical_status === 'unowned' && Array.isArray(c.binder_entries) && c.binder_entries.length > 0;
const displayStatus = c => isInBinder(c) ? 'in_binder' : c.physical_status;
function binderLocationGroups(entries = []) {
  const map = new Map();
  for (const e of entries) {
    const label = e.binder_id
      ? (e.binder_name || e.binder_id) + (e.page != null && e.pocket != null ? ' P' + e.page + '-#' + e.pocket : '')
      : '未入册牌仓';
    const key = (e.binder_id || 'pool') + ':' + (e.page ?? '') + ':' + (e.pocket ?? '');
    const row = map.get(key) || { label, binder_name: e.binder_name || '', qty: 0 };
    row.qty += e.qty || 0;
    map.set(key, row);
  }
  return [...map.values()];
}
function formatBinderLocations(entries = [], slotQty = 1) {
  const groups = binderLocationGroups(entries);
  if (!groups.length) return { text: '', full: '' };
  const total = groups.reduce((sum, g) => sum + g.qty, 0);
  const showQty = groups.length > 1 || (slotQty > 1 && total !== slotQty);
  const parts = groups.map(g => g.label + (showQty || g.qty > 1 ? ' ×' + g.qty : ''));
  const full = parts.join(' · ');
  const text = parts.length > 2 ? parts.slice(0, 2).join(' · ') + ' 等 ' + parts.length + ' 处' : full;
  return { text, full };
}
const host = window.__MTG_HOST__ || {};
const params = key => new URLSearchParams(location.search).get(key) || new URLSearchParams(host.search).get(key);
const initialDeck = params('deck');
const meta = name => document.querySelector('meta[name="' + name + '"]')?.content || '';
const project = params('project') || meta('viewer-project');
const connection = window.createViewerConnection({
  project, host, meta, inactive: () => hiddenPage || singleton?.isDormant(),
  keepAliveWhenHidden: isDeckEditBusy,
  eventQuery: state => singleton?.eventQuery(state),
  stop() { clearTimeout(timer); },
  onEvent: receiveEvent,
  recover() {
    if (isDeckEditBusy()) pendingBinderRefresh = true;
    else void loadDecks($('deck-select').value || params('deck'));
  },
});
const { request, subscribe } = connection;
const manaSymbols = window.MTGManaSymbols?.createRenderer({ project, connection });
async function api(path, query = {}, body) {
  const response = await request('/api/' + path, query, body);
  const data = await connection.readJson(response);
  if (!response.ok) throw Object.assign(new Error(data.error || 'HTTP ' + response.status), {
    status:response.status, code:data.error_code || '', details:data.details || null,
  });
  return data;
}

const categories = ['主将','生物','鹏洛客','结界','神器','瞬间与法术','战役','地牌'];
const buckets = ['0','1','2','3','4','5','6','7+'];
const bucket = c => c.cmc >= 7 ? '7+' : String(Math.floor(c.cmc));
const modal = $('card-modal');
const exportModal = $('export-modal');
let exportSnapshot = null, exportModalSeq = 0, exportCopyTimer;
const pendingBlobUrls = new Map();
let decks = [], data, visible = [], modeView = 'visual', gcOnly = false, manaFilter = '';
const selectedStatuses = new Set();
let deckSeq = 0, listSeq = 0, lastFocusSeq = 0, timer, hiddenPage = false, pendingBinderRefresh = false;
let hasSnapshot = false;
let selected = '', card, vault, selectedSlot, modalSeq = 0;
const { printingLabel } = window.MTGCardDetail;
const detail = window.MTGCardDetail.create({
  state: () => ({ selected, card, vault, selectedSlot }), api, request, manaSymbols, el, badge, deckLink,
  wireBinderLink: (link, entry) => wireLink(link, 'binders', entry.binder_id || 'pool'),
});
try { modeView = localStorage.getItem('deck-viewer-mode') === 'text' ? 'text' : 'visual'; } catch {}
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
    img.onerror = () => img.remove();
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
    if (failed.has(node.dataset.src)) node.dataset.src = node.dataset.fallback || '';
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
function matches(c) {
  const search = $('search').value.trim().toLowerCase(), color = $('color').value;
  const status = displayStatus(c);
  if (search && ![c.en_name,c.zh_name,c.collector_number,
    ...(c.printings || []).flatMap(p => [p.set_code,p.collector_number,p.lang,p.finish,printingLabel(p)]),
    ...(c.binder_entries || []).flatMap(e => e.tags || []),
    ...(status === 'in_binder' ? binderLocationGroups(c.binder_entries).flatMap(g => [g.binder_name, g.label]) : [])]
    .some(s => s?.toLowerCase().includes(search))) return false;
  if ($('category').value && c.note_section_label !== $('category').value) return false;
  if (color && !c.color_identity?.includes(color)) return false;
  if (manaFilter && (c.note_section_label === '地牌' || bucket(c) !== manaFilter)) return false;
  if (gcOnly && !c.is_game_changer) return false;
  if (selectedStatuses.size && !selectedStatuses.has(status)) return false;
  return true;
}
function grouped(cards, group) {
  const sections = new Map();
  const order = { category:categories, mana:buckets, state:Object.values(states), flat:['卡表'] }[group];
  for (const key of order) sections.set(key, []);
  for (const c of cards) {
    const key = { category:c.note_section_label, mana:bucket(c), state:states[displayStatus(c)], flat:'卡表' }[group];
    if (!sections.has(key)) sections.set(key, []);
    sections.get(key).push(c);
  }
  return [...sections].filter(([, rows]) => rows.length);
}
function costSpan(cost) {
  const span = el('span', '', 'mana-cost');
  manaSymbols.renderManaCost(span, cost);
  return span;
}

function setPictureSource(picture, c) {
  const preferred = c.printing_image_url || c.image_url_en;
  picture.dataset.src = (failed.has(preferred) ? c.image_url_en : preferred) || '';
  picture.dataset.fallback = c.image_url_en || '';
}
function cardTitle(c) {
  return [[c.zh_name, c.en_name].filter(Boolean).join(' · ') + ' ×' + c.qty,
    c.role === 'commander' && '主将', states[displayStatus(c)], c.is_game_changer && 'GC',
    c.note, ...(c.printings || []).map(printingLabel)].filter(Boolean).join(' · ');
}
function cardButton(c, compact = false) {
  const visual = modeView === 'visual';
  const b = el('button', '', compact ? 'commander-card' : visual ? 'tile' : 'list-card');
  b.title = cardTitle(c);
  b.dataset.role = c.role;
  b.onclick = () => {
    if (swapModal.open) return toggleOutgoing(c, b);
    if (!isDeckEditBusy()) return openCard(c.en_name, false, c);
  };
  const status = displayStatus(c);
  b.dataset.state = status;
  const planned = status === 'unowned';
  const inBinder = status === 'in_binder';
  const unallocated = planned || inBinder;
  const printings = c.printings || [];
  const number = unallocated ? '' : c.collector_number;
  const tags = (compact
    ? [!printings.length && number]
    : [!unallocated && states[status], c.is_game_changer && 'GC', number, c.note]).filter(Boolean);
  const picture = visual ? el('span', '', 'picture') : b;
  setPictureSource(picture, c);
  if (visual) {
    if (!compact) {
      const stub = el('span', '', 'placeholder');
      stub.append(el('strong', c.zh_name || c.en_name), costSpan(c.mana_cost), el('small', c.note_section_label));
      picture.append(stub);
    }
    b.append(picture);
    const src = images.get(picture.dataset.src);
    if (src) putImage(picture, src);
    observer.observe(picture);
  } else {
    b.append(el('span', c.qty + '×', 'qty'));
    b.onpointerenter = b.onfocus = () => {
      const row = b.getBoundingClientRect?.();
      if (row) {
        const pane = $('deck-scroll').getBoundingClientRect();
        b.dataset.preview = row.top - pane.top < pane.bottom - row.bottom ? 'below' : 'above';
      }
      nearby.add(b);
      pumpImages();
    };
    b.onpointerleave = b.onblur = () => nearby.delete(b);
  }
  const caption = visual ? el('span', '', compact ? 'commander-info' : 'tile-caption') : b;
  caption.append(el('strong', c.zh_name || c.en_name, 'card-name'));
  if (!visual) b.append(costSpan(c.mana_cost));
  caption.append(el('span', c.zh_name ? c.en_name : '', 'en'));
  if (!visual && planned) b.append(badge(states.unowned, 'unowned'));
  if (!visual && inBinder) b.append(badge(states.in_binder, 'in-binder'));
  const meta = el('span', '', 'meta');
  if (visual) {
    meta.append(document.createTextNode(c.qty + '×'));
    if (c.mana_cost) meta.append(document.createTextNode(' · '), costSpan(c.mana_cost));
  }
  if (tags.length) meta.append(document.createTextNode((visual ? ' · ' : '') + tags.join(' · ')));
  if (visual) {
    caption.append(meta);
    const flags = el('span', '', 'card-flags');
    if (!compact && c.role === 'commander') flags.append(badge('主将', 'commander'));
    flags.append(badge(states[status], inBinder ? 'in-binder' : status));
    if (c.is_game_changer) flags.append(badge('GC', 'gc'));
    if (!compact && c.qty > 1) flags.append(badge('×' + c.qty, 'copies'));
    (compact ? caption : picture).append(flags);
    b.append(caption);
  }
  const footer = compact ? caption : visual ? b : meta;
  const hasPrefix = Boolean(visual || tags.length);
  if (inBinder) {
    const loc = formatBinderLocations(c.binder_entries, c.qty);
    if (loc.text) {
      const node = el('span', loc.text, hasPrefix ? 'binder-loc' : 'binder-loc solo');
      if (loc.full !== loc.text) node.title = loc.full;
      footer.append(node);
    }
  }
  if (printings.length) footer.append(el('span', printingLabel(printings[0]) +
    (printings.length > 1 ? ' +' + (printings.length - 1) : ''), 'printing-badge'));
  if (!visual) b.append(meta);
  if (visual && c.note) footer.append(el('span', c.note, 'tile-note'));
  return b;
}
const tileNodes = new Map();
const commanderNodes = new Map();
function drawCards() {
  observer.disconnect();
  nearby.clear();
  tileNodes.clear();
  for (const button of commanderNodes.values()) observer.observe(button);
  const sections = grouped((data?.cards || []).filter(matches), $('group').value);
  visible = sections.flatMap(([, cards]) => cards);
  const root = $('groups');
  root.className = modeView === 'text' ? 'text-groups' : '';
  root.replaceChildren(...sections.map(([label, cards]) => {
    const compact = modeView === 'visual' && label === '主将' && cards.every(c => c.role === 'commander');
    const section = el('section', '', compact ? 'group commander-group' : 'group'), heading = el('h2', label);
    if (!compact) heading.append(el('small', sumQty(cards) + ' 张', 'group-count'));
    if (!compact && data.deck.is_owner_deck) {
      const breakdown = el('small', '', 'group-states');
      for (const [key, count] of statusTotals(cards)) {
        breakdown.append(el('span', states[key] + ' ' + count));
      }
      heading.append(breakdown);
    }
    const list = el('div', '', compact ? 'commander-list' : modeView === 'visual' ? 'grid' : 'list');
    for (const c of cards) {
      const b = cardButton(c, compact);
      tileNodes.set(c, b);
      list.append(b);
    }
    section.append(heading, list);
    return section;
  }));
  $('shown').textContent = sumQty(visible) + ' 张';
  $('filter-toggle').dataset.active = String(hasActiveFilters());
  syncSwapPicking();
  if (data && !visible.length) root.append(el('p', '没有符合筛选条件的牌。'));
  pressed($('visual'), modeView === 'visual'); pressed($('text'), modeView === 'text');
  for (const b of document.querySelectorAll('[data-filter]')) {
    pressed(b, b.dataset.filter === 'all' ? !gcOnly && !selectedStatuses.size : gcOnly);
  }
  for (const b of document.querySelectorAll('[data-status]')) {
    pressed(b, selectedStatuses.has(b.dataset.status));
  }
}
function statusTotals(cards) {
  const counts = { genuine:0, proxy:0, in_transit:0, in_binder:0, unowned:0 };
  for (const c of cards) {
    const status = displayStatus(c);
    if (Object.hasOwn(counts, status)) counts[status] += c.qty;
  }
  return Object.entries(counts).filter(([, count]) => count);
}
function drawStatusFilters() {
  const box = $('status-filters');
  const owner = Boolean(data?.deck?.is_owner_deck);
  box.hidden = !owner;
  const track = $('state-track'), legend = $('state-legend');
  track.replaceChildren();
  legend.replaceChildren();
  if (!owner) {
    selectedStatuses.clear();
    legend.append(el('span', '牌友套牌', 'untracked'));
    return;
  }
  const totals = statusTotals(data.cards);
  for (const [key, count] of totals) {
    const part = el('span', '', key);
    part.style.flexGrow = String(count);
    track.append(part);
    legend.append(el('span', states[key] + ' ' + count, key));
  }
  const counts = Object.fromEntries(totals);
  for (const b of document.querySelectorAll('[data-status]')) {
    const key = b.dataset.status;
    const count = counts[key] || 0;
    b.textContent = states[key] + ' ' + count;
    b.className = count ? 'status-chip' : 'status-chip is-empty';
  }
}
function drawCurve() {
  const curve = data.stats.mana_curve, max = Math.max(1,...Object.values(curve));
  $('curve').replaceChildren(...buckets.map(key => {
    const b = el('button'), bar = el('span','','column');
    bar.style.height = (28 * curve[key] / max) + 'px';
    b.append(el('strong', curve[key]), bar, el('span', key));
    b.setAttribute('aria-label', '法术力值 ' + key + '，' + curve[key] + ' 张');
    pressed(b, manaFilter === key);
    b.onclick = () => {
      manaFilter = manaFilter === key ? '' : key;
      for (const item of $('curve').children) pressed(item, item === b && Boolean(manaFilter));
      drawCards();
    };
    return b;
  }));
}
function drawOverview() {
  const d = data.deck, s = data.stats;
  $('overview').hidden = false;
  $('deck-title').textContent = d.title;
  $('deck-select').title = d.title + ' · 切换套牌';
  $('deck-id').textContent = d.deck_id;
  $('ownership-label').textContent = d.is_owner_deck ? '本人套牌' : '牌友套牌';
  $('deck-total').textContent = s.total_cards + ' 张';
  $('deck-gc').textContent = s.gc_count + ' GC';
  const colors = normalizeColorIdentityLocal(d.colors);
  manaSymbols.renderColorIdentity($('deck-colors'), colors);
  $('byline').textContent = [d.author, !colors && d.colors, d.bracket, d.group_tag].filter(Boolean).join(' · ');
  $('byline').title = $('byline').textContent;
  const deckTags = Array.isArray(d.tags) ? d.tags : [];
  window.MTGTags?.renderTagBadges($('deck-tags'), deckTags, { el });
  $('deck-tags').hidden = !deckTags.length;
  commanderNodes.clear();
  $('commanders').replaceChildren(...data.cards.filter(c => c.role === 'commander').map(c => {
    const b = el('button', '主将');
    b.title = '主将 · ' + (c.zh_name || c.en_name);
    b.setAttribute('aria-label', b.title);
    b.onclick = () => openCard(c.en_name, false, c);
    setPictureSource(b, c);
    commanderNodes.set(c, b);
    return b;
  }));
  const metrics = [['总张数',s.total_cards],['地牌（含 MDFC）',s.land_count],['GC',s.gc_count]];
  if (d.is_owner_deck) {
    metrics.push(['代牌',s.proxy_count],['在途',s.in_transit_count]);
    if (s.in_binder_count > 0) metrics.push(['在牌册中',s.in_binder_count]);
    if (s.unowned_count > 0) metrics.push(['未持有',s.unowned_count]);
  }
  $('numbers').replaceChildren(...metrics.map(([key,value]) => {
    const group = el('div'); group.append(el('dt',key),el('dd',value)); return group;
  }));
  drawStatusFilters();
  drawCurve();
}
const tacticsTabs = ['1. 核心思路','2. 起手调度','3. 导师策略','4. 针对策略','5. 组合技列表'];
const levels = {direct_win:'直接致胜',conditional_win:'条件致胜',resource_engine:'资源引擎',synergy:'局部配合'};
let activeTacticsTab = 0, comboFilter = '', notesOpen = false;
const expandedCombos = new Set();
let guideCards = new Map();

function sourceLink(parent, value, combo) {
  const href = window.MTGCardDetail.safeExternalLink(value, combo ? 'commanderspellbook.com' : undefined);
  if (!href) return;
  const a = el('a',combo ? '查看组合来源' : '查看提示来源');
  a.href = href; a.rel = 'noopener noreferrer'; a.target = '_blank'; parent.append(a);
}
function setCardLabel(button) {
  const name = button.dataset.cardEn, zh = guideCards.get(name)?.zh_name;
  const label = zh || button.dataset.label || name;
  if (button.textContent !== label) button.textContent = label;
  button.title = zh ? zh + ' · ' + name : name;
}
function guideButton(name,inline = false,label = '') {
  const button = el('button','',(inline ? 'card-ref' : 'card-chip') + (guideCards.has(name) ? '' : ' external'));
  button.type = 'button'; button.dataset.cardEn = name; button.dataset.label = label;
  setCardLabel(button); button.onclick = () => openCard(name);
  return button;
}
function refreshTacticsCardLabels() {
  for (const button of $('tactics-body').querySelectorAll('[data-card-en]')) setCardLabel(button);
}
function richNode(tokens, tag = 'p') {
  const node = el(tag);
  for (const t of tokens || []) node.append(t.card ? guideButton(t.card,true,t.text) : document.createTextNode(t.text));
  return node;
}
function chips(names) {
  const wrap = el('div','','guide-chips');
  for (const name of names || []) wrap.append(guideButton(name));
  return wrap;
}
function paragraphs(parent, lines) {
  for (const line of lines || []) parent.append(richNode(line));
}
function articles(parent, items, render) {
  const grid = el('div','','guide-grid');
  for (const item of items) {
    const box = el('article','','guide-card'); render(box,item); grid.append(box);
  }
  parent.append(grid);
}
function drawCore(root, g) {
  paragraphs(root,g.summary);
  articles(root,g.win_lines,(box,line) => {
    box.append(richNode(line.title,'h3'),chips(line.cards));
    const meta = [levels[line.kind],line.mana_needed,line.needs_cmd && '需要主将',line.needs_gy && '需要坟场'].filter(Boolean);
    if (meta.length) box.append(el('small',meta.join(' · ')));
    box.append(richNode(line.description)); sourceLink(box,line.url,true);
  });
  if (g.key_cards.length) root.append(el('h3','核心组件'),chips(g.key_cards));
  if (g.notes.length) {
    const fold = el('details'); fold.open = notesOpen; fold.dataset.buildNotes = '';
    fold.append(el('summary','构筑备注与改动记录')); paragraphs(fold,g.notes); root.append(fold);
  }
}
function drawMulligan(root,g) {
  paragraphs(root,g.summary);
  articles(root,[['可留起手',g.keep_criteria],['重调信号',g.ship_criteria]].filter(([,a])=>a.length),
    (box,[title,lines]) => {box.append(el('h3',title)); paragraphs(box,lines);});
  articles(root,g.packages,(box,p) => {
    box.append(richNode(p.name,'h3'));
    for (const [i,group] of p.groups.entries()) {
      if (i) box.append(el('small','搭配'));
      box.append(chips(group));
    }
    if (p.sameTurn) box.append(badge('同回合'));
    if (p.note.length) box.append(richNode(p.note));
  });
  if (g.bottom.length) root.append(el('h3','优先垫底'),chips(g.bottom));
}
function drawTutors(root,g) {
  paragraphs(root,g.summary);
  if (!g.items.length) root.append(el('p','本套牌未配置常规导师牌，主要依靠过牌或主将引擎推进。'));
  articles(root,g.items,(box,item) => {
    box.append(guideButton(item.card),richNode(item.scope));
    for (const target of item.targets) box.append(richNode(target.scenario,'h4'),chips(target.cards),richNode(target.reason));
  });
}
function drawThreats(root,g) {
  paragraphs(root,g.summary);
  if (!g.threats.length) root.append(el('p','当前牌表未记录需要优先处理的克制组件。'));
  articles(root,g.threats,(box,t) => {
    const high = t.severity === 'high'; box.dataset.severity = high ? 'high' : 'medium';
    box.append(badge(high ? '高影响' : '需留意'),richNode(t.category,'h3'),chips(t.cards),richNode(t.impact),
      richNode(t.counterplay),chips(t.answers));
  });
  if (g.stax_locks.length) root.append(el('h3','本套牌的限制组件'),chips(g.stax_locks));
  if (g.reminders.length) root.append(el('h3','关键堆叠与响应提示'));
  for (const r of g.reminders) {
    const box = el('div','','guide-card');
    if (r.watch) box.append(guideButton(r.watch));
    box.append(richNode(r.response)); sourceLink(box,r.url,false); root.append(box);
  }
}
function drawCombos(root,combos) {
  if (!combos.length) {root.append(el('p','当前牌表未收录组合技，请参阅核心思路中的节奏或战斗路线。')); return;}
  const controls = el('div','','guide-chips');
  for (const [key,label] of [['','全部'],...Object.entries(levels)]) {
    const b = el('button',label); b.type = 'button'; pressed(b,key === comboFilter);
    b.onclick = () => { rememberTactics(); comboFilter = key; renderTacticsTab(); }; controls.append(b);
  }
  root.append(controls);
  const filtered = combos.filter(c => !comboFilter || comboFilter === c.category);
  if (!filtered.length) root.append(el('p','当前分类没有收录的组合技。'));
  articles(root,filtered,(box,c) => {
    box.append(badge([c.custom && '定制路线',c.category_label,c.mana_needed].filter(Boolean).join(' · ')),richNode(c.title,'h3'));
    for (const u of c.uses) {
      const row = el('div','','guide-chips');
      row.append(guideButton(u.card),el('small',[u.quantity > 1 && u.quantity+' 张',u.zones.join(' / ')].filter(Boolean).join(' · ')));
      paragraphs(row,u.state); box.append(row);
    }
    for (const group of c.groups) box.append(chips(group));
    for (const s of [...c.produces,c.needs_cmd && '需要主将',c.needs_gy && '需要坟场'].filter(Boolean)) box.append(badge(s));
    if (c.prerequisites.length || c.steps.length || c.note.length) {
      const details = el('details');
      details.dataset.comboId = (c.custom ? 'custom/' : 'book/') + c.id;
      details.open = expandedCombos.has(details.dataset.comboId);
      details.append(el('summary','前提与执行步骤'));
      if (c.prerequisites.length) details.append(el('h4','前提'));
      paragraphs(details,c.prerequisites);
      const steps = el('ol'); for (const s of c.steps) steps.append(richNode(s,'li'));
      details.append(steps); paragraphs(details,c.note); box.append(details);
    }
    sourceLink(box,c.url,true);
  });
}
function rememberTactics() {
  const root = $('tactics-body');
  for (const d of root.querySelectorAll('[data-combo-id]')) {
    if (d.open) expandedCombos.add(d.dataset.comboId); else expandedCombos.delete(d.dataset.comboId);
  }
  const notes = root.querySelector('[data-build-notes]');
  if (notes) notesOpen = notes.open;
}
function renderTacticsTab() {
  const root = $('tactics-body'), guide = data.tactics_guide;
  root.replaceChildren();
  const tabs = Array.from($('tactics-tabs').children);
  for (const [i,b] of tabs.entries()) {
    b.setAttribute('aria-selected',String(i === activeTacticsTab)); b.tabIndex = i === activeTacticsTab ? 0 : -1;
  }
  root.setAttribute('aria-labelledby',tabs[activeTacticsTab].id);
  const views = [[drawCore,guide.core_plan],[drawMulligan,guide.mulligan],[drawTutors,guide.tutors],
    [drawThreats,guide.hate_strategy],[drawCombos,guide.combos]];
  const [draw,section] = views[activeTacticsTab]; draw(root,section);
}
function drawTactics(changed) {
  const guide = data.tactics_guide;
  $('tactics-panel').hidden = !guide;
  if (!guide) return;
  guideCards = new Map(data.cards.map(c=>[c.en_name,c]));
  if (changed) {activeTacticsTab = 0; comboFilter = ''; expandedCombos.clear(); notesOpen = false;}
  else rememberTactics();
  $('tactics-counts').textContent = guide.core_plan.win_lines.length+' 条致胜线 · '+guide.tutors.items.length+' 张导师 · '+guide.combos.length+' 条组合技';
  const tabs = $('tactics-tabs');
  tabs.replaceChildren(...tacticsTabs.map((name,i) => {
    const b = el('button',name); b.type = 'button'; b.id = 'guide-tab-'+i;
    b.setAttribute('role','tab'); b.setAttribute('aria-controls','tactics-body');
    b.onclick = () => {rememberTactics(); activeTacticsTab = i; renderTacticsTab();};
    b.onkeydown = e => {
      if (!['ArrowLeft','ArrowRight'].includes(e.key)) return;
      e.preventDefault();
      const next = tabs.children[(i + (e.key === 'ArrowRight' ? 1 : -1) + tacticsTabs.length) % tacticsTabs.length];
      next.click(); next.focus();
    };
    return b;
  }));
  renderTacticsTab();
}

function resetFilters() {
  gcOnly = false; selectedStatuses.clear(); manaFilter = ''; $('category').value = ''; $('color').value = ''; $('search').value = '';
}
function showFilters(show) {
  $('deck-filters').hidden = !show;
  $('filter-toggle').setAttribute('aria-expanded', String(show));
  if (show) {
    $('deck-scroll').scrollTop = 0;
    $('search').focus();
  }
}
$('filter-toggle').onclick = () => showFilters($('deck-filters').hidden);
function clearOverview() {
  $('overview').hidden = $('tactics-panel').hidden = true;
  showFilters(false);
  $('deck-scroll').scrollTop = 0;
  $('deck-title').textContent = '选择套牌';
  $('deck-select').title = '切换套牌';
  $('byline').title = $('byline').textContent = '';
  $('deck-tags').replaceChildren();
  $('deck-tags').hidden = true;
  $('edit-deck-tags').hidden = true;
  $('deck-colors').replaceChildren();
  commanderNodes.clear();
  $('commanders').replaceChildren();
}
const delays = [1500,3000,5000,6000,6000,6000,6000,6000];
const metadataFields = ['printing_image_url_back','separate_images','card_id','image_url_en','image_url_zh','cmc','zh_name'];
function enrich(seq, result, attempt = 0) {
  const pending = (result.prefetching || result.missing_meta_count > 0) && attempt < delays.length;
  $('deck-status').textContent = pending ? '正在补齐卡图元数据…' : result.missing_meta_count ? '部分卡图暂无元数据' : '';
  if (!pending) return;
  timer = setTimeout(async () => {
    if (connection.offline || connection.conflict) return;
    try {
      const next = await api('deck', { id: data.deck.deck_id });
      if (seq !== deckSeq) return;
      const byName = new Map(next.cards.map(c => [c.role + ':' + c.en_name, c]));
      const retired = new Set();
      let redraw = false, renamed = false;
      for (const c of data.cards) {
        const updated = byName.get(c.role + ':' + c.en_name);
        if (!updated || !metadataFields.some(key => c[key] !== updated[key])) continue;
        const tile = tileNodes.get(c);
        const picture = tile?.querySelector('.picture');
        const matched = matches(c);
        if (c.image_url_en !== updated.image_url_en) {
          if (c.image_url_en) retired.add(c.image_url_en);
          failed.delete(updated.image_url_en);
          for (const target of [picture || tile, commanderNodes.get(c)]) {
            if (!target) continue;
            target.dataset.fallback = updated.image_url_en || '';
            if (!c.printing_image_url || failed.has(c.printing_image_url)) {
              target.querySelector('img.card-art')?.remove();
              target.dataset.src = target.dataset.fallback;
            }
          }
        }
        if (c.zh_name !== updated.zh_name) {
          renamed = true;
          const commander = commanderNodes.get(c);
          if (commander) {
            commander.title = '主将 · ' + (updated.zh_name || c.en_name);
            commander.setAttribute('aria-label', commander.title);
          }
          if (tile) {
            tile.title = cardTitle({ ...c, zh_name:updated.zh_name });
            const title = updated.zh_name || c.en_name;
            tile.querySelector('.card-name').textContent = title;
            tile.querySelector('.en').textContent = updated.zh_name ? c.en_name : '';
            const placeholder = picture?.querySelector('strong');
            if (placeholder) placeholder.textContent = title;
          }
        }
        if ($('group').value === 'mana' && bucket(c) !== bucket(updated)) redraw = true;
        for (const key of metadataFields) if (key in updated || key in c) c[key] = updated[key];
        if (matched !== matches(c)) redraw = true;
      }
      for (const c of data.cards) retired.delete(c.image_url_en);
      for (const src of retired) {
        requests.get(src)?.abort();
        if (images.has(src)) URL.revokeObjectURL(images.get(src));
        images.delete(src);
        failed.delete(src);
      }
      data.stats.mana_curve = next.stats.mana_curve;
      if (renamed && data.tactics_guide) refreshTacticsCardLabels();
      drawCurve();
      if (redraw) drawCards();
      pumpImages();
      enrich(seq, next, attempt + 1);
    } catch (e) { if (seq === deckSeq) $('deck-status').textContent = e.message; }
  }, delays[attempt]);
}
function exportSlotLines({ card, name, totalQty }) {
  const groups = new Map();
  let remaining = totalQty;
  if (card.physical_status !== 'unowned' && card.physical_status !== 'untracked' && Array.isArray(card.printings)) {
    for (const p of card.printings) {
      const set = String(p?.set_code || '').trim().toUpperCase();
      const cn = String(p?.collector_number || '').trim();
      const qty = Math.floor(Number(p?.qty) || 0);
      if (!/^[A-Z0-9-]{2,10}$/.test(set) || !/[A-Z]/.test(set) ||
          cn.length < 1 || cn.length > 32 || !/^[^\s*()[\]/\\|#]+$/.test(cn) || qty <= 0) continue;
      const key = set + '\0' + cn;
      const group = groups.get(key) || { set, cn, qty: 0 };
      const count = Math.min(remaining, qty);
      group.qty += count;
      groups.set(key, group);
      remaining -= count;
      if (!remaining) break;
    }
  }
  const lines = Array.from(groups.values(), g => g.qty + ' ' + name + ' (' + g.set + ') ' + g.cn);
  if (remaining > 0) lines.push(remaining + ' ' + name);
  return lines;
}

function formatDeckExport(cards) {
  const main = [], commanders = [];
  let totalCards = 0;
  for (const card of Array.isArray(cards) ? cards : []) {
    const name = String(card?.en_name || '').trim();
    const totalQty = Math.floor(Number(card?.qty) || 0);
    if (!name || totalQty <= 0 || (card.role !== 'main' && card.role !== 'commander')) continue;
    const slots = card.role === 'main' ? main : commanders;
    slots.push({ card, name, totalQty, key: name.toLowerCase() });
    totalCards += totalQty;
  }
  main.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const text = [main, commanders].map(slots => slots.flatMap(exportSlotLines).join('\n')).filter(Boolean).join('\n\n');
  return { text, totalCards };
}

function exportFilename(deck) {
  const clean = value => {
    const name = String(value || '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim();
    return /^\.+$/.test(name) ? '' : name;
  };
  const file = String(deck?.repo_txt_file || '').split(/[\\/]/).filter(Boolean).at(-1);
  const name = clean(file) || clean(deck?.deck_id) || 'deck';
  return /\.txt$/i.test(name) ? name : name + '.txt';
}

function hasActiveFilters() {
  return Boolean($('search').value.trim() || $('category').value || $('color').value || manaFilter || gcOnly || selectedStatuses.size);
}
function syncExportButton() {
  $('export-text').disabled = hiddenPage || !data?.deck || swapModal.open || deckTagsModal?.open || deckSaving;
}
$('export-text').onclick = () => {
  if (!data?.deck || isDeckEditBusy()) return;
  ++exportModalSeq;
  clearTimeout(exportCopyTimer);
  $('export-copy').textContent = '一键复制';
  const { text, totalCards } = formatDeckExport(data.cards);
  const filename = exportFilename(data.deck);
  exportSnapshot = { text, filename, totalCards };
  $('export-meta').textContent = data.deck.title + ' · ' + totalCards + ' 张';
  $('export-hint').textContent = (hasActiveFilters() ? '始终导出完整套牌（已忽略当前页面筛选）' : '导出当前完整套牌') +
    '；有版本记录附带 (系列) 编号，主将位于末尾空行后，导入外部平台时按需指定主将。';
  $('export-preview').value = text;
  $('export-copy').disabled = $('export-download').disabled = !text;
  $('export-status').textContent = text ? '' : '当前套牌无可导出牌张';
  exportModal.showModal();
};

function selectExportPreview() {
  const preview = $('export-preview');
  preview.focus?.();
  preview.select?.();
}
async function copyExport(text, seq) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  if (seq !== exportModalSeq || !exportModal.open) return null;
  selectExportPreview();
  try { return Boolean(document.execCommand?.('copy')); }
  catch { return false; }
}
$('export-copy').onclick = async () => {
  const seq = exportModalSeq, text = exportSnapshot?.text || '';
  if (!text) return;
  const copied = await copyExport(text, seq);
  if (seq !== exportModalSeq || !exportModal.open) return;
  clearTimeout(exportCopyTimer);
  if (copied) {
    $('export-copy').textContent = '已复制';
    $('export-status').textContent = '已复制到剪贴板';
    exportCopyTimer = setTimeout(() => {
      if (seq === exportModalSeq && exportModal.open) $('export-copy').textContent = '一键复制';
    }, 1500);
  } else {
    $('export-copy').textContent = '一键复制';
    selectExportPreview();
    $('export-status').textContent = '剪贴板不可用，已全选文本请手动复制';
  }
};

function releaseExportUrl(url) {
  clearTimeout(pendingBlobUrls.get(url));
  pendingBlobUrls.delete(url);
  URL.revokeObjectURL?.(url);
}
function releaseExportUrls() {
  for (const url of pendingBlobUrls.keys()) releaseExportUrl(url);
}
$('export-download').onclick = () => {
  const { text, filename } = exportSnapshot || {};
  if (!text) return;
  const unsupported = '当前环境不支持直接下载，请使用一键复制';
  if (typeof Blob !== 'function' || typeof URL?.createObjectURL !== 'function') {
    $('export-status').textContent = unsupported;
    return;
  }
  let url, a;
  try {
    const blob = new Blob([text.endsWith('\n') ? text : text + '\n'], { type: 'text/plain;charset=utf-8' });
    url = URL.createObjectURL(blob);
    a = el('a');
    a.href = url;
    a.download = filename;
    a.hidden = true;
    document.body?.append?.(a);
    a.click();
    pendingBlobUrls.set(url, setTimeout(() => releaseExportUrl(url), 1000));
    $('export-status').textContent = '已开始下载 ' + filename + '（如未开始下载，请使用一键复制）';
  } catch {
    if (url) releaseExportUrl(url);
    $('export-status').textContent = unsupported;
  } finally {
    a?.remove?.();
  }
};
exportModal.onclose = () => {
  if (exportModal.open) return;
  clearTimeout(exportCopyTimer);
  ++exportModalSeq;
  $('export-copy').textContent = '一键复制';
  exportSnapshot = null;
  flushPendingBinderRefresh();
};
exportModal.onclick = e => { if (e.target === exportModal) exportModal.close(); };
$('export-dismiss').onclick = () => exportModal.close();

const editModal = $('slot-edit-modal'), swapModal = $('swap-modal'), deckTagsModal = $('deck-tags-modal');
const canEditDeck = () => Boolean(data?.deck?.is_owner_deck) &&
  !data?.migration_required && Boolean(data?.deck_edit_revision);
let previewSeq = 0, frozenPreview = null, deckSaving = false;
let deckTagsPreviewSeq = 0, frozenDeckTagsPreview = null, deckTagsRefreshing = false;
let pendingFocusDeckId = '', editBlock = '', slotCatalog = [], catalogSeq = 0;
const pendingDeckRefreshes = new Set();
function isDeckEditBusy() { return Boolean(editModal?.open || swapModal?.open || deckTagsModal?.open || deckSaving); }
function syncEditVisibility() {
  singleton?.busyChanged();
  connection.updateStreamVisibility();
}

function syncDeckAccess() {
  const banner = $('readonly-mode-banner');
  banner.textContent = data?.migration_required ? '当前牌册数据库为旧版 Schema，请在终端执行迁移后再编辑' : '';
  banner.hidden = !banner.textContent;
  const editable = canEditDeck();
  $('open-swap').hidden = !editable;
  $('open-swap').disabled = !editable || swapModal.open || deckTagsModal?.open || deckSaving;
  $('edit-deck-tags').hidden = !editable;
  $('edit-deck-tags').disabled = !editable || isDeckEditBusy();
  $('edit-slot').hidden = !editable || !selectedSlot;
  $('swap-slot').hidden = !editable || !selectedSlot || selectedSlot.role !== 'main';
}
const sources = {
  genuine: [['binder','从牌册取出'], ['new','新购入']],
  proxy: [['idle_proxy','从闲置代牌取出'], ['proxy_new','新制代牌']],
  in_transit: [['in_transit','登记在途']],
  unowned: [['unowned','仅登记未持有']],
};
const destinations = {
  genuine: [['binder','退回未入册牌仓'], ['remove','彻底移除']],
  proxy: [['idle_proxy','退回闲置代牌'], ['remove','销毁 / 移除']],
  in_transit: [['','请选择在途订单去向'], ['binder','解除绑定留作通用在途'], ['remove','取消该在途订单']],
  unowned: [],
};
function slotOptions(id, options) {
  const select = typeof id === 'string' ? $(id) : id;
  select.replaceChildren(...options.map(([key, label]) => {
    const option = el('option', label);
    option.value = key;
    return option;
  }));
  select.value = options[0]?.[0] ?? '';
}
function arrivalOrder(slot) {
  const orders = slot.transit_orders;
  return slot.physical_status === 'in_transit' && Array.isArray(orders) &&
    orders.length === 1 && orders[0].qty === slot.qty ? orders[0] : null;
}
function syncSlotControls() {
  const blocked = deckSaving || Boolean(editBlock) || !canEditDeck() || connection.conflict;
  $('edit-slot').disabled = $('swap-slot').disabled = $('slot-fields').disabled = $('slot-dismiss').disabled = deckSaving;
  $('slot-arrive').disabled = $('slot-preview').disabled = blocked;
  $('slot-confirm').disabled = blocked || !frozenPreview;
}
function invalidatePreview() {
  ++previewSeq;
  frozenPreview = null;
  $('slot-summary').hidden = true;
  if (!editBlock) $('slot-feedback').textContent = '';
  syncSlotControls();
}
function updateSlotFields() {
  const status = $('slot-status').value, old = selectedSlot.physical_status;
  const change = status !== old, unowned = status === 'unowned';
  $('slot-source-row').hidden = !change;
  $('slot-dest-row').hidden = !change || old === 'unowned';
  $('slot-dest').required = change && old === 'in_transit';
  $('slot-transit-warning').hidden = !$('slot-dest').required;
  $('slot-transit-row').hidden = !change || status !== 'in_transit';
  $('slot-reason').required = change && old === 'genuine' && $('slot-dest').value === 'remove';
  $('slot-reason-row').hidden = !$('slot-reason').required;
  $('slot-keep').textContent = change ? '自动跟随来源 / 默认' : '保持不变';
  $('slot-clear').hidden = $('slot-clear').disabled = change;
  if (change && $('slot-print-mode').value === 'clear') $('slot-print-mode').value = 'keep';
  $('slot-print-mode').disabled = unowned;
  $('slot-print-fields').hidden = unowned || $('slot-print-mode').value !== 'set';
  $('slot-qty').max = String(selectedSlot.qty);
  $('slot-qty').disabled = change || selectedSlot.qty === 1;
  if (change) $('slot-qty').value = String(selectedSlot.qty);
  const checkStock = change && ['binder','idle_proxy','in_transit'].includes($('slot-source').value);
  $('slot-print-hint').textContent = unowned ? '未持有槽位不记录印次'
    : checkStock ? '选择版本后将严格按实物库存核验该印刷版本可用量' : '';
}
function showSlotContext() {
  const slot = selectedSlot, order = arrivalOrder(slot);
  $('slot-context').textContent = [slot.zh_name, slot.en_name, slot.role === 'commander' ? '主将' : '主牌',
    states[slot.physical_status] + ' ×' + slot.qty, ...(slot.printings || []).map(printText)].filter(Boolean).join(' · ');
  $('slot-arrival').hidden = slot.physical_status !== 'in_transit';
  $('slot-arrive').hidden = !order;
  $('slot-order').textContent = order ? '订单 #' + order.id + ' · ' + order.qty + ' 张 · ' + (order.note || '无备注')
    : '该槽位含多笔或数量不匹配的在途订单，确认到货请交由 Agent 或 CLI 处理';
  updateSlotFields();
}
function updatePrintOptions(item = slotCatalog[$('slot-printing').value], lang = 'slot-lang', finish = 'slot-finish') {
  const choices = values => [['','未指定'], ...values.map(v => [v,v])];
  slotOptions(lang, choices(item?.langs.size ? [...item.langs] : ['en','zhs','zht','ja']));
  slotOptions(finish, choices(item?.finishes.size ? [...item.finishes] : ['nonfoil','foil','etched','glossy']));
}
function mergeSlotPrintings(catalog, slot, stock) {
  const versions = new Map();
  function add(p, source) {
    if (!p.set_code || !p.collector_number) return;
    const key = p.set_code + '/' + p.collector_number;
    const item = versions.get(key) || { set_code:p.set_code, collector_number:p.collector_number,
      set_name:p.set_name, langs:new Set(), finishes:new Set(), sources:new Set() };
    for (const lang of p.langs || []) item.langs.add(lang);
    for (const finish of p.finishes || []) item.finishes.add(finish);
    if (p.lang) item.langs.add(p.lang);
    if (p.finish) item.finishes.add(p.finish);
    if (source) item.sources.add(source);
    versions.set(key, item);
  }
  for (const p of catalog) add(p);
  for (const p of slot.printings || []) add(p, '当前槽位');
  for (const p of stock.binder_entries || []) add(p, '库内现货');
  for (const row of stock.idle_proxies || []) {
    for (const p of row.printings || []) add(p, '闲置代牌');
  }
  for (const p of stock.unbound_transit_printings || []) add(p, '通用在途');
  return [...versions.values()];
}
async function loadSlotPrintings() {
  const seq = ++catalogSeq, slot = selectedSlot, query = { name:slot.en_name };
  $('slot-print-status').textContent = '正在读取版本…';
  const [result, stock] = await Promise.all([
    api('card/printings', query).catch(error => ({ error:error.message })),
    api('stock', query).catch(error => ({ error:error.message })),
  ]);
  if (seq !== catalogSeq) return;
  slotCatalog = mergeSlotPrintings(result.printings || [], slot, stock);
  slotOptions('slot-printing', [['','请选择版本'], ...slotCatalog.map((p,i) =>
    [String(i), [printingLabel(p),p.set_name,...p.sources].filter(Boolean).join(' · ')])]);
  $('slot-print-status').textContent = result.error || stock.error || (!slotCatalog.length ? '暂无可选版本'
    : result.truncated ? '仅显示部分印刷版本' : '');
}
$('edit-slot').onclick = () => {
  if (!canEditDeck() || !selectedSlot || isDeckEditBusy()) return;
  const slot = selectedSlot;
  $('slot-status').value = slot.physical_status;
  $('slot-note').value = slot.note || '';
  $('slot-reason').value = $('slot-transit-note').value = '';
  $('slot-print-mode').value = 'keep';
  $('slot-qty').value = String(slot.qty);
  slotCatalog = [];
  slotOptions('slot-printing', [['','请选择版本']]);
  updatePrintOptions();
  slotOptions('slot-source', sources[slot.physical_status]);
  slotOptions('slot-dest', destinations[slot.physical_status]);
  showSlotContext();
  invalidatePreview();
  editModal.showModal();
  syncEditVisibility();
};
for (const id of ['slot-status','slot-source','slot-dest','slot-print-mode','slot-printing','slot-lang','slot-finish']) {
  $(id).onchange = () => {
    invalidatePreview();
    if (id === 'slot-status') slotOptions('slot-source', sources[$(id).value]);
    if (id === 'slot-printing') updatePrintOptions();
    if (id === 'slot-print-mode' && $(id).value === 'set' && !slotCatalog.length) void loadSlotPrintings();
    updateSlotFields();
  };
}
for (const id of ['slot-note','slot-reason','slot-transit-note','slot-qty']) $(id).oninput = invalidatePreview;

function slotPayload(arrive) {
  const slot = selectedSlot, status = $('slot-status').value;
  const base = { deck_id:data.deck.deck_id, en_name:slot.en_name, role:slot.role, expected_revision:data.deck_edit_revision };
  if (arrive) return { ...base, op:'transit_arrive', order_id:arrivalOrder(slot).id };
  const payload = { ...base, op:'update_slot', status, slot_note:$('slot-note').value };
  if (status !== slot.physical_status) {
    payload.source = $('slot-source').value;
    payload.out_dest = $('slot-dest').value || null;
    if ($('slot-dest').required && !payload.out_dest) {
      $('slot-dest').focus();
      throw Error('请选择在途订单去向');
    }
    if ($('slot-reason').required) payload.reason = $('slot-reason').value;
    if (status === 'in_transit') payload.transit_note = $('slot-transit-note').value;
  }
  if (status === 'unowned') return payload;
  const mode = $('slot-print-mode').value;
  if (mode === 'clear' && status === slot.physical_status) payload.printing = null;
  if (mode === 'set') {
    const item = slotCatalog[$('slot-printing').value];
    if (!item) throw Error('请选择印刷版本');
    const qty = status === slot.physical_status ? Number($('slot-qty').value) : slot.qty;
    if (!Number.isInteger(qty) || qty < 1 || qty > slot.qty) throw Error('印次张数应在 1 到 ' + slot.qty + ' 之间');
    payload.printing = { set_code:item.set_code, collector_number:item.collector_number,
      lang:$('slot-lang').value, finish:$('slot-finish').value, qty };
  }
  return payload;
}

const printText = p => printingLabel(p) + ' ×' + p.qty;
const printList = rows => rows.map(printText).join('、') || '无印次';
const transitActions = { arrived:'到货', created:'新建', merged:'合并', split:'拆分',
  unbound:'解绑', cancelled:'取消', rebound:'重新绑定' };
function showPreview(previewData) {
  const { payload, summary, warnings } = previewData;
  const swap = payload.op === 'swap';
  const result = $(swap ? 'swap-summary' : 'slot-summary');
  const line = (text, warning = false) => result.append(el('p', text, warning ? 'slot-warning' : ''));
  const arrive = payload.op === 'transit_arrive';
  result.replaceChildren(el('h3', arrive ? '到货预演 · 转为正版' : '变更预演'));
  if (swap) {
    const visualHost = el('div', '', 'swap-preview-visual');
    result.append(visualHost);
    renderSwapPreviewVisual(visualHost, previewData);
    for (const row of summary.outgoing || []) {
      const dest = destinations[row.physical_status]?.find(([key]) => key === row.out_dest);
      line(['换出', row.en_name, states[row.physical_status] + ' ×' + row.qty, dest?.[1]].filter(Boolean).join(' · '),
        row.out_dest === 'remove');
    }
    if (payload.reason) line('移除原因 · ' + payload.reason, true);
    for (const row of summary.incoming || []) {
      const source = sources[row.physical_status]?.find(([key]) => key === row.source);
      line('换入 · ' + row.en_name + ' · ' + (source?.[1] || row.source) + ' ×' + row.qty);
    }
  } else if (!arrive) {
    line(states[selectedSlot.physical_status] + ' → ' + states[payload.status] + ' ×' + selectedSlot.qty);
    if (payload.source) line('来源 · ' + sources[payload.status].find(([key]) => key === payload.source)[1]);
    if (payload.out_dest) line('原实体 · ' + destinations[selectedSlot.physical_status].find(([key]) => key === payload.out_dest)[1]
      + (payload.reason ? ' · ' + payload.reason : ''), payload.out_dest === 'remove');
    if (payload.slot_note !== (selectedSlot.note || '')) line('槽位备注 · ' + (selectedSlot.note || '无') + ' → ' + (payload.slot_note || '清空'));
  }
  const prefix = row => swap && row.en_name ? row.en_name + ' · ' : '';
  for (const m of summary.binder_movements || []) {
    line(prefix(m) + binderLocationGroups([m])[0].label + ' · ' + (m.action === 'take' ? '取出' : '退回') +
      ' ×' + m.qty + ' · ' + (m.printing ? printingLabel(m.printing) : '无印次'));
  }
  for (const t of summary.transit_updates || []) {
    line(prefix(t) + '订单 #' + t.order_id + ' · ' + (transitActions[t.action] || t.action) + ' · ' +
      t.qty_before + ' → ' + t.qty_after + ' 张 · ' + (t.note || '无备注'));
  }
  for (const p of summary.proxy_updates || []) line(prefix(p) + '闲置代牌 · ' + p.qty_before + ' → ' + p.qty_after + ' 张');
  for (const p of summary.printing_changes || []) {
    if (swap) line('印次 · ' + p.en_name);
    else if (p.before.length) line('原有印次将被清除或替换', true);
    line('变更前 · ' + printList(p.before));
    line('变更后 · ' + printList(p.after));
  }
  for (const warning of warnings) line(warning, true);
  result.hidden = false;
  result.scrollIntoView?.({ block:swap ? 'start' : 'nearest' });
}
function editErrorMessage(error, reason) {
  const { code, details } = error;
  let message = error.message;
  switch (code) {
    case 'VAULT_CONFLICT':
      message = '套牌或牌册库存已被外部修改，请刷新最新数据后重新预演';
      break;
    case 'EXTERNAL_DRIFT':
      message = '投影文件已被外部手工修改，已拒绝覆盖，请交由 Agent 或 CLI 核对差异' +
        (details?.path ? ' · ' + details.path : '');
      break;
    case 'PRINTING_STOCK_INSUFFICIENT':
      message = '该印刷版本库存不足，可用 ' + details?.available + ' 张，需要 ' + details?.required + ' 张';
      break;
    case 'REASON_REQUIRED':
      message = '移除原因必填';
      reason.focus();
      break;
    case 'VIEWER_TOKEN_INVALID':
      message = '服务已重启，写入令牌已失效，请刷新页面后重试';
      break;
    case 'VAULT_WRITE_TIMEOUT':
      message = '写入耗时超时，服务端可能已完成保存，请刷新核对最终状态';
      break;
  }
  return message;
}
function blockEdit(code) {
  if (['VAULT_CONFLICT','EXTERNAL_DRIFT','VAULT_WRITE_TIMEOUT','VIEWER_TOKEN_INVALID'].includes(code)) {
    editBlock = code;
    $('slot-refresh').hidden = $('deck-tags-refresh').hidden = code === 'VIEWER_TOKEN_INVALID';
    $('slot-reload').hidden = $('deck-tags-reload').hidden = code !== 'VIEWER_TOKEN_INVALID';
  }
}
function slotError(error) {
  blockEdit(error.code);
  invalidatePreview();
  $('slot-feedback').textContent = editErrorMessage(error, $('slot-reason'));
}
async function previewSlot(arrive) {
  if (deckSaving || editBlock || !editModal.open || !canEditDeck() || (arrive && !arrivalOrder(selectedSlot))) return;
  invalidatePreview();
  const seq = previewSeq;
  try {
    const payload = slotPayload(arrive);
    $('slot-feedback').textContent = '正在预演…';
    const res = await api('decks/apply', {}, { ...payload, dry_run:true });
    if (seq !== previewSeq) return;
    frozenPreview = { payload:res.normalized_payload, expected_revision:payload.expected_revision,
      summary:res.summary, warnings:res.warnings || [] };
    showPreview(frozenPreview);
    $('slot-feedback').textContent = '';
    syncSlotControls();
  } catch (error) { if (seq === previewSeq) slotError(error); }
}
$('slot-preview').onclick = () => previewSlot(false);
$('slot-arrive').onclick = () => previewSlot(true);
$('slot-reload').onclick = () => host.reload ? host.reload() : location.reload();

function setDeckSaving(value) {
  deckSaving = value;
  syncSlotControls();
  syncSwapControls();
  syncDeckTagsControls();
  $('edit-deck-tags').disabled = !canEditDeck() || isDeckEditBusy();
  syncEditVisibility();
}
$('slot-confirm').onclick = async () => {
  if (!frozenPreview || deckSaving || !editModal.open || editBlock || !canEditDeck()) return;
  const { payload, expected_revision } = frozenPreview;
  const seq = previewSeq;
  setDeckSaving(true);
  $('slot-feedback').textContent = '正在写入…';
  try {
    await api('decks/apply', {}, { ...payload, expected_revision, dry_run:false, skip_enrich:true });
    if (seq !== previewSeq) return;
    editModal.close();
    await refreshOpenSlot(true);
  } catch (error) {
    if (seq === previewSeq) {
      $('slot-fields').disabled = false;
      slotError(error);
    }
  } finally {
    setDeckSaving(false);
    flushSlotEvents();
  }
};
$('slot-refresh').onclick = async () => {
  invalidatePreview();
  $('slot-refresh').disabled = true;
  $('slot-feedback').textContent = '正在刷新…';
  try { await refreshOpenSlot(false); }
  finally { $('slot-refresh').disabled = false; }
};
$('slot-dismiss').onclick = () => { if (!deckSaving) editModal.close(); };
editModal.oncancel = event => { if (deckSaving) event.preventDefault(); };
editModal.onclose = () => {
  if (editModal.open) return;
  ++catalogSeq;
  invalidatePreview();
  $('edit-deck-tags').disabled = !canEditDeck() || isDeckEditBusy();
  syncEditVisibility();
  flushSlotEvents();
};

function syncDeckTagsControls() {
  const busy = deckSaving || deckTagsRefreshing;
  const blocked = busy || Boolean(editBlock) || !canEditDeck() || connection.conflict;
  $('deck-tags-fields').disabled = $('deck-tags-dismiss').disabled = $('deck-tags-refresh').disabled = busy;
  $('deck-tags-preview').disabled = blocked;
  $('deck-tags-confirm').disabled = blocked || !frozenDeckTagsPreview;
  $('deck-tags-refresh').hidden = !editBlock || editBlock === 'VIEWER_TOKEN_INVALID';
  $('deck-tags-reload').hidden = editBlock !== 'VIEWER_TOKEN_INVALID';
}
function invalidateDeckTagsPreview() {
  ++deckTagsPreviewSeq;
  frozenDeckTagsPreview = null;
  $('deck-tags-summary').replaceChildren();
  $('deck-tags-summary').hidden = true;
  if (!editBlock) $('deck-tags-feedback').textContent = '';
  syncDeckTagsControls();
}
function populateDeckTagsForm(tags = []) {
  const structured = window.MTGTags.splitStructuredTags(tags, ['牌盒', '位置', '用途']);
  $('deck-tag-box').value = structured.values.牌盒;
  $('deck-tag-location').value = structured.values.位置;
  const presets = window.MTGTags.PURPOSE_PRESETS || ['自用', '交换', '展示'];
  const purposeOpts = [['', '未设置'], ...presets.map(p => [p, p])];
  if (structured.values.用途 && !presets.includes(structured.values.用途)) {
    purposeOpts.push([structured.values.用途, structured.values.用途]);
  }
  slotOptions('deck-tag-purpose', purposeOpts);
  $('deck-tag-purpose').value = structured.values.用途 || '';
  $('deck-tags-extra').value = window.MTGTags.formatExtraTags(structured.extra);
}
function showDeckTagsPreview(previewData) {
  const { payload, summary, warnings } = previewData;
  const box = $('deck-tags-summary');
  box.replaceChildren(el('h3', '标签变更预演'));
  const before = Array.isArray(summary?.tags_before) ? summary.tags_before : (data?.deck?.tags || []);
  const after = Array.isArray(summary?.tags_after) ? summary.tags_after : (payload?.tags || []);
  box.append(
    el('p', '变更前 · ' + (before.length ? before.join('、') : '无标签')),
    el('p', '变更后 · ' + (after.length ? after.join('、') : '清空全部标签')),
  );
  for (const warning of warnings || []) box.append(el('p', warning, 'slot-warning'));
  box.hidden = false;
  box.scrollIntoView?.({ block: 'nearest' });
}
function deckTagsError(error) {
  blockEdit(error.code);
  invalidateDeckTagsPreview();
  $('deck-tags-feedback').textContent = editErrorMessage(error);
}
$('edit-deck-tags').onclick = () => {
  if (!canEditDeck() || isDeckEditBusy() || modal.open || exportModal.open) return;
  $('deck-tags-context').textContent = [data.deck.title, data.deck.deck_id].filter(Boolean).join(' · ');
  populateDeckTagsForm(data.deck.tags || []);
  invalidateDeckTagsPreview();
  if (editBlock) $('deck-tags-feedback').textContent = '请先刷新并核对最新数据';
  deckTagsModal.showModal();
  syncDeckAccess();
  syncExportButton();
  syncEditVisibility();
};
for (const id of ['deck-tag-box', 'deck-tag-location', 'deck-tags-extra']) {
  $(id).oninput = invalidateDeckTagsPreview;
}
$('deck-tag-purpose').onchange = invalidateDeckTagsPreview;
$('deck-tags-preview').onclick = async () => {
  if (deckSaving || deckTagsRefreshing || editBlock || !deckTagsModal.open || !canEditDeck()) return;
  invalidateDeckTagsPreview();
  const seq = deckTagsPreviewSeq, deckId = data.deck.deck_id;
  try {
    const tags = window.MTGTags.buildTagsFromForm({
      kv: {
        牌盒: $('deck-tag-box').value,
        位置: $('deck-tag-location').value,
        用途: $('deck-tag-purpose').value,
      },
      extraText: $('deck-tags-extra').value,
    });
    const payload = { op: 'update_tags', deck_id: deckId, expected_revision: data.deck_edit_revision, tags };
    $('deck-tags-feedback').textContent = '正在预演…';
    const res = await api('decks/apply', {}, { ...payload, dry_run: true });
    if (seq !== deckTagsPreviewSeq || !deckTagsModal.open || data?.deck?.deck_id !== deckId) return;
    frozenDeckTagsPreview = {
      payload: res.normalized_payload || { op: 'update_tags', deck_id: deckId, tags },
      expected_revision: payload.expected_revision,
      summary: res.summary || {},
      warnings: res.warnings || [],
    };
    showDeckTagsPreview(frozenDeckTagsPreview);
    $('deck-tags-feedback').textContent = '';
    syncDeckTagsControls();
  } catch (error) {
    if (seq === deckTagsPreviewSeq && deckTagsModal.open) deckTagsError(error);
  }
};
$('deck-tags-confirm').onclick = async () => {
  if (!frozenDeckTagsPreview || deckSaving || deckTagsRefreshing || !deckTagsModal.open || editBlock || !canEditDeck()) return;
  const { payload, expected_revision } = frozenDeckTagsPreview;
  const seq = deckTagsPreviewSeq, deckId = data.deck.deck_id;
  const saveToken = ++activeSaveToken;
  let failure, succeeded = false;
  setDeckSaving(true);
  $('deck-tags-feedback').textContent = '正在写入…';
  try {
    await api('decks/apply', {}, { ...payload, expected_revision, dry_run: false, skip_enrich: true });
    succeeded = true;
    if (seq === deckTagsPreviewSeq && deckTagsModal.open && data?.deck?.deck_id === deckId) {
      deckTagsModal.close();
      const refreshSeq = ++deckSeq;
      pendingBinderRefresh = false;
      clearTimeout(timer);
      try {
        const result = await api('deck', { id: deckId });
        if (refreshSeq === deckSeq) {
          if (!result.deck) throw Error('项目尚未建册');
          const cachedDeck = decks.find(d => String(d.deck_id) === String(deckId));
          if (cachedDeck && Array.isArray(result.deck.tags)) cachedDeck.tags = [...result.deck.tags];
          applyDeck(result, refreshSeq, false);
          $('deck-status').textContent = '套牌标签已更新';
        }
      } catch (readErr) {
        if (refreshSeq === deckSeq) {
          $('deck-status').textContent = '已写入，刷新失败 · ' + readErr.message;
          $('edit-deck-tags').hidden = $('open-swap').hidden = true;
        }
      }
    } else {
      pendingDeckRefreshes.add(deckId);
      if (data?.deck?.deck_id === deckId) pendingBinderRefresh = true;
    }
  } catch (error) {
    if (seq === deckTagsPreviewSeq && deckTagsModal.open) failure = error;
  } finally {
    if (activeSaveToken === saveToken) setDeckSaving(false);
    if (failure && seq === deckTagsPreviewSeq && deckTagsModal.open) deckTagsError(failure);
    if (succeeded || !failure) flushSlotEvents();
  }
};
$('deck-tags-refresh').onclick = async () => {
  if (deckTagsRefreshing || deckSaving || !deckTagsModal.open) return;
  deckTagsRefreshing = true;
  invalidateDeckTagsPreview();
  const seq = ++deckSeq;
  pendingBinderRefresh = false;
  clearTimeout(timer);
  $('deck-tags-feedback').textContent = '正在刷新…';
  try {
    const result = await api('deck', { id: data.deck.deck_id });
    if (seq !== deckSeq || !deckTagsModal.open) return;
    if (!result.deck) throw Error('项目尚未建册');
    applyDeck(result, seq, false);
    if (!canEditDeck()) {
      deckTagsModal.close();
      $('deck-status').textContent = '该套牌已不可编辑';
      return;
    }
    $('deck-tags-feedback').textContent = '已刷新最新数据，请核对标签后重新预演';
  } catch (error) {
    if (seq === deckSeq && deckTagsModal.open) deckTagsError(error);
  } finally {
    if (seq === deckSeq) {
      deckTagsRefreshing = false;
      syncDeckTagsControls();
    }
  }
};
$('deck-tags-reload').onclick = $('slot-reload').onclick;
$('deck-tags-dismiss').onclick = () => { if (!deckSaving && !deckTagsRefreshing) deckTagsModal.close(); };
deckTagsModal.oncancel = event => { if (deckSaving || deckTagsRefreshing) event.preventDefault(); };
deckTagsModal.onclose = () => {
  if (deckTagsModal.open) return;
  deckTagsRefreshing = false;
  invalidateDeckTagsPreview();
  $('edit-deck-tags').disabled = !canEditDeck() || isDeckEditBusy();
  $('open-swap').disabled = !canEditDeck() || swapModal.open || deckTagsModal.open || deckSaving;
  syncExportButton();
  syncEditVisibility();
  flushSlotEvents();
};

// Keep both sides independent so the same card can be released and acquired in one transaction.
const swapOutgoing = new Map(), swapIncoming = new Map();
const wideSwap = window.matchMedia('(min-width: 900px)');
const swapKnownFulls = new Map();
let swapSessionSeq = 0, swapPreviewSeq = 0, frozenSwapPreview = null, swapSearchSeq = 0, swapSearchTimer, swapSearchController = null;
let swapRefreshing = false, swapOrigin = null, swapTrigger = null, pendingFocusRestore = null, activeSaveToken = 0;
let swapOutActiveIdx = -1, swapInActiveIdx = -1;
const SWAP_HINTS = { owned: '已持有', proxy_or_transit: '代牌/在途', precon_maybe: '预组可能', friend_deck_only: '朋友套牌' };
const SWAP_HINT_CLASS = { owned: 'owned', proxy_or_transit: 'proxy', precon_maybe: 'precon', friend_deck_only: 'friend' };
const SWAP_CONTROL_RE = /[\p{Cc}\p{Cf}]+/gu;
const SWAP_NONWORD_RE = /[^\p{L}\p{N}]+/gu;
const SWAP_ALPHANUM_RE = /[\p{L}\p{N}]/u;
const SWAP_HAN_RE = /\p{Script=Han}/u;
const SWAP_LATIN_COMPACT_RE = /^[a-z0-9]+$/;
const WUBRG_ORDER = ['W', 'U', 'B', 'R', 'G'];
const WUBRG_SET = new Set(WUBRG_ORDER);

function normalizeSwapName(name) {
  return String(name || '').normalize('NFC').trim().replace(/\s+/gu, ' ')
    .replace(/(?<!\/) \/ (?!\/)/g, ' // ').replace(/ *\/\/ */g, ' // ');
}
const normSwapFull = name => normalizeSwapName(name).toLowerCase();
const swapFrontOf = name => normSwapFull(name).split(' // ')[0].trim();
const swapKey = name => normSwapFull(name);
const swapLabel = card => [card.zh_name, card.en_name].filter(Boolean).join(' · ');
const mainSlots = () => (data?.cards || []).filter(c => c.role === 'main');
const sumQty = rows => rows.reduce((sum, row) => sum + row.qty, 0);

function normalizeSearchQuery(raw) {
  if (typeof raw !== 'string') return { raw: '', norm: '', compact: '', tokens: [], isHan: false };
  const cleaned = raw.replace(SWAP_CONTROL_RE, ' ').trim().slice(0, 120);
  if (!cleaned) return { raw: '', norm: '', compact: '', tokens: [], isHan: false };
  const ascii = cleaned.normalize('NFC').replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  const folded = ascii.normalize('NFD').replace(/\p{Diacritic}/gu, '').normalize('NFC').toLowerCase();
  const norm = folded.replace(SWAP_NONWORD_RE, ' ').replace(/\s+/g, ' ').trim();
  const compact = norm.replace(/\s+/g, '');
  if (!norm || !compact || !SWAP_ALPHANUM_RE.test(compact)) return { raw: '', norm: '', compact: '', tokens: [], isHan: false };
  const tokens = norm.split(' ').filter(Boolean);
  return { raw: ascii.toLowerCase(), norm, compact, tokens, isHan: SWAP_HAN_RE.test(norm) };
}

function boundedOsa1(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 1) return 2;
  if (a === b) return 0;
  let i = 0, j = 0, edits = 0;
  while (i < m && j < n) {
    if (a.charCodeAt(i) === b.charCodeAt(j)) { i++; j++; continue; }
    if (++edits > 1) return 2;
    if (m === n) {
      if (i + 1 < m && a.charCodeAt(i) === b.charCodeAt(j + 1) && a.charCodeAt(i + 1) === b.charCodeAt(j)) {
        i += 2; j += 2;
      } else { i++; j++; }
    } else if (m > n) i++;
    else j++;
  }
  if (i < m || j < n) edits++;
  return edits;
}

function subseqMatchScore(qChars, target, isHan) {
  const tChars = isHan ? Array.from(target) : target;
  const qLen = qChars.length, tLen = tChars.length;
  if (!qLen || qLen > tLen) return 0;
  let qi = 0, first = -1, last = -1;
  for (let ti = 0; ti < tLen && qi < qLen; ti++) {
    if (tChars[ti] === qChars[qi]) {
      if (first < 0) first = ti;
      last = ti;
      qi++;
    }
  }
  if (qi < qLen) return 0;
  const span = last - first + 1;
  const maxSpan = isHan ? qLen * 3 + 2 : qLen * 3 + 4;
  if (span > maxSpan) return 0;
  return 360 + Math.min(80, Math.round((qLen / span) * 40) + (first === 0 ? 15 : 0));
}

function fuzzyScoreCard(card, parsed) {
  const { raw: key, norm: qNorm, compact: qCompact, tokens: qTokens, isHan: qIsHan } = parsed;
  const multiToken = qTokens.length >= 2;
  const qChars = qIsHan ? Array.from(qCompact) : qCompact;
  const canSubseq = qIsHan ? qChars.length >= 2 : (SWAP_LATIN_COMPACT_RE.test(qCompact) && qCompact.length >= 3);
  const canOsa = !qIsHan && SWAP_LATIN_COMPACT_RE.test(qCompact) && qCompact.length >= 4;
  let best = 0;
  const candidates = [card.en_name, card.zh_name].filter(Boolean);
  for (const name of candidates) {
    const p = normalizeSearchQuery(name);
    if (!p.norm || !p.compact) continue;
    let s = 0;
    if (p.raw === key || p.norm === qNorm || (qCompact.length >= 2 && p.compact === qCompact)) s = 1000;
    else if (p.raw.startsWith(key) || p.norm.startsWith(qNorm)) s = 880;
    else if (qCompact.length >= 2 && p.compact.startsWith(qCompact)) s = 840;
    else if (!multiToken && p.tokens.some(w => w.startsWith(qNorm))) s = 800;
    else if (p.raw.includes(key) || p.norm.includes(qNorm)) s = 720;
    else if (qCompact.length >= 2 && p.compact.includes(qCompact)) s = 680;
    else if (multiToken && qTokens.every(t => p.norm.includes(t))) s = 560;
    else if (canSubseq && p.isHan === qIsHan) s = subseqMatchScore(qChars, p.compact, qIsHan);
    if (!s && canOsa && !p.isHan) {
      if (boundedOsa1(qCompact, p.compact) <= 1) s = 270;
      else if (multiToken && qTokens.every(t => p.tokens.some(w => w.startsWith(t) || w.includes(t) || (t.length >= 4 && boundedOsa1(t, w) <= 1)))) {
        s = 240;
      }
    }
    if (s > best) best = s;
  }
  if (!best && multiToken && card.zh_name) {
    const combined = normalizeSearchQuery(card.en_name + ' ' + card.zh_name);
    if (combined.norm && qTokens.every(t => combined.norm.includes(t))) best = 540;
  }
  return best;
}

function fuzzyRankDeckCards(cards, rawQuery, limit = 8) {
  const parsed = normalizeSearchQuery(rawQuery);
  if (!parsed.norm || !parsed.compact || !parsed.tokens.length) return [];
  const scored = [];
  for (const c of cards) {
    const score = fuzzyScoreCard(c, parsed);
    if (score > 0) scored.push({ card: c, score, len: c.en_name.length });
  }
  scored.sort((a, b) => b.score - a.score || a.len - b.len || a.card.en_name.localeCompare(b.card.en_name));
  return scored.slice(0, limit).map(x => x.card);
}

function normalizeColorIdentityLocal(raw) {
  if (Array.isArray(raw)) {
    if (!raw.length) return 'C';
    const set = new Set();
    for (const c of raw) {
      if (typeof c !== 'string') return null;
      const up = c.trim().toUpperCase();
      if (!WUBRG_SET.has(up)) return null;
      set.add(up);
    }
    return WUBRG_ORDER.filter(c => set.has(c)).join('');
  }
  if (typeof raw === 'string') {
    const up = raw.trim().toUpperCase();
    if (!up) return null;
    if (up === 'C') return 'C';
    if (!/^[WUBRG]+$/.test(up)) return null;
    const set = new Set(up);
    return WUBRG_ORDER.filter(c => set.has(c)).join('');
  }
  return null;
}

function parseManaValueLocal(cost, isLand = false) {
  if (isLand) return 0;
  let value = 0;
  for (const [, symbol] of String(cost || '').matchAll(/\{([^}]+)\}/g)) {
    const first = symbol.toUpperCase().split('/')[0];
    if (/^\d+$/.test(first)) value += Number(first);
    else if (/^[WUBRGCS]$/.test(first)) value++;
  }
  return value;
}

function inferCategoryFromTypeLine(typeLine) {
  const frontType = String(typeLine || '').split(' // ')[0].split('—')[0].toLowerCase();
  if (!frontType.trim()) return null;
  if (/\bland\b|地/.test(frontType)) return '地牌';
  if (/\bcreature\b|生物/.test(frontType)) return '生物';
  if (/\bplaneswalker\b|鹏洛客/.test(frontType)) return '鹏洛客';
  if (/\bbattle\b|战役/.test(frontType)) return '战役';
  if (/\bartifact\b|神器/.test(frontType)) return '神器';
  if (/\benchantment\b|结界/.test(frontType)) return '结界';
  if (/\binstant\b|\bsorcery\b|瞬间|法术/.test(frontType)) return '瞬间与法术';
  return null;
}

function isFrontAmbiguous(front) {
  return (swapKnownFulls.get(front)?.size || 0) >= 2;
}

function registerKnownFullName(name) {
  const full = normSwapFull(name);
  if (!full.includes(' // ')) return false;
  const f = full.split(' // ')[0].trim();
  let set = swapKnownFulls.get(f);
  const prevSize = set ? set.size : 0;
  if (!set) { set = new Set(); swapKnownFulls.set(f, set); }
  set.add(full);
  if (prevSize < 2 && set.size >= 2) recheckShortNameRows(f);
  return true;
}

function recheckShortNameRows(front) {
  let changed = false;
  const emptyStock = { found: false, binder_entries: [], idle_proxies: [], in_transit_items: [], precon_maybe_items: [] };
  for (const rows of [swapOutgoing, swapIncoming]) {
    for (const row of rows.values()) {
      const full = normSwapFull(row.card.en_name);
      if (!full.includes(' // ') && full === front) {
        row.ambiguous = true;
        row.cardDetail = null;
        if (row.metaBox) row.metaBox.replaceChildren();
        if (row.ambiguityNotice) {
          row.ambiguityNotice.textContent = '存在多张同名正面双面牌，请删除后选择完整双面牌名';
          row.ambiguityNotice.hidden = false;
        }
        changed = true;
      } else if (rows === swapIncoming && full.includes(' // ') && swapFrontOf(full) === front && row.stockResolvedFromShort) {
        row.stockResolvedFromShort = false;
        showSwapStock(row, emptyStock);
        swapVersions(row, [], emptyStock);
        changed = true;
      }
    }
  }
  if (changed) {
    swapImages.pruneUnused();
    invalidateSwapPreview();
  }
}

function matchesCardIdentity(requestedName, actualName) {
  if (!requestedName || !actualName) return false;
  registerKnownFullName(actualName);
  const req = normSwapFull(requestedName), act = normSwapFull(actualName);
  if (!req || !act) return false;
  if (req === act) return true;
  if (!req.includes(' // ') && swapFrontOf(act) === req && !isFrontAmbiguous(req)) return true;
  return false;
}

function matchesStockIdentity(requestedName, actualName) {
  if (!requestedName || !actualName) return false;
  registerKnownFullName(actualName);
  const req = normSwapFull(requestedName), act = normSwapFull(actualName);
  if (!req || !act) return false;
  if (req === act) return true;
  if (swapFrontOf(req) !== swapFrontOf(act)) return false;
  if (req.includes(' // ') && act.includes(' // ')) return false;
  return !isFrontAmbiguous(swapFrontOf(req));
}

function findSwapRowByName(rows, name) {
  registerKnownFullName(name);
  const full = normSwapFull(name), f = swapFrontOf(name), isShort = !full.includes(' // ');
  if (rows.has(full)) return { status: 'duplicate', row: rows.get(full) };
  if (isShort && isFrontAmbiguous(f)) return { status: 'ambiguous' };
  if (!isFrontAmbiguous(f)) {
    for (const row of rows.values()) {
      const rowFull = normSwapFull(row.card.en_name);
      if (swapFrontOf(rowFull) === f) {
        if (!isShort && !rowFull.includes(' // ')) return { status: 'upgrade', row };
        if (isShort) return { status: 'duplicate', row };
      }
    }
  }
  return { status: 'none' };
}

function isRowAlreadySelected(rows, name) {
  const full = normSwapFull(name), f = swapFrontOf(name), isShort = !full.includes(' // ');
  if (rows.has(full)) return true;
  if (isFrontAmbiguous(f)) return false;
  for (const row of rows.values()) {
    const rowFull = normSwapFull(row.card.en_name);
    if (swapFrontOf(rowFull) === f && (isShort || !rowFull.includes(' // '))) return true;
  }
  return false;
}

const swapImages = (() => {
  const blobUrls = new Map();
  const inflight = new Map();
  const queue = [];
  let activeCount = 0;
  const MAX_CONCURRENT = 4;

  function safeImageUrl(src) {
    if (!src || typeof src !== 'string') return null;
    try {
      const url = new URL(src, location.href);
      return url.origin === location.origin && url.pathname === '/api/image' ? url : null;
    } catch { return null; }
  }

  function collectUsedSrcs(node, used) {
    if (!node) return;
    if (node.dataset?.swapImgSrc) used.add(node.dataset.swapImgSrc);
    for (const child of node.children || []) collectUsedSrcs(child, used);
  }

  function activeSources() {
    const used = new Set();
    collectUsedSrcs($('swap-outgoing'), used);
    collectUsedSrcs($('swap-incoming'), used);
    collectUsedSrcs($('swap-summary'), used);
    return used;
  }

  function pump() {
    while (activeCount < MAX_CONCURRENT && queue.length) {
      const item = queue.shift();
      if (item.sessionSeq !== swapSessionSeq || item.controller.signal.aborted || !activeSources().has(item.src)) {
        item.controller.abort();
        if (inflight.get(item.src) === item) inflight.delete(item.src);
        continue;
      }
      activeCount++;
      void (async () => {
        try {
          const response = await request(item.url.pathname, Object.fromEntries(item.url.searchParams), null, item.controller.signal);
          if (!response.ok) throw Error('卡图不可用');
          const blob = response.blob ? await response.blob() : new Blob([await response.arrayBuffer()]);
          const objectUrl = URL.createObjectURL(blob);
          if (item.sessionSeq !== swapSessionSeq || item.controller.signal.aborted || !activeSources().has(item.src)) {
            URL.revokeObjectURL?.(objectUrl);
            return;
          }
          const existing = blobUrls.get(item.src);
          if (existing && existing !== objectUrl) URL.revokeObjectURL?.(existing);
          blobUrls.set(item.src, objectUrl);
          for (const waiter of item.waiters) {
            if (waiter.sessionSeq === swapSessionSeq) waiter.cb(objectUrl);
          }
        } catch { /* Graceful fallback to placeholder. */ }
        finally {
          if (inflight.get(item.src) === item) inflight.delete(item.src);
          activeCount--;
          pump();
        }
      })();
    }
  }

  function load(src, sessionSeq, cb) {
    const url = safeImageUrl(src);
    if (!url || sessionSeq !== swapSessionSeq) return;
    const cached = blobUrls.get(src);
    if (cached) { cb(cached); return; }
    const pending = inflight.get(src);
    if (pending && pending.sessionSeq === sessionSeq) {
      pending.waiters.push({ sessionSeq, cb });
      return;
    }
    const controller = new AbortController();
    const item = { src, url, sessionSeq, controller, waiters: [{ sessionSeq, cb }] };
    inflight.set(src, item);
    queue.push(item);
    pump();
  }

  function pruneUnused() {
    const used = activeSources();
    for (let i = queue.length - 1; i >= 0; i--) {
      if (!used.has(queue[i].src)) {
        queue[i].controller.abort();
        if (inflight.get(queue[i].src) === queue[i]) inflight.delete(queue[i].src);
        queue.splice(i, 1);
      }
    }
    for (const [src, item] of [...inflight.entries()]) {
      if (!used.has(src)) {
        item.controller.abort();
        inflight.delete(src);
      }
    }
    for (const [src, objectUrl] of [...blobUrls.entries()]) {
      if (!used.has(src)) {
        URL.revokeObjectURL?.(objectUrl);
        blobUrls.delete(src);
      }
    }
  }

  function clear() {
    for (const item of inflight.values()) item.controller.abort();
    inflight.clear();
    queue.length = 0;
    for (const objectUrl of blobUrls.values()) URL.revokeObjectURL?.(objectUrl);
    blobUrls.clear();
  }

  return { load, pruneUnused, clear, blobUrls };
})();

function mountSwapThumb(container, src, alt, sessionSeq, checkValid = () => true) {
  const wrap = el('span', '', 'swap-thumb');
  wrap.append(el('span', '卡图'));
  if (!src) { container.append(wrap); return wrap; }
  wrap.dataset.swapImgSrc = src;
  container.append(wrap);
  swapImages.load(src, sessionSeq, objectUrl => {
    if (sessionSeq !== swapSessionSeq || !wrap.isConnected || !checkValid()) return;
    const img = el('img', '', 'swap-thumb-img');
    img.alt = alt || '';
    img.src = objectUrl;
    wrap.replaceChildren(img);
  });
  return wrap;
}

function cloneDeckCards(cards = []) {
  return cards.map(c => ({
    ...c,
    binder_entries: Array.isArray(c.binder_entries) ? c.binder_entries.map(e => ({ ...e })) : [],
    printings: Array.isArray(c.printings) ? c.printings.map(p => ({ ...p })) : [],
  }));
}

function resolveSlotInList(slots, role, enName) {
  const full = normSwapFull(enName);
  const exact = slots.find(s => s.role === role && normSwapFull(s.en_name) === full);
  if (exact) return exact;
  if (!full.includes(' // ') && !isFrontAmbiguous(full)) {
    const matches = slots.filter(s => s.role === role && swapFrontOf(s.en_name) === full);
    if (matches.length === 1) return matches[0];
  }
  return null;
}

function lookupMetaByName(map, enName) {
  const full = normSwapFull(enName);
  if (map.has(full)) return map.get(full);
  if (!full.includes(' // ') && !isFrontAmbiguous(full)) {
    const hits = [...map.entries()].filter(([k]) => swapFrontOf(k) === full);
    if (hits.length === 1) return hits[0][1];
  }
  return null;
}

function simulateSwapSlots(baselineCards, summary, detailByKey, upsertByKey, stockByKey = new Map(), categoryByKey = new Map()) {
  const slots = cloneDeckCards(baselineCards);
  const baselineByKey = new Map();
  for (const c of baselineCards) {
    if (c.role === 'main') baselineByKey.set(normSwapFull(c.en_name), c);
  }
  for (const out of summary.outgoing || []) {
    const slot = resolveSlotInList(slots, out.role || 'main', out.en_name);
    if (!slot) continue;
    slot.qty = Math.max(0, (Number(slot.qty) || 0) - (Number(out.qty) || 0));
    if (slot.qty <= 0) slots.splice(slots.indexOf(slot), 1);
  }
  for (const inc of summary.incoming || []) {
    const role = inc.role || 'main';
    const qty = Number(inc.qty) || 0;
    const existing = resolveSlotInList(slots, role, inc.en_name);
    if (existing) {
      existing.qty += qty;
      if (inc.physical_status) existing.physical_status = inc.physical_status;
      continue;
    }
    const detail = lookupMetaByName(detailByKey, inc.en_name);
    const upsert = lookupMetaByName(upsertByKey, inc.en_name);
    const base = lookupMetaByName(baselineByKey, inc.en_name);
    const knownStock = lookupMetaByName(stockByKey, inc.en_name);
    const pickedCategory = lookupMetaByName(categoryByKey, inc.en_name);
    const face0 = detail?.faces?.[0];
    const typeLine = face0?.type_line || detail?.type_line || '';
    const category = inc.category || pickedCategory || upsert?.primary_category || inferCategoryFromTypeLine(typeLine)
      || base?.note_section_label || '未知类别';
    const isLand = category === '地牌';
    const manaCost = face0?.mana_cost || detail?.mana_cost || upsert?.mana_cost || base?.mana_cost || '';
    const isMdfc = detail?.layout === 'modal_dfc'
      ? true
      : detail?.is_mdfc
        ?? (detail?.layout ? false : undefined)
        ?? upsert?.is_mdfc
        ?? base?.is_mdfc
        ?? false;
    const cmc = isLand
      ? 0
      : Number.isFinite(detail?.cmc)
        ? detail.cmc
        : Number.isFinite(base?.cmc)
          ? base.cmc
          : manaCost
            ? parseManaValueLocal(manaCost, false)
            : null;
    const colorIdentity = normalizeColorIdentityLocal(detail?.color_identity)
      ?? normalizeColorIdentityLocal(upsert?.color_identity)
      ?? normalizeColorIdentityLocal(base?.color_identity);
    const initialBinderEntries = Array.isArray(knownStock)
      ? knownStock.map(e => ({ ...e }))
      : Array.isArray(base?.binder_entries)
        ? base.binder_entries.map(e => ({ ...e }))
        : [];
    slots.push({
      en_name: detail?.en_name || upsert?.en_name || base?.en_name || inc.en_name,
      zh_name: detail?.zh_name || upsert?.zh_name || base?.zh_name || '',
      role,
      qty,
      physical_status: inc.physical_status || 'unowned',
      note_section_label: category,
      mana_cost: manaCost,
      cmc,
      is_mdfc: Boolean(isMdfc),
      is_game_changer: Boolean(detail?.is_game_changer ?? base?.is_game_changer ?? false),
      color_identity: colorIdentity,
      binder_entries: initialBinderEntries,
      image_url_en: face0?.image_url_en || base?.image_url_en || null,
      image_url_zh: face0?.image_url_zh || base?.image_url_zh || null,
    });
  }
  for (const m of summary.binder_movements || []) {
    if (!m?.en_name) continue;
    const slot = resolveSlotInList(slots, 'main', m.en_name);
    if (!slot) continue;
    if (!Array.isArray(slot.binder_entries)) slot.binder_entries = [];
    const moveQty = Number(m.qty) || 0;
    if (m.action === 'return' && moveQty > 0) {
      slot.binder_entries.push({
        entry_id: m.entry_id || null,
        binder_id: m.binder_id ?? null,
        binder_name: m.binder_name || '',
        page: m.page ?? null,
        pocket: m.pocket ?? null,
        qty: moveQty,
      });
    } else if (m.action === 'take' && moveQty > 0) {
      let rem = moveQty;
      const deductFrom = predicate => {
        for (let i = 0; i < slot.binder_entries.length && rem > 0; i++) {
          const entry = slot.binder_entries[i];
          if (!predicate(entry)) continue;
          const take = Math.min(rem, Number(entry.qty) || 0);
          entry.qty = (Number(entry.qty) || 0) - take;
          rem -= take;
        }
      };
      if (m.entry_id) deductFrom(e => e.entry_id === m.entry_id);
      if (rem > 0 && ('binder_id' in m || 'page' in m || 'pocket' in m)) {
        deductFrom(e => (e.binder_id ?? null) === (m.binder_id ?? null)
          && (e.page ?? null) === (m.page ?? null) && (e.pocket ?? null) === (m.pocket ?? null));
      }
      if (rem > 0) deductFrom(() => true);
      slot.binder_entries = slot.binder_entries.filter(e => (Number(e.qty) || 0) > 0);
    }
  }
  return slots;
}

function summarizeDeckSlots(slots) {
  const stats = {
    total_cards: 0,
    true_land_count: 0,
    mdfc_land_count: 0,
    land_count: 0,
    gc_count: 0,
    mana_curve: Object.fromEntries(buckets.map(k => [k, 0])),
    known_nonland_qty: 0,
    known_nonland_cmc_sum: 0,
    unknown_cmc_qty: 0,
    avg_cmc: null,
    categories: {},
    statuses: { genuine: 0, proxy: 0, in_transit: 0, in_binder: 0, unowned: 0 },
  };
  for (const c of slots) {
    const qty = Number(c.qty) || 0;
    stats.total_cards += qty;
    const cat = c.note_section_label || '未知类别';
    stats.categories[cat] = (stats.categories[cat] || 0) + qty;
    if (cat === '地牌') {
      stats.true_land_count += qty;
    } else {
      if (c.is_mdfc) stats.mdfc_land_count += qty;
      if (Number.isFinite(c.cmc)) {
        const key = c.cmc >= 7 ? '7+' : String(Math.floor(c.cmc));
        stats.mana_curve[key] += qty;
        stats.known_nonland_qty += qty;
        stats.known_nonland_cmc_sum += c.cmc * qty;
      } else {
        stats.unknown_cmc_qty += qty;
      }
    }
    if (c.is_game_changer) stats.gc_count++;
    const st = displayStatus(c);
    if (st in stats.statuses) stats.statuses[st] += qty;
  }
  stats.land_count = stats.true_land_count + stats.mdfc_land_count;
  stats.avg_cmc = stats.known_nonland_qty > 0 ? stats.known_nonland_cmc_sum / stats.known_nonland_qty : null;
  return stats;
}

function deltaChip(label, before, after, fmt = v => String(v)) {
  const diff = after - before;
  const sign = diff > 0 ? '+' : '';
  const cls = 'swap-delta-chip' + (diff > 0 ? ' is-up' : diff < 0 ? ' is-down' : '');
  return el('span', label + ' ' + fmt(before) + ' → ' + fmt(after) + ' (' + sign + fmt(diff) + ')', cls);
}

function renderSwapPreviewVisual(container, previewData) {
  container.replaceChildren();
  const { payload, summary, baselineCards = [], sessionSeq = swapSessionSeq, previewSeq = swapPreviewSeq } = previewData;
  const checkValid = () => sessionSeq === swapSessionSeq && previewSeq === swapPreviewSeq && swapModal.open;

  const detailByKey = new Map();
  const stockByKey = new Map();
  for (const row of swapIncoming.values()) {
    if (row.ambiguous) continue;
    const detail = { ...row.cardDetail,
      is_game_changer: row.cardDetail?.is_game_changer ?? row.stockCard?.is_game_changer ?? row.card.is_game_changer };
    const keys = new Set([row.key]);
    if (detail.en_name) keys.add(normSwapFull(detail.en_name));
    if (row.stockCard) keys.add(normSwapFull(row.stockCard.en_name));
    for (const key of keys) {
      detailByKey.set(key, detail);
      if (Array.isArray(row.stockBinderEntries)) stockByKey.set(key, row.stockBinderEntries);
    }
  }
  const upsertByKey = new Map();
  for (const card of payload.upsert_cards || []) {
    if (card?.en_name) upsertByKey.set(normSwapFull(card.en_name), card);
  }
  const categoryByKey = new Map();
  for (const item of payload.incoming || []) {
    if (item?.en_name && item.category) categoryByKey.set(normSwapFull(item.en_name), item.category);
  }

  // Attach diffGrid and columns to container BEFORE mounting thumbnails so swapImages sees connected consumers.
  const diffGrid = el('div', '', 'swap-diff-grid');
  const outCol = el('div', '', 'swap-diff-col');
  const inCol = el('div', '', 'swap-diff-col');
  diffGrid.append(outCol, inCol);
  container.append(diffGrid);

  outCol.append(el('h4', '换出（−' + sumQty(summary.outgoing || []) + '）'));
  for (const row of summary.outgoing || []) {
    const slot = resolveSlotInList(baselineCards, row.role || 'main', row.en_name);
    const cardBox = el('article', '', 'swap-diff-card is-out');
    outCol.append(cardBox);
    const thumbSrc = slot?.printing_image_url || slot?.image_url_en || '';
    mountSwapThumb(cardBox, thumbSrc, row.en_name, sessionSeq, checkValid);
    const info = el('div', '', 'swap-diff-info');
    info.append(el('strong', '−' + row.qty + ' ' + swapLabel(slot || row)));
    const metaLine = el('div', '', 'bar');
    if (slot?.mana_cost) metaLine.append(costSpan(slot.mana_cost));
    const dest = destinations[row.physical_status]?.find(([k]) => k === row.out_dest)?.[1];
    const parts = [slot?.note_section_label, states[row.physical_status], dest].filter(Boolean);
    if (parts.length) metaLine.append(el('span', parts.join(' · '), 'meta'));
    info.append(metaLine);
    cardBox.append(info);
  }

  inCol.append(el('h4', '换入（+' + sumQty(summary.incoming || []) + '）'));
  for (const row of summary.incoming || []) {
    const detail = lookupMetaByName(detailByKey, row.en_name);
    const upsert = lookupMetaByName(upsertByKey, row.en_name);
    const existing = resolveSlotInList(baselineCards, row.role || 'main', row.en_name);
    const face0 = detail?.faces?.[0];
    const thumbSrc = face0?.image_url_zh || face0?.image_url_en || existing?.printing_image_url || existing?.image_url_en || '';
    const cardBox = el('article', '', 'swap-diff-card is-in');
    inCol.append(cardBox);
    mountSwapThumb(cardBox, thumbSrc, row.en_name, sessionSeq, checkValid);
    const info = el('div', '', 'swap-diff-info');
    const zhName = detail?.zh_name || upsert?.zh_name || existing?.zh_name || '';
    info.append(el('strong', '+' + row.qty + ' ' + swapLabel({ en_name: row.en_name, zh_name: zhName })));
    const metaLine = el('div', '', 'bar');
    const manaCost = face0?.mana_cost || detail?.mana_cost || upsert?.mana_cost || existing?.mana_cost || '';
    if (manaCost) metaLine.append(costSpan(manaCost));
    const cat = row.category || lookupMetaByName(categoryByKey, row.en_name) || upsert?.primary_category || inferCategoryFromTypeLine(face0?.type_line || detail?.type_line) || existing?.note_section_label || '未知类别';
    const srcLabel = sources[row.physical_status]?.find(([k]) => k === row.source)?.[1] || row.source;
    const parts = [cat, states[row.physical_status], srcLabel].filter(Boolean);
    if (parts.length) metaLine.append(el('span', parts.join(' · '), 'meta'));
    info.append(metaLine);
    cardBox.append(info);
  }

  // Section B: Simulated deck impact preview.
  if (!baselineCards.length) return;
  const beforeStats = summarizeDeckSlots(baselineCards);
  const afterSlots = simulateSwapSlots(baselineCards, summary, detailByKey, upsertByKey, stockByKey, categoryByKey);
  const afterStats = summarizeDeckSlots(afterSlots);

  const impact = el('div', '', 'swap-impact');
  impact.append(el('h4', '牌表变化预览'));

  const metrics = el('div', '', 'swap-impact-metrics');
  if (beforeStats.avg_cmc !== null && afterStats.avg_cmc !== null && Math.abs(afterStats.avg_cmc - beforeStats.avg_cmc) >= 0.005) {
    metrics.append(deltaChip('均费', beforeStats.avg_cmc, afterStats.avg_cmc, v => v.toFixed(2)));
  }
  if (beforeStats.land_count !== afterStats.land_count) {
    metrics.append(deltaChip('地牌（含 MDFC）', beforeStats.land_count, afterStats.land_count));
  }
  if (beforeStats.gc_count !== afterStats.gc_count) {
    metrics.append(deltaChip('GC', beforeStats.gc_count, afterStats.gc_count));
  }
  for (const [stKey, stLabel] of [['genuine', '正版'], ['proxy', '代牌'], ['in_transit', '在途'], ['in_binder', '在牌册中'], ['unowned', '未持有']]) {
    if (beforeStats.statuses[stKey] !== afterStats.statuses[stKey]) {
      metrics.append(deltaChip(stLabel, beforeStats.statuses[stKey], afterStats.statuses[stKey]));
    }
  }
  const allCats = new Set([...Object.keys(beforeStats.categories), ...Object.keys(afterStats.categories)]);
  for (const cat of allCats) {
    const b = beforeStats.categories[cat] || 0, a = afterStats.categories[cat] || 0;
    if (b !== a) metrics.append(deltaChip(cat, b, a));
  }
  if (metrics.children.length) impact.append(metrics);
  else impact.append(el('p', '牌表关键统计无变化', 'meta'));

  const curveDeltas = el('div', '', 'swap-curve-deltas');
  for (const k of buckets) {
    if (beforeStats.mana_curve[k] !== afterStats.mana_curve[k]) {
      curveDeltas.append(deltaChip(k + '费', beforeStats.mana_curve[k], afterStats.mana_curve[k]));
    }
  }
  if (curveDeltas.children.length) impact.append(curveDeltas);

  if (afterStats.unknown_cmc_qty > 0) {
    impact.append(el('p', '估算提示：含 ' + afterStats.unknown_cmc_qty + ' 张未知法术力值的换入牌，未计入 0 费与均费', 'meta'));
  }

  // Commander color identity union reminder (non-blocking; require complete commander identities).
  const commanders = baselineCards.filter(c => c.role === 'commander');
  const cmdColors = new Set();
  const allCmdIdentitiesKnown = commanders.length > 0 && commanders.every(cmd => {
    const normId = normalizeColorIdentityLocal(cmd.color_identity);
    if (!normId) return false;
    if (normId !== 'C') for (const ch of normId) cmdColors.add(ch);
    return true;
  });
  if (commanders.length && !allCmdIdentitiesKnown) {
    impact.append(el('p', '标识色信息不足 · 部分主将暂无标识色元数据，暂无法核验主将色域', 'meta'));
  } else if (commanders.length && allCmdIdentitiesKnown) {
    for (const row of summary.incoming || []) {
      const detail = lookupMetaByName(detailByKey, row.en_name);
      const upsert = lookupMetaByName(upsertByKey, row.en_name);
      const existing = resolveSlotInList(baselineCards, row.role || 'main', row.en_name);
      const id = normalizeColorIdentityLocal(detail?.color_identity)
        ?? normalizeColorIdentityLocal(upsert?.color_identity)
        ?? normalizeColorIdentityLocal(existing?.color_identity);
      if (!id) {
        impact.append(el('p', '标识色信息不足 · ' + row.en_name + ' 暂无标识色元数据，暂无法核验主将色域', 'meta'));
      } else if (id !== 'C') {
        const extra = [...id].filter(ch => !cmdColors.has(ch));
        if (extra.length) {
          impact.append(el('p', '标识色提醒 · ' + row.en_name + ' 含主将标识色外的颜色（' + extra.join('') + '）', 'swap-reminder'));
        }
      }
    }
  }

  // Final-deck tactics reminder (non-blocking, based on post-swap simulated slots).
  const guide = data?.tactics_guide;
  if (guide) {
    const finalNames = new Set();
    const finalFronts = new Set();
    for (const s of afterSlots) {
      const full = normSwapFull(s.en_name);
      finalNames.add(full);
      finalFronts.add(swapFrontOf(full));
    }
    const removedNames = [];
    for (const out of summary.outgoing || []) {
      const full = normSwapFull(out.en_name);
      const front = swapFrontOf(full);
      const stillPresent = finalNames.has(full) || (!full.includes(' // ') && !isFrontAmbiguous(full) && finalFronts.has(front));
      if (!stillPresent) removedNames.push({ raw: out.en_name, full, front });
    }
    const matchesTacticCard = (refName, target) => {
      const refFull = normSwapFull(refName);
      return refFull === target.full || (!refFull.includes(' // ') && !isFrontAmbiguous(refFull) && refFull === target.front)
        || (!target.full.includes(' // ') && !isFrontAmbiguous(target.full) && swapFrontOf(refFull) === target.front);
    };
    const textOfTokens = tokens => (tokens || []).map(t => t.text || '').join('').trim();
    for (const removed of removedNames) {
      const hits = new Set();
      if ((guide.core_plan?.key_cards || []).some(name => matchesTacticCard(name, removed))) {
        hits.add('核心组件');
      }
      for (const combo of guide.combos || []) {
        if ((combo.uses || []).some(u => matchesTacticCard(u.card, removed))) {
          hits.add(textOfTokens(combo.title) || combo.id || '组合技');
        }
      }
      if (hits.size) {
        impact.append(el('p', '战术提示 · 换出 ' + removed.raw + ' 后可能影响现有组合/核心组件：' + [...hits].join('、') + '（以 Agent 同步结果为准）', 'swap-reminder'));
      }
    }
  }

  container.append(impact);
}

function hasAmbiguousSwapRow() {
  for (const rows of [swapOutgoing, swapIncoming]) {
    for (const row of rows.values()) if (row.ambiguous) return true;
  }
  return false;
}

function isSwapDocked() {
  return swapModal.open && !swapOrigin && wideSwap.matches;
}
function syncSwapPicking() {
  const picking = isSwapDocked();
  const locked = swapModal.open || deckSaving;
  const canPick = picking && !deckSaving && !swapRefreshing && canEditDeck() && !connection.conflict;
  $('swap-pick-hint').hidden = !picking;
  $('deck-select').disabled = $('reload').disabled = locked;
  $('commanders').inert = $('tactics-panel').inert = locked;
  $('open-swap').disabled = locked || !canEditDeck();
  $('edit-deck-tags').disabled = !canEditDeck() || isDeckEditBusy();
  syncExportButton();
  for (const [slot, button] of tileNodes) {
    const main = slot.role === 'main';
    button.disabled = locked && (!canPick || !main);
    if (picking && main) pressed(button, swapOutgoing.has(swapKey(slot.en_name)));
    else button.removeAttribute('aria-pressed');
  }
}
function toggleOutgoing(slot, button) {
  if (!isSwapDocked() || deckSaving || swapRefreshing || !canEditDeck() || connection.conflict ||
      slot.role !== 'main' || tileNodes.get(slot) !== button) return;
  const row = swapOutgoing.get(swapKey(slot.en_name));
  if (row) row.remove();
  else {
    addOutgoing(slot);
    swapOutgoing.get(swapKey(slot.en_name))?.box.scrollIntoView?.({ block:'nearest' });
  }
}
function syncSwapControls() {
  syncSwapPicking();
  const total = rows => [...rows.values()].reduce((sum, row) => sum + Number(row.qty.value), 0);
  const out = total(swapOutgoing), into = total(swapIncoming);
  const ambiguous = hasAmbiguousSwapRow();
  $('swap-balance').textContent = '换出 ' + out + ' 张 / 换入 ' + into + ' 张';
  $('swap-gap').textContent = ambiguous ? '存在歧义短名，请先删除并选择完整双面牌名'
    : out !== into ? '差 ' + Math.abs(out - into) + ' 张，换出与换入总张数必须相等'
    : !out ? '请添加换出和换入的牌' : '';
  const reason = [...swapOutgoing.values()].some(row =>
    row.card.physical_status === 'genuine' && row.dest.value === 'remove');
  $('swap-reason').required = reason;
  $('swap-reason-row').hidden = !reason;
  const busy = deckSaving || swapRefreshing;
  const blocked = busy || Boolean(editBlock) || !canEditDeck() || connection.conflict;
  $('swap-slot').disabled = deckSaving;
  $('swap-fields').disabled = $('swap-dismiss').disabled = $('swap-refresh').disabled = busy;
  $('swap-preview').disabled = blocked || ambiguous || !(out > 0 && out === into);
  $('swap-confirm').disabled = blocked || ambiguous || !frozenSwapPreview;
  $('swap-refresh').hidden = !editBlock || editBlock === 'VIEWER_TOKEN_INVALID';
  $('swap-reload').hidden = editBlock !== 'VIEWER_TOKEN_INVALID';
}
function invalidateSwapPreview() {
  ++swapPreviewSeq;
  clearSwapPreview();
}
function clearSwapPreview() {
  frozenSwapPreview = null;
  $('swap-summary').replaceChildren();
  $('swap-summary').hidden = true;
  swapImages.pruneUnused();
  if (!editBlock) $('swap-feedback').textContent = '';
  syncSwapControls();
}
function swapPickers() {
  const slots = mainSlots();
  for (const [id, label, rows] of [['swap-out','选择要换出的主牌',swapOutgoing],['swap-in','从当前主牌快速添加',swapIncoming]]) {
    slotOptions(id, [['', label], ...slots.filter(c => !isRowAlreadySelected(rows, c.en_name))
      .map(c => [c.en_name, swapLabel(c) + ' ×' + c.qty])]);
  }
  renderSwapOutResults();
}
function swapField(parent, label, name, options, wide = false) {
  const wrap = el('label', '', wide ? 'slot-wide' : '');
  const input = el(options ? 'select' : 'input', '', 'swap-' + name);
  wrap.append(el('span', label), input);
  parent.append(wrap);
  if (options) {
    slotOptions(input, options);
    input.onchange = invalidateSwapPreview;
  } else {
    input.maxLength = 300;
    input.oninput = invalidateSwapPreview;
  }
  return { wrap, input };
}
function swapNumber(parent, label, name, min, max) {
  const { input } = swapField(parent, label, name);
  input.type = 'number';
  input.min = input.value = String(min);
  input.step = '1';
  if (max != null) input.max = String(max);
  return input;
}
function swapRow(card, rows, container) {
  const key = swapKey(card.en_name);
  const box = el('article', '', 'swap-row slot-grid');
  const header = el('div', '', 'bar slot-wide'), remove = el('button', '删除', 'swap-remove');
  remove.type = 'button';
  remove.setAttribute('aria-label', '删除' + swapLabel(card));
  const ambiguityNotice = el('p', '', 'slot-wide slot-warning');
  ambiguityNotice.hidden = true;
  const title = el('strong', swapLabel(card));
  const portrait = rows === swapOutgoing ? el('span', '', 'swap-portrait') : null;
  if (portrait) header.append(portrait);
  header.append(title, remove);
  box.append(header, ambiguityNotice);
  $(container).append(box);
  const row = { key, card, box, title, portrait, ambiguityNotice, ambiguous: false };
  row.remove = remove.onclick = () => {
    if (deckSaving || swapRefreshing) return;
    rows.delete(row.key);
    box.remove();
    swapImages.pruneUnused();
    swapPickers();
    invalidateSwapPreview();
  };
  rows.set(key, row);
  return row;
}
function printingSpec({ set_code, collector_number, lang = '', finish = '' }) {
  return { set_code, collector_number, lang, finish };
}
function allocationGroups(slot) {
  const groups = (slot.printings || []).map(p => ({ ...printingSpec(p), available:p.qty }));
  const remaining = slot.qty - sumQty(slot.printings || []);
  if (remaining > 0 && groups.length) groups.push({ unassigned:true, available:remaining });
  return groups;
}
function updateAllocations(row, candidates) {
  const qty = Number(row.qty.value);
  const groups = candidates || allocationGroups(row.card);
  const needed = candidates || (qty < row.card.qty && groups.length > 1);
  row.allocations.hidden = !needed;
  if (!needed) return;
  if (!row.parts || candidates) {
    row.allocations.replaceChildren(el('strong','分配换出印次'));
    row.parts = groups.map(group => {
      const label = group.unassigned ? '未标注版本' : printingLabel(group);
      const input = swapNumber(row.allocations, label + '（可用 ' + group.available + '）', 'allocation', 0, group.available);
      input.oninput = () => { updateAllocationCount(row); invalidateSwapPreview(); };
      return { input, spec:group.unassigned ? { unassigned:true } : printingSpec(group) };
    });
    row.count = el('p');
    row.allocations.append(row.count);
  }
  updateAllocationCount(row);
}
function updateAllocationCount(row) {
  const total = row.parts.reduce((sum, part) => sum + Number(part.input.value), 0);
  row.count.textContent = '已分配 ' + total + ' / 需换出 ' + row.qty.value + ' 张';
  row.count.className = total === Number(row.qty.value) ? '' : 'slot-warning';
}
function setOutgoingSlot(row, slot) {
  row.portrait.replaceChildren();
  if (!slot) {
    row.missing = true;
    row.title.textContent = swapLabel(row.card) + ' · 已不在主牌中，请删除';
    return;
  }
  row.missing = false;
  const status = slot.physical_status;
  const src = slot.printing_image_url || slot.image_url_en;
  if (src) mountSwapThumb(row.portrait, src, slot.en_name, swapSessionSeq);
  row.box.dataset.state = status;
  row.title.textContent = swapLabel(slot) + ' · ' + states[status] + ' ×' + slot.qty;
  row.qty.max = String(slot.qty);
  if (row.card.physical_status !== status || !row.dest.children.length) {
    slotOptions(row.dest, destinations[status]);
    row.destRow.hidden = status === 'unowned';
  }
  if (JSON.stringify(allocationGroups(row.card)) !== JSON.stringify(allocationGroups(slot))) row.parts = null;
  row.card = slot;
  updateAllocations(row);
}
function addOutgoing(card) {
  if (!swapModal.open || deckSaving || swapRefreshing || card.role !== 'main') return;
  const check = findSwapRowByName(swapOutgoing, card.en_name);
  if (check.status === 'ambiguous') {
    $('swap-feedback').textContent = '存在多张同名正面双面牌，请选择完整双面牌名';
    return;
  }
  if (check.status === 'duplicate') return;
  const row = swapRow(card, swapOutgoing, 'swap-outgoing');
  row.qty = swapNumber(row.box, '换出张数', 'qty', 1, card.qty);
  const dest = swapField(row.box, '原实体去向', 'dest', []);
  row.dest = dest.input;
  row.destRow = dest.wrap;
  row.allocations = el('div', '', 'swap-allocations slot-wide');
  row.box.append(row.allocations);
  row.qty.oninput = () => { updateAllocations(row); invalidateSwapPreview(); };
  setOutgoingSlot(row, card);
  swapPickers();
  invalidateSwapPreview();
}

function updateIncoming(row) {
  const source = row.source.value;
  row.transitRow.hidden = source !== 'in_transit';
  row.printing.disabled = source === 'unowned';
  row.attributes.hidden = row.printing.disabled || !row.printing.value;
  row.hint.textContent = ['binder','idle_proxy','in_transit'].includes(source)
    ? '指定版本时按系列、编号、语言和工艺核验实物库存' : '';
  row.shortage.textContent = source === 'binder' && row.available < Number(row.qty.value)
    ? '卡本库存不足，当前可用 ' + row.available + ' 张。同名牌先换出再换入，以预演为准。' : '';
}
function showSwapStock(row, stock) {
  // A failed lookup also carries is_game_changer=false. Only use an identified hit.
  row.stockCard = stock.found && stock.en_name ? stock : null;
  row.stockBinderEntries = Array.isArray(stock.binder_entries) ? stock.binder_entries.map(e => ({ ...e })) : [];
  const locations = binderLocationGroups(stock.binder_entries);
  row.available = sumQty(locations);
  const transit = (stock.in_transit_items || []).filter(order => order.target_deck_id == null);
  row.stock.replaceChildren(el('p', [
    ...locations.map(g => g.label + ' ×' + g.qty),
    ...(!locations.length ? ['卡本 0 张'] : []),
    '闲置代牌 ' + sumQty(stock.idle_proxies || []) + ' 张', '通用在途 ' + sumQty(transit) + ' 张',
  ].join(' · ')));
  for (const item of stock.precon_maybe_items || []) {
    row.stock.append(badge('可能存在（预组：' + item.precon_sources + '）'));
  }
  updateIncoming(row);
  if (frozenSwapPreview && frozenSwapPreview.sessionSeq === swapSessionSeq && frozenSwapPreview.previewSeq === swapPreviewSeq) {
    const visualHost = $('swap-summary').querySelector('.swap-preview-visual');
    if (visualHost) renderSwapPreviewVisual(visualHost, frozenSwapPreview);
  }
}
function swapVersions(row, catalog, stock) {
  // Keep an explicit choice stable when the other request completes or stock changes.
  const previous = row.versions?.[row.printing.value];
  row.versions = mergeSlotPrintings(catalog, {}, stock);
  let index = previous ? row.versions.findIndex(p => p.set_code === previous.set_code &&
    p.collector_number === previous.collector_number) : -1;
  if (previous && index < 0) index = row.versions.push({ ...previous, sources:new Set(['原选择']) }) - 1;
  slotOptions(row.printing, [['','自动跟随来源'], ...row.versions.map((p,i) =>
    [String(i), [printingLabel(p),p.set_name,...p.sources].filter(Boolean).join(' · ')])]);
  if (previous) {
    row.printing.value = String(index);
    const version = row.versions[index], lang = row.lang.value, finish = row.finish.value;
    if (lang) version.langs.add(lang);
    if (finish) version.finishes.add(finish);
    updatePrintOptions(version, row.lang, row.finish);
    row.lang.value = lang;
    row.finish.value = finish;
  }
  updateIncoming(row);
}
function renderIncomingCardMeta(row, sessionSeq) {
  if (!row.metaBox) return;
  row.metaBox.replaceChildren();
  const detailCard = row.cardDetail;
  if (!detailCard || row.ambiguous) return;
  const face0 = detailCard.faces?.[0];
  const thumbSrc = face0?.image_url_zh || face0?.image_url_en || '';
  mountSwapThumb(row.metaBox, thumbSrc, detailCard.en_name, sessionSeq,
    () => swapIncoming.get(row.key) === row && !row.ambiguous);
  const brief = el('div', '', 'swap-card-brief');
  const line1 = el('div', '', 'bar');
  const cost = face0?.mana_cost || detailCard.mana_cost || '';
  if (cost) line1.append(costSpan(cost));
  const id = normalizeColorIdentityLocal(detailCard.color_identity);
  if (id) {
    const idBadge = badge('', 'identity');
    manaSymbols?.renderColorIdentity(idBadge, id);
    line1.append(idBadge);
  }
  if (detailCard.is_game_changer) line1.append(badge('GC', 'gc'));
  if (line1.children.length) brief.append(line1);
  const typeText = face0?.printed_type_line || face0?.type_line || detailCard.type_line || '';
  if (typeText) brief.append(el('span', typeText, 'meta'));
  row.metaBox.append(brief);
}
function loadIncomingCardDetail(row) {
  const sessionSeq = swapSessionSeq;
  const detailSeq = ++row.detailSeq;
  const requestedName = row.card.en_name;
  const current = () => sessionSeq === swapSessionSeq && detailSeq === row.detailSeq
    && swapIncoming.get(row.key) === row && swapModal.open && !row.ambiguous;
  void api('card', { name: requestedName }).then(result => {
    if (!current()) return;
    const fetched = result?.card;
    if (!fetched?.en_name || !matchesCardIdentity(requestedName, fetched.en_name)) return;
    if (!current()) return;
    row.cardDetail = fetched;
    if (fetched.zh_name && !row.card.zh_name) {
      row.card = { ...row.card, zh_name: fetched.zh_name };
      row.title.textContent = swapLabel(row.card);
    }
    renderIncomingCardMeta(row, sessionSeq);
    if (frozenSwapPreview && frozenSwapPreview.sessionSeq === swapSessionSeq && frozenSwapPreview.previewSeq === swapPreviewSeq) {
      const visualHost = $('swap-summary').querySelector('.swap-preview-visual');
      if (visualHost) renderSwapPreviewVisual(visualHost, frozenSwapPreview);
    }
  }).catch(() => { /* Detail preview is best-effort. */ });
}
function loadSwapStock(row) {
  const sessionSeq = swapSessionSeq;
  const seq = ++row.stockSeq, query = { name:row.card.en_name };
  const fullName = normalizeSwapName(query.name);
  const current = () => sessionSeq === swapSessionSeq && seq === row.stockSeq && swapIncoming.get(row.key) === row;
  row.stockCard = null;
  row.stock.textContent = '正在读取库存…';
  row.available = undefined;
  updateIncoming(row);
  row.printStatus.textContent = '正在读取版本…';
  let stock = {}, catalog = [];
  void api('stock', query).then(async result => {
    if (!current()) return;
    const emptyStock = { found: false, binder_entries: [], idle_proxies: [], in_transit_items: [], precon_maybe_items: [] };
    let fromShort = false;
    if (result?.en_name && !matchesStockIdentity(query.name, result.en_name)) {
      result = emptyStock;
    } else if (result?.found && fullName.includes(' // ') && result.en_name && !normSwapFull(result.en_name).includes(' // ')) {
      fromShort = true;
    }
    if (result?.found === false && fullName.includes(' // ') && !isFrontAmbiguous(swapFrontOf(fullName))) {
      const frontRes = await api('stock', { name:fullName.split(' // ')[0] });
      if (!current()) return;
      if (!frontRes?.en_name || matchesStockIdentity(query.name, frontRes.en_name)) {
        result = frontRes;
        if (frontRes?.found && !normSwapFull(frontRes.en_name).includes(' // ')) fromShort = true;
      } else {
        result = emptyStock;
      }
    }
    if (result.error) throw Error(result.error);
    row.stockResolvedFromShort = fromShort;
    stock = result;
    showSwapStock(row, stock);
    swapVersions(row, catalog, stock);
  }).catch(error => {
    if (current()) row.stock.textContent = '库存读取失败 · ' + error.message;
  });
  void api('card/printings', query).then(result => {
    if (!current()) return;
    catalog = result.printings || [];
    swapVersions(row, catalog, stock);
    row.printStatus.textContent = result.error ? '版本目录读取失败 · ' + result.error
      : result.truncated ? '仅显示部分印刷版本' : '';
  }).catch(error => {
    if (current()) row.printStatus.textContent = '版本目录读取失败 · ' + error.message;
  });
}
function addIncoming(card) {
  if (!swapModal.open || deckSaving || swapRefreshing) return;
  clearSwapSearch();
  const check = findSwapRowByName(swapIncoming, card.en_name);
  if (check.status === 'ambiguous') {
    $('swap-feedback').textContent = '存在多张同名正面双面牌，请选择完整双面牌名';
    return;
  }
  if (check.status === 'upgrade') {
    const row = check.row;
    swapIncoming.delete(row.key);
    row.key = normSwapFull(card.en_name);
    row.card = { ...row.card, ...card, en_name: card.en_name };
    row.title.textContent = swapLabel(row.card);
    row.ambiguous = false;
    row.ambiguityNotice.hidden = true;
    row.cardDetail = null;
    if (row.metaBox) row.metaBox.replaceChildren();
    swapIncoming.set(row.key, row);
    loadSwapStock(row);
    loadIncomingCardDetail(row);
    swapPickers();
    invalidateSwapPreview();
    return;
  }
  if (check.status === 'duplicate') {
    $('swap-feedback').textContent = '该牌已在换入清单中，请直接调整张数';
    return;
  }
  const row = swapRow(card, swapIncoming, 'swap-incoming');
  row.stockSeq = 0;
  row.detailSeq = 0;
  row.cardDetail = null;
  row.metaBox = el('div', '', 'swap-card-meta slot-wide');
  row.stock = el('div', '', 'slot-wide');
  row.shortage = el('p', '', 'slot-wide slot-warning');
  row.box.append(row.metaBox, row.stock, row.shortage);
  row.qty = swapNumber(row.box, '换入张数', 'qty', 1);
  row.source = swapField(row.box, '来源', 'source', Object.values(sources).flat()).input;
  const category = swapField(row.box, '新牌类别（必填）', 'category',
    [['','请选择类别'], ...categories.slice(1).map(c => [c,c])], true);
  row.category = category.input;
  row.categoryRow = category.wrap;
  row.categoryRow.hidden = true;
  const transit = swapField(row.box, '在途备注（可选）', 'transit-note', null, true);
  row.transit = transit.input;
  row.transitRow = transit.wrap;
  row.note = swapField(row.box, '槽位备注（可选）', 'note', null, true).input;
  row.printing = swapField(row.box, '印刷版本（可选）', 'printing', [['','自动跟随来源']], true).input;
  row.attributes = el('div', '', 'slot-grid slot-wide');
  row.lang = swapField(row.attributes, '语言', 'lang', []).input;
  row.finish = swapField(row.attributes, '工艺', 'finish', []).input;
  row.hint = el('small', '', 'slot-wide');
  row.printStatus = el('p', '', 'slot-wide meta');
  row.box.append(row.attributes, row.hint, row.printStatus);
  row.printing.onchange = () => {
    if (row.printing.value) updatePrintOptions(row.versions[row.printing.value], row.lang, row.finish);
    updateIncoming(row);
    invalidateSwapPreview();
  };
  row.qty.oninput = row.source.onchange = () => { updateIncoming(row); invalidateSwapPreview(); };
  updateIncoming(row);
  loadSwapStock(row);
  loadIncomingCardDetail(row);
  swapPickers();
  invalidateSwapPreview();
}

function syncActiveOption(container, index) {
  const items = container.children || [];
  for (let i = 0; i < items.length; i++) {
    const active = i === index;
    items[i].className = active ? 'is-active' : '';
    items[i].setAttribute?.('aria-selected', String(active));
    if (active) items[i].scrollIntoView?.({ block:'nearest' });
  }
}

function wireSwapSearchKeyboard(inputEl, resultsEl, getIdx, setIdx, onClear) {
  inputEl.onkeydown = e => {
    if (!e || e.isComposing || e.keyCode === 229) return;
    const count = (resultsEl.children || []).length;
    if (e.key === 'ArrowDown' && count > 0) {
      e.preventDefault();
      const next = (getIdx() + 1) % count;
      setIdx(next);
      syncActiveOption(resultsEl, next);
    } else if (e.key === 'ArrowUp' && count > 0) {
      e.preventDefault();
      const next = getIdx() <= 0 ? count - 1 : getIdx() - 1;
      setIdx(next);
      syncActiveOption(resultsEl, next);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (count > 0) {
        const idx = getIdx();
        resultsEl.children[idx >= 0 && idx < count ? idx : 0]?.click();
      }
    } else if (e.key === 'Escape') {
      if (inputEl.value.trim() || count > 0 || resultsEl.textContent) {
        e.preventDefault();
        e.stopPropagation?.();
        onClear();
      }
    }
  };
}

function clearSwapOutSearch() {
  swapOutActiveIdx = -1;
  $('swap-out-search').value = '';
  $('swap-out-results').replaceChildren();
}
function renderSwapOutResults() {
  const input = $('swap-out-search'), results = $('swap-out-results');
  if (!input || !results) return;
  swapOutActiveIdx = -1;
  const q = input.value.trim();
  results.replaceChildren();
  if (!q) return;
  const parsed = normalizeSearchQuery(q);
  if (!parsed.norm || !parsed.compact) return;
  const available = mainSlots().filter(c => !isRowAlreadySelected(swapOutgoing, c.en_name));
  const hits = fuzzyRankDeckCards(available, q, 8);
  for (const card of hits) {
    const button = el('button');
    button.append(el('span', swapLabel(card), 'swap-result-name'), badge(states[displayStatus(card)] + ' ×' + card.qty, displayStatus(card)));
    button.type = 'button';
    button.onclick = () => { clearSwapOutSearch(); addOutgoing(card); };
    results.append(button);
  }
  if (!hits.length) results.textContent = '当前主牌中未找到匹配项';
}
$('swap-out-search').oninput = () => renderSwapOutResults();
wireSwapSearchKeyboard($('swap-out-search'), $('swap-out-results'),
  () => swapOutActiveIdx, v => { swapOutActiveIdx = v; }, clearSwapOutSearch);

function clearSwapSearch() {
  ++swapSearchSeq;
  swapInActiveIdx = -1;
  clearTimeout(swapSearchTimer);
  if (swapSearchController) { swapSearchController.abort(); swapSearchController = null; }
  $('swap-search').value = '';
  $('swap-results').replaceChildren();
}
function renderSwapSearchButton(card) {
  const button = el('button');
  button.type = 'button';
  const hasColor = Boolean(normalizeColorIdentityLocal(card.color_identity));
  const hintLabel = card.in_vault_hint && card.in_vault_hint !== 'none' ? SWAP_HINTS[card.in_vault_hint] : '';
  if (!hasColor && !hintLabel) {
    button.textContent = swapLabel(card);
  } else {
    button.append(el('span', swapLabel(card), 'swap-result-name'));
    if (hasColor) {
      const idBadge = badge('', 'identity');
      manaSymbols?.renderColorIdentity(idBadge, normalizeColorIdentityLocal(card.color_identity));
      button.append(idBadge);
    }
    if (hintLabel) {
      button.append(badge(hintLabel, SWAP_HINT_CLASS[card.in_vault_hint] || ''));
    }
  }
  button.onclick = () => addIncoming(card);
  return button;
}
$('swap-search').oninput = () => {
  const sessionSeq = swapSessionSeq;
  const seq = ++swapSearchSeq, q = $('swap-search').value.trim(), results = $('swap-results');
  swapInActiveIdx = -1;
  clearTimeout(swapSearchTimer);
  if (swapSearchController) { swapSearchController.abort(); swapSearchController = null; }
  results.replaceChildren();
  invalidateSwapPreview();
  if (!q) return;
  const parsed = normalizeSearchQuery(q);
  if (!parsed.norm || !parsed.compact) {
    results.textContent = '未找到此牌，请核对牌名';
    return;
  }
  swapSearchTimer = setTimeout(async () => {
    if (seq !== swapSearchSeq || sessionSeq !== swapSessionSeq) return;
    const controller = new AbortController();
    swapSearchController = controller;
    try {
      const response = await request('/api/search', { q }, null, controller.signal);
      const res = await connection.readJson(response);
      if (!response.ok) throw Error(res.error || 'HTTP ' + response.status);
      if (seq !== swapSearchSeq || sessionSeq !== swapSessionSeq || controller.signal.aborted) return;
      swapInActiveIdx = -1;
      for (const card of res.results) {
        registerKnownFullName(card.en_name);
        results.append(renderSwapSearchButton(card));
      }
      if (!res.results.length) results.textContent = '未找到此牌，请核对牌名';
    } catch (error) {
      if (seq === swapSearchSeq && sessionSeq === swapSessionSeq && !controller.signal.aborted) {
        results.textContent = error.message;
      }
    } finally {
      if (swapSearchController === controller) swapSearchController = null;
    }
  }, 200);
};
wireSwapSearchKeyboard($('swap-search'), $('swap-results'),
  () => swapInActiveIdx, v => { swapInActiveIdx = v; }, clearSwapSearch);

for (const [id, add] of [['swap-out',addOutgoing],['swap-in',addIncoming]]) {
  $(id).onchange = () => {
    const card = mainSlots().find(c => c.en_name === $(id).value);
    if (card) add(card);
  };
}
$('swap-reason').oninput = invalidateSwapPreview;

function checkSwapField(field, valid, message) {
  if (valid) return;
  field.focus();
  throw Error(message);
}
function swapQuantity(field) {
  const qty = Number(field.value);
  checkSwapField(field, field.value !== '' && Number.isSafeInteger(qty) && qty >= Number(field.min) &&
    (!field.max || qty <= Number(field.max)), '请按可用张数填写整数数量');
  return qty;
}
function swapPayload() {
  if (hasAmbiguousSwapRow()) throw Error('存在歧义短名，请先删除并选择完整双面牌名');
  const outgoing = [...swapOutgoing.values()].map(row => {
    if (row.missing) throw Error('请删除已不在主牌中的换出项');
    const qty = swapQuantity(row.qty);
    const item = { en_name:row.card.en_name, role:'main', qty, out_dest:row.dest.value || null };
    if (row.card.physical_status === 'in_transit') checkSwapField(row.dest, item.out_dest, '请选择在途订单去向');
    if (!row.allocations.hidden) {
      item.printing_allocations = row.parts.map(p => ({ ...p.spec, qty:swapQuantity(p.input) })).filter(p => p.qty);
      checkSwapField(row.parts[0].input, sumQty(item.printing_allocations) === qty, '印次分配总数必须等于该项换出张数');
    }
    return item;
  });
  const incoming = [...swapIncoming.values()].map(row => {
    const qty = swapQuantity(row.qty), source = row.source.value;
    const item = { en_name:row.card.en_name, role:'main', qty, source };
    if (!row.categoryRow.hidden) {
      checkSwapField(row.category, row.category.value, '请补选新牌类别');
      item.category = row.category.value;
    }
    if (row.note.value) item.note = row.note.value;
    if (source === 'in_transit' && row.transit.value) item.transit_note = row.transit.value;
    if (source !== 'unowned' && row.printing.value) {
      const version = row.versions[row.printing.value];
      item.printing = { ...printingSpec(version), lang:row.lang.value, finish:row.finish.value, qty };
    }
    return item;
  });
  const payload = { op:'swap', deck_id:data.deck.deck_id, expected_revision:data.deck_edit_revision, outgoing, incoming };
  const reason = $('swap-reason');
  if (reason.required) {
    checkSwapField(reason, reason.value.trim(), '移除原因必填');
    payload.reason = reason.value.trim();
  }
  return payload;
}
function swapError(error) {
  blockEdit(error.code);
  invalidateSwapPreview();
  const { code, details } = error;
  let message = editErrorMessage(error, $('swap-reason'));
  if (code === 'CATEGORY_REQUIRED') {
    let first;
    for (const name of details.cards) {
      const row = findSwapRowByName(swapIncoming, name).row;
      if (!row) continue;
      row.categoryRow.hidden = false;
      first ||= row.category;
    }
    first?.focus();
    message = '请补选新牌类别后重新预演 · ' + details.cards.join('、');
  } else if (code === 'AMBIGUOUS_PRINTING' && details?.en_name) {
    if (details.side === 'source') {
      findSwapRowByName(swapIncoming, details.en_name).row?.printing.focus();
      message = details.en_name + ' 的来源包含多个印次，请指定换入版本';
    } else {
      const row = findSwapRowByName(swapOutgoing, details.en_name).row;
      if (row && details.candidates?.length) {
        updateAllocations(row, details.candidates);
        row.parts[0].input.focus();
      }
      message = '请分配换出印次 · ' + details.en_name;
    }
  } else if (code === 'AMBIGUOUS_CARD_ALIAS') {
    message = '牌库存在双面牌多个别名，请交由 Agent 或 CLI 核对 · ' + details.candidates.join('、');
  } else if (code === 'TRANSIT_MULTI_ORDER') {
    message = '多笔在途订单无法唯一对应，请交由 Agent 或 CLI 核对 · ' + error.message;
  } else if (code === 'STATUS_MISMATCH') {
    message = '同一槽位不能混存不同实体状态，请调整换入来源或整槽换出';
  }
  $('swap-feedback').textContent = message;
}
function isActivePreviewCtx(ctx) {
  return ctx.sessionSeq === swapSessionSeq && ctx.previewSeq === swapPreviewSeq
    && swapModal.open && data?.deck?.deck_id === ctx.deckId;
}
$('swap-preview').onclick = async () => {
  if (!swapModal.open || $('swap-preview').disabled) return;
  const ctx = {
    sessionSeq: swapSessionSeq,
    previewSeq: ++swapPreviewSeq,
    deckId: data.deck.deck_id,
    baselineCards: cloneDeckCards(data.cards),
  };
  clearSwapPreview();
  try {
    const payload = swapPayload();
    $('swap-feedback').textContent = '正在预演…';
    const res = await api('decks/apply', {}, { ...payload, dry_run:true });
    if (!isActivePreviewCtx(ctx)) return;
    frozenSwapPreview = {
      sessionSeq: ctx.sessionSeq,
      previewSeq: ctx.previewSeq,
      payload: res.normalized_payload,
      expected_revision: payload.expected_revision,
      summary: res.summary,
      warnings: res.warnings || [],
      baselineCards: ctx.baselineCards,
    };
    showPreview(frozenSwapPreview);
    $('swap-feedback').textContent = '';
    syncSwapControls();
  } catch (error) { if (isActivePreviewCtx(ctx)) swapError(error); }
};
$('swap-confirm').onclick = async () => {
  if (!swapModal.open || !frozenSwapPreview || $('swap-confirm').disabled || deckSaving) return;
  const confirmCtx = {
    sessionSeq: swapSessionSeq,
    previewSeq: swapPreviewSeq,
    deckId: data.deck.deck_id,
    payload: frozenSwapPreview.payload,
    expected_revision: frozenSwapPreview.expected_revision,
    origin: swapOrigin ? { ...swapOrigin } : null,
  };
  const saveToken = ++activeSaveToken;
  let failure, succeeded = false;
  setDeckSaving(true);
  $('swap-feedback').textContent = '正在写入…';
  try {
    await api('decks/apply', {}, { ...confirmCtx.payload, expected_revision: confirmCtx.expected_revision, dry_run:false, skip_enrich:true });
    succeeded = true;
    const stillSameSession = confirmCtx.sessionSeq === swapSessionSeq && swapModal.open && data?.deck?.deck_id === confirmCtx.deckId;
    if (stillSameSession) {
      swapModal.close();
      await refreshOpenSlot(true, {
        appliedSwap: { outgoing: confirmCtx.payload.outgoing, incoming: confirmCtx.payload.incoming },
        origin: confirmCtx.origin,
      });
    } else {
      // Unconditionally record pending refresh bound to the committed deckId, even if switched away.
      pendingDeckRefreshes.add(confirmCtx.deckId);
      if (data?.deck?.deck_id === confirmCtx.deckId) pendingBinderRefresh = true;
    }
  } catch (error) {
    if (confirmCtx.sessionSeq === swapSessionSeq && confirmCtx.previewSeq === swapPreviewSeq && swapModal.open) {
      failure = error;
    }
  } finally {
    if (activeSaveToken === saveToken) {
      setDeckSaving(false);
      if (pendingFocusRestore) {
        const restore = pendingFocusRestore;
        pendingFocusRestore = null;
        if (restore.isConnected && !restore.hidden && !restore.disabled) restore.focus?.();
      }
    }
    if (failure && confirmCtx.sessionSeq === swapSessionSeq && swapModal.open) swapError(failure);
    if (succeeded || !failure) flushSlotEvents();
  }
};
$('swap-refresh').onclick = async () => {
  if (swapRefreshing || deckSaving || !swapModal.open) return;
  const sessionSeq = swapSessionSeq;
  swapRefreshing = true;
  invalidateSwapPreview();
  const seq = ++deckSeq;
  pendingBinderRefresh = false;
  clearTimeout(timer);
  $('swap-feedback').textContent = '正在刷新…';
  try {
    const result = await api('deck', { id:data.deck.deck_id });
    if (seq !== deckSeq || sessionSeq !== swapSessionSeq || !swapModal.open) return;
    if (!result.deck) throw Error('项目尚未建册');
    applyDeck(result, seq, false);
    if (!canEditDeck()) {
      swapModal.close();
      $('deck-status').textContent = '该套牌已不可编辑';
      return;
    }
    const slots = mainSlots();
    for (const row of swapOutgoing.values()) setOutgoingSlot(row, slots.find(c => c.en_name === row.card.en_name));
    swapImages.pruneUnused();
    for (const row of swapIncoming.values()) loadSwapStock(row);
    swapPickers();
    $('swap-feedback').textContent = '已刷新最新数据，请核对换牌清单后重新预演';
  } catch (error) {
    if (seq === deckSeq && sessionSeq === swapSessionSeq) swapError(error);
  } finally {
    if (seq === deckSeq && sessionSeq === swapSessionSeq) {
      swapRefreshing = false;
      syncSwapControls();
    }
  }
};
// Keep the card detail in the top layer beneath its own swap. Only the deck
// toolbar can enter split view, where the grid serves as the outgoing picker.
function showSwapDrawer() {
  if (!swapOrigin && wideSwap.matches) swapModal.show();
  else swapModal.showModal();
  syncSwapPicking();
}
wideSwap.addEventListener('change', () => {
  if (!swapModal.open || swapOrigin) return;
  const focus = document.activeElement;
  // Native close events are queued. The onclose handler ignores the reopened dialog.
  swapModal.close();
  showSwapDrawer();
  if (swapModal.contains(focus)) focus.focus({ preventScroll:true });
});
function openSwapModal(initialOutgoing = null, triggerEl = $('open-swap')) {
  if (!canEditDeck() || isDeckEditBusy() || swapTrigger || (!initialOutgoing && (modal.open || exportModal.open))) return;
  if (initialOutgoing && initialOutgoing.role !== 'main') return;
  ++swapSessionSeq;
  swapKnownFulls.clear();
  for (const c of data.cards || []) registerKnownFullName(c.en_name);
  swapTrigger = triggerEl || null;
  swapOrigin = initialOutgoing ? {
    deckId: data.deck.deck_id,
    originEnName: initialOutgoing.en_name,
    originRole: initialOutgoing.role,
    originModalSeq: modalSeq,
    openedFromCard: true,
  } : null;
  $('swap-deck').textContent = data.deck.title;
  $('swap-reason').value = '';
  $('swap-feedback').textContent = editBlock ? '请先刷新并核对最新数据' : '';
  clearSwapOutSearch();
  clearSwapSearch();
  swapPickers();
  invalidateSwapPreview();
  showSwapDrawer();
  $('swap-body').scrollTop = 0;
  if (initialOutgoing) {
    addOutgoing(initialOutgoing);
    $('swap-search').focus?.();
  } else $('swap-out-search').focus?.();
  syncEditVisibility();
}
$('open-swap').onclick = () => openSwapModal(null, $('open-swap'));
$('swap-slot').onclick = () => {
  if (!canEditDeck() || !selectedSlot || selectedSlot.role !== 'main' || isDeckEditBusy()) return;
  openSwapModal(selectedSlot, $('swap-slot'));
};
$('swap-reload').onclick = $('slot-reload').onclick;
$('swap-dismiss').onclick = () => { if (!deckSaving && !swapRefreshing) swapModal.close(); };
swapModal.oncancel = event => { if (deckSaving || swapRefreshing) event.preventDefault(); };
swapModal.onclose = () => {
  if (swapModal.open) return;
  ++swapSessionSeq;
  const trigger = swapTrigger;
  swapTrigger = null;
  swapOrigin = null;
  swapRefreshing = false;
  clearSwapOutSearch();
  clearSwapSearch();
  swapOutgoing.clear();
  swapIncoming.clear();
  swapKnownFulls.clear();
  $('swap-outgoing').replaceChildren();
  $('swap-incoming').replaceChildren();
  swapImages.clear();
  invalidateSwapPreview();
  syncEditVisibility();
  if (deckSaving) pendingFocusRestore = trigger;
  else if (trigger && trigger.isConnected && !trigger.hidden && !trigger.disabled) trigger.focus?.();
  flushSlotEvents();
};

function flushSlotEvents() {
  if (hiddenPage || isDeckEditBusy() || singleton?.isDormant() || connection.conflict || connection.offline) return;
  if (pendingFocusDeckId) {
    const id = pendingFocusDeckId;
    pendingFocusDeckId = '';
    void loadDecks(id);
  } else if (pendingBinderRefresh || (data?.deck?.deck_id && pendingDeckRefreshes.has(data.deck.deck_id))) {
    if (modal.open) void refreshOpenSlot(false);
    else flushPendingBinderRefresh();
  }
}

function applyDeck(result, seq, changed) {
  data = result;
  if (result?.deck?.deck_id) pendingDeckRefreshes.delete(result.deck.deck_id);
  editBlock = '';
  $('slot-refresh').hidden = $('slot-reload').hidden = $('deck-tags-refresh').hidden = $('deck-tags-reload').hidden = true;
  syncDeckAccess();
  syncExportButton();
  failed.clear();
  drawOverview(); drawTactics(changed); drawCards(); enrich(seq, result);
}
// Keep the underlying card dialog open and match the exact role, even if a filter now hides the slot.
async function refreshOpenSlot(saved, swapMeta = null) {
  const seq = ++deckSeq, editing = editModal.open;
  pendingBinderRefresh = false;
  clearTimeout(timer);
  try {
    const result = await api('deck', { id:data.deck.deck_id });
    if (seq !== deckSeq || (editing && !editModal.open)) return;
    if (!editing && (editModal.open || swapModal.open || deckTagsModal.open)) {
      pendingBinderRefresh = true;
      if (data?.deck?.deck_id) pendingDeckRefreshes.add(data.deck.deck_id);
      return;
    }
    const previous = selectedSlot;
    if (!result.deck) throw Error('项目尚未建册');
    applyDeck(result, seq, false);
    if (modal.open) {
      // A swap can remove a slot even when its replacement was already in the old navigation.
      if (swapMeta) navigation = [];
      const origin = swapMeta?.origin;
      const sameOrigin = Boolean(origin?.openedFromCard && origin.deckId === result.deck.deck_id && origin.originModalSeq === modalSeq);
      const targetName = sameOrigin ? origin.originEnName : selected;
      const targetRole = sameOrigin ? origin.originRole : previous?.role;
      selectedSlot = data.cards.find(c => c.en_name === targetName && c.role === targetRole);
      if (editing) {
        if (!selectedSlot || !canEditDeck()) {
          editModal.close();
          $('deck-status').textContent = '该槽位已不可编辑';
        } else {
          if (previous.physical_status !== selectedSlot.physical_status) {
            slotOptions('slot-dest', destinations[selectedSlot.physical_status]);
          }
          if ($('slot-note').value === (previous.note || '')) $('slot-note').value = selectedSlot.note || '';
          if (previous.qty !== selectedSlot.qty) $('slot-qty').value = String(selectedSlot.qty);
          showSlotContext();
          invalidatePreview();
          $('slot-feedback').textContent = '已刷新最新数据，请核对槽位后重新预演';
        }
        void openCard(selected, true);
      } else if (sameOrigin && !selectedSlot) {
        const out = swapMeta.appliedSwap?.outgoing || [];
        const inc = swapMeta.appliedSwap?.incoming || [];
        const singleOneForOne = out.length === 1 && out[0].qty === 1 && inc.length === 1 && inc[0].qty === 1;
        const replacement = singleOneForOne ? resolveSlotInList(data.cards, 'main', inc[0].en_name) : null;
        if (replacement) {
          void openCard(replacement.en_name, false, replacement);
        } else {
          modal.close();
        }
      } else {
        void openCard(selected, true);
      }
    }
    if (saved) $('deck-status').textContent = '套牌已更新（如需更新战术指导请交由 Agent 同步）';
  } catch (error) {
    if (seq !== deckSeq) return;
    if (editModal.open) slotError(error);
    else {
      $('deck-status').textContent = (saved ? '已写入，刷新失败 · ' : '') + error.message;
      if (saved) $('edit-slot').hidden = $('swap-slot').hidden = $('edit-deck-tags').hidden = true;
    }
  }
}

async function selectDeck(id) {
  if (isDeckEditBusy()) { pendingFocusDeckId = id; return; }
  const seq = ++deckSeq;
  ++swapSessionSeq;
  pendingBinderRefresh = false;
  clearTimeout(timer);
  if (modal.open) modal.close();
  if (exportModal.open) exportModal.close();
  const changed = id !== data?.deck.deck_id;
  if (changed) {
    releaseExportUrls();
    clearImages(); resetFilters(); data = null; syncExportButton(); syncDeckAccess();
    clearOverview(); drawCards();
  }
  $('deck-select').value = id;
  history.replaceState(null, '', '/decks?' + new URLSearchParams({ deck:id, ...(project && { project }) }));
  $('deck-status').textContent = '正在读取套牌…';
  try {
    const result = await api('deck', { id });
    if (seq !== deckSeq) return;
    if (!result.deck) throw Error('项目尚未建册');
    if (isDeckEditBusy()) {
      pendingBinderRefresh = true;
      pendingDeckRefreshes.add(id);
      return;
    }
    applyDeck(result, seq, changed);
  } catch (e) { if (seq === deckSeq) $('deck-status').textContent = e.message; }
}
async function switchToDeck(deckId) {
  if (isDeckEditBusy()) { pendingFocusDeckId = deckId; return; }
  const id = String(deckId);
  if (String(data?.deck?.deck_id ?? '') !== id) pendingBinderRefresh = false;
  modal.close();
  if (exportModal.open) exportModal.close();
  if (String(data?.deck?.deck_id ?? '') === id) return;
  if (decks.some(d => String(d.deck_id) === id)) {
    ++listSeq;
    await selectDeck(id);
  } else {
    await loadDecks(id, { strict: true });
  }
}
async function loadDecks(wanted = params('deck'), { strict = false } = {}) {
  const seq = ++listSeq;
  try {
    const result = await api('decks');
    if (seq !== listSeq) return;
    if (isDeckEditBusy()) {
      if (wanted && wanted !== data?.deck?.deck_id) pendingFocusDeckId ||= wanted;
      else pendingBinderRefresh = true;
      return;
    }
    decks = result.decks;
    const groups = [];
    for (const owner of [1,0]) {
      const group = el('optgroup'); group.label = owner ? '本人套牌' : '牌友套牌';
      for (const d of decks.filter(d => d.is_owner_deck === owner)) {
        const option = el('option', d.title + ' · ' + d.author + ' [' + d.deck_id + ']');
        option.value = d.deck_id; group.append(option);
      }
      if (group.children.length) groups.push(group);
    }
    $('deck-select').replaceChildren(...groups);
    if (strict && !decks.some(d => String(d.deck_id) === String(wanted))) {
      $('deck-select').value = String(data?.deck?.deck_id ?? '');
      $('deck-status').textContent = '未找到套牌 ' + wanted;
      return;
    }
    const id = decks.length && (wanted || decks[0]?.deck_id);
    if (id) return selectDeck(id);
    ++deckSeq; clearTimeout(timer); clearImages(); data = null; syncExportButton(); syncDeckAccess();
    if (exportModal.open) exportModal.close();
    releaseExportUrls();
    clearOverview(); drawCards();
    $('deck-status').textContent = result.vault_initialized ? '项目中暂无套牌。' : '项目尚未建册。';
  } catch (e) { if (seq === listSeq) $('deck-status').textContent = e.message; }
}
function buildDeckHref(deckId) {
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
  const href = buildDeckHref(id);
  if (!href) return el('span', label);
  const link = el('a', label, 'deck-link');
  link.href = href;
  link.title = '切换到牌表页面';
  link.onclick = e => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    void switchToDeck(id);
  };
  return link;
}

function syncSingleLink(cardName) {
  const link = $('open-single');
  if (typeof window.MTGViewerSingleton?.wireCardLink === 'function') {
    window.MTGViewerSingleton.wireCardLink(link, cardName, {
      ...navigationGuard, project, controller: singleton,
      inPlace: Boolean(host.inPlaceNav), onOpened: () => modal.close(),
    });
    return;
  }
  const name = typeof cardName === 'string' && !/[\r\n\t\0]/.test(cardName) ? cardName.trim() : '';
  link.onclick = null;
  link.hidden = !name || name.length > 200;
  if (link.hidden) { link.removeAttribute('href'); return; }
  link.href = '/?' + new URLSearchParams({ card: name, ...(project && { project }) });
  link.title = '在单卡页打开';
  if (host.inPlaceNav) {
    link.target = '_self';
    link.removeAttribute('rel');
  } else {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
}

let navigation = [];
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
  if (swapModal.open || deckTagsModal.open) return;
  syncSingleLink(name);
  if (!refresh) selectedSlot = slot || data?.cards.find(c => c.en_name === name);
  syncDeckAccess();
  const seq = ++modalSeq;
  if (!modal.open) {
    refreshTokens.clear();
    navigation = visible.map(c => c.en_name);
    if (!navigation.includes(name)) navigation = [name];
    modal.showModal();
    abortGrid();
  } else if (!navigation.includes(name)) {
    navigation = visible.map(c => c.en_name);
    if (!navigation.includes(name)) navigation = [name];
  }
  const index = navigation.indexOf(name);
  $('position').textContent = '第 ' + (index + 1) + ' / ' + navigation.length + ' 张';
  $('previous').disabled = index <= 0; $('next').disabled = index >= navigation.length - 1;
  if (refresh) detail.retryFailedPrintingArt();
  detail.resetForCard({ keepView: refresh && name === selected });
  detail.clearArt();
  selected = name; card = null; $('detail').hidden = true;
  $('status').textContent = '正在读取 ' + name + '…';
  const refreshToken = refresh ? Symbol() : null;
  if (refreshToken) refreshTokens.set(name, refreshToken);
  syncRefreshButton();
  try {
    const result = await api('card', { name, refresh: refresh ? '1' : '0' });
    if (seq !== modalSeq) return;
    card = result.card; vault = result.vault;
    const refreshRulings = refresh && $('rulings-box').open && card?.id;
    detail.syncCardId(card?.id);
    detail.syncFace();
    $('status').textContent = result.error ? '牌面暂不可用 · ' + result.error : '';
    if (refreshRulings) $('rulings-box').open = true;
    else if (refresh) manaSymbols?.resetFailed();
    const loading = refreshRulings ? detail.loadRulings(true) : null;
    detail.render(); detail.renderAssets();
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
function flushPendingBinderRefresh() {
  if (isDeckEditBusy() || modal.open || exportModal.open) return false;
  const needRefresh = pendingBinderRefresh || Boolean(data?.deck?.deck_id && pendingDeckRefreshes.has(data.deck.deck_id));
  if (needRefresh && data?.deck?.deck_id && !hiddenPage && !singleton?.isDormant() && !connection.offline && !connection.conflict) {
    pendingBinderRefresh = false;
    void selectDeck(data.deck.deck_id);
    return true;
  }
  pendingBinderRefresh = false;
  return false;
}
modal.onclose = () => {
  if (modal.open) return;
  clearRefreshes();
  syncSingleLink('');
  ++modalSeq; detail.suspend();
  if (flushPendingBinderRefresh()) return;
  pumpImages();
};
modal.onclick = e => { if (e.target === modal) modal.close(); };
$('previous').onclick = () => openCard(navigation[navigation.indexOf(selected)-1]);
$('next').onclick = () => openCard(navigation[navigation.indexOf(selected)+1]);
$('dismiss').onclick = () => modal.close();
refreshButton.onclick = () => {
  if (!refreshButton.disabled) return openCard(selected, true);
};
$('stock').onclick = async () => {
  const seq = modalSeq;
  try {
    const result = await api('stock', { name:selected });
    if (seq === modalSeq) { vault = result; detail.renderAssets(); detail.render(); }
  } catch (e) { if (seq === modalSeq) $('status').textContent = e.message; }
};

$('deck-select').onchange = () => {
  if (isDeckEditBusy()) { $('deck-select').value = data.deck.deck_id; return; }
  ++listSeq;
  void selectDeck($('deck-select').value);
};
$('reload').onclick = () => {
  if (isDeckEditBusy()) return;
  manaSymbols?.resetFailed();
  return loadDecks();
};
$('deck-id').onclick = async () => {
  const id = data.deck.deck_id;
  try { await navigator.clipboard.writeText(id); $('deck-status').textContent = '已复制 ' + id; }
  catch { $('deck-status').textContent = '套牌 ID · ' + id; }
};
for (const key of ['visual','text']) $(key).onclick = () => {
  modeView = key;
  try { localStorage.setItem('deck-viewer-mode', key); } catch {}
  drawCards();
};
for (const s of categories) {
  const opt = el('option', s); opt.value = s; $('category').append(opt);
}
$('category').onchange = drawCards;
$('group').onchange = $('search').oninput = $('color').onchange = drawCards;
for (const b of document.querySelectorAll('[data-filter]')) b.onclick = () => {
  if (b.dataset.filter === 'all') resetFilters();
  else if (b.dataset.filter === 'gc') gcOnly = !gcOnly;
  drawCurve(); drawCards();
};
for (const b of document.querySelectorAll('[data-status]')) b.onclick = () => {
  const key = b.dataset.status;
  if (selectedStatuses.has(key)) selectedStatuses.delete(key);
  else selectedStatuses.add(key);
  drawCards();
};
$('clear').onclick = () => { resetFilters(); drawCurve(); drawCards(); };
document.addEventListener('keydown', e => {
  if (singleton?.isDormant() || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if (isSwapDocked() && e.key === 'Escape') {
    e.preventDefault();
    if (!deckSaving && !swapRefreshing) swapModal.close();
    return;
  }
  if (isDeckEditBusy() || e.ctrlKey || e.metaKey || e.altKey || $('lightbox').open || exportModal.open ||
      e.target.closest('input,select,textarea')) return;
  if (modal.open) {
    const key = { ArrowLeft:'previous', ArrowRight:'next', f:'flip', F:'flip' }[e.key];
    if (key && !$(key).disabled && !$(key).hidden && (key !== 'flip' || card)) { e.preventDefault(); $(key).click(); }
  } else if (e.key === '/' && data?.deck) { e.preventDefault(); showFilters(true); }
});
function refreshSelectedDeck() {
  const deckId = data?.deck?.deck_id;
  if (!deckId || hiddenPage || singleton?.isDormant() || connection.offline || connection.conflict) return;
  if (document.hidden && !isDeckEditBusy()) return;
  if (isDeckEditBusy() || modal.open || exportModal.open) pendingBinderRefresh = true;
  else void selectDeck(deckId);
}
function receiveEvent(event, payload) {
  if (singleton?.receive(event, payload)) return;
  if (event === 'binder_updated' || event === 'deck_updated') refreshSelectedDeck();
  const focus = event === 'snapshot' ? payload.deck_focus : event === 'deck_focus' ? payload : null;
  const keepSelection = event === 'snapshot' && !hasSnapshot && initialDeck;
  if (event === 'snapshot') hasSnapshot = true;
  if (focus?.deck_id && focus.seq > lastFocusSeq) {
    lastFocusSeq = focus.seq;
    if (!keepSelection) {
      if (isDeckEditBusy()) pendingFocusDeckId = focus.deck_id;
      else void loadDecks(focus.deck_id);
    }
  }
}

function start() {
  if (connection.conflict) return;
  hiddenPage = false;
  void subscribe();
  if (!connection.offline) void loadDecks();
}
function onSuspend() {
  detail.hideKeywordTooltip?.();
  hiddenPage = true; pendingBinderRefresh = false; pendingFocusDeckId = '';
  ++deckSeq; ++listSeq; ++modalSeq; ++swapSessionSeq; ++activeSaveToken;
  deckSaving = false;
  invalidatePreview();
  if (editModal.open) editModal.close();
  invalidateDeckTagsPreview();
  if (deckTagsModal.open) deckTagsModal.close();
  swapImages.clear();
  invalidateSwapPreview();
  if (swapModal.open) swapModal.close();
  clearRefreshes();
  clearTimeout(timer); connection.stopStream(); clearImages();
  if (modal.open) modal.close();
  if ($('lightbox').open) $('lightbox').close();
  if (exportModal.open) exportModal.close();
  clearTimeout(exportCopyTimer);
  ++exportModalSeq;
  releaseExportUrls();
  $('export-text').disabled = true;
  detail.clearArt();
}
const singleton = window.MTGViewerSingleton?.createController({
  canYield: () => !isDeckEditBusy(),
  kind: 'decks', scope: project || 'default', onSuspend, onResume: start, reportPageState: connection.reportPageState,
  onCommand(cmd) { if (cmd?.action === 'focus_deck' && cmd.deckId) void switchToDeck(cmd.deckId); },
  onDormantChange(dormant) {
    const notice = $('singleton-dormant');
    if (notice) notice.hidden = !dormant;
    for (const selector of ['header.toolbar', 'main']) {
      const section = document.querySelector(selector);
      if (section) section.hidden = dormant;
    }
  },
});
const navigationGuard = {
  canNavigateSameWindow: () => !isDeckEditBusy(),
  onSameWindowBlocked() {
    const message = swapModal.open
      ? '请先完成或关闭换牌弹窗，再切换页面'
      : deckTagsModal.open
        ? '请先完成或关闭标签编辑弹窗，再切换页面'
        : '请先完成或关闭当前槽位调整弹窗，再切换页面';
    if (swapModal.open) $('swap-feedback').textContent = message;
    $('deck-status').textContent = message;
    if (editModal.open) $('slot-feedback').textContent = message;
    if (deckTagsModal.open) $('deck-tags-feedback').textContent = message;
  },
};
// Embedded viewers use native links instead of the popup fallback.
document.addEventListener('click', event => {
  if (isDeckEditBusy() && event.target.closest('a[target="_self"]')) {
    event.preventDefault();
    navigationGuard.onSameWindowBlocked();
  }
}, true);
function wireLink(link, kind, binderId) {
  window.MTGViewerSingleton?.wirePeerLink(link, kind, { ...navigationGuard, project, controller: singleton,
    binderId, inPlace: Boolean(host.inPlaceNav) });
}
wireLink($('nav-binders'), 'binders');
wireLink($('nav-card'), 'card');
const reclaim = $('singleton-reclaim');
if (reclaim) reclaim.onclick = () => singleton?.reclaim();
if (!singleton) {
  window.addEventListener('pagehide', onSuspend);
  window.addEventListener('pageshow', () => { if (hiddenPage) start(); });
}
document.addEventListener('visibilitychange', () => {
  connection.updateStreamVisibility();
  refreshSelectedDeck();
});
syncDeckAccess();
syncExportButton();
start();
