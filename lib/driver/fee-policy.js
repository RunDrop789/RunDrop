export const MAX_OVERDUE_FEE_SATANG = 10000;

export function totalOutstandingFeeSatang(ledger) {
  return ledger.reduce((total, item) => {
    const fee = Number(item.fee_satang || 0);
    const paid = Number(item.paid_fee_satang || 0);
    return total + Math.max(0, fee - paid);
  }, 0);
}

export function totalOverdueFeeSatang(settlements, unbatchedFees) {
  const settledAmount = settlements.reduce((total, item) => total + Number(item.amount_satang || 0), 0);
  const unbatchedAmount = totalOutstandingFeeSatang(unbatchedFees);
  return settledAmount + unbatchedAmount;
}

export function isOverdueFeeBlocking(amountSatang) {
  return amountSatang > MAX_OVERDUE_FEE_SATANG;
}
