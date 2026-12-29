/**
 * contact-engagement.js — Card de Nível de Engajamento + Gráfico SVG de Acessos (30d / 6m)
 * exibido no Perfil do Contato (aba Contatos e painel lateral do Chat).
 */

window.contactEngagement = {
  _state: {}, // containerId -> { contactId, data, range }

  _esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  _formatRelativeDate(ts) {
    if (!ts) return 'Sem registros';
    const d = new Date(Number(ts));
    if (Number.isNaN(d.getTime())) return 'Sem registros';
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${dd}/${mm} às ${hh}:${mi}`;
  },

  clear(containerId) {
    const el = document.getElementById(containerId);
    if (el) {
      el.innerHTML = '';
      if (el.classList) el.classList.add('hidden');
    }
    delete this._state[containerId];
  },

  setRange(containerId, range) {
    const st = this._state[containerId];
    if (!st || !st.data) return;
    st.range = range === '6m' ? '6m' : '30d';
    this._render(containerId, st.data, st.range);
  },

  async loadAndRender(containerId, contactId, isGroup = false) {
    const el = document.getElementById(containerId);
    if (!el) return;
    if (!contactId || isGroup) {
      this.clear(containerId);
      return;
    }

    if (el.classList) el.classList.remove('hidden');
    el.innerHTML = `
      <div class="p-3.5 rounded-xl bg-white/[0.025] border border-white/[0.08] space-y-2 animate-pulse">
        <div class="flex items-center justify-between">
          <div class="h-3.5 w-28 rounded bg-white/10"></div>
          <div class="h-3.5 w-16 rounded bg-white/10"></div>
        </div>
        <div class="h-2 w-full rounded-full bg-white/[0.06]"></div>
        <div class="h-24 w-full rounded-lg bg-white/[0.04]"></div>
      </div>
    `;

    const reqContactId = String(contactId);
    this._state[containerId] = { contactId: reqContactId, data: null, range: '30d' };

    try {
      const res = await window.api(`/api/contacts/${encodeURIComponent(reqContactId)}/engagement`);
      // Evita race condition se o usuário trocou de contato enquanto carregava
      const current = this._state[containerId];
      if (!current || current.contactId !== reqContactId) return;

      const eng = res && res.engagement ? res.engagement : null;
      if (!eng) {
        this.clear(containerId);
        return;
      }
      current.data = eng;
      this._render(containerId, eng, current.range);
    } catch (e) {
      el.innerHTML = `
        <div class="p-3 rounded-xl bg-white/[0.02] border border-white/[0.07] text-[11px] text-[#7c8394] text-center">
          Não foi possível carregar o gráfico de engajamento.
        </div>
      `;
    }
  },

  _buildSvgChart(series, range, accentColor, containerId) {
    const items = Array.isArray(series) ? series : [];
    const width = 320;
    const height = 112;
    const padTop = 16;
    const padBottom = 22;
    const padX = 6;
    const chartH = height - padTop - padBottom;
    const chartW = width - padX * 2;
    const maxVal = Math.max(1, ...items.map((p) => Number(p.count) || 0));
    const gradId = `engGrad_${containerId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

    const n = items.length || 1;
    const step = chartW / n;
    const barW = range === '6m'
      ? Math.min(28, Math.max(14, step * 0.52))
      : Math.max(3, Math.min(8, step * 0.68));

    const gridLines = [0.25, 0.5, 0.75, 1].map((f) => {
      const y = (padTop + chartH - chartH * f).toFixed(1);
      return `<line x1="${padX}" y1="${y}" x2="${width - padX}" y2="${y}" stroke="rgba(255,255,255,0.06)" stroke-dasharray="2 3" />`;
    }).join('');

    const bars = items.map((p, idx) => {
      const val = Number(p.count) || 0;
      const barH = val > 0 ? Math.max(4, (val / maxVal) * chartH) : 2;
      const x = (padX + idx * step + (step - barW) / 2).toFixed(1);
      const y = (padTop + chartH - barH).toFixed(1);
      const fill = val > 0 ? `url(#${gradId})` : 'rgba(255,255,255,0.07)';
      const tip = `${this._esc(p.label)}: ${val} ${val === 1 ? 'acesso' : 'acessos'}`;
      const valLabel = (range === '6m' && val > 0)
        ? `<text x="${(Number(x) + barW / 2).toFixed(1)}" y="${(Number(y) - 4).toFixed(1)}" text-anchor="middle" fill="#cbd5e1" font-size="9" font-family="monospace">${val}</text>`
        : '';
      return `
        <g>
          <rect x="${x}" y="${y}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="${range === '6m' ? 4 : 2}" fill="${fill}">
            <title>${tip}</title>
          </rect>
          ${valLabel}
        </g>
      `;
    }).join('');

    let xLabels = '';
    if (range === '6m') {
      xLabels = items.map((p, idx) => {
        const cx = (padX + idx * step + step / 2).toFixed(1);
        return `<text x="${cx}" y="${height - 5}" text-anchor="middle" fill="#7c8394" font-size="9">${this._esc(p.label)}</text>`;
      }).join('');
    } else if (items.length > 0) {
      const pickIdx = [0, Math.floor(items.length / 2), items.length - 1];
      xLabels = pickIdx.map((idx, pos) => {
        const p = items[idx];
        const cx = (padX + idx * step + step / 2).toFixed(1);
        const anchor = pos === 0 ? 'start' : (pos === 2 ? 'end' : 'middle');
        return `<text x="${cx}" y="${height - 5}" text-anchor="${anchor}" fill="#7c8394" font-size="9">${this._esc(p.label)}</text>`;
      }).join('');
    }

    return `
      <svg viewBox="0 0 ${width} ${height}" class="w-full h-28 overflow-visible" role="img" aria-label="Gráfico de acessos do contato">
        <defs>
          <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${this._esc(accentColor)}" stop-opacity="0.95" />
            <stop offset="100%" stop-color="#2563EB" stop-opacity="0.65" />
          </linearGradient>
        </defs>
        ${gridLines}
        ${bars}
        ${xLabels}
      </svg>
    `;
  },

  _render(containerId, eng, range) {
    const el = document.getElementById(containerId);
    if (!el) return;

    const lvl = eng.level || { number: 1, label: 'Novo', color: '#94a3b8', progress_pct: 0, sessions_to_next: 2, next_level_label: 'Ocasional' };
    const total = Number(eng.total_sessions) || 0;
    const sessions30d = Number(eng.sessions_last_30d) || 0;
    const series = range === '6m' ? eng.series_6m : eng.series_30d;
    const svg = this._buildSvgChart(series, range, lvl.color || '#a87ff0', containerId);

    const progressText = lvl.next_level_label
      ? `Faltam ${lvl.sessions_to_next} ${lvl.sessions_to_next === 1 ? 'acesso' : 'acessos'} para ${this._esc(lvl.next_level_label)}`
      : 'Nível máximo atingido ★';

    const safeCid = this._esc(containerId);
    const activeBtn = 'bg-[#7138C8]/25 text-[#e9d5ff] border-[#7138C8]/50';
    const idleBtn = 'bg-white/[0.03] text-[#8f96a8] border-white/[0.08] hover:text-white';

    el.innerHTML = `
      <div class="p-3.5 rounded-xl bg-white/[0.025] border border-white/[0.08] space-y-3">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border" style="color:${this._esc(lvl.color)}; border-color:${this._esc(lvl.color)}44; background:${this._esc(lvl.color)}18;">
              <span class="w-1.5 h-1.5 rounded-full" style="background:${this._esc(lvl.color)}"></span>
              Nível ${Number(lvl.number) || 1} · ${this._esc(lvl.label)}
            </span>
          </div>
          <span class="tech-spec text-[11px] text-[#cbd5e1] shrink-0">${total} ${total === 1 ? 'acesso' : 'acessos'}</span>
        </div>

        <div class="space-y-1">
          <div class="w-full h-1.5 rounded-full bg-white/[0.07] overflow-hidden">
            <div class="h-full rounded-full transition-all duration-500" style="width:${Math.max(4, Number(lvl.progress_pct) || 0)}%; background: linear-gradient(90deg, ${this._esc(lvl.color)}, #2563EB);"></div>
          </div>
          <div class="flex items-center justify-between text-[10px] text-[#7c8394]">
            <span>${progressText}</span>
            <span>${sessions30d} nos últimos 30d</span>
          </div>
        </div>

        <div class="pt-1 border-t border-white/[0.06]">
          <div class="flex items-center justify-between gap-2 mb-1.5">
            <span class="tech-spec text-[10px] uppercase tracking-wider text-[#9ea5b8]">Acessos ao chat</span>
            <div class="inline-flex items-center gap-1">
              <button type="button" onclick="contactEngagement.setRange('${safeCid}', '30d')" class="px-2 py-0.5 rounded-md text-[10px] border transition ${range === '30d' ? activeBtn : idleBtn}">30 dias</button>
              <button type="button" onclick="contactEngagement.setRange('${safeCid}', '6m')" class="px-2 py-0.5 rounded-md text-[10px] border transition ${range === '6m' ? activeBtn : idleBtn}">6 meses</button>
            </div>
          </div>
          ${svg}
        </div>

        <div class="grid grid-cols-2 gap-2 pt-2 border-t border-white/[0.06] text-[10px]">
          <div class="bg-white/[0.02] rounded-lg px-2.5 py-1.5">
            <div class="text-[#7c8394]">Último acesso</div>
            <div class="text-[#e2e8f0] font-medium mt-0.5 truncate">${this._esc(this._formatRelativeDate(eng.last_interaction_at))}</div>
          </div>
          <div class="bg-white/[0.02] rounded-lg px-2.5 py-1.5">
            <div class="text-[#7c8394]">Dia mais frequente</div>
            <div class="text-[#e2e8f0] font-medium mt-0.5 truncate">${this._esc(eng.peak_weekday || '—')}</div>
          </div>
        </div>
      </div>
    `;
  },
};
