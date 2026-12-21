import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { eventTarget, domNode, textNode } from './viewer_dom.mjs';
import { createApi, deckStats, parseManaValue } from '../../plugins/mtg-card-viewer/core/api_handlers.mjs';
import { buildTacticsGuide } from '../../plugins/mtg-card-viewer/core/tactics_guide.mjs';
import { startHttp } from '../../plugins/mtg-card-viewer/server/http_server.mjs';
import { CacheStore } from '../../plugins/mtg-card-viewer/core/cache_store.mjs';

const asset = name => readFileSync(new URL('../../plugins/mtg-card-viewer/core/public/'+name, import.meta.url),'utf8');
const script = asset('decks.js'), html = asset('decks.html');
const wait = () => new Promise(resolve => setImmediate(resolve));
const id = '00000000-1234-5678-abcd-000000000001';
const deck = { deck_id:'01', author:'本人', title:'测试套牌', is_owner_deck:1, repo_txt_file:'01_demo.txt' };
const slot = (name, section, cmc, extra = {}) => ({ en_name:name, zh_name:'', qty:1, role:'main', mana_cost:'{1}',
  note_section_label:section, cmc, physical_status:'genuine', color_identity:'G', ...extra });

test('大图弹窗提供关闭按钮并用独立容器包裹卡图', () => {
  assert.match(html, /<dialog id="lightbox" aria-label="卡图大图">\s*<button id="close" aria-label="关闭大图">关闭<\/button>\s*<div class="lightbox-stage">\s*<img id="large" class="card-art" alt="放大卡图">\s*<\/div>\s*<\/dialog>/);
  const css = asset('decks.css');
  const dialog = css.match(/#lightbox\s*\{([^}]+)\}/)?.[1];
  assert.match(dialog, /--lb-max-w:\s*min\(90vw,\s*calc\(96vw - 24px\)\)/);
  assert.match(dialog, /--lb-max-h:\s*min\(84vh,\s*calc\(96vh - 64px\)\)/);
  const img = css.match(/#lightbox\s+img\s*\{([^}]+)\}/)?.[1];
  assert.match(img, /max-width:\s*var\(--lb-max-w\)/);
  assert.match(img, /max-height:\s*var\(--lb-max-h\)/);
});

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
  const allocation = {set_code:'cmm',collector_number:'123★',lang:'zhs',finish:'foil',qty:1};
  const cards = [slot('Front','主将',0,{printings:[allocation],is_mdfc:1}),slot('Unknown','生物',0)];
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
  assert.deepEqual(a.cards[0].printings,[allocation]);
  for (const [field,face] of [['printing_image_url','0'],['printing_image_url_back','1']]) {
    const u = new URL(a.cards[0][field], 'http://localhost');
    assert.equal(u.pathname,'/api/image');
    assert.deepEqual(Object.fromEntries(u.searchParams),{set:'cmm',cn:'123★',lang:'zhs',face,name:'Front'});
  }
  assert.deepEqual(a.cards[1].printings,[]);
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
  const css = asset('styles.css') + asset('decks.css');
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
  assert.doesNotMatch(script+html+asset('card_detail.js')+asset('tag_utils.js'),/innerHTML|本对话提及|粘贴提牌/);
  assert.match(html,/<dialog id="card-modal"/); assert.match(html,/<dialog id="lightbox"/);
  const toolbar = html.match(/<header class="toolbar"><div class="toolbar-inner">([\s\S]*?)<\/div><\/header>/)[1];
  assert.match(toolbar,/<nav class="nav-tabs"/);
  assert.deepEqual([...toolbar.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]),
    ['nav-card','nav-binders','reload','theme','panel-fullscreen','fullscreen-status']);
  assert.match(html,/<main>[\s\S]*<button id="export-text" type="button" disabled aria-label="导出牌表"/);
  assert.match(html,/<dialog id="export-modal" aria-labelledby="export-heading">/);
  assert.match(html,/<textarea id="export-preview" readonly spellcheck="false"/);
  assert.match(html,/id="export-status" role="status" aria-live="polite"/);
});

function element(tag) {
  return Object.assign(eventTarget(domNode(tag)), { attrs:{}, style:{}, value:'',
    setAttribute(k,v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; delete this[k]; },
    click() { return this.onclick?.(); }, focus() { this.focused = true; },
    querySelectorAll(selector) {
      const key = selector.slice(6,-1).replace(/-([a-z])/g, (_,letter)=>letter.toUpperCase());
      return this.children.flatMap(child=>[...(Object.hasOwn(child.dataset,key) ? [child] : []),...(child.querySelectorAll?.(selector) || [])]);
    },
    show() { this.open = true; this.shownAs = 'non-modal'; },
    showModal() { this.open = true; this.shownAs = 'modal'; },
    close() { this.open = false; this.onclose?.(); },
  });
}

const reply = data => ({ok:true,json:async()=>structuredClone(data)});
async function startPanel(detail, { apply, searchCards, printings = [], stock = {}, pageServer, imageResponse, urlClass = URL, deckList = () => [deck], deckDetail = () => detail, host, singleton, events, health = assert.fail, search = '?deck=01&project=p', metaValue = 'p', width = 420 } = {}) {
  const nodes = new Map(), observed = new Set(), timers = [], calls = [], signals = [], pending = [];
  const listeners = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id,element('div'));
    return nodes.get(id);
  };
  let seen, eventSignal;
  const filters = [...html.matchAll(/<button[^>]*data-filter="([^"]+)"[^>]*>([^<]+)<\/button>/g)]
    .map(([,filter,textContent]) => ({...element('button'),dataset:{filter},textContent}));
  const statusFilters = [...html.matchAll(/<button[^>]*data-status="([^"]+)"[^>]*>([^<]+)<\/button>/g)]
    .map(([,status,textContent]) => ({...element('button'),dataset:{status},textContent}));
  const modes = ['en','zh'].map(mode => ({...element('button'),dataset:{mode}}));
  const window = {__MTG_HOST__:host, addEventListener(){},matchMedia:query=>({
    matches:width >= Number(query.match(/min-width:\s*(\d+)px/)?.[1]), addEventListener(){},
  })};
  if (pageServer) window.top = window;
  const context = { AbortController, Blob, URL:urlClass, URLSearchParams, window, history:{replaceState(){}},
    location:{search,href:'http://localhost/decks?deck=01&project=p',origin:'http://localhost'},
    document:{getElementById:get,documentElement:element('html'),createTextNode:textNode,createElement:element,
      addEventListener(type, fn) { listeners.set(type, fn); },
      querySelector:q=>q.startsWith('meta')?{content:metaValue}:get(q),querySelectorAll:q=>({'[data-mode]':modes,'[data-filter]':filters,'[data-status]':statusFilters}[q] || [])},
    IntersectionObserver:class {
      constructor(cb,opts) { seen=cb; assert.equal(opts.rootMargin,'250px'); }
      observe(n) { observed.add(n); } disconnect() { observed.clear(); }
    },
    TextDecoder,
    setTimeout:(fn,ms)=>{timers.push({fn,ms});return timers.length;},clearTimeout(){},
    fetch:async (path,opts)=>{
      const u = new URL(path,'http://localhost'); calls.push(u);
      if (u.pathname === '/api/decks/apply') {
        assert.equal(opts.method,'POST');
        assert.equal(opts.headers['X-Viewer-Token'],metaValue);
        return apply(JSON.parse(opts.body));
      }
      if (u.pathname === '/api/card/printings') return reply(Array.isArray(printings) ? { printings } : printings);
      if (u.pathname === '/api/search') return reply({ results:await searchCards(u.searchParams.get('q')) });
      if (u.pathname === '/api/stock') return reply(typeof stock === 'function' ? await stock(u.searchParams.get('name')) : stock);
      if (pageServer && ['/api/events','/api/viewer-page'].includes(u.pathname)) return pageServer(path, opts);
      if (u.pathname === '/api/health') return health(u.searchParams);
      if (u.pathname === '/api/events') { eventSignal = opts.signal; return events ? events(opts) : new Promise(()=>{}); }
      if (u.pathname === '/api/decks') return reply({decks:deckList(),vault_initialized:true});
      if (u.pathname === '/api/deck') return reply(deckDetail(u.searchParams.get('id')));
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
  runInNewContext(asset('mana_symbols.js'), context);
  runInNewContext(asset('card_detail.js'), context);
  runInNewContext(asset('tag_utils.js'), context);
  runInNewContext(asset('viewer_connection.js'), context);
  if (singleton !== false) runInNewContext(asset('viewer_singleton.js'), context);
  if (singleton) window.MTGViewerSingleton.createController = options => ({
    eventQuery: () => ({}), receive: () => false, ...singleton(options),
  });
  runInNewContext(script,context);
  const exportDisabledAtStart = get('export-text').disabled;
  await wait();
  return {context,get,observed,timers,calls,signals,pending,seen,modes,filters,statusFilters,eventSignal,listeners,exportDisabledAtStart,
    setHidden(hidden) { context.document.hidden = hidden; listeners.get('visibilitychange')(); }};
}

const printing = (set_code, collector_number, qty = 1) => ({ set_code, collector_number, qty });
const exportDetail = (cards = [slot('Island','地牌',0)], info = deck) => ({ deck:info, cards, stats:deckStats(cards), tactics:[] });

test('导出先按英文名小写码点排列主牌，再按槽位合并印次、封顶、补余量，主将保持原序', async () => {
  const {context} = await startPanel(exportDetail());
  const cards = [
    slot('Zed','主将',3,{role:'commander',printings:[printing('cmm','123★')]}),
    slot('Ángel','生物',2),
    slot(' Island ','地牌',0,{qty:5.5,printings:[
      printing(' und ',' 90 '), printing('UNF','236'), printing('UND','90','1.9'), printing('und','410a'),
    ]}),
    slot('Isle','地牌',0,{qty:2,printings:[printing('A-1','2'),printing('CMM','3',5),printing('UND','4')]}),
    slot('alpha','神器',1), slot('Alpha','主将',1,{role:'commander'}),
    null, slot('   ','神器',1), slot('Zero','地牌',0,{qty:0}), slot('Bad','地牌',0,{qty:-1}),
    slot('Other','神器',1,{role:'sideboard'}),
  ];
  const result = context.formatDeckExport(cards);
  assert.equal(result.totalCards,11);
  assert.equal(result.text,[
    '1 alpha','2 Island (UND) 90','1 Island (UNF) 236','1 Island (UND) 410a','1 Island',
    '1 Isle (A-1) 2','1 Isle (CMM) 3','1 Ángel','','1 Zed (CMM) 123★','1 Alpha',
  ].join('\n'));
  assert.equal(context.formatDeckExport(cards.slice(0,1)).text,'1 Zed (CMM) 123★');
  assert.equal(context.formatDeckExport(cards.slice(1,2)).text,'1 Ángel');
  assert.equal(context.formatDeckExport(null).text,'');
});

test('未持有、牌友、旧编号和非法印次均不输出版本，只有合法分配消耗张数', async () => {
  const {context} = await startPanel(exportDetail());
  const invalid = [
    ...['123','ABCDEFGHIJK','A!','A'].map(set => printing(set,'1')),
    ...['','1*','1#','1 2','[1]','1/2','1\\2','(1)','1|2','1'.repeat(33)].map(cn => printing('CMM',cn)),
    printing('CMM','2',0), printing('CMM','3',-1), null,
  ];
  const old = {collector_number:'UND 90',printings:[printing('UND','90')]};
  const cards = [
    slot('A','地牌',0,{...old,physical_status:'unowned'}),
    slot('B','地牌',0,{...old,physical_status:'untracked'}),
    slot('C','地牌',0,{...old,printings:undefined}),
    slot('D','地牌',0,{qty:3,printings:invalid}),
    slot('E','地牌',0,{qty:4,printings:[...invalid,printing('CMM','123★',2)]}),
  ];
  assert.equal(context.formatDeckExport(cards).text,'1 A\n1 B\n1 C\n3 D\n2 E (CMM) 123★\n2 E');
});

test('每种筛选只影响页面，导出始终保留完整套牌并提示忽略筛选', async () => {
  const cards = [slot('Island','地牌',0,{qty:2}),slot('Ring','神器',1,{physical_status:'proxy',is_game_changer:1,color_identity:'U'})];
  const {get,filters,statusFilters} = await startPanel(exportDetail(cards));
  const open = () => {
    get('export-text').click();
    assert.equal(get('export-preview').value,'2 Island\n1 Ring');
    assert.equal(get('export-meta').textContent,'测试套牌 · 3 张');
    assert.equal(get('export-copy').disabled,false);
    assert.equal(get('export-download').disabled,false);
  };
  open();
  assert.match(get('export-hint').textContent,/^导出当前完整套牌/);
  get('export-dismiss').click();
  for (const apply of [
    () => { get('search').value = 'Island'; get('search').oninput(); },
    () => { get('category').value = '神器'; get('category').onchange(); },
    () => { get('color').value = 'U'; get('color').onchange(); },
    () => filters.find(b=>b.dataset.filter === 'gc').onclick(),
    () => statusFilters.find(b=>b.dataset.status === 'proxy').onclick(),
    () => get('curve').children[1].click(),
  ]) {
    apply();
    assert.notEqual(get('shown').textContent,'3 张');
    open();
    assert.match(get('export-hint').textContent,/已忽略当前页面筛选/);
    get('export-dismiss').click();
    get('clear').click();
  }
});

test('零张套牌允许预览，禁用复制与下载', async () => {
  const {get} = await startPanel(exportDetail([]));
  assert.equal(get('export-text').disabled,false);
  get('export-text').click();
  assert.ok(get('export-modal').open);
  assert.equal(get('export-meta').textContent,'测试套牌 · 0 张');
  assert.equal(get('export-preview').value,'');
  assert.ok(get('export-copy').disabled && get('export-download').disabled);
  assert.equal(get('export-status').textContent,'当前套牌无可导出牌张');
});

function observeDownloads(context) {
  const blobs = [], revoked = [], links = [];
  context.URL = class extends URL {
    static createObjectURL(blob) { return 'blob:export-' + blobs.push(blob); }
    static revokeObjectURL(url) { revoked.push(url); }
  };
  context.document.createElement = tag => {
    const node = element(tag);
    if (tag === 'a') node.click = () => links.push(node);
    return node;
  };
  return {blobs,revoked,links};
}

test('预览、复制和下载共用打开时的快照，无 body 也可下载，定时恢复按钮并释放 URL', async () => {
  const cards = [slot('Ring','神器',1,{printings:[printing('cmm','123★')]})];
  const {context,get,timers} = await startPanel(exportDetail(cards,{...deck,repo_txt_file:'../dir\\My:*?Deck/'}));
  const {blobs,revoked,links} = observeDownloads(context);
  const copied = [];
  context.navigator = {clipboard:{writeText:async text=>copied.push(text)}};
  get('export-text').click();
  runInNewContext("data.cards[0].qty = 3; data.cards[0].printings = []; data.deck.repo_txt_file = 'changed.txt'",context);
  const expected = '1 Ring (CMM) 123★';
  assert.equal(get('export-preview').value,expected);
  await get('export-copy').click();
  assert.deepEqual(copied,[expected]);
  assert.equal(get('export-copy').textContent,'已复制');
  assert.equal(get('export-status').textContent,'已复制到剪贴板');
  timers.find(t=>t.ms === 1500).fn();
  assert.equal(get('export-copy').textContent,'一键复制');
  get('export-download').click();
  assert.equal(links[0].href,'blob:export-1');
  assert.equal(links[0].download,'My_Deck.txt');
  assert.equal(links[0].hidden,true);
  assert.equal(blobs[0].type,'text/plain;charset=utf-8');
  assert.equal(await blobs[0].text(),expected + '\n');
  assert.match(get('export-status').textContent,/已开始下载 My_Deck\.txt（如未开始下载，请使用一键复制）/);
  assert.deepEqual(revoked,[]);
  timers.find(t=>t.ms === 1000).fn();
  assert.deepEqual(revoked,['blob:export-1']);
  get('export-dismiss').click();
  get('export-text').click();
  assert.equal(get('export-preview').value,'3 Ring');
});

test('导出文件名只取末段，清理非法字符，保留已有扩展名，空名和全点回退', async () => {
  const {context} = await startPanel(exportDetail());
  for (const [repo_txt_file,deck_id,expected] of [
    ['../../folder\\ A.TXT //','01','A.TXT'], ['dir/B"<>|\x01C','01','B_C.txt'],
    ['','demo','demo.txt'], ['../..','id/?:**2','id_2.txt'], [' . ','...','deck.txt'],
    ['///','   ','deck.txt'], [undefined,undefined,'deck.txt'],
  ]) assert.equal(context.exportFilename({repo_txt_file,deck_id}),expected);
});

test('复制失败在弹窗内全选，兼容复制只在返回 true 时成功', async () => {
  const {context,get} = await startPanel(exportDetail());
  const preview = get('export-preview'), commands = [];
  preview.select = () => { preview.selected = true; };
  get('export-text').click();
  for (const success of [true,false]) {
    preview.focused = preview.selected = false;
    context.navigator = success ? {} : {clipboard:{writeText:async()=>{ throw Error('denied'); }}};
    context.document.execCommand = command => {
      commands.push([command,preview.focused,preview.selected]);
      return success;
    };
    await get('export-copy').click();
    assert.equal(get('export-copy').textContent,success ? '已复制' : '一键复制');
    assert.equal(get('export-status').textContent,success ? '已复制到剪贴板' : '剪贴板不可用，已全选文本请手动复制');
  }
  assert.deepEqual(commands,[['copy',true,true],['copy',true,true]]);
});

test('重开导出弹窗后，旧复制成功、失败与计时器均不干扰新弹窗', async () => {
  const {context,get,timers} = await startPanel(exportDetail());
  const open = get('export-text'), copy = get('export-copy'), modal = get('export-modal');
  let resolve, reject, fallback = 0;
  context.document.execCommand = () => { fallback++; return true; };
  context.navigator = {clipboard:{writeText:async()=>{}}};
  open.click();
  await copy.click();
  const oldTimer = timers.find(t=>t.ms === 1500);
  context.navigator.clipboard.writeText = () => new Promise(r=>{ resolve = r; });
  const staleSuccess = copy.click();
  context.navigator.clipboard.writeText = () => new Promise((_,r)=>{ reject = r; });
  const staleFailure = copy.click();
  modal.close();
  open.click();
  modal.onclose(); // 上次关闭事件到达时，弹窗已再次打开。
  resolve(); reject(Error('denied'));
  await Promise.all([staleSuccess,staleFailure]);
  assert.equal(fallback,0);
  assert.ok(!get('export-preview').focused);
  assert.equal(copy.textContent,'一键复制');
  assert.equal(get('export-status').textContent,'');
  context.navigator.clipboard.writeText = async()=>{};
  await copy.click();
  oldTimer.fn();
  assert.equal(copy.textContent,'已复制');
});

test('下载接口缺失或点击抛错时提示替代操作，立即移除链接和回收 URL', async () => {
  const {context,get} = await startPanel(exportDetail());
  get('export-text').click();
  const message = '当前环境不支持直接下载，请使用一键复制';
  context.URL = class extends URL { static createObjectURL = undefined; };
  get('export-download').click();
  assert.equal(get('export-status').textContent,message);
  const {revoked} = observeDownloads(context);
  context.document.body = element('body');
  context.document.createElement = tag => ({...element(tag),click() { throw Error('blocked'); }});
  get('export-status').textContent = '';
  get('export-download').click();
  assert.equal(get('export-status').textContent,message);
  assert.equal(context.document.body.children.length,0);
  assert.deepEqual(revoked,['blob:export-1']);
});

test('导出预览拦住搜索快捷键，连续牌册更新在关闭后只刷新一次', async () => {
  const detail = exportDetail();
  const {context,get,calls,listeners} = await startPanel(detail);
  const count = () => calls.filter(u=>u.pathname === '/api/deck').length;
  const slash = () => listeners.get('keydown')({key:'/',target:{closest:()=>null},preventDefault(){}});
  get('export-text').click();
  slash();
  assert.ok(!get('search').focused);
  detail.cards[0].qty = 2;
  context.receiveEvent('binder_updated',{});
  context.receiveEvent('binder_updated',{});
  const modal = get('export-modal');
  modal.onclick({target:get('export-preview')});
  assert.ok(modal.open);
  assert.equal(count(),1);
  modal.onclick({target:modal});
  await wait();
  assert.equal(count(),2);
  slash();
  assert.ok(get('search').focused);
  get('export-text').click();
  assert.equal(get('export-preview').value,'2 Island');
});

test('初始、切换、空列表与休眠禁用导出，切换与休眠关闭预览并回收待释放的下载', async () => {
  let decks = [deck,{...deck,deck_id:'02'}];
  const {context,get,exportDisabledAtStart} = await startPanel(null,{
    deckList:()=>decks, deckDetail:id=>exportDetail(undefined,decks.find(d=>d.deck_id === id)),
  });
  const {revoked} = observeDownloads(context);
  const button = get('export-text'), modal = get('export-modal');
  assert.equal(exportDisabledAtStart,true);
  assert.equal(button.disabled,false);
  button.click();
  get('export-download').click();
  context.receiveEvent('binder_updated',{});
  const switching = context.switchToDeck('02');
  assert.equal(modal.open,false);
  assert.equal(button.disabled,true);
  assert.deepEqual(revoked,['blob:export-1']);
  await switching;
  assert.equal(button.disabled,false);
  button.click();
  decks = [];
  await get('reload').click();
  assert.equal(button.disabled,true);
  assert.equal(modal.open,false);
  button.click();
  assert.equal(modal.open,false);
  decks = [deck];
  await get('reload').click();
  assert.equal(button.disabled,false);
  button.click();
  get('export-download').click();
  get('export-download').click();
  context.onSuspend();
  assert.equal(button.disabled,true);
  assert.equal(modal.open,false);
  assert.deepEqual(revoked,['blob:export-1','blob:export-2','blob:export-3']);
  assert.equal(runInNewContext('pendingBlobUrls.size',context),0);
});

test('未持有按张数统计、筛选和分组，两种卡表视图均显示槽位备注', async () => {
  const cards = [slot('Planned','地牌',0,{qty:3,physical_status:'unowned',collector_number:'CMM 123',note:'待购'}),slot('Owned','神器',1)];
  const stats = deckStats(cards);
  assert.equal(stats.unowned_count,3);
  assert.equal(stats.proxy_count,0);
  assert.equal(stats.in_transit_count,0);
  const {get,statusFilters} = await startPanel({deck,cards,stats,tactics:[]});
  const metric = get('numbers').children.find(row=>row.children[0].textContent === '未持有');
  assert.equal(metric.children[1].textContent,'3');
  const button = statusFilters.find(b=>b.dataset.status === 'unowned');
  assert.equal(button.textContent,'未持有 3');
  button.onclick();
  assert.equal(get('shown').textContent,'3 张');
  get('group').value = 'state'; get('group').onchange();
  for (const mode of ['text','visual']) {
    get(mode).onclick();
    const [group] = get('groups').children;
    assert.equal(group.children[0].textContent,'未持有');
    assert.equal(group.querySelector('.unowned').textContent,'未持有');
    const meta = group.querySelector('.meta').textContent;
    assert.match(meta,/待购/);
    assert.doesNotMatch(meta,/CMM 123/);
    assert.ok(!group.querySelector('.printing-badge'));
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
    vault:{found:true,own_deck_cards:[{physical_status:'unowned',collector_number:'CMM 123',note:'待购',qty:1}],friend_deck_cards:[],binder_items:[],idle_proxies:[],in_transit_items:[],precon_maybe_items:[]}});
  pending[1](details('A','https://SCRYFALL.com/card/a')); await newer; pending[0](details('Front')); await opening;
  assert.equal(get('external').hidden,false);
  assert.equal(get('external').href,'https://scryfall.com/card/a');
  assert.equal(get('title').textContent,'A'); assert.equal(get('assets').children.length,6);
  const planned = get('assets').children[0].children[1];
  assert.match(planned.children.map(n => n.textContent).join(''),/待购/);
  assert.doesNotMatch(planned.children.map(n => n.textContent).join(''),/CMM 123/);
  assert.equal(planned.children.at(-1).textContent,'未持有');
  assert.equal(get('rule-text').children.at(-1).textContent,'测试规则。');
  modes[0].onclick(); assert.equal(get('rule-text').children.at(-1).textContent,'Test rule.');
  get('flip').onclick(); assert.equal(get('rule-text').children.at(-1).textContent,'Back.');
  const rulings = get('rulings-box'); rulings.open = true; await rulings.ontoggle();
  const rows = get('rulings-list').children;
  assert.equal(rows[1].children[0].textContent,'中文裁定。');
  rows[0].children[1].onclick();
  assert.equal(get('rulings-list').children[1].children[0].textContent,'English ruling.');
  const refresh = get('refresh').onclick();
  assert.equal(get('refresh').disabled, true);
  assert.equal(calls.filter(u=>u.pathname==='/api/rulings').length, 1);
  pending[2](details('A','https://user@scryfall.com/card/a')); await refresh;
  assert.equal(get('refresh').disabled, false);
  assert.equal(get('external').hidden,true);
  assert.equal(get('external').href, undefined);
  assert.equal(get('rule-text').children.at(-1).textContent,'Back.');
  assert.deepEqual(calls.filter(u=>u.pathname==='/api/rulings').map(u=>u.searchParams.get('refresh')), ['0','1']);
  assert.equal(calls.filter(u=>u.pathname==='/api/card').at(-1).searchParams.get('refresh'),'1');
  const tile = get('groups').children.flatMap(group => group.children[1].children)
    .find(button => button.querySelector('.card-name').textContent === 'A');
  const reopening = tile.click();
  pending[3](details('A','https://scryfall.com:444/card/a')); await reopening;
  assert.equal(get('external').hidden,true);
  assert.equal(rulings.open, false);
  assert.equal(get('rule-text').children.at(-1).textContent,'测试规则。');
  get('dismiss').onclick(); assert.equal(signals.length,8);
  assert.ok(calls.filter(u=>u.pathname==='/api/deck').every(u=>!u.searchParams.has('refresh')));
});

