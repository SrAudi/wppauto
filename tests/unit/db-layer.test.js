'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const db = require('../../src/db');

function clone(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(clone);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = clone(v);
  }
  return out;
}

function createMockFirestore() {
  const store = new Map();
  const queryLog = [];
  const batchSizes = [];
  let transactionCount = 0;

  function ensureCollection(name) {
    if (!store.has(name)) {
      store.set(name, new Map());
    }
    return store.get(name);
  }

  function makeDocSnapshot(collectionName, id, rawData) {
    const exists = rawData !== undefined;
    return {
      id,
      exists,
      ref: makeDocRef(collectionName, id),
      data: () => (exists ? clone(rawData) : undefined),
    };
  }

  function makeDocRef(collectionName, id) {
    const docId = id ? String(id) : crypto.randomUUID();
    return {
      collectionName,
      id: docId,
      async get() {
        const col = ensureCollection(collectionName);
        return makeDocSnapshot(collectionName, docId, col.get(docId));
      },
      async set(data) {
        const col = ensureCollection(collectionName);
        col.set(docId, clone(data));
      },
      async update(patch) {
        const col = ensureCollection(collectionName);
        if (!col.has(docId)) {
          throw new Error(`Document not found: ${collectionName}/${docId}`);
        }
        const current = col.get(docId);
        col.set(docId, { ...clone(current), ...clone(patch) });
      },
      async delete() {
        const col = ensureCollection(collectionName);
        col.delete(docId);
      },
    };
  }

  function makeQuery(collectionName, state = { wheres: [], orderBys: [], limitCount: null }) {
    function assertNoCompositeIndex(nextState) {
      if (nextState.wheres.length > 1) {
        throw new Error(`Composite query forbidden (>1 where) on ${collectionName}`);
      }
      if (nextState.orderBys.length > 1) {
        throw new Error(`Composite query forbidden (>1 orderBy) on ${collectionName}`);
      }
      if (nextState.wheres.length > 0 && nextState.orderBys.length > 0) {
        throw new Error(`Composite query forbidden (where + orderBy) on ${collectionName}`);
      }
    }

    return {
      where(field, op, value) {
        const next = {
          wheres: [...state.wheres, { field, op, value }],
          orderBys: [...state.orderBys],
          limitCount: state.limitCount,
        };
        assertNoCompositeIndex(next);
        return makeQuery(collectionName, next);
      },
      orderBy(field, direction = 'asc') {
        const next = {
          wheres: [...state.wheres],
          orderBys: [...state.orderBys, { field, direction }],
          limitCount: state.limitCount,
        };
        assertNoCompositeIndex(next);
        return makeQuery(collectionName, next);
      },
      limit(n) {
        return makeQuery(collectionName, {
          wheres: [...state.wheres],
          orderBys: [...state.orderBys],
          limitCount: n,
        });
      },
      async get() {
        queryLog.push({
          collection: collectionName,
          wheres: clone(state.wheres),
          orderBys: clone(state.orderBys),
          limitCount: state.limitCount,
        });
        const col = ensureCollection(collectionName);
        let docs = Array.from(col.entries()).map(([id, data]) => makeDocSnapshot(collectionName, id, data));

        for (const w of state.wheres) {
          docs = docs.filter((doc) => {
            const val = doc.data()[w.field];
            if (w.op === '==') return val === w.value;
            if (w.op === '!=') return val !== w.value;
            if (w.op === '>=') return val >= w.value;
            if (w.op === '<=') return val <= w.value;
            throw new Error(`Unsupported mock operator: ${w.op}`);
          });
        }

        for (const ob of state.orderBys) {
          const factor = ob.direction === 'desc' ? -1 : 1;
          docs.sort((a, b) => {
            const av = a.data()[ob.field];
            const bv = b.data()[ob.field];
            if (av === bv) return 0;
            if (av == null) return -1 * factor;
            if (bv == null) return 1 * factor;
            return av > bv ? factor : -factor;
          });
        }

        if (state.limitCount != null) {
          docs = docs.slice(0, state.limitCount);
        }

        return {
          docs,
          empty: docs.length === 0,
          size: docs.length,
        };
      },
    };
  }

  return {
    store,
    queryLog,
    batchSizes,
    getTransactionCount: () => transactionCount,
    collection(name) {
      return {
        doc: (id) => makeDocRef(name, id),
        async add(data) {
          const ref = makeDocRef(name);
          await ref.set(data);
          return ref;
        },
        where: (field, op, value) => makeQuery(name).where(field, op, value),
        orderBy: (field, dir) => makeQuery(name).orderBy(field, dir),
        limit: (n) => makeQuery(name).limit(n),
        get: () => makeQuery(name).get(),
      };
    },
    batch() {
      const ops = [];
      return {
        set(ref, data) {
          ops.push({ type: 'set', ref, data: clone(data) });
        },
        delete(ref) {
          ops.push({ type: 'delete', ref });
        },
        async commit() {
          batchSizes.push(ops.length);
          for (const op of ops) {
            if (op.type === 'set') {
              await op.ref.set(op.data);
            } else if (op.type === 'delete') {
              await op.ref.delete();
            }
          }
        },
      };
    },
    async runTransaction(fn) {
      transactionCount += 1;
      let wrote = false;
      const pending = [];
      const tx = {
        async get(ref) {
          if (wrote) {
            throw new Error('Firestore transactions require all reads before writes');
          }
          return ref.get();
        },
        set(ref, data) {
          wrote = true;
          pending.push(() => ref.set(data));
        },
        update(ref, patch) {
          wrote = true;
          pending.push(() => ref.update(patch));
        },
        delete(ref) {
          wrote = true;
          pending.push(() => ref.delete());
        },
      };
      const result = await fn(tx);
      for (const apply of pending) {
        await apply();
      }
      return result;
    },
  };
}

