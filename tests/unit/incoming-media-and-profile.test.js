'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');

const { setAuthDepsForTest, COOKIE_NAME } = require('../../src/middleware/auth');
const { UPLOAD_DIR } = require('../../src/middleware/upload');
const contactsRouter = require('../../src/routes/contacts');
const wa = require('../../src/wa');

const filesToClean = [];

afterEach(() => {
  setAuthDepsForTest(null);
  global.__io = undefined;
  wa.setDbForTest(null);
  wa.setIo(null);
  wa.setTestOverrides(null);
  while (filesToClean.length > 0) {
    const f = filesToClean.pop();
    try { fs.unlinkSync(f); } catch (e) { /* ignora */ }
  }
});

function createWaMockEnv() {
  const contacts = new Map();
  const conversations = new Map();
  const messages = [];
  const emitted = [];
  let seq = 1;

  const mockDb = {
    departments: { async getDefaultId() { return 'atendimento'; } },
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
        const cur = contacts.get(id);
        if (!cur) return null;
        const next = { ...cur, ...fields };
        contacts.set(id, next);
        return next;
      },
    },
    conversations: {
      async findOpenByContactId(cid) {
        for (const cv of conversations.values()) if (cv.contact_id === cid) return cv;
        return null;
      },
      async create(data) {
        const cv = { id: `conv_${seq++}`, ...data };
        conversations.set(cv.id, cv);
        return cv;
      },
      async update(id, fields) {
        const cur = conversations.get(id);
        if (!cur) return null;
        const next = { ...cur, ...fields };
        conversations.set(id, next);
        return next;
      },
    },
    messages: {
      async getByWaMessageId() { return null; },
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
    to(room) {
      return {
        emit(ev, payload) { emitted.push({ scope: room, ev, payload }); },
      };
    },
  });

  return { contacts, conversations, messages, emitted };
}

test('wa.handleIncomingMessage baixa figurinha como type sticker (.webp), áudio viewOnceV2Extension e ptvMessage', async () => {
  const { messages } = createWaMockEnv();
  const downloadCalls = [];

  wa.setTestOverrides({
    downloadMediaBuffer: async (m, info) => {
      downloadCalls.push(info && info.mediaType);
      if (info && info.mediaType === 'sticker') return Buffer.from('RIFF\x00\x00\x00\x00WEBPfake');
      if (info && info.mediaType === 'audio') return Buffer.from('OggS-viewonce-audio');
      if (info && info.mediaType === 'video') return Buffer.from('\x00\x00\x00\x18ftypmp42');
      return null;
    },
  });

  // 1. Figurinha (stickerMessage)
  await wa.handleIncomingMessage({
    key: { remoteJid: '233959938072653@lid', id: 'stk_1', fromMe: false },
    pushName: 'Sraudi',
    message: {
      stickerMessage: {
        mimetype: 'image/webp',
        isAnimated: true,
        mediaKey: Buffer.from('1234'),
      },
    },
  });

  // 2. Áudio dentro de viewOnceMessageV2Extension
  await wa.handleIncomingMessage({
    key: { remoteJid: '233959938072653@lid', id: 'aud_vo_1', fromMe: false },
    pushName: 'Sraudi',
    message: {
      viewOnceMessageV2Extension: {
        message: {
          audioMessage: {
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true,
            seconds: 9,
            mediaKey: Buffer.from('5678'),
          },
        },
      },
    },
  });

  // 3. Nota de vídeo circular (ptvMessage)
  await wa.handleIncomingMessage({
    key: { remoteJid: '233959938072653@lid', id: 'ptv_1', fromMe: false },
    pushName: 'Sraudi',
    message: {
      ptvMessage: {
        mimetype: 'video/mp4',
        seconds: 5,
        mediaKey: Buffer.from('9012'),
      },
    },
  });

  assert.equal(messages.length, 3);

  assert.equal(messages[0].type, 'sticker');
  assert.match(messages[0].media_path, /^\/api\/uploads\/.+\.webp$/);
  filesToClean.push(path.join(UPLOAD_DIR, decodeURIComponent(messages[0].media_path.split('/').pop())));

  assert.equal(messages[1].type, 'audio');
  assert.equal(messages[1].ptt, true);
  assert.equal(messages[1].audio_duration, 9);
  assert.match(messages[1].media_path, /^\/api\/uploads\/.+\.ogg$/);
  filesToClean.push(path.join(UPLOAD_DIR, decodeURIComponent(messages[1].media_path.split('/').pop())));

  assert.equal(messages[2].type, 'video');
  assert.match(messages[2].media_path, /^\/api\/uploads\/.+\.mp4$/);
  filesToClean.push(path.join(UPLOAD_DIR, decodeURIComponent(messages[2].media_path.split('/').pop())));

  assert.deepEqual(downloadCalls, ['sticker', 'audio', 'video']);
});

