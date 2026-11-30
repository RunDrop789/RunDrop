import { supabase } from '../lib/supabase.js';
import { verifyLineToken } from '../lib/lineVerify.js';
import { WEB_PUSH_PUBLIC_KEY } from '../lib/webPush.js';

const AUDIENCES = new Set(['customer', 'driver', 'admin']);
const PUSH_HOSTS = new Set(['fcm.googleapis.com', 'web.push.apple.com']);

function safeEndpoint(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (PUSH_HOSTS.has(url.hostname) || url.hostname.endsWith('.push.services.mozilla.com')) && url.href.length <= 2048;
  } catch { return false; }
}

async function authorizeAudience(lineUserId, audience) {
  if (audience === 'customer') return true;
  if (audience === 'admin') {
    if (lineUserId === process.env.DRIVER_ADMIN_LINE_USER_ID) return true;
    const { data, error } = await supabase.from('admin_users').select('line_user_id').eq('line_user_id', lineUserId).maybeSingle();
    if (error) throw new Error(`Could not verify admin (${error.code})`);
    return Boolean(data);
  }
  const { data, error } = await supabase.from('drivers').select('id,status,deleted_at')
    .eq('line_user_id', lineUserId).maybeSingle();
  if (error) throw new Error(`Could not verify driver (${error.code})`);
  return !data || !data.deleted_at;
}

export default async function handler(req, res) {
  const action = String(req.query?.action || '');
  if (req.method === 'GET' && action === 'config') {
    return res.json({ publicKey: WEB_PUSH_PUBLIC_KEY });
  }
  if (req.method !== 'POST' || !['subscribe', 'unsubscribe'].includes(action)) return res.status(404).json({ error: 'unknown push action' });
  const lineUserId = await verifyLineToken(req.headers['x-line-id-token']);
  if (!lineUserId) return res.status(401).json({ error: 'LINE login is required' });
  const audience = String(req.body?.audience || '');
  if (!AUDIENCES.has(audience)) return res.status(400).json({ error: 'invalid audience' });
  try {
    if (!(await authorizeAudience(lineUserId, audience))) return res.status(403).json({ error: 'not authorized for this notification audience' });
    const subscription = req.body?.subscription;
    const endpoint = action === 'unsubscribe' ? String(req.body?.endpoint || '') : subscription?.endpoint;
    if (!safeEndpoint(endpoint)) return res.status(400).json({ error: 'invalid push endpoint' });
    if (action === 'unsubscribe') {
      const { error } = await supabase.from('web_push_subscriptions').delete()
        .eq('endpoint', endpoint).eq('line_user_id', lineUserId).eq('audience', audience);
      if (error) throw new Error(`Could not remove Web Push subscription (${error.code})`);
      return res.json({ ok: true });
    }
    if (!subscription?.keys?.p256dh || !subscription?.keys?.auth || subscription.keys.p256dh.length > 200 || subscription.keys.auth.length > 100) {
      return res.status(400).json({ error: 'invalid push subscription keys' });
    }
    const { error } = await supabase.from('web_push_subscriptions').upsert({
      endpoint, line_user_id: lineUserId, audience, subscription,
      updated_at: new Date().toISOString()
    }, { onConflict: 'endpoint,audience' });
    if (error) throw new Error(`Could not save Web Push subscription (${error.code})`);
    return res.json({ ok: true });
  } catch (error) {
    console.error('Web Push subscription failed:', error.message);
    return res.status(500).json({ error: 'could not save push subscription' });
  }
}
