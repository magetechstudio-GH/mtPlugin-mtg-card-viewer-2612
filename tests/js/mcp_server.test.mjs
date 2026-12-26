import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { readdirSync, existsSync,statSync,mkdirSync,mkdtempSync,writeFileSync,readFileSync,realpathSync,rmSync,symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openClient } from './stdio_client.mjs';
import { CacheStore } from '../../plugins/mtg-card-viewer/core/cache_store.mjs';

import { setTimeout as delay } from 'node:timers/promises';
import { recordWorkspaceBinding, resolveCachedWorkspace } from '../../plugins/mtg-card-viewer/server/session_mentions.mjs';
import { preferredPort, startHttp } from '../../plugins/mtg-card-viewer/server/http_server.mjs';

const id = '00000000-1234-5678-abcd-000000000001';
function fixture(t) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(),'wb-mcp-'))), repo = join(tmp,"测试 (O'Brien)");
  mkdirSync(repo); t.after(()=>rmSync(tmp,{recursive:true,force:true}));
  const project = createHash('sha256').update(repo).digest('hex').slice(0,12);
  const cache = join(tmp,'cache'), store = new CacheStore(join(cache,'shared-v3'));
  store.writeCatalog(['Sol Ring']);
  store.writeCard({savedAt:Date.now(),zh:{status:'found',source:'scryfall',checkedAt:Date.now()},aliases:['阳光戒'],images:{en:[],zh:[]},
    card:{id,en_name:'Sol Ring',zh_name:'阳光戒',faces:[{name:'Sol Ring',oracle_text:'Add {C}{C}.'}]}});
  const ruling = 'An English ruling.';
  store.writeRulings(id,[{published_at:'2025-01-01',comment:ruling,source:'wotc'}]);
  const translationKey = createHash('sha1').update(JSON.stringify({v:1,kind:'rulings',cardName:'Sol Ring',texts:[ruling]})).digest('hex');
  store.writeTranslation(translationKey,['中文裁定']);
  return {tmp,repo,project,env:{CODEBUDDY_PROJECT_DIR:'',CLAUDE_PROJECT_DIR:'',CODEBUDDY_SESSION_ID:'',CLAUDE_SESSION_ID:'',
    WORKBUDDY_MTG_CACHE_DIR:cache,MTG_TRANSLATE_API_KEY:'',OPENAI_API_KEY:'',MTG_TRANSLATE_OPENAI_API_KEY:'',GEMINI_API_KEY:'',GOOGLE_API_KEY:''}};
}
test('不同项目复用共享牌名，保留原会话且不迁移旧项目缓存', async t => {
  const { tmp, repo, project, env } = fixture(t);
  const cache = env.WORKBUDDY_MTG_CACHE_DIR;
  const legacy = new CacheStore(join(cache, project));
  legacy.writeCatalog(['Old']);
  const other = join(tmp, 'second');
  mkdirSync(other);
  const session = join(cache, project, 'sessions', 'same.json');
  mkdirSync(join(cache, project, 'sessions'));
  writeFileSync(session, JSON.stringify({ version: 1, cards: [], focus: { card: 'Old', seq: 1 } }));
  for (const dir of [repo, other]) {
    const client = openClient(t, { cwd: tmp, env: { ...env, CODEBUDDY_PROJECT_DIR: dir, CODEBUDDY_SESSION_ID: 'same' } });
    await client.init();
    const result = await client.call('mtg_record_mentions', { cards: ['阳光戒'] });
    assert.equal(result.card_links[0].en_name, 'Sol Ring');
    const state = JSON.parse(readFileSync(join(cache, result.project_id, 'sessions', 'same.json'), 'utf8'));
    assert.equal(state.cards[0].mentions, 1);
    assert.deepEqual(state.focus, dir === repo ? { card: 'Old', seq: 1, updatedAt: 0 } : { card: null, seq: 0, updatedAt: 0 });
    assert.deepEqual(state.deck_focus, { deck_id: '', seq: 0 });
    assert.deepEqual(state.binder_focus, { binder_id: '', seq: 0 });
    assert.equal(state.cleared, 0);
  }
  assert.deepEqual(legacy.readCatalog().names, ['Old']);
});

test('MCP 查牌与裁定保留输出字段并直接调用业务函数', async t => {
  const { tmp, repo, env } = fixture(t);
  const client = openClient(t, { cwd: tmp, env: { ...env, CODEBUDDY_PROJECT_DIR: repo } });
  await client.init();
  const lookup = await client.call('mtg_lookup_card', { card: 'Sol Ring' });
  const page = await (await fetch(lookup.viewer_url)).text();
  const headers = { 'X-Viewer-Token': page.match(/name="viewer-token" content="([^"]+)"/)[1] };
  const get = async path => (await fetch(lookup.base_url + '/api/' + path, { headers })).json();
  const detail = await get('card?name=Sol+Ring');
  const ruling = { published_at: '2025-01-01', comment: 'An English ruling.', source: 'wotc' };
  assert.equal(lookup.card.en_name, 'Sol Ring');
  assert.deepEqual(lookup.card, detail.card);
  assert.deepEqual(lookup.vault, detail.vault);
  assert.equal(lookup.rulings_count, 1);
  assert.deepEqual(lookup.latest_ruling, ruling);

  const result = await client.call('mtg_get_rulings', { card: 'Sol Ring' });
  const linkFields = ['base_url', 'project_id', 'panel_url', 'viewer_url', 'binders_url', 'decks_url', 'card_links'];
  const links = Object.fromEntries(linkFields.map(key => [key, lookup[key]]));
  const httpRulings = await get('rulings?id=' + id + '&name=Sol+Ring');
  assert.deepEqual(result, { ...links, ...httpRulings, rulings: [{
    ...ruling, ai_translated: true, comment_zh: '原文无中文，AI 翻译\n中文裁定',
  }] });
  assert.doesNotMatch(readFileSync(new URL('../../plugins/mtg-card-viewer/server/mcp_server.mjs', import.meta.url), 'utf8'), /routes\.get/);
});

