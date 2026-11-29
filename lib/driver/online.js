import { getDriverFromRequest } from '../driverAuth.js';
import { supabase } from '../supabase.js';
import { getDriverEligibility, setDriverOffline } from './eligibility.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });

  const r = await getDriverFromRequest(req);
  if (r.error) return res.status(r.status).json({ error: r.error });

  const isOnline = req.body?.isOnline === true;
  if (isOnline) {
    const eligibility = await getDriverEligibility(r.driver);
    if (eligibility.error) return res.status(500).json({ error: 'ตรวจสอบสถานะค่าธรรมเนียมไม่สำเร็จ' });
    if (!eligibility.canAccept) {
      await setDriverOffline(r.driver.id);
      return res.status(403).json({ error: eligibility.message, code: eligibility.code });
    }
  }
  const { error } = await supabase
    .from('drivers')
    .update({ is_online: isOnline })
    .eq('id', r.driver.id);
  if (error) return res.status(500).json({ error: 'db error' });

  return res.json({ ok: true, isOnline });
}
