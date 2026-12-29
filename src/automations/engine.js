'use strict';

/**
 * automations/engine.js — Motor determinístico de automações por eventos e triagem multinível.
 *
 * Compartilhado integralmente entre execução em produção (Firestore + WhatsApp + Socket.IO)
 * e o simulador dry-run (POST /api/automations/simulate).
 */

const { sendAutomationText } = require('../utils/wa-send');
const { normalizeGlobalDelayMax, rollRandomDelay } = require('../utils/anti-ban-delay');
const presence = require('../utils/presence');

const VALID_EVENTS = ['first_message', 'triage_step', 'triage_reply', 'message_received', 'out_of_hours'];
const VALID_MATCH_TYPES = ['any', 'equals', 'contains', 'starts_with', 'menu_option', 'regex'];
const VALID_ACTION_TYPES = ['send_message', 'route_department', 'start_triage_menu', 'set_status', 'append_contact_note', 'activate_ai_copilot'];
const VALID_STATUSES = ['pendente', 'em_triagem', 'aguardando_resposta', 'aguardando_cliente', 'resolvida'];
const MAX_TRIAGE_DEPTH = 10;
const MAX_RULES_PER_MESSAGE = 3;
const MAX_REGEX_LENGTH = 200;
const MAX_ACTION_DELAY_SECONDS = 300;

function normalizeDelaySeconds(raw, errors = null, label = 'Ação') {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > MAX_ACTION_DELAY_SECONDS) {
    if (Array.isArray(errors)) {
      errors.push(`${label}: delay de envio deve ser entre 0 e ${MAX_ACTION_DELAY_SECONDS} segundos.`);
    }
    return 0;
  }
  return Math.round(n);
}

const WEEKDAY_MAP = { Sun: '0', Mon: '1', Tue: '2', Wed: '3', Thu: '4', Fri: '5', Sat: '6' };
const WEEKDAY_LABELS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

