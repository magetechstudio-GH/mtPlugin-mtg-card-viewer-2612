import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultClient } from '../../plugins/mtg-card-viewer/core/vault_client.mjs';
import { CacheStore } from '../../plugins/mtg-card-viewer/core/cache_store.mjs';
import { createApi } from '../../plugins/mtg-card-viewer/core/api_handlers.mjs';
import { startHttp } from '../../plugins/mtg-card-viewer/server/http_server.mjs';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { domNode, textNode } from './viewer_dom.mjs';
import { validateBatch } from '../../plugins/mtg-card-viewer/core/binder_payload.mjs';

const asset = name => readFileSync(new URL('../../plugins/mtg-card-viewer/core/public/' + name,import.meta.url),'utf8');
const html = asset('binders.html'), script = asset('binders.js');
const wait = () => new Promise(resolve => setImmediate(resolve));
const storageKey = 'mtg-binder-draft:p';
const bid = 'bd_12', token = 'panel-token';
const binder = {binder_id:bid,name:'主卡本',page_rows:2,page_cols:2,pages:5,notes:'',sort_order:0};
const makeEntry = (id,en_name,qty,other = {}) => ({
  entry_id:'be_'+id,en_name,qty,zh_name:'',page:1,pocket:1,binder_id:bid,slot_order:0,
  set_code:null,collector_number:null,lang:'',finish:'',note:'',mana_cost:'{1}',cmc:1,
  type_line:'Artifact',color_identity:'',...other
});
const entries = [
  makeEntry('aa','Island Sanctuary',2,{zh_name:'海岛圣域',type_line:'Basic Land — Island',color_identity:'U',cmc:0,qty_at_least:1}),
  makeEntry('ab','Sol Ring',1,{zh_name:'阳光戒指',slot_order:1,set_code:'cmm',collector_number:'410',lang:'zhs',finish:'foil',note:'A relic',printing_image_url:'/api/image?set=cmm',image_url_en:'/api/image?id=en',image_url_zh:'/api/image?id=zh'}),
  makeEntry('ac','Front // Back',3,{is_mdfc:1,mana_cost:'{1}{R} // {6}{G}',cmc:2,color_identity:'RG',type_line:'Sorcery',page:3,pocket:2,is_game_changer:1}),
  makeEntry('ad','Sol Ring',2,{color_identity:'C',binder_id:null,page:null,pocket:null})
];
const snapshot = () => ({state_revision:'a'.repeat(64),binders:[structuredClone(binder)],entries:structuredClone(entries)});
const allNodes = node => [node,...node.children.flatMap(allNodes)];
function element(tag) {
  const node = domNode(tag);
  const query = node.querySelector.bind(node), append = node.append.bind(node);
  const classes = () => new Set((node.className || '').split(' ').filter(Boolean));
  const matches = (el,q) => q.split(',').some(sel => sel.startsWith('.') ? el.className?.split(' ').includes(sel.slice(1)) : el.tag === sel);
  const events = new Map();
  return Object.assign(node, {value:'',attrs:{},style:{setProperty(k,v) { this[k] = v; }},hidden:false,disabled:false,scrollTop:0,scrollLeft:0,
    classList:{
      add(...names) { node.className = [...new Set([...classes(),...names])].join(' '); },
      remove(...names) { node.className = [...classes()].filter(c => !names.includes(c)).join(' '); },
      contains(name) { return classes().has(name); }
    },
    append(...items) { for (const item of items) item.parentNode = this; append(...items); },
    closest(q) { return matches(this,q) ? this : this.parentNode?.closest(q); },
    querySelectorAll(q) { return allNodes(this).slice(1).filter(el => matches(el,q)); },
    setPointerCapture(id) { this.pointer = id; }, hasPointerCapture(id) { return this.pointer === id; },
    releasePointerCapture() { delete this.pointer; },
    cloneNode() { return Object.assign(element(tag),{className:this.className}); },
    scrollIntoView(){}, getBoundingClientRect() { return this.rect || {left:0,top:0,width:0,height:0}; },
    setAttribute(k,v) { this.attrs[k] = v; }, removeAttribute(k) { delete this[k]; },
    addEventListener(k,fn) {
      if (!events.has(k)) events.set(k,[]);
      events.get(k).push(fn);
      this['on'+k] = e => { for (const handle of events.get(k)) handle(e); };
    }, focus() { this.focused = true; },
    click() { if (!this.disabled) return this.onclick?.({button:0,preventDefault(){}}); },
    showModal() { this.open = true; }, close() { this.open = false; this.onclose?.(); },
    querySelector(q) { return q === '[data-close]' ? allNodes(this).slice(1).find(n => n.dataset.close) : query(q); }
  });
}
const reply = (data,status = 200) => ({ok:status < 400,status,json:async () => structuredClone(data)});
async function panel({state = snapshot(),narrow = false,storage = new Map(),id = bid,response,binderServer,readDetail,cardDetail,cardResponse,cardVault = {found:false},rulingsResponse = assert.fail,health = assert.fail,skipSse = true,framed = false,historyState,viewerPageResponse} = {}) {
  const nodes = new Map();
  for (const [tagMarkup, tag, id] of html.matchAll(/<(\w+)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const node = element(tag);
    node.hidden = /\bhidden\b/.test(tagMarkup);
    nodes.set(id, node);
  }
  const get = id => { assert.ok(nodes.has(id),'unknown HTML id '+id); return nodes.get(id); };
  const pane = element('section'), wrap = element('div');
  pane.className = 'tray-pane'; wrap.className = 'grid-wrap';
  get('slot-modal').append(pane,get('warehouse')); wrap.append(get('tray-grid'));
  pane.append(wrap,get('slot-entries'));
  const modalClose = [...html.matchAll(/data-close="([^"]+)"/g)].map(([,id]) => {
    const b = element('button'); b.dataset.close = id; get(id).append(b); return b;
  });
  const modes = ['zh','en'].map(mode => Object.assign(element('button'),{dataset:{mode}}));
  const docNodes = new Map(['main','header.toolbar','.info-pane'].map(k => [k,element('div')]));
  const timers = [], listeners = new Map(), peers = [], requests = [], observed = new Set(), imageSignals = [];
  let owner, controller, observe, eventController;
  const window = {__MTG_HOST__:{skipSse},confirm:()=>true,
    addEventListener(k,fn) { listeners.set(k,fn); }, removeEventListener(k,fn) { if (listeners.get(k) === fn) listeners.delete(k); },
    matchMedia:q=>({matches:narrow && q.includes('max-width'),addEventListener(){}})};
  const location = new URL('http://localhost/binders?project=p'+(id ? '&binder='+id : ''));
  const document = {documentElement:element('html'),createElement:element,createTextNode:textNode,getElementById:get,
    addEventListener(k,fn) { listeners.set(k,fn); },
    querySelector:q => q === 'dialog[open]' ? [...nodes.values()].find(n => n.tag === 'dialog' && n.open) : q.startsWith('meta') ? {content:q.includes('viewer-token') ? token : q.includes('viewer-project') ? 'p' : ''} : docNodes.get(q),
    querySelectorAll:q => q === '[data-mode]' ? modes : q === '[data-close]' ? modalClose : []};
  window.top = framed ? {} : window;
  window.document = document;
  const storageAPI = {getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};
  const timer = (fn,ms) => { timers.push({fn,ms}); return timers.length; };
  const ctx = {window,document,location,URL,URLSearchParams,crypto:{randomUUID},AbortController,TextDecoder,Blob,
    setInterval:timer,clearInterval(){},setTimeout:timer,clearTimeout(id){ if (timers[id-1]) timers[id-1].cleared = true; },sessionStorage:storageAPI,localStorage:storageAPI,
    history:{state:historyState,replaceState(state,b,url) { this.state = state; location.href = url.href; }},
    IntersectionObserver:class { constructor(fn) { observe = fn; } observe(n) { observed.add(n); } unobserve(n) { observed.delete(n); } disconnect() { observed.clear(); } },
    async fetch(path,opts) {
      const url = new URL(path,location), route = url.pathname, body = opts.body && JSON.parse(opts.body);
      requests.push({url,opts,body});
      if (binderServer && route.startsWith('/api/binder')) return fetch(new URL(path,binderServer),opts);
      if (route === '/api/binders') return reply({binders:state.binders,state_revision:state.state_revision,deck_pool_revision:state.deck_pool_revision,migration_required:state.migration_required});
      if (route === '/api/binder') {
        const id = url.searchParams.get('id');
        assert.ok(['all','decks'].includes(id),'unexpected binder id ' + id);
        if (readDetail) return reply(await readDetail(id));
        return reply(id === 'decks' ? {...state, entries: state.entries.filter(e => e.entry_kind === 'deck' || e.read_only)} : state);
      }
      if (route === '/api/binders/apply') {
        assert.equal(opts.headers['X-Viewer-Token'],token); assert.equal(body._viewer_token,token);
        validateBatch(body,token,token);
        if (body.expected_revision !== state.state_revision) return reply({error_code:'VAULT_CONFLICT',error:'快照已过期'},409);
        return response?.(body,state) || reply({changes:body.operations.length,warnings:['服务端提示']});
      }
      if (route === '/api/card/printings') return reply({truncated:true,printings:[{set_code:'cmm',collector_number:'410',set_name:'Commander Masters',langs:['zhs','en'],finishes:['foil','nonfoil']}]});
      if (route === '/api/search') return reply({results:[{en_name:url.searchParams.get('q'),zh_name:'测试牌'}]});
      if (route === '/api/health') return health(url.searchParams);
      if (route === '/api/viewer-page') return viewerPageResponse || reply({active:false});
      if (route === '/api/events') {
        return {ok:true,body:new ReadableStream({start(c) { eventController=c; opts.signal.addEventListener('abort',()=>{ try { c.close(); } catch {} }); }})};
      }
      if (route === '/api/image') {
        imageSignals.push(opts.signal);
        return new Promise((_,reject) => opts.signal.addEventListener('abort',()=>reject(Error('aborted'))));
      }
      if (route === '/api/card' && cardResponse) return cardResponse(url.searchParams);
      if (route === '/api/card') return reply({card:cardDetail || {id:'id',en_name:'Sol Ring',faces:[{name:'Sol Ring',oracle_text:'Add mana.'}],scryfall_uri:'https://scryfall.com/card/cmm/410'},
        vault:cardVault});
      if (route === '/api/rulings') return reply(rulingsResponse(url.searchParams));
      assert.fail('Unhandled '+route);
    }};
  for (const [k,v] of Object.entries({group:'location','color-mode':'include','spread-mode':'single'})) get(k).value = v;
  runInNewContext(asset('viewer_fullscreen.js'), ctx);
  listeners.get('DOMContentLoaded')();
  runInNewContext(asset('mana_symbols.js'), ctx);
  runInNewContext(asset('card_detail.js'), ctx);
  runInNewContext(asset('tag_utils.js'), ctx);
  runInNewContext(asset('viewer_connection.js'), ctx);
  runInNewContext(asset('viewer_singleton.js'),ctx);
  const createController = window.MTGViewerSingleton.createController;
  window.MTGViewerSingleton.createController = config => {
    owner = config;
    controller = createController(config);
    controller.openPeer = (...args) => { peers.push(args); return true; };
    return controller;
  };
  runInNewContext(asset('binder_motion.js'),ctx);
  runInNewContext(asset('binder_pockets.js'),ctx);
  runInNewContext(script,ctx); await wait();
  const change = (id,value,event = 'onchange') => { const n = get(id); n.value = String(value); return n[event]?.(); };
  const submit = id => get(id).onsubmit({preventDefault(){}});
  const chip = (id,value) => get(id).children.find(b => b.value === value);
  const rendered = () => allNodes(get('groups'));
  const find = (text,root = get('groups')) => allNodes(root).find(n => n.tag === 'button' && n.textContent === text);
  return {get,owner,controller,change,submit,chip,rendered,find,ctx,state,storage,requests,peers,timers,listeners,observed,imageSignals,
    intersect:()=>observe([...observed].map(target=>({target,isIntersecting:true}))),
    disconnect:() => eventController.error(new TypeError('Failed to fetch')),
    sendEvent:(kind,data) => eventController.enqueue(new TextEncoder().encode('event: '+kind+'\ndata: '+JSON.stringify(data)+'\n\n')),
    items:()=>JSON.parse(storage.get(storageKey)).items};
}

async function listPanel(options) {
  const ui = await panel(options);
  ui.get('view-list').click();
  return ui;
}

function deckSnapshot() {
  const state = snapshot();
  state.deck_pool_revision = 'd'.repeat(64);
  for (const [id,status,role,name] of [
    ['10','genuine','commander','Zed'], ['2','proxy','main','Rune'], ['2','in_transit','main','Parcel'],
  ]) {
    const row = makeEntry(id,name,1,{entry_id:'de_'+name,entry_kind:'deck',read_only:true,
      deck_id:id,deck_title:id === '10' ? '火花' : '探险',deck_short_name:id === '10' ? '火' : '探',
      binder_id:null,page:null,pocket:null,role,physical_status:status,over_allocated:name === 'Rune'});
    state.entries.push(row);
  }
  return state;
}

test('大图弹窗提供关闭按钮并用独立容器包裹卡图', () => {
  assert.match(html, /<dialog id="lightbox" aria-label="卡图大图">\s*<button id="close" aria-label="关闭大图">关闭<\/button>\s*<div class="lightbox-stage">\s*<img id="large" class="card-art" alt="放大卡图">\s*<\/div>\s*<\/dialog>/);
  assert.match(html, /href="\/decks\.css"/);
});

test('套牌池列表与卡图只读，按套牌、状态和牌名筛选',async () => {
  const p = await panel({state:deckSnapshot()});
  p.owner.onCommand({action:'focus_binder',binderId:'decks'});
  assert.equal(p.get('binder-select').value,'decks');
  assert.equal(p.get('decks-pool-notice').hidden,false);
  assert.equal(p.get('deck-status-row').hidden,false);
  for (const view of ['list','grid']) {
    p.get('view-'+view).click();
    for (const label of ['−','+','编辑','移除']) assert.equal(p.find(label),undefined);
    for (const label of ['正版','代牌','在途','指挥官']) assert.ok(p.rendered().some(n => n.textContent === label));
    const links = p.rendered().filter(n => n.tag === 'a');
    assert.ok(links.some(n => n.textContent === '10 · 火花' && n.href.includes('deck=10')));
    if (view === 'list') {
      assert.ok(links.some(n => n.textContent === '查看套牌 ↗'));
      assert.ok(p.rendered().some(n => n.textContent === '版本超额'));
    } else assert.equal(p.rendered().filter(n => n.tag === 'article').length,3);
  }
  const names = () => p.rendered().filter(n => n.className === 'card-name').map(n => n.textContent).sort();
  for (const [q,expected] of [['火花',['Zed']],['10',['Zed']],['探险',['Parcel','Rune']],['代牌',['Rune']]]) {
    p.change('search',q,'oninput'); assert.deepEqual(names(),expected);
  }
  p.get('clear').click();
  p.chip('deck-statuses','in_transit').click(); assert.deepEqual(names(),['Parcel']);
  p.chip('deck-statuses','proxy').click(); assert.deepEqual(names(),['Parcel','Rune']);
  p.chip('deck-statuses','genuine').click(); assert.deepEqual(names(),['Parcel','Rune','Zed']);
  p.get('clear').click();
  assert.ok(p.get('deck-statuses').children.every(b => b.attrs['aria-pressed'] === 'false'));
});

