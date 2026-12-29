'use strict';

/**
 * routes/facebook.js — Gestão do Facebook Messenger (status, config, teste,
 * desconexão) e Simulador Local (Admin).
 */

const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const channels = require('../channels');
const facebook = channels.facebook;

router.use(authenticate);

router.get('/status', authorize('fb.view_status'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const status = await facebook.getPublicStatus(db);
    return res.json({ error: null, ...status });
  } catch (err) {
    console.error('[facebook] Erro status:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao consultar status do Facebook.' });
  }
});

router.put('/config', authorize('fb.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const { enabled, page_id, page_name, page_access_token, app_secret, verify_token, public_base_url } = req.body || {};
    const current = await facebook.getConfig(db);
    const patch = { enabled: enabled !== undefined ? Boolean(enabled) : true };

    if (page_id !== undefined) patch.page_id = String(page_id || '').trim();
    if (page_name !== undefined) patch.page_name = String(page_name || '').trim();
    if (page_access_token !== undefined && String(page_access_token).trim() !== '') {
      patch.page_access_token = String(page_access_token).trim();
      if (patch.page_access_token !== current.page_access_token) {
        patch.connected = false;
        patch.last_error = null;
      }
    }
    if (app_secret !== undefined && String(app_secret).trim() !== '') patch.app_secret = String(app_secret).trim();
    if (verify_token !== undefined && String(verify_token).trim() !== '') patch.verify_token = String(verify_token).trim();
    if (public_base_url !== undefined) {
      const cleanUrl = String(public_base_url || '').trim().replace(/\/+$/, '');
      if (cleanUrl && !/^https:\/\//i.test(cleanUrl)) {
        return res.status(400).json({ error: 'url_invalida', message: 'A URL pública precisa começar com https://' });
      }
      patch.public_base_url = cleanUrl;
    }

    await db.channelConfigs.set('facebook', patch);
    await db.auditLogs.log({ user_id: req.user.id, action: 'FB_CONFIG_UPDATE', details: { enabled: patch.enabled } });
    const status = await facebook.emitStatus(db);
    return res.json({ error: null, ...status });
  } catch (err) {
    console.error('[facebook] Erro config:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao salvar configuração do Facebook.' });
  }
});

router.post('/test-connection', authorize('fb.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const result = await facebook.testConnection({ db });
    if (!result.ok) {
      await db.channelConfigs.set('facebook', { connected: false, last_error: result.message || result.error });
      await facebook.emitStatus(db);
      return res.status(400).json({ error: result.error || 'fb_auth_invalida', message: result.message });
    }
    await db.channelConfigs.set('facebook', {
      enabled: true,
      connected: true,
      page_id: result.page_id || '',
      page_name: result.page_name || '',
      last_error: null,
    });
    const status = await facebook.emitStatus(db);
    return res.json({ error: null, ok: true, ...status });
  } catch (err) {
    console.error('[facebook] Erro testar conexão:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao testar conexão com o Facebook.' });
  }
});

router.post('/disconnect', authorize('fb.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    await db.channelConfigs.set('facebook', { enabled: false, connected: false, page_access_token: '', last_error: null });
    await db.auditLogs.log({ user_id: req.user.id, action: 'FB_DISCONNECT', details: {} });
    const status = await facebook.emitStatus(db);
    return res.json({ error: null, ...status });
  } catch (err) {
    console.error('[facebook] Erro desconectar:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao desconectar Facebook.' });
  }
});

router.post('/simulate', authorize('fb.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const { nome: rawNome, texto: rawTexto, psid: rawPsid } = req.body || {};
    const cleanNome = String(rawNome || '').trim();
    const cleanText = String(rawTexto || '').trim();
    if (!cleanNome || !cleanText) {
      return res.status(400).json({ error: 'dados_incompletos', message: 'Informe nome do cliente e texto da mensagem.' });
    }
    const slug = cleanNome.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20) || 'cliente';
    const psid = rawPsid ? `sim_fb_${String(rawPsid).replace(/^sim_fb_/, '')}` : `sim_fb_${slug}`;
    const mid = `sim_fb_msg_${uuidv4()}`;

    const result = await channels.ingest.ingestFacebookMessenger({
      db,
      io: global.__io || null,
      channels,
      psid,
      name: cleanNome,
      messageId: mid,
      type: 'text',
      text: cleanText,
      timestamp: Date.now(),
      simulated: true,
    });

    await db.auditLogs.log({
      user_id: req.user.id,
      action: 'FB_SIMULATE_MESSAGE',
      details: { nome: cleanNome, conversation_id: result.conversation && result.conversation.id },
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
    console.error('[facebook] Erro simulador:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao simular mensagem do Facebook Messenger.' });
  }
});

module.exports = router;
