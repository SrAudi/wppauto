'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');

const socketsModule = require('../../src/sockets');
const wa = require('../../src/wa');
const { setAuthDepsForTest, COOKIE_NAME } = require('../../src/middleware/auth');
const conversationsRouter = require('../../src/routes/conversations');
const backupRouter = require('../../src/routes/backup');

afterEach(() => {
  wa.setDbForTest(null);
  wa.setIo(null);
  wa.setTestOverrides(null);
  setAuthDepsForTest(null);
  backupRouter.setPathsForTest(null);
  global.__io = undefined;
});

function createFakeSocket(id, user) {
  const received = [];
  return {
    id,
    user,
    received,
    emit(ev, payload) {
      received.push({ ev, payload });
    },
  };
}

function createFakeIo(socketList) {
  const map = new Map();
  for (const s of socketList) map.set(s.id, s);
  const globalEmits = [];
  const roomEmits = [];
  return {
    globalEmits,
    roomEmits,
    sockets: { sockets: map },
    emit(ev, payload) {
      globalEmits.push({ ev, payload });
    },
    to(room) {
      return {
        emit(ev, payload) {
          roomEmits.push({ room, ev, payload });
        },
      };
    },
  };
}

function setupWaMockWithSockets(socketList) {
  const contacts = new Map();
  const conversations = new Map();
  const messages = [];
  let seq = 1;

  const mockDb = {
    departments: { async getDefaultId() { return 'atendimento'; } },
    automations: { async list() { return []; } },
    contacts: {
      async getById(id) { return contacts.get(id) || null; },
      async getByWaId(waId) {
        for (const c of contacts.values()) if (String(c.wa_id) === String(waId)) return c;
        return null;
      },
      async getByTelefone(tel) {
        for (const c of contacts.values()) if (String(c.telefone || '') === String(tel)) return c;
        return null;
      },
      async create(data) {
        const c = { id: `c_${seq++}`, is_group: false, is_business: false, ...data };
        contacts.set(c.id, c);
        return c;
      },
      async update(id, fields) {
        const next = { ...contacts.get(id), ...fields };
        contacts.set(id, next);
        return next;
      },
    },
    conversations: {
      async getById(id) { return conversations.get(id) || null; },
      async findOpenByContactId(cid) {
        for (const cv of conversations.values()) if (cv.contact_id === cid && cv.status !== 'resolvida') return cv;
        return null;
      },
      async create(data) {
        const cv = { id: `conv_${seq++}`, is_group: false, bot_paused: false, triage_state: null, ...data };
        conversations.set(cv.id, cv);
        return cv;
      },
      async update(id, fields) {
        const next = { ...conversations.get(id), ...fields };
        conversations.set(id, next);
        return next;
      },
    },
    messages: {
      async getByWaMessageId(waId) { return messages.find((m) => m.wa_message_id === waId) || null; },
      async create(data) {
        const m = { id: `m_${seq++}`, ...data };
        messages.push(m);
        return m;
      },
    },
  };

  const fakeIo = createFakeIo(socketList);
  wa.setDbForTest(mockDb);
  wa.setIo(fakeIo);
  return { mockDb, fakeIo, contacts, conversations, messages };
}

