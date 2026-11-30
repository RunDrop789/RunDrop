(() => {
  const active = new Map();
  let overlay;
  let message;

  function ensureOverlay() {
    if (overlay || !document.body) return;
    const style = document.createElement('style');
    style.textContent = `
      @keyframes rundrop-logo-spin { to { transform: rotate(360deg); } }
      @keyframes rundrop-loading-pulse { 50% { opacity: .45; transform: scale(.92); } }
      .rundrop-logo-spin { animation: rundrop-logo-spin 1.6s linear infinite; }
      #rundropLoadingOverlay { position: fixed; inset: 0; z-index: 100000; display: grid; place-items: center; padding: 24px; background: rgba(248,250,252,.88); backdrop-filter: blur(3px); }
      #rundropLoadingOverlay[hidden] { display: none; }
      #rundropLoadingCard { display: flex; min-width: 190px; flex-direction: column; align-items: center; gap: 14px; border: 1px solid #dcfce7; border-radius: 22px; background: white; padding: 24px 30px; box-shadow: 0 18px 50px rgba(15,23,42,.16); }
      #rundropLoadingLogo { width: 76px; height: 76px; border-radius: 50%; object-fit: cover; box-shadow: 0 0 0 5px #dcfce7; }
      #rundropLoadingMessage { color: #14532d; font: 700 14px/1.5 system-ui, sans-serif; text-align: center; }
      #rundropLoadingDots { display: flex; gap: 5px; }
      #rundropLoadingDots i { width: 6px; height: 6px; border-radius: 50%; background: #16a34a; animation: rundrop-loading-pulse .8s ease-in-out infinite; }
      #rundropLoadingDots i:nth-child(2) { animation-delay: .15s; } #rundropLoadingDots i:nth-child(3) { animation-delay: .3s; }
      @media (prefers-reduced-motion: reduce) { #rundropLoadingLogo, #rundropLoadingDots i { animation-duration: 3s; } }
    `;
    document.head.appendChild(style);
    overlay = document.createElement('div');
    overlay.id = 'rundropLoadingOverlay';
    overlay.hidden = true;
    overlay.setAttribute('role', 'status');
    overlay.setAttribute('aria-live', 'polite');
    overlay.innerHTML = '<div id="rundropLoadingCard"><img id="rundropLoadingLogo" src="/logo.jpg" alt="RunDrop"><span id="rundropLoadingMessage"></span><span id="rundropLoadingDots" aria-hidden="true"><i></i><i></i><i></i></span></div>';
    document.body.appendChild(overlay);
    message = overlay.querySelector('#rundropLoadingMessage');
  }

  function render() {
    ensureOverlay();
    if (!overlay) return;
    if (active.size === 0) {
      overlay.hidden = true;
      return;
    }
    message.textContent = [...active.values()].at(-1);
    overlay.hidden = false;
  }

  function show(text = 'กำลังโหลดข้อมูล...') {
    const token = Symbol('rundrop-loading');
    active.set(token, String(text));
    render();
    return token;
  }

  function hide(token) {
    if (arguments.length === 0) active.clear();
    else active.delete(token);
    render();
  }

  async function during(text, task) {
    const token = show(text);
    try { return await task(); }
    finally { hide(token); }
  }

  window.RunDropLoading = { show, hide, during };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ensureOverlay, { once: true });
  else ensureOverlay();
})();
