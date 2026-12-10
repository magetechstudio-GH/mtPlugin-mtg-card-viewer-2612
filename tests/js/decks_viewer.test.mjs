import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { createApi, deckStats, parseManaValue } from '../../plugins/mtg-card-viewer/core/api_handlers.mjs';
import { buildTacticsGuide } from '../../plugins/mtg-card-viewer/core/tactics_guide.mjs';
import { CacheStore } from '../../plugins/mtg-card-viewer/core/cache_store.mjs';

const asset = name => readFileSync(new URL('../../plugins/mtg-card-viewer/core/public/'+name, import.meta.url),'utf8');
const script = asset('decks.js'), html = asset('decks.html');
const wait = () => new Promise(resolve => setImmediate(resolve));
const id = '00000000-1234-5678-abcd-000000000001';
const deck = { deck_id:'01', author:'本人', title:'测试套牌', is_owner_deck:1, repo_txt_file:'01_demo.txt' };
const slot = (name, section, cmc, extra = {}) => ({ en_name:name, zh_name:'', qty:1, role:'main', mana_cost:'{1}',
  note_section_label:section, cmc, physical_status:'genuine', color_identity:'G', ...extra });

test('法术力回退与投影统计，地面和非地 MDFC 分开计数', () => {
  for (const [cost,expected] of [['{X}{Y}{Z}',0],['{10}{S}{C}',12],['{W/P}{W/U}{2/W}',4],
    ['{1}{G} // {2}{R}',5],['',0]]) assert.equal(parseManaValue(cost),expected);
  assert.equal(parseManaValue('{4}',true),0);
  const stats = deckStats([slot('Land','地牌',0,{qty:4,is_mdfc:1}),slot('Front','生物',2,{is_mdfc:1}),
    slot('Large','神器',8,{qty:2,is_game_changer:1,physical_status:'proxy'})]);
  assert.equal(stats.total_cards,7);
  assert.equal(stats.true_land_count,4); assert.equal(stats.mdfc_land_count,1); assert.equal(stats.land_count,5);
  assert.equal(stats.gc_count,1); assert.equal(stats.proxy_count,2);
  assert.deepEqual(stats.mana_curve,{'0':0,'1':0,'2':1,'3':0,'4':0,'5':0,'6':0,'7+':2});
});

test('批量补全去重、正面名缓存命中、失败冷却与只读战术快照', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'deck-api-')));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const store = new CacheStore(join(root,'cache'));
  const dir = join(root,'tactics'), path = join(dir,'01_demo.tactics.json');
  mkdirSync(dir);
  const combos = {spellbook_combos:[{id:1,url:'https://commanderspellbook.com/combo/1',uses:[{card:'Front'}],
    produces:['Mana'],private:'drop'},{id:'2',url:'https://other.example',uses:[],produces:[]}]};
  writeFileSync(path,JSON.stringify(combos));
  const cards = [slot('Front','主将',0),slot('Unknown','生物',0)];
  const vault = {repoDir:root,getDeck:async () => ({deck,cards,vault_initialized:true})};
  let finish, calls = 0;
  const scryfall = {fresh:r=>Boolean(r?.savedAt), async prefetchCollection(names) {
    calls++; assert.deepEqual(names,['Front','Unknown']);
    await new Promise(resolve => { finish = resolve; });
    store.writeCard({savedAt:Date.now(),card:{id,en_name:'Front // Back',cmc:4,zh_name:'正面',
      faces:[{image_url_en:'/api/image?id='+id}]},images:{en:[],zh:[]}});
  }};
  const get = createApi({store,vault,scryfall}).routes.get('GET /api/deck');
  assert.equal((await get({id:'--help'})).status,400);
  const [a,b] = await Promise.all([get({id:'01'}),get({id:'01'})]);
  assert.strictEqual(a.tactics_guide,b.tactics_guide);
  assert.strictEqual((await get({id:'01'})).tactics_guide,a.tactics_guide);
  assert.equal(calls,1); assert.ok(a.prefetching && b.prefetching);
  assert.equal(a.missing_meta_count,2);
  assert.deepEqual(a.tactics[0],{id:'1',url:combos.spellbook_combos[0].url,uses:['Front'],produces:['Mana']});
  assert.equal(a.tactics[1].url,'');
  finish(); await wait();
  const after = await get({id:'01'});
  assert.equal(after.missing_meta_count,1); assert.equal(after.prefetching,false);
  assert.equal(after.cards[0].cmc,4); assert.equal(after.cards[0].card_id,id); assert.equal(after.cards[0].zh_name,'正面');
  rmSync(path); symlinkSync(join(root,'sensitive.json'),path);
  writeFileSync(join(root,'sensitive.json'),JSON.stringify(combos));
  assert.deepEqual((await get({id:'01'})).tactics,[]);
  rmSync(path); writeFileSync(path,JSON.stringify(combos)+' '.repeat(2*1024*1024));
  assert.deepEqual((await get({id:'01'})).tactics,[]); assert.equal(calls,1);
});

