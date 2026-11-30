import { supabase } from './supabase.js';
import { sendWebPushToLineUser } from './webPush.js';

const STATUS_COPY = {
  ACCEPTED: ['คนขับรับงานแล้ว', 'คนขับกำลังเดินทางไปรับพัสดุ'],
  PICKED_UP: ['รับพัสดุแล้ว', 'คนขับรับพัสดุแล้ว กำลังนำส่ง'],
  DELIVERED: ['ส่งสำเร็จแล้ว', 'งาน RunDrop ของคุณเสร็จสมบูรณ์'],
  CANCELLED: ['งานถูกยกเลิก', 'คนขับยกเลิกงาน กรุณาตรวจสอบสถานะใน RunDrop']
};

export async function notifyCustomerOrderStatus(orderId, status) {
  const copy = STATUS_COPY[status];
  if (!copy) return { sent: 0 };
  const { data: order, error } = await supabase.from('orders')
    .select('line_user_id,tracking_code').eq('id', orderId).maybeSingle();
  if (error) throw new Error(`Could not load order for Web Push (${error.code || 'database error'})`);
  if (!order?.line_user_id) return { sent: 0 };
  return sendWebPushToLineUser(order.line_user_id, 'customer', {
    title: copy[0], body: copy[1], url: `/track.html?code=${encodeURIComponent(order.tracking_code)}`,
    tag: `order-${order.tracking_code}-${status}`
  });
}
