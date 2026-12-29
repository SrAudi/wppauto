'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const presence = require('../../src/utils/presence');
const wa = require('../../src/wa');
const initSockets = require('../../src/sockets');
const authMiddleware = require('../../src/middleware/auth');
const aiAutoReply = require('../../src/services/ai-auto-reply');
const engine = require('../../src/automations/engine');

test('presence.setPresence aplica throttle, auto-expira (watchdog) e ignora canais fora do WhatsApp', async () => {
  presence.clearAll();
  const calls = [];
  const fakeWa = {
    sendPresenceUpdate: async (jid, state) => {
      calls.push({ jid, state });
      return true;
    },
  };

  // 1. Canais não-WhatsApp são ignorados (escopo exclusivo WhatsApp)
  const igRes = await presence.setPresence({
    conversationId: 'conv_ig',
    conversation: { id: 'conv_ig', channel: 'instagram', ig_user_id: 'ig_123' },
    state: 'composing',
    wa: fakeWa,
  });
  assert.equal(igRes, false);
  assert.equal(calls.length, 0);

  // 2. WhatsApp com @lid envia composing imediatamente e aplica throttle na janela de 4s
  const t0 = 100000;
  const r1 = await presence.setPresence({
    conversationId: 'conv_w1',
    conversation: { id: 'conv_w1', channel: 'whatsapp', wa_jid: '233959938072653@lid' },
    state: 'composing',
    wa: fakeWa,
    throttleMs: 4000,
    watchdogMs: 60,
    now: t0,
  });
  assert.equal(r1, true);
  assert.deepEqual(calls[0], { jid: '233959938072653@lid', state: 'composing' });

  // Repetição dentro da janela de throttle não envia de novo
  const r2 = await presence.setPresence({
    conversationId: 'conv_w1',
    conversation: { id: 'conv_w1', channel: 'whatsapp', wa_jid: '233959938072653@lid' },
    state: 'composing',
    wa: fakeWa,
    throttleMs: 4000,
    watchdogMs: 60,
    now: t0 + 1500,
  });
  assert.equal(r2, false);
  assert.equal(calls.length, 1);

  // Troca de estado (composing -> recording) passa imediatamente
  const r3 = await presence.setPresence({
    conversationId: 'conv_w1',
    conversation: { id: 'conv_w1', channel: 'whatsapp', wa_jid: '233959938072653@lid' },
    state: 'recording',
    wa: fakeWa,
    throttleMs: 4000,
    watchdogMs: 50,
    now: t0 + 1600,
  });
  assert.equal(r3, true);
  assert.deepEqual(calls[1], { jid: '233959938072653@lid', state: 'recording' });

  // Watchdog envia 'paused' automaticamente após expirar
  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual(calls[2], { jid: '233959938072653@lid', state: 'paused' });
  assert.equal(presence._getActiveCount(), 0);
  presence.clearAll();
});

test('wa.sendPresenceUpdate valida estados, ignora @newsletter e delega via testOverrides', async () => {
  const seen = [];
  wa.setTestOverrides({
    sendPresenceUpdate: async (jid, type) => {
      seen.push({ jid, type });
    },
  });
  try {
    assert.equal(await wa.sendPresenceUpdate('233959938072653@lid', 'composing'), true);
    assert.equal(await wa.sendPresenceUpdate('559882248759', 'recording'), true);
    assert.equal(await wa.sendPresenceUpdate('233959938072653@lid', 'paused'), true);
    assert.equal(await wa.sendPresenceUpdate('233959938072653@lid', 'invalido'), false);
    assert.equal(await wa.sendPresenceUpdate('123@newsletter', 'composing'), false);
    assert.deepEqual(seen, [
      { jid: '233959938072653@lid', type: 'composing' },
      { jid: '559882248759@s.whatsapp.net', type: 'recording' },
      { jid: '233959938072653@lid', type: 'paused' },
    ]);
  } finally {
    wa.setTestOverrides(null);
  }
});

