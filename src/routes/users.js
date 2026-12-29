'use strict';

/**
 * routes/users.js — CRUD de usuários (Firebase Auth + Cloud Firestore).
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize, ownOrManage, getAuthDeps } = require('../middleware/auth');

const SENSITIVE_AUDIT_FIELDS = new Set(['senha', 'password', 'senha_hash', 'passwordhash']);

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function mapFirebaseAuthError(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  switch (code) {
    case 'auth/email-already-exists':
      return { status: 409, error: 'email_em_uso', message: 'Email já cadastrado no Firebase Auth' };
    case 'auth/invalid-password':
    case 'auth/weak-password':
      return {
        status: 400,
        error: 'senha_invalida',
        message: 'Senha inválida. A senha deve ter pelo menos 6 caracteres.',
      };
    case 'auth/invalid-email':
      return { status: 400, error: 'email_invalido', message: 'Email inválido' };
    case 'auth/user-not-found':
      return { status: 404, error: 'não_encontrado', message: 'Usuário não encontrado no Firebase Auth' };
    default:
      return null;
  }
}

function sanitizeAuditDetails(obj) {
  const safe = {};
  if (!obj || typeof obj !== 'object') return safe;
  for (const [key, value] of Object.entries(obj)) {
    if (SENSITIVE_AUDIT_FIELDS.has(key.toLowerCase())) continue;
    safe[key] = value;
  }
  return safe;
}

router.use(authenticate);

// GET /api/users
router.get('/', authorize('users.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const rows = await db.users.listWithRelations();
    return res.json({ error: null, users: rows });
  } catch (err) {
    console.error('[users] Erro ao listar usuários:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar usuários' });
  }
});

// GET /api/users/:id
router.get('/:id', authorize('users.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const u = await db.users.getByIdWithRelations(String(req.params.id));
    if (!u) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Usuário não encontrado' });
    }
    return res.json({ error: null, user: u });
  } catch (err) {
    console.error('[users] Erro ao buscar usuário:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao buscar usuário' });
  }
});

// POST /api/users
router.post('/', authorize('users.create'), async (req, res) => {
  try {
    const { nome, email, senha, cargo_id, departamento_id, ativo } = req.body || {};
    const trimmedNome = typeof nome === 'string' ? nome.trim() : '';
    const normalizedEmail = normalizeEmail(email);
    const cargoId = cargo_id !== undefined && cargo_id !== null ? String(cargo_id).trim() : '';
    const deptId = departamento_id !== undefined && departamento_id !== null && departamento_id !== ''
      ? String(departamento_id)
      : null;
    const ativoBool = ativo !== undefined ? Boolean(ativo) : true;

    if (!trimmedNome || !normalizedEmail || typeof senha !== 'string' || !senha || !cargoId) {
      return res.status(400).json({
        error: 'dados_incompletos',
        message: 'Nome, email, senha e cargo são obrigatórios',
      });
    }

    const { auth, db } = getAuthDeps();

    const existing = await db.users.getByEmail(normalizedEmail);
    if (existing) {
      return res.status(409).json({ error: 'email_em_uso', message: 'Email já cadastrado' });
    }

    let createdAuthUser;
    try {
      createdAuthUser = await auth.createUser({
        email: normalizedEmail,
        password: senha,
        displayName: trimmedNome,
        disabled: !ativoBool,
      });
    } catch (authErr) {
      const mapped = mapFirebaseAuthError(authErr);
      if (mapped) {
        return res.status(mapped.status).json({ error: mapped.error, message: mapped.message });
      }
      console.error('[users] Erro ao criar usuário no Firebase Auth:', authErr);
      return res.status(500).json({ error: 'erro_interno', message: 'Erro ao criar usuário' });
    }

    const uid = String(createdAuthUser.uid);

    let savedUser;
    try {
      savedUser = await db.users.create(uid, {
        nome: trimmedNome,
        email: normalizedEmail,
        cargo_id: cargoId,
        departamento_id: deptId,
        ativo: ativoBool,
      });
    } catch (dbErr) {
      try {
        await auth.deleteUser(uid);
      } catch (rollbackErr) {
        console.error('[users] Falha ao reverter usuário no Firebase Auth após erro no Firestore:', rollbackErr);
      }
      console.error('[users] Erro ao salvar perfil do usuário no Firestore:', dbErr);
      return res.status(500).json({ error: 'erro_interno', message: 'Erro ao salvar perfil do usuário' });
    }

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'CREATE_USER',
        entity: 'users',
        entity_id: uid,
        details: JSON.stringify(sanitizeAuditDetails({ email: normalizedEmail })),
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora */ }

    return res.status(201).json({ error: null, user: savedUser });
  } catch (err) {
    console.error('[users] Erro ao criar usuário:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao criar usuário' });
  }
});