test('套牌浮窗刷新进行中禁用按钮，接口失败后恢复', async () => {
  const cards = [slot('Sol Ring', '神器', 1)];
  const { context, get, calls, pending } = await startPanel({ deck, cards, stats: deckStats(cards), tactics: [] });
  const opening = context.openCard('Sol Ring');
  pending[0](reply({ card: { id, en_name: 'Sol Ring', faces: [{ name: 'Sol Ring' }] }, vault: {} }));
  await opening;
  const button = get('refresh');
  const refresh = button.onclick();
  assert.equal(button.disabled, true);
  await button.onclick();
  assert.equal(calls.filter(u => u.pathname === '/api/card' && u.searchParams.get('refresh') === '1').length, 1);
  pending[1](Response.json({ error: '上游错误' }, { status: 503 }));
  await refresh;
  assert.equal(get('status').textContent, '上游错误');
  assert.equal(button.disabled, false);
});

test('套牌浮窗切回在途刷新的牌时禁用按钮且不发请求', async () => {
  const cards = [slot('Sol Ring', '神器', 1), slot('Other', '神器', 1)];
  const { context, get, calls, pending } = await startPanel({ deck, cards, stats: deckStats(cards), tactics: [] });
  const response = name => reply({ card: { en_name: name, faces: [{ name }] }, vault: {} });
  const first = context.openCard('Sol Ring');
  pending[0](response('Sol Ring'));
  await first;
  const button = get('refresh');
  const refreshing = button.click();
  assert.equal(button.disabled, true);
  const second = get('next').click();
  pending[2](response('Other'));
  await second;
  assert.equal(get('title').textContent, 'Other');
  assert.equal(button.disabled, false);

  const returning = get('previous').click();
  assert.equal(button.disabled, true);
  pending[3](response('Sol Ring'));
  await returning;
  assert.equal(get('title').textContent, 'Sol Ring');
  assert.equal(button.disabled, true);
  const beforeRepeat = calls.length;
  button.click();
  assert.equal(calls.length, beforeRepeat);
  pending[1](response('Sol Ring'));
  await refreshing;
  assert.equal(button.disabled, false);
});

test('套牌浮窗切牌后可刷新当前牌，旧牌结束时保留当前刷新状态', async () => {
  const cards = [slot('Sol Ring', '神器', 1), slot('Other', '神器', 1)];
  const { context, get, calls, pending } = await startPanel({ deck, cards, stats: deckStats(cards), tactics: [] });
  const response = name => reply({ card: { en_name: name, faces: [{ name }] }, vault: {} });
  const first = context.openCard('Sol Ring');
  pending[0](response('Sol Ring'));
  await first;
  const button = get('refresh');
  const refreshingA = button.click();
  assert.equal(button.disabled, true);
  const second = context.openCard('Other');
  pending[2](response('Other'));
  await second;
  assert.equal(get('title').textContent, 'Other');
  assert.equal(button.disabled, false);
  const refreshingB = button.click();
  assert.equal(button.disabled, true);
  assert.equal(calls.filter(u => u.pathname === '/api/card' &&
    u.searchParams.get('name') === 'Other' && u.searchParams.get('refresh') === '1').length, 1);

  pending[1](response('Sol Ring'));
  await refreshingA;
  assert.equal(button.disabled, true);
  assert.equal(get('title').textContent, 'Other');
  pending[3](response('Other'));
  await refreshingB;
  assert.equal(button.disabled, false);
  assert.equal(get('title').textContent, 'Other');
});

for (const separate of [false,true]) test('套牌详情 · ' + (separate ? '翻面切换中英文标题' : '共图多面牌保留完整中英文标题'), async () => {
  const card = {en_name:'Front // Back',zh_name:'正面 // 背面',separate_images:separate,
    faces:[{name:'Front',printed_name:'正面'},{name:'Back',printed_name:'背面'}]};
  const cards = [slot(card.en_name,'神器',2)];
  const {context,get,pending} = await startPanel({deck,cards,stats:deckStats(cards),tactics:[]});
  const opening = context.openCard(card.en_name);
  pending[0](reply({card,vault:{found:false}})); await opening;
  assert.equal(get('card-modal').open,true);
  const titles = () => ['title','subtitle'].map(id => get(id).textContent);
  assert.equal(get('flip').hidden,!separate);
  if (separate) {
    assert.deepEqual(titles(),['正面','Front']);
    get('flip').click();
    assert.deepEqual(titles(),['背面','Back']);
  } else assert.deepEqual(titles(),[card.zh_name,card.en_name]);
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
  assert.equal(a.querySelector('img.card-art'),undefined);
  assert.equal(b.querySelector('img.card-art').src,'blob:B-old');
  detail.cards = ['A','B'].map(name=>printing(name,'new',3));
  detail.stats = deckStats(detail.cards);
  detail.prefetching = false;
  assert.equal(timers[0].ms,1500);
  await timers.shift().fn(); await wait();
  assert.deepEqual(calls.filter(u=>u.pathname==='/api/image').map(u=>u.searchParams.get('id')),
    ['A-old','B-old','A-new','B-new']);
  assert.equal(a.querySelector('img.card-art').src,'blob:A-new');
  assert.equal(b.querySelector('img.card-art').src,'blob:B-new');
  assert.equal(a.querySelector('strong').textContent,'A-new');
  assert.deepEqual(revoked,['blob:B-old']);
  assert.deepEqual(structuredClone(runInNewContext('data.cards',context)),detail.cards);
  assert.equal(get('curve').children[3].children[0].textContent,'2');
  assert.equal(timers.length,0);
});

