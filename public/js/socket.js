/**
 * socket.js — Conexão Socket.IO autenticada (variável global window.socketIO).
 * Usa cookie httpOnly wpp_session e envia idToken Firebase opcional quando disponível.
 */

window.socketIO = {
  io: null,
  _connecting: null,
  _activeConversationId: null,
  _hasConnectedOnce: false,
  listeners: {},
  conectar() {
    if (this.io) return this.io;
    if (this._connecting) return this._connecting;

    const initSocket = (token) => {
      if (this.io) return this.io;
      const opts = token ? { auth: { token } } : {};
      this.io = io(opts);
      this.io.on('connect', () => {
        const isReconnect = this._hasConnectedOnce;
        this._hasConnectedOnce = true;
        console.log(isReconnect ? '[socket.io] reconectado' : '[socket.io] conectado');
        if (this._activeConversationId != null && this._activeConversationId !== '') {
          this.io.emit('join:conversation', this._activeConversationId);
        }
        this.dispatch('socket:connected', { isReconnect });
      });
      this.io.on('disconnect', () => console.log('[socket.io] desconectado'));
      this.io.on('erro', (payload) => { console.warn('[socket.io] erro', payload); this.dispatch('erro', payload); });
      ['wa:status','ig:status','fb:status','olx:status','message:new','message:sent','message:status','notification:message','conversation:new','conversation:assigned','conversation:status_changed','conversation:updated','conversation:read','conversation:deleted','contact:updated','group:updated','ai:auto_preview','system:update_status','sla:waiting_alert','reputation:updated','joined'].forEach((ev) => {
        this.io.on(ev, (payload) => this.dispatch(ev, payload));
      });
      return this.io;
    };

    const fallbackToken = this.getCookie('wpp_session');
    const hasFirebaseGetToken = window.firebaseClient && typeof window.firebaseClient.getIdToken === 'function';
    if (!hasFirebaseGetToken) {
      return initSocket(fallbackToken);
    }

    let tokenPromise;
    try {
      tokenPromise = Promise.resolve(window.firebaseClient.getIdToken());
    } catch (e) {
      tokenPromise = Promise.resolve(null);
    }

    this._connecting = tokenPromise
      .catch(() => null)
      .then((idToken) => initSocket(idToken || fallbackToken))
      .finally(() => {
        this._connecting = null;
      });
    return this._connecting;
  },
  getCookie(name) {
    const v = document.cookie.match('(^|;) ?' + name + '=([^;]*)(;|$)');
    return v ? v[2] : null;
  },
  on(ev, cb) {
    if (!this.listeners[ev]) this.listeners[ev] = [];
    this.listeners[ev].push(cb);
    return () => { this.listeners[ev] = this.listeners[ev].filter((c) => c !== cb); };
  },
  dispatch(ev, payload) {
    (this.listeners[ev] || []).forEach((cb) => { try { cb(payload); } catch (e) { console.error('socket listener', e); } });
  },
  joinConversation(conversationId) {
    if (conversationId === null || conversationId === undefined || conversationId === '') return;
    const convId = String(conversationId);
    this._activeConversationId = convId;
    if (this.io && this.io.connected) {
      this.io.emit('join:conversation', convId);
    }
  },
  leaveConversation(conversationId) {
    const convId = conversationId !== undefined && conversationId !== null ? String(conversationId) : this._activeConversationId;
    if (convId && this._activeConversationId === convId) {
      this._activeConversationId = null;
    }
    if (this.io && this.io.connected && convId) {
      this.io.emit('leave:conversation', convId);
    }
  },
  sendPresence(conversationId, state) {
    if (conversationId === null || conversationId === undefined || conversationId === '') return;
    if (!this.io || !this.io.connected) return;
    this.io.emit('chat:presence', {
      conversationId: String(conversationId),
      state: String(state || 'paused'),
    });
  },
};
