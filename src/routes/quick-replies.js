'use strict';

/**
 * routes/quick-replies.js — Respostas rápidas (próprias, do departamento, compartilhadas).
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const gemini = require('../services/gemini-copilot');
const geminiTts = require('../services/gemini-tts');
const audioEncoder = require('../utils/audio-encoder');

const AI_CONFIG_DOC_ID = 'gemini_copilot';
let fetchOverrideForTest = null;
function setFetchForTest(fn) {
  fetchOverrideForTest = typeof fn === 'function' ? fn : null;
}

function tryUnlinkQrAudio(audioPath, uploadsDir = audioEncoder.DEFAULT_UPLOADS_DIR) {
  if (!audioPath || typeof audioPath !== 'string') return;
  const rawName = audioPath.split('?')[0].split('/').pop() || '';
  const safeName = path.basename(rawName);
  if (!safeName.startsWith('qr-tts-')) return;
  const resolvedDir = path.resolve(uploadsDir);
  const fullPath = path.resolve(resolvedDir, safeName);
  if (path.dirname(fullPath) === resolvedDir && fs.existsSync(fullPath)) {
    try { fs.unlinkSync(fullPath); } catch (e) { /* ignora */ }
  }
}

router.use(authenticate);

// GET /api/quick-replies
router.get('/', authorize('quickreplies.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const rows = await db.quickReplies.listVisibleWithRelations(req.user.id, req.user.departamento_id);
    return res.json({ error: null, quickReplies: rows });
  } catch (err) {
    console.error('[quick-replies] Erro ao listar respostas rápidas:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar respostas rápidas' });
  }
});

// POST /api/quick-replies
router.post('/', authorize('quickreplies.manage'), async (req, res) => {
  try {
    const { nome, texto, departamento_id } = req.body || {};
    const trimmedNome = typeof nome === 'string' ? nome.trim() : '';
    const trimmedTexto = typeof texto === 'string' ? texto.trim() : '';
    if (!trimmedNome || !trimmedTexto) {
      return res.status(400).json({ error: 'dados_incompletos', message: 'Nome e texto são obrigatórios' });
    }

    const deptId = departamento_id !== undefined && departamento_id !== null && departamento_id !== ''
      ? String(departamento_id)
      : null;

    const { db } = getAuthDeps();
    const created = await db.quickReplies.create({
      user_id: req.user.id,
      departamento_id: deptId,
      nome: trimmedNome,
      texto: texto,
      criado_em: Date.now(),
    });

    return res.status(201).json({
      error: null,
      quickReply: {
        id: created.id,
        nome: created.nome,
        texto: created.texto,
        departamento_id: created.departamento_id,
        userId: req.user.id,
      },
    });
  } catch (err) {
    console.error('[quick-replies] Erro ao criar resposta rápida:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao criar resposta rápida' });
  }
});

// PUT /api/quick-replies/:id
router.put('/:id', authorize('quickreplies.manage'), async (req, res) => {
  try {
    const id = String(req.params.id);
    const { nome, texto, departamento_id } = req.body || {};
    const { db } = getAuthDeps();

    const qr = await db.quickReplies.getById(id);
    if (!qr) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Resposta rápida não encontrada' });
    }
    if (String(qr.user_id) !== String(req.user.id) && req.user.cargo_nivel < 3) {
      return res.status(403).json({
        error: 'sem_permissao',
        message: 'Não é permitido editar resposta rápida de outro usuário',
      });
    }

    await db.quickReplies.update(id, {
      nome: nome !== undefined && nome !== '' ? nome : qr.nome,
      texto: texto !== undefined && texto !== '' ? texto : qr.texto,
      departamento_id: departamento_id !== undefined
        ? (departamento_id === null || departamento_id === '' ? null : String(departamento_id))
        : qr.departamento_id,
    });

    return res.json({ error: null, message: 'Resposta rápida atualizada' });
  } catch (err) {
    console.error('[quick-replies] Erro ao atualizar resposta rápida:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao atualizar resposta rápida' });
  }
});

