'use strict';

/**
 * services/gemini-copilot.js — Copiloto Multimodal via Google Gemini Flash REST API (v1beta).
 * 100% sob demanda (nunca envia mensagens automaticamente ao cliente).
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_UPLOADS_DIR = path.join(__dirname, '..', '..', 'data', 'uploads');
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const REQUEST_TIMEOUT_MS = 25000;
const MAX_MEDIA_FILES = 2;
const MAX_MEDIA_BYTES = 4 * 1024 * 1024; // 4 MB

const ALLOWED_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-3.1-flash-lite',
];

const LEGACY_MODEL_ALIASES = {
  'gemini-2.5-flash': 'gemini-3.5-flash-lite',
  'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-2.0-flash': 'gemini-3.5-flash-lite',
};

const ALLOWED_TONES = {
  acolhedor: 'acolhedor, simpático, natural e empático (como um ótimo atendente humano brasileiro)',
  profissional: 'profissional, educado, claro e respeitoso',
  direto: 'direto, objetivo, educado e sem rodeios',
  vendedor: 'consultivo, persuasivo na medida certa, cordial e focado em ajudar o cliente a decidir',
};

const ALLOWED_CHANNELS = ['whatsapp', 'instagram', 'facebook', 'olx'];

const ALLOWED_MEDIA_MIMES = new Set([
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/webm',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

const COPILOT_METADATA_SCHEMA = {
  type: 'OBJECT',
  properties: {
    reply: {
      type: 'STRING',
      description: 'Mensagem pronta para enviar ao cliente em português do Brasil, sem tags internas nem JSON.',
    },
    department_id: {
      type: 'STRING',
      nullable: true,
      description: 'ID exato do departamento sugerido ou null.',
    },
    handoff_recommended: {
      type: 'BOOLEAN',
      description: 'true quando recomendar encaminhamento para atendente humano.',
    },
    unable_to_answer: {
      type: 'BOOLEAN',
      description: 'true somente quando faltar informação essencial na Base de Conhecimento ou histórico.',
    },
    reason: {
      type: 'STRING',
      description: 'Motivo curto em 1 frase.',
    },
    summary: {
      type: 'STRING',
      description: 'Resumo curto em 1 frase do pedido/assunto do cliente.',
    },
    key_points: {
      type: 'ARRAY',
      items: { type: 'STRING' },
      description: 'Lista de pontos ou dados importantes do atendimento.',
    },
    next_step: {
      type: 'STRING',
      description: 'Pendência ou próximo passo para o atendente (ou vazio).',
    },
  },
  required: ['reply', 'handoff_recommended', 'unable_to_answer', 'reason', 'summary', 'key_points', 'next_step'],
};

const AUTOCOMPLETE_SCHEMA = {
  type: 'ARRAY',
  items: { type: 'STRING' },
};

const DEFAULT_CONFIG = {
  enabled: false,
  api_key: '',
  model: 'gemini-3.5-flash-lite',
  company_name: '',
  tone: 'acolhedor',
  custom_instructions: '',
  knowledge_base: '',
  include_media: true,
  allow_groups: false,
  max_history_messages: 15,
  enabled_channels: ['whatsapp', 'instagram', 'facebook', 'olx'],
  enabled_departments: [], // vazio = todos os departamentos habilitados
  send_delay_seconds: 5,   // delay geral aleatório máximo (0..120s, sorteia de 0 até N)
  routing_enabled: true,   // sugere departamento responsável e encaminhamento humano
  department_rules: {},    // { [deptId]: "critérios / palavras-chave do setor" }
  handoff_keywords: '',    // gatilhos separados por vírgula para encaminhar a humano
  handoff_message: 'Vou encaminhar seu atendimento agora para o setor {{departamento}}. Um atendente humano já vai continuar por aqui!',
  orchestration_mode: 'rules_only', // 'rules_only' (econômico) | 'ai_fallback' (IA decide quando nenhuma regra casar)
  max_auto_replies_per_conversation: 6, // limite anti-excesso de tokens por conversa (0 = ilimitado, 1..30)
  max_output_tokens: 600,  // tamanho máximo da resposta (150..1200)
  autocomplete_enabled: true, // sugestões em tempo real enquanto o atendente digita no chat (Tab para aceitar)
  auto_reply_inactivity_minutes: 5, // minutos sem mensagem do cliente até enviar despedida e desligar modo automático (0 = desativado, 1..1440)
  auto_reply_farewell_message: 'Olá {{nome}}! Como não recebemos resposta nos últimos minutos, estou encerrando o atendimento automático por aqui. Se precisar de algo mais, é só enviar uma nova mensagem!',
  auto_reply_inactivity_action: 'pending', // 'pending' (mantém na fila do departamento) | 'close' (encerra como resolvida)
  // Áudio com Gemini (TTS)
  tts_enabled: false,
  tts_model: 'gemini-3.8-flash-lite-tts',
  tts_voice: 'Aoede',
  tts_style: 'acolhedor',
  tts_max_chars: 450,
  tts_auto_mode: 'off', // 'off' | 'mirror' | 'always'
  tts_hybrid_copyable: true,
};

function normalizeModel(raw) {
  const m = String(raw || '').trim();
  if (ALLOWED_MODELS.includes(m)) return m;
  if (Object.prototype.hasOwnProperty.call(LEGACY_MODEL_ALIASES, m)) {
    return LEGACY_MODEL_ALIASES[m];
  }
  return DEFAULT_CONFIG.model;
}

function normalizeTone(raw) {
  const t = String(raw || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(ALLOWED_TONES, t) ? t : DEFAULT_CONFIG.tone;
}

function normalizeEnabledChannels(raw) {
  if (!Array.isArray(raw)) return [...DEFAULT_CONFIG.enabled_channels];
  const out = [];
  for (const ch of raw) {
    const clean = String(ch || '').trim().toLowerCase();
    if (ALLOWED_CHANNELS.includes(clean) && !out.includes(clean)) {
      out.push(clean);
    }
  }
  return out;
}

function normalizeEnabledDepartments(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const id of raw) {
    const clean = String(id || '').trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function normalizeDepartmentRules(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    const val = String(v || '').trim().slice(0, 500);
    if (key && val) out[key] = val;
  }
  return out;
}

function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const maxHist = Number(src.max_history_messages);
  const hasDelay = src.send_delay_seconds !== undefined && src.send_delay_seconds !== null && String(src.send_delay_seconds).trim() !== '';
  const rawDelay = hasDelay ? Number(src.send_delay_seconds) : DEFAULT_CONFIG.send_delay_seconds;
  const hasMaxAuto = src.max_auto_replies_per_conversation !== undefined
    && src.max_auto_replies_per_conversation !== null
    && String(src.max_auto_replies_per_conversation).trim() !== '';
  const rawMaxAuto = hasMaxAuto ? Number(src.max_auto_replies_per_conversation) : DEFAULT_CONFIG.max_auto_replies_per_conversation;
  const hasMaxTok = src.max_output_tokens !== undefined
    && src.max_output_tokens !== null
    && String(src.max_output_tokens).trim() !== '';
  const rawMaxTok = hasMaxTok ? Number(src.max_output_tokens) : DEFAULT_CONFIG.max_output_tokens;
  const hasInactivity = src.auto_reply_inactivity_minutes !== undefined
    && src.auto_reply_inactivity_minutes !== null
    && String(src.auto_reply_inactivity_minutes).trim() !== '';
  const rawInactivity = hasInactivity ? Number(src.auto_reply_inactivity_minutes) : DEFAULT_CONFIG.auto_reply_inactivity_minutes;
  const inactivityAction = String(src.auto_reply_inactivity_action || DEFAULT_CONFIG.auto_reply_inactivity_action).trim().toLowerCase();
  const orchMode = String(src.orchestration_mode || DEFAULT_CONFIG.orchestration_mode).trim();
  const allowedTtsModels = ['gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts'];
  const allowedTtsVoices = ['Aoede', 'Kore', 'Zephyr', 'Puck', 'Charon', 'Fenrir'];
  const allowedTtsAutoModes = ['off', 'mirror', 'always'];
  const rawTtsModel = String(src.tts_model || DEFAULT_CONFIG.tts_model).trim();
  const rawTtsVoice = String(src.tts_voice || DEFAULT_CONFIG.tts_voice).trim();
  const rawTtsAutoMode = String(src.tts_auto_mode || DEFAULT_CONFIG.tts_auto_mode).trim().toLowerCase();
  const hasTtsMaxChars = src.tts_max_chars !== undefined && src.tts_max_chars !== null && String(src.tts_max_chars).trim() !== '';
  const rawTtsMaxChars = hasTtsMaxChars ? Number(src.tts_max_chars) : DEFAULT_CONFIG.tts_max_chars;
  return {
    enabled: Boolean(src.enabled),
    api_key: typeof src.api_key === 'string' ? src.api_key.trim() : '',
    model: normalizeModel(src.model),
    company_name: String(src.company_name || '').trim().slice(0, 120),
    tone: normalizeTone(src.tone),
    custom_instructions: String(src.custom_instructions || '').trim().slice(0, 2000),
    knowledge_base: String(src.knowledge_base || '').trim().slice(0, 12000),
    include_media: src.include_media === undefined ? true : Boolean(src.include_media),
    allow_groups: Boolean(src.allow_groups),
    max_history_messages: Number.isFinite(maxHist) ? Math.max(5, Math.min(30, Math.floor(maxHist))) : DEFAULT_CONFIG.max_history_messages,
    enabled_channels: src.enabled_channels !== undefined
      ? normalizeEnabledChannels(src.enabled_channels)
      : [...DEFAULT_CONFIG.enabled_channels],
    enabled_departments: src.enabled_departments !== undefined
      ? normalizeEnabledDepartments(src.enabled_departments)
      : [],
    send_delay_seconds: Number.isFinite(rawDelay)
      ? Math.max(0, Math.min(120, Math.floor(rawDelay)))
      : DEFAULT_CONFIG.send_delay_seconds,
    routing_enabled: src.routing_enabled === undefined ? true : Boolean(src.routing_enabled),
    department_rules: normalizeDepartmentRules(src.department_rules),
    handoff_keywords: String(src.handoff_keywords || '').trim().slice(0, 600),
    handoff_message: src.handoff_message !== undefined
      ? String(src.handoff_message || '').trim().slice(0, 600)
      : DEFAULT_CONFIG.handoff_message,
    orchestration_mode: ['rules_only', 'ai_fallback'].includes(orchMode) ? orchMode : DEFAULT_CONFIG.orchestration_mode,
    max_auto_replies_per_conversation: Number.isFinite(rawMaxAuto)
      ? Math.max(0, Math.min(30, Math.floor(rawMaxAuto)))
      : DEFAULT_CONFIG.max_auto_replies_per_conversation,
    max_output_tokens: Number.isFinite(rawMaxTok)
      ? Math.max(150, Math.min(1200, Math.floor(rawMaxTok)))
      : DEFAULT_CONFIG.max_output_tokens,
    autocomplete_enabled: src.autocomplete_enabled === undefined ? true : Boolean(src.autocomplete_enabled),
    auto_reply_inactivity_minutes: Number.isFinite(rawInactivity)
      ? Math.max(0, Math.min(1440, Math.floor(rawInactivity)))
      : DEFAULT_CONFIG.auto_reply_inactivity_minutes,
    auto_reply_farewell_message: (src.auto_reply_farewell_message !== undefined && String(src.auto_reply_farewell_message || '').trim() !== '')
      ? String(src.auto_reply_farewell_message).trim().slice(0, 800)
      : DEFAULT_CONFIG.auto_reply_farewell_message,
    auto_reply_inactivity_action: ['pending', 'close'].includes(inactivityAction)
      ? inactivityAction
      : DEFAULT_CONFIG.auto_reply_inactivity_action,
    tts_enabled: Boolean(src.tts_enabled),
    tts_model: allowedTtsModels.includes(rawTtsModel) ? rawTtsModel : DEFAULT_CONFIG.tts_model,
    tts_voice: allowedTtsVoices.includes(rawTtsVoice) ? rawTtsVoice : DEFAULT_CONFIG.tts_voice,
    tts_style: normalizeTone(src.tts_style || src.tone || DEFAULT_CONFIG.tts_style),
    tts_max_chars: Number.isFinite(rawTtsMaxChars)
      ? Math.max(120, Math.min(900, Math.floor(rawTtsMaxChars)))
      : DEFAULT_CONFIG.tts_max_chars,
    tts_auto_mode: allowedTtsAutoModes.includes(rawTtsAutoMode) ? rawTtsAutoMode : DEFAULT_CONFIG.tts_auto_mode,
    tts_hybrid_copyable: src.tts_hybrid_copyable === undefined ? true : Boolean(src.tts_hybrid_copyable),
    updated_at: src.updated_at || null,
    updated_by: src.updated_by || null,
  };
}

function resolveEffectiveConfig(savedConfig = {}, env = process.env) {
  const src = savedConfig && typeof savedConfig === 'object' ? savedConfig : {};
  const savedKey = typeof src.api_key === 'string' ? src.api_key.trim() : '';
  const envKey = env && typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
  const envModel = env && typeof env.GEMINI_MODEL === 'string' ? env.GEMINI_MODEL.trim() : '';
  const clearedByAdmin = src.api_key_cleared === true;

  let effectiveKey = '';
  let apiKeySource = 'none';
  if (savedKey) {
    effectiveKey = savedKey;
    apiKeySource = 'firestore';
  } else if (!clearedByAdmin && envKey) {
    effectiveKey = envKey;
    apiKeySource = 'env';
  }

  const effectiveModel = src.model ? src.model : (envModel || undefined);
  const normalized = normalizeConfig({
    ...src,
    api_key: effectiveKey,
    ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
  });

  return {
    ...normalized,
    api_key_source: apiKeySource,
    env_api_key_available: Boolean(envKey),
    api_key_cleared: clearedByAdmin,
  };
}

function maskApiKey(key) {
  const clean = String(key || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

function sanitizeConfigForClient(rawConfig) {
  const src = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const cfg = normalizeConfig(src);
  const apiKeySource = src.api_key_source || (cfg.api_key ? 'firestore' : 'none');
  return {
    enabled: cfg.enabled,
    has_api_key: Boolean(cfg.api_key),
    api_key_masked: maskApiKey(cfg.api_key),
    api_key_source: apiKeySource,
    env_api_key_available: Boolean(src.env_api_key_available),
    model: cfg.model,
    company_name: cfg.company_name,
    tone: cfg.tone,
    custom_instructions: cfg.custom_instructions,
    knowledge_base: cfg.knowledge_base,
    include_media: cfg.include_media,
    allow_groups: cfg.allow_groups,
    max_history_messages: cfg.max_history_messages,
    enabled_channels: cfg.enabled_channels,
    enabled_departments: cfg.enabled_departments,
    send_delay_seconds: cfg.send_delay_seconds,
    routing_enabled: cfg.routing_enabled,
    department_rules: cfg.department_rules,
    handoff_keywords: cfg.handoff_keywords,
    handoff_message: cfg.handoff_message,
    orchestration_mode: cfg.orchestration_mode,
    max_auto_replies_per_conversation: cfg.max_auto_replies_per_conversation,
    max_output_tokens: cfg.max_output_tokens,
    autocomplete_enabled: cfg.autocomplete_enabled,
    auto_reply_inactivity_minutes: cfg.auto_reply_inactivity_minutes,
    auto_reply_farewell_message: cfg.auto_reply_farewell_message,
    auto_reply_inactivity_action: cfg.auto_reply_inactivity_action,
    tts_enabled: cfg.tts_enabled,
    tts_model: cfg.tts_model,
    tts_voice: cfg.tts_voice,
    tts_style: cfg.tts_style,
    tts_max_chars: cfg.tts_max_chars,
    tts_auto_mode: cfg.tts_auto_mode,
    tts_hybrid_copyable: cfg.tts_hybrid_copyable,
    updated_at: cfg.updated_at,
  };
}

function isCopilotAllowedForConversation(rawConfig, conversation) {
  const cfg = normalizeConfig(rawConfig);
  if (!cfg.enabled) {
    return { allowed: false, reason: 'disabled_global', message: 'O Copiloto IA está desativado pelo administrador em IA Humanizada.' };
  }
  if (!cfg.api_key) {
    return { allowed: false, reason: 'not_configured', message: 'Chave da API Gemini ainda não configurada em IA Humanizada.' };
  }
  if (!conversation) {
    return { allowed: true };
  }
  if (conversation.ai_disabled) {
    return { allowed: false, reason: 'disabled_conversation', message: 'O Copiloto IA foi desativado para este atendimento específico.' };
  }
  if (conversation.is_group && !cfg.allow_groups) {
    return { allowed: false, reason: 'disabled_groups', message: 'O Copiloto IA está desativado para grupos.' };
  }
  const ch = String(conversation.channel || 'whatsapp').trim().toLowerCase();
  if (!cfg.enabled_channels.includes(ch)) {
    return { allowed: false, reason: 'disabled_channel', message: `O Copiloto IA está desativado para o canal ${ch}.` };
  }
  const isManualAbsolute = Boolean(conversation.ai_auto_reply && conversation.ai_auto_reply_manual);
  if (!isManualAbsolute && cfg.enabled_departments.length > 0) {
    const deptId = conversation.departamento_id != null ? String(conversation.departamento_id) : '';
    if (!deptId || !cfg.enabled_departments.includes(deptId)) {
      return { allowed: false, reason: 'disabled_department', message: 'O Copiloto IA não está habilitado para o departamento deste atendimento.' };
    }
  }
  return { allowed: true };
}

function normalizeMime(rawMime) {
  return String(rawMime || '').split(';')[0].trim().toLowerCase();
}

function extractSafeUploadFilename(mediaPath) {
  if (!mediaPath || typeof mediaPath !== 'string') return null;
  const cleaned = mediaPath.split('?')[0].split('#')[0].trim();
  const prefix = '/api/uploads/';
  if (!cleaned.startsWith(prefix)) return null;
  const rawName = cleaned.slice(prefix.length);
  if (!rawName) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(rawName);
  } catch (e) {
    return null;
  }
  if (!decoded || decoded.includes('..') || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
    return null;
  }
  return decoded;
}

function readSafeMediaParts(messages = [], uploadsDir = DEFAULT_UPLOADS_DIR) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const baseDir = path.resolve(uploadsDir);
  const candidates = [];

  for (let i = messages.length - 1; i >= 0 && candidates.length < MAX_MEDIA_FILES; i--) {
    const m = messages[i];
    if (!m || !m.media_path) continue;
    const mime = normalizeMime(m.media_mime);
    if (!ALLOWED_MEDIA_MIMES.has(mime)) continue;
    const filename = extractSafeUploadFilename(m.media_path);
    if (!filename) continue;

    const resolved = path.resolve(baseDir, filename);
    if (path.dirname(resolved) !== baseDir) continue;
    if (!fs.existsSync(resolved)) continue;

    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_MEDIA_BYTES) continue;
      const buf = fs.readFileSync(resolved);
      candidates.push({
        inline_data: {
          mime_type: mime,
          data: buf.toString('base64'),
        },
      });
    } catch (e) {
      // ignora erro pontual de leitura sem quebrar geração textual
    }
  }

  return candidates.reverse();
}

function buildBusinessHoursPromptBlock(automationSettings, now = Date.now()) {
  if (!automationSettings || !automationSettings.horario_atendimento || !automationSettings.horario_atendimento.habilitado) {
    return '';
  }
  try {
    const { isWithinBusinessHours, formatBusinessHoursSummary } = require('../automations/engine');
    const aberto = isWithinBusinessHours(automationSettings, now);
    const resumo = formatBusinessHoursSummary(automationSettings);
    const fuso = automationSettings.fuso_horario || 'America/Sao_Paulo';
    return [
      '',
      'Horário comercial em tempo real (sincronizado com Automações):',
      `- Status da empresa AGORA (${fuso}): ${aberto ? 'ABERTA (dentro do expediente)' : 'FECHADA (fora do expediente)'}.`,
      resumo ? `- Horário configurado: ${resumo}.` : '',
      !aberto
        ? '- Como estamos fora do expediente agora, informe gentilmente ao cliente que a equipe humana retorna no próximo horário de atendimento, mas já ajude no que puder usando a Base de Conhecimento.'
        : '',
    ].filter(Boolean).join('\n');
  } catch (e) {
    return '';
  }
}

function buildSystemInstruction(cfg, toneOverride, automationSettings = null, now = Date.now()) {
  const toneKey = normalizeTone(toneOverride || cfg.tone);
  const toneDesc = ALLOWED_TONES[toneKey];
  const lines = [
    'Você é um Copiloto de Atendimento Humanizado em português do Brasil.',
    'Seu papel é auxiliar o atendente humano a responder clientes com naturalidade, clareza e empatia.',
    `Tom de voz desejado: ${toneDesc}.`,
  ];

  if (cfg.company_name) {
    lines.push(`Empresa: ${cfg.company_name}.`);
  }

  lines.push(
    'Regras obrigatórias:',
    '- Nunca invente preços, prazos, estoques ou políticas que não estejam explicitamente na Base de Conhecimento ou no histórico.',
    '- Se faltar alguma informação para responder com certeza, sugira uma resposta educada pedindo um instante para verificar ou solicitando o detalhe ao cliente.',
    '- Evite linguagem robótica, jargões técnicos desnecessários e textos longos demais.',
    '- Considere que o cliente pode mandar áudios ou imagens anexados; interprete-os quando presentes.'
  );

  const hoursBlock = buildBusinessHoursPromptBlock(automationSettings, now);
  if (hoursBlock) {
    lines.push(hoursBlock);
  }

  if (cfg.custom_instructions) {
    lines.push('', 'Instruções personalizadas da empresa:', cfg.custom_instructions);
  }
  if (cfg.knowledge_base) {
    lines.push('', 'Base de Conhecimento (FAQ / Produtos / Políticas):', cfg.knowledge_base);
  }

  return lines.join('\n');
}

function buildConversationTranscript({ conversation = {}, messages = [] }) {
  const channel = String(conversation.channel || 'whatsapp').toUpperCase();
  const clientName = conversation.contato_nome || conversation.telefone || conversation.wa_id || 'Cliente';
  const meta = [`Canal: ${channel}`, `Cliente: ${clientName}`];
  if (conversation.contato_empresa) meta.push(`Empresa/Ref: ${conversation.contato_empresa}`);
  if (conversation.olx_ad_title) meta.push(`Anúncio OLX: ${conversation.olx_ad_title}`);
  if (conversation.contato_anotacoes) meta.push(`Anotações internas: ${conversation.contato_anotacoes}`);

  const lines = ['--- CONTEXTO DO ATENDIMENTO ---', ...meta, '', '--- HISTÓRICO RECENTE ---'];
  if (!Array.isArray(messages) || messages.length === 0) {
    lines.push('(Nenhuma mensagem registrada ainda)');
  } else {
    for (const m of messages) {
      const role = m.direction === 'outgoing' ? '[Atendente]' : '[Cliente]';
      const tipo = m.type && m.type !== 'text' ? ` (${m.type})` : '';
      const content = String(m.content || '').trim() || (m.type ? `[${m.type}]` : '[vazio]');
      lines.push(`${role}${tipo}: ${content}`);
    }
  }
  return lines.join('\n');
}

function detectKeywordHandoff(messages = [], handoffKeywords = '') {
  const kws = String(handoffKeywords || '')
    .split(/[,;\n]+/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
  if (!kws.length) return null;

  const recentIncoming = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.direction === 'incoming')
    .slice(-3);
  for (let i = recentIncoming.length - 1; i >= 0; i--) {
    const content = String(recentIncoming[i].content || '').toLowerCase();
    for (const kw of kws) {
      if (content.includes(kw)) return kw;
    }
  }
  return null;
}

function normalizeBriefingPoints(rawPoints) {
  if (!Array.isArray(rawPoints)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawPoints) {
    const clean = String(item || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!clean || clean.length < 2) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 6) break;
  }
  return out;
}

function mergeBriefing(existing = null, incoming = null, opts = {}) {
  const prev = existing && typeof existing === 'object' ? existing : {};
  const inc = incoming && typeof incoming === 'object' ? incoming : {};
  const now = Number(opts.now) || Date.now();

  const summary = (typeof inc.summary === 'string' && inc.summary.trim())
    ? inc.summary.trim().slice(0, 300)
    : (typeof prev.summary === 'string' ? prev.summary.trim().slice(0, 300) : '');

  const combinedRaw = [
    ...(Array.isArray(inc.key_points) ? inc.key_points : []),
    ...(Array.isArray(prev.key_points) ? prev.key_points : []),
  ];
  const key_points = normalizeBriefingPoints(combinedRaw);

  const next_step = (typeof inc.next_step === 'string' && inc.next_step.trim())
    ? inc.next_step.trim().slice(0, 240)
    : (typeof prev.next_step === 'string' ? prev.next_step.trim().slice(0, 240) : '');

  const suggested_department_id = inc.suggested_department_id
    ? String(inc.suggested_department_id)
    : (prev.suggested_department_id ? String(prev.suggested_department_id) : null);
  const suggested_department_name = inc.suggested_department_name
    ? String(inc.suggested_department_name).trim().slice(0, 100)
    : (prev.suggested_department_name ? String(prev.suggested_department_name).trim().slice(0, 100) : null);
  const reason = (typeof inc.reason === 'string' && inc.reason.trim())
    ? inc.reason.trim().slice(0, 200)
    : (typeof prev.reason === 'string' ? prev.reason.trim().slice(0, 200) : '');

  let alert_type = prev.alert_type || null;
  let alert_message = prev.alert_message || null;
  if (opts.clearAlert) {
    alert_type = null;
    alert_message = null;
  }
  if (opts.alert_type) {
    alert_type = String(opts.alert_type);
    alert_message = opts.alert_message ? String(opts.alert_message).trim().slice(0, 240) : null;
  }

  const unable_to_answer = opts.clearAlert
    ? false
    : Boolean(inc.unable_to_answer || alert_type === 'unable_to_answer' || prev.unable_to_answer);

  const hasContent = Boolean(
    summary
    || key_points.length > 0
    || next_step
    || suggested_department_id
    || reason
    || alert_type
  );
  if (!hasContent) return null;

  return {
    summary,
    key_points,
    next_step,
    suggested_department_id,
    suggested_department_name,
    reason,
    unable_to_answer,
    alert_type,
    alert_message,
    updated_at: now,
  };
}

function sanitizeCustomerText(rawText) {
  let out = String(rawText || '');
  if (!out) return '';
  // Remove blocos completos (tolerando 1 ou 2 colchetes, espaços e cercas markdown)
  out = out.replace(/(?:```(?:json)?\s*)?\[{1,2}\s*ROUTING_JSON\s*\]{1,2}[\s\S]*?\[{1,2}\s*\/\s*ROUTING_JSON\s*\]{1,2}(?:\s*```)?/gi, '');
  // Remove blocos truncados/sem fechamento até o fim da string
  out = out.replace(/(?:```(?:json)?\s*)?\[{1,2}\s*ROUTING_JSON\s*\]{0,2}[\s\S]*$/gi, '');
  // Remove quaisquer tags residuais isoladas
  out = out.replace(/\[{1,2}\s*\/?\s*ROUTING_JSON\s*\]{1,2}/gi, '');
  // Normaliza excesso de linhas em branco resultante da remoção
  out = out.replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

function tryParseJsonObject(raw) {
  const cleaned = String(raw || '')
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();
  if (!cleaned || !cleaned.startsWith('{')) return null;
  try {
    const obj = JSON.parse(cleaned);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch (e) {
    return null;
  }
}

function extractPartialRoutingFields(rawJsonFragment) {
  const src = String(rawJsonFragment || '');
  if (!src) return null;
  const out = {};
  const strField = (name) => {
    const m = src.match(new RegExp(`"${name}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, 'i'));
    if (!m) return null;
    try { return JSON.parse(`"${m[1]}"`); } catch (e) { return m[1]; }
  };
  const boolField = (name) => {
    const m = src.match(new RegExp(`"${name}"\\s*:\\s*(true|false)`, 'i'));
    return m ? m[1].toLowerCase() === 'true' : undefined;
  };
  const deptId = strField('department_id');
  if (deptId && deptId.toLowerCase() !== 'null' && deptId !== 'ID_OU_NULL') out.department_id = deptId;
  const deptName = strField('department_name');
  if (deptName) out.department_name = deptName;
  const handoff = boolField('handoff_recommended');
  if (handoff !== undefined) out.handoff_recommended = handoff;
  const unable = boolField('unable_to_answer');
  if (unable !== undefined) out.unable_to_answer = unable;
  const reason = strField('reason');
  if (reason) out.reason = reason;
  const summary = strField('summary');
  if (summary) out.summary = summary;
  const nextStep = strField('next_step');
  if (nextStep) out.next_step = nextStep;
  return Object.keys(out).length > 0 ? out : null;
}

function parseRoutingBlock(rawText, departments = [], cfg = {}, matchedKeyword = null) {
  const textStr = String(rawText || '').trim();
  let parsed = null;
  let cleanText = '';

  // 1. Tenta JSON estruturado nativo (responseMimeType: application/json)
  const directJson = tryParseJsonObject(textStr);
  if (directJson && (
    typeof directJson.reply === 'string'
    || Object.prototype.hasOwnProperty.call(directJson, 'department_id')
    || Object.prototype.hasOwnProperty.call(directJson, 'handoff_recommended')
    || Object.prototype.hasOwnProperty.call(directJson, 'summary')
  )) {
    parsed = directJson;
    cleanText = sanitizeCustomerText(typeof directJson.reply === 'string' ? directJson.reply : '');
  } else {
    // 2. Fallback tolerante para blocos [[ROUTING_JSON]]...[[/ROUTING_JSON]] (incluindo colchetes simples/desbalanceados e truncados)
    const closedRe = /(?:```(?:json)?\s*)?\[{1,2}\s*ROUTING_JSON\s*\]{1,2}([\s\S]*?)\[{1,2}\s*\/\s*ROUTING_JSON\s*\]{1,2}(?:\s*```)?/i;
    const unclosedRe = /(?:```(?:json)?\s*)?\[{1,2}\s*ROUTING_JSON\s*\]{1,2}([\s\S]*)$/i;
    const matchClosed = textStr.match(closedRe);
    const matchUnclosed = !matchClosed ? textStr.match(unclosedRe) : null;
    const rawJsonBody = matchClosed ? matchClosed[1] : (matchUnclosed ? matchUnclosed[1] : null);

    cleanText = sanitizeCustomerText(textStr);

    if (rawJsonBody) {
      const trimmedBody = String(rawJsonBody).trim();
      parsed = tryParseJsonObject(trimmedBody);
      if (!parsed) {
        const start = trimmedBody.indexOf('{');
        const end = trimmedBody.lastIndexOf('}');
        if (start >= 0 && end > start) {
          parsed = tryParseJsonObject(trimmedBody.slice(start, end + 1));
        }
      }
      if (!parsed) {
        parsed = extractPartialRoutingFields(trimmedBody);
      }
    }
  }

  const deptList = Array.isArray(departments) ? departments : [];
  let dept = null;
  if (parsed && parsed.department_id) {
    dept = deptList.find((d) => String(d.id) === String(parsed.department_id)) || null;
  }
  if (!dept && parsed && parsed.department_name) {
    const targetName = String(parsed.department_name).trim().toLowerCase();
    dept = deptList.find((d) => String(d.nome || '').trim().toLowerCase() === targetName) || null;
  }

  const handoffByModel = Boolean(parsed && parsed.handoff_recommended);
  const unableToAnswer = Boolean(parsed && parsed.unable_to_answer);
  const handoffRecommended = handoffByModel || Boolean(matchedKeyword);
  const reason = (parsed && parsed.reason ? String(parsed.reason).trim().slice(0, 180) : '')
    || (matchedKeyword ? `Palavra-chave detectada: "${matchedKeyword}"` : '');

  const tpl = String(cfg.handoff_message || DEFAULT_CONFIG.handoff_message);
  const handoffMessagePreview = dept
    ? tpl.replace(/\{\{\s*departamento\s*\}\}/gi, dept.nome)
    : tpl.replace(/\{\{\s*departamento\s*\}\}/gi, 'responsável');

  const summary = parsed && typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 300) : '';
  const keyPoints = parsed ? normalizeBriefingPoints(parsed.key_points) : [];
  const nextStep = parsed && typeof parsed.next_step === 'string' ? parsed.next_step.trim().slice(0, 240) : '';
  const hasBriefing = Boolean(summary || keyPoints.length || nextStep || dept || reason || unableToAnswer);

  return {
    cleanText,
    routing: {
      suggested_department_id: dept ? String(dept.id) : null,
      suggested_department_name: dept ? dept.nome : null,
      handoff_recommended: handoffRecommended,
      unable_to_answer: unableToAnswer,
      matched_keyword: matchedKeyword || null,
      reason,
      handoff_message_preview: handoffMessagePreview,
    },
    briefing: hasBriefing
      ? {
        summary,
        key_points: keyPoints,
        next_step: nextStep,
        suggested_department_id: dept ? String(dept.id) : null,
        suggested_department_name: dept ? dept.nome : null,
        reason,
        unable_to_answer: unableToAnswer,
      }
      : null,
  };
}

function buildUserPrompt({ mode, conversation, messages, draft, departments = [], config = {}, skipRouting = false, manualAutoAbsolute = false, includeBriefing = false, structuredOutput = false }) {
  const transcript = buildConversationTranscript({ conversation, messages });

  if (mode === 'humanize') {
    const cleanDraft = String(draft || '').trim().slice(0, 2000);
    return [
      transcript,
      '',
      '--- TAREFA: HUMANIZAR RASCUNHO DO ATENDENTE ---',
      `Rascunho original do atendente: "${cleanDraft}"`,
      'Reescreva esse rascunho de forma humanizada, natural e cordial em português do Brasil, preservando 100% dos fatos, valores e intenção do atendente.',
      'Retorne APENAS a mensagem pronta para enviar ao cliente, sem aspas nem prefácios.',
    ].join('\n');
  }

  if (mode === 'summarize') {
    return [
      transcript,
      '',
      '--- TAREFA: RESUMIR ATENDIMENTO PARA A EQUIPE ---',
      'Faça um resumo interno objetivo em 3 a 5 tópicos curtos (Assunto principal, O que o cliente pediu/enviou, O que já foi respondido e Próximo passo sugerido).',
      'Use tópicos com "• " em português do Brasil.',
    ].join('\n');
  }

  // default: suggest / suggest_no_route
  const noRoute = Boolean(skipRouting) || mode === 'suggest_no_route';
  const parts = [
    transcript,
    '',
    '--- TAREFA: SUGERIR PRÓXIMA RESPOSTA ---',
    'Com base no histórico (e nos áudios/imagens anexados, se houver), redija a melhor resposta humanizada para o atendente enviar agora ao cliente.',
  ];

  if (noRoute) {
    parts.push(
      'Retorne APENAS o texto da resposta pronta para envio, sem aspas, sem explicações e sem prefácios como "Sugestão:".',
      '',
      '--- REGRA OBRIGATÓRIA: RESPONDER SEM ENCAMINHAR ---',
      '- Responda diretamente à solicitação ou dúvida do cliente de forma clara, completa e prestativa.',
      '- NÃO encaminhe, NÃO transfira e NÃO mencione encaminhamento para outro departamento ou outro atendente.'
    );
    return parts.filter((x) => x !== '').join('\n');
  }

  const cfg = normalizeConfig(config);
  const hasDepts = Array.isArray(departments) && departments.length > 0;
  const shouldEmitMetadata = (cfg.routing_enabled && hasDepts) || Boolean(includeBriefing) || Boolean(manualAutoAbsolute);
  if (!shouldEmitMetadata) {
    parts.push('Retorne APENAS o texto da resposta pronta para envio, sem aspas, sem explicações e sem prefácios como "Sugestão:".');
    return parts.filter((x) => x !== '').join('\n');
  }

  const deptLines = hasDepts
    ? departments.map((d) => {
      const rule = cfg.department_rules[String(d.id)] || d.descricao || '';
      return `- id="${d.id}" | nome="${d.nome}"${rule ? ` | critérios: ${rule}` : ''}`;
    })
    : [];
  const handoffRef = !manualAutoAbsolute && cfg.handoff_message
    ? `Referência de mensagem padrão ao encaminhar para outro setor (adapte naturalmente se recomendar encaminhamento): "${cfg.handoff_message}".`
    : '';

  parts.push(
    '',
    '--- ANÁLISE DE ATENDIMENTO, REPASSE AO ATENDENTE E ROTEAMENTO ---',
    hasDepts ? 'Departamentos disponíveis na empresa:' : '',
    ...deptLines,
    cfg.handoff_keywords ? `Gatilhos de encaminhamento humano: ${cfg.handoff_keywords}` : '',
    handoffRef,
    manualAutoAbsolute
      ? 'IMPORTANTE: O modo automático contínuo foi acionado manualmente pelo atendente nesta conversa. NÃO diga que vai transferir de setor nem se despeça — continue respondendo ao cliente normalmente e preencha os campos de repasse (summary, key_points, next_step e department_id sugerido) para o atendente no painel.'
      : '',
    'Marque "unable_to_answer": true SOMENTE se faltar informação essencial na Base de Conhecimento ou no histórico e você não conseguir responder com certeza (ex.: preço, estoque ou dado específico não cadastrado). Nesse caso, responda educadamente que vai verificar com a equipe e detalhe no campo "next_step" o que o atendente precisa responder.'
  );

  if (structuredOutput) {
    parts.push(
      'Retorne APENAS um objeto JSON válido seguindo o schema fornecido.',
      '- No campo "reply", coloque APENAS a mensagem natural e pronta para enviar ao cliente, sem aspas externas, sem prefácios, sem JSON e sem tags técnicas.',
      '- Em "department_id", informe o ID exato do departamento acima ou null.'
    );
  } else {
    parts.push(
      'Retorne o texto pronto para enviar ao cliente (sem aspas nem prefácios) e, ao FINAL em uma nova linha, adicione EXATAMENTE o bloco JSON abaixo (que será removido antes de enviar ao cliente):',
      '[[ROUTING_JSON]]{"department_id":"ID_OU_NULL","handoff_recommended":false,"unable_to_answer":false,"reason":"motivo curto em 1 frase","summary":"resumo curto em 1 frase do pedido/assunto do cliente","key_points":["dado ou aspecto importante 1","aspecto 2"],"next_step":"pendência ou próximo passo para o atendente (ou vazio)"}[[/ROUTING_JSON]]'
    );
  }

  return parts.filter((x) => x !== '').join('\n');
}

function mapGeminiHttpError(status, bodyText) {
  const detail = bodyText ? String(bodyText).replace(/\s+/g, ' ').trim().slice(0, 180) : '';
  if (status === 400 || status === 401 || status === 403) {
    return detail
      ? `Chave da API Gemini inválida ou sem permissão (${detail}).`
      : 'Chave da API Gemini inválida ou sem permissão. Verifique em IA Humanizada.';
  }
  if (status === 404) {
    return detail
      ? `Modelo Gemini indisponível (${detail}). Selecione outro modelo em IA Humanizada.`
      : 'Modelo Gemini selecionado indisponível. Selecione outro modelo em IA Humanizada.';
  }
  if (status === 429) {
    return 'Limite temporário do plano Gemini atingido. Aguarde alguns segundos e tente novamente.';
  }
  if (status >= 500) {
    return 'Modelo Gemini temporariamente sobrecarregado (alta demanda). Tente novamente ou selecione gemini-3.5-flash-lite.';
  }
  return `Erro ao consultar Gemini (HTTP ${status})${detail ? ': ' + detail : ''}`;
}

async function callGemini({
  apiKey,
  model,
  systemInstruction,
  userText,
  mediaParts = [],
  maxOutputTokens = DEFAULT_CONFIG.max_output_tokens,
  responseMimeType = null,
  responseSchema = null,
  fetchImpl = global.fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    const err = new Error('Chave da API Gemini não configurada.');
    err.statusCode = 400;
    throw err;
  }
  const safeModel = normalizeModel(model);
  if (typeof fetchImpl !== 'function') {
    const err = new Error('Ambiente Node.js sem suporte a fetch.');
    err.statusCode = 500;
    throw err;
  }

  const parts = [{ text: String(userText || '') }, ...(Array.isArray(mediaParts) ? mediaParts : [])];
  const generationConfig = {
    temperature: 0.65,
    maxOutputTokens: Math.max(150, Math.min(2048, Math.floor(Number(maxOutputTokens) || 600))),
  };
  if (responseMimeType) {
    generationConfig.responseMimeType = responseMimeType;
  }
  if (responseSchema && typeof responseSchema === 'object') {
    generationConfig.responseSchema = responseSchema;
  }

  const body = {
    system_instruction: {
      parts: [{ text: String(systemInstruction || '') }],
    },
    contents: [
      {
        role: 'user',
        parts,
      },
    ],
    generationConfig,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const url = `${GEMINI_BASE_URL}/${encodeURIComponent(safeModel)}:generateContent`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': cleanKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const latencyMs = Date.now() - startedAt;
    const rawText = await res.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch (e) { /* mantém null */ }

    if (!res.ok) {
      const apiErrMsg = parsed && parsed.error && parsed.error.message ? parsed.error.message : rawText;
      const err = new Error(mapGeminiHttpError(res.status, apiErrMsg));
      err.statusCode = res.status === 429 ? 429 : (res.status >= 400 && res.status < 500 ? 400 : 502);
      err.httpStatus = res.status;
      throw err;
    }

    const candidates = parsed && Array.isArray(parsed.candidates) ? parsed.candidates : [];
    const finishReason = candidates[0] && candidates[0].finishReason ? String(candidates[0].finishReason) : null;
    const firstParts = candidates[0] && candidates[0].content && Array.isArray(candidates[0].content.parts)
      ? candidates[0].content.parts
      : [];
    const text = firstParts
      .filter((p) => p && typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('')
      .trim() || firstParts.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('').trim();

    if (finishReason === 'MAX_TOKENS') {
      console.warn(`[gemini-copilot] Aviso: resposta atingiu limite de tokens (MAX_TOKENS, model=${safeModel}, maxOutputTokens=${generationConfig.maxOutputTokens}).`);
    }

    if (!text) {
      const safetyBlocked = finishReason === 'SAFETY' || finishReason === 'RECITATION';
      const err = new Error(
        safetyBlocked
          ? 'O Gemini bloqueou a resposta pelos filtros de segurança para esta mensagem. Tente reformular.'
          : 'O Gemini não retornou texto para esta solicitação. Tente novamente.'
      );
      err.statusCode = 502;
      throw err;
    }

    return {
      text,
      model: safeModel,
      latency_ms: latencyMs,
      finish_reason: finishReason,
    };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      const timeoutErr = new Error('Tempo limite esgotado ao consultar o Gemini. Tente novamente.');
      timeoutErr.statusCode = 504;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function generateCopilotResponse({
  mode = 'suggest',
  conversation = {},
  messages = [],
  draft = '',
  tone = null,
  config = {},
  departments = [],
  automationSettings = null,
  skipRouting = false,
  manualAutoAbsolute = false,
  includeBriefing = false,
  now = Date.now(),
  uploadsDir = DEFAULT_UPLOADS_DIR,
  fetchImpl = global.fetch,
}) {
  const cfg = normalizeConfig(config);
  const safeMode = ['suggest', 'suggest_no_route', 'humanize', 'summarize'].includes(mode) ? mode : 'suggest';
  const noRoute = Boolean(skipRouting) || safeMode === 'suggest_no_route';

  if (safeMode === 'humanize' && !String(draft || '').trim()) {
    const err = new Error('Digite um rascunho no campo de mensagem antes de clicar em Humanizar.');
    err.statusCode = 400;
    throw err;
  }

  const sliced = Array.isArray(messages) ? messages.slice(-cfg.max_history_messages) : [];
  const mediaParts = cfg.include_media ? readSafeMediaParts(sliced, uploadsDir) : [];
  const systemInstruction = buildSystemInstruction(cfg, tone, automationSettings, now);
  const hasDepts = Array.isArray(departments) && departments.length > 0;
  const shouldEmitMetadata = safeMode === 'suggest'
    && !noRoute
    && ((cfg.routing_enabled && hasDepts) || Boolean(includeBriefing) || Boolean(manualAutoAbsolute));

  const userText = buildUserPrompt({
    mode: safeMode,
    conversation,
    messages: sliced,
    draft,
    departments,
    config: cfg,
    skipRouting: noRoute,
    manualAutoAbsolute: Boolean(manualAutoAbsolute),
    includeBriefing: Boolean(includeBriefing),
    structuredOutput: shouldEmitMetadata,
  });

  // Reserva margem extra para o envelope JSON estruturado para que max_output_tokens fique dedicado à resposta ao cliente
  const effectiveMaxOutputTokens = shouldEmitMetadata
    ? Math.min(2048, cfg.max_output_tokens + 350)
    : cfg.max_output_tokens;

  const callArgs = {
    apiKey: cfg.api_key,
    model: cfg.model,
    systemInstruction,
    userText,
    mediaParts,
    maxOutputTokens: effectiveMaxOutputTokens,
    ...(shouldEmitMetadata
      ? { responseMimeType: 'application/json', responseSchema: COPILOT_METADATA_SCHEMA }
      : {}),
    fetchImpl,
  };

  let result;
  try {
    result = await callGemini(callArgs);
  } catch (err) {
    const canFallback = cfg.model !== DEFAULT_CONFIG.model
      && err && (err.httpStatus === 503 || err.httpStatus === 404);
    if (!canFallback) throw err;
    result = await callGemini({
      ...callArgs,
      model: DEFAULT_CONFIG.model,
    });
  }

  let finalText = result.text;
  let routing = null;
  let briefing = null;
  if (safeMode === 'suggest' && !noRoute && (cfg.routing_enabled || includeBriefing || manualAutoAbsolute)) {
    const matchedKw = detectKeywordHandoff(sliced, cfg.handoff_keywords);
    const parsed = parseRoutingBlock(result.text, departments, cfg, matchedKw);
    finalText = parsed.cleanText;
    routing = parsed.routing;
    briefing = parsed.briefing;
  } else {
    finalText = sanitizeCustomerText(finalText);
  }

  return {
    mode: safeMode,
    skip_routing: noRoute,
    text: finalText,
    routing,
    briefing,
    send_delay_seconds: cfg.send_delay_seconds,
    model: result.model,
    used_media_count: mediaParts.length,
    latency_ms: result.latency_ms,
    finish_reason: result.finish_reason || null,
  };
}

function parseAutocompleteSuggestions(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();
  if (!cleaned) return [];

  let arr = null;
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) arr = parsed;
  } catch (e) {
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start >= 0 && end > start) {
      try {
        const sliced = JSON.parse(cleaned.slice(start, end + 1));
        if (Array.isArray(sliced)) arr = sliced;
      } catch (e2) { /* fallback por linhas abaixo */ }
    }
  }

  if (!Array.isArray(arr)) {
    arr = cleaned
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').replace(/^["'`]+|["'`,]+$/g, '').trim())
      .filter(Boolean);
  }

  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const singleLine = String(item || '').replace(/\s*\r?\n+\s*/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 280);
    if (!singleLine || singleLine.length < 3) continue;
    const key = singleLine.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(singleLine);
    if (out.length >= 3) break;
  }
  return out;
}

