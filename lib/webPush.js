import { setVapidDetails, sendNotification } from 'web-push';
import { supabase } from './supabase.js';

export const WEB_PUSH_PUBLIC_KEY = 'BBwWQeST7u49-LDyaiuj5jVRzjVnSNf52nOxd-eYc-9gsVElQXpEYPEJ8mokk14jVkItyEIppBGfN-FXn77Uj5I';
let configured = false;

function configureWebPush() {
  const privateKey = process.env.WEB_PUSH_PRIVATE_KEY;
  const subject = process.env.WEB_PUSH_SUBJECT || 'mailto:support@rundrop-lime.vercel.app';
  if (!privateKey) throw new Error('WEB_PUSH_PRIVATE_KEY is not configured');
  if (!configured) {
    setVapidDetails(subject, WEB_PUSH_PUBLIC_KEY, privateKey);
    configured = true;
  }
}

async function sendRows(query, payload) {
  try { configureWebPush(); }
  catch (error) { console.error('Web Push is unavailable:', error.message); return { sent: 0, unavailable: true }; }
  const { data: rows, error } = await query;
  if (error) { console.error('Could not load Web Push subscriptions:', error.code || error.message); return { sent: 0, unavailable: true }; }
  const results = await Promise.all((rows || []).map(async row => {
    try {
      await sendNotification(row.subscription, JSON.stringify(payload), { TTL: 3600, urgency: 'high' });
      return { sent: true };
    } catch (sendError) {
      if (sendError.statusCode === 404 || sendError.statusCode === 410) {
        const { error: deleteError } = await supabase.from('web_push_subscriptions').delete()
          .eq('endpoint', row.endpoint).eq('audience', row.audience);
        if (deleteError) console.error('expired Web Push subscription cleanup failed:', deleteError.code);
        return { sent: false, expired: true };
      }
      console.error('Web Push send failed:', sendError.statusCode || sendError.message);
      return { sent: false };
    }
  }));
  return { sent: results.filter(result => result.sent).length, expired: results.filter(result => result.expired).length };
}

export function sendWebPushToLineUser(lineUserId, audience, payload) {
  return sendRows(supabase.from('web_push_subscriptions').select('endpoint,audience,subscription')
    .eq('line_user_id', lineUserId).eq('audience', audience), payload);
}

export function sendWebPushToAudience(audience, payload) {
  return sendRows(supabase.from('web_push_subscriptions').select('endpoint,audience,subscription')
    .eq('audience', audience), payload);
}
