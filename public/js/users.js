/**
 * users.js — CRUD de usuários.
 */

window.usuarios = {
  editandoId: null,
  _lista: [],

  async carregar() {
    try {
      const data = await window.api('/api/users');
      this._lista = data.users || [];
      const t = document.getElementById('tabelaUsuarios');
      t.innerHTML = this._lista.map((u, idx) => {
        const ativo = Boolean(u.ativo);
        const podeAlternar = String(u.id) !== String(window.app && window.app.usuario && window.app.usuario.id);
        return `
        <tr>
          <td class="font-medium text-white">${this.escapeHtml(u.nome)}</td>
          <td class="text-zinc-400">${this.escapeHtml(u.email)}</td>
          <td><span class="badge ${u.cargo_nivel>=3?'bg-wpp-500/15 text-wpp-300 border border-wpp-500/25':u.cargo_nivel>=2?'bg-blue-500/15 text-blue-300 border border-blue-500/25':'bg-zinc-500/15 text-zinc-300 border border-zinc-500/25'}">${this.escapeHtml(u.cargo_nome)}</span></td>
          <td class="text-zinc-400">${this.escapeHtml(u.departamento_nome || '—')}</td>
          <td><span class="badge ${ativo?'badge-resolvida':'bg-red-500/15 text-red-400 border border-red-500/25'}">${ativo?'Ativo':'Inativo'}</span></td>
          <td class="text-right whitespace-nowrap space-x-1">
            <button onclick="usuarios.editarIdx(${idx})" class="px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-white/[0.06] rounded-lg transition">Editar</button>
            ${podeAlternar ? `<button onclick="usuarios.toggleAtivoIdx(${idx})" class="px-2.5 py-1 text-xs ${ativo?'text-red-400 hover:bg-red-500/10':'text-emerald-400 hover:bg-emerald-500/10'} rounded-lg transition">${ativo?'Desativar':'Reativar'}</button>` : ''}
          </td>
        </tr>
      `;
      }).join('');
      // preenche selects de cargo e departamento no modal
      await this.carregarSelects();
    } catch (e) { alert('Erro ao carregar usuários'); }
  },

  async carregarSelects() {
    try {
      const [roles, depts] = await Promise.all([window.api('/api/roles'), window.api('/api/departments')]);
      const cSel = document.getElementById('uCargo');
      cSel.innerHTML = (roles.roles || []).map((r) => `<option value="${this.escapeHtml(r.id)}">${this.escapeHtml(r.nome)}</option>`).join('');
      const dSel = document.getElementById('uDepto');
      dSel.innerHTML = '<option value="">— sem departamento —</option>' + (depts.departments || []).map((d) => `<option value="${this.escapeHtml(d.id)}">${this.escapeHtml(d.nome)}</option>`).join('');
    } catch (e) {}
  },

  abrirModal() {
    this.editandoId = null;
    document.getElementById('modalUsuarioTitulo').textContent = 'Novo usuário';
    document.getElementById('uNome').value = '';
    document.getElementById('uEmail').value = '';
    document.getElementById('uSenha').value = '';
    document.getElementById('uAtivo').checked = true;
    document.getElementById('uAtivo').disabled = false;
    document.getElementById('uSenha').required = true;
    document.getElementById('modalUsuario').classList.remove('hidden');
  },

  editarIdx(idx) {
    const u = (this._lista || [])[idx];
    if (!u) return;
    return this.editar(u.id);
  },

  toggleAtivoIdx(idx) {
    const u = (this._lista || [])[idx];
    if (!u) return;
    return this.toggleAtivo(u.id, Boolean(u.ativo));
  },

  async editar(id) {
    try {
      const data = await window.api('/api/users/' + encodeURIComponent(id));
      const u = data.user;
      this.editandoId = id;
      document.getElementById('modalUsuarioTitulo').textContent = 'Editar usuário';
      document.getElementById('uNome').value = u.nome;
      document.getElementById('uEmail').value = u.email;
      document.getElementById('uSenha').value = '';
      document.getElementById('uSenha').required = false;
      document.getElementById('uCargo').value = u.cargo_id || '';
      document.getElementById('uDepto').value = u.departamento_id || '';
      const isSelf = String(u.id) === String(window.app && window.app.usuario && window.app.usuario.id);
      document.getElementById('uAtivo').checked = Boolean(u.ativo);
      document.getElementById('uAtivo').disabled = isSelf;
      document.getElementById('modalUsuario').classList.remove('hidden');
    } catch (e) { alert('Erro ao carregar usuário'); }
  },

  fecharModal() { document.getElementById('modalUsuario').classList.add('hidden'); },

  async salvar() {
    const payload = {
      nome: document.getElementById('uNome').value,
      email: document.getElementById('uEmail').value,
      cargo_id: document.getElementById('uCargo').value,
      departamento_id: document.getElementById('uDepto').value || null,
      ativo: document.getElementById('uAtivo').checked,
    };
    if (document.getElementById('uSenha').value) payload.senha = document.getElementById('uSenha').value;
    try {
      if (this.editandoId) {
        await window.api('/api/users/' + encodeURIComponent(this.editandoId), { method: 'PUT', body: payload });
      } else {
        payload.senha = payload.senha || '123456';
        await window.api('/api/users', { method: 'POST', body: payload });
      }
      this.fecharModal();
      this.carregar();
    } catch (e) { alert('Erro: ' + (e.data && e.data.message ? e.data.message : e.message)); }
  },

  async toggleAtivo(id, atual) {
    try {
      await window.api('/api/users/' + encodeURIComponent(id), { method: 'PUT', body: { ativo: !Boolean(atual) } });
      this.carregar();
    } catch (e) { alert('Erro'); }
  },

  escapeHtml(t) {
    const d = document.createElement('div');
    d.textContent = t == null ? '' : String(t);
    return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },
};
