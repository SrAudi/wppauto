/**
 * conversations.js — Caixa compartilhada: lista com foto de perfil, regra nome/número,
 * filtro por status e departamento, indicador de triagem e exclusão (admin).
 */

window.conversations = {
  _lista: [],
  _deptosCarregados: false,

  _getDisplay(c) {
    if (window.chatHelpers && typeof window.chatHelpers.getContactDisplay === 'function') {
      return window.chatHelpers.getContactDisplay(c);
    }
    const nome = c.contato_nome || c.wa_id || 'Contato';
    return { title: nome, subtitle: '', hasName: Boolean(c.contato_nome), initial: nome.charAt(0).toUpperCase(), phoneFormatted: c.telefone || c.wa_id || '' };
  },

  _renderAvatar(c, display) {
    if (window.chatHelpers && typeof window.chatHelpers.renderAvatarHtml === 'function') {
      return window.chatHelpers.renderAvatarHtml({
        contactId: c.contact_id,
        contato_nome: c.contato_nome,
        telefone: c.telefone,
        wa_id: c.wa_id,
        contato_avatar_em: c.contato_avatar_em,
        sizeClass: 'w-10 h-10',
        textClass: 'text-sm',
      });
    }
    return `<div class="w-10 h-10 rounded-full bg-wpp-600/15 border border-wpp-500/25 text-wpp-300 flex items-center justify-center text-sm font-semibold shrink-0">${this.escapeHtml((display.title || 'C').charAt(0).toUpperCase())}</div>`;
  },

  _isAdmin() {
    return Boolean(window.app && window.app.usuario && Number(window.app.usuario.cargo_nivel) >= 3);
  },

  _podeFiltrarDepartamento() {
    return Boolean(window.app && window.app.usuario && Number(window.app.usuario.cargo_nivel) >= 2);
  },

  async _carregarDepartamentosFiltro() {
    const filtroDeptoEl = document.getElementById('filtroDepartamento');
    if (!filtroDeptoEl) return;
    const podeFiltrar = this._podeFiltrarDepartamento();
    if (filtroDeptoEl.classList) {
      filtroDeptoEl.classList.toggle('hidden', !podeFiltrar);
    }
    if (!podeFiltrar || this._deptosCarregados) return;
    try {
      const res = await window.api('/api/departments');
      const deptos = res && Array.isArray(res.departments) ? res.departments : null;
      if (!deptos) return;
      const atual = filtroDeptoEl.value || '';
      filtroDeptoEl.innerHTML = '<option value="">Todos os setores</option>' + deptos.map((d) => (
        `<option value="${this.escapeHtml(d.id)}">${this.escapeHtml(d.nome)}</option>`
      )).join('');
      filtroDeptoEl.value = atual;
      this._deptosCarregados = true;
    } catch (e) { /* ignora em ambiente sem permissão ou mock enxuto */ }
  },

  async carregar() {
    const box = document.getElementById('listaConversas');
    const buscaEl = document.getElementById('buscaConversa');
    const filtroEl = document.getElementById('filtroStatus');
    const filtroDeptoEl = document.getElementById('filtroDepartamento');
    await this._carregarDepartamentosFiltro();

    const busca = buscaEl ? buscaEl.value.toLowerCase().trim() : '';
    const statusFiltro = filtroEl ? filtroEl.value : '';
    const deptoFiltro = (filtroDeptoEl && this._podeFiltrarDepartamento()) ? filtroDeptoEl.value : '';

    try {
      const params = new URLSearchParams();
      params.set('tipo', 'atendimento');
      if (statusFiltro) params.set('status', statusFiltro);
      if (deptoFiltro) params.set('departamento', deptoFiltro);
      const data = await window.api('/api/conversations?' + params.toString());
      let conversas = this._deduplicarPorContato(data.conversations || []);
      if (window.notificacoes && typeof window.notificacoes.sincronizarLista === 'function') {
        window.notificacoes.sincronizarLista(conversas);
      }
      if (busca) {
        conversas = conversas.filter((c) => {
          const disp = this._getDisplay(c);
          const alvo = [c.contato_nome, c.telefone, c.wa_id, disp.title, disp.phoneFormatted, c.departamento_nome, c.assigned_user_nome]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          return alvo.includes(busca);
        });
      }
      this.render(conversas, box);
    } catch (e) {
      box.innerHTML = '<div class="text-center py-10 text-red-400">Erro ao carregar conversas</div>';
    }
  },

  _deduplicarPorContato(lista) {
    if (!Array.isArray(lista) || lista.length <= 1) return lista || [];
    const ranked = [...lista].sort((a, b) => {
      const aOpen = a && a.status !== 'resolvida' ? 1 : 0;
      const bOpen = b && b.status !== 'resolvida' ? 1 : 0;
      if (aOpen !== bOpen) return bOpen - aOpen;
      return Number((b && (b.ultimo_atendimento_em || b.criado_em)) || 0)
        - Number((a && (a.ultimo_atendimento_em || a.criado_em)) || 0);
    });
    const seen = new Set();
    const out = [];
    for (const c of ranked) {
      const ch = (c && ['instagram', 'facebook', 'olx'].includes(c.channel)) ? c.channel : 'whatsapp';
      const keys = [];
      if (c && c.contact_id != null && String(c.contact_id).trim() !== '') keys.push(ch + ':cid:' + String(c.contact_id).trim());
      if (ch === 'whatsapp') {
        const digits = String((c && c.telefone) || '').replace(/\D/g, '');
        if (digits.length >= 8 && digits.length <= 15) keys.push('whatsapp:tel:' + digits);
      } else if (ch === 'instagram' && c && c.ig_user_id != null && String(c.ig_user_id).trim() !== '') {
        keys.push('instagram:ig:' + String(c.ig_user_id).trim());
      } else if (ch === 'facebook' && c && c.fb_psid != null && String(c.fb_psid).trim() !== '') {
        keys.push('facebook:fb:' + String(c.fb_psid).trim());
      } else if (ch === 'olx' && c && c.olx_chat_id != null && String(c.olx_chat_id).trim() !== '') {
        keys.push('olx:olx:' + String(c.olx_chat_id).trim());
      }
      if (!keys.length && c && c.id != null) keys.push(ch + ':conv:' + String(c.id));
      if (keys.some((k) => seen.has(k))) continue;
      keys.forEach((k) => seen.add(k));
      out.push(c);
    }
    return out.sort((a, b) => (
      Number((b && (b.ultimo_atendimento_em || b.criado_em)) || 0)
      - Number((a && (a.ultimo_atendimento_em || a.criado_em)) || 0)
    ));
  },

  _statusEfetivo(c) {
    const raw = (c && c.status) || 'pendente';
    if (raw === 'resolvida') return 'resolvida';
    const hasAgent = Boolean(c && c.assigned_user_id != null && String(c.assigned_user_id).trim() !== '');
    const byAiOrAuto = Boolean(c && (c.ai_auto_reply || (c.triage_state && c.triage_state.active)));
    if (raw === 'aguardando_resposta') return hasAgent ? 'em_atendimento' : 'aguardando_resposta';
    if (byAiOrAuto && !hasAgent) return 'em_triagem';
    if (raw === 'em_atendimento') return hasAgent ? 'em_atendimento' : (byAiOrAuto ? 'em_triagem' : 'pendente');
    if (raw === 'em_triagem') return hasAgent ? 'em_atendimento' : (byAiOrAuto ? 'em_triagem' : 'pendente');
    return raw;
  },

  render(conversas, box) {
    this._lista = this._deduplicarPorContato(conversas || []);
    if (!this._lista.length) {
      box.innerHTML = '<div class="text-center py-14 text-sm text-zinc-500">Nenhuma conversa encontrada</div>';
      return;
    }
    const isAdmin = this._isAdmin();
    const statusMap = {
      pendente: ['Pendente', 'badge-pendente'],
      aguardando_resposta: ['Aguardando resposta', 'badge-aguardando_resposta'],
      em_triagem: ['Em Triagem', 'badge-em_triagem'],
      em_atendimento: ['Em atendimento', 'badge-em_atendimento'],
      aguardando_cliente: ['Aguardando cliente', 'badge-aguardando_cliente'],
      resolvida: ['Resolvida', 'badge-resolvida'],
    };
    box.innerHTML = this._lista.map((c, idx) => {
      const display = this._getDisplay(c);
      const avatarHtml = this._renderAvatar(c, display);
      const ultima = c.ultimo_atendimento_em
        ? new Date(c.ultimo_atendimento_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
        : '';
      const statusEfetivo = this._statusEfetivo(c);
      const [labelStatus, classeStatus] = statusMap[statusEfetivo] || [(statusEfetivo || '').replace('_', ' '), 'badge'];

      let responsavelHtml;
      if (statusEfetivo === 'em_atendimento') {
        const nomeAtend = c.assigned_user_nome || 'Atendente';
        responsavelHtml = `<span class="inline-flex items-center gap-1 text-xs font-medium text-[#93c5fd]"><span class="w-1.5 h-1.5 rounded-full bg-[#60a5fa] shrink-0"></span>Atendido por: ${this.escapeHtml(nomeAtend)}</span>`;
      } else if (statusEfetivo === 'aguardando_resposta') {
        responsavelHtml = '<span class="inline-flex items-center gap-1 text-xs font-medium text-orange-300"><span class="w-1.5 h-1.5 rounded-full bg-orange-400 shrink-0"></span>⚠ Aguardando resposta humana</span>';
      } else if (statusEfetivo === 'em_triagem') {
        const origem = (c.triage_source === 'ia' || c.ai_auto_reply) ? '✨ IA Humanizada' : '⚙ Automação';
        responsavelHtml = `<span class="inline-flex items-center gap-1 text-xs font-medium text-[#d8b4fe]">${this.escapeHtml(origem)} · Em Triagem</span>`;
      } else if (c.assigned_user_nome) {
        responsavelHtml = `<span class="text-xs text-zinc-400">Responsável: ${this.escapeHtml(c.assigned_user_nome)}</span>`;
      } else {
        responsavelHtml = '<span class="text-xs text-zinc-400">Aguardando atendente</span>';
      }

      const deptoHtml = c.departamento_nome
        ? `<span class="badge-dept">${this.escapeHtml(c.departamento_nome)}</span>`
        : '';
      const bizHtml = (c.contato_is_business || display.isBusiness)
        ? '<span class="badge-business" title="Conta WhatsApp Business">Business</span>'
        : '';
      const localUnread = (window.notificacoes && typeof window.notificacoes.getUnreadCount === 'function')
        ? window.notificacoes.getUnreadCount(c.id)
        : 0;
      const unreadCount = Math.max(Math.floor(Number(c.unread_count) || 0), localUnread);
      const unreadBadgeHtml = unreadCount > 0
        ? `<span class="badge-unread-glow" title="${unreadCount} ${unreadCount === 1 ? 'mensagem não visualizada' : 'mensagens não visualizadas'}"><span class="badge-unread-dot"></span>${unreadCount > 99 ? '99+' : unreadCount}</span>`
        : '';
      const rowClasses = unreadCount > 0
        ? 'conversa-item has-unread px-4 py-3 flex items-center gap-3.5 cursor-pointer'
        : 'conversa-item px-4 py-3 flex items-center gap-3.5 cursor-pointer';
      const delBtnHtml = isAdmin
        ? `<button type="button" onclick="event.stopPropagation(); conversations.excluirIdx(${idx})" title="Apagar conversa" aria-label="Apagar conversa" class="conv-del-btn p-1.5 rounded-lg text-[#7c8394] hover:text-red-400 hover:bg-red-500/15 transition shrink-0"><svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg></button>`
        : '';

      return `
        <div class="${rowClasses}" onclick="conversations.abrirIdx(${idx})">
          ${avatarHtml}
          <div class="flex-1 min-w-0">
            <div class="flex justify-between items-center gap-2">
              <div class="flex items-center gap-1.5 min-w-0">
                <div class="font-medium text-sm ${unreadCount > 0 ? 'text-white font-semibold' : 'text-white'} truncate">${this.escapeHtml(display.title)}</div>
                ${bizHtml}
                ${unreadBadgeHtml}
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                ${deptoHtml}
                <span class="badge ${classeStatus}">${this.escapeHtml(labelStatus)}</span>
              </div>
            </div>
            <div class="flex justify-between items-center gap-2 mt-1">
              <div class="truncate">${responsavelHtml}</div>
              <div class="text-[11px] text-zinc-500 shrink-0">${this.escapeHtml(ultima)}</div>
            </div>
          </div>
          ${delBtnHtml}
        </div>`;
    }).join('');
  },

  abrirIdx(idx) {
    const c = (this._lista || [])[idx];
    if (!c) return;
    return this.abrir(c.id);
  },

  async abrir(id) {
    const c = await window.api('/api/conversations/' + encodeURIComponent(id));
    if (window.app && typeof window.app.mostrarSecao === 'function') {
      window.app.mostrarSecao('chat');
    }
    await window.chat.abrir(c.conversation);
  },

  excluirIdx(idx) {
    const c = (this._lista || [])[idx];
    if (!c) return;
    return this.excluir(c.id);
  },

  async excluir(id) {
    if (!id) return;
    if (!confirm('Tem certeza que deseja apagar esta conversa e todas as mensagens? O contato e as anotações serão mantidos.')) {
      return;
    }
    try {
      const res = await window.api('/api/conversations/' + encodeURIComponent(id), { method: 'DELETE' });
      if (window.notificacoes && typeof window.notificacoes.marcarComoLida === 'function') {
        const ids = (res && Array.isArray(res.deleted_ids) && res.deleted_ids.length) ? res.deleted_ids : [id];
        ids.forEach((cid) => window.notificacoes.marcarComoLida(cid));
      }
      await this.carregar();
    } catch (e) {
      alert('Erro ao apagar conversa: ' + e.message);
    }
  },

  escapeHtml(t) {
    const d = document.createElement('div');
    d.textContent = t == null ? '' : String(t);
    return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },
};

// busca e filtros em tempo real
const buscaConvEl = document.getElementById('buscaConversa');
const filtroStatusEl = document.getElementById('filtroStatus');
const filtroDeptoEl = document.getElementById('filtroDepartamento');
if (buscaConvEl) buscaConvEl.addEventListener('input', () => window.conversations.carregar());
if (filtroStatusEl) filtroStatusEl.addEventListener('change', () => window.conversations.carregar());
if (filtroDeptoEl) filtroDeptoEl.addEventListener('change', () => window.conversations.carregar());
