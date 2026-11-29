import { supabase } from '../supabase.js';
import { isOverdueFeeBlocking, totalOverdueFeeSatang } from './fee-policy.js';

export async function getDriverEligibility(driver) {
  if (driver.deposit_status !== 'PAID') {
    return {
      canAccept: false,
      code: 'DEPOSIT_REQUIRED',
      message: driver.deposit_status === 'REFUND_REQUESTED'
        ? 'กำลังดำเนินการคืนเงินประกัน จึงยังรับงานไม่ได้'
        : 'ชำระค่าประกัน 100 บาทก่อนเริ่มรับงาน'
    };
  }

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Bangkok',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const part = name => parts.find(item => item.type === name)?.value;
  const localDate = `${part('year')}-${part('month')}-${part('day')}`;
  const cutoffDate = new Date(new Date(`${localDate}T00:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);

  const [overdueResult, unbatchedResult] = await Promise.all([
    supabase
      .from('driver_daily_settlements')
      .select('amount_satang')
      .eq('driver_id', driver.id)
      .eq('status', 'OPEN')
      .lte('due_at', new Date().toISOString()),
    supabase
      .from('driver_fee_ledger')
      .select('fee_satang')
      .eq('driver_id', driver.id)
      .lte('settlement_date', cutoffDate)
      .is('settlement_id', null)
      .gt('fee_satang', 0)
  ]);
  if (overdueResult.error || unbatchedResult.error) {
    console.error('driver settlement eligibility lookup failed:', overdueResult.error?.code || unbatchedResult.error?.code);
    return { error: true };
  }
  const overdueFeeSatang = totalOverdueFeeSatang(overdueResult.data || [], unbatchedResult.data || []);
  if (isOverdueFeeBlocking(overdueFeeSatang)) {
    return {
      canAccept: false,
      code: 'FEE_REQUIRED',
      overdueFeeSatang,
      message: 'ชำระค่าธรรมเนียมค้างก่อนรับงานต่อ'
    };
  }
  return { canAccept: true, overdueFeeSatang };
}

export async function setDriverOffline(driverId) {
  const { error } = await supabase
    .from('drivers')
    .update({ is_online: false })
    .eq('id', driverId);
  if (error) {
    console.error('could not pause locked driver:', error.code);
    throw new Error('ไม่สามารถหยุดรับงานอัตโนมัติได้');
  }
}