function createMockAuth(initialUsers = []) {
  const byUid = new Map();
  const byEmail = new Map();
  let createCalls = 0;

  function addUser(u) {
    const normalizedEmail = String(u.email).trim().toLowerCase();
    const record = {
      uid: u.uid,
      email: normalizedEmail,
      displayName: u.displayName || '',
      disabled: Boolean(u.disabled),
    };
    byUid.set(record.uid, record);
    byEmail.set(normalizedEmail, record);
    return record;
  }

  for (const u of initialUsers) {
    addUser(u);
  }

  return {
    byUid,
    byEmail,
    getCreateCalls: () => createCalls,
    async getUserByEmail(email) {
      const normalized = String(email).trim().toLowerCase();
      const found = byEmail.get(normalized);
      if (!found) {
        const err = new Error('There is no user record corresponding to the provided identifier.');
        err.code = 'auth/user-not-found';
        throw err;
      }
      return clone(found);
    },
    async createUser({ email, password, displayName, disabled = false }) {
      assert.ok(password, 'password should be provided to createUser');
      createCalls += 1;
      const uid = `uid-${createCalls}-${crypto.randomBytes(4).toString('hex')}`;
      return clone(addUser({ uid, email, displayName, disabled }));
    },
  };
}

test('exporta COLLECTIONS e DEFAULT_DEPARTMENT_ID esperados', () => {
  assert.deepEqual(db.COLLECTIONS, [
    'roles',
    'permissions',
    'departments',
    'users',
    'contacts',
    'conversations',
    'messages',
    'quick_replies',
    'audit_logs',
    'conversation_assignment_history',
    'automations',
    'automation_settings',
    'automation_logs',
    'agent_evaluations',
  ]);
  assert.equal(db.DEFAULT_DEPARTMENT_ID, 'atendimento');
});

