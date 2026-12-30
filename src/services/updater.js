'use strict';

/**
 * services/updater.js — Sistema de Auto-Atualização via GitHub (configurável pelo Admin).
 *
 * - Autodetecta git.exe no Windows (mesmo fora do PATH padrão).
 * - Suporta repositórios públicos e privados (GitHub PAT mascarado em memória via http.extraHeader).
 * - Verificação periódica + janela de manutenção opcional para auto_apply.
 * - Instalação condicional de dependências (package-lock.json), rebuild do cliente (firebase-init.js)
 *   e validação de sintaxe (scripts/check-syntax.js) antes de reiniciar.
 * - Rollback automático para previous_commit em caso de qualquer falha.
 * - Reinício gracioso supervisionado (EXIT_CODE=75 nos scripts .bat) ou fallback detached.
 */

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const CONFIG_DOC_ID = 'system_update';
const RESTART_EXIT_CODE = 75;
const ROOT_DIR = path.join(__dirname, '..', '..');
const MAX_HISTORY_ENTRIES = 15;
const GIT_TIMEOUT_MS = 60 * 1000;
const NPM_TIMEOUT_MS = 5 * 60 * 1000;

const DEFAULT_CONFIG = {
  enabled: false,
  auto_apply: false,
  check_interval_minutes: 60,
  window_enabled: true,
  window_start: '02:00',
  window_end: '05:00',
  timezone: 'America/Sao_Paulo',
  remote_name: 'wppauto',
  branch: 'main',
  git_path: '',
  github_token: '',
  github_token_cleared: false,
  allow_dirty_stash: false,
  run_syntax_check: true,
  last_check_at: null,
  last_update_at: null,
  previous_commit: null,
  history: [],
  updated_at: null,
  updated_by: null,
};

let schedulerTimer = null;
let schedulerDeps = null;
let isChecking = false;
let isUpdating = false;
let runtimeState = {
  stage: 'idle', // idle | checking | available | up_to_date | fetching | applying | installing | building | checking_syntax | rolling_back | restarting | error
  message: '',
  update_available: false,
  behind_count: 0,
  commits: [],
  last_error: null,
  checked_at: null,
};

function sanitizeSecretText(text, secret) {
  let out = String(text || '');
  if (secret && String(secret).trim()) {
    const clean = String(secret).trim();
    const b64 = Buffer.from(`x-access-token:${clean}`).toString('base64');
    out = out.split(clean).join('***').split(b64).join('***');
  }
  return out.replace(/AUTHORIZATION:\s*basic\s+[A-Za-z0-9+/=]+/gi, 'AUTHORIZATION: basic ***');
}

function maskToken(token) {
  const clean = String(token || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

function normalizeTimeHHMM(raw, fallback) {
  const str = String(raw || '').trim();
  if (/^([01]\d|2[0-3]):([0-5]\d)$/.test(str)) return str;
  return fallback;
}

function normalizeRefName(raw, fallback) {
  const str = String(raw || '').trim();
  if (!str) return fallback;
  // Permite apenas caracteres seguros de nome de remote/branch git
  if (!/^[A-Za-z0-9._/-]{1,80}$/.test(str) || str.startsWith('-') || str.includes('..')) {
    return fallback;
  }
  return str;
}

function normalizeHistory(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === 'object')
    .slice(0, MAX_HISTORY_ENTRIES)
    .map((item) => ({
      at: Number(item.at) || Date.now(),
      action: String(item.action || 'update').slice(0, 30),
      from: item.from ? String(item.from).slice(0, 40) : null,
      to: item.to ? String(item.to).slice(0, 40) : null,
      status: String(item.status || 'ok').slice(0, 30),
      trigger: String(item.trigger || 'manual').slice(0, 30),
      user_id: item.user_id ? String(item.user_id) : null,
      message: item.message ? String(item.message).slice(0, 260) : '',
    }));
}

function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawInt = Number(src.check_interval_minutes);
  const checkInterval = Number.isFinite(rawInt)
    ? Math.max(15, Math.min(1440, Math.floor(rawInt)))
    : DEFAULT_CONFIG.check_interval_minutes;

  return {
    enabled: Boolean(src.enabled),
    auto_apply: Boolean(src.auto_apply),
    check_interval_minutes: checkInterval,
    window_enabled: src.window_enabled === undefined ? true : Boolean(src.window_enabled),
    window_start: normalizeTimeHHMM(src.window_start, DEFAULT_CONFIG.window_start),
    window_end: normalizeTimeHHMM(src.window_end, DEFAULT_CONFIG.window_end),
    timezone: String(src.timezone || DEFAULT_CONFIG.timezone).trim().slice(0, 60) || DEFAULT_CONFIG.timezone,
    remote_name: normalizeRefName(src.remote_name, DEFAULT_CONFIG.remote_name),
    branch: normalizeRefName(src.branch, DEFAULT_CONFIG.branch),
    git_path: String(src.git_path || '').trim().slice(0, 260),
    github_token: typeof src.github_token === 'string' ? src.github_token.trim() : '',
    github_token_cleared: src.github_token_cleared === true,
    allow_dirty_stash: Boolean(src.allow_dirty_stash),
    run_syntax_check: src.run_syntax_check === undefined ? true : Boolean(src.run_syntax_check),
    last_check_at: src.last_check_at ? Number(src.last_check_at) : null,
    last_update_at: src.last_update_at ? Number(src.last_update_at) : null,
    previous_commit: src.previous_commit ? String(src.previous_commit).trim().slice(0, 40) : null,
    history: normalizeHistory(src.history),
    updated_at: src.updated_at ? Number(src.updated_at) : null,
    updated_by: src.updated_by ? String(src.updated_by) : null,
  };
}

