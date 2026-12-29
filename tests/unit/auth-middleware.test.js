'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const cookieParser = require('cookie-parser');

const authMiddleware = require('../../src/middleware/auth');
const authRouter = require('../../src/routes/auth');
const setupSockets = require('../../src/sockets/index');

const {
  authenticate,
  authorize,
  ownOrManage,
  verifyAuthToken,
  setSessionCookie,
  clearSessionCookie,
  SESSION_EXPIRES_MS,
  COOKIE_NAME,
  setAuthDepsForTest,
} = authMiddleware;

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

afterEach(() => {
  setAuthDepsForTest(null);
});

function createMockRes() {
  const cookies = [];
  const clearedCookies = [];
  return {
    statusCode: 200,
    body: null,
    cookies,
    clearedCookies,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    cookie(name, value, options) {
      cookies.push({ name, value, options });
      return this;
    },
    clearCookie(name, options) {
      clearedCookies.push({ name, options });
      return this;
    },
  };
}

function createMockDeps(overrides = {}) {
  const users = overrides.users || new Map();
  const rolePermissions = overrides.rolePermissions || new Map();
  const conversations = overrides.conversations || new Map();
  const auditLogs = [];
  const revokedUids = [];
  const verifySessionCalls = [];
  const verifyIdTokenCalls = [];
  const createSessionCalls = [];

  const auth = {
    async verifySessionCookie(token, checkRevoked) {
      verifySessionCalls.push({ token, checkRevoked });
      if (overrides.verifySessionCookie) {
        return overrides.verifySessionCookie(token, checkRevoked);
      }
      if (token === 'valid-session') return { uid: 'uid_Abc123', email: 'atendente@wpp.local' };
      if (token === 'inactive-session') return { uid: 'uid_Inactive', email: 'inativo@wpp.local' };
      if (token === 'bool-num-session') return { uid: 'uid_NumAtivo', email: 'num@wpp.local' };
      if (token === 'missing-session') return { uid: 'uid_Missing', email: 'missing@wpp.local' };
      if (token === 'admin-session') return { uid: 'uid_Admin', email: 'admin@wpp.local' };
      if (token === 'supervisor-session') return { uid: 'uid_Sup', email: 'sup@wpp.local' };
      if (token === 'agent-dept-a') return { uid: 'uid_AgentA', email: 'agenta@wpp.local' };
      if (token === 'agent-null-dept') return { uid: 'uid_AgentNull', email: 'agentnull@wpp.local' };
      const err = new Error('Session cookie invalid');
      err.code = 'auth/invalid-session-cookie';
      throw err;
    },
    async verifyIdToken(token, checkRevoked) {
      verifyIdTokenCalls.push({ token, checkRevoked });
      if (overrides.verifyIdToken) {
        return overrides.verifyIdToken(token, checkRevoked);
      }
      if (token === 'valid-id-token') return { uid: 'uid_Abc123', email: 'atendente@wpp.local' };
      if (token === 'admin-id-token') return { uid: 'uid_Admin', email: 'admin@wpp.local' };
      if (token === 'inactive-id-token') return { uid: 'uid_Inactive', email: 'inativo@wpp.local' };
      if (token === 'missing-id-token') return { uid: 'uid_Missing', email: 'missing@wpp.local' };
      if (token === 'agent-id-token') return { uid: 'uid_AgentA', email: 'agenta@wpp.local' };
      const err = new Error('ID token invalid');
      err.code = 'auth/invalid-id-token';
      throw err;
    },
    async createSessionCookie(idToken, opts) {
      createSessionCalls.push({ idToken, opts });
      if (overrides.createSessionCookie) {
        return overrides.createSessionCookie(idToken, opts);
      }
      return `session-for-${idToken}`;
    },
    async revokeRefreshTokens(uid) {
      revokedUids.push(uid);
      if (overrides.revokeRefreshTokens) {
        return overrides.revokeRefreshTokens(uid);
      }
    },
  };

  const db = {
    users: {
      async getByIdWithRelations(id) {
        if (overrides.getByIdWithRelations) {
          return overrides.getByIdWithRelations(id);
        }
        return users.get(String(id)) || null;
      },
    },
    roles: {
      async getPermissions(roleId) {
        if (overrides.getPermissions) {
          return overrides.getPermissions(roleId);
        }
        return rolePermissions.get(String(roleId)) || [];
      },
    },
    conversations: {
      async getById(id) {
        if (overrides.getConversationById) {
          return overrides.getConversationById(id);
        }
        return conversations.get(String(id)) || null;
      },
    },
    auditLogs: {
      async create(entry) {
        if (overrides.createAuditLog) {
          return overrides.createAuditLog(entry);
        }
        auditLogs.push(entry);
        return { id: `audit_${auditLogs.length}`, ...entry };
      },
    },
  };

  return {
    auth,
    db,
    auditLogs,
    revokedUids,
    verifySessionCalls,
    verifyIdTokenCalls,
    createSessionCalls,
  };
}