test('init() é idempotente: cria 3 roles, 38 permissions, 1 department atendimento e 1 admin sem duplicar ou sobrescrever', async () => {
  const firestore = createMockFirestore();
  const auth = createMockAuth();

  await db.init({ firestore, auth });

  assert.equal(firestore.store.get('roles').size, 3);
  assert.equal(firestore.store.get('permissions').size, 38);
  assert.equal(firestore.store.get('departments').size, 1);
  assert.equal(firestore.store.get('departments').has('atendimento'), true);
  assert.equal(firestore.store.get('users').size, 1);
  assert.equal(auth.getCreateCalls(), 1);

  const adminRole = await db.roles.getById('admin');
  const supervisorRole = await db.roles.getById('supervisor');
  const atendenteRole = await db.roles.getById('atendente');
  assert.equal(adminRole.nivel, 3);
  assert.equal(adminRole.permissions.length, 38);
  assert.equal(supervisorRole.nivel, 2);
  assert.equal(supervisorRole.permissions.length, 21);
  assert.equal(atendenteRole.nivel, 1);
  assert.equal(atendenteRole.permissions.length, 17);
  assert.ok(atendenteRole.permissions.includes('contacts.edit'));
  assert.ok(atendenteRole.permissions.includes('ig.view_status'));
  assert.ok(atendenteRole.permissions.includes('fb.view_status'));
  assert.ok(atendenteRole.permissions.includes('olx.view_status'));

  // Migração aditiva idempotente: banco existente cujo roles/atendente não tinha contacts.edit recebe a permissão sem perder customizações
  await firestore.collection('roles').doc('atendente').update({ permissions: ['conversations.view', 'custom.perm'] });
  await db.init({ firestore, auth });
  const migratedAtendente = await db.roles.getById('atendente');
  assert.ok(migratedAtendente.permissions.includes('contacts.edit'));
  assert.ok(migratedAtendente.permissions.includes('custom.perm'));

  // Altera registros existentes para garantir que um segundo init() não sobrescreve
  const [adminUid] = Array.from(firestore.store.get('users').keys());
  await firestore.collection('users').doc(adminUid).update({ nome: 'Admin Editado' });
  await firestore.collection('departments').doc('atendimento').update({ nome: 'Atendimento Custom' });

  await db.init({ firestore, auth });

  assert.equal(firestore.store.get('roles').size, 3);
  assert.equal(firestore.store.get('permissions').size, 38);
  assert.equal(firestore.store.get('departments').size, 1);
  assert.equal(firestore.store.get('users').size, 1);
  assert.equal(auth.getCreateCalls(), 1);
  assert.equal(firestore.store.get('users').get(adminUid).nome, 'Admin Editado');
  assert.equal(firestore.store.get('departments').get('atendimento').nome, 'Atendimento Custom');
});

test('init() vincula usuário existente no Firebase Auth sem criar duplicata', async () => {
  const firestore = createMockFirestore();
  const auth = createMockAuth([{ uid: 'existing-admin-uid', email: 'admin@wpp.local', displayName: 'Admin Existente' }]);

  await db.init({ firestore, auth });

  assert.equal(auth.getCreateCalls(), 0);
  assert.equal(firestore.store.get('users').size, 1);
  const linked = await db.users.getByIdWithRelations('existing-admin-uid');
  assert.equal(linked.id, 'existing-admin-uid');
  assert.equal(linked.uid, 'existing-admin-uid');
  assert.equal(linked.cargo_id, 'admin');
  assert.equal(linked.cargo_nome, 'Administrador');
  assert.equal(linked.cargo_nivel, 3);
  assert.equal(linked.departamento_id, 'atendimento');
  assert.equal(linked.departamento_nome, 'Atendimento');
  assert.equal(linked.ativo, true);
});