function resolveEffectiveConfig(saved = {}, env = process.env) {
  const src = saved && typeof saved === 'object' ? saved : {};
  const savedToken = typeof src.github_token === 'string' ? src.github_token.trim() : '';
  const envToken = env && typeof env.GITHUB_UPDATE_TOKEN === 'string' ? env.GITHUB_UPDATE_TOKEN.trim() : '';
  const cleared = src.github_token_cleared === true;

  let effectiveToken = '';
  let tokenSource = 'none';
  if (savedToken) {
    effectiveToken = savedToken;
    tokenSource = 'firestore';
  } else if (!cleared && envToken) {
    effectiveToken = envToken;
    tokenSource = 'env';
  }

  const normalized = normalizeConfig({
    ...src,
    github_token: effectiveToken,
  });

  return {
    ...normalized,
    github_token_source: tokenSource,
    env_token_available: Boolean(envToken),
  };
}

function sanitizeConfigForClient(rawConfig) {
  const src = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const cfg = normalizeConfig(src);
  return {
    enabled: cfg.enabled,
    auto_apply: cfg.auto_apply,
    check_interval_minutes: cfg.check_interval_minutes,
    window_enabled: cfg.window_enabled,
    window_start: cfg.window_start,
    window_end: cfg.window_end,
    timezone: cfg.timezone,
    remote_name: cfg.remote_name,
    branch: cfg.branch,
    git_path: cfg.git_path,
    has_github_token: Boolean(cfg.github_token),
    github_token_masked: maskToken(cfg.github_token),
    github_token_source: src.github_token_source || (cfg.github_token ? 'firestore' : 'none'),
    env_token_available: Boolean(src.env_token_available),
    allow_dirty_stash: cfg.allow_dirty_stash,
    run_syntax_check: cfg.run_syntax_check,
    last_check_at: cfg.last_check_at,
    last_update_at: cfg.last_update_at,
    previous_commit: cfg.previous_commit,
    history: cfg.history,
    updated_at: cfg.updated_at,
  };
}

function isWithinMaintenanceWindow(config, now = Date.now()) {
  const cfg = normalizeConfig(config);
  if (!cfg.window_enabled) return true;

  const parseMin = (hhmm) => {
    const [h, m] = String(hhmm).split(':').map((n) => Number(n));
    return (h * 60) + m;
  };
  const startMin = parseMin(cfg.window_start);
  const endMin = parseMin(cfg.window_end);
  if (startMin === endMin) return true;

  let hour = 0;
  let minute = 0;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: cfg.timezone || 'America/Sao_Paulo',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(now));
    const hPart = parts.find((p) => p.type === 'hour');
    const mPart = parts.find((p) => p.type === 'minute');
    hour = Number(hPart ? hPart.value : 0) % 24;
    minute = Number(mPart ? mPart.value : 0);
  } catch (e) {
    const d = new Date(now);
    hour = d.getHours();
    minute = d.getMinutes();
  }
  const curMin = (hour * 60) + minute;

  if (startMin < endMin) {
    return curMin >= startMin && curMin < endMin;
  }
  // Janela que atravessa a meia-noite (ex.: 23:00 -> 05:00)
  return curMin >= startMin || curMin < endMin;
}

