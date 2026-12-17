import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CourtMemberRestrictionError,
  deleteCourtMemberWithRestriction,
} from '../database/prismaCompatibility.js';

const rawError = (state, code = 'P2010') =>
  Object.assign(new Error('Synthetic internal detail'), {
    code, meta: { code: state },
  });
const failingTx = error => ({
  async $executeRaw() { throw error; },
});

for (const state of ['23001', '23503']) {
  test(`classifies restricted deletion ${state}`, async () => {
    await assert.rejects(
      deleteCourtMemberWithRestriction(failingTx(rawError(state)), 'member-1'),
      error => error instanceof CourtMemberRestrictionError &&
        error.code === 'RESTRICTED_OPERATION' && error.sqlState === state &&
        !error.message.includes('Synthetic internal detail')
    );
  });
}

test('unrelated and unknown errors propagate unchanged', async () => {
  for (const error of [rawError('23505'), rawError('40001'),
    rawError('23001', 'P2002'), new Error('Unknown')]) {
    await assert.rejects(
      deleteCourtMemberWithRestriction(failingTx(error), 'member-1'),
      actual => actual === error
    );
  }
});

test('SQL identifier input is bound as a value', async () => {
  const id = "member-' OR 1=1 --";
  const tx = { async $executeRaw(parts, ...values) {
    assert.equal(parts.length, 2);
    assert.equal(parts[0].trim(), 'DELETE FROM public."CourtMember" WHERE "id" =');
    assert.equal(parts[1], '');
    assert.deepEqual(values, [id]);
    return 1;
  } };
  assert.equal(await deleteCourtMemberWithRestriction(tx, id), 'DELETED');
});

test('zero affected rows reports not found', async () => {
  assert.equal(await deleteCourtMemberWithRestriction({
    async $executeRaw() { return 0; },
  }, 'missing'), 'NOT_FOUND');
});

test('unexpected affected row count fails closed', async () => {
  await assert.rejects(deleteCourtMemberWithRestriction({
    async $executeRaw() { return 2; },
  }, 'member-1'), /Unexpected Court member deletion row count/);
});

test('invalid identifier and root client rejected before SQL', async () => {
  let calls = 0;
  const tx = { async $executeRaw() { calls++; } };
  for (const id of [null, '', ' ', ' padded ', 'a\0b']) {
    await assert.rejects(deleteCourtMemberWithRestriction(tx, id), TypeError);
  }
  await assert.rejects(deleteCourtMemberWithRestriction({
    ...tx, async $transaction() {},
  }, 'member-1'), TypeError);
  assert.equal(calls, 0);
});