test('两种主题真实文字色对比度、CSP 和浮窗边界', () => {
  const css = asset('decks.css');
  const lum = s => s.match(/../g).map(x=>parseInt(x,16)/255)
    .map(x=>x<=0.04045?x/12.92:((x+0.055)/1.055)**2.4).reduce((a,x,i)=>a+x*[.2126,.7152,.0722][i],0);
  const palettes = [...css.matchAll(/:root(?:\[data-theme=dark\])? \{([^}]+)\}/g)];
  assert.equal(palettes.length,2);
  for (const [,palette] of palettes) {
    const get = key => lum(palette.match(new RegExp('--dv-'+key+': #([a-f0-9]{6})'))[1]);
    for (const fg of ['ink','muted','accent']) for (const bg of ['bg','panel','tint']) {
      const pair = [get(fg), get(bg)].sort((a,b)=>b-a);
      assert.ok((pair[0]+.05)/(pair[1]+.05)>=4.5,fg+'/'+bg);
    }
  }
  assert.match(html,/default-src 'self'/);
  assert.doesNotMatch(script+html,/innerHTML|本对话提及|粘贴提牌/);
  assert.match(html,/<dialog id="card-modal"/); assert.match(html,/<dialog id="lightbox"/);
  const single = asset('app.js');
  const between = (s,a,b) => s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a))).trim();
  assert.equal(between(script,'function cleanPrintedText','let artRequest'),between(single,'function cleanPrintedText','let artRequest'));
  const groups = s => [...s.matchAll(/^\s*group\('([^']+)'/gm)].map(m=>m[1]);
  assert.equal(groups(script).length,6); assert.deepEqual(groups(script),groups(single));
});

function element(tag) {
  return { tag, children:[], dataset:{}, attrs:{}, style:{}, value:'', isConnected:true,
    append(...children) {
      this.children.push(...children);
      for (const child of children) child.remove = () => { this.children = this.children.filter(c => c !== child); };
    },
    replaceChildren(...children) { this.children = children; },
    setAttribute(k,v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; },
    click() { return this.onclick?.(); }, focus() { this.focused = true; },
    querySelectorAll(selector) {
      const key = selector.slice(6,-1).replace(/-([a-z])/g, (_,letter)=>letter.toUpperCase());
      return this.children.flatMap(child=>[...(Object.hasOwn(child.dataset,key) ? [child] : []),...child.querySelectorAll(selector)]);
    },
    showModal() { this.open = true; }, close() { this.open = false; this.onclose?.(); },
    querySelector(selector) {
      for (const child of this.children) {
        if (child.className === selector.slice(1) || child.tag === selector) return child;
        const found = child.querySelector?.(selector); if (found) return found;
      }
    },
  };
}

