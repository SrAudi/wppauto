'use strict';

/**
 * middleware/auth.js — Autenticação (Firebase Session Cookie / ID Token) e autorização RBAC.
 *
 * Rotas protegidas exigem sessão válida. Middleware authorize(codigo) verifica
 * se o cargo do usuário possui a permissão exigida no Firestore.
 */

const defaultDb = require('../db');
const { getFirebaseAdmin } = require('../firebase-admin');

const COOKIE_NAME = process.env.SESSION_COOKIE_NAME || 'wpp_session';
const DEFAULT_SESSION_EXPIRES_DAYS = 7;
const MIN_SESSION_EXPIRES_DAYS = 1;
const MAX_SESSION_EXPIRES_DAYS = 14;

function parseSessionExpiresDays(rawValue) {
  const parsed = parseInt(rawValue || String(DEFAULT_SESSION_EXPIRES_DAYS), 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_SESSION_EXPIRES_DAYS;
  }
  return Math.min(MAX_SESSION_EXPIRES_DAYS, Math.max(MIN_SESSION_EXPIRES_DAYS, parsed));
}

const SESSION_EXPIRES_DAYS = parseSessionExpiresDays(process.env.SESSION_EXPIRES_DAYS);
const SESSION_EXPIRES_MS = SESSION_EXPIRES_DAYS * 24 * 60 * 60 * 1000;

let injectedDeps = null;

function setAuthDepsForTest(deps) {
  if (!deps) {
    injectedDeps = null;
    return;
  }
  injectedDeps = {
    auth: deps.auth || null,
    db: deps.db || null,
  };
}

function getAuthDeps() {
  if (injectedDeps && injectedDeps.auth && injectedDeps.db) {
    return injectedDeps;
  }
  const auth = injectedDeps && injectedDeps.auth ? injectedDeps.auth : getFirebaseAdmin().auth;
  const db = injectedDeps && injectedDeps.db ? injectedDeps.db : defaultDb;
  return { auth, db };
}

function extractBearerToken(req) {
  const header = req && req.headers ? req.headers.authorization : null;
  if (typeof header !== 'string') return null;
  const match = header.match(/^\s*Bearer\s+(\S+)\s*$/i);
  return match ? match[1] : null;
}

/**
 * Valida Session Cookie (prioridade) ou Firebase ID Token (fallback),
 * sempre verificando revogação e perfil ativo no Firestore.
 */
async function verifyAuthToken({ cookieToken, bearerToken } = {}) {
  const hasCookie = Boolean(cookieToken);
  const hasBearer = Boolean(bearerToken);
  if (!hasCookie && !hasBearer) {
    return { ok: false, error: 'não_autenticado', message: 'Sessão não encontrada' };
  }

  const { auth, db } = getAuthDeps();
  let decoded = null;
  let source = null;

  if (hasCookie) {
    try {
      const candidate = await auth.verifySessionCookie(String(cookieToken), true);
      if (candidate && candidate.uid) {
        decoded = candidate;
        source = 'cookie';
      }
    } catch (e) {
      decoded = null;
    }
  }

  if (!decoded && hasBearer) {
    try {
      const candidate = await auth.verifyIdToken(String(bearerToken), true);
      if (candidate && candidate.uid) {
        decoded = candidate;
        source = 'bearer';
      }
    } catch (e) {
      decoded = null;
    }
  }

  if (!decoded) {
    return { ok: false, error: 'token_invalido', message: 'Sessão expirada ou inválida' };
  }

  // Carrega dados frescos do usuário no Firestore (erros de banco propagam para o chamador)
  const u = await db.users.getByIdWithRelations(String(decoded.uid));
  if (!u || u.ativo !== true) {
    return { ok: false, error: 'usuario_inativo', message: 'Usuário desativado ou inexistente' };
  }

  return { ok: true, user: u, decoded, source };
}

/** Middleware: exige autenticação. Anexa req.user. */
async function authenticate(req, res, next) {
  try {
    const cookieToken = req && req.cookies ? req.cookies[COOKIE_NAME] : null;
    const bearerToken = extractBearerToken(req);
    const result = await verifyAuthToken({ cookieToken, bearerToken });
    if (!result.ok) {
      return res.status(401).json({ error: result.error, message: result.message });
    }
    req.user = result.user;
    return next();
  } catch (err) {
    console.error('[auth] Erro ao validar sessão:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao validar sessão' });
  }
}

/** Middleware: exige uma permissão específica do cargo do usuário. */
function authorize(codigo) {
  return async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'não_autenticado', message: 'Sessão não encontrada' });
      }
      // Admin (cargo nível 3+) tem acesso irrestrito
      if (req.user.cargo_nivel >= 3) {
        return next();
      }
      const { db } = getAuthDeps();
      const codigos = await db.roles.getPermissions(req.user.cargo_id);
      if (Array.isArray(codigos) && codigos.includes(codigo)) {
        return next();
      }
      return res.status(403).json({ error: 'sem_permissao', message: `Permissão necessária: ${codigo}` });
    } catch (err) {
      console.error('[auth] Erro ao verificar permissão:', err);
      return res.status(500).json({ error: 'erro_interno', message: 'Erro ao verificar permissões' });
    }
  };
}

/** Middleware: exige que o usuário seja o dono do recurso ou tenha permissão de gestão. */
function ownOrManage(permissionCode) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'não_autenticado', message: 'Sessão não encontrada' });
    }
    const targetId = req.params ? (req.params.userId || req.params.id) : null;
    if (targetId !== undefined && targetId !== null && targetId !== '' && String(req.user.id) === String(targetId)) {
      return next();
    }
    return authorize(permissionCode)(req, res, next);
  };
}

function isCookieSecure(env = process.env) {
  const raw = env && env.SESSION_COOKIE_SECURE !== undefined
    ? String(env.SESSION_COOKIE_SECURE).trim().toLowerCase()
    : '';
  if (raw === 'true' || raw === '1' || raw === 'yes') return true;
  if (raw === 'false' || raw === '0' || raw === 'no') return false;
  return Boolean(env && env.NODE_ENV === 'production');
}

function setSessionCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isCookieSecure(process.env),
    maxAge: SESSION_EXPIRES_MS,
    path: '/',
  });
}

function clearSessionCookie(res) {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isCookieSecure(process.env),
    path: '/',
  });
}

module.exports = {
  authenticate,
  authorize,
  ownOrManage,
  verifyAuthToken,
  isCookieSecure,
  setSessionCookie,
  clearSessionCookie,
  SESSION_EXPIRES_MS,
  COOKIE_NAME,
  setAuthDepsForTest,
  getAuthDeps,
  extractBearerToken,
};
