import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const asset = name => readFileSync(new URL('../../plugins/mtg-card-viewer/core/public/' + name, import.meta.url), 'utf8');
const singletonScript = asset('viewer_singleton.js'), connectionScript = asset('viewer_connection.js');
const origin = 'http://127.0.0.1:49001', ready = Symbol.for('mtg-viewer:ready-target');
const tick = () => new Promise(resolve => setImmediate(resolve));
const binderCommand = { action: 'focus_binder', binderId: 'bd_12' };

function panel(kind = 'card', { embedded = false, dirty = false, initialCommand } = {}) {
  const page = { dirty, initialCommand }, trace = [], requests = [], streams = [], timers = new Set();
  const listeners = new Map(), offline = { hidden: true };
  const document = { hidden: false, getElementById: () => offline };
  const location = new URL(kind === 'card' ? '/' : '/' + kind, origin);
  const window = { document, location, crypto: { randomUUID: () => kind + '-page' },
    addEventListener: (event, fn) => listeners.set(event, fn),
    removeEventListener: event => listeners.delete(event),
    close: () => trace.push('close'), focus: () => trace.push('focus') };
  window.top = embedded ? {} : window;
  const context = { window, document, location, URL, URLSearchParams, AbortController, TextDecoder, fetch: assert.fail,
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout: fn => timers.delete(fn) };
  runInNewContext(singletonScript, context);
  runInNewContext(connectionScript, context);
  const api = window.MTGViewerSingleton;
  const connection = window.createViewerConnection({
    project: 'p', meta: () => 'test-token', recover() {},
    host: { fetch(path, options) {
      const url = new URL(path, origin);
      requests.push({ url, options });
      if (url.pathname === '/api/viewer-page') return Response.json({ active: false });
      if (url.pathname === '/api/health') return Response.json({ ok: true, project_id: 'p' });
      assert.equal(url.pathname, '/api/events');
      return new Response(new ReadableStream({ start: stream => streams.push(stream) }));
    } },
    inactive: () => suspended || controller.isDormant(),
    eventQuery: state => controller.eventQuery(state), keepAliveWhenHidden: () => page.dirty,
    onEvent(event, data) { if (!controller.receive(event, data)) trace.push(event); },
  });
  let suspended = false;
  const controller = api.createController({
    kind, scope: 'p', initialCommand, reportPageState: connection.reportPageState, canYield: () => !page.dirty,
    onSuspend() { suspended = true; trace.push('suspend'); connection.stopStream(); },
    onResume() { suspended = false; trace.push('resume'); void connection.subscribe(); },
    onDormantChange(value, detail) { trace.push(value ? detail?.reason || 'dormant' : 'active'); },
    onCommand(cmd) { trace.push(structuredClone(cmd)); },
  });
  return Object.assign(page, { window, document, connection, controller, trace, requests, streams, timers, offline, api, listeners,
    visible(value) { document.hidden = !value; connection.updateStreamVisibility(); },
    send(event, data) { streams.at(-1).enqueue(new TextEncoder().encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')); },
  });
}
const query = ({ url }) => Object.fromEntries(url.searchParams);

test('切回前台只尝试自动重连，被拒后休眠，手动接管只发一次接管请求', async () => {
  const page = panel();
  void page.connection.subscribe();
  await tick();
  const [initial] = page.requests;
  assert.equal(query(initial).claim, '1');
  assert.equal(page.window.name, page.controller.windowTarget('card'));
  assert.ok(page.window.document[ready]);
  page.visible(false);
  assert.ok(initial.options.signal.aborted && !page.controller.isDormant());
  page.visible(true);
  await tick();
  const resumed = page.requests[1];
  assert.equal(query(resumed).claim, '0');
  page.send('superseded', { reason: 'replaced' });
  page.streams[1].close();
  await tick();
  assert.deepEqual(page.trace, ['suspend', 'replaced', 'close']);
  assert.ok(page.controller.isDormant() && page.offline.hidden && resumed.options.signal.aborted);
  assert.equal(page.window.name, '');
  assert.ok(!page.window.document[ready]);
  assert.equal(page.window.__mtgViewerFocus({ action: 'focus_card', card: 'Sol Ring' }), false);
  page.visible(false);
  page.visible(true);
  page.listeners.get('pageshow')({ persisted: false });
  assert.equal(page.requests.length, 2);
  assert.equal(page.timers.size, 0);
  page.controller.reclaim();
  assert.deepEqual(page.trace.slice(-2), ['active', 'resume']);
  assert.equal(page.requests.length, 3);
  assert.equal(query(page.requests[2]).claim, '1');
  assert.ok(page.window.document[ready] && !page.controller.isDormant());
  page.visible(false);
  page.visible(true);
  assert.equal(page.requests.length, 4);
  assert.equal(query(page.requests[3]).claim, '0');
  page.controller.destroy();
});

test('带草稿的页同步进入休眠，原因保留双方草稿语义，页面不关闭', () => {
  for (const [reason, expected] of [['replaced', 'superseded_dirty'], ['peer_dirty', 'peer_dirty_self_dirty']]) {
    const page = panel('binders', { dirty: true });
    assert.equal(page.controller.receive('command', binderCommand), true);
    assert.equal(page.controller.receive('command', { ...binderCommand, binderId: 'bd_BAD' }), true);
    assert.equal(page.controller.receive('superseded', { reason }), true);
    assert.ok(page.controller.isDormant());
    assert.equal(page.controller.receive('command', binderCommand), true);
    assert.deepEqual(page.trace, [binderCommand, 'suspend', expected]);
  }
});

test('离页用原令牌释放顶层连接，往返缓存恢复后休眠，嵌入帧只恢复订阅', () => {
  for (const embedded of [false, true]) {
    const page = panel('binders', { embedded, dirty: true });
    const { controller, listeners, requests, trace, window } = page;
    const state = structuredClone(controller.eventQuery({ initial: true }));
    assert.deepEqual(state, embedded ? { embedded: '1' } : { kind: 'binders', pageId: controller.id, busy: '1', claim: '1' });
    listeners.get('pageshow')({ persisted: false });
    assert.deepEqual(trace, []);
    listeners.get('pagehide')();
    assert.ok(!window.document[ready]);
    if (!embedded) {
      const [{ url, options }] = requests;
      assert.equal(url.pathname + url.search, '/api/viewer-page?project=p');
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['X-Viewer-Token'], 'test-token');
      assert.equal(options.keepalive, true);
      assert.deepEqual(JSON.parse(options.body), { pageId: controller.pageId, kind: 'binders', release: true });
    } else assert.equal(requests.length, 0);
    listeners.get('pageshow')({ persisted: true });
    assert.deepEqual(trace, ['suspend', embedded ? 'resume' : 'dormant']);
    assert.equal(controller.isDormant(), !embedded);
    assert.equal(requests.length, 1);
    controller.destroy();
    assert.equal(listeners.size, 0);
  }
});

test('首次连接带牌册焦点，断线和手动接管续用实时忙碌值', async () => {
  const page = panel('binders', { initialCommand: binderCommand });
  void page.connection.subscribe();
  await tick();
  assert.deepEqual(query(page.requests[0]), { kind: 'binders', pageId: 'binders-page', busy: '0', claim: '1', binder: 'bd_12', project: 'p' });
  page.streams[0].close();
  await tick();
  page.dirty = true;
  const [retry] = page.timers;
  page.timers.delete(retry);
  retry();
  await tick();
  assert.deepEqual(query(page.requests.at(-1)), { kind: 'binders', pageId: 'binders-page', busy: '1', claim: '0', project: 'p' });
  page.controller.receive('superseded', { reason: 'peer_dirty' });
  page.dirty = false;
  page.controller.reclaim();
  assert.deepEqual(query(page.requests.at(-1)), { kind: 'binders', pageId: 'binders-page', busy: '0', claim: '1', project: 'p' });
  page.controller.destroy();
});

test('隐藏期间有草稿保持连接，转为干净后立即断流', async () => {
  const page = panel('binders', { dirty: true });
  void page.connection.subscribe();
  await tick();
  const signal = page.requests[0].options.signal;
  page.visible(false);
  assert.ok(!signal.aborted);
  page.dirty = false;
  page.controller.busyChanged();
  page.visible(false);
  assert.ok(signal.aborted && !page.controller.isDormant());
  assert.deepEqual(JSON.parse(page.requests[1].options.body), { pageId: 'binders-page', kind: 'binders', busy: false });
  assert.equal(page.requests.length, 2);
});

test('命名页就绪时原地聚焦，未就绪或拒收时才导航，跨源窗口不导航', () => {
  const source = panel(), target = panel('decks'), visits = [];
  const url = '/decks?deck=A_1', cmd = { action: 'focus_deck', deckId: 'A_1' };
  let win = target.window;
  source.window.open = (href, name) => {
    assert.equal(href, '');
    assert.equal(name, target.window.name);
    return win;
  };
  const click = () => source.controller.openPeer('decks', url, cmd);
  const replace = href => visits.push(href);
  win.location.replace = replace;
  assert.ok(click());
  assert.deepEqual(target.trace, [cmd, 'focus']);
  win.__mtgViewerFocus = () => false;
  assert.ok(click());
  delete win.document[ready];
  win.__mtgViewerFocus = assert.fail;
  assert.ok(click());
  win = { location: { origin: 'null', href: 'about:blank', replace } };
  assert.ok(click());
  win = { location: { origin: '', href: 'about:blank', replace } };
  assert.ok(click());
  for (win of [{ location: { origin: 'https://foreign.example', replace } },
    { location: { origin: '', href: '/decks', replace } },
    { location: { origin: 'null', pathname: '/decks', replace } },
    { get location() { throw new DOMException('denied', 'SecurityError'); } },
    { location: { origin, get href() { throw new DOMException('denied', 'SecurityError'); }, replace } }, null]) {
    assert.equal(click(), false);
  }
  assert.deepEqual(visits, [url, url, url, url]);
});

test('无焦点指令的链接只聚焦就绪的同源命名页', () => {
  const source = panel(), target = panel('binders');
  source.window.open = () => target.window;
  target.window.__mtgViewerFocus = () => { target.trace.push('command'); return false; };
  target.window.location.replace = () => target.trace.push('navigate');
  assert.equal(source.controller.openPeer('binders', '/binders?project=p', null), true);
  assert.deepEqual(target.trace, ['focus']);
});

test('大屏链接校验端口、凭据、路径和焦点，保留项目参数', () => {
  const parse = panel().api.parseLoopbackBrowserUrls;
  for (const path of ['/', '/decks', '/binders']) {
    const urls = parse(origin + path + '?project=a%26b&card=old&deck=old&binder=old#old');
    assert.equal(urls.baseUrl, origin + '/?project=a%26b');
    assert.equal(urls.cardUrl(' A & B '), origin + '/?project=a%26b&card=A+%26+B');
    assert.equal(urls.decksUrl('A_1'), origin + '/decks?project=a%26b&deck=A_1');
    assert.equal(urls.decksUrl('../'), origin + '/decks?project=a%26b');
    for (const id of ['all', 'pool', 'decks', 'bd_0a']) assert.equal(urls.bindersUrl(id), origin + '/binders?project=a%26b&binder=' + id);
    for (const id of ['bd_a', 'bd_FF', '../']) assert.equal(urls.bindersUrl(id), origin + '/binders?project=a%26b');
    for (const name of ['', 'x'.repeat(201), 'x\ny', '\tcard', 'a\0b']) assert.equal(urls.cardUrl(name), urls.baseUrl);
  }
  for (const url of ['bad', origin + '/decks/', origin + '/binders/', origin + '/decks/x', 'https://127.0.0.1:90/decks',
    'http://localhost:90/decks', 'http://example.com:90/decks', 'http://127.0.0.1/decks',
    'http://127.0.0.1:0/decks', 'http://127.0.0.1:65536/decks', 'http://u:p@127.0.0.1:90/decks']) assert.equal(parse(url), null);
});

test('链接保留宿主同框导航、大屏外开、原生回退和命名窗口行为', () => {
  const top = panel(), frame = panel('card', { embedded: true });
  const wideUrl = origin + '/decks?project=p';
  for (const [controller, browserUrl, inPlace, href, target] of [
    [top.controller, wideUrl, true, '/decks?project=p', '_self'],
    [frame.controller, '', false, '/decks?project=p', '_self'],
    [frame.controller, wideUrl, false, wideUrl, '_blank'],
    [top.controller, '', false, '/decks?project=p', 'mtg-viewer:decks:p'],
    [undefined, '', false, '/decks?project=p', '_blank'],
  ]) {
    const link = { rel: 'noopener noreferrer', onclick() {}, removeAttribute(name) { delete this[name]; } };
    top.api.wirePeerLink(link, 'decks', { project: 'p', controller, browserUrl, inPlace });
    assert.equal(link.href, href);
    assert.equal(link.target, target);
    if (target === '_self') assert.ok(!link.rel && link.onclick === null);
    if (target === '_blank') assert.equal(link.rel, 'noopener noreferrer');
    if (target === 'mtg-viewer:decks:p') assert.equal(typeof link.onclick, 'function');
  }
});

function peerLink(page, options = {}) {
  const link = { rel: 'noopener noreferrer', removeAttribute(name) { delete this[name]; } };
  const events = [];
  page.api.wirePeerTarget(link, 'decks', {
    href: '/decks?project=p', controller: page.controller,
    onOpened: () => events.push('opened'), onSameWindowBlocked: () => events.push('blocked'), ...options,
  });
  assert.equal(link.rel, undefined);
  return { events, click(overrides) {
    const event = { button: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...overrides };
    link.onclick(event);
    return event.defaultPrevented;
  } };
}

test('普通点击复用就绪命名页，修饰键、中键和已取消的点击不触发处理', () => {
  const page = panel(), target = panel('decks');
  target.window.location.replace = () => target.trace.push('replace');
  page.window.open = (...args) => { page.trace.push(args); return target.window; };
  const { events, click } = peerLink(page);
  for (const key of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) assert.equal(click({ [key]: true }), false);
  assert.equal(click({ button: 1 }), false);
  assert.equal(click({ defaultPrevented: true }), true);
  assert.deepEqual(page.trace, []);
  assert.equal(click(), true);
  assert.deepEqual(page.trace, [['', target.window.name]]);
  assert.deepEqual(target.trace, ['focus']);
  assert.deepEqual(events, ['opened']);
  assert.equal(page.window.location.href, origin + '/');
});

test('命名窗口不可用时阻止原生导航，同源回退兼容有无 location.assign', () => {
  const blocked = [
    () => null, () => ({ closed: true }), () => ({}), () => ({ location: {} }),
    () => { throw new DOMException('denied', 'SecurityError'); },
    () => ({ location: { replace() {} } }),
    () => ({ location: { origin: 'null', href: 'about:blank', replace() { throw Error('denied'); } } }),
    () => {
      const win = { location: { origin: 'null', href: 'about:blank', replace() { win.closed = true; } } };
      return win;
    },
  ];
  for (const withAssign of [true, false]) {
    const page = panel(), { location } = page.window;
    const assigned = [];
    if (withAssign) location.assign = function(href) { assigned.push(href); this.href = href; };
    const { events, click } = peerLink(page);
    for (const open of blocked) {
      const calls = [];
      page.window.open = (...args) => { calls.push(args); return open(); };
      assert.equal(click(), true);
      assert.deepEqual(calls, [['', page.controller.windowTarget('decks')]]);
      assert.equal(location.href, origin + '/decks?project=p');
      location.href = origin + '/';
    }
    assert.equal(assigned.length, withAssign ? blocked.length : 0);
    assert.deepEqual(events, []);
  }
});

test('命名窗口就绪前在原 Location 上调用 replace，成功后聚焦', () => {
  const page = panel(), calls = [];
  const location = { origin: 'null', href: 'about:blank', replace(url) { calls.push([this === location, url]); } };
  page.window.open = () => ({ location, focus() { calls.push('focus'); } });
  const { click, events } = peerLink(page);
  assert.equal(click(), true);
  assert.deepEqual(calls, [[true, '/decks?project=p'], 'focus']);
  assert.deepEqual(events, ['opened']);
  assert.equal(page.window.location.href, origin + '/');
});

test('跨源同名窗口不写入不聚焦，包装后的 openPeer 仍优先另开同源页并断开 opener', () => {
  for (const denied of [false, true]) {
    const page = panel(), calls = [], touched = [];
    const foreign = {
      location: {
        get origin() {
          if (denied) throw new DOMException('denied', 'SecurityError');
          return 'https://foreign.example';
        },
        replace(url) { touched.push(url); },
        set href(url) { touched.push(url); },
      },
      focus() { touched.push('focus'); },
    };
    const alt = { closed: false, location: { origin }, opener: page.window, focus() { page.trace.push('focus'); } };
    page.window.open = (...args) => { calls.push(args); return args[1] === '_blank' ? alt : foreign; };
    const original = page.controller.openPeer;
    page.controller.openPeer = (...args) => { page.trace.push(args); return original(...args); };
    const { click, events } = peerLink(page, { canNavigateSameWindow: () => false });
    assert.equal(click(), true);
    assert.deepEqual(calls, [['', page.controller.windowTarget('decks')], [origin + '/decks?project=p', '_blank']]);
    assert.deepEqual(touched, []);
    assert.deepEqual(page.trace, [['decks', '/decks?project=p', null], 'focus']);
    assert.equal(alt.opener, null);
    assert.deepEqual(events, ['opened']);
    assert.equal(page.window.location.href, origin + '/');
  }
});

test('跨源冲突且无名窗口也被拦时才尝试同窗跳转，草稿可阻止跳转', () => {
  for (const fallback of [
    () => null, () => ({ closed: true }), () => { throw Error('denied'); },
    () => ({}), () => ({ closed: false }), () => ({ focus() {} }),
  ]) {
    const page = panel(), calls = [];
    page.window.open = (...args) => {
      calls.push(args);
      return args[1] === '_blank' ? fallback() : { get location() { throw new DOMException('denied', 'SecurityError'); } };
    };
    let dirty = true;
    const { click, events } = peerLink(page, { canNavigateSameWindow: () => !dirty });
    assert.equal(click(), true);
    assert.equal(page.window.location.href, origin + '/');
    assert.deepEqual(events, ['blocked']);
    dirty = false;
    assert.equal(click(), true);
    assert.equal(page.window.location.href, origin + '/decks?project=p');
    assert.deepEqual(events, ['blocked']);
    assert.equal(calls.length, 4);
  }
});

test('跨源、非 HTTP 和无效目标不能用于无名窗口或同窗回退', () => {
  for (const win of [null, { location: { origin: 'https://foreign.example' } }]) {
    const page = panel();
    page.window.open = (...args) => { page.trace.push(args); return win; };
    for (const href of ['//foreign.example/decks', 'data:text/plain,test', 'blob:' + origin + '/test', 'http://[']) {
      const { click, events } = peerLink(page, { href });
      assert.equal(click(), true);
      assert.deepEqual(events, []);
      assert.equal(page.window.location.href, origin + '/');
    }
    assert.ok(page.trace.every(([, name]) => name === page.controller.windowTarget('decks')));
  }
});

test('已销毁的控制器忽略导航，缺失 openPeer 时按拦截处理且不沿用旧失败原因', () => {
  const page = panel();
  const { click, events } = peerLink(page);
  page.controller.destroy();
  assert.equal(click(), true);
  assert.equal(page.window.location.href, origin + '/');
  assert.equal(page.controller.openPeer('decks', '/decks', null), false);
  delete page.controller.openPeer;
  assert.equal(click(), true);
  assert.equal(page.window.location.href, origin + '/decks?project=p');
  assert.deepEqual(events, []);
});
