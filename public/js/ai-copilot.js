/**
 * ai-copilot.js — Gestão da aba IA Humanizada (Google Gemini Flash)
 * e painel do Copiloto Multimodal direto no Chat.
 */

window.aiCopilot = {
  _status: null,
  _config: null,
  _departamentos: [],
  _ultimoModo: 'suggest',
  _ultimoTexto: '',
  _ultimoAudio: null,
  _ultimoCopyableText: '',
  _ultimoHasCopyable: false,
  _ultimoRouting: null,
  _ultimoDelay: 3,
  _delayTimer: null,
  _delayCountdown: null,
  _delayPresenceTimer: null,
  _delayPresenceConvId: null,
  _autoPreviewTimer: null,
  _lastAutoPreviewKey: null,
  _activeAutoPreviewId: null,
  _acTimer: null,
  _acAbort: null,
  _acSeq: 0,
  _acSugestoes: [],
  _acIdx: 0,
  _acUltimoAceito: '',
  _briefingCollapsed: false,
  _briefingConvId: null,
  _ocupado: false,

  _isMobileMode() {
    return Boolean(typeof document !== 'undefined' && document.body && document.body.classList && document.body.classList.contains('mobile-body'));
  },
  _reqSeq: 0,
  _reqAbort: null,
  _statusLoading: false,

  _esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  _sanitizeClientText(str) {
    let out = String(str == null ? '' : str);
    if (!out) return '';
    out = out.replace(/(?:```(?:json)?\s*)?\[{1,2}\s*ROUTING_JSON\s*\]{1,2}[\s\S]*?\[{1,2}\s*\/\s*ROUTING_JSON\s*\]{1,2}(?:\s*```)?/gi, '');
    out = out.replace(/(?:```(?:json)?\s*)?\[{1,2}\s*ROUTING_JSON\s*\]{0,2}[\s\S]*$/gi, '');
    out = out.replace(/\[{1,2}\s*\/?\s*ROUTING_JSON\s*\]{1,2}/gi, '');
    return out.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  },

  _isAdmin() {
    return Boolean(window.app && window.app.usuario && Number(window.app.usuario.cargo_nivel) >= 3);
  },

  async carregarStatus() {
    this._statusLoading = true;
    try {
      const res = await window.api('/api/ai/status');
      this._status = (res && res.status) || null;
      this._atualizarBadgeMenu();
      return this._status;
    } catch (e) {
      this._status = null;
      return null;
    } finally {
      this._statusLoading = false;
    }
  },

  _atualizarBadgeMenu() {
    if (window.mobileUI && typeof window.mobileUI.onAiStatus === 'function') {
      window.mobileUI.onAiStatus(this._status);
    }
    const badge = document.getElementById('badgeMenuIA');
    if (!badge) return;
    if (this._status && this._status.enabled && this._status.configured) {
      badge.textContent = 'Ativo';
      badge.className = 'badge-ia-gemini active shrink-0';
    } else {
      badge.textContent = 'Gemini';
      badge.className = 'badge-ia-gemini shrink-0';
    }
  },

  // ========== ABA IA HUMANIZADA (ADMIN) ==========
  async carregar() {
    const adminWrap = document.getElementById('iaAdminWrap');
    const agentWrap = document.getElementById('iaAgentInfoWrap');
    const isAdmin = this._isAdmin();

    if (adminWrap) adminWrap.classList.toggle('hidden', !isAdmin);
    if (agentWrap) agentWrap.classList.toggle('hidden', isAdmin);

    if (!isAdmin) {
      await this.carregarStatus();
      this._renderResumoAtendente();
      return;
    }

    try {
      const [cfgRes, deptRes] = await Promise.all([
        window.api('/api/ai/config'),
        window.api('/api/departments').catch(() => ({ departments: [] })),
      ]);
      this._config = (cfgRes && cfgRes.config) || {};
      this._departamentos = (deptRes && deptRes.departments) || [];
      this._preencherFormulario(this._config);
      await this.carregarStatus();
    } catch (e) {
      this._setMsg('iaConfigMsg', 'Erro ao carregar configuração: ' + (e.message || 'falha desconhecida'), true);
    }
  },

  _renderResumoAtendente() {
    const el = document.getElementById('iaAgentStatusText');
    if (!el) return;
    if (this._status && this._status.enabled && this._status.configured) {
      el.innerHTML = `<span class="text-emerald-400 font-medium">Copiloto ativo</span> (${this._esc(this._status.model)}). Clique no ícone <strong>✨</strong> no compositor de qualquer chat liberado para sugerir respostas, humanizar rascunhos ou resumir conversas.`;
    } else {
      el.innerHTML = '<span class="text-amber-300 font-medium">Copiloto aguardando ativação.</span> Peça a um administrador para configurar a chave do Google Gemini Flash nesta aba.';
    }
  },

  _preencherFormulario(cfg) {
    const setChecked = (id, val) => { const el = document.getElementById(id); if (el) el.checked = Boolean(val); };
    const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val != null ? String(val) : ''; };

    setChecked('iaEnabled', cfg.enabled);
    setVal('iaApiKey', '');
    setVal('iaModel', cfg.model || 'gemini-3.5-flash-lite');
    setVal('iaCompanyName', cfg.company_name || '');
    setVal('iaTone', cfg.tone || 'acolhedor');
    setChecked('iaIncludeMedia', cfg.include_media !== false);
    setChecked('iaAllowGroups', Boolean(cfg.allow_groups));
    setVal('iaMaxHistory', cfg.max_history_messages || 15);
    setVal('iaCustomInstructions', cfg.custom_instructions || '');
    setVal('iaKnowledgeBase', cfg.knowledge_base || '');
    setChecked('iaRoutingEnabled', cfg.routing_enabled !== false);
    setVal('iaSendDelay', cfg.delay_geral_max_segundos !== undefined
      ? cfg.delay_geral_max_segundos
      : (cfg.send_delay_seconds !== undefined ? cfg.send_delay_seconds : 5));
    setVal('iaHandoffKeywords', cfg.handoff_keywords || '');
    setVal('iaHandoffMessage', cfg.handoff_message || 'Vou encaminhar seu atendimento agora para o setor {{departamento}}. Um atendente humano já vai continuar por aqui!');
    setVal('iaOrchestrationMode', cfg.orchestration_mode || 'rules_only');
    setVal('iaMaxAutoReplies', cfg.max_auto_replies_per_conversation !== undefined ? cfg.max_auto_replies_per_conversation : 6);
    setVal('iaMaxOutputTokens', cfg.max_output_tokens || 600);
    setChecked('iaAutocompleteEnabled', cfg.autocomplete_enabled !== false);
    setVal('iaAutoInactivityMinutes', cfg.auto_reply_inactivity_minutes !== undefined ? cfg.auto_reply_inactivity_minutes : 5);
    setVal('iaAutoInactivityAction', cfg.auto_reply_inactivity_action || 'pending');
    setVal('iaAutoFarewellMessage', cfg.auto_reply_farewell_message !== undefined
      ? cfg.auto_reply_farewell_message
      : 'Olá {{nome}}! Como não recebemos resposta nos últimos minutos, estou encerrando o atendimento automático por aqui. Se precisar de algo mais, é só enviar uma nova mensagem!');
    setChecked('iaTtsEnabled', Boolean(cfg.tts_enabled));
    setVal('iaTtsVoice', cfg.tts_voice || 'Aoede');
    setVal('iaTtsStyle', cfg.tts_style || cfg.tone || 'acolhedor');
    setVal('iaTtsAutoMode', cfg.tts_auto_mode || 'off');
    setChecked('iaTtsHybridCopyable', cfg.tts_hybrid_copyable !== false);
    setVal('iaTtsMaxChars', cfg.tts_max_chars || 450);
    setVal('iaTtsModel', cfg.tts_model || 'gemini-3.8-flash-lite-tts');

    const keyStatus = document.getElementById('iaKeyStatus');
    const btnClearKey = document.getElementById('btnIaClearKey');
    const btnUseEnvKey = document.getElementById('btnIaUseEnvKey');
    if (keyStatus) {
      if (cfg.has_api_key && cfg.api_key_source === 'env') {
        keyStatus.textContent = `Chave ativa via variável de ambiente (.env): ${cfg.api_key_masked} (informe outra apenas se quiser sobrescrever)`;
      } else if (cfg.has_api_key && cfg.env_api_key_available) {
        keyStatus.textContent = `Chave salva no painel: ${cfg.api_key_masked} (sobrescreve o .env — deixe em branco para manter)`;
      } else if (cfg.has_api_key) {
        keyStatus.textContent = `Chave salva: ${cfg.api_key_masked} (deixe em branco para manter)`;
      } else if (cfg.env_api_key_available) {
        keyStatus.textContent = 'Chave do .env (GEMINI_API_KEY) desativada manualmente. Clique em "Usar .env" para reativar ou informe outra chave acima.';
      } else {
        keyStatus.textContent = 'Nenhuma chave configurada ainda (defina GEMINI_API_KEY no .env ou informe acima).';
      }
      keyStatus.className = cfg.has_api_key ? 'text-[11px] text-emerald-400' : 'text-[11px] text-amber-300';
    }
    if (btnClearKey) btnClearKey.classList.toggle('hidden', !cfg.has_api_key);
    if (btnUseEnvKey) {
      const canUseEnv = Boolean(cfg.env_api_key_available) && cfg.api_key_source !== 'env';
      btnUseEnvKey.classList.toggle('hidden', !canUseEnv);
      btnUseEnvKey.textContent = cfg.has_api_key ? 'Voltar p/ .env' : 'Usar .env';
    }

    const enabledChannels = Array.isArray(cfg.enabled_channels) ? cfg.enabled_channels : ['whatsapp', 'instagram', 'facebook', 'olx'];
    ['whatsapp', 'instagram', 'facebook', 'olx'].forEach((ch) => {
      setChecked(`iaCh_${ch}`, enabledChannels.includes(ch));
    });

    this._renderDepartamentosCheckboxes(Array.isArray(cfg.enabled_departments) ? cfg.enabled_departments : []);
    this._renderDepartmentRulesInputs(cfg.department_rules || {});
    this._atualizarHeroStatus(cfg);
  },

  mudarAbaAdmin(tabName) {
    const tabs = ['essencial', 'voz', 'atendimento', 'avancado'];
    const target = tabs.includes(tabName) ? tabName : 'essencial';
    tabs.forEach((t) => {
      const panel = document.getElementById(`iaTab_${t}`);
      if (panel) panel.classList.toggle('hidden', t !== target);
    });
    document.querySelectorAll('[data-ia-tab]').forEach((btn) => {
      const active = btn.getAttribute('data-ia-tab') === target;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  },

  _atualizarHeroStatus(cfg) {
    const enabledEl = document.getElementById('iaEnabled');
    const enabled = enabledEl ? Boolean(enabledEl.checked) : Boolean(cfg && cfg.enabled);
    const hasKey = cfg ? Boolean(cfg.has_api_key) : Boolean(this._config && this._config.has_api_key);
    const card = document.getElementById('iaHeroCard');
    const orb = document.getElementById('iaHeroOrb');
    const pill = document.getElementById('iaHeroStatusPill');
    if (card) card.classList.toggle('is-active', enabled && hasKey);
    if (orb) {
      orb.className = enabled && hasKey ? 'upd-orb is-ok' : (enabled ? 'upd-orb is-available' : 'upd-orb is-busy');
    }
    if (pill) {
      if (enabled && hasKey) {
        pill.textContent = 'Ativa';
        pill.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/35';
      } else if (enabled && !hasKey) {
        pill.textContent = 'Falta chave API';
        pill.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/15 text-amber-300 border border-amber-500/35';
      } else {
        pill.textContent = 'Desativada';
        pill.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-white/[0.06] text-[#9ea5b8] border border-white/[0.1]';
      }
    }
  },

  _renderDepartmentRulesInputs(rulesMap) {
    const wrap = document.getElementById('iaDeptRulesList');
    if (!wrap) return;
    if (!this._departamentos.length) {
      wrap.innerHTML = '<div class="text-xs text-[#7c8394]">Cadastre departamentos em Gestão → Departamentos para configurar o roteamento.</div>';
      return;
    }
    wrap.innerHTML = this._departamentos.map((d) => {
      const currentVal = (rulesMap && rulesMap[String(d.id)]) || '';
      const placeholder = d.descricao || `Ex.: assuntos atendidos pelo setor ${d.nome}`;
      return `
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 items-center p-2.5 rounded-lg bg-white/[0.02] border border-white/[0.06]">
          <div class="text-xs font-medium text-[#e2e8f0] truncate">${this._esc(d.nome)}</div>
          <input type="text" class="ia-dept-rule-input field text-xs sm:col-span-2" data-dept-id="${this._esc(d.id)}" value="${this._esc(currentVal)}" placeholder="${this._esc(placeholder)}">
        </div>
      `;
    }).join('');
  },

  _renderDepartamentosCheckboxes(selectedIds) {
    const wrap = document.getElementById('iaDeptCheckboxes');
    const allToggle = document.getElementById('iaAllDepts');
    if (!wrap) return;

    const useAll = !Array.isArray(selectedIds) || selectedIds.length === 0;
    if (allToggle) allToggle.checked = useAll;

    if (!this._departamentos.length) {
      wrap.innerHTML = '<span class="text-xs text-[#7c8394]">Nenhum departamento cadastrado.</span>';
      return;
    }

    wrap.innerHTML = this._departamentos.map((d) => {
      const checked = useAll || selectedIds.includes(String(d.id));
      return `
        <label class="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-white/[0.03] border border-white/[0.08] text-xs text-[#e2e8f0] cursor-pointer hover:border-[#7138C8]/50 transition">
          <input type="checkbox" class="ia-dept-cb accent-[#7138C8]" value="${this._esc(d.id)}" ${checked ? 'checked' : ''} onchange="aiCopilot.onDeptCheckboxChange()">
          <span>${this._esc(d.nome)}</span>
        </label>
      `;
    }).join('');
  },

  onToggleAllDepts(checked) {
    document.querySelectorAll('.ia-dept-cb').forEach((cb) => {
      cb.checked = Boolean(checked);
    });
  },

  onDeptCheckboxChange() {
    const allToggle = document.getElementById('iaAllDepts');
    const cbs = Array.from(document.querySelectorAll('.ia-dept-cb'));
    if (!allToggle || !cbs.length) return;
    allToggle.checked = cbs.every((cb) => cb.checked);
  },

  _coletarFormulario() {
    const getVal = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
    const getChecked = (id) => { const el = document.getElementById(id); return Boolean(el && el.checked); };

    const enabledChannels = ['whatsapp', 'instagram', 'facebook', 'olx'].filter((ch) => getChecked(`iaCh_${ch}`));
    const allDepts = getChecked('iaAllDepts');
    const selectedDepts = allDepts
      ? []
      : Array.from(document.querySelectorAll('.ia-dept-cb:checked')).map((cb) => cb.value);

    const deptRules = {};
    document.querySelectorAll('.ia-dept-rule-input').forEach((inp) => {
      const dId = inp.getAttribute('data-dept-id');
      const val = String(inp.value || '').trim();
      if (dId && val) deptRules[dId] = val;
    });

    const rawDelayStr = String(getVal('iaSendDelay') ?? '').trim();
    const rawDelay = rawDelayStr !== '' ? Number(rawDelayStr) : NaN;
    const sendDelay = Number.isFinite(rawDelay) ? Math.max(0, Math.min(120, Math.floor(rawDelay))) : 5;
    const rawMaxAutoStr = String(getVal('iaMaxAutoReplies') ?? '').trim();
    const rawMaxAuto = rawMaxAutoStr !== '' ? Number(rawMaxAutoStr) : NaN;
    const maxAutoReplies = Number.isFinite(rawMaxAuto) && rawMaxAuto >= 0
      ? Math.min(30, Math.floor(rawMaxAuto))
      : 6;
    const rawInactStr = String(getVal('iaAutoInactivityMinutes') ?? '').trim();
    const rawInact = rawInactStr !== '' ? Number(rawInactStr) : NaN;
    const inactivityMinutes = Number.isFinite(rawInact) && rawInact >= 0
      ? Math.min(1440, Math.floor(rawInact))
      : 5;

    const payload = {
      enabled: getChecked('iaEnabled'),
      model: getVal('iaModel') || 'gemini-3.5-flash-lite',
      company_name: getVal('iaCompanyName'),
      tone: getVal('iaTone') || 'acolhedor',
      include_media: getChecked('iaIncludeMedia'),
      allow_groups: getChecked('iaAllowGroups'),
      max_history_messages: Number(getVal('iaMaxHistory')) || 15,
      custom_instructions: getVal('iaCustomInstructions'),
      knowledge_base: getVal('iaKnowledgeBase'),
      enabled_channels: enabledChannels,
      enabled_departments: selectedDepts,
      routing_enabled: getChecked('iaRoutingEnabled'),
      send_delay_seconds: sendDelay,
      delay_geral_max_segundos: sendDelay,
      handoff_keywords: getVal('iaHandoffKeywords'),
      handoff_message: getVal('iaHandoffMessage'),
      department_rules: deptRules,
      orchestration_mode: getVal('iaOrchestrationMode') || 'rules_only',
      max_auto_replies_per_conversation: maxAutoReplies,
      max_output_tokens: Number(getVal('iaMaxOutputTokens')) || 600,
      autocomplete_enabled: getChecked('iaAutocompleteEnabled'),
      auto_reply_inactivity_minutes: inactivityMinutes,
      auto_reply_inactivity_action: getVal('iaAutoInactivityAction') || 'pending',
      auto_reply_farewell_message: getVal('iaAutoFarewellMessage'),
      tts_enabled: getChecked('iaTtsEnabled'),
      tts_voice: getVal('iaTtsVoice') || 'Aoede',
      tts_style: getVal('iaTtsStyle') || 'acolhedor',
      tts_auto_mode: getVal('iaTtsAutoMode') || 'off',
      tts_hybrid_copyable: getChecked('iaTtsHybridCopyable'),
      tts_max_chars: Number(getVal('iaTtsMaxChars')) || 450,
      tts_model: getVal('iaTtsModel') || 'gemini-3.8-flash-lite-tts',
    };
    const key = String(getVal('iaApiKey') || '').trim();
    if (key) payload.api_key = key;
    return payload;
  },

  _setMsg(elId, text, isErr = false) {
    const el = document.getElementById(elId);
    if (!el) return;
    el.textContent = text || '';
    el.className = isErr ? 'text-xs text-red-400' : 'text-xs text-emerald-400';
  },

  async salvarConfig() {
    this._setMsg('iaConfigMsg', 'Salvando configurações…', false);
    try {
      const payload = this._coletarFormulario();
      const res = await window.api('/api/ai/config', { method: 'PUT', body: payload });
      this._config = (res && res.config) || {};
      this._preencherFormulario(this._config);
      if (window.automacoes && window.automacoes._settings && this._config.delay_geral_max_segundos !== undefined) {
        window.automacoes._settings.delay_geral_max_segundos = this._config.delay_geral_max_segundos;
        if (typeof window.automacoes.renderConfiguracoes === 'function') window.automacoes.renderConfiguracoes();
      }
      await this.carregarStatus();
      this._setMsg('iaConfigMsg', 'Configurações salvas com sucesso!', false);
    } catch (e) {
      this._setMsg('iaConfigMsg', (e && e.data && e.data.message) || e.message || 'Erro ao salvar', true);
    }
  },

  async limparChave() {
    if (!confirm('Remover/desativar a Gemini API Key atual? O Copiloto ficará inativo até cadastrar outra chave ou reativar a do .env.')) return;
    try {
      const res = await window.api('/api/ai/config', { method: 'PUT', body: { clear_api_key: true, enabled: false } });
      this._config = (res && res.config) || {};
      this._preencherFormulario(this._config);
      if (window.automacoes && window.automacoes._settings && this._config.delay_geral_max_segundos !== undefined) {
        window.automacoes._settings.delay_geral_max_segundos = this._config.delay_geral_max_segundos;
        if (typeof window.automacoes.renderConfiguracoes === 'function') window.automacoes.renderConfiguracoes();
      }
      await this.carregarStatus();
      this._setMsg('iaConfigMsg', 'Chave removida com sucesso.', false);
    } catch (e) {
      this._setMsg('iaConfigMsg', e.message || 'Erro ao remover chave', true);
    }
  },

  async usarChaveEnv() {
    try {
      const res = await window.api('/api/ai/config', { method: 'PUT', body: { use_env_api_key: true } });
      this._config = (res && res.config) || {};
      this._preencherFormulario(this._config);
      await this.carregarStatus();
      this._setMsg('iaConfigMsg', 'Chave da variável de ambiente (.env) ativada com sucesso.', false);
    } catch (e) {
      this._setMsg('iaConfigMsg', (e && e.data && e.data.message) || e.message || 'Erro ao ativar chave do .env', true);
    }
  },

  async testarConexao() {
    this._setMsg('iaConfigMsg', 'Testando conexão com o Google Gemini…', false);
    try {
      const payload = this._coletarFormulario();
      const res = await window.api('/api/ai/test-connection', {
        method: 'POST',
        body: { api_key: payload.api_key || '', model: payload.model },
      });
      this._setMsg('iaConfigMsg', (res && res.message) || 'Conexão validada!', false);
    } catch (e) {
      this._setMsg('iaConfigMsg', (e && e.data && e.data.message) || e.message || 'Falha na conexão', true);
    }
  },

  async testarPrompt() {
    const input = document.getElementById('iaTestInput');
    const out = document.getElementById('iaTestOutput');
    const routingEl = document.getElementById('iaTestRouting');
    const meta = document.getElementById('iaTestMeta');
    const sample = input ? String(input.value || '').trim() : '';
    if (!sample) {
      if (meta) { meta.textContent = 'Digite uma mensagem simulada de cliente acima.'; meta.className = 'text-xs text-amber-300'; }
      return;
    }
    if (out) { out.textContent = 'Gerando resposta com Gemini Flash…'; out.classList.remove('hidden'); }
    if (routingEl) { routingEl.classList.add('hidden'); routingEl.innerHTML = ''; }
    if (meta) { meta.textContent = ''; }

    try {
      const form = this._coletarFormulario();
      const res = await window.api('/api/ai/test-prompt', {
        method: 'POST',
        body: {
          sample_message: sample,
          api_key: form.api_key || '',
          model: form.model,
          company_name: form.company_name,
          tone: form.tone,
          custom_instructions: form.custom_instructions,
          knowledge_base: form.knowledge_base,
          routing_enabled: form.routing_enabled,
          department_rules: form.department_rules,
          handoff_keywords: form.handoff_keywords,
          handoff_message: form.handoff_message,
          send_delay_seconds: form.send_delay_seconds,
          max_output_tokens: form.max_output_tokens,
        },
      });
      if (out) out.textContent = this._sanitizeClientText(res.text || '');
      if (routingEl && res.routing && (res.routing.suggested_department_name || res.routing.handoff_recommended || res.routing.unable_to_answer)) {
        const parts = [];
        if (res.routing.suggested_department_name) {
          parts.push(`<strong>Departamento sugerido:</strong> ${this._esc(res.routing.suggested_department_name)}`);
        }
        if (res.routing.unable_to_answer) {
          parts.push('<span class="px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-200 border border-orange-500/40">⚠ Sem informação suficiente (Aguardando resposta)</span>');
        }
        if (res.routing.handoff_recommended) {
          parts.push('<span class="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200 border border-amber-500/35">Encaminhar para humano</span>');
        }
        if (res.routing.reason) {
          parts.push(`<span class="text-[#cbd5e1]">— ${this._esc(res.routing.reason)}</span>`);
        }
        routingEl.innerHTML = parts.join(' ');
        routingEl.classList.remove('hidden');
      }
      if (meta) {
        meta.textContent = `Modelo: ${res.model} · Tempo: ${res.latency_ms}ms · Delay anti-SPAM configurado: ${res.send_delay_seconds ?? form.send_delay_seconds}s`;
        meta.className = 'text-[11px] text-emerald-400';
      }
    } catch (e) {
      if (out) out.classList.add('hidden');
      if (meta) {
        meta.textContent = (e && e.data && e.data.message) || e.message || 'Erro ao testar';
        meta.className = 'text-xs text-red-400';
      }
    }
  },

  // ========== COPILOTO NO CHAT ==========
  cancelarEnvioDelay() {
    if (this._delayTimer) {
      clearTimeout(this._delayTimer);
      this._delayTimer = null;
    }
    if (this._delayCountdown) {
      clearInterval(this._delayCountdown);
      this._delayCountdown = null;
    }
    if (this._delayPresenceTimer) {
      clearInterval(this._delayPresenceTimer);
      this._delayPresenceTimer = null;
    }
    if (this._delayPresenceConvId) {
      const convId = this._delayPresenceConvId;
      this._delayPresenceConvId = null;
      if (window.socketIO && typeof window.socketIO.sendPresence === 'function') {
        window.socketIO.sendPresence(convId, 'paused');
      }
    }
    const bar = document.getElementById('iaChatDelayBar');
    if (bar) bar.classList.add('hidden');
  },

  limparResultadoChat() {
    this.cancelarEnvioDelay();
    if (this._reqAbort) {
      try { this._reqAbort.abort(); } catch (e) { /* ignora */ }
      this._reqAbort = null;
    }
    this._reqSeq += 1;
    this._ocupado = false;
    this._ultimoTexto = '';
    this._ultimoAudio = null;
    this._ultimoCopyableText = '';
    this._ultimoHasCopyable = false;
    this._ultimoRouting = null;
    const wrap = document.getElementById('iaChatResultWrap');
    const audioWrap = document.getElementById('iaChatAudioWrap');
    const audioPlayer = document.getElementById('iaChatAudioPlayer');
    const hybridBox = document.getElementById('iaChatHybridBox');
    const btnEnviarAudio = document.getElementById('btnIaEnviarAudio');
    const textEl = document.getElementById('iaChatResultText');
    const metaEl = document.getElementById('iaChatResultMeta');
    const btnsEl = document.getElementById('iaChatResultBtns');
    const routingBox = document.getElementById('iaChatRoutingBox');
    const routingInfo = document.getElementById('iaChatRoutingInfo');
    const routingBtns = document.getElementById('iaChatRoutingBtns');
    if (wrap) wrap.classList.add('hidden');
    if (audioWrap) audioWrap.classList.add('hidden');
    if (audioPlayer) { try { audioPlayer.pause(); } catch (e) { /* ignora */ } audioPlayer.removeAttribute('src'); }
    if (hybridBox) hybridBox.classList.add('hidden');
    if (btnEnviarAudio) btnEnviarAudio.classList.add('hidden');
    if (textEl) textEl.textContent = '';
    if (metaEl) metaEl.textContent = '';
    if (btnsEl) btnsEl.classList.add('hidden');
    if (routingBox) routingBox.classList.add('hidden');
    if (routingInfo) routingInfo.innerHTML = '';
    if (routingBtns) routingBtns.innerHTML = '';
  },

  fecharPainelChat() {
    this.cancelarEnvioDelay();
    const painel = document.getElementById('painelCopilotoIA');
    if (painel) painel.classList.add('hidden');
    if (window.mobileUI && typeof window.mobileUI.onCopilotoToggle === 'function') {
      window.mobileUI.onCopilotoToggle(false);
    }
  },

  async togglePainelChat() {
    const painel = document.getElementById('painelCopilotoIA');
    if (!painel) return;
    const abrir = painel.classList.contains('hidden');
    if (!abrir) {
      painel.classList.add('hidden');
      if (window.mobileUI && typeof window.mobileUI.onCopilotoToggle === 'function') {
        window.mobileUI.onCopilotoToggle(false);
      }
      return;
    }
    const rapido = document.getElementById('painelRapido');
    if (rapido) rapido.classList.add('hidden');
    const emoji = document.getElementById('painelEmoji');
    if (emoji) emoji.classList.add('hidden');
    const anexos = document.getElementById('menuAnexos');
    if (anexos) anexos.classList.add('hidden');

    painel.classList.remove('hidden');
    if (window.mobileUI && typeof window.mobileUI.onCopilotoToggle === 'function') {
      window.mobileUI.onCopilotoToggle(true);
    }
    await this.carregarStatus();
    this._atualizarEstadoConversaChat();
  },

  _atualizarEstadoConversaChat() {
    const conv = window.chat && window.chat.conversaAtual;
    const toggleBtn = document.getElementById('btnIaToggleConv');
    const autoBtn = document.getElementById('btnIaAutoReply');
    const autoDot = document.getElementById('dotIaAutoAtivo');
    const noticeEl = document.getElementById('iaChatNotice');
    const actionsEl = document.getElementById('iaChatActions');

    const aiDisabledConv = Boolean(conv && conv.ai_disabled);
    const aiAutoConv = Boolean(conv && conv.ai_auto_reply && !aiDisabledConv);
    const aiManualAutoConv = Boolean(aiAutoConv && conv && conv.ai_auto_reply_manual);

    if (autoDot) {
      autoDot.classList.toggle('hidden', !aiAutoConv);
    }
    const autoDotHeader = document.getElementById('dotIaAutoAtivoHeader');
    if (autoDotHeader) {
      autoDotHeader.classList.toggle('hidden', !aiAutoConv);
    }
    if (autoBtn) {
      const inactMin = this._status && this._status.auto_reply_inactivity_minutes !== undefined
        ? Number(this._status.auto_reply_inactivity_minutes)
        : 5;
      autoBtn.textContent = aiAutoConv ? '⚡ Automático: ON' : '⚡ Automático: OFF';
      autoBtn.title = aiManualAutoConv
        ? `Modo automático manual ativo: continua respondendo sem transferir o setor automaticamente, registrando os aspectos importantes no painel de Repasse, até desligar ou ${inactMin > 0 ? `${inactMin} min de inatividade` : 'desativação manual'}.`
        : 'Quando ativado manualmente, o Gemini responde automaticamente sem trocar o departamento sozinho e repassa os aspectos importantes no painel do chat, até desligar ou atingir o tempo de inatividade.';
      autoBtn.className = aiAutoConv
        ? 'text-[11px] px-2.5 py-0.5 rounded-md bg-emerald-500/20 text-emerald-300 border border-emerald-500/45 font-medium hover:bg-emerald-500/30 transition'
        : 'text-[11px] px-2.5 py-0.5 rounded-md bg-white/[0.04] text-[#9ea5b8] border border-white/[0.08] hover:text-white transition';
    }
    if (toggleBtn) {
      toggleBtn.textContent = aiDisabledConv ? 'Reativar IA neste chat' : 'Pausar IA neste chat';
      toggleBtn.className = aiDisabledConv
        ? 'text-[11px] px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 hover:bg-emerald-500/25 transition'
        : 'text-[11px] px-2 py-0.5 rounded-md bg-white/[0.04] text-[#9ea5b8] border border-white/[0.08] hover:text-white transition';
    }

    let bloqueio = null;
    if (!this._status && !this._statusLoading && !this._statusAttempted && typeof window.api === 'function') {
      this._statusAttempted = true;
      this.carregarStatus().then((st) => {
        if (st && window.chat && window.chat.conversaAtual) this._atualizarEstadoConversaChat();
      }).catch(() => {});
    }
    if (!this._status || !this._status.configured) {
      bloqueio = 'Copiloto Gemini ainda não configurado.';
    } else if (!this._status.enabled) {
      bloqueio = 'Copiloto Gemini está desativado pelo administrador.';
    } else if (aiDisabledConv) {
      bloqueio = 'Copiloto pausado para este atendimento. Clique em "Reativar IA neste chat" para usar.';
    } else if (conv) {
      const ch = conv.channel || 'whatsapp';
      if (conv.is_group && !this._status.allow_groups) {
        bloqueio = 'Copiloto desativado para grupos.';
      } else if (Array.isArray(this._status.enabled_channels) && !this._status.enabled_channels.includes(ch)) {
        bloqueio = `Copiloto desativado para o canal ${ch}.`;
      } else if (!aiManualAutoConv && Array.isArray(this._status.enabled_departments) && this._status.enabled_departments.length > 0) {
        const dId = conv.departamento_id != null ? String(conv.departamento_id) : '';
        if (!dId || !this._status.enabled_departments.includes(dId)) {
          bloqueio = 'Copiloto não habilitado para o departamento deste atendimento.';
        }
      }
    }

    if (noticeEl) {
      if (bloqueio) {
        const btnCfg = this._isAdmin()
          ? ' <button type="button" onclick="app.mostrarSecao(\'ia-humanizada\')" class="underline text-[#c4b5fd] ml-1">Configurar IA</button>'
          : '';
        noticeEl.innerHTML = `${this._esc(bloqueio)}${btnCfg}`;
        noticeEl.classList.remove('hidden');
      } else {
        noticeEl.classList.add('hidden');
        noticeEl.innerHTML = '';
      }
    }
    if (actionsEl) {
      actionsEl.classList.toggle('opacity-45', Boolean(bloqueio));
      actionsEl.classList.toggle('pointer-events-none', Boolean(bloqueio));
    }
    const isRealOlx = Boolean(
      conv
      && String(conv.channel || '').toLowerCase() === 'olx'
      && !String(conv.olx_chat_id || '').startsWith('sim_')
    );
    const ttsOn = Boolean(this._status && this._status.tts_enabled && !isRealOlx);
    const btnAud = document.getElementById('btnIaSuggestAudio');
    const btnDraftAud = document.getElementById('btnIaDraftAudio');
    if (btnAud) btnAud.classList.toggle('hidden', !ttsOn);
    if (btnDraftAud) btnDraftAud.classList.toggle('hidden', !ttsOn);
  },

  async testarVoz() {
    const btn = document.getElementById('btnIaTestVoice');
    const wrap = document.getElementById('iaTtsSampleWrap');
    const statusEl = document.getElementById('iaTtsSampleStatus');
    const player = document.getElementById('iaTtsSamplePlayer');
    const form = this._coletarFormulario();
    if (btn) btn.disabled = true;
    if (wrap) wrap.classList.remove('hidden');
    if (statusEl) {
      statusEl.textContent = `Gerando amostra com a voz ${form.tts_voice}…`;
      statusEl.className = 'text-[#c4b5fd] animate-pulse';
    }
    try {
      const res = await window.api('/api/ai/tts/preview', {
        method: 'POST',
        body: {
          tts_model: form.tts_model,
          tts_voice: form.tts_voice,
          tts_style: form.tts_style,
          company_name: form.company_name,
          ...(form.api_key ? { api_key: form.api_key } : {}),
        },
      });
      if (player && res && res.audio && res.audio.media_path) {
        player.src = res.audio.media_path;
        player.play().catch(() => {});
      }
      if (statusEl) {
        statusEl.textContent = `Voz ${res.audio.voice} · ${res.audio.audio_duration || 1}s · ${res.latency_ms || 0}ms`;
        statusEl.className = 'text-emerald-300';
      }
    } catch (e) {
      if (statusEl) {
        statusEl.textContent = (e && e.data && e.data.message) || e.message || 'Erro ao gerar amostra de voz';
        statusEl.className = 'text-red-400';
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  async executarAudioNoChat(mode = 'suggest_audio', draftOverride = null) {
    const conv = window.chat && window.chat.conversaAtual;
    if (!conv || !conv.id) return;

    const inputMsg = document.getElementById('inputMsg');
    const draft = draftOverride !== null ? String(draftOverride).trim() : (inputMsg ? String(inputMsg.value || '').trim() : '');
    if ((mode === 'draft_literal' || mode === 'draft_humanize') && !draft) {
      this._mostrarResultadoChat('', 'Digite primeiro um rascunho no campo de mensagem para eu transformar em áudio.', true);
      return;
    }

    if (this._reqAbort) {
      try { this._reqAbort.abort(); } catch (e) { /* ignora */ }
      this._reqAbort = null;
    }

    const toneSel = document.getElementById('iaChatTone');
    const style = toneSel ? toneSel.value : '';
    const targetConvId = String(conv.id);
    const reqSeq = ++this._reqSeq;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    this._reqAbort = controller;
    this._ocupado = true;
    this._ultimoModo = mode;
    this._ultimoAudio = null;
    this._ultimoCopyableText = '';
    this._ultimoHasCopyable = false;

    const audioWrap = document.getElementById('iaChatAudioWrap');
    if (audioWrap) audioWrap.classList.add('hidden');
    this._mostrarCarregandoChat(mode);

    try {
      const res = await window.api('/api/ai/audio', {
        method: 'POST',
        body: {
          conversation_id: targetConvId,
          mode,
          draft: (mode === 'draft_literal' || mode === 'draft_humanize') ? draft : '',
          style: style || undefined,
        },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (reqSeq !== this._reqSeq) return;
      if (!window.chat || String(window.chat.conversaId || '') !== targetConvId) return;

      this._ultimoTexto = this._sanitizeClientText((res && (res.transcript || res.text)) || '');
      this._ultimoAudio = (res && res.audio) || null;
      this._ultimoCopyableText = this._sanitizeClientText((res && res.copyable_text) || '');
      this._ultimoHasCopyable = Boolean(res && res.has_copyable_data && this._ultimoCopyableText);
      this._ultimoRouting = (res && res.routing) || null;
      this._ultimoDelay = (res && Number.isFinite(Number(res.delay_geral_max_segundos)))
        ? Math.max(0, Math.floor(Number(res.delay_geral_max_segundos)))
        : ((res && Number.isFinite(Number(res.send_delay_seconds))) ? Math.max(0, Math.floor(Number(res.send_delay_seconds))) : 5);

      this._mostrarResultadoAudioChat(res);
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (reqSeq !== this._reqSeq) return;
      if (!window.chat || String(window.chat.conversaId || '') !== targetConvId) return;
      const msg = (e && e.data && e.data.message) || e.message || 'Erro ao gerar áudio com Gemini';
      this._mostrarResultadoChat('', msg, true, mode);
    } finally {
      if (this._reqAbort === controller) this._reqAbort = null;
      if (reqSeq === this._reqSeq) this._ocupado = false;
    }
  },

  regerarUltimo() {
    const modo = this._ultimoModo || 'suggest';
    if (modo === 'suggest_audio' || modo === 'draft_literal' || modo === 'draft_humanize') {
      if (modo === 'draft_literal') {
        return this.regerarAudioDaTranscricao();
      }
      return this.executarAudioNoChat(modo);
    }
    return this.executarNoChat(modo);
  },

  regerarAudioDaTranscricao() {
    const ta = document.getElementById('iaChatAudioTranscript');
    const texto = ta ? String(ta.value || '').trim() : '';
    if (!texto) return;
    this.executarAudioNoChat('draft_literal', texto);
  },

  atualizarBotaoEnvioAudio() {
    const btn = document.getElementById('btnIaEnviarAudio');
    if (!btn) return;
    const hybridChk = document.getElementById('iaChatHybridInclude');
    const hybridTa = document.getElementById('iaChatHybridText');
    const includeHybrid = Boolean(this._ultimoHasCopyable && hybridChk && hybridChk.checked && hybridTa && String(hybridTa.value || '').trim());
    const d = Number(this._ultimoDelay) || 0;
    const delayLabel = d > 0 ? ` (0–${d}s)` : '';
    btn.textContent = includeHybrid
      ? `🎙️ Enviar áudio + texto copiável${delayLabel}`
      : `🎙️ Enviar áudio${delayLabel}`;
  },

  _mostrarResultadoAudioChat(res) {
    this.cancelarEnvioDelay();
    const wrap = document.getElementById('iaChatResultWrap');
    const audioWrap = document.getElementById('iaChatAudioWrap');
    const badgeEl = document.getElementById('iaChatAudioBadge');
    const player = document.getElementById('iaChatAudioPlayer');
    const transcriptTa = document.getElementById('iaChatAudioTranscript');
    const hybridBox = document.getElementById('iaChatHybridBox');
    const hybridChk = document.getElementById('iaChatHybridInclude');
    const hybridTa = document.getElementById('iaChatHybridText');
    const textEl = document.getElementById('iaChatResultText');
    const metaEl = document.getElementById('iaChatResultMeta');
    const btnsEl = document.getElementById('iaChatResultBtns');
    const btnEnviarAudio = document.getElementById('btnIaEnviarAudio');
    const btnEnviarTexto = document.getElementById('btnIaEnviarDelay');
    const btnUsar = document.getElementById('btnIaUsarCampo');
    const routingBox = document.getElementById('iaChatRoutingBox');
    const routingInfo = document.getElementById('iaChatRoutingInfo');
    const routingBtns = document.getElementById('iaChatRoutingBtns');

    const audio = (res && res.audio) || null;
    const routing = this._ultimoRouting;
    if (wrap) wrap.classList.remove('hidden');
    if (textEl) textEl.textContent = '';
    if (audioWrap) audioWrap.classList.remove('hidden');
    if (badgeEl && audio) {
      const dur = Number(audio.audio_duration) || 1;
      const mm = Math.floor(dur / 60);
      const ss = String(dur % 60).padStart(2, '0');
      badgeEl.textContent = `🎙️ Nota de voz Gemini · Voz ${audio.voice || 'Aoede'} · ${mm}:${ss}`;
    }
    if (player && audio && audio.media_path) {
      player.src = audio.media_path;
    }
    if (transcriptTa) {
      transcriptTa.value = this._ultimoTexto || '';
    }
    if (hybridBox && hybridTa) {
      if (this._ultimoHasCopyable && this._ultimoCopyableText) {
        hybridTa.value = this._ultimoCopyableText;
        if (hybridChk) hybridChk.checked = true;
        hybridBox.classList.remove('hidden');
      } else {
        hybridTa.value = '';
        hybridBox.classList.add('hidden');
      }
    }
    if (routingBox && routingInfo && routingBtns) {
      const hasDept = Boolean(routing && routing.suggested_department_id && routing.suggested_department_name);
      const hasHandoff = Boolean(routing && routing.handoff_recommended);
      const unableToAnswer = Boolean(routing && routing.unable_to_answer);
      if (this._ultimoModo === 'suggest_audio' && (hasDept || hasHandoff || unableToAnswer)) {
        const infoParts = [];
        if (hasDept) infoParts.push(`<strong>Setor sugerido:</strong> ${this._esc(routing.suggested_department_name)}`);
        if (unableToAnswer) infoParts.push('<span class="inline-block px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-200 border border-orange-500/40 text-[10px]">⚠ Sem informação suficiente na Base</span>');
        if (hasHandoff) infoParts.push('<span class="inline-block px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200 border border-amber-500/35 text-[10px]">Encaminhar para humano</span>');
        if (routing.reason) infoParts.push(`<div class="text-[#cbd5e1] mt-0.5">${this._esc(routing.reason)}</div>`);
        routingInfo.innerHTML = infoParts.join(' ');
        const btnParts = [];
        if (hasDept) {
          const d = Number(this._ultimoDelay) || 0;
          const delayLabel = d > 0 ? ` (0–${d}s)` : '';
          btnParts.push(`<button type="button" onclick="aiCopilot.enviarAudioComDelay(true)" class="btn-primary px-2.5 py-1 text-[11px]">↪ Enviar áudio + Encaminhar p/ ${this._esc(routing.suggested_department_name)}${delayLabel}</button>`);
          btnParts.push(`<button type="button" onclick="aiCopilot.encaminharSomente()" class="btn-secondary px-2.5 py-1 text-[11px]">Só encaminhar p/ ${this._esc(routing.suggested_department_name)}</button>`);
        }
        routingBtns.innerHTML = btnParts.join('');
        routingBox.classList.remove('hidden');
      } else {
        routingBox.classList.add('hidden');
        routingInfo.innerHTML = '';
        routingBtns.innerHTML = '';
      }
    }
    if (metaEl) {
      metaEl.textContent = `${res.tts_model || 'gemini-tts'} · ${res.latency_ms || 0}ms${this._ultimoHasCopyable ? ' · Modo Híbrido' : ''}`;
    }
    if (btnsEl) btnsEl.classList.remove('hidden');
    if (btnEnviarAudio) {
      btnEnviarAudio.classList.remove('hidden');
      this.atualizarBotaoEnvioAudio();
    }
    if (btnEnviarTexto) btnEnviarTexto.classList.add('hidden');
    if (btnUsar) btnUsar.classList.remove('hidden');
  },

  enviarAudioComDelay(encaminharDepois = false) {
    const conv = window.chat && window.chat.conversaAtual;
    const audio = this._ultimoAudio;
    if (!conv || !conv.id || !audio || !audio.media_path) return;
    this.cancelarEnvioDelay();

    const targetConvId = String(conv.id);
    const deptId = encaminharDepois && this._ultimoRouting ? this._ultimoRouting.suggested_department_id : null;
    const transcriptTa = document.getElementById('iaChatAudioTranscript');
    const transcript = this._sanitizeClientText(transcriptTa ? transcriptTa.value : this._ultimoTexto);
    const hybridChk = document.getElementById('iaChatHybridInclude');
    const hybridTa = document.getElementById('iaChatHybridText');
    const copyableText = (this._ultimoHasCopyable && hybridChk && hybridChk.checked && hybridTa)
      ? this._sanitizeClientText(hybridTa.value)
      : '';

    const maxDelaySec = Math.max(0, Math.min(120, Math.floor(Number(this._ultimoDelay) || 0)));
    const delayMs = maxDelaySec > 0 ? Math.round(Math.random() * maxDelaySec * 1000) : 0;

    const executarEnvio = async () => {
      this.cancelarEnvioDelay();
      if (!window.chat || String(window.chat.conversaId || '') !== targetConvId) return;
      if (window.app && window.app.secaoAtual !== 'chat') return;
      try {
        const res = await window.api('/api/messages', {
          method: 'POST',
          body: {
            conversationId: targetConvId,
            content: transcript,
            type: 'audio',
            media_path: audio.media_path,
            media_name: audio.media_name || 'audio-gemini.ogg',
            media_mime: audio.media_mime || 'audio/ogg; codecs=opus',
            ptt: true,
            audio_duration: audio.audio_duration || 1,
            audio_waveform: audio.audio_waveform || null,
          },
        });
        if (window.chat) {
          if (res && res.conversation && window.chat.conversaAtual) {
            Object.assign(window.chat.conversaAtual, res.conversation);
            if (typeof window.chat.atualizarStatusConv === 'function') window.chat.atualizarStatusConv(window.chat.conversaAtual);
            this._atualizarEstadoConversaChat();
          }
          if (typeof window.chat._marcarBotPausadoLocal === 'function') window.chat._marcarBotPausadoLocal();
          if (res && res.message && typeof window.chat.inserirMensagem === 'function') {
            window.chat.inserirMensagem(res.message);
            if (typeof window.chat._rolarFim === 'function') window.chat._rolarFim();
          }
        }
        if (copyableText) {
          const textRes = await window.api('/api/messages', {
            method: 'POST',
            body: { conversationId: targetConvId, content: copyableText },
          });
          if (window.chat && textRes && textRes.message && typeof window.chat.inserirMensagem === 'function') {
            window.chat.inserirMensagem(textRes.message);
            if (typeof window.chat._rolarFim === 'function') window.chat._rolarFim();
          }
        }
        if (deptId && window.chat && typeof window.chat.trocarDepartamento === 'function') {
          await window.chat.trocarDepartamento(deptId);
        }
        this.fecharPainelChat();
      } catch (e) {
        const msg = (e && e.data && e.data.message) || e.message || 'Erro ao enviar áudio';
        this._mostrarResultadoChat('', msg, true, this._ultimoModo);
      }
    };

    if (delayMs <= 0) {
      executarEnvio();
      return;
    }

    const bar = document.getElementById('iaChatDelayBar');
    const txt = document.getElementById('iaChatDelayText');
    const sendAt = Date.now() + delayMs;
    const updateLabel = () => {
      const leftSec = Math.max(0, Math.ceil((sendAt - Date.now()) / 1000));
      if (txt) {
        txt.textContent = copyableText
          ? `Anti-ban (0–${maxDelaySec}s): enviando áudio + texto copiável em ${leftSec}s…`
          : `Anti-ban (0–${maxDelaySec}s): enviando áudio em ${leftSec}s…`;
      }
    };
    updateLabel();
    if (bar) bar.classList.remove('hidden');

    const isWpp = !conv.channel || conv.channel === 'whatsapp';
    if (isWpp && window.socketIO && typeof window.socketIO.sendPresence === 'function') {
      this._delayPresenceConvId = targetConvId;
      window.socketIO.sendPresence(targetConvId, 'recording');
      this._delayPresenceTimer = setInterval(() => {
        if (this._delayPresenceConvId === targetConvId) {
          window.socketIO.sendPresence(targetConvId, 'recording');
        }
      }, 8000);
      if (this._delayPresenceTimer && typeof this._delayPresenceTimer.unref === 'function') {
        this._delayPresenceTimer.unref();
      }
    }

    this._delayCountdown = setInterval(updateLabel, 250);
    this._delayTimer = setTimeout(() => {
      executarEnvio();
    }, delayMs);
  },

  async alternarConversaAtual() {
    const conv = window.chat && window.chat.conversaAtual;
    if (!conv || !conv.id) return;
    try {
      const res = await window.api(`/api/ai/conversation/${encodeURIComponent(String(conv.id))}/toggle`, {
        method: 'POST',
        body: { ai_disabled: !Boolean(conv.ai_disabled) },
      });
      conv.ai_disabled = Boolean(res && res.ai_disabled);
      if (res && res.ai_auto_reply !== undefined) conv.ai_auto_reply = Boolean(res.ai_auto_reply);
      if (res && res.ai_auto_reply_manual !== undefined) conv.ai_auto_reply_manual = Boolean(res.ai_auto_reply_manual);
      if (res && res.status) conv.status = res.status;
      if (res && res.triage_source !== undefined) conv.triage_source = res.triage_source;
      if (window.chat && typeof window.chat.atualizarStatusConv === 'function') {
        window.chat.atualizarStatusConv(conv);
      }
      this._atualizarEstadoConversaChat();
    } catch (e) {
      alert((e && e.data && e.data.message) || e.message || 'Erro ao alterar IA nesta conversa');
    }
  },

  async alternarModoAutomatico() {
    const conv = window.chat && window.chat.conversaAtual;
    if (!conv || !conv.id) return;
    const proximo = !Boolean(conv.ai_auto_reply);
    try {
      const res = await window.api(`/api/ai/conversation/${encodeURIComponent(String(conv.id))}/auto-reply`, {
        method: 'POST',
        body: { ai_auto_reply: proximo },
      });
      conv.ai_auto_reply = Boolean(res && res.ai_auto_reply);
      if (res && res.ai_auto_reply_manual !== undefined) conv.ai_auto_reply_manual = Boolean(res.ai_auto_reply_manual);
      if (res && res.ai_disabled !== undefined) conv.ai_disabled = Boolean(res.ai_disabled);
      if (res && res.bot_paused !== undefined) conv.bot_paused = Boolean(res.bot_paused);
      if (res && res.assigned_user_id !== undefined) conv.assigned_user_id = res.assigned_user_id;
      if (res && res.assigned_user_nome !== undefined) conv.assigned_user_nome = res.assigned_user_nome;
      if (res && res.triage_source !== undefined) conv.triage_source = res.triage_source;
      if (res && res.status) conv.status = res.status;
      if (window.chat && typeof window.chat.atualizarStatusConv === 'function') {
        window.chat.atualizarStatusConv(conv);
      }
      this._atualizarEstadoConversaChat();
    } catch (e) {
      alert((e && e.data && e.data.message) || e.message || 'Erro ao alterar modo automático da IA');
    }
  },

  async executarNoChat(mode) {
    const conv = window.chat && window.chat.conversaAtual;
    if (!conv || !conv.id) return;

    const inputMsg = document.getElementById('inputMsg');
    const draft = inputMsg ? String(inputMsg.value || '').trim() : '';
    if (mode === 'humanize' && !draft) {
      this._mostrarResultadoChat('', 'Digite primeiro um rascunho no campo de mensagem para eu humanizar.', true);
      return;
    }

    if (this._reqAbort) {
      try { this._reqAbort.abort(); } catch (e) { /* ignora */ }
      this._reqAbort = null;
    }

    const toneSel = document.getElementById('iaChatTone');
    const tone = toneSel ? toneSel.value : '';

    const targetConvId = String(conv.id);
    const reqSeq = ++this._reqSeq;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    this._reqAbort = controller;
    this._ocupado = true;
    this._ultimoModo = mode;
    this._mostrarCarregandoChat(mode);

    try {
      const res = await window.api('/api/ai/suggest', {
        method: 'POST',
        body: {
          conversation_id: targetConvId,
          mode,
          skip_routing: mode === 'suggest_no_route',
          draft: mode === 'humanize' ? draft : '',
          tone: tone || undefined,
        },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (reqSeq !== this._reqSeq) return;
      if (!window.chat || String(window.chat.conversaId || '') !== targetConvId) return;
      this._ultimoTexto = this._sanitizeClientText((res && res.text) || '');
      this._ultimoRouting = (res && res.routing) || null;
      this._ultimoDelay = (res && Number.isFinite(Number(res.delay_geral_max_segundos)))
        ? Math.max(0, Math.floor(Number(res.delay_geral_max_segundos)))
        : ((res && Number.isFinite(Number(res.send_delay_seconds)))
          ? Math.max(0, Math.floor(Number(res.send_delay_seconds)))
          : (this._status && Number.isFinite(Number(this._status.delay_geral_max_segundos ?? this._status.send_delay_seconds))
            ? Number(this._status.delay_geral_max_segundos ?? this._status.send_delay_seconds)
            : 5));
      const mediaBadge = res && res.used_media_count > 0
        ? ` · Analisou ${res.used_media_count} mídia(s)`
        : '';
      this._mostrarResultadoChat(
        this._ultimoTexto,
        `${res.model || 'gemini-flash'} · ${res.latency_ms || 0}ms${mediaBadge}`,
        false,
        mode,
        this._ultimoRouting
      );
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (reqSeq !== this._reqSeq) return;
      if (!window.chat || String(window.chat.conversaId || '') !== targetConvId) return;
      const msg = (e && e.data && e.data.message) || e.message || 'Erro ao consultar Gemini';
      this._mostrarResultadoChat('', msg, true, mode);
    } finally {
      if (this._reqAbort === controller) {
        this._reqAbort = null;
      }
      if (reqSeq === this._reqSeq) {
        this._ocupado = false;
      }
    }
  },

  _mostrarCarregandoChat(mode) {
    const wrap = document.getElementById('iaChatResultWrap');
    const textEl = document.getElementById('iaChatResultText');
    const metaEl = document.getElementById('iaChatResultMeta');
    const btnsEl = document.getElementById('iaChatResultBtns');
    if (wrap) wrap.classList.remove('hidden');
    const label = mode === 'humanize' ? 'Humanizando seu rascunho…'
      : mode === 'summarize' ? 'Resumindo atendimento…'
        : mode === 'suggest_audio' ? '🎙️ Criando roteiro falado e gerando áudio com Gemini…'
          : (mode === 'draft_literal' || mode === 'draft_humanize') ? '🎙️ Convertendo seu texto em nota de voz com Gemini…'
            : mode === 'suggest_no_route' ? 'Gerando resposta direta (sem encaminhar)…'
              : 'Gerando sugestão humanizada…';
    if (textEl) {
      textEl.textContent = label;
      textEl.className = 'text-xs text-[#c4b5fd] animate-pulse whitespace-pre-wrap';
    }
    if (metaEl) metaEl.textContent = '';
    if (btnsEl) btnsEl.classList.add('hidden');
  },

  _mostrarResultadoChat(text, meta, isErr = false, mode = 'suggest', routing = null) {
    this.cancelarEnvioDelay();
    const wrap = document.getElementById('iaChatResultWrap');
    const audioWrap = document.getElementById('iaChatAudioWrap');
    const btnEnviarAudio = document.getElementById('btnIaEnviarAudio');
    const textEl = document.getElementById('iaChatResultText');
    const metaEl = document.getElementById('iaChatResultMeta');
    const btnsEl = document.getElementById('iaChatResultBtns');
    const btnUsar = document.getElementById('btnIaUsarCampo');
    const btnEnviar = document.getElementById('btnIaEnviarDelay');
    const routingBox = document.getElementById('iaChatRoutingBox');
    const routingInfo = document.getElementById('iaChatRoutingInfo');
    const routingBtns = document.getElementById('iaChatRoutingBtns');

    if (audioWrap) audioWrap.classList.add('hidden');
    if (btnEnviarAudio) btnEnviarAudio.classList.add('hidden');
    if (wrap) wrap.classList.remove('hidden');
    if (textEl) {
      textEl.textContent = isErr ? meta : text;
      textEl.className = isErr
        ? 'text-xs text-red-400 whitespace-pre-wrap'
        : 'text-xs text-[#F5F5F7] whitespace-pre-wrap leading-relaxed';
    }
    if (metaEl) {
      metaEl.textContent = isErr ? '' : meta;
    }
    if (btnsEl) {
      btnsEl.classList.toggle('hidden', isErr || !text);
    }
    if (btnUsar) {
      btnUsar.classList.toggle('hidden', mode === 'summarize');
    }
    const hasDept = Boolean(!isErr && routing && routing.suggested_department_id && routing.suggested_department_name);
    const hasHandoff = Boolean(!isErr && routing && routing.handoff_recommended);
    const unableToAnswer = Boolean(!isErr && routing && routing.unable_to_answer);
    const showRoutingBox = mode === 'suggest' && (hasDept || hasHandoff || unableToAnswer);

    if (btnEnviar) {
      btnEnviar.classList.toggle('hidden', mode === 'summarize');
      const d = Number(this._ultimoDelay) || 0;
      const explicitNoRoute = mode === 'suggest_no_route' || showRoutingBox;
      if (explicitNoRoute) {
        btnEnviar.textContent = d > 0 ? `Enviar sem encaminhar (0–${d}s)` : 'Enviar sem encaminhar';
      } else {
        btnEnviar.textContent = d > 0 ? `Enviar (aleatório 0–${d}s)` : 'Enviar agora';
      }
    }

    if (routingBox && routingInfo && routingBtns) {
      if (showRoutingBox) {
        const infoParts = [];
        if (hasDept) {
          infoParts.push(`<strong>Setor sugerido:</strong> ${this._esc(routing.suggested_department_name)}`);
        }
        if (unableToAnswer) {
          infoParts.push('<span class="inline-block px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-200 border border-orange-500/40 text-[10px]">⚠ Sem informação suficiente na Base</span>');
        }
        if (hasHandoff) {
          infoParts.push('<span class="inline-block px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200 border border-amber-500/35 text-[10px]">Encaminhar para humano</span>');
        }
        if (routing.reason) {
          infoParts.push(`<div class="text-[#cbd5e1] mt-0.5">${this._esc(routing.reason)}</div>`);
        }
        routingInfo.innerHTML = infoParts.join(' ');

        const btnParts = [];
        if (hasDept) {
          const d = Number(this._ultimoDelay) || 0;
          const delayLabel = d > 0 ? ` (0–${d}s)` : '';
          btnParts.push(`<button type="button" onclick="aiCopilot.enviarComDelay(true)" class="btn-primary px-2.5 py-1 text-[11px]">↪ Enviar + Encaminhar p/ ${this._esc(routing.suggested_department_name)}${delayLabel}</button>`);
          if (routing.handoff_message_preview) {
            btnParts.push(`<button type="button" onclick="aiCopilot.enviarAvisoPadraoEEncaminhar()" class="btn-secondary px-2.5 py-1 text-[11px]" title="${this._esc(routing.handoff_message_preview)}">📨 Aviso padrão + Encaminhar</button>`);
          }
          btnParts.push(`<button type="button" onclick="aiCopilot.encaminharSomente()" class="btn-secondary px-2.5 py-1 text-[11px]">Só encaminhar p/ ${this._esc(routing.suggested_department_name)}</button>`);
        }
        btnParts.push('<button type="button" onclick="aiCopilot.executarNoChat(\'suggest_no_route\')" class="btn-secondary px-2.5 py-1 text-[11px]" title="Gera uma resposta direta ao cliente sem encaminhar nem mencionar transferência">💬 Responder sem encaminhar</button>');
        routingBtns.innerHTML = btnParts.join('');
        routingBox.classList.remove('hidden');
      } else {
        routingBox.classList.add('hidden');
        routingInfo.innerHTML = '';
        routingBtns.innerHTML = '';
      }
    }
  },

  async encaminharSomente() {
    const r = this._ultimoRouting;
    if (!r || !r.suggested_department_id) return;
    if (window.chat && typeof window.chat.trocarDepartamento === 'function') {
      await window.chat.trocarDepartamento(r.suggested_department_id);
      this.fecharPainelChat();
    }
  },

  enviarAvisoPadraoEEncaminhar() {
    const r = this._ultimoRouting;
    if (!r || !r.suggested_department_id || !r.handoff_message_preview) return;
    this.enviarComDelay(true, r.handoff_message_preview);
  },

  enviarComDelay(encaminharDepois = false, textoOverride = null) {
    const conv = window.chat && window.chat.conversaAtual;
    const fonte = textoOverride != null ? textoOverride : this._ultimoTexto;
    const texto = this._sanitizeClientText(fonte);
    if (!conv || !conv.id || !texto) return;
    this.cancelarEnvioDelay();

    const targetConvId = String(conv.id);
    const deptId = encaminharDepois && this._ultimoRouting ? this._ultimoRouting.suggested_department_id : null;
    const maxDelaySec = Math.max(0, Math.min(120, Math.floor(Number(this._ultimoDelay) || 0)));
    const delayMs = maxDelaySec > 0 ? Math.round(Math.random() * maxDelaySec * 1000) : 0;

    const executarEnvio = async () => {
      this.cancelarEnvioDelay();
      if (!window.chat || String(window.chat.conversaId || '') !== targetConvId) return;
      if (window.app && window.app.secaoAtual !== 'chat') return;
      try {
        const res = await window.api('/api/messages', {
          method: 'POST',
          body: { conversationId: targetConvId, content: texto },
        });
        if (window.chat) {
          if (res && res.conversation && window.chat.conversaAtual) {
            Object.assign(window.chat.conversaAtual, res.conversation);
            if (typeof window.chat.atualizarStatusConv === 'function') window.chat.atualizarStatusConv(window.chat.conversaAtual);
            this._atualizarEstadoConversaChat();
          }
          if (typeof window.chat._marcarBotPausadoLocal === 'function') window.chat._marcarBotPausadoLocal();
          if (res && res.message && typeof window.chat.inserirMensagem === 'function') {
            window.chat.inserirMensagem(res.message);
            if (typeof window.chat._rolarFim === 'function') window.chat._rolarFim();
          }
        }
        if (deptId && typeof window.chat.trocarDepartamento === 'function') {
          await window.chat.trocarDepartamento(deptId);
        }
        this.fecharPainelChat();
      } catch (e) {
        const msg = (e && e.data && e.data.message) || e.message || 'Erro ao enviar mensagem';
        this._mostrarResultadoChat('', msg, true, this._ultimoModo);
      }
    };

    if (delayMs <= 0) {
      executarEnvio();
      return;
    }

    const bar = document.getElementById('iaChatDelayBar');
    const txt = document.getElementById('iaChatDelayText');
    const sendAt = Date.now() + delayMs;
    const updateLabel = () => {
      const leftSec = Math.max(0, Math.ceil((sendAt - Date.now()) / 1000));
      if (txt) {
        txt.textContent = deptId
          ? `Anti-ban (0–${maxDelaySec}s): enviando e encaminhando em ${leftSec}s…`
          : `Anti-ban (0–${maxDelaySec}s): enviando resposta em ${leftSec}s…`;
      }
    };
    updateLabel();
    if (bar) bar.classList.remove('hidden');

    const isWpp = !conv.channel || conv.channel === 'whatsapp';
    if (isWpp && window.socketIO && typeof window.socketIO.sendPresence === 'function') {
      this._delayPresenceConvId = targetConvId;
      window.socketIO.sendPresence(targetConvId, 'composing');
      this._delayPresenceTimer = setInterval(() => {
        if (this._delayPresenceConvId === targetConvId) {
          window.socketIO.sendPresence(targetConvId, 'composing');
        }
      }, 8000);
      if (this._delayPresenceTimer && typeof this._delayPresenceTimer.unref === 'function') {
        this._delayPresenceTimer.unref();
      }
    }

    this._delayCountdown = setInterval(updateLabel, 250);

    this._delayTimer = setTimeout(() => {
      executarEnvio();
    }, delayMs);
  },

  _obterTextoResultadoAtual() {
    const audioWrap = document.getElementById('iaChatAudioWrap');
    const transcriptTa = document.getElementById('iaChatAudioTranscript');
    if (audioWrap && !audioWrap.classList.contains('hidden') && transcriptTa) {
      return this._sanitizeClientText(transcriptTa.value);
    }
    return this._sanitizeClientText(this._ultimoTexto);
  },

  usarNoCampo() {
    const limpo = this._obterTextoResultadoAtual();
    if (!limpo) return;
    const input = document.getElementById('inputMsg');
    if (!input) return;
    // Normaliza quebras de linha para <input type="text">
    input.value = limpo.replace(/\s*\n+\s*/g, ' ').trim();
    if (window.chat && typeof window.chat.atualizarBotaoAcao === 'function') {
      window.chat.atualizarBotaoAcao();
    }
    this.fecharPainelChat();
    if (typeof input.focus === 'function') input.focus();
  },

  async copiarResultado() {
    const texto = this._obterTextoResultadoAtual();
    if (!texto) return;
    try {
      await navigator.clipboard.writeText(texto);
      const metaEl = document.getElementById('iaChatResultMeta');
      if (metaEl) metaEl.textContent = 'Copiado para a área de transferência!';
    } catch (e) { /* ignora */ }
  },

  // ========== PREVIEW ANIMADO DO MODO AUTOMÁTICO ==========
  ocultarAutoPreview() {
    if (this._autoPreviewTimer) {
      clearInterval(this._autoPreviewTimer);
      this._autoPreviewTimer = null;
    }
    this._lastAutoPreviewKey = null;
    this._activeAutoPreviewId = null;
    const card = document.getElementById('iaAutoPreviewCard');
    if (card) card.classList.add('hidden');
  },

  async carregarPreviewPendente(convId) {
    this.ocultarAutoPreview();
    if (!convId || typeof window.api !== 'function') return;
    try {
      const res = await window.api(`/api/ai/conversation/${encodeURIComponent(String(convId))}/pending-preview`);
      if (res && res.preview) {
        this.handleAutoPreview({ conversationId: String(convId), ...res.preview });
      }
    } catch (e) { /* ignora */ }
  },

  handleAutoPreview(p) {
    if (!p || p.conversationId == null) return;
    const curConvId = window.chat && window.chat.conversaId;
    if (curConvId == null || String(p.conversationId) !== String(curConvId)) return;

    const card = document.getElementById('iaAutoPreviewCard');
    const titleEl = document.getElementById('iaAutoPreviewTitle');
    const countEl = document.getElementById('iaAutoPreviewCountdown');
    const textEl = document.getElementById('iaAutoPreviewText');
    const routingEl = document.getElementById('iaAutoPreviewRouting');
    const progressEl = document.getElementById('iaAutoPreviewProgress');
    const btnSendNow = document.getElementById('btnIaAutoSendNow');
    if (!card) return;

    if (p.status === 'cancelled' || p.status === 'sent' || p.status === 'error') {
      if (p.previewId && this._activeAutoPreviewId && String(p.previewId) !== String(this._activeAutoPreviewId)) {
        return; // ignora evento tardio de um preview antigo já substituído
      }
      this.ocultarAutoPreview();
      return;
    }

    const previewKey = `${p.previewId || ''}:${p.status || ''}`;
    if (this._lastAutoPreviewKey === previewKey && !card.classList.contains('hidden')) {
      return;
    }
    this._lastAutoPreviewKey = previewKey;
    if (p.previewId) this._activeAutoPreviewId = String(p.previewId);

    if (this._autoPreviewTimer) {
      clearInterval(this._autoPreviewTimer);
      this._autoPreviewTimer = null;
    }

    card.classList.remove('hidden');

    const audioWrap = document.getElementById('iaAutoPreviewAudioWrap');
    const audioEl = document.getElementById('iaAutoPreviewAudio');
    const hybridBadge = document.getElementById('iaAutoPreviewHybridBadge');

    if (p.status === 'generating') {
      if (titleEl) titleEl.textContent = p.isAudio ? '🎙️ Gemini está gravando a resposta em áudio…' : '✨ Gemini está preparando a resposta automática…';
      if (countEl) countEl.textContent = p.isAudio ? 'Gravando…' : 'Gerando…';
      if (audioWrap) audioWrap.classList.add('hidden');
      if (textEl) {
        textEl.textContent = p.isAudio
          ? 'Criando roteiro falado e sintetizando nota de voz…'
          : 'Analisando a mensagem do cliente e montando o preview…';
        textEl.className = 'text-xs text-[#c4b5fd] animate-pulse whitespace-pre-wrap leading-relaxed bg-white/[0.03] border border-white/[0.06] rounded-lg px-3 py-2';
      }
      if (routingEl) routingEl.classList.add('hidden');
      if (btnSendNow) btnSendNow.classList.add('hidden');
      if (progressEl) progressEl.style.width = '100%';
      return;
    }

    if (p.status === 'scheduled') {
      if (titleEl) titleEl.textContent = p.isAudio ? '🎙️ Preview da nota de voz automática (Gemini)' : '✨ Preview da resposta automática (Gemini)';
      if (audioWrap && audioEl) {
        if (p.isAudio && p.audio && p.audio.media_path) {
          audioEl.src = p.audio.media_path;
          audioWrap.classList.remove('hidden');
          if (hybridBadge) {
            if (p.hasCopyableData && p.copyableText) {
              hybridBadge.textContent = `✨ Modo Híbrido: enviará também o texto copiável logo após o áudio`;
              hybridBadge.classList.remove('hidden');
            } else {
              hybridBadge.classList.add('hidden');
            }
          }
        } else {
          audioWrap.classList.add('hidden');
        }
      }
      if (textEl) {
        textEl.textContent = p.text || '';
        textEl.className = 'text-xs text-[#F5F5F7] whitespace-pre-wrap leading-relaxed bg-white/[0.03] border border-white/[0.06] rounded-lg px-3 py-2';
      }
      if (btnSendNow) btnSendNow.classList.remove('hidden');

      if (routingEl) {
        const r = p.routing || null;
        if (r && (r.suggested_department_name || (r.handoff_recommended && !p.manualAbsolute) || r.unable_to_answer)) {
          const parts = [];
          if (p.manualAbsolute) {
            if (r.suggested_department_name) {
              parts.push(`📝 Repasse sugerirá setor <strong>${this._esc(r.suggested_department_name)}</strong> no painel (sem transferir sozinho)`);
            }
            if (r.unable_to_answer) {
              parts.push('<span class="px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-200 border border-orange-500/40">⚠ Marcará Aguardando resposta</span>');
            } else {
              parts.push('<span class="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-200 border border-emerald-500/35">⚡ IA continua ativa (Em Triagem)</span>');
            }
          } else {
            if (r.suggested_department_name) parts.push(`↪ Encaminhará para <strong>${this._esc(r.suggested_department_name)}</strong>`);
            if (r.unable_to_answer) {
              parts.push('<span class="px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-200 border border-orange-500/40">⚠ Marcará Aguardando resposta</span>');
            } else if (r.handoff_recommended) {
              parts.push('<span class="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200 border border-amber-500/35">Passará para atendente humano</span>');
            }
          }
          routingEl.innerHTML = parts.join(' · ');
          routingEl.classList.remove('hidden');
        } else {
          routingEl.classList.add('hidden');
          routingEl.innerHTML = '';
        }
      }

      const totalMs = Math.max(200, Number(p.delayMs) || ((Number(p.delaySeconds) || 3) * 1000));
      const sendAt = Number(p.sendAt) || (Date.now() + totalMs);
      const maxTag = Number(p.delayMaxSeconds) > 0 ? ` (0–${Number(p.delayMaxSeconds)}s)` : '';

      const tick = () => {
        const leftMs = Math.max(0, sendAt - Date.now());
        const secs = Math.ceil(leftMs / 1000);
        if (countEl) countEl.textContent = secs > 0 ? `Enviando em ${secs}s${maxTag}…` : 'Enviando…';
        if (progressEl) {
          const pct = Math.max(0, Math.min(100, (leftMs / totalMs) * 100));
          progressEl.style.width = `${pct.toFixed(1)}%`;
        }
        if (leftMs <= 0 && this._autoPreviewTimer) {
          clearInterval(this._autoPreviewTimer);
          this._autoPreviewTimer = null;
        }
      };
      tick();
      this._autoPreviewTimer = setInterval(tick, 100);
      if (this._autoPreviewTimer && typeof this._autoPreviewTimer.unref === 'function') {
        this._autoPreviewTimer.unref();
      }
    }
  },

  async cancelarAutoPreview() {
    const convId = window.chat && window.chat.conversaId;
    this.ocultarAutoPreview();
    if (!convId) return;
    try {
      await window.api(`/api/ai/conversation/${encodeURIComponent(String(convId))}/auto-cancel`, { method: 'POST', body: {} });
    } catch (e) { /* ignora */ }
  },

  async enviarAutoPreviewAgora() {
    const convId = window.chat && window.chat.conversaId;
    if (!convId) return;
    try {
      await window.api(`/api/ai/conversation/${encodeURIComponent(String(convId))}/auto-send-now`, { method: 'POST', body: {} });
      this.ocultarAutoPreview();
    } catch (e) {
      alert((e && e.data && e.data.message) || e.message || 'Erro ao enviar agora');
    }
  },

  // ========== AUTOCOMPLETE EM TEMPO REAL NO CHAT (BALÕES DE PENSAMENTO + TAB) ==========
  _autocompletePermitidoNaConversa() {
    const st = this._status;
    if (!st || !st.enabled || !st.configured || st.autocomplete_enabled === false) return false;
    const conv = window.chat && window.chat.conversaAtual;
    if (!conv || !conv.id || conv.ai_disabled) return false;
    if (conv.is_group && !st.allow_groups) return false;
    const ch = conv.channel || 'whatsapp';
    if (Array.isArray(st.enabled_channels) && !st.enabled_channels.includes(ch)) return false;
    const isManualAuto = Boolean(conv.ai_auto_reply && conv.ai_auto_reply_manual);
    if (!isManualAuto && Array.isArray(st.enabled_departments) && st.enabled_departments.length > 0) {
      const dId = conv.departamento_id != null ? String(conv.departamento_id) : '';
      if (!dId || !st.enabled_departments.includes(dId)) return false;
    }
    return true;
  },

  temSugestaoAutocomplete() {
    const wrap = document.getElementById('iaAutocompleteWrap');
    return Boolean(wrap && !wrap.classList.contains('hidden') && Array.isArray(this._acSugestoes) && this._acSugestoes.length > 0);
  },

  ocultarAutocomplete() {
    if (this._acTimer) {
      clearTimeout(this._acTimer);
      this._acTimer = null;
    }
    if (this._acAbort) {
      try { this._acAbort.abort(); } catch (e) { /* ignora */ }
      this._acAbort = null;
    }
    this._acSeq += 1;
    this._acSugestoes = [];
    this._acIdx = 0;
    const wrap = document.getElementById('iaAutocompleteWrap');
    const list = document.getElementById('iaAutocompleteList');
    if (wrap) wrap.classList.add('hidden');
    if (list) list.innerHTML = '';
  },

  onInputDigitacao(textoBruto) {
    const draft = String(textoBruto || '').trim();
    if (!draft || draft.length < 3) {
      this._acUltimoAceito = '';
      this.ocultarAutocomplete();
      return;
    }
    if (this._acUltimoAceito && draft === this._acUltimoAceito) {
      return;
    }
    this._acUltimoAceito = '';

    if (!this._autocompletePermitidoNaConversa()) {
      this.ocultarAutocomplete();
      return;
    }

    if (this._acTimer) {
      clearTimeout(this._acTimer);
      this._acTimer = null;
    }
    if (this._acAbort) {
      try { this._acAbort.abort(); } catch (e) { /* ignora */ }
      this._acAbort = null;
    }

    const convId = String(window.chat.conversaId || '');
    if (!convId) return;

    this._acTimer = setTimeout(() => {
      this._acTimer = null;
      this._buscarAutocomplete(convId, draft);
    }, 1100);
    if (this._acTimer && typeof this._acTimer.unref === 'function') {
      this._acTimer.unref();
    }
  },

  async _buscarAutocomplete(targetConvId, draft) {
    if (!this._autocompletePermitidoNaConversa()) {
      this.ocultarAutocomplete();
      return;
    }
    if (!window.chat || String(window.chat.conversaId || '') !== targetConvId) return;
    const input = document.getElementById('inputMsg');
    if (input && String(input.value || '').trim() !== draft) return;

    const reqSeq = ++this._acSeq;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    this._acAbort = controller;
    this._renderAutocomplete(true);

    try {
      const res = await window.api('/api/ai/autocomplete', {
        method: 'POST',
        body: { conversation_id: targetConvId, draft },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (reqSeq !== this._acSeq) return;
      if (!window.chat || String(window.chat.conversaId || '') !== targetConvId) {
        this.ocultarAutocomplete();
        return;
      }
      const curInput = document.getElementById('inputMsg');
      if (curInput && String(curInput.value || '').trim() !== draft) return;

      const list = (res && Array.isArray(res.suggestions)) ? res.suggestions.filter(Boolean) : [];
      if (!list.length || (res && res.disabled)) {
        this.ocultarAutocomplete();
        return;
      }
      this._acSugestoes = list;
      this._acIdx = 0;
      this._renderAutocomplete(false);
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (reqSeq === this._acSeq) {
        this.ocultarAutocomplete();
      }
    } finally {
      if (this._acAbort === controller) {
        this._acAbort = null;
      }
    }
  },

  _renderAutocomplete(loading = false) {
    const wrap = document.getElementById('iaAutocompleteWrap');
    const listEl = document.getElementById('iaAutocompleteList');
    const statusEl = document.getElementById('iaAutocompleteStatus');
    if (!wrap || !listEl) return;

    if (loading) {
      if (statusEl) statusEl.textContent = '💭 Gemini pensando em sugestões…';
      listEl.innerHTML = '<div class="ia-ac-loading"><span>💭</span><span>Elaborando respostas…</span></div>';
      wrap.classList.remove('hidden');
      return;
    }

    if (!this._acSugestoes.length) {
      wrap.classList.add('hidden');
      listEl.innerHTML = '';
      return;
    }

    if (statusEl) {
      statusEl.textContent = `💭 Sugestões da IA (${this._acIdx + 1}/${this._acSugestoes.length})`;
    }
    const isMobile = this._isMobileMode();
    listEl.innerHTML = this._acSugestoes.map((sug, idx) => {
      const active = idx === this._acIdx;
      const tabBadge = (!isMobile && active) ? '<span class="ia-ac-tab-tag">Tab ↵</span>' : '';
      return `<button type="button" onclick="aiCopilot.aceitarAutocomplete(${idx})" class="ia-ac-bubble${active ? ' active' : ''}" title="${isMobile ? 'Toque para inserir no chat' : 'Pressione Tab ou clique para inserir no chat'}"><span>${this._esc(sug)}</span>${tabBadge}</button>`;
    }).join('');
    wrap.classList.remove('hidden');
  },

  navegarAutocomplete(delta) {
    if (!this._acSugestoes || this._acSugestoes.length <= 1) return;
    const len = this._acSugestoes.length;
    this._acIdx = (this._acIdx + delta + len) % len;
    this._renderAutocomplete(false);
  },

  aceitarAutocomplete(idxOverride) {
    if (!this._acSugestoes || !this._acSugestoes.length) return false;
    const idx = typeof idxOverride === 'number' && idxOverride >= 0 && idxOverride < this._acSugestoes.length
      ? idxOverride
      : this._acIdx;
    const escolhida = String(this._acSugestoes[idx] || '').replace(/\s*\r?\n+\s*/g, ' ').trim();
    if (!escolhida) return false;

    const input = document.getElementById('inputMsg');
    if (input) {
      input.value = escolhida;
      if (typeof input.focus === 'function') input.focus();
      if (typeof input.setSelectionRange === 'function') {
        const end = escolhida.length;
        input.setSelectionRange(end, end);
      }
    }
    this._acUltimoAceito = escolhida;
    this.ocultarAutocomplete();
    if (window.chat && typeof window.chat.atualizarBotaoAcao === 'function') {
      window.chat.atualizarBotaoAcao();
    }
    return true;
  },

  // ========== PAINEL DE REPASSE DA IA PARA O ATENDENTE ==========
  renderBriefing(conv) {
    const panel = document.getElementById('iaBriefingPanel');
    if (!panel) return;
    const brief = conv && conv.ai_briefing && typeof conv.ai_briefing === 'object' ? conv.ai_briefing : null;
    const isAwaiting = Boolean(conv && conv.status === 'aguardando_resposta');
    const isMobile = this._isMobileMode();
    const convKey = conv && conv.id != null ? String(conv.id) : null;

    if (!brief && !isAwaiting) {
      this._briefingConvId = convKey;
      panel.classList.add('hidden');
      panel.classList.remove('has-alert', 'is-briefing-collapsed', 'is-briefing-expanded');
      panel.innerHTML = '';
      return;
    }

    // No Mobile, inicia sempre recolhido em barra slim ao abrir nova conversa para não esmagar o chat
    if (isMobile && convKey && this._briefingConvId !== convKey) {
      this._briefingCollapsed = true;
      this._briefingConvId = convKey;
    } else if (!isMobile && convKey && this._briefingConvId !== convKey) {
      this._briefingConvId = convKey;
    }

    const hasAlert = Boolean(isAwaiting || (brief && (brief.alert_type || brief.unable_to_answer)));
    panel.classList.toggle('has-alert', hasAlert);

    const alertLabels = {
      limit_reached: '⚠ Limite de mensagens da IA atingido',
      unable_to_answer: '⚠ IA não conseguiu responder',
      ai_error: '⚠ Falha ao responder (IA)',
    };
    const alertBadgeText = (brief && brief.alert_type && alertLabels[brief.alert_type])
      || (isAwaiting ? '⚠ Aguardando resposta humana' : '');
    const alertBadgeHtml = alertBadgeText
      ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-orange-500/20 text-orange-200 border border-orange-500/45">${this._esc(alertBadgeText)}</span>`
      : '';

    const updatedLabel = brief && brief.updated_at
      ? new Date(brief.updated_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
      : '';

    const collapsed = Boolean(this._briefingCollapsed);
    panel.classList.toggle('is-briefing-collapsed', collapsed);
    panel.classList.toggle('is-briefing-expanded', !collapsed);

    // Versão Mobile Slim Colapsada (1 única linha compacta de ~40px)
    if (isMobile && collapsed) {
      const compactText = (brief && (brief.alert_message || brief.summary || brief.next_step))
        || 'Aguardando resposta humana';
      const leadIcon = hasAlert ? '⚠' : '✨';
      panel.innerHTML = `
        <div class="m-brief-pill-row">
          <button type="button" onclick="aiCopilot.toggleBriefingCollapsed()" class="flex items-center gap-1.5 min-w-0 flex-1 text-left">
            <span class="shrink-0 text-xs ${hasAlert ? 'text-orange-300' : 'text-[#c4b5fd]'}">${leadIcon}</span>
            <span class="m-brief-pill-text"><strong class="${hasAlert ? 'text-orange-200' : 'text-[#e9d5ff]'}">Repasse:</strong> ${this._esc(compactText)}</span>
          </button>
          <div class="flex items-center gap-1 shrink-0">
            <button type="button" onclick="aiCopilot.toggleBriefingCollapsed()" class="px-2 py-0.5 rounded-md bg-white/[0.08] text-[11px] font-medium text-[#e9d5ff]">Ver ▾</button>
            ${brief ? '<button type="button" onclick="aiCopilot.limparBriefing()" title="Limpar repasse" class="px-1.5 py-0.5 rounded-md text-[11px] text-[#9ea5b8] hover:text-red-300">✕</button>' : ''}
          </div>
        </div>
      `;
      panel.classList.remove('hidden');
      return;
    }

    const headerHtml = `
      <div class="px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 ${collapsed ? '' : 'border-b border-white/[0.07]'}">
        <div class="flex items-center gap-2 min-w-0 flex-wrap">
          <span class="text-xs font-semibold ${hasAlert ? 'text-orange-200' : 'text-[#e9d5ff]'}">✨ Repasse da IA para o Atendente</span>
          ${alertBadgeHtml}
          ${updatedLabel ? `<span class="tech-spec text-[10px] text-[#9ea5b8]">${this._esc(updatedLabel)}</span>` : ''}
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          ${brief ? '<button type="button" onclick="aiCopilot.salvarBriefingNasNotas()" title="Copiar este repasse para as anotações do Perfil do Cliente" class="px-2 py-0.5 rounded-md bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.1] text-[11px] text-[#e2e8f0] transition">📌 Salvar nas notas</button>' : ''}
          <button type="button" onclick="aiCopilot.toggleBriefingCollapsed()" class="px-2 py-0.5 rounded-md bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-[11px] text-[#b4b9c5] hover:text-white transition">${collapsed ? 'Expandir' : 'Recolher'}</button>
          ${brief ? '<button type="button" onclick="aiCopilot.limparBriefing()" title="Limpar repasse da IA" class="px-1.5 py-0.5 rounded-md text-[11px] text-[#9ea5b8] hover:text-red-300 hover:bg-red-500/15 transition">✕</button>' : ''}
        </div>
      </div>
    `;

    if (collapsed) {
      const compactText = (brief && (brief.alert_message || brief.summary || brief.next_step))
        || 'Esta conversa aguarda resposta de um atendente humano.';
      panel.innerHTML = `${headerHtml}<div class="px-3.5 pb-2 text-[11px] text-[#cbd5e1] truncate">${this._esc(compactText)}</div>`;
      panel.classList.remove('hidden');
      return;
    }

    const bodyParts = [];
    if (brief && brief.alert_message) {
      bodyParts.push(`<div class="px-2.5 py-1.5 rounded-lg bg-orange-500/12 border border-orange-500/35 text-[11px] text-orange-100 leading-relaxed"><strong>Atenção:</strong> ${this._esc(brief.alert_message)}</div>`);
    } else if (isAwaiting && !brief) {
      bodyParts.push('<div class="px-2.5 py-1.5 rounded-lg bg-orange-500/12 border border-orange-500/35 text-[11px] text-orange-100 leading-relaxed">A IA não conseguiu responder ou atingiu o limite de mensagens. Esta conversa aguarda resposta humana.</div>');
    }

    if (brief && brief.summary) {
      bodyParts.push(`<div class="text-xs text-[#F5F5F7] leading-relaxed"><strong class="text-[#c4b5fd]">Resumo:</strong> ${this._esc(brief.summary)}</div>`);
    }

    if (brief && Array.isArray(brief.key_points) && brief.key_points.length > 0) {
      const chips = brief.key_points.map((pt) => `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/[0.09] text-[11px] text-[#e2e8f0]">• ${this._esc(pt)}</span>`).join('');
      bodyParts.push(`<div class="flex flex-wrap items-center gap-1.5"><span class="text-[11px] font-medium text-[#b4b9c5] mr-0.5">Pontos importantes:</span>${chips}</div>`);
    }

    if (brief && brief.next_step) {
      bodyParts.push(`<div class="text-[11px] text-[#fde68a] leading-relaxed"><strong>Pendência / Próximo passo:</strong> ${this._esc(brief.next_step)}</div>`);
    }

    const hasSuggestedDept = Boolean(brief && brief.suggested_department_id && brief.suggested_department_name);
    const sameDept = hasSuggestedDept && conv && String(conv.departamento_id || '') === String(brief.suggested_department_id);
    if (hasSuggestedDept) {
      const deptReason = brief.reason ? ` <span class="text-[#9ea5b8]">— ${this._esc(brief.reason)}</span>` : '';
      const actionBtn = !sameDept
        ? `<button type="button" onclick="aiCopilot.encaminharDepartamentoSugeridoBriefing()" class="btn-primary px-2.5 py-1 text-[11px] shrink-0">↪ Encaminhar p/ ${this._esc(brief.suggested_department_name)}</button>`
        : '<span class="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 shrink-0">Já está neste setor</span>';
      bodyParts.push(`
        <div class="pt-1.5 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div class="text-[#bfdbfe] min-w-0"><strong>Setor sugerido pela IA:</strong> ${this._esc(brief.suggested_department_name)}${deptReason}</div>
          ${actionBtn}
        </div>
      `);
    }

    panel.innerHTML = `${headerHtml}<div class="px-3.5 py-2.5 space-y-2">${bodyParts.join('')}</div>`;
    panel.classList.remove('hidden');
  },

  toggleBriefingCollapsed() {
    this._briefingCollapsed = !this._briefingCollapsed;
    if (!this._briefingCollapsed && window.mobileUI && typeof window.mobileUI.onChatOverlayOpen === 'function') {
      window.mobileUI.onChatOverlayOpen('briefing');
    }
    const conv = window.chat && window.chat.conversaAtual;
    this.renderBriefing(conv || null);
  },

  async encaminharDepartamentoSugeridoBriefing() {
    const conv = window.chat && window.chat.conversaAtual;
    const deptId = conv && conv.ai_briefing && conv.ai_briefing.suggested_department_id;
    if (!deptId || !window.chat || typeof window.chat.trocarDepartamento !== 'function') return;
    await window.chat.trocarDepartamento(deptId);
  },

  async salvarBriefingNasNotas() {
    const conv = window.chat && window.chat.conversaAtual;
    if (!conv || !conv.id) return;
    try {
      const res = await window.api(`/api/ai/conversation/${encodeURIComponent(String(conv.id))}/briefing/save-note`, {
        method: 'POST',
        body: {},
      });
      if (res && res.anotacoes !== undefined) {
        conv.contato_anotacoes = res.anotacoes;
        const notesInput = document.getElementById('contatoEditNotas');
        if (notesInput) notesInput.value = res.anotacoes || '';
        const badgeNotas = document.getElementById('badgeNotasContato');
        if (badgeNotas) badgeNotas.classList.toggle('hidden', !String(res.anotacoes || '').trim());
      }
      alert('Repasse da IA salvo nas anotações do Perfil do Cliente!');
    } catch (e) {
      alert((e && e.data && e.data.message) || e.message || 'Erro ao salvar repasse nas anotações');
    }
  },

  async limparBriefing() {
    const conv = window.chat && window.chat.conversaAtual;
    if (!conv || !conv.id) return;
    try {
      await window.api(`/api/ai/conversation/${encodeURIComponent(String(conv.id))}/briefing`, {
        method: 'DELETE',
      });
      conv.ai_briefing = null;
      this.renderBriefing(conv);
    } catch (e) {
      alert((e && e.data && e.data.message) || e.message || 'Erro ao limpar repasse da IA');
    }
  },
};
