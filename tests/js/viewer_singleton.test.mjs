import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../../plugins/mtg-card-viewer/core/public/viewer_singleton.js', import.meta.url), 'utf8');
const origin = 'http://127.0.0.1:49001';
const storageKey = 'mtg-viewer-owner:p:card';
const readyTarget = Symbol.for('mtg-viewer:ready-target');
const command = { type: 'command', scope: 'p', kind: 'decks', targetKind: 'card',
  id: 'sender', seq: 1, ts: 99, command: { action: 'focus_card', card: ' Sol Ring ' } };

// Delivery is queued, as in a browser. A channel only receives messages sent after it opens.
function browser() {
  const channels = new Set(), windows = new Set(), pending = [], messages = [], storage = new Map();
  function tab(id, kind = 'card', { scope = 'p', time = 100, frame, broadcast = true, readOnly, denied, canYield, initialCommand } = {}) {
    const listeners = new Map(), events = [], commands = [], names = [];
    const timers = new Map();
    let storageReads = 0;
    const win = {
      get name() { return names.at(-1) ?? 'original'; },
      set name(value) { names.push(value); },
      document: {}, crypto: { randomUUID: () => id },
      close() { events.push('close'); }, focus() { events.push('focus'); },
      location: { origin, pathname: kind === 'card' ? '/' : '/' + kind },
      addEventListener(k, f) { listeners.set(k, f); },
      removeEventListener(k) { listeners.delete(k); },
      setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
      clearTimeout(fn) { timers.delete(fn); },
      get localStorage() {
        storageReads++;
        if (denied) throw new DOMException('denied', 'SecurityError');
        return {
          getItem: key => storage.get(key) ?? null,
          setItem(key, value) {
            if (readOnly) throw Error('quota');
            storage.set(key, value);
            for (const other of windows) {
              if (other !== listeners && other.has('storage')) pending.push(() => other.get('storage')?.({ key, newValue: value }));
            }
          },
        };
      },
    };
    windows.add(listeners);
    win.top = frame ? {} : win;
    if (broadcast) win.BroadcastChannel = class {
      constructor(name) {
        if (broadcast === 'throws') throw Error('denied');
        this.name = name;
        channels.add(this);
      }
      close() { channels.delete(this); }
      postMessage(msg) {
        messages.push(structuredClone(msg));
        for (const c of channels) {
          if (c !== this && c.name === this.name) pending.push(() => channels.has(c) && c.onmessage({ data: msg }));
        }
      }
    };
    runInNewContext(script, { window: win, location: win.location, URL, URLSearchParams, Date: { now: () => time } });
    const api = win.MTGViewerSingleton;
    const controller = api.createController({ kind, scope, canYield, initialCommand,
      onSuspend: () => events.push('suspend'), onResume: () => events.push('resume'),
      onDormantChange: (d, info) => events.push(info?.reason ?? d), onCommand: cmd => commands.push(structuredClone(cmd)),
    });
    return { win, controller, api, events, names, listeners, commands, timers,
      get storageReads() { return storageReads; } };
  }
  function flush() {
    let count = 0;
    while (pending.length) {
      assert.ok(++count < 500, 'message delivery converges');
      pending.shift()();
    }
  }
  function dispatch(data) { for (const c of channels) c.onmessage({ data }); }
  return { tab, flush, dispatch, channels, messages, storage };
}

function settleProbe(page) {
  assert.deepEqual([...page.timers.values()], [80]);
  const [timeout] = page.timers.keys();
  page.timers.delete(timeout);
  timeout();
}

