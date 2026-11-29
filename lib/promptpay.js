import generatePayload from 'promptpay-qr';
import QRCode from 'qrcode';

export function normalizePromptPayId(value) {
  const id = String(value || '').replace(/\D/g, '');
  return /^0\d{9}$/.test(id) || /^\d{13}$/.test(id) ? id : null;
}

export async function createPromptPayQr(promptPayId, amountSatang) {
  if (!normalizePromptPayId(promptPayId)) throw new Error('PromptPay ID is invalid');
  if (!Number.isSafeInteger(amountSatang) || amountSatang <= 0) {
    throw new Error('QR amount must be a positive number of satang');
  }
  const payload = generatePayload(promptPayId, { amount: amountSatang / 100 });
  return QRCode.toDataURL(payload, { errorCorrectionLevel: 'M', margin: 1, width: 240 });
}
