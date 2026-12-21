'use strict';

// Positions count physical cards. Operations count entries. Only materialize
// a boundary where a card actually leaves or interrupts a run of copies.
function planPocketChange(loc, rows, from, to, incoming) {
  const runs = rows.map(({entry_id,qty}) => ({entry_id,qty}));
  const ops = [];
  const split = (run,qty) => {
    const tmp_id = tempId('be');
    ops.push({op:'split_entry',entry_id:run.entry_id,tmp_id,qty});
    run.qty -= qty;
    return {entry_id:tmp_id,qty};
  };
  const take = run => run.qty === 1 ? run : split(run,1);
  const move = (run,dest) => ops.push({op:'move_entry',entry_id:run.entry_id,...dest});
  const locate = index => {
    for (const [i,run] of runs.entries()) {
      if (index < run.qty) return {i,offset:index};
      index -= run.qty;
    }
    return {i:runs.length,offset:0};
  };
  const ids = () => runs.map(r => r.entry_id);
  let next, original;
  if (from != null) {
    const {i} = locate(from);
    if (!incoming && to != null && i === locate(to).i) return [];
    const source = runs[i];
    next = take(source);
    if (source === next) runs.splice(i,1);
    if (incoming || to == null) move(next,pool);
    else {
      original = rows.map(row => row.entry_id);
      if (source !== next) original.splice(i+1,0,next.entry_id);
    }
  }
  if (incoming) next = take({...incoming});
  if (to != null) {
    let {i,offset} = locate(to);
    if (offset) {
      const run = runs[i], tail = split(run,run.qty-offset);
      runs.splice(++i,0,tail);
      if (original) original.splice(original.indexOf(run.entry_id)+1,0,tail.entry_id);
    }
    if (incoming) {
      move(next,loc);
      original = [...ids(),next.entry_id];
    }
    runs.splice(i,0,next);
    if (!same(ids(),original)) ops.push({op:'reorder_slot',...loc,entry_ids:ids()});
  }
  return ops;
}

// A quantity change can turn "move one" into "move the entire entry". Compare
// the virtual input (including earlier draft operations) before replaying.
function pocketInput(state,loc,incomingId,projectedPool) {
  const b = state.binders.find(b => b.binder_id === loc.binder_id);
  const incoming = incomingId && state.entries.find(e => e.entry_id === incomingId && (inSlot(e,pool) || projectedPool?.(e)));
  return {loc,shape:b && [b.page_rows,b.page_cols,b.pages],
    members:occupants(state.entries,loc).map(e => [e.entry_id,e.qty]),
    incomingId,stock:incoming?.qty};
}

function pocketLabel(loc) {
  const cols = binderBy(loc.binder_id)?.page_cols;
  const n = loc.pocket-1;
  const cell = cols ? String.fromCharCode(65+Math.floor(n/cols))+(1+n%cols) : '#'+loc.pocket;
  return 'P'+String(loc.page).padStart(2,'0')+' · '+cell;
}

function physicalCopies(rows) {
  return rows.flatMap(row => Array.from({length:row.qty},(_,i) => ({...row,copy:i+1})));
}

