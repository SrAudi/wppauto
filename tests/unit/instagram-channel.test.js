'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const express = require('express');

const channels = require('../../src/channels');
const instagram = channels.instagram;
const { ingestInstagramDirect } = channels.ingest;
const engine = require('../../src/automations/engine');
const authMiddleware = require('../../src/middleware/auth');
const webhookRouter = require('../../src/routes/instagram-webhook');
const igRouter = require('../../src/routes/instagram');
const convRouter = require('../../src/routes/conversations');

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

function createInMemoryDb() {
  const contacts = new Map();
  const conversations = new Map();
  const messages = new Map();
  const channelConfigs = new Map();
  const auditLogs = [];
  let seq = 1;

  return {
    _state: { contacts, conversations, messages, channelConfigs, auditLogs },
    departments: {
      getDefaultId: async () => 'atendimento',
      list: async () => [{ id: 'atendimento', nome: 'Atendimento' }],
    },
    channelConfigs: {
      get: async (ch) => channelConfigs.get(ch) || null,
      set: async (ch, patch) => {
        const next = { ...(channelConfigs.get(ch) || {}), ...patch };
        channelConfigs.set(ch, next);
        return next;
      },
    },
    contacts: {
      getById: async (id) => contacts.get(String(id)) || null,
      getByIgUserId: async (igId) => {
        for (const c of contacts.values()) {
          if (c.ig_user_id === String(igId)) return c;
        }
        return null;
      },
      create: async (data) => {
        const id = `c_${seq++}`;
        const row = { id, ...data };
        contacts.set(id, row);
        return row;
      },
      update: async (id, patch) => {
        const prev = contacts.get(String(id));
        if (!prev) return null;
        const next = { ...prev, ...patch };
        contacts.set(String(id), next);
        return next;
      },
    },
    conversations: {
      findOpenByContactId: async (contactId) => {
        for (const c of conversations.values()) {
          if (c.contact_id === String(contactId) && c.status !== 'resolvida') return c;
        }
        return null;
      },
      getById: async (id) => conversations.get(String(id)) || null,
      getByIdWithRelations: async (id) => {
        const c = conversations.get(String(id));
        if (!c) return null;
        const ct = contacts.get(String(c.contact_id)) || {};
        return {
          ...c,
          channel: c.channel || ct.channel || 'whatsapp',
          contato_nome: ct.nome || null,
          ig_user_id: ct.ig_user_id || null,
          ig_username: ct.ig_username || null,
          telefone: ct.telefone || null,
          wa_id: ct.wa_id || null,
        };
      },
      listWithRelations: async () => {
        const out = [];
        for (const c of conversations.values()) {
          const ct = contacts.get(String(c.contact_id)) || {};
          out.push({
            ...c,
            channel: c.channel || ct.channel || 'whatsapp',
            contato_nome: ct.nome || null,
            ig_user_id: ct.ig_user_id || null,
            ig_username: ct.ig_username || null,
            telefone: ct.telefone || null,
            wa_id: ct.wa_id || null,
          });
        }
        return out;
      },
      create: async (data) => {
        const id = `conv_${seq++}`;
        const row = { id, ...data };
        conversations.set(id, row);
        return row;
      },
      update: async (id, patch) => {
        const prev = conversations.get(String(id));
        if (!prev) return null;
        const next = { ...prev, ...patch };
        conversations.set(String(id), next);
        return next;
      },
    },
    messages: {
      getByIgMessageId: async (mid) => {
        for (const m of messages.values()) {
          if (m.ig_message_id === String(mid)) return m;
        }
        return null;
      },
      getByIdWithUser: async (id) => messages.get(String(id)) || null,
      create: async (data) => {
        const id = `msg_${seq++}`;
        const row = { id, ...data };
        messages.set(id, row);
        return row;
      },
      update: async (id, patch) => {
        const prev = messages.get(String(id));
        if (!prev) return null;
        const next = { ...prev, ...patch };
        messages.set(String(id), next);
        return next;
      },
    },
    auditLogs: {
      log: async (entry) => auditLogs.push(entry),
      create: async (entry) => auditLogs.push(entry),
    },
    automationSettings: {
      get: async () => ({ habilitado: true, pausar_quando_atribuida: true }),
    },
    automations: {
      list: async () => [],
    },
    automationLogs: {
      create: async () => {},
    },
  };
}

test('instagram.verifySignature valida HMAC-SHA256 e rejeita assinatura adulterada ou ausente', () => {
  const secret = 'meta_secret_123';
  const raw = Buffer.from('{"object":"instagram","entry":[]}', 'utf8');
  const validSig = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');

  assert.equal(instagram.verifySignature(raw, validSig, secret), true);
  assert.equal(instagram.verifySignature(raw, 'sha256=' + '0'.repeat(64), secret), false);
  assert.equal(instagram.verifySignature(raw, '', secret), false);
  assert.equal(instagram.verifySignature(raw, validSig, 'wrong_secret'), false);
});

