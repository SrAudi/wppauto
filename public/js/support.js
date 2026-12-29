/**
 * support.js — Central de Suporte e Tutoriais passo a passo para usuários leigos
 * (Túnel HTTPS gratuito, Instagram Direct, Facebook Messenger e OLX Chat).
 */

window.suporte = {
  _abaAtual: 'visao',

  mostrarAba(aba) {
    this._abaAtual = aba || 'visao';
    ['visao', 'instagram', 'facebook', 'olx', 'faq'].forEach((k) => {
      const btn = document.getElementById('supTab-' + k);
      const pane = document.getElementById('supPane-' + k);
      if (btn && btn.classList) {
        btn.classList.toggle('btn-primary', k === this._abaAtual);
        btn.classList.toggle('btn-secondary', k !== this._abaAtual);
      }
      if (pane && pane.classList) {
        pane.classList.toggle('hidden', k !== this._abaAtual);
      }
    });
  },

  async carregar() {
    this.mostrarAba(this._abaAtual || 'visao');
    this._preencherUrls();
    await this._atualizarChecklistStatus();
  },

  _preencherUrls() {
    const origin = window.location.origin.replace(/\/+$/, '');
    const map = {
      supUrlIG: `${origin}/api/webhooks/instagram`,
      supUrlFB: `${origin}/api/webhooks/facebook`,
      supUrlOLX: `${origin}/api/webhooks/olx`,
    };
    Object.keys(map).forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.textContent = map[id];
    });
  },

  async _atualizarChecklistStatus() {
    const renderPill = (elId, st) => {
      const el = document.getElementById(elId);
      if (!el) return;
      const status = st && st.status ? st.status : 'desconectado';
      if (status === 'conectado') {
        el.textContent = 'Conectado';
        el.className = 'badge badge-resolvida';
      } else if (status === 'configurado') {
        el.textContent = 'Falta testar';
        el.className = 'badge badge-pendente';
      } else {
        el.textContent = 'Não configurado';
        el.className = 'badge badge-aguardando';
      }
    };

    try {
      const [ig, fb, olx] = await Promise.all([
        window.api('/api/instagram/status').catch(() => null),
        window.api('/api/facebook/status').catch(() => null),
        window.api('/api/olx/status').catch(() => null),
      ]);
      renderPill('supStatusIG', ig);
      renderPill('supStatusFB', fb);
      renderPill('supStatusOLX', olx);
    } catch (e) { /* ignora */ }
  },

  copiarTexto(texto, btnEl) {
    if (!texto) return;
    const done = () => {
      if (!btnEl) return;
      const prev = btnEl.textContent;
      btnEl.textContent = 'Copiado!';
      setTimeout(() => { btnEl.textContent = prev; }, 1600);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(String(texto)).then(done).catch(() => {});
    }
  },

  copiarElemento(elId, btnEl) {
    const el = document.getElementById(elId);
    if (!el) return;
    this.copiarTexto((el.value || el.textContent || '').trim(), btnEl);
  },
};
