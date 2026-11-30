import { createHmac, timingSafeEqual } from 'node:crypto';
import { supabase } from '../lib/supabase.js';
import { notifyDriverPaymentReview } from '../lib/driver/payment-notifications.js';
import { getPaymentOrderIds } from '../lib/driver/line-message-budget.js';
import { getDriverEligibility, setDriverOffline } from '../lib/driver/eligibility.js';
import { totalOutstandingFeeSatang } from '../lib/driver/fee-policy.js';
import { getDriverFeeLedger } from '../lib/driver/fee-ledger.js';
import { parseFeePaymentAmountSatang } from '../lib/driver/fee-payment-amount.js';
import { tierFor } from '../lib/tiers.js';
import { sendWebPushToLineUser } from '../lib/webPush.js';
import { notifyCustomerOrderStatus } from '../lib/orderPushNotifications.js';

const LINE_REPLY_URL = 'https://api.line.me/v2/bot/message/reply';
const REQUIRED_DOC_TYPES = ['id_card', 'driver_license', 'criminal_record', 'selfie'];
const MAX_REASON_LENGTH = 250;
const REJECTION_SESSION_MS = 15 * 60 * 1000;
const FEE_REVIEW_SESSION_MS = 15 * 60 * 1000;
const DRIVER_LIFF_ID = '2012603605-C9Lh060m';

export const config = {
  api: { bodyParser: false }
};

async function getRawBody(req) {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (typeof req.rawBody === 'string') return Buffer.from(req.rawBody);

  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function hasValidSignature(rawBody, signature, channelSecret) {
  if (typeof signature !== 'string' || !signature) return false;
  const expected = createHmac('sha256', channelSecret).update(rawBody).digest();
  let actual;
  try {
    actual = Buffer.from(signature, 'base64');
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function reply(replyToken, content) {
  if (!replyToken) return;
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken) throw new Error('LINE_CHANNEL_ACCESS_TOKEN is not configured');

  const message = typeof content === 'string'
    ? { type: 'text', text: content }
    : content;
  const response = await fetch(LINE_REPLY_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      replyToken,
      messages: [message]
    })
  });
  if (!response.ok) throw new Error(`LINE reply failed (${response.status})`);
}

async function updateLineFollower(event) {
  const lineUserId = event.source?.userId;
  if (!lineUserId) return;

  const { error } = await supabase
    .from('line_followers')
    .upsert({
      line_user_id: lineUserId,
      is_following: event.type === 'follow',
      updated_at: new Date().toISOString()
    }, { onConflict: 'line_user_id' });
  if (error) throw new Error(`Could not update LINE follower state (${error.code || 'database error'})`);
}

function driverAcceptanceConfirmation(order) {
  const trackingCode = String(order.tracking_code || `#${order.id}`);
  return {
    type: 'flex',
    altText: `ยืนยันรับงาน ${trackingCode}`,
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'md',
        contents: [
          { type: 'text', text: 'ยืนยันรับงานนี้หรือไม่?', weight: 'bold', size: 'lg', color: '#166534' },
          { type: 'text', text: `งาน ${trackingCode}`, size: 'sm' },
          { type: 'text', text: `ค่าจ้าง ${Number(order.price).toLocaleString('th-TH')} บาท`, weight: 'bold', size: 'md', color: '#16a34a' }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#16a34a',
            action: {
              type: 'postback',
              label: 'ยืนยันรับงาน',
              data: `action=driver_accept_confirm&orderId=${encodeURIComponent(order.id)}`,
              displayText: `ยืนยันรับงาน ${trackingCode}`
            }
          },
          {
            type: 'button',
            style: 'secondary',
            action: {
              type: 'postback',
              label: 'ไม่รับงาน',
              data: `action=driver_accept_cancel&orderId=${encodeURIComponent(order.id)}`
            }
          }
        ]
      }
    }
  };
}

function driverAcceptedMessage(order) {
  const trackingCode = String(order.tracking_code || `#${order.id}`);
  return {
    type: 'flex',
    altText: `รับงาน ${trackingCode} แล้ว`,
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'md',
        contents: [
          { type: 'text', text: 'รับงานเรียบร้อยแล้ว', weight: 'bold', size: 'lg', color: '#166534' },
          { type: 'text', text: `งาน ${trackingCode}`, size: 'sm' },
          { type: 'text', text: `ค่าจ้าง ${Number(order.price).toLocaleString('th-TH')} บาท`, weight: 'bold', size: 'md', color: '#16a34a' }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        contents: [{
          type: 'button',
          style: 'primary',
          color: '#16a34a',
          action: {
            type: 'uri',
            label: 'เปิดหน้าคนขับ',
            uri: `https://liff.line.me/${DRIVER_LIFF_ID}?orderId=${encodeURIComponent(order.id)}`
          }
        }]
      }
    }
  };
}

