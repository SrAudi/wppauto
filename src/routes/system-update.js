'use strict';

/**
 * routes/system-update.js — Rotas administrativas de Auto-Atualização via GitHub.
 * Montado em /api/system/update (somente admin / permissão system.update).
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const updater = require('../services/updater');

let execFileOverrideForTest = null;
let onRestartOverrideForTest = null;

function setExecFileForTest(fn) {
  execFileOverrideForTest = typeof fn === 'function' ? fn : null;
}

function setOnRestartForTest(fn) {
  onRestartOverrideForTest = typeof fn === 'function' ? fn : null;
}

router.use(authenticate);

// GET /api/system/update/status
router.get('/status', authorize('system.update'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const cfg = await updater.getConfig(db);
    const repo = await updater.getRepoInfo({
      config: cfg,
      ...(execFileOverrideForTest ? { execFileImpl: execFileOverrideForTest } : {}),
    });
    return res.json({
      error: null,
      repo,
      runtime: updater.getRuntimeState(),
      config: updater.sanitizeConfigForClient(cfg),
      supervised: process.env.WPP_SUPERVISED === '1',
    });
  } catch (err) {
    console.error('[system-update] Erro ao obter status:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao consultar status de atualização.' });
  }
});

// PUT /api/system/update/config
router.put('/config', authorize('system.update'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const prev = (await db.channelConfigs.get(updater.CONFIG_DOC_ID)) || {};
    const normPrev = updater.normalizeConfig(prev);

    const patch = {
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : normPrev.enabled,
      auto_apply: body.auto_apply !== undefined ? Boolean(body.auto_apply) : normPrev.auto_apply,
      check_interval_minutes: body.check_interval_minutes !== undefined
        ? updater.normalizeConfig({ check_interval_minutes: body.check_interval_minutes }).check_interval_minutes
        : normPrev.check_interval_minutes,
      window_enabled: body.window_enabled !== undefined ? Boolean(body.window_enabled) : normPrev.window_enabled,
      window_start: body.window_start !== undefined
        ? updater.normalizeConfig({ window_start: body.window_start }).window_start
        : normPrev.window_start,
      window_end: body.window_end !== undefined
        ? updater.normalizeConfig({ window_end: body.window_end }).window_end
        : normPrev.window_end,
      timezone: body.timezone !== undefined
        ? updater.normalizeConfig({ timezone: body.timezone }).timezone
        : normPrev.timezone,
      remote_name: body.remote_name !== undefined
        ? updater.normalizeConfig({ remote_name: body.remote_name }).remote_name
        : normPrev.remote_name,
      branch: body.branch !== undefined
        ? updater.normalizeConfig({ branch: body.branch }).branch
        : normPrev.branch,
      git_path: body.git_path !== undefined
        ? String(body.git_path || '').trim().slice(0, 260)
        : normPrev.git_path,
      allow_dirty_stash: body.allow_dirty_stash !== undefined
        ? Boolean(body.allow_dirty_stash)
        : normPrev.allow_dirty_stash,
      run_syntax_check: body.run_syntax_check !== undefined
        ? Boolean(body.run_syntax_check)
        : normPrev.run_syntax_check,
      updated_by: req.user.id,
      updated_at: Date.now(),
    };

    if (body.clear_github_token === true) {
      patch.github_token = '';
      patch.github_token_cleared = true;
    } else if (body.use_env_github_token === true) {
      patch.github_token = '';
      patch.github_token_cleared = false;
    } else if (typeof body.github_token === 'string' && body.github_token.trim() !== '') {
      patch.github_token = body.github_token.trim();
      patch.github_token_cleared = false;
    }

    const saved = await db.channelConfigs.set(updater.CONFIG_DOC_ID, patch);

    // Reconfigura agendador imediatamente
    await updater.startUpdateScheduler({
      db,
      io: global.__io || null,
      onRestartRequest: onRestartOverrideForTest || global.__onUpdateRestart || null,
    });

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'SYSTEM_UPDATE_CONFIG',
        entity: 'channel_configs',
        entity_id: updater.CONFIG_DOC_ID,
        details: JSON.stringify({
          enabled: patch.enabled,
          auto_apply: patch.auto_apply,
          check_interval_minutes: patch.check_interval_minutes,
          remote_name: patch.remote_name,
          branch: patch.branch,
          token_changed: Boolean(
            body.clear_github_token === true
            || body.use_env_github_token === true
            || (typeof body.github_token === 'string' && body.github_token.trim() !== '')
          ),
        }),
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora falha de auditoria */ }

    const effective = updater.resolveEffectiveConfig(saved);
    return res.json({
      error: null,
      config: updater.sanitizeConfigForClient(effective),
    });
  } catch (err) {
    console.error('[system-update] Erro ao salvar config:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao salvar configuração de atualização.' });
  }
});

// POST /api/system/update/check
router.post('/check', authorize('system.update'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const result = await updater.checkForUpdates({
      db,
      io: global.__io || null,
      ...(execFileOverrideForTest ? { execFileImpl: execFileOverrideForTest } : {}),
    });
    if (!result.ok) {
      return res.status(400).json({ error: result.error || 'erro_verificacao', message: result.message });
    }
    return res.json({ error: null, ...result });
  } catch (err) {
    console.error('[system-update] Erro ao verificar atualizações:', err);
    return res.status(500).json({ error: 'erro_interno', message: err.message || 'Erro ao verificar atualizações.' });
  }
});

// POST /api/system/update/apply
router.post('/apply', authorize('system.update'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = await updater.applyUpdate({
      db,
      io: global.__io || null,
      trigger: 'manual',
      userId: req.user.id,
      forceStash: Boolean(body.force_stash),
      skipRestart: Boolean(body.skip_restart && process.env.NODE_ENV === 'test'),
      onRestartRequest: onRestartOverrideForTest || global.__onUpdateRestart || null,
      ...(execFileOverrideForTest ? { execFileImpl: execFileOverrideForTest } : {}),
    });
    if (!result.ok) {
      return res.status(400).json({ error: result.error || 'erro_atualizacao', rolled_back: Boolean(result.rolled_back), message: result.message });
    }
    return res.json({ error: null, ...result });
  } catch (err) {
    console.error('[system-update] Erro ao aplicar atualização:', err);
    return res.status(500).json({ error: 'erro_interno', message: err.message || 'Erro ao aplicar atualização.' });
  }
});

// POST /api/system/update/rollback
router.post('/rollback', authorize('system.update'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = await updater.rollbackToPrevious({
      db,
      io: global.__io || null,
      userId: req.user.id,
      skipRestart: Boolean(body.skip_restart && process.env.NODE_ENV === 'test'),
      onRestartRequest: onRestartOverrideForTest || global.__onUpdateRestart || null,
      ...(execFileOverrideForTest ? { execFileImpl: execFileOverrideForTest } : {}),
    });
    if (!result.ok) {
      return res.status(400).json({ error: result.error || 'erro_rollback', message: result.message });
    }
    return res.json({ error: null, ...result });
  } catch (err) {
    console.error('[system-update] Erro ao reverter atualização:', err);
    return res.status(500).json({ error: 'erro_interno', message: err.message || 'Erro ao reverter atualização.' });
  }
});

router.setExecFileForTest = setExecFileForTest;
router.setOnRestartForTest = setOnRestartForTest;
module.exports = router;