test('WorkBuddy 环境自动绑定项目真实路径并按宿主会话保存提及', async t => {
  const {tmp, repo, env} = fixture(t);
  const workspace = join(tmp, 'workspace-link');
  symlinkSync(repo, workspace, 'dir');
  const client = openClient(t, {cwd: tmp, env: {
    ...env, CODEBUDDY_PROJECT_DIR: workspace, CLAUDE_PROJECT_DIR: tmp,
    CODEBUDDY_SESSION_ID: '  wb-session-42  ', CLAUDE_SESSION_ID: 'other-session',
  }});
  await client.init();
  assert.equal((await client.call('mtg_vault_status')).workspace_dir, repo);
  const result = await client.call('mtg_record_mentions', {cards: ['Sol Ring']});
  const expectedProject = createHash('sha256').update(realpathSync(workspace)).digest('hex').slice(0, 12);
  assert.equal(result.project_id, expectedProject);
  const file = join(env.WORKBUDDY_MTG_CACHE_DIR, expectedProject, 'sessions', 'wb-session-42.json');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).cards[0].en_name, 'Sol Ring');
});
test('真实 stdio 初始化、链接、建册与库存变化，原面板及项目保持有效', async t=>{
  const {tmp,repo,project,env} = fixture(t);
  const client = openClient(t,{cwd:tmp,env:{...env,WORKBUDDY_WORKSPACE_DIR:tmp},roots:[{uri:pathToFileURL(repo).href}]});
  assert.equal((await client.init()).protocolVersion,'2024-11-05');
  assert.deepEqual((await client.rpc('ping')).result,{});
  const {tools} = (await client.rpc('tools/list')).result;
  assert.equal(new Set(tools.map(t=>t.name)).size,10);
  assert.equal((await client.rpc('unknown')).error.code,-32601);
  assert.equal((await client.rpc('tools/call',{name:'mtg_lookup_card',arguments:{}})).error.code,-32602);
  client.send({method:'notifications/cancelled',params:{requestId:999}});
  const before = await client.call('mtg_vault_status');
  assert.equal(before.project_id,project); assert.equal(before.vault_initialized,false);
  assert.equal(before.workspace_dir,repo); assert.equal(before.workspace_confirmation_required,true);
  assert.equal(before.vault_mode,'uninitialized'); assert.equal(before.python_available,true);
  const page = await (await fetch(before.viewer_url)).text();
  const token = page.match(/name="viewer-token" content="([a-f0-9]{64})"/)[1];
  const api = async path=>(await fetch(before.base_url+'/api/'+path,{headers:{'X-Viewer-Token':token}})).json();
  assert.deepEqual(await api('decks'), {vault_initialized:false,decks:[]});
  assert.deepEqual(await api('deck?id=01'), {vault_initialized:false,deck:null,cards:[]});
  assert.equal((await client.call('mtg_list_decks')).decks_url,before.decks_url);
  const uninitializedHealth = await api('health');
  const open = await client.call('mtg_open_viewer',{card:'阳光戒',cards:['Sol Ring']});
  const panel = before.base_url + '/?project=' + project;
  assert.equal(open.viewer_url, panel);
  assert.equal(open.panel_url, panel);
  const solRingUrl = before.base_url + '/?card=Sol+Ring&project=' + project;
  const cardUrl = name => before.base_url + '/?' + new URLSearchParams({ card: name, project });
  const assertDirectLinks = links => {
    assert.ok(links.length > 0);
    for (const link of links) {
      assert.equal(link.url, cardUrl(link.en_name), link.en_name);
      assert.equal(link.direct_url, link.url, link.en_name);
      assert.notEqual(link.url, panel);
    }
  };
  assert.deepEqual(open.card_links, [{ en_name: 'Sol Ring', zh_name: '阳光戒', url: solRingUrl, direct_url: solRingUrl }]);
  assert.deepEqual((await api('conversation-cards')).focus, { card: 'Sol Ring', seq: 1 });
  assert.equal((await api('conversation-cards')).cards[0].mentions,1);
  const recorded = await client.call('mtg_record_mentions',{cards:['Sol Ring']});
  assert.equal(recorded.card_links[0].url, solRingUrl);
  assert.equal(recorded.card_links[0].direct_url, solRingUrl);
  assert.equal(recorded.panel_url, panel);
  assert.equal(recorded.viewer_url, panel);
  const batch = await client.call('mtg_open_viewer', { cards: ['Counterspell', 'Brainstorm'] });
  assertDirectLinks(batch.card_links);
  assert.deepEqual(batch.card_links.map(link => link.url), [
    before.base_url + '/?card=Counterspell&project=' + project,
    before.base_url + '/?card=Brainstorm&project=' + project,
  ]);
  assert.equal(new Set(batch.card_links.map(link => link.url)).size, 2);
  assert.equal(batch.panel_url, panel);
  assert.equal(batch.viewer_url, panel);
  assert.deepEqual((await api('conversation-cards')).focus, { card: 'Counterspell', seq: 2 });
  const tricky = await client.call('mtg_record_mentions', { cards: ['Jace, Vryn\'s Prodigy // Jace, Telepath Unbound', "Urza's Saga"] });
  assertDirectLinks(tricky.card_links);
  const trickyByName = Object.fromEntries(tricky.card_links.map(link => [link.en_name, link.url]));
  assert.equal(trickyByName["Jace, Vryn's Prodigy // Jace, Telepath Unbound"],
    before.base_url + '/?card=Jace%2C+Vryn%27s+Prodigy+%2F%2F+Jace%2C+Telepath+Unbound&project=' + project);
  assert.equal(trickyByName["Urza's Saga"], before.base_url + '/?card=Urza%27s+Saga&project=' + project);
  assert.deepEqual((await api('conversation-cards')).focus, { card: 'Counterspell', seq: 2 });
  const lookup = await client.call('mtg_lookup_card',{card:'Sol Ring'});
  assert.equal(lookup.panel_url, panel);
  assert.equal(lookup.viewer_url, panel);
  assertDirectLinks(lookup.card_links);
  assert.equal(lookup.card_links[0].url, solRingUrl);
  assert.deepEqual((await api('conversation-cards')).focus, { card: 'Sol Ring', seq: 3 });
  assert.equal(lookup.vault.vault_initialized,false);assert.equal(lookup.rulings_count,1);
  const rulings = await client.call('mtg_get_rulings',{card:'Sol Ring'});
  assert.equal(rulings.rulings[0].comment_zh,'原文无中文，AI 翻译\n中文裁定');
  assert.equal(rulings.panel_url, panel);
  assert.equal(rulings.viewer_url, panel);
  assertDirectLinks(rulings.card_links);
  assert.equal(rulings.card_links[0].url, solRingUrl);
  assert.equal((await api('conversation-cards')).cards[0].mentions,4);
  assert.deepEqual((await api('conversation-cards')).focus, { card: 'Sol Ring', seq: 4 });
  const pasted = await fetch(before.base_url+'/api/mentions/extract?project='+project,{
    method:'POST', headers:{'X-Viewer-Token':token,'Content-Type':'application/json'},
    body:JSON.stringify({text:'在这套牌里用阳光戒 (Sol Ring)。'}),
  });
  assert.equal(pasted.status,200);
  assert.equal((await pasted.json()).cards[0].en_name,'Sol Ring');
  assert.equal((await api('conversation-cards')).cards[0].mentions,5);
  const [cmd,...prefix] = before.write_command_prefix;
  function engine(args) {
    const result = execFileSync(cmd,[...prefix,...args,'--agent','WorkBuddy','--reason','离线测试','--json'],{encoding:'utf8'});
    assert.equal(JSON.parse(result).ok,true);
  }
  engine(['init']);
  const after = await client.call('mtg_vault_status');
  assert.equal(after.vault_schema_version, '6'); assert.equal(after.migration_required, false);
  assert.equal(after.project_id,before.project_id); assert.equal(after.viewer_url,before.viewer_url);
  assert.equal(after.workspace_dir,repo); assert.equal(after.workspace_confirmation_required,false);
  assert.equal(after.vault_initialized,true); assert.equal(after.vault_mode,'project');
  engine(['precon','add','Sol Ring','--source','测试预组','--bucket','神器与无色','--color-identity','C']);
  const stock = await api('stock?name=Sol+Ring');
  assert.equal(stock.vault_initialized,true); assert.equal(stock.found,true); assert.equal(stock.owned,false);
  const listFile = join(tmp, 'forest.txt');
  writeFileSync(listFile,'99 Forest\n1 Sol Ring\n');
  engine(['deck','import','01',listFile,'--owner','--default-source','unowned']);
  const {decks} = await client.call('mtg_list_decks');
  for (const [query, expected] of [['',400],['?id=a-b',400],['?id=missing',404]]) {
    const res = await fetch(before.base_url+'/api/deck'+query, {headers:{'X-Viewer-Token':token}});
    assert.equal(res.status,expected);
    if (expected===404) assert.equal((await res.json()).error_code,'DECK_NOT_FOUND');
  }
  assert.equal(decks[0].card_count,100);
  assert.deepEqual(decks[0].commanders,[{en_name:'Sol Ring',zh_name:''}]);
  const opened = await client.call('mtg_open_deck_viewer',{deck_id:'1',deck_ids:['01','1']});
  assert.equal(opened.deck_links.length,1);
  assert.equal(opened.deck_url,before.base_url+'/decks?deck=01&project='+project);
  for (const args of [{deck_ids:['01','missing']},{deck_id:'--json'}]) {
    const {result} = await client.rpc('tools/call',{name:'mtg_open_deck_viewer',arguments:args});
    assert.equal(result.isError,true);
  }
  engine(['deck','copy','01']);
  const list = await api('decks');
  const copy = list.decks.find(d => d.deck_id !== '01');
  const events = await fetch(before.base_url+'/api/events', {
    headers:{'X-Viewer-Token':token}, signal:AbortSignal.timeout(5000),
  });
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    const focused = await client.call('mtg_open_deck_viewer', {
      deck_id:copy.deck_id.toUpperCase(),deck_ids:[copy.deck_id,'1','01'],
    });
    assert.deepEqual(focused.deck_links.map(d=>d.deck_id),[copy.deck_id,'01']);
    assert.equal(new URL(focused.deck_url).searchParams.get('deck'),copy.deck_id);
    let event = '';
    while (event.split('\n\n').length < 3) {
      const part = await reader.read();
      assert.equal(part.done,false);
      event += part.value;
    }
    const [snapshot, focus] = event.split('\n\n');
    assert.match(snapshot, /^event: snapshot\ndata: /);
    assert.deepEqual(JSON.parse(snapshot.split('\ndata: ')[1]).deck_focus, { deck_id: '01', seq: 1 });
    assert.equal(focus,'event: deck_focus\ndata: '+JSON.stringify({deck_id:copy.deck_id,seq:2}));
  } finally { await reader.cancel(); }
  assert.equal((await api('deck?id='+copy.deck_id)).deck.author,'参考副本');
  assert.equal((await api('card?name=Sol+Ring')).vault.friend_deck_cards[0].deck_id,copy.deck_id);
  const inventory = await client.call('mtg_vault_search',{query:'Sol Ring',within_colors:'C'});
  assert.ok(!inventory.results.some(r => r.physical_status === 'unowned'));
  assert.ok(inventory.results.some(r => r.location === 'deck_cards' && r.deck_id === copy.deck_id));
  assert.match(inventory.results.find(r => r.location === 'precon_maybe_items').label,/可能存在.*测试预组/);
  engine(['deck','set-slot','01','Sol Ring','--status','genuine','--source','new']);
  const directory = await client.call('mtg_list_binders');
  assert.deepEqual(directory.deck_pool,{entry_count:1,total_qty:1,deck_count:1});
  const deckPool = await api('binder?id=decks');
  assert.equal(deckPool.deck_pool_revision,directory.deck_pool_revision);
  assert.deepEqual(deckPool.entries.map(e => [e.en_name,e.read_only,e.deck_id]),[['Sol Ring',true,'01']]);
  const deckPoolPage = await client.call('mtg_open_binder_viewer',{binder_id:'decks'});
  assert.equal(new URL(deckPoolPage.binder_url).searchParams.get('binder'),'decks');
  for (const health of [uninitializedHealth, await api('health')]) {
    assert.deepEqual(Object.keys(health).sort(),['ok','project_id','vault_initialized','vault_mode','catalog_count','vault_dict_count','translator_configured','translator_provider'].sort());
    assert.equal(JSON.stringify(health).includes(tmp),false);
  }
});
test('无工作区时返回参数错误，同一进程可用有效 repo_dir 重试并启动面板', async t => {
  const {repo, tmp, env, project} = fixture(t);
  const client = openClient(t, {cwd: repo, env});
  assert.equal((await client.init('unknown')).protocolVersion, '2025-03-26');
  for (const args of [{}, {repo_dir: 'relative'}, {repo_dir: join(tmp, 'absent')}]) {
    const {error} = await client.rpc('tools/call', {name: 'mtg_vault_status', arguments: args});
    assert.equal(error.code, -32602);
    assert.match(error.message, /必须先设定一个工作区\/项目目录并与用户确认.*存在的项目绝对目录 repo_dir/);
  }
  const status = await client.call('mtg_vault_status', {repo_dir: repo});
  assert.equal(status.workspace_dir, repo);
  assert.equal(status.project_id, project);
  assert.equal(status.vault_mode, 'uninitialized');
  assert.equal((await client.call('mtg_open_viewer')).panel_url, status.panel_url);
  assert.equal((await fetch(status.panel_url)).status, 200);
});

