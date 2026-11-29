import { supabase } from '../supabase.js';

const PAGE_SIZE = 1000;

export async function getDriverFeeLedger(driverId) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('driver_fee_ledger')
      .select('order_id, fee_satang, paid_fee_satang, settlement_id, settlement_date, delivered_at')
      .eq('driver_id', driverId)
      .gt('fee_satang', 0)
      .order('order_id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);
    if (error) throw new Error(`Could not load driver fee ledger (${error.code || 'database error'})`);
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) return rows;
  }
}
