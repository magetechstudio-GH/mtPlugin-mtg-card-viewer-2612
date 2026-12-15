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

const editModal = $('slot-edit-modal'), swapModal = $('swap-modal');
const canEditDeck = () => !manualReadOnly && Boolean(data?.deck?.is_owner_deck) &&
  !data?.migration_required && Boolean(data?.deck_edit_revision);
let previewSeq = 0, frozenPreview = null, deckSaving = false;
let pendingFocusDeckId = '', editBlock = '', slotCatalog = [], catalogSeq = 0;
function isDeckEditBusy() { return Boolean(editModal?.open || swapModal?.open || deckSaving); }
function syncEditVisibility() {
  singleton?.busyChanged();
  connection.updateStreamVisibility();
}

function syncDeckAccess() {
  const banner = $('readonly-mode-banner');
  banner.textContent = manualReadOnly ? '独立面板当前为只读模式，仅支持查看'
    : data?.migration_required ? '当前牌册数据库为旧版 Schema，请在终端执行迁移后再编辑' : '';
  banner.hidden = !banner.textContent;
  $('open-swap').hidden = $('open-swap').disabled = !canEditDeck();
  $('edit-slot').hidden = !canEditDeck() || !selectedSlot;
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
  $('edit-slot').disabled = $('slot-fields').disabled = $('slot-dismiss').disabled = deckSaving;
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
function showPreview({ payload, summary, warnings }) {
  const swap = payload.op === 'swap';
  const result = $(swap ? 'swap-summary' : 'slot-summary');
  const line = (text, warning = false) => result.append(el('p', text, warning ? 'slot-warning' : ''));
  const arrive = payload.op === 'transit_arrive';
  result.replaceChildren(el('h3', arrive ? '到货预演 · 转为正版' : '变更预演'));
  if (swap) {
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
  result.scrollIntoView?.({ block:'nearest' });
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
    $('slot-refresh').hidden = code === 'VIEWER_TOKEN_INVALID';
    $('slot-reload').hidden = code !== 'VIEWER_TOKEN_INVALID';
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
  syncEditVisibility();
  flushSlotEvents();
};

// Keep both sides independent so the same card can be released and acquired in one transaction.
const swapOutgoing = new Map(), swapIncoming = new Map();
let swapPreviewSeq = 0, frozenSwapPreview = null, swapSearchSeq = 0, swapSearchTimer;
let swapRefreshing = false;
const swapKey = name => name.normalize('NFC').trim().replace(/\s+/gu, ' ').split(/\/\/| \/ /)[0].trim().toLowerCase();
const swapLabel = card => [card.zh_name, card.en_name].filter(Boolean).join(' · ');
const mainSlots = () => data.cards.filter(c => c.role === 'main');
const sumQty = rows => rows.reduce((sum, row) => sum + row.qty, 0);

function syncSwapControls() {
  const total = rows => [...rows.values()].reduce((sum, row) => sum + Number(row.qty.value), 0);
  const out = total(swapOutgoing), into = total(swapIncoming);
  $('swap-balance').textContent = '换出 ' + out + ' 张 / 换入 ' + into + ' 张';
  $('swap-gap').textContent = out !== into ? '差 ' + Math.abs(out - into) + ' 张，换出与换入总张数必须相等'
    : !out ? '请添加换出和换入的牌' : '';
  const reason = [...swapOutgoing.values()].some(row =>
    row.card.physical_status === 'genuine' && row.dest.value === 'remove');
  $('swap-reason').required = reason;
  $('swap-reason-row').hidden = !reason;
  const busy = deckSaving || swapRefreshing;
  const blocked = busy || Boolean(editBlock) || !canEditDeck() || connection.conflict;
  $('swap-fields').disabled = $('swap-dismiss').disabled = $('swap-refresh').disabled = busy;
  $('swap-preview').disabled = blocked || !(out > 0 && out === into);
  $('swap-confirm').disabled = blocked || !frozenSwapPreview;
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
  if (!editBlock) $('swap-feedback').textContent = '';
  syncSwapControls();
}
function swapPickers() {
  const slots = mainSlots();
  for (const [id, label, rows] of [['swap-out','选择要换出的主牌',swapOutgoing],['swap-in','从当前主牌快速添加',swapIncoming]]) {
    slotOptions(id, [['', label], ...slots.filter(c => !rows.has(swapKey(c.en_name)))
      .map(c => [c.en_name, swapLabel(c) + ' ×' + c.qty])]);
  }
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
  remove.onclick = () => {
    rows.delete(key);
    box.remove();
    swapPickers();
    invalidateSwapPreview();
  };
  const title = el('strong', swapLabel(card));
  header.append(title, remove);
  box.append(header);
  $(container).append(box);
  const row = { card, box, title };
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
  if (!slot) {
    row.missing = true;
    row.title.textContent = swapLabel(row.card) + ' · 已不在主牌中，请删除';
    return;
  }
  row.missing = false;
  const status = slot.physical_status;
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
  if (swapOutgoing.has(swapKey(card.en_name))) return;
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
function loadSwapStock(row) {
  const seq = ++row.stockSeq, query = { name:row.card.en_name };
  const current = () => seq === row.stockSeq && swapIncoming.get(swapKey(query.name)) === row;
  row.stock.textContent = '正在读取库存…';
  row.available = undefined;
  updateIncoming(row);
  row.printStatus.textContent = '正在读取版本…';
  let stock = {}, catalog = [];
  void api('stock', query).then(async result => {
    if (!current()) return;
    if (result?.found === false && query.name.includes(' // ')) {
      result = await api('stock', { name:query.name.split(' // ')[0].trim() });
      if (!current()) return;
    }
    if (result.error) throw Error(result.error);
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
  clearSwapSearch();
  if (swapIncoming.has(swapKey(card.en_name))) {
    $('swap-feedback').textContent = '该牌已在换入清单中，请直接调整张数';
    return;
  }
  const row = swapRow(card, swapIncoming, 'swap-incoming');
  row.stockSeq = 0;
  row.stock = el('div', '', 'slot-wide');
  row.shortage = el('p', '', 'slot-wide slot-warning');
  row.box.append(row.stock, row.shortage);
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
  swapPickers();
  invalidateSwapPreview();
}
function clearSwapSearch() {
  ++swapSearchSeq;
  clearTimeout(swapSearchTimer);
  $('swap-search').value = '';
  $('swap-results').replaceChildren();
}
$('swap-search').oninput = () => {
  const seq = ++swapSearchSeq, q = $('swap-search').value.trim(), results = $('swap-results');
  clearTimeout(swapSearchTimer);
  results.replaceChildren();
  invalidateSwapPreview();
  if (!q) return;
  swapSearchTimer = setTimeout(async () => {
    if (seq !== swapSearchSeq) return;
    try {
      const res = await api('search', {q});
      if (seq !== swapSearchSeq) return;
      for (const card of res.results) {
        const button = el('button', swapLabel(card));
        button.type = 'button';
        button.onclick = () => addIncoming(card);
        results.append(button);
      }
      if (!res.results.length) results.textContent = '未找到此牌，请核对牌名';
    } catch (error) { if (seq === swapSearchSeq) results.textContent = error.message; }
  }, 200);
};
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
      const row = swapIncoming.get(swapKey(name));
      if (!row) continue;
      row.categoryRow.hidden = false;
      first ||= row.category;
    }
    first?.focus();
    message = '请补选新牌类别后重新预演 · ' + details.cards.join('、');
  } else if (code === 'AMBIGUOUS_PRINTING' && details?.en_name) {
    const key = swapKey(details.en_name);
    if (details.side === 'source') {
      swapIncoming.get(key)?.printing.focus();
      message = details.en_name + ' 的来源包含多个印次，请指定换入版本';
    } else {
      const row = swapOutgoing.get(key);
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
$('swap-preview').onclick = async () => {
  if (!swapModal.open || $('swap-preview').disabled) return;
  const seq = ++swapPreviewSeq;
  clearSwapPreview();
  try {
    const payload = swapPayload();
    $('swap-feedback').textContent = '正在预演…';
    const res = await api('decks/apply', {}, { ...payload, dry_run:true });
    if (seq !== swapPreviewSeq || !swapModal.open) return;
    frozenSwapPreview = { payload:res.normalized_payload, expected_revision:payload.expected_revision };
    showPreview({ ...frozenSwapPreview, summary:res.summary, warnings:res.warnings || [] });
    $('swap-feedback').textContent = '';
    syncSwapControls();
  } catch (error) { if (seq === swapPreviewSeq && swapModal.open) swapError(error); }
};
$('swap-confirm').onclick = async () => {
  if (!swapModal.open || !frozenSwapPreview || $('swap-confirm').disabled || deckSaving) return;
  const { payload, expected_revision } = frozenSwapPreview;
  const seq = swapPreviewSeq;
  let failure;
  setDeckSaving(true);
  $('swap-feedback').textContent = '正在写入…';
  try {
    await api('decks/apply', {}, { ...payload, expected_revision, dry_run:false, skip_enrich:true });
    if (seq !== swapPreviewSeq) return;
    swapModal.close();
    await refreshOpenSlot(true);
  } catch (error) {
    if (seq === swapPreviewSeq) failure = error;
  } finally {
    setDeckSaving(false);
    if (failure) swapError(failure);
    flushSlotEvents();
  }
};
$('swap-refresh').onclick = async () => {
  if (swapRefreshing || deckSaving || !swapModal.open) return;
  swapRefreshing = true;
  invalidateSwapPreview();
  const seq = ++deckSeq;
  pendingBinderRefresh = false;
  clearTimeout(timer);
  $('swap-feedback').textContent = '正在刷新…';
  try {
    const result = await api('deck', { id:data.deck.deck_id });
    if (seq !== deckSeq || !swapModal.open) return;
    if (!result.deck) throw Error('项目尚未建册');
    applyDeck(result, seq, false);
    if (!canEditDeck()) {
      swapModal.close();
      $('deck-status').textContent = '该套牌已不可编辑';
      return;
    }
    const slots = mainSlots();
    for (const row of swapOutgoing.values()) setOutgoingSlot(row, slots.find(c => c.en_name === row.card.en_name));
    for (const row of swapIncoming.values()) loadSwapStock(row);
    swapPickers();
    $('swap-feedback').textContent = '已刷新最新数据，请核对换牌清单后重新预演';
  } catch (error) {
    if (seq === deckSeq) swapError(error);
  } finally {
    if (seq === deckSeq) {
      swapRefreshing = false;
      syncSwapControls();
    }
  }
};
$('open-swap').onclick = () => {
  if (!canEditDeck() || isDeckEditBusy()) return;
  $('swap-deck').textContent = data.deck.title;
  $('swap-reason').value = '';
  $('swap-feedback').textContent = editBlock ? '请先刷新并核对最新数据' : '';
  swapPickers();
  invalidateSwapPreview();
  swapModal.showModal();
  syncEditVisibility();
};
$('swap-reload').onclick = $('slot-reload').onclick;
$('swap-dismiss').onclick = () => { if (!deckSaving && !swapRefreshing) swapModal.close(); };
swapModal.oncancel = event => { if (deckSaving || swapRefreshing) event.preventDefault(); };
swapModal.onclose = () => {
  if (swapModal.open) return;
  swapRefreshing = false;
  clearSwapSearch();
  swapOutgoing.clear();
  swapIncoming.clear();
  $('swap-outgoing').replaceChildren();
  $('swap-incoming').replaceChildren();
  invalidateSwapPreview();
  syncEditVisibility();
  flushSlotEvents();
};

function flushSlotEvents() {
  if (hiddenPage || isDeckEditBusy() || singleton?.isDormant() || connection.conflict || connection.offline) return;
  if (pendingFocusDeckId) {
    const id = pendingFocusDeckId;
    pendingFocusDeckId = '';
    void loadDecks(id);
  } else if (pendingBinderRefresh) {
    if (modal.open) void refreshOpenSlot(false);
    else flushPendingBinderRefresh();
  }
}

function applyDeck(result, seq, changed) {
  data = result;
  editBlock = '';
  $('slot-refresh').hidden = $('slot-reload').hidden = true;
  syncDeckAccess();
  syncExportButton();
  failed.clear();
  drawOverview(); drawTactics(changed); drawCards(); enrich(seq, result);
}
// Keep the underlying card dialog open and match the exact role, even if a filter now hides the slot.
async function refreshOpenSlot(saved) {
  const seq = ++deckSeq, editing = editModal.open;
  pendingBinderRefresh = false;
  clearTimeout(timer);
  try {
    const result = await api('deck', { id:data.deck.deck_id });
    if (seq !== deckSeq || (editing && !editModal.open)) return;
    if (!editing && (editModal.open || swapModal.open)) { pendingBinderRefresh = true; return; }
    const previous = selectedSlot;
    if (!result.deck) throw Error('项目尚未建册');
    applyDeck(result, seq, false);
    if (modal.open) {
      selectedSlot = data.cards.find(c => c.en_name === selected && c.role === previous?.role);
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
      }
      void openCard(selected, true);
    }
    if (saved) $('deck-status').textContent = '套牌已更新（如需更新战术指导请交由 Agent 同步）';
  } catch (error) {
    if (seq !== deckSeq) return;
    if (editModal.open) slotError(error);
    else {
      $('deck-status').textContent = (saved ? '已写入，刷新失败 · ' : '') + error.message;
      if (saved) $('edit-slot').hidden = true;
    }
  }
}

async function selectDeck(id) {
  if (isDeckEditBusy()) { pendingFocusDeckId = id; return; }
  const seq = ++deckSeq;
  pendingBinderRefresh = false;
  clearTimeout(timer);
  if (modal.open) modal.close();
  if (exportModal.open) exportModal.close();
  const changed = id !== data?.deck.deck_id;
  if (changed) {
    releaseExportUrls();
    clearImages(); resetFilters(); data = null; syncExportButton(); syncDeckAccess();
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
    if (isDeckEditBusy()) { pendingBinderRefresh = true; return; }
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

function syncSingleLink(cardName) {
  const link = $('open-single');
  if (typeof window.MTGViewerSingleton?.wireCardLink === 'function') {
    window.MTGViewerSingleton.wireCardLink(link, cardName, {
      ...navigationGuard, project, controller: singleton, browserUrl: host.browserUrl || meta('viewer-browser-url'),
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
  if (singleton?.isDormant() || isDeckEditBusy()) return;
  if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || $('lightbox').open || exportModal.open ||
      e.target.closest('input,select,textarea')) return;
  if (modal.open) {
    const key = { ArrowLeft:'previous', ArrowRight:'next', f:'flip', F:'flip' }[e.key];
    if (key && !$(key).disabled && !$(key).hidden && (key !== 'flip' || card)) { e.preventDefault(); $(key).click(); }
  } else if (e.key === '/') { e.preventDefault(); $('search').focus(); }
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
  detail.hideKeywordTooltip?.();
  hiddenPage = true; pendingBinderRefresh = false; pendingFocusDeckId = '';
  ++deckSeq; ++listSeq; ++modalSeq;
  invalidatePreview();
  if (editModal.open) editModal.close();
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
const navigationGuard = {
  canNavigateSameWindow: () => !isDeckEditBusy(),
  onSameWindowBlocked() {
    const message = swapModal.open ? '请先完成或关闭换牌弹窗，再切换页面' : '请先完成或关闭当前槽位调整弹窗，再切换页面';
    if (swapModal.open) $('swap-feedback').textContent = message;
    $('deck-status').textContent = message;
    if (editModal.open) $('slot-feedback').textContent = message;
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
syncDeckAccess();
syncExportButton();
start();
