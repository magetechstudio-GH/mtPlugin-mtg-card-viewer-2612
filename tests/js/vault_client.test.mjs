import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultClient, validBinderId, validBinderScope, detectPython, buildWriteCommandPrefixes, isInitialized } from '../../plugins/mtg-card-viewer/core/vault_client.mjs';

function lookupSlot(deck, physical_status) {
  return { deck_id: deck.deck_id, physical_status, is_owner_deck: deck.is_owner_deck,
    deck_title: deck.title, deck_short_name: deck.short_name, deck_author: deck.author };
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),'mtg-cli-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'python-fixture');
  mkdirSync(join(dir,'.mtg-vault'));
  writeFileSync(join(dir,'.mtg-vault.json'),'{}');
  writeFileSync(join(dir,'.mtg-vault/vault.sqlite3'),'fixture');
  writeFileSync(path, [
    '#!' + process.execPath,
    "const fs = require('node:fs'), path = require('node:path');",
    "const dir = path.dirname(process.argv[1]), args = process.argv.slice(5);",
    "fs.appendFileSync(dir+'/calls', JSON.stringify(args)+'\\n');",
    "const data = JSON.parse(fs.readFileSync(dir+'/fixture.json'));",
    "if (args.pop() !== '--json') process.exit(2);",
    "const key = args.join(' ');",
    "if (!Object.hasOwn(data,key)) process.exit(2);",
    "console.log(JSON.stringify({ok:true,data:data[key]}));",
  ].join('\n'),{mode:0o700});
  const inventory = 'inventory search  --scope all --include-unowned';
  const row = (en_name,location,extra) => ({en_name,location,zh_name:'测试牌*',color_identity:'U',...extra});
  const data = {
    'deck list': [{deck_id:'01',title:'本人牌组',short_name:'我的',author:'我',is_owner_deck:1},
      {deck_id:'02',title:'朋友牌组',short_name:'朋友',author:'乙',is_owner_deck:0}],
    [inventory]: [], [inventory+' --gc']:[{en_name:'Owned'}],
  };
  for (const name of ['Owned','Proxy','Maybe','Friend']) data[inventory].push(row(name,'deck_cards',{deck_id:'02',physical_status:'genuine'}));
  for (const name of ['Owned','Proxy','Maybe']) data[inventory].push(row(name,'precon_maybe_items',{}));
  for (const name of ['Owned','Proxy']) data[inventory].push(row(name,'idle_proxies',{qty:1}));
  data[inventory].push(row('Owned','binder_items',{qty:1}),row('None','in_transit_items',{status:'arrived'}),
    row('Friend','deck_cards',{deck_id:'01',physical_status:'unowned'}),
    row('Plan','deck_cards',{deck_id:'01',physical_status:'unowned'}),
    row('Genuine','deck_cards',{deck_id:'01',physical_status:'genuine'}),
    row('DeckProxy','deck_cards',{deck_id:'01',physical_status:'proxy'}),
    row('DeckTransit','deck_cards',{deck_id:'01',physical_status:'in_transit'}),row('Ordered','in_transit_items',{status:'ordered'}));
  data['card lookup Fear'] = {card:{en_name:'Fear of Death'}};
  data['card lookup Time'] = {ambiguous:true,card:{en_name:'Time'}};
  const [ownDeck, friendDeck] = data['deck list'];
  data['card lookup Front'] = {card:{en_name:'Front // Back',color_identity:'UR',is_game_changer:1},
    deck_cards:['genuine','proxy','in_transit','untracked'].map(status => lookupSlot(ownDeck, status))
      .concat(lookupSlot(friendDeck, 'genuine')),
    in_transit_items:['ordered','arrived','cancelled'].map(status => ({status})), binder_items:[]};
  data['card lookup Friend'] = {card:{en_name:'Friend'},deck_cards:[lookupSlot(friendDeck, 'genuine')]};
  const db = join(dir,'.mtg-vault/vault.sqlite3');
  const save = () => {
    data['viewer snapshot'] = { cards: [], decks: data['deck list'] };
    writeFileSync(join(dir,'fixture.json'), JSON.stringify(data));
    writeFileSync(db, readFileSync(db, 'utf8') + '.');
  };
  save();
  return {client:new VaultClient(dir,{python:{cmd:path,prefixArgs:[]}}), data, inventory, save, db, calls:() => readFileSync(join(dir,'calls'),'utf8').trim().split('\n').map(JSON.parse)};
}