test('双页共存，项目隔离，同类新页接管、休眠拒收指令、手动接管', () => {
  const b = browser(), card = b.tab('first'), decks = b.tab('decks', 'decks'), other = b.tab('other', 'card', { scope: 'q' });
  b.flush();
  assert.ok([card, decks, other].every(t => !t.controller.isDormant()));
  const next = b.tab('second');
  b.flush();
  assert.deepEqual(card.events, ['suspend', true, 'close']);
  assert.equal(card.win.name, '');
  assert.ok([decks, other, next].every(t => !t.controller.isDormant()));
  b.dispatch(command);
  b.dispatch({ ...command, ownerId: 'first' });
  assert.deepEqual(next.commands, []);
  b.dispatch({ ...command, ownerId: 'second' });
  assert.deepEqual(card.commands, []);
  assert.deepEqual(other.commands, []);
  assert.deepEqual(next.commands, [{ action: 'focus_card', card: 'Sol Ring' }]);
  card.controller.reclaim();
  b.flush();
  assert.equal(card.win.name, 'mtg-viewer:card:p');
  assert.deepEqual(card.events.slice(-2), [false, 'resume']);
  assert.ok(next.controller.isDormant());
  assert.equal(card.controller.windowTarget('decks'), 'mtg-viewer:decks:p');
  assert.equal(card.api.windowTarget('card', 'a b'), 'mtg-viewer:card:a_20b');
  assert.equal(card.api.windowTarget('invalid'), '');
});

test('并发相同序号时，先比较时间戳，再比较实例 ID', () => {
  for (const [firstId, secondId, time] of [['z', 'a', 101], ['a', 'z', 100]]) {
    const b = browser(), first = b.tab(firstId);
    b.storage.clear();
    const second = b.tab(secondId, 'card', { time });
    // Both tabs claimed without observing the other. Deliver both initial claims.
    for (const msg of b.messages.slice()) b.dispatch(msg);
    b.flush();
    assert.ok(first.controller.isDormant());
    assert.equal(second.controller.isDormant(), false);
    assert.equal(b.messages.filter(m => m.type === 'claim').length, 2);
  }
});

test('存储被清空或拒写后，新实例通过 owner 应答以上一序号加一接管', () => {
  for (const readOnly of [false, true]) {
    const b = browser(), old = b.tab('old');
    old.controller.reclaim();
    b.storage.clear();
    const next = b.tab('new', 'card', { readOnly });
    b.flush();
    assert.deepEqual(b.messages.map(m => [m.type, m.seq]), [
      ['claim', 1], ['claim', 2], ['claim', 1], ['owner', 2], ['claim', 3],
    ]);
    assert.ok(old.controller.isDormant());
    assert.equal(next.controller.isDormant(), false);
  }
});

test('消息字段、定向所有者与指令校验，较新的 owner 最多触发三次重试', () => {
  const b = browser(), page = b.tab('receiver');
  for (const changes of [
    { type: 'other' }, { scope: 'wrong' }, { kind: 'bad' }, { targetKind: 'bad' }, { id: '' },
    { id: 'x'.repeat(129) }, { seq: NaN }, { seq: -1 }, { seq: 1.5 }, { ts: Infinity },
    { ownerId: '' }, { ownerId: 'another' }, { command: { action: 'other' } },
    { command: { action: 'focus_card', card: 'x'.repeat(201) } },
    { command: { action: 'focus_card', card: 'x\ny' } }, { command: { action: 'focus_deck', deckId: '/' } },
  ]) b.dispatch({ ...command, ownerId: 'receiver', ...changes });
  assert.deepEqual(page.commands, []);
  for (const seq of [5, 10, 15, 20]) b.dispatch({ ...command, type: 'owner', kind: 'card', seq });
  assert.deepEqual(b.messages.map(m => m.seq), [1, 6, 11, 16]);
});

test('嵌入帧只转发生命周期，顶层页独立接管', () => {
  const b = browser(), first = b.tab('first');
  const storageBefore = [...b.storage], messagesBefore = b.messages.length;
  const frame = b.tab('frame', 'card', { frame: true });
  frame.win.open = assert.fail;
  assert.equal(frame.controller.isTopLevel(), false);
  assert.equal(frame.controller.openPeer('decks', '/decks', {}), false);
  frame.controller.reclaim();
  b.flush();
  assert.equal(b.messages.length, messagesBefore);
  assert.deepEqual([...b.storage], storageBefore);
  assert.equal(b.channels.size, 1);
  assert.deepEqual([...frame.listeners.keys()], ['pagehide', 'pageshow']);
  assert.ok(!first.controller.isDormant());
  assert.deepEqual(first.events, []);
  const next = b.tab('new'); b.flush();
  assert.ok(first.controller.isDormant());
  assert.ok(!next.controller.isDormant());
  assert.ok(!frame.controller.isDormant());
  assert.deepEqual(frame.events, []);
  for (const event of ['pagehide', 'pagehide', 'pageshow', 'pageshow']) frame.listeners.get(event)();
  frame.controller.destroy();
  assert.deepEqual(frame.events, ['suspend', 'resume', 'suspend']);
  assert.equal(frame.listeners.size, 0);
  assert.equal(frame.storageReads, 0);
  assert.equal(readyTarget in frame.win.document, false);
  assert.ok(b.messages.every(m => m.id !== 'frame'));
  assert.deepEqual(frame.names, []);
});

