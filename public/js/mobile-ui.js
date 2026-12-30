/**
 * mobile-ui.js — Controlador da experiência Mobile Clean & Premium (public/mobile.html).
 *
 * Mantém 100% da lógica de negócio nos módulos compartilhados (app.js, chat.js, ai-copilot.js,
 * conversations.js, etc.), adicionando orquestração visual mobile:
 *  - Bottom Navigation Bar (Chats, IA, WhatsApp, Mais)
 *  - Modo Chat Full-Screen Slim (oculta topbar/bottom nav e adapta teclado via visualViewport)
 *  - Exclusividade mútua de camadas/balões no chat (ZERO sobreposições entre sheets, popovers e Repasse)
 *  - Chips de filtro de status na Caixa sincronizados com #filtroStatus
 */

window.mobileUI = {
  _bound: false,
  _activeSheet: null,

  isMobileView() {
    return Boolean(typeof document !== 'undefined' && document.body && document.body.classList && document.body.classList.contains('mobile-body'));
  },

  init() {
    if (this._bound) return;
    this._bound = true;

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', (ev) => {
        if (ev && ev.key === 'Escape') {
          this.fecharTodosSheets();
        }
      });
    }

    // Adapta altura quando teclado virtual abre no iOS/Android
    if (typeof window !== 'undefined' && window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
      const syncViewport = () => {
        const shell = document.getElementById('mobileShell');
        if (!shell || !window.visualViewport) return;
        const h = Math.round(window.visualViewport.height);
        if (h > 240) {
          shell.style.height = h + 'px';
        }
      };
      window.visualViewport.addEventListener('resize', syncViewport);
    }

    this._observarBadgeNaoLidas();
  },

  _observarBadgeNaoLidas() {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const src = document.getElementById('badgeNaoLidas');
    const dst = document.getElementById('mBadgeNaoLidas');
    if (!src || !dst) return;
    const sync = () => {
      const txt = (src.textContent || '0').trim();
      const hidden = src.classList.contains('hidden') || txt === '' || txt === '0';
      dst.textContent = txt || '0';
      dst.classList.toggle('hidden', hidden);
    };
    sync();
    try {
      const obs = new MutationObserver(sync);
      obs.observe(src, { attributes: true, childList: true, characterData: true, subtree: true });
    } catch (e) { /* ignora */ }
  },

  onAuthReady(usuario) {
    this.init();
    const isAdmin = Boolean(usuario && Number(usuario.cargo_nivel) >= 3);
    const userEl = document.getElementById('mobileMoreUser');
    if (userEl && usuario) {
      const cargo = usuario.cargo_nome || usuario.cargo || '';
      userEl.textContent = cargo ? `${usuario.nome} · ${cargo}` : (usuario.nome || '');
    }
    const adminGroup = document.getElementById('mobileMoreAdminGroup');
    if (adminGroup) {
      adminGroup.classList.toggle('hidden', !isAdmin);
    }
    document.querySelectorAll('[data-mobile-admin-only="true"]').forEach((el) => {
      el.classList.toggle('hidden', !isAdmin);
    });
  },

  onSecaoMudou(id, titulo) {
    const inChat = id === 'chat';
    if (typeof document !== 'undefined' && document.body && document.body.classList) {
      document.body.classList.toggle('mobile-in-chat', inChat);
    }
    const titleEl = document.getElementById('tituloSecao');
    if (titleEl && titulo) titleEl.textContent = titulo;

    this.fecharTodosSheets();

    const primaryTabs = ['caixa', 'ia-humanizada', 'whatsapp'];
    document.querySelectorAll('.m-nav-btn').forEach((btn) => btn.classList.remove('active'));
    if (primaryTabs.includes(id)) {
      const activeBtn = document.getElementById('mNav-' + id);
      if (activeBtn) activeBtn.classList.add('active');
    } else if (!inChat) {
      const maisBtn = document.getElementById('mNav-mais');
      if (maisBtn) maisBtn.classList.add('active');
    }
  },

  onCountsAtualizados(cts) {
    if (!cts) return;
    const setBadge = (id, val) => {
      const el = document.getElementById(id);
      if (!el) return;
      const n = Math.max(0, Number(val) || 0);
      el.textContent = n > 99 ? '99+' : String(n);
      el.classList.toggle('hidden', n <= 0);
    };
    setBadge('badgeNaoLidasIG', cts.instagram);
    setBadge('badgeNaoLidasFB', cts.facebook);
    setBadge('badgeNaoLidasOLX', cts.olx);
  },

  onWaStatus(data) {
    const status = (data && data.status) || 'desconectado';
    const dotTop = document.getElementById('mDotWaTop');
    const dotNav = document.getElementById('mDotWaNav');
    const lblTop = document.getElementById('mLabelWaTop');
    const applyDot = (el) => {
      if (!el || !el.classList) return;
      el.classList.remove('is-online', 'is-warn');
      if (status === 'conectado') el.classList.add('is-online');
      else if (status === 'qr' || status === 'conectando') el.classList.add('is-warn');
    };
    applyDot(dotTop);
    applyDot(dotNav);
    if (lblTop) {
      const map = { conectado: 'Online', qr: 'QR', conectando: 'Conectando', desconectado: 'Offline' };
      lblTop.textContent = map[status] || 'Offline';
    }
  },

  onAiStatus(status) {
    const active = Boolean(status && status.enabled && status.configured);
    const dot = document.getElementById('mDotIaNav');
    if (dot && dot.classList) {
      dot.classList.toggle('bg-emerald-400', active);
      dot.classList.toggle('bg-zinc-500', !active);
    }
  },

  /**
   * Exclusividade mútua no chat mobile: garante que nenhuma camada (sheets, popovers,
   * Copiloto IA ou Repasse expandido) fique aberta em cima de outra.
   */
  onChatOverlayOpen(source) {
    if (source !== 'copiloto' && window.aiCopilot && typeof window.aiCopilot.fecharPainelChat === 'function') {
      const iaPanel = document.getElementById('painelCopilotoIA');
      if (iaPanel && !iaPanel.classList.contains('hidden')) {
        window.aiCopilot.fecharPainelChat();
      }
    }
    if (source !== 'emoji' && source !== 'rapido' && window.chat && typeof window.chat.fecharPopovers === 'function') {
      window.chat.fecharPopovers();
    }
    if (source !== 'actions') this._fecharSheetEl('mobileChatActionsSheet');
    if (source !== 'tools') this._fecharSheetEl('mobileComposerToolsSheet');
    if (source !== 'more') this._fecharSheetEl('mobileMoreSheet');

    const anySheetOpen = source === 'actions' || source === 'tools' || source === 'more';
    const backdrop = document.getElementById('mobileSheetBackdrop');
    if (backdrop && backdrop.classList && !anySheetOpen) {
      backdrop.classList.add('hidden');
    }

    // Recolhe o balão de Repasse expandido quando abre outra camada flutuante
    if (source !== 'briefing' && window.aiCopilot && window.aiCopilot._briefingCollapsed === false && this.isMobileView()) {
      window.aiCopilot._briefingCollapsed = true;
      if (typeof window.aiCopilot.renderBriefing === 'function') {
        window.aiCopilot.renderBriefing((window.chat && window.chat.conversaAtual) || null);
      }
    }
  },

  onCopilotoToggle(aberto) {
    const backdrop = document.getElementById('mobileIaBackdrop');
    if (backdrop && backdrop.classList) {
      backdrop.classList.toggle('hidden', !aberto);
    }
    if (aberto) {
      this.onChatOverlayOpen('copiloto');
    }
  },

  selecionarStatus(statusVal) {
    const sel = document.getElementById('filtroStatus');
    if (sel) sel.value = statusVal || '';
    document.querySelectorAll('#mFiltroStatusChips .m-chip').forEach((btn) => {
      const v = btn.getAttribute('data-status') || '';
      btn.classList.toggle('active', v === (statusVal || ''));
    });
    if (window.conversations && typeof window.conversations.carregar === 'function') {
      window.conversations.carregar();
    }
  },

  abrirSecaoDoMenu(secaoId) {
    this.fecharTodosSheets();
    if (window.app && typeof window.app.mostrarSecao === 'function') {
      window.app.mostrarSecao(secaoId);
    }
  },

  _abrirSheetEl(sheetId, sourceKey) {
    this.onChatOverlayOpen(sourceKey);
    const sheet = document.getElementById(sheetId);
    const backdrop = document.getElementById('mobileSheetBackdrop');
    if (sheet && sheet.classList) sheet.classList.remove('hidden');
    if (backdrop && backdrop.classList) backdrop.classList.remove('hidden');
    this._activeSheet = sheetId;
  },

  _fecharSheetEl(sheetId) {
    const sheet = document.getElementById(sheetId);
    if (sheet && sheet.classList) sheet.classList.add('hidden');
    if (this._activeSheet === sheetId) this._activeSheet = null;
  },

  toggleMoreSheet(force) {
    const sheet = document.getElementById('mobileMoreSheet');
    if (!sheet) return;
    const isHidden = sheet.classList.contains('hidden');
    const shouldOpen = force === undefined ? isHidden : Boolean(force);
    if (shouldOpen) this._abrirSheetEl('mobileMoreSheet', 'more');
    else this.fecharTodosSheets();
  },

  toggleChatActionsSheet(force) {
    const sheet = document.getElementById('mobileChatActionsSheet');
    if (!sheet) return;
    const isHidden = sheet.classList.contains('hidden');
    const shouldOpen = force === undefined ? isHidden : Boolean(force);
    if (shouldOpen) this._abrirSheetEl('mobileChatActionsSheet', 'actions');
    else this.fecharTodosSheets();
  },

  toggleComposerToolsSheet(force) {
    const sheet = document.getElementById('mobileComposerToolsSheet');
    if (!sheet) return;
    const isHidden = sheet.classList.contains('hidden');
    const shouldOpen = force === undefined ? isHidden : Boolean(force);
    if (shouldOpen) this._abrirSheetEl('mobileComposerToolsSheet', 'tools');
    else this.fecharTodosSheets();
  },

  fecharTodosSheets() {
    ['mobileMoreSheet', 'mobileChatActionsSheet', 'mobileComposerToolsSheet'].forEach((id) => {
      const el = document.getElementById(id);
      if (el && el.classList) el.classList.add('hidden');
    });
    const backdrop = document.getElementById('mobileSheetBackdrop');
    if (backdrop && backdrop.classList) backdrop.classList.add('hidden');
    const iaBackdrop = document.getElementById('mobileIaBackdrop');
    if (iaBackdrop && iaBackdrop.classList) iaBackdrop.classList.add('hidden');
    this._activeSheet = null;
  },

  fecharCopilotoSheet() {
    if (window.aiCopilot && typeof window.aiCopilot.fecharPainelChat === 'function') {
      window.aiCopilot.fecharPainelChat();
    }
    const iaBackdrop = document.getElementById('mobileIaBackdrop');
    if (iaBackdrop && iaBackdrop.classList) iaBackdrop.classList.add('hidden');
  },
};
