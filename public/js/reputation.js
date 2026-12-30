/**
 * reputation.js — Painel do Gestor: Reputação de Atendentes (IA Humanizada) & Alertas Contínuos de Espera (SLA).
 */

window.reputationUI = {
  _summary: null,
  _agents: [],
  _config: null,
  _tabAtual: 'equipe',

  _esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  _badgeClass(cls) {
    const map = {
      excelente: ['Excelente', 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'],
      bom: ['Bom', 'bg-[#2563EB]/20 text-[#93c5fd] border-[#2563EB]/40'],
      atencao: ['Atenção', 'bg-amber-500/15 text-amber-300 border-amber-500/40'],
      critico: ['Crítico', 'bg-red-500/20 text-red-300 border-red-500/40'],
      sem_dados: ['Sem avaliações', 'bg-white/[0.06] text-[#9ea5b8] border-white/[0.12]'],
    };
    return map[cls] || map.sem_dados;
  },

  mudarAba(aba) {
    this._tabAtual = aba === 'config' ? 'config' : 'equipe';
    const pEq = document.getElementById('repTab_equipe');
    const pCfg = document.getElementById('repTab_config');
    if (pEq) pEq.classList.toggle('hidden', this._tabAtual !== 'equipe');
    if (pCfg) pCfg.classList.toggle('hidden', this._tabAtual !== 'config');
    document.querySelectorAll('[data-rep-tab]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-rep-tab') === this._tabAtual);
    });
  },

  async carregar() {
    try {
      const data = await window.api('/api/reputation/summary');
      this._summary = data;
      this._agents = data.agents || [];
      this._config = data.config || {};
      this._renderOverview(data.overview || {}, data.waiting_overdue || []);
      this._renderAgents(this._agents);
      this._preencherConfig(this._config);
    } catch (e) {
      const box = document.getElementById('repAgentsList');
      if (box) box.innerHTML = `<div class="card p-5 text-xs text-red-400">${this._esc(e.message || 'Sem permissão para ver reputação')}</div>`;
    }
  },

  handleRealtimeUpdate() {
    if (window.app && window.app.secaoAtual === 'reputacao') {
      this.carregar();
    }
  },

  _renderOverview(ov, waitingOverdue) {
    const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = String(val); };
    set('repMediaGeral', ov.media_geral != null ? `${ov.media_geral}/100` : '—');
    set('repTotalAvaliacoes', ov.total_avaliacoes || 0);
    set('repAlertasConduta', ov.total_alertas_conduta || 0);
    set('repSlaOverdue', ov.overdue_waiting_count || 0);
    set('repAiQuotaHint', `IA hoje: ${ov.daily_ai_used || 0}/${ov.daily_ai_limit || 0}`);

    const waitBox = document.getElementById('repWaitingOverdueBox');
    const waitList = document.getElementById('repWaitingOverdueList');
    if (waitBox && waitList) {
      if (!waitingOverdue.length) {
        waitBox.classList.add('hidden');
      } else {
        waitBox.classList.remove('hidden');
        waitList.innerHTML = waitingOverdue.map((w) => {
          const isCrit = w.severity === 'critical';
          return `
            <button type="button" onclick="conversations.abrir('${this._esc(w.conversationId)}')" class="w-full text-left px-3 py-2 rounded-xl border ${isCrit ? 'bg-red-500/12 border-red-500/40' : 'bg-amber-500/10 border-amber-500/35'} flex items-center justify-between gap-2 hover:brightness-110 transition">
              <span class="text-xs font-medium text-white truncate">⏰ ${this._esc(w.contactName)}</span>
              <span class="tech-spec text-[11px] ${isCrit ? 'text-red-300' : 'text-amber-300'} shrink-0">${w.waitingMinutes} min sem atendimento</span>
            </button>
          `;
        }).join('');
      }
    }
  },

  _renderAgents(agents) {
    const box = document.getElementById('repAgentsList');
    if (!box) return;
    if (!agents.length) {
      box.innerHTML = '<div class="card p-6 text-center text-xs text-[#7c8394]">Nenhum atendente ativo encontrado.</div>';
      return;
    }
    const bar = (label, val) => {
      const n = val != null ? Math.max(0, Math.min(100, Number(val))) : 0;
      const color = n >= 85 ? '#34d399' : (n >= 70 ? '#60a5fa' : (n >= 50 ? '#fbbf24' : '#f87171'));
      return `
        <div>
          <div class="flex justify-between text-[10px] text-[#9ea5b8] mb-0.5"><span>${label}</span><span>${val != null ? n : '—'}</span></div>
          <div class="h-1.5 rounded-full bg-white/[0.06] overflow-hidden"><div style="width:${n}%;background:${color}" class="h-full rounded-full"></div></div>
        </div>
      `;
    };
    box.innerHTML = agents.map((a, idx) => {
      const [clsLabel, clsStyle] = this._badgeClass(a.classificacao);
      const alertHtml = a.alertas_conduta > 0
        ? `<span class="text-[10px] px-2 py-0.5 rounded-full bg-red-500/20 text-red-300 border border-red-500/40">⚠ ${a.alertas_conduta} alerta(s)</span>`
        : '';
      return `
        <div class="card p-4 space-y-3 hover:border-[#7138C8]/45 transition cursor-pointer" onclick="reputationUI.abrirHistoricoIdx(${idx})">
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-2">
                <span class="subtitle-jc text-sm text-white truncate">${this._esc(a.nome)}</span>
                <span class="text-[10px] font-semibold px-2 py-0.5 rounded-full border ${clsStyle}">${clsLabel}</span>
                ${alertHtml}
              </div>
              <div class="text-[11px] text-[#7c8394] mt-0.5">${this._esc(a.cargo_nome || '')}${a.departamento_nome ? ' · ' + this._esc(a.departamento_nome) : ''} · ${a.total_avaliacoes} avaliação(ões)</div>
            </div>
            <div class="text-right shrink-0">
              <div class="kpi-value text-2xl text-white">${a.score_medio != null ? a.score_medio : '—'}</div>
              <div class="text-[10px] text-[#7c8394]">de 100</div>
            </div>
          </div>
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            ${bar('Cordialidade', a.media_cordialidade)}
            ${bar('Clareza', a.media_clareza)}
            ${bar('Resolução', a.media_resolucao)}
            ${bar('Agilidade', a.media_agilidade)}
          </div>
          ${a.ultimo_resumo ? `<div class="text-xs text-[#cbd5e1] bg-white/[0.025] border border-white/[0.06] rounded-lg px-3 py-2">💬 ${this._esc(a.ultimo_resumo)}</div>` : ''}
        </div>
      `;
    }).join('');
  },

  async abrirHistoricoIdx(idx) {
    const agent = this._agents[idx];
    if (!agent) return;
    const modal = document.getElementById('modalRepHistorico');
    const titulo = document.getElementById('repHistTitulo');
    const listEl = document.getElementById('repHistLista');
    if (!modal || !listEl) return;
    if (titulo) titulo.textContent = `Histórico de ${agent.nome}`;
    listEl.innerHTML = '<div class="text-xs text-[#9ea5b8] py-4 text-center">Carregando avaliações…</div>';
    modal.classList.remove('hidden');

    try {
      const res = await window.api(`/api/reputation/agent/${encodeURIComponent(agent.user_id)}?limit=25`);
      const list = (res && res.evaluations) || [];
      if (!list.length) {
        listEl.innerHTML = '<div class="text-xs text-[#7c8394] py-6 text-center">Nenhuma avaliação registrada ainda para este atendente.</div>';
        return;
      }
      listEl.innerHTML = list.map((ev) => {
        const [clsLabel, clsStyle] = this._badgeClass(ev.classificacao);
        const dt = ev.evaluated_at ? new Date(ev.evaluated_at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
        const fortes = (ev.pontos_fortes || []).map((t) => `<span class="px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 text-[10px]">✓ ${this._esc(t)}</span>`).join('');
        const melhorias = (ev.pontos_melhoria || []).map((t) => `<span class="px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-200 text-[10px]">• ${this._esc(t)}</span>`).join('');
        return `
          <div class="p-3 rounded-xl bg-white/[0.03] border ${ev.alerta_conduta ? 'border-red-500/45' : 'border-white/[0.08]'} space-y-2">
            <div class="flex items-center justify-between gap-2">
              <div class="min-w-0">
                <span class="text-xs font-semibold text-white truncate">${this._esc(ev.contact_name || 'Cliente')}</span>
                <span class="text-[10px] text-[#7c8394] ml-1.5">${this._esc(dt)} · ${ev.source === 'ai' ? '✨ IA' : '📊 SLA'}</span>
              </div>
              <span class="text-[10px] font-semibold px-2 py-0.5 rounded-full border ${clsStyle}">${ev.score}/100 · ${clsLabel}</span>
            </div>
            <p class="text-xs text-[#e2e8f0] leading-relaxed">${this._esc(ev.resumo || '')}</p>
            ${ev.alerta_conduta ? `<div class="text-[11px] text-red-200 bg-red-500/15 border border-red-500/35 rounded-lg px-2.5 py-1.5">⚠ Alerta de conduta: ${this._esc(ev.alerta_motivo || 'Revisar atendimento')}</div>` : ''}
            ${(fortes || melhorias) ? `<div class="flex flex-wrap gap-1.5">${fortes}${melhorias}</div>` : ''}
          </div>
        `;
      }).join('');
    } catch (e) {
      listEl.innerHTML = `<div class="text-xs text-red-400 py-4 text-center">${this._esc(e.message || 'Erro ao carregar histórico')}</div>`;
    }
  },

  fecharHistorico() {
    const modal = document.getElementById('modalRepHistorico');
    if (modal) modal.classList.add('hidden');
  },

  _preencherConfig(cfg) {
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v != null ? String(v) : ''; };
    setChk('repCfgEnabled', cfg.reputation_enabled !== false);
    setChk('repCfgUseAi', cfg.reputation_use_ai !== false);
    setVal('repCfgMinMsgs', cfg.min_human_messages ?? 2);
    setVal('repCfgSampleRate', cfg.sample_rate ?? 100);
    setVal('repCfgDailyLimit', cfg.daily_ai_limit ?? 60);
    setChk('slaCfgEnabled', cfg.sla_enabled !== false);
    setVal('slaCfgWaitMin', cfg.sla_wait_minutes ?? 5);
    setVal('slaCfgRepeatMin', cfg.sla_repeat_minutes ?? 3);
    setVal('slaCfgEscalateMin', cfg.sla_escalate_minutes ?? 10);
    setChk('slaCfgBusinessHours', cfg.sla_respect_business_hours !== false);
  },

  async salvarConfig() {
    const msgEl = document.getElementById('repCfgMsg');
    const getChk = (id) => Boolean(document.getElementById(id)?.checked);
    const getNum = (id, def) => Number(document.getElementById(id)?.value ?? def);
    try {
      const res = await window.api('/api/reputation/config', {
        method: 'PUT',
        body: {
          reputation_enabled: getChk('repCfgEnabled'),
          reputation_use_ai: getChk('repCfgUseAi'),
          min_human_messages: getNum('repCfgMinMsgs', 2),
          sample_rate: getNum('repCfgSampleRate', 100),
          daily_ai_limit: getNum('repCfgDailyLimit', 60),
          sla_enabled: getChk('slaCfgEnabled'),
          sla_wait_minutes: getNum('slaCfgWaitMin', 5),
          sla_repeat_minutes: getNum('slaCfgRepeatMin', 3),
          sla_escalate_minutes: getNum('slaCfgEscalateMin', 10),
          sla_respect_business_hours: getChk('slaCfgBusinessHours'),
        },
      });
      this._config = res.config || this._config;
      if (msgEl) {
        msgEl.textContent = 'Configurações de Reputação & SLA salvas com sucesso!';
        msgEl.className = 'text-xs text-emerald-400';
      }
    } catch (e) {
      if (msgEl) {
        msgEl.textContent = e.message || 'Erro ao salvar configurações';
        msgEl.className = 'text-xs text-red-400';
      }
    }
  },
};
