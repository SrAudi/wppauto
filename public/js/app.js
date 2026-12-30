/**
 * app.js — Shell da SPA: navegação entre seções, estado de auth, logout.
 */

const COOKIE_NAME = 'wpp_session';
window.app = {
  usuario: null,
  secaoAtual: null,

  async init() {
    try {
      const data = await window.api('/api/auth/me');
      this.usuario = data.user;
      this.firebaseConfigured = data.firebase_configured !== false;
      this.renderShell();
      window.notificacoes && window.notificacoes.init();
      if (!this.firebaseConfigured && Number(this.usuario && this.usuario.cargo_nivel) >= 3) {
        this.mostrarSecao('firebase');
        return;
      }
      this.mostrarSecao('caixa');
      this.conectarSocket();
      window.socketIO.on('socket:connected', () => {
        if (this.secaoAtual === 'chat' && window.chat && typeof window.chat.sincronizarMensagensNovas === 'function') {
          window.chat.sincronizarMensagensNovas();
        } else if (this.secaoAtual === 'caixa') {
          window.conversations && window.conversations.carregar();
        } else if (this.secaoAtual === 'grupos') {
          window.grupos && window.grupos.carregar();
        }
      });
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState !== 'visible') return;
          if (this.secaoAtual === 'chat' && window.chat && typeof window.chat.sincronizarMensagensNovas === 'function') {
            window.chat.sincronizarMensagensNovas();
          } else if (this.secaoAtual === 'caixa') {
            window.conversations && window.conversations.carregar();
          } else if (this.secaoAtual === 'grupos') {
            window.grupos && window.grupos.carregar();
          }
        });
      }
      window.socketIO.on('message:new', (p) => window.chat && window.chat.receberMensagem(p));
      window.socketIO.on('message:sent', (p) => window.chat && window.chat.receberMensagem(p));
      window.socketIO.on('message:status', (p) => window.chat && window.chat.atualizarStatus(p));
      window.socketIO.on('ai:auto_preview', (p) => window.aiCopilot && typeof window.aiCopilot.handleAutoPreview === 'function' && window.aiCopilot.handleAutoPreview(p));
      window.socketIO.on('system:update_status', (p) => window.systemUpdate && typeof window.systemUpdate.handleStatusEvent === 'function' && window.systemUpdate.handleStatusEvent(p));
      window.socketIO.on('sla:waiting_alert', (p) => window.notificacoes && typeof window.notificacoes.receberAlertaSla === 'function' && window.notificacoes.receberAlertaSla(p));
      window.socketIO.on('reputation:updated', (p) => window.reputationUI && typeof window.reputationUI.handleRealtimeUpdate === 'function' && window.reputationUI.handleRealtimeUpdate(p));
      window.socketIO.on('notification:message', (p) => {
        window.notificacoes && window.notificacoes.receber(p);
        if (
          p && p.conversationId != null &&
          this.secaoAtual === 'chat' &&
          window.chat &&
          window.chat.conversaId != null &&
          String(window.chat.conversaId) === String(p.conversationId) &&
          typeof window.chat.sincronizarMensagensNovas === 'function'
        ) {
          window.chat.sincronizarMensagensNovas();
        }
        const ch = (p && p.channel) || 'whatsapp';
        if (ch === 'instagram') {
          if (this.secaoAtual === 'instagram-direct') window.instagramInbox && window.instagramInbox.carregar();
          else window.instagramInbox && window.instagramInbox.atualizarContadorMenu();
        } else if (ch === 'facebook') {
          if (this.secaoAtual === 'facebook-messenger') window.facebookInbox && window.facebookInbox.carregar();
          else window.facebookInbox && window.facebookInbox.atualizarContadorMenu();
        } else if (ch === 'olx') {
          if (this.secaoAtual === 'olx-chat') window.olxInbox && window.olxInbox.carregar();
          else window.olxInbox && window.olxInbox.atualizarContadorMenu();
        } else {
          if (p && !p.is_group && this.secaoAtual === 'caixa') window.conversations && window.conversations.carregar();
          if (p && p.is_group && this.secaoAtual === 'grupos') window.grupos && window.grupos.carregar();
        }
      });
      window.socketIO.on('conversation:new', (p) => {
        const convObj = (p && p.conversation) || p || {};
        if (
          this.secaoAtual === 'chat' &&
          window.chat &&
          typeof window.chat.acompanharNovaConversaDoContato === 'function'
        ) {
          window.chat.acompanharNovaConversaDoContato(convObj);
        }
        const ch = convObj.channel || 'whatsapp';
        const isGroup = Boolean(convObj.is_group);
        if (ch === 'instagram') {
          if (this.secaoAtual === 'instagram-direct') window.instagramInbox && window.instagramInbox.carregar();
          else window.instagramInbox && window.instagramInbox.atualizarContadorMenu();
        } else if (ch === 'facebook') {
          if (this.secaoAtual === 'facebook-messenger') window.facebookInbox && window.facebookInbox.carregar();
          else window.facebookInbox && window.facebookInbox.atualizarContadorMenu();
        } else if (ch === 'olx') {
          if (this.secaoAtual === 'olx-chat') window.olxInbox && window.olxInbox.carregar();
          else window.olxInbox && window.olxInbox.atualizarContadorMenu();
        } else {
          if (!isGroup && this.secaoAtual === 'caixa') window.conversations && window.conversations.carregar();
          if (isGroup && this.secaoAtual === 'grupos') window.grupos && window.grupos.carregar();
        }
      });
      window.socketIO.on('group:updated', () => {
        if (this.secaoAtual === 'grupos') window.grupos && window.grupos.carregar();
        if (this.secaoAtual === 'contatos') window.contatos && window.contatos.carregar();
      });
      const recarregarCaixaAtual = () => {
        if (this.secaoAtual === 'caixa') window.conversations && window.conversations.carregar();
        if (this.secaoAtual === 'instagram-direct') window.instagramInbox && window.instagramInbox.carregar();
        if (this.secaoAtual === 'facebook-messenger') window.facebookInbox && window.facebookInbox.carregar();
        if (this.secaoAtual === 'olx-chat') window.olxInbox && window.olxInbox.carregar();
        if (this.secaoAtual === 'dashboard' && window.dashboard && typeof window.dashboard.agendarAtualizacaoSuave === 'function') {
          window.dashboard.agendarAtualizacaoSuave();
        }
      };
      const atualizarContadoresExternos = () => {
        if (this.secaoAtual !== 'instagram-direct') window.instagramInbox && window.instagramInbox.atualizarContadorMenu();
        if (this.secaoAtual !== 'facebook-messenger') window.facebookInbox && window.facebookInbox.atualizarContadorMenu();
        if (this.secaoAtual !== 'olx-chat') window.olxInbox && window.olxInbox.atualizarContadorMenu();
      };
      window.socketIO.on('conversation:assigned', (p) => { recarregarCaixaAtual(); window.chat && window.chat.atualizarConversa(p); });
      window.socketIO.on('conversation:status_changed', (p) => { recarregarCaixaAtual(); window.chat && window.chat.atualizarStatusConv(p); });
      window.socketIO.on('conversation:updated', (p) => {
        recarregarCaixaAtual();
        if (window.chat && typeof window.chat.handleConversaAtualizada === 'function') window.chat.handleConversaAtualizada(p);
      });
      window.socketIO.on('conversation:read', (p) => {
        if (window.notificacoes && p && p.conversationId) window.notificacoes.marcarComoLida(p.conversationId);
        recarregarCaixaAtual();
        if (this.secaoAtual === 'grupos') window.grupos && window.grupos.carregar();
        atualizarContadoresExternos();
      });
      window.socketIO.on('conversation:deleted', (p) => {
        recarregarCaixaAtual();
        if (this.secaoAtual === 'grupos') window.grupos && window.grupos.carregar();
        atualizarContadoresExternos();
        if (this.secaoAtual === 'dashboard') window.dashboard && window.dashboard.carregar();
        if (window.chat && typeof window.chat.handleConversaExcluida === 'function') window.chat.handleConversaExcluida(p);
        if (window.notificacoes && p) {
          const ids = Array.isArray(p.deletedIds) && p.deletedIds.length
            ? p.deletedIds
            : (p.conversationId ? [p.conversationId] : []);
          ids.forEach((cid) => window.notificacoes.marcarComoLida(cid));
        }
      });
      window.socketIO.on('contact:updated', (p) => {
        recarregarCaixaAtual();
        if (this.secaoAtual === 'grupos') window.grupos && window.grupos.carregar();
        if (this.secaoAtual === 'contatos') window.contatos && window.contatos.carregar();
        if (window.chat && typeof window.chat.atualizarContato === 'function') window.chat.atualizarContato(p);
      });
      window.socketIO.on('wa:status', (p) => {
        window.whatsapp && window.whatsapp.atualizarStatus(p);
        if (p && p.status === 'conectado') {
          if (this.secaoAtual === 'caixa') window.conversations && window.conversations.carregar();
          if (this.secaoAtual === 'chat' && window.chat && typeof window.chat.recarregarAvatar === 'function') window.chat.recarregarAvatar();
        }
      });
      window.socketIO.on('ig:status', (p) => {
        window.instagramConfig && window.instagramConfig.atualizarStatus(p);
      });
      window.socketIO.on('fb:status', (p) => {
        window.facebookConfig && window.facebookConfig.atualizarStatus(p);
      });
      window.socketIO.on('olx:status', (p) => {
        window.olxConfig && window.olxConfig.atualizarStatus(p);
      });
      // Carrega status iniciais (WhatsApp + Instagram + Facebook + OLX) + 1 chamada unificada de contadores
      window.whatsapp && window.whatsapp.atualizar();
      window.instagramConfig && window.instagramConfig.atualizar();
      window.facebookConfig && window.facebookConfig.atualizar();
      window.olxConfig && window.olxConfig.atualizar();
      window.api('/api/conversations/counts').then((res) => {
        const cts = (res && res.counts) || {};
        const setBadge = (elId, val) => {
          const el = document.getElementById(elId);
          if (!el) return;
          const n = Math.max(0, Number(val) || 0);
          el.textContent = n > 99 ? '99+' : String(n);
          el.classList.toggle('hidden', n <= 0);
        };
        setBadge('badgeNaoLidasIG', cts.instagram);
        setBadge('badgeNaoLidasFB', cts.facebook);
        setBadge('badgeNaoLidasOLX', cts.olx);
        if (window.mobileUI && typeof window.mobileUI.onCountsAtualizados === 'function') {
          window.mobileUI.onCountsAtualizados(cts);
        }
      }).catch(() => {});
      window.aiCopilot && typeof window.aiCopilot.carregarStatus === 'function' && window.aiCopilot.carregarStatus();
      window.systemUpdate && typeof window.systemUpdate.carregarStatus === 'function' && window.systemUpdate.carregarStatus();
    } catch (e) {
      if (window.location.pathname.endsWith('login.html')) return;
      window.location.replace('/login.html');
    }
  },

  renderShell() {
    const el = document.getElementById('sidebarUser');
    if (el && this.usuario) {
      const cargo = this.usuario.cargo_nome || this.usuario.cargo || '';
      el.textContent = cargo ? `${this.usuario.nome} (${cargo})` : this.usuario.nome;
    }
    const isAdmin = Boolean(this.usuario && Number(this.usuario.cargo_nivel) >= 3);
    const isManager = Boolean(this.usuario && Number(this.usuario.cargo_nivel) >= 2);
    const adminOnly = ['nav-usuarios', 'nav-departamentos', 'nav-automacoes', 'nav-auditoria', 'nav-backup', 'nav-firebase', 'nav-atualizacoes'];
    adminOnly.forEach((id) => {
      const e = document.getElementById(id);
      if (e) e.style.display = isAdmin ? 'flex' : 'none';
    });
    const navRep = document.getElementById('nav-reputacao');
    if (navRep) navRep.style.display = isManager ? 'flex' : 'none';
    if (window.mobileUI && typeof window.mobileUI.onAuthReady === 'function') {
      window.mobileUI.onAuthReady(this.usuario);
    }
  },

  mostrarSecao(id) {
    if (this.secaoAtual === 'chat' && id !== 'chat' && window.chat) {
      if (typeof window.chat.aoSairDaTela === 'function') {
        window.chat.aoSairDaTela();
      } else {
        if (typeof window.chat.cancelarGravacao === 'function') window.chat.cancelarGravacao(true);
        if (typeof window.chat._pararTodosAudios === 'function') window.chat._pararTodosAudios();
      }
    }
    document.querySelectorAll('.secao').forEach((s) => s.classList.add('hidden'));
    const alvo = document.getElementById('secao-' + id);
    if (alvo) alvo.classList.remove('hidden');
    const titulos = { caixa:'Caixa de Atendimento', grupos:'Grupos do WhatsApp', 'instagram-direct':'Instagram Direct', 'facebook-messenger':'Facebook Messenger', 'olx-chat':'OLX Chat', chat:'Conversa', contatos:'Contatos', dashboard:'Dashboard', usuarios:'Usuários e Cargos', departamentos:'Departamentos', automacoes:'Automações', 'ia-humanizada':'IA Humanizada', reputacao:'Reputação & SLA', respostas:'Respostas Rápidas', auditoria:'Auditoria', whatsapp:'WhatsApp', instagram:'Instagram Direct', facebook:'Facebook Messenger', olx:'OLX Chat', backup:'Backup', firebase:'Banco de Dados (Firebase)', atualizacoes:'Atualizações do Sistema', suporte:'Suporte e Tutoriais', perfil:'Perfil' };
    const tituloEl = document.getElementById('tituloSecao');
    if (tituloEl) tituloEl.textContent = titulos[id] || id;
    this.secaoAtual = id;
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
    const nav = document.getElementById('nav-' + id);
    if (nav) nav.classList.add('active');
    const sidebarEl = document.getElementById('sidebar');
    if (sidebarEl) sidebarEl.classList.remove('open');
    const overlayEl = document.getElementById('sidebarOverlay');
    if (overlayEl) overlayEl.classList.add('hidden');
    if (window.mobileUI && typeof window.mobileUI.onSecaoMudou === 'function') {
      window.mobileUI.onSecaoMudou(id, titulos[id] || id);
    }
    if (id === 'caixa') window.conversations && window.conversations.carregar();
    else if (id === 'grupos') window.grupos && window.grupos.carregar();
    else if (id === 'instagram-direct') window.instagramInbox && window.instagramInbox.carregar();
    else if (id === 'facebook-messenger') window.facebookInbox && window.facebookInbox.carregar();
    else if (id === 'olx-chat') window.olxInbox && window.olxInbox.carregar();
    else if (id === 'dashboard') window.dashboard && window.dashboard.carregar();
    else if (id === 'contatos') window.contatos && window.contatos.carregar();
    else if (id === 'usuarios') window.usuarios && window.usuarios.carregar();
    else if (id === 'departamentos') window.departamentos && window.departamentos.carregar();
    else if (id === 'automacoes') window.automacoes && window.automacoes.carregar();
    else if (id === 'ia-humanizada') window.aiCopilot && window.aiCopilot.carregar();
    else if (id === 'reputacao') window.reputationUI && window.reputationUI.carregar();
    else if (id === 'respostas') window.quickreplies && window.quickreplies.carregar();
    else if (id === 'auditoria') window.audit && window.audit.carregar();
    else if (id === 'whatsapp') window.whatsapp && window.whatsapp.carregar();
    else if (id === 'instagram') window.instagramConfig && window.instagramConfig.carregar();
    else if (id === 'facebook') window.facebookConfig && window.facebookConfig.carregar();
    else if (id === 'olx') window.olxConfig && window.olxConfig.carregar();
    else if (id === 'backup') window.backup && window.backup.carregar();
    else if (id === 'firebase') window.firebaseConfigUI && window.firebaseConfigUI.carregar();
    else if (id === 'atualizacoes') window.systemUpdate && window.systemUpdate.carregar();
    else if (id === 'suporte') window.suporte && window.suporte.carregar();
    else if (id === 'perfil') window.perfil && window.perfil.carregar();
  },

  toggleSidebar(force) {
    const s = document.getElementById('sidebar');
    const o = document.getElementById('sidebarOverlay');
    if (!s || !o) return;
    if (force === undefined) {
      const open = !s.classList.contains('open');
      s.classList.toggle('open');
      o.classList.toggle('hidden', !open);
    } else {
      s.classList.toggle('open', force);
      o.classList.toggle('hidden', !force);
    }
  },

  async logout() {
    try {
      if (window.firebaseClient && typeof window.firebaseClient.signOut === 'function') {
        await window.firebaseClient.signOut();
      }
    } catch (e) {}
    try { await window.api('/api/auth/logout', { method: 'POST' }); } catch (e) {}
    document.cookie = COOKIE_NAME + '=; Path=/; Max-Age=0';
    window.location.replace('/login.html');
  },

  conectarSocket() {
    window.socketIO.conectar();
  },
};
