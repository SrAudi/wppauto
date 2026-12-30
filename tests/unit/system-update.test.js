'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const updater = require('../../src/services/updater');
const updateRouter = require('../../src/routes/system-update');
const authMiddleware = require('../../src/middleware/auth');

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('updater: sanitizeConfigForClient nunca expõe github_token e isWithinMaintenanceWindow respeita janelas normais e noturnas', () => {
  const eff = updater.resolveEffectiveConfig({
    enabled: true,
    auto_apply: true,
    check_interval_minutes: 5, // clamp -> 15
    github_token: 'ghp_SuperSecretToken9876',
    remote_name: 'wppauto',
    branch: 'main',
  }, {});
  assert.equal(eff.check_interval_minutes, 15);
  const san = updater.sanitizeConfigForClient(eff);
  assert.equal('github_token' in san, false);
  assert.equal(san.has_github_token, true);
  assert.equal(san.github_token_masked, 'ghp_••••9876');

  // Sanitização de erro com token
  const leak = updater.sanitizeSecretText('fatal: failed with ghp_SuperSecretToken9876 and AUTHORIZATION: basic ABCDEF123==', 'ghp_SuperSecretToken9876');
  assert.equal(leak.includes('ghp_SuperSecretToken9876'), false);
  assert.equal(leak.includes('ABCDEF123'), false);

  // Janela normal: 02:00 - 05:00 America/Sao_Paulo (UTC-3 -> 06:30Z = 03:30 BRT; 15:00Z = 12:00 BRT)
  const cfgNormal = { window_enabled: true, window_start: '02:00', window_end: '05:00', timezone: 'America/Sao_Paulo' };
  assert.equal(updater.isWithinMaintenanceWindow(cfgNormal, Date.UTC(2026, 11, 29, 6, 30)), true);
  assert.equal(updater.isWithinMaintenanceWindow(cfgNormal, Date.UTC(2026, 11, 29, 15, 0)), false);

  // Janela virando meia-noite: 23:00 - 04:00 BRT (02:30Z = 23:30 BRT; 05:30Z = 02:30 BRT; 12:00Z = 09:00 BRT)
  const cfgOvernight = { window_enabled: true, window_start: '23:00', window_end: '04:00', timezone: 'America/Sao_Paulo' };
  assert.equal(updater.isWithinMaintenanceWindow(cfgOvernight, Date.UTC(2026, 11, 29, 2, 30)), true);
  assert.equal(updater.isWithinMaintenanceWindow(cfgOvernight, Date.UTC(2026, 11, 29, 5, 30)), true);
  assert.equal(updater.isWithinMaintenanceWindow(cfgOvernight, Date.UTC(2026, 11, 29, 12, 0)), false);
  assert.equal(updater.isWithinMaintenanceWindow({ window_enabled: false }, Date.UTC(2026, 11, 29, 12, 0)), true);
});

test('updater: checkForUpdates detecta commits pendentes com changelog e injeta header de auth sem vazar token', async () => {
  updater._resetStateForTest();
  const gitCalls = [];
  const fakeExec = async (bin, args) => {
    gitCalls.push({ bin, args });
    const joined = args.join(' ');
    if (joined.includes('--version')) return { stdout: 'git version 2.56.1' };
    if (joined.includes('rev-parse --short HEAD')) return { stdout: '5318222' };
    if (joined.includes('rev-parse HEAD')) return { stdout: '5318222000000000000000000000000000000000' };
    if (joined.includes('log -1 --pretty=%s')) return { stdout: 'commit inicial' };
    if (joined.includes('log -1 --pretty=%cI')) return { stdout: '2026-12-29T15:00:00-03:00' };
    if (joined.includes('rev-parse --abbrev-ref HEAD')) return { stdout: 'main' };
    if (joined.includes('remote -v')) return { stdout: 'wppauto\thttps://github.com/SrAudi/wppauto.git (fetch)' };
    if (joined.includes('status --porcelain')) return { stdout: '' };
    if (joined.includes('fetch wppauto main')) return { stdout: '' };
    if (joined.includes('rev-list --count')) return { stdout: '2' };
    if (joined.includes('log HEAD..wppauto/main')) {
      return {
        stdout: [
          'aaa1111|aaa1111000000000000000000000000000000000|2026-12-29T16:00:00Z|Audi|feat: melhora IA',
          'bbb2222|bbb2222000000000000000000000000000000000|2026-12-29T15:30:00Z|Audi|fix: presença whatsapp',
        ].join('\n'),
      };
    }
    if (joined.includes('rev-parse --short wppauto/main')) return { stdout: 'aaa1111' };
    return { stdout: '' };
  };

  const savedConfigs = new Map([['system_update', {
    remote_name: 'wppauto',
    branch: 'main',
    github_token: 'ghp_PrivateToken1234',
  }]]);
  const fakeDb = {
    channelConfigs: {
      get: async (id) => savedConfigs.get(id) || null,
      set: async (id, patch) => {
        const next = { ...(savedConfigs.get(id) || {}), ...patch };
        savedConfigs.set(id, next);
        return next;
      },
    },
  };

  const res = await updater.checkForUpdates({ db: fakeDb, execFileImpl: fakeExec });
  assert.equal(res.ok, true);
  assert.equal(res.update_available, true);
  assert.equal(res.behind_count, 2);
  assert.equal(res.commits.length, 2);
  assert.equal(res.commits[0].short, 'aaa1111');
  assert.equal(res.commits[0].message, 'feat: melhora IA');

  const fetchCall = gitCalls.find((c) => c.args.includes('fetch'));
  assert.ok(fetchCall && fetchCall.args.some((a) => a.startsWith('http.extraHeader=AUTHORIZATION: basic ')));
});

