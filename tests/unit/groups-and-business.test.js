'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const cookieParser = require('cookie-parser');

const wa = require('../../src/wa');
const engine = require('../../src/automations/engine');
const { setAuthDepsForTest, COOKIE_NAME } = require('../../src/middleware/auth');
const conversationsRouter = require('../../src/routes/conversations');
const contactsRouter = require('../../src/routes/contacts');

const JS_DIR = path.resolve(__dirname, '../../public/js');

afterEach(() => {
  wa.setDbForTest(null);
  wa.setIo(null);
  wa.setTestOverrides(null);
  setAuthDepsForTest(null);
  global.__io = undefined;
});

function setupWaMock() {
  const contacts = new Map();
  const conversations = new Map();
  const messages = [];
  const emitted = [];
  let seq = 1;

  const mockDb = {
    departments: { async getDefaultId() { return 'atendimento'; } },
    automations: { async list() { return []; } },
    contacts: {
      async listWithDepartments() { return Array.from(contacts.values()); },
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

  wa.setDbForTest(mockDb);
  wa.setIo({
    emit(ev, payload) { emitted.push({ scope: 'global', ev, payload }); },
    to(room) { return { emit(ev, payload) { emitted.push({ scope: room, ev, payload }); } }; },
  });

  return { mockDb, contacts, conversations, messages, emitted };
}

test('wa: contato Business com verifiedBizName (mesmo sem pushName) salva nome/is_business e sincroniza @lid via telefone', async () => {
  const { contacts } = setupWaMock();

  // 1. Mensagem de conta Business sem pushName, apenas verifiedBizName
  await wa.handleIncomingMessage({
    key: {
      remoteJid: '59047982162078@lid',
      remoteJidAlt: '5521950000192@s.whatsapp.net',
      id: 'w_biz_1',
      fromMe: false,
    },
    verifiedBizName: 'Loja Oficial JC',
    message: { conversation: 'Seu pedido foi enviado' },
  });

  const saved = Array.from(contacts.values())[0];
  assert.ok(saved, 'Contato Business deve ser criado');
  assert.equal(saved.nome, 'Loja Oficial JC');
  assert.equal(saved.is_business, true);
  assert.equal(saved.business_name, 'Loja Oficial JC');
  assert.equal(saved.telefone, '5521950000192');

  // 2. Contato @lid legado sem nome -> contacts.upsert chega com JID @s.whatsapp.net + verifiedName -> casa por telefone!
  const legacy = await (async () => {
    const c = {
      id: 'c_legacy_biz',
      wa_id: '77777777777777',
      wa_jid: '77777777777777@lid',
      nome: '',
      telefone: '5511940000001',
      is_business: false,
      is_group: false,
    };
    contacts.set(c.id, c);
    return c;
  })();

  await wa.handleContactsUpsert([
    { id: '5511940000001@s.whatsapp.net', verifiedName: 'Banco Exemplo S/A' },
  ]);

  const updated = contacts.get(legacy.id);
  assert.equal(updated.nome, 'Banco Exemplo S/A');
  assert.equal(updated.is_business, true);
  assert.equal(updated.business_name, 'Banco Exemplo S/A');

  // 3. Contato com nome_manual=true NÃO é sobrescrito por verifiedName/notify
  contacts.set('c_manual', {
    id: 'c_manual',
    wa_id: '5511940000002',
    wa_jid: '5511940000002@s.whatsapp.net',
    nome: 'Fornecedor VIP',
    nome_manual: true,
    telefone: '5511940000002',
    is_business: false,
    is_group: false,
  });
  await wa.handleContactsUpsert([
    { id: '5511940000002@s.whatsapp.net', verifiedName: 'Razao Social Ltda' },
  ]);
  assert.equal(contacts.get('c_manual').nome, 'Fornecedor VIP');
  assert.equal(contacts.get('c_manual').business_name, 'Razao Social Ltda');
});

test('wa & engine: grupos @g.us são sincronizados com is_group=true, gravam sender_name e NUNCA disparam automações', async () => {
  const { contacts, conversations, messages } = setupWaMock();
  const engineCalls = [];
  wa.setTestOverrides({
    automationEngine: {
      async processIncomingEvent(payload) { engineCalls.push(payload); },
    },
    groupMetadata: async () => ({
      id: '120363000111222@g.us',
      subject: 'Equipe Técnica JC',
      participants: [{ id: '1@s.whatsapp.net' }, { id: '2@s.whatsapp.net' }, { id: '3@s.whatsapp.net' }],
    }),
  });

  // 1. Sync de grupos participantes via handleGroupsUpsert
  await wa.handleGroupsUpsert([
    {
      id: '120363000111222@g.us',
      subject: 'Equipe Técnica JC',
      participants: [{ id: '1@s.whatsapp.net' }, { id: '2@s.whatsapp.net' }, { id: '3@s.whatsapp.net' }],
    },
  ]);

  const grpContact = Array.from(contacts.values()).find((c) => c.wa_id === '120363000111222@g.us');
  assert.ok(grpContact, 'Grupo deve ser salvo em contacts');
  assert.equal(grpContact.is_group, true);
  assert.equal(grpContact.nome, 'Equipe Técnica JC');
  assert.equal(grpContact.participants_count, 3);

  // 2. Mensagem recebida no grupo -> salva sender_name, marca conversa is_group=true e bot_paused=true, NÃO dispara motor!
  await wa.handleIncomingMessage({
    key: {
      remoteJid: '120363000111222@g.us',
      participant: '5511988887777@s.whatsapp.net',
      id: 'w_grp_msg_1',
      fromMe: false,
    },
    pushName: 'Carlos Técnico',
    message: { conversation: 'Bom dia equipe!' },
  });

  assert.equal(engineCalls.length, 0, 'Mensagens de grupo NUNCA podem disparar automações');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].sender_name, 'Carlos Técnico');
  const grpConv = Array.from(conversations.values())[0];
  assert.equal(grpConv.is_group, true);
  assert.equal(grpConv.bot_paused, true);

  // 3. Engine direto também bloqueia conversa de grupo
  const engRes = await engine.processIncomingEvent(
    {
      isNewConversation: true,
      conversation: { id: 'c_grp', is_group: true, status: 'pendente', bot_paused: false },
      contact: { id: 'ct_grp', is_group: true, wa_jid: '120363000111222@g.us' },
      message: { direction: 'incoming', content: 'Oi' },
      now: Date.now(),
    },
    {
      dryRun: true,
      rules: [{ id: 'r1', nome: 'Menu', ativo: true, evento: 'first_message', acoes: [{ tipo: 'send_message', mensagem: 'Oi' }] }],
      settings: { habilitado: true, horario_atendimento: { habilitado: false } },
      departments: [{ id: 'atendimento', nome: 'Atendimento' }],
    }
  );
  assert.equal(engRes.executed, false);
  assert.equal(engRes.outboundMessages.length, 0);
});

