/**
 * dashboard.js — Painel Operacional em tempo real:
 *  - Fila (pendentes, espera média, em triagem, em atendimento, 1ª resposta)
 *  - Impacto da IA Humanizada & Automações (Taxa de Resolução vs Taxa de Transbordo)
 *  - Fluxo de mensagens por canal (WhatsApp, Instagram, Facebook, OLX)
 *  - Horários de pico (00h–23h)
 *  - Ranking de atendimento da equipe e desempenho por departamento
 */

window.dashboard = {
  _period: 'all',
  _refreshTimer: null,

  _esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  _fmtDuration(ms) {
    if (ms == null || !Number.isFinite(Number(ms)) || Number(ms) < 0) return '—';
    const sec = Math.round(Number(ms) / 1000);
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    const remSec = sec % 60;
    if (min < 60) return remSec > 0 ? `${min}m ${remSec}s` : `${min}min`;
    const hrs = Math.floor(min / 60);
    const remMin = min % 60;
    if (hrs < 24) return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
    const days = Math.floor(hrs / 24);
    const remHrs = hrs % 24;
    return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`;
  },

  selecionarPeriodo(period) {
    this._period = period || 'all';
    document.querySelectorAll('#dashPeriodBtns .dash-period-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-period') === this._period);
    });
    this.carregar();
  },

  agendarAtualizacaoSuave() {
    if (!window.app || window.app.secaoAtual !== 'dashboard') return;
    if (this._refreshTimer) return;
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      if (window.app && window.app.secaoAtual === 'dashboard') {
        this.carregar();
      }
    }, 1500);
    if (this._refreshTimer && typeof this._refreshTimer.unref === 'function') {
      this._refreshTimer.unref();
    }
  },

  async carregar() {
    try {
      const qs = this._period && this._period !== 'all'
        ? `?period=${encodeURIComponent(this._period)}`
        : '';
      const data = await window.api('/api/dashboard/stats' + qs);
      const s = data && data.stats ? data.stats : {};
      const fila = s.fila || {};
      const ia = s.iaAutomacao || {};

      const setText = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
      };

      const pendentes = fila.pendentes !== undefined
        ? fila.pendentes
        : ((s.porStatus || []).find((x) => x.status === 'pendente') || { c: 0 }).c;
      const emAtendimento = fila.emAtendimento !== undefined
        ? fila.emAtendimento
        : ((s.porStatus || []).find((x) => x.status === 'em_atendimento') || { c: 0 }).c;
      const emTriagem = fila.emTriagem !== undefined
        ? fila.emTriagem
        : ((s.porStatus || []).find((x) => x.status === 'em_triagem') || { c: 0 }).c;

      setText('statTotalConversas', s.totalConversas ?? 0);
      setText('statPendentes', pendentes);
      setText('statEmTriagem', emTriagem);
      setText('statEmAtendimento', emAtendimento);
      setText('statMsgHoje', s.mensagensHoje ?? 0);
      setText('statPrimeiraResposta', this._fmtDuration(fila.tempoMedioPrimeiraRespostaMs));

      const esperaMedia = this._fmtDuration(fila.tempoMedioEsperaFilaMs);
      const esperaPico = this._fmtDuration(fila.maiorEsperaFilaMs);
      setText(
        'statEsperaFila',
        pendentes > 0 && fila.tempoMedioEsperaFilaMs != null
          ? `Espera média: ${esperaMedia} · Máx: ${esperaPico}`
          : 'Fila livre no momento'
      );
      setText('statTriagemSub', `IA: ${fila.emTriagemIA ?? 0} · Automação: ${fila.emTriagemAutomacao ?? 0}`);
      setText('statAtendentesSub', `${s.atendentesAtivos ?? 0} de ${s.totalUsuarios ?? 0} usuários ativos`);
      setText('statTotalMsgsSub', `Total no período: ${s.totalMensagens ?? 0}`);

      this._renderIaAutomacao(ia);
      this._renderPorCanal(s.porCanal || []);
      this._renderHorariosPico(s.horariosPico || [], s.picoHora || null);
      this._renderRankingEquipe(s.rankingEquipe || [], s);
      this._renderPorDepartamento(s.porDepartamento || []);
      this._renderPorStatus(s.porStatus || []);

      if (s.whatsapp && window.whatsapp) {
        window.whatsapp.atualizarStatus(s.whatsapp);
      }
    } catch (e) {
      console.error('dashboard', e);
    }
  },

  _renderIaAutomacao(ia) {
    const box = document.getElementById('dashIaAutomacao');
    const badge = document.getElementById('dashAutoTotalBadge');
    const total = Number(ia.totalAutomatizadas) || 0;
    if (badge) badge.textContent = `${total} ${total === 1 ? 'conversa' : 'conversas'}`;
    if (!box) return;

    const taxaRes = Number(ia.taxaResolucaoPct) || 0;
    const taxaTransb = Number(ia.taxaTransbordoPct) || 0;
    const emTriagemPct = total > 0 ? Math.max(0, Math.round(((Number(ia.emTriagemAgora) || 0) / total) * 1000) / 10) : 0;

    box.innerHTML = `
      <div class="grid grid-cols-2 gap-3">
        <div class="p-3.5 rounded-xl bg-emerald-500/[0.08] border border-emerald-500/25">
          <div class="text-[11px] text-emerald-300 font-medium">Taxa de Resolução</div>
          <div class="kpi-value text-2xl text-emerald-400 mt-1">${taxaRes.toFixed(1)}%</div>
          <div class="text-[11px] text-[#9ea5b8] mt-0.5">${ia.resolvidasSemHumano || 0} resolvida(s) sem humano</div>
        </div>
        <div class="p-3.5 rounded-xl bg-amber-500/[0.08] border border-amber-500/25">
          <div class="text-[11px] text-amber-300 font-medium">Taxa de Transbordo</div>
          <div class="kpi-value text-2xl text-amber-400 mt-1">${taxaTransb.toFixed(1)}%</div>
          <div class="text-[11px] text-[#9ea5b8] mt-0.5">${ia.transbordadas || 0} passada(s) p/ humano</div>
        </div>
      </div>

      <div class="space-y-1.5">
        <div class="flex justify-between text-[11px] text-[#9ea5b8]">
          <span>Distribuição das conversas automatizadas</span>
          <span>Triagem média: <strong class="text-[#F5F5F7]">${this._fmtDuration(ia.tempoMedioTriagemMs)}</strong></span>
        </div>
        <div class="w-full h-2.5 rounded-full bg-white/[0.06] overflow-hidden flex">
          <div style="width:${Math.min(100, taxaRes)}%" class="bg-emerald-400 h-full transition-all" title="Resolvidas automaticamente: ${taxaRes}%"></div>
          <div style="width:${Math.min(100, taxaTransb)}%" class="bg-amber-400 h-full transition-all" title="Transbordadas para humano: ${taxaTransb}%"></div>
          <div style="width:${Math.min(100, emTriagemPct)}%" class="bg-[#a87ff0] h-full transition-all" title="Em triagem agora: ${emTriagemPct}%"></div>
        </div>
      </div>

      <div class="grid grid-cols-3 gap-2 pt-2 border-t border-white/[0.06] text-xs">
        <div>
          <div class="text-[10px] text-[#7c8394]">Msgs IA Gemini</div>
          <div class="font-semibold text-[#d8b4fe] mt-0.5">${ia.mensagensIA || 0}</div>
        </div>
        <div>
          <div class="text-[10px] text-[#7c8394]">Msgs Automações</div>
          <div class="font-semibold text-[#93c5fd] mt-0.5">${ia.mensagensAutomacao || 0}</div>
        </div>
        <div>
          <div class="text-[10px] text-[#7c8394]">Em triagem agora</div>
          <div class="font-semibold text-[#F5F5F7] mt-0.5">${ia.emTriagemAgora || 0}</div>
        </div>
      </div>`;
  },

  _renderPorCanal(canais) {
    const box = document.getElementById('dashPorCanal');
    const badge = document.getElementById('dashCanalTotalBadge');
    if (!box) return;

    const totalMsgs = canais.reduce((acc, c) => acc + (Number(c.mensagens) || 0), 0);
    if (badge) badge.textContent = `${totalMsgs} msgs`;

    const styles = {
      whatsapp: { bar: 'bg-emerald-400', dot: '#34d399' },
      instagram: { bar: 'bg-pink-400', dot: '#f472b6' },
      facebook: { bar: 'bg-blue-400', dot: '#60a5fa' },
      olx: { bar: 'bg-orange-400', dot: '#fb923c' },
    };

    box.innerHTML = canais.map((c) => {
      const st = styles[c.channel] || { bar: 'bg-[#a87ff0]', dot: '#a87ff0' };
      const pct = Number(c.pct) || 0;
      return `
        <div class="space-y-1">
          <div class="flex items-center justify-between gap-2 text-xs">
            <div class="flex items-center gap-2 min-w-0">
              <span class="w-2 h-2 rounded-full shrink-0" style="background:${st.dot}"></span>
              <span class="font-medium text-[#F5F5F7]">${this._esc(c.label)}</span>
              <span class="text-[11px] text-[#7c8394]">${c.conversas || 0} conv.</span>
            </div>
            <div class="tech-spec text-[11px] text-[#b4b9c5] shrink-0">
              <strong class="text-[#F5F5F7]">${c.mensagens || 0}</strong> msgs
              <span class="text-[#7c8394]">(${c.recebidas || 0}↓ / ${c.enviadas || 0}↑ · ${pct.toFixed(0)}%)</span>
            </div>
          </div>
          <div class="w-full h-2 rounded-full bg-white/[0.06] overflow-hidden">
            <div style="width:${Math.max(pct > 0 ? 3 : 0, Math.min(100, pct))}%" class="${st.bar} h-full rounded-full transition-all"></div>
          </div>
        </div>`;
    }).join('');
  },

  _renderHorariosPico(horarios, picoHora) {
    const box = document.getElementById('dashHorariosPico');
    const badge = document.getElementById('dashPicoBadge');
    if (badge) {
      badge.textContent = picoHora
        ? `🔥 Pico às ${picoHora.label} (${picoHora.recebidas} recebidas / ${picoHora.total} total)`
        : 'Sem mensagens no período';
    }
    if (!box) return;

    const list = Array.isArray(horarios) && horarios.length === 24
      ? horarios
      : Array.from({ length: 24 }, (_, h) => ({ hora: h, label: `${String(h).padStart(2, '0')}h`, recebidas: 0, enviadas: 0, total: 0 }));

    const maxVal = Math.max(1, ...list.map((x) => Number(x.recebidas) || 0));
    box.innerHTML = list.map((slot) => {
      const val = Number(slot.recebidas) || 0;
      const pct = Math.round((val / maxVal) * 100);
      const isPeak = Boolean(picoHora && slot.hora === picoHora.hora && val > 0);
      const showLabel = slot.hora % 2 === 0 || isPeak;
      const tip = `${slot.label}: ${val} recebida(s) · ${slot.enviadas || 0} enviada(s) (${slot.total || 0} total)`;
      return `
        <div class="dash-peak-col" title="${this._esc(tip)}">
          <div class="dash-peak-bar-wrap">
            <div class="dash-peak-bar${isPeak ? ' is-peak' : ''}" style="height:${val > 0 ? Math.max(8, pct) : 3}%"></div>
          </div>
          <span class="dash-peak-lbl${isPeak ? ' text-amber-300 font-semibold' : ''}">${showLabel ? this._esc(slot.label.replace('h', '')) : ''}</span>
        </div>`;
    }).join('');
  },

  _renderRankingEquipe(ranking, stats) {
    const box = document.getElementById('listaAtendentes');
    const resumo = document.getElementById('dashEquipeResumo');
    if (resumo) {
      resumo.textContent = `${stats.atendentesAtivos ?? 0} ativo(s) · ${stats.totalUsuarios ?? 0} usuário(s)`;
    }
    if (!box) return;

    if (!ranking.length) {
      box.innerHTML = '<div class="text-xs text-[#7c8394] py-4 text-center">Nenhum atendente ativo cadastrado</div>';
      return;
    }

    const maxScore = Math.max(1, ...ranking.map((u) => (u.resolvidas || 0) + (u.emAtendimento || 0)));
    box.innerHTML = ranking.map((u, idx) => {
      const score = (u.resolvidas || 0) + (u.emAtendimento || 0);
      const pct = Math.round((score / maxScore) * 100);
      const medal = idx === 0 && score > 0 ? '🥇' : (idx === 1 && score > 0 ? '🥈' : (idx === 2 && score > 0 ? '🥉' : `#${idx + 1}`));
      return `
        <div class="p-3 rounded-xl bg-white/[0.025] border border-white/[0.06] space-y-2">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 min-w-0">
              <span class="tech-spec text-xs font-semibold text-[#c4b5fd] w-6 shrink-0">${medal}</span>
              <span class="text-xs font-medium text-[#F5F5F7] truncate">${this._esc(u.nome)}</span>
            </div>
            <div class="flex items-center gap-2 text-[11px] shrink-0">
              <span class="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">${u.resolvidas || 0} resolv.</span>
              <span class="px-2 py-0.5 rounded-full bg-blue-500/15 text-blue-300 border border-blue-500/30">${u.emAtendimento || 0} agora</span>
            </div>
          </div>
          <div class="w-full h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
            <div style="width:${score > 0 ? Math.max(6, pct) : 0}%" class="h-full bg-gradient-to-r from-[#7138C8] to-[#34d399] rounded-full"></div>
          </div>
          <div class="flex justify-between text-[11px] text-[#7c8394]">
            <span>${u.mensagensEnviadas || 0} msg(s) enviadas</span>
            <span>Resp. média: <strong class="text-[#b4b9c5]">${this._fmtDuration(u.tempoMedioRespostaMs)}</strong></span>
          </div>
        </div>`;
    }).join('');
  },

  _renderPorDepartamento(deptos) {
    const box = document.getElementById('dashPorDepartamento');
    if (!box) return;
    if (!deptos.length) {
      box.innerHTML = '<div class="text-xs text-[#7c8394] py-3">Nenhum departamento cadastrado</div>';
      return;
    }
    box.innerHTML = `
      <table class="clean-table text-xs">
        <thead>
          <tr>
            <th>Setor</th>
            <th class="text-center">Pend.</th>
            <th class="text-center">Triagem</th>
            <th class="text-center">Atend.</th>
            <th class="text-center">Resolv.</th>
            <th class="text-right">1ª Resp.</th>
          </tr>
        </thead>
        <tbody>
          ${deptos.map((d) => `
            <tr>
              <td class="font-medium text-[#F5F5F7]">${this._esc(d.nome)}</td>
              <td class="text-center text-amber-400 font-semibold">${d.pendentes || 0}</td>
              <td class="text-center text-[#d8b4fe]">${d.emTriagem || 0}</td>
              <td class="text-center text-[#60a5fa]">${d.emAtendimento || 0}</td>
              <td class="text-center text-emerald-400">${d.resolvidas || 0}</td>
              <td class="text-right tech-spec text-[#9ea5b8]">${this._fmtDuration(d.tempoMedioPrimeiraRespostaMs)}</td>
            </tr>`).join('')}
        </tbody>
      </table>`;
  },

  _renderPorStatus(porStatus) {
    const box = document.getElementById('graficoStatus');
    if (!box) return;
    const statusNames = {
      pendente: ['Pendente', 'text-amber-400'],
      aguardando_resposta: ['Aguardando resposta', 'text-orange-400'],
      em_triagem: ['Em Triagem', 'text-[#d8b4fe]'],
      em_atendimento: ['Em atendimento', 'text-[#60a5fa]'],
      aguardando_cliente: ['Aguardando', 'text-yellow-300'],
      resolvida: ['Resolvida', 'text-emerald-400'],
    };
    box.innerHTML = porStatus.length
      ? porStatus.map((x) => {
        const [label, color] = statusNames[x.status] || [String(x.status || '').replace('_', ' '), 'text-[#b4b9c5]'];
        return `<div class="p-2 rounded-lg bg-white/[0.025] border border-white/[0.06] flex items-center justify-between gap-2 text-xs"><span class="text-[#b4b9c5] truncate">${this._esc(label)}</span><span class="kpi-value text-sm ${color}">${x.c}</span></div>`;
      }).join('')
      : '<div class="text-xs text-[#7c8394]">Nenhuma conversa registrada</div>';
  },
};
