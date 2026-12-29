'use strict';

/**
 * routes/instagram.js — Gestão da integração Instagram Direct (status, config,
 * teste de conexão, desconexão) e Simulador Local de Direct (Abordagem B, restrito a admin).
 */

const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const channels = require('../channels');
const instagram = channels.instagram;

router.use(authenticate);

// GET /api/instagram/status
router.get('/status', authorize('ig.view_status'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const status = await instagram.getPublicStatus(db);
    return res.json({ error: null, ...status });
  } catch (err) {
    console.error('[instagram] Erro ao consultar status:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao consultar status do Instagram.' });
  }
});

// PUT /api/instagram/config
router.put('/config', authorize('ig.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const {
      enabled,
      ig_user_id,
      ig_username,
      access_token,
      app_secret,
      verify_token,
      public_base_url,
      token_expires_in_days,
    } = req.body || {};

    const current = await instagram.getConfig(db);
    const patch = {
      enabled: enabled !== undefined ? Boolean(enabled) : true,
    };

    if (ig_user_id !== undefined) patch.ig_user_id = String(ig_user_id || '').trim();
    if (ig_username !== undefined) patch.ig_username = String(ig_username || '').trim().replace(/^@+/, '');
    if (access_token !== undefined && String(access_token).trim() !== '') {
      patch.access_token = String(access_token).trim();
      const days = Number(token_expires_in_days) > 0 ? Number(token_expires_in_days) : 60;
      patch.token_expires_at = Date.now() + days * 24 * 60 * 60 * 1000;
    }
    if (app_secret !== undefined && String(app_secret).trim() !== '') {
      patch.app_secret = String(app_secret).trim();
    }
    if (verify_token !== undefined && String(verify_token).trim() !== '') {
      patch.verify_token = String(verify_token).trim();
    }
    if (public_base_url !== undefined) {
      const cleanUrl = String(public_base_url || '').trim().replace(/\/+$/, '');
      if (cleanUrl && !/^https:\/\//i.test(cleanUrl)) {
        return res.status(400).json({
          error: 'url_invalida',
          message: 'A URL pública do túnel precisa começar com https://',
        });
      }
      patch.public_base_url = cleanUrl;
    }

    // Se o token mudou, reinicia flag connected até testar (ou mantém se não mudou)
    if (patch.access_token && patch.access_token !== current.access_token) {
      patch.connected = false;
      patch.last_error = null;
    }

    await db.channelConfigs.set('instagram', patch);
    await db.auditLogs.log({
      user_id: req.user.id,
      action: 'IG_CONFIG_UPDATE',
      details: {
        enabled: patch.enabled,
        has_token: Boolean(patch.access_token || current.access_token),
        has_public_url: Boolean(patch.public_base_url || current.public_base_url),
      },
    });

    const status = await instagram.emitStatus(db);
    return res.json({ error: null, ...status });
  } catch (err) {
    console.error('[instagram] Erro ao salvar config:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao salvar configuração do Instagram.' });
  }
});

// POST /api/instagram/test-connection
router.post('/test-connection', authorize('ig.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const result = await instagram.testConnection({ db });
    if (!result.ok) {
      await db.channelConfigs.set('instagram', {
        connected: false,
        last_error: result.message || result.error,
      });
      await instagram.emitStatus(db);
      return res.status(400).json({ error: result.error || 'ig_auth_invalida', message: result.message });
    }

    await db.channelConfigs.set('instagram', {
      enabled: true,
      connected: true,
      ig_user_id: result.ig_user_id || '',
      ig_username: result.ig_username || '',
      last_error: null,
    });
    const status = await instagram.emitStatus(db);
    return res.json({ error: null, ok: true, ...status });
  } catch (err) {
    console.error('[instagram] Erro ao testar conexão:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao testar conexão com a Meta.' });
  }
});

// POST /api/instagram/disconnect
router.post('/disconnect', authorize('ig.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    await db.channelConfigs.set('instagram', {
      enabled: false,
      connected: false,
      access_token: '',
      token_expires_at: null,
      last_error: null,
    });
    await db.auditLogs.log({
      user_id: req.user.id,
      action: 'IG_DISCONNECT',
      details: {},
    });
    const status = await instagram.emitStatus(db);
    return res.json({ error: null, ...status });
  } catch (err) {
    console.error('[instagram] Erro ao desconectar:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao desconectar Instagram.' });
  }
});

// POST /api/instagram/simulate — Simulador Local de Instagram Direct (Abordagem B, restrito a admin)
router.post('/simulate', authorize('ig.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const {
      username: rawUsername,
      nome: rawNome,
      texto: rawTexto,
      type: rawType = 'text',
      media_path = null,
      media_name = null,
      media_mime = null,
    } = req.body || {};

    const cleanUsername = String(rawUsername || '').trim().replace(/^@+/, '').toLowerCase().replace(/[^a-z0-9._]/g, '');
    if (!cleanUsername) {
      return res.status(400).json({ error: 'dados_incompletos', message: 'Informe um @usuario válido para simular.' });
    }
    const cleanText = String(rawTexto || '').trim();
    if (!cleanText && !media_path) {
      return res.status(400).json({ error: 'dados_incompletos', message: 'Informe o texto da mensagem ou uma mídia.' });
    }

    const igUserId = `sim_${cleanUsername}`;
    const mid = `sim_msg_${uuidv4()}`;
    const io = global.__io || null;

    const result = await channels.ingest.ingestInstagramDirect({
      db,
      io,
      channels,
      igUserId,
      username: cleanUsername,
      name: rawNome ? String(rawNome).trim() : null,
      messageId: mid,
      type: rawType,
      text: cleanText,
      mediaPath: media_path,
      mediaName: media_name,
      mediaMime: media_mime,
      timestamp: Date.now(),
      simulated: true,
    });

    await db.auditLogs.log({
      user_id: req.user.id,
      action: 'IG_SIMULATE_DIRECT',
      details: { username: cleanUsername, conversation_id: result.conversation && result.conversation.id },
    });

    return res.status(201).json({
      error: null,
      simulated: true,
      contact: result.contact,
      conversation: result.conversation,
      message: result.message,
      automationResult: result.automationResult || null,
    });
  } catch (err) {
    console.error('[instagram] Erro no simulador:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao simular mensagem do Instagram Direct.' });
  }
});

module.exports = router;
