'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const audioEncoder = require('../../src/utils/audio-encoder');
const geminiTts = require('../../src/services/gemini-tts');
const aiAutoReply = require('../../src/services/ai-auto-reply');
const { setAuthDepsForTest } = require('../../src/middleware/auth');
const aiRoutes = require('../../src/routes/ai-copilot');
const qrRoutes = require('../../src/routes/quick-replies');

function makeSinePcm(durationSec = 1, sampleRate = 24000, freq = 440) {
  const totalSamples = Math.floor(durationSec * sampleRate);
  const buf = Buffer.alloc(totalSamples * 2);
  for (let i = 0; i < totalSamples; i += 1) {
    const val = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 16000);
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

function makeFakeWavBase64(durationSec = 1) {
  const pcm = makeSinePcm(durationSec, 24000, 440);
  const wav = audioEncoder.wrapPcmToWav(pcm, { sampleRate: 24000, channels: 1, bitsPerSample: 16 });
  return wav.toString('base64');
}

function makeJsonRes(obj, status = 200) {
  const str = JSON.stringify(obj);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => str,
    json: async () => obj,
  };
}

function makeFakeDb(adminUser = null) {
  const configs = new Map();
  const contacts = new Map();
  const conversations = new Map();
  const messages = [];
  const quickReplies = new Map();
  let seq = 1;

  return {
    channelConfigs: {
      async get(id) { return configs.get(id) || null; },
      async set(id, val) { const merged = { ...(configs.get(id) || {}), ...val }; configs.set(id, merged); return merged; },
    },
    contacts: {
      async create(d) { const obj = { id: `ct_${seq++}`, ...d }; contacts.set(obj.id, obj); return obj; },
      async getById(id) { return contacts.get(String(id)) || null; },
      async update(id, p) { const cur = contacts.get(String(id)) || {}; const next = { ...cur, ...p }; contacts.set(String(id), next); return next; },
    },
    conversations: {
      async create(d) { const obj = { id: `cv_${seq++}`, ...d }; conversations.set(obj.id, obj); return obj; },
      async getById(id) { return conversations.get(String(id)) || null; },
      async getByIdWithRelations(id) {
        const c = conversations.get(String(id));
        if (!c) return null;
        const ct = c.contact_id ? contacts.get(String(c.contact_id)) : null;
        return { ...c, contato_nome: ct ? ct.nome : null, wa_id: ct ? ct.wa_id : null, wa_jid: ct ? ct.wa_jid : null };
      },
      async update(id, p) { const cur = conversations.get(String(id)) || {}; const next = { ...cur, ...p }; conversations.set(String(id), next); return next; },
    },
    messages: {
      async create(d) { const obj = { id: `ms_${seq++}`, ...d }; messages.push(obj); return obj; },
      async getById(id) { return messages.find((m) => m.id === String(id)) || null; },
      async update(id, p) {
        const m = messages.find((x) => x.id === String(id));
        if (m) Object.assign(m, p);
        return m || null;
      },
      async listByConversationWithUsers(convId) {
        return messages.filter((m) => String(m.conversation_id) === String(convId));
      },
    },
    quickReplies: {
      async create(d) { const obj = { id: `qr_${seq++}`, audio_path: null, ...d }; quickReplies.set(obj.id, obj); return obj; },
      async getById(id) { return quickReplies.get(String(id)) || null; },
      async update(id, p) {
        const cur = quickReplies.get(String(id));
        if (!cur) return null;
        const next = { ...cur, ...p };
        quickReplies.set(String(id), next);
        return next;
      },
    },
    departments: { async list() { return []; } },
    users: {
      async getById(id) { return adminUser && String(adminUser.id) === String(id) ? adminUser : null; },
      async getByIdWithRelations(id) { return adminUser && String(adminUser.id) === String(id) ? adminUser : null; },
    },
    roles: {
      async getPermissions() { return adminUser ? adminUser.permissions : []; },
    },
    automationSettings: { async get() { return { delay_geral_max_segundos: 0 }; } },
    auditLogs: { async create() {} },
  };
}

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

