'use strict';

/**
 * routes/olx.js — Gestão do OLX Brasil Chat (status, config OAuth, registro de
 * webhook, desconexão) e Simulador Local (Admin).
 */

const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const channels = require('../channels');
const olx = channels.olx;

router.use(authenticate);

router.get('/status', authorize('olx.view_status'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const status = await olx.getPublicStatus(db);
    return res.json({ error: null, ...status });
  } catch (err) {
    console.error('[olx] Erro status:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao consultar status da OLX.' });
  }
});

router.put('/config', authorize('olx.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const { enabled, client_id, access_token, webhook_secret, public_base_url } = req.body || {};
    const patch = { enabled: enabled !== undefined ? Boolean(enabled) : true };

    if (client_id !== undefined) patch.client_id = String(client_id || '').trim();
    if (access_token !== undefined && String(access_token).trim() !== '') {
      patch.access_token = String(access_token).trim();
    }
    if (webhook_secret !== undefined && String(webhook_secret).trim() !== '') {
      patch.webhook_secret = String(webhook_secret).trim();
    }
    if (public_base_url !== undefined) {
      const cleanUrl = String(public_base_url || '').trim().replace(/\/+$/, '');
      if (cleanUrl && !/^https:\/\//i.test(cleanUrl)) {
        return res.status(400).json({ error: 'url_invalida', message: 'A URL pública precisa começar com https://' });
      }
      patch.public_base_url = cleanUrl;
    }

    await db.channelConfigs.set('olx', patch);
    await db.auditLogs.log({ user_id: req.user.id, action: 'OLX_CONFIG_UPDATE', details: { enabled: patch.enabled } });
    const status = await olx.emitStatus(db);
    return res.json({ error: null, ...status });
  } catch (err) {
    console.error('[olx] Erro config:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao salvar configuração da OLX.' });
  }
});

router.post('/register-webhook', authorize('olx.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const result = await olx.registerWebhook({ db });
    if (!result.ok) {
      await db.channelConfigs.set('olx', { webhook_registered: false, last_error: result.message || result.error });
      await olx.emitStatus(db);
      return res.status(400).json({ error: result.error || 'olx_webhook_error', message: result.message });
    }
    await db.channelConfigs.set('olx', { enabled: true, webhook_registered: true, last_error: null });
    const status = await olx.emitStatus(db);
    const safeWebhook = result.webhook
      ? String(result.webhook).replace(/([?&]token=)[^&]+/i, '$1***')
      : null;
    return res.json({ error: null, ok: true, webhook: safeWebhook, ...status });
  } catch (err) {
    console.error('[olx] Erro registrar webhook:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao registrar webhook na OLX.' });
  }
});

router.post('/disconnect', authorize('olx.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    await db.channelConfigs.set('olx', { enabled: false, webhook_registered: false, access_token: '', last_error: null });
    await db.auditLogs.log({ user_id: req.user.id, action: 'OLX_DISCONNECT', details: {} });
    const status = await olx.emitStatus(db);
    return res.json({ error: null, ...status });
  } catch (err) {
    console.error('[olx] Erro desconectar:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao desconectar OLX.' });
  }
});

router.post('/simulate', authorize('olx.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const { nome: rawNome, anuncio: rawAnuncio, texto: rawTexto, chatId: rawChatId } = req.body || {};
    const cleanNome = String(rawNome || '').trim();
    const cleanText = String(rawTexto || '').trim();
    const cleanAnuncio = String(rawAnuncio || '').trim() || 'Anúncio OLX';
    if (!cleanNome || !cleanText) {
      return res.status(400).json({ error: 'dados_incompletos', message: 'Informe nome do comprador e mensagem.' });
    }
    const slug = cleanNome.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20) || 'comprador';
    const chatId = rawChatId ? `sim_olx_${String(rawChatId).replace(/^sim_olx_/, '')}` : `sim_olx_${slug}`;
    const mid = `sim_olx_msg_${uuidv4()}`;

    const result = await channels.ingest.ingestOlxChat({
      db,
      io: global.__io || null,
      channels,
      chatId,
      userId: chatId,
      name: cleanNome,
      adId: `sim_ad_${slug}`,
      adTitle: cleanAnuncio,
      messageId: mid,
      text: cleanText,
      timestamp: Date.now(),
      simulated: true,
    });

    await db.auditLogs.log({
      user_id: req.user.id,
      action: 'OLX_SIMULATE_CHAT',
      details: { nome: cleanNome, anuncio: cleanAnuncio, conversation_id: result.conversation && result.conversation.id },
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
    console.error('[olx] Erro simulador:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao simular mensagem da OLX.' });
  }
});

module.exports = router;
