'use strict';

/**
 * utils/dashboard-metrics.js — Motor puro de métricas operacionais do Dashboard.
 *
 * Calcula sem índices compostos do Firestore:
 *  - Volume de conversas pendentes, em triagem, em atendimento e tempo médio de espera na fila
 *  - Tempo médio de 1ª resposta (geral e por departamento)
 *  - Ranking de atendimento da equipe (em atendimento agora, resolvidas, msgs e agilidade)
 *  - Impacto da IA Humanizada & Automações: Taxa de Resolução Automática e Taxa de Transbordo
 *  - Fluxo de mensagens por canal (WhatsApp, Instagram, Facebook, OLX) e por departamento
 *  - Horários de pico (histograma 00h–23h no fuso America/Sao_Paulo)
 */

const PERIOD_MS = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
  all: 0,
};

const CHANNEL_META = [
  { channel: 'whatsapp', label: 'WhatsApp' },
  { channel: 'instagram', label: 'Instagram' },
  { channel: 'facebook', label: 'Facebook' },
  { channel: 'olx', label: 'OLX' },
];

const MAX_RESPONSE_SAMPLE_MS = 7 * 24 * 60 * 60 * 1000;

function normalizePeriod(raw) {
  const p = String(raw || 'all').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PERIOD_MS, p) ? p : 'all';
}

function getHourInTimezone(timestampMs, timeZone = 'America/Sao_Paulo') {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      hour12: false,
    });
    const parts = fmt.formatToParts(new Date(timestampMs));
    const hPart = parts.find((p) => p.type === 'hour');
    const h = hPart ? Number(hPart.value) : new Date(timestampMs).getHours();
    return Number.isFinite(h) ? (h === 24 ? 0 : Math.max(0, Math.min(23, h))) : 0;
  } catch (e) {
    const h = new Date(timestampMs).getHours();
    return Math.max(0, Math.min(23, h));
  }
}

function defaultResolveStatus(c = {}) {
  const raw = String((c && c.status) || 'pendente');
  if (raw === 'resolvida') return 'resolvida';
  const hasAgent = c && c.assigned_user_id != null && String(c.assigned_user_id).trim() !== '';
  if (raw === 'aguardando_resposta') return hasAgent ? 'em_atendimento' : 'aguardando_resposta';
  const byAiOrAuto = Boolean(c && (c.ai_auto_reply || (c.triage_state && c.triage_state.active)));
  if (byAiOrAuto && !hasAgent) return 'em_triagem';
  if (raw === 'em_atendimento') return hasAgent ? 'em_atendimento' : (byAiOrAuto ? 'em_triagem' : 'pendente');
  if (raw === 'em_triagem') return hasAgent ? 'em_atendimento' : (byAiOrAuto ? 'em_triagem' : 'pendente');
  return raw;
}

function avg(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const sum = arr.reduce((acc, v) => acc + v, 0);
  return Math.round(sum / arr.length);
}

function roundPct(num, den) {
  if (!den || den <= 0) return 0;
  return Math.round((num / den) * 1000) / 10;
}