function normalizeText(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMenuChoice(text) {
  const norm = normalizeText(text);
  if (!norm) return '';
  // Aceita "1", "1.", "1)", "1 - suporte", "1: suporte", "opcao 1" — sem capturar frases como "2 via de boleto"
  if (/^\d{1,2}$/.test(norm)) return norm;
  const withOpcao = norm.match(/^opcao\s+(\d{1,2})(?:\b|$)/);
  if (withOpcao) return withOpcao[1];
  const withSep = norm.match(/^(\d{1,2})\s*[\.\)\-:](?:\s|$)/);
  if (withSep) return withSep[1];
  return norm;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWordMatch(normText, normToken) {
  if (!normText || !normToken) return false;
  if (normText === normToken) return true;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(normToken)}(?:$|[^a-z0-9])`);
  return re.test(normText);
}

function parseTimeToMinutes(hhmm) {
  const m = String(hhmm || '').match(/^(\d{2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function isWithinBusinessHours(settings, nowMs = Date.now()) {
  const horario = settings && settings.horario_atendimento;
  if (!horario || !horario.habilitado) return true;

  const tzCandidate = (settings && settings.fuso_horario) || 'America/Sao_Paulo';
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tzCandidate,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch (e) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Sao_Paulo',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }

  const parts = formatter.formatToParts(new Date(nowMs));
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const dayKey = WEEKDAY_MAP[map.weekday] ?? String(new Date(nowMs).getDay());
  const hour = Number(map.hour === '24' ? 0 : map.hour);
  const minute = Number(map.minute || 0);
  const nowMinutes = hour * 60 + minute;

  const dayCfg = horario.dias && horario.dias[dayKey];
  if (!dayCfg || !dayCfg.ativo) return false;

  const startMin = parseTimeToMinutes(dayCfg.inicio);
  const endMin = parseTimeToMinutes(dayCfg.fim);
  if (startMin === null || endMin === null) return true;
  if (endMin < startMin) {
    // Faixa que cruza meia-noite (ex.: 22:00 às 06:00)
    return nowMinutes >= startMin || nowMinutes <= endMin;
  }
  return nowMinutes >= startMin && nowMinutes <= endMin;
}

function formatBusinessHoursSummary(settings) {
  const horario = settings && settings.horario_atendimento;
  if (!horario || !horario.dias) return 'horário comercial';
  const groups = [];
  for (let d = 1; d <= 7; d += 1) {
    const idx = d % 7; // Seg..Sáb..Dom
    const cfg = horario.dias[String(idx)];
    if (!cfg || !cfg.ativo) continue;
    const range = `${cfg.inicio || '08:00'} às ${cfg.fim || '18:00'}`;
    const last = groups[groups.length - 1];
    if (last && last.range === range && last.endIdx === d - 1) {
      last.endIdx = d;
      last.endLabel = WEEKDAY_LABELS[idx];
    } else {
      groups.push({ startLabel: WEEKDAY_LABELS[idx], endLabel: WEEKDAY_LABELS[idx], endIdx: d, range });
    }
  }
  if (!groups.length) return 'horário comercial';
  return groups
    .map((g) => (g.startLabel === g.endLabel ? `${g.startLabel} das ${g.range}` : `${g.startLabel} a ${g.endLabel} das ${g.range}`))
    .join('; ');
}

function formatContactNameForVar(contact) {
  if (!contact || !contact.nome) return 'cliente';
  const trimmed = String(contact.nome).trim();
  if (!trimmed) return 'cliente';
  if (/^[\d\s+\-().]+$/.test(trimmed)) return 'cliente';
  return trimmed;
}

function formatPhoneSimple(raw) {
  const digits = String(raw || '').replace(/@.*$/, '').replace(/\D/g, '');
  if (digits.length === 13 && digits.startsWith('55')) {
    return `+55 (${digits.slice(2, 4)}) ${digits.slice(4, 9)}-${digits.slice(9)}`;
  }
  if (digits.length === 12 && digits.startsWith('55')) {
    return `+55 (${digits.slice(2, 4)}) ${digits.slice(4, 8)}-${digits.slice(8)}`;
  }
  return digits || String(raw || '');
}

function interpolateVariables(template, ctx = {}) {
  const str = String(template || '');
  const nome = formatContactNameForVar(ctx.contact);
  const isIg = Boolean(ctx.contact && ctx.contact.channel === 'instagram');
  const numero = isIg && !(ctx.contact && ctx.contact.telefone)
    ? (ctx.contact && ctx.contact.ig_username ? `@${ctx.contact.ig_username}` : '')
    : formatPhoneSimple((ctx.contact && (ctx.contact.telefone || ctx.contact.wa_id)) || '');
  const departamento = ctx.departmentName || 'Atendimento';
  const horario = formatBusinessHoursSummary(ctx.settings);
  return str
    .replace(/\{\{\s*nome\s*\}\}/gi, nome)
    .replace(/\{\{\s*numero\s*\}\}/gi, numero)
    .replace(/\{\{\s*departamento\s*\}\}/gi, departamento)
    .replace(/\{\{\s*horario_atendimento\s*\}\}/gi, horario);
}

function matchesCondition(condicoes = {}, rawText = '', ctx = {}) {
  const c = condicoes || {};
  const validCanais = ['whatsapp', 'instagram', 'facebook', 'olx'];
  if (validCanais.includes(c.canal)) {
    const rawCh = String((ctx.conversation && ctx.conversation.channel) || (ctx.contact && ctx.contact.channel) || 'whatsapp').toLowerCase();
    const convChannel = validCanais.includes(rawCh) ? rawCh : 'whatsapp';
    if (convChannel !== c.canal) {
      return false;
    }
  }
  if (c.departamento_id && ctx.conversation && String(ctx.conversation.departamento_id) !== String(c.departamento_id)) {
    return false;
  }
  if (c.apenas_horario_comercial && ctx.withinBusinessHours === false) {
    return false;
  }
  if (c.triage_step_id) {
    const ts = ctx.conversation && ctx.conversation.triage_state;
    if (!ts || !ts.active || String(ts.step_id) !== String(c.triage_step_id)) {
      return false;
    }
  }

  const matchType = c.match_type || 'any';
  if (matchType === 'any') return true;

  const valores = Array.isArray(c.valores)
    ? c.valores.map((v) => String(v || '').trim()).filter(Boolean)
    : [];
  if (valores.length === 0) return false;

  const normText = normalizeText(rawText);
  if (!normText) return false;

  if (matchType === 'equals') {
    return valores.some((v) => normalizeText(v) === normText);
  }
  if (matchType === 'contains') {
    return valores.some((v) => normText.includes(normalizeText(v)));
  }
  if (matchType === 'starts_with') {
    return valores.some((v) => normText.startsWith(normalizeText(v)));
  }
  if (matchType === 'menu_option') {
    const choice = extractMenuChoice(rawText);
    return valores.some((v) => {
      const nv = normalizeText(v);
      return nv === choice || nv === normText;
    });
  }
  if (matchType === 'regex') {
    return valores.some((pattern) => {
      if (pattern.length > MAX_REGEX_LENGTH) return false;
      try {
        return new RegExp(pattern, 'i').test(String(rawText || ''));
      } catch (e) {
        return false;
      }
    });
  }
  return false;
}

function validateAutomationPayload(payload = {}) {
  const errors = [];
  const nome = typeof payload.nome === 'string' ? payload.nome.trim() : '';
  if (!nome) errors.push('Nome da automação é obrigatório.');

  const evento = String(payload.evento || '').trim();
  if (!VALID_EVENTS.includes(evento)) {
    errors.push(`Evento inválido: ${evento || '(vazio)'}.`);
  }

  const rawCond = payload.condicoes && typeof payload.condicoes === 'object' ? payload.condicoes : {};
  const matchType = evento === 'triage_step' ? 'any' : String(rawCond.match_type || 'any');
  if (!VALID_MATCH_TYPES.includes(matchType)) {
    errors.push(`Tipo de condição inválido: ${matchType}.`);
  }

  const valores = Array.isArray(rawCond.valores)
    ? rawCond.valores.map((v) => String(v || '').trim()).filter(Boolean)
    : (typeof rawCond.valores === 'string'
      ? (matchType === 'regex'
        ? rawCond.valores.split(/\r?\n/).map((v) => v.trim()).filter(Boolean)
        : rawCond.valores.split(',').map((v) => v.trim()).filter(Boolean))
      : []);

  if (matchType === 'regex') {
    if (valores.length === 0) errors.push('Informe ao menos uma expressão regular.');
    for (const pattern of valores) {
      if (pattern.length > MAX_REGEX_LENGTH) {
        errors.push(`Expressão regular excede o limite de ${MAX_REGEX_LENGTH} caracteres.`);
      } else {
        try {
          // eslint-disable-next-line no-new
          new RegExp(pattern, 'i');
        } catch (e) {
          errors.push(`Expressão regular inválida: ${pattern}`);
        }
      }
    }
  } else if (matchType !== 'any' && valores.length === 0) {
    errors.push('Informe ao menos uma palavra-chave ou valor para a condição.');
  }

  const rawAcoes = Array.isArray(payload.acoes) ? payload.acoes : [];
  if (rawAcoes.length === 0) {
    errors.push('Adicione ao menos uma ação na automação.');
  }

  const normalizedAcoes = [];
  for (let i = 0; i < rawAcoes.length; i += 1) {
    const a = rawAcoes[i] || {};
    const tipo = String(a.tipo || '').trim();
    if (!VALID_ACTION_TYPES.includes(tipo)) {
      errors.push(`Ação #${i + 1} possui tipo inválido: ${tipo || '(vazio)'}.`);
      continue;
    }

    if (tipo === 'send_message') {
      const mensagem = String(a.mensagem || '').trim();
      if (!mensagem) errors.push(`Ação #${i + 1} (enviar mensagem) exige texto.`);
      const delay_segundos = normalizeDelaySeconds(a.delay_segundos, errors, `Ação #${i + 1} (enviar mensagem)`);
      normalizedAcoes.push({ tipo, mensagem, delay_segundos });
    } else if (tipo === 'route_department') {
      const departamento_id = a.departamento_id ? String(a.departamento_id).trim() : '';
      if (!departamento_id) errors.push(`Ação #${i + 1} (encaminhar departamento) exige departamento_id.`);
      normalizedAcoes.push({
        tipo,
        departamento_id,
        atualizar_contato: Boolean(a.atualizar_contato),
      });
    } else if (tipo === 'set_status') {
      const status = String(a.status || '').trim();
      if (!VALID_STATUSES.includes(status)) errors.push(`Ação #${i + 1} possui status inválido: ${status}.`);
      normalizedAcoes.push({ tipo, status });
    } else if (tipo === 'append_contact_note') {
      const texto = String(a.texto || '').trim();
      if (!texto) errors.push(`Ação #${i + 1} (anotação) exige texto.`);
      normalizedAcoes.push({ tipo, texto });
    } else if (tipo === 'activate_ai_copilot') {
      normalizedAcoes.push({
        tipo,
        responder_agora: a.responder_agora === undefined ? true : Boolean(a.responder_agora),
      });
    } else if (tipo === 'start_triage_menu') {
      const rawStepId = a.step_id === undefined || a.step_id === null ? `step_${i + 1}` : String(a.step_id).trim();
      if (!rawStepId) errors.push(`Ação #${i + 1} (menu de triagem) exige ID da etapa (step_id) válido.`);
      const step_id = rawStepId || `step_${i + 1}`;
      const mensagem = String(a.mensagem || '').trim();
      if (!mensagem) errors.push(`Ação #${i + 1} (menu de triagem) exige mensagem do menu.`);
      const rawOpcoes = Array.isArray(a.opcoes) ? a.opcoes : [];
      if (rawOpcoes.length === 0) errors.push(`Ação #${i + 1} (menu de triagem) exige ao menos uma opção.`);
      const opcoes = rawOpcoes.map((op, idx) => {
        const chave = op && op.chave !== undefined && op.chave !== null ? String(op.chave).trim() : String(idx + 1);
        if (!chave) errors.push(`Ação #${i + 1}, opção #${idx + 1}: informe a tecla/chave da opção.`);
        const acaoOpcao = (op.acao_opcao === 'ai_reply' || op.acao_opcao === 'activate_ai_copilot')
          ? 'ai_reply'
          : (op.acao_opcao === 'next_step' || (!op.departamento_id && op.proximo_step_id)
            ? 'next_step'
            : 'route_department');
        const deptId = (acaoOpcao === 'route_department' || acaoOpcao === 'ai_reply') && op.departamento_id
          ? String(op.departamento_id).trim()
          : null;
        const nextStepId = acaoOpcao === 'next_step' && op.proximo_step_id ? String(op.proximo_step_id).trim() : null;
        if (acaoOpcao === 'next_step' && !nextStepId) {
          errors.push(`Ação #${i + 1}, opção "${chave || idx + 1}": informe o ID da sub-etapa (proximo_step_id).`);
        }
        if (acaoOpcao === 'route_department' && !deptId) {
          errors.push(`Ação #${i + 1}, opção "${chave || idx + 1}": selecione o departamento destino.`);
        }
        const apelidos = Array.isArray(op.apelidos)
          ? op.apelidos.map((x) => String(x || '').trim()).filter(Boolean)
          : (typeof op.apelidos === 'string'
            ? op.apelidos.split(',').map((x) => x.trim()).filter(Boolean)
            : []);
        return {
          chave,
          apelidos,
          rotulo: String(op.rotulo || '').trim(),
          acao_opcao: acaoOpcao,
          departamento_id: deptId,
          proximo_step_id: nextStepId,
          ...(acaoOpcao === 'ai_reply'
            ? { responder_agora: op.responder_agora === undefined ? true : Boolean(op.responder_agora) }
            : {}),
          mensagem_confirmacao: String(op.mensagem_confirmacao || '').trim(),
          delay_segundos: normalizeDelaySeconds(op.delay_segundos, errors, `Ação #${i + 1}, opção "${chave || idx + 1}"`),
          anotacao: String(op.anotacao || '').trim(),
        };
      });
      normalizedAcoes.push({
        tipo,
        step_id,
        mensagem,
        delay_segundos: normalizeDelaySeconds(a.delay_segundos, errors, `Ação #${i + 1} (menu de triagem)`),
        mensagem_invalida: String(a.mensagem_invalida || 'Opção não reconhecida. Digite apenas o número da opção desejada.').trim(),
        max_tentativas: Math.max(1, Math.min(10, Number(a.max_tentativas) || 3)),
        fallback_departamento_id: a.fallback_departamento_id ? String(a.fallback_departamento_id).trim() : null,
        fallback_mensagem: String(a.fallback_mensagem || 'Vou te encaminhar para nossa equipe de atendimento. Aguarde um instante!').trim(),
        opcoes,
      });
    }
  }

  if (evento === 'triage_step' && !normalizedAcoes.some((a) => a.tipo === 'start_triage_menu')) {
    errors.push('Sub-etapa de menu (triage_step) exige uma ação do tipo Menu de Triagem (start_triage_menu).');
  }

  if (errors.length > 0) {
    return { ok: false, errors, normalized: null };
  }

  return {
    ok: true,
    errors: [],
    normalized: {
      nome,
      descricao: payload.descricao ? String(payload.descricao).trim() : null,
      ativo: payload.ativo !== undefined ? Boolean(payload.ativo) : true,
      prioridade: Number.isFinite(Number(payload.prioridade)) ? Number(payload.prioridade) : 100,
      evento,
      condicoes: {
        canal: ['whatsapp', 'instagram', 'facebook', 'olx'].includes(String(rawCond.canal || '').trim().toLowerCase())
          ? String(rawCond.canal).trim().toLowerCase()
          : null,
        match_type: matchType,
        valores,
        departamento_id: rawCond.departamento_id ? String(rawCond.departamento_id).trim() : null,
        apenas_sem_atendente: rawCond.apenas_sem_atendente !== undefined ? Boolean(rawCond.apenas_sem_atendente) : true,
        apenas_horario_comercial: Boolean(rawCond.apenas_horario_comercial),
        triage_step_id: rawCond.triage_step_id ? String(rawCond.triage_step_id).trim() : null,
      },
      acoes: normalizedAcoes,
      parar_fluxo: payload.parar_fluxo !== undefined ? Boolean(payload.parar_fluxo) : (evento !== 'out_of_hours'),
    },
  };
}

