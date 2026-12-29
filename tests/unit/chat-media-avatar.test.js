'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');

const { setAuthDepsForTest, COOKIE_NAME } = require('../../src/middleware/auth');
const { UPLOAD_DIR } = require('../../src/middleware/upload');
const uploadsRouter = require('../../src/routes/uploads');
const contactsRouter = require('../../src/routes/contacts');
const messagesRouter = require('../../src/routes/messages');
const wa = require('../../src/wa');
const { isOggBuffer } = require('../../src/utils/webm-to-ogg');

const tempDirs = [];
const uploadedFilesToClean = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildMinimalWebmOpus() {
  const encodeLen = (len) => (len < 0x7f
    ? Buffer.from([0x80 | len])
    : Buffer.from([0x40 | (len >> 8), len & 0xff]));
  const el = (id, payload) => {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.concat(payload);
    return Buffer.concat([Buffer.from(id), encodeLen(data.length), data]);
  };
  const ebml = el([0x1a, 0x45, 0xdf, 0xa3], [el([0x42, 0x82], Buffer.from('webm', 'ascii'))]);
  const opusHead = Buffer.alloc(19);
  opusHead.write('OpusHead', 0, 'ascii');
  opusHead[8] = 1;
  opusHead[9] = 1;
  opusHead.writeUInt16LE(312, 10);
  opusHead.writeUInt32LE(48000, 12);
  const track = el([0xae], [
    el([0xd7], Buffer.from([1])),
    el([0x83], Buffer.from([2])),
    el([0x86], Buffer.from('A_OPUS', 'ascii')),
    el([0x63, 0xa2], opusHead),
  ]);
  const tracks = el([0x16, 0x54, 0xae, 0x6b], [track]);
  const pkt1 = el([0xa3], Buffer.concat([Buffer.from([0x81, 0x00, 0x00, 0x80]), Buffer.from([0x78, 0x11, 0x22])]));
  const pkt2 = el([0xa3], Buffer.concat([Buffer.from([0x81, 0x00, 0x14, 0x80]), Buffer.from([0x78, 0x33, 0x44])]));
  const cluster = el([0x1f, 0x43, 0xb6, 0x75], [el([0xe7], Buffer.from([0])), pkt1, pkt2]);
  return Buffer.concat([ebml, el([0x18, 0x53, 0x80, 0x67], [tracks, cluster])]);
}

afterEach(() => {
  setAuthDepsForTest(null);
  global.__io = undefined;
  if (typeof contactsRouter.setAvatarOptionsForTest === 'function') {
    contactsRouter.setAvatarOptionsForTest(null);
  }
  if (typeof wa.setTestOverrides === 'function') {
    wa.setTestOverrides(null);
  }
  while (uploadedFilesToClean.length > 0) {
    const f = uploadedFilesToClean.pop();
    try { fs.unlinkSync(f); } catch (e) { /* ignora */ }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignora */ }
  }
});

