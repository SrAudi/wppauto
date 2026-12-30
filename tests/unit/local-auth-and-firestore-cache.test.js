'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');

const authMiddleware = require('../../src/middleware/auth');
const authRoutes = require('../../src/routes/auth');
const fbConfigRoutes = require('../../src/routes/firebase-config');
const convRoutes = require('../../src/routes/conversations');
const db = require('../../src/db');

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('local-auth: POST /api/auth/local-login autentica admin/19022022 sem tocar no Firebase/Firestore', async () => {
  let firebaseCalled = false;
  authMiddleware.setAuthDepsForTest({
    auth: {
      verifySessionCookie: async () => { firebaseCalled = true; throw new Error('should not be called'); },
      verifyIdToken: async () => { firebaseCalled = true; throw new Error('should not be called'); },
    },
    db: {
      users: {
        getByIdWithRelations: async () => { firebaseCalled = true; throw new Error('should not be called'); },
      },
      getQuotaStats: () => ({ reads: 0, cacheHits: 0, cacheHitRate: 0 }),
    },
  });

  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/system/firebase', fbConfigRoutes);

  try {
    await withServer(app, async (baseUrl) => {
      // Senha errada -> 401
      const bad = await fetch(`${baseUrl}/api/auth/local-login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usuario: 'admin', senha: 'wrong' }),
      });
      assert.equal(bad.status, 401);

      // Credencial correta (admin@admin.com) -> 200 + Set-Cookie local.*
      const ok = await fetch(`${baseUrl}/api/auth/local-login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usuario: 'admin@admin.com', senha: '19022022' }),
      });
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.equal(body.local, true);
      assert.equal(body.user.cargo_nivel, 3);
      const setCookie = ok.headers.get('set-cookie') || '';
      assert.ok(setCookie.includes('wpp_session=local.'));
      const cookiePair = setCookie.split(';')[0];

      // GET /api/auth/me com cookie local -> 200 e 0 chamadas ao Firebase!
      const me = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(me.status, 200);
      const meBody = await me.json();
      assert.equal(meBody.user.is_local_admin, true);
      assert.equal(firebaseCalled, false);

      // Cookie adulterado -> 401
      const tampered = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Cookie: `${cookiePair}tampered` },
      });
      assert.equal(tampered.status, 401);

      // GET /api/system/firebase/status com cookie local -> 200
      const fbStatus = await fetch(`${baseUrl}/api/system/firebase/status`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(fbStatus.status, 200);
      const fbBody = await fbStatus.json();
      assert.equal(fbBody.local_admin.username, 'admin@admin.com');
    });
  } finally {
    authMiddleware.setAuthDepsForTest(null);
  }
});

test('firebase-config: parseWebConfigSnippet extrai campos de snippet JS do Firebase Console', () => {
  const snippet = `
    const firebaseConfig = {
      apiKey: "AIzaSyTestKey123",
      authDomain: "cliente-app.firebaseapp.com",
      projectId: "cliente-app",
      storageBucket: "cliente-app.firebasestorage.app",
      messagingSenderId: "99887766",
      appId: "1:99887766:web:abc123"
    };
  `;
  const parsed = fbConfigRoutes.parseWebConfigSnippet(snippet);
  assert.equal(parsed.apiKey, 'AIzaSyTestKey123');
  assert.equal(parsed.authDomain, 'cliente-app.firebaseapp.com');
  assert.equal(parsed.projectId, 'cliente-app');
  assert.equal(parsed.appId, '1:99887766:web:abc123');
});

