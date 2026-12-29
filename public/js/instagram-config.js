/**
 * instagram-config.js — Gestão de conexão oficial Instagram Direct + Simulador Local (Admin).
 */

window.instagramConfig = {
  _ultimoStatus: null,

  async atualizar() {
    try {
      const data = await window.api('/api/instagram/status');
      this.atualizarStatus(data);
    } catch (e) { /* usuário sem permissão ou offline */ }
  },

  async carregar() {
    await this.atualizar();
    this._renderWebhookUrl();
    const isAdmin = Boolean(window.app && window.app.usuario && Number(window.app.usuario.cargo_nivel) >= 3);
    const adminCards = document.getElementById('igAdminCards');
    if (adminCards) adminCards.classList.toggle('hidden', !isAdmin);
  },

  _renderWebhookUrl() {
    const el = document.getElementById('igWebhookUrl');
    if (!el) return;
    const base = (this._ultimoStatus && this._ultimoStatus.public_base_url) || window.location.origin;
    el.value = `${base.replace(/\/+$/, '')}/api/webhooks/instagram`;
  },

  atualizarStatus(st) {
    if (!st) return;
    this._ultimoStatus = st;
    const status = st.status || 'desconectado';

    const pill = document.getElementById('statusIG');
    if (pill) {
      let cor = 'text-zinc-400';
      let label = 'não configurado';
      if (status === 'conectado') {
        cor = 'text-pink-400';
        label = st.ig_username ? `@${st.ig_username}` : 'conectado';
      } else if (status === 'configurado') {
        cor = 'text-amber-400';
        label = 'configurado';
      }
      pill.innerHTML = `Instagram: <span class="${cor}">${this._escape(label)}</span>`;
    }

    const dot = document.getElementById('dotIG');
    const txt = document.getElementById('textoIG');
    if (dot) {
      dot.style.background = status === 'conectado' ? '#ec4899' : status === 'configurado' ? '#f59e0b' : '#64748b';
    }
    if (txt) {
      if (status === 'conectado') {
        txt.textContent = `Conectado${st.ig_username ? ' (@' + st.ig_username + ')' : ''}`;
      } else if (status === 'configurado') {
        txt.textContent = 'Credenciais salvas — clique em Testar Conexão';
      } else {
        txt.textContent = 'Não configurado (modo simulador local disponível)';
      }
    }

    const metaInfo = document.getElementById('igMetaInfo');
    if (metaInfo) {
      const partes = [];
      if (st.token_expires_at) {
        partes.push('Token expira em: ' + new Date(st.token_expires_at).toLocaleDateString('pt-BR'));
      }
      if (st.last_webhook_at) {
        partes.push('Último webhook: ' + new Date(st.last_webhook_at).toLocaleString('pt-BR'));
      }
      if (st.last_error) {
        partes.push('Último erro: ' + st.last_error);
      }
      metaInfo.textContent = partes.join(' • ');
    }

    const userIdEl = document.getElementById('igUserIdInput');
    const usernameEl = document.getElementById('igUsernameInput');
    const publicUrlEl = document.getElementById('igPublicUrlInput');
    if (userIdEl && !userIdEl.value && st.ig_user_id) userIdEl.value = st.ig_user_id;
    if (usernameEl && !usernameEl.value && st.ig_username) usernameEl.value = st.ig_username;
    if (publicUrlEl && !publicUrlEl.value && st.public_base_url) publicUrlEl.value = st.public_base_url;

    const tokenHint = document.getElementById('igTokenHint');
    if (tokenHint) {
      tokenHint.textContent = st.has_token ? 'Token já salvo (deixe em branco para manter o atual).' : 'Cole o Long-Lived Access Token do App da Meta.';
    }
    const secretHint = document.getElementById('igSecretHint');
    if (secretHint) {
      secretHint.textContent = st.has_app_secret ? 'App Secret já salvo (deixe em branco para manter).' : 'Necessário para validar assinatura HMAC do webhook.';
    }
    const verifyHint = document.getElementById('igVerifyHint');
    if (verifyHint) {
      verifyHint.textContent = st.has_verify_token ? 'Verify Token já salvo (deixe em branco para manter).' : 'Defina uma palavra-chave igual à configurada na Meta.';
    }

    this._renderWebhookUrl();
  },

  _escape(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  },

  _setMsg(id, text, isError = false) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'text-xs mt-2 ' + (isError ? 'text-red-400' : 'text-emerald-400');
  },

  copiarWebhook() {
    const el = document.getElementById('igWebhookUrl');
    if (!el || !el.value) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(el.value).then(() => {
        this._setMsg('igConfigMsg', 'URL do webhook copiada!');
      }).catch(() => {});
    }
  },

  async salvarConfig() {
    this._setMsg('igConfigMsg', '');
    try {
      const payload = {
        enabled: true,
        ig_user_id: (document.getElementById('igUserIdInput') || {}).value || '',
        ig_username: (document.getElementById('igUsernameInput') || {}).value || '',
        public_base_url: (document.getElementById('igPublicUrlInput') || {}).value || '',
      };
      const token = ((document.getElementById('igAccessTokenInput') || {}).value || '').trim();
      const secret = ((document.getElementById('igAppSecretInput') || {}).value || '').trim();
      const verify = ((document.getElementById('igVerifyTokenInput') || {}).value || '').trim();
      if (token) payload.access_token = token;
      if (secret) payload.app_secret = secret;
      if (verify) payload.verify_token = verify;

      const data = await window.api('/api/instagram/config', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      this.atualizarStatus(data);
      ['igAccessTokenInput', 'igAppSecretInput', 'igVerifyTokenInput'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      this._setMsg('igConfigMsg', 'Configurações salvas com sucesso!');
    } catch (e) {
      this._setMsg('igConfigMsg', e.message || 'Erro ao salvar configuração.', true);
    }
  },

  async testarConexao() {
    this._setMsg('igConfigMsg', 'Testando conexão com a Meta Graph API…');
    try {
      const data = await window.api('/api/instagram/test-connection', { method: 'POST' });
      this.atualizarStatus(data);
      this._setMsg('igConfigMsg', `Conectado com sucesso${data.ig_username ? ' (@' + data.ig_username + ')' : ''}!`);
    } catch (e) {
      this._setMsg('igConfigMsg', e.message || 'Falha ao validar token na Meta.', true);
    }
  },

  async desconectar() {
    if (!window.confirm('Desconectar a conta do Instagram e limpar o token salvo?')) return;
    try {
      const data = await window.api('/api/instagram/disconnect', { method: 'POST' });
      this.atualizarStatus(data);
      this._setMsg('igConfigMsg', 'Instagram desconectado.');
    } catch (e) {
      this._setMsg('igConfigMsg', e.message || 'Erro ao desconectar.', true);
    }
  },

  async simularDirect() {
    this._setMsg('igSimMsg', '');
    const username = ((document.getElementById('igSimUsername') || {}).value || '').trim();
    const nome = ((document.getElementById('igSimNome') || {}).value || '').trim();
    const texto = ((document.getElementById('igSimTexto') || {}).value || '').trim();
    if (!username || !texto) {
      this._setMsg('igSimMsg', 'Preencha o @usuário e o texto da mensagem.', true);
      return;
    }
    try {
      const res = await window.api('/api/instagram/simulate', {
        method: 'POST',
        body: JSON.stringify({ username, nome, texto, type: 'text' }),
      });
      const txtEl = document.getElementById('igSimTexto');
      if (txtEl) txtEl.value = '';
      const convId = res.conversation && res.conversation.id ? ` (conversa ${res.conversation.id})` : '';
      this._setMsg('igSimMsg', `Direct simulado enviado com sucesso${convId}! Abra "Instagram Direct" no menu para atender.`);
      if (window.instagramInbox) window.instagramInbox.atualizarContadorMenu();
    } catch (e) {
      this._setMsg('igSimMsg', e.message || 'Erro ao simular Direct.', true);
    }
  },
};
