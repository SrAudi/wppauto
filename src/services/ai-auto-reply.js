'use strict';

/**
 * services/ai-auto-reply.js — Resposta automática com Preview em tempo real e cancelamento.
 *
 * Fluxo quando ai_auto_reply === true na conversa:
 *  1. Debounce curto (1.2s) para agrupar mensagens picadas do cliente.
 *  2. Emite `ai:auto_preview` (status: 'generating') -> chat mostra animação "Gemini preparando resposta...".
 *  3. Gera resposta com Gemini Flash.
 *  4. Se `send_delay_seconds > 0`, emite `ai:auto_preview` (status: 'scheduled', text, routing, sendAt, delaySeconds)
 *     e aguarda o delay anti-SPAM — permitindo ao atendente clicar em "Cancelar envio" ou "Enviar agora".
 *  5. Sem precisar de aprovação, ao terminar o delay, envia automaticamente ao cliente (se ninguém respondeu antes),
 *     aplica roteamento/transbordo e emite `ai:auto_preview` (status: 'sent').
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const gemini = require('./gemini-copilot');
const geminiTts = require('./gemini-tts');
const audioEncoder = require('../utils/audio-encoder');
const {
  sendAutomationText,
  sendWithLidFallback,
  registerPendingAutoSend,
  removePendingAutoSend,
  registerAutoWaMessageId,
} = require('../utils/wa-send');
const { normalizeGlobalDelayMax, rollRandomDelay } = require('../utils/anti-ban-delay');
const { emitToAuthorizedSockets } = require('../sockets');
const presence = require('../utils/presence');

const CONFIG_DOC_ID = 'gemini_copilot';
const DEFAULT_DEBOUNCE_MS = 1200;
const DEFAULT_INACTIVITY_SWEEP_MS = 60000;
const QUOTA_BACKOFF_MS = 5 * 60 * 1000;

// conversationId -> { previewId, stage: 'debounce'|'generating'|'scheduled', timer, io, conv, cancelled, payload, executeSend }
const activeJobs = new Map();
// conversationId -> { timer, cancelled, snapshotActivityAt }
const farewellJobs = new Map();
let inactivityInterval = null;
let inactivitySweepRunning = false;
let inactivityBackoffUntil = 0;

function emitPreview(io, conversationId, data, convObj = null) {
  if (!io || !conversationId) return;
  const convId = String(conversationId);
  const payload = { conversationId: convId, ...data };
  try {
    if (convObj) {
      const sent = emitToAuthorizedSockets(io, convObj, 'ai:auto_preview', payload);
      if (sent >= 0) return;
    }
    if (typeof io.emit === 'function') {
      io.emit('ai:auto_preview', payload);
    } else if (typeof io.to === 'function') {
      io.to(convId).emit('ai:auto_preview', payload);
    }
  } catch (e) { /* ignora erro de socket */ }
}

function cleanupJobIfCurrent(convId, job) {
  if (job && activeJobs.get(convId) === job) {
    activeJobs.delete(convId);
  }
}

function getPendingPreview(conversationId) {
  if (!conversationId) return null;
  const job = activeJobs.get(String(conversationId));
  if (!job || job.cancelled || !job.payload) return null;
  return { ...job.payload };
}

function cancelAutoReply(conversationId, ioOverride = null) {
  if (!conversationId) return false;
  const key = String(conversationId);
  const job = activeJobs.get(key);
  if (!job) return false;
  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }
  job.cancelled = true;
  activeJobs.delete(key);
  presence.stopPresence(key).catch(() => {});
  const io = ioOverride || job.io;
  emitPreview(io, key, {
    previewId: job.previewId,
    status: 'cancelled',
  }, job.conv || null);
  return true;
}

function cancelInactivityFarewell(conversationId) {
  if (!conversationId) return false;
  const key = String(conversationId);
  const job = farewellJobs.get(key);
  if (!job) return false;
  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }
  job.cancelled = true;
  farewellJobs.delete(key);
  presence.stopPresence(key).catch(() => {});
  return true;
}

function clearAllPending() {
  for (const job of activeJobs.values()) {
    if (job.timer) clearTimeout(job.timer);
    job.cancelled = true;
  }
  activeJobs.clear();
  for (const job of farewellJobs.values()) {
    if (job.timer) clearTimeout(job.timer);
    job.cancelled = true;
  }
  farewellJobs.clear();
  presence.clearAll();
}

function resolveLastAutoActivityAt(conv) {
  if (!conv) return 0;
  const primary = Math.max(
    Number(conv.ai_auto_reply_last_activity_at || 0),
    Number(conv.ai_auto_reply_activated_at || 0),
    Number(conv.last_customer_message_at || 0)
  );
  if (primary > 0) return primary;
  return Number(conv.ultimo_atendimento_em || 0);
}

function formatContactNameForFarewell(contact, conv) {
  const raw = (contact && contact.nome) || (conv && conv.contato_nome) || '';
  const trimmed = String(raw).trim();
  if (!trimmed || /^[\d\s+\-().]+$/.test(trimmed)) return 'cliente';
  return trimmed;
}

function interpolateFarewellMessage(template, { contact = null, conv = null, departmentName = 'Atendimento', minutes = 5 } = {}) {
  const fallback = gemini.DEFAULT_CONFIG.auto_reply_farewell_message;
  const raw = template !== undefined && template !== null ? String(template).trim() : '';
  const src = raw || fallback;
  if (!src) return '';
  const nome = formatContactNameForFarewell(contact, conv);
  const depto = String(departmentName || 'Atendimento').trim() || 'Atendimento';
  const mins = Math.max(1, Math.floor(Number(minutes) || 5));
  return src
    .replace(/\{\{\s*nome\s*\}\}/gi, nome)
    .replace(/\{\{\s*departamento\s*\}\}/gi, depto)
    .replace(/\{\{\s*minutos\s*\}\}/gi, String(mins));
}

