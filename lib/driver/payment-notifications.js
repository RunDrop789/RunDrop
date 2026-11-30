import { supabase } from '../supabase.js';
import {
  completeDriverLineMessages,
  getSettlementOrderIds,
  reserveDriverLineMessages
} from './line-message-budget.js';
import { sendWebPushToLineUser } from '../webPush.js';

const LINE_PUSH_URL = 'https://api.line.me/v2/bot/message/push';
const PROOF_BUCKET = 'driver-payment-proofs';
const DECISION_LABELS = {
  DEPOSIT: 'ค่าประกันคนขับ',
  FEE: 'ค่าธรรมเนียมงาน',
  DEPOSIT_REFUND: 'ขอคืนค่าประกัน'
};

async function push(to, messages) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken) throw new Error('LINE_CHANNEL_ACCESS_TOKEN is not configured');
  const response = await fetch(LINE_PUSH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ to, messages })
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    const error = new Error(`LINE push failed (${response.status}): ${detail}`);
    error.status = response.status;
    throw error;
  }
}

async function pushBudgetedDriver(to, driverId, eventType, eventId, orderIds, messages) {
  const reservations = await reserveDriverLineMessages(eventType, eventId, [driverId], orderIds);
  if (!reservations.length) {
    console.info(`Driver LINE ${eventType.toLowerCase()} notice skipped: no remaining order message budget`);
    return false;
  }

  const reservationId = reservations[0].reservation_id;
  try {
    await push(to, messages);
  } catch (error) {
    if (error.status && error.status < 500) {
      await completeDriverLineMessages([reservationId], 'FAILED');
    }
    throw error;
  }

  await completeDriverLineMessages([reservationId], 'SENT');
  return true;
}

function paymentAction(decision, submissionId, label, style) {
  return {
    type: 'button',
    style,
    action: {
      type: 'postback',
      label,
      data: `action=payment_${decision}&submissionId=${encodeURIComponent(submissionId)}`
    }
  };
}

export async function notifyPaymentSubmission(submissionId) {
  const adminUserId = process.env.DRIVER_ADMIN_LINE_USER_ID;
  if (!adminUserId) throw new Error('DRIVER_ADMIN_LINE_USER_ID is not configured');

  const { data: submission, error: submissionError } = await supabase
    .from('driver_payment_submissions')
    .select('id, driver_id, kind, amount_satang, proof_path, status')
    .eq('id', submissionId)
    .maybeSingle();
  if (submissionError) throw new Error(`Could not load payment submission (${submissionError.code || 'database error'})`);
  if (!submission || submission.status !== 'PENDING') return false;

  const { data: driver, error: driverError } = await supabase
    .from('drivers')
    .select('name, phone, plate_number')
    .eq('id', submission.driver_id)
    .maybeSingle();
  if (driverError) throw new Error(`Could not load payment driver (${driverError.code || 'database error'})`);
  if (!driver) throw new Error('Payment driver not found');

  const contents = [
    { type: 'text', text: 'ตรวจสอบรายการชำระเงิน', weight: 'bold', size: 'lg', color: '#166534' },
    { type: 'text', text: `ประเภท: ${DECISION_LABELS[submission.kind]}`, size: 'sm' },
    { type: 'text', text: `คนขับ: ${driver.name} · ${driver.phone}`, wrap: true, size: 'sm' },
    { type: 'text', text: `ทะเบียน: ${driver.plate_number || '-'}`, size: 'sm' },
    { type: 'text', text: `ยอด: ${(submission.amount_satang / 100).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท`, weight: 'bold', size: 'sm' }
  ];

  if (submission.proof_path) {
    const { data: proof, error: proofError } = await supabase.storage
      .from(PROOF_BUCKET)
      .createSignedUrl(submission.proof_path, 60 * 60);
    if (proofError) throw new Error(`Could not create payment proof link (${proofError.message})`);
    contents.push({
      type: 'button',
      style: 'link',
      height: 'sm',
      action: { type: 'uri', label: 'ดูสลิป', uri: proof.signedUrl }
    });
  }
  if (submission.kind === 'DEPOSIT_REFUND') {
    contents.push({
      type: 'text',
      text: 'กดอนุมัติเฉพาะหลังจากโอนเงินคืนให้คนขับแล้ว',
      wrap: true,
      size: 'xs',
      color: '#b45309'
    });
  }

  const message = {
    type: 'flex',
    altText: `ตรวจสอบ${DECISION_LABELS[submission.kind]}ของ ${driver.name}`,
    contents: {
      type: 'bubble',
      size: 'mega',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', contents },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          paymentAction('approve', submission.id, 'อนุมัติ', 'primary'),
          paymentAction('reject', submission.id, 'ปฏิเสธ', 'secondary')
        ]
      }
    }
  };

  await push(adminUserId, [message]);
  return true;
}

