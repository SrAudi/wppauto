/**
 * groups.js — Área dedicada de Grupos do WhatsApp (totalmente separada da Caixa de Atendimento).
 */

window.grupos = {
  _lista: [],

  escapeHtml(t) {
    const d = document.createElement('div');
    d.textContent = t == null ? '' : String(t);
    return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },

  async carregar() {
    const box = document.getElementById('listaGrupos');
    const buscaEl = document.getElementById('buscaGrupo');
    const busca = buscaEl ? buscaEl.value.toLowerCase().trim() : '';

    try {
      const [contactsRes, convsRes] = await Promise.all([
        window.api('/api/contacts?tipo=grupos'),
        window.api('/api/conversations?tipo=grupos').catch(() => ({ conversations: [] })),
      ]);

      const groupContacts = (contactsRes && contactsRes.contacts) || [];
      const groupConvs = (convsRes && convsRes.conversations) || [];
      const convByContactId = new Map();
      groupConvs.forEach((cv) => {
        if (cv && cv.contact_id) convByContactId.set(String(cv.contact_id), cv);
      });

      const merged = groupContacts.map((g) => {
        const cv = convByContactId.get(String(g.id)) || null;
        return {
          contact_id: g.id,
          conversation_id: cv ? cv.id : null,
          wa_id: g.wa_id,
          wa_jid: g.wa_jid || g.wa_id,
          nome: g.group_subject || g.nome || 'Grupo do WhatsApp',
          group_subject: g.group_subject || g.nome || 'Grupo do WhatsApp',
          participants_count: g.participants_count != null ? Number(g.participants_count) : null,
          contato_avatar_em: g.avatar_updated_at || null,
          ultimo_atendimento_em: (cv && cv.ultimo_atendimento_em) || g.atualizado_em || g.criado_em || 0,
          unread_count: (cv && Number(cv.unread_count)) || 0,
          is_group: true,
        };
      });

      // Inclui conversas de grupo cujo contato possa não estar na lista por qualquer razão
      groupConvs.forEach((cv) => {
        if (!cv || !cv.contact_id) return;
        if (!merged.some((m) => String(m.contact_id) === String(cv.contact_id))) {
          merged.push({
            contact_id: cv.contact_id,
            conversation_id: cv.id,
            wa_id: cv.wa_id,
            wa_jid: cv.wa_jid || cv.wa_id,
            nome: cv.group_subject || cv.contato_nome || 'Grupo do WhatsApp',
            group_subject: cv.group_subject || cv.contato_nome || 'Grupo do WhatsApp',
            participants_count: cv.participants_count ?? null,
            contato_avatar_em: cv.contato_avatar_em || null,
            ultimo_atendimento_em: cv.ultimo_atendimento_em || 0,
            unread_count: Number(cv.unread_count) || 0,
            is_group: true,
          });
        }
      });

      merged.sort((a, b) => {
        const diff = Number(b.ultimo_atendimento_em || 0) - Number(a.ultimo_atendimento_em || 0);
        if (diff !== 0) return diff;
        return String(a.nome || '').localeCompare(String(b.nome || ''), 'pt-BR');
      });

      const filtered = busca
        ? merged.filter((g) => String(g.nome || '').toLowerCase().includes(busca))
        : merged;

      this.render(filtered, box);
    } catch (e) {
      if (box) box.innerHTML = '<div class="text-center py-10 text-red-400 text-sm">Erro ao carregar grupos</div>';
    }
  },

  render(lista, box) {
    this._lista = lista || [];
    if (!box) return;
    if (!this._lista.length) {
      box.innerHTML = `
        <div class="card p-8 text-center space-y-3">
          <div class="text-sm font-medium text-[#F5F5F7]">Nenhum grupo sincronizado ainda</div>
          <p class="text-xs text-[#7c8394]">Clique em <strong>Sincronizar grupos</strong> para carregar os grupos da conta WhatsApp conectada.</p>
          <div class="pt-1">
            <button type="button" onclick="grupos.sincronizar()" class="btn-primary px-4 py-2 text-xs">Sincronizar grupos</button>
          </div>
        </div>`;
      return;
    }

    const helpers = window.chatHelpers;
    box.innerHTML = this._lista.map((g, idx) => {
      const avatarHtml = helpers && typeof helpers.renderAvatarHtml === 'function'
        ? helpers.renderAvatarHtml({
            contactId: g.contact_id,
            nome: g.nome,
            group_subject: g.group_subject,
            participants_count: g.participants_count,
            wa_id: g.wa_id,
            wa_jid: g.wa_jid,
            is_group: true,
            contato_avatar_em: g.contato_avatar_em,
            sizeClass: 'w-10 h-10',
            textClass: 'text-sm',
          })
        : '';
      const partTxt = g.participants_count != null && g.participants_count > 0
        ? `${g.participants_count} ${g.participants_count === 1 ? 'participante' : 'participantes'}`
        : 'Grupo do WhatsApp';
      const ultima = g.ultimo_atendimento_em
        ? new Date(g.ultimo_atendimento_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
        : '';
      const localUnread = (g.conversation_id && window.notificacoes && typeof window.notificacoes.getUnreadCount === 'function')
        ? window.notificacoes.getUnreadCount(g.conversation_id)
        : 0;
      const unreadCount = Math.max(Math.floor(Number(g.unread_count) || 0), localUnread);
      const unreadBadgeHtml = unreadCount > 0
        ? `<span class="badge-unread-glow" title="${unreadCount} ${unreadCount === 1 ? 'mensagem não visualizada' : 'mensagens não visualizadas'}"><span class="badge-unread-dot"></span>${unreadCount > 99 ? '99+' : unreadCount}</span>`
        : '';
      const rowClasses = unreadCount > 0
        ? 'conversa-item has-unread px-4 py-3 flex items-center gap-3.5 cursor-pointer'
        : 'conversa-item px-4 py-3 flex items-center gap-3.5 cursor-pointer';

      return `
        <div class="${rowClasses}" onclick="grupos.abrirIdx(${idx})">
          ${avatarHtml}
          <div class="flex-1 min-w-0">
            <div class="flex justify-between items-center gap-2">
              <div class="flex items-center gap-1.5 min-w-0">
                <div class="font-medium text-sm text-white truncate">${this.escapeHtml(g.nome)}</div>
                ${unreadBadgeHtml}
              </div>
              <span class="badge-group">Grupo</span>
            </div>
            <div class="flex justify-between items-center gap-2 mt-1">
              <div class="text-xs text-zinc-400 truncate">${this.escapeHtml(partTxt)}</div>
              <div class="text-[11px] text-zinc-500 shrink-0">${this.escapeHtml(ultima)}</div>
            </div>
          </div>
        </div>`;
    }).join('');
  },

  async abrirIdx(idx) {
    const g = (this._lista || [])[idx];
    if (!g) return;
    return this.abrirPorContato(g.contact_id);
  },

  async abrirPorContato(contactId) {
    if (!contactId) return;
    try {
      const res = await window.api('/api/conversations/group', {
        method: 'POST',
        body: { contact_id: contactId },
      });
      if (res && res.conversation && window.chat) {
        await window.chat.abrir(res.conversation);
        if (window.app && typeof window.app.mostrarSecao === 'function') {
          window.app.mostrarSecao('chat');
        }
      }
    } catch (e) {
      alert('Erro ao abrir grupo: ' + e.message);
    }
  },

  async sincronizar() {
    const msgEl = document.getElementById('gruposMsg');
    if (msgEl) {
      msgEl.textContent = 'Sincronizando grupos do WhatsApp…';
      msgEl.className = 'text-xs text-[#93c5fd]';
    }
    try {
      const res = await window.api('/api/contacts/sync-whatsapp', { method: 'POST', body: {} });
      if (msgEl) {
        msgEl.textContent = `Sincronizado: ${res.syncedGroups || 0} grupo(s) e ${res.updatedBusinessContacts || 0} contato(s) Business atualizados.`;
        msgEl.className = 'text-xs text-emerald-400';
      }
      await this.carregar();
    } catch (e) {
      if (msgEl) {
        msgEl.textContent = 'Erro ao sincronizar: ' + e.message;
        msgEl.className = 'text-xs text-red-400';
      }
    }
  },
};

const buscaGrupoEl = document.getElementById('buscaGrupo');
if (buscaGrupoEl) buscaGrupoEl.addEventListener('input', () => window.grupos.carregar());
