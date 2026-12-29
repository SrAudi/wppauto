'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const wa = require('../../src/wa');

afterEach(() => {
  wa.setDbForTest(null);
  wa.setIo(null);
  wa.setTestOverrides(null);
});

function setupWaMock() {
  const contacts = new Map();
  const conversations = new Map();
  const messages = [];
  const convUpdates = [];
  const emitted = [];
  let seq = 1;

  const mockDb = {
    departments: { async getDefaultId() { return 'atendimento'; } },
    automations: { async list() { return []; } },
    contacts: {
      async getByWaId(waId) {
        for (const c of contacts.values()) if (c.wa_id === waId) return c;
        return null;
      },
      async create(data) {
        const c = { id: `c_${seq++}`, ...data };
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
        const cv = { id: `conv_${seq++}`, bot_paused: false, triage_state: null, ...data };
        conversations.set(cv.id, cv);
        return cv;
      },
      async update(id, fields) {
        convUpdates.push({ id, fields });
        const next = { ...conversations.get(id), ...fields };
        conversations.set(id, next);
        return next;
      },
    },
    messages: {
      async getByWaMessageId(waId) {
        return messages.find((m) => m.wa_message_id === waId) || null;
      },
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

  return { contacts, conversations, messages, convUpdates, emitted };
}

test('wa.handleIncomingMessage dispara motor com isNewConversation correto, tolera erro e pausa bot quando fromMe=true', async () => {
  const { messages, convUpdates, emitted } = setupWaMock();
  const engineCalls = [];

  wa.setTestOverrides({
    automationEngine: {
      async processIncomingEvent(payload) {
        engineCalls.push({
          isNewConversation: payload.isNewConversation,
          content: payload.message.content,
        });
        if (payload.message.content === 'boom') throw new Error('falha_simulada');
      },
    },
  });

  // 1. Primeira mensagem recebida -> isNewConversation: true
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511999990001@s.whatsapp.net', id: 'w_1', fromMe: false },
    pushName: 'Pedro',
    message: { conversation: 'Oi' },
  });
  assert.equal(engineCalls.length, 1);
  assert.equal(engineCalls[0].isNewConversation, true);

  // 2. Segunda mensagem na conversa aberta (com erro no motor) -> isNewConversation: false e mensagem ainda é salva
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511999990001@s.whatsapp.net', id: 'w_2', fromMe: false },
    pushName: 'Pedro',
    message: { conversation: 'boom' },
  });
  assert.equal(engineCalls.length, 2);
  assert.equal(engineCalls[1].isNewConversation, false);
  assert.equal(messages.length, 2);

  // 3. Resposta humana direta pelo celular (fromMe: true) -> NÃO dispara motor, pausa bot e emite conversation:updated
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511999990001@s.whatsapp.net', id: 'w_from_phone', fromMe: true },
    message: { conversation: 'Olá Pedro, já te atendo!' },
  });
  assert.equal(engineCalls.length, 2, 'fromMe não deve disparar o motor');
  assert.ok(convUpdates.some((u) => u.fields.bot_paused === true && u.fields.triage_state === null));
  assert.ok(emitted.some((e) => e.ev === 'conversation:updated' && e.payload.bot_paused === true && e.payload.triage_active === false));
});

test('eco fromMe do próprio envio de automação antes do commit no Firestore NÃO pausa o bot nem duplica mensagem', async () => {
  const { sendAutomationText, clearAutomationEchoTrackerForTest } = require('../../src/utils/wa-send');
  if (typeof clearAutomationEchoTrackerForTest === 'function') clearAutomationEchoTrackerForTest();

  const { contacts, conversations, messages, convUpdates } = setupWaMock();
  const c = { id: 'c_1', wa_id: '5511999998888', wa_jid: '5511999998888@s.whatsapp.net', nome: 'Lucas', telefone: '5511999998888' };
  contacts.set(c.id, c);
  conversations.set('conv_1', {
    id: 'conv_1',
    contact_id: c.id,
    departamento_id: 'atendimento',
    assigned_user_id: null,
    status: 'pendente',
    bot_paused: false,
    triage_state: { active: true, step_id: 'menu_principal' },
  });

  // Simula corrida: wa.sendMessage dispara eco fromMe ANTES de db.messages.update salvar wa_message_id!
  let releaseUpdate;
  const updateGate = new Promise((resolve) => { releaseUpdate = resolve; });
  const slowDb = {
    contacts: { async update() {} },
    conversations: { async update() {} },
    messages: {
      async create(d) { const m = { id: 'm_auto_race', ...d }; messages.push(m); return m; },
      async update(id, patch) {
        await updateGate;
        const idx = messages.findIndex((x) => x.id === id);
        if (idx >= 0) messages[idx] = { ...messages[idx], ...patch };
        return messages[idx];
      },
      async getByIdWithUser(id) { return messages.find((x) => x.id === id); },
    },
  };

  const waFake = {
    isConnected: () => true,
    async sendMessage() {
      // Dispara eco ANTES mesmo de sendMessage retornar (pior cenário real do Baileys)
      await wa.handleIncomingMessage({
        key: { remoteJid: '5511999998888@s.whatsapp.net', id: 'wa_bot_echo_1', fromMe: true },
        message: { conversation: 'Escolha 1 ou 2' },
      });
      return { key: { id: 'wa_bot_echo_1' } };
    },
  };

  const sendPromise = sendAutomationText({
    conversationId: 'conv_1',
    contato: c,
    text: 'Escolha 1 ou 2',
    automationId: 'auto_1',
    db: slowDb,
    wa: waFake,
    io: null,
  });

  // Também simula eco chegando logo após sendMessage resolver, antes do Firestore update terminar
  await new Promise((r) => setTimeout(r, 5));
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511999998888@s.whatsapp.net', id: 'wa_bot_echo_1', fromMe: true },
    message: { conversation: 'Escolha 1 ou 2' },
  });

  releaseUpdate();
  await sendPromise;

  assert.equal(messages.length, 1, 'Eco da própria automação não deve duplicar mensagem');
  assert.equal(conversations.get('conv_1').bot_paused, false, 'Eco da automação NÃO pode pausar o bot');
  assert.equal(conversations.get('conv_1').triage_state.active, true, 'Triagem deve permanecer ativa');
  assert.equal(convUpdates.length, 0);

  // Depois, resposta humana REAL pelo celular ainda deve pausar o bot
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511999998888@s.whatsapp.net', id: 'wa_human_phone_2', fromMe: true },
    message: { conversation: 'Oi Lucas, já assumi aqui!' },
  });
  assert.equal(conversations.get('conv_1').bot_paused, true);
  assert.equal(conversations.get('conv_1').triage_state, null);
});
