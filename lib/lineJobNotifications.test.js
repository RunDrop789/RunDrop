import test from 'node:test';
import assert from 'node:assert/strict';

if (!process.env.SUPABASE_URL) process.env.SUPABASE_URL = 'https://example.supabase.co';
if (!process.env.SUPABASE_SECRET_KEY) process.env.SUPABASE_SECRET_KEY = 'test-secret';

const { buildMessage, sendSequentialDriverAlerts } = await import('./lineJobNotifications.js');

test('LINE job message lets the driver start a two-tap acceptance flow', () => {
  const message = buildMessage({
    id: 123,
    pickupText: 'Pickup address',
    dropoffText: 'Dropoff address',
    vehicleType: 'Box Pickup',
    distanceKm: 12.3,
    price: 500
  }, null);
  const details = message.contents.body.contents[1].contents;

  assert.equal(details[0].contents[0].text, 'รับที่');
  assert.equal(details[0].contents[0].weight, 'bold');
  assert.equal(details[1].contents[0].text, 'ส่งที่');
  assert.equal(details[1].contents[0].weight, 'bold');
  assert.equal(details[2].contents[1].text, '12.3 กม.');
  assert.equal(details[4].contents[1].text, '500 บาท');
  assert.equal(message.contents.footer.contents[0].action.type, 'postback');
  assert.match(message.contents.footer.contents[0].action.data, /orderId=123/);
  assert.equal(message.contents.footer.contents[0].action.label, 'เลือกงานนี้');
});

test('sequential alerts stop after a driver accepts before notifying the next driver', async () => {
  const recipients = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const sentTo = [];
  let available = true;
  let waits = 0;
  const result = await sendSequentialDriverAlerts(recipients, {
    isOrderAvailable: async () => available,
    send: async recipient => {
      sentTo.push(recipient.id);
      available = false;
      return true;
    },
    wait: async () => { waits += 1; }
  });

  assert.deepEqual(sentTo, [1]);
  assert.equal(waits, 1);
  assert.deepEqual(result, { sent: 1, skipped: 2, stopReason: 'accepted' });
});
