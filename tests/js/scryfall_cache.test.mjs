import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalReversibleName, isPoisonedCardRecord, readCachedCard, CacheStore, DAY, imageKey, printingKey, symbolKey } from '../../plugins/mtg-card-viewer/core/cache_store.mjs';
import { USER_AGENT } from '../../plugins/mtg-card-viewer/core/version.mjs';
import { inspectCardOracleId, cardOracleId, MAX_IMAGE_BYTES, detectImageMime, ScryfallClient,
  MAX_SYMBOL_BYTES, allowedSymbolUrl, normalizeSymbol, validateSvgBytes } from '../../plugins/mtg-card-viewer/core/scryfall_client.mjs';
import { createApi } from '../../plugins/mtg-card-viewer/core/api_handlers.mjs';
import { startHttp } from '../../plugins/mtg-card-viewer/server/http_server.mjs';

const jpeg = Buffer.from([255, 216, 255]);
const webp = Buffer.from('RIFF0000WEBP');
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const id = '00000000-1234-5678-abcd-000000000001';
const uris = label => ({normal:'https://cards.scryfall.io/normal/' + label + '.jpg'});
const base = {id,oracle_id:'abcdef12-1234-5678-abcd-001122334455',name:'Sol Ring',layout:'normal',
  color_identity:[],image_uris:uris('sol'),oracle_text:'Add {C}{C}.',legalities:{commander:'legal'}};
const translated = {printed_name:'阳光戒',printed_text:'加{C}{C}。',printed_type_line:'神器',image_uris:uris('zh'),set:'tst',set_name:'Test Set'};
function setup(t, respond, limit, options = {}) {
  const dir = mkdtempSync(join(tmpdir(),'mtg-scry-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const store = new CacheStore(dir,limit), calls = [];
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    calls.push({url, options, time:performance.now()});
    assert.equal(options.headers['User-Agent'],USER_AGENT);
    if (['images.mtgch.com', 'cards.scryfall.io', 'svgs.scryfall.io'].includes(url.hostname)) {
      assert.deepEqual(options.headers, { 'User-Agent': USER_AGENT });
      assert.equal(options.redirect, 'error');
    } else assert.equal(options.headers.Accept,'application/json');
    assert.ok(options.signal instanceof AbortSignal);
    const result = await respond(url,options);
    if (result instanceof Response) return result;
    return result ? Response.json(result) : new Response(null,{status:404});
  };
  return {dir,store,calls,client:new ScryfallClient(store,{fetchImpl,mtgchMinIntervalMs:0,
    scryfallIntervalMs:1,scryfallSlowIntervalMs:1,...options})};
}

const apiOrigin = 'https://api.scryfall.com';
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const rateLimited = { status: 429, code: 'SCRYFALL_RATE_LIMITED',
  message: 'Scryfall 请求过于频繁，请稍后重试（HTTP 429）' };

test('Scryfall 默认间隔和图片并发数', t => {
  const client = new ScryfallClient(setup(t, assert.fail).store);
  assert.deepEqual([client.scryfallSlowIntervalMs, client.scryfallIntervalMs, client.scryfallMaxImages], [500, 100, 6]);
});

test('慢端点按实际发包打点，等待慢端点的间隔时普通端点仍可启动', async t => {
  const starts = [];
  let normalJob;
  const { client, calls } = setup(t, url => {
    starts.push({ path: url.pathname, all: client.lastStart, slow: client.lastSlowStart });
    if (url.pathname === '/cards/random') normalJob = client.json('/cards/tst/7');
    return {};
  }, undefined, { scryfallIntervalMs: 4, scryfallSlowIntervalMs: 120 });
  const gate = deferred();
  client.turn = gate.promise;
  const slowPaths = ['/cards/random', '/cards/named', '/cards/search', '/cards/collection'];
  const jobs = slowPaths.map(path => client.json(path));
  await new Promise(resolve => setTimeout(resolve, 130)); // First slow request is waiting in the general queue.
  gate.resolve();
  await Promise.all([...jobs, jobs[0].then(() => normalJob)]);
  assert.deepEqual(starts.map(s => s.path), [slowPaths[0], '/cards/tst/7', ...slowPaths.slice(1)]);
  const slow = starts.filter(s => slowPaths.includes(s.path));
  const slowCalls = calls.filter(c => slowPaths.includes(c.url.pathname));
  for (const [i, start] of slow.entries()) {
    assert.equal(start.slow, start.all);
    if (i) {
      assert.ok(start.slow - slow[i - 1].slow >= 120);
      assert.ok(slowCalls[i].time - slowCalls[i - 1].time >= 115);
    }
  }
  for (let i = 1; i < starts.length; i++) {
    assert.ok(starts[i].all - starts[i - 1].all >= 4);
    assert.ok(calls[i].time >= starts[i].all);
  }
  for (const url of [apiOrigin + '/cards/search/extra', apiOrigin + '/cards/named/rulings',
    'https://example.test/cards/search']) {
    await client.request(url);
    assert.equal(client.lastSlowStart, slow.at(-1).slow);
  }
});

test('取消排队前及等待中的 API 请求均保留上次发包时间', async t => {
  const { client, calls } = setup(t, () => ({}));
  await client.json('/cards/random');
  const stamps = [client.lastStart, client.lastSlowStart];
  const gate = deferred();
  client.turn = gate.promise;
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const jobs = ['/cards/tst/1', '/cards/search'].map(path => client.json(path, options));
  await nextTurn();
  controller.abort();
  gate.resolve();
  await Promise.all(jobs.map(job => assert.rejects(job, { name: 'AbortError' })));
  await assert.rejects(client.json('/cards/random', options), { name: 'AbortError' });
  assert.deepEqual([client.lastStart, client.lastSlowStart], stamps);
  assert.equal(calls.length, 1);
});

test('Scryfall 429 接受整数秒和 HTTP-date，缺省 30 秒并夹紧至 5 至 120 秒', async t => {
  let now = 1800000000000;
  t.mock.method(Date, 'now', () => now);
  for (const [value, seconds] of [['17', 17], [new Date(now + 41000).toUTCString(), 41],
    [null, 30], ['invalid', 30], ['0', 5], ['999', 120]]) {
    const { client, calls } = setup(t, () => new Response(null, {
      status: 429, headers: value === null ? {} : { 'Retry-After': value },
    }));
    await assert.rejects(client.json('/cards/random'), rateLimited);
    assert.equal(client.scryfallCooldownUntil, now + seconds * 1000);
    await assert.rejects(client.json('/cards/tst/1'), rateLimited);
    assert.equal(calls.length, 1);
  }
});

test('429 拦下已经排队的快慢请求，冷却到期后两个队列继续工作', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const reply = deferred();
  const { client, calls } = setup(t, () => calls.length === 1 ? reply.promise : {});
  const first = client.json('/cards/named');
  await nextTurn();
  const stamps = [client.lastStart, client.lastSlowStart];
  const gate = deferred();
  client.turn = gate.promise;
  const queued = ['/cards/tst/1', '/cards/collection'].map(path => client.json(path));
  reply.resolve(new Response(null, { status: 429 }));
  await assert.rejects(first, rateLimited);
  gate.resolve();
  await Promise.all(queued.map(job => assert.rejects(job, rateLimited)));
  assert.deepEqual([client.lastStart, client.lastSlowStart], stamps);
  assert.equal(calls.length, 1);
  now = client.scryfallCooldownUntil;
  await Promise.all([client.json('/cards/tst/1'), client.json('/cards/collection')]);
  assert.equal(calls.length, 3);
});

test('较晚收到的 429 保留较长的冷却期限', async t => {
  const now = 1800000000000;
  t.mock.method(Date, 'now', () => now);
  const late = deferred();
  const { client } = setup(t, url => url.pathname.endsWith('/1') ? late.promise :
    new Response(null, { status: 429, headers: { 'Retry-After': '90' } }));
  const first = client.json('/cards/tst/1');
  await assert.rejects(client.json('/cards/tst/2'), rateLimited);
  late.resolve(new Response(null, { status: 429, headers: { 'Retry-After': '5' } }));
  await assert.rejects(first, rateLimited);
  assert.equal(client.scryfallCooldownUntil, now + 90000);
});

test('首批 collection 遇 429 立即终止，印次查询只为简中写短期退避', async t => {
  const { client, store, calls } = setup(t, () => new Response(null, { status: 429 }));
  const batches = t.mock.method(client, 'json');
  await assert.rejects(client.prefetchCollection(Array.from({ length: 76 }, (_, i) => 'Card ' + i)), rateLimited);
  assert.equal(batches.mock.callCount(), 1);
  for (const lang of ['en', '', 'zhs']) {
    const key = printingKey('tst', '7', lang);
    if (lang === 'zhs') store.writePrinting(key, { status: 'not_found', savedAt: Date.now() - DAY });
    const load = client.getPrintingImage('tst', '7', lang);
    if (lang === 'zhs') {
      assert.equal(await load, null);
      const record = store.readPrinting(key);
      assert.equal(record.status, 'unavailable');
      assert.ok(record.retryAt > Date.now());
    } else {
      await assert.rejects(load, rateLimited);
      assert.equal(store.readPrinting(key), undefined);
    }
  }
  assert.equal(calls.length, 1);
});

test('Scryfall 图片读流限并发，取消等待者后下一位能接手槽位', async t => {
  const bodies = [];
  const { client, calls } = setup(t, url => url.origin === apiOrigin ? {} : new Response(new ReadableStream({
    start(controller) { bodies.push(controller); },
  })), undefined, { scryfallMaxImages: 2 });
  const url = new URL(uris('image').normal);
  const controller = new AbortController();
  const first = client.downloadImage(url);
  const second = client.downloadImage(url);
  const cancelled = client.downloadImage(url, controller.signal);
  const last = client.downloadImage(url);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(bodies.length, 2);
  assert.equal(client.lastStart, -Infinity);
  await client.json('/cards/named');
  client.scryfallCooldownUntil = Date.now() + 30000;
  const otherHost = client.downloadImage(new URL(sourceImage));
  assert.equal(bodies.length, 3);
  const finish = body => { body.enqueue(jpeg); body.close(); };
  finish(bodies[0]);
  await first;
  await nextTurn();
  assert.equal(bodies.length, 4);
  for (const body of bodies.slice(1)) finish(body);
  assert.deepEqual(await Promise.all([second, last, otherHost]), [jpeg, jpeg, jpeg]);
  assert.equal(calls.filter(c => c.url.origin === url.origin).length, 3);
});

test('图片 404 等响应体取消完成后才归还槽位', async t => {
  const gate = deferred();
  let cancelStarted = false;
  const { client, calls } = setup(t, url => {
    if (url.pathname.endsWith('/missing.jpg')) return new Response(new ReadableStream({
      cancel() { cancelStarted = true; return gate.promise; },
    }), { status:404 });
    return new Response(jpeg);
  }, undefined, { scryfallMaxImages:1 });
  const first = client.downloadImage(new URL(uris('missing').normal));
  const next = client.downloadImage(new URL(uris('next').normal));
  await nextTurn();
  assert.equal(cancelStarted, true);
  assert.equal(calls.length, 1);
  gate.resolve();
  assert.deepEqual(await Promise.all([first, next]), [null, jpeg]);
  assert.equal(calls.length, 2);
});

test('图片 404 的响应体取消失败仍返回 null，并将槽位交给下一请求', async t => {
  const { client, calls } = setup(t, url => {
    if (url.pathname.endsWith('/missing.jpg')) return new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('terminated')); },
    }), { status:404 });
    return new Response(jpeg);
  }, undefined, { scryfallMaxImages:1 });
  const first = client.downloadImage(new URL(uris('missing').normal));
  const next = client.downloadImage(new URL(uris('next').normal));
  assert.deepEqual(await Promise.all([first, next]), [null, jpeg]);
  assert.equal(calls.length, 2);
});

test('槽位已交接但下载尚未启动时取消，由新持有者继续交接', async t => {
  const gate = deferred();
  const { client, calls } = setup(t, async url => {
    if (url.pathname.endsWith('/first.jpg')) await gate.promise;
    return new Response(jpeg);
  }, undefined, { scryfallMaxImages: 1 });
  const download = (name, signal) => client.downloadImage(new URL(uris(name).normal), signal);
  const first = download('first');
  const controller = new AbortController();
  const any = t.mock.method(AbortSignal, 'any');
  const cancelled = download('cancelled', controller.signal);
  const waiterSignal = any.mock.calls[0].result;
  const remove = waiterSignal.removeEventListener.bind(waiterSignal);
  t.mock.method(waiterSignal, 'removeEventListener', (...args) => {
    remove(...args);
    queueMicrotask(() => controller.abort());
  });
  const last = download('last');
  gate.resolve();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(await Promise.all([first, last]), [jpeg, jpeg]);
  assert.deepEqual(calls.map(c => c.url.href), [uris('first').normal, uris('last').normal]);
});

test('named 精确失败后 fuzzy；按最近发行查简中，中文别名与图片持久化', async t => {
  const {client,store,calls,dir} = setup(t,url => {
    if (url.searchParams.has('exact')) return null;
    if (url.searchParams.has('fuzzy')) return base;
    if (url.pathname === '/cards/search') {
      assert.equal(url.searchParams.get('order'),'released'); assert.equal(url.searchParams.get('dir'),'desc');
      assert.equal(url.searchParams.get('unique'),'prints');
      assert.equal(url.searchParams.get('q'),'oracleid:' + base.oracle_id + ' lang:zhs');
      return {data:[translated]};
    }
    if (url.hostname === 'cards.scryfall.io') return new Response(Buffer.from([0xff,0xd8,0xff]));
    assert.fail(url.href);
  });
  const card = await client.getCardDetails('Sol Rin');
  assert.equal(card.color_identity,'C'); assert.equal(card.faces[0].printed_type_line,'神器');
  assert.equal(card.zh_print_set_name,'Test Set'); assert.equal(card.has_zh_print,true);
  assert.equal(card.faces[0].image_url_zh,'/api/image?id='+id+'&face=0&lang=zh');
  assert.deepEqual(await client.getCardDetails('Sol Ring'),card);
  assert.equal(calls.length,3);
  assert.equal(store.aliases['阳光戒'],'Sol Ring');
  const bytes = await client.getCardImage(id,0,'zh');
  const cold = new ScryfallClient(new CacheStore(dir),{fetchImpl:assert.fail});
  assert.deepEqual(await cold.getCardImage(id,0,'zh'),bytes);
  assert.deepEqual(await cold.getCardDetails('Sol Ring'),card);
  assert.equal(calls.length,4);
});
test('collection 75 个一批，DFC 正面名二轮，中文点选才查询；无简中时转繁中', async t => {
  const en = {...base,name:'Front // Back',layout:'transform',color_identity:['R','W'],image_uris:undefined,
    card_faces:['Front','Back'].map(name=>({name,image_uris:uris(name),oracle_text:name}))};
  const batches = [], langs = [];
  const {client,store} = setup(t,(url,options) => {
    if (url.pathname === '/cards/collection') {
      const names = JSON.parse(options.body).identifiers.map(i=>i.name);
      batches.push(names);
      return {data:names.includes('Front') ? [en] : []};
    }
    if (url.pathname === '/cards/search') {
      const lang = url.searchParams.get('q').split(':').at(-1); langs.push(lang);
      return lang === 'zhs' ? null : {data:[{...translated,lang,printed_name:undefined,card_faces:[
        {printed_name:'正面',image_uris:uris('正')},{printed_name:'背面',image_uris:uris('背')}]}]};
    }
    if (url.hostname === 'mtgch.com') return null;
    assert.fail(url.href);
  });
  await client.prefetchCollection([en.name,...Array.from({length:75},(_,i)=>'Name '+i)]);
  assert.deepEqual(batches.map(b=>b.length),[75,1,1]); assert.deepEqual(batches[1],['Front']);
  assert.deepEqual(langs,[]);
  const entry = store.readCard(en.name);
  assert.deepEqual(entry.zh, { status: 'unavailable', source: '', checkedAt: null });
  const card = await client.getCardDetails('Front');
  assert.equal(entry.card.zh_print_lang, '');
  assert.equal(store.readCard(en.name).card.zh_print_lang, 'zht');
  assert.equal(card.zh_print_lang, 'zht');
  assert.deepEqual(langs,['zhs','zht']); assert.equal(card.separate_images,true);
  assert.equal(card.color_identity,'WR'); assert.equal(card.faces[1].printed_name,'背面');
  assert.match(card.faces[1].image_url_en,/face=1&lang=en/);
  assert.equal(store.imageSource(id,1,'zh'),uris('背').normal);
  await client.getCardDetails(en.name);
  assert.deepEqual(langs,['zhs','zht']);
});
test('split 两面规则共用一个图源，无中文时仅展示英文，30 天后断网保留旧缓存', async t => {
  const split = {...base,name:'Fire // Ice',layout:'split',card_faces:[
    {name:'Fire',oracle_text:'damage'},{name:'Ice',oracle_text:'tap'}]};
  const {client,store} = setup(t,url => url.pathname === '/cards/named' ? split : null);
  const card = await client.getCardDetails('Fire // Ice');
  assert.equal(card.separate_images,false);
  assert.deepEqual(card.faces.map(f=>f.oracle_text),['damage','tap']);
  assert.equal(store.imageSource(id,0,'en'),store.imageSource(id,1,'en'));
  assert.equal(card.faces[1].image_url_zh,null); assert.equal(card.has_zh_print,false);
  store.writeCard({...store.readCard(split.name),savedAt:Date.now()-31*DAY});
  client.fetchImpl = async () => { throw Error('offline'); };
  assert.equal((await client.getCardDetails(split.name)).en_name,split.name);
});
test('过期词典保留旧值，刷新成功后 7 天内复用；autocomplete 不猜测颜色', async t => {
  const {dir,store,client,calls} = setup(t,url=>url.pathname==='/cards/autocomplete'?{data:['Sol Ring']}:{data:['New']});
  const stale = {names:['Old'],savedAt:Date.now()-8*DAY};
  writeFileSync(join(dir,'catalog-names.json'),JSON.stringify(stale));
  const offline = new ScryfallClient(store,{fetchImpl:async()=>{throw Error('offline');}});
  assert.deepEqual(await offline.ensureCatalogNames(),['Old']);
  client.catalog = stale;
  assert.deepEqual(await client.ensureCatalogNames(),['New']);
  await client.ensureCatalogNames(); assert.equal(calls.length,1);
  assert.deepEqual(await client.autocomplete('Sol'),[{en_name:'Sol Ring',zh_name:'',color_identity:'',source:'scryfall'}]);
});
test('裁定缓存按 UUID 原子替换，拒绝无效 ID', t => {
  const { store, dir } = setup(t, assert.fail);
  assert.equal(store.readRulings(id), null);
  for (const bad of [undefined, '', '../catalog-names', id + '/other']) {
    assert.throws(() => store.readRulings(bad), /ID/);
    assert.throws(() => store.writeRulings(bad, []), /ID/);
  }
  const before = Date.now();
  store.writeRulings(id, [{ comment: 'old' }]);
  store.writeRulings(id, []);
  const saved = JSON.parse(readFileSync(join(dir, 'rulings', id + '.json'), 'utf8'));
  assert.deepEqual(saved.rulings, []);
  assert.ok(saved.savedAt >= before && saved.savedAt <= Date.now());
  assert.deepEqual(new CacheStore(dir).readRulings(id), saved);
  assert.deepEqual(readdirSync(join(dir, 'rulings')), [id + '.json']);
});

test('并发裁定请求共用一次分页读取，同日保持原序，30 天内复用磁盘缓存', async t => {
  const ruling = (comment, published_at) => ({ comment, published_at, source: 'wotc' });
  const old = ruling('Older', '2021-01-01');
  const first = ruling('First', '2023-11-10');
  const second = ruling('Second', '2023-11-10');
  const { client, calls, dir } = setup(t, url => {
    assert.equal(url.origin + url.pathname, 'https://api.scryfall.com/cards/' + id + '/rulings');
    return url.search === '?page=2' ? { data: [second] } : { data: [old, { ...first, object: 'ruling' }], has_more: true };
  });
  const expected = [first, second, old];
  const results = await Promise.all([client.getCardRulings(id), client.getCardRulings(id, { refresh: true })]);
  assert.deepEqual(results, [expected, expected]);
  assert.equal(calls.length, 2);
  const path = join(dir, 'rulings', id + '.json');
  const saveAge = age => writeFileSync(path, JSON.stringify({ savedAt: Date.now() - age, rulings: expected }));
  saveAge(30 * DAY - 60000);
  const cold = new ScryfallClient(new CacheStore(dir), { fetchImpl: client.fetchImpl });
  assert.deepEqual(await cold.getCardRulings(id), expected);
  assert.equal(calls.length, 2);
  saveAge(30 * DAY + 1);
  let attempts = 0;
  cold.fetchImpl = async () => { attempts++; throw Error('offline'); };
  assert.deepEqual(await cold.getCardRulings(id), expected);
  assert.equal(attempts, 1);
  cold.fetchImpl = async () => Response.json({ data: [] });
  assert.deepEqual(await cold.getCardRulings(id), []);
  cold.fetchImpl = async () => Response.json({ data: [old] });
  assert.deepEqual(await cold.getCardRulings(id), []);
  assert.deepEqual(await cold.getCardRulings(id, { refresh: true }), [old]);
});

test('裁定接口校验 UUID，传递刷新参数，区分空裁定及上游错误', async t => {
  const { client, calls } = setup(t, () => ({ data: [] }));
  const call = routes({ scryfall: client });
  for (const bad of [{}, { id: 'bad' }]) assert.equal((await call('rulings', bad)).status, 400);
  assert.equal(calls.length, 0);
  assert.deepEqual(await call('rulings', { id }), { id, rulings: [] });
  await call('rulings', { id, refresh: '0' });
  assert.equal(calls.length, 1);
  await call('rulings', { id, refresh: '1' });
  assert.equal(calls.length, 2);
  const other = '00000000-1234-5678-abcd-000000000002';
  client.fetchImpl = async () => new Response(null, { status: 503 });
  assert.deepEqual(await call('rulings', { id: other }), { id: other, rulings: [], error: 'Scryfall HTTP 503' });
  client.fetchImpl = async () => Response.json({ data: [] });
  assert.deepEqual(await call('rulings', { id: other }), { id: other, rulings: [] });
});

test('两个项目先后查同一张卡图只下载一次，图源 URL 区分大小写', async t => {
  const { dir } = setup(t, assert.fail);
  const prev = process.env.WORKBUDDY_MTG_CACHE_DIR;
  process.env.WORKBUDDY_MTG_CACHE_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.WORKBUDDY_MTG_CACHE_DIR;
    else process.env.WORKBUDDY_MTG_CACHE_DIR = prev;
  });
  const first = new CacheStore(), second = new CacheStore();
  const source = uris('Sol').normal;
  const record = { card: { id, en_name: base.name }, images: { en: [source] } };
  first.writeCard(record);
  const fetchImpl = t.mock.fn(async () => new Response(webp));
  const image = (store, projectId) => routes({ store, projectId,
    scryfall: new ScryfallClient(store, { fetchImpl }) })('image', { id });
  for (const response of [await image(first, 'one'), await image(second, 'two')]) {
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), webp);
  }
  assert.equal(fetchImpl.mock.callCount(), 1);
  assert.deepEqual(readdirSync(join(dir, 'shared-v3', 'images')), [imageKey(source)]);
  assert.notEqual(imageKey(source), imageKey(source.toLowerCase()));
});