test('instagram.signMediaUrl e verifyMediaSignature respeitam TTL e bloqueiam path traversal', () => {
  const now = 1700000000000;
  const secret = 'app_secret_xyz';
  const url = instagram.signMediaUrl('foto-123.jpg', {
    publicBaseUrl: 'https://meu-tunel.ts.net/',
    appSecret: secret,
    ttlMs: 60000,
    now,
  });
  assert.ok(url.startsWith('https://meu-tunel.ts.net/api/webhooks/instagram/media/foto-123.jpg?'));
  const parsed = new URL(url);
  const exp = parsed.searchParams.get('exp');
  const sig = parsed.searchParams.get('sig');

  assert.equal(instagram.verifyMediaSignature('foto-123.jpg', exp, sig, secret, now + 1000), true);
  assert.equal(instagram.verifyMediaSignature('foto-123.jpg', exp, sig, secret, now + 120000), false);
  assert.equal(instagram.verifyMediaSignature('outra.jpg', exp, sig, secret, now + 1000), false);
  assert.equal(instagram.signMediaUrl('../.env', { publicBaseUrl: 'https://x.ts.net', appSecret: secret }), null);
  assert.equal(instagram.signMediaUrl('foto.jpg', { publicBaseUrl: 'http://insecure.local', appSecret: secret }), null);
});

test('instagram.getWindowStatus e sendText respeitam janela 24h / 7d (HUMAN_AGENT) e modo simulado', async () => {
  const now = 1700000000000;
  const h12 = now - 12 * 3600 * 1000;
  const d3 = now - 3 * 24 * 3600 * 1000;
  const d9 = now - 9 * 24 * 3600 * 1000;

  assert.equal(instagram.getWindowStatus(h12, now), 'open_24h');
  assert.equal(instagram.getWindowStatus(d3, now), 'human_agent_7d');
  assert.equal(instagram.getWindowStatus(d9, now), 'expired');

  // Contato simulado envia localmente sem tocar na Graph API
  const simRes = await instagram.sendText({
    contato: { ig_user_id: 'sim_maria' },
    conversation: { last_customer_message_at: d9 },
    text: 'Olá simulado!',
    now,
  });
  assert.equal(simRes.ok, true);
  assert.equal(simRes.simulated, true);

  // Automação bloqueada entre 24h e 7d
  const botBlocked = await instagram.sendText({
    contato: { ig_user_id: '1784000001' },
    conversation: { last_customer_message_at: d3 },
    text: 'Bot',
    isAutomation: true,
    now,
  });
  assert.equal(botBlocked.ok, false);
  assert.equal(botBlocked.error, 'ig_window_expired');

  // Atendente humano entre 24h e 7d usa tag HUMAN_AGENT
  let capturedBody = null;
  const humanRes = await instagram.sendText({
    contato: { ig_user_id: '1784000001' },
    conversation: { last_customer_message_at: d3 },
    text: 'Oi humano!',
    isAutomation: false,
    configOverride: { enabled: true, access_token: 'tok_ok' },
    fetchImpl: async (_url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ message_id: 'mid_real_1' }) };
    },
    now,
  });
  assert.equal(humanRes.ok, true);
  assert.equal(humanRes.igMessageId, 'mid_real_1');
  assert.equal(capturedBody.tag, 'HUMAN_AGENT');
  assert.equal(capturedBody.messaging_type, 'MESSAGE_TAG');

  // Acima de 7d bloqueia mesmo atendente humano
  const expiredRes = await instagram.sendText({
    contato: { ig_user_id: '1784000001' },
    conversation: { last_customer_message_at: d9 },
    text: 'Tarde demais',
    now,
  });
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.error, 'ig_window_expired');
});

