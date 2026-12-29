'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');

const {
  SESSION_GAP_MS,
  resolveLevel,
  buildSessions,
  computeContactEngagement,
} = require('../../src/utils/contact-engagement');
const authMiddleware = require('../../src/middleware/auth');
const contactsRouter = require('../../src/routes/contacts');

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('buildSessions agrupa mensagens dentro de 6h em 1 sessão e separa após gap > 6h ou nova conversa', () => {
  const t0 = new Date(2026, 11, 20, 10, 0, 0).getTime();
  const messages = [
    { conversation_id: 'c1', direction: 'incoming', criado_em: t0 },
    { conversation_id: 'c1', direction: 'incoming', criado_em: t0 + 2 * 60 * 1000 }, // +2min (mesma sessão)
    { conversation_id: 'c1', direction: 'outgoing', criado_em: t0 + 3 * 60 * 1000 }, // outgoing ignorada
    { conversation_id: 'c1', direction: 'incoming', criado_em: t0 + SESSION_GAP_MS + 5 * 60 * 1000 }, // +6h3m após a anterior (nova sessão)
    { conversation_id: 'c2', direction: 'incoming', criado_em: t0 + SESSION_GAP_MS + 6 * 60 * 1000 }, // nova conversa (nova sessão)
  ];

  const { incoming, sessions } = buildSessions(messages);
  assert.equal(incoming.length, 4);
  assert.equal(sessions.length, 3);
  assert.equal(sessions[0].messages_count, 2);
  assert.equal(sessions[1].messages_count, 1);
  assert.equal(sessions[2].messages_count, 1);
});

test('resolveLevel classifica corretamente todas as 5 faixas de nível e progresso', () => {
  const l0 = resolveLevel(0);
  assert.equal(l0.number, 1);
  assert.equal(l0.label, 'Novo');
  assert.equal(l0.sessions_to_next, 2);

  const l1 = resolveLevel(1);
  assert.equal(l1.number, 1);
  assert.equal(l1.progress_pct, 50);

  const l2 = resolveLevel(3);
  assert.equal(l2.number, 2);
  assert.equal(l2.label, 'Ocasional');
  assert.equal(l2.sessions_to_next, 2);

  const l3 = resolveLevel(7);
  assert.equal(l3.number, 3);
  assert.equal(l3.label, 'Recorrente');
  assert.equal(l3.sessions_to_next, 3);

  const l4 = resolveLevel(15);
  assert.equal(l4.number, 4);
  assert.equal(l4.label, 'Frequente');
  assert.equal(l4.progress_pct, 50);

  const l5 = resolveLevel(25);
  assert.equal(l5.number, 5);
  assert.equal(l5.label, 'VIP');
  assert.equal(l5.progress_pct, 100);
  assert.equal(l5.next_level_label, null);
});

test('computeContactEngagement gera séries 30d e 6m consistentes', () => {
  const now = new Date(2026, 11, 27, 15, 0, 0).getTime();
  const dayMs = 24 * 60 * 60 * 1000;
  const messages = [
    { conversation_id: 'c1', direction: 'incoming', criado_em: now - 10 * dayMs },
    { conversation_id: 'c1', direction: 'incoming', criado_em: now - 5 * dayMs },
    { conversation_id: 'c1', direction: 'incoming', criado_em: now - 1 * dayMs },
    { conversation_id: 'c1', direction: 'incoming', criado_em: now - 60 * dayMs }, // 2 meses atrás (fora de 30d, dentro de 6m)
  ];

  const eng = computeContactEngagement({ messages, now });
  assert.equal(eng.total_sessions, 4);
  assert.equal(eng.sessions_last_30d, 3);
  assert.equal(eng.level.number, 2);
  assert.equal(eng.series_30d.length, 30);
  assert.equal(eng.series_6m.length, 6);
  assert.equal(eng.series_30d.reduce((a, b) => a + b.count, 0), 3);
  assert.equal(eng.series_6m.reduce((a, b) => a + b.count, 0), 4);
  assert.ok(eng.peak_weekday);
});

test('GET /api/contacts/:id/engagement retorna engajamento (200) e 404 para contato inexistente', async () => {
  const now = Date.now();
  const fakeDb = {
    users: {
      getByIdWithRelations: async () => ({
        id: 'u1',
        nome: 'Admin',
        cargo_id: 'admin',
        cargo_nivel: 3,
        ativo: true,
      }),
    },
    roles: {
      getPermissions: async () => ['contacts.view'],
    },
    contacts: {
      getById: async (id) => (id === 'ct_1' ? { id: 'ct_1', nome: 'Maria', wa_id: '5511999990000' } : null),
    },
    conversations: {
      listByContactId: async () => [{ id: 'conv_1', contact_id: 'ct_1' }],
    },
    messages: {
      listIncomingByConversationIds: async () => [
        { id: 'm1', conversation_id: 'conv_1', direction: 'incoming', criado_em: now - 48 * 60 * 60 * 1000 },
        { id: 'm2', conversation_id: 'conv_1', direction: 'incoming', criado_em: now - 12 * 60 * 60 * 1000 },
      ],
    },
  };
  const fakeAuth = {
    verifyIdToken: async () => ({ uid: 'u1' }),
  };

  authMiddleware.setAuthDepsForTest({ db: fakeDb, auth: fakeAuth });
  try {
    const app = express();
    app.use('/api/contacts', contactsRouter);

    await withServer(app, async (baseUrl) => {
      const okRes = await fetch(`${baseUrl}/api/contacts/ct_1/engagement`, {
        headers: { Authorization: 'Bearer fake-token' },
      });
      assert.equal(okRes.status, 200);
      const okJson = await okRes.json();
      assert.equal(okJson.error, null);
      assert.equal(okJson.contact_id, 'ct_1');
      assert.equal(okJson.engagement.total_sessions, 2);
      assert.equal(okJson.engagement.level.number, 2);
      assert.equal(okJson.engagement.level.label, 'Ocasional');

      const notFoundRes = await fetch(`${baseUrl}/api/contacts/inexistente/engagement`, {
        headers: { Authorization: 'Bearer fake-token' },
      });
      assert.equal(notFoundRes.status, 404);
    });
  } finally {
    authMiddleware.setAuthDepsForTest(null);
  }
});

test('frontend registra script contact-engagement.js e containers no perfil do contato e chat', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'app.html'), 'utf8');
  assert.ok(html.includes('id="cEngagementCard"'));
  assert.ok(html.includes('id="chatEngagementCard"'));
  assert.ok(html.includes('<script src="/js/contact-engagement.js"></script>'));
});