test('pagehide 保留序号并关闭通道，BFCache 恢复时核对所有者', () => {
  for (const takeover of [true, false]) {
    const b = browser(), page = b.tab('one');
    assert.deepEqual([...page.listeners.keys()], ['pagehide', 'pageshow']);
    page.listeners.get('pagehide')();
    assert.equal(b.channels.size, 0);
    assert.deepEqual(JSON.parse(b.storage.get(storageKey)), { id: '', seq: 1, ts: 100 });
    assert.equal(b.messages.at(-1).type, 'release');
    if (takeover) b.tab('two');
    page.listeners.get('pageshow')();
    page.listeners.get('pageshow')();
    assert.equal(page.controller.isDormant(), takeover);
    assert.equal(page.win.name, takeover ? '' : 'mtg-viewer:card:p');
    assert.deepEqual(page.events, takeover ? ['suspend', true] : ['suspend', 'resume']);
    assert.equal(b.messages.at(-1).id, takeover ? 'two' : 'one');
    assert.equal(b.messages.at(-1).seq, 2);
    page.controller.destroy();
    assert.equal(page.listeners.size, 0);
  }
});

test('存储被拒或清空时，缓存恢复页保持暂停并向活跃顶层页让权', () => {
  for (const denied of [true, false]) {
    const b = browser(), old = b.tab('old', 'card', { denied });
    old.listeners.get('pagehide')();
    assert.equal(b.messages.at(-1).type, 'release');
    const next = b.tab('new', 'card', { denied });
    b.storage.clear();
    const before = b.messages.length;
    old.listeners.get('pageshow')();
    b.dispatch({ ...command, ownerId: 'old' });
    assert.deepEqual(old.commands, []);
    assert.deepEqual(old.events, ['suspend']);
    b.flush();
    assert.deepEqual(b.messages.slice(before).map(m => [m.type, m.id]), [['probe', 'old'], ['owner', 'new']]);
    assert.deepEqual(old.events, ['suspend']);
    settleProbe(old);
    assert.deepEqual(old.events, ['suspend', true]);
    assert.ok(old.controller.isDormant());
    assert.equal(old.win.name, '');
    assert.equal(old.timers.size, 0);
    assert.ok(!next.controller.isDormant());
    assert.deepEqual(next.events, []);
  }
});

test('存储被拒且没有同类页应答时，探测超时才恢复订阅', () => {
  const b = browser(), old = b.tab('old', 'card', { denied: true });
  old.listeners.get('pagehide')();
  b.tab('deck', 'decks', { denied: true });
  old.listeners.get('pageshow')();
  old.listeners.get('pageshow')();
  b.flush();
  assert.deepEqual(old.events, ['suspend']);
  assert.equal(b.messages.at(-1).type, 'probe');
  settleProbe(old);
  assert.equal(b.messages.at(-1).type, 'claim');
  assert.equal(b.messages.at(-1).id, 'old');
  assert.deepEqual(old.events, ['suspend', 'resume']);
});

