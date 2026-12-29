'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const gemini = require('../../src/services/gemini-copilot');
const aiAutoReply = require('../../src/services/ai-auto-reply');
const socketsMod = require('../../src/sockets');
const authMiddleware = require('../../src/middleware/auth');
const aiRouter = require('../../src/routes/ai-copilot');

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

test('maskApiKey e sanitizeConfigForClient nunca expõem api_key em texto plano', () => {
  assert.equal(gemini.maskApiKey('AIzaSyD1234567890abcd'), 'AIza••••abcd');
  assert.equal(gemini.maskApiKey(''), '');

  const sanitized = gemini.sanitizeConfigForClient({
    enabled: true,
    api_key: 'AIzaSyD1234567890abcd',
    model: 'gemini-3.5-flash-lite',
    company_name: 'JC Atendimento',
  });
  assert.equal(sanitized.has_api_key, true);
  assert.equal(sanitized.api_key_masked, 'AIza••••abcd');
  assert.equal('api_key' in sanitized, false);
  // Migração automática de modelos legados 2.x para 3.5-flash-lite
  assert.equal(gemini.normalizeModel('gemini-2.5-flash'), 'gemini-3.5-flash-lite');
});

test('isCopilotAllowedForConversation valida global, canal, departamento, grupos e pausa individual', () => {
  const baseCfg = {
    enabled: true,
    api_key: 'AIzaSyTest1234',
    enabled_channels: ['whatsapp'],
    enabled_departments: ['vendas'],
    allow_groups: false,
  };

  assert.equal(gemini.isCopilotAllowedForConversation({ ...baseCfg, enabled: false }, {}).allowed, false);
  assert.equal(gemini.isCopilotAllowedForConversation({ ...baseCfg, api_key: '' }, {}).allowed, false);
  assert.equal(gemini.isCopilotAllowedForConversation(baseCfg, { channel: 'whatsapp', departamento_id: 'vendas', ai_disabled: true }).reason, 'disabled_conversation');
  assert.equal(gemini.isCopilotAllowedForConversation(baseCfg, { channel: 'whatsapp', departamento_id: 'vendas', is_group: true }).reason, 'disabled_groups');
  assert.equal(gemini.isCopilotAllowedForConversation(baseCfg, { channel: 'instagram', departamento_id: 'vendas' }).reason, 'disabled_channel');
  assert.equal(gemini.isCopilotAllowedForConversation(baseCfg, { channel: 'whatsapp', departamento_id: 'suporte' }).reason, 'disabled_department');
  assert.equal(gemini.isCopilotAllowedForConversation(baseCfg, { channel: 'whatsapp', departamento_id: 'vendas' }).allowed, true);
  // enabled_departments vazio = todos os departamentos liberados
  assert.equal(gemini.isCopilotAllowedForConversation({ ...baseCfg, enabled_departments: [] }, { channel: 'whatsapp', departamento_id: 'suporte' }).allowed, true);
});

test('readSafeMediaParts lê áudio/imagem válidos, normaliza MIME com codecs e bloqueia path traversal', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpp-ai-media-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'foto 1.png'), Buffer.from('PNGDATA'));
    fs.writeFileSync(path.join(tmpDir, 'audio.ogg'), Buffer.from('OGGDATA'));
    fs.writeFileSync(path.join(tmpDir, 'doc.pdf'), Buffer.from('PDFDATA'));

    const msgs = [
      { media_path: '/api/uploads/..%2Fsecret.png', media_mime: 'image/png' }, // path traversal bloqueado
      { media_path: '/api/uploads/doc.pdf', media_mime: 'application/pdf' }, // MIME não suportado
      { media_path: '/api/uploads/foto%201.png', media_mime: 'image/png' },
      { media_path: '/api/uploads/audio.ogg?v=1', media_mime: 'audio/ogg; codecs=opus' },
    ];

    const parts = gemini.readSafeMediaParts(msgs, tmpDir);
    assert.equal(parts.length, 2);
    assert.equal(parts[0].inline_data.mime_type, 'image/png');
    assert.equal(Buffer.from(parts[0].inline_data.data, 'base64').toString(), 'PNGDATA');
    assert.equal(parts[1].inline_data.mime_type, 'audio/ogg');
    assert.equal(Buffer.from(parts[1].inline_data.data, 'base64').toString(), 'OGGDATA');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('generateCopilotResponse envia x-goog-api-key no header (nunca na URL) e trata erros HTTP amigavelmente', async () => {
  let capturedUrl = '';
  let capturedHeaders = null;
  const okFetch = async (url, opts) => {
    capturedUrl = url;
    capturedHeaders = opts.headers;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Olá! Podemos ajudar sim, abrimos sábado até 12h.' }] } }],
      }),
    };
  };

  const res = await gemini.generateCopilotResponse({
    mode: 'suggest',
    conversation: { channel: 'whatsapp', contato_nome: 'Carlos' },
    messages: [{ direction: 'incoming', type: 'text', content: 'Vocês abrem sábado?' }],
    config: { enabled: true, api_key: 'AIzaSySecretKey999', model: 'gemini-3.5-flash-lite', include_media: false },
    fetchImpl: okFetch,
  });

  assert.equal(res.text, 'Olá! Podemos ajudar sim, abrimos sábado até 12h.');
  assert.equal(capturedUrl.includes('AIzaSySecretKey999'), false);
  assert.equal(capturedHeaders['x-goog-api-key'], 'AIzaSySecretKey999');

  // Erro 429 mapeado em português
  await assert.rejects(
    () => gemini.generateCopilotResponse({
      mode: 'suggest',
      conversation: {},
      messages: [],
      config: { enabled: true, api_key: 'AIzaSySecretKey999', include_media: false },
      fetchImpl: async () => ({ ok: false, status: 429, text: async () => '{"error":{"message":"Quota"}}' }),
    }),
    /Limite temporário do plano Gemini/
  );
});

test('Rotas /api/ai salvam config preservando api_key, alternam conversa e executam /suggest', async () => {
  const configs = new Map();
  const convStore = new Map([
    ['conv_1', { id: 'conv_1', channel: 'whatsapp', departamento_id: 'atendimento', status: 'pendente', ai_disabled: false, contato_nome: 'Ana' }],
  ]);

  const fakeDb = {
    users: {
      getByIdWithRelations: async () => ({
        id: 'u_admin',
        nome: 'Admin',
        cargo_id: 'admin',
        cargo_nivel: 3,
        departamento_id: 'atendimento',
        ativo: true,
      }),
    },
    roles: {
      getPermissions: async () => ['ai.use', 'ai.manage'],
    },
    channelConfigs: {
      get: async (id) => configs.get(id) || null,
      set: async (id, patch) => {
        const next = { ...(configs.get(id) || {}), ...patch };
        configs.set(id, next);
        return next;
      },
    },
    conversations: {
      getByIdWithRelations: async (id) => convStore.get(id) || null,
      update: async (id, patch) => {
        const next = { ...(convStore.get(id) || {}), ...patch };
        convStore.set(id, next);
        return next;
      },
    },
    messages: {
      listByConversationWithUsers: async () => [
        { direction: 'incoming', type: 'text', content: 'Bom dia, aceitam PIX?' },
      ],
    },
    auditLogs: {
      create: async () => ({ id: 'a1' }),
    },
  };
  const fakeAuth = { verifyIdToken: async () => ({ uid: 'u_admin' }) };

  authMiddleware.setAuthDepsForTest({ db: fakeDb, auth: fakeAuth });
  aiRouter.setFetchForTest(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Bom dia, Ana! Aceitamos PIX sim.' }] } }],
    }),
  }));

  try {
    const app = express();
    app.use(express.json());
    app.use('/api/ai', aiRouter);

    await withServer(app, async (baseUrl) => {
      const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };

      // 1. Salva chave e ativa
      const put1 = await fetch(`${baseUrl}/api/ai/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          enabled: true,
          api_key: 'AIzaSyFakeKey1234',
          model: 'gemini-3.5-flash-lite',
          enabled_channels: ['whatsapp'],
          enabled_departments: [],
        }),
      });
      assert.equal(put1.status, 200);
      const put1Json = await put1.json();
      assert.equal(put1Json.config.has_api_key, true);
      assert.equal(put1Json.config.api_key_masked, 'AIza••••1234');
      assert.equal('api_key' in put1Json.config, false);

      // 2. Atualiza sem reenviar api_key -> preserva a anterior
      const put2 = await fetch(`${baseUrl}/api/ai/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ company_name: 'JC Tech' }),
      });
      assert.equal(put2.status, 200);
      assert.equal(configs.get('gemini_copilot').api_key, 'AIzaSyFakeKey1234');

      // 3. Gera sugestão na conversa
      const sug = await fetch(`${baseUrl}/api/ai/suggest`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversation_id: 'conv_1', mode: 'suggest' }),
      });
      assert.equal(sug.status, 200);
      const sugJson = await sug.json();
      assert.equal(sugJson.text, 'Bom dia, Ana! Aceitamos PIX sim.');

      // 4. Pausa IA apenas nesta conversa e verifica bloqueio
      const tog = await fetch(`${baseUrl}/api/ai/conversation/conv_1/toggle`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ai_disabled: true }),
      });
      assert.equal(tog.status, 200);
      const sugBlocked = await fetch(`${baseUrl}/api/ai/suggest`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversation_id: 'conv_1', mode: 'suggest' }),
      });
      assert.equal(sugBlocked.status, 400);
    });
  } finally {
    aiRouter.setFetchForTest(null);
    authMiddleware.setAuthDepsForTest(null);
  }
});

test('parseRoutingBlock e detectKeywordHandoff extraem setor, motivo e removem bloco JSON do texto final', () => {
  const departments = [
    { id: 'atendimento', nome: 'Atendimento' },
    { id: 'financeiro', nome: 'Financeiro' },
  ];
  const raw = 'Olá! Vou pedir para o financeiro emitir sua segunda via.\n[[ROUTING_JSON]]{"department_id":"financeiro","handoff_recommended":true,"reason":"Cliente solicitou 2a via de boleto"}[[/ROUTING_JSON]]';
  const kw = gemini.detectKeywordHandoff(
    [{ direction: 'incoming', content: 'Quero falar com o gerente sobre meu boleto' }],
    'gerente, reclamação'
  );
  assert.equal(kw, 'gerente');

  const parsed = gemini.parseRoutingBlock(raw, departments, {
    handoff_message: 'Encaminhando para {{departamento}} agora!',
  }, kw);
  assert.equal(parsed.cleanText, 'Olá! Vou pedir para o financeiro emitir sua segunda via.');
  assert.equal(parsed.routing.suggested_department_id, 'financeiro');
  assert.equal(parsed.routing.suggested_department_name, 'Financeiro');
  assert.equal(parsed.routing.handoff_recommended, true);
  assert.equal(parsed.routing.matched_keyword, 'gerente');
  assert.equal(parsed.routing.handoff_message_preview, 'Encaminhando para Financeiro agora!');
});