async function sendAiChannelAudio({
  convId,
  conv,
  contact,
  audio,
  transcript = '',
  automationId = 'ai_copilot_auto',
  db,
  wa,
  io,
  uploadsDir = audioEncoder.DEFAULT_UPLOADS_DIR,
}) {
  const channel = String((conv && conv.channel) || 'whatsapp').toLowerCase();
  if (channel !== 'whatsapp' || !wa || !audio || !audio.media_path) {
    return { ok: false, reason: 'audio_channel_unsupported' };
  }

  const rawName = String(audio.media_path).split('?')[0].split('/').pop() || '';
  const safeName = path.basename(rawName);
  const resolvedDir = path.resolve(uploadsDir);
  const filePath = path.resolve(resolvedDir, safeName);
  if (!safeName || path.dirname(filePath) !== resolvedDir || !fs.existsSync(filePath)) {
    return { ok: false, reason: 'audio_file_missing' };
  }

  const buf = fs.readFileSync(filePath);
  const waveformArr = Array.isArray(audio.audio_waveform) && audio.audio_waveform.length
    ? audio.audio_waveform.slice(0, 64).map((v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0))))
    : null;
  const durationSec = Number.isFinite(Number(audio.audio_duration)) && Number(audio.audio_duration) > 0
    ? Math.round(Number(audio.audio_duration))
    : 1;
  const mime = audio.media_mime || 'audio/ogg; codecs=opus';
  const now = Date.now();

  const created = await db.messages.create({
    channel: 'whatsapp',
    conversation_id: convId,
    direction: 'outgoing',
    user_id: null,
    content: String(transcript || ''),
    type: 'audio',
    media_path: audio.media_path,
    media_name: audio.media_name || safeName,
    media_mime: mime,
    ptt: true,
    audio_duration: durationSec,
    audio_waveform: waveformArr,
    is_automation: true,
    automation_id: automationId,
    status: 'enviado',
    criado_em: now,
  });

  const targetContact = contact || { id: conv.contact_id, wa_id: conv.wa_id, wa_jid: conv.wa_jid, telefone: conv.telefone };
  if (typeof wa.isConnected === 'function' && wa.isConnected() && typeof wa.sendRaw === 'function') {
    const pendingToken = registerPendingAutoSend(targetContact, '', 'audio');
    const audioPayload = {
      audio: buf,
      mimetype: mime,
      ptt: true,
      seconds: durationSec,
    };
    if (waveformArr) {
      const wf64 = new Uint8Array(64);
      for (let i = 0; i < 64; i += 1) {
        const idx = Math.min(waveformArr.length - 1, Math.floor((i * waveformArr.length) / 64));
        wf64[i] = waveformArr[idx];
      }
      audioPayload.waveform = wf64;
    }
    const sendRes = await sendWithLidFallback({
      contato: targetContact,
      sendFn: (jid) => wa.sendRaw(jid, audioPayload),
      db,
    });
    if (sendRes.ok) {
      if (sendRes.waMessageId) {
        registerAutoWaMessageId(sendRes.waMessageId);
        removePendingAutoSend(pendingToken);
      }
      await db.messages.update(created.id, sendRes.waMessageId
        ? { wa_message_id: sendRes.waMessageId, status: 'entregue' }
        : { status: 'entregue' });
    } else {
      removePendingAutoSend(pendingToken);
      await db.messages.update(created.id, { status: 'erro' });
    }
  } else {
    await db.messages.update(created.id, { status: 'erro' });
  }

  await db.conversations.update(convId, { ultimo_atendimento_em: now });
  const saved = (await db.messages.getById(created.id)) || created;
  if (io) {
    const sentPayload = { ...saved, conversationId: convId, message: saved };
    const direct = emitToAuthorizedSockets(io, conv, 'message:sent', sentPayload);
    if (direct < 0 && typeof io.to === 'function') {
      io.to(convId).emit('message:sent', sentPayload);
    }
  }
  return { ok: true, message: saved };
}

async function sendAiChannelText({ convId, conv, contact, text, automationId, db, wa, channels, io }) {
  const channel = String((conv && conv.channel) || 'whatsapp').toLowerCase();
  if (channel === 'whatsapp') {
    if (!wa) return { ok: false, reason: 'missing_wa' };
    await sendAutomationText({
      conversationId: convId,
      contato: contact || { id: conv.contact_id, wa_id: conv.wa_id, wa_jid: conv.wa_jid, telefone: conv.telefone },
      text,
      automationId,
      db,
      wa,
      io,
      conversation: conv,
    });
    return { ok: true };
  }
  if (channels && typeof channels.getAdapter === 'function') {
    const adapter = channels.getAdapter(channel);
    if (!adapter || typeof adapter.sendText !== 'function') {
      return { ok: false, reason: 'unsupported_channel' };
    }
    const sendRes = await adapter.sendText({ conversation: conv, contato: contact, text, db });
    const sendOk = Boolean(sendRes && sendRes.ok !== false);
    const now = Date.now();
    const saved = await db.messages.create({
      channel,
      conversation_id: convId,
      direction: 'outgoing',
      user_id: null,
      content: text,
      type: 'text',
      status: sendOk ? 'entregue' : 'erro',
      is_automation: true,
      automation_id: automationId,
      external_message_id: sendRes && sendRes.externalMessageId ? sendRes.externalMessageId : null,
      criado_em: now,
    });
    if (io) {
      const sentPayload = { ...saved, conversationId: convId, message: saved };
      const direct = emitToAuthorizedSockets(io, conv, 'message:sent', sentPayload);
      if (direct < 0 && typeof io.to === 'function') {
        io.to(convId).emit('message:sent', sentPayload);
      }
    }
    return { ok: true };
  }
  return { ok: false, reason: 'unsupported_channel' };
}

async function sendNow(conversationId) {
  if (!conversationId) return { sent: false, reason: 'no_conversation' };
  const key = String(conversationId);
  const job = activeJobs.get(key);
  if (!job || job.cancelled || job.stage !== 'scheduled' || typeof job.executeSend !== 'function') {
    return { sent: false, reason: 'no_scheduled_preview' };
  }
  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }
  return job.executeSend();
}