function makeStandardUsers() {
  return new Map([
    ['uid_Abc123', {
      id: 'uid_Abc123',
      uid: 'uid_Abc123',
      nome: 'Atendente Um',
      email: 'atendente@wpp.local',
      cargo_id: 'atendente',
      departamento_id: 'dept_a',
      ativo: true,
      cargo_nome: 'Atendente',
      cargo_nivel: 1,
      departamento_nome: 'Atendimento',
    }],
    ['uid_Inactive', {
      id: 'uid_Inactive',
      uid: 'uid_Inactive',
      nome: 'Usuario Inativo',
      email: 'inativo@wpp.local',
      cargo_id: 'atendente',
      departamento_id: 'dept_a',
      ativo: false,
      cargo_nome: 'Atendente',
      cargo_nivel: 1,
      departamento_nome: 'Atendimento',
    }],
    ['uid_NumAtivo', {
      id: 'uid_NumAtivo',
      uid: 'uid_NumAtivo',
      nome: 'Ativo Numerico',
      email: 'num@wpp.local',
      cargo_id: 'atendente',
      departamento_id: 'dept_a',
      ativo: 1,
      cargo_nome: 'Atendente',
      cargo_nivel: 1,
      departamento_nome: 'Atendimento',
    }],
    ['uid_Admin', {
      id: 'uid_Admin',
      uid: 'uid_Admin',
      nome: 'Administrador',
      email: 'admin@wpp.local',
      cargo_id: 'admin',
      departamento_id: 'atendimento',
      ativo: true,
      cargo_nome: 'Administrador',
      cargo_nivel: 3,
      departamento_nome: 'Atendimento',
    }],
    ['uid_Sup', {
      id: 'uid_Sup',
      uid: 'uid_Sup',
      nome: 'Supervisor A',
      email: 'sup@wpp.local',
      cargo_id: 'supervisor',
      departamento_id: 'dept_a',
      ativo: true,
      cargo_nome: 'Supervisor',
      cargo_nivel: 2,
      departamento_nome: 'Depto A',
    }],
    ['uid_AgentA', {
      id: 'uid_AgentA',
      uid: 'uid_AgentA',
      nome: 'Agente A',
      email: 'agenta@wpp.local',
      cargo_id: 'atendente',
      departamento_id: 'dept_a',
      ativo: true,
      cargo_nome: 'Atendente',
      cargo_nivel: 1,
      departamento_nome: 'Depto A',
    }],
    ['uid_AgentNull', {
      id: 'uid_AgentNull',
      uid: 'uid_AgentNull',
      nome: 'Agente Sem Dept',
      email: 'agentnull@wpp.local',
      cargo_id: 'atendente',
      departamento_id: null,
      ativo: true,
      cargo_nome: 'Atendente',
      cargo_nivel: 1,
      departamento_nome: null,
    }],
  ]);
}

