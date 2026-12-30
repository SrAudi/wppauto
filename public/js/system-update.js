/**
 * system-update.js — Gestão clean & animada da aba Atualizações do Sistema (Admin).
 */

window.systemUpdate = {
  _status: null,
  _reconnectTimer: null,

  _esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  _isAdmin() {
    return Boolean(window.app && window.app.usuario && Number(window.app.usuario.cargo_nivel) >= 3);
  },

  _fmtDate(ts) {
    if (!ts) return 'Nunca';
    try {
      return new Date(ts).toLocaleString('pt-BR', {
        day: '2-digit', month: '2-digit',
        hour: '2-digit', minute: '2-digit',
      });
    } catch (e) {
      return String(ts);
    }
  },

  _setMsg(text, isErr = false) {
    const el = document.getElementById('updConfigMsg');
    if (!el) return;
    el.textContent = text || '';
    el.className = isErr ? 'text-xs text-red-400' : 'text-xs text-emerald-400';
  },

  _setOrb(kind) {
    const orb = document.getElementById('updOrb');
    const icon = document.getElementById('updOrbIcon');
    const hero = document.getElementById('updHeroCard');
    if (!orb || !icon) return;

    orb.className = `upd-orb is-${kind}`;
    if (hero) hero.classList.toggle('is-available', kind === 'available');

    if (kind === 'available') {
      icon.classList.remove('upd-spin');
      icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"></path>';
    } else if (kind === 'busy') {
      icon.classList.add('upd-spin');
      icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path>';
    } else if (kind === 'error') {
      icon.classList.remove('upd-spin');
      icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"></path>';
    } else {
      icon.classList.remove('upd-spin');
      icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path>';
    }
  },

  _stageLabel(stage) {
    const map = {
      checking: 'Verificando…',
      fetching: 'Baixando novidades…',
      applying: 'Aplicando melhorias…',
      installing: 'Atualizando componentes…',
      building: 'Preparando interface…',
      checking_syntax: 'Validando integridade…',
      rolling_back: 'Restaurando versão segura…',
      restarting: 'Reiniciando servidor…',
      error: 'Atenção',
    };
    return map[stage] || '';
  },

  onToggleUI() {
    const enabled = Boolean(document.getElementById('updEnabled')?.checked);
    const autoApply = Boolean(document.getElementById('updAutoApply')?.checked);
    const winEnabled = Boolean(document.getElementById('updWindowEnabled')?.checked);

    const intervalWrap = document.getElementById('updIntervalWrap');
    const windowWrap = document.getElementById('updWindowWrap');
    const windowTimes = document.getElementById('updWindowTimes');

    if (intervalWrap) intervalWrap.classList.toggle('is-open', enabled);
    if (windowWrap) windowWrap.classList.toggle('is-open', autoApply);
    if (windowTimes) {
      windowTimes.classList.toggle('opacity-45', !winEnabled);
      windowTimes.classList.toggle('pointer-events-none', !winEnabled);
    }
  },

  async carregarStatus() {
    if (!this._isAdmin()) return null;
    try {
      const res = await window.api('/api/system/update/status');
      this._status = res || null;
      this._atualizarBadgeMenu(res && res.runtime);
      return this._status;
    } catch (e) {
      return null;
    }
  },

  _atualizarBadgeMenu(runtime) {
    const badge = document.getElementById('badgeMenuUpdate');
    if (!badge) return;
    const avail = Boolean(runtime && runtime.update_available && Number(runtime.behind_count) > 0);
    badge.classList.toggle('hidden', !avail);
    if (avail) {
      badge.textContent = Number(runtime.behind_count) > 1 ? `${runtime.behind_count} novas` : 'Nova';
    }
  },

  async carregar() {
    if (!this._isAdmin()) return;
    try {
      const res = await window.api('/api/system/update/status');
      this._status = res || null;
      this._renderTudo(res);
    } catch (e) {
      this._setMsg((e && e.data && e.data.message) || e.message || 'Erro ao carregar status de atualização', true);
    }
  },

  _renderTudo(data) {
    if (!data) return;
    const repo = data.repo || {};
    const runtime = data.runtime || {};
    const cfg = data.config || {};

    this._atualizarBadgeMenu(runtime);

    const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val != null ? String(val) : ''; };
    const setChk = (id, val) => { const el = document.getElementById(id); if (el) el.checked = Boolean(val); };

    const titleEl = document.getElementById('updHeroTitle');
    const subEl = document.getElementById('updHeroSubtitle');
    const pillEl = document.getElementById('updVersionPill');
    const btnApply = document.getElementById('btnUpdAplicar');
    const localNotice = document.getElementById('updLocalNotice');
    const localNoticeText = document.getElementById('updLocalNoticeText');

    const lastCheckStr = cfg.last_check_at || runtime.checked_at
      ? `Última verificação: ${this._fmtDate(cfg.last_check_at || runtime.checked_at)}`
      : 'Ainda não verificado';

    if (pillEl) {
      if (repo.commit_short) {
        pillEl.textContent = `Build ${repo.commit_short}`;
        pillEl.classList.remove('hidden');
      } else {
        pillEl.classList.add('hidden');
      }
    }

    const activeStages = ['checking', 'fetching', 'applying', 'installing', 'building', 'checking_syntax', 'rolling_back', 'restarting'];
    if (activeStages.includes(runtime.stage)) {
      this._setOrb('busy');
      if (titleEl) titleEl.textContent = this._stageLabel(runtime.stage) || 'Processando…';
      if (subEl) subEl.textContent = runtime.message || lastCheckStr;
    } else if (runtime.update_available && Number(runtime.behind_count) > 0) {
      this._setOrb('available');
      if (titleEl) {
        titleEl.textContent = Number(runtime.behind_count) === 1
          ? '1 nova atualização disponível'
          : `${runtime.behind_count} novas atualizações disponíveis`;
      }
      if (subEl) subEl.textContent = `${lastCheckStr} · Clique em "Atualizar agora" para instalar com segurança`;
    } else if (runtime.stage === 'error') {
      this._setOrb('error');
      if (titleEl) titleEl.textContent = 'Não foi possível verificar atualizações';
      if (subEl) subEl.textContent = runtime.last_error || runtime.message || lastCheckStr;
    } else {
      this._setOrb('ok');
      if (titleEl) titleEl.textContent = 'Seu sistema está atualizado';
      if (subEl) subEl.textContent = `${lastCheckStr} · Seus dados, configurações e WhatsApp são preservados`;
    }

    if (btnApply) {
      btnApply.classList.toggle('hidden', !(runtime.update_available && Number(runtime.behind_count) > 0));
    }

    if (localNotice && localNoticeText) {
      if (!repo.git_available) {
        localNoticeText.textContent = 'Atualizador indisponível neste computador (Git não encontrado). Você pode informar o caminho em "Opções avançadas".';
        localNotice.classList.remove('hidden');
      } else if (repo.dirty && !cfg.allow_dirty_stash && runtime.update_available) {
        localNoticeText.textContent = 'Existem ajustes locais pendentes neste servidor. Ative "Guardar ajustes locais automaticamente" em Opções avançadas para atualizar.';
        localNotice.classList.remove('hidden');
      } else {
        localNotice.classList.add('hidden');
      }
    }

    this._renderChangelog(runtime);

    // Formulário
    setChk('updEnabled', cfg.enabled);
    setVal('updInterval', cfg.check_interval_minutes || 60);
    setVal('updRemoteName', cfg.remote_name || 'wppauto');
    setVal('updBranch', cfg.branch || 'main');
    setChk('updAutoApply', cfg.auto_apply);
    setChk('updWindowEnabled', cfg.window_enabled !== false);
    setVal('updWindowStart', cfg.window_start || '02:00');
    setVal('updWindowEnd', cfg.window_end || '05:00');
    setVal('updGithubToken', '');
    setVal('updGitPath', cfg.git_path || '');
    setChk('updRunSyntaxCheck', cfg.run_syntax_check !== false);
    setChk('updAllowDirtyStash', Boolean(cfg.allow_dirty_stash));
    this.onToggleUI();

    const tokStatus = document.getElementById('updTokenStatus');
    const btnClearTok = document.getElementById('btnUpdClearToken');
    const btnUseEnvTok = document.getElementById('btnUpdUseEnvToken');
    if (tokStatus) {
      if (cfg.has_github_token && cfg.github_token_source === 'env') {
        tokStatus.textContent = `Token ativo via ambiente: ${cfg.github_token_masked}`;
        tokStatus.className = 'text-[11px] text-emerald-400 mt-1';
      } else if (cfg.has_github_token) {
        tokStatus.textContent = `Token salvo: ${cfg.github_token_masked} (deixe em branco para manter)`;
        tokStatus.className = 'text-[11px] text-emerald-400 mt-1';
      } else {
        tokStatus.textContent = 'Necessário apenas se o repositório for privado.';
        tokStatus.className = 'text-[11px] text-[#7c8394] mt-1';
      }
    }
    if (btnClearTok) btnClearTok.classList.toggle('hidden', !cfg.has_github_token);
    if (btnUseEnvTok) btnUseEnvTok.classList.toggle('hidden', !(cfg.env_token_available && cfg.github_token_source !== 'env'));

    // Rollback (mostra apenas quando existe versão anterior)
    const rbCard = document.getElementById('updRollbackCard');
    const rbInfo = document.getElementById('updRollbackInfo');
    if (rbCard) rbCard.classList.toggle('hidden', !cfg.previous_commit);
    if (rbInfo && cfg.previous_commit) {
      rbInfo.textContent = `Caso perceba qualquer problema após atualizar, você pode voltar para a versão anterior (${String(cfg.previous_commit).slice(0, 7)}) com 1 clique.`;
    }

    // Histórico clean em cards
    const histList = document.getElementById('updHistoryList');
    const histCount = document.getElementById('updHistoryCount');
    if (histList) {
      const hist = Array.isArray(cfg.history) ? cfg.history : [];
      if (histCount) histCount.textContent = hist.length ? `${hist.length} registro(s)` : '';
      if (!hist.length) {
        histList.innerHTML = '<div class="text-xs text-[#7c8394] py-4 text-center">Nenhuma atualização realizada ainda.</div>';
      } else {
        histList.innerHTML = hist.map((h) => {
          const isOk = h.status === 'ok';
          const isRb = h.status === 'rolled_back';
          const badgeClass = isOk
            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
            : (isRb ? 'bg-amber-500/15 text-amber-300 border-amber-500/35' : 'bg-red-500/15 text-red-300 border-red-500/35');
          const badgeText = isOk ? 'Concluída' : (isRb ? 'Revertida' : 'Falhou');
          const title = h.action === 'rollback' ? 'Restauração para versão anterior' : 'Atualização do sistema';
          const modeLabel = h.trigger === 'scheduled' ? 'Automática' : 'Manual';
          return `
            <div class="p-3 rounded-xl bg-white/[0.025] border border-white/[0.06] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-medium text-white">${this._esc(title)}</span>
                  <span class="px-2 py-0.5 rounded-full text-[10px] font-medium border ${badgeClass}">${badgeText}</span>
                  <span class="text-[10px] text-[#7c8394]">${modeLabel}</span>
                </div>
                ${h.message ? `<div class="text-[11px] text-[#9ea5b8] mt-1 truncate">${this._esc(h.message)}</div>` : ''}
              </div>
              <span class="text-[11px] text-[#7c8394] shrink-0">${this._esc(this._fmtDate(h.at))}</span>
            </div>
          `;
        }).join('');
      }
    }
  },

  _renderChangelog(runtime) {
    const wrap = document.getElementById('updChangelogWrap');
    const title = document.getElementById('updChangelogTitle');
    const list = document.getElementById('updChangelogList');
    if (!wrap || !list) return;
    const commits = Array.isArray(runtime && runtime.commits) ? runtime.commits : [];
    if (!runtime || !runtime.update_available || !commits.length) {
      wrap.classList.add('hidden');
      list.innerHTML = '';
      return;
    }
    if (title) {
      title.textContent = commits.length === 1
        ? 'Novidade incluída nesta atualização'
        : `${commits.length} melhorias incluídas nesta atualização`;
    }
    list.innerHTML = commits.map((c) => `
      <div class="upd-changelog-item p-3 rounded-xl bg-white/[0.03] border border-white/[0.07] flex items-center justify-between gap-3 text-xs">
        <div class="flex items-center gap-2.5 min-w-0">
          <span class="w-1.5 h-1.5 rounded-full bg-[#a87ff0] shrink-0"></span>
          <span class="text-[#F5F5F7] truncate">${this._esc(c.message)}</span>
        </div>
        <span class="text-[11px] text-[#7c8394] shrink-0">${this._esc(this._fmtDate(c.date))}</span>
      </div>
    `).join('');
    wrap.classList.remove('hidden');
  },

  handleStatusEvent(payload) {
    if (!payload) return;
    this._atualizarBadgeMenu(payload);
    const banner = document.getElementById('updLiveBanner');
    const txt = document.getElementById('updLiveText');
    const stageEl = document.getElementById('updLiveStage');

    const activeStages = ['checking', 'fetching', 'applying', 'installing', 'building', 'checking_syntax', 'rolling_back', 'restarting'];
    const isBusy = activeStages.includes(payload.stage);
    if (banner) banner.classList.toggle('hidden', !isBusy);
    if (txt) txt.textContent = payload.message || this._stageLabel(payload.stage);
    if (stageEl) stageEl.textContent = this._stageLabel(payload.stage);
    if (isBusy) this._setOrb('busy');

    if (payload.stage === 'restarting') {
      this._aguardarReconexao();
    } else if ((payload.stage === 'available' || payload.stage === 'up_to_date' || payload.stage === 'error') && window.app && window.app.secaoAtual === 'atualizacoes') {
      this.carregar();
    }
  },

  _aguardarReconexao() {
    if (this._reconnectTimer) return;
    this._reconnectTimer = setInterval(async () => {
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (res.ok) {
          clearInterval(this._reconnectTimer);
          this._reconnectTimer = null;
          window.location.reload();
        }
      } catch (e) { /* servidor ainda reiniciando */ }
    }, 2000);
  },

  _coletarFormulario() {
    const val = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
    const chk = (id) => { const el = document.getElementById(id); return Boolean(el && el.checked); };
    const payload = {
      enabled: chk('updEnabled'),
      auto_apply: chk('updAutoApply'),
      check_interval_minutes: Number(val('updInterval')) || 60,
      window_enabled: chk('updWindowEnabled'),
      window_start: val('updWindowStart') || '02:00',
      window_end: val('updWindowEnd') || '05:00',
      remote_name: val('updRemoteName') || 'wppauto',
      branch: val('updBranch') || 'main',
      git_path: val('updGitPath'),
      run_syntax_check: chk('updRunSyntaxCheck'),
      allow_dirty_stash: chk('updAllowDirtyStash'),
    };
    const tok = String(val('updGithubToken') || '').trim();
    if (tok) payload.github_token = tok;
    return payload;
  },

  async salvarConfig() {
    const btn = document.getElementById('btnUpdSalvar');
    if (btn) btn.disabled = true;
    this._setMsg('Salvando preferências…', false);
    try {
      await window.api('/api/system/update/config', { method: 'PUT', body: this._coletarFormulario() });
      await this.carregar();
      this._setMsg('Preferências salvas com sucesso!', false);
    } catch (e) {
      this._setMsg((e && e.data && e.data.message) || e.message || 'Erro ao salvar preferências', true);
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  async limparToken() {
    if (!confirm('Remover o token GitHub salvo?')) return;
    try {
      await window.api('/api/system/update/config', { method: 'PUT', body: { clear_github_token: true } });
      await this.carregar();
      this._setMsg('Token removido.', false);
    } catch (e) {
      this._setMsg((e && e.data && e.data.message) || e.message || 'Erro ao remover token', true);
    }
  },

  async usarTokenEnv() {
    try {
      await window.api('/api/system/update/config', { method: 'PUT', body: { use_env_github_token: true } });
      await this.carregar();
      this._setMsg('Token do ambiente ativado.', false);
    } catch (e) {
      this._setMsg((e && e.data && e.data.message) || e.message || 'Erro ao ativar token', true);
    }
  },

  async verificarAgora() {
    const btn = document.getElementById('btnUpdVerificar');
    const icon = document.getElementById('updCheckIcon');
    if (btn) btn.disabled = true;
    if (icon) icon.classList.add('upd-spin');
    this._setOrb('busy');
    try {
      const res = await window.api('/api/system/update/check', { method: 'POST', body: {} });
      await this.carregar();
      this._setMsg(
        res && res.update_available
          ? 'Nova atualização pronta para instalar!'
          : 'Tudo certo — seu sistema já está na versão mais recente.',
        false
      );
    } catch (e) {
      this._setOrb('error');
      this._setMsg((e && e.data && e.data.message) || e.message || 'Não foi possível verificar agora', true);
    } finally {
      if (btn) btn.disabled = false;
      if (icon) icon.classList.remove('upd-spin');
    }
  },

  async aplicarAgora() {
    if (!confirm('Deseja instalar a atualização agora? O sistema será reiniciado rapidamente após a conclusão.')) return;
    const btn = document.getElementById('btnUpdAplicar');
    if (btn) btn.disabled = true;
    this._setOrb('busy');
    try {
      const res = await window.api('/api/system/update/apply', { method: 'POST', body: {} });
      if (res && res.updated) {
        this._setMsg('Atualização instalada! Reiniciando o sistema…', false);
        this._aguardarReconexao();
      } else {
        this._setMsg((res && res.message) || 'Sistema já está atualizado.', false);
      }
    } catch (e) {
      this._setOrb('error');
      this._setMsg((e && e.data && e.data.message) || e.message || 'Não foi possível concluir a atualização', true);
      await this.carregar();
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  async reverterAnterior() {
    if (!confirm('Deseja restaurar a versão anterior do sistema? O servidor será reiniciado.')) return;
    this._setOrb('busy');
    try {
      await window.api('/api/system/update/rollback', { method: 'POST', body: {} });
      this._setMsg('Versão anterior restaurada! Reiniciando…', false);
      this._aguardarReconexao();
    } catch (e) {
      this._setOrb('error');
      this._setMsg((e && e.data && e.data.message) || e.message || 'Não foi possível restaurar a versão anterior', true);
    }
  },
};
