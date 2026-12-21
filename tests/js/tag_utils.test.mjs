import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { domNode } from './viewer_dom.mjs';
import { SINGLE_VALUE_KEYS, PURPOSE_PRESETS, parseTag, normalizeTags } from '../../plugins/mtg-card-viewer/core/tag_utils.mjs';
import { validateBatch } from '../../plugins/mtg-card-viewer/core/binder_payload.mjs';
import { validateDeckPayload, enrichDeckPayload } from '../../plugins/mtg-card-viewer/core/deck_payload.mjs';
import { createApi } from '../../plugins/mtg-card-viewer/core/api_handlers.mjs';

const publicTagScript = readFileSync(
  new URL('../../plugins/mtg-card-viewer/core/public/tag_utils.js', import.meta.url),
  'utf8',
);

function loadFrontendTags() {
  const window = {};
  const document = {
    createElement(tag) {
      const node = domNode(tag);
      node.attrs = {};
      node.setAttribute = (k, v) => { node.attrs[k] = v; };
      return node;
    },
  };
  runInNewContext(publicTagScript, { window, document });
  return window.MTGTags;
}

test('Node 与前端 tag_utils 常量、单标签解析及列表归一化完全一致', () => {
  const browser = loadFrontendTags();
  assert.deepEqual([...SINGLE_VALUE_KEYS], ['位置', '牌盒', '用途']);
  assert.deepEqual([...PURPOSE_PRESETS], ['自用', '交换', '展示']);
  assert.deepEqual(structuredClone(browser.SINGLE_VALUE_KEYS), ['位置', '牌盒', '用途']);
  assert.deepEqual(structuredClone(browser.PURPOSE_PRESETS), ['自用', '交换', '展示']);

  const validCases = [
    ['  高价值  ', { tag: '高价值', key: '', value: '高价值' }],
    ['\u3000位置：书架 A-2\u3000', { tag: '位置:书架 A-2', key: '位置', value: '书架 A-2' }],
    ['用途 : 交换', { tag: '用途:交换', key: '用途', value: '交换' }],
    ['牌盒：红盒:1号', { tag: '牌盒:红盒:1号', key: '牌盒', value: '红盒:1号' }],
    ['e\u0301dition:NM', { tag: '\u00e9dition:NM', key: '\u00e9dition', value: 'NM' }],
    ['🌟'.repeat(64), { tag: '🌟'.repeat(64), key: '', value: '🌟'.repeat(64) }],
    ['键'.repeat(24) + ':' + '值'.repeat(39), { tag: '键'.repeat(24) + ':' + '值'.repeat(39), key: '键'.repeat(24), value: '值'.repeat(39) }],
  ];

  for (const [raw, expected] of validCases) {
    assert.deepEqual(parseTag(raw), expected, raw);
    assert.deepEqual(structuredClone(browser.parseTag(raw)), expected, raw);
  }

  const invalidCases = [
    null, undefined, 123, {}, [],
    '', '   ', '\u3000\u3000',
    '含换行\n标签', '含回车\r标签', '含制表\t标签', '含控制\x00字符', '含DEL\x7f',
    '含NEL\u0085', '含LS\u2028', '含PS\u2029',
    ':', '：', ':abc', '：abc', '位置:', '位置：', '位置:   ',
    '带 空格:值', '带\u3000全角空格:值',
    '键'.repeat(25) + ':值',
    '字'.repeat(65),
    '🌟'.repeat(65),
    '键'.repeat(24) + ':' + '值'.repeat(40),
  ];

  for (const bad of invalidCases) {
    assert.throws(() => parseTag(bad), { code: 'INVALID_INPUT' }, String(bad));
    assert.throws(() => browser.parseTag(bad), { code: 'INVALID_INPUT' }, String(bad));
  }

  // 单值键按原位置覆盖（末值胜出），其他标签忽略大小写保留首次出现
  const rawList = [
    '主力',
    '位置：书架一层',
    '品相:NM',
    '品相:nm',
    '品相:LP',
    '用途:自用',
    '主力',
    'FOIL',
    'foil',
    '位置:书架二层',
    '牌盒：黑盒 B',
    '用途：收藏',
  ];
  const expectedNormalized = [
    '主力',
    '位置:书架二层',
    '品相:NM',
    '品相:LP',
    '用途:收藏',
    'FOIL',
    '牌盒:黑盒 B',
  ];
  assert.deepEqual(normalizeTags(rawList), expectedNormalized);
  assert.deepEqual(structuredClone(browser.normalizeTags(rawList)), expectedNormalized);

  // 原始数组长度 <= 100 且归并后 <= 20 合法；归并后 > 20 或原始 > 100 拒绝
  const overwrites = Array.from({ length: 30 }, (_, i) => `位置:第${i}层`);
  assert.deepEqual(normalizeTags(overwrites), ['位置:第29层']);
  assert.throws(() => normalizeTags('not-array'), { code: 'INVALID_INPUT' });
  assert.throws(() => normalizeTags(Array.from({ length: 101 }, () => '位置:A')), { code: 'INVALID_INPUT' });
  assert.throws(
    () => normalizeTags(Array.from({ length: 21 }, (_, i) => `标签${i}`)),
    err => err.code === 'INVALID_INPUT' && /最多可挂 20 个标签/.test(err.message),
  );
  assert.throws(
    () => browser.normalizeTags(Array.from({ length: 21 }, (_, i) => `标签${i}`)),
    err => err.code === 'INVALID_INPUT' && /最多可挂 20 个标签/.test(err.message),
  );
});

