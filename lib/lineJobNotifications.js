import { supabase } from './supabase.js';
import { eligibleLineRecipients, rankLineRecipients } from './lineRecipients.js';
import { eligibleVehicleTypes, FALLBACK } from './tiers.js';
import { completeDriverLineMessages, reserveDriverLineMessages } from './driver/line-message-budget.js';
import { sendWebPushToLineUser } from './webPush.js';

const LINE_PUSH_URL = 'https://api.line.me/v2/bot/message/push';
const MAX_ACTIVE_ORDERS = 2;
const DRIVER_QUERY_PAGE_SIZE = 500;
const DRIVER_RESPONSE_WINDOW_MS = 1_000;

function truncate(value, maxLength) {
  const text = String(value || '').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

export function buildMessage(order, imageUrl) {
  const acceptAction = {
    type: 'postback',
    label: 'เลือกงานนี้',
    data: `action=driver_accept&orderId=${encodeURIComponent(order.id)}`,
    displayText: 'ขอรับงานนี้'
  };
  const fallbackNote = (FALLBACK[order.vehicleType] || []).length
    ? ' · รถที่ใหญ่กว่ารับแทนได้ทันที'
    : '';
  const tripDistance = `${Number(order.distanceKm).toFixed(1)} กม.`;
  const pickupContactName = truncate(order.pickupContactName, 100) || '-';
  const pickupContactPhone = truncate(order.pickupContactPhone, 20);
  const dropoffContactName = truncate(order.dropoffContactName, 100) || '-';
  const dropoffContactPhone = truncate(order.dropoffContactPhone, 20);
  const contents = [
    { type: 'text', text: 'มีงานใหม่', weight: 'bold', size: 'xl', color: '#15803d' },
    {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: [
        {
          type: 'box',
          layout: 'vertical',
          spacing: 'xs',
          contents: [
            { type: 'text', text: 'รับที่', weight: 'bold', size: 'sm', color: '#15803d' },
            { type: 'text', text: truncate(order.pickupText, 180), wrap: true, size: 'sm' }
          ]
        },
        {
          type: 'box',
          layout: 'vertical',
          spacing: 'xs',
          contents: [
            { type: 'text', text: 'ส่งที่', weight: 'bold', size: 'sm', color: '#dc2626' },
            { type: 'text', text: truncate(order.dropoffText, 180), wrap: true, size: 'sm' }
          ]
        },
        {
          type: 'box',
          layout: 'vertical',
          spacing: 'xs',
          contents: [
            { type: 'text', text: 'ผู้ส่ง', weight: 'bold', size: 'sm', color: '#15803d' },
            { type: 'text', text: `${pickupContactName}${pickupContactPhone ? ` · ${pickupContactPhone}` : ''}`, wrap: true, size: 'sm' }
          ]
        },
        {
          type: 'box',
          layout: 'vertical',
          spacing: 'xs',
          contents: [
            { type: 'text', text: 'ผู้รับ', weight: 'bold', size: 'sm', color: '#dc2626' },
            { type: 'text', text: `${dropoffContactName}${dropoffContactPhone ? ` · ${dropoffContactPhone}` : ''}`, wrap: true, size: 'sm' }
          ]
        },
        {
          type: 'box',
          layout: 'horizontal',
          margin: 'sm',
          contents: [
            { type: 'text', text: 'ระยะทางจุดรับ–ส่ง', weight: 'bold', size: 'xs', flex: 1 },
            { type: 'text', text: tripDistance, weight: 'bold', size: 'sm', color: '#15803d', align: 'end' }
          ]
        },
        { type: 'text', text: `ประเภทรถ: ${truncate(order.vehicleType, 50)}${fallbackNote}`, wrap: true, size: 'xs', color: '#666666' },
        {
          type: 'box',
          layout: 'horizontal',
          margin: 'md',
          contents: [
            { type: 'text', text: 'ราคา', weight: 'bold', size: 'sm', flex: 1 },
            { type: 'text', text: `${Number(order.price).toLocaleString('th-TH')} บาท`, weight: 'bold', size: 'xl', color: '#16a34a', align: 'end' }
          ]
        }
      ]
    }
  ];

  const bubble = {
    type: 'bubble',
    size: 'mega',
    body: {
      type: 'box',
      layout: 'vertical',
      spacing: 'md',
      contents
    },
    footer: {
      type: 'box',
      layout: 'vertical',
      contents: [
        {
          type: 'button',
          style: 'primary',
          color: '#16a34a',
          action: acceptAction
        },
        ...(pickupContactPhone ? [{
          type: 'button',
          style: 'link',
          action: { type: 'uri', label: 'โทรผู้ส่ง', uri: `tel:${pickupContactPhone}` }
        }] : []),
        ...(dropoffContactPhone ? [{
          type: 'button',
          style: 'link',
          action: { type: 'uri', label: 'โทรผู้รับ', uri: `tel:${dropoffContactPhone}` }
        }] : [])
      ]
    }
  };

  if (imageUrl) {
    bubble.hero = {
      type: 'image',
      url: imageUrl,
      size: 'full',
      aspectRatio: '20:13',
      aspectMode: 'cover',
      action: acceptAction
    };
  }

  return {
    type: 'flex',
    altText: truncate(
      `งานใหม่ รับจาก ${truncate(order.pickupText, 75)} ส่งที่ ${truncate(order.dropoffText, 75)} ผู้ส่ง ${pickupContactName} ${pickupContactPhone} ผู้รับ ${dropoffContactName} ${dropoffContactPhone}`,
      400
    ),
    contents: bubble
  };
}

async function getEligibleRecipients(order) {
  const recipients = [];
  for (let offset = 0; ; offset += DRIVER_QUERY_PAGE_SIZE) {
    const { data: drivers, error: driverError } = await supabase
      .from('drivers')
      .select('id, line_user_id, vehicle_type, last_lat, last_lng')
      .eq('status', 'APPROVED')
      .is('deleted_at', null)
      .eq('is_online', true)
      .in('vehicle_type', eligibleVehicleTypes(order.vehicleType))
      .not('line_user_id', 'is', null)
      .range(offset, offset + DRIVER_QUERY_PAGE_SIZE - 1);

    if (driverError) throw new Error(`Could not load eligible drivers (${driverError.code || 'database error'})`);
    if (!drivers?.length) break;

    const driverIds = drivers.map(driver => driver.id);
    const lineUserIds = drivers.map(driver => driver.line_user_id);
    const [
      { data: activeOrders, error: activeError },
      { data: followers, error: followerError },
      { data: pushSubscriptions, error: pushError }
    ] = await Promise.all([
      supabase
        .from('orders')
        .select('driver_id')
        .in('driver_id', driverIds)
        .in('status', ['ACCEPTED', 'PICKED_UP']),
      supabase
        .from('line_followers')
        .select('line_user_id')
        .eq('is_following', true)
        .in('line_user_id', lineUserIds),
      supabase
        .from('web_push_subscriptions')
        .select('line_user_id')
        .eq('audience', 'driver')
        .in('line_user_id', lineUserIds)
    ]);

    if (activeError) throw new Error(`Could not load active driver jobs (${activeError.code || 'database error'})`);
    if (followerError) throw new Error(`Could not load followed LINE drivers (${followerError.code || 'database error'})`);
    if (pushError) console.error('Could not load driver Web Push subscriptions:', pushError.code || pushError.message);

    const pushLineUserIds = new Set(pushError ? [] : (pushSubscriptions || []).map(item => item.line_user_id));
    const eligibleLineUserIds = new Set(eligibleLineRecipients(
      drivers,
      activeOrders || [],
      [...(followers || []).map(follower => follower.line_user_id), ...pushLineUserIds],
      MAX_ACTIVE_ORDERS
    ));
    recipients.push(...drivers
      .filter(driver => eligibleLineUserIds.has(driver.line_user_id))
      .map(driver => ({
        driverId: driver.id,
        lineUserId: driver.line_user_id,
        hasWebPush: pushLineUserIds.has(driver.line_user_id),
        vehicleType: driver.vehicle_type,
        lastLat: driver.last_lat,
        lastLng: driver.last_lng
      })));

    if (drivers.length < DRIVER_QUERY_PAGE_SIZE) break;
  }

  const uniqueRecipients = [...new Map(recipients.map(recipient => [recipient.driverId, recipient])).values()];
  return rankLineRecipients(uniqueRecipients, order);
}

async function isOrderAvailable(orderId) {
  const { data, error } = await supabase
    .from('orders')
    .select('status, driver_id')
    .eq('id', orderId)
    .maybeSingle();
  if (error) throw new Error(`Could not check new-job status (${error.code || 'database error'})`);
  return data?.status === 'NEW' && data.driver_id == null;
}

function waitForDriverResponse() {
  return new Promise(resolve => setTimeout(resolve, DRIVER_RESPONSE_WINDOW_MS));
}

export async function sendSequentialDriverAlerts(recipients, { isOrderAvailable, send, wait }) {
  let sent = 0;
  for (const recipient of recipients) {
    if (sent > 0) await wait();
    if (!(await isOrderAvailable())) {
      return { sent, skipped: recipients.length - sent, stopReason: 'accepted' };
    }
    const sentToRecipient = await send(recipient);
    if (sentToRecipient === 'accepted') {
      return { sent, skipped: recipients.length - sent, stopReason: 'accepted' };
    }
    if (!sentToRecipient) {
      return { sent, skipped: recipients.length - sent, stopReason: 'budget' };
    }
    sent += 1;
  }
  return { sent, skipped: 0, stopReason: null };
}

export async function notifyNewJob(order) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;

  const recipients = await getEligibleRecipients(order);
  if (!recipients.length) {
    console.info(`New-job alert skipped: no eligible online drivers for ${order.vehicleType}`);
    return { sent: 0 };
  }

  const lineRecipients = recipients.filter(recipient => !recipient.hasWebPush);
  if (lineRecipients.length && !accessToken) throw new Error('LINE_CHANNEL_ACCESS_TOKEN is not configured for drivers without Web Push');
  let imageUrl = null;
  if (lineRecipients.length && order.customerPhotoPath) {
    const { data, error } = await supabase.storage
      .from('order-photos')
      .createSignedUrl(order.customerPhotoPath, 60 * 60 * 24);
    if (error) throw new Error(`Could not create LINE photo URL (${error.message})`);
    imageUrl = data.signedUrl;
  }

  const message = buildMessage(order, imageUrl);
  const { data: previousAllocations, error: allocationError } = await supabase
    .from('driver_line_message_allocations')
    .select('recipient_driver_id')
    .eq('event_type', 'NEW_JOB')
    .eq('event_id', order.id)
    .in('status', ['RESERVED', 'SENT']);
  if (allocationError) {
    throw new Error(`Could not load existing new-job LINE messages (${allocationError.code || 'database error'})`);
  }
  const alreadyAttempted = new Set((previousAllocations || []).map(row => String(row.recipient_driver_id)));
  const pendingRecipients = recipients.filter(recipient => recipient.hasWebPush || !alreadyAttempted.has(String(recipient.driverId)));
  const alreadyHandled = recipients.length - pendingRecipients.length;

  const result = await sendSequentialDriverAlerts(pendingRecipients, {
    isOrderAvailable: () => isOrderAvailable(order.id),
    wait: waitForDriverResponse,
    send: async recipient => {
      if (recipient.hasWebPush) {
        if (!(await isOrderAvailable(order.id))) return 'accepted';
        const delivered = await sendWebPushToLineUser(recipient.lineUserId, 'driver', {
          title: 'มีงาน RunDrop ใหม่', body: 'แตะเพื่อดูรายละเอียดและรับงาน',
          url: `/driver.html?orderId=${encodeURIComponent(order.id)}`, tag: `job-${order.id}`
        });
        if (delivered.sent > 0) return true;
        if (!accessToken) return false;
      }
      const reservations = await reserveDriverLineMessages(
        'NEW_JOB',
        order.id,
        [recipient.driverId],
        [order.id]
      );
      if (!reservations.length) return false;

      const reservationId = reservations[0].reservation_id;
      if (!(await isOrderAvailable(order.id))) {
        await completeDriverLineMessages([reservationId], 'FAILED');
        return 'accepted';
      }

      const response = await fetch(LINE_PUSH_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ to: recipient.lineUserId, messages: [message] })
      });

      if (!response.ok) {
        const errorBody = await response.text();
        if (response.status < 500) {
          await completeDriverLineMessages([reservationId], 'FAILED');
        }
        throw new Error(`LINE push failed (${response.status}): ${errorBody}`);
      }

      await completeDriverLineMessages([reservationId], 'SENT');
      return true;
    }
  });

  if (result.stopReason === 'accepted') {
    console.info(`New-job alert stopped: order ${order.id} was already accepted`);
  } else if (result.stopReason === 'budget') {
    console.info(`New-job alert stopped: order ${order.id} has no remaining driver-message budget`);
  }
  console.info(`New-job notifications sent to ${result.sent} eligible drivers; skipped ${result.skipped}; already attempted ${alreadyHandled}`);
  return { ...result, alreadyHandled };
}
