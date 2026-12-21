import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalReversibleName } from '../../plugins/mtg-card-viewer/core/cache_store.mjs';
import { CardMatcher } from '../../plugins/mtg-card-viewer/core/card_matcher.mjs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const stop = read('../../plugins/mtg-card-viewer/core/stopwords.json');
const vault = Object.entries({
  'Sol Ring':'阳光戒', 'Rhystic Study':'韵律研读*', 'Ancient Tomb':'古墓', 'Smothering Tithe':'息事宁人',
  'Sea Gate Restoration // Sea Gate, Reborn':'海户复兴 // 重生海户', 'Bala Ged Recovery // Bala Ged Sanctuary':'巴勒格复苏',
  Opt:'抉择', Cancel:'取消', Flash:'闪现', Intuition:'直觉', Curiosity:'好奇', Negate:'失效', Farewell:'告辞',
  Preordain:'注定', Gamble:'赌博', Cultivate:'栽培', Plains:'平原', Island:'海岛', Forest:'树林', Mountain:'山脉',
  Swamp:'沼泽', Arrest:'逮捕', Rebuke:'斥责', Embolden:'鼓舞', Test:'测',
}).map(([en_name,zh_name]) => ({ en_name,zh_name }));
const catalog = [...stop,'Black Lotus','Mystic Remora',"Urza's Saga",'Arcane Signet','Demonic Tutor','Entomb','Reanimate',
  'Tarmogoyf','Stasis','Necropotence','Sol Ring','Sea Gate Restoration'];
const matcher = new CardMatcher(vault, catalog, { 神秘印魚:'Mystic Remora' });
const match = (...steps) => matcher.match(steps.map((text,step_index) => ({ text,step_index })));
test('PoC-3：按会话去重，与独立标注逐段比对', t => {
  let detected = 0, expected = 0, truePositives = 0;
  for (const sample of read('./fixtures/discussions.json')) {
    const actual = new Set(match(...sample.steps).map(c => c.en_name));
    const correct = sample.expected.filter(name => actual.has(name)).length;
    expected += sample.expected.length;
    detected += actual.size;
    truePositives += correct;
    t.diagnostic(sample.title + '：识别 ' + actual.size + '，标注 ' + sample.expected.length + '，正确 ' + correct);
    if (!sample.expected.length) assert.equal(actual.size, 0);
  }
  const fp = (detected - truePositives) / detected, recall = truePositives / expected;
  t.diagnostic('TP=' + truePositives + '，FP=' + (detected-truePositives) + '，FN=' + (expected-truePositives) +
    '，误报率=' + (100*fp).toFixed(2) + '%，召回率=' + (recall*100).toFixed(2) + '%');
  assert.ok(fp < .02);
  assert.ok(recall > .95);
});
test('合并同一次双语提及；聚合步号、来源与次数', () => {
  const [card] = match('韵律研读 (Rhystic Study)', '第三回合打韵律研读。');
  assert.equal(card.en_name,'Rhystic Study');
  assert.equal(card.zh_name,'韵律研读');
  assert.equal(card.first_step,0); assert.equal(card.last_step,1); assert.equal(card.mentions,2);
  assert.equal(card.matched_by,'韵律研读 (Rhystic Study)');
});
test('单字只可搜索，技术词、词边界、代码和距离保护', () => {
  assert.deepEqual(match('「测」，{U}测', 'aNecropotence Tarmogoyfs', '```\n1 Entomb\n2 Sol Ring\n```',
    'Reset: reset\nCancel the order.', '```sh\n[[Sol Ring]]\n```'), []);
  assert.equal(matcher.search('测')[0].en_name,'Test');
  assert.deepEqual(match('古墓' + '远'.repeat(31) + '阳光戒').map(c => c.en_name),['Sol Ring']);
  assert.deepEqual(match('阳光戒边上是古墓').map(c => c.en_name),['Sol Ring','Ancient Tomb']);
  assert.equal(matcher.search('神秘印魚')[0].en_name,'Mystic Remora');
  assert.equal(match('```\n1 Flash\n1 Opt\n1 Reset\n```').length,3);
});

test('L2 正面别名优先归并到完整双面名，技术说明中的按钮名保持普通文字', () => {
  const dictionary = new CardMatcher([], ['Front', 'Front // Back', 'Cancel']);
  assert.equal(dictionary.search('Front')[0].en_name, 'Front // Back');
  const cards = dictionary.match([{step_index:1, text:'按 “Cancel” 即可关闭。'}]);
  assert.deepEqual(cards, []);
});