test('Socket.IO chat:presence aplica RBAC, repassa apenas WhatsApp e envia paused ao desconectar', async () => {
  presence.clearAll();
  const waCalls = [];
  wa.setTestOverrides({
    sendPresenceUpdate: async (jid, type) => {
      waCalls.push({ jid, type });
    },
  });

  const convs = new Map([
    ['c_wpp', { id: 'c_wpp', channel: 'whatsapp', contact_id: 'ct_1', departamento_id: 'atendimento', assigned_user_id: 'u_ag', status: 'em_atendimento' }],
    ['c_ig', { id: 'c_ig', channel: 'instagram', contact_id: 'ct_2', departamento_id: 'atendimento', assigned_user_id: 'u_ag', status: 'em_atendimento' }],
    ['c_other', { id: 'c_other', channel: 'whatsapp', contact_id: 'ct_1', departamento_id: 'outro', assigned_user_id: 'u_outro', status: 'em_atendimento' }],
  ]);

  const fakeDb = {
    roles: { getPermissions: async () => ['messages.send'] },
    conversations: { getById: async (id) => convs.get(id) || null },
    contacts: {
      getById: async (id) => (id === 'ct_1' ? { id: 'ct_1', channel: 'whatsapp', wa_jid: '5598999998888@s.whatsapp.net' } : { id: 'ct_2', channel: 'instagram', ig_user_id: 'ig_9' }),
    },
  };
  authMiddleware.setAuthDepsForTest({ db: fakeDb, auth: {} });

  let connectionHandler = null;
  const fakeIo = {
    use: () => {},
    on: (ev, cb) => { if (ev === 'connection') connectionHandler = cb; },
  };
  initSockets(fakeIo);

  const handlers = {};
  const fakeSocket = {
    id: 'sock_p1',
    user: { id: 'u_ag', email: 'ag@local', cargo_id: 'atendente', cargo_nome: 'Atendente', cargo_nivel: 1, departamento_id: 'atendimento' },
    on: (ev, cb) => { handlers[ev] = cb; },
    join: () => {},
    leave: () => {},
    emit: () => {},
  };

  try {
    connectionHandler(fakeSocket);

    // Sem acesso à conversa de outro setor -> bloqueado
    await handlers['chat:presence']({ conversationId: 'c_other', state: 'composing' });
    assert.equal(waCalls.length, 0);

    // Canal Instagram -> ignorado
    await handlers['chat:presence']({ conversationId: 'c_ig', state: 'composing' });
    assert.equal(waCalls.length, 0);

    // Conversa WhatsApp autorizada -> envia composing
    await handlers['chat:presence']({ conversationId: 'c_wpp', state: 'composing' });
    assert.deepEqual(waCalls[0], { jid: '5598999998888@s.whatsapp.net', type: 'composing' });

    // Ao desconectar socket -> envia paused automaticamente
    handlers.disconnect();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(waCalls[1], { jid: '5598999998888@s.whatsapp.net', type: 'paused' });
  } finally {
    presence.clearAll();
    wa.setTestOverrides(null);
    authMiddleware.setAuthDepsForTest(null);
  }
});

