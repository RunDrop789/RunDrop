import { supabase } from '../supabase.js';
import { verifyLineToken } from '../lineVerify.js';
import { notifyDriverProfileChange } from './profile-review-notifications.js';

const DOC_TYPES = ['id_card', 'driver_license', 'criminal_record', 'selfie', 'vehicle_photo'];
const EDITABLE_DOC_TYPES = ['selfie', 'vehicle_photo'];
const VEHICLE_TYPES = ['Motorcycle', 'Sedan', 'Hatchback', 'SUV', 'Pickup', 'Box Pickup', 'Fence Pickup', 'Box Truck'];
const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_BYTES = 3 * 1024 * 1024;

async function getDriver(lineUserId) {
  const { data, error } = await supabase
    .from('drivers')
    .select('id, name, phone, status, vehicle_type, plate_number')
    .eq('line_user_id', lineUserId)
    .maybeSingle();
  if (error) throw new Error(`Could not load driver profile (${error.code || 'database error'})`);
  return data;
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
  const idToken = req.headers['x-line-id-token'];
  if (!idToken) return res.status(401).json({ error: 'missing token' });
  const lineUserId = await verifyLineToken(idToken);
  if (!lineUserId) return res.status(401).json({ error: 'invalid token' });

  const driver = await getDriver(lineUserId);
  if (!driver) return res.status(404).json({ error: 'ยังไม่พบข้อมูลคนขับ' });
  if (driver.status !== 'APPROVED') return res.status(403).json({ error: 'เมนูแก้ไขข้อมูลใช้ได้เฉพาะคนขับที่อนุมัติแล้ว' });

  if (req.method === 'GET') {
    const [{ data: documents, error: documentsError }, { data: pending, error: pendingError }] = await Promise.all([
      supabase.from('driver_documents')
        .select('id, doc_type, storage_path').eq('driver_id', driver.id).order('id', { ascending: false }),
      supabase.from('driver_profile_change_requests')
        .select('id, status, review_reason, created_at, doc_type, storage_path').eq('driver_id', String(driver.id))
        .order('id', { ascending: false }).limit(1).maybeSingle()
    ]);
    if (documentsError) {
      console.error('driver profile documents query failed:', documentsError.code, documentsError.message);
      return res.status(500).json({ error: 'โหลดเอกสารสมัครไม่สำเร็จ' });
    }

    const pendingDocumentPath = pending?.status === 'PENDING' ? pending.storage_path : null;
    const latest = {};
    for (const document of documents || []) {
      if (pendingDocumentPath && document.storage_path === pendingDocumentPath) continue;
      if (!latest[document.doc_type]) latest[document.doc_type] = document;
    }
    const docs = await Promise.all(DOC_TYPES.map(async type => {
      const document = latest[type];
      if (!document) return { type, uploaded: false, url: null };
      const { data, error } = await supabase.storage.from('driver-docs').createSignedUrl(document.storage_path, 600);
      if (error) {
        console.error(`driver profile ${type} preview URL failed:`, error.message);
        return { type, uploaded: true, url: null };
      }
      return { type, uploaded: true, url: data.signedUrl };
    }));
    return res.json({
      profile: { name: driver.name, phone: driver.phone, vehicleType: driver.vehicle_type, plateNumber: driver.plate_number },
      docs, pendingReview: pendingError ? null : (pending?.status === 'PENDING' ? pending : null),
      lastReview: pendingError ? null : (pending?.status === 'REJECTED' ? pending : null),
      reviewWorkflowReady: !pendingError,
      reviewSetupError: pendingError ? 'ระบบส่งอนุมัติยังไม่พร้อม กรุณารัน SQL migration 20261130170000 ใน Supabase ก่อนส่งคำขอ' : null
    });
  }

  const body = req.body || {};
  const name = String(body.name || '').trim().slice(0, 100);
  const phone = String(body.phone || '').replace(/\s/g, '');
  const vehicleType = String(body.vehicleType || driver.vehicle_type);
  const plateNumber = String(body.plateNumber || driver.plate_number || '').trim().slice(0, 20);
  if (!name) return res.status(400).json({ error: 'กรุณากรอกชื่อ-นามสกุล' });
  if (!/^0\d{8,9}$/.test(phone)) return res.status(400).json({ error: 'เบอร์โทรศัพท์ไม่ถูกต้อง' });
  if (!VEHICLE_TYPES.includes(vehicleType)) return res.status(400).json({ error: 'ประเภทรถไม่ถูกต้อง' });
  if (!plateNumber) return res.status(400).json({ error: 'กรุณากรอกทะเบียนรถ' });

  const docType = body.docType ? String(body.docType) : null;
  let storagePath = null;
  if (docType) {
    if (!EDITABLE_DOC_TYPES.includes(docType)) return res.status(403).json({ error: 'เอกสารนี้แก้ไขผ่านเมนู Driver ไม่ได้' });
    const ext = MIME_EXT[body.mimeType];
    if (!ext || typeof body.data !== 'string' || !body.data) return res.status(400).json({ error: 'กรุณาเลือกรูปเอกสาร JPG, PNG หรือ WEBP' });
    const buffer = Buffer.from(body.data, 'base64');
    if (!buffer.length || buffer.length > MAX_BYTES) return res.status(400).json({ error: 'รูปต้องมีขนาดไม่เกิน 3 MB' });
    storagePath = `${driver.id}/profile-${docType}-${Date.now()}.${ext}`;
    const { error } = await supabase.storage.from('driver-docs').upload(storagePath, buffer, { contentType: body.mimeType, upsert: false });
    if (error) return res.status(500).json({ error: `อัปโหลดเอกสารไม่สำเร็จ: ${error.message}` });
  } else if (name === driver.name && phone === driver.phone && vehicleType === driver.vehicle_type && plateNumber === driver.plate_number) {
    return res.status(400).json({ error: 'กรุณาแก้ไขชื่อ เบอร์ หรือเลือกเอกสารที่ต้องการแก้ไข' });
  }
  if ((vehicleType !== driver.vehicle_type || plateNumber !== driver.plate_number) && (docType !== 'vehicle_photo' || !storagePath)) {
    if (storagePath) await supabase.storage.from('driver-docs').remove([storagePath]);
    return res.status(400).json({ error: 'เปลี่ยนประเภทรถหรือทะเบียนต้องแนบรูปรถด้านท้ายที่เห็นทะเบียน' });
  }

  const { data: pending, error: pendingError } = await supabase
    .from('driver_profile_change_requests').select('id').eq('driver_id', String(driver.id)).eq('status', 'PENDING').maybeSingle();
  if (pendingError || pending) {
    if (storagePath) await supabase.storage.from('driver-docs').remove([storagePath]);
    return res.status(pendingError ? 500 : 409).json({ error: pendingError ? 'ตรวจสอบคำขอเดิมไม่สำเร็จ' : 'มีคำขอรอแอดมินตรวจอยู่แล้ว กรุณารอผลก่อนส่งใหม่' });
  }

  const changeRequest = { driver_id: String(driver.id), name, phone, doc_type: docType, storage_path: storagePath };
  if (vehicleType !== driver.vehicle_type) changeRequest.vehicle_type = vehicleType;
  if (plateNumber !== driver.plate_number) changeRequest.plate_number = plateNumber;
  const { data: request, error: insertError } = await supabase
    .from('driver_profile_change_requests')
    .insert([changeRequest])
    .select('id').single();
  if (insertError) {
    if (storagePath) await supabase.storage.from('driver-docs').remove([storagePath]);
    if (insertError.code === '42703' || insertError.code === '23514') {
      return res.status(503).json({ error: 'ฐานข้อมูลยังไม่รองรับคำขอนี้ กรุณารัน migration 20261130190000 ใน Supabase ก่อน' });
    }
    return res.status(500).json({ error: 'บันทึกคำขอแก้ไขไม่สำเร็จ' });
  }

  try {
    await notifyDriverProfileChange(request.id);
  } catch (error) {
    console.error('driver profile review notification failed:', error.message);
    return res.status(202).json({ ok: true, pending: true, warning: 'บันทึกคำขอแล้ว แต่แจ้ง LINE แอดมินไม่สำเร็จ กรุณาติดต่อแอดมิน' });
  }
  return res.status(200).json({ ok: true, pending: true, message: 'ส่งคำขอให้แอดมินตรวจสอบทาง LINE แล้ว' });
}