test('conversations.assignTransactional() atualiza conversa e cria histórico atomicamente via runTransaction', async () => {
  const firestore = createMockFirestore();
  const auth = createMockAuth();
  await db.init({ firestore, auth });

  const user = await db.users.create('u-1', {
    nome: 'Maria',
    email: 'maria@wpp.local',
    cargo_id: 'atendente',
    departamento_id: 'atendimento',
    ativo: true,
  });
  const contact = await db.contacts.create({
    wa_id: '5511999990000',
    nome: 'Cliente 1',
    telefone: '5511999990000',
    departamento_id: 'atendimento',
  });
  const conv = await db.conversations.create({
    contact_id: contact.id,
    departamento_id: 'atendimento',
    assigned_user_id: null,
    status: 'pendente',
  });

  const beforeTxCount = firestore.getTransactionCount();
  const updated = await db.conversations.assignTransactional(conv.id, user.id, 'assumir');

  assert.equal(firestore.getTransactionCount(), beforeTxCount + 1);
  assert.equal(updated.assigned_user_id, user.id);
  assert.equal(updated.status, 'em_atendimento');

  const reloaded = await db.conversations.getByIdWithRelations(conv.id);
  assert.equal(reloaded.assigned_user_id, user.id);
  assert.equal(reloaded.assigned_user_nome, 'Maria');
  assert.equal(reloaded.contato_nome, 'Cliente 1');
  assert.equal(reloaded.departamento_nome, 'Atendimento');

  const history = await db.conversations.getHistoryWithUsers(conv.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].conversation_id, conv.id);
  assert.equal(history[0].user_id, user.id);
  assert.equal(history[0].action, 'assumir');
  assert.equal(history[0].usuario_nome, 'Maria');

  // Com requireUnassignedPending: true, tentativa concorrente em conversa já atribuída retorna _assignConflict sem sobrescrever
  const conflict = await db.conversations.assignTransactional(conv.id, 'u-other', 'assumir', {
    requireUnassignedPending: true,
  });
  assert.equal(conflict._assignConflict, true);
  assert.equal(conflict.assigned_user_id, user.id);
  const historyAfter = await db.conversations.getHistoryWithUsers(conv.id);
  assert.equal(historyAfter.length, 1);
});

test('messages.listByConversationWithUsers() usa apenas where(conversation_id == ...) e ordena criado_em ASC em memória', async () => {
  const firestore = createMockFirestore();
  const auth = createMockAuth();
  await db.init({ firestore, auth });

  const user = await db.users.create('u-msg', {
    nome: 'João',
    email: 'joao@wpp.local',
    cargo_id: 'atendente',
    departamento_id: 'atendimento',
  });

  await db.messages.create({ conversation_id: 'c-1', direction: 'outgoing', user_id: user.id, content: 'terceira', criado_em: 300 });
  await db.messages.create({ conversation_id: 'c-1', direction: 'incoming', user_id: null, content: 'primeira', criado_em: 100 });
  await db.messages.create({ conversation_id: 'c-1', direction: 'outgoing', user_id: user.id, content: 'segunda', criado_em: 200 });
  await db.messages.create({ conversation_id: 'c-2', direction: 'incoming', user_id: null, content: 'outra', criado_em: 50 });

  firestore.queryLog.length = 0;
  const rows = await db.messages.listByConversationWithUsers('c-1');

  assert.deepEqual(rows.map((m) => m.content), ['primeira', 'segunda', 'terceira']);
  assert.equal(rows[0].usuario_nome, null);
  assert.equal(rows[1].usuario_nome, 'João');
  assert.equal(rows[2].usuario_nome, 'João');

  const msgQueries = firestore.queryLog.filter((q) => q.collection === 'messages');
  assert.equal(msgQueries.length, 1);
  assert.deepEqual(msgQueries[0].wheres, [{ field: 'conversation_id', op: '==', value: 'c-1' }]);
  assert.deepEqual(msgQueries[0].orderBys, []);
});

