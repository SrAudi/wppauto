'use strict';

/**
 * routes/roles.js — Gestão simples de Cargos e Permissões (RBAC).
 *
 *  - GET  /api/roles              (roles.view)   -> lista cargos com permissões
 *  - GET  /api/roles/permissions  (roles.view)   -> catálogo agrupado em 5 blocos simples
 *  - POST /api/roles              (roles.manage) -> cria cargo customizado
 *  - PUT  /api/roles/:id          (roles.manage) -> edita nome, nível e permissões
 *  - DELETE /api/roles/:id        (roles.manage) -> remove cargo customizado sem usuários
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');

router.use(authenticate);

const MODULE_GROUPS = [
  {
    key: 'atendimento',
    titulo: 'Atendimento & Chat',
    descricao: 'Caixa de conversas, envio de mensagens, contatos e respostas rápidas',
    modulos: ['conversas', 'mensagens', 'contatos', 'respostas'],
  },
  {
    key: 'ia',
    titulo: 'IA Humanizada',
    descricao: 'Uso do Copiloto Gemini no chat e configurações da IA',
    modulos: ['ia'],
  },
  {
    key: 'equipe',
    titulo: 'Gestão de Equipe & Reputação',
    descricao: 'Usuários, departamentos, cargos, reputação de atendentes, SLA e auditoria',
    modulos: ['usuarios', 'departamentos', 'cargos', 'reputacao', 'auditoria'],
  },
  {
    key: 'canais',
    titulo: 'Automações & Canais',
    descricao: 'Regras de automação, WhatsApp, Instagram, Facebook e OLX',
    modulos: ['automacoes', 'whatsapp', 'instagram', 'facebook', 'olx'],
  },
  {
    key: 'sistema',
    titulo: 'Sistema & Dados',
    descricao: 'Backup, restauração, banco de dados e atualizações',
    modulos: ['backup', 'sistema'],
  },
];

// GET /api/roles
router.get('/', authorize('roles.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const list = await db.roles.list();
    const rows = list.map((r) => ({
      id: r.id,
      nome: r.nome,
      descricao: r.descricao || '',
      nivel: r.nivel,
      permissions: Array.isArray(r.permissions) ? r.permissions : [],
      permissions_count: Array.isArray(r.permissions) ? r.permissions.length : 0,
      is_system: typeof db.roles.isSystemRole === 'function' ? db.roles.isSystemRole(r.id) : ['admin', 'supervisor', 'atendente'].includes(r.id),
    }));
    return res.json({ error: null, roles: rows });
  } catch (err) {
    console.error('[roles] Erro ao listar cargos:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar cargos' });
  }
});

// GET /api/roles/permissions — catálogo agrupado em 5 blocos intuitivos
router.get('/permissions', authorize('roles.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const catalog = typeof db.roles.listPermissionsCatalog === 'function'
      ? db.roles.listPermissionsCatalog()
      : [];
    const groups = MODULE_GROUPS.map((g) => ({
      key: g.key,
      titulo: g.titulo,
      descricao: g.descricao,
      permissions: catalog.filter((p) => g.modulos.includes(p.modulo)),
    }));
    return res.json({ error: null, groups, permissions: catalog });
  } catch (err) {
    console.error('[roles] Erro ao listar permissões:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar permissões' });
  }
});

// POST /api/roles
router.post('/', authorize('roles.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const { nome, descricao, nivel, permissions } = req.body || {};
    const cleanNome = String(nome || '').trim();
    if (!cleanNome || cleanNome.length < 2) {
      return res.status(400).json({ error: 'nome_invalido', message: 'Informe um nome válido para o cargo (mín. 2 caracteres).' });
    }
    const targetNivel = Math.max(1, Math.min(3, Math.floor(Number(nivel) || 1)));
    const actorNivel = Number(req.user && req.user.cargo_nivel) || 1;
    if (targetNivel > actorNivel) {
      return res.status(403).json({ error: 'nivel_nao_permitido', message: 'Você não pode criar um cargo com nível superior ao seu.' });
    }

    const created = await db.roles.create({
      nome: cleanNome,
      descricao: descricao || '',
      nivel: targetNivel,
      permissions: Array.isArray(permissions) ? permissions : [],
    });

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'CREATE_ROLE',
        entity: 'roles',
        entity_id: created.id,
        details: { nome: created.nome, nivel: created.nivel, permissions_count: created.permissions.length },
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora */ }

    return res.status(201).json({ error: null, role: created });
  } catch (err) {
    console.error('[roles] Erro ao criar cargo:', err);
    return res.status(500).json({ error: 'erro_interno', message: err.message || 'Erro ao criar cargo' });
  }
});

// PUT /api/roles/:id
router.put('/:id', authorize('roles.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id || '').trim();
    const existing = await db.roles.getById(id);
    if (!existing) {
      return res.status(404).json({ error: 'nao_encontrado', message: 'Cargo não encontrado.' });
    }

    const { nome, descricao, nivel, permissions } = req.body || {};
    const actorNivel = Number(req.user && req.user.cargo_nivel) || 1;
    if (nivel !== undefined && id !== 'admin') {
      const targetNivel = Math.max(1, Math.min(3, Math.floor(Number(nivel) || 1)));
      if (targetNivel > actorNivel) {
        return res.status(403).json({ error: 'nivel_nao_permitido', message: 'Você não pode elevar um cargo acima do seu nível.' });
      }
    }

    const updated = await db.roles.update(id, {
      nome: nome !== undefined ? nome : existing.nome,
      descricao: descricao !== undefined ? descricao : existing.descricao,
      nivel: nivel !== undefined ? nivel : existing.nivel,
      permissions: permissions !== undefined ? permissions : existing.permissions,
    });

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'UPDATE_ROLE',
        entity: 'roles',
        entity_id: id,
        details: { nome: updated.nome, nivel: updated.nivel, permissions_count: (updated.permissions || []).length },
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora */ }

    return res.json({ error: null, role: updated });
  } catch (err) {
    console.error('[roles] Erro ao atualizar cargo:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao atualizar cargo' });
  }
});

// DELETE /api/roles/:id
router.delete('/:id', authorize('roles.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id || '').trim();
    if (typeof db.roles.isSystemRole === 'function' && db.roles.isSystemRole(id)) {
      return res.status(400).json({ error: 'cargo_sistema', message: 'Os cargos padrão do sistema não podem ser excluídos.' });
    }
    const existing = await db.roles.getById(id);
    if (!existing) {
      return res.status(404).json({ error: 'nao_encontrado', message: 'Cargo não encontrado.' });
    }
    const inUse = await db.roles.countUsers(id);
    if (inUse > 0) {
      return res.status(400).json({ error: 'cargo_em_uso', message: `Existem ${inUse} usuário(s) vinculados a este cargo. Altere o cargo deles antes de excluir.` });
    }

    await db.roles.remove(id);

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'DELETE_ROLE',
        entity: 'roles',
        entity_id: id,
        details: { nome: existing.nome },
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora */ }

    return res.json({ error: null, removed: true });
  } catch (err) {
    console.error('[roles] Erro ao excluir cargo:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao excluir cargo' });
  }
});

module.exports = router;