test('updater: applyUpdate executa npm install/build:client condicionais, bloqueia dirty e faz rollback automático se check-syntax falhar', async () => {
  updater._resetStateForTest();
  const saved = new Map([['system_update', { remote_name: 'wppauto', branch: 'main', allow_dirty_stash: false, run_syntax_check: true }]]);
  const fakeDb = {
    channelConfigs: {
      get: async (id) => saved.get(id) || null,
      set: async (id, patch) => { const next = { ...(saved.get(id) || {}), ...patch }; saved.set(id, next); return next; },
    },
    auditLogs: { create: async () => ({ id: 'a1' }) },
  };

  // 1. Working tree dirty -> bloqueia quando allow_dirty_stash=false
  const dirtyRes = await updater.applyUpdate({
    db: fakeDb,
    skipRestart: true,
    execFileImpl: async (bin, args) => {
      const j = args.join(' ');
      if (j.includes('--version')) return { stdout: 'git 2.56' };
      if (j.includes('rev-parse HEAD')) return { stdout: '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
      if (j.includes('status --porcelain')) return { stdout: ' M src/server.js' };
      return { stdout: '' };
    },
  });
  assert.equal(dirtyRes.ok, false);
  assert.match(dirtyRes.message, /arquivos locais modificados/i);

  // 2. Falha no check-syntax -> rollback automático para commit anterior
  const rollbackCommands = [];
  const failRes = await updater.applyUpdate({
    db: fakeDb,
    skipRestart: true,
    execFileImpl: async (bin, args) => {
      const j = args.join(' ');
      rollbackCommands.push(`${path.basename(bin)} ${j}`);
      if (j.includes('--version')) return { stdout: 'git 2.56' };
      if (j.includes('rev-parse HEAD')) return { stdout: '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
      if (j.includes('rev-parse wppauto/main')) return { stdout: '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' };
      if (j.includes('diff --name-only')) return { stdout: 'src/server.js' };
      if (j.includes('check-syntax.js')) throw new Error('SyntaxError simulado');
      return { stdout: '' };
    },
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.rolled_back, true);
  assert.ok(rollbackCommands.some((c) => c.includes('reset --hard 1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')));

  // 3. Sucesso completo com package-lock.json e firebase-init.js alterados
  const okCommands = [];
  const okRes = await updater.applyUpdate({
    db: fakeDb,
    skipRestart: true,
    execFileImpl: async (bin, args) => {
      const j = args.join(' ');
      okCommands.push(j);
      if (j.includes('--version')) return { stdout: 'git 2.56' };
      if (j.includes('rev-parse HEAD')) return { stdout: '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
      if (j.includes('rev-parse wppauto/main')) return { stdout: '3333333ccccccccccccccccccccccccccccccccc' };
      if (j.includes('diff --name-only')) return { stdout: 'package-lock.json\nsrc/client/firebase-init.js' };
      return { stdout: '' };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.updated, true);
  assert.equal(okRes.deps_installed, true);
  assert.equal(okRes.client_rebuilt, true);
  assert.ok(okCommands.some((c) => c.includes('install --no-audit --no-fund')));
  assert.ok(okCommands.some((c) => c.includes('run build:client')));
  assert.equal(saved.get('system_update').previous_commit, '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

  // 4. Rollback manual para previous_commit
  const rbRes = await updater.rollbackToPrevious({
    db: fakeDb,
    skipRestart: true,
    execFileImpl: async (bin, args) => {
      const j = args.join(' ');
      if (j.includes('--version')) return { stdout: 'git 2.56' };
      if (j.includes('rev-parse HEAD')) return { stdout: '3333333ccccccccccccccccccccccccccccccccc' };
      if (j.includes('diff --name-only')) return { stdout: 'src/server.js' };
      return { stdout: '' };
    },
  });
  assert.equal(rbRes.ok, true);
  assert.equal(rbRes.rolled_back, true);
  assert.equal(rbRes.to, '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
});

test('Rotas /api/system/update exigem permissão system.update, preservam github_token e frontend registra aba Atualizações', async () => {
  updater._resetStateForTest();
  const configs = new Map();
  let currentRolePerms = [];
  let currentNivel = 1;

  const fakeDb = {
    users: {
      getByIdWithRelations: async () => ({
        id: 'u_test',
        nome: 'Tester',
        cargo_id: currentNivel >= 3 ? 'admin' : 'atendente',
        cargo_nivel: currentNivel,
        departamento_id: 'atendimento',
        ativo: true,
      }),
    },
    roles: { getPermissions: async () => currentRolePerms },
    channelConfigs: {
      get: async (id) => configs.get(id) || null,
      set: async (id, patch) => { const next = { ...(configs.get(id) || {}), ...patch }; configs.set(id, next); return next; },
    },
    auditLogs: { create: async () => ({ id: 'a1' }) },
  };

  authMiddleware.setAuthDepsForTest({ db: fakeDb, auth: { verifyIdToken: async () => ({ uid: 'u_test' }) } });
  updateRouter.setExecFileForTest(async (bin, args) => {
    const j = args.join(' ');
    if (j.includes('--version')) return { stdout: 'git 2.56' };
    if (j.includes('rev-parse --short HEAD')) return { stdout: '5318222' };
    if (j.includes('rev-parse HEAD')) return { stdout: '5318222000000000000000000000000000000000' };
    if (j.includes('rev-parse --abbrev-ref HEAD')) return { stdout: 'main' };
    return { stdout: '' };
  });

  try {
    const app = express();
    app.use(express.json());
    app.use('/api/system/update', updateRouter);

    await withServer(app, async (baseUrl) => {
      const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };

      // 1. Atendente sem permissão -> 403
      const denied = await fetch(`${baseUrl}/api/system/update/status`, { headers });
      assert.equal(denied.status, 403);

      // 2. Admin com system.update -> 200 e salva config preservando token
      currentNivel = 3;
      currentRolePerms = ['system.update'];
      const put1 = await fetch(`${baseUrl}/api/system/update/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ enabled: true, auto_apply: false, check_interval_minutes: 30, github_token: 'ghp_KeepMe12345' }),
      });
      assert.equal(put1.status, 200);
      const put1Json = await put1.json();
      assert.equal(put1Json.config.has_github_token, true);
      assert.equal('github_token' in put1Json.config, false);

      // Atualiza outro campo sem reenviar token -> preserva token anterior
      const put2 = await fetch(`${baseUrl}/api/system/update/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ branch: 'main', auto_apply: true }),
      });
      assert.equal(put2.status, 200);
      assert.equal(configs.get('system_update').github_token, 'ghp_KeepMe12345');

      const stRes = await fetch(`${baseUrl}/api/system/update/status`, { headers });
      assert.equal(stRes.status, 200);
      const stJson = await stRes.json();
      assert.equal(stJson.repo.commit_short, '5318222');
      assert.equal(stJson.config.auto_apply, true);
    });
  } finally {
    updater.stopUpdateScheduler();
    updateRouter.setExecFileForTest(null);
    authMiddleware.setAuthDepsForTest(null);
  }

  // Verificação estática de UI e scripts .bat
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'app.html'), 'utf8');
  assert.ok(html.includes('id="nav-atualizacoes"'));
  assert.ok(html.includes('id="secao-atualizacoes"'));
  assert.ok(html.includes('/js/system-update.js'));
  const startBat = fs.readFileSync(path.join(__dirname, '..', '..', 'start.bat'), 'utf8');
  assert.ok(startBat.includes('WPP_SUPERVISED=1') && startBat.includes('"75"'));
  const iniciarBat = fs.readFileSync(path.join(__dirname, '..', '..', 'Iniciar-Central-JC.bat'), 'utf8');
  assert.ok(iniciarBat.includes('WPP_SUPERVISED=1') && iniciarBat.includes('"75"'));
});