async function markAwaitingHumanResponse({
  convId,
  conv,
  db,
  io,
  isManualAbsolute = false,
  alertType = 'ai_error',
  alertMessage = 'A IA não conseguiu responder automaticamente.',
  briefingPatch = null,
}) {
  if (!db || !db.conversations || typeof db.conversations.update !== 'function') {
    return { status: 'aguardando_resposta', ai_briefing: null };
  }
  const hasAgent = conv && conv.assigned_user_id != null && String(conv.assigned_user_id).trim() !== '';
  const nextStatus = hasAgent ? (conv.status || 'em_atendimento') : 'aguardando_resposta';
  const disableAuto = !isManualAbsolute || alertType === 'limit_reached';
  const now = Date.now();
  const nextBriefing = gemini.mergeBriefing(
    conv && conv.ai_briefing ? conv.ai_briefing : null,
    briefingPatch,
    { alert_type: alertType, alert_message: alertMessage, now }
  );

  const patch = {
    status: nextStatus,
    ...(nextBriefing ? { ai_briefing: nextBriefing } : {}),
    ...(disableAuto
      ? {
        ai_auto_reply: false,
        ai_auto_reply_manual: false,
        ai_auto_reply_activated_at: null,
        ai_auto_reply_last_activity_at: null,
        bot_paused: true,
      }
      : {
        ai_auto_reply: true,
        ai_auto_reply_manual: true,
        ai_auto_reply_last_activity_at: now,
        assigned_user_id: null,
      }),
  };

  const updated = await db.conversations.update(convId, patch);
  if (io) {
    const mergedConv = { ...conv, ...patch, ...(updated || {}) };
    const updPayload = {
      conversationId: convId,
      departamento_id: mergedConv.departamento_id || null,
      assigned_user_id: mergedConv.assigned_user_id ?? null,
      ai_auto_reply: Boolean(mergedConv.ai_auto_reply),
      ai_auto_reply_manual: Boolean(mergedConv.ai_auto_reply_manual),
      bot_paused: Boolean(mergedConv.bot_paused),
      status: nextStatus,
      triage_source: nextStatus === 'em_triagem' ? 'ia' : null,
      ai_briefing: mergedConv.ai_briefing ?? nextBriefing ?? null,
    };
    const directUpd = emitToAuthorizedSockets(io, mergedConv, 'conversation:updated', updPayload);
    if (directUpd < 0 && typeof io.to === 'function') {
      io.to(convId).emit('conversation:updated', updPayload);
    }
    const statusPayload = { conversationId: convId, status: nextStatus };
    const directSt = emitToAuthorizedSockets(io, mergedConv, 'conversation:status_changed', statusPayload);
    if (directSt < 0 && typeof io.to === 'function') {
      io.to(convId).emit('conversation:status_changed', statusPayload);
    }
  }
  return { status: nextStatus, ai_briefing: nextBriefing };
}