function buildDefaultTriageRules(departments = []) {
  const list = Array.isArray(departments) && departments.length > 0
    ? departments
    : [{ id: 'atendimento', nome: 'Atendimento' }];

  const defaultDept = list.find((d) => d.id === 'atendimento') || list[0];
  const linhasMenu = list.map((d, idx) => `${idx + 1} - ${d.nome}`).join('\n');
  const opcoes = list.map((d, idx) => ({
    chave: String(idx + 1),
    apelidos: [normalizeText(d.nome)],
    rotulo: d.nome,
    acao_opcao: 'route_department',
    departamento_id: String(d.id),
    proximo_step_id: null,
    mensagem_confirmacao: `Perfeito! Encaminhando você para o setor {{departamento}}. Um atendente falará com você em breve.`,
    anotacao: `Triagem: ${d.nome}`,
  }));

  return [
    {
      nome: 'Aviso Fora do Horário (com triagem)',
      descricao: 'Informa o horário de atendimento fora do expediente e permite escolher o setor',
      ativo: true,
      prioridade: 5,
      evento: 'out_of_hours',
      condicoes: { match_type: 'any', valores: [], apenas_sem_atendente: true },
      parar_fluxo: false,
      acoes: [
        {
          tipo: 'send_message',
          mensagem: 'Olá {{nome}}! Nosso atendimento humano funciona em {{horario_atendimento}}. Você já pode selecionar o setor abaixo para agilizar seu atendimento:',
        },
      ],
    },
    {
      nome: 'Triagem Inicial — Menu de Setores',
      descricao: 'Boas-vindas automática com opções numeradas vinculadas aos departamentos',
      ativo: true,
      prioridade: 10,
      evento: 'first_message',
      condicoes: { match_type: 'any', valores: [], apenas_sem_atendente: true },
      parar_fluxo: true,
      acoes: [
        {
          tipo: 'start_triage_menu',
          step_id: 'menu_principal',
          mensagem: `Olá {{nome}}! Bem-vindo à Central de Atendimentos JC.\nEscolha o setor desejado:\n${linhasMenu}`,
          mensagem_invalida: 'Opção não reconhecida. Por favor, digite apenas o número do setor desejado.',
          max_tentativas: 3,
          fallback_departamento_id: String(defaultDept.id),
          fallback_mensagem: 'Vou te encaminhar para nossa equipe de atendimento geral. Aguarde um instante!',
          opcoes,
        },
      ],
    },
  ];
}