test('IA Humanizada (aiAutoReply) e Automações (engine) exibem digitando durante delay no WhatsApp e param ao enviar/cancelar', async () => {
  presence.clearAll();
  const aiPresences = [];
  const fakeWa = {
    isConnected: () => true,
    sendPresenceUpdate: async (jid, state) => {
      aiPresences.push({ jid, state });
      return true;
    },
    sendMessage: async () => ({ key: { id: 'wa_msg_p1' } }),
  };

  const convObj = {
    id: 'conv_ai_pres',
    channel: 'whatsapp',
    contact_id: 'ct_ap',
    departamento_id: 'atendimento',
    status: 'em_triagem',
    ai_auto_reply: true,
    ai_auto_reply_manual: false,
    ai_disabled: false,
    contato_nome: 'Maria',
    wa_jid: '559888887777@s.whatsapp.net',
  };
  const fakeDb = {
    channelConfigs: { get: async () => ({ enabled: true, api_key: 'AIzaSyPresTest', send_delay_seconds: 1, include_media: false }) },
    conversations: {
      getById: async () => ({ ...convObj }),
      getByIdWithRelations: async () => ({ ...convObj }),
      update: async (id, patch) => Object.assign(convObj, patch),
    },
    contacts: { getById: async () => ({ id: 'ct_ap', wa_jid: '559888887777@s.whatsapp.net' }) },
    departments: { list: async () => [{ id: 'atendimento', nome: 'Atendimento' }] },
    automationSettings: { get: async () => ({ habilitado: true, delay_geral_max_segundos: 1 }) },
    messages: {
      listByConversationWithUsers: async () => [{ id: 'm1', direction: 'incoming', type: 'text', content: 'Oi', criado_em: Date.now() }],
      create: async (m) => ({ id: 'm2', ...m }),
      update: async () => ({}),
    },
  };

  // 1. IA gera + agenda com delay -> envia composing e ao cancelar envia paused
  const sched = await aiAutoReply.executeAutoReply({
    conversationId: 'conv_ai_pres',
    db: fakeDb,
    wa: fakeWa,
    io: { emit: () => {}, sockets: { sockets: new Map() } },
    skipSendDelay: false,
    randomFn: () => 0.5, // 500ms
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ reply: 'Olá Maria!', department_id: null, handoff_recommended: false, unable_to_answer: false, reason: '', summary: 'Oi', key_points: [], next_step: '' }) }] } }],
      }),
    }),
  });
  assert.equal(sched.scheduled, true);
  assert.ok(aiPresences.some((p) => p.jid === '559888887777@s.whatsapp.net' && p.state === 'composing'));

  aiAutoReply.cancelAutoReply('conv_ai_pres');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(aiPresences.some((p) => p.jid === '559888887777@s.whatsapp.net' && p.state === 'paused'));
  aiAutoReply.clearAllPending();

  // 2. Automação com delay no WhatsApp exibe composing e para ao enviar
  const autoPresences = [];
  const autoWa = {
    isConnected: () => true,
    sendPresenceUpdate: async (jid, state) => {
      autoPresences.push({ jid, state });
      return true;
    },
    sendMessage: async () => ({ key: { id: 'wa_auto_p1' } }),
  };
  let scheduledCallback = null;
  const autoDb = {
    automations: {
      list: async () => [{
        id: 'r1',
        nome: 'Boas vindas',
        ativo: true,
        ordem: 1,
        evento: 'first_message',
        condicoes: { match_type: 'any' },
        acoes: [{ tipo: 'send_message', mensagem: 'Olá!', delay_segundos: 1 }],
      }],
    },
    automationSettings: { get: async () => ({ habilitado: true, delay_geral_max_segundos: 0 }) },
    automationLogs: { create: async () => ({}) },
    departments: { list: async () => [{ id: 'atendimento', nome: 'Atendimento' }], getDefaultId: async () => 'atendimento' },
    conversations: {
      getById: async () => ({ id: 'conv_auto_p', channel: 'whatsapp', status: 'pendente', bot_paused: false, assigned_user_id: null }),
      update: async () => ({}),
    },
    messages: { create: async (m) => ({ id: 'ma1', ...m }), update: async () => ({}) },
  };

  await engine.processIncomingEvent(
    {
      isNewConversation: true,
      conversation: { id: 'conv_auto_p', channel: 'whatsapp', status: 'pendente', departamento_id: 'atendimento', bot_paused: false },
      contact: { id: 'ct_a1', nome: 'Pedro', wa_jid: '559877776666@s.whatsapp.net' },
      message: { id: 'mi1', content: 'Oi', direction: 'incoming' },
      now: Date.now(),
    },
    {
      db: autoDb,
      wa: autoWa,
      io: { emit: () => {}, sockets: { sockets: new Map() } },
      scheduleSend: (fn) => { scheduledCallback = fn; },
    }
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(autoPresences.some((p) => p.jid === '559877776666@s.whatsapp.net' && p.state === 'composing'));
  assert.equal(typeof scheduledCallback, 'function');
  await scheduledCallback();
  assert.ok(autoPresences.some((p) => p.jid === '559877776666@s.whatsapp.net' && p.state === 'paused'));
  presence.clearAll();
});

test('Frontend registra envio de presença (digitando/gravando) no socket.js, chat.js e ai-copilot.js', () => {
  const socketJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'socket.js'), 'utf8');
  assert.ok(socketJs.includes('sendPresence(conversationId, state)'));
  assert.ok(socketJs.includes("'chat:presence'"));

  const chatJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'chat.js'), 'utf8');
  assert.ok(chatJs.includes("_emitirPresenca('composing')"));
  assert.ok(chatJs.includes("_emitirPresenca('recording')"));
  assert.ok(chatJs.includes('_pararPresenca()'));

  const aiJs = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'ai-copilot.js'), 'utf8');
  assert.ok(aiJs.includes("window.socketIO.sendPresence(targetConvId, 'composing')"));
  assert.ok(aiJs.includes("window.socketIO.sendPresence(convId, 'paused')"));
});