async function generateAutocompleteSuggestions({
  conversation = {},
  messages = [],
  draft = '',
  config = {},
  automationSettings = null,
  now = Date.now(),
  fetchImpl = global.fetch,
}) {
  const cfg = normalizeConfig(config);
  const cleanDraft = String(draft || '').trim().slice(0, 400);
  if (cleanDraft.length < 2) {
    return { suggestions: [], model: cfg.model, latency_ms: 0 };
  }

  const sliced = Array.isArray(messages) ? messages.slice(-6) : [];
  const compactCfg = {
    ...cfg,
    knowledge_base: cfg.knowledge_base ? cfg.knowledge_base.slice(0, 2500) : '',
    custom_instructions: cfg.custom_instructions ? cfg.custom_instructions.slice(0, 800) : '',
  };
  const systemInstruction = buildSystemInstruction(compactCfg, cfg.tone, automationSettings, now);
  const transcript = buildConversationTranscript({ conversation, messages: sliced });
  const userText = [
    transcript,
    '',
    '--- TAREFA: AUTOCOMPLETE EM TEMPO REAL ---',
    `O atendente está digitando agora este início de mensagem para o cliente: "${cleanDraft}"`,
    'Gere 3 sugestões curtas, naturais e prontas para envio em português do Brasil que completem ou continuem o que o atendente está digitando, coerentes com o histórico do cliente.',
    'Regras:',
    '- Cada sugestão deve ser a mensagem completa pronta para substituir o campo de texto (incluindo ou melhorando o trecho já digitado).',
    '- Mantenha cada opção curta (1 a 2 frases) e sem quebras de linha.',
    '- Retorne APENAS um array JSON válido de strings, ex.: ["Sugestão 1", "Sugestão 2", "Sugestão 3"]. Sem texto extra nem markdown.',
  ].join('\n');

  let result;
  const acCallArgs = {
    apiKey: cfg.api_key,
    model: cfg.model,
    systemInstruction,
    userText,
    mediaParts: [],
    maxOutputTokens: 280,
    responseMimeType: 'application/json',
    responseSchema: AUTOCOMPLETE_SCHEMA,
    timeoutMs: 12000,
    fetchImpl,
  };
  try {
    result = await callGemini(acCallArgs);
  } catch (err) {
    const canFallback = cfg.model !== DEFAULT_CONFIG.model
      && err && (err.httpStatus === 503 || err.httpStatus === 404);
    if (!canFallback) throw err;
    result = await callGemini({
      ...acCallArgs,
      model: DEFAULT_CONFIG.model,
    });
  }

  return {
    suggestions: parseAutocompleteSuggestions(result.text),
    model: result.model,
    latency_ms: result.latency_ms,
  };
}

