'use strict';

/**
 * routes/audit.js — Log de auditoria (admin/supervisor).
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');

router.use(authenticate);

// GET /api/audit
router.get('/', authorize('audit.view'), async (req, res) => {
  try {
    const { usuario, action } = req.query;
    const { db } = getAuthDeps();
    const rows = await db.auditLogs.listWithUsers({ usuario, action });
    return res.json({ error: null, logs: rows });
  } catch (err) {
    console.error('[audit] Erro ao listar logs de auditoria:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar logs de auditoria' });
  }
});

module.exports = router;
