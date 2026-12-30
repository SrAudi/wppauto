'use strict';

/**
 * routes/messages.js — Listagem e envio de mensagens (texto, imagens, vídeos, documentos e áudios PTT).
 */

const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const { UPLOAD_DIR } = require('../middleware/upload');
const wa = require('../wa');
const channels = require('../channels');
const {
  getCandidateJids,
  sendWithLidFallback,
  registerPendingAutoSend,
  removePendingAutoSend,
  registerAutoWaMessageId,
} = require('../utils/wa-send');
const { emitToAuthorizedSockets } = require('../sockets');
const aiAutoReply = require('../services/ai-auto-reply');
const presence = require('../utils/presence');

router.use(authenticate);

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const VIDEO_EXTS = new Set(['.mp4']);
const AUDIO_EXTS = new Set(['.mp3', '.ogg', '.m4a', '.wav', '.webm']);

const AUDIO_MIME_BY_EXT = {
  '.ogg': 'audio/ogg; codecs=opus',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm; codecs=opus',
};

const DOC_MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.zip': 'application/zip',
};

function sameId(a, b) {
  return a != null && b != null && String(a) === String(b);
}

function inferMessageType(requestedType, mediaPath) {
  if (!mediaPath) return requestedType || 'text';
  const ext = path.extname(String(mediaPath).split('?')[0]).toLowerCase();
  if (requestedType && requestedType !== 'document' && requestedType !== 'text') {
    return requestedType;
  }
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  return 'document';
}

function normalizeWaveform(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const cleaned = raw
    .slice(0, 64)
    .map((v) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return 0;
      return Math.max(0, Math.min(100, Math.round(n)));
    });
  return cleaned.length > 0 ? cleaned : null;
}

function resampleWaveform64(arr) {
  if (!arr || arr.length === 0) return null;
  const out = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) {
    const idx = Math.min(arr.length - 1, Math.floor((i * arr.length) / 64));
    out[i] = arr[idx];
  }
  return out;
}

// GET /api/messages?conversationId=X
router.get('/', authorize('messages.view'), async (req, res) => {
  try {
    const conversationId = req.query.conversationId !== undefined && req.query.conversationId !== null
      ? String(req.query.conversationId).trim()
      : '';
    if (!conversationId) {
      return res.status(400).json({ error: 'dados_incompletos', message: 'conversationId é obrigatório' });
    }

    const { db } = getAuthDeps();
    const c = await db.conversations.getById(conversationId);
    if (!c) return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });

    const podeVer = req.user.cargo_nivel >= 3 ||
      Boolean(c.is_group) ||
      (req.user.cargo_nivel >= 2 && sameId(c.departamento_id, req.user.departamento_id)) ||
      sameId(c.assigned_user_id, req.user.id) ||
      (req.user.cargo_nivel === 1 && sameId(c.departamento_id, req.user.departamento_id) && (c.status === 'pendente' || c.status === 'em_triagem' || c.status === 'aguardando_resposta'));
    if (!podeVer) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Sem acesso a esta conversa' });
    }

    const rows = await db.messages.listByConversationWithUsers(conversationId);
    return res.json({ error: null, messages: rows });
  } catch (err) {
    console.error('[messages] Erro ao listar mensagens:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar mensagens' });
  }
});

