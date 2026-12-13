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
const meta = name => document.querySelector('meta[name="' + name + '"]')?.content || '';
const project = params('project') || meta('viewer-project');
const connection = window.createViewerConnection({
  project, host, meta, inactive: () => hiddenPage || singleton?.isDormant(),
  interruptStream: () => eventController?.abort(),
  stop() { clearTimeout(timer); clearTimeout(reconnect); eventController?.abort(); },
  recover() {
    void loadDecks($('deck-select').value || params('deck'));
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

const categories = ['主将','生物','鹏洛客','结界','神器','瞬间与法术','战役','地牌'];
const buckets = ['0','1','2','3','4','5','6','7+'];
const bucket = c => c.cmc >= 7 ? '7+' : String(Math.floor(c.cmc));
const modal = $('card-modal');
let decks = [], data, visible = [], modeView = 'visual', gcOnly = false, manaFilter = '';
const selectedStatuses = new Set();
let deckSeq = 0, listSeq = 0, timer, eventController, reconnect, hiddenPage = false, pendingBinderRefresh = false;
let selected = '', card, vault, face = 0, artLang = 'en', mode = 'zh', modalSeq = 0;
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

function safeExternalLink(value, hostname) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password &&
        (!hostname || url.hostname === hostname)) return url.href;
  } catch {}
  return '';
}
function sourceLink(parent, value, combo) {
  const href = safeExternalLink(value, combo ? 'commanderspellbook.com' : undefined);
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
async function selectDeck(id) {
  const seq = ++deckSeq;
  pendingBinderRefresh = false;
  clearTimeout(timer);
  if (modal.open) modal.close();
  const changed = id !== data?.deck.deck_id;
  if (changed) {
    clearImages(); resetFilters(); data = null; drawCards(); $('overview').hidden = true;
  }
  $('deck-select').value = id;
  syncWideLink(id);
  history.replaceState(null, '', '/decks?' + new URLSearchParams({ deck:id, ...(project && { project }) }));
  $('deck-status').textContent = '正在读取套牌…';
  try {
    const result = await api('deck', { id });
    if (seq !== deckSeq) return;
    if (!result.deck) throw Error('项目尚未建册');
    data = result; failed.clear();
    drawOverview(); drawTactics(changed); drawCards(); enrich(seq, result);
  } catch (e) { if (seq === deckSeq) $('deck-status').textContent = e.message; }
}
async function switchToDeck(deckId) {
  const id = String(deckId);
  if (String(data?.deck?.deck_id ?? '') !== id) pendingBinderRefresh = false;
  modal.close();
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
    const id = wanted || decks[0]?.deck_id;
    if (id) return selectDeck(id);
    ++deckSeq; clearTimeout(timer); clearImages(); data = null; drawCards(); $('overview').hidden = true;
    $('deck-status').textContent = result.vault_initialized ? '项目中暂无套牌。' : '项目尚未建册。';
  } catch (e) { if (seq === listSeq) $('deck-status').textContent = e.message; }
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
  ++modalSeq; resetRulings(); void displayArt(null);
  if (pendingBinderRefresh && data?.deck?.deck_id && !hiddenPage && !singleton?.isDormant() && !connection.offline && !connection.conflict) {
    pendingBinderRefresh = false;
    void selectDeck(data.deck.deck_id);
    return;
  }
  pendingBinderRefresh = false;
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
  if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || $('lightbox').open ||
      e.target.closest('input,select,textarea')) return;
  if (modal.open) {
    const key = { ArrowLeft:'previous', ArrowRight:'next', f:'flip', F:'flip' }[e.key];
    if (key && !$(key).disabled && !$(key).hidden && (key !== 'flip' || card)) { e.preventDefault(); $(key).click(); }
  } else if (e.key === '/') { e.preventDefault(); $('search').focus(); }
});
async function subscribe() {
  if (host.skipSse || connection.conflict || hiddenPage || singleton?.isDormant()) return;
  const controller = eventController = new AbortController();
  try {
    const response = await request('/api/events', {}, null, controller.signal);
    if (!response.ok) throw Error('HTTP ' + response.status);
    if (!await connection.connected(controller.signal)) return;
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffer = '';
    while (!controller.signal.aborted) {
      const { done, value } = await connection.read(reader, controller.signal);
      if (done || controller.signal.aborted) break;
      buffer += decoder.decode(value, { stream:true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const lines = buffer.slice(0,end).split('\n');
        buffer = buffer.slice(end+2);
        if (lines.includes('event: binder_updated')) {
          if (data?.deck?.deck_id) {
            if (modal.open) pendingBinderRefresh = true;
            else void selectDeck(data.deck.deck_id);
          }
          continue;
        }
        if (!lines.includes('event: deck_focus')) continue;
        const dataLine = lines.find(line => line.startsWith('data:'));
        const focus = dataLine && JSON.parse(dataLine.slice(5));
        if (focus?.deck_id) void loadDecks(focus.deck_id);
      }
    }
  } catch { /* The manual deck selector remains available during reconnection. */ }
  finally {
    controller.abort();
    if (!connection.conflict && !hiddenPage && controller === eventController) reconnect = setTimeout(subscribe, 1500);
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
  clearTimeout(reconnect);
  eventController?.abort();
  syncWideLink(params('deck'));
  hiddenPage = false;
  void subscribe();
  if (!connection.offline) void loadDecks();
}
function onSuspend() {
  hiddenPage = true; pendingBinderRefresh = false; ++deckSeq; ++listSeq; ++modalSeq;
  clearRefreshes();
  clearTimeout(timer); clearTimeout(reconnect); eventController?.abort(); clearImages();
  if (modal.open) modal.close();
  if ($('lightbox').open) $('lightbox').close();
  void displayArt(null);
}
const singleton = window.MTGViewerSingleton?.createController({
  kind: 'decks', scope: project || 'default', onSuspend, onResume: start,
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
start();