test('两实例各自写入的别名都能搜索，运行中的词典能发现新面名和别名变化', async t => {
  const { dir, store, client } = setup(t, assert.fail);
  const other = new CacheStore(dir);
  const api = createApi({ store, vault: { dictionary: [] }, scryfall: client });
  const resolve = name => api.dictionary().names.get(name)?.en_name;
  const [a] = seedEnglish(store, ['First']);
  store.writeCard({ ...a, aliases: ['甲'] });
  assert.equal(resolve('乙'), undefined);
  const b = { ...a, card: { ...a.card, id, en_name: 'Front // Back' }, zh: { status: 'found', checkedAt: Date.now() } };
  other.writeCard({ ...b, aliases: ['乙'] });
  assert.equal(resolve('乙'), 'Front // Back');
  assert.equal((await client.getCardDetails('Front')).en_name, 'Front // Back');
  const cold = new CacheStore(dir);
  cold.scanCards();
  assert.deepEqual({ ...cold.aliases }, { '甲': 'First', '乙': 'Front // Back' });
  assert.ok(!readdirSync(dir).includes('zh-aliases.json'));
  other.writeCard({ ...b, aliases: ['丙'] });
  assert.equal(resolve('乙'), 'Front // Back');
  assert.equal(resolve('丙'), 'Front // Back');
});

test('共用别名的当前归属方重新注册时移除别名，热词典回退到另一张牌', t => {
  const { dir, store, client } = setup(t, assert.fail);
  const [first, second] = seedEnglish(store, ['First', 'Second']);
  const alias = '共用副名';
  store.writeCard({ ...first, aliases: [alias] });
  const vault = { dictionary: [] };
  const api = createApi({ store, vault, scryfall: client });
  const match = source => source.dictionary().search(alias).map(card => card.en_name);
  assert.deepEqual(match(api), ['First']);

  store.register({ ...second, aliases: [alias] });
  assert.deepEqual(match(api), ['Second']);
  store.register(second);

  const cold = createApi({ store: new CacheStore(dir), vault });
  assert.deepEqual(match(cold), ['First']);
  assert.deepEqual(match(api), match(cold));
});

test('另一实例更新简中印刷后，旧实例返回的图和语言一致', async t => {
  const { dir, store, client, calls } = setup(t, url => new Response(url.href === sourceImage ? webp : jpeg));
  const key = printingKey('tst', '7', 'zhs');
  const record = { savedAt: Date.now(), status: 'ok', retryAt: null, en_name: base.name,
    resolved_lang: 'en', images: [uris('sol').normal] };
  store.writePrinting(key, record);
  const load = c => c.getPrintingImage('tst', '7', 'zhs');
  assert.deepEqual(await load(client), { bytes: jpeg, resolvedLang: 'en', fallback: true });
  const other = new CacheStore(dir);
  other.writePrinting(key, { ...record, resolved_lang: 'zhs', images: [sourceImage] });
  const expected = { bytes: webp, resolvedLang: 'zhs', fallback: false };
  assert.deepEqual(await load(new ScryfallClient(other, { fetchImpl: client.fetchImpl })), expected);
  assert.deepEqual(await load(client), expected);
  assert.equal(calls.length, 2);
  assert.deepEqual(store.readImage(imageKey(record.images[0])), jpeg);
});

test('图片覆盖按大小差值计数，定期校准时忽略临时文件', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { dir, store } = setup(t, assert.fail, 100);
  const key = imageKey('one');
  store.writeImage(key, Buffer.alloc(8));
  writeFileSync(join(dir, 'images', key + '.tmp'), Buffer.alloc(200));
  const other = new CacheStore(dir, 100);
  other.writeImage(imageKey('two'), Buffer.alloc(5));
  store.writeImage(key, Buffer.alloc(3));
  assert.equal(store.imageBytes, 3);
  now += 30001;
  store.writeImage(key, Buffer.alloc(4));
  assert.equal(store.imageBytes, 9);
  other.writeImage(imageKey('two'), Buffer.alloc(6));
  for (let i = 0; i < 32; i++) store.writeImage(key, Buffer.alloc(4));
  assert.equal(store.imageBytes, 10);
  assert.equal(readFileSync(join(dir, 'images', key + '.tmp')).length, 200);
});

test('图片缓存超限按最近访问时间淘汰', t => {
  const {store,dir} = setup(t,assert.fail,8);
  store.writeImage('a'.repeat(40),Buffer.alloc(4)); store.writeImage('b'.repeat(40),Buffer.alloc(4));
  for (const file of ['a'.repeat(40),'b'.repeat(40)]) utimesSync(join(dir,'images',file),1,1);
  store.readImage('a'.repeat(40));
  store.writeImage('c'.repeat(40),Buffer.alloc(4));
  assert.deepEqual(readdirSync(join(dir,'images')).sort(),['a'.repeat(40),'c'.repeat(40)]);
});

test('两个实例交替写入共享图片目录时按实际总量淘汰', async t => {
  const {store,dir} = setup(t,assert.fail,8);
  const other = new CacheStore(dir,8);
  store.writeImage('a'.repeat(40),Buffer.alloc(4));
  utimesSync(join(dir,'images','a'.repeat(40)),1,1);
  await new Promise(resolve=>setTimeout(resolve,10));
  other.writeImage('b'.repeat(40),Buffer.alloc(4));
  store.writeImage('c'.repeat(40),Buffer.alloc(4));
  assert.deepEqual(readdirSync(join(dir,'images')).sort(),['b'.repeat(40),'c'.repeat(40)]);
});

function routes(deps) {
  const {routes} = createApi(deps);
  return (path, query) => routes.get('GET /api/'+path)(query);

}
test('图片路由先校验本地元数据白名单，已知 ID 返回二进制和私有缓存头', async t => {
  const {client,store,calls} = setup(t,url => url.pathname==='/cards/named'?base:
    url.hostname==='cards.scryfall.io'?new Response(jpeg):null);
  const call = routes({store,scryfall:client});
  for (const q of [{id},{id:'invalid'},{id,face:'-1'},{id,lang:'jp'}]) assert.equal((await call('image',q)).status,404);
  assert.equal(calls.length,0);
  await client.getCardDetails(base.name);
  assert.equal((await call('image',{id,face:'1'})).status,404);
  const r = await call('image',{id});
  assert.equal(r.status,200); assert.equal(r.headers.get('content-type'),'image/jpeg');
  assert.equal(r.headers.get('Cache-Control'),'private, max-age=86400'); assert.deepEqual([...new Uint8Array(await r.arrayBuffer())],[...jpeg]);
});
test('列表立即返回、同一 etag 返回未变化；搜索去重并优先本地，单卡采用牌册颜色', async t => {
  const {client,store} = setup(t,assert.fail);
  const vault = {version:1, dictionary:[{en_name:'Sol Ring',zh_name:'阳光戒',color_identity:'C'}],
    lookupCard:async()=>({color_identity:'C'})};
  let focus = { card: null, seq: 0 };
  const session = {id:'abcdef12', state:{version:1}, getFocus: () => focus, listMentions:()=>[{en_name:'Sol Ring'}]};
  const warm = [];
  client.prefetchCollection = async names => { warm.push(names); };
  client.ensureCatalogNames = async () => [];
  client.autocomplete = async()=>[{en_name:'Sol Ring'},{en_name:'Sol Grail'}];
  client.getCardDetails = async()=>({color_identity:'W',zh_name:'阳光戒'});
  const call = routes({store,scryfall:client,vault,session});
  const query = {conversationId:'abcdef12'};
  const first = await call('conversation-cards',query);
  assert.equal(first.cards[0].en_name,'Sol Ring');
  assert.deepEqual(await call('conversation-cards',{...query,etag:first.etag}),{...query,etag:first.etag,focus,unchanged:true});
  focus = { card: 'Sol Ring', seq: 1 };
  const focused = await call('conversation-cards', {...query, etag:first.etag});
  assert.notEqual(focused.etag, first.etag);
  assert.deepEqual(focused.focus, focus);

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(warm,[['Sol Ring']]);
  assert.deepEqual((await call('search',{q:'Sol'})).results.map(r=>r.en_name),['Sol Ring','Sol Grail']);
  assert.equal((await call('card',{name:'Sol Ring'})).card.color_identity,'C');
  vault.version++; vault.dictionary[0].in_vault_hint = 'owned';
  assert.equal((await call('conversation-cards',{...query,etag:first.etag})).cards[0].in_vault_hint,'owned');
});

test('更换中文印刷保留旧图供容量淘汰，更换英文印刷移除旧 ID 白名单', async t => {
  const {store} = setup(t, assert.fail);
  const record = {
    card:{id, en_name:'Sol Ring', color_identity:'C'},
    images:{en:[uris('en').normal], zh:[uris('zh-old').normal]},
  };
  store.writeCard(record);
  store.writeImage(imageKey(record.images.zh[0]), Buffer.from('old print'));
  store.writeCard({...record, images:{...record.images, zh:[uris('zh-new').normal]}});
  assert.deepEqual(store.readImage(imageKey(record.images.zh[0])), Buffer.from('old print'));
  assert.equal(store.readImage(imageKey(uris('zh-new').normal)), null);
  assert.equal(store.imageSource(id, 0, 'zh'), uris('zh-new').normal);
  const newId = '00000000-1234-5678-abcd-000000000002';
  store.writeCard({...record, card:{...record.card, id:newId}});
  assert.equal(store.imageSource(id, 0, 'en'), null);
  assert.equal(store.imageSource(newId, 0, 'en'), uris('en').normal);
});

test('LRU 遍历后另一进程已删除图片或数据时视为未命中', async t => {
  const {store,dir} = setup(t,assert.fail,8);
  const fs = (await import('node:fs')).default;
  const {syncBuiltinESMExports} = await import('node:module');
  const original = fs.readdirSync;
  const imageDir = join(dir,'images');
  store.writeImage('a'.repeat(40),Buffer.alloc(4));
  fs.readdirSync = function(path,...args) {
    const names = original.call(this,path,...args);
    if (path === imageDir && names.includes('a'.repeat(40))) rmSync(join(imageDir,'a'.repeat(40)));
    return names;
  };
  syncBuiltinESMExports();
  try {
    store.writeImage('b'.repeat(40),Buffer.alloc(8));
    assert.equal(store.readImage('a'.repeat(40)),null);
    assert.equal(store.readCard('已删除的数据'),null);
    assert.equal(store.readImage('b'.repeat(40)).length,8);
  } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
  }
});

test('版本图合并不同面的元数据读取，保留 Unicode 编号并缓存实际回退语言', async t => {
  const {dir,store,client,calls} = setup(t,(u,opts) => {
    assert.equal(opts.redirect,'error');
    if (u.pathname.endsWith('/zhs')) return null;
    if (u.origin === 'https://api.scryfall.com') return {...base,name:'Front // Back',lang:'en',
      card_faces:['Front','Back'].map(name => ({image_uris:uris(name)}))};
    if (u.hostname === 'mtgch.com') return null;
    return new Response(Buffer.concat([jpeg, Buffer.from(u.pathname)]));
  });
  const load = (c,face) => c.getPrintingImage(' CMM ',' 123★ ',' ZHS ',face,{expectedName:'front'});
  const [a,b] = await Promise.all([load(client,0),load(client,1)]);
  assert.deepEqual(calls.filter(c=>c.url.hostname==='api.scryfall.com').map(c=>c.url.pathname),
    ['/cards/cmm/123%E2%98%85/zhs','/cards/cmm/123%E2%98%85']);
  assert.deepEqual(a,{bytes:Buffer.concat([jpeg, Buffer.from('/normal/Front.jpg')]),resolvedLang:'en',fallback:true});
  assert.equal(b.bytes.subarray(3).toString(),'/normal/Back.jpg');
  assert.equal(store.imageUrlById.size,0);
  const key = printingKey('cmm','123★','zhs');
  const saved = JSON.parse(readFileSync(join(dir,'printings',key+'.json'),'utf8'));
  assert.equal(saved.separate_images,true); assert.equal(saved.en_name,'Front // Back');
  assert.deepEqual(saved.images,[uris('Front').normal,uris('Back').normal]);
  const cold = new ScryfallClient(new CacheStore(dir),{fetchImpl:assert.fail});
  assert.deepEqual(await load(cold,1),b);
  store.writePrinting(key,{...saved,images:[uris('replacement').normal,saved.images[1]]});
  assert.deepEqual(store.readImage(imageKey(saved.images[0])), a.bytes);
  assert.deepEqual(store.readImage(imageKey(saved.images[1])),b.bytes);
});

test('版本校验、命中、牌名不符与 404 负缓存（24 小时）', async t => {
  const {store,client,dir,calls} = setup(t,u => u.pathname.endsWith('/000') ? null :
    u.hostname === 'cards.scryfall.io' ? new Response(jpeg) : {...base,lang:'ja'});
  for (const args of [['x','1',''],['ab','.',''],['ab','..',''],['ab','1/2',''],['ab','a\\b',''],['ab','a b',''],
    ['ab','a|b',''],['ab','a\x7fb',''],['ab','x'.repeat(33),''],['ab','1','abcd'],['ab','1','',2]]) {
    assert.equal(await client.getPrintingImage(...args),null);
  }
  assert.equal(calls.length,0);
  const load = name => client.getPrintingImage('ab','A1','ja',0,{expectedName:name});
  const expected = {bytes:jpeg,resolvedLang:'ja',fallback:false};
  assert.deepEqual(await load('Sol Ring'),expected);
  assert.equal(await load('Other'),null);
  assert.deepEqual(await load('Sol Ring'),expected);
  assert.equal(calls.length,2);
  const key = printingKey('ab','A1','ja');
  assert.equal(store.readPrinting(key).status,'ok');
  const cold = new ScryfallClient(new CacheStore(dir),{fetchImpl:assert.fail});
  assert.deepEqual(await cold.getPrintingImage('ab','A1','ja',0,{expectedName:'Sol Ring'}),expected);
  const missing = () => client.getPrintingImage('ab','000','');
  assert.equal(await missing(),null); assert.equal(await missing(),null); assert.equal(calls.length,3);
  store.writePrinting(printingKey('ab','000',''),{savedAt:Date.now()-DAY,status:'not_found'});
  assert.equal(await missing(),null); assert.equal(calls.length,4);
});

test('版本图拒绝其他图源及 userinfo，成功元数据 30 天后刷新', async t => {
  let source = 'https://example.test/image.jpg';
  const {store,client,calls} = setup(t,() => ({...base,image_uris:{normal:source}}));
  const key = printingKey('ab','1','');
  for (const url of [source,'https://user@cards.scryfall.io/image.jpg','blob:https://cards.scryfall.io/image']) {
    source = url;
    assert.equal(await client.getPrintingImage('ab','1',''),null);
    store.writePrinting(key,{...store.readPrinting(key),savedAt:Date.now()-30*DAY});
  }
  assert.equal(calls.length,3);
  assert.ok(calls.every(c => c.url.hostname === 'api.scryfall.com'));
});

const sourceImage = 'https://images.mtgch.com/zhs/front.webp';
const mtgchUris = normal => ({ small: normal + '?size=small', normal, large: normal + '?size=large' });
const mtgchItem = {
  oracle_id: base.oracle_id, name: base.name, set: 'TST', set_translated_name: '测试系列', collector_number: '7',
  zhs_oracle: { name: '阳光戒', type_line: '神器', oracle_text: ' CARDNAME\\n异能\r\n' },
  zhs_card: { name: '阳光指环', type_line: '旧类别', printed_text: '旧文本' }, former_names: ['绰号'],
  zhs_image: { image_uris: mtgchUris(sourceImage), source: 'community' },
};

test('英文预热改写过期卡面后，热词典、冷词典和磁盘都保留已学别名', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { dir, store, client } = setup(t, url => {
    if (url.pathname === '/cards/named') return base;
    if (url.pathname === '/api/v2/result') return { items: [mtgchItem] };
    if (url.pathname === '/cards/collection') return { data: [base] };
    return null;
  });
  const vault = { dictionary: [] };
  const api = createApi({ store, vault, scryfall: client });
  const resolve = source => source.dictionary().names.get('阳光指环')?.en_name;

  assert.equal((await client.getCardDetails(base.name)).zh_source, 'mtgch');
  assert.equal(resolve(api), base.name);
  now += 30 * DAY + 1;
  await client.prefetchCollection([base.name]);

  const cardsDir = join(dir, 'cards');
  const [file] = readdirSync(cardsDir);
  const saved = JSON.parse(readFileSync(join(cardsDir, file), 'utf8'));
  assert.equal(saved.savedAt, now);
  assert.equal(saved.zh.checkedAt, null);
  assert.equal(saved.card.zh_name, '');
  assert.deepEqual(saved.aliases, ['阳光戒', '阳光指环']);
  assert.equal(resolve(api), base.name);
  assert.equal(resolve(createApi({ store: new CacheStore(dir), vault })), base.name);
});

test('中文刷新得到不同别名时，新旧别名都能匹配', async t => {
  let refresh = false;
  const newAlias = '太阳指环';
  const { store, client } = setup(t, url => {
    if (url.pathname === '/cards/named') return base;
    if (url.pathname === '/api/v2/result') return { items: [mtgchItem] };
    if (refresh && url.pathname === '/cards/search') return { data: [{ ...translated, lang: 'zhs', printed_name: newAlias }] };
    return null;
  });
  const api = createApi({ store, vault: { dictionary: [] }, scryfall: client });
  const resolve = alias => api.dictionary().names.get(alias)?.en_name;
  assert.equal((await client.getCardDetails(base.name)).zh_source, 'mtgch');
  assert.equal(resolve('阳光指环'), base.name);
  assert.equal(resolve(newAlias), undefined);

  refresh = true;
  const card = await client.getCardDetails(base.name, { refresh: true });
  assert.equal(card.zh_source, 'scryfall');
  assert.equal(card.zh_print_lang, 'zhs');
  assert.equal(store.readCard(base.name).card.zh_print_lang, 'zhs');
  assert.equal(card.zh_name, newAlias);
  assert.equal(resolve(newAlias), base.name);
  assert.equal(resolve('阳光指环'), base.name);
  assert.deepEqual(store.readCard(base.name).aliases, ['阳光戒', '阳光指环', newAlias]);
});

const untrusted = 'https://example.test/card.webp';
for (const [shape, image_uris] of [
  ['字符串', sourceImage],
  ['数组', [untrusted, sourceImage, sourceImage + '?later']],
  ['尺寸对象数组', [{ normal: untrusted }, { small: sourceImage }]],
  ['尺寸回退', { normal: untrusted, large: sourceImage, small: sourceImage + '?small' }],
]) {
  test('单卡与指定印刷按顺序选择可信中文图：' + shape, async t => {
    const item = { ...mtgchItem, zhs_image: { image_uris } };
    const { client, store, calls } = setup(t, url => {
      if (url.pathname === '/cards/named') return base;
      if (url.pathname === '/api/v2/result') return { items: [item] };
      if (url.pathname === '/api/v2/card') return item;
      if (url.href === sourceImage) return new Response(webp);
      return null;
    });
    await client.getCardDetails(base.name);
    assert.equal(store.imageSource(id, 0, 'zh'), sourceImage);
    assert.deepEqual(await client.getCardImage(id, 0, 'zh'), webp);
    assert.deepEqual(await client.getPrintingImage('tst', '7', 'zhs'), { bytes: webp, resolvedLang: 'zhs', fallback: false });
    assert.equal(calls.filter(c => c.url.href === sourceImage).length, 1);
    assert.ok(calls.every(c => c.url.href !== untrusted));
  });
}

for (const layout of ['normal', 'modal_dfc', 'transform', 'split', 'adventure', 'room', 'flip']) {
  test(layout + ' 按 oracle 与英文面名取中文，保留布局及图源', async t => {
    const separate = ['modal_dfc', 'transform'].includes(layout);
    const en = { ...base, layout };
    const item = structuredClone(mtgchItem);
    if (layout !== 'normal') {
      en.name = 'Front // Back';
      en.card_faces = ['Front', 'Back'].map(name => ({ name, image_uris: separate ? uris(name) : null }));
      Object.assign(item, { name: en.name, face_index: 1, face_name: 'Front', other_faces: [{
        face_index: 0, face_name: 'Back', zhs_card: { face_name: '背面', printed_text: 'CARDNAME\\n次面' },
        zhs_image: { image_uris: mtgchUris('https://images.mtgch.com/zhs/back.webp') },
      }] });
      item.zhs_oracle.face_name = '正面';
    }
    const { client, store, calls } = setup(t, url => {
      if (url.pathname === '/cards/named') return en;
      if (url.pathname === '/cards/search') return null;
      if (url.hostname === 'images.mtgch.com') return new Response(webp);
      return { items: [item] };
    });
    const card = await client.getCardDetails(en.name);
    assert.deepEqual(calls.map(c => c.url.pathname), ['/cards/named', '/cards/search', '/api/v2/result']);
    assert.equal(calls[2].url.origin, 'https://mtgch.com');
    assert.deepEqual(Object.fromEntries(calls[2].url.searchParams), {
      q: 'oracle_id:' + base.oracle_id, unique: 'oracle_id', prefer: 'chinese,newest', page_size: '1',
    });
    assert.equal(card.zh_source, 'mtgch');
    assert.equal(card.zh_print_lang, 'zhs');
    assert.equal(store.readCard(en.name).card.zh_print_lang, 'zhs');
    assert.equal(card.zh_print_set, 'tst');
    assert.equal(card.zh_print_set_name, '测试系列');
    assert.equal(card.zh_image_source, 'community');
    assert.equal(card.faces[0].printed_text, (layout === 'normal' ? '阳光戒' : '正面') + '\n异能');
    assert.equal(card.faces[0].printed_type_line, '神器');
    assert.equal(store.aliases['绰号'], undefined);
    assert.equal(store.aliases['阳光指环'], en.name);
    assert.equal(store.imageSource(id, 0, 'zh'), sourceImage);
    if (layout !== 'normal') {
      assert.equal(card.separate_images, separate);
      assert.equal(card.faces[1].printed_text, '背面\n次面');
      assert.equal(store.imageSource(id, 1, 'zh'), separate ? item.other_faces[0].zhs_image.image_uris.normal : sourceImage);
      assert.equal(store.aliases['背面'], en.name);
    }
    for (const [face, detail] of card.faces.entries()) {
      assert.equal(detail.image_url_zh, '/api/image?id=' + id + '&face=' + face + '&lang=zh');
      assert.deepEqual(await client.getCardImage(id, face, 'zh'), webp);
      assert.equal(calls.at(-1).url.href, store.imageSource(id, face, 'zh'));
    }
    assert.equal(store.readCard(en.name).zh.status, 'found');
  });
}