async function withAuthApp(fn) {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/auth', authRouter);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

function createFakeIo() {
  let middleware = null;
  let connectionHandler = null;
  return {
    use(fn) {
      middleware = fn;
    },
    on(event, fn) {
      if (event === 'connection') connectionHandler = fn;
    },
    async runHandshake(socket) {
      return new Promise((resolve) => {
        middleware(socket, (err) => resolve(err || null));
      });
    },
    connect(socket) {
      connectionHandler(socket);
    },
  };
}

function createFakeSocket({ cookieHeader = '', auth = {} } = {}) {
  const handlers = new Map();
  const emitted = [];
  const joinedRooms = new Set();
  return {
    id: 'sock_1',
    handshake: {
      headers: cookieHeader ? { cookie: cookieHeader } : {},
      auth,
    },
    emitted,
    joinedRooms,
    on(event, fn) {
      handlers.set(event, fn);
    },
    emit(event, payload) {
      emitted.push({ event, payload });
    },
    join(room) {
      joinedRooms.add(room);
    },
    leave(room) {
      joinedRooms.delete(room);
    },
    async trigger(event, ...args) {
      const fn = handlers.get(event);
      assert.ok(fn, `Handler não registrado para evento "${event}"`);
      return fn(...args);
    },
  };
}

test('constantes exportadas e cookie helpers usam COOKIE_NAME e SESSION_EXPIRES_MS padrão de 7 dias', () => {
  assert.equal(COOKIE_NAME, 'wpp_session');
  assert.equal(SESSION_EXPIRES_MS, SEVEN_DAYS_MS);

  const res = createMockRes();
  setSessionCookie(res, 'tok_123');
  assert.equal(res.cookies.length, 1);
  assert.equal(res.cookies[0].name, 'wpp_session');
  assert.equal(res.cookies[0].value, 'tok_123');
  assert.equal(res.cookies[0].options.httpOnly, true);
  assert.equal(res.cookies[0].options.sameSite, 'lax');
  assert.equal(res.cookies[0].options.maxAge, SEVEN_DAYS_MS);
  assert.equal(res.cookies[0].options.path, '/');

  clearSessionCookie(res);
  assert.equal(res.clearedCookies.length, 1);
  assert.equal(res.clearedCookies[0].name, 'wpp_session');
  assert.equal(res.clearedCookies[0].options.path, '/');
});

test('SESSION_EXPIRES_DAYS é limitado ao intervalo válido do Firebase (1..14 dias)', () => {
  const originalDays = process.env.SESSION_EXPIRES_DAYS;
  const authPath = require.resolve('../../src/middleware/auth');
  try {
    process.env.SESSION_EXPIRES_DAYS = '30';
    delete require.cache[authPath];
    const modHigh = require('../../src/middleware/auth');
    assert.equal(modHigh.SESSION_EXPIRES_MS, 14 * 24 * 60 * 60 * 1000);

    process.env.SESSION_EXPIRES_DAYS = '0';
    delete require.cache[authPath];
    const modLow = require('../../src/middleware/auth');
    assert.equal(modLow.SESSION_EXPIRES_MS, 1 * 24 * 60 * 60 * 1000);

    process.env.SESSION_EXPIRES_DAYS = 'abc';
    delete require.cache[authPath];
    const modNan = require('../../src/middleware/auth');
    assert.equal(modNan.SESSION_EXPIRES_MS, 7 * 24 * 60 * 60 * 1000);
  } finally {
    if (originalDays === undefined) {
      delete process.env.SESSION_EXPIRES_DAYS;
    } else {
      process.env.SESSION_EXPIRES_DAYS = originalDays;
    }
    delete require.cache[authPath];
  }
});

test('authenticate retorna 401 sem cookie ou header Authorization', async () => {
  const deps = createMockDeps({ users: makeStandardUsers() });
  setAuthDepsForTest(deps);

  const req = { cookies: {}, headers: {} };
  const res = createMockRes();
  let calledNext = false;

  await authenticate(req, res, () => { calledNext = true; });

  assert.equal(calledNext, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.error, 'não_autenticado');
});

test('authenticate aceita Session Cookie válido com checkRevoked=true e popula req.user', async () => {
  const deps = createMockDeps({ users: makeStandardUsers() });
  setAuthDepsForTest(deps);

  const req = { cookies: { [COOKIE_NAME]: 'valid-session' }, headers: {} };
  const res = createMockRes();
  let calledNext = false;

  await authenticate(req, res, () => { calledNext = true; });

  assert.equal(calledNext, true);
  assert.equal(deps.verifySessionCalls.length, 1);
  assert.deepEqual(deps.verifySessionCalls[0], { token: 'valid-session', checkRevoked: true });
  assert.equal(req.user.id, 'uid_Abc123');
  assert.equal(req.user.cargo_nivel, 1);
  assert.equal(req.user.ativo, true);
});

test('authenticate aceita Authorization: Bearer <idToken> como fallback', async () => {
  const deps = createMockDeps({ users: makeStandardUsers() });
  setAuthDepsForTest(deps);

  const req = { cookies: {}, headers: { authorization: 'Bearer valid-id-token' } };
  const res = createMockRes();
  let calledNext = false;

  await authenticate(req, res, () => { calledNext = true; });

  assert.equal(calledNext, true);
  assert.equal(deps.verifyIdTokenCalls.length, 1);
  assert.deepEqual(deps.verifyIdTokenCalls[0], { token: 'valid-id-token', checkRevoked: true });
  assert.equal(req.user.id, 'uid_Abc123');
});

test('authenticate faz fallback para Bearer se cookie estiver inválido', async () => {
  const deps = createMockDeps({ users: makeStandardUsers() });
  setAuthDepsForTest(deps);

  const req = {
    cookies: { [COOKIE_NAME]: 'expired-cookie' },
    headers: { authorization: 'Bearer valid-id-token' },
  };
  const res = createMockRes();
  let calledNext = false;

  await authenticate(req, res, () => { calledNext = true; });

  assert.equal(calledNext, true);
  assert.equal(deps.verifySessionCalls.length, 1);
  assert.equal(deps.verifyIdTokenCalls.length, 1);
  assert.equal(req.user.id, 'uid_Abc123');
});

test('authenticate retorna 401 imediatamente quando usuário está com ativo: false mesmo com cookie válido', async () => {
  const deps = createMockDeps({ users: makeStandardUsers() });
  setAuthDepsForTest(deps);

  const req = {
    cookies: { [COOKIE_NAME]: 'inactive-session' },
    headers: { authorization: 'Bearer valid-id-token' },
  };
  const res = createMockRes();
  let calledNext = false;

  await authenticate(req, res, () => { calledNext = true; });

  assert.equal(calledNext, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.error, 'usuario_inativo');
  assert.equal(deps.verifyIdTokenCalls.length, 0);
});

test('authenticate rejeita ativo não-booleano (ativo: 1) e usuário inexistente com 401', async () => {
  const deps = createMockDeps({ users: makeStandardUsers() });
  setAuthDepsForTest(deps);

  const resNum = createMockRes();
  await authenticate({ cookies: { [COOKIE_NAME]: 'bool-num-session' }, headers: {} }, resNum, () => {
    assert.fail('Não deve chamar next para ativo: 1');
  });
  assert.equal(resNum.statusCode, 401);
  assert.equal(resNum.body.error, 'usuario_inativo');

  const resMissing = createMockRes();
  await authenticate({ cookies: { [COOKIE_NAME]: 'missing-session' }, headers: {} }, resMissing, () => {
    assert.fail('Não deve chamar next para usuário ausente');
  });
  assert.equal(resMissing.statusCode, 401);
  assert.equal(resMissing.body.error, 'usuario_inativo');
});

test('verifyAuthToken retorna token_invalido quando cookie falha sem bearer', async () => {
  const deps = createMockDeps({ users: makeStandardUsers() });
  setAuthDepsForTest(deps);

  const result = await verifyAuthToken({ cookieToken: 'bad-cookie', bearerToken: null });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'token_invalido');
});

