import { randomUUID } from 'node:crypto';
import { getDriverFromRequest } from '../driverAuth.js';
import { supabase } from '../supabase.js';
import { createPromptPayQr, normalizePromptPayId } from '../promptpay.js';
import { getDriverEligibility } from './eligibility.js';
import { notifyPaymentSubmission } from './payment-notifications.js';

const PROOF_BUCKET = 'driver-payment-proofs';
const MAX_PROOF_BYTES = 3 * 1024 * 1024;
const FILE_TYPES = {
  'image/jpeg': { ext: 'jpg', signature: buffer => buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff },
  'image/png': { ext: 'png', signature: buffer => buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
  'image/webp': { ext: 'webp', signature: buffer => buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP' }
};

function getPromptPayId() {
  return normalizePromptPayId(process.env.PAYMENT_PROMPTPAY_ID);
}

function decodeProof(mimeType, data) {
  const fileType = FILE_TYPES[mimeType];
  if (!fileType) throw new Error('รองรับเฉพาะไฟล์ JPG, PNG หรือ WEBP');
  if (typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new Error('ไฟล์หลักฐานไม่ถูกต้อง');
  }
  const buffer = Buffer.from(data, 'base64');
  if (!buffer.length || buffer.length > MAX_PROOF_BYTES) {
    throw new Error('ไฟล์ต้องมีขนาดไม่เกิน 3 MB');
  }
  if (!fileType.signature(buffer)) throw new Error('ชนิดไฟล์ไม่ตรงกับข้อมูลรูปภาพ');
  return { buffer, ext: fileType.ext };
}

async function loadPaymentState(driver) {
  const [
    { data: settlements, error: settlementError },
    { data: submissions, error: submissionError },
    { data: unsettledFees, error: unsettledFeeError }
  ] = await Promise.all([
    supabase
      .from('driver_daily_settlements')
      .select('id, settlement_date, amount_satang, status, due_at, payment_submission_id')
      .eq('driver_id', driver.id)
      .eq('status', 'OPEN')
      .order('settlement_date', { ascending: true }),
    supabase
      .from('driver_payment_submissions')
      .select('id, kind, amount_satang, status, rejection_reason, created_at, admin_notification_attempted_at, admin_notified_at')
      .eq('driver_id', driver.id)
      .order('created_at', { ascending: false })
      .limit(10),
    supabase
      .from('driver_fee_ledger')
      .select('id')
      .eq('driver_id', driver.id)
      .is('settlement_id', null)
      .gt('fee_satang', 0)
      .limit(1)
  ]);
  if (settlementError) throw new Error('โหลดค่าธรรมเนียมค้างไม่สำเร็จ');
  if (submissionError) throw new Error('โหลดสถานะการชำระเงินไม่สำเร็จ');
  if (unsettledFeeError) throw new Error('ตรวจสอบยอดค่าธรรมเนียมไม่สำเร็จ');

  const openFeeSatang = (settlements || []).reduce((sum, item) => sum + item.amount_satang, 0);
  const pending = (submissions || []).filter(item => item.status === 'PENDING');
  let eligibility = await getDriverEligibility(driver);
  if (eligibility.error) {
    console.error('driver payment eligibility lookup failed');
    eligibility = {
      canAccept: false,
      code: 'FEE_STATUS_ERROR',
      message: 'ตรวจสอบสถานะค่าธรรมเนียมไม่สำเร็จ'
    };
  }

  return {
    depositStatus: driver.deposit_status,
    depositAmountSatang: 10000,
    openFeeSatang,
    settlements: settlements || [],
    submissions: submissions || [],
    pendingDeposit: driver.deposit_status === 'PENDING' || pending.some(item => item.kind === 'DEPOSIT'),
    pendingFee: (settlements || []).some(item => item.payment_submission_id) || pending.some(item => item.kind === 'FEE'),
    pendingRefund: driver.deposit_status === 'REFUND_REQUESTED' || pending.some(item => item.kind === 'DEPOSIT_REFUND'),
    canRefundDeposit: driver.deposit_status === 'PAID' && !settlements?.length && !unsettledFees?.length && !pending.length,
    eligibility,
    recipientName: process.env.PAYMENT_RECIPIENT_NAME || '',
    promptpayId: getPromptPayId(),
    promptpayReady: !!getPromptPayId()
  };
}

async function sendPaymentNotification(driverId, submissionId) {
  const { data: claimed, error: claimError } = await supabase.rpc('claim_driver_payment_notification', {
    p_driver_id: driverId,
    p_submission_id: submissionId
  });
  if (claimError) throw new Error(`Could not claim payment notification (${claimError.code || 'database error'})`);
  if (!claimed) return false;

  const sent = await notifyPaymentSubmission(submissionId);
  if (!sent) return false;

  const { error: updateError } = await supabase
    .from('driver_payment_submissions')
    .update({ admin_notified_at: new Date().toISOString() })
    .eq('id', submissionId)
    .eq('driver_id', driverId)
    .eq('status', 'PENDING');
  if (updateError) throw new Error(`Could not record payment notification (${updateError.code || 'database error'})`);
  return true;
}

async function handleGet(req, res, driver) {
  const { error: batchError } = await supabase.rpc('create_daily_driver_settlements');
  if (batchError) {
    console.error('daily driver settlement generation failed:', batchError.code, batchError.message);
  }
  const state = await loadPaymentState(driver);
  state.settlementBatchError = batchError
    ? 'สรุปค่าธรรมเนียมไม่สำเร็จ โปรดลองใหม่หรือติดต่อแอดมิน'
    : null;
  if (state.promptpayReady) {
    state.depositQr = driver.deposit_status === 'UNPAID' && !state.pendingDeposit
      ? await createPromptPayQr(getPromptPayId(), state.depositAmountSatang)
      : null;
    state.feeQr = state.openFeeSatang > 0 && !state.pendingFee
      ? await createPromptPayQr(getPromptPayId(), state.openFeeSatang)
      : null;
    state.refundQr = null;
  }
  return res.json(state);
}

async function handleRetryNotification(req, res, driver) {
  const submissionId = Number(req.body?.submissionId);
  if (!Number.isSafeInteger(submissionId) || submissionId <= 0) {
    return res.status(400).json({ error: 'รหัสรายการชำระเงินไม่ถูกต้อง' });
  }

  const { data: submission, error } = await supabase
    .from('driver_payment_submissions')
    .select('id, status, admin_notification_attempted_at, admin_notified_at')
    .eq('id', submissionId)
    .eq('driver_id', driver.id)
    .maybeSingle();
  if (error) throw new Error(`Could not load payment notification retry (${error.code || 'database error'})`);
  if (!submission) return res.status(404).json({ error: 'ไม่พบรายการชำระเงินนี้' });
  if (submission.status !== 'PENDING') {
    return res.status(409).json({ error: 'รายการนี้ไม่ได้อยู่ระหว่างรอตรวจสอบแล้ว' });
  }
  if (submission.admin_notified_at) {
    return res.status(409).json({ error: 'ส่งรายการแจ้งแอดมินแล้ว กรุณารอผลตรวจสอบ' });
  }

  const attemptedAt = Date.parse(submission.admin_notification_attempted_at || '');
  const retryInSeconds = Number.isFinite(attemptedAt)
    ? Math.ceil((attemptedAt + 60000 - Date.now()) / 1000)
    : 0;
  if (retryInSeconds > 0) {
    return res.status(429).json({ error: `กรุณารออีก ${retryInSeconds} วินาทีก่อนลองแจ้งแอดมินอีกครั้ง` });
  }

  let notificationSent = false;
  try {
    notificationSent = await sendPaymentNotification(driver.id, submissionId);
  } catch (notificationError) {
    console.error('payment admin notification retry failed:', notificationError.message);
    return res.status(502).json({ error: 'ส่งแจ้งเตือน LINE ไม่สำเร็จ กรุณาลองอีกครั้งภายหลัง' });
  }
  if (!notificationSent) {
    return res.status(429).json({ error: 'มีคำขอส่งแจ้งเตือนนี้อยู่แล้ว กรุณารอสักครู่' });
  }

  return res.json({ ok: true, message: 'ส่งแจ้งเตือนรายการเดิมให้แอดมินทาง LINE แล้ว' });
}

async function handlePost(req, res, driver) {
  const kind = String(req.body?.kind || '');
  if (kind === 'RETRY_NOTIFICATION') return handleRetryNotification(req, res, driver);
  if (!['DEPOSIT', 'FEE', 'DEPOSIT_REFUND'].includes(kind)) {
    return res.status(400).json({ error: 'ประเภทรายการไม่ถูกต้อง' });
  }
  if (!getPromptPayId()) {
    return res.status(503).json({ error: 'ระบบ PromptPay ยังไม่ได้ตั้งค่า กรุณาติดต่อแอดมิน' });
  }
  if (kind === 'FEE') {
    const { error: batchError } = await supabase.rpc('create_daily_driver_settlements');
    if (batchError) {
      console.error('fee batch generation failed:', batchError.message);
      return res.status(500).json({ error: 'สรุปค่าธรรมเนียมไม่สำเร็จ' });
    }
  }

  let proofPath = null;
  if (kind !== 'DEPOSIT_REFUND') {
    let proof;
    try {
      proof = decodeProof(req.body?.mimeType, req.body?.data);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    proofPath = `${driver.id}/${randomUUID()}.${proof.ext}`;
    const { error: uploadError } = await supabase.storage
      .from(PROOF_BUCKET)
      .upload(proofPath, proof.buffer, { contentType: req.body.mimeType, upsert: false });
    if (uploadError) {
      console.error('payment proof upload failed:', uploadError.message);
      return res.status(500).json({ error: 'อัปโหลดสลิปไม่สำเร็จ' });
    }
  }

  const { data, error } = await supabase.rpc('submit_driver_payment', {
    p_driver_id: driver.id,
    p_kind: kind,
    p_proof_path: proofPath
  });
  if (error) {
    if (proofPath) {
      const { error: removeError } = await supabase.storage.from(PROOF_BUCKET).remove([proofPath]);
      if (removeError) console.error('orphan payment proof cleanup failed:', removeError.message);
    }
    console.error('payment submission failed:', error.message);
    const message = {
      'deposit payment is not available': 'ไม่สามารถส่งชำระเงินประกันในสถานะนี้ได้',
      'fee payment is already pending review': 'มีรายการค่าธรรมเนียมรอตรวจสอบอยู่แล้ว',
      'no fee is due': 'ไม่มียอดค่าธรรมเนียมที่ต้องชำระ',
      'deposit refund is not available': 'ไม่สามารถขอคืนเงินประกันในสถานะนี้ได้',
      'unpaid fee exists': 'กรุณาชำระค่าธรรมเนียมค้างก่อนขอคืนเงินประกัน',
      'unsettled fee exists': 'มียอดงานที่ยังไม่สรุป กรุณารอสรุปยอดก่อนขอคืนเงินประกัน',
      'payment is pending review': 'มีรายการรอตรวจสอบ กรุณารอผลก่อนทำรายการใหม่'
    }[error.message];
    return res.status(409).json({ error: message || 'ไม่สามารถส่งรายการนี้ได้ กรุณาตรวจสอบสถานะแล้วลองใหม่' });
  }

  const submission = data?.[0];
  if (!submission?.submission_id) {
    return res.status(500).json({ error: 'บันทึกรายการชำระเงินไม่สำเร็จ' });
  }

  let notificationSent = false;
  try {
    notificationSent = await sendPaymentNotification(driver.id, submission.submission_id);
  } catch (notificationError) {
    console.error('payment admin notification failed:', notificationError.message);
  }

  return res.status(201).json({
    ok: true,
    amountSatang: submission.amount_satang,
    notificationSent,
    message: notificationSent
      ? 'ส่งรายการให้แอดมินตรวจสอบแล้ว'
      : 'บันทึกสลิปแล้ว แต่ส่งแจ้งเตือนเข้า LINE ไม่สำเร็จ กรุณาติดต่อแอดมิน'
  });
}

export default async function handler(req, res) {
  const r = await getDriverFromRequest(req);
  if (r.error) return res.status(r.status).json({ error: r.error });

  try {
    if (req.method === 'GET') return await handleGet(req, res, r.driver);
    if (req.method === 'POST') return await handlePost(req, res, r.driver);
    return res.status(405).json({ error: 'method not allowed' });
  } catch (error) {
    console.error('driver payment request failed:', error.message);
    return res.status(500).json({ error: 'ดำเนินการด้านการชำระเงินไม่สำเร็จ' });
  }
}