test('按 face_index 回退仅限等长，面数不符时只保留匹配名', async t => {
  const en = { ...base, name: 'Front // Back', card_faces: [{ name: 'Front' }, { name: 'Back' }] };
  const front = { ...mtgchItem, face_name: 'Front', face_index: 0, zhs_oracle: { face_name: '首面', oracle_text: '中文' } };
  const back = { ...mtgchItem, face_name: '', face_index: 1, zhs_oracle: { face_name: '次面', oracle_text: '次面中文' } };
  let item = { ...back, other_faces: [front] };
  const { client, store } = setup(t, url => url.pathname === '/cards/named' ? en : url.hostname === 'mtgch.com' ? { items: [item] } : null);
  const read = () => client.getCardDetails(en.name, { refresh: true });
  assert.deepEqual((await read()).faces.map(f => f.printed_name), ['首面', '次面']);
  for (const other_faces of [[], [back, { ...back, face_index: 2 }]]) {
    item = { ...front, other_faces };
    const card = await read();
    assert.equal(card.faces[0].printed_name, '首面');
    assert.equal(card.faces[1].printed_name, '');
    assert.equal(store.imageSource(id, 1, 'zh'), sourceImage);
  }
  const backOnly = 'https://images.mtgch.com/zhs/room-back-only.webp';
  item = {
    ...mtgchItem, layout: 'room', face_name: 'First', face_index: 0, zhs_image: null,
    zhs_oracle: { face_name: '首面', oracle_text: '首面中文' },
    other_faces: [{ ...mtgchItem, face_name: 'Second', face_index: 1, zhs_image: { image_uris: { normal: backOnly } },
      zhs_oracle: { face_name: '次面', oracle_text: '次面中文' } }],
  };
  const roomCard = await read();
  assert.equal(roomCard.separate_images, false);
  assert.ok(roomCard.faces[0].image_url_zh && roomCard.faces[1].image_url_zh);
  assert.deepEqual([store.imageSource(id, 0, 'zh'), store.imageSource(id, 1, 'zh')], [backOnly, backOnly]);
});

test('有效查询遇到无关 oracle 或无中文结果回退繁中', async t => {
  for (const [oracle, item] of [[base.oracle_id, { ...mtgchItem, oracle_id: id }],
    [base.oracle_id, { oracle_id: base.oracle_id }]]) {
    const { client, calls } = setup(t, url => url.pathname === '/cards/named' ? { ...base, oracle_id: oracle }
      : url.hostname === 'mtgch.com' ? { items: [item] }
      : url.searchParams.get('q').endsWith('zht') ? { data: [translated] } : { data: [] });
    const card = await client.getCardDetails(base.name);
    assert.equal(card.zh_source, 'scryfall');
    assert.equal(calls.filter(c => c.url.hostname === 'mtgch.com').length, 1);
  }
});

test('确认有中文和确认无中文均按 savedAt 保留 30 天', async t => {
  for (const status of ['found', 'none']) {
    const savedAt = Date.now() - 30 * DAY;
    let now = savedAt + 30 * DAY;
    const clock = t.mock.method(Date, 'now', () => now);
    const { client, store, calls } = setup(t, url =>
      url.pathname === '/cards/named' ? base : { data: [translated] });
    const [record] = seedEnglish(store, [base.name]);
    store.writeCard({ ...record, savedAt, zh: { status, source: status === 'found' ? 'mtgch' : '', checkedAt: savedAt - 1 } });
    await client.getCardDetails(base.name);
    assert.equal(calls.length, 0);
    now++;
    await client.getCardDetails(base.name);
    assert.deepEqual(calls.map(c => c.url.pathname), ['/cards/named', '/cards/search']);
    assert.deepEqual(store.readCard(base.name).zh, { status: 'found', source: 'scryfall', checkedAt: now });
    clock.mock.restore();
  }
});

function assertRetry(record, start) {
  if (record.zh) assert.equal(record.zh.status, 'unavailable');
  const retryAt = (record.zh ?? record).retryAt;
  assert.ok(retryAt >= start + 600000 && retryAt <= Date.now() + 600000);
}

for (const late of ['503', 'miss']) {
  test('普通重试返回 ' + late + ' 时，同名手动刷新独立执行一次', { timeout: 4000 }, async t => {
    const started = deferred(), delayed = deferred();
    const refreshStarted = deferred(), refreshSearch = deferred();
    let searches = 0;
    const { client, store, calls } = setup(t, url => {
      if (url.pathname === '/cards/collection') return { data: [base] };
      if (url.pathname === '/cards/named') return base;
      if (url.searchParams.get('q')?.endsWith('lang:zhs')) {
        if (++searches > 1) {
          refreshStarted.resolve();
          return refreshSearch.promise;
        }
        started.resolve();
        return delayed.promise;
      }
      return null;
    });
    await client.prefetchCollection([base.name]);
    const retry = client.getCardDetails(base.name);
    await started.promise;
    const refresh = client.getCardDetails(base.name, { refresh: true });
    const duplicate = client.getCardDetails(base.name, { refresh: true });
    assert.strictEqual(duplicate, refresh);
    await refreshStarted.promise;
    assert.equal(calls.filter(c => c.url.pathname === '/cards/named').length, 1);
    delayed.resolve(late === '503' ? new Response(null, { status: 503 }) : null);
    assert.equal((await retry).has_zh_print, false);
    refreshSearch.resolve({ data: [translated] });
    const fresh = await refresh;
    const saved = store.readCard(base.name);
    assert.equal(fresh.zh_name, translated.printed_name);
    assert.equal(saved.zh.status, 'found');
    assert.equal(saved.zh.retryAt, undefined);
    assert.equal(searches, 2);
  });
}

test('并发刷新在开始时取得新序号并覆盖先完成的普通查询结果', { timeout: 4000 }, async t => {
  const firstStarted = deferred(), firstSearch = deferred();
  const secondStarted = deferred(), secondSearch = deferred();
  let searches = 0;
  const { client, store, calls } = setup(t, url => {
    if (url.pathname === '/cards/named') return base;
    if (++searches === 1) { firstStarted.resolve(); return firstSearch.promise; }
    secondStarted.resolve();
    return secondSearch.promise;
  });
  const original = client.getCardDetails(base.name);
  await firstStarted.promise;
  const firstSeq = client.cardOpSeq;
  const refresh = client.getCardDetails(base.name.toLowerCase(), { refresh: true });
  assert.equal(client.cardOpSeq, firstSeq + 1);
  await secondStarted.promise;
  firstSearch.resolve({ data: [translated] });
  const initial = await original;
  const key = base.name.toLowerCase();
  assert.equal(initial.zh_name, translated.printed_name);
  assert.equal(client.cardCommittedSeq.get(key), firstSeq);
  assert.equal(client.cardOpSeq, firstSeq + 1);
  assert.deepEqual(store.readCard(base.name).card, initial);
  const changed = { ...translated, printed_name: '刷新译名' };
  secondSearch.resolve({ data: [changed] });
  const result = await refresh;
  assert.equal(result.zh_name, changed.printed_name);
  assert.deepEqual(store.readCard(base.name).card, result);
  assert.equal(client.cardCommittedSeq.get(key), firstSeq + 1);
  assert.deepEqual(calls.map(({ url }) => url.pathname), ['/cards/named', '/cards/search', '/cards/named', '/cards/search']);
});

test('在途刷新 503 时，独立的普通请求仍可查到并写入中文', { timeout: 4000 }, async t => {
  const named = deferred(), started = deferred();
  const { client, store, calls } = setup(t, url => {
    if (url.pathname === '/cards/named') { started.resolve(); return named.promise; }
    if (url.pathname === '/cards/collection') return { data: [base] };
    return { data: [translated] };
  });
  await client.prefetchCollection([base.name]);
  calls.length = 0;
  const refresh = client.getCardDetails(base.name, { refresh: true });
  await started.promise;
  const ordinary = client.getCardDetails(base.name.toLowerCase());
  assert.strictEqual(client.getCardDetails(base.name), ordinary);
  assert.strictEqual(client.getCardDetails(base.name.toLowerCase(), { refresh: true }), refresh);
  assert.notStrictEqual(ordinary, refresh);
  const result = await ordinary;
  assert.equal(result.zh_name, translated.printed_name);
  named.resolve(new Response(null, { status: 503 }));
  assert.deepEqual(await refresh, result);
  assert.deepEqual(store.readCard(base.name).card, result);
  assert.equal(result.zh_error, undefined);
  assert.deepEqual(calls.map(c => c.url.pathname), ['/cards/named', '/cards/search']);
  assert.equal(client.pending.size, 0);
});

test('冷启动从缓存识别双面全名，正面名与全名分别查询', async t => {
  const { client, store, dir, calls } = setup(t, () => ({ data: [translated] }));
  seedEnglish(store, ['Front // Back']);
  const cold = new CacheStore(dir);
  client.store = cold;
  const front = client.getCardDetails('Front');
  const full = client.getCardDetails('Front // Back');
  assert.notStrictEqual(front, full);
  const [a, b] = await Promise.all([front, full]);
  assert.equal(a.en_name, 'Front // Back');
  assert.deepEqual(a, b);
  assert.deepEqual(calls.map(c => c.url.pathname), ['/cards/search', '/cards/search']);
});

const doubleFaced = { ...base, name: 'Front // Back', layout: 'transform', card_faces: [
  { name: 'Front', image_uris: uris('front') }, { name: 'Back', image_uris: uris('back') },
] };
const translatedDoubleFaced = { ...translated, printed_name: '正面 // 背面', card_faces: [
  { printed_name: '正面', image_uris: uris('front-zh') }, { printed_name: '背面', image_uris: uris('back-zh') },
] };

for (const scenario of ['正面名先成功', '全名先成功', '正面名先确认无中文']) {
  test('空缓存和字典中双面牌并发：' + scenario, { timeout: 4000 }, async t => {
    const names = ['Front', doubleFaced.name];
    const english = names.map(() => deferred()), chinese = names.map(() => deferred());
    const named = deferred(), searching = names.map(() => deferred());
    let namedCount = 0, searchCount = 0;
    const { client, store, calls } = setup(t, url => {
      if (url.pathname === '/cards/named') {
        if (++namedCount === names.length) named.resolve();
        return english[names.indexOf(url.searchParams.get('exact'))].promise;
      }
      if (!url.searchParams.get('q')?.endsWith('lang:zhs')) return null;
      const index = searchCount++;
      searching[index].resolve();
      return chinese[index].promise;
    }, undefined, { mtgchDisabled: false });
    const call = routes({ store, scryfall: client, vault: { dictionary: [], lookupCard: async () => ({}) } });
    assert.equal(store.readCard(doubleFaced.name), null);
    const requests = names.map((name, index) => call('card', { name, refresh: index === 1 ? '1' : undefined }));
    await named.promise;
    for (const [index, reply] of english.entries()) {
      reply.resolve(doubleFaced);
      await searching[index].promise;
    }
    const ordinaryMisses = scenario === '正面名先确认无中文';
    const first = scenario === '全名先成功' ? 1 : 0, last = 1 - first;
    chinese[first].resolve(ordinaryMisses ? null : { data: [translatedDoubleFaced] });
    const firstCard = (await requests[first]).card;
    assert.equal(firstCard.zh_name, ordinaryMisses ? '' : translatedDoubleFaced.printed_name);
    assert.deepEqual(firstCard, store.readCard(doubleFaced.name).card);
    assert.equal(store.readCard(doubleFaced.name).zh.status, ordinaryMisses ? 'none' : 'found');
    assert.equal(client.hasPendingCard(doubleFaced.name), true);
    chinese[last].resolve(ordinaryMisses ? { data: [translatedDoubleFaced] } : new Response(null, { status: 503 }));
    const lastCard = (await requests[last]).card;
    const saved = store.readCard(doubleFaced.name);
    assert.deepEqual(lastCard, saved.card);
    assert.equal(saved.card.zh_name, translatedDoubleFaced.printed_name);
    if (!ordinaryMisses) assert.deepEqual(firstCard, saved.card);
    assert.equal(saved.zh.status, 'found');
    assert.equal(client.hasPendingCard(doubleFaced.name), false);
    assert.equal(client.pending.size, 0);
    assert.equal(searchCount, 2);
    assert.equal(calls.length, ordinaryMisses ? 6 : 4);
  });
}

for (const status of ['found', 'none', 'unavailable']) {
  test('同毫秒启动的旧请求晚到 ' + status + ' 时保留刷新写入的 found', { timeout: 4000 }, async t => {
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const firstStarted = deferred(), secondStarted = deferred();
    const firstNamed = deferred(), secondNamed = deferred();
    const firstSearch = deferred(), late = deferred();
    let zhsCalls = 0;
    const { client, store, calls } = setup(t, url => {
      if (url.pathname === '/cards/named') {
        if (url.searchParams.get('exact') === 'Front') {
          firstStarted.resolve();
          return firstNamed.promise;
        }
        secondStarted.resolve();
        return secondNamed.promise;
      }
      if (url.searchParams.get('q')?.endsWith('lang:zhs')) {
        if (++zhsCalls > 1) return { data: [translatedDoubleFaced] };
        firstSearch.resolve();
        return late.promise;
      }
      return null;
    }, undefined, { mtgchDisabled: false });

    const older = client.getCardDetails('Front');
    await firstStarted.promise;
    const refresh = client.getCardDetails(doubleFaced.name, { refresh: true });
    await secondStarted.promise;
    firstNamed.resolve(doubleFaced);
    await firstSearch.promise;
    secondNamed.resolve(doubleFaced);
    const newer = await refresh;
    const saved = store.readCard(doubleFaced.name);
    assert.equal(newer.zh_name, translatedDoubleFaced.printed_name);
    assert.equal(saved.zh.status, 'found');
    const olderPrint = { ...translatedDoubleFaced, printed_name: '旧译名' };
    late.resolve(status === 'found' ? { data: [olderPrint] }
      : status === 'unavailable' ? new Response(null, { status: 503 }) : null);
    assert.deepEqual(await older, newer);
    assert.deepEqual(store.readCard(doubleFaced.name), saved);
    assert.equal(saved.zh.checkedAt, now);
    assert.deepEqual(await client.getCardDetails('Front'), newer);
    assert.equal(store.aliases[olderPrint.printed_name], undefined);
    assert.deepEqual(calls.slice(4).map(({ url }) => url.pathname),
      status === 'none' ? ['/api/v2/result', '/cards/search'] : []);
  });
}

test('英文预热登记全名后，全名查询独立于身份尚未确定的正面名请求', { timeout: 4000 }, async t => {
  const started = deferred(), named = deferred();
  const other = { ...doubleFaced, name: 'Front // Other' };
  const { client, store, calls } = setup(t, url => {
    if (url.pathname === '/cards/named') {
      assert.equal(url.searchParams.get('exact'), 'Front');
      started.resolve();
      return named.promise;
    }
    if (url.pathname === '/cards/collection') return { data: [doubleFaced] };
    return { data: [translatedDoubleFaced] };
  });
  const front = client.getCardDetails('Front');
  await started.promise;
  await client.prefetchCollection([doubleFaced.name]);
  assert.equal(store.fullNameByFront.get('front'), doubleFaced.name);
  const full = client.getCardDetails(doubleFaced.name);
  assert.notStrictEqual(front, full);
  const result = await full;
  assert.equal(result.en_name, doubleFaced.name);
  assert.equal(result.zh_name, translatedDoubleFaced.printed_name);
  named.resolve(other);
  assert.equal((await front).en_name, other.name);
  assert.deepEqual(store.readCard(doubleFaced.name).card, result);
  assert.deepEqual(calls.map(c => c.url.pathname), ['/cards/named', '/cards/collection', '/cards/search', '/cards/search']);
  assert.equal(client.pending.size, 0);
});

test('模糊匹配命中已确认中文，简中 503 时按规范名保留', async t => {
  let offline = false;
  const { client, store, calls } = setup(t, url => {
    if (url.pathname === '/cards/named') return url.searchParams.has('fuzzy') || !offline ? base : null;
    if (offline) return new Response(null, { status: 503 });
    return { data: [translated] };
  });
  const card = await client.getCardDetails(base.name);
  assert.equal(card.zh_name, translated.printed_name);
  const { zh } = store.readCard(base.name);
  offline = true;
  calls.length = 0;
  const returned = await client.getCardDetails('Sol Ringg');
  const saved = store.readCard(base.name);
  assert.deepEqual(returned, card);
  assert.deepEqual(returned, saved.card);
  assert.equal(returned.zh_error, undefined);
  assert.equal(saved.zh.status, zh.status);
  assert.deepEqual(calls.map(({ url }) => [...url.searchParams.keys()][0]), ['exact', 'fuzzy', 'q']);
});

for (const [failingPath, elapsed] of [['/cards/named', 0], ['/cards/search', 0], ['/cards/search', 1]]) {
  test('英文预热替换过期记录时，前台 ' + failingPath + ' 失败（预热晚 ' + elapsed + ' 毫秒）', { timeout: 4000 }, async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const started = deferred(), pending = deferred();
    const preheated = { ...base, oracle_text: 'English preheat' };
    let offline = false;
    const { client, store } = setup(t, url => {
      if (url.pathname === '/cards/collection') return { data: [preheated] };
      if (offline && url.pathname === failingPath) { started.resolve(); return pending.promise; }
      if (url.pathname === '/cards/named') return base;
      return { data: [translated] };
    });
    const original = await client.getCardDetails(base.name);
    now += 31 * DAY;
    offline = true;
    const foreground = client.getCardDetails(base.name);
    await started.promise;
    now += elapsed;
    await client.prefetchCollection([base.name]);
    const english = store.readCard(base.name);
    assert.equal(english.card.id, original.id);
    assert.equal(english.card.faces[0].oracle_text, preheated.oracle_text);
    assert.equal(english.card.has_zh_print, false);
    pending.resolve(new Response(null, { status: 503 }));
    const returned = await foreground;
    assert.equal(original.zh_name, translated.printed_name);
    if (failingPath === '/cards/named') {
      assert.deepEqual(returned, original);
      assert.deepEqual(store.readCard(base.name), english);
    } else {
      assert.deepEqual(returned, { ...original, zh_error: '中文印刷查询暂不可用' });
      const saved = store.readCard(base.name);
      assert.deepEqual(saved.card, returned);
      assert.equal(saved.zh.retryAt, now + 600000);
      assert.equal(store.imageSource(id, 0, 'zh'), translated.image_uris.normal);
    }
  });
}

test('英文预热可替换同印刷 ID 的过期退避记录', { timeout: 4000 }, async t => {
  let now = Date.now(), offline = false;
  t.mock.method(Date, 'now', () => now);
  const collectionStarted = deferred(), collection = deferred();
  const { client, store, calls } = setup(t, url => {
    if (url.pathname === '/cards/named') return base;
    if (url.pathname === '/cards/collection') {
      collectionStarted.resolve();
      return collection.promise;
    }
    return offline ? new Response(null, { status: 503 }) : { data: [translated] };
  });
  const confirmed = await client.getCardDetails(base.name);
  const saved = store.readCard(base.name);
  now += 31 * DAY;
  offline = true;
  calls.length = 0;
  const prefetch = client.prefetchCollection([base.name]);
  await collectionStarted.promise;
  const fallback = { ...confirmed, zh_error: '中文印刷查询暂不可用' };
  assert.deepEqual(await client.getCardDetails(base.name), fallback);
  const retrying = store.readCard(base.name);
  assert.deepEqual(retrying, { ...saved, card: fallback,
    zh: { ...saved.zh, status: 'unavailable', checkedAt: null, retryAt: now + 600000 } });
  collection.resolve({ data: [base] });
  await prefetch;
  const english = store.readCard(base.name);
  assert.equal(english.card.id, confirmed.id);
  assert.equal(english.card.has_zh_print, false);
  assert.equal(english.zh.retryAt, undefined);
  assert.deepEqual(calls.map(({ url }) => url.pathname), ['/cards/collection', '/cards/named', '/cards/search']);
});

test('手动刷新遇到临时故障时复用已确认的中文缓存', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let offline = false;
  const { client, store } = setup(t, url => {
    if (url.pathname === '/cards/named') return base;
    if (url.pathname === '/api/v2/result') return new Response(null, { status: 503 });
    return offline ? null : { data: [translated] };
  });
  const fresh = await client.getCardDetails(base.name);
  const saved = store.readCard(base.name);
  offline = true;
  assert.deepEqual(await client.getCardDetails(base.name, { refresh: true }), fresh);
  assert.deepEqual(store.readCard(base.name), saved);
});

for (const status of ['found', 'none']) {
  test('过期 ' + status + ' 遇持续故障，十分钟内只查一次中文', async t => {
    let now = Date.now(), offline = false;
    t.mock.method(Date, 'now', () => now);
    const { client, store, calls } = setup(t, url => {
      if (url.pathname === '/cards/named') return base;
      if (offline) return new Response(null, { status: 503 });
      return status === 'found' ? { data: [translated] } : null;
    }, undefined, { mtgchDisabled: false });
    const confirmed = await client.getCardDetails(base.name);
    const saved = store.readCard(base.name);
    assert.equal(saved.zh.status, status);
    now += 31 * DAY;
    offline = true;
    calls.length = 0;
    const fallback = { ...confirmed, zh_error: '中文印刷查询暂不可用' };
    assert.deepEqual(await client.getCardDetails(base.name), fallback);
    const retrying = store.readCard(base.name);
    assert.deepEqual(retrying, { ...saved, card: fallback,
      zh: { ...saved.zh, status: 'unavailable', checkedAt: null, retryAt: now + 600000 } });
    assert.equal(client.needsChinese({ ...retrying, savedAt: now }), false);
    now += 599999;
    assert.deepEqual(await client.getCardDetails(base.name), fallback);
    assert.deepEqual(calls.map(({ url }) => url.pathname), ['/cards/named', '/cards/search']);
    now++;
    assert.deepEqual(await client.getCardDetails(base.name), fallback);
    assert.equal(calls.filter(({ url }) => url.pathname === '/cards/search').length, 2);
  });
}

test('新鲜 none 强刷得到 retry:true 时保留旧记录并且无 zh_error', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { client, store } = setup(t, url => url.pathname === '/cards/named' ? base : null,
    undefined, { mtgchDisabled: false });
  await client.getCardDetails(base.name);
  const confirmed = store.readCard(base.name);
  assert.equal(confirmed.zh.status, 'none');
  t.mock.method(client, 'lookupChinese', async () => ({ zh: null, source: '', retry: true }));
  const returned = await client.getCardDetails(base.name, { refresh: true });
  assert.equal(returned.zh_error, undefined);
  assert.deepEqual(returned, confirmed.card);
  assert.deepEqual(store.readCard(base.name), confirmed);
});

test('仅有英文预热缓存时，强刷 named 503 只在响应附加 zh_error', async t => {
  const { client, store, calls } = setup(t, url => url.pathname === '/cards/collection'
    ? { data: [base] } : new Response(null, { status: 503 }));
  await client.prefetchCollection([base.name]);
  const english = store.readCard(base.name);
  const write = t.mock.method(store, 'writeCard');
  const call = routes({ store, scryfall: client, vault: { dictionary: [], lookupCard: async () => ({}) } });
  const result = await call('card', { name: base.name, refresh: '1' });
  assert.deepEqual(result.card, { ...english.card, zh_error: '中文印刷查询暂不可用' });
  assert.deepEqual(store.readCard(base.name), english);
  assert.equal(write.mock.callCount(), 1);
  assert.deepEqual(write.mock.calls[0].arguments, [english]);
  assert.deepEqual(calls.map(({ url }) => url.pathname), ['/cards/collection', '/cards/named']);
});