test('同类页声明等到探测结束才生效，再次隐藏、手动接管或销毁会取消探测', () => {
  for (const end of ['claim', 'pagehide', 'reclaim', 'destroy']) {
    const b = browser(), old = b.tab('old', 'card', { denied: true });
    old.listeners.get('pagehide')();
    old.listeners.get('pageshow')();
    assert.equal(old.timers.size, 1);
    if (end === 'claim') {
      b.tab('new', 'card', { denied: true }); b.flush();
      assert.deepEqual(old.events, ['suspend']);
      settleProbe(old);
      assert.ok(old.controller.isDormant());
    } else if (end === 'pagehide') old.listeners.get('pagehide')();
    else old.controller[end]();
    assert.equal(old.timers.size, 0);
    assert.equal(old.events.includes('resume'), end === 'reclaim');
  }
});

for (const mode of ['missing', 'throwing']) {
  test(`探测计时器 ${mode} 时立即休眠，仍可手动接管`, () => {
    const b = browser(), page = b.tab('old', 'card', { denied: true });
    page.listeners.get('pagehide')();
    page.win.setTimeout = mode === 'missing' ? undefined : () => { throw Error('denied'); };
    page.listeners.get('pageshow')();
    assert.ok(page.controller.isDormant());
    assert.deepEqual(page.events, ['suspend', true]);
    assert.equal(page.win.name, '');
    page.controller.reclaim();
    assert.equal(page.controller.isDormant(), false);
    assert.deepEqual(page.events, ['suspend', true, false, 'resume']);
    assert.equal(b.messages.at(-1).type, 'claim');
  });
}

test('探测发送失败时立即恢复，并清除编号为零的计时器', () => {
  const b = browser(), page = b.tab('old', 'card', { broadcast: false, readOnly: true });
  const cleared = [];
  page.listeners.get('pagehide')();
  page.win.setTimeout = () => 0;
  page.win.clearTimeout = id => cleared.push(id);
  page.listeners.get('pageshow')();
  assert.deepEqual(cleared, [0]);
  assert.deepEqual(page.events, ['suspend', 'resume']);
  assert.equal(page.win.document[readyTarget].id, 'old');
});

test('同类页在探测期间应答后立即隐藏，恢复页在超时后接管', () => {
  const b = browser(), old = b.tab('old', 'card', { denied: true });
  old.listeners.get('pagehide')();
  const next = b.tab('new', 'card', { denied: true });
  const before = b.messages.length;
  old.listeners.get('pageshow')();
  b.flush();
  next.listeners.get('pagehide')();
  b.flush();
  assert.deepEqual(b.messages.slice(before).map(m => [m.type, m.id]), [
    ['probe', 'old'], ['owner', 'new'], ['release', 'new'],
  ]);
  assert.deepEqual(old.events, ['suspend']);
  settleProbe(old);
  assert.deepEqual(old.events, ['suspend', 'resume']);
  assert.equal(old.controller.isDormant(), false);
  assert.equal(b.messages.at(-1).type, 'claim');
  assert.equal(old.win.document[readyTarget].id, 'old');
});

test('存储可读但拒写时，应答页隐藏仍发出 release，恢复页在超时后接管', () => {
  const b = browser();
  b.storage.set(storageKey, JSON.stringify({ id: '', seq: 0, ts: 50 }));
  const old = b.tab('old', 'card', { readOnly: true, time: 100 });
  old.listeners.get('pagehide')();
  const next = b.tab('new', 'card', { readOnly: true, time: 101 });
  old.listeners.get('pageshow')();
  assert.equal(old.timers.size, 1);
  b.flush();
  next.listeners.get('pagehide')();
  b.flush();
  assert.equal(b.messages.at(-1).type, 'release');
  assert.equal(b.messages.at(-1).id, 'new');
  settleProbe(old);
  assert.equal(old.controller.isDormant(), false);
  assert.deepEqual(old.events, ['suspend', 'resume']);
});

test('探测期间应答页被更新页接管且后者随即隐藏，恢复页在超时后接管', () => {
  const b = browser(), old = b.tab('old', 'card', { denied: true, time: 100 });
  old.listeners.get('pagehide')();
  const mid = b.tab('mid', 'card', { denied: true, time: 101 });
  old.listeners.get('pageshow')();
  b.flush();
  const latest = b.tab('latest', 'card', { denied: true, time: 102 });
  b.flush();
  assert.ok(mid.controller.isDormant());
  latest.listeners.get('pagehide')();
  b.flush();
  settleProbe(old);
  assert.equal(old.controller.isDormant(), false);
  assert.deepEqual(old.events, ['suspend', 'resume']);
  assert.equal(old.win.document[readyTarget].id, 'old');
});

