import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { eventTarget, domNode, interactiveNode, textNode } from './viewer_dom.mjs';
import { createApi } from '../../plugins/mtg-card-viewer/core/api_handlers.mjs';
import { CacheStore } from '../../plugins/mtg-card-viewer/core/cache_store.mjs';


const asset = name => readFileSync(new URL('../../plugins/mtg-card-viewer/core/public/' + name, import.meta.url), 'utf8');
const css = asset('styles.css');
const app = asset('app.js');
const html = asset('index.html');

test('大图弹窗提供关闭按钮并用独立容器包裹卡图，关闭按钮不遮挡牌面', () => {
  assert.match(html, /<dialog id="lightbox" aria-label="卡图大图">\s*<button id="close" aria-label="关闭大图">关闭<\/button>\s*<div class="lightbox-stage">\s*<img id="large" class="card-art" alt="放大卡图">\s*<\/div>\s*<\/dialog>/);
  const stage = css.match(/#lightbox\[data-rotate="90"\] \.lightbox-stage\s*\{([^}]+)\}/)?.[1];
  assert.match(stage, /--lb-ratio:\s*calc\(88 \/ 63\)/);
  assert.match(stage, /width:\s*var\(--lb-stage-w\);\s*height:\s*var\(--lb-stage-h\)/);
  assert.match(stage, /overflow:\s*clip/);
  const image = css.match(/#lightbox\[data-rotate="90"\] #large\s*\{([^}]+)\}/)?.[1];
  assert.match(image, /width:\s*var\(--lb-stage-h\);\s*height:\s*var\(--lb-stage-w\)/);
  assert.match(image, /object-fit:\s*contain;\s*transform:\s*translate\(-50%, -50%\) rotate\(90deg\)/);
  const dialog = css.match(/\.card-view\s*\{[\s\S]*?#lightbox\s*\{([^}]+)\}/)?.[1];
  assert.match(dialog, /--lb-max-w:\s*min\(94vw,\s*calc\(96vw - 16px\)\)/);
  assert.match(dialog, /--lb-max-h:\s*min\(90vh,\s*calc\(96vh - 64px\)\)/);
  const openDialog = css.match(/#lightbox\[open\]\s*\{([^}]+)\}/)?.[1];
  assert.match(openDialog, /display:\s*flex/);
  assert.match(openDialog, /flex-direction:\s*column/);
  const large = css.match(/\.card-view\s*\{[\s\S]*?#large\s*\{([^}]+)\}/)?.[1];
  assert.match(large, /max-width:\s*var\(--lb-max-w\)/);
  assert.match(large, /max-height:\s*var\(--lb-max-h\)/);
  const close = css.match(/#close\s*\{([^}]+)\}/)?.[1];
  assert.ok(close);
  assert.doesNotMatch(close, /position:\s*(?:absolute|fixed)\b/);
  assert.match(close, /align-self:\s*flex-end\b/);
});

test('首页使用标准浏览器资源和服务端令牌', () => {
  assert.doesNotMatch(html, new RegExp('preload' + '\\.js'));
  assert.match(html, /<meta name="viewer-token" content="">/);
  assert.doesNotMatch(html + app, /innerHTML|src=["']https?:/);
  const toolbar = html.match(/<header class="toolbar">\s*<div class="toolbar-inner">([\s\S]*?)<\/div>\s*<\/header>/)[1];
  assert.deepEqual([...toolbar.matchAll(/<button [^>]*id="([^"]+)"/g)].map(m => m[1]), ['refresh', 'theme', 'panel-fullscreen']);
  assert.doesNotMatch(toolbar, /<input|<select|<details/);
  assert.match(html, /<aside [^>]*>[\s\S]*id="search"[\s\S]*<\/details>\s*<div id="mentions"[\s\S]*<\/aside>/);
  assert.match(css, /#mentions\s*\{[^}]*display:flex[^}]*grid-column:2/);
  assert.match(css, /#zoom:not\(\[hidden\]\) \+ \.art-missing\s*\{[^}]*display:none/);
});

test('三页使用套牌配色，宿主写入的浅色行内样式不能盖住正文和背景', () => {
  const all = css + asset('decks.css') + asset('binders.css');
  const definitions = new Set(Array.from(all.matchAll(/(--[\w-]+)\s*:/g), m => m[1]));
  const references = new Set(Array.from(all.matchAll(/var\(\s*(--[\w-]+)/g), m => m[1]));
  const geometry = new Set(['--lb-ratio', '--lb-stage-w', '--lb-stage-h', '--lb-max-w', '--lb-max-h']);
  for (const name of definitions) {
    if (!geometry.has(name)) assert.match(name, /^--dv-/);
  }
  assert.deepEqual(references, definitions);
  const body = css.match(/^body\s*\{([^}]+)\}/m)[1];
  assert.match(body, /background:\s*var\(--dv-bg\)\s*!important/);
  assert.match(body, /color:\s*var\(--dv-ink\)\s*!important/);
  assert.match(css, /:root:fullscreen\s*\{[^}]*var\(--dv-bg\)/);
  assert.match(html, /<html [^>]*class="card-view"/);
  for (const file of ['index.html', 'decks.html', 'binders.html']) {
    const head = asset(file).split('</head>')[0];
    assert.match(head, /<script src="\/viewer_fullscreen\.js"><\/script>\s*<link rel="stylesheet" href="\/styles\.css">/);
  }
});

function luminance(hex) {
  const linear = hex.match(/\w\w/g).map(pair => {
    const value = parseInt(pair, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

test('两种主题的正文、辅助文字、链接和状态徽章在实际背景上满足 WCAG AA 对比度', () => {
  const palettes = [...css.matchAll(/:root(?:\[data-theme=dark\])?\s*\{([^}]+)\}/g)];
  assert.equal(palettes.length, 2);
  for (const [selector, block] of palettes) {
    const palette = Object.fromEntries([...block.matchAll(/--dv-([\w-]+): #([0-9a-f]{6});/g)].map(([, name, color]) => [name, color]));
    if (selector.includes('data-theme=dark')) {
      assert.equal(palette.bg, '12142b');
      assert.equal(palette.accent, 'f2c15a');
      assert.equal(palette.toolbar, '0b0c1c');
    }
    function check(fg, bg) {
      const [high, low] = [fg, bg].map(name => luminance(palette[name])).sort((a,b) => b-a);
      const ratio = (high + .05) / (low + .05);
      assert.ok(ratio >= 4.5, fg + ' on ' + bg + ': ' + ratio);
    }
    for (const token of ['ink', 'muted', 'accent', 'amber', 'green', 'purple', 'proxy']) {
      for (const bg of ['bg', 'toolbar', 'panel', 'raised', 'tint']) check(token, bg);
    }
    check('accent-ink', 'accent');
  }
});

test('两种主题的 AI 提示文字和按钮均满足 WCAG AA 对比度', () => {
  assert.match(css, /\.ai-notice\s*\{[^}]*background:var\(--dv-tint\); color:var\(--dv-ink\)/);
  assert.match(css, /\.ai-notice button\s*\{[^}]*color:var\(--dv-accent\)/);
  for (const [, block] of css.matchAll(/:root(?:\[data-theme=dark\])?\s*\{([^}]+)\}/g)) {
    const lum = token => {
      let hex = block.match(new RegExp('--dv-' + token + ': #([0-9a-f]+)'))[1];
      if (hex.length === 3) hex = [...hex].map(c => c + c).join('');
      return luminance(hex);
    };
    for (const [fg, bg] of [['ink', 'tint'], ['accent', 'panel']]) {
      const values = [lum(fg), lum(bg)];
      assert.ok((Math.max(...values) + 0.05) / (Math.min(...values) + 0.05) >= 4.5);
    }
  }
});

const frontRules = '将目标牌从你的坟墓场移回你手上。';
const backRules = '巴拉格德圣地须横置进战场。\n{T}：加{G}。';
const balaGed = {
  id: '00000000-1234-5678-abcd-000000000001', en_name: 'Bala Ged Recovery // Bala Ged Sanctuary',
  layout: 'modal_dfc', separate_images: true, has_zh_print: true, mana_cost: '{2}{G}',
  faces: [
    { name: 'Bala Ged Recovery', mana_cost: '{2}{G}', printed_type_line: '法术',
      printed_text: frontRules + '\n地\n{T}：加{G}。' },
    { name: 'Bala Ged Sanctuary', mana_cost: '', printed_type_line: '地',
      printed_text: backRules + '\n法术\n{2}{G}' },
  ],
};

// Run the shipped browser script with an in-memory card response and no polling timer.
async function viewer(card, vault = {}, {
  keywords = false, getCard = () => card, cardResponse, getRulings = assert.fail, getImage = assert.fail,
  mentions = [], mentionsResponse, getMentions = searchParams => ({
    cards: mentions, conversationId: searchParams.get('conversationId') || '', etag: 'v1',
  }),
  host, singleton, openWindow, health = assert.fail, events = () => ({ ok: false, status: 503 }), timers = {}, search = '', conversationId = '', skipSelect = false, extract = assert.fail, responseStatus = 200,
} = {}) {
  const scrolls = [], copied = [], observed = new Set();
  let onIntersection;
  function element(tag) {
    return Object.assign(keywords ? interactiveNode(tag) : eventTarget(domNode(tag)), {
      style: {}, attributes: {},
      setAttribute(key, value) { this.attributes[key] = value; },
      removeAttribute(key) { delete this.attributes[key]; delete this[key]; },
      focus() { context.document.activeElement = this; }, blur() { context.document.activeElement = null; },
      scrollIntoView() { scrolls.push(this); },
    });
  }
  const nodes = new Map();
  const byId = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const modes = [...html.matchAll(/<button data-mode="(.*?)">/g)].map(([, mode]) =>
    ({ ...element('button'), dataset: { mode } }));
  const box = byId('rulings-box');
  box.open = /\bopen\b/.test(html.match(/<details\b[^>]*\bid="rulings-box"[^>]*>/)[0]);
  byId('conversation').open = /\bopen\b/.test(html.match(/<details\b[^>]*\bid="conversation"[^>]*>/)[0]);
  byId('rulings-label').textContent = html.match(/id="rulings-label">([^<]*)</)[1];
  const requests = [];
  const listeners = new Map();
  const context = {
    document: { body: element('body'), getElementById: byId, createElement: element, createTextNode: textNode, documentElement: element('html'),
      querySelector: key => key.startsWith('meta') ? { content: host ? '' : (key.includes('viewer-token') ? 'test-token' : 'project-a') } : byId(key),
      querySelectorAll: () => modes, addEventListener(type, fn) { listeners.set(type, fn); } },
    navigator: { clipboard: { writeText: text => copied.push(text) } },
    AbortController, TextDecoder, Blob, URL,
    window: {__MTG_HOST__:host, addEventListener(type, fn) { listeners.set(type, fn); }, matchMedia:()=>({matches:false,addEventListener(){}})}, location: { search, origin:'http://viewer', href:'http://viewer/' }, URLSearchParams,
    MutationObserver: class { observe() {} }, getComputedStyle: () => ({ color: 'rgb(7, 7, 8)' }),
    IntersectionObserver: class {
      constructor(fn) { onIntersection = fn; }
      observe(node) { observed.add(node); }
      disconnect() { observed.clear(); }
    },
    setTimeout() {}, clearTimeout() {}, ...timers,
    fetch: async (url, init) => {
      const { pathname, searchParams } = new URL(url, 'http://viewer');
      requests.push({ pathname, query: Object.fromEntries(searchParams), init });
      if (responseStatus === 409) return {ok:false,status:409,json:()=>({error:'项目冲突'})};
      if (pathname === '/api/health') return health(searchParams);
      if (pathname === '/api/events') return events(init);
      if (pathname === '/api/image') return getImage(searchParams);
      if (pathname === '/api/card' && cardResponse) return cardResponse(searchParams.get('name'), searchParams);
      searchParams.set('conversationId', conversationId);
      if (pathname === '/api/conversation-cards' && mentionsResponse) return mentionsResponse();
      const data = pathname === '/api/mentions/extract' ? extract(JSON.parse(init.body)) :
        pathname === '/api/stock' ? vault : pathname === '/api/rulings' ? await getRulings(searchParams.get('id')) :
        pathname === '/api/card' ? { card: getCard(searchParams.get('name')), vault } :
        pathname === '/api/conversation-cards' ? await getMentions(searchParams) : assert.fail(pathname);
      return { ok: true, json: () => data };
    },
  };
  runInNewContext(asset('mana_symbols.js'), context);
  if (keywords) runInNewContext(asset('keyword_tooltips.js'), context);
  runInNewContext(asset('card_detail.js'), context);
  runInNewContext(asset('viewer_connection.js'), context);
  if (singleton || openWindow) {
    context.window.top = context.window;
    context.window.open = openWindow;
    runInNewContext(asset('viewer_singleton.js'), context);
    if (singleton) context.window.MTGViewerSingleton.createController = options => ({
      eventQuery: () => ({}), receive: () => false, ...singleton(options),
    });
  }
  runInNewContext(app, context);
  if (!skipSelect) {
    await context.selectCard(card?.faces[0].name || 'Vault card');
    assert.equal(byId('status').textContent, '');
  }
  return {
    body: context.document.body, location: context.location, title: context.document.title, copied, extract: context.window.MTGManaSymbols.extractText, byId, requests, modes, scrolls, setSession(id) { conversationId = id; },
    select: context.selectCard, poll: context.poll, choose: context.choose,
    focused: () => context.document.activeElement,
    intersect(isIntersecting = true) { onIntersection([...observed].map(target => ({ target, isIntersecting }))); },
    dispatch(type, event = {}) { return listeners.get(type)(event); },
    setHidden(hidden) { context.document.hidden = hidden; listeners.get('visibilitychange')(); },
    keydown(key, overrides = {}) {
      const event = { key, target: { closest: () => null }, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; }, ...overrides };
      listeners.get('keydown')(event);
      return event;
    },
    toggle(open) { box.open = open; return box.ontoggle(); },
    flip: byId('flip').onclick,
    english: modes[1].onclick,
    subtitle: () => byId('subtitle').textContent,
    rules: () => byId('rule-text').children.filter(n => n.tag === 'p').map(context.window.MTGManaSymbols.extractText),
  };
}

test('独立双面图可翻转，地面隐藏费用，返回正面恢复费用', async () => {
  const ui = await viewer(balaGed, { mana_cost: '{2}{G}' });
  assert.equal(ui.byId('flip').hidden, false);
  assert.equal(ui.subtitle(), 'Bala Ged Recovery');
  assert.equal(ui.extract(ui.byId('mana')), '{2}{G}');
  assert.equal(ui.byId('mana').hidden, false);
  ui.flip();
  assert.equal(ui.subtitle(), 'Bala Ged Sanctuary');
  assert.equal(ui.extract(ui.byId('mana')), '');
  assert.equal(ui.byId('mana').hidden, true);
  ui.flip();
  assert.equal(ui.extract(ui.byId('mana')), '{2}{G}');
  assert.equal(ui.byId('mana').hidden, false);
});

test('单面牌依次从牌面、整张牌和牌册取费用，牌册也能单独显示', async () => {
  const vault = { mana_cost: '{3}' };
  for (const [faceCost, cardCost, expected] of [['{1}', '{2}', '{1}'], ['', '{2}', '{2}'], ['', '', '{3}']]) {
    const ui = await viewer({ faces: [{ name: 'Test', mana_cost: faceCost }], mana_cost: cardCost }, vault);
    assert.equal(ui.subtitle(), 'Test');
    assert.equal(ui.extract(ui.byId('mana')), expected);
    assert.equal(ui.byId('flip').hidden, true);
  }
  const ui = await viewer(null, vault);
  assert.equal(ui.subtitle(), 'Vault card');
  assert.equal(ui.extract(ui.byId('mana')), '{3}');
  assert.equal(ui.byId('flip').hidden, true);
  assert.equal(ui.byId('rulings-box').hidden, true);
});

test('中文 MDFC 两面均隐藏对面提示并保留本面所有规则行', async () => {
  const ui = await viewer(balaGed);
  assert.deepEqual(ui.rules(), [frontRules]);
  ui.flip();
  assert.deepEqual(ui.rules(), [backRules]);
});

test('同一提及行保留完整中英文牌名，缩略图、费用、标识色和状态独立布局', async () => {
  const mentions = [
    { zh_name: '琉晶研究', en_name: 'Rhystic Study', mana_cost:'{2}{U}', color_identity: 'U', in_vault_hint: 'owned', is_game_changer: true },
    { zh_name: '', en_name: 'An English Name' },
  ];
  const ui = await viewer(balaGed, {}, { mentions });
  const [both, english] = ui.byId('mentions').children;
  const [name, info, thumb] = both.children;
  assert.equal(thumb.className, 'mention-thumb');
  assert.equal(thumb.children.length, 0);
  const [cost, ...badges] = info.children;
  assert.equal(ui.extract(cost), '{2}{U}');
  assert.equal(name.className, 'name');
  assert.equal(name.title, '琉晶研究 · Rhystic Study');
  assert.deepEqual(name.children.map(n => [n.tag, n.className, n.textContent]),
    [['span', 'zh', '琉晶研究'], ['span', 'en', 'Rhystic Study']]);
  assert.equal(badges[0].querySelector('img.mana-icon').alt, '{U}');
  assert.deepEqual(badges.map(ui.extract), ['{U}', '已持有', 'GC']);
  assert.deepEqual(english.children[0].children.map(n => n.textContent), ['An English Name']);
  assert.equal(english.children[0].title, 'An English Name');
  assert.match(css, /\.mention\s*\{[^}]*white-space:\s*nowrap/);
  for (const selector of ['.mention .name', '.mention .en']) {
    const styles = css.slice(css.indexOf(selector)).split('}')[0];
    assert.match(styles, /overflow:\s*hidden/);
    assert.match(styles, /text-overflow:\s*ellipsis/);
  }
});

test('提及接口直接从索引解析首面及已有费用，不回传图片源，不额外读取卡牌文件', async () => {
  class CountedStore extends CacheStore {
    reads = 0;
    readCard(name) { this.reads++; return super.readCard(name); }
  }
  const store = new CountedStore(join(tmpdir(), randomUUID()));
  const id = balaGed.id;
  store.register({ card: { id, en_name:'Front // Back' }, images:{ en:['front-source','back-source'] } });
  store.register({ card: { id:randomUUID(), en_name:'No Art' }, images:{ en:[null], zh:[] } });
  store.metaByName.set('invalid', { id:'invalid&face=1', en_name:'Invalid' });
  const rows = ['Front','No Art','Invalid','Unknown'].map(en_name => ({ en_name }));
  const vault = { dictionary:[{ en_name:'Front', in_vault_hint:'owned' }],
    lookups:new Map([['front', { value:{ mana_cost:'{1}{U}' } }]]) };
  const session = { id:'chat', state:{ version:1 }, listMentions:() => rows, getFocus:() => ({ card:'Front', seq:1 }) };
  const { routes } = createApi({ store, vault, session, scryfall:{ scryfallCooldownUntil:Date.now() + 60000 } });
  const get = routes.get('GET /api/conversation-cards');
  const { cards, etag, focus } = get({ sort:'order' });
  assert.deepEqual(cards.map(row => row.image_url), ['/api/image?id=' + id + '&face=0&lang=en',null,null,null]);
  assert.equal(cards[0].mana_cost, '{1}{U}');
  assert.equal(cards[0].in_vault_hint,'owned');
  assert.doesNotMatch(JSON.stringify(cards), /front-source|back-source|invalid&face/);
  assert.equal(Object.hasOwn(rows[0], 'image_url'), false);
  assert.deepEqual(get({ sort:'order', etag }), { conversationId:'chat', etag, focus, unchanged:true });
  await nextRender();
  assert.equal(store.reads, 0);
});

test('提及缩略图仅在可见时走同源首面接口，保留项目和令牌，休眠释放资源', async () => {
  const src = '/api/image?id=' + balaGed.id + '&face=0&lang=en';
  const mentions = [src, 'https://other.invalid' + src, src.replace('/image', '/card'), src.replace('face=0','face=1'), null]
    .map((image_url, i) => ({ en_name:'Card ' + i, image_url }));
  const ui = await viewer(null, {}, { skipSelect:true, mentions, getCard:namedCard, getImage:() => new Response('bytes') });
  await nextRender();
  const reads = () => ui.requests.filter(r => r.pathname === '/api/image');
  const thumbs = ui.byId('mentions').children.map(row => row.querySelector('.mention-thumb'));
  assert.equal(reads().length, 0);
  ui.intersect();
  await nextRender();
  assert.equal(reads().length, 1);
  assert.deepEqual(reads()[0].query, { id:balaGed.id, face:'0', lang:'en', project:'project-a' });
  assert.equal(reads()[0].init.headers['X-Viewer-Token'], 'test-token');
  assert.match(thumbs[0].querySelector('img').src, /^blob:/);
  assert.ok(thumbs.slice(1).every(thumb => !thumb.children.length));
  await ui.byId('next').onclick();
  ui.intersect();
  assert.equal(reads().length, 1);
  ui.dispatch('pagehide');
  assert.equal(reads()[0].init.signal.aborted, true);
  assert.equal(thumbs[0].children.length, 0);
  ui.intersect();
  assert.equal(reads().length, 1);
});

test('宿主单独传输缩略图，晚到或找不到图片均保留可选的占位行', async () => {
  const pending = deferred();
  const images = [];
  const mentions = [{ en_name:'Front', image_url:'/api/image?id=' + balaGed.id + '&face=0&lang=en' }];
  const host = { imageFetch(path, init) {
    images.push({path, init});
    return images.length === 1 ? pending.promise : new Response(null, { status:404 });
  } };
  const ui = await viewer(null, {}, { skipSelect:true, mentions, host, getCard:namedCard });
  await nextRender();
  const row = ui.byId('mentions').children[0], thumb = row.querySelector('.mention-thumb');
  ui.intersect();
  assert.equal(images[0].path, mentions[0].image_url);
  ui.intersect(false);
  assert.equal(images[0].init.signal.aborted, true);
  pending.resolve({ ok:true, arrayBuffer:async () => Uint8Array.of(1).buffer });
  await nextRender();
  assert.equal(thumb.children.length, 0);
  ui.intersect();
  await nextRender();
  assert.equal(images.length, 2);
  assert.equal(thumb.children.length, 0);
  await row.onclick();
  assert.equal(ui.subtitle(), 'Front');
  assert.equal(ui.byId('zoom').hidden, true);
  assert.equal(row.attributes['aria-pressed'], 'true');
});

test('离线休眠后，同项目恢复且提及 ETag 未变仍能加载缩略图', async () => {
  const mentions = [{ en_name:'First', image_url:'/api/image?id=' + balaGed.id + '&face=0&lang=en' }];
  let online = false;
  const ui = await viewer(null, {}, {
    skipSelect:true, getCard:namedCard,
    getMentions:params => params.get('etag') ? { conversationId:'chat', unchanged:true } :
      { conversationId:'chat', cards:mentions, etag:'v1' },
    getImage() {
      if (!online) throw new TypeError('Failed to fetch');
      return new Response('bytes');
    },
    events:() => new Response(new ReadableStream()),
    health:() => Response.json({ok:true, project_id:'project-a'}),
  });
  await nextRender();
  ui.intersect();
  await nextRender();
  assert.equal(ui.byId('server-offline').hidden, false);
  ui.dispatch('pagehide');
  const before = ui.requests.length;
  online = true;
  ui.dispatch('pageshow');
  ui.intersect();
  await nextRender();
  assert.equal(ui.byId('server-offline').hidden, true);
  assert.deepEqual(ui.requests.slice(before).map(r => r.pathname), ['/api/events','/api/health','/api/conversation-cards']);
  assert.equal(ui.requests.at(-1).query.etag, 'v1');
  ui.intersect();
  await nextRender();
  assert.match(ui.byId('mentions').querySelector('.mention-thumb').querySelector('img').src, /^blob:/);
  ui.dispatch('pagehide');
});

test('空会话可直接进入搜索，手动查牌后隐藏空态入口和无目标的导航按钮', async () => {
  const ui = await viewer(null, {}, { skipSelect:true, getCard:namedCard });
  await nextRender();
  assert.equal(ui.byId('start-search').hidden, false);
  ui.byId('start-search').onclick();
  assert.equal(ui.focused(), ui.byId('search'));
  await ui.select('First');
  assert.equal(ui.byId('start-search').hidden, true);
  assert.equal(ui.byId('previous').hidden, true);
  assert.equal(ui.byId('next').hidden, true);
  assert.equal(ui.byId('zoom').hidden, true);
});

test('规则只显示所选语言，牌面类别行和资料徽章各自独立', async () => {
  const card = { ...balaGed, color_identity: 'UG', is_game_changer: true,
    faces: [{ ...balaGed.faces[0], printed_name: '正面', type_line: 'Sorcery', power: '4', toughness: '4',
      loyalty: '4', printed_text: '中文正文', oracle_text: 'English text' }] };
  assert.doesNotMatch(html, /双语/);
  assert.doesNotMatch(app, /可能已勘误/);
  for (const [status, label] of [['legal', 'EDH 合法'], ['banned', 'EDH 禁牌'], ['restricted', 'Commander · restricted']]) {
    const ui = await viewer({ ...card, commander_legal: status });
    assert.deepEqual(ui.modes.map(b => b.dataset.mode), ['zh', 'en']);
    assert.equal(ui.byId('title').textContent, '正面');
    assert.equal(ui.byId('type-line').textContent, '法术 · Sorcery');
    assert.deepEqual(ui.byId('traits').children.map(ui.extract), ['标识色{U}{G}', '4/4', '忠诚 4', label, 'GC']);
    assert.deepEqual(ui.rules(), ['中文正文']);
    ui.english();
    assert.deepEqual(ui.rules(), ['English text']);
  }
});

const rulingsRequests = ui => ui.requests.filter(r => r.pathname === '/api/rulings').map(r => r.query);
const ruling = { source: 'wotc', published_at: '2023-11-10', comment: 'Official card ruling.' };

test('官方裁定默认折叠，展开时读取，重开复用；只有展开时顶部刷新才更新裁定', async () => {
  assert.doesNotMatch(html.match(/<details\b[^>]*\bid="rulings-box"[^>]*>/)[0], /\bopen\b/);
  const refreshedRulings = deferred();
  let requests = 0;
  const ui = await viewer(balaGed, {}, { getRulings: () => ++requests === 1 ? { rulings: [ruling] } : refreshedRulings.promise });
  const label = ui.byId('rulings-label'), list = ui.byId('rulings-list');
  assert.equal(ui.byId('rulings-box').open, false);
  assert.equal(label.textContent, '展开规则');
  assert.deepEqual(rulingsRequests(ui), []);
  const pending = ui.toggle(true);
  assert.equal(label.textContent, '收起规则');
  assert.equal(list.children[0].textContent, '正在加载并翻译官方规则裁定…');
  await pending;
  assert.equal(label.textContent, '收起规则 (1)');
  const [item] = list.children;
  assert.equal(item.className, 'ruling-item');
  assert.deepEqual(item.children.map(n => [n.tag, n.className, n.textContent]),
    [['p', 'ruling-comment', ruling.comment], ['time', 'ruling-date', '(2023-11-10)']]);
  assert.equal(item.children[1].dateTime, ruling.published_at);
  ui.toggle(false);
  assert.equal(label.textContent, '展开规则 (1)');
  const button = ui.byId('refresh');
  await button.onclick();
  await ui.toggle(true);
  assert.equal(rulingsRequests(ui).length, 1);
  const beforeRefresh = ui.requests.length;
  const refresh = button.onclick();
  assert.equal(button.disabled, true);
  const beforeRepeat = ui.requests.length;
  button.onclick();
  assert.equal(ui.requests.length, beforeRepeat);
  refreshedRulings.resolve({ rulings: [ruling] });
  await refresh;
  assert.equal(button.disabled, false);
  assert.deepEqual(ui.requests.slice(beforeRefresh).filter(r => ['/api/card', '/api/rulings'].includes(r.pathname))
    .map(r => [r.pathname, r.query.refresh]), [
    ['/api/rulings', '1'],
  ]);
  assert.deepEqual(rulingsRequests(ui), ['0', '1'].map(refresh => ({
    id: balaGed.id, name: balaGed.en_name, zhName: '', refresh, project:'project-a',
  })));
  assert.equal(ui.byId('rulings-box').open, true);
  assert.equal(label.textContent, '收起规则 (1)');
});

test('仅刷新裁定失败后恢复顶部刷新按钮', async () => {
  const pending = deferred();
  let calls = 0;
  const ui = await viewer(balaGed, {}, { getRulings: () => ++calls === 1 ? { rulings: [ruling] } : pending.promise });
  await ui.toggle(true);
  const button = ui.byId('refresh');
  const refresh = button.onclick();
  assert.equal(button.disabled, true);
  pending.resolve({ error: '上游错误' });
  await refresh;
  assert.match(ui.byId('rulings-list').children[0].textContent, /上游错误/);
  assert.equal(button.disabled, false);
});

for (const fail of [false, true]) {
  test('卡面刷新' + (fail ? '失败' : '成功') + '后恢复顶部刷新按钮', async () => {
    const pending = deferred();
    const ui = await viewer(balaGed, {}, { cardResponse: (_, params) => params.get('refresh') === '1'
      ? pending.promise : Response.json({ card: balaGed, vault: {} }) });
    const button = ui.byId('refresh');
    const refresh = button.onclick();
    assert.equal(button.disabled, true);
    const beforeRepeat = ui.requests.length;
    button.onclick();
    assert.equal(ui.requests.length, beforeRepeat);
    assert.equal(ui.requests.filter(r => r.pathname === '/api/card' && r.query.refresh === '1').length, 1);
    assert.deepEqual(rulingsRequests(ui), []);
    pending.resolve(fail ? Response.json({ error: '上游错误' }, { status: 503 })
      : Response.json({ card: balaGed, vault: {} }));
    await refresh;
    if (fail) assert.match(ui.byId('status').textContent, /上游错误/);
    else assert.equal(ui.byId('status').textContent, '');
    assert.equal(button.disabled, false);
  });
}

for (const openRulings of [false, true]) {
  test((openRulings ? '裁定' : '卡面') + '刷新期间重选同牌，按钮保持禁用且不重复发请求', async () => {
    const pending = deferred();
    const name = balaGed.faces[0].name;
    const cardResponse = () => Response.json({ card: balaGed, vault: {} });
    const rulingsResponse = { rulings: [ruling] };
    let rulingsCalls = 0;
    const ui = await viewer(balaGed, {}, {
      cardResponse: (_, params) => params.get('refresh') === '1' ? pending.promise : cardResponse(),
      getRulings: () => ++rulingsCalls === 1 ? rulingsResponse : pending.promise,
    });
    if (openRulings) await ui.toggle(true);
    const button = ui.byId('refresh');
    const refreshing = button.onclick();
    assert.equal(button.disabled, true);

    const reselecting = ui.select(name);
    assert.equal(button.disabled, true);
    await reselecting;
    assert.equal(button.disabled, true);
    const beforeRepeat = ui.requests.length;
    button.onclick();
    assert.equal(ui.requests.length, beforeRepeat);

    pending.resolve(openRulings ? rulingsResponse : cardResponse());
    await refreshing;
    assert.equal(button.disabled, false);
  });
}

test('卡面刷新中切到别牌可刷新，切回原牌时仍禁用', async () => {
  const pending = deferred();
  const name = balaGed.faces[0].name;
  const cardResponse = name => Response.json({ card: name === 'Other' ? namedCard(name) : balaGed, vault: {} });
  const ui = await viewer(balaGed, {}, {
    cardResponse: (name, params) => params.get('refresh') === '1' ? pending.promise : cardResponse(name),
  });
  const button = ui.byId('refresh');
  const refreshing = button.onclick();
  assert.equal(button.disabled, true);
  await ui.select('Other');
  assert.equal(button.disabled, false);

  const selectingA = ui.select(name);
  assert.equal(button.disabled, true);
  await selectingA;
  assert.equal(button.disabled, true);
  const beforeRepeat = ui.requests.length;
  button.onclick();
  assert.equal(ui.requests.length, beforeRepeat);
  pending.resolve(cardResponse(name));
  await refreshing;
  assert.equal(button.disabled, false);
});

test('同时刷新两张牌，切回原牌后分别等待各自完成', async () => {
  const name = balaGed.faces[0].name;
  const first = deferred(), second = deferred();
  const response = name => Response.json({ card: name === 'Other' ? namedCard(name) : balaGed, vault: {} });
  const ui = await viewer(balaGed, {}, {
    cardResponse(name, params) {
      if (params.get('refresh') === '1') return (name === 'Other' ? second : first).promise;
      return response(name);
    },
  });
  const button = ui.byId('refresh');
  const refreshingA = button.onclick();
  await ui.select('Other');
  const refreshingB = button.onclick();
  assert.equal(button.disabled, true);

  await ui.select(name);
  assert.equal(button.disabled, true);
  const beforeRepeat = ui.requests.length;
  button.onclick();
  assert.equal(ui.requests.length, beforeRepeat);

  first.resolve(response(name));
  await refreshingA;
  assert.equal(button.disabled, false);
  await ui.select('Other');
  assert.equal(button.disabled, true);
  second.resolve(response('Other'));
  await refreshingB;
  assert.equal(button.disabled, false);
  assert.deepEqual(ui.requests.filter(r => r.pathname === '/api/card' && r.query.refresh === '1')
    .map(r => r.query.name), [name, 'Other']);
});

for (const openRulings of [false, true]) {
  test('切牌后可刷新当前牌，旧牌' + (openRulings ? '裁定' : '卡面') + '刷新结束不影响当前按钮', async () => {
    const first = deferred(), second = deferred();
    const response = name => Response.json({ card: name === 'Other' ? namedCard(name) : balaGed, vault: {} });
    let rulingsCalls = 0;
    const ui = await viewer(balaGed, {}, {
      cardResponse(name, params) {
        if (params.get('refresh') === '1') return (name === 'Other' ? second : first).promise;
        return response(name);
      },
      getRulings: () => ++rulingsCalls === 1 ? { rulings: [ruling] } : first.promise,
    });
    if (openRulings) await ui.toggle(true);
    const button = ui.byId('refresh');
    const refreshingA = button.onclick();
    assert.equal(button.disabled, true);
    const selectingB = ui.select('Other');
    assert.equal(button.disabled, false);
    await selectingB;
    assert.equal(ui.subtitle(), 'Other');
    const refreshingB = button.onclick();
    assert.equal(button.disabled, true);
    assert.equal(ui.requests.filter(r => r.pathname === '/api/card' &&
      r.query.name === 'Other' && r.query.refresh === '1').length, 1);

    first.resolve(openRulings ? { rulings: [ruling] } : response('Bala Ged Recovery'));
    await refreshingA;
    assert.equal(button.disabled, true);
    assert.equal(ui.subtitle(), 'Other');
    second.resolve(response('Other'));
    await refreshingB;
    assert.equal(button.disabled, false);
    assert.equal(ui.subtitle(), 'Other');
  });
}

for (const reset of ['重新绑定会话', '挂起面板']) {
  test(reset + '时恢复在途卡面刷新的顶部按钮', async () => {
    const pending = deferred();
    const response = () => Response.json({ card: balaGed, vault: {} });
    const ui = await viewer(balaGed, {}, { conversationId: 'session-a',
      cardResponse: (_, params) => params.get('refresh') === '1' ? pending.promise : response() });
    await ui.poll();
    const button = ui.byId('refresh');
    const refresh = button.onclick();
    assert.equal(button.disabled, true);
    if (reset === '重新绑定会话') {
      ui.setSession('session-b');
      await ui.poll();
    } else {
      ui.dispatch('pagehide');
    }
    assert.equal(button.disabled, false);
    pending.resolve(response());
    await refresh;
    assert.equal(button.disabled, false);
  });
}

test('切牌清空裁定、折叠面板并忽略旧牌晚到的响应', async () => {
  const other = { ...balaGed, id: '00000000-1234-5678-abcd-000000000002' };
  const pending = deferred();
  const ui = await viewer(balaGed, {}, { getCard: name => name === 'Other' ? other : balaGed,
    getRulings: id => id === balaGed.id ? pending.promise : { rulings: [] } });
  const old = ui.toggle(true);
  await ui.select('Other');
  assert.equal(ui.byId('rulings-box').open, false);
  assert.equal(ui.byId('rulings-label').textContent, '展开规则');
  assert.deepEqual(ui.byId('rulings-list').children, []);
  await ui.toggle(true);
  pending.resolve({ rulings: [ruling] });
  await old;
  assert.deepEqual(rulingsRequests(ui).map(q => q.id), [balaGed.id, other.id]);
  assert.equal(ui.byId('rulings-label').textContent, '收起规则 (0)');
  assert.equal(ui.byId('rulings-list').children[0].textContent, '此牌暂无官方规则裁定。');
  await ui.select('Bala Ged Recovery');
  assert.deepEqual(ui.byId('rulings-list').children, []);
  assert.equal(ui.byId('rulings-label').textContent, '展开规则');
});

test('网络错误和接口错误均可重试，成功后保留空列表结果', async () => {
  for (const fail of [() => { throw Error('offline'); }, () => ({ rulings: [], error: 'upstream' })]) {
    let attempts = 0;
    const ui = await viewer(balaGed, {}, { getRulings: () => ++attempts === 1 ? fail() : { rulings: [] } });
    await ui.toggle(true);
    const status = ui.byId('rulings-list').children[0];
    assert.match(status.textContent, /加载失败/);
    assert.equal(status.children[0].textContent, '重试');
    await status.children[0].onclick();
    assert.equal(ui.byId('rulings-list').children[0].textContent, '此牌暂无官方规则裁定。');
    ui.toggle(false);
    await ui.toggle(true);
    assert.equal(attempts, 2);
    assert.equal(rulingsRequests(ui)[1].refresh, '1');
  }
});

test('对面类别可匹配完整类别行或副类别分隔符前的类别', async () => {
  for (const [type, label] of [['地～树林', '地'], ['地 — 树林', '地'], ['地～树林', '地～树林']]) {
    const card = structuredClone(balaGed);
    card.faces[1].printed_type_line = type;
    card.faces[0].printed_text = frontRules + '\n' + label + '\n{T}：加{G}。';
    assert.deepEqual((await viewer(card)).rules(), [frontRules]);
  }
});

test('保留非 MDFC、英文 Oracle 和不符合对面提示格式的中文规则', async () => {
  const card = structuredClone(balaGed);
  const raw = card.faces[0].printed_text;
  assert.deepEqual((await viewer({ ...card, layout: 'transform' })).rules(), [raw]);
  card.faces[0].oracle_text = raw;
  const ui = await viewer(card);
  ui.english();
  assert.deepEqual(ui.rules(), [raw]);
  for (const suffix of ['地\n抓一张牌。', '法术\n{T}：加{G}。', '地\n{1}', '地\n{T}：加{G}。\n抓一张牌。']) {
    const text = frontRules + '\n' + suffix;
    card.faces[0].printed_text = text;
    assert.deepEqual((await viewer(card)).rules(), [text]);
  }
});

const noticeText = node => {
  assert.equal(node.className, 'ai-notice');
  return node.children[0].textContent;
};
const nextRender = () => new Promise(resolve => setImmediate(resolve));
const conversationMentions = [
  { en_name: 'Sol Ring', last_step: 1, last_order: 0 },
  { en_name: 'Counterspell', last_step: 2, last_order: 1 },
  { en_name: 'Brainstorm', last_step: 2, last_order: 0 },
];
const namedCard = name => ({ en_name: name, faces: [{ name }] });
const cardRequests = ui => ui.requests.filter(r => r.pathname === '/api/card').map(r => r.query.name);

test('提及工具默认收起，提及行常驻在折叠区外，脚本没有自动展开赋值', () => {
  assert.doesNotMatch(html.match(/<details\b[^>]*\bid="conversation"[^>]*>/)[0], /\bopen\b/);
  assert.doesNotMatch(app, /\$\('conversation'\)\.open\s*=\s*true/);
  assert.match(html, /id="conversation"[\s\S]*id="owned"[\s\S]*<\/details>\s*<div id="mentions"/);
});

test('紧凑提及行键盘左右切牌保留焦点，按钮遵守筛选并复用首面费用', async () => {
  const mentions = [
    { en_name:'First', in_vault_hint:'owned', last_step:2 },
    { en_name:'Second', in_vault_hint:'none', last_step:1 },
    { en_name:'Third', in_vault_hint:'owned', last_step:0 },
  ];
  const ui = await viewer(null, {}, { skipSelect:true, mentions, getCard:name => ({
    en_name:name, faces:[{ name, mana_cost:'{1}{U}' }, { name:'Back', mana_cost:'{2}' }], separate_images:true,
  }) });
  await nextRender();
  const rows = ui.byId('mentions').children;
  assert.equal(ui.byId('conversation').open, false);
  assert.equal(ui.byId('previous').hidden, false);
  assert.equal(ui.keydown('ArrowLeft').defaultPrevented, false);
  const target = { closest:selector => selector === '.mention' ? rows[0] : null };
  for (const [key, index] of [['ArrowLeft',2],['ArrowRight',0],['ArrowDown',1],['ArrowUp',0]]) {
    assert.equal(ui.keydown(key, {target}).defaultPrevented, true);
    await nextRender();
    assert.equal(ui.focused(), rows[index]);
    assert.equal(ui.subtitle(), mentions[index].en_name);
    assert.deepEqual(rows.filter(row => row.attributes['aria-pressed'] === 'true'), [rows[index]]);
    assert.equal(ui.extract(rows[index].querySelector('.mention-cost')), '{1}{U}');
  }
  ui.flip();
  assert.equal(ui.extract(ui.byId('mana')), '{2}');
  assert.equal(ui.extract(rows[0].querySelector('.mention-cost')), '{1}{U}');
  ui.byId('owned').checked = true;
  ui.byId('owned').onchange();
  await ui.byId('next').onclick();
  assert.equal(ui.subtitle(), 'Third');
  await ui.byId('previous').onclick();
  assert.equal(ui.subtitle(), 'First');
  assert.equal(ui.byId('conversation').open, false);
  assert.equal(ui.keydown('/').defaultPrevented, true);
  assert.equal(ui.focused(), ui.byId('search'));
});

test('收起时轮询仍更新计数、列表和最新提及牌的详情', async () => {
  const mentions = conversationMentions.slice(0, 1);
  const ui = await viewer(null, {}, { skipSelect: true, mentions, getCard: namedCard });
  await nextRender();
  function checkLatest(name) {
    assert.equal(ui.byId('conversation').open, false);
    assert.equal(ui.byId('count').textContent, String(mentions.length));
    assert.equal(ui.byId('mentions').children.length, mentions.length);
    assert.equal(ui.byId('detail').hidden, false);
    assert.equal(ui.subtitle(), name);
    assert.equal(cardRequests(ui).at(-1), name);
  }
  checkLatest('Sol Ring');
  mentions.push(...conversationMentions.slice(1));
  await ui.poll();
  await nextRender();
  checkLatest('Counterspell');
});

test('从页面或宿主的牌名链接启动时直接展示目标牌且列表保持收起', async () => {
  for (const search of ['?card=Rhystic%20Study', '?project=project-a&card=Rhystic%20Study']) {
    const ui = await viewer(null, {}, { search, skipSelect: true,
      mentions: conversationMentions, getCard: namedCard });
    await nextRender();
    assert.deepEqual(cardRequests(ui), ['Rhystic Study'], search);
    assert.equal(ui.byId('detail').hidden, false, search);
    assert.equal(ui.subtitle(), 'Rhystic Study', search);
    assert.equal(ui.byId('mentions').children.length, conversationMentions.length, search);
    assert.equal(ui.byId('conversation').open, false, search);
  }
});

test('选牌、搜索、刷新、排序、筛选、恢复可见及读取失败均保持收起', async () => {
  let offline = false;
  const ui = await viewer(null, {}, { skipSelect: true, getCard: namedCard, conversationId: 'conv-a',
    getMentions(params) {
      if (offline) throw Error('offline');
      return { cards: conversationMentions, conversationId: params.get('conversationId'), etag: 'v1' };
    } });
  await nextRender();
  const conversation = ui.byId('conversation');
  await ui.select('Sol Ring');
  assert.equal(conversation.open, false);
  ui.choose('Rhystic Study');
  await nextRender();
  assert.equal(ui.subtitle(), 'Rhystic Study');
  assert.equal(conversation.open, false);
  for (const id of ['refresh', 'stock']) {
    await ui.byId(id).onclick();
    await nextRender();
    assert.equal(conversation.open, false, id);
  }
  ui.byId('sort').value = 'order';
  await ui.byId('sort').onchange();
  assert.equal(conversation.open, false);
  ui.byId('owned').checked = true;
  ui.byId('owned').onchange();
  assert.equal(ui.byId('mentions').children.length, 0);
  assert.equal(conversation.open, false);
  await ui.dispatch('visibilitychange');
  assert.equal(conversation.open, false);
  offline = true;
  ui.dispatch('visibilitychange');
  await nextRender();
  assert.match(ui.byId('list-status').textContent, /读取对话失败/);
  assert.equal(conversation.open, false);
});

test('手动展开后首个会话 ID 和同会话操作保留展开，切换会话收起并清空详情', async () => {
  const ui = await viewer(null, {}, { skipSelect: true, getCard: namedCard,
    getMentions(params) {
      const id = params.get('conversationId');
      return { cards: id === 'conv-a' ? conversationMentions : [], conversationId: id, etag: 'v1' };
    } });
  await nextRender();
  const conversation = ui.byId('conversation');
  conversation.open = true;
  ui.setSession('conv-a');
  await ui.poll();
  await nextRender();
  assert.equal(conversation.open, true);
  await ui.poll();
  assert.equal(conversation.open, true);
  await ui.byId('mentions').children[0].onclick();
  assert.equal(ui.subtitle(), 'Sol Ring');
  assert.equal(ui.byId('detail').hidden, false);
  assert.equal(conversation.open, true);
  await ui.byId('refresh').onclick();
  await nextRender();
  assert.equal(conversation.open, true);
  ui.byId('sort').value = 'order';
  await ui.byId('sort').onchange();
  assert.equal(conversation.open, true);
  ui.byId('owned').checked = true;
  ui.byId('owned').onchange();
  assert.equal(conversation.open, true);
  ui.setSession('conv-b');
  await ui.poll();
  assert.equal(conversation.open, false);
  assert.equal(ui.byId('detail').hidden, true);
});

test('上下键只在提及列表展开且有可见牌时拦截、切牌并滚动到对应行', async () => {
  const ui = await viewer(null, {}, { skipSelect: true, mentions: conversationMentions, getCard: namedCard });
  await nextRender();
  const conversation = ui.byId('conversation');
  assert.deepEqual(cardRequests(ui), ['Counterspell']);
  for (const key of ['ArrowDown', 'ArrowUp']) {
    ui.scrolls.length = 0;
    const event = ui.keydown(key);
    await nextRender();
    assert.equal(event.defaultPrevented, false);
    assert.deepEqual(cardRequests(ui), ['Counterspell']);
    assert.equal(ui.scrolls.length, 0);
    assert.equal(conversation.open, false);
  }
  conversation.open = true;
  for (const [key, name] of [['ArrowDown', 'Brainstorm'], ['ArrowUp', 'Counterspell']]) {
    ui.scrolls.length = 0;
    const event = ui.keydown(key);
    await nextRender();
    assert.equal(event.defaultPrevented, true);
    assert.equal(ui.subtitle(), name);
    assert.equal(cardRequests(ui).at(-1), name);
    assert.ok(ui.scrolls.length > 0);
    assert.equal(ui.scrolls[0].children[0].title, name);
  }
  ui.byId('owned').checked = true;
  ui.byId('owned').onchange();
  assert.equal(ui.byId('mentions').children.length, 0);
  const before = cardRequests(ui);
  ui.scrolls.length = 0;
  assert.equal(ui.keydown('ArrowDown').defaultPrevented, false);
  await nextRender();
  assert.equal(ui.scrolls.length, 0);
  assert.deepEqual(cardRequests(ui), before);
  assert.equal(conversation.open, true);
});

const ruleRequests = ui => ui.requests.filter(r => r.pathname === '/api/translate-rules').map(r => r.query);

test('裁定失败保留英文与日期；重试后置顶译文提示，本地来回切换，切牌复位', async () => {
  const other = { ...balaGed, id: '00000000-1234-5678-abcd-000000000002', en_name: 'Other' };
  const translated = { ...ruling, comment_zh: '此为裁定。', ai_translated: true };
  let calls = 0;
  const ui = await viewer(balaGed, { zh_name: '牌册中文名' }, {
    getCard: name => name === 'Other' ? other : balaGed,
    getRulings: () => ++calls === 1 ? { rulings: [ruling], translated: false, translation_error: 'offline' } :
      { rulings: [translated], translated: true, translation_error: '' },
  });
  await ui.toggle(true);
  const list = ui.byId('rulings-list');
  const notice = () => noticeText(list.children[0]);
  const action = () => list.children[0].children[1];
  const body = () => list.children[1].children.map(n => n.textContent);
  assert.equal(notice(), '原文无中文，AI 翻译暂不可用（显示英文原文）');
  assert.deepEqual(body(), [ruling.comment, '(' + ruling.published_at + ')']);
  assert.equal(action().textContent, '重试翻译');
  await action().onclick();
  assert.equal(notice(), '原文无中文，AI 翻译');
  assert.equal(action().textContent, '查看英文原文');
  assert.deepEqual(body(), [translated.comment_zh, '(' + ruling.published_at + ')']);
  action().onclick();
  assert.equal(notice(), '原文无中文，当前显示英文原文');
  assert.equal(action().textContent, '查看中文翻译');
  assert.equal(body()[0], ruling.comment);
  action().onclick();
  assert.equal(body()[0], translated.comment_zh);
  action().onclick();
  assert.equal(calls, 2);
  assert.deepEqual(rulingsRequests(ui)[1], { id: balaGed.id, name: balaGed.en_name, zhName: '牌册中文名', refresh: '1', project:'project-a' });
  await ui.select('Other');
  await ui.toggle(true);
  assert.equal(notice(), '原文无中文，AI 翻译');
  assert.equal(body()[0], translated.comment_zh);
});

test('无官方中文规则时直接显示英文 Oracle，禁用中文且不发起翻译请求', async () => {
  const raw = 'Draw a card.';
  for (const [has_zh_print, printed_text] of [[false, ''], [true, ''], [true, 'English printing']]) {
    const name = 'Deadpool, Trading Card';
    const card = { id: balaGed.id, en_name: name, has_zh_print, faces: [{ name, oracle_text: raw, printed_text }] };
    const ui = await viewer(card);
    assert.deepEqual(ui.rules(), [raw]);
    assert.deepEqual(ui.byId('rule-text').children.map(n => n.textContent), ['英文 Oracle', raw]);
    assert.equal(ui.modes[0].disabled, true);
    assert.deepEqual(ui.modes.map(b => b.attributes['aria-pressed']), ['false', 'true']);
    assert.deepEqual(ruleRequests(ui), []);
    assert.deepEqual(rulingsRequests(ui), []);
  }
});

test('混合双面牌逐面回退英文，可翻面、切英文或切回中文', async () => {
  const mixed = structuredClone(balaGed);
  const front = 'Return target card from your graveyard to your hand.';
  const back = '{T}: Add {G}.';
  mixed.faces[0].oracle_text = front;
  mixed.faces[1].printed_text = 'English printing';
  mixed.faces[1].oracle_text = back;
  for (const separate of [true, false]) {
    mixed.separate_images = separate;
    const ui = await viewer(mixed);
    const box = ui.byId('rule-text');
    function check(texts, labels) {
      assert.deepEqual(ui.rules(), texts);
      assert.deepEqual(box.children.filter(n => ['h3', 'small'].includes(n.tag)).map(n => n.textContent), labels);
      assert.ok(box.children.every(n => n.className !== 'ai-notice'));
    }
    assert.equal(ui.modes[0].disabled, false);
    assert.equal(ui.modes[0].attributes['aria-pressed'], 'true');
    check(separate ? [frontRules] : [frontRules, back], separate ? ['中文印刷文字'] : ['中文印刷文字', '英文 Oracle']);
    if (separate) {
      ui.flip();
      check([back], ['英文 Oracle']);
    }
    ui.english();
    check(separate ? [back] : [front, back], ['英文 Oracle']);
    if (separate) {
      ui.flip();
      check([front], ['英文 Oracle']);
    }
    ui.modes[0].onclick();
    assert.deepEqual(ui.rules(), separate ? [frontRules] : [frontRules, back]);
    assert.deepEqual(ruleRequests(ui), []);
    assert.deepEqual(rulingsRequests(ui), []);
  }
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

test('粘贴提牌静默更新计数且全部请求带项目与令牌', async () => {
  const mentions = [];
  let stream;
  const ui = await viewer(null, {}, {skipSelect:true, mentions,
    events: () => new Response(new ReadableStream({ start(c) { stream = c; } })),
    extract({text}) {
      assert.equal(text,'Sol Ring');
      mentions.push(conversationMentions[0]);
      stream.enqueue(new TextEncoder().encode('event: mentions_changed\ndata: {"version":1}\n\n'));
      return {cards:mentions};
  }});
  await nextRender();
  ui.byId('paste-text').value = 'Sol Ring';
  await ui.byId('extract').onclick();
  assert.equal(ui.byId('count').textContent, '1');
  assert.equal(ui.byId('conversation').open, false);
  assert.deepEqual(cardRequests(ui), []);
  assert.equal(ui.requests.find(r=>r.pathname.endsWith('/extract')).init.method, 'POST');
  assert.ok(ui.requests.every(r=>r.query.project === 'project-a' && r.init.headers['X-Viewer-Token'] === 'test-token'));
});
test('侧边栏显示未持有徽章与槽位备注', async () => {
  const vault = {found:true,owned:false,own_deck_cards:[{deck_id:'01',qty:1,physical_status:'unowned',collector_number:'CMM 123',note:'待购'}],
    friend_deck_cards:[],binder_items:[],idle_proxies:[],in_transit_items:[],precon_maybe_items:[]};
  const ui = await viewer(balaGed,vault);
  const row = ui.byId('assets').children[0].children[1];
  assert.match(row.children.map(n => n.textContent).join(''),/待购/);
  assert.doesNotMatch(row.children.map(n => n.textContent).join(''),/CMM 123/);
  assert.equal(row.children.at(-1).textContent,'未持有');
  assert.equal(row.children.at(-1).className,'badge unowned');
  assert.equal(ui.byId('ownership').children.length,0);
  assert.match(css,/\.badge\.unowned\s*\{[^}]*var\(--dv-muted\)[^}]*dashed/);
});

test('未建册显示本地建册引导，项目冲突显示顶部提示', async () => {
  const ui = await viewer(balaGed, {vault_initialized:false});
  assert.match(ui.byId('assets').children[0].textContent, /\/mtg-init.*刷新库存/);
  const conflict = await viewer(null, {}, {responseStatus:409,skipSelect:true});
  await nextRender();
  assert.equal(conflict.byId('conflict').hidden, false);
  assert.match(html, /id="conflict"[^>]*>该链接属于另一项目，请在当前对话重新打开/);
});

test('固定面板优先显示焦点；推送、轮询及手动选牌按序号仲裁', async () => {
  let focus = { card: 'Sol Ring', seq: 7 };
  let stream;
  const ui = await viewer(null, {}, { skipSelect: true, getCard: namedCard,
    getMentions: () => ({ cards: conversationMentions, focus, etag: String(focus.seq), conversationId: 'a' }),
    events: () => ({ ok: true, body: new ReadableStream({ start(c) { stream = c; } }) }),
  });
  await nextRender();
  assert.equal(ui.subtitle(), 'Sol Ring');
  const event = ui.requests.find(r => r.pathname === '/api/events');
  assert.deepEqual(event.query, { project: 'project-a' });
  assert.equal(event.init.headers['X-Viewer-Token'], 'test-token');
  const send = async (...chunks) => {
    chunks.forEach(chunk => stream.enqueue(new TextEncoder().encode(chunk)));
    await nextRender();
  };
  await send(': ping\n\nevent: fo', 'cus\ndata: {"card":"Brainstorm","seq":8}\n', '\n');
  assert.equal(ui.subtitle(), 'Brainstorm');
  assert.equal(ui.byId('conversation').open, false);
  ui.choose('Opt');
  await nextRender();
  focus = { card: 'Brainstorm', seq: 8 };
  await ui.poll();
  await send('event: focus\ndata: {"card":"Sol Ring","seq":7}\n\n');
  assert.equal(ui.subtitle(), 'Opt');
  ui.byId('conversation').open = true;
  stream.close();
  focus = { card: 'Counterspell', seq: 9 };
  await ui.poll();
  await nextRender();
  assert.equal(ui.subtitle(), 'Counterspell');
  assert.equal(ui.byId('conversation').open, true);
  assert.deepEqual(cardRequests(ui), ['Sol Ring', 'Brainstorm', 'Opt', 'Counterspell']);
  ui.dispatch('pagehide');
});

test('单牌直达链接忽略首屏已有焦点，后续新焦点照常切换', async () => {
  let seq = 5;
  const ui = await viewer(null, {}, { skipSelect: true, getCard: namedCard, search: '?card=Opt',
    getMentions: () => ({ cards: [], focus: { card: 'Brainstorm', seq }, conversationId: 'a', etag: String(seq) }),
  });
  await nextRender();
  assert.equal(ui.subtitle(), 'Opt');
  seq++;
  await ui.poll();
  await nextRender();
  assert.equal(ui.subtitle(), 'Brainstorm');
  assert.equal(ui.byId('conversation').open, false);
});

test('单牌直达链接在 SSE 快照先于轮询到达时保持目标牌，后续新焦点照常切换', async () => {
  let stream;
  const pendingPoll = deferred();
  let releasePoll = false;
  const ui = await viewer(null, {}, { skipSelect: true, getCard: namedCard, search: '?card=CardB',
    getMentions: () => (releasePoll ? { cards: [], focus: { card: 'CardA', seq: 1 }, conversationId: 'a', etag: '1' } : pendingPoll.promise),
    events: () => ({ ok: true, body: new ReadableStream({ start(c) { stream = c; } }) }),
  });
  await nextRender();
  assert.equal(ui.subtitle(), 'CardB');
  const send = async chunk => { stream.enqueue(new TextEncoder().encode(chunk)); await nextRender(); await nextRender(); };
  await send('event: snapshot\ndata: {"focus":{"card":"CardA","seq":1},"mentions_version":1}\n\n');
  assert.equal(ui.subtitle(), 'CardB');
  await send('event: focus\ndata: {"card":"CardA","seq":1}\n\n');
  assert.equal(ui.subtitle(), 'CardB');
  assert.deepEqual(cardRequests(ui), ['CardB']);
  releasePoll = true;
  pendingPoll.resolve({ cards: [], focus: { card: 'CardA', seq: 1 }, conversationId: 'a', etag: '1' });
  await nextRender();
  await nextRender();
  assert.equal(ui.subtitle(), 'CardB');
  assert.deepEqual(cardRequests(ui), ['CardB']);
  await send('event: focus\ndata: {"card":"CardC","seq":2}\n\n');
  assert.equal(ui.subtitle(), 'CardC');
  assert.deepEqual(cardRequests(ui), ['CardB', 'CardC']);
  ui.dispatch('pagehide');
});

test('无效 card 参数与单页接管 cardName() 规则一致地被忽略，不发起 /api/card 并回退到会话焦点', async () => {
  const extract = (source, name) => source.match(new RegExp('function ' + name + '\\(raw\\) \\{[\\s\\S]*?\\n\\s*\\}'))[0];
  const sanitize = runInNewContext('(' + extract(app, 'sanitizeCardParam') + ')');
  const cardName = runInNewContext('(' + extract(asset('viewer_singleton.js'), 'cardName') + ')');
  const long = 'A'.repeat(201);
  for (const raw of [' ', 'Sol\nRing', 'Sol\rRing', 'Sol\tRing', 'Sol\0Ring', long, 'A'.repeat(200), '  Opt  ', 'Sol Ring', '', null, undefined, 42]) {
    assert.equal(sanitize(raw), cardName(raw), JSON.stringify(raw));
  }
  for (const search of ['?card=%20', '?card=Sol%0ARing', '?card=Sol%09Ring', '?card=' + long, '?project=project-a&card=%20%20']) {
    const ui = await viewer(null, {}, { skipSelect: true, getCard: namedCard, search,
      getMentions: () => ({ cards: [], focus: { card: 'Brainstorm', seq: 1 }, conversationId: 'a', etag: '1' }),
    });
    await nextRender();
    await nextRender();
    assert.deepEqual(cardRequests(ui), ['Brainstorm'], search);
    assert.equal(ui.subtitle(), 'Brainstorm', search);
    assert.equal(ui.byId('status').textContent, '', search);
  }
  const ui = await viewer(null, {}, { skipSelect: true, getCard: namedCard, search: '?card=%20%20Opt%20',
    getMentions: () => ({ cards: [], focus: { card: 'Brainstorm', seq: 1 }, conversationId: 'a', etag: '1' }),
  });
  await nextRender();
  assert.deepEqual(cardRequests(ui), ['Opt']);
  assert.equal(ui.subtitle(), 'Opt');
});

test('事件流不可用时每 1.5 秒轮询并重连，离开页面取消连接和计时器', async () => {
  const pending = new Map();
  const ui = await viewer(null, {}, { skipSelect: true, timers: {
    setTimeout(fn, ms) { const id = Symbol(); pending.set(id, { fn, ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
  } });
  await nextRender();
  const delays = () => [...pending.values()].map(t => t.ms).sort((a, b) => a - b);
  assert.deepEqual(delays(), [1500, 1500]);
  const before = ui.requests.filter(r => r.pathname === '/api/conversation-cards').length;
  for (const [id, job] of [...pending]) {
    pending.delete(id);
    job.fn();
  }
  await nextRender();
  assert.deepEqual(delays(), [1500, 1500]);
  assert.equal(ui.requests.filter(r => r.pathname === '/api/conversation-cards').length, before + 1);
  assert.equal(ui.requests.filter(r => r.pathname === '/api/events').length, 2);
  ui.dispatch('pagehide');
  assert.deepEqual(delays(), []);
  assert.ok(ui.requests.filter(r => r.pathname === '/api/events').every(r => r.init.signal.aborted));
});

test('单卡页收到 binder_updated 后带 etag 读取列表并刷新仅看已持有筛选', async () => {
  let stream, owned = false;
  const ui = await viewer(null, {}, { skipSelect: true, getCard: namedCard,
    getMentions: () => ({
      cards: [{ en_name: 'Sol Ring', in_vault_hint: owned ? 'owned' : 'none' }],
      conversationId: 'a', etag: owned ? 'v2' : 'v1',
    }),
    events: () => new Response(new ReadableStream({ start(c) { stream = c; } })),
  });
  await nextRender();
  stream.enqueue(new TextEncoder().encode('event: snapshot\ndata: {"focus":{"card":null,"seq":0},"mentions_version":1}\n\n'));
  await nextRender();
  ui.byId('owned').checked = true;
  ui.byId('owned').onchange();
  assert.equal(ui.byId('mentions').children.length, 0);

  const reads = () => ui.requests.filter(r => r.pathname === '/api/conversation-cards');
  const before = reads().length;
  owned = true;
  stream.enqueue(new TextEncoder().encode('event: binder_updated\ndata: {"revision":"new"}\n\n'));
  await nextRender();
  assert.equal(reads().length, before + 1);
  assert.equal(reads().at(-1).query.etag, 'v1');
  assert.equal(ui.byId('mentions').children.length, 1);
  ui.dispatch('pagehide');
});

test('单卡页用快照和提及事件刷新列表，SSE 正常时停止轮询，宿主禁用时保留轮询', async () => {
  const makeTimers = () => {
    const pending = new Map();
    return { pending, setTimeout(fn, ms) { const id = Symbol(); pending.set(id, { fn, ms }); return id; },
      clearTimeout(id) { pending.delete(id); } };
  };
  const listReads = ui => ui.requests.filter(r => r.pathname === '/api/conversation-cards').length;
  const timers = makeTimers(), ready = deferred();
  let stream, connections = 0, reads = 0;
  const ui = await viewer(null, {}, { skipSelect: true, timers, getCard: namedCard,
    mentionsResponse() {
      if (++reads === 1) return Response.json({ error: '暂时无法读取提及' }, { status: 503 });
      return Response.json({ cards: [], etag: 'v1' });
    },
    events: () => ++connections === 1 ? ready.promise : new Promise(() => {}),
    health: () => Response.json({ ok: true, project_id: 'project-a' }),
  });
  await nextRender();
  assert.equal(listReads(ui), 1);
  assert.deepEqual([...timers.pending.values()].map(job => job.ms), [1500]);

  ready.resolve(new Response(new ReadableStream({ start(c) { stream = c; } })));
  const send = (event, data) => stream.enqueue(new TextEncoder().encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
  send('snapshot', { focus: { card: 'Sol Ring', seq: 1 }, mentions_version: 1 });
  await nextRender();
  assert.equal(ui.subtitle(), 'Sol Ring');
  assert.equal(listReads(ui), 2);
  assert.equal(timers.pending.size, 0);
  send('mentions_changed', { version: 2 });
  await nextRender();
  assert.equal(listReads(ui), 3);
  assert.equal(timers.pending.size, 0);

  stream.close();
  await nextRender();
  const tick = timer => {
    const [id, job] = [...timer.pending].at(-1);
    assert.equal(job.ms, 1500);
    timer.pending.delete(id);
    job.fn();
  };
  tick(timers);
  await nextRender();
  assert.equal(connections, 2);
  const afterRecovery = listReads(ui);
  tick(timers);
  await nextRender();
  assert.equal(listReads(ui), afterRecovery + 1);
  const secondStream = ui.requests.filter(r => r.pathname === '/api/events').at(-1);
  ui.setHidden(true);
  assert.equal(secondStream.init.signal.aborted, true);
  assert.equal(timers.pending.size, 0);
  ui.dispatch('pagehide');

  const hostTimers = makeTimers();
  const embedded = await viewer(null, {}, { skipSelect: true, host: { skipSse: true }, timers: hostTimers });
  await nextRender();
  assert.equal(listReads(embedded), 1);
  tick(hostTimers);
  await nextRender();
  assert.equal(listReads(embedded), 2);
  assert.equal(embedded.requests.some(r => r.pathname === '/api/events'), false);
  embedded.dispatch('pagehide');
});

test('单卡页推送连接正常时重试列表 503，成功后恢复事件驱动', async () => {
  const pending = new Map();
  const timers = {
    setTimeout(fn, ms) { const id = Symbol(); pending.set(id, { fn, ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
  };
  let stream, reads = 0;
  const ui = await viewer(null, {}, {
    skipSelect: true, timers,
    events: () => new Response(new ReadableStream({ start(controller) { stream = controller; } })),
    mentionsResponse() {
      reads++;
      if (reads === 1) return Response.json({ cards: [], conversationId: 'a', etag: 'v1' });
      if (reads < 4) return Response.json({ error: '字典未就绪' }, { status: 503 });
      return Response.json({ unchanged: true, conversationId: 'a' });
    },
  });
  await nextRender();
  const readyStatus = ui.byId('list-status').textContent;
  assert.match(readyStatus, /当前对话暂未检测到万智牌/);
  assert.equal(reads, 1);
  stream.enqueue(new TextEncoder().encode('event: snapshot\ndata: {"mentions_version":1}\n\n'));
  await nextRender();
  assert.match(ui.byId('list-status').textContent, /读取对话失败.*字典未就绪/);
  for (const delay of [1500, 3000]) {
    assert.equal(pending.size, 1);
    const [id, job] = [...pending][0];
    assert.equal(job.ms, delay);
    pending.delete(id);
    job.fn();
    await nextRender();
  }
  assert.equal(reads, 4);
  assert.equal(ui.byId('list-status').textContent, readyStatus);
  assert.equal(pending.size, 0);
  const streams = ui.requests.filter(r => r.pathname === '/api/events');
  assert.equal(streams.length, 1);
  assert.equal(streams[0].init.signal.aborted, false);
  ui.dispatch('pagehide');
});

test('嵌入查牌面板传会话参数，图片可使用只提供字节的独立传输', async () => {
  const queries = [], images = [];
  const host = {
    hidePaste:true, skipSse:true, search:'?card=HostCard', getConversationId:()=> 'conversation-a',
    async fetch(path, init) {
      const url = new URL(path, 'http://viewer');
      queries.push(url);
      assert.ok(!url.searchParams.has('project'));
      assert.ok(!('X-Viewer-Token' in init.headers));
      if (url.pathname === '/api/card') return Response.json({card:{
        en_name:'HostCard', faces:[{name:'HostCard',image_url_en:'/api/image?id=test'}],
      },vault:{}});
      assert.equal(url.pathname, '/api/conversation-cards');
      assert.equal(url.searchParams.get('conversationId'), 'conversation-a');
      return Response.json({cards:[],conversationId:'conversation-a',etag:'abc'});
    },
    async imageFetch(path) {
      images.push(path);
      return {ok:true, arrayBuffer:async()=>Uint8Array.of(1,2,3).buffer};
    },
  };
  const ui = await viewer(null, {}, {host,skipSelect:true});
  await nextRender();
  assert.equal(ui.byId('paste').hidden,true);
  assert.ok(queries.some(u=>u.pathname === '/api/card' && u.searchParams.get('name') === 'HostCard'));
  assert.equal(images.length,1);
  assert.match(ui.byId('art').src,/^blob:/);
  ui.dispatch('pagehide');
  assert.equal(ui.byId('art').src, undefined);
});

test('单卡重选同名保留详情选择，暂停清卡图且保留已展开裁定', async () => {
  const card = { ...balaGed, faces: [
    { ...balaGed.faces[0], image_url_en: '/api/image?id=front' },
    { ...balaGed.faces[1], oracle_text: 'Back.', image_url_zh: '/api/image?id=back-zh' },
  ] };
  const ui = await viewer(card, {}, { getImage: () => new Response('image'), getRulings: () => ({ rulings: [ruling] }) });
  ui.flip();
  ui.english();
  ui.byId('art-zh').onclick();
  await ui.toggle(true);
  await ui.select(card.faces[0].name);
  await nextRender();
  assert.equal(ui.subtitle(), card.faces[1].name);
  assert.deepEqual(ui.rules(), ['Back.']);
  assert.equal(ui.byId('art-zh').attributes['aria-pressed'], 'true');
  assert.match(ui.byId('art').src, /^blob:/);
  ui.dispatch('pagehide');
  assert.equal(ui.byId('art').src, undefined);
  assert.equal(ui.byId('rulings-box').open, true);
  assert.equal(ui.byId('rulings-label').textContent, '收起规则 (1)');
});

test('单卡只显示未收录正文，隐藏并移除不符合要求的 Scryfall 链接', async () => {
  const issues = ['https://scryfall.com:444/card/a', 'https://user@scryfall.com/card/a', 'https://scryfall.com.example/card/a'];
  let uri = 'https://scryfall.com/card/a';
  const card = () => ({ ...balaGed, scryfall_uri: uri });
  const ui = await viewer(card(), { found: false, error_code: 'MISSING', error: '没有这张牌' }, { getCard: card });
  const link = ui.byId('external');
  assert.equal(ui.byId('assets').textContent, '没有这张牌');
  for (const issue of issues) {
    uri = 'https://scryfall.com/card/a';
    await ui.select('Bala Ged Recovery');
    assert.equal(link.href, uri);
    uri = issue;
    await ui.select('Bala Ged Recovery');
    assert.equal(link.hidden, true);
    assert.equal(link.href, undefined);
  }
});

test('单卡资产按位置显示版本、剩余张数与未绑定在途，默认展示登记版本并可翻面', async () => {
  const row = {qty:4,printings:[{qty:2,set_code:'cmm',collector_number:'123★',lang:'zhs',finish:'foil'}]};
  const vault = {found:true,own_deck_cards:[{...row,physical_status:'genuine'}],binder_items:[row],idle_proxies:[row],
    friend_deck_cards:[],precon_maybe_items:[],in_transit_items:[{qty:3,target_deck_id:null},{qty:8,target_deck_id:'01'}],
    unbound_transit_printings:row.printings};
  const ui = await viewer(balaGed,vault,{getImage:() => new Response('image')});
  const contents = node => [node.textContent,...node.children.flatMap(contents)];
  const texts = contents(ui.byId('assets'));
  assert.equal(texts.filter(s=>s==='CMM #123★ · 简中 · 闪 ×2').length,4);
  assert.equal(texts.filter(s=>s==='其余 2 张未指定版本').length,3);
  assert.ok(texts.includes('其余 1 张未指定版本'));
  assert.equal(ui.byId('art-printing').hidden,false);
  ui.flip();
  assert.deepEqual(ui.requests.filter(r=>r.pathname==='/api/image').map(r=>[r.query.set,r.query.cn,r.query.face]),
    [['cmm','123★','0'],['cmm','123★','1']]);
});

test('资产套牌默认收起，合法链接保留项目，中文规则标记 mtgch 来源', async () => {
  const vault = { found: true, own_deck_cards: [{ deck_id: '01', deck_title: '本人', qty: 1, physical_status: 'genuine' }],
    friend_deck_cards: [{ deck_id: 'p_2', deck_title: '朋友', qty: 1 }, { deck_id: 'bad-id', qty: 1 }],
    binder_items: [], idle_proxies: [], in_transit_items: [{ qty: 1, target_deck_id: '01' }, { qty: 1, target_deck_id: '/' }],
    precon_maybe_items: [] };
  for (const custom of [undefined, '//evil.example', '/\\evil', 'https://evil.example', '/\t/evil.example', '/custom?deck=01']) {
    const host = { search: '?project=a%26b', skipSse: true };
    if (custom) host.deckHref = () => custom;
    const ui = await viewer({ ...balaGed, zh_source: 'mtgch', zh_print_set_name: '测试系列' }, vault, { host });
    const [own, , friend, , transit] = ui.byId('assets').children;
    assert.equal(own.tag, 'details');
    assert.ok(!own.open);
    for (const [group, id] of [[own, '01'], [friend, 'p_2'], [transit, '01']]) {
      const link = group.children[1].children.find(n => n.tag === 'a');
      assert.equal(link.href, custom?.startsWith('/custom') ? custom : '/decks?deck=' + id + '&project=a%26b');
      assert.equal(link.className, 'deck-link');
      assert.equal(link.target, '_blank');
      assert.equal(typeof link.onclick, 'function');
    }
    assert.ok([friend, transit].every(group => !group.children[2].children.some(n => n.tag === 'a')));
    assert.equal(ui.byId('rule-text').children[0].textContent, '中文规则（mtgch.com · 测试系列）');
  }
  assert.match(css, /\.asset a\.deck-link\s*\{[^}]*color:var\(--dv-accent\)/);
});

test('单卡资产复用同源套牌页，保留修饰键并在弹窗受限时同窗跳转，休眠中止 SSE', async () => {
  const opened = [];
  let callbacks, allowed = true, dormant = false;
  let events;
  const singleton = options => {
    callbacks = options;
    return { isTopLevel: () => true, isDormant: () => dormant, windowTarget: k => 'test:' + k,
      eventQuery: () => ({ kind: options.kind, pageId: 'card-page', busy: '0' }),
      receive(event, data) {
        if (event !== 'superseded') return false;
        dormant = true; options.onSuspend(); options.onDormantChange(true, data);
        return true;
      },
      openPeer(...args) { opened.push(structuredClone(args)); return allowed; } };
  };
  const vault = { found: true, own_deck_cards: [{ deck_id: '01', qty: 1, physical_status: 'genuine' }],
    friend_deck_cards: [], binder_items: [{ qty: 2 }],
    binder_entries: [{ binder_name: '主卡本', binder_id: 'bd_12', page: 1, pocket: 3, qty: 2 }], idle_proxies: [], in_transit_items: [], precon_maybe_items: [] };
  const ui = await viewer(balaGed, vault, { singleton,
    events: () => new Response(new ReadableStream({ start: controller => { events = controller; } })) });
  const link = ui.byId('assets').children[0].children[1].children.find(n => n.tag === 'a');
  assert.equal(callbacks.kind, 'card');
  assert.equal(callbacks.scope, 'project-a');
  assert.equal(link.target, 'test:decks');
  const event = { button: 0, preventDefault() { this.defaultPrevented = true; } };
  for (const key of ['metaKey', 'shiftKey', 'ctrlKey', 'altKey', 'defaultPrevented']) link.onclick({ ...event, [key]: true });
  link.onclick({ ...event, button: 1 });
  assert.deepEqual(opened, []);
  allowed = false;
  link.onclick(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(ui.location.href, 'http://viewer/decks?deck=01&project=project-a');
  ui.location.href = 'http://viewer/';
  allowed = true;
  event.defaultPrevented = false;
  link.onclick(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(ui.location.href, 'http://viewer/');
  assert.equal(opened.length, 2);
  assert.deepEqual(opened[0], ['decks', link.href, { action: 'focus_deck', deckId: '01' }]);
  const location = ui.byId('assets').children[1].children[1].children.find(n => n.tag === 'a');
  assert.equal(location.textContent, '主卡本 P1-#3 ×2');
  assert.equal(location.href, '/binders?project=project-a&binder=bd_12');
  location.onclick({ ...event, defaultPrevented: false });
  assert.deepEqual(opened.at(-1), ['binders', location.href, { action: 'focus_binder', binderId: 'bd_12' }]);
  const request = ui.requests.find(r => r.pathname === '/api/events');
  assert.deepEqual(request.query, { kind: 'card', pageId: 'card-page', busy: '0', project: 'project-a' });
  const stream = request.init.signal;
  assert.ok(!stream.aborted);
  events.enqueue(new TextEncoder().encode('event: superseded\ndata: {"reason":"replaced"}\n\n'));
  await nextRender();
  assert.ok(stream.aborted);
  assert.equal(ui.byId('singleton-dormant').hidden, false);
  assert.ok(ui.byId('main').hidden && ui.byId('header').hidden);
  const requests = ui.requests.length;
  ui.dispatch('visibilitychange');
  assert.equal(ui.keydown('/').defaultPrevented, false);
  await nextRender();
  assert.equal(ui.requests.length, requests);
});

for (const conflict of ['409', 'project_id', null]) test('单卡页断连后核验项目再同步 · ' + (conflict || '同项目'), async () => {
  let connections = 0, probes = 0;
  const jobs = new Map();
  const ui = await viewer(null, {}, {
    skipSelect:true,
    events:() => {
      if (++connections === 1) throw new TypeError('Failed to fetch');
      return new Response(new ReadableStream());
    },
    health:query => {
      assert.equal(query.get('project'), 'project-a');
      if (++probes === 1) return new Response('invalid JSON');
      if (probes === 2) return Response.json({ok:false});
      if (probes === 3) return Response.json({ok:true});
      if (probes === 4) return Response.json({ok:true, project_id:7});
      if (probes === 5) return Response.json({ok:true, project_id:''});
      return conflict === '409' ? Response.json({}, {status:409}) :
        Response.json({ok:true, project_id:conflict ? 'other' : 'project-a'});
    },
    timers:{
      setTimeout(fn, ms) { const id = Symbol(); jobs.set(id, {fn,ms}); return id; },
      clearTimeout(id) { jobs.delete(id); },
    },
  });
  await nextRender();
  const snapshots = () => ui.requests.filter(r => r.pathname === '/api/conversation-cards').length;
  const before = snapshots();
  for (let i = 0; i < 6; i++) {
    assert.equal(ui.byId('server-offline').hidden, false);
    assert.equal(snapshots(), before);
    const [id, retry] = [...jobs].at(-1);
    assert.equal(retry.ms, 1500);
    jobs.delete(id); retry.fn(); await nextRender();
  }
  assert.equal(ui.byId('server-offline').hidden, true);
  if (conflict) {
    assert.equal(ui.byId('conflict').hidden, false);
    await ui.poll();
    assert.equal(snapshots(), before);
    assert.equal(jobs.size, 0);
  } else assert.equal(snapshots(), before + 1);
  ui.dispatch('pagehide');
});

test('离线直达页从 BFCache 恢复时，探活缺少项目标识则保持离线', async () => {
  let online = false;
  const ui = await viewer(null, {}, {
    search:'?card=Opt', skipSelect:true,
    getCard(name) {
      if (!online) throw new TypeError('Failed to fetch');
      return { en_name:name, faces:[{name}] };
    },
    events:() => new Response(new ReadableStream()),
    health:() => Response.json({ok:true}),
  });
  await nextRender();
  assert.equal(ui.byId('server-offline').hidden, false);
  ui.dispatch('pagehide');
  const before = ui.requests.length;
  online = true;
  ui.dispatch('pageshow');
  await nextRender();
  assert.equal(ui.byId('server-offline').hidden, false);
  assert.equal(ui.byId('detail').hidden, true);
  assert.deepEqual(ui.requests.slice(before).map(r => r.pathname), ['/api/events', '/api/health']);
  ui.dispatch('pagehide');
});

for (const scenario of ['原会话', '新会话', '读取响应体时断线'])
test('直达牌面断网后，同项目恢复会补拉并保持选牌固定 · ' + scenario, async () => {
  const names = [];
  const pending = new Map();
  let online = false, probes = 0;
  const ui = await viewer(null, {}, {
    search:'?card=Opt', skipSelect:true, conversationId:'session-1', mentions:[{en_name:'Forest', last_step:1}],
    cardResponse(name) {
      names.push(name);
      if (!online && scenario === '读取响应体时断线') return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"card":')); },
        pull(controller) { controller.error(new TypeError('terminated')); },
      }));
      if (!online) throw new TypeError('Failed to fetch');
      return Response.json({card:{en_name:name, faces:[{name}]}, vault:{}});
    },
    events:() => online ? new Response(new ReadableStream()) : new Response(null, {status:503}),
    health:query => {
      assert.equal(query.get('project'), 'project-a');
      probes++;
      return Response.json({ok:true, project_id:'project-a'});
    },
    timers:{
      setTimeout(fn, ms) { const id = Symbol(); pending.set(id, { fn, ms }); return id; },
      clearTimeout(id) { pending.delete(id); },
    },
  });
  await nextRender();
  assert.equal(ui.byId('server-offline').hidden, false);
  assert.equal(ui.byId('detail').hidden, true);
  assert.deepEqual(names, ['Opt']);
  if (scenario === '新会话') ui.setSession('session-2');
  online = true;
  for (const [id, job] of [...pending]) {
    if (job.ms !== 1500) continue;
    pending.delete(id);
    job.fn();
  }
  await nextRender();
  assert.equal(probes, 1);
  assert.equal(ui.byId('server-offline').hidden, true);
  assert.equal(ui.byId('detail').hidden, false);
  assert.equal(ui.subtitle(), 'Opt');
  await ui.poll(); // An unpinned selection would now follow the latest mention, Forest.
  assert.deepEqual(names, ['Opt', 'Opt']);
  ui.dispatch('pagehide');
});

for (const nextSession of [false, true])
test('读流中途 SSE 先断并挂起，恢复同项目后仍补拉直达牌并保留固定 · ' + (nextSession ? '新会话' : '原会话'), async () => {
  const names = [];
  let online = false, rejectBody;
  const ui = await viewer(null, {}, {
    search:'?card=Opt', skipSelect:true, conversationId:'session-1', mentions:[{en_name:'Forest', last_step:1}],
    cardResponse(name) {
      names.push(name);
      if (!online) return { ok:true, json:() => new Promise((_, reject) => { rejectBody = reject; }) };
      return Response.json({card:{en_name:name, faces:[{name}]}, vault:{}});
    },
    events:() => {
      if (!online) throw new TypeError('Failed to fetch');
      return new Response(new ReadableStream());
    },
    health:() => Response.json({ok:true, project_id:'project-a'}),
  });
  await nextRender();
  assert.equal(ui.byId('server-offline').hidden, false);
  assert.equal(ui.byId('detail').inert, true);
  ui.dispatch('pagehide');
  rejectBody(new TypeError('terminated'));
  await nextRender();
  if (nextSession) ui.setSession('session-2');
  online = true;
  ui.dispatch('pageshow');
  await nextRender();
  assert.equal(ui.byId('server-offline').hidden, true);
  assert.equal(ui.byId('detail').hidden, false);
  assert.equal(ui.byId('detail').inert, false);
  assert.equal(ui.subtitle(), 'Opt');
  await ui.poll();
  assert.deepEqual(names, ['Opt', 'Opt']);
  ui.dispatch('pagehide');
});

test('已加载牌面离线挂起后切到新会话恢复，详情保持隐藏不回显旧牌', async () => {
  let online = true;
  const ui = await viewer(null, {}, {
    search:'?card=Opt', skipSelect:true, conversationId:'session-1',
    cardResponse:name => Response.json({card:{en_name:name, faces:[{name}]}, vault:{found:true, own_deck_cards:[], friend_deck_cards:[], binder_items:[], idle_proxies:[], in_transit_items:[], precon_maybe_items:[]}}),
    events:() => {
      if (!online) throw new TypeError('Failed to fetch');
      return new Response(new ReadableStream());
    },
    health:() => Response.json({ok:true, project_id:'project-a'}),
  });
  await nextRender();
  assert.equal(ui.byId('detail').hidden, false);
  online = false;
  ui.dispatch('pagehide');
  ui.dispatch('pageshow');
  await nextRender();
  assert.equal(ui.byId('server-offline').hidden, false);
  ui.dispatch('pagehide');
  ui.setSession('session-2');
  online = true;
  ui.dispatch('pageshow');
  await nextRender();
  assert.equal(ui.byId('server-offline').hidden, true);
  assert.equal(ui.byId('detail').hidden, true);
  ui.dispatch('pagehide');
});

test('仅传输错误标记离线，嵌入页跳过 SSE，探活成功后清除旧提示', async () => {
  for (const cardResponse of [
    () => new Response('invalid JSON'),
    () => ({ok:true, json:() => Promise.reject(new DOMException('cancelled', 'AbortError'))}),
  ]) {
    const ui = await viewer(null, {}, {search:'?card=Opt', skipSelect:true, cardResponse});
    await nextRender();
    assert.match(ui.byId('status').textContent, /读取失败/);
    assert.notEqual(ui.byId('server-offline').hidden, false);
  }
  const host = {skipSse:true, fetch:async () => { throw TypeError('Failed to fetch'); }};
  const embedded = await viewer(null, {}, {host, skipSelect:true});
  await nextRender();
  assert.match(embedded.byId('list-status').textContent,/无法连接本地查牌服务/);
  assert.notEqual(embedded.byId('server-offline').hidden, false);
  let fail = true;
  const ui = await viewer(null, {}, {skipSelect:true,health:() => Response.json({ok:true,project_id:'project-a'}),events:() => {
    if (fail) throw TypeError('Failed to fetch');
    return new Response(new ReadableStream());
  }});
  await nextRender();
  assert.equal(ui.byId('server-offline').hidden, false);
  ui.dispatch('pagehide'); fail = false; ui.dispatch('pageshow'); await nextRender();
  assert.equal(ui.byId('server-offline').hidden, true);
  const badFrame = await viewer(null, {}, {skipSelect:true, events:() => ({ok:true,body:{
    getReader() { throw TypeError('无法创建读取器'); },
  }})});
  await nextRender();
  assert.notEqual(badFrame.byId('server-offline').hidden, false);
});

test('共图多面牌标题与列表同用完整中英文名，独立双面按当前牌面展示', async () => {
  const card = { ...balaGed, zh_name:'正面 // 背面',
    faces:balaGed.faces.map((face, i) => ({ ...face, printed_name:i ? '背面' : '正面' })) };
  const shared = await viewer({ ...card, separate_images:false });
  assert.equal(shared.byId('title').textContent, card.zh_name);
  assert.equal(shared.subtitle(), card.en_name);
  const separate = await viewer(card);
  assert.equal(separate.byId('title').textContent, '正面');
  separate.flip();
  assert.equal(separate.byId('title').textContent, '背面');
});

test('三页顶栏导航保持固定顺序的单卡/套牌/牌册页签且当前页带 aria-current', () => {
  for (const [file, active] of [['index.html', '单卡'], ['decks.html', '套牌'], ['binders.html', '牌册']]) {
    const nav = asset(file).match(/<nav class="nav-tabs"[^>]*>([\s\S]*?)<\/nav>/)?.[1] || '';
    const tabs = [...nav.matchAll(/<(a|span)\b([^>]*)>([^<]+)<\/\1>/g)].map(([, tag, attrs, label]) => ({
      tag, label, current: /\baria-current="page"/.test(attrs),
    }));
    assert.deepEqual(tabs.map(t => t.label), ['单卡', '套牌', '牌册'], file);
    assert.deepEqual(tabs.filter(t => t.current).map(t => t.label), [active], file);
    assert.ok(tabs.every(t => (t.current ? t.tag === 'span' : t.tag === 'a')), file);
  }
});

test('版本卡图 404 回退英文后隐藏牌册版本按钮避免闪烁，手动刷新（含判例展开态）后自动重试版本图', async () => {
  const card = { ...balaGed, faces: balaGed.faces.map((f, i) => ({ ...f, image_url_en: `/api/image?id=${balaGed.id}&face=${i}&lang=en` })) };
  const row = { qty: 1, printings: [{ qty: 1, set_code: 'fic', collector_number: '0287', lang: 'en', finish: 'foil' }] };
  const vault = { found: true, own_deck_cards: [], binder_items: [row], idle_proxies: [],
    friend_deck_cards: [], precon_maybe_items: [], in_transit_items: [], unbound_transit_printings: [] };
  let failPrinting = true;
  const ui = await viewer(card, vault, {
    getImage: params => params.get('set') && failPrinting ? new Response('', { status: 404 }) : new Response('image'),
    getRulings: () => ({ rulings: [] }),
  });
  await nextRender();
  assert.equal(ui.byId('art-printing').hidden, true);
  assert.equal(ui.byId('art-en').attributes['aria-pressed'], 'true');
  // Even with rulings drawer open, manual refresh clears failedPrintingArt and retries printing art.
  await ui.toggle(true);
  failPrinting = false;
  await ui.byId('refresh').onclick();
  await nextRender();
  assert.equal(ui.byId('rulings-box').open, true);
  assert.equal(ui.byId('art-printing').hidden, false);
  assert.equal(ui.byId('art-printing').attributes['aria-pressed'], 'true');
  // Collapse rulings, trigger failure again, then verify normal refresh also auto-retries printing art.
  await ui.toggle(false);
  failPrinting = true;
  await ui.byId('refresh').onclick();
  await nextRender();
  assert.equal(ui.byId('art-printing').hidden, true);
  assert.equal(ui.byId('art-en').attributes['aria-pressed'], 'true');
  failPrinting = false;
  await ui.byId('refresh').onclick();
  await nextRender();
  assert.equal(ui.byId('art-printing').hidden, false);
  assert.equal(ui.byId('art-printing').attributes['aria-pressed'], 'true');
});

test('host.inPlaceNav=true 时单卡页顶栏与套牌链接原地切换', async () => {
  const vault = { found: true, owned: true,
    own_deck_cards: [{ deck_id: '01', deck_title: '测试套', physical_status: 'genuine', qty: 1, printings: [] }],
    friend_deck_cards: [], binder_items: [], idle_proxies: [], in_transit_items: [], precon_maybe_items: [] };
  const singleton = () => ({ isTopLevel: () => false, isDormant: () => false });
  const ui = await viewer(balaGed, vault, { singleton, host: { inPlaceNav: true }, search: '?project=project-a' });
  await nextRender();
  assert.equal(ui.byId('nav-decks').href, '/decks?project=project-a');
  assert.equal(ui.byId('nav-decks').target, '_self');
  assert.equal(ui.byId('nav-binders').href, '/binders?project=project-a');
  assert.equal(ui.byId('nav-binders').target, '_self');
  const deckA = ui.byId('assets').children[0].children[1].children.find(n => n.tag === 'a');
  assert.equal(deckA.href, '/decks?deck=01&project=project-a');
  assert.equal(deckA.target, '_self');
});

test('单卡费用和裁定图标、双面切换复制以及展开裁定时刷新失败符号', async () => {
  const ui = await viewer(balaGed, {}, { getRulings: () => ({ rulings: [{ ...ruling, comment: 'Pay {W/P}.' }] }) });
  assert.deepEqual(ui.byId('mana').children.map(img => img.alt), ['{2}', '{G}']);
  ui.flip();
  assert.equal(ui.byId('mana').children.length, 0);
  const tap = ui.byId('rule-text').querySelector('img.mana-icon');
  assert.equal(tap.alt, '{T}');
  tap.onerror();
  await ui.byId('copy').onclick();
  assert.equal(ui.copied[0], '中文印刷文字\n' + backRules);
  await ui.toggle(true);
  assert.equal(ui.byId('rulings-list').querySelector('img.mana-icon').alt, '{W/P}');
  await ui.byId('refresh').onclick();
  assert.match(ui.byId('rule-text').querySelector('img.mana-icon').src, /code=T&refresh=1/);
  await ui.byId('copy').onclick();
  assert.equal(ui.copied[1], ui.copied[0]);
});

test('嵌入帧内未开 inPlaceNav 时顶栏与套牌链接仍走 _self，帧内无法开弹窗', async () => {
  const vault = { found: true, owned: true,
    own_deck_cards: [{ deck_id: '01', deck_title: '测试套', physical_status: 'genuine', qty: 1, printings: [] }],
    friend_deck_cards: [], binder_items: [], idle_proxies: [], in_transit_items: [], precon_maybe_items: [] };
  const singleton = () => ({ isTopLevel: () => false, isDormant: () => false });
  const ui = await viewer(balaGed, vault, { singleton, search: '?project=project-a' });
  await nextRender();
  assert.equal(ui.byId('nav-decks').target, '_self');
  assert.equal(ui.byId('nav-binders').target, '_self');
  const deckA = ui.byId('assets').children[0].children[1].children.find(n => n.tag === 'a');
  assert.equal(deckA.href, '/decks?deck=01&project=project-a');
  assert.equal(deckA.target, '_self');
});

test('断连横幅说明如何唤醒服务及在端口变化后打开面板', () => {
  assert.equal(html.match(/<section id="server-offline"[^>]*>([^<]+)<\/section>/)?.[1],
    '本地查牌服务已断开，正在尝试自动重连。刷新浏览器无法唤醒已退出的服务，请在对话中调用一次查牌或牌册状态工具。原端口恢复后本页将自动重连；若端口已更换，请使用工具返回的新面板链接。');
});

test('单卡页在顶层预览面板拦截弹窗时从顶栏同窗进入套牌和牌册', async () => {
  const calls = [];
  const ui = await viewer(balaGed, {}, { openWindow(...args) { calls.push(args); return null; } });
  for (const kind of ['decks', 'binders']) {
    const link = ui.byId('nav-' + kind);
    const event = { button: 0, preventDefault() { this.defaultPrevented = true; } };
    link.onclick(event);
    assert.deepEqual(calls.pop(), ['', link.target]);
    assert.equal(event.defaultPrevented, true);
    assert.equal(ui.location.href, 'http://viewer/' + kind + '?project=project-a');
    ui.location.href = 'http://viewer/';
  }
});

test('新牌详情读取失败时，旧关键字提示在等待读取期间就已收起', async () => {
  const card = { ...balaGed, faces: [{ ...balaGed.faces[0], printed_text: '召集' }] };
  let fail;
  const ui = await viewer(card, {}, { keywords: true, cardResponse(name) {
    if (name === 'Missing') return new Promise((_, reject) => { fail = reject; });
    return { ok: true, json: () => ({ card, vault: {} }) };
  } });
  const rules = ui.byId('rule-text');
  const trigger = rules.querySelector('.kw-term');
  rules.emit('focusin', { target: trigger });
  const tip = ui.body.querySelector('.kw-tooltip');
  assert.equal(tip.hidden, false);
  const request = ui.select('Missing');
  assert.equal(tip.hidden, true);
  assert.equal(trigger.attributes['aria-describedby'], undefined);
  fail(new Error('missing card'));
  await request;
  assert.equal(ui.byId('detail').hidden, true);
  assert.match(ui.byId('status').textContent, /读取失败/);
  assert.equal(tip.hidden, true);
});