test('卡面缓存是空对象时，手动刷新请求上游并修复磁盘', async t => {
  const { dir, client, store, calls } = setup(t, url => url.pathname === '/cards/named' ? base : { data: [translated] });
  seedEnglish(store, [base.name]);
  const cardsDir = join(dir, 'cards');
  const [file] = readdirSync(cardsDir);
  const path = join(cardsDir, file);
  writeFileSync(path, '{}');

  const call = routes({ store, scryfall: client, vault: { dictionary: [], lookupCard: async () => ({}) } });
  const result = await call('card', { name: base.name, refresh: '1' });
  assert.deepEqual(calls.map(({ url }) => url.pathname), ['/cards/named', '/cards/search']);
  assert.equal(result.error, undefined);
  assert.equal(result.card.zh_name, translated.printed_name);
  const repaired = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(repaired.card, result.card);
  assert.equal(repaired.zh.status, 'found');
});

test('旧英文缓存过期遇 named 503 时附加 zh_error，已检查的退避记录强刷时原样返回', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { client, store, calls } = setup(t, () => new Response(null, { status: 503 }));
  const [entry] = seedEnglish(store, [base.name]);
  const legacy = { ...entry, savedAt: now - 31 * DAY };
  store.writeCard(legacy);
  assert.deepEqual(await client.getCardDetails(base.name), { ...legacy.card, zh_error: '中文印刷查询暂不可用' });
  assert.deepEqual(store.readCard(base.name).card, legacy.card);

  store.writeCard({ ...entry, zh: { ...entry.zh, checkedAt: now, retryAt: now + 600000 } });
  const checked = store.readCard(base.name);
  const write = t.mock.method(store, 'writeCard');
  assert.deepEqual(await client.getCardDetails(base.name, { refresh: true }), checked.card);
  assert.deepEqual(store.readCard(base.name), checked);
  assert.equal(write.mock.callCount(), 0);
  assert.deepEqual(calls.map(({ url }) => url.pathname), ['/cards/named', '/cards/named']);
});

test('/api/card 写缓存遇 ENOSPC 时返回旧牌面', async t => {
  let en = base, zh = translated;
  const { client, store } = setup(t, url => url.pathname === '/cards/named' ? en : { data: [zh] });
  await client.getCardDetails(base.name);
  const saved = store.readCard(base.name);
  en = { ...base, id: '00000000-1234-5678-abcd-000000000002' };
  zh = { ...zh, printed_name: '新中文名' };
  const write = t.mock.method(store, 'writeCard', () => {
    throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });
  });
  const api = createApi({ store, scryfall: client, vault: { dictionary: [], lookupCard: async () => ({}) } });
  const http = await startHttp({ projectId: 'ca4d', api, token: 'fixture' });
  t.after(() => http.server.close());
  const query = new URLSearchParams({ name: base.name, refresh: '1' });
  const response = await fetch(http.baseUrl + '/api/card?' + query, { headers: { 'X-Viewer-Token': 'fixture' } });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(write.mock.callCount(), 1);
  assert.equal(write.mock.calls[0].arguments[0].card.id, en.id);
  assert.equal(write.mock.calls[0].arguments[0].card.zh_name, zh.printed_name);
  assert.deepEqual(result.card, saved.card);
  assert.equal(result.error, undefined);
  assert.deepEqual(store.readCard(base.name), saved);
  assert.equal(store.imageSource(saved.card.id, 0, 'zh'), translated.image_uris.normal);
  assert.equal(store.imageSource(en.id, 0, 'zh'), null);
});

for (const failure of ['network', 'timeout', '503', '429', 'disabled', 'zhs', 'zht', 'zht-hit']) {
  test(failure + ' 临时故障保存十分钟退避', async t => {
    const { client, store, calls } = setup(t, url => {
      if (url.pathname === '/cards/named') return base;
      if (url.hostname === 'mtgch.com') {
        if (failure === 'network') throw Error('offline');
        if (failure === 'timeout') throw new DOMException('timeout', 'TimeoutError');
        if (failure === 'zht-hit') return new Response(null, { status: 503 });
        if (['429', '503'].includes(failure)) return new Response(null, { status: Number(failure) });
        return null;
      }
      if (url.searchParams.get('q').endsWith('zht') && failure === 'zht-hit') return { data: [translated] };
      return url.searchParams.get('q').endsWith('lang:' + failure) ? new Response(null, { status: 503 }) : null;
    }, undefined, { mtgchDisabled: failure === 'disabled' });
    const start = Date.now();
    const card = await client.getCardDetails(base.name);
    const record = store.readCard(base.name);
    assertRetry(record, start);
    assert.equal(card.zh_error, failure === 'zhs' ? '中文印刷查询暂不可用' : undefined);
    assert.deepEqual(card, record.card);
    if (failure === 'disabled' || failure === 'zhs') assert.ok(calls.every(c => c.url.hostname !== 'mtgch.com'));
    const count = calls.length;
    assert.deepEqual(await client.getCardDetails(base.name), card);
    assert.equal(calls.length, count);
    store.writeCard({ ...record, zh: { ...record.zh, retryAt: start - 1 } });
    client.mtgchDisabled = false;
    client.mtgchCooldownUntil = 0;
    client.fetchImpl = async () => Response.json({ data: [translated] });
    await client.getCardDetails(base.name);
    assert.equal(store.readCard(base.name).zh.status, 'found');
    assert.equal(store.readCard(base.name).zh.retryAt, undefined);
  });
}

test('429 秒数、HTTP-date、默认值与上下限，冷却期间不发请求', async t => {
  for (const [value, seconds] of [['3',3], [new Date(Date.now() + 30000).toUTCString(),30],
    ['n/a',15], ['0',1], ['1000',60]]) {
    const { client, calls } = setup(t, () => new Response(null, { status: 429, headers: { 'Retry-After': value } }));
    const before = Date.now();
    const limited = { outcome: 'unavailable', rateLimited: true };
    const first = client.mtgchRequest('result', {});
    const queued = client.mtgchRequest('result', {});
    assert.deepEqual(await first, limited);
    assert.deepEqual(await queued, limited);
    const ms = client.mtgchCooldownUntil - before;
    assert.ok(ms >= seconds * 1000 - 1100 && ms <= seconds * 1000 + 100);
    assert.deepEqual(await client.mtgchRequest('result', {}), limited);
    assert.equal(calls.length, 1);
  }
});

test('mtgch 独立队列限制等待时间，超时的排队请求不会再发送', async t => {
  let release;
  const { client, calls } = setup(t, () => new Promise(resolve => { release = resolve; }),
    undefined, { mtgchMaxQueueWaitMs: 25, mtgchMinIntervalMs: 1 });
  const first = client.mtgchRequest('result', {});
  const next = await client.mtgchRequest('card', {});
  assert.deepEqual(next, { outcome: 'unavailable' });
  release({ items: [] });
  await first;
  await client.mtgchTurn;
  assert.equal(calls.length, 1);
});

test('指定印刷冷缓存由英文升级到简中 WebP，校验 set 与编号', async t => {
  for (const patch of [{}, { set: 'ERR' }, { collector_number: '8' }]) {
    const { client, store, calls } = setup(t, url => {
      if (url.pathname.endsWith('/zhs')) return null;
      if (url.hostname === 'mtgch.com') return { ...mtgchItem, ...patch };
      if (url.hostname === 'images.mtgch.com') return new Response(webp);
      if (url.hostname === 'cards.scryfall.io') return new Response(jpeg);
      return { ...base, lang: 'en' };
    });
    const key = printingKey('tst', '7', 'zhs');
    const file = imageKey(uris('sol').normal);
    store.writePrinting(key, { savedAt: Date.now(), retryAt: 0, status: 'ok', resolved_lang: 'en', en_name: base.name, images: [uris('sol').normal] });
    store.writeImage(file, jpeg);
    const result = await client.getPrintingImage('tst', '7', 'zhs', 0, { expectedName: base.name });
    const hit = !Object.keys(patch).length;
    assert.deepEqual(result, { bytes: hit ? webp : jpeg, resolvedLang: hit ? 'zhs' : 'en', fallback: !hit });
    assert.equal(store.readPrinting(key).retryAt, null);
    assert.deepEqual(store.readImage(imageKey(store.readPrinting(key).images[0])), result.bytes);
    assert.deepEqual(store.readImage(file), jpeg);
    if (hit) assert.equal(calls.at(-1).url.href, sourceImage);
    const url = calls[1].url;
    assert.equal(url.pathname, '/api/v2/card');
    assert.deepEqual(Object.fromEntries(url.searchParams), { set: 'tst', collector_number: '7' });
    const record = store.readPrinting(key);
    assert.equal(record.resolved_lang, result.resolvedLang);
  }
});

for (const unavailable of [true, false]) {
  test('到期的简中印刷图' + (unavailable ? '遇 429 保留已有图' : '查新成功后复用同 URL 的图'), async t => {
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const current = { ...base, lang: 'zhs' };
    const oldBytes = Buffer.from('ffd8ff01', 'hex'), newBytes = Buffer.from('ffd8ff02', 'hex');
    const { client, store, calls } = setup(t, url => {
      if (url.pathname === '/cards/tst/7/zhs') {
        return unavailable ? new Response(null, { status: 429 }) : current;
      }
      assert.equal(url.href, current.image_uris.normal);
      return unavailable ? new Response(null, { status: 503 }) : new Response(newBytes);
    });
    const key = printingKey('tst', '7', 'zhs');
    const file = imageKey(current.image_uris.normal);
    store.writePrinting(key, { savedAt: now - 31 * DAY, status: 'ok', lang: 'zhs',
      resolved_lang: 'zhs', en_name: base.name, images: [current.image_uris.normal] });
    store.writeImage(file, oldBytes);

    const result = await client.getPrintingImage('tst', '7', 'zhs', 0, { expectedName: base.name });
    const expected = oldBytes;
    assert.deepEqual(result, { bytes: expected, resolvedLang: 'zhs', fallback: false });
    assert.deepEqual(store.readImage(file), expected);
    assert.equal(store.readPrinting(key).retryAt, unavailable ? now + 600000 : null);
    assert.deepEqual(calls.map(c => c.url.pathname), ['/cards/tst/7/zhs']);
  });
}

test('指定简中版本的临时错误保留英文图并退避，默认印刷故障也可重试', async t => {
  for (const stage of ['scryfall', 'mtgch', 'default', 'disabled']) {
    const { client, store, calls } = setup(t, url => {
      if (url.pathname.endsWith('/zhs')) return stage === 'scryfall' ? new Response(null, { status: 429 }) : null;
      if (url.hostname === 'mtgch.com') return stage === 'mtgch' ? new Response(null, { status: 503 }) : null;
      if (url.hostname === 'cards.scryfall.io') return new Response(jpeg);
      if (stage === 'default') throw Error('offline');
      return { ...base, lang: 'en' };
    }, undefined, { mtgchDisabled: stage === 'disabled' });
    const start = Date.now();
    const load = () => client.getPrintingImage('tst', '7', 'zhs');
    const result = await load();
    if (['default', 'scryfall'].includes(stage)) assert.equal(result, null);
    else assert.equal(result.fallback, true);
    assertRetry(store.readPrinting(printingKey('tst', '7', 'zhs')), start);
    if (['scryfall', 'disabled'].includes(stage)) assert.ok(calls.every(c => c.url.hostname !== 'mtgch.com'));
    const count = calls.length;
    await load();
    assert.equal(calls.length, count);
  }
});

