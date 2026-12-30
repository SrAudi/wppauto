/**
 * notifications.js — Sistema de notificações em tempo real (estilo dark glassmorphism JC)
 * com animação de desfoque, transição vertical suave, agrupamento por conversa,
 * contador #badgeNaoLidas, preferências em localStorage e chime suave via Web Audio API.
 */

window.notificacoes = {
  STORAGE_KEY: 'wpp_notif_prefs_v1',
  MAX_VISIBLE: 4,
  DURATION_MS: 5500,
  STAGGER_MS: 320,
  SOUND_THROTTLE_MS: 1200,

  _prefs: { soundEnabled: true, notifyGroups: false },
  _toasts: new Map(),
  _naoLidas: new Set(),
  _naoLidasCounts: new Map(),
  _queuedToasts: new Map(),
  _nextRevealAt: 0,
  _audioCtx: null,
  _lastSoundAt: 0,
  _uiBound: false,
  _testSeq: 0,

  _escapeHtml(t) {
    if (window.chatHelpers && typeof window.chatHelpers.escapeHtml === 'function') {
      return window.chatHelpers.escapeHtml(t);
    }
    const d = document.createElement('div');
    d.textContent = t == null ? '' : String(t);
    return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },

  _loadPrefs() {
    const defaults = { soundEnabled: true, notifyGroups: false };
    try {
      if (typeof localStorage === 'undefined' || !localStorage) return defaults;
      const raw = localStorage.getItem(this.STORAGE_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      return {
        soundEnabled: parsed && typeof parsed.soundEnabled === 'boolean' ? parsed.soundEnabled : true,
        notifyGroups: parsed && typeof parsed.notifyGroups === 'boolean' ? parsed.notifyGroups : false,
      };
    } catch (e) {
      return defaults;
    }
  },

  _savePrefs() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        localStorage.setItem(this.STORAGE_KEY, JSON.stringify(this._prefs));
      }
    } catch (e) { /* ignora em modos privados/restritos */ }
  },

  init() {
    this._prefs = this._loadPrefs();
    this._atualizarUiPrefs();
    this._atualizarBadge();
    this._bindUiOnce();
  },

  _bindUiOnce() {
    if (this._uiBound) return;
    this._uiBound = true;
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;

    const unlock = () => {
      if (this._audioCtx && this._audioCtx.state === 'suspended' && typeof this._audioCtx.resume === 'function') {
        this._audioCtx.resume().catch(() => {});
      }
    };
    document.addEventListener('pointerdown', unlock, { passive: true });
    document.addEventListener('keydown', unlock, { passive: true });

    document.addEventListener('click', (ev) => {
      const t = ev && ev.target;
      if (!t || typeof t.closest !== 'function') return;
      if (!t.closest('#popoverNotifPrefs') && !t.closest('#btnNotifPrefs')) {
        this.fecharPopover();
      }
    });

    document.addEventListener('keydown', (ev) => {
      if (ev && ev.key === 'Escape') {
        this.fecharPopover();
      }
    });
  },

  getPrefs() {
    return { ...this._prefs };
  },

  setPref(key, value) {
    if (key !== 'soundEnabled' && key !== 'notifyGroups') return;
    this._prefs[key] = Boolean(value);
    this._savePrefs();
    this._atualizarUiPrefs();
  },

  toggleSound(force) {
    const next = force === undefined ? !this._prefs.soundEnabled : Boolean(force);
    this.setPref('soundEnabled', next);
    return next;
  },

  toggleGroups(force) {
    const next = force === undefined ? !this._prefs.notifyGroups : Boolean(force);
    this.setPref('notifyGroups', next);
    return next;
  },

  togglePopover(ev) {
    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
    const pop = document.getElementById('popoverNotifPrefs');
    if (!pop || !pop.classList) return;
    const vaiAbrir = pop.classList.contains('hidden');
    if (vaiAbrir) {
      this._atualizarUiPrefs();
      pop.classList.remove('hidden');
    } else {
      pop.classList.add('hidden');
    }
  },

  fecharPopover() {
    const pop = document.getElementById('popoverNotifPrefs');
    if (pop && pop.classList) pop.classList.add('hidden');
  },

  _atualizarUiPrefs() {
    const soundEl = document.getElementById('notifToggleSound');
    const groupsEl = document.getElementById('notifToggleGroups');
    const dotEl = document.getElementById('notifStatusDot');
    if (soundEl) soundEl.checked = Boolean(this._prefs.soundEnabled);
    if (groupsEl) groupsEl.checked = Boolean(this._prefs.notifyGroups);
    if (dotEl && dotEl.classList) {
      dotEl.classList.toggle('bg-[#a87ff0]', Boolean(this._prefs.soundEnabled));
      dotEl.classList.toggle('bg-[#7c8394]', !this._prefs.soundEnabled);
    }
  },

  _atualizarBadge() {
    const badge = document.getElementById('badgeNaoLidas');
    if (!badge) return;
    const total = this._naoLidas.size;
    if (total <= 0) {
      badge.textContent = '0';
      if (badge.classList) badge.classList.add('hidden');
      return;
    }
    badge.textContent = total > 99 ? '99+' : String(total);
    if (badge.classList) badge.classList.remove('hidden');
  },

  getUnreadCount(conversationId) {
    if (conversationId == null || conversationId === '') return 0;
    const key = String(conversationId);
    const n = Number(this._naoLidasCounts.get(key) || 0);
    if (n > 0) return n;
    return this._naoLidas.has(key) ? 1 : 0;
  },

  sincronizarLista(conversas) {
    if (!Array.isArray(conversas)) return;
    let changed = false;
    conversas.forEach((c) => {
      if (!c || c.id == null) return;
      const key = String(c.id);
      const count = Math.max(0, Math.floor(Number(c.unread_count) || 0));
      if (count > 0 && !this._estaVisualizandoConversa(key)) {
        const cur = Number(this._naoLidasCounts.get(key) || 0);
        const next = Math.max(cur, count);
        if (next !== cur || !this._naoLidas.has(key)) {
          this._naoLidasCounts.set(key, next);
          this._naoLidas.add(key);
          changed = true;
        }
      } else if (count === 0 && this._naoLidas.has(key) && !this._toasts.has(key)) {
        this._naoLidas.delete(key);
        this._naoLidasCounts.delete(key);
        changed = true;
      }
    });
    if (changed) this._atualizarBadge();
  },

  marcarComoLida(conversationId) {
    if (conversationId == null || conversationId === '') return;
    const key = String(conversationId);
    const hadUnread = this._naoLidas.delete(key);
    this._naoLidasCounts.delete(key);
    if (hadUnread) {
      this._atualizarBadge();
    }
    const pending = this._queuedToasts.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      this._queuedToasts.delete(key);
    }
    if (this._toasts.has(key)) {
      this.dispensar(key);
    }
  },

  _estaVisualizandoConversa(conversationId) {
    const isChat = Boolean(window.app && window.app.secaoAtual === 'chat');
    const sameConv = Boolean(window.chat && window.chat.conversaId != null && String(window.chat.conversaId) === String(conversationId));
    const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    return isChat && sameConv && visible;
  },

  _formatarPrevia(payload) {
    const msg = (payload && payload.message) || {};
    const rawContent = String(msg.content || '').trim();
    const type = String(msg.type || 'text').toLowerCase();

    let body = rawContent;
    const isMediaPlaceholder = (
      !body ||
      body === '[Imagem]' ||
      body === '[Áudio]' ||
      body === '[Vídeo]' ||
      body === '[Nota de vídeo]' ||
      body === '[Figurinha]' ||
      body === '[Documento]'
    );

    if (isMediaPlaceholder) {
      if (type === 'image') body = '📷 Foto';
      else if (type === 'sticker') body = '🎭 Figurinha';
      else if (type === 'audio') body = msg.ptt ? '🎤 Mensagem de voz' : '🎵 Áudio';
      else if (type === 'video') body = msg.ptv ? '📹 Nota de vídeo' : (msg.gif_playback ? '🎞️ GIF' : '🎬 Vídeo');
      else if (type === 'document') body = `📄 ${msg.media_name || 'Documento'}`;
      else if (!body) body = 'Nova mensagem';
    }

    if (payload && payload.is_group && payload.sender_name) {
      return `${payload.sender_name}: ${body}`;
    }
    return body;
  },

  _getDisplay(payload) {
    const contact = (payload && payload.contact) || {};
    const ch = (payload && ['instagram', 'facebook', 'olx'].includes(payload.channel))
      ? payload.channel
      : (contact.channel || 'whatsapp');
    if (window.chatHelpers && typeof window.chatHelpers.getContactDisplay === 'function') {
      return window.chatHelpers.getContactDisplay({
        ...contact,
        channel: ch,
        ig_username: contact.ig_username || (payload && payload.igUsername) || null,
        olx_ad_title: contact.olx_ad_title || (payload && payload.olxAdTitle) || null,
        nome: contact.nome || (payload && payload.contactName) || null,
        is_group: Boolean(payload && payload.is_group),
      });
    }
    const title = (payload && payload.contactName)
      || ((payload && payload.is_group)
        ? (contact.group_subject || contact.nome || 'Grupo do WhatsApp')
        : (contact.nome || contact.business_name || contact.telefone || contact.wa_id || 'Contato'));
    return {
      title,
      subtitle: contact.telefone || '',
      hasName: Boolean(contact.nome || contact.business_name || (payload && payload.contactName)),
      isGroup: Boolean(payload && payload.is_group),
      isBusiness: Boolean(contact.is_business),
      isInstagram: ch === 'instagram',
      isFacebook: ch === 'facebook',
      isOlx: ch === 'olx',
      channel: ch,
      initial: String(title || 'C').charAt(0).toUpperCase(),
      phoneFormatted: contact.telefone || '',
    };
  },

  _renderAvatar(payload, display) {
    const contact = (payload && payload.contact) || {};
    const ch = (payload && ['instagram', 'facebook', 'olx'].includes(payload.channel))
      ? payload.channel
      : (contact.channel || 'whatsapp');
    if (window.chatHelpers && typeof window.chatHelpers.renderAvatarHtml === 'function') {
      return window.chatHelpers.renderAvatarHtml({
        channel: ch,
        contactId: contact.id || (payload && payload.contactId) || null,
        nome: contact.nome || (payload && payload.contactName) || null,
        ig_username: contact.ig_username || (payload && payload.igUsername) || null,
        olx_ad_title: contact.olx_ad_title || (payload && payload.olxAdTitle) || null,
        group_subject: contact.group_subject,
        participants_count: contact.participants_count,
        business_name: contact.business_name,
        is_business: contact.is_business,
        is_group: Boolean(payload && payload.is_group),
        telefone: contact.telefone,
        wa_id: contact.wa_id,
        wa_jid: contact.wa_jid,
        contato_avatar_em: contact.avatar_updated_at,
        sizeClass: 'w-10 h-10',
        textClass: 'text-sm',
      });
    }
    const tone = ch === 'instagram'
      ? 'bg-pink-500/20 border-pink-400/40 text-pink-300'
      : (ch === 'facebook'
        ? 'bg-blue-500/20 border-blue-400/40 text-blue-300'
        : (ch === 'olx'
          ? 'bg-orange-500/20 border-orange-400/40 text-orange-300'
          : (display.isGroup
            ? 'bg-[#2563EB]/20 border-[#2563EB]/40 text-[#93c5fd]'
            : 'bg-wpp-600/20 border-wpp-500/35 text-wpp-300')));
    return `<div class="w-10 h-10 rounded-full ${tone} border flex items-center justify-center text-sm font-semibold shrink-0">${this._escapeHtml((display.title || 'C').charAt(0).toUpperCase())}</div>`;
  },

  _buildToastInnerHtml(payload, count) {
    const esc = (s) => this._escapeHtml(s);
    const display = this._getDisplay(payload);
    const ch = (payload && ['instagram', 'facebook', 'olx'].includes(payload.channel))
      ? payload.channel
      : (display.channel || 'whatsapp');
    const avatarHtml = this._renderAvatar(payload, display);
    const preview = (payload && payload.preview) ? String(payload.preview) : this._formatarPrevia(payload);
    const badgeHtml = ch === 'instagram'
      ? '<span class="badge-instagram ml-1">Instagram</span>'
      : (ch === 'facebook'
        ? '<span class="badge-facebook ml-1">Facebook</span>'
        : (ch === 'olx'
          ? '<span class="badge-olx ml-1">OLX</span>'
          : (display.isGroup
            ? '<span class="badge-group ml-1">Grupo</span>'
            : (display.isBusiness ? '<span class="badge-business ml-1">Business</span>' : ''))));
    const countHtml = count > 1
      ? `<span class="tech-spec text-[10px] px-1.5 py-0.5 rounded-full bg-[#7138C8]/25 border border-[#7138C8]/45 text-[#d4bbfc] shrink-0">+${count}</span>`
      : '';
    const hora = payload && payload.message && payload.message.criado_em
      ? new Date(payload.message.criado_em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
      : 'agora';

    return `
      <div class="flex items-start gap-3">
        ${avatarHtml}
        <div class="flex-1 min-w-0">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center min-w-0 gap-1">
              <span class="subtitle-jc text-[13px] text-[#F5F5F7] truncate">${esc(display.title)}</span>
              ${badgeHtml}
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              ${countHtml}
              <span class="tech-spec text-[10px] text-[#7c8394]">${esc(hora)}</span>
              <button type="button" class="jc-toast-close p-0.5 rounded-md text-[#7c8394] hover:text-white hover:bg-white/[0.08] transition" title="Dispensar" aria-label="Dispensar notificação">
                <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
              </button>
            </div>
          </div>
          <p class="jc-toast-preview text-xs text-[#b4b9c5] mt-1 leading-relaxed">${esc(preview)}</p>
        </div>
      </div>
      <div class="jc-toast-progress-track"><div class="jc-toast-progress"></div></div>
    `;
  },

  receber(payload) {
    if (!payload || payload.conversationId == null || payload.conversationId === '') return false;
    const convKey = String(payload.conversationId);
    const isGroup = Boolean(payload.is_group);

    if (isGroup && !this._prefs.notifyGroups) return false;
    if (this._estaVisualizandoConversa(convKey)) return false;

    const prevCount = Number(this._naoLidasCounts.get(convKey) || 0);
    const backendCount = Number(payload.unread_count);
    const nextCount = Number.isFinite(backendCount) && backendCount > 0
      ? Math.max(prevCount + 1, Math.floor(backendCount))
      : (prevCount + 1);
    this._naoLidasCounts.set(convKey, nextCount);
    this._naoLidas.add(convKey);
    this._atualizarBadge();
    this._enqueueToast(payload, { isTest: false });
    if (this._prefs.soundEnabled) {
      this.tocarSom();
    }
    return true;
  },

  receberAlertaSla(payload) {
    if (!payload || !payload.conversationId) return false;
    const isCritical = payload.severity === 'critical';
    const min = Number(payload.waitingMinutes) || 1;
    const nome = payload.contactName || 'Cliente';
    const prefix = isCritical ? '🚨 URGENTE' : '⏰ Em espera';
    this.exibirToast({
      conversationId: String(payload.conversationId),
      contato_nome: `${prefix} · ${nome}`,
      channel: payload.channel || 'whatsapp',
      preview: `Aguardando atendimento há ${min} min — Toque para assumir agora!`,
    }, { durationMs: isCritical ? 9000 : 7000 });
    if (this._prefs.soundEnabled) {
      this.tocarSom();
    }
    return true;
  },

  _enqueueToast(payload, opts = {}) {
    if (!payload || payload.conversationId == null) return null;
    const convKey = String(payload.conversationId);

    // Se já há um toast visível (não saindo) para esta conversa, atualiza na hora
    const existing = this._toasts.get(convKey);
    if (existing && !existing.leaving) {
      return this.exibirToast(payload, opts);
    }

    // Se já está aguardando na fila sequencial, apenas atualiza payload e incrementa contador
    const queued = this._queuedToasts.get(convKey);
    if (queued) {
      queued.payload = payload;
      queued.count += 1;
      return null;
    }

    const now = Date.now();
    const delay = Math.max(0, this._nextRevealAt - now);
    this._nextRevealAt = now + delay + this.STAGGER_MS;

    if (delay <= 0) {
      return this.exibirToast(payload, opts);
    }

    const item = { payload, opts, count: 1, timer: null };
    item.timer = setTimeout(() => {
      this._queuedToasts.delete(convKey);
      this.exibirToast(item.payload, { ...item.opts, initialCount: item.count });
    }, delay);
    this._queuedToasts.set(convKey, item);
    return null;
  },

  exibirToast(payload, opts = {}) {
    const container = document.getElementById('toastNotificacoes');
    if (!container || !payload || payload.conversationId == null) return null;

    const convKey = String(payload.conversationId);
    const isGroup = Boolean(payload.is_group);
    const isTest = Boolean(opts.isTest);
    const duration = Number(opts.durationMs) > 0 ? Number(opts.durationMs) : this.DURATION_MS;

    const existing = this._toasts.get(convKey);
    if (existing && !existing.leaving) {
      const isPaused = Boolean(existing.el.classList && existing.el.classList.contains('jc-toast-paused'));
      existing.count += 1;
      existing.payload = payload;
      existing.el.innerHTML = this._buildToastInnerHtml(payload, existing.count);
      this._bindCloseBtn(existing.el, convKey);
      if (!isPaused && typeof container.prepend === 'function') {
        container.prepend(existing.el);
      }
      // Move para o fim do Map para manter ordem do mais antigo -> mais novo
      this._toasts.delete(convKey);
      this._toasts.set(convKey, existing);
      if (existing.el.classList) {
        existing.el.classList.remove('jc-toast-pulse');
        existing.el.classList.add('jc-toast-pulse');
      }
      if (isPaused) {
        existing.remainingMs = duration;
        existing.startedAt = Date.now();
      } else {
        this._scheduleDismiss(existing, duration);
      }
      return existing.el;
    }
    if (existing && existing.leaving) {
      this._toasts.delete(convKey);
    }

    // Garante limite máximo de cards ativos (no mobile limita a 2 banners slim para não poluir a tela)
    const isMobileBody = Boolean(typeof document !== 'undefined' && document.body && document.body.classList && document.body.classList.contains('mobile-body'));
    const maxVisible = isMobileBody ? Math.min(2, this.MAX_VISIBLE) : this.MAX_VISIBLE;
    const activeEntries = Array.from(this._toasts.values()).filter((e) => !e.leaving);
    while (activeEntries.length >= maxVisible) {
      const oldest = activeEntries.shift();
      if (oldest) this.dispensar(oldest.key);
    }

    const ch = (payload && ['instagram', 'facebook', 'olx'].includes(payload.channel)) ? payload.channel : 'whatsapp';
    const chClassMap = { instagram: 'jc-toast-instagram ', facebook: 'jc-toast-facebook ', olx: 'jc-toast-olx ' };
    const chClass = chClassMap[ch] || '';
    const card = document.createElement('div');
    card.className = `jc-toast ${chClass}${isGroup ? 'jc-toast-group ' : ''}jc-toast-enter`;
    if (card.classList) {
      card.classList.add('jc-toast', 'jc-toast-enter');
      if (isGroup) card.classList.add('jc-toast-group');
    }
    card.setAttribute('role', 'status');
    card.setAttribute('data-toast-conv-id', convKey);
    if (card.style && typeof card.style.setProperty === 'function') {
      card.style.setProperty('--toast-duration', `${duration}ms`);
    }
    const initialCount = Math.max(1, Math.floor(Number(opts.initialCount) || 1));
    card.innerHTML = this._buildToastInnerHtml(payload, initialCount);

    const entry = {
      key: convKey,
      el: card,
      payload,
      count: initialCount,
      isTest,
      leaving: false,
      timer: null,
      remainingMs: duration,
      startedAt: Date.now(),
    };

    if (typeof card.addEventListener === 'function') {
      card.addEventListener('click', () => {
        if (entry.leaving) return;
        if (entry.isTest) {
          this.dispensar(convKey);
        } else {
          this.abrirConversa(convKey);
        }
      });
      card.addEventListener('mouseenter', () => {
        if (entry.leaving) return;
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        const elapsed = Math.max(0, Date.now() - entry.startedAt);
        entry.remainingMs = Math.max(250, entry.remainingMs - elapsed);
        if (card.classList) card.classList.add('jc-toast-paused');
      });
      card.addEventListener('mouseleave', () => {
        if (entry.leaving) return;
        if (card.classList) card.classList.remove('jc-toast-paused');
        this._scheduleDismiss(entry, entry.remainingMs);
      });
    }

    this._bindCloseBtn(card, convKey);
    this._toasts.set(convKey, entry);

    if (typeof container.prepend === 'function') {
      container.prepend(card);
    } else {
      container.appendChild(card);
    }

    // Força commit do estado inicial (.jc-toast-enter) e promove em 2 frames para garantir transição lenta/suave
    void card.offsetWidth;
    const enterVisible = () => {
      if (entry.leaving || !card.classList) return;
      card.classList.remove('jc-toast-enter');
      card.classList.add('jc-toast-visible');
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(enterVisible);
        } else {
          enterVisible();
        }
      });
    } else {
      enterVisible();
    }

    this._scheduleDismiss(entry, duration);
    return card;
  },

  _bindCloseBtn(card, convKey) {
    if (!card || typeof card.querySelector !== 'function') return;
    const btn = card.querySelector('.jc-toast-close');
    if (btn && typeof btn.addEventListener === 'function') {
      btn.addEventListener('click', (ev) => {
        if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
        this.dispensar(convKey);
      });
    }
  },

  _scheduleDismiss(entry, ms) {
    if (!entry || entry.leaving) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.remainingMs = Math.max(250, Number(ms) || this.DURATION_MS);
    entry.startedAt = Date.now();
    entry.timer = setTimeout(() => {
      this.dispensar(entry.key);
    }, entry.remainingMs);
  },

  dispensar(conversationId, immediate = false) {
    const key = String(conversationId || '');
    const entry = this._toasts.get(key);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.leaving && !immediate) return;
    entry.leaving = true;

    const finalize = () => {
      if (this._toasts.get(key) === entry) {
        this._toasts.delete(key);
      }
      if (entry.el && typeof entry.el.remove === 'function') {
        entry.el.remove();
      }
    };

    if (immediate) {
      finalize();
      return;
    }

    if (entry.el && entry.el.classList) {
      entry.el.classList.remove('jc-toast-visible', 'jc-toast-enter');
      entry.el.classList.add('jc-toast-leaving');
    }
    setTimeout(finalize, 540);
  },

  async abrirConversa(conversationId) {
    if (conversationId == null || conversationId === '') return;
    const key = String(conversationId);
    this.marcarComoLida(key);
    try {
      const res = await window.api(`/api/conversations/${encodeURIComponent(key)}`);
      if (res && res.conversation && window.chat && typeof window.chat.abrir === 'function') {
        if (window.app && typeof window.app.mostrarSecao === 'function') {
          window.app.mostrarSecao('chat');
        }
        await window.chat.abrir(res.conversation);
      }
    } catch (e) {
      // Conversa pode ter sido removida ou transferida para outro setor; apenas dispensa silenciosamente
      this.dispensar(key);
    }
  },

  tocarSom(force = false) {
    if (!force && !this._prefs.soundEnabled) return false;
    const now = Date.now();
    if (!force && (now - this._lastSoundAt) < this.SOUND_THROTTLE_MS) return false;

    const Ctx = (typeof AudioContext !== 'undefined' && AudioContext)
      || (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext));
    if (typeof Ctx !== 'function') return false;

    try {
      if (!this._audioCtx) {
        this._audioCtx = new Ctx();
      }
      if (this._audioCtx.state === 'suspended' && typeof this._audioCtx.resume === 'function') {
        this._audioCtx.resume().catch(() => {});
      }
      const ctx = this._audioCtx;
      const t0 = Number(ctx.currentTime) || 0;

      const playTone = (freq, startOffset, dur, peakGain) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, t0 + startOffset);
        gain.gain.setValueAtTime(0.0001, t0 + startOffset);
        gain.gain.linearRampToValueAtTime(peakGain, t0 + startOffset + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + startOffset + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0 + startOffset);
        osc.stop(t0 + startOffset + dur + 0.01);
      };

      playTone(587.33, 0, 0.11, 0.065);
      playTone(880.0, 0.075, 0.16, 0.055);
      this._lastSoundAt = now;
      return true;
    } catch (e) {
      return false;
    }
  },

  testar() {
    this._testSeq += 1;
    this.fecharPopover();
    this._enqueueToast({
      conversationId: `__teste_${this._testSeq}`,
      is_group: false,
      contact: {
        id: null,
        nome: 'Central JC Informática',
        telefone: '',
        is_business: true,
      },
      message: {
        type: 'text',
        content: 'Prévia da notificação dark com efeito de desfoque e transição suave.',
        criado_em: Date.now(),
      },
    }, { isTest: true });
    if (this._prefs.soundEnabled) {
      this.tocarSom(true);
    }
  },
};
