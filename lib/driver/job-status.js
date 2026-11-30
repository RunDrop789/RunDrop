import { getDriverFromRequest } from '../driverAuth.js';
import { supabase } from '../supabase.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });
  const auth = await getDriverFromRequest(req);
  if (auth.error) return res.status(auth.status).json({ error: auth.error });

  const orderId = Number(req.query?.orderId);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'orderId ไม่ถูกต้อง' });
  const { data: order, error } = await supabase
    .from('orders').select('id, status, driver_id').eq('id', orderId).maybeSingle();
  if (error) return res.status(500).json({ error: 'ตรวจสอบสถานะงานไม่สำเร็จ' });
  if (!order) return res.status(404).json({ error: 'ไม่พบงานนี้' });
  if (order.status !== 'NEW' || order.driver_id != null) {
    const message = String(order.driver_id) === String(auth.driver.id)
      ? 'คุณรับงานนี้แล้ว'
      : 'มีคนรับงานนี้แล้ว';
    return res.json({ available: false, message });
  }
  return res.json({ available: true });
}