test('MCP 与面板 API 对 SCHEMA_COLLISION 库透传错误码且不修改磁盘数据库', async t => {
  const {tmp, repo, env} = fixture(t);
  const client = openClient(t, {cwd: tmp, env, roots: [{uri: pathToFileURL(repo).href}]});
  await client.init();
  const initial = await client.call('mtg_vault_status');
  const [cmd, ...prefix] = initial.write_command_prefix;
  const initOut = execFileSync(cmd, [...prefix, 'init', '--agent', 'WorkBuddy', '--reason', '离线测试', '--json'], {encoding: 'utf8'});
  assert.equal(JSON.parse(initOut).ok, true);

  const dbPath = join(repo, '.mtg-vault/vault.sqlite3');
  const fixtureDir = fileURLToPath(new URL('../engine/', import.meta.url));
  execFileSync(cmd, ['-B', '-c', [
    'import sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[2])',
    'from test_card_vault import seed_v3_vault',
    'seed_v3_vault(Path(sys.argv[1]))',
  ].join('; '), dbPath, fixtureDir]);
  const legacy = await client.call('mtg_vault_status');
  assert.equal(legacy.vault_schema_version, '3');
  assert.equal(legacy.migration_required, true);
  assert.match(legacy.guidance, /schema migrate --dry-run.*schema migrate --apply/);

  execFileSync(cmd, ['-c', [
    'import sqlite3, sys',
    'c = sqlite3.connect(sys.argv[1])',
    'c.execute("CREATE TABLE card_printings (id INTEGER PRIMARY KEY, en_name TEXT NOT NULL)")',
    'c.execute("PRAGMA journal_mode=DELETE")',
    'c.commit()',
    'c.close()',
  ].join('; '), dbPath]);
  const bytesBefore = readFileSync(dbPath);

  const status = await client.call('mtg_vault_status');
  assert.equal(status.vault_initialized, true);
  assert.equal(status.vault_error_code, 'SCHEMA_COLLISION');
  assert.match(status.vault_error, /SCHEMA_COLLISION/);
  assert.match(status.guidance, /SCHEMA_COLLISION/);

  const lookup = await client.call('mtg_lookup_card', {card: 'Sol Ring'});
  assert.equal(lookup.vault_error_code, 'SCHEMA_COLLISION');
  assert.equal(lookup.vault.error_code, 'SCHEMA_COLLISION');
  assert.match(lookup.vault.error, /SCHEMA_COLLISION/);

  for (const name of ['mtg_list_decks','mtg_open_deck_viewer']) {
    const {result} = await client.rpc('tools/call',{name,arguments:{}});
    assert.equal(result.isError,true);
    assert.match(result.content[0].text,/SCHEMA_COLLISION/);
  }
  const searchRes = await client.rpc('tools/call', {name: 'mtg_vault_search', arguments: {query: 'Sol Ring'}});
  assert.equal(searchRes.result.isError, true);
  assert.match(searchRes.result.content[0].text, /SCHEMA_COLLISION/);

  const page = await (await fetch(status.viewer_url)).text();
  const token = page.match(/name="viewer-token" content="([a-f0-9]{64})"/)[1];
  const stock = await (await fetch(status.base_url + '/api/stock?name=Sol+Ring', {headers: {'X-Viewer-Token': token}})).json();
  assert.equal(stock.error_code, 'SCHEMA_COLLISION');
  assert.match(stock.error, /SCHEMA_COLLISION/);

  for (const path of ['/api/decks','/api/deck?id=01']) {
    const res = await fetch(status.base_url + path, {headers: {'X-Viewer-Token': token}});
    assert.equal(res.status,503);
    assert.equal((await res.json()).error_code,'SCHEMA_COLLISION');
  }
  assert.deepEqual(readFileSync(dbPath), bytesBefore);

  execFileSync(cmd, ['-B', '-c', [
    'import sqlite3, sys',
    'sys.path.insert(0, sys.argv[2])',
    'from test_project_mode import LOCAL_DDL',
    'c = sqlite3.connect(sys.argv[1])',
    'c.execute("DROP TABLE card_printings")',
    'c.executescript(LOCAL_DDL)',
    'c.execute("UPDATE meta SET value=? WHERE key=?", ("3-local", "schema_version"))',
    'c.commit()',
    'c.close()',
  ].join('; '), dbPath, fixtureDir]);
  const local = await client.call('mtg_vault_status');
  assert.equal(local.vault_schema_version, '3-local');
  assert.equal(local.migration_required, true);
  assert.match(local.guidance, /schema migrate --dry-run.*schema migrate --apply/);
});

test('v4 撞号库在 MCP 状态查询中保留错误且不改变库内容', async t => {
  const {tmp, repo, env} = fixture(t);
  const client = openClient(t, {cwd:tmp,env,roots:[{uri:pathToFileURL(repo).href}]});
  await client.init();
  const {write_command_prefix:[cmd,...prefix]} = await client.call('mtg_vault_status');
  execFileSync(cmd,[...prefix,'init','--agent','WorkBuddy','--reason','离线测试','--json']);
  const dbPath = join(repo,'.mtg-vault/vault.sqlite3');
  const original = readFileSync(dbPath);
  const oldSlotDDL = execFileSync(cmd, ['-c',
    `import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute("SELECT sql FROM sqlite_master WHERE name='deck_cards'").fetchone()[0])`,
    dbPath], {encoding:'utf8'}).replace("'unowned', ", '');
  for (const sql of ['DROP TABLE deck_cards; ' + oldSlotDDL, 'CREATE TABLE extra(x)', 'DROP TABLE item_printings', 'ALTER TABLE cards ADD COLUMN extra',
    'ALTER TABLE card_printings DROP COLUMN rarity', "DELETE FROM meta WHERE key='schema_family'",
    "UPDATE meta SET value='other' WHERE key='schema_family'"]) {
    writeFileSync(dbPath, original);
    execFileSync(cmd, ['-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.executescript(sys.argv[2]); c.commit(); c.close()', dbPath, sql]);
    const before = readFileSync(dbPath);
    assert.equal((await client.call('mtg_vault_status')).vault_error_code, 'SCHEMA_COLLISION', sql);
    assert.deepEqual(readFileSync(dbPath), before);
  }
});

test('临时 v5 项目的真实牌册保存、聚焦与版本冲突', async t => {
  const { tmp, repo, project, env } = fixture(t);
  const client = openClient(t, { cwd: tmp, env, roots: [{ uri: pathToFileURL(repo).href }] });
  await client.init();
  const before = await client.call('mtg_vault_status');
  const [cmd, ...prefix] = before.write_command_prefix;
  execFileSync(cmd, [...prefix, 'init', '--agent', 'WorkBuddy', '--reason', '离线测试', '--json']);
  const page = await (await fetch(before.binders_url)).text();
  const token = page.match(/name="viewer-token" content="([a-f0-9]{64})"/)[1];
  const api = async path => (await fetch(before.base_url + '/api/' + path, { headers: { 'X-Viewer-Token': token } })).json();
  const binderList = await client.call('mtg_list_binders');
  assert.equal(binderList.binders_url, before.base_url + '/binders?project=' + project);
  const changes = { expected_revision: binderList.state_revision, operations: [
    { op: 'create_binder', tmp_id: 'tmp_bd_test', name: '测试册' },
    { op: 'add_entry', binder_id: 'tmp_bd_test', page: 1, pocket: 3, en_name: '阳光戒', qty: 2 },
  ] };
  const apply = async payload => fetch(before.base_url + '/api/binders/apply', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Viewer-Token': token }, body: JSON.stringify(payload) });
  assert.equal((await (await apply({ ...changes, dry_run: true })).json()).dry_run, true);
  assert.deepEqual((await client.call('mtg_list_binders')).binders, []);
  const saved = await (await apply(changes)).json();
  assert.ok(saved.binder_id_map, JSON.stringify(saved));
  const binderId = saved.binder_id_map.tmp_bd_test;
  assert.equal((await api('binders')).state_revision, saved.state_revision);
  const binder = await api('binder?id=' + binderId);
  assert.equal(binder.entries[0].qty, 2);
  assert.equal(binder.entries[0].en_name, 'Sol Ring');
  assert.equal((await api('stock?name=Sol+Ring')).binder_entries[0].pocket, 3);
  const openedBinder = await client.call('mtg_open_binder_viewer', { binder_id: binderId });
  assert.equal(new URL(openedBinder.binder_url).searchParams.get('binder'), binderId);
  for (const binder_id of ['../', 'bd_ff']) {
    const result = await client.rpc('tools/call', { name: 'mtg_open_binder_viewer', arguments: { binder_id } });
    assert.equal(result.result.isError, true);
  }
  assert.equal((await apply(changes)).status, 409);
  const cleanup = await apply({ expected_revision: saved.state_revision, operations: [
    { op: 'delete_entry', entry_id: binder.entries[0].entry_id }, { op: 'delete_binder', binder_id: binderId },
  ] });
  assert.equal(cleanup.status, 200);
});

function lifecycle(env) {
  const file = join(env.WORKBUDDY_MTG_CACHE_DIR, 'mcp-lifecycle.log');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
}
async function logged(env, event, match = () => true) {
  for (let i = 0; i < 200; i++) {
    const row = lifecycle(env).find(row => row.event === event && match(row));
    if (row) return row;
    await delay(15);
  }
  assert.fail('未收到事件 ' + event);
}
const tokenFrom = async url => (await (await fetch(url)).text()).match(/name="viewer-token" content="([^"]+)"/)[1];

