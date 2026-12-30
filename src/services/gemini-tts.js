'use strict';

/**
 * services/gemini-tts.js — Serviço de Áudio com Gemini (TTS + Roteiro Falado + Modo Híbrido).
 *
 * Funcionalidades:
 *  - Ideia 1: Copiloto "Responder em Áudio" com contexto completo da conversa.
 *  - Ideia 2: "Transformar Meu Texto em Áudio" (literal ou humanizado para fala).
 *  - Ideia 3: Base para Espelhamento Inteligente no Modo Automático.
 *  - Ideia 4: Amostra de voz para o Estúdio de Voz no Painel Admin.
 *  - Ideia 5: Modo Híbrido Inteligente (Áudio caloroso + Texto copiável com PIX/links/CEP/preços).
 *  - Ideia 6: Síntese de áudios reutilizáveis para Respostas Rápidas.
 */

const gemini = require('./gemini-copilot');
const audioEncoder = require('../utils/audio-encoder');

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const TTS_TIMEOUT_MS = 35000;

const ALLOWED_TTS_MODELS = [
  'gemini-3.8-flash-lite-tts',
  'gemini-2.5-flash-preview-tts',
];

const ALLOWED_VOICES = [
  { id: 'Aoede', label: 'Aoede (Feminina · Acolhedora)', gender: 'female' },
  { id: 'Kore', label: 'Kore (Feminina · Profissional)', gender: 'female' },
  { id: 'Zephyr', label: 'Zephyr (Feminina · Leve)', gender: 'female' },
  { id: 'Puck', label: 'Puck (Masculina · Cordial)', gender: 'male' },
  { id: 'Charon', label: 'Charon (Masculina · Calma)', gender: 'male' },
  { id: 'Fenrir', label: 'Fenrir (Masculina · Consultiva)', gender: 'male' },
];

const ALLOWED_VOICE_IDS = ALLOWED_VOICES.map((v) => v.id);

const ALLOWED_TTS_AUTO_MODES = ['off', 'mirror', 'always'];

const TTS_STYLE_PROMPTS = {
  acolhedor: 'Fale em português do Brasil com voz acolhedora, natural, simpática e ritmo de conversa humana no WhatsApp:',
  profissional: 'Fale em português do Brasil com voz profissional, clara, educada e segura:',
  direto: 'Fale em português do Brasil com voz objetiva, clara, cordial e ritmo ágil:',
  vendedor: 'Fale em português do Brasil com voz consultiva, cordial, confiante e entusiasmada na medida certa:',
};

const AUDIO_SCRIPT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    script: {
      type: 'STRING',
      description: 'Texto falado em português do Brasil pronto para ser narrado em áudio de WhatsApp, natural, sem emojis, sem markdown e sem URLs ou códigos longos.',
    },
    has_copyable_data: {
      type: 'BOOLEAN',
      description: 'true quando a resposta contiver dados técnicos que o cliente precisa copiar/ler com precisão (chave PIX, link/URL, e-mail, CEP/endereço completo, telefone, código de pedido ou lista com vários preços).',
    },
    copyable_text: {
      type: 'STRING',
      description: 'Mensagem curta em texto formatado contendo APENAS os dados copiáveis (PIX, link, endereço, preços ou código) para enviar logo após o áudio. Vazio se has_copyable_data for false.',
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
  required: [
    'script',
    'has_copyable_data',
    'copyable_text',
    'handoff_recommended',
    'unable_to_answer',
    'reason',
    'summary',
    'key_points',
    'next_step',
  ],
};

function normalizeTtsModel(raw) {
  const m = String(raw || '').trim();
  return ALLOWED_TTS_MODELS.includes(m) ? m : ALLOWED_TTS_MODELS[0];
}

function normalizeVoice(raw) {
  const v = String(raw || '').trim();
  return ALLOWED_VOICE_IDS.includes(v) ? v : ALLOWED_VOICE_IDS[0];
}

function normalizeTtsStyle(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(TTS_STYLE_PROMPTS, s) ? s : 'acolhedor';
}

/**
 * Detecta heuristicamente dados que o cliente normalmente precisa copiar/ler
 * (URLs, chaves PIX, e-mails, CEP, CPF/CNPJ, telefone formatado, listas de preços).
 */