async function loadLineAcceptanceContext(lineUserId, orderId) {
  if (!lineUserId) return { error: 'ไม่พบ LINE account ของผู้ขับ' };
  const { data: driver, error: driverError } = await supabase
    .from('drivers')
    .select('id, name, status, is_online, deposit_status, vehicle_type')
    .eq('line_user_id', lineUserId)
    .maybeSingle();
  if (driverError) throw new Error(`Could not load LINE driver (${driverError.code || 'database error'})`);
  if (!driver || driver.status !== 'APPROVED') return { error: 'ไม่พบบัญชีคนขับที่อนุมัติสำหรับ LINE นี้' };

  const { data: order, error: orderError } = await supabase
    .from('orders')
    .select('id, tracking_code, price, vehicle_type, status, driver_id')
    .eq('id', orderId)
    .maybeSingle();
  if (orderError) throw new Error(`Could not load LINE job (${orderError.code || 'database error'})`);
  if (['ACCEPTED', 'PICKED_UP'].includes(order?.status) && String(order.driver_id) === String(driver.id)) {
    return { driver, order, alreadyAccepted: true };
  }
  if (!order || order.status !== 'NEW' || order.driver_id != null) {
    return { error: 'งานนี้ถูกรับไปแล้วหรือไม่พร้อมรับ' };
  }
  if (tierFor(order.vehicle_type, driver.vehicle_type) === 0) {
    return { error: 'ประเภทรถของคุณไม่สามารถรับงานนี้ได้' };
  }
  if (!driver.is_online) return { error: 'กรุณาเปิดพร้อมรับงานในหน้าคนขับก่อน' };

  const eligibility = await getDriverEligibility(driver);
  if (eligibility.error) throw new Error('Could not check LINE driver eligibility');
  if (!eligibility.canAccept) {
    await setDriverOffline(driver.id);
    return { error: eligibility.message };
  }

  return { driver, order };
}

async function handleDriverAcceptPostback(event) {
  const params = new URLSearchParams(event.postback?.data || '');
  const action = params.get('action');
  if (!['driver_accept', 'driver_accept_confirm', 'driver_accept_cancel'].includes(action)) return false;

  const orderId = Number(params.get('orderId'));
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    await reply(event.replyToken, 'รหัสงานไม่ถูกต้อง');
    return true;
  }
  if (action === 'driver_accept_cancel') {
    await reply(event.replyToken, 'ยกเลิกการรับงานแล้ว งานยังเปิดให้คนขับคนอื่นรับได้');
    return true;
  }

  const context = await loadLineAcceptanceContext(event.source?.userId, orderId);
  if (context.error) {
    await reply(event.replyToken, context.error);
    return true;
  }
  if (context.alreadyAccepted) {
    await reply(event.replyToken, driverAcceptedMessage(context.order));
    return true;
  }
  if (action === 'driver_accept') {
    await reply(event.replyToken, driverAcceptanceConfirmation(context.order));
    return true;
  }

  const { data: acceptedOrder, error } = await supabase.rpc('accept_driver_order', {
    p_driver_id: context.driver.id,
    p_order_id: orderId
  });
  if (error) {
    if (error.message.includes('fee payment required') || error.message.includes('deposit payment required')) {
      await setDriverOffline(context.driver.id);
      const eligibility = await getDriverEligibility(context.driver);
      await reply(event.replyToken, eligibility.message || 'กรุณาชำระยอดค้างก่อนรับงาน');
      return true;
    }
    if (error.message.includes('job is no longer available')) {
      await reply(event.replyToken, 'งานนี้ถูกรับไปแล้ว');
      return true;
    }
    if (error.message.includes('maximum active jobs reached')) {
      await reply(event.replyToken, 'รับได้สูงสุด 2 งานพร้อมกัน กรุณาทำงานที่รับไว้ให้เสร็จก่อน');
      return true;
    }
    if (error.message.includes('driver is offline')) {
      await reply(event.replyToken, 'กรุณาเปิดพร้อมรับงานในหน้าคนขับก่อน');
      return true;
    }
    throw new Error(`Could not accept LINE job (${error.code || 'database error'})`);
  }
  if (!acceptedOrder) {
    await reply(event.replyToken, 'งานนี้ถูกรับไปแล้ว');
    return true;
  }

  try { await notifyCustomerOrderStatus(orderId, 'ACCEPTED'); }
  catch (pushError) { console.error('customer accepted-order Web Push failed:', pushError.message); }
  await reply(event.replyToken, driverAcceptedMessage(acceptedOrder));
  return true;
}