test('套牌池是只读范围并映射至 binder show --decks',async t => {
  const {client,data,save} = setup(t);
  assert.ok(validBinderScope('decks'));
  assert.equal(validBinderId('decks'),false);
  data['binder show --decks'] = {entries:[{entry_kind:'deck',qty:1}]};
  save();
  assert.deepEqual(await client.getBinder('decks'),data['binder show --decks']);
});
test('严格牌名、ambiguous、正面名和资产分组', async t => {
  const {client,data,save} = setup(t);
  const p = {set_code:'cmm', collector_number:'410', lang:'zhs', finish:'foil', qty:1};
  const row = data['card lookup Front'];
  row.deck_cards[0].printings = [p];
  row.binder_items = [{qty:2,printings:[p]}];
  row.idle_proxies = [{qty:1,printings:[p]}];
  row.unbound_transit_printings = [p];
  save();
  for (const name of ['Fear','Time']) assert.equal((await client.lookupCard(name)).found,false);
  const v = await client.lookupCard('Front');
  for (const rows of [v.own_deck_cards,v.binder_items,v.idle_proxies]) assert.deepEqual(rows[0].printings,[p]);
  assert.deepEqual(v.unbound_transit_printings,[p]);
  assert.deepEqual((await client.lookupCard('Time')).unbound_transit_printings,[]);
  assert.equal(v.owned,true); assert.equal(v.color_identity,'UR'); assert.equal(v.is_game_changer,true);
  assert.deepEqual(v.own_deck_cards.map(r=>r.physical_status),['genuine','proxy','in_transit','untracked']);
  assert.equal(v.own_deck_cards[0].deck_title,'本人牌组');
  assert.equal(v.friend_deck_cards[0].deck_short_name,'朋友');
  assert.equal(v.friend_deck_cards[0].deck_author,'乙');
  assert.deepEqual(v.in_transit_items,[{status:'ordered'}]);
  assert.equal((await client.lookupCard('Friend')).owned,false);
});
test('带空格的中文名查询不污染正确名称的缓存', async t => {
  const {client,data,save} = setup(t);
  data['card lookup 测试'] = {card:{en_name:'Owned',zh_name:'测试'},binder_items:[{qty:1}]};
  data['card lookup  测试 '] = data['card lookup 测试'];
  save();

  await client.lookupCard(' 测试 ');
  const plain = await client.lookupCard('测试');
  const refreshed = await client.lookupCard('测试', {refresh:true});
  assert.deepEqual([plain.found, refreshed.found], [true, true]);
});
test('注入命令沿用原有五级提示、10 秒缓存与手动刷新', async t => {
  const {client,data,inventory,save,calls} = setup(t);
  client.cliCommand = {cmd:client.python.cmd, prefixArgs:['engine','--repo-dir',client.repoDir]};
  await client.refresh();
  const hints = () => Object.fromEntries(client.dictionary.map(row=>[row.en_name,row.in_vault_hint]));
  assert.deepEqual(hints(),{Owned:'owned',Proxy:'proxy_or_transit',Maybe:'precon_maybe',Friend:'friend_deck_only',
    None:'none',Plan:'none',Genuine:'owned',DeckProxy:'proxy_or_transit',DeckTransit:'proxy_or_transit',Ordered:'proxy_or_transit'});
  assert.equal(client.dictionary[0].zh_name,'测试牌');
  await client.lookupCard('Friend');
  data[inventory].push({en_name:'Friend',location:'binder_items',qty:1});
  data['card lookup Friend'].binder_items = [{qty:1}];
  save();
  assert.equal((await client.lookupCard('Friend')).owned,false);
  assert.equal((await client.lookupCard('Friend',{refresh:true})).owned,true);
  assert.equal(hints().Friend,'owned');
  assert.equal(calls().filter(args=>args[0]==='deck').length,2);
  assert.equal(calls().filter(args=>args[0]==='card').length,2);
});
test('同一数据库快照只读一次，库存不因时间或手动刷新而重复查询', async t => {
  const {client, data, save, calls} = setup(t);
  data.status = {schema_version:'5', migration_required:false};
  save();
  await Promise.all([client.refresh(), client.listDecks(), client.refresh()]);
  assert.deepEqual(calls(), [['viewer','snapshot','--json']]);
  const schema = await client.status();
  assert.deepEqual(await client.status(), schema);
  assert.equal((await client.lookupCard('Friend')).owned, false);
  const later = Date.now() + 11000;
  t.mock.method(Date, 'now', () => later);
  await client.lookupCard('Friend');
  await client.lookupCard('Friend', {refresh:true});
  assert.deepEqual(calls().map(args => args[0]), ['viewer','status','card']);
  data['card lookup Friend'].binder_items = [{qty:1}];
  save();
  assert.equal((await client.lookupCard('Friend')).owned, true);
  assert.deepEqual(calls().map(args => args[0]), ['viewer','status','card','viewer','card']);
});

