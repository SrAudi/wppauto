'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');

const { setAuthDepsForTest, COOKIE_NAME } = require('../../src/middleware/auth');
const automationsRouter = require('../../src/routes/automations');
const conversationsRouter = require('../../src/routes/conversations');
const messagesRouter = require('../../src/routes/messages');
const wa = require('../../src/wa');

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setAuthDepsForTest(null);
  global.__io = undefined;
  if (typeof conversationsRouter.setUploadDirForTest === 'function') {
    conversationsRouter.setUploadDirForTest(null);
  }
  wa.setTestOverrides(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignora */ }
  }
});

function createIoRecorder() {
  const globalEmits = [];
  const roomEmits = [];
  const io = {
    emit(event, payload) { globalEmits.push({ event, payload }); },
    to(room) {
      return { emit(event, payload) { roomEmits.push({ room, event, payload }); } };
    },
  };
  return { io, globalEmits, roomEmits };
}

function createEnv() {
  const users = new Map([
    ['u_admin', { id: 'u_admin', uid: 'u_admin', nome: 'Admin', email: 'a@x', cargo_id: 'admin', departamento_id: 'atendimento', ativo: true, cargo_nome: 'Administrador', cargo_nivel: 3 }],
    ['u_sup', { id: 'u_sup', uid: 'u_sup', nome: 'Sup', email: 's@x', cargo_id: 'supervisor', departamento_id: 'suporte', ativo: true, cargo_nome: 'Supervisor', cargo_nivel: 2 }],
    ['u_atend', { id: 'u_atend', uid: 'u_atend', nome: 'Atend', email: 't@x', cargo_id: 'atendente', departamento_id: 'suporte', ativo: true, cargo_nome: 'Atendente', cargo_nivel: 1 }],
  ]);

  const rolePermissions = new Map([
    ['admin', [
      'automations.view', 'automations.manage', 'conversations.view', 'conversations.assign',
      'conversations.transfer', 'conversations.close', 'conversations.delete',
    ]],
    ['supervisor', [
      'conversations.view', 'conversations.assign', 'conversations.transfer', 'conversations.close',
    ]],
    ['atendente', [
      'conversations.view', 'conversations.transfer', 'conversations.close',
    ]],
  ]);

  const departments = new Map([
    ['atendimento', { id: 'atendimento', nome: 'Atendimento Geral', descricao: 'Triagem' }],
    ['suporte', { id: 'suporte', nome: 'Suporte Técnico', descricao: 'TI' }],
    ['financeiro', { id: 'financeiro', nome: 'Financeiro', descricao: 'Boletos' }],
  ]);

  const contacts = new Map([
    ['cont_1', { id: 'cont_1', wa_id: '5511999990001', nome: 'Maria', telefone: '5511999990001', departamento_id: 'atendimento', anotacoes: '' }],
  ]);

  const conversations = new Map([
    ['conv_1', {
      id: 'conv_1',
      contact_id: 'cont_1',
      departamento_id: 'suporte',
      assigned_user_id: 'u_atend',
      status: 'em_atendimento',
      bot_paused: true,
      triage_state: { active: true, step_id: 'menu_principal' },
      ultimo_atendimento_em: 1700000000000,
    }],
    ['conv_open', {
      id: 'conv_open',
      contact_id: 'cont_1',
      departamento_id: 'suporte',
      assigned_user_id: null,
      status: 'pendente',
      bot_paused: true,
      triage_state: null,
      ultimo_atendimento_em: 1700000000000,
    }],
  ]);

  const automations = new Map();
  let settings = {
    id: 'global',
    habilitado: true,
    pausar_quando_atribuida: true,
    fuso_horario: 'America/Sao_Paulo',
    cooldown_fora_horario_min: 60,
    horario_atendimento: {
      habilitado: false,
      dias: {
        '0': { ativo: false, inicio: '08:00', fim: '12:00' },
        '1': { ativo: true, inicio: '08:00', fim: '18:00' },
        '2': { ativo: true, inicio: '08:00', fim: '18:00' },
        '3': { ativo: true, inicio: '08:00', fim: '18:00' },
        '4': { ativo: true, inicio: '08:00', fim: '18:00' },
        '5': { ativo: true, inicio: '08:00', fim: '18:00' },
        '6': { ativo: true, inicio: '08:00', fim: '12:00' },
      },
    },
    atualizado_em: 1700000000000,
  };
  const automationLogs = [
    { id: 'log_1', conversation_id: 'conv_1', automation_id: 'auto_1', evento: 'first_message', criado_em: 1700000005000 },
  ];
  const history = [];
  const auditLogs = [];
  let mediaPathsToDelete = [];
  let seq = 1;

  const db = {
    users: {
      async getById(id) { return users.get(id) || null; },
      async getByIdWithRelations(id) { return users.get(id) || null; },
    },
    roles: {
      async getPermissions(roleId) { return rolePermissions.get(roleId) || []; },
    },
    departments: {
      async list() { return Array.from(departments.values()); },
      async getById(id) { return departments.get(id) || null; },
      async getDefaultId() { return 'atendimento'; },
    },
    contacts: {
      async getById(id) { return contacts.get(id) || null; },
      async update(id, patch) {
        const cur = contacts.get(id);
        if (!cur) return null;
        const next = { ...cur, ...patch };
        contacts.set(id, next);
        return next;
      },
    },
    messages: {
      async create(d) {
        const m = { id: `msg_${seq++}`, ...d };
        return m;
      },
      async update(id, patch) {
        return { id, ...patch };
      },
      async getByIdWithUser(id) {
        return { id, conversation_id: 'conv_open', direction: 'outgoing', content: 'Oi', status: 'entregue' };
      },
    },
    conversations: {
      async getById(id) { return conversations.get(id) ? { ...conversations.get(id) } : null; },
      async update(id, fields) {
        const cur = conversations.get(id);
        if (!cur) return null;
        const next = { ...cur, ...fields };
        conversations.set(id, next);
        return { ...next };
      },
      async addHistory({ conversation_id, user_id = null, action, criado_em }) {
        const row = {
          id: `hist_${seq++}`,
          conversation_id: String(conversation_id),
          user_id: user_id ?? null,
          action: String(action || 'atualizar'),
          criado_em: criado_em ?? Date.now(),
        };
        history.push(row);
        return row;
      },
      async removeCascade(id) {
        if (!conversations.has(id)) return null;
        conversations.delete(id);
        return { deleted_messages: 3, deleted_history: 1, media_paths: [...mediaPathsToDelete] };
      },
    },
    automations: {
      async list({ onlyActive = false } = {}) {
        const rows = Array.from(automations.values())
          .filter((a) => !onlyActive || a.ativo === true)
          .sort((a, b) => Number(a.prioridade || 0) - Number(b.prioridade || 0));
        return rows.map((r) => ({ ...r }));
      },
      async getById(id) { return automations.get(id) ? { ...automations.get(id) } : null; },
      async create(data) {
        const id = `auto_${seq++}`;
        const row = { id, criado_em: Date.now(), atualizado_em: Date.now(), ...data };
        automations.set(id, row);
        return { ...row };
      },
      async update(id, fields) {
        const cur = automations.get(id);
        if (!cur) return null;
        const next = { ...cur, ...fields, atualizado_em: Date.now() };
        automations.set(id, next);
        return { ...next };
      },
      async remove(id) {
        if (!automations.has(id)) return false;
        automations.delete(id);
        return true;
      },
      async reorder(ids) {
        let prio = 10;
        for (const id of ids) {
          if (automations.has(id)) {
            automations.get(id).prioridade = prio;
            prio += 10;
          }
        }
        return this.list();
      },
    },
    automationSettings: {
      async get() { return JSON.parse(JSON.stringify(settings)); },
      async save(patch) {
        settings = { ...settings, ...patch, atualizado_em: Date.now() };
        return JSON.parse(JSON.stringify(settings));
      },
    },
    automationLogs: {
      async list({ limit = 100, conversationId, automationId } = {}) {
        let rows = [...automationLogs];
        if (conversationId) rows = rows.filter((r) => r.conversation_id === conversationId);
        if (automationId) rows = rows.filter((r) => r.automation_id === automationId);
        return rows.slice(0, limit);
      },
      async create(entry) {
        const row = { id: `log_${seq++}`, ...entry };
        automationLogs.unshift(row);
        return row;
      },
    },
    auditLogs: {
      async create(entry) {
        auditLogs.push(entry);
        return entry;
      },
    },
  };

  setAuthDepsForTest({
    db,
    auth: {
      async verifySessionCookie(token) {
        if (!users.has(token)) throw new Error('invalid');
        return { uid: token };
      },
      async verifyIdToken(token) {
        if (!users.has(token)) throw new Error('invalid');
        return { uid: token };
      },
    },
  });

  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/automations', automationsRouter);
  app.use('/api/conversations', conversationsRouter);
  app.use('/api/messages', messagesRouter);

  return {
    app, db, contacts, conversations, automations, automationLogs, history, auditLogs,
    setMediaPathsToDelete(list) { mediaPathsToDelete = list; },
  };
}

