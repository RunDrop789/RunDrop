import { supabase } from '../lib/supabase.js';
import { notifyDriverDailySettlement } from '../lib/driver/payment-notifications.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });

  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error('settlement cron is missing CRON_SECRET');
    return res.status(500).json({ error: 'cron configuration missing' });
  }
  if (req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const { data: settlements, error } = await supabase.rpc('create_daily_driver_settlements');
  if (error) {
    console.error('daily settlement generation failed:', error.message);
    return res.status(500).json({ error: 'settlement generation failed' });
  }

  const results = [];
  for (const settlement of settlements || []) {
    try {
      const { data: driver, error: driverError } = await supabase
        .from('drivers')
        .select('line_user_id')
        .eq('id', settlement.driver_id)
        .maybeSingle();
      if (driverError) throw new Error(`Could not load driver (${driverError.code || 'database error'})`);
      if (!driver?.line_user_id) throw new Error('Driver LINE user ID is missing');

      const notified = await notifyDriverDailySettlement(driver.line_user_id, settlement);
      if (!notified) {
        results.push({ settlementId: settlement.id, notified: false, skipped: 'message budget exhausted' });
        continue;
      }
      const { error: markError } = await supabase
        .from('driver_daily_settlements')
        .update({ notified_at: new Date().toISOString() })
        .eq('id', settlement.id)
        .is('notified_at', null);
      if (markError) throw new Error(`Could not mark settlement notification (${markError.code || 'database error'})`);
      results.push({ settlementId: settlement.id, notified: true });
    } catch (notificationError) {
      console.error(`daily settlement notification failed for ${settlement.id}:`, notificationError.message);
      results.push({ settlementId: settlement.id, notified: false });
    }
  }

  return res.status(200).json({ processed: results.length, results });
}
