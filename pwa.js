(() => {
  let deferredInstallPrompt = null;
  let activeToken = null;
  let activeAudience = null;
  let controlAdded = false;

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/service-worker.js').catch(error => console.warn('RunDrop PWA service worker unavailable:', error.message)));
  }
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault(); deferredInstallPrompt = event; renderControl();
  });
  window.addEventListener('appinstalled', () => { deferredInstallPrompt = null; renderControl(); });

  function isStandalone() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }
  function isIos() { return /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream; }
  function renderControl() {
    if (!activeToken || !activeAudience) return;
    let box = document.getElementById('rundropPwaPrompt');
    if (!box) {
      box = document.createElement('aside'); box.id = 'rundropPwaPrompt';
      box.style.cssText = 'position:fixed;z-index:9999;left:12px;right:12px;bottom:12px;max-width:430px;margin-left:auto;background:#fff;border:1px solid #bbf7d0;border-radius:16px;padding:12px 14px;box-shadow:0 8px 30px #0002;font:14px system-ui;color:#1f2937';
      document.body.appendChild(box);
    }
    box.innerHTML = `<div style="display:flex;align-items:center;gap:10px"><div style="flex:1"><strong style="color:#166534">RunDrop แจ้งเตือน</strong><div id="rundropPwaHint" style="font-size:12px;color:#64748b;margin-top:3px">ติดตั้งแอปและเปิดการแจ้งเตือน เพื่อรับข่าวงานแม้ปิดหน้าเว็บ</div></div><button id="rundropPwaAction" style="border:0;border-radius:10px;background:#166534;color:#fff;padding:9px 12px;font-weight:700;white-space:nowrap">เปิดแจ้งเตือน</button><button id="rundropPwaClose" aria-label="ปิด" style="border:0;background:transparent;font-size:20px;color:#64748b">×</button></div>`;
    const action = document.getElementById('rundropPwaAction');
    const hint = document.getElementById('rundropPwaHint');
    const close = document.getElementById('rundropPwaClose');
    const enabledKey = `rundropPushEnabled:${activeAudience}`;
    close.onclick = () => box.remove();
    if (deferredInstallPrompt && !isStandalone()) action.textContent = 'ติดตั้งแอป';
    if (isIos() && !isStandalone()) hint.textContent = 'iPhone: เปิดหน้านี้ใน Safari แล้วกด แชร์ → เพิ่มไปยังหน้าจอโฮม จากนั้นเปิดแอปและกดเปิดแจ้งเตือน';
    if (!('Notification' in window) || !('PushManager' in window)) {
      action.disabled = true; action.textContent = 'อุปกรณ์ไม่รองรับ';
      hint.textContent = 'อุปกรณ์หรือเบราว์เซอร์นี้ยังไม่รองรับการแจ้งเตือนเว็บ'; return;
    }
    if (Notification.permission === 'granted' && localStorage.getItem(enabledKey) === '1') { action.textContent = 'ปิดแจ้งเตือน'; action.style.background = '#475569'; }
    action.onclick = async () => {
      try {
        if (deferredInstallPrompt && !isStandalone()) {
          deferredInstallPrompt.prompt(); await deferredInstallPrompt.userChoice; deferredInstallPrompt = null;
          if (!isStandalone()) return;
        }
        if (isIos() && !isStandalone()) { alert('บน iPhone ให้เปิดหน้านี้ด้วย Safari แล้วเลือก แชร์ → เพิ่มไปยังหน้าจอโฮมก่อน'); return; }
        if (localStorage.getItem(enabledKey) === '1') {
          const registration = await navigator.serviceWorker.ready;
          const subscription = await registration.pushManager.getSubscription();
          if (subscription) {
            const response = await fetch('/api/push?action=unsubscribe', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-id-token': activeToken }, body: JSON.stringify({ audience: activeAudience, endpoint: subscription.endpoint }) });
            const result = await response.json().catch(() => ({})); if (!response.ok) throw new Error(result.error || 'ปิดการแจ้งเตือนไม่สำเร็จ');
          }
          localStorage.removeItem(enabledKey); action.textContent = 'เปิดแจ้งเตือน'; action.style.background = '#166534';
          hint.textContent = 'ปิดการแจ้งเตือน RunDrop สำหรับบัญชีนี้แล้ว'; return;
        }
        const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
        if (permission !== 'granted') { hint.textContent = 'ยังไม่ได้อนุญาตแจ้งเตือน สามารถเปิดได้จากการตั้งค่าเบราว์เซอร์'; return; }
        action.disabled = true; action.textContent = 'กำลังเปิด…';
        const [configResponse, registration] = await Promise.all([
          fetch('/api/push?action=config').then(async response => { const data = await response.json(); if (!response.ok) throw new Error(data.error || 'push config unavailable'); return data; }),
          navigator.serviceWorker.ready
        ]);
        let subscription = await registration.pushManager.getSubscription();
        if (!subscription) subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeKey(configResponse.publicKey) });
        const response = await fetch('/api/push?action=subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-id-token': activeToken }, body: JSON.stringify({ audience: activeAudience, subscription: subscription.toJSON() }) });
        const result = await response.json().catch(() => ({})); if (!response.ok) throw new Error(result.error || 'บันทึกการแจ้งเตือนไม่สำเร็จ');
        localStorage.setItem(enabledKey, '1'); action.textContent = 'ปิดแจ้งเตือน'; hint.textContent = 'พร้อมรับการแจ้งเตือน RunDrop แม้ปิดหน้าเว็บ'; action.style.background = '#475569';
      } catch (error) {
        hint.textContent = error.message || 'เปิดการแจ้งเตือนไม่สำเร็จ'; action.textContent = 'ลองอีกครั้ง';
      } finally { action.disabled = false; }
    };
  }

  function decodeKey(value) {
    const padding = '='.repeat((4 - value.length % 4) % 4);
    const binary = atob((value + padding).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, character => character.charCodeAt(0));
  }
  window.RunDropPwa = Object.freeze({ activate(idToken, audience) { activeToken = idToken; activeAudience = audience; renderControl(); } });
})();