test('全部馆藏按实体册、散牌、套牌排列，弹窗跨两类条目切换编辑权限',async () => {
  const state = deckSnapshot();
  state.binders.unshift({...binder,binder_id:'bd_ff',name:'Z'});
  state.entries.push(makeEntry('af','Other',1,{binder_id:'bd_ff',page:11}));
  const p = await panel({state,id:'decks'});
  p.chip('deck-statuses','proxy').click();
  p.change('binder-select','all');
  assert.equal(p.get('decks-pool-notice').hidden,true);
  assert.equal(p.get('deck-status-row').hidden,true);
  assert.deepEqual(p.rendered().filter(n => n.tag === 'h2').map(n => n.textContent),[
    'Z · 第 11 页','主卡本 · 第 1 页','主卡本 · 第 3 页','未入册牌仓','套牌池 · 2 · 探险','套牌池 · 10 · 火花',
  ]);
  await p.find('Sol Ring').click();
  const edit = p.get('edit-current');
  assert.equal(edit.hidden,false); assert.equal(edit.disabled,false);
  await p.get('next').click();
  assert.equal(edit.hidden,true); assert.equal(edit.disabled,true);
  await p.get('previous').click();
  assert.equal(edit.hidden,false); assert.equal(edit.disabled,false);
  p.get('dismiss').click(); p.change('binder-select','pool');
  assert.equal(p.get('shown').textContent,'显示 2 张（共 1 种） / 总计 2 张（共 1 种）');
  assert.deepEqual(p.rendered().filter(n => n.className === 'card-name').map(n => n.textContent),['Sol Ring']);
});

test('套牌修订号变化时轮询刷新，保留实体册草稿及草稿中的数量',async () => {
  const state = deckSnapshot();
  const p = await listPanel({state});
  p.find('+').click();
  const draft = p.storage.get(storageKey);
  p.change('binder-select','decks');
  state.entries.at(-1).qty = 5;
  state.deck_pool_revision = 'e'.repeat(64);
  await p.ctx.poll();
  assert.equal(p.get('shown').textContent,'显示 7 张（共 3 种） / 总计 7 张（共 3 种）');
  assert.equal(p.storage.get(storageKey),draft);
  assert.equal(p.get('external-update-banner').hidden,true);
  p.change('binder-select',bid);
  assert.equal(p.get('shown').textContent,'显示 7 张（共 3 种） / 总计 7 张（共 3 种）');
});

test('实体册模拟视图聚焦套牌池时自动退出模拟视图并展示套牌条目',async () => {
  const p = await panel({state:deckSnapshot()});
  p.get('view-binder').click();
  assert.equal(p.get('view-binder').attrs['aria-pressed'],'true');
  p.owner.onCommand({action:'focus_binder',binderId:'decks'});
  assert.equal(p.get('binder-select').value,'decks');
  assert.equal(p.get('view-binder').disabled,true);
  assert.equal(p.get('view-list').attrs['aria-pressed'],'true');
  assert.ok(p.rendered().some(n => n.className === 'card-name' && n.textContent === 'Zed'));
  p.change('binder-select',bid);
  assert.equal(p.get('view-binder').disabled,false);
});

test('有实体草稿且实体与套牌修订同时变化时，保留草稿冲突提示并仅刷新套牌池条目',async () => {
  const state = deckSnapshot();
  const p = await listPanel({state});
  p.find('+').click();
  const draft = p.storage.get(storageKey);
  p.change('binder-select','decks');
  state.entries.find(e => e.entry_id === 'be_aa').qty = 9;
  state.entries.at(-1).qty = 4;
  state.state_revision = 'b'.repeat(64);
  state.deck_pool_revision = 'f'.repeat(64);
  const beforeCalls = p.requests.filter(r => r.url.pathname === '/api/binder').length;
  await p.ctx.poll();
  assert.equal(p.get('external-update-banner').hidden,false);
  assert.equal(p.get('shown').textContent,'显示 6 张（共 3 种） / 总计 6 张（共 3 种）');
  assert.equal(p.storage.get(storageKey),draft);
  const afterFirst = p.requests.filter(r => r.url.pathname === '/api/binder');
  assert.equal(afterFirst.length,beforeCalls + 1);
  assert.equal(afterFirst.at(-1).url.searchParams.get('id'),'decks');
  // Second poll with same revisions does not re-fetch /api/binder.
  await p.ctx.poll();
  assert.equal(p.requests.filter(r => r.url.pathname === '/api/binder').length,afterFirst.length);
  // Physical binder baseline stays untouched until conflict resolution.
  p.change('binder-select',bid);
  assert.equal(p.get('shown').textContent,'显示 7 张（共 3 种） / 总计 7 张（共 3 种）');
});

test('牌册写入拒绝虚拟套牌位置和条目标识',() => {
  for (const operation of [{op:'move_entry',entry_id:'be_ab',binder_id:'decks'},
    {op:'update_entry',entry_id:'de_0123456789abcdef',qty:2}]) {
    assert.throws(() => validateBatch({expected_revision:'a'.repeat(64),operations:[operation]}),{code:'INVALID_INPUT'});
  }
});

test('牌册浮窗刷新进行中禁用按钮，接口失败后恢复', async () => {
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const { ctx, get, requests } = await panel({ cardResponse: params => params.get('refresh') === '1' ? pending :
    reply({ card: { en_name: 'Sol Ring', faces: [{ name: 'Sol Ring' }] }, vault: {} }) });
  await ctx.openCard('Sol Ring', false, entries[1]);
  const button = get('refresh');
  const refresh = button.click();
  assert.equal(button.disabled, true);
  button.click();
  assert.equal(requests.filter(({ url }) => url.pathname === '/api/card' && url.searchParams.get('refresh') === '1').length, 1);
  resolve(reply({ error: '上游错误' }, 503));
  await refresh;
  assert.equal(get('status').textContent, '上游错误');
  assert.equal(button.disabled, false);
});

test('牌册浮窗切回在途刷新的牌时禁用按钮且不发请求', async () => {
  const [first, second] = entries;
  const response = name => reply({ card: { en_name: name, faces: [{ name }] }, vault: {} });
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const { ctx, get, requests } = await panel({ cardResponse: params => params.get('refresh') === '1'
    ? pending : response(params.get('name')) });
  await ctx.previewEntry(first);
  const button = get('refresh');
  const refreshing = button.click();
  assert.equal(button.disabled, true);
  await ctx.previewEntry(second);
  assert.equal(get('title').textContent, second.en_name);
  assert.equal(button.disabled, false);

  const returning = ctx.previewEntry(first);
  assert.equal(button.disabled, true);
  await returning;
  assert.equal(get('title').textContent, first.en_name);
  assert.equal(button.disabled, true);
  const beforeRepeat = requests.length;
  button.click();
  assert.equal(requests.length, beforeRepeat);
  resolve(response(first.en_name));
  await refreshing;
  assert.equal(button.disabled, false);
});

test('牌册浮窗切牌后可刷新当前牌，旧牌结束时保留当前刷新状态', async () => {
  const [next, first] = entries;
  const resolve = new Map();
  const response = name => reply({ card: { en_name: name, faces: [{ name }] }, vault: {} });
  const { ctx, get, requests } = await panel({ cardResponse(params) {
    const name = params.get('name');
    return params.get('refresh') === '1' ? new Promise(done => resolve.set(name, done)) : response(name);
  } });
  await ctx.previewEntry(first);
  const button = get('refresh');
  const refreshingA = button.click();
  assert.equal(button.disabled, true);
  await ctx.previewEntry(next);
  assert.equal(get('title').textContent, next.en_name);
  assert.equal(button.disabled, false);
  const refreshingB = button.click();
  assert.equal(button.disabled, true);
  assert.equal(requests.filter(({ url }) => url.pathname === '/api/card' &&
    url.searchParams.get('name') === next.en_name && url.searchParams.get('refresh') === '1').length, 1);

  resolve.get(first.en_name)(response(first.en_name));
  await refreshingA;
  assert.equal(button.disabled, true);
  assert.equal(get('title').textContent, next.en_name);
  resolve.get(next.en_name)(response(next.en_name));
  await refreshingB;
  assert.equal(button.disabled, false);
  assert.equal(get('title').textContent, next.en_name);
});

test('六种标识色、三种模式、无色归一化与选择互斥',async () => {
  const state = snapshot();
  state.entries = [...'WUBRG'].flatMap((c,i) => [makeEntry('a'+i,'Mono '+c,1,{color_identity:c}),makeEntry('b'+i,'Pair '+c,1,{color_identity:c==='W'?'WU':c+'W'})])
    .concat(makeEntry('c0','Empty',1),makeEntry('c1','Colorless',1,{color_identity:'C'}));
  const {get,chip,change,rendered} = await listPanel({state});
  for (const mode of ['include','exact','subset']) {
    for (const c of 'WUBRGC') {
      get('clear').click(); change('color-mode',mode); chip('colors',c).click();
      const names = rendered().filter(n => n.className === 'card-name').map(n => n.textContent);
      const expected = state.entries.filter(e => c === 'C' ? ['', 'C'].includes(e.color_identity) : mode === 'include'
        ? e.color_identity.includes(c) : e.color_identity === c || (mode === 'subset' && ['','C'].includes(e.color_identity)));
      assert.deepEqual(names.sort(),expected.map(e=>e.en_name).sort(),mode+' '+c);
    }
  }
  chip('colors','W').click(); assert.equal(get('color-hint').hidden,false);
  change('color-mode','include'); assert.equal(chip('colors','C').attrs['aria-pressed'],'false'); assert.ok(get('color-hint').hidden);
  chip('colors','U').click(); assert.deepEqual(rendered().filter(n=>n.className==='card-name').map(n=>n.textContent).sort(),['Pair U','Pair W']);
  chip('colors','C').click(); assert.equal(chip('colors','W').attrs['aria-pressed'],'false');
  chip('colors','B').click(); assert.equal(chip('colors','C').attrs['aria-pressed'],'false');
});
test('组合筛选、正面法术力值、中文子串、拉丁子序列及数量口径',async () => {
  const {get,change,chip} = await panel({id:'all'});
  const shown = () => get('shown').textContent;
  assert.equal(shown(),'显示 8 张（共 3 种） / 总计 8 张（共 3 种）');
  chip('colors','U').click(); change('category','地牌'); assert.match(shown(),/^显示 2 张（共 1 种/);
  get('clear').click(); chip('cmcs','2').click(); change('category','法术'); chip('quick','gc').click(); assert.match(shown(),/^显示 3 张/);
  chip('cmcs','2').click(); chip('cmcs','7+').click(); assert.match(shown(),/^显示 0 张/);
  get('clear').click();
  for (const [q,n] of [['srg cmm 410 foil zhs relic',1],['阳戒',0],['阳光',1],['sg',0],['island',2]]) {
    change('search',q,'oninput'); assert.ok(shown().startsWith('显示 '+n+' 张'),q);
  }
  get('clear').click(); chip('quick','printed').click(); assert.match(shown(),/^显示 1 张/);
  chip('quick','unspecified').click(); assert.match(shown(),/^显示 7 张/);
});
test('列表、卡墙、卡图加载抢占、预览与单页/两种对开翻页',async () => {
  const p = await listPanel(), {get,find,rendered,change,chip} = p;
  assert.ok(rendered().some(n=>n.tag==='table')); assert.ok(rendered().some(n=>n.textContent==='≥'));
  get('view-grid').click(); assert.equal(rendered().filter(n=>n.tag==='article').length,3);
  assert.equal([...p.observed][0].dataset.src,'/api/image?set=cmm');
  p.intersect(); assert.equal(p.imageSignals.length,1);
  await find('阳光戒指 · Sol Ring').click(); assert.ok(get('card-modal').open); assert.ok(p.imageSignals[0].aborted);
  assert.equal(get('external').href,'https://scryfall.com/card/cmm/410'); assert.match(get('open-single').href,/card=Sol\+Ring/);
  get('dismiss').click(); get('view-binder').click();
  change('spread-mode','single');
  const pockets = () => rendered().filter(n=>n.className?.split(' ').includes('pocket'));
  assert.equal(pockets().length,4); assert.ok(find('＋ 加牌')); assert.ok(find('展开'));
  assert.match(pockets()[0].querySelector('.quantity').attrs['aria-label'],/含 2 条/);
  chip('colors','U').click(); assert.ok(pockets()[0].className.includes('is-hit')); assert.ok(pockets()[1].className.includes('dim'));
  get('hit-pages').checked = true; get('hit-pages').onchange(); assert.equal(get('page-select').children.length,1);
  get('hit-pages').checked = false; get('clear').click();
  change('spread-mode','spread'); assert.equal(pockets().length,8); get('next-page').click(); assert.equal(get('page-select').value,'3');
  change('spread-mode','book'); assert.equal(get('page-select').value,'2'); get('prev-page').click(); assert.equal(pockets().length,4);
  for (const scope of ['pool','all']) { change('binder-select',scope); get('view-binder').click(); assert.ok(get('pager').hidden); assert.ok(find('主卡本')); }
  find('主卡本').click(); assert.equal(get('binder-select').value,bid);
});

test('牌册同名卡槽重置详情，刷新先读卡片再读裁定，位置链接关闭弹窗并翻页', async () => {
  const state = snapshot();
  state.entries = [entries[1], { ...entries[1], entry_id:'be_second', page:3, pocket:2 }];
  const card = { id:'id', en_name:'Sol Ring', separate_images:true, has_zh_print:true,
    faces:[{name:'Sol Ring', printed_text:'加法术力。', oracle_text:'Add mana.'},
      {name:'Back', printed_text:'背面文字。', oracle_text:'Back.', image_url_en:'/api/image?id=back'}] };
  const vault = { found:true, own_deck_cards:[], friend_deck_cards:[], idle_proxies:[], in_transit_items:[],
    precon_maybe_items:[], binder_items:[{qty:1}],
    binder_entries:[{binder_id:bid,binder_name:binder.name,page:3,pocket:2,qty:1}] };
  let resolveCard;
  const pending = new Promise(resolve => { resolveCard = resolve; });
  const { get, find, requests, imageSignals, peers } = await listPanel({
    state,
    cardResponse: query => query.get('refresh') === '1' ? pending : reply({ card, vault }),
    rulingsResponse: () => ({ rulings: [{ comment:'A ruling.', published_at:'2026-01-01' }] }),
  });
  await find('阳光戒指 · Sol Ring').click();
  assert.equal(get('position').textContent, '第 1 / 2 张');
  get('flip').click();
  const rulings = get('rulings-box');
  rulings.open = true;
  await rulings.ontoggle();
  const refreshing = get('refresh').click();
  assert.equal(imageSignals.at(-1).aborted, true);
  assert.equal(requests.filter(({url}) => url.pathname === '/api/rulings').length, 1);
  resolveCard(reply({ card, vault }));
  await refreshing;
  assert.deepEqual(requests.filter(({url}) => ['/api/card', '/api/rulings'].includes(url.pathname))
    .map(({url}) => [url.pathname, url.searchParams.get('refresh')]),
    [['/api/card','0'], ['/api/rulings','0'], ['/api/card','1'], ['/api/rulings','1']]);
  assert.equal(get('subtitle').textContent, 'Back');
  await get('next').click();
  assert.equal(get('position').textContent, '第 2 / 2 张');
  assert.equal(get('subtitle').textContent, 'Sol Ring');
  assert.equal(rulings.open, false);
  const location = get('assets').querySelector('a');
  assert.equal(location.textContent, '主卡本 P3-#2 ×1');
  location.click();
  assert.equal(get('card-modal').open, false);
  assert.deepEqual(peers, []);
  get('view-binder').click(); get('spread-mode').value = 'single'; get('spread-mode').onchange();
  assert.equal(get('page-select').value, '3');
});