test('预热直接提供健康检查和事件流，首批 HTTP 读共享一次真实字典刷新', async t => {
  const { env, tmp, repo, project } = fixture(t);
  const cli = fileURLToPath(new URL('../../plugins/mtg-card-viewer/engine/mtg_cards.py', import.meta.url));
  for (const args of [['init'], ['precon', 'add', 'Fixture Relic', '--source', '测试预组', '--bucket', '神器与无色', '--color-identity', 'C']]) {
    execFileSync('python3', ['-B', cli, '--repo-dir', repo, ...args, '--agent', 'test', '--reason', '测试', '--json']);
  }
  const blocker = await startHttp({projectId:project,api:{}});
  t.after(() => blocker.server.close());
  const trace = join(tmp, 'engine-calls');
  const client = openClient(t, {cwd:tmp, env:{...env, WORKBUDDY_WORKSPACE_DIR:repo}, preload:`
    import { ChildProcess } from 'node:child_process';
    import { appendFileSync } from 'node:fs';
    const spawn = ChildProcess.prototype.spawn;
    ChildProcess.prototype.spawn = function(options) {
      appendFileSync(${JSON.stringify(trace)}, JSON.stringify(options.args) + '\\n');
      return spawn.call(this, options);
    };
  `});
  await client.init();
  const listening = await logged(env, 'http_listening');
  const url = 'http://127.0.0.1:' + listening.port;
  const headers = {'X-Viewer-Token':await tokenFrom(url)};
  const get = async path => {
    const response = await fetch(url + '/api/' + path, {headers});
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await get('health')).vault_dict_count, 0);
  const events = await fetch(url + '/api/events', {headers});
  await events.body.cancel();
  assert.equal(existsSync(trace), false);
  const results = await Promise.all([get('search?q=Fixture'), get('search?q=Fixture'), get('conversation-cards')]);
  assert.equal(results[0].results[0].en_name, 'Fixture Relic');
  assert.deepEqual(results[0], results[1]);
  assert.equal((await get('health')).vault_dict_count, 1);
  const status = await client.call('mtg_vault_status');
  await client.call('mtg_list_decks');
  await get('stock?name=Fixture+Relic');
  await get('stock?name=Fixture+Relic');
  const commands = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(commands.filter(args => args.includes('snapshot')).length, 1);
  assert.equal(commands.filter(args => args.includes('inventory') || args.includes('deck')).length, 0);
  assert.equal(commands.filter(args => args.includes('lookup')).length, 1);
  assert.equal(status.preferred_port, preferredPort(project));
  assert.equal(status.port_fallback, true);
  assert.equal(status.base_url, url);
  assert.match(status.guidance, /项目牌册就绪/);
  assert.match(status.guidance, /首选端口|端口已占用/);
});

test('预热无工作区时两个并发工具调用只创建一次显式会话', async t => {
  const {repo, tmp, env} = fixture(t);
  let listings = 0;
  const client = openClient(t, {cwd:tmp, env, roots:() => { listings++; return []; }});
  await client.init();
  const replies = await Promise.all([1, 2].map(() => client.call('mtg_open_viewer', {repo_dir:repo})));
  assert.equal(listings, 2);
  assert.equal(replies[0].viewer_url, replies[1].viewer_url);
  assert.equal(lifecycle(env).filter(row => row.event === 'http_listening').length, 1);
  assert.equal((await logged(env, 'warm_bind_skipped')).reason, 'no_workspace');
});

test('首次预热与再次监听都失败后，工具无需重传目录即可重试', async t => {
  const {repo, tmp, env} = fixture(t);
  let listings = 0;
  const client = openClient(t, {cwd:tmp, env, roots:() => ++listings === 1 ? [{uri:pathToFileURL(repo).href}] : [],
    preload:`import { Server } from 'node:http';
      const listen = Server.prototype.listen;
      let failures = 2;
      Server.prototype.listen = function(...args) {
        if (failures-- <= 0) return listen.apply(this, args);
        queueMicrotask(() => this.emit('error', Object.assign(Error('private detail'), {code:'EACCES'})));
        return this;
      };`});
  await client.init();
  assert.equal((await logged(env, 'warm_bind_failed')).error_code, 'EACCES');
  const failed = await client.rpc('tools/call',{name:'mtg_open_viewer',arguments:{}});
  assert.equal(failed.result.isError, true);
  const replies = await Promise.all([client.call('mtg_open_viewer'),client.call('mtg_open_viewer')]);
  assert.equal(replies[0].base_url, replies[1].base_url);
  assert.equal(listings, 1);
  assert.equal(lifecycle(env).filter(row => row.event === 'http_error').length, 2);
  assert.equal(lifecycle(env).filter(row => row.event === 'http_listening').length, 1);
});

test('意外关闭后进程内重绑保留写入令牌、提及和 Scryfall 限流窗口', async t => {
  const {repo, tmp, env} = fixture(t);
  const client = openClient(t, {cwd:tmp, env, preload:`
    import { Server } from 'node:http';
    const listen = Server.prototype.listen;
    let closed = false, requests = 0;
    globalThis.fetch = async () => ++requests === 1
      ? new Response('', {status:429, headers:{'retry-after':'60'}})
      : Response.json({data:[]});
    Server.prototype.listen = function(...args) {
      this.on('request', (req, res) => {
        if (closed || !req.url.startsWith('/api/rulings')) return;
        closed = true;
        this.emit('error', Object.assign(Error('private socket detail'), {code:'ECONNRESET'}));
        res.once('finish', () => this.close());
      });
      return listen.apply(this, args);
    };`});
  await client.init();
  const original = await client.call('mtg_open_viewer', {repo_dir:repo, card:'Sol Ring'});
  const token = await tokenFrom(original.viewer_url);
  const get = async (base, path) => (await fetch(base + '/api/' + path, {headers:{'X-Viewer-Token':token}})).json();
  const route = 'rulings?id=00000000-1234-5678-abcd-000000000099';
  assert.match((await get(original.base_url, route)).error, /429/);
  await logged(env, 'http_closed_unexpected');
  const socketError = await logged(env, 'http_error');
  assert.equal(socketError.error_name, 'Error');
  assert.equal(socketError.error_code, 'ECONNRESET');
  assert.equal(JSON.stringify(socketError).includes('private'), false);
  const calls = await Promise.all([client.call('mtg_open_viewer'), client.call('mtg_open_viewer')]);
  assert.equal(calls[0].base_url, calls[1].base_url);
  assert.equal(await tokenFrom(calls[0].viewer_url), token);
  assert.match((await get(calls[0].base_url, route)).error, /429/);
  assert.equal((await get(calls[0].base_url, 'conversation-cards')).cards[0].en_name, 'Sol Ring');
  assert.equal(lifecycle(env).filter(row => row.event === 'rebind_start').length, 1);
});