test('authenticate retorna 500 quando carregamento de perfil no Firestore falha', async () => {
  const deps = createMockDeps({
    getByIdWithRelations: async () => {
      throw new Error('Firestore indisponível');
    },
  });
  setAuthDepsForTest(deps);

  const res = createMockRes();
  await authenticate({ cookies: { [COOKIE_NAME]: 'valid-session' }, headers: {} }, res, () => {
    assert.fail('Não deve chamar next em erro de banco');
  });
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.error, 'erro_interno');
});

test('authorize: admin (cargo_nivel >= 3) sempre passa sem depender da lista de permissões', async () => {
  let getPermsCalled = false;
  const deps = createMockDeps({
    getPermissions: async () => {
      getPermsCalled = true;
      return [];
    },
  });
  setAuthDepsForTest(deps);

  const req = { user: { id: 'uid_Admin', cargo_id: 'admin', cargo_nivel: 3 } };
  const res = createMockRes();
  let calledNext = false;

  await authorize('backup.manage')(req, res, () => { calledNext = true; });

  assert.equal(calledNext, true);
  assert.equal(getPermsCalled, false);
});

test('authorize: atendente com permissão passa; sem permissão recebe 403', async () => {
  const deps = createMockDeps({
    rolePermissions: new Map([
      ['atendente', ['conversations.view', 'messages.send']],
    ]),
  });
  setAuthDepsForTest(deps);

  const req = { user: { id: 'uid_Abc123', cargo_id: 'atendente', cargo_nivel: 1 } };

  const resOk = createMockRes();
  let okNext = false;
  await authorize('conversations.view')(req, resOk, () => { okNext = true; });
  assert.equal(okNext, true);

  const resDenied = createMockRes();
  let deniedNext = false;
  await authorize('users.delete')(req, resDenied, () => { deniedNext = true; });
  assert.equal(deniedNext, false);
  assert.equal(resDenied.statusCode, 403);
  assert.equal(resDenied.body.error, 'sem_permissao');
});