// POST /api/messages
router.post('/', authorize('messages.send'), async (req, res) => {
  try {
    const {
      conversationId: rawConversationId,
      content: rawContent,
      type: rawType = 'text',
      media_path,
      media_name,
      media_mime,
      ptt,
      audio_duration,
      audio_waveform,
    } = req.body || {};

    const conversationId = rawConversationId !== undefined && rawConversationId !== null
      ? String(rawConversationId).trim()
      : '';
    const content = rawContent !== undefined && rawContent !== null ? String(rawContent) : '';
    const rawMediaPath = media_path ? String(media_path).trim() : '';
    const hasMedia = Boolean(rawMediaPath);
    if (hasMedia && !/^(\/api\/uploads\/|https?:\/\/)/i.test(rawMediaPath)) {
      return res.status(400).json({ error: 'anexo_invalido', message: 'Caminho de anexo inválido.' });
    }

    if (!conversationId || (!content.trim() && !hasMedia)) {
      return res.status(400).json({ error: 'dados_incompletos', message: 'conversationId e content (ou anexo) são obrigatórios' });
    }

    const { db } = getAuthDeps();
    const c = await db.conversations.getById(conversationId);
    if (!c) return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });

    const podeEnviar =
      req.user.cargo_nivel >= 3 ||
      Boolean(c.is_group) ||
      (req.user.cargo_nivel >= 2 && sameId(c.departamento_id, req.user.departamento_id)) ||
      sameId(c.assigned_user_id, req.user.id) ||
      (req.user.cargo_nivel === 1 && sameId(c.departamento_id, req.user.departamento_id) && Boolean(c.ai_auto_reply && c.ai_auto_reply_manual));
    if (!podeEnviar) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Não é permitido enviar nesta conversa' });
    }

    const resolvedType = inferMessageType(rawType, hasMedia ? media_path : null);
    const normalizedWaveform = normalizeWaveform(audio_waveform);
    const parsedDuration = audio_duration !== undefined && audio_duration !== null && Number.isFinite(Number(audio_duration)) && Number(audio_duration) > 0
      ? Math.round(Number(audio_duration))
      : null;
    const isPtt = resolvedType === 'audio' && Boolean(ptt);
    const resolvedMediaName = media_name ? String(media_name) : null;
    const resolvedMediaMime = media_mime ? String(media_mime) : null;

    const contato = await db.contacts.getById(c.contact_id);
    const channel = channels.normalizeChannel(c.channel || (contato && contato.channel));

    if (channel === 'instagram') {
      if (hasMedia && !['image', 'audio', 'video'].includes(resolvedType)) {
        return res.status(400).json({
          error: 'ig_media_unsupported',
          message: 'O Instagram Direct aceita envio apenas de imagem, áudio e vídeo.',
        });
      }
      if (!channels.instagram.isSimulatedContact(contato)) {
        const win = channels.instagram.getWindowStatus(c.last_customer_message_at);
        if (win === 'expired') {
          return res.status(400).json({
            error: 'ig_window_expired',
            message: 'Janela de atendimento do Instagram expirada (> 7 dias desde a última mensagem do cliente).',
          });
        }
      }
    } else if (channel === 'facebook') {
      if (!channels.facebook.isSimulatedContact(contato)) {
        const win = channels.facebook.getWindowStatus(c.last_customer_message_at);
        if (win === 'expired') {
          return res.status(400).json({
            error: 'fb_window_expired',
            message: 'Janela de atendimento do Facebook Messenger expirada (> 7 dias desde a última mensagem do cliente).',
          });
        }
      }
    } else if (channel === 'olx') {
      if (hasMedia && !channels.olx.isSimulatedContact(contato, c)) {
        return res.status(400).json({
          error: 'olx_media_unsupported',
          message: 'A API oficial de chat da OLX aceita apenas respostas em texto.',
        });
      }
    }

    // Persiste ANTES de enviar (garante sobrevivência)
    const created = await db.messages.create({
      channel,
      conversation_id: conversationId,
      direction: 'outgoing',
      user_id: req.user.id,
      content,
      type: resolvedType,
      media_path: hasMedia ? String(media_path) : null,
      media_name: resolvedMediaName,
      media_mime: resolvedMediaMime,
      ptt: isPtt,
      audio_duration: parsedDuration,
      audio_waveform: normalizedWaveform,
      status: 'enviado',
      criado_em: Date.now(),
    });

    if (channel !== 'whatsapp') {
      const adapter = channels.getAdapter(channel);
      const sendRes = await adapter.sendOutgoing({
        contato,
        conversation: c,
        type: resolvedType,
        content,
        mediaPath: hasMedia ? String(media_path) : null,
        mediaName: resolvedMediaName,
        mediaMime: resolvedMediaMime,
        db,
      });
      if (sendRes && sendRes.ok) {
        await db.messages.update(created.id, {
          ig_message_id: sendRes.igMessageId || null,
          fb_message_id: sendRes.fbMessageId || null,
          olx_message_id: sendRes.olxMessageId || null,
          external_message_id: sendRes.externalMessageId || sendRes.igMessageId || sendRes.fbMessageId || sendRes.olxMessageId || null,
          status: 'entregue',
        });
      } else {
        console.error(`[messages] Erro ao enviar via ${channel}:`, sendRes && (sendRes.message || sendRes.error));
        await db.messages.update(created.id, { status: 'erro' });
      }
    } else {
      // Converte contato para JID do WhatsApp (com fallback automático @s.whatsapp.net -> @lid)
      const candidateJids = getCandidateJids(contato);

      const sendToJid = async (toJid) => {
        if (hasMedia) {
          const rawName = String(media_path).split('?')[0].split('/').pop() || '';
          let filename = rawName;
          try {
            filename = decodeURIComponent(rawName);
          } catch (e) { /* mantém nome original */ }
          const resolvedUploadDir = path.resolve(UPLOAD_DIR);
          const safeName = path.basename(filename);
          const filePath = path.resolve(resolvedUploadDir, safeName);
          if (safeName && path.dirname(filePath) === resolvedUploadDir && fs.existsSync(filePath)) {
            const buf = fs.readFileSync(filePath);
            const ext = path.extname(filePath).toLowerCase();
            const caption = content.trim() || undefined;

            if (IMAGE_EXTS.has(ext) || resolvedType === 'image') {
              return await wa.sendRaw(toJid, caption ? { image: buf, caption } : { image: buf });
            }
            if (VIDEO_EXTS.has(ext) || resolvedType === 'video') {
              return await wa.sendRaw(toJid, caption ? { video: buf, caption } : { video: buf });
            }
            if (AUDIO_EXTS.has(ext) || resolvedType === 'audio') {
              const audioPayload = {
                audio: buf,
                mimetype: AUDIO_MIME_BY_EXT[ext] || resolvedMediaMime || 'audio/ogg; codecs=opus',
                ptt: isPtt,
              };
              if (parsedDuration) audioPayload.seconds = parsedDuration;
              if (isPtt && normalizedWaveform) {
                audioPayload.waveform = resampleWaveform64(normalizedWaveform);
              }
              return await wa.sendRaw(toJid, audioPayload);
            }
            const docFileName = resolvedMediaName || caption || safeName;
            const docPayload = {
              document: buf,
              fileName: docFileName,
              mimetype: DOC_MIME_BY_EXT[ext] || resolvedMediaMime || 'application/octet-stream',
            };
            if (caption && caption !== docFileName) docPayload.caption = caption;
            return await wa.sendRaw(toJid, docPayload);
          }
          return await wa.sendMessage(toJid, content || resolvedMediaName || '');
        }
        return await wa.sendMessage(toJid, content);
      };

      if (candidateJids.length > 0 && wa.isConnected()) {
        presence.stopPresence(conversationId).catch(() => {});
        const pendingToken = registerPendingAutoSend(contato, content, resolvedType);
        const sendRes = await sendWithLidFallback({ contato, sendFn: sendToJid, db });
        if (sendRes.ok) {
          if (sendRes.waMessageId) {
            registerAutoWaMessageId(sendRes.waMessageId);
            removePendingAutoSend(pendingToken);
            await db.messages.update(created.id, { wa_message_id: sendRes.waMessageId, status: 'entregue' });
          } else {
            removePendingAutoSend(pendingToken);
            await db.messages.update(created.id, { status: 'entregue' });
          }
        } else {
          removePendingAutoSend(pendingToken);
          console.error(`[messages] Erro ao enviar via WhatsApp (${candidateJids.join(' / ')}):`, sendRes.error ? sendRes.error.message : 'erro_desconhecido');
          await db.messages.update(created.id, { status: 'erro' });
        }
      } else {
        await db.messages.update(created.id, { status: 'erro' });
      }
    }

    // Cancela resposta automática pendente da IA se o atendente respondeu manualmente
    aiAutoReply.cancelAutoReply(conversationId, global.__io || null);

    // Se o modo Automático manual (absoluto) estiver ativo, o envio de uma mensagem avulsa
    // não desliga o modo automático nem vincula atendente humano (para assumir, use "Assumir" ou desligue o botão).
    const keepManualAuto = Boolean(!c.is_group && c.ai_auto_reply && c.ai_auto_reply_manual);
    const nowReply = Date.now();
    let pausedBotNow;
    let movedToHumanStatus;
    let nextAssignedUserId;
    let nextStatus;
    let nextAssignedUserNome = null;

    if (keepManualAuto) {
      aiAutoReply.cancelInactivityFarewell(conversationId);
      pausedBotNow = false;
      movedToHumanStatus = false;
      nextAssignedUserId = null;
      nextStatus = 'em_triagem';
      await db.conversations.update(conversationId, {
        ultimo_atendimento_em: nowReply,
        ai_auto_reply: true,
        ai_auto_reply_manual: true,
        ai_auto_reply_last_activity_at: nowReply,
        bot_paused: true,
        triage_state: null,
        unread_count: 0,
        assigned_user_id: null,
        status: 'em_triagem',
      });
    } else {
      aiAutoReply.cancelInactivityFarewell(conversationId);
      pausedBotNow = !c.bot_paused || Boolean(c.triage_state) || Boolean(c.ai_auto_reply);
      const hadAssignedAgent = c.assigned_user_id != null && String(c.assigned_user_id).trim() !== '';
      const assignedNow = !c.is_group && !hadAssignedAgent;
      nextAssignedUserId = c.is_group ? (c.assigned_user_id ?? null) : (hadAssignedAgent ? c.assigned_user_id : req.user.id);
      const reopenedByReply = !c.is_group && c.status === 'resolvida';
      movedToHumanStatus = !c.is_group && (reopenedByReply || assignedNow || c.status === 'em_triagem' || c.status === 'pendente' || c.status === 'aguardando_resposta');
      nextStatus = movedToHumanStatus ? 'em_atendimento' : (c.status || 'pendente');

      if (nextAssignedUserId != null) {
        if (String(nextAssignedUserId) === String(req.user.id)) {
          nextAssignedUserNome = req.user.nome || null;
        } else if (db.users && typeof db.users.getById === 'function') {
          try {
            const uDoc = await db.users.getById(nextAssignedUserId);
            nextAssignedUserNome = uDoc ? (uDoc.nome || null) : null;
          } catch (e) { /* ignora */ }
        }
      }

      await db.conversations.update(conversationId, {
        ultimo_atendimento_em: nowReply,
        bot_paused: true,
        ai_auto_reply: false,
        ai_auto_reply_manual: false,
        ai_auto_reply_activated_at: null,
        ai_auto_reply_last_activity_at: null,
        triage_state: null,
        unread_count: 0,
        ...(!c.is_group ? { assigned_user_id: nextAssignedUserId } : {}),
        ...(movedToHumanStatus ? { status: 'em_atendimento' } : {}),
        ...(reopenedByReply ? { fechado_em: null } : {}),
      });
    }

    const mensagem = await db.messages.getByIdWithUser(created.id);
    if (global.__io) {
      const sentPayload = {
        ...mensagem,
        conversationId,
      };
      const directSent = emitToAuthorizedSockets(global.__io, { ...c, assigned_user_id: nextAssignedUserId, status: nextStatus }, 'message:sent', sentPayload);
      if (directSent < 0) {
        global.__io.to(conversationId).emit('message:sent', sentPayload);
      }
      if (pausedBotNow || movedToHumanStatus) {
        const updatedPayload = {
          conversationId,
          departamento_id: c.departamento_id || null,
          assigned_user_id: nextAssignedUserId,
          assigned_user_nome: nextAssignedUserNome,
          status: nextStatus,
          bot_paused: true,
          ai_auto_reply: keepManualAuto,
          ai_auto_reply_manual: keepManualAuto,
          triage_source: keepManualAuto ? 'ia' : null,
          triage_active: false,
        };
        global.__io.emit('conversation:updated', updatedPayload);
      }
    }
    return res.status(201).json({
      error: null,
      message: mensagem,
      conversation: {
        id: conversationId,
        status: nextStatus,
        assigned_user_id: nextAssignedUserId,
        assigned_user_nome: nextAssignedUserNome,
        bot_paused: true,
        ai_auto_reply: keepManualAuto,
        ai_auto_reply_manual: keepManualAuto,
      },
    });
  } catch (err) {
    console.error('[messages] Erro ao enviar mensagem:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao enviar mensagem' });
  }
});

module.exports = router;
