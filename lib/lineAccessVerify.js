const LINE_LOGIN_CHANNEL_ID = '2012603605';

// Verify the LIFF access token with LINE, then retrieve the user ID through
// LINE's profile API. Never trust a user ID supplied by the browser.
export async function verifyLineAccessToken(accessToken) {
  if (typeof accessToken !== 'string' || !accessToken.trim()) return null;
  const token = accessToken.trim();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const verifyUrl = new URL('https://api.line.me/oauth2/v2.1/verify');
    verifyUrl.searchParams.set('access_token', token);
    const verifyResponse = await fetch(verifyUrl, { signal: controller.signal });
    if (!verifyResponse.ok) {
      const detail = await verifyResponse.text().catch(() => '');
      console.error('LINE LIFF access token verification rejected:', verifyResponse.status, detail);
      return null;
    }
    const verification = await verifyResponse.json();
    if (verification.client_id !== LINE_LOGIN_CHANNEL_ID || Number(verification.expires_in) <= 0) {
      console.error('LINE LIFF access token does not match the configured channel or is expired');
      return null;
    }

    const profileResponse = await fetch('https://api.line.me/v2/profile', {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal
    });
    if (!profileResponse.ok) {
      const detail = await profileResponse.text().catch(() => '');
      console.error('LINE LIFF profile API rejected the access token:', profileResponse.status, detail);
      return null;
    }
    const profile = await profileResponse.json();
    return typeof profile.userId === 'string' && profile.userId ? profile.userId : null;
  } catch (error) {
    if (error?.name !== 'AbortError') console.error('LINE LIFF access token verification request failed:', error?.message || 'unknown error');
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