test('使用项目自定义库路径，主库和两类日志变化均使快照失效，越界路径仍被拒绝', async t => {
  const {client, db, calls} = setup(t);
  const config = join(client.repoDir, '.mtg-vault.json');
  const other = join(client.repoDir, 'custom.db');
  writeFileSync(other,'custom');
  writeFileSync(config, JSON.stringify({db:'custom.db'}));
  await client.refresh();
  writeFileSync(db,'unrelated');
  await client.refresh();
  assert.equal(calls().length,1);
  utimesSync(other,1,1);
  await client.refresh();
  for (const suffix of ['-wal','-journal']) {
    writeFileSync(other+suffix,'log');
    await client.refresh();
    utimesSync(other+suffix,2,2);
    await client.refresh();
    rmSync(other+suffix);
    await client.refresh();
  }
  assert.equal(calls().length,8);
  const outside = mkdtempSync(join(tmpdir(),'outside-vault-'));
  t.after(()=>rmSync(outside,{recursive:true,force:true}));
  writeFileSync(join(outside,'db'),'data');
  rmSync(other);
  symlinkSync(join(outside,'db'),other);
  assert.equal(isInitialized(client.repoDir),false);
  assert.deepEqual(await client.listDecks(),{vault_initialized:false,decks:[]});
  assert.equal(client.decks.size,0);
  assert.equal(calls().length,8);
});

test('快照读取期间发生写入，随后的请求不复用写入前的结果', async t => {
  const {client,db} = setup(t);
  let finish, reads = 0;
  client.command = async () => {
    if (++reads === 1) await new Promise(resolve => {finish=resolve;});
    return {cards:[{en_name:'Item '+reads}],decks:[]};
  };
  const first = client.refresh();
  writeFileSync(db,'changed');
  const next = client.refresh();
  finish();
  await Promise.all([first,next]);
  assert.equal(reads,2);
  assert.equal(client.dictionary[0].en_name,'Item 2');
});

test('套牌转为本人后普通单卡查询采用最新归属', async t => {
  const {client, data, save, calls} = setup(t);
  await client.refresh();
  const friend = data['deck list'][1];
  const slot = lookupSlot({...friend, author:'本人', is_owner_deck:1}, 'genuine');
  data['card lookup Friend'].deck_cards = [slot];
  save();

  const result = await client.lookupCard('Friend');
  assert.equal(result.owned, true);
  assert.deepEqual(result.own_deck_cards, [slot]);
  assert.deepEqual(result.friend_deck_cards, []);
  assert.equal(calls().filter(args => args[0] === 'viewer').length, 2);
});
test('CLI 不可用时返回独立资产错误', async t => {
  const {client} = setup(t);
  client.python = null;
  const result = await client.lookupCard('Sol Ring');
  assert.equal(result.found,false); assert.equal(result.owned,false); assert.ok(result.error);
});