test('复用命名页并定向聚焦，排除休眠缓存，空白窗口导航及拦截回退', () => {
  const b = browser(), a = b.tab('card'), d = b.tab('deck', 'decks');
  b.flush();
  let target = d.win, opens = 0;
  a.win.open = (url, name) => {
    opens++; assert.equal(url, ''); assert.equal(name, d.controller.windowTarget('decks')); return target;
  };
  const cmd = { action: 'focus_deck', deckId: 'A_1' }, url = '/decks?deck=A_1';
  const click = () => a.controller.openPeer('decks', url, cmd);
  assert.ok(click()); assert.ok(click()); b.flush();
  assert.equal(opens, 1);
  assert.deepEqual(d.commands, [cmd, cmd]);
  assert.deepEqual(d.events, ['focus', 'focus']);
  assert.equal(b.messages.at(-1).ownerId, 'deck');
  // Reload retains name and path while the replacement document is still loading its script.
  d.listeners.get('pagehide')(); b.flush();
  d.win.document = {};
  const replacements = [];
  d.win.location.replace = href => replacements.push(href);
  const before = b.messages.length;
  target = null; // New opens are blocked while the cached peer reloads.
  assert.ok(click());
  assert.equal(opens, 1);
  assert.deepEqual(replacements, [url]);
  assert.equal(d.events.at(-1), 'focus');
  assert.equal(b.messages.length, before);
  d.win.name = '';
  const visits = [];
  target = { location: { origin: 'null', pathname: 'blank', replace: href => visits.push(href) },
    focus: () => visits.push('focus') };
  assert.ok(click());
  assert.deepEqual(visits, [url, 'focus']);
  target = null;
  assert.equal(click(), false);
});

test('套牌页重载后，缓存窗口使用新文档实例接收指令', () => {
  const b = browser(), source = b.tab('source'), old = b.tab('old', 'decks');
  let current = old.win;
  const proxy = new Proxy({}, { get: (_, key) => current[key] });
  source.win.open = () => proxy;
  const cmd = { action: 'focus_deck', deckId: 'A' };
  const click = () => source.controller.openPeer('decks', '/decks?deck=A', cmd);
  assert.ok(click()); b.flush();
  assert.deepEqual(old.commands, [cmd]);
  old.listeners.get('pagehide')();
  assert.equal(old.win.document[readyTarget], null);
  const next = b.tab('new', 'decks');
  current = next.win;
  source.win.open = assert.fail;
  assert.ok(click());
  assert.equal(b.messages.at(-1).ownerId, 'new');
  b.flush();
  assert.deepEqual(next.commands, [cmd]);
  assert.deepEqual(old.commands, [cmd]);
});

test('存储被拒时，后开的单卡页仍能从套牌文档读取实例 ID', () => {
  const b = browser(), deck = b.tab('first', 'decks', { denied: true });
  const source = b.tab('later', 'card', { denied: true });
  source.win.open = () => deck.win;
  const cmd = { action: 'focus_deck', deckId: 'A' };
  assert.ok(source.controller.openPeer('decks', '/decks?deck=A', cmd));
  assert.equal(b.messages.at(-1).ownerId, 'first');
  b.flush();
  assert.deepEqual(deck.commands, [cmd]);
});

test('跨源、非空白不透明源和 location 读取被拒的窗口均拒绝导航', () => {
  const page = browser().tab('card'), visits = [];
  const location = { replace: url => visits.push(url) };
  const denied = () => { throw new DOMException('denied', 'SecurityError'); };
  for (const win of [
    { location: { ...location, origin: 'https://example.com' } },
    { location: { ...location, origin: 'null', pathname: '/decks' } },
    { get location() { return denied(); } },
    { location: { ...location, origin, get href() { return denied(); } } },
  ]) {
    page.win.open = () => win;
    assert.equal(page.controller.openPeer('decks', '/decks', {}), false);
    assert.deepEqual(visits, []);
  }
});

