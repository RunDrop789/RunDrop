import { randomUUID } from 'node:crypto';
import { supabase } from '../lib/supabase.js';
import { verifyLineToken } from '../lib/lineVerify.js';
import { getAdminFromRequest } from '../lib/adminAuth.js';

const FACE_BUCKET = 'admin-face-requests';
const LINE_PUSH_URL = 'https://api.line.me/v2/bot/message/push';
const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
export const config = { api: { bodyParser: { sizeLimit: '5mb' } } };

async function requestAccess(req, res) {
  const lineUserId = await verifyLineToken(req.headers['x-line-id-token']);
  if (!lineUserId) return res.status(401).json({ error: 'ไม่พบ LINE login กรุณาเปิดผ่าน LIFF' });
  const name = String(req.body?.name || '').trim().slice(0, 100);
  const phone = String(req.body?.phone || '').replace(/\s/g, '');
  const mimeType = req.body?.mimeType;
  const ext = MIME_EXT[mimeType];
  const encoded = req.body?.data;
  if (!name || !/^0\d{8,9}$/.test(phone)) return res.status(400).json({ error: 'กรุณากรอกชื่อและเบอร์โทรให้ถูกต้อง' });
  if (!ext || typeof encoded !== 'string') return res.status(400).json({ error: 'กรุณาถ่ายหรือเลือกรูปใบหน้า' });
  const image = Buffer.from(encoded, 'base64');
  if (!image.length || image.length > 3 * 1024 * 1024) return res.status(400).json({ error: 'รูปต้องมีขนาดไม่เกิน 3 MB' });
  const adminUserId = process.env.DRIVER_ADMIN_LINE_USER_ID;
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!adminUserId || !accessToken) return res.status(503).json({ error: 'ระบบแจ้งขอสิทธิ์ยังตั้งค่าไม่ครบ' });

  const { data: existing, error: findError } = await supabase.from('admin_access_requests')
    .select('id,status').eq('line_user_id', lineUserId).maybeSingle();
  if (findError) throw new Error(`Could not load admin request (${findError.code})`);
  const { data: alreadyAdmin, error: adminError } = await supabase.from('admin_users')
    .select('line_user_id').eq('line_user_id', lineUserId).maybeSingle();
  if (adminError) throw new Error(`Could not check admin access (${adminError.code})`);
  if (alreadyAdmin) return res.status(200).json({ ok: true, approved: true });
  if (existing?.status === 'PENDING') return res.status(200).json({ ok: true, pending: true });

  const path = `${lineUserId}/${randomUUID()}.${ext}`;
  const { error: uploadError } = await supabase.storage.from(FACE_BUCKET)
    .upload(path, image, { contentType: mimeType, upsert: false });
  if (uploadError) throw new Error(`Could not store access request photo (${uploadError.message})`);
  const { error: saveError } = await supabase.from('admin_access_requests').upsert({
    line_user_id: lineUserId, name, phone, selfie_path: path, status: 'PENDING', reviewed_at: null
  }, { onConflict: 'line_user_id' });
  if (saveError) throw new Error(`Could not save admin access request (${saveError.code})`);
  const { data: signed, error: signError } = await supabase.storage.from(FACE_BUCKET).createSignedUrl(path, 3600);
  if (signError) throw new Error(`Could not create review photo link (${signError.message})`);

  const card = {
    type: 'flex', altText: `คำขอเข้าใช้ Admin: ${name}`,
    contents: { type: 'bubble', body: { type: 'box', layout: 'vertical', spacing: 'md', contents: [
      { type: 'text', text: 'คำขอเข้าใช้ Admin RunDrop', weight: 'bold', size: 'lg', color: '#166534' },
      { type: 'text', text: `ชื่อ: ${name}\nเบอร์: ${phone}`, wrap: true, size: 'sm' },
      { type: 'image', url: signed.signedUrl, size: 'full', aspectMode: 'cover', aspectRatio: '1:1' }
    ] }, footer: { type: 'box', layout: 'horizontal', spacing: 'sm', contents: [
      { type: 'button', style: 'primary', action: { type: 'postback', label: 'Accept', data: `action=admin_access_approve&lineUserId=${encodeURIComponent(lineUserId)}` } },
      { type: 'button', style: 'secondary', action: { type: 'postback', label: 'Reject', data: `action=admin_access_reject&lineUserId=${encodeURIComponent(lineUserId)}` } }
    ] } }
  };
  const lineResponse = await fetch(LINE_PUSH_URL, { method: 'POST', headers: {
    Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json'
  }, body: JSON.stringify({ to: adminUserId, messages: [card] }) });
  if (!lineResponse.ok) throw new Error(`LINE access request notification failed (${lineResponse.status})`);
  return res.status(200).json({ ok: true, pending: true });
}

