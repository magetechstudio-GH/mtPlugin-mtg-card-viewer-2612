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
const viewerMode = meta('viewer-mode');
const manual = viewerMode === 'manual' || viewerMode === 'manual-readonly';
const manualReadOnly = viewerMode === 'manual-readonly';
if (manual) {
  document.title = '套牌卡表 · 独立面板' + (manualReadOnly ? ' · 只读' : '');
}
const project = params('project') || meta('viewer-project');
const connection = window.createViewerConnection({
  project, host, meta, manual, inactive: () => hiddenPage || singleton?.isDormant(),
  eventQuery: state => singleton?.eventQuery(state),
  stop() { clearTimeout(timer); },
  onEvent: receiveEvent,
  recover() {
    void loadDecks($('deck-select').value || params('deck'));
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
const { printingLabel, copyText } = window.MTGCardDetail;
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

function cardButton(c) {
  const visual = modeView === 'visual';
  const b = el('button', '', visual ? 'tile' : 'list-card');
  b.onclick = () => openCard(c.en_name, false, c);
  const status = displayStatus(c);
  const planned = status === 'unowned';
  const inBinder = status === 'in_binder';
  const unallocated = planned || inBinder;
  const tags = [unallocated ? '' : states[status], c.is_game_changer ? 'GC' : '',
    unallocated ? '' : c.collector_number, c.note].filter(Boolean);
  const printings = c.printings || [];
  const picture = visual ? el('span', '', 'picture') : b;
  const preferred = c.printing_image_url || c.image_url_en;
  picture.dataset.src = (failed.has(preferred) ? c.image_url_en : preferred) || '';
  picture.dataset.fallback = c.image_url_en || '';
  if (visual) {
    const stub = el('span', '', 'placeholder');
    stub.append(el('strong', c.zh_name || c.en_name), costSpan(c.mana_cost), el('small', c.note_section_label));
    picture.append(stub);
    b.append(picture);
    const src = images.get(picture.dataset.src);
    if (src) putImage(picture, src);
    observer.observe(picture);
  } else {
    b.append(el('span', c.qty + '×', 'qty'));
    b.onpointerenter = b.onfocus = () => {
      nearby.add(b);
      pumpImages();
    };
    b.onpointerleave = b.onblur = () => nearby.delete(b);
  }
  b.append(el('strong', c.zh_name || c.en_name, 'card-name'));
  if (!visual) b.append(costSpan(c.mana_cost));
  b.append(el('span', c.zh_name ? c.en_name : '', 'en'));
  if (planned) b.append(badge(states.unowned, 'unowned'));
  if (inBinder) b.append(badge(states.in_binder, 'in-binder'));
  const meta = el('span', '', 'meta');
  if (visual) {
    meta.append(document.createTextNode(c.qty + '×'));
    if (c.mana_cost) meta.append(document.createTextNode(' · '), costSpan(c.mana_cost));
  }
  if (tags.length) meta.append(document.createTextNode((visual ? ' · ' : '') + tags.join(' · ')));
  const hasPrefix = Boolean(visual || tags.length);
  if (inBinder) {
    const loc = formatBinderLocations(c.binder_entries, c.qty);
    if (loc.text) {
      const node = el('span', loc.text, hasPrefix ? 'binder-loc' : 'binder-loc solo');
      if (loc.full !== loc.text) node.title = loc.full;
      meta.append(node);
    }
  }
  if (printings.length) meta.append(el('span', printingLabel(printings[0]) +
    (printings.length > 1 ? ' +' + (printings.length - 1) : ''), 'printing-badge'));
  b.append(meta);
  return b;
}
const tileNodes = new Map();
function drawCards() {
  observer.disconnect();
  nearby.clear();
  tileNodes.clear();
  const sections = grouped((data?.cards || []).filter(matches), $('group').value);
  visible = sections.flatMap(([, cards]) => cards);
  const root = $('groups');
  root.className = modeView === 'text' ? 'text-groups' : '';
  root.replaceChildren(...sections.map(([label, cards]) => {
    const section = el('section', '', 'group'), heading = el('h2', label);
    heading.append(el('small', cards.reduce((sum,c) => sum + c.qty, 0) + ' 张'));
    const list = el('div', '', modeView === 'visual' ? 'grid' : 'list');
    for (const c of cards) {
      const b = cardButton(c);
      tileNodes.set(c, b);
      list.append(b);
    }
    section.append(heading, list);
    return section;
  }));
  $('shown').textContent = visible.reduce((sum,c) => sum + c.qty, 0) + ' 张';
  if (data && !visible.length) root.append(el('p', '没有符合筛选条件的牌。'));
  pressed($('visual'), modeView === 'visual'); pressed($('text'), modeView === 'text');
  for (const b of document.querySelectorAll('[data-filter]')) {
    pressed(b, b.dataset.filter === 'all' ? !gcOnly && !selectedStatuses.size : gcOnly);
  }
  for (const b of document.querySelectorAll('[data-status]')) {
    pressed(b, selectedStatuses.has(b.dataset.status));
  }
}
function drawStatusFilters() {
  const box = $('status-filters');
  if (!box) return;
  const owner = Boolean(data?.deck?.is_owner_deck);
  box.hidden = !owner;
  if (!owner) { selectedStatuses.clear(); return; }
  const counts = { genuine: 0, proxy: 0, in_transit: 0, in_binder: 0, unowned: 0 };
  for (const c of data.cards || []) {
    const s = displayStatus(c);
    if (s in counts) counts[s] += c.qty;
  }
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
    bar.style.height = (70 * curve[key] / max) + 'px';
    b.append(el('strong', curve[key]), bar, el('span', key));
    b.setAttribute('aria-label', '法术力值 ' + key + '，' + curve[key] + ' 张');
    pressed(b, manaFilter === key);
    b.onclick = () => { manaFilter = manaFilter === key ? '' : key; drawCurve(); drawCards(); };
    return b;
  }));
}
function drawOverview() {
  const d = data.deck, s = data.stats;
  $('overview').hidden = false;
  $('deck-title').textContent = d.title;
  $('deck-id').textContent = d.deck_id;
  $('ownership-label').textContent = d.is_owner_deck ? '本人套牌' : '牌友套牌';
  $('byline').textContent = [d.author, d.colors, d.bracket, d.group_tag].filter(Boolean).join(' · ');
  $('commanders').replaceChildren(...data.cards.filter(c => c.role === 'commander').map(c => {
    const b = el('button', '主将 · ' + (c.zh_name || c.en_name)); b.onclick = () => openCard(c.en_name, false, c); return b;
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
          const target = picture || tile;
          if (target) {
            target.dataset.fallback = updated.image_url_en || '';
            if (!c.printing_image_url || failed.has(c.printing_image_url)) {
              target.querySelector('img.card-art')?.remove();
              target.dataset.src = target.dataset.fallback;
            }
          }
        }
        if (c.zh_name !== updated.zh_name) {
          renamed = true;
          if (tile) {
            const title = updated.zh_name || c.en_name;
            tile.querySelector('.card-name').textContent = title;
            tile.querySelector('.en').textContent = updated.zh_name ? c.en_name : '';
            if (picture) picture.querySelector('strong').textContent = title;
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
      if (renamed) { drawOverview(); if (data.tactics_guide) refreshTacticsCardLabels(); }
      else drawCurve();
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
  $('export-text').disabled = !data?.deck;
}
$('export-text').onclick = () => {
  if (!data?.deck) return;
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
  const unsupported = '当前环境不支持直接下载，请使用一键复制或大屏打开';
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
    $('export-status').textContent = '已开始下载 ' + filename + '（如未开始下载，请使用一键复制或大屏打开）';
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

async function selectDeck(id) {
  const seq = ++deckSeq;
  pendingBinderRefresh = false;
  clearTimeout(timer);
  if (modal.open) modal.close();
  if (exportModal.open) exportModal.close();
  const changed = id !== data?.deck.deck_id;
  if (changed) {
    releaseExportUrls();
    clearImages(); resetFilters(); data = null; syncExportButton();
    drawCards(); $('overview').hidden = true;
  }
  $('deck-select').value = id;
  syncWideLink(id);
  history.replaceState(null, '', '/decks?' + new URLSearchParams({ deck:id, ...(project && { project }) }));
  $('deck-status').textContent = '正在读取套牌…';
  try {
    const result = await api('deck', { id });
    if (seq !== deckSeq) return;
    if (!result.deck) throw Error('项目尚未建册');
    data = result; syncExportButton(); failed.clear();
    drawOverview(); drawTactics(changed); drawCards(); enrich(seq, result);
  } catch (e) { if (seq === deckSeq) $('deck-status').textContent = e.message; }
}
async function switchToDeck(deckId) {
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
    ++deckSeq; clearTimeout(timer); clearImages(); data = null; syncExportButton();
    if (exportModal.open) exportModal.close();
    releaseExportUrls();
    drawCards(); $('overview').hidden = true;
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
  syncSingleLink(name);
  if (!refresh) selectedSlot = slot || data?.cards.find(c => c.en_name === name);
  const seq = ++modalSeq;
  if (!modal.open) {
    refreshTokens.clear();
    navigation = visible.map(c => c.en_name);
    if (!navigation.includes(name)) navigation = [name];
    modal.showModal();
    abortGrid();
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
  if (modal.open || exportModal.open) return false;
  if (pendingBinderRefresh && data?.deck?.deck_id && !hiddenPage && !singleton?.isDormant() && !connection.offline && !connection.conflict) {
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

$('deck-select').onchange = () => { ++listSeq; void selectDeck($('deck-select').value); };
$('reload').onclick = () => {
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
  if (singleton?.isDormant()) return;
  if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || $('lightbox').open || exportModal.open ||
      e.target.closest('input,select,textarea')) return;
  if (modal.open) {
    const key = { ArrowLeft:'previous', ArrowRight:'next', f:'flip', F:'flip' }[e.key];
    if (key && !$(key).disabled && !$(key).hidden && (key !== 'flip' || card)) { e.preventDefault(); $(key).click(); }
  } else if (e.key === '/') { e.preventDefault(); $('search').focus(); }
});
function refreshSelectedDeck() {
  const deckId = data?.deck?.deck_id;
  if (!deckId || document.hidden || hiddenPage || singleton?.isDormant() || connection.offline || connection.conflict) return;
  if (modal.open || exportModal.open) pendingBinderRefresh = true;
  else void selectDeck(deckId);
}
function receiveEvent(event, payload) {
  if (singleton?.receive(event, payload)) return;
  if (event === 'binder_updated') refreshSelectedDeck();
  const focus = event === 'snapshot' ? payload.deck_focus : event === 'deck_focus' ? payload : null;
  const keepSelection = event === 'snapshot' && !hasSnapshot && initialDeck;
  if (event === 'snapshot') hasSnapshot = true;
  if (focus?.deck_id && focus.seq > lastFocusSeq) {
    lastFocusSeq = focus.seq;
    if (!keepSelection) void loadDecks(focus.deck_id);
  }
}
let copyFeedbackTimer;
function syncWideLink(deckId) {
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
  link.href = urls.decksUrl(deckId);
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

function start() {
  if (connection.conflict) return;
  syncWideLink(params('deck'));
  hiddenPage = false;
  void subscribe();
  if (!connection.offline) void loadDecks();
}
function onSuspend() {
  hiddenPage = true; pendingBinderRefresh = false; ++deckSeq; ++listSeq; ++modalSeq;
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
  kind: 'decks', scope: manual ? 'manual:' + (project || 'default') : (project || 'default'), onSuspend, onResume: start, reportPageState: connection.reportPageState,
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
function wireLink(link, kind, binderId) {
  window.MTGViewerSingleton?.wirePeerLink(link, kind, { project, controller: singleton,
    browserUrl: host.browserUrl || meta('viewer-browser-url'), binderId, inPlace: Boolean(host.inPlaceNav) });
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
syncExportButton();
start();