function findMenuStepInRules(rules, stepId) {
  if (!stepId) return null;
  const target = String(stepId).trim();
  for (const rule of rules) {
    if (!rule || !rule.ativo) continue;
    const acoes = Array.isArray(rule.acoes) ? rule.acoes : [];
    const menuAction = acoes.find((a) => a && a.tipo === 'start_triage_menu' && String(a.step_id) === target);
    if (menuAction) {
      return { rule, menuAction };
    }
  }
  return null;
}

function matchTriageOption(opcoes, rawText) {
  const norm = normalizeText(rawText);
  if (!norm || !Array.isArray(opcoes)) return null;
  const choice = extractMenuChoice(rawText);

  for (const op of opcoes) {
    if (!op) continue;
    const keyNorm = normalizeText(op.chave);
    if (keyNorm && (choice === keyNorm || norm === keyNorm)) return op;
    const aliases = Array.isArray(op.apelidos) ? op.apelidos : [];
    if (aliases.some((al) => {
      const na = normalizeText(al);
      return na && hasWordMatch(norm, na);
    })) {
      return op;
    }
    const labelNorm = normalizeText(op.rotulo);
    if (labelNorm && norm === labelNorm) return op;
  }
  return null;
}

function buildTriageState(menuAction, ruleId, stepHistory = [], now = Date.now()) {
  return {
    active: true,
    automation_id: ruleId || null,
    step_id: menuAction.step_id || 'menu_principal',
    step_history: Array.isArray(stepHistory) ? [...stepHistory] : [],
    attempts: 0,
    max_tentativas: Math.max(1, Number(menuAction.max_tentativas) || 3),
    mensagem_invalida: menuAction.mensagem_invalida || 'Opção não reconhecida.',
    fallback_departamento_id: menuAction.fallback_departamento_id || null,
    fallback_mensagem: menuAction.fallback_mensagem || 'Encaminhando para o atendimento.',
    delay_segundos: normalizeDelaySeconds(menuAction.delay_segundos),
    opcoes: Array.isArray(menuAction.opcoes) ? menuAction.opcoes : [],
    started_em: now,
  };
}

/**
 * Executa o motor de automações para uma mensagem recebida.
 * Suporta deps.dryRun = true (simulador em memória) ou produção (deps.db, deps.wa, deps.io).
 */