async function session(req, res) {
  const lineUserId = await verifyLineToken(req.headers['x-line-id-token']);
  if (!lineUserId) return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบด้วย LINE ใหม่อีกครั้ง' });
  if (process.env.DRIVER_ADMIN_LINE_USER_ID && lineUserId === process.env.DRIVER_ADMIN_LINE_USER_ID) {
    return res.json({ status: 'APPROVED', name: 'Admin หลัก' });
  }
  const { data: admin, error } = await supabase.from('admin_users').select('name')
    .eq('line_user_id', lineUserId).maybeSingle();
  if (error) throw new Error(`Could not check admin access (${error.code})`);
  if (admin) return res.json({ status: 'APPROVED', name: admin.name });
  const { data: request, error: requestError } = await supabase.from('admin_access_requests').select('status')
    .eq('line_user_id', lineUserId).maybeSingle();
  if (requestError) throw new Error(`Could not load admin access request (${requestError.code})`);
  return res.json({ status: request?.status || 'NONE' });
}

function dateBounds(period) {
  const now = new Date();
  const bangkok = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Bangkok' }));
  const start = new Date(bangkok);
  if (period === 'day') start.setHours(0, 0, 0, 0);
  if (period === 'month') { start.setDate(1); start.setHours(0, 0, 0, 0); }
  if (period === 'year') { start.setMonth(0, 1); start.setHours(0, 0, 0, 0); }
  const offset = 7 * 60 * 60 * 1000;
  return { from: new Date(start.getTime() - offset).toISOString(), to: now.toISOString() };
}

