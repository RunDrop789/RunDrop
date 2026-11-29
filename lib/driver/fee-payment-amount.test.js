import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFeePaymentAmountSatang } from './fee-payment-amount.js';

test('parses fee approval amounts into satang', () => {
  assert.equal(parseFeePaymentAmountSatang('125'), 12500);
  assert.equal(parseFeePaymentAmountSatang('1,250.5'), 125050);
  assert.equal(parseFeePaymentAmountSatang('0.01'), 1);
});

test('rejects invalid or non-positive fee approval amounts', () => {
  for (const value of ['', '0', '0.00', '-1', '1.234', 'abc']) {
    assert.equal(parseFeePaymentAmountSatang(value), null);
  }
});