function setupMockAuthAndDb(customContacts) {
  const adminUser = {
    id: 'user_Admin-1',
    uid: 'user_Admin-1',
    nome: 'Admin JC',
    email: 'admin@wpp.local',
    cargo_id: 'admin',
    departamento_id: 'dept_main',
    ativo: true,
    cargo_nome: 'Administrador',
    cargo_nivel: 3,
  };
  const contacts = customContacts || new Map([
    ['cont_1', { id: 'cont_1', wa_id: '5511999990001', wa_jid: '5511999990001@s.whatsapp.net', nome: 'Maria', telefone: '5511999990001' }],
    ['cont_lid', { id: 'cont_lid', wa_id: '64841809137867', wa_jid: '64841809137867@lid', nome: '', telefone: '' }],
  ]);
  const conversations = new Map([
    ['conv_1', { id: 'conv_1', contact_id: 'cont_1', departamento_id: 'dept_main', assigned_user_id: 'user_Admin-1', status: 'em_atendimento' }],
    ['conv_lid', { id: 'conv_lid', contact_id: 'cont_lid', departamento_id: 'dept_main', assigned_user_id: 'user_Admin-1', status: 'em_atendimento' }],
  ]);
  const messages = new Map();
  let seq = 1;

  const auth = {
    async verifySessionCookie(token) {
      if (token === 'admin_tok') return { uid: 'user_Admin-1', email: adminUser.email };
      throw new Error('invalid');
    },
  };
  const db = {
    roles: { async getPermissions() { return []; } },
    users: {
      async getById(id) { return id === 'user_Admin-1' ? adminUser : null; },
      async getByIdWithRelations(id) { return id === 'user_Admin-1' ? adminUser : null; },
    },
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
    conversations: {
      async getById(id) { return conversations.get(String(id)) || null; },
      async update(id, fields) {
        const cur = conversations.get(String(id));
        if (!cur) return null;
        const next = { ...cur, ...fields };
        conversations.set(String(id), next);
        return next;
      },
    },
    messages: {
      async create(data) {
        const id = `msg_${seq++}`;
        const saved = { id, ...data };
        messages.set(id, saved);
        return saved;
      },
      async update(id, fields) {
        const cur = messages.get(String(id));
        if (!cur) return null;
        const next = { ...cur, ...fields };
        messages.set(String(id), next);
        return next;
      },
      async getByIdWithUser(id) {
        const m = messages.get(String(id));
        return m ? { ...m, usuario_nome: 'Admin JC' } : null;
      },
    },
    auditLogs: { async create() { return {}; } },
  };
  setAuthDepsForTest({ auth, db });
  return { contacts, conversations, messages };
}