function resolveGitBinary(config = {}, env = process.env, existsFn = fs.existsSync) {
  const candidates = [];
  if (config && config.git_path) candidates.push(String(config.git_path).trim());
  if (env && env.GIT_PATH) candidates.push(String(env.GIT_PATH).trim());
  if (process.platform === 'win32') {
    const localAppData = (env && env.LOCALAPPDATA) || '';
    if (localAppData) candidates.push(path.join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe'));
    candidates.push('C:\\Program Files\\Git\\cmd\\git.exe');
    candidates.push('C:\\Program Files (x86)\\Git\\cmd\\git.exe');
  }
  for (const c of candidates) {
    if (c && existsFn(c)) return c;
  }
  return 'git';
}

function defaultExecFile(bin, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout ? String(stdout) : '';
        err.stderr = stderr ? String(stderr) : '';
        return reject(err);
      }
      return resolve({
        stdout: stdout ? String(stdout) : '',
        stderr: stderr ? String(stderr) : '',
      });
    });
  });
}

async function runGit(args, { config = {}, cwd = ROOT_DIR, useAuthHeader = false, execFileImpl = defaultExecFile, existsFn = fs.existsSync } = {}) {
  const gitBin = resolveGitBinary(config, process.env, existsFn);
  const token = useAuthHeader && config && config.github_token ? String(config.github_token).trim() : '';
  const finalArgs = token
    ? ['-c', `http.extraHeader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`, ...args]
    : args;

  try {
    const res = await execFileImpl(gitBin, finalArgs, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return {
      stdout: String((res && res.stdout) || '').trim(),
      stderr: String((res && res.stderr) || '').trim(),
      gitBin,
    };
  } catch (err) {
    const rawDetail = (err && (err.stderr || err.message)) || 'Erro ao executar git';
    const cleanErr = new Error(sanitizeSecretText(rawDetail, token));
    cleanErr.code = err && err.code;
    throw cleanErr;
  }
}

async function runNpm(args, { cwd = ROOT_DIR, execFileImpl = defaultExecFile } = {}) {
  const isWin = process.platform === 'win32';
  const bin = isWin ? (process.env.ComSpec || 'cmd.exe') : 'npm';
  const finalArgs = isWin ? ['/d', '/s', '/c', `npm.cmd ${args.join(' ')}`] : args;
  const res = await execFileImpl(bin, finalArgs, {
    cwd,
    timeout: NPM_TIMEOUT_MS,
    windowsHide: true,
  });
  return {
    stdout: String((res && res.stdout) || '').trim(),
    stderr: String((res && res.stderr) || '').trim(),
  };
}

function emitUpdateStatus(io, payload) {
  runtimeState = { ...runtimeState, ...payload };
  if (!io) return;
  const connected = io.sockets && io.sockets.sockets;
  if (connected && typeof connected.values === 'function') {
    for (const sock of connected.values()) {
      if (!sock || !sock.user || Number(sock.user.cargo_nivel) < 3 || typeof sock.emit !== 'function') continue;
      try {
        sock.emit('system:update_status', { ...runtimeState });
      } catch (e) { /* ignora */ }
    }
    return;
  }
  if (typeof io.emit === 'function') {
    try { io.emit('system:update_status', { ...runtimeState }); } catch (e) { /* ignora */ }
  }
}

async function getRepoInfo({ config = {}, cwd = ROOT_DIR, execFileImpl = defaultExecFile, existsFn = fs.existsSync } = {}) {
  const gitBin = resolveGitBinary(config, process.env, existsFn);
  try {
    const [ver, headFull, headShort, headMsg, headDate, curBranch, remotesOut, statusOut] = await Promise.all([
      runGit(['--version'], { config, cwd, execFileImpl, existsFn }),
      runGit(['rev-parse', 'HEAD'], { config, cwd, execFileImpl, existsFn }).catch(() => ({ stdout: '' })),
      runGit(['rev-parse', '--short', 'HEAD'], { config, cwd, execFileImpl, existsFn }).catch(() => ({ stdout: '' })),
      runGit(['log', '-1', '--pretty=%s'], { config, cwd, execFileImpl, existsFn }).catch(() => ({ stdout: '' })),
      runGit(['log', '-1', '--pretty=%cI'], { config, cwd, execFileImpl, existsFn }).catch(() => ({ stdout: '' })),
      runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { config, cwd, execFileImpl, existsFn }).catch(() => ({ stdout: '' })),
      runGit(['remote', '-v'], { config, cwd, execFileImpl, existsFn }).catch(() => ({ stdout: '' })),
      runGit(['status', '--porcelain'], { config, cwd, execFileImpl, existsFn }).catch(() => ({ stdout: '' })),
    ]);

    const remotes = {};
    for (const line of remotesOut.stdout.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)$/);
      if (m) remotes[m[1]] = m[2];
    }

    const statusLines = statusOut.stdout ? statusOut.stdout.split(/\r?\n/).filter(Boolean) : [];
    const trackedModified = statusLines.filter((l) => !l.startsWith('?? '));
    const untrackedFiles = statusLines.filter((l) => l.startsWith('?? '));

    return {
      git_available: true,
      git_bin: gitBin,
      git_version: ver.stdout,
      commit: headFull.stdout || null,
      commit_short: headShort.stdout || null,
      commit_message: headMsg.stdout || '',
      commit_date: headDate.stdout || null,
      branch: curBranch.stdout || null,
      remotes,
      remote_url: remotes[config.remote_name] || remotes.wppauto || remotes.origin || null,
      dirty: trackedModified.length > 0,
      dirty_count: trackedModified.length,
      untracked_count: untrackedFiles.length,
    };
  } catch (err) {
    return {
      git_available: false,
      git_bin: gitBin,
      git_version: null,
      commit: null,
      commit_short: null,
      commit_message: '',
      commit_date: null,
      branch: null,
      remotes: {},
      remote_url: null,
      dirty: false,
      dirty_count: 0,
      untracked_count: 0,
      error: err.message,
    };
  }
}

