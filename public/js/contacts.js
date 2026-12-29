/**
 * contacts.js — Contatos individuais (com suporte a WhatsApp Business), aba separada de Grupos,
 * drawer completo de perfil/anotações (paridade com o chat), envio direto de mensagem,
 * sincronização sob demanda e importação .txt.
 */

window.contatos = {
  _lista: [],
  _listaIndividuais: [],
  _listaGrupos: [],
  _abaAtual: 'individual',
  _editandoId: null,
  _editandoGrupo: false,
  _editandoContato: null,
  _deptosCarregados: false,
  _dirtyFields: new Set(),
  _uiBound: false,

  _bindUiOnce() {
    if (this._uiBound) return;
    this._uiBound = true;
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', (ev) => {
        if (ev && ev.key === 'Escape' && this._editandoId) {
          this.fecharDrawer();
        }
      });
    }
    ['cEditNome', 'cEditTelefone', 'cEditEmail', 'cEditEmpresa', 'cEditDepto', 'cEditNotas'].forEach((fieldId) => {
      const el = document.getElementById(fieldId);
      if (el && typeof el.addEventListener === 'function') {
        const markDirty = () => this._dirtyFields.add(fieldId);
        el.addEventListener('input', markDirty);
        el.addEventListener('change', markDirty);
      }
    });
  },

  mostrarAba(aba) {
    this._abaAtual = aba === 'grupos' ? 'grupos' : 'individual';
    ['individual', 'grupos'].forEach((k) => {
      const tab = document.getElementById('contatosTab-' + k);
      const pane = document.getElementById('contatosPane-' + k);
      if (tab && tab.classList) tab.classList.toggle('active', k === this._abaAtual);
      if (pane && pane.classList) pane.classList.toggle('hidden', k !== this._abaAtual);
    });
  },

  async carregar() {
    this._bindUiOnce();
    try {
      const data = await window.api('/api/contacts');
      const all = data.contacts || [];
      const buscaEl = document.getElementById('buscaContato');
      const busca = buscaEl ? buscaEl.value.toLowerCase().trim() : '';

      const isGrp = (c) => Boolean(c && (c.is_group || String(c.wa_jid || c.wa_id || '').endsWith('@g.us')));
      const filtered = busca
        ? all.filter((c) => [c.nome, c.group_subject, c.business_name, c.telefone, c.wa_id, c.empresa]
          .filter(Boolean).join(' ').toLowerCase().includes(busca))
        : all;

      this._listaIndividuais = filtered.filter((c) => !isGrp(c));
      this._listaGrupos = filtered.filter((c) => isGrp(c));
      this._lista = this._listaIndividuais;

      const cntInd = document.getElementById('contatosCountInd');
      const cntGrp = document.getElementById('contatosCountGrp');
      if (cntInd) cntInd.textContent = String(this._listaIndividuais.length);
      if (cntGrp) cntGrp.textContent = String(this._listaGrupos.length);

      this._renderIndividuais();
      this._renderGrupos();
    } catch (e) { alert('Erro ao carregar contatos'); }
  },

  _renderIndividuais() {
    const t = document.getElementById('tabelaContatos');
    if (!t) return;
    const helpers = window.chatHelpers;
    t.innerHTML = this._listaIndividuais.length
      ? this._listaIndividuais.map((c, idx) => {
        const disp = helpers
          ? helpers.getContactDisplay(c)
          : { title: c.nome || c.business_name || c.telefone || c.wa_id, phoneFormatted: c.telefone || c.wa_id, hasName: Boolean(c.nome), isBusiness: Boolean(c.is_business) };
        const avatarHtml = helpers
          ? helpers.renderAvatarHtml({
            contactId: c.id,
            nome: c.nome,
            channel: c.channel,
            ig_username: c.ig_username,
            ig_user_id: c.ig_user_id,
            business_name: c.business_name,
            is_business: c.is_business,
            telefone: c.telefone,
            wa_id: c.wa_id,
            contato_avatar_em: c.avatar_updated_at,
            sizeClass: 'w-8 h-8',
            textClass: 'text-xs',
          })
          : '';
        const numeroCol = c.channel === 'instagram'
          ? (c.ig_username ? '@' + String(c.ig_username).replace(/^@+/, '') : (c.telefone || 'Instagram'))
          : (c.channel === 'facebook'
            ? (c.telefone || 'Facebook Messenger')
            : (c.channel === 'olx'
              ? (c.olx_ad_title ? `OLX: ${c.olx_ad_title}` : 'OLX Chat')
              : (disp.phoneFormatted || c.telefone || c.wa_id || '—')));
        const channelBadge = c.channel === 'instagram'
          ? '<span class="badge-instagram ml-1">Instagram</span>'
          : (c.channel === 'facebook'
            ? '<span class="badge-facebook ml-1">Facebook</span>'
            : (c.channel === 'olx'
              ? '<span class="badge-olx ml-1">OLX</span>'
              : ''));
        const bizBadge = (c.is_business || disp.isBusiness)
          ? '<span class="badge-business ml-1.5" title="Conta WhatsApp Business">Business</span>'
          : '';
        const catInfo = c.business_category
          ? `<div class="text-[11px] text-[#7c8394] truncate max-w-[260px]">${this.escapeHtml(c.business_category)}</div>`
          : '';
        const notaPreview = c.anotacoes
          ? `<div class="text-[11px] text-[#a87ff0] truncate max-w-[260px] mt-0.5" title="${this.escapeHtml(c.anotacoes)}">📝 ${this.escapeHtml(c.anotacoes)}</div>`
          : '';
        return `
        <tr>
          <td class="font-medium text-white">
            <div class="flex items-center gap-2.5 min-w-0">
              ${avatarHtml}
              <div class="min-w-0">
                <div class="flex items-center flex-wrap gap-1 min-w-0">
                  <span class="truncate">${this.escapeHtml(disp.title)}</span>${channelBadge}${bizBadge}
                </div>
                ${catInfo}
                ${notaPreview}
              </div>
            </div>
          </td>
          <td class="text-[#b4b9c5] tech-spec text-sm">${this.escapeHtml(numeroCol)}</td>
          <td class="text-zinc-400">${this.escapeHtml(c.departamento_nome || '—')}</td>
          <td class="text-right whitespace-nowrap">
            <button type="button" onclick="contatos.enviarMensagemIdx(${idx})" class="px-2.5 py-1 text-xs font-medium text-[#d4bbfc] bg-[#7138C8]/20 border border-[#7138C8]/40 hover:bg-[#7138C8]/35 hover:text-white rounded-lg transition mr-1">Enviar mensagem</button>
            <button type="button" onclick="contatos.editarIdx(${idx})" class="px-2.5 py-1 text-xs text-[#b4b9c5] hover:text-white hover:bg-white/[0.08] rounded-lg transition">Editar perfil</button>
          </td>
        </tr>`;
      }).join('')
      : '<tr><td colspan="4" class="text-center py-10 text-zinc-500 text-sm">Nenhum contato individual registrado</td></tr>';
  },

  _renderGrupos() {
    const t = document.getElementById('tabelaContatosGrupos');
    if (!t) return;
    const helpers = window.chatHelpers;
    t.innerHTML = this._listaGrupos.length
      ? this._listaGrupos.map((g, idx) => {
        const subject = g.group_subject || g.nome || 'Grupo do WhatsApp';
        const avatarHtml = helpers
          ? helpers.renderAvatarHtml({
            contactId: g.id,
            nome: subject,
            group_subject: subject,
            participants_count: g.participants_count,
            wa_id: g.wa_id,
            wa_jid: g.wa_jid,
            is_group: true,
            contato_avatar_em: g.avatar_updated_at,
            sizeClass: 'w-8 h-8',
            textClass: 'text-xs',
          })
          : '';
        const partTxt = g.participants_count != null && g.participants_count > 0
          ? `${g.participants_count} ${g.participants_count === 1 ? 'participante' : 'participantes'}`
          : '—';
        const notaPreview = g.anotacoes
          ? `<div class="text-[11px] text-[#a87ff0] truncate max-w-[260px] mt-0.5" title="${this.escapeHtml(g.anotacoes)}">📝 ${this.escapeHtml(g.anotacoes)}</div>`
          : '';
        return `
        <tr>
          <td class="font-medium text-white">
            <div class="flex items-center gap-2.5 min-w-0">
              ${avatarHtml}
              <div class="min-w-0">
                <div class="truncate">${this.escapeHtml(subject)}</div>
                ${notaPreview}
              </div>
            </div>
          </td>
          <td class="text-[#93c5fd] text-xs">${this.escapeHtml(partTxt)}</td>
          <td class="text-right whitespace-nowrap">
            <button type="button" onclick="contatos.abrirGrupoIdx(${idx})" class="px-2.5 py-1 text-xs font-medium text-[#93c5fd] bg-[#2563EB]/15 border border-[#2563EB]/35 hover:bg-[#2563EB]/30 hover:text-white rounded-lg transition mr-1">Enviar mensagem</button>
            <button type="button" onclick="contatos.editarGrupoIdx(${idx})" class="px-2.5 py-1 text-xs text-[#b4b9c5] hover:text-white hover:bg-white/[0.08] rounded-lg transition">Editar perfil</button>
          </td>
        </tr>`;
      }).join('')
      : '<tr><td colspan="3" class="text-center py-10 text-zinc-500 text-sm">Nenhum grupo sincronizado. Clique em "Sincronizar WhatsApp" acima.</td></tr>';
  },

  async enviarMensagemIdx(idx) {
    const c = (this._listaIndividuais || [])[idx];
    if (!c) return;
    return this.enviarMensagemPorContato(c.id);
  },

  async abrirGrupoIdx(idx) {
    const g = (this._listaGrupos || [])[idx];
    if (!g) return;
    return this.enviarMensagemPorContato(g.id);
  },

  async enviarMensagemDoDrawer() {
    if (!this._editandoId) return;
    return this.enviarMensagemPorContato(this._editandoId);
  },

  async enviarMensagemPorContato(contactId) {
    if (!contactId) return;
    const drawerMsg = document.getElementById('drawerContatoMsg');
    const syncMsg = document.getElementById('contatosSyncMsg');
    try {
      const res = await window.api('/api/conversations/open', {
        method: 'POST',
        body: { contact_id: contactId },
      });
      if (res && res.conversation && window.chat && typeof window.chat.abrir === 'function') {
        this.fecharDrawer();
        if (window.app && typeof window.app.mostrarSecao === 'function') {
          window.app.mostrarSecao('chat');
        }
        await window.chat.abrir(res.conversation);
        const inputMsg = document.getElementById('inputMsg');
        if (inputMsg && typeof inputMsg.focus === 'function') {
          inputMsg.focus();
        }
      }
    } catch (e) {
      const textoErro = (e && e.data && e.data.message) ? e.data.message : (e && e.message ? e.message : 'Erro ao abrir conversa');
      const drawerEl = document.getElementById('drawerPerfilContato');
      const drawerAberto = Boolean(drawerEl && drawerEl.classList && !drawerEl.classList.contains('hidden'));
      if (drawerAberto && drawerMsg) {
        drawerMsg.textContent = textoErro;
        drawerMsg.className = 'text-xs text-red-400';
      } else if (syncMsg) {
        syncMsg.textContent = textoErro;
        syncMsg.className = 'text-xs text-red-400';
      } else {
        alert(textoErro);
      }
    }
  },

  async sincronizar() {
    const msgEl = document.getElementById('contatosSyncMsg');
    if (msgEl) {
      msgEl.textContent = 'Sincronizando grupos e perfis Business…';
      msgEl.className = 'text-xs text-[#93c5fd]';
    }
    try {
      const res = await window.api('/api/contacts/sync-whatsapp', { method: 'POST', body: {} });
      if (msgEl) {
        msgEl.textContent = `Concluído: ${res.syncedGroups || 0} grupo(s) e ${res.updatedBusinessContacts || 0} contato(s) Business atualizados.`;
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

  async editarIdx(idx) {
    const c = (this._listaIndividuais || [])[idx];
    if (!c) return;
    return this.abrirDrawer(c, false);
  },

  async editarGrupoIdx(idx) {
    const g = (this._listaGrupos || [])[idx];
    if (!g) return;
    return this.abrirDrawer(g, true);
  },

  _renderDrawerAvatar(c, isGroup, forceRefresh = false) {
    const avatarEl = document.getElementById('contatoDrawerAvatar');
    if (!avatarEl || !c) return;
    const helpers = window.chatHelpers;
    const ts = forceRefresh ? Date.now() : (c.avatar_updated_at || Date.now());
    if (helpers && typeof helpers.renderAvatarHtml === 'function') {
      let html = helpers.renderAvatarHtml({
        contactId: c.id,
        nome: isGroup ? (c.group_subject || c.nome) : c.nome,
        group_subject: c.group_subject,
        participants_count: c.participants_count,
        business_name: c.business_name,
        is_business: c.is_business,
        is_group: isGroup,
        telefone: c.telefone,
        wa_id: c.wa_id,
        wa_jid: c.wa_jid,
        contato_avatar_em: ts,
        sizeClass: 'w-20 h-20',
        textClass: 'text-2xl',
      });
      if (forceRefresh) {
        html = html.replace('/avatar?v=', '/avatar?refresh=1&v=');
      }
      avatarEl.innerHTML = html;
    }
  },

  _preencherDrawer(c, isGroup, deptos, preserveDirty = false) {
    const helpers = window.chatHelpers;
    const disp = helpers
      ? helpers.getContactDisplay({ ...c, is_group: isGroup })
      : { title: c.group_subject || c.nome || c.telefone || c.wa_id || 'Contato', subtitle: c.telefone || '', isBusiness: Boolean(c.is_business) };

    const tituloEl = document.getElementById('contatoDrawerTitulo');
    if (tituloEl) tituloEl.textContent = isGroup ? 'Perfil do Grupo' : 'Perfil do Cliente';

    const nomeTopoEl = document.getElementById('contatoDrawerNomeTopo');
    if (nomeTopoEl) nomeTopoEl.textContent = disp.title || 'Contato';

    const subEl = document.getElementById('contatoDrawerSubtitulo');
    if (subEl) {
      subEl.textContent = isGroup
        ? (disp.subtitle || 'Grupo do WhatsApp')
        : (disp.phoneFormatted || c.telefone || c.wa_id || 'Sem número');
    }

    const bizBox = document.getElementById('contatoDrawerBizBox');
    if (bizBox && bizBox.classList) {
      const showBiz = !isGroup && Boolean(c.is_business || c.business_name || c.business_category);
      bizBox.classList.toggle('hidden', !showBiz);
      if (showBiz) {
        const lines = [];
        lines.push('<div class="flex items-center gap-1.5 font-semibold text-[#93c5fd]"><span class="badge-business">Business</span><span>Conta WhatsApp Business</span></div>');
        if (c.business_name) lines.push(`<div class="mt-1 text-[#F5F5F7]">${this.escapeHtml(c.business_name)}</div>`);
        if (c.business_category) lines.push(`<div class="text-[11px] text-[#94a3b8]">${this.escapeHtml(c.business_category)}</div>`);
        bizBox.innerHTML = lines.join('');
      } else {
        bizBox.innerHTML = '';
      }
    }

    const indFields = document.getElementById('cEditIndividualFields');
    if (indFields && indFields.classList) {
      indFields.classList.toggle('hidden', isGroup);
    }

    const shouldSet = (fieldId) => !preserveDirty || !this._dirtyFields.has(fieldId);

    const nomeInput = document.getElementById('cEditNome');
    if (nomeInput) {
      if (shouldSet('cEditNome')) {
        nomeInput.value = isGroup ? (c.group_subject || c.nome || '') : (c.nome || c.business_name || '');
      }
      nomeInput.readOnly = Boolean(isGroup);
    }

    const setVal = (id, v) => {
      if (!shouldSet(id)) return;
      const el = document.getElementById(id);
      if (el) el.value = v || '';
    };
    setVal('cEditTelefone', c.telefone || c.wa_id);
    setVal('cEditEmail', c.email);
    setVal('cEditEmpresa', c.empresa || c.business_name);
    setVal('cEditNotas', c.anotacoes);

    const sel = document.getElementById('cEditDepto');
    if (sel && Array.isArray(deptos)) {
      const prevVal = preserveDirty && this._dirtyFields.has('cEditDepto') ? sel.value : (c.departamento_id || '');
      sel.innerHTML = '<option value="">Sem departamento</option>' + deptos.map((d) => (
        `<option value="${this.escapeHtml(d.id)}" ${String(d.id) === String(prevVal) ? 'selected' : ''}>${this.escapeHtml(d.nome)}</option>`
      )).join('');
      sel.value = prevVal;
      this._deptosCarregados = true;
    }
  },

  async abrirDrawer(contact, isGroup = false) {
    if (!contact || !contact.id) return;
    this._bindUiOnce();
    this._editandoId = contact.id;
    this._editandoGrupo = Boolean(isGroup);
    this._editandoContato = contact;
    this._deptosCarregados = false;
    this._dirtyFields.clear();
    if (window.contactEngagement && typeof window.contactEngagement.loadAndRender === 'function') {
      window.contactEngagement.loadAndRender('cEngagementCard', contact.id, Boolean(isGroup));
    }

    const drawer = document.getElementById('drawerPerfilContato');
    const overlay = document.getElementById('drawerPerfilContatoOverlay');
    const msgEl = document.getElementById('drawerContatoMsg');
    if (msgEl) msgEl.textContent = '';

    this._renderDrawerAvatar(contact, this._editandoGrupo, false);
    this._preencherDrawer(contact, this._editandoGrupo, null, false);

    if (overlay && overlay.classList) overlay.classList.remove('hidden');
    if (drawer && drawer.classList) drawer.classList.remove('hidden');

    try {
      const [cRes, dRes] = await Promise.all([
        window.api(`/api/contacts/${encodeURIComponent(contact.id)}`).catch(() => ({ contact })),
        window.api('/api/departments').catch(() => null),
      ]);
      const fresh = (cRes && cRes.contact) || contact;
      const deptos = dRes && Array.isArray(dRes.departments) ? dRes.departments : null;
      if (String(this._editandoId) !== String(contact.id)) return;
      this._editandoContato = fresh;
      this._renderDrawerAvatar(fresh, this._editandoGrupo, false);
      this._preencherDrawer(fresh, this._editandoGrupo, deptos, true);
    } catch (e) { /* ignora erro secundário de refresh */ }
  },

  atualizarFotoDrawer() {
    if (!this._editandoContato) return;
    this._renderDrawerAvatar(this._editandoContato, this._editandoGrupo, true);
  },

  fecharDrawer() {
    this._editandoId = null;
    this._editandoGrupo = false;
    this._editandoContato = null;
    const drawer = document.getElementById('drawerPerfilContato');
    const overlay = document.getElementById('drawerPerfilContatoOverlay');
    if (drawer && drawer.classList) drawer.classList.add('hidden');
    if (overlay && overlay.classList) overlay.classList.add('hidden');
  },

  fecharModal() {
    this.fecharDrawer();
  },

  async salvarDrawer() {
    if (!this._editandoId) return;
    const msgEl = document.getElementById('drawerContatoMsg');
    const getVal = (id) => {
      const el = document.getElementById(id);
      return el ? String(el.value || '').trim() : undefined;
    };

    const payload = this._editandoGrupo
      ? {
        anotacoes: getVal('cEditNotas'),
      }
      : {
        nome: getVal('cEditNome'),
        telefone: getVal('cEditTelefone'),
        email: getVal('cEditEmail'),
        empresa: getVal('cEditEmpresa'),
        anotacoes: getVal('cEditNotas'),
      };
    if (this._deptosCarregados) {
      payload.departamento_id = getVal('cEditDepto') || null;
    }

    try {
      const res = await window.api(`/api/contacts/${encodeURIComponent(this._editandoId)}`, {
        method: 'PUT',
        body: payload,
      });
      if (res && res.contact) {
        this._editandoContato = { ...this._editandoContato, ...res.contact };
      }
      if (msgEl) {
        msgEl.textContent = 'Perfil e anotações salvos com sucesso.';
        msgEl.className = 'text-xs text-emerald-400';
      }
      await this.carregar();
    } catch (e) {
      if (msgEl) {
        msgEl.textContent = 'Erro ao salvar: ' + (e && e.message ? e.message : 'erro desconhecido');
        msgEl.className = 'text-xs text-red-400';
      }
    }
  },

  async salvarModal() {
    return this.salvarDrawer();
  },

  async importar() {
    const file = document.getElementById('importArquivo').files[0];
    if (!file) return alert('Selecione um arquivo .txt');
    const fd = new FormData();
    fd.append('arquivo', file);
    try {
      const res = await fetch('/api/contacts/import', { method: 'POST', body: fd, credentials: 'include' });
      let data;
      try { data = await res.json(); } catch (e) { data = {}; }
      if (!res.ok) return alert(data.message || 'Erro na importação');
      document.getElementById('contatosMsg').textContent = 'Importadas ' + data.importadas + ' mensagens.';
      document.getElementById('contatosMsg').className = 'mt-3 text-sm text-green-400';
    } catch (e) { alert('Erro: ' + e.message); }
  },

  escapeHtml(t) {
    const d = document.createElement('div');
    d.textContent = t == null ? '' : String(t);
    return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },
};

const buscaContatoEl = document.getElementById('buscaContato');
if (buscaContatoEl) buscaContatoEl.addEventListener('input', () => window.contatos.carregar());