test('conversations /counts retorna contadores por canal em 1 única chamada', async () => {
  const token = authMiddleware.createLocalSessionToken();
  authMiddleware.setAuthDepsForTest({
    db: {
      conversations: {
        listWithRelations: async () => [
          { id: 'c1', channel: 'whatsapp', status: 'pendente', unread_count: 3 },
          { id: 'c2', channel: 'instagram', status: 'pendente', unread_count: 2 },
          { id: 'c3', channel: 'facebook', status: 'em_atendimento', unread_count: 1 },
          { id: 'c4', channel: 'olx', status: 'resolvida', unread_count: 5 },
        ],
      },
    },
  });

  const app = express();
  app.use(cookieParser());
  app.use('/api/conversations', convRoutes);

  try {
    await withServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/conversations/counts`, {
        headers: { Cookie: `wpp_session=${token}` },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body.counts, { whatsapp: 3, instagram: 2, facebook: 1, olx: 0, total: 6 });
    });
  } finally {
    authMiddleware.setAuthDepsForTest(null);
  }
});

test('db.js: getQuotaStats contabiliza leituras e acertos de cache TTL com invalidação na escrita', async () => {
  let deptGets = 0;
  const fakeDepts = new Map([
    ['atendimento', { nome: 'Atendimento', descricao: 'Geral' }],
  ]);

  const fakeFirestore = {
    collection(name) {
      return {
        async get() {
          if (name === 'departments') {
            deptGets += 1;
            const docs = Array.from(fakeDepts.entries()).map(([id, data]) => ({ id, exists: true, data: () => ({ ...data }) }));
            return { docs, empty: docs.length === 0, size: docs.length };
          }
          return { docs: [], empty: true, size: 0 };
        },
        async add(payload) {
          const id = `d_${Date.now()}`;
          if (name === 'departments') fakeDepts.set(id, payload);
          return { id };
        },
        doc(id) {
          return {
            async get() {
              const d = name === 'departments' ? fakeDepts.get(id) : null;
              return { id, exists: Boolean(d), data: () => (d ? { ...d } : undefined) };
            },
            async delete() {
              if (name === 'departments') fakeDepts.delete(id);
            },
          };
        },
      };
    },
  };

  db.setDepsForTest({ firestore: fakeFirestore, auth: {} });
  db.resetQuotaStats();
  try {
    // 1ª leitura vai ao Firestore
    await db.departments.list();
    // 2ª e 3ª leituras vêm do cache (0 leituras no Firestore!)
    await db.departments.list();
    await db.departments.list();
    assert.equal(deptGets, 1);

    const stats = db.getQuotaStats();
    assert.equal(stats.reads, 1);
    assert.equal(stats.cacheHits, 2);
    assert.ok(stats.cacheHitRate >= 60);

    // Escrita invalida o cache automaticamente
    await db.departments.create({ nome: 'Suporte' });
    const after = await db.departments.list();
    assert.equal(deptGets, 2);
    assert.equal(after.length, 2);
  } finally {
    db.setDepsForTest(null);
  }
});

test('db.init(): cria banco 100% do zero em batch (roles, permissions, department, automation_settings) e tolera Auth desativado', async () => {
  const store = new Map();
  let batchCommits = 0;
  function ensureCol(name) {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  }
  const fakeFirestore = {
    collection(name) {
      return {
        limit() { return this; },
        async get() {
          const c = ensureCol(name);
          const docs = Array.from(c.entries()).map(([id, data]) => ({ id, exists: true, data: () => ({ ...data }) }));
          return { docs, empty: docs.length === 0, size: docs.length };
        },
        doc(id) {
          return {
            _col: name,
            _id: String(id),
            async get() {
              const c = ensureCol(name);
              const val = c.get(String(id));
              return { id: String(id), exists: val !== undefined, data: () => (val ? { ...val } : undefined) };
            },
            async set(data) { ensureCol(name).set(String(id), { ...data }); },
            async update(patch) { ensureCol(name).set(String(id), { ...(ensureCol(name).get(String(id)) || {}), ...patch }); },
          };
        },
      };
    },
    batch() {
      const ops = [];
      return {
        set(ref, data) { ops.push({ type: 'set', ref, data }); },
        update(ref, data) { ops.push({ type: 'update', ref, data }); },
        async commit() {
          batchCommits += 1;
          for (const op of ops) {
            if (op.type === 'update') await op.ref.update(op.data);
            else await op.ref.set(op.data);
          }
        },
      };
    },
  };
  const fakeAuthDisabled = {
    async getUserByEmail() {
      const err = new Error('CONFIGURATION_NOT_FOUND');
      err.code = 'auth/configuration-not-found';
      throw err;
    },
  };

  try {
    const res = await db.init({ firestore: fakeFirestore, auth: fakeAuthDisabled });
    assert.equal(res.seeded_fresh, true);
    assert.equal(batchCommits, 1);
    assert.equal(store.get('roles').size, 3);
    assert.equal(store.get('permissions').size, 38);
    assert.equal(store.get('departments').has('atendimento'), true);
    assert.equal(store.get('automation_settings').has('global'), true);
    assert.equal(res.warnings.length, 1);
    assert.ok(res.warnings[0].includes('Authentication'));
  } finally {
    db.setDepsForTest(null);
  }
});

test('firebase-config: isolamento .env vs .env.local e bloqueio de project_id divergente (400)', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { loadEnv } = require('../../src/utils/load-env');
  const firebaseAdmin = require('../../src/firebase-admin');

  // 1. writeEnvLocalPatch com valor vazio sobrescreve .env ao reiniciar
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpp-fb-iso-'));
  try {
    fs.writeFileSync(path.join(tmpDir, '.env'), 'FIREBASE_WEB_API_KEY=old_personal_key\nFIREBASE_PROJECT_ID=old_proj\n', 'utf8');
    const envLocalPath = path.join(tmpDir, '.env.local');
    const memEnv = {};
    fbConfigRoutes.writeEnvLocalPatch(
      { FIREBASE_DISCONNECTED: 'true', FIREBASE_WEB_API_KEY: '', FIREBASE_PROJECT_ID: '' },
      { envPath: envLocalPath, env: memEnv }
    );
    const reloaded = {};
    loadEnv({ rootDir: tmpDir, env: reloaded });
    assert.equal(reloaded.FIREBASE_DISCONNECTED, 'true');
    assert.equal(reloaded.FIREBASE_WEB_API_KEY, '');
    assert.equal(reloaded.FIREBASE_PROJECT_ID, '');
    assert.equal(firebaseAdmin.isFirebaseConfigured(reloaded, tmpDir).configured, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. Validação cruzada project_id divergente -> 400 projeto_divergente
  const token = authMiddleware.createLocalSessionToken();
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/system/firebase', fbConfigRoutes);

  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/system/firebase/test`, {
      method: 'POST',
      headers: { Cookie: `wpp_session=${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        service_account_json: JSON.stringify({
          project_id: 'projeto-a',
          client_email: 'sa@projeto-a.iam.gserviceaccount.com',
          private_key: '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----\n',
        }),
        web_config: { projectId: 'projeto-b', apiKey: 'AIza123' },
      }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, 'projeto_divergente');
  });
});