test('卡图入盘与输出双检签名，长度声明或流超过 8 MiB 时取消', async t => {
  let response;
  const { client, store } = setup(t, () => response);
  store.writeCard({ card: { id, en_name: base.name }, images: { en: [sourceImage] } });
  let file = imageKey(sourceImage);
  const load = () => routes({ scryfall: client })('image', { id });
  const invalid = [Buffer.from('<html>error</html>'), Buffer.from([255,216]), Buffer.alloc(0)];
  for (const bytes of invalid) {
    response = new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } });
    assert.equal((await load()).status, 404);
    assert.equal(store.readImage(file), null);
  }
  for (const oversizedHeader of [true, false]) {
    let cancelled = false, pulls = 0;
    const stream = new ReadableStream({
      pull(controller) {
        pulls++;
        controller.enqueue(pulls === 1 ? Buffer.alloc(MAX_IMAGE_BYTES, 255) : jpeg);
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    response = new Response(stream, { headers: oversizedHeader ? { 'Content-Length': String(MAX_IMAGE_BYTES + 1) } : {} });
    assert.equal((await load()).status, 404);
    assert.equal(pulls, oversizedHeader ? 0 : 2);
    assert.ok(cancelled);
    assert.equal(store.readImage(file), null);
  }
  const record = store.readCard(base.name);
  for (const [bytes, mime] of [[jpeg, 'image/jpeg'], [png, 'image/png'], [webp, 'image/webp']]) {
    file = imageKey(sourceImage + '?' + mime);
    store.writeCard({ ...record, images: { en: [sourceImage + '?' + mime] } });
    response = new Response(bytes, { headers: { 'Content-Type': 'text/plain' } });
    const result = await load();
    assert.equal(result.headers.get('Content-Type'), mime);
    assert.equal(result.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
    assert.deepEqual(store.readImage(file), bytes);
  }
  for (const bytes of [...invalid, Buffer.concat([jpeg, Buffer.alloc(MAX_IMAGE_BYTES)])]) {
    store.writeImage(file, bytes); // Disk entry created by an older version.
    response = new Response('<html>still unavailable</html>');
    assert.equal((await load()).status, 404);
    assert.equal(detectImageMime(bytes), null);
  }
});

test('mtgch 图片最多四个在途，释放槽位后继续读流', async t => {
  const bodies = [];
  const { client, store, calls } = setup(t, () => new Response(new ReadableStream({
    start(controller) { bodies.push(controller); },
  })));
  store.writeCard({ card: { id, en_name: base.name }, images: { en: [sourceImage] } });
  const jobs = Array.from({ length: 6 }, () => client.getCardImage(id, 0, 'en'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bodies.length, 4);
  for (const body of bodies.slice()) { body.enqueue(webp); body.close(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bodies.length, 6);
  for (const body of bodies.slice(4)) { body.enqueue(webp); body.close(); }
  assert.deepEqual(await Promise.all(jobs), Array(6).fill(webp));
  assert.ok(calls.every(c => c.options.redirect === 'error'));
});

test('mtgch 印刷 Room 共用正面图，独立双面缺图时保留空值', async t => {
  for (const layout of ['room', 'transform']) {
    const { client, store } = setup(t, url => {
      if (url.hostname === 'images.mtgch.com') return new Response(webp);
      if (url.hostname !== 'mtgch.com') return null;
      return { ...mtgchItem, layout, face_index: 0, other_faces: [{ face_index: 1 }] };
    });
    const back = await client.getPrintingImage('tst', '7', 'zhs', 1, { expectedName: base.name });
    assert.deepEqual(back?.bytes, layout === 'room' ? webp : undefined);
    assert.equal(store.readPrinting(printingKey('tst','7','zhs')).resolved_lang, 'zhs');
  }
});

test('指定印刷共图布局返回两个不同的可信图源时，两面都取正面图', async t => {
  for (const flags of [{ layout: 'room' }, { layout: 'split' }, { layout: 'adventure' }, { layout: 'flip' },
    { layout: 'transform', separate_images: false }]) {
    const item = { ...mtgchItem, ...flags, face_index: 0, other_faces: [
      { face_index: 1, zhs_image: { image_uris: mtgchUris('https://images.mtgch.com/zhs/back.webp') } },
    ] };
    const { client, store } = setup(t, url => {
      if (url.pathname === '/api/v2/card') return item;
      if (url.href === sourceImage) return new Response(webp);
      return null;
    });
    const back = await client.getPrintingImage('tst', '7', 'zhs', 1);
    assert.deepEqual(back, { bytes: webp, resolvedLang: 'zhs', fallback: false }, flags.layout);
    const record = store.readPrinting(printingKey('tst', '7', 'zhs'));
    assert.deepEqual(record.images, [sourceImage, sourceImage], flags.layout);
    assert.equal(record.separate_images, false, flags.layout);
  }
});

test('指定印刷只有背面中文图时按布局处理正面', async t => {
  for (const layout of ['transform', 'room']) {
    const { client, store } = setup(t, url => {
      if (url.href === sourceImage) return new Response(webp);
      if (url.pathname === '/api/v2/card') return { ...mtgchItem, layout, zhs_image: null,
        other_faces: [{ face_index: 1, zhs_image: mtgchItem.zhs_image }] };
      return null;
    });
    const load = face => client.getPrintingImage('tst', '7', 'zhs', face);
    const expected = { bytes: webp, resolvedLang: 'zhs', fallback: false };
    assert.deepEqual(await load(1), expected);
    const separate = layout === 'transform';
    assert.deepEqual(await load(0), separate ? null : expected);
    const record = store.readPrinting(printingKey('tst', '7', 'zhs'));
    assert.deepEqual(record.images, [separate ? null : sourceImage, sourceImage]);
    assert.equal(record.separate_images, separate);
  }
});

test('mtgch 默认间隔、排队预算及环境停用开关', async t => {
  const { store } = setup(t, assert.fail);
  const defaults = new ScryfallClient(store);
  assert.equal(defaults.mtgchMinIntervalMs, 1050);
  assert.equal(defaults.mtgchMaxQueueWaitMs, 5000);
  const prior = process.env.MTG_MTGCH_DISABLED;
  try {
    process.env.MTG_MTGCH_DISABLED = '1';
    assert.equal(new ScryfallClient(store).mtgchDisabled, true);
  } finally {
    if (prior === undefined) delete process.env.MTG_MTGCH_DISABLED;
    else process.env.MTG_MTGCH_DISABLED = prior;
  }
  const { client, calls } = setup(t, () => ({ items: [] }), undefined, { mtgchMinIntervalMs: 40, mtgchMaxQueueWaitMs: 50 });
  const results = await Promise.all(Array.from({ length: 3 }, () => client.mtgchRequest('result', {})));
  assert.deepEqual(results.map(r => r.outcome), ['hit', 'hit', 'unavailable']);
  assert.ok(calls[1].time - calls[0].time >= 38);
});

for (const path of ['单卡', '指定印刷']) {
  test(path + '在 mtgch 停用时仍于退避到期后重试 Scryfall', async t => {
    const prior = process.env.MTG_MTGCH_DISABLED;
    process.env.MTG_MTGCH_DISABLED = '1';
    t.after(() => {
      if (prior === undefined) delete process.env.MTG_MTGCH_DISABLED;
      else process.env.MTG_MTGCH_DISABLED = prior;
    });
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let recovered = false;
    const { client, store, calls } = setup(t, url => {
      if (url.pathname === '/cards/named') return base;
      if (url.hostname === 'cards.scryfall.io') return new Response(jpeg);
      if (url.pathname === '/cards/tst/7') return { ...base, lang: 'en' };
      if (url.pathname === '/cards/tst/7/zhs') return recovered ? { ...base, lang: 'zhs' } : new Response(null, { status: 503 });
      if (url.searchParams.get('q')?.endsWith('lang:zht')) return recovered ? { data: [translated] } : new Response(null, { status: 503 });
      return null;
    });
    const card = path === '单卡';
    const load = () => card ? client.getCardDetails(base.name) : client.getPrintingImage('tst', '7', 'zhs');
    const record = () => card ? store.readCard(base.name) : store.readPrinting(printingKey('tst', '7', 'zhs'));
      await load();
    assertRetry(record(), now);
    const retryAt = (record().zh ?? record()).retryAt;
    const before = calls.length;
    recovered = true;
    now = retryAt - 1;
    await load();
    assert.equal(calls.length, before);
    now = retryAt;
    const result = await load();
    if (card) {
      assert.equal(result.zh_source, 'scryfall');
      assert.equal(result.faces[0].printed_name, translated.printed_name);
      assert.deepEqual(calls.slice(before).map(c => c.url.searchParams.get('q').split(':').at(-1)), ['zhs', 'zht']);
    } else {
      assert.deepEqual(result, { bytes: jpeg, resolvedLang: 'zhs', fallback: false });
      assert.equal(calls[before].url.pathname, '/cards/tst/7/zhs');
    }
    if (card) {
      assert.equal(record().zh.status, 'found');
      assert.equal(record().zh.retryAt, undefined);
    } else assert.equal(record().retryAt, null);
    assert.ok(calls.every(c => c.url.hostname !== 'mtgch.com'));
  });
}

test('错误 expectedName 后正确牌名命中同一份 mtgch 印刷元数据', async t => {
  const { client, store, calls, dir } = setup(t, url => {
    if (url.pathname.endsWith('/zhs')) return null;
    if (url.pathname === '/api/v2/card') return mtgchItem;
    if (url.hostname === 'images.mtgch.com') return new Response(webp);
    return { ...base, lang: 'en' };
  });
  const load = (c, expectedName) => c.getPrintingImage('tst', '7', 'zhs', 0, { expectedName });
  assert.equal(await load(client, 'Other'), null);
  const cached = store.readPrinting(printingKey('tst', '7', 'zhs'));
  assert.equal(cached.en_name, base.name);
  assert.equal(cached.resolved_lang, 'zhs');
  assert.equal(cached.retryAt, null);
  assert.deepEqual(calls.map(c => c.url.pathname), ['/cards/tst/7/zhs', '/api/v2/card']);
  const cold = new ScryfallClient(new CacheStore(dir), { fetchImpl: client.fetchImpl });
  assert.deepEqual(await load(cold, base.name), { bytes: webp, resolvedLang: 'zhs', fallback: false });
  assert.deepEqual(calls.slice(2).map(c => c.url.href), [sourceImage]);
});

test('空的 mtgch 结果列表确认未命中', async t => {
  const { client, store } = setup(t, url => {
    if (url.pathname === '/cards/named') return base;
    return url.pathname === '/api/v2/result' ? { items: [] } : null;
  });
  assert.equal((await client.getCardDetails(base.name)).has_zh_print, false);
  const record = store.readCard(base.name);
  assert.deepEqual(record.zh, { status: 'none', source: '', checkedAt: record.zh.checkedAt });
});

for (const endpoint of ['result', 'card']) {
  test(endpoint + ' 接受缺省和空数组 other_faces，拒绝显式 null', async t => {
    for (const fields of [{}, { other_faces: [] }, { other_faces: null }]) {
      const item = { ...mtgchItem, ...fields };
      const { client } = setup(t, () => endpoint === 'result' ? { items: [item] } : item);
      assert.equal((await client.mtgchRequest(endpoint, {})).outcome, fields.other_faces === null ? 'unavailable' : 'hit');
    }
  });

  test(endpoint + ' 的 HTTP 200 响应结构错误时保存十分钟退避', async t => {
    const badFaces = [null, [null], ['back'], [[]], {}].map(other_faces => ({ ...mtgchItem, other_faces }));
    const payloads = endpoint === 'result' ? [{ message: 'bad gateway' }, { items: {} },
      ...[{}, null, { oracle_id: '  ' }, ...badFaces].map(item => ({ items: [item] })),
      { items: [mtgchItem, {}] }]
      : [{ message: 'bad gateway' }, { ...mtgchItem, name: ' ' }, { ...mtgchItem, set: 42 },
        { ...mtgchItem, set: ' ' }, { ...mtgchItem, collector_number: 7 }, { ...mtgchItem, collector_number: ' ' }, ...badFaces];
    for (const payload of payloads) {
      const { client, store, calls } = setup(t, url => {
        if (url.pathname === '/cards/named') return base;
        if (url.hostname === 'mtgch.com') return payload;
        return null;
      });
      const start = Date.now();
      if (endpoint === 'result') {
        assert.equal((await client.getCardDetails(base.name)).has_zh_print, false);
        assertRetry(store.readCard(base.name), start);
      } else {
        assert.equal(await client.getPrintingImage('tst', '7', 'zhs'), null);
        assertRetry(store.readPrinting(printingKey('tst', '7', 'zhs')), start);
      }
      assert.ok(calls.some(c => c.url.pathname === '/api/v2/' + endpoint));
    }
  });
}

for (const kind of ['单卡', '指定印刷']) {
  test(kind + '图片缓存中的旧 HTML 会被有效图片覆盖', async t => {
    const card = kind === '单卡';
    const source = card ? uris('sol').normal : sourceImage;
    const bytes = card ? jpeg : webp;
    const { store, client, calls, dir } = setup(t, () => new Response(bytes));
    const key = printingKey('tst', '7', 'zhs');
    if (card) store.writeCard({ card: { id, en_name: base.name }, images: { en: [source] } });
    else store.writePrinting(key, { savedAt: Date.now(), status: 'ok', resolved_lang: 'zhs',
      en_name: base.name, retryAt: null, images: [source] });
    const file = imageKey(source);
    store.writeImage(file, Buffer.from('<html>bad gateway</html>'));
    const load = () => card ? client.getCardImage(id, 0, 'en') : client.getPrintingImage('tst', '7', 'zhs');
    const expected = card ? bytes : { bytes, resolvedLang: 'zhs', fallback: false };
    assert.deepEqual(await load(), expected);
    assert.deepEqual(readFileSync(join(dir, 'images', file)), bytes);
    assert.deepEqual(await load(), expected);
    assert.deepEqual(calls.map(c => c.url.href), [source]);
  });
}

// 空壳印次：带 lang 但 printed_name 为空。取 data[0] 会把「有中文印次」误当成「有中文」。
const shell = { printed_name: null, set: 'pl24', collector_number: '7', released_at: '2024-02-08' };
const solid = { printed_name: '龙袭风暴', set: 'ima', collector_number: '125', released_at: '2017-11-17' };
const dualFace = { printed_name: null, set: 'tst', collector_number: '1',
  card_faces: [{ printed_name: '酸液吐息' }, { printed_name: '酸液吞咽' }] };

test('chinese() 跳过空壳印次，取第一条真带中文名的印次', async t => {
  const { client } = setup(t, url => url.pathname === '/cards/search' ? { data: [shell, solid] } : null);
  assert.equal((await client.chinese(base.oracle_id, 'zhs'))?.printed_name, '龙袭风暴');
});

test('chinese() 双面牌：顶层 printed_name 为空时看 card_faces', async t => {
  const { client } = setup(t, url => url.pathname === '/cards/search' ? { data: [shell, dualFace] } : null);
  assert.equal((await client.chinese(base.oracle_id, 'zhs'))?.set, 'tst');
});

test('chinese() 全部是空壳印次时返回 null，交回 lookupChinese 回落 mtgch', async t => {
  const { client } = setup(t, url => url.pathname === '/cards/search' ? { data: [shell, shell] } : null);
  assert.equal(await client.chinese(base.oracle_id, 'zhs'), null);
});

test('印刷查询转义、跨页合并语言与工艺、三页上限及七天磁盘缓存', async t => {
  const name = 'A "B" \\ C';
  const print = { set: 'tst', set_name: 'Test', collector_number: '1', released_at: '2025-01-01', id, rarity: 'rare' };
  let failure = '';
  const { client, dir, store, calls } = setup(t, url => {
    if (failure === '404') return null;
    if (failure) throw Error('离线');
    assert.equal(url.pathname, '/cards/search');
    const p = url.searchParams;
    assert.equal(p.get('q'), '!"A \\"B\\" \\\\ C"');
    for (const [k, v] of Object.entries({ unique: 'prints', include_multilingual: 'true', order: 'released', dir: 'desc' })) assert.equal(p.get(k), v);
    const n = Number(p.get('page') || 1);
    return { data: [{ ...print, lang: ['zhs', 'ja', 'en'][n-1], finishes: n === 2 ? ['foil'] : ['nonfoil'] }], has_more: true };
  });
  const result = await client.getCardPrintings(name);
  assert.equal(calls.length, 3);
  assert.deepEqual(result, { truncated: true, printings: [{ set_code: 'tst', set_name: 'Test', collector_number: '1',
    released_at: '2025-01-01', rarity: 'rare', finishes: ['nonfoil', 'foil'], langs: ['en', 'ja', 'zhs'], scryfall_id: id }] });
  assert.deepEqual(new CacheStore(dir).readPrintings(name), result);
  assert.deepEqual(await client.getCardPrintings(name), result);
  assert.equal(calls.length, 3);
  const [file] = readdirSync(join(dir, 'printing-lists'));
  assert.match(file, /^[a-f0-9]{40}\.json$/);
  writeFileSync(join(dir, 'printing-lists', file), JSON.stringify({ savedAt: Date.now() - 7 * DAY, data: result }));
  assert.equal(store.readPrintings(name), null);
  for (failure of ['404', 'offline']) {
    const error = await client.getCardPrintings(name, { refresh: true });
    assert.deepEqual(error.printings, []); assert.equal(error.truncated, false); assert.ok(error.error);
  }
});

test('牌册快照补全正面 CMC、指定版本双面图和离线地牌，后台补取缺项', async () => {
  const names = [], seen = [];
  const record = { card: { en_name: 'Front // Back', zh_name: '正面', cmc: 9, layout: 'modal_dfc', separate_images: true,
    has_zh_print: true, color_identity: 'UR', scryfall_uri: 'https://scryfall.com/card/tst/1',
    faces: [{ type_line: 'Creature', mana_cost: '{1}{U}', image_url_en: '/en', image_url_zh: '/zh' }] } };
  const entries = [{ en_name: 'Front // Back', set_code: 'tst', collector_number: '1', lang: 'ja' },
    { en_name: 'Land', primary_category: '地牌', mana_cost: '{2}', scryfall_uri: 'https://foreign.example/card' }];
  const api = createApi({ store: { readCard: name => name.startsWith('Front') ? record : null, metaByName: new Map() },
    scryfall: { fresh: Boolean, async prefetchCollection(batch) { names.push(...batch); } },
    vault: { async getBinder(scope) { seen.push(scope); return { state_revision: 'snapshot', entries }; } } });
  const get = api.routes.get('GET /api/binder');
  assert.equal((await get({ id: 'bd_a' })).status, 400);
  const result = await get({});
  assert.deepEqual(seen, ['pool']);
  assert.equal(result.state_revision, 'snapshot');
  assert.equal(result.missing_meta_count, 1);
  assert.equal(result.prefetching, true);
  assert.deepEqual(names, ['Land']);
  const [front, land] = result.entries;
  assert.deepEqual([front.cmc, front.mana_cost, front.zh_name, front.image_url_en, front.image_url_zh], [2, '{1}{U}', '正面', '/en', '/zh']);
  assert.equal(new URL(front.printing_image_url_back, 'http://viewer').searchParams.get('face'), '1');
  assert.equal(land.cmc, 0); assert.equal(land.scryfall_uri, '');
});

test('getCardDetails() 在 Scryfall 全部空壳时实际回落 mtgch', async t => {
  const { client, store, calls } = setup(t, url => {
    if (url.pathname === '/cards/named') return base;
    if (url.pathname === '/cards/search') return { data: [shell, { ...shell, printed_name: '   ' }] };
    if (url.hostname === 'mtgch.com') return { items: [mtgchItem] };
    return null;
  });
  const card = await client.getCardDetails(base.name);
  assert.deepEqual(calls.map(c => c.url.pathname), ['/cards/named', '/cards/search', '/api/v2/result']);
  assert.equal(card.has_zh_print, true);
  assert.equal(card.zh_source, 'mtgch');
  assert.equal(card.zh_name, '阳光戒');
  assert.equal(store.readCard(base.name).zh.status, 'found');
});

test('缓存中的空壳印次会在下次读取时自动自愈', async t => {
  for (const source of ['scryfall', '']) {
    const { client, store, calls } = setup(t, url => {
      if (url.pathname === '/cards/search') return { data: [shell, solid] };
      return null;
    });
    const poisoned = {
      savedAt: Date.now(), zh: { status: 'found', source, checkedAt: Date.now() }, images: { en: [uris('sol').normal], zh: [uris('pl24').normal] },
      card: {
        id, oracle_id: base.oracle_id, en_name: base.name, zh_name: '', has_zh_print: true,
        zh_source: source,
        zh_print_set: 'pl24', zh_print_set_name: 'Year of the Dragon 2024',
        layout: 'normal', separate_images: false, mana_cost: '', cmc: null, scryfall_uri: '',
        commander_legal: 'legal', prices: {}, is_game_changer: false, color_identity: 'C',
        faces: [{ name: base.name, printed_name: '', printed_type_line: '', printed_text: '',
          type_line: '', oracle_text: base.oracle_text, mana_cost: '', power: null, toughness: null,
          loyalty: null, image_url_en: '/api/image?id=' + id + '&face=0&lang=en', image_url_zh: null }],
      },
    };
    store.writeCard(poisoned);
    const healed = await client.getCardDetails(base.name);
    assert.equal(healed.zh_name, '龙袭风暴');
    assert.equal(healed.zh_print_set, 'ima');
    assert.equal(healed.zh_source, 'scryfall');
    assert.deepEqual(calls.map(c => c.url.pathname), ['/cards/search']);
    await client.getCardDetails(base.name);
    assert.equal(calls.length, 1);
  }
});

test('旧空壳印次自愈遇简中 503 时保留旧图并返回 zh_error', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { client, store, calls } = setup(t, () => new Response(null, { status: 503 }));
  const oldImage = '/api/image?id=' + id + '&face=0&lang=zh';
  const poisoned = {
    savedAt: now, zh: { status: 'found', source: 'scryfall', checkedAt: now },
    images: { en: [uris('sol').normal], zh: [uris('pl24').normal] },
    card: { id, oracle_id: base.oracle_id, en_name: base.name, zh_name: '', has_zh_print: true,
      zh_print_set: 'pl24', zh_source: 'scryfall', faces: [{ name: base.name, image_url_zh: oldImage }] },
  };
  store.writeCard(poisoned);
  const card = await client.getCardDetails(base.name);
  assert.deepEqual(card, { ...poisoned.card, zh_error: '中文印刷查询暂不可用' });
  const saved = store.readCard(base.name);
  assertRetry(saved, now);
  assert.deepEqual(saved.card, card);
  assert.deepEqual(saved.images, poisoned.images);
  assert.equal(store.imageSource(id, 0, 'zh'), poisoned.images.zh[0]);
  assert.equal((await client.getCardDetails(base.name)).faces[0].image_url_zh, oldImage);
  assert.deepEqual(calls.map(({ url }) => url.pathname), ['/cards/search']);
  assert.match(calls[0].url.searchParams.get('q'), /lang:zhs$/);
});

test('空壳中毒缓存自愈遇到 mtgch 临时故障时写入十分钟退避', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { client, store, calls } = setup(t, url => {
    if (url.pathname === '/cards/search' && url.searchParams.get('q')?.endsWith('lang:zhs')) return { data: [shell] };
    if (url.hostname === 'mtgch.com') return new Response(null, { status: 503 });
    return null;
  });
  store.writeCard({
    savedAt: now, zh: { status: 'found', source: 'scryfall', checkedAt: now }, images: { en: [uris('sol').normal], zh: [] },
    card: {
      id, oracle_id: base.oracle_id, en_name: base.name, zh_name: '', has_zh_print: true,
      zh_source: 'scryfall', zh_print_set: 'mrd', zh_print_set_name: 'Mirrodin',
      layout: 'normal', separate_images: false, mana_cost: '', cmc: null, scryfall_uri: '',
      commander_legal: 'legal', prices: {}, is_game_changer: false, color_identity: 'C',
      faces: [{ name: base.name, printed_name: '', printed_type_line: '', printed_text: '',
        type_line: '', oracle_text: base.oracle_text, mana_cost: '', power: null, toughness: null,
        loyalty: null, image_url_en: '/api/image?id=' + id + '&face=0&lang=en', image_url_zh: null }],
    },
  });
  const card = await client.getCardDetails(base.name);
  assert.equal(card.has_zh_print, false);
  const saved = store.readCard(base.name);
  assertRetry(saved, now);
  const count = calls.length;
  await client.getCardDetails(base.name);
  assert.equal(calls.length, count);
});

function seedEnglish(store, names) {
  return names.map((en_name, i) => {
    const oid = '00000000-abcd-1234-5678-' + String(i + 1).padStart(12, '0');
    const savedAt = Date.now();
    const record = { savedAt, zh: { status: 'unavailable', source: '', checkedAt: null }, aliases: [],
      images: { en: [], zh: [] },
      card: { id: oid, oracle_id: oid, en_name, faces: [{ name: en_name }] } };
    store.writeCard(record);
    return record;
  });
}

test('批量简中命中立即写盘，空壳优先核查印次，预算外无简中下一轮直查 mtgch / 繁中', async t => {
  const names = ['Hit', 'Missing', 'Shell', 'Traditional', 'Reversible'];
  const { client, store, calls } = setup(t, url => {
    const q = url.searchParams.get('q');
    if (url.searchParams.get('unique') === 'cards') {
      assert.equal(q, '(' + records.slice(0, 4).map(r => 'oracleid:' + r.card.id).join(' OR ') + ') lang:zhs');
      return { data: [
        { ...translated, lang:'zhs', oracle_id: records[0].card.id.toUpperCase() },
        { ...shell, lang:'zhs', oracle_id: records[2].card.id },
        { ...translated, lang:'zht', oracle_id: records[1].card.id },
      ] };
    }
    if (q.endsWith('lang:zhs')) {
      assert.equal(q, 'oracleid:' + records[2].card.id + ' lang:zhs');
      return { data: [shell] };
    }
    if (url.hostname === 'mtgch.com') {
      if (q.endsWith(records[3].card.id)) return null;
      return { items: [{ ...mtgchItem, oracle_id:q.slice('oracle_id:'.length) }] };
    }
    assert.ok(q.endsWith('lang:zht'));
    return { data: [{ ...translated, lang:'zht', printed_name:'繁體名' }] };
  });
  const records = seedEnglish(store, names);
  delete records.at(-1).card.oracle_id;
  store.writeCard(records.at(-1));
  const first = await client.prefetchChinese(names, { maxFallbackCards:1 });
  assert.deepEqual(first, { attempted:new Set(['hit','missing','shell','traditional']), resolved:new Set(['hit','shell']),
    deferredByBudget:new Set(['missing','traditional']), yielded:new Set(), rateLimited:new Set(), failed:new Set() });
  assert.equal(store.readCard('Hit').card.zh_name, translated.printed_name);
  assert.equal(store.readCard('Shell').card.zh_source, 'mtgch');
  assert.equal(client.batchZhsCache.get(records[1].card.id).state, 'no_zhs');
  const next = await client.prefetchChinese(names);
  assert.deepEqual(next.resolved, new Set(['missing','traditional']));
  assert.equal(store.readCard('Traditional').card.zh_name, '繁體名');
  assert.deepEqual(names.slice(0, 4).map(n => store.readCard(n).card.zh_print_lang), ['zhs', 'zhs', 'zhs', 'zht']);
  assert.equal(calls.filter(c => c.url.searchParams.get('unique') === 'cards').length, 1);
  assert.equal(client.batchZhsCache.size, 0);
  assert.equal(client.needsChinese(store.readCard('Reversible')), true);
});

test('简中批查还有下一页时，未出现的 Oracle ID 仍按印次查简中', async t => {
  const {client, store, calls} = setup(t, url => {
    if (url.searchParams.get('unique') === 'cards') {
      return {data:[{...translated,lang:'zhs',oracle_id:first.card.id}],has_more:true};
    }
    assert.equal(client.batchZhsCache.has(second.card.id),false);
    return {data:[translated]};
  });
  const names = ['First','Second'];
  const [first,second] = seedEnglish(store,names);
  assert.deepEqual((await client.prefetchChinese(names)).resolved,new Set(['first','second']));
  assert.equal(calls.length,2);
  const {url} = calls.at(-1);
  assert.equal(url.searchParams.get('unique'),'prints');
  assert.equal(url.searchParams.get('q'),'oracleid:' + second.card.id + ' lang:zhs');
  assert.equal(store.readCard('Second').card.zh_name,translated.printed_name);
});

test('批查未命中的十分钟缓存到期后重新从阶段一取简中', async t => {
  let now = Date.now();
  t.mock.method(Date,'now',() => now);
  const {client, store, calls} = setup(t, () => calls.length === 1 ? null
    : {data:[{...translated,lang:'zhs',oracle_id:record.card.id}]});
  const [record] = seedEnglish(store,['First']);
  const run = () => client.prefetchChinese(['First'],{maxFallbackCards:0});
  await run();
  now += 599999; await run();
  assert.equal(calls.length,1);
  now++;
  assert.deepEqual((await run()).resolved,new Set(['first']));
  assert.deepEqual(calls.map(({url}) => url.searchParams.get('unique')),['cards','cards']);
  assert.equal(store.readCard('First').card.zh_name,translated.printed_name);
});

test('128 张中文批次每包至多 16 个且不超长，404 缓存让下轮接续回退预算', async t => {
  const { client, store, calls } = setup(t, () => null);
  const names = Array.from({ length:130 }, (_, i) => 'Card ' + i);
  seedEnglish(store, names);
  client.lookupChinese = async (_, opts) => {
    assert.equal(opts.skipZhs, true);
    return { zh:translated, source:'scryfall' };
  };
  const first = await client.prefetchChinese(names);
  assert.equal(first.attempted.size, 128);
  assert.equal(first.resolved.size, 16);
  assert.equal(first.deferredByBudget.size, 112);
  assert.equal(calls.length, 8);
  for (const {url} of calls) {
    const q = url.searchParams.get('q');
    assert.ok(q.length <= 900);
    assert.equal(q.match(/oracleid:/g).length, 16);
  }
  const next = await client.prefetchChinese(names.slice(0,128));
  assert.equal(next.resolved.size, 16);
  assert.equal(calls.length, 8);
});

test('中文预热作业串行，按正面和全名去重，作业异常后可继续', async t => {
  const gate = deferred(), started = deferred();
  const { client, store, calls } = setup(t, () => { started.resolve(); return gate.promise; });
  const [r] = seedEnglish(store, ['Front // Back']);
  client.chineseInFlight.add(r.card.id);
  assert.deepEqual((await client.prefetchChinese(['Front'])).yielded, new Set(['front']));
  client.chineseInFlight.clear();
  for (const refresh of [true, false]) {
    client.pending.set('front:' + refresh, Promise.resolve());
    assert.deepEqual((await client.prefetchChinese(['Front // Back'])).yielded, new Set(['front // back']));
    client.pending.clear();
  }
  client.chinesePrefetchTurn = Promise.reject(new Error('previous job'));
  const first = client.prefetchChinese(['Front','Front // Back']);
  await started.promise;
  const second = client.prefetchChinese(['Front']);
  assert.equal(client.chineseInFlight.size, 1);
  gate.resolve({ data:[{ ...translated, lang:'zhs', oracle_id:r.card.id }] });
  assert.deepEqual((await first).resolved, new Set(['front','front // back']));
  assert.equal((await second).attempted.size, 0);
  assert.equal(calls.length, 1);
  assert.equal(client.chineseInFlight.size, 0);
});

for (const stage of [1,2]) test('阶段 ' + stage + ' 的旧响应无法覆盖已完成的前台强刷', async t => {
  const background = deferred(), started = deferred();
  const { client, store } = setup(t, url => {
    if (url.pathname === '/cards/named') return { ...base, id:r.card.id, oracle_id:r.card.id, name:r.card.en_name };
    if (url.searchParams.get('unique') === 'cards') {
      if (stage === 2) return null;
      started.resolve();
      return background.promise;
    }
    if (url.hostname === 'mtgch.com') { started.resolve(); return background.promise; }
    return { data:[{ ...translated, printed_name:'前台强刷' }] };
  });
  const [r] = seedEnglish(store, ['Front // Back']);
  const job = client.prefetchChinese(['Front']);
  await started.promise;
  const foreground = await client.getCardDetails('Front', { refresh:true });
  assert.equal(foreground.zh_name, '前台强刷');
  const saved = store.readCard('Front // Back');
  if (stage === 1) background.resolve({ data:[{ ...translated, lang:'zhs', oracle_id:r.card.id }] });
  else background.resolve({ items:[{ ...mtgchItem, oracle_id:r.card.id }] });
  assert.deepEqual((await job).yielded, new Set(['front']));
  assert.deepEqual(store.readCard('Front // Back'), saved);
  assert.ok(!store.aliases[translated.printed_name]);
});

test('从正面名启动的前台刷新仍在途时，后台全名命中也放弃写回', async t => {
  const batch = deferred(), batchStarted = deferred(), named = deferred(), namedStarted = deferred();
  const { client, store } = setup(t, url => {
    if (url.searchParams.get('unique') === 'cards') { batchStarted.resolve(); return batch.promise; }
    if (url.pathname === '/cards/named') { namedStarted.resolve(); return named.promise; }
    return { data: [{ ...translated, printed_name: '前台结果' }] };
  });
  const [original] = seedEnglish(store, ['Front // Back']);
  const prefetch = client.prefetchChinese([original.card.en_name]);
  await batchStarted.promise;
  const refresh = client.getCardDetails('Front', { refresh: true });
  await namedStarted.promise;
  assert.equal(client.hasPendingCard('Front'), true);
  batch.resolve({ data: [{ ...translated, lang: 'zhs', oracle_id: original.card.id }] });
  assert.deepEqual((await prefetch).yielded, new Set(['front // back']));
  assert.deepEqual(store.readCard(original.card.en_name), original);
  assert.equal(store.aliases[translated.printed_name], undefined);
  named.resolve({ ...base, name: original.card.en_name, id: original.card.id, oracle_id: original.card.oracle_id });
  assert.equal((await refresh).zh_name, '前台结果');
  assert.equal(store.readCard(original.card.en_name).card.zh_name, '前台结果');
});

test('空缓存正面名在途时，英文预热登记全名后中文预热让出写入', { timeout: 4000 }, async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const started = deferred(), pending = deferred();
  const { client, store, calls } = setup(t, url => {
    if (url.pathname === '/cards/named') return doubleFaced;
    if (url.pathname === '/cards/collection') return { data: [doubleFaced] };
    if (url.searchParams.get('unique') === 'cards') {
      return { data: [{ ...translatedDoubleFaced, lang: 'zhs', oracle_id: doubleFaced.oracle_id }] };
    }
    started.resolve();
    return pending.promise;
  });
  const foreground = client.getCardDetails('Front');
  await started.promise;
  assert.equal(store.readCard(doubleFaced.name), null);
  now += 5;
  await client.prefetchCollection([doubleFaced.name]);
  assert.equal(store.fullNameByFront.get('front'), doubleFaced.name);
  const english = store.readCard(doubleFaced.name);
  const summary = await client.prefetchChinese([doubleFaced.name]);
  assert.deepEqual(summary.yielded, new Set(['front // back']));
  assert.equal(summary.attempted.size, 0);
  assert.deepEqual(store.readCard(doubleFaced.name), english);
  assert.equal(calls.some(({ url }) => url.searchParams.get('unique') === 'cards'), false);
  pending.resolve({ data: [translatedDoubleFaced] });
  const card = await foreground;
  assert.equal(card.zh_name, translatedDoubleFaced.printed_name);
  assert.deepEqual(card, store.readCard(doubleFaced.name).card);
  assert.equal(client.hasPendingCard(doubleFaced.name), false);
});

for (const refresh of [false, true]) {
  test('正面名 ' + (refresh ? '强刷' : '普通请求') + ' 暂停在 named 时，建索引后全名识别在途', { timeout: 4000 }, async t => {
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const namedStarted = deferred(), named = deferred();
    const { client, store, calls } = setup(t, url => {
      if (url.pathname === '/cards/collection') return { data: [doubleFaced] };
      if (url.pathname === '/cards/named' && url.searchParams.get('exact') === 'Front') {
        namedStarted.resolve();
        return named.promise;
      }
      if (url.pathname === '/cards/named') return doubleFaced;
      return { data: [{ ...translatedDoubleFaced, lang: 'zhs', oracle_id: doubleFaced.oracle_id }] };
    }, undefined, { scryfallIntervalMs: 0, scryfallSlowIntervalMs: 0 });
    const foreground = client.getCardDetails('Front', { refresh });
    await namedStarted.promise;
    await client.prefetchCollection([doubleFaced.name]);
    assert.equal(store.fullNameByFront.get('front'), doubleFaced.name);
    assert.equal(client.hasPendingCard(doubleFaced.name), true);
    const english = store.readCard(doubleFaced.name);
    const summary = await client.prefetchChinese([doubleFaced.name]);
    assert.deepEqual(summary.yielded, new Set(['front // back']));
    assert.equal(summary.attempted.size, 0);
    assert.deepEqual(store.readCard(doubleFaced.name), english);

    named.resolve(doubleFaced);
    const result = await foreground;
    assert.equal(result.zh_name, translatedDoubleFaced.printed_name);
    assert.deepEqual(result, store.readCard(doubleFaced.name).card);
    assert.deepEqual(calls.map(({ url }) => url.pathname), ['/cards/named', '/cards/collection', '/cards/search']);
    assert.equal(client.hasPendingCard(doubleFaced.name), false);
  });
}

for (const guard of ['savedAt','pending','needsChinese']) test('同牌晚到写回单独受 ' + guard + ' 保护', async t => {
  const gate = deferred(), started = deferred();
  const { client, store } = setup(t, () => { started.resolve(); return gate.promise; });
  const [record] = seedEnglish(store, ['Front // Back']);
  const job = client.prefetchChinese(['Front']);
  await started.promise;
  if (guard === 'pending') client.pending.set('front:true', Promise.resolve());
  if (guard === 'savedAt') store.writeCard({ ...record, savedAt: record.savedAt + 1 });
  if (guard === 'needsChinese') {
    store.writeCard({ ...record, zh: { status: 'none', source: '', checkedAt: record.savedAt } });
    assert.equal(client.needsChinese(store.readCard(record.card.en_name)),false);
  }
  const before = store.readCard(record.card.en_name);
  gate.resolve({ data:[{ ...translated, lang:'zhs', oracle_id:record.card.id }] });
  assert.deepEqual((await job).yielded, new Set(['front']));
  assert.deepEqual(store.readCard(record.card.en_name), before);
});

for (const stage of [1,2]) test('阶段 ' + stage + ' 遇 429 立即停止，并返回未解决牌名集合', async t => {
  const { client, store, calls } = setup(t, url => {
    if (stage === 2 && (url.searchParams.get('unique') === 'cards' || url.hostname === 'mtgch.com')) return null;
    return new Response(null, { status:429 });
  });
  const names = ['First','Second'];
  seedEnglish(store, names);
  const keys = new Set(['first','second']);
  assert.deepEqual((await client.prefetchChinese(names)).rateLimited, keys);
  const count = calls.length;
  assert.deepEqual((await client.prefetchChinese(names)).rateLimited, keys);
  assert.equal(calls.length, count);
  assert.equal(client.needsChinese(store.readCard('First')), true);
  assert.equal(client.chineseInFlight.size, 0);
});

test('mtgch 实际返回 429 时后台停止回退并礼让全部未解决牌，前台仍查繁中并退避', async t => {
  const {client, store, calls} = setup(t, url => {
    if (url.hostname === 'mtgch.com') return new Response(null,{status:429});
    if (url.searchParams.get('q')?.endsWith('lang:zht')) return {data:[{...translated,printed_name:'繁體名'}]};
    return null;
  });
  const names = ['First','Second','Over budget'];
  seedEnglish(store,names);
  const before = names.map(name => store.readCard(name));
  const result = await client.prefetchChinese(names,{maxFallbackCards:2});
  assert.deepEqual(result.yielded,new Set(['first','second','over budget']));
  assert.equal(result.deferredByBudget.size,0);
  assert.deepEqual(calls.map(({url}) => url.pathname),['/cards/search','/api/v2/result']);
  assert.deepEqual(names.map(name => store.readCard(name)),before);
  client.mtgchCooldownUntil = 0;
  const start = Date.now();
  assert.equal((await client.getCardDetails('First')).zh_name,'繁體名');
  assert.deepEqual(calls.slice(2).map(({url}) => url.pathname),['/cards/search','/api/v2/result','/cards/search']);
  assert.match(calls.at(-1).url.searchParams.get('q'),/lang:zht$/);
  assertRetry(store.readCard('First'), start);
});

test('阶段 2 逐印次简中查询期间前台触发 mtgch 429，后台礼让全部未解决牌', async t => {
  const started = deferred(), resume = deferred();
  const names = ['Shell', 'Next', 'Over budget'];
  const { client, store, calls } = setup(t, url => {
    if (url.searchParams.get('unique') === 'cards') {
      return { data: [{ ...shell, lang: 'zhs', oracle_id: shellId }] };
    }
    if (url.searchParams.get('q') === 'oracleid:' + shellId + ' lang:zhs') {
      started.resolve();
      return resume.promise;
    }
    if (url.hostname === 'mtgch.com') return new Response(null, { status: 429 });
    return null;
  });
  const records = seedEnglish(store, [...names, 'Foreground']);
  const shellId = records[0].card.oracle_id;
  const job = client.prefetchChinese(names, { maxFallbackCards: 2 });
  await started.promise;
  try {
    await client.getCardDetails('Foreground');
    assert.ok(client.mtgchCooldownUntil > Date.now());
  } finally {
    resume.resolve({ data: [shell] });
  }
  const summary = await job;
  const queries = calls.map(({ url }) => url.searchParams.get('q'));
  assert.deepEqual(queries.filter(q => q.endsWith('lang:zht')), ['oracleid:' + records[3].card.oracle_id + ' lang:zht']);
  assert.deepEqual(summary.yielded, new Set(['shell', 'next', 'over budget']));
  assert.equal(summary.deferredByBudget.size, 0);
  assert.deepEqual(names.map(name => store.readCard(name)), records.slice(0, 3));
});

test('正常 mtgch 间隔不会触发礼让，已超时排队但尚未清理的 mtgchPending 会礼让', async t => {
  const { client, store, calls } = setup(t, url => {
    if (url.hostname === 'mtgch.com') return { items:[{ ...mtgchItem, oracle_id:url.searchParams.get('q').slice(10) }] };
    return null;
  }, undefined, { mtgchMinIntervalMs:1050, mtgchMaxQueueWaitMs:2000 });
  const names = ['First','Second'];
  seedEnglish(store, names);
  const gate = deferred();
  client.mtgchTurn = gate.promise;
  client.mtgchMaxQueueWaitMs = 10;
  assert.equal((await client.mtgchRequest('result', {})).outcome, 'unavailable');
  assert.equal(client.mtgchPending, 1);
  assert.deepEqual((await client.prefetchChinese(names)).yielded, new Set(['first','second']));
  gate.resolve(); await client.mtgchTurn;
  client.mtgchMaxQueueWaitMs = 2000;
  for (const reason of ['pending','mtgchCooldownUntil']) {
    if (reason === 'pending') client.pending.set('other:true', Promise.resolve());
    else client.mtgchCooldownUntil = Date.now() + 1000;
    assert.deepEqual((await client.prefetchChinese(names)).yielded, new Set(['first','second']));
    client.pending.clear(); client.mtgchCooldownUntil = 0;
  }
  const result = await client.prefetchChinese(names);
  assert.deepEqual(result.resolved, new Set(['first','second']));
  const times = calls.filter(c => c.url.hostname === 'mtgch.com').map(c => c.time);
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 1040);
});

