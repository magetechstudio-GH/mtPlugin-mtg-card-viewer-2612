import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { domNode, textNode } from './viewer_dom.mjs';

const asset = name => readFileSync(new URL('../../plugins/mtg-card-viewer/core/public/' + name, import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const svg = () => new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>');

function fixture(host = {}) {
  const events = {}, revoked = [], blobs = [], notices = [];
  class LocalURL extends URL {
    static createObjectURL(blob) { return 'blob:' + blobs.push(blob); }
    static revokeObjectURL(url) { revoked.push(url); }
  }
  const window = { addEventListener(type, handler) { events[type] = handler; } };
  const document = { createElement: domNode, createTextNode: textNode, getElementById: domNode };
  const context = { window, document, Blob, URL: LocalURL, URLSearchParams, TextDecoder, clearTimeout };
  runInNewContext(asset('viewer_connection.js'), context);
  runInNewContext(asset('mana_symbols.js'), context);
  runInNewContext(asset('card_detail.js'), context);
  const project = 'project-a';
  const connection = window.createViewerConnection({ host, project, meta: key => key === 'viewer-token' ? 'secret' : '',
    inactive: () => false, stop: () => notices.push('conflict') });
  const api = window.MTGManaSymbols;
  return { ...api, connection, renderer: api.createRenderer({ project, connection }),
    root: domNode('div'), events, revoked, blobs, notices };
}

test('84 个规范码全部可渲染，未知标记与无花括号的字母只作文本', async () => {
  const { KNOWN_SYMBOLS, normalizeSymbol, renderer, root, extractText } = fixture();
  const codes = ('T Q E P PW CHAOS A TK X Y Z 0 ½ 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 100 1000000 ∞ ' +
    'W/U W/B B/R B/G U/B U/R R/G R/W G/W G/U B/G/P B/R/P G/U/P G/W/P R/G/P R/W/P U/B/P U/R/P W/B/P W/U/P ' +
    'C/W C/U C/B C/R C/G 2/W 2/U 2/B 2/R 2/G H W/P U/P B/P R/P G/P C/P HW HR W U B R G C S L D').split(' ');
  assert.equal(KNOWN_SYMBOLS.size, 84);
  assert.deepEqual(new Set(KNOWN_SYMBOLS), new Set(codes));
  for (const code of codes) assert.equal(normalizeSymbol(' {' + code.toLowerCase() + '} '), code);
  for (const value of ['{{U}}', 'FOO', '{21}', 'ſ', 2, null]) assert.equal(normalizeSymbol(value), null);
  const source = codes.map(c => '{' + c + '}').join('');
  renderer.renderText(root, source);
  assert.equal(root.children.length, 84);
  assert.equal(extractText(root), source);
  assert.deepEqual(root.children.map(img => new URL(img.src, 'http://localhost').searchParams.get('code')), codes);
  let calls = 0;
  const custom = fixture({ symbolFetch() { calls++; } });
  for (const render of [renderer, custom.renderer]) {
    render.renderText(root, 'W{FOO}X');
    assert.equal(root.querySelector('img'), undefined);
    assert.equal(extractText(root), 'W{FOO}X');
  }
  await flush();
  assert.equal(calls, 0);
  assert.doesNotMatch(asset('mana_symbols.js'), /innerHTML/);
});

test('费用原文、项目参数、失败缓存和手动刷新，标识色顺序、中文提示与非标准原文', () => {
  const { renderer, root, extractText } = fixture();
  const cost = '{2}{w/u} // {∞}';
  renderer.renderManaCost(root, cost);
  const img = root.children[1];
  assert.equal(img.className, 'mana-icon');
  assert.equal(img.alt, '{w/u}');
  assert.equal(img.decoding, 'async');
  assert.equal(img.src, '/api/symbol?code=W%2FU&project=project-a');
  img.onerror();
  assert.equal(root.children[1].className, 'mana-fallback');
  assert.equal(extractText(root), cost);
  renderer.renderText(root, '{W/U}');
  assert.equal(root.children[0].className, 'mana-fallback');
  renderer.resetFailed();
  renderer.renderText(root, '{W/U}');
  assert.match(root.children[0].src, /refresh=1&_r=1/);
  root.children[0].onload();
  renderer.renderText(root, '{W/U}');
  assert.doesNotMatch(root.children[0].src, /refresh/);
  renderer.renderColorIdentity(root, 'CGUW');
  assert.deepEqual(root.children.map(n => n.title), ['白 {W}', '蓝 {U}', '绿 {G}', '无色 {C}']);
  renderer.renderColorIdentity(root, 'U<?>');
  assert.equal(root.children[0].tag, 'text');
  assert.equal(extractText(root), 'U<?>');
  renderer.renderManaCost(root, '');
  assert.equal(root.children.length, 0);
});

test('原生图标刷新后，旧节点的迟到回调不会清除重试或重新标记失败', () => {
  const { renderer, root } = fixture();
  renderer.renderText(root, '{W}{W}');
  const [first, late] = root.children;
  first.onerror();
  renderer.resetFailed();
  first.onload();
  renderer.renderText(root, '{W}');
  assert.match(root.children[0].src, /code=W&refresh=1&_r=1/);
  root.children[0].onload();
  assert.equal(late.isConnected, false);
  late.replaceWith = assert.fail;
  late.onerror();
  renderer.renderText(root, '{W}');
  assert.equal(root.children[0].className, 'mana-icon');
  assert.equal(root.children[0].src, '/api/symbol?code=W&project=project-a');
});

test('宿主按 symbolFetch、imageFetch、fetch 优先级携带令牌、项目、刷新和取消参数', async () => {
  const transports = ['symbolFetch', 'imageFetch', 'fetch'];
  for (const selected of transports) {
    const calls = [];
    const host = {};
    for (const key of transports.slice(transports.indexOf(selected))) {
      host[key] = (url, options) => { calls.push({ key, url, options }); return svg(); };
    }
    const { connection } = fixture(host);
    assert.equal(connection.usesCustomTransport, true);
    const { signal } = new AbortController();
    assert.ok((await connection.requestSymbol('W/P', { signal, refresh: true, retry: 2 })).ok);
    assert.equal(calls.length, 1);
    const { key, url, options } = calls[0];
    assert.equal(key, selected);
    assert.equal(url, '/api/symbol?code=W%2FP&refresh=1&_r=2&project=project-a');
    assert.equal(options.signal, signal);
    assert.equal(options.method, 'GET');
    assert.equal(options.headers['X-Viewer-Token'], 'secret');
  }
});

test('宿主异常、非 SVG 或不安全响应静默回退，409 仅触发项目冲突', async () => {
  for (const reply of [() => { throw Error('offline'); }, () => new Response('missing', { status: 404 }),
    () => new Response('html'), () => new Response('<svg><script/></svg>'), () => new Response('<!DOCTYPE svg><svg/>'),
    () => new Response('<svg/>' + ' '.repeat(128 * 1024))]) {
    let calls = 0;
    const { renderer, root, blobs, notices, connection, extractText } = fixture({ fetch() { calls++; return reply(); } });
    renderer.renderText(root, '{T}');
    await flush();
    renderer.renderText(root, '{T}');
    await flush();
    assert.equal(calls, 1);
    assert.equal(extractText(root), '{T}');
    assert.equal(blobs.length, 0);
    assert.equal(connection.offline, false);
    assert.deepEqual(notices, []);
  }
  let calls = 0;
  const { connection, notices } = fixture({ symbolFetch() { calls++; return new Response(null, { status: 409 }); } });
  assert.equal(await connection.requestSymbol('W'), null);
  assert.equal(await connection.requestSymbol('U'), null);
  assert.deepEqual(notices, ['conflict']);
  assert.equal(calls, 1);
});

test('Blob 单飞、同步复用、解码失败清理、刷新和 pagehide 后重新加载', async () => {
  const requests = [];
  const { renderer, root, blobs, revoked, events, extractText } = fixture({
    imageFetch(url) { requests.push(url); return svg(); },
  });
  renderer.renderText(root, '{2}{2}');
  assert.equal(extractText(root), '{2}{2}');
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(blobs[0].type, 'image/svg+xml');
  assert.deepEqual(root.children.map(img => img.src), ['blob:1', 'blob:1']);
  renderer.renderText(root, '{2}');
  assert.equal(root.children[0].src, 'blob:1');
  root.children[0].onerror();
  assert.deepEqual(revoked, ['blob:1']);
  assert.equal(root.children[0].className, 'mana-fallback');
  renderer.renderText(root, '{2}');
  await flush();
  assert.equal(requests.length, 1);
  renderer.resetFailed();
  renderer.renderText(root, '{2}');
  await flush();
  assert.match(requests[1], /refresh=1&_r=1/);
  assert.equal(root.children[0].src, 'blob:2');
  events.pagehide();
  assert.deepEqual(revoked, ['blob:1', 'blob:2']);
  renderer.renderText(root, '{2}');
  await flush();
  assert.equal(root.children[0].src, 'blob:3');
  assert.doesNotMatch(requests[2], /refresh/);
  renderer.resetFailed();
  assert.deepEqual(revoked, ['blob:1', 'blob:2', 'blob:3']);
});

test('切语言与双面复制始终保留原文，已卸载占位和 pagehide 前的请求不会回填', async () => {
  const { renderer, root, extractText, events, blobs } = fixture({ symbolFetch: svg });
  const block = (tag, text) => Object.assign(domNode(tag), { textContent: text });
  const front = domNode('p'), back = domNode('p');
  root.append(block('h3', '中文规则'), block('strong', '正面'), front, block('strong', '背面'), block('small', '英文 Oracle'), back);
  renderer.renderText(front, '{T}：加{2}。');
  renderer.renderText(back, 'Pay {W/P}.');
  const original = '中文规则\n正面\n{T}：加{2}。\n背面\n英文 Oracle\nPay {W/P}.';
  assert.equal(extractText(root), original);
  await flush();
  assert.equal(extractText(root), original);
  back.children[1].onerror();
  assert.equal(extractText(root), original);
  renderer.renderText(front, 'Add {G}.');
  const old = front.children[1];
  let replaced = false;
  old.replaceWith = () => { replaced = true; };
  renderer.renderText(front, '{T}: Add {2}.');
  await flush();
  assert.equal(replaced, false);
  assert.equal(extractText(root), original.replace('{T}：加{2}。', '{T}: Add {2}.'));
  const count = blobs.length;
  renderer.renderText(front, '{R}');
  events.pagehide();
  await flush();
  assert.equal(blobs.length, count);
  assert.equal(extractText(front), '{R}');
});