for (const [trigger, code, event] of [
  ['stdin', 0, 'stdin_close'], ['SIGINT', 130, 'signal'], ['SIGTERM', 143, 'signal'],
  ['throw', 1, 'uncaught_exception'], ['reject', 1, 'unhandled_rejection'],
]) test('生命周期日志权限、轮转、脱敏与退出码 · ' + trigger, async t => {
  const {repo, tmp, env} = fixture(t);
  const file = join(env.WORKBUDDY_MTG_CACHE_DIR, 'mcp-lifecycle.log');
  writeFileSync(file, ' '.repeat(256 * 1024), {mode:0o644});
  const client = openClient(t, {cwd:tmp, env:{...env,WORKBUDDY_WORKSPACE_DIR:repo}, expectedExit:code, preload:`
    process.stdin.on('data', chunk => {
      if (!chunk.toString().includes('fixture-fault')) return;
      const fields = ${JSON.stringify(trigger)} === 'throw'
        ? {name:'abcdef01'.repeat(8), code:'ABCDEF01'.repeat(8)} : {name:'private/path', code:'private code'};
      const error = Object.assign(Error('private detail'), fields);
      if (${JSON.stringify(trigger)} === 'reject') Promise.reject(error);
      else setImmediate(() => { throw error; });
    });
    // Wait for the MCP reader to resume stdin before reading initialize.
    process.stdin.pause();`});
  await client.init();
  const listening = await logged(env, 'http_listening');
  const base = 'http://127.0.0.1:' + listening.port;
  const token = await tokenFrom(base);
  const events = trigger === 'stdin' ? await fetch(base + '/api/events', { headers: { 'X-Viewer-Token': token } }) : null;
  if (events) {
    const idle = await fetch(base);
    assert.equal(idle.headers.get('connection'), 'keep-alive');
    await idle.text();
  }
  const start = performance.now();
  if (trigger === 'stdin') client.proc.stdin.end();
  else if (event === 'signal') client.proc.kill(trigger);
  else client.send({method:'fixture-fault'});
  assert.deepEqual(await client.exit, [code, null]);
  if (events || event === 'signal') assert.ok(performance.now() - start < 250);
  if (events) assert.match(await events.text(), /^event: snapshot/);
  for (const path of [file, file + '.1']) {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.ok(statSync(path).size <= 256 * 1024);
  }
  const rows = lifecycle(env);
  assert.deepEqual(rows.map(row => row.event), ['start', 'initialize', 'http_listening', event, 'exit']);
  assert.equal(rows.at(-1).code, code);
  if (event === 'signal') assert.equal(rows.at(-2).signal, trigger);
  if (trigger === 'throw' || trigger === 'reject') {
    assert.ok(!Object.hasOwn(rows.at(-2), 'error_name'));
    assert.ok(!Object.hasOwn(rows.at(-2), 'error_code'));
  }
  const keys = new Set(['ts','pid','event','project_id','port','preferred_port','port_fallback','source','reason','detail','signal','code','error_name','error_code']);
  for (const row of rows) assert.ok(Object.keys(row).every(k => keys.has(k)));
  const raw = readFileSync(file, 'utf8');
  for (const secret of [token, tmp, repo, 'private', 'token', 'abcdef01'.repeat(8), 'ABCDEF01'.repeat(8)]) {
    assert.equal(raw.includes(secret), false);
  }
});

test('stdio 主动重复关闭只取消一次在途调用并结算所有反向请求', { timeout: 4000 }, async t => {
  const { tmp, env } = fixture(t);
  const entry = join(tmp, 'transport.mjs');
  const module = new URL('../../plugins/mtg-card-viewer/server/mcp_transport.mjs', import.meta.url);
  writeFileSync(entry, `
    import assert from 'node:assert/strict';
    import { connectStdio } from '${module.href}';
    const transport = connectStdio(async (method, params, { signal }) => {
      const pending = [transport.request('roots/list', {}), transport.request('roots/list', {})];
      let aborted = 0;
      signal.addEventListener('abort', () => aborted++);
      transport.close();
      transport.close();
      assert.equal(aborted, 1);
      for (const request of pending) await assert.rejects(request, { message: '服务正在关闭' });
      process.exitCode = 0;
    }, () => assert.fail('主动关闭不应触发 stdin_close'));
    process.exitCode = 1;
  `);
  let requests = 0;
  const client = openClient(t, { cwd: tmp, env, entry: pathToFileURL(entry), roots() { requests++; } });
  client.send({ id: 1, method: 'test' });
  assert.deepEqual(await once(client.proc, 'close'), [0, null]);
  assert.equal(requests, 2);
});

const rootsChanged = { method: 'notifications/roots/list_changed' };
for (const detail of ['no_roots_or_env', 'roots_empty', 'roots_failed']) {
  test('工作区变化后自动预热且不切换已绑定项目 · ' + detail, async t => {
    const { tmp, repo, env, project } = fixture(t);
    let requests = 0, changed = false;
    const client = openClient(t, { cwd: repo, env: { ...env, WORKBUDDY_WORKSPACE_DIR: join(tmp, 'invalid') },
      roots(id) {
        requests++;
        if (changed) return [{ uri: pathToFileURL(requests > 2 ? tmp : repo).href }];
        if (detail === 'roots_empty') return [];
        client.send({ id, error: { code: -32603, message: 'private ' + repo } });
      } });
    if (detail === 'no_roots_or_env') {
      await client.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
      client.send({ method: 'notifications/initialized' });
    } else await client.init();
    const skipped = await logged(env, 'warm_bind_skipped');
    assert.equal(skipped.reason, 'no_workspace');
    assert.equal(skipped.detail, detail);
    assert.equal(requests, detail === 'no_roots_or_env' ? 0 : 1);
    assert.equal(lifecycle(env).some(row => row.event === 'http_listening'), false);
    changed = true;
    client.send(rootsChanged);
    const listening = await logged(env, 'http_listening');
    assert.equal(listening.source, 'roots');
    assert.equal(listening.project_id, project);
    const count = requests;
    client.send(rootsChanged);
    assert.equal((await client.call('mtg_open_viewer')).project_id, project);
    assert.equal(requests, count);
    const rows = lifecycle(env);
    assert.equal(rows.filter(row => row.event === 'http_listening').length, 1);
    assert.ok(!JSON.stringify(rows).includes(tmp));
    assert.ok(!JSON.stringify(rows).includes('private'));
  });
}

for (const during of ['预热', '工具调用']) {
  test(during + '等待 roots 时合并变更通知，失败后自动补预热', { timeout: 5000 }, async t => {
    const { tmp, repo, env, project } = fixture(t);
    let count = 0;
    const client = openClient(t, { cwd: tmp, env, roots() {
      count++;
      if (during === '工具调用' && count === 1) return [];
      if (count === (during === '预热' ? 1 : 2)) {
        client.send(rootsChanged);
        client.send(rootsChanged);
        return [];
      }
      return [{ uri: pathToFileURL(repo).href }];
    } });
    await client.init();
    if (during === '工具调用') {
      await logged(env, 'warm_bind_skipped');
      const response = await client.rpc('tools/call', { name: 'mtg_vault_status', arguments: {} });
      assert.equal(response.error.code, -32602);
    }
    assert.equal((await logged(env, 'http_listening')).project_id, project);
    assert.equal(count, during === '预热' ? 2 : 3);
  });
}

test('roots/list 尚未回复，SIGTERM 不等请求超时或 stdin 关闭', { timeout: 4000 }, async t => {
  const { tmp, env } = fixture(t);
  let requested;
  const pending = new Promise(resolve => { requested = resolve; });
  const client = openClient(t, { cwd: tmp, env, expectedExit: 143, roots(id) { requested(id); } });
  await client.init();
  await pending;
  const start = performance.now();
  client.proc.kill('SIGTERM');
  assert.deepEqual(await client.exit, [143, null]);
  assert.ok(performance.now() - start < 250);
  assert.deepEqual(lifecycle(env).map(row => row.event), ['start', 'initialize', 'signal', 'exit']);
});

async function waitForFile(file, nonEmpty = false) {
  for (let i = 0; i < 300; i++) {
    if (existsSync(file) && (!nonEmpty || statSync(file).size > 0)) return;
    await delay(10);
  }
  assert.fail('未收到测试标记 ' + file);
}

test('端口退避中关闭 stdin，取消监听且不误报预热或 HTTP 故障', async t => {
  const { tmp, repo, env, project } = fixture(t);
  const blocker = await startHttp({ projectId: project, api: {} });
  t.after(() => blocker.server.close());
  const trace = join(tmp, 'attempts');
  const client = openClient(t, { cwd: tmp, env: { ...env, WORKBUDDY_WORKSPACE_DIR: repo }, preload:`
    import { Server } from 'node:http';
    import { appendFileSync } from 'node:fs';
    const listen = Server.prototype.listen;
    Server.prototype.listen = function(port, ...args) {
      this.once('error', () => appendFileSync(${JSON.stringify(trace)}, port + ' '));
      return listen.call(this, port, ...args);
    };` });
  await client.init();
  await waitForFile(trace, true);
  const start = performance.now();
  client.proc.stdin.end();
  assert.deepEqual(await client.exit, [0, null]);
  assert.ok(performance.now() - start < 250);
  assert.ok(readFileSync(trace, 'utf8').trim().split(' ').every(port => Number(port) === blocker.port));
  assert.deepEqual(lifecycle(env).map(row => row.event), ['start', 'initialize', 'stdin_close', 'exit']);
});