async function dispatchGeneratedReply({
  conversationId,
  previewId,
  conv,
  text,
  audio = null,
  hasCopyableData = false,
  copyableText = '',
  routing,
  briefing = null,
  model,
  db,
  wa,
  channels,
  io,
}) {
  const convId = String(conversationId);

  // Reconfirma antes de enviar (caso atendente tenha desligado, encerrado ou já respondido)
  const freshConv = await db.conversations.getById(convId);
  if (!freshConv || !freshConv.ai_auto_reply || freshConv.status === 'resolvida') {
    presence.stopPresence(convId).catch(() => {});
    emitPreview(io, convId, { previewId, status: 'cancelled' }, conv);
    return { sent: false, reason: 'cancelled_before_send' };
  }

  if (db.messages && typeof db.messages.listByConversationWithUsers === 'function') {
    const latestMsgs = await db.messages.listByConversationWithUsers(convId);
    const lastMsg = latestMsgs.length ? latestMsgs[latestMsgs.length - 1] : null;
    if (!lastMsg || lastMsg.direction !== 'incoming') {
      presence.stopPresence(convId).catch(() => {});
      emitPreview(io, convId, { previewId, status: 'cancelled' }, conv);
      return { sent: false, reason: 'already_answered' };
    }
  }

  let contact = null;
  if (conv.contact_id && db.contacts && typeof db.contacts.getById === 'function') {
    contact = await db.contacts.getById(conv.contact_id);
  }

  const isManualAbsolute = Boolean(
    (freshConv && freshConv.ai_auto_reply_manual)
    || (conv && conv.ai_auto_reply_manual)
  );

  const safeText = typeof gemini.sanitizeCustomerText === 'function'
    ? gemini.sanitizeCustomerText(text)
    : String(text || '').trim();
  if (!safeText) {
    await markAwaitingHumanResponse({
      convId,
      conv: { ...conv, ...freshConv },
      db,
      io,
      isManualAbsolute,
      alertType: 'ai_error',
      alertMessage: 'A resposta gerada pela IA estava vazia após sanitização e não foi enviada ao cliente.',
    });
    emitPreview(io, convId, { previewId, status: 'cancelled' }, conv);
    return { sent: false, reason: 'empty_response', status: 'aguardando_resposta' };
  }

  presence.stopPresence(convId).catch(() => {});

  let sendOut;
  const shouldSendAudio = Boolean(audio && audio.media_path && String((conv && conv.channel) || 'whatsapp').toLowerCase() === 'whatsapp');
  if (shouldSendAudio) {
    sendOut = await sendAiChannelAudio({
      convId,
      conv,
      contact,
      audio,
      transcript: safeText,
      automationId: 'ai_copilot_auto',
      db,
      wa,
      io,
    });
    if (sendOut.ok && hasCopyableData && copyableText) {
      const safeCopyable = typeof gemini.sanitizeCustomerText === 'function'
        ? gemini.sanitizeCustomerText(copyableText)
        : String(copyableText || '').trim();
      if (safeCopyable) {
        await sendAiChannelText({
          convId,
          conv,
          contact,
          text: safeCopyable,
          automationId: 'ai_copilot_auto',
          db,
          wa,
          channels,
          io,
        }).catch(() => {});
      }
    }
  } else {
    sendOut = await sendAiChannelText({
      convId,
      conv,
      contact,
      text: safeText,
      automationId: 'ai_copilot_auto',
      db,
      wa,
      channels,
      io,
    });
  }
  if (!sendOut.ok) {
    await markAwaitingHumanResponse({
      convId,
      conv: { ...conv, ...freshConv },
      db,
      io,
      isManualAbsolute,
      alertType: 'ai_error',
      alertMessage: 'Não foi possível enviar a resposta automática da IA pelo canal.',
    });
    return { sent: false, reason: sendOut.reason || 'send_failed', status: 'aguardando_resposta' };
  }

  // Roteamento automático / Repasse ao atendente / Aguardando resposta:
  // - Quando acionado manualmente pelo atendente (ai_auto_reply_manual === true):
  //   NÃO troca o departamento automaticamente; registra todos os aspectos importantes e
  //   a sugestão de setor em `ai_briefing` para o atendente decidir no painel de Repasse.
  // - Quando acionado por Automações (ai_auto_reply_manual === false):
  //   Preserva o roteamento automático de departamento e transbordo humano.
  const nowAfterSend = Date.now();
  const prevStatus = freshConv.status || conv.status || 'em_triagem';
  const hasAgent = (freshConv.assigned_user_id != null && String(freshConv.assigned_user_id).trim() !== '')
    || (conv && conv.assigned_user_id != null && String(conv.assigned_user_id).trim() !== '');
  const unableToAnswer = Boolean(routing && routing.unable_to_answer);

  const mergedBriefing = gemini.mergeBriefing(
    freshConv.ai_briefing || conv.ai_briefing || null,
    {
      ...(briefing && typeof briefing === 'object' ? briefing : {}),
      ...(routing && routing.suggested_department_id ? { suggested_department_id: routing.suggested_department_id } : {}),
      ...(routing && routing.suggested_department_name ? { suggested_department_name: routing.suggested_department_name } : {}),
      ...(routing && routing.reason ? { reason: routing.reason } : {}),
      unable_to_answer: unableToAnswer,
    },
    {
      alert_type: unableToAnswer ? 'unable_to_answer' : null,
      alert_message: unableToAnswer
        ? ((routing && routing.reason) || (briefing && briefing.next_step) || 'A IA não encontrou informações suficientes para responder com certeza.')
        : null,
      clearAlert: !unableToAnswer,
      now: nowAfterSend,
    }
  );

  const convPatch = {};
  if (mergedBriefing) {
    convPatch.ai_briefing = mergedBriefing;
  }

  const currentDeptId = freshConv && freshConv.departamento_id !== undefined
    ? freshConv.departamento_id
    : conv.departamento_id;
  const deptChanged = Boolean(
    !isManualAbsolute
    && routing
    && routing.suggested_department_id
    && String(routing.suggested_department_id) !== String(currentDeptId || '')
  );
  if (deptChanged) {
    convPatch.departamento_id = String(routing.suggested_department_id);
  }

  let nextStatus = prevStatus;
  if (isManualAbsolute) {
    nextStatus = unableToAnswer ? 'aguardando_resposta' : 'em_triagem';
    convPatch.ai_auto_reply = true;
    convPatch.ai_auto_reply_manual = true;
    convPatch.ai_auto_reply_last_activity_at = nowAfterSend;
    convPatch.assigned_user_id = null;
    convPatch.status = nextStatus;
  } else if (unableToAnswer) {
    nextStatus = hasAgent ? prevStatus : 'aguardando_resposta';
    convPatch.ai_auto_reply = false;
    convPatch.ai_auto_reply_manual = false;
    convPatch.ai_auto_reply_activated_at = null;
    convPatch.ai_auto_reply_last_activity_at = null;
    convPatch.bot_paused = true;
    convPatch.status = nextStatus;
  } else if (routing && routing.handoff_recommended) {
    convPatch.ai_auto_reply = false;
    convPatch.ai_auto_reply_manual = false;
    convPatch.ai_auto_reply_activated_at = null;
    convPatch.ai_auto_reply_last_activity_at = null;
    convPatch.bot_paused = true;
    if (!hasAgent && (prevStatus === 'em_triagem' || prevStatus === 'em_atendimento')) {
      nextStatus = 'pendente';
      convPatch.status = nextStatus;
    }
  } else {
    convPatch.ai_auto_reply_last_activity_at = nowAfterSend;
  }

  if (Object.keys(convPatch).length > 0) {
    const updated = await db.conversations.update(convId, convPatch);
    const statusChanged = nextStatus !== prevStatus;
    const shouldEmitConvUpdate = Boolean(
      deptChanged
      || statusChanged
      || mergedBriefing
      || (!isManualAbsolute && (unableToAnswer || Boolean(routing && routing.handoff_recommended)))
    );
    if (io && shouldEmitConvUpdate) {
      const mergedConv = { ...conv, ...freshConv, ...convPatch, ...(updated || {}) };
      const payload = {
        conversationId: convId,
        departamento_id: mergedConv.departamento_id || null,
        ...((deptChanged && routing && routing.suggested_department_name) ? { departamento_nome: routing.suggested_department_name } : {}),
        assigned_user_id: mergedConv.assigned_user_id ?? null,
        ai_auto_reply: Boolean(mergedConv.ai_auto_reply),
        ai_auto_reply_manual: Boolean(mergedConv.ai_auto_reply_manual),
        bot_paused: Boolean(mergedConv.bot_paused),
        status: mergedConv.status || nextStatus,
        triage_source: (mergedConv.status === 'em_triagem' && mergedConv.ai_auto_reply) ? 'ia' : null,
        ...(mergedBriefing ? { ai_briefing: mergedBriefing } : {}),
      };
      const directUpd = emitToAuthorizedSockets(io, mergedConv, 'conversation:updated', payload);
      if (directUpd < 0 && typeof io.to === 'function') {
        io.to(convId).emit('conversation:updated', payload);
      }
      if (statusChanged) {
        const statusPayload = { conversationId: convId, status: nextStatus };
        const directSt = emitToAuthorizedSockets(io, mergedConv, 'conversation:status_changed', statusPayload);
        if (directSt < 0 && typeof io.to === 'function') {
          io.to(convId).emit('conversation:status_changed', statusPayload);
        }
      }
    }
  }

  emitPreview(io, convId, { previewId, status: 'sent' }, conv);
  console.log(`[ai-auto-reply] Resposta enviada conv=${convId} model=${model || 'gemini'} status=${nextStatus}`);
  return {
    sent: true,
    text: safeText,
    routing,
    briefing: mergedBriefing,
    status: nextStatus,
    model,
  };
}

