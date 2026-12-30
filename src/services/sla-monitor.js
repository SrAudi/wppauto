'use strict';

/**
 * services/sla-monitor.js — Monitor contínuo em memória de clientes sem atendimento (SLA).
 *
 * Economia máxima no Cloud Firestore:
 *  - Mantém índice leve em memória das conversas aguardando atendente humano,
 *    alimentado pelos próprios eventos de entrada/atribuição/encerramento (0 leituras extras no loop!).
 *  - Varre a cada 60 segundos:
 *     - Nível 'warning': após `sla_wait_minutes` (padrão 5 min), notifica atendentes elegíveis do setor
 *       e repete a cada `sla_repeat_minutes` (padrão 3 min) até alguém assumir.
 *     - Nível 'critical': após `sla_escalate_minutes` (padrão 10 min), escala alerta também para
 *       Gestores/Supervisores e Admins.
 *  - Opcionalmente respeita o horário comercial configurado em Automações.
 */

const reputationService = require('./reputation');
const { isWithinBusinessHours } = require('../automations/engine');

const CHECK_INTERVAL_MS = 60 * 1000;
const QUOTA_BACKOFF_MS = 5 * 60 * 1000;

const waitingMap = new Map(); // convId -> { id, contactName, channel, departamento_id, status, waitingSince, lastAlertAt, alertCount, severity }
let monitorTimer = null;
let monitorDeps = null;
let quotaBackoffUntil = 0;

function isWaitingForHuman(conv) {
  if (!conv || !conv.id) return false;
  if (conv.is_group) return false;
  const hasAgent = Boolean(conv.assigned_user_id != null && String(conv.assigned_user_id).trim() !== '');
  if (hasAgent) return false;
  if (conv.ai_auto_reply) return false;
  const st = String(conv.status || 'pendente');
  return st === 'pendente' || st === 'aguardando_resposta';
}

function trackConversation(conv) {
  if (!conv || !conv.id) return;
  const id = String(conv.id);
  if (!isWaitingForHuman(conv)) {
    waitingMap.delete(id);
    return;
  }
  const existing = waitingMap.get(id);
  const waitingSince = existing
    ? existing.waitingSince
    : (Number(conv.ultimo_atendimento_em || conv.criado_em) || Date.now());
  waitingMap.set(id, {
    id,
    contactName: String(conv.contato_nome || conv.telefone || conv.wa_id || 'Cliente'),
    channel: String(conv.channel || 'whatsapp'),
    departamento_id: conv.departamento_id ? String(conv.departamento_id) : null,
    status: String(conv.status || 'pendente'),
    waitingSince,
    lastAlertAt: existing ? existing.lastAlertAt : 0,
    alertCount: existing ? existing.alertCount : 0,
    severity: existing ? existing.severity : null,
  });
}

function untrackConversation(convId) {
  if (convId == null || convId === '') return;
  waitingMap.delete(String(convId));
}

function clearAll() {
  waitingMap.clear();
}

function getWaitingSnapshot(now = Date.now(), cfg = null) {
  const waitMin = cfg ? Number(cfg.sla_wait_minutes) || 5 : 5;
  const escalateMin = cfg ? Number(cfg.sla_escalate_minutes) || 10 : 10;
  const items = [];
  for (const entry of waitingMap.values()) {
    const waitingMinutes = Math.max(0, Math.floor((now - entry.waitingSince) / 60000));
    const severity = waitingMinutes >= escalateMin
      ? 'critical'
      : (waitingMinutes >= waitMin ? 'warning' : 'ok');
    items.push({
      conversationId: entry.id,
      contactName: entry.contactName,
      channel: entry.channel,
      departamento_id: entry.departamento_id,
      status: entry.status,
      waitingSince: entry.waitingSince,
      waitingMinutes,
      alertCount: entry.alertCount,
      severity,
    });
  }
  return items.sort((a, b) => b.waitingMinutes - a.waitingMinutes);
}

function emitSlaAlertToAuthorizedSockets(io, entry, payload) {
  if (!io || !io.sockets || !io.sockets.sockets) return 0;
  let delivered = 0;
  const convDept = entry.departamento_id ? String(entry.departamento_id) : null;
  for (const socket of io.sockets.sockets.values()) {
    const u = socket && socket.user;
    if (!u) continue;
    const nivel = Number(u.cargo_nivel) || 1;
    const isManager = nivel >= 2;
    const sameDept = !convDept || !u.departamento_id || String(u.departamento_id) === convDept;

    // Atendentes do setor recebem warning e critical; Gestores/Admins recebem escalonamento critical (e do seu setor em warning)
    const shouldReceive = payload.severity === 'critical'
      ? (isManager || sameDept)
      : sameDept;

    if (shouldReceive) {
      socket.emit('sla:waiting_alert', payload);
      delivered += 1;
    }
  }
  return delivered;
}

