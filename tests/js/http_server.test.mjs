import test from 'node:test';
import assert from 'node:assert/strict';
import { request, Server } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { startHttp, preferredPort } from '../../plugins/mtg-card-viewer/server/http_server.mjs';
import { SessionMentions } from '../../plugins/mtg-card-viewer/server/session_mentions.mjs';
import { enrichBatch } from '../../plugins/mtg-card-viewer/core/binder_payload.mjs';
import { enrichDeckPayload, validateDeckPayload } from '../../plugins/mtg-card-viewer/core/deck_payload.mjs';
import { createApi } from '../../plugins/mtg-card-viewer/core/api_handlers.mjs';
import { VaultClient } from '../../plugins/mtg-card-viewer/core/vault_client.mjs';
import { CardMatcher } from '../../plugins/mtg-card-viewer/core/card_matcher.mjs';
import { CacheStore } from '../../plugins/mtg-card-viewer/core/cache_store.mjs';

const emptySnapshot = { focus: { card: null, seq: 0 }, deck_focus: { deck_id: '', seq: 0 },
  binder_focus: { binder_id: '', seq: 0 }, mentions_version: 0 };
const eventFrame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';

test('项目端口冲突回退、HTML 注入、跨项目及跨站校验和连续刷新', async t => {
  const projectId = 'a5cd01234567';
  const api = {routes:new Map([
    ['GET /api/card',()=>({ok:true})],['POST /api/mentions/extract',()=>({cards:[]})],
  ])};
  const first = await startHttp({projectId,api,allowedOrigins:'https://preview.example'});
  t.after(()=>first.server.close());
  assert.equal(first.server.address().address,'127.0.0.1');
  assert.equal(first.server.address().port,preferredPort(projectId));
  let runtimeError;
  const second = await startHttp({projectId,api,onError:error => { runtimeError = error; }});
  const socketError = new Error('socket');
  second.server.emit('error', socketError);
  assert.equal(runtimeError, socketError);
  assert.equal(first.portFallback, false);
  assert.equal(second.portFallback, true);
  assert.equal(second.port, second.server.address().port);
  assert.equal(second.preferredPort, first.port);
  t.after(()=>second.server.close());
  assert.notEqual(first.baseUrl,second.baseUrl);
  const url = first.baseUrl;
  const page = await (await fetch(url+'/?project='+projectId)).text();
  const token = page.match(/name="viewer-token" content="([a-f0-9]{64})"/)[1];
  assert.match(page,new RegExp('src="/app.js\\?v=[^"]+project='+projectId));
  assert.doesNotMatch(page,new RegExp('[?&]token='+token));
  const conflict = await fetch(url+'/?project=other');
  assert.equal(conflict.status,409); assert.match(await conflict.text(), /该链接属于另一项目/);
  assert.equal((await fetch(url+'/api/card?project=other')).status,409);
  const deckPage = await (await fetch(url+'/decks?project='+projectId)).text();
  assert.ok(deckPage.includes('name="viewer-token" content="'+token+'"'));
  for (const asset of ['tag_utils.js','decks.js','decks.css']) assert.ok(deckPage.includes('/'+asset+'?v='));
  const binderPage = await (await fetch(url+'/binders?project='+projectId)).text();
  for (const document of [page, deckPage, binderPage]) {
    assert.match(document, /src="\/viewer_fullscreen\.js\?v=[^"]+"/);
    assert.match(document, /href="\/styles\.css\?v=[^"]+"/);
    const src = document.match(/src="(\/viewer_singleton\.js\?v=[\d.]+&amp;project=[^"]+)"/)[1];
    const response = await fetch(url + src.replace('&amp;', '&'));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /application\/javascript/);
    assert.match(await response.text(), /window\.MTGViewerSingleton/);
    assert.ok(document.indexOf(src) < document.search(/src="\/(?:app|decks|binders)\.js/));
  }
  for (const path of ['/decks','/decks.js','/decks.css','/viewer_singleton.js']) {
    const res = await fetch(url+path+'?project=other');
    assert.equal(res.status,409);
    assert.ok(res.headers.get('content-type').includes(path === '/decks' ? 'text/html' : 'application/json'));
  }
  const badHost = await new Promise((resolve,reject)=>{
    const req = request(url,{headers:{Host:'foreign.example'}},res=>{res.resume();resolve(res.statusCode)});
    req.on('error',reject);req.end();
  });
  assert.equal(badHost,403);
  const post = headers=>fetch(url+'/api/mentions/extract',{method:'POST',headers,body:'{"text":"Test"}'});
  assert.equal((await post({'Sec-Fetch-Site':'cross-site'})).status,403);
  assert.equal((await post({'X-Viewer-Token':token})).status,200);
  assert.equal((await post({'Sec-Fetch-Site':'same-origin'})).status,200);
  assert.equal((await post({Origin:'https://preview.example'})).headers.get('access-control-allow-origin'),'https://preview.example');
  const force = headers=>fetch(url+'/api/card?name=Test&refresh=1',{headers});
  assert.equal((await force({})).status,403);
  assert.equal((await force({'X-Viewer-Token':token})).status,200);
  assert.equal((await force({'Sec-Fetch-Site':'none'})).status,200);
});

test('D4 同牌连续刷新卡面后立即刷新裁定均返回 200', async t => {
  const id = '00000000-1234-5678-abcd-000000000001';
  const calls = [];
  let ready = 0;
  const api = createApi({
    vault: { dictionary: [], lookupCard: async () => ({}) },
    scryfall: {
      async getCardDetails(name, options) { calls.push([name, options]); return { id, en_name: name }; },
      async getCardRulings(id, options) { calls.push([id, options]); return []; },
    },
    ensureReady() { ready++; },
  });
  const http = await startHttp({ projectId: 'd400', api, token: 'fixture' });
  t.after(() => http.server.close());
  const refresh = query => fetch(http.baseUrl + '/api/' + query + '&refresh=1', { headers: { 'X-Viewer-Token': 'fixture' } });
  assert.equal((await refresh('card?name=')).status, 400);
  assert.equal((await refresh('rulings?id=')).status, 400);
  assert.equal(ready, 0);
  for (const query of ['card?name=Opt', 'card?name=Opt', 'rulings?id=' + id + '&name=Opt']) {
    assert.equal((await refresh(query)).status, 200);
  }
  assert.equal(ready, 3);
  assert.deepEqual(calls, ['Opt', 'Opt', id].map(value => [value, { refresh: true }]));
});

test('卡面翻译接口已移除，项目面板请求返回 404', async t => {
  const projectId = 'b6de01234568';
  const http = await startHttp({ projectId, api: createApi({ projectId }) });
  t.after(() => http.server.close());
  const response = await fetch(http.baseUrl + '/api/translate-rules?project=' + projectId + '&name=Deadpool', {
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: '未知接口' });
});

test('提及持久化、按项目与进程实例隔离、中文提取及清空', t=>{
  const cache = mkdtempSync(join(tmpdir(),'wb-session-')); t.after(()=>rmSync(cache,{recursive:true,force:true}));
  const a = new SessionMentions(cache,'aaaa'), b = new SessionMentions(cache,'aaaa');
  const other = new SessionMentions(cache,'bbbb',a.id);
  const matcher = new CardMatcher([{en_name:'Sol Ring',zh_name:'阳光戒'}]);
  a.extractAndRecord('阳光戒 (Sol Ring)',matcher);
  assert.equal(a.listMentions()[0].mentions,1); assert.equal(a.listMentions()[0].source,'paste');
  assert.deepEqual(new SessionMentions(cache,'aaaa',a.id).listMentions(),a.listMentions());
  assert.deepEqual(b.listMentions(),[]); assert.deepEqual(other.listMentions(),[]);
  a.clearMentions(); assert.deepEqual(a.listMentions(),[]);
});

