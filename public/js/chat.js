/**
 * chat.js — Conversa individual estilo WhatsApp (tema dark JC):
 *  - Cabeçalho com foto de perfil real e regra nome do contato / apenas número.
 *  - Renderização inline de imagens (com lightbox), vídeos, áudios (player estilo WhatsApp com ondas) e documentos.
 *  - Envio de anexos (menu Fotos/Vídeos, Documentos, Áudio + preview + legenda + drag-and-drop + Ctrl+V).
 *  - Gravação de áudio estilo WhatsApp (ondas ao vivo, pausa com pré-escuta, cancelar, envio PTT).
 *  - Seletor de emojis embutido e respostas rápidas.
 */

window.chat = {
  conversaId: null,
  conversaAtual: null,
  contato: null,
  _anexoPendente: null,
  _previewObjectUrl: null,
  _uiBound: false,
  _audioAtivo: null,
  _audioEls: new Map(),
  _rec: null,

  _h() {
    if (window.chatHelpers) return window.chatHelpers;
    // Fallback mínimo para ambientes isolados de teste sem chat-helpers.js
    const esc = (t) => {
      const d = document.createElement('div');
      d.textContent = t == null ? '' : String(t);
      return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    };
    return {
      escapeHtml: esc,
      formatPhoneNumber: (v) => String(v || ''),
      getContactDisplay: (c) => {
        const nome = (c && (c.contato_nome || c.nome)) || '';
        const tel = (c && (c.telefone || c.wa_id)) || '';
        return nome
          ? { title: nome, subtitle: tel, hasName: true, initial: nome.charAt(0).toUpperCase(), phoneFormatted: tel }
          : { title: tel || 'Contato', subtitle: '', hasName: false, initial: '', phoneFormatted: tel };
      },
      renderAvatarHtml: () => '',
      formatDuration: (s) => {
        const n = Math.max(0, Math.floor(Number(s) || 0));
        return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
      },
      formatFileSize: (b) => (b ? `${Math.round(b / 1024)} KB` : ''),
    };
  },

  _bindUiOnce() {
    if (this._uiBound) return;
    this._uiBound = true;

    const lista = document.getElementById('listaMensagens');
    if (lista && typeof lista.addEventListener === 'function') {
      lista.addEventListener('click', (ev) => this._handleListaClick(ev));
    }

    const inputMsg = document.getElementById('inputMsg');
    if (inputMsg && typeof inputMsg.addEventListener === 'function') {
      inputMsg.addEventListener('input', () => {
        this.atualizarBotaoAcao();
        if (inputMsg.value && inputMsg.value.trim()) {
          this._emitirPresenca('composing');
        } else {
          this._pararPresenca();
        }
        if (window.aiCopilot && typeof window.aiCopilot.onInputDigitacao === 'function') {
          window.aiCopilot.onInputDigitacao(inputMsg.value);
        }
      });
      inputMsg.addEventListener('paste', (ev) => this._handlePaste(ev));
      inputMsg.addEventListener('keydown', (ev) => {
        if (ev.key === 'Tab' && window.aiCopilot && typeof window.aiCopilot.temSugestaoAutocomplete === 'function' && window.aiCopilot.temSugestaoAutocomplete()) {
          ev.preventDefault();
          window.aiCopilot.aceitarAutocomplete();
          return;
        }
        if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && window.aiCopilot && typeof window.aiCopilot.temSugestaoAutocomplete === 'function' && window.aiCopilot.temSugestaoAutocomplete()) {
          ev.preventDefault();
          window.aiCopilot.navegarAutocomplete(ev.key === 'ArrowDown' ? 1 : -1);
          return;
        }
        if (ev.key === 'Escape' && window.aiCopilot && typeof window.aiCopilot.ocultarAutocomplete === 'function') {
          window.aiCopilot.ocultarAutocomplete();
          return;
        }
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          this.enviar();
        }
      });
    }

    const secaoChat = document.getElementById('secao-chat');
    if (secaoChat && typeof secaoChat.addEventListener === 'function') {
      secaoChat.addEventListener('dragover', (ev) => {
        ev.preventDefault();
        secaoChat.classList.add('chat-drag-over');
      });
      secaoChat.addEventListener('dragleave', (ev) => {
        if (ev.target === secaoChat) secaoChat.classList.remove('chat-drag-over');
      });
      secaoChat.addEventListener('drop', (ev) => {
        ev.preventDefault();
        secaoChat.classList.remove('chat-drag-over');
        const files = ev.dataTransfer && ev.dataTransfer.files;
        if (files && files.length) this.prepararAnexo(files[0]);
      });
    }

    if (typeof document.addEventListener === 'function') {
      document.addEventListener('click', (ev) => {
        const t = ev.target;
        if (!t || typeof t.closest !== 'function') return;
        if (!t.closest('#painelEmoji') && !t.closest('#btnEmoji')) {
          this.fecharPopovers('emoji');
        }
        if (!t.closest('#menuAnexos') && !t.closest('#btnAnexoMenu')) {
          this.fecharPopovers('anexos');
        }
      });
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') {
          this.fecharPopovers();
          this.fecharLightbox();
        }
      });
    }
  },

  async abrir(conversa) {
    this._bindUiOnce();
    this._pararPresenca();
    this.cancelarGravacao(true);
    this._pararTodosAudios();
    this.limparAnexoPendente();
    this.fecharPopovers();

    if (this.conversaId != null && String(this.conversaId) !== String(conversa.id)) {
      window.socketIO.leaveConversation(this.conversaId);
    }
    this.conversaId = conversa.id;
    this.conversaAtual = conversa;
    const hadUnread = Number(conversa.unread_count) > 0
      || (window.notificacoes && typeof window.notificacoes.getUnreadCount === 'function' && window.notificacoes.getUnreadCount(conversa.id) > 0);
    if (window.notificacoes && typeof window.notificacoes.marcarComoLida === 'function') {
      window.notificacoes.marcarComoLida(conversa.id);
    }
    if (hadUnread && typeof window.api === 'function') {
      conversa.unread_count = 0;
      window.api(`/api/conversations/${encodeURIComponent(String(conversa.id))}/read`, { method: 'POST', body: {} }).catch(() => {});
    }

    this._renderCabecalho(conversa);

    const secao = document.getElementById('secao-chat');
    if (secao) secao.classList.remove('hidden');
    this.togglePerfilContato(false);
    if (window.aiCopilot) {
      if (typeof window.aiCopilot.fecharPainelChat === 'function') window.aiCopilot.fecharPainelChat();
      if (typeof window.aiCopilot.limparResultadoChat === 'function') window.aiCopilot.limparResultadoChat();
      if (typeof window.aiCopilot.ocultarAutoPreview === 'function') window.aiCopilot.ocultarAutoPreview();
      if (typeof window.aiCopilot.ocultarAutocomplete === 'function') window.aiCopilot.ocultarAutocomplete();
      if (typeof window.aiCopilot._atualizarEstadoConversaChat === 'function') window.aiCopilot._atualizarEstadoConversaChat();
      if (typeof window.aiCopilot.renderBriefing === 'function') window.aiCopilot.renderBriefing(conversa);
    }
    if (window.app) window.app.secaoAtual = 'chat';
    if (window.mobileUI && typeof window.mobileUI.onSecaoMudou === 'function') {
      window.mobileUI.onSecaoMudou('chat', 'Conversa');
    }
    window.socketIO.joinConversation(this.conversaId);
    await this.carregarMensagens();
    this._iniciarSyncSeguranca();
    if (window.aiCopilot && typeof window.aiCopilot.carregarPreviewPendente === 'function') {
      window.aiCopilot.carregarPreviewPendente(conversa.id);
    }
    this.carregarRapidas();
    this._carregarDepartamentos();
    this.atualizarStatusConv(conversa);
    this.atualizarBotaoAcao();
  },

  _syncTimer: null,
  _syncEmAndamento: false,

  _iniciarSyncSeguranca() {
    this._pararSyncSeguranca();
    if (typeof setInterval !== 'function') return;
    this._syncTimer = setInterval(() => {
      if (!this.conversaId) return;
      if (window.app && window.app.secaoAtual !== 'chat') return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      this.sincronizarMensagensNovas();
    }, 5000);
    if (this._syncTimer && typeof this._syncTimer.unref === 'function') {
      this._syncTimer.unref();
    }
  },

  _pararSyncSeguranca() {
    if (this._syncTimer) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
  },

  _presenceState: null,
  _presenceConvId: null,
  _presenceLastSent: 0,
  _presenceIdleTimer: null,
  _recPresenceTimer: null,

  _isWhatsAppAtual() {
    return Boolean(this.conversaAtual && (!this.conversaAtual.channel || this.conversaAtual.channel === 'whatsapp'));
  },

  _emitirPresenca(state) {
    if (!this.conversaId || !this._isWhatsAppAtual()) return;
    if (!window.socketIO || typeof window.socketIO.sendPresence !== 'function') return;
    const convId = String(this.conversaId);
    const now = Date.now();

    if (this._presenceIdleTimer) {
      clearTimeout(this._presenceIdleTimer);
      this._presenceIdleTimer = null;
    }

    if (state === 'composing') {
      this._presenceIdleTimer = setTimeout(() => {
        this._presenceIdleTimer = null;
        if (this._presenceState === 'composing') {
          this._pararPresenca();
        }
      }, 3500);
      if (this._presenceIdleTimer && typeof this._presenceIdleTimer.unref === 'function') {
        this._presenceIdleTimer.unref();
      }
    }

    const sameState = this._presenceState === state && this._presenceConvId === convId;
    if (sameState && (now - this._presenceLastSent) < 4000) return;

    this._presenceState = state;
    this._presenceConvId = convId;
    this._presenceLastSent = now;
    window.socketIO.sendPresence(convId, state);
  },

  _iniciarLoopPresencaGravacao() {
    this._pararLoopPresencaGravacao();
    this._emitirPresenca('recording');
    if (typeof setInterval === 'function' && this._isWhatsAppAtual()) {
      this._recPresenceTimer = setInterval(() => {
        if (!this._rec || this._rec.paused || !this.conversaId) {
          this._pararLoopPresencaGravacao();
          return;
        }
        this._presenceLastSent = 0;
        this._emitirPresenca('recording');
      }, 8000);
      if (this._recPresenceTimer && typeof this._recPresenceTimer.unref === 'function') {
        this._recPresenceTimer.unref();
      }
    }
  },

  _pararLoopPresencaGravacao() {
    if (this._recPresenceTimer) {
      clearInterval(this._recPresenceTimer);
      this._recPresenceTimer = null;
    }
  },

  _pararPresenca() {
    if (this._presenceIdleTimer) {
      clearTimeout(this._presenceIdleTimer);
      this._presenceIdleTimer = null;
    }
    this._pararLoopPresencaGravacao();
    const convId = this._presenceConvId || (this.conversaId != null ? String(this.conversaId) : null);
    const wasActive = Boolean(this._presenceState);
    this._presenceState = null;
    this._presenceConvId = null;
    this._presenceLastSent = 0;
    if (wasActive && convId && window.socketIO && typeof window.socketIO.sendPresence === 'function') {
      window.socketIO.sendPresence(convId, 'paused');
    }
  },

  aoSairDaTela() {
    this._pararSyncSeguranca();
    this._pararPresenca();
    this.cancelarGravacao(true);
    this._pararTodosAudios();
    this.limparAnexoPendente();
    this.fecharPopovers();
    this.togglePerfilContato(false);
    if (window.aiCopilot) {
      if (typeof window.aiCopilot.fecharPainelChat === 'function') window.aiCopilot.fecharPainelChat();
      if (typeof window.aiCopilot.limparResultadoChat === 'function') window.aiCopilot.limparResultadoChat();
      if (typeof window.aiCopilot.ocultarAutoPreview === 'function') window.aiCopilot.ocultarAutoPreview();
      if (typeof window.aiCopilot.ocultarAutocomplete === 'function') window.aiCopilot.ocultarAutocomplete();
    }
    if (this.conversaId != null && window.socketIO && typeof window.socketIO.leaveConversation === 'function') {
      window.socketIO.leaveConversation(this.conversaId);
    }
    this.conversaId = null;
    this.conversaAtual = null;
  },

  async sincronizarMensagensNovas() {
    if (!this.conversaId || this._syncEmAndamento || typeof window.api !== 'function') return;
    const convIdAlvo = String(this.conversaId);
    this._syncEmAndamento = true;
    try {
      const data = await window.api('/api/messages?conversationId=' + encodeURIComponent(convIdAlvo));
      if (String(this.conversaId || '') !== convIdAlvo) return;
      const msgs = (data && Array.isArray(data.messages)) ? data.messages : [];
      const lista = document.getElementById('listaMensagens');
      if (!lista) return;
      let adicionou = false;
      let adicionouIncoming = false;
      for (const m of msgs) {
        if (!m || m.id == null || m.id === '') continue;
        const jaExiste = this.encontrarMsgEl(lista, m.id);
        if (jaExiste) {
          this.atualizarStatus({ messageId: m.id, status: m.status });
        } else {
          const el = this.inserirMensagem(m);
          if (el) {
            adicionou = true;
            if (m.direction === 'incoming') adicionouIncoming = true;
          }
        }
      }
      if (adicionou) {
        this._rolarFim();
      }
      if (adicionouIncoming && window.app && window.app.secaoAtual === 'chat' && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
        if (window.notificacoes && typeof window.notificacoes.marcarComoLida === 'function') {
          window.notificacoes.marcarComoLida(convIdAlvo);
        }
        window.api(`/api/conversations/${encodeURIComponent(convIdAlvo)}/read`, { method: 'POST', body: {} }).catch(() => {});
      }
    } catch (e) {
      // ignora erro transitório de rede durante sync silencioso
    } finally {
      this._syncEmAndamento = false;
    }
  },

  async _carregarDepartamentos() {
    const sel = document.getElementById('chatSelectDepto');
    if (!sel) return;
    try {
      const res = await window.api('/api/departments');
      const deptos = res && Array.isArray(res.departments) ? res.departments : null;
      if (!deptos) return;
      const h = this._h();
      const atual = (this.conversaAtual && this.conversaAtual.departamento_id) ? String(this.conversaAtual.departamento_id) : '';
      sel.innerHTML = deptos.map((d) => (
        `<option value="${h.escapeHtml(d.id)}" ${String(d.id) === atual ? 'selected' : ''}>${h.escapeHtml(d.nome)}</option>`
      )).join('');
      sel.value = atual;
    } catch (e) { /* ignora em mocks enxutos */ }
  },

  _renderCabecalho(conversa) {
    const h = this._h();
    const channel = (conversa && ['instagram', 'facebook', 'olx'].includes(conversa.channel)) ? conversa.channel : 'whatsapp';
    const isExternal = channel !== 'whatsapp';
    const isGroup = isExternal ? false : Boolean(conversa && (conversa.is_group || String(conversa.wa_jid || conversa.wa_id || '').endsWith('@g.us')));
    const display = h.getContactDisplay(conversa);
    this.contato = {
      id: conversa.contact_id || null,
      channel,
      nome: display.title,
      telefone: conversa.telefone || conversa.wa_id || '',
      ig_username: conversa.ig_username || '',
      hasName: display.hasName,
      isGroup,
      isInstagram: channel === 'instagram',
      isFacebook: channel === 'facebook',
      isOlx: channel === 'olx',
      isBusiness: Boolean(display.isBusiness || conversa.contato_is_business),
    };

    const nomeEl = document.getElementById('chatCabecalhoNome');
    if (nomeEl) nomeEl.textContent = display.title;

    const subEl = document.getElementById('chatCabecalhoSubtitulo');
    if (subEl) {
      if ((display.isGroup || display.hasName || isExternal) && display.subtitle) {
        subEl.textContent = display.subtitle;
        subEl.classList.remove('hidden');
      } else {
        subEl.textContent = '';
        subEl.classList.add('hidden');
      }
    }

    const canalBadge = document.getElementById('chatBadgeCanal');
    if (canalBadge) {
      if (channel === 'instagram') {
        canalBadge.textContent = 'Instagram';
        canalBadge.className = 'badge-instagram shrink-0';
      } else if (channel === 'facebook') {
        canalBadge.textContent = 'Facebook';
        canalBadge.className = 'badge-facebook shrink-0';
      } else if (channel === 'olx') {
        canalBadge.textContent = 'OLX';
        canalBadge.className = 'badge-olx shrink-0';
      } else {
        canalBadge.textContent = '';
        canalBadge.className = 'hidden';
      }
    }

    const tipoBadge = document.getElementById('chatBadgeTipo');
    if (tipoBadge) {
      if (isGroup) {
        tipoBadge.textContent = 'Grupo';
        tipoBadge.className = 'badge-group shrink-0';
      } else if (this.contato.isBusiness) {
        tipoBadge.textContent = 'Business';
        tipoBadge.className = 'badge-business shrink-0';
      } else {
        tipoBadge.textContent = '';
        tipoBadge.className = 'hidden';
      }
    }

    const winBanner = document.getElementById('chatIgWindowBanner');
    if (winBanner) {
      const isMetaWin = channel === 'instagram' || channel === 'facebook';
      const isSim = Boolean(conversa && (String(conversa.ig_user_id || '').startsWith('sim_') || String(conversa.fb_psid || '').startsWith('sim_fb_')));
      if (isMetaWin && !isSim && conversa.last_customer_message_at) {
        const label = channel === 'facebook' ? 'Facebook Messenger' : 'Instagram';
        const diff = Date.now() - Number(conversa.last_customer_message_at);
        if (diff > 7 * 24 * 60 * 60 * 1000) {
          winBanner.textContent = `Janela de atendimento do ${label} expirada (> 7 dias). Aguarde o cliente enviar uma nova mensagem para responder.`;
          winBanner.classList.remove('hidden');
        } else if (diff > 24 * 60 * 60 * 1000) {
          winBanner.textContent = `Mais de 24h desde a última mensagem do cliente — envio ativo via modo Atendente Humano (até 7 dias).`;
          winBanner.classList.remove('hidden');
        } else {
          winBanner.textContent = '';
          winBanner.classList.add('hidden');
        }
      } else {
        winBanner.textContent = '';
        winBanner.classList.add('hidden');
      }
    }

    const avatarEl = document.getElementById('chatCabecalhoAvatar');
    if (avatarEl) {
      avatarEl.innerHTML = h.renderAvatarHtml({
        channel,
        contactId: conversa.contact_id,
        contato_nome: conversa.contato_nome,
        ig_username: conversa.ig_username,
        ig_user_id: conversa.ig_user_id,
        fb_psid: conversa.fb_psid,
        olx_chat_id: conversa.olx_chat_id,
        olx_ad_title: conversa.olx_ad_title,
        group_subject: conversa.group_subject,
        participants_count: conversa.participants_count,
        is_group: isGroup,
        is_business: conversa.contato_is_business,
        business_name: conversa.contato_business_name,
        telefone: conversa.telefone,
        wa_id: conversa.wa_id,
        wa_jid: conversa.wa_jid,
        contato_avatar_em: conversa.contato_avatar_em || Date.now(),
        sizeClass: 'w-9 h-9',
        textClass: 'text-xs',
      });
    }

    this._atualizarBadgeNotas(isGroup ? '' : conversa.contato_anotacoes);
  },

  _destinoRetornoConversa(conv) {
    if (!conv) return 'caixa';
    if (conv.channel === 'instagram') return 'instagram-direct';
    if (conv.channel === 'facebook') return 'facebook-messenger';
    if (conv.channel === 'olx') return 'olx-chat';
    return conv.is_group ? 'grupos' : 'caixa';
  },

  voltar() {
    const destino = this._destinoRetornoConversa(this.conversaAtual);
    if (window.app && typeof window.app.mostrarSecao === 'function') {
      window.app.mostrarSecao(destino);
    }
  },

  _atualizarBadgeNotas(anotacoes) {
    const badge = document.getElementById('badgeNotasContato');
    if (!badge) return;
    const temNotas = Boolean(anotacoes && String(anotacoes).trim());
    badge.classList.toggle('hidden', !temNotas);
  },

  recarregarAvatar(forcarRefresh = false) {
    if (!this.conversaAtual) return;
    const ts = Date.now();
    this.conversaAtual.contato_avatar_em = forcarRefresh ? `refresh_${ts}` : ts;
    if (forcarRefresh && this.conversaAtual.contact_id) {
      // Pré-aquece cache com ?refresh=1 no servidor e re-renderiza avatares
      const url = `/api/contacts/${encodeURIComponent(String(this.conversaAtual.contact_id))}/avatar?refresh=1&v=${ts}`;
      const renderWithRefresh = (elId, sizeClass, textClass) => {
        const el = document.getElementById(elId);
        if (!el) return;
        const h = this._h();
        el.innerHTML = h.renderAvatarHtml({
          contactId: this.conversaAtual.contact_id,
          contato_nome: this.conversaAtual.contato_nome,
          telefone: this.conversaAtual.telefone,
          wa_id: this.conversaAtual.wa_id,
          contato_avatar_em: ts,
          sizeClass,
          textClass,
        }).replace('/avatar?v=', '/avatar?refresh=1&v=');
      };
      renderWithRefresh('chatCabecalhoAvatar', 'w-9 h-9', 'text-xs');
      renderWithRefresh('contatoPerfilAvatar', 'w-20 h-20', 'text-2xl');
      void url;
      return;
    }
    this._renderCabecalho(this.conversaAtual);
  },

  atualizarContato(p) {
    if (!p || !this.conversaAtual || this.conversaAtual.contact_id == null) return;
    if (String(p.contactId) !== String(this.conversaAtual.contact_id)) return;
    if (p.nome !== undefined) this.conversaAtual.contato_nome = p.nome;
    if (p.telefone !== undefined) this.conversaAtual.telefone = p.telefone;
    if (p.email !== undefined) this.conversaAtual.contato_email = p.email;
    if (p.empresa !== undefined) this.conversaAtual.contato_empresa = p.empresa;
    if (p.anotacoes !== undefined) this.conversaAtual.contato_anotacoes = p.anotacoes;
    this.conversaAtual.contato_avatar_em = Date.now();
    this._renderCabecalho(this.conversaAtual);
  },

  async togglePerfilContato(forcar) {
    const painel = document.getElementById('painelContato');
    if (!painel) return;
    const abrir = forcar !== undefined ? Boolean(forcar) : painel.classList.contains('hidden');
    if (!abrir) {
      painel.classList.add('hidden');
      return;
    }
    if (!this.conversaAtual || !this.conversaAtual.contact_id) return;
    if (window.mobileUI && typeof window.mobileUI.fecharTodosSheets === 'function') {
      window.mobileUI.fecharTodosSheets();
    }
    painel.classList.remove('hidden');
    await this.carregarPerfilContato();
  },

  async carregarPerfilContato() {
    if (!this.conversaAtual || !this.conversaAtual.contact_id) return;
    const contactId = String(this.conversaAtual.contact_id);
    const msgEl = document.getElementById('contatoEditMsg');
    if (msgEl) msgEl.textContent = '';

    if (window.contactEngagement && typeof window.contactEngagement.loadAndRender === 'function') {
      window.contactEngagement.loadAndRender('chatEngagementCard', contactId, Boolean(this.conversaAtual.is_group));
    }

    const h = this._h();
    const avatarEl = document.getElementById('contatoPerfilAvatar');
    if (avatarEl) {
      avatarEl.innerHTML = h.renderAvatarHtml({
        contactId,
        contato_nome: this.conversaAtual.contato_nome,
        telefone: this.conversaAtual.telefone,
        wa_id: this.conversaAtual.wa_id,
        contato_avatar_em: this.conversaAtual.contato_avatar_em || Date.now(),
        sizeClass: 'w-20 h-20',
        textClass: 'text-2xl',
      });
    }

    try {
      const [cRes, dRes] = await Promise.all([
        window.api(`/api/contacts/${encodeURIComponent(contactId)}`),
        window.api('/api/departments').catch(() => ({ departments: [] })),
      ]);
      const c = (cRes && cRes.contact) || {};
      const deptos = (dRes && dRes.departments) || [];

      const numEl = document.getElementById('contatoPerfilNumero');
      if (numEl) {
        numEl.textContent = h.formatPhoneNumber(c.telefone || c.wa_id || this.conversaAtual.telefone || this.conversaAtual.wa_id) || 'Sem número';
      }

      const setVal = (id, v) => {
        const el = document.getElementById(id);
        if (el) el.value = v || '';
      };
      setVal('contatoEditNome', c.nome);
      setVal('contatoEditTelefone', c.telefone || c.wa_id);
      setVal('contatoEditEmail', c.email);
      setVal('contatoEditEmpresa', c.empresa);
      setVal('contatoEditNotas', c.anotacoes);

      const sel = document.getElementById('contatoEditDepto');
      if (sel) {
        sel.innerHTML = '<option value="">Sem departamento</option>' + deptos.map((d) => (
          `<option value="${h.escapeHtml(d.id)}" ${String(d.id) === String(c.departamento_id || '') ? 'selected' : ''}>${h.escapeHtml(d.nome)}</option>`
        )).join('');
        sel.value = c.departamento_id || '';
      }

      this.conversaAtual.contato_anotacoes = c.anotacoes || '';
      this._atualizarBadgeNotas(c.anotacoes);
    } catch (e) {
      if (msgEl) {
        msgEl.textContent = 'Erro ao carregar perfil: ' + e.message;
        msgEl.className = 'text-xs text-red-400';
      }
    }
  },

  async salvarPerfilContato() {
    if (!this.conversaAtual || !this.conversaAtual.contact_id) return;
    const contactId = String(this.conversaAtual.contact_id);
    const msgEl = document.getElementById('contatoEditMsg');
    const getVal = (id) => {
      const el = document.getElementById(id);
      return el ? String(el.value || '').trim() : undefined;
    };

    const payload = {
      nome: getVal('contatoEditNome'),
      telefone: getVal('contatoEditTelefone'),
      email: getVal('contatoEditEmail'),
      empresa: getVal('contatoEditEmpresa'),
      departamento_id: getVal('contatoEditDepto') || null,
      anotacoes: getVal('contatoEditNotas'),
    };

    try {
      const res = await window.api(`/api/contacts/${encodeURIComponent(contactId)}`, {
        method: 'PUT',
        body: payload,
      });
      const updated = (res && res.contact) || payload;
      this.conversaAtual.contato_nome = updated.nome || '';
      this.conversaAtual.telefone = updated.telefone || this.conversaAtual.telefone;
      this.conversaAtual.contato_email = updated.email || '';
      this.conversaAtual.contato_empresa = updated.empresa || '';
      this.conversaAtual.contato_anotacoes = updated.anotacoes || '';
      this._renderCabecalho(this.conversaAtual);

      const numEl = document.getElementById('contatoPerfilNumero');
      if (numEl) numEl.textContent = this._h().formatPhoneNumber(this.conversaAtual.telefone || this.conversaAtual.wa_id);

      if (msgEl) {
        msgEl.textContent = 'Perfil e anotações salvos com sucesso.';
        msgEl.className = 'text-xs text-emerald-400';
      }
    } catch (e) {
      if (msgEl) {
        msgEl.textContent = 'Erro ao salvar: ' + e.message;
        msgEl.className = 'text-xs text-red-400';
      }
    }
  },

  async carregarMensagens() {
    const lista = document.getElementById('listaMensagens');
    const convIdAlvo = String(this.conversaId || '');
    this._pararTodosAudios();
    this._audioEls.clear();
    if (lista) lista.innerHTML = '';
    try {
      const data = await window.api('/api/messages?conversationId=' + encodeURIComponent(convIdAlvo));
      if (String(this.conversaId || '') !== convIdAlvo) return;
      (data.messages || []).forEach((m) => this.inserirMensagem(m));
      this._rolarFim();
    } catch (e) {
      if (String(this.conversaId || '') !== convIdAlvo) return;
      if (lista) lista.innerHTML = '<div class="text-center py-10 text-red-400">Erro ao carregar mensagens</div>';
    }
  },

  _rolarFim() {
    const lista = document.getElementById('listaMensagens');
    if (!lista) return;
    const scroller = lista.parentElement && lista.parentElement.scrollHeight !== undefined ? lista.parentElement : lista;
    scroller.scrollTop = scroller.scrollHeight;
    lista.scrollTop = lista.scrollHeight;
  },

  encontrarMsgEl(lista, id) {
    if (!lista || id == null || id === '') return null;
    const alvo = String(id);
    const itens = lista.querySelectorAll('[data-msg-id]');
    for (let i = 0; i < itens.length; i += 1) {
      if (itens[i].dataset && itens[i].dataset.msgId === alvo) return itens[i];
      if (typeof itens[i].getAttribute === 'function' && itens[i].getAttribute('data-msg-id') === alvo) return itens[i];
    }
    return null;
  },

  encontrarStatusEl(id) {
    if (id == null || id === '') return null;
    const alvo = String(id);
    const lista = document.getElementById('listaMensagens') || document;
    const itens = lista.querySelectorAll('[data-msg-status-id]');
    for (let i = 0; i < itens.length; i += 1) {
      if (itens[i].dataset && itens[i].dataset.msgStatusId === alvo) return itens[i];
      if (typeof itens[i].getAttribute === 'function' && itens[i].getAttribute('data-msg-status-id') === alvo) return itens[i];
    }
    return null;
  },

  _detectMediaKind(m) {
    if (!m || !m.media_path) return null;
    const rawType = String(m.type || '').toLowerCase();
    if (rawType === 'sticker' || rawType === 'image' || rawType === 'audio' || rawType === 'video') return rawType;
    const cleanPath = String(m.media_path).split('?')[0].toLowerCase();
    if (/\.(jpg|jpeg|png|webp|gif)$/.test(cleanPath)) return 'image';
    if (/\.(mp4)$/.test(cleanPath)) return 'video';
    if (/\.(ogg|mp3|m4a|wav|webm|amr)$/.test(cleanPath)) return 'audio';
    return 'document';
  },

  _buildWaveformBars(rawWave, seedStr, count = 34) {
    const bars = [];
    if (Array.isArray(rawWave) && rawWave.length > 0) {
      for (let i = 0; i < count; i += 1) {
        const idx = Math.min(rawWave.length - 1, Math.floor((i * rawWave.length) / count));
        const val = Number(rawWave[idx]) || 0;
        bars.push(Math.max(18, Math.min(100, Math.round(val))));
      }
      return bars;
    }
    // Waveform visual determinístico agradável quando o áudio não trouxe barras
    let seed = 17;
    const str = String(seedStr || 'audio');
    for (let i = 0; i < str.length; i += 1) seed = (seed * 31 + str.charCodeAt(i)) % 997;
    for (let i = 0; i < count; i += 1) {
      seed = (seed * 48271) % 2147483647;
      const base = 24 + (seed % 66);
      bars.push(base);
    }
    return bars;
  },

  _isEmojiOnlyText(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed || trimmed.length > 14) return false;
    try {
      const stripped = trimmed.replace(/[\p{Extended_Pictographic}\uFE0F\u200D\s]/gu, '');
      return stripped.length === 0;
    } catch (e) {
      return false;
    }
  },

  _renderMediaHtml(m, outgoing) {
    const h = this._h();
    const kind = this._detectMediaKind(m);
    if (!kind) return { mediaHtml: '', captionText: m.content || '' };

    const safeUrl = h.escapeHtml(m.media_path);
    const captionRaw = String(m.content || '').trim();

    if (kind === 'sticker') {
      const mediaHtml = `
        <div class="msg-sticker-wrap mb-1">
          <img src="${safeUrl}" alt="Figurinha" loading="lazy"
               data-lightbox-src="${safeUrl}" data-lightbox-name="${h.escapeHtml(m.media_name || 'figurinha.webp')}"
               class="msg-sticker-img cursor-pointer">
        </div>
      `;
      return { mediaHtml, captionText: '', isSticker: true };
    }

    if (kind === 'image') {
      const caption = (captionRaw === '[Imagem]' || captionRaw === '[Figurinha]') ? '' : captionRaw;
      const mediaHtml = `
        <div class="msg-media-image-wrap mb-1.5">
          <img src="${safeUrl}" alt="${h.escapeHtml(m.media_name || 'Imagem')}" loading="lazy"
               data-lightbox-src="${safeUrl}" data-lightbox-name="${h.escapeHtml(m.media_name || 'imagem.jpg')}"
               class="msg-media-image rounded-xl max-w-[270px] max-h-[290px] w-auto object-cover cursor-pointer border border-white/[0.08]">
        </div>
      `;
      return { mediaHtml, captionText: caption, isSticker: false };
    }

    if (kind === 'video') {
      const caption = (captionRaw === '[Vídeo]' || captionRaw === '[Nota de vídeo]') ? '' : captionRaw;
      const isGif = Boolean(m.gif_playback);
      const isPtv = Boolean(m.ptv);
      const videoAttrs = isGif
        ? 'autoplay loop muted playsinline controls preload="metadata"'
        : 'controls playsinline preload="metadata"';
      const videoClass = isPtv
        ? 'w-56 h-56 rounded-full object-cover bg-black/60 border-2 border-[#7138C8]/60 shadow-lg'
        : 'rounded-xl max-w-[290px] max-h-[250px] bg-black/50 border border-white/[0.08]';
      const mediaHtml = `
        <div class="mb-1.5">
          <video ${videoAttrs} src="${safeUrl}" class="${videoClass}"></video>
        </div>
      `;
      return { mediaHtml, captionText: caption, isSticker: false };
    }

    if (kind === 'audio') {
      const audioKey = h.escapeHtml(String(m.id || m.media_path));
      const bars = this._buildWaveformBars(m.audio_waveform, m.id || m.media_path, 34);
      const barsHtml = bars.map((pct, i) => (
        `<span class="wa-wave-bar" data-bar-idx="${i}" style="height:${pct}%"></span>`
      )).join('');
      const durText = m.audio_duration ? h.formatDuration(m.audio_duration) : '0:00';
      const sep = String(m.media_path).includes('?') ? '&' : '?';
      const dlAudioUrl = `${m.media_path}${sep}download=1&name=${encodeURIComponent(m.media_name || 'audio.ogg')}`;
      const pttTag = m.ptt
        ? '<svg class="w-3 h-3 opacity-75 shrink-0" fill="currentColor" viewBox="0 0 24 24"><path d="M12 14a3 3 0 003-3V5a3 3 0 10-6 0v6a3 3 0 003 3zm5-3a5 5 0 01-10 0H5a7 7 0 006 6.92V21h2v-3.08A7 7 0 0019 11h-2z"/></svg>'
        : '';
      const mediaHtml = `
        <div class="wa-audio-player ${outgoing ? 'wa-audio-out' : 'wa-audio-in'}" data-audio-key="${audioKey}" data-audio-src="${safeUrl}" data-audio-duration="${Number(m.audio_duration) || 0}">
          <button type="button" class="wa-audio-play" title="Reproduzir / Pausar" aria-label="Reproduzir áudio">
            <svg class="wa-icon-play w-4 h-4" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
            <svg class="wa-icon-pause w-4 h-4 hidden" fill="currentColor" viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>
          </button>
          <div class="flex-1 min-w-0">
            <div class="wa-audio-wave" title="Clique para avançar">${barsHtml}</div>
            <div class="flex items-center justify-between text-[10px] mt-1 opacity-85 gap-2">
              <span class="wa-audio-time flex items-center gap-1">${pttTag}<span class="wa-audio-time-val">${h.escapeHtml(durText)}</span></span>
              <div class="flex items-center gap-1.5">
                <button type="button" class="wa-audio-speed" title="Velocidade">1x</button>
                <a href="${h.escapeHtml(dlAudioUrl)}" target="_blank" rel="noopener" title="Baixar áudio" class="wa-audio-dl">↓</a>
              </div>
            </div>
          </div>
        </div>
      `;
      const caption = (captionRaw === '[Áudio]' || captionRaw === m.media_name) ? '' : captionRaw;
      return { mediaHtml, captionText: caption, isSticker: false };
    }

    // Documento
    const displayName = m.media_name || (captionRaw && captionRaw !== '[Documento]' ? captionRaw : String(m.media_path).split('/').pop());
    const extMatch = String(displayName || '').match(/\.([a-z0-9]{2,5})$/i);
    const extLabel = extMatch ? extMatch[1].toUpperCase() : 'ARQ';
    const sep = String(m.media_path).includes('?') ? '&' : '?';
    const downloadUrl = `${m.media_path}${sep}download=1&name=${encodeURIComponent(displayName || 'anexo')}`;
    const caption = (captionRaw && captionRaw !== displayName && captionRaw !== '[Documento]') ? captionRaw : '';
    const mediaHtml = `
      <a href="${h.escapeHtml(downloadUrl)}" target="_blank" rel="noopener" class="wa-doc-card ${outgoing ? 'wa-doc-out' : 'wa-doc-in'} mb-1">
        <div class="wa-doc-badge">${h.escapeHtml(extLabel)}</div>
        <div class="flex-1 min-w-0">
          <div class="text-xs font-medium truncate">${h.escapeHtml(displayName)}</div>
          <div class="text-[10px] opacity-70">Clique para baixar</div>
        </div>
        <svg class="w-4 h-4 shrink-0 opacity-75" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5 5-5M12 15V3"></path></svg>
      </a>
    `;
    return { mediaHtml, captionText: caption };
  },

  inserirMensagem(m) {
    const lista = document.getElementById('listaMensagens');
    if (m.id != null && m.id !== '' && this.encontrarMsgEl(lista, m.id)) {
      this.atualizarStatus({ messageId: m.id, status: m.status });
      return null;
    }
    const h = this._h();
    const outgoing = m.direction === 'outgoing';
    const isAuto = Boolean(m.is_automation);
    const isGroup = Boolean(this.conversaAtual && this.conversaAtual.is_group);
    const autor = outgoing
      ? (isAuto ? 'Automação' : (m.usuario_nome || 'Você'))
      : (isGroup ? (m.sender_name || 'Participante') : (this.contato?.nome || 'Cliente'));
    const hora = m.criado_em ? new Date(m.criado_em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';
    const statusTexto = { enviado: 'enviado', entregue: 'entregue', lido: 'lido', recebido: 'recebido', erro: 'erro' }[m.status] || (m.status || '');

    const { mediaHtml, captionText, isSticker } = this._renderMediaHtml(m, outgoing);
    const hasCaption = Boolean(captionText && String(captionText).trim());
    const emojiOnly = !mediaHtml && hasCaption && this._isEmojiOnlyText(captionText);
    const textoHtml = hasCaption
      ? `<div class="${emojiOnly ? 'text-2xl leading-snug' : 'text-sm'} whitespace-pre-wrap break-words">${h.escapeHtml(captionText)}</div>`
      : '';

    const msgIdAttr = m.id == null ? '' : String(m.id);
    const el = document.createElement('div');
    if (msgIdAttr) el.setAttribute('data-msg-id', msgIdAttr);
    const stickerClass = isSticker ? 'msg-sticker' : (outgoing ? (isAuto ? 'msg-out msg-own msg-auto' : 'msg-out msg-own') : 'msg-in');
    el.className = `msg p-3 rounded-2xl ${stickerClass} ${outgoing ? 'ml-auto' : ''}`;
    const autorBadge = isAuto
      ? `<span class="inline-flex items-center gap-1"><span class="auto-msg-pill">⚡ Automação</span></span>`
      : h.escapeHtml(autor);
    el.innerHTML = `
      <div class="text-[11px] ${outgoing && !isSticker ? 'text-wpp-200/90' : 'text-[#9ea5b8]'} mb-1 font-semibold">${autorBadge}</div>
      ${mediaHtml}${textoHtml}
      <div class="text-[10px] mt-1.5 text-right flex items-center justify-end gap-1 ${outgoing && !isSticker ? 'text-wpp-200/80' : 'text-[#7c8394]'}">
        <span>${hora}</span>
        <span>·</span>
        <span class="msg-status-label" data-status="${h.escapeHtml(statusTexto)}" data-msg-status-id="${h.escapeHtml(msgIdAttr)}">${h.escapeHtml(statusTexto)}</span>
      </div>
    `;
    lista.appendChild(el);
    return el;
  },

  async acompanharNovaConversaDoContato(novaConv) {
    if (!novaConv || !novaConv.id || !this.conversaAtual || !this.conversaAtual.contact_id) return;
    if (String(novaConv.id) === String(this.conversaId || '')) return;
    if (String(novaConv.contact_id || '') !== String(this.conversaAtual.contact_id)) return;
    const chAtual = this.conversaAtual.channel || 'whatsapp';
    const chNovo = novaConv.channel || 'whatsapp';
    if (chAtual !== chNovo) return;
    if (this.conversaAtual.status !== 'resolvida') return;
    const mesclada = {
      ...this.conversaAtual,
      ...novaConv,
      id: novaConv.id,
      status: novaConv.status || 'pendente',
    };
    await this.abrir(mesclada);
  },

  receberMensagem(p) {
    if (!p) return;
    const nested = p.message && typeof p.message === 'object' ? p.message : null;
    const convId = p.conversationId != null
      ? p.conversationId
      : (nested && nested.conversation_id != null ? nested.conversation_id : p.conversation_id);
    if (convId == null || this.conversaId == null) return;
    if (String(convId) !== String(this.conversaId)) {
      const msgContactId = p.contact_id || (p.contact && p.contact.id) || null;
      if (
        window.app &&
        window.app.secaoAtual === 'chat' &&
        msgContactId != null &&
        this.conversaAtual &&
        this.conversaAtual.status === 'resolvida' &&
        String(msgContactId) === String(this.conversaAtual.contact_id || '')
      ) {
        this.acompanharNovaConversaDoContato({
          id: convId,
          contact_id: msgContactId,
          channel: p.channel || this.conversaAtual.channel || 'whatsapp',
          status: 'pendente',
        });
      }
      return;
    }
    const msgObj = nested ? { ...nested, conversationId: convId } : p;
    const dir = msgObj.direction || 'incoming';
    this.inserirMensagem({ ...msgObj, direction: dir });
    this._rolarFim();
    if (
      dir === 'incoming' &&
      window.app &&
      window.app.secaoAtual === 'chat' &&
      (typeof document === 'undefined' || document.visibilityState !== 'hidden') &&
      typeof window.api === 'function'
    ) {
      if (window.notificacoes && typeof window.notificacoes.marcarComoLida === 'function') {
        window.notificacoes.marcarComoLida(this.conversaId);
      }
      window.api(`/api/conversations/${encodeURIComponent(String(this.conversaId))}/read`, { method: 'POST', body: {} }).catch(() => {});
    }
  },

  atualizarStatus(p) {
    if (!p || p.messageId == null || p.messageId === '') return;
    const el = this.encontrarStatusEl(p.messageId);
    const mapped = { enviado: 'enviado', entregue: 'entregue', lido: 'lido', recebido: 'recebido', erro: 'erro' }[p.status] || (p.status || '');
    if (el) {
      el.textContent = mapped;
      if (typeof el.setAttribute === 'function') el.setAttribute('data-status', mapped);
    }
  },

  atualizarConversa(p) {
    if (!p || p.conversationId == null || this.conversaId == null || String(p.conversationId) !== String(this.conversaId)) return;
    if (this.conversaAtual) {
      this.conversaAtual.assigned_user_id = p.assigned_user_id;
      if (p.assigned_user_nome !== undefined) {
        this.conversaAtual.assigned_user_nome = p.assigned_user_nome;
      } else if (p.assigned_user_id == null || p.assigned_user_id === '') {
        this.conversaAtual.assigned_user_nome = null;
      } else if (window.app && window.app.usuario && String(window.app.usuario.id) === String(p.assigned_user_id)) {
        this.conversaAtual.assigned_user_nome = window.app.usuario.nome || this.conversaAtual.assigned_user_nome || null;
      } else if (typeof window.api === 'function') {
        const targetId = String(this.conversaId);
        window.api('/api/conversations/' + encodeURIComponent(targetId)).then((res) => {
          if (res && res.conversation && String(this.conversaId || '') === targetId && this.conversaAtual) {
            this.conversaAtual.assigned_user_nome = res.conversation.assigned_user_nome || null;
            this.atualizarStatusConv(this.conversaAtual);
          }
        }).catch(() => {});
      }
      if (p.assigned_user_id != null && p.assigned_user_id !== '') {
        this.conversaAtual.ai_auto_reply = false;
        this.conversaAtual.ai_auto_reply_manual = false;
        this.conversaAtual.triage_state = null;
      }
      if (p.status) this.conversaAtual.status = p.status;
      this.atualizarStatusConv(this.conversaAtual);
      if (window.aiCopilot && typeof window.aiCopilot._atualizarEstadoConversaChat === 'function') {
        window.aiCopilot._atualizarEstadoConversaChat();
      }
    }
  },

  atualizarStatusConv(conversa) {
    if (!conversa) return;
    if (conversa.conversationId != null && this.conversaId != null && String(conversa.conversationId) !== String(this.conversaId)) return;
    if (this.conversaAtual && conversa.status) {
      this.conversaAtual.status = conversa.status;
    }
    const cur = this.conversaAtual || conversa || {};
    const hasAgent = Boolean(cur.assigned_user_id != null && String(cur.assigned_user_id).trim() !== '');
    const byAiOrAuto = Boolean(cur.ai_auto_reply || (cur.triage_state && cur.triage_state.active));
    let status = conversa.status || cur.status || 'pendente';
    if (status !== 'resolvida' && !cur.is_group) {
      if (status === 'aguardando_resposta') status = hasAgent ? 'em_atendimento' : 'aguardando_resposta';
      else if (byAiOrAuto && !hasAgent) status = 'em_triagem';
      else if (status === 'em_atendimento' && !hasAgent) status = byAiOrAuto ? 'em_triagem' : 'pendente';
      else if (status === 'em_triagem' && hasAgent) status = 'em_atendimento';
    }
    const isGroup = Boolean(cur.is_group);
    const el = document.getElementById('chatStatusConv');
    if (el) {
      if (isGroup) {
        el.className = 'hidden';
        el.textContent = '';
      } else {
        const statusInfo = {
          pendente: ['Pendente', 'badge badge-pendente'],
          aguardando_resposta: ['Aguardando resposta', 'badge badge-aguardando_resposta'],
          em_triagem: ['Em Triagem', 'badge badge-em_triagem'],
          em_atendimento: ['Em atendimento', 'badge badge-em_atendimento'],
          aguardando_cliente: ['Aguardando cliente', 'badge badge-aguardando_cliente'],
          resolvida: ['Resolvida', 'badge badge-resolvida'],
        };
        const [label, cls] = statusInfo[status] || [status.replace('_', ' '), 'badge'];
        el.className = cls;
        el.textContent = label;
      }
    }
    const atendEl = document.getElementById('chatAtendenteBadge');
    if (atendEl) {
      if (isGroup || status === 'resolvida') {
        atendEl.className = 'hidden badge-atendente';
        atendEl.textContent = '';
      } else if (status === 'em_atendimento' && hasAgent) {
        let nome = cur.assigned_user_nome || '';
        if (!nome && window.app && window.app.usuario && String(window.app.usuario.id) === String(cur.assigned_user_id)) {
          nome = window.app.usuario.nome || '';
        }
        atendEl.className = 'badge-atendente';
        atendEl.textContent = nome ? `Atendido por: ${nome}` : 'Atendido por: Atendente';
      } else if (status === 'aguardando_resposta') {
        atendEl.className = 'badge-atendente is-aguardando';
        atendEl.textContent = '⚠ IA aguarda resposta humana';
      } else if (status === 'em_triagem') {
        const origem = (cur.triage_source === 'ia' || cur.ai_auto_reply) ? '✨ IA Humanizada' : '⚙ Automação';
        atendEl.className = 'badge-atendente is-triagem';
        atendEl.textContent = origem;
      } else {
        atendEl.className = 'hidden badge-atendente';
        atendEl.textContent = '';
      }
    }
    const btnAssumir = document.getElementById('btnAssumirConv');
    const btnEncerrar = document.getElementById('btnEncerrarConv');
    const btnReabrir = document.getElementById('btnReabrirConv');
    const btnPerfil = document.getElementById('btnPerfilContato');
    const assigned = cur ? cur.assigned_user_id : null;
    if (btnAssumir) btnAssumir.classList.toggle('hidden', isGroup || Boolean(assigned) || status === 'resolvida');
    if (btnEncerrar) btnEncerrar.classList.toggle('hidden', isGroup || status === 'resolvida');
    if (btnReabrir) btnReabrir.classList.toggle('hidden', isGroup || status !== 'resolvida');
    if (btnPerfil) btnPerfil.classList.toggle('hidden', isGroup);
    this._atualizarControlesAutomacao();
    if (window.aiCopilot && typeof window.aiCopilot.renderBriefing === 'function') {
      window.aiCopilot.renderBriefing(cur);
    }
  },

  _atualizarControlesAutomacao() {
    const c = this.conversaAtual;
    const isGroup = Boolean(c && c.is_group);
    const status = (c && c.status) || 'pendente';
    const assigned = Boolean(c && c.assigned_user_id);
    const botPaused = Boolean(c && c.bot_paused);

    const selDepto = document.getElementById('chatSelectDepto');
    if (selDepto) {
      if (selDepto.classList) selDepto.classList.toggle('hidden', isGroup);
      if (c && c.departamento_id != null) selDepto.value = String(c.departamento_id);
      selDepto.disabled = isGroup || status === 'resolvida';
    }

    const btnBot = document.getElementById('btnToggleBot');
    if (btnBot) {
      btnBot.classList.toggle('hidden', isGroup || status === 'resolvida');
      if (botPaused && (assigned || status === 'em_atendimento')) {
        btnBot.textContent = 'Bot pausado';
        btnBot.disabled = true;
        btnBot.title = 'O bot permanece pausado enquanto a conversa estiver atribuída a um atendente';
      } else if (botPaused) {
        btnBot.textContent = 'Retomar bot';
        btnBot.disabled = false;
        btnBot.title = 'Reativar automações nesta conversa';
      } else {
        btnBot.textContent = 'Pausar bot';
        btnBot.disabled = false;
        btnBot.title = 'Pausar automações nesta conversa';
      }
    }

    const btnExcluir = document.getElementById('btnExcluirConv');
    if (btnExcluir) {
      const isAdmin = Boolean(window.app && window.app.usuario && Number(window.app.usuario.cargo_nivel) >= 3);
      btnExcluir.classList.toggle('hidden', !isAdmin);
    }
  },

  _sairDaConversaAtual() {
    const destino = this._destinoRetornoConversa(this.conversaAtual);
    this._pararSyncSeguranca();
    this._pararPresenca();
    if (window.aiCopilot) {
      if (typeof window.aiCopilot.fecharPainelChat === 'function') window.aiCopilot.fecharPainelChat();
      if (typeof window.aiCopilot.limparResultadoChat === 'function') window.aiCopilot.limparResultadoChat();
      if (typeof window.aiCopilot.ocultarAutoPreview === 'function') window.aiCopilot.ocultarAutoPreview();
      if (typeof window.aiCopilot.ocultarAutocomplete === 'function') window.aiCopilot.ocultarAutocomplete();
      if (typeof window.aiCopilot.renderBriefing === 'function') window.aiCopilot.renderBriefing(null);
    }
    this.cancelarGravacao(true);
    this._pararTodosAudios();
    this.limparAnexoPendente();
    this.fecharPopovers();
    this.togglePerfilContato(false);
    if (this.conversaId != null && window.socketIO && typeof window.socketIO.leaveConversation === 'function') {
      window.socketIO.leaveConversation(this.conversaId);
    }
    this.conversaId = null;
    this.conversaAtual = null;
    if (window.app && typeof window.app.mostrarSecao === 'function') {
      window.app.mostrarSecao(destino);
    }
  },

  async trocarDepartamento(deptId) {
    if (!this.conversaId) return;
    const sel = document.getElementById('chatSelectDepto');
    const alvo = deptId !== undefined ? String(deptId || '').trim() : (sel ? String(sel.value || '').trim() : '');
    if (!alvo) return;
    if (this.conversaAtual && String(this.conversaAtual.departamento_id || '') === alvo) return;
    try {
      const res = await window.api(`/api/conversations/${encodeURIComponent(this.conversaId)}/department`, {
        method: 'POST',
        body: { departamento_id: alvo },
      });
      if (res && res.conversation) {
        this.conversaAtual = { ...this.conversaAtual, ...res.conversation };
        this.atualizarStatusConv(this.conversaAtual);
        if (window.aiCopilot && typeof window.aiCopilot._atualizarEstadoConversaChat === 'function') {
          window.aiCopilot._atualizarEstadoConversaChat();
        }
        if (window.aiCopilot && typeof window.aiCopilot.renderBriefing === 'function') {
          window.aiCopilot.renderBriefing(this.conversaAtual);
        }
      }
      const u = window.app && window.app.usuario;
      if (u && Number(u.cargo_nivel) === 1 && String(u.departamento_id || '') !== alvo) {
        this._sairDaConversaAtual();
      }
    } catch (e) {
      if (sel && this.conversaAtual && this.conversaAtual.departamento_id != null) {
        sel.value = String(this.conversaAtual.departamento_id);
      }
      alert('Erro ao trocar departamento: ' + e.message);
    }
  },

  async toggleBot() {
    if (!this.conversaId || !this.conversaAtual) return;
    const nextPaused = !Boolean(this.conversaAtual.bot_paused);
    try {
      const res = await window.api(`/api/conversations/${encodeURIComponent(this.conversaId)}/bot`, {
        method: 'POST',
        body: { paused: nextPaused },
      });
      if (res && res.conversation) {
        this.conversaAtual = { ...this.conversaAtual, ...res.conversation };
      } else {
        this.conversaAtual.bot_paused = nextPaused;
      }
      this._atualizarControlesAutomacao();
    } catch (e) {
      alert('Erro ao alterar automação: ' + e.message);
    }
  },

  async excluir() {
    if (!this.conversaId) return;
    if (!confirm('Tem certeza que deseja apagar esta conversa e todas as mensagens? O contato e as anotações serão mantidos.')) {
      return;
    }
    try {
      await window.api(`/api/conversations/${encodeURIComponent(this.conversaId)}`, { method: 'DELETE' });
      this._sairDaConversaAtual();
    } catch (e) {
      alert('Erro ao apagar conversa: ' + e.message);
    }
  },

  handleConversaAtualizada(p) {
    if (!p || p.conversationId == null || this.conversaId == null || String(p.conversationId) !== String(this.conversaId)) return;
    if (!this.conversaAtual) return;
    if (p.departamento_id !== undefined) this.conversaAtual.departamento_id = p.departamento_id;
    if (p.departamento_nome !== undefined) this.conversaAtual.departamento_nome = p.departamento_nome;
    if (p.assigned_user_id !== undefined) {
      this.conversaAtual.assigned_user_id = p.assigned_user_id;
      if (p.assigned_user_id == null || p.assigned_user_id === '') {
        this.conversaAtual.assigned_user_nome = null;
      }
    }
    if (p.assigned_user_nome !== undefined) this.conversaAtual.assigned_user_nome = p.assigned_user_nome;
    if (p.triage_source !== undefined) this.conversaAtual.triage_source = p.triage_source;
    if (p.status !== undefined) this.conversaAtual.status = p.status;
    if (p.bot_paused !== undefined) this.conversaAtual.bot_paused = Boolean(p.bot_paused);
    if (p.ai_auto_reply !== undefined) this.conversaAtual.ai_auto_reply = Boolean(p.ai_auto_reply);
    if (p.ai_auto_reply_manual !== undefined) this.conversaAtual.ai_auto_reply_manual = Boolean(p.ai_auto_reply_manual);
    if (p.ai_disabled !== undefined) this.conversaAtual.ai_disabled = Boolean(p.ai_disabled);
    if (p.ai_briefing !== undefined) this.conversaAtual.ai_briefing = p.ai_briefing;
    if (window.aiCopilot && typeof window.aiCopilot._atualizarEstadoConversaChat === 'function') {
      window.aiCopilot._atualizarEstadoConversaChat();
    }
    if (window.aiCopilot && typeof window.aiCopilot.renderBriefing === 'function') {
      window.aiCopilot.renderBriefing(this.conversaAtual);
    }
    if (p.triage_active !== undefined) {
      this.conversaAtual.triage_state = p.triage_active ? (this.conversaAtual.triage_state || { active: true }) : null;
    }
    const u = window.app && window.app.usuario;
    if (
      u
      && Number(u.cargo_nivel) === 1
      && String(this.conversaAtual.assigned_user_id || '') !== String(u.id)
      && String(this.conversaAtual.departamento_id || '') !== String(u.departamento_id || '')
    ) {
      this._sairDaConversaAtual();
      return;
    }
    this.atualizarStatusConv(this.conversaAtual);
  },

  handleConversaExcluida(p) {
    if (!p || this.conversaId == null) return;
    const curId = String(this.conversaId);
    const matchedSingle = p.conversationId != null && String(p.conversationId) === curId;
    const matchedBatch = Array.isArray(p.deletedIds) && p.deletedIds.some((id) => String(id) === curId);
    if (!matchedSingle && !matchedBatch) return;
    this._sairDaConversaAtual();
  },

  async assumir() {
    if (!this.conversaId) return;
    try {
      const res = await window.api(`/api/conversations/${encodeURIComponent(this.conversaId)}/assign`, {
        method: 'POST',
        body: { assigned_user_id: window.app.usuario.id },
      });
      if (res.conversation) {
        this.conversaAtual = {
          ...this.conversaAtual,
          ...res.conversation,
          ai_auto_reply: false,
          ai_auto_reply_manual: false,
          triage_state: null,
          assigned_user_nome: res.conversation.assigned_user_nome || (window.app && window.app.usuario ? window.app.usuario.nome : null),
        };
        this.atualizarStatusConv(this.conversaAtual);
        if (window.aiCopilot && typeof window.aiCopilot._atualizarEstadoConversaChat === 'function') {
          window.aiCopilot._atualizarEstadoConversaChat();
        }
      }
    } catch (e) { alert('Erro ao assumir: ' + e.message); }
  },

  async encerrar() {
    if (!this.conversaId) return;
    if (!confirm('Encerrar esta conversa?')) return;
    try {
      await window.api(`/api/conversations/${encodeURIComponent(this.conversaId)}/close`, { method: 'POST' });
      if (this.conversaAtual) {
        this.conversaAtual.bot_paused = false;
        this.conversaAtual.ai_auto_reply = false;
        this.conversaAtual.ai_auto_reply_manual = false;
        this.conversaAtual.triage_state = null;
      }
      this.atualizarStatusConv({ status: 'resolvida' });
      if (window.aiCopilot && typeof window.aiCopilot._atualizarEstadoConversaChat === 'function') {
        window.aiCopilot._atualizarEstadoConversaChat();
      }
    } catch (e) { alert('Erro ao encerrar: ' + e.message); }
  },

  _marcarBotPausadoLocal() {
    if (!this.conversaAtual) return;
    this.conversaAtual.bot_paused = true;
    this.conversaAtual.triage_state = null;
    this._atualizarControlesAutomacao();
  },

  async reabrir() {
    if (!this.conversaId) return;
    try {
      await window.api(`/api/conversations/${encodeURIComponent(this.conversaId)}/reopen`, { method: 'POST' });
      if (this.conversaAtual) {
        this.conversaAtual.assigned_user_id = null;
        this.conversaAtual.assigned_user_nome = null;
        this.conversaAtual.ai_auto_reply = false;
        this.conversaAtual.ai_auto_reply_manual = false;
        this.conversaAtual.triage_state = null;
      }
      this.atualizarStatusConv({ status: 'pendente' });
      if (window.aiCopilot && typeof window.aiCopilot._atualizarEstadoConversaChat === 'function') {
        window.aiCopilot._atualizarEstadoConversaChat();
      }
    } catch (e) { alert('Erro ao reabrir: ' + e.message); }
  },

  // --- Envio unificado (texto ou anexo pendente com legenda) ---

  atualizarBotaoAcao() {
    const input = document.getElementById('inputMsg');
    const temTexto = Boolean(input && input.value && input.value.trim());
    const temAnexo = Boolean(this._anexoPendente);
    const mostrarEnviar = temTexto || temAnexo;

    const btnEnviar = document.getElementById('btnEnviar');
    const btnMicrofone = document.getElementById('btnMicrofone');
    if (btnEnviar) btnEnviar.classList.toggle('hidden', !mostrarEnviar);
    if (btnMicrofone) btnMicrofone.classList.toggle('hidden', mostrarEnviar);
  },

  async enviar() {
    if (this._anexoPendente) {
      const file = this._anexoPendente;
      const input = document.getElementById('inputMsg');
      const legenda = input ? input.value.trim() : '';
      this.limparAnexoPendente();
      if (input) input.value = '';
      this.atualizarBotaoAcao();
      await this.enviarAnexo([file], legenda);
      return;
    }
    await this.enviarTexto();
  },

  async enviarTexto() {
    const input = document.getElementById('inputMsg');
    const texto = input ? input.value.trim() : '';
    if (!texto || !this.conversaId) return;
    this._pararPresenca();
    input.value = '';
    this.atualizarBotaoAcao();
    this.fecharPopovers();
    if (window.aiCopilot && typeof window.aiCopilot.ocultarAutocomplete === 'function') {
      window.aiCopilot.ocultarAutocomplete();
    }
    try {
      const res = await window.api('/api/messages', {
        method: 'POST',
        body: { conversationId: this.conversaId, content: texto, type: 'text' },
      });
      if (res.message) {
        this.inserirMensagem(res.message);
        this._rolarFim();
      }
      if (res.conversation && this.conversaAtual) {
        Object.assign(this.conversaAtual, res.conversation);
        this.atualizarStatusConv(this.conversaAtual);
        if (window.aiCopilot && typeof window.aiCopilot._atualizarEstadoConversaChat === 'function') {
          window.aiCopilot._atualizarEstadoConversaChat();
        }
      }
      this._marcarBotPausadoLocal();
    } catch (e) {
      alert('Erro ao enviar: ' + e.message);
    }
  },

  // --- Anexos (menu, preview, Ctrl+V, drag-and-drop e upload) ---

  toggleMenuAnexos() {
    const menu = document.getElementById('menuAnexos');
    if (!menu) return this.abrirAnexos();
    const vaiAbrir = menu.classList.contains('hidden');
    this.fecharPopovers();
    if (vaiAbrir) menu.classList.remove('hidden');
  },

  escolherAnexo(tipo) {
    this.fecharPopovers('anexos');
    const map = {
      midia: 'inputAnexoMidia',
      documento: 'inputAnexoDoc',
      audio: 'inputAnexoAudio',
    };
    const el = document.getElementById(map[tipo] || 'inputAnexo') || document.getElementById('inputAnexo');
    if (el && typeof el.click === 'function') el.click();
  },

  abrirAnexos() {
    const el = document.getElementById('inputAnexo');
    if (el && typeof el.click === 'function') el.click();
  },

  _handlePaste(ev) {
    const items = ev.clipboardData && ev.clipboardData.items;
    if (!items) return;
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].kind === 'file') {
        const file = items[i].getAsFile();
        if (file) {
          ev.preventDefault();
          this.prepararAnexo(file);
          return;
        }
      }
    }
  },

  prepararAnexo(fileOrFiles) {
    const file = fileOrFiles && fileOrFiles.length !== undefined ? fileOrFiles[0] : fileOrFiles;
    if (!file) return;
    this.limparAnexoPendente();
    this._anexoPendente = file;
    this.fecharPopovers();

    const box = document.getElementById('previewAnexo');
    if (!box) {
      // Sem área de preview no DOM: envia diretamente
      this.enviarAnexo([file]);
      return;
    }

    const h = this._h();
    const mime = String(file.type || '').toLowerCase();
    const nome = file.name || 'anexo';
    const tam = h.formatFileSize(file.size);
    let thumbHtml = `
      <div class="w-12 h-12 rounded-xl bg-wpp-600/20 border border-wpp-500/30 flex items-center justify-center text-wpp-300 shrink-0">
        <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z"></path></svg>
      </div>
    `;

    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      if (mime.startsWith('image/')) {
        this._previewObjectUrl = URL.createObjectURL(file);
        thumbHtml = `<img src="${h.escapeHtml(this._previewObjectUrl)}" alt="" class="w-12 h-12 rounded-xl object-cover border border-white/10 shrink-0">`;
      } else if (mime.startsWith('video/')) {
        this._previewObjectUrl = URL.createObjectURL(file);
        thumbHtml = `<video src="${h.escapeHtml(this._previewObjectUrl)}" class="w-12 h-12 rounded-xl object-cover border border-white/10 shrink-0"></video>`;
      } else if (mime.startsWith('audio/')) {
        thumbHtml = `
          <div class="w-12 h-12 rounded-xl bg-[#2563EB]/20 border border-[#2563EB]/35 flex items-center justify-center text-[#60a5fa] shrink-0">
            <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M9 19V6l12-3v13M9 19a2 2 0 11-4 0 2 2 0 014 0zm12-3a2 2 0 11-4 0 2 2 0 014 0z"></path></svg>
          </div>
        `;
      }
    }

    box.innerHTML = `
      <div class="flex items-center gap-3 p-2.5 rounded-xl bg-[#171a22] border border-white/[0.1]">
        ${thumbHtml}
        <div class="flex-1 min-w-0">
          <div class="text-xs font-medium text-[#F5F5F7] truncate">${h.escapeHtml(nome)}</div>
          <div class="text-[11px] text-[#7c8394]">${h.escapeHtml(tam || 'Pronto para enviar')} · Adicione uma legenda opcional abaixo</div>
        </div>
        <button type="button" onclick="chat.limparAnexoPendente()" title="Remover anexo" class="p-1.5 rounded-lg text-[#b4b9c5] hover:text-white hover:bg-white/[0.08] transition">
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
        </button>
      </div>
    `;
    box.classList.remove('hidden');
    this.atualizarBotaoAcao();
    const input = document.getElementById('inputMsg');
    if (input && typeof input.focus === 'function') input.focus();
  },

  limparAnexoPendente() {
    this._anexoPendente = null;
    if (this._previewObjectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(this._previewObjectUrl); } catch (e) { /* ignora */ }
    }
    this._previewObjectUrl = null;
    const box = document.getElementById('previewAnexo');
    if (box) {
      box.innerHTML = '';
      box.classList.add('hidden');
    }
    ['inputAnexo', 'inputAnexoMidia', 'inputAnexoDoc', 'inputAnexoAudio'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    this.atualizarBotaoAcao();
  },

  _inferUploadMessageType(file, mime) {
    const m = String(mime || (file && file.type) || '').toLowerCase();
    const n = String((file && file.name) || '').toLowerCase();
    if (m.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif)$/.test(n)) return 'image';
    if (m.startsWith('video/') || /\.mp4$/.test(n)) return 'video';
    if (m.startsWith('audio/') || /\.(ogg|mp3|m4a|wav|webm)$/.test(n)) return 'audio';
    return 'document';
  },

  async enviarAnexo(files, legenda = '') {
    if (!files || !files.length || !this.conversaId || this._enviandoAnexo) return;
    this._enviandoAnexo = true;
    const file = files[0];
    const fd = new FormData();
    fd.append('arquivo', file);
    try {
      const data = await window.api('/api/uploads', { method: 'POST', body: fd });
      const msgType = this._inferUploadMessageType(file, data.arquivo && data.arquivo.mime);
      const res = await window.api('/api/messages', {
        method: 'POST',
        body: {
          conversationId: this.conversaId,
          content: legenda || '',
          type: msgType,
          media_path: data.arquivo.url,
          media_name: data.arquivo.original || file.name,
          media_mime: data.arquivo.mime || file.type || null,
          audio_duration: data.arquivo.duration || null,
        },
      });
      if (res.message) {
        this.inserirMensagem(res.message);
        this._rolarFim();
      }
      if (res.conversation && this.conversaAtual) {
        Object.assign(this.conversaAtual, res.conversation);
        this.atualizarStatusConv(this.conversaAtual);
        if (window.aiCopilot && typeof window.aiCopilot._atualizarEstadoConversaChat === 'function') {
          window.aiCopilot._atualizarEstadoConversaChat();
        }
      }
      this._marcarBotPausadoLocal();
      this.limparAnexoPendente();
    } catch (e) {
      alert('Erro ao enviar anexo: ' + e.message);
    } finally {
      this._enviandoAnexo = false;
    }
  },

  // --- Gravação de áudio estilo WhatsApp (PTT com ondas ao vivo e pré-escuta) ---

  async iniciarGravacao() {
    if (!this.conversaId || this._rec) return;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
      alert('Seu navegador não suporta gravação de áudio neste endereço.');
      return;
    }

    this.fecharPopovers();
    this._pararTodosAudios();

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      alert('Não foi possível acessar o microfone. Verifique a permissão no navegador.');
      return;
    }

    const mimeCandidates = [
      'audio/ogg;codecs=opus',
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
    ];
    const mimeType = mimeCandidates.find((m) => typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(m)) || '';

    let recorder;
    try {
      recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      alert('Erro ao iniciar gravador de áudio: ' + e.message);
      return;
    }

    let audioCtx = null;
    let analyser = null;
    let dataArray = null;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        audioCtx = new AudioCtx();
        const source = audioCtx.createMediaStreamSource(stream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 128;
        source.connect(analyser);
        dataArray = new Uint8Array(analyser.frequencyBinCount);
      }
    } catch (e) { /* segue sem analyser visual */ }

    this._rec = {
      stream,
      recorder,
      mimeType: recorder.mimeType || mimeType || 'audio/webm',
      chunks: [],
      samples: [],
      paused: false,
      startedAt: Date.now(),
      accumulatedMs: 0,
      timerId: null,
      rafId: null,
      audioCtx,
      analyser,
      dataArray,
      previewUrl: null,
    };

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0 && this._rec) {
        this._rec.chunks.push(ev.data);
      }
    };

    recorder.start(250);
    this._mostrarBarraGravacao(true);
    this._atualizarTempoGravacao();
    this._rec.timerId = setInterval(() => this._atualizarTempoGravacao(), 250);
    this._animarOndasGravacao();
    this._iniciarLoopPresencaGravacao();
  },

  _mostrarBarraGravacao(ativa) {
    const barraNormal = document.getElementById('composerNormal');
    const barraRec = document.getElementById('barraGravacao');
    if (barraNormal) barraNormal.classList.toggle('hidden', ativa);
    if (barraRec) barraRec.classList.toggle('hidden', !ativa);
    this._atualizarBotoesGravacao();
  },

  _atualizarBotoesGravacao() {
    const paused = Boolean(this._rec && this._rec.paused);
    const btnPausar = document.getElementById('btnRecPausar');
    const btnRetomar = document.getElementById('btnRecRetomar');
    const dot = document.getElementById('recPulseDot');
    const waveWrap = document.getElementById('recWaveform');
    const previewWrap = document.getElementById('recPreviewWrap');
    if (btnPausar) btnPausar.classList.toggle('hidden', paused);
    if (btnRetomar) btnRetomar.classList.toggle('hidden', !paused);
    if (dot) dot.classList.toggle('animate-pulse', !paused);
    if (waveWrap) waveWrap.classList.toggle('hidden', paused);
    if (previewWrap) previewWrap.classList.toggle('hidden', !paused);
  },

  _obterDuracaoGravacaoMs() {
    if (!this._rec) return 0;
    return this._rec.paused
      ? this._rec.accumulatedMs
      : this._rec.accumulatedMs + (Date.now() - this._rec.startedAt);
  },

  _atualizarTempoGravacao() {
    const el = document.getElementById('recTempo');
    if (!el || !this._rec) return;
    const secs = Math.floor(this._obterDuracaoGravacaoMs() / 1000);
    el.textContent = this._h().formatDuration(secs);
  },

  _animarOndasGravacao() {
    if (!this._rec) return;
    const waveEl = document.getElementById('recWaveform');
    if (!this._rec.paused) {
      let level = 22;
      if (this._rec.analyser && this._rec.dataArray) {
        this._rec.analyser.getByteTimeDomainData(this._rec.dataArray);
        let sumSq = 0;
        for (let i = 0; i < this._rec.dataArray.length; i += 1) {
          const norm = (this._rec.dataArray[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / this._rec.dataArray.length);
        level = Math.max(12, Math.min(100, Math.round(rms * 340)));
      }
      this._rec.samples.push(level);
      if (this._rec.samples.length > 600) this._rec.samples.shift();

      if (waveEl) {
        const recent = this._rec.samples.slice(-32);
        const padCount = Math.max(0, 32 - recent.length);
        const padded = Array(padCount).fill(14).concat(recent);
        waveEl.innerHTML = padded.map((v) => `<span class="rec-wave-bar" style="height:${v}%"></span>`).join('');
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      this._rec.rafId = requestAnimationFrame(() => this._animarOndasGravacao());
    }
  },

  pausarGravacao() {
    if (!this._rec || this._rec.paused) return;
    const rec = this._rec;
    rec.accumulatedMs += Date.now() - rec.startedAt;
    rec.paused = true;
    try {
      if (rec.recorder.state === 'recording') {
        if (typeof rec.recorder.requestData === 'function') rec.recorder.requestData();
        rec.recorder.pause();
      }
    } catch (e) { /* ignora */ }

    this._atualizarBotoesGravacao();
    this._pararPresenca();
    // Gera pré-escuta após o flush do chunk pendente
    setTimeout(() => {
      if (!this._rec || !this._rec.paused) return;
      const previewAudio = document.getElementById('recPreviewAudio');
      if (previewAudio && this._rec.chunks.length > 0 && typeof URL !== 'undefined') {
        if (this._rec.previewUrl) {
          try { URL.revokeObjectURL(this._rec.previewUrl); } catch (e) { /* ignora */ }
        }
        const blob = new Blob(this._rec.chunks, { type: this._rec.mimeType });
        this._rec.previewUrl = URL.createObjectURL(blob);
        previewAudio.src = this._rec.previewUrl;
      }
    }, 120);
  },

  retomarGravacao() {
    if (!this._rec || !this._rec.paused) return;
    const rec = this._rec;
    const previewAudio = document.getElementById('recPreviewAudio');
    if (previewAudio) {
      try { previewAudio.pause(); } catch (e) { /* ignora */ }
      previewAudio.removeAttribute('src');
    }
    if (rec.previewUrl && typeof URL !== 'undefined') {
      try { URL.revokeObjectURL(rec.previewUrl); } catch (e) { /* ignora */ }
      rec.previewUrl = null;
    }
    rec.paused = false;
    rec.startedAt = Date.now();
    try {
      if (rec.recorder.state === 'paused') rec.recorder.resume();
    } catch (e) { /* ignora */ }
    this._atualizarBotoesGravacao();
    this._iniciarLoopPresencaGravacao();
  },

  _limparEstadoGravacao() {
    this._pararPresenca();
    if (!this._rec) return;
    const rec = this._rec;
    this._rec = null;
    if (rec.timerId) clearInterval(rec.timerId);
    if (rec.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rec.rafId);
    if (rec.previewUrl && typeof URL !== 'undefined') {
      try { URL.revokeObjectURL(rec.previewUrl); } catch (e) { /* ignora */ }
    }
    const previewAudio = document.getElementById('recPreviewAudio');
    if (previewAudio) {
      try { previewAudio.pause(); } catch (e) { /* ignora */ }
      previewAudio.removeAttribute('src');
    }
    if (rec.audioCtx) {
      try { rec.audioCtx.close(); } catch (e) { /* ignora */ }
    }
    if (rec.stream) {
      rec.stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) { /* ignora */ } });
    }
    this._mostrarBarraGravacao(false);
  },

  cancelarGravacao(silencioso = false) {
    if (!this._rec) return;
    const rec = this._rec;
    try {
      rec.recorder.ondataavailable = null;
      rec.recorder.onstop = null;
      if (rec.recorder.state !== 'inactive') rec.recorder.stop();
    } catch (e) { /* ignora */ }
    this._limparEstadoGravacao();
    if (!silencioso) this.atualizarBotaoAcao();
  },

  _downsampleWaveform(samples, targetLen = 64) {
    if (!Array.isArray(samples) || samples.length === 0) return null;
    const out = [];
    for (let i = 0; i < targetLen; i += 1) {
      const start = Math.floor((i * samples.length) / targetLen);
      const end = Math.max(start + 1, Math.floor(((i + 1) * samples.length) / targetLen));
      let sum = 0;
      for (let j = start; j < end && j < samples.length; j += 1) sum += samples[j];
      const avg = sum / Math.max(1, end - start);
      out.push(Math.max(8, Math.min(100, Math.round(avg))));
    }
    return out;
  },

  async enviarGravacao() {
    if (!this._rec || !this.conversaId || this._rec.sending) return;
    const rec = this._rec;
    rec.sending = true;
    const durationSec = Math.max(1, Math.round(this._obterDuracaoGravacaoMs() / 1000));
    const waveform = this._downsampleWaveform(rec.samples, 64);
    const mimeType = rec.mimeType || 'audio/webm';

    const blob = await new Promise((resolve) => {
      const finish = () => resolve(new Blob(rec.chunks, { type: mimeType }));
      if (rec.recorder.state === 'inactive') {
        finish();
        return;
      }
      rec.recorder.onstop = finish;
      try {
        rec.recorder.stop();
      } catch (e) {
        finish();
      }
    });

    this._limparEstadoGravacao();

    if (!blob || blob.size === 0) return;

    const ext = mimeType.includes('ogg') ? 'ogg' : (mimeType.includes('mp4') ? 'm4a' : 'webm');
    const fileName = `voz-${Date.now()}.${ext}`;
    const fd = new FormData();
    fd.append('ptt', 'true');
    fd.append('arquivo', blob, fileName);

    try {
      const data = await window.api('/api/uploads', { method: 'POST', body: fd });
      const finalDuration = data.arquivo && data.arquivo.duration ? Math.max(1, Math.round(data.arquivo.duration)) : durationSec;
      const res = await window.api('/api/messages', {
        method: 'POST',
        body: {
          conversationId: this.conversaId,
          content: '',
          type: 'audio',
          media_path: data.arquivo.url,
          media_name: data.arquivo.original || fileName,
          media_mime: data.arquivo.mime || mimeType,
          ptt: true,
          audio_duration: finalDuration,
          audio_waveform: waveform,
        },
      });
      if (res.message) {
        this.inserirMensagem(res.message);
        this._rolarFim();
      }
      if (res.conversation && this.conversaAtual) {
        Object.assign(this.conversaAtual, res.conversation);
        this.atualizarStatusConv(this.conversaAtual);
        if (window.aiCopilot && typeof window.aiCopilot._atualizarEstadoConversaChat === 'function') {
          window.aiCopilot._atualizarEstadoConversaChat();
        }
      }
      this._marcarBotPausadoLocal();
    } catch (e) {
      alert('Erro ao enviar áudio: ' + e.message);
    }
  },

  // --- Player de áudio inline estilo WhatsApp ---

  _handleListaClick(ev) {
    const target = ev.target;
    if (!target || typeof target.closest !== 'function') return;

    const imgEl = target.closest('[data-lightbox-src]');
    if (imgEl) {
      this.abrirLightbox(imgEl.getAttribute('data-lightbox-src'), imgEl.getAttribute('data-lightbox-name'));
      return;
    }

    const playerEl = target.closest('.wa-audio-player');
    if (!playerEl) return;

    if (target.closest('.wa-audio-play')) {
      this._toggleAudioPlayer(playerEl);
      return;
    }
    if (target.closest('.wa-audio-speed')) {
      this._ciclarVelocidadeAudio(playerEl);
      return;
    }
    const waveEl = target.closest('.wa-audio-wave');
    if (waveEl) {
      this._buscarPosicaoAudio(playerEl, waveEl, ev);
    }
  },

  _obterOuCriarAudio(playerEl) {
    const key = playerEl.getAttribute('data-audio-key');
    const src = playerEl.getAttribute('data-audio-src');
    if (!key || !src || typeof Audio === 'undefined') return null;

    let entry = this._audioEls.get(key);
    if (entry && entry.playerEl === playerEl) return entry;

    const audio = new Audio(src);
    audio.preload = 'metadata';
    entry = { audio, playerEl, key, speedIdx: 0 };

    const updateProgress = () => {
      const dur = Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : (Number(playerEl.getAttribute('data-audio-duration')) || 0);
      const cur = audio.currentTime || 0;
      const ratio = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;

      const bars = playerEl.querySelectorAll('.wa-wave-bar');
      const activeCount = Math.round(ratio * bars.length);
      for (let i = 0; i < bars.length; i += 1) {
        bars[i].classList.toggle('played', i < activeCount);
      }

      const timeEl = playerEl.querySelector('.wa-audio-time-val');
      if (timeEl) {
        timeEl.textContent = this._h().formatDuration(audio.paused && cur === 0 ? dur : cur);
      }
    };

    const setPlayingUi = (playing) => {
      const iconPlay = playerEl.querySelector('.wa-icon-play');
      const iconPause = playerEl.querySelector('.wa-icon-pause');
      if (iconPlay) iconPlay.classList.toggle('hidden', playing);
      if (iconPause) iconPause.classList.toggle('hidden', !playing);
      playerEl.classList.toggle('playing', playing);
    };

    audio.addEventListener('error', () => {
      setPlayingUi(false);
      const timeEl = playerEl.querySelector('.wa-audio-time-val');
      if (timeEl) timeEl.textContent = 'Erro — use ↓';
    });
    audio.addEventListener('loadedmetadata', updateProgress);
    audio.addEventListener('timeupdate', updateProgress);
    audio.addEventListener('play', () => setPlayingUi(true));
    audio.addEventListener('pause', () => setPlayingUi(false));
    audio.addEventListener('ended', () => {
      audio.currentTime = 0;
      setPlayingUi(false);
      updateProgress();
      if (this._audioAtivo === entry) this._audioAtivo = null;
    });

    this._audioEls.set(key, entry);
    return entry;
  },

  _pararTodosAudios(excetoKey = null) {
    if (this._audioAtivo && this._audioAtivo.key !== excetoKey) {
      try { this._audioAtivo.audio.pause(); } catch (e) { /* ignora */ }
      this._audioAtivo = null;
    }
  },

  _toggleAudioPlayer(playerEl) {
    const entry = this._obterOuCriarAudio(playerEl);
    if (!entry) return;
    if (entry.audio.paused) {
      this._pararTodosAudios(entry.key);
      this._audioAtivo = entry;
      entry.audio.play().catch((err) => {
        console.warn('[chat] Falha ao reproduzir áudio:', err);
      });
    } else {
      entry.audio.pause();
    }
  },

  _ciclarVelocidadeAudio(playerEl) {
    const speeds = [1, 1.5, 2];
    const entry = this._obterOuCriarAudio(playerEl);
    if (!entry) return;
    entry.speedIdx = (entry.speedIdx + 1) % speeds.length;
    const rate = speeds[entry.speedIdx];
    entry.audio.playbackRate = rate;
    const btn = playerEl.querySelector('.wa-audio-speed');
    if (btn) btn.textContent = `${rate}x`;
  },

  _buscarPosicaoAudio(playerEl, waveEl, ev) {
    const entry = this._obterOuCriarAudio(playerEl);
    if (!entry || typeof waveEl.getBoundingClientRect !== 'function') return;
    const rect = waveEl.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const dur = Number.isFinite(entry.audio.duration) && entry.audio.duration > 0
      ? entry.audio.duration
      : (Number(playerEl.getAttribute('data-audio-duration')) || 0);
    if (dur > 0) {
      entry.audio.currentTime = ratio * dur;
    }
  },

  // --- Emojis e Respostas Rápidas ---

  fecharPopovers(somente = null) {
    if (!somente || somente === 'emoji') {
      const pe = document.getElementById('painelEmoji');
      if (pe) pe.classList.add('hidden');
    }
    if (!somente || somente === 'anexos') {
      const ma = document.getElementById('menuAnexos');
      if (ma) ma.classList.add('hidden');
    }
    if (!somente || somente === 'rapido') {
      const pr = document.getElementById('painelRapido');
      if (pr) pr.classList.add('hidden');
    }
  },

  toggleEmoji() {
    const painel = document.getElementById('painelEmoji');
    if (!painel) return;
    const vaiAbrir = painel.classList.contains('hidden');
    this.fecharPopovers();
    if (vaiAbrir) {
      if (window.mobileUI && typeof window.mobileUI.onChatOverlayOpen === 'function') {
        window.mobileUI.onChatOverlayOpen('emoji');
      }
      if (window.emojiPicker && !painel.innerHTML) {
        window.emojiPicker.mount('painelEmoji', (emoji) => this.inserirEmoji(emoji));
      }
      painel.classList.remove('hidden');
      const search = document.getElementById('emojiSearchInput');
      if (search && typeof search.focus === 'function') search.focus();
    }
  },

  inserirEmoji(emoji) {
    const input = document.getElementById('inputMsg');
    if (!input || !emoji) return;
    const val = String(input.value || '');
    const start = typeof input.selectionStart === 'number' ? input.selectionStart : val.length;
    const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : val.length;
    input.value = val.slice(0, start) + emoji + val.slice(end);
    const nextPos = start + emoji.length;
    if (typeof input.focus === 'function') input.focus();
    if (typeof input.setSelectionRange === 'function') {
      input.setSelectionRange(nextPos, nextPos);
    }
    this.atualizarBotaoAcao();
  },

  toggleRapido() {
    const p = document.getElementById('painelRapido');
    if (!p) return;
    const vaiAbrir = p.classList.contains('hidden');
    this.fecharPopovers();
    if (vaiAbrir) {
      if (window.mobileUI && typeof window.mobileUI.onChatOverlayOpen === 'function') {
        window.mobileUI.onChatOverlayOpen('rapido');
      }
      p.classList.remove('hidden');
      if (!p.innerHTML) this.carregarRapidas(true);
    }
  },

  async carregarRapidas(forcar = false) {
    const p = document.getElementById('painelRapido');
    if (!p || (!forcar && p.innerHTML)) return;
    try {
      const data = await window.api('/api/quick-replies');
      this._rapidas = data.quickReplies || [];
      const h = this._h();
      p.innerHTML = this._rapidas.length
        ? this._rapidas.map((qr, idx) => `
          <div class="flex items-stretch gap-1 rounded-lg bg-[#171a22] border border-white/[0.08] hover:border-[#7138C8]/60 hover:bg-[#1e222d] transition overflow-hidden">
            <button type="button" onclick="chat.usarRapidaIdx(${idx})" class="flex-1 min-w-0 px-3 py-2 text-xs text-left text-[#F5F5F7]">
              <div class="font-semibold text-[#F5F5F7] truncate">${h.escapeHtml(qr.nome)}</div>
              <div class="text-[11px] text-[#7c8394] truncate mt-0.5">${h.escapeHtml(qr.texto)}</div>
            </button>
            ${qr.audio_path ? `
              <button type="button" onclick="chat.enviarAudioRapidaIdx(${idx})" title="Enviar áudio pronto desta resposta rápida" class="px-2.5 bg-[#7138C8]/20 hover:bg-[#7138C8]/40 text-[#e9d5ff] border-l border-white/[0.08] text-xs shrink-0 transition">🎙️</button>
            ` : ''}
          </div>
        `).join('')
        : '<div class="col-span-2 text-xs text-[#7c8394] py-2 text-center">Nenhuma resposta rápida cadastrada</div>';
    } catch (e) { /* ignora */ }
  },

  usarRapidaIdx(idx) {
    const qr = (this._rapidas || [])[idx];
    if (!qr) return;
    this.usarRapida(qr.texto);
  },

  async enviarAudioRapidaIdx(idx) {
    const qr = (this._rapidas || [])[idx];
    if (!qr || !qr.audio_path || !this.conversaId) return;
    this.fecharPopovers('rapido');
    try {
      const res = await window.api('/api/messages', {
        method: 'POST',
        body: {
          conversationId: String(this.conversaId),
          content: qr.texto || '',
          type: 'audio',
          media_path: qr.audio_path,
          media_name: `${qr.nome || 'audio'}.ogg`,
          media_mime: qr.audio_mime || 'audio/ogg; codecs=opus',
          ptt: true,
          audio_duration: qr.audio_duration || 1,
          audio_waveform: qr.audio_waveform || null,
        },
      });
      if (res && res.conversation && this.conversaAtual) {
        Object.assign(this.conversaAtual, res.conversation);
        if (typeof this.atualizarStatusConv === 'function') this.atualizarStatusConv(this.conversaAtual);
      }
      if (typeof this._marcarBotPausadoLocal === 'function') this._marcarBotPausadoLocal();
      if (res && res.message && typeof this.inserirMensagem === 'function') {
        this.inserirMensagem(res.message);
        if (typeof this._rolarFim === 'function') this._rolarFim();
      }
    } catch (e) {
      alert('Erro ao enviar áudio rápido: ' + ((e && e.data && e.data.message) || e.message || 'falha desconhecida'));
    }
  },

  usarRapida(texto) {
    const input = document.getElementById('inputMsg');
    if (input) {
      input.value = texto;
      if (typeof input.focus === 'function') input.focus();
    }
    this.fecharPopovers('rapido');
    this.atualizarBotaoAcao();
  },

  // --- Lightbox de imagem ---

  abrirLightbox(src, fileName) {
    const modal = document.getElementById('modalLightbox');
    const img = document.getElementById('lightboxImg');
    const dl = document.getElementById('lightboxDownload');
    if (!modal || !img || !src) return;
    img.src = src;
    if (dl) {
      const sep = String(src).includes('?') ? '&' : '?';
      dl.href = `${src}${sep}download=1&name=${encodeURIComponent(fileName || 'imagem.jpg')}`;
    }
    modal.classList.remove('hidden');
  },

  fecharLightbox() {
    const modal = document.getElementById('modalLightbox');
    const img = document.getElementById('lightboxImg');
    if (modal) modal.classList.add('hidden');
    if (img) img.removeAttribute('src');
  },

  escapeHtml(t) {
    return this._h().escapeHtml(t);
  },
};