for (const [trigger, mode] of [
  ['stdin', '慢写入'], ['SIGTERM', '慢写入'], ['stdin', '504'], ['SIGTERM', '504'], ['stdin', '客户端提前断开'], ['stdin', '待命切换'], ['stdin', '连续切换'],
]) test(trigger + ' 立即释放端口并等待牌册写入落盘 · ' + mode, { timeout: 12000 }, async t => {
  const { tmp, repo, env } = fixture(t);
  const code = trigger === 'stdin' ? 0 : 143;
  const timeout = mode === '504';
  const switching = mode === '待命切换' || mode === '连续切换';
  let roots = [];
  const started = join(tmp, 'started'), release = join(tmp, 'release'), finished = join(tmp, 'finished');
  // 正常请求停在入队之前。超时用例则让真实 Python 子进程在引擎执行前等待。
  const vaultModule = new URL('../../plugins/mtg-card-viewer/core/vault_client.mjs', import.meta.url);
  const stopped = join(tmp, 'stopped');
  // SSE 先于监听句柄关闭，不能把收到 EOF 当成可重新绑定的同步点。
  const observeClose = `
    import { Server } from 'node:http';
    import { readdirSync, existsSync, writeFileSync } from 'node:fs';
    const close = Server.prototype.close;
    Server.prototype.close = function(...args) {
      const result = close.apply(this, args);
      if (!this.listening) writeFileSync(${JSON.stringify(stopped)}, '');
      return result;
    };`;
  const preload = timeout ? observeClose : observeClose + `
    import { VaultClient } from '${vaultModule.href}';
    import { setTimeout as delay } from 'node:timers/promises';
    const apply = VaultClient.prototype.applyBinderChanges;
    VaultClient.prototype.applyBinderChanges = async function(...args) {
      writeFileSync(${JSON.stringify(started)}, '');
      for (let i = 0; i < 500 && !existsSync(${JSON.stringify(release)}); i++) await delay(10);
      return apply.apply(this, args);
    };`;
  if (timeout) writeFileSync(join(tmp, 'sitecustomize.py'), `
import atexit, pathlib, sys, time
if 'binder' in sys.argv and 'apply' in sys.argv:
    base = pathlib.Path(__file__).parent
    (base / 'started').touch()
    atexit.register((base / 'finished').touch)
    for _ in range(500):
        if (base / 'release').exists():
            break
        time.sleep(0.01)
`);
  let client = openClient(t, { cwd: tmp, expectedExit: code, preload: switching ? '' : preload,
    env: { ...env, WORKBUDDY_WORKSPACE_DIR: repo,
    PYTHONPATH: tmp, MTG_VAULT_WRITE_TIMEOUT_MS: timeout ? '60' : '60000' } });
  await client.init();
  const status = await client.call('mtg_vault_status');
  const [cmd, ...prefix] = status.write_command_prefix;
  const engine = (...args) => JSON.parse(execFileSync(cmd, [...prefix, ...args, '--json'], { encoding: 'utf8' }));
  assert.equal(engine('init', '--agent', 'test', '--reason', '关停测试').ok, true);
  const { state_revision } = await client.call('mtg_list_binders');
  if (switching) {
    await stopClient(client);
    client = openClient(t, { cwd: tmp, env, preload, roots: mode === '连续切换' ? () => roots : undefined });
    await client.init();
    await logged(env, 'http_listening', row => row.pid === client.proc.pid && row.source === 'cache');
  }
  const headers = { 'X-Viewer-Token': await tokenFrom(status.binders_url) };
  const events = await fetch(status.base_url + '/api/events', { headers });
  const controller = new AbortController();
  const response = fetch(status.base_url + '/api/binders/apply', {
    method: 'POST', signal: controller.signal, headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expected_revision: state_revision,
      operations: [{ op: 'create_binder', tmp_id: 'tmp_bd_test', name: '关停测试册' }] }),
  });
  await waitForFile(started);
  if (timeout) {
    const receipt = await response;
    assert.equal(receipt.status, 504);
    assert.equal((await receipt.json()).error_code, 'VAULT_WRITE_TIMEOUT');
    assert.equal(existsSync(finished), false);
  } else if (mode === '客户端提前断开') {
    controller.abort();
    await assert.rejects(response, { name: 'AbortError' });
  }
  if (mode === '连续切换') {
    const latest = join(tmp, 'latest');
    mkdirSync(latest);
    roots = [{ uri: pathToFileURL(tmp).href }];
    client.send(rootsChanged);
    await waitForFile(stopped);
    roots = [{ uri: pathToFileURL(latest).href }];
    client.send(rootsChanged);
    await client.rpc('ping');
    writeFileSync(release, '');
    assert.equal((await response).status, 200);
    assert.equal((await client.call('mtg_vault_status')).workspace_dir, latest);
    assert.equal((await statusRpc(client, { repo_dir: tmp })).error.code, -32602);
    await stopClient(client);
    assert.deepEqual(engine('binder', 'list').data.binders.map(row => row.name), ['关停测试册']);
    return;
  }
  if (mode === '待命切换') {
    client.send({ id: 'switch', method: 'tools/call', params: { name: 'mtg_vault_status', arguments: { repo_dir: tmp } } });
    await waitForFile(stopped);
  }
  const start = performance.now();
  if (trigger === 'stdin') client.proc.stdin.end();
  else client.proc.kill(trigger);
  assert.match(await events.text(), /^event: snapshot/);
  await waitForFile(stopped);
  const replacement = createServer();
  t.after(() => replacement.close());
  replacement.listen(Number(new URL(status.base_url).port), '127.0.0.1');
  await once(replacement, 'listening');
  assert.ok(performance.now() - start < 300);
  await delay(trigger === 'stdin' ? 600 : 1100);
  assert.equal(client.proc.exitCode, null);
  writeFileSync(release, '');
  if (mode === '慢写入' || mode === '待命切换') {
    const receipt = await response;
    assert.equal(receipt.status, 200);
    assert.ok((await receipt.json()).binder_id_map.tmp_bd_test);
  }
  assert.deepEqual(await client.exit, [code, null]);
  if (timeout) assert.ok(existsSync(finished));
  assert.deepEqual(engine('binder', 'list').data.binders.map(row => row.name), ['关停测试册']);
  assert.equal(lifecycle(env).filter(row => row.pid === client.proc.pid && row.event === 'stdin_close').length, trigger === 'stdin' ? 1 : 0);
});

const engineCli = fileURLToPath(new URL('../../plugins/mtg-card-viewer/engine/mtg_cards.py', import.meta.url));

function initVault(repo) {
  const engine = (...args) => {
    const report = JSON.parse(execFileSync('python3', ['-B', engineCli, '--repo-dir', repo, ...args,
      '--agent', 'test', '--reason', '插件面板并发测试', '--json'], { encoding: 'utf8' }));
    assert.equal(report.ok, true);
    return report.data;
  };
  engine('init');
  return engine;
}

async function openPanel(t, { tmp, env, repo, project }) {
  const client = openClient(t, { cwd: tmp, env: { ...env, WORKBUDDY_WORKSPACE_DIR: repo } });
  await client.init();
  const status = await client.call('mtg_open_viewer');
  assert.equal(status.project_id, project);
  const url = new URL(status.base_url);
  const token = await tokenFrom(url);
  const headers = { 'X-Viewer-Token': token, 'Content-Type': 'application/json', Origin: url.origin };
  const get = path => fetch(new URL(path, url), { headers });
  const post = (path, payload) => fetch(new URL(path, url), { method: 'POST', headers, body: JSON.stringify(payload) });
  const read = async path => {
    const response = await get(path);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  return { post, read, apply: payload => post('/api/binders/apply', payload) };
}

const createBinder = (expected_revision, name) => ({ expected_revision,
  operations: [{ op: 'create_binder', tmp_id: 'tmp_bd_test', name }] });

function checkDeckAudit(engine) {
  const rows = engine('history').filter(row => row.command === 'deck apply');
  assert.equal(new Set(rows.map(row => row.tx_id)).size, 1);
  assert.ok(rows.some(row => row.entity_type === 'deck_cards'));
  for (const row of rows) {
    assert.equal(row.agent, 'decks-ui');
    assert.equal(row.reason, '套牌页面保存修改');
  }
}

function importTestDeck(f, engine) {
  const list = join(f.tmp, 'deck.txt');
  writeFileSync(list, '99 Forest\n1 Sol Ring\n');
  engine('deck', 'import', '01', list, '--owner', '--default-source', 'unowned');
}

const editSlot = (expected_revision, slot_note) => ({ expected_revision, slot_note, op: 'update_slot',
  deck_id: '01', en_name: 'Sol Ring', role: 'commander' });

const swapCard = (expected_revision, en_name) => ({ expected_revision, op: 'swap', deck_id: '01', skip_enrich: true,
  outgoing: [{ en_name: 'Forest', qty: 1, out_dest: null }],
  incoming: [{ en_name, qty: 1, category: '地牌', source: 'new' }] });

test('两个插件会话同项目并行时拒绝旧修订号，重读后可保存且投影一致', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const engine = initVault(f.repo);
  const left = await openPanel(t, f);
  const right = await openPanel(t, f);
  const old = (await right.read('/api/binders')).state_revision;
  assert.equal((await left.read('/api/binders')).state_revision, old);
  const first = await left.apply(createBinder(old, 'A 册'));
  assert.equal(first.status, 200);
  const stale = await right.apply(createBinder(old, 'B 册'));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error_code, 'VAULT_CONFLICT');
  const latest = await right.read('/api/binders');
  assert.equal(latest.state_revision, (await first.json()).state_revision);
  assert.deepEqual(latest.binders.map(row => row.name), ['A 册']);
  const retry = await right.apply(createBinder(latest.state_revision, 'B 册'));
  assert.equal(retry.status, 200);
  const current = await left.read('/api/binders');
  assert.equal(current.state_revision, (await retry.json()).state_revision);
  assert.deepEqual(current.binders.map(row => row.name).sort(), ['A 册', 'B 册']);
  const history = engine('history');
  assert.ok(history.some(row => row.agent === 'binders-ui' && row.reason === '牌册页面保存修改'));
  assert.deepEqual(engine('audit', '--check-projections').errors, []);
});