test('D7 同会话实例合并提及增量、保留清空结果且三类焦点独立递增', t => {
  const cache = mkdtempSync(join(tmpdir(), 'wb-shared-session-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const open = () => new SessionMentions(cache, 'aaaa', 'shared');
  const a = open(), b = open();
  a.recordMentions(['X'], 'tool');
  b.recordMentions(['X'], 'tool');
  const [x] = open().listMentions();
  assert.deepEqual(x, { en_name: 'X', source: 'tool', mentions: 2, first_step: 1, last_step: 2, last_order: 0 });
  a.clearMentions();
  assert.equal(b.listMentions()[0].mentions, 2);
  b.recordMentions(['Y'], 'tool');
  assert.deepEqual(open().listMentions(), [
    { en_name: 'Y', source: 'tool', mentions: 1, first_step: 4, last_step: 4, last_order: 0 },
  ]);
  assert.equal(open().state.cleared, 1);

  for (const [set, get, key] of [
    ['setFocus', 'getFocus', 'card'],
    ['setDeckFocus', 'getDeckFocus', 'deck_id'],
    ['setBinderFocus', 'getBinderFocus', 'binder_id'],
  ]) {
    for (const [i, instance] of [a, b, a, b].entries()) {
      const id = key + '-' + i;
      instance[set](id);
      const saved = open()[get]();
      assert.equal(saved[key], id);
      assert.equal(saved.seq, i + 1);
      assert.deepEqual(instance[get](), saved);
    }
  }
  assert.equal(open().listMentions()[0].en_name, 'Y');
});

test('多进程同时登记不丢提及，改焦点不回退清空计数或恢复旧牌', { timeout: 15000 }, async t => {
  const cache = mkdtempSync(join(tmpdir(), 'wb-concurrent-session-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const moduleUrl = new URL('../../plugins/mtg-card-viewer/server/session_mentions.mjs', import.meta.url);
  const rounds = 20;
  const script = `
    import { SessionMentions } from ${JSON.stringify(moduleUrl.href)};
    const [cache, action, id, rounds] = process.argv.slice(1);
    const session = new SessionMentions(cache, 'aaaa', 'shared');
    // Widen the read/write gap so both processes contend even on fast disks.
    const read = session.readState.bind(session);
    const pause = new Int32Array(new SharedArrayBuffer(4));
    session.readState = () => {
      const state = read();
      Atomics.wait(pause, 0, 0, 2);
      return state;
    };
    process.once('message', () => {
      for (let i = 0; i < rounds; i++) {
        if (action === 'record') session.recordMentions(['X', id + '-' + i], 'tool');
        if (action === 'focus') session.setDeckFocus(String(i));
        if (action === 'clear') session.clearMentions();
      }
      process.disconnect();
    });
    process.send('ready');
  `;
  async function race(...actions) {
    const children = actions.map((action, i) => spawn(process.execPath,
      ['--input-type=module', '-e', script, cache, action, String(i), String(rounds)],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
    const exits = children.map(child => once(child, 'exit'));
    try {
      await Promise.all(children.map((child, i) => Promise.race([
        once(child, 'message'), exits[i].then(() => { throw new Error('子进程提前退出'); }),
      ])));
      for (const child of children) child.send('start');
      for (const result of await Promise.all(exits)) assert.deepEqual(result, [0, null]);
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
    }
  }
  const session = new SessionMentions(cache, 'aaaa', 'shared');
  await race('record', 'record');
  const { cards, version } = session.readState();
  assert.equal(version, 2 * rounds);
  assert.equal(cards.length, 2 * rounds + 1);
  assert.equal(cards.find(c => c.en_name === 'X').mentions, 2 * rounds);
  await race('clear', 'focus');
  const state = session.readState();
  assert.deepEqual(state.cards, []);
  assert.equal(state.cleared, rounds);
  assert.equal(state.deck_focus.seq, rounds);
  assert.equal(state.version, 4 * rounds);
  assert.equal(existsSync(session.lockPath), false);
});

test('会话锁回收退出进程和过期残锁，活锁超时拒写且只释放自己的锁', t => {
  const cache = mkdtempSync(join(tmpdir(), 'wb-session-lock-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const session = new SessionMentions(cache, 'aaaa', 'shared', { lockTimeoutMs: 30, staleLockMs: 1000 });
  mkdirSync(session.dir, { recursive: true });
  const lock = session.lockPath;
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  writeFileSync(lock, JSON.stringify({ pid: exited.pid, owner: 'gone' }));
  session.recordMentions(['X'], 'tool');
  assert.equal(existsSync(lock), false);
  writeFileSync(lock, '');
  utimesSync(lock, 0, 0);
  session.onBinderFocusChange(() => assert.equal(existsSync(lock), false));
  session.setBinderFocus('pool');
  assert.equal(existsSync(lock), false);
  const other = JSON.stringify({ pid: process.pid, owner: 'other' });
  session.withLock(() => writeFileSync(lock, other));
  assert.equal(readFileSync(lock, 'utf8'), other);
  assert.throws(() => session.clearMentions(), /会话锁.*超时/);
  assert.equal(readFileSync(lock, 'utf8'), other);
  assert.deepEqual(session.readState().cards.map(row => row.en_name), ['X']);

  // 存活进程即使持锁超过 staleLockMs（含 EPERM 场景），也绝不会被误删。
  const aged = new SessionMentions(cache, 'aaaa', 'shared', { lockTimeoutMs: 30, staleLockMs: 1 });
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']);
  t.after(() => { if (sleeper.exitCode === null) sleeper.kill(); });
  const liveLock = JSON.stringify({ pid: sleeper.pid, owner: 'live-holder' });
  writeFileSync(lock, liveLock);
  utimesSync(lock, 0, 0);
  assert.throws(() => aged.recordMentions(['Y'], 'tool'), /会话锁.*超时/);
  assert.equal(readFileSync(lock, 'utf8'), liveLock);

  const realKill = process.kill;
  const epermLock = JSON.stringify({ pid: sleeper.pid, owner: 'eperm-holder' });
  writeFileSync(lock, epermLock);
  utimesSync(lock, 0, 0);
  process.kill = (pid, sig) => {
    if (pid === sleeper.pid && sig === 0) throw Object.assign(new Error('denied'), { code: 'EPERM' });
    return realKill.call(process, pid, sig);
  };
  try {
    assert.throws(() => aged.recordMentions(['Y'], 'tool'), /会话锁.*超时/);
    assert.equal(readFileSync(lock, 'utf8'), epermLock);
  } finally {
    process.kill = realKill;
    rmSync(lock, { force: true });
  }
});

test('双进程同时回收陈旧残锁不会互删新锁，两次写入全部保留', { timeout: 15000 }, async t => {
  const cache = mkdtempSync(join(tmpdir(), 'wb-stale-reap-race-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const moduleUrl = new URL('../../plugins/mtg-card-viewer/server/session_mentions.mjs', import.meta.url);
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  const session = new SessionMentions(cache, 'aaaa', 'shared');
  mkdirSync(session.dir, { recursive: true });
  writeFileSync(session.lockPath, JSON.stringify({ pid: exited.pid, owner: 'dead-holder' }));

  const script = `
    import { SessionMentions } from ${JSON.stringify(moduleUrl.href)};
    const [cache, cardName] = process.argv.slice(1);
    const s = new SessionMentions(cache, 'aaaa', 'shared', { lockTimeoutMs: 5000, staleLockMs: 50 });
    const read = s.readState.bind(s);
    const pause = new Int32Array(new SharedArrayBuffer(4));
    s.readState = () => {
      const state = read();
      Atomics.wait(pause, 0, 0, 25);
      return state;
    };
    process.once('message', () => {
      s.recordMentions([cardName], 'tool');
      process.disconnect();
    });
    process.send('ready');
  `;
  const children = ['Alpha', 'Beta'].map(name => spawn(process.execPath,
    ['--input-type=module', '-e', script, cache, name],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  const exits = children.map(child => once(child, 'exit'));
  try {
    await Promise.all(children.map((child, i) => Promise.race([
      once(child, 'message'), exits[i].then(() => { throw new Error('子进程提前退出'); }),
    ])));
    for (const child of children) child.send('start');
    for (const result of await Promise.all(exits)) assert.deepEqual(result, [0, null]);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
  }
  const final = session.readState();
  assert.equal(final.version, 2);
  assert.deepEqual(final.cards.map(c => c.en_name).sort(), ['Alpha', 'Beta']);
  assert.equal(existsSync(session.lockPath), false);
  assert.equal(readdirSync(session.dir).some(f => f.includes('.reap.')), false);
});

test('主锁与首代回收锁同时陈旧时，双进程走单调回收链且不丢写；存活回收者持锁时按期超时', { timeout: 15000 }, async t => {
  const cache = mkdtempSync(join(tmpdir(), 'wb-reap-chain-race-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const moduleUrl = new URL('../../plugins/mtg-card-viewer/server/session_mentions.mjs', import.meta.url);
  const exitedA = spawnSync(process.execPath, ['-e', '']);
  const exitedB = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exitedA.status, 0);
  assert.equal(exitedB.status, 0);
  const session = new SessionMentions(cache, 'aaaa', 'shared');
  mkdirSync(session.dir, { recursive: true });
  const deadLock = JSON.stringify({ pid: exitedA.pid, owner: 'dead-main' });
  writeFileSync(session.lockPath, deadLock);
  const { ino, size } = statSync(session.lockPath);
  const digest = createHash('sha1').update(`${ino}:${size}:${deadLock}`).digest('hex').slice(0, 16);
  const slot0 = session.reapPath(digest, 0);

  // 1) 主锁陈旧但 slot 0 回收锁由存活进程持有：等待者必须在 lockTimeoutMs 内退出，不能无限忙等。
  const liveReaper = JSON.stringify({ pid: process.pid, owner: 'live-reaper' });
  writeFileSync(slot0, liveReaper);
  const impatient = new SessionMentions(cache, 'aaaa', 'shared', { lockTimeoutMs: 40, staleLockMs: 20 });
  const started = Date.now();
  assert.throws(() => impatient.recordMentions(['Blocked'], 'tool'), /会话锁.*超时/);
  assert.ok(Date.now() - started < 500);
  assert.equal(readFileSync(slot0, 'utf8'), liveReaper);
  assert.equal(readFileSync(session.lockPath, 'utf8'), deadLock);

  // 2) 将 slot 0 改为已退出进程陈旧回收锁，两个子进程并发竞争 slot 1 接管并各自写入，两条均保留。
  writeFileSync(slot0, JSON.stringify({ pid: exitedB.pid, owner: 'dead-reaper' }));
  const script = `
    import { SessionMentions } from ${JSON.stringify(moduleUrl.href)};
    const [cache, cardName] = process.argv.slice(1);
    const s = new SessionMentions(cache, 'aaaa', 'shared', { lockTimeoutMs: 5000, staleLockMs: 50 });
    const read = s.readState.bind(s);
    const pause = new Int32Array(new SharedArrayBuffer(4));
    s.readState = () => {
      const state = read();
      Atomics.wait(pause, 0, 0, 25);
      return state;
    };
    process.once('message', () => {
      s.recordMentions([cardName], 'tool');
      process.disconnect();
    });
    process.send('ready');
  `;
  const children = ['Alpha', 'Beta'].map(name => spawn(process.execPath,
    ['--input-type=module', '-e', script, cache, name],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  const exits = children.map(child => once(child, 'exit'));
  try {
    await Promise.all(children.map((child, i) => Promise.race([
      once(child, 'message'), exits[i].then(() => { throw new Error('子进程提前退出'); }),
    ])));
    for (const child of children) child.send('start');
    for (const result of await Promise.all(exits)) assert.deepEqual(result, [0, null]);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
  }
  const final = session.readState();
  assert.equal(final.version, 2);
  assert.deepEqual(final.cards.map(c => c.en_name).sort(), ['Alpha', 'Beta']);
  assert.equal(existsSync(session.lockPath), false);
  assert.equal(readdirSync(session.dir).some(f => f.includes('.reap.')), false);
});

test('246 字节会话 ID 下的锁文件与回收链文件名不超限，大小写变体共用同一把锁', t => {
  const cache = mkdtempSync(join(tmpdir(), 'wb-long-session-id-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const longId = 's'.repeat(246);
  const session = new SessionMentions(cache, 'aaaa', longId, { lockTimeoutMs: 2000, staleLockMs: 50 });
  const upper = new SessionMentions(cache, 'aaaa', longId.toUpperCase(), { lockTimeoutMs: 2000, staleLockMs: 50 });
  assert.equal(upper.lockPath, session.lockPath);
  assert.ok(basename(session.lockPath).length <= 128);
  assert.ok(basename(session.reapPath('0123456789abcdef', 63)).length <= 128);
  session.recordMentions(['Sol Ring'], 'tool', { focusCard: 'Sol Ring' });
  assert.deepEqual(session.readState().cards.map(c => c.en_name), ['Sol Ring']);
  const exitedA = spawnSync(process.execPath, ['-e', '']);
  const exitedB = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exitedA.status, 0);
  assert.equal(exitedB.status, 0);
  const deadLock = JSON.stringify({ pid: exitedA.pid, owner: 'dead-main' });
  writeFileSync(session.lockPath, deadLock);
  const { ino, size } = statSync(session.lockPath);
  const digest = createHash('sha1').update(`${ino}:${size}:${deadLock}`).digest('hex').slice(0, 16);
  writeFileSync(session.reapPath(digest, 0), JSON.stringify({ pid: exitedB.pid, owner: 'dead-reaper' }));
  session.setDeckFocus('01');
  assert.equal(session.readState().deck_focus.deck_id, '01');
  assert.equal(existsSync(session.lockPath), false);
  assert.equal(readdirSync(session.dir).some(f => f.includes('.reap.')), false);
});

test('D5 SSE 首帧回放会话中已有的三类焦点', { timeout: 5000 }, async t => {
  const cache = mkdtempSync(join(tmpdir(), 'wb-event-snapshot-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const session = new SessionMentions(cache, 'aaaa');
  const api = createApi({ session });
  api.setDeckFocus('01');
  api.setBinderFocus('pool');
  session.setFocus('Sol Ring');
  const http = await startHttp({ projectId: 'aaaa', api, token: 'test' });
  t.after(() => http.server.close());
  const res = await fetch(http.baseUrl + '/api/events', { headers: { 'X-Viewer-Token': 'test' } });
  http.server.close();
  assert.equal(await res.text(), eventFrame('snapshot', {
    focus: { card: 'Sol Ring', seq: 1 }, deck_focus: { deck_id: '01', seq: 1 },
    binder_focus: { binder_id: 'pool', seq: 1 }, mentions_version: 3,
  }));
});

for (const [index, mode] of ['字典键变化', '预取失败但字典键变化', '字典键不变'].entries()) {
  test('对话牌表预取完成后按字典键推送 mentions_changed · ' + mode, { timeout: 5000 }, async t => {
    const cache = mkdtempSync(join(tmpdir(), 'wb-conversation-prefetch-'));
    t.after(() => rmSync(cache, { recursive: true, force: true }));
    const session = new SessionMentions(cache, 'aaaa');
    const store = new CacheStore(join(cache, 'shared'));
    const card = { id: '00000000-1234-5678-abcd-000000000001', en_name: 'Vampiric Tutor' };
    const meta = { zh_name: '吸血鬼导师', color_identity: 'B', is_game_changer: true };
    const changed = mode !== '字典键不变';
    const batches = [];
    let releaseWarm;
    const warm = new Promise(resolve => { releaseWarm = resolve; });
    const scryfall = {
      catalog: { names: [card.en_name] },
      fresh: Boolean,
      needsChinese: record => Boolean(record && !record.card.zh_name),
      async prefetchCollection(names) {
        batches.push(names);
        await warm;
        if (changed) store.writeCard({ card });
      },
      async prefetchChinese() {
        store.writeCard({ card: { ...card, ...meta } });
        if (mode === '预取失败但字典键变化') throw Error('预取末尾失败');
      },
    };
    session.recordMentions([card.en_name], 'tool');
    const api = createApi({ session, store, scryfall, vault: { dictionary: [] } });
    // Separate ports keep Node 20 fetch from reusing a socket that the previous case closed.
    const http = await startHttp({ projectId: 'b1a' + index, api, token: 'test' });
    t.after(() => http.server.close());
    const headers = { 'X-Viewer-Token': 'test' };
    const events = await fetch(http.baseUrl + '/api/events', { headers });
    const readList = async etag => {
      const url = new URL('/api/conversation-cards', http.baseUrl);
      if (etag) url.searchParams.set('etag', etag);
      const response = await fetch(url, { headers });
      assert.equal(response.status, 200);
      return response.json();
    };
    const before = await readList();
    assert.equal(before.cards[0].zh_name, '');
    api.setDeckFocus('01');
    const during = await readList();
    releaseWarm();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(batches, [[card.en_name]]);
    assert.equal(session.state.version, 2);

    const after = await readList(during.etag);
    if (changed) {
      assert.notEqual(after.etag, during.etag);
      for (const [key, value] of Object.entries(meta)) assert.equal(after.cards[0][key], value);
      assert.equal((await readList(after.etag)).unchanged, true);
    } else {
      assert.equal(after.unchanged, true);
    }

    http.server.close();
    assert.equal(await events.text(), eventFrame('snapshot', { ...emptySnapshot, mentions_version: 1 })
      + eventFrame('deck_focus', { deck_id: '01', seq: 1 })
      + (changed ? eventFrame('mentions_changed', { version: 2 }) : ''));
  });
}

test('SSE 在无焦点登记和清空提及时推送 mentions_changed', { timeout: 5000 }, async t => {
  const cache = mkdtempSync(join(tmpdir(), 'wb-event-mentions-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const session = new SessionMentions(cache, 'aaaa');
  const http = await startHttp({ projectId: 'aaaa', api: createApi({ session }), token: 'test' });
  t.after(() => http.server.close());
  const res = await fetch(http.baseUrl + '/api/events', { headers: { 'X-Viewer-Token': 'test' } });
  session.recordMentions(['Sol Ring'], 'tool');
  session.clearMentions();
  http.server.close();
  assert.equal(await res.text(), eventFrame('snapshot', emptySnapshot)
    + eventFrame('mentions_changed', { version: 1 }) + eventFrame('mentions_changed', { version: 2 }));
});

test('焦点事件校验项目、Host 和令牌，广播成功后可关闭活跃流', { timeout: 5000 }, async t => {
  const cache = mkdtempSync(join(tmpdir(), 'wb-events-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const session = new SessionMentions(cache, 'aaaa');
  const http = await startHttp({ projectId: 'aaaa', api: createApi({ session }) });
  t.after(() => http.server.close());
  const page = await (await fetch(http.baseUrl)).text();
  const headers = { 'X-Viewer-Token': page.match(/name="viewer-token" content="([^"]+)"/)[1] };
  const url = http.baseUrl + '/api/events?project=aaaa';
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url + '&project=bbbb', { headers })).status, 409);
  const hostStatus = await new Promise((resolve, reject) => {
    request(url, { headers: { ...headers, Host: 'foreign.example' } }, res => {
      res.resume(); resolve(res.statusCode);
    }).on('error', reject).end();
  });
  assert.equal(hostStatus, 403);
  const readers = await Promise.all([1, 2].map(async () => {
    const res = await fetch(url, { headers });
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    return res.body.getReader();
  }));
  session.setDeckFocus('01');
  session.recordMentions(['Sol Ring'], 'tool', { focusCard: 'Sol Ring' });
  http.server.close();
  for (const reader of readers) {
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += Buffer.from(value).toString();
    }
    assert.equal(text, eventFrame('snapshot', emptySnapshot) + eventFrame('deck_focus', { deck_id: '01', seq: 1 })
      + eventFrame('focus', { card: 'Sol Ring', seq: 1 }) + eventFrame('mentions_changed', { version: 2 }));
  }
  assert.ok(session.getFocus().updatedAt > 0);
  assert.deepEqual(new SessionMentions(cache, 'aaaa', session.id).getFocus(), session.getFocus());
});

test('版本图使用既有本地鉴权、编号解码与实际回退语言头', async t => {
  const args = [];
  const scryfall = {async getPrintingImage(...params) {
    args.push(params);
    return { bytes:Buffer.from([255,216,255]), resolvedLang:'en', fallback:params[2] === 'zhs' };
  }};
  const http = await startHttp({projectId:'aaaa',api:createApi({scryfall})});
  t.after(() => http.server.close());
  const page = await (await fetch(http.baseUrl)).text();
  const headers = {'X-Viewer-Token':page.match(/name="viewer-token" content="([^"]+)"/)[1]};
  const url = http.baseUrl + '/api/image?' + new URLSearchParams({set:'cmm',cn:'123★',name:'Front',face:'1'});
  assert.equal((await fetch(url)).status,403);
  for (const lang of ['zhs','']) {
    const res = await fetch(url+'&lang='+lang,{headers});
    assert.equal(res.status,200);
    assert.equal(res.headers.get('content-type'),'image/jpeg');
    assert.equal(res.headers.get('X-Printing-Lang-Fallback'),lang ? 'en' : null);
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())],[255,216,255]);
    const [set,cn,language,face,options] = args.at(-1);
    assert.deepEqual([set,cn,language,face,options.expectedName],['cmm','123★',lang,1,'Front']);
    assert.ok(options.signal instanceof AbortSignal);
  }
});

test('牌册页面、严格写鉴权、流式限制与仅含版本号的更新事件', { timeout: 10000 }, async t => {
  const projectId = 'abcd', token = '12345', revision = 'a'.repeat(64);
  const seen = [];
  const cache = mkdtempSync(join(tmpdir(), 'wb-binder-events-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const api = createApi({ writeToken: token, session: new SessionMentions(cache, projectId),
    vault: { async applyBinderChanges(batch) { seen.push(batch); return { state_revision: revision, private: 'hidden' }; } } });
  const http = await startHttp({ projectId, api, token, allowedOrigins: 'https://preview.example' });
  t.after(() => http.server.close());
  const csp = "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'";
  for (const path of ['/', '/decks', '/binders']) {
    const res = await fetch(http.baseUrl + path);
    assert.equal(res.headers.get('content-security-policy'), csp);
    const page = await res.text();
    assert.ok(page.includes('name="viewer-token" content="' + token + '"'));
    assert.ok(page.includes('name="viewer-project" content="' + projectId + '"'));
    if (path === '/binders') {
      for (const asset of ['viewer_singleton.js', 'tag_utils.js', 'binders.js', 'binders.css']) {
        assert.ok(page.includes('/' + asset + '?v='));
        assert.equal((await fetch(http.baseUrl + '/' + asset)).status, 200);
      }
      for (const asset of ['binder_motion.js', 'binder_pockets.js']) {
        const file = new URL('../../plugins/mtg-card-viewer/core/public/' + asset, import.meta.url);
        const src = `/${asset}?v=${statSync(file).mtimeMs}&amp;project=${projectId}`;
        assert.ok(page.includes(`src="${src}"`), src);
        const response = await fetch(http.baseUrl + src.replace('&amp;', '&'));
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /application\/javascript/);
        assert.equal(await response.text(), readFileSync(file, 'utf8'));
      }
    }
    const conflict = await fetch(http.baseUrl + path + '?project=other');
    assert.equal(conflict.status, 409);
    assert.equal(conflict.headers.get('content-security-policy'), csp);
    assert.match(conflict.headers.get('content-type'), /text\/html/);
  }
  const batch = { expected_revision: revision, operations: [{ op: 'create_binder', name: '卡本' }] };
  const endpoint = http.baseUrl + '/api/binders/apply';
  const post = (headers, body = JSON.stringify(batch)) => fetch(endpoint, { method: 'POST', body, headers });
  const auth = { 'Content-Type': 'application/json; charset=utf-8', 'X-Viewer-Token': token };
  for (const headers of [{}, { Origin: 'https://preview.example' }, { 'X-Viewer-Token': '00000' }]) {
    const refused = await post({ 'Content-Type': 'application/json', ...headers });
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).error_code, 'VIEWER_TOKEN_INVALID');
  }
  for (const site of ['cross-site', 'same-site', 'none']) assert.equal((await post({ ...auth, 'Sec-Fetch-Site': site })).status, 403);
  for (const headers of [{ Origin: 'https://other.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    const refused = await post({ 'Content-Type': 'application/json', ...headers });
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), {error:'无权保存牌册', error_code:'FORBIDDEN_ORIGIN'});
  }
  assert.equal((await post({ 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(auth, 'x'.repeat(512 * 1024 + 1))).status, 413);
  assert.equal((await post(auth, '{')).status, 400);
  assert.equal(seen.length, 0);
  const res = await fetch(http.baseUrl + '/api/events', { headers: auth });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    api.setBinderFocus('pool');
    assert.equal((await post({ ...auth, 'Sec-Fetch-Site': 'same-origin', Origin: http.baseUrl })).status, 200);
    let events = '';
    while (events.split('\n\n').length < 4) events += (await reader.read()).value;
    assert.equal(events, eventFrame('snapshot', emptySnapshot) + eventFrame('binder_focus', { binder_id: 'pool', seq: 1 })
      + eventFrame('binder_updated', { revision }));
  } finally { await reader.cancel(); }
});

const slotEdit = { op: 'update_slot', deck_id: '01', expected_revision: 'a'.repeat(64), en_name: 'Sol Ring', role: 'commander' };
const slotPrint = { set_code: 'cmm', collector_number: '0287', lang: 'en', finish: 'foil' };

const swapOut = { en_name: 'Forest', qty: 1, out_dest: null };
const swapIn = { en_name: 'Front', qty: 1, source: 'new' };
const swap = { op: 'swap', deck_id: '01', expected_revision: slotEdit.expected_revision,
  outgoing: [swapOut], incoming: [swapIn] };

test('换牌逐项校验角色、去向、来源、备注、张数与印次分配', () => {
  const validate = fields => validateDeckPayload({ ...swap, ...fields }, 'test', 'test');
  const printing = { ...slotPrint, qty: 1 };
  const printing_allocations = [printing, { unassigned: true, qty: 1 }];
  const { payload } = validate({ reason: '  ', outgoing: [{ ...swapOut, qty: 2, printing_allocations }],
    incoming: [{ ...swapIn, qty: 2, category: '生物', printing, slot_note: ' 换入 ', transit_note: '在途' }] });
  assert.deepEqual(payload.outgoing, [{ ...swapOut, role: 'main', qty: 2, printing_allocations }]);
  assert.deepEqual(payload.incoming, [{ ...swapIn, role: 'main', qty: 2, category: '生物', printing, slot_note: '换入', transit_note: '在途' }]);
  assert.equal(payload.reason, '  ');
  const out = fields => ({ outgoing: [{ ...swapOut, ...fields }] });
  const into = fields => ({ incoming: [{ ...swapIn, ...fields }] });
  for (const [code, cases] of Object.entries({
    COMMANDER_EDIT_UNSUPPORTED: [out({ role: 'commander' }), into({ role: 'commander' })],
    CROSS_DECK_UNSUPPORTED: [into({ source: 'deck:02' })],
    SWAP_QTY_MISMATCH: [into({ qty: 2 })],
    INVALID_PRINTING_SPEC: [out({ printing, printing_allocations }), out({ printing: null }), into({ printing: null }),
      ...[[], [null], [{ qty: 1 }], [{ ...printing, unassigned: true }], [{ unassigned: false, qty: 1 }]]
        .map(rows => out({ printing_allocations: rows }))],
    INVALID_PRINTING_QTY: [into({ printing: { ...printing, qty: 2 } }), out({ printing_allocations }),
      out({ printing_allocations: [{ ...printing, qty: true }] })],
    INVALID_INPUT: [{ outgoing: [] }, { incoming: Array(101).fill(swapIn) }, { incoming: [[]] }, { outgoing: [null] },
      out({ out_dest: 'new' }), out({ qty: 0 }), into({ qty: Number.MAX_SAFE_INTEGER + 1 }), into({ role: 'side' }),
      into({ en_name: ' Front' }), into({ source: 'other' }), into({ category: '' }), into({ category: '主将' }),
      into({ note: 'a\u2028b' }), into({ slot_note: '\n' }), into({ transit_note: 'x'.repeat(301) }), { reason: 'x'.repeat(201) }],
  })) for (const fields of cases) assert.throws(() => validate(fields), { code }, JSON.stringify(fields));
});

test('换牌冻结前后均检查元数据白名单、双面牌全名与前脸归属', () => {
  const card = { en_name: 'FRONT / Back', zh_name: '正面', mana_cost: '{G}',
    color_identity: 'G', primary_category: '生物', is_mdfc: 1 };
  for (const skip_enrich of [false, true]) {
    const validate = (upsert_cards, en_name = 'front') => validateDeckPayload({ ...swap, skip_enrich,
      incoming: [{ ...swapIn, en_name }], upsert_cards }, 'test', 'test').payload;
    assert.deepEqual(validate([card]).upsert_cards, skip_enrich ? [{ ...card, en_name: 'FRONT // Back' }] : undefined);
    assert.deepEqual(validate([{ en_name: 'Front' }], 'front//back').incoming[0].en_name, 'front // back');
    assert.throws(() => validate([card], 'Front // Other'), { code: 'INVALID_INPUT' });
    for (const rows of [null, [null], [card, card], Array(101).fill(card),
      ...[{ en_name: 'Forest' }, { is_game_changer: 1 }, { is_basic_land: 1 }, { is_saga: 2 }, { cmc: 1 },
        { type_line: 'Creature' }, { color_identity: 'GG' }, { binder_bucket: '绿色' }, { note_section_label: '生物' },
        { scryfall_uri: 'https://example.org/' }].map(fields => [{ ...card, ...fields }])]) {
      assert.throws(() => validate(rows), { code: 'INVALID_INPUT' });
    }
  }
});

test('换牌预演从目录、缓存及详情补齐新牌和印次，冻结提交不再查询', async () => {
  const calls = [], writes = [], token = 'test';
  const metadata = { set_name: 'Commander Masters', rarity: 'rare', released_at: '2023-08-04', scryfall_id: 'test-id' };
  const cached = { en_name: 'Cached', color_identity: 'C', cmc: 2, faces: [{ type_line: 'Artifact', mana_cost: '{2}' }] };
  const cards = new Map([['Cached', { card: cached }]]);
  const directory = { printings: [{ set_code: 'cmm', collector_number: '287', ...metadata }] };
  const store = { readCard: name => cards.get(name), readPrintings: name => name === 'Front // Back' && directory };
  const api = createApi({ writeToken: token, vault: { dictionary: [],
    applyDeckChanges(payload, options) { writes.push({ payload, options }); return payload; } },
    store, scryfall: { store, catalog: { names: ['Front // Back'] },
      async getCardDetails(name) {
        calls.push(['card', name]);
        const card = { en_name: name, zh_name: '正面', color_identity: 'G', layout: 'modal_dfc', cmc: 1,
          faces: [{ type_line: 'Creature', mana_cost: '{G}' }] };
        cards.set(name, { card });
        return card;
      },
      async getCardPrintings(name) {
        calls.push(['print', name]);
        return directory;
      } } });
  const apply = body => api.routes.get('POST /api/decks/apply')(body, { token });
  const preview = await apply({ ...swap, dry_run: true, outgoing: [{ ...swapOut, qty: 2 }],
    upsert_cards: [{ en_name: 'front', zh_name: '指定译名' }],
    incoming: [{ ...swapIn, category: '结界', printing: slotPrint }, { ...swapIn, en_name: 'Cached' }] });
  assert.deepEqual(preview.incoming[0].printing, { ...slotPrint, ...metadata });
  assert.equal(preview.incoming[0].category, '结界');
  assert.deepEqual(preview.upsert_cards[0], { en_name: 'Front // Back', zh_name: '正面', mana_cost: '{G}',
    color_identity: 'G', primary_category: '结界', is_mdfc: 1,
    is_saga: 0, is_enchantment: 0, scryfall_uri: '' });
  assert.equal(preview.upsert_cards[1].primary_category, '神器');
  assert.equal((await apply({ ...preview, skip_enrich: true, upsert_cards: [{ en_name: 'Forest' }] })).status, 400);
  await apply({ ...preview, skip_enrich: true,
    upsert_cards: preview.upsert_cards.map(row => ({ ...row, zh_name: '伪造', color_identity: 'W' })) });
  assert.deepEqual(writes, [{ payload: preview, options: { dryRun: true } },
    { payload: { ...preview, skip_enrich: true }, options: { dryRun: false } }]);
  assert.deepEqual(calls, [['card', 'Front // Back'], ['print', 'Front // Back']]);
});

test('换牌拒绝普通及冻结请求注入的未知牌，手填类别不能代替牌名核验', async () => {
  const token = 'test', calls = [];
  const api = createApi({ writeToken: token,
    vault: { dictionary: [{ en_name: 'Front', zh_name: '正面' }], applyDeckChanges: assert.fail },
    scryfall: { async getCardDetails(name) { calls.push(name); return { en_name: 'Front' }; } } });
  for (const en_name of ['Unknown', 'Front // Fake', '正面']) {
    for (const skip_enrich of [false, true]) {
      const result = await api.routes.get('POST /api/decks/apply')({ ...swap, skip_enrich,
        upsert_cards: [{ en_name, primary_category: '神器' }],
        incoming: [{ ...swapIn, en_name, category: '神器' }] }, { token });
      assert.equal(result.status, 404);
      assert.equal((await result.json()).error_code, 'CARD_NOT_FOUND');
    }
  }
  assert.deepEqual(calls, ['Unknown', 'Front // Fake']);
});

test('换牌和单槽新印次核对目录及冻结缓存，库存仍保留原编号', async () => {
  const token = 'test', writes = [], calls = [];
  const list = { printings: [{ set_code: 'cmm', collector_number: '288', scryfall_id: 'official' }] };
  const api = createApi({ writeToken: token, vault: { dictionary: [{ en_name: 'Front' }],
    applyDeckChanges(payload) { writes.push(payload); return payload; } },
    scryfall: { store: { readPrintings: () => list },
      async getCardPrintings(name) { calls.push(name); return list; } } });
  const apply = body => api.routes.get('POST /api/decks/apply')(body, { token });
  for (const source of ['new', 'proxy_new']) {
    for (const skip_enrich of [false, true]) {
      const printing = { ...slotPrint, scryfall_id: 'official' };
      for (const body of [{ ...swap, incoming: [{ ...swapIn, source, printing }] }, { ...slotEdit, source, printing }]) {
        const result = await apply({ ...body, skip_enrich });
        assert.equal(result.status, 400);
        const error = await result.json();
        assert.equal(error.error_code, 'INVALID_PRINTING_ATTR');
        assert.equal(error.error, '未找到该牌对应的官方印刷版本，请重新选择');
      }
    }
    const mismatch = await apply({ ...slotEdit, source, skip_enrich: true,
      printing: { ...slotPrint, collector_number: '288', scryfall_id: 'forged' } });
    assert.equal((await mismatch.json()).error_code, 'INVALID_PRINTING_ATTR');
  }
  assert.equal(writes.length, 0);
  assert.deepEqual(calls, ['Front', 'Sol Ring', 'Front', 'Sol Ring']);
  for (const source of ['binder', 'idle_proxy', 'in_transit']) {
    const result = await apply({ ...swap, incoming: [{ ...swapIn, source, printing: slotPrint }] });
    assert.deepEqual(result.incoming[0].printing, slotPrint);
  }
  const emptyApi = createApi({ writeToken: token, vault: { dictionary: [{ en_name: 'Front' }],
    applyDeckChanges: assert.fail },
    scryfall: { store: { readPrintings: () => ({ printings: [] }) },
      async getCardPrintings() { return { printings: [] }; } } });
  const emptyApply = body => emptyApi.routes.get('POST /api/decks/apply')(body, { token });
  for (const source of ['new', 'proxy_new']) {
    for (const skip_enrich of [false, true]) {
      const result = await emptyApply({ ...swap, skip_enrich, incoming: [{ ...swapIn, source, printing: slotPrint }] });
      assert.equal(result.status, 400);
      assert.equal((await result.json()).error_code, 'INVALID_PRINTING_ATTR');
    }
  }
});

test('MCP 真实换牌鉴权、补选类别、双事件与部分换出印次守恒',
  { timeout: 20000 }, async t => {
  const repo = mkdtempSync(join(tmpdir(), 'swap-http-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const vault = new VaultClient(repo), token = 'test', projectId = 'de25';
  const audit = ['--agent', 'test', '--reason', '换牌测试'];
  await vault.command(['init', ...audit]);
  const list = join(repo, 'input.txt');
  writeFileSync(list, '99 Forest\n1 Sol Ring\n');
  await vault.command(['deck', 'import', '01', list, '--owner', '--default-source', 'unowned', ...audit]);
  const lookups = [];
  const directory = { printings: [{ set_code: 'cmm', collector_number: '287', scryfall_id: 'island' }] };
  const api = createApi({ vault, session: new SessionMentions(repo, projectId), writeToken: token,
    ensureReady: () => vault.refresh(), scryfall: { fresh: () => true, catalog: { names: ['Island'] },
      store: { readPrintings: name => name === 'Island' && directory },
      async getCardDetails(name) { lookups.push(name); return null; },
      async getCardPrintings(name) { lookups.push(name); return directory; } } });
  const { server, baseUrl } = await startHttp({ projectId, token, api });
  t.after(() => server.close());
  const headers = { 'Content-Type': 'application/json', 'X-Viewer-Token': token, Origin: baseUrl };
  const get = async path => (await fetch(baseUrl + path, { headers })).json();
  const post = async (body, status = 200, extra = {}) => {
    const res = await fetch(baseUrl + '/api/decks/apply', { method: 'POST', headers: { ...headers, ...extra },
      body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  };
  const { deck_edit_revision } = await get('/api/deck?id=01');
  const island = { en_name: 'Island', qty: 3, source: 'new', printing: { ...slotPrint, qty: 1 } };
  const body = { ...swap, expected_revision: deck_edit_revision, dry_run: true,
    outgoing: [{ ...swapOut, qty: 3 }], incoming: [island] };
  assert.equal((await post(body, 403, { 'X-Viewer-Token': 'bad' })).error_code, 'VIEWER_TOKEN_INVALID');
  assert.equal((await post(body, 403, { Origin: 'null' })).error_code, 'FORBIDDEN_ORIGIN');
  assert.deepEqual(lookups, []);
  const unknown = { ...swap, expected_revision: deck_edit_revision, skip_enrich: true,
    incoming: [{ ...swapIn, en_name: 'Unknown', category: '神器' }] };
  assert.equal((await post(unknown, 404)).error_code, 'CARD_NOT_FOUND');
  const events = await fetch(baseUrl + '/api/events', { headers });
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  let saved;
  try {
    const missing = await post(body, 400);
    assert.equal(missing.error_code, 'CATEGORY_REQUIRED');
    assert.deepEqual(missing.details, { cards: ['Island'] });
    const preview = await post({ ...body, incoming: [{ ...island, category: '地牌' }] });
    assert.equal(preview.normalized_payload.upsert_cards[0].primary_category, '地牌');
    assert.equal((await get('/api/deck?id=01')).deck_edit_revision, deck_edit_revision);
    saved = await post({ ...preview.normalized_payload, skip_enrich: true });
    assert.deepEqual(lookups, Array(4).fill('Island'));
    let frames = '';
    while (frames.split('\n\n').length < 4) frames += (await reader.read()).value;
    assert.equal(frames, eventFrame('snapshot', emptySnapshot)
      + eventFrame('deck_updated', { deck_id: '01', revision: saved.deck_edit_revision })
      + eventFrame('binder_updated', { revision: saved.binder_state_revision }));
  } finally { await reader.cancel(); }

  const partial = { ...swap, expected_revision: saved.deck_edit_revision, skip_enrich: true,
    incoming: [{ en_name: 'Forest', qty: 2, source: 'unowned' }] };
  const take = (fields, status) => post({ ...partial,
    outgoing: [{ en_name: 'Island', qty: 2, out_dest: 'binder', ...fields }] }, status);
  const ambiguous = await take({}, 409);
  assert.equal(ambiguous.error_code, 'AMBIGUOUS_PRINTING');
  assert.deepEqual(ambiguous.details, { en_name: 'Island', side: 'outgoing', qty: 2,
    candidates: [{ ...slotPrint, available: 1 }, { unassigned: true, available: 2 }] });
  const short = await take({ printing: slotPrint }, 422);
  assert.equal(short.error_code, 'PRINTING_STOCK_INSUFFICIENT');
  assert.deepEqual(short.details, { en_name: 'Island', printing: slotPrint, available: 1, required: 2 });
  const receipt = await take({ printing_allocations: [{ ...slotPrint, qty: 1 }, { unassigned: true, qty: 1 }] });
  const latest = await get('/api/deck?id=01');
  assert.equal(latest.deck_edit_revision, receipt.deck_edit_revision);
  assert.equal(latest.stats.total_cards, 100);
  const remaining = latest.cards.find(card => card.en_name === 'Island');
  assert.equal(remaining.qty, 1);
  assert.deepEqual(remaining.printings, []);
  const stock = await get('/api/stock?name=Island');
  assert.equal(stock.binder_items[0].qty, 2);
  assert.deepEqual(new Map(stock.binder_entries.map(e => [e.collector_number, e.qty])), new Map([['0287', 1], [null, 1]]));
  assert.deepEqual((await vault.command(['audit', '--check-projections'])).errors, []);
});

test('套牌预演补全印次，冻结提交仍校验白名单，不再查询印次', async () => {
  const token = 'test', calls = [], lookups = [];
  const metadata = { set_name: 'Commander Masters', rarity: 'uncommon', released_at: '2023-08-04', scryfall_id: 'test-id' };
  const api = createApi({ writeToken: token, vault: { dictionary: [],
    applyDeckChanges(payload, options) { calls.push({ payload, options }); return {}; } },
    store: { readCard: () => ({ card: { en_name: 'Sol Ring' } }) },
    scryfall: { async getCardPrintings(name) {
      lookups.push(name);
      return { printings: [{ set_code: 'cmm', collector_number: '287', ...metadata }] };
    } } });
  const apply = api.routes.get('POST /api/decks/apply');
  const body = { ...slotEdit, dry_run: true, expected_revision: 'A'.repeat(64), ignored: true,
    printing: { ...slotPrint, set_code: 'CMM', qty: 1, ignored: true } };
  assert.equal((await apply({ ...body, _viewer_token: token })).status, 403);
  for (const bad of [{ op: 'swap' }, { deck_id: '-invalid' }, { expected_revision: 'x'.repeat(64) },
    { dry_run: 1 }, { skip_enrich: 'true' }, { role: 'side' }, { en_name: '' }, { en_name: 'a'.repeat(201) },
    { status: 'new' }, { source: 'other' }, { out_dest: 'new' }, { slot_note: 'a\nb' }, { transit_note: 1 },
    { reason: 1 }, { reason: '牌'.repeat(201) }, { op: 'transit_arrive' }, { op: 'transit_arrive', order_id: 0 },
    { op: 'transit_arrive', order_id: true }, { printing: [] }, { printing: { set_code: 'cmm' } },
    ...[{ set_code: '/' }, { collector_number: 'a/b' }, { lang: 1 }, { finish: 'unknown' }, { qty: true },
      { qty: 0 }, { rarity: [] }].map(fields => ({ printing: { ...slotPrint, ...fields } }))]) {
    const response = await apply({ ...body, skip_enrich: true, ...bad }, { token });
    assert.equal(response.status, 400, JSON.stringify(bad));
  }
  assert.equal(calls.length, 0);
  await apply(body, { token });
  const payload = { ...slotEdit, printing: { ...slotPrint, qty: 1, ...metadata } };
  assert.deepEqual(calls[0], { payload, options: { dryRun: true } });
  await apply({ ...payload, skip_enrich: true, printing: { ...payload.printing, ignored: true } }, { token });
  assert.deepEqual(calls[1], { payload, options: { dryRun: false } });
  await apply({ ...body, op: 'transit_arrive', order_id: 2, source: 'binder' }, { token });
  assert.deepEqual(calls[2].payload, { ...slotEdit, op: 'transit_arrive', order_id: 2 });
  assert.deepEqual(lookups, ['Sol Ring']);
});

test('MCP 套牌写鉴权、限流与双事件广播',
  { timeout: 10000 }, async t => {
  const token = 'test', projectId = 'fc23', origin = 'https://preview.example';
  const cache = mkdtempSync(join(tmpdir(), 'deck-events-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const saved = { deck_id: '01', deck_edit_revision: 'b'.repeat(64), binder_state_revision: 'c'.repeat(64), summary: {} };
  let writes = 0;
  const api = createApi({ writeToken: token, session: new SessionMentions(cache, projectId),
    vault: { applyDeckChanges(payload, { dryRun }) {
      writes++;
      if (payload.slot_note === '过期') throw Object.assign(Error('过期'), { code: 'VAULT_CONFLICT' });
      return dryRun ? { dry_run: true } : saved;
    } } });
  const { server, baseUrl } = await startHttp({ projectId, api, token, allowedOrigins: origin });
  t.after(() => server.close());
  const url = baseUrl + '/api/decks/apply', headers = { 'Content-Type': 'application/json', 'X-Viewer-Token': token };
  const post = (extra, fields = {}, suffix = '') => fetch(url + suffix, { method: 'POST', headers: { ...headers, ...extra },
    body: JSON.stringify({ ...slotEdit, slot_note: '保存', ...fields }) });
  const hostStatus = await new Promise((resolve, reject) => {
    request(url, { method: 'POST', headers: { ...headers, Host: 'other.example' } }, res => {
      res.resume(); resolve(res.statusCode);
    }).on('error', reject).end('{}');
  });
  assert.equal(hostStatus, 403);
  for (const [extra, status, code] of [
    [{ 'X-Viewer-Token': 'bad' }, 403, 'VIEWER_TOKEN_INVALID'], [{ 'Content-Type': 'text/plain' }, 415, 'UNSUPPORTED_MEDIA_TYPE'],
    [{ Origin: 'null' }, 403, 'FORBIDDEN_ORIGIN'], [{ 'Sec-Fetch-Site': 'same-site' }, 403, 'FORBIDDEN_ORIGIN'],
    [{ 'Sec-Fetch-Site': 'cross-site', Origin: baseUrl }, 403, 'FORBIDDEN_ORIGIN'],
  ]) {
    const res = await post(extra);
    assert.equal(res.status, status);
    assert.equal((await res.json()).error_code, code);
  }
  assert.equal((await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await post({}, {}, '?project=other')).status, 409);
  assert.equal((await post({}, { ignored: 'a'.repeat(256 * 1024) })).status, 413);
  assert.equal(writes, 0);
  const events = await fetch(baseUrl + '/api/events', { headers });
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    assert.equal((await post({ Origin: origin }, { dry_run: true })).status, 200);
    assert.equal((await post({}, { dry_run: true })).status, 200);
    assert.equal((await post({}, { slot_note: '过期' })).status, 409);
    assert.equal((await post({ Origin: baseUrl, 'Sec-Fetch-Site': 'same-origin' })).status, 200);
    let frames = '';
    while (frames.split('\n\n').length < 4) frames += (await reader.read()).value;
    assert.equal(frames, eventFrame('snapshot', emptySnapshot)
      + eventFrame('deck_updated', { deck_id: '01', revision: saved.deck_edit_revision })
      + eventFrame('binder_updated', { revision: saved.binder_state_revision }));
  } finally { await reader.cancel(); }
});

test('真实套牌引擎透传印次库存、在途订单、移除原因和投影漂移', { timeout: 15000 }, async t => {
  const repo = mkdtempSync(join(tmpdir(), 'deck-http-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const vault = new VaultClient(repo), token = 'test';
  const audit = ['--agent', 'test', '--reason', '套牌测试'];
  await vault.command(['init', ...audit]);
  const list = join(repo, 'input.txt');
  writeFileSync(list, '99 Forest\n1 Sol Ring\n');
  await vault.command(['deck', 'import', '01', list, '--owner', '--default-source', 'unowned', ...audit]);
  const api = createApi({ vault, writeToken: token, ensureReady: () => vault.refresh(), scryfall: { fresh: () => true } });
  const { server, baseUrl } = await startHttp({ projectId: 'df55', token, api });
  t.after(() => server.close());
  const headers = { 'Content-Type': 'application/json', 'X-Viewer-Token': token };
  const read = async () => (await fetch(baseUrl + '/api/deck?id=01', { headers })).json();
  const edit = async (fields, status = 200) => {
    const res = await fetch(baseUrl + '/api/decks/apply', { method: 'POST', headers,
      body: JSON.stringify({ ...slotEdit, expected_revision: deck.deck_edit_revision, ...fields }) });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  };
  let deck = await read();
  assert.equal(deck.can_edit, true);
  assert.equal(deck.migration_required, false);
  assert.match(deck.deck_edit_revision, /^[a-f0-9]{64}$/);
  const stock = await edit({ status: 'genuine', source: 'binder', printing: slotPrint, skip_enrich: true }, 422);
  assert.equal(stock.error_code, 'PRINTING_STOCK_INSUFFICIENT');
  assert.deepEqual(stock.details, { available: 0, required: 1, printing: slotPrint, en_name: slotEdit.en_name });
  const order = { status: 'in_transit', source: 'in_transit', transit_note: '在途' };
  const preview = await edit({ ...order, dry_run: true });
  assert.equal(preview.deck_edit_revision, null);
  assert.equal((await read()).deck_edit_revision, deck.deck_edit_revision);
  const saved = await edit({ ...preview.normalized_payload, skip_enrich: true });
  deck = await read();
  assert.equal(deck.deck_edit_revision, saved.deck_edit_revision);
  const orders = deck.cards.find(c => c.en_name === 'Sol Ring').transit_orders;
  assert.deepEqual(orders, [{ id: orders[0].id, qty: 1, note: '在途' }]);
  await edit({ op: 'transit_arrive', order_id: orders[0].id });
  deck = await read();
  const remove = { status: 'unowned', source: 'unowned', out_dest: 'remove' };
  const missing = await edit({ ...remove, reason: '   ' }, 400);
  assert.equal(missing.error_code, 'REASON_REQUIRED');
  assert.ok(!Object.hasOwn(missing, 'details'));
  await edit({ ...remove, reason: '  -已转赠  ' });
  assert.ok((await vault.command(['history'])).some(row => row.agent === 'decks-ui' && row.reason === '-已转赠'));
  deck = await read();
  writeFileSync(join(repo, deck.deck.repo_txt_file), 'external change\n');
  const drift = await edit({ slot_note: '修改' }, 409);
  assert.equal(drift.error_code, 'EXTERNAL_DRIFT');
  assert.deepEqual(drift.details, { path: 'repo:' + deck.deck.repo_txt_file });
});

test('Sidecar 与 HTTP 共用载荷白名单，印刷和牌名元数据取自服务端', async () => {
  const revision = 'a'.repeat(64), token = '页面令牌';
  const trusted = { en_name: 'Known', zh_name: '牌名', mana_cost: '{2}', color_identity: 'C', scryfall_uri: 'https://scryfall.com/card/tst/1' };
  const calls = [], events = [];
  const api = createApi({ writeToken: token, store: { readCard: () => ({ card: trusted }), metaByName: new Map() },
    vault: { dictionary: [], async applyBinderChanges(payload, options) { calls.push({ payload, options }); return { state_revision: revision }; } },
    scryfall: { getCardPrintings: async () => ({ printings: [{ set_code: 'tst', collector_number: '1', rarity: 'rare', set_name: 'Trusted' }] }) } });
  api.onBinderUpdate(e => events.push(e));
  const apply = api.routes.get('POST /api/binders/apply');
  const body = { expected_revision: revision, _viewer_token: token, dry_run: true, upsert_cards: [{ en_name: 'Fake' }],
    operations: [{ op: 'add_entry', en_name: 'known', set_code: 'TST', collector_number: '1', qty: 1, set_name: 'Fake', printing_meta: { rarity: 'Fake' } }] };
  assert.equal((await apply(body, { token: 'other' })).status, 403);
  for (const bad of [[], { ...body, expected_revision: 1 }, { ...body, operations: [] },
    { ...body, operations: Array(501).fill(body.operations[0]) },
    { ...body, operations: [{ op: 'add_entry', en_name: 'a\nb' }] },
    { ...body, operations: [{ op: 'add_entry', en_name: 'X', qty: true }] },
    { ...body, operations: [{ op: 'create_binder', name: 'a'.repeat(65) }] }]) {
    assert.equal((await apply(bad, { token })).status, 400);
  }
  const oversized = await apply({ ...body, ignored: '牌'.repeat(180000) });
  assert.equal(oversized.status, 413);
  assert.equal(calls.length, 0);
  await apply(body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.dryRun, true);
  const payload = calls[0].payload, [op] = payload.operations;
  assert.deepEqual(Object.keys(payload).sort(), ['expected_revision', 'operations', 'upsert_cards']);
  assert.deepEqual(payload.upsert_cards.map(c => c.en_name), ['Known']);
  assert.equal(op.en_name, 'Known');
  assert.equal(op.set_name, 'Trusted');
  assert.equal(op.rarity, 'rare');
  assert.ok(!Object.hasOwn(op, 'printing_meta'));
  assert.deepEqual(events, []);
  await apply({ ...body, _viewer_token: undefined, dry_run: false }, { token });
  assert.deepEqual(events, [{ revision }]);
});

test('超限分块请求在发送方结束请求前收到 413', { timeout: 5000 }, async t => {
  const token = 'fixture';
  const http = await startHttp({ api: createApi({ writeToken: token }), projectId: 'cafe', token });
  t.after(() => http.server.close());
  const status = await new Promise((resolve, reject) => {
    const req = request(http.baseUrl + '/api/binders/apply', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Viewer-Token': token } }, res => {
      res.resume(); resolve(res.statusCode); req.end();
    });
    req.on('error', reject);
    req.write(Buffer.alloc(512 * 1024));
    req.write('x');
  });
  assert.equal(status, 413);
});

test('两端共享引擎错误码映射', async () => {
  let code;
  const api = createApi({ vault: { async listBinders() { throw Object.assign(new Error('engine'), { code }); } } });
  for (const [status, codes] of [
    [400, ['INVALID_INPUT', 'INVALID_PRINTING_ATTR', 'BINDER_NOT_EMPTY', 'BINDER_CAPACITY_TOO_SMALL', 'BINDER_REORDER_MISMATCH', 'BINDER_NAME_CONFLICT']],
    [404, ['BINDER_NOT_FOUND', 'ENTRY_NOT_FOUND', 'CARD_NOT_FOUND']],
    [409, ['VAULT_CONFLICT', 'SCHEMA_MIGRATION_REQUIRED', 'EXTERNAL_DRIFT']],
    [413, ['PAYLOAD_TOO_LARGE']], [415, ['UNSUPPORTED_MEDIA_TYPE']],
    [422, ['INVARIANT_VIOLATION', 'PRINTING_OVERFLOW', 'BINDER_SLOT_OUT_OF_RANGE']],
    [423, ['VAULT_LOCKED']], [504, ['VAULT_WRITE_TIMEOUT']], [503, ['OTHER_ERROR']],
  ]) {
    for (code of codes) {
      const res = await api.routes.get('GET /api/binders')();
      assert.equal(res.status, status);
      assert.equal((await res.json()).error_code, code);
    }
  }
});

test('单卡刷新请求共用一次就绪检查，后续请求可重试', async t => {
  let attempts = 0;
  const api = createApi({
    vault:{dictionary:[], lookupCard:async () => ({})}, store:{metaByName:new Map()},
    scryfall:{getCardDetails:async name => ({en_name:name})},
    async ensureReady() {
      attempts++;
      if (attempts === 1) throw Error('字典暂不可用');
      return attempts > 2;
    },
  });
  const http = await startHttp({projectId:'cafe', api, token:'fixture'});
  t.after(() => http.server.close());
  const card = query => fetch(http.baseUrl + '/api/card?name=Opt' + query, {headers:{'X-Viewer-Token':'fixture'}});
  assert.equal((await card('&refresh=1')).status, 500);
  assert.equal(attempts, 1);
  const retried = await card('&refresh=1');
  assert.equal(retried.status, 200);
  assert.equal((await retried.json()).card.en_name, 'Opt');
  assert.equal(attempts, 2);
  assert.equal((await card('')).status, 200);
  assert.equal(attempts, 3);
});

test('SSE 订阅注册抛错时清理已注册句柄、移出活跃流并经 onError 上报', { timeout: 5000 }, async t => {
  const projectId = 'aaaf';
  const calls = [];
  const errors = [];
  const api = {
    eventSnapshot: () => emptySnapshot,
    onFocusChange: () => { calls.push('focus'); return () => calls.push('focus:off'); },
    onDeckFocusChange: () => { calls.push('deck'); throw new Error('订阅注册失败'); },
  };
  const http = await startHttp({ projectId, api, onError: error => errors.push(error) });
  t.after(() => http.server.close());
  const page = await (await fetch(http.baseUrl)).text();
  const headers = { 'X-Viewer-Token': page.match(/name="viewer-token" content="([^"]+)"/)[1] };
  const res = await fetch(http.baseUrl + '/api/events?project=' + projectId, { headers });
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  await res.text().catch(() => {});
  assert.deepEqual(calls, ['focus', 'deck', 'focus:off']);
  assert.equal(http.server.streams.size, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /订阅注册失败/);
});

test('SSE 首个订阅注册抛错时不留句柄与活跃流', { timeout: 5000 }, async t => {
  const projectId = 'aaag';
  const calls = [];
  const errors = [];
  const api = { eventSnapshot: () => emptySnapshot,
    onFocusChange: () => { calls.push('focus'); throw new Error('首个订阅失败'); } };
  const http = await startHttp({ projectId, api, onError: error => errors.push(error) });
  t.after(() => http.server.close());
  const page = await (await fetch(http.baseUrl)).text();
  const headers = { 'X-Viewer-Token': page.match(/name="viewer-token" content="([^"]+)"/)[1] };
  const res = await fetch(http.baseUrl + '/api/events?project=' + projectId, { headers });
  await res.text().catch(() => {});
  assert.deepEqual(calls, ['focus']);
  assert.equal(http.server.streams.size, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /首个订阅失败/);
});

test('所有牌库路由在读取或写入之前等待就绪，健康探活与符号跳过刷新', async () => {
  const vault = {dictionary:[], checkInitialized:() => false};
  const waiting = Error('等候项目字典');
  let attempts = 0;
  const api = createApi({projectId:'test', vault, scryfall:{catalog:{names:[]}}, translator:{},
    ensureReady:async () => { attempts++; throw waiting; }});
  assert.equal(api.routes.get('GET /api/health')().ok, true);
  assert.equal((await api.routes.get('GET /api/symbol')({ code: 'W' })).status, 404);
  assert.equal(attempts, 0);
  for (const [route, handler] of api.routes) {
    if (route === 'GET /api/health' || route === 'GET /api/symbol') continue;
    await assert.rejects(handler({}), error => error === waiting, route);
  }
  assert.equal(attempts, api.routes.size - 2);
});

test('卡图和符号服务端 12 秒超时映射为 504，不改阈值', { timeout: 25000 }, async t => {
  const errors = [];
  const wait = (query, signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const api = { routes: new Map([['GET /api/image', wait], ['GET /api/symbol', wait]]) };
  const http = await startHttp({ projectId: 'aaab', api, onError: error => errors.push(error) });
  t.after(() => http.server.close());
  const page = await (await fetch(http.baseUrl)).text();
  const headers = { 'X-Viewer-Token': page.match(/name="viewer-token" content="([^"]+)"/)[1] };
  const [res, symbol] = await Promise.all(['/api/image?id=1', '/api/symbol?code=W'].map(path =>
    fetch(http.baseUrl + path, { headers })));
  assert.equal(symbol.status, 504);
  assert.deepEqual(await symbol.json(), { error: '符号图下载超时，请稍后重试', error_code: 'SYMBOL_TIMEOUT' });
  assert.equal(res.status, 504);
  assert.deepEqual(await res.json(), { error: '卡图下载超时，请稍后重试', error_code: 'IMAGE_TIMEOUT' });
  assert.equal(errors.length, 0);
});

test('/api/image 上游 downloadImage 内部 TimeoutError 同样映射为 504', async t => {
  const api = { routes: new Map([['GET /api/image', () =>
    Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))]]) };
  const http = await startHttp({ projectId: 'aaac', api });
  t.after(() => http.server.close());
  const page = await (await fetch(http.baseUrl)).text();
  const headers = { 'X-Viewer-Token': page.match(/name="viewer-token" content="([^"]+)"/)[1] };
  const res = await fetch(http.baseUrl + '/api/image?id=1', { headers });
  assert.equal(res.status, 504);
  assert.deepEqual(await res.json(), { error: '卡图下载超时，请稍后重试', error_code: 'IMAGE_TIMEOUT' });
});

for (const path of ['/api/image', '/api/symbol']) {
  test('客户端提前断开时 ' + path + ' 不写响应、不上报错误、进程存活', { timeout: 10000 }, async t => {
    const errors = [];
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    const api = { routes: new Map([['GET ' + path, (query, signal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      markStarted();
    })]]) };
    const http = await startHttp({ projectId: path === '/api/image' ? 'aaad' : 'aaaf', api, onError: error => errors.push(error) });
    t.after(() => http.server.close());
    const page = await (await fetch(http.baseUrl)).text();
    const headers = { 'X-Viewer-Token': page.match(/name="viewer-token" content="([^"]+)"/)[1] };
    const ac = new AbortController();
    const pending = fetch(http.baseUrl + path + '?id=1&code=W', { headers, signal: ac.signal }).catch(() => 'aborted');
    await started;
    ac.abort();
    assert.equal(await pending, 'aborted');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(errors.length, 0);
    assert.equal((await fetch(http.baseUrl)).status, 200);
  });
}

test('非媒体路由的 TimeoutError 仍返回 500，不被误映射', async t => {
  const api = { routes: new Map([['GET /api/card', () =>
    Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))]]) };
  const http = await startHttp({ projectId: 'aaae', api });
  t.after(() => http.server.close());
  const page = await (await fetch(http.baseUrl)).text();
  const headers = { 'X-Viewer-Token': page.match(/name="viewer-token" content="([^"]+)"/)[1] };
  const res = await fetch(http.baseUrl + '/api/card?name=Opt', { headers });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: '本地查牌服务读取失败' });
});

test('符号代理校验参数、项目和 SVG，刷新独立于牌库，三页使用带版本的本地脚本', async t => {
  const calls = [];
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>';
  const api = createApi({ ensureReady: assert.fail, scryfall: {
    getSymbolSvg(code, { refresh, signal }) {
      calls.push({ code, refresh, signal });
      if (code === 'T') throw new DOMException('timeout', 'TimeoutError');
      return Buffer.from(code === 'W' ? svg : '<script/>');
    },
  } });
  const http = await startHttp({ projectId: 'face', api, token: 'fixture' });
  t.after(() => http.server.close());
  const get = query => fetch(http.baseUrl + '/api/symbol?' + query, { headers: { 'X-Viewer-Token': 'fixture' } });
  for (const query of ['', 'code=%3C', 'refresh=1&name=W', 'refresh=1&code=%20']) {
    const res = await get(query);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /法术力符号/);
  }
  assert.equal((await get('project=other&code=W')).status, 409);
  assert.equal(calls.length, 0);
  const res = await get('project=face&code=W&refresh=1');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), svg);
  assert.equal(res.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('cache-control'), 'private, max-age=604800, immutable');
  assert.ok(calls[0].signal instanceof AbortSignal);
  assert.equal(calls[0].refresh, true);
  assert.equal((await get('code=U')).status, 404);
  assert.equal(calls[1].refresh, false);
  const timeout = await get('code=T');
  assert.equal(timeout.status, 504);
  assert.deepEqual(await timeout.json(), { error: '符号图下载超时，请稍后重试', error_code: 'SYMBOL_TIMEOUT' });
  for (const path of ['/', '/decks', '/binders']) {
    const html = await (await fetch(http.baseUrl + path)).text();
    let previousScript = -1;
    for (const [name, exported] of [['mana_symbols', 'MTGManaSymbols'], ['keyword_tooltips', 'MTGKeywordTooltips'], ['card_detail', 'MTGCardDetail']]) {
      const [, src] = html.match(new RegExp(`src="(/${name}\\.js\\?v=[\\d.]+&amp;project=face)"`));
      const file = new URL('../../plugins/mtg-card-viewer/core/public/' + name + '.js', import.meta.url);
      assert.equal(new URL(src, http.baseUrl).searchParams.get('v'), String(statSync(file).mtimeMs));
      if (path !== '/') assert.ok(html.includes('src="' + src + '" defer'));
      assert.ok(html.indexOf(src) > previousScript);
      assert.ok(html.indexOf(src) < html.search(/src="\/(?:app|decks|binders)\.js/));
      previousScript = html.indexOf(src);
      const asset = await fetch(http.baseUrl + src.replace('&amp;', '&'));
      assert.equal(asset.status, 200);
      assert.match(asset.headers.get('content-type'), /application\/javascript/);
      assert.ok((await asset.text()).includes('window.' + exported));
    }
  }
});

test('首选端口在 80 ms 后释放，短退避后仍使用原链接', async t => {
  const options = { projectId: 'af44', api: {} };
  const first = await startHttp(options);
  t.after(() => first.server.close());
  assert.equal(first.portFallback, false);
  const release = delay(80).then(() => first.server.close());
  const next = await startHttp(options);
  t.after(() => next.server.close());
  await release;
  assert.equal(next.baseUrl, first.baseUrl);
  assert.equal(next.portFallback, false);
});

test('监听前或退避中取消时不尝试随机端口，监听成功同时取消也释放端口', async t => {
  const options = { projectId: 'bf44', api: {}, portRetryDelaysMs: [2000] };
  const blocker = await startHttp(options);
  t.after(() => blocker.server.close());
  const listen = t.mock.method(Server.prototype, 'listen');
  await assert.rejects(startHttp({ ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(listen.mock.callCount(), 0);
  const controller = new AbortController();
  const pending = startHttp({ ...options, signal: controller.signal });
  await delay(30);
  const start = performance.now();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok(performance.now() - start < 250);
  assert.deepEqual(listen.mock.calls.map(call => call.arguments[0]), [blocker.port]);
  blocker.server.close();
  const race = new AbortController();
  const binding = startHttp({ ...options, signal: race.signal });
  const server = listen.mock.calls.at(-1).this;
  server.once('listening', () => race.abort());
  await assert.rejects(binding, { name: 'AbortError' });
  assert.equal(server.listening, false);
});

test('关闭监听同步退订 SSE、正常结束数据流并释放空闲 keep-alive', { timeout: 3000 }, async t => {
  let subscriptions = 0;
  const subscribe = () => { subscriptions++; return () => subscriptions--; };
  const api = { eventSnapshot: () => emptySnapshot, onFocusChange: subscribe, onDeckFocusChange: subscribe,
    onBinderFocusChange: subscribe, onBinderUpdate: subscribe, onMentionsChange: subscribe };
  const { server, baseUrl } = await startHttp({ projectId: 'cf44', api, token: 'test' });
  t.after(() => server.close());
  const events = await fetch(baseUrl + '/api/events', { headers: { 'X-Viewer-Token': 'test' } });
  const idle = await fetch(baseUrl);
  assert.equal(idle.headers.get('connection'), 'keep-alive');
  await idle.text();
  assert.equal(subscriptions, 5);
  const closed = once(server, 'close');
  const start = performance.now();
  server.close();
  assert.equal(server.streams.size, 0);
  assert.equal(subscriptions, 0);
  assert.equal(await events.text(), eventFrame('snapshot', emptySnapshot));
  await closed;
  assert.equal(server.forceTimer, null);
  assert.ok(performance.now() - start < 300);
});

test('SSE 的 25 秒心跳不阻止进程退出', { timeout: 3000 }, async t => {
  const api = { eventSnapshot: () => emptySnapshot, onFocusChange() {} };
  const { server, baseUrl } = await startHttp({ projectId: 'ca44', api, token: 'test' });
  t.after(() => server.close());
  const interval = t.mock.method(globalThis, 'setInterval');
  const events = await fetch(baseUrl + '/api/events', { headers: { 'X-Viewer-Token': 'test' } });
  assert.equal(events.status, 200);
  const heartbeats = interval.mock.calls.filter(call => call.arguments[1] === 25000);
  assert.equal(heartbeats.length, 1);
  assert.equal(heartbeats[0].result.hasRef(), false);
});

test('未完成请求体不算已接纳写入，宽限期后释放连接', { timeout: 3000 }, async t => {
  const api = { routes: new Map([['POST /api/binders/apply', () => assert.fail('未收到完整请求体')]]) };
  const { server, port } = await startHttp({ projectId: 'de44', token: 'test', api, closeGraceMs: 40 });
  const socket = connect(port, '127.0.0.1');
  t.after(() => { socket.destroy(); server.close(); });
  const incoming = once(server, 'request');
  socket.write(['POST /api/binders/apply HTTP/1.1', 'Host: 127.0.0.1:' + port,
    'Content-Type: application/json', 'X-Viewer-Token: test', 'Content-Length: 2', '', '{'].join('\r\n'));
  await incoming;
  const closed = once(server, 'close');
  const force = t.mock.method(server, 'closeAllConnections');
  server.close();
  assert.equal(server.activeWrites, 0);
  await Promise.resolve();
  assert.equal(server.forceTimer.hasRef(), false);
  await closed;
  assert.equal(force.mock.callCount(), 1);
  assert.equal(server.forceTimer, null);
});

for (const scope of ['binders', 'decks']) for (const partial of [false, true]) test(scope + ' 关停时保留首笔写入，同连接拒绝' +
  (partial ? '尚未读完请求体的第二笔' : '关停后才发来的第二笔'), { timeout: 4000 }, async t => {
  let finish, started, calls = 0;
  const gate = new Promise(resolve => { finish = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const api = { routes: new Map([['POST /api/' + scope + '/apply', async () => {
    calls++;
    started();
    await gate;
    return { saved: true };
  }]]) };
  const { server, port } = await startHttp({ projectId: 'df44', token: 'test', api, closeGraceMs: 30 });
  const socket = connect(port, '127.0.0.1');
  t.after(() => { finish(); socket.destroy(); server.close(); });
  let response = '';
  socket.setEncoding('utf8').on('data', chunk => { response += chunk; });
  const ended = once(socket, 'end');
  const headers = ['POST /api/' + scope + '/apply HTTP/1.1', 'Host: 127.0.0.1:' + port,
    'Connection: keep-alive', 'Content-Type: application/json', 'X-Viewer-Token: test', 'Content-Length: 2', '', ''].join('\r\n');
  socket.write(headers + '{}');
  await entered;
  assert.equal(server.activeWrites, 1);
  const second = once(server, 'request');
  if (partial) {
    socket.write(headers + '{');
    await second;
  }
  server.close();
  assert.equal(server.address(), null);
  assert.equal(server.forceTimer, null);
  socket.write(partial ? '}' : headers + '{}');
  const [, rejected] = await second;
  await delay(60);
  assert.equal(rejected.statusCode, 503);
  assert.equal(rejected.getHeader('connection'), 'close');
  assert.equal(calls, 1);
  assert.equal(server.activeWrites, 1);
  let drained = false;
  const drain = server.whenWritesDrained().then(() => { drained = true; });
  await delay(0);
  assert.equal(drained, false);
  finish();
  await Promise.all([ended, drain]);
  assert.deepEqual(response.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 200', 'HTTP/1.1 503'], response);
  assert.match(response, /"saved":true/);
  assert.match(response, /"error_code":"SERVER_CLOSING"/);
  assert.equal(server.activeWrites, 0);
});

test('首笔写入 504 后底层队列未排空，关停仍向同连接第二笔返回 503', { timeout: 3000 }, async t => {
  let drain;
  const queue = new Promise(resolve => { drain = resolve; });
  const write = t.mock.fn(() => {
    throw Object.assign(new Error('写入超时'), { status: 504, code: 'VAULT_WRITE_TIMEOUT' });
  });
  const api = { routes: new Map([['POST /api/binders/apply', write]]) };
  const closeGraceMs = 40;
  const { server, port } = await startHttp({ projectId: 'da44', token: 'test', api, closeGraceMs,
    onDrainWrites: () => queue });
  const socket = connect(port, '127.0.0.1');
  // 留一个未读完的请求，验证写队列排空后才强制回收残留连接。
  const pending = connect(port, '127.0.0.1');
  t.after(() => { drain(); socket.destroy(); pending.destroy(); server.close(); });
  const headers = ['POST /api/binders/apply HTTP/1.1', 'Host: 127.0.0.1:' + port,
    'Connection: keep-alive', 'Content-Type: application/json', 'X-Viewer-Token: test', 'Content-Length: 2', '', ''].join('\r\n');
  let response = '';
  socket.setEncoding('utf8').on('data', chunk => { response += chunk; });
  socket.write(headers + '{}');
  while (!response.includes('"error_code":"VAULT_WRITE_TIMEOUT"')) await once(socket, 'data');
  assert.match(response, /^HTTP\/1\.1 504 /);
  assert.equal(server.activeWrites, 0);
  for (const client of [socket, pending]) {
    const incoming = once(server, 'request');
    client.write(headers + '{');
    await incoming;
  }
  const closed = once(server, 'close');
  const force = t.mock.method(server, 'closeAllConnections');
  server.close();
  await delay(closeGraceMs * 2);
  assert.equal(force.mock.callCount(), 0);
  assert.equal(server.forceTimer, null);
  assert.equal(socket.destroyed, false);
  const ended = once(socket, 'end');
  socket.write('}');
  await ended;
  assert.deepEqual(response.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 504', 'HTTP/1.1 503']);
  assert.match(response.split('HTTP/1.1 503')[1], /\r\nConnection: close\r\n/i);
  assert.match(response, /"error_code":"SERVER_CLOSING"/);
  assert.equal(write.mock.callCount(), 1);
  drain();
  await closed;
  assert.equal(force.mock.callCount(), 1);
  assert.equal(server.forceTimer, null);
});

test('关停前开始读体、关停后补齐无效 JSON 的牌册写入返回 503', { timeout: 3000 }, async t => {
  const write = t.mock.fn();
  const api = { routes: new Map([['POST /api/binders/apply', write]]) };
  const { server, baseUrl } = await startHttp({ projectId: 'db44', token: 'test', api });
  const incoming = once(server, 'request');
  const req = request(baseUrl + '/api/binders/apply', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Viewer-Token': 'test', 'Content-Length': 2 } });
  t.after(() => { req.destroy(); server.close(); });
  req.write('{');
  await incoming;
  server.close();
  req.end('!');
  const [res] = await once(req, 'response');
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers.connection, 'close');
  let body = '';
  for await (const chunk of res) body += chunk;
  assert.equal(JSON.parse(body).error_code, 'SERVER_CLOSING');
  assert.equal(write.mock.callCount(), 0);
});

test('客户端提前断开后，关停先等处理器，再等它提交的写队列', { timeout: 3000 }, async t => {
  let finish, drain, started;
  const gate = new Promise(resolve => { finish = resolve; });
  const queue = new Promise(resolve => { drain = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const api = { routes: new Map([['POST /api/binders/apply', async () => { started(); await gate; return {}; }]]) };
  let checking = false, done = false;
  const { server, baseUrl } = await startHttp({ projectId: 'ef44', api, token: 'test',
    onDrainWrites() { checking = true; return queue; } });
  t.after(() => { finish(); drain(); server.close(); });
  const accepted = once(server, 'request');
  const req = request(baseUrl + '/api/binders/apply', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Viewer-Token': 'test' } });
  req.on('error', error => assert.equal(error.code, 'ECONNRESET'));
  req.end('{}');
  await entered;
  const [, res] = await accepted;
  const disconnected = once(res, 'close');
  req.destroy();
  await disconnected;
  server.close();
  const drained = server.whenWritesDrained().then(() => { done = true; });
  assert.equal(server.activeWrites, 1);
  assert.equal(checking, false);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checking, true);
  assert.equal(done, false);
  drain();
  await drained;
  assert.equal(server.activeWrites, 0);
});

async function pageArbitration(t, projectId) {
  const subscribers = new Set();
  const api = {
    routes: new Map(),
    eventSnapshot: () => emptySnapshot,
    onFocusChange(listener) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
  };
  const { server, baseUrl } = await startHttp({ projectId, api, token: 'page-token' });
  t.after(() => server.close());
  const headers = { 'X-Viewer-Token': 'page-token' };
  const events = (query = {}, eventHeaders = headers) =>
    fetch(baseUrl + '/api/events?' + new URLSearchParams({ project: projectId, ...query }), { headers: eventHeaders });
  const status = (body, overrides, project = projectId) => fetch(baseUrl + '/api/viewer-page?project=' + project, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', ...overrides }, body: JSON.stringify(body),
  });
  return { server, subscribers, events, status };
}

test('同类连接接管旧连接，迟到的关闭保留新记录，各类与非仲裁连接互不干扰', { timeout: 5000 }, async t => {
  const { server, events, status } = await pageArbitration(t, '5a01');
  const oldClosed = new Promise(resolve => {
    server.prependOnceListener('request', (_, res) => res.once('close', resolve));
  });
  const old = await events({ kind: 'card', pageId: 'old', claim: '1' });
  const decks = await events({ kind: 'decks', pageId: 'decks' });
  const binders = await events({ kind: 'binders', pageId: 'binders', busy: '1' });
  const legacy = await events({ pageId: 'legacy' });
  const embedded = await events({ kind: 'card', pageId: 'frame', busy: '1', embedded: '1' });
  const current = await events({ kind: 'card', pageId: 'new', claim: '1' });
  const snapshot = eventFrame('snapshot', emptySnapshot);
  assert.equal(await old.text(), snapshot + eventFrame('superseded', { reason: 'replaced' }));
  await oldClosed;
  assert.deepEqual(await (await status({ kind: 'card', pageId: 'old', release: true })).json(), { active: false });
  for (const [kind, pageId] of [['card', 'new'], ['decks', 'decks'], ['binders', 'binders']]) {
    assert.deepEqual(await (await status({ kind, pageId })).json(), { active: true });
  }
  assert.deepEqual(await (await status({ kind: 'card', pageId: 'frame' })).json(), { active: false });
  server.close();
  for (const stream of [decks, binders, legacy, embedded, current]) assert.equal(await stream.text(), snapshot);
});

test('自动连接可在没有活跃记录时登记，同一忙碌页重连时不发接管事件', { timeout: 5000 }, async t => {
  const { server, events, status } = await pageArbitration(t, '5a04');
  const page = { kind: 'binders', pageId: 'owner', busy: '1', claim: '0' };
  const old = await events(page);
  assert.deepEqual(await (await status({ kind: page.kind, pageId: page.pageId })).json(), { active: true });
  const [oldRes] = server.streams;
  const oldClosed = new Promise(resolve => oldRes.once('close', resolve));
  const current = await events(page, { 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(server.streams.size, 2);
  oldRes.end();
  const snapshot = eventFrame('snapshot', emptySnapshot);
  assert.equal(await old.text(), snapshot);
  await oldClosed;
  const contender = await events({ kind: 'binders', pageId: 'contender', claim: '1' });
  assert.equal(await contender.text(), eventFrame('superseded', { reason: 'peer_dirty' }));
  assert.deepEqual(await (await status({ kind: page.kind, pageId: page.pageId, release: true })).json(), { active: false });
  assert.equal(await current.text(), snapshot);
});

test('旧页自动重连只收到 replaced 并结束，当前活跃页不接收通知或牌册焦点', { timeout: 5000 }, async t => {
  const { server, subscribers, events, status } = await pageArbitration(t, '5a05');
  const oldPage = { kind: 'binders', pageId: 'old' };
  const newPage = { kind: 'binders', pageId: 'new' };
  const old = await events({ ...oldPage, claim: '1' });
  const current = await events({ ...newPage, claim: '1' });
  const snapshot = eventFrame('snapshot', emptySnapshot);
  const replaced = eventFrame('superseded', { reason: 'replaced' });
  assert.equal(await old.text(), snapshot + replaced);
  assert.equal(await (await events({ ...oldPage, claim: '0' })).text(), replaced);

  assert.deepEqual(await (await status({ ...newPage, busy: true })).json(), { active: true });
  assert.equal(await (await events({ ...oldPage, claim: '0', binder: 'pool' })).text(), replaced);
  assert.equal(await (await events({ ...oldPage, binder: 'pool' })).text(), replaced);
  assert.equal(server.streams.size, 1);
  assert.equal(subscribers.size, 1);
  assert.deepEqual(await (await status({ ...newPage, release: true })).json(), { active: false });
  assert.equal(await current.text(), snapshot);
});

test('忙碌页保留连接，新页仅收到 peer_dirty，合法牌册焦点转交原页', { timeout: 5000 }, async t => {
  const { subscribers, events, status } = await pageArbitration(t, '5a02');
  const owner = { kind: 'binders', pageId: 'owner' };
  const active = await events({ ...owner, busy: '1', claim: '1' });
  const peerDirty = eventFrame('superseded', { reason: 'peer_dirty' });
  for (const binder of ['pool', 'bd_1a', 'bd_BAD']) {
    const contender = await events({ kind: 'binders', pageId: binder, binder, claim: '1' });
    assert.equal(await contender.text(), peerDirty);
    assert.equal(subscribers.size, 1);
  }
  assert.deepEqual(await (await status({ ...owner, release: true })).json(), { active: false });
  const focus = binderId => eventFrame('command', { action: 'focus_binder', binderId });
  assert.equal(await active.text(), eventFrame('snapshot', emptySnapshot) + focus('pool') + focus('bd_1a'));
});

test('页面状态接口核验请求、更新忙碌状态并释放对应连接', { timeout: 5000 }, async t => {
  const { server, events, status } = await pageArbitration(t, '5a03');
  const page = { kind: 'binders', pageId: 'page' };
  const stream = await events(page);
  for (const [headers, code, error_code] of [
    [{ 'X-Viewer-Token': 'bad' }, 403, 'VIEWER_TOKEN_INVALID'],
    [{ Origin: 'https://other.example' }, 403, 'FORBIDDEN_ORIGIN'],
    [{ 'Content-Type': 'text/plain' }, 415, 'UNSUPPORTED_MEDIA_TYPE'],
  ]) {
    const refused = await status({ ...page, release: true }, headers);
    assert.equal(refused.status, code);
    assert.deepEqual(await refused.json(), { error: '请刷新页面后重试', error_code });
  }
  assert.equal((await status(page, {}, 'other')).status, 409);
  assert.equal((await status({ ...page, extra: 'x'.repeat(1024) })).status, 413);
  assert.equal((await status({ ...page, busy: '1' })).status, 400);
  assert.equal((await events({ ...page, pageId: 'x'.repeat(129) })).status, 400);
  assert.equal((await events({ ...page, project: 'other' })).status, 409);
  assert.deepEqual(await (await status({ ...page, busy: true })).json(), { active: true });
  assert.equal(await (await events({ ...page, pageId: 'next', claim: '1' })).text(), eventFrame('superseded', { reason: 'peer_dirty' }));
  assert.deepEqual(await (await status({ ...page, busy: false })).json(), { active: true });
  const next = await events({ ...page, pageId: 'next', claim: '1' });
  const snapshot = eventFrame('snapshot', emptySnapshot);
  assert.equal(await stream.text(), snapshot + eventFrame('superseded', { reason: 'replaced' }));
  assert.deepEqual(await (await status({ ...page, release: true })).json(), { active: false });
  assert.deepEqual(await (await status({ ...page, pageId: 'next', release: true })).json(), { active: false });
  assert.equal(await next.text(), snapshot);
  const afterRelease = await events(page);
  server.close();
  assert.equal(await afterRelease.text(), snapshot);
});

test('禁用随机回退时抛出端口冲突，首个请求在路由前同步标记观察', async t => {
  const projectId = '9afe12345678';
  let observations = 0;
  const api = { routes: new Map([['GET /api/check', () => ({ observed: http.observed, observations })]]) };
  const http = await startHttp({ projectId, api, onObserved: () => observations++ });
  t.after(() => http.server.close());
  assert.equal(http.observed, false);
  await assert.rejects(startHttp({ projectId, api, allowPortFallback: false, portRetryDelaysMs: [] }),
    { code: 'EADDRINUSE' });
  const response = await fetch(http.baseUrl + '/api/check', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.deepEqual(await response.json(), { observed: true, observations: 1 });
  http.markObserved();
  assert.equal(http.observed, true);
  assert.throws(() => { http.observed = false; }, TypeError);
});

test('搜索、详情和印次统一牌名，库存和牌册写入保留原键', async () => {
  for (const [canonical, legacy] of [['X', 'X / X'], ['A // B', 'A // B // A'],
    ['Essence Flux', 'Essence Flux // Essence Flux'], ['Sol Ring', 'Sol Ring // Sol Ring']]) {
    const stock = new Map([[legacy, 7]]);
    const api = createApi({ store: { readCard: () => null, metaByName: new Map([[legacy.toLowerCase(), { en_name: legacy }]]) },
      vault: { dictionary: [{ en_name: legacy }], lookupCard: async key => ({ qty: stock.get(key) }) },
      scryfall: { catalog: { names: [legacy, canonical] }, async ensureCatalogNames() {},
        async autocomplete() { return [{ en_name: legacy }, { en_name: canonical }]; },
        async fuzzyNamed() { return null; }, async getCardDetails(en_name) { return { en_name }; },
        async getCardPrintings(name) { return name; } } });
    for (const name of [legacy, canonical]) {
      const get = path => api.routes.get('GET /api/' + path)({ name, q: name });
      assert.deepEqual((await get('search')).results.map(c => c.en_name), [canonical]);
      const detail = await get('card');
      assert.equal(detail.card.en_name, canonical);
      assert.equal(detail.vault.qty, 7);
      assert.equal((await get('stock')).qty, 7);
      assert.equal(await get('card/printings'), canonical);
    }
    const batch = { operations: [{ en_name: canonical }] };
    await enrichBatch(batch, api.dictionary, () => null, { async getCardDetails(en_name) { return { en_name }; } });
    assert.equal(batch.operations[0].en_name, legacy);
    assert.equal(batch.upsert_cards[0].en_name, legacy);
  }
});

test('换牌预演及冻结提交规范化重复面，单槽改印次和到货保留原键', async () => {
  for (const [name, raw] of [['Essence Flux', 'Essence Flux // Essence Flux'], ['A // B', 'A // B // A']]) {
    const dictionary = () => new CardMatcher([], [raw]);
    const cached = () => ({ card: { en_name: raw, faces: [{ type_line: 'Instant' }], color_identity: 'U' } });
    const outgoingName = name === 'Essence Flux' ? 'Old / Old' : 'Old // Old';
    const lookups = [];
    const client = { async getCardPrintings(key) { lookups.push(key); return { printings: [] }; } };
    for (const skip_enrich of [false, true]) {
      const { payload } = validateDeckPayload({ ...swap, skip_enrich, incoming: [{ ...swapIn, en_name: raw }],
        outgoing: [{ ...swapOut, en_name: outgoingName }], upsert_cards: [{ en_name: raw }] }, 'test', 'test');
      await enrichDeckPayload(payload, dictionary, cached, client);
      assert.equal(payload.incoming[0].en_name, name);
      assert.equal(payload.upsert_cards[0].en_name, name);
      assert.equal(payload.outgoing[0].en_name, outgoingName);
    }
    for (const op of ['transit_arrive', 'update_slot']) {
      const payload = { ...slotEdit, op, en_name: raw, printing: { ...slotPrint } };
      await enrichDeckPayload(payload, dictionary, cached, client);
      assert.equal(payload.en_name, raw);
    }
    assert.deepEqual(lookups, [name, name]);
  }
});