async function dashboard(req, res) {
  const auth = await getAdminFromRequest(req);
  if (auth.error) return res.status(auth.status).json({ error: auth.error });
  const orderCutoff = new Date(Date.now() - 90 * 86400000).toISOString();
  const [driversResult, feeResult, settlementResult, submissionsResult, docsResult, trashResult, oldOrdersResult, orderTrashResult] = await Promise.all([
    supabase.from('drivers').select('id,name,phone,status,vehicle_type,plate_number,is_online,deposit_status,last_lat,last_lng,location_updated_at,created_at,deleted_at').order('created_at', { ascending: false }).limit(1000),
    supabase.from('driver_fee_ledger').select('driver_id,price_satang,fee_satang,delivered_at,settlement_id'),
    supabase.from('driver_daily_settlements').select('driver_id,amount_satang,status,due_at,settlement_date'),
    supabase.from('driver_payment_submissions').select('id,driver_id,kind,amount_satang,status,proof_path,created_at').eq('status', 'PENDING'),
    supabase.from('driver_documents').select('id,driver_id,doc_type,storage_path').order('id', { ascending: false }),
    supabase.from('drivers').select('id,name,phone,deleted_at').not('deleted_at', 'is', null).gte('deleted_at', new Date(Date.now() - 30 * 86400000).toISOString()).order('deleted_at', { ascending: false }),
    supabase.from('orders').select('id,tracking_code,status,created_at,pickup_place,destination,price').is('deleted_at', null).lt('created_at', orderCutoff).in('status', ['DELIVERED', 'CANCELLED']).order('created_at', { ascending: true }).limit(100),
    supabase.from('orders').select('id,tracking_code,status,created_at,deleted_at,pickup_place,destination,price').not('deleted_at', 'is', null).order('deleted_at', { ascending: false }).limit(200)
  ]);
  for (const result of [driversResult, feeResult, settlementResult, submissionsResult, docsResult, trashResult, oldOrdersResult, orderTrashResult]) {
    if (result.error) throw new Error(`Could not load admin dashboard (${result.error.code || result.error.message})`);
  }
  const drivers = driversResult.data || [];
  const latestDocs = new Map();
  for (const d of docsResult.data || []) if (!latestDocs.has(`${d.driver_id}:${d.doc_type}`)) latestDocs.set(`${d.driver_id}:${d.doc_type}`, d);
  const docRows = [...latestDocs.values()];
  await Promise.all(docRows.map(async d => {
    const { data } = await supabase.storage.from('driver-docs').createSignedUrl(d.storage_path, 3600);
    d.url = data?.signedUrl || null;
  }));
  const proofRows = submissionsResult.data || [];
  await Promise.all(proofRows.map(async p => {
    if (!p.proof_path) return;
    const { data } = await supabase.storage.from('driver-payment-proofs').createSignedUrl(p.proof_path, 3600);
    p.proof_url = data?.signedUrl || null;
  }));
  const driversById = new Map(drivers.map(d => [String(d.id), d]));
  const periods = {};
  for (const period of ['day', 'month', 'year']) {
    const bounds = dateBounds(period);
    const delivered = (feeResult.data || []).filter(f => f.delivered_at >= bounds.from && f.delivered_at <= bounds.to);
    periods[period] = { revenueSatang: delivered.reduce((sum, x) => sum + Number(x.price_satang || 0), 0), feesSatang: delivered.reduce((sum, x) => sum + Number(x.fee_satang || 0), 0), orders: delivered.length };
  }
  const unpaidByDriver = new Map();
  for (const s of settlementResult.data || []) if (s.status === 'OPEN') {
    const row = unpaidByDriver.get(String(s.driver_id)) || { feeSatang: 0, depositDue: false };
    row.feeSatang += Number(s.amount_satang || 0); unpaidByDriver.set(String(s.driver_id), row);
  }
  for (const f of feeResult.data || []) if (!f.settlement_id && Number(f.fee_satang) > 0) {
    const row = unpaidByDriver.get(String(f.driver_id)) || { feeSatang: 0 };
    row.feeSatang += Number(f.fee_satang); unpaidByDriver.set(String(f.driver_id), row);
  }
  const driversOut = drivers.filter(d => !d.deleted_at).map(d => {
    const outstanding = unpaidByDriver.get(String(d.id)) || { feeSatang: 0 };
    return { ...d, outstandingFeeSatang: outstanding.feeSatang,
      docs: docRows.filter(x => String(x.driver_id) === String(d.id)),
      zone: d.last_lat != null && d.last_lng != null ? `${Number(d.last_lat).toFixed(2)}, ${Number(d.last_lng).toFixed(2)}` : 'ยังไม่มีตำแหน่ง' };
  });
  return res.json({ periods, drivers: driversOut, onlineCount: driversOut.filter(d => d.is_online).length,
    unpaid: driversOut.filter(d => d.outstandingFeeSatang > 0 || d.deposit_status !== 'PAID').map(d => ({
      id: d.id, name: d.name, phone: d.phone, feeSatang: d.outstandingFeeSatang,
      depositStatus: d.deposit_status
    })), pendingDrivers: driversOut.filter(d => d.status === 'PENDING'),
    pendingPayments: proofRows.map(p => ({ ...p, driver: driversById.get(String(p.driver_id)) || null })),
    trash: trashResult.data || [], oldOrders: oldOrdersResult.data || [], orderTrash: orderTrashResult.data || [] });
}

