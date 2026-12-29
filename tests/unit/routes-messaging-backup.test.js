'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');
const JSZip = require('jszip');

const { setAuthDepsForTest, COOKIE_NAME } = require('../../src/middleware/auth');
const conversationsRouter = require('../../src/routes/conversations');
const messagesRouter = require('../../src/routes/messages');
const contactsRouter = require('../../src/routes/contacts');
const uploadsRouter = require('../../src/routes/uploads');
const backupRouter = require('../../src/routes/backup');
const wa = require('../../src/wa');
const serverModule = require('../../src/server');

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setAuthDepsForTest(null);
  global.__io = undefined;
  wa.setIo(null);
  if (typeof wa.setDbForTest === 'function') {
    wa.setDbForTest(null);
  }
  if (typeof backupRouter.setPathsForTest === 'function') {
    backupRouter.setPathsForTest(null);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) { /* ignora */ }
  }
});

function createIoRecorder() {
  const globalEmits = [];
  const roomEmits = [];
  const io = {
    emit(event, payload) {
      globalEmits.push({ event, payload });
    },
    to(room) {
      return {
        emit(event, payload) {
          roomEmits.push({ room, event, payload });
        },
      };
    },
  };
  return { io, globalEmits, roomEmits };
}

function createUsers() {
  return new Map([
    [
      'user_Admin-1',
      {
        id: 'user_Admin-1',
        uid: 'user_Admin-1',
        nome: 'Admin JC',
        email: 'admin@wpp.local',
        cargo_id: 'admin',
        departamento_id: 'dept_main',
        ativo: true,
        cargo_nome: 'Administrador',
        cargo_nivel: 3,
      },
    ],
    [
      'user_Sup-2',
      {
        id: 'user_Sup-2',
        uid: 'user_Sup-2',
        nome: 'Supervisor',
        email: 'sup@wpp.local',
        cargo_id: 'supervisor',
        departamento_id: 'dept_A-1',
        ativo: true,
        cargo_nome: 'Supervisor',
        cargo_nivel: 2,
      },
    ],
    [
      'user_X1',
      {
        id: 'user_X1',
        uid: 'user_X1',
        nome: 'Agente X1',
        email: 'x1@wpp.local',
        cargo_id: 'atendente',
        departamento_id: 'dept_A-1',
        ativo: true,
        cargo_nome: 'Atendente',
        cargo_nivel: 1,
      },
    ],
    [
      'user_Y2',
      {
        id: 'user_Y2',
        uid: 'user_Y2',
        nome: 'Agente Y2',
        email: 'y2@wpp.local',
        cargo_id: 'atendente_sem_transfer',
        departamento_id: 'dept_B-2',
        ativo: true,
        cargo_nome: 'Atendente Restrito',
        cargo_nivel: 1,
      },
    ],
  ]);
}