test('解释器逐级探测与 Windows 启动器参数', async () => {
  const calls = [];
  const python = await detectPython({platform:'win32', env:{MTG_PYTHON:'preferred', WORKBUDDY_CONFIG_DIR: join(tmpdir(), 'nonexistent-wb-dir')}, execute:async(cmd,args)=>{
    calls.push([cmd,args]);
    if (cmd === 'preferred') throw Error('missing');
    return {stdout:cmd === 'py' ? 'Python 3.11.2' : 'Python 3.9.9'};
  }});
  assert.deepEqual(calls,[['preferred',['--version']],['python3',['--version']],['py',['-3','--version']]]);
  assert.deepEqual(python,{cmd:'py',prefixArgs:['-3']});
  const repo = "/tmp/中文 项目 (O'Brien)";
  const prefixes = await buildWriteCommandPrefixes(repo,python);
  const argv = prefixes.write_command_prefix;
  assert.deepEqual(argv.slice(0,2),['py','-3']);
  assert.deepEqual(argv.slice(-2),['--repo-dir',repo]);
  assert.match(argv[2], /engine[/\\]mtg_cards\.py$/);
  if (process.platform !== 'win32') {
    const {execFileSync} = await import('node:child_process');
    const actual = execFileSync('sh',['-c','set -- '+prefixes.write_command_shell_prefix+'; printf "%s\\n" "$@"'],{encoding:'utf8'});
    assert.deepEqual(actual.trimEnd().split('\n'),argv);
  }
});
test('未建册实时感知与结构化未命中，与显示语言无关', async t => {
  const dir = mkdtempSync(join(tmpdir(),'wb-vault-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let code = 'CARD_NOT_FOUND';
  const client = new VaultClient(dir,{python:{cmd:'python',prefixArgs:[]}, execute:async(_,args)=>{
    if (args.includes('lookup')) throw Object.assign(Error(),{stdout:JSON.stringify({ok:false,data:{error_code:code},errors:['任意消息']})});
    return {stdout:JSON.stringify({ok:true,data:{cards:[],decks:[]}})};
  }});
  const empty = await client.listBinders();
  assert.deepEqual(empty.deck_pool,{entry_count:0,total_qty:0,deck_count:0});
  assert.equal(empty.deck_pool_revision,null);
  assert.equal((await client.lookupCard('Test')).vault_initialized,false);
  mkdirSync(join(dir,'.mtg-vault')); writeFileSync(join(dir,'.mtg-vault.json'),'{}');
  writeFileSync(join(dir,'.mtg-vault/vault.sqlite3'),'');
  assert.equal(isInitialized(dir),true);
  assert.equal((await client.lookupCard('Test')).error,undefined);
  code = 'ANOTHER_ERROR';
  const errRes = await client.lookupCard('Other');
  assert.equal(errRes.error,'任意消息');
  assert.equal(errRes.error_code,'ANOTHER_ERROR');
});

test('SCHEMA_COLLISION 错误在字典加载与单卡查询中完整透传 error_code', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-collision-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.mtg-vault'));
  writeFileSync(join(dir, '.mtg-vault.json'), '{}');
  writeFileSync(join(dir, '.mtg-vault/vault.sqlite3'), '');
  const collision = JSON.stringify({
    ok: false,
    data: { error_code: 'SCHEMA_COLLISION', extra_tables: ['card_printings'], missing_tables: [] },
    errors: ['SCHEMA_COLLISION 该库 schema_version=3 但表结构不属于本插件 v3，已拒绝读写以保护数据'],
  });
  const client = new VaultClient(dir, {
    python: { cmd: 'python', prefixArgs: [] },
    execute: async () => { throw Object.assign(new Error('exit 1'), { stdout: collision }); },
  });
  const res = await client.lookupCard('Sol Ring');
  assert.equal(client.ok, false);
  assert.equal(client.errorCode, 'SCHEMA_COLLISION');
  assert.equal(res.found, false);
  assert.equal(res.error_code, 'SCHEMA_COLLISION');
  assert.match(res.error, /SCHEMA_COLLISION/);
});

test('detectPython 优先探测 WorkBuddy 内置 binaries/python/versions/current', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-py-detect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const verDir = join(dir, 'binaries/python/versions/3.13.12/bin');
  mkdirSync(verDir, { recursive: true });
  writeFileSync(join(dir, 'binaries/python/versions/current'), '3.13.12\n');
  const pyBin = join(verDir, 'python3');
  writeFileSync(pyBin, '#!/bin/sh\n');
  const calls = [];
  const res = await detectPython({
    env: { WORKBUDDY_CONFIG_DIR: dir },
    platform: 'darwin',
    execute: async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === pyBin) return { stdout: 'Python 3.13.12\n', stderr: '' };
      throw new Error('unexpected');
    },
  });
  assert.deepEqual(res, { cmd: pyBin, prefixArgs: [] });
  assert.equal(calls[0][0], pyBin);
});

