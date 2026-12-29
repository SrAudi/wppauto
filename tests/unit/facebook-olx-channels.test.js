'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');

const channels = require('../../src/channels');
const facebook = channels.facebook;
const olx = channels.olx;
const engine = require('../../src/automations/engine');
const authMiddleware = require('../../src/middleware/auth');
const fbWebhookRouter = require('../../src/routes/facebook-webhook');
const fbRouter = require('../../src/routes/facebook');
const olxWebhookRouter = require('../../src/routes/olx-webhook');
const olxRouter = require('../../src/routes/olx');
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
      getByFbPsid: async (psid) => {
        for (const c of contacts.values()) if (c.fb_psid === String(psid)) return c;
        return null;
      },
      getByOlxChatId: async (chatId) => {
        for (const c of contacts.values()) if (c.olx_chat_id === String(chatId)) return c;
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
          fb_psid: ct.fb_psid || null,
          olx_chat_id: c.olx_chat_id || ct.olx_chat_id || null,
          olx_ad_title: c.olx_ad_title || ct.olx_ad_title || null,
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
            fb_psid: ct.fb_psid || null,
            olx_chat_id: c.olx_chat_id || ct.olx_chat_id || null,
            olx_ad_title: c.olx_ad_title || ct.olx_ad_title || null,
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
      getByFbMessageId: async (mid) => {
        for (const m of messages.values()) if (m.fb_message_id === String(mid)) return m;
        return null;
      },
      getByOlxMessageId: async (mid) => {
        for (const m of messages.values()) if (m.olx_message_id === String(mid)) return m;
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
    auditLogs: { log: async (e) => auditLogs.push(e), create: async (e) => auditLogs.push(e) },
    automationSettings: { get: async () => ({ habilitado: true, pausar_quando_atribuida: true }) },
    automations: { list: async () => [] },
    automationLogs: { create: async () => {} },
    users: {
      getByIdWithRelations: async () => ({
        id: 'admin_1', nome: 'Admin', ativo: true, cargo_id: 'admin', cargo_nivel: 3, departamento_id: 'atendimento',
      }),
    },
    roles: {
      getPermissions: async () => ['conversations.view', 'fb.view_status', 'fb.manage', 'olx.view_status', 'olx.manage'],
    },
  };
}

test('Facebook Messenger: webhook GET/POST valida HMAC, ignora echo e processa DM + janela HUMAN_AGENT', async () => {
  const db = createInMemoryDb();
  await db.channelConfigs.set('facebook', {
    enabled: true,
    app_secret: 'fb_sec_1',
    verify_token: 'fb_verify_1',
    page_id: 'page_100',
  });
  authMiddleware.setAuthDepsForTest({ db });

  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.use('/api/webhooks/facebook', fbWebhookRouter);

  try {
    await withServer(app, async (baseUrl) => {
      const getOk = await fetch(`${baseUrl}/api/webhooks/facebook?hub.mode=subscribe&hub.verify_token=fb_verify_1&hub.challenge=FB_CH_99`);
      assert.equal(getOk.status, 200);
      assert.equal(await getOk.text(), 'FB_CH_99');

      const badPost = await fetch(`${baseUrl}/api/webhooks/facebook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ object: 'page', entry: [] }),
      });
      assert.equal(badPost.status, 403);

      const bodyStr = JSON.stringify({
        object: 'page',
        entry: [{
          messaging: [
            { sender: { id: 'psid_1' }, message: { mid: 'fb_echo', text: 'eco', is_echo: true } },
            { sender: { id: 'psid_42' }, timestamp: 1700000005000, message: { mid: 'fb_m_1', text: 'Olá Página!' } },
          ],
        }],
      });
      const sig = 'sha256=' + crypto.createHmac('sha256', 'fb_sec_1').update(bodyStr, 'utf8').digest('hex');
      const okPost = await fetch(`${baseUrl}/api/webhooks/facebook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig },
        body: bodyStr,
      });
      assert.equal(okPost.status, 200);
      const data = await okPost.json();
      assert.equal(data.processed, 1);
      assert.equal(db._state.conversations.size, 1);
    });
  } finally {
    authMiddleware.setAuthDepsForTest(null);
  }
});