test('sockets: emitNotificationForConversation filtra por RBAC, suporta grupos e ignora sockets sem user', () => {
  assert.equal(typeof socketsModule.emitNotificationForConversation, 'function');
  assert.equal(typeof socketsModule.usuarioTemAcessoConversa, 'function');

  const sAdmin = createFakeSocket('s_admin', { id: 'u_admin', cargo_nivel: 3, departamento_id: 'atendimento' });
  const sSupSup = createFakeSocket('s_sup_sup', { id: 'u_sup1', cargo_nivel: 2, departamento_id: 'suporte' });
  const sSupFin = createFakeSocket('s_sup_fin', { id: 'u_sup2', cargo_nivel: 2, departamento_id: 'financeiro' });
  const sAtd1 = createFakeSocket('s_atd1', { id: 'u_atd1', cargo_nivel: 1, departamento_id: 'suporte' });
  const sAtd2 = createFakeSocket('s_atd2', { id: 'u_atd2', cargo_nivel: 1, departamento_id: 'suporte' });
  const sAtdFin = createFakeSocket('s_atd_fin', { id: 'u_atd3', cargo_nivel: 1, departamento_id: 'financeiro' });
  const sNoUser = createFakeSocket('s_anon', null);

  const io = createFakeIo([sAdmin, sSupSup, sSupFin, sAtd1, sAtd2, sAtdFin, sNoUser]);

  // 1. Conversa pendente no setor suporte -> admin + supervisor suporte + atendentes suporte
  const sentPending = socketsModule.emitNotificationForConversation(
    io,
    { id: 'cv1', departamento_id: 'suporte', assigned_user_id: null, status: 'pendente', is_group: false },
    { conversationId: 'cv1', message: { content: 'Preciso de suporte' } }
  );
  assert.equal(sentPending, 4);
  assert.equal(sAdmin.received.length, 1);
  assert.equal(sSupSup.received.length, 1);
  assert.equal(sAtd1.received.length, 1);
  assert.equal(sAtd2.received.length, 1);
  assert.equal(sSupFin.received.length, 0);
  assert.equal(sAtdFin.received.length, 0);
  assert.equal(sNoUser.received.length, 0);

  // 2. Conversa em_atendimento atribuída a u_atd1 -> admin + supervisor suporte + u_atd1 (NÃO u_atd2)
  const sentAssigned = socketsModule.emitNotificationForConversation(
    io,
    { id: 'cv2', departamento_id: 'suporte', assigned_user_id: 'u_atd1', status: 'em_atendimento', is_group: false },
    { conversationId: 'cv2', message: { content: 'Voltei aqui' } }
  );
  assert.equal(sentAssigned, 3);
  assert.equal(sAtd1.received.length, 2);
  assert.equal(sAtd2.received.length, 1);

  // 3. Grupo (@g.us) -> todos autenticados (6), nunca socket sem user
  const sentGroup = socketsModule.emitNotificationForConversation(
    io,
    { id: 'cv3', departamento_id: 'atendimento', status: 'pendente', wa_jid: '1203630001@g.us' },
    { conversationId: 'cv3', is_group: true }
  );
  assert.equal(sentGroup, 6);
  assert.equal(sSupFin.received.length, 1);
  assert.equal(sAtdFin.received.length, 1);
  assert.equal(sNoUser.received.length, 0);

  // 4. io sem sockets Map retorna 0 e NUNCA faz broadcast global
  let globalCalled = false;
  const bareIo = { emit() { globalCalled = true; } };
  assert.equal(socketsModule.emitNotificationForConversation(bareIo, { id: 'cv4' }, { conversationId: 'cv4' }), 0);
  assert.equal(socketsModule.emitNotificationForConversation(null, { id: 'cv4' }, { conversationId: 'cv4' }), 0);
  assert.equal(globalCalled, false);
});