test('authorize retorna 401 se req.user não estiver definido', async () => {
  const req = {};
  const res = createMockRes();
  let calledNext = false;

  await authorize('users.view')(req, res, () => { calledNext = true; });

  assert.equal(calledNext, false);
  assert.equal(res.statusCode, 401);
});

test('ownOrManage aceita IDs string iguais (id ou userId) e exige permissão quando diferem', async () => {
  const deps = createMockDeps({
    rolePermissions: new Map([
      ['atendente', ['conversations.view']],
      ['supervisor', ['users.edit']],
    ]),
  });
  setAuthDepsForTest(deps);

  // Próprio ID em req.params.id
  const reqSelf = { user: { id: 'uid_Abc123', cargo_id: 'atendente', cargo_nivel: 1 }, params: { id: 'uid_Abc123' } };
  let selfNext = false;
  await ownOrManage('users.edit')(reqSelf, createMockRes(), () => { selfNext = true; });
  assert.equal(selfNext, true);

  // Próprio ID em req.params.userId
  const reqSelfUserId = { user: { id: 'uid_Abc123', cargo_id: 'atendente', cargo_nivel: 1 }, params: { userId: 'uid_Abc123' } };
  let selfUserIdNext = false;
  await ownOrManage('users.edit')(reqSelfUserId, createMockRes(), () => { selfUserIdNext = true; });
  assert.equal(selfUserIdNext, true);

  // Outro ID sem permissão -> 403
  const reqOtherDenied = { user: { id: 'uid_Abc123', cargo_id: 'atendente', cargo_nivel: 1 }, params: { id: 'uid_Outro999' } };
  const resOtherDenied = createMockRes();
  let otherDeniedNext = false;
  await ownOrManage('users.edit')(reqOtherDenied, resOtherDenied, () => { otherDeniedNext = true; });
  assert.equal(otherDeniedNext, false);
  assert.equal(resOtherDenied.statusCode, 403);

  // Outro ID com permissão -> passa
  const reqOtherAllowed = { user: { id: 'uid_Sup', cargo_id: 'supervisor', cargo_nivel: 2 }, params: { id: 'uid_Abc123' } };
  let otherAllowedNext = false;
  await ownOrManage('users.edit')(reqOtherAllowed, createMockRes(), () => { otherAllowedNext = true; });
  assert.equal(otherAllowedNext, true);
});

test('POST /api/auth/login retorna 400 informativo direcionando ao fluxo Firebase Auth', async () => {
  await withAuthApp(async (baseUrl) => {
    const resp = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.com', senha: '123' }),
    });
    const data = await resp.json();
    assert.equal(resp.status, 400);
    assert.equal(data.error, 'use_firebase_auth');
    assert.match(data.message, /\/api\/auth\/session/);
  });
});

test('POST /api/auth/session valida idToken, seta cookie httpOnly, registra LOGIN e retorna deveTrocarSenha', async () => {
  const deps = createMockDeps({ users: makeStandardUsers() });
  setAuthDepsForTest(deps);

  await withAuthApp(async (baseUrl) => {
    // Via body (admin -> deveTrocarSenha: true)
    const adminResp = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken: 'admin-id-token' }),
    });
    const adminData = await adminResp.json();
    assert.equal(adminResp.status, 200);
    assert.equal(adminData.error, null);
    assert.equal(adminData.deveTrocarSenha, true);
    assert.equal(adminData.user.id, 'uid_Admin');
    assert.equal(adminData.user.uid, 'uid_Admin');
    assert.equal(adminData.user.cargo, 'Administrador');
    assert.equal(adminData.user.cargoNivel, 3);
    assert.equal(adminData.user.departamentoId, 'atendimento');
    assert.equal(deps.createSessionCalls[0].opts.expiresIn, SESSION_EXPIRES_MS);
    const setCookie = adminResp.headers.get('set-cookie') || '';
    assert.match(setCookie, /wpp_session=session-for-admin-id-token/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.equal(deps.auditLogs.length, 1);
    assert.equal(deps.auditLogs[0].action, 'LOGIN');
    assert.equal(deps.auditLogs[0].user_id, 'uid_Admin');

    // Via Authorization Bearer (atendente -> deveTrocarSenha: false)
    const agentResp = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-id-token' },
    });
    const agentData = await agentResp.json();
    assert.equal(agentResp.status, 200);
    assert.equal(agentData.deveTrocarSenha, false);
    assert.equal(agentData.user.id, 'uid_Abc123');
    assert.equal(deps.auditLogs.length, 2);
  });
});