for (const stage of [1,2]) test('阶段 ' + stage + ' 非 429 故障按牌名报告，后续作业可重试', async t => {
  let fail = true;
  const { client, store } = setup(t, url => {
    if (stage === 2 && url.searchParams.get('unique') === 'cards') return { data:[{ ...shell, lang:'zhs', oracle_id:r.card.id }] };
    if (fail) return new Response(null, { status:503 });
    return { data:[{ ...translated, lang:'zhs', oracle_id:r.card.id }] };
  });
  const [r] = seedEnglish(store, ['First']);
  const failed = await client.prefetchChinese(['First']);
  assert.deepEqual(failed.failed, new Set(['first']));
  assert.equal(client.needsChinese(store.readCard('First')), true);
  fail = false;
  assert.deepEqual((await client.prefetchChinese(['First'])).resolved, new Set(['first']));
});

test('API 对精确牌名分别执行 30 秒、10 分钟冷却；预算和 Scryfall 冷却到期直接接续', async t => {
  const now = Date.now();
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const { client, store } = setup(t, assert.fail);
  const names = ['Yield','Yield Two','Heavy','Rate','Budget'];
  seedEnglish(store, names);
  const batches = [];
  client.prefetchChinese = async ready => {
    batches.push(ready);
    return { attempted:new Set(ready), resolved:new Set(), yielded:new Set(['Yield']),
      failed:new Set(['heavy']), rateLimited:new Set(['rate']), deferredByBudget:new Set(['budget','yield two']) };
  };
  const { prefetch } = createApi({store,scryfall:client});
  const run = async expected => {
    const prev = batches.length;
    assert.equal(prefetch(names), !!expected.length);
    await nextTurn();
    assert.deepEqual(batches.slice(prev), expected.length ? [expected] : []);
  };
  await run(names);
  client.scryfallCooldownUntil = now + 5000;
  await run([]);
  clock += 5000;
  await run(['Yield Two','Rate','Budget']);
  clock = now + 29999;
  await run(['Yield Two','Rate','Budget']);
  clock++;
  await run(['Yield','Yield Two','Rate','Budget']);
  clock = now + 600000;
  await run(names);
});

test('同批未缓存英文与中文各自受预算约束，全局在途至多 200 个牌名', async t => {
  const { client, store } = setup(t, assert.fail);
  const names = Array.from({length:210}, (_, i) => 'Name ' + i);
  const gate = deferred(), english = [], chinese = [];
  seedEnglish(store, names.slice(0, 100));
  client.prefetchCollection = async batch => { english.push(batch); await gate.promise; seedEnglish(store, batch); };
  client.prefetchChinese = async batch => {
    chinese.push(batch);
    return { attempted:new Set(batch), resolved:new Set(), failed:new Set(), yielded:new Set(),
      deferredByBudget:new Set(batch), rateLimited:new Set() };
  };
  const { prefetch } = createApi({store,scryfall:client});
  assert.equal(prefetch(names), true);
  assert.equal(prefetch(['Name 259']), false);
  assert.equal(prefetch(['NAME 0']), true);
  gate.resolve(); await nextTurn();
  assert.deepEqual(english, [names.slice(100, 200)]);
  assert.deepEqual(chinese, [names.slice(0, 128)]);
});

test('已有 149 张英文在途时，128 张中文仅按输入顺序接纳前 51 张', async t => {
  const {client, store} = setup(t,assert.fail);
  const english = Array.from({length:149},(_,i) => 'English ' + i);
  const chinese = Array.from({length:128},(_,i) => 'Chinese ' + i);
  seedEnglish(store,chinese);
  const gate = deferred(), englishBatches = [], chineseBatches = [];
  client.prefetchCollection = async batch => { englishBatches.push(batch); await gate.promise; };
  client.prefetchChinese = async batch => { chineseBatches.push(batch); await gate.promise; };
  const {prefetch} = createApi({store,scryfall:client});
  assert.equal(prefetch(english,{maxChinese:0}),true);
  assert.equal(prefetch(chinese),true);
  assert.equal(prefetch([chinese[51]]),false);
  assert.equal(prefetch([chinese[50]]),true);
  await nextTurn();
  assert.deepEqual(englishBatches,[english]);
  assert.deepEqual(chineseBatches,[chinese.slice(0,51)]);
  gate.resolve(); await nextTurn();
  assert.equal(prefetch(chinese.slice(51)),true);
  await nextTurn();
  assert.deepEqual(chineseBatches[1],chinese.slice(51));
});

test('单牌缓存 EACCES 不会中断对话、直接预热及下一批', async t => {
  const {client, store} = setup(t, () => null);
  const readCard = store.readCard.bind(store);
  t.mock.method(store,'readCard',name => {
    if (name === 'Unreadable') throw Object.assign(Error('permission denied'),{code:'EACCES'});
    return readCard(name);
  });
  const batches = [];
  client.prefetchCollection = async batch => { batches.push(batch); seedEnglish(store,batch); };
  const {prefetch,routes} = createApi({store,scryfall:client,vault:{dictionary:[]},
    session:{id:'chat',state:{version:1},getFocus:()=>({seq:0}),
      listMentions:()=>['Unreadable','Conversation'].map(en_name => ({en_name}))}});
  const result = await routes.get('GET /api/conversation-cards')({});
  assert.deepEqual(result.cards.map(row => row.en_name),['Unreadable','Conversation']);
  await nextTurn();
  assert.equal(prefetch(['Unreadable','Direct'],{maxChinese:0}),true);
  await nextTurn();
  assert.equal(prefetch(['Next'],{maxChinese:0}),true);
  await nextTurn();
  assert.deepEqual(batches,[['Conversation'],['Direct'],['Next']]);
  for (const name of batches.flat()) assert.ok(client.fresh(readCard(name)));
  await client.chinesePrefetchTurn;
});

for (const operation of ['readCard', 'writeCard']) {
  test('英文同批响应首牌 ' + operation + ' 抛 EACCES，次牌继续中文预热且可立即重取英文', async t => {
    const names = ['Denied', base.name];
    const requests = [];
    const { client, store } = setup(t, (url, options) => {
      if (url.pathname === '/cards/collection') {
        const batch = JSON.parse(options.body).identifiers.map(item => item.name);
        requests.push(batch);
        return { data: batch.map(name => ({ ...base, name })) };
      }
      return { data: [{ ...translated, lang: 'zhs', oracle_id: base.oracle_id }] };
    }, undefined, { scryfallIntervalMs: 0, scryfallSlowIntervalMs: 0 });
    const original = store[operation].bind(store);
    t.mock.method(store, operation, arg => {
      const name = operation === 'readCard' ? arg : arg.card.en_name;
      if (requests.length && name === 'Denied') throw Object.assign(Error('permission denied'), { code: 'EACCES' });
      return original(arg);
    });
    const { prefetch } = createApi({ store, scryfall: client });
    assert.equal(prefetch(names), true);
    await nextTurn();
    assert.deepEqual(requests, [names]);
    const saved = store.readCard(base.name);
    assert.equal(saved?.card.zh_name, translated.printed_name);
    store.writeCard({ ...saved, savedAt: 0 });
    assert.equal(prefetch([base.name], { maxChinese: 0 }), true);
    await nextTurn();
    assert.deepEqual(requests, [names, [base.name]]);
    assert.ok(client.fresh(store.readCard(base.name)));
  });
}

test('英文组批过滤遇到 EACCES，直接预热仍为同批可读牌补齐中英文', async t => {
  const { client, store, calls } = setup(t, url => url.pathname === '/cards/collection'
    ? { data: [base] } : { data: [{ ...translated, lang: 'zhs', oracle_id: base.oracle_id }] });
  const readCard = store.readCard.bind(store);
  t.mock.method(store, 'readCard', name => {
    if (name === 'Denied') throw Object.assign(Error('permission denied'), { code: 'EACCES' });
    return readCard(name);
  });
  const summary = await client.prefetchCards(['Denied', base.name]);
  assert.deepEqual(JSON.parse(calls[0].options.body).identifiers, [{ name: base.name }]);
  assert.deepEqual(summary.failed, new Set(['denied']));
  assert.deepEqual(summary.resolved, new Set([base.name.toLowerCase()]));
  assert.equal(store.readCard(base.name).card.zh_name, translated.printed_name);
});

test('对话预热回调隔离同步异常，同一 ETag 仍可再次预热', async t => {
  const {client,store} = setup(t,assert.fail);
  t.mock.method(client,'fresh',() => { throw Error('warmup failed'); },{times:1});
  const batches = [];
  client.prefetchCollection = async names => { batches.push(names); };
  const call = routes({store,scryfall:client,vault:{dictionary:[]},
    session:{id:'chat',state:{version:1},getFocus:()=>({seq:0}),listMentions:()=>[{en_name:'First'}]}});
  const {etag} = await call('conversation-cards',{});
  await nextTurn();
  assert.deepEqual(batches,[]);
  assert.ok((await call('conversation-cards',{etag})).unchanged);
  await nextTurn();
  assert.deepEqual(batches,[['First']]);
});

test('未变更 ETag 的会话在英文 429 结束后重新预热，未写入五分钟失败冷却', async t => {
  const {client, store} = setup(t, assert.fail);
  const names = [];
  client.prefetchCollection = async batch => { names.push(batch); client.scryfallCooldownUntil = Date.now() + 30000; };
  const call = routes({ store, scryfall:client, vault:{ dictionary:[] },
    session:{ id:'chat', state:{version:1}, getFocus:()=>({seq:0}), listMentions:()=>[{ en_name:'Sol Ring' }] } });
  const {etag} = await call('conversation-cards', {});
  await nextTurn();
  await call('conversation-cards', {etag}); await nextTurn();
  assert.equal(names.length, 1);
  client.scryfallCooldownUntil = 0;
  assert.ok((await call('conversation-cards', {etag})).unchanged);
  await nextTurn();
  assert.deepEqual(names, [['Sol Ring'],['Sol Ring']]);
});

test('所有读接口使用缓存中文、回退去星，牌册当前容器优先，单卡保留牌库标识色', async t => {
  const {client, store} = setup(t, assert.fail);
  const entries = [{en_name:'First',zh_name:'原牌名**',binder_id:null,role:'commander',qty:1},
    {en_name:'Second',zh_name:'本地牌名*',binder_id:'bd_ab',qty:1}];
  const records = seedEnglish(store, entries.map(e => e.en_name));
  records[0].card.zh_name = '缓存牌名'; store.writeCard(records[0]);
  const vault = { dictionary:entries, listDecks:async () => ({ decks:[{ commanders:entries }] }),
    getDeck:async () => ({ deck:{deck_id:'01'},cards:entries }), getBinder:async () => ({entries}),
    lookupCard:async () => ({zh_name:'原牌名**',color_identity:'G'}) };
  client.getCardDetails = async () => ({ zh_name:'缓存牌名',color_identity:'R' });
  client.ensureCatalogNames = async () => [];
  client.autocomplete = async () => [];
  const batches = [];
  client.prefetchChinese = async names => {
    batches.push(names);
    return {attempted:new Set(names),failed:new Set(names),resolved:new Set(),yielded:new Set(),rateLimited:new Set(),deferredByBudget:new Set()};
  };
  const call = routes({store,vault,scryfall:client,session:{ id:'test',state:{version:1},
    listMentions:() => entries, getFocus:() => ({seq:0}) }});
  const zh = rows => rows.map(c => c.zh_name);
  const expected = ['缓存牌名','本地牌名'];
  assert.deepEqual(zh((await call('binder',{id:'all',priority:'bd_ab'})).entries), expected);
  await nextTurn();
  assert.deepEqual(batches, [['Second','First']]);
  assert.deepEqual(zh((await call('deck',{id:'01'})).cards), expected);
  assert.deepEqual(zh((await call('decks',{})).decks[0].commanders), expected);
  assert.deepEqual(zh((await call('search',{q:'原牌名'})).results), ['缓存牌名']);
  assert.deepEqual(zh((await call('conversation-cards',{})).cards), expected);
  const {card} = await call('card',{name:'First'});
  assert.deepEqual([card.zh_name,card.color_identity], ['缓存牌名','G']);
  await nextTurn();
});

test('读缓存异常仍返回该轮摘要，排队的下一轮正常消费', async t => {
  const { client, store } = setup(t, () => ({data:[{...translated,lang:'zhs',oracle_id:r.card.id}]}));
  const [r] = seedEnglish(store, ['First']);
  t.mock.method(store,'readCard', () => { throw Error('read failed'); }, {times:1});
  const [failed, next] = await Promise.all([client.prefetchChinese(['First']), client.prefetchChinese(['First'])]);
  assert.deepEqual(failed.failed, new Set(['first']));
  assert.deepEqual(next.resolved, new Set(['first']));
});

test('共享正面的完整牌名不会互借缓存或按错牌预热', async t => {
  const {client, store, calls} = setup(t, assert.fail);
  const records = seedEnglish(store, ['Front // One','Front // Two']);
  for (const r of records) store.readCard(r.card.en_name);
  const names = ['Front', 'Front // Three'];
  assert.equal((await client.prefetchChinese(names)).attempted.size, 0);
  assert.equal(calls.length, 0);
  const vault = { listDecks:async () => ({decks:[{commanders:names.map(en_name => ({en_name,zh_name:'本地*'}))}]}) };
  records[0].card.zh_name = '其他译名';
  store.writeCard(records[0]);
  assert.deepEqual((await routes({store,scryfall:client,vault})('decks',{})).decks[0].commanders.map(c=>c.zh_name), ['本地','本地']);
});

test('冷启动 scanCards 跳过不可读缓存文件，其余牌照常登记', async t => {
  const { chmodSync } = await import('node:fs');
  const { store, dir } = setup(t, assert.fail);
  const [blocked, good] = seedEnglish(store, ['Blocked Card', 'Good Card']);
  good.card.zh_name = '正常译名';
  store.writeCard(good);
  const files = readdirSync(join(dir, 'cards')).map(f => join(dir, 'cards', f));
  const blockedFile = files.find(f => JSON.parse(readFileSync(f, 'utf8')).card.en_name === blocked.card.en_name);
  chmodSync(blockedFile, 0o000);
  t.after(() => { try { chmodSync(blockedFile, 0o644); } catch {} });
  const cold = new CacheStore(dir);
  cold.scanCards();
  assert.equal(cold.metaByName.get('good card')?.zh_name, '正常译名');
  assert.equal(cold.metaByName.has('blocked card'), false);
});