for (const [label, edit, values] of [
  ['写套牌', editSlot, ['备注 A', '备注 B']],
  ['换牌', swapCard, ['Island', 'Mountain']],
]) test('两个插件会话同修订号并发' + label + '，仅一方落盘，另一方收到 409', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const engine = initVault(f.repo);
  importTestDeck(f, engine);
  const panels = [await openPanel(t, f), await openPanel(t, f)];
  const read = panel => panel.read('/api/deck?id=01');
  const [a, b] = await Promise.all(panels.map(read));
  assert.equal(a.can_edit, true);
  assert.equal(a.deck_edit_revision, b.deck_edit_revision);
  const responses = await Promise.all(panels.map((panel, i) =>
    panel.post('/api/decks/apply', edit(a.deck_edit_revision, values[i]))));
  const results = await Promise.all(responses.map(res => res.json()));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409], JSON.stringify(results));
  const winner = responses.findIndex(r => r.status === 200);
  assert.equal(results[1 - winner].error_code, 'VAULT_CONFLICT');
  const latest = await read(panels[1 - winner]);
  assert.equal(latest.deck_edit_revision, results[winner].deck_edit_revision);
  if (edit === swapCard) {
    assert.equal(latest.stats.total_cards, 100);
    assert.equal(latest.cards.find(c => c.en_name === 'Forest').qty, 98);
    assert.deepEqual(latest.cards.filter(c => values.includes(c.en_name)).map(c => [c.en_name, c.qty, c.physical_status]),
      [[values[winner], 1, 'genuine']]);
    assert.equal(engine('card', 'lookup', values[winner]).deck_cards[0].qty, 1);
    assert.equal((await panels[winner].read('/api/stock?name=' + values[1 - winner])).found, false);
  } else {
    assert.equal(latest.cards.find(c => c.en_name === 'Sol Ring').note, values[winner]);
  }
  checkDeckAudit(engine);
  assert.deepEqual(engine('audit', '--check-projections').errors, []);
});

async function stopClient(client) {
  client.proc.stdin.end();
  assert.deepEqual(await client.exit, [0, null]);
}

async function seedWorkspace(t, { tmp, repo, env }) {
  const client = openClient(t, { cwd: tmp, env });
  await client.init();
  const status = await client.call('mtg_vault_status', { repo_dir: repo });
  await stopClient(client);
  return status;
}

const statusRpc = (client, args = {}) => client.rpc('tools/call', { name: 'mtg_vault_status', arguments: args });
const listener = (env, client) => logged(env, 'http_listening', row => row.pid === client.proc.pid);
const health = (base, project) => fetch(base + '/api/health?project=' + project,
  { headers: { 'Sec-Fetch-Site': 'same-origin' } });

