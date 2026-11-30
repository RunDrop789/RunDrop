import { supabase } from './supabase.js';
import { verifyLineToken } from './lineVerify.js';

export async function getAdminFromRequest(req) {
  const lineUserId = await verifyLineToken(req.headers['x-line-id-token']);
  if (!lineUserId) return { error: 'กรุณาเข้าสู่ระบบด้วย LINE ใหม่อีกครั้ง', status: 401 };
  if (process.env.DRIVER_ADMIN_LINE_USER_ID && lineUserId === process.env.DRIVER_ADMIN_LINE_USER_ID) {
    return { admin: { line_user_id: lineUserId, name: 'Admin หลัก', phone: '' } };
  }
  const { data, error } = await supabase.from('admin_users')
    .select('line_user_id, name, phone').eq('line_user_id', lineUserId).maybeSingle();
  if (error) throw new Error(`Could not verify admin access (${error.code || 'database error'})`);
  if (!data) return { error: 'บัญชีนี้ยังไม่ได้รับอนุมัติให้ใช้งาน', status: 403 };
  return { admin: data };
}
