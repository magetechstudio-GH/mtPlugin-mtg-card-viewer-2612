import assert from 'node:assert/strict';
import test from 'node:test';
import { enrichBatch, validateBatch } from '../../plugins/mtg-card-viewer/core/binder_payload.mjs';

const expected_revision = 'a'.repeat(64);
const batch = (...operations) => validateBatch({ expected_revision, operations });
const split = { op: 'split_entry', entry_id: 'be_ab', tmp_id: 'tmp_be_pair', qty: 2 };
const pocket = { binder_id: 'bd_ab', page: 1, pocket: 12 };

test('拆分可连续引用临时条目并参与移动和重排，全程无需补牌', async () => {
  const operations = [
    split,
    { op: 'split_entry', entry_id: split.tmp_id, tmp_id: 'tmp_be_one', qty: 1 },
    { op: 'move_entry', entry_id: 'tmp_be_one', ...pocket, slot_order: 1 },
    { op: 'reorder_slot', ...pocket, entry_ids: ['be_cd', 'tmp_be_one'] },
  ];
  const validated = batch(...operations);
  const unexpected = () => assert.fail('拆分已有条目不应查询牌库或联网');
  await enrichBatch(validated, unexpected, unexpected, { getCardDetails: unexpected, getCardPrintings: unexpected });
  assert.deepEqual(validated, { expected_revision, operations, upsert_cards: [] });
});

test('拆分严格限定来源、新临时 ID、正整数张数和操作字段', () => {
  for (const key of ['entry_id', 'tmp_id', 'qty']) {
    const missing = { ...split };
    delete missing[key];
    assert.throws(() => batch(missing), { code: 'INVALID_INPUT' }, key);
  }
  for (const patch of [
    ...[0, -1, 1.5, true, '1', null, Number.MAX_SAFE_INTEGER + 1].map(qty => ({ qty })),
    { entry_id: 'de_abcdef' }, { entry_id: 'tmp_bd_a' }, { entry_id: split.tmp_id },
    { tmp_id: 'be_ab' }, { tmp_id: 'tmp_be_' },
    { tmp_id: 'tmp_bd_b' }, { en_name: 'Alpha' }, { collector_number: '1' }, { lang: 'en' },
    { binder_id: null }, { slot_order: 0 }, { note: '' }, { type: 'add_entry' }, { extra: 1 },
  ]) {
    assert.throws(() => batch({ ...split, ...patch }), { code: 'INVALID_INPUT' }, JSON.stringify(patch));
  }
});

test('每页最多 12 格，新建补全默认行列，局部更新交给引擎按现状校验', () => {
  const create = { op: 'create_binder', name: '样册' };
  const update = { op: 'update_binder', binder_id: pocket.binder_id };
  for (const op of [create, update]) {
    for (const [page_rows, page_cols] of [[4, 3], [3, 4], [2, 6], [8, 1]]) {
      const valid = { ...op, page_rows, page_cols, pages: 200 };
      assert.deepEqual(batch(valid).operations, [valid]);
    }
    for (const [page_rows, page_cols] of [[4, 4], [2, 7], [9, 1], [1, 0]]) {
      assert.throws(() => batch({ ...op, page_rows, page_cols }), { code: 'INVALID_INPUT' });
    }
  }
  for (const key of ['page_rows', 'page_cols']) {
    assert.throws(() => batch({ ...create, [key]: 5 }), { code: 'INVALID_INPUT' });
    const partial = { ...update, [key]: 6 };
    assert.deepEqual(batch(partial).operations, [partial]);
  }
  const rename = { ...update, name: '旧册' };
  const move = { op: 'move_entry', entry_id: 'be_ab', ...pocket, pocket: 16 };
  assert.deepEqual(batch(rename, move).operations, [rename, move]);
});
