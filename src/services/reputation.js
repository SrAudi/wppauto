'use strict';

/**
 * services/reputation.js — Sistema de Reputação de Atendentes com IA Humanizada (Ultra-Econômico).
 *
 * Economia de tokens (Gemini) e Cloud Firestore (Spark Free Tier):
 *  - Dispara de forma assíncrona ao encerrar atendimento humano (não trava o /close).
 *  - Filtro de elegibilidade: ignora grupos, chats sem atendente humano e conversas com < min_human_messages.
 *  - Modelo fixo econômico (gemini-3.5-flash-lite), zero mídias/base64, máx. 12 msgs truncadas em 160 chars,
 *    Structured Output JSON compacto (maxOutputTokens: 280).
 *  - Controle de teto diário (daily_ai_limit) e taxa de amostragem (sample_rate) com fallback determinístico (0 tokens).
 *  - Reaproveita mensagens do cache LRU (0 leituras extras) e salva em 1 único batch.commit() (2 escritas).
 */

const CONFIG_KEY = 'reputation_sla';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const ECONOMIC_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = 'gemini-flash-lite-latest';

const DEFAULT_REPUTATION_SLA_CONFIG = {
  reputation_enabled: true,
  reputation_use_ai: true,
  min_human_messages: 2,
  sample_rate: 100,        // 100%, 50% ou 25%
  daily_ai_limit: 60,      // teto diário de chamadas IA para reputação
  sla_enabled: true,
  sla_wait_minutes: 5,     // 1º alerta ao atendente após 5 min sem resposta
  sla_repeat_minutes: 3,   // repete alerta a cada 3 min enquanto ninguém assumir
  sla_escalate_minutes: 10,// escala alerta crítico para Gestores/Admins após 10 min
  sla_respect_business_hours: true,
};

const REPUTATION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    score: { type: 'INTEGER' },
    cordialidade: { type: 'INTEGER' },
    clareza: { type: 'INTEGER' },
    resolucao: { type: 'INTEGER' },
    agilidade: { type: 'INTEGER' },
    classificacao: { type: 'STRING', enum: ['excelente', 'bom', 'atencao', 'critico'] },
    resumo: { type: 'STRING' },
    pontos_fortes: { type: 'ARRAY', items: { type: 'STRING' } },
    pontos_melhoria: { type: 'ARRAY', items: { type: 'STRING' } },
    alerta_conduta: { type: 'BOOLEAN' },
    alerta_motivo: { type: 'STRING' },
  },
  required: ['score', 'cordialidade', 'clareza', 'resolucao', 'agilidade', 'classificacao', 'resumo', 'pontos_fortes', 'pontos_melhoria', 'alerta_conduta'],
};

let dailyCounter = { dateKey: '', count: 0 };

function getTodayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getDailyAiUsage() {
  const today = getTodayKey();
  if (dailyCounter.dateKey !== today) {
    dailyCounter = { dateKey: today, count: 0 };
  }
  return dailyCounter.count;
}

function incrementDailyAiUsage() {
  const today = getTodayKey();
  if (dailyCounter.dateKey !== today) {
    dailyCounter = { dateKey: today, count: 0 };
  }
  dailyCounter.count += 1;
  return dailyCounter.count;
}

function resetDailyAiUsageForTest() {
  dailyCounter = { dateKey: '', count: 0 };
}

function normalizeConfig(raw = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const clampInt = (v, min, max, def) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  const rawSample = Number(src.sample_rate);
  const sampleRate = [25, 50, 100].includes(rawSample) ? rawSample : DEFAULT_REPUTATION_SLA_CONFIG.sample_rate;
  return {
    reputation_enabled: src.reputation_enabled !== undefined ? Boolean(src.reputation_enabled) : DEFAULT_REPUTATION_SLA_CONFIG.reputation_enabled,
    reputation_use_ai: src.reputation_use_ai !== undefined ? Boolean(src.reputation_use_ai) : DEFAULT_REPUTATION_SLA_CONFIG.reputation_use_ai,
    min_human_messages: clampInt(src.min_human_messages, 1, 10, DEFAULT_REPUTATION_SLA_CONFIG.min_human_messages),
    sample_rate: sampleRate,
    daily_ai_limit: clampInt(src.daily_ai_limit, 0, 500, DEFAULT_REPUTATION_SLA_CONFIG.daily_ai_limit),
    sla_enabled: src.sla_enabled !== undefined ? Boolean(src.sla_enabled) : DEFAULT_REPUTATION_SLA_CONFIG.sla_enabled,
    sla_wait_minutes: clampInt(src.sla_wait_minutes, 1, 120, DEFAULT_REPUTATION_SLA_CONFIG.sla_wait_minutes),
    sla_repeat_minutes: clampInt(src.sla_repeat_minutes, 1, 60, DEFAULT_REPUTATION_SLA_CONFIG.sla_repeat_minutes),
    sla_escalate_minutes: clampInt(src.sla_escalate_minutes, 2, 240, DEFAULT_REPUTATION_SLA_CONFIG.sla_escalate_minutes),
    sla_respect_business_hours: src.sla_respect_business_hours !== undefined ? Boolean(src.sla_respect_business_hours) : DEFAULT_REPUTATION_SLA_CONFIG.sla_respect_business_hours,
  };
}

