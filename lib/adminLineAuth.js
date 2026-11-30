import { verifyLineToken } from './lineVerify.js';
import { verifyLineAccessToken } from './lineAccessVerify.js';

export async function getAdminLineUserId(req) {
  // The openid scope is sufficient to authenticate admins with an ID token.
  // Prefer it so admin login doesn't depend on the separate profile scope.
  const lineUserId = await verifyLineToken(req.headers['x-line-id-token']);
  if (lineUserId) return lineUserId;
  return verifyLineAccessToken(req.headers['x-line-access-token']);
}