function detectCopyableData(text) {
  const src = String(text || '');
  if (!src.trim()) return { hasCopyable: false, reasons: [] };
  const reasons = [];

  if (/https?:\/\/\S+|www\.\S+/i.test(src)) reasons.push('link');
  if (/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/i.test(src)) reasons.push('email');
  if (/\bpix\b/i.test(src)) reasons.push('pix');
  if (/\b\d{5}-\d{3}\b/.test(src)) reasons.push('cep');
  if (/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/.test(src)) reasons.push('documento');
  if (/\(\d{2}\)\s*\d{4,5}-\d{4}/.test(src)) reasons.push('telefone');
  const priceMatches = src.match(/R\$\s*\d[\d.,]*/gi) || [];
  if (priceMatches.length >= 2) reasons.push('tabela_precos');

  return { hasCopyable: reasons.length > 0, reasons };
}

/**
 * Higieniza um texto para leitura em voz alta (remove markdown, emojis, URLs e limita tamanho).
 */
function cleanTextForSpeech(rawText, maxChars = 450) {
  let clean = gemini.sanitizeCustomerText(rawText || '');
  // Remove URLs para não serem soletradas no áudio
  clean = clean.replace(/https?:\/\/\S+|www\.\S+/gi, '');
  // Remove formatação markdown comum
  clean = clean
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`~#>]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  // Remove emojis/pictographs comuns
  clean = clean.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '');
  // Normaliza quebras de linha e espaços
  clean = clean
    .replace(/\r?\n+/g, '. ')
    .replace(/\.\s*\./g, '.')
    .replace(/\s{2,}/g, ' ')
    .trim();

  const limit = Math.max(120, Math.min(900, Math.floor(Number(maxChars) || 450)));
  if (clean.length > limit) {
    const slice = clean.slice(0, limit);
    const lastPunct = Math.max(slice.lastIndexOf('.'), slice.lastIndexOf('!'), slice.lastIndexOf('?'));
    clean = (lastPunct >= Math.floor(limit * 0.55) ? slice.slice(0, lastPunct + 1) : slice.trim());
  }
  return clean.trim();
}

/**
 * Chama a API Gemini TTS (generateContent com responseModalities: ["AUDIO"]).
 */
async function callGeminiTts({
  apiKey,
  model = ALLOWED_TTS_MODELS[0],
  voice = 'Aoede',
  style = 'acolhedor',
  text,
  fetchImpl = global.fetch,
  timeoutMs = TTS_TIMEOUT_MS,
}) {
  if (!apiKey) {
    const err = new Error('Gemini API Key não configurada.');
    err.statusCode = 400;
    throw err;
  }
  const spokenText = String(text || '').trim();
  if (!spokenText) {
    const err = new Error('Texto vazio para síntese de voz.');
    err.statusCode = 400;
    throw err;
  }
  if (typeof fetchImpl !== 'function') {
    const err = new Error('Cliente HTTP indisponível para conectar no Gemini TTS.');
    err.statusCode = 500;
    throw err;
  }

  const safeModel = normalizeTtsModel(model);
  const safeVoice = normalizeVoice(voice);

  const invokeOnce = async (targetModel) => {
    const url = `${GEMINI_BASE_URL}/${encodeURIComponent(targetModel)}:generateContent`;
    // Envia APENAS o texto falado puro (sem prefixos de instrução),
    // garantindo que o modelo TTS nunca leia instruções de estilo em voz alta.
    const body = {
      contents: [
        {
          role: 'user',
          parts: [{ text: spokenText }],
        },
      ],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: safeVoice,
            },
          },
        },
      },
    };

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const startedAt = Date.now();
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch (e) {
      if (timer) clearTimeout(timer);
      if (e && e.name === 'AbortError') {
        const err = new Error('Tempo limite excedido ao gerar áudio no Gemini TTS. Tente novamente.');
        err.statusCode = 504;
        throw err;
      }
      const err = new Error(`Erro de rede ao conectar no Gemini TTS: ${e && e.message ? e.message : 'desconhecido'}`);
      err.statusCode = 502;
      throw err;
    }
    if (timer) clearTimeout(timer);

    const latencyMs = Date.now() - startedAt;
    let data = null;
    try {
      data = await res.json();
    } catch (e) {
      data = null;
    }

    if (!res.ok) {
      const apiMsg = data && data.error && data.error.message ? data.error.message : '';
      const err = new Error(gemini.mapGeminiHttpError(res.status, apiMsg));
      err.statusCode = res.status === 401 || res.status === 403 ? 400 : (res.status === 429 ? 429 : 502);
      err.httpStatus = res.status;
      throw err;
    }

    const candidates = Array.isArray(data && data.candidates) ? data.candidates : [];
    const parts = candidates[0] && candidates[0].content && Array.isArray(candidates[0].content.parts)
      ? candidates[0].content.parts
      : [];
    const audioPart = parts.find((p) => p && p.inlineData && p.inlineData.data);
    if (!audioPart) {
      const err = new Error('O Gemini TTS não retornou dados de áudio para este texto.');
      err.statusCode = 502;
      throw err;
    }

    return {
      audioBuffer: Buffer.from(audioPart.inlineData.data, 'base64'),
      mimeType: audioPart.inlineData.mimeType || 'audio/wav',
      model: targetModel,
      voice: safeVoice,
      latency_ms: latencyMs,
    };
  };

  try {
    return await invokeOnce(safeModel);
  } catch (err) {
    const fallbackModel = ALLOWED_TTS_MODELS.find((m) => m !== safeModel);
    const canFallback = Boolean(fallbackModel) && err && (err.httpStatus === 503 || err.httpStatus === 404);
    if (!canFallback) throw err;
    return invokeOnce(fallbackModel);
  }
}

/**
 * Monta e executa a geração de roteiro falado + modo híbrido + síntese de áudio
 * a partir do contexto completo da conversa (Ideia 1 + Ideia 3 + Ideia 5).
 */
async function generateContextAudioReply({
  conversation = {},
  messages = [],
  config = {},
  departments = [],
  automationSettings = null,
  skipRouting = false,
  manualAutoAbsolute = false,
  includeBriefing = false,
  voiceOverride = null,
  styleOverride = null,
  hybridEnabled = null,
  fetchImpl = global.fetch,
  uploadsDir = audioEncoder.DEFAULT_UPLOADS_DIR,
  ffmpegBin = null,
}) {
  const cfg = gemini.normalizeConfig(config);
  const check = gemini.isCopilotAllowedForConversation(cfg, conversation);
  if (!check.allowed) {
    const err = new Error(check.message);
    err.statusCode = 400;
    throw err;
  }

  const startedAt = Date.now();
  const useHybrid = hybridEnabled !== null && hybridEnabled !== undefined
    ? Boolean(hybridEnabled)
    : Boolean(cfg.tts_hybrid_copyable);
  const maxChars = cfg.tts_max_chars || 450;

  const voice = normalizeVoice(voiceOverride || cfg.tts_voice);
  const style = normalizeTtsStyle(styleOverride || cfg.tts_style || cfg.tone);
  const ttsModel = normalizeTtsModel(cfg.tts_model);

  const baseSystem = gemini.buildSystemInstruction({ ...cfg, tone: style }, {
    departments,
    automationSettings,
    routingActive: !skipRouting && cfg.routing_enabled,
    manualAutoAbsolute,
    includeBriefing,
    useStructuredOutput: true,
  });

  const audioRules = [
    '',
    '=== REGRAS ESPECÍFICAS PARA RESPOSTA EM ÁUDIO (NOTA DE VOZ) ===',
    `- Escreva o campo "script" como um áudio falado natural em português do Brasil, com no máximo ${maxChars} caracteres (cerca de 15 a 35 segundos).`,
    '- NÃO use emojis, asteriscos, markdown, listas com marcadores, URLs nem sequências longas de números no campo "script".',
    '- Use pontuação natural (vírgulas e pontos) para dar ritmo humano à fala.',
    useHybrid
      ? '- MODO HÍBRIDO ATIVO: Se a resposta precisar passar chave PIX, link/URL, e-mail, endereço/CEP, telefone, código de pedido ou tabela/lista com vários preços, coloque esses dados formatados e limpos no campo "copyable_text", marque "has_copyable_data": true, e no campo "script" diga de forma calorosa que você está enviando esses dados certinhos por escrito logo abaixo para facilitar na hora de copiar.'
      : '- MODO HÍBRIDO DESATIVADO: Deixe "has_copyable_data": false e "copyable_text": "".',
    '- Retorne APENAS JSON válido seguindo exatamente o schema configurado.',
  ].join('\n');

  const systemInstruction = `${baseSystem}\n${audioRules}`;
  const histLimit = cfg.max_history_messages || 15;
  const recentMsgs = Array.isArray(messages) ? messages.slice(-histLimit) : [];
  const mediaParts = cfg.include_media ? gemini.readSafeMediaParts(recentMsgs, uploadsDir) : [];
  const userText = gemini.buildUserPrompt({
    mode: 'suggest',
    conversation,
    messages: recentMsgs,
    mediaCount: mediaParts.length,
  });

  const tokenBudget = Math.min(2048, Math.max(400, (cfg.max_output_tokens || 600) + 350));
  const scriptArgs = {
    apiKey: cfg.api_key,
    model: cfg.model,
    systemInstruction,
    userText,
    mediaParts,
    maxOutputTokens: tokenBudget,
    responseMimeType: 'application/json',
    responseSchema: AUDIO_SCRIPT_SCHEMA,
    fetchImpl,
  };

  let scriptRes;
  try {
    scriptRes = await gemini.callGemini(scriptArgs);
  } catch (err) {
    const canFallback = cfg.model !== gemini.DEFAULT_CONFIG.model
      && err && (err.httpStatus === 503 || err.httpStatus === 404);
    if (!canFallback) throw err;
    scriptRes = await gemini.callGemini({ ...scriptArgs, model: gemini.DEFAULT_CONFIG.model });
  }

  let parsed = null;
  try {
    parsed = JSON.parse(String(scriptRes.text || '').trim());
  } catch (e) {
    parsed = null;
  }

  const rawScript = parsed && typeof parsed.script === 'string'
    ? parsed.script
    : (parsed && typeof parsed.reply === 'string' ? parsed.reply : scriptRes.text);
  const script = cleanTextForSpeech(rawScript, maxChars);
  if (!script) {
    const err = new Error('O Gemini não conseguiu gerar um roteiro falado válido para esta conversa.');
    err.statusCode = 502;
    throw err;
  }

  let copyableText = useHybrid && parsed && typeof parsed.copyable_text === 'string'
    ? gemini.sanitizeCustomerText(parsed.copyable_text)
    : '';
  let hasCopyableData = Boolean(useHybrid && copyableText && (parsed.has_copyable_data !== false));
  if (!hasCopyableData) {
    copyableText = '';
  }

  const ttsRes = await callGeminiTts({
    apiKey: cfg.api_key,
    model: ttsModel,
    voice,
    style,
    text: script,
    fetchImpl,
  });

  const savedAudio = await audioEncoder.saveGeneratedAudio({
    audioBuffer: ttsRes.audioBuffer,
    mimeType: ttsRes.mimeType,
    uploadsDir,
    ffmpegBin,
    prefix: 'ai-tts',
  });

  // Monta routing & briefing mantendo paridade com generateCopilotResponse
  let routing = null;
  let briefing = null;
  if (parsed && typeof parsed === 'object') {
    const deptList = Array.isArray(departments) ? departments : [];
    const matchedDept = parsed.department_id
      ? deptList.find((d) => String(d.id) === String(parsed.department_id))
      : null;
    if (!skipRouting && cfg.routing_enabled) {
      routing = {
        suggested_department_id: matchedDept ? String(matchedDept.id) : null,
        suggested_department_name: matchedDept ? matchedDept.nome : null,
        handoff_recommended: Boolean(parsed.handoff_recommended),
        unable_to_answer: Boolean(parsed.unable_to_answer),
        reason: String(parsed.reason || '').trim().slice(0, 300),
      };
    }
    if (includeBriefing || parsed.summary || (Array.isArray(parsed.key_points) && parsed.key_points.length)) {
      briefing = {
        summary: String(parsed.summary || '').trim().slice(0, 400),
        key_points: gemini.normalizeBriefingPoints(parsed.key_points),
        next_step: String(parsed.next_step || '').trim().slice(0, 300),
        suggested_department_id: matchedDept ? String(matchedDept.id) : null,
        suggested_department_name: matchedDept ? matchedDept.nome : null,
        reason: String(parsed.reason || '').trim().slice(0, 300),
        unable_to_answer: Boolean(parsed.unable_to_answer),
      };
    }
  }

  return {
    text: script,
    transcript: script,
    has_copyable_data: hasCopyableData,
    copyable_text: copyableText,
    audio: {
      ...savedAudio,
      voice: ttsRes.voice,
      tts_model: ttsRes.model,
      style,
    },
    routing,
    briefing,
    model: scriptRes.model,
    tts_model: ttsRes.model,
    media_attached: mediaParts.length,
    latency_ms: Date.now() - startedAt,
    send_delay_seconds: cfg.send_delay_seconds,
  };
}

/**
 * Converte um rascunho digitado pelo atendente em nota de voz (Ideia 2 + Ideia 5).
 * mode: 'literal' (fala o texto limpo) | 'humanize' (reescreve para fala natural e separa dados copiáveis).
 */
async function synthesizeDraftToAudio({
  draft,
  mode = 'literal',
  conversation = {},
  messages = [],
  config = {},
  automationSettings = null,
  voiceOverride = null,
  styleOverride = null,
  hybridEnabled = null,
  fetchImpl = global.fetch,
  uploadsDir = audioEncoder.DEFAULT_UPLOADS_DIR,
  ffmpegBin = null,
}) {
  const rawDraft = String(draft || '').trim();
  if (!rawDraft) {
    const err = new Error('Digite um rascunho para transformar em áudio.');
    err.statusCode = 400;
    throw err;
  }

  const cfg = gemini.normalizeConfig(config);
  if (!cfg.api_key) {
    const err = new Error('Chave da API Gemini ainda não configurada em IA Humanizada.');
    err.statusCode = 400;
    throw err;
  }

  const startedAt = Date.now();
  const useHybrid = hybridEnabled !== null && hybridEnabled !== undefined
    ? Boolean(hybridEnabled)
    : Boolean(cfg.tts_hybrid_copyable);
  const maxChars = cfg.tts_max_chars || 450;

  let script = '';
  let copyableText = '';
  let hasCopyableData = false;
  let textModel = null;

  const voice = normalizeVoice(voiceOverride || cfg.tts_voice);
  const style = normalizeTtsStyle(styleOverride || cfg.tts_style || cfg.tone);
  const ttsModel = normalizeTtsModel(cfg.tts_model);

  if (mode === 'humanize') {
    const baseSystem = gemini.buildSystemInstruction({ ...cfg, tone: style }, {
      automationSettings,
      routingActive: false,
      useStructuredOutput: true,
    });
    const systemInstruction = [
      baseSystem,
      '',
      '=== CONVERSÃO DE RASCUNHO PARA ÁUDIO ===',
      `- Reescreva o rascunho do atendente em português do Brasil para ser falado naturalmente em nota de voz (máximo ${maxChars} caracteres), sem emojis, sem markdown e sem soletrar URLs ou códigos longos.`,
      useHybrid
        ? '- MODO HÍBRIDO ATIVO: Se o rascunho tiver chave PIX, link/URL, e-mail, CEP/endereço, telefone ou lista de preços, coloque esses dados formatados em "copyable_text", marque "has_copyable_data": true e mencione no áudio que está enviando os dados por escrito logo abaixo.'
        : '- Deixe "has_copyable_data": false e "copyable_text": "".',
      '- Retorne APENAS JSON válido seguindo o schema.',
    ].join('\n');

    const recentMsgs = Array.isArray(messages) ? messages.slice(-6) : [];
    const userText = gemini.buildUserPrompt({
      mode: 'humanize',
      conversation,
      messages: recentMsgs,
      draft: rawDraft,
      mediaCount: 0,
    });

    const scriptRes = await gemini.callGemini({
      apiKey: cfg.api_key,
      model: cfg.model,
      systemInstruction,
      userText,
      mediaParts: [],
      maxOutputTokens: Math.min(1200, Math.max(400, (cfg.max_output_tokens || 600) + 200)),
      responseMimeType: 'application/json',
      responseSchema: AUDIO_SCRIPT_SCHEMA,
      fetchImpl,
    });
    textModel = scriptRes.model;

    let parsed = null;
    try {
      parsed = JSON.parse(String(scriptRes.text || '').trim());
    } catch (e) {
      parsed = null;
    }
    script = cleanTextForSpeech(parsed && parsed.script ? parsed.script : rawDraft, maxChars);
    if (useHybrid && parsed && parsed.has_copyable_data && parsed.copyable_text) {
      copyableText = gemini.sanitizeCustomerText(parsed.copyable_text);
      hasCopyableData = Boolean(copyableText);
    }
  } else {
    // Modo literal
    script = cleanTextForSpeech(rawDraft, maxChars);
    if (useHybrid) {
      const detected = detectCopyableData(rawDraft);
      if (detected.hasCopyable) {
        copyableText = gemini.sanitizeCustomerText(rawDraft);
        hasCopyableData = Boolean(copyableText);
      }
    }
  }

  if (!script) {
    const err = new Error('O texto informado não possui conteúdo falável para gerar áudio.');
    err.statusCode = 400;
    throw err;
  }

  const ttsRes = await callGeminiTts({
    apiKey: cfg.api_key,
    model: ttsModel,
    voice,
    style,
    text: script,
    fetchImpl,
  });

  const savedAudio = await audioEncoder.saveGeneratedAudio({
    audioBuffer: ttsRes.audioBuffer,
    mimeType: ttsRes.mimeType,
    uploadsDir,
    ffmpegBin,
    prefix: 'ai-tts',
  });

  return {
    text: script,
    transcript: script,
    has_copyable_data: hasCopyableData,
    copyable_text: copyableText,
    audio: {
      ...savedAudio,
      voice: ttsRes.voice,
      tts_model: ttsRes.model,
      style,
    },
    model: textModel || ttsRes.model,
    tts_model: ttsRes.model,
    latency_ms: Date.now() - startedAt,
    send_delay_seconds: cfg.send_delay_seconds,
  };
}

/**
 * Gera uma amostra curta de voz para o Estúdio de Voz do Painel Admin (Ideia 4)
 * ou um áudio reutilizável para Respostas Rápidas (Ideia 6).
 */
async function generateVoiceSample({
  apiKey,
  ttsModel = ALLOWED_TTS_MODELS[0],
  voice = 'Aoede',
  style = 'acolhedor',
  sampleText = '',
  companyName = '',
  maxChars = 450,
  prefix = 'ai-tts-sample',
  fetchImpl = global.fetch,
  uploadsDir = audioEncoder.DEFAULT_UPLOADS_DIR,
  ffmpegBin = null,
}) {
  const defaultPhrase = companyName
    ? `Olá! Tudo bem? Aqui é da ${companyName}. Estou enviando este áudio rapidinho para te ajudar no seu atendimento!`
    : 'Olá! Tudo bem? Estou enviando este áudio rapidinho para te ajudar no seu atendimento com toda atenção!';
  const textToSpeak = cleanTextForSpeech(sampleText || defaultPhrase, maxChars);
  if (!textToSpeak) {
    const err = new Error('Informe um texto válido para gerar o áudio.');
    err.statusCode = 400;
    throw err;
  }

  const startedAt = Date.now();
  const ttsRes = await callGeminiTts({
    apiKey,
    model: ttsModel,
    voice,
    style,
    text: textToSpeak,
    fetchImpl,
  });

  const savedAudio = await audioEncoder.saveGeneratedAudio({
    audioBuffer: ttsRes.audioBuffer,
    mimeType: ttsRes.mimeType,
    uploadsDir,
    ffmpegBin,
    prefix,
  });

  return {
    transcript: textToSpeak,
    audio: {
      ...savedAudio,
      voice: ttsRes.voice,
      tts_model: ttsRes.model,
      style: normalizeTtsStyle(style),
    },
    tts_model: ttsRes.model,
    latency_ms: Date.now() - startedAt,
  };
}

module.exports = {
  ALLOWED_TTS_MODELS,
  ALLOWED_VOICES,
  ALLOWED_VOICE_IDS,
  ALLOWED_TTS_AUTO_MODES,
  TTS_STYLE_PROMPTS,
  AUDIO_SCRIPT_SCHEMA,
  normalizeTtsModel,
  normalizeVoice,
  normalizeTtsStyle,
  detectCopyableData,
  cleanTextForSpeech,
  callGeminiTts,
  generateContextAudioReply,
  synthesizeDraftToAudio,
  generateVoiceSample,
};