test('wa.handleIncomingMessage trata reação, localização, contato e ignora metadados sem gerar [Mensagem sem suporte]', async () => {
  const { messages } = createWaMockEnv();

  // Reação com emoji -> texto amigável
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511999990001@s.whatsapp.net', id: 'react_1', fromMe: false },
    pushName: 'Ana',
    message: { reactionMessage: { text: '❤️' } },
  });

  // Remoção de reação (texto vazio) -> ignorada
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511999990001@s.whatsapp.net', id: 'react_empty', fromMe: false },
    pushName: 'Ana',
    message: { reactionMessage: { text: '' } },
  });

  // Localização -> texto legível com coordenadas
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511999990001@s.whatsapp.net', id: 'loc_1', fromMe: false },
    pushName: 'Ana',
    message: {
      locationMessage: {
        name: 'JC Informática',
        degreesLatitude: -2.53,
        degreesLongitude: -44.30,
      },
    },
  });

  // Apenas messageContextInfo (metadado interno) -> ignorado
  await wa.handleIncomingMessage({
    key: { remoteJid: '5511999990001@s.whatsapp.net', id: 'meta_only', fromMe: false },
    pushName: 'Ana',
    message: { messageContextInfo: { deviceListMetadataVersion: 2 } },
  });

  assert.equal(messages.length, 2);
  assert.match(messages[0].content, /❤️/);
  assert.match(messages[1].content, /JC Informática/);
  assert.ok(messages.every((m) => m.content !== '[Mensagem sem suporte]'));
});

test('PUT /api/contacts/:id atualiza perfil completo e anotações parcialmente sem apagar campos omitidos e emite contact:updated', async () => {
  const adminUser = {
    id: 'user_Admin-1',
    uid: 'user_Admin-1',
    nome: 'Admin JC',
    email: 'admin@wpp.local',
    cargo_id: 'admin',
    departamento_id: 'atendimento',
    ativo: true,
    cargo_nome: 'Administrador',
    cargo_nivel: 3,
  };
  const contacts = new Map([
    [
      'cont_1',
      {
        id: 'cont_1',
        wa_id: '233959938072653',
        wa_jid: '233959938072653@lid',
        nome: 'Sraudi',
        telefone: '5598981317080',
        email: 'antigo@jc.local',
        empresa: 'JC',
        departamento_id: 'atendimento',
        anotacoes: '',
      },
    ],
  ]);
  const emitted = [];
  global.__io = {
    emit(ev, payload) { emitted.push({ ev, payload }); },
  };

  setAuthDepsForTest({
    auth: {
      async verifySessionCookie(token) {
        if (token === 'admin_tok') return { uid: 'user_Admin-1', email: adminUser.email };
        throw new Error('invalid');
      },
    },
    db: {
      roles: { async getPermissions() { return []; } },
      users: { async getByIdWithRelations() { return adminUser; } },
      contacts: {
        async getById(id) { return contacts.get(String(id)) || null; },
        async update(id, fields) {
          const cur = contacts.get(String(id));
          if (!cur) return null;
          const next = { ...cur, ...fields };
          contacts.set(String(id), next);
          return next;
        },
      },
      auditLogs: { async create() { return {}; } },
    },
  });

  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/contacts', contactsRouter);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    // Atualiza apenas nome e anotações -> telefone e departamento existentes devem ser preservados!
    const res = await fetch(`${baseUrl}/api/contacts/cont_1`, {
      method: 'PUT',
      headers: {
        Cookie: `${COOKIE_NAME}=admin_tok`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        nome: 'Sraudi Silva',
        anotacoes: 'Cliente VIP — notebook Dell Inspiron em garantia.',
        empresa: 'JC Tech',
      }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.error, null);
    assert.ok(json.contact, 'Deve retornar o contato atualizado');
    assert.equal(json.contact.nome, 'Sraudi Silva');
    assert.equal(json.contact.telefone, '5598981317080');
    assert.equal(json.contact.departamento_id, 'atendimento');
    assert.equal(json.contact.empresa, 'JC Tech');
    assert.equal(json.contact.anotacoes, 'Cliente VIP — notebook Dell Inspiron em garantia.');

    const ev = emitted.find((e) => e.ev === 'contact:updated');
    assert.ok(ev, 'Deve emitir contact:updated');
    assert.equal(ev.payload.contactId, 'cont_1');
    assert.equal(ev.payload.anotacoes, 'Cliente VIP — notebook Dell Inspiron em garantia.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