const reply = data => ({ok:true,json:async()=>structuredClone(data)});
async function startPanel(detail, { imageResponse, urlClass = URL, host, search = '?deck=01&project=p', metaValue = 'p' } = {}) {
  const nodes = new Map(), observed = new Set(), timers = [], calls = [], signals = [], pending = [];
  const get = id => {
    if (!nodes.has(id)) nodes.set(id,element('div'));
    return nodes.get(id);
  };
  let seen;
  const filters = [...html.matchAll(/<button data-filter="([^"]+)">([^<]+)<\/button>/g)]
    .map(([,filter,textContent]) => ({...element('button'),dataset:{filter},textContent}));
  const modes = ['en','zh'].map(mode => ({...element('button'),dataset:{mode}}));
  const window = {__MTG_HOST__:host, addEventListener(){},matchMedia:()=>({matches:false,addEventListener(){}})};
  const context = { AbortController, Blob, URL:urlClass, URLSearchParams, window, history:{replaceState(){}},
    location:{search,href:'http://localhost/decks?deck=01&project=p',origin:'http://localhost'},
    document:{getElementById:get,documentElement:element('html'),createTextNode:text=>({...element('text'),textContent:text}),createElement:element,addEventListener(){},
      querySelector:q=>q.startsWith('meta')?{content:metaValue}:get(q),querySelectorAll:q=>({'[data-mode]':modes,'[data-filter]':filters}[q] || [])},
    IntersectionObserver:class {
      constructor(cb,opts) { seen=cb; assert.equal(opts.rootMargin,'250px'); }
      observe(n) { observed.add(n); } disconnect() { observed.clear(); }
    },
    TextDecoder,
    setTimeout:(fn,ms)=>{timers.push({fn,ms});return timers.length;},clearTimeout(){},
    fetch:async (path,opts)=>{
      const u = new URL(path,'http://localhost'); calls.push(u);
      if (u.pathname === '/api/events') return new Promise(()=>{});
      if (u.pathname === '/api/decks') return reply({decks:[deck],vault_initialized:true});
      if (u.pathname === '/api/deck') return reply(detail);
      if (u.pathname === '/api/rulings') return reply({translated:true,rulings:[
        {published_at:'2026-01-01',comment:'English ruling.',comment_zh:'中文裁定。'}]});
      if (u.pathname === '/api/card') return new Promise(r => pending.push(r));
      if (u.pathname === '/api/image') {
        signals.push(opts.signal);
        if (imageResponse) return imageResponse(u);
        return new Promise((_,reject)=>opts.signal.addEventListener('abort',()=>reject(Error('aborted'))));
      }
      assert.fail(path);
    }};
  get('group').value = 'category';
  runInNewContext(script,context);
  await wait();
  return {context,get,observed,timers,calls,signals,pending,seen,modes,filters};
}

test('未持有按张数统计、筛选和分组，两种卡表视图均显示槽位备注', async () => {
  const cards = [slot('Planned','地牌',0,{qty:3,physical_status:'unowned',note:'待划拨'}),slot('Owned','神器',1)];
  const stats = deckStats(cards);
  assert.equal(stats.unowned_count,3);
  assert.equal(stats.proxy_count,0);
  assert.equal(stats.in_transit_count,0);
  const {get,filters} = await startPanel({deck,cards,stats,tactics:[]});
  const metric = get('numbers').children.find(row=>row.children[0].textContent === '未持有');
  assert.equal(metric.children[1].textContent,3);
  const button = filters.find(b=>b.dataset.filter === 'unowned');
  assert.equal(button.textContent,'仅未持有');
  button.onclick();
  assert.equal(get('shown').textContent,'3 张');
  get('group').value = 'state'; get('group').onchange();
  for (const mode of ['text','visual']) {
    get(mode).onclick();
    const [group] = get('groups').children;
    assert.equal(group.children[0].textContent,'未持有');
    assert.match(group.querySelector('.meta').textContent,/未持有.*待划拨/);
  }
  assert.match(asset('decks.css'),/\.badge\.unowned\s*\{[^}]*var\(--dv-muted\)[^}]*dashed/);
});

