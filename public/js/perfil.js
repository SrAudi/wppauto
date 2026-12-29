/**
 * perfil.js — Meu perfil.
 */

window.perfil = {
  async carregar() {
    try {
      const data = await window.api('/api/auth/me');
      const u = data.user;
      document.getElementById('perfilNome').value = u.nome || '';
      document.getElementById('perfilEmail').value = u.email || '';
      document.getElementById('perfilCargo').value = u.cargo_nome || u.cargo || '';
      document.getElementById('perfilSenha').value = '';
      document.getElementById('perfilMsg').textContent = '';
    } catch (e) { alert('Erro ao carregar perfil'); }
  },

  async salvar() {
    const payload = {
      nome: document.getElementById('perfilNome').value,
      email: document.getElementById('perfilEmail').value,
    };
    const senha = document.getElementById('perfilSenha').value;
    if (senha) payload.senha = senha;
    const prevEmail = window.app && window.app.usuario ? window.app.usuario.email : '';
    try {
      const res = await window.api('/api/users/' + encodeURIComponent(window.app.usuario.id), { method: 'PUT', body: payload });
      window.app.usuario.nome = payload.nome;
      window.app.usuario.email = payload.email;
      document.getElementById('perfilSenha').value = '';
      const emailChanged = String(payload.email || '').trim().toLowerCase() !== String(prevEmail || '').trim().toLowerCase();
      if ((res && res.reauthRequired) || senha || emailChanged) {
        document.getElementById('perfilMsg').textContent = 'Credenciais atualizadas. Faça login novamente…';
        document.getElementById('perfilMsg').className = 'mt-3 text-sm text-amber-400';
        try {
          if (window.firebaseClient && typeof window.firebaseClient.signOut === 'function') {
            await window.firebaseClient.signOut();
          }
        } catch (err) {}
        try {
          await window.api('/api/auth/logout', { method: 'POST' });
        } catch (err) {}
        const goLogin = () => {
          if (typeof window.location.replace === 'function') {
            window.location.replace('/login.html');
          } else {
            window.location.href = '/login.html';
          }
        };
        if (typeof setTimeout === 'function') {
          setTimeout(goLogin, 1200);
        } else {
          goLogin();
        }
        return;
      }
      document.getElementById('perfilMsg').textContent = 'Salvo com sucesso.';
      document.getElementById('perfilMsg').className = 'mt-3 text-sm text-green-400';
      window.app.renderShell();
    } catch (e) {
      document.getElementById('perfilMsg').textContent = 'Erro: ' + (e.data && e.data.message ? e.data.message : e.message);
      document.getElementById('perfilMsg').className = 'mt-3 text-sm text-red-400';
    }
  },
};