function computeDashboardMetrics({
  conversations = [],
  messages = [],
  users = [],
  departments = [],
  assignmentHistory = [],
  automationLogs = [],
  period = 'all',
  now = Date.now(),
  timeZone = 'America/Sao_Paulo',
  resolveEffectiveStatus = defaultResolveStatus,
} = {}) {
  const safePeriod = normalizePeriod(period);
  const periodDuration = PERIOD_MS[safePeriod];
  const cutoffMs = periodDuration > 0 ? (now - periodDuration) : 0;
  const cutoff24h = now - PERIOD_MS['24h'];

  const nonGroupConvs = (Array.isArray(conversations) ? conversations : [])
    .filter((c) => c && !c.is_group);

  // Filtra conversas pelo período (mantém sempre conversas abertas visíveis na fila operacional)
  const convsInPeriod = safePeriod === 'all'
    ? nonGroupConvs
    : nonGroupConvs.filter((c) => {
      const st = resolveEffectiveStatus(c);
      if (st !== 'resolvida') return true;
      const ts = Number(c.ultimo_atendimento_em || c.fechado_em || c.criado_em || 0);
      return ts >= cutoffMs;
    });

  const validConvIds = new Set(convsInPeriod.map((c) => String(c.id || '')).filter(Boolean));
  const convById = new Map();
  for (const c of convsInPeriod) {
    if (c && c.id != null) convById.set(String(c.id), c);
  }

  const allMsgs = Array.isArray(messages) ? messages : [];
  const msgsInPeriod = safePeriod === 'all'
    ? allMsgs
    : allMsgs.filter((m) => m && Number(m.criado_em || 0) >= cutoffMs);

  // Agrupa mensagens por conversa (ordenadas cronologicamente)
  const msgsByConv = new Map();
  for (const m of allMsgs) {
    if (!m || m.conversation_id == null) continue;
    const cid = String(m.conversation_id);
    if (validConvIds.size > 0 && !validConvIds.has(cid)) continue;
    if (!msgsByConv.has(cid)) msgsByConv.set(cid, []);
    msgsByConv.get(cid).push(m);
  }
  for (const list of msgsByConv.values()) {
    list.sort((a, b) => Number(a.criado_em || 0) - Number(b.criado_em || 0));
  }

  // Agrupa histórico de atribuição e logs de automação por conversa
  const historyByConv = new Map();
  for (const h of (Array.isArray(assignmentHistory) ? assignmentHistory : [])) {
    if (!h || h.conversation_id == null) continue;
    const cid = String(h.conversation_id);
    if (!historyByConv.has(cid)) historyByConv.set(cid, []);
    historyByConv.get(cid).push(h);
  }

  const autoLogConvIds = new Set();
  for (const l of (Array.isArray(automationLogs) ? automationLogs : [])) {
    if (!l || l.conversation_id == null) continue;
    if (safePeriod !== 'all' && Number(l.criado_em || 0) < cutoffMs) continue;
    autoLogConvIds.add(String(l.conversation_id));
  }

  // 1. Status + Fila + Tempo de espera + 1ª Resposta
  const statusCounts = new Map();
  const activeAgents = new Set();
  const pendingWaitSamples = [];
  let maiorEsperaFilaMs = 0;
  let emTriagemIA = 0;
  let emTriagemAutomacao = 0;
  const firstResponseSamples = [];
  const deptFirstResponse = new Map();

  // Mapas de departamentos e canais
  const deptStatsMap = new Map();
  for (const d of (Array.isArray(departments) ? departments : [])) {
    if (!d || d.id == null) continue;
    deptStatsMap.set(String(d.id), {
      id: String(d.id),
      nome: d.nome || String(d.id),
      total: 0,
      pendentes: 0,
      aguardandoResposta: 0,
      emTriagem: 0,
      emAtendimento: 0,
      resolvidas: 0,
      tempoMedioPrimeiraRespostaMs: null,
    });
  }

  const channelMap = new Map();
  for (const cm of CHANNEL_META) {
    channelMap.set(cm.channel, {
      channel: cm.channel,
      label: cm.label,
      conversas: 0,
      mensagens: 0,
      recebidas: 0,
      enviadas: 0,
      pct: 0,
    });
  }

  // IA & Automações (Resolução vs Transbordo)
  let totalAutomatizadas = 0;
  let totalIA = 0;
  let totalAutomacaoRegras = 0;
  let resolvidasSemHumano = 0;
  let transbordadas = 0;
  let emTriagemAgora = 0;
  const triagemDurationSamples = [];

  // Ranking por usuário
  const userStatsMap = new Map();
  const activeUsersList = (Array.isArray(users) ? users : []).filter((u) => u && Boolean(u.ativo));
  for (const u of activeUsersList) {
    const uid = String(u.id || u.uid || '');
    if (!uid) continue;
    userStatsMap.set(uid, {
      id: uid,
      nome: u.nome || u.email || 'Atendente',
      departamento_id: u.departamento_id || null,
      emAtendimento: 0,
      resolvidas: 0,
      mensagensEnviadas: 0,
      _convIds: new Set(),
      _responseSamples: [],
    });
  }

  for (const c of convsInPeriod) {
    const cid = c.id != null ? String(c.id) : '';
    const st = resolveEffectiveStatus(c);
    statusCounts.set(st, (statusCounts.get(st) || 0) + 1);

    const hasAgent = c.assigned_user_id != null && String(c.assigned_user_id).trim() !== '';
    if (hasAgent) {
      activeAgents.add(String(c.assigned_user_id));
    }

    // Departamento
    const deptKey = c.departamento_id != null ? String(c.departamento_id) : 'sem_setor';
    if (!deptStatsMap.has(deptKey)) {
      deptStatsMap.set(deptKey, {
        id: deptKey,
        nome: deptKey === 'sem_setor' ? 'Sem departamento' : deptKey,
        total: 0,
        pendentes: 0,
        aguardandoResposta: 0,
        emTriagem: 0,
        emAtendimento: 0,
        resolvidas: 0,
        tempoMedioPrimeiraRespostaMs: null,
      });
    }
    const dStat = deptStatsMap.get(deptKey);
    dStat.total += 1;
    if (st === 'pendente') dStat.pendentes += 1;
    else if (st === 'aguardando_resposta') dStat.aguardandoResposta += 1;
    else if (st === 'em_triagem') dStat.emTriagem += 1;
    else if (st === 'em_atendimento') dStat.emAtendimento += 1;
    else if (st === 'resolvida') dStat.resolvidas += 1;

    // Canal
    const chKey = channelMap.has(String(c.channel || 'whatsapp').toLowerCase())
      ? String(c.channel || 'whatsapp').toLowerCase()
      : 'whatsapp';
    channelMap.get(chKey).conversas += 1;

    // Triagem origem
    if (st === 'em_triagem') {
      if (c.ai_auto_reply) emTriagemIA += 1;
      else emTriagemAutomacao += 1;
    }

    const convMsgs = cid ? (msgsByConv.get(cid) || []) : [];

    // Tempo de espera na fila (conversas pendentes ou aguardando resposta humana)
    if (st === 'pendente' || st === 'aguardando_resposta') {
      let waitStart = Number(c.last_customer_message_at || c.ultimo_atendimento_em || c.criado_em || 0);
      if (convMsgs.length > 0) {
        // Procura a 1ª mensagem incoming sem resposta posterior
        let lastOutIdx = -1;
        for (let i = convMsgs.length - 1; i >= 0; i -= 1) {
          if (convMsgs[i].direction === 'outgoing') { lastOutIdx = i; break; }
        }
        const firstUnansweredIn = convMsgs.slice(lastOutIdx + 1).find((m) => m.direction === 'incoming');
        if (firstUnansweredIn && Number(firstUnansweredIn.criado_em || 0) > 0) {
          waitStart = Number(firstUnansweredIn.criado_em);
        }
      }
      if (waitStart > 0 && now >= waitStart) {
        const waitMs = now - waitStart;
        pendingWaitSamples.push(waitMs);
        if (waitMs > maiorEsperaFilaMs) maiorEsperaFilaMs = waitMs;
      }
    }

    // 1ª resposta + métricas de atendente + métricas de IA/Automações
    let firstIncomingAt = null;
    let firstOutgoingAt = null;
    let firstAutoAt = null;
    let firstHumanAt = null;
    let hasAiMsg = Boolean(c.ai_auto_reply);
    let hasAutoRuleMsg = Boolean(c.triage_state && c.triage_state.active) || (cid && autoLogConvIds.has(cid));
    let hasHumanMsg = false;
    let lastHumanUserId = hasAgent ? String(c.assigned_user_id) : null;

    let lastIncomingTs = null;
    for (const m of convMsgs) {
      const ts = Number(m.criado_em || 0);
      if (m.direction === 'incoming') {
        if (firstIncomingAt === null && ts > 0) firstIncomingAt = ts;
        if (ts > 0) lastIncomingTs = ts;
      } else if (m.direction === 'outgoing') {
        if (firstOutgoingAt === null && firstIncomingAt !== null && ts >= firstIncomingAt) {
          firstOutgoingAt = ts;
        }
        if (m.is_automation) {
          if (m.automation_id === 'ai_copilot_auto') hasAiMsg = true;
          else hasAutoRuleMsg = true;
          if (firstAutoAt === null && ts > 0) firstAutoAt = ts;
        } else if (m.user_id != null && String(m.user_id).trim() !== '') {
          const uid = String(m.user_id);
          hasHumanMsg = true;
          lastHumanUserId = uid;
          if (firstHumanAt === null && ts > 0) firstHumanAt = ts;
          const uStat = userStatsMap.get(uid);
          if (uStat) {
            uStat._convIds.add(cid);
            if (lastIncomingTs !== null && ts >= lastIncomingTs && (ts - lastIncomingTs) <= MAX_RESPONSE_SAMPLE_MS) {
              uStat._responseSamples.push(ts - lastIncomingTs);
              lastIncomingTs = null;
            }
          }
        }
      }
    }

    if (firstIncomingAt !== null && firstOutgoingAt !== null) {
      const delta = firstOutgoingAt - firstIncomingAt;
      if (delta >= 0 && delta <= MAX_RESPONSE_SAMPLE_MS) {
        firstResponseSamples.push(delta);
        if (!deptFirstResponse.has(deptKey)) deptFirstResponse.set(deptKey, []);
        deptFirstResponse.get(deptKey).push(delta);
      }
    }

    // Ranking da equipe (atribuídas agora + resolvidas)
    if (st === 'em_atendimento' && hasAgent) {
      const uStat = userStatsMap.get(String(c.assigned_user_id));
      if (uStat) {
        uStat.emAtendimento += 1;
        if (cid) uStat._convIds.add(cid);
      }
    }
    const convHistory = cid ? (historyByConv.get(cid) || []) : [];
    const hadHumanAssign = convHistory.some((h) => h && h.user_id != null && (h.action === 'assumir' || h.action === 'transferir'));
    if (!lastHumanUserId && convHistory.length > 0) {
      const lastAssign = [...convHistory].sort((a, b) => Number(b.criado_em || 0) - Number(a.criado_em || 0))[0];
      if (lastAssign && lastAssign.user_id != null) lastHumanUserId = String(lastAssign.user_id);
    }
    if (st === 'resolvida' && lastHumanUserId) {
      const uStat = userStatsMap.get(lastHumanUserId);
      if (uStat) {
        uStat.resolvidas += 1;
        if (cid) uStat._convIds.add(cid);
      }
    }

    // Taxa de Resolução e Taxa de Transbordo (IA + Automações)
    const wasAutomated = hasAiMsg || hasAutoRuleMsg;
    if (wasAutomated) {
      totalAutomatizadas += 1;
      if (hasAiMsg) totalIA += 1;
      if (hasAutoRuleMsg) totalAutomacaoRegras += 1;
      const teveHumano = hasAgent || hasHumanMsg || hadHumanAssign;
      if (teveHumano) {
        transbordadas += 1;
        if (firstAutoAt !== null && firstHumanAt !== null && firstHumanAt >= firstAutoAt && (firstHumanAt - firstAutoAt) <= MAX_RESPONSE_SAMPLE_MS) {
          triagemDurationSamples.push(firstHumanAt - firstAutoAt);
        }
      } else if (st === 'resolvida') {
        resolvidasSemHumano += 1;
        const endTs = Number(c.fechado_em || c.ultimo_atendimento_em || 0);
        if (firstAutoAt !== null && endTs >= firstAutoAt && (endTs - firstAutoAt) <= MAX_RESPONSE_SAMPLE_MS) {
          triagemDurationSamples.push(endTs - firstAutoAt);
        }
      } else if (st === 'em_triagem') {
        emTriagemAgora += 1;
      }
    }
  }

  // 2. Mensagens por canal, por hora (horários de pico), por atendente e IA/Automação
  const horariosPico = Array.from({ length: 24 }, (_, h) => ({
    hora: h,
    label: `${String(h).padStart(2, '0')}h`,
    recebidas: 0,
    enviadas: 0,
    total: 0,
  }));

  let mensagensHoje = 0;
  let mensagensIA = 0;
  let mensagensAutomacao = 0;
  let totalMsgsCanal = 0;

  for (const m of allMsgs) {
    if (!m) continue;
    const ts = Number(m.criado_em || 0);
    if (ts >= cutoff24h) mensagensHoje += 1;
  }

  for (const m of msgsInPeriod) {
    if (!m) continue;
    const ts = Number(m.criado_em || 0);
    const conv = m.conversation_id != null ? convById.get(String(m.conversation_id)) : null;
    const rawCh = String(m.channel || (conv && conv.channel) || 'whatsapp').toLowerCase();
    const chKey = channelMap.has(rawCh) ? rawCh : 'whatsapp';
    const chObj = channelMap.get(chKey);
    chObj.mensagens += 1;
    totalMsgsCanal += 1;

    const hour = ts > 0 ? getHourInTimezone(ts, timeZone) : null;
    if (m.direction === 'incoming') {
      chObj.recebidas += 1;
      if (hour !== null) {
        horariosPico[hour].recebidas += 1;
        horariosPico[hour].total += 1;
      }
    } else if (m.direction === 'outgoing') {
      chObj.enviadas += 1;
      if (hour !== null) {
        horariosPico[hour].enviadas += 1;
        horariosPico[hour].total += 1;
      }
      if (m.is_automation) {
        if (m.automation_id === 'ai_copilot_auto') mensagensIA += 1;
        else mensagensAutomacao += 1;
      } else if (m.user_id != null) {
        const uStat = userStatsMap.get(String(m.user_id));
        if (uStat) uStat.mensagensEnviadas += 1;
      }
    }
  }

  const porCanal = Array.from(channelMap.values()).map((c) => ({
    ...c,
    pct: roundPct(c.mensagens, totalMsgsCanal),
  }));

  let picoHora = null;
  for (const slot of horariosPico) {
    if (slot.total > 0 && (!picoHora || slot.recebidas > picoHora.recebidas || (slot.recebidas === picoHora.recebidas && slot.total > picoHora.total))) {
      picoHora = { hora: slot.hora, label: slot.label, recebidas: slot.recebidas, total: slot.total };
    }
  }

  const porDepartamento = Array.from(deptStatsMap.values())
    .map((d) => ({
      ...d,
      tempoMedioPrimeiraRespostaMs: avg(deptFirstResponse.get(d.id) || []),
    }))
    .filter((d) => d.total > 0 || d.id !== 'sem_setor')
    .sort((a, b) => b.total - a.total || a.nome.localeCompare(b.nome, 'pt-BR'));

  const rankingEquipe = Array.from(userStatsMap.values())
    .map((u) => ({
      id: u.id,
      nome: u.nome,
      departamento_id: u.departamento_id,
      emAtendimento: u.emAtendimento,
      resolvidas: u.resolvidas,
      totalAtendidas: u._convIds.size,
      mensagensEnviadas: u.mensagensEnviadas,
      tempoMedioRespostaMs: avg(u._responseSamples),
    }))
    .sort((a, b) => (
      b.resolvidas - a.resolvidas
      || b.emAtendimento - a.emAtendimento
      || b.mensagensEnviadas - a.mensagensEnviadas
      || a.nome.localeCompare(b.nome, 'pt-BR')
    ));

  return {
    period: safePeriod,
    // Campos legados preservados 100% para retrocompatibilidade
    totalConversas: convsInPeriod.length,
    porStatus: Array.from(statusCounts.entries()).map(([status, c]) => ({ status, c })),
    totalMensagens: msgsInPeriod.length,
    mensagensHoje,
    atendentesAtivos: activeAgents.size,
    totalUsuarios: activeUsersList.length,
    // Novos indicadores operacionais
    fila: {
      pendentes: statusCounts.get('pendente') || 0,
      aguardandoResposta: statusCounts.get('aguardando_resposta') || 0,
      emTriagem: statusCounts.get('em_triagem') || 0,
      emTriagemIA,
      emTriagemAutomacao,
      emAtendimento: statusCounts.get('em_atendimento') || 0,
      aguardandoCliente: statusCounts.get('aguardando_cliente') || 0,
      resolvidas: statusCounts.get('resolvida') || 0,
      tempoMedioEsperaFilaMs: avg(pendingWaitSamples),
      maiorEsperaFilaMs: maiorEsperaFilaMs > 0 ? maiorEsperaFilaMs : null,
      tempoMedioPrimeiraRespostaMs: avg(firstResponseSamples),
    },
    iaAutomacao: {
      totalAutomatizadas,
      totalIA,
      totalAutomacaoRegras,
      resolvidasSemHumano,
      transbordadas,
      emTriagemAgora,
      taxaResolucaoPct: roundPct(resolvidasSemHumano, totalAutomatizadas),
      taxaTransbordoPct: roundPct(transbordadas, totalAutomatizadas),
      mensagensIA,
      mensagensAutomacao,
      tempoMedioTriagemMs: avg(triagemDurationSamples),
    },
    rankingEquipe,
    porCanal,
    porDepartamento,
    horariosPico,
    picoHora,
  };
}

module.exports = {
  normalizePeriod,
  computeDashboardMetrics,
};
