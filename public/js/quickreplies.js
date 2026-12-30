/**
 * quickreplies.js — Respostas rápidas.
 */

window.quickreplies = {
  editandoId: null,
  _lista: [],

  _canManage() {
    const u = window.app && window.app.usuario;
    if (!u) return true;
    if (Number(u.cargo_nivel) >= 3) return true;
    if (Array.isArray(u.permissions)) return u.permissions.includes('quickreplies.manage');
    return Number(u.cargo_nivel) >= 2;
  },

  _canEditItem(qr) {
    if (!qr) return false;
    const u = window.app && window.app.usuario;
    if (!u) return true;
    if (!this._canManage()) return false;
    if (Number(u.cargo_nivel) >= 3) return true;
    return qr.user_id != null && String(qr.user_id) === String(u.id);
  },

  async carregar() {
    try {
      const canManage = this._canManage();
      const btnNew = document.getElementById('btnNovaRespostaRapida');
      if (btnNew) btnNew.classList.toggle('hidden', !canManage);

      const data = await window.api('/api/quick-replies');
      this._lista = data.quickReplies || [];
      const box = document.getElementById('listaRapidas');
      if (!this._lista.length) {
        box.innerHTML = '<div class="text-sm text-slate-500">Nenhuma resposta rápida cadastrada.</div>';
      } else {
        box.innerHTML = this._lista.map((qr, idx) => {
          const editable = this._canEditItem(qr);
          return `
          <div class="card p-4 flex justify-between items-start gap-4">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <span class="font-semibold text-white">${this.escapeHtml(qr.nome)}</span>
                ${qr.audio_path ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-[#7138C8]/20 text-[#e9d5ff] border border-[#7138C8]/40">🎙️ Áudio pronto${qr.audio_duration ? ' · ' + qr.audio_duration + 's' : ''}</span>` : ''}
              </div>
              <div class="text-sm text-slate-400 mt-1 whitespace-pre-wrap">${this.escapeHtml(qr.texto)}</div>
              ${qr.audio_path ? `
                <div class="mt-2 flex items-center gap-2 max-w-md">
                  <audio controls src="${this.escapeHtml(qr.audio_path)}" class="h-8 flex-1"></audio>
                  ${editable ? `<button type="button" onclick="quickreplies.removerAudioIdx(${idx})" title="Remover áudio" class="px-2 py-1 text-[11px] text-red-400 hover:bg-red-500/20 rounded">✕</button>` : ''}
                </div>
              ` : ''}
              <div class="text-xs text-slate-500 mt-2">${qr.usuario_nome ? 'de ' + this.escapeHtml(qr.usuario_nome) : 'compartilhada'} ${qr.departamento_nome ? '| ' + this.escapeHtml(qr.departamento_nome) : ''}</div>
            </div>
            ${editable ? `
            <div class="flex flex-wrap gap-1 shrink-0">
              <button type="button" onclick="quickreplies.gerarAudioIdx(${idx}, this)" class="px-2 py-1 text-xs text-[#e9d5ff] hover:bg-[#7138C8]/25 rounded border border-[#7138C8]/35 transition">${qr.audio_path ? '↻ Regerar áudio' : '🎙️ Gerar áudio IA'}</button>
              <button onclick="quickreplies.editarIdx(${idx})" class="px-2 py-1 text-xs text-slate-300 hover:text-white">Editar</button>
              <button onclick="quickreplies.excluirIdx(${idx})" class="px-2 py-1 text-xs text-red-400 hover:bg-red-500/20 rounded">Excluir</button>
            </div>
            ` : ''}
          </div>
        `;
        }).join('');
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

  async gerarAudioIdx(idx, btnEl) {
    const qr = (this._lista || [])[idx];
    if (!qr || !qr.id) return;
    const prevText = btnEl ? btnEl.textContent : '';
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = 'Gerando…';
    }
    try {
      await window.api(`/api/quick-replies/${encodeURIComponent(qr.id)}/generate-audio`, {
        method: 'POST',
        body: {},
      });
      const painelRapido = document.getElementById('painelRapido');
      if (painelRapido) painelRapido.innerHTML = '';
      await this.carregar();
    } catch (e) {
      alert('Erro ao gerar áudio: ' + ((e && e.data && e.data.message) || e.message || 'falha desconhecida'));
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = prevText;
      }
    }
  },

  async removerAudioIdx(idx) {
    const qr = (this._lista || [])[idx];
    if (!qr || !qr.id) return;
    if (!confirm('Remover o áudio anexado a esta resposta rápida?')) return;
    try {
      await window.api(`/api/quick-replies/${encodeURIComponent(qr.id)}/audio`, { method: 'DELETE' });
      const painelRapido = document.getElementById('painelRapido');
      if (painelRapido) painelRapido.innerHTML = '';
      await this.carregar();
    } catch (e) {
      alert('Erro ao remover áudio: ' + ((e && e.data && e.data.message) || e.message || 'falha desconhecida'));
    }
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