test('aiAutoReply não agenda quando ai_auto_reply é false (padrão) e executa + desliga no transbordo humano quando ON', async () => {
  const sentPayloads = [];
  const convData = {
    id: 'conv_auto_1',
    channel: 'whatsapp',
    contact_id: 'ct_1',
    departamento_id: 'atendimento',
    status: 'pendente',
    ai_auto_reply: false,
    ai_disabled: false,
    contato_nome: 'João',
    wa_id: '5511999990000',
  };
  const fakeDb = {
    channelConfigs: {
      get: async () => ({
        enabled: true,
        api_key: 'AIzaSyTestAuto',
        model: 'gemini-3.5-flash-lite',
        send_delay_seconds: 2,
        routing_enabled: true,
        handoff_keywords: 'gerente',
        include_media: false,
      }),
    },
    conversations: {
      getById: async () => ({ ...convData }),
      getByIdWithRelations: async () => ({ ...convData }),
      update: async (id, patch) => Object.assign(convData, patch),
    },
    contacts: {
      getById: async () => ({ id: 'ct_1', wa_id: '5511999990000', wa_jid: '5511999990000@s.whatsapp.net' }),
    },
    departments: {
      list: async () => [
        { id: 'atendimento', nome: 'Atendimento' },
        { id: 'financeiro', nome: 'Financeiro' },
      ],
    },
    messages: {
      listByConversationWithUsers: async () => [
        { direction: 'incoming', type: 'text', content: 'Quero falar com o gerente sobre boleto' },
      ],
      create: async (m) => ({ id: 'm_out_1', ...m }),
      update: async (id, patch) => ({ id, ...patch }),
    },
  };
  const fakeWa = {
    isConnected: () => true,
    sendMessage: async (jid, text) => {
      sentPayloads.push({ jid, text });
      return { key: { id: 'wa_msg_1' } };
    },
  };

  // Padrão OFF -> não agenda
  const rOff = await aiAutoReply.scheduleAutoReply({ conversation: convData, db: fakeDb, wa: fakeWa });
  assert.equal(rOff.scheduled, false);
  assert.equal(rOff.reason, 'auto_reply_disabled');

  // Habilitado pelo atendente -> gera preview agendado e permite cancelar antes do envio
  convData.ai_auto_reply = true;
  const previewEvents = [];
  const fakeIo = {
    to: () => ({ emit: () => {} }),
    emit: (ev, payload) => { if (ev === 'ai:auto_preview') previewEvents.push(payload); },
  };
  const mockGeminiFetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            text: 'Vou te encaminhar para o setor Financeiro agora.\n[[ROUTING_JSON]]{"department_id":"financeiro","handoff_recommended":true,"reason":"Pedido de gerente e boleto"}[[/ROUTING_JSON]]',
          }],
        },
      }],
    }),
  });

  const rScheduled = await aiAutoReply.executeAutoReply({
    conversationId: 'conv_auto_1',
    db: fakeDb,
    wa: fakeWa,
    io: fakeIo,
    fetchImpl: mockGeminiFetch,
    randomFn: () => 0.75,
  });
  assert.equal(rScheduled.scheduled, true);
  assert.equal(rScheduled.sent, false);
  assert.equal(rScheduled.delayMs, 1500);
  assert.equal(rScheduled.delayMaxSeconds, 2);
  assert.equal(rScheduled.text, 'Vou te encaminhar para o setor Financeiro agora.');
  assert.ok(previewEvents.some((e) => e.status === 'generating'));
  assert.ok(previewEvents.some((e) => e.status === 'scheduled' && e.text === 'Vou te encaminhar para o setor Financeiro agora.'));
  assert.equal(sentPayloads.length, 0);

  // Cancelamento impede o envio
  assert.equal(aiAutoReply.cancelAutoReply('conv_auto_1', fakeIo), true);
  assert.ok(previewEvents.some((e) => e.status === 'cancelled'));
  assert.equal(sentPayloads.length, 0);

  // Execução sem cancelamento envia automaticamente, encaminha setor e desliga automático no handoff
  const rExec = await aiAutoReply.executeAutoReply({
    conversationId: 'conv_auto_1',
    db: fakeDb,
    wa: fakeWa,
    io: fakeIo,
    skipSendDelay: true,
    fetchImpl: mockGeminiFetch,
  });
  assert.equal(rExec.sent, true);
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].text, 'Vou te encaminhar para o setor Financeiro agora.');
  assert.equal(convData.departamento_id, 'financeiro');
  assert.equal(convData.ai_auto_reply, false); // desligou automaticamente no transbordo humano
  aiAutoReply.clearAllPending();
});