// POST /api/quick-replies/:id/generate-audio — gera e anexa áudio reutilizável via Gemini TTS
router.post('/:id/generate-audio', authorize('quickreplies.manage'), async (req, res) => {
  try {
    const id = String(req.params.id);
    const { db } = getAuthDeps();
    const qr = await db.quickReplies.getById(id);
    if (!qr) {
      return res.status(404).json({ error: 'nao_encontrado', message: 'Resposta rápida não encontrada' });
    }
    if (String(qr.user_id) !== String(req.user.id) && req.user.cargo_nivel < 3) {
      return res.status(403).json({
        error: 'sem_permissao',
        message: 'Não é permitido gerar áudio para resposta rápida de outro usuário',
      });
    }

    const savedAi = (await db.channelConfigs.get(AI_CONFIG_DOC_ID)) || {};
    const cfg = gemini.resolveEffectiveConfig(savedAi);
    if (!cfg.api_key) {
      return res.status(400).json({ error: 'chave_obrigatoria', message: 'Configure a Gemini API Key em IA Humanizada primeiro.' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = await geminiTts.generateVoiceSample({
      apiKey: cfg.api_key,
      ttsModel: cfg.tts_model,
      voice: body.voice || cfg.tts_voice,
      style: body.style || cfg.tts_style || cfg.tone,
      sampleText: body.texto || qr.texto,
      maxChars: Math.max(cfg.tts_max_chars || 450, 600),
      prefix: 'qr-tts',
      fetchImpl: fetchOverrideForTest || global.fetch,
    });

    if (qr.audio_path && qr.audio_path !== result.audio.media_path) {
      tryUnlinkQrAudio(qr.audio_path);
    }

    const updated = await db.quickReplies.update(id, {
      audio_path: result.audio.media_path,
      audio_mime: result.audio.media_mime,
      audio_duration: result.audio.audio_duration,
      audio_waveform: result.audio.audio_waveform,
      audio_voice: result.audio.voice,
    });

    return res.json({
      error: null,
      ok: true,
      quickReply: updated,
      audio: result.audio,
      transcript: result.transcript,
      latency_ms: result.latency_ms,
    });
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : 502;
    console.error('[quick-replies] Erro ao gerar áudio com Gemini:', err);
    return res.status(status).json({ error: 'erro_gemini_tts', message: err.message || 'Erro ao gerar áudio para resposta rápida' });
  }
});

// DELETE /api/quick-replies/:id/audio — remove áudio anexado à resposta rápida
router.delete('/:id/audio', authorize('quickreplies.manage'), async (req, res) => {
  try {
    const id = String(req.params.id);
    const { db } = getAuthDeps();
    const qr = await db.quickReplies.getById(id);
    if (!qr) {
      return res.status(404).json({ error: 'nao_encontrado', message: 'Resposta rápida não encontrada' });
    }
    if (String(qr.user_id) !== String(req.user.id) && req.user.cargo_nivel < 3) {
      return res.status(403).json({
        error: 'sem_permissao',
        message: 'Não é permitido alterar resposta rápida de outro usuário',
      });
    }
    if (qr.audio_path) {
      tryUnlinkQrAudio(qr.audio_path);
    }
    const updated = await db.quickReplies.update(id, {
      audio_path: null,
      audio_mime: null,
      audio_duration: null,
      audio_waveform: null,
      audio_voice: null,
    });
    return res.json({ error: null, ok: true, quickReply: updated });
  } catch (err) {
    console.error('[quick-replies] Erro ao remover áudio da resposta rápida:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao remover áudio' });
  }
});

// DELETE /api/quick-replies/:id
router.delete('/:id', authorize('quickreplies.manage'), async (req, res) => {
  try {
    const id = String(req.params.id);
    const { db } = getAuthDeps();

    const qr = await db.quickReplies.getById(id);
    if (!qr) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Resposta rápida não encontrada' });
    }
    if (String(qr.user_id) !== String(req.user.id) && req.user.cargo_nivel < 3) {
      return res.status(403).json({
        error: 'sem_permissao',
        message: 'Não é permitido excluir resposta rápida de outro usuário',
      });
    }

    if (qr.audio_path) {
      tryUnlinkQrAudio(qr.audio_path);
    }
    await db.quickReplies.remove(id);
    return res.json({ error: null, message: 'Resposta rápida excluída' });
  } catch (err) {
    console.error('[quick-replies] Erro ao excluir resposta rápida:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao excluir resposta rápida' });
  }
});

router.setFetchForTest = setFetchForTest;
module.exports = router;