export async function notifyDriverPaymentReview(submission, driverLineUserId, driverId, orderIds = []) {
  if (!driverLineUserId) return;
  const kindLabel = DECISION_LABELS[submission.kind] || 'รายการชำระเงิน';
  const approved = submission.status === 'APPROVED';
  const approvedFeeAmount = submission.applied_amount_satang ?? submission.amount_satang;
  const text = approved
    ? `แอดมินอนุมัติ${kindLabel}แล้ว จำนวน ${((submission.kind === 'FEE' ? approvedFeeAmount : submission.amount_satang) / 100).toLocaleString('th-TH', { minimumFractionDigits: 2 })} บาท`
    : `แอดมินปฏิเสธ${kindLabel}${submission.rejection_reason ? `: ${submission.rejection_reason}` : ''} กรุณาตรวจสอบและส่งรายการใหม่`;
  const messages = [{ type: 'text', text }];

  const pushResult = await sendWebPushToLineUser(driverLineUserId, 'driver', {
    title: approved ? 'ตรวจสอบการชำระเงินแล้ว' : 'ตรวจสอบการชำระเงินไม่ผ่าน',
    body: approved ? 'การชำระเงินได้รับอนุมัติแล้ว' : 'กรุณาเปิด RunDrop เพื่อตรวจสอบรายละเอียดและส่งใหม่',
    url: '/driver.html', tag: `payment-review-${submission.id}`
  });
  if (pushResult.sent > 0) return true;

  if (submission.kind !== 'FEE') {
    await push(driverLineUserId, messages);
    return true;
  }
  if (!orderIds.length) throw new Error('Fee payment has no related orders for its LINE message budget');

  return pushBudgetedDriver(
    driverLineUserId,
    driverId,
    'PAYMENT_REVIEW',
    submission.id,
    orderIds,
    messages
  );
}

export async function notifyDriverDailySettlement(driverLineUserId, settlement) {
  if (!driverLineUserId) throw new Error('Driver LINE user ID is missing');
  const orderIds = await getSettlementOrderIds(settlement.id, settlement.driver_id);
  if (!orderIds.length) throw new Error(`Settlement ${settlement.id} has no fee ledger orders`);
  const amount = (settlement.amount_satang / 100).toLocaleString('th-TH', { minimumFractionDigits: 2 });
  const overdue = Date.parse(settlement.due_at) <= Date.now();
  const pushResult = await sendWebPushToLineUser(driverLineUserId, 'driver', {
    title: overdue ? 'มีค่าธรรมเนียมค้างชำระ' : 'สรุปค่าธรรมเนียมประจำวัน',
    body: `ยอด ${amount} บาท · เปิด RunDrop เพื่อดูรายละเอียด`, url: '/driver.html',
    tag: `settlement-${settlement.id}`
  });
  if (pushResult.sent > 0) return true;
  return pushBudgetedDriver(driverLineUserId, settlement.driver_id, 'DAILY_SETTLEMENT', settlement.id, orderIds, [{
    type: 'text',
    text: overdue
      ? `มียอดค่าธรรมเนียมค้างจากวันที่ ${settlement.settlement_date} จำนวน ${amount} บาท กรุณาชำระเพื่อเปิดรับงานต่อ`
      : `สรุปค่าธรรมเนียมประจำวันที่ ${settlement.settlement_date}: ${amount} บาท กรุณาชำระภายในเที่ยงคืนเพื่อรับงานต่อเนื่อง`
  }]);
}