async function getPendingDriver(driverId) {
  const { data: driver, error } = await supabase
    .from('drivers')
    .select('id, name, status, line_user_id')
    .eq('id', driverId)
    .maybeSingle();
  if (error) throw new Error(`Could not load driver review (${error.code || 'database error'})`);
  if (!driver) return { error: 'ไม่พบใบสมัครนี้' };
  if (driver.status !== 'PENDING') return { driver, error: 'ใบสมัครนี้ได้รับการตรวจสอบไปแล้ว' };

  const { data: documents, error: documentsError } = await supabase
    .from('driver_documents')
    .select('doc_type')
    .eq('driver_id', driverId);
  if (documentsError) throw new Error(`Could not check driver documents (${documentsError.code || 'database error'})`);
  const submittedTypes = new Set((documents || []).map(document => document.doc_type));
  if (!REQUIRED_DOC_TYPES.every(type => submittedTypes.has(type))) {
    return { driver, error: 'เอกสารยังไม่ครบ ไม่สามารถตรวจสอบใบสมัครได้' };
  }

  return { driver };
}

async function handleApproval(event, adminUserId, driverId) {
  const { driver, error } = await getPendingDriver(driverId);
  if (error) return reply(event.replyToken, error);

  const { data: updated, error: updateError } = await supabase
    .from('drivers')
    .update({ status: 'APPROVED', reviewed_at: new Date().toISOString(), reject_reason: null })
    .eq('id', driverId)
    .eq('status', 'PENDING')
    .select('id')
    .maybeSingle();
  if (updateError) throw new Error(`Could not approve driver (${updateError.code || 'database error'})`);
  if (!updated) return reply(event.replyToken, 'สถานะใบสมัครเปลี่ยนไปแล้ว กรุณาตรวจสอบใหม่');

  const { error: sessionDeleteError } = await supabase
    .from('driver_review_sessions')
    .delete()
    .eq('admin_line_user_id', adminUserId);
  if (sessionDeleteError) {
    throw new Error(`Could not clear approval session (${sessionDeleteError.code || 'database error'})`);
  }
  try {
    await sendWebPushToLineUser(driver.line_user_id, 'driver', {
      title: 'สมัครคนขับ RunDrop ผ่านแล้ว', body: 'เปิด RunDrop เพื่อเริ่มตั้งค่าบัญชีและรับงาน',
      url: '/driver.html', tag: `driver-approved-${driverId}`
    });
  } catch (pushError) { console.error('driver approval Web Push failed:', pushError.message); }
  return reply(event.replyToken, `อนุมัติใบสมัครของ ${driver.name} แล้ว`);
}

async function handleRejectionStart(event, adminUserId, driverId) {
  const { driver, error } = await getPendingDriver(driverId);
  if (error) return reply(event.replyToken, error);

  const { error: sessionError } = await supabase
    .from('driver_review_sessions')
    .upsert({
      admin_line_user_id: adminUserId,
      driver_id: String(driverId),
      expires_at: new Date(Date.now() + REJECTION_SESSION_MS).toISOString()
    }, { onConflict: 'admin_line_user_id' });
  if (sessionError) throw new Error(`Could not start rejection review (${sessionError.code || 'database error'})`);

  return reply(event.replyToken, `พิมพ์เหตุผล Reject สำหรับใบสมัครของ ${driver.name} ภายใน 15 นาที (ไม่เกิน ${MAX_REASON_LENGTH} ตัวอักษร) หรือพิมพ์ ยกเลิก`);
}