test('两个进程持锁重读绑定，保留两条会话并按真实路径恢复项目', async t => {
  const f = fixture(t);
  const { tmp, repo, env, project } = f;
  const alias = join(tmp, 'alias'), cache = env.WORKBUDDY_MTG_CACHE_DIR;
  symlinkSync(repo, alias, 'dir');
  const module = new URL('../../plugins/mtg-card-viewer/server/session_mentions.mjs', import.meta.url);
  const workers = ['first', 'second'].map(id => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { recordWorkspaceBinding } from '${module.href}';
      const write = fs.writeFileSync;
      fs.writeFileSync = function(path, ...args) {
        if (path.includes('.workspace-bindings-')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
        return write(path, ...args);
      };
      syncBuiltinESMExports();
      process.stdin.once('data', () => recordWorkspaceBinding(...process.argv.slice(1)));
      process.stdout.write('ready');
    `, cache, alias, id], { stdio: ['pipe', 'pipe', 'inherit'] });
    return { child, ready: once(child.stdout, 'data'), done: once(child, 'exit') };
  });
  await Promise.all(workers.map(w => w.ready));
  for (const { child } of workers) child.stdin.end('go');
  for (const { done } of workers) assert.deepEqual(await done, [0, null]);
  const file = join(cache, 'workspace-bindings.json');
  const state = JSON.parse(readFileSync(file));
  assert.deepEqual(Object.keys(state.sessions).sort(), ['first', 'second']);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(cache).filter(name => name.startsWith('.')), []);
  state.sessions.first.projectId = 'ffffffffffff';
  writeFileSync(file, JSON.stringify(state));
  assert.deepEqual(resolveCachedWorkspace(cache, 'first', realpathSync), { sessionDir: repo, lastDir: repo });
  const client = openClient(t, { cwd: tmp, env: { ...env, CODEBUDDY_SESSION_ID: 'first' } });
  await client.init();
  assert.equal((await listener(env, client)).project_id, project);
});

test('损坏的绑定缓存回退为空，保留最近 32 个会话并保护较新的 last', t => {
  const { env, repo, tmp } = fixture(t);
  const cache = env.WORKBUDDY_MTG_CACHE_DIR, file = join(cache, 'workspace-bindings.json');
  for (const raw of ['{', '{"v":1,"sessions":[],"last":null}']) {
    writeFileSync(file, raw);
    assert.deepEqual(resolveCachedWorkspace(cache, 'missing', realpathSync), { sessionDir: null, lastDir: null });
    recordWorkspaceBinding(cache, repo, 'first');
    assert.equal(JSON.parse(readFileSync(file)).last.repoDir, repo);
  }
  writeFileSync(file, JSON.stringify({ v: 1, sessions: {}, last: { repoDir: tmp, updatedAt: Date.now() + 60000 } }));
  for (let i = 0; i < 34; i++) recordWorkspaceBinding(cache, repo, 'id' + i);
  const state = JSON.parse(readFileSync(file));
  assert.equal(Object.keys(state.sessions).length, 32);
  assert.equal(state.sessions.id33.repoDir, repo);
  assert.equal(state.last.repoDir, tmp);
});

test('同会话重启可直接调用，首次锁定前允许显式更换项目', async t => {
  const f = fixture(t);
  const { tmp, repo, project, env } = f;
  env.CODEBUDDY_SESSION_ID = 'resume';
  const status = await seedWorkspace(t, f);
  for (const change of [false, true]) {
    const client = openClient(t, { cwd: tmp, env });
    await client.init();
    const row = await listener(env, client);
    assert.equal(row.source, 'session');
    assert.equal(row.port, preferredPort(project));
    if (change) assert.equal((await statusRpc(client, { repo_dir: '.' })).error.code, -32602);
    const target = change ? tmp : repo;
    const result = await client.call('mtg_vault_status', change ? { repo_dir: target } : {});
    assert.equal(result.workspace_dir, target);
    assert.equal((await statusRpc(client, { repo_dir: change ? repo : tmp })).error.code, -32602);
    if (change) {
      if (result.base_url !== status.base_url) await assert.rejects(health(status.base_url, project));
      else assert.equal((await health(status.base_url, project)).status, 409);
      assert.deepEqual(resolveCachedWorkspace(env.WORKBUDDY_MTG_CACHE_DIR, 'resume', realpathSync),
        { sessionDir: tmp, lastDir: tmp });
    }
    await stopClient(client);
  }
});

test('同会话首次工具等待 roots 时收到变更，空响应不能锁定缓存项目', async t => {
  const f = fixture(t);
  const { tmp, repo, project, env } = f;
  env.CODEBUDDY_SESSION_ID = 'resume';
  const old = await seedWorkspace(t, f);
  let count = 0;
  const client = openClient(t, { cwd: tmp, env, roots() {
    if (++count === 1) return [];
    if (count === 2) {
      client.send(rootsChanged);
      return [];
    }
    return [{ uri: pathToFileURL(tmp).href }];
  } });
  await client.init();
  const row = await listener(env, client);
  assert.equal(row.source, 'session');
  assert.equal(row.project_id, project);
  const status = await client.call('mtg_vault_status');
  assert.equal(status.workspace_dir, tmp);
  assert.equal(status.project_id, createHash('sha256').update(tmp).digest('hex').slice(0, 12));
  assert.equal(count, 3);
  if (old.base_url !== status.base_url) await assert.rejects(health(old.base_url, project));
  else assert.equal((await health(old.base_url, project)).status, 409);
  assert.deepEqual(resolveCachedWorkspace(env.WORKBUDDY_MTG_CACHE_DIR, 'resume', realpathSync),
    { sessionDir: tmp, lastDir: tmp });
  assert.equal((await statusRpc(client, { repo_dir: repo })).error.code, -32602);
});

test('同会话首次工具遇到持续变更通知，最多重查三次后锁定缓存项目', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const { tmp, repo, project, env } = f;
  env.CODEBUDDY_SESSION_ID = 'resume';
  await seedWorkspace(t, f);
  let counting = false, queries = 0;
  const client = openClient(t, { cwd: tmp, env, roots() {
    if (counting) {
      queries++;
      client.send(rootsChanged);
      client.send(rootsChanged);
    }
    return [];
  } });
  await client.init();
  const row = await listener(env, client);
  assert.equal(row.source, 'session');
  assert.equal(row.project_id, project);
  counting = true;
  const status = await client.call('mtg_vault_status');
  assert.equal(queries, 4);
  assert.equal(status.workspace_dir, repo);
  assert.equal(status.project_id, project);
  assert.equal((await statusRpc(client, { repo_dir: tmp })).error.code, -32602);
  assert.equal(queries, 4);
});

test('待命只恢复面板，工具确认后复用端口和令牌', async t => {
  const f = fixture(t);
  const { tmp, repo, env, project } = f;
  const status = await seedWorkspace(t, f);
  const client = openClient(t, { cwd: tmp, env });
  await client.init();
  const row = await listener(env, client);
  assert.equal(row.source, 'cache');
  assert.equal(row.port, preferredPort(project));
  assert.equal((await health(status.base_url, project)).status, 200);
  assert.equal((await health(status.base_url, 'other')).status, 409);
  const token = await tokenFrom(status.base_url);
  assert.equal((await statusRpc(client)).error.code, -32602);
  const promoted = await client.call('mtg_vault_status', { repo_dir: repo });
  assert.equal(promoted.base_url, status.base_url);
  assert.equal(await tokenFrom(promoted.base_url), token);
});

for (const sessionId of ['', 'resume']) test('roots 变更可替换未锁定的 ' + (sessionId ? '同会话' : '待命') + ' 项目', async t => {
  const f = fixture(t);
  const { tmp, repo, env } = f;
  env.CODEBUDDY_SESSION_ID = sessionId;
  await seedWorkspace(t, f);
  let roots = [];
  const client = openClient(t, { cwd: tmp, env, roots: () => roots });
  await client.init();
  await listener(env, client);
  roots = [{ uri: pathToFileURL(tmp).href }];
  client.send(rootsChanged);
  await logged(env, 'http_listening', row => row.pid === client.proc.pid && row.source === 'roots');
  assert.equal((await client.call('mtg_vault_status')).workspace_dir, tmp);
  assert.equal((await statusRpc(client, { repo_dir: repo })).error.code, -32602);
});

test('重启后原地址拒绝旧令牌，重取令牌后同一草稿只保存一次', async t => {
  const f = fixture(t);
  const { tmp, repo, env } = f;
  const engine = initVault(repo);
  const first = openClient(t, { cwd: tmp, env });
  await first.init();
  const { base_url } = await first.call('mtg_vault_status', { repo_dir: repo });
  const token = await tokenFrom(base_url);
  const draft = JSON.stringify(createBinder((await first.call('mtg_list_binders')).state_revision, '恢复草稿'));
  await stopClient(first);
  const second = openClient(t, { cwd: tmp, env });
  await second.init();
  await listener(env, second);
  const save = value => fetch(base_url + '/api/binders/apply', { method: 'POST', body: draft,
    headers: { 'Content-Type': 'application/json', Origin: base_url, 'X-Viewer-Token': value } });
  const rejected = await save(token);
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).error_code, 'VIEWER_TOKEN_INVALID');
  const fresh = await tokenFrom(base_url);
  assert.notEqual(fresh, token);
  assert.equal((await save(fresh)).status, 200);
  assert.deepEqual(engine('binder', 'list').binders.map(b => b.name), ['恢复草稿']);
});

for (const mode of ['未观察', '工具', 'HTTP', '待命补绑', '待命在途晋升', '待命退避后晋升']) {
  test('慢释放首选端口 · ' + mode, async t => {
    const { tmp, env, repo, project } = fixture(t);
    const standby = mode.startsWith('待命');
    if (standby) recordWorkspaceBinding(env.WORKBUDDY_MTG_CACHE_DIR, repo);
    else env.CODEBUDDY_PROJECT_DIR = repo;
    const blocker = await startHttp({ projectId: project, api: {}, allowPortFallback: false });
    t.after(() => { if (blocker.server.listening) blocker.server.close(); });
    const trace = join(tmp, 'attempt');
    const client = openClient(t, { cwd: tmp, env, preload: `
      import { Server } from 'node:http';
      import { writeFileSync } from 'node:fs';
      const listen = Server.prototype.listen;
      let attempts = 0;
      Server.prototype.listen = function(...args) {
        this.once('error', () => writeFileSync(${JSON.stringify(trace)} + ++attempts, ''));
        return listen.apply(this, args);
      };` });
    await client.init();
    if (standby) {
      await waitForFile(trace + (mode === '待命在途晋升' ? 1 : 6));
      assert.ok(!lifecycle(env).some(row => row.event === 'http_listening'));
      if (mode.endsWith('晋升')) {
        const status = await client.call('mtg_vault_status', { repo_dir: repo });
        assert.equal(status.port_fallback, true);
        assert.equal((await health(status.base_url, project)).status, 200);
      }
    }
    const fallback = mode === '待命补绑' ? null : await listener(env, client);
    const base = fallback && 'http://127.0.0.1:' + fallback.port;
    if (fallback) assert.equal(fallback.port_fallback, true);
    if (mode === '工具') assert.equal((await client.call('mtg_vault_status')).base_url, base);
    if (mode === 'HTTP') assert.equal((await health(base, project)).status, 200);
    blocker.server.close();
    if (mode === '未观察' || mode === '待命补绑') {
      const row = await logged(env, 'http_listening', event => !event.port_fallback);
      assert.equal(row.port, preferredPort(project));
      assert.equal(row.source, standby ? 'cache' : 'env');
      assert.equal((await health(blocker.baseUrl, project)).status, 200);
      if (base) await assert.rejects(health(base, project));
    } else {
      await delay(750);
      assert.equal((await health(base, project)).status, 200);
      assert.equal(lifecycle(env).filter(row => row.event === 'http_listening').length, 1);
      assert.equal((await client.call('mtg_vault_status')).base_url, base);
    }
    assert.ok(!lifecycle(env).some(row => ['http_error', 'warm_bind_failed', 'http_closed_unexpected'].includes(row.event)));
  });
}

test('探测已经开始时观察回退地址，取消探测并继续使用原端口', async t => {
  const { tmp, env, project, repo } = fixture(t);
  const blocker = await startHttp({ projectId: project, api: {}, allowPortFallback: false });
  t.after(() => { if (blocker.server.listening) blocker.server.close(); });
  const started = join(tmp, 'probe'), release = join(tmp, 'resume'), discarded = join(tmp, 'discard');
  const client = openClient(t, { cwd: tmp, env: { ...env, CODEBUDDY_PROJECT_DIR: repo }, preload: `
    import { Server } from 'node:http';
    import { writeFileSync, existsSync } from 'node:fs';
    const listen = Server.prototype.listen;
    let fallback = false;
    Server.prototype.listen = function(port, ...args) {
      if (fallback && port) {
        writeFileSync(${JSON.stringify(started)}, '');
        this.once('close', () => writeFileSync(${JSON.stringify(discarded)}, ''));
        const timer = setInterval(() => {
          if (!existsSync(${JSON.stringify(release)})) return;
          clearInterval(timer);
          listen.call(this, port, ...args);
        }, 10);
        return this;
      }
      if (!port) fallback = true;
      return listen.call(this, port, ...args);
    };` });
  await client.init();
  const row = await listener(env, client);
  assert.equal(row.port_fallback, true);
  blocker.server.close();
  await waitForFile(started);
  const base = 'http://127.0.0.1:' + row.port;
  try { assert.equal((await health(base, project)).status, 200); }
  finally { writeFileSync(release, ''); }
  await waitForFile(discarded);
  assert.equal((await client.call('mtg_vault_status')).base_url, base);
  assert.equal(lifecycle(env).filter(row => row.event === 'http_listening').length, 1);
});

test('探测监听成功后观察回退地址，关闭探测并保留原连接', { timeout: 10000 }, async t => {
  const { tmp, env, project, repo } = fixture(t);
  const blocker = await startHttp({ projectId: project, api: {}, allowPortFallback: false });
  t.after(() => { if (blocker.server.listening) blocker.server.close(); });
  const held = join(tmp, 'held'), discarded = join(tmp, 'discarded');
  const client = openClient(t, { cwd: tmp, env: { ...env, CODEBUDDY_PROJECT_DIR: repo }, preload: `
    import { Server } from 'node:http';
    import { renameSync, writeFileSync } from 'node:fs';
    const listen = Server.prototype.listen;
    let deliver;
    Server.prototype.listen = function(port, ...args) {
      if (!port) {
        const handler = this.listeners('request')[0];
        this.off('request', handler);
        this.once('request', (req, res) => {
          this.on('request', handler);
          deliver = () => handler.call(this, req, res);
          writeFileSync(${JSON.stringify(held)}, '');
        });
      } else if (deliver) {
        this.once('listening', () => {
          this.once('close', () => {
            const staging = ${JSON.stringify(discarded + '.tmp')};
            writeFileSync(staging, String(port));
            renameSync(staging, ${JSON.stringify(discarded)});
          });
          // Let bind finish its abort check and startHttp resolve before reclaim resumes.
          queueMicrotask(() => queueMicrotask(deliver));
        });
      }
      return listen.call(this, port, ...args);
    };` });
  await client.init();
  const row = await listener(env, client);
  assert.equal(row.port_fallback, true);
  const base = 'http://127.0.0.1:' + row.port;
  const pending = health(base, project);
  await waitForFile(held);
  blocker.server.close();
  assert.equal((await pending).status, 200);
  await waitForFile(discarded, true);
  assert.equal(Number(readFileSync(discarded, 'utf8')), preferredPort(project));
  const replacement = createServer();
  t.after(() => replacement.close());
  replacement.listen(preferredPort(project), '127.0.0.1');
  await once(replacement, 'listening');
  assert.equal((await health(base, project)).status, 200);
  assert.equal((await client.call('mtg_vault_status')).base_url, base);
  assert.equal(lifecycle(env).filter(row => row.event === 'http_listening').length, 1);
});
