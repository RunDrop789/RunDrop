import test from 'node:test';
import assert from 'node:assert/strict';
import { eligibleLineRecipients, rankLineRecipients } from './lineRecipients.js';

test('only followed drivers with capacity receive LINE alerts', () => {
  const drivers = [
    { id: 1, line_user_id: 'followed' },
    { id: 2, line_user_id: 'not-followed' },
    { id: 3, line_user_id: 'full-capacity' }
  ];
  const activeOrders = [
    { driver_id: 3, status: 'ACCEPTED' },
    { driver_id: 3, status: 'PICKED_UP' }
  ];

  assert.deepEqual(
    eligibleLineRecipients(drivers, activeOrders, ['followed', 'full-capacity'], 2),
    ['followed']
  );
});

test('job alerts rank exact vehicles by pickup distance before fallback vehicles', () => {
  const recipients = [
    { driverId: 1, vehicleType: 'Motorcycle', lastLat: 13.75, lastLng: 100.5 },
    { driverId: 2, vehicleType: 'Sedan', lastLat: 13.7, lastLng: 100.5 },
    { driverId: 3, vehicleType: 'Motorcycle', lastLat: 13.8, lastLng: 100.5 },
    { driverId: 4, vehicleType: 'Hatchback', lastLat: 13.75, lastLng: 100.5 },
    { driverId: 5, vehicleType: 'Motorcycle', lastLat: null, lastLng: null }
  ];

  assert.deepEqual(
    rankLineRecipients(recipients, {
      vehicleType: 'Motorcycle',
      pickupLat: 13.75,
      pickupLng: 100.5
    }).map(driver => driver.driverId),
    [1, 3, 5, 2, 4]
  );
});