async function handleDriverProfilePostback(event) {
  const params = new URLSearchParams(event.postback?.data || '');
  const action = params.get('action');
  if (!['driver_profile_approve', 'driver_profile_reject'].includes(action)) return false;
  const requestId = Number(params.get('requestId'));
  if (!Number.isSafeInteger(requestId) || requestId <= 0) {
    await reply(event.replyToken, 'รหัสคำขอแก้ไขไม่ถูกต้อง');
    return true;
  }
  const { data: change, error } = await supabase
    .from('driver_profile_change_requests')
    .select('*').eq('id', requestId).maybeSingle();
  if (error) throw new Error(`Could not load profile change request (${error.code || 'database error'})`);
  if (!change || change.status !== 'PENDING') {
    await reply(event.replyToken, 'คำขอนี้ถูกตรวจสอบไปแล้วหรือไม่พบคำขอ');
    return true;
  }
  const { data: driver, error: driverError } = await supabase
    .from('drivers').select('id, line_user_id, name, phone, vehicle_type, plate_number').eq('id', change.driver_id).maybeSingle();
  if (driverError || !driver) throw new Error(`Could not load profile change driver (${driverError?.code || 'not found'})`);

  if (action === 'driver_profile_reject') {
    const { error: rejectError } = await supabase
      .from('driver_profile_change_requests')
      .update({ status: 'REJECTED', review_reason: 'แอดมินไม่อนุมัติคำขอแก้ไข', reviewed_at: new Date().toISOString() })
      .eq('id', requestId).eq('status', 'PENDING');
    if (rejectError) throw new Error(`Could not reject profile change (${rejectError.code || 'database error'})`);
    if (change.storage_path) await supabase.storage.from('driver-docs').remove([change.storage_path]);
    try {
      await sendWebPushToLineUser(driver.line_user_id, 'driver', {
        title: 'คำขอแก้ไขข้อมูลคนขับ', body: 'แอดมินไม่อนุมัติคำขอ กรุณาติดต่อแอดมิน',
        url: '/driver.html', tag: `driver-profile-rejected-${requestId}`
      });
    } catch (pushError) { console.error('driver profile rejection push failed:', pushError.message); }
    await reply(event.replyToken, `Reject คำขอแก้ไขข้อมูล Driver #${driver.id} แล้ว`);
    return true;
  }

  let previousDocuments = [];
  if (change.doc_type && change.storage_path) {
    const { data, error: previousError } = await supabase
      .from('driver_documents').select('id, storage_path')
      .eq('driver_id', driver.id).eq('doc_type', change.doc_type);
    if (previousError) throw new Error(`Could not load previous driver document (${previousError.code || 'database error'})`);
    previousDocuments = (data || []).filter(document => document.storage_path !== change.storage_path);
  }
  const driverChanges = { name: change.name, phone: change.phone };
  if (change.vehicle_type) driverChanges.vehicle_type = change.vehicle_type;
  if (change.plate_number) driverChanges.plate_number = change.plate_number;
  if (change.doc_type && change.storage_path) {
    const { data: alreadyInserted, error: stagedDocumentError } = await supabase.from('driver_documents')
      .select('id').eq('driver_id', driver.id).eq('storage_path', change.storage_path).maybeSingle();
    if (stagedDocumentError) {
      throw new Error(`Could not check staged driver document (${stagedDocumentError.code || 'database error'})`);
    }
    if (!alreadyInserted) {
      const { error: insertDocumentError } = await supabase.from('driver_documents').insert([{
        driver_id: driver.id, doc_type: change.doc_type, storage_path: change.storage_path
      }]);
      if (insertDocumentError) {
        throw new Error(`Could not approve driver document (${insertDocumentError.code || 'database error'})`);
      }
    }
  }
  const { error: updateDriverError } = await supabase.from('drivers').update(driverChanges).eq('id', driver.id);
  if (updateDriverError) throw new Error(`Could not update driver profile (${updateDriverError.code || 'database error'})`);
  const { data: approvedChange, error: approveError } = await supabase
    .from('driver_profile_change_requests')
    .update({ status: 'APPROVED', reviewed_at: new Date().toISOString(), review_reason: null })
    .eq('id', requestId).eq('status', 'PENDING')
    .select('id').maybeSingle();
  if (approveError || !approvedChange) {
    await supabase.from('drivers').update({ name: driver.name, phone: driver.phone, vehicle_type: driver.vehicle_type, plate_number: driver.plate_number }).eq('id', driver.id);
    if (approveError) throw new Error(`Could not approve profile change (${approveError.code || 'database error'})`);
    await reply(event.replyToken, 'คำขอนี้ถูกตรวจสอบไปแล้ว กรุณาโหลดคำขอใหม่');
    return true;
  }
  if (previousDocuments.length) {
    await supabase.storage.from('driver-docs').remove(previousDocuments.map(document => document.storage_path));
    await supabase.from('driver_documents').delete().in('id', previousDocuments.map(document => document.id));
  }
  try {
    await sendWebPushToLineUser(driver.line_user_id, 'driver', {
      title: 'ข้อมูลคนขับได้รับการอนุมัติ', body: 'แอดมินอนุมัติการแก้ไขข้อมูลแล้ว',
      url: '/driver.html', tag: `driver-profile-approved-${requestId}`
    });
  } catch (pushError) { console.error('driver profile approval push failed:', pushError.message); }
  await reply(event.replyToken, `อนุมัติการแก้ไขข้อมูล Driver #${driver.id} แล้ว`);
  return true;
}

