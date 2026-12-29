'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const db = require('../../src/db');

function clone(v) {
  if (v === undefined) return undefined;
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(clone);
  const out = {};
  for (const [k, val] of Object.entries(v)) out[k] = clone(val);
  return out;
}

function createMockFirestore() {
  const store = new Map();
  const batchSizes = [];
  const ensureCol = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  };
  const makeSnap = (c, id, raw) => ({
    id,
    exists: raw !== undefined,
    ref: makeRef(c, id),
    data: () => (raw !== undefined ? clone(raw) : undefined),
  });
  function makeRef(c, id) {
    const docId = id ? String(id) : crypto.randomUUID();
    return {
      collectionName: c,
      id: docId,
      async get() { return makeSnap(c, docId, ensureCol(c).get(docId)); },
      async set(data) { ensureCol(c).set(docId, clone(data)); },
      async update(patch) {
        const col = ensureCol(c);
        if (!col.has(docId)) throw new Error(`Not found: ${c}/${docId}`);
        col.set(docId, { ...clone(col.get(docId)), ...clone(patch) });
      },
      async delete() { ensureCol(c).delete(docId); },
    };
  }
  function makeQuery(c, state = { wheres: [], orderBys: [], limitCount: null }) {
    const check = (next) => {
      if (next.wheres.length > 1 || next.orderBys.length > 1 || (next.wheres.length > 0 && next.orderBys.length > 0)) {
        throw new Error(`Composite query forbidden on ${c}`);
      }
    };
    return {
      where(field, op, value) {
        const next = { ...state, wheres: [...state.wheres, { field, op, value }] };
        check(next);
        return makeQuery(c, next);
      },
      orderBy(field, direction = 'asc') {
        const next = { ...state, orderBys: [...state.orderBys, { field, direction }] };
        check(next);
        return makeQuery(c, next);
      },
      limit(n) { return makeQuery(c, { ...state, limitCount: n }); },
      async get() {
        let docs = Array.from(ensureCol(c).entries()).map(([id, data]) => makeSnap(c, id, data));
        for (const w of state.wheres) {
          docs = docs.filter((d) => (w.op === '==' ? d.data()[w.field] === w.value : true));
        }
        for (const ob of state.orderBys) {
          const f = ob.direction === 'desc' ? -1 : 1;
          docs.sort((a, b) => {
            const av = a.data()[ob.field];
            const bv = b.data()[ob.field];
            if (av === bv) return 0;
            return av > bv ? f : -f;
          });
        }
        if (state.limitCount != null) docs = docs.slice(0, state.limitCount);
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
  }
  return {
    store,
    batchSizes,
    collection: (c) => ({
      doc: (id) => makeRef(c, id),
      async add(data) { const r = makeRef(c); await r.set(data); return r; },
      where: (f, o, v) => makeQuery(c).where(f, o, v),
      orderBy: (f, d) => makeQuery(c).orderBy(f, d),
      limit: (n) => makeQuery(c).limit(n),
      get: () => makeQuery(c).get(),
    }),
    batch() {
      const ops = [];
      return {
        set(ref, data) { ops.push({ type: 'set', ref, data: clone(data) }); },
        update(ref, patch) { ops.push({ type: 'update', ref, patch: clone(patch) }); },
        delete(ref) { ops.push({ type: 'delete', ref }); },
        async commit() {
          batchSizes.push(ops.length);
          for (const op of ops) {
            if (op.type === 'set') await op.ref.set(op.data);
            else if (op.type === 'update') await op.ref.update(op.patch);
            else if (op.type === 'delete') await op.ref.delete();
          }
        },
      };
    },
    async runTransaction(fn) {
      const pending = [];
      const tx = {
        async get(ref) { return ref.get(); },
        set(ref, data) { pending.push(() => ref.set(data)); },
        update(ref, patch) { pending.push(() => ref.update(patch)); },
        delete(ref) { pending.push(() => ref.delete()); },
      };
      const res = await fn(tx);
      for (const p of pending) await p();
      return res;
    },
  };
}

function createMockAuth() {
  return {
    async getUserByEmail() { const e = new Error('not found'); e.code = 'auth/user-not-found'; throw e; },
    async createUser({ email, displayName }) { return { uid: 'uid_admin', email, displayName }; },
  };
}

afterEach(() => {
  db.setDepsForTest(null);
});

test('COLLECTIONS inclui automations, automation_settings e automation_logs e init() faz migração aditiva de permissões', async () => {
  assert.ok(db.COLLECTIONS.includes('automations'));
  assert.ok(db.COLLECTIONS.includes('automation_settings'));
  assert.ok(db.COLLECTIONS.includes('automation_logs'));

  const firestore = createMockFirestore();
  // Simula banco já inicializado anteriormente com 1 permissão antiga e admin legado
  await firestore.collection('roles').doc('admin').set({
    nome: 'Administrador',
    nivel: 3,
    permissions: ['users.view'],
  });
  await firestore.collection('permissions').doc('users.view').set({
    codigo: 'users.view',
    descricao: 'Ver usuários',
    modulo: 'usuarios',
  });
  await firestore.collection('departments').doc('atendimento').set({ nome: 'Atendimento' });
  await firestore.collection('users').doc('uid_1').set({ nome: 'Admin', email: 'admin@wpp.local', cargo_id: 'admin', ativo: true });

  await db.init({ firestore, auth: createMockAuth() });

  const adminRole = await db.roles.getById('admin');
  assert.ok(adminRole.permissions.includes('automations.view'));
  assert.ok(adminRole.permissions.includes('automations.manage'));
  assert.ok(adminRole.permissions.includes('conversations.delete'));
  assert.equal(firestore.store.get('permissions').has('automations.manage'), true);
  assert.equal(firestore.store.get('permissions').has('conversations.delete'), true);
});

test('db.automations, db.automationSettings e db.automationLogs executam CRUD, ordenação e defaults sem índice composto', async () => {
  const firestore = createMockFirestore();
  db.setDepsForTest({ firestore, auth: createMockAuth() });

  const a2 = await db.automations.create({ nome: 'Segunda', prioridade: 20, evento: 'message_received', ativo: true, acoes: [] });
  const a1 = await db.automations.create({ nome: 'Primeira', prioridade: 10, evento: 'first_message', ativo: true, acoes: [] });

  let list = await db.automations.list();
  assert.deepEqual(list.map((x) => x.id), [a1.id, a2.id]);

  await db.automations.reorder([a2.id, a1.id]);
  list = await db.automations.list();
  assert.deepEqual(list.map((x) => x.id), [a2.id, a1.id]);
  assert.equal(list[0].prioridade, 10);
  assert.equal(list[1].prioridade, 20);

  const settingsDefault = await db.automationSettings.get();
  assert.equal(settingsDefault.habilitado, true);
  assert.equal(settingsDefault.fuso_horario, 'America/Sao_Paulo');
  assert.equal(settingsDefault.cooldown_fora_horario_min, 60);
  assert.equal(settingsDefault.horario_atendimento.habilitado, false);

  const savedSettings = await db.automationSettings.save({
    habilitado: true,
    cooldown_fora_horario_min: 30,
    horario_atendimento: { habilitado: true, dias: settingsDefault.horario_atendimento.dias },
  });
  assert.equal(savedSettings.cooldown_fora_horario_min, 30);
  assert.equal((await db.automationSettings.get()).horario_atendimento.habilitado, true);

  await db.automationLogs.create({ conversation_id: 'c1', automation_id: a1.id, evento: 'first_message', criado_em: 100 });
  await db.automationLogs.create({ conversation_id: 'c2', automation_id: a2.id, evento: 'message_received', criado_em: 200 });
  const logs = await db.automationLogs.list({ limit: 50, evento: 'first_message' });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].automation_id, a1.id);
  const logsByConv = await db.automationLogs.list({ limit: 1, conversationId: 'c1' });
  assert.equal(logsByConv.length, 1);
  assert.equal(logsByConv[0].conversation_id, 'c1');

  await db.automations.remove(a1.id);
  assert.equal(await db.automations.getById(a1.id), null);
});