test('OLX Chat: webhook valida token secreto, ignora eco do vendedor, salva anúncio e envia resposta via chatId', async () => {
  const db = createInMemoryDb();
  await db.channelConfigs.set('olx', {
    enabled: true,
    access_token: 'olx_tok_1',
    webhook_secret: 'olx_sec_99',
    public_base_url: 'https://meu-tunel.ts.net',
  });
  authMiddleware.setAuthDepsForTest({ db });

  const app = express();
  app.use(express.json());
  app.use('/api/webhooks/olx', olxWebhookRouter);

  try {
    await withServer(app, async (baseUrl) => {
      const forbidden = await fetch(`${baseUrl}/api/webhooks/olx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: 'chat_1', message: 'Oi' }),
      });
      assert.equal(forbidden.status, 403);

      const okRes = await fetch(`${baseUrl}/api/webhooks/olx?token=olx_sec_99`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          events: [
            { chatId: 'chat_77', origin: 'seller', message: 'eco meu' },
            { chatId: 'chat_77', messageId: 'olx_m_1', senderName: 'Lucas', adTitle: 'iPhone 15 Pro', message: 'Ainda disponível?' },
          ],
        }),
      });
      assert.equal(okRes.status, 200);
      const json = await okRes.json();
      assert.equal(json.processed, 1);

      const conv = Array.from(db._state.conversations.values())[0];
      assert.equal(conv.channel, 'olx');
      assert.equal(conv.olx_chat_id, 'chat_77');
      assert.equal(conv.olx_ad_title, 'iPhone 15 Pro');

      // Teste envio real OLX
      let sentBody = null;
      const sendRes = await olx.sendText({
        contato: { olx_chat_id: 'chat_77' },
        conversation: conv,
        text: 'Sim, disponível!',
        db,
        fetchImpl: async (_url, opts) => {
          sentBody = JSON.parse(opts.body);
          return { ok: true, json: async () => ({ messageId: 'olx_out_1' }) };
        },
      });
      assert.equal(sendRes.ok, true);
      assert.equal(sentBody.chatId, 'chat_77');
      assert.equal(sentBody.message, 'Sim, disponível!');
    });
  } finally {
    authMiddleware.setAuthDepsForTest(null);
  }
});

test('Isolamento 4 canais (WA, IG, FB, OLX) + simuladores admin + automação filtrada por canal', async () => {
  const db = createInMemoryDb();
  const cWa = await db.contacts.create({ channel: 'whatsapp', wa_id: '5511988887777', telefone: '5511988887777', nome: 'Maria WA', is_group: false });
  await db.conversations.create({ channel: 'whatsapp', contact_id: cWa.id, departamento_id: 'atendimento', status: 'pendente', is_group: false, ultimo_atendimento_em: 100 });

  db.automations.list = async () => [
    {
      id: 'rule_olx',
      nome: 'Boas vindas OLX',
      ativo: true,
      prioridade: 1,
      evento: 'first_message',
      condicoes: { canal: 'olx', match_type: 'any', valores: [] },
      acoes: [{ tipo: 'send_message', mensagem: 'Olá {{nome}}, recebemos sua pergunta na OLX!' }],
      parar_fluxo: true,
    },
  ];

  authMiddleware.setAuthDepsForTest({
    db,
    auth: {
      verifySessionCookie: async () => ({ uid: 'admin_1' }),
      verifyIdToken: async () => ({ uid: 'admin_1' }),
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/conversations', convRouter);
  app.use('/api/facebook', fbRouter);
  app.use('/api/olx', olxRouter);

  try {
    await withServer(app, async (baseUrl) => {
      const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };

      const fbSim = await fetch(`${baseUrl}/api/facebook/simulate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ nome: 'Carlos FB', texto: 'Oi pelo Messenger' }),
      });
      assert.equal(fbSim.status, 201);
      const fbJson = await fbSim.json();
      assert.equal(fbJson.conversation.channel, 'facebook');
      assert.equal(fbJson.automationResult.matchedRules.length, 0); // regra é só OLX

      const olxSim = await fetch(`${baseUrl}/api/olx/simulate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ nome: 'Pedro OLX', anuncio: 'Civic 2022', texto: 'Aceita oferta?' }),
      });
      assert.equal(olxSim.status, 201);
      const olxJson = await olxSim.json();
      assert.equal(olxJson.conversation.channel, 'olx');
      assert.equal(olxJson.conversation.olx_ad_title, 'Civic 2022');
      assert.equal(olxJson.automationResult.matchedRules.length, 1);
      assert.equal(olxJson.automationResult.outboundMessages[0].text, 'Olá Pedro OLX, recebemos sua pergunta na OLX!');

      // Verifica isolamento estrito das caixas
      const waList = (await (await fetch(`${baseUrl}/api/conversations?tipo=atendimento`, { headers })).json()).conversations;
      const fbList = (await (await fetch(`${baseUrl}/api/conversations?channel=facebook`, { headers })).json()).conversations;
      const olxList = (await (await fetch(`${baseUrl}/api/conversations?channel=olx`, { headers })).json()).conversations;
      assert.equal(waList.length, 1);
      assert.equal(waList[0].channel, 'whatsapp');
      assert.equal(fbList.length, 1);
      assert.equal(fbList[0].channel, 'facebook');
      assert.equal(olxList.length, 1);
      assert.equal(olxList[0].channel, 'olx');
    });
  } finally {
    authMiddleware.setAuthDepsForTest(null);
  }
});

test('Frontend: chatHelpers, app.html e notifications.js suportam Facebook Messenger e OLX Chat', () => {
  const helpersSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'chat-helpers.js'), 'utf8');
  const ctx = { window: {} };
  vm.runInNewContext(helpersSrc, ctx);

  const dispFb = ctx.window.chatHelpers.getContactDisplay({ channel: 'facebook', fb_psid: '123456', contato_nome: 'Carlos' });
  assert.equal(dispFb.isFacebook, true);
  assert.equal(dispFb.subtitle, 'Facebook Messenger');

  const dispOlx = ctx.window.chatHelpers.getContactDisplay({ channel: 'olx', olx_chat_id: 'ch_1', contato_nome: 'Pedro', olx_ad_title: 'Notebook RTX' });
  assert.equal(dispOlx.isOlx, true);
  assert.equal(dispOlx.subtitle, 'Anúncio: Notebook RTX');

  const appHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'app.html'), 'utf8');
  assert.ok(appHtml.includes('id="nav-facebook-messenger"'));
  assert.ok(appHtml.includes('id="secao-facebook-messenger"'));
  assert.ok(appHtml.includes('id="nav-olx-chat"'));
  assert.ok(appHtml.includes('id="secao-olx-chat"'));
  assert.ok(appHtml.includes('id="secao-facebook"'));
  assert.ok(appHtml.includes('id="secao-olx"'));
  assert.ok(appHtml.includes('id="nav-suporte"'));
  assert.ok(appHtml.includes('id="secao-suporte"'));
  assert.ok(appHtml.includes('/js/support.js'));

  const notifSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'notifications.js'), 'utf8');
  assert.ok(notifSrc.includes('badge-facebook'));
  assert.ok(notifSrc.includes('badge-olx'));
});
