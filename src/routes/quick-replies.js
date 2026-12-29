'use strict';

/**
 * routes/quick-replies.js — Respostas rápidas (próprias, do departamento, compartilhadas).
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');

router.use(authenticate);

// GET /api/quick-replies
router.get('/', authorize('quickreplies.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const rows = await db.quickReplies.listVisibleWithRelations(req.user.id, req.user.departamento_id);
    return res.json({ error: null, quickReplies: rows });
  } catch (err) {
    console.error('[quick-replies] Erro ao listar respostas rápidas:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar respostas rápidas' });
  }
});

// POST /api/quick-replies
router.post('/', authorize('quickreplies.manage'), async (req, res) => {
  try {
    const { nome, texto, departamento_id } = req.body || {};
    const trimmedNome = typeof nome === 'string' ? nome.trim() : '';
    const trimmedTexto = typeof texto === 'string' ? texto.trim() : '';
    if (!trimmedNome || !trimmedTexto) {
      return res.status(400).json({ error: 'dados_incompletos', message: 'Nome e texto são obrigatórios' });
    }

    const deptId = departamento_id !== undefined && departamento_id !== null && departamento_id !== ''
      ? String(departamento_id)
      : null;

    const { db } = getAuthDeps();
    const created = await db.quickReplies.create({
      user_id: req.user.id,
      departamento_id: deptId,
      nome: trimmedNome,
      texto: texto,
      criado_em: Date.now(),
    });

    return res.status(201).json({
      error: null,
      quickReply: {
        id: created.id,
        nome: created.nome,
        texto: created.texto,
        departamento_id: created.departamento_id,
        userId: req.user.id,
      },
    });
  } catch (err) {
    console.error('[quick-replies] Erro ao criar resposta rápida:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao criar resposta rápida' });
  }
});

// PUT /api/quick-replies/:id
router.put('/:id', authorize('quickreplies.manage'), async (req, res) => {
  try {
    const id = String(req.params.id);
    const { nome, texto, departamento_id } = req.body || {};
    const { db } = getAuthDeps();

    const qr = await db.quickReplies.getById(id);
    if (!qr) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Resposta rápida não encontrada' });
    }
    if (String(qr.user_id) !== String(req.user.id) && req.user.cargo_nivel < 3) {
      return res.status(403).json({
        error: 'sem_permissao',
        message: 'Não é permitido editar resposta rápida de outro usuário',
      });
    }

    await db.quickReplies.update(id, {
      nome: nome !== undefined && nome !== '' ? nome : qr.nome,
      texto: texto !== undefined && texto !== '' ? texto : qr.texto,
      departamento_id: departamento_id !== undefined
        ? (departamento_id === null || departamento_id === '' ? null : String(departamento_id))
        : qr.departamento_id,
    });

    return res.json({ error: null, message: 'Resposta rápida atualizada' });
  } catch (err) {
    console.error('[quick-replies] Erro ao atualizar resposta rápida:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao atualizar resposta rápida' });
  }
});

// DELETE /api/quick-replies/:id
router.delete('/:id', authorize('quickreplies.manage'), async (req, res) => {
  try {
    const id = String(req.params.id);
    const { db } = getAuthDeps();

    const qr = await db.quickReplies.getById(id);
    if (!qr) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Resposta rápida não encontrada' });
    }
    if (String(qr.user_id) !== String(req.user.id) && req.user.cargo_nivel < 3) {
      return res.status(403).json({
        error: 'sem_permissao',
        message: 'Não é permitido excluir resposta rápida de outro usuário',
      });
    }

    await db.quickReplies.remove(id);
    return res.json({ error: null, message: 'Resposta rápida excluída' });
  } catch (err) {
    console.error('[quick-replies] Erro ao excluir resposta rápida:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao excluir resposta rápida' });
  }
});

module.exports = router;