test('db.conversations.assignTransactional pausa bot/limpa triagem e removeCascade apaga mensagens/histórico em lotes preservando contato', async () => {
  const firestore = createMockFirestore();
  db.setDepsForTest({ firestore, auth: createMockAuth() });

  const contact = await db.contacts.create({ wa_id: '5511999990001', nome: 'Maria', telefone: '5511999990001' });
  const conv = await db.conversations.create({
    contact_id: contact.id,
    departamento_id: 'atendimento',
    status: 'pendente',
    bot_paused: false,
    triage_state: { active: true, step_id: 'menu_principal' },
  });

  const assigned = await db.conversations.assignTransactional(conv.id, 'uid_agent', 'assumir');
  assert.equal(assigned.bot_paused, true);
  assert.equal(assigned.triage_state, null);

  // Cria 5 mensagens (2 com mídia) + 1 histórico extra
  await db.messages.create({ conversation_id: conv.id, content: 'Oi', media_path: '/api/uploads/foto1.jpg', is_automation: true, automation_id: 'a1' });
  await db.messages.create({ conversation_id: conv.id, content: 'Tudo bem', media_path: '/api/uploads/voz1.ogg' });
  await db.messages.create({ conversation_id: conv.id, content: 'Sem mídia' });
  await db.conversations.addHistory({ conversation_id: conv.id, user_id: 'uid_admin', action: 'transferir_departamento' });

  const res = await db.conversations.removeCascade(conv.id);
  assert.equal(res.deleted, true);
  assert.equal(res.contact_id, contact.id);
  assert.equal(res.deleted_messages, 3);
  assert.equal(res.deleted_history, 2);
  assert.deepEqual(res.media_paths.sort(), ['/api/uploads/foto1.jpg', '/api/uploads/voz1.ogg']);

  assert.equal(await db.conversations.getById(conv.id), null);
  assert.equal((await db.messages.listByConversationWithUsers(conv.id)).length, 0);
  assert.equal((await db.conversations.getHistoryWithUsers(conv.id)).length, 0);
  // Contato deve permanecer intacto!
  assert.ok(await db.contacts.getById(contact.id));
});
