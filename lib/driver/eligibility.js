import { supabase } from '../supabase.js';
import { isOverdueFeeBlocking, totalOverdueFeeSatang } from './fee-policy.js';
import { getDriverFeeLedger } from './fee-ledger.js';

export async function getDriverEligibility(driver, knownFeeLedger = null) {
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

  const overdueResult = await supabase
    .from('driver_daily_settlements')
    .select('amount_satang')
    .eq('driver_id', driver.id)
    .eq('status', 'OPEN')
    .lte('due_at', new Date().toISOString());
  if (overdueResult.error) {
    console.error('driver settlement eligibility lookup failed:', overdueResult.error.code);
    return { error: true };
  }
  let feeLedger = knownFeeLedger;
  if (!feeLedger) {
    try {
      feeLedger = await getDriverFeeLedger(driver.id);
    } catch (error) {
      console.error('driver fee ledger eligibility lookup failed:', error.message);
      return { error: true };
    }
  }
  const unbatchedFees = feeLedger.filter(item =>
    item.settlement_id == null && item.settlement_date <= cutoffDate
  );
  const overdueFeeSatang = totalOverdueFeeSatang(overdueResult.data || [], unbatchedFees);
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