test('POST /api/ai/conversation/:id/auto-reply reabre conversa resolvida e pausa bot legado', async () => {
  const configs = new Map([['gemini_copilot', { enabled: true, api_key: 'AIzaSyFakeKey9999', enabled_channels: ['whatsapp'], enabled_departments: [] }]]);
  const convStore = new Map([
    ['conv_res', { id: 'conv_res', channel: 'whatsapp', departamento_id: 'atendimento', status: 'resolvida', bot_paused: false, ai_disabled: false, ai_auto_reply: false }],
  ]);

  const fakeDb = {
    users: {
      getByIdWithRelations: async () => ({ id: 'u1', nome: 'Admin', cargo_id: 'admin', cargo_nivel: 3, departamento_id: 'atendimento', ativo: true }),
    },
    roles: { getPermissions: async () => ['ai.use', 'ai.manage'] },
    channelConfigs: { get: async (id) => configs.get(id) || null },
    conversations: {
      getByIdWithRelations: async (id) => convStore.get(id) || null,
      update: async (id, patch) => Object.assign(convStore.get(id), patch),
    },
    messages: { listByConversationWithUsers: async () => [] },
  };
  authMiddleware.setAuthDepsForTest({ db: fakeDb, auth: { verifyIdToken: async () => ({ uid: 'u1' }) } });
  try {
    const app = express();
    app.use(express.json());
    app.use('/api/ai', aiRouter);
    await withServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ai/conversation/conv_res/auto-reply`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ai_auto_reply: true }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ai_auto_reply, true);
      assert.equal(body.bot_paused, true);
      assert.equal(body.status, 'em_triagem');
      assert.equal(body.assigned_user_id, null);
      assert.equal(body.triage_source, 'ia');
      assert.equal(body.reopened, true);
      assert.equal(convStore.get('conv_res').status, 'em_triagem');
      assert.equal(convStore.get('conv_res').assigned_user_id, null);
      assert.equal(convStore.get('conv_res').bot_paused, true);

      // Ao desligar o modo automático sem atendente vinculado, retorna para pendente
      const resOff = await fetch(`${baseUrl}/api/ai/conversation/conv_res/auto-reply`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ai_auto_reply: false }),
      });
      assert.equal(resOff.status, 200);
      const bodyOff = await resOff.json();
      assert.equal(bodyOff.ai_auto_reply, false);
      assert.equal(bodyOff.status, 'pendente');
      assert.equal(convStore.get('conv_res').status, 'pendente');
    });
  } finally {
    authMiddleware.setAuthDepsForTest(null);
  }
});

test('emitToAuthorizedSockets entrega eventos em tempo real apenas a sockets autorizados', () => {
  const receivedAdmin = [];
  const receivedAgentSame = [];
  const receivedAgentOther = [];
  const fakeIo = {
    sockets: {
      sockets: new Map([
        ['s1', { user: { id: 'u1', cargo_nivel: 3, departamento_id: 'd1' }, emit: (e, p) => receivedAdmin.push({ e, p }) }],
        ['s2', { user: { id: 'u2', cargo_nivel: 1, departamento_id: 'd1' }, emit: (e, p) => receivedAgentSame.push({ e, p }) }],
        ['s3', { user: { id: 'u3', cargo_nivel: 1, departamento_id: 'd2' }, emit: (e, p) => receivedAgentOther.push({ e, p }) }],
      ]),
    },
  };
  const conv = { id: 'c1', departamento_id: 'd1', status: 'pendente', is_group: false };
  const sent = socketsMod.emitToAuthorizedSockets(fakeIo, conv, 'message:new', { id: 'm1', conversationId: 'c1' });
  assert.equal(sent, 2);
  assert.equal(receivedAdmin.length, 1);
  assert.equal(receivedAgentSame.length, 1);
  assert.equal(receivedAgentOther.length, 0);
});

test('db.js expõe ai_auto_reply e ai_disabled em formatConversationWithRelations e getByIdWithRelations', () => {
  const dbSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'db.js'), 'utf8');
  const matchesAuto = dbSrc.match(/ai_auto_reply:\s*Boolean\(/g) || [];
  const matchesDisabled = dbSrc.match(/ai_disabled:\s*Boolean\(/g) || [];
  assert.ok(matchesAuto.length >= 3, 'ai_auto_reply deve estar presente em create, formatConversationWithRelations e getByIdWithRelations');
  assert.ok(matchesDisabled.length >= 3, 'ai_disabled deve estar presente em create, formatConversationWithRelations e getByIdWithRelations');
});

test('frontend registra painel Copiloto IA no chat e tela de configuração em IA Humanizada', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'app.html'), 'utf8');
  assert.ok(html.includes('id="btnCopilotoIA"'));
  assert.ok(html.includes('id="painelCopilotoIA"'));
  assert.ok(html.includes('id="btnIaAutoReply"'));
  assert.ok(html.includes('id="dotIaAutoAtivo"'));
  assert.ok(html.includes('id="iaAutoPreviewCard"'));
  assert.ok(html.includes('id="btnIaAutoCancel"'));
  assert.ok(html.includes('id="iaApiKey"'));
  assert.ok(html.includes('id="iaDeptCheckboxes"'));
  assert.ok(html.includes('id="iaSendDelay"'));
  assert.ok(html.includes('id="iaRoutingEnabled"'));
  assert.ok(html.includes('id="iaDeptRulesList"'));
  assert.ok(html.includes('id="iaChatRoutingBox"'));
  assert.ok(html.includes('id="iaChatDelayBar"'));
  assert.ok(html.includes('value="activate_ai_copilot"'));
  assert.ok(html.includes('id="iaOrchestrationMode"'));
  assert.ok(html.includes('id="iaMaxAutoReplies"'));
  assert.ok(html.includes('id="iaMaxOutputTokens"'));
  assert.ok(html.includes('id="autoCfgDelayGeral"'));
  assert.ok(html.includes('<script src="/js/ai-copilot.js"></script>'));
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'ai-copilot.js'), 'utf8');
  assert.ok(js.includes('conversationId: targetConvId'));
  assert.ok(js.includes('window.chat.inserirMensagem(res.message)'));
  assert.equal(js.includes('adicionarMensagem'), false);
  const chatJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'chat.js'), 'utf8');
  assert.ok(chatJs.includes("'/api/messages?conversationId=' + encodeURIComponent(convIdAlvo)"));
  assert.equal(chatJs.includes('/api/messages/${encodeURIComponent(convIdAlvo)}'), false);
});

test('Unificação Automações ↔ IA Humanizada: ação activate_ai_copilot valida, reabre conversa e funciona no simulador', async () => {
  const engine = require('../../src/automations/engine');

  const v = engine.validateAutomationPayload({
    nome: 'Fora do Horário → IA',
    evento: 'out_of_hours',
    condicoes: { match_type: 'any', valores: [] },
    acoes: [{ tipo: 'activate_ai_copilot', responder_agora: true }],
  });
  assert.equal(v.ok, true, `Erros inesperados: ${(v.errors || []).join(', ')}`);
  assert.equal(v.normalized.acoes[0].tipo, 'activate_ai_copilot');
  assert.equal(v.normalized.acoes[0].responder_agora, true);

  const res = await engine.processIncomingEvent(
    {
      isNewConversation: true,
      conversation: { id: 'c_ooh', status: 'resolvida', departamento_id: 'atendimento', ai_auto_reply: false, bot_paused: false },
      contact: { id: 'ct_ooh', nome: 'Maria' },
      message: { direction: 'incoming', content: 'Oi, vocês consertam notebook?' },
      now: Date.now(),
    },
    {
      dryRun: true,
      forceWithinBusinessHours: false,
      settings: { habilitado: true, cooldown_fora_horario_min: 60 },
      rules: [{
        id: 'r_ooh_ai',
        nome: 'Fora do Horário → IA',
        ativo: true,
        prioridade: 1,
        evento: 'out_of_hours',
        condicoes: { match_type: 'any', valores: [] },
        parar_fluxo: true,
        acoes: [{ tipo: 'activate_ai_copilot', responder_agora: true }],
      }],
      departments: [{ id: 'atendimento', nome: 'Atendimento' }],
    }
  );

  assert.equal(res.executed, true);
  assert.equal(res.resultingConversation.ai_auto_reply, true);
  assert.equal(res.resultingConversation.ai_disabled, false);
  assert.equal(res.resultingConversation.bot_paused, true);
  assert.equal(res.resultingConversation.status, 'em_triagem');
  assert.equal(res.resultingConversation.assigned_user_id, null);
  assert.ok(res.outboundMessages.some((m) => m.text.includes('IA Humanizada ativada')));
});

test('buildBusinessHoursPromptBlock injeta status ABERTA/FECHADA no prompt do Gemini', () => {
  const autoSettings = {
    habilitado: true,
    fuso_horario: 'America/Sao_Paulo',
    horario_atendimento: {
      habilitado: true,
      dias: {
        '0': { ativo: false, inicio: '08:00', fim: '12:00' },
        '1': { ativo: true, inicio: '08:00', fim: '18:00' },
        '2': { ativo: true, inicio: '08:00', fim: '18:00' },
        '3': { ativo: true, inicio: '08:00', fim: '18:00' },
        '4': { ativo: true, inicio: '08:00', fim: '18:00' },
        '5': { ativo: true, inicio: '08:00', fim: '18:00' },
        '6': { ativo: false, inicio: '08:00', fim: '12:00' },
      },
    },
  };

  // Segunda-feira 10:00 BRT (13:00 UTC) -> ABERTA
  const mon10am = Date.UTC(2026, 11, 28, 13, 0, 0);
  const openBlock = gemini.buildBusinessHoursPromptBlock(autoSettings, mon10am);
  assert.ok(openBlock.includes('ABERTA'));

  // Segunda-feira 21:00 BRT (00:00 UTC terça) -> FECHADA
  const mon9pm = Date.UTC(2026, 11, 29, 0, 0, 0);
  const closedBlock = gemini.buildBusinessHoursPromptBlock(autoSettings, mon9pm);
  assert.ok(closedBlock.includes('FECHADA'));
  assert.ok(closedBlock.includes('fora do expediente'));
});

test('Controle de Tokens: normalizeConfig limita valores e executeAutoReply pausa ao atingir max_auto_replies_per_conversation', async () => {
  const cfg = gemini.normalizeConfig({
    orchestration_mode: 'ai_fallback',
    max_auto_replies_per_conversation: 50, // clamp -> 30
    max_output_tokens: 9999, // clamp -> 1200
  });
  assert.equal(cfg.orchestration_mode, 'ai_fallback');
  assert.equal(cfg.max_auto_replies_per_conversation, 30);
  assert.equal(cfg.max_output_tokens, 1200);

  const cfgDefault = gemini.normalizeConfig({
    orchestration_mode: 'invalido',
    max_auto_replies_per_conversation: '',
    max_output_tokens: '',
  });
  assert.equal(cfgDefault.orchestration_mode, 'rules_only');
  assert.equal(cfgDefault.max_auto_replies_per_conversation, 6);
  assert.equal(cfgDefault.max_output_tokens, 600);

  const convData = {
    id: 'conv_tok_1',
    channel: 'whatsapp',
    contact_id: 'ct_tok',
    departamento_id: 'atendimento',
    status: 'pendente',
    ai_auto_reply: true,
    ai_disabled: false,
    bot_paused: false,
  };
  let fetchCalled = false;
  const fakeDb = {
    channelConfigs: {
      get: async () => ({
        enabled: true,
        api_key: 'AIzaSyTestTokenGuard',
        max_auto_replies_per_conversation: 2,
        include_media: false,
      }),
    },
    conversations: {
      getById: async () => ({ ...convData }),
      getByIdWithRelations: async () => ({ ...convData }),
      update: async (id, patch) => Object.assign(convData, patch),
    },
    departments: { list: async () => [{ id: 'atendimento', nome: 'Atendimento' }] },
    automationSettings: { get: async () => ({ habilitado: true }) },
    messages: {
      listByConversationWithUsers: async () => [
        { direction: 'incoming', type: 'text', content: 'Oi 1' },
        { direction: 'outgoing', type: 'text', content: 'Resp 1', is_automation: true, automation_id: 'ai_copilot_auto' },
        { direction: 'incoming', type: 'text', content: 'Oi 2' },
        { direction: 'outgoing', type: 'text', content: 'Resp 2', is_automation: true, automation_id: 'ai_copilot_auto' },
        { direction: 'incoming', type: 'text', content: 'Oi 3' },
      ],
    },
  };

  const res = await aiAutoReply.executeAutoReply({
    conversationId: 'conv_tok_1',
    db: fakeDb,
    fetchImpl: async () => { fetchCalled = true; return { ok: true, status: 200, text: async () => '{}' }; },
  });
  assert.equal(res.sent, false);
  assert.equal(res.reason, 'token_guard_limit_reached');
  assert.equal(res.status, 'aguardando_resposta');
  assert.equal(fetchCalled, false, 'Não deve gastar tokens chamando o Gemini após atingir o limite');
  assert.equal(convData.ai_auto_reply, false);
  assert.equal(convData.bot_paused, true);
  assert.equal(convData.status, 'aguardando_resposta');
  assert.equal(convData.ai_briefing && convData.ai_briefing.alert_type, 'limit_reached');
});

test('Orquestrador ai_fallback aciona IA quando nenhuma regra determinística casa e não aciona em rules_only', async () => {
  const engine = require('../../src/automations/engine');

  const convState = {
    id: 'conv_fb_1',
    channel: 'whatsapp',
    departamento_id: 'atendimento',
    status: 'pendente',
    ai_auto_reply: false,
    ai_disabled: false,
    bot_paused: false,
  };
  const makeDb = (mode) => ({
    automationSettings: { get: async () => ({ habilitado: true, pausar_quando_atribuida: true }) },
    automations: { list: async () => [] },
    departments: { list: async () => [{ id: 'atendimento', nome: 'Atendimento' }] },
    conversations: {
      update: async (id, patch) => Object.assign(convState, patch),
    },
    channelConfigs: {
      get: async () => ({
        enabled: true,
        api_key: 'AIzaSyTestFallback',
        enabled_channels: ['whatsapp'],
        enabled_departments: [],
        orchestration_mode: mode,
      }),
    },
    automationLogs: { create: async () => ({ id: 'l1' }) },
  });

  // Em rules_only (padrão econômico): NÃO ativa IA sozinho
  const resRulesOnly = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: { ...convState }, contact: { id: 'c1', nome: 'Pedro' }, message: { direction: 'incoming', content: 'Vocês trocam tela de Dell?' } },
    { db: makeDb('rules_only') }
  );
  assert.equal(resRulesOnly.executed, false);
  assert.equal(convState.ai_auto_reply, false);

  // Em ai_fallback: ativa IA automaticamente quando nenhuma regra casa
  const resFallback = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: { ...convState }, contact: { id: 'c1', nome: 'Pedro' }, message: { direction: 'incoming', content: 'Vocês trocam tela de Dell?' } },
    { db: makeDb('ai_fallback') }
  );
  aiAutoReply.clearAllPending();
  assert.equal(resFallback.executed, true);
  assert.equal(convState.ai_auto_reply, true);
  assert.equal(convState.bot_paused, true);
  assert.ok(resFallback.matchedRules.some((r) => r.id === 'ai_orchestrator_fallback'));
});

test('Delay geral aleatório anti-ban (0 a N s): sorteia intervalo e atua de forma única nas Automações e na IA Humanizada', async () => {
  const { rollRandomDelay, normalizeGlobalDelayMax } = require('../../src/utils/anti-ban-delay');
  const engine = require('../../src/automations/engine');

  assert.equal(normalizeGlobalDelayMax('', 5), 5);
  assert.equal(normalizeGlobalDelayMax(999, 5), 120);
  assert.equal(normalizeGlobalDelayMax(0, 5), 0);

  assert.deepEqual(rollRandomDelay(5, () => 0), { maxSeconds: 5, delaySeconds: 0, delayMs: 0 });
  assert.deepEqual(rollRandomDelay(5, () => 0.6), { maxSeconds: 5, delaySeconds: 3, delayMs: 3000 });
  assert.deepEqual(rollRandomDelay(5, () => 1), { maxSeconds: 5, delaySeconds: 5, delayMs: 5000 });
  assert.deepEqual(rollRandomDelay(0, () => 0.9), { maxSeconds: 0, delaySeconds: 0, delayMs: 0 });

  // 1. Automações aplicam o delay geral aleatório (0..5s) ao enviar mensagem
  const scheduledCalls = [];
  const fakeDbAuto = {
    conversations: { getById: async () => ({ id: 'c_del', bot_paused: false, status: 'pendente' }), update: async () => ({}) },
    messages: { create: async (m) => ({ id: 'm1', ...m }), update: async () => ({}), getByIdWithUser: async () => ({}) },
    automationLogs: { create: async () => ({}) },
  };
  const fakeWaAuto = { isConnected: () => true, sendMessage: async () => ({ key: { id: 'w1' } }) };
  const autoRes = await engine.processIncomingEvent(
    {
      isNewConversation: true,
      conversation: { id: 'c_del', channel: 'whatsapp', status: 'pendente', bot_paused: false },
      contact: { id: 'ct_del', nome: 'Lucas', wa_id: '5511999991111' },
      message: { direction: 'incoming', content: 'Oi' },
    },
    {
      db: fakeDbAuto,
      wa: fakeWaAuto,
      settings: { habilitado: true, delay_geral_max_segundos: 5 },
      rules: [{
        id: 'r_welcome',
        nome: 'Boas-vindas',
        ativo: true,
        prioridade: 1,
        evento: 'first_message',
        condicoes: { match_type: 'any', valores: [] },
        parar_fluxo: true,
        acoes: [{ tipo: 'send_message', mensagem: 'Olá {{nome}}!', delay_segundos: 0 }],
      }],
      departments: [{ id: 'atendimento', nome: 'Atendimento' }],
      randomFn: () => 0.4, // 0.4 * 5s = 2000ms
      scheduleSend: (fn, ms) => { scheduledCalls.push(ms); },
    }
  );
  assert.equal(autoRes.executed, true);
  assert.deepEqual(scheduledCalls, [2000]);
  assert.equal(autoRes.outboundMessages[0].random_delay_ms, 2000);

  // 2. IA Humanizada lê o mesmo delay_geral_max_segundos unificado de automationSettings
  const convIa = {
    id: 'conv_ia_delay',
    channel: 'whatsapp',
    contact_id: 'ct_1',
    departamento_id: 'atendimento',
    status: 'pendente',
    ai_auto_reply: true,
    ai_disabled: false,
  };
  const fakeDbIa = {
    channelConfigs: { get: async () => ({ enabled: true, api_key: 'AIzaSyDelayTest', send_delay_seconds: 1, include_media: false }) },
    automationSettings: { get: async () => ({ habilitado: true, delay_geral_max_segundos: 8 }) },
    conversations: { getById: async () => ({ ...convIa }), getByIdWithRelations: async () => ({ ...convIa }), update: async () => ({}) },
    departments: { list: async () => [{ id: 'atendimento', nome: 'Atendimento' }] },
    messages: { listByConversationWithUsers: async () => [{ direction: 'incoming', type: 'text', content: 'Tem toner?' }] },
  };
  const rIa = await aiAutoReply.executeAutoReply({
    conversationId: 'conv_ia_delay',
    db: fakeDbIa,
    randomFn: () => 0.5, // 0.5 * 8s = 4000ms
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Temos sim! Qual o modelo da impressora?' }] } }] }),
    }),
  });
  aiAutoReply.clearAllPending();
  assert.equal(rIa.scheduled, true);
  assert.equal(rIa.delayMs, 4000);
  assert.equal(rIa.delaySeconds, 4);
  assert.equal(rIa.delayMaxSeconds, 8);

  // 3. PUT /api/ai/config sincroniza delay_geral_max_segundos com automationSettings.save
  let savedAutoDelay = null;
  const cfgStore = new Map();
  const fakeDbSync = {
    users: { getByIdWithRelations: async () => ({ id: 'u_adm', nome: 'Admin', cargo_id: 'admin', cargo_nivel: 3, departamento_id: 'atendimento', ativo: true }) },
    roles: { getPermissions: async () => ['ai.use', 'ai.manage'] },
    channelConfigs: {
      get: async (id) => cfgStore.get(id) || null,
      set: async (id, patch) => { const n = { ...(cfgStore.get(id) || {}), ...patch }; cfgStore.set(id, n); return n; },
    },
    automationSettings: {
      get: async () => ({ habilitado: true, delay_geral_max_segundos: savedAutoDelay ?? 5 }),
      save: async (patch) => { if (patch.delay_geral_max_segundos !== undefined) savedAutoDelay = patch.delay_geral_max_segundos; return { delay_geral_max_segundos: savedAutoDelay }; },
    },
    auditLogs: { create: async () => ({ id: 'a1' }) },
  };
  authMiddleware.setAuthDepsForTest({ db: fakeDbSync, auth: { verifyIdToken: async () => ({ uid: 'u_adm' }) } });
  try {
    const app = express();
    app.use(express.json());
    app.use('/api/ai', aiRouter);
    await withServer(app, async (baseUrl) => {
      const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };
      const putRes = await fetch(`${baseUrl}/api/ai/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ delay_geral_max_segundos: 7 }),
      });
      assert.equal(putRes.status, 200);
      assert.equal(savedAutoDelay, 7);
      const stRes = await fetch(`${baseUrl}/api/ai/status`, { headers });
      const stJson = await stRes.json();
      assert.equal(stJson.status.delay_geral_max_segundos, 7);
      assert.equal(stJson.status.send_delay_seconds, 7);
    });
  } finally {
    authMiddleware.setAuthDepsForTest(null);
  }
});