async function getConfig(db) {
  try {
    const raw = await db.channelConfigs.get(CONFIG_KEY);
    return normalizeConfig(raw || {});
  } catch (e) {
    return { ...DEFAULT_REPUTATION_SLA_CONFIG };
  }
}

async function saveConfig(db, patch = {}) {
  const current = await getConfig(db);
  const next = normalizeConfig({ ...current, ...(patch || {}) });
  // Garante escalonamento >= tempo inicial de alerta
  if (next.sla_escalate_minutes < next.sla_wait_minutes) {
    next.sla_escalate_minutes = next.sla_wait_minutes + 5;
  }
  await db.channelConfigs.set(CONFIG_KEY, next);
  return next;
}

function classifyScore(score) {
  const n = Number(score) || 0;
  if (n >= 85) return 'excelente';
  if (n >= 70) return 'bom';
  if (n >= 50) return 'atencao';
  return 'critico';
}

/**
 * Comprime a conversa para gastar o mínimo de tokens:
 *  - No máximo 12 mensagens recentes
 *  - Cada mensagem truncada em 160 chars
 *  - Zero mídia/base64 (substituído por marcador curto)
 */
function buildCompactTranscript(messages = [], { maxMessages = 12, maxCharsPerMessage = 160 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const relevant = list
    .filter((m) => m && !m.is_automation)
    .slice(-maxMessages);

  return relevant.map((m) => {
    const role = m.direction === 'incoming' ? 'C' : 'A';
    const type = String(m.type || 'text').toLowerCase();
    let body = String(m.body || '').replace(/\s+/g, ' ').trim();
    if (!body && type !== 'text') {
      body = `[${type}]`;
    } else if (type !== 'text' && body) {
      body = `[${type}] ${body}`;
    }
    if (body.length > maxCharsPerMessage) {
      body = body.slice(0, maxCharsPerMessage - 1) + '…';
    }
    return `${role}: ${body || '(vazio)'}`;
  }).join('\n');
}

function computeObjectiveMetrics(conversation, messages = [], slaWaitMinutes = 5) {
  const list = Array.isArray(messages) ? messages : [];
  const incoming = list.filter((m) => m && m.direction === 'incoming');
  const humanOut = list.filter((m) => m && m.direction === 'outgoing' && !m.is_automation);

  let firstResponseSec = null;
  if (incoming.length > 0 && humanOut.length > 0) {
    const firstInTs = Number(incoming[0].criado_em) || 0;
    const firstReply = humanOut.find((m) => (Number(m.criado_em) || 0) >= firstInTs);
    if (firstInTs > 0 && firstReply && Number(firstReply.criado_em) >= firstInTs) {
      firstResponseSec = Math.round((Number(firstReply.criado_em) - firstInTs) / 1000);
    }
  }

  const startTs = Number(conversation && conversation.criado_em) || (incoming[0] ? Number(incoming[0].criado_em) : Date.now());
  const endTs = Number(conversation && conversation.fechado_em) || Date.now();
  const durationMin = Math.max(1, Math.round(Math.max(0, endTs - startTs) / 60000));
  const slaBreached = firstResponseSec !== null && firstResponseSec > (slaWaitMinutes * 60);

  return {
    incomingCount: incoming.length,
    humanOutCount: humanOut.length,
    firstResponseSec,
    durationMin,
    slaBreached,
  };
}

function buildDeterministicEvaluation(metrics) {
  let agilidade = 90;
  if (metrics.firstResponseSec !== null) {
    if (metrics.firstResponseSec <= 120) agilidade = 95;
    else if (metrics.firstResponseSec <= 300) agilidade = 85;
    else if (metrics.firstResponseSec <= 600) agilidade = 68;
    else agilidade = 48;
  }
  const cordialidade = 80;
  const clareza = 80;
  const resolucao = 82;
  const score = Math.round((agilidade + cordialidade + clareza + resolucao) / 4);
  return {
    score,
    cordialidade,
    clareza,
    resolucao,
    agilidade,
    classificacao: classifyScore(score),
    resumo: metrics.slaBreached
      ? `Atendimento encerrado com demora inicial (${Math.round((metrics.firstResponseSec || 0) / 60)} min para 1ª resposta).`
      : 'Atendimento encerrado dentro do tempo esperado (avaliação métrica automática).',
    pontos_fortes: metrics.slaBreached ? ['Atendimento concluído'] : ['Agilidade no retorno', 'Atendimento concluído'],
    pontos_melhoria: metrics.slaBreached ? ['Reduzir tempo de 1ª resposta'] : [],
    alerta_conduta: false,
    alerta_motivo: null,
    source: 'deterministic',
  };
}

async function resolveGeminiApiKey(db) {
  try {
    const aiCfg = await db.channelConfigs.get('gemini_copilot');
    if (aiCfg && typeof aiCfg.api_key === 'string' && aiCfg.api_key.trim()) {
      return aiCfg.api_key.trim();
    }
    if (aiCfg && aiCfg.use_env_key === false) return '';
  } catch (e) { /* ignora */ }
  return String(process.env.GEMINI_API_KEY || '').trim();
}

async function callGeminiReputation({ apiKey, transcript, metrics, fetchImpl = fetch }) {
  const prompt = [
    'Avalie o comportamento do atendente (A) ao cliente (C) nesta conversa encerrada. Seja objetivo e justo.',
    `Métricas: 1a_resposta=${metrics.firstResponseSec != null ? metrics.firstResponseSec + 's' : 'n/d'}, duracao=${metrics.durationMin}min, estouro_sla=${metrics.slaBreached ? 'sim' : 'nao'}.`,
    'Conversa:',
    transcript,
  ].join('\n');

  const body = {
    system_instruction: {
      parts: [{
        text: 'Você é um supervisor de qualidade de atendimento. Analise cordialidade, clareza, resolução e agilidade do atendente (A). Retorne APENAS JSON conforme o schema. Marque alerta_conduta=true apenas se houver grosseria, impaciência evidente, abandono ou informação claramente inadequada.',
      }],
    },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 280,
      responseMimeType: 'application/json',
      responseSchema: REPUTATION_SCHEMA,
    },
  };

  const modelsToTry = [ECONOMIC_MODEL, FALLBACK_MODEL];
  let lastErr = null;
  for (const model of modelsToTry) {
    try {
      const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        lastErr = new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 120)}`);
        if (res.status === 503 || res.status === 404 || res.status === 429) continue;
        throw lastErr;
      }
      const data = await res.json();
      const rawText = data
        && data.candidates
        && data.candidates[0]
        && data.candidates[0].content
        && Array.isArray(data.candidates[0].content.parts)
        ? data.candidates[0].content.parts.map((p) => p.text || '').join('').trim()
        : '';
      if (!rawText) throw new Error('Resposta vazia do Gemini');
      const parsed = JSON.parse(rawText);
      const clamp = (v, fallback) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : fallback;
      };
      const score = clamp(parsed.score, 75);
      return {
        score,
        cordialidade: clamp(parsed.cordialidade, score),
        clareza: clamp(parsed.clareza, score),
        resolucao: clamp(parsed.resolucao, score),
        agilidade: clamp(parsed.agilidade, score),
        classificacao: ['excelente', 'bom', 'atencao', 'critico'].includes(parsed.classificacao)
          ? parsed.classificacao
          : classifyScore(score),
        resumo: String(parsed.resumo || 'Atendimento avaliado pela IA.').slice(0, 220),
        pontos_fortes: Array.isArray(parsed.pontos_fortes) ? parsed.pontos_fortes.slice(0, 2).map((s) => String(s).slice(0, 60)) : [],
        pontos_melhoria: Array.isArray(parsed.pontos_melhoria) ? parsed.pontos_melhoria.slice(0, 2).map((s) => String(s).slice(0, 60)) : [],
        alerta_conduta: Boolean(parsed.alerta_conduta),
        alerta_motivo: parsed.alerta_conduta ? String(parsed.alerta_motivo || 'Conduta sinalizada pela IA').slice(0, 160) : null,
        source: 'ai',
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Falha ao avaliar reputação via Gemini');
}

function emitReputationUpdated(io, payload) {
  if (!io || !io.sockets || !io.sockets.sockets) return;
  for (const socket of io.sockets.sockets.values()) {
    const u = socket && socket.user;
    if (!u) continue;
    const perms = Array.isArray(u.permissions) ? u.permissions : [];
    const allowed = Number(u.cargo_nivel) >= 2 || perms.includes('reputation.view');
    if (allowed) {
      socket.emit('reputation:updated', payload);
    }
  }
}

/**
 * Avalia um atendimento humano recém-encerrado e grava resultado + agregação no usuário.
 */
async function evaluateClosedConversation({ conversation, closedBy, db, io = null, fetchImpl = fetch, randomFn = Math.random }) {
  if (!conversation || !conversation.id || !db) return { skipped: true, reason: 'invalid_input' };
  if (conversation.is_group) return { skipped: true, reason: 'group_ignored' };

  const agentId = conversation.assigned_user_id ? String(conversation.assigned_user_id).trim() : '';
  if (!agentId) return { skipped: true, reason: 'no_human_agent' };

  const cfg = await getConfig(db);
  if (!cfg.reputation_enabled) return { skipped: true, reason: 'disabled' };

  // Evita avaliar 2x a mesma conversa
  if (db.agentEvaluations && typeof db.agentEvaluations.hasForConversation === 'function') {
    const already = await db.agentEvaluations.hasForConversation(conversation.id);
    if (already) return { skipped: true, reason: 'already_evaluated' };
  }

  // Reaproveita cache LRU de mensagens (0 leituras extras na imensa maioria dos casos!)
  const messages = await db.messages.listByConversation(conversation.id);
  const metrics = computeObjectiveMetrics(conversation, messages, cfg.sla_wait_minutes);

  if (metrics.humanOutCount < cfg.min_human_messages || metrics.incomingCount < 1) {
    return { skipped: true, reason: 'insufficient_human_messages', metrics };
  }

  // Decide se usa IA (respeitando flag, chave, amostragem e teto diário) ou fallback determinístico (0 tokens)
  let evalResult = null;
  const apiKey = cfg.reputation_use_ai ? await resolveGeminiApiKey(db) : '';
  const withinDailyCap = cfg.daily_ai_limit === 0 || getDailyAiUsage() < cfg.daily_ai_limit;
  const passedSampling = cfg.sample_rate >= 100 || (randomFn() * 100) < cfg.sample_rate;

  if (cfg.reputation_use_ai && apiKey && withinDailyCap && passedSampling) {
    const transcript = buildCompactTranscript(messages);
    try {
      evalResult = await callGeminiReputation({ apiKey, transcript, metrics, fetchImpl });
      incrementDailyAiUsage();
    } catch (err) {
      console.warn('[reputation] Fallback determinístico após falha Gemini:', err && err.message ? err.message : err);
      evalResult = buildDeterministicEvaluation(metrics);
    }
  } else {
    evalResult = buildDeterministicEvaluation(metrics);
  }

  const saved = await db.agentEvaluations.recordEvaluationAndAggregate({
    userId: agentId,
    evaluation: {
      ...evalResult,
      conversation_id: String(conversation.id),
      user_nome: conversation.assigned_user_nome || (closedBy && String(closedBy.id) === agentId ? closedBy.nome : ''),
      contact_name: conversation.contato_nome || conversation.telefone || conversation.wa_id || 'Cliente',
      channel: conversation.channel || 'whatsapp',
      departamento_id: conversation.departamento_id || null,
      first_response_sec: metrics.firstResponseSec,
      duration_min: metrics.durationMin,
      sla_breached: metrics.slaBreached,
      evaluated_at: Date.now(),
    },
  });

  if (saved && io) {
    emitReputationUpdated(io, {
      userId: agentId,
      evaluation: saved,
      reputation: saved.reputation,
    });
  }

  return { skipped: false, evaluation: saved };
}

module.exports = {
  CONFIG_KEY,
  DEFAULT_REPUTATION_SLA_CONFIG,
  REPUTATION_SCHEMA,
  normalizeConfig,
  getConfig,
  saveConfig,
  classifyScore,
  buildCompactTranscript,
  computeObjectiveMetrics,
  buildDeterministicEvaluation,
  callGeminiReputation,
  evaluateClosedConversation,
  getDailyAiUsage,
  resetDailyAiUsageForTest,
};
