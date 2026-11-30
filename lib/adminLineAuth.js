import { verifyLineToken } from './lineVerify.js';
import { verifyLineAccessToken } from './lineAccessVerify.js';

export async function getAdminLineUserId(req) {
  // Prefer the LIFF access token: it remains valid for 12 hours, while the
  // ID token expires after one hour and can remain in an open tab.
  const accessToken = req.headers['x-line-access-token'];
  if (accessToken) {
    const lineUserId = await verifyLineAccessToken(accessToken);
    if (lineUserId) return lineUserId;
  }
  return verifyLineToken(req.headers['x-line-id-token']);
}