async function getConfig(db) {
  if (!db || !db.channelConfigs || typeof db.channelConfigs.get !== 'function') {
    return resolveEffectiveConfig({});
  }
  const saved = (await db.channelConfigs.get(CONFIG_DOC_ID)) || {};
  return resolveEffectiveConfig(saved);
}

async function appendHistoryAndSave(db, patch = {}, historyEntry = null) {
  if (!db || !db.channelConfigs || typeof db.channelConfigs.set !== 'function') return null;
  const prev = (await db.channelConfigs.get(CONFIG_DOC_ID)) || {};
  const nextHistory = historyEntry
    ? [historyEntry, ...normalizeHistory(prev.history)].slice(0, MAX_HISTORY_ENTRIES)
    : normalizeHistory(prev.history);
  return db.channelConfigs.set(CONFIG_DOC_ID, {
    ...patch,
    history: nextHistory,
  });
}

async function checkForUpdates({
  db = null,
  io = null,
  configOverride = null,
  cwd = ROOT_DIR,
  execFileImpl = defaultExecFile,
  existsFn = fs.existsSync,
} = {}) {
  if (isUpdating) {
    return { ok: false, busy: true, message: 'Uma atualização já está em andamento.' };
  }
  if (isChecking) {
    return { ok: true, busy: true, ...runtimeState };
  }

  isChecking = true;
  const cfg = configOverride ? resolveEffectiveConfig(configOverride) : await getConfig(db);
  emitUpdateStatus(io, { stage: 'checking', message: 'Consultando GitHub por atualizações…', last_error: null });

  try {
    const repo = await getRepoInfo({ config: cfg, cwd, execFileImpl, existsFn });
    if (!repo.git_available) {
      throw new Error(`Git não encontrado (${repo.error || 'verifique o caminho do git.exe'}).`);
    }

    const remote = cfg.remote_name || (repo.remotes.wppauto ? 'wppauto' : 'origin');
    const branch = cfg.branch || repo.branch || 'main';
    const remoteRef = `${remote}/${branch}`;

    await runGit(['fetch', remote, branch, '--prune'], {
      config: cfg,
      cwd,
      useAuthHeader: true,
      execFileImpl,
      existsFn,
    });

    const [countRes, logRes, remoteHeadRes] = await Promise.all([
      runGit(['rev-list', '--count', `HEAD..${remoteRef}`], { config: cfg, cwd, execFileImpl, existsFn }),
      runGit(['log', `HEAD..${remoteRef}`, '-n', '20', '--pretty=format:%h|%H|%cI|%an|%s'], { config: cfg, cwd, execFileImpl, existsFn }),
      runGit(['rev-parse', '--short', remoteRef], { config: cfg, cwd, execFileImpl, existsFn }).catch(() => ({ stdout: '' })),
    ]);

    const behindCount = Math.max(0, parseInt(countRes.stdout, 10) || 0);
    const commits = logRes.stdout
      ? logRes.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
        const [shortHash, fullHash, date, author, ...msgParts] = line.split('|');
        return {
          short: shortHash || '',
          hash: fullHash || '',
          date: date || '',
          author: author || '',
          message: msgParts.join('|') || '',
        };
      })
      : [];

    const now = Date.now();
    if (db && db.channelConfigs && typeof db.channelConfigs.set === 'function') {
      await db.channelConfigs.set(CONFIG_DOC_ID, { last_check_at: now }).catch(() => {});
    }

    const updateAvailable = behindCount > 0;
    emitUpdateStatus(io, {
      stage: updateAvailable ? 'available' : 'up_to_date',
      message: updateAvailable
        ? `${behindCount} atualização(ões) disponível(is) em ${remoteRef}.`
        : `Sistema atualizado (${repo.commit_short || 'HEAD'}).`,
      update_available: updateAvailable,
      behind_count: behindCount,
      remote_head_short: remoteHeadRes.stdout || null,
      commits,
      last_error: null,
      checked_at: now,
    });

    return {
      ok: true,
      repo,
      remote,
      branch,
      update_available: updateAvailable,
      behind_count: behindCount,
      remote_head_short: remoteHeadRes.stdout || null,
      commits,
      checked_at: now,
    };
  } catch (err) {
    const msg = sanitizeSecretText(err && err.message ? err.message : 'Erro ao verificar atualizações', cfg.github_token);
    emitUpdateStatus(io, { stage: 'error', message: msg, last_error: msg, checked_at: Date.now() });
    return { ok: false, error: 'update_check_failed', message: msg };
  } finally {
    isChecking = false;
  }
}