async function handlePostback(event, adminUserId) {
  const params = new URLSearchParams(event.postback?.data || '');
  const action = params.get('action');
  const { error: clearFeeSessionError } = await supabase
    .from('driver_payment_review_sessions')
    .delete()
    .eq('admin_line_user_id', adminUserId);
  if (clearFeeSessionError) {
    throw new Error(`Could not clear previous fee review session (${clearFeeSessionError.code || 'database error'})`);
  }
  if (action === 'payment_approve' || action === 'payment_reject') {
    const submissionId = Number(params.get('submissionId'));
    if (!Number.isSafeInteger(submissionId) || submissionId <= 0) {
      return reply(event.replyToken, 'รหัสรายการชำระเงินไม่ถูกต้อง');
    }
    return handlePaymentDecision(event, adminUserId, submissionId, action === 'payment_approve');
  }

  const { error: clearRejectionSessionError } = await supabase
    .from('driver_review_sessions')
    .delete()
    .eq('admin_line_user_id', adminUserId);
  if (clearRejectionSessionError) {
    throw new Error(`Could not clear previous rejection session (${clearRejectionSessionError.code || 'database error'})`);
  }

  const driverId = Number(params.get('driverId'));
  if (!Number.isSafeInteger(driverId) || driverId <= 0) {
    return reply(event.replyToken, 'รหัสใบสมัครไม่ถูกต้อง');
  }

  if (action === 'approve') return handleApproval(event, adminUserId, driverId);
  if (action === 'reject') return handleRejectionStart(event, adminUserId, driverId);
}

async function handleAdminAccessPostback(event, adminUserId) {
  const params = new URLSearchParams(event.postback?.data || '');
  const action = params.get('action');
  if (!['admin_access_approve', 'admin_access_reject'].includes(action)) return false;
  const lineUserId = params.get('lineUserId');
  if (!lineUserId || lineUserId.length > 100) {
    await reply(event.replyToken, 'ข้อมูลคำขอเข้าใช้ Admin ไม่ถูกต้อง');
    return true;
  }
  const { data: request, error } = await supabase.from('admin_access_requests')
    .select('line_user_id,name,phone,status').eq('line_user_id', lineUserId).maybeSingle();
  if (error) throw new Error(`Could not load admin access request (${error.code || 'database error'})`);
  if (!request || request.status !== 'PENDING') {
    await reply(event.replyToken, 'คำขอนี้ถูกจัดการไปแล้ว หรือไม่พบคำขอ');
    return true;
  }
  if (action === 'admin_access_approve') {
    const { error: grantError } = await supabase.from('admin_users').upsert({
      line_user_id: request.line_user_id, name: request.name, phone: request.phone, approved_by: adminUserId
    }, { onConflict: 'line_user_id' });
    if (grantError) throw new Error(`Could not grant admin access (${grantError.code || 'database error'})`);
  }
  const { error: updateError } = await supabase.from('admin_access_requests')
    .update({ status: action === 'admin_access_approve' ? 'APPROVED' : 'REJECTED', reviewed_at: new Date().toISOString() })
    .eq('line_user_id', lineUserId).eq('status', 'PENDING');
  if (updateError) throw new Error(`Could not update admin access request (${updateError.code || 'database error'})`);
  await reply(event.replyToken, action === 'admin_access_approve'
    ? `อนุมัติให้ ${request.name} เข้าใช้หน้า Admin แล้ว`
    : `ปฏิเสธคำขอเข้าใช้ Admin ของ ${request.name} แล้ว`);
  return true;
}

async function handlePaymentDecision(event, adminUserId, submissionId, approved) {
  const { data: pendingSubmission, error: pendingSubmissionError } = await supabase
    .from('driver_payment_submissions')
    .select('id, driver_id, kind, amount_satang, status')
    .eq('id', submissionId)
    .maybeSingle();
  if (pendingSubmissionError) {
    throw new Error(`Could not load payment before review (${pendingSubmissionError.code || 'database error'})`);
  }
  if (!pendingSubmission) return reply(event.replyToken, 'ไม่พบรายการชำระเงินนี้');
  if (pendingSubmission.status !== 'PENDING') return reply(event.replyToken, 'รายการนี้ได้รับการตรวจสอบไปแล้ว');
  if (approved && pendingSubmission.kind === 'FEE') {
    return startFeePaymentReview(event, adminUserId, pendingSubmission);
  }

  return reviewPaymentSubmission(event, adminUserId, pendingSubmission, approved, null);
}