test('audio-encoder: wrapPcmToWav, extractWavMetrics e encodeWavToOggOpus (ffmpeg-static)', async () => {
  const pcm = makeSinePcm(2, 24000, 440);
  const wav = audioEncoder.wrapPcmToWav(pcm, { sampleRate: 24000, channels: 1, bitsPerSample: 16 });
  const info = audioEncoder.parseWavInfo(wav);
  assert.ok(info);
  assert.equal(info.sampleRate, 24000);
  assert.equal(info.channels, 1);

  const metrics = audioEncoder.extractWavMetrics(wav, 64);
  assert.equal(metrics.durationSeconds, 2);
  assert.equal(metrics.waveform.length, 64);
  assert.ok(metrics.waveform.every((v) => Number.isInteger(v) && v >= 0 && v <= 100));

  const encoded = await audioEncoder.encodeWavToOggOpus(wav);
  assert.equal(encoded.transcoded, true);
  assert.equal(encoded.ext, '.ogg');
  assert.equal(encoded.mime, 'audio/ogg; codecs=opus');
  assert.equal(encoded.buffer.toString('ascii', 0, 4), 'OggS');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agi-tts-test-'));
  try {
    const saved = await audioEncoder.saveGeneratedAudio({
      audioBuffer: pcm,
      mimeType: 'audio/L16;codec=pcm;rate=24000',
      uploadsDir: tmpDir,
      prefix: 'test-tts',
    });
    assert.ok(saved.media_path.startsWith('/api/uploads/test-tts-'));
    assert.ok(saved.media_path.endsWith('.ogg'));
    assert.equal(saved.audio_duration, 2);
    assert.equal(saved.audio_waveform.length, 64);
    assert.ok(fs.existsSync(path.join(tmpDir, saved.media_name)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('gemini-tts: detectCopyableData e cleanTextForSpeech', () => {
  const d1 = geminiTts.detectCopyableData('Nossa chave PIX é 12.345.678/0001-99 e o site é https://jc.com.br');
  assert.equal(d1.hasCopyable, true);
  assert.ok(d1.reasons.includes('pix'));
  assert.ok(d1.reasons.includes('link'));

  const d2 = geminiTts.detectCopyableData('Teclado R$ 150,00 e Monitor R$ 890,00');
  assert.equal(d2.hasCopyable, true);
  assert.ok(d2.reasons.includes('tabela_precos'));

  const d3 = geminiTts.detectCopyableData('Olá! Tudo bem? Já estou verificando para você.');
  assert.equal(d3.hasCopyable, false);

  const cleaned = geminiTts.cleanTextForSpeech('**Olá!** 😊 Acesse https://exemplo.com para ver mais.', 200);
  assert.ok(!cleaned.includes('**'));
  assert.ok(!cleaned.includes('https://'));
  assert.ok(!cleaned.includes('😊'));
  assert.ok(cleaned.includes('Olá!'));
});

test('gemini-tts: generateContextAudioReply com Modo Híbrido (áudio + texto copiável)', async () => {
  const wavB64 = makeFakeWavBase64(1);
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    if (calls.length === 1) {
      return makeJsonRes({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                script: 'Oi João! Nossa chave PIX está aqui embaixo por escrito para você copiar bem facinho, combinado?',
                has_copyable_data: true,
                copyable_text: 'Chave PIX (CNPJ): 12.345.678/0001-99',
                department_id: null,
                handoff_recommended: false,
                unable_to_answer: false,
                reason: 'Envio de chave PIX.',
                summary: 'Cliente pediu chave PIX.',
                key_points: ['PIX'],
                next_step: '',
              }),
            }],
          },
        }],
      });
    }
    return makeJsonRes({
      candidates: [{
        content: {
          parts: [{
            inlineData: { mimeType: 'audio/wav', data: wavB64 },
          }],
        },
      }],
    });
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agi-tts-ctx-'));
  try {
    const res = await geminiTts.generateContextAudioReply({
      conversation: { id: 'c1', channel: 'whatsapp', contato_nome: 'João' },
      messages: [{ direction: 'incoming', type: 'text', content: 'Qual a chave PIX?', criado_em: Date.now() }],
      config: {
        enabled: true,
        api_key: 'fake-key',
        tts_enabled: true,
        tts_voice: 'Kore',
        tts_hybrid_copyable: true,
      },
      fetchImpl: fakeFetch,
      uploadsDir: tmpDir,
    });

    assert.equal(calls.length, 2);
    assert.equal(res.has_copyable_data, true);
    assert.equal(res.copyable_text, 'Chave PIX (CNPJ): 12.345.678/0001-99');
    assert.equal(res.audio.voice, 'Kore');
    assert.equal(res.audio.media_mime, 'audio/ogg; codecs=opus');
    assert.ok(res.audio.media_path.endsWith('.ogg'));
    assert.equal(calls[1].body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
    // Garante que o TTS recebe APENAS o texto falado puro (sem prompt de estilo)
    assert.equal(
      calls[1].body.contents[0].parts[0].text,
      'Oi João! Nossa chave PIX está aqui embaixo por escrito para você copiar bem facinho, combinado?'
    );
    assert.ok(!calls[1].body.contents[0].parts[0].text.toLowerCase().includes('fale em português'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('gemini-tts: callGeminiTts faz fallback de modelo em HTTP 503', async () => {
  const wavB64 = makeFakeWavBase64(1);
  const urls = [];
  const fakeFetch = async (url) => {
    urls.push(url);
    if (urls.length === 1) {
      return { ok: false, status: 503, json: async () => ({ error: { message: 'overloaded' } }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wavB64 } }] } }],
      }),
    };
  };

  const res = await geminiTts.callGeminiTts({
    apiKey: 'fake-key',
    model: 'gemini-3.8-flash-lite-tts',
    voice: 'Aoede',
    text: 'Olá, teste de fallback!',
    fetchImpl: fakeFetch,
  });
  assert.equal(urls.length, 2);
  assert.equal(res.model, 'gemini-2.5-flash-preview-tts');
  assert.ok(Buffer.isBuffer(res.audioBuffer));
});