function createMockEnv(overrides = {}) {
  const users = overrides.users || createUsers();
  const rolePermissions = overrides.rolePermissions || new Map([
    ['admin', ['conversations.view', 'conversations.assign', 'conversations.transfer', 'conversations.close', 'messages.view', 'messages.send', 'contacts.view', 'contacts.edit', 'contacts.import', 'backup.manage']],
    ['supervisor', ['conversations.view', 'conversations.assign', 'conversations.transfer', 'conversations.close', 'messages.view', 'messages.send', 'contacts.view', 'contacts.edit']],
    ['atendente', ['conversations.view', 'conversations.assign', 'conversations.close', 'messages.view', 'messages.send', 'contacts.view']],
    ['atendente_sem_transfer', ['conversations.view', 'conversations.assign', 'messages.view', 'messages.send', 'contacts.view']],
  ]);
  const contacts = overrides.contacts || new Map([
    ['cont_9z', { id: 'cont_9z', wa_id: '5511999990001', nome: 'Maria', telefone: '5511999990001', departamento_id: 'dept_A-1' }],
  ]);
  const conversations = overrides.conversations || new Map([
    [
      'conv_Abc-9',
      {
        id: 'conv_Abc-9',
        contact_id: 'cont_9z',
        departamento_id: 'dept_A-1',
        assigned_user_id: null,
        status: 'pendente',
        ultimo_atendimento_em: 1700000000000,
        criado_em: 1699999990000,
        fechado_em: null,
      },
    ],
    [
      'conv_Other-2',
      {
        id: 'conv_Other-2',
        contact_id: 'cont_9z',
        departamento_id: 'dept_B-2',
        assigned_user_id: 'user_Y2',
        status: 'em_atendimento',
        ultimo_atendimento_em: 1700000001000,
        criado_em: 1699999991000,
        fechado_em: null,
      },
    ],
  ]);
  const messages = overrides.messages || new Map([
    [
      'msg_1a',
      {
        id: 'msg_1a',
        conversation_id: 'conv_Abc-9',
        wa_message_id: 'wa_msg_001',
        direction: 'incoming',
        user_id: null,
        content: 'Olá!',
        type: 'text',
        media_path: null,
        status: 'recebido',
        wa_timestamp: 1700000000000,
        criado_em: 1700000000000,
      },
    ],
  ]);
  const history = [];
  const auditLogs = [];
  const calls = {
    assignTransactional: [],
    contactCreate: [],
    contactUpdate: [],
    convCreate: [],
    convUpdate: [],
    msgCreate: [],
    msgUpdate: [],
    getDefaultDeptId: 0,
    exportSnapshot: 0,
    restoreSnapshot: [],
    authUpdateUser: [],
  };

  let seq = 1;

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
    async updateUser(uid, payload) {
      calls.authUpdateUser.push({ uid, payload });
      if (overrides.authUpdateUser) return overrides.authUpdateUser(uid, payload);
      return { uid, ...payload };
    },
  };

  const db = {
    departments: {
      async getDefaultId() {
        calls.getDefaultDeptId += 1;
        return overrides.defaultDeptId || 'dept_padrao_xyz';
      },
    },
    roles: {
      async getPermissions(roleId) {
        return rolePermissions.get(String(roleId)) || [];
      },
    },
    users: {
      async getById(id) {
        return users.get(String(id)) || null;
      },
      async getByIdWithRelations(id) {
        return users.get(String(id)) || null;
      },
    },
    contacts: {
      async listWithDepartments() {
        return Array.from(contacts.values());
      },
      async getById(id) {
        return contacts.get(String(id)) || null;
      },
      async getByWaId(waId) {
        for (const c of contacts.values()) {
          if (String(c.wa_id) === String(waId)) return c;
        }
        return null;
      },
      async create(data) {
        calls.contactCreate.push(data);
        const id = `cont_new_${seq++}`;
        const saved = { id, ...data };
        contacts.set(id, saved);
        return saved;
      },
      async update(id, fields) {
        calls.contactUpdate.push({ id, fields });
        const existing = contacts.get(String(id));
        if (!existing) return null;
        const updated = { ...existing, ...fields };
        contacts.set(String(id), updated);
        return updated;
      },
    },
    conversations: {
      async listWithRelations({ status, departamento } = {}) {
        return Array.from(conversations.values()).filter((c) => {
          if (status && c.status !== status) return false;
          if (departamento && String(c.departamento_id) !== String(departamento)) return false;
          return true;
        });
      },
      async getById(id) {
        return conversations.get(String(id)) || null;
      },
      async getByIdWithRelations(id) {
        const c = conversations.get(String(id));
        if (!c) return null;
        const contact = contacts.get(String(c.contact_id)) || null;
        return {
          ...c,
          wa_id: contact ? contact.wa_id : null,
          contato_nome: contact ? contact.nome : null,
        };
      },
      async findOpenByContactId(contactId) {
        for (const c of conversations.values()) {
          if (String(c.contact_id) === String(contactId) && c.status !== 'resolvida') return c;
        }
        return null;
      },
      async findLatestByContactId(contactId) {
        const list = Array.from(conversations.values())
          .filter((c) => String(c.contact_id) === String(contactId))
          .sort((a, b) => Number(b.criado_em || 0) - Number(a.criado_em || 0));
        return list[0] || null;
      },
      async create(data) {
        calls.convCreate.push(data);
        const id = `conv_new_${seq++}`;
        const saved = { id, ...data };
        conversations.set(id, saved);
        return saved;
      },
      async update(id, fields) {
        calls.convUpdate.push({ id, fields });
        const existing = conversations.get(String(id));
        if (!existing) return null;
        const updated = { ...existing, ...fields };
        conversations.set(String(id), updated);
        return updated;
      },
      async assignTransactional(id, assignedUserId, action) {
        calls.assignTransactional.push({ id, assignedUserId, action });
        const existing = conversations.get(String(id));
        if (!existing) return null;
        const updated = {
          ...existing,
          assigned_user_id: assignedUserId,
          status: 'em_atendimento',
          ultimo_atendimento_em: Date.now(),
        };
        conversations.set(String(id), updated);
        history.push({ id: `hist_${history.length + 1}`, conversation_id: String(id), user_id: assignedUserId, action, criado_em: Date.now() });
        return updated;
      },
      async getHistoryWithUsers(conversationId) {
        return history.filter((h) => String(h.conversation_id) === String(conversationId));
      },
    },
    messages: {
      async listByConversationWithUsers(conversationId) {
        return Array.from(messages.values())
          .filter((m) => String(m.conversation_id) === String(conversationId))
          .map((m) => ({ ...m, usuario_nome: m.user_id ? (users.get(String(m.user_id))?.nome || null) : null }));
      },
      async getById(id) {
        return messages.get(String(id)) || null;
      },
      async getByIdWithUser(id) {
        const m = messages.get(String(id));
        if (!m) return null;
        return { ...m, usuario_nome: m.user_id ? (users.get(String(m.user_id))?.nome || null) : null };
      },
      async getByWaMessageId(waMessageId) {
        for (const m of messages.values()) {
          if (String(m.wa_message_id) === String(waMessageId)) return m;
        }
        return null;
      },
      async create(data) {
        calls.msgCreate.push(data);
        const id = `msg_new_${seq++}`;
        const saved = { id, ...data };
        messages.set(id, saved);
        return saved;
      },
      async update(id, fields) {
        calls.msgUpdate.push({ id, fields });
        const existing = messages.get(String(id));
        if (!existing) return null;
        const updated = { ...existing, ...fields };
        messages.set(String(id), updated);
        return updated;
      },
    },
    auditLogs: {
      async create(entry) {
        auditLogs.push(entry);
        return { id: `audit_${auditLogs.length}`, ...entry };
      },
    },
    backup: {
      async exportSnapshot() {
        calls.exportSnapshot += 1;
        return overrides.snapshot || {
          version: 1,
          exportedAt: '2026-12-24T00:00:00.000Z',
          collections: {
            roles: [{ id: 'admin', data: { nome: 'Administrador', nivel: 3, permissions: ['backup.manage'] } }],
            permissions: [],
            departments: [{ id: 'dept_padrao_xyz', data: { nome: 'Atendimento' } }],
            users: [
              { id: 'user_Admin-1', data: { nome: 'Admin JC', email: 'admin@wpp.local', cargo_id: 'admin', ativo: true } },
              { id: 'user_X1', data: { nome: 'Agente X1', email: 'x1@wpp.local', cargo_id: 'atendente', ativo: false } },
            ],
            contacts: [],
            conversations: [],
            messages: [],
            quick_replies: [],
            audit_logs: [],
            conversation_assignment_history: [],
          },
        };
      },
      async restoreSnapshot(snapshot, options) {
        calls.restoreSnapshot.push({ snapshot, options });
        return { restored: 4, deleted: 0, batches: 1, preservedUser: false };
      },
    },
  };

  setAuthDepsForTest({ auth, db });
  return { auth, db, users, contacts, conversations, messages, history, auditLogs, calls };
}