function formatFeeAmount(satang) {
  return (Number(satang) / 100).toLocaleString('th-TH', { minimumFractionDigits: 2 });
}

async function startFeePaymentReview(event, adminUserId, submission) {
  const { error } = await supabase
    .from('driver_payment_review_sessions')
    .upsert({
      admin_line_user_id: adminUserId,
      submission_id: submission.id,
      expires_at: new Date(Date.now() + FEE_REVIEW_SESSION_MS).toISOString()
    }, { onConflict: 'admin_line_user_id' });
  if (error) throw new Error(`Could not start fee payment review (${error.code || 'database error'})`);

  return reply(
    event.replyToken,
    `พิมพ์จำนวนเงินบาทที่รับเงินจริง เพื่อหักจากยอดค่าธรรมเนียม (สูงสุด ${formatFeeAmount(submission.amount_satang)} บาท) ภายใน 15 นาที หรือพิมพ์ ยกเลิก`
  );
}

async function reviewPaymentSubmission(event, adminUserId, paymentSubmission, approved, deductAmountSatang) {
  const feeOrderIds = paymentSubmission.kind === 'FEE'
    ? await getPaymentOrderIds(paymentSubmission.driver_id)
    : [];

  const { data, error } = await supabase.rpc('review_driver_payment_submission', {
    p_submission_id: paymentSubmission.id,
    p_approve: approved,
    p_reason: approved ? null : 'สลิปไม่ถูกต้องหรือยอดโอนไม่ตรง',
    p_admin_line_user_id: adminUserId,
    p_deduct_amount_satang: deductAmountSatang
  });
  if (error) throw new Error(`Could not review payment submission (${error.code || 'database error'})`);

  const result = data?.[0];
  if (!result || result.result === 'NOT_FOUND') {
    await reply(event.replyToken, 'ไม่พบรายการชำระเงินนี้');
    return 'NOT_FOUND';
  }
  if (result.result === 'ALREADY_REVIEWED') {
    await reply(event.replyToken, 'รายการนี้ได้รับการตรวจสอบไปแล้ว');
    return result.result;
  }
  if (result.result === 'FEE_REQUIRED') {
    await reply(event.replyToken, 'ยังมียอดค่าธรรมเนียมค้าง จึงยังอนุมัติคืนเงินประกันไม่ได้');
    return result.result;
  }
  if (result.result === 'INVALID_FEE_AMOUNT') {
    await reply(event.replyToken, 'จำนวนเงินที่ระบุไม่ถูกต้อง กรุณากรอกยอดที่มากกว่า 0 และไม่เกินยอดแจ้งไว้');
    return result.result;
  }
  if (result.result === 'FEE_AMOUNT_EXCEEDS_BALANCE') {
    await reply(event.replyToken, 'ยอดค่าธรรมเนียมคงเหลือเปลี่ยนไปแล้ว กรุณาตรวจสอบยอดใหม่แล้วลองอีกครั้ง');
    return result.result;
  }
  if (result.result !== 'REVIEWED') {
    await reply(event.replyToken, 'ไม่สามารถตรวจสอบรายการนี้ได้');
    return result.result;
  }

  const { data: reviewedSubmission, error: submissionError } = await supabase
    .from('driver_payment_submissions')
    .select('id, driver_id, kind, amount_satang, applied_amount_satang, status, rejection_reason')
    .eq('id', paymentSubmission.id)
    .maybeSingle();
  if (submissionError) throw new Error(`Could not load reviewed payment (${submissionError.code || 'database error'})`);

  const { data: driver, error: driverError } = await supabase
    .from('drivers')
    .select('line_user_id')
    .eq('id', result.driver_id)
    .maybeSingle();
  if (driverError) throw new Error(`Could not load payment driver (${driverError.code || 'database error'})`);

  try {
    await notifyDriverPaymentReview(
      reviewedSubmission,
      driver?.line_user_id,
      result.driver_id,
      feeOrderIds
    );
  } catch (notificationError) {
    console.error('driver payment decision notification failed:', notificationError.message);
  }

  const label = {
    DEPOSIT: 'ค่าประกัน',
    FEE: 'ค่าธรรมเนียม',
    DEPOSIT_REFUND: 'คำขอคืนค่าประกัน'
  }[result.kind] || 'รายการ';
  const amount = result.kind === 'FEE' && approved
    ? ` จำนวน ${formatFeeAmount(result.applied_amount_satang)} บาท`
    : '';
  await reply(event.replyToken, `${approved ? 'อนุมัติ' : 'ปฏิเสธ'}${label}${amount}เรียบร้อยแล้ว`);
  return 'REVIEWED';
}

