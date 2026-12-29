/**
 * backup.js — Backup e restauração local.
 */

window.backup = {
  _lista: [],

  async carregar() {
    this.listar();
  },

  async listar() {
    try {
      const data = await window.api('/api/backup');
      this._lista = data.backups || [];
      const box = document.getElementById('listaBackups');
      if (!this._lista.length) {
        box.innerHTML = '<div class="text-sm text-slate-500">Nenhum backup disponível.</div>';
        return;
      }
      box.innerHTML = this._lista.map((nome, idx) => `
        <div class="card p-3 flex justify-between items-center gap-3">
          <span class="text-sm text-[#F5F5F7] tech-spec truncate">${this.escapeHtml(nome)}</span>
          <div class="flex gap-2 shrink-0">
            <button type="button" onclick="backup.downloadIdx(${idx})" class="btn-secondary px-3 py-1.5 text-xs">Baixar</button>
            <button type="button" onclick="backup.restaurarArquivoIdx(${idx})" class="btn-primary px-3 py-1.5 text-xs">Restaurar</button>
            <button type="button" onclick="backup.excluirIdx(${idx})" class="px-3 py-1.5 text-xs rounded-lg bg-red-500/15 border border-red-500/30 text-red-300 hover:bg-red-500/25 hover:text-red-200 transition">Excluir</button>
          </div>
        </div>
      `).join('');
    } catch (e) { alert('Erro ao listar backups: ' + e.message); }
  },

  async gerar() {
    try {
      const res = await window.api('/api/backup', { method: 'POST' });
      document.getElementById('backupMsg').textContent = 'Backup gerado: ' + (res.backup || '');
      document.getElementById('backupMsg').className = 'mt-3 text-sm text-green-400';
      this.listar();
    } catch (e) { alert('Erro: ' + e.message); }
  },

  downloadIdx(idx) {
    const nome = (this._lista || [])[idx];
    if (!nome) return;
    return this.download(nome);
  },

  download(nome) {
    window.location.href = '/api/backup/' + encodeURIComponent(nome);
  },

  restaurarArquivoIdx(idx) {
    const nome = (this._lista || [])[idx];
    if (!nome) return;
    return this.restaurarArquivo(nome);
  },

  async restaurarArquivo(nome) {
    if (!confirm('Restaurar o backup "' + nome + '"?')) return;
    try {
      const res = await window.api('/api/backup/restore', { method: 'POST', body: { arquivo: nome } });
      document.getElementById('backupMsg').textContent = res.message || 'Restauração concluída.';
      document.getElementById('backupMsg').className = 'mt-3 text-sm text-green-400';
    } catch (e) { alert('Erro: ' + (e.data && e.data.message ? e.data.message : e.message)); }
  },

  excluirIdx(idx) {
    const nome = (this._lista || [])[idx];
    if (!nome) return;
    return this.excluir(nome);
  },

  async excluir(nome) {
    if (!confirm('Excluir permanentemente o backup "' + nome + '"?')) return;
    try {
      const res = await window.api('/api/backup/' + encodeURIComponent(nome), { method: 'DELETE' });
      const msgEl = document.getElementById('backupMsg');
      if (msgEl) {
        msgEl.textContent = (res && res.message) ? res.message : ('Backup excluído: ' + nome);
        msgEl.className = 'mt-3 text-sm text-emerald-400';
      }
      await this.listar();
    } catch (e) {
      alert('Erro ao excluir backup: ' + (e && e.data && e.data.message ? e.data.message : (e && e.message ? e.message : 'erro desconhecido')));
    }
  },

  async restaurar() {
    const input = document.getElementById('restoreArquivo');
    const file = input.files[0];
    if (!file) return alert('Selecione um arquivo .zip');
    if (!confirm('Restaurar o backup "' + file.name + '"?')) return;
    try {
      const fd = new FormData();
      fd.append('arquivo', file);
      const res = await window.api('/api/backup/restore', { method: 'POST', body: fd });
      input.value = '';
      document.getElementById('backupMsg').textContent = res.message || 'Restauração concluída.';
      document.getElementById('backupMsg').className = 'mt-3 text-sm text-green-400';
    } catch (e) { alert('Erro: ' + (e.data && e.data.message ? e.data.message : e.message)); }
  },

  escapeHtml(t) {
    const d = document.createElement('div');
    d.textContent = t == null ? '' : String(t);
    return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },
};