test('backup.exportSnapshot() e restoreSnapshot() removem excedentes, preservam preserveUserId, limpam cache e usam lotes <= 400', async () => {
  const firestore = createMockFirestore();
  const auth = createMockAuth();
  await db.init({ firestore, auth });

  const adminDept = await db.departments.create({ nome: 'Comercial', descricao: 'Vendas' });
  const keepUser = await db.users.create('keep-admin', {
    nome: 'Admin Atual',
    email: 'atual@wpp.local',
    cargo_id: 'admin',
    departamento_id: 'atendimento',
    ativo: true,
  });

  const snapshot = await db.backup.exportSnapshot();
  assert.equal(snapshot.version, 1);
  assert.ok(snapshot.exportedAt);
  for (const name of db.COLLECTIONS) {
    assert.ok(Array.isArray(snapshot.collections[name]));
  }

  // Remove keep-admin do snapshot para testar preservação via preserveUserId
  snapshot.collections.users = snapshot.collections.users.filter((u) => u.id !== keepUser.id);

  // Cria documento excedente que deve ser removido no restore
  await db.departments.create({ nome: 'Excedente', descricao: 'Deve sumir' });

  // Cria mais de 400 mensagens para forçar múltiplos lotes no restore
  for (let i = 0; i < 420; i += 1) {
    await firestore.collection('messages').doc(`extra-msg-${i}`).set({
      conversation_id: 'c-old',
      direction: 'incoming',
      content: `msg ${i}`,
      criado_em: i,
    });
  }

  // Popula cache de roles e altera role no snapshot para verificar invalidação de cache
  const cachedRoleBefore = await db.roles.getById('atendente');
  assert.equal(cachedRoleBefore.nome, 'Atendente');
  const snapAtendente = snapshot.collections.roles.find((r) => r.id === 'atendente');
  snapAtendente.data.nome = 'Atendente Restaurado';

  firestore.batchSizes.length = 0;
  await db.backup.restoreSnapshot(snapshot, { preserveUserId: keepUser.id });

  // Todos os lotes devem ter no máximo 400 operações
  assert.ok(firestore.batchSizes.length >= 2, 'esperado mais de 1 lote para > 400 ops');
  for (const size of firestore.batchSizes) {
    assert.ok(size <= 400, `lote excedeu 400 operações: ${size}`);
  }

  // Excedentes removidos
  const depts = await db.departments.list();
  assert.deepEqual(depts.map((d) => d.id).sort(), [adminDept.id, 'atendimento'].sort());
  assert.equal(firestore.store.get('messages').size, 0);

  // Usuário atual preservado mesmo ausente do snapshot
  const preserved = await db.users.getById(keepUser.id);
  assert.ok(preserved);
  assert.equal(preserved.email, 'atual@wpp.local');

  // Cache de roles foi invalidado pelo restore
  const roleAfter = await db.roles.getById('atendente');
  assert.equal(roleAfter.nome, 'Atendente Restaurado');
});