test('POST /api/auth/session rejeita sem token (400), token inválido (401), usuário inativo (401) e tolera falha de auditoria', async () => {
  const deps = createMockDeps({
    users: makeStandardUsers(),
    createAuditLog: async () => {
      throw new Error('Falha simulada de auditoria');
    },
  });
  setAuthDepsForTest(deps);

  await withAuthApp(async (baseUrl) => {
    const noTok = await fetch(`${baseUrl}/api/auth/session`, { method: 'POST' });
    assert.equal(noTok.status, 400);

    const badTok = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken: 'bad-token' }),
    });
    assert.equal(badTok.status, 401);

    const inactive = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken: 'inactive-id-token' }),
    });
    assert.equal(inactive.status, 401);

    const auditFailOk = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken: 'valid-id-token' }),
    });
    assert.equal(auditFailOk.status, 200);
  });
});

test('POST /api/auth/logout registra LOGOUT, revoga refresh tokens e limpa cookie (mesmo sem sessão ou com falhas)', async () => {
  const deps = createMockDeps({ users: makeStandardUsers() });
  setAuthDepsForTest(deps);

  await withAuthApp(async (baseUrl) => {
    const authed = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=valid-session` },
    });
    const authedData = await authed.json();
    assert.equal(authed.status, 200);
    assert.equal(authedData.error, null);
    assert.deepEqual(deps.revokedUids, ['uid_Abc123']);
    assert.equal(deps.auditLogs.length, 1);
    assert.equal(deps.auditLogs[0].action, 'LOGOUT');
    assert.match(authed.headers.get('set-cookie') || '', /wpp_session=;/);

    const unauthed = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST' });
    assert.equal(unauthed.status, 200);
    assert.match(unauthed.headers.get('set-cookie') || '', /wpp_session=;/);
  });

  const failingDeps = createMockDeps({
    users: makeStandardUsers(),
    revokeRefreshTokens: async () => { throw new Error('boom'); },
    createAuditLog: async () => { throw new Error('boom'); },
  });
  setAuthDepsForTest(failingDeps);

  await withAuthApp(async (baseUrl) => {
    const resp = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=valid-session` },
    });
    assert.equal(resp.status, 200);
  });
});

test('GET /api/auth/me exige autenticação e retorna perfil do usuário', async () => {
  const deps = createMockDeps({ users: makeStandardUsers() });
  setAuthDepsForTest(deps);

  await withAuthApp(async (baseUrl) => {
    const unauth = await fetch(`${baseUrl}/api/auth/me`);
    assert.equal(unauth.status, 401);

    const ok = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { cookie: `${COOKIE_NAME}=valid-session` },
    });
    const data = await ok.json();
    assert.equal(ok.status, 200);
    assert.equal(data.error, null);
    assert.equal(data.user.id, 'uid_Abc123');
  });
});