async function chooseCard(p,name) {
  p.change('entry-name',name,'oninput');
  await p.timers.filter(t=>t.ms===200).at(-1).fn();
  p.find('测试牌 · '+name,p.get('suggestions')).click(); await wait();
}
test('跨容器草稿、混放、版本属性、格内排序与移动、恢复及双端令牌保存',async () => {
  const state = snapshot(), storage = new Map();
  const opts = {state,storage,response(body) {
    if (body.dry_run) return reply({changes:12,warnings:['本次将移动一条']});
    const id = body.operations[0].tmp_id;
    state.binders.push({...binder,name:'旅册',binder_id:'bd_99'});
    state.state_revision = 'c'.repeat(64);
    return reply({binder_id_map:{[id]:'bd_99'},state_revision:state.state_revision});
  }};
  let p = await panel(opts);
  assert.equal(p.listeners.has('beforeunload'),false);
  p.get('new-binder').click(); p.change('binder-name','旅册'); p.submit('binder-form');
  const tmp = p.get('binder-select').value; assert.match(tmp,/^tmp_bd_/); assert.equal(p.items()[0].op.op,'create_binder');
  assert.ok(p.listeners.has('beforeunload')); assert.equal(p.owner.canYield(),false);
  p.get('view-binder').click(); p.find('＋ 加牌').click(); p.get('cancel-pick').click(); p.get('slot-add').click();
  assert.equal(p.get('dest').value,tmp); assert.equal(Number(p.get('entry-pocket').value),1);
  await chooseCard(p,'Alpha'); assert.match(p.get('printing-status').textContent,/手填/);
  p.change('printings','0'); assert.equal(p.get('lang').disabled,false); p.change('lang','zhs'); p.change('finish','foil');
  p.change('qty','2'); p.submit('entry-form');
  assert.equal(p.items()[1].op.lang,'zhs'); p.get('slot-close').click();
  p.find('展开').click(); p.get('edit-stack').click(); p.get('slot-add').click();
  assert.match(p.get('occupants').textContent,/Alpha ×2/);
  await chooseCard(p,'Beta'); p.submit('entry-form');
  p.get('slot-entries').children[1].children[0].children[0].click();
  assert.equal(p.items().at(-1).op.op,'reorder_slot'); assert.match(p.get('slot-entries').children[0].textContent,/Beta/);
  const alphaRow = p.get('slot-entries').children[1];
  p.find('编辑',alphaRow).click(); await wait();
  p.change('collector-number','','oninput');
  for (const id of ['lang','finish']) { assert.equal(p.get(id).disabled,true); assert.equal(p.get(id).value,''); }
  p.get('clear-printing').click(); p.change('qty','4'); p.submit('entry-form');
  assert.equal(p.items().at(-1).op.set_code,null);
  p.find('移走',p.get('slot-entries').children[0]).click(); assert.equal(p.get('dest').value,'pool'); p.submit('entry-form');
  p.get('slot-modal').close();
  assert.equal(p.get('draft-count').textContent,'有 6 项未保存修改：容器 1 · 新增 2 · 修改 1 · 移动 2 · 删除 0');
  assert.equal(p.requests.filter(r=>r.url.pathname === '/api/binders/apply').length,0);
  const saved = storage.get(storageKey);
  p.owner.onCommand({action:'focus_binder',binderId:'pool'}); assert.equal(storage.get(storageKey),saved);
  assert.equal(p.get('scope-title').textContent,'未入册牌仓');
  p = await panel({...opts,id:tmp});
  assert.equal(p.get('binder-select').value,tmp); assert.ok(p.listeners.has('beforeunload')); assert.equal(p.items().length,6);
  await p.get('draft-preview').click(); assert.ok(p.get('save-modal').open); assert.equal(p.get('confirm-save').disabled,false);
  assert.match(p.get('save-status').textContent,/12/); assert.ok(allNodes(p.get('save-details')).some(n=>n.textContent==='本次将移动一条'));
  await p.get('confirm-save').click();
  assert.deepEqual(p.requests.filter(r=>r.url.pathname === '/api/binders/apply').map(r=>r.body.dry_run),[true,false]);
  assert.equal(storage.has(storageKey),false); assert.ok(p.get('draft-bar').hidden); assert.equal(p.listeners.has('beforeunload'),false);
  assert.equal(p.get('binder-select').value,'bd_99');
});
test('服务端 409 后按字段重放，两种冲突选择、再次预演与确认期间的并发写入',async () => {
  for (const keep of [false,true]) {
    const p = await listPanel(), {find,get,state} = p;
    find('+').click();
    const ring = p.rendered().find(n=>n.tag==='tr' && allNodes(n).some(c=>c.textContent==='阳光戒指 · Sol Ring'));
    find('+',ring).click();
    await get('draft-preview').click();
    state.state_revision = 'b'.repeat(64); state.entries[0].qty = 8; state.entries[1].note = '外部新备注';
    await get('confirm-save').click();
    assert.equal(p.items().length,2); assert.deepEqual(p.items().map(i=>!!i.conflict),[true,false]);
    assert.ok(get('confirm-save').disabled);
    p.find(keep ? '保留我的修改':'采用最新值',get('save-conflicts')).click(); await wait();
    assert.equal(p.items().length,keep ? 2 : 1);
    const preview = p.requests.filter(r=>r.body).at(-1).body;
    assert.equal(preview.expected_revision,state.state_revision); assert.equal(preview.dry_run,true);
    assert.ok(preview.operations.some(o=>o.entry_id==='be_ab' && o.qty===2));
    assert.equal(preview.operations.some(o=>o.entry_id==='be_aa'),keep);
    await get('confirm-save').click(); assert.equal(p.storage.has(storageKey),false);
  }
});
test('无重叠的 409 自动再次预演，放弃草稿立即移除离页监听',async () => {
  const p = await listPanel(); p.find('+').click(); p.state.entries[0].note = '外部备注'; p.state.state_revision = 'b'.repeat(64);
  await p.get('draft-preview').click();
  assert.deepEqual(p.requests.filter(r=>r.url.pathname === '/api/binders/apply').map(r=>r.body.expected_revision),['a'.repeat(64),'b'.repeat(64)]);
  assert.equal(p.get('confirm-save').disabled,false);
  p.get('save-modal').close(); await p.get('draft-discard').click(); assert.equal(p.listeners.has('beforeunload'),false);
});
test('格位重排与缩容按虚拟条目计数，删除牌册先提示移回数量',async () => {
  const p = await panel(), {get,change,submit} = p;
  get('add-card').click(); await chooseCard(p,'Top'); change('qty','4'); change('entry-page','5'); submit('entry-form');
  get('edit-binder').click(); change('pages','1','oninput'); assert.match(get('capacity-warning').textContent,/2 条.*7 张/);
  submit('binder-form'); assert.ok(get('binder-modal').open); change('layout','reflow','oninput');
  assert.equal(get('capacity-warning').textContent,''); submit('binder-form'); assert.equal(p.items().at(-1).op.layout_mode,'reflow');
  get('view-binder').click(); assert.match(get('groups').querySelector('.quantity').attrs['aria-label'],/含 2 条/);
  let message; p.ctx.window.confirm = s => { message = s; return true; };
  get('edit-binder').click(); get('delete-binder').click(); assert.match(message,/10 张/);
  assert.equal(p.items().at(-1).op.move_to_pool,true); assert.match(get('shown').textContent,/显示 12 张/);
});
test('Schema v4 只读与未入册空状态',async () => {
  const state = {...snapshot(),state_revision:null,migration_required:true,binders:[]};
  const p = await listPanel({state,id:'all'});
  assert.equal(p.get('migration-banner').hidden,false); assert.match(html,/schema migrate --apply/);
  for (const id of ['edit-binder','add-card','new-binder']) assert.ok(p.get(id).disabled);
  for (const label of ['编辑','移除','+']) assert.ok(p.find(label).disabled);
  p.get('view-binder').click(); assert.ok(p.find('+ 新建牌册').disabled);
  assert.equal(p.requests.some(r=>r.body),false);
});
test('牌册聚焦、休眠提示、手动接管与草稿不断流',async () => {
  const p = await panel({skipSse:false});
  const stream = () => p.requests.filter(r => r.url.pathname === '/api/events').at(-1);
  const busy = () => p.requests.filter(r => r.url.pathname === '/api/viewer-page').at(-1);
  assert.equal(p.owner.kind,'binders'); assert.equal(p.owner.scope,'p');
  assert.equal(stream().url.searchParams.get('binder'),bid);
  p.get('nav-card').click(); p.get('nav-decks').click();
  assert.deepEqual(p.peers.map(a=>a[0]),['card','decks']);
  p.sendEvent('binder_focus',{binder_id:'all',seq:1}); await wait(); assert.equal(p.get('binder-select').value,'all');
  p.state.entries[0].qty = 7; p.state.state_revision = 'b'.repeat(64);
  const poll = p.timers.find(t=>t.ms===60000).fn;
  const before = p.requests.length; p.ctx.document.hidden = true; await poll(); assert.equal(p.requests.length,before);
  p.ctx.document.hidden = false; await poll(); assert.match(p.get('shown').textContent,/显示 13 张/);
  p.find('+').click(); const draft = p.storage.get(storageKey);
  assert.deepEqual(busy().body,{pageId:p.controller.pageId,kind:'binders',busy:true});
  p.sendEvent('binder_updated',{revision:'c'.repeat(64)}); await wait(); assert.equal(p.get('external-update-banner').hidden,false);
  p.sendEvent('superseded',{reason:'replaced'}); await wait();
  assert.match(p.get('singleton-dormant-text').textContent,/另一标签页已接管。草稿已保留/);
  assert.ok(!p.get('draft-preview').disabled); assert.equal(p.owner.canYield(),false); assert.equal(p.storage.get(storageKey),draft);
  p.get('singleton-reclaim').click(); await wait(); assert.ok(p.get('singleton-dormant').hidden);
  assert.equal(stream().url.searchParams.has('binder'),false);
  assert.equal(stream().url.searchParams.get('busy'),'1');
  p.sendEvent('superseded',{reason:'peer_dirty'}); await wait();
  assert.equal(p.get('singleton-dormant-text').textContent,'另一个牌册页有未保存的改动（或旧页面尚未释放）。本页草稿已保留，待对方保存或关闭后可点此接管。');
  assert.equal(p.storage.get(storageKey),draft);
  p.get('singleton-reclaim').click(); await wait();
  const signal = stream().opts.signal;
  p.ctx.document.hidden = true; p.listeners.get('visibilitychange')();
  assert.equal(signal.aborted,false);
  await p.get('draft-discard').click();
  assert.deepEqual(busy().body,{pageId:p.controller.pageId,kind:'binders',busy:false});
  assert.equal(signal.aborted,true);
  assert.equal(p.controller.isDormant(),false);
  p.ctx.document.hidden = false; p.listeners.get('visibilitychange')(); await wait();
  p.sendEvent('superseded',{reason:'peer_dirty'}); await wait();
  assert.match(p.get('singleton-dormant-text').textContent,/另一标签页有未保存/);
});
test('忙状态上报令牌失效后立即重连并登记草稿，释放令牌失效时结束订阅',async () => {
  const p = await listPanel({skipSse:false,viewerPageResponse:reply({error_code:'VIEWER_TOKEN_INVALID'},403)});
  const streams = () => p.requests.filter(r => r.url.pathname === '/api/events');
  const [first] = streams();
  assert.equal(first.url.searchParams.get('busy'),'0');
  const before = p.requests.length;
  p.find('+').click();
  p.ctx.document.hidden = true;
  p.listeners.get('visibilitychange')();
  await wait();
  assert.equal(first.opts.signal.aborted,true);
  assert.equal(streams().length,2);
  const next = streams().at(-1);
  assert.equal(next.opts.method,'GET');
  assert.deepEqual(Object.fromEntries(next.url.searchParams),{kind:'binders',pageId:p.controller.pageId,busy:'1',claim:'0',project:'p'});
  assert.deepEqual(p.requests.slice(before).map(r => r.url.pathname),['/api/viewer-page','/api/events']);
  assert.deepEqual(p.requests[before].body,{pageId:p.controller.pageId,kind:'binders',busy:true});
  assert.ok(p.storage.has(storageKey));
  p.listeners.get('pagehide')();
  await wait();
  assert.equal(next.opts.signal.aborted,true);
  assert.equal(streams().length,2);
  assert.deepEqual(p.requests.at(-1).body,{pageId:p.controller.pageId,kind:'binders',release:true});
});

