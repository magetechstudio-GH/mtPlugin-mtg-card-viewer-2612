import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { request } from 'node:http';
import { once } from 'node:events';
import { existsSync,statSync,mkdirSync,mkdtempSync,writeFileSync,readFileSync,realpathSync,rmSync,symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openClient } from './stdio_client.mjs';
import { CacheStore } from '../../plugins/mtg-card-viewer/core/cache_store.mjs';

import { setTimeout as delay } from 'node:timers/promises';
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
  assert.deepEqual(open.card_links, [{ en_name: 'Sol Ring', zh_name: '阳光戒', url: panel,
    direct_url: before.base_url + '/?card=Sol+Ring&project=' + project }]);
  assert.deepEqual((await api('conversation-cards')).focus, { card: 'Sol Ring', seq: 1 });
  assert.equal((await api('conversation-cards')).cards[0].mentions,1);
  assert.equal((await client.call('mtg_record_mentions',{cards:['Sol Ring']})).card_links[0].url,open.viewer_url);
  const batch = await client.call('mtg_open_viewer', { cards: ['Counterspell', 'Brainstorm'] });
  assert.ok(batch.card_links.every(link => link.url === panel));
  assert.deepEqual((await api('conversation-cards')).focus, { card: 'Counterspell', seq: 2 });
  const lookup = await client.call('mtg_lookup_card',{card:'Sol Ring'});
  assert.equal(lookup.panel_url, panel);
  assert.equal(lookup.viewer_url, panel);
  assert.deepEqual((await api('conversation-cards')).focus, { card: 'Sol Ring', seq: 3 });
  assert.equal(lookup.vault.vault_initialized,false);assert.equal(lookup.rulings_count,1);
  assert.equal((await client.call('mtg_get_rulings',{card:'Sol Ring'})).rulings[0].comment_zh,'原文无中文，AI 翻译\n中文裁定');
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
  assert.equal(after.vault_schema_version, '5'); assert.equal(after.migration_required, false);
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
async function logged(env, event) {
  for (let i = 0; i < 200; i++) {
    const row = lifecycle(env).find(row => row.event === event);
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

async function waitForFile(file) {
  for (let i = 0; i < 300; i++) {
    if (existsSync(file)) return;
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
  await waitForFile(trace);
  const start = performance.now();
  client.proc.stdin.end();
  assert.deepEqual(await client.exit, [0, null]);
  assert.ok(performance.now() - start < 250);
  assert.ok(readFileSync(trace, 'utf8').trim().split(' ').every(port => Number(port) === blocker.port));
  assert.deepEqual(lifecycle(env).map(row => row.event), ['start', 'initialize', 'stdin_close', 'exit']);
});

for (const [trigger, mode] of [
  ['stdin', '慢写入'], ['SIGTERM', '慢写入'], ['stdin', '504'], ['SIGTERM', '504'], ['stdin', '客户端提前断开'],
]) test(trigger + ' 立即释放端口并等待牌册写入落盘 · ' + mode, { timeout: 12000 }, async t => {
  const { tmp, repo, env } = fixture(t);
  const code = trigger === 'stdin' ? 0 : 143;
  const timeout = mode === '504';
  const started = join(tmp, 'started'), release = join(tmp, 'release'), finished = join(tmp, 'finished');
  // 正常请求停在入队之前。超时用例则让真实 Python 子进程在引擎执行前等待。
  const vaultModule = new URL('../../plugins/mtg-card-viewer/core/vault_client.mjs', import.meta.url);
  const stopped = join(tmp, 'stopped');
  // SSE 先于监听句柄关闭，不能把收到 EOF 当成可重新绑定的同步点。
  const observeClose = `
    import { Server } from 'node:http';
    import { existsSync, writeFileSync } from 'node:fs';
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
  const client = openClient(t, { cwd: tmp, expectedExit: code, preload, env: { ...env, WORKBUDDY_WORKSPACE_DIR: repo,
    PYTHONPATH: tmp, MTG_VAULT_WRITE_TIMEOUT_MS: timeout ? '60' : '60000' } });
  await client.init();
  const status = await client.call('mtg_vault_status');
  const [cmd, ...prefix] = status.write_command_prefix;
  const engine = (...args) => JSON.parse(execFileSync(cmd, [...prefix, ...args, '--json'], { encoding: 'utf8' }));
  assert.equal(engine('init', '--agent', 'test', '--reason', '关停测试').ok, true);
  const { state_revision } = await client.call('mtg_list_binders');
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
  if (mode === '慢写入') {
    const receipt = await response;
    assert.equal(receipt.status, 200);
    assert.ok((await receipt.json()).binder_id_map.tmp_bd_test);
  }
  assert.deepEqual(await client.exit, [code, null]);
  if (timeout) assert.ok(existsSync(finished));
  assert.deepEqual(engine('binder', 'list').data.binders.map(row => row.name), ['关停测试册']);
  assert.equal(lifecycle(env).filter(row => row.event === 'stdin_close').length, trigger === 'stdin' ? 1 : 0);
});

const manualEntry = fileURLToPath(new URL('../../plugins/mtg-card-viewer/server/manual_viewer.mjs', import.meta.url));
const manualCli = fileURLToPath(new URL('../../plugins/mtg-card-viewer/engine/mtg_cards.py', import.meta.url));

function initVault(repo) {
  const engine = (...args) => {
    const report = JSON.parse(execFileSync('python3', ['-B', manualCli, '--repo-dir', repo, ...args,
      '--agent', 'test', '--reason', '独立面板测试', '--json'], { encoding: 'utf8' }));
    assert.equal(report.ok, true);
    return report.data;
  };
  engine('init');
  return engine;
}

async function panelApi(url) {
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
  return { headers, get, post, read, apply: payload => post('/api/binders/apply', payload) };
}

const createBinder = (expected_revision, name) => ({ expected_revision,
  operations: [{ op: 'create_binder', tmp_id: 'tmp_bd_test', name }] });

async function launchManual(t, { tmp, repo, project, env }, { flags = [], detached = false, preload = '' } = {}) {
  const offline = "globalThis.fetch = async () => { throw Error('offline'); };";
  const args = ['--import', 'data:text/javascript,' + encodeURIComponent(offline + '\n' + preload),
    manualEntry, '--repo-dir', repo, ...flags];
  const opts = { cwd: tmp, env: { ...process.env, ...env, WORKBUDDY_WORKSPACE_DIR: tmp } };
  const child = spawn(process.execPath, args, { ...opts, detached, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const stop = async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    return exited;
  };
  t.after(stop);
  let errors = '', output = '';
  child.stderr.setEncoding('utf8').on('data', part => { errors += part; });
  child.stdout.setEncoding('utf8');
  for await (const part of child.stdout) {
    output += part;
    if (output.endsWith('\n') && output.includes('/binders?project=')) break;
  }
  const url = new URL('http://127.0.0.1:' + (preferredPort(project) - 1000) + '/?project=' + project);
  for (const path of ['/', '/decks', '/binders']) {
    const link = url.origin + path + url.search;
    assert.ok(output.includes(link), errors || output);
    const page = await fetch(link);
    assert.equal(page.status, 200);
    const mode = flags.includes('--read-only') ? 'manual-readonly' : 'manual';
    assert.ok((await page.text()).includes('name="viewer-mode" content="' + mode + '"'));
  }
  return { child, exited, stop, url, output, args, opts, stderr: () => errors, ...await panelApi(url) };
}

test('独立三页面板与对话共存，宿主退出后仍可查牌、浏览套牌、预演及保存牌册', { timeout: 20000 }, async t => {
  const f = fixture(t);
  const { tmp, repo, env, project } = f;
  const engine = initVault(repo);
  const list = join(tmp, 'deck.txt');
  writeFileSync(list, '99 Forest\n1 Sol Ring\n');
  engine('deck', 'import', '01', list, '--owner', '--default-source', 'unowned');
  const manual = await launchManual(t, f);
  const { url, get, read, post, apply, headers } = manual;
  assert.match(manual.output, /独立面板（.*\n项目牌册：已就绪/);
  const mcp = openClient(t, { cwd: tmp, env: { ...env, WORKBUDDY_WORKSPACE_DIR: repo } });
  await mcp.init();
  const status = await mcp.call('mtg_open_viewer');
  assert.equal(status.project_id, project);
  assert.notEqual(status.base_url, url.origin);
  assert.notEqual(await tokenFrom(status.base_url), headers['X-Viewer-Token']);
  const events = await get('/api/events');
  assert.equal(events.status, 200);
  mcp.proc.stdin.end();
  assert.deepEqual(await mcp.exit, [0, null]);
  assert.equal((await read('/api/search?q=Sol+Ring')).results[0].en_name, 'Sol Ring');
  assert.equal((await read('/api/card?name=Sol+Ring')).card.id, id);
  assert.equal((await read('/api/decks')).decks[0].deck_id, '01');
  assert.ok((await read('/api/deck?id=01')).cards.some(card => card.en_name === 'Sol Ring'));
  assert.equal((await get('/?project=wrong')).status, 409);
  assert.equal((await get('/api/conversation-cards')).status, 403);
  assert.equal((await post('/api/mentions/extract', { text: 'Sol Ring' })).status, 403);
  const changes = createBinder((await read('/api/binders')).state_revision, '测试册');
  changes.operations.push({ op: 'add_entry', binder_id: 'tmp_bd_test', page: 1, pocket: 1, en_name: 'Sol Ring', qty: 2 });
  const preview = await apply({ ...changes, dry_run: true });
  assert.equal(preview.status, 200);
  assert.equal((await preview.json()).dry_run, true);
  assert.deepEqual(engine('binder', 'list').binders, []);
  const receipt = await apply(changes);
  assert.equal(receipt.status, 200);
  const saved = await receipt.json();
  assert.equal((await read('/api/binder?id=' + saved.binder_id_map.tmp_bd_test)).entries[0].qty, 2);
  assert.equal(engine('binder', 'list').state_revision, saved.state_revision);
  assert.ok(engine('history').some(row => row.agent === 'manual-binders-ui' && row.reason === '独立面板保存修改'));
  const duplicate = spawnSync(process.execPath, [...manual.args, '--port', url.port], { ...manual.opts, timeout: 5000 });
  assert.equal(duplicate.status, 1);
  assert.match(String(duplicate.stderr), /已占用/);
  assert.deepEqual(await manual.stop(), [143, null]);
  await events.body.cancel();
  const next = await launchManual(t, f);
  assert.equal(next.url.href, url.href);
  assert.notEqual(next.headers['X-Viewer-Token'], headers['X-Viewer-Token']);
});

test('独立只读模式三页可看，预演和正式写入均被拒绝', async t => {
  const f = fixture(t);
  const engine = initVault(f.repo);
  const panel = await launchManual(t, f, { flags: ['--read-only'] });
  assert.match(panel.output, /独立面板 · 只读/);
  const changes = createBinder((await panel.read('/api/binders')).state_revision, '禁止写入');
  for (const dry_run of [true, false]) {
    for (const res of [await panel.apply({ ...changes, dry_run }),
      await panel.post('/api/decks/apply', { ...editSlot('a'.repeat(64), '只读'), dry_run }),
      await panel.post('/api/decks/apply', { ...swapCard('a'.repeat(64), 'Island'), dry_run })]) {
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error_code, 'READ_ONLY_MODE');
    }
  }
  assert.deepEqual(engine('binder', 'list').binders, []);
});

test('独立面板默认禁用翻译，显式允许后按环境配置读取离线裁定译文', async t => {
  const f = fixture(t);
  Object.assign(f.env, { MTG_TRANSLATE_DISABLED: '0', MTG_TRANSLATE_API_KEY: 'offline-test',
    MTG_TRANSLATE_API_BASE: 'https://example.invalid', MTG_TRANSLATE_OPENAI_BASE_URL: '' });
  for (const enabled of [false, true]) {
    const panel = await launchManual(t, f, { flags: enabled ? ['--allow-translate'] : [] });
    assert.equal((await panel.read('/api/health')).translator_configured, enabled);
    const result = await panel.read('/api/rulings?id=' + id + '&name=Sol+Ring');
    assert.equal(result.translated, enabled);
    assert.equal(result.rulings[0].comment_zh, enabled ? '中文裁定' : '');
    await panel.stop();
  }
});

test('独立面板启动诊断抛错仍可查牌', async t => {
  const f = fixture(t);
  initVault(f.repo);
  const module = new URL('../../plugins/mtg-card-viewer/core/vault_client.mjs', import.meta.url);
  const panel = await launchManual(t, f, { preload: `
    import { VaultClient } from '${module.href}';
    VaultClient.prototype.status = async () => { throw Error('不可读'); };` });
  assert.match(panel.output, /项目牌册：读取失败/);
  assert.equal((await panel.read('/api/card?name=Sol+Ring')).card.id, id);
});

test('项目牌册损坏时独立面板仍可查找和打开单卡，库存显示读取错误', async t => {
  const f = fixture(t);
  initVault(f.repo);
  writeFileSync(join(f.repo, '.mtg-vault/vault.sqlite3'), 'damaged');
  const panel = await launchManual(t, f);
  assert.match(panel.output, /项目牌册：读取失败/);
  const card = await panel.read('/api/card?name=Sol+Ring');
  assert.equal(card.card.id, id);
  assert.ok(card.vault.error);
  assert.equal((await panel.read('/api/search?q=Sol+Ring')).results[0].en_name, 'Sol Ring');
});

test('独立入口拒绝省略项目目录和占用对话首选端口', t => {
  const { tmp, repo, env } = fixture(t);
  for (const args of [[], ['--repo-dir', repo, '--port', '48530']]) {
    const result = spawnSync(process.execPath, [manualEntry, ...args],
      { cwd: repo, env: { ...process.env, ...env, WORKBUDDY_WORKSPACE_DIR: tmp }, timeout: 3000 });
    assert.equal(result.status, 1);
    assert.match(String(result.stderr), /项目绝对目录|对话服务/);
  }
});

function checkDeckAudit(engine, agent, reason) {
  const rows = engine('history').filter(row => row.command === 'deck apply');
  assert.equal(new Set(rows.map(row => row.tx_id)).size, 1);
  assert.ok(rows.some(row => row.entity_type === 'deck_cards'));
  for (const row of rows) {
    assert.equal(row.agent, agent);
    assert.equal(row.reason, reason);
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

for (const kind of ['binder', 'deck']) test(kind + ' 独立面板收到进程组 SIGINT 后拒绝未读完的写入，重复信号仍等待首笔落盘',
  { skip: process.platform === 'win32', timeout: 15000 }, async t => {
  const f = fixture(t);
  const engine = initVault(f.repo);
  const isDeck = kind === 'deck';
  if (isDeck) importTestDeck(f, engine);
  const endpoint = isDeck ? '/api/decks/apply' : '/api/binders/apply';
  const release = join(f.tmp, 'release');
  writeFileSync(join(f.tmp, 'sitecustomize.py'), `
import pathlib, sys, time
if '${kind}' in sys.argv and 'apply' in sys.argv:
    base = pathlib.Path(__file__).parent
    with (base / 'started').open('a') as out:
        out.write('1')
    for _ in range(800):
        if (base / 'release').exists():
            break
        time.sleep(0.01)
`);
  f.env.PYTHONPATH = f.tmp;
  const panel = await launchManual(t, f, { detached: true });
  const { child, url, headers, exited } = panel;
  const events = await panel.get('/api/events');
  const revision = isDeck ? (await panel.read('/api/deck?id=01')).deck_edit_revision
    : (await panel.read('/api/binders')).state_revision;
  const changes = isDeck ? editSlot : createBinder;
  const first = panel.post(endpoint, changes(revision, '首笔保存'));
  try {
    await waitForFile(join(f.tmp, 'started'));
    // 收到 100 Continue 才发信号，证明第二笔已进入 HTTP 服务，正文留到关停后补齐。
    const body = JSON.stringify(changes(revision, '第二笔保存'));
    const second = request(new URL(endpoint, url), { method: 'POST',
      headers: { ...headers, Expect: '100-continue', 'Content-Length': Buffer.byteLength(body) } });
    const accepted = once(second, 'continue');
    const response = once(second, 'response');
    second.write(body.slice(0, 1));
    await accepted;
    process.kill(-child.pid, 'SIGINT');
    assert.match(await events.text(), /^event: snapshot/);
    second.end(body.slice(1));
    const [res] = await response;
    assert.equal(res.statusCode, 503);
    let content = '';
    for await (const chunk of res.setEncoding('utf8')) content += chunk;
    assert.equal(JSON.parse(content).error_code, 'SERVER_CLOSING');
    const warning = once(child.stderr, 'data');
    process.kill(-child.pid, 'SIGINT');
    await warning;
    assert.match(panel.stderr(), /正在等待当前牌册写入完成，请稍候…/);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
  } finally {
    writeFileSync(release, '');
  }
  const receipt = await first;
  assert.equal(receipt.status, 200);
  const saved = await receipt.json();
  assert.deepEqual(await exited, [130, null]);
  assert.equal(readFileSync(join(f.tmp, 'started'), 'utf8'), '1');
  if (isDeck) {
    const deck = engine('deck', 'show', '--by-id', '01');
    assert.equal(deck.deck_edit_revision, saved.deck_edit_revision);
    assert.equal(deck.cards.find(c => c.en_name === 'Sol Ring').note, '首笔保存');
    assert.equal(engine('binder', 'list').state_revision, saved.binder_state_revision);
    checkDeckAudit(engine, 'manual-decks-ui', '独立面板修改套牌');
  } else {
    assert.ok(saved.binder_id_map.tmp_bd_test);
    assert.deepEqual(engine('binder', 'list').binders.map(row => row.name), ['首笔保存']);
    assert.ok(engine('history').some(row => row.agent === 'manual-binders-ui'));
  }
  assert.deepEqual(engine('audit', '--check-projections').errors, []);
});

test('独立面板与 MCP 同项目并行时拒绝旧修订号，重读后可保存且投影一致', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const engine = initVault(f.repo);
  const manual = await launchManual(t, f);
  const client = openClient(t, { cwd: f.tmp, env: { ...f.env, WORKBUDDY_WORKSPACE_DIR: f.repo } });
  await client.init();
  const status = await client.call('mtg_open_viewer');
  assert.equal(status.project_id, f.project);
  const url = new URL(status.base_url);
  assert.equal(Number(url.port), preferredPort(f.project));
  assert.equal(Number(manual.url.port), Number(url.port) - 1000);
  const mcp = await panelApi(url);
  const old = (await manual.read('/api/binders')).state_revision;
  assert.equal((await mcp.read('/api/binders')).state_revision, old);
  const first = await mcp.apply(createBinder(old, '对话册'));
  assert.equal(first.status, 200);
  const stale = await manual.apply(createBinder(old, '独立册'));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error_code, 'VAULT_CONFLICT');
  const latest = await manual.read('/api/binders');
  assert.equal(latest.state_revision, (await first.json()).state_revision);
  assert.deepEqual(latest.binders.map(row => row.name), ['对话册']);
  const retry = await manual.apply(createBinder(latest.state_revision, '独立册'));
  assert.equal(retry.status, 200);
  const current = await mcp.read('/api/binders');
  assert.equal(current.state_revision, (await retry.json()).state_revision);
  assert.deepEqual(current.binders.map(row => row.name).sort(), ['对话册', '独立册']);
  const history = engine('history');
  assert.ok(history.some(row => row.agent === 'binders-ui' && row.reason === '牌册页面保存修改'));
  assert.ok(history.some(row => row.agent === 'manual-binders-ui' && row.reason === '独立面板保存修改'));
  assert.deepEqual(engine('audit', '--check-projections').errors, []);
});

for (const [label, edit, values] of [
  ['写套牌', editSlot, ['独立面板备注', '对话备注']],
  ['换牌', swapCard, ['Island', 'Mountain']],
]) test('独立面板与 MCP 同修订号并发' + label + '，仅一方落盘，另一方收到 409', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const engine = initVault(f.repo);
  importTestDeck(f, engine);
  const manual = await launchManual(t, f);
  const client = openClient(t, { cwd: f.tmp, env: { ...f.env, WORKBUDDY_WORKSPACE_DIR: f.repo } });
  await client.init();
  const status = await client.call('mtg_open_viewer');
  assert.equal(status.project_id, f.project);
  const mcp = await panelApi(new URL(status.base_url));
  const panels = [manual, mcp];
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
  checkDeckAudit(engine, ['manual-decks-ui', 'decks-ui'][winner], ['独立面板修改套牌', '套牌页面保存修改'][winner]);
  assert.deepEqual(engine('audit', '--check-projections').errors, []);
});