function triggerProcessRestart({ onRestartRequest = null, spawnImpl = spawn, exitFn = process.exit, cwd = ROOT_DIR } = {}) {
  if (typeof onRestartRequest === 'function') {
    onRestartRequest(RESTART_EXIT_CODE);
    return;
  }
  if (process.env.WPP_SUPERVISED === '1') {
    exitFn(RESTART_EXIT_CODE);
    return;
  }
  // Fallback quando iniciado diretamente via `node src/server.js` sem o loop .bat
  try {
    if (process.platform === 'win32') {
      const child = spawnImpl(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', 'timeout /t 2 /nobreak >nul && node src/server.js'],
        { cwd, detached: true, stdio: 'ignore', windowsHide: true }
      );
      if (child && typeof child.unref === 'function') child.unref();
    } else {
      const child = spawnImpl(process.execPath, ['src/server.js'], { cwd, detached: true, stdio: 'ignore' });
      if (child && typeof child.unref === 'function') child.unref();
    }
  } catch (e) { /* ignora falha de spawn */ }
  exitFn(0);
}

async function applyUpdate({
  db = null,
  io = null,
  trigger = 'manual',
  userId = null,
  forceStash = false,
  skipRestart = false,
  onRestartRequest = null,
  configOverride = null,
  cwd = ROOT_DIR,
  execFileImpl = defaultExecFile,
  existsFn = fs.existsSync,
  spawnImpl = spawn,
  exitFn = process.exit,
} = {}) {
  if (isUpdating) {
    return { ok: false, error: 'update_in_progress', message: 'Já existe uma atualização em andamento.' };
  }

  isUpdating = true;
  const cfg = configOverride ? resolveEffectiveConfig(configOverride) : await getConfig(db);
  let previousCommit = null;
  let depsChanged = false;
  let stashed = false;

  try {
    emitUpdateStatus(io, { stage: 'fetching', message: 'Preparando atualização e consultando GitHub…', last_error: null });
    const repo = await getRepoInfo({ config: cfg, cwd, execFileImpl, existsFn });
    if (!repo.git_available || !repo.commit) {
      throw new Error(`Repositório Git indisponível (${repo.error || 'HEAD não encontrado'}).`);
    }
    previousCommit = repo.commit;

    const remote = cfg.remote_name || (repo.remotes.wppauto ? 'wppauto' : 'origin');
    const branch = cfg.branch || repo.branch || 'main';
    const remoteRef = `${remote}/${branch}`;

    if (repo.dirty) {
      if (!cfg.allow_dirty_stash && !forceStash) {
        throw new Error('Há arquivos locais modificados e não commitados. Faça commit/descarte ou habilite "Salvar alterações locais (stash)" nas configurações.');
      }
      await runGit(['stash', 'push', '-m', `pre-update-${Date.now()}`], { config: cfg, cwd, execFileImpl, existsFn });
      stashed = true;
    }

    await runGit(['fetch', remote, branch, '--prune'], {
      config: cfg,
      cwd,
      useAuthHeader: true,
      execFileImpl,
      existsFn,
    });

    const targetCommitRes = await runGit(['rev-parse', remoteRef], { config: cfg, cwd, execFileImpl, existsFn });
    const targetCommit = targetCommitRes.stdout;
    if (!targetCommit || targetCommit === previousCommit) {
      emitUpdateStatus(io, {
        stage: 'up_to_date',
        message: 'O sistema já está na versão mais recente.',
        update_available: false,
        behind_count: 0,
        commits: [],
      });
      return { ok: true, updated: false, message: 'Sistema já está atualizado.', commit: previousCommit };
    }

    const diffFilesRes = await runGit(['diff', '--name-only', previousCommit, targetCommit], { config: cfg, cwd, execFileImpl, existsFn });
    const changedFiles = diffFilesRes.stdout ? diffFilesRes.stdout.split(/\r?\n/).filter(Boolean) : [];
    depsChanged = changedFiles.some((f) => f === 'package.json' || f === 'package-lock.json');
    const clientBundleChanged = changedFiles.includes('src/client/firebase-init.js');

    emitUpdateStatus(io, { stage: 'applying', message: `Aplicando atualização (${previousCommit.slice(0, 7)} → ${targetCommit.slice(0, 7)})…` });
    await runGit(['reset', '--hard', targetCommit], { config: cfg, cwd, execFileImpl, existsFn });

    if (depsChanged) {
      emitUpdateStatus(io, { stage: 'installing', message: 'Instalando dependências atualizadas (npm install)…' });
      await runNpm(['install', '--no-audit', '--no-fund'], { cwd, execFileImpl });
    }

    if (clientBundleChanged) {
      emitUpdateStatus(io, { stage: 'building', message: 'Reconstruindo bundle cliente Firebase…' });
      await runNpm(['run', 'build:client'], { cwd, execFileImpl });
    }

    if (cfg.run_syntax_check) {
      emitUpdateStatus(io, { stage: 'checking_syntax', message: 'Validando sintaxe do código atualizado…' });
      await execFileImpl(process.execPath, [path.join('scripts', 'check-syntax.js')], {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
      });
    }

    const now = Date.now();
    await appendHistoryAndSave(db, {
      last_update_at: now,
      last_check_at: now,
      previous_commit: previousCommit,
    }, {
      at: now,
      action: 'update',
      from: previousCommit.slice(0, 7),
      to: targetCommit.slice(0, 7),
      status: 'ok',
      trigger,
      user_id: userId,
      message: `${changedFiles.length} arquivo(s) atualizado(s)${stashed ? ' (alterações locais salvas em stash)' : ''}.`,
    });

    if (db && db.auditLogs && typeof db.auditLogs.create === 'function') {
      await db.auditLogs.create({
        user_id: userId || 'system',
        action: 'SYSTEM_UPDATE_APPLY',
        entity: 'system_update',
        entity_id: targetCommit.slice(0, 7),
        details: JSON.stringify({ from: previousCommit.slice(0, 7), to: targetCommit.slice(0, 7), trigger, depsChanged, clientBundleChanged }),
        ip: 'local',
        created_at: now,
      }).catch(() => {});
    }

    emitUpdateStatus(io, {
      stage: 'restarting',
      message: `Atualizado para ${targetCommit.slice(0, 7)}! Reiniciando servidor…`,
      update_available: false,
      behind_count: 0,
      commits: [],
      last_error: null,
    });

    if (!skipRestart) {
      const t = setTimeout(() => {
        triggerProcessRestart({ onRestartRequest, spawnImpl, exitFn, cwd });
      }, 1500);
      if (typeof t.unref === 'function') t.unref();
    }

    return {
      ok: true,
      updated: true,
      from: previousCommit,
      to: targetCommit,
      changed_files: changedFiles,
      deps_installed: depsChanged,
      client_rebuilt: clientBundleChanged,
      restarting: !skipRestart,
    };
  } catch (err) {
    const errMsg = sanitizeSecretText(err && err.message ? err.message : 'Falha ao aplicar atualização', cfg.github_token);
    let rolledBack = false;
    if (previousCommit) {
      try {
        emitUpdateStatus(io, { stage: 'rolling_back', message: `Erro na atualização — revertendo para ${previousCommit.slice(0, 7)}…` });
        await runGit(['reset', '--hard', previousCommit], { config: cfg, cwd, execFileImpl, existsFn });
        if (depsChanged) {
          await runNpm(['install', '--no-audit', '--no-fund'], { cwd, execFileImpl }).catch(() => {});
        }
        rolledBack = true;
      } catch (rbErr) {
        console.error('[updater] Falha ao executar rollback automático:', rbErr && rbErr.message ? rbErr.message : rbErr);
      }
    }

    const now = Date.now();
    await appendHistoryAndSave(db, {}, {
      at: now,
      action: 'update',
      from: previousCommit ? previousCommit.slice(0, 7) : null,
      to: null,
      status: rolledBack ? 'rolled_back' : 'error',
      trigger,
      user_id: userId,
      message: errMsg,
    }).catch(() => {});

    emitUpdateStatus(io, {
      stage: 'error',
      message: rolledBack ? `Atualização falhou e foi revertida com segurança: ${errMsg}` : `Erro na atualização: ${errMsg}`,
      last_error: errMsg,
    });

    return { ok: false, error: 'update_apply_failed', rolled_back: rolledBack, message: errMsg };
  } finally {
    isUpdating = false;
  }
}