test('列表与精确 ID 读取会更新新副本和作者的单卡资产缓存', async t => {
  const {client, data, save, calls} = setup(t);
  await client.listDecks();
  await client.lookupCard('Friend');
  const copy = {deck_id:'dk_abcdef00',title:'副本',short_name:'副本',author:'好友',is_owner_deck:0};
  data['deck list'].push(copy);
  data['deck show --by-id '+copy.deck_id] = {deck:copy,cards:[]};
  data['card lookup Friend'].deck_cards.push(lookupSlot(copy, 'untracked'));
  save();
  await client.getDeck(copy.deck_id);
  assert.deepEqual(calls().find(args => args.includes('--by-id')), ['deck','show','--by-id',copy.deck_id,'--json']);
  assert.equal((await client.lookupCard('Friend')).friend_deck_cards.at(-1).deck_title,'副本');
  copy.author = '新作者';
  data['card lookup Friend'].deck_cards.at(-1).deck_author = copy.author;
  save();
  await client.listDecks();
  assert.equal((await client.lookupCard('Friend')).friend_deck_cards.at(-1).deck_author,'新作者');
  await assert.rejects(client.getDeck('-flag'),/无效/);
});

test('自定义命令与初始化判定可独立于项目运行', async () => {
  const calls = [];
  let ready = false;
  const deck = {deck_id:'01'};
  const vault = new VaultClient(null, {
    cliCommand:{cmd:'fixture-cli', prefixArgs:['--profile','fixture']}, isInitializedFn:()=>ready,
    execute: async (cmd,args,options) => {
      assert.equal(cmd,'fixture-cli');
      assert.deepEqual(args.slice(0,2), ['--profile','fixture']);
      assert.equal(args.at(-1),'--json');
      assert.ok(options.timeout > 0 && options.maxBuffer > 0);
      assert.equal(options.env.PYTHONDONTWRITEBYTECODE,'1');
      const query = args.slice(2,-1).join(' ');
      calls.push(query);
      const data = query === 'deck list' ? [deck] : query.startsWith('deck show') ? {deck,cards:[]} : [];
      return {stdout:JSON.stringify({ok:true,data})};
    },
  });
  assert.equal((await vault.lookupCard('Card')).vault_initialized,false);
  assert.equal((await vault.listDecks()).vault_initialized,false);
  assert.equal((await vault.getDeck('01')).vault_initialized,false);
  assert.deepEqual(calls,[]);
  ready = true;
  assert.deepEqual((await vault.listDecks()).decks,[deck]);
  assert.deepEqual((await vault.getDeck('01')).deck,deck);
  assert.equal((await vault.lookupCard('Card')).vault_initialized,true);
  assert.ok(calls.includes('deck show --by-id 01') && calls.includes('card lookup Card'));
  assert.equal(calls.includes('viewer snapshot'),false);
});

test('注入命令宿主恢复初始化后普通查询重新加载', async t => {
  const {client} = setup(t);
  let ready = true;
  const vault = new VaultClient(null, {
    cliCommand:{cmd:client.python.cmd, prefixArgs:['engine','--repo-dir',client.repoDir]},
    isInitializedFn:()=>ready,
  });
  assert.equal((await vault.lookupCard('Friend')).found, true);
  ready = false;
  assert.equal((await vault.lookupCard('Friend')).vault_initialized, false);
  ready = true;
  assert.equal((await vault.lookupCard('Friend')).found, true);
});