test('wa: handleIncomingMessage emite notification:message escopado, ignora fromMe e reflete setor roteado por automação', async () => {
  const sAdmin = createFakeSocket('s_admin', { id: 'u_admin', cargo_nivel: 3, departamento_id: 'atendimento' });
  const sAtdAtend = createFakeSocket('s_atd_atend', { id: 'u_atd1', cargo_nivel: 1, departamento_id: 'atendimento' });
  const sAtdFin = createFakeSocket('s_atd_fin', { id: 'u_atd2', cargo_nivel: 1, departamento_id: 'financeiro' });
  const { conversations } = setupWaMockWithSockets([sAdmin, sAtdAtend, sAtdFin]);

  // 1. Mensagem individual recebida (Business)
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511999990001@s.whatsapp.net', id: 'wa_notif_1', fromMe: false },
    verifiedBizName: 'Tech Store',
    message: { conversation: 'Olá, quero um orçamento' },
  });

  const adminNotifs1 = sAdmin.received.filter((r) => r.ev === 'notification:message');
  const atendNotifs1 = sAtdAtend.received.filter((r) => r.ev === 'notification:message');
  const finNotifs1 = sAtdFin.received.filter((r) => r.ev === 'notification:message');
  assert.equal(adminNotifs1.length, 1);
  assert.equal(atendNotifs1.length, 1);
  assert.equal(finNotifs1.length, 0);
  assert.equal(adminNotifs1[0].payload.is_group, false);
  assert.equal(adminNotifs1[0].payload.contact.nome, 'Tech Store');
  assert.equal(adminNotifs1[0].payload.contact.is_business, true);
  assert.equal(adminNotifs1[0].payload.message.type, 'text');
  assert.equal(adminNotifs1[0].payload.message.content, 'Olá, quero um orçamento');

  // 2. Mensagem própria (fromMe: true) NÃO emite notification:message
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511999990001@s.whatsapp.net', id: 'wa_notif_2', fromMe: true },
    message: { conversation: 'Resposta pelo celular' },
  });
  assert.equal(sAdmin.received.filter((r) => r.ev === 'notification:message').length, 1);

  // 3. Mensagem de grupo (@g.us) emite com is_group=true, sender_name e group_subject
  wa.setTestOverrides({
    groupMetadata: async () => ({ subject: 'Equipe Técnica', participants: [{ id: 'a' }, { id: 'b' }] }),
  });
  await wa.handleIncomingMessage({
    key: {
      remoteJid: '120363999111@g.us',
      participant: '5511988887777@s.whatsapp.net',
      id: 'wa_notif_grp_1',
      fromMe: false,
    },
    pushName: 'Carlos',
    message: { conversation: 'Pessoal, servidor ok' },
  });
  const finGroupNotifs = sAtdFin.received.filter((r) => r.ev === 'notification:message');
  assert.equal(finGroupNotifs.length, 1);
  assert.equal(finGroupNotifs[0].payload.is_group, true);
  assert.equal(finGroupNotifs[0].payload.sender_name, 'Carlos');
  assert.equal(finGroupNotifs[0].payload.contact.group_subject, 'Equipe Técnica');

  // 4. Automação roteia conversa para 'financeiro' -> notificação deve ir ao setor 'financeiro' (e NÃO 'atendimento')
  const prevAtendCount = sAtdAtend.received.filter((r) => r.ev === 'notification:message').length;
  const prevFinCount = sAtdFin.received.filter((r) => r.ev === 'notification:message').length;
  wa.setTestOverrides({
    automationEngine: {
      async processIncomingEvent({ conversation }) {
        const cur = conversations.get(conversation.id);
        conversations.set(conversation.id, { ...cur, departamento_id: 'financeiro' });
      },
    },
  });
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511977776666@s.whatsapp.net', id: 'wa_notif_routed_1', fromMe: false },
    pushName: 'Cliente Boleto',
    message: { conversation: 'Preciso da segunda via do boleto' },
  });
  assert.equal(sAtdAtend.received.filter((r) => r.ev === 'notification:message').length, prevAtendCount);
  assert.equal(sAtdFin.received.filter((r) => r.ev === 'notification:message').length, prevFinCount + 1);
});

async function startConversationsTestServer(activeUser, seed = {}) {
  const contacts = new Map((seed.contacts || []).map((c) => [c.id, { ...c }]));
  const conversations = new Map((seed.conversations || []).map((c) => [c.id, { ...c }]));
  const auditLogs = [];
  const emitted = [];
  let seq = 1;

  global.__io = {
    emit(ev, payload) { emitted.push({ scope: 'global', ev, payload }); },
    to(room) { return { emit(ev, payload) { emitted.push({ scope: room, ev, payload }); } }; },
  };

  const mockDb = {
    users: {
      async getById(id) { return String(id) === String(activeUser.id) ? activeUser : null; },
      async getByIdWithRelations(id) { return String(id) === String(activeUser.id) ? activeUser : null; },
    },
    roles: { async getPermissions() { return activeUser.permissions || ['conversations.view', 'messages.send']; } },
    departments: { async getDefaultId() { return 'atendimento'; } },
    auditLogs: { async create(entry) { auditLogs.push(entry); return entry; } },
    contacts: {
      async getById(id) { return contacts.get(String(id)) || null; },
    },
    conversations: {
      async findOpenByContactId(cid) {
        for (const cv of conversations.values()) {
          if (String(cv.contact_id) === String(cid) && cv.status !== 'resolvida') return cv;
        }
        return null;
      },
      async getById(id) { return conversations.get(String(id)) || null; },
      async getByIdWithRelations(id) {
        const cv = conversations.get(String(id));
        if (!cv) return null;
        const c = contacts.get(String(cv.contact_id)) || {};
        return {
          ...cv,
          wa_id: c.wa_id || '',
          wa_jid: c.wa_jid || null,
          telefone: c.telefone || '',
          contato_nome: c.nome || '',
          group_subject: c.group_subject || null,
          is_group: Boolean(cv.is_group || c.is_group),
        };
      },
      async create(data) {
        const cv = { id: `cv_new_${seq++}`, ...data };
        conversations.set(cv.id, cv);
        return cv;
      },
      async update(id, fields) {
        const cur = conversations.get(String(id));
        if (!cur) return null;
        const next = { ...cur, ...fields };
        conversations.set(next.id, next);
        return next;
      },
      async assignTransactional(id, assignedUserId, action) {
        const cur = conversations.get(String(id));
        if (!cur) return null;
        const next = {
          ...cur,
          assigned_user_id: assignedUserId,
          status: 'em_atendimento',
          bot_paused: true,
          triage_state: null,
          _assignedAction: action,
        };
        conversations.set(next.id, next);
        return next;
      },
    },
  };

  setAuthDepsForTest({
    db: mockDb,
    auth: {
      async verifySessionCookie() { return { uid: activeUser.id }; },
      async verifyIdToken() { return { uid: activeUser.id }; },
    },
  });

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/conversations', conversationsRouter);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const reqJson = async (method, urlPath, body) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${COOKIE_NAME}=fake-session`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  return { server, reqJson, conversations, auditLogs, emitted };
}