test('元数据仍缺失但预取已结束时，退避重拉最多八次', async () => {
  const detail = {deck,cards:[],stats:deckStats([]),tactics:[],prefetching:false,missing_meta_count:1};
  const {timers,calls} = await startPanel(detail);
  for (const delay of [1500,3000,5000,6000,6000,6000,6000,6000]) {
    assert.equal(timers[0].ms,delay);
    await timers.shift().fn();
  }
  assert.equal(timers.length,0);
  assert.equal(calls.filter(u=>u.pathname==='/api/deck').length,9);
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

test('五个战术页签、同窗预览和补全期间的展开状态', async () => {
  const cards = [slot('Ponder','瞬间与法术',1)];
  const snapshot = {guide:{tactical_guide:{
    core_plan:{summary:['Ponder'],key_cards:['Ponder']},
    mulligan:{keep_criteria:['Ponder'],bottom:['Ponder']},
    tutors:{items:[{card:'Ponder',scope:'合成夹具',targets:[]}]},
    hate_strategy:{threats:[{category:'检索限制',severity:'high',cards:['Opposition Agent'],counterplay:'Ponder'}]},
  }},spellbook_combos:[{id:'fixture',uses:['Ponder'],steps:['Cast Ponder.']}]};
  const detail = {deck,cards,stats:deckStats(cards),tactics:[],tactics_guide:buildTacticsGuide(snapshot,deck,cards),prefetching:true};
  const [combo] = detail.tactics_guide.combos;
  combo.url = 'https://commanderspellbook.com/combo/1';
  detail.tactics_guide.combos.push(
    {...combo, id:'userinfo', url:'https://user@commanderspellbook.com/combo/2'},
    {...combo, id:'port', url:'https://commanderspellbook.com:444/combo/3'},
  );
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
  const sourceLinks = node => node.children.flatMap(child => child.tag === 'a' ? [child.href] : sourceLinks(child));
  assert.deepEqual(sourceLinks(body), [combo.url]);
  const fold = body.querySelectorAll('[data-combo-id]')[0], chip = body.querySelector('.card-chip');
  fold.open = true; body.scrollTop = 97;
  detail.cards[0].zh_name = '沉思'; detail.prefetching = false;
  await timers.shift().fn();
  assert.strictEqual(body.querySelectorAll('[data-combo-id]')[0],fold); assert.ok(fold.open);
  assert.strictEqual(body.querySelector('.card-chip'),chip); assert.equal(chip.textContent,'沉思');
  assert.equal(chip.title,'沉思 · Ponder'); assert.equal(body.scrollTop,97); assert.equal(tabs[4].attrs['aria-selected'],'true');
  await context.selectDeck('01');
  assert.ok(body.querySelectorAll('[data-combo-id]')[0].open);
});

test('卡墙和列表优先显示版本图，失败回退，补齐英文图时保留成功的版本图', async () => {
  const printing = {set_code:'cmm',collector_number:'410★',lang:'zhs',finish:'foil',qty:1};
  const cards = ['A','B'].map(name => slot(name,'神器',1,{printings:[printing,{...printing,lang:'en'}],
    printing_image_url:'/api/image?set=cmm&cn=410&name='+name}));
  const detail = {deck,cards,stats:deckStats(cards),tactics:[],prefetching:true,missing_meta_count:2};
  class Images extends URL {
    static createObjectURL(blob) { return 'blob:'+blob.id; }
    static revokeObjectURL() {}
  }
  const {context,get,seen,observed,timers,calls,pending} = await startPanel(detail,{
    urlClass:Images, imageResponse(url) {
      const p = url.searchParams;
      if (p.get('name') === 'B') return new Response(null,{status:404});
      return {ok:true,blob:async()=>({id:p.get('name') || p.get('id')})};
    },
  });
  const [a,b] = observed;
  seen([a,b].map(target=>({target,isIntersecting:true})));
  await wait();
  const original = a.querySelector('img.card-art');
  assert.equal(original.src,'blob:A');
  assert.equal(b.querySelector('img.card-art'),undefined);
  assert.equal(get('groups').querySelector('.printing-badge').textContent,'CMM #410★ · 简中 · 闪 +1');
  detail.cards = cards.map(c=>({...c,card_id:id,image_url_en:'/api/image?id=default'+c.en_name}));
  detail.prefetching = false; detail.missing_meta_count = 0;
  await timers.shift().fn(); await wait();
  assert.equal(a.dataset.src,cards[0].printing_image_url);
  assert.strictEqual(a.querySelector('img.card-art'),original);
  assert.equal(b.querySelector('img.card-art').src,'blob:defaultB');
  assert.equal(calls.some(u=>u.searchParams.get('id')==='defaultA'),false);
  for (const term of ['CMM','410★','zHs','foil','无匹配']) {
    get('search').value = term; get('search').oninput();
    assert.equal(get('shown').textContent,term === '无匹配' ? '0 张' : '2 张');
  }
  get('clear').onclick(); get('text').onclick();
  const [first,second] = get('groups').querySelector('.list').children;
  first.onfocus(); second.onpointerenter();
  assert.equal(first.querySelector('.preview').src,'blob:A');
  assert.equal(second.querySelector('.preview').src,'blob:defaultB');

  const opening = context.openCard('A'); await wait();
  pending[0](reply({card:{id,en_name:'A',faces:[{name:'A'}]},vault:{found:true,own_deck_cards:[],
    binder_items:[{qty:3,printings:[printing]}],idle_proxies:[],friend_deck_cards:[],precon_maybe_items:[],
    in_transit_items:[{qty:2,target_deck_id:null}],unbound_transit_printings:[printing]}}));
  await opening;
  const contents = node => [node.textContent,...node.children.flatMap(contents)];
  const texts = contents(get('assets'));
  assert.equal(texts.filter(s=>s==='CMM #410★ · 简中 · 闪 ×1').length,2);
  assert.ok(texts.includes('其余 2 张未指定版本') && texts.includes('其余 1 张未指定版本'));
});

test('资产弹窗导航保留修饰键，区分当前、已加载、刷新后命中及未知套牌', async () => {
  const mine = { ...deck, deck_id: 1 }, friend = { ...deck, deck_id: 2, title: '朋友', is_owner_deck: 0 };
  const extra = { ...deck, deck_id: 'new_one' };
  const list = [mine, friend];
  const host = { skipSse: true };
  const cards = [slot('Card', '神器', 1)];
  const detail = { deck: mine, cards, stats: deckStats(cards), tactics: [] };
  const { context, get, calls, pending } = await startPanel(detail, {
    host, search: '?deck=1&project=p', deckList: () => list,
    deckDetail: wanted => ({ ...detail, deck: list.find(d => String(d.deck_id) === wanted) }),
  });
  const history = [];
  context.history.replaceState = (_, __, path) => history.push(path);
  const vault = { found: true, own_deck_cards: [{ deck_id: '1', qty: 1 }],
    friend_deck_cards: [{ deck_id: '2', qty: 1 }, { deck_id: '-invalid', qty: 1 }, { deck_id: 'a'.repeat(33), qty: 1 }], binder_items: [], idle_proxies: [],
    in_transit_items: [{ qty: 1, target_deck_id: 'new_one' }, { qty: 1, target_deck_id: 'missing' }], precon_maybe_items: [] };
  const open = async () => {
    const opening = get('groups').querySelector('button.tile').click();
    pending.at(-1)(reply({ card: { id, en_name: 'Card', zh_source: 'mtgch', zh_print_set_name: '系列', has_zh_print: true,
      faces: [{ name: 'Card', printed_text: '异能' }] }, vault }));
    await opening;
    assert.equal(get('rule-text').children[0].textContent, '中文规则（mtgch.com · 系列）');
  };
  const link = (group, row = 1) => get('assets').children[group].children[row].querySelector('a');
  const event = (overrides = {}) => ({ button: 0, preventDefault() { this.defaultPrevented = true; }, ...overrides });
  await open();
  assert.equal(get('assets').children[0].tag, 'details');
  assert.ok(!get('assets').children[0].open);
  assert.equal(link(2).href, '/decks?deck=2&project=p');
  assert.equal(link(2, 2), undefined);
  assert.equal(link(2, 3), undefined);
  assert.equal(link(4).className, 'deck-link');
  for (const mod of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { button: 1 }, { defaultPrevented: true }]) {
    const e = event(mod);
    link(2).onclick(e);
    assert.equal(Boolean(e.defaultPrevented), Boolean(mod.defaultPrevented));
    assert.ok(get('card-modal').open);
  }
  const count = calls.length;
  link(0).onclick(event());
  assert.ok(!get('card-modal').open);
  assert.equal(calls.length, count);
  assert.equal(history.length, 0);
  await open();
  const click = event();
  link(2).onclick(click);
  await wait();
  assert.ok(click.defaultPrevented);
  assert.equal(get('deck-title').textContent, '朋友');
  assert.equal(history.at(-1), '/decks?deck=2&project=p');
  assert.equal(calls.filter(u => u.pathname === '/api/decks').length, 1);
  list.push(extra);
  await open();
  link(4).onclick(event());
  await wait();
  assert.equal(calls.filter(u => u.pathname === '/api/decks').length, 2);
  assert.equal(history.at(-1), '/decks?deck=new_one&project=p');
  await open();
  link(4, 2).onclick(event());
  await wait();
  assert.equal(get('deck-status').textContent, '未找到套牌 missing');
  assert.equal(history.length, 2);
  assert.equal(get('deck-select').value, 'new_one');
  assert.ok(!get('card-modal').open);
  for (const raw of ['//evil.example', '/\\evil', 'https://evil.example', '/\t/evil.example']) {
    host.deckHref = () => raw;
    await open();
    assert.equal(link(2).href, '/decks?deck=2&project=p');
  }
  assert.match(asset('decks.css'), /\.asset a\.deck-link\s*\{[^}]*color:var\(--dv-accent\)/);
});

test('未加载单例脚本时套牌弹窗仍可打开，单卡链接按宿主设置使用原生导航', async () => {
  const detail = exportDetail([slot('Sol Ring', '神器', 1)]);
  for (const inPlaceNav of [false, true]) {
    const { context, get, pending } = await startPanel(detail, { singleton: false, host: { inPlaceNav } });
    assert.equal(context.window.MTGViewerSingleton, undefined);
    const opening = context.openCard('Sol Ring');
    pending[0]?.(reply({ card: { id, en_name: 'Sol Ring', faces: [{ name: 'Sol Ring' }] }, vault: {} }));
    await opening;
    const link = get('open-single');
    assert.equal(get('card-modal').open, true);
    assert.equal(link.hidden, false);
    assert.equal(link.href, '/?card=Sol+Ring&project=p');
    assert.equal(link.title, '在单卡页打开');
    assert.equal(link.target, inPlaceNav ? '_self' : '_blank');
    assert.equal(link.rel, inPlaceNav ? undefined : 'noopener noreferrer');
    assert.equal(link.onclick, null);
    for (const invalid of [null, '   ', 'a\tb', 'x'.repeat(201)]) {
      context.syncSingleLink(invalid);
      assert.equal(link.hidden, true);
      assert.equal(link.href, undefined);
      assert.equal(link.onclick, null);
    }
  }
});

test('弹窗直达单卡页，保留修饰键与拦截回退，休眠时关闭弹窗并停止图片与 SSE', async () => {
  const opened = [];
  let callbacks, allowed = false, dormant = false, stream;
  const singleton = options => {
    callbacks = options;
    return { isDormant: () => dormant, isTopLevel: () => true, windowTarget: k => 'test:' + k,
      eventQuery: () => ({ kind: options.kind, pageId: 'decks-page', busy: '0' }),
      receive(event, data) {
        if (event !== 'superseded') return false;
        dormant = true; options.onSuspend(); options.onDormantChange(true, data);
        return true;
      },
      openPeer(...args) { opened.push(structuredClone(args)); return allowed; } };
  };
  const cards = [slot('A & B', '神器', 3, { image_url_en: '/api/image?id=A' })];
  const detail = { deck, cards, stats: deckStats(cards), tactics: [] };
  const { context, get, observed, seen, signals, eventSignal, calls } = await startPanel(detail, { singleton,
    events: () => new Response(new ReadableStream({ start: controller => { stream = controller; } })) });
  assert.equal(callbacks.kind, 'decks');
  assert.equal(callbacks.scope, 'p');
  const eventQuery = calls.find(url => url.pathname === '/api/events').searchParams;
  assert.deepEqual(Object.fromEntries(eventQuery), { kind: 'decks', pageId: 'decks-page', busy: '0', project: 'p' });
  seen([...observed].map(target => ({ target, isIntersecting: true })));
  assert.equal(signals.length, 1);
  void context.openCard('A & B');
  const modal = get('card-modal'), link = get('open-single');
  assert.equal(link.href, '/?card=A+%26+B&project=p');
  assert.equal(link.target, 'test:card');
  const event = { button: 0, preventDefault() { this.defaultPrevented = true; } };
  link.onclick({ ...event, ctrlKey: true });
  assert.equal(opened.length, 0);
  const original = context.location.href;
  link.onclick(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(modal.open, true);
  assert.equal(context.location.href, 'http://localhost/?card=A+%26+B&project=p');
  context.location.href = original;
  event.defaultPrevented = false;
  allowed = true;
  const href = link.href;
  link.onclick(event);
  assert.deepEqual(opened.at(-1), ['card', href, { action: 'focus_card', card: 'A & B' }]);
  assert.ok(event.defaultPrevented && !modal.open && link.hidden);
  void context.openCard('A & B');
  get('lightbox').showModal();
  assert.ok(!eventSignal.aborted);
  const before = signals.length;
  stream.enqueue(new TextEncoder().encode('event: superseded\ndata: {"reason":"replaced"}\n\n'));
  await wait();
  seen([...observed].map(target => ({ target, isIntersecting: true })));
  await wait();
  assert.equal(signals.length, before);
  assert.ok(eventSignal.aborted && signals.every(s => s.aborted));
  assert.ok(!modal.open && !get('lightbox').open && !get('singleton-dormant').hidden);
  assert.ok(get('header.toolbar').hidden && get('main').hidden);
});

test('旧宿主传入外开地址时，套牌弹窗仍在本项目内打开单卡', async () => {
  const host = { browserUrl: 'http://127.0.0.1:49001/decks?project=other' };
  const { context, get } = await startPanel(exportDetail(), { host });
  context.syncSingleLink('A & B');
  const link = get('open-single');
  assert.equal(link.href, '/?card=A+%26+B&project=p');
  assert.equal(link.target, '_self');
  for (const invalid of ['', 'a\tb', 'x'.repeat(201)]) {
    context.syncSingleLink(invalid);
    assert.ok(link.hidden);
  }
});

test('套牌页首条快照保留直链选择，后续增量和重连快照应用较新焦点', async () => {
  let stream;
  const list = [deck, { ...deck, deck_id: '02', title: '第二套牌' }];
  const ui = await startPanel(null, {
    search: '?deck=01&project=p',
    deckList: () => list,
    deckDetail: id => ({ deck: list.find(row => row.deck_id === id), cards: [], stats: deckStats([]), tactics: [] }),
    events: () => new Response(new ReadableStream({ start(c) { stream = c; } })),
    health: () => Response.json({ ok: true, project_id: 'p' }),
  });
  const select = ui.get('deck-select');
  const send = async (event, deck_id, seq) => {
    const data = event === 'snapshot' ? { deck_focus: { deck_id, seq } } : { deck_id, seq };
    stream.enqueue(new TextEncoder().encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
    await wait();
  };

  assert.equal(select.value, '01');
  await send('snapshot', '02', 2);
  assert.equal(select.value, '01');
  await send('deck_focus', '02', 2);
  assert.equal(select.value, '01');
  await send('deck_focus', '02', 3);
  assert.equal(select.value, '02');

  stream.close();
  await wait();
  ui.timers.findLast(job => job.ms === 1500).fn();
  await wait();
  await send('snapshot', '01', 4);
  assert.equal(select.value, '01');
});

test('套牌页重连应用较新快照，同序号快照和旧增量保留手动选择', async () => {
  let stream;
  const list = [deck, { ...deck, deck_id: '02', title: '第二套牌' }];
  const ui = await startPanel(null, {
    search: '?project=p',
    deckList: () => list,
    deckDetail: id => ({ deck: list.find(row => row.deck_id === id), cards: [], stats: deckStats([]), tactics: [] }),
    events: () => new Response(new ReadableStream({ start(c) { stream = c; } })),
    health: () => Response.json({ ok: true, project_id: 'p' }),
  });
  const select = ui.get('deck-select');
  const send = (event, data) => stream.enqueue(new TextEncoder().encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
  const reconnect = async () => {
    stream.close();
    await wait();
    ui.timers.findLast(job => job.ms === 1500).fn();
    await wait();
  };
  await reconnect();
  send('snapshot', { deck_focus: { deck_id: '02', seq: 2 } });
  await wait();
  assert.equal(select.value, '02');

  select.value = '01';
  select.onchange();
  await wait();
  await reconnect();
  send('snapshot', { deck_focus: { deck_id: '02', seq: 2 } });
  send('deck_focus', { deck_id: '02', seq: 1 });
  await wait();
  assert.equal(select.value, '01');
  send('deck_focus', { deck_id: '02', seq: 3 });
  await wait();
  assert.equal(select.value, '02');
});

for (const conflict of ['409', 'project_id', null]) test('套牌页事件流中断后核对原项目和所选套牌 · ' + (conflict || '同项目'), async () => {
  let stream, probes = 0;
  const detail = {deck, cards:[], stats:deckStats([]), tactics:[]};
  const ui = await startPanel(detail, {
    events:() => new Response(new ReadableStream({start(controller) { stream = controller; }})),
    health:query => {
      assert.equal(query.get('project'), 'p');
      if (++probes === 1) return Response.json({ok:false});
      return conflict === '409' ? Response.json({}, {status:409}) :
        Response.json({ok:true, project_id:conflict ? 'other' : 'p'});
    },
  });
  const lists = () => ui.calls.filter(url => url.pathname === '/api/decks').length;
  const before = lists();
  stream.error(TypeError('Failed to fetch')); await wait();
  for (let i = 0; i < 2; i++) {
    assert.equal(ui.get('server-offline').hidden, false);
    assert.equal(lists(), before);
    assert.equal(ui.timers.at(-1).ms, 1500);
    ui.timers.pop().fn(); await wait();
  }
  assert.equal(ui.get('server-offline').hidden, true);
  if (conflict) {
    assert.equal(ui.get('conflict').hidden, false);
    const count = ui.calls.length;
    await runInNewContext('subscribe()', ui.context); await ui.context.loadDecks();
    assert.equal(ui.calls.length, count);
  } else {
    assert.equal(lists(), before + 1);
    assert.equal(ui.calls.filter(url => url.pathname === '/api/deck').at(-1).searchParams.get('id'), '01');
  }
});

test('单个主将或牌张缓存不可读时，/api/decks 与 /api/deck 回退牌库译名并正常返回其余套牌', async () => {
  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const goodRecord = { savedAt: Date.now(), zhChecked: true, card: { id, en_name: 'Good Card', zh_name: '缓存译名', faces: [{ name: 'Good Card' }] } };
  const store = {
    metaByName: new Map(),
    readCard(name) {
      if (name === 'Blocked Commander') throw denied;
      if (name === 'Good Card') return goodRecord;
      return null;
    },
  };
  const decks = [
    { ...deck, deck_id: '01', commanders: [{ en_name: 'Blocked Commander', zh_name: '旧主将译名*' }] },
    { ...deck, deck_id: '02', commanders: [{ en_name: 'Good Card', zh_name: '旧牌名' }] },
  ];
  const vault = {
    repoDir: '',
    listDecks: async () => ({ vault_initialized: true, decks }),
    getDeck: async () => ({ vault_initialized: true, deck: decks[0], cards: [
      slot('Blocked Commander', '主将', 3, { role: 'commander', zh_name: '旧主将译名*' }),
      slot('Good Card', '神器', 1, { zh_name: '旧牌名' }),
    ] }),
  };
  const scryfall = { fresh: Boolean, async prefetchCollection() {} };
  const api = createApi({ store, vault, scryfall });
  const listRes = await api.routes.get('GET /api/decks')({});
  assert.equal(listRes.decks.length, 2);
  assert.equal(listRes.decks[0].commanders[0].zh_name, '旧主将译名');
  assert.equal(listRes.decks[1].commanders[0].zh_name, '缓存译名');
  const deckRes = await api.routes.get('GET /api/deck')({ id: '01' });
  assert.equal(deckRes.cards[0].zh_name, '旧主将译名');
  assert.equal(deckRes.cards[1].zh_name, '缓存译名');
});

test('未纳入套牌但在牌册中的牌展示为在牌册中与位置，支持统计、筛选、分组、搜索与弹窗一致', async () => {
  const binderCards = [
    slot('InBinderOne', '神器', 1, {
      physical_status: 'unowned', collector_number: 'OLD 99', note: '待换入',
      binder_entries: [{ entry_id: 'be_1', binder_id: 'bd_1', binder_name: '主牌册', page: 2, pocket: 4, qty: 1 }],
    }),
    slot('InPoolCard', '生物', 2, {
      physical_status: 'unowned',
      binder_entries: [{ entry_id: 'be_2', binder_id: null, binder_name: null, page: null, pocket: null, qty: 1 }],
    }),
    slot('MultiLocCard', '结界', 3, {
      physical_status: 'unowned',
      binder_entries: [
        { entry_id: 'be_3', binder_id: 'bd_1', binder_name: '主牌册', page: 1, pocket: 1, qty: 1 },
        { entry_id: 'be_4', binder_id: 'bd_1', binder_name: '主牌册', page: 1, pocket: 1, qty: 1 },
        { entry_id: 'be_5', binder_id: 'bd_2', binder_name: '备牌册', page: 3, pocket: 2, qty: 1 },
        { entry_id: 'be_6', binder_id: null, binder_name: null, page: null, pocket: null, qty: 1 },
      ],
    }),
    slot('TrulyUnowned', '地牌', 0, { qty: 2, physical_status: 'unowned', binder_entries: [] }),
    slot('OwnedInDeck', '神器', 2, { physical_status: 'genuine', binder_entries: [] }),
  ];

  // Verify API handler passes through binder_entries and separates stats counts.
  const store = { metaByName: new Map(), readCard: () => null };
  const vault = { repoDir: '', getDeck: async () => ({ vault_initialized: true, deck, cards: binderCards }) };
  const scryfall = { fresh: () => true, async prefetchCollection() {} };
  const apiDeck = await createApi({ store, vault, scryfall }).routes.get('GET /api/deck')({ id: '01' });
  assert.equal(apiDeck.stats.in_binder_count, 3);
  assert.equal(apiDeck.stats.unowned_count, 2);
  assert.equal(apiDeck.cards[0].binder_entries[0].binder_name, '主牌册');

  const { context, get, statusFilters, pending } = await startPanel({ deck, cards: binderCards, stats: apiDeck.stats, tactics: [] });
  const numbers = Object.fromEntries(get('numbers').children.map(row => [row.children[0].textContent, row.children[1].textContent]));
  assert.equal(numbers['在牌册中'], '3');
  assert.equal(numbers['未持有'], '2');

  // Status filter chips: 在牌册中 vs 未持有.
  const inBinderBtn = statusFilters.find(b => b.dataset.status === 'in_binder');
  const unownedBtn = statusFilters.find(b => b.dataset.status === 'unowned');
  assert.equal(inBinderBtn.textContent, '在牌册中 3');
  assert.equal(unownedBtn.textContent, '未持有 2');
  inBinderBtn.onclick();
  assert.equal(get('shown').textContent, '3 张');

  get('group').value = 'state'; get('group').onchange();
  for (const mode of ['text', 'visual']) {
    get(mode).onclick();
    const [group] = get('groups').children;
    assert.equal(group.children[0].textContent, '在牌册中');
    assert.ok(!group.querySelector('.unowned'));
    const cardsInGroup = group.children[1].children;
    assert.equal(cardsInGroup.length, 3);
    assert.equal(cardsInGroup[0].querySelector('.in-binder').textContent, '在牌册中');
    assert.equal(cardsInGroup[0].querySelector('.binder-loc').textContent, '主牌册 P2-#4');
    assert.match(cardsInGroup[0].querySelector('.meta').textContent, /待换入/);
    assert.doesNotMatch(cardsInGroup[0].querySelector('.meta').textContent, /OLD 99/);
    assert.equal(cardsInGroup[1].querySelector('.binder-loc').textContent, '未入册牌仓');
    const multiLoc = cardsInGroup[2].querySelector('.binder-loc');
    assert.equal(multiLoc.textContent, '主牌册 P1-#1 ×2 · 备牌册 P3-#2 ×1 等 3 处');
    assert.equal(multiLoc.title, '主牌册 P1-#1 ×2 · 备牌册 P3-#2 ×1 · 未入册牌仓 ×1');
  }

  // Multi-select 在牌册中 + 未持有, then clear and test ONLY 未持有.
  unownedBtn.onclick();
  assert.equal(get('shown').textContent, '5 张');
  inBinderBtn.onclick();
  assert.equal(get('shown').textContent, '2 张');
  assert.equal(get('groups').children[0].children[0].textContent, '未持有');

  // Binder name search.
  get('clear').onclick();
  get('search').value = '主牌册'; get('search').oninput();
  assert.equal(get('shown').textContent, '2 张');

  // Card detail modal shows 在牌册中 instead of 未持有 when card is in binder_entries.
  const opening = context.openCard('InBinderOne', false, binderCards[0]);
  await wait();
  pending[0](reply({
    card: { id, en_name: 'InBinderOne', faces: [{ name: 'InBinderOne', oracle_text: 'Test.' }] },
    vault: {
      found: true, owned: true,
      own_deck_cards: [{ deck_id: '01', deck_title: '测试套牌', physical_status: 'unowned', qty: 1, note: '待换入' }],
      friend_deck_cards: [],
      binder_items: [{ qty: 1, bucket: '神器', qty_verified: 1, printings: [] }],
      binder_entries: [{ entry_id: 'be_1', binder_id: 'bd_1', binder_name: '主牌册', page: 2, pocket: 4, qty: 1 }],
      idle_proxies: [], in_transit_items: [], precon_maybe_items: [],
    },
  }));
  await opening;
  const ownDeckRow = get('assets').children[0].children[1];
  assert.equal(ownDeckRow.children.at(-1).textContent, '在牌册中');
  assert.equal(ownDeckRow.children.at(-1).className, 'badge in-binder');
});

test('弹窗打开期间收到 binder_updated 事件延后至关闭弹窗后刷新套牌，未开弹窗时立即刷新', async () => {
  const encoder = new TextEncoder();
  const waiters = [];
  const pushEvent = text => {
    const chunk = encoder.encode(text);
    const next = waiters.shift();
    if (next) next({ done: false, value: chunk });
  };
  let detailCards = [slot('CardA', '神器', 1, { physical_status: 'unowned', binder_entries: [] })];
  const { context, get, calls } = await startPanel(null, {
    deckDetail: () => ({ deck, cards: detailCards, stats: deckStats(detailCards), tactics: [] }),
    events: () => ({
      ok: true,
      body: { getReader: () => ({ read: () => new Promise(resolve => waiters.push(resolve)) }) },
    }),
  });
  const deckCalls = () => calls.filter(u => u.pathname === '/api/deck').length;
  assert.equal(deckCalls(), 1);
  assert.equal(get('groups').children[0].querySelector('.unowned').textContent, '未持有');

  // Open modal, then simulate binder_updated while modal is open: must NOT reload until modal closes.
  void context.openCard('CardA', false, detailCards[0]);
  await wait();
  assert.equal(get('card-modal').open, true);
  detailCards = [slot('CardA', '神器', 1, {
    physical_status: 'unowned',
    binder_entries: [{ entry_id: 'be_1', binder_id: 'bd_1', binder_name: '新牌册', page: 1, pocket: 3, qty: 1 }],
  })];
  pushEvent('event: binder_updated\ndata: {"revision":"a"}\n\n');
  await wait();
  assert.equal(deckCalls(), 1);

  // Close modal -> deferred binder refresh fires and updates badge + location.
  get('dismiss').onclick();
  await wait();
  assert.equal(deckCalls(), 2);
  assert.equal(get('groups').children[0].querySelector('.in-binder').textContent, '在牌册中');
  assert.equal(get('groups').children[0].querySelector('.binder-loc').textContent, '新牌册 P1-#3');

  // When modal is closed, binder_updated refreshes immediately.
  detailCards = [slot('CardA', '神器', 1, { physical_status: 'unowned', binder_entries: [] })];
  pushEvent('event: binder_updated\ndata: {"revision":"b"}\n\n');
  await wait();
  assert.equal(deckCalls(), 3);
  assert.equal(get('groups').children[0].querySelector('.unowned').textContent, '未持有');
});

for (const modalOpen of [false, true]) {
  test('套牌页恢复可见后补读隐藏期间的库存变化 · ' + (modalOpen ? '弹窗打开' : '弹窗关闭'), async () => {
    const streams = [];
    const snapshot = new TextEncoder().encode('event: snapshot\ndata: {"deck_focus":{"deck_id":"02","seq":1}}\n\n');
    let cards = [slot('CardA', '神器', 1, { physical_status: 'unowned', binder_entries: [] })];
    const { context, get, calls, setHidden } = await startPanel(null, {
      deckDetail: () => ({ deck, cards, stats: deckStats(cards), tactics: [] }),
      events: ({ signal }) => {
        streams.push(signal);
        return new Response(new ReadableStream({ start(controller) { controller.enqueue(snapshot); } }));
      },
    });
    const deckReads = () => calls.filter(u => u.pathname === '/api/deck').map(u => u.searchParams.get('id'));
    assert.deepEqual(deckReads(), ['01']);
    assert.equal(get('groups').querySelector('.unowned').textContent, '未持有');
    if (modalOpen) {
      void context.openCard('CardA', false, cards[0]);
      await wait();
      assert.equal(get('card-modal').open, true);
    }

    setHidden(true);
    assert.equal(streams[0].aborted, true);
    cards = [slot('CardA', '神器', 1, {
      physical_status: 'unowned',
      binder_entries: [{ entry_id: 'be_1', binder_id: 'bd_1', binder_name: '新牌册', page: 1, pocket: 3, qty: 1 }],
    })];
    assert.deepEqual(deckReads(), ['01']);

    setHidden(false);
    await wait();
    assert.equal(streams.length, 2);
    if (modalOpen) {
      assert.equal(get('card-modal').open, true);
      assert.deepEqual(deckReads(), ['01']);
      get('dismiss').onclick();
      await wait();
    }
    assert.deepEqual(deckReads(), ['01', '01']);
    assert.equal(get('groups').querySelector('.in-binder').textContent, '在牌册中');
    assert.equal(get('groups').querySelector('.binder-loc').textContent, '新牌册 P1-#3');
    setHidden(true);
  });
}

test('存在状态支持多选组合、与仅 GC 自由叠加，牌友套牌隐藏状态芯片且实时同步张数', async () => {
  const binder = [{ entry_id: 'be_1', binder_id: 'bd_1', binder_name: '主牌册', page: 1, pocket: 1, qty: 1 }];
  const ownerCards = [
    slot('GenGC', '神器', 1, { physical_status: 'genuine', is_game_changer: 1 }),
    slot('GenPlain', '生物', 2, { physical_status: 'genuine' }),
    slot('ProxyCard', '结界', 3, { physical_status: 'proxy' }),
    slot('BinderGC', '神器', 2, { physical_status: 'unowned', is_game_changer: 1, binder_entries: binder }),
    slot('BinderPlain', '生物', 3, { physical_status: 'unowned', binder_entries: binder }),
    slot('UnownedGC', '神器', 4, { physical_status: 'unowned', is_game_changer: 1, binder_entries: [] }),
    slot('UnownedPlain', '地牌', 0, { qty: 2, physical_status: 'unowned', binder_entries: [] }),
  ];
  const friendDeck = { ...deck, deck_id: '02', author: '朋友', title: '牌友套牌', is_owner_deck: 0 };
  const friendCards = [slot('FriendCard', '生物', 2, { physical_status: 'untracked' })];
  const ui = await startPanel(null, {
    deckList: () => [deck, friendDeck],
    deckDetail: id => id === '02'
      ? { deck: friendDeck, cards: friendCards, stats: deckStats(friendCards), tactics: [] }
      : { deck, cards: ownerCards, stats: deckStats(ownerCards), tactics: [] },
  });
  const byStatus = key => ui.statusFilters.find(b => b.dataset.status === key);
  const allBtn = ui.filters.find(b => b.dataset.filter === 'all');
  const gcBtn = ui.filters.find(b => b.dataset.filter === 'gc');

  // Verify dynamic counts and empty-status class.
  assert.equal(ui.get('status-filters').hidden, false);
  assert.equal(byStatus('genuine').textContent, '正版 2');
  assert.equal(byStatus('proxy').textContent, '代牌 1');
  assert.equal(byStatus('in_transit').textContent, '在途 0');
  assert.match(byStatus('in_transit').className, /\bis-empty\b/);
  assert.equal(byStatus('in_binder').textContent, '在牌册中 2');
  assert.equal(byStatus('unowned').textContent, '未持有 3');
  assert.equal(allBtn.attrs['aria-pressed'], 'true');
  assert.equal(ui.get('shown').textContent, '8 张');

  // Multi-select 在牌册中 + 未持有 -> 5 张.
  byStatus('in_binder').onclick();
  byStatus('unowned').onclick();
  assert.equal(allBtn.attrs['aria-pressed'], 'false');
  assert.equal(byStatus('in_binder').attrs['aria-pressed'], 'true');
  assert.equal(byStatus('unowned').attrs['aria-pressed'], 'true');
  assert.equal(ui.get('shown').textContent, '5 张');

  // Combine with 仅 GC -> 2 张 (BinderGC + UnownedGC).
  gcBtn.onclick();
  assert.equal(gcBtn.attrs['aria-pressed'], 'true');
  assert.equal(ui.get('shown').textContent, '2 张');

  // Toggle off 未持有 while keeping 仅 GC + 在牌册中 -> 1 张 (BinderGC).
  byStatus('unowned').onclick();
  assert.equal(ui.get('shown').textContent, '1 张');

  // Click 全部 -> resets all status chips and 仅 GC.
  allBtn.onclick();
  assert.equal(allBtn.attrs['aria-pressed'], 'true');
  assert.equal(gcBtn.attrs['aria-pressed'], 'false');
  assert.ok(ui.statusFilters.every(b => b.attrs['aria-pressed'] === 'false'));
  assert.equal(ui.get('shown').textContent, '8 张');

  // Switch to friend deck -> hides #status-filters.
  await ui.context.selectDeck('02');
  assert.equal(ui.get('status-filters').hidden, true);
  assert.equal(ui.get('shown').textContent, '1 张');
});

test('视觉占位和脚注保留费用图标，卡图插入和摘除互不干扰，文本列可独立预览', async () => {
  const cards = [slot('Mana', '神器', 7, { mana_cost: '{5}{U}{R}' })];
  const { context, get } = await startPanel({ deck, cards, stats: deckStats(cards), tactics: [] });
  const extract = context.window.MTGManaSymbols.extractText;
  const groups = get('groups');
  const picture = groups.querySelector('.picture');
  const icon = picture.querySelector('img.mana-icon');
  assert.equal(icon.alt, '{5}');
  assert.equal(extract(groups.querySelector('.meta')), '1× · {5}{U}{R} · 正版');
  assert.equal(groups.querySelector('.meta').querySelector('.mana-cost').children.length, 3);
  context.putImage(picture, 'blob:art');
  context.putImage(picture, 'blob:other');
  assert.equal(picture.querySelector('img.card-art').src, 'blob:art');
  picture.querySelector('img.card-art').remove();
  assert.equal(picture.querySelector('img.card-art'), undefined);
  assert.equal(picture.querySelector('img.mana-icon'), icon);
  assert.match(asset('decks.css'), /\.picture img\.card-art\s*\{/);
  get('text').onclick();
  const list = groups.querySelector('.list-card');
  assert.equal(extract(list.querySelector('.mana-cost')), '{5}{U}{R}');
  context.putImage(list, 'blob:preview');
  assert.equal(list.querySelector('img.card-art').className, 'card-art preview');
  list.querySelector('img.mana-icon').onerror();
  await get('reload').onclick();
  assert.match(groups.querySelector('img.mana-icon').src, /code=5&refresh=1/);
});

test('套牌弹窗费用、标识色和规则图标可复制，刷新重试', async () => {
  const cards = [slot('Mana', '神器', 1)];
  const { context, get, pending } = await startPanel({ deck, cards, stats: deckStats(cards), tactics: [] });
  const response = () => reply({ card: { id, en_name: 'Mana', color_identity: 'UG',
    faces: [{ name: 'Mana', mana_cost: '{1}', oracle_text: '{T}: Add {G}.' }] }, vault: {} });
  const open = context.openCard('Mana');
  pending.shift()(response());
  await open;
  assert.equal(get('mana').querySelector('img.mana-icon').alt, '{1}');
  assert.equal(context.window.MTGManaSymbols.extractText(get('traits').querySelector('.identity')), '标识色{U}{G}');
  let copied;
  context.navigator = { clipboard: { writeText: text => { copied = text; } } };
  await get('copy').onclick();
  assert.equal(copied, '英文 Oracle\n{T}: Add {G}.');
  get('rule-text').querySelector('img.mana-icon').onerror();
  const refresh = get('refresh').onclick();
  pending.shift()(response());
  await refresh;
  assert.match(get('rule-text').querySelector('img.mana-icon').src, /code=T&refresh=1/);
});

test('裁定区重试翻译时重新请求已降级的符号', async () => {
  const cards = [slot('Mana', '神器', 1)];
  const { context, get, pending } = await startPanel({ deck, cards, stats: deckStats(cards), tactics: [] });
  const open = context.openCard('Mana');
  pending.shift()(reply({ card: { id, en_name: 'Mana', faces: [{ name: 'Mana' }] }, vault: {} }));
  await open;
  const originalFetch = context.fetch;
  context.fetch = async (path, options) => path.startsWith('/api/rulings?')
    ? reply({ translation_error: path.includes('refresh=0') ? 'offline' : '',
      rulings: [{ published_at: '2026-01-01', comment: 'Pay {W}.', comment_zh: '支付{W}。' }] })
    : originalFetch(path, options);
  const box = get('rulings-box'), list = get('rulings-list');
  box.open = true;
  await box.ontoggle();
  list.querySelector('img.mana-icon').onerror();
  assert.equal(list.querySelector('.mana-fallback').textContent, '{W}');
  const retry = list.querySelector('button');
  assert.equal(retry.textContent, '重试翻译');
  await retry.click();
  assert.match(list.querySelector('img.mana-icon').src, /code=W&refresh=1&_r=1/);
  list.querySelector('img.mana-icon').onerror();
  const refresh = get('refresh').onclick();
  pending.shift()(reply({ card: { id, en_name: 'Mana', faces: [{ name: 'Mana', mana_cost: '{W}' }] }, vault: {} }));
  await refresh;
  for (const node of [get('mana'), list]) {
    assert.match(node.querySelector('img.mana-icon').src, /code=W&refresh=1&_r=2/);
  }
});

test('嵌入帧内未开 inPlaceNav 时弹窗单卡链接走 _self，帧内无法开弹窗', async () => {
  const opened = [];
  const singleton = () => ({ isDormant: () => false, isTopLevel: () => false, windowTarget: k => 'test:' + k,
    openPeer(...args) { opened.push(structuredClone(args)); return false; } });
  const cards = [slot('A & B', '神器', 3, { image_url_en: '/api/image?id=A' })];
  const detail = { deck, cards, stats: deckStats(cards), tactics: [] };
  const { context, get } = await startPanel(detail, { singleton });
  void context.openCard('A & B');
  const link = get('open-single');
  assert.equal(link.href, '/?card=A+%26+B&project=p');
  assert.equal(link.target, '_self');
  assert.equal(link.onclick, null);
  assert.equal(opened.length, 0);
});

test('断连横幅说明如何唤醒服务及在端口变化后打开面板', () => {
  assert.equal(html.match(/<section id="server-offline"[^>]*>([^<]+)<\/section>/)?.[1],
    '本地查牌服务已断开，正在尝试自动重连。刷新浏览器无法唤醒已退出的服务，请在对话中调用一次查牌或牌册状态工具。原端口恢复后本页将自动重连；若端口已更换，请使用工具返回的新面板链接。');
});

const revision = 'a'.repeat(64);
const nextRevision = 'b'.repeat(64);
const editable = (extra = {}) => ({
  ...exportDetail([slot('Island','地牌',0,{ note:'原备注', ...extra })]), deck_edit_revision:revision,
});
const rejected = (status,error_code,details,error = '请求被拒') =>
  ({ok:false,status,json:async () => ({error_code,error,details})});
const preview = ({dry_run,...payload},summary = {},warnings = []) =>
  reply({ normalized_payload:payload, summary, warnings });
async function editPanel(detail = editable(), response = preview, options = {}) {
  const requests = [];
  const panel = await startPanel(detail, { ...options, apply(body) {
    requests.push(body);
    return response(body);
  }});
  const {get,context} = panel;
  void context.openCard('Island');
  get('edit-slot').click();
  const change = (id,value) => {
    const field = get('slot-' + id);
    field.value = String(value);
    return (field.oninput || field.onchange)();
  };
  return {...panel,requests,change};
}

test('调整槽位只对有修订号的本人套牌开放，旧库说明迁移原因', async () => {
  for (const [extra,enabled,message] of [
    [{},true,''], [{deck:{...deck,is_owner_deck:0}},false,''],
    [{deck_edit_revision:null},false,''],
    [{migration_required:true},false,'当前牌册数据库为旧版 Schema，请在终端执行迁移后再编辑'],
  ]) {
    const {get,context} = await editPanel({...editable(),...extra});
    assert.equal(get('edit-slot').hidden,!enabled);
    assert.equal(get('open-swap').hidden,!enabled);
    assert.equal(get('open-swap').disabled,!enabled);
    get('open-swap').click();
    assert.ok(!get('swap-modal').open); // 只读或单槽编辑中
    assert.equal(Boolean(get('slot-edit-modal').open),enabled);
    assert.equal(get('readonly-mode-banner').hidden,!message);
    assert.equal(get('readonly-mode-banner').textContent,message);
    if (enabled) {
      get('slot-dismiss').click();
      get('card-modal').close();
      get('open-swap').click();
      assert.ok(get('swap-modal').open);
      get('swap-dismiss').click();
      void context.openCard('Other');
      assert.equal(get('edit-slot').hidden,true);
    }
  }
});

test('先预演、再按冻结的规范载荷写入，重新读取套牌与单卡', async () => {
  const detail = editable({ physical_status:'proxy',qty:2 });
  const version = {...printing('cmm','12',2),lang:'en',finish:'foil'};
  const summary = {
    binder_movements:[
      {action:'take',binder_id:'b1',binder_name:'蓝本',page:2,pocket:3,qty:1,printing:version},
      {action:'take',binder_id:null,qty:1,printing:null},
    ],
    printing_changes:[{before:[printing('abc','7')],after:[version]}],
    proxy_updates:[{qty_before:1,qty_after:3}],
  };
  const {get,change,requests,calls,context} = await editPanel(detail, body => {
    if (body.dry_run) return preview({...body,slot_note:body.slot_note.trim(),printing:{...body.printing,set_name:'Masters'}},
      summary,['库存提醒']);
    detail.deck_edit_revision = nextRevision;
    Object.assign(detail.cards[0],{physical_status:'genuine',note:body.slot_note,printings:[version]});
    return reply({deck_edit_revision:nextRevision});
  }, { printings:[{...version,langs:['en'],finishes:['foil']}] });
  assert.equal(get('slot-note').value,'原备注');
  change('status','genuine');
  assert.match(get('slot-print-hint').textContent,/严格按实物库存/);
  change('print-mode','set'); await wait();
  assert.equal(calls.find(u => u.pathname === '/api/card/printings').searchParams.get('name'),'Island');
  change('printing',0); change('lang','en'); change('finish','foil');
  assert.equal(get('slot-qty').disabled,true);
  await get('slot-preview').click();
  assert.deepEqual(requests[0], {op:'update_slot',deck_id:'01',role:'main',en_name:'Island',
    status:'genuine',source:'binder',out_dest:'idle_proxy',printing:version,slot_note:'原备注',expected_revision:revision,dry_run:true});
  for (const pattern of [/蓝本 P2-#3 · 取出 ×1/,/未入册牌仓/,/闲置代牌 · 1 → 3/,/ABC #7/,/CMM #12/,
    /原有印次将被清除或替换/,/库存提醒/]) assert.match(get('slot-summary').textContent,pattern);
  assert.equal(get('slot-confirm').disabled,false);
  change('note',' 改过 ');
  assert.equal(get('slot-summary').hidden,true);
  assert.equal(get('slot-confirm').disabled,true);
  await get('slot-confirm').click();
  assert.equal(requests.length,1);
  await get('slot-preview').click();
  runInNewContext('data.deck_edit_revision = "c".repeat(64)',context);
  await get('slot-confirm').click();
  assert.deepEqual(requests[2],{...requests[0],slot_note:'改过',printing:{...version,set_name:'Masters'},dry_run:false,skip_enrich:true});
  assert.equal(get('slot-edit-modal').open,false);
  assert.equal(get('card-modal').open,true);
  assert.equal(calls.filter(u => u.pathname === '/api/card').length,2);
  assert.equal(calls.filter(u => u.pathname === '/api/deck').length,2);
  assert.match(get('deck-status').textContent,/套牌已更新.*战术指导/);
  get('edit-slot').click();
  assert.equal(get('slot-status').value,'genuine');
  assert.equal(get('slot-note').value,'改过');
});

test('同状态可部分指定印次或清空，未持有不提交印次，移除正版缺少原因时聚焦', async () => {
  const {get,requests,change} = await editPanel(editable({qty:3}), body => body.out_dest === 'remove' && !body.reason
    ? rejected(400,'REASON_REQUIRED') : preview(body), {printings:[printing('abc','1')]});
  change('print-mode','set'); await wait(); change('printing',0); change('qty',2);
  await get('slot-preview').click();
  assert.equal(requests.at(-1).printing.qty,2);
  change('print-mode','clear');
  await get('slot-preview').click();
  assert.equal(requests.at(-1).printing,null);
  change('status','unowned'); change('dest','remove');
  assert.ok(get('slot-print-mode').disabled && get('slot-reason').required);
  await get('slot-preview').click();
  assert.ok(!('printing' in requests.at(-1)));
  assert.ok(get('slot-reason').focused);
  assert.match(get('slot-feedback').textContent,/移除原因必填/);
  change('reason','损坏'); await get('slot-preview').click();
  assert.equal(requests.at(-1).reason,'损坏');
  assert.equal(get('slot-confirm').disabled,false);
});

test('切换实体状态收起清除选项并恢复跟随来源，同状态允许清除', async () => {
  const {get,requests,change} = await editPanel();
  change('print-mode','clear');
  change('status','proxy');
  assert.ok(get('slot-clear').hidden && get('slot-clear').disabled);
  assert.equal(get('slot-print-mode').value,'keep');
  assert.match(get('slot-keep').textContent,/跟随来源/);
  await get('slot-preview').click();
  assert.ok(!Object.hasOwn(requests.at(-1),'printing'));
  change('status','genuine');
  assert.equal(get('slot-clear').hidden,false);
  assert.equal(get('slot-clear').disabled,false);
  change('print-mode','clear');
  await get('slot-preview').click();
  assert.equal(requests.at(-1).printing,null);
});

test('版本下拉合并槽位、现货、代牌和通用在途，提交保留库内前导零', async () => {
  const exact = {...printing('cmm','0287'), lang:'fr', finish:'etched'};
  const detail = editable({physical_status:'proxy',printings:[printing('cmm','001')]});
  const {get,requests,change,calls} = await editPanel(detail,preview,{
    printings:[{...printing('cmm','287'),langs:['en'],finishes:['foil']}],
    stock:{binder_entries:[exact,{...exact,lang:'ja'}, {set_code:null,collector_number:null}],
      idle_proxies:[{printings:[printing('cmm','001')]}],unbound_transit_printings:[printing('cmm','287')]},
  });
  change('status','genuine');
  change('print-mode','set'); await wait();
  assert.equal(calls.find(u => u.pathname === '/api/stock').searchParams.get('name'),'Island');
  const options = get('slot-printing').children.slice(1);
  assert.equal(options.length,3);
  assert.ok(options.some(o => /#287.*通用在途/.test(o.textContent)));
  assert.ok(options.some(o => /#001.*当前槽位.*闲置代牌/.test(o.textContent)));
  const local = options.find(o => /#0287.*库内现货/.test(o.textContent));
  change('printing',local.value);
  for (const lang of ['fr','ja']) assert.ok(get('slot-lang').children.some(o => o.value === lang));
  assert.ok(get('slot-finish').children.some(o => o.value === 'etched'));
  change('lang','fr'); change('finish','etched');
  await get('slot-preview').click();
  assert.deepEqual(requests[0].printing,exact);
  await get('slot-confirm').click();
  assert.deepEqual(requests[1].printing,exact);
});

test('较早预演迟到不能替换新摘要或确认载荷', async () => {
  let release;
  const {get,requests,change} = await editPanel(editable(), body => body.slot_note === '原备注'
    ? new Promise(resolve => { release = () => resolve(preview(body,{},['旧结果'])); })
    : preview(body,{},['新结果']));
  const old = get('slot-preview').click();
  change('note','新备注'); await get('slot-preview').click();
  release(); await old;
  assert.match(get('slot-summary').textContent,/新结果/);
  assert.doesNotMatch(get('slot-summary').textContent,/旧结果/);
  await get('slot-confirm').click();
  assert.equal(requests.at(-1).slot_note,'新备注');
});

test('到货只对唯一整槽订单开放，独立预演后只写该订单', async () => {
  const order = {id:15,qty:2,note:'合单'};
  for (const orders of [[order],[order,order],[{...order,qty:1}],[]]) {
    const detail = editable({physical_status:'in_transit',qty:2,transit_orders:orders});
    const {get,requests,change} = await editPanel(detail, body => preview(body, {
      transit_updates:[{order_id:15,action:'arrived',qty_before:2,qty_after:2,note:'合单'}],
    }));
    assert.equal(get('slot-arrival').hidden,false);
    change('status','proxy');
    assert.equal(get('slot-dest').value,'');
    assert.equal(get('slot-transit-warning').hidden,false);
    await get('slot-preview').click();
    assert.equal(requests.length,0);
    if (orders.length !== 1 || orders[0].qty !== 2) {
      assert.ok(get('slot-arrive').hidden);
      assert.match(get('slot-order').textContent,/多笔或数量不匹配.*Agent 或 CLI/);
      continue;
    }
    assert.equal(get('slot-arrive').hidden,false);
    assert.match(get('slot-order').textContent,/#15.*合单/);
    change('dest','binder'); await get('slot-preview').click();
    assert.equal(requests[0].out_dest,'binder');
    await get('slot-arrive').click();
    assert.deepEqual(requests[1], {op:'transit_arrive',order_id:15,deck_id:'01',en_name:'Island',
      role:'main',expected_revision:revision,dry_run:true});
    assert.match(get('slot-summary').textContent,/#15.*到货.*2 → 2.*合单/);
    await get('slot-confirm').click();
    assert.deepEqual(requests[2],{...requests[1],dry_run:false,skip_enrich:true});
  }
});

for (const code of ['VAULT_CONFLICT','EXTERNAL_DRIFT']) test('业务冲突保留表单和事件流，刷新后重新预演 · ' + code, async () => {
  const detail = editable({physical_status:'unowned'});
  const {get,change,requests,eventSignal,context} = await editPanel(detail, body => body.expected_revision === revision
    ? rejected(409,code,{path:'deck.txt'}) : preview(body));
  change('note','保留'); change('status','in_transit'); change('transit-note','订单说明');
  await get('slot-preview').click();
  assert.equal(runInNewContext('connection.conflict',context),false);
  assert.equal(eventSignal.aborted,false);
  assert.ok(get('slot-edit-modal').open);
  assert.match(get('slot-feedback').textContent,code === 'EXTERNAL_DRIFT' ? /投影文件.*deck\.txt/ : /外部修改.*重新预演/);
  assert.equal(get('slot-refresh').hidden,false);
  detail.deck_edit_revision = nextRevision;
  await get('slot-refresh').click();
  assert.equal(get('slot-note').value,'保留');
  assert.equal(get('slot-status').value,'in_transit');
  assert.ok(get('slot-confirm').disabled);
  await get('slot-preview').click();
  assert.deepEqual(requests[1],{...requests[0],expected_revision:nextRevision});
  assert.equal(requests[1].out_dest,null);
  assert.equal(requests[1].transit_note,'订单说明');
  assert.equal(get('slot-confirm').disabled,false);
});

test('无业务码的套牌 409 停止事件流并显示项目冲突', async () => {
  const {get,eventSignal} = await editPanel(editable(), () => rejected(409));
  await get('slot-preview').click();
  assert.equal(get('conflict').hidden,false);
  assert.equal(eventSignal.aborted,true);
  assert.ok(get('slot-confirm').disabled);
});

test('多订单、印次不明确和版本库存不足在弹窗内展示', async () => {
  const errors = [rejected(409,'TRANSIT_MULTI_ORDER',null,'多笔通用在途'),
    rejected(409,'AMBIGUOUS_PRINTING',null,'需要指定印次'),
    rejected(422,'PRINTING_STOCK_INSUFFICIENT',{available:0,required:2})];
  const {get,eventSignal} = await editPanel(editable(), () => errors.shift());
  for (const expected of [/多笔通用在途/,/需要指定印次/,/库存不足.*0.*2/]) {
    await get('slot-preview').click();
    assert.match(get('slot-feedback').textContent,expected);
    assert.ok(get('slot-confirm').disabled);
    assert.equal(eventSignal.aborted,false);
  }
});

for (const [status,code] of [[403,'VIEWER_TOKEN_INVALID'],[504,'VAULT_WRITE_TIMEOUT']]) {
  test('写入错误后阻止重复提交 · ' + code, async () => {
    let reloads = 0;
    const {get,change,requests} = await editPanel(editable(), body => body.dry_run ? preview(body) : rejected(status,code),
      {host:{reload:() => reloads++}});
    await get('slot-preview').click();
    await get('slot-confirm').click();
    assert.match(get('slot-feedback').textContent,status === 403 ? /令牌已失效/ : /可能已完成保存/);
    change('note','保留草稿');
    await get('slot-preview').click();
    await get('slot-confirm').click();
    assert.equal(requests.length,2);
    assert.ok(get('slot-confirm').disabled);
    if (status === 403) {
      assert.equal(get('slot-reload').hidden,false);
      get('slot-reload').click();
      assert.equal(reloads,1);
    } else {
      await get('slot-refresh').click();
      assert.ok(get('slot-confirm').disabled);
      await get('slot-preview').click();
      assert.equal(get('slot-confirm').disabled,false);
    }
  });
}

for (const event of ['deck_focus','command']) test('编辑阻止接管和同窗跳转，关闭后切换套牌 · ' + event, async () => {
  let owner;
  const busy = [];
  const {get,context} = await editPanel(editable(),preview,{
    singleton(options) {
      owner = options;
      return {isDormant:() => false,isTopLevel:() => true,windowTarget:k=>'test:'+k,
        openPeer:()=>false,busyChanged:()=>busy.push(!owner.canYield())};
    },
    deckList:()=>[deck,{...deck,deck_id:'02'}],
    deckDetail:id => ({...editable(),deck:{...deck,deck_id:id}}),
  });
  assert.equal(owner.canYield(),false);
  const href = context.location.href;
  get('nav-binders').onclick({button:0,preventDefault(){}});
  assert.equal(context.location.href,href);
  assert.match(get('slot-feedback').textContent,/请先完成或关闭/);
  if (event === 'deck_focus') context.receiveEvent(event,{deck_id:'02',seq:1});
  else owner.onCommand({action:'focus_deck',deckId:'02'});
  await wait();
  assert.equal(get('deck-select').value,'01');
  get('slot-dismiss').click(); await wait();
  assert.equal(get('deck-select').value,'02');
  assert.equal(owner.canYield(),true);
  assert.deepEqual(busy,[true,false]);
});

test('编辑中隐藏套牌页保持 SSE，其他页无法接管，关窗后释放连接', { timeout:15000 }, async t => {
  const { server,baseUrl } = await startHttp({ projectId:'p',token:'p',
    api:{routes:new Map(),eventSnapshot:()=>({}),onFocusChange:()=>()=>{}} });
  t.after(() => server.close());
  let stream, signal, busy;
  const p = await startPanel(editable(),{ pageServer(path,opts) {
    const response = fetch(new URL(path,baseUrl),opts);
    if (opts.method === 'GET') { stream = response; signal = opts.signal; }
    else busy = response;
    return response;
  }});
  await stream;
  void p.context.openCard('Island');
  p.get('edit-slot').click();
  assert.equal((await (await busy).json()).active,true);
  p.setHidden(true);
  assert.equal(signal.aborted,false);
  const peer = await fetch(baseUrl + '/api/events?project=p&kind=decks&pageId=peer&claim=1',
    {headers:{'X-Viewer-Token':'p'}});
  assert.match(await peer.text(),/peer_dirty/);
  assert.ok(p.get('slot-edit-modal').open);
  assert.equal(signal.aborted,false);
  p.get('slot-dismiss').click();
  assert.equal(signal.aborted,true);
  await busy;
});

test('编辑期间合并两页更新与可见性恢复，关闭调整后就刷新底层单卡', async () => {
  const detail = editable();
  const {get,context,calls,setHidden} = await editPanel(detail);
  const reads = () => calls.filter(u => u.pathname === '/api/deck').length;
  context.receiveEvent('deck_updated',{});
  context.receiveEvent('binder_updated',{});
  setHidden(true); setHidden(false);
  detail.cards[0].note = '外部修改';
  await wait();
  assert.equal(reads(),1);
  get('slot-dismiss').click(); await wait();
  assert.equal(reads(),2);
  assert.equal(get('card-modal').open,true);
  get('edit-slot').click();
  assert.equal(get('slot-note').value,'外部修改');
  await get('slot-preview').click();
  context.onSuspend();
  assert.equal(get('slot-edit-modal').open,false);
  assert.equal(get('slot-confirm').disabled,true);
});

test('写入中收到双页事件和聚焦命令，保存回读后才切换套牌', async () => {
  let release, owner;
  const busy = [];
  const {get,requests,context,calls} = await editPanel(editable(),body => body.dry_run ? preview(body)
    : new Promise(resolve => { release = () => resolve(reply({deck_edit_revision:nextRevision})); }), {
    singleton(options) {
      owner = options;
      return {isDormant:()=>false,isTopLevel:()=>false,busyChanged:()=>busy.push(!owner.canYield())};
    },
    deckList:()=>[deck,{...deck,deck_id:'02'}],
    deckDetail:id=>({...editable(),deck:{...deck,deck_id:id}}),
  });
  await get('slot-preview').click();
  const saving = get('slot-confirm').click();
  assert.ok(get('slot-confirm').disabled && get('slot-fields').disabled);
  await get('slot-confirm').click();
  get('slot-dismiss').click();
  assert.equal(requests.length,2);
  context.receiveEvent('deck_updated',{});
  context.receiveEvent('binder_updated',{});
  owner.onCommand({action:'focus_deck',deckId:'02'});
  assert.equal(get('deck-select').value,'01');
  release(); await saving; await wait();
  assert.deepEqual(calls.filter(u=>u.pathname === '/api/deck').map(u=>u.searchParams.get('id')),['01','01','02']);
  assert.equal(busy.at(-1),false);
  assert.ok(busy.slice(0,-1).every(Boolean));
});

function changeSwap(input, value) {
  input.value = String(value);
  return (input.oninput || input.onchange)();
}
async function swapPanel(detail = editable(), response = preview, options = {}) {
  const requests = [];
  const panel = await startPanel(detail, { ...options, apply(body) {
    requests.push(body);
    return response(body);
  }});
  const {get,timers} = panel;
  get('open-swap').click();
  const pick = (side, name = 'Island') => changeSwap(get('swap-' + side),name);
  const field = (side, key, index = 0) => get(side === 'out' ? 'swap-outgoing' : 'swap-incoming')
    .children[index].querySelector('.swap-' + key);
  const search = q => {
    changeSwap(get('swap-search'), q);
    assert.equal(timers.at(-1).ms,200);
    return timers.at(-1).fn();
  };
  return {...panel,requests,pick,field,search};
}

test('套牌概览使用实际张数、主将缩略图和实体状态，搜索展开后仍以整副牌为统计基准', async () => {
  const cards = [
    slot('Leader','主将',3,{role:'commander',image_url_en:'/api/image?id=leader',zh_name:'主将甲'}),
    slot('Device','神器',2,{qty:2,physical_status:'proxy',is_game_changer:true}),
    slot('Island','地牌',0,{qty:3,physical_status:'unowned',binder_entries:[{qty:1}]}),
  ];
  const { get, observed, seen, calls, listeners } = await startPanel(exportDetail(cards, {...deck, colors:'WU'}), {
    imageResponse:() => ({ ok:true, blob:async () => new Blob(['image']) }),
  });
  assert.equal(get('deck-total').textContent, '6 张');
  assert.equal(get('deck-gc').textContent, '1 GC');
  assert.deepEqual(get('deck-colors').children.map(i => i.alt), ['{W}','{U}']);
  assert.deepEqual(get('state-track').children.map(n => [n.className,n.style.flexGrow]),
    [['genuine','1'],['proxy','2'],['in_binder','3']]);
  assert.equal(get('state-legend').textContent, '正版 1代牌 2在牌册中 3');
  assert.equal(get('groups').children[1].querySelector('.group-states').textContent, '代牌 2');
  assert.equal(get('groups').querySelector('.copies').textContent, '×2');
  const commander = get('commanders').children[0];
  assert.equal(commander.attrs['aria-label'], '主将 · 主将甲');
  assert.ok(observed.has(commander));
  seen([...observed].map(target => ({target,isIntersecting:true})));
  await wait();
  assert.equal(calls.filter(u => u.pathname === '/api/image').length,1);
  assert.match(commander.querySelector('img.card-art').src, /^blob:/);
  assert.equal(commander.querySelector('img.card-art').src, get('groups').querySelector('img.card-art').src);
  assert.equal(get('deck-filters').hidden, true);
  listeners.get('keydown')({key:'/',target:{closest:()=>null},preventDefault(){}});
  assert.equal(get('filter-toggle').attrs['aria-expanded'], 'true');
  assert.equal(get('search').focused, true);
  get('search').value = 'Device';
  get('search').oninput();
  get('filter-toggle').click();
  assert.equal(get('deck-filters').hidden, true);
  assert.equal(get('filter-toggle').dataset.active, 'true');
  assert.equal(get('shown').textContent, '2 张');
  assert.equal(get('deck-total').textContent, '6 张');
  assert.equal(get('groups').querySelector('.placeholder').querySelector('strong').textContent, 'Device');
  get('clear').click();
  assert.equal(get('filter-toggle').dataset.active, 'false');
  commander.click();
  assert.equal(get('card-modal').open, true);
  assert.equal(calls.at(-1).searchParams.get('name'), 'Leader');
});

test('分类卡图的双主将逐张显示缩略图与信息，补译名后仍可从主将详情导航到主牌', async () => {
  const name = 'Partner with a Long Name // The Other Face';
  const cards = [
    slot(name,'主将',2,{role:'commander',physical_status:'proxy',is_game_changer:true,
      image_url_en:'/api/image?id=partner',printings:[printing('abc','17')],note:'搭档'}),
    slot('Captain','主将',3,{role:'commander',physical_status:'unowned',binder_entries:[{qty:1}]}),
    slot('Device','神器',1),
  ];
  const detail = {...editable(), ...exportDetail(cards), prefetching:true};
  const { get, observed, timers, calls, context } = await startPanel(detail);
  const groups = get('groups'), row = groups.querySelector('.commander-list');
  const [first, second] = row.children;
  assert.equal(row.children.length, 2);
  assert.equal(first.tag, 'button');
  assert.equal(first.disabled, false);
  assert.equal(first.querySelector('.card-name').textContent, name);
  assert.equal(first.querySelector('.picture').dataset.src, cards[0].image_url_en);
  assert.ok(observed.has(first.querySelector('.picture')));
  assert.equal(context.window.MTGManaSymbols.extractText(first.querySelector('.meta')), '1× · {1}');
  assert.deepEqual(first.textContent.match(/代牌|GC|ABC #17|搭档/g), ['代牌','GC','ABC #17','搭档']);
  assert.equal(second.querySelector('.in-binder').textContent, '在牌册中');
  assert.equal(second.querySelector('.binder-loc').textContent, '未入册牌仓');
  assert.ok(!groups.children[0].querySelector('.group-states'));
  assert.equal(groups.querySelector('button.tile').dataset.role, 'main');
  assert.ok(groups.querySelector('button.tile').querySelector('.picture'));
  cards[0].zh_name = '搭档甲';
  detail.prefetching = false;
  await timers.shift().fn();
  assert.equal(get('deck-status').textContent, '');
  assert.equal(first.querySelector('.card-name').textContent, '搭档甲');
  assert.equal(first.querySelector('.en').textContent, name);
  second.click();
  assert.equal(get('card-modal').open, true);
  assert.equal(get('position').textContent, '第 2 / 3 张');
  assert.equal(get('swap-slot').hidden, true);
  get('next').click();
  assert.equal(calls.at(-1).searchParams.get('name'), 'Device');
  assert.equal(get('swap-slot').hidden, false);
});

test('紧凑主将行随筛选显隐，列表、平铺、费用与持有分组沿用普通卡牌', async () => {
  const cards = [slot('Leader','主将',3,{role:'commander'}), slot('Device','神器',1)];
  const { get } = await startPanel(exportDetail(cards));
  const groups = get('groups');
  assert.ok(groups.querySelector('button.commander-card'));
  get('search').value = 'Device';
  get('search').oninput();
  assert.ok(!groups.querySelector('.commander-group'));
  assert.equal(get('shown').textContent, '1 张');
  get('clear').click();
  get('text').click();
  assert.ok(!groups.querySelector('.commander-group'));
  assert.equal(groups.querySelector('.list-card').dataset.role, 'commander');
  get('visual').click();
  for (const group of ['flat','mana','state']) {
    get('group').value = group;
    get('group').onchange();
    assert.ok(!groups.querySelector('.commander-group'));
    assert.equal(groups.querySelector('.commander').textContent, '主将');
  }
});

test('宽屏换牌从牌表勾选主牌，分组、图文切换、删行同步且旧牌格不能误选', async () => {
  const cards = [
    slot('Leader','主将',3,{role:'commander'}),
    slot('Island','地牌',0,{qty:2,physical_status:'proxy',image_url_en:'/api/image?id=out'}),
  ];
  const { get, calls, field, pick, listeners, requests } = await swapPanel(
    {...editable(), cards, stats:deckStats(cards)}, preview,
    {width:1360,imageResponse:() => ({ok:true,blob:async () => new Blob(['image'])})});
  const drawer = get('swap-modal');
  assert.equal(drawer.shownAs, 'non-modal');
  assert.equal(get('swap-out-search').focused, true);
  assert.equal(get('swap-pick-hint').hidden, false);
  assert.equal(get('deck-select').disabled, true);
  assert.equal(get('reload').disabled, true);
  assert.equal(get('open-swap').disabled, true);
  assert.equal(get('export-text').disabled, true);
  get('deck-select').value = '02';
  get('deck-select').onchange();
  get('reload').click();
  get('export-text').click();
  assert.ok(!get('export-modal').open);
  assert.equal(get('deck-select').value, '01');
  const commander = get('groups').querySelector('button.commander-card');
  const main = get('groups').querySelector('button.tile');
  assert.equal(commander.disabled,true);
  commander.click();
  get('commanders').children[0].click();
  assert.ok(!get('card-modal').open);
  assert.equal(get('swap-outgoing').children.length,0);
  main.click();
  get('open-swap').click();
  await wait();
  assert.equal(get('swap-outgoing').children.length,1);
  assert.match(get('swap-outgoing').querySelector('img.swap-thumb-img').src, /^blob:/);
  assert.equal(main.attrs['aria-pressed'],'true');
  assert.equal(field('out','dest').value,'idle_proxy');
  assert.equal(get('swap-out').children.length,1);
  changeSwap(field('out','qty'),2);
  get('group').value = 'flat';
  get('group').onchange();
  get('text').click();
  const listMain = get('groups').querySelector('.list').children[1];
  assert.equal(listMain.attrs['aria-pressed'],'true');
  main.click();
  assert.equal(field('out','qty').value,'2');
  field('out','remove').click();
  assert.equal(listMain.attrs['aria-pressed'],'false');
  pick('out');
  pick('in');
  await get('swap-preview').click();
  assert.equal(get('swap-confirm').disabled,false);
  listMain.click();
  assert.equal(get('swap-confirm').disabled,true);
  assert.equal(get('swap-summary').hidden,true);
  assert.equal(get('swap-outgoing').children.length,0);
  assert.ok(requests.every(r => r.dry_run));
  const escape = extra => listeners.get('keydown')({key:'Escape',preventDefault(){},...extra});
  escape({isComposing:true});
  escape({keyCode:229});
  escape({defaultPrevented:true});
  assert.equal(drawer.open,true);
  escape();
  assert.equal(drawer.open,false);
  assert.equal(get('open-swap').focused,true);
  assert.equal(listMain.attrs['aria-pressed'],undefined);
  assert.equal(get('deck-select').disabled,false);
  assert.equal(get('export-text').disabled,false);
  assert.equal(calls.filter(u => u.pathname === '/api/deck').length,1);
  listMain.click();
  assert.equal(get('card-modal').open,true);
});

test('宽屏点击牌格沿用预演和修订号，写入时禁用选牌和 Esc，回读后才恢复入口', async () => {
  let finish;
  const detail = editable();
  detail.cards.push(slot('Forest','地牌',0));
  const { get, pick, listeners, requests, calls } = await swapPanel(detail, body =>
    body.dry_run ? preview(body) : new Promise(resolve => { finish = () => resolve(reply({deck_edit_revision:nextRevision})); }),
    {width:1360});
  const [first,second] = get('groups').querySelector('.grid').children;
  first.click();
  pick('in','Forest');
  assert.equal(requests.length,0);
  await get('swap-preview').click();
  assert.deepEqual(requests[0].outgoing,[{en_name:'Island',role:'main',qty:1,out_dest:'binder'}]);
  const writing = get('swap-confirm').click();
  assert.ok(first.disabled && second.disabled && get('swap-fields').disabled);
  first.click();
  second.click();
  listeners.get('keydown')({key:'Escape',preventDefault(){}});
  assert.equal(get('swap-modal').open,true);
  assert.equal(get('swap-outgoing').children.length,1);
  assert.match(get('swap-outgoing').textContent,/Island/);
  assert.equal(requests.length,2);
  assert.deepEqual(requests[1],{...requests[0],dry_run:false,expected_revision:revision,skip_enrich:true});
  finish();
  await writing;
  assert.equal(get('swap-modal').open,false);
  assert.equal(get('open-swap').disabled,false);
  assert.equal(calls.filter(u => u.pathname === '/api/deck').length,2);
  assert.equal(get('groups').querySelector('.tile').disabled,false);
});

test('窄屏换牌抽屉保留双侧查询、主牌选择、同侧去重、张数平衡和删除', async () => {
  assert.match(html,/<button id="open-swap"[^>]*\saria-label="预演换牌"[^>]*>.*预演换牌<\/button>\s*<button id="export-text"/);
  assert.match(html,/<dialog id="swap-modal" aria-labelledby="swap-heading">/);
  assert.match(html,/class="swap-sides"[\s\S]*id="swap-out-search"[\s\S]*id="swap-search"/);
  assert.match(asset('decks.css'),/@media \(max-width:899px\)[\s\S]*#swap-modal:modal\s*\{[^}]*width:100%/);
  const detail = editable({qty:2,zh_name:'海岛'});
  detail.cards.push(slot('Commander','主将',4,{role:'commander'}));
  const {get,field,pick,requests} = await swapPanel(detail);
  assert.equal(get('swap-modal').shownAs, 'modal');
  assert.equal(get('swap-pick-hint').hidden, true);
  for (const side of ['out','in']) {
    assert.deepEqual(get('swap-' + side).children.map(o => o.value),['','Island']);
    pick(side,'Commander');
  }
  assert.ok(get('swap-preview').disabled);
  pick('out'); pick('out');
  assert.equal(get('swap-outgoing').children.length,1);
  assert.match(get('swap-outgoing').textContent,/海岛.*Island.*正版 ×2/);
  changeSwap(field('out','qty'),2);
  pick('in'); pick('in');
  assert.equal(get('swap-incoming').children.length,1);
  assert.match(get('swap-balance').textContent,/换出 2 张 \/ 换入 1 张/);
  assert.match(get('swap-gap').textContent,/差 1 张/);
  await get('swap-preview').click();
  assert.equal(requests.length,0);
  changeSwap(field('in','qty'),2);
  assert.equal(get('swap-preview').disabled,false);
  assert.deepEqual(field('in','source').children.map(o=>o.value),
    ['binder','new','idle_proxy','proxy_new','in_transit','unowned']);
  await get('swap-preview').click();
  assert.equal(get('swap-confirm').disabled,false);
  field('out','remove').click();
  assert.ok(get('swap-confirm').disabled && get('swap-preview').disabled);
  field('in','remove').click();
  assert.equal(get('swap-incoming').children.length,0);
  assert.equal(get('swap-out').children[1].value,'Island');
});

test('换牌预演展示两侧和库存变动，旧预演迟到无效，按冻结的规范载荷和原修订号写入一次', async () => {
  let release, save;
  const version = {...printing('m21','265'),lang:'en',finish:'foil'};
  const summary = {
    outgoing:[{en_name:'Island',physical_status:'genuine',qty:1,out_dest:'binder'}],
    incoming:[{en_name:'Forest',physical_status:'genuine',qty:1,source:'binder'}],
    binder_movements:[{en_name:'Forest',action:'take',binder_id:'b',binder_name:'绿本',page:2,pocket:4,qty:1,printing:version},
      {en_name:'Island',action:'return',binder_id:null,qty:1}],
    printing_changes:[{en_name:'Forest',before:[],after:[version]}],
    proxy_updates:[{en_name:'Island',qty_before:0,qty_after:1}],
    transit_updates:[{en_name:'Forest',order_id:3,action:'rebound',qty_before:1,qty_after:1,note:'到店'}],
  };
  const detail = editable();
  detail.cards.push(slot('Forest','地牌',0));
  const {get,pick,field,requests,context,calls} = await swapPanel(detail, body => {
    if (!body.dry_run) return new Promise(resolve => { save = () => resolve(reply({deck_edit_revision:nextRevision})); });
    if (!body.incoming[0].note) return new Promise(resolve => { release = () => resolve(preview(body,{},['已过期'])); });
    return preview({...body,upsert_cards:[],incoming:[{...body.incoming[0],note:body.incoming[0].note.trim()}]},summary,['库存警告']);
  });
  pick('out'); pick('in','Forest');
  const old = get('swap-preview').click();
  changeSwap(field('in','note'),' 留意 ');
  await get('swap-preview').click();
  release(); await old;
  assert.deepEqual(requests[0],{op:'swap',deck_id:'01',expected_revision:revision,dry_run:true,
    outgoing:[{en_name:'Island',role:'main',qty:1,out_dest:'binder'}],
    incoming:[{en_name:'Forest',role:'main',qty:1,source:'binder'}]});
  const text = get('swap-summary').textContent;
  for (const pattern of [/换出.*Island/,/换入.*Forest/,/绿本 P2-#4 · 取出 ×1/,/未入册牌仓 · 退回/,
    /变更前 · 无印次/,/变更后 · M21 #265/,/闲置代牌 · 0 → 1/,/订单 #3 · 重新绑定/,/库存警告/]) assert.match(text,pattern);
  assert.doesNotMatch(text,/已过期/);
  for (const [input,value] of [[field('in','source'),'new'],[field('in','note'),' 新备注 '],[field('out','dest'),'remove'],
    [get('swap-reason'),'折损'],[field('out','dest'),'binder']]) {
    changeSwap(input,value);
    assert.ok(get('swap-summary').hidden && get('swap-confirm').disabled);
    await get('swap-confirm').click();
    if (value !== 'remove') await get('swap-preview').click();
  }
  assert.ok(requests.every(row => row.dry_run));
  runInNewContext('data.deck_edit_revision = "c".repeat(64)',context);
  const writing = get('swap-confirm').click();
  assert.ok(get('swap-fields').disabled && get('swap-confirm').disabled);
  get('swap-dismiss').click();
  await get('swap-confirm').click();
  assert.ok(get('swap-modal').open);
  assert.equal(requests.filter(r => !r.dry_run).length,1);
  assert.deepEqual(requests.at(-1),{...requests[0],upsert_cards:[],dry_run:false,skip_enrich:true,
    incoming:[{...requests[0].incoming[0],source:'new',note:'新备注'}]});
  context.receiveEvent('deck_updated',{}); context.receiveEvent('binder_updated',{});
  save(); await writing;
  assert.equal(get('swap-modal').open,false);
  assert.equal(calls.filter(u=>u.pathname === '/api/deck').length,2);
  assert.match(get('deck-status').textContent,/套牌已更新.*战术指导/);
});

test('搜索迟到丢弃，批量补选新牌类别，双面牌按正面名匹配并去重', async () => {
  let release;
  const cards = ['Front // Back','Forest'];
  const {get,pick,search,field,requests} = await swapPanel(editable({qty:2}),body =>
    body.incoming.every(r=>r.category)
      ? preview(body, {
          outgoing: body.outgoing,
          incoming: body.incoming.map(({ category: _omitted, ...rest }) => rest),
        })
      : rejected(400,'CATEGORY_REQUIRED',{cards}),{
    searchCards:q=>q === 'old' ? new Promise(resolve=>{release=()=>resolve([{en_name:'Old'}]);}) : [{en_name:q}],
  });
  pick('out'); changeSwap(field('out','qty'),2);
  const old = search('old');
  await search('Front');
  release(); await old;
  assert.equal(get('swap-results').textContent,'Front');
  get('swap-results').children[0].click();
  for (const name of cards) {
    await search(name);
    get('swap-results').children[0].click();
  }
  assert.equal(get('swap-incoming').children.length,2);
  const labels = get('swap-incoming').children.map(row => row.children.find(c => c.querySelector('.swap-category')));
  assert.ok(labels.every(c=>c.hidden));
  changeSwap(field('in','source'),'new'); changeSwap(field('in','source',1),'new');
  await get('swap-preview').click();
  assert.ok(labels.every(c=>!c.hidden));
  assert.ok(field('in','category').focused);
  assert.deepEqual(field('in','category').children.map(c=>c.value),['','生物','鹏洛客','结界','神器','瞬间与法术','战役','地牌']);
  changeSwap(field('in','category'),'生物'); changeSwap(field('in','category',1),'地牌');
  await get('swap-preview').click();
  assert.deepEqual(requests.at(-1).incoming.map(r=>r.category),['生物','地牌']);
  assert.match(get('swap-summary').textContent, /生物.*地牌/);
  assert.doesNotMatch(get('swap-summary').textContent, /未知类别/);
  assert.equal(get('swap-confirm').disabled,false);
  changeSwap(field('in','category'),'神器');
  assert.ok(get('swap-confirm').disabled);
});

test('部分换出自动展开混合印次，校验分配总数和可用量，整槽不传分配', async () => {
  const version = {...printing('m21','265',2),lang:'en',finish:'foil'};
  for (const extra of [[],[printing('abc','9')]]) {
    const {get,pick,field,requests} = await swapPanel(editable({qty:3,printings:[version,...extra]}));
    pick('out'); pick('in');
    const box = field('out','allocations'), first = field('out','allocation');
    assert.equal(box.hidden,false);
    assert.match(box.textContent,/M21 #265.*可用 2.*已分配 0 \/ 需换出 1 张/);
    assert.match(box.textContent,extra.length ? /ABC #9/ : /未标注版本/);
    await get('swap-preview').click();
    assert.match(get('swap-feedback').textContent,/分配总数/);
    changeSwap(first,3);
    await get('swap-preview').click();
    assert.equal(requests.length,0);
    changeSwap(first,1);
    await get('swap-preview').click();
    assert.deepEqual(requests[0].outgoing[0].printing_allocations,[{...version,qty:1}]);
    changeSwap(first,0);
    assert.ok(get('swap-confirm').disabled);
    changeSwap(field('out','qty'),3); changeSwap(field('in','qty'),3);
    assert.equal(box.hidden,true);
    await get('swap-preview').click();
    assert.ok(!('printing_allocations' in requests[1].outgoing[0]));
  }
});

test('换牌按双面牌全名查无库存时回查前脸，保留库内位置、原始印次与预组提示', async () => {
  const full = 'Front // Back';
  const exact = {set_code:'m21',collector_number:'0287',lang:'fr',finish:'etched'};
  const {get,search,field,calls,pick,requests} = await swapPanel(editable(),preview,{
    searchCards:()=>[{en_name:full}],
    stock:name=>name === full ? {found:false} : {found:true,
      binder_entries:[{...exact,binder_id:'b',binder_name:'蓝本',page:3,pocket:7,qty:1}],
      precon_maybe_items:[{precon_sources:'海洋预组'}]},
    printings:[{...exact,collector_number:'287'}],
  });
  pick('out');
  await search('Front');
  get('swap-results').children[0].click();
  await wait();
  assert.deepEqual(calls.filter(u=>u.pathname === '/api/stock').map(u=>u.searchParams.get('name')),[full,'Front']);
  assert.match(get('swap-incoming').textContent,/蓝本 P3-#7 ×1.*可能存在（预组：海洋预组）/);
  const versions = field('in','printing');
  changeSwap(versions,versions.children.find(o=>/#0287.*库内现货/.test(o.textContent)).value);
  await get('swap-preview').click();
  assert.equal(requests[0].incoming[0].en_name,full);
  assert.equal(requests[0].incoming[0].printing.collector_number,'0287');
});

test('换出印次冲突就地分配，换入库存显示精确位置、预组与原始编号，缺货仍可预演', async () => {
  const a = {set_code:'m21',collector_number:'265',lang:'en',finish:'nonfoil'};
  const b = {...a,collector_number:'0265'};
  const exact = {...a,collector_number:'0287',lang:'fr',finish:'etched'};
  const stock = {binder_entries:[{...exact,binder_id:'b',binder_name:'蓝本',page:3,pocket:7,qty:1},
    {binder_id:null,qty:1}],idle_proxies:[{qty:4}],in_transit_items:[{qty:2,target_deck_id:null},{qty:7,target_deck_id:'01'}],
    precon_maybe_items:[{precon_sources:'海洋预组'}]};
  const candidates = [{...a,available:2},{...b,available:1},{unassigned:true,available:1}];
  const {get,pick,field,requests,calls,eventSignal} = await swapPanel(editable({qty:4}),body =>
    body.outgoing[0].printing_allocations ? preview(body) :
      rejected(409,'AMBIGUOUS_PRINTING',{en_name:'Island',side:'outgoing',qty:3,candidates}),
  {stock,printings:[{...a,collector_number:'287'}]});
  pick('out'); pick('in'); await wait();
  changeSwap(field('out','qty'),3); changeSwap(field('in','qty'),3);
  assert.equal(calls.find(u=>u.pathname === '/api/stock').searchParams.get('name'),'Island');
  assert.match(get('swap-incoming').textContent,/蓝本 P3-#7 ×1.*未入册牌仓 ×1.*闲置代牌 4 张.*通用在途 2 张/);
  assert.match(get('swap-incoming').textContent,/可能存在（预组：海洋预组）.*卡本库存不足/);
  const versions = field('in','printing');
  assert.ok(versions.children.some(o=>/#287/.test(o.textContent)));
  changeSwap(versions,versions.children.find(o=>/#0287.*库内现货/.test(o.textContent)).value);
  changeSwap(field('in','lang'),'fr'); changeSwap(field('in','finish'),'etched');
  await get('swap-preview').click();
  assert.equal(eventSignal.aborted,false);
  assert.match(get('swap-feedback').textContent,/分配换出印次/);
  const box = field('out','allocations');
  assert.match(box.textContent,/M21 #265.*M21 #0265.*未标注版本/);
  const inputs = box.children.filter(n=>n.tag === 'label').map(n=>n.querySelector('input'));
  assert.deepEqual(inputs.map(n=>n.max),['2','1','1']);
  changeSwap(inputs[0],2); changeSwap(inputs[2],1);
  assert.match(box.textContent,/已分配 3 \/ 需换出 3 张/);
  await get('swap-preview').click();
  assert.deepEqual(requests[1].outgoing[0].printing_allocations,[{...a,qty:2},{unassigned:true,qty:1}]);
  assert.deepEqual(requests[1].incoming[0].printing,{...exact,qty:3});
  assert.equal(get('swap-confirm').disabled,false);
  changeSwap(field('in','source'),'unowned');
  assert.ok(versions.disabled);
  await get('swap-preview').click();
  assert.ok(!('printing' in requests.at(-1).incoming[0]));
});

test('换出按原实体限制去向，未持有用 null，在途备注只随在途提交', async () => {
  for (const [physical_status,dests] of [['unowned',[]],['genuine',['binder','remove']],
    ['proxy',['idle_proxy','remove']],['in_transit',['','binder','remove']]]) {
    const {get,pick,field,requests} = await swapPanel(editable({physical_status}));
    pick('out'); pick('in');
    const dest = field('out','dest');
    assert.deepEqual(dest.children.map(o=>o.value),dests);
    if (physical_status === 'in_transit') {
      await get('swap-preview').click();
      assert.ok(dest.focused && !requests.length);
      changeSwap(dest,'binder');
    }
    changeSwap(field('in','source'),'in_transit');
    changeSwap(field('in','transit-note'),'补单');
    await get('swap-preview').click();
    assert.equal(requests[0].outgoing[0].out_dest,dest.value || null);
    assert.equal(requests[0].incoming[0].transit_note,'补单');
    changeSwap(field('in','source'),'proxy_new');
    await get('swap-preview').click();
    assert.ok(!('transit_note' in requests[1].incoming[0]));
  }
});

test('移除正版需填写原因，业务错误就地恢复，刷新冲突保留输入并丢弃迟到的库存', async () => {
  const detail = editable();
  let release, reads = 0;
  const errors = [
    rejected(400,'REASON_REQUIRED'),rejected(409,'AMBIGUOUS_CARD_ALIAS',{candidates:['Front','Front // Back']}),
    rejected(409,'TRANSIT_MULTI_ORDER'),rejected(422,'STATUS_MISMATCH'),
    rejected(422,'PRINTING_STOCK_INSUFFICIENT',{available:1,required:2}),
    rejected(409,'EXTERNAL_DRIFT',{path:'vault/demo.md'}),rejected(409,'VAULT_CONFLICT'),
  ];
  const {get,pick,field,requests,eventSignal,context} = await swapPanel(detail,body => errors.shift() || preview(body),{
    stock:()=> ++reads === 1 ? new Promise(resolve=>{release=()=>resolve({idle_proxies:[{qty:9}]});}) : {idle_proxies:[{qty:3}]},
  });
  pick('out'); pick('in');
  changeSwap(field('out','dest'),'remove');
  assert.ok(get('swap-reason').required && !get('swap-reason-row').hidden);
  await get('swap-preview').click();
  assert.ok(get('swap-reason').focused);
  assert.equal(requests.length,0);
  changeSwap(get('swap-reason'),'损坏');
  changeSwap(field('in','source'),'new');
  changeSwap(field('in','note'),'保留');
  for (const pattern of [/移除原因必填/,/双面牌.*Agent.*Front、Front \/\/ Back/,/多笔在途订单/,/不同实体状态/,
    /库存不足.*1.*2/,/Agent.*vault\/demo.md/,/外部修改.*重新预演/]) {
    await get('swap-preview').click();
    assert.match(get('swap-feedback').textContent,pattern);
    assert.equal(runInNewContext('connection.conflict',context),false);
    assert.ok(!eventSignal.aborted && get('swap-modal').open && get('swap-confirm').disabled);
    if (!get('swap-refresh').hidden) {
      if (!errors.length) detail.deck_edit_revision = nextRevision;
      await get('swap-refresh').click();
      assert.ok(get('swap-confirm').disabled);
      assert.equal(field('in','note').value,'保留');
      assert.equal(field('out','dest').value,'remove');
    }
  }
  release(); await wait();
  assert.match(get('swap-incoming').textContent,/闲置代牌 3 张/);
  await get('swap-preview').click();
  assert.equal(requests[0].reason,'损坏');
  assert.deepEqual(requests.at(-1),{...requests[0],expected_revision:nextRevision});
  assert.equal(get('swap-confirm').disabled,false);
});

for (const [status,code] of [[403,'VIEWER_TOKEN_INVALID'],[504,'VAULT_WRITE_TIMEOUT']]) {
  test('换牌写入失败后刷新前禁止重复提交 · ' + code, async () => {
    let reloads = 0;
    const {get,pick,field,requests,eventSignal} = await swapPanel(editable(),body => body.dry_run ? preview(body) : rejected(status,code),
      {host:{reload:()=>reloads++}});
    pick('out'); pick('in');
    await get('swap-preview').click();
    await get('swap-confirm').click();
    assert.match(get('swap-feedback').textContent,status === 403 ? /令牌已失效/ : /可能已完成保存/);
    changeSwap(field('in','note'),'待核对');
    await get('swap-preview').click();
    await get('swap-confirm').click();
    assert.equal(requests.length,2);
    assert.ok(get('swap-confirm').disabled && !eventSignal.aborted);
    if (status === 403) {
      assert.equal(get('swap-reload').hidden,false);
      get('swap-reload').click();
      assert.equal(reloads,1);
    } else {
      assert.equal(get('swap-refresh').hidden,false);
      await get('swap-refresh').click();
      assert.ok(get('swap-confirm').disabled);
      await get('swap-preview').click();
      assert.equal(get('swap-confirm').disabled,false);
    }
  });
}

for (const event of ['deck_focus','command']) test('换牌期间保活、拦截同窗跳转和接管，关窗后切换 · ' + event,async () => {
  let owner;
  const busy = [];
  const {get,context,setHidden,eventSignal} = await swapPanel(editable(),preview,{
    singleton(options) {
      owner = options;
      return {isDormant:()=>false,isTopLevel:()=>true,windowTarget:k=>'test:'+k,
        openPeer:()=>false,busyChanged:()=>busy.push(!owner.canYield())};
    },
    deckList:()=>[deck,{...deck,deck_id:'02'}],
    deckDetail:id=>({...editable(),deck:{...deck,deck_id:id}}),
  });
  assert.equal(owner.canYield(),false);
  const href = context.location.href;
  get('nav-binders').onclick({button:0,preventDefault(){}});
  assert.equal(context.location.href,href);
  assert.match(get('swap-feedback').textContent,/请先完成或关闭换牌/);
  setHidden(true);
  assert.equal(eventSignal.aborted,false);
  if (event === 'deck_focus') context.receiveEvent(event,{deck_id:'02',seq:1});
  else owner.onCommand({action:'focus_deck',deckId:'02'});
  await wait();
  assert.equal(get('deck-select').value,'01');
  get('swap-dismiss').click(); await wait();
  assert.equal(get('deck-select').value,'02');
  assert.equal(owner.canYield(),true);
  assert.equal(eventSignal.aborted,true);
  assert.deepEqual(busy,[true,false]);
});

test('换牌期间合并双页更新，关闭后刷新，挂起清空预演并丢弃迟到响应', async () => {
  let release;
  const {get,pick,context,calls} = await swapPanel(editable(),body =>
    new Promise(resolve=>{release=()=>resolve(preview(body));}));
  const reads = () => calls.filter(u=>u.pathname === '/api/deck').length;
  context.receiveEvent('deck_updated',{}); context.receiveEvent('binder_updated',{});
  await wait();
  assert.equal(reads(),1);
  get('swap-dismiss').click(); await wait();
  assert.equal(reads(),2);
  get('open-swap').click();
  pick('out'); pick('in');
  const pending = get('swap-preview').click();
  context.onSuspend();
  release(); await pending;
  assert.ok(!get('swap-modal').open && get('swap-summary').hidden && get('swap-confirm').disabled);
  assert.equal(runInNewContext('frozenSwapPreview',context),null);
});

test('库存和印次目录读取失败时展示错误，不把未知库存当成缺货', async () => {
  const {get,pick} = await swapPanel(editable(),preview,{stock:{error:'库存暂不可用'},
    printings:{printings:[],error:'目录离线'}});
  pick('out'); pick('in');
  await wait();
  assert.match(get('swap-incoming').textContent,/版本目录读取失败.*目录离线/);
  assert.match(get('swap-incoming').textContent,/库存读取失败.*库存暂不可用/);
  assert.doesNotMatch(get('swap-incoming').textContent,/卡本 0 张|库存不足/);
  assert.equal(get('swap-preview').disabled,false);
});

test('单卡弹窗「更换此牌」权限边界、预填换出、聚焦搜索、关闭恢复焦点与 1 换 1 / 多换多 / 部分换出 / 回读失败联动', async () => {
  // 1) 主将隐藏 #swap-slot，主牌显示 #swap-slot；点击预填换出并聚焦 #swap-search；关闭恢复焦点
  const mainCard = slot('Island', '地牌', 0, { zh_name: '海岛', qty: 1 });
  const cmdCard = slot('Atraxa', '主将', 4, { role: 'commander', color_identity: 'WUBG' });
  const replCard = slot('Arcane Signet', '神器', 2, { zh_name: '秘法印记', color_identity: 'C' });
  let deckCards = [cmdCard, mainCard];
  let failReload = false;
  const panel = await startPanel(
    { ...editable(), cards: deckCards },
    {
      width:1360,
      deckDetail: () => {
        if (failReload) throw Error('回读断开');
        return { ...editable(), cards: deckCards, stats: deckStats(deckCards) };
      },
      apply: body => {
        if (!body.dry_run) deckCards = [cmdCard, replCard];
        return preview(body);
      },
      searchCards: () => [{ en_name: 'Arcane Signet', zh_name: '秘法印记', color_identity: 'C', in_vault_hint: 'owned' }],
    },
  );
  const { get, timers, calls } = panel;
  // Commander hides #swap-slot
  void panel.context.openCard('Atraxa', false, cmdCard);
  assert.equal(get('swap-slot').hidden, true);
  // Owner main slot shows #swap-slot
  void panel.context.openCard('Island', false, mainCard);
  assert.equal(get('swap-slot').hidden, false);
  get('swap-slot').click();
  assert.equal(get('swap-modal').open, true);
  assert.equal(get('swap-modal').shownAs, 'modal');
  assert.equal(get('card-modal').open, true);
  assert.equal(get('swap-pick-hint').hidden, true);
  assert.equal(get('swap-outgoing').children.length, 1);
  assert.match(get('swap-outgoing').textContent, /海岛.*Island/);
  assert.equal(get('swap-search').focused, true);
  // Dismiss restores focus to #swap-slot
  get('swap-slot').focused = false;
  get('swap-dismiss').click();
  assert.equal(get('swap-slot').focused, true);

  // Strict 1-for-1 commit switches #card-modal to replacement card in a single deck reload
  get('swap-slot').click();
  changeSwap(get('swap-search'), '印记');
  await timers.at(-1).fn();
  assert.match(get('swap-results').textContent, /秘法印记.*已持有/);
  get('swap-results').children[0].click();
  await get('swap-preview').click();
  const deckReadsBefore = calls.filter(u => u.pathname === '/api/deck').length;
  await get('swap-confirm').click();
  assert.equal(get('swap-modal').open, false);
  assert.equal(calls.filter(u => u.pathname === '/api/deck').length, deckReadsBefore + 1);
  assert.equal(get('card-modal').open, true);
  assert.equal(runInNewContext('selected', panel.context), 'Arcane Signet');
  assert.equal(get('position').textContent, '第 2 / 2 张');
  assert.equal(get('swap-slot').focused, true);

  // Reload failure keeps write-succeeded hint and hides edit/swap buttons
  failReload = true;
  get('swap-slot').click();
  changeSwap(get('swap-search'), '印记');
  await timers.at(-1).fn();
  get('swap-results').children[0].click();
  await get('swap-preview').click();
  await get('swap-confirm').click();
  assert.match(get('deck-status').textContent, /已写入，刷新失败/);
  assert.equal(get('swap-slot').hidden, true);
  assert.equal(get('edit-slot').hidden, true);
});

test('整槽换入已有牌后重建可见导航，已关闭的详情不重开', async () => {
  for (const dismiss of [false, true]) {
    const commander = slot('Captain', '主将', 4, { role: 'commander' });
    const hidden = slot('Forest', '地牌', 0);
    const island = slot('Island', '地牌', 0);
    let cards = [commander, slot('Sol Ring', '神器', 1), hidden, island];
    const deckDetail = () => ({ ...exportDetail(cards), deck_edit_revision: revision });
    const { context, get } = await startPanel(deckDetail(), {
      deckDetail,
      apply(body) {
        if (!body.dry_run) {
          cards = [commander, hidden, { ...island, qty: 2 }];
          if (dismiss) get('dismiss').click();
        }
        return preview(body);
      },
    });
    get('search').value = 'i';
    get('search').oninput();
    void context.openCard('Sol Ring');
    get('swap-slot').click();
    changeSwap(get('swap-in'), 'Island');
    await get('swap-preview').click();
    await get('swap-confirm').click();
    assert.equal(get('card-modal').open, !dismiss);
    if (dismiss) continue;
    assert.equal(runInNewContext('selectedSlot.qty', context), 2);
    assert.equal(get('position').textContent, '第 2 / 2 张');
    assert.equal(get('next').disabled, true);
    get('previous').click();
    assert.equal(runInNewContext('selected', context), 'Captain');
  }
});

test('换出模糊筛选、键盘方向键/Enter/Escape/输入法边界与旧结果失效', async () => {
  const detail = editable();
  detail.cards = [
    slot('Sol Ring', '神器', 1, { zh_name: '阳光戒' }),
    slot('Rhystic Study', '结界', 3, { zh_name: '韵律研读' }),
    slot('Island', '地牌', 0, { zh_name: '海岛', qty: 3 }),
  ];
  const { get, search } = await swapPanel(detail, preview, {
    searchCards: q => [{ en_name: q + ' A' }, { en_name: q + ' B' }],
  });
  // Outgoing fuzzy search: compact + Chinese subseq + punctuation-only empty guard
  changeSwap(get('swap-out-search'), '---');
  assert.equal(get('swap-out-results').children.length, 0);
  changeSwap(get('swap-out-search'), 'solring');
  assert.equal(get('swap-out-results').children.length, 1);
  assert.match(get('swap-out-results').textContent, /阳光戒.*Sol Ring/);
  // IME composing ignores Enter
  let prevented = false;
  get('swap-out-search').onkeydown({ key: 'Enter', isComposing: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(get('swap-outgoing').children.length, 0);
  // Real Enter picks first fuzzy match
  get('swap-out-search').onkeydown({ key: 'Enter', isComposing: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(get('swap-outgoing').children.length, 1);

  // Incoming search keyboard navigation & Escape stops dialog close on first press
  await search('Bolt');
  assert.equal(get('swap-results').children.length, 2);
  get('swap-search').onkeydown({ key: 'ArrowDown', preventDefault() {} });
  get('swap-search').onkeydown({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(get('swap-results').children[1].className, 'is-active');
  let stopped = false;
  get('swap-search').onkeydown({ key: 'Escape', preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.equal(get('swap-search').value, '');
  assert.equal(get('swap-results').children.length, 0);
  assert.equal(get('swap-modal').open, true);
});

test('双面牌 Twin / Twin // One / Twin // Two 全部 6 种顺序产生同一组完整选择，搜索发现歧义时标记短名并阻断预演，库存前脸回退防串牌', async () => {
  const perms = [
    ['Twin', 'Twin // One', 'Twin // Two'],
    ['Twin', 'Twin // Two', 'Twin // One'],
    ['Twin // One', 'Twin', 'Twin // Two'],
    ['Twin // One', 'Twin // Two', 'Twin'],
    ['Twin // Two', 'Twin', 'Twin // One'],
    ['Twin // Two', 'Twin // One', 'Twin'],
  ];
  for (const seq of perms) {
    const { get, pick, search, context } = await swapPanel(editable({ qty: 2 }), preview, {
      searchCards: q => [{ en_name: q }],
    });
    pick('out');
    for (const name of seq) {
      await search(name);
      get('swap-results').children[0].click();
    }
    const selectedNames = Array.from(runInNewContext('[...swapIncoming.values()].map(r => r.card.en_name).sort()', context));
    assert.deepEqual(selectedNames, ['Twin // One', 'Twin // Two'], seq.join(' -> '));
    get('swap-dismiss').click();
  }

  // Dynamic ambiguity: add short name 'Twin', then search surfaces both full DFCs -> flags 'Twin' and blocks preview
  const { get, pick, search } = await swapPanel(editable({ qty: 1 }), preview, {
    searchCards: q => q === 'Twin' ? [{ en_name: 'Twin' }] : [{ en_name: 'Twin // One' }, { en_name: 'Twin // Two' }],
    stock: name => name === 'Twin' ? { found: true, en_name: 'Twin // One', binder_entries: [{ binder_id: 'b', binder_name: '白本', page: 1, pocket: 1, qty: 1 }] } : { found: false },
  });
  pick('out');
  await search('Twin');
  get('swap-results').children[0].click();
  await search('Twin //');
  assert.match(get('swap-incoming').textContent, /存在多张同名正面双面牌/);
  assert.equal(get('swap-preview').disabled, true);
  get('swap-dismiss').click();

  // Stock front-face fallback identity guard: querying Twin // Two must NOT display Twin // One's binder stock
  const p2 = await swapPanel(editable({ qty: 1 }), preview, {
    searchCards: () => [{ en_name: 'Twin // Two' }],
    stock: name => name === 'Twin'
      ? { found: true, en_name: 'Twin // One', binder_entries: [{ binder_id: 'b', binder_name: '白本', page: 1, pocket: 1, qty: 1 }] }
      : { found: false },
  });
  await p2.search('Twin // Two');
  p2.get('swap-results').children[0].click();
  await wait();
  assert.doesNotMatch(p2.get('swap-incoming').textContent, /白本/);
});

test('冻结预演隔离、迟到详情不改冻结载荷、错牌回退拒收、图片中止与失效提交待刷新登记', async () => {
  const revoked = [];
  let blobSeq = 0;
  class TrackingURL extends URL {
    static createObjectURL() { return 'blob:swap-' + (++blobSeq); }
    static revokeObjectURL(u) { revoked.push(u); }
  }
  let releaseSave, saveDone = false;
  const deckCards1 = [
    slot('Commander', '主将', 4, { role: 'commander', color_identity: 'GU' }),
    slot('Sol Ring', '神器', 1, { zh_name: '阳光戒', color_identity: 'C', is_game_changer: 1 }),
    slot('Island', '地牌', 0, { zh_name: '海岛', qty: 3, color_identity: 'U' }),
  ];
  const tactics = buildTacticsGuide(
    { spellbook_combos: [{ id: 'c1', url: 'https://commanderspellbook.com/combo/1', uses: [{ card: 'Sol Ring' }], produces: ['无限法术力'] }] },
    deck, deckCards1, new Map(),
  );
  let reloadCount = 0;
  const panel = await startPanel(
    { ...editable(), cards: deckCards1, stats: deckStats(deckCards1), tactics_guide: tactics },
    {
      urlClass: TrackingURL,
      deckDetail: () => {
        reloadCount++;
        return { ...editable(), deck_edit_revision: saveDone ? nextRevision : revision, cards: deckCards1, stats: deckStats(deckCards1), tactics_guide: tactics };
      },
      apply: body => {
        if (body.dry_run) return preview(body, {
          outgoing: [{ en_name: 'Sol Ring', role: 'main', physical_status: 'genuine', qty: 1, out_dest: 'binder' }],
          incoming: [{ en_name: 'Lightning Bolt', role: 'main', physical_status: 'genuine', qty: 1, source: 'binder' }],
        });
        return new Promise(resolve => { releaseSave = () => { saveDone = true; resolve(reply({ deck_edit_revision: nextRevision })); }; });
      },
      searchCards: () => [{ en_name: 'Lightning Bolt', zh_name: '闪电击', color_identity: 'R' }],
      imageResponse: () => ({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]) }),
    },
  );
  const { get, timers, pending, signals } = panel;
  get('open-swap').click();
  changeSwap(get('swap-out'), 'Sol Ring');
  changeSwap(get('swap-search'), 'bolt');
  await timers.at(-1).fn();
  get('swap-results').children[0].click();

  // Preview before detail arrives: visual diff + tactics reminder + unknown CMC / color note
  await get('swap-preview').click();
  const frozenBefore = runInNewContext('frozenSwapPreview.payload', panel.context);
  const summaryText1 = get('swap-summary').textContent;
  assert.match(summaryText1, /换出.*Sol Ring/);
  assert.match(summaryText1, /换入.*Lightning Bolt/);
  assert.match(summaryText1, /战术提示.*Sol Ring.*可能影响/);
  assert.match(summaryText1, /估算提示.*未知法术力值/);

  // Wrong-card fuzzy fallback detail is rejected; then valid detail updates visual ONLY without mutating frozen payload
  const detailCb = pending.at(-1);
  // Re-open test of valid detail: resolve with exact Lightning Bolt (color R outside GU commander!)
  detailCb(reply({
    card: {
      id, en_name: 'Lightning Bolt', zh_name: '闪电击', cmc: 1, color_identity: 'R',
      faces: [{ name: 'Lightning Bolt', mana_cost: '{R}', type_line: 'Instant', image_url_en: '/api/image?id=' + id }],
    },
    vault: {},
  }));
  await wait();
  assert.strictEqual(runInNewContext('frozenSwapPreview.payload', panel.context), frozenBefore);
  assert.equal(get('swap-confirm').disabled, false);
  const summaryText2 = get('swap-summary').textContent;
  assert.match(summaryText2, /标识色提醒.*Lightning Bolt.*R/);
  assert.match(summaryText2, /GC 1 → 0/);
  assert.ok(blobSeq >= 1);

  // Stale commit race: start confirm, suspend & reopen new swap modal on same deck, then old commit resolves
  const saving = get('swap-confirm').click();
  panel.context.onSuspend();
  assert.ok(revoked.length >= 1);
  // Re-activate and open a brand-new swap modal
  runInNewContext('hiddenPage = false', panel.context);
  get('open-swap').click();
  assert.equal(get('swap-modal').open, true);
  const readsBeforeResolve = reloadCount;
  releaseSave();
  await saving;
  // Must NOT close the new modal! Must register pendingDeckRefreshes and refresh when new modal closes!
  assert.equal(get('swap-modal').open, true);
  assert.equal(runInNewContext('pendingDeckRefreshes.has("01")', panel.context), true);
  assert.equal(reloadCount, readsBeforeResolve);
  get('swap-dismiss').click();
  await wait();
  assert.equal(reloadCount, readsBeforeResolve + 1);
  assert.equal(runInNewContext('pendingDeckRefreshes.has("01")', panel.context), false);
});

test('删行立即中止在途换牌卡图且不缓存迟到 Blob，跨套牌失效提交仍登记原套牌待刷新，双主将缺色不误报越色', async () => {
  const revoked = [];
  let blobSeq = 0, releaseImage;
  class TrackingURL extends URL {
    static createObjectURL() { return 'blob:prune-' + (++blobSeq); }
    static revokeObjectURL(u) { revoked.push(u); }
  }
  const cmd1 = slot('Partner A', '主将', 3, { role: 'commander', color_identity: 'U' });
  const cmd2 = slot('Partner B', '主将', 3, { role: 'commander', color_identity: '' });
  const land = slot('Island', '地牌', 0, { qty: 1, color_identity: 'U' });
  const cards = [cmd1, cmd2, land];
  const panel = await startPanel(
    { ...editable(), cards, stats: deckStats(cards) },
    {
      urlClass: TrackingURL,
      apply: body => preview(body, {
        outgoing: [{ en_name: 'Island', role: 'main', physical_status: 'genuine', qty: 1, out_dest: 'binder' }],
        incoming: [{ en_name: 'Lightning Bolt', role: 'main', physical_status: 'genuine', qty: 1, source: 'new' }],
      }),
      searchCards: () => [{ en_name: 'Lightning Bolt', color_identity: 'R' }],
      imageResponse: () => new Promise(resolve => { releaseImage = () => resolve({ ok: true, arrayBuffer: async () => new Uint8Array([9, 8]) }); }),
    },
  );
  const { get, timers, pending, signals } = panel;
  get('open-swap').click();
  changeSwap(get('swap-out'), 'Island');
  changeSwap(get('swap-search'), 'bolt');
  await timers.at(-1).fn();
  get('swap-results').children[0].click();
  pending.at(-1)(reply({
    card: { id, en_name: 'Lightning Bolt', cmc: 1, color_identity: 'R', faces: [{ name: 'Lightning Bolt', type_line: 'Instant', image_url_en: '/api/image?id=' + id }] },
    vault: {},
  }));
  await wait();
  // Incomplete multi-commander identity: show info note instead of false off-color violation
  await get('swap-preview').click();
  assert.match(get('swap-summary').textContent, /部分主将暂无标识色元数据/);
  assert.doesNotMatch(get('swap-summary').textContent, /标识色提醒/);
  // Remove row while image is still in-flight -> aborts signal immediately and late blob is revoked, not cached
  const swapImgSignal = signals.at(-1);
  get('swap-incoming').children[0].querySelector('.swap-remove').click();
  assert.equal(swapImgSignal.aborted, true);
  releaseImage?.();
  await wait();
  assert.equal(runInNewContext('swapImages.blobUrls.size', panel.context), 0);
});

test('换牌预演在详情迟到或缺少 GC 字段时按完整牌名采用库存和已选结果', async () => {
  const cards = [slot('Chrome Mox', '神器', 0, { is_game_changer: 1 })];
  const detail = { ...exportDetail(cards), deck_edit_revision: revision };
  const summary = {
    outgoing: [{ en_name: 'Chrome Mox', qty: 1, physical_status: 'genuine', out_dest: 'binder' }],
    incoming: [{ en_name: 'Twin / Two', qty: 1, physical_status: 'genuine', source: 'new' }],
  };
  for (const [stock, pickedGc, expectGc] of [
    [{ found: true, en_name: 'Twin / Two', is_game_changer: true }, false, true],
    [{ found: false, is_game_changer: false }, true, true],
    [{ found: true, en_name: 'Twin // One', is_game_changer: true }, false, false],
  ]) {
    const { get, pick, search, pending } = await swapPanel(detail, body => preview(body, summary), {
      stock,
      searchCards: () => [{ en_name: 'Twin // One', is_game_changer: true },
        { en_name: 'Twin // Two', is_game_changer: pickedGc }],
    });
    pick('out', 'Chrome Mox');
    await search('Twin');
    get('swap-results').children[1].click();
    await wait();
    await get('swap-preview').click();
    const check = () => {
      assert.match(get('swap-summary').textContent, /牌表变化预览/);
      assert.equal(get('swap-summary').textContent.includes('GC 1 → 0'), !expectGc);
    };
    check();
    pending.at(-1)(reply({ card: { en_name: 'Twin // Two', cmc: 2 } }));
    await wait();
    check();
  }
});

test('整槽同名换出退回牌仓再换入未持有：保留地牌基线元数据并应用 binder_movements 显示在牌册中', async () => {
  const panel = await startPanel(editable());
  const baseline = [slot('Island', '地牌', 0, { qty: 1, physical_status: 'genuine', color_identity: 'U' })];
  const summary = {
    outgoing: [{ en_name: 'Island', role: 'main', qty: 1, physical_status: 'genuine', out_dest: 'binder' }],
    incoming: [{ en_name: 'Island', role: 'main', qty: 1, physical_status: 'unowned', source: 'unowned' }],
    binder_movements: [{ en_name: 'Island', action: 'return', binder_id: null, qty: 1 }],
  };
  const sim = panel.context.simulateSwapSlots(baseline, summary, new Map(), new Map());
  const stats = panel.context.summarizeDeckSlots(sim);
  assert.equal(stats.true_land_count, 1);
  assert.equal(stats.land_count, 1);
  assert.equal(stats.statuses.in_binder, 1);
  assert.equal(stats.statuses.unowned, 0);

  // take matches entry_id precisely (deducts e2, keeps e1) & removing genuine with existing binder stock yields in_binder
  const baseline2 = [slot('Island', '地牌', 0, { qty: 1, physical_status: 'genuine', color_identity: 'U' })];
  const stockMap = new Map([['island', [
    { entry_id: 'e1', binder_id: 'b1', binder_name: '一册', page: 1, pocket: 1, qty: 1 },
    { entry_id: 'e2', binder_id: 'b2', binder_name: '二册', page: 2, pocket: 2, qty: 1 },
  ]]]);
  const summary2 = {
    outgoing: [{ en_name: 'Island', role: 'main', qty: 1, physical_status: 'genuine', out_dest: 'remove' }],
    incoming: [{ en_name: 'Island', role: 'main', qty: 1, physical_status: 'unowned', source: 'unowned' }],
    binder_movements: [{ en_name: 'Island', action: 'take', entry_id: 'e2', qty: 1 }],
  };
  const sim2 = panel.context.simulateSwapSlots(baseline2, summary2, new Map(), new Map(), stockMap);
  assert.deepEqual(sim2[0].binder_entries.map(e => e.entry_id), ['e1']);
  assert.equal(panel.context.summarizeDeckSlots(sim2).statuses.in_binder, 1);
});

test('库存初查核验双面牌歧义拒绝旧短名串牌，预演对照区卡图正确加载挂载', async () => {
  const imageCalls = [];
  let blobId = 0;
  class PreviewURL extends URL {
    static createObjectURL() { return 'blob:diff-' + (++blobId); }
    static revokeObjectURL() {}
  }
  const outCard = slot('Sol Ring', '神器', 1, { zh_name: '阳光戒', image_url_en: '/api/image?id=' + id });
  const panel = await startPanel(
    { ...editable(), cards: [outCard], stats: deckStats([outCard]) },
    {
      urlClass: PreviewURL,
      apply: body => preview(body, {
        outgoing: [{ en_name: 'Sol Ring', role: 'main', physical_status: 'genuine', qty: 1, out_dest: 'binder' }],
        incoming: [{ en_name: 'Twin // Two', role: 'main', physical_status: 'genuine', qty: 1, source: 'new' }],
      }),
      searchCards: () => [{ en_name: 'Twin // One' }, { en_name: 'Twin // Two' }],
      // Initial lookup for Twin // Two returns legacy short name 'Twin' while both full DFCs are known -> must reject!
      stock: () => ({ found: true, en_name: 'Twin', binder_entries: [{ binder_id: 'b', binder_name: '错册', page: 1, pocket: 1, qty: 1 }] }),
      imageResponse: u => { imageCalls.push(u.pathname + u.search); return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2]) }; },
    },
  );
  const { get, timers } = panel;
  get('open-swap').click();
  changeSwap(get('swap-out'), 'Sol Ring');
  changeSwap(get('swap-search'), 'Twin');
  await timers.at(-1).fn();
  // Select Twin // Two (index 1); both Twin // One & Twin // Two are registered as ambiguous front 'twin'
  get('swap-results').children[1].click();
  await wait();
  assert.doesNotMatch(get('swap-incoming').textContent, /错册/);
  // Trigger preview -> outgoing diff card thumbnail MUST fetch /api/image and mount <img class="swap-thumb-img">
  await get('swap-preview').click();
  await wait();
  assert.ok(imageCalls.some(u => u.includes('/api/image?id=' + id)));
  const mountedImg = get('swap-summary').querySelector('img.swap-thumb-img');
  assert.ok(mountedImg && mountedImg.src.startsWith('blob:diff-'));
});

test('迟到歧义清除已接收的旧短名库存并使预演失效', async () => {
  const { get, pick, search } = await swapPanel(editable({ qty: 1 }), preview, {
    searchCards: q => q === 'Twin // Two' ? [{ en_name: 'Twin // Two' }] : [{ en_name: 'Twin // One' }],
    stock: name => name === 'Twin // Two'
      ? { found: true, en_name: 'Twin', binder_entries: [{ binder_id: 'b', binder_name: '旧册', page: 1, pocket: 1, qty: 1 }] }
      : { found: false },
  });
  pick('out');
  await search('Twin // Two');
  get('swap-results').children[0].click();
  await wait();
  // Before ambiguity is known, legacy short name stock was shown
  assert.match(get('swap-incoming').textContent, /旧册/);
  await get('swap-preview').click();
  assert.equal(get('swap-confirm').disabled, false);
  // Searching later reveals Twin // One -> triggers late ambiguity and purges short-name stock + invalidates preview
  await search('Twin // One');
  assert.doesNotMatch(get('swap-incoming').textContent, /旧册/);
  assert.equal(get('swap-confirm').disabled, true);
});

test('simulateSwapSlots 统计模拟：部分换出、同名累加、MDFC 字段级回退与同名重入不误报战术提醒', async () => {
  const panel = await startPanel(editable());
  const baseline = [
    slot('Commander', '主将', 4, { role: 'commander', color_identity: 'U' }),
    slot('Island', '地牌', 0, { qty: 5, color_identity: 'U' }),
    slot('Bala Ged', '瞬间与法术', 3, { qty: 1, is_mdfc: 0 }),
  ];
  const summary = {
    outgoing: [{ en_name: 'Island', role: 'main', qty: 2, physical_status: 'genuine', out_dest: 'binder' }],
    incoming: [
      { en_name: 'Island', role: 'main', qty: 1, physical_status: 'genuine', source: 'binder' },
      { en_name: 'Sea Gate Restoration // Sea Gate, Reborn', role: 'main', qty: 1, physical_status: 'unowned', source: 'unowned' },
    ],
  };
  const detailMap = new Map([
    // detail omits layout & is_mdfc -> must fall back to upsert.is_mdfc === 1 (R3)!
    ['sea gate restoration // sea gate, reborn', { en_name: 'Sea Gate Restoration // Sea Gate, Reborn', cmc: 7, color_identity: 'U', faces: [{ type_line: 'Sorcery' }] }],
  ]);
  const upsertMap = new Map([
    ['sea gate restoration // sea gate, reborn', { en_name: 'Sea Gate Restoration // Sea Gate, Reborn', primary_category: '瞬间与法术', is_mdfc: 1 }],
  ]);
  const sim = panel.context.simulateSwapSlots(baseline, summary, detailMap, upsertMap);
  assert.equal(sim.find(s => s.role === 'commander').en_name, 'Commander');
  assert.equal(sim.find(s => s.en_name === 'Island').qty, 4);
  const mdfc = sim.find(s => s.en_name.startsWith('Sea Gate'));
  assert.equal(mdfc.is_mdfc, true);
  const stats = panel.context.summarizeDeckSlots(sim);
  assert.equal(stats.true_land_count, 4);
  assert.equal(stats.mdfc_land_count, 1);
  assert.equal(stats.land_count, 5);
  assert.equal(stats.mana_curve['7+'], 1);
  assert.equal(stats.unknown_cmc_qty, 0);
});

test('套牌标签展示、两阶段编辑（含自定义用途、预演失效、409 刷新恢复与忙态保护）及卡本条目标签搜索', async () => {
  const cards = [
    slot('Commander', '主将', 3, { role: 'commander' }),
    slot('Sol Ring', '神器', 1, {
      physical_status: 'unowned',
      binder_entries: [{ entry_id: 'be_1', binder_id: 'bd_1', binder_name: '主卡本', page: 1, pocket: 1, qty: 1, tags: ['品相:NM', '位置:展示框'] }],
    }),
  ];
  let currentRev = revision;
  let currentTags = ['牌盒:旧红盒', '用途:比赛', '主力', '来源:Alice,Bob'];
  const applied = [];

  // 1) 牌友或只读套牌展示标签但隐藏编辑入口
  const friendPanel = await startPanel({
    deck: { ...deck, is_owner_deck: 0, tags: ['展示'] },
    cards,
    stats: deckStats(cards),
    tactics: [],
  });
  assert.equal(friendPanel.get('deck-tags').hidden, false);
  assert.deepEqual(friendPanel.get('deck-tags').children.map(n => n.textContent), ['展示']);
  assert.equal(friendPanel.get('edit-deck-tags').hidden, true);

  // 2) 本人可编辑套牌：标签栏、搜索 binder_entries 标签、两阶段编辑与 409 恢复
  let ownerCfg;
  const busyStates = [];
  const panel = await startPanel(
    {
      deck: { ...deck, tags: currentTags },
      deck_edit_revision: currentRev,
      cards,
      stats: deckStats(cards),
      tactics: [],
    },
    {
      singleton(options) {
        ownerCfg = options;
        return {
          isDormant: () => false,
          isTopLevel: () => true,
          windowTarget: k => 'test:' + k,
          openPeer: () => false,
          busyChanged: () => busyStates.push(!ownerCfg.canYield()),
        };
      },
      deckDetail: () => ({
        deck: { ...deck, tags: currentTags },
        deck_edit_revision: currentRev,
        cards,
        stats: deckStats(cards),
        tactics: [],
      }),
      apply(body) {
        applied.push(body);
        if (body.expected_revision !== currentRev) return rejected(409, 'VAULT_CONFLICT');
        if (body.dry_run) {
          return reply({
            normalized_payload: { op: 'update_tags', deck_id: body.deck_id, tags: body.tags },
            summary: { tags_before: currentTags, tags_after: body.tags },
            warnings: [],
          });
        }
        currentTags = body.tags;
        currentRev = nextRevision;
        return reply({ deck_id: body.deck_id, deck_edit_revision: currentRev });
      },
    },
  );
  const { get, context } = panel;
  assert.equal(get('deck-tags').hidden, false);
  assert.deepEqual(get('deck-tags').children.map(n => [n.textContent, n.dataset.tagKey]), [
    ['牌盒:旧红盒', '牌盒'], ['用途:比赛', '用途'], ['主力', ''], ['来源:Alice,Bob', '来源'],
  ]);
  assert.equal(get('edit-deck-tags').hidden, false);
  assert.equal(get('edit-deck-tags').disabled, false);

  // 搜索匹配 binder_entries 上的条目标签
  get('search').value = '展示框';
  get('search').oninput();
  assert.equal(get('shown').textContent, '1 张');
  get('clear').click();

  // 打开 #deck-tags-modal，检查忙态保护、含逗号标签转义与自定义用途:比赛保留
  get('edit-deck-tags').click();
  assert.equal(get('deck-tags-modal').open, true);
  assert.equal(ownerCfg.canYield(), false);
  assert.equal(get('deck-tag-box').value, '旧红盒');
  assert.equal(get('deck-tag-purpose').value, '比赛');
  assert.equal(get('deck-tags-extra').value, '主力, 来源:Alice\\,Bob');
  get('nav-binders').onclick({ button: 0, preventDefault() {} });
  assert.match(get('deck-tags-feedback').textContent, /请先完成或关闭标签编辑弹窗/);

  // 仅修改快捷字段并预演时，含逗号的已有标签无损保留
  get('deck-tag-box').value = '新蓝盒 A';
  get('deck-tag-box').oninput();
  get('deck-tag-location').value = '书架二层';
  get('deck-tag-location').oninput();
  await get('deck-tags-preview').click();
  assert.equal(get('deck-tags-confirm').disabled, false);
  assert.match(get('deck-tags-summary').textContent, /变更前 · 牌盒:旧红盒、用途:比赛、主力、来源:Alice,Bob/);
  assert.match(get('deck-tags-summary').textContent, /变更后 · 主力、来源:Alice,Bob、牌盒:新蓝盒 A、位置:书架二层、用途:比赛/);
  get('deck-tags-extra').value = '主力，高强, 来源:Alice\\,Bob';
  get('deck-tags-extra').oninput();
  assert.equal(get('deck-tags-confirm').disabled, true);
  await get('deck-tags-preview').click();
  assert.equal(get('deck-tags-confirm').disabled, false);

  // 外部更新导致确认报 409 VAULT_CONFLICT，点击刷新保留未提交表单并更新修订号
  currentRev = 'e'.repeat(64);
  currentTags = ['牌盒:外部盒'];
  await get('deck-tags-confirm').click();
  assert.equal(get('deck-tags-refresh').hidden, false);
  assert.equal(get('deck-tags-confirm').disabled, true);
  await get('deck-tags-refresh').click();
  assert.equal(get('deck-tag-box').value, '新蓝盒 A');
  assert.equal(get('deck-tags-refresh').hidden, true);

  await get('deck-tags-preview').click();
  assert.equal(get('deck-tags-confirm').disabled, false);
  await get('deck-tags-confirm').click();
  assert.equal(get('deck-tags-modal').open, false);
  assert.equal(ownerCfg.canYield(), true);
  assert.equal(get('deck-status').textContent, '套牌标签已更新');
  assert.deepEqual(get('deck-tags').children.map(n => n.textContent), [
    '主力', '高强', '来源:Alice,Bob', '牌盒:新蓝盒 A', '位置:书架二层', '用途:比赛',
  ]);
  assert.equal(applied.at(-1).op, 'update_tags');
  assert.equal(applied.at(-1).dry_run, false);
  assert.equal(applied.at(-1).skip_enrich, true);
  assert.ok(busyStates.includes(true) && busyStates.at(-1) === false);

  // clearOverview 清空标签栏
  context.clearOverview();
  assert.equal(get('deck-tags').hidden, true);
  assert.equal(get('deck-tags').children.length, 0);
});