test('前端 splitStructuredTags、buildTagsFromForm 与 renderTagBadges 保留自定义用途并由快捷字段覆盖重复键', () => {
  const browser = loadFrontendTags();
  const split = browser.splitStructuredTags(
    ['高价值', '用途:收藏', '位置:展示柜', '牌盒:红盒 A', '品相:NM'],
    ['用途', '位置'],
  );
  assert.deepEqual(structuredClone(split), {
    values: { 位置: '展示柜', 牌盒: '', 用途: '收藏' },
    extra: ['高价值', '牌盒:红盒 A', '品相:NM'],
  });

  const built = browser.buildTagsFromForm({
    kv: { 用途: '交换', 位置: '书架二层', 牌盒: '' },
    extraText: '高价值，位置:旧位置, 品相：NM , ',
  });
  assert.deepEqual(structuredClone(built), ['高价值', '位置:书架二层', '品相:NM', '用途:交换']);

  // 含半角逗号、全角逗号与反斜杠的已有标签在编辑表单回填与保存往返中无损保留
  const trickyTags = ['来源:Alice,Bob', '备注:甲，乙', '批次:A\\,B', '路径:A\\', '位置:书架一层'];
  const trickySplit = browser.splitStructuredTags(trickyTags, ['位置']);
  const formattedExtra = browser.formatExtraTags(trickySplit.extra);
  assert.equal(formattedExtra, '来源:Alice\\,Bob, 备注:甲\\，乙, 批次:A\\\\\\,B, 路径:A\\\\');
  const roundTripped = browser.buildTagsFromForm({
    kv: { 位置: trickySplit.values.位置 },
    extraText: formattedExtra,
  });
  assert.deepEqual(structuredClone(roundTripped), trickyTags);

  const container = domNode('div');
  browser.renderTagBadges(container, ['用途:交换', '高价值']);
  assert.equal(container.children.length, 2);
  assert.equal(container.children[0].className, 'badge tag-badge');
  assert.equal(container.children[0].dataset.tagKey, '用途');
  assert.equal(container.children[0].textContent, '用途:交换');
  assert.equal(container.children[1].dataset.tagKey, '');
  assert.equal(container.children[1].textContent, '高价值');
});