test('POST /api/conversations/open: valida entrada, cria conversa individual proativa e auto-assume pendente do setor', async () => {
  const atendente = { id: 'u_atd1', nome: 'Ana', cargo_nivel: 1, departamento_id: 'suporte', ativo: true };
  const { server, reqJson, conversations, emitted } = await startConversationsTestServer(atendente, {
    contacts: [
      { id: 'c_new', wa_id: '5511911110001', telefone: '5511911110001', nome: 'Cliente Novo', is_group: false },
      { id: 'c_pend', wa_id: '5511911110002', telefone: '5511911110002', nome: 'Cliente Pendente', is_group: false },
      { id: 'c_other', wa_id: '5511911110003', telefone: '5511911110003', nome: 'Cliente Outro Setor', is_group: false },
      { id: 'c_grp', wa_id: '120363555@g.us', wa_jid: '120363555@g.us', nome: 'Grupo VIP', group_subject: 'Grupo VIP', is_group: true },
    ],
    conversations: [
      { id: 'cv_pend', contact_id: 'c_pend', departamento_id: 'suporte', assigned_user_id: null, status: 'pendente', is_group: false, bot_paused: false },
      { id: 'cv_other', contact_id: 'c_other', departamento_id: 'financeiro', assigned_user_id: 'u_fin1', status: 'em_atendimento', is_group: false, bot_paused: true },
    ],
  });

  try {
    // 1. Validação 400 e 404
    const r400 = await reqJson('POST', '/api/conversations/open', {});
    assert.equal(r400.status, 400);
    assert.equal(r400.data.error, 'contact_id_obrigatorio');

    const r404 = await reqJson('POST', '/api/conversations/open', { contact_id: 'inexistente' });
    assert.equal(r404.status, 404);

    // 2. Contato individual sem conversa aberta -> cria atribuída ao solicitante com bot_paused=true
    const rCreate = await reqJson('POST', '/api/conversations/open', { contact_id: 'c_new' });
    assert.equal(rCreate.status, 200);
    assert.equal(rCreate.data.created, true);
    assert.equal(rCreate.data.conversation.assigned_user_id, 'u_atd1');
    assert.equal(rCreate.data.conversation.status, 'em_atendimento');
    assert.equal(rCreate.data.conversation.bot_paused, true);
    assert.equal(rCreate.data.conversation.departamento_id, 'suporte');
    assert.equal(rCreate.data.conversation.is_group, false);
    assert.ok(emitted.some((e) => e.scope === 'global' && e.ev === 'conversation:new'));

    // 3. Contato individual com conversa pendente sem responsável no setor -> auto-assume para u_atd1
    const rPend = await reqJson('POST', '/api/conversations/open', { contact_id: 'c_pend' });
    assert.equal(rPend.status, 200);
    assert.equal(rPend.data.created, false);
    assert.equal(rPend.data.conversation.id, 'cv_pend');
    assert.equal(rPend.data.conversation.assigned_user_id, 'u_atd1');
    assert.equal(rPend.data.conversation.status, 'em_atendimento');
    assert.equal(rPend.data.conversation.bot_paused, true);
    assert.equal(conversations.get('cv_pend')._assignedAction, 'assumir');
    assert.ok(emitted.some((e) => e.ev === 'conversation:assigned' && e.payload.conversationId === 'cv_pend'));

    // 4. Conversa aberta em outro setor / outro atendente -> 403 sem_permissao
    const r403 = await reqJson('POST', '/api/conversations/open', { contact_id: 'c_other' });
    assert.equal(r403.status, 403);
    assert.equal(r403.data.error, 'sem_permissao');

    // 5. Grupo via /open cria conversa de grupo compartilhada; /group mantém bloqueio 400 para individual
    const rGrp = await reqJson('POST', '/api/conversations/open', { contact_id: 'c_grp' });
    assert.equal(rGrp.status, 200);
    assert.equal(rGrp.data.created, true);
    assert.equal(rGrp.data.conversation.is_group, true);
    assert.equal(rGrp.data.conversation.assigned_user_id, null);
    assert.equal(rGrp.data.conversation.status, 'pendente');
    assert.equal(rGrp.data.conversation.bot_paused, true);
    assert.ok(emitted.some((e) => e.scope === 'global' && e.ev === 'group:updated'));

    const rLegacyGroupReject = await reqJson('POST', '/api/conversations/group', { contact_id: 'c_new' });
    assert.equal(rLegacyGroupReject.status, 400);
    assert.equal(rLegacyGroupReject.data.error, 'nao_e_grupo');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('POST /api/conversations/open: conflito concorrente em auto-assign retorna 403 sem emitir conversation:assigned nem auditar', async () => {
  const atendente = { id: 'u_atd1', nome: 'Ana', cargo_nivel: 1, departamento_id: 'suporte', ativo: true };
  const contacts = new Map([
    ['c_race', { id: 'c_race', wa_id: '5511944440001', telefone: '5511944440001', nome: 'Corrida', is_group: false }],
  ]);
  const convState = {
    id: 'cv_race',
    contact_id: 'c_race',
    departamento_id: 'suporte',
    assigned_user_id: null,
    status: 'pendente',
    is_group: false,
    bot_paused: false,
  };
  const emitted = [];
  const auditLogs = [];
  let passedOpts = null;

  global.__io = {
    emit(ev, payload) { emitted.push({ scope: 'global', ev, payload }); },
    to(room) { return { emit(ev, payload) { emitted.push({ scope: room, ev, payload }); } }; },
  };
  setAuthDepsForTest({
    db: {
      users: { async getByIdWithRelations() { return atendente; } },
      roles: { async getPermissions() { return ['conversations.view']; } },
      departments: { async getDefaultId() { return 'atendimento'; } },
      auditLogs: { async create(e) { auditLogs.push(e); return e; } },
      contacts: { async getById(id) { return contacts.get(id) || null; } },
      conversations: {
        async findOpenByContactId() { return { ...convState }; },
        async assignTransactional(id, userId, action, opts) {
          passedOpts = opts || null;
          // Simula outro atendente vencendo a transação antes
          return {
            ...convState,
            assigned_user_id: 'u_atd_winner',
            status: 'em_atendimento',
            _assignConflict: true,
          };
        },
      },
    },
    auth: {
      async verifySessionCookie() { return { uid: atendente.id }; },
      async verifyIdToken() { return { uid: atendente.id }; },
    },
  });

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/conversations', conversationsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/conversations/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE_NAME}=fake-session` },
      body: JSON.stringify({ contact_id: 'c_race' }),
    });
    const data = await res.json();
    assert.deepEqual(passedOpts, { requireUnassignedPending: true });
    assert.equal(res.status, 403);
    assert.equal(data.error, 'sem_permissao');
    assert.equal(emitted.filter((e) => e.ev === 'conversation:assigned').length, 0);
    assert.equal(auditLogs.filter((a) => a.action === 'ASSIGN_CONVERSATION').length, 0);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('DELETE /api/backup/:filename exclui .zip com auditoria, bloqueia traversal/não-zip e respeita permissão backup.manage', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wpp-backup-del-'));
  const backupDir = path.join(tmpRoot, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const zipPath = path.join(backupDir, 'backup-2026-12-27.zip');
  const txtPath = path.join(backupDir, 'notas.txt');
  const outerPath = path.join(tmpRoot, 'fora.zip');
  fs.writeFileSync(zipPath, Buffer.from('PK\x05\x06'));
  fs.writeFileSync(txtPath, 'nao apagar');
  fs.writeFileSync(outerPath, Buffer.from('PK\x05\x06'));
  backupRouter.setPathsForTest({ dataDir: tmpRoot, backupDir });

  let currentUser = { id: 'u_admin', cargo_nivel: 3, ativo: true, permissions: ['backup.manage'] };
  const auditLogs = [];
  setAuthDepsForTest({
    db: {
      users: { async getByIdWithRelations() { return currentUser; } },
      roles: { async getPermissions() { return currentUser.permissions; } },
      auditLogs: { async create(e) { auditLogs.push(e); return e; } },
    },
    auth: {
      async verifySessionCookie() { return { uid: currentUser.id }; },
      async verifyIdToken() { return { uid: currentUser.id }; },
    },
  });

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/backup', backupRouter);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const del = async (encodedName) => {
    const res = await fetch(`${baseUrl}/api/backup/${encodedName}`, {
      method: 'DELETE',
      headers: { Cookie: `${COOKIE_NAME}=fake-session` },
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
    return { status: res.status, data };
  };

  try {
    // 1. Sem permissão backup.manage -> 403
    currentUser = { id: 'u_atd', cargo_nivel: 1, ativo: true, permissions: ['conversations.view'] };
    const r403 = await del(encodeURIComponent('backup-2026-12-27.zip'));
    assert.equal(r403.status, 403);
    assert.equal(fs.existsSync(zipPath), true);

    // 2. Admin: rejeita não-.zip e path traversal com 400
    currentUser = { id: 'u_admin', cargo_nivel: 3, ativo: true, permissions: ['backup.manage'] };
    const rTxt = await del(encodeURIComponent('notas.txt'));
    assert.equal(rTxt.status, 400);
    assert.equal(fs.existsSync(txtPath), true);

    const rTrav = await del(encodeURIComponent('../fora.zip'));
    assert.equal(rTrav.status, 400);
    assert.equal(fs.existsSync(outerPath), true);

    // 3. Inexistente -> 404
    const r404 = await del(encodeURIComponent('nao-existe.zip'));
    assert.equal(r404.status, 404);

    // 4. Backup .zip válido -> 200, arquivo removido e auditado
    const rOk = await del(encodeURIComponent('backup-2026-12-27.zip'));
    assert.equal(rOk.status, 200);
    assert.equal(rOk.data.deleted, 'backup-2026-12-27.zip');
    assert.equal(fs.existsSync(zipPath), false);
    assert.ok(auditLogs.some((a) => a.action === 'DELETE_BACKUP' && a.entity_id === 'backup-2026-12-27.zip'));
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('GET /api/conversations deduplica contatos duplicados (mesmo status ou status diferentes) e POST /:id/read zera unread_count', async () => {
  const admin = { id: 'u_admin', nome: 'Admin', cargo_nivel: 3, departamento_id: 'atendimento', ativo: true };
  const contacts = new Map([
    ['c_sraudi', { id: 'c_sraudi', wa_id: '233959938072653', telefone: '559882248759', nome: 'Sraudi', is_group: false }],
    ['c_sraudi_dup', { id: 'c_sraudi_dup', wa_id: '559882248759', telefone: '559882248759', nome: 'Sraudi', is_group: false }],
    ['c_maria', { id: 'c_maria', wa_id: '5511999991111', telefone: '5511999991111', nome: 'Maria', is_group: false }],
  ]);
  const convMap = new Map([
    ['cv_active', { id: 'cv_active', contact_id: 'c_sraudi', departamento_id: 'atendimento', assigned_user_id: 'u_admin', status: 'em_atendimento', is_group: false, unread_count: 3, ultimo_atendimento_em: 2000 }],
    ['cv_res_newer_ts', { id: 'cv_res_newer_ts', contact_id: 'c_sraudi', departamento_id: 'atendimento', assigned_user_id: null, status: 'resolvida', is_group: false, unread_count: 0, ultimo_atendimento_em: 3000 }],
    ['cv_res_old', { id: 'cv_res_old', contact_id: 'c_sraudi', departamento_id: 'atendimento', assigned_user_id: null, status: 'resolvida', is_group: false, unread_count: 0, ultimo_atendimento_em: 1000 }],
    ['cv_dup_phone', { id: 'cv_dup_phone', contact_id: 'c_sraudi_dup', departamento_id: 'atendimento', assigned_user_id: null, status: 'resolvida', is_group: false, unread_count: 0, ultimo_atendimento_em: 2500 }],
    ['cv_maria_1', { id: 'cv_maria_1', contact_id: 'c_maria', departamento_id: 'atendimento', assigned_user_id: null, status: 'resolvida', is_group: false, unread_count: 0, ultimo_atendimento_em: 1200 }],
    ['cv_maria_2', { id: 'cv_maria_2', contact_id: 'c_maria', departamento_id: 'atendimento', assigned_user_id: null, status: 'resolvida', is_group: false, unread_count: 0, ultimo_atendimento_em: 1800 }],
  ]);
  const emitted = [];
  global.__io = {
    emit(ev, payload) { emitted.push({ scope: 'global', ev, payload }); },
    to(room) { return { emit(ev, payload) { emitted.push({ scope: room, ev, payload }); } }; },
  };
  setAuthDepsForTest({
    db: {
      users: { async getByIdWithRelations() { return admin; } },
      roles: { async getPermissions() { return ['conversations.view']; } },
      conversations: {
        async listWithRelations({ status } = {}) {
          let list = Array.from(convMap.values()).map((cv) => {
            const c = contacts.get(cv.contact_id) || {};
            return { ...cv, contato_nome: c.nome, telefone: c.telefone, wa_id: c.wa_id };
          });
          if (status) list = list.filter((x) => x.status === status);
          return list.sort((a, b) => Number(b.ultimo_atendimento_em || 0) - Number(a.ultimo_atendimento_em || 0));
        },
        async getById(id) { return convMap.get(String(id)) || null; },
        async update(id, fields) {
          const next = { ...convMap.get(String(id)), ...fields };
          convMap.set(String(id), next);
          return next;
        },
      },
    },
    auth: {
      async verifySessionCookie() { return { uid: admin.id }; },
      async verifyIdToken() { return { uid: admin.id }; },
    },
  });

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/conversations', conversationsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Caixa sem filtro: apenas 1 conversa por contato (Sraudi mantém a aberta cv_active; Maria mantém a resolvida mais recente cv_maria_2)
    const rList = await fetch(`${baseUrl}/api/conversations?tipo=atendimento`, {
      headers: { Cookie: `${COOKIE_NAME}=fake-session` },
    });
    const listData = await rList.json();
    assert.equal(rList.status, 200);
    assert.equal(listData.conversations.length, 2);
    const ids = listData.conversations.map((c) => c.id);
    assert.ok(ids.includes('cv_active'), 'Sraudi deve exibir a conversa ativa, não as resolvidas duplicadas');
    assert.ok(ids.includes('cv_maria_2'), 'Maria deve exibir apenas a conversa resolvida mais recente');

    // 2. Filtro por status=resolvida também não duplica contatos
    const rRes = await fetch(`${baseUrl}/api/conversations?tipo=atendimento&status=resolvida`, {
      headers: { Cookie: `${COOKIE_NAME}=fake-session` },
    });
    const resData = await rRes.json();
    assert.equal(resData.conversations.length, 2);

    // 3. POST /api/conversations/:id/read zera unread_count e emite conversation:read
    const rRead = await fetch(`${baseUrl}/api/conversations/cv_active/read`, {
      method: 'POST',
      headers: { Cookie: `${COOKIE_NAME}=fake-session` },
    });
    const readData = await rRead.json();
    assert.equal(rRead.status, 200);
    assert.equal(readData.unread_count, 0);
    assert.equal(convMap.get('cv_active').unread_count, 0);
    assert.ok(emitted.some((e) => e.ev === 'conversation:read' && e.payload.conversationId === 'cv_active'));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('wa: handleIncomingMessage incrementa unread_count ao receber e zera ao enviar fromMe', async () => {
  const sAdmin = createFakeSocket('s_admin', { id: 'u_admin', cargo_nivel: 3, departamento_id: 'atendimento' });
  const { conversations } = setupWaMockWithSockets([sAdmin]);

  await wa.handleIncomingMessage({
    key: { remoteJid: '5511966660001@s.whatsapp.net', id: 'wa_unr_1', fromMe: false },
    pushName: 'João',
    message: { conversation: 'Primeira msg' },
  });
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511966660001@s.whatsapp.net', id: 'wa_unr_2', fromMe: false },
    pushName: 'João',
    message: { conversation: 'Segunda msg' },
  });

  const conv = Array.from(conversations.values())[0];
  assert.equal(conv.unread_count, 2);
  const notifs = sAdmin.received.filter((r) => r.ev === 'notification:message');
  assert.equal(notifs[1].payload.unread_count, 2);

  await wa.handleIncomingMessage({
    key: { remoteJid: '5511966660001@s.whatsapp.net', id: 'wa_unr_3', fromMe: true },
    message: { conversation: 'Respondido no celular' },
  });
  assert.equal(conversations.get(conv.id).unread_count, 0);
});

test('DELETE /api/conversations/:id apaga todas as conversas do mesmo contato (evitando ressurgimento na Caixa) e suporta ?escopo=unica', async () => {
  const admin = { id: 'u_admin', nome: 'Admin', cargo_nivel: 3, departamento_id: 'atendimento', ativo: true };
  const contacts = new Map([
    ['c_sraudi', { id: 'c_sraudi', wa_id: '233959938072653', telefone: '559882248759', nome: 'Sraudi', is_group: false }],
    ['c_other', { id: 'c_other', wa_id: '5511977771111', telefone: '5511977771111', nome: 'Outro', is_group: false }],
  ]);
  const convMap = new Map([
    ['cv_1', { id: 'cv_1', contact_id: 'c_sraudi', departamento_id: 'atendimento', status: 'em_atendimento', is_group: false, ultimo_atendimento_em: 3000 }],
    ['cv_2', { id: 'cv_2', contact_id: 'c_sraudi', departamento_id: 'atendimento', status: 'resolvida', is_group: false, ultimo_atendimento_em: 2000 }],
    ['cv_3', { id: 'cv_3', contact_id: 'c_sraudi', departamento_id: 'atendimento', status: 'resolvida', is_group: false, ultimo_atendimento_em: 1000 }],
    ['cv_other_1', { id: 'cv_other_1', contact_id: 'c_other', departamento_id: 'atendimento', status: 'em_atendimento', is_group: false, ultimo_atendimento_em: 2500 }],
    ['cv_other_2', { id: 'cv_other_2', contact_id: 'c_other', departamento_id: 'atendimento', status: 'resolvida', is_group: false, ultimo_atendimento_em: 1500 }],
  ]);
  const emitted = [];
  global.__io = {
    emit(ev, payload) { emitted.push({ scope: 'global', ev, payload }); },
    to(room) { return { emit(ev, payload) { emitted.push({ scope: room, ev, payload }); } }; },
  };

  setAuthDepsForTest({
    db: {
      users: { async getByIdWithRelations() { return admin; } },
      roles: { async getPermissions() { return ['conversations.view', 'conversations.delete']; } },
      auditLogs: { async create(e) { return e; } },
      conversations: {
        async listWithRelations() {
          return Array.from(convMap.values()).map((cv) => {
            const c = contacts.get(cv.contact_id) || {};
            return { ...cv, contato_nome: c.nome, telefone: c.telefone, wa_id: c.wa_id };
          });
        },
        async getById(id) { return convMap.get(String(id)) || null; },
        async listByContactId(cid) {
          return Array.from(convMap.values()).filter((cv) => String(cv.contact_id) === String(cid));
        },
        async removeCascade(id) {
          const cur = convMap.get(String(id));
          if (!cur) return null;
          convMap.delete(String(id));
          return { deleted: true, contact_id: cur.contact_id, deleted_messages: 2, deleted_history: 1, media_paths: [] };
        },
      },
    },
    auth: {
      async verifySessionCookie() { return { uid: admin.id }; },
      async verifyIdToken() { return { uid: admin.id }; },
    },
  });

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/conversations', conversationsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Excluir cv_1 remove TODAS as conversas de c_sraudi (cv_1, cv_2, cv_3) preservando contato e c_other
    const rDel = await fetch(`${baseUrl}/api/conversations/cv_1`, {
      method: 'DELETE',
      headers: { Cookie: `${COOKIE_NAME}=fake-session` },
    });
    const delData = await rDel.json();
    assert.equal(rDel.status, 200);
    assert.equal(delData.deleted_conversations, 3);
    assert.equal(delData.deleted_messages, 6);
    assert.equal(convMap.has('cv_1'), false);
    assert.equal(convMap.has('cv_2'), false);
    assert.equal(convMap.has('cv_3'), false);
    assert.equal(contacts.has('c_sraudi'), true, 'Contato deve ser preservado');

    // Lista da Caixa não mostra mais c_sraudi (zero ressurgimento)
    const rList = await fetch(`${baseUrl}/api/conversations?tipo=atendimento`, {
      headers: { Cookie: `${COOKIE_NAME}=fake-session` },
    });
    const listData = await rList.json();
    assert.equal(listData.conversations.some((c) => c.contact_id === 'c_sraudi'), false);
    assert.ok(emitted.some((e) => e.ev === 'conversation:deleted' && Array.isArray(e.payload.deletedIds) && e.payload.deletedIds.length === 3));

    // 2. Com ?escopo=unica remove apenas a conversa específica
    const rSingle = await fetch(`${baseUrl}/api/conversations/cv_other_1?escopo=unica`, {
      method: 'DELETE',
      headers: { Cookie: `${COOKIE_NAME}=fake-session` },
    });
    assert.equal(rSingle.status, 200);
    assert.equal(convMap.has('cv_other_1'), false);
    assert.equal(convMap.has('cv_other_2'), true);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
