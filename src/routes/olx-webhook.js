'use strict';

/**
 * routes/olx-webhook.js — Webhook público da OLX Brasil Chat API.
 * Recebe eventos de chat da OLX com chatId, mensagem, comprador e dados do anúncio.
 */

const express = require('express');
const router = express.Router();
const { getAuthDeps } = require('../middleware/auth');
const channels = require('../channels');
const olx = channels.olx;

// GET /api/webhooks/olx — Verificação simples de disponibilidade do endpoint
router.get('/', (req, res) => {
  return res.status(200).json({ ok: true, service: 'olx-chat-webhook' });
});

// POST /api/webhooks/olx — Recebe mensagens de chat da OLX Brasil
router.post('/', async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const cfg = await olx.getConfig(db);

    // Se webhook_secret estiver configurado, exige ?token=<secret> ou header X-OLX-Webhook-Token
    if (cfg.webhook_secret) {
      const provided = String(req.query.token || req.headers['x-olx-webhook-token'] || '').trim();
      if (!provided || provided !== cfg.webhook_secret) {
        return res.status(403).json({ error: 'token_invalido', message: 'Token de validação do webhook OLX inválido.' });
      }
    }

    const body = req.body || {};
    // Suporta formato de evento único ou array de mensagens/eventos
    const events = Array.isArray(body.events)
      ? body.events
      : (Array.isArray(body) ? body : [body]);

    const io = global.__io || null;
    let processed = 0;

    for (const evt of events) {
      if (!evt || typeof evt !== 'object') continue;
      // Ignora ecos enviados pelo próprio vendedor
      const origin = String(evt.origin || evt.senderRole || evt.direction || '').toLowerCase();
      if (origin === 'seller' || origin === 'outgoing' || evt.fromSeller === true) continue;

      const chatId = evt.chatId || evt.chat_id || (evt.chat && evt.chat.id) || null;
      const text = evt.message || evt.text || (evt.content && evt.content.text) || '';
      if (!chatId || !String(text).trim()) continue;

      const messageId = evt.messageId || evt.message_id || evt.id || null;
      const userId = evt.userId || evt.buyerId || (evt.sender && evt.sender.id) || null;
      const name = evt.senderName || evt.buyerName || (evt.sender && evt.sender.name) || null;
      const adId = evt.adId || evt.listId || (evt.ad && evt.ad.id) || null;
      const adTitle = evt.adTitle || evt.adSubject || (evt.ad && (evt.ad.title || evt.ad.subject)) || null;
      const ts = evt.timestamp ? Number(evt.timestamp) : Date.now();

      await channels.ingest.ingestOlxChat({
        db,
        io,
        channels,
        chatId: String(chatId),
        userId: userId ? String(userId) : null,
        name: name ? String(name) : null,
        adId: adId ? String(adId) : null,
        adTitle: adTitle ? String(adTitle) : null,
        messageId: messageId ? String(messageId) : null,
        text: String(text),
        timestamp: ts,
        simulated: false,
      });
      processed += 1;
    }

    if (db.channelConfigs && typeof db.channelConfigs.set === 'function') {
      await db.channelConfigs.set('olx', { last_webhook_at: Date.now(), last_error: null }).catch(() => {});
    }

    return res.status(200).json({ ok: true, processed });
  } catch (err) {
    console.error('[olx-webhook] Erro POST:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao processar webhook da OLX.' });
  }
});

module.exports = router;