async function executeAutoReply({
  conversationId,
  db,
  wa = null,
  channels = null,
  io = null,
  fetchImpl = global.fetch,
  skipSendDelay = false,
  jobRef = null,
  randomFn = Math.random,
}) {
  const convId = String(conversationId);
  const trackedJob = jobRef || {
    previewId: crypto.randomBytes(6).toString('hex'),
    stage: 'generating',
    io,
    conv: null,
    cancelled: false,
    timer: null,
    payload: null,
    executeSend: null,
  };
  const previewId = trackedJob.previewId;

  if (!db || !db.conversations || !db.channelConfigs) {
    cleanupJobIfCurrent(convId, trackedJob);
    return { sent: false, reason: 'missing_db' };
  }

  const [convRel, convRaw] = await Promise.all([
    typeof db.conversations.getByIdWithRelations === 'function'
      ? db.conversations.getByIdWithRelations(convId)
      : db.conversations.getById(convId),
    typeof db.conversations.getById === 'function'
      ? db.conversations.getById(convId)
      : Promise.resolve(null),
  ]);

  if (trackedJob.cancelled) {
    cleanupJobIfCurrent(convId, trackedJob);
    return { sent: false, reason: 'cancelled_before_generation' };
  }

  const conv = convRel
    ? {
      ...convRel,
      ai_auto_reply: convRel.ai_auto_reply !== undefined ? Boolean(convRel.ai_auto_reply) : Boolean(convRaw && convRaw.ai_auto_reply),
      ai_auto_reply_manual: convRel.ai_auto_reply_manual !== undefined
        ? Boolean(convRel.ai_auto_reply_manual)
        : Boolean(convRaw && convRaw.ai_auto_reply_manual),
      ai_disabled: convRel.ai_disabled !== undefined ? Boolean(convRel.ai_disabled) : Boolean(convRaw && convRaw.ai_disabled),
      ai_briefing: convRel.ai_briefing !== undefined ? convRel.ai_briefing : (convRaw ? (convRaw.ai_briefing ?? null) : null),
    }
    : convRaw;

  if (!conv) {
    cleanupJobIfCurrent(convId, trackedJob);
    return { sent: false, reason: 'not_found' };
  }
  if (!conv.ai_auto_reply) {
    cleanupJobIfCurrent(convId, trackedJob);
    return { sent: false, reason: 'auto_reply_disabled' };
  }
  if (conv.status === 'resolvida') {
    cleanupJobIfCurrent(convId, trackedJob);
    return { sent: false, reason: 'conversation_closed' };
  }

  const savedConfig = (await db.channelConfigs.get(CONFIG_DOC_ID)) || {};
  const effectiveConfig = gemini.resolveEffectiveConfig(savedConfig);
  const check = gemini.isCopilotAllowedForConversation(effectiveConfig, conv);
  if (!check.allowed) {
    cleanupJobIfCurrent(convId, trackedJob);
    console.log(`[ai-auto-reply] Bloqueado conv=${convId} motivo=${check.reason}`);
    return { sent: false, reason: check.reason };
  }

  const [msgs, departments, autoSettings] = await Promise.all([
    db.messages.listByConversationWithUsers(convId),
    db.departments && typeof db.departments.list === 'function' ? db.departments.list() : Promise.resolve([]),
    db.automationSettings && typeof db.automationSettings.get === 'function' ? db.automationSettings.get().catch(() => null) : Promise.resolve(null),
  ]);

  if (trackedJob.cancelled) {
    cleanupJobIfCurrent(convId, trackedJob);
    return { sent: false, reason: 'cancelled_before_generation' };
  }

  const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
  if (!lastMsg || lastMsg.direction !== 'incoming') {
    cleanupJobIfCurrent(convId, trackedJob);
    return { sent: false, reason: 'last_message_not_incoming' };
  }

  // Proteção anti-excesso de tokens: aplicada em fluxos ativados por automações (não interrompe o modo manual absoluto, que usa o timeout de inatividade)
  const isManualAbsolute = Boolean(conv && conv.ai_auto_reply_manual);
  const cfgNormalized = effectiveConfig;
  const maxAutoReplies = Number(cfgNormalized.max_auto_replies_per_conversation) || 0;
  if (!isManualAbsolute && maxAutoReplies > 0) {
    const aiRepliesCount = msgs.filter((m) => m && m.direction === 'outgoing' && m.is_automation && m.automation_id === 'ai_copilot_auto').length;
    if (aiRepliesCount >= maxAutoReplies) {
      cleanupJobIfCurrent(convId, trackedJob);
      const marked = await markAwaitingHumanResponse({
        convId,
        conv,
        db,
        io,
        isManualAbsolute: false,
        alertType: 'limit_reached',
        alertMessage: `Limite de ${maxAutoReplies} respostas automáticas da IA atingido nesta conversa.`,
      });
      console.log(`[ai-auto-reply] Limite de ${maxAutoReplies} respostas automáticas atingido conv=${convId}; status=${marked.status}.`);
      return { sent: false, reason: 'token_guard_limit_reached', status: marked.status };
    }
  }

  const convChannel = String((conv && conv.channel) || 'whatsapp').toLowerCase();
  const ttsAutoMode = String(effectiveConfig.tts_auto_mode || 'off').toLowerCase();
  const wantAudioReply = Boolean(
    convChannel === 'whatsapp'
    && effectiveConfig.tts_enabled
    && (ttsAutoMode === 'always' || (ttsAutoMode === 'mirror' && lastMsg.type === 'audio'))
  );

  trackedJob.stage = 'generating';
  trackedJob.conv = conv;
  trackedJob.payload = { previewId, status: 'generating', isAudio: wantAudioReply };
  if (!activeJobs.has(convId)) {
    activeJobs.set(convId, trackedJob);
  }
  emitPreview(io, convId, { previewId, status: 'generating', isAudio: wantAudioReply }, conv);
  if (wa) {
    presence.startPresenceLoop({
      conversationId: convId,
      conversation: conv,
      state: wantAudioReply ? 'recording' : 'composing',
      db,
      wa,
    }).catch(() => {});
  }

  let result;
  try {
    if (wantAudioReply) {
      try {
        result = await geminiTts.generateContextAudioReply({
          conversation: conv,
          messages: msgs,
          config: effectiveConfig,
          departments,
          automationSettings: autoSettings,
          manualAutoAbsolute: isManualAbsolute,
          includeBriefing: true,
          fetchImpl,
        });
      } catch (ttsErr) {
        console.warn(`[ai-auto-reply] Falha no TTS conv=${convId} (${ttsErr && ttsErr.message}); usando fallback em texto.`);
        if (wa) {
          presence.startPresenceLoop({ conversationId: convId, conversation: conv, state: 'composing', db, wa }).catch(() => {});
        }
        result = await gemini.generateCopilotResponse({
          mode: 'suggest',
          conversation: conv,
          messages: msgs,
          config: effectiveConfig,
          departments,
          automationSettings: autoSettings,
          manualAutoAbsolute: isManualAbsolute,
          includeBriefing: true,
          fetchImpl,
        });
      }
    } else {
      result = await gemini.generateCopilotResponse({
        mode: 'suggest',
        conversation: conv,
        messages: msgs,
        config: effectiveConfig,
        departments,
        automationSettings: autoSettings,
        manualAutoAbsolute: isManualAbsolute,
        includeBriefing: true,
        fetchImpl,
      });
    }
  } catch (err) {
    cleanupJobIfCurrent(convId, trackedJob);
    presence.stopPresence(convId).catch(() => {});
    if (!trackedJob.cancelled) {
      const errMsg = err && err.message ? err.message : 'Erro ao gerar resposta';
      try {
        await markAwaitingHumanResponse({
          convId,
          conv,
          db,
          io,
          isManualAbsolute,
          alertType: 'ai_error',
          alertMessage: `A IA não conseguiu responder: ${errMsg}`,
        });
      } catch (e) { /* não mascara erro original */ }
      emitPreview(io, convId, { previewId, status: 'error', message: errMsg }, conv);
    }
    throw err;
  }

  if (trackedJob.cancelled) {
    cleanupJobIfCurrent(convId, trackedJob);
    presence.stopPresence(convId).catch(() => {});
    return { sent: false, reason: 'cancelled_during_generation' };
  }

  const rawGeneratedText = String(result && result.text ? result.text : '');
  const text = typeof gemini.sanitizeCustomerText === 'function'
    ? gemini.sanitizeCustomerText(rawGeneratedText)
    : rawGeneratedText.trim();
  if (!text) {
    cleanupJobIfCurrent(convId, trackedJob);
    presence.stopPresence(convId).catch(() => {});
    await markAwaitingHumanResponse({
      convId,
      conv,
      db,
      io,
      isManualAbsolute,
      alertType: 'ai_error',
      alertMessage: 'A IA retornou uma resposta vazia e não conseguiu responder ao cliente.',
    });
    emitPreview(io, convId, { previewId, status: 'cancelled' }, conv);
    return { sent: false, reason: 'empty_response', status: 'aguardando_resposta' };
  }

  const cfg = effectiveConfig;
  const globalDelayMax = (autoSettings && autoSettings.delay_geral_max_segundos !== undefined)
    ? normalizeGlobalDelayMax(autoSettings.delay_geral_max_segundos, 0)
    : normalizeGlobalDelayMax(cfg.send_delay_seconds, 0);
  const rolled = skipSendDelay
    ? { maxSeconds: globalDelayMax, delaySeconds: 0, delayMs: 0 }
    : rollRandomDelay(globalDelayMax, randomFn);
  const routing = result.routing || null;
  const briefing = result.briefing || null;
  const generatedAudio = result.audio || null;
  const hasCopyableData = Boolean(result.has_copyable_data && result.copyable_text);
  const copyableText = hasCopyableData ? String(result.copyable_text || '') : '';

  const doSend = async () => {
    if (trackedJob.cancelled) return { sent: false, reason: 'cancelled' };
    cleanupJobIfCurrent(convId, trackedJob);
    return dispatchGeneratedReply({
      conversationId: convId,
      previewId,
      conv,
      text,
      audio: generatedAudio,
      hasCopyableData,
      copyableText,
      routing,
      briefing,
      model: result.model,
      db,
      wa,
      channels,
      io,
    });
  };

  if (rolled.delayMs <= 0) {
    return doSend();
  }

  const sendAt = Date.now() + rolled.delayMs;
  const previewPayload = {
    previewId,
    status: 'scheduled',
    text,
    isAudio: Boolean(generatedAudio && generatedAudio.media_path),
    audio: generatedAudio,
    hasCopyableData,
    copyableText,
    routing,
    briefing,
    manualAbsolute: isManualAbsolute,
    model: result.model,
    delaySeconds: rolled.delaySeconds,
    delayMs: rolled.delayMs,
    delayMaxSeconds: globalDelayMax,
    sendAt,
  };

  trackedJob.conv = conv;
  trackedJob.stage = 'scheduled';
  trackedJob.payload = previewPayload;
  trackedJob.executeSend = doSend;
  trackedJob.timer = setTimeout(() => {
    doSend().catch(async (err) => {
      const errMsg = err && err.message ? err.message : 'Erro ao enviar';
      console.error('[ai-auto-reply] Erro ao enviar resposta agendada:', errMsg);
      presence.stopPresence(convId).catch(() => {});
      if (!trackedJob.cancelled) {
        try {
          await markAwaitingHumanResponse({
            convId,
            conv,
            db,
            io,
            isManualAbsolute,
            alertType: 'ai_error',
            alertMessage: `Falha ao enviar resposta automática agendada: ${errMsg}`,
            briefingPatch: briefing,
          });
        } catch (markErr) { /* ignora falha secundária */ }
        emitPreview(io, convId, { previewId, status: 'error', message: errMsg }, conv);
      }
    });
  }, rolled.delayMs);
  if (typeof trackedJob.timer.unref === 'function') trackedJob.timer.unref();
  activeJobs.set(convId, trackedJob);

  emitPreview(io, convId, previewPayload, conv);
  console.log(`[ai-auto-reply] Preview agendado conv=${convId} delay=${rolled.delaySeconds}s (sorteado de 0-${globalDelayMax}s)`);
  return {
    sent: false,
    scheduled: true,
    previewId,
    text,
    routing,
    delaySeconds: rolled.delaySeconds,
    delayMs: rolled.delayMs,
    delayMaxSeconds: globalDelayMax,
    sendAt,
  };
}