test('带前导零的印刷编号在精确查询 404 后自动回退去前导零（含 Scryfall 与 mtgch）', async t => {
  const { store, client, calls } = setup(t, u => {
    if (u.hostname === 'api.scryfall.com') {
      if (u.pathname === '/cards/fic/287/en') return { ...base, name: "Stitcher's Supplier", lang: 'en', set: 'fic', collector_number: '287' };
      if (u.pathname === '/cards/tst/007/en') return { ...base, name: 'Exact Leading Zero', lang: 'en', set: 'tst', collector_number: '007' };
      return null;
    }
    if (u.hostname === 'mtgch.com') {
      if (u.searchParams.get('set') === 'fic' && u.searchParams.get('collector_number') === '287') {
        return { ...mtgchItem, name: "Stitcher's Supplier", set: 'fic', collector_number: '287' };
      }
      return null;
    }
    if (u.origin === 'https://images.mtgch.com') return new Response(webp);
    if (u.hostname === 'cards.scryfall.io') return new Response(jpeg);
    return null;
  });

  const enHit = await client.getPrintingImage('fic', '0287', 'en', 0, { expectedName: "Stitcher's Supplier" });
  assert.deepEqual(enHit, { bytes: jpeg, resolvedLang: 'en', fallback: false });
  assert.equal(store.readPrinting(printingKey('fic', '0287', 'en')).status, 'ok');
  assert.ok(calls.some(c => c.url.pathname === '/cards/fic/0287/en'));
  assert.ok(calls.some(c => c.url.pathname === '/cards/fic/287/en'));

  const zhHit = await client.getPrintingImage('fic', '0287', 'zhs', 0, { expectedName: "Stitcher's Supplier" });
  assert.deepEqual(zhHit, { bytes: webp, resolvedLang: 'zhs', fallback: false });
  assert.equal(store.readPrinting(printingKey('fic', '0287', 'zhs')).resolved_lang, 'zhs');

  const exactHit = await client.getPrintingImage('tst', '007', 'en', 0, { expectedName: 'Exact Leading Zero' });
  assert.deepEqual(exactHit, { bytes: jpeg, resolvedLang: 'en', fallback: false });
  assert.ok(!calls.some(c => c.url.pathname.startsWith('/cards/tst/7')));
});

test('带前导零的印刷编号在未找到时复用负缓存，到期后重查', async t => {
  const { store, client, calls } = setup(t, u => {
    if (u.hostname === 'api.scryfall.com' && u.pathname === '/cards/fic/287/en') {
      return { ...base, name: "Stitcher's Supplier", lang: 'en', set: 'fic', collector_number: '287' };
    }
    if (u.hostname === 'cards.scryfall.io') return new Response(jpeg);
    return null;
  });

  store.writePrinting(printingKey('fic', '0287', 'en'), { savedAt: Date.now() - DAY, status: 'not_found' });
  const upgraded = await client.getPrintingImage('fic', '0287', 'en', 0, { expectedName: "Stitcher's Supplier" });
  assert.deepEqual(upgraded, { bytes: jpeg, resolvedLang: 'en', fallback: false });
  assert.equal(store.readPrinting(printingKey('fic', '0287', 'en')).status, 'ok');

  const missingKey = printingKey('fic', '09999', 'en');
  assert.equal(await client.getPrintingImage('fic', '09999', 'en', 0), null);
  assert.equal(store.readPrinting(missingKey).status, 'not_found');
  const countAfterFirst = calls.length;
  assert.equal(await client.getPrintingImage('fic', '09999', 'en', 0), null);
  assert.equal(calls.length, countAfterFirst);
});

const symbolUrl = code => 'https://svgs.scryfall.io/card-symbols/' + code + '.svg';
const svgRoot = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">';
const svgBytes = Buffer.from(svgRoot + "<g><path d='M0 0' fill='#fff'/></g></svg>");
const symbolTable = (...codes) => ({ data: codes.map(symbol => ({ symbol, svg_uri: symbolUrl(symbol) })) });

test('符号规范码与独立的 Scryfall SVG 来源白名单', () => {
  for (const [raw, expected] of [[' { w/u/p } ', '{W/U/P}'], ['½','{½}'], ['∞','{∞}'], ['2/r','{2/R}']]) {
    assert.equal(normalizeSymbol(raw), expected);
  }
  for (const raw of [null, 2, '', '{}', '{{W}}', '{W', 'a b', 'a'.repeat(17), 'ß', 'a.b']) assert.equal(normalizeSymbol(raw), null);
  const url = symbolUrl('A-1.b_2');
  assert.equal(allowedSymbolUrl(url).href, url);
  for (const raw of [null, {}, 'no', url + '?', url + '#', url + '?q=1', url + '#paint', url.replace('https:', 'http:'),
    url.replace('svgs', 'cards'), url.replace('svgs', 'user@svgs'), url.replace('svgs', 'user:pass@svgs'),
    url.replace('card-symbols', 'other'), symbolUrl('a/b'), url + '.png']) assert.equal(allowedSymbolUrl(raw), null);
});

test('SVG 仅接受限长 UTF-8 静态几何、完整属性和唯一平衡根', () => {
  assert.equal(MAX_SYMBOL_BYTES, 128 * 1024);
  assert.ok(validateSvgBytes(svgBytes));
  assert.ok(validateSvgBytes(Buffer.from("\uFEFF <svg viewBox='0 0 1 1' xmlns='http://www.w3.org/2000/svg' /> ")));
  assert.ok(validateSvgBytes(Buffer.from(svgRoot + '\n<defs><linearGradient><stop offset="0"/></linearGradient></defs></svg>')));
  for (const bad of [null, 'svg', Buffer.alloc(0), Buffer.alloc(MAX_SYMBOL_BYTES + 1, 32),
    Buffer.concat([svgBytes, Buffer.of(0)]), Buffer.concat([Buffer.of(0xff), svgBytes])]) assert.equal(validateSvgBytes(bad), false);
  for (const bad of [' ', svgRoot, '<g/>', '<svg/>', svgRoot.replace('0 0 10 10',' ') + '</svg>',
    svgRoot.replace('0 0 10 10', '\u00a0') + '</svg>',
    svgRoot.replace(' viewBox', '\u00a0viewBox') + '</svg>', '\u00a0' + svgBytes, svgBytes + '\u00a0',
    svgRoot.replace('http:', 'https:') + '</svg>', svgBytes + '' + svgBytes, '<!DOCTYPE svg>' + svgBytes,
    '<?xml version="1.0"?>' + svgBytes, svgBytes + '>', '<' + svgBytes, svgBytes + 'tail',
    ...['text', '<', '>', '<g>', '<path></g>', '<g></g/>', '<g><path></g></path>', '<script/>', '<use/>',
      '<path onclick="x"/>', '<path href="https://x"/>', '<path d=M/>', '<path d="M"d="X"/>', '<path d="M" d="X"/>',
      '<path d="M" !/>', ...['&bad;', '&#117;rl(#paint)', 'url(https://x)', 'URL(#paint)', 'url\u00a0(#paint)', 'JavaScript:x',
        'vbscript:x', 'DATA:x', '<', '>', '\t', '\x7f'].map(value => '<path fill="' + value + '"/>')]
      .map(inner => svgRoot + inner + '</svg>')]) assert.equal(validateSvgBytes(Buffer.from(bad)), false, bad);
});

test('符号缓存独立于卡图淘汰，磁盘命中离线可用，损坏时重拉，刷新强制更新词典和图', async t => {
  const { store, client, calls, dir } = setup(t, url => url.pathname === '/symbology'
    ? symbolTable('W') : new Response(svgBytes), 1);
  const key = symbolKey('{W}');
  assert.equal(store.readSymbol(key), null);
  assert.equal(store.readSymbology(), null);
  assert.throws(() => store.readSymbol('../x'), /无效的符号缓存键/);
  assert.throws(() => store.writeSymbol('../x', svgBytes), /无效的符号缓存键/);
  assert.equal(await client.getSymbolSvg('{{W}}'), null);
  assert.deepEqual(await client.getSymbolSvg('w'), svgBytes);
  assert.deepEqual(store.readSymbology().symbols, { '{W}': symbolUrl('W') });
  assert.ok(store.readSymbology().savedAt > 0);
  store.writeImage(imageKey('large'), jpeg);
  assert.deepEqual(store.readSymbol(key), svgBytes);
  const offline = new ScryfallClient(new CacheStore(dir), { fetchImpl: assert.fail });
  assert.deepEqual(await offline.getSymbolSvg('{W}'), svgBytes);
  store.writeSymbol(key, Buffer.from('<script/>'));
  assert.deepEqual(await client.getSymbolSvg('W'), svgBytes);
  assert.deepEqual(store.readSymbol(key), svgBytes);
  client.symbolCooldownUntil.set(key, Infinity);
  assert.deepEqual(await client.getSymbolSvg('W', { refresh: true }), svgBytes);
  assert.equal(client.symbolCooldownUntil.has(key), false);
  assert.deepEqual(calls.map(c => c.url.pathname), ['/symbology', '/card-symbols/W.svg', '/card-symbols/W.svg',
    '/symbology', '/card-symbols/W.svg']);
});

test('词典复验、过期回退、失败冷却、强制重试与空表超时传播', async t => {
  let result;
  const { client, calls } = setup(t, () => {
    if (!result) throw new DOMException('timeout', 'TimeoutError');
    return result;
  });
  await assert.rejects(client.getSymbolSvg('W'), { name: 'TimeoutError' });
  assert.deepEqual(await client.ensureSymbology(), {});
  assert.equal(calls.length, 1);
  client.symbology = { savedAt: Date.now() - 31 * DAY, symbols: {
    '{W}': symbolUrl('W'), '{U}': 'https://example.org/x.svg', 'r': symbolUrl('R'),
  } };
  assert.deepEqual(await client.ensureSymbology({ force: true }), { '{W}': symbolUrl('W') });
  assert.deepEqual(await client.ensureSymbology(), { '{W}': symbolUrl('W') });
  assert.equal(calls.length, 2);
  result = { data: [{ symbol: 'u', svg_uri: symbolUrl('U') }, { symbol: 'B', svg_uri: symbolUrl('B') + '?' }, null] };
  assert.deepEqual(await client.ensureSymbology({ force: true }), { '{U}': symbolUrl('U') });
  assert.equal(client.symbologyRetryAt, 0);
  assert.deepEqual(await client.ensureSymbology(), { '{U}': symbolUrl('U') });
  assert.equal(calls.length, 3);
});

test('空词典遇 429 仅按 Retry-After 冷却，到期后普通请求重新获取词典和符号', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { client, calls } = setup(t, url => {
    if (url.pathname === '/symbology') {
      if (calls.length === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '5' } });
      return symbolTable('W');
    }
    return new Response(svgBytes);
  });
  assert.equal(await client.getSymbolSvg('{W}'), null);
  assert.deepEqual(calls.map(c => c.url.pathname), ['/symbology']);
  now += 4999;
  assert.equal(await client.getSymbolSvg('{W}'), null);
  assert.equal(calls.length, 1);
  assert.equal(client.symbologyRetryAt, 0);
  assert.equal(client.symbolCooldownUntil.has(symbolKey('{W}')), false);
  now += 2;
  assert.deepEqual(await client.getSymbolSvg('{W}'), svgBytes);
  assert.deepEqual(calls.map(c => c.url.pathname), ['/symbology', '/symbology', '/card-symbols/W.svg']);
});

test('词典在 API 队列中超时，释放队列后不再发包或写缓存', async t => {
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    const ac = new AbortController();
    deadlines.push({ ac, ms });
    return ac.signal;
  });
  const gate = deferred();
  const { client, store, calls } = setup(t, () => symbolTable('W'));
  client.turn = gate.promise;
  const job = client.getSymbolSvg('{W}');
  await nextTurn();
  assert.deepEqual(deadlines.map(d => d.ms), [12000, 12000]);
  // Release the queue between the two timer callbacks, as soon as the first timeout is reported.
  deadlines[0].ac.abort(new DOMException('timeout', 'TimeoutError'));
  await assert.rejects(job, { name: 'TimeoutError' });
  gate.resolve();
  await client.turn;
  await nextTurn();
  assert.equal(calls.length, 0);
  assert.equal(client.symbologyJob, null);
  assert.ok(client.symbologyRetryAt > Date.now());
  assert.equal(store.readSymbology(), null);
  assert.equal(store.readSymbol(symbolKey('{W}')), null);
  assert.equal(client.symbolCooldownUntil.size, 0);
});

test('过期词典更新超时，旧码可下载，缺码返回 504 且不进入符号冷却', async t => {
  const timeout = new DOMException('timeout', 'TimeoutError');
  const { client, store, calls } = setup(t, url => {
    if (url.pathname === '/symbology') throw timeout;
    return new Response(svgBytes);
  });
  client.symbology = { savedAt: Date.now() - 31 * DAY, symbols: { '{U}': symbolUrl('U') } };
  await assert.rejects(client.getSymbolSvg('{W}'), error => error === timeout);
  assert.equal(client.symbolCooldownUntil.has(symbolKey('{W}')), false);
  assert.deepEqual(await client.getSymbolSvg('{U}'), svgBytes);
  const http = await startHttp({ projectId: 'ca4d', api: createApi({ store, scryfall: client }), token: 'fixture' });
  t.after(() => http.server.close());
  const response = await fetch(http.baseUrl + '/api/symbol?code=W', { headers: { 'X-Viewer-Token': 'fixture' } });
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error_code, 'SYMBOL_TIMEOUT');
  assert.equal(client.symbolCooldownUntil.has(symbolKey('{W}')), false);
  assert.deepEqual(calls.map(c => c.url.pathname), ['/symbology', '/card-symbols/U.svg']);
});

test('并发符号与词典单飞，单方取消不中断共享下载', async t => {
  const response = deferred();
  const { client, calls } = setup(t, url => url.pathname === '/symbology' ? response.promise : new Response(svgBytes));
  const ac = new AbortController();
  const first = client.getSymbolSvg('W', { signal: ac.signal });
  const other = client.getSymbolSvg('{w}');
  const third = client.getSymbolSvg('U');
  ac.abort();
  await assert.rejects(first, { name: 'AbortError' });
  await assert.rejects(client.getSymbolSvg('W', { signal: ac.signal }), { name: 'AbortError' });
  response.resolve(symbolTable('W', 'U'));
  assert.deepEqual(await Promise.all([other, third]), [svgBytes, svgBytes]);
  assert.equal(calls.length, 3);
  assert.equal(client.pendingSymbols.size, 0);
  assert.equal(client.symbologyJob, null);
});

test('共享 12 秒预算涵盖排队和读体，超时不进入失败冷却', async t => {
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    const ac = new AbortController();
    deadlines.push({ ac, ms });
    return ac.signal;
  });
  const started = deferred();
  const { client } = setup(t, (_, { signal }) => new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(new DOMException('abort', 'AbortError')));
      started.resolve();
    },
  })), undefined, { scryfallMaxImages: 1 });
  client.symbology = { savedAt: Date.now(), symbols: { '{W}': symbolUrl('W'), '{U}': symbolUrl('U') } };
  const first = client.getSymbolSvg('W'), second = client.getSymbolSvg('U');
  await started.promise;
  await nextTurn();
  assert.equal(client.scryfallSymbols.waiters.length, 1);
  assert.deepEqual(deadlines.map(d => d.ms), [12000, 12000]);
  for (const { ac } of deadlines.reverse()) ac.abort(new DOMException('timeout', 'TimeoutError'));
  await Promise.all([first, second].map(p => assert.rejects(p, { name: 'TimeoutError' })));
  assert.equal(client.symbolCooldownUntil.size, 0);
  assert.equal(client.pendingSymbols.size, 0);
  assert.equal(client.scryfallSymbols.active, 0);
});

test('8 项争用 6 槽，429 先冷却再取消响应，排队项零下载且冷却结束恢复', async t => {
  const codes = [...'WUBRGCTX'];
  const cancel = deferred(), gate = deferred(), rate = deferred();
  const { client, calls } = setup(t, async url => {
    if (url.hostname === 'cards.scryfall.io') return new Response(jpeg);
    if (url.pathname === '/symbology') return symbolTable(...codes);
    if (url.href === symbolUrl('W')) {
      await rate.promise;
      return new Response(new ReadableStream({ cancel: () => cancel.promise }), { status: 429, headers: { 'Retry-After': '10' } });
    }
    await gate.promise;
    return new Response(svgBytes);
  });
  const jobs = codes.map(code => client.getSymbolSvg(code));
  await nextTurn();
  assert.equal(client.scryfallSymbols.waiters.length, 2);
  rate.resolve();
  await nextTurn();
  assert.ok(client.scryfallCooldownUntil > Date.now() + 5000);
  assert.equal(client.scryfallSymbols.active, 6);
  const card = client.downloadImage(new URL(uris('image').normal));
  assert.equal(client.scryfallImages.active, 1);
  assert.deepEqual(await card, jpeg);
  gate.resolve();
  assert.deepEqual(await Promise.all(jobs.slice(6)), [null, null]);
  cancel.resolve();
  await Promise.all(jobs);
  assert.equal(await client.getSymbolSvg('X'), null);
  assert.equal(calls.length, 8);
  client.scryfallCooldownUntil = Date.now() - 1;
  assert.deepEqual(await client.getSymbolSvg('X'), svgBytes);
  assert.equal(calls.length, 9);
});

test('符号流声明或实读超限立即取消，坏图和网络失败冷却，刷新可恢复', async t => {
  let cancelled = 0;
  const { client, calls, store } = setup(t, url => {
    if (url.pathname === '/symbology') return symbolTable('W', 'U', 'B', 'R', 'G');
    if (url.href === symbolUrl('B')) return new Response('<svg/>');
    if (url.href === symbolUrl('R')) throw Error('offline');
    if (url.href === symbolUrl('G')) return new Response(null, { status: 503 });
    if (cancelled >= 2) return new Response(svgBytes);
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(Buffer.alloc(MAX_SYMBOL_BYTES)); controller.enqueue(Buffer.of(1)); },
      cancel() { cancelled++; },
    });
    return new Response(stream, { headers: url.href === symbolUrl('W') ? { 'Content-Length': MAX_SYMBOL_BYTES + 1 } : {} });
  });
  for (const code of 'WUBRGX') {
    assert.equal(await client.getSymbolSvg(code), null);
    assert.equal(await client.getSymbolSvg(code), null);
    assert.equal(store.readSymbol(symbolKey('{' + code + '}')), null);
  }
  assert.equal(cancelled, 2);
  assert.equal(calls.length, 6);
  assert.deepEqual(await client.getSymbolSvg('W', { refresh: true }), svgBytes);
});

test('远端中文搜索与 fuzzyNamed 输入清洗、颜色归一化与错误降级', async t => {
  const { client } = setup(t, url => {
    if (url.hostname === 'mtgch.com' && url.pathname === '/api/v2/result') {
      return {
        items: [
          { oracle_id: id, name: 'Sol Ring', zhs_oracle: { name: '阳光戒*' }, color_identity: [] },
          { oracle_id: id, name: 'Bad\x00Name' + 'x'.repeat(210), zhs_oracle: { name: '超长' }, color_identity: ['U'] },
          { oracle_id: id, name: 'Lightning Bolt', zhs_card: { name: '闪电击' }, color_identity: ['R', 'INVALID'] },
        ],
      };
    }
    if (url.pathname === '/cards/named' && url.searchParams.get('fuzzy') === 'rhystic stdy') {
      return { name: 'Rhystic Study', color_identity: ['U'] };
    }
    if (url.pathname === '/cards/named') return new Response(null, { status: 404 });
    return null;
  });
  const zh = await client.searchChinese('阳光');
  assert.deepEqual(zh, [
    { en_name: 'Sol Ring', zh_name: '阳光戒', color_identity: 'C', source: 'mtgch' },
    { en_name: 'Lightning Bolt', zh_name: '闪电击', color_identity: '', source: 'mtgch' },
  ]);
  assert.deepEqual(await client.fuzzyNamed('rhystic stdy'), {
    en_name: 'Rhystic Study', zh_name: '', color_identity: 'U', source: 'scryfall',
  });
  assert.equal(await client.fuzzyNamed('no-such-card-xyz'), null);
});

test('/api/search 跨来源排序：20 条本地弱模糊不截断远端精确命中，纯标点/短查询不发远端，两阶段双面牌防歧义且不覆盖本地可信字段', async t => {
  const { client, store } = setup(t, assert.fail);
  const weakCards = Array.from({ length: 22 }, (_, i) => ({
    en_name: `Alpha Beta Gamma ${String.fromCharCode(65 + (i % 26))} Card`,
    zh_name: '',
  }));
  const vault = {
    version: 1,
    dictionary: [
      ...weakCards,
      { en_name: 'Twin // One', zh_name: '双面一', color_identity: 'W', in_vault_hint: 'owned', is_game_changer: true },
    ],
  };
  const session = { id: 'abcdef12', state: { version: 1 }, getFocus: () => ({ card: null, seq: 0 }), listMentions: () => [] };
  client.ensureCatalogNames = async () => [];
  let autoCalls = 0, fuzzyCalls = 0, zhCalls = 0;
  client.autocomplete = async q => {
    autoCalls++;
    if (q === 'abgc') return [{ en_name: 'Abgc', zh_name: '', color_identity: 'U', source: 'scryfall' }];
    if (q === 'Twin') return [
      { en_name: 'Twin', zh_name: '', color_identity: '', source: 'scryfall' },
      { en_name: 'Twin // Two', zh_name: '', color_identity: 'B', source: 'scryfall' },
      { en_name: 'Twin // One', zh_name: '远端覆盖', color_identity: 'R', source: 'scryfall' },
    ];
    return [];
  };
  client.fuzzyNamed = async q => {
    fuzzyCalls++;
    if (q === 'rhystic stdy') return { en_name: 'Rhystic Study', zh_name: '', color_identity: 'U', source: 'scryfall' };
    return null;
  };
  client.searchChinese = async q => {
    zhCalls++;
    return [{ en_name: 'Sol Ring', zh_name: '阳光戒', color_identity: 'C', source: 'mtgch' }];
  };
  const call = routes({ store, scryfall: client, vault, session });

  // Punctuation / control / short query guard: zero remote calls
  for (const q of ['---', '///', '***', '###', '；；', '（）', '\u0085\u0085', 'a', '测']) {
    const res = await call('search', { q });
    assert.deepEqual(res.results, q === '测' || q === 'a' ? res.results : [], JSON.stringify(q));
  }
  assert.equal(autoCalls, 0);
  assert.equal(fuzzyCalls, 0);
  assert.equal(zhCalls, 0);

  // 22 weak local subsequence hits (strongCount=0) + 1 remote exact hit -> remote exact ranks #1
  const ranked = await call('search', { q: 'abgc' });
  assert.equal(ranked.results[0].en_name, 'Abgc');
  assert.equal(ranked.results.length, 20);

  // Typo fallback invokes fuzzyNamed when autocomplete returns []
  const fuzzyBefore = fuzzyCalls;
  const typo = await call('search', { q: 'rhystic stdy' });
  assert.equal(typo.results[0].en_name, 'Rhystic Study');
  assert.equal(fuzzyCalls, fuzzyBefore + 1);

  // Chinese search invokes searchChinese
  const zhRes = await call('search', { q: '阳光戒' });
  assert.equal(zhRes.results[0].en_name, 'Sol Ring');
  assert.equal(zhCalls, 1);

  // Two-phase DFC dedup: local Twin // One + remote Twin & Twin // Two -> Twin is NOT silently merged, local trusted fields preserved
  const twinRes = await call('search', { q: 'Twin' });
  const names = twinRes.results.map(r => r.en_name);
  assert.ok(names.includes('Twin // One'));
  assert.ok(names.includes('Twin // Two'));
  assert.ok(names.includes('Twin'));
  const localOne = twinRes.results.find(r => r.en_name === 'Twin // One');
  assert.equal(localOne.zh_name, '双面一');
  assert.equal(localOne.color_identity, 'W');
  assert.equal(localOne.in_vault_hint, 'owned');
  assert.equal(localOne.is_game_changer, true);
});

