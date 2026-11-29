import test from 'node:test';
import assert from 'node:assert/strict';
import { createPromptPayQr, normalizePromptPayId } from './promptpay.js';

test('normalizes and preserves a PromptPay phone number', () => {
  assert.equal(normalizePromptPayId('000-000-0000'), '0000000000');
});

test('rejects invalid PromptPay identifiers', () => {
  assert.equal(normalizePromptPayId('821236373'), null);
  assert.equal(normalizePromptPayId('123456789012'), null);
});

test('creates an amount-specific QR image', async () => {
  const qr = await createPromptPayQr('0000000000', 10000);
  assert.match(qr, /^data:image\/png;base64,/);
});

test('requires a valid ID and positive satang amount', async () => {
  await assert.rejects(() => createPromptPayQr('not-an-id', 10000), /PromptPay ID is invalid/);
  await assert.rejects(() => createPromptPayQr('0000000000', 0), /positive number of satang/);
});