test('Regras de status: Em Atendimento exclusivo com atendente humano, IA/Automação como Em Triagem e exibição do atendente', async () => {
  const db = require('../../src/db');
  const engine = require('../../src/automations/engine');

  // 1. Invariante de resolveEffectiveStatus + resolveTriageSource
  assert.equal(db.resolveEffectiveStatus({ status: 'em_atendimento', assigned_user_id: null }), 'pendente');
  assert.equal(db.resolveEffectiveStatus({ status: 'em_atendimento', assigned_user_id: 'u_1' }), 'em_atendimento');
  assert.equal(db.resolveEffectiveStatus({ status: 'pendente', assigned_user_id: null, ai_auto_reply: true }), 'em_triagem');
  assert.equal(db.resolveTriageSource({ status: 'pendente', assigned_user_id: null, ai_auto_reply: true }), 'ia');
  assert.equal(db.resolveEffectiveStatus({ status: 'pendente', assigned_user_id: null, triage_state: { active: true } }), 'em_triagem');
  assert.equal(db.resolveTriageSource({ status: 'pendente', assigned_user_id: null, triage_state: { active: true } }), 'automacao');
  assert.equal(db.resolveEffectiveStatus({ status: 'em_atendimento', assigned_user_id: null, ai_auto_reply: true }), 'em_triagem');
  assert.equal(db.resolveEffectiveStatus({ status: 'em_triagem', assigned_user_id: null, ai_auto_reply: false, triage_state: null }), 'pendente');
  assert.equal(db.resolveEffectiveStatus({ status: 'resolvida', assigned_user_id: null, ai_auto_reply: false }), 'resolvida');

  // 2. Menu de triagem (Automação) marca status como em_triagem e ao encaminhar volta para pendente (fila do setor)
  const menuRes = await engine.processIncomingEvent(
    {
      isNewConversation: true,
      conversation: { id: 'c_menu', status: 'pendente', departamento_id: 'atendimento', assigned_user_id: null },
      contact: { id: 'ct_m', nome: 'Carla' },
      message: { direction: 'incoming', content: 'Oi' },
    },
    {
      dryRun: true,
      settings: { habilitado: true },
      rules: [{
        id: 'r_menu',
        nome: 'Menu',
        ativo: true,
        prioridade: 1,
        evento: 'first_message',
        condicoes: { match_type: 'any', valores: [] },
        parar_fluxo: true,
        acoes: [{
          tipo: 'start_triage_menu',
          step_id: 'menu_1',
          mensagem: '1 - Suporte',
          opcoes: [{ chave: '1', rotulo: 'Suporte', acao_opcao: 'route_department', departamento_id: 'suporte' }],
        }],
      }],
      departments: [{ id: 'atendimento', nome: 'Atendimento' }, { id: 'suporte', nome: 'Suporte' }],
    }
  );
  assert.equal(menuRes.resultingConversation.status, 'em_triagem');
  assert.equal(menuRes.resultingConversation.assigned_user_id, null);

  const routedRes = await engine.processIncomingEvent(
    {
      isNewConversation: false,
      conversation: menuRes.resultingConversation,
      contact: { id: 'ct_m', nome: 'Carla' },
      message: { direction: 'incoming', content: '1' },
    },
    {
      dryRun: true,
      settings: { habilitado: true },
      rules: [],
      departments: [{ id: 'atendimento', nome: 'Atendimento' }, { id: 'suporte', nome: 'Suporte' }],
    }
  );
  assert.equal(routedRes.resultingConversation.departamento_id, 'suporte');
  assert.equal(routedRes.resultingConversation.status, 'pendente');

  // 3. HTML contém filtro Em triagem e badge de atendente no cabeçalho do chat
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'app.html'), 'utf8');
  assert.ok(html.includes('<option value="em_triagem">Em triagem</option>'));
  assert.ok(html.includes('id="chatAtendenteBadge"'));

  // 4. conversations.js e chat.js exibem "Atendido por: <Nome>" para em_atendimento e "Em Triagem" para IA/Automação
  const convJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'conversations.js'), 'utf8');
  assert.ok(convJs.includes("em_triagem: ['Em Triagem', 'badge-em_triagem']"));
  assert.ok(convJs.includes('Atendido por:'));
  const chatJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'chat.js'), 'utf8');
  assert.ok(chatJs.includes("em_triagem: ['Em Triagem', 'badge badge-em_triagem']"));
  assert.ok(chatJs.includes("document.getElementById('chatAtendenteBadge')"));
  assert.ok(chatJs.includes('Atendido por:'));
});

test('Menu de Triagem: ação da opção "Resposta por IA" (ai_reply) valida sem exigir departamento, ativa IA em Em Triagem e aparece na UI', async () => {
  const engine = require('../../src/automations/engine');

  const v = engine.validateAutomationPayload({
    nome: 'Menu com IA',
    evento: 'first_message',
    condicoes: { match_type: 'any', valores: [] },
    acoes: [{
      tipo: 'start_triage_menu',
      step_id: 'menu_ia',
      mensagem: '1 - Comercial\n2 - Tirar dúvidas com IA',
      opcoes: [
        { chave: '1', rotulo: 'Comercial', acao_opcao: 'route_department', departamento_id: 'comercial' },
        { chave: '2', rotulo: 'Dúvidas IA', apelidos: ['ia', 'duvidas'], acao_opcao: 'ai_reply', departamento_id: '', responder_agora: true, anotacao: 'Triagem: IA' },
      ],
    }],
  });
  assert.equal(v.ok, true, `Erros inesperados: ${(v.errors || []).join(', ')}`);
  assert.equal(v.normalized.acoes[0].opcoes[1].acao_opcao, 'ai_reply');
  assert.equal(v.normalized.acoes[0].opcoes[1].departamento_id, null);
  assert.equal(v.normalized.acoes[0].opcoes[1].responder_agora, true);

  // Passo 1: primeira mensagem abre menu em Em Triagem
  const step1 = await engine.processIncomingEvent(
    {
      isNewConversation: true,
      conversation: { id: 'c_opt_ia', status: 'pendente', departamento_id: 'atendimento', assigned_user_id: null },
      contact: { id: 'ct_opt', nome: 'Bruno' },
      message: { direction: 'incoming', content: 'Oi' },
    },
    {
      dryRun: true,
      settings: { habilitado: true },
      rules: [{ id: 'r_m', ...v.normalized }],
      departments: [{ id: 'atendimento', nome: 'Atendimento' }, { id: 'comercial', nome: 'Comercial' }],
    }
  );
  assert.equal(step1.resultingConversation.status, 'em_triagem');

  // Passo 2: cliente escolhe "2" -> ativa Resposta por IA, mantém Em Triagem, limpa menu e adiciona anotação
  const step2 = await engine.processIncomingEvent(
    {
      isNewConversation: false,
      conversation: step1.resultingConversation,
      contact: step1.resultingContact,
      message: { direction: 'incoming', content: '2' },
    },
    {
      dryRun: true,
      settings: { habilitado: true },
      rules: [{ id: 'r_m', ...v.normalized }],
      departments: [{ id: 'atendimento', nome: 'Atendimento' }, { id: 'comercial', nome: 'Comercial' }],
    }
  );
  assert.equal(step2.executed, true);
  assert.equal(step2.resultingConversation.ai_auto_reply, true);
  assert.equal(step2.resultingConversation.ai_disabled, false);
  assert.equal(step2.resultingConversation.bot_paused, true);
  assert.equal(step2.resultingConversation.triage_state, null);
  assert.equal(step2.resultingConversation.assigned_user_id, null);
  assert.equal(step2.resultingConversation.status, 'em_triagem');
  assert.ok(step2.addedNotes.includes('Triagem: IA'));
  assert.ok(step2.outboundMessages.some((m) => m.text.includes('Resposta por IA ativada')));

  const autoJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'automations.js'), 'utf8');
  assert.ok(autoJs.includes('value="ai_reply"'));
  assert.ok(autoJs.includes('Resposta por IA'));
});