test('sockets/index.js autentica via cookie URL-decoded ou auth.token e aplica RBAC em join:conversation', async () => {
  const conversations = new Map([
    ['conv_a_pendente', { id: 'conv_a_pendente', departamento_id: 'dept_a', assigned_user_id: null, status: 'pendente' }],
    ['conv_a_other', { id: 'conv_a_other', departamento_id: 'dept_a', assigned_user_id: 'uid_Outro', status: 'em_atendimento' }],
    ['conv_a_mine', { id: 'conv_a_mine', departamento_id: 'dept_b', assigned_user_id: 'uid_AgentA', status: 'em_atendimento' }],
    ['conv_null', { id: 'conv_null', departamento_id: null, assigned_user_id: null, status: 'pendente' }],
  ]);

  const deps = createMockDeps({
    users: makeStandardUsers(),
    conversations,
    verifySessionCookie: async (token) => {
      if (token === 'encoded/tok+1=2') return { uid: 'uid_Admin', email: 'admin@wpp.local' };
      if (token === 'supervisor-session') return { uid: 'uid_Sup', email: 'sup@wpp.local' };
      if (token === 'agent-dept-a') return { uid: 'uid_AgentA', email: 'agenta@wpp.local' };
      if (token === 'agent-null-dept') return { uid: 'uid_AgentNull', email: 'agentnull@wpp.local' };
      if (token === 'inactive-session') return { uid: 'uid_Inactive', email: 'inativo@wpp.local' };
      throw new Error('invalid');
    },
  });
  setAuthDepsForTest(deps);

  const io = createFakeIo();
  setupSockets(io);

  // Sem token
  const noAuthSock = createFakeSocket();
  assert.equal((await io.runHandshake(noAuthSock)).message, 'não_autenticado');

  // Token inválido
  const badSock = createFakeSocket({ auth: { token: 'invalid' } });
  assert.equal((await io.runHandshake(badSock)).message, 'token_invalido');

  // Usuário inativo
  const inactiveSock = createFakeSocket({ cookieHeader: `${COOKIE_NAME}=inactive-session` });
  assert.equal((await io.runHandshake(inactiveSock)).message, 'usuario_inativo');

  // Admin via cookie URL-encoded
  const adminSock = createFakeSocket({
    cookieHeader: `foo=bar; ${COOKIE_NAME}=${encodeURIComponent('encoded/tok+1=2')}`,
  });
  assert.equal(await io.runHandshake(adminSock), null);
  assert.equal(adminSock.user.id, 'uid_Admin');
  io.connect(adminSock);
  await adminSock.trigger('join:conversation', 'conv_a_other');
  assert.equal(adminSock.joinedRooms.has('conv_a_other'), true);
  assert.deepEqual(adminSock.emitted.at(-1), { event: 'joined', payload: { conversationId: 'conv_a_other' } });
  await adminSock.trigger('leave:conversation', 'conv_a_other');
  assert.equal(adminSock.joinedRooms.has('conv_a_other'), false);

  // Conversa inexistente
  await adminSock.trigger('join:conversation', 'conv_missing');
  assert.equal(adminSock.emitted.at(-1).event, 'erro');
  assert.equal(adminSock.emitted.at(-1).payload.codigo, 'não_encontrado');

  // Supervisor vê conversa do mesmo dept, mas não de outro dept sem atribuição
  const supSock = createFakeSocket({ cookieHeader: `${COOKIE_NAME}=supervisor-session` });
  assert.equal(await io.runHandshake(supSock), null);
  io.connect(supSock);
  await supSock.trigger('join:conversation', 'conv_a_other');
  assert.equal(supSock.joinedRooms.has('conv_a_other'), true);
  await supSock.trigger('join:conversation', 'conv_a_mine');
  assert.equal(supSock.joinedRooms.has('conv_a_mine'), false);
  assert.equal(supSock.emitted.at(-1).payload.codigo, 'sem_permissao');

  // Atendente via auth.token: pode entrar na pendente do mesmo dept e na atribuída a ele, não na de outro atendente
  const agentSock = createFakeSocket({ auth: { token: 'agent-id-token' } });
  assert.equal(await io.runHandshake(agentSock), null);
  io.connect(agentSock);
  await agentSock.trigger('join:conversation', 'conv_a_pendente');
  assert.equal(agentSock.joinedRooms.has('conv_a_pendente'), true);
  await agentSock.trigger('join:conversation', 'conv_a_mine');
  assert.equal(agentSock.joinedRooms.has('conv_a_mine'), true);
  await agentSock.trigger('join:conversation', 'conv_a_other');
  assert.equal(agentSock.joinedRooms.has('conv_a_other'), false);
  assert.equal(agentSock.emitted.at(-1).payload.codigo, 'sem_permissao');

  // Departamento null não casa falsamente com null
  const nullDeptSock = createFakeSocket({ cookieHeader: `${COOKIE_NAME}=agent-null-dept` });
  assert.equal(await io.runHandshake(nullDeptSock), null);
  io.connect(nullDeptSock);
  await nullDeptSock.trigger('join:conversation', 'conv_null');
  assert.equal(nullDeptSock.joinedRooms.has('conv_null'), false);
  assert.equal(nullDeptSock.emitted.at(-1).payload.codigo, 'sem_permissao');
});
