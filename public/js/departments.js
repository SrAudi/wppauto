/**
 * departments.js — CRUD de departamentos.
 */

window.departamentos = {
  editandoId: null,
  _lista: [],

  async carregar() {
    try {
      const data = await window.api('/api/departments');
      this._lista = data.departments || [];
      const t = document.getElementById('tabelaDepartamentos');
      t.innerHTML = this._lista.map((d, idx) => `
        <tr>
          <td class="font-medium text-white">${this.escapeHtml(d.nome)}</td>
          <td class="text-zinc-400">${this.escapeHtml(d.descricao || '—')}</td>
          <td class="text-right whitespace-nowrap space-x-1">
            <button onclick="departamentos.editarIdx(${idx})" class="px-2.5 py-1 text-xs text-zinc-300 hover:text-white hover:bg-white/[0.06] rounded-lg transition">Editar</button>
            <button onclick="departamentos.excluirIdx(${idx})" class="px-2.5 py-1 text-xs text-red-400 hover:bg-red-500/10 rounded-lg transition">Excluir</button>
          </td>
        </tr>
      `).join('');
    } catch (e) { alert('Erro ao carregar departamentos'); }
  },

  abrirModal() {
    this.editandoId = null;
    document.getElementById('dNome').value = '';
    document.getElementById('dDesc').value = '';
    document.getElementById('modalDepto').classList.remove('hidden');
  },

  editarIdx(idx) {
    const d = this._lista[idx];
    if (!d) return;
    this.editandoId = d.id;
    document.getElementById('dNome').value = d.nome || '';
    document.getElementById('dDesc').value = d.descricao || '';
    document.getElementById('modalDepto').classList.remove('hidden');
  },

  fecharModal() { document.getElementById('modalDepto').classList.add('hidden'); },

  async salvar() {
    const nome = document.getElementById('dNome').value;
    const desc = document.getElementById('dDesc').value;
    if (!nome) return alert('Nome obrigatório');
    try {
      if (this.editandoId) {
        await window.api('/api/departments/' + encodeURIComponent(this.editandoId), { method: 'PUT', body: { nome, descricao: desc } });
      } else {
        await window.api('/api/departments', { method: 'POST', body: { nome, descricao: desc } });
      }
      this.fecharModal();
      if (window.conversations) window.conversations._deptosCarregados = false;
      this.carregar();
    } catch (e) { alert('Erro: ' + (e.data && e.data.message ? e.data.message : e.message)); }
  },

  excluirIdx(idx) {
    const d = (this._lista || [])[idx];
    if (!d) return;
    return this.excluir(d.id);
  },

  async excluir(id) {
    if (!confirm('Excluir este departamento? Usuários vinculados impedem a exclusão.')) return;
    try {
      await window.api('/api/departments/' + encodeURIComponent(id), { method: 'DELETE' });
      if (window.conversations) window.conversations._deptosCarregados = false;
      this.carregar();
    } catch (e) { alert('Erro: ' + (e.data && e.data.message ? e.data.message : e.message)); }
  },

  escapeHtml(t) {
    const d = document.createElement('div');
    d.textContent = t == null ? '' : String(t);
    return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },
};
