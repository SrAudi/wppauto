'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getCandidateJids, sendWithLidFallback, sendAutomationText } = require('../../src/utils/wa-send');

test('getCandidateJids prioriza wa_jid salvo e gera fallback @s.whatsapp.net -> @lid para contato legado', () => {
  assert.deepEqual(getCandidateJids({ wa_jid: '123@lid', wa_id: '123' }), ['123@lid']);
  assert.deepEqual(getCandidateJids({ wa_id: '5511999990001' }), ['5511999990001@s.whatsapp.net', '5511999990001@lid']);
  assert.deepEqual(getCandidateJids({ wa_id: '999@lid' }), ['999@lid']);
  assert.deepEqual(getCandidateJids(null), []);
});

test('sendWithLidFallback faz retry em @lid após bad-request e persiste wa_jid no contato', async () => {
  const updated = [];
  const calls = [];
  const res = await sendWithLidFallback({
    contato: { id: 'c_1', wa_id: '233959938072653' },
    sendFn: async (jid) => {
      calls.push(jid);
      if (jid.endsWith('@s.whatsapp.net')) throw new Error('bad-request');
      return { key: { id: 'wa_ok_1' } };
    },
    db: { contacts: { async update(id, patch) { updated.push({ id, patch }); } } },
  });
  assert.equal(res.ok, true);
  assert.equal(res.usedJid, '233959938072653@lid');
  assert.equal(res.waMessageId, 'wa_ok_1');
  assert.deepEqual(calls, ['233959938072653@s.whatsapp.net', '233959938072653@lid']);
  assert.deepEqual(updated, [{ id: 'c_1', patch: { wa_jid: '233959938072653@lid' } }]);
});

test('sendAutomationText persiste mensagem is_automation, envia pelo WhatsApp e emite message:sent', async () => {
  const msgs = new Map();
  const roomEmits = [];
  const db = {
    contacts: { async update() {} },
    conversations: { async update() {} },
    messages: {
      async create(d) { const m = { id: 'm_auto_1', ...d }; msgs.set(m.id, m); return m; },
      async update(id, p) { const m = { ...msgs.get(id), ...p }; msgs.set(id, m); return m; },
      async getByIdWithUser(id) { return { ...msgs.get(id), usuario_nome: null }; },
    },
  };
  const wa = {
    isConnected: () => true,
    sendMessage: async (jid, text) => ({ key: { id: `wa_${jid}_${text.length}` } }),
  };
  const io = { to: (room) => ({ emit: (ev, payload) => roomEmits.push({ room, ev, payload }) }) };

  const saved = await sendAutomationText({
    conversationId: 'conv_1',
    contato: { id: 'c_1', wa_jid: '5511999990001@s.whatsapp.net' },
    text: 'Olá! Escolha 1 ou 2',
    automationId: 'auto_1',
    db,
    wa,
    io,
  });

  assert.equal(saved.is_automation, true);
  assert.equal(saved.automation_id, 'auto_1');
  assert.equal(saved.status, 'entregue');
  assert.equal(roomEmits.length, 1);
  assert.equal(roomEmits[0].room, 'conv_1');
  assert.equal(roomEmits[0].ev, 'message:sent');
});