async function handleFeePaymentAmount(event, adminUserId) {
  const { data: session, error: sessionError } = await supabase
    .from('driver_payment_review_sessions')
    .select('submission_id, expires_at')
    .eq('admin_line_user_id', adminUserId)
    .maybeSingle();
  if (sessionError) throw new Error(`Could not load fee review session (${sessionError.code || 'database error'})`);
  if (!session) return false;

  const text = String(event.message?.text || '').trim();
  if (/^(ยกเลิก|cancel)$/i.test(text)) {
    const { error } = await supabase
      .from('driver_payment_review_sessions')
      .delete()
      .eq('admin_line_user_id', adminUserId);
    if (error) throw new Error(`Could not cancel fee review (${error.code || 'database error'})`);
    await reply(event.replyToken, 'ยกเลิกการอนุมัติค่าธรรมเนียมแล้ว');
    return true;
  }
  if (Date.parse(session.expires_at) <= Date.now()) {
    const { error } = await supabase
      .from('driver_payment_review_sessions')
      .delete()
      .eq('admin_line_user_id', adminUserId);
    if (error) throw new Error(`Could not clear expired fee review (${error.code || 'database error'})`);
    await reply(event.replyToken, 'หมดเวลาระบุยอดแล้ว กรุณากดอนุมัติรายการค่าธรรมเนียมอีกครั้ง');
    return true;
  }

  const deductAmountSatang = parseFeePaymentAmountSatang(text);
  if (!deductAmountSatang) {
    await reply(event.replyToken, 'กรุณาพิมพ์จำนวนเงินบาทเป็นตัวเลข เช่น 125 หรือ 125.50 (หรือพิมพ์ ยกเลิก)');
    return true;
  }

  const { data: submission, error: submissionError } = await supabase
    .from('driver_payment_submissions')
    .select('id, driver_id, kind, amount_satang, status')
    .eq('id', session.submission_id)
    .maybeSingle();
  if (submissionError) throw new Error(`Could not load fee submission (${submissionError.code || 'database error'})`);
  if (!submission || submission.kind !== 'FEE' || submission.status !== 'PENDING') {
    const { error } = await supabase
      .from('driver_payment_review_sessions')
      .delete()
      .eq('admin_line_user_id', adminUserId);
    if (error) throw new Error(`Could not clear completed fee review (${error.code || 'database error'})`);
    await reply(event.replyToken, 'รายการนี้ได้รับการตรวจสอบไปแล้ว');
    return true;
  }

  const ledger = await getDriverFeeLedger(submission.driver_id);
  const balanceSatang = totalOutstandingFeeSatang(ledger);
  const maxAmountSatang = Math.min(balanceSatang, submission.amount_satang);
  if (deductAmountSatang > maxAmountSatang) {
    await reply(event.replyToken, `ยอดที่ระบุเกินยอดคงเหลือ กรุณากรอกไม่เกิน ${formatFeeAmount(maxAmountSatang)} บาท`);
    return true;
  }

  const result = await reviewPaymentSubmission(
    event,
    adminUserId,
    submission,
    true,
    deductAmountSatang
  );
  if (result === 'REVIEWED' || result === 'ALREADY_REVIEWED' || result === 'NOT_FOUND') {
    const { error } = await supabase
      .from('driver_payment_review_sessions')
      .delete()
      .eq('admin_line_user_id', adminUserId);
    if (error) throw new Error(`Could not clear fee review session (${error.code || 'database error'})`);
  }
  return true;
}