async function mutateOrder(req, res, restore = false) {
  const auth = await getAdminFromRequest(req);
  if (auth.error) return res.status(auth.status).json({ error: auth.error });
  const orderId = Number(req.body?.orderId);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'รหัสงานไม่ถูกต้อง' });

  const { data: order, error } = await supabase.from('orders')
    .select('id,status,created_at,deleted_at').eq('id', orderId).maybeSingle();
  if (error) throw new Error(`Could not load order for trash (${error.code})`);
  if (!order) return res.status(404).json({ error: 'ไม่พบงานนี้' });
  if (restore) {
    if (!order.deleted_at) return res.status(409).json({ error: 'งานนี้ไม่ได้อยู่ในถังขยะ' });
  } else {
    const cutoff = Date.now() - 90 * 86400000;
    if (order.deleted_at) return res.status(409).json({ error: 'งานนี้อยู่ในถังขยะแล้ว' });
    if (new Date(order.created_at).getTime() > cutoff) return res.status(403).json({ error: 'ลบได้เฉพาะงานที่มีอายุครบ 90 วันแล้ว' });
    if (!['DELIVERED', 'CANCELLED'].includes(order.status)) return res.status(409).json({ error: 'ย้ายได้เฉพาะงานที่ส่งสำเร็จหรือยกเลิกแล้ว' });
  }

  let query = supabase.from('orders').update(restore
    ? { deleted_at: null, deleted_by: null }
    : { deleted_at: new Date().toISOString(), deleted_by: auth.admin.line_user_id }
  ).eq('id', orderId);
  query = restore ? query.not('deleted_at', 'is', null) : query.is('deleted_at', null).lt('created_at', new Date(Date.now() - 90 * 86400000).toISOString()).in('status', ['DELIVERED', 'CANCELLED']);
  const { data, error: updateError } = await query.select('id').maybeSingle();
  if (updateError) throw new Error(`Could not ${restore ? 'restore' : 'trash'} order (${updateError.code})`);
  if (!data) return res.status(409).json({ error: 'สถานะงานเปลี่ยนแล้ว กรุณารีเฟรช' });
  return res.json({ ok: true });
}

async function mutateDriver(req, res, restore = false) {
  const auth = await getAdminFromRequest(req);
  if (auth.error) return res.status(auth.status).json({ error: auth.error });
  const driverId = Number(req.body?.driverId);
  if (!Number.isSafeInteger(driverId) || driverId <= 0) return res.status(400).json({ error: 'รหัสคนขับไม่ถูกต้อง' });
  const update = restore ? { deleted_at: null, deleted_by: null } : {
    deleted_at: new Date().toISOString(), deleted_by: auth.admin.line_user_id, is_online: false
  };
  const query = supabase.from('drivers').update(update).eq('id', driverId);
  const { data, error } = await query.select('id').maybeSingle();
  if (error) throw new Error(`Could not ${restore ? 'restore' : 'move'} driver (${error.code})`);
  if (!data) return res.status(404).json({ error: 'ไม่พบคนขับ' });
  return res.json({ ok: true });
}

export default async function handler(req, res) {
  try {
    const action = String(req.query?.action || '');
    if (req.method === 'POST' && action === 'request-access') return await requestAccess(req, res);
    if (req.method === 'GET' && action === 'session') return await session(req, res);
    if (req.method === 'GET' && action === 'dashboard') return await dashboard(req, res);
    if (req.method === 'POST' && action === 'delete-driver') return await mutateDriver(req, res, false);
    if (req.method === 'POST' && action === 'restore-driver') return await mutateDriver(req, res, true);
    if (req.method === 'POST' && action === 'delete-order') return await mutateOrder(req, res, false);
    if (req.method === 'POST' && action === 'restore-order') return await mutateOrder(req, res, true);
    return res.status(404).json({ error: 'unknown admin action' });
  } catch (error) {
    console.error('admin endpoint failed:', error.message);
    return res.status(500).json({ error: 'ดำเนินการไม่สำเร็จ กรุณาลองใหม่' });
  }
}
