'use strict';

/**
 * utils/presence.js — Gerenciador de presença ("digitando..." / "gravando áudio...") exclusivo para WhatsApp.
 *
 * - Throttle anti-spam por conversa (evita floods de chatstate ao WhatsApp).
 * - Auto-expiração (watchdog) se o frontend desconectar ou parar de renovar o estado.
 * - Loop gerenciado (startPresenceLoop / stopPresence) para IA Humanizada e Automações durante geração/delay.
 * - 100% best-effort: falhas de rede/WhatsApp nunca propagam exceções ao fluxo principal.
 */

const { getCandidateJids } = require('./wa-send');

function getDefaultWa() {
  return require('../wa');
}

const VALID_STATES = new Set(['composing', 'recording', 'paused']);
const DEFAULT_THROTTLE_MS = 4000;
const DEFAULT_WATCHDOG_MS = 10000;
const DEFAULT_RENEW_INTERVAL_MS = 8000;

// convId -> { state, lastSentAt, jid, wa, watchdogTimer, renewTimer }
const activePresence = new Map();

function isWhatsAppConversation(conversation, contato) {
  const ch = String((conversation && conversation.channel) || (contato && contato.channel) || 'whatsapp')
    .trim()
    .toLowerCase();
  return ch === 'whatsapp';
}

async function resolveWhatsAppJid({ conversation = null, contato = null, db = null } = {}) {
  if (!isWhatsAppConversation(conversation, contato)) return null;

  const fromContato = getCandidateJids(contato);
  if (fromContato.length > 0) return fromContato[0];

  if (conversation) {
    const direct = getCandidateJids({
      wa_jid: conversation.wa_jid,
      wa_id: conversation.wa_id,
    });
    if (direct.length > 0) return direct[0];

    if (conversation.contact_id && db && db.contacts && typeof db.contacts.getById === 'function') {
      try {
        const fetched = await db.contacts.getById(conversation.contact_id);
        if (!isWhatsAppConversation(conversation, fetched)) return null;
        const fromDb = getCandidateJids(fetched);
        if (fromDb.length > 0) return fromDb[0];
      } catch (e) { /* ignora erro de lookup */ }
    }
  }
  return null;
}

function clearTimers(entry) {
  if (!entry) return;
  if (entry.watchdogTimer) {
    clearTimeout(entry.watchdogTimer);
    entry.watchdogTimer = null;
  }
  if (entry.renewTimer) {
    clearInterval(entry.renewTimer);
    entry.renewTimer = null;
  }
}

async function dispatchWaPresence(waClient, jid, state) {
  if (!waClient || typeof waClient.sendPresenceUpdate !== 'function' || !jid) return false;
  try {
    return Boolean(await waClient.sendPresenceUpdate(jid, state));
  } catch (e) {
    return false;
  }
}

/**
 * Atualiza o estado de presença do WhatsApp para uma conversa (usado pelo atendente no chat).
 */
async function setPresence({
  conversationId,
  conversation = null,
  contato = null,
  state = 'composing',
  db = null,
  wa = null,
  throttleMs = DEFAULT_THROTTLE_MS,
  watchdogMs = DEFAULT_WATCHDOG_MS,
  now = Date.now(),
} = {}) {
  if (!conversationId) return false;
  const waClient = wa || getDefaultWa();
  const convId = String(conversationId);
  const safeState = VALID_STATES.has(String(state || '').trim()) ? String(state).trim() : null;
  if (!safeState) return false;

  if (safeState === 'paused') {
    return stopPresence(convId, { conversation, contato, db, wa: waClient });
  }

  const prev = activePresence.get(convId);
  const jid = (prev && prev.jid) || (await resolveWhatsAppJid({ conversation, contato, db }));
  if (!jid) return false;

  const entry = prev || {
    state: null,
    lastSentAt: 0,
    jid,
    wa: waClient,
    watchdogTimer: null,
    renewTimer: null,
  };
  entry.jid = jid;
  entry.wa = waClient;

  // Reinicia watchdog para garantir envio de 'paused' se o cliente parar de renovar
  if (entry.watchdogTimer) {
    clearTimeout(entry.watchdogTimer);
    entry.watchdogTimer = null;
  }
  const safeWatchdog = Number.isFinite(Number(watchdogMs)) ? Math.max(0, Number(watchdogMs)) : DEFAULT_WATCHDOG_MS;
  if (safeWatchdog > 0) {
    entry.watchdogTimer = setTimeout(() => {
      stopPresence(convId).catch(() => {});
    }, safeWatchdog);
    if (typeof entry.watchdogTimer.unref === 'function') entry.watchdogTimer.unref();
  }

  const sameState = entry.state === safeState;
  const elapsed = now - (entry.lastSentAt || 0);
  if (sameState && elapsed < Math.max(0, Number(throttleMs) || 0)) {
    activePresence.set(convId, entry);
    return false;
  }

  entry.state = safeState;
  entry.lastSentAt = now;
  activePresence.set(convId, entry);
  return dispatchWaPresence(waClient, jid, safeState);
}

