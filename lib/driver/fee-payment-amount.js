export function parseFeePaymentAmountSatang(value) {
  const text = String(value || '').trim().replace(/,/g, '');
  const match = text.match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) return null;

  const satang = Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
  return Number.isSafeInteger(satang) && satang > 0 ? satang : null;
}
