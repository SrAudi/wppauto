'use strict';

/**
 * middleware/auth.js — Autenticação (Firebase Session Cookie / ID Token) e autorização RBAC.
 *
 * Rotas protegidas exigem sessão válida. Middleware authorize(codigo) verifica
 * se o cargo do usuário possui a permissão exigida no Firestore.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const defaultDb = require('../db');
const { getFirebaseAdmin } = require('../firebase-admin');

const COOKIE_NAME = process.env.SESSION_COOKIE_NAME || 'wpp_session';
const LOCAL_TOKEN_PREFIX = 'local.';
const LOCAL_SECRET_PATH = path.join(__dirname, '..', '..', 'data', '.local-session-secret');
let cachedLocalSecret = null;

function getLocalSessionSecret(env = process.env) {
  const fromEnv = env && typeof env.LOCAL_SESSION_SECRET === 'string' ? env.LOCAL_SESSION_SECRET.trim() : '';
  if (fromEnv) return fromEnv;
  if (cachedLocalSecret) return cachedLocalSecret;
  try {
    if (fs.existsSync(LOCAL_SECRET_PATH)) {
      const saved = fs.readFileSync(LOCAL_SECRET_PATH, 'utf8').trim();
      if (saved.length >= 32) {
        cachedLocalSecret = saved;
        return cachedLocalSecret;
      }
    }
    fs.mkdirSync(path.dirname(LOCAL_SECRET_PATH), { recursive: true });
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(LOCAL_SECRET_PATH, generated, { mode: 0o600 });
    cachedLocalSecret = generated;
    return cachedLocalSecret;
  } catch (e) {
    cachedLocalSecret = crypto.randomBytes(32).toString('hex');
    return cachedLocalSecret;
  }
}

function getLocalAdminCredentials(env = process.env) {
  const rawEnabled = env && env.LOCAL_ADMIN_ENABLED !== undefined
    ? String(env.LOCAL_ADMIN_ENABLED).trim().toLowerCase()
    : 'true';
  const enabled = rawEnabled !== 'false' && rawEnabled !== '0' && rawEnabled !== 'no';
  const username = (env && typeof env.LOCAL_ADMIN_USER === 'string' && env.LOCAL_ADMIN_USER.trim())
    ? env.LOCAL_ADMIN_USER.trim().toLowerCase()
    : 'admin@admin.com';
  const password = (env && typeof env.LOCAL_ADMIN_PASSWORD === 'string' && env.LOCAL_ADMIN_PASSWORD !== '')
    ? env.LOCAL_ADMIN_PASSWORD
    : '19022022';
  return { enabled, username, password };
}

function timingSafeEqualsText(a, b) {
  const h1 = crypto.createHash('sha256').update(String(a || '')).digest();
  const h2 = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(h1, h2);
}

function verifyLocalAdminCredentials(identifier, password, env = process.env) {
  const creds = getLocalAdminCredentials(env);
  if (!creds.enabled) return false;
  const cleanUser = String(identifier || '').trim().toLowerCase();
  if (!cleanUser || !password) return false;
  const shortUser = creds.username.includes('@') ? creds.username.split('@')[0] : creds.username;
  const userMatches = (
    cleanUser === creds.username
    || cleanUser === shortUser
    || cleanUser === `${shortUser}@local`
    || cleanUser === 'admin@admin.com'
  );
  if (!userMatches) return false;
  return timingSafeEqualsText(String(password), String(creds.password));
}

function buildLocalAdminUser(username = 'admin@admin.com') {
  const email = String(username || 'admin@admin.com').includes('@')
    ? String(username)
    : `${username}@admin.com`;
  return {
    id: 'local_admin',
    uid: 'local_admin',
    nome: 'Administrador Local',
    email,
    cargo_id: 'admin',
    cargo_nome: 'Administrador',
    cargo_nivel: 3,
    departamento_id: 'atendimento',
    departamento_nome: 'Atendimento',
    ativo: true,
    is_local_admin: true,
  };
}

function createLocalSessionToken(user = buildLocalAdminUser(), { expiresInMs = SESSION_EXPIRES_MS, env = process.env } = {}) {
  const now = Date.now();
  const payloadObj = {
    uid: user.id || 'local_admin',
    email: user.email || 'admin@local',
    nome: user.nome || 'Administrador Local',
    iat: now,
    exp: now + Math.max(60 * 1000, Number(expiresInMs) || SESSION_EXPIRES_MS),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getLocalSessionSecret(env))
    .update(payloadB64)
    .digest('base64url');
  return `${LOCAL_TOKEN_PREFIX}${payloadB64}.${sig}`;
}

function verifyLocalSessionToken(token, env = process.env) {
  if (typeof token !== 'string' || !token.startsWith(LOCAL_TOKEN_PREFIX)) return null;
  const body = token.slice(LOCAL_TOKEN_PREFIX.length);
  const dot = body.indexOf('.');
  if (dot <= 0) return null;
  const payloadB64 = body.slice(0, dot);
  const sig = body.slice(dot + 1);
  if (!payloadB64 || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getLocalSessionSecret(env))
    .update(payloadB64)
    .digest('base64url');
  if (!timingSafeEqualsText(sig, expectedSig)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }
  if (!payload || !payload.uid || !payload.exp || Number(payload.exp) <= Date.now()) {
    return null;
  }
  const creds = getLocalAdminCredentials(env);
  if (!creds.enabled) return null;
  const user = buildLocalAdminUser(creds.username);
  return { user, decoded: { uid: user.id, email: user.email, local: true } };
}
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
  let auth = injectedDeps && injectedDeps.auth ? injectedDeps.auth : null;
  if (!auth) {
    try {
      auth = getFirebaseAdmin().auth;
    } catch (e) {
      auth = null;
    }
  }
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

  // Sessão local assinada (admin local) — funciona com 0 leituras no Firestore e mesmo sem Firebase anexado
  if (hasCookie && String(cookieToken).startsWith(LOCAL_TOKEN_PREFIX)) {
    const localRes = verifyLocalSessionToken(String(cookieToken));
    if (localRes) {
      return { ok: true, user: localRes.user, decoded: localRes.decoded, source: 'local_cookie' };
    }
    return { ok: false, error: 'token_invalido', message: 'Sessão local expirada ou inválida' };
  }
  if (hasBearer && String(bearerToken).startsWith(LOCAL_TOKEN_PREFIX)) {
    const localRes = verifyLocalSessionToken(String(bearerToken));
    if (localRes) {
      return { ok: true, user: localRes.user, decoded: localRes.decoded, source: 'local_bearer' };
    }
    return { ok: false, error: 'token_invalido', message: 'Sessão local expirada ou inválida' };
  }

  const { auth, db } = getAuthDeps();
  if (!auth) {
    return { ok: false, error: 'firebase_nao_configurado', message: 'Firebase ainda não está configurado. Entre com o login local admin.' };
  }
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
  getLocalAdminCredentials,
  verifyLocalAdminCredentials,
  buildLocalAdminUser,
  createLocalSessionToken,
  verifyLocalSessionToken,
  LOCAL_TOKEN_PREFIX,
  SESSION_EXPIRES_MS,
  COOKIE_NAME,
  setAuthDepsForTest,
  getAuthDeps,
  extractBearerToken,
};
