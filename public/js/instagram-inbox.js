/**
 * instagram-inbox.js — Caixa separada do Instagram Direct (window.instagramInbox).
 *
 * Mantém o Instagram Direct isolado da Caixa de Atendimento do WhatsApp,
 * exibindo badge identificador do Instagram, badge glowing de não lidas,
 * busca, filtros por departamento/status e exclusão (admin).
 */

window.instagramInbox = {
  _lista: [],
  _deptFiltroCarregado: false,

  _escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  },

  _isAdmin() {
    return Boolean(window.app && window.app.usuario && Number(window.app.usuario.cargo_nivel) >= 3);
  },

  _podeFiltrarDepto() {
    return Boolean(window.app && window.app.usuario && Number(window.app.usuario.cargo_nivel) >= 2);
  },

  async _carregarFiltroDeptos() {
    const sel = document.getElementById('filtroDepartamentoIG');
    if (!sel) return;
    if (!this._podeFiltrarDepto()) {
      sel.classList.add('hidden');
      return;
    }
    sel.classList.remove('hidden');
    if (this._deptFiltroCarregado) return;
    try {
      const data = await window.api('/api/departments');
      const atual = sel.value;
      sel.innerHTML = '<option value="">Todos os setores</option>' + (data.departments || []).map((d) => (
        `<option value="${this._escapeHtml(d.id)}">${this._escapeHtml(d.nome)}</option>`
      )).join('');
      if (atual) sel.value = atual;
      this._deptFiltroCarregado = true;
    } catch (e) { /* ignora */ }
  },

  async carregar() {
    const box = document.getElementById('listaConversasIG');
    if (!box) return;
    await this._carregarFiltroDeptos();
    try {
      const statusEl = document.getElementById('filtroStatusIG');
      const deptoEl = document.getElementById('filtroDepartamentoIG');
      const buscaEl = document.getElementById('buscaConversaIG');
      const status = statusEl ? statusEl.value : '';
      const departamento = deptoEl && !deptoEl.classList.contains('hidden') ? deptoEl.value : '';
      const params = new URLSearchParams({ channel: 'instagram' });
      if (status) params.set('status', status);
      if (departamento) params.set('departamento', departamento);

      const data = await window.api('/api/conversations?' + params.toString());
      let conversas = data.conversations || [];
      const busca = buscaEl ? buscaEl.value.trim().toLowerCase() : '';
      if (busca) {
        conversas = conversas.filter((c) => {
          const alvo = [
            c.contato_nome,
            c.ig_username ? '@' + c.ig_username : '',
            c.ig_username,
            c.departamento_nome,
            c.assigned_user_nome,
          ].filter(Boolean).join(' ').toLowerCase();
          return alvo.includes(busca);
        });
      }
      this.render(conversas, box);
      this._atualizarBadgeMenu(conversas);
    } catch (e) {
      box.innerHTML = '<div class="text-center py-10 text-red-400">Erro ao carregar conversas do Instagram Direct</div>';
    }
  },

  _atualizarBadgeMenu(lista) {
    const badge = document.getElementById('badgeNaoLidasIG');
    if (!badge) return;
    const total = (lista || []).reduce((acc, c) => acc + Math.max(0, Math.floor(Number(c && c.unread_count) || 0)), 0);
    if (total > 0) {
      badge.textContent = total > 99 ? '99+' : String(total);
      badge.classList.remove('hidden');
    } else {
      badge.textContent = '0';
      badge.classList.add('hidden');
    }
  },

  async atualizarContadorMenu() {
    try {
      const data = await window.api('/api/conversations?channel=instagram');
      this._atualizarBadgeMenu(data.conversations || []);
    } catch (e) { /* ignora */ }
  },

  _getDisplay(c) {
    if (window.chatHelpers && typeof window.chatHelpers.getContactDisplay === 'function') {
      return window.chatHelpers.getContactDisplay({ ...c, channel: 'instagram' });
    }
    const handle = c.ig_username ? '@' + String(c.ig_username).replace(/^@+/, '') : '';
    const title = c.contato_nome || handle || 'Instagram';
    return {
      title,
      subtitle: handle && handle !== title ? handle : '',
      hasName: Boolean(c.contato_nome),
      isInstagram: true,
      initial: String(title).charAt(0).toUpperCase(),
    };
  },

  _renderAvatar(c, display) {
    if (window.chatHelpers && typeof window.chatHelpers.renderAvatarHtml === 'function') {
      return window.chatHelpers.renderAvatarHtml({
        channel: 'instagram',
        contactId: c.contact_id,
        contato_nome: c.contato_nome,
        ig_username: c.ig_username,
        ig_user_id: c.ig_user_id,
        contato_avatar_em: c.contato_avatar_em,
        sizeClass: 'w-10 h-10',
        textClass: 'text-sm',
      });
    }
    return `<div class="w-10 h-10 rounded-full bg-pink-500/20 border border-pink-400/40 text-pink-300 flex items-center justify-center text-sm font-semibold shrink-0">${this._escapeHtml(display.initial || 'I')}</div>`;
  },

  render(conversas, box) {
    this._lista = Array.isArray(conversas) ? conversas : [];
    if (!this._lista.length) {
      box.innerHTML = '<div class="text-center py-14 text-sm text-[#7c8394]">Nenhuma mensagem do Instagram Direct encontrada</div>';
      return;
    }
    const isAdmin = this._isAdmin();
    const statusLabels = {
      pendente: ['Pendente', 'badge-pendente'],
      aguardando_resposta: ['Aguardando resposta', 'badge-aguardando_resposta'],
      em_triagem: ['Em Triagem', 'badge-em_triagem'],
      em_atendimento: ['Em atendimento', 'badge-em_atendimento'],
      aguardando_cliente: ['Aguardando', 'badge-aguardando_cliente'],
      resolvida: ['Resolvida', 'badge-resolvida'],
    };

    box.innerHTML = this._lista.map((c, idx) => {
      const display = this._getDisplay(c);
      const avatarHtml = this._renderAvatar(c, display);
      const st = statusLabels[c.status] || [c.status || 'Pendente', 'badge-pendente'];
      const responsavelTag = c.status === 'em_atendimento'
        ? `<span class="text-[#93c5fd] font-medium">• Atendido por: ${this._escapeHtml(c.assigned_user_nome || 'Atendente')}</span>`
        : (c.status === 'aguardando_resposta'
          ? '<span class="text-orange-300 font-medium">• ⚠ Aguardando resposta humana</span>'
          : (c.status === 'em_triagem'
            ? `<span class="text-[#d8b4fe] font-medium">• ${(c.triage_source === 'ia' || c.ai_auto_reply) ? '✨ IA Humanizada' : '⚙ Automação'}</span>`
            : (c.assigned_user_nome ? `<span>• ${this._escapeHtml(c.assigned_user_nome)}</span>` : '')));
      const unread = Math.max(0, Math.floor(Number(c.unread_count) || 0));
      const hora = c.ultimo_atendimento_em
        ? new Date(c.ultimo_atendimento_em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
        : '';
      const simTag = String(c.ig_user_id || '').startsWith('sim_')
        ? '<span class="tech-spec text-[10px] px-1.5 py-0.5 rounded bg-white/[0.06] text-[#9ea5b8] border border-white/[0.08]">Simulado</span>'
        : '';
      const unreadBadge = unread > 0
        ? `<span class="badge-unread-glow" title="${unread} não lida(s)">${unread > 99 ? '99+' : unread}</span>`
        : '';
      const deleteBtn = isAdmin
        ? `<button type="button" onclick="event.stopPropagation();instagramInbox.excluirPorIndice(${idx})" title="Apagar conversa" class="btn-danger-ghost p-1.5 rounded-lg opacity-70 hover:opacity-100 transition"><svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg></button>`
        : '';

      return `
        <div onclick="instagramInbox.abrirPorIndice(${idx})" class="conversa-item ${unread > 0 ? 'has-unread' : ''} card px-4 py-3 flex items-center justify-between gap-3 cursor-pointer hover:border-pink-500/40 transition">
          <div class="flex items-center gap-3 min-w-0 flex-1">
            ${avatarHtml}
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="subtitle-jc text-sm text-[#F5F5F7] truncate">${this._escapeHtml(display.title)}</span>
                <span class="badge-instagram shrink-0">Instagram</span>
                ${simTag}
              </div>
              <div class="flex items-center gap-2 text-xs text-[#7c8394] mt-0.5 truncate">
                ${display.subtitle ? `<span class="tech-spec text-[11px] text-pink-300/80">${this._escapeHtml(display.subtitle)}</span>` : ''}
                ${c.departamento_nome ? `<span>• ${this._escapeHtml(c.departamento_nome)}</span>` : ''}
                ${responsavelTag}
              </div>
            </div>
          </div>
          <div class="flex items-center gap-2.5 shrink-0">
            ${unreadBadge}
            <span class="badge ${st[1]}">${this._escapeHtml(st[0])}</span>
            ${hora ? `<span class="tech-spec text-[11px] text-[#7c8394]">${this._escapeHtml(hora)}</span>` : ''}
            ${deleteBtn}
          </div>
        </div>
      `;
    }).join('');
  },

  abrirPorIndice(idx) {
    const conv = this._lista[idx];
    if (!conv || !window.chat || typeof window.chat.abrir !== 'function') return;
    window.chat.abrir(conv);
  },

  async excluirPorIndice(idx) {
    const conv = this._lista[idx];
    if (!conv || !conv.id) return;
    const display = this._getDisplay(conv);
    if (!window.confirm(`Apagar a conversa do Instagram Direct com ${display.title}? O contato e suas anotações serão mantidos.`)) {
      return;
    }
    try {
      await window.api(`/api/conversations/${encodeURIComponent(conv.id)}`, { method: 'DELETE' });
      await this.carregar();
    } catch (e) {
      window.alert(e.message || 'Erro ao excluir conversa');
    }
  },
};

document.addEventListener('DOMContentLoaded', () => {
  ['filtroStatusIG', 'filtroDepartamentoIG'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', () => window.instagramInbox.carregar());
  });
  const busca = document.getElementById('buscaConversaIG');
  if (busca) {
    let t = null;
    busca.addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(() => window.instagramInbox.carregar(), 180);
    });
  }
});