async function rollbackToPrevious({
  db = null,
  io = null,
  userId = null,
  skipRestart = false,
  onRestartRequest = null,
  configOverride = null,
  cwd = ROOT_DIR,
  execFileImpl = defaultExecFile,
  existsFn = fs.existsSync,
  spawnImpl = spawn,
  exitFn = process.exit,
} = {}) {
  if (isUpdating) {
    return { ok: false, error: 'update_in_progress', message: 'Já existe uma atualização em andamento.' };
  }

  isUpdating = true;
  const cfg = configOverride ? resolveEffectiveConfig(configOverride) : await getConfig(db);
  try {
    if (!cfg.previous_commit) {
      return { ok: false, error: 'sem_versao_anterior', message: 'Nenhum commit anterior salvo para reversão.' };
    }
    const repo = await getRepoInfo({ config: cfg, cwd, execFileImpl, existsFn });
    const currentCommit = repo.commit;
    const target = cfg.previous_commit;

    emitUpdateStatus(io, { stage: 'rolling_back', message: `Revertendo sistema para ${target.slice(0, 7)}…`, last_error: null });
    const diffRes = currentCommit
      ? await runGit(['diff', '--name-only', currentCommit, target], { config: cfg, cwd, execFileImpl, existsFn }).catch(() => ({ stdout: '' }))
      : { stdout: '' };
    const changed = diffRes.stdout ? diffRes.stdout.split(/\r?\n/).filter(Boolean) : [];

    await runGit(['reset', '--hard', target], { config: cfg, cwd, execFileImpl, existsFn });
    if (changed.some((f) => f === 'package.json' || f === 'package-lock.json')) {
      await runNpm(['install', '--no-audit', '--no-fund'], { cwd, execFileImpl });
    }
    if (changed.includes('src/client/firebase-init.js')) {
      await runNpm(['run', 'build:client'], { cwd, execFileImpl });
    }

    const now = Date.now();
    await appendHistoryAndSave(db, {
      previous_commit: currentCommit || null,
      last_update_at: now,
    }, {
      at: now,
      action: 'rollback',
      from: currentCommit ? currentCommit.slice(0, 7) : null,
      to: target.slice(0, 7),
      status: 'ok',
      trigger: 'manual',
      user_id: userId,
      message: `Revertido para ${target.slice(0, 7)}.`,
    });

    if (db && db.auditLogs && typeof db.auditLogs.create === 'function') {
      await db.auditLogs.create({
        user_id: userId || 'system',
        action: 'SYSTEM_UPDATE_ROLLBACK',
        entity: 'system_update',
        entity_id: target.slice(0, 7),
        details: JSON.stringify({ from: currentCommit ? currentCommit.slice(0, 7) : null, to: target.slice(0, 7) }),
        ip: 'local',
        created_at: now,
      }).catch(() => {});
    }

    emitUpdateStatus(io, {
      stage: 'restarting',
      message: `Revertido para ${target.slice(0, 7)}! Reiniciando servidor…`,
      last_error: null,
    });

    if (!skipRestart) {
      const t = setTimeout(() => {
        triggerProcessRestart({ onRestartRequest, spawnImpl, exitFn, cwd });
      }, 1500);
      if (typeof t.unref === 'function') t.unref();
    }

    return { ok: true, rolled_back: true, from: currentCommit, to: target, restarting: !skipRestart };
  } catch (err) {
    const msg = sanitizeSecretText(err && err.message ? err.message : 'Erro ao reverter versão', cfg.github_token);
    emitUpdateStatus(io, { stage: 'error', message: msg, last_error: msg });
    return { ok: false, error: 'rollback_failed', message: msg };
  } finally {
    isUpdating = false;
  }
}

