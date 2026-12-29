/**
 * audit.js — Log de auditoria.
 */

window.audit = {
  async carregar() {
    try {
      const data = await window.api('/api/audit');
      const t = document.getElementById('tabelaAuditoria');
      t.innerHTML = (data.logs || []).map((l) => {
        const dataHora = l.created_at ? new Date(l.created_at).toLocaleString('pt-BR') : '';
        return `<tr>
          <td class="text-xs text-[#b4b9c5] tech-spec whitespace-nowrap">${this.escapeHtml(dataHora)}</td>
          <td class="text-[#F5F5F7]">${this.escapeHtml(l.usuario_nome || 'sistema')}</td>
          <td><span class="badge bg-[#7138C8]/20 text-[#b794f4] border border-[#7138C8]/35">${this.escapeHtml(l.action)}</span></td>
          <td class="text-[#b4b9c5]">${this.escapeHtml(l.entity || '—')}</td>
          <td class="text-[#7c8394] text-xs truncate max-w-xs">${this.escapeHtml(l.details || '—')}</td>
          <td class="text-xs text-[#7c8394] tech-spec whitespace-nowrap">${this.escapeHtml(l.ip || '—')}</td>
        </tr>`;
      }).join('');
    } catch (e) { alert('Erro ao carregar auditoria'); }
  },

  escapeHtml(t) {
    const d = document.createElement('div');
    d.textContent = t == null ? '' : String(t);
    return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },
};
