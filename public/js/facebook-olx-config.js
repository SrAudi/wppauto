/**
 * facebook-olx-config.js — Telas de configuração oficial + Simuladores Locais (Admin)
 * para Facebook Messenger (window.facebookConfig) e OLX Chat (window.olxConfig).
 */

window.facebookConfig = {
  _ultimoStatus: null,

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

  async atualizar() {
    try {
      const data = await window.api('/api/facebook/status');
      this.atualizarStatus(data);
    } catch (e) { /* ignora */ }
  },

  async carregar() {
    await this.atualizar();
    this._renderWebhookUrl();
    const isAdmin = Boolean(window.app && window.app.usuario && Number(window.app.usuario.cargo_nivel) >= 3);
    const adminCards = document.getElementById('fbAdminCards');
    if (adminCards) adminCards.classList.toggle('hidden', !isAdmin);
  },

  _renderWebhookUrl() {
    const el = document.getElementById('fbWebhookUrl');
    if (!el) return;
    const base = (this._ultimoStatus && this._ultimoStatus.public_base_url) || window.location.origin;
    el.value = `${base.replace(/\/+$/, '')}/api/webhooks/facebook`;
  },

  atualizarStatus(st) {
    if (!st) return;
    this._ultimoStatus = st;
    const status = st.status || 'desconectado';

    const pill = document.getElementById('statusFB');
    if (pill) {
      let cor = 'text-zinc-400';
      let label = 'não configurado';
      if (status === 'conectado') {
        cor = 'text-blue-400';
        label = st.page_name || 'conectado';
      } else if (status === 'configurado') {
        cor = 'text-amber-400';
        label = 'configurado';
      }
      pill.innerHTML = `Facebook: <span class="${cor}">${this._escape(label)}</span>`;
    }

    const dot = document.getElementById('dotFB');
    const txt = document.getElementById('textoFB');
    if (dot) dot.style.background = status === 'conectado' ? '#3b82f6' : status === 'configurado' ? '#f59e0b' : '#64748b';
    if (txt) {
      txt.textContent = status === 'conectado'
        ? `Conectado${st.page_name ? ' (' + st.page_name + ')' : ''}`
        : (status === 'configurado' ? 'Credenciais salvas — clique em Testar Conexão' : 'Não configurado (simulador local disponível)');
    }

    const pageIdEl = document.getElementById('fbPageIdInput');
    const pageNameEl = document.getElementById('fbPageNameInput');
    const pubUrlEl = document.getElementById('fbPublicUrlInput');
    if (pageIdEl && !pageIdEl.value && st.page_id) pageIdEl.value = st.page_id;
    if (pageNameEl && !pageNameEl.value && st.page_name) pageNameEl.value = st.page_name;
    if (pubUrlEl && !pubUrlEl.value && st.public_base_url) pubUrlEl.value = st.public_base_url;
    this._renderWebhookUrl();
  },

  copiarWebhook() {
    const el = document.getElementById('fbWebhookUrl');
    if (el && el.value && navigator.clipboard) {
      navigator.clipboard.writeText(el.value).then(() => this._setMsg('fbConfigMsg', 'URL do webhook copiada!')).catch(() => {});
    }
  },

  async salvarConfig() {
    this._setMsg('fbConfigMsg', '');
    try {
      const payload = {
        enabled: true,
        page_id: (document.getElementById('fbPageIdInput') || {}).value || '',
        page_name: (document.getElementById('fbPageNameInput') || {}).value || '',
        public_base_url: (document.getElementById('fbPublicUrlInput') || {}).value || '',
      };
      const token = ((document.getElementById('fbAccessTokenInput') || {}).value || '').trim();
      const secret = ((document.getElementById('fbAppSecretInput') || {}).value || '').trim();
      const verify = ((document.getElementById('fbVerifyTokenInput') || {}).value || '').trim();
      if (token) payload.page_access_token = token;
      if (secret) payload.app_secret = secret;
      if (verify) payload.verify_token = verify;

      const data = await window.api('/api/facebook/config', { method: 'PUT', body: JSON.stringify(payload) });
      this.atualizarStatus(data);
      ['fbAccessTokenInput', 'fbAppSecretInput', 'fbVerifyTokenInput'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      this._setMsg('fbConfigMsg', 'Configurações do Facebook salvas!');
    } catch (e) {
      this._setMsg('fbConfigMsg', e.message || 'Erro ao salvar configuração.', true);
    }
  },

  async testarConexao() {
    this._setMsg('fbConfigMsg', 'Testando conexão com o Facebook…');
    try {
      const data = await window.api('/api/facebook/test-connection', { method: 'POST' });
      this.atualizarStatus(data);
      this._setMsg('fbConfigMsg', `Conectado com sucesso${data.page_name ? ' (' + data.page_name + ')' : ''}!`);
    } catch (e) {
      this._setMsg('fbConfigMsg', e.message || 'Falha ao validar token da Página.', true);
    }
  },

  async desconectar() {
    if (!window.confirm('Desconectar a Página do Facebook e limpar o token?')) return;
    try {
      const data = await window.api('/api/facebook/disconnect', { method: 'POST' });
      this.atualizarStatus(data);
      this._setMsg('fbConfigMsg', 'Facebook desconectado.');
    } catch (e) {
      this._setMsg('fbConfigMsg', e.message || 'Erro ao desconectar.', true);
    }
  },

  async simularMensagem() {
    this._setMsg('fbSimMsg', '');
    const nome = ((document.getElementById('fbSimNome') || {}).value || '').trim();
    const texto = ((document.getElementById('fbSimTexto') || {}).value || '').trim();
    if (!nome || !texto) {
      this._setMsg('fbSimMsg', 'Preencha o nome do cliente e a mensagem.', true);
      return;
    }
    try {
      await window.api('/api/facebook/simulate', { method: 'POST', body: JSON.stringify({ nome, texto }) });
      const txtEl = document.getElementById('fbSimTexto');
      if (txtEl) txtEl.value = '';
      this._setMsg('fbSimMsg', 'Mensagem simulada enviada! Abra "Facebook Messenger" no menu para atender.');
      if (window.facebookInbox) window.facebookInbox.atualizarContadorMenu();
    } catch (e) {
      this._setMsg('fbSimMsg', e.message || 'Erro ao simular mensagem.', true);
    }
  },
};

window.olxConfig = {
  _ultimoStatus: null,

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

  async atualizar() {
    try {
      const data = await window.api('/api/olx/status');
      this.atualizarStatus(data);
    } catch (e) { /* ignora */ }
  },

  async carregar() {
    await this.atualizar();
    this._renderWebhookUrl();
    const isAdmin = Boolean(window.app && window.app.usuario && Number(window.app.usuario.cargo_nivel) >= 3);
    const adminCards = document.getElementById('olxAdminCards');
    if (adminCards) adminCards.classList.toggle('hidden', !isAdmin);
  },

  _renderWebhookUrl() {
    const el = document.getElementById('olxWebhookUrl');
    if (!el) return;
    const base = (this._ultimoStatus && this._ultimoStatus.public_base_url) || window.location.origin;
    el.value = `${base.replace(/\/+$/, '')}/api/webhooks/olx`;
  },

  atualizarStatus(st) {
    if (!st) return;
    this._ultimoStatus = st;
    const status = st.status || 'desconectado';

    const pill = document.getElementById('statusOLX');
    if (pill) {
      let cor = 'text-zinc-400';
      let label = 'não configurado';
      if (status === 'conectado') {
        cor = 'text-orange-400';
        label = 'conectado';
      } else if (status === 'configurado') {
        cor = 'text-amber-400';
        label = 'configurado';
      }
      pill.innerHTML = `OLX: <span class="${cor}">${this._escape(label)}</span>`;
    }

    const dot = document.getElementById('dotOLX');
    const txt = document.getElementById('textoOLX');
    if (dot) dot.style.background = status === 'conectado' ? '#f97316' : status === 'configurado' ? '#f59e0b' : '#64748b';
    if (txt) {
      txt.textContent = status === 'conectado'
        ? 'Conectado (webhook registrado na OLX)'
        : (status === 'configurado' ? 'Credenciais salvas — clique em Registrar Webhook' : 'Não configurado (simulador local disponível)');
    }

    const clientIdEl = document.getElementById('olxClientIdInput');
    const pubUrlEl = document.getElementById('olxPublicUrlInput');
    if (clientIdEl && !clientIdEl.value && st.client_id) clientIdEl.value = st.client_id;
    if (pubUrlEl && !pubUrlEl.value && st.public_base_url) pubUrlEl.value = st.public_base_url;
    this._renderWebhookUrl();
  },

  copiarWebhook() {
    const el = document.getElementById('olxWebhookUrl');
    if (el && el.value && navigator.clipboard) {
      navigator.clipboard.writeText(el.value).then(() => this._setMsg('olxConfigMsg', 'URL do webhook copiada!')).catch(() => {});
    }
  },

  async salvarConfig() {
    this._setMsg('olxConfigMsg', '');
    try {
      const payload = {
        enabled: true,
        client_id: (document.getElementById('olxClientIdInput') || {}).value || '',
        public_base_url: (document.getElementById('olxPublicUrlInput') || {}).value || '',
      };
      const token = ((document.getElementById('olxAccessTokenInput') || {}).value || '').trim();
      const secret = ((document.getElementById('olxWebhookSecretInput') || {}).value || '').trim();
      if (token) payload.access_token = token;
      if (secret) payload.webhook_secret = secret;

      const data = await window.api('/api/olx/config', { method: 'PUT', body: JSON.stringify(payload) });
      this.atualizarStatus(data);
      ['olxAccessTokenInput', 'olxWebhookSecretInput'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      this._setMsg('olxConfigMsg', 'Configurações da OLX salvas!');
    } catch (e) {
      this._setMsg('olxConfigMsg', e.message || 'Erro ao salvar configuração.', true);
    }
  },

  async registrarWebhook() {
    this._setMsg('olxConfigMsg', 'Registrando webhook na API da OLX…');
    try {
      const data = await window.api('/api/olx/register-webhook', { method: 'POST' });
      this.atualizarStatus(data);
      this._setMsg('olxConfigMsg', 'Webhook registrado com sucesso na OLX!');
    } catch (e) {
      this._setMsg('olxConfigMsg', e.message || 'Falha ao registrar webhook na OLX.', true);
    }
  },

  async desconectar() {
    if (!window.confirm('Desconectar a integração OLX e limpar o token?')) return;
    try {
      const data = await window.api('/api/olx/disconnect', { method: 'POST' });
      this.atualizarStatus(data);
      this._setMsg('olxConfigMsg', 'OLX desconectada.');
    } catch (e) {
      this._setMsg('olxConfigMsg', e.message || 'Erro ao desconectar.', true);
    }
  },

  async simularMensagem() {
    this._setMsg('olxSimMsg', '');
    const nome = ((document.getElementById('olxSimNome') || {}).value || '').trim();
    const anuncio = ((document.getElementById('olxSimAnuncio') || {}).value || '').trim();
    const texto = ((document.getElementById('olxSimTexto') || {}).value || '').trim();
    if (!nome || !texto) {
      this._setMsg('olxSimMsg', 'Preencha o nome do comprador e a mensagem.', true);
      return;
    }
    try {
      await window.api('/api/olx/simulate', { method: 'POST', body: JSON.stringify({ nome, anuncio, texto }) });
      const txtEl = document.getElementById('olxSimTexto');
      if (txtEl) txtEl.value = '';
      this._setMsg('olxSimMsg', 'Mensagem OLX simulada enviada! Abra "OLX Chat" no menu para atender.');
      if (window.olxInbox) window.olxInbox.atualizarContadorMenu();
    } catch (e) {
      this._setMsg('olxSimMsg', e.message || 'Erro ao simular mensagem OLX.', true);
    }
  },
};