// PUT /api/users/:id (próprio perfil ou gestão de usuários)
router.put('/:id', ownOrManage('users.edit'), async (req, res) => {
  try {
    const id = String(req.params.id);
    const isSelf = id === String(req.user.id);
    const { nome, email, senha, cargo_id, departamento_id, ativo } = req.body || {};
    const { auth, db } = getAuthDeps();

    const existing = await db.users.getById(id);
    if (!existing) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Usuário não encontrado' });
    }

    let canManageUsers = req.user.cargo_nivel >= 3;
    if (!canManageUsers) {
      const perms = await db.roles.getPermissions(req.user.cargo_id);
      canManageUsers = Array.isArray(perms) && perms.includes('users.edit');
    }

    const dbUpdates = {};
    const authUpdates = {};
    let shouldRevokeTokens = false;

    if (nome !== undefined) {
      const trimmedNome = typeof nome === 'string' ? nome.trim() : '';
      if (!trimmedNome) {
        return res.status(400).json({ error: 'dados_incompletos', message: 'Nome não pode ser vazio' });
      }
      dbUpdates.nome = trimmedNome;
      if (trimmedNome !== existing.nome) {
        authUpdates.displayName = trimmedNome;
      }
    }

    if (email !== undefined) {
      const normalizedEmail = normalizeEmail(email);
      if (!normalizedEmail) {
        return res.status(400).json({ error: 'email_invalido', message: 'Email inválido' });
      }
      if (normalizedEmail !== normalizeEmail(existing.email)) {
        const other = await db.users.getByEmail(normalizedEmail);
        if (other && String(other.id) !== id) {
          return res.status(409).json({ error: 'email_em_uso', message: 'Email já em uso por outro usuário' });
        }
        authUpdates.email = normalizedEmail;
      }
      dbUpdates.email = normalizedEmail;
    }

    if (senha !== undefined && senha !== null && senha !== '') {
      if (typeof senha !== 'string') {
        return res.status(400).json({ error: 'senha_invalida', message: 'Senha inválida' });
      }
      authUpdates.password = senha;
    }

    if (canManageUsers) {
      if (cargo_id !== undefined) {
        const cargoId = cargo_id === null ? '' : String(cargo_id).trim();
        if (!cargoId) {
          return res.status(400).json({ error: 'dados_incompletos', message: 'Cargo inválido' });
        }
        dbUpdates.cargo_id = cargoId;
      }
      if (departamento_id !== undefined) {
        dbUpdates.departamento_id = departamento_id === null || departamento_id === ''
          ? null
          : String(departamento_id);
      }
      if (ativo !== undefined) {
        const ativoBool = Boolean(ativo);
        if (isSelf && !ativoBool) {
          return res.status(400).json({
            error: 'nao_pode_autodesativar',
            message: 'Não é possível desativar a si mesmo',
          });
        }
        dbUpdates.ativo = ativoBool;
        authUpdates.disabled = !ativoBool;
        shouldRevokeTokens = !ativoBool;
      }
    }

    const hasAuthUpdates = Object.keys(authUpdates).length > 0;
    const hasDbUpdates = Object.keys(dbUpdates).length > 0;

    if (hasAuthUpdates) {
      try {
        await auth.updateUser(id, authUpdates);
      } catch (authErr) {
        const mapped = mapFirebaseAuthError(authErr);
        if (mapped) {
          return res.status(mapped.status).json({ error: mapped.error, message: mapped.message });
        }
        console.error('[users] Erro ao atualizar usuário no Firebase Auth:', authErr);
        return res.status(500).json({ error: 'erro_interno', message: 'Erro ao atualizar usuário' });
      }
    }

    if (hasDbUpdates) {
      try {
        await db.users.update(id, dbUpdates);
      } catch (dbErr) {
        if (hasAuthUpdates) {
          try {
            const rollbackPayload = {
              disabled: !existing.ativo,
            };
            if (existing.email !== undefined) rollbackPayload.email = existing.email;
            if (existing.nome !== undefined) rollbackPayload.displayName = existing.nome;
            await auth.updateUser(id, rollbackPayload);
          } catch (rollbackErr) {
            console.error('[users] Falha ao reverter atualização no Firebase Auth após erro no Firestore:', rollbackErr);
          }
        }
        console.error('[users] Erro ao atualizar perfil do usuário no Firestore:', dbErr);
        return res.status(500).json({ error: 'erro_interno', message: 'Erro ao atualizar usuário' });
      }
    }

    if (shouldRevokeTokens) {
      try {
        await auth.revokeRefreshTokens(id);
      } catch (revokeErr) {
        console.warn(`[users] Falha ao revogar refresh tokens para UID ${id}:`, revokeErr && revokeErr.message ? revokeErr.message : revokeErr);
      }
    }

    if (hasAuthUpdates || hasDbUpdates) {
      try {
        await db.auditLogs.create({
          user_id: req.user.id,
          action: 'UPDATE_USER',
          entity: 'users',
          entity_id: id,
          details: JSON.stringify(sanitizeAuditDetails(dbUpdates)),
          ip: req.ip,
          created_at: Date.now(),
        });
      } catch (e) { /* ignora */ }
    }

    const emailChanged = Boolean(authUpdates.email);
    const reauthRequired = isSelf && (emailChanged || Boolean(senha));
    return res.json({ error: null, message: 'Usuário atualizado', reauthRequired });
  } catch (err) {
    console.error('[users] Erro ao atualizar usuário:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao atualizar usuário' });
  }
});