function buildApp() {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/conversations', conversationsRouter);
  app.use('/api/messages', messagesRouter);
  app.use('/api/contacts', contactsRouter);
  app.use('/api/uploads', uploadsRouter);
  app.use('/api/backup', backupRouter);
  return app;
}

async function withServer(app, fn) {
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

async function request(baseUrl, urlPath, { method = 'GET', token, body, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Cookie = `${COOKIE_NAME}=${token}`;
  let payload = body;
  if (body !== undefined && !(body instanceof FormData) && typeof body !== 'string') {
    reqHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers: reqHeaders, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (e) { /* non-json */ }
  return { status: res.status, json, text };
}

test('conversations assign/transfer/close/reopen preserve alphanumeric IDs and emit string conversationId', async () => {
  const env = createMockEnv();
  const { io, globalEmits, roomEmits } = createIoRecorder();
  global.__io = io;

  await withServer(buildApp(), async (baseUrl) => {
    const listRes = await request(baseUrl, '/api/conversations', { token: 'user_X1' });
    assert.equal(listRes.status, 200);
    assert.deepEqual(listRes.json.conversations.map((c) => c.id), ['conv_Abc-9']);

    const assignRes = await request(baseUrl, '/api/conversations/conv_Abc-9/assign', {
      method: 'POST',
      token: 'user_X1',
      body: {},
    });
    assert.equal(assignRes.status, 200);
    assert.equal(assignRes.json.error, null);
    assert.equal(assignRes.json.conversation.id, 'conv_Abc-9');
    assert.equal(assignRes.json.conversation.assigned_user_id, 'user_X1');
    assert.deepEqual(env.calls.assignTransactional[0], {
      id: 'conv_Abc-9',
      assignedUserId: 'user_X1',
      action: 'assumir',
    });

    assert.equal(globalEmits[0].event, 'conversation:assigned');
    assert.deepEqual(globalEmits[0].payload, {
      conversationId: 'conv_Abc-9',
      assigned_user_id: 'user_X1',
      status: 'em_atendimento',
    });
    assert.equal(roomEmits[0].room, 'conv_Abc-9');
    assert.equal(roomEmits[0].payload.conversationId, 'conv_Abc-9');
    assert.equal(env.auditLogs[0].entity_id, 'conv_Abc-9');

    // Agente sem conversations.transfer não pode atribuir para outro atendente
    const deniedTransfer = await request(baseUrl, '/api/conversations/conv_Abc-9/assign', {
      method: 'POST',
      token: 'user_X1',
      body: { assigned_user_id: 'user_Sup-2' },
    });
    assert.equal(deniedTransfer.status, 403);

    // Supervisor transfere usando IDs string
    const transferRes = await request(baseUrl, '/api/conversations/conv_Abc-9/transfer', {
      method: 'POST',
      token: 'user_Sup-2',
      body: { assigned_user_id: 'user_Y2' },
    });
    assert.equal(transferRes.status, 200);
    assert.equal(transferRes.json.conversation.assigned_user_id, 'user_Y2');
    assert.equal(env.calls.assignTransactional[1].action, 'transferir');

    // Close e Reopen preservam string ID
    const closeRes = await request(baseUrl, '/api/conversations/conv_Abc-9/close', {
      method: 'POST',
      token: 'user_Sup-2',
    });
    assert.equal(closeRes.status, 200);
    assert.equal(roomEmits.at(-1).room, 'conv_Abc-9');
    assert.deepEqual(roomEmits.at(-1).payload, { conversationId: 'conv_Abc-9', status: 'resolvida' });

    const reopenRes = await request(baseUrl, '/api/conversations/conv_Abc-9/reopen', {
      method: 'POST',
      token: 'user_Sup-2',
    });
    assert.equal(reopenRes.status, 200);
    assert.deepEqual(roomEmits.at(-1).payload, { conversationId: 'conv_Abc-9', status: 'pendente' });
    assert.equal(env.auditLogs.at(-1).action, 'REOPEN_CONVERSATION');
    assert.equal(env.auditLogs.at(-1).entity_id, 'conv_Abc-9');

    // Reopen bloqueado fora do escopo (cross-department)
    const deniedReopen = await request(baseUrl, '/api/conversations/conv_Other-2/reopen', {
      method: 'POST',
      token: 'user_X1',
    });
    assert.equal(deniedReopen.status, 403);
    assert.equal(deniedReopen.json.error, 'sem_permissao');

    // History usa string ID
    const histRes = await request(baseUrl, '/api/conversations/conv_Abc-9/history', { token: 'user_Sup-2' });
    assert.equal(histRes.status, 200);
    assert.equal(histRes.json.history.length, 2);

    // Cross-department access blocked
    const forbiddenGet = await request(baseUrl, '/api/conversations/conv_Other-2', { token: 'user_X1' });
    assert.equal(forbiddenGet.status, 403);
  });
});

test('messages GET and POST work with alphanumeric conversationId and never emit NaN', async () => {
  const env = createMockEnv();
  const { io, roomEmits } = createIoRecorder();
  global.__io = io;

  await withServer(buildApp(), async (baseUrl) => {
    const getRes = await request(baseUrl, '/api/messages?conversationId=conv_Abc-9', { token: 'user_X1' });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.error, null);
    assert.equal(getRes.json.messages.length, 1);
    assert.equal(getRes.json.messages[0].id, 'msg_1a');

    const crossRes = await request(baseUrl, '/api/messages?conversationId=conv_Other-2', { token: 'user_X1' });
    assert.equal(crossRes.status, 403);

    const postRes = await request(baseUrl, '/api/messages', {
      method: 'POST',
      token: 'user_Sup-2',
      body: { conversationId: 'conv_Abc-9', content: 'Oi cliente!' },
    });
    assert.equal(postRes.status, 201);
    assert.equal(postRes.json.error, null);
    assert.equal(postRes.json.message.conversation_id, 'conv_Abc-9');
    assert.equal(postRes.json.message.status, 'erro'); // wa desconectado no teste
    assert.equal(env.calls.msgCreate[0].conversation_id, 'conv_Abc-9');
    assert.equal(env.calls.convUpdate[0].id, 'conv_Abc-9');

    assert.equal(roomEmits.length, 1);
    assert.equal(roomEmits[0].room, 'conv_Abc-9');
    assert.equal(roomEmits[0].event, 'message:sent');
    assert.equal(roomEmits[0].payload.conversationId, 'conv_Abc-9');
    assert.equal(typeof roomEmits[0].payload.conversationId, 'string');
  });
});

test('contacts PUT preserves string ID and POST /import uses db.departments.getDefaultId()', async () => {
  const env = createMockEnv({ defaultDeptId: 'dept_padrao_xyz' });

  await withServer(buildApp(), async (baseUrl) => {
    const putRes = await request(baseUrl, '/api/contacts/cont_9z', {
      method: 'PUT',
      token: 'user_Sup-2',
      body: { nome: 'Maria Silva', telefone: '5511999990001', departamento_id: 'dept_A-1' },
    });
    assert.equal(putRes.status, 200);
    assert.equal(env.calls.contactUpdate[0].id, 'cont_9z');

    const form = new FormData();
    const txt = '24/12/2026, 10:15 - Joao Teste: Olá bom dia\n24/12/2026, 10:16 - Você: Tudo certo?\n';
    form.append('arquivo', new Blob([txt], { type: 'text/plain' }), 'conversa.txt');

    const impRes = await request(baseUrl, '/api/contacts/import', {
      method: 'POST',
      token: 'user_Admin-1',
      body: form,
    });
    assert.equal(impRes.status, 200);
    assert.equal(impRes.json.importadas, 2);
    assert.ok(env.calls.getDefaultDeptId >= 1);
    assert.equal(env.calls.contactCreate.length, 1);
    assert.equal(env.calls.contactCreate[0].nome, 'Joao Teste');
    assert.equal(env.calls.convCreate.length, 1);
    assert.equal(env.calls.convCreate[0].departamento_id, 'dept_padrao_xyz');
    assert.notEqual(env.calls.convCreate[0].departamento_id, 1);
    assert.equal(env.calls.msgCreate.length, 2);
    assert.equal(env.calls.msgCreate[0].conversation_id, env.calls.msgCreate[1].conversation_id);
    assert.equal(env.calls.msgCreate[0].direction, 'incoming');
    assert.equal(env.calls.msgCreate[1].direction, 'outgoing');
  });
});

test('POST /api/backup creates zip with firestore-backup.json and no password hashes', async () => {
  const env = createMockEnv();
  const dataDir = makeTempDir('wpp-backup-data-');
  const backupDir = path.join(dataDir, 'backups');
  const uploadsDir = path.join(dataDir, 'uploads');
  const sessionDir = path.join(dataDir, 'wpa-session');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(uploadsDir, 'anexo.txt'), 'conteudo-anexo');
  fs.writeFileSync(path.join(sessionDir, 'creds.json'), '{"ok":true}');

  backupRouter.setPathsForTest({ dataDir, backupDir });

  await withServer(buildApp(), async (baseUrl) => {
    const res = await request(baseUrl, '/api/backup', {
      method: 'POST',
      token: 'user_Admin-1',
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.error, null);
    assert.ok(res.json.backup.endsWith('.zip'));
    assert.equal(env.calls.exportSnapshot, 1);

    const zipBuf = fs.readFileSync(path.join(backupDir, res.json.backup));
    const zip = await JSZip.loadAsync(zipBuf);
    const jsonEntry = zip.file('firestore-backup.json');
    assert.ok(jsonEntry, 'zip deve conter firestore-backup.json');
    const jsonText = await jsonEntry.async('string');
    assert.equal(jsonText.includes('senha_hash'), false);
    assert.equal(jsonText.includes('passwordHash'), false);

    const parsed = JSON.parse(jsonText);
    assert.equal(parsed.version, 1);
    assert.ok(parsed.collections && Array.isArray(parsed.collections.users));
    assert.equal(await zip.file('uploads/anexo.txt').async('string'), 'conteudo-anexo');
    assert.equal(await zip.file('wpa-session/creds.json').async('string'), '{"ok":true}');
  });
});

test('POST /api/backup/restore rejects legacy SQLite zip with 400 without calling restoreSnapshot', async () => {
  const env = createMockEnv();
  const dataDir = makeTempDir('wpp-restore-legacy-');
  const backupDir = path.join(dataDir, 'backups');
  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });
  backupRouter.setPathsForTest({ dataDir, backupDir });

  const legacyZip = new JSZip();
  legacyZip.file('database.sqlite', Buffer.from('SQLite format 3\0'));
  legacyZip.file('uploads/nao-deve-extrair.txt', 'nope');
  const legacyBuf = await legacyZip.generateAsync({ type: 'nodebuffer' });
  fs.writeFileSync(path.join(backupDir, 'legacy.zip'), legacyBuf);

  await withServer(buildApp(), async (baseUrl) => {
    const res = await request(baseUrl, '/api/backup/restore', {
      method: 'POST',
      token: 'user_Admin-1',
      body: { arquivo: 'legacy.zip' },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'backup_incompativel');
    assert.equal(env.calls.restoreSnapshot.length, 0);
    assert.equal(fs.existsSync(path.join(uploadsDir, 'nao-deve-extrair.txt')), false);
  });
});

test('POST /api/backup/restore restores firestore-backup.json with preserveUserId and best-effort Auth reconciliation', async () => {
  const env = createMockEnv({
    authUpdateUser: async (uid) => {
      if (uid === 'user_missing_auth') {
        const err = new Error('not found');
        err.code = 'auth/user-not-found';
        throw err;
      }
      return { uid };
    },
  });
  const dataDir = makeTempDir('wpp-restore-valid-');
  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  backupRouter.setPathsForTest({ dataDir, backupDir });

  const snapshot = {
    version: 1,
    exportedAt: '2026-12-24T00:00:00.000Z',
    collections: {
      users: [
        { id: 'user_X1', data: { nome: 'Agente Restaurado', email: 'x1@wpp.local', ativo: false } },
        { id: 'user_missing_auth', data: { nome: 'Fantasma', email: 'f@wpp.local', ativo: true } },
        { id: 'user_Sup-2', data: { nome: 'Sup Ativo', email: 'sup@wpp.local', ativo: true } },
      ],
      departments: [{ id: 'dept_padrao_xyz', data: { nome: 'Atendimento' } }],
    },
  };

  const validZip = new JSZip();
  validZip.file('firestore-backup.json', JSON.stringify(snapshot));
  validZip.file('uploads/restaurado.txt', 'ok-upload');
  validZip.file('uploads/../evil.txt', 'blocked');
  validZip.file('wpa-session/session.json', '{"restored":true}');
  const zipBuf = await validZip.generateAsync({ type: 'nodebuffer' });

  const form = new FormData();
  form.append('arquivo', new Blob([zipBuf], { type: 'application/zip' }), 'restore.zip');

  await withServer(buildApp(), async (baseUrl) => {
    const res = await request(baseUrl, '/api/backup/restore', {
      method: 'POST',
      token: 'user_Admin-1',
      body: form,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.error, null);
    assert.equal(env.calls.restoreSnapshot.length, 1);
    assert.deepEqual(env.calls.restoreSnapshot[0].options, { preserveUserId: 'user_Admin-1' });
    assert.deepEqual(env.calls.authUpdateUser, [
      { uid: 'user_X1', payload: { displayName: 'Agente Restaurado', disabled: true } },
      { uid: 'user_missing_auth', payload: { displayName: 'Fantasma', disabled: false } },
      { uid: 'user_Sup-2', payload: { displayName: 'Sup Ativo', disabled: false } },
    ]);
    assert.equal(fs.readFileSync(path.join(dataDir, 'uploads', 'restaurado.txt'), 'utf8'), 'ok-upload');
    assert.equal(fs.existsSync(path.join(dataDir, 'evil.txt')), false);
    assert.equal(fs.readFileSync(path.join(dataDir, 'wpa-session', 'session.json'), 'utf8'), '{"restored":true}');
  });
});

test('POST /api/backup/restore rejects invalid JSON in firestore-backup.json with 400', async () => {
  const env = createMockEnv();
  const dataDir = makeTempDir('wpp-restore-badjson-');
  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  backupRouter.setPathsForTest({ dataDir, backupDir });

  const badZip = new JSZip();
  badZip.file('firestore-backup.json', '{not valid json');
  fs.writeFileSync(path.join(backupDir, 'bad.zip'), await badZip.generateAsync({ type: 'nodebuffer' }));

  await withServer(buildApp(), async (baseUrl) => {
    const res = await request(baseUrl, '/api/backup/restore', {
      method: 'POST',
      token: 'user_Admin-1',
      body: { arquivo: 'bad.zip' },
    });
    assert.equal(res.status, 400);
    assert.equal(env.calls.restoreSnapshot.length, 0);
  });
});

test('POST /api/backup/restore maps backup_invalido to 400 without modifying Auth/files and never disables preserveUserId', async () => {
  const dataDir = makeTempDir('wpp-restore-guard-');
  const backupDir = path.join(dataDir, 'backups');
  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });
  backupRouter.setPathsForTest({ dataDir, backupDir });

  // 1. Erro backup_invalido do restoreSnapshot -> 400 sem reconciliar Auth nem extrair arquivos
  {
    const env = createMockEnv();
    env.db.backup.restoreSnapshot = async () => {
      const err = new Error('Coleção inválida');
      err.status = 400;
      err.code = 'backup_invalido';
      throw err;
    };
    const badZip = new JSZip();
    badZip.file('firestore-backup.json', JSON.stringify({
      version: 1,
      collections: { users: [{ id: 'user_X1', data: { nome: 'X', ativo: false } }] },
    }));
    badZip.file('uploads/nao-extrair.txt', 'bloqueado');
    fs.writeFileSync(path.join(backupDir, 'invalid-schema.zip'), await badZip.generateAsync({ type: 'nodebuffer' }));

    await withServer(buildApp(), async (baseUrl) => {
      const res = await request(baseUrl, '/api/backup/restore', {
        method: 'POST',
        token: 'user_Admin-1',
        body: { arquivo: 'invalid-schema.zip' },
      });
      assert.equal(res.status, 400);
      assert.equal(res.json.error, 'backup_invalido');
      assert.equal(env.calls.authUpdateUser.length, 0);
      assert.equal(fs.existsSync(path.join(uploadsDir, 'nao-extrair.txt')), false);
    });
  }

  // 2. Nunca desativa preserveUserId no Firebase Auth mesmo se ativo: false no snapshot
  {
    const env = createMockEnv();
    const selfInactiveZip = new JSZip();
    selfInactiveZip.file('firestore-backup.json', JSON.stringify({
      version: 1,
      collections: {
        users: [
          { id: 'user_Admin-1', data: { nome: 'Admin Antigo', ativo: false } },
          { id: 'user_X1', data: { nome: 'Agente X1', ativo: false } },
        ],
      },
    }));
    fs.writeFileSync(path.join(backupDir, 'self-inactive.zip'), await selfInactiveZip.generateAsync({ type: 'nodebuffer' }));

    await withServer(buildApp(), async (baseUrl) => {
      const res = await request(baseUrl, '/api/backup/restore', {
        method: 'POST',
        token: 'user_Admin-1',
        body: { arquivo: 'self-inactive.zip' },
      });
      assert.equal(res.status, 200);
      assert.deepEqual(env.calls.authUpdateUser, [
        { uid: 'user_X1', payload: { displayName: 'Agente X1', disabled: true } },
      ]);
    });
  }
});

