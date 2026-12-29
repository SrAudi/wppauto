'use strict';

/**
 * utils/contact-engagement.js — Cálculo puro de sessões de atendimento,
 * níveis de engajamento (1 a 5) e séries temporais (30 dias / 6 meses)
 * para o perfil do contato.
 */

const SESSION_GAP_MS = 6 * 60 * 60 * 1000; // 6 horas entre acessos na mesma conversa

const LEVELS = [
  { number: 1, label: 'Novo', min: 0, nextAt: 2, color: '#94a3b8' },
  { number: 2, label: 'Ocasional', min: 2, nextAt: 5, color: '#60a5fa' },
  { number: 3, label: 'Recorrente', min: 5, nextAt: 10, color: '#a87ff0' },
  { number: 4, label: 'Frequente', min: 10, nextAt: 20, color: '#34d399' },
  { number: 5, label: 'VIP', min: 20, nextAt: null, color: '#fbbf24' },
];

const WEEKDAYS_PT = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
const MONTHS_SHORT_PT = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function toLocalDayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function toLocalMonthKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

function resolveLevel(totalSessions) {
  const count = Math.max(0, Math.floor(Number(totalSessions) || 0));
  let chosen = LEVELS[0];
  for (const lvl of LEVELS) {
    if (count >= lvl.min) {
      chosen = lvl;
    }
  }
  const nextLevel = LEVELS.find((l) => l.number === chosen.number + 1) || null;
  let progressPct = 100;
  let sessionsToNext = 0;

  if (chosen.nextAt !== null) {
    const span = Math.max(1, chosen.nextAt - chosen.min);
    progressPct = Math.max(0, Math.min(100, Math.round(((count - chosen.min) / span) * 100)));
    sessionsToNext = Math.max(0, chosen.nextAt - count);
  }

  return {
    number: chosen.number,
    label: chosen.label,
    color: chosen.color,
    current_sessions: count,
    min_sessions: chosen.min,
    next_level_at: chosen.nextAt,
    next_level_label: nextLevel ? nextLevel.label : null,
    progress_pct: progressPct,
    sessions_to_next: sessionsToNext,
  };
}

function buildSessions(messages = [], sessionGapMs = SESSION_GAP_MS) {
  const incoming = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.direction === 'incoming')
    .map((m) => ({
      conversation_id: m.conversation_id != null ? String(m.conversation_id) : null,
      ts: Number(m.criado_em || m.wa_timestamp || 0),
    }))
    .filter((m) => Number.isFinite(m.ts) && m.ts > 0)
    .sort((a, b) => a.ts - b.ts);

  const sessions = [];
  let prev = null;
  for (const msg of incoming) {
    const isNewConv = !prev || (msg.conversation_id && prev.conversation_id && msg.conversation_id !== prev.conversation_id);
    const isGapExceeded = !prev || (msg.ts - prev.ts) > sessionGapMs;
    if (isNewConv || isGapExceeded) {
      sessions.push({
        started_at: msg.ts,
        last_at: msg.ts,
        conversation_id: msg.conversation_id,
        messages_count: 1,
      });
    } else {
      const current = sessions[sessions.length - 1];
      current.last_at = msg.ts;
      current.messages_count += 1;
    }
    prev = msg;
  }

  return { incoming, sessions };
}

function buildSeries30d(sessions, nowTs) {
  const countsByDay = new Map();
  for (const s of sessions) {
    const key = toLocalDayKey(s.started_at);
    countsByDay.set(key, (countsByDay.get(key) || 0) + 1);
  }

  const base = new Date(nowTs);
  base.setHours(0, 0, 0, 0);

  const series = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(base.getTime() - i * 24 * 60 * 60 * 1000);
    const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    series.push({
      date: key,
      label: `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`,
      count: countsByDay.get(key) || 0,
    });
  }
  return series;
}

function buildSeries6m(sessions, nowTs) {
  const countsByMonth = new Map();
  for (const s of sessions) {
    const key = toLocalMonthKey(s.started_at);
    countsByMonth.set(key, (countsByMonth.get(key) || 0) + 1);
  }

  const nowDate = new Date(nowTs);
  const series = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(nowDate.getFullYear(), nowDate.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
    const yrShort = String(d.getFullYear()).slice(-2);
    series.push({
      month: key,
      label: `${MONTHS_SHORT_PT[d.getMonth()]}/${yrShort}`,
      count: countsByMonth.get(key) || 0,
    });
  }
  return series;
}

function computeContactEngagement({ messages = [], now = Date.now(), sessionGapMs = SESSION_GAP_MS } = {}) {
  const nowTs = Number(now) || Date.now();
  const { incoming, sessions } = buildSessions(messages, sessionGapMs);

  const weekdayCounts = [0, 0, 0, 0, 0, 0, 0];
  for (const s of sessions) {
    const wd = new Date(s.started_at).getDay();
    weekdayCounts[wd] += 1;
  }
  let peakWeekday = null;
  let peakCount = 0;
  weekdayCounts.forEach((cnt, idx) => {
    if (cnt > peakCount) {
      peakCount = cnt;
      peakWeekday = WEEKDAYS_PT[idx];
    }
  });

  const series30d = buildSeries30d(sessions, nowTs);
  const series6m = buildSeries6m(sessions, nowTs);
  const sessions30d = series30d.reduce((acc, p) => acc + p.count, 0);

  return {
    total_sessions: sessions.length,
    sessions_last_30d: sessions30d,
    total_incoming_messages: incoming.length,
    first_interaction_at: incoming.length ? incoming[0].ts : null,
    last_interaction_at: incoming.length ? incoming[incoming.length - 1].ts : null,
    peak_weekday: peakWeekday,
    level: resolveLevel(sessions.length),
    series_30d: series30d,
    series_6m: series6m,
  };
}

module.exports = {
  SESSION_GAP_MS,
  LEVELS,
  resolveLevel,
  buildSessions,
  computeContactEngagement,
};