test('storage 传输接管，拒绝重复 nonce，最多保留最近 64 条', () => {
  const b = browser(), first = b.tab('one', 'card', { broadcast: false });
  const next = b.tab('two', 'card', { broadcast: 'throws' });
  b.flush();
  assert.ok(first.controller.isDormant());
  const send = nonce => next.listeners.get('storage')({ key: 'mtg-viewer-msg:p',
    newValue: JSON.stringify({ ...command, ownerId: 'two', _nonce: nonce }) });
  send('first'); send('first');
  assert.equal(next.commands.length, 1);
  for (let i = 0; i < 64; ++i) send(String(i));
  send('first');
  assert.equal(next.commands.length, 66);
});

test('宿主拒绝存储、通道或窗口操作时页面仍可用', () => {
  const b = browser(), page = b.tab('one', 'card', { denied: true, broadcast: 'throws' });
  page.win.open = () => { throw new DOMException('denied', 'SecurityError'); };
  assert.equal(page.controller.openPeer('decks', '/decks', {}), false);
  page.win.open = () => ({ location: { replace(href) { assert.equal(href, '/decks'); } } });
  assert.ok(page.controller.openPeer('decks', '/decks', {}));
  page.listeners.get('pagehide')(); page.listeners.get('pageshow')();
  const win = {};
  for (const key of ['top', 'crypto', 'localStorage', 'name', 'open', 'BroadcastChannel', 'addEventListener']) {
    Object.defineProperty(win, key, { get() { throw new DOMException('denied', 'SecurityError'); } });
  }
  runInNewContext(script, { window: win });
  const ctrl = win.MTGViewerSingleton.createController({ kind: 'card' });
  assert.equal(ctrl.isTopLevel(), false);
  ctrl.reclaim(); ctrl.destroy();
});

test('loopback 端口、路径与凭据白名单，保留项目并独立编码牌名', () => {
  const { parseLoopbackBrowserUrls: parse } = browser().tab('one').api;
  const urls = parse(origin + '/decks?project=a%26b&deck=old#old');
  assert.equal(urls.baseUrl, origin + '/?project=a%26b');
  assert.equal(urls.decksUrl('A_1'), origin + '/decks?project=a%26b&deck=A_1');
  assert.equal(urls.decksUrl('../'), origin + '/decks?project=a%26b');
  assert.equal(urls.cardUrl(' A & B '), origin + '/?project=a%26b&card=A+%26+B');
  for (const raw of ['', 'x'.repeat(201), 'x\ny', '\tcard', 'a\0b']) assert.ok(!new URL(urls.cardUrl(raw)).searchParams.has('card'));
  for (const raw of ['bad', origin + '/decks/', origin + '/binders/', origin + '/decks/x', 'https://127.0.0.1:90/decks',
    'http://localhost:90/decks', 'http://example.com:90/decks', 'http://127.0.0.1/decks',
    'http://127.0.0.1:0/decks', 'http://127.0.0.1:65536/decks', 'http://u:p@127.0.0.1:90/decks']) assert.equal(parse(raw), null, raw);
});

test('三页并存，各入口只保留项目参数，牌册位置使用独立路径', () => {
  const b = browser();
  const tabs = ['card', 'decks', 'binders'].map(kind => b.tab(kind, kind));
  b.flush();
  assert.ok(tabs.every(t => !t.controller.isDormant()));
  for (const path of ['/', '/decks', '/binders']) {
    const urls = tabs[0].api.parseLoopbackBrowserUrls(origin + path + '?binder=old&deck=x&project=p&card=y#hash');
    assert.equal(urls.cardUrl(), origin + '/?project=p');
    assert.equal(urls.decksUrl(), origin + '/decks?project=p');
    for (const id of ['all', 'pool', 'decks', 'bd_0a']) assert.equal(urls.bindersUrl(id), origin + '/binders?project=p&binder=' + id);
    for (const id of ['bd_a', 'bd_FF', '../']) assert.equal(urls.bindersUrl(id), origin + '/binders?project=p');
  }
});

