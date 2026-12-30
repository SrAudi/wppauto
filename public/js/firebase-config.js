/**
 * firebase-config.js — Assistente "Anexar Meu Firebase" (BYO Firebase)
 * e medidor de economia de leituras do Cloud Firestore (Admin).
 */

window.firebaseConfigUI = {
  _status: null,
  _uploadedJson: '',

  _setMsg(text, isErr = false) {
    const el = document.getElementById('fbCfgMsg');
    if (!el) return;
    el.textContent = text || '';
    el.className = isErr ? 'text-xs text-red-400 mt-2' : 'text-xs text-emerald-400 mt-2';
  },

  async carregar() {
    try {
      const res = await window.api('/api/system/firebase/status');
      this._status = res || null;
      this._render(res);
    } catch (e) {
      this._setMsg((e && e.data && e.data.message) || e.message || 'Erro ao carregar status do Firebase.', true);
    }
  },

  _render(data) {
    if (!data) return;
    const fb = data.firebase || {};
    const q = data.quota_stats || {};
    const connected = Boolean(fb.admin_configured);

    const hero = document.getElementById('fbHeroCard');
    const orb = document.getElementById('fbHeroOrb');
    const title = document.getElementById('fbHeroTitle');
    const sub = document.getElementById('fbHeroSubtitle');
    const pill = document.getElementById('fbHeroPill');
    const btnDisc = document.getElementById('btnFbDisconnect');

    if (hero) hero.classList.toggle('is-active', connected);
    if (orb) orb.className = connected ? 'upd-orb is-ok' : 'upd-orb is-available';
    if (title) title.textContent = connected ? `Projeto: ${fb.project_id || 'Firebase'}` : 'Nenhum Firebase anexado';
    if (sub) {
      sub.textContent = connected
        ? `Conta de serviço: ${fb.client_email || 'configurada'} · SDK Web: ${fb.web_configured ? 'Configurado' : 'Pendente'}`
        : 'Anexe abaixo o seu próprio projeto Firebase (Gratuito Spark) para salvar conversas e usuários.';
    }
    if (pill) {
      pill.textContent = connected ? 'Conectado' : 'Modo Local';
      pill.className = connected
        ? 'px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/35'
        : 'px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/15 text-amber-300 border border-amber-500/35';
    }
    if (btnDisc) btnDisc.classList.toggle('hidden', !connected && !fb.web_configured);

    // Preenche campos Web atuais
    const web = fb.web_config || {};
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
    setVal('fbWebApiKey', web.apiKey);
    setVal('fbWebAuthDomain', web.authDomain);
    setVal('fbWebProjectId', web.projectId);
    setVal('fbWebStorageBucket', web.storageBucket);
    setVal('fbWebSenderId', web.messagingSenderId);
    setVal('fbWebAppId', web.appId);
    setVal('fbDatabaseId', fb.database_id && fb.database_id !== '(default)' ? fb.database_id : '');

    const adminCard = document.getElementById('fbCreateAdminCard');
    if (adminCard) adminCard.classList.toggle('hidden', !connected);

    // Métricas de economia de cota
    const readsEl = document.getElementById('fbQuotaReads');
    const hitsEl = document.getElementById('fbQuotaCacheHits');
    const rateEl = document.getElementById('fbQuotaHitRate');
    if (readsEl) readsEl.textContent = String(q.reads ?? 0);
    if (hitsEl) hitsEl.textContent = String(q.cacheHits ?? 0);
    if (rateEl) rateEl.textContent = `${q.cacheHitRate ?? 0}%`;
  },

  onArquivoSelecionado(input) {
    const file = input && input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '').trim();
      const ta = document.getElementById('fbServiceAccountJson');
      if (ta) ta.value = text;
      this._uploadedJson = text;
      this._setMsg(`Arquivo "${file.name}" carregado. Clique em "Testar conexão" ou "Salvar e conectar".`, false);
    };
    reader.readAsText(file);
  },

  onColarSnippetWeb() {
    const ta = document.getElementById('fbWebSnippet');
    const raw = ta ? String(ta.value || '').trim() : '';
    if (!raw) return;
    const extract = (k) => {
      const m = raw.match(new RegExp(`["']?${k}["']?\\s*:\\s*["']([^"']+)["']`));
      return m ? m[1].trim() : '';
    };
    const setIf = (id, v) => { const el = document.getElementById(id); if (el && v) el.value = v; };
    setIf('fbWebApiKey', extract('apiKey'));
    setIf('fbWebAuthDomain', extract('authDomain'));
    setIf('fbWebProjectId', extract('projectId'));
    setIf('fbWebStorageBucket', extract('storageBucket'));
    setIf('fbWebSenderId', extract('messagingSenderId'));
    setIf('fbWebAppId', extract('appId'));
  },

  _coletarPayload() {
    const getVal = (id) => { const el = document.getElementById(id); return el ? String(el.value || '').trim() : ''; };
    const saJson = getVal('fbServiceAccountJson');
    const webConfig = {
      apiKey: getVal('fbWebApiKey'),
      authDomain: getVal('fbWebAuthDomain'),
      projectId: getVal('fbWebProjectId'),
      storageBucket: getVal('fbWebStorageBucket'),
      messagingSenderId: getVal('fbWebSenderId'),
      appId: getVal('fbWebAppId'),
    };
    const hasAnyWeb = Object.values(webConfig).some(Boolean);
    const databaseId = getVal('fbDatabaseId');
    return {
      ...(saJson ? { service_account_json: saJson } : {}),
      ...(hasAnyWeb ? { web_config: webConfig } : {}),
      ...(databaseId ? { database_id: databaseId } : {}),
    };
  },

  async testarConexao() {
    this._setMsg('Testando conexão com o Cloud Firestore…', false);
    try {
      const payload = this._coletarPayload();
      const res = await window.api('/api/system/firebase/test', { method: 'POST', body: payload });
      this._setMsg((res && res.message) || 'Conexão validada!', false);
    } catch (e) {
      this._setMsg((e && e.data && e.data.message) || e.message || 'Falha ao testar conexão.', true);
    }
  },

  async salvar() {
    this._setMsg('Salvando e conectando ao seu Firebase…', false);
    try {
      const payload = this._coletarPayload();
      if (!payload.service_account_json && !payload.web_config) {
        this._setMsg('Anexe o JSON da conta de serviço ou preencha a configuração Web antes de salvar.', true);
        return;
      }
      const res = await window.api('/api/system/firebase/config', { method: 'PUT', body: payload });
      const ta = document.getElementById('fbServiceAccountJson');
      if (ta) ta.value = '';
      this._setMsg((res && res.message) || 'Firebase salvo com sucesso!', Boolean(res && res.warning));
      await this.carregar();
      if (res && res.reload_recommended && !res.warning) {
        setTimeout(() => { window.location.reload(); }, 1800);
      }
    } catch (e) {
      this._setMsg((e && e.data && e.data.message) || e.message || 'Erro ao salvar configuração.', true);
    }
  },

  async criarAdminFirebase() {
    const getVal = (id) => { const el = document.getElementById(id); return el ? String(el.value || '').trim() : ''; };
    const msgEl = document.getElementById('fbCreateAdminMsg');
    const setAdminMsg = (t, err = false) => {
      if (!msgEl) return;
      msgEl.textContent = t || '';
      msgEl.className = err ? 'text-xs text-red-400 mt-1' : 'text-xs text-emerald-400 mt-1';
    };
    const nome = getVal('fbAdminNome') || 'Administrador';
    const email = getVal('fbAdminEmail');
    const senha = getVal('fbAdminSenha');
    if (!email || !senha) {
      setAdminMsg('Informe o e-mail e uma senha com pelo menos 6 caracteres.', true);
      return;
    }
    setAdminMsg('Criando administrador no Firebase…', false);
    try {
      const res = await window.api('/api/system/firebase/create-admin', {
        method: 'POST',
        body: { nome, email, senha },
      });
      setAdminMsg((res && res.message) || 'Administrador criado!', false);
      const sEl = document.getElementById('fbAdminSenha');
      if (sEl) sEl.value = '';
    } catch (e) {
      setAdminMsg((e && e.data && e.data.message) || e.message || 'Erro ao criar administrador.', true);
    }
  },

  async desconectar() {
    if (!confirm('Desanexar o projeto Firebase atual deste servidor? Você continuará logado como admin local e poderá anexar outro projeto em seguida.')) return;
    this._setMsg('Desanexando Firebase…', false);
    try {
      const res = await window.api('/api/system/firebase/disconnect', { method: 'POST', body: {} });
      this._setMsg((res && res.message) || 'Firebase desanexado.', false);
      await this.carregar();
    } catch (e) {
      this._setMsg((e && e.data && e.data.message) || e.message || 'Erro ao desanexar Firebase.', true);
    }
  },
};
