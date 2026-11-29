import test from 'node:test';
import assert from 'node:assert/strict';
import { sortAvailableOrdersNewestFirst } from './available-ordering.js';

test('available jobs are ordered newest first across vehicle groups', () => {
  const orders = [
    { id: 1, created_at: '2026-11-29T10:00:00.000Z' },
    { id: 2, created_at: '2026-11-29T12:00:00.000Z' },
    { id: 3, created_at: '2026-11-29T11:00:00.000Z' }
  ];

  assert.deepEqual(
    sortAvailableOrdersNewestFirst(orders).map(order => order.id),
    [2, 3, 1]
  );
  assert.deepEqual(orders.map(order => order.id), [1, 2, 3]);
});
