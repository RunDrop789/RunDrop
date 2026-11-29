import test from 'node:test';
import assert from 'node:assert/strict';
import { isOverdueFeeBlocking, totalOverdueFeeSatang } from './fee-policy.js';

test('allows drivers with overdue fees up to 100 baht', () => {
  assert.equal(isOverdueFeeBlocking(10000), false);
  assert.equal(isOverdueFeeBlocking(10001), true);
});

test('totals overdue settlements and unbatched fees', () => {
  assert.equal(
    totalOverdueFeeSatang([{ amount_satang: 7000 }], [{ fee_satang: 3001 }]),
    10001
  );
});
