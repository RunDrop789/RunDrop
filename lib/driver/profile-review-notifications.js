import { supabase } from '../supabase.js';

const LINE_PUSH_URL = 'https://api.line.me/v2/bot/message/push';
const DOC_LABELS = {
  id_card: 'บัตรประชาชน',
  driver_license: 'ใบขับขี่',
  criminal_record: 'ใบตรวจประวัติ',
  selfie: 'รูปถ่ายหน้า',
  vehicle_photo: 'รูปรถด้านท้ายเห็นทะเบียน'
};

export async function notifyDriverProfileChange(requestId) {
  const adminUserId = process.env.DRIVER_ADMIN_LINE_USER_ID;
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!adminUserId || !accessToken) throw new Error('Driver LINE review configuration is missing');

  const { data: request, error } = await supabase
    .from('driver_profile_change_requests')
    .select('*')
    .eq('id', requestId)
    .maybeSingle();
  if (error) throw new Error(`Could not load driver profile change (${error.code || 'database error'})`);
  if (!request || request.status !== 'PENDING') return false;

  const { data: driver, error: driverError } = await supabase
    .from('drivers')
    .select('name, phone, vehicle_type, plate_number')
    .eq('id', request.driver_id)
    .maybeSingle();
  if (driverError) throw new Error(`Could not load driver profile (${driverError.code || 'database error'})`);

  const contents = [
    { type: 'text', text: 'ขอแก้ไขข้อมูลคนขับ', weight: 'bold', size: 'lg', color: '#166534' },
    { type: 'text', text: `Driver ID: ${request.driver_id}`, size: 'xs', color: '#666666' },
    { type: 'text', text: `ชื่อ: ${driver?.name || '-'} → ${request.name}`, wrap: true, size: 'sm' },
    { type: 'text', text: `เบอร์: ${driver?.phone || '-'} → ${request.phone}`, wrap: true, size: 'sm' }
  ];
  if (request.vehicle_type) {
    contents.push({ type: 'text', text: `ประเภทรถ: ${driver?.vehicle_type || '-'} → ${request.vehicle_type}`, wrap: true, size: 'sm' });
  }
  if (request.plate_number) {
    contents.push({ type: 'text', text: `ทะเบียน: ${driver?.plate_number || '-'} → ${request.plate_number}`, wrap: true, size: 'sm' });
  }
  const footer = [];
  if (request.doc_type && request.storage_path) {
    const { data, error: signedError } = await supabase.storage
      .from('driver-docs')
      .createSignedUrl(request.storage_path, 60 * 60);
    if (signedError) throw new Error(`Could not sign updated driver document (${signedError.message})`);
    contents.push({ type: 'text', text: `เอกสารที่แก้: ${DOC_LABELS[request.doc_type]}`, size: 'sm' });
    footer.push({
      type: 'button', style: 'link',
      action: { type: 'uri', label: `ดู${DOC_LABELS[request.doc_type]}`, uri: data.signedUrl }
    });
  }
  footer.push(
    { type: 'button', style: 'primary', color: '#16a34a', action: { type: 'postback', label: 'Approve', data: `action=driver_profile_approve&requestId=${request.id}` } },
    { type: 'button', style: 'secondary', action: { type: 'postback', label: 'Reject', data: `action=driver_profile_reject&requestId=${request.id}` } }
  );

  const response = await fetch(LINE_PUSH_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      to: adminUserId,
      messages: [{
        type: 'flex', altText: 'คนขับขอแก้ไขข้อมูล โปรดตรวจสอบ',
        contents: {
          type: 'bubble', size: 'mega',
          body: { type: 'box', layout: 'vertical', spacing: 'sm', contents },
          footer: { type: 'box', layout: 'vertical', spacing: 'xs', contents: footer }
        }
      }]
    })
  });
  if (!response.ok) throw new Error(`Driver profile review LINE push failed (${response.status})`);
  return true;
}
