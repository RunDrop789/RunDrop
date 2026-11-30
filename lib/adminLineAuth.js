import { verifyLineToken } from './lineVerify.js';
import { verifyLineAccessToken } from './lineAccessVerify.js';

export async function getAdminLineUserId(req) {
  const idToken = req.headers['x-line-id-token'];
  const lineUserId = await verifyLineToken(idToken);
  if (lineUserId) return lineUserId;
  return verifyLineAccessToken(req.headers['x-line-access-token']);
}