test('ai-auto-reply: modo mirror envia nota de voz PTT + presença recording + texto copiável híbrido', async () => {
  const wavB64 = makeFakeWavBase64(1);
  const db = makeFakeDb();
  const contact = await db.contacts.create({ nome: 'Maria', wa_id: '5511999998888', wa_jid: '5511999998888@s.whatsapp.net', channel: 'whatsapp' });
  const conv = await db.conversations.create({
    contact_id: contact.id,
    channel: 'whatsapp',
    status: 'em_triagem',
    ai_auto_reply: true,
  });
  await db.messages.create({
    conversation_id: conv.id,
    direction: 'incoming',
    type: 'audio',
    content: '',
    criado_em: Date.now(),
  });
  await db.channelConfigs.set('gemini_copilot', {
    enabled: true,
    api_key: 'fake-key',
    tts_enabled: true,
    tts_auto_mode: 'mirror',
    tts_hybrid_copyable: true,
    send_delay_seconds: 0,
  });

  const sentRaw = [];
  const sentText = [];
  const presences = [];
  const fakeWa = {
    isConnected: () => true,
    sendPresenceUpdate: async (jid, state) => { presences.push({ jid, state }); return true; },
    sendRaw: async (jid, payload) => { sentRaw.push({ jid, payload }); return { key: { id: 'wa-audio-1' } }; },
    sendMessage: async (jid, text) => { sentText.push({ jid, text }); return { key: { id: 'wa-text-2' } }; },
  };

  let fetchCount = 0;
  const fakeFetch = async () => {
    fetchCount += 1;
    if (fetchCount === 1) {
      return makeJsonRes({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                script: 'Oi Maria! Enviei o link do catálogo certinho aqui embaixo para você abrir!',
                has_copyable_data: true,
                copyable_text: 'Catálogo: https://jc.com.br/catalogo',
                department_id: null,
                handoff_recommended: false,
                unable_to_answer: false,
                reason: 'Catálogo solicitado por áudio.',
                summary: 'Cliente pediu catálogo em áudio.',
                key_points: ['Catálogo'],
                next_step: '',
              }),
            }],
          },
        }],
      });
    }
    return makeJsonRes({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wavB64 } }] } }],
    });
  };

  const out = await aiAutoReply.executeAutoReply({
    conversationId: conv.id,
    db,
    wa: fakeWa,
    skipSendDelay: true,
    fetchImpl: fakeFetch,
  });

  assert.equal(out.sent, true);
  assert.equal(sentRaw.length, 1);
  assert.equal(sentRaw[0].payload.ptt, true);
  assert.ok(sentRaw[0].payload.waveform instanceof Uint8Array);
  assert.equal(sentText.length, 1);
  assert.equal(sentText[0].text, 'Catálogo: https://jc.com.br/catalogo');
  assert.ok(presences.some((p) => p.state === 'recording'));

  const msgs = await db.messages.listByConversationWithUsers(conv.id);
  const audioMsg = msgs.find((m) => m.direction === 'outgoing' && m.type === 'audio');
  assert.ok(audioMsg);
  if (audioMsg && audioMsg.media_name) {
    const fp = path.join(audioEncoder.DEFAULT_UPLOADS_DIR, audioMsg.media_name);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  }
});