async function testConnection({ apiKey, model, fetchImpl = global.fetch }) {
  const safeModel = normalizeModel(model);
  const res = await callGemini({
    apiKey,
    model: safeModel,
    systemInstruction: 'Responda apenas com: OK',
    userText: 'Teste de conexão.',
    mediaParts: [],
    fetchImpl,
    timeoutMs: 15000,
  });
  return {
    ok: true,
    model: res.model,
    latency_ms: res.latency_ms,
    message: `Conexão validada com ${res.model} em ${res.latency_ms}ms.`,
  };
}

module.exports = {
  ALLOWED_MODELS,
  ALLOWED_TONES,
  ALLOWED_CHANNELS,
  ALLOWED_MEDIA_MIMES,
  COPILOT_METADATA_SCHEMA,
  AUTOCOMPLETE_SCHEMA,
  MAX_MEDIA_FILES,
  MAX_MEDIA_BYTES,
  DEFAULT_CONFIG,
  normalizeModel,
  normalizeTone,
  normalizeConfig,
  resolveEffectiveConfig,
  maskApiKey,
  sanitizeConfigForClient,
  sanitizeCustomerText,
  isCopilotAllowedForConversation,
  extractSafeUploadFilename,
  readSafeMediaParts,
  buildBusinessHoursPromptBlock,
  buildSystemInstruction,
  buildUserPrompt,
  detectKeywordHandoff,
  normalizeBriefingPoints,
  mergeBriefing,
  parseRoutingBlock,
  mapGeminiHttpError,
  callGemini,
  generateCopilotResponse,
  parseAutocompleteSuggestions,
  generateAutocompleteSuggestions,
  testConnection,
};
