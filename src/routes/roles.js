'use strict';

/**
 * routes/roles.js — Cargos (somente leitura para seleção de cargos).
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');

router.use(authenticate);

// GET /api/roles
router.get('/', authorize('roles.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const list = await db.roles.list();
    const rows = list.map(({ id, nome, descricao, nivel }) => ({ id, nome, descricao, nivel }));
    return res.json({ error: null, roles: rows });
  } catch (err) {
    console.error('[roles] Erro ao listar cargos:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar cargos' });
  }
});

module.exports = router;
