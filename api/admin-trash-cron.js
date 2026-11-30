import { supabase } from '../lib/supabase.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'unauthorized' });
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
  const { data: drivers, error } = await supabase.from('drivers')
    .select('id').not('deleted_at', 'is', null).lt('deleted_at', cutoff).is('pii_purged_at', null).limit(100);
  if (error) return res.status(500).json({ error: 'trash lookup failed' });
  let purged = 0;
  for (const driver of drivers || []) {
    const id = driver.id;
    const scrubbedId = String(id).padStart(13, '0').slice(-13);
    const scrubbedPhone = `099${String(id).padStart(7, '0').slice(-7)}`;
    const [docsResult, photosResult, paymentsResult] = await Promise.all([
      supabase.from('driver_documents').select('id,storage_path').eq('driver_id', id),
      supabase.from('order_photos').select('id,storage_path').eq('driver_id', id),
      supabase.from('driver_payment_submissions').select('id,proof_path').eq('driver_id', id).not('proof_path', 'is', null)
    ]);
    if (docsResult.error || photosResult.error || paymentsResult.error) {
      console.error('trash data lookup failed for driver', id); continue;
    }
    const groups = [
      ['driver-docs', (docsResult.data || []).map(x => x.storage_path)],
      ['order-photos', (photosResult.data || []).map(x => x.storage_path)],
      ['driver-payment-proofs', (paymentsResult.data || []).map(x => x.proof_path)]
    ];
    let failed = false;
    for (const [bucket, paths] of groups) if (paths.length) {
      const { error: removeError } = await supabase.storage.from(bucket).remove(paths);
      if (removeError) { console.error('trash storage purge failed:', bucket, removeError.message); failed = true; break; }
    }
    if (failed) continue;
    const [docsDelete, photosDelete, proofUpdate, profileUpdate] = await Promise.all([
      supabase.from('driver_documents').delete().eq('driver_id', id),
      supabase.from('order_photos').delete().eq('driver_id', id),
      supabase.from('driver_payment_submissions').update({ proof_path: 'PURGED' }).eq('driver_id', id).not('proof_path', 'is', null),
      supabase.from('drivers').update({ name: 'ข้อมูลถูกลบ', phone: scrubbedPhone, id_card: scrubbedId, line_user_id: `deleted:${id}`, plate_number: `ลบ-${id}`, last_lat: null, last_lng: null, pii_purged_at: new Date().toISOString() }).eq('id', id).lt('deleted_at', cutoff).is('pii_purged_at', null)
    ]);
    if ([docsDelete, photosDelete, proofUpdate, profileUpdate].some(result => result.error)) {
      console.error('trash database purge failed for driver', id); continue;
    }
    purged++;
  }
  return res.status(200).json({ ok: true, purged });
}