test('真实引擎下仅未持有槽位的牌仍进入本地词典且不计入默认库存', async t => {
  const dir = mkdtempSync(join(tmpdir(),'mtg-unowned-dict-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const client = new VaultClient(dir);
  await client.command(['init', '--agent', 'test', '--reason', 'init']);
  const deckPath = join(dir,'input_plan.txt');
  const metaPath = join(dir,'meta.json');
  writeFileSync(deckPath,'99 Forest\n1 Planned Only\n');
  writeFileSync(metaPath, JSON.stringify({data:[
    {name:'Forest', type_line:'Basic Land — Forest', color_identity:['G'], zh_name:'树林'},
    {name:'Planned Only', type_line:'Legendary Creature', color_identity:['G'], zh_name:'仅规划主将'},
  ]}));
  await client.command(['deck','import','01',deckPath,'--owner','--default-source','unowned',
    '--commander','Planned Only','--repo-txt-file','01_plan.txt','--metadata-json',metaPath,'--agent','test','--reason','plan']);
  assert.deepEqual(await client.command(['inventory','search','','--scope','all']), []);
  await client.refresh();
  const entry = client.dictionary.find(row => row.en_name === 'Planned Only');
  assert.equal(entry?.zh_name, '仅规划主将');
  assert.equal(entry?.in_vault_hint, 'none');
  const lookup = await client.lookupCard('Planned Only');
  assert.equal(lookup.found, true);
  assert.equal(lookup.owned, false);
  assert.equal(lookup.own_deck_cards[0].physical_status, 'unowned');
  await client.command(['deck','import','02',deckPath,'--friend','乙','--commander','Planned Only',
    '--repo-txt-file','02_friend.txt','--metadata-json',metaPath,'--agent','test','--reason','friend deck']);
  await client.refresh();
  assert.equal(client.dictionary.find(row => row.en_name === 'Planned Only')?.in_vault_hint, 'friend_deck_only');
});

test('写入超时先返回，队列等子进程退出，再执行下一笔；SQLite 锁分类', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mtg-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'writer.cjs'), log = join(dir, 'order');
  writeFileSync(script, [
    "const { appendFileSync } = require('node:fs');",
    "const [file, command] = process.argv.slice(2);",
    "let data = ''; process.stdin.on('data', chunk => { data += chunk; });",
    "process.stdin.on('end', () => {",
    "  appendFileSync(file, command + ':start\\n');",
    "  setTimeout(() => {",
    "    appendFileSync(file, command + ':end\\n');",
    "    console.log(JSON.stringify(command === 'lock' ? { ok: false, errors: ['database is locked'] } : { ok: true, data: JSON.parse(data) }));",
    "  }, command === 'slow' ? 180 : 0);",
    "});",
  ].join('\n'));
  const vault = new VaultClient(dir, { cliCommand: { cmd: process.execPath, prefixArgs: [script, log] } });
  const write = (cmd, timeout) => vault.command([cmd], { write: true, input: '{"qty":2}', timeout });
  const first = write('slow', 40);
  const drained = vault.whenWritesDrained();
  const second = write('next', 2000);
  await assert.rejects(first, { code: 'VAULT_WRITE_TIMEOUT', message: '写入耗时超时，请刷新核对最终状态' });
  await drained;
  assert.equal(readFileSync(log, 'utf8'), 'slow:start\nslow:end\nnext:start\nnext:end\n');
  assert.deepEqual(await second, { qty: 2 });
  await assert.rejects(write('lock', 2000), { code: 'VAULT_LOCKED' });
  await vault.whenWritesDrained();
});

test('牌库读取接受重复面名的两种方向，仍拒绝不同背面', async t => {
  const { client, data, save } = setup(t);
  const pairs = [['X', 'X / X'], ['X // X', 'X'], ['A // B', 'A // B // A'], ['A // B // A', 'A // B']];
  for (const [query, en_name] of pairs) data['card lookup ' + query] = { card: { en_name }, binder_items: [{ qty: 4 }] };
  data['card lookup Front // Fake'] = { card: { en_name: 'Front // Back' } };
  save();
  for (const [query] of pairs) assert.equal((await client.lookupCard(query)).binder_items[0].qty, 4);
  assert.equal((await client.lookupCard('Front // Fake')).found, false);
});
