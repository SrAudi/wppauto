'use strict';

/**
 * routes/departments.js — CRUD de departamentos.
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');

router.use(authenticate);

// GET /api/departments
router.get('/', authorize('departments.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const rows = await db.departments.list();
    return res.json({ error: null, departments: rows });
  } catch (err) {
    console.error('[departments] Erro ao listar departamentos:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar departamentos' });
  }
});

// POST /api/departments
router.post('/', authorize('departments.manage'), async (req, res) => {
  try {
    const { nome, descricao } = req.body || {};
    const trimmedNome = typeof nome === 'string' ? nome.trim() : '';
    if (!trimmedNome) {
      return res.status(400).json({ error: 'dados_incompletos', message: 'Nome é obrigatório' });
    }

    const { db } = getAuthDeps();
    const created = await db.departments.create({
      nome: trimmedNome,
      descricao: descricao || null,
    });

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'CREATE_DEPARTMENT',
        entity: 'departments',
        entity_id: created.id,
        details: JSON.stringify({ nome: created.nome }),
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora */ }

    return res.status(201).json({
      error: null,
      department: { id: created.id, nome: created.nome, descricao: created.descricao },
    });
  } catch (err) {
    console.error('[departments] Erro ao criar departamento:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao criar departamento' });
  }
});

// PUT /api/departments/:id
router.put('/:id', authorize('departments.manage'), async (req, res) => {
  try {
    const id = String(req.params.id);
    const { nome, descricao } = req.body || {};
    const { db } = getAuthDeps();

    const existing = await db.departments.getById(id);
    if (!existing) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Departamento não encontrado' });
    }

    if (nome !== undefined && (typeof nome !== 'string' || !nome.trim())) {
      return res.status(400).json({ error: 'dados_incompletos', message: 'Nome é obrigatório' });
    }

    await db.departments.update(id, {
      nome: nome !== undefined ? nome.trim() : existing.nome,
      descricao: descricao !== undefined ? (descricao || null) : existing.descricao,
    });

    return res.json({ error: null, message: 'Departamento atualizado' });
  } catch (err) {
    console.error('[departments] Erro ao atualizar departamento:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao atualizar departamento' });
  }
});

// DELETE /api/departments/:id
router.delete('/:id', authorize('departments.manage'), async (req, res) => {
  try {
    const id = String(req.params.id);
    const { db } = getAuthDeps();

    const existing = await db.departments.getById(id);
    if (!existing) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Departamento não encontrado' });
    }

    const vinculados = await db.departments.countUsers(id);
    if (vinculados > 0) {
      return res.status(400).json({
        error: 'departamento_em_uso',
        message: 'Não é possível excluir departamento com usuários vinculados',
      });
    }

    await db.departments.remove(id);
    return res.json({ error: null, message: 'Departamento excluído' });
  } catch (err) {
    console.error('[departments] Erro ao excluir departamento:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao excluir departamento' });
  }
});

module.exports = router;