function createBinderPockets() {
  const dialog = $('slot-modal'), grid = $('tray-grid'), entries = $('slot-entries');
  const warehouse = $('warehouse'), stock = $('stock-grid'), picker = $('stock-search');
  const motion = createPocketMotion(dialog);
  const drag = pocketDrag(dialog,grid,(from,to) => change(from,to),() => canEdit() && warehouse.hidden);
  const cells = new Map();
  const key = l => l.binder_id+'/'+l.page+'/'+l.pocket;
  let loc, base, source, rows, copies, pending, chosen, opener, highlighted;
  const message = text => { $('pocket-message').textContent = text; };
  const zoom = (cards,i) => previewEntry(cards[i],cards);
  const current = () => cells.get(key(loc));
  function focus(slot) {
    const node = cells.get(slot);
    (node?.querySelector('.add-empty') || node)?.focus({preventScroll:true});
  }
  function cell(at,items,peek) {
    const count = sum(items), label = pocketLabel(at), cover = items[0];
    const dirty = items.some(item => item.dirty) ||
      draft.items.some(i => i.pocket ? inSlot(i.pocket.loc,at) : i.originalEntry && inSlot(i.originalEntry,at));
    const node = el('article','','pocket'+(cover ? count > 1 ? ' stacked' : '' : ' empty')+
      (hasFilters() ? items.some(matches) ? ' is-hit' : ' dim' : '')+(dirty ? ' dirty' : ''));
    cells.set(key(at),node);
    node.dataset.slot = key(at); node.dataset.count = count;
    node.setAttribute('aria-label',label+'，'+(cover ? labelOf(cover)+'，共 '+count+' 张' : '空位'));
    node.append(el('span',label.split(' · ')[1],'coordinate'));
    if (dirty) node.append(el('span','草稿','dirty-label'));
    const highlight = () => {
      if (highlighted === node) return;
      if (highlighted) highlighted.classList.remove('armed');
      highlighted = node;
      peek.replaceChildren(el('strong',label));
      if (!cover) peek.append(el('p','空位 · 从牌仓加牌或新录入'));
      else {
        const cost = el('div','','mana-cost');
        manaSymbols.renderManaCost(cost,cover.mana_cost || '');
        peek.append(picture(cover,null),el('b',labelOf(cover)),cost,el('small',printOf(cover)),el('p',count+' 张 · '+items.length+' 条'));
        if (cover.tags?.length) {
          const tagWrap = el('div','','bar tag-bar');
          window.MTGTags?.renderTagBadges(tagWrap,cover.tags,{el});
          peek.append(tagWrap);
        }
      }
      pruneImages();
    };
    node.onpointerenter = highlight;
    node.addEventListener('focusin',highlight);
    node.highlight = highlight;
    if (!cover) {
      const add = editButton('＋ 加牌',() => open(at,true));
      add.className = 'add-empty'; add.setAttribute('aria-label',label+'，向此格加牌');
      node.append(add);
      return node;
    }
    node.tabIndex = 0;
    node.dataset.cover = cover.entry_id;
    node.setAttribute('aria-keyshortcuts','Enter Space');
    const expand = () => open(at), magnify = () => zoom(physicalCopies(items),0);
    const quick = el('div','','quick'), qty = button('×'+count,expand,'quantity');
    qty.setAttribute('aria-label',label+'，展开 '+count+' 张，含 '+items.length+' 条');
    quick.append(button('展开',expand,'expand'),button('放大',magnify,'magnify'));
    node.append(picture(cover,null),quick,qty);
    node.onclick = e => {
      if (e.target.closest('button')) return;
      highlight(); node.classList.add('armed'); node.focus({preventScroll:true});
    };
    node.onkeydown = e => {
      if (e.key === 'Escape') { node.classList.remove('armed'); node.blur(); }
      if (e.target !== node || !['Enter',' '].includes(e.key)) return;
      e.preventDefault();
      if (!e.repeat) (e.key === 'Enter' ? expand : magnify)();
    };
    return node;
  }
  function syncHome() {
    const node = loc && current() || cells.values().next().value;
    node?.highlight();
  }
  function open(at,add = false) {
    loc = at; pageNumber = at.page;
    base = captureServerBase();
    entries.hidden = true;
    $('edit-stack').setAttribute('aria-expanded','false');
    const origin = current().querySelector('.picture')?.getBoundingClientRect();
    refresh();
    dialog.showModal();
    $('slot-heading').focus({preventScroll:true});
    grid.parentNode.scrollTop = 0;
    if (add) pickStock(null);
    else motion.open(origin,grid);
  }
  function dismiss() {
    if (drag.cancel()) return;
    if (!warehouse.hidden) return cancelPick();
    motion.stop();
    const gather = motion.gather(current()?.querySelector('.picture'),grid);
    dialog.close();
    focus(key(loc));
    gather?.();
  }
  function suspend() {
    drag.cancel(); motion.stop();
    if (dialog.open) dialog.close();
  }
  dialog.addEventListener('cancel',e => { e.preventDefault(); dismiss(); });
  dialog.addEventListener('close',() => {
    if (dialog.open) return;
    drag.cancel();
    warehouse.hidden = true; dialog.classList.remove('picking');
    dialog.querySelector('.tray-pane').inert = false;
    stock.replaceChildren(); grid.replaceChildren(); entries.replaceChildren();
    pending = chosen = opener = rows = copies = source = base = null;
    pruneImages();
  });
  let backdrop;
  const outside = e => {
    const r = dialog.getBoundingClientRect();
    return e.target === dialog && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
  };
  dialog.addEventListener('pointerdown',e => { backdrop = outside(e); });
  dialog.addEventListener('click',e => {
    if (backdrop && outside(e)) dismiss();
    backdrop = false;
  });
  $('slot-close').onclick = dismiss;
  $('edit-stack').onclick = () => {
    entries.hidden = !entries.hidden;
    $('edit-stack').setAttribute('aria-expanded',String(!entries.hidden));
  };
  $('slot-add').onclick = () => openEntry(null,loc,base);
  $('pocket-add').onclick = () => pickStock(null);
  $('slot-undo').onclick = () => {
    if (!canUndo()) return;
    undoDraft(); refresh(); message('已撤销上一步');
  };
  function canUndo() {
    const last = draft.items.at(-1);
    if (!last || !canEdit()) return false;
    const first = actionItems(last)[0];
    return first.pocket ? inSlot(first.pocket.loc,loc) :
      inSlot(first.op,loc) || rows.some(row => row.entry_id === first.op.entry_id);
  }
  function editRow(row,i) {
    const item = el('li',labelOf(row)+' · '+printOf(row)+' ×'+row.qty);
    const actions = el('div','','bar');
    for (const [label,delta] of [['↑',-1],['↓',1]]) {
      const other = i+delta, arrow = editButton(label,() => {
        const ids = rows.map(e => e.entry_id); [ids[i],ids[other]] = [ids[other],ids[i]];
        stage([{op:'reorder_slot',...loc,entry_ids:ids}],null,base); refresh();
        entries.children[other].querySelector('button:not(:disabled)')?.focus();
      });
      arrow.disabled ||= !rows[other]; actions.append(arrow);
    }
    actions.append(editButton('编辑',() => openEntry(row,null,base)),editButton('移走',() => openEntry(row,pool,base)));
    item.append(actions);
    if (row.tags?.length) {
      const tagWrap = el('div','','bar tag-bar');
      window.MTGTags?.renderTagBadges(tagWrap,row.tags,{el});
      item.append(tagWrap);
    }
    return item;
  }
  function tray(card,i) {
    const node = el('article','','tray'), head = el('div','','tray-head'), controls = el('div','','tray-actions');
    node.dataset.rank = i+1; node.dataset.entry = card.entry_id;
    const name = card.zh_name || card.en_name;
    const rank = editButton(i ? '#'+(i+1)+(canEdit() ? ' · 设为封面' : '') : '★ #1 封面',() => change(i,0));
    rank.className = 'rank'; rank.disabled ||= !i;
    const handle = el('span','⠿','handle');
    handle.title = '拖动调序，或在牌面按 Alt + 左右方向键';
    head.append(rank,handle);
    const art = picture(card,() => zoom(copies,i));
    art.classList.add('tray-art');
    art.setAttribute('aria-keyshortcuts','Alt+ArrowLeft Alt+ArrowRight');
    const title = el('div',name+(card.qty > 1 ? ' · 第 '+card.copy+' 张' : ''),'tray-name');
    title.title = [labelOf(card),printOf(card),...(card.tags || [])].filter(Boolean).join(' · ');
    node.append(head,art,title);
    if (card.tags?.length) {
      const tagWrap = el('div','','bar tag-bar tray-tags');
      window.MTGTags?.renderTagBadges(tagWrap,card.tags,{el});
      node.append(tagWrap);
    }
    if (canEdit()) {
      for (const [label,delta] of [['←',-1],['→',1]]) {
        const move = editButton(label,() => change(i,i+delta));
        move.disabled = !copies[i+delta];
        move.setAttribute('aria-label',delta > 0 ? '后移' : '前移');
        controls.append(move);
      }
      const replace = editButton('替换',() => pickStock(i));
      replace.className = 'replace';
      const remove = editButton('移除',() => change(i,null));
      remove.className = 'remove'; remove.title = '移回未入册牌仓';
      controls.append(replace,remove); node.append(controls);
      node.onkeydown = e => {
        if (!e.altKey || !['ArrowLeft','ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        const to = i+(e.key === 'ArrowRight' ? 1 : -1);
        if (copies[to]) change(i,to);
      };
    }
    return node;
  }
  function refresh() {
    motion.stop(); drag.cancel();
    source = model;
    rows = occupants(source.entries,loc);
    copies = physicalCopies(rows);
    $('slot-heading').textContent = pocketLabel(loc)+' · '+copies.length+' 张';
    $('pocket-add').hidden = $('slot-add').hidden = $('slot-undo').hidden = $('edit-stack').hidden = !canEdit();
    $('slot-undo').disabled = !canUndo();
    $('edit-stack').disabled = !rows.length;
    entries.replaceChildren(...rows.map(editRow));
    grid.replaceChildren(...copies.map(tray));
    if (!rows.length) grid.append(el('p','空格 · 从未入册牌仓加牌，或新录入牌张。','empty-work'));
    message(!canEdit() ? '只读 · 点牌面放大' : '点牌面放大，拖动或长按调序。移除只回仓。');
    pruneImages();
  }
  function change(from,to,incoming) {
    if (!canEdit()) return;
    const ops = planPocketChange(loc,rows,from,to,incoming);
    if (!ops.length) return;
    const transfer = incoming && from != null && motion.capture(grid.children[from],chosen.node);
    const input = pocketInput(source,loc,incoming?.entry_id);
    if (incoming) cancelPick();
    stage(ops,null,base,input);
    refresh();
    const target = grid.children[to ?? Math.min(from,copies.length-1)];
    const art = target?.querySelector('.tray-art');
    (art || $('pocket-add')).focus({preventScroll:true});
    target?.scrollIntoView({block:'nearest'});
    if (transfer) motion.swap(transfer,art);
    else target?.classList.add('gleam');
    message(to == null ? '已移回未入册牌仓' : incoming ? from == null ? '已加入此格' : '已替换，原牌已回仓' :
      to === 0 ? '已设为封面' : '已移至第 '+(to+1)+' 位');
  }
  function candidates() {
    chosen = null; $('confirm-pick').disabled = true;
    const tokens = picker.value.trim().toLowerCase().split(/\s+/);
    const available = occupants(source.entries,pool).filter(row => {
      const fields = [labelOf(row),printOf(row),row.note || '',...(row.tags || [])].map(s => s.toLowerCase());
      return tokens.every(t => tokenMatch(t,fields));
    });
    $('pick-status').textContent = available.length ? '请选择一张' : '没有匹配的散牌';
    stock.replaceChildren();
    for (const row of available) {
      const node = button('',() => {
        if (chosen) pressed(chosen.node,false);
        chosen = {row,node}; pressed(node,true);
        $('confirm-pick').disabled = false;
        $('pick-status').textContent = (row.zh_name || row.en_name)+' ×1';
      },'candidate');
      node.dataset.entry = row.entry_id; pressed(node,false);
      node.append(picture(row,null),el('b',row.zh_name || row.en_name),el('small',printOf(row)+' ×'+row.qty));
      if (row.tags?.length) {
        const tagWrap = el('div','','bar tag-bar');
        window.MTGTags?.renderTagBadges(tagWrap,row.tags,{el});
        node.append(tagWrap);
      }
      node.title = [labelOf(row),printOf(row),row.note,...(row.tags || [])].filter(Boolean).join(' · ');
      stock.append(node);
    }
    stock.scrollTop = 0; pruneImages();
  }
  function pickStock(index) {
    if (!canEdit()) return;
    pending = index; opener = document.activeElement;
    $('pick-intent').textContent = index == null ? '选一张加入 '+pocketLabel(loc) :
      '替换第 '+(index+1)+' 张 '+labelOf(copies[index])+'，原牌回仓';
    $('pick-new').hidden = index != null;
    $('confirm-pick').textContent = index == null ? '确认加牌' : '确认替换';
    warehouse.hidden = false; dialog.classList.add('picking');
    dialog.querySelector('.tray-pane').inert = true;
    picker.value = ''; candidates();
    picker.focus({preventScroll:true});
    if (index != null) {
      const target = grid.children[index];
      target.classList.add('pending'); target.scrollIntoView({block:'nearest'});
    }
  }
  function cancelPick() {
    if (pending != null) grid.children[pending]?.classList.remove('pending');
    warehouse.hidden = true; dialog.classList.remove('picking');
    dialog.querySelector('.tray-pane').inert = false;
    stock.replaceChildren(); chosen = null;
    opener?.focus({preventScroll:true});
    pruneImages();
  }
  $('cancel-pick').onclick = cancelPick;
  $('pick-new').onclick = () => { cancelPick(); openEntry(null,loc,base); };
  picker.oninput = candidates;
  $('confirm-pick').onclick = () => {
    if (chosen) change(pending,pending ?? copies.length,chosen.row);
  };
  return {cell,focus,syncHome,suspend,refresh,busy:motion.busy,flightFor:motion.flightFor,
    reset() { cells.clear(); highlighted = null; }};
}