async function scheduleAutoReply({
  conversation,
  db,
  wa = null,
  channels = null,
  io = null,
  fetchImpl = global.fetch,
  debounceMsOverride = null,
}) {
  if (!conversation || !conversation.id) return { scheduled: false, reason: 'no_conversation' };
  if (!conversation.ai_auto_reply) return { scheduled: false, reason: 'auto_reply_disabled' };
  if (conversation.status === 'resolvida') return { scheduled: false, reason: 'conversation_closed' };
  if (!db || !db.channelConfigs) return { scheduled: false, reason: 'missing_db' };

  const savedConfig = (await db.channelConfigs.get(CONFIG_DOC_ID)) || {};
  const effectiveConfig = gemini.resolveEffectiveConfig(savedConfig);
  const check = gemini.isCopilotAllowedForConversation(effectiveConfig, conversation);
  if (!check.allowed) {
    return { scheduled: false, reason: check.reason };
  }

  const convId = String(conversation.id);
  cancelInactivityFarewell(convId);
  const debounceMs = debounceMsOverride !== null
    ? Math.max(0, Number(debounceMsOverride) || 0)
    : DEFAULT_DEBOUNCE_MS;

  const prev = activeJobs.get(convId);
  if (prev) {
    if (prev.timer) clearTimeout(prev.timer);
    prev.cancelled = true;
    activeJobs.delete(convId);
  }

  const job = {
    previewId: crypto.randomBytes(6).toString('hex'),
    stage: 'debounce',
    io,
    conv: conversation,
    cancelled: false,
    timer: null,
    payload: null,
    executeSend: null,
  };

  job.timer = setTimeout(() => {
    if (job.cancelled) return;
    executeAutoReply({
      conversationId: convId,
      db,
      wa,
      channels,
      io,
      fetchImpl,
      skipSendDelay: false,
      jobRef: job,
    }).catch((err) => {
      console.error('[ai-auto-reply] Erro ao responder automaticamente:', err && err.message ? err.message : err);
    });
  }, debounceMs);

  if (typeof job.timer.unref === 'function') job.timer.unref();
  activeJobs.set(convId, job);

  return { scheduled: true, previewId: job.previewId, debounceMs };
}