test('CSP、DOM 安全、主题切换与 WCAG AA 实际文字色组合',async () => {
  assert.doesNotMatch(html+script+asset('tag_utils.js')+asset('binder_motion.js')+asset('binder_pockets.js'),/innerHTML|src=["']https?:/);
  assert.match(html,/connect-src 'self'/); assert.match(html,/default-src 'self'/);
  assert.match(html,/href="\/decks.css"/);
  const p = await panel(); p.get('theme').click(); assert.equal(p.storage.get('viewer-theme'),'dark');
  const css = asset('styles.css') + asset('decks.css') + asset('binders.css');
  const palettes = [...css.matchAll(/:root(?:\[data-theme=dark\])? \{([^}]+)\}/g)];
  assert.equal(palettes.length,2);
  for (const [,palette] of palettes) {
    function luminance(key) {
      const hex = palette.match(new RegExp('--dv-'+key+': #([0-9a-f]{6})'))[1];
      return hex.match(/../g).map(v=>parseInt(v,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4)
        .reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
    }
    for (const bg of ['bg','panel','tint']) for (const fg of ['ink','muted','accent']) {
      const [a,b] = [luminance(bg),luminance(fg)].sort((a,b)=>b-a);
      assert.ok((a+.05)/(b+.05)>=4.5,bg+' / '+fg);
    }
  }
});

async function localPanel(t) {
  const root = mkdtempSync(join(tmpdir(),'binder-panel-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const vault = new VaultClient(root);
  await vault.command(['init','--agent','test','--reason','fixture']);
  const scryfall = {fresh:()=>true,getCardDetails:async name=>({en_name:name,color_identity:'U',faces:[{type_line:'Instant',mana_cost:'{U}'}]})};
  const api = createApi({store:new CacheStore(join(root,'cache')),scryfall,vault,projectId:'p',writeToken:token});
  const http = await startHttp({api,projectId:'p',token});
  t.after(()=>http.server.close());
  const p = await panel({id:'pool',binderServer:http.baseUrl});
  await p.get('reload').click();
  return {p,vault};
}
test('确认保存通过真实 HTTP 和 Python 引擎，独立回读正式 ID 与混放格位',async t => {
  const {p,vault} = await localPanel(t);
  p.get('new-binder').click(); p.change('binder-name','蓝册'); p.submit('binder-form');
  const tmp = p.get('binder-select').value;
  for (const name of ['Alpha','Beta']) {
    p.get('add-card').click(); await chooseCard(p,name);
    p.change('entry-page',2); p.change('entry-pocket',4); p.submit('entry-form');
  }
  p.get('view-binder').click(); p.change('page-select',2); p.find('展开').click(); p.get('edit-stack').click();
  p.get('slot-entries').children[1].children[0].children[0].click(); p.get('slot-modal').close();
  await p.get('draft-preview').click();
  assert.equal(p.get('confirm-save').disabled,false,p.get('save-status').textContent);
  assert.equal((await vault.listBinders()).binders.length,0);
  await p.get('confirm-save').click();
  const {binders:[saved]} = await vault.listBinders();
  assert.equal(saved.name,'蓝册'); assert.notEqual(saved.binder_id,tmp); assert.equal(p.get('binder-select').value,saved.binder_id);
  const {entries} = await vault.getBinder(saved.binder_id);
  assert.deepEqual(entries.map(e=>[e.en_name,e.page,e.pocket,e.slot_order]),[['Beta',2,4,0],['Alpha',2,4,1]]);
  assert.equal(p.storage.has(storageKey),false);
});
test('条目被外部删除后，保留我的修改会恢复条目并重写后续引用',async () => {
  const p = await listPanel(); p.find('+').click(); p.find('+').click();
  p.state.entries.shift(); p.state.state_revision = 'd'.repeat(64);
  await p.get('draft-preview').click();
  while (p.find('保留我的修改',p.get('save-conflicts'))) {
    p.find('保留我的修改',p.get('save-conflicts')).click(); await wait();
  }
  const {operations} = p.requests.filter(r=>r.body).at(-1).body;
  assert.equal(operations[0].op,'add_entry'); assert.equal(operations[0].en_name,'Island Sanctuary');
  assert.ok(operations.slice(1).every(op=>op.entry_id===operations[0].tmp_id));
  assert.equal(operations.at(-1).qty,4);
});
test('写入返回 504 后重试若遇 409 会暂停自动重放并标出冲突，防止重复入库',async () => {
  let step = 0;
  const p = await panel({
    response(body, state) {
      if (!body.dry_run && step === 0) {
        step = 1;
        state.entries.push(makeEntry('cc','Sol Ring',1,{binder_id:null,page:null,pocket:null,slot_order:9}));
        state.state_revision = 'e'.repeat(64);
        return reply({error:'写入耗时超时，请刷新核对最终状态',error_code:'VAULT_WRITE_TIMEOUT'},504);
      }
      return reply({changes:1,total_qty_changed:true,warnings:[]});
    },
  });
  p.get('add-card').click(); await chooseCard(p,'Sol Ring'); p.submit('entry-form');
  await p.get('draft-preview').click();
  assert.equal(p.get('confirm-save').disabled,false);
  await p.get('confirm-save').click();
  assert.match(p.get('save-status').textContent,/写入超时/);
  const beforeRetry = p.requests.filter(r=>r.body && r.body.dry_run).length;
  await p.get('retry-preview').click();
  assert.equal(p.get('confirm-save').disabled,true);
  assert.equal(p.requests.filter(r=>r.body && r.body.dry_run).length,beforeRetry+1);
  assert.ok(p.find('采用最新值',p.get('save-conflicts')));
  assert.match(p.get('save-status').textContent,/暂停自动重放/);
});
test('打开编辑表单期间跨页聚焦刷新快照，提交草稿仍保留旧基线并触发 409 冲突',async () => {
  const p = await panel({id:'pool'});
  p.find('编辑').click();
  p.change('qty',3);
  const target = p.state.entries.find(e => e.binder_id === null);
  target.qty = 5;
  p.state.binders.push({binder_id:'bd_0002',name:'新牌册',page_rows:3,page_cols:3,pages:2,notes:'',sort_order:2});
  p.state.state_revision = 'f'.repeat(64);
  p.owner.onCommand({action:'focus_binder',binderId:'bd_0002'});
  await wait();
  assert.equal(p.get('binder-select').value,'bd_0002');
  p.submit('entry-form');
  await p.get('draft-preview').click();
  assert.equal(p.get('confirm-save').disabled,true);
  assert.ok(p.find('保留我的修改',p.get('save-conflicts')));
  assert.match(allNodes(p.get('save-conflicts')).map(n=>n.textContent).join(' '),/qty：2 → 5/);
});
test('写入发出后在收到 504 前重载，恢复草稿仍带待确认标记并阻止自动重放',async () => {
  const storage = new Map(), state = snapshot();
  const p1 = await panel({
    state, storage,
    response(body) {
      if (!body.dry_run) {
        state.entries.push(makeEntry('cd','Sol Ring',1,{binder_id:null,page:null,pocket:null,slot_order:9}));
        state.state_revision = 'e'.repeat(64);
        return new Promise(() => {}); // Never returns before reload.
      }
      return reply({changes:1,total_qty_changed:true,warnings:[]});
    },
  });
  p1.get('add-card').click(); await chooseCard(p1,'Sol Ring'); p1.submit('entry-form');
  await p1.get('draft-preview').click();
  p1.get('confirm-save').click();
  await wait();
  assert.equal(JSON.parse(storage.get(storageKey)).uncertain,true);
  const p2 = await panel({state, storage});
  await p2.get('draft-preview').click();
  assert.equal(p2.get('confirm-save').disabled,true);
  assert.ok(p2.find('采用最新值',p2.get('save-conflicts')));
  assert.match(p2.get('save-status').textContent,/暂停自动重放/);
});
test('从已打开的格位弹窗进入编辑前发生跨页聚焦刷新，仍保留旧基线并触发 409',async () => {
  const p = await panel({id:bid});
  p.get('view-binder').click();
  p.find('展开').click(); p.get('edit-stack').click();
  const target = p.state.entries.find(e => e.entry_id === 'be_aa');
  target.qty = 5;
  p.state.binders.push({binder_id:'bd_0003',name:'三号册',page_rows:3,page_cols:3,pages:2,notes:'',sort_order:2});
  p.state.state_revision = 'c'.repeat(64);
  p.owner.onCommand({action:'focus_binder',binderId:'bd_0003'});
  await wait();
  p.find('编辑',p.get('slot-entries')).click();
  p.change('qty',3);
  p.submit('entry-form');
  await p.get('draft-preview').click();
  assert.equal(p.get('confirm-save').disabled,true);
  assert.match(allNodes(p.get('save-conflicts')).map(n=>n.textContent).join(' '),/qty：2 → 5/);
});
test('写入进行中重载后预演成功不清除 uncertain，后续确认遇 409 仍暂停自动重放',async () => {
  const storage = new Map(), state = snapshot();
  const p1 = await panel({
    state, storage,
    response(body) {
      if (!body.dry_run) return new Promise(() => {});
      return reply({changes:1,total_qty_changed:true,warnings:[]});
    },
  });
  p1.get('add-card').click(); await chooseCard(p1,'Sol Ring'); p1.submit('entry-form');
  await p1.get('draft-preview').click();
  p1.get('confirm-save').click(); await wait();
  const p2 = await panel({state, storage});
  await p2.get('draft-preview').click();
  assert.equal(JSON.parse(storage.get(storageKey)).uncertain,true);
  // First write commits between preview and confirm.
  state.entries.push(makeEntry('ce','Sol Ring',1,{binder_id:null,page:null,pocket:null,slot_order:9}));
  state.state_revision = 'e'.repeat(64);
  await p2.get('confirm-save').click();
  assert.equal(p2.get('confirm-save').disabled,true);
  assert.ok(p2.find('采用最新值',p2.get('save-conflicts')));
  assert.match(p2.get('save-status').textContent,/暂停自动重放/);
});
test('单卡弹窗内切换下一张前发生跨页聚焦刷新，点编辑仍保留弹窗打开时基线并触发 409',async () => {
  const p = await listPanel({id:bid});
  p.rendered().find(n => n.className === 'card-name').click(); await wait();
  const second = p.state.entries.find(e => e.entry_id === 'be_ab');
  second.qty = 5;
  p.state.binders.push({binder_id:'bd_0004',name:'四号册',page_rows:3,page_cols:3,pages:2,notes:'',sort_order:3});
  p.state.state_revision = 'c'.repeat(64);
  p.owner.onCommand({action:'focus_binder',binderId:'bd_0004'}); await wait();
  p.get('next').click(); await wait();
  p.get('edit-current').click();
  p.change('qty',3);
  p.submit('entry-form');
  await p.get('draft-preview').click();
  assert.equal(p.get('confirm-save').disabled,true);
  assert.match(allNodes(p.get('save-conflicts')).map(n=>n.textContent).join(' '),/qty：1 → 5/);
});

test('牌册页首条快照保留直链选择，后续增量和重连快照应用较新焦点', async () => {
  const p = await panel({ id: bid, skipSse: false });
  const select = p.get('binder-select');
  assert.equal(select.value, bid);

  p.sendEvent('snapshot', { binder_focus: { binder_id: 'all', seq: 2 } });
  await wait();
  assert.equal(select.value, bid);
  p.sendEvent('binder_focus', { binder_id: 'all', seq: 2 });
  await wait();
  assert.equal(select.value, bid);
  p.sendEvent('binder_focus', { binder_id: 'all', seq: 3 });
  await wait();
  assert.equal(select.value, 'all');

  p.owner.onSuspend();
  p.owner.onResume();
  p.sendEvent('snapshot', { binder_focus: { binder_id: 'decks', seq: 4 } });
  await wait();
  assert.equal(select.value, 'decks');
});

test('牌册页重连刷新后忽略已应用的焦点，并应用更新的快照与增量', async () => {
  const health = () => reply({ ok: true, project_id: 'p' });
  const p = await panel({ id: '', skipSse: false, health });
  p.sendEvent('snapshot', { binder_focus: { binder_id: 'all', seq: 1 } });
  await wait();
  assert.equal(p.get('binder-select').value, 'all');
  p.change('binder-select', 'decks');

  let reopened;
  p.ctx.window.__MTG_HOST__.reload = () => {
    reopened = panel({ skipSse: false, health,
      id: p.ctx.location.searchParams.get('binder'), historyState: p.ctx.history.state });
  };
  p.disconnect();
  await wait();
  p.timers.at(-1).fn();
  await wait();
  const reloaded = await reopened;
  reloaded.sendEvent('snapshot', { binder_focus: { binder_id: 'all', seq: 1 } });
  await wait();
  assert.equal(reloaded.get('binder-select').value, 'decks');

  reloaded.sendEvent('binder_focus', { binder_id: 'pool', seq: 2 });
  await wait();
  assert.equal(reloaded.get('binder-select').value, 'pool');
  reloaded.owner.onSuspend();
  reloaded.owner.onResume();
  reloaded.sendEvent('snapshot', { binder_focus: { binder_id: 'all', seq: 3 } });
  await wait();
  assert.equal(reloaded.get('binder-select').value, 'all');
});

for (const mode of ['clean', 'draft', 'dialog', '409', 'project_id']) test('牌册页断连恢复 · ' + mode, async () => {
  let reloads = 0, probes = 0;
  const p = await listPanel({skipSse:false, health:query => {
    assert.equal(query.get('project'), 'p');
    if (++probes === 1) return new Response('invalid');
    if (probes === 2) return reply({ok:true});
    return mode === '409' ? reply({}, 409) : reply({ok:true, project_id:mode === 'project_id' ? 'other' : 'p'});
  }});
  if (mode === 'draft') p.find('+').click();
  if (mode === 'dialog') p.get('edit-binder').click();
  const original = p.storage.get(storageKey);
  p.ctx.window.__MTG_HOST__.reload = () => {
    assert.equal(p.listeners.has('beforeunload'), false);
    assert.equal(p.storage.get(storageKey), original);
    reloads++;
  };
  p.disconnect(); await wait();
  for (let i = 0; i < 3; i++) {
    assert.equal(p.get('server-offline').hidden, false);
    assert.equal(reloads, 0);
    assert.equal(p.timers.at(-1).ms, 1500);
    p.timers.pop().fn(); await wait();
  }
  assert.equal(p.get('server-offline').hidden, true);
  if (['409', 'project_id'].includes(mode)) {
    assert.equal(p.get('conflict').hidden, false);
    const count = p.requests.length;
    await p.ctx.poll(); await runInNewContext('subscribe()', p.ctx); p.ctx.safeReloadPage();
    assert.equal(p.requests.length, count);
    assert.equal(reloads, 0);
  } else if (mode === 'clean') assert.equal(reloads, 1);
  else {
    assert.equal(reloads, 0);
    assert.equal(p.get('token-notice').hidden, false);
    if (mode === 'dialog') assert.equal(p.get('binder-modal').open, true);
    if (mode === 'draft') {
      assert.equal(p.listeners.has('beforeunload'), true);
      p.storage.delete(storageKey); // The reload action must persist the in-memory draft first.
    }
    p.get('token-reload').click();
    assert.equal(reloads, 1);
  }
});

for (const code of ['VIEWER_TOKEN_INVALID','FORBIDDEN_ORIGIN',null]) test('牌册保存保留草稿并区分拒绝原因 · ' + (code || '跨项目'), async () => {
  let reloads = 0;
  const p = await listPanel({response:body => body.dry_run ? reply({}) :
    reply({error:'保存被拒',error_code:code}, code ? 403 : 409)});
  p.find('+').click();
  const original = p.items();
  await p.get('draft-preview').click();
  await p.get('confirm-save').click();
  assert.deepEqual(p.items(), original);
  assert.equal(JSON.parse(p.storage.get(storageKey)).uncertain, false);
  assert.equal(p.listeners.has('beforeunload'), true);
  assert.equal(p.get('save-token-reload').hidden, code !== 'VIEWER_TOKEN_INVALID');
  if (code === 'VIEWER_TOKEN_INVALID') {
    assert.match(p.get('save-status').textContent, /写入令牌已失效。未保存草稿已自动保留/);
    p.ctx.window.__MTG_HOST__.reload = () => {
      assert.equal(p.listeners.has('beforeunload'), false);
      assert.deepEqual(p.items(), original);
      reloads++;
    };
    p.get('save-token-reload').click();
    assert.equal(reloads, 1);
  } else {
    assert.equal(p.get('save-status').textContent, '保存被拒');
    if (!code) {
      assert.equal(p.get('conflict').hidden, false);
      assert.equal(p.requests.filter(r => r.url.pathname === '/api/binders/apply').length, 2);
    }
  }
});

test('令牌失效后重载仍保留上次写入结果待核对的标记', async () => {
  let timedOut = false;
  const p = await listPanel({response:body => {
    if (timedOut) return reply({error_code:'VIEWER_TOKEN_INVALID'},403);
    if (body.dry_run) return reply({});
    timedOut = true;
    return reply({error_code:'VAULT_WRITE_TIMEOUT'},504);
  }});
  p.find('+').click();
  await p.get('draft-preview').click();
  await p.get('confirm-save').click();
  await p.get('retry-preview').click();
  assert.equal(p.get('save-token-reload').hidden, false);
  // Direct panel visits can carry their project only in the injected metadata.
  p.ctx.location.search = '';
  let reloads = 0;
  p.ctx.window.__MTG_HOST__.reload = () => {
    assert.equal(p.ctx.location.searchParams.get('project'), 'p');
    assert.equal(JSON.parse(p.storage.get(storageKey)).uncertain, true);
    assert.equal(p.listeners.has('beforeunload'), false);
    reloads++;
  };
  p.get('save-token-reload').click();
  assert.equal(reloads, 1);
});

test('预热按活动牌册优先，仅合并同修订展示字段；保存前的草稿与数量、位置保留', async () => {
  const state = { ...snapshot(), prefetching:true };
  const ui = await panel({state});
  const value = expr => runInNewContext(expr,ui.ctx);
  value("stage([{op:'update_entry',entry_id:'be_aa',qty:7}])");
  const draft = ui.storage.get(storageKey);
  const before = ui.requests.length;
  ui.get('add-card').click();
  assert.equal(ui.get('entry-modal').open,true);
  await ui.timers.find(t => t.ms === 1500).fn();
  assert.equal(ui.requests.length, before);
  ui.get('entry-modal').close();
  Object.assign(state.entries[0], { zh_name:'缓存译名', qty:99, page:4, note:'外部备注' });
  state.prefetching = false;
  await ui.timers.find(t => t.ms === 3000).fn();
  assert.equal(ui.requests.at(-1).url.searchParams.get('priority'), bid);
  assert.equal(ui.storage.get(storageKey), draft);
  assert.deepEqual(Array.from(value('[model.entries[0].zh_name,model.entries[0].qty,server.entries[0].qty,server.entries[0].page,server.entries[0].note]')),
    ['缓存译名',7,2,1,'']);
  assert.equal(ui.timers.filter(t => t.ms === 5000).length, 0);
  assert.ok(ui.rendered().some(node => node.textContent === '缓存译名 · Island Sanctuary'));
});

for (const change of ['revision','deck revision','dialog','suspend','saving','reload']) test('增量响应返回期间拒绝过时合并 · ' + change, async () => {
  const state = { ...snapshot(), prefetching:true };
  let finish, slow = false;
  const ui = await panel({state,readDetail:() => slow ? new Promise(resolve => { finish = resolve; }) : state});
  const read = expr => runInNewContext(expr,ui.ctx);
  slow = true;
  const timer = ui.timers.find(t => t.ms === 1500);
  const job = timer.fn();
  await wait();
  if (change === 'dialog') ui.get('edit-binder').click();
  if (change === 'suspend') ui.owner.onSuspend();
  if (change === 'saving') read('saving = true');
  if (change === 'reload') { slow = false; state.prefetching = false; await ui.ctx.reload(); }
  const detail = structuredClone(state);
  if (change === 'deck revision') detail.deck_pool_revision = 'c'.repeat(64);
  if (change === 'revision') detail.state_revision = 'b'.repeat(64);
  detail.entries[0].zh_name = '不能合并';
  finish(detail); await job;
  assert.equal(read('server.entries[0].zh_name'), entries[0].zh_name);
  assert.equal(read('server.state_revision'), state.state_revision);
  if (change === 'dialog') {
    assert.equal(ui.get('binder-modal').open,true);
    ui.get('binder-modal').close();
    slow = false;
    state.entries[0].zh_name = '关窗后译名';
    await ui.timers.find(t => t.ms === 3000).fn();
    assert.equal(read('model.entries[0].zh_name'),'关窗后译名');
  } else assert.equal(ui.timers.filter(t => t.ms === 3000).length, 0);
});

test('缺少 prefetching 时不调度；挂起取消预热，恢复重启，弹窗最多等待八轮', async () => {
  const idle = await panel();
  assert.equal(idle.timers.filter(t => t.ms === 1500).length, 0);
  const ui = await panel({state:{...snapshot(),prefetching:true}, id:'all'});
  const first = ui.timers.find(t => t.ms === 1500);
  ui.owner.onSuspend();
  assert.ok(first.cleared);
  const before = ui.requests.length;
  await first.fn(); assert.equal(ui.requests.length, before);
  ui.owner.onResume(); await wait();
  const rounds = () => ui.timers.filter(t => t.ms <= 6000 && !t.cleared);
  assert.equal(rounds().length, 1);
  assert.equal(ui.requests.at(-1).url.searchParams.has('priority'), false);
  ui.get('binder-modal').showModal();
  const count = ui.requests.length;
  for (let i=0; i<8; i++) await rounds()[i].fn();
  assert.equal(rounds().length, 8);
  assert.equal(ui.requests.length, count);
});

test('持续预热且展示字段无变化时，八次实拉后无待运行定时器，全程不重绘', async t => {
  const ui = await panel({state:{...snapshot(),prefetching:true}});
  const render = t.mock.method(ui.ctx,'render');
  const detailReads = () => ui.requests.filter(r => r.url.pathname === '/api/binder').length;
  const start = detailReads();
  const queue = () => ui.timers.filter(timer => timer.ms !== 60000 && !timer.cleared);
  for (const delay of [1500,3000,5000,6000,6000,6000,6000,6000]) {
    const timers = queue();
    assert.equal(timers.length,1);
    const [timer] = timers;
    assert.equal(timer.ms,delay);
    timer.cleared = true; // A one-shot timer leaves the queue before its callback runs.
    await timer.fn();
  }
  assert.equal(detailReads() - start,8);
  assert.equal(queue().length,0);
  assert.equal(render.mock.callCount(),0);
});

for (const separate of [false,true]) test('牌册详情 · ' + (separate ? '冷缓存补齐指定版本双面图并按面显示标题' : '共图多面牌显示完整中英文名'), async () => {
  const card = {en_name:'Front // Back',zh_name:'正面 // 背面',separate_images:separate,
    faces:[{name:'Front',printed_name:'正面',image_url_en:'/api/image?id=generic-front'},
      {name:'Back',printed_name:'背面',image_url_en:'/api/image?id=generic-back'}]};
  const state = {...snapshot(),prefetching:separate};
  const entry = makeEntry('ac',card.en_name,1,{set_code:'tst',collector_number:'42',
    separate_images:false,printing_image_url:null,printing_image_url_back:null});
  state.entries = [entry];
  const ui = await listPanel({state,cardDetail:card});
  ui.ctx.window.__MTG_HOST__.imageFetch = async path => {
    const q = new URL(path,ui.ctx.location).searchParams;
    return new Response([q.get('set'),q.get('cn'),q.get('face')].join('/'));
  };
  if (separate) {
    const front = '/api/image?set=tst&cn=42&face=';
    Object.assign(entry,{separate_images:true,printing_image_url:front+'0',printing_image_url_back:front+'1'});
    state.prefetching = false;
    await ui.timers.find(t => t.ms === 1500).fn();
    assert.equal(runInNewContext('model.entries[0].separate_images',ui.ctx),true);
  }
  await ui.find(card.en_name).click();
  assert.equal(ui.get('card-modal').open,true);
  const titles = () => ['title','subtitle'].map(id => ui.get(id).textContent);
  assert.equal(ui.get('flip').hidden,!separate);
  if (separate) {
    assert.deepEqual(titles(),['正面','Front']);
    await wait();
    assert.equal(await (await fetch(ui.get('art').src)).text(),'tst/42/0');
    ui.get('flip').click();
    assert.deepEqual(titles(),['背面','Back']);
    await wait();
    assert.equal(ui.get('art-printing').attrs['aria-pressed'],'true');
    assert.equal(await (await fetch(ui.get('art').src)).text(),'tst/42/1');
  } else assert.deepEqual(titles(),[card.zh_name,card.en_name]);
  ui.get('dismiss').click();
});

test('牌册编辑弹窗中带前导零编号自动匹配无前导零印刷下拉项并保留原输入值', async () => {
  const state = snapshot();
  state.entries = [makeEntry('az','Alpha',1,{set_code:'cmm',collector_number:'0410',lang:'zhs',finish:'foil'})];
  const p = await panel({state});
  p.get('view-list').click();
  p.find('编辑').click();
  await wait();
  assert.equal(p.get('set-code').value,'cmm');
  assert.equal(p.get('collector-number').value,'0410');
  assert.equal(p.get('printings').value,'0');
  assert.equal(p.get('lang').disabled,false);
  assert.equal(p.get('lang').value,'zhs');
  assert.equal(p.get('finish').value,'foil');
});

test('颜色按钮有无障碍名称，刷新保留选择并恢复图标，列表费用和卡图独立', async () => {
  const { get, chip, ctx, rendered } = await listPanel();
  const extract = ctx.window.MTGManaSymbols.extractText;
  assert.deepEqual(get('colors').children.map(b => b.attrs['aria-label']), ['白 W','蓝 U','黑 B','红 R','绿 G','无色 C']);
  const cost = rendered().find(n => n.className === 'mana-cost' && n.children.length === 5);
  assert.equal(extract(cost), '{1}{R} // {6}{G}');
  const icon = cost.querySelector('img.mana-icon');
  ctx.putImage(cost, 'blob:art');
  assert.equal(cost.querySelector('img.card-art').src, 'blob:art');
  assert.equal(cost.querySelector('img.mana-icon'), icon);
  const blue = chip('colors', 'U');
  blue.click();
  blue.querySelector('img.mana-icon').onerror();
  assert.equal(blue.querySelector('.mana-fallback').textContent, '{U}');
  await get('reload').click();
  const fresh = chip('colors', 'U');
  assert.equal(fresh.attrs['aria-pressed'], 'true');
  assert.equal(fresh.attrs['aria-label'], '蓝 U');
  assert.match(fresh.querySelector('img.mana-icon').src, /code=U&refresh=1/);
});

test('牌册弹窗费用、标识色、规则和复制保留原文，刷新重试', async () => {
  const cardDetail = { id:'id', en_name:'Sol Ring', color_identity:'C',
    faces:[{ name:'Sol Ring', mana_cost:'{1}', oracle_text:'{T}: Add {C}{C}.' }] };
  const { ctx, get } = await panel({ cardDetail });
  await ctx.openCard('Sol Ring', false, entries[1]);
  assert.equal(get('mana').querySelector('img.mana-icon').alt, '{1}');
  assert.equal(get('traits').querySelector('img.mana-icon').title, '无色 {C}');
  get('rule-text').querySelector('img.mana-icon').onerror();
  let copied;
  ctx.navigator = { clipboard: { writeText: text => { copied = text; } } };
  await get('copy').click();
  assert.equal(copied, '英文 Oracle\n{T}: Add {C}{C}.');
  await get('refresh').click();
  assert.match(get('rule-text').querySelector('img.mana-icon').src, /code=T&refresh=1/);
});

test('嵌入帧内未开 inPlaceNav 时套牌链接与弹窗单卡链接走 _self，帧内无法开弹窗', async () => {
  const cardVault = { found: true, owned: true,
    own_deck_cards: [{ deck_id: '01', deck_title: '测试套', physical_status: 'genuine', qty: 1, printings: [] }],
    friend_deck_cards: [], binder_items: [], idle_proxies: [], in_transit_items: [], precon_maybe_items: [] };
  const p = await listPanel({ state: deckSnapshot(), framed: true, cardVault });
  await p.find('阳光戒指 · Sol Ring').click();
  assert.equal(p.get('card-modal').open, true);
  const single = p.get('open-single');
  assert.match(single.href, /card=Sol\+Ring/);
  assert.equal(single.target, '_self');
  assert.equal(single.onclick, null);
  const deckA = allNodes(p.get('assets')).find(n => n.tag === 'a' && n.textContent.includes('测试套'));
  assert.ok(deckA, '套牌链接存在');
  assert.equal(deckA.href, '/decks?deck=01&project=p');
  assert.equal(deckA.target, '_self');
  p.get('dismiss').click();
  p.owner.onCommand({ action: 'focus_binder', binderId: 'decks' });
  const poolDeckLink = p.rendered().find(n => n.tag === 'a' && n.className === 'deck-link');
  assert.ok(poolDeckLink, '套牌池套牌链接存在');
  assert.equal(poolDeckLink.target, '_self');
});

test('顶层页未开 inPlaceNav 时套牌链接仍走单例窗口目标', async () => {
  const cardVault = { found: true, owned: true,
    own_deck_cards: [{ deck_id: '01', deck_title: '测试套', physical_status: 'genuine', qty: 1, printings: [] }],
    friend_deck_cards: [], binder_items: [], idle_proxies: [], in_transit_items: [], precon_maybe_items: [] };
  const p = await listPanel({ cardVault });
  await p.find('阳光戒指 · Sol Ring').click();
  const deckA = allNodes(p.get('assets')).find(n => n.tag === 'a' && n.textContent.includes('测试套'));
  assert.ok(deckA, '套牌链接存在');
  assert.equal(deckA.target, 'mtg-viewer:decks:p');
});

test('断连横幅说明如何唤醒服务及在端口变化后打开面板', () => {
  assert.equal(html.match(/<section id="server-offline"[^>]*>([^<]+)<\/section>/)?.[1],
    '本地查牌服务已断开，正在尝试自动重连（未保存草稿已保留）。刷新浏览器无法唤醒已退出的服务，请在对话中调用一次查牌或牌册状态工具。原端口恢复后本页将自动重连；若端口已更换，请使用工具返回的新面板链接。');
});

for (const dirty of [false, true]) test('牌册弹窗被拦时顶栏、套牌池和单卡链接' +
  (dirty ? '保留草稿与编辑权，仍可在新窗口打开' : '同窗跳转并保留弹窗'), async () => {
  const p = await panel({ state: deckSnapshot(), id: 'all', skipSse: false });
  const { get, controller, ctx, listeners } = p;
  if (dirty) p.find('+').click();
  const draft = p.storage.get(storageKey);
  const unload = listeners.get('beforeunload');
  const reports = () => p.requests.filter(r => r.url.pathname === '/api/viewer-page').map(r => r.body);
  const stream = p.requests.find(r => r.url.pathname === '/api/events').opts.signal;
  const original = ctx.location.href;
  const allowed = controller.openPeer;
  controller.openPeer = () => false;
  const msg = '请先保存或放弃牌册草稿，再切换页面。';
  function click(link) {
    const event = { button: 0, preventDefault() { this.defaultPrevented = true; } };
    link.onclick(event);
    assert.equal(event.defaultPrevented, true);
  }
  function checkBlocked(link, path) {
    get('binder-status').textContent = '';
    click(link);
    assert.equal(ctx.location.href, dirty ? original : 'http://localhost' + path);
    assert.equal(get('binder-status').textContent, dirty ? msg : '');
    ctx.location.href = original;
  }
  checkBlocked(get('nav-card'), '/?project=p');
  checkBlocked(get('nav-decks'), '/decks?project=p');
  const deck = p.rendered().find(n => n.tag === 'a' && n.textContent === '10 · 火花');
  assert.equal(deck.target, controller.windowTarget('decks'));
  assert.equal(deck.rel, undefined);
  checkBlocked(deck, '/decks?deck=10&project=p');
  await p.find('阳光戒指 · Sol Ring').click();
  const single = get('open-single');
  checkBlocked(single, '/?card=Sol+Ring&project=p');
  assert.equal(get('card-modal').open, true);
  assert.equal(get('status').textContent, dirty ? msg : '');
  if (dirty) {
    function checkDraft() {
      assert.ok(draft && unload);
      assert.equal(p.storage.get(storageKey), draft);
      assert.equal(p.owner.canYield(), false);
      assert.equal(listeners.get('beforeunload'), unload);
      assert.equal(stream.aborted, false);
      assert.deepEqual(reports(), [{ pageId: controller.pageId, kind: 'binders', busy: true }]);
    }
    checkDraft();
    controller.openPeer = allowed;
    click(single);
    assert.deepEqual(structuredClone(p.peers.at(-1)), ['card', '/?card=Sol+Ring&project=p', { action: 'focus_card', card: 'Sol Ring' }]);
    assert.equal(get('card-modal').open, false);
    assert.equal(ctx.location.href, original);
    checkDraft();
  }
});

for (const dialog of [null,'entry-modal','binder-modal','slot-modal']) {
  test('deck_updated 只更新套牌池并保留完整草稿 · ' + (dialog || '立即刷新'), async () => {
    const state = deckSnapshot();
    const p = await listPanel({state,skipSse:false});
    p.find('+').click();
    const draft = p.storage.get(storageKey);
    p.change('binder-select','decks');
    const reads = () => p.requests.filter(r => r.url.pathname === '/api/binder');
    const start = reads().length;
    if (dialog) p.get(dialog).showModal();
    state.entries.at(-1).qty = 5;
    state.deck_pool_revision = 'f'.repeat(64);
    p.sendEvent('deck_updated',{deck_id:'2',revision:state.deck_pool_revision});
    await wait();
    if (dialog) {
      assert.equal(reads().length,start);
      p.get(dialog).close(); await wait();
    }
    assert.equal(reads().length,start+1);
    assert.equal(reads().at(-1).url.searchParams.get('id'),'decks');
    assert.match(p.get('shown').textContent,/总计 7 张/);
    p.change('binder-select',bid);
    assert.match(p.get('shown').textContent,/总计 7 张/);
    assert.equal(p.storage.get(storageKey),draft);
  });
}

test('迟到的完整快照不能覆盖较新的套牌池',async () => {
  const state = deckSnapshot();
  let hold = false, release;
  const p = await panel({state,skipSse:false,id:'decks',readDetail(id) {
    if (id === 'decks') return {...state,entries:state.entries.filter(e => e.entry_kind === 'deck')};
    if (!hold) return state;
    const old = structuredClone(state);
    return new Promise(resolve => { release = () => resolve(old); });
  }});
  hold = true;
  const old = p.ctx.reload();
  await wait();
  state.entries.at(-1).qty = 5;
  state.deck_pool_revision = 'f'.repeat(64);
  p.sendEvent('deck_updated',{deck_id:'2'});
  await wait();
  assert.match(p.get('shown').textContent,/总计 7 张/);
  release(); await old;
  assert.match(p.get('shown').textContent,/总计 7 张/);
  assert.equal(runInNewContext('server.deck_pool_revision',p.ctx),state.deck_pool_revision);
});

test('完整读取发出后打开条目弹窗，窗内响应不落地，关窗补读最新牌册',async () => {
  const state = snapshot(), reads = [];
  let hold = false, release;
  const p = await listPanel({state,readDetail(id) {
    reads.push(id);
    if (!hold) return state;
    hold = false;
    const captured = structuredClone(state);
    return new Promise(resolve => { release = () => resolve(captured); });
  }});
  const start = reads.length;
  state.entries[0].qty = 4;
  state.state_revision = 'b'.repeat(64);
  hold = true;
  const reload = p.get('reload').click();
  await wait();
  p.find('编辑').click();
  assert.ok(p.get('entry-modal').open);
  release(); await reload;
  assert.deepEqual(reads.slice(start),['all']);
  assert.match(p.get('shown').textContent,/总计 6 张/);
  state.entries[0].qty = 5;
  state.state_revision = 'c'.repeat(64);
  p.get('entry-modal').close(); await wait();
  assert.deepEqual(reads.slice(start),['all','all']);
  assert.equal(runInNewContext('server.state_revision',p.ctx),state.state_revision);
  assert.match(p.get('shown').textContent,/总计 9 张/);
});

test('无草稿开窗收到双事件后提交条目，保留新草稿、显示冲突并只刷新套牌池',async () => {
  const state = deckSnapshot(), original = state.state_revision;
  const p = await panel({state,skipSse:false,id:'pool'});
  const reads = () => p.requests.filter(r => r.url.pathname === '/api/binder').map(r => r.url.searchParams.get('id'));
  const start = reads().length;
  p.find('编辑').click();
  assert.ok(p.get('entry-modal').open);
  assert.equal(p.storage.has(storageKey),false);
  state.entries.find(e => e.entry_id === 'be_ad').qty = 8;
  state.entries.at(-1).qty = 5;
  state.state_revision = 'b'.repeat(64);
  state.deck_pool_revision = 'f'.repeat(64);
  p.sendEvent('deck_updated',{deck_id:'2',revision:state.deck_pool_revision});
  p.sendEvent('binder_updated',{revision:state.state_revision});
  await wait();
  assert.equal(reads().length,start);
  p.change('qty',3);
  p.submit('entry-form');
  assert.equal(p.get('entry-modal').open,false);
  const draft = p.storage.get(storageKey);
  assert.equal(JSON.parse(draft).revision,original);
  assert.deepEqual(p.items().map(i => i.op),[{op:'update_entry',entry_id:'be_ad',qty:3}]);
  await wait();
  assert.equal(p.storage.get(storageKey),draft);
  assert.equal(p.get('external-update-banner').hidden,false);
  assert.equal(runInNewContext('server.state_revision',p.ctx),original);
  assert.match(p.get('shown').textContent,/总计 3 张/);
  assert.equal(runInNewContext('server.deck_pool_revision',p.ctx),state.deck_pool_revision);
  assert.deepEqual(reads().slice(start),['decks']);
  p.change('binder-select','decks');
  assert.match(p.get('shown').textContent,/总计 7 张/);
});

test('无草稿开窗时套牌取走最后一张现货，关窗合并双事件并完整刷新',async () => {
  const state = deckSnapshot();
  state.entries = state.entries.filter(e => e.entry_id !== 'be_ad');
  const p = await panel({state,skipSse:false});
  const reads = () => p.requests.filter(r => r.url.pathname === '/api/binder').map(r => r.url.searchParams.get('id'));
  const start = reads().length;
  p.get('edit-binder').click();
  assert.ok(p.get('binder-modal').open);
  assert.equal(p.storage.has(storageKey),false);
  const last = state.entries.find(e => e.entry_id === 'be_ab');
  state.entries = state.entries.filter(e => e !== last);
  state.entries.push({...state.entries.at(-1),entry_id:'de_sol',en_name:last.en_name,physical_status:'genuine'});
  state.state_revision = 'b'.repeat(64);
  state.deck_pool_revision = 'f'.repeat(64);
  p.sendEvent('deck_updated',{deck_id:'2'});
  p.sendEvent('binder_updated',{revision:state.state_revision});
  await wait();
  assert.equal(reads().length,start);
  assert.match(p.get('shown').textContent,/总计 6 张/);
  p.get('binder-modal').close(); await wait();
  assert.deepEqual(reads().slice(start),['all']);
  assert.match(p.get('shown').textContent,/总计 5 张/);
  assert.ok(!p.get('groups').textContent.includes('Sol Ring'));
  p.change('binder-select','decks');
  assert.match(p.get('groups').textContent,/Sol Ring/);
  assert.equal(runInNewContext('server.state_revision',p.ctx),state.state_revision);
});

test('保存回读期间草稿已清空，双事件在保存结束后补读完整库存',async () => {
  const state = deckSnapshot();
  let hold = false, release;
  const reads = [];
  const p = await listPanel({state,skipSse:false,readDetail(id) {
    reads.push(id);
    if (!hold) return state;
    hold = false;
    const saved = structuredClone(state);
    return new Promise(resolve => { release = () => resolve(saved); });
  }});
  p.find('+').click();
  await p.get('draft-preview').click();
  hold = true;
  const save = p.get('confirm-save').click();
  await wait();
  assert.equal(p.storage.has(storageKey),false);
  const start = reads.length;
  state.entries = state.entries.filter(e => e.entry_id !== 'be_ab');
  state.state_revision = 'b'.repeat(64);
  state.deck_pool_revision = 'f'.repeat(64);
  p.sendEvent('deck_updated',{deck_id:'2'});
  p.sendEvent('binder_updated',{revision:state.state_revision});
  await wait();
  assert.equal(reads.length,start);
  release(); await save; await wait();
  assert.deepEqual(reads.slice(start),['all']);
  assert.equal(runInNewContext('server.state_revision',p.ctx),state.state_revision);
  assert.equal(runInNewContext('server.deck_pool_revision',p.ctx),state.deck_pool_revision);
});

test('保存忙态结束时补读套牌池',async () => {
  let release;
  const p = await listPanel({state:deckSnapshot(),skipSse:false,response:()=>new Promise(resolve => { release = resolve; })});
  p.find('+').click();
  const draft = p.storage.get(storageKey);
  const preview = p.get('draft-preview').click();
  const reads = () => p.requests.filter(r => r.url.pathname === '/api/binder' && r.url.searchParams.get('id') === 'decks');
  p.sendEvent('deck_updated',{deck_id:'2'}); await wait();
  assert.equal(reads().length,0);
  release(reply({})); await preview; await wait();
  assert.equal(reads().length,1);
  assert.equal(p.storage.get(storageKey),draft);
});

for (const code of ['EXTERNAL_DRIFT',undefined]) test('牌册写路径按业务码分流 409 · ' + (code || '项目冲突'),async () => {
  const p = await listPanel({skipSse:false,response:()=>reply({error:'保存失败',error_code:code},409)});
  p.find('+').click();
  const draft = p.storage.get(storageKey);
  await p.get('draft-preview').click();
  assert.equal(p.get('conflict').hidden,Boolean(code));
  assert.equal(runInNewContext('connection.conflict',p.ctx),!code);
  assert.equal(p.storage.get(storageKey),draft);
  if (code) {
    p.sendEvent('binder_updated',{revision:'b'.repeat(64)}); await wait();
    assert.equal(p.get('external-update-banner').hidden,false);
  }
});

test('修订号未变化时窗内拦下完整读取，提交草稿不误报外部冲突',async () => {
  const state = snapshot();
  let hold = false, release;
  const p = await listPanel({state,readDetail() {
    if (!hold) return state;
    hold = false;
    const captured = structuredClone(state);
    return new Promise(resolve => { release = () => resolve(captured); });
  }});
  hold = true;
  const reload = p.get('reload').click();
  await wait();
  p.find('编辑').click();
  assert.ok(p.get('entry-modal').open);
  release(); await reload;
  p.change('qty',3);
  p.submit('entry-form');
  await wait();
  assert.equal(p.get('external-update-banner').hidden,true);
  assert.equal(p.storage.has(storageKey),true);
});

test('禁用 SSE 时窗内轮询仅见套牌池变化，提交草稿关窗后仍补刷套牌池',async () => {
  const state = deckSnapshot();
  const p = await panel({state,skipSse:true,id:'pool'});
  p.find('编辑').click();
  assert.ok(p.get('entry-modal').open);
  state.entries.at(-1).qty = 5;
  state.deck_pool_revision = 'f'.repeat(64);
  await runInNewContext('poll()',p.ctx);
  p.change('qty',3);
  p.submit('entry-form');
  await wait();
  assert.equal(p.get('external-update-banner').hidden,true);
  assert.equal(runInNewContext('server.deck_pool_revision',p.ctx),state.deck_pool_revision);
  p.change('binder-select','decks');
  assert.match(p.get('shown').textContent,/总计 7 张/);
});

test('带草稿重开首次读取返回前收到休眠，休眠补偿读取仍加载快照并保留预演能力',async () => {
  const state = snapshot(), storage = new Map();
  storage.set(storageKey,JSON.stringify({
    revision:state.state_revision,
    items:[{id:'1',op:{op:'update_entry',entry_id:'be_ab',qty:3},base:{qty:2}}],
  }));
  let calls = 0, releaseFirst;
  const p = await panel({state,storage,skipSse:false,readDetail() {
    calls++;
    if (calls === 1) return new Promise(resolve => { releaseFirst = () => resolve(structuredClone(state)); });
    return structuredClone(state);
  }});
  // Wait for first read to be in flight, then trigger dormant takeover before it resolves.
  await wait();
  p.sendEvent('superseded',{reason:'superseded_dirty'});
  await wait();
  releaseFirst?.();
  await wait();
  assert.equal(runInNewContext('server.state_revision',p.ctx),state.state_revision);
  assert.equal(p.get('draft-preview').disabled,false);
});

test('带草稿首次读取在途时收到套牌池更新与同版本事件，不取消首读且完成后补刷套牌池',async () => {
  const state = deckSnapshot(), storage = new Map();
  storage.set(storageKey,JSON.stringify({
    revision:state.state_revision,
    items:[{id:'1',op:{op:'update_entry',entry_id:'be_ab',qty:3},base:{qty:2}}],
  }));
  let calls = 0, releaseFirst;
  const p = await panel({state,storage,skipSse:false,readDetail(id) {
    calls++;
    if (calls === 1 && id === 'all') {
      const captured = structuredClone(state);
      return new Promise(resolve => { releaseFirst = () => resolve(captured); });
    }
    return structuredClone(state);
  }});
  await wait();
  state.entries.at(-1).qty = 5;
  state.deck_pool_revision = 'f'.repeat(64);
  p.sendEvent('deck_updated',{deck_id:'2',revision:state.deck_pool_revision});
  p.sendEvent('binder_updated',{revision:state.state_revision});
  await wait();
  assert.equal(p.get('external-update-banner').hidden,true);
  releaseFirst();
  await wait();
  assert.equal(runInNewContext('server.state_revision',p.ctx),state.state_revision);
  assert.equal(runInNewContext('server.deck_pool_revision',p.ctx),state.deck_pool_revision);
  assert.equal(p.get('draft-preview').disabled,false);
  assert.equal(p.get('external-update-banner').hidden,true);
});

const pocketsOf = ui => ui.get('groups').querySelectorAll('.pocket');
const traysOf = ui => ui.get('tray-grid').children;
const readModel = ui => structuredClone(runInNewContext('model.entries',ui.ctx));
const ordered = ui => structuredClone(runInNewContext(
  'occupants(model.entries,{binder_id:scope,page:1,pocket:1}).flatMap(row => Array(row.qty).fill(row.en_name))',ui.ctx));
function replaceCopy(ui,i) {
  traysOf(ui)[i].querySelector('.replace').click();
  ui.get('stock-grid').querySelector('.candidate').click();
  ui.get('confirm-pick').click();
}

function enablePocketMotion(p) {
  const {document,window} = p.ctx;
  let finish;
  const finished = new Promise(resolve => { finish = resolve; });
  function animate(frames) { this.frames = frames; return {finished,cancel(){}}; }
  Object.assign(window,{innerWidth:375,innerHeight:700});
  document.body = element('body');
  p.get('slot-modal').animate = animate;
  pocketsOf(p)[0].querySelector('.picture').animate = animate;
  p.get('tray-grid').parentNode.rect = {top:100,bottom:600};
  document.createElement = function create(tag) {
    const node = element(tag);
    node.animate = animate;
    node.getBoundingClientRect = () => node.classList.contains('picture')
      ? {left:200,top:240,width:126,height:176,bottom:416} : {width:0,height:0};
    node.cloneNode = deep => {
      const copy = Object.assign(create(tag),{className:node.className,src:node.src,dataset:{...node.dataset}});
      if (deep && node.children.length) copy.append(...node.children.map(n => n.cloneNode(true)));
      else copy.textContent = node.textContent;
      return copy;
    };
    return node;
  };
  return finish;
}

test('首次展开不等卡图，飞牌复用原牌迟到的图，动画中断后不再更新副本',async () => {
  for (const interrupted of [false,true]) {
    const p = await panel(), finish = enablePocketMotion(p);
    let release, reads = 0;
    p.ctx.window.__MTG_HOST__.imageFetch = () => {
      reads++;
      return new Promise(resolve => { release = () => resolve(new Response('art')); });
    };
    pocketsOf(p)[0].querySelector('.picture').rect = {left:50,top:150,width:63,height:88};
    p.find('展开').click();
    const original = traysOf(p).at(-1).querySelector('.tray-art');
    const flights = p.get('slot-modal').querySelectorAll('.pocket-flight');
    assert.equal(flights[0].querySelector('.placeholder').textContent,'海岛圣域');
    assert.equal(flights.at(-1).querySelector('.placeholder').textContent,'阳光戒指');
    p.intersect();
    if (interrupted) p.listeners.get('pointerdown')();
    release(); await wait();
    const src = original.querySelector('img.card-art').src;
    assert.match(src,/^blob:/);
    assert.equal(flights.at(-1).querySelector('img.card-art')?.src,interrupted ? undefined : src);
    assert.equal(flights[0].querySelector('img.card-art'),undefined);
    assert.equal(reads,1);
    p.get('slot-close').click();
    original.isConnected = false; // The VM only detaches direct children of the grid.
    assert.equal(await (await fetch(src)).text(),'art');
    finish(); await wait();
    assert.equal(p.observed.size,0);
    await assert.rejects(fetch(src),TypeError);
  }
});

test('替换先飞到顶栏未入册，顶栏滚出视口时才使用弹窗中的备用标签',async () => {
  for (const offscreen of [false,true]) {
    const p = await panel({narrow:offscreen}), finish = enablePocketMotion(p);
    p.get('scope-pool').rect = {left:30,top:offscreen ? -80 : 40,width:80,height:32};
    p.get('pocket-add').rect = {left:255,top:110,width:60,height:32};
    p.find('展开').click();
    replaceCopy(p,1);
    const slot = p.get('slot-modal'), dock = slot.querySelector('.pocket-dock');
    assert.equal(dock.style.left,offscreen ? '255px' : '30px');
    const out = slot.querySelectorAll('.pocket-flight').find(n => n.dataset.flight === 'out');
    const [,dx,dy] = out.frames.at(-1).transform.match(/^translate\((.+?)px,(.+?)px\)/);
    assert.deepEqual([Math.round(263+Number(dx)),Math.round(328+Number(dy))],offscreen ? [285,126] : [70,56]);
    finish(); await wait();
  }
});

test('实体直链宽双窄单，末格按行编号，主动选择的浏览方式在切换和刷新后保留',async () => {
  for (const narrow of [false,true]) for (const [r,c,label] of [[3,3,'C3'],[4,3,'D3'],[3,4,'C4'],[8,1,'H1'],[1,8,'A8'],[4,4,'D4']]) {
    const state = snapshot();
    Object.assign(state.binders[0],{page_rows:r,page_cols:c});
    state.entries[0].pocket = r*c;
    const ui = await panel({state,narrow});
    assert.equal(ui.get('view-binder').attrs['aria-pressed'],'true');
    assert.equal(ui.get('spread-mode').value,narrow ? 'single' : 'spread');
    assert.equal(pocketsOf(ui).length,r*c*(narrow ? 1 : 2));
    const cell = pocketsOf(ui)[r*c-1];
    assert.equal(cell.querySelector('.coordinate').textContent,label);
    assert.equal(cell.dataset.cover,'be_aa');
    cell.querySelector('.expand').click();
    assert.equal(ui.get('slot-heading').textContent,'P01 · '+label+' · 2 张');
    ui.get('slot-close').click();
    assert.equal(cell.focused,true);
    ui.change('spread-mode','book'); ui.get('view-grid').click();
    ui.get('scope-pool').click();
    assert.ok(ui.get('pager').hidden);
    ui.change('binder-select',bid); await ui.get('reload').click();
    assert.equal(ui.get('view-grid').attrs['aria-pressed'],'true');
    ui.get('view-binder').click();
    assert.equal(ui.get('spread-mode').value,'book');
  }
});

test('保留页码和格号：3×3 改为 3×4 时预告第 4 格从 B1 变为 A4，重排不显示该提示',async () => {
  const state = snapshot();
  Object.assign(state.binders[0],{page_rows:3,page_cols:3});
  state.entries[2].page = 1; state.entries[2].pocket = 4;
  const ui = await panel({state}), {get,change} = ui;
  assert.match(html,/<option value="preserve">保留页码和格号<\/option>/);
  get('edit-binder').click();
  ui.find('12 格 · 4×3',get('presets')).click();
  assert.equal(get('capacity-warning').textContent,'');
  ui.find('12 格 · 3×4',get('presets')).click();
  const hint = get('capacity-warning').textContent;
  assert.match(hint,/从左到右、从上到下.*P01 第 4 格将从 B1 变为 A4/);
  change('layout','reflow','oninput');
  assert.equal(get('capacity-warning').textContent,'');
  change('layout','preserve','oninput');
  assert.equal(get('capacity-warning').textContent,hint);
  ui.submit('binder-form');
  assert.equal(ui.items()[0].op.layout_mode,'preserve');
  assert.equal(pocketsOf(ui)[3].dataset.cover,'be_ac');
  assert.equal(pocketsOf(ui)[3].querySelector('.coordinate').textContent,'A4');
});

test('缩容提示保留超界数量，仅用范围内坐标变化的非空格举例',async () => {
  const state = snapshot();
  Object.assign(state.binders[0],{page_rows:3,page_cols:3});
  state.entries[1].pocket = 9;
  Object.assign(state.entries[2],{page:2,pocket:6});
  const {get,change,submit} = await panel({state});
  get('edit-binder').click();
  change('cols',2,'oninput');
  assert.match(get('capacity-warning').textContent,/1 条超出新容量（1 张）。.*P02 第 6 格将从 B3 变为 C2/);
  submit('binder-form');
  assert.ok(get('binder-modal').open);
  change('pages',1,'oninput');
  assert.equal(get('capacity-warning').textContent,'2 条超出新容量（4 张）。请选择重排、扩大容量或移回牌仓。');
});

test('每页 12 格上限同时约束创建和更新，允许两种方向与自定义',async () => {
  for (const id of ['new-binder','edit-binder']) {
    const p = await panel();
    p.get(id).click(); p.change('binder-name','自定册');
    for (const [rows,cols] of [[4,4],[0,2],[9,1],[1,9],[3,4.1]]) {
      p.change('rows',rows,'oninput'); p.change('cols',cols,'oninput');
      assert.equal(p.get('binder-submit').disabled,true);
      p.submit('binder-form');
      assert.equal(p.storage.has(storageKey),false);
    }
    for (const preset of ['9 格 · 3×3','12 格 · 4×3','12 格 · 3×4']) {
      p.find(preset,p.get('presets')).click();
      assert.equal(p.get('binder-submit').disabled,false);
    }
    p.change('rows',6,'oninput'); p.change('cols',1,'oninput');
    p.submit('binder-form');
    assert.deepEqual([p.items()[0].op.page_rows,p.items()[0].op.page_cols],[6,1]);
  }
});

test('散牌默认网格保留数量和版本编辑入口，实体格按张切换到精确印次',async () => {
  const p = await panel({id:''});
  assert.equal(p.get('view-grid').attrs['aria-pressed'],'true');
  assert.equal(p.get('binder-select').value,'pool');
  p.find('+').click(); assert.equal(p.items()[0].op.qty,3);
  p.find('编辑').click(); assert.equal(p.get('qty').value,3);
  p.get('entry-modal').close(); p.get('draft-undo').click();
  p.change('binder-select',bid);
  const cell = pocketsOf(p)[0];
  assert.equal(cell.querySelector('.quantity').textContent,'×3');
  await cell.querySelector('.magnify').click();
  assert.equal(p.get('position').textContent,'第 1 / 3 张');
  await p.get('next').click();
  assert.equal(p.get('position').textContent,'第 2 / 3 张');
  await p.get('next').click();
  assert.equal(p.get('position').textContent,'第 3 / 3 张');
  assert.equal(runInNewContext('selectedSlot.collector_number',p.ctx),'410');
  assert.equal(p.get('art-printing').attrs['aria-pressed'],'true');
  p.get('dismiss').click(); cell.querySelector('.expand').click();
  assert.equal(traysOf(p).length,3);
  assert.match(traysOf(p)[1].querySelector('.tray-name').textContent,/第 2 张/);
  await traysOf(p)[1].querySelector('.tray-art').click();
  assert.equal(p.get('position').textContent,'第 2 / 3 张');
  p.get('dismiss').click();
  assert.equal(p.get('slot-modal').open,true);
  assert.equal(p.storage.size,0);
});

test('同叠内部等效移动不拆分，插入叠中只拆落点，设封面与末张回仓可逐步撤销',async () => {
  const state = snapshot(); state.entries[0].qty = 20;
  const p = await panel({state});
  p.find('展开').click();
  traysOf(p)[1].querySelector('.rank').click();
  assert.equal(p.storage.has(storageKey),false);
  p.find('←',traysOf(p)[20]).click();
  const [split,reorder] = p.items().map(i => i.op);
  assert.equal(p.items().length,2);
  assert.deepEqual(split,{op:'split_entry',entry_id:'be_aa',tmp_id:split.tmp_id,qty:1});
  assert.deepEqual(reorder.entry_ids,['be_aa','be_ab',split.tmp_id]);
  assert.equal(ordered(p)[19],'Sol Ring');
  traysOf(p)[19].querySelector('.rank').click();
  assert.equal(pocketsOf(p)[0].dataset.cover,'be_ab');
  p.get('slot-close').click();
  await p.find('放大').click(); assert.equal(runInNewContext('selectedSlot.entry_id',p.ctx),'be_ab');
  p.get('dismiss').click(); p.find('展开').click();
  p.get('slot-undo').click();
  assert.equal(pocketsOf(p)[0].dataset.cover,'be_aa');
  p.get('slot-undo').click();
  assert.equal(p.storage.has(storageKey),false);
  traysOf(p)[0].querySelector('.remove').click();
  assert.deepEqual(p.items().map(i => i.op.op),['split_entry','move_entry']);
  assert.equal(ordered(p).length,20);
  assert.equal(readModel(p).filter(e => !e.binder_id).reduce((sum,e) => sum+e.qty,0),3);
  assert.equal(p.items().at(-1).op.binder_id,null);
  p.get('slot-close').click(); p.get('draft-undo').click();
  assert.deepEqual(readModel(p),state.entries);
});

test('逐张替换需要明确确认，回放拆分批次，排除只读套牌，移除最后一张仍可从牌仓补入',async () => {
  const state = deckSnapshot();
  state.entries[0].qty = 4;
  state.entries[3].en_name = 'Stock';
  const storage = new Map();
  let p = await panel({state,storage});
  p.find('展开').click();
  traysOf(p)[1].querySelector('.replace').click();
  assert.equal(p.get('stock-grid').children.length,1);
  assert.equal(p.get('confirm-pick').disabled,true);
  p.get('stock-grid').children[0].click();
  assert.equal(p.get('confirm-pick').disabled,false);
  p.change('stock-search','other','oninput');
  assert.equal(p.get('confirm-pick').disabled,true);
  p.get('cancel-pick').click();
  assert.equal(storage.has(storageKey),false);
  replaceCopy(p,1);
  const items = p.items(), ops = items.map(i => i.op);
  assert.deepEqual(ops.map(o => o.op),['split_entry','move_entry','split_entry','split_entry','move_entry','reorder_slot']);
  assert.equal(new Set(items.map(i => i.group)).size,1);
  assert.deepEqual(ops.at(-1).entry_ids,['be_aa',ops[2].tmp_id,ops[3].tmp_id,'be_ab']);
  assert.equal(ops[1].entry_id,ops[0].tmp_id);
  assert.equal(ops[1].binder_id,null);
  assert.equal(ops[3].qty,2);
  assert.deepEqual(ordered(p),['Island Sanctuary','Stock','Island Sanctuary','Island Sanctuary','Sol Ring']);
  assert.equal(p.requests.filter(r => r.url.pathname === '/api/binders/apply').length,0);
  p = await panel({state,storage});
  assert.deepEqual(ordered(p),['Island Sanctuary','Stock','Island Sanctuary','Island Sanctuary','Sol Ring']);
  await p.get('draft-preview').click();
  assert.deepEqual(p.requests.find(r => r.body?.dry_run).body.operations,ops);
  p.get('save-modal').close();
  p.find('展开').click();
  traysOf(p)[2].querySelector('.remove').click();
  assert.equal(p.items().at(-2).op.entry_id,ops[3].tmp_id);
  for (let i=0;i<4;i++) traysOf(p)[0].querySelector('.remove').click();
  assert.ok(!p.items().some(i => i.op.op === 'delete_entry'));
  assert.deepEqual(ordered(p),[]);
  assert.equal(pocketsOf(p)[0].dataset.count,0);
  p.get('slot-close').click();
  pocketsOf(p)[0].querySelector('.add-empty').click();
  p.get('stock-grid').children[0].click(); p.get('confirm-pick').click();
  assert.equal(ordered(p).length,1);
  assert.equal(readModel(p).reduce((s,e) => s+e.qty,0),state.entries.reduce((s,e) => s+e.qty,0));
});

test('同格调序、替换、回仓显示三步，预演和写入仍提交七条原指令',async () => {
  const state = snapshot(), storage = new Map();
  state.entries = [
    makeEntry('aa',"Thassa's Oracle",2,{zh_name:'塔萨的先知'}),
    makeEntry('ab','Vexing Bauble',1,{zh_name:'乱心饰品',slot_order:1}),
    makeEntry('ac','Wheel of Misfortune',1,{zh_name:'厄运之轮',slot_order:2}),
    makeEntry('ad','Mana Drain',2,{zh_name:'汲取魔力',binder_id:null,page:null,pocket:null})
  ];
  let p = await panel({state,storage});
  p.find('展开').click();
  traysOf(p)[2].querySelector('.rank').click();
  replaceCopy(p,1);
  traysOf(p)[3].querySelector('.remove').click();
  p.get('slot-close').click();
  const ops = p.items().map(i => i.op), saved = storage.get(storageKey);
  assert.equal(ops.length,7);
  assert.deepEqual(ordered(p),['Vexing Bauble','Mana Drain',"Thassa's Oracle"]);
  p = await panel({state,storage,response:() => reply({changes:13})});
  assert.equal(p.get('draft-count').textContent,'有 3 项未保存修改：格内调序 1 · 替换 1 · 移回牌仓 1');
  await p.get('draft-preview').click();
  assert.equal(p.get('save-status').textContent,'预演通过 · 3 项操作。');
  const list = p.get('save-details'), rows = list.children.map(row => row.textContent);
  assert.equal(rows.length,3);
  assert.match(rows[0],/主卡本 P01 · A1.*乱心饰品.*从第 3 位移到第 1 位/);
  assert.match(rows[1],/汲取魔力.*替换第 2 位.*塔萨的先知.*原牌移回未入册牌仓/);
  assert.match(rows[2],/第 4 位「厄运之轮」移回未入册牌仓.*封面「乱心饰品」.*共 3 张/);
  for (const label of ['主卡本','P01 · A1','封面']) assert.equal(list.textContent.split(label).length,2);
  assert.doesNotMatch(list.textContent,/拆分|tmp_|整理格位/);
  assert.equal(storage.get(storageKey),saved);
  await p.get('confirm-save').click();
  assert.deepEqual(p.requests.filter(r => r.body?.operations).map(r => [r.body.dry_run,r.body.operations]),[[true,ops],[false,ops]]);
});

test('多张牌拆分后加入并对调，牌仓提示和库存警告不占清单编号',async () => {
  const state = snapshot();
  state.entries[3].en_name = 'Stock';
  const p = await panel({state,response:() => reply({changes:8,total_qty_changed:true,warnings:['库存提示']})});
  p.find('展开').click();
  p.get('pocket-add').click();
  p.get('stock-grid').children[0].click(); p.get('confirm-pick').click();
  p.find('←',traysOf(p)[3]).click();
  p.get('slot-close').click();
  await p.get('draft-preview').click();
  const rows = p.get('save-details').children;
  assert.equal(rows.length,2);
  assert.match(rows[0].textContent,/从未入册牌仓加入「Stock」1 张/);
  assert.match(rows[1].textContent,/对调第 3 位「阳光戒指」与第 4 位「Stock」.*共 4 张/);
  assert.match(p.get('save-status').textContent,/2 项操作.*牌张库存数量有变化.*库存提示/);
});

test('叠中替换后从拆出的余牌移回一张，保留牌名且不推断具体副本',async () => {
  const state = snapshot();
  state.entries[0].qty = 4;
  state.entries[3].en_name = 'Stock';
  const p = await panel({state});
  p.find('展开').click();
  replaceCopy(p,1);
  traysOf(p)[2].querySelector('.remove').click();
  p.get('slot-close').click();
  await p.get('draft-preview').click();
  const rows = p.get('save-details').children;
  assert.equal(rows.length,2);
  assert.match(rows[0].textContent,/「Stock」替换第 2 位「海岛圣域」/);
  assert.match(rows[1].textContent,/将「海岛圣域」中的 1 张移回未入册牌仓.*共 4 张/);
  assert.doesNotMatch(rows[1].textContent,/第 \d+ 位|tmp_|拆分/);
});

test('同格复合替换发生 409 时整组处理，数量变化不能重放整条移动',async () => {
  for (const mode of ['drop','keep','changed-qty']) {
    const state = snapshot();
    state.entries[3].qty = 1;
    const p = await panel({state});
    p.find('展开').click(); replaceCopy(p,0); p.get('slot-close').click();
    const operations = p.items().map(item => item.op);
    state.state_revision = 'b'.repeat(64);
    if (mode === 'changed-qty') state.entries[3].qty = 4;
    else state.entries[0].note = '外部备注';
    await p.get('draft-preview').click();
    const conflicts = p.get('save-conflicts');
    assert.equal(conflicts.children.length,1);
    assert.equal(p.get('confirm-save').disabled,true);
    if (mode === 'changed-qty') {
      assert.equal(p.find('保留我的修改',conflicts),undefined);
      assert.deepEqual(readModel(p),state.entries);
    }
    p.find(mode === 'keep' ? '保留我的修改' : '采用最新值',conflicts).click(); await wait();
    if (mode === 'keep') {
      assert.deepEqual(p.requests.filter(r => r.body?.dry_run).at(-1).body.operations,operations);
      assert.equal(p.get('confirm-save').disabled,false);
    } else {
      assert.equal(p.storage.has(storageKey),false);
      assert.deepEqual(readModel(p),state.entries);
    }
  }
});

test('迁移只读仍能展开查看，不能拆分、排序、加牌或替换',async () => {
  const p = await panel({state:{...snapshot(),migration_required:true,state_revision:null}});
  assert.equal(p.find('＋ 加牌').disabled,true);
  p.find('展开').click();
  assert.equal(traysOf(p).length,3);
  for (const id of ['slot-add','pocket-add','edit-stack','slot-undo']) assert.equal(p.get(id).hidden,true);
  for (const tray of traysOf(p)) {
    assert.equal(tray.querySelector('.rank').disabled,true);
    assert.equal(tray.querySelector('.replace'),undefined);
    assert.equal(tray.querySelector('.remove'),undefined);
  }
  await traysOf(p)[2].querySelector('.tray-art').click();
  assert.equal(p.get('edit-current').disabled,true);
  assert.equal(p.storage.has(storageKey),false);
});

test('本地 HTTP 和引擎回读逐张换入及回仓，临时拆分保留原备注与数量',async t => {
  const {p,vault} = await localPanel(t);
  p.get('new-binder').click(); p.change('binder-name','本地测试册'); p.submit('binder-form');
  for (const [name,qty] of [['Alpha',4],['Beta',2]]) {
    p.get('add-card').click(); await chooseCard(p,name);
    p.change('qty',qty); p.change('note',name+' note');
    if (name === 'Beta') p.change('dest','pool');
    p.submit('entry-form');
  }
  p.find('展开').click(); replaceCopy(p,1);
  traysOf(p)[1].querySelector('.rank').click();
  traysOf(p)[2].querySelector('.remove').click();
  assert.deepEqual(ordered(p),['Beta','Alpha','Alpha']);
  assert.ok(p.items().filter(i => i.op.op === 'split_entry').every(i => i.op.entry_id.startsWith('tmp_be_')));
  p.get('slot-close').click();
  await p.get('draft-preview').click();
  assert.equal(p.get('confirm-save').disabled,false,p.get('save-status').textContent);
  assert.equal((await vault.listBinders()).binders.length,0);
  await p.get('confirm-save').click();
  const {entries} = await vault.getBinder('all');
  assert.equal(entries.reduce((s,e) => s+e.qty,0),6);
  assert.ok(entries.every(e => e.note === e.en_name+' note'));
  assert.deepEqual(entries.filter(e => e.binder_id).flatMap(e => Array(e.qty).fill(e.en_name)),['Beta','Alpha','Alpha']);
  assert.deepEqual(entries.filter(e => !e.binder_id).flatMap(e => Array(e.qty).fill(e.en_name)).sort(),['Alpha','Alpha','Beta']);
  assert.equal(p.storage.has(storageKey),false);
});

test('牌面边角拖至首位，边缘滚动，释放不误触放大，按钮不触发拖动',async () => {
  const p = await panel();
  p.find('展开').click();
  const slot = p.get('slot-modal'), scroll = p.get('tray-grid').parentNode;
  let frame;
  p.ctx.requestAnimationFrame = fn => { frame = fn; return 1; };
  p.ctx.cancelAnimationFrame = () => { frame = null; };
  scroll.rect = {left:0,top:0,right:320,bottom:240};
  scroll.scrollHeight = 720; scroll.clientHeight = 240;
  traysOf(p).forEach((tray,i) => {
    tray.rect = {left:100*i,top:0,right:100*i+95,bottom:230,height:230,width:95};
    tray.querySelector('.tray-art').rect = {...tray.rect,top:30,bottom:160,height:130};
  });
  const start = {target:traysOf(p)[2].querySelector('.tray-art'),pointerId:5,button:0,isPrimary:true,pointerType:'mouse',clientX:294,clientY:159};
  const end = {...start,clientX:32,clientY:225};
  slot.onpointerdown({...start,target:traysOf(p)[2].querySelector('.remove')});
  slot.onpointermove(end);
  assert.equal(slot.querySelector('.floating-card'),undefined);
  slot.onpointerdown(start); slot.onpointermove(end);
  assert.ok(slot.querySelector('.floating-card'));
  assert.ok(traysOf(p)[0].classList.contains('future'));
  assert.ok(traysOf(p)[0].classList.contains('before'));
  frame(); assert.ok(scroll.scrollTop > 0);
  slot.onpointerup(end);
  assert.equal(slot.querySelector('.floating-card'),undefined);
  assert.equal(frame,null);
  let stopped = false;
  slot.onclick({detail:1,preventDefault(){},stopImmediatePropagation(){ stopped = true; }});
  assert.equal(stopped,true);
  assert.equal(pocketsOf(p)[0].dataset.cover,'be_ab');
  assert.deepEqual(p.items().map(i => i.op.op),['reorder_slot']);
  traysOf(p)[0].onkeydown({altKey:true,key:'ArrowRight',preventDefault(){}});
  assert.deepEqual(ordered(p),['Island Sanctuary','Sol Ring','Island Sanctuary']);
});

test('触屏短滑保留滚动，长按后调序，Esc 先取消选牌，再收起并恢复原袋焦点',async () => {
  const p = await panel({narrow:true});
  const slot = p.get('slot-modal');
  p.ctx.requestAnimationFrame = () => 1;
  p.ctx.cancelAnimationFrame = () => {};
  const cell = pocketsOf(p)[0];
  cell.onclick({target:cell.querySelector('.picture')});
  assert.ok(cell.classList.contains('armed'));
  cell.querySelector('.expand').click();
  p.get('tray-grid').parentNode.rect = {left:0,top:0,right:340,bottom:600};
  traysOf(p).forEach((tray,i) => {
    tray.rect = {left:0,top:i*200,right:150,bottom:i*200+190};
    tray.querySelector('.tray-art').rect = {...tray.rect,width:110};
  });
  const start = {target:traysOf(p)[2].querySelector('.tray-art'),isPrimary:true,pointerId:3,pointerType:'touch',button:0,clientX:15,clientY:420};
  slot.onpointerdown(start); slot.onpointermove({...start,clientY:398});
  assert.equal(p.timers.at(-1).cleared,true);
  assert.equal(p.storage.has(storageKey),false);
  slot.onpointerdown(start); p.timers.at(-1).fn();
  let prevented = false;
  const point = {clientX:15,clientY:35};
  slot.ontouchmove({cancelable:true,touches:[point],preventDefault(){ prevented = true; }});
  assert.equal(prevented,true);
  slot.onpointercancel(start);
  slot.ontouchend({changedTouches:[point],preventDefault(){}});
  assert.equal(pocketsOf(p)[0].dataset.cover,'be_ab');
  traysOf(p)[0].querySelector('.replace').click();
  slot.oncancel({preventDefault(){}});
  assert.equal(slot.open,true); assert.equal(p.get('warehouse').hidden,true);
  slot.oncancel({preventDefault(){}});
  assert.equal(slot.open,false);
  assert.equal(pocketsOf(p)[0].focused,true);
  assert.equal(traysOf(p).length,0);
});

test('整组采用最新值同步放弃依赖临时拆分的下一次移除，保留无关的数量草稿',async () => {
  const state = snapshot();
  state.entries[0].qty = 4;
  const p = await listPanel({state});
  const other = p.rendered().find(n => n.tag === 'tr' && n.dataset.entry === 'be_ac');
  p.find('+',other).click();
  p.get('view-binder').click(); p.find('展开').click();
  replaceCopy(p,1);
  traysOf(p)[2].querySelector('.remove').click();
  p.get('slot-close').click();
  const groups = new Set(p.items().map(i => i.group).filter(Boolean));
  assert.equal(groups.size,2);
  state.entries[0].note = '已核对';
  state.state_revision = 'e'.repeat(64);
  await p.get('draft-preview').click();
  p.find('采用最新值',p.get('save-conflicts')).click(); await wait();
  const retained = [{op:'update_entry',entry_id:'be_ac',qty:4}];
  assert.deepEqual(p.items().map(i => i.op),retained);
  assert.deepEqual(p.requests.filter(r => r.body?.dry_run).at(-1).body.operations,retained);
  assert.equal(p.get('confirm-save').disabled,false);
  assert.equal(readModel(p).find(e => e.entry_id === 'be_aa').qty,4);
  assert.equal(readModel(p).find(e => e.entry_id === 'be_ad').qty,2);
});

test('Schema v6 牌册、散牌条目与套牌池标签渲染、自定义用途保留、搜索、拆分克隆与 409 数组差异', async () => {
  const state = deckSnapshot();
  state.binders[0].tags = ['用途:收藏', '位置:书架二层', '高价值'];
  state.entries[0].tags = ['品相:NM', '位置:展示框'];
  state.entries[3].tags = ['待换', '签名'];
  state.entries.find(e => e.deck_id === '10').deck_tags = ['牌盒:红盒 A', '主力'];
  const p = await panel({ state });

  // 1) 版本无关迁移横幅文案、顶部 #scope-tags、下拉框标签摘要与左侧目录标签
  assert.match(html, /当前牌库为旧版 Schema，只读浏览已启用。请运行 schema migrate --apply 升级至最新 Schema 后编辑。/);
  assert.equal(p.get('scope-tags').hidden, false);
  assert.deepEqual(p.get('scope-tags').children.map(n => [n.textContent, n.dataset.tagKey]), [
    ['用途:收藏', '用途'], ['位置:书架二层', '位置'], ['高价值', ''],
  ]);
  assert.match(p.get('binder-select').children[0].textContent, /\[用途:收藏 · 位置:书架二层 · 高价值\]/);
  const railTags = p.rendered().find(n => n.className?.includes('album-tags'));
  assert.ok(railTags);
  assert.deepEqual(railTags.children.map(n => n.textContent), ['用途:收藏', '位置:书架二层', '高价值']);
  const peekTags = p.get('groups').querySelector('.peek').querySelectorAll('.tag-badge').map(n => n.textContent);
  assert.deepEqual(peekTags, ['品相:NM', '位置:展示框']);

  // 2) #binder-modal 动态保留自定义用途:收藏，更新位置并覆盖单值键
  p.get('edit-binder').click();
  assert.equal(p.get('binder-purpose').value, '收藏');
  assert.ok(p.get('binder-purpose').children.some(o => o.value === '收藏'));
  assert.equal(p.get('binder-location').value, '书架二层');
  assert.equal(p.get('binder-tags').value, '高价值');
  p.change('binder-location', '保险柜');
  p.change('binder-tags', '高价值，比赛携带');
  p.submit('binder-form');
  assert.deepEqual(p.items().at(-1).op, {
    op: 'update_binder',
    binder_id: bid,
    tags: ['高价值', '比赛携带', '用途:收藏', '位置:保险柜'],
  });

  // 3) 展开格位托盘显示条目标签，拆分条目克隆原条目标签，仓库搜索支持散牌标签
  p.find('展开').click();
  assert.deepEqual(traysOf(p)[0].querySelectorAll('.tag-badge').map(n => n.textContent), ['品相:NM', '位置:展示框']);
  p.get('edit-stack').click();
  assert.deepEqual(p.get('slot-entries').children[0].querySelectorAll('.tag-badge').map(n => n.textContent), ['品相:NM', '位置:展示框']);
  p.get('pocket-add').click();
  p.change('stock-search', '签名', 'oninput');
  assert.equal(p.get('stock-grid').children.length, 1);
  p.get('cancel-pick').click();
  traysOf(p)[0].querySelector('.remove').click();
  p.get('slot-close').click();
  const splitTmpId = p.items().find(i => i.op.op === 'split_entry').op.tmp_id;
  assert.deepEqual(readModel(p).find(e => e.entry_id === splitTmpId).tags, ['品相:NM', '位置:展示框']);

  // 4) 列表与网格视图条目标签、#entry-modal 编辑与清空标签描述
  p.get('view-list').click();
  assert.ok(p.rendered().some(n => n.className?.includes('tag-badge') && n.textContent === '品相:NM'));
  p.get('view-grid').click();
  assert.ok(p.rendered().some(n => n.className?.includes('tag-badge') && n.textContent === '位置:展示框'));
  const targetTile = p.rendered().find(n => n.dataset.entry === 'be_aa');
  p.find('编辑', targetTile).click();
  assert.equal(p.get('entry-tag-location').value, '展示框');
  assert.equal(p.get('entry-tags').value, '品相:NM');
  p.change('entry-tag-location', '');
  p.change('entry-tags', '');
  p.submit('entry-form');
  assert.deepEqual(p.items().at(-1).op, { op: 'update_entry', entry_id: 'be_aa', tags: [] });

  // 5) 套牌池分组 <h2> 渲染 deck_tags 且搜索同时匹配条目标签、牌册标签与套牌标签
  p.change('binder-select', 'all');
  const deckHeading = p.rendered().find(n => n.tag === 'h2' && n.textContent.includes('10 · 火花'));
  assert.deepEqual(deckHeading.querySelectorAll('.tag-badge').map(n => n.textContent), ['牌盒:红盒 A', '主力']);
  p.change('search', '红盒', 'oninput');
  assert.deepEqual(p.rendered().filter(n => n.className === 'card-name').map(n => n.textContent), ['Zed']);
  p.change('search', '保险柜', 'oninput');
  assert.ok(p.rendered().filter(n => n.className === 'card-name').length >= 2);
  p.get('clear').click();

  // 6) 含逗号标签在编辑非标签字段时无损保留，且 409 冲突数组比较准确
  const sComma = snapshot();
  sComma.binders[0].tags = ['来源:Alice,Bob', '位置:书架'];
  sComma.entries[0].tags = ['备注:甲，乙', '品相:NM'];
  const pComma = await listPanel({ state: sComma });
  pComma.get('edit-binder').click();
  assert.equal(pComma.get('binder-tags').value, '来源:Alice\\,Bob');
  pComma.change('binder-notes', '仅改备注');
  pComma.submit('binder-form');
  assert.deepEqual(pComma.items().at(-1).op, { op: 'update_binder', binder_id: bid, notes: '仅改备注' });
  const commaRow = pComma.rendered().find(n => n.tag === 'tr' && n.dataset.entry === 'be_aa');
  pComma.find('编辑', commaRow).click();
  assert.equal(pComma.get('entry-tags').value, '备注:甲\\，乙, 品相:NM');
  pComma.change('qty', '5');
  pComma.submit('entry-form');
  assert.deepEqual(pComma.items().at(-1).op, { op: 'update_entry', entry_id: 'be_aa', qty: 5 });

  const s2 = snapshot();
  s2.entries[1].tags = ['签名'];
  const p2 = await listPanel({ state: s2 });
  const ringRow = p2.rendered().find(n => n.tag === 'tr' && n.dataset.entry === 'be_ab');
  p2.find('编辑', ringRow).click();
  p2.change('entry-tags', '签名, 品相:NM');
  p2.submit('entry-form');
  await p2.get('draft-preview').click();
  assert.match(p2.get('save-details').textContent, /标签「签名、品相:NM」/);
  s2.state_revision = 'f'.repeat(64);
  s2.entries[1].tags = ['品相:LP'];
  await p2.get('confirm-save').click();
  assert.match(p2.get('save-conflicts').textContent, /tags：签名 → 品相:LP/);
});
