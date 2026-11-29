import { supabase } from '../supabase.js';

export async function reserveDriverLineMessages(eventType, eventId, driverIds, orderIds) {
  const { data, error } = await supabase.rpc('reserve_driver_line_messages', {
    p_event_type: eventType,
    p_event_id: eventId,
    p_driver_ids: driverIds,
    p_order_ids: orderIds
  });
  if (error) throw new Error(`Could not reserve driver LINE message budget (${error.code || 'database error'})`);
  return data || [];
}

export async function completeDriverLineMessages(reservationIds, status) {
  if (!reservationIds.length) return;
  const { error } = await supabase.rpc('complete_driver_line_messages', {
    p_reservation_ids: reservationIds,
    p_status: status
  });
  if (error) throw new Error(`Could not complete driver LINE message budget reservation (${error.code || 'database error'})`);
}

export async function getSettlementOrderIds(settlementId, driverId) {
  const { data, error } = await supabase
    .from('driver_fee_ledger')
    .select('order_id')
    .eq('settlement_id', settlementId)
    .eq('driver_id', driverId);
  if (error) throw new Error(`Could not load settlement LINE budget orders (${error.code || 'database error'})`);
  return [...new Set((data || []).map(row => row.order_id))];
}

export async function getPaymentOrderIds(submissionId, driverId) {
  const { data: settlements, error: settlementError } = await supabase
    .from('driver_daily_settlements')
    .select('id')
    .eq('payment_submission_id', submissionId)
    .eq('driver_id', driverId);
  if (settlementError) throw new Error(`Could not load payment LINE budget settlements (${settlementError.code || 'database error'})`);
  if (!settlements?.length) return [];

  const { data: ledger, error: ledgerError } = await supabase
    .from('driver_fee_ledger')
    .select('order_id')
    .eq('driver_id', driverId)
    .in('settlement_id', settlements.map(settlement => settlement.id));
  if (ledgerError) throw new Error(`Could not load payment LINE budget orders (${ledgerError.code || 'database error'})`);
  return [...new Set((ledger || []).map(row => row.order_id))];
}