async function dispatchInactivityFarewell({
  conversation,
  snapshotActivityAt,
  effectiveConfig,
  departments = [],
  db,
  wa = null,
  channels = null,
  io = null,
}) {
  const convId = String(conversation.id);
  const freshConv = await db.conversations.getById(convId);
  if (!freshConv || !freshConv.ai_auto_reply || freshConv.status === 'resolvida') {
    return { sent: false, reason: 'already_inactive' };
  }
  if (activeJobs.has(convId)) {
    return { sent: false, reason: 'reply_in_flight' };
  }
  const freshActivityAt = resolveLastAutoActivityAt(freshConv);
  if (freshActivityAt > snapshotActivityAt) {
    return { sent: false, reason: 'activity_resumed' };
  }

  let contact = null;
  if (freshConv.contact_id && db.contacts && typeof db.contacts.getById === 'function') {
    contact = await db.contacts.getById(freshConv.contact_id).catch(() => null);
  }
  const deptObj = Array.isArray(departments)
    ? departments.find((d) => d && String(d.id) === String(freshConv.departamento_id || ''))
    : null;
  const departmentName = deptObj ? deptObj.nome : (conversation.departamento_nome || 'Atendimento');

  const farewellText = interpolateFarewellMessage(effectiveConfig.auto_reply_farewell_message, {
    contact,
    conv: { ...conversation, ...freshConv },
    departmentName,
    minutes: effectiveConfig.auto_reply_inactivity_minutes,
  });

  if (farewellText) {
    await sendAiChannelText({
      convId,
      conv: { ...conversation, ...freshConv },
      contact,
      text: farewellText,
      automationId: 'ai_copilot_farewell',
      db,
      wa,
      channels,
      io,
    });
  }

  const finishedAt = Date.now();
  const shouldClose = effectiveConfig.auto_reply_inactivity_action === 'close';
  const nextStatus = shouldClose ? 'resolvida' : 'pendente';
  const closePatch = {
    ai_auto_reply: false,
    ai_auto_reply_manual: false,
    ai_auto_reply_activated_at: null,
    ai_auto_reply_last_activity_at: null,
    triage_state: null,
    assigned_user_id: null,
    status: nextStatus,
    bot_paused: shouldClose ? false : true,
    ultimo_atendimento_em: finishedAt,
    ...(shouldClose ? { fechado_em: finishedAt } : {}),
  };

  const updated = await db.conversations.update(convId, closePatch);
  if (io) {
    const mergedConv = { ...conversation, ...freshConv, ...closePatch, ...(updated || {}) };
    const updPayload = {
      conversationId: convId,
      departamento_id: mergedConv.departamento_id || null,
      assigned_user_id: null,
      assigned_user_nome: null,
      ai_auto_reply: false,
      ai_auto_reply_manual: false,
      bot_paused: Boolean(closePatch.bot_paused),
      status: nextStatus,
      triage_source: null,
      triage_active: false,
      inactivity_farewell: true,
    };
    const directUpd = emitToAuthorizedSockets(io, mergedConv, 'conversation:updated', updPayload);
    if (directUpd < 0 && typeof io.to === 'function') {
      io.to(convId).emit('conversation:updated', updPayload);
    }
    const statusPayload = { conversationId: convId, status: nextStatus };
    const directSt = emitToAuthorizedSockets(io, mergedConv, 'conversation:status_changed', statusPayload);
    if (directSt < 0 && typeof io.to === 'function') {
      io.to(convId).emit('conversation:status_changed', statusPayload);
    }
  }

  console.log(`[ai-auto-reply] Inatividade (${effectiveConfig.auto_reply_inactivity_minutes} min) conv=${convId}: despedida enviada e status=${nextStatus}.`);
  return { sent: true, conversationId: convId, text: farewellText, status: nextStatus };
}