function buildApp() {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api/uploads', uploadsRouter);
  app.use('/api/contacts', contactsRouter);
  app.use('/api/messages', messagesRouter);
  return app;
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('POST /api/uploads remuxa áudio WebM/Opus para OGG/Opus e GET serve inline vs ?download=1', async () => {
  setupMockAuthAndDb();
  const webmBuf = buildMinimalWebmOpus();

  await withServer(buildApp(), async (baseUrl) => {
    const form = new FormData();
    form.append('ptt', 'true');
    form.append('arquivo', new Blob([webmBuf], { type: 'audio/webm;codecs=opus' }), 'gravacao.webm');

    const upRes = await fetch(`${baseUrl}/api/uploads`, {
      method: 'POST',
      headers: { Cookie: `${COOKIE_NAME}=admin_tok` },
      body: form,
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.error, null);
    assert.ok(upJson.arquivo.nome.endsWith('.ogg'), `Esperava .ogg, veio ${upJson.arquivo.nome}`);
    assert.equal(upJson.arquivo.mime, 'audio/ogg');

    const savedPath = path.join(UPLOAD_DIR, upJson.arquivo.nome);
    uploadedFilesToClean.push(savedPath);
    assert.equal(fs.existsSync(savedPath), true);
    assert.equal(isOggBuffer(fs.readFileSync(savedPath)), true);

    // GET normal serve inline com suporte a áudio
    const inlineRes = await fetch(`${baseUrl}${upJson.arquivo.url}`, {
      headers: { Cookie: `${COOKIE_NAME}=admin_tok` },
    });
    assert.equal(inlineRes.status, 200);
    assert.match(inlineRes.headers.get('content-disposition') || '', /^inline/i);

    // GET com ?download=1 força attachment
    const dlRes = await fetch(`${baseUrl}${upJson.arquivo.url}?download=1`, {
      headers: { Cookie: `${COOKIE_NAME}=admin_tok` },
    });
    assert.equal(dlRes.status, 200);
    assert.match(dlRes.headers.get('content-disposition') || '', /^attachment/i);
  });
});

test('GET /api/contacts/:id/avatar busca foto no WhatsApp, faz cache em disco e retorna 404 quando não há foto', async () => {
  const { contacts } = setupMockAuthAndDb();
  const avatarDir = makeTempDir('wpp-avatars-');
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const fetchCalls = [];

  contactsRouter.setAvatarOptionsForTest({
    avatarDir,
    fetchAvatarBuffer: async (jid) => {
      fetchCalls.push(jid);
      if (jid === '5511999990001@s.whatsapp.net') {
        return { buffer: fakeJpeg, contentType: 'image/jpeg' };
      }
      return null;
    },
    isWaConnected: () => true,
  });

  await withServer(buildApp(), async (baseUrl) => {
    // Primeira chamada: busca no WA e salva em cache
    const res1 = await fetch(`${baseUrl}/api/contacts/cont_1/avatar`, {
      headers: { Cookie: `${COOKIE_NAME}=admin_tok` },
    });
    assert.equal(res1.status, 200);
    assert.match(res1.headers.get('content-type') || '', /image\/jpeg/i);
    const body1 = Buffer.from(await res1.arrayBuffer());
    assert.deepEqual(body1, fakeJpeg);
    assert.equal(fetchCalls.length, 1);
    assert.equal(contacts.get('cont_1').has_avatar, true);

    // Segunda chamada: vem do cache em disco sem chamar WA novamente
    const res2 = await fetch(`${baseUrl}/api/contacts/cont_1/avatar`, {
      headers: { Cookie: `${COOKIE_NAME}=admin_tok` },
    });
    assert.equal(res2.status, 200);
    assert.equal(fetchCalls.length, 1);

    // Contato sem foto: retorna 404
    const res3 = await fetch(`${baseUrl}/api/contacts/cont_lid/avatar`, {
      headers: { Cookie: `${COOKIE_NAME}=admin_tok` },
    });
    assert.equal(res3.status, 404);
    assert.equal(fetchCalls[1], '64841809137867@lid');
  });
});

test('POST /api/messages envia áudio PTT com mimetype OGG/Opus, duração e waveform e usa wa_jid real', async () => {
  setupMockAuthAndDb();
  const oggFile = `test-ptt-${Date.now()}.ogg`;
  const oggPath = path.join(UPLOAD_DIR, oggFile);
  fs.writeFileSync(oggPath, Buffer.from('OggS-fake-opus-data'));
  uploadedFilesToClean.push(oggPath);

  const sentPayloads = [];
  wa.setTestOverrides({
    isConnected: () => true,
    sendRaw: async (toJid, payload) => {
      sentPayloads.push({ toJid, payload });
      return { key: { id: 'wa_sent_ptt_1' } };
    },
  });

  await withServer(buildApp(), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/messages`, {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_NAME}=admin_tok`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        conversationId: 'conv_lid',
        content: '',
        type: 'audio',
        media_path: `/api/uploads/${oggFile}`,
        media_name: 'audio.ogg',
        media_mime: 'audio/ogg',
        ptt: true,
        audio_duration: 7,
        audio_waveform: [12, 45, 80, 30],
      }),
    });
    assert.equal(res.status, 201);
    const json = await res.json();
    assert.equal(json.message.type, 'audio');
    assert.equal(json.message.ptt, true);
    assert.equal(json.message.audio_duration, 7);
    assert.deepEqual(json.message.audio_waveform, [12, 45, 80, 30]);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].toJid, '64841809137867@lid');
    assert.equal(sentPayloads[0].payload.ptt, true);
    assert.equal(sentPayloads[0].payload.mimetype, 'audio/ogg; codecs=opus');
    assert.equal(sentPayloads[0].payload.seconds, 7);
    assert.ok(sentPayloads[0].payload.waveform instanceof Uint8Array);
  });
});

