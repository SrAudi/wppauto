'use strict';

/**
 * routes/instagram-webhook.js — Endpoint público da Meta para Instagram Direct
 * (GET verificação, POST recebimento de DMs com HMAC-SHA256) e rota de mídia
 * assinada com TTL curto (10 min) para envio de anexos à Graph API.
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const router = express.Router();
const { getAuthDeps } = require('../middleware/auth');
const { UPLOAD_DIR } = require('../middleware/upload');
const channels = require('../channels');
const instagram = channels.instagram;

let customUploadDir = null;
function setUploadDirForTest(dir) {
  customUploadDir = dir || null;
}

// GET /api/webhooks/instagram — Handshake de verificação do Webhook da Meta
router.get('/', async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const cfg = await instagram.getConfig(db);
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode === 'subscribe' && cfg.verify_token && token === cfg.verify_token && challenge !== undefined) {
      return res.status(200).type('text/plain').send(String(challenge));
    }
    return res.status(403).json({ error: 'verify_token_invalido', message: 'Verificação do webhook falhou.' });
  } catch (err) {
    console.error('[ig-webhook] Erro na verificação GET:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro na verificação do webhook.' });
  }
});

// GET /api/webhooks/instagram/media/:filename — Entrega temporária de mídia assinada por HMAC para a Meta
router.get('/media/:filename', async (req, res) => {
  try {
    const filename = String(req.params.filename || '');
    const { exp, sig } = req.query || {};
    const { db } = getAuthDeps();
    const cfg = await instagram.getConfig(db);

    if (!instagram.isSafeFilename(filename) || !instagram.verifyMediaSignature(filename, exp, sig, cfg.app_secret)) {
      return res.status(403).json({ error: 'assinatura_invalida', message: 'Link de mídia inválido ou expirado.' });
    }

    const baseDir = path.resolve(customUploadDir || UPLOAD_DIR);
    const resolved = path.resolve(baseDir, filename);
    if (path.dirname(resolved) !== baseDir || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return res.status(404).json({ error: 'arquivo_nao_encontrado', message: 'Mídia não encontrada.' });
    }

    return res.sendFile(resolved);
  } catch (err) {
    console.error('[ig-webhook] Erro ao servir mídia assinada:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao servir mídia.' });
  }
});

// POST /api/webhooks/instagram — Recebimento de eventos Instagram Direct (somente entry[].messaging[])
router.post('/', async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const cfg = await instagram.getConfig(db);

    const sigHeader = req.headers['x-hub-signature-256'];
    const rawBody = req.rawBody !== undefined ? req.rawBody : Buffer.from(JSON.stringify(req.body || {}), 'utf8');
    if (!cfg.app_secret || !instagram.verifySignature(rawBody, sigHeader, cfg.app_secret)) {
      return res.status(403).json({ error: 'assinatura_invalida', message: 'Assinatura X-Hub-Signature-256 inválida.' });
    }

    const body = req.body || {};
    if (body.object && body.object !== 'instagram') {
      return res.status(200).json({ ok: true, ignored: true });
    }

    const io = global.__io || null;
    const entries = Array.isArray(body.entry) ? body.entry : [];
    let processed = 0;

    for (const entry of entries) {
      // Escopo estrito: apenas Direct (entry.messaging[]). Ignora entry.changes[] (comentários/menções).
      const messagingList = Array.isArray(entry && entry.messaging) ? entry.messaging : [];
      for (const evt of messagingList) {
        const msgObj = evt && evt.message;
        if (!msgObj) continue; // ignora read/delivery/postback sem mensagem
        if (msgObj.is_echo || msgObj.is_deleted) continue;

        const senderId = evt.sender && evt.sender.id ? String(evt.sender.id) : null;
        if (!senderId) continue;
        // Ignora mensagens enviadas pela própria conta conectada
        if (cfg.ig_user_id && senderId === String(cfg.ig_user_id)) continue;

        const mid = msgObj.mid ? String(msgObj.mid) : null;
        const text = typeof msgObj.text === 'string' ? msgObj.text : '';
        const attachments = Array.isArray(msgObj.attachments) ? msgObj.attachments : [];
        const ts = evt.timestamp ? Number(evt.timestamp) : Date.now();

        let type = 'text';
        let mediaPath = null;
        let mediaName = null;
        let mediaMime = null;

        if (attachments.length > 0) {
          const att = attachments[0];
          const attType = String(att && att.type || '').toLowerCase();
          const attUrl = att && att.payload && att.payload.url ? String(att.payload.url) : null;
          if (attType === 'image' || attType === 'audio' || attType === 'video') {
            type = attType;
            if (attUrl) {
              const savedMedia = await instagram.downloadIncomingMedia(attUrl, attType, {
                uploadDir: customUploadDir || UPLOAD_DIR,
              });
              if (savedMedia) {
                mediaPath = savedMedia.media_path;
                mediaName = savedMedia.media_name;
                mediaMime = savedMedia.media_mime;
              }
            }
          }
        }

        if (!text && !mediaPath && type === 'text') continue;

        // Tenta enriquecer nome/username/avatar se contato ainda não existir
        let profile = null;
        const existingContact = await db.contacts.getByIgUserId(senderId);
        if (!existingContact || !existingContact.ig_username) {
          profile = await instagram.fetchUserProfile(senderId, { db, configOverride: cfg });
        }

        await channels.ingest.ingestInstagramDirect({
          db,
          io,
          channels,
          igUserId: senderId,
          username: (profile && profile.username) || (existingContact && existingContact.ig_username) || null,
          name: (profile && profile.name) || (existingContact && existingContact.nome) || null,
          avatarUrl: (profile && profile.avatar_url) || (existingContact && existingContact.avatar_url) || null,
          messageId: mid,
          type,
          text,
          mediaPath,
          mediaName,
          mediaMime,
          timestamp: ts,
          simulated: false,
        });
        processed += 1;
      }
    }

    if (db.channelConfigs && typeof db.channelConfigs.set === 'function') {
      await db.channelConfigs.set('instagram', {
        last_webhook_at: Date.now(),
        last_error: null,
      }).catch(() => {});
    }

    return res.status(200).json({ ok: true, processed });
  } catch (err) {
    console.error('[ig-webhook] Erro ao processar evento POST:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao processar webhook do Instagram.' });
  }
});

router.setUploadDirForTest = setUploadDirForTest;
module.exports = router;