test('Autocomplete IA em tempo real: parser, rota /api/ai/autocomplete, toggle do Admin e UI darkgreen/Tab', async () => {
  // 1. Parser limpa cercas JSON, deduplica e limita a 3
  const parsed = gemini.parseAutocompleteSuggestions('```json\n["Olá! Podemos verificar isso agora.", "Olá! Podemos verificar isso agora.", "Claro, já estou conferindo para você.", "Com certeza! Me informa o modelo?", "Extra 4"]\n```');
  assert.deepEqual(parsed, [
    'Olá! Podemos verificar isso agora.',
    'Claro, já estou conferindo para você.',
    'Com certeza! Me informa o modelo?',
  ]);

  // 2. Rota /api/ai/autocomplete respeita autocomplete_enabled (ON e OFF pelo Admin)
  const configs = new Map([['gemini_copilot', {
    enabled: true,
    api_key: 'AIzaSyAutoCompleteTest',
    model: 'gemini-3.5-flash-lite',
    autocomplete_enabled: true,
    enabled_channels: ['whatsapp'],
    enabled_departments: [],
  }]]);
  const convStore = new Map([['conv_ac_1', {
    id: 'conv_ac_1',
    channel: 'whatsapp',
    departamento_id: 'atendimento',
    status: 'em_atendimento',
    assigned_user_id: 'u_admin',
    ai_disabled: false,
    contato_nome: 'Renata',
  }]]);
  let geminiHits = 0;
  const fakeDb = {
    users: { getByIdWithRelations: async () => ({ id: 'u_admin', nome: 'Admin', cargo_id: 'admin', cargo_nivel: 3, departamento_id: 'atendimento', ativo: true }) },
    roles: { getPermissions: async () => ['ai.use', 'ai.manage'] },
    channelConfigs: {
      get: async (id) => configs.get(id) || null,
      set: async (id, patch) => { const next = { ...(configs.get(id) || {}), ...patch }; configs.set(id, next); return next; },
    },
    conversations: { getByIdWithRelations: async (id) => convStore.get(id) || null },
    messages: { listByConversationWithUsers: async () => [{ direction: 'incoming', type: 'text', content: 'Vocês têm SSD de 480GB?' }] },
    automationSettings: { get: async () => ({ habilitado: true }), save: async (p) => p },
    auditLogs: { create: async () => ({ id: 'a1' }) },
  };
  authMiddleware.setAuthDepsForTest({ db: fakeDb, auth: { verifyIdToken: async () => ({ uid: 'u_admin' }) } });
  aiRouter.setFetchForTest(async () => {
    geminiHits += 1;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ text: '["Sim, temos SSD 480GB em estoque! Quer que eu reserve um?", "Sim, temos SSD 480GB disponível hoje para retirada."]' }] } }],
      }),
    };
  });

  try {
    const app = express();
    app.use(express.json());
    app.use('/api/ai', aiRouter);
    await withServer(app, async (baseUrl) => {
      const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };

      // Habilitado -> retorna sugestões
      const acOn = await fetch(`${baseUrl}/api/ai/autocomplete`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversation_id: 'conv_ac_1', draft: 'Sim, temos' }),
      });
      assert.equal(acOn.status, 200);
      const acOnJson = await acOn.json();
      assert.equal(acOnJson.suggestions.length, 2);
      assert.equal(geminiHits, 1);

      // Admin desabilita autocomplete -> não chama Gemini e status reflete false
      const putOff = await fetch(`${baseUrl}/api/ai/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ autocomplete_enabled: false }),
      });
      assert.equal(putOff.status, 200);
      const stRes = await fetch(`${baseUrl}/api/ai/status`, { headers });
      const stJson = await stRes.json();
      assert.equal(stJson.status.autocomplete_enabled, false);

      const acOff = await fetch(`${baseUrl}/api/ai/autocomplete`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversation_id: 'conv_ac_1', draft: 'Sim, temos' }),
      });
      assert.equal(acOff.status, 200);
      const acOffJson = await acOff.json();
      assert.equal(acOffJson.disabled, true);
      assert.deepEqual(acOffJson.suggestions, []);
      assert.equal(geminiHits, 1, 'Com autocomplete desabilitado pelo Admin não deve chamar Gemini');
    });
  } finally {
    aiRouter.setFetchForTest(null);
    authMiddleware.setAuthDepsForTest(null);
  }

  // 3. HTML, CSS (balões de pensamento dark + darkgreen + texto black + pulsar) e atalho Tab no chat
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'app.html'), 'utf8');
  assert.ok(html.includes('id="iaAutocompleteEnabled"'));
  assert.ok(html.includes('id="iaAutocompleteWrap"'));
  assert.ok(html.includes('id="iaAutocompleteList"'));
  const css = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'css', 'style.css'), 'utf8');
  assert.ok(css.includes('.ia-ac-wrap'));
  assert.ok(css.includes('.ia-ac-bubble'));
  assert.ok(css.includes('background: darkgreen;'));
  assert.ok(css.includes('color: #000000;'));
  assert.ok(css.includes('@keyframes iaAcThoughtPulse'));
  const chatJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'chat.js'), 'utf8');
  assert.ok(chatJs.includes("ev.key === 'Tab'"));
  assert.ok(chatJs.includes('aceitarAutocomplete'));
  assert.ok(chatJs.includes('onInputDigitacao'));
});

test('Modo Automático Manual (absoluto): mantém Em Triagem sem atendente mesmo após encaminhar departamento, ignora limite de tokens e filtro de setor', async () => {
  const sentPayloads = [];
  const convData = {
    id: 'conv_abs_1',
    channel: 'whatsapp',
    contact_id: 'ct_abs',
    departamento_id: 'atendimento',
    assigned_user_id: null,
    status: 'em_triagem',
    ai_auto_reply: true,
    ai_auto_reply_manual: true,
    ai_auto_reply_activated_at: Date.now() - 10000,
    ai_auto_reply_last_activity_at: Date.now() - 10000,
    ai_disabled: false,
    bot_paused: true,
    contato_nome: 'Carla',
    wa_id: '5511988887777',
  };
  const msgHistory = [
    { direction: 'incoming', type: 'text', content: 'Oi' },
    { direction: 'outgoing', type: 'text', content: 'Resp 1', is_automation: true, automation_id: 'ai_copilot_auto' },
    { direction: 'incoming', type: 'text', content: 'Mais uma dúvida' },
    { direction: 'outgoing', type: 'text', content: 'Resp 2', is_automation: true, automation_id: 'ai_copilot_auto' },
    { direction: 'incoming', type: 'text', content: 'Quero falar com o gerente sobre boleto' },
  ];

  const fakeDb = {
    channelConfigs: {
      get: async () => ({
        enabled: true,
        api_key: 'AIzaSyTestAbsolute',
        model: 'gemini-3.5-flash-lite',
        send_delay_seconds: 0,
        routing_enabled: true,
        handoff_keywords: 'gerente',
        enabled_channels: ['whatsapp'],
        enabled_departments: ['atendimento'], // financeiro NÃO está na lista
        max_auto_replies_per_conversation: 2, // já tem 2 respostas da IA
        include_media: false,
      }),
    },
    conversations: {
      getById: async () => ({ ...convData }),
      getByIdWithRelations: async () => ({ ...convData }),
      update: async (id, patch) => Object.assign(convData, patch),
    },
    contacts: {
      getById: async () => ({ id: 'ct_abs', nome: 'Carla', wa_id: '5511988887777', wa_jid: '5511988887777@s.whatsapp.net' }),
    },
    departments: {
      list: async () => [
        { id: 'atendimento', nome: 'Atendimento' },
        { id: 'financeiro', nome: 'Financeiro' },
      ],
    },
    automationSettings: { get: async () => ({ habilitado: true, delay_geral_max_segundos: 0 }) },
    messages: {
      listByConversationWithUsers: async () => [...msgHistory],
      create: async (m) => {
        const created = { id: `m_out_${msgHistory.length + 1}`, ...m };
        msgHistory.push(created);
        return created;
      },
      update: async (id, patch) => ({ id, ...patch }),
    },
  };
  const fakeWa = {
    isConnected: () => true,
    sendMessage: async (jid, text) => {
      sentPayloads.push({ jid, text });
      return { key: { id: `wa_abs_${sentPayloads.length}` } };
    },
  };

  let capturedPrompt = '';
  const mockGeminiFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    capturedPrompt = body.contents[0].parts[0].text || '';
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: 'Entendi, Carla! Já anotei seu pedido sobre o boleto e continuo por aqui te ajudando.\n[[ROUTING_JSON]]{"department_id":"financeiro","handoff_recommended":true,"unable_to_answer":false,"reason":"Assunto financeiro","summary":"Cliente pediu 2ª via de boleto com urgência.","key_points":["2ª via de boleto","Pediu contato com gerente"],"next_step":"Validar emissão do boleto no sistema financeiro"}[[/ROUTING_JSON]]',
            }],
          },
        }],
      }),
    };
  };

  // 1ª execução: no modo Automático manual, NÃO transfere departamento sozinho; mantém o setor atual,
  // registra sugestão + aspectos importantes em ai_briefing, ignora limite de tokens e mantém Automático ON!
  const res1 = await aiAutoReply.executeAutoReply({
    conversationId: 'conv_abs_1',
    db: fakeDb,
    wa: fakeWa,
    skipSendDelay: true,
    fetchImpl: mockGeminiFetch,
  });
  assert.equal(res1.sent, true);
  assert.ok(capturedPrompt.includes('modo automático contínuo foi acionado manualmente'));
  assert.equal(convData.departamento_id, 'atendimento'); // NÃO troca de setor automaticamente no modo manual
  assert.equal(convData.assigned_user_id, null);
  assert.equal(convData.status, 'em_triagem');
  assert.equal(convData.ai_auto_reply, true);
  assert.equal(convData.ai_auto_reply_manual, true);
  assert.ok(convData.ai_briefing);
  assert.equal(convData.ai_briefing.suggested_department_id, 'financeiro');
  assert.equal(convData.ai_briefing.suggested_department_name, 'Financeiro');
  assert.equal(convData.ai_briefing.summary, 'Cliente pediu 2ª via de boleto com urgência.');
  assert.ok(convData.ai_briefing.key_points.includes('2ª via de boleto'));

  // 2ª mensagem do cliente após operador mover manualmente para financeiro (fora de enabled_departments):
  // a IA CONTINUA respondendo porque o modo manual é absoluto, e acumula novos pontos no repasse!
  convData.departamento_id = 'financeiro';
  msgHistory.push({ direction: 'incoming', type: 'text', content: 'Qual é o CNPJ para eu pagar via PIX?' });
  const res2 = await aiAutoReply.executeAutoReply({
    conversationId: 'conv_abs_1',
    db: fakeDb,
    wa: fakeWa,
    skipSendDelay: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: 'Claro! Posso confirmar o CNPJ para você agora mesmo.\n[[ROUTING_JSON]]{"department_id":"financeiro","handoff_recommended":false,"unable_to_answer":false,"reason":"","summary":"Cliente pediu CNPJ para pagamento via PIX.","key_points":["Pagamento via PIX","2ª via de boleto"],"next_step":""}[[/ROUTING_JSON]]',
            }],
          },
        }],
      }),
    }),
  });
  assert.equal(res2.sent, true);
  assert.equal(sentPayloads.length, 2);
  assert.equal(convData.ai_auto_reply, true);
  assert.equal(convData.ai_auto_reply_manual, true);
  assert.equal(convData.assigned_user_id, null);
  assert.equal(convData.status, 'em_triagem');
  assert.ok(convData.ai_briefing.key_points.includes('Pagamento via PIX'));
  assert.ok(convData.ai_briefing.key_points.includes('2ª via de boleto'));
  assert.equal(convData.ai_briefing.key_points.filter((p) => p.toLowerCase() === '2ª via de boleto').length, 1);
  aiAutoReply.clearAllPending();
});

test('Inatividade do Modo Automático: envia despedida após minutos configurados, respeita ação (pending/close) e cancela se cliente responder', async () => {
  // 1. Normalização e limites dos novos campos
  const cfgDef = gemini.normalizeConfig({});
  assert.equal(cfgDef.auto_reply_inactivity_minutes, 5);
  assert.equal(cfgDef.auto_reply_inactivity_action, 'pending');
  assert.ok(cfgDef.auto_reply_farewell_message.includes('{{nome}}'));

  const cfgCustom = gemini.normalizeConfig({
    auto_reply_inactivity_minutes: 0,
    auto_reply_inactivity_action: 'close',
    auto_reply_farewell_message: 'Tchau {{nome}} do setor {{departamento}} após {{minutos}} min!',
  });
  assert.equal(cfgCustom.auto_reply_inactivity_minutes, 0);
  assert.equal(cfgCustom.auto_reply_inactivity_action, 'close');
  assert.equal(cfgCustom.auto_reply_farewell_message, 'Tchau {{nome}} do setor {{departamento}} após {{minutos}} min!');

  // 2. Execução do monitor de inatividade (pending vs close)
  const t0 = 1_700_000_000_000;
  const sent = [];
  const emitted = [];
  let cfgStore = {
    enabled: true,
    api_key: 'AIzaSyInactivityTest',
    send_delay_seconds: 0,
    auto_reply_inactivity_minutes: 5,
    auto_reply_inactivity_action: 'pending',
    auto_reply_farewell_message: 'Olá {{nome}}! Sem resposta há {{minutos}} min no setor {{departamento}}, encerrando o automático.',
  };
  const convMap = new Map([
    ['conv_inact_1', {
      id: 'conv_inact_1',
      channel: 'whatsapp',
      contact_id: 'ct_i1',
      departamento_id: 'financeiro',
      assigned_user_id: null,
      status: 'em_triagem',
      ai_auto_reply: true,
      ai_auto_reply_manual: true,
      ai_auto_reply_activated_at: t0,
      ai_auto_reply_last_activity_at: t0,
      last_customer_message_at: t0,
      bot_paused: true,
    }],
  ]);

  const fakeDb = {
    channelConfigs: { get: async () => ({ ...cfgStore }) },
    conversations: {
      listActiveAutoReply: async () => Array.from(convMap.values()).filter((c) => c.ai_auto_reply && c.status !== 'resolvida'),
      getById: async (id) => (convMap.has(id) ? { ...convMap.get(id) } : null),
      update: async (id, patch) => {
        const next = { ...convMap.get(id), ...patch };
        convMap.set(id, next);
        return next;
      },
    },
    contacts: {
      getById: async () => ({ id: 'ct_i1', nome: 'Mariana', wa_id: '5511977776666', wa_jid: '5511977776666@s.whatsapp.net' }),
    },
    departments: { list: async () => [{ id: 'financeiro', nome: 'Financeiro' }] },
    automationSettings: { get: async () => ({ habilitado: true, delay_geral_max_segundos: 0 }) },
    messages: {
      create: async (m) => ({ id: `m_fw_${sent.length + 1}`, ...m }),
      update: async (id, patch) => ({ id, ...patch }),
    },
  };
  const fakeWa = {
    isConnected: () => true,
    sendMessage: async (jid, text) => {
      sent.push({ jid, text });
      return { key: { id: `wa_fw_${sent.length}` } };
    },
  };
  const fakeIo = {
    to: () => ({ emit: (ev, p) => emitted.push({ ev, p }) }),
    emit: (ev, p) => emitted.push({ ev, p }),
  };

  // Antes de 5 minutos (4m59s) -> NÃO dispara despedida
  const rEarly = await aiAutoReply.checkInactivityTimeouts({
    db: fakeDb,
    wa: fakeWa,
    io: fakeIo,
    now: t0 + (5 * 60 * 1000) - 1000,
    skipSendDelay: true,
  });
  assert.equal(rEarly.expired.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(convMap.get('conv_inact_1').ai_auto_reply, true);

  // Após 5 minutos -> envia despedida interpolada, desliga Automático e deixa Pendente no setor Financeiro
  const rExpired = await aiAutoReply.checkInactivityTimeouts({
    db: fakeDb,
    wa: fakeWa,
    io: fakeIo,
    now: t0 + (5 * 60 * 1000) + 500,
    skipSendDelay: true,
  });
  assert.equal(rExpired.expired.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'Olá Mariana! Sem resposta há 5 min no setor Financeiro, encerrando o automático.');
  assert.equal(convMap.get('conv_inact_1').ai_auto_reply, false);
  assert.equal(convMap.get('conv_inact_1').ai_auto_reply_manual, false);
  assert.equal(convMap.get('conv_inact_1').status, 'pendente');
  assert.equal(convMap.get('conv_inact_1').departamento_id, 'financeiro');
  assert.ok(emitted.some((e) => e.ev === 'conversation:updated' && e.p.inactivity_farewell === true));

  // Modo 'close': reativa e testa encerramento automático como 'resolvida'
  convMap.set('conv_inact_2', {
    id: 'conv_inact_2',
    channel: 'whatsapp',
    contact_id: 'ct_i1',
    departamento_id: 'financeiro',
    assigned_user_id: null,
    status: 'em_triagem',
    ai_auto_reply: true,
    ai_auto_reply_manual: true,
    ai_auto_reply_activated_at: t0,
    ai_auto_reply_last_activity_at: t0,
    bot_paused: true,
  });
  cfgStore.auto_reply_inactivity_minutes = 2;
  cfgStore.auto_reply_inactivity_action = 'close';
  const rClose = await aiAutoReply.checkInactivityTimeouts({
    db: fakeDb,
    wa: fakeWa,
    io: fakeIo,
    now: t0 + (2 * 60 * 1000) + 100,
    skipSendDelay: true,
  });
  assert.equal(rClose.expired.length, 1);
  assert.equal(convMap.get('conv_inact_2').status, 'resolvida');
  assert.ok(convMap.get('conv_inact_2').fechado_em > 0);
  assert.equal(convMap.get('conv_inact_2').ai_auto_reply, false);

  // Delay > 0 permite cancelar despedida se cliente mandar mensagem antes do disparo
  convMap.set('conv_inact_3', {
    id: 'conv_inact_3',
    channel: 'whatsapp',
    contact_id: 'ct_i1',
    departamento_id: 'financeiro',
    assigned_user_id: null,
    status: 'em_triagem',
    ai_auto_reply: true,
    ai_auto_reply_manual: true,
    ai_auto_reply_activated_at: t0,
    ai_auto_reply_last_activity_at: t0,
    bot_paused: true,
  });
  cfgStore.send_delay_seconds = 5;
  const rSched = await aiAutoReply.checkInactivityTimeouts({
    db: { ...fakeDb, automationSettings: { get: async () => ({ habilitado: true, delay_geral_max_segundos: 5 }) } },
    wa: fakeWa,
    io: fakeIo,
    now: t0 + (2 * 60 * 1000) + 100,
    skipSendDelay: false,
    randomFn: () => 0.8,
  });
  assert.equal(rSched.expired.length, 1);
  assert.equal(rSched.expired[0].scheduled, true);
  assert.equal(aiAutoReply.cancelInactivityFarewell('conv_inact_3'), true);
  assert.equal(convMap.get('conv_inact_3').ai_auto_reply, true);
  aiAutoReply.clearAllPending();
});

test('Copiloto "Responder sem encaminhar" (suggest_no_route / skip_routing) + preservação do modo absoluto nas rotas e UI', async () => {
  // 1. Prompt sem roteamento instrui Gemini a responder diretamente sem encaminhar e retorna routing: null
  const promptNoRoute = gemini.buildUserPrompt({
    mode: 'suggest_no_route',
    conversation: { channel: 'whatsapp', contato_nome: 'Diego' },
    messages: [{ direction: 'incoming', type: 'text', content: 'Quero falar com o gerente sobre boleto' }],
    departments: [{ id: 'financeiro', nome: 'Financeiro' }],
    config: { routing_enabled: true, handoff_keywords: 'gerente' },
    skipRouting: true,
  });
  assert.ok(promptNoRoute.includes('RESPONDER SEM ENCAMINHAR'));
  assert.ok(!promptNoRoute.includes('[[ROUTING_JSON]]'));

  const resGen = await gemini.generateCopilotResponse({
    mode: 'suggest_no_route',
    skipRouting: true,
    conversation: { channel: 'whatsapp', contato_nome: 'Diego' },
    messages: [{ direction: 'incoming', type: 'text', content: 'Quero falar com o gerente sobre boleto' }],
    departments: [{ id: 'financeiro', nome: 'Financeiro' }],
    config: { enabled: true, api_key: 'AIzaSyNoRouteTest', routing_enabled: true, handoff_keywords: 'gerente', include_media: false },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Olá Diego! Posso resolver essa questão do seu boleto diretamente por aqui. Qual o número do pedido?' }] } }],
      }),
    }),
  });
  assert.equal(resGen.skip_routing, true);
  assert.equal(resGen.routing, null);
  assert.ok(resGen.text.includes('Posso resolver'));

  // 2. Rotas HTTP: PUT /api/ai/config (inatividade), POST /api/ai/suggest (suggest_no_route),
  //    POST /api/conversations/:id/department e POST /api/messages preservam ai_auto_reply_manual
  const conversationsRouter = require('../../src/routes/conversations');
  const messagesRouter = require('../../src/routes/messages');
  const configs = new Map([['gemini_copilot', {
    enabled: true,
    api_key: 'AIzaSyRouteTest',
    model: 'gemini-3.5-flash-lite',
    routing_enabled: true,
    enabled_channels: ['whatsapp'],
    enabled_departments: ['atendimento'],
  }]]);
  const convStore = new Map([['conv_m1', {
    id: 'conv_m1',
    channel: 'whatsapp',
    contact_id: 'ct_m1',
    departamento_id: 'atendimento',
    assigned_user_id: null,
    status: 'pendente',
    is_group: false,
    bot_paused: false,
    ai_disabled: false,
    ai_auto_reply: false,
    ai_auto_reply_manual: false,
  }]]);
  const msgList = [{ id: 'm0', conversation_id: 'conv_m1', direction: 'incoming', type: 'text', content: 'Preciso de ajuda com nota fiscal', criado_em: Date.now() - 10 * 60 * 1000 }];

  const fakeDb = {
    users: {
      getById: async () => ({ id: 'u_admin', nome: 'Admin' }),
      getByIdWithRelations: async () => ({ id: 'u_admin', nome: 'Admin', cargo_id: 'admin', cargo_nivel: 3, departamento_id: 'atendimento', ativo: true }),
    },
    roles: { getPermissions: async () => ['ai.use', 'ai.manage', 'conversations.view', 'conversations.transfer', 'messages.send'] },
    departments: {
      list: async () => [{ id: 'atendimento', nome: 'Atendimento' }, { id: 'financeiro', nome: 'Financeiro' }],
      getById: async (id) => (id === 'financeiro' ? { id: 'financeiro', nome: 'Financeiro' } : { id: 'atendimento', nome: 'Atendimento' }),
    },
    contacts: {
      getById: async () => ({ id: 'ct_m1', nome: 'Diego', wa_id: '5511966665555', wa_jid: '5511966665555@s.whatsapp.net' }),
    },
    channelConfigs: {
      get: async (id) => configs.get(id) || null,
      set: async (id, patch) => { const next = { ...(configs.get(id) || {}), ...patch }; configs.set(id, next); return next; },
    },
    conversations: {
      getById: async (id) => (convStore.has(id) ? { ...convStore.get(id) } : null),
      getByIdWithRelations: async (id) => (convStore.has(id) ? { ...convStore.get(id) } : null),
      findOpenByContactId: async () => ({ ...convStore.get('conv_m1') }),
      update: async (id, patch) => { const next = { ...convStore.get(id), ...patch }; convStore.set(id, next); return next; },
      addHistory: async () => ({ id: 'h1' }),
    },
    messages: {
      listByConversationWithUsers: async () => [...msgList],
      create: async (m) => { const item = { id: `m_${msgList.length + 1}`, ...m }; msgList.push(item); return item; },
      update: async (id, patch) => ({ id, ...patch }),
      getByIdWithUser: async (id) => msgList.find((m) => m.id === id) || { id },
    },
    automationSettings: { get: async () => ({ habilitado: true, delay_geral_max_segundos: 0 }), save: async (p) => p },
    auditLogs: { create: async () => ({ id: 'a1' }) },
  };
  authMiddleware.setAuthDepsForTest({ db: fakeDb, auth: { verifyIdToken: async () => ({ uid: 'u_admin' }) } });
  aiRouter.setFetchForTest(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Posso emitir a nota fiscal agora mesmo por aqui!' }] } }],
    }),
  }));

  try {
    const app = express();
    app.use(express.json());
    app.use('/api/ai', aiRouter);
    app.use('/api/conversations', conversationsRouter);
    app.use('/api/messages', messagesRouter);

    await withServer(app, async (baseUrl) => {
      const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };

      // Salva config de inatividade (7 min + despedida personalizada)
      const putCfg = await fetch(`${baseUrl}/api/ai/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          auto_reply_inactivity_minutes: 7,
          auto_reply_inactivity_action: 'close',
          auto_reply_farewell_message: 'Despedida teste {{nome}} ({{minutos}}m)',
        }),
      });
      assert.equal(putCfg.status, 200);
      const putJson = await putCfg.json();
      assert.equal(putJson.config.auto_reply_inactivity_minutes, 7);
      assert.equal(putJson.config.auto_reply_inactivity_action, 'close');

      // Liga Automático manualmente -> marca ai_auto_reply_manual = true e Em Triagem
      const onRes = await fetch(`${baseUrl}/api/ai/conversation/conv_m1/auto-reply`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ai_auto_reply: true }),
      });
      assert.equal(onRes.status, 200);
      const onJson = await onRes.json();
      assert.equal(onJson.ai_auto_reply, true);
      assert.equal(onJson.ai_auto_reply_manual, true);
      assert.equal(onJson.status, 'em_triagem');
      assert.equal(onJson.assigned_user_id, null);

      // Troca departamento para financeiro (fora de enabled_departments) -> preserva Automático manual e Em Triagem
      const deptRes = await fetch(`${baseUrl}/api/conversations/conv_m1/department`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ departamento_id: 'financeiro' }),
      });
      assert.equal(deptRes.status, 200);
      assert.equal(convStore.get('conv_m1').departamento_id, 'financeiro');
      assert.equal(convStore.get('conv_m1').ai_auto_reply, true);
      assert.equal(convStore.get('conv_m1').ai_auto_reply_manual, true);
      assert.equal(convStore.get('conv_m1').assigned_user_id, null);
      assert.equal(convStore.get('conv_m1').status, 'em_triagem');

      // Abrir pela aba Contatos NÃO assume nem desliga o Automático manual
      const openRes = await fetch(`${baseUrl}/api/conversations/open`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ contact_id: 'ct_m1' }),
      });
      assert.equal(openRes.status, 200);
      assert.equal(convStore.get('conv_m1').assigned_user_id, null);
      assert.equal(convStore.get('conv_m1').ai_auto_reply, true);
      assert.equal(convStore.get('conv_m1').ai_auto_reply_manual, true);

      // POST /api/ai/suggest com mode: 'suggest_no_route' funciona no setor financeiro e retorna routing: null
      const sugRes = await fetch(`${baseUrl}/api/ai/suggest`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversation_id: 'conv_m1', mode: 'suggest_no_route', skip_routing: true }),
      });
      assert.equal(sugRes.status, 200);
      const sugJson = await sugRes.json();
      assert.equal(sugJson.routing, null);
      assert.equal(sugJson.skip_routing, true);
      assert.ok(sugJson.text.includes('nota fiscal'));

      // Enviar mensagem avulsa via POST /api/messages preserva Automático manual (não vincula humano nem desliga IA)
      const sendRes = await fetch(`${baseUrl}/api/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversationId: 'conv_m1', content: 'Seguem os dados.' }),
      });
      assert.equal(sendRes.status, 201);
      const sendJson = await sendRes.json();
      assert.equal(sendJson.conversation.ai_auto_reply, true);
      assert.equal(sendJson.conversation.ai_auto_reply_manual, true);
      assert.equal(sendJson.conversation.assigned_user_id, null);
      assert.equal(sendJson.conversation.status, 'em_triagem');

      // Desligar manualmente o Automático -> desativa tudo e volta para pendente
      const offRes = await fetch(`${baseUrl}/api/ai/conversation/conv_m1/auto-reply`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ai_auto_reply: false }),
      });
      assert.equal(offRes.status, 200);
      const offJson = await offRes.json();
      assert.equal(offJson.ai_auto_reply, false);
      assert.equal(offJson.ai_auto_reply_manual, false);
      assert.equal(offJson.status, 'pendente');
    });
  } finally {
    aiRouter.setFetchForTest(null);
    authMiddleware.setAuthDepsForTest(null);
    aiAutoReply.clearAllPending();
  }

  // 3. Verificação da UI (HTML + JS)
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'app.html'), 'utf8');
  assert.ok(html.includes('id="btnIaSuggestNoRoute"'));
  assert.ok(html.includes('Responder sem encaminhar'));
  assert.ok(html.includes('id="iaAutoInactivityMinutes"'));
  assert.ok(html.includes('id="iaAutoInactivityAction"'));
  assert.ok(html.includes('id="iaAutoFarewellMessage"'));
  const copilotJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'ai-copilot.js'), 'utf8');
  assert.ok(copilotJs.includes("suggest_no_route"));
  assert.ok(copilotJs.includes('auto_reply_inactivity_minutes'));
  assert.ok(copilotJs.includes('auto_reply_farewell_message'));
  assert.ok(copilotJs.includes('auto_reply_inactivity_action'));
});

test('Status "Aguardando resposta" + Repasse da IA: falha técnica, unable_to_answer, RBAC, Dashboard, rotas de repasse e UI', async () => {
  const db = require('../../src/db');
  const { computeDashboardMetrics } = require('../../src/utils/dashboard-metrics');
  const { usuarioTemAcessoConversa } = require('../../src/sockets');

  // 1. resolveEffectiveStatus preserva aguardando_resposta sem humano (mesmo se ai_auto_reply_manual estiver ON)
  assert.equal(
    db.resolveEffectiveStatus({ status: 'aguardando_resposta', assigned_user_id: null, ai_auto_reply: true, ai_auto_reply_manual: true }),
    'aguardando_resposta'
  );
  assert.equal(
    db.resolveEffectiveStatus({ status: 'aguardando_resposta', assigned_user_id: 'u_atend', ai_auto_reply: false }),
    'em_atendimento'
  );

  // 2. RBAC: Atendente nível 1 tem acesso a conversas em aguardando_resposta do seu departamento (rotas e sockets)
  const agentLvl1 = { id: 'u_ag1', cargo_nivel: 1, departamento_id: 'suporte' };
  const convAwaiting = { id: 'c_aw', departamento_id: 'suporte', assigned_user_id: null, status: 'aguardando_resposta' };
  assert.equal(aiRouter.podeVerConversa(agentLvl1, convAwaiting), true);
  assert.equal(usuarioTemAcessoConversa(agentLvl1, convAwaiting), true);
  assert.equal(usuarioTemAcessoConversa({ id: 'u_ag2', cargo_nivel: 1, departamento_id: 'comercial' }, convAwaiting), false);

  // 3. unable_to_answer: true no modo Automático manual -> envia resposta educada, muda status para aguardando_resposta,
  //    mantém ai_auto_reply_manual ON, não troca departamento e popula ai_briefing com alerta e pendência
  const sentMsgs = [];
  const socketEvents = [];
  const convManual = {
    id: 'conv_unab_1',
    channel: 'whatsapp',
    contact_id: 'ct_u1',
    departamento_id: 'atendimento',
    assigned_user_id: null,
    status: 'em_triagem',
    ai_auto_reply: true,
    ai_auto_reply_manual: true,
    ai_disabled: false,
    bot_paused: true,
    ai_briefing: null,
    contato_nome: 'Thiago',
    wa_id: '5511955554444',
  };
  const convAutoErr = {
    id: 'conv_err_1',
    channel: 'whatsapp',
    contact_id: 'ct_u1',
    departamento_id: 'atendimento',
    assigned_user_id: null,
    status: 'em_triagem',
    ai_auto_reply: true,
    ai_auto_reply_manual: false,
    ai_disabled: false,
    bot_paused: true,
    ai_briefing: null,
    contato_nome: 'Thiago',
    wa_id: '5511955554444',
  };
  const convStore = new Map([
    ['conv_unab_1', convManual],
    ['conv_err_1', convAutoErr],
  ]);
  const contactObj = { id: 'ct_u1', nome: 'Thiago', wa_id: '5511955554444', wa_jid: '5511955554444@s.whatsapp.net', anotacoes: 'Cliente antigo' };

  const fakeDb = {
    users: {
      getByIdWithRelations: async () => ({ id: 'u_ag1', nome: 'Agente 1', cargo_id: 'atendente', cargo_nivel: 1, departamento_id: 'atendimento', ativo: true }),
    },
    roles: { getPermissions: async () => ['ai.use'] },
    channelConfigs: {
      get: async () => ({
        enabled: true,
        api_key: 'AIzaSyAwaitingTest',
        model: 'gemini-3.5-flash-lite',
        send_delay_seconds: 0,
        routing_enabled: true,
        include_media: false,
      }),
    },
    conversations: {
      getById: async (id) => (convStore.has(id) ? { ...convStore.get(id) } : null),
      getByIdWithRelations: async (id) => (convStore.has(id) ? { ...convStore.get(id) } : null),
      update: async (id, patch) => {
        const next = { ...convStore.get(id), ...patch };
        convStore.set(id, next);
        return next;
      },
    },
    contacts: {
      getById: async () => ({ ...contactObj }),
      update: async (_id, patch) => Object.assign(contactObj, patch),
    },
    departments: {
      list: async () => [{ id: 'atendimento', nome: 'Atendimento' }, { id: 'suporte', nome: 'Suporte Técnico' }],
    },
    automationSettings: { get: async () => ({ habilitado: true, delay_geral_max_segundos: 0 }) },
    messages: {
      listByConversationWithUsers: async () => [
        { direction: 'incoming', type: 'text', content: 'Vocês têm placa-mãe B550M pronta entrega hoje e qual valor?' },
      ],
      create: async (m) => ({ id: `m_${sentMsgs.length + 1}`, ...m }),
      update: async (id, patch) => ({ id, ...patch }),
    },
  };
  const fakeWa = {
    isConnected: () => true,
    sendMessage: async (jid, text) => {
      sentMsgs.push({ jid, text });
      return { key: { id: `wa_${sentMsgs.length}` } };
    },
  };
  const fakeIo = {
    to: () => ({ emit: (ev, p) => socketEvents.push({ ev, p }) }),
    emit: (ev, p) => socketEvents.push({ ev, p }),
  };

  const resUnab = await aiAutoReply.executeAutoReply({
    conversationId: 'conv_unab_1',
    db: fakeDb,
    wa: fakeWa,
    io: fakeIo,
    skipSendDelay: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: 'Vou verificar o estoque e o valor da placa-mãe B550M com nossa equipe e já te retorno!\n[[ROUTING_JSON]]{"department_id":"suporte","handoff_recommended":true,"unable_to_answer":true,"reason":"Estoque/preço da B550M não consta na Base de Conhecimento","summary":"Cliente pergunta preço e disponibilidade da placa-mãe B550M.","key_points":["Placa-mãe B550M","Pronta entrega hoje"],"next_step":"Conferir estoque e informar valor da B550M"}[[/ROUTING_JSON]]',
            }],
          },
        }],
      }),
    }),
  });
  assert.equal(resUnab.sent, true);
  assert.equal(resUnab.status, 'aguardando_resposta');
  const updatedManual = convStore.get('conv_unab_1');
  assert.equal(updatedManual.status, 'aguardando_resposta');
  assert.equal(updatedManual.departamento_id, 'atendimento'); // manual não trocou de departamento sozinho
  assert.equal(updatedManual.ai_auto_reply, true);
  assert.equal(updatedManual.ai_auto_reply_manual, true);
  assert.equal(updatedManual.ai_briefing.alert_type, 'unable_to_answer');
  assert.equal(updatedManual.ai_briefing.suggested_department_id, 'suporte');
  assert.equal(updatedManual.ai_briefing.suggested_department_name, 'Suporte Técnico');
  assert.equal(updatedManual.ai_briefing.next_step, 'Conferir estoque e informar valor da B550M');
  assert.ok(socketEvents.some((e) => e.ev === 'conversation:status_changed' && e.p.status === 'aguardando_resposta'));

  // 4. Erro técnico na API Gemini (HTTP 503) em conversa de automação -> muda para aguardando_resposta e desliga IA
  await assert.rejects(
    () => aiAutoReply.executeAutoReply({
      conversationId: 'conv_err_1',
      db: fakeDb,
      wa: fakeWa,
      io: fakeIo,
      skipSendDelay: true,
      fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'overloaded' }),
    })
  );
  const updatedErr = convStore.get('conv_err_1');
  assert.equal(updatedErr.status, 'aguardando_resposta');
  assert.equal(updatedErr.ai_auto_reply, false);
  assert.equal(updatedErr.bot_paused, true);
  assert.equal(updatedErr.ai_briefing.alert_type, 'ai_error');

  // 5. Rotas HTTP de Repasse da IA: POST /briefing/save-note (anexa nas notas do cliente) e DELETE /briefing (limpa)
  authMiddleware.setAuthDepsForTest({ db: fakeDb, auth: { verifyIdToken: async () => ({ uid: 'u_ag1' }) } });
  try {
    const app = express();
    app.use(express.json());
    app.use('/api/ai', aiRouter);
    await withServer(app, async (baseUrl) => {
      const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };
      const saveRes = await fetch(`${baseUrl}/api/ai/conversation/conv_unab_1/briefing/save-note`, {
        method: 'POST',
        headers,
        body: '{}',
      });
      assert.equal(saveRes.status, 200);
      const saveJson = await saveRes.json();
      assert.ok(saveJson.anotacoes.includes('Cliente antigo'));
      assert.ok(saveJson.anotacoes.includes('[Repasse IA'));
      assert.ok(saveJson.anotacoes.includes('Placa-mãe B550M'));
      assert.ok(saveJson.anotacoes.includes('Suporte Técnico'));

      const delRes = await fetch(`${baseUrl}/api/ai/conversation/conv_unab_1/briefing`, {
        method: 'DELETE',
        headers,
      });
      assert.equal(delRes.status, 200);
      assert.equal(convStore.get('conv_unab_1').ai_briefing, null);
    });
  } finally {
    authMiddleware.setAuthDepsForTest(null);
    aiAutoReply.clearAllPending();
  }

  // 6. Dashboard contabiliza aguardando_resposta em fila, porStatus, porDepartamento e tempo médio de espera
  const now = Date.now();
  const dash = computeDashboardMetrics({
    conversations: [{
      id: 'c_dash_aw',
      channel: 'whatsapp',
      departamento_id: 'atendimento',
      assigned_user_id: null,
      status: 'aguardando_resposta',
      criado_em: now - 4 * 60 * 1000,
      ultimo_atendimento_em: now - 4 * 60 * 1000,
      last_customer_message_at: now - 4 * 60 * 1000,
    }],
    messages: [{ id: 'md1', conversation_id: 'c_dash_aw', direction: 'incoming', criado_em: now - 4 * 60 * 1000 }],
    departments: [{ id: 'atendimento', nome: 'Atendimento' }],
    users: [],
    period: '24h',
    now,
  });
  assert.equal(dash.fila.aguardandoResposta, 1);
  assert.equal(dash.fila.tempoMedioEsperaFilaMs, 4 * 60 * 1000);
  assert.equal(dash.porDepartamento[0].aguardandoResposta, 1);
  assert.ok(dash.porStatus.some((s) => s.status === 'aguardando_resposta' && s.c === 1));

  // 7. Verificação estática de UI (HTML, CSS e JS)
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'app.html'), 'utf8');
  assert.ok(html.includes('id="iaBriefingPanel"'));
  assert.ok(html.includes('<option value="aguardando_resposta">Aguardando resposta</option>'));
  const css = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'css', 'style.css'), 'utf8');
  assert.ok(css.includes('.badge-aguardando_resposta'));
  assert.ok(css.includes('.ia-briefing-panel'));
  const convJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'conversations.js'), 'utf8');
  assert.ok(convJs.includes("aguardando_resposta: ['Aguardando resposta', 'badge-aguardando_resposta']"));
  const dashJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'dashboard.js'), 'utf8');
  assert.ok(dashJs.includes("aguardando_resposta: ['Aguardando resposta', 'text-orange-400']"));
});

test('Blindagem ROUTING_JSON: Structured Output nativo, delimitadores malformados/truncados e sanitização', async () => {
  const departments = [
    { id: 'Rucdg7Y5OlYjIQEpRA7T', nome: 'Compras' },
    { id: 'atendimento', nome: 'Triagem' },
  ];

  // 1. Caso real relatado: tag de abertura com colchete faltando [[ROUTING_JSON]{...}[[/ROUTING_JSON]]
  const malformedReal = 'Olá, Sraudi! Conforme conversamos, estou verificando os modelos e preços no estoque.\n\n[[ROUTING_JSON]{"department_id":"Rucdg7Y5OlYjIQEpRA7T","handoff_recommended":true,"unable_to_answer":true,"reason":"Cliente quer preços de periféricos","summary":"Consulta de teclado, monitor e controlador RGB.","key_points":["Teclado","Monitor","Controlador RGB"],"next_step":"Verificar estoque e preços"}[[/ROUTING_JSON]]';
  const pMalformed = gemini.parseRoutingBlock(malformedReal, departments, {});
  assert.equal(pMalformed.cleanText, 'Olá, Sraudi! Conforme conversamos, estou verificando os modelos e preços no estoque.');
  assert.equal(pMalformed.cleanText.includes('ROUTING_JSON'), false);
  assert.equal(pMalformed.routing.suggested_department_id, 'Rucdg7Y5OlYjIQEpRA7T');
  assert.equal(pMalformed.routing.suggested_department_name, 'Compras');
  assert.equal(pMalformed.routing.handoff_recommended, true);
  assert.equal(pMalformed.routing.unable_to_answer, true);
  assert.equal(pMalformed.briefing.key_points.length, 3);

  // 2. Bloco truncado sem tag de fechamento (ex.: estouro de tokens)
  const truncated = 'Olá! Vou confirmar o valor com a equipe agora mesmo.\n[[ROUTING_JSON]]{"department_id":"Rucdg7Y5OlYjIQEpRA7T","handoff_recommended":true,"unable_to_answer":true,"reason":"Falta preço no catálogo';
  const pTrunc = gemini.parseRoutingBlock(truncated, departments, {});
  assert.equal(pTrunc.cleanText, 'Olá! Vou confirmar o valor com a equipe agora mesmo.');
  assert.equal(pTrunc.cleanText.includes('ROUTING_JSON'), false);
  assert.equal(pTrunc.routing.suggested_department_id, 'Rucdg7Y5OlYjIQEpRA7T');
  assert.equal(pTrunc.routing.unable_to_answer, true);

  // 3. Bloco cercado por markdown ```json ... ``` com colchete simples
  const fenced = 'Perfeito! Já estou conferindo.\n```json\n[ROUTING_JSON]{"department_id":"Rucdg7Y5OlYjIQEpRA7T","handoff_recommended":false,"unable_to_answer":false,"reason":"Compra"}[/ROUTING_JSON]\n```';
  const pFenced = gemini.parseRoutingBlock(fenced, departments, {});
  assert.equal(pFenced.cleanText, 'Perfeito! Já estou conferindo.');
  assert.equal(pFenced.routing.suggested_department_id, 'Rucdg7Y5OlYjIQEpRA7T');

  // 4. Structured Output JSON nativo (responseMimeType: application/json) + margem extra de tokens
  let capturedBody = null;
  const resStruct = await gemini.generateCopilotResponse({
    mode: 'suggest',
    conversation: { channel: 'whatsapp', contato_nome: 'Sraudi' },
    messages: [{ direction: 'incoming', type: 'text', content: 'Tem teclado mecânico?' }],
    config: { enabled: true, api_key: 'AIzaSyStructTest', max_output_tokens: 300, routing_enabled: true, include_media: false },
    departments,
    includeBriefing: true,
    fetchImpl: async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{
            finishReason: 'STOP',
            content: {
              parts: [{
                text: JSON.stringify({
                  reply: 'Olá, Sraudi! Vou verificar os modelos de teclado mecânico disponíveis no estoque e já te passo as opções.',
                  department_id: 'Rucdg7Y5OlYjIQEpRA7T',
                  handoff_recommended: true,
                  unable_to_answer: true,
                  reason: 'Estoque específico de teclado não consta na base',
                  summary: 'Consulta de teclado mecânico',
                  key_points: ['Teclado mecânico'],
                  next_step: 'Informar modelos e preços em estoque',
                }),
              }],
            },
          }],
        }),
      };
    },
  });

  assert.equal(capturedBody.generationConfig.responseMimeType, 'application/json');
  assert.ok(capturedBody.generationConfig.responseSchema && capturedBody.generationConfig.responseSchema.properties.reply);
  assert.equal(capturedBody.generationConfig.maxOutputTokens, 650); // 300 + 350 margem para JSON estruturado
  assert.equal(resStruct.text, 'Olá, Sraudi! Vou verificar os modelos de teclado mecânico disponíveis no estoque e já te passo as opções.');
  assert.equal(resStruct.routing.suggested_department_id, 'Rucdg7Y5OlYjIQEpRA7T');
  assert.equal(resStruct.routing.unable_to_answer, true);
  assert.equal(resStruct.briefing.next_step, 'Informar modelos e preços em estoque');
});

test('Consistência de estado: toggle emite Socket.IO e sai de em_triagem, erro em timer agendado alerta humano e UI limpa estado entre conversas', async () => {
  const convStore = new Map([
    ['conv_tog_1', {
      id: 'conv_tog_1',
      channel: 'whatsapp',
      departamento_id: 'atendimento',
      assigned_user_id: null,
      status: 'em_triagem',
      ai_disabled: false,
      ai_auto_reply: true,
      ai_auto_reply_manual: true,
      triage_state: null,
    }],
  ]);
  const emittedEvents = [];
  const prevIo = global.__io;
  const mockAdminSocket = {
    user: { id: 'u_admin', cargo_nivel: 3, departamento_id: 'atendimento' },
    emit: (ev, payload) => emittedEvents.push({ ev, payload }),
  };
  global.__io = {
    emit: (ev, payload) => emittedEvents.push({ ev, payload }),
    sockets: { sockets: new Map([['sock_admin', mockAdminSocket]]) },
  };
  const fakeDb = {
    users: { getByIdWithRelations: async () => ({ id: 'u_admin', nome: 'Admin', cargo_id: 'admin', cargo_nivel: 3, departamento_id: 'atendimento', ativo: true }) },
    roles: { getPermissions: async () => ['ai.use', 'ai.manage'] },
    conversations: {
      getById: async (id) => (convStore.has(id) ? { ...convStore.get(id) } : null),
      getByIdWithRelations: async (id) => (convStore.has(id) ? { ...convStore.get(id) } : null),
      update: async (id, patch) => {
        const next = { ...convStore.get(id), ...patch };
        convStore.set(id, next);
        return next;
      },
    },
  };
  authMiddleware.setAuthDepsForTest({ db: fakeDb, auth: { verifyIdToken: async () => ({ uid: 'u_admin' }) } });

  try {
    const app = express();
    app.use(express.json());
    app.use('/api/ai', aiRouter);
    await withServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ai/conversation/conv_tog_1/toggle`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ai_disabled: true }),
      });
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.ai_disabled, true);
      assert.equal(json.ai_auto_reply, false);
      assert.equal(json.status, 'pendente');
      assert.equal(convStore.get('conv_tog_1').status, 'pendente');
      assert.ok(emittedEvents.some((e) => e.ev === 'conversation:updated' && e.payload.status === 'pendente'));
      assert.ok(emittedEvents.some((e) => e.ev === 'conversation:status_changed' && e.payload.status === 'pendente'));
    });
  } finally {
    global.__io = prevIo;
    authMiddleware.setAuthDepsForTest(null);
  }

  // Erro ao disparar envio agendado do timer marca aguardando_resposta
  const schedConv = {
    id: 'conv_sched_err',
    channel: 'whatsapp',
    contact_id: 'ct_se',
    departamento_id: 'atendimento',
    assigned_user_id: null,
    status: 'em_triagem',
    ai_auto_reply: true,
    ai_auto_reply_manual: false,
    ai_disabled: false,
    contato_nome: 'Lucas',
  };
  const schedDb = {
    channelConfigs: { get: async () => ({ enabled: true, api_key: 'AIzaSySchedErr', send_delay_seconds: 1, include_media: false }) },
    conversations: {
      getById: async () => ({ ...schedConv }),
      getByIdWithRelations: async () => ({ ...schedConv }),
      update: async (id, patch) => Object.assign(schedConv, patch),
    },
    contacts: { getById: async () => ({ id: 'ct_se', nome: 'Lucas', wa_id: '5511988887777', wa_jid: '5511988887777@s.whatsapp.net' }) },
    departments: { list: async () => [{ id: 'atendimento', nome: 'Atendimento' }] },
    automationSettings: { get: async () => ({ habilitado: true, delay_geral_max_segundos: 1 }) },
    messages: {
      listByConversationWithUsers: async () => [{ id: 'm1', direction: 'incoming', type: 'text', content: 'Oi', criado_em: Date.now() }],
      create: async () => { throw new Error('Falha simulada ao gravar mensagem'); },
    },
  };
  const schedRes = await aiAutoReply.executeAutoReply({
    conversationId: 'conv_sched_err',
    db: schedDb,
    wa: { isConnected: () => true, sendMessage: async () => ({ key: { id: 'w1' } }) },
    io: { emit: () => {}, sockets: { sockets: new Map() } },
    skipSendDelay: false,
    randomFn: () => 0.05, // 50ms
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ reply: 'Olá Lucas!', department_id: null, handoff_recommended: false, unable_to_answer: false, reason: '', summary: 'Saudação', key_points: [], next_step: '' }) }] } }] }),
    }),
  });
  assert.equal(schedRes.scheduled, true);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(schedConv.status, 'aguardando_resposta');
  assert.equal(schedConv.ai_auto_reply, false);
  assert.equal(schedConv.ai_briefing.alert_type, 'ai_error');
  aiAutoReply.clearAllPending();

  // Verificação estática de isolamento no chat e resposta pelo celular no wa.js
  const aiFrontJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'ai-copilot.js'), 'utf8');
  assert.ok(aiFrontJs.includes('limparResultadoChat()'));
  assert.ok(aiFrontJs.includes('_sanitizeClientText('));
  assert.ok(aiFrontJs.includes('enviarAvisoPadraoEEncaminhar()'));
  assert.ok(aiFrontJs.includes('max_output_tokens: form.max_output_tokens'));
  const chatJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'chat.js'), 'utf8');
  assert.ok(chatJs.includes('window.aiCopilot.limparResultadoChat'));
  const waJs = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'wa.js'), 'utf8');
  assert.ok(waJs.includes('disableNonManualAiOnPhoneReply'));
});