for (const binderId of ['pool','decks']) test('新页将聚焦意图交给有草稿的牌册；恢复的草稿页保留为休眠页 · '+binderId, () => {
  const b = browser();
  const dirty = b.tab('editing', 'binders', { canYield: () => false });
  const command = { action: 'focus_binder', binderId };
  const opened = b.tab('new', 'binders', { initialCommand: command });
  b.flush();
  assert.deepEqual(dirty.events, []);
  assert.deepEqual(dirty.commands, [command]);
  assert.deepEqual(opened.events, ['suspend', 'peer_dirty', 'close']);
  dirty.listeners.get('pagehide')();
  const other = b.tab('owner', 'binders');
  dirty.listeners.get('pageshow')();
  b.flush();
  assert.ok(!other.controller.isDormant());
  assert.ok(dirty.controller.isDormant());
  assert.deepEqual(dirty.events, ['suspend', 'superseded_dirty']);
});

test('wirePeerLink 在 inPlace=true 时强制走同源 _self 切换并清除 rel 与 onclick', () => {
  const b = browser(), page = b.tab('card', 'card');
  const link = {
    href: '', target: '_blank', rel: 'noopener noreferrer', onclick: () => {},
    removeAttribute(name) { delete this[name]; },
  };
  page.api.wirePeerLink(link, 'decks', {
    project: 'p', browserUrl: origin + '/decks?project=p', controller: page.controller, inPlace: true,
  });
  assert.equal(link.href, '/decks?project=p');
  assert.equal(link.target, '_self');
  assert.equal(link.rel, undefined);
  assert.equal(link.onclick, null);
});

test('wirePeerLink 在嵌入帧内未开 inPlace 时也走 _self，帧内无法开弹窗', () => {
  const b = browser(), frame = b.tab('frame', 'card', { frame: true });
  const link = {
    href: '', target: '_blank', rel: 'noopener noreferrer', onclick: () => {},
    removeAttribute(name) { delete this[name]; },
  };
  frame.api.wirePeerLink(link, 'decks', { project: 'p', browserUrl: '', controller: frame.controller });
  assert.equal(frame.controller.isTopLevel(), false);
  assert.equal(link.href, '/decks?project=p');
  assert.equal(link.target, '_self');
  assert.equal(link.rel, undefined);
  assert.equal(link.onclick, null);
});

test('wirePeerLink 在嵌入帧内仍保留 loopback 外开，宿主显式大屏不受影响', () => {
  const b = browser(), frame = b.tab('frame', 'card', { frame: true });
  const link = {
    href: '', target: '', rel: '', onclick: () => {},
    removeAttribute(name) { delete this[name]; },
  };
  frame.api.wirePeerLink(link, 'decks', {
    project: 'p', browserUrl: origin + '/decks?project=p', controller: frame.controller,
  });
  assert.equal(link.href, origin + '/decks?project=p');
  assert.equal(link.target, '_blank');
  assert.equal(link.rel, 'noopener noreferrer');
});

test('wirePeerLink 在顶层页仍走单例窗口目标，不因帧内兜底而改变', () => {
  const b = browser(), page = b.tab('card', 'card');
  const link = {
    href: '', target: '', rel: '', onclick: () => {},
    removeAttribute(name) { delete this[name]; },
  };
  page.api.wirePeerLink(link, 'decks', { project: 'p', browserUrl: '', controller: page.controller });
  assert.equal(page.controller.isTopLevel(), true);
  assert.equal(link.href, '/decks?project=p');
  assert.equal(link.target, 'mtg-viewer:decks:p');
  assert.equal(typeof link.onclick, 'function');
});

test('wirePeerLink 在缺少 controller 时保持 _blank 外开', () => {
  const b = browser(), page = b.tab('card', 'card');
  const link = {
    href: '', target: '', rel: '', onclick: () => {},
    removeAttribute(name) { delete this[name]; },
  };
  page.api.wirePeerLink(link, 'decks', { project: 'p', browserUrl: '' });
  assert.equal(link.href, '/decks?project=p');
  assert.equal(link.target, '_blank');
  assert.equal(link.rel, 'noopener noreferrer');
});