test('ingestInstagramDirect deduplica mid repetido, cria contato/conversa IG e dispara automação filtrada por canal', async () => {
  const db = createInMemoryDb();
  const emitted = [];
  const io = {
    emit: (ev, payload) => emitted.push({ ev, payload }),
    to: () => ({ emit: (ev, payload) => emitted.push({ ev, payload }) }),
    sockets: { sockets: new Map() },
  };

  // Regra só para Instagram e regra só para WhatsApp
  db.automations.list = async () => [
    {
      id: 'rule_wa',
      nome: 'Boas vindas WA',
      ativo: true,
      prioridade: 1,
      evento: 'first_message',
      condicoes: { canal: 'whatsapp', match_type: 'any', valores: [] },
      acoes: [{ tipo: 'send_message', mensagem: 'Só WhatsApp' }],
      parar_fluxo: true,
    },
    {
      id: 'rule_ig',
      nome: 'Boas vindas IG',
      ativo: true,
      prioridade: 2,
      evento: 'first_message',
      condicoes: { canal: 'instagram', match_type: 'any', valores: [] },
      acoes: [{ tipo: 'send_message', mensagem: 'Olá {{nome}} ({{numero}}) no Instagram!' }],
      parar_fluxo: true,
    },
  ];

  const first = await ingestInstagramDirect({
    db,
    io,
    channels,
    automationEngine: engine,
    igUserId: 'sim_ana',
    username: 'ana.loja',
    name: 'Ana Loja',
    messageId: 'mid_dup_1',
    type: 'text',
    text: 'Oi!',
    simulated: true,
  });

  assert.equal(first.deduplicated, false);
  assert.equal(first.contact.channel, 'instagram');
  assert.equal(first.contact.is_group, false);
  assert.equal(first.conversation.channel, 'instagram');
  assert.equal(first.conversation.unread_count, 1);
  assert.equal(first.automationResult.matchedRules.length, 1);
  assert.equal(first.automationResult.matchedRules[0].id, 'rule_ig');
  assert.equal(first.automationResult.outboundMessages[0].text, 'Olá Ana Loja (@ana.loja) no Instagram!');

  // Retry com mesmo mid é deduplicado sem criar nova msg nem incrementar unread
  const second = await ingestInstagramDirect({
    db,
    io,
    channels,
    automationEngine: engine,
    igUserId: 'sim_ana',
    username: 'ana.loja',
    messageId: 'mid_dup_1',
    type: 'text',
    text: 'Oi!',
    simulated: true,
  });
  assert.equal(second.deduplicated, true);
  assert.equal(db._state.conversations.get(first.conversation.id).unread_count, 1);
});