test('consultas de relações, filtros, quickReplies, auditLogs e stats funcionam sem índice composto', async () => {
  const firestore = createMockFirestore();
  const auth = createMockAuth();
  await db.init({ firestore, auth });

  const deptoSuporte = await db.departments.create({ nome: 'Suporte', descricao: 'Suporte técnico' });
  assert.equal(await db.departments.getDefaultId(), 'atendimento');

  const u1 = await db.users.create('u-a', { nome: 'Ana', email: 'ANA@WPP.LOCAL', cargo_id: 'atendente', departamento_id: deptoSuporte.id, ativo: true });
  const u2 = await db.users.create('u-b', { nome: 'Bruno', email: 'bruno@wpp.local', cargo_id: 'supervisor', departamento_id: 'atendimento', ativo: false });
  assert.equal(await db.departments.countUsers(deptoSuporte.id), 1);

  const byEmail = await db.users.getByEmail('ana@wpp.local');
  assert.equal(byEmail.id, u1.id);

  const usersList = await db.users.listWithRelations();
  assert.equal(usersList[0].nome, 'Administrador');
  assert.equal(usersList[1].nome, 'Ana');
  assert.equal(usersList[2].nome, 'Bruno');
  assert.equal(usersList[2].ativo, false);

  const roles = await db.roles.list();
  assert.deepEqual(roles.map((r) => r.id), ['admin', 'supervisor', 'atendente']);
  assert.equal((await db.roles.getPermissions('admin')).length, 38);
  assert.equal((await db.roles.getPermissions('supervisor')).length, 21);
  assert.equal((await db.roles.getPermissions('atendente')).length, 17);

  // Garante que users.update nunca persiste senha ou senha_hash no Firestore
  await db.users.update(u1.id, { nome: 'Ana Silva', senha: 'secret', senha_hash: 'hash' });
  const rawAna = firestore.store.get('users').get(u1.id);
  assert.equal(rawAna.nome, 'Ana Silva');
  assert.equal('senha' in rawAna, false);
  assert.equal('senha_hash' in rawAna, false);
  await db.users.update(u1.id, { nome: 'Ana' });

  const c1 = await db.contacts.create({ wa_id: '111', nome: 'Zé', telefone: '111', departamento_id: deptoSuporte.id });
  const c2 = await db.contacts.create({ wa_id: '222', nome: 'Alba', telefone: '222', departamento_id: 'atendimento' });
  const contacts = await db.contacts.listWithDepartments();
  assert.deepEqual(contacts.map((c) => c.nome), ['Alba', 'Zé']);
  assert.equal(contacts[1].departamento_nome, 'Suporte');
  assert.equal((await db.contacts.getByWaId('111')).id, c1.id);

  const conv1 = await db.conversations.create({ contact_id: c1.id, departamento_id: deptoSuporte.id, assigned_user_id: u1.id, status: 'em_atendimento', ultimo_atendimento_em: 500, criado_em: 100 });
  const conv2 = await db.conversations.create({ contact_id: c1.id, departamento_id: deptoSuporte.id, status: 'resolvida', ultimo_atendimento_em: 400, criado_em: 200 });
  await db.conversations.create({ contact_id: c2.id, departamento_id: 'atendimento', status: 'pendente', ultimo_atendimento_em: 600, criado_em: 300 });

  assert.equal((await db.conversations.findOpenByContactId(c1.id)).id, conv1.id);
  assert.equal((await db.conversations.findLatestByContactId(c1.id)).id, conv2.id);

  const filteredConvs = await db.conversations.listWithRelations({ status: 'em_atendimento', departamento: deptoSuporte.id });
  assert.equal(filteredConvs.length, 1);
  assert.equal(filteredConvs[0].id, conv1.id);
  assert.equal(filteredConvs[0].assigned_user_nome, 'Ana');

  const msg = await db.messages.create({ conversation_id: conv1.id, wa_message_id: 'wamid-1', direction: 'outgoing', user_id: u1.id, content: 'Oi', criado_em: Date.now() });
  assert.equal((await db.messages.getByWaMessageId('wamid-1')).id, msg.id);
  assert.equal((await db.messages.getByIdWithUser(msg.id)).usuario_nome, 'Ana');

  await db.quickReplies.create({ user_id: null, departamento_id: null, nome: 'Global', texto: 'Olá!' });
  await db.quickReplies.create({ user_id: u1.id, departamento_id: null, nome: 'Minha', texto: 'Oi Ana' });
  await db.quickReplies.create({ user_id: u2.id, departamento_id: deptoSuporte.id, nome: 'Depto', texto: 'Suporte!' });
  await db.quickReplies.create({ user_id: null, departamento_id: deptoSuporte.id, nome: 'DeptoSemUser', texto: 'Só Suporte' });
  await db.quickReplies.create({ user_id: null, departamento_id: 'atendimento', nome: 'OutroDeptoSemUser', texto: 'Não vazar' });
  await db.quickReplies.create({ user_id: u2.id, departamento_id: 'atendimento', nome: 'Oculta', texto: 'Não ver' });
  const visible = await db.quickReplies.listVisibleWithRelations(u1.id, deptoSuporte.id);
  assert.deepEqual(visible.map((q) => q.nome), ['Depto', 'DeptoSemUser', 'Global', 'Minha']);
  assert.equal(visible[0].departamento_nome, 'Suporte');
  assert.equal(visible[1].departamento_nome, 'Suporte');
  assert.equal(visible[3].usuario_nome, 'Ana');

  await db.auditLogs.create({ user_id: u1.id, action: 'LOGIN', entity: 'auth', entity_id: u1.id, details: { ok: true }, ip: '127.0.0.1', created_at: 100 });
  await db.auditLogs.create({ user_id: u2.id, action: 'LOGIN', entity: 'auth', entity_id: u2.id, details: 'ok', ip: '127.0.0.1', created_at: 200 });
  await db.auditLogs.create({ user_id: u1.id, action: 'UPDATE', entity: 'users', entity_id: u1.id, details: 'edit', ip: '127.0.0.1', created_at: 300 });
  const logs = await db.auditLogs.listWithUsers({ usuario: u1.id, action: 'LOGIN' });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].usuario_nome, 'Ana');

  const stats = await db.stats.getDashboardStats();
  assert.equal(stats.totalConversas, 3);
  assert.equal(stats.totalMensagens, 1);
  assert.equal(stats.mensagensHoje, 1);
  assert.equal(stats.atendentesAtivos, 1);
  assert.equal(stats.totalUsuarios, 2); // seed admin + Ana (Bruno is inactive)
  assert.ok(Array.isArray(stats.porStatus));
});

