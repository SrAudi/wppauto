'use strict';

/**
 * routes/dashboard.js — Estatísticas para o dashboard administrativo.
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');

let injectedWaStatusGetter = null;

function setDepsForTest(deps) {
  injectedWaStatusGetter = deps && typeof deps.getWaStatus === 'function' ? deps.getWaStatus : null;
}

function getWaStatus() {
  if (injectedWaStatusGetter) {
    return injectedWaStatusGetter();
  }
  return require('../wa').getStatus();
}

router.use(authenticate);

// GET /api/dashboard/stats (?period=all|24h|7d|30d)
router.get('/stats', authorize('audit.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const period = req.query && req.query.period ? String(req.query.period) : undefined;
    const dashboardStats = period
      ? await db.stats.getDashboardStats({ period })
      : await db.stats.getDashboardStats();
    const waStatus = getWaStatus();

    return res.json({
      error: null,
      stats: {
        ...dashboardStats,
        whatsapp: waStatus,
      },
    });
  } catch (err) {
    console.error('[dashboard] Erro ao carregar estatísticas:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao carregar estatísticas' });
  }
});

router.setDepsForTest = setDepsForTest;

module.exports = router;