async function withServer(app, fn) {
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

async function reqJson(baseUrl, method, urlPath, token, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      Cookie: `${COOKIE_NAME}=${token}`,
      'Content-Type': 'application/json',
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('RBAC e CRUD completo de /api/automations + reorder + validação de regex', async () => {
  const env = createEnv();

  await withServer(env.app, async (base) => {
    // Atendente e supervisor sem permissão recebem 403
    const rAtend = await reqJson(base, 'GET', '/api/automations', 'u_atend');
    assert.equal(rAtend.status, 403);
    const rSup = await reqJson(base, 'POST', '/api/automations', 'u_sup', { nome: 'X' });
    assert.equal(rSup.status, 403);

    // Regex inválida retorna 400
    const badRegex = await reqJson(base, 'POST', '/api/automations', 'u_admin', {
      nome: 'Quebrada',
      evento: 'message_received',
      condicoes: { match_type: 'regex', valores: ['[unclosed'] },
      acoes: [{ tipo: 'send_message', mensagem: 'oi' }],
    });
    assert.equal(badRegex.status, 400);

    // Criar 2 regras válidas
    const c1 = await reqJson(base, 'POST', '/api/automations', 'u_admin', {
      nome: 'Regra 1',
      evento: 'message_received',
      prioridade: 10,
      condicoes: { match_type: 'contains', valores: ['boleto'] },
      acoes: [{ tipo: 'route_department', departamento_id: 'financeiro' }],
    });
    assert.equal(c1.status, 201);
    assert.ok(c1.json.automation.id);

    const c2 = await reqJson(base, 'POST', '/api/automations', 'u_admin', {
      nome: 'Regra 2',
      evento: 'first_message',
      prioridade: 20,
      acoes: [{ tipo: 'send_message', mensagem: 'Olá {{nome}}!' }],
    });
    assert.equal(c2.status, 201);

    // Reorder inverte prioridades
    const reordered = await reqJson(base, 'POST', '/api/automations/reorder', 'u_admin', {
      ids: [c2.json.automation.id, c1.json.automation.id],
    });
    assert.equal(reordered.status, 200);
    assert.equal(reordered.json.automations[0].id, c2.json.automation.id);

    // PUT atualiza ativo e nome
    const upd = await reqJson(base, 'PUT', `/api/automations/${c1.json.automation.id}`, 'u_admin', {
      nome: 'Regra Financeiro',
      ativo: false,
      evento: 'message_received',
      condicoes: { match_type: 'contains', valores: ['boleto', 'pix'] },
      acoes: [{ tipo: 'route_department', departamento_id: 'financeiro' }],
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.json.automation.ativo, false);
    assert.equal(upd.json.automation.nome, 'Regra Financeiro');

    // DELETE remove regra
    const del = await reqJson(base, 'DELETE', `/api/automations/${c1.json.automation.id}`, 'u_admin');
    assert.equal(del.status, 200);

    const list = await reqJson(base, 'GET', '/api/automations', 'u_admin');
    assert.equal(list.status, 200);
    assert.equal(list.json.automations.length, 1);
    assert.ok(env.auditLogs.some((a) => a.action === 'CREATE_AUTOMATION'));
    assert.ok(env.auditLogs.some((a) => a.action === 'DELETE_AUTOMATION'));
  });
});

test('POST /api/automations/generate-triage, /settings, /logs e /simulate dry-run multi-turno', async () => {
  const env = createEnv();

  await withServer(env.app, async (base) => {
    // Generate triage cria Menu Principal + Aviso Fora do Horário (parar_fluxo: false)
    const gen = await reqJson(base, 'POST', '/api/automations/generate-triage', 'u_admin', {});
    assert.equal(gen.status, 201);
    assert.equal(gen.json.created.length, 2);
    const ooh = gen.json.created.find((r) => r.evento === 'out_of_hours');
    assert.ok(ooh);
    assert.equal(ooh.parar_fluxo, false);

    // Settings GET/PUT
    const sGet = await reqJson(base, 'GET', '/api/automations/settings', 'u_admin');
    assert.equal(sGet.status, 200);
    assert.equal(sGet.json.settings.habilitado, true);

    const sPut = await reqJson(base, 'PUT', '/api/automations/settings', 'u_admin', {
      habilitado: true,
      cooldown_fora_horario_min: 30,
      fuso_horario: 'America/Sao_Paulo',
      horario_atendimento: { habilitado: true, dias: sGet.json.settings.horario_atendimento.dias },
    });
    assert.equal(sPut.status, 200);
    assert.equal(sPut.json.settings.cooldown_fora_horario_min, 30);

    // Logs
    const logs = await reqJson(base, 'GET', '/api/automations/logs', 'u_admin');
    assert.equal(logs.status, 200);
    assert.equal(logs.json.logs.length, 1);

    // Simulate 2 turnos em memória (zero escrita em logs/conversations)
    const initialLogCount = env.automationLogs.length;
    const sim1 = await reqJson(base, 'POST', '/api/automations/simulate', 'u_admin', {
      message: 'Oi',
      isNewConversation: true,
      simulateOutOfHours: false,
      contact: { nome: 'Carlos', telefone: '5511999990009' },
    });
    assert.equal(sim1.status, 200);
    assert.equal(sim1.json.result.outboundMessages.length, 1);
    assert.equal(sim1.json.result.resultingConversation.triage_state.active, true);

    const sim2 = await reqJson(base, 'POST', '/api/automations/simulate', 'u_admin', {
      message: '1',
      isNewConversation: false,
      simulateOutOfHours: false,
      conversation: sim1.json.result.resultingConversation,
      contact: { nome: 'Carlos', telefone: '5511999990009' },
    });
    assert.equal(sim2.status, 200);
    assert.equal(sim2.json.result.resultingConversation.triage_state, null);
    assert.equal(env.automationLogs.length, initialLogCount, 'Simulação não pode gravar logs no banco');
  });
});

test('POST /conversations/:id/department, /bot (com 400 conversa_atribuida) e /close limpa triagem', async () => {
  const env = createEnv();
  const ioRec = createIoRecorder();
  global.__io = ioRec.io;

  await withServer(env.app, async (base) => {
    // Atendente transfere sua própria conversa (conv_1) para financeiro
    const tr = await reqJson(base, 'POST', '/api/conversations/conv_1/department', 'u_atend', {
      departamento_id: 'financeiro',
    });
    assert.equal(tr.status, 200);
    assert.equal(tr.json.conversation.departamento_id, 'financeiro');
    assert.equal(tr.json.conversation.assigned_user_id, null);
    assert.equal(tr.json.conversation.status, 'pendente');
    assert.equal(tr.json.conversation.triage_state, null);
    assert.equal(tr.json.conversation.bot_paused, true);
    // Preserva contact.departamento_id
    assert.equal(env.contacts.get('cont_1').departamento_id, 'atendimento');
    assert.ok(env.history.some((h) => h.action === 'transferir_departamento' && h.user_id === 'u_atend'));
    assert.ok(env.auditLogs.some((a) => a.action === 'CHANGE_DEPARTMENT'));
    assert.ok(ioRec.globalEmits.some((e) => e.event === 'conversation:updated' && e.payload.departamento_id === 'financeiro'));

    // POST /bot sem boolean paused -> 400
    const badBot = await reqJson(base, 'POST', '/api/conversations/conv_open/bot', 'u_atend', {});
    assert.equal(badBot.status, 400);

    // Departamento inexistente -> 400
    const badDept = await reqJson(base, 'POST', '/api/conversations/conv_open/department', 'u_admin', {
      departamento_id: 'nao_existe',
    });
    assert.equal(badDept.status, 400);

    // Retomar bot em conversa pendente não atribuída (conv_open) por atendente do setor -> 200
    const resumeOk = await reqJson(base, 'POST', '/api/conversations/conv_open/bot', 'u_atend', { paused: false });
    assert.equal(resumeOk.status, 200);
    assert.equal(resumeOk.json.conversation.bot_paused, false);

    // Retomar bot em conversa atribuída -> 400 conversa_atribuida
    await env.db.conversations.update('conv_open', { assigned_user_id: 'u_atend', status: 'em_atendimento', bot_paused: true });
    const resumeErr = await reqJson(base, 'POST', '/api/conversations/conv_open/bot', 'u_atend', { paused: false });
    assert.equal(resumeErr.status, 400);
    assert.equal(resumeErr.json.error, 'conversa_atribuida');

    // Close limpa triage_state e bot_paused
    await env.db.conversations.update('conv_open', { triage_state: { active: true }, bot_paused: true });
    const closed = await reqJson(base, 'POST', '/api/conversations/conv_open/close', 'u_atend', {});
    assert.equal(closed.status, 200);
    const afterClose = await env.db.conversations.getById('conv_open');
    assert.equal(afterClose.triage_state, null);
    assert.equal(afterClose.bot_paused, false);
  });
});

test('DELETE /api/conversations/:id exige permissão, faz cascade delete, remove mídia segura (bloqueia ../) e preserva contato', async () => {
  const env = createEnv();
  const ioRec = createIoRecorder();
  global.__io = ioRec.io;

  const uploadDir = makeTempDir('wpp-del-uploads-');
  const outsideDir = makeTempDir('wpp-del-outside-');
  const safeFile = path.join(uploadDir, 'legit.ogg');
  const encodedFile = path.join(uploadDir, 'foto teste.jpg');
  const outsideFile = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(safeFile, 'audio-bytes');
  fs.writeFileSync(encodedFile, 'img-bytes');
  fs.writeFileSync(outsideFile, 'do-not-touch');

  conversationsRouter.setUploadDirForTest(uploadDir);
  const relTraversal = path.relative(uploadDir, outsideFile);
  env.setMediaPathsToDelete([
    '/api/uploads/legit.ogg',
    '/api/uploads/foto%20teste.jpg?v=1',
    '/api/uploads/..%2Fsecret.txt',
    '/etc/passwd',
    relTraversal,
    '../outside-nope.bin',
  ]);

  await withServer(env.app, async (base) => {
    // Atendente sem conversations.delete -> 403
    const forbidden = await reqJson(base, 'DELETE', '/api/conversations/conv_1', 'u_atend');
    assert.equal(forbidden.status, 403);
    assert.ok(env.conversations.has('conv_1'));

    // Admin apaga com sucesso
    const ok = await reqJson(base, 'DELETE', '/api/conversations/conv_1', 'u_admin');
    assert.equal(ok.status, 200);
    assert.equal(ok.json.deleted_messages, 3);
    assert.equal(env.conversations.has('conv_1'), false);
    assert.ok(env.contacts.has('cont_1'), 'Contato deve ser preservado');
    assert.equal(fs.existsSync(safeFile), false, 'Arquivo /api/uploads/legit.ogg deve ser removido');
    assert.equal(fs.existsSync(encodedFile), false, 'Arquivo /api/uploads/foto%20teste.jpg deve ser removido');
    assert.equal(fs.existsSync(outsideFile), true, 'Path traversal fora de UPLOAD_DIR NUNCA deve ser removido');
    assert.ok(env.auditLogs.some((a) => a.action === 'DELETE_CONVERSATION'));
    assert.ok(ioRec.globalEmits.some((e) => e.event === 'conversation:deleted' && e.payload.conversationId === 'conv_1'));
    assert.ok(ioRec.roomEmits.some((e) => e.room === 'conv_1' && e.event === 'conversation:deleted'));
  });
});

test('POST /api/messages pausa bot em conversa com automação ativa e emite conversation:updated', async () => {
  const env = createEnv();
  const ioRec = createIoRecorder();
  global.__io = ioRec.io;
  env.conversations.set('conv_open', {
    ...env.conversations.get('conv_open'),
    bot_paused: false,
    triage_state: { active: true, step_id: 'menu_principal' },
  });
  wa.setTestOverrides({
    isConnected: () => true,
    sendMessage: async () => ({ key: { id: 'wa_manual_1' } }),
  });

  await withServer(env.app, async (base) => {
    const res = await reqJson(base, 'POST', '/api/messages', 'u_admin', {
      conversationId: 'conv_open',
      content: 'Olá, assumi seu atendimento!',
      type: 'text',
    });
    assert.equal(res.status, 201);
    const updated = await env.db.conversations.getById('conv_open');
    assert.equal(updated.bot_paused, true);
    assert.equal(updated.triage_state, null);
    assert.ok(
      ioRec.globalEmits.some((e) => e.event === 'conversation:updated' && e.payload.conversationId === 'conv_open' && e.payload.bot_paused === true && e.payload.triage_active === false),
      'POST /api/messages deve emitir conversation:updated ao pausar bot'
    );
  });
});

test('server.js retorna JSON 404 para rotas /api/* inexistentes (GET e POST) e automations valida opções de menu/triage_step', async () => {
  const serverModule = require('../../src/server');
  await withServer(serverModule.app, async (base) => {
    const g404 = await fetch(`${base}/api/rota-inexistente-teste`);
    assert.equal(g404.status, 404);
    const gJson = await g404.json();
    assert.equal(gJson.error, 'rota_nao_encontrada');

    const p404 = await fetch(`${base}/api/rota-inexistente-teste`, { method: 'POST' });
    assert.equal(p404.status, 404);
    const pJson = await p404.json();
    assert.equal(pJson.error, 'rota_nao_encontrada');
  });

  const env = createEnv();
  await withServer(env.app, async (base) => {
    // next_step sem proximo_step_id -> 400
    const badNext = await reqJson(base, 'POST', '/api/automations', 'u_admin', {
      nome: 'Menu quebrado',
      evento: 'first_message',
      acoes: [{
        tipo: 'start_triage_menu',
        step_id: 'menu_1',
        mensagem: 'Escolha 1',
        opcoes: [{ chave: '1', rotulo: 'Sub', acao_opcao: 'next_step', proximo_step_id: '' }],
      }],
    });
    assert.equal(badNext.status, 400);

    // triage_step sem start_triage_menu -> 400
    const badStep = await reqJson(base, 'POST', '/api/automations', 'u_admin', {
      nome: 'Subetapa sem menu',
      evento: 'triage_step',
      acoes: [{ tipo: 'send_message', mensagem: 'oi' }],
    });
    assert.equal(badStep.status, 400);
  });
});
