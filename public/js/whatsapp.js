/**
 * whatsapp.js — Status, QR Code, conectar/desconectar.
 */

window.whatsapp = {
  _pollTimer: null,

  async carregar() {
    await this.atualizar();
  },

  async atualizar() {
    try {
      const data = await window.api('/api/whatsapp/status');
      this.atualizarStatus(data);
    } catch (e) {
      console.error('whatsapp status', e);
    }
  },

  atualizarStatus(data) {
    if (!data) return;
    const dot = document.getElementById('dotWA');
    const texto = document.getElementById('textoWA');
    const btnCon = document.getElementById('btnConectarWA');
    const qrContainer = document.getElementById('qrContainer');
    const qrCodeEl = document.getElementById('qrCode');
    const qrMsg = document.getElementById('qrMsg');
    const headerStatus = document.getElementById('statusWA');

    // Atualiza indicador no topo
    if (window.mobileUI && typeof window.mobileUI.onWaStatus === 'function') {
      window.mobileUI.onWaStatus(data);
    }
    if (headerStatus) {
      const mapHeader = {
        conectado: '<span class="text-green-400">conectado</span>',
        qr: '<span class="text-yellow-400">aguardando QR</span>',
        conectando: '<span class="text-blue-400">conectando…</span>',
        desconectado: '<span class="text-red-400">desconectado</span>',
      };
      headerStatus.innerHTML = 'WhatsApp: ' + (mapHeader[data.status] || mapHeader.desconectado);
    }

    if (!dot || !texto) return;

    if (data.status === 'conectado') {
      this._pararPoll();
      dot.style.background = '#22c55e';
      texto.textContent = 'Conectado';
      texto.className = 'text-sm font-medium text-green-400';
      if (btnCon) btnCon.disabled = true;
      if (qrContainer) qrContainer.classList.add('hidden');
    } else if (data.status === 'qr') {
      this._pararPoll();
      dot.style.background = '#f59e0b';
      texto.textContent = 'Aguardando leitura do QR Code';
      texto.className = 'text-sm font-medium text-yellow-400';
      if (btnCon) btnCon.disabled = false;
      if (qrContainer) qrContainer.classList.remove('hidden');
      if (data.qr && qrCodeEl) {
        if (String(data.qr).startsWith('data:')) {
          qrCodeEl.innerHTML = `<img src="${data.qr}" alt="QR Code" class="w-full h-full object-contain rounded-lg">`;
        } else if (typeof renderQR === 'function') {
          renderQR(data.qr, 'qrCode');
        }
      }
      if (qrMsg) qrMsg.textContent = 'Escaneie com o WhatsApp (Dispositivos conectados → Conectar dispositivo)';
    } else if (data.status === 'conectando') {
      dot.style.background = '#3b82f6';
      texto.textContent = 'Conectando ao WhatsApp… gerando QR Code';
      texto.className = 'text-sm font-medium text-blue-400';
      if (btnCon) btnCon.disabled = true;
      if (qrContainer) qrContainer.classList.add('hidden');
    } else {
      this._pararPoll();
      dot.style.background = '#ef4444';
      texto.textContent = data.error ? `Desconectado (${data.error})` : 'Desconectado';
      texto.className = 'text-sm font-medium text-red-400';
      if (btnCon) btnCon.disabled = false;
      if (qrContainer) qrContainer.classList.add('hidden');
    }
  },

  _pararPoll() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  },

  async conectar() {
    try {
      this.atualizarStatus({ status: 'conectando' });
      const data = await window.api('/api/whatsapp/connect', { method: 'POST' });
      if (data && data.status) this.atualizarStatus(data);

      // Polling curto de fallback caso o socket ainda esteja reconectando
      this._pararPoll();
      let tentativas = 0;
      this._pollTimer = setInterval(async () => {
        tentativas++;
        await this.atualizar();
        if (tentativas >= 15) this._pararPoll();
      }, 1500);
    } catch (e) {
      this.atualizarStatus({ status: 'desconectado', error: e.message });
      alert('Erro ao conectar: ' + e.message);
    }
  },

  async desconectar() {
    try {
      this._pararPoll();
      const data = await window.api('/api/whatsapp/disconnect', { method: 'POST' });
      this.atualizarStatus(data && data.status ? data : { status: 'desconectado' });
    } catch (e) {
      alert('Erro ao desconectar: ' + e.message);
    }
  },

  // alias de compatibilidade
  atualizarStatusSocket(p) {
    this.atualizarStatus(p);
  },
};