test('/api/search 旧库单斜杠全名保留原键和 GC，多个背面不吸收短名', async t => {
  const { client, store } = setup(t, assert.fail);
  const vault = { version: 1, dictionary: [{ en_name: 'Twin / One', is_game_changer: true }] };
  client.ensureCatalogNames = async () => [];
  client.autocomplete = async q => [{ en_name: 'Twin' }, { en_name: q === 'Twin' ? 'Twin // One' : 'Twin // Two' }];
  const call = routes({ store, scryfall: client, vault, session: {} });
  const unique = await call('search', { q: 'Twin' });
  assert.deepEqual(unique.results.map(c => [c.en_name, c.is_game_changer]), [['Twin / One', true]]);
  const shared = await call('search', { q: 'Twin //' });
  assert.deepEqual(shared.results.map(c => c.en_name).sort(), ['Twin', 'Twin / One', 'Twin // Two']);
});

test('/api/search 远端超时经 AbortSignal 取消且不写入缓存', async t => {
  const { client, store } = setup(t, assert.fail);
  const vault = { version: 1, dictionary: [{ en_name: 'Sol Ring', zh_name: '阳光戒' }] };
  const session = { id: 'abcdef12', state: { version: 1 }, getFocus: () => ({ card: null, seq: 0 }), listMentions: () => [] };
  client.ensureCatalogNames = async () => [];
  let aborted = false, callCount = 0;
  client.autocomplete = async (_q, opts) => {
    callCount++;
    if (callCount === 1) {
      return new Promise((_, reject) => {
        opts?.signal?.addEventListener('abort', () => { aborted = true; reject(Error('aborted')); });
      });
    }
    return [{ en_name: 'Sol Talisman', zh_name: '', color_identity: 'C', source: 'scryfall' }];
  };
  client.fuzzyNamed = async () => null;
  const call = routes({ store, scryfall: client, vault, session });
  const timedOut = await call('search', { q: 'Sol Ta' });
  assert.equal(aborted, true);
  assert.deepEqual(timedOut.results, []);
  // Second call is NOT polluted by cached empty timeout result
  const recovered = await call('search', { q: 'Sol Ta' });
  assert.equal(callCount, 2);
  assert.equal(recovered.results[0].en_name, 'Sol Talisman');
  assert.deepEqual(await call('search', { q: 'Sol Ta' }), recovered);
  assert.equal(callCount, 2);
});

test('/api/search 本地短名与远端唯一全名合并去重，上游 TimeoutError 不缓存空结果，排队请求响应 AbortSignal', async t => {
  // 1) Local short name + remote unique full name -> merged to single entry preserving local trusted metadata
  const { client: c1, store: s1 } = setup(t, assert.fail);
  const v1 = { version: 1, dictionary: [{ en_name: 'SoloFront', zh_name: '唯一正面', color_identity: 'G', in_vault_hint: 'owned', is_game_changer: true }] };
  const sess = { id: 'abcdef12', state: { version: 1 }, getFocus: () => ({ card: null, seq: 0 }), listMentions: () => [] };
  c1.ensureCatalogNames = async () => [];
  c1.autocomplete = async () => [{ en_name: 'SoloFront // SoloBack', zh_name: '', color_identity: 'U', source: 'scryfall' }];
  c1.fuzzyNamed = async () => null;
  const call1 = routes({ store: s1, scryfall: c1, vault: v1, session: sess });
  const merged = await call1('search', { q: 'SoloFront' });
  assert.equal(merged.results.length, 1);
  assert.equal(merged.results[0].en_name, 'SoloFront // SoloBack');
  assert.equal(merged.results[0].zh_name, '唯一正面');
  assert.equal(merged.results[0].in_vault_hint, 'owned');
  assert.equal(merged.results[0].is_game_changer, true);

  // 2) Upstream TimeoutError must NOT cache empty result
  let attempts = 0;
  const { client: c2, store: s2 } = setup(t, assert.fail);
  c2.ensureCatalogNames = async () => [];
  c2.autocomplete = async () => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    return [{ en_name: 'Mana Vault', zh_name: '', color_identity: 'C', source: 'scryfall' }];
  };
  c2.fuzzyNamed = async () => null;
  const call2 = routes({ store: s2, scryfall: c2, vault: { version: 1, dictionary: [] }, session: sess });
  assert.deepEqual((await call2('search', { q: 'Mana Va' })).results, []);
  const second = await call2('search', { q: 'Mana Va' });
  assert.equal(attempts, 2);
  assert.equal(second.results[0].en_name, 'Mana Vault');

  // 3) Real ScryfallClient queue wait honors AbortSignal immediately instead of waiting for blocked queue
  const { client: c3 } = setup(t, () => ({ data: [] }));
  let releaseTurn;
  c3.turn = new Promise(resolve => { releaseTurn = resolve; });
  const ac = new AbortController();
  const start = performance.now();
  setTimeout(() => ac.abort(new Error('budget')), 40);
  await assert.rejects(c3.autocomplete('Second', { signal: ac.signal }), /budget/);
  assert.ok(performance.now() - start < 500);
  releaseTurn();
});

test('/api/search 共享在途任务首位断连不取消次位，原始查询缓存键隔离 Twin 与 Twin //，空远端仍归并本地唯一全名', async t => {
  // 1) Shared inflight: aborting caller #1 must NOT cancel live caller #2
  let resolveAuto;
  const { client: c1, store: s1 } = setup(t, assert.fail);
  const sess = { id: 'abcdef12', state: { version: 1 }, getFocus: () => ({ card: null, seq: 0 }), listMentions: () => [] };
  c1.ensureCatalogNames = async () => [];
  c1.autocomplete = async (_q, opts) => new Promise((resolve, reject) => {
    opts?.signal?.addEventListener('abort', () => reject(Error('aborted')));
    resolveAuto = () => resolve([{ en_name: 'Mana Vault', zh_name: '', color_identity: 'C', source: 'scryfall' }]);
  });
  c1.fuzzyNamed = async () => null;
  const searchHandler = createApi({ store: s1, scryfall: c1, vault: { version: 1, dictionary: [] }, session: sess }).routes.get('GET /api/search');
  const ac1 = new AbortController(), ac2 = new AbortController();
  const p1 = searchHandler({ q: 'Mana Va' }, ac1.signal);
  const p2 = searchHandler({ q: 'Mana Va' }, ac2.signal);
  await new Promise(r => setImmediate(r));
  ac1.abort();
  resolveAuto();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1.results, []);
  assert.equal(r2.results[0].en_name, 'Mana Vault');

  // 1b) Last waiter disconnects -> inflight immediately evicted so next caller starts fresh and succeeds (no stale aborted reuse)
  let seq1b = 0;
  const { client: c1b, store: s1b } = setup(t, assert.fail);
  c1b.ensureCatalogNames = async () => [];
  c1b.autocomplete = async (_q, opts) => {
    const id = ++seq1b;
    if (id === 1) {
      return new Promise((_, reject) => opts?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    }
    return [{ en_name: 'Mana Crypt', zh_name: '', color_identity: 'C', source: 'scryfall' }];
  };
  c1b.fuzzyNamed = async () => null;
  const search1b = createApi({ store: s1b, scryfall: c1b, vault: { version: 1, dictionary: [] }, session: sess }).routes.get('GET /api/search');
  const acOld = new AbortController();
  const pOld = search1b({ q: 'Mana Cr' }, acOld.signal);
  await new Promise(r => setImmediate(r));
  acOld.abort();
  const pFresh = search1b({ q: 'Mana Cr' });
  const [rOld, rFresh] = await Promise.all([pOld, pFresh]);
  assert.deepEqual(rOld.results, []);
  assert.equal(rFresh.results[0].en_name, 'Mana Crypt');

  // 2) Distinct raw query cache keys: empty result for 'Twin' must not mask 'Twin //'
  const { client: c2, store: s2 } = setup(t, assert.fail);
  c2.ensureCatalogNames = async () => [];
  c2.autocomplete = async q => q === 'Twin' ? [] : [
    { en_name: 'Twin // One', zh_name: '', color_identity: 'W', source: 'scryfall' },
    { en_name: 'Twin // Two', zh_name: '', color_identity: 'B', source: 'scryfall' },
  ];
  c2.fuzzyNamed = async () => null;
  const call2 = routes({ store: s2, scryfall: c2, vault: { version: 1, dictionary: [] }, session: sess });
  assert.deepEqual((await call2('search', { q: 'Twin' })).results, []);
  const slashRes = await call2('search', { q: 'Twin //' });
  assert.deepEqual(slashRes.results.map(r => r.en_name).sort(), ['Twin // One', 'Twin // Two']);

  // 3) Empty remote response still deduplicates local short name with local unique full DFC
  const { client: c3, store: s3 } = setup(t, assert.fail);
  c3.ensureCatalogNames = async () => [];
  c3.autocomplete = async () => [];
  c3.fuzzyNamed = async () => null;
  const v3 = { version: 1, dictionary: [
    { en_name: 'Solo', zh_name: '本地短名', in_vault_hint: 'owned' },
    { en_name: 'Solo // Back', zh_name: '' },
  ] };
  const call3 = routes({ store: s3, scryfall: c3, vault: v3, session: sess });
  const localDedup = await call3('search', { q: 'Solo' });
  assert.equal(localDedup.results.length, 1);
  assert.equal(localDedup.results[0].en_name, 'Solo // Back');
  assert.equal(localDedup.results[0].in_vault_hint, 'owned');
});

test('搜索保留独立正面名和重复面规范名', async t => {
  const raw = 'Front // Back // Front';
  for (const remote of [false, true]) {
    const { store, client } = setup(t, assert.fail);
    client.ensureCatalogNames = async () => [];
    client.autocomplete = async () => remote ? [{ en_name: raw }] : [];
    client.fuzzyNamed = async () => null;
    const vault = { version: 1, dictionary: [{ en_name: 'Front' }] };
    if (!remote) vault.dictionary.push({ en_name: raw });
    const call = routes({ store, scryfall: client, vault });
    const { results } = await call('search', { q: 'Front' });
    assert.deepEqual(results.map(r => r.en_name).sort(), ['Front', 'Front // Back']);
  }
});

test('可逆牌只消除完整重复面，保留正反不同的牌和未完成的查询', () => {
  for (const name of ['Twin //', 'Twin / One', 'Front // Back', 'Who // What // When // Where // Why', 'A // B //']) {
    assert.equal(canonicalReversibleName(name), name);
  }
  assert.equal(canonicalReversibleName(' É // B // e\u0301 '), 'É // B');
  assert.equal(canonicalReversibleName('X / x'), 'X');
  assert.equal(canonicalReversibleName(undefined), '');
});

test('无效或缺失的 Oracle ID 不发起任何中文请求，也不学习中文名和图片', async t => {
  for (const oracle_id of ['invalid', undefined, null]) {
    const { store, client, calls } = setup(t, url => url.pathname === '/cards/named' ? { ...base, oracle_id } : { data: [translated] });
    assert.equal(await client.chinese(oracle_id, 'zhs'), null);
    const card = await client.getCardDetails(base.name);
    assert.deepEqual(calls.map(c => c.url.pathname), ['/cards/named']);
    assert.deepEqual([card.zh_name, card.has_zh_print, card.faces[0].image_url_zh], ['', false, null]);
    assert.deepEqual(store.readCard(base.name).aliases, []);
  }
});

test('逐印次校验语言和身份，拒绝冲突卡面及无 ID 的真实对象，保留纯文本桩', async t => {
  const oid = base.oracle_id;
  const faces = (...ids) => ({ card_faces: ids.map(oracle_id => ({ oracle_id })) });
  assert.equal(cardOracleId(faces(oid, oid.toUpperCase())), oid);
  assert.equal(inspectCardOracleId(faces(oid, id)).status, 'conflict');
  assert.equal(inspectCardOracleId(faces(oid, 'bad')).status, 'invalid');
  const invalid = [{ oracle_id: null }, { oracle_id: id }, { oracle_id: 'bad', ...faces(oid) },
    { oracle_id: oid, lang: 'zhs', ...faces(oid, id) }, { oracle_id: oid, lang: 'zhs', ...faces('invalid') },
    faces(oid, id), faces(oid, 'invalid'), { name: 'Other Card', lang: 'zhs' }, { id }, { object: 'card' },
    { scryfall_uri: 'other' }, { card_faces: [{ name: 'Other Card' }] },
    ...[null, '', 'zht', 'en'].map(lang => ({ lang, oracle_id: oid }))];
  const data = invalid.map(fields => ({ printed_name: '袖剑', ...fields }));
  const { client } = setup(t, () => ({ data }));
  assert.equal(await client.chinese(oid, 'zhs'), null);
  data.push(translated);
  assert.deepEqual(await client.chinese(oid, 'zhs'), translated);
  data.unshift({ ...faces(oid), lang: 'zhs', printed_name: '正名' });
  assert.equal((await client.chinese(oid, 'zhs')).printed_name, '正名');
});

test('前后台共用卡面 ID 和非异名优先级，代表印次带异名时逐印次回退', async t => {
  const name = 'Essence Flux', raw = name + ' // ' + name;
  const face = { name, oracle_id: base.oracle_id, cmc: 1 };
  const en = { id, name: raw, layout: 'reversible_card', card_faces: [face, face] };
  const normal = { ...translated, oracle_id: base.oracle_id, lang: 'zhs', printed_name: '精华流转' };
  const flavor = { lang: 'zhs', card_faces: [{ ...face, flavor_name: 'Materialize', printed_name: '异名' }] };
  for (const background of [false, true]) {
    const { client, calls, store } = setup(t, url => {
      if (url.pathname === '/cards/named') return en;
      if (url.pathname === '/cards/collection') return { data: [en] };
      return { data: url.searchParams.get('unique') === 'cards' ? [flavor] : [flavor, normal] };
    });
    if (background) {
      await client.prefetchCollection([name, raw]);
      assert.deepEqual(JSON.parse(calls[0].options.body).identifiers, [{ name }]);
      await client.prefetchChinese([name]);
    }
    const pending = client.getCardDetails(raw);
    assert.equal(pending, client.getCardDetails(name));
    const card = await pending;
    assert.deepEqual([card.en_name, card.oracle_id, card.cmc], [name, base.oracle_id, 1]);
    assert.deepEqual(card.faces.map(f => f.printed_name), ['精华流转', '精华流转']);
    assert.deepEqual(store.readCard(name).aliases, ['精华流转']);
    assert.deepEqual(calls.slice(1).map(c => c.url.searchParams.get('unique')), background ? ['cards', 'prints'] : ['prints']);
    if (!background) assert.equal(calls[0].url.searchParams.get('exact'), name);
  }
});

test('异名印次仅学习 mtgch 规范译名，不学习印刷名或印刷面名', async t => {
  for (const source of ['scryfall', 'mtgch', 'mtgch-only', 'normal']) {
    const item = { ...mtgchItem, flavor_name: source === 'normal' ? '' : 'Alias',
      zhs_oracle: source === 'mtgch-only' ? undefined : mtgchItem.zhs_oracle,
      zhs_card: { ...mtgchItem.zhs_card, face_name: '印刷面' } };
    const { store, client } = setup(t, url => url.pathname === '/cards/named' ? base :
      url.hostname === 'mtgch.com' ? { items: [item] } :
        { data: source === 'scryfall' ? [{ ...translated, printed_name: '袖剑', flavor_name: 'Hidden Blade', oracle_id: base.oracle_id }] : [] });
    assert.ok((await client.getCardDetails(base.name)).has_zh_print);
    if (source === 'scryfall') {
      const api = createApi({ store, vault: { dictionary: [{ en_name: base.name }] }, scryfall: client });
      const dict = api.dictionary();
      assert.equal(dict.cards.get('sol ring').zh_name, '袖剑');
      assert.equal(dict.names.get('袖剑'), undefined);
      assert.deepEqual(dict.search('袖剑'), []);
      assert.deepEqual(dict.search('Sol 袖剑'), []);
    }
    assert.deepEqual(store.readCard(base.name).aliases, source === 'normal' ? ['阳光戒', '阳光指环', '印刷面'] :
      source === 'mtgch' ? ['阳光戒'] : []);
  }
});

test('冷启动与热重扫隔离污染卡面，覆写丢弃污染别名，保留正常历史别名', t => {
  for (const name of ['Essence Flux', 'Sol Ring']) {
    const { store, dir } = setup(t, assert.fail);
    const raw = name + ' // ' + name;
    const record = { card: { id, en_name: raw, zh_name: '袖剑' }, aliases: ['袖剑'], images: { en: ['old'] } };
    store.writeCard({ ...record, card: { ...record.card, oracle_id: base.oracle_id } });
    store.scanCards();
    assert.equal(store.aliases['袖剑'], undefined);
    assert.equal(store.fullNameByFront.size, 0);
    assert.equal(readCachedCard(store, raw).card.en_name, raw);
    const before = store.version;
    store.writeCard(record);
    const cold = new CacheStore(dir);
    cold.scanCards();
    assert.equal(cold.metaByName.size, 0);
    assert.equal(store.readCard(raw), null);
    assert.ok(store.version > before);
    const good = { card: { id, en_name: name, oracle_id: base.oracle_id }, aliases: ['旧名'], images: record.images };
    store.writeCard(good);
    cold.scanCards();
    const version = cold.version;
    assert.equal(cold.aliases['旧名'], name);
    const poison = { ...record, card: { ...record.card, en_name: name, has_zh_print: true, faces: [{}], zh_source: 'scryfall' } };
    assert.equal(isPoisonedCardRecord(poison), true);
    store.writeCard(poison);
    cold.scanCards();
    assert.ok(cold.version > version);
    assert.equal(cold.metaByName.size, 0);
    assert.equal(cold.imageUrlById.size, 0);
    assert.deepEqual(Object.keys(cold.aliases), []);
    cold.writeCard({ ...good, aliases: ['正确'] });
    cold.writeCard({ ...good, aliases: ['新名'] });
    assert.deepEqual(readCachedCard(cold, raw).aliases, ['正确', '新名']);
  }
});

test('直接读取原地覆盖的污染文件会移除旧牌名和别名并刷新词典', t => {
  const { store, client, dir } = setup(t, assert.fail);
  const name = 'Twin // Two';
  store.writeCard({ card: { id, en_name: name }, aliases: ['旧译名'] });
  const api = createApi({ store, vault: { dictionary: [] }, scryfall: client });
  assert.equal(api.dictionary().names.get('旧译名').en_name, name);
  const [file] = store.fileToName.keys();
  const version = store.version;
  writeFileSync(join(dir, 'cards', file), JSON.stringify({
    card: { id, en_name: 'Sol Ring // Sol Ring', zh_name: '袖剑' }, aliases: ['袖剑'],
  }));
  assert.equal(store.readCard(name), null);
  assert.ok(store.version > version);
  assert.equal(store.fileToName.has(file), false);
  assert.equal(store.aliases['旧译名'], undefined);
  assert.equal(api.dictionary().names.get('旧译名'), undefined);
});

test('显式热重扫发现原地改写的污染文件，恢复同正面索引和共享别名', t => {
  const { store, dir } = setup(t, assert.fail);
  const first = { card: { id, en_name: 'Twin // One' }, images: { en: ['shared'] }, aliases: ['共享'] };
  const second = { ...first, card: { id, en_name: 'Twin // Two', oracle_id: base.oracle_id } };
  store.writeCard(first);
  store.writeCard(second);
  store.scanCards();
  const path = join(dir, 'cards', [...store.fileToName].find(([, name]) => name === 'twin // two')[0]);
  assert.equal(store.fullNameByFront.get('twin'), null);
  const version = store.version;
  writeFileSync(path, JSON.stringify({ ...second, card: { id, en_name: 'Sol Ring // Sol Ring', zh_name: '袖剑' }, aliases: ['袖剑'] }));
  utimesSync(path, new Date(0), new Date(0));
  store.scanCards();
  assert.ok(store.version > version);
  assert.equal(store.aliases['共享'], first.card.en_name);
  assert.equal(store.aliases['袖剑'], undefined);
  assert.equal(store.imageSource(id, 0, 'en'), 'shared');
  assert.equal(readCachedCard(store, 'Twin').card.en_name, first.card.en_name);
});

test('远端英文补全、模糊查询与中文搜索返回去重的规范名', async t => {
  const names = ['Sol Ring // Sol Ring', 'SOL RING', 'Front // Back'];
  const { client } = setup(t, url => {
    if (url.hostname === 'mtgch.com') return { items: names.map(name => ({ ...mtgchItem, name })) };
    return url.pathname === '/cards/named' ? { name: names[0] } : { data: names };
  });
  for (const results of [await client.autocomplete('Sol'), await client.searchChinese('阳光戒')]) {
    assert.deepEqual(results.map(c => c.en_name), ['Sol Ring', 'Front // Back']);
  }
  assert.equal((await client.autocomplete('Sol'))[0].from_reversible, false);
  assert.equal((await client.searchChinese('阳光戒'))[0].from_reversible, true);
  const fuzzy = await client.fuzzyNamed('Sol');
  assert.equal(fuzzy.en_name, 'Sol Ring');
  assert.equal(fuzzy.from_reversible, true);
});

test('旧缓存强刷为异名印次时只清除异名别名', async t => {
  for (const historical of [['阳光戒'], []]) {
    const { store, client } = setup(t, url => url.pathname === '/cards/named' ? base : {
      data: [{ ...translated, oracle_id: base.oracle_id, lang: 'zhs', printed_name: '袖剑', flavor_name: 'Hidden Blade' }],
    });
    store.writeCard({ card: { id, en_name: base.name, zh_name: '袖剑' }, aliases: [...historical, '袖剑'] });
    assert.equal(store.aliases['袖剑'], base.name);
    await client.getCardDetails(base.name, { refresh: true });
    const dict = createApi({ store, vault: { dictionary: [{ en_name: base.name }] }, scryfall: client }).dictionary();
    const saved = store.readCard(base.name);
    assert.equal(saved.card.zh_name_is_flavor, true);
    assert.deepEqual(saved.aliases, historical);
    assert.equal(store.aliases['袖剑'], undefined);
    assert.deepEqual(dict.search('袖剑'), []);
    if (historical.length) {
      assert.equal(store.aliases['阳光戒'], base.name);
      assert.equal(dict.search('阳光戒')[0]?.en_name, base.name);
    }
  }
});

test('远端补全规范化重复面后保留独立正面牌', async t => {
  const raw = 'Front // Back // Front';
  const full = 'Front // Back';
  for (const [local, remote, expected] of [
    [['Front', raw], ['Front', raw], ['Front', full]],
    [['Front'], ['Front', raw], ['Front', full]],
    [['Front', raw], ['Front', full], ['Front', full]],
    [['Front', full], ['Front', full], [full]],
  ]) {
    const { client, store, calls } = setup(t, url => url.pathname === '/cards/autocomplete'
      ? { data: remote } : null);
    client.ensureCatalogNames = async () => [];
    const vault = { version: 1, dictionary: local.map(en_name => ({ en_name })) };
    const call = routes({ store, scryfall: client, vault });
    const { results } = await call('search', { q: 'Front' });
    assert.ok(calls.some(({ url }) => url.pathname === '/cards/autocomplete' && url.searchParams.get('q') === 'Front'));
    assert.deepEqual(results.map(r => r.en_name).sort(), expected);
    assert.ok(results.every(r => !('from_reversible' in r)));
  }
});