test('binder_payload 与 deck_payload 校验并归一化 tags 及 update_tags 操作', async () => {
  const rev = 'a'.repeat(64);
  const batch = validateBatch({
    expected_revision: rev,
    operations: [
      { op: 'create_binder', tmp_id: 'tmp_bd_1', name: '交易册', tags: ['用途：交换', '位置:书架', '用途:展示'] },
      { op: 'update_binder', binder_id: 'bd_12', tags: [] },
      { op: 'add_entry', tmp_id: 'tmp_be_1', en_name: 'Sol Ring', qty: 1, tags: ['品相：NM', '位置:展示框'] },
      { op: 'update_entry', entry_id: 'be_12', tags: ['签名'] },
    ],
  }, 'tok', 'tok');
  assert.deepEqual(batch.operations[0].tags, ['用途:展示', '位置:书架']);
  assert.deepEqual(batch.operations[1].tags, []);
  assert.deepEqual(batch.operations[2].tags, ['品相:NM', '位置:展示框']);
  assert.deepEqual(batch.operations[3].tags, ['签名']);

  for (const badOp of [
    { op: 'create_binder', name: '坏册', tags: 'not-an-array' },
    { op: 'update_entry', entry_id: 'be_12', tags: ['位置:'] },
    { op: 'split_entry', entry_id: 'be_12', tmp_id: 'tmp_be_2', qty: 1, tags: ['签名'] },
  ]) {
    assert.throws(() => validateBatch({ expected_revision: rev, operations: [badOp] }, 'tok', 'tok'), { code: 'INVALID_INPUT' });
  }

  const deckValidated = validateDeckPayload({
    op: 'update_tags',
    deck_id: 'dk_01',
    expected_revision: rev.toUpperCase(),
    tags: ['牌盒：红盒 A', '位置:书架一层', '牌盒:蓝盒 B', '主力'],
    dry_run: true,
  }, 'tok', 'tok');
  assert.equal(deckValidated.dryRun, true);
  assert.equal(deckValidated.skipEnrich, true);
  assert.deepEqual(deckValidated.payload, {
    op: 'update_tags',
    deck_id: 'dk_01',
    expected_revision: rev,
    tags: ['牌盒:蓝盒 B', '位置:书架一层', '主力'],
  });
  const enriched = await enrichDeckPayload(deckValidated.payload, () => assert.fail(), () => assert.fail(), {});
  assert.strictEqual(enriched, deckValidated.payload);

  for (const badBody of [
    { op: 'update_tags', deck_id: 'dk_01', expected_revision: rev },
    { op: 'update_tags', deck_id: 'dk_01', expected_revision: rev, tags: '红盒' },
    { op: 'update_tags', deck_id: 'dk_01', expected_revision: rev, tags: [':bad'] },
  ]) {
    assert.throws(() => validateDeckPayload(badBody, 'tok', 'tok'), { code: 'INVALID_INPUT' });
  }
});

test('createApi 路由处理 POST /api/decks/apply update_tags 与 POST /api/binders/apply 标签写入并广播双端修订事件', async () => {
  const revA = 'a'.repeat(64), revB = 'b'.repeat(64), revC = 'c'.repeat(64);
  const deckEvents = [], binderEvents = [], vaultCalls = [];
  const api = createApi({
    writeToken: 'secret-token',
    vault: {
      dictionary: [],
      async applyDeckChanges(payload, opts) {
        vaultCalls.push(['deck', payload, opts]);
        return {
          deck_id: payload.deck_id,
          normalized_payload: payload,
          summary: { tags_before: [], tags_after: payload.tags },
          tactics_stale: false,
          deck_edit_revision: revB,
          binder_state_revision: revC,
        };
      },
      async applyBinderChanges(batch, opts) {
        vaultCalls.push(['binder', batch, opts]);
        return { state_revision: revC, changes: batch.operations.length };
      },
    },
    scryfall: {
      catalog: { names: [] },
      getCardDetails: () => assert.fail('update_tags must skip Scryfall enrichment'),
      getCardPrintings: () => assert.fail('update_tags must skip Scryfall enrichment'),
    },
  });
  api.onDeckUpdate(ev => deckEvents.push(ev));
  api.onBinderUpdate(ev => binderEvents.push(ev));

  const deckRoute = api.routes.get('POST /api/decks/apply');
  const dryRes = await deckRoute({
    op: 'update_tags',
    deck_id: 'dk_01',
    expected_revision: revA,
    tags: ['牌盒：红盒 A', '位置:书架二层'],
    dry_run: true,
  }, { token: 'secret-token' });
  assert.equal(dryRes.tactics_stale, false);
  assert.equal(deckEvents.length, 0);
  assert.equal(binderEvents.length, 0);

  const commitRes = await deckRoute({
    op: 'update_tags',
    deck_id: 'dk_01',
    expected_revision: revA,
    tags: ['牌盒：红盒 A', '位置:书架二层'],
    dry_run: false,
    skip_enrich: true,
  }, { token: 'secret-token' });
  assert.equal(commitRes.deck_edit_revision, revB);
  assert.deepEqual(deckEvents, [{ deck_id: 'dk_01', revision: revB }]);
  assert.deepEqual(binderEvents, [{ revision: revC }]);
  assert.deepEqual(vaultCalls[1][1].tags, ['牌盒:红盒 A', '位置:书架二层']);

  const binderRoute = api.routes.get('POST /api/binders/apply');
  const binderRes = await binderRoute({
    expected_revision: revA,
    operations: [{ op: 'update_binder', binder_id: 'bd_01', tags: ['用途：交换', '高价值'] }],
    dry_run: false,
  }, { token: 'secret-token' });
  assert.equal(binderRes.state_revision, revC);
  assert.deepEqual(vaultCalls[2][1].operations[0].tags, ['用途:交换', '高价值']);
  assert.equal(binderEvents.length, 2);
});