test('backup.restoreSnapshot() invalida cache de roles mesmo se um lote intermediário falhar', async () => {
  const firestore = createMockFirestore();
  const auth = createMockAuth();
  await db.init({ firestore, auth });

  const snapshot = await db.backup.exportSnapshot();
  const snapAtendente = snapshot.collections.roles.find((r) => r.id === 'atendente');
  snapAtendente.data.nome = 'Atendente Parcial';

  // Popula cache antes do restore falhar no segundo lote
  assert.equal((await db.roles.getById('atendente')).nome, 'Atendente');

  // Força mais de 1 lote (> 400 operações)
  for (let i = 0; i < 420; i += 1) {
    await firestore.collection('messages').doc(`fail-msg-${i}`).set({
      conversation_id: 'c-fail',
      direction: 'incoming',
      content: `msg ${i}`,
      criado_em: i,
    });
  }

  const originalBatch = firestore.batch.bind(firestore);
  let commitAttempt = 0;
  firestore.batch = () => {
    const batch = originalBatch();
    const originalCommit = batch.commit.bind(batch);
    batch.commit = async () => {
      commitAttempt += 1;
      if (commitAttempt === 2) {
        throw new Error('simulated batch failure');
      }
      return originalCommit();
    };
    return batch;
  };

  await assert.rejects(
    () => db.backup.restoreSnapshot(snapshot),
    /simulated batch failure/
  );

  assert.equal(commitAttempt, 2);
  // Mesmo após falha no 2º lote, rolesCache foi limpo no finally e reflete o 1º lote gravado
  const roleAfterFailure = await db.roles.getById('atendente');
  assert.equal(roleAfterFailure.nome, 'Atendente Parcial');
});

test('backup.restoreSnapshot() valida coleções e entradas antes de qualquer lote, deduplica IDs e ignora coleções omitidas', async () => {
  const firestore = createMockFirestore();
  const auth = createMockAuth();
  await db.init({ firestore, auth });

  const existingDept = await db.departments.create({ nome: 'Comercial', descricao: 'Preservar se omitido' });
  firestore.batchSizes.length = 0;

  const invalidSnapshots = [
    { collections: {} },
    { collections: { desconhecida: [] } },
    { collections: { users: null } },
    { collections: { users: {} } },
    { collections: { users: 'invalid' } },
    { collections: { users: [{ id: '', data: { nome: 'Sem ID' } }] } },
    { collections: { users: [{ id: '   ', data: { nome: 'ID vazio' } }] } },
    { collections: { users: [{ id: { obj: true }, data: { nome: 'ID objeto' } }] } },
    { collections: { users: [{ id: 'u1', data: null }] } },
    { collections: { users: [{ id: 'u1', data: [] }] } },
    { collections: { users: ['not-an-object'] } },
  ];

  for (const bad of invalidSnapshots) {
    await assert.rejects(
      () => db.backup.restoreSnapshot(bad),
      (err) => err && err.status === 400 && err.code === 'backup_invalido'
    );
  }
  assert.equal(firestore.batchSizes.length, 0, 'nenhum lote deve ser gravado em snapshot inválido');
  assert.ok(await db.departments.getById(existingDept.id));

  // Deduplica IDs repetidos (last-write-wins) e não apaga coleções omitidas (departments)
  await firestore.collection('messages').doc('m-old').set({ conversation_id: 'c1', content: 'old' });
  const result = await db.backup.restoreSnapshot({
    version: 1,
    collections: {
      quick_replies: [
        { id: 'qr-dup', data: { nome: 'Primeira', texto: 'v1' } },
        { id: 'qr-dup', data: { nome: 'Segunda', texto: 'v2' } },
      ],
      messages: [],
    },
  });

  assert.equal(result.restored, 1);
  assert.equal(result.deleted, 1);
  assert.equal(result.batches, 1);
  assert.deepEqual(firestore.batchSizes, [2]);
  assert.equal((await db.quickReplies.getById('qr-dup')).texto, 'v2');
  assert.equal(firestore.store.get('messages').size, 0);
  // Coleção departments omitida do snapshot permanece intacta
  assert.ok(await db.departments.getById(existingDept.id));
});
