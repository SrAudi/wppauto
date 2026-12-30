/**
 * view-switcher.js — Restrição automática estrita entre Desktop (/app.html) e Mobile (/mobile.html).
 *
 * Sem troca manual nem overrides por cookie/querystring:
 *  - Dispositivos móveis (UA mobile ou viewport <= 820px) permanecem restritos a /mobile.html
 *  - Dispositivos desktop (UA desktop e viewport > 820px) permanecem restritos a /app.html
 */

(function initViewSwitcher() {
  const MOBILE_BREAKPOINT_PX = 820;
  const MOBILE_UA_RE = /Android.*Mobile|iPhone|iPod|Windows Phone|IEMobile|Opera Mini|BlackBerry|BB10|webOS/i;
  let _resizeBound = false;

  function clearLegacyOverrides() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        localStorage.removeItem('jc_view_mode');
      }
    } catch (e) { /* ignora */ }
    try {
      if (typeof document !== 'undefined') {
        document.cookie = 'jc_view=; Path=/; Max-Age=0; SameSite=Lax';
      }
    } catch (e) { /* ignora */ }
  }

  function detectMobileDevice() {
    try {
      const ua = (typeof navigator !== 'undefined' && navigator && navigator.userAgent) ? navigator.userAgent : '';
      if (MOBILE_UA_RE.test(ua)) return true;

      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        if (window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT_PX}px)`).matches) return true;
      }
      if (typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth > 0) {
        if (window.innerWidth <= MOBILE_BREAKPOINT_PX) return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  function resolveTargetMode() {
    return detectMobileDevice() ? 'mobile' : 'desktop';
  }

  function getTargetUrl(mode) {
    const target = (mode === 'mobile' || mode === 'desktop') ? mode : resolveTargetMode();
    return target === 'mobile' ? '/mobile.html' : '/app.html';
  }

  function enforceView(currentView) {
    const curr = String(currentView || '').trim().toLowerCase();
    if (curr !== 'mobile' && curr !== 'desktop') return false;

    clearLegacyOverrides();

    const desired = resolveTargetMode();
    if (desired !== curr) {
      // Guarda anti-loop: evita redirecionamentos repetidos em < 2s
      try {
        if (typeof sessionStorage !== 'undefined' && sessionStorage) {
          const lastTs = Number(sessionStorage.getItem('jc_view_redir_ts') || '0');
          if (lastTs && (Date.now() - lastTs) < 2000) return false;
          sessionStorage.setItem('jc_view_redir_ts', String(Date.now()));
        }
      } catch (e) { /* ignora */ }

      const url = getTargetUrl(desired);
      if (typeof window !== 'undefined' && window.location) {
        if (typeof window.location.replace === 'function') window.location.replace(url);
        else window.location.href = url;
      }
      return true;
    }

    // Monitora redimensionamento para manter desktop em /app.html e telas estreitas em /mobile.html
    if (!_resizeBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      _resizeBound = true;
      let timer = null;
      window.addEventListener('resize', () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          const next = resolveTargetMode();
          if (next !== curr && window.location) {
            const nextUrl = getTargetUrl(next);
            if (typeof window.location.replace === 'function') window.location.replace(nextUrl);
            else window.location.href = nextUrl;
          }
        }, 250);
      });
    }

    return false;
  }

  const api = {
    MOBILE_BREAKPOINT_PX,
    detectMobileDevice,
    resolveTargetMode,
    getTargetUrl,
    enforceView,
    autoRedirectIfNeeded: enforceView,
  };

  if (typeof window !== 'undefined') {
    window.viewSwitcher = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
