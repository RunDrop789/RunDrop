import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isOverdueFeeBlocking,
  totalOutstandingFeeSatang,
  totalOverdueFeeSatang
} from './fee-policy.js';

test('allows drivers with overdue fees up to 100 baht', () => {
  assert.equal(isOverdueFeeBlocking(10000), false);
  assert.equal(isOverdueFeeBlocking(10001), true);
});

test('totals overdue settlements and unbatched fees', () => {
  assert.equal(
    totalOverdueFeeSatang(
      [{ amount_satang: 7000 }],
      [{ fee_satang: 4001, paid_fee_satang: 1000 }]
    ),
    10001
  );
});

test('subtracts admin-approved partial fee payments from the balance', () => {
  assert.equal(totalOutstandingFeeSatang([
    { fee_satang: 1200, paid_fee_satang: 500 },
    { fee_satang: 800, paid_fee_satang: 800 },
    { fee_satang: 250, paid_fee_satang: 0 }
  ]), 950);
});