async function hydrateFromDb(db) {
  if (!db || !db.conversations || typeof db.conversations.listForUser !== 'function') return;
  try {
    const all = await db.conversations.listForUser({ cargo_nivel: 3, id: 'system_sla' }, {});
    for (const c of (all || [])) {
      trackConversation(c);
    }
  } catch (err) {
    const msg = err && err.message ? String(err.message) : '';
    if ((err && err.code === 8) || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('Quota exceeded')) {
      quotaBackoffUntil = Date.now() + QUOTA_BACKOFF_MS;
    }
  }
}

async function checkWaitingQueue({ db, io, now = Date.now() } = {}) {
  if (!db || now < quotaBackoffUntil) return { checked: 0, alerted: 0 };

  let cfg;
  try {
    cfg = await reputationService.getConfig(db);
  } catch (err) {
    return { checked: 0, alerted: 0 };
  }
  if (!cfg.sla_enabled) return { checked: 0, alerted: 0, disabled: true };

  // Respeita horário comercial quando configurado
  if (cfg.sla_respect_business_hours && db.automationSettings && typeof db.automationSettings.get === 'function') {
    try {
      const autoSettings = await db.automationSettings.get();
      if (autoSettings && autoSettings.horario_atendimento && autoSettings.horario_atendimento.ativo) {
        if (typeof isWithinBusinessHours === 'function' && !isWithinBusinessHours(autoSettings.horario_atendimento, new Date(now))) {
          return { checked: 0, alerted: 0, outsideBusinessHours: true };
        }
      }
    } catch (e) { /* segue sem bloquear */ }
  }

  const waitMs = cfg.sla_wait_minutes * 60 * 1000;
  const repeatMs = cfg.sla_repeat_minutes * 60 * 1000;
  const escalateMs = cfg.sla_escalate_minutes * 60 * 1000;

  let checked = 0;
  let alerted = 0;
  const overdueItems = [];

  for (const entry of waitingMap.values()) {
    checked += 1;
    const elapsedMs = Math.max(0, now - entry.waitingSince);
    if (elapsedMs < waitMs) continue;

    const severity = elapsedMs >= escalateMs ? 'critical' : 'warning';
    const waitingMinutes = Math.max(1, Math.floor(elapsedMs / 60000));
    overdueItems.push({ conversationId: entry.id, waitingMinutes, severity });

    const escalatedNow = severity === 'critical' && entry.severity !== 'critical';
    const dueRepeat = !entry.lastAlertAt || (now - entry.lastAlertAt) >= repeatMs;
    if (!dueRepeat && !escalatedNow) continue;

    entry.lastAlertAt = now;
    entry.alertCount += 1;
    entry.severity = severity;

    const payload = {
      conversationId: entry.id,
      contactName: entry.contactName,
      channel: entry.channel,
      departamento_id: entry.departamento_id,
      status: entry.status,
      waitingMinutes,
      severity,
      alertCount: entry.alertCount,
      overdueTotal: overdueItems.length,
      timestamp: now,
    };

    emitSlaAlertToAuthorizedSockets(io, entry, payload);
    alerted += 1;
  }

  return { checked, alerted, overdueCount: overdueItems.length };
}

function startSlaMonitor({ db, io }) {
  stopSlaMonitor();
  monitorDeps = { db, io };
  hydrateFromDb(db).catch(() => {});
  monitorTimer = setInterval(() => {
    if (!monitorDeps) return;
    checkWaitingQueue(monitorDeps).catch((err) => {
      console.warn('[sla-monitor] Erro no ciclo:', err && err.message ? err.message : err);
    });
  }, CHECK_INTERVAL_MS);
  if (monitorTimer && typeof monitorTimer.unref === 'function') {
    monitorTimer.unref();
  }
}

function stopSlaMonitor() {
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
  monitorDeps = null;
}

module.exports = {
  trackConversation,
  untrackConversation,
  clearAll,
  isWaitingForHuman,
  getWaitingSnapshot,
  checkWaitingQueue,
  hydrateFromDb,
  startSlaMonitor,
  stopSlaMonitor,
};