test('webhook GET/POST valida verify_token, HMAC, ignora changes/is_echo e serve mídia assinada com segurança', async () => {
  const db = createInMemoryDb();
  await db.channelConfigs.set('instagram', {
    enabled: true,
    app_secret: 'sec_webhook',
    verify_token: 'meu_verify_token',
    ig_user_id: 'ig_business_999',
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-media-test-'));
  fs.writeFileSync(path.join(tmpDir, 'ok.jpg'), Buffer.from('fakejpg'));
  webhookRouter.setUploadDirForTest(tmpDir);

  authMiddleware.setAuthDepsForTest({ db, verifySessionCookie: async () => null });

  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.use('/api/webhooks/instagram', webhookRouter);

  try {
    await withServer(app, async (baseUrl) => {
      // GET handshake válido e inválido
      const okGet = await fetch(`${baseUrl}/api/webhooks/instagram?hub.mode=subscribe&hub.verify_token=meu_verify_token&hub.challenge=CHALLENGE_42`);
      assert.equal(okGet.status, 200);
      assert.equal(await okGet.text(), 'CHALLENGE_42');

      const badGet = await fetch(`${baseUrl}/api/webhooks/instagram?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=X`);
      assert.equal(badGet.status, 403);

      // POST sem assinatura -> 403
      const noSig = await fetch(`${baseUrl}/api/webhooks/instagram`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ object: 'instagram', entry: [] }),
      });
      assert.equal(noSig.status, 403);

      // POST válido com changes (comentário ignorado) + echo (ignorado) + DM real (processada)
      const payloadStr = JSON.stringify({
        object: 'instagram',
        entry: [{
          changes: [{ field: 'comments', value: { text: 'comentário deve ser ignorado' } }],
          messaging: [
            { sender: { id: 'user_1' }, message: { mid: 'm_echo', text: 'eco', is_echo: true } },
            { sender: { id: 'user_77' }, timestamp: 1700000001000, message: { mid: 'm_dm_1', text: 'Quero orçamento' } },
          ],
        }],
      });
      const sig = 'sha256=' + crypto.createHmac('sha256', 'sec_webhook').update(payloadStr, 'utf8').digest('hex');
      const okPost = await fetch(`${baseUrl}/api/webhooks/instagram`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig },
        body: payloadStr,
      });
      assert.equal(okPost.status, 200);
      const postJson = await okPost.json();
      assert.equal(postJson.processed, 1);
      assert.equal(db._state.conversations.size, 1);

      // Mídia assinada válida vs expirada
      const signed = instagram.signMediaUrl('ok.jpg', {
        publicBaseUrl: 'https://dummy.ts.net',
        appSecret: 'sec_webhook',
        ttlMs: 60000,
      });
      const qs = new URL(signed).search;
      const mediaOk = await fetch(`${baseUrl}/api/webhooks/instagram/media/ok.jpg${qs}`);
      assert.equal(mediaOk.status, 200);

      const mediaBad = await fetch(`${baseUrl}/api/webhooks/instagram/media/ok.jpg?exp=1&sig=${'a'.repeat(64)}`);
      assert.equal(mediaBad.status, 403);
    });
  } finally {
    webhookRouter.setUploadDirForTest(null);
    authMiddleware.setAuthDepsForTest(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /api/conversations separa Caixa WhatsApp de Instagram Direct sem colisão de telefone + simulador admin', async () => {
  const db = createInMemoryDb();
  const cWa = await db.contacts.create({ channel: 'whatsapp', wa_id: '5511999991111', telefone: '5511999991111', nome: 'João WA', is_group: false });
  const cIg = await db.contacts.create({ channel: 'instagram', wa_id: null, ig_user_id: 'sim_joao', ig_username: 'joao.ig', telefone: '5511999991111', nome: 'João IG', is_group: false });
  await db.conversations.create({ channel: 'whatsapp', contact_id: cWa.id, departamento_id: 'atendimento', status: 'pendente', is_group: false, ultimo_atendimento_em: 100 });
  await db.conversations.create({ channel: 'instagram', contact_id: cIg.id, departamento_id: 'atendimento', status: 'pendente', is_group: false, ultimo_atendimento_em: 200 });

  authMiddleware.setAuthDepsForTest({
    db,
    auth: { verifySessionCookie: async () => ({ uid: 'admin_1' }) },
    verifySessionCookie: async () => ({ uid: 'admin_1' }),
  });
  db.users = {
    getByIdWithRelations: async () => ({
      id: 'admin_1',
      nome: 'Admin',
      ativo: true,
      cargo_id: 'admin',
      cargo_nivel: 3,
      departamento_id: 'atendimento',
    }),
  };
  db.roles = {
    getPermissions: async () => ['conversations.view', 'ig.view_status', 'ig.manage'],
  };

  const app = express();
  app.use(express.json());
  app.use('/api/conversations', convRouter);
  app.use('/api/instagram', igRouter);

  try {
    await withServer(app, async (baseUrl) => {
      const headers = { Authorization: 'Bearer fake_token', 'Content-Type': 'application/json' };
      // Ajuste: mock de verifyIdToken no auth
      authMiddleware.setAuthDepsForTest({
        db,
        auth: {
          verifySessionCookie: async () => ({ uid: 'admin_1' }),
          verifyIdToken: async () => ({ uid: 'admin_1' }),
        },
      });

      const waResp = await fetch(`${baseUrl}/api/conversations?tipo=atendimento`, { headers });
      const waData = await waResp.json();
      assert.equal(waData.conversations.length, 1);
      assert.equal(waData.conversations[0].channel, 'whatsapp');

      const igResp = await fetch(`${baseUrl}/api/conversations?channel=instagram`, { headers });
      const igData = await igResp.json();
      assert.equal(igData.conversations.length, 1);
      assert.equal(igData.conversations[0].channel, 'instagram');

      const simResp = await fetch(`${baseUrl}/api/instagram/simulate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ username: 'nova.cliente', nome: 'Nova Cliente', texto: 'Olá pelo Direct!' }),
      });
      assert.equal(simResp.status, 201);
      const simJson = await simResp.json();
      assert.equal(simJson.simulated, true);
      assert.equal(simJson.conversation.channel, 'instagram');
      assert.equal(simJson.contact.ig_username, 'nova.cliente');
    });
  } finally {
    authMiddleware.setAuthDepsForTest(null);
  }
});

test('Frontend: chatHelpers exibe @ig_username sem formatar como telefone e app.html/notifications.js contêm caixa e badges Instagram', () => {
  const helpersSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'chat-helpers.js'), 'utf8');
  const ctx = { window: {} };
  vm.runInNewContext(helpersSrc, ctx);
  const disp = ctx.window.chatHelpers.getContactDisplay({
    channel: 'instagram',
    ig_user_id: '17841400001234',
    ig_username: 'cliente.vip',
    contato_nome: 'Cliente VIP',
  });
  assert.equal(disp.isInstagram, true);
  assert.equal(disp.title, 'Cliente VIP');
  assert.equal(disp.subtitle, '@cliente.vip');
  assert.equal(disp.phoneFormatted, '');

  const appHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'app.html'), 'utf8');
  assert.ok(appHtml.includes('id="nav-instagram-direct"'));
  assert.ok(appHtml.includes('id="secao-instagram-direct"'));
  assert.ok(appHtml.includes('id="secao-instagram"'));
  assert.ok(appHtml.includes('id="chatBadgeCanal"'));
  assert.ok(appHtml.includes('id="badgeNaoLidasIG"'));
  assert.ok(appHtml.includes('id="autoCanal"'));

  const notifSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'notifications.js'), 'utf8');
  assert.ok(notifSrc.includes('badge-instagram'));
  assert.ok(notifSrc.includes('jc-toast-instagram'));
});
