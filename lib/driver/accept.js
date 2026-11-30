import { getDriverFromRequest } from '../driverAuth.js';
import { supabase } from '../supabase.js';
import { tierFor } from '../tiers.js';
import { getDriverEligibility, setDriverOffline } from './eligibility.js';
import { notifyCustomerOrderStatus } from '../orderPushNotifications.js';

const MAX_ACTIVE = 2;

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });

  const r = await getDriverFromRequest(req);
  if (r.error) return res.status(r.status).json({ error: r.error });
  const eligibility = await getDriverEligibility(r.driver);
  if (eligibility.error) return res.status(500).json({ error: 'ตรวจสอบสถานะค่าธรรมเนียมไม่สำเร็จ' });
  if (!eligibility.canAccept) {
    await setDriverOffline(r.driver.id);
    return res.status(403).json({ error: eligibility.message, code: eligibility.code });
  }
  if (!r.driver.is_online) return res.status(403).json({ error: 'กรุณาเปิดพร้อมรับงานก่อน' });

  const orderId = Number(req.body?.orderId);
  if (!Number.isInteger(orderId)) return res.status(400).json({ error: 'orderId ไม่ถูกต้อง' });

  // นับงานที่กำลังทำอยู่ (ACCEPTED / PICKED_UP) ห้ามเกิน MAX_ACTIVE
  const { count, error: cErr } = await supabase
    .from('orders')
    .select('id', { count: 'exact', head: true })
    .eq('driver_id', r.driver.id)
    .in('status', ['ACCEPTED', 'PICKED_UP']);
  if (cErr) return res.status(500).json({ error: 'db error' });
  if ((count || 0) >= MAX_ACTIVE) {
    return res.status(409).json({ error: `รับได้สูงสุด ${MAX_ACTIVE} งานพร้อมกัน` });
  }

  const { data: cur, error: findErr } = await supabase
    .from('orders')
    .select('id, vehicle_type, created_at, status, driver_id')
    .eq('id', orderId)
    .maybeSingle();
  if (findErr) {
    console.error('accept find error:', findErr.message, findErr.code);
    return res.status(500).json({ error: 'db error' });
  }
  if (!cur || cur.status !== 'NEW' || cur.driver_id !== null) {
    return res.status(409).json({ error: 'งานนี้ถูกรับไปแล้ว' });
  }
  if (tierFor(cur.vehicle_type, r.driver.vehicle_type) === 0) {
    return res.status(403).json({ error: 'ประเภทรถของคุณไม่สามารถรับงานนี้ได้' });
  }

  const { data, error } = await supabase.rpc('accept_driver_order', {
    p_driver_id: r.driver.id,
    p_order_id: orderId
  });
  if (error) {
    if (error.message.includes('fee payment required')) {
      await setDriverOffline(r.driver.id);
      return res.status(403).json({ error: 'ชำระค่าธรรมเนียมค้างก่อนรับงานต่อ', code: 'FEE_REQUIRED' });
    }
    if (error.message.includes('deposit payment required')) {
      await setDriverOffline(r.driver.id);
      return res.status(403).json({ error: 'ชำระค่าประกัน 100 บาทก่อนเริ่มรับงาน', code: 'DEPOSIT_REQUIRED' });
    }
    if (error.message.includes('maximum active jobs reached')) {
      return res.status(409).json({ error: `รับได้สูงสุด ${MAX_ACTIVE} งานพร้อมกัน` });
    }
    if (error.message.includes('job is no longer available')) {
      return res.status(409).json({ error: 'งานนี้ถูกรับไปแล้ว' });
    }
    if (error.message.includes('driver is offline')) {
      return res.status(403).json({ error: 'กรุณาเปิดพร้อมรับงานก่อน' });
    }
    console.error('accept transaction failed:', error.message, error.code);
    return res.status(500).json({ error: 'db error' });
  }

  if (!data) return res.status(409).json({ error: 'งานนี้ถูกรับไปแล้ว' });
  try { await notifyCustomerOrderStatus(data.id, 'ACCEPTED'); }
  catch (pushError) { console.error('customer accepted-order push failed:', pushError.message); }
  const order = {
    id: data.id,
    tracking_code: data.tracking_code,
    customer_name: data.customer_name,
    phone: data.phone,
    pickup_place: data.pickup_place,
    destination: data.destination,
    pickup_lat: data.pickup_lat,
    pickup_lng: data.pickup_lng,
    dropoff_lat: data.dropoff_lat,
    dropoff_lng: data.dropoff_lng,
    price: data.price
  };
  return res.json({ order });
}