// DELETE /api/users/:id (desativa)
router.delete('/:id', authorize('users.delete'), async (req, res) => {
  try {
    const id = String(req.params.id);
    if (id === String(req.user.id)) {
      return res.status(400).json({
        error: 'nao_pode_autodesativar',
        message: 'Não é possível desativar a si mesmo',
      });
    }

    const { auth, db } = getAuthDeps();
    const existing = await db.users.getById(id);
    if (!existing) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Usuário não encontrado' });
    }

    try {
      await auth.updateUser(id, { disabled: true });
    } catch (authErr) {
      const mapped = mapFirebaseAuthError(authErr);
      if (mapped) {
        return res.status(mapped.status).json({ error: mapped.error, message: mapped.message });
      }
      console.error('[users] Erro ao desativar usuário no Firebase Auth:', authErr);
      return res.status(500).json({ error: 'erro_interno', message: 'Erro ao desativar usuário' });
    }

    await db.users.update(id, { ativo: false });

    try {
      await auth.revokeRefreshTokens(id);
    } catch (revokeErr) {
      console.warn(`[users] Falha ao revogar refresh tokens para UID ${id}:`, revokeErr && revokeErr.message ? revokeErr.message : revokeErr);
    }

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'DELETE_USER',
        entity: 'users',
        entity_id: id,
        details: null,
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora */ }

    return res.json({ error: null, message: 'Usuário desativado' });
  } catch (err) {
    console.error('[users] Erro ao desativar usuário:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao desativar usuário' });
  }
});

module.exports = router;
