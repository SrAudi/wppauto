'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const cookieParser = require('cookie-parser');

const { setAuthDepsForTest, COOKIE_NAME } = require('../../src/middleware/auth');
const usersRouter = require('../../src/routes/users');
const departmentsRouter = require('../../src/routes/departments');
const rolesRouter = require('../../src/routes/roles');
const quickRepliesRouter = require('../../src/routes/quick-replies');
const auditRouter = require('../../src/routes/audit');
const dashboardRouter = require('../../src/routes/dashboard');

afterEach(() => {
  setAuthDepsForTest(null);
  if (typeof dashboardRouter.setDepsForTest === 'function') {
    dashboardRouter.setDepsForTest(null);
  }
});

function createTestUsers() {
  return new Map([
    [
      'uid_admin',
      {
        id: 'uid_admin',
        uid: 'uid_admin',
        nome: 'Admin',
        email: 'admin@wpp.local',
        cargo_id: 'admin',
        departamento_id: 'atendimento',
        ativo: true,
        cargo_nome: 'Administrador',
        cargo_nivel: 3,
      },
    ],
    [
      'uid_sup',
      {
        id: 'uid_sup',
        uid: 'uid_sup',
        nome: 'Supervisor',
        email: 'sup@wpp.local',
        cargo_id: 'supervisor',
        departamento_id: 'dept_suporte',
        ativo: true,
        cargo_nome: 'Supervisor',
        cargo_nivel: 2,
      },
    ],
    [
      'uid_agent',
      {
        id: 'uid_agent',
        uid: 'uid_agent',
        nome: 'Atendente',
        email: 'agent@wpp.local',
        cargo_id: 'atendente',
        departamento_id: 'atendimento',
        ativo: true,
        cargo_nome: 'Atendente',
        cargo_nivel: 1,
      },
    ],
    [
      '123abc',
      {
        id: '123abc',
        uid: '123abc',
        nome: 'Agente Alfanumerico',
        email: 'alfa@wpp.local',
        cargo_id: 'atendente',
        departamento_id: 'dept_suporte',
        ativo: true,
        cargo_nome: 'Atendente',
        cargo_nivel: 1,
      },
    ],
  ]);
}

