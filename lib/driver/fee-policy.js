export const MAX_OVERDUE_FEE_SATANG = 10000;

export function totalOverdueFeeSatang(settlements, unbatchedFees) {
  const settledAmount = settlements.reduce((total, item) => total + Number(item.amount_satang || 0), 0);
  const unbatchedAmount = unbatchedFees.reduce((total, item) => total + Number(item.fee_satang || 0), 0);
  return settledAmount + unbatchedAmount;
}

export function isOverdueFeeBlocking(amountSatang) {
  return amountSatang > MAX_OVERDUE_FEE_SATANG;
}