async function handleRejectionReason(event, adminUserId) {
  const { data: session, error: sessionError } = await supabase
    .from('driver_review_sessions')
    .select('driver_id, expires_at')
    .eq('admin_line_user_id', adminUserId)
    .maybeSingle();
  if (sessionError) throw new Error(`Could not load rejection session (${sessionError.code || 'database error'})`);
  if (!session) return;

  const text = String(event.message?.text || '').trim();
  if (/^(ยกเลิก|cancel)$/i.test(text)) {
    const { error } = await supabase
      .from('driver_review_sessions')
      .delete()
      .eq('admin_line_user_id', adminUserId);
    if (error) throw new Error(`Could not cancel rejection (${error.code || 'database error'})`);
    return reply(event.replyToken, 'ยกเลิกการ Reject แล้ว');
  }

  if (Date.parse(session.expires_at) <= Date.now()) {
    const { error } = await supabase
      .from('driver_review_sessions')
      .delete()
      .eq('admin_line_user_id', adminUserId);
    if (error) throw new Error(`Could not clear expired rejection (${error.code || 'database error'})`);
    return reply(event.replyToken, 'หมดเวลาระบุเหตุผลแล้ว กรุณากด Reject ที่ใบสมัครอีกครั้ง');
  }
  if (!text || text.length > MAX_REASON_LENGTH) {
    return reply(event.replyToken, `กรุณาพิมพ์เหตุผล 1-${MAX_REASON_LENGTH} ตัวอักษร`);
  }

  const driverId = Number(session.driver_id);
  const { data: updated, error: updateError } = await supabase
    .from('drivers')
    .update({ status: 'REJECTED', reject_reason: text, reviewed_at: new Date().toISOString() })
    .eq('id', driverId)
    .eq('status', 'PENDING')
    .select('id')
    .maybeSingle();
  if (updateError) throw new Error(`Could not reject driver (${updateError.code || 'database error'})`);
  if (updated?.id) {
    const { data: driver } = await supabase.from('drivers').select('line_user_id').eq('id', driverId).maybeSingle();
    if (driver?.line_user_id) {
      try {
        await sendWebPushToLineUser(driver.line_user_id, 'driver', {
          title: 'ผลการสมัครคนขับ RunDrop', body: 'ใบสมัครยังไม่ผ่าน กรุณาเปิด RunDrop เพื่อตรวจสอบรายละเอียด',
          url: '/driver-register.html', tag: `driver-rejected-${driverId}`
        });
      } catch (pushError) { console.error('driver rejection Web Push failed:', pushError.message); }
    }
  }

  const { error: deleteError } = await supabase
    .from('driver_review_sessions')
    .delete()
    .eq('admin_line_user_id', adminUserId);
  if (deleteError) throw new Error(`Could not clear rejection session (${deleteError.code || 'database error'})`);

  return reply(
    event.replyToken,
    updated ? 'ปฏิเสธใบสมัครและบันทึกเหตุผลแล้ว' : 'สถานะใบสมัครเปลี่ยนไปแล้ว จึงไม่ได้ Reject'
  );
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });

  const channelSecret = process.env.LINE_CHANNEL_SECRET;
  const adminUserId = process.env.DRIVER_ADMIN_LINE_USER_ID;
  if (!channelSecret) {
    console.error('LINE driver review webhook is missing required environment configuration');
    return res.status(500).json({ error: 'webhook configuration missing' });
  }

  let payload;
  try {
    const rawBody = await getRawBody(req);
    if (!hasValidSignature(rawBody, req.headers['x-line-signature'], channelSecret)) {
      return res.status(401).json({ error: 'invalid signature' });
    }
    payload = JSON.parse(rawBody.toString('utf8'));
    if (!payload || !Array.isArray(payload.events)) {
      return res.status(400).json({ error: 'invalid event payload' });
    }
  } catch (error) {
    console.error('LINE driver review webhook request invalid:', error.message);
    return res.status(400).json({ error: 'invalid request' });
  }

  try {
    for (const event of payload.events || []) {
      if (event.type === 'follow' || event.type === 'unfollow') {
        await updateLineFollower(event);
        continue;
      }
      if (event.type === 'postback' && await handleDriverAcceptPostback(event)) continue;
      if (adminUserId && event.source?.userId === adminUserId && event.type === 'postback' && await handleAdminAccessPostback(event, adminUserId)) continue;
      if (!adminUserId || event.source?.userId !== adminUserId) continue;
      if (event.type === 'postback') {
        const profileAction = new URLSearchParams(event.postback?.data || '').get('action');
        if (['driver_profile_approve', 'driver_profile_reject'].includes(profileAction)) {
          try {
            await handleDriverProfilePostback(event);
          } catch (profileError) {
            console.error('driver profile review action failed:', profileError.message);
            try { await reply(event.replyToken, `ทำรายการไม่สำเร็จ: ${profileError.message.slice(0, 160)}`); }
            catch (replyError) { console.error('could not reply with driver profile review error:', replyError.message); }
          }
          continue;
        }
        await handlePostback(event, adminUserId);
      } else if (event.type === 'message' && event.message?.type === 'text') {
        const handledFeeAmount = await handleFeePaymentAmount(event, adminUserId);
        if (!handledFeeAmount) await handleRejectionReason(event, adminUserId);
      }
    }
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('LINE driver review webhook failed:', error.message);
    return res.status(500).json({ error: 'webhook processing failed' });
  }
}