test('实际面板脚本：文本/卡图切换、曲线筛选、增量补图、浮窗抢占和旧响应隔离', async () => {
  const cards = [slot('Forest','地牌',0,{qty:94}),slot('Front','主将',2,{role:'commander'}),
    ...['A','B','C','D','E'].map(n => slot(n,'神器',3))];
  const detail = { deck, cards, stats:deckStats(cards), tactics:[], prefetching:true, missing_meta_count:7 };
  const {context,get,observed,timers,calls,signals,pending,seen,modes} = await startPanel(detail);
  assert.equal(get('deck-title').textContent,deck.title);
  assert.deepEqual(Array.from(get('groups').children,s=>s.children[0].textContent),['主将','神器','地牌']);
  get('text').onclick(); assert.equal(get('groups').className,'text-groups');
  get('curve').children[2].onclick(); assert.equal(get('shown').textContent,'1 张');
  get('clear').onclick(); get('visual').onclick();
  const old = [...observed];
  assert.equal(timers[0].ms,1500); await timers.shift().fn();
  assert.equal(timers[0].ms,3000);
  detail.cards = cards.map((c,i)=>({...c,card_id:id,image_url_en:'/api/image?id='+id+'&n='+i}));
  detail.missing_meta_count = 0; detail.prefetching = false;
  await timers.shift().fn();
  assert.deepEqual([...observed],old);
  seen(old.map(target=>({target,isIntersecting:true})));
  assert.equal(signals.length,4);
  const opening = context.openCard('Front'); await wait();
  assert.ok(get('card-modal').open); assert.ok(signals.every(s=>s.aborted));
  const newer = context.openCard('A');
  const details = (name, uri) => reply({card:{id,en_name:name,scryfall_uri:uri,layout:'modal_dfc',separate_images:true,has_zh_print:true,
    faces:[{name,oracle_text:'Test rule.',printed_text:'测试规则。\n地\n{T}：加{G}。',printed_type_line:'法术'},
      {name:'Back',printed_type_line:'地',oracle_text:'Back.'}]},
    vault:{found:true,own_deck_cards:[{physical_status:'unowned',note:'待购',qty:1}],friend_deck_cards:[],binder_items:[],idle_proxies:[],in_transit_items:[],precon_maybe_items:[]}});
  pending[1](details('A','https://SCRYFALL.com/card/a')); await newer; pending[0](details('Front')); await opening;
  assert.equal(get('external').hidden,false);
  assert.equal(get('external').href,'https://scryfall.com/card/a');
  assert.equal(get('title').textContent,'A'); assert.equal(get('assets').children.length,6);
  const planned = get('assets').children[0].children[1];
  assert.match(planned.textContent,/待购/);
  assert.equal(planned.children[0].textContent,'未持有');
  assert.equal(get('rule-text').children.at(-1).textContent,'测试规则。');
  modes[0].onclick(); assert.equal(get('rule-text').children.at(-1).textContent,'Test rule.');
  get('flip').onclick(); assert.equal(get('rule-text').children.at(-1).textContent,'Back.');
  const rulings = get('rulings-box'); rulings.open = true; await rulings.ontoggle();
  const rows = get('rulings-list').children;
  assert.equal(rows[1].children[0].textContent,'中文裁定。');
  rows[0].children[1].onclick();
  assert.equal(get('rulings-list').children[1].children[0].textContent,'English ruling.');
  const refresh = get('refresh').onclick();
  pending[2](details('A','https://user@scryfall.com/card/a')); await refresh;
  assert.equal(get('external').hidden,true);
  assert.deepEqual(calls.filter(u=>u.pathname==='/api/rulings').map(u=>u.searchParams.get('refresh')), ['0','1']);
  assert.equal(calls.filter(u=>u.pathname==='/api/card').at(-1).searchParams.get('refresh'),'1');
  get('dismiss').onclick(); assert.equal(signals.length,8);
  assert.ok(calls.filter(u=>u.pathname==='/api/deck').every(u=>!u.searchParams.has('refresh')));
});

test('过期元数据没有缺项时仍轮询，替换 404 卡图并释放已显示的旧图', async () => {
  const printing = (name, version, cmc) => {
    const card_id = name + '-' + version;
    return slot(name, '神器', cmc, {card_id, zh_name:card_id, image_url_en:'/api/image?id='+card_id,
      image_url_zh:'/api/image?id='+card_id+'&lang=zh'});
  };
  const cards = ['A','B'].map(name=>printing(name,'old',1));
  const detail = {deck,cards,stats:deckStats(cards),tactics:[],prefetching:true,missing_meta_count:0};
  const revoked = [];
  class ImageURL extends URL {
    static createObjectURL(blob) { return 'blob:'+blob.id; }
    static revokeObjectURL(src) { revoked.push(src); }
  }
  const {context,observed,seen,timers,get,calls} = await startPanel(detail, {
    urlClass:ImageURL, imageResponse(url) {
      const id = url.searchParams.get('id');
      return id === 'A-old' ? new Response(null,{status:404}) : {ok:true,status:200,blob:async()=>({id})};
    },
  });
  const [a,b] = observed;
  seen([a,b].map(target=>({target,isIntersecting:true})));
  await wait();
  assert.equal(a.querySelector('img'),undefined);
  assert.equal(b.querySelector('img').src,'blob:B-old');
  detail.cards = ['A','B'].map(name=>printing(name,'new',3));
  detail.stats = deckStats(detail.cards);
  detail.prefetching = false;
  assert.equal(timers[0].ms,1500);
  await timers.shift().fn(); await wait();
  assert.deepEqual(calls.filter(u=>u.pathname==='/api/image').map(u=>u.searchParams.get('id')),
    ['A-old','B-old','A-new','B-new']);
  assert.equal(a.querySelector('img').src,'blob:A-new');
  assert.equal(b.querySelector('img').src,'blob:B-new');
  assert.equal(a.querySelector('strong').textContent,'A-new');
  assert.deepEqual(revoked,['blob:B-old']);
  assert.deepEqual(structuredClone(runInNewContext('data.cards',context)),detail.cards);
  assert.equal(get('curve').children[3].children[0].textContent,2);
  assert.equal(timers.length,0);
});

