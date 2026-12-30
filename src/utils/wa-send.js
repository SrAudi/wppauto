'use strict';

/**
 * utils/wa-send.js — Resolução de JID WhatsApp com fallback @s.whatsapp.net -> @lid,
 * autoaprendizado de wa_jid, deduplicação em memória de ecos fromMe e envio de automação.
 */

const ECHO_PENDING_TTL_MS = 30 * 1000;
const ECHO_WA_ID_TTL_MS = 60 * 1000;

const pendingAutoSends = [];
const knownAutoWaMessageIds = new Map();
let pendingSeq = 1;

function pruneEchoTracker(now = Date.now()) {
  for (let i = pendingAutoSends.length - 1; i >= 0; i -= 1) {
    if (pendingAutoSends[i].expiresAt <= now) pendingAutoSends.splice(i, 1);
  }
  for (const [key, exp] of knownAutoWaMessageIds.entries()) {
    if (exp <= now) knownAutoWaMessageIds.delete(key);
  }
}

function normalizeWaKey(raw) {
  if (!raw) return '';
  return String(raw).trim().split('@')[0].split(':')[0];
}

function collectContactWaKeys(contato) {
  const keys = new Set();
  if (!contato) return keys;
  [contato.wa_jid, contato.wa_id, contato.telefone].forEach((val) => {
    const k = normalizeWaKey(val);
    if (k) keys.add(k);
  });
  return keys;
}

function registerPendingAutoSend(contato, text, type = 'text') {
  const now = Date.now();
  pruneEchoTracker(now);
  const token = pendingSeq++;
  pendingAutoSends.push({
    token,
    waKeys: collectContactWaKeys(contato),
    text: String(text || '').trim(),
    type: String(type || 'text').trim().toLowerCase(),
    expiresAt: now + ECHO_PENDING_TTL_MS,
  });
  return token;
}

function removePendingAutoSend(token) {
  const idx = pendingAutoSends.findIndex((p) => p.token === token);
  if (idx >= 0) pendingAutoSends.splice(idx, 1);
}

function registerAutoWaMessageId(waMessageId) {
  if (!waMessageId) return;
  const now = Date.now();
  pruneEchoTracker(now);
  knownAutoWaMessageIds.set(String(waMessageId), now + ECHO_WA_ID_TTL_MS);
}

function consumeAutomationEcho({ waMessageId = null, waId = null, remoteJid = null, content = null, type = null } = {}) {
  const now = Date.now();
  pruneEchoTracker(now);

  if (waMessageId && knownAutoWaMessageIds.has(String(waMessageId))) {
    return true;
  }

  const incomingKey = normalizeWaKey(waId || remoteJid);
  if (!incomingKey) return false;

  const incomingType = type ? String(type).trim().toLowerCase() : null;
  const hasContent = content !== null && content !== undefined;
  if (!hasContent && !incomingType) {
    return false;
  }
  const incomingText = hasContent ? String(content).trim() : '';

  const idx = pendingAutoSends.findIndex((p) => {
    if (!p.waKeys.has(incomingKey)) return false;
    if (incomingType && incomingType !== 'text' && p.type === incomingType) {
      return true;
    }
    return hasContent && p.text === incomingText && (p.type === 'text' || !incomingType || p.type === incomingType);
  });
  if (idx >= 0) {
    pendingAutoSends.splice(idx, 1);
    if (waMessageId) {
      knownAutoWaMessageIds.set(String(waMessageId), now + ECHO_WA_ID_TTL_MS);
    }
    return true;
  }
  return false;
}

function clearAutomationEchoTrackerForTest() {
  pendingAutoSends.length = 0;
  knownAutoWaMessageIds.clear();
}

function getCandidateJids(contato) {
  if (!contato) return [];
  if (contato.wa_jid && String(contato.wa_jid).trim()) {
    return [String(contato.wa_jid).trim()];
  }
  const rawWaId = contato.wa_id ? String(contato.wa_id).trim() : '';
  if (!rawWaId) return [];
  if (rawWaId.includes('@')) return [rawWaId];
  return [`${rawWaId}@s.whatsapp.net`, `${rawWaId}@lid`];
}

function isBadJidError(err) {
  const msgLower = String((err && err.message) || '').toLowerCase();
  const statusCode = err && err.output && err.output.statusCode;
  return (
    msgLower.includes('bad-request')
    || msgLower.includes('not-found')
    || msgLower.includes('item-not-found')
    || statusCode === 400
    || statusCode === 404
  );
}

