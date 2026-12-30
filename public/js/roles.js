/**
 * roles.js — Gestão simples de Cargos e Permissões (RBAC) com 5 blocos de switches e presets.
 */

window.rolesUI = {
  _roles: [],
  _groups: [],
  _editandoId: null,
  _abaAtual: 'usuarios',

  _esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  mostrarAba(aba) {
    this._abaAtual = aba === 'cargos' ? 'cargos' : 'usuarios';
    const tabU = document.getElementById('usersTab-usuarios');
    const tabC = document.getElementById('usersTab-cargos');
    const paneU = document.getElementById('usersPane-usuarios');
    const paneC = document.getElementById('usersPane-cargos');
    if (tabU) tabU.classList.toggle('active', this._abaAtual === 'usuarios');
    if (tabC) tabC.classList.toggle('active', this._abaAtual === 'cargos');
    if (paneU) paneU.classList.toggle('hidden', this._abaAtual !== 'usuarios');
    if (paneC) paneC.classList.toggle('hidden', this._abaAtual !== 'cargos');
    if (this._abaAtual === 'cargos') {
      this.carregar();
    }
  },

  async carregar() {
    const box = document.getElementById('listaCargos');
    if (!box) return;
    try {
      const [rolesRes, permsRes] = await Promise.all([
        window.api('/api/roles'),
        window.api('/api/roles/permissions'),
      ]);
      this._roles = (rolesRes && rolesRes.roles) || [];
      this._groups = (permsRes && permsRes.groups) || [];
      this.render();
    } catch (e) {
      box.innerHTML = `<div class="card p-5 text-xs text-red-400">Erro ao carregar cargos: ${this._esc(e.message || 'falha')}</div>`;
    }
  },

  render() {
    const box = document.getElementById('listaCargos');
    if (!box) return;
    if (!this._roles.length) {
      box.innerHTML = '<div class="card p-6 text-center text-xs text-[#7c8394]">Nenhum cargo cadastrado.</div>';
      return;
    }
    const nivelLabels = { 3: ['Admin · Nível 3', 'bg-[#7138C8]/20 text-[#d8b4fe] border-[#7138C8]/40'], 2: ['Gestor · Nível 2', 'bg-[#2563EB]/20 text-[#93c5fd] border-[#2563EB]/40'], 1: ['Atendente · Nível 1', 'bg-white/[0.06] text-[#cbd5e1] border-white/[0.12]'] };
    box.innerHTML = this._roles.map((r, idx) => {
      const [nLabel, nCls] = nivelLabels[r.nivel] || nivelLabels[1];
      const sysBadge = r.is_system ? '<span class="text-[10px] px-2 py-0.5 rounded-full bg-white/[0.05] text-[#9ea5b8] border border-white/[0.09]">Padrão</span>' : '';
      const delBtn = !r.is_system
        ? `<button type="button" onclick="rolesUI.excluirIdx(${idx})" class="btn-secondary px-2.5 py-1 text-xs text-red-400">Excluir</button>`
        : '';
      return `
        <div class="card p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="subtitle-jc text-sm text-white">${this._esc(r.nome)}</span>
              <span class="text-[10px] font-semibold px-2 py-0.5 rounded-full border ${nCls}">${nLabel}</span>
              ${sysBadge}
            </div>
            <p class="text-xs text-[#9ea5b8]">${this._esc(r.descricao || 'Sem descrição')} · <strong class="text-[#cbd5e1]">${Number(r.permissions_count || (r.permissions || []).length)}</strong> permissões ativas</p>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button type="button" onclick="rolesUI.abrirModalIdx(${idx})" class="btn-secondary px-3 py-1.5 text-xs">Editar permissões</button>
            ${delBtn}
          </div>
        </div>
      `;
    }).join('');
  },

  abrirModal(role = null) {
    this._editandoId = role ? role.id : null;
    const modal = document.getElementById('modalCargo');
    if (!modal) return;
    const titulo = document.getElementById('modalCargoTitulo');
    const nomeEl = document.getElementById('roleNome');
    const descEl = document.getElementById('roleDesc');
    const nivelEl = document.getElementById('roleNivel');
    const msgEl = document.getElementById('roleModalMsg');
    if (titulo) titulo.textContent = role ? `Editar cargo: ${role.nome}` : 'Novo cargo';
    if (nomeEl) nomeEl.value = role ? (role.nome || '') : '';
    if (descEl) descEl.value = role ? (role.descricao || '') : '';
    if (nivelEl) {
      nivelEl.value = String(role ? (role.nivel || 1) : 1);
      nivelEl.disabled = Boolean(role && role.id === 'admin');
    }
    if (msgEl) msgEl.textContent = '';

    const selected = new Set(role && Array.isArray(role.permissions) ? role.permissions : []);
    this._renderPermGroups(selected, Boolean(role && role.id === 'admin'));
    modal.classList.remove('hidden');
  },

  abrirModalIdx(idx) {
    const role = this._roles[idx];
    if (!role) return;
    this.abrirModal(role);
  },

  fecharModal() {
    const modal = document.getElementById('modalCargo');
    if (modal) modal.classList.add('hidden');
    this._editandoId = null;
  },

  aplicarPreset(tipo) {
    const baseRole = this._roles.find((r) => r.id === tipo);
    const nivelEl = document.getElementById('roleNivel');
    if (nivelEl && !nivelEl.disabled) {
      nivelEl.value = tipo === 'admin' ? '3' : (tipo === 'supervisor' ? '2' : '1');
    }
    const selected = new Set(baseRole && Array.isArray(baseRole.permissions) ? baseRole.permissions : []);
    this._renderPermGroups(selected, this._editandoId === 'admin');
  },

  _renderPermGroups(selectedSet, isAdminRole) {
    const wrap = document.getElementById('rolePermGroups');
    if (!wrap) return;
    wrap.innerHTML = this._groups.map((g, gIdx) => {
      const items = (g.permissions || []).map((p) => {
        const checked = selectedSet.has(p.codigo);
        return `
          <label class="flex items-center justify-between gap-3 py-1.5 px-2.5 rounded-lg bg-white/[0.025] border border-white/[0.06] cursor-pointer">
            <span class="text-xs text-[#e2e8f0] leading-snug">${this._esc(p.descricao)}</span>
            <input type="checkbox" data-role-perm="${this._esc(p.codigo)}" data-role-group="${gIdx}" ${checked ? 'checked' : ''} class="accent-[#7138C8] w-4 h-4 shrink-0 cursor-pointer">
          </label>
        `;
      }).join('');
      return `
        <details ${gIdx === 0 || gIdx === 2 ? 'open' : ''} class="upd-advanced rounded-xl bg-white/[0.02] border border-white/[0.08] p-3">
          <summary class="flex items-center justify-between gap-2 cursor-pointer select-none">
            <div class="min-w-0">
              <div class="text-xs font-semibold text-white">${this._esc(g.titulo)}</div>
              <div class="text-[11px] text-[#7c8394]">${this._esc(g.descricao)}</div>
            </div>
            <button type="button" onclick="event.preventDefault(); event.stopPropagation(); rolesUI.toggleGrupo(${gIdx})" class="btn-secondary px-2 py-0.5 text-[10px] shrink-0">Alternar grupo</button>
          </summary>
          <div class="mt-2.5 pt-2.5 border-t border-white/[0.06] space-y-1.5">${items}</div>
        </details>
      `;
    }).join('');
    if (isAdminRole) {
      wrap.insertAdjacentHTML('afterbegin', '<div class="text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">O cargo Administrador mantém automaticamente as permissões críticas de segurança.</div>');
    }
  },

  toggleGrupo(gIdx) {
    const boxes = Array.from(document.querySelectorAll(`input[data-role-group="${gIdx}"]`));
    if (!boxes.length) return;
    const allChecked = boxes.every((b) => b.checked);
    boxes.forEach((b) => { b.checked = !allChecked; });
  },

  async salvar() {
    const nome = (document.getElementById('roleNome')?.value || '').trim();
    const descricao = (document.getElementById('roleDesc')?.value || '').trim();
    const nivel = Number(document.getElementById('roleNivel')?.value || 1);
    const msgEl = document.getElementById('roleModalMsg');
    if (!nome) {
      if (msgEl) msgEl.textContent = 'Informe o nome do cargo.';
      return;
    }
    const permissions = Array.from(document.querySelectorAll('input[data-role-perm]:checked'))
      .map((el) => el.getAttribute('data-role-perm'))
      .filter(Boolean);

    try {
      if (this._editandoId) {
        await window.api(`/api/roles/${encodeURIComponent(this._editandoId)}`, {
          method: 'PUT',
          body: { nome, descricao, nivel, permissions },
        });
      } else {
        await window.api('/api/roles', {
          method: 'POST',
          body: { nome, descricao, nivel, permissions },
        });
      }
      this.fecharModal();
      await this.carregar();
    } catch (e) {
      if (msgEl) msgEl.textContent = e.message || 'Erro ao salvar cargo';
    }
  },

  async excluirIdx(idx) {
    const role = this._roles[idx];
    if (!role || role.is_system) return;
    if (!confirm(`Excluir o cargo "${role.nome}"?`)) return;
    try {
      await window.api(`/api/roles/${encodeURIComponent(role.id)}`, { method: 'DELETE' });
      await this.carregar();
    } catch (e) {
      alert(e.message || 'Erro ao excluir cargo');
    }
  },
};
