/**
 * automations.js — Painel administrativo de Automações por Eventos,
 * Triagem Multinível, Horário de Atendimento, Histórico e Simulador dry-run.
 */

window.automacoes = {
  _lista: [],
  _departamentos: [],
  _settings: null,
  _logs: [],
  _editandoId: null,
  _abaAtual: 'regras',
  _opcoesForm: [],
  _acoesExtrasForm: [],
  _simConv: null,
  _simContact: null,
  _simIsNew: true,
  _simHistorico: [],

  _eventoLabels: {
    first_message: 'Primeira mensagem',
    triage_step: 'Sub-etapa de menu',
    message_received: 'Mensagem recebida',
    triage_reply: 'Resposta de triagem',
    out_of_hours: 'Fora do horário',
  },

  _diasSemana: [
    { key: '1', label: 'Segunda-feira' },
    { key: '2', label: 'Terça-feira' },
    { key: '3', label: 'Quarta-feira' },
    { key: '4', label: 'Quinta-feira' },
    { key: '5', label: 'Sexta-feira' },
    { key: '6', label: 'Sábado' },
    { key: '0', label: 'Domingo' },
  ],

  escapeHtml(t) {
    const d = document.createElement('div');
    d.textContent = t == null ? '' : String(t);
    return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },

  async carregar() {
    try {
      const [rulesRes, deptsRes, settingsRes] = await Promise.all([
        window.api('/api/automations'),
        window.api('/api/departments').catch(() => ({ departments: [] })),
        window.api('/api/automations/settings').catch(() => ({ settings: null })),
      ]);
      this._lista = (rulesRes && rulesRes.automations) || [];
      this._departamentos = (deptsRes && deptsRes.departments) || [];
      this._settings = (settingsRes && settingsRes.settings) || this._defaultSettings();
      this._renderStatusGlobal();
      this.renderLista();
      this.renderConfiguracoes();
      if (this._abaAtual === 'logs') {
        await this.carregarLogs();
      }
    } catch (e) {
      const box = document.getElementById('listaAutomacoes');
      if (box) box.innerHTML = `<div class="text-center py-10 text-red-400 text-sm">Erro ao carregar automações: ${this.escapeHtml(e.message)}</div>`;
    }
  },

  _defaultSettings() {
    return {
      habilitado: true,
      pausar_quando_atribuida: true,
      fuso_horario: 'America/Sao_Paulo',
      cooldown_fora_horario_min: 60,
      delay_geral_max_segundos: 5,
      horario_atendimento: {
        habilitado: false,
        dias: {
          '0': { ativo: false, inicio: '08:00', fim: '12:00' },
          '1': { ativo: true, inicio: '08:00', fim: '18:00' },
          '2': { ativo: true, inicio: '08:00', fim: '18:00' },
          '3': { ativo: true, inicio: '08:00', fim: '18:00' },
          '4': { ativo: true, inicio: '08:00', fim: '18:00' },
          '5': { ativo: true, inicio: '08:00', fim: '18:00' },
          '6': { ativo: true, inicio: '08:00', fim: '12:00' },
        },
      },
    };
  },

  _nomeDepto(id) {
    if (!id) return 'Padrão';
    const d = this._departamentos.find((x) => String(x.id) === String(id));
    return d ? d.nome : String(id);
  },

  _coletarStepIds(excluirId = null) {
    const ids = [];
    const seen = new Set();
    for (const r of this._lista) {
      if (excluirId && String(r.id) === String(excluirId)) continue;
      for (const a of (r.acoes || [])) {
        if (a && a.tipo === 'start_triage_menu' && a.step_id && !seen.has(a.step_id)) {
          seen.add(a.step_id);
          ids.push({ step_id: a.step_id, nome: r.nome });
        }
      }
    }
    return ids;
  },

  _renderStatusGlobal() {
    const badge = document.getElementById('autoStatusGlobal');
    const countEl = document.getElementById('autoCountRegras');
    const ativo = Boolean(this._settings && this._settings.habilitado !== false);
    if (badge) {
      badge.textContent = ativo ? 'Motor Ativo' : 'Motor Pausado';
      badge.className = ativo
        ? 'auto-global-pill auto-global-on cursor-pointer'
        : 'auto-global-pill auto-global-off cursor-pointer';
    }
    if (countEl) {
      countEl.textContent = String(this._lista.length);
    }
  },

  async toggleMotorGlobal() {
    if (!this._settings) return;
    try {
      const next = !Boolean(this._settings.habilitado);
      const res = await window.api('/api/automations/settings', {
        method: 'PUT',
        body: { ...this._settings, habilitado: next },
      });
      if (res && res.settings) this._settings = res.settings;
      if (window.aiCopilot && typeof window.aiCopilot.carregarStatus === 'function') {
        window.aiCopilot.carregarStatus();
      }
      this._renderStatusGlobal();
      this.renderConfiguracoes();
    } catch (e) {
      alert('Erro ao alterar motor global: ' + e.message);
    }
  },

  mostrarAba(aba) {
    this._abaAtual = aba || 'regras';
    ['regras', 'horario', 'logs'].forEach((k) => {
      const tab = document.getElementById('autoTab-' + k);
      const pane = document.getElementById('autoPane-' + k);
      if (tab && tab.classList) tab.classList.toggle('active', k === this._abaAtual);
      if (pane && pane.classList) pane.classList.toggle('hidden', k !== this._abaAtual);
    });
    if (this._abaAtual === 'logs') {
      this.carregarLogs();
    } else if (this._abaAtual === 'horario') {
      this.renderConfiguracoes();
    }
  },

  _resumoRegra(r) {
    const partes = [];
    const cond = r.condicoes || {};
    if (cond.canal === 'whatsapp') partes.push('Canal: WhatsApp');
    else if (cond.canal === 'instagram') partes.push('Canal: Instagram');
    else if (cond.canal === 'facebook') partes.push('Canal: Facebook');
    else if (cond.canal === 'olx') partes.push('Canal: OLX');
    if (r.evento !== 'triage_step' && cond.match_type && cond.match_type !== 'any') {
      const vals = Array.isArray(cond.valores) ? cond.valores.join(', ') : '';
      partes.push(`Condição (${cond.match_type}): "${vals}"`);
    }
    for (const a of (r.acoes || [])) {
      if (!a) continue;
      if (a.tipo === 'start_triage_menu') {
        const ops = (a.opcoes || []).map((o) => {
          const dest = o.acao_opcao === 'next_step'
            ? `Submenu: ${o.proximo_step_id || '?'}`
            : (o.acao_opcao === 'ai_reply' || o.acao_opcao === 'activate_ai_copilot'
              ? `✨ Resposta por IA${o.departamento_id ? ` (${this._nomeDepto(o.departamento_id)})` : ''}`
              : this._nomeDepto(o.departamento_id));
          return `${o.chave} → ${dest}`;
        });
        const delayTag = Number(a.delay_segundos) > 0 ? ` (⏱️ ${Number(a.delay_segundos)}s)` : '';
        partes.push(`Menu [${a.step_id || 'menu'}]${delayTag}: ${ops.join(' · ') || 'sem opções'}`);
      } else if (a.tipo === 'route_department') {
        partes.push(`Encaminhar → ${this._nomeDepto(a.departamento_id)}`);
      } else if (a.tipo === 'send_message') {
        const preview = String(a.mensagem || '').replace(/\s+/g, ' ').slice(0, 70);
        const delayTag = Number(a.delay_segundos) > 0 ? ` (⏱️ ${Number(a.delay_segundos)}s)` : '';
        partes.push(`Mensagem${delayTag}: "${preview}${String(a.mensagem || '').length > 70 ? '…' : ''}"`);
      } else if (a.tipo === 'set_status') {
        partes.push(`Status → ${a.status}`);
      } else if (a.tipo === 'append_contact_note') {
        partes.push(`Anotação: ${String(a.texto || '').slice(0, 40)}`);
      } else if (a.tipo === 'activate_ai_copilot') {
        partes.push('✨ Ativar IA Humanizada (Gemini)');
      }
    }
    return partes.join(' • ') || 'Sem ações configuradas';
  },

  renderLista() {
    const box = document.getElementById('listaAutomacoes');
    if (!box) return;
    if (!this._lista.length) {
      box.innerHTML = `
        <div class="card p-8 text-center space-y-3">
          <div class="text-sm font-medium text-[#F5F5F7]">Nenhuma automação configurada ainda</div>
          <p class="text-xs text-[#7c8394] max-w-md mx-auto">Clique em <strong>Gerar triagem padrão</strong> para criar automaticamente o Menu Principal conectado aos seus departamentos e o Aviso Fora do Horário.</p>
          <div class="pt-2 flex justify-center gap-2">
            <button type="button" onclick="automacoes.gerarTriagemPadrao()" class="btn-primary px-4 py-2 text-xs">⚡ Gerar triagem padrão</button>
            <button type="button" onclick="automacoes.abrirModal()" class="btn-secondary px-4 py-2 text-xs">+ Criar do zero</button>
          </div>
        </div>`;
      return;
    }

    box.innerHTML = this._lista.map((r, idx) => {
      const ativo = Boolean(r.ativo);
      const evLabel = this._eventoLabels[r.evento] || r.evento;
      const evClass = r.evento === 'triage_step'
        ? 'badge-triage'
        : (r.evento === 'out_of_hours' ? 'badge-pendente' : 'badge-dept');
      const fluxoTag = r.evento === 'out_of_hours'
        ? `<span class="text-[11px] text-[#9ea5b8]">${r.parar_fluxo ? 'Bloqueia triagem' : 'Continua triagem'}</span>`
        : '';
      const resumo = this._resumoRegra(r);
      return `
        <div class="card p-4 auto-rule-card ${ativo ? '' : 'opacity-60'}">
          <div class="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
            <div class="min-w-0 space-y-1.5">
              <div class="flex items-center flex-wrap gap-2">
                <span class="tech-spec text-xs text-[#7c8394]">#${idx + 1}</span>
                <button type="button" onclick="automacoes.toggleAtivoIdx(${idx})" title="${ativo ? 'Desativar regra' : 'Ativar regra'}" class="auto-dot-btn ${ativo ? 'on' : 'off'}">
                  <span></span>${ativo ? 'Ativa' : 'Inativa'}
                </button>
                <span class="font-semibold text-sm text-[#F5F5F7]">${this.escapeHtml(r.nome)}</span>
                <span class="${evClass}">${this.escapeHtml(evLabel)}</span>
                ${fluxoTag}
              </div>
              ${r.descricao ? `<div class="text-xs text-[#9ea5b8]">${this.escapeHtml(r.descricao)}</div>` : ''}
              <div class="text-xs text-[#b4b9c5] break-words">${this.escapeHtml(resumo)}</div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" onclick="automacoes.moverIdx(${idx}, -1)" ${idx === 0 ? 'disabled' : ''} title="Subir prioridade" class="btn-secondary px-2 py-1 text-xs disabled:opacity-30">↑</button>
              <button type="button" onclick="automacoes.moverIdx(${idx}, 1)" ${idx === this._lista.length - 1 ? 'disabled' : ''} title="Descer prioridade" class="btn-secondary px-2 py-1 text-xs disabled:opacity-30">↓</button>
              <button type="button" onclick="automacoes.editarIdx(${idx})" class="btn-secondary px-3 py-1 text-xs">Editar</button>
              <button type="button" onclick="automacoes.excluirIdx(${idx})" class="btn-danger-ghost px-2.5 py-1 rounded-lg text-xs">Excluir</button>
            </div>
          </div>
        </div>`;
    }).join('');
  },

  async toggleAtivoIdx(idx) {
    const r = this._lista[idx];
    if (!r) return;
    try {
      await window.api(`/api/automations/${encodeURIComponent(r.id)}`, {
        method: 'PUT',
        body: { ativo: !Boolean(r.ativo) },
      });
      await this.carregar();
    } catch (e) {
      alert('Erro ao atualizar status da regra: ' + e.message);
    }
  },

  async moverIdx(idx, delta) {
    const alvo = idx + delta;
    if (alvo < 0 || alvo >= this._lista.length) return;
    const ids = this._lista.map((r) => r.id);
    const [item] = ids.splice(idx, 1);
    ids.splice(alvo, 0, item);
    try {
      await window.api('/api/automations/reorder', {
        method: 'POST',
        body: { ids },
      });
      await this.carregar();
    } catch (e) {
      alert('Erro ao reordenar: ' + e.message);
    }
  },

  async excluirIdx(idx) {
    const r = this._lista[idx];
    if (!r) return;
    if (!confirm(`Excluir a automação "${r.nome}"?`)) return;
    try {
      await window.api(`/api/automations/${encodeURIComponent(r.id)}`, { method: 'DELETE' });
      await this.carregar();
    } catch (e) {
      alert('Erro ao excluir automação: ' + e.message);
    }
  },

  async gerarTriagemPadrao() {
    if (this._lista.length > 0 && !confirm('Isso adicionará o Menu Principal e o Aviso Fora do Horário com base nos seus departamentos atuais. Deseja continuar?')) {
      return;
    }
    try {
      await window.api('/api/automations/generate-triage', { method: 'POST', body: {} });
      await this.carregar();
    } catch (e) {
      alert('Erro ao gerar triagem padrão: ' + e.message);
    }
  },

  // --- Modal de Criação / Edição (Regra & Sub-etapa Multinível) ---

  _popularSelectDepartamentos(elId, incluirVazio = false, vazioLabel = 'Qualquer departamento') {
    const el = document.getElementById(elId);
    if (!el) return;
    const atual = el.value || '';
    const prefix = incluirVazio ? `<option value="">${this.escapeHtml(vazioLabel)}</option>` : '';
    el.innerHTML = prefix + this._departamentos.map((d) => (
      `<option value="${this.escapeHtml(d.id)}">${this.escapeHtml(d.nome)}</option>`
    )).join('');
    if (atual) el.value = atual;
  },

  abrirModal(regra = null) {
    this._editandoId = regra ? regra.id : null;
    const titulo = document.getElementById('modalAutomacaoTitulo');
    if (titulo) titulo.textContent = regra ? 'Editar automação' : 'Nova automação';

    this._popularSelectDepartamentos('autoCondDepto', true, 'Qualquer departamento');
    this._popularSelectDepartamentos('autoMenuFallbackDepto', true, 'Departamento padrão');
    this._popularSelectDepartamentos('autoSimplesDepto', false);

    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v == null ? '' : String(v); };
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };

    const evento = regra ? regra.evento : 'first_message';
    setVal('autoNome', regra ? regra.nome : '');
    setVal('autoDesc', regra ? (regra.descricao || '') : '');
    setVal('autoEvento', evento);
    setVal('autoPrioridade', regra ? (regra.prioridade ?? 100) : ((this._lista.length + 1) * 10));
    setChk('autoAtivo', regra ? regra.ativo !== false : true);
    setChk('autoPararFluxo', regra ? regra.parar_fluxo !== false : evento !== 'out_of_hours');

    const cond = (regra && regra.condicoes) || {};
    const matchType = cond.match_type || 'any';
    setVal('autoMatchType', matchType);
    setVal('autoValores', Array.isArray(cond.valores) ? cond.valores.join(matchType === 'regex' ? '\n' : ', ') : '');
    setVal('autoCondDepto', cond.departamento_id || '');
    setVal('autoCondStepId', cond.triage_step_id || '');

    const acoes = (regra && Array.isArray(regra.acoes) && regra.acoes.length) ? regra.acoes : [];
    const menuAction = acoes.find((a) => a.tipo === 'start_triage_menu');
    const routeAction = acoes.find((a) => a.tipo === 'route_department');
    const msgAction = acoes.find((a) => a.tipo === 'send_message');
    const statusAction = acoes.find((a) => a.tipo === 'set_status');
    const noteAction = acoes.find((a) => a.tipo === 'append_contact_note');
    const aiAction = acoes.find((a) => a.tipo === 'activate_ai_copilot');

    let acaoPrincipal = 'start_triage_menu';
    if (menuAction) acaoPrincipal = 'start_triage_menu';
    else if (aiAction) acaoPrincipal = 'activate_ai_copilot';
    else if (routeAction) acaoPrincipal = 'route_department';
    else if (msgAction) acaoPrincipal = 'send_message';
    else if (statusAction) acaoPrincipal = 'set_status';
    else if (noteAction) acaoPrincipal = 'append_contact_note';
    else if (!regra && evento === 'out_of_hours') acaoPrincipal = 'send_message';

    // Preserva ações secundárias não editadas diretamente pelo formulário ao salvar regras multi-ação
    const handledRefs = new Set();
    if (acaoPrincipal === 'start_triage_menu' && menuAction) handledRefs.add(menuAction);
    else if (acaoPrincipal === 'activate_ai_copilot' && aiAction) handledRefs.add(aiAction);
    else if (acaoPrincipal === 'route_department') {
      if (routeAction) handledRefs.add(routeAction);
      if (msgAction) handledRefs.add(msgAction);
      if (noteAction) handledRefs.add(noteAction);
    } else if (acaoPrincipal === 'send_message' && msgAction) handledRefs.add(msgAction);
    else if (acaoPrincipal === 'set_status' && statusAction) handledRefs.add(statusAction);
    else if (acaoPrincipal === 'append_contact_note' && noteAction) handledRefs.add(noteAction);
    this._acoesExtrasForm = acoes
      .filter((a) => a && !handledRefs.has(a))
      .map((a) => JSON.parse(JSON.stringify(a)));

    setVal('autoAcaoTipo', acaoPrincipal);
    setVal('autoCanal', (regra && regra.condicoes && regra.condicoes.canal) || '');

    if (menuAction) {
      setVal('autoMenuStepId', menuAction.step_id || 'menu_principal');
      setVal('autoMenuMensagem', menuAction.mensagem || '');
      setVal('autoMenuDelay', Number(menuAction.delay_segundos) || 0);
      setVal('autoMenuInvalida', menuAction.mensagem_invalida || 'Opção não reconhecida. Digite apenas o número da opção desejada.');
      setVal('autoMenuMaxTent', menuAction.max_tentativas || 3);
      setVal('autoMenuFallbackDepto', menuAction.fallback_departamento_id || '');
      setVal('autoMenuFallbackMsg', menuAction.fallback_mensagem || 'Vou te encaminhar para nossa equipe de atendimento. Aguarde um instante!');
      this._opcoesForm = (menuAction.opcoes || []).map((o) => ({
        chave: o.chave || '',
        rotulo: o.rotulo || '',
        apelidos: Array.isArray(o.apelidos) ? o.apelidos.join(', ') : (o.apelidos || ''),
        acao_opcao: o.acao_opcao === 'next_step'
          ? 'next_step'
          : ((o.acao_opcao === 'ai_reply' || o.acao_opcao === 'activate_ai_copilot') ? 'ai_reply' : 'route_department'),
        departamento_id: o.acao_opcao === 'ai_reply' || o.acao_opcao === 'activate_ai_copilot'
          ? (o.departamento_id || '')
          : (o.departamento_id || (this._departamentos[0] ? this._departamentos[0].id : '')),
        proximo_step_id: o.proximo_step_id || '',
        responder_agora: o.responder_agora !== false,
        mensagem_confirmacao: o.mensagem_confirmacao || '',
        delay_segundos: Number(o.delay_segundos) || 0,
        anotacao: o.anotacao || '',
      }));
    } else {
      setVal('autoMenuStepId', evento === 'triage_step' ? 'sub_etapa_1' : 'menu_principal');
      setVal('autoMenuMensagem', 'Olá {{nome}}! Como posso ajudar?\n\n1 - Atendimento\n2 - Suporte');
      setVal('autoMenuDelay', 0);
      setVal('autoMenuInvalida', 'Opção não reconhecida. Digite apenas o número da opção desejada.');
      setVal('autoMenuMaxTent', 3);
      setVal('autoMenuFallbackDepto', '');
      setVal('autoMenuFallbackMsg', 'Vou te encaminhar para nossa equipe de atendimento. Aguarde um instante!');
      this._opcoesForm = this._departamentos.slice(0, 2).map((d, i) => ({
        chave: String(i + 1),
        rotulo: d.nome,
        apelidos: d.nome.toLowerCase(),
        acao_opcao: 'route_department',
        departamento_id: d.id,
        proximo_step_id: '',
        mensagem_confirmacao: 'Encaminhando você para {{departamento}}!',
        delay_segundos: 0,
        anotacao: '',
      }));
    }

    setVal('autoSimplesMensagem', msgAction ? msgAction.mensagem : '');
    setVal('autoSimplesDelay', msgAction ? (Number(msgAction.delay_segundos) || 0) : 0);
    setVal('autoSimplesDepto', routeAction ? routeAction.departamento_id : (this._departamentos[0] ? this._departamentos[0].id : ''));
    setVal('autoSimplesStatus', statusAction ? statusAction.status : 'aguardando_cliente');
    setVal('autoSimplesNota', noteAction ? noteAction.texto : '');
    setChk('autoIaResponderAgora', aiAction ? aiAction.responder_agora !== false : true);

    const errEl = document.getElementById('autoModalErro');
    if (errEl) errEl.textContent = '';

    this.onEventoChange(true);
    this.onAcaoTipoChange();
    this.renderOpcoesMenu();

    const modal = document.getElementById('modalAutomacao');
    if (modal && modal.classList) modal.classList.remove('hidden');
  },

  editarIdx(idx) {
    const r = this._lista[idx];
    if (!r) return;
    this.abrirModal(r);
  },

  fecharModal() {
    const modal = document.getElementById('modalAutomacao');
    if (modal && modal.classList) modal.classList.add('hidden');
  },

  onEventoChange(preservarParar = false) {
    const evEl = document.getElementById('autoEvento');
    const evento = evEl ? evEl.value : 'first_message';
    const blocoCond = document.getElementById('autoBlocoCondicoes');
    const wrapStep = document.getElementById('autoWrapCondStepId');
    const acaoSel = document.getElementById('autoAcaoTipo');
    const pararChk = document.getElementById('autoPararFluxo');

    if (blocoCond && blocoCond.classList) {
      blocoCond.classList.toggle('hidden', evento === 'triage_step');
    }
    if (wrapStep && wrapStep.classList) {
      wrapStep.classList.toggle('hidden', evento !== 'triage_reply');
    }
    if (acaoSel) {
      if (evento === 'triage_step') {
        acaoSel.value = 'start_triage_menu';
        acaoSel.disabled = true;
        this.onAcaoTipoChange();
      } else {
        acaoSel.disabled = false;
      }
    }
    if (!preservarParar && !this._editandoId && pararChk) {
      pararChk.checked = evento !== 'out_of_hours';
    }
    this.onMatchTypeChange();
  },

  onMatchTypeChange() {
    const mt = document.getElementById('autoMatchType');
    const wrap = document.getElementById('autoWrapValores');
    const inp = document.getElementById('autoValores');
    if (wrap && wrap.classList && mt) {
      wrap.classList.toggle('hidden', mt.value === 'any');
    }
    if (inp && mt) {
      inp.placeholder = mt.value === 'regex'
        ? 'Ex.: \\b\\d{4,8}\\b (expressão regular completa)'
        : 'Ex.: boleto, segunda via, pix, pagamento';
    }
  },

  onAcaoTipoChange() {
    const sel = document.getElementById('autoAcaoTipo');
    const tipo = sel ? sel.value : 'start_triage_menu';
    const blocoMenu = document.getElementById('autoBlocoMenu');
    const blocoSimples = document.getElementById('autoBlocoSimples');
    const wrapDepto = document.getElementById('autoWrapSimplesDepto');
    const wrapStatus = document.getElementById('autoWrapSimplesStatus');
    const wrapMsg = document.getElementById('autoWrapSimplesMsg');
    const wrapNota = document.getElementById('autoWrapSimplesNota');
    const wrapIA = document.getElementById('autoWrapSimplesIA');

    if (blocoMenu && blocoMenu.classList) blocoMenu.classList.toggle('hidden', tipo !== 'start_triage_menu');
    if (blocoSimples && blocoSimples.classList) blocoSimples.classList.toggle('hidden', tipo === 'start_triage_menu');
    if (wrapDepto && wrapDepto.classList) wrapDepto.classList.toggle('hidden', tipo !== 'route_department');
    if (wrapStatus && wrapStatus.classList) wrapStatus.classList.toggle('hidden', tipo !== 'set_status');
    if (wrapMsg && wrapMsg.classList) wrapMsg.classList.toggle('hidden', tipo !== 'send_message' && tipo !== 'route_department');
    if (wrapNota && wrapNota.classList) wrapNota.classList.toggle('hidden', tipo !== 'append_contact_note' && tipo !== 'route_department');
    if (wrapIA && wrapIA.classList) wrapIA.classList.toggle('hidden', tipo !== 'activate_ai_copilot');
  },

  inserirVariavel(targetId, variableText) {
    const el = document.getElementById(targetId);
    if (!el) return;
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : String(el.value || '').length;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
    const current = String(el.value || '');
    el.value = current.slice(0, start) + variableText + current.slice(end);
    if (typeof el.focus === 'function') el.focus();
  },

  adicionarOpcao() {
    const nextKey = String(this._opcoesForm.length + 1);
    this._opcoesForm.push({
      chave: nextKey,
      rotulo: '',
      apelidos: '',
      acao_opcao: 'route_department',
      departamento_id: this._departamentos[0] ? this._departamentos[0].id : '',
      proximo_step_id: '',
      mensagem_confirmacao: 'Encaminhando você para {{departamento}}!',
      delay_segundos: 0,
      anotacao: '',
    });
    this.renderOpcoesMenu();
  },

  removerOpcao(idx) {
    this._opcoesForm.splice(idx, 1);
    this.renderOpcoesMenu();
  },

  atualizarOpcao(idx, campo, valor) {
    if (!this._opcoesForm[idx]) return;
    this._opcoesForm[idx][campo] = valor;
    if (campo === 'acao_opcao') {
      if (valor === 'ai_reply') {
        if (this._opcoesForm[idx].responder_agora === undefined) this._opcoesForm[idx].responder_agora = true;
        if (this._opcoesForm[idx].mensagem_confirmacao === 'Encaminhando você para {{departamento}}!') {
          this._opcoesForm[idx].mensagem_confirmacao = '';
        }
        this._opcoesForm[idx].departamento_id = '';
      } else if (valor === 'route_department' && !this._opcoesForm[idx].departamento_id && this._departamentos[0]) {
        this._opcoesForm[idx].departamento_id = this._departamentos[0].id;
      }
      this.renderOpcoesMenu();
    }
  },

  renderOpcoesMenu() {
    const box = document.getElementById('autoListaOpcoes');
    if (!box) return;
    const stepsDisponiveis = this._coletarStepIds(this._editandoId);
    if (!this._opcoesForm.length) {
      box.innerHTML = '<div class="text-xs text-[#7c8394] py-2">Nenhuma opção cadastrada. Clique em "+ Adicionar opção".</div>';
      return;
    }

    const stepDatalist = stepsDisponiveis.map((s) => (
      `<option value="${this.escapeHtml(s.step_id)}">${this.escapeHtml(s.step_id)} — ${this.escapeHtml(s.nome)}</option>`
    )).join('');

    box.innerHTML = `<datalist id="autoStepsDatalist">${stepDatalist}</datalist>` + this._opcoesForm.map((op, idx) => {
      const isSub = op.acao_opcao === 'next_step';
      const isAi = op.acao_opcao === 'ai_reply' || op.acao_opcao === 'activate_ai_copilot';
      const deptOptions = this._departamentos.map((d) => (
        `<option value="${this.escapeHtml(d.id)}" ${String(d.id) === String(op.departamento_id || '') ? 'selected' : ''}>${this.escapeHtml(d.nome)}</option>`
      )).join('');

      let destinoHtml;
      if (isSub) {
        destinoHtml = `<div>
             <label class="block text-[11px] text-[#9ea5b8] mb-1">ID da sub-etapa destino</label>
             <input class="field text-xs" list="autoStepsDatalist" placeholder="Ex.: sub_suporte" value="${this.escapeHtml(op.proximo_step_id || '')}" oninput="automacoes.atualizarOpcao(${idx}, 'proximo_step_id', this.value)">
           </div>`;
      } else if (isAi) {
        destinoHtml = `<div class="space-y-1.5">
             <label class="block text-[11px] text-[#c4b5fd] mb-1">Setor inicial para a IA (opcional)</label>
             <select class="field text-xs" onchange="automacoes.atualizarOpcao(${idx}, 'departamento_id', this.value)">
               <option value="" ${!op.departamento_id ? 'selected' : ''}>Manter departamento atual</option>
               ${deptOptions}
             </select>
             <label class="inline-flex items-center gap-1.5 text-[11px] text-[#d8b4fe] cursor-pointer">
               <input type="checkbox" ${op.responder_agora !== false ? 'checked' : ''} class="accent-[#7138C8]" onchange="automacoes.atualizarOpcao(${idx}, 'responder_agora', this.checked)">
               <span>✨ Responder imediatamente (se confirmação vazia)</span>
             </label>
           </div>`;
      } else {
        destinoHtml = `<div>
             <label class="block text-[11px] text-[#9ea5b8] mb-1">Departamento destino</label>
             <select class="field text-xs" onchange="automacoes.atualizarOpcao(${idx}, 'departamento_id', this.value)">${deptOptions}</select>
           </div>`;
      }

      const confirmPlaceholder = isAi
        ? 'Opcional (deixe vazio para a IA responder na hora)…'
        : 'Encaminhando para {{departamento}}…';

      return `
        <div class="p-3 rounded-xl bg-[#0e1015] border border-white/[0.08] space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <span class="tech-spec text-[11px] text-[#a87ff0] uppercase">Opção #${idx + 1}</span>
            <button type="button" onclick="automacoes.removerOpcao(${idx})" class="text-[11px] text-red-400 hover:underline">Remover</button>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div>
              <label class="block text-[11px] text-[#9ea5b8] mb-1">Tecla</label>
              <input class="field text-xs" placeholder="1" value="${this.escapeHtml(op.chave)}" oninput="automacoes.atualizarOpcao(${idx}, 'chave', this.value)">
            </div>
            <div>
              <label class="block text-[11px] text-[#9ea5b8] mb-1">Rótulo</label>
              <input class="field text-xs" placeholder="Suporte Técnico" value="${this.escapeHtml(op.rotulo)}" oninput="automacoes.atualizarOpcao(${idx}, 'rotulo', this.value)">
            </div>
            <div>
              <label class="block text-[11px] text-[#9ea5b8] mb-1">Ação da opção</label>
              <select class="field text-xs" onchange="automacoes.atualizarOpcao(${idx}, 'acao_opcao', this.value)">
                <option value="route_department" ${!isSub && !isAi ? 'selected' : ''}>Encaminhar departamento</option>
                <option value="next_step" ${isSub ? 'selected' : ''}>Abrir sub-menu</option>
                <option value="ai_reply" ${isAi ? 'selected' : ''}>✨ Resposta por IA</option>
              </select>
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            ${destinoHtml}
            <div>
              <label class="block text-[11px] text-[#9ea5b8] mb-1">Apelidos (separados por vírgula)</label>
              <input class="field text-xs" placeholder="suporte, tecnico, pc" value="${this.escapeHtml(op.apelidos)}" oninput="automacoes.atualizarOpcao(${idx}, 'apelidos', this.value)">
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div>
              <label class="block text-[11px] text-[#9ea5b8] mb-1">Mensagem de confirmação (opcional)</label>
              <input class="field text-xs" placeholder="${confirmPlaceholder}" value="${this.escapeHtml(op.mensagem_confirmacao)}" oninput="automacoes.atualizarOpcao(${idx}, 'mensagem_confirmacao', this.value)">
            </div>
            <div>
              <label class="block text-[11px] text-[#9ea5b8] mb-1">Delay envio (s)</label>
              <input type="number" min="0" max="300" step="1" class="field text-xs" value="${this.escapeHtml(Number(op.delay_segundos) || 0)}" oninput="automacoes.atualizarOpcao(${idx}, 'delay_segundos', this.value)">
            </div>
            <div>
              <label class="block text-[11px] text-[#9ea5b8] mb-1">Anotação no cliente (opcional)</label>
              <input class="field text-xs" placeholder="Ex.: Triagem: Suporte" value="${this.escapeHtml(op.anotacao)}" oninput="automacoes.atualizarOpcao(${idx}, 'anotacao', this.value)">
            </div>
          </div>
        </div>`;
    }).join('');
  },

  async salvar() {
    const getVal = (id) => { const el = document.getElementById(id); return el ? String(el.value || '').trim() : ''; };
    const getChk = (id) => { const el = document.getElementById(id); return Boolean(el && el.checked); };
    const errEl = document.getElementById('autoModalErro');
    if (errEl) errEl.textContent = '';

    const evento = getVal('autoEvento') || 'first_message';
    const matchType = evento === 'triage_step' ? 'any' : (getVal('autoMatchType') || 'any');
    const rawVals = getVal('autoValores');
    const valores = rawVals
      ? (matchType === 'regex'
        ? rawVals.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
        : rawVals.split(',').map((x) => x.trim()).filter(Boolean))
      : [];

    const acaoTipo = getVal('autoAcaoTipo') || 'start_triage_menu';
    const acoes = [];

    const parseDelay = (raw) => {
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? Math.min(300, Math.round(n)) : 0;
    };

    if (acaoTipo === 'start_triage_menu') {
      const opcoes = (this._opcoesForm || []).map((o, idx) => {
        const acaoOpcao = o.acao_opcao === 'next_step'
          ? 'next_step'
          : ((o.acao_opcao === 'ai_reply' || o.acao_opcao === 'activate_ai_copilot') ? 'ai_reply' : 'route_department');
        return {
          chave: String(o.chave || idx + 1).trim(),
          rotulo: String(o.rotulo || '').trim(),
          apelidos: typeof o.apelidos === 'string'
            ? o.apelidos.split(',').map((x) => x.trim()).filter(Boolean)
            : (Array.isArray(o.apelidos) ? o.apelidos : []),
          acao_opcao: acaoOpcao,
          departamento_id: acaoOpcao === 'next_step' ? null : (o.departamento_id || null),
          proximo_step_id: acaoOpcao === 'next_step' ? (String(o.proximo_step_id || '').trim() || null) : null,
          ...(acaoOpcao === 'ai_reply' ? { responder_agora: o.responder_agora !== false } : {}),
          mensagem_confirmacao: String(o.mensagem_confirmacao || '').trim(),
          delay_segundos: parseDelay(o.delay_segundos),
          anotacao: String(o.anotacao || '').trim(),
        };
      });
      acoes.push({
        tipo: 'start_triage_menu',
        step_id: getVal('autoMenuStepId') || 'menu_principal',
        mensagem: getVal('autoMenuMensagem'),
        delay_segundos: parseDelay(getVal('autoMenuDelay')),
        mensagem_invalida: getVal('autoMenuInvalida') || 'Opção não reconhecida. Digite apenas o número da opção desejada.',
        max_tentativas: Math.max(1, Number(getVal('autoMenuMaxTent')) || 3),
        fallback_departamento_id: getVal('autoMenuFallbackDepto') || null,
        fallback_mensagem: getVal('autoMenuFallbackMsg') || 'Vou te encaminhar para nossa equipe de atendimento.',
        opcoes,
      });
    } else if (acaoTipo === 'send_message') {
      acoes.push({
        tipo: 'send_message',
        mensagem: getVal('autoSimplesMensagem'),
        delay_segundos: parseDelay(getVal('autoSimplesDelay')),
      });
    } else if (acaoTipo === 'route_department') {
      acoes.push({ tipo: 'route_department', departamento_id: getVal('autoSimplesDepto') });
      const msgConf = getVal('autoSimplesMensagem');
      if (msgConf) {
        acoes.push({
          tipo: 'send_message',
          mensagem: msgConf,
          delay_segundos: parseDelay(getVal('autoSimplesDelay')),
        });
      }
      const nota = getVal('autoSimplesNota');
      if (nota) acoes.push({ tipo: 'append_contact_note', texto: nota });
    } else if (acaoTipo === 'set_status') {
      acoes.push({ tipo: 'set_status', status: getVal('autoSimplesStatus') || 'aguardando_cliente' });
    } else if (acaoTipo === 'append_contact_note') {
      acoes.push({ tipo: 'append_contact_note', texto: getVal('autoSimplesNota') });
    } else if (acaoTipo === 'activate_ai_copilot') {
      acoes.push({ tipo: 'activate_ai_copilot', responder_agora: getChk('autoIaResponderAgora') });
    }

    if (Array.isArray(this._acoesExtrasForm) && this._acoesExtrasForm.length > 0) {
      this._acoesExtrasForm.forEach((extra) => acoes.push(extra));
    }

    const rawPrio = getVal('autoPrioridade');
    const parsedPrio = rawPrio !== '' ? Number(rawPrio) : 100;
    const payload = {
      nome: getVal('autoNome'),
      descricao: getVal('autoDesc') || null,
      evento,
      prioridade: Number.isFinite(parsedPrio) ? parsedPrio : 100,
      ativo: getChk('autoAtivo'),
      parar_fluxo: getChk('autoPararFluxo'),
      condicoes: {
        canal: getVal('autoCanal') || null,
        match_type: matchType,
        valores,
        departamento_id: getVal('autoCondDepto') || null,
        triage_step_id: evento === 'triage_reply' ? (getVal('autoCondStepId') || null) : null,
        apenas_sem_atendente: true,
      },
      acoes,
    };

    try {
      if (this._editandoId) {
        await window.api(`/api/automations/${encodeURIComponent(this._editandoId)}`, {
          method: 'PUT',
          body: payload,
        });
      } else {
        await window.api('/api/automations', {
          method: 'POST',
          body: payload,
        });
      }
      this.fecharModal();
      await this.carregar();
    } catch (e) {
      if (errEl) errEl.textContent = e.message || 'Erro ao salvar automação';
      else alert('Erro ao salvar automação: ' + e.message);
    }
  },

  // --- Aba Horário de Atendimento & Configurações Globais ---

  renderConfiguracoes() {
    const s = this._settings || this._defaultSettings();
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v == null ? '' : String(v); };

    setChk('autoCfgHabilitado', s.habilitado !== false);
    setChk('autoCfgPausarAtribuida', s.pausar_quando_atribuida !== false);
    setChk('autoCfgHorarioAtivo', s.horario_atendimento && s.horario_atendimento.habilitado);
    setVal('autoCfgFuso', s.fuso_horario || 'America/Sao_Paulo');
    setVal('autoCfgCooldown', s.cooldown_fora_horario_min ?? 60);
    setVal('autoCfgDelayGeral', s.delay_geral_max_segundos !== undefined ? s.delay_geral_max_segundos : 5);

    const grade = document.getElementById('autoGradeHorarios');
    if (!grade) return;
    const dias = (s.horario_atendimento && s.horario_atendimento.dias) || {};
    grade.innerHTML = this._diasSemana.map((d) => {
      const cfg = dias[d.key] || { ativo: false, inicio: '08:00', fim: '18:00' };
      return `
        <div class="flex flex-wrap items-center justify-between gap-3 py-2.5 border-b border-white/[0.06] last:border-b-0">
          <label class="flex items-center gap-2.5 text-xs text-[#F5F5F7] min-w-[140px] cursor-pointer">
            <input type="checkbox" id="autoDiaAtivo_${d.key}" ${cfg.ativo ? 'checked' : ''} class="accent-[#7138C8] rounded">
            <span>${this.escapeHtml(d.label)}</span>
          </label>
          <div class="flex items-center gap-2 text-xs text-[#b4b9c5]">
            <input type="time" id="autoDiaIni_${d.key}" value="${this.escapeHtml(cfg.inicio || '08:00')}" class="field py-1 px-2 text-xs w-28">
            <span>às</span>
            <input type="time" id="autoDiaFim_${d.key}" value="${this.escapeHtml(cfg.fim || '18:00')}" class="field py-1 px-2 text-xs w-28">
          </div>
        </div>`;
    }).join('');
  },

  async salvarConfiguracoes() {
    const getChk = (id) => { const el = document.getElementById(id); return Boolean(el && el.checked); };
    const getVal = (id) => { const el = document.getElementById(id); return el ? String(el.value || '').trim() : ''; };
    const msgEl = document.getElementById('autoCfgMsg');
    if (msgEl) msgEl.textContent = '';

    const dias = {};
    this._diasSemana.forEach((d) => {
      dias[d.key] = {
        ativo: getChk(`autoDiaAtivo_${d.key}`),
        inicio: getVal(`autoDiaIni_${d.key}`) || '08:00',
        fim: getVal(`autoDiaFim_${d.key}`) || '18:00',
      };
    });

    const rawDelayGeral = getVal('autoCfgDelayGeral');
    const parsedDelayGeral = rawDelayGeral !== '' && Number.isFinite(Number(rawDelayGeral))
      ? Math.max(0, Math.min(120, Math.floor(Number(rawDelayGeral))))
      : 5;

    try {
      const res = await window.api('/api/automations/settings', {
        method: 'PUT',
        body: {
          habilitado: getChk('autoCfgHabilitado'),
          pausar_quando_atribuida: getChk('autoCfgPausarAtribuida'),
          fuso_horario: getVal('autoCfgFuso') || 'America/Sao_Paulo',
          cooldown_fora_horario_min: Number(getVal('autoCfgCooldown')) || 0,
          delay_geral_max_segundos: parsedDelayGeral,
          horario_atendimento: {
            habilitado: getChk('autoCfgHorarioAtivo'),
            dias,
          },
        },
      });
      if (res && res.settings) this._settings = res.settings;
      if (window.aiCopilot && typeof window.aiCopilot.carregarStatus === 'function') {
        window.aiCopilot.carregarStatus();
      }
      this._renderStatusGlobal();
      if (msgEl) {
        msgEl.textContent = 'Configurações salvas com sucesso.';
        msgEl.className = 'text-xs text-emerald-400';
      }
    } catch (e) {
      if (msgEl) {
        msgEl.textContent = 'Erro ao salvar: ' + e.message;
        msgEl.className = 'text-xs text-red-400';
      }
    }
  },

  // --- Aba Histórico de Execuções ---

  async carregarLogs() {
    const tbody = document.getElementById('tabelaLogsAutomacao');
    if (!tbody) return;
    try {
      const res = await window.api('/api/automations/logs?limit=100');
      this._logs = (res && res.logs) || [];
      if (!this._logs.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="text-center py-8 text-xs text-[#7c8394]">Nenhuma execução registrada ainda</td></tr>';
        return;
      }
      tbody.innerHTML = this._logs.map((l) => {
        const dt = l.criado_em ? new Date(l.criado_em).toLocaleString('pt-BR') : '—';
        const acoesTxt = Array.isArray(l.acoes_executadas) ? l.acoes_executadas.join(', ') : '';
        const dest = l.departamento_destino_id ? this._nomeDepto(l.departamento_destino_id) : '—';
        const errHtml = l.erro ? `<div class="text-[11px] text-red-400 mt-0.5">${this.escapeHtml(l.erro)}</div>` : '';
        return `
          <tr>
            <td class="text-xs text-[#9ea5b8] whitespace-nowrap">${this.escapeHtml(dt)}</td>
            <td class="text-xs font-medium text-[#F5F5F7]">${this.escapeHtml(l.automation_nome || l.automation_id || '—')}<div class="text-[11px] text-[#7c8394]">${this.escapeHtml(this._eventoLabels[l.evento] || l.evento || '')}</div></td>
            <td class="text-xs text-[#b4b9c5] max-w-[200px] truncate">${this.escapeHtml(l.mensagem_recebida || '(vazio)')}</td>
            <td class="text-xs text-[#b4b9c5]">${this.escapeHtml(acoesTxt)}${errHtml}</td>
            <td class="text-xs text-[#93c5fd]">${this.escapeHtml(dest)}</td>
          </tr>`;
      }).join('');
    } catch (e) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-center py-8 text-xs text-red-400">Erro ao carregar histórico</td></tr>`;
    }
  },

  // --- Modal Simulador Dry-Run ---

  abrirSimulador() {
    this.reiniciarSimulacao();
    const modal = document.getElementById('modalSimulador');
    if (modal && modal.classList) modal.classList.remove('hidden');
  },

  fecharSimulador() {
    const modal = document.getElementById('modalSimulador');
    if (modal && modal.classList) modal.classList.add('hidden');
  },

  reiniciarSimulacao() {
    this._simConv = null;
    this._simContact = null;
    this._simIsNew = true;
    this._simHistorico = [];
    this._renderSimulador(null);
  },

  _renderSimulador(lastResult) {
    const box = document.getElementById('simMensagens');
    const estado = document.getElementById('simEstado');
    if (box) {
      if (!this._simHistorico.length) {
        box.innerHTML = '<div class="text-center py-10 text-xs text-[#7c8394]">Envie uma mensagem abaixo (ex.: "Oi") para testar suas regras e sub-menus em memória.</div>';
      } else {
        box.innerHTML = this._simHistorico.map((m) => {
          if (m.from === 'client') {
            return `<div class="sim-msg sim-msg-in"><div class="text-[10px] text-[#9ea5b8] mb-0.5">Cliente</div><div class="text-xs whitespace-pre-wrap">${this.escapeHtml(m.text)}</div></div>`;
          }
          const delayBadge = Number(m.delay_segundos) > 0
            ? `<span class="ml-1.5 px-1.5 py-0.5 rounded bg-black/25 text-[10px] text-[#d4bbfc]">⏱️ Delay: ${Number(m.delay_segundos)}s</span>`
            : '';
          const randSec = Number(m.random_delay_ms) > 0 ? (Math.round(Number(m.random_delay_ms) / 100) / 10) : 0;
          const randBadge = randSec > 0
            ? `<span class="ml-1.5 px-1.5 py-0.5 rounded bg-emerald-500/20 text-[10px] text-emerald-300">🎲 Anti-ban: ${randSec}s</span>`
            : '';
          return `<div class="sim-msg sim-msg-out"><div class="text-[10px] text-[#e9ddff] mb-0.5 flex items-center flex-wrap">⚡ Automação${delayBadge}${randBadge}</div><div class="text-xs whitespace-pre-wrap">${this.escapeHtml(m.text)}</div></div>`;
        }).join('');
        box.scrollTop = box.scrollHeight;
      }
    }

    if (estado) {
      const conv = this._simConv;
      const deptoNome = (lastResult && lastResult.departamento_nome)
        || (conv && conv.departamento_id ? this._nomeDepto(conv.departamento_id) : 'Atendimento (padrão)');
      const ts = conv && conv.triage_state;
      const regras = (lastResult && lastResult.matchedRules) || [];
      const notas = (lastResult && lastResult.addedNotes) || [];
      estado.innerHTML = `
        <div class="space-y-2.5 text-xs">
          <div>
            <div class="text-[11px] text-[#7c8394]">Departamento atual</div>
            <div class="font-semibold text-[#93c5fd] mt-0.5">${this.escapeHtml(deptoNome)}</div>
          </div>
          <div>
            <div class="text-[11px] text-[#7c8394]">Triagem ativa</div>
            <div class="text-[#F5F5F7] mt-0.5">${ts && ts.active ? `Sim · etapa <strong>${this.escapeHtml(ts.step_id)}</strong>` : 'Não (finalizada ou inativa)'}</div>
            ${ts && Array.isArray(ts.step_history) && ts.step_history.length ? `<div class="text-[11px] text-[#a87ff0] mt-0.5">Caminho: ${this.escapeHtml(ts.step_history.join(' → ') + ' → ' + ts.step_id)}</div>` : ''}
          </div>
          <div>
            <div class="text-[11px] text-[#7c8394]">Regras disparadas neste turno</div>
            <div class="text-[#b4b9c5] mt-0.5">${regras.length ? regras.map((r) => this.escapeHtml(`${r.nome} (${r.evento})`)).join('<br>') : 'Nenhuma regra disparada'}</div>
          </div>
          ${notas.length ? `<div><div class="text-[11px] text-[#7c8394]">Anotações adicionadas</div><div class="text-emerald-400 mt-0.5">${notas.map((n) => this.escapeHtml(n)).join('<br>')}</div></div>` : ''}
        </div>`;
    }
  },

  async enviarSimulacao() {
    const input = document.getElementById('simInput');
    const foraChk = document.getElementById('simForaHorario');
    const nomeEl = document.getElementById('simContatoNome');
    const texto = input ? String(input.value || '').trim() : '';
    if (!texto) return;

    this._simHistorico.push({ from: 'client', text: texto });
    if (input) input.value = '';
    this._renderSimulador(null);

    try {
      const canalEl = document.getElementById('simCanal');
      const rawSimCanal = canalEl ? String(canalEl.value || '').trim().toLowerCase() : 'whatsapp';
      const simCanal = ['whatsapp', 'instagram', 'facebook', 'olx'].includes(rawSimCanal) ? rawSimCanal : 'whatsapp';
      const res = await window.api('/api/automations/simulate', {
        method: 'POST',
        body: {
          message: texto,
          channel: simCanal,
          isNewConversation: this._simIsNew,
          conversation: this._simConv,
          simulateOutOfHours: Boolean(foraChk && foraChk.checked),
          contact: {
            ...(this._simContact || {}),
            channel: simCanal,
            ig_username: simCanal === 'instagram' ? 'cliente.teste' : null,
            nome: (nomeEl && nomeEl.value.trim()) || (this._simContact && this._simContact.nome) || 'Cliente Teste',
            telefone: (this._simContact && this._simContact.telefone) || (simCanal === 'whatsapp' ? '5511999990000' : null),
          },
        },
      });
      const result = res && res.result;
      if (result) {
        this._simConv = result.resultingConversation || this._simConv;
        if (result.resultingContact) this._simContact = result.resultingContact;
        this._simIsNew = false;
        (result.outboundMessages || []).forEach((m) => {
          this._simHistorico.push({
            from: 'bot',
            text: m.text,
            delay_segundos: Number(m.delay_segundos) || 0,
            random_delay_ms: Number(m.random_delay_ms) || 0,
          });
        });
        this._renderSimulador(result);
      }
    } catch (e) {
      this._simHistorico.push({ from: 'bot', text: '[Erro na simulação: ' + e.message + ']' });
      this._renderSimulador(null);
    }
  },
};