test('元数据仍缺失但预取已结束时，退避重拉最多五次', async () => {
  const detail = {deck,cards:[],stats:deckStats([]),tactics:[],prefetching:false,missing_meta_count:1};
  const {timers,calls} = await startPanel(detail);
  for (const delay of [1500,3000,6000,6000,6000]) {
    assert.equal(timers[0].ms,delay);
    await timers.shift().fn();
  }
  assert.equal(timers.length,0);
  assert.equal(calls.filter(u=>u.pathname==='/api/deck').length,6);
});

test('自定义战术目录、库状态与链接白名单', async t => {
  const root = mkdtempSync(join(tmpdir(), 'viewer-tactics-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const dir = join(root, 'custom');
  mkdirSync(dir);
  writeFileSync(join(dir,'01_demo.tactics.json'), JSON.stringify({spellbook_combos:[{id:42}]}));
  const vault = { repoDir:root, checkInitialized:()=>true, getDeck:async()=>({deck,cards:[]}) };
  const api = createApi({vault, tacticsDir:dir});
  assert.equal(api.vaultStatus().vault_mode, 'project');
  assert.equal((await api.routes.get('GET /api/deck')({id:'01'})).tactics[0].id, '42');
  const alias = join(root, 'alias');
  symlinkSync(dir, alias);
  const linked = createApi({vault,tacticsDir:alias});
  assert.deepEqual((await linked.routes.get('GET /api/deck')({id:'01'})).tactics, []);
});

test('宽屏入口只接受本机卡表地址，两种剪贴板途径复制当前套牌', async () => {
  assert.match(html, /<meta name="viewer-browser-url" content="">/);
  assert.match(html, /id="open-wide"[^>]*rel="noopener noreferrer" hidden/);
  assert.match(html, /id="copy-wide"[^>]*hidden/);
  const host = {browserUrl:'http://127.0.0.1:49099/decks?project=local',skipSse:true,search:'?deck=01'};
  const {context,get,calls} = await startPanel({deck,cards:[],stats:deckStats([]),tactics:[]}, {host,search:'',metaValue:''});
  const link = get('open-wide'), button = get('copy-wide');
  const expected = host.browserUrl + '&deck=01';
  assert.equal(link.href, expected);
  assert.equal(button.hidden, false);
  assert.ok(calls.length && calls.every(u => !u.searchParams.has('project') && u.pathname !== '/api/events'));
  let copied;
  context.navigator = {clipboard:{writeText: async value => { copied = value; }}};
  await button.onclick();
  assert.equal(copied, expected);
  assert.equal(button.textContent, '已复制');
  context.navigator.clipboard.writeText = async () => { throw Error('denied'); };
  let area;
  context.document.body = element('body');
  context.document.createElement = tag => (area = {...element(tag), select(){}});
  context.document.execCommand = action => { assert.equal(action, 'copy'); copied = area.value; return true; };
  copied = null;
  await button.onclick();
  assert.equal(copied, expected);
  assert.equal(context.document.body.children.length, 0);
  runInNewContext("syncWideLink('bad/id')", context);
  assert.equal(link.href, host.browserUrl);
  for (const base of ['', 'invalid', 'http://127.0.0.1/decks', 'http://127.0.0.1:0/decks', 'https://127.0.0.1:49099/decks', 'http://example.com:49099/decks', 'http://127.0.0.1:49099/other']) {
    host.browserUrl = base;
    runInNewContext("syncWideLink('01')", context);
    assert.ok(link.hidden && button.hidden);
  }
});

test('自动复制均失败时选中完整大屏链接供手动复制', async () => {
  assert.match(html, /<input id="wide-url-fallback"[^>]*readonly hidden/);
  const host = {browserUrl:'http://127.0.0.1:49099/decks?project=local',skipSse:true,search:'?deck=01'};
  const {context,get,timers} = await startPanel({deck,cards:[],stats:deckStats([]),tactics:[]}, {host});
  const field = get('wide-url-fallback'), button = get('copy-wide');
  const steps = [];
  field.focus = () => steps.push('focus');
  field.select = () => steps.push('select');
  context.navigator = {clipboard:{writeText: async () => { steps.push('writeText'); throw Error('denied'); }}};
  context.document.body = element('body');
  context.document.createElement = tag => ({...element(tag), select(){}});
  context.document.execCommand = action => { steps.push(action); return false; };
  assert.equal(field.hidden, true);
  await button.onclick();
  assert.deepEqual(steps, ['writeText', 'copy', 'focus', 'select']);
  assert.equal(field.hidden, false);
  assert.equal(field.value, host.browserUrl + '&deck=01');
  assert.equal(button.textContent, '请手动复制');
  timers.at(-1).fn();
  assert.equal(button.textContent, '复制大屏链接');
  assert.equal(field.hidden, false);
  runInNewContext("syncWideLink('02')", context);
  assert.equal(field.hidden, true);
  assert.equal(field.value, '');
});

test('五个战术页签、同窗预览和补全期间的展开状态', async () => {
  const cards = [slot('Ponder','瞬间与法术',1)];
  const snapshot = {guide:{tactical_guide:{
    core_plan:{summary:['Ponder'],key_cards:['Ponder']},
    mulligan:{keep_criteria:['Ponder'],bottom:['Ponder']},
    tutors:{items:[{card:'Ponder',scope:'合成夹具',targets:[]}]},
    hate_strategy:{threats:[{category:'检索限制',severity:'high',cards:['Opposition Agent'],counterplay:'Ponder'}]},
  }},spellbook_combos:[{id:'fixture',uses:['Ponder'],steps:['Cast Ponder.']}]};
  const detail = {deck,cards,stats:deckStats(cards),tactics:[],tactics_guide:buildTacticsGuide(snapshot,deck,cards),prefetching:true};
  const {get,timers,pending,context} = await startPanel(detail);
  const tabs = get('tactics-tabs').children, body = get('tactics-body');
  assert.equal(tabs.length,5); assert.equal(tabs[0].attrs['aria-selected'],'true');
  assert.ok(body.querySelector('.card-ref')); assert.ok(body.querySelector('.card-chip'));
  async function preview(button,name) {
    const waitForCard = button.click();
    assert.ok(get('card-modal').open);
    pending.at(-1)(reply({card:null,error:'离线',vault:{found:false}})); await waitForCard;
    assert.equal(get('title').textContent,name); assert.equal(get('status').textContent,'牌面暂不可用 · 离线');
    get('dismiss').click();
  }
  await preview(body.querySelector('.card-ref'),'Ponder');
  tabs[0].onkeydown({key:'ArrowRight',preventDefault(){}});
  assert.ok(tabs[1].focused); assert.ok(body.querySelector('.card-chip'));
  tabs[2].click(); assert.equal(body.querySelector('.card-chip').dataset.cardEn,'Ponder');
  tabs[3].click();
  const outside = body.querySelectorAll('[data-card-en]').find(b=>b.className.includes('external'));
  await preview(outside,'Opposition Agent');
  tabs[4].click();
  const fold = body.querySelectorAll('[data-combo-id]')[0], chip = body.querySelector('.card-chip');
  fold.open = true; body.scrollTop = 97;
  detail.cards[0].zh_name = '沉思'; detail.prefetching = false;
  await timers.shift().fn();
  assert.strictEqual(body.querySelectorAll('[data-combo-id]')[0],fold); assert.ok(fold.open);
  assert.strictEqual(body.querySelector('.card-chip'),chip); assert.equal(chip.textContent,'沉思');
  assert.equal(chip.title,'沉思 · Ponder'); assert.equal(body.scrollTop,97); assert.equal(tabs[4].attrs['aria-selected'],'true');
  await context.selectDeck('01');
  assert.ok(body.querySelectorAll('[data-combo-id]')[0].open);
  assert.equal(context.safeExternalLink('https://user@commanderspellbook.com','commanderspellbook.com'),'');
});