function createMockEnv(overrides = {}) {
  const users = overrides.users || createTestUsers();
  const departments = overrides.departments || new Map([
    ['atendimento', { id: 'atendimento', nome: 'Atendimento', descricao: 'Padrão' }],
    ['dept_vazio', { id: 'dept_vazio', nome: 'Financeiro', descricao: 'Vazio' }],
  ]);
  const roles = overrides.roles || [
    { id: 'admin', nome: 'Administrador', descricao: 'Total', nivel: 3, permissions: ['users.view', 'users.create', 'users.edit', 'users.delete'] },
    { id: 'supervisor', nome: 'Supervisor', descricao: 'Gestão', nivel: 2, permissions: ['users.view', 'audit.view', 'roles.view', 'departments.view', 'quickreplies.view', 'quickreplies.manage'] },
    { id: 'atendente', nome: 'Atendente', descricao: 'Base', nivel: 1, permissions: ['users.view', 'roles.view', 'departments.view', 'quickreplies.view', 'quickreplies.manage'] },
  ];
  const rolePermissions = overrides.rolePermissions || new Map(roles.map((r) => [r.id, r.permissions]));
  const quickReplies = overrides.quickReplies || new Map([
    ['qr_own', { id: 'qr_own', user_id: 'uid_agent', departamento_id: 'atendimento', nome: 'Oi', texto: 'Olá!' }],
    ['qr_other', { id: 'qr_other', user_id: 'uid_sup', departamento_id: 'atendimento', nome: 'Tchau', texto: 'Até mais!' }],
    ['qr_shared', { id: 'qr_shared', user_id: null, departamento_id: null, nome: 'Geral', texto: 'Bem-vindo!' }],
  ]);
  const auditLogs = [];
  const calls = {
    createUser: [],
    updateUser: [],
    deleteUser: [],
    revokeRefreshTokens: [],
    dbUserCreate: [],
    dbUserUpdate: [],
    deptCountUsers: [],
    deptRemove: [],
    deptUpdate: [],
    qrList: [],
    qrUpdate: [],
    qrRemove: [],
    auditList: [],
  };

  let createdCounter = 1;

  const auth = {
    async verifySessionCookie(token) {
      if (users.has(token)) return { uid: token, email: users.get(token).email };
      const err = new Error('Invalid session');
      err.code = 'auth/invalid-session-cookie';
      throw err;
    },
    async verifyIdToken(token) {
      if (users.has(token)) return { uid: token, email: users.get(token).email };
      const err = new Error('Invalid token');
      err.code = 'auth/invalid-id-token';
      throw err;
    },
    async createUser(payload) {
      calls.createUser.push(payload);
      if (overrides.createUser) return overrides.createUser(payload);
      const uid = `uid_new_${createdCounter++}`;
      return { uid, ...payload };
    },
    async updateUser(uid, payload) {
      calls.updateUser.push({ uid, payload });
      if (overrides.updateUser) return overrides.updateUser(uid, payload);
      return { uid, ...payload };
    },
    async deleteUser(uid) {
      calls.deleteUser.push(uid);
      if (overrides.deleteUser) return overrides.deleteUser(uid);
    },
    async revokeRefreshTokens(uid) {
      calls.revokeRefreshTokens.push(uid);
      if (overrides.revokeRefreshTokens) return overrides.revokeRefreshTokens(uid);
    },
  };

  const db = {
    users: {
      async listWithRelations() {
        if (overrides.listUsers) return overrides.listUsers();
        return Array.from(users.values());
      },
      async getById(id) {
        if (overrides.getUserById) return overrides.getUserById(id);
        return users.get(String(id)) || null;
      },
      async getByIdWithRelations(id) {
        if (overrides.getUserByIdWithRelations) return overrides.getUserByIdWithRelations(id);
        return users.get(String(id)) || null;
      },
      async getByEmail(email) {
        if (overrides.getUserByEmail) return overrides.getUserByEmail(email);
        const target = String(email || '').trim().toLowerCase();
        for (const u of users.values()) {
          if (String(u.email || '').trim().toLowerCase() === target) return u;
        }
        return null;
      },
      async create(uid, data) {
        calls.dbUserCreate.push({ uid, data });
        if (overrides.dbUserCreate) return overrides.dbUserCreate(uid, data);
        const saved = { id: String(uid), uid: String(uid), ...data };
        users.set(saved.id, saved);
        return saved;
      },
      async update(id, fields) {
        calls.dbUserUpdate.push({ id, fields });
        if (overrides.dbUserUpdate) return overrides.dbUserUpdate(id, fields);
        const existing = users.get(String(id));
        if (!existing) return null;
        const updated = { ...existing, ...fields };
        users.set(String(id), updated);
        return updated;
      },
    },
    departments: {
      async list() {
        return Array.from(departments.values());
      },
      async getById(id) {
        return departments.get(String(id)) || null;
      },
      async create(data) {
        const id = 'dept_created_1';
        const saved = { id, nome: data.nome, descricao: data.descricao || null, criado_em: Date.now() };
        departments.set(id, saved);
        return saved;
      },
      async update(id, fields) {
        calls.deptUpdate.push({ id, fields });
        const existing = departments.get(String(id));
        if (!existing) return null;
        const updated = { ...existing, ...fields };
        departments.set(String(id), updated);
        return updated;
      },
      async remove(id) {
        calls.deptRemove.push(id);
        departments.delete(String(id));
        return true;
      },
      async countUsers(id) {
        calls.deptCountUsers.push(id);
        if (overrides.deptCountUsers) return overrides.deptCountUsers(id);
        let c = 0;
        for (const u of users.values()) {
          if (String(u.departamento_id) === String(id)) c += 1;
        }
        return c;
      },
    },
    roles: {
      async list() {
        if (overrides.listRoles) return overrides.listRoles();
        return roles;
      },
      async getPermissions(roleId) {
        if (overrides.getPermissions) return overrides.getPermissions(roleId);
        return rolePermissions.get(String(roleId)) || [];
      },
    },
    quickReplies: {
      async listVisibleWithRelations(userId, departamentoId) {
        calls.qrList.push({ userId, departamentoId });
        return Array.from(quickReplies.values());
      },
      async getById(id) {
        return quickReplies.get(String(id)) || null;
      },
      async create(data) {
        const id = 'qr_created_1';
        const saved = { id, ...data };
        quickReplies.set(id, saved);
        return saved;
      },
      async update(id, fields) {
        calls.qrUpdate.push({ id, fields });
        const existing = quickReplies.get(String(id));
        if (!existing) return null;
        const updated = { ...existing, ...fields };
        quickReplies.set(String(id), updated);
        return updated;
      },
      async remove(id) {
        calls.qrRemove.push(id);
        quickReplies.delete(String(id));
        return true;
      },
    },
    auditLogs: {
      async create(entry) {
        auditLogs.push(entry);
        return { id: `audit_${auditLogs.length}`, ...entry };
      },
      async listWithUsers(filters) {
        calls.auditList.push(filters);
        if (overrides.listAuditLogs) return overrides.listAuditLogs(filters);
        return [{ id: 'audit_1', user_id: 'uid_admin', action: 'LOGIN', usuario_nome: 'Admin' }];
      },
    },
    stats: {
      async getDashboardStats() {
        if (overrides.getDashboardStats) return overrides.getDashboardStats();
        return {
          totalConversas: 5,
          porStatus: [{ status: 'pendente', c: 2 }, { status: 'em_atendimento', c: 3 }],
          totalMensagens: 42,
          mensagensHoje: 12,
          atendentesAtivos: 2,
          totalUsuarios: 4,
        };
      },
    },
  };

  setAuthDepsForTest({ auth, db });
  return { auth, db, users, departments, quickReplies, auditLogs, calls };
}