test('wa.handleIncomingMessage uses db.departments.getDefaultId() and emits string conversationId', async () => {
  const env = createMockEnv({ defaultDeptId: 'dept_padrao_xyz', contacts: new Map(), conversations: new Map(), messages: new Map() });
  const { io, globalEmits, roomEmits } = createIoRecorder();
  wa.setIo(io);
  wa.setDbForTest(env.db);

  await wa.handleIncomingMessage({
    key: { remoteJid: '5511888887777@s.whatsapp.net', id: 'wa_in_1', fromMe: false },
    pushName: 'Cliente Novo',
    messageTimestamp: 1700000100,
    message: { conversation: 'Preciso de ajuda' },
  });

  assert.equal(env.calls.getDefaultDeptId, 1);
  assert.equal(env.calls.convCreate[0].departamento_id, 'dept_padrao_xyz');
  assert.equal(env.calls.msgCreate[0].wa_message_id, 'wa_in_1');
  assert.equal(typeof roomEmits[0].room, 'string');
  assert.equal(roomEmits[0].event, 'message:new');
  assert.equal(roomEmits[0].payload.conversationId, roomEmits[0].room);
  assert.ok(globalEmits.some((e) => e.event === 'conversation:new'));

  // Deduplicação por wa_message_id
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511888887777@s.whatsapp.net', id: 'wa_in_1', fromMe: false },
    message: { conversation: 'Duplicada' },
  });
  assert.equal(env.calls.msgCreate.length, 1);

  // Atualização de status (ack)
  await wa.handleMessagesUpdate([{ key: { id: 'wa_in_1' }, update: { status: 4 } }]);
  assert.equal(env.calls.msgUpdate[0].fields.status, 'lido');
  assert.equal(roomEmits.at(-1).event, 'message:status');
  assert.equal(roomEmits.at(-1).payload.status, 'lido');
});

test('server.js global error middleware returns JSON 400 for malformed JSON without stack traces', async () => {
  assert.ok(serverModule && serverModule.app);
  await withServer(serverModule.app, async (baseUrl) => {
    const res = await request(baseUrl, '/api/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"idToken":',
    });
    assert.equal(res.status, 400);
    assert.ok(res.json && res.json.error);
    assert.equal(res.text.includes('at '), false);
  });
});
