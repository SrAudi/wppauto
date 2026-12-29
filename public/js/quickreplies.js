/**
 * quickreplies.js — Respostas rápidas.
 */

window.quickreplies = {
  editandoId: null,
  _lista: [],

  async carregar() {
    try {
      const data = await window.api('/api/quick-replies');
      this._lista = data.quickReplies || [];
      const box = document.getElementById('listaRapidas');
      if (!this._lista.length) {
        box.innerHTML = '<div class="text-sm text-slate-500">Nenhuma resposta rápida cadastrada.</div>';
      } else {
        box.innerHTML = this._lista.map((qr, idx) => `
          <div class="card p-4 flex justify-between items-start gap-4">
            <div class="min-w-0">
              <div class="font-semibold text-white">${this.escapeHtml(qr.nome)}</div>
              <div class="text-sm text-slate-400 mt-1 whitespace-pre-wrap">${this.escapeHtml(qr.texto)}</div>
              <div class="text-xs text-slate-500 mt-2">${qr.usuario_nome ? 'de ' + this.escapeHtml(qr.usuario_nome) : 'compartilhada'} ${qr.departamento_nome ? '| ' + this.escapeHtml(qr.departamento_nome) : ''}</div>
            </div>
            <div class="flex gap-1 shrink-0">
              <button onclick="quickreplies.editarIdx(${idx})" class="px-2 py-1 text-xs text-slate-300 hover:text-white">Editar</button>
              <button onclick="quickreplies.excluirIdx(${idx})" class="px-2 py-1 text-xs text-red-400 hover:bg-red-500/20 rounded">Excluir</button>
            </div>
          </div>
        `).join('');
      }
      const depts = await window.api('/api/departments');
      document.getElementById('qrDepto').innerHTML = '<option value="">— sem departamento —</option>' + (depts.departments || []).map((d) => `<option value="${this.escapeHtml(d.id)}">${this.escapeHtml(d.nome)}</option>`).join('');
    } catch (e) { alert('Erro ao carregar respostas rápidas'); }
  },

  abrirModal() {
    this.editandoId = null;
    document.getElementById('qrNome').value = '';
    document.getElementById('qrTexto').value = '';
    document.getElementById('qrDepto').value = '';
    document.getElementById('modalRapido').classList.remove('hidden');
  },

  editarIdx(idx) {
    const qr = this._lista[idx];
    if (!qr) return;
    this.editandoId = qr.id;
    document.getElementById('qrNome').value = qr.nome || '';
    document.getElementById('qrTexto').value = qr.texto || '';
    document.getElementById('qrDepto').value = qr.departamento_id || '';
    document.getElementById('modalRapido').classList.remove('hidden');
  },

  fecharModal() { document.getElementById('modalRapido').classList.add('hidden'); },

  async salvar() {
    const nome = document.getElementById('qrNome').value;
    const texto = document.getElementById('qrTexto').value;
    if (!nome || !texto) return alert('Nome e texto obrigatórios');
    const payload = { nome, texto, departamento_id: document.getElementById('qrDepto').value || null };
    try {
      if (this.editandoId) {
        await window.api('/api/quick-replies/' + encodeURIComponent(this.editandoId), { method: 'PUT', body: payload });
      } else {
        await window.api('/api/quick-replies', { method: 'POST', body: payload });
      }
      this.fecharModal();
      const painelRapido = document.getElementById('painelRapido');
      if (painelRapido) painelRapido.innerHTML = '';
      this.carregar();
    } catch (e) { alert('Erro: ' + (e.data && e.data.message ? e.data.message : e.message)); }
  },

  excluirIdx(idx) {
    const qr = (this._lista || [])[idx];
    if (!qr) return;
    return this.excluir(qr.id);
  },

  async excluir(id) {
    if (!confirm('Excluir esta resposta rápida?')) return;
    try {
      await window.api('/api/quick-replies/' + encodeURIComponent(id), { method: 'DELETE' });
      const painelRapido = document.getElementById('painelRapido');
      if (painelRapido) painelRapido.innerHTML = '';
      this.carregar();
    } catch (e) { alert('Erro: ' + (e.data && e.data.message ? e.data.message : e.message)); }
  },

  escapeHtml(t) {
    const d = document.createElement('div');
    d.textContent = t == null ? '' : String(t);
    return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },
};