function buildApp() {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/users', usersRouter);
  app.use('/api/departments', departmentsRouter);
  app.use('/api/roles', rolesRouter);
  app.use('/api/quick-replies', quickRepliesRouter);
  app.use('/api/audit', auditRouter);
  app.use('/api/dashboard', dashboardRouter);
  return app;
}

async function withServer(fn) {
  const app = buildApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function request(baseUrl, path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers.Cookie = `${COOKIE_NAME}=${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('POST /api/users creates user in Firebase Auth and Firestore and writes sanitized audit log', async () => {
  const env = createMockEnv();
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/users', {
      method: 'POST',
      token: 'uid_admin',
      body: {
        nome: 'Novo Atendente',
        email: 'NOVO@WPP.LOCAL',
        senha: 'super-secret-password',
        cargo_id: 'atendente',
        departamento_id: 'atendimento',
        ativo: true,
      },
    });

    assert.equal(res.status, 201);
    assert.equal(res.json.error, null);
    assert.equal(res.json.user.id, 'uid_new_1');
    assert.equal(res.json.user.email, 'novo@wpp.local');
    assert.equal(res.json.user.cargo_id, 'atendente');
    assert.equal(res.json.user.departamento_id, 'atendimento');
    assert.equal(res.json.user.ativo, true);

    assert.equal(env.calls.createUser.length, 1);
    assert.deepEqual(env.calls.createUser[0], {
      email: 'novo@wpp.local',
      password: 'super-secret-password',
      displayName: 'Novo Atendente',
      disabled: false,
    });

    assert.equal(env.calls.dbUserCreate.length, 1);
    assert.equal(env.calls.dbUserCreate[0].uid, 'uid_new_1');
    assert.equal(Object.hasOwn(env.calls.dbUserCreate[0].data, 'senha'), false);

    assert.equal(env.auditLogs.length, 1);
    assert.equal(env.auditLogs[0].action, 'CREATE_USER');
    assert.equal(String(env.auditLogs[0].details).includes('super-secret-password'), false);
    assert.equal(String(env.auditLogs[0].details).includes('senha'), false);
  });
});

test('POST /api/users rolls back Firebase Auth user via deleteUser when Firestore fails', async () => {
  const env = createMockEnv({
    dbUserCreate: async () => {
      throw new Error('Firestore unavailable');
    },
  });

  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/users', {
      method: 'POST',
      token: 'uid_admin',
      body: {
        nome: 'Falha Firestore',
        email: 'falha@wpp.local',
        senha: 'password123',
        cargo_id: 'atendente',
      },
    });

    assert.equal(res.status, 500);
    assert.equal(res.json.error, 'erro_interno');
    assert.deepEqual(env.calls.deleteUser, ['uid_new_1']);
  });
});

test('POST /api/users maps duplicate email and Firebase Auth errors properly', async () => {
  createMockEnv();
  await withServer(async (baseUrl) => {
    const dup = await request(baseUrl, '/api/users', {
      method: 'POST',
      token: 'uid_admin',
      body: { nome: 'Dup', email: 'agent@wpp.local', senha: 'password123', cargo_id: 'atendente' },
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error, 'email_em_uso');

    const missing = await request(baseUrl, '/api/users', {
      method: 'POST',
      token: 'uid_admin',
      body: { nome: 'Sem senha', email: 'x@wpp.local', cargo_id: 'atendente' },
    });
    assert.equal(missing.status, 400);
  });

  createMockEnv({
    createUser: async () => {
      const err = new Error('exists');
      err.code = 'auth/email-already-exists';
      throw err;
    },
  });
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/users', {
      method: 'POST',
      token: 'uid_admin',
      body: { nome: 'Dup Auth', email: 'dupauth@wpp.local', senha: 'password123', cargo_id: 'atendente' },
    });
    assert.equal(res.status, 409);
    assert.equal(res.json.error, 'email_em_uso');
  });

  createMockEnv({
    createUser: async () => {
      const err = new Error('weak');
      err.code = 'auth/weak-password';
      throw err;
    },
  });
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/users', {
      method: 'POST',
      token: 'uid_admin',
      body: { nome: 'Fraca', email: 'fraca@wpp.local', senha: '123', cargo_id: 'atendente' },
    });
    assert.equal(res.status, 400);
  });

  createMockEnv({
    createUser: async () => {
      const err = new Error('bad email');
      err.code = 'auth/invalid-email';
      throw err;
    },
  });
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/users', {
      method: 'POST',
      token: 'uid_admin',
      body: { nome: 'Email', email: 'invalido', senha: 'password123', cargo_id: 'atendente' },
    });
    assert.equal(res.status, 400);
  });
});

test('POST /api/users still returns 500 if rollback auth.deleteUser fails', async () => {
  const env = createMockEnv({
    dbUserCreate: async () => {
      throw new Error('Firestore write failed');
    },
    deleteUser: async () => {
      throw new Error('Rollback failed');
    },
  });

  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/users', {
      method: 'POST',
      token: 'uid_admin',
      body: {
        nome: 'Double Fail',
        email: 'df@wpp.local',
        senha: 'password123',
        cargo_id: 'atendente',
      },
    });
    assert.equal(res.status, 500);
    assert.deepEqual(env.calls.deleteUser, ['uid_new_1']);
  });
});

test('PUT /api/users/:id blocks privilege escalation for non-admin editing own profile and strips senha from audit logs', async () => {
  const env = createMockEnv();
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/users/uid_agent', {
      method: 'PUT',
      token: 'uid_agent',
      body: {
        nome: 'Atendente Atualizado',
        email: 'agent.novo@wpp.local',
        senha: 'MyPlaintextPassword123',
        cargo_id: 'admin',
        departamento_id: 'dept_vazio',
        ativo: false,
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.error, null);

    // Somente nome e email foram para o Firestore; cargo_id, departamento_id e ativo ignorados
    assert.equal(env.calls.dbUserUpdate.length, 1);
    assert.equal(env.calls.dbUserUpdate[0].id, 'uid_agent');
    assert.deepEqual(env.calls.dbUserUpdate[0].fields, {
      nome: 'Atendente Atualizado',
      email: 'agent.novo@wpp.local',
    });

    // Firebase Auth recebeu displayName, email e password (mas NÃO disabled)
    assert.equal(env.calls.updateUser.length, 1);
    assert.deepEqual(env.calls.updateUser[0], {
      uid: 'uid_agent',
      payload: {
        displayName: 'Atendente Atualizado',
        email: 'agent.novo@wpp.local',
        password: 'MyPlaintextPassword123',
      },
    });
    assert.equal(env.calls.revokeRefreshTokens.length, 0);

    // Auditoria NUNCA contém senha
    assert.equal(env.auditLogs.length, 1);
    const detailsStr = String(env.auditLogs[0].details || '');
    assert.equal(detailsStr.includes('MyPlaintextPassword123'), false);
    assert.equal(detailsStr.includes('senha'), false);
    assert.equal(detailsStr.includes('cargo_id'), false);
    assert.equal(detailsStr.includes('ativo'), false);
  });
});

test('PUT /api/users/:id admin setting ativo: false disables Firebase Auth user, revokes tokens, and strips senha from audit', async () => {
  const env = createMockEnv();
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/users/123abc', {
      method: 'PUT',
      token: 'uid_admin',
      body: {
        ativo: false,
        senha: 'AnotherSecretPassword!',
        cargo_id: 'supervisor',
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.error, null);

    // ID string preservado (não truncado para "123" via parseInt)
    assert.equal(env.calls.updateUser.length, 1);
    assert.deepEqual(env.calls.updateUser[0], {
      uid: '123abc',
      payload: {
        password: 'AnotherSecretPassword!',
        disabled: true,
      },
    });
    assert.deepEqual(env.calls.revokeRefreshTokens, ['123abc']);

    assert.equal(env.calls.dbUserUpdate.length, 1);
    assert.equal(env.calls.dbUserUpdate[0].id, '123abc');
    assert.deepEqual(env.calls.dbUserUpdate[0].fields, {
      cargo_id: 'supervisor',
      ativo: false,
    });

    assert.equal(env.auditLogs.length, 1);
    assert.equal(String(env.auditLogs[0].details || '').includes('AnotherSecretPassword!'), false);
    assert.equal(String(env.auditLogs[0].details || '').includes('senha'), false);
  });
});

test('PUT /api/users/:id ignores forbidden-only payload for non-admin without mutating DB or Auth', async () => {
  const env = createMockEnv();
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/users/uid_agent', {
      method: 'PUT',
      token: 'uid_agent',
      body: { cargo_id: 'admin', departamento_id: 'dept_vazio', ativo: false },
    });
    assert.equal(res.status, 200);
    assert.equal(env.calls.updateUser.length, 0);
    assert.equal(env.calls.dbUserUpdate.length, 0);
  });
});

test('PUT /api/users/:id enforces ownership, duplicate email, and missing user', async () => {
  createMockEnv();
  await withServer(async (baseUrl) => {
    const forbidden = await request(baseUrl, '/api/users/uid_sup', {
      method: 'PUT',
      token: 'uid_agent',
      body: { nome: 'Tentativa' },
    });
    assert.equal(forbidden.status, 403);

    const dup = await request(baseUrl, '/api/users/uid_agent', {
      method: 'PUT',
      token: 'uid_admin',
      body: { email: 'sup@wpp.local' },
    });
    assert.equal(dup.status, 409);

    const missing = await request(baseUrl, '/api/users/uid_inexistente', {
      method: 'PUT',
      token: 'uid_admin',
      body: { nome: 'Fantasma' },
    });
    assert.equal(missing.status, 404);
  });
});

test('PUT /api/users/:id allows user with users.edit permission to change cargo_id, departamento_id, and ativo', async () => {
  const rolePermissions = new Map([
    ['admin', ['users.view', 'users.create', 'users.edit', 'users.delete']],
    ['supervisor', ['users.view', 'users.edit']],
    ['atendente', ['users.view']],
  ]);
  const env = createMockEnv({ rolePermissions });
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/users/uid_agent', {
      method: 'PUT',
      token: 'uid_sup',
      body: { cargo_id: 'supervisor', departamento_id: 'dept_vazio', ativo: true },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(env.calls.dbUserUpdate[0].fields, {
      cargo_id: 'supervisor',
      departamento_id: 'dept_vazio',
      ativo: true,
    });
    assert.deepEqual(env.calls.updateUser[0], {
      uid: 'uid_agent',
      payload: { disabled: false },
    });
  });
});

test('GET /api/users and GET /api/users/:id preserve string IDs and relations', async () => {
  createMockEnv();
  await withServer(async (baseUrl) => {
    const listRes = await request(baseUrl, '/api/users', { token: 'uid_sup' });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.error, null);
    assert.ok(Array.isArray(listRes.json.users));

    const oneRes = await request(baseUrl, '/api/users/123abc', { token: 'uid_sup' });
    assert.equal(oneRes.status, 200);
    assert.equal(oneRes.json.user.id, '123abc');

    const missRes = await request(baseUrl, '/api/users/nao_existe', { token: 'uid_sup' });
    assert.equal(missRes.status, 404);
  });
});

test('DELETE /api/users/:id prevents self-deactivation and disables target in Auth and Firestore', async () => {
  const env = createMockEnv();
  await withServer(async (baseUrl) => {
    const selfRes = await request(baseUrl, '/api/users/uid_admin', {
      method: 'DELETE',
      token: 'uid_admin',
    });
    assert.equal(selfRes.status, 400);
    assert.equal(selfRes.json.error, 'nao_pode_autodesativar');

    const missingRes = await request(baseUrl, '/api/users/uid_missing', {
      method: 'DELETE',
      token: 'uid_admin',
    });
    assert.equal(missingRes.status, 404);

    const okRes = await request(baseUrl, '/api/users/123abc', {
      method: 'DELETE',
      token: 'uid_admin',
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.error, null);
    assert.deepEqual(env.calls.updateUser, [{ uid: '123abc', payload: { disabled: true } }]);
    assert.deepEqual(env.calls.revokeRefreshTokens, ['123abc']);
    assert.deepEqual(env.calls.dbUserUpdate, [{ id: '123abc', fields: { ativo: false } }]);
    assert.equal(env.auditLogs.at(-1).action, 'DELETE_USER');
    assert.equal(env.auditLogs.at(-1).entity_id, '123abc');
  });
});

test('departments CRUD uses string IDs and blocks delete when countUsers > 0', async () => {
  const env = createMockEnv();
  await withServer(async (baseUrl) => {
    const listRes = await request(baseUrl, '/api/departments', { token: 'uid_agent' });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.error, null);
    assert.equal(listRes.json.departments.length, 2);

    const badCreate = await request(baseUrl, '/api/departments', {
      method: 'POST',
      token: 'uid_admin',
      body: { nome: '   ' },
    });
    assert.equal(badCreate.status, 400);

    const createRes = await request(baseUrl, '/api/departments', {
      method: 'POST',
      token: 'uid_admin',
      body: { nome: 'Vendas', descricao: 'Equipe comercial' },
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.json.department.id, 'dept_created_1');

    const updRes = await request(baseUrl, '/api/departments/dept_created_1', {
      method: 'PUT',
      token: 'uid_admin',
      body: { nome: 'Comercial', descricao: 'Atualizado' },
    });
    assert.equal(updRes.status, 200);
    assert.equal(env.calls.deptUpdate[0].id, 'dept_created_1');

    const updMiss = await request(baseUrl, '/api/departments/dept_missing', {
      method: 'PUT',
      token: 'uid_admin',
      body: { nome: 'X' },
    });
    assert.equal(updMiss.status, 404);

    // Bloqueia exclusão quando countUsers > 0
    const blocked = await request(baseUrl, '/api/departments/atendimento', {
      method: 'DELETE',
      token: 'uid_admin',
    });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.json.error, 'departamento_em_uso');
    assert.deepEqual(env.calls.deptRemove, []);

    // Exclui quando vazio usando ID string
    const deleted = await request(baseUrl, '/api/departments/dept_vazio', {
      method: 'DELETE',
      token: 'uid_admin',
    });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.error, null);
    assert.deepEqual(env.calls.deptRemove, ['dept_vazio']);

    const delMiss = await request(baseUrl, '/api/departments/dept_missing', {
      method: 'DELETE',
      token: 'uid_admin',
    });
    assert.equal(delMiss.status, 404);
  });
});

test('roles route lists roles asynchronously with RBAC metadata and handles DB failure', async () => {
  createMockEnv();
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/roles', { token: 'uid_agent' });
    assert.equal(res.status, 200);
    assert.equal(res.json.error, null);
    assert.equal(res.json.roles.length, 3);
    assert.deepEqual(
      Object.keys(res.json.roles[0]).sort(),
      ['descricao', 'id', 'is_system', 'nivel', 'nome', 'permissions', 'permissions_count'],
    );
  });

  createMockEnv({
    listRoles: async () => {
      throw new Error('DB down');
    },
  });
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/roles', { token: 'uid_agent' });
    assert.equal(res.status, 500);
    assert.equal(res.json.error, 'erro_interno');
  });
});

test('quick-replies CRUD uses string IDs and checks ownership cleanly', async () => {
  const env = createMockEnv();
  await withServer(async (baseUrl) => {
    const listRes = await request(baseUrl, '/api/quick-replies', { token: 'uid_agent' });
    assert.equal(listRes.status, 200);
    assert.deepEqual(env.calls.qrList, [{ userId: 'uid_agent', departamentoId: 'atendimento' }]);

    const badCreate = await request(baseUrl, '/api/quick-replies', {
      method: 'POST',
      token: 'uid_agent',
      body: { nome: 'Só nome' },
    });
    assert.equal(badCreate.status, 400);

    const createRes = await request(baseUrl, '/api/quick-replies', {
      method: 'POST',
      token: 'uid_agent',
      body: { nome: 'Saudação', texto: 'Bom dia!', departamento_id: 'atendimento' },
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.json.quickReply.id, 'qr_created_1');

    // Não-admin não edita nem exclui resposta de outro usuário ou compartilhada
    const updOther = await request(baseUrl, '/api/quick-replies/qr_other', {
      method: 'PUT',
      token: 'uid_agent',
      body: { nome: 'Hack' },
    });
    assert.equal(updOther.status, 403);

    const delShared = await request(baseUrl, '/api/quick-replies/qr_shared', {
      method: 'DELETE',
      token: 'uid_agent',
    });
    assert.equal(delShared.status, 403);

    // Dono edita e exclui própria resposta com ID string
    const updOwn = await request(baseUrl, '/api/quick-replies/qr_own', {
      method: 'PUT',
      token: 'uid_agent',
      body: { texto: 'Olá atualizado!' },
    });
    assert.equal(updOwn.status, 200);
    assert.equal(env.calls.qrUpdate[0].id, 'qr_own');

    const delOwn = await request(baseUrl, '/api/quick-replies/qr_own', {
      method: 'DELETE',
      token: 'uid_agent',
    });
    assert.equal(delOwn.status, 200);
    assert.deepEqual(env.calls.qrRemove, ['qr_own']);

    // Admin pode editar e excluir resposta de outro usuário
    const adminUpd = await request(baseUrl, '/api/quick-replies/qr_other', {
      method: 'PUT',
      token: 'uid_admin',
      body: { texto: 'Editado pelo admin' },
    });
    assert.equal(adminUpd.status, 200);

    const adminDel = await request(baseUrl, '/api/quick-replies/qr_other', {
      method: 'DELETE',
      token: 'uid_admin',
    });
    assert.equal(adminDel.status, 200);

    const missing = await request(baseUrl, '/api/quick-replies/qr_missing', {
      method: 'DELETE',
      token: 'uid_admin',
    });
    assert.equal(missing.status, 404);
  });
});

test('audit route passes usuario and action filters to db.auditLogs.listWithUsers', async () => {
  const env = createMockEnv();
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/audit?usuario=uid_admin&action=LOGIN', {
      token: 'uid_sup',
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.error, null);
    assert.deepEqual(env.calls.auditList, [{ usuario: 'uid_admin', action: 'LOGIN' }]);
    assert.equal(res.json.logs.length, 1);
  });

  createMockEnv({
    listAuditLogs: async () => {
      throw new Error('Secret stack failure');
    },
  });
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/audit', { token: 'uid_admin' });
    assert.equal(res.status, 500);
    assert.equal(res.json.error, 'erro_interno');
    assert.equal(JSON.stringify(res.json).includes('Secret stack'), false);
  });
});

test('dashboard route awaits db.stats.getDashboardStats and merges whatsapp status', async () => {
  createMockEnv();
  dashboardRouter.setDepsForTest({
    getWaStatus: () => ({ status: 'connected', connected: true, phone: '5511999999999' }),
  });

  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/dashboard/stats', { token: 'uid_sup' });
    assert.equal(res.status, 200);
    assert.equal(res.json.error, null);
    assert.deepEqual(res.json.stats, {
      totalConversas: 5,
      porStatus: [{ status: 'pendente', c: 2 }, { status: 'em_atendimento', c: 3 }],
      totalMensagens: 42,
      mensagensHoje: 12,
      atendentesAtivos: 2,
      totalUsuarios: 4,
      whatsapp: { status: 'connected', connected: true, phone: '5511999999999' },
    });
  });

  createMockEnv({
    getDashboardStats: async () => {
      throw new Error('Stats failure');
    },
  });
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/dashboard/stats', { token: 'uid_admin' });
    assert.equal(res.status, 500);
    assert.equal(res.json.error, 'erro_interno');
  });
});

test('PUT /api/users/:id blocks admin self-deactivation with 400 nao_pode_autodesativar', async () => {
  const env = createMockEnv();
  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/users/uid_admin', {
      method: 'PUT',
      token: 'uid_admin',
      body: { ativo: false },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'nao_pode_autodesativar');
    assert.equal(env.calls.updateUser.length, 0);
    assert.equal(env.calls.revokeRefreshTokens.length, 0);
    assert.equal(env.calls.dbUserUpdate.length, 0);
  });
});

test('PUT /api/users/:id returns reauthRequired accurately for self vs other', async () => {
  createMockEnv();
  await withServer(async (baseUrl) => {
    const selfNameOnly = await request(baseUrl, '/api/users/uid_agent', {
      method: 'PUT',
      token: 'uid_agent',
      body: { nome: 'Só Nome', email: 'agent@wpp.local' },
    });
    assert.equal(selfNameOnly.status, 200);
    assert.equal(selfNameOnly.json.reauthRequired, false);

    const selfPass = await request(baseUrl, '/api/users/uid_agent', {
      method: 'PUT',
      token: 'uid_agent',
      body: { senha: 'new-password-123' },
    });
    assert.equal(selfPass.status, 200);
    assert.equal(selfPass.json.reauthRequired, true);

    const selfEmail = await request(baseUrl, '/api/users/uid_agent', {
      method: 'PUT',
      token: 'uid_agent',
      body: { email: 'agent.changed@wpp.local' },
    });
    assert.equal(selfEmail.status, 200);
    assert.equal(selfEmail.json.reauthRequired, true);

    const otherByAdmin = await request(baseUrl, '/api/users/123abc', {
      method: 'PUT',
      token: 'uid_admin',
      body: { email: 'alfa.changed@wpp.local', senha: 'new-password-456' },
    });
    assert.equal(otherByAdmin.status, 200);
    assert.equal(otherByAdmin.json.reauthRequired, false);
  });
});

test('PUT and DELETE /api/users/:id update Firestore before best-effort revokeRefreshTokens and tolerate revoke errors', async () => {
  const order = [];
  createMockEnv({
    dbUserUpdate: async (id, fields) => {
      order.push(`db:${id}:${fields.ativo}`);
      return { id, ...fields };
    },
    revokeRefreshTokens: async (id) => {
      order.push(`revoke:${id}`);
      throw new Error('transient revoke failure');
    },
  });

  await withServer(async (baseUrl) => {
    const putRes = await request(baseUrl, '/api/users/123abc', {
      method: 'PUT',
      token: 'uid_admin',
      body: { ativo: false },
    });
    assert.equal(putRes.status, 200);
    assert.deepEqual(order, ['db:123abc:false', 'revoke:123abc']);

    order.length = 0;
    const delRes = await request(baseUrl, '/api/users/uid_agent', {
      method: 'DELETE',
      token: 'uid_admin',
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(order, ['db:uid_agent:false', 'revoke:uid_agent']);
  });
});

test('PUT /api/users/:id compensates Firebase Auth when Firestore update fails', async () => {
  const env = createMockEnv({
    dbUserUpdate: async () => {
      throw new Error('Firestore down');
    },
  });

  await withServer(async (baseUrl) => {
    const res = await request(baseUrl, '/api/users/123abc', {
      method: 'PUT',
      token: 'uid_admin',
      body: {
        nome: 'Novo Nome',
        email: 'novo.alfa@wpp.local',
        ativo: false,
      },
    });
    assert.equal(res.status, 500);
    assert.equal(res.json.error, 'erro_interno');
    assert.equal(env.calls.updateUser.length, 2);
    assert.deepEqual(env.calls.updateUser[0], {
      uid: '123abc',
      payload: {
        displayName: 'Novo Nome',
        email: 'novo.alfa@wpp.local',
        disabled: true,
      },
    });
    assert.deepEqual(env.calls.updateUser[1], {
      uid: '123abc',
      payload: {
        email: 'alfa@wpp.local',
        displayName: 'Agente Alfanumerico',
        disabled: false,
      },
    });
    assert.equal(env.calls.revokeRefreshTokens.length, 0);
  });
});