test('技术说明中的五个单词不计入提及，搜索、显式引用和牌局上下文仍可识别', () => {
  const names = ['Status // Statue', 'Catalog', 'Reason // Believe', 'Oracle', 'Web'];
  const dictionary = new CardMatcher([], names);
  const mentions = text => dictionary.match([{ text, step_index: 0 }]).map(card => card.en_name);
  assert.deepEqual(mentions('Read the Web Catalog for the status and Reason. 核对英文 Oracle。'), []);
  for (const name of names) {
    const [word] = name.split(' // ');
    assert.equal(dictionary.search(word)[0].en_name, name);
    for (const text of [`[[${word}]]`, `http://127.0.0.1:41731/?card=${word}`, `{G} ${word}`, `施放 ${word}`]) {
      assert.deepEqual(mentions(text), [name], text);
    }
  }
});

test('单标签页无 card= 参数的本地面板链接保留方括号内牌名标签且不因非法 URL 崩溃', () => {
  const dictionary = new CardMatcher([{ en_name: 'Rhystic Study', zh_name: '琉晶研究' }], ['Rhystic Study', 'Sol Ring', 'Opt']);
  const hits = dictionary.match([{ step_index: 0, text: '建议保留 [琉晶研究 (Rhystic Study)](http://127.0.0.1:41731/?project=abc) 和 [Sol Ring](http://127.0.0.1:41731/?project=abc)。' }]);
  assert.deepEqual(hits.map(h => h.en_name), ['Rhystic Study', 'Sol Ring']);
  const stopHit = dictionary.match([{ step_index: 0, text: '可换入 [Opt](http://127.0.0.1:41731/?project=abc)。' }]);
  assert.deepEqual(stopHit.map(h => h.en_name), ['Opt']);
  const uiLink = dictionary.match([{ step_index: 0, text: '点击 [Open viewer](http://127.0.0.1:41731/?project=abc) 查看。' }]);
  assert.deepEqual(uiLink, []);
});

test('缓存译名优先，新旧译名与正面别名均可搜索和扫描；共享正面的缓存不串牌', () => {
  const row = (en_name, zh_name) => ({ en_name, zh_name });
  const meta = [row('Front // Back','新版正面 // 新版背面'), row('Twin // One','其一'), row('Twin // Two','其二')];
  const dict = new CardMatcher([row('Front','旧版正面 // 旧版背面**'),row('Twin','旧版*'),row('Other','本地**')],
    [], { '替代译名*': 'Front', '仅有别名**': 'Alias Only' }, new Map(meta.map(c => [c.en_name.toLowerCase(), c])));
  for (const alias of ['Front','旧版正面','新版正面','替代译名','旧版正面 // 旧版背面']) {
    assert.equal(dict.search(alias)[0].zh_name, meta[0].zh_name);
    assert.equal(dict.match([{text:'[[' + alias + ']]',step_index:1}])[0].zh_name, meta[0].zh_name);
  }
  assert.equal(dict.search('Twin')[0].zh_name, '旧版');
  assert.equal(dict.search('Other')[0].zh_name, '本地');
  assert.equal(dict.search('仅有别名')[0].zh_name, '仅有别名');
});

test('模糊查找覆盖去空格、去标点/重音、多词、子序列、首字符错/换位、中文子序列与中英混合', () => {
  const dict = new CardMatcher(
    [
      { en_name: 'Sol Ring', zh_name: '阳光戒' },
      { en_name: 'Rhystic Study', zh_name: '韵律研读' },
      { en_name: 'Cyclonic Rift', zh_name: '龙卷裂空' },
      { en_name: 'Swords to Plowshares', zh_name: '化剑为犁' },
      { en_name: "Urza's Saga", zh_name: '克撒传' },
      { en_name: "Lim-Dûl's Vault", zh_name: '林杜尔的宝库' },
    ],
    ['Arcane Signet', 'Lightning Bolt', 'Counterspell', 'Twin // One', 'Twin // Two'],
  );
  assert.equal(dict.search('solring')[0].en_name, 'Sol Ring');
  assert.equal(dict.search('urza saga')[0].en_name, "Urza's Saga");
  assert.equal(dict.search('lim dul')[0].en_name, "Lim-Dûl's Vault");
  assert.equal(dict.search('swords plow')[0].en_name, 'Swords to Plowshares');
  assert.equal(dict.search('slrng')[0].en_name, 'Sol Ring');
  assert.equal(dict.search('oslring')[0].en_name, 'Sol Ring');
  assert.equal(dict.search('sol rign')[0].en_name, 'Sol Ring');
  assert.equal(dict.search('rhystic stdy')[0].en_name, 'Rhystic Study');
  assert.equal(dict.search('cyclonc rift')[0].en_name, 'Cyclonic Rift');
  assert.equal(dict.search('阳戒')[0].en_name, 'Sol Ring');
  assert.equal(dict.search('韵读')[0].en_name, 'Rhystic Study');
  assert.equal(dict.search('sol 戒')[0].en_name, 'Sol Ring');
  assert.equal(dict.uniqueFrontToCard.get('twin'), null);
  const twins = dict.search('Twin').map(c => c.en_name);
  assert.ok(twins.includes('Twin // One') && twins.includes('Twin // Two'));
  // Lazy search index: constructor does not eagerly populate searchIndex until searched
  const lazy = new CardMatcher([{ en_name: 'Sol Ring', zh_name: '阳光戒' }], ['Arcane Signet']);
  assert.equal(lazy.searchIndex, undefined);
  assert.equal(lazy.search('solring')[0].en_name, 'Sol Ring');
  assert.ok(Array.isArray(lazy.searchIndex));
});