async function sendWithLidFallback({ contato, sendFn, db }) {
  const candidateJids = getCandidateJids(contato);
  if (candidateJids.length === 0) {
    return { ok: false, result: null, usedJid: null, waMessageId: null, error: new Error('contato_sem_jid') };
  }

  let result = null;
  let usedJid = null;
  let lastError = null;

  for (let i = 0; i < candidateJids.length; i += 1) {
    const jid = candidateJids[i];
    try {
      result = await sendFn(jid);
      usedJid = jid;
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      if (!isBadJidError(err) || i === candidateJids.length - 1) {
        break;
      }
    }
  }

  if (lastError || !usedJid) {
    return { ok: false, result: null, usedJid: null, waMessageId: null, error: lastError || new Error('erro_desconhecido') };
  }

  if (contato && !contato.wa_jid && contato.id && db && db.contacts && typeof db.contacts.update === 'function') {
    try {
      await db.contacts.update(contato.id, { wa_jid: usedJid });
    } catch (e) { /* ignora */ }
  }

  const key = result && result.key ? result.key : {};
  const waMessageId = key.id || (result && result.messageId) || null;
  return { ok: true, result, usedJid, waMessageId, error: null };
}

async function sendAutomationText({ conversationId, contato, text, automationId = null, db, wa, io, conversation = null }) {
  const convIdStr = String(conversationId);
  const now = Date.now();
  const bodyText = String(text || '');
  const created = await db.messages.create({
    conversation_id: convIdStr,
    direction: 'outgoing',
    user_id: null,
    content: bodyText,
    type: 'text',
    is_automation: true,
    automation_id: automationId || null,
    status: 'enviado',
    criado_em: now,
  });

  if (wa && typeof wa.isConnected === 'function' && wa.isConnected()) {
    const pendingToken = registerPendingAutoSend(contato, bodyText);
    const sendRes = await sendWithLidFallback({
      contato,
      sendFn: (jid) => wa.sendMessage(jid, bodyText),
      db,
    });
    if (sendRes.ok) {
      if (sendRes.waMessageId) {
        // Registra ANTES do await no Firestore para eliminar corrida com eco fromMe do Baileys
        registerAutoWaMessageId(sendRes.waMessageId);
        removePendingAutoSend(pendingToken);
      }
      const patch = sendRes.waMessageId
        ? { wa_message_id: sendRes.waMessageId, status: 'entregue' }
        : { status: 'entregue' };
      await db.messages.update(created.id, patch);
    } else {
      removePendingAutoSend(pendingToken);
      console.error('[automations] Erro ao enviar mensagem via WhatsApp:', sendRes.error && sendRes.error.message);
      await db.messages.update(created.id, { status: 'erro' });
    }
  } else {
    await db.messages.update(created.id, { status: 'erro' });
  }

  if (db.conversations && typeof db.conversations.update === 'function') {
    try {
      await db.conversations.update(convIdStr, { ultimo_atendimento_em: Date.now() });
    } catch (e) { /* ignora */ }
  }

  const saved = typeof db.messages.getByIdWithUser === 'function'
    ? await db.messages.getByIdWithUser(created.id)
    : created;

  if (io) {
    const sentPayload = {
      ...saved,
      conversationId: convIdStr,
    };
    let directSent = -1;
    try {
      const { emitToAuthorizedSockets } = require('../sockets');
      const convForAuth = conversation || (db && db.conversations && typeof db.conversations.getById === 'function'
        ? await db.conversations.getById(convIdStr).catch(() => null)
        : null);
      if (convForAuth) {
        directSent = emitToAuthorizedSockets(io, convForAuth, 'message:sent', sentPayload);
      }
    } catch (e) { /* fallback abaixo */ }
    if (directSent < 0 && typeof io.to === 'function') {
      io.to(convIdStr).emit('message:sent', sentPayload);
    }
  }
  return saved;
}

module.exports = {
  getCandidateJids,
  sendWithLidFallback,
  sendAutomationText,
  registerPendingAutoSend,
  removePendingAutoSend,
  registerAutoWaMessageId,
  consumeAutomationEcho,
  clearAutomationEchoTrackerForTest,
};