async function processIncomingEvent({ isNewConversation = false, conversation, contact, message, now = Date.now() }, deps = {}) {
  const dryRun = Boolean(deps.dryRun);
  const db = deps.db || null;
  const wa = deps.wa || null;
  const channels = deps.channels || null;
  const io = deps.io || null;
  const scheduleSend = typeof deps.scheduleSend === 'function'
    ? deps.scheduleSend
    : (fn, ms) => {
      const t = setTimeout(fn, ms);
      if (t && typeof t.unref === 'function') t.unref();
      return t;
    };
  let cumulativeDelayMs = 0;

  let currentConv = conversation ? { ...conversation } : null;
  let currentContact = contact ? { ...contact } : {};

  const result = {
    executed: false,
    matchedRules: [],
    outboundMessages: [],
    addedNotes: [],
    logs: [],
    resultingConversation: currentConv,
    resultingContact: currentContact,
  };

  if (!currentConv || !message || message.direction === 'outgoing') {
    return result;
  }

  // Grupos do WhatsApp (@g.us) NUNCA disparam automações/triagem de atendimento
  if (
    currentConv.is_group
    || currentContact.is_group
    || String(currentContact.wa_jid || currentContact.wa_id || '').endsWith('@g.us')
  ) {
    return result;
  }

  const settings = deps.settings || (db && db.automationSettings ? await db.automationSettings.get() : null);
  const automationsEnabled = Boolean(settings && settings.habilitado !== false);

  if (currentConv.bot_paused) {
    return result;
  }
  const pauseWhenAssigned = settings ? settings.pausar_quando_atribuida !== false : true;
  if (pauseWhenAssigned) {
    if ((currentConv.assigned_user_id != null && currentConv.assigned_user_id !== '') || currentConv.status === 'em_atendimento') {
      return result;
    }
  }

  const allRules = automationsEnabled
    ? (deps.rules
      ? [...deps.rules].sort((a, b) => Number(a.prioridade ?? 100) - Number(b.prioridade ?? 100))
      : (db && db.automations ? await db.automations.list() : []))
    : [];
  const activeRules = allRules.filter((r) => r && r.ativo !== false);

  const departments = deps.departments
    || (db && db.departments ? await db.departments.list() : []);
  const deptMap = new Map(departments.map((d) => [String(d.id), d]));
  const getDeptName = (id) => (id && deptMap.has(String(id)) ? deptMap.get(String(id)).nome : 'Atendimento');
  const getDefaultDeptId = async () => {
    if (deptMap.has('atendimento')) return 'atendimento';
    if (departments.length > 0) return String(departments[0].id);
    if (db && db.departments && typeof db.departments.getDefaultId === 'function') {
      return await db.departments.getDefaultId();
    }
    return 'atendimento';
  };

  const withinBusinessHours = typeof deps.forceWithinBusinessHours === 'boolean'
    ? deps.forceWithinBusinessHours
    : isWithinBusinessHours(settings, now);

  const rawText = String(message.content || '');

  const persistConvPatch = async (patch, emitUpdate = true) => {
    currentConv = { ...currentConv, ...patch };
    result.resultingConversation = currentConv;
    if (!dryRun && db && db.conversations && typeof db.conversations.update === 'function') {
      await db.conversations.update(currentConv.id, patch);
    }
    if (!dryRun && emitUpdate && io) {
      const payload = {
        conversationId: String(currentConv.id),
        departamento_id: currentConv.departamento_id || null,
        departamento_nome: getDeptName(currentConv.departamento_id),
        assigned_user_id: currentConv.assigned_user_id ?? null,
        status: currentConv.status || 'pendente',
        bot_paused: Boolean(currentConv.bot_paused),
        ai_auto_reply: Boolean(currentConv.ai_auto_reply),
        ai_disabled: Boolean(currentConv.ai_disabled),
        triage_active: Boolean(currentConv.triage_state && currentConv.triage_state.active),
      };
      io.emit('conversation:updated', payload);
      if (typeof io.to === 'function') io.to(String(currentConv.id)).emit('conversation:updated', payload);
    }
  };

  const appendContactNote = async (noteText) => {
    const clean = String(noteText || '').trim();
    if (!clean) return;
    result.addedNotes.push(clean);
    const prev = currentContact.anotacoes ? String(currentContact.anotacoes).trim() : '';
    const nextNotes = prev ? `${prev}\n${clean}` : clean;
    currentContact = { ...currentContact, anotacoes: nextNotes };
    result.resultingContact = currentContact;
    if (!dryRun && currentContact.id && db && db.contacts && typeof db.contacts.update === 'function') {
      try {
        await db.contacts.update(currentContact.id, { anotacoes: nextNotes });
      } catch (e) { /* ignora */ }
    }
  };

  const dispatchBotSend = async ({ convId, convObj, contactObj, text, automationId }) => {
    const rawCh = String((convObj && convObj.channel) || (contactObj && contactObj.channel) || 'whatsapp').toLowerCase();
    const convChannel = ['whatsapp', 'instagram', 'facebook', 'olx'].includes(rawCh) ? rawCh : 'whatsapp';

    if (convChannel !== 'whatsapp') {
      if (!channels || typeof channels.sendAutomationText !== 'function') return;
      const created = await db.messages.create({
        channel: convChannel,
        conversation_id: convId,
        direction: 'outgoing',
        content: text,
        type: 'text',
        is_automation: true,
        automation_id: automationId || null,
        status: 'enviado',
        criado_em: Date.now(),
      });
      const sendRes = await channels.sendAutomationText({
        channel: convChannel,
        conversation: convObj,
        contact: contactObj,
        text,
        db,
      });
      await db.messages.update(created.id, {
        ig_message_id: (sendRes && sendRes.igMessageId) || null,
        fb_message_id: (sendRes && sendRes.fbMessageId) || null,
        olx_message_id: (sendRes && sendRes.olxMessageId) || null,
        external_message_id: (sendRes && (sendRes.externalMessageId || sendRes.igMessageId || sendRes.fbMessageId || sendRes.olxMessageId)) || null,
        status: sendRes && sendRes.ok ? 'entregue' : 'erro',
      });
      if (io) {
        const msgFull = await db.messages.getByIdWithUser(created.id);
        io.to(String(convId)).emit('message:sent', { ...msgFull, conversationId: String(convId) });
      }
      return;
    }

    if (!wa) return;
    await sendAutomationText({
      conversationId: convId,
      contato: contactObj,
      text,
      automationId,
      db,
      wa,
      io,
    });
  };

  const sendBotMessage = async (template, automationId, deptIdOverride = null, delaySeconds = 0) => {
    const text = interpolateVariables(template, {
      contact: currentContact,
      departmentName: getDeptName(deptIdOverride || currentConv.departamento_id),
      settings,
    }).trim();
    if (!text) return;
    const delaySec = normalizeDelaySeconds(delaySeconds);
    const globalMaxSec = normalizeGlobalDelayMax(settings && settings.delay_geral_max_segundos, 0);
    const rolled = rollRandomDelay(globalMaxSec, deps.randomFn);
    result.outboundMessages.push({
      text,
      automationId: automationId || null,
      delay_segundos: delaySec,
      random_delay_ms: rolled.delayMs,
    });
    if (!dryRun && db && (wa || channels)) {
      const effectiveDelayMs = cumulativeDelayMs + (delaySec * 1000) + rolled.delayMs;
      if (effectiveDelayMs <= 0) {
        await dispatchBotSend({
          convId: currentConv.id,
          convObj: currentConv,
          contactObj: currentContact,
          text,
          automationId,
        });
      } else {
        cumulativeDelayMs = effectiveDelayMs;
        const convIdSnapshot = currentConv.id;
        const convSnapshot = { ...currentConv };
        const contactSnapshot = { ...currentContact };
        if (wa && presence.isWhatsAppConversation(convSnapshot, contactSnapshot)) {
          presence.startPresenceLoop({
            conversationId: convIdSnapshot,
            conversation: convSnapshot,
            contato: contactSnapshot,
            state: 'composing',
            db,
            wa,
          }).catch(() => {});
        }
        scheduleSend(async () => {
          try {
            let latestConv = convSnapshot;
            if (db && db.conversations && typeof db.conversations.getById === 'function') {
              const latest = await db.conversations.getById(convIdSnapshot).catch(() => null);
              const humanTookOver = Boolean(latest && latest.assigned_user_id != null && String(latest.assigned_user_id).trim() !== '')
                || Boolean(latest && latest.status === 'em_atendimento');
              const pausedByHuman = Boolean(latest && latest.bot_paused && !latest.ai_auto_reply);
              if (!latest || latest.status === 'resolvida' || humanTookOver || pausedByHuman) {
                return;
              }
              latestConv = latest;
            }
            presence.stopPresence(convIdSnapshot).catch(() => {});
            await dispatchBotSend({
              convId: convIdSnapshot,
              convObj: latestConv,
              contactObj: contactSnapshot,
              text,
              automationId,
            });
          } catch (err) {
            console.warn('[automations] Falha ao enviar mensagem agendada:', err && err.message ? err.message : err);
          } finally {
            presence.stopPresence(convIdSnapshot).catch(() => {});
          }
        }, effectiveDelayMs);
      }
    }
  };

  const writeLog = async ({ rule, evento, acoesExecutadas, deptDestino = null, erro = null }) => {
    const entry = {
      conversation_id: currentConv.id || null,
      contact_id: currentContact.id || null,
      automation_id: rule ? rule.id : null,
      automation_nome: rule ? rule.nome : null,
      evento,
      mensagem_recebida: rawText.slice(0, 300),
      acoes_executadas: acoesExecutadas,
      departamento_destino_id: deptDestino || null,
      erro: erro || null,
      criado_em: now,
    };
    result.logs.push(entry);
    if (!dryRun && db && db.automationLogs && typeof db.automationLogs.create === 'function') {
      try {
        await db.automationLogs.create(entry);
      } catch (e) { /* ignora */ }
    }
  };

  const routeToDepartment = async (targetDeptId, atualizarContato = false) => {
    const candidate = targetDeptId ? String(targetDeptId) : null;
    const validCandidate = candidate && (deptMap.size === 0 || deptMap.has(candidate)) ? candidate : null;
    const resolvedId = validCandidate || await getDefaultDeptId();
    const hasAgent = currentConv.assigned_user_id != null && String(currentConv.assigned_user_id).trim() !== '';
    const nextStatus = hasAgent
      ? (currentConv.status || 'em_atendimento')
      : (currentConv.ai_auto_reply ? 'em_triagem' : 'pendente');
    await persistConvPatch({
      departamento_id: String(resolvedId),
      triage_state: null,
      status: nextStatus,
      ultimo_atendimento_em: now,
    });
    if (atualizarContato && !dryRun && currentContact.id && db && db.contacts && typeof db.contacts.update === 'function') {
      try {
        await db.contacts.update(currentContact.id, { departamento_id: String(resolvedId) });
      } catch (e) { /* ignora */ }
    }
    return String(resolvedId);
  };

  const executeRuleActions = async (rule, eventoDisparado) => {
    const executedActions = [];
    let routedDeptId = null;
    let startedMenu = false;

    for (const acao of (rule.acoes || [])) {
      if (!acao || !acao.tipo) continue;
      if (acao.tipo === 'send_message') {
        await sendBotMessage(acao.mensagem, rule.id, routedDeptId, acao.delay_segundos);
        executedActions.push('send_message');
      } else if (acao.tipo === 'route_department') {
        routedDeptId = await routeToDepartment(acao.departamento_id, Boolean(acao.atualizar_contato));
        executedActions.push(`route_department:${routedDeptId}`);
      } else if (acao.tipo === 'start_triage_menu') {
        const nextState = buildTriageState(acao, rule.id, [], now);
        await persistConvPatch({
          triage_state: nextState,
          status: 'em_triagem',
          assigned_user_id: null,
          ...(currentConv.status === 'resolvida' ? { fechado_em: null } : {}),
        });
        await sendBotMessage(acao.mensagem, rule.id, null, acao.delay_segundos);
        startedMenu = true;
        executedActions.push(`start_triage_menu:${nextState.step_id}`);
      } else if (acao.tipo === 'set_status') {
        if (VALID_STATUSES.includes(acao.status)) {
          await persistConvPatch({ status: acao.status });
          executedActions.push(`set_status:${acao.status}`);
        }
      } else if (acao.tipo === 'append_contact_note') {
        await appendContactNote(interpolateVariables(acao.texto, {
          contact: currentContact,
          departmentName: getDeptName(routedDeptId || currentConv.departamento_id),
          settings,
        }));
        executedActions.push('append_contact_note');
      } else if (acao.tipo === 'activate_ai_copilot') {
        const reopenPatch = currentConv.status === 'resolvida'
          ? { fechado_em: null }
          : {};
        await persistConvPatch({
          ai_auto_reply: true,
          ai_auto_reply_manual: false,
          ai_auto_reply_activated_at: now,
          ai_auto_reply_last_activity_at: now,
          ai_disabled: false,
          bot_paused: true,
          triage_state: null,
          assigned_user_id: null,
          status: 'em_triagem',
          ...reopenPatch,
        });
        executedActions.push('activate_ai_copilot');
        if (dryRun) {
          result.outboundMessages.push({
            text: '✨ [IA Humanizada ativada — o Copiloto Gemini assumirá o atendimento desta conversa]',
            automationId: rule.id || null,
            delay_segundos: 0,
          });
        } else if (acao.responder_agora !== false) {
          try {
            const aiAutoReply = require('../services/ai-auto-reply');
            await aiAutoReply.scheduleAutoReply({
              conversation: currentConv,
              db,
              wa,
              channels,
              io,
              debounceMsOverride: 400,
            });
          } catch (aiErr) {
            console.warn('[automations] Falha ao acionar IA Humanizada:', aiErr && aiErr.message ? aiErr.message : aiErr);
          }
        }
      }
    }

    result.executed = true;
    result.matchedRules.push({ id: rule.id, nome: rule.nome, evento: eventoDisparado });
    await writeLog({ rule, evento: eventoDisparado, acoesExecutadas: executedActions, deptDestino: routedDeptId });
    return { routedDeptId, startedMenu };
  };

  // --- PASSO 1: Fora do horário comercial ---
  if (automationsEnabled && !withinBusinessHours) {
    const oohRules = activeRules.filter((r) => r.evento === 'out_of_hours');
    const cooldownMs = Math.max(0, Number(settings.cooldown_fora_horario_min ?? 60)) * 60 * 1000;
    const inCooldown = Boolean(
      currentConv.last_out_of_hours_at != null
      && cooldownMs > 0
      && (now - Number(currentConv.last_out_of_hours_at)) < cooldownMs
    );

    for (const rule of oohRules) {
      if (!matchesCondition(rule.condicoes, rawText, { conversation: currentConv, withinBusinessHours })) continue;
      if (!inCooldown) {
        await persistConvPatch({ last_out_of_hours_at: now }, false);
        await executeRuleActions(rule, 'out_of_hours');
      }
      if (rule.parar_fluxo === true) {
        return result;
      }
      break;
    }
  }

  // --- PASSO 2: Triagem multinível ativa ---
  if (automationsEnabled && currentConv.triage_state && currentConv.triage_state.active) {
    const ts = currentConv.triage_state;
    const history = Array.isArray(ts.step_history) ? [...ts.step_history] : [];
    const choice = extractMenuChoice(rawText);
    const norm = normalizeText(rawText);
    const hasZeroOption = Array.isArray(ts.opcoes) && ts.opcoes.some((o) => normalizeText(o && o.chave) === '0');

    // 2a. Voltar ao menu anterior ("0" ou "voltar")
    if (history.length > 0 && ((!hasZeroOption && choice === '0') || norm === 'voltar')) {
      const prevStepId = history.pop();
      const prevFound = findMenuStepInRules(activeRules, prevStepId);
      if (prevFound) {
        const nextState = buildTriageState(prevFound.menuAction, prevFound.rule.id, history, now);
        await persistConvPatch({ triage_state: nextState });
        await sendBotMessage(prevFound.menuAction.mensagem, prevFound.rule.id, null, prevFound.menuAction.delay_segundos);
        result.executed = true;
        result.matchedRules.push({ id: prevFound.rule.id, nome: prevFound.rule.nome, evento: 'triage_back' });
        await writeLog({ rule: prevFound.rule, evento: 'triage_reply', acoesExecutadas: [`back_to_step:${prevStepId}`] });
        return result;
      }
    }

    // 2b. Opção reconhecida no menu atual
    const matchedOpt = matchTriageOption(ts.opcoes, rawText);
    if (matchedOpt) {
      const actionsLog = [];

      if (matchedOpt.acao_opcao === 'next_step' && matchedOpt.proximo_step_id) {
        const targetStepId = String(matchedOpt.proximo_step_id);
        const alreadyVisited = targetStepId === String(ts.step_id) || history.includes(targetStepId);
        const depthExceeded = history.length >= MAX_TRIAGE_DEPTH;
        const targetFound = (!alreadyVisited && !depthExceeded)
          ? findMenuStepInRules(activeRules, targetStepId)
          : null;

        if (targetFound) {
          if (matchedOpt.anotacao) {
            await appendContactNote(matchedOpt.anotacao);
            actionsLog.push('append_contact_note');
          }
          if (matchedOpt.mensagem_confirmacao) {
            await sendBotMessage(matchedOpt.mensagem_confirmacao, ts.automation_id, null, matchedOpt.delay_segundos);
            actionsLog.push('send_message');
          }
          const nextHistory = [...history, String(ts.step_id)];
          const nextState = buildTriageState(targetFound.menuAction, targetFound.rule.id, nextHistory, now);
          await persistConvPatch({ triage_state: nextState });
          await sendBotMessage(targetFound.menuAction.mensagem, targetFound.rule.id, null, targetFound.menuAction.delay_segundos);
          actionsLog.push(`next_step:${targetStepId}`);
          result.executed = true;
          result.matchedRules.push({ id: targetFound.rule.id, nome: targetFound.rule.nome, evento: 'triage_step' });
          await writeLog({ rule: targetFound.rule, evento: 'triage_step', acoesExecutadas: actionsLog });
          return result;
        }

        // Ciclo, limite de profundidade ou submenu quebrado -> fallback seguro
        const fbDept = await routeToDepartment(ts.fallback_departamento_id);
        if (ts.fallback_mensagem) {
          await sendBotMessage(ts.fallback_mensagem, ts.automation_id, fbDept, ts.delay_segundos);
        }
        result.executed = true;
        result.matchedRules.push({ id: ts.automation_id, nome: 'Fallback de submenu', evento: 'triage_fallback' });
        const errCode = alreadyVisited
          ? `ciclo_detectado:${targetStepId}`
          : (depthExceeded ? `profundidade_maxima_excedida:${targetStepId}` : `etapa_nao_encontrada:${targetStepId}`);
        await writeLog({
          rule: { id: ts.automation_id, nome: 'Triagem (fallback submenu)' },
          evento: 'triage_reply',
          acoesExecutadas: [`fallback_route:${fbDept}`],
          deptDestino: fbDept,
          erro: errCode,
        });
        return result;
      }

      // Opção aciona Resposta por IA (IA Humanizada assume em Em Triagem)
      if (matchedOpt.acao_opcao === 'ai_reply' || matchedOpt.acao_opcao === 'activate_ai_copilot') {
        if (matchedOpt.anotacao) {
          await appendContactNote(matchedOpt.anotacao);
          actionsLog.push('append_contact_note');
        }
        const optDeptId = matchedOpt.departamento_id && (deptMap.size === 0 || deptMap.has(String(matchedOpt.departamento_id)))
          ? String(matchedOpt.departamento_id)
          : null;
        await persistConvPatch({
          ...(optDeptId ? { departamento_id: optDeptId } : {}),
          ai_auto_reply: true,
          ai_auto_reply_manual: false,
          ai_auto_reply_activated_at: now,
          ai_auto_reply_last_activity_at: now,
          ai_disabled: false,
          bot_paused: true,
          triage_state: null,
          assigned_user_id: null,
          status: 'em_triagem',
          ultimo_atendimento_em: now,
        });
        actionsLog.push('ai_reply:activate_ai_copilot');
        if (matchedOpt.mensagem_confirmacao) {
          await sendBotMessage(matchedOpt.mensagem_confirmacao, ts.automation_id, optDeptId, matchedOpt.delay_segundos);
          actionsLog.push('send_message');
        }
        if (dryRun) {
          result.outboundMessages.push({
            text: '✨ [Resposta por IA ativada — a IA Humanizada assumirá o atendimento em Em Triagem]',
            automationId: ts.automation_id || null,
            delay_segundos: 0,
            random_delay_ms: 0,
          });
        } else if (!matchedOpt.mensagem_confirmacao && matchedOpt.responder_agora !== false) {
          try {
            const aiAutoReply = require('../services/ai-auto-reply');
            await aiAutoReply.scheduleAutoReply({
              conversation: currentConv,
              db,
              wa,
              channels,
              io,
              debounceMsOverride: 400,
            });
          } catch (aiErr) {
            console.warn('[automations] Falha ao acionar Resposta por IA na opção:', aiErr && aiErr.message ? aiErr.message : aiErr);
          }
        }
        result.executed = true;
        result.matchedRules.push({ id: ts.automation_id, nome: matchedOpt.rotulo || `Opção ${matchedOpt.chave} (IA)`, evento: 'triage_reply' });
        await writeLog({
          rule: { id: ts.automation_id, nome: matchedOpt.rotulo || `Triagem (${ts.step_id})` },
          evento: 'triage_reply',
          acoesExecutadas: actionsLog,
          deptDestino: optDeptId || currentConv.departamento_id || null,
        });
        return result;
      }

      // Opção encaminha diretamente para departamento
      if (matchedOpt.anotacao) {
        await appendContactNote(matchedOpt.anotacao);
        actionsLog.push('append_contact_note');
      }
      const routedId = await routeToDepartment(matchedOpt.departamento_id || ts.fallback_departamento_id);
      actionsLog.push(`route_department:${routedId}`);
      if (matchedOpt.mensagem_confirmacao) {
        await sendBotMessage(matchedOpt.mensagem_confirmacao, ts.automation_id, routedId, matchedOpt.delay_segundos);
        actionsLog.push('send_message');
      }
      result.executed = true;
      result.matchedRules.push({ id: ts.automation_id, nome: matchedOpt.rotulo || `Opção ${matchedOpt.chave}`, evento: 'triage_reply' });
      await writeLog({
        rule: { id: ts.automation_id, nome: matchedOpt.rotulo || `Triagem (${ts.step_id})` },
        evento: 'triage_reply',
        acoesExecutadas: actionsLog,
        deptDestino: routedId,
      });
      return result;
    }

    // 2c. Escapes inteligentes: regras triage_reply + regras message_received específicas (match_type !== 'any')
    const escapeRules = [
      ...activeRules.filter((r) => r.evento === 'triage_reply'),
      ...activeRules.filter((r) => r.evento === 'message_received' && r.condicoes && r.condicoes.match_type && r.condicoes.match_type !== 'any'),
    ];
    for (const rule of escapeRules) {
      if (matchesCondition(rule.condicoes, rawText, { conversation: currentConv, withinBusinessHours })) {
        await executeRuleActions(rule, rule.evento);
        return result;
      }
    }

    // 2d. Opção inválida + limite de tentativas + fallback
    const nextAttempts = Number(ts.attempts || 0) + 1;
    const maxAttempts = Math.max(1, Number(ts.max_tentativas) || 3);
    if (nextAttempts < maxAttempts) {
      await persistConvPatch({ triage_state: { ...ts, attempts: nextAttempts } }, false);
      if (ts.mensagem_invalida) {
        await sendBotMessage(ts.mensagem_invalida, ts.automation_id, null, ts.delay_segundos);
      }
      result.executed = true;
      await writeLog({
        rule: { id: ts.automation_id, nome: `Triagem (${ts.step_id})` },
        evento: 'triage_reply',
        acoesExecutadas: [`invalid_attempt:${nextAttempts}/${maxAttempts}`],
      });
    } else {
      const fbDept = await routeToDepartment(ts.fallback_departamento_id);
      if (ts.fallback_mensagem) {
        await sendBotMessage(ts.fallback_mensagem, ts.automation_id, fbDept, ts.delay_segundos);
      }
      result.executed = true;
      result.matchedRules.push({ id: ts.automation_id, nome: 'Fallback tentativas', evento: 'triage_fallback' });
      await writeLog({
        rule: { id: ts.automation_id, nome: `Triagem (${ts.step_id})` },
        evento: 'triage_reply',
        acoesExecutadas: [`max_attempts_fallback:${fbDept}`],
        deptDestino: fbDept,
      });
    }
    return result;
  }

  // --- PASSO 3: Primeira mensagem ---
  let executedCount = 0;
  if (isNewConversation) {
    const firstRules = activeRules.filter((r) => r.evento === 'first_message');
    for (const rule of firstRules) {
      if (executedCount >= MAX_RULES_PER_MESSAGE) break;
      if (!matchesCondition(rule.condicoes, rawText, { conversation: currentConv, withinBusinessHours })) continue;
      const { startedMenu } = await executeRuleActions(rule, 'first_message');
      executedCount += 1;
      if (rule.parar_fluxo !== false || startedMenu) {
        return result;
      }
    }
  }

  // --- PASSO 4: Regras gerais de message_received ---
  const msgRules = activeRules.filter((r) => r.evento === 'message_received');
  for (const rule of msgRules) {
    if (executedCount >= MAX_RULES_PER_MESSAGE) break;
    if (!matchesCondition(rule.condicoes, rawText, { conversation: currentConv, withinBusinessHours })) continue;
    const { startedMenu } = await executeRuleActions(rule, 'message_received');
    executedCount += 1;
    if (rule.parar_fluxo !== false || startedMenu) {
      return result;
    }
  }

  // --- PASSO 5: Orquestrador Inteligente IA (fallback opcional configurado pelo Admin) ---
  if (!result.executed && !dryRun && db && db.channelConfigs && typeof db.channelConfigs.get === 'function') {
    try {
      const gemini = require('../services/gemini-copilot');
      const aiRaw = await db.channelConfigs.get('gemini_copilot');
      const aiCfg = gemini.resolveEffectiveConfig(aiRaw || {});
      if (aiCfg.orchestration_mode === 'ai_fallback') {
        const check = gemini.isCopilotAllowedForConversation(aiCfg, currentConv);
        if (check.allowed) {
          await persistConvPatch({
            ai_auto_reply: true,
            ai_auto_reply_manual: false,
            ai_auto_reply_activated_at: now,
            ai_auto_reply_last_activity_at: now,
            ai_disabled: false,
            bot_paused: true,
            triage_state: null,
            assigned_user_id: null,
            status: 'em_triagem',
            ...(currentConv.status === 'resolvida' ? { fechado_em: null } : {}),
          });
          const aiAutoReply = require('../services/ai-auto-reply');
          await aiAutoReply.scheduleAutoReply({
            conversation: currentConv,
            db,
            wa,
            channels,
            io,
            debounceMsOverride: 400,
          });
          result.executed = true;
          result.matchedRules.push({ id: 'ai_orchestrator_fallback', nome: 'Orquestrador IA Humanizada', evento: 'ai_fallback' });
          await writeLog({
            rule: { id: 'ai_orchestrator_fallback', nome: 'Orquestrador IA Humanizada' },
            evento: 'message_received',
            acoesExecutadas: ['ai_fallback:activate_ai_copilot'],
          });
        }
      }
    } catch (aiErr) {
      console.warn('[automations] Falha no fallback do Orquestrador IA:', aiErr && aiErr.message ? aiErr.message : aiErr);
    }
  }

  return result;
}

module.exports = {
  VALID_EVENTS,
  VALID_MATCH_TYPES,
  VALID_ACTION_TYPES,
  MAX_TRIAGE_DEPTH,
  MAX_ACTION_DELAY_SECONDS,
  normalizeText,
  extractMenuChoice,
  isWithinBusinessHours,
  formatBusinessHoursSummary,
  interpolateVariables,
  matchesCondition,
  validateAutomationPayload,
  buildDefaultTriageRules,
  processIncomingEvent,
};