/**
 * Inicia envio contínuo de 'composing' (ou 'recording') com renovação periódica.
 * Ideal para IA Humanizada (gerando + delay anti-ban) e Automações (delay anti-ban).
 */
async function startPresenceLoop({
  conversationId,
  conversation = null,
  contato = null,
  state = 'composing',
  db = null,
  wa = null,
  renewIntervalMs = DEFAULT_RENEW_INTERVAL_MS,
} = {}) {
  if (!conversationId) return false;
  const waClient = wa || getDefaultWa();
  const convId = String(conversationId);
  const safeState = state === 'recording' ? 'recording' : 'composing';

  const prev = activePresence.get(convId);
  const jid = (prev && prev.jid) || (await resolveWhatsAppJid({ conversation, contato, db }));
  if (!jid) return false;

  if (prev) clearTimers(prev);

  const entry = {
    state: safeState,
    lastSentAt: Date.now(),
    jid,
    wa: waClient,
    watchdogTimer: null,
    renewTimer: null,
  };

  const safeRenew = Number.isFinite(Number(renewIntervalMs)) ? Math.max(1000, Number(renewIntervalMs)) : DEFAULT_RENEW_INTERVAL_MS;
  entry.renewTimer = setInterval(() => {
    const cur = activePresence.get(convId);
    if (!cur || cur !== entry) return;
    cur.lastSentAt = Date.now();
    dispatchWaPresence(cur.wa, cur.jid, cur.state).catch(() => {});
  }, safeRenew);
  if (typeof entry.renewTimer.unref === 'function') entry.renewTimer.unref();

  activePresence.set(convId, entry);
  return dispatchWaPresence(waClient, jid, safeState);
}

/**
 * Encerra qualquer estado de presença ativo e envia 'paused' ao WhatsApp.
 */
async function stopPresence(conversationId, { conversation = null, contato = null, db = null, wa = null } = {}) {
  if (!conversationId) return false;
  const waClient = wa || getDefaultWa();
  const convId = String(conversationId);
  const entry = activePresence.get(convId);
  if (!entry) {
    if (!conversation && !contato) return false;
    const jid = await resolveWhatsAppJid({ conversation, contato, db });
    if (!jid) return false;
    return dispatchWaPresence(waClient, jid, 'paused');
  }

  clearTimers(entry);
  activePresence.delete(convId);
  const targetWa = entry.wa || waClient;
  const targetJid = entry.jid || (await resolveWhatsAppJid({ conversation, contato, db }));
  if (!targetJid) return false;
  return dispatchWaPresence(targetWa, targetJid, 'paused');
}

function clearAll() {
  for (const entry of activePresence.values()) {
    clearTimers(entry);
  }
  activePresence.clear();
}

module.exports = {
  VALID_STATES,
  DEFAULT_THROTTLE_MS,
  DEFAULT_WATCHDOG_MS,
  DEFAULT_RENEW_INTERVAL_MS,
  isWhatsAppConversation,
  resolveWhatsAppJid,
  setPresence,
  startPresenceLoop,
  stopPresence,
  clearAll,
  _getActiveCount: () => activePresence.size,
};