test('wa.handleIncomingMessage baixa mídia recebida (áudio PTT e imagem), salva em uploads e emite via Socket.IO', async () => {
  const createdContacts = [];
  const createdMessages = [];
  const emitted = [];
  const contacts = new Map();
  const conversations = new Map();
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
        createdContacts.push(c);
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
        createdMessages.push(m);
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
  wa.setTestOverrides({
    downloadMediaBuffer: async (m) => {
      if (m.message.audioMessage) return Buffer.from('OggS-incoming-audio-bytes');
      if (m.message.imageMessage) return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]);
      return null;
    },
  });

  try {
    await wa.handleIncomingMessage({
      key: { remoteJid: '5511988887777@s.whatsapp.net', id: 'wa_in_audio_1', fromMe: false },
      pushName: 'João Cliente',
      messageTimestamp: 1700000100,
      message: {
        audioMessage: {
          mimetype: 'audio/ogg; codecs=opus',
          ptt: true,
          seconds: 12,
          waveform: new Uint8Array([10, 40, 90, 50]),
        },
      },
    });

    assert.equal(createdContacts.length, 1);
    assert.equal(createdContacts[0].wa_jid, '5511988887777@s.whatsapp.net');
    assert.equal(createdContacts[0].nome, 'João Cliente');

    assert.equal(createdMessages.length, 1);
    const audioMsg = createdMessages[0];
    assert.equal(audioMsg.type, 'audio');
    assert.equal(audioMsg.ptt, true);
    assert.equal(audioMsg.audio_duration, 12);
    assert.deepEqual(audioMsg.audio_waveform, [10, 40, 90, 50]);
    assert.match(audioMsg.media_path, /^\/api\/uploads\/.+\.ogg$/);

    const savedAudioFile = path.join(UPLOAD_DIR, decodeURIComponent(audioMsg.media_path.split('/').pop()));
    uploadedFilesToClean.push(savedAudioFile);
    assert.equal(fs.existsSync(savedAudioFile), true);

    const msgNewEvent = emitted.find((e) => e.ev === 'message:new');
    assert.ok(msgNewEvent);
    assert.equal(msgNewEvent.payload.media_path, audioMsg.media_path);
    assert.equal(msgNewEvent.payload.ptt, true);
    assert.equal(msgNewEvent.payload.audio_duration, 12);

    // Mensagem de imagem com legenda
    await wa.handleIncomingMessage({
      key: { remoteJid: '5511988887777@s.whatsapp.net', id: 'wa_in_img_1', fromMe: false },
      pushName: 'João Cliente',
      messageTimestamp: 1700000200,
      message: {
        imageMessage: {
          mimetype: 'image/jpeg',
          caption: 'Foto do equipamento',
        },
      },
    });

    assert.equal(createdMessages.length, 2);
    const imgMsg = createdMessages[1];
    assert.equal(imgMsg.type, 'image');
    assert.equal(imgMsg.content, 'Foto do equipamento');
    assert.match(imgMsg.media_path, /^\/api\/uploads\/.+\.jpg$/);
    uploadedFilesToClean.push(path.join(UPLOAD_DIR, decodeURIComponent(imgMsg.media_path.split('/').pop())));
  } finally {
    wa.setDbForTest(null);
    wa.setIo(null);
  }
});

test('wa.handleContactsUpsert sincroniza nome salvo da agenda e emite contact:updated', async () => {
  const contacts = new Map([
    ['c_10', { id: 'c_10', wa_id: '5511912345678', wa_jid: '5511912345678@s.whatsapp.net', nome: '', telefone: '5511912345678' }],
  ]);
  const emitted = [];
  wa.setDbForTest({
    contacts: {
      async getByWaId(waId) {
        for (const c of contacts.values()) if (c.wa_id === waId) return c;
        return null;
      },
      async update(id, fields) {
        const cur = contacts.get(id);
        if (!cur) return null;
        const next = { ...cur, ...fields };
        contacts.set(id, next);
        return next;
      },
    },
  });
  wa.setIo({
    emit(ev, payload) { emitted.push({ ev, payload }); },
    to() { return { emit() {} }; },
  });

  try {
    await wa.handleContactsUpsert([
      { id: '5511912345678@s.whatsapp.net', name: 'Carlos Agenda', notify: 'Carlinhos' },
    ]);
    assert.equal(contacts.get('c_10').nome, 'Carlos Agenda');
    assert.ok(emitted.some((e) => e.ev === 'contact:updated' && e.payload.contactId === 'c_10' && e.payload.nome === 'Carlos Agenda'));
  } finally {
    wa.setDbForTest(null);
    wa.setIo(null);
  }
});

