'use strict';

/**
 * routes/facebook-webhook.js — Webhook público oficial do Facebook Messenger
 * (GET handshake, POST mensagens com HMAC-SHA256 e GET mídia assinada 10 min).
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const router = express.Router();
const { getAuthDeps } = require('../middleware/auth');
const { UPLOAD_DIR } = require('../middleware/upload');
const channels = require('../channels');
const facebook = channels.facebook;

let customUploadDir = null;
function setUploadDirForTest(dir) {
  customUploadDir = dir || null;
}

// GET /api/webhooks/facebook
router.get('/', async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const cfg = await facebook.getConfig(db);
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode === 'subscribe' && cfg.verify_token && token === cfg.verify_token && challenge !== undefined) {
      return res.status(200).type('text/plain').send(String(challenge));
    }
    return res.status(403).json({ error: 'verify_token_invalido', message: 'Verificação do webhook Facebook falhou.' });
  } catch (err) {
    console.error('[fb-webhook] Erro GET:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro na verificação do webhook.' });
  }
});

// GET /api/webhooks/facebook/media/:filename
router.get('/media/:filename', async (req, res) => {
  try {
    const filename = String(req.params.filename || '');
    const { exp, sig } = req.query || {};
    const { db } = getAuthDeps();
    const cfg = await facebook.getConfig(db);

    if (!facebook.isSafeFilename(filename) || !facebook.verifyMediaSignature(filename, exp, sig, cfg.app_secret)) {
      return res.status(403).json({ error: 'assinatura_invalida', message: 'Link de mídia inválido ou expirado.' });
    }

    const baseDir = path.resolve(customUploadDir || UPLOAD_DIR);
    const resolved = path.resolve(baseDir, filename);
    if (path.dirname(resolved) !== baseDir || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return res.status(404).json({ error: 'arquivo_nao_encontrado', message: 'Mídia não encontrada.' });
    }
    return res.sendFile(resolved);
  } catch (err) {
    console.error('[fb-webhook] Erro mídia assinada:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao servir mídia.' });
  }
});

// POST /api/webhooks/facebook
router.post('/', async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const cfg = await facebook.getConfig(db);

    const sigHeader = req.headers['x-hub-signature-256'];
    const rawBody = req.rawBody !== undefined ? req.rawBody : Buffer.from(JSON.stringify(req.body || {}), 'utf8');
    if (!cfg.app_secret || !facebook.verifySignature(rawBody, sigHeader, cfg.app_secret)) {
      return res.status(403).json({ error: 'assinatura_invalida', message: 'Assinatura X-Hub-Signature-256 inválida.' });
    }

    const body = req.body || {};
    if (body.object && body.object !== 'page') {
      return res.status(200).json({ ok: true, ignored: true });
    }

    const io = global.__io || null;
    const entries = Array.isArray(body.entry) ? body.entry : [];
    let processed = 0;

    for (const entry of entries) {
      const messagingList = Array.isArray(entry && entry.messaging) ? entry.messaging : [];
      for (const evt of messagingList) {
        const msgObj = evt && evt.message;
        if (!msgObj || msgObj.is_echo || msgObj.is_deleted) continue;

        const senderId = evt.sender && evt.sender.id ? String(evt.sender.id) : null;
        if (!senderId) continue;
        if (cfg.page_id && senderId === String(cfg.page_id)) continue;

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
          const attType = String((att && att.type) || '').toLowerCase();
          const attUrl = att && att.payload && att.payload.url ? String(att.payload.url) : null;
          if (attType === 'image' || attType === 'audio' || attType === 'video') {
            type = attType;
            if (attUrl) {
              const saved = await facebook.downloadIncomingMedia(attUrl, attType, {
                uploadDir: customUploadDir || UPLOAD_DIR,
              });
              if (saved) {
                mediaPath = saved.media_path;
                mediaName = saved.media_name;
                mediaMime = saved.media_mime;
              }
            }
          }
        }

        if (!text && !mediaPath && type === 'text') continue;

        const existing = db.contacts.getByFbPsid ? await db.contacts.getByFbPsid(senderId) : null;
        let profile = null;
        if (!existing || !existing.nome) {
          profile = await facebook.fetchUserProfile(senderId, { db, configOverride: cfg });
        }

        await channels.ingest.ingestFacebookMessenger({
          db,
          io,
          channels,
          psid: senderId,
          name: (profile && profile.name) || (existing && existing.nome) || null,
          avatarUrl: (profile && profile.avatar_url) || (existing && existing.avatar_url) || null,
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
      await db.channelConfigs.set('facebook', { last_webhook_at: Date.now(), last_error: null }).catch(() => {});
    }

    return res.status(200).json({ ok: true, processed });
  } catch (err) {
    console.error('[fb-webhook] Erro POST:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao processar webhook do Facebook.' });
  }
});

router.setUploadDirForTest = setUploadDirForTest;
module.exports = router;
