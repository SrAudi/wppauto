'use strict';

/**
 * routes/auth.js — Sessão Firebase Auth (Session Cookie httpOnly), logout e perfil do usuário logado.
 */

const express = require('express');
const router = express.Router();
const {
  authenticate,
  verifyAuthToken,
  setSessionCookie,
  clearSessionCookie,
  SESSION_EXPIRES_MS,
  COOKIE_NAME,
  getAuthDeps,
  extractBearerToken,
} = require('../middleware/auth');

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function getFirebaseWebClientConfig(env = process.env) {
  const apiKey = String(env.FIREBASE_WEB_API_KEY || '').trim();
  const authDomain = String(env.FIREBASE_WEB_AUTH_DOMAIN || '').trim();
  const projectId = String(env.FIREBASE_WEB_PROJECT_ID || env.FIREBASE_PROJECT_ID || '').trim();
  const storageBucket = String(env.FIREBASE_WEB_STORAGE_BUCKET || '').trim();
  const messagingSenderId = String(env.FIREBASE_WEB_MESSAGING_SENDER_ID || '').trim();
  const appId = String(env.FIREBASE_WEB_APP_ID || '').trim();
  const measurementId = String(env.FIREBASE_WEB_MEASUREMENT_ID || '').trim();

  if (!apiKey || !authDomain || !projectId || !appId) {
    return null;
  }

  const config = {
    apiKey,
    authDomain,
    projectId,
    ...(storageBucket ? { storageBucket } : {}),
    ...(messagingSenderId ? { messagingSenderId } : {}),
    appId,
    ...(measurementId ? { measurementId } : {}),
  };
  return config;
}

// GET /api/auth/firebase-config — fornece a configuração pública do SDK Web Firebase a partir das variáveis de ambiente
router.get('/firebase-config', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const config = getFirebaseWebClientConfig(process.env);
  if (!config) {
    return res.status(503).json({
      error: 'firebase_web_nao_configurado',
      message: 'Configuração pública do Firebase Web ausente no .env (defina FIREBASE_WEB_API_KEY, FIREBASE_WEB_AUTH_DOMAIN, FIREBASE_WEB_PROJECT_ID e FIREBASE_WEB_APP_ID).',
    });
  }
  return res.json({ error: null, config });
});

// POST /api/auth/login (fluxo legado desativado — direciona para Firebase Auth)
router.post('/login', (req, res) => {
  return res.status(400).json({
    error: 'use_firebase_auth',
    message: 'Autentique via Firebase Auth no cliente e envie o idToken para POST /api/auth/session',
  });
});

// POST /api/auth/session
router.post('/session', async (req, res) => {
  try {
    const bodyToken = req.body && typeof req.body.idToken === 'string' ? req.body.idToken.trim() : '';
    const idToken = bodyToken || extractBearerToken(req);
    if (!idToken) {
      return res.status(400).json({
        error: 'token_ausente',
        message: 'idToken do Firebase é obrigatório',
      });
    }

    const { auth, db } = getAuthDeps();

    let decoded;
    try {
      decoded = await auth.verifyIdToken(idToken, true);
    } catch (e) {
      return res.status(401).json({
        error: 'token_invalido',
        message: 'Token Firebase inválido ou expirado',
      });
    }
    if (!decoded || !decoded.uid) {
      return res.status(401).json({
        error: 'token_invalido',
        message: 'Token Firebase inválido ou expirado',
      });
    }

    const u = await db.users.getByIdWithRelations(String(decoded.uid));
    if (!u || u.ativo !== true) {
      return res.status(401).json({
        error: 'usuario_inativo',
        message: 'Usuário desativado ou inexistente',
      });
    }

    const sessionCookie = await auth.createSessionCookie(idToken, { expiresIn: SESSION_EXPIRES_MS });
    setSessionCookie(res, sessionCookie);

    // Registra login na auditoria (best-effort)
    try {
      await db.auditLogs.create({
        user_id: u.id,
        action: 'LOGIN',
        entity: 'users',
        entity_id: u.id,
        details: null,
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* não falha o login por causa da auditoria */ }

    const seedAdminEmail = normalizeEmail(process.env.SEED_ADMIN_EMAIL || 'admin@wpp.local');
    return res.json({
      error: null,
      user: {
        id: u.id,
        uid: u.id,
        nome: u.nome,
        email: u.email,
        cargo: u.cargo_nome,
        cargo_nome: u.cargo_nome,
        cargoNivel: u.cargo_nivel,
        cargo_nivel: u.cargo_nivel,
        departamentoId: u.departamento_id,
        departamento_id: u.departamento_id,
      },
      deveTrocarSenha: normalizeEmail(u.email) === seedAdminEmail,
    });
  } catch (err) {
    console.error('[auth] Erro ao criar sessão:', err);
    return res.status(500).json({
      error: 'erro_interno',
      message: 'Erro ao criar sessão',
    });
  }
});

// POST /api/auth/logout
router.post('/logout', async (req, res) => {
  try {
    const cookieToken = req.cookies ? req.cookies[COOKIE_NAME] : null;
    const bearerToken = extractBearerToken(req);
    const result = await verifyAuthToken({ cookieToken, bearerToken });
    if (result.ok && result.user) {
      const { auth, db } = getAuthDeps();
      try {
        await db.auditLogs.create({
          user_id: result.user.id,
          action: 'LOGOUT',
          entity: 'users',
          entity_id: result.user.id,
          details: null,
          ip: req.ip,
          created_at: Date.now(),
        });
      } catch (e) { /* best-effort */ }
      try {
        await auth.revokeRefreshTokens(String(result.user.id));
      } catch (e) { /* best-effort */ }
    }
  } catch (e) { /* best-effort: logout nunca falha por erro de identificação */ }
  clearSessionCookie(res);
  return res.json({ error: null, message: 'Desconectado' });
});

// GET /api/auth/me
router.get('/me', authenticate, (req, res) => {
  return res.json({ error: null, user: req.user });
});

module.exports = router;