test('rotas /api/ai/tts/preview, /api/ai/audio e /api/quick-replies/:id/generate-audio', async () => {
  const wavB64 = makeFakeWavBase64(1);
  const adminUser = {
    id: 'u-admin',
    nome: 'Admin',
    email: 'admin@test.local',
    cargo_id: 'admin',
    cargo_nivel: 3,
    ativo: true,
    permissions: ['ai.manage', 'ai.use', 'quickreplies.view', 'quickreplies.manage'],
  };
  const db = makeFakeDb(adminUser);
  await db.channelConfigs.set('gemini_copilot', {
    enabled: true,
    api_key: 'fake-key',
    tts_enabled: true,
    tts_voice: 'Aoede',
    tts_hybrid_copyable: true,
  });
  const contact = await db.contacts.create({ nome: 'Carlos', wa_id: '5511988887777', channel: 'whatsapp' });
  const conv = await db.conversations.create({ contact_id: contact.id, channel: 'whatsapp', status: 'em_atendimento' });
  const qr = await db.quickReplies.create({ user_id: adminUser.id, nome: 'Boas-vindas', texto: 'Olá! Seja muito bem-vindo!' });

  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wavB64 } }] } }],
    }),
  });

  setAuthDepsForTest({
    db,
    auth: { verifyIdToken: async () => ({ uid: adminUser.id, email: adminUser.email }) },
  });
  aiRoutes.setFetchForTest(fakeFetch);
  qrRoutes.setFetchForTest(fakeFetch);

  const app = express();
  app.use(express.json());
  app.use('/api/ai', aiRoutes);
  app.use('/api/quick-replies', qrRoutes);

  const createdFiles = [];
  try {
    await withServer(app, async (baseUrl) => {
      const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };

      const r1 = await fetch(`${baseUrl}/api/ai/tts/preview`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ tts_voice: 'Puck', sample_text: 'Olá, amostra de voz!' }),
      });
      const b1 = await r1.json();
      assert.equal(r1.status, 200);
      assert.equal(b1.ok, true);
      assert.equal(b1.audio.voice, 'Puck');
      if (b1.audio.media_name) createdFiles.push(b1.audio.media_name);

      const r2 = await fetch(`${baseUrl}/api/ai/audio`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          conversation_id: conv.id,
          mode: 'draft_literal',
          draft: 'Oi Carlos! Segue nosso PIX 12.345.678/0001-99 para pagamento.',
        }),
      });
      const b2 = await r2.json();
      assert.equal(r2.status, 200);
      assert.equal(b2.ok, true);
      assert.equal(b2.has_copyable_data, true);
      assert.ok(b2.copyable_text.includes('12.345.678/0001-99'));
      if (b2.audio.media_name) createdFiles.push(b2.audio.media_name);

      const r3 = await fetch(`${baseUrl}/api/quick-replies/${qr.id}/generate-audio`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      const b3 = await r3.json();
      assert.equal(r3.status, 200);
      assert.equal(b3.ok, true);
      assert.ok(b3.quickReply.audio_path.startsWith('/api/uploads/qr-tts-'));
      const qrAudioFile = path.join(audioEncoder.DEFAULT_UPLOADS_DIR, b3.audio.media_name);
      assert.equal(fs.existsSync(qrAudioFile), true);

      const r4 = await fetch(`${baseUrl}/api/quick-replies/${qr.id}/audio`, {
        method: 'DELETE',
        headers,
      });
      const b4 = await r4.json();
      assert.equal(r4.status, 200);
      assert.equal(b4.quickReply.audio_path, null);
      // Garante que o arquivo qr-tts-* foi limpo do disco ao remover o áudio
      assert.equal(fs.existsSync(qrAudioFile), false);

      // Canal OLX oficial (não simulado) deve recusar geração de áudio TTS antes de gastar tokens
      const olxContact = await db.contacts.create({ nome: 'Comprador OLX', olx_user_id: 'olx_real_123', channel: 'olx' });
      const olxConv = await db.conversations.create({ contact_id: olxContact.id, olx_chat_id: 'chat_real_999', channel: 'olx', status: 'em_atendimento' });
      const rOlx = await fetch(`${baseUrl}/api/ai/audio`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversation_id: olxConv.id, mode: 'suggest_audio' }),
      });
      const bOlx = await rOlx.json();
      assert.equal(rOlx.status, 400);
      assert.equal(bOlx.error, 'olx_audio_nao_suportado');
    });
  } finally {
    aiRoutes.setFetchForTest(null);
    qrRoutes.setFetchForTest(null);
    setAuthDepsForTest(null);
    for (const f of createdFiles) {
      const fp = path.join(audioEncoder.DEFAULT_UPLOADS_DIR, f);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }
  }
});

test('wa-send: consumeAutomationEcho deduplica eco fromMe de áudio PTT antes do commit no Firestore', () => {
  const waSend = require('../../src/utils/wa-send');
  waSend.clearAutomationEchoTrackerForTest();
  const contato = { id: 'c_aud', wa_id: '5511977776666', wa_jid: '5511977776666@s.whatsapp.net' };

  waSend.registerPendingAutoSend(contato, '', 'audio');

  // Eco fromMe de áudio chega antes de wa_message_id ser salvo no Firestore (content vazio ou [Áudio])
  const echoed = waSend.consumeAutomationEcho({
    waMessageId: 'BAE5AUDIO123',
    waId: '5511977776666',
    remoteJid: '5511977776666@s.whatsapp.net',
    content: '',
    type: 'audio',
  });
  assert.equal(echoed, true);

  // Segunda chamada com o mesmo waMessageId também é reconhecida como eco registrado
  assert.equal(waSend.consumeAutomationEcho({ waMessageId: 'BAE5AUDIO123' }), true);
  waSend.clearAutomationEchoTrackerForTest();
});