test('REST API: /api/conversations separa atendimento de grupos, POST /group abre grupo e /api/contacts oculta @newsletter', async () => {
  const users = new Map([
    ['u_admin', { id: 'u_admin', uid: 'u_admin', nome: 'Admin', cargo_id: 'admin', departamento_id: 'atendimento', ativo: true, cargo_nivel: 3 }],
    ['u_atend', { id: 'u_atend', uid: 'u_atend', nome: 'Atend', cargo_id: 'atendente', departamento_id: 'atendimento', ativo: true, cargo_nivel: 1 }],
  ]);
  const contacts = new Map([
    ['c_ind', { id: 'c_ind', wa_id: '5511999990001', wa_jid: '5511999990001@s.whatsapp.net', nome: 'Loja X', is_business: true, is_group: false }],
    ['c_grp', { id: 'c_grp', wa_id: '120363999@g.us', wa_jid: '120363999@g.us', nome: 'Grupo TI', group_subject: 'Grupo TI', participants_count: 5, is_group: true }],
    ['c_news', { id: 'c_news', wa_id: '120363404701403742@newsletter', wa_jid: '120363404701403742@newsletter', nome: '', is_group: false }],
  ]);
  const conversations = new Map([
    ['conv_ind', { id: 'conv_ind', contact_id: 'c_ind', departamento_id: 'atendimento', status: 'pendente', is_group: false, contato_nome: 'Loja X', wa_id: '5511999990001' }],
    ['conv_grp', { id: 'conv_grp', contact_id: 'c_grp', departamento_id: 'atendimento', status: 'pendente', is_group: true, contato_nome: 'Grupo TI', wa_id: '120363999@g.us' }],
  ]);

  const db = {
    users: { async getByIdWithRelations(id) { return users.get(id) || null; } },
    roles: { async getPermissions() { return ['conversations.view', 'contacts.view']; } },
    departments: { async getDefaultId() { return 'atendimento'; } },
    contacts: {
      async listWithDepartments() { return Array.from(contacts.values()); },
      async getById(id) { return contacts.get(id) || null; },
    },
    conversations: {
      async listWithRelations() { return Array.from(conversations.values()); },
      async findOpenByContactId(cid) {
        for (const cv of conversations.values()) if (cv.contact_id === cid) return cv;
        return null;
      },
      async getByIdWithRelations(id) { return conversations.get(id) || null; },
      async create(data) {
        const cv = { id: 'conv_new_grp', ...data };
        conversations.set(cv.id, cv);
        return cv;
      },
    },
  };

  setAuthDepsForTest({
    db,
    auth: {
      async verifySessionCookie(tok) { return { uid: tok }; },
      async verifyIdToken(tok) { return { uid: tok }; },
    },
  });

  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/conversations', conversationsRouter);
  app.use('/api/contacts', contactsRouter);

  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const get = async (url, tok = 'u_atend') => {
      const r = await fetch(`${base}${url}`, { headers: { Cookie: `${COOKIE_NAME}=${tok}` } });
      return { status: r.status, json: await r.json() };
    };
    const post = async (url, body, tok = 'u_atend') => {
      const r = await fetch(`${base}${url}`, {
        method: 'POST',
        headers: { Cookie: `${COOKIE_NAME}=${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() };
    };

    // Padrão GET /api/conversations retorna APENAS atendimento individual (sem grupos)
    const caixaRes = await get('/api/conversations');
    assert.equal(caixaRes.status, 200);
    assert.deepEqual(caixaRes.json.conversations.map((c) => c.id), ['conv_ind']);

    // ?tipo=grupos retorna APENAS grupos
    const gruposRes = await get('/api/conversations?tipo=grupos');
    assert.equal(gruposRes.status, 200);
    assert.deepEqual(gruposRes.json.conversations.map((c) => c.id), ['conv_grp']);

    // POST /api/conversations/group abre conversa do grupo
    const openGrp = await post('/api/conversations/group', { contact_id: 'c_grp' });
    assert.equal(openGrp.status, 200);
    assert.equal(openGrp.json.conversation.id, 'conv_grp');

    // GET /api/contacts filtra @newsletter e separa tipo=individual vs tipo=grupos
    const allContacts = await get('/api/contacts');
    assert.equal(allContacts.status, 200);
    assert.deepEqual(allContacts.json.contacts.map((c) => c.id).sort(), ['c_grp', 'c_ind']);

    const onlyGroups = await get('/api/contacts?tipo=grupos');
    assert.deepEqual(onlyGroups.json.contacts.map((c) => c.id), ['c_grp']);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('frontend: chat-helpers formata grupo sem telefone, groups.js lista grupos separados e chat.js mostra remetente do grupo', async () => {
  const elements = {};
  const createEl = (tag = 'div', id = '') => {
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      id,
      value: '',
      children: [],
      style: {},
      className: '',
      dataset: {},
      classList: {
        add: (...n) => n.forEach((x) => classes.add(x)),
        remove: (...n) => n.forEach((x) => classes.delete(x)),
        contains: (x) => classes.has(x),
        toggle: (x, f) => { if (f === undefined) { classes.has(x) ? classes.delete(x) : classes.add(x); } else if (f) classes.add(x); else classes.delete(x); },
      },
      setAttribute() {},
      getAttribute() { return null; },
      appendChild(c) { el.children.push(c); return c; },
      addEventListener() {},
      querySelectorAll() { return []; },
      querySelector() { return null; },
    };
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._t !== undefined && !el._h ? String(el._t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : (el._h || ''); },
      set(v) { el._h = String(v); el._t = undefined; el.children = []; },
    });
    Object.defineProperty(el, 'textContent', {
      get() { return el._t || ''; },
      set(v) { el._t = v == null ? '' : String(v); el._h = ''; },
    });
    return el;
  };
  const getEl = (id) => { if (!elements[id]) elements[id] = createEl('div', id); return elements[id]; };
  const document = { getElementById: getEl, createElement: (t) => createEl(t), querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  const windowObj = { document };
  const navCalls = [];
  windowObj.app = { usuario: { id: 'u1', cargo_nivel: 3 }, secaoAtual: 'grupos', mostrarSecao(s) { navCalls.push(s); } };
  windowObj.socketIO = { joinConversation() {}, leaveConversation() {} };
  windowObj.api = async (url) => {
    if (url.startsWith('/api/contacts')) {
      return {
        contacts: [
          { id: 'c_grp', wa_id: '120363999@g.us', nome: 'Grupo Suporte', group_subject: 'Grupo Suporte', participants_count: 8, is_group: true },
          { id: 'c_grp_dup', wa_id: '120363999@g.us', wa_jid: '120363999@g.us', nome: 'Grupo do WhatsApp', group_subject: 'Grupo do WhatsApp', participants_count: null, is_group: true },
        ],
      };
    }
    if (url.startsWith('/api/conversations?tipo=grupos')) {
      return { conversations: [{ id: 'conv_grp', contact_id: 'c_grp', is_group: true, contato_nome: 'Grupo Suporte', participants_count: 8, ultimo_atendimento_em: Date.now() }] };
    }
    if (url === '/api/conversations/group') {
      return { conversation: { id: 'conv_grp', contact_id: 'c_grp', is_group: true, contato_nome: 'Grupo Suporte', participants_count: 8 } };
    }
    if (url.startsWith('/api/messages?')) {
      return { messages: [{ id: 'm1', direction: 'incoming', content: 'Oi pessoal', sender_name: 'Ana Técnica', criado_em: Date.now() }] };
    }
    return { departments: [], quickReplies: [] };
  };

  const sandbox = { window: windowObj, document, console: { log() {}, warn() {}, error() {} }, alert() {}, confirm: () => true, URLSearchParams, encodeURIComponent, Date, Promise, Set, Map };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(JS_DIR, 'chat-helpers.js'), 'utf8'), sandbox, { filename: 'chat-helpers.js' });
  vm.runInContext(fs.readFileSync(path.join(JS_DIR, 'chat.js'), 'utf8'), sandbox, { filename: 'chat.js' });
  vm.runInContext(fs.readFileSync(path.join(JS_DIR, 'groups.js'), 'utf8'), sandbox, { filename: 'groups.js' });

  const grpDisp = windowObj.chatHelpers.getContactDisplay({ is_group: true, nome: 'Grupo Suporte', wa_id: '120363999@g.us', participants_count: 8 });
  assert.equal(grpDisp.title, 'Grupo Suporte');
  assert.equal(grpDisp.isGroup, true);
  assert.match(grpDisp.subtitle, /8 participantes/);

  await windowObj.grupos.carregar();
  assert.equal(windowObj.grupos._lista.length, 1, 'Deve deduplicar contatos de grupo com o mesmo wa_jid');
  assert.match(getEl('listaGrupos').innerHTML, /Grupo Suporte/);
  assert.match(getEl('listaGrupos').innerHTML, /grupos\.abrirIdx\(0\)/);

  await windowObj.grupos.abrirIdx(0);
  assert.equal(windowObj.chat.conversaAtual.is_group, true);
  assert.match(getEl('listaMensagens').children[0].innerHTML, /Ana Técnica/);
  assert.equal(getEl('btnToggleBot').classList.contains('hidden'), true, 'Botão de bot deve ficar oculto em grupo');

  navCalls.length = 0;
  windowObj.chat.voltar();
  assert.deepEqual(navCalls, ['grupos']);
});