async function checkInactivityTimeouts({
  db,
  wa = null,
  channels = null,
  io = null,
  now = Date.now(),
  skipSendDelay = false,
  randomFn = Math.random,
} = {}) {
  if (!db || !db.conversations || !db.channelConfigs) {
    return { checked: 0, expired: [] };
  }
  const savedConfig = (await db.channelConfigs.get(CONFIG_DOC_ID)) || {};
  const effectiveConfig = gemini.resolveEffectiveConfig(savedConfig);
  const timeoutMinutes = Number(effectiveConfig.auto_reply_inactivity_minutes);
  if (!effectiveConfig.enabled || !Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
    return { checked: 0, expired: [] };
  }
  const timeoutMs = timeoutMinutes * 60 * 1000;

  let candidates = [];
  if (typeof db.conversations.listActiveAutoReply === 'function') {
    candidates = await db.conversations.listActiveAutoReply();
  } else if (typeof db.conversations.listWithRelations === 'function') {
    const all = await db.conversations.listWithRelations();
    candidates = (all || []).filter((c) => c && c.ai_auto_reply && c.status !== 'resolvida');
  }
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { checked: 0, expired: [] };
  }

  const [departments, autoSettings] = await Promise.all([
    db.departments && typeof db.departments.list === 'function' ? db.departments.list().catch(() => []) : Promise.resolve([]),
    db.automationSettings && typeof db.automationSettings.get === 'function' ? db.automationSettings.get().catch(() => null) : Promise.resolve(null),
  ]);

  const globalDelayMax = (autoSettings && autoSettings.delay_geral_max_segundos !== undefined)
    ? normalizeGlobalDelayMax(autoSettings.delay_geral_max_segundos, 0)
    : normalizeGlobalDelayMax(effectiveConfig.send_delay_seconds, 0);

  const expired = [];
  for (const conv of candidates) {
    if (!conv || !conv.id || !conv.ai_auto_reply || conv.status === 'resolvida') continue;
    const convId = String(conv.id);
    if (activeJobs.has(convId) || farewellJobs.has(convId)) continue;

    const lastActivityAt = resolveLastAutoActivityAt(conv);
    if (!lastActivityAt || (now - lastActivityAt) < timeoutMs) continue;

    const rolled = skipSendDelay
      ? { maxSeconds: globalDelayMax, delaySeconds: 0, delayMs: 0 }
      : rollRandomDelay(globalDelayMax, randomFn);

    const job = { timer: null, cancelled: false, snapshotActivityAt: lastActivityAt };
    farewellJobs.set(convId, job);

    const runFarewell = async () => {
      if (job.cancelled) return { sent: false, reason: 'cancelled' };
      try {
        return await dispatchInactivityFarewell({
          conversation: conv,
          snapshotActivityAt: lastActivityAt,
          effectiveConfig,
          departments,
          db,
          wa,
          channels,
          io,
        });
      } finally {
        if (farewellJobs.get(convId) === job) {
          farewellJobs.delete(convId);
        }
      }
    };

    if (rolled.delayMs <= 0) {
      const res = await runFarewell();
      if (res && res.sent) expired.push(res);
    } else {
      if (wa) {
        presence.startPresenceLoop({ conversationId: convId, conversation: conv, state: 'composing', db, wa }).catch(() => {});
      }
      job.timer = setTimeout(() => {
        presence.stopPresence(convId).catch(() => {});
        runFarewell().catch((err) => {
          console.error('[ai-auto-reply] Erro ao enviar despedida por inatividade:', err && err.message ? err.message : err);
        });
      }, rolled.delayMs);
      if (typeof job.timer.unref === 'function') job.timer.unref();
      expired.push({ conversationId: convId, scheduled: true, delayMs: rolled.delayMs });
    }
  }

  return { checked: candidates.length, expired };
}

function startInactivityMonitor({ db, wa = null, channels = null, io = null, intervalMs = DEFAULT_INACTIVITY_SWEEP_MS } = {}) {
  stopInactivityMonitor();
  const safeInterval = Math.max(1000, Number(intervalMs) || DEFAULT_INACTIVITY_SWEEP_MS);
  inactivityInterval = setInterval(() => {
    if (inactivitySweepRunning) return;
    if (inactivityBackoffUntil && Date.now() < inactivityBackoffUntil) return;
    inactivitySweepRunning = true;
    checkInactivityTimeouts({ db, wa, channels, io })
      .then(() => {
        inactivityBackoffUntil = 0;
      })
      .catch((err) => {
        const msg = err && err.message ? err.message : String(err || '');
        if ((err && err.code === 8) || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('Quota exceeded')) {
          inactivityBackoffUntil = Date.now() + QUOTA_BACKOFF_MS;
          console.warn('[ai-auto-reply] Cota do Cloud Firestore esgotada (RESOURCE_EXHAUSTED). Pausando monitor de inatividade por 5 min.');
        } else {
          console.warn('[ai-auto-reply] Erro no monitor de inatividade:', msg);
        }
      })
      .finally(() => {
        inactivitySweepRunning = false;
      });
  }, safeInterval);
  if (typeof inactivityInterval.unref === 'function') inactivityInterval.unref();
  return inactivityInterval;
}

function resetQuotaBackoff() {
  inactivityBackoffUntil = 0;
}

function stopInactivityMonitor() {
  if (inactivityInterval) {
    clearInterval(inactivityInterval);
    inactivityInterval = null;
  }
  inactivitySweepRunning = false;
  inactivityBackoffUntil = 0;
}

module.exports = {
  scheduleAutoReply,
  executeAutoReply,
  cancelAutoReply,
  cancelInactivityFarewell,
  sendNow,
  getPendingPreview,
  clearAllPending,
  resolveLastAutoActivityAt,
  interpolateFarewellMessage,
  checkInactivityTimeouts,
  startInactivityMonitor,
  stopInactivityMonitor,
  resetQuotaBackoff,
  _getPendingCount: () => activeJobs.size,
  _getFarewellPendingCount: () => farewellJobs.size,
};