async function runScheduledTick(deps = schedulerDeps) {
  if (!deps || !deps.db || isUpdating || isChecking) return { skipped: true };
  const cfg = await getConfig(deps.db);
  if (!cfg.enabled) return { skipped: true, reason: 'disabled' };

  const res = await checkForUpdates({ db: deps.db, io: deps.io });
  if (res && res.ok && res.update_available && cfg.auto_apply && isWithinMaintenanceWindow(cfg)) {
    return applyUpdate({
      db: deps.db,
      io: deps.io,
      trigger: 'scheduled',
      userId: null,
      onRestartRequest: deps.onRestartRequest || null,
    });
  }
  return res;
}

function stopUpdateScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

async function startUpdateScheduler(deps = {}) {
  stopUpdateScheduler();
  schedulerDeps = deps;
  if (!deps || !deps.db) return null;
  try {
    const cfg = await getConfig(deps.db);
    if (!cfg.enabled) return null;
    const intervalMs = Math.max(15, cfg.check_interval_minutes) * 60 * 1000;
    schedulerTimer = setInterval(() => {
      runScheduledTick(schedulerDeps).catch((err) => {
        console.warn('[updater] Erro na verificação agendada:', err && err.message ? err.message : err);
      });
    }, intervalMs);
    if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
    return schedulerTimer;
  } catch (e) {
    console.warn('[updater] Falha ao iniciar agendador:', e && e.message ? e.message : e);
    return null;
  }
}

function getRuntimeState() {
  return {
    ...runtimeState,
    is_checking: isChecking,
    is_updating: isUpdating,
  };
}

function _resetStateForTest() {
  stopUpdateScheduler();
  isChecking = false;
  isUpdating = false;
  runtimeState = {
    stage: 'idle',
    message: '',
    update_available: false,
    behind_count: 0,
    commits: [],
    last_error: null,
    checked_at: null,
  };
}

module.exports = {
  CONFIG_DOC_ID,
  RESTART_EXIT_CODE,
  DEFAULT_CONFIG,
  sanitizeSecretText,
  maskToken,
  normalizeConfig,
  resolveEffectiveConfig,
  sanitizeConfigForClient,
  isWithinMaintenanceWindow,
  resolveGitBinary,
  getRepoInfo,
  getConfig,
  checkForUpdates,
  applyUpdate,
  rollbackToPrevious,
  runScheduledTick,
  startUpdateScheduler,
  stopUpdateScheduler,
  getRuntimeState,
  _resetStateForTest,
};