test('归一化空查询保护：纯标点、全角标点、特殊符号、空白与控制字符均返回空', () => {
  for (const bad of ['', '   ', '---', '///', '...', '***', '###', '；；', '（）', '，。！？', '\x00\x1f\t\n', '\u0085\u0085']) {
    const detailed = matcher.searchDetailed(bad);
    assert.deepEqual(detailed.results, [], JSON.stringify(bad));
    assert.equal(detailed.strongCount, 0, JSON.stringify(bad));
    assert.deepEqual(matcher.search(bad), [], JSON.stringify(bad));
  }
});

test('35,000 词典规模索引初始化与多场景查询性能基准', t => {
  const names = [];
  for (let i = 0; i < 34995; i++) names.push(`Synthetic Card Number ${i} Of Dominaria`);
  names.push('Sol Ring', 'Rhystic Study', 'Cyclonic Rift', "Urza's Saga", 'Lightning Bolt');
  const t0 = performance.now();
  const big = new CardMatcher([{ en_name: 'Sol Ring', zh_name: '阳光戒' }], names);
  const initMs = performance.now() - t0;
  const cases = [
    ['exact', 'Sol Ring', 'Sol Ring'],
    ['short', 'Sol', 'Sol Ring'],
    ['nomatch_long', 'zzzzzzzzzz qqqqqqqqqq', null],
    ['typo1', 'rhystic stdy', 'Rhystic Study'],
    ['typo2', 'cyclonci rfit', 'Cyclonic Rift'],
    ['mixed', 'sol 戒', 'Sol Ring'],
  ];
  for (const [label, q, expected] of cases) {
    const start = performance.now();
    const res = big.search(q);
    const ms = performance.now() - start;
    t.diagnostic(`${label} (${q}): ${ms.toFixed(1)}ms, hits=${res.length}`);
    if (expected) assert.equal(res[0]?.en_name, expected, label);
    assert.ok(ms < 1000, `${label} took ${ms.toFixed(1)}ms`);
  }
  t.diagnostic(`35k index init: ${initMs.toFixed(1)}ms`);
  assert.ok(initMs < 4000, `index init took ${initMs.toFixed(1)}ms`);
});

test('重复面名在牌册、目录、卡面和显式提及中共享身份，规范牌册行优先', () => {
  for (const [name, raw] of [['Essence Flux', 'Essence Flux // Essence Flux'], ['Sol Ring', 'Sol Ring // Sol Ring'],
    ['X', 'X / X'], ['Marang River Regent // Coil and Catch', 'Marang River Regent // Coil and Catch // Marang River Regent']]) {
    const legacy = { en_name: raw, zh_name: '旧译', color_identity: 'B' };
    const meta = new Map([[raw.toLowerCase(), legacy]]);
    const canonical = { en_name: name, zh_name: '新译', color_identity: 'U' };
    for (const dict of [new CardMatcher([], [raw]), new CardMatcher([], [], {}, meta),
      new CardMatcher([legacy]), new CardMatcher([legacy, canonical], [raw, name], { 别名: raw }, meta)]) {
      assert.equal(dict.cards.size, 1);
      for (const spelling of [name, raw]) {
        assert.equal(dict.lineHits('[[' + spelling + ']]')[0].card.en_name, name);
        assert.deepEqual(dict.search(spelling).map(card => card.en_name), [name]);
      }
    }
    assert.equal(new CardMatcher([legacy]).names.get(name.toLowerCase()).vault_en_name, raw);
    const both = new CardMatcher([legacy, canonical]);
    assert.equal(both.names.get('旧译').color_identity, 'U');
    assert.equal(both.names.get(raw.toLowerCase()).vault_en_name, undefined);
    assert.equal(new CardMatcher().lineHits('[[' + raw + ']]')[0].card.en_name, name);
  }
});

test('重复面按小写比较，保留 Straße 和 STRASSE', () => {
  assert.equal(canonicalReversibleName('Straße // STRASSE'), 'Straße // STRASSE');
});