test('POST /api/messages faz fallback para @lid em contato legado sem wa_jid quando @s.whatsapp.net retorna bad-request e persiste wa_jid', async () => {
  const customContacts = new Map([
    ['cont_legacy_lid', { id: 'cont_legacy_lid', wa_id: '233959938072653', nome: 'Sraudi', telefone: '233959938072653' }],
  ]);
  const { contacts, conversations } = setupMockAuthAndDb(customContacts);
  conversations.set('conv_legacy_lid', {
    id: 'conv_legacy_lid',
    contact_id: 'cont_legacy_lid',
    departamento_id: 'dept_main',
    assigned_user_id: 'user_Admin-1',
    status: 'em_atendimento',
  });

  const attempts = [];
  wa.setTestOverrides({
    isConnected: () => true,
    sendMessage: async (toJid, text) => {
      attempts.push({ toJid, text });
      if (toJid.endsWith('@s.whatsapp.net')) {
        throw new Error('bad-request');
      }
      return { key: { id: 'wa_lid_ok_1' } };
    },
  });

  await withServer(buildApp(), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/messages`, {
      method: 'POST',
      headers: {
        Cookie: `${COOKIE_NAME}=admin_tok`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ conversationId: 'conv_legacy_lid', content: 'oii' }),
    });
    assert.equal(res.status, 201);
    const json = await res.json();
    assert.equal(json.message.status, 'entregue');
    assert.deepEqual(attempts.map((a) => a.toJid), [
      '233959938072653@s.whatsapp.net',
      '233959938072653@lid',
    ]);
    // wa_jid aprendido deve ficar salvo no contato para próximos envios irem direto
    assert.equal(contacts.get('cont_legacy_lid').wa_jid, '233959938072653@lid');
  });
});

test('GET /api/contacts/:id/avatar persiste wa_jid quando contato legado é resolvido via @lid', async () => {
  const customContacts = new Map([
    ['cont_legacy', { id: 'cont_legacy', wa_id: '233959938072653', nome: 'Sraudi', telefone: '233959938072653' }],
  ]);
  const { contacts } = setupMockAuthAndDb(customContacts);
  const avatarDir = makeTempDir('wpp-avatars-lid-');
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

  contactsRouter.setAvatarOptionsForTest({
    avatarDir,
    isWaConnected: () => true,
    fetchAvatarBuffer: async (jid) => {
      assert.equal(jid, '233959938072653');
      return { buffer: fakeJpeg, contentType: 'image/jpeg', resolvedJid: '233959938072653@lid' };
    },
  });

  await withServer(buildApp(), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/contacts/cont_legacy/avatar`, {
      headers: { Cookie: `${COOKIE_NAME}=admin_tok` },
    });
    assert.equal(res.status, 200);
    assert.equal(contacts.get('cont_legacy').wa_jid, '233959938072653@lid');
  });
});

test('wa.handleIncomingMessage ignora canais @newsletter e @broadcast sem criar contatos', async () => {
  let createCalled = false;
  wa.setDbForTest({
    messages: { async getByWaMessageId() { return null; } },
    contacts: {
      async getByWaId() { return null; },
      async create() { createCalled = true; return {}; },
    },
  });

  try {
    await wa.handleIncomingMessage({
      key: { remoteJid: '120363404701403742@newsletter', id: 'news_1', fromMe: false },
      message: { imageMessage: { caption: 'Promoção' } },
    });
    await wa.handleIncomingMessage({
      key: { remoteJid: '12345@broadcast', id: 'bcast_1', fromMe: false },
      message: { conversation: 'oi' },
    });
    assert.equal(createCalled, false);
  } finally {
    wa.setDbForTest(null);
  }
});

