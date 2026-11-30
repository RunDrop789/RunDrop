import { getDriverFromRequest } from '../driverAuth.js';
import { supabase } from '../supabase.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });

  const r = await getDriverFromRequest(req);
  if (r.error) return res.status(r.status).json({ error: r.error });
  const id = r.driver.id;

  const includeHistory = req.query?.history !== '0';
  let history = [];
  if (includeHistory) {
    const since = new Date(Date.now() - 90 * 86400000).toISOString();
    const { data: historyData, error: hErr } = await supabase
      .from('orders')
      .select('id, tracking_code, price, distance_km, pickup_place, destination, accepted_at, delivered_at')
      .eq('driver_id', id)
      .is('deleted_at', null)
      .eq('status', 'DELIVERED')
      .gte('accepted_at', since)
      .order('accepted_at', { ascending: false })
      .limit(1000);
    if (hErr) return res.status(500).json({ error: 'db error' });
    history = historyData || [];
  }

  const { data: active, error: aErr } = await supabase
    .from('orders')
    .select('id, tracking_code, customer_name, phone, price, distance_km, pickup_place, destination, pickup_contact_name, pickup_contact_phone, dropoff_contact_name, dropoff_contact_phone, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, status, customer_note, accepted_at')
    .eq('driver_id', id)
    .is('deleted_at', null)
    .in('status', ['ACCEPTED', 'PICKED_UP'])
    .order('accepted_at', { ascending: true })
    .limit(2);
  if (aErr) return res.status(500).json({ error: 'db error' });

  return res.json({ history: history || [], active: active || [] });
}
