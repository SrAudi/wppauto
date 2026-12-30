'use strict';

/**
 * routes/ai-copilot.js — Rotas do Copiloto IA Humanizada (Google Gemini Flash).
 * Montado em /api/ai.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const gemini = require('../services/gemini-copilot');
const geminiTts = require('../services/gemini-tts');
const audioEncoder = require('../utils/audio-encoder');
const aiAutoReply = require('../services/ai-auto-reply');
const { normalizeGlobalDelayMax } = require('../utils/anti-ban-delay');
const wa = require('../wa');
const channels = require('../channels');

const CONFIG_DOC_ID = 'gemini_copilot';

let fetchOverrideForTest = null;
function setFetchForTest(fn) {
  fetchOverrideForTest = typeof fn === 'function' ? fn : null;
}

function podeVerConversa(user, conv) {
  if (!user || !conv) return false;
  if (user.cargo_nivel >= 3) return true;
  if (conv.is_group && (!conv.channel || conv.channel === 'whatsapp')) return true;
  if (conv.assigned_user_id != null && String(conv.assigned_user_id) === String(user.id)) return true;
  const mesmoDepto = conv.departamento_id != null && user.departamento_id != null
    && String(conv.departamento_id) === String(user.departamento_id);
  if (user.cargo_nivel >= 2) return mesmoDepto;
  return mesmoDepto && (conv.status === 'pendente' || conv.status === 'em_triagem' || conv.status === 'aguardando_resposta');
}

router.use(authenticate);

async function resolveUnifiedDelayMax(db, cfg) {
  const fallback = normalizeGlobalDelayMax(cfg && cfg.send_delay_seconds, 5);
  if (db && db.automationSettings && typeof db.automationSettings.get === 'function') {
    try {
      const autoSettings = await db.automationSettings.get();
      if (autoSettings && autoSettings.delay_geral_max_segundos !== undefined) {
        return normalizeGlobalDelayMax(autoSettings.delay_geral_max_segundos, fallback);
      }
    } catch (e) { /* usa fallback */ }
  }
  return fallback;
}

// GET /api/ai/status — status público para qualquer usuário com ai.use (sem segredos)
router.get('/status', authorize('ai.use'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const raw = await db.channelConfigs.get(CONFIG_DOC_ID);
    const cfg = gemini.resolveEffectiveConfig(raw || {});
    const unifiedDelay = await resolveUnifiedDelayMax(db, cfg);
    return res.json({
      error: null,
      status: {
        enabled: cfg.enabled,
        configured: Boolean(cfg.api_key),
        api_key_source: cfg.api_key_source,
        model: cfg.model,
        tone: cfg.tone,
        include_media: cfg.include_media,
        allow_groups: cfg.allow_groups,
        enabled_channels: cfg.enabled_channels,
        enabled_departments: cfg.enabled_departments,
        send_delay_seconds: unifiedDelay,
        delay_geral_max_segundos: unifiedDelay,
        routing_enabled: cfg.routing_enabled,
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
      },
    });
  } catch (err) {
    console.error('[ai-copilot] Erro ao carregar status:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao carregar status da IA Humanizada' });
  }
});

// GET /api/ai/config — configuração completa sanitizada (somente admin / ai.manage)
router.get('/config', authorize('ai.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const raw = await db.channelConfigs.get(CONFIG_DOC_ID);
    const effective = gemini.resolveEffectiveConfig(raw || {});
    const sanitized = gemini.sanitizeConfigForClient(effective);
    const unifiedDelay = await resolveUnifiedDelayMax(db, sanitized);
    sanitized.send_delay_seconds = unifiedDelay;
    sanitized.delay_geral_max_segundos = unifiedDelay;
    return res.json({
      error: null,
      config: sanitized,
      allowed_models: gemini.ALLOWED_MODELS,
      allowed_tones: Object.keys(gemini.ALLOWED_TONES),
      allowed_channels: gemini.ALLOWED_CHANNELS,
      allowed_tts_models: geminiTts.ALLOWED_TTS_MODELS,
      allowed_tts_voices: geminiTts.ALLOWED_VOICES,
      allowed_tts_auto_modes: geminiTts.ALLOWED_TTS_AUTO_MODES,
    });
  } catch (err) {
    console.error('[ai-copilot] Erro ao carregar config:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao carregar configuração da IA Humanizada' });
  }
});

// PUT /api/ai/config — salva configuração (preserva api_key se não enviada)
router.put('/config', authorize('ai.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const prev = (await db.channelConfigs.get(CONFIG_DOC_ID)) || {};

    if (body.model !== undefined && !gemini.ALLOWED_MODELS.includes(String(body.model).trim())) {
      return res.status(400).json({ error: 'modelo_invalido', message: 'Modelo Gemini selecionado não é permitido.' });
    }
    if (body.tts_model !== undefined && !geminiTts.ALLOWED_TTS_MODELS.includes(String(body.tts_model).trim())) {
      return res.status(400).json({ error: 'modelo_tts_invalido', message: 'Modelo Gemini TTS selecionado não é permitido.' });
    }
    if (body.tts_voice !== undefined && !geminiTts.ALLOWED_VOICE_IDS.includes(String(body.tts_voice).trim())) {
      return res.status(400).json({ error: 'voz_invalida', message: 'Voz Gemini selecionada não é permitida.' });
    }

    const patch = {
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : Boolean(prev.enabled),
      ...(body.model !== undefined
        ? { model: gemini.normalizeModel(body.model) }
        : (prev.model ? { model: gemini.normalizeModel(prev.model) } : {})),
      company_name: body.company_name !== undefined ? String(body.company_name || '').trim().slice(0, 120) : (prev.company_name || ''),
      tone: body.tone !== undefined ? gemini.normalizeTone(body.tone) : gemini.normalizeTone(prev.tone),
      custom_instructions: body.custom_instructions !== undefined
        ? String(body.custom_instructions || '').trim().slice(0, 2000)
        : (prev.custom_instructions || ''),
      knowledge_base: body.knowledge_base !== undefined
        ? String(body.knowledge_base || '').trim().slice(0, 12000)
        : (prev.knowledge_base || ''),
      include_media: body.include_media !== undefined ? Boolean(body.include_media) : (prev.include_media !== false),
      allow_groups: body.allow_groups !== undefined ? Boolean(body.allow_groups) : Boolean(prev.allow_groups),
      max_history_messages: body.max_history_messages !== undefined
        ? Math.max(5, Math.min(30, Math.floor(Number(body.max_history_messages) || 15)))
        : (prev.max_history_messages || 15),
      enabled_channels: body.enabled_channels !== undefined
        ? gemini.normalizeConfig({ enabled_channels: body.enabled_channels }).enabled_channels
        : gemini.normalizeConfig(prev).enabled_channels,
      enabled_departments: body.enabled_departments !== undefined
        ? gemini.normalizeConfig({ enabled_departments: body.enabled_departments }).enabled_departments
        : gemini.normalizeConfig(prev).enabled_departments,
      send_delay_seconds: (body.delay_geral_max_segundos !== undefined || body.send_delay_seconds !== undefined)
        ? normalizeGlobalDelayMax(
          body.delay_geral_max_segundos !== undefined ? body.delay_geral_max_segundos : body.send_delay_seconds,
          gemini.normalizeConfig(prev).send_delay_seconds
        )
        : gemini.normalizeConfig(prev).send_delay_seconds,
      routing_enabled: body.routing_enabled !== undefined
        ? Boolean(body.routing_enabled)
        : gemini.normalizeConfig(prev).routing_enabled,
      department_rules: body.department_rules !== undefined
        ? gemini.normalizeConfig({ department_rules: body.department_rules }).department_rules
        : gemini.normalizeConfig(prev).department_rules,
      handoff_keywords: body.handoff_keywords !== undefined
        ? String(body.handoff_keywords || '').trim().slice(0, 600)
        : gemini.normalizeConfig(prev).handoff_keywords,
      handoff_message: body.handoff_message !== undefined
        ? String(body.handoff_message || '').trim().slice(0, 600)
        : gemini.normalizeConfig(prev).handoff_message,
      orchestration_mode: body.orchestration_mode !== undefined
        ? gemini.normalizeConfig({ orchestration_mode: body.orchestration_mode }).orchestration_mode
        : gemini.normalizeConfig(prev).orchestration_mode,
      max_auto_replies_per_conversation: body.max_auto_replies_per_conversation !== undefined
        ? gemini.normalizeConfig({ max_auto_replies_per_conversation: body.max_auto_replies_per_conversation }).max_auto_replies_per_conversation
        : gemini.normalizeConfig(prev).max_auto_replies_per_conversation,
      max_output_tokens: body.max_output_tokens !== undefined
        ? gemini.normalizeConfig({ max_output_tokens: body.max_output_tokens }).max_output_tokens
        : gemini.normalizeConfig(prev).max_output_tokens,
      autocomplete_enabled: body.autocomplete_enabled !== undefined
        ? Boolean(body.autocomplete_enabled)
        : gemini.normalizeConfig(prev).autocomplete_enabled,
      auto_reply_inactivity_minutes: body.auto_reply_inactivity_minutes !== undefined
        ? gemini.normalizeConfig({ auto_reply_inactivity_minutes: body.auto_reply_inactivity_minutes }).auto_reply_inactivity_minutes
        : gemini.normalizeConfig(prev).auto_reply_inactivity_minutes,
      auto_reply_farewell_message: body.auto_reply_farewell_message !== undefined
        ? gemini.normalizeConfig({ auto_reply_farewell_message: body.auto_reply_farewell_message }).auto_reply_farewell_message
        : gemini.normalizeConfig(prev).auto_reply_farewell_message,
      auto_reply_inactivity_action: body.auto_reply_inactivity_action !== undefined
        ? gemini.normalizeConfig({ auto_reply_inactivity_action: body.auto_reply_inactivity_action }).auto_reply_inactivity_action
        : gemini.normalizeConfig(prev).auto_reply_inactivity_action,
      tts_enabled: body.tts_enabled !== undefined
        ? Boolean(body.tts_enabled)
        : gemini.normalizeConfig(prev).tts_enabled,
      tts_model: body.tts_model !== undefined
        ? geminiTts.normalizeTtsModel(body.tts_model)
        : gemini.normalizeConfig(prev).tts_model,
      tts_voice: body.tts_voice !== undefined
        ? geminiTts.normalizeVoice(body.tts_voice)
        : gemini.normalizeConfig(prev).tts_voice,
      tts_style: body.tts_style !== undefined
        ? geminiTts.normalizeTtsStyle(body.tts_style)
        : gemini.normalizeConfig(prev).tts_style,
      tts_max_chars: body.tts_max_chars !== undefined
        ? gemini.normalizeConfig({ tts_max_chars: body.tts_max_chars }).tts_max_chars
        : gemini.normalizeConfig(prev).tts_max_chars,
      tts_auto_mode: body.tts_auto_mode !== undefined
        ? gemini.normalizeConfig({ tts_auto_mode: body.tts_auto_mode }).tts_auto_mode
        : gemini.normalizeConfig(prev).tts_auto_mode,
      tts_hybrid_copyable: body.tts_hybrid_copyable !== undefined
        ? Boolean(body.tts_hybrid_copyable)
        : gemini.normalizeConfig(prev).tts_hybrid_copyable,
      updated_by: req.user.id,
      updated_at: Date.now(),
    };

    if (body.clear_api_key === true) {
      patch.api_key = '';
      patch.api_key_cleared = true;
    } else if (body.use_env_api_key === true) {
      patch.api_key = '';
      patch.api_key_cleared = false;
    } else if (typeof body.api_key === 'string' && body.api_key.trim() !== '') {
      patch.api_key = body.api_key.trim();
      patch.api_key_cleared = false;
    }

    const saved = await db.channelConfigs.set(CONFIG_DOC_ID, patch);

    // Mantém o delay geral aleatório unificado entre IA Humanizada e Automações
    const delayUpdated = body.delay_geral_max_segundos !== undefined || body.send_delay_seconds !== undefined;
    if (delayUpdated && db.automationSettings && typeof db.automationSettings.save === 'function') {
      try {
        await db.automationSettings.save({ delay_geral_max_segundos: patch.send_delay_seconds });
      } catch (e) { /* ignora falha secundária */ }
    }
    const unifiedDelay = delayUpdated ? patch.send_delay_seconds : await resolveUnifiedDelayMax(db, saved);

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'AI_CONFIG_UPDATE',
        entity: 'channel_configs',
        entity_id: CONFIG_DOC_ID,
        details: JSON.stringify({
          enabled: patch.enabled,
          model: patch.model,
          enabled_channels: patch.enabled_channels,
          enabled_departments: patch.enabled_departments,
          key_changed: Boolean(
            body.clear_api_key === true
            || body.use_env_api_key === true
            || (typeof body.api_key === 'string' && body.api_key.trim() !== '')
          ),
        }),
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora falha de auditoria */ }

    const sanitizedSaved = gemini.sanitizeConfigForClient(gemini.resolveEffectiveConfig(saved));
    sanitizedSaved.send_delay_seconds = unifiedDelay;
    sanitizedSaved.delay_geral_max_segundos = unifiedDelay;
    return res.json({
      error: null,
      config: sanitizedSaved,
    });
  } catch (err) {
    console.error('[ai-copilot] Erro ao salvar config:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao salvar configuração da IA Humanizada' });
  }
});

// POST /api/ai/test-connection — valida API Key e modelo no Gemini
router.post('/test-connection', authorize('ai.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const saved = (await db.channelConfigs.get(CONFIG_DOC_ID)) || {};
    const resolvedSaved = gemini.resolveEffectiveConfig(saved);

    if (body.model !== undefined && !gemini.ALLOWED_MODELS.includes(String(body.model).trim())) {
      return res.status(400).json({ error: 'modelo_invalido', message: 'Modelo Gemini selecionado não é permitido.' });
    }
    if (body.tts_model !== undefined && !geminiTts.ALLOWED_TTS_MODELS.includes(String(body.tts_model).trim())) {
      return res.status(400).json({ error: 'modelo_tts_invalido', message: 'Modelo Gemini TTS selecionado não é permitido.' });
    }
    if (body.tts_voice !== undefined && !geminiTts.ALLOWED_VOICE_IDS.includes(String(body.tts_voice).trim())) {
      return res.status(400).json({ error: 'voz_invalida', message: 'Voz Gemini selecionada não é permitida.' });
    }

    const apiKey = (typeof body.api_key === 'string' && body.api_key.trim())
      ? body.api_key.trim()
      : String(resolvedSaved.api_key || '').trim();
    const model = body.model ? gemini.normalizeModel(body.model) : resolvedSaved.model;

    if (!apiKey) {
      return res.status(400).json({ error: 'chave_obrigatoria', message: 'Informe ou salve uma Gemini API Key para testar.' });
    }

    const result = await gemini.testConnection({
      apiKey,
      model,
      fetchImpl: fetchOverrideForTest || global.fetch,
    });
    return res.json({ error: null, ...result });
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : 502;
    return res.status(status).json({ error: 'erro_gemini', message: err.message || 'Falha ao conectar no Gemini' });
  }
});

// POST /api/ai/test-prompt — simula uma resposta usando a persona/FAQ do formulário
router.post('/test-prompt', authorize('ai.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const sampleMessage = String(body.sample_message || '').trim();
    if (!sampleMessage) {
      return res.status(400).json({ error: 'mensagem_obrigatoria', message: 'Digite uma mensagem de teste simulando um cliente.' });
    }
    if (body.model !== undefined && !gemini.ALLOWED_MODELS.includes(String(body.model).trim())) {
      return res.status(400).json({ error: 'modelo_invalido', message: 'Modelo Gemini selecionado não é permitido.' });
    }
    if (body.tts_model !== undefined && !geminiTts.ALLOWED_TTS_MODELS.includes(String(body.tts_model).trim())) {
      return res.status(400).json({ error: 'modelo_tts_invalido', message: 'Modelo Gemini TTS selecionado não é permitido.' });
    }
    if (body.tts_voice !== undefined && !geminiTts.ALLOWED_VOICE_IDS.includes(String(body.tts_voice).trim())) {
      return res.status(400).json({ error: 'voz_invalida', message: 'Voz Gemini selecionada não é permitida.' });
    }

    const [saved, departments, autoSettings] = await Promise.all([
      db.channelConfigs.get(CONFIG_DOC_ID).then((v) => v || {}),
      db.departments && typeof db.departments.list === 'function' ? db.departments.list() : Promise.resolve([]),
      db.automationSettings && typeof db.automationSettings.get === 'function' ? db.automationSettings.get().catch(() => null) : Promise.resolve(null),
    ]);
    const resolvedSaved = gemini.resolveEffectiveConfig(saved);
    const effectiveConfig = gemini.normalizeConfig({
      ...resolvedSaved,
      model: body.model !== undefined ? body.model : resolvedSaved.model,
      company_name: body.company_name !== undefined ? body.company_name : resolvedSaved.company_name,
      tone: body.tone !== undefined ? body.tone : resolvedSaved.tone,
      custom_instructions: body.custom_instructions !== undefined ? body.custom_instructions : resolvedSaved.custom_instructions,
      knowledge_base: body.knowledge_base !== undefined ? body.knowledge_base : resolvedSaved.knowledge_base,
      routing_enabled: body.routing_enabled !== undefined ? body.routing_enabled : resolvedSaved.routing_enabled,
      department_rules: body.department_rules !== undefined ? body.department_rules : resolvedSaved.department_rules,
      handoff_keywords: body.handoff_keywords !== undefined ? body.handoff_keywords : resolvedSaved.handoff_keywords,
      handoff_message: body.handoff_message !== undefined ? body.handoff_message : resolvedSaved.handoff_message,
      send_delay_seconds: body.send_delay_seconds !== undefined ? body.send_delay_seconds : resolvedSaved.send_delay_seconds,
      max_output_tokens: body.max_output_tokens !== undefined ? body.max_output_tokens : resolvedSaved.max_output_tokens,
      include_media: false,
      api_key: (typeof body.api_key === 'string' && body.api_key.trim()) ? body.api_key.trim() : resolvedSaved.api_key,
    });

    if (!effectiveConfig.api_key) {
      return res.status(400).json({ error: 'chave_obrigatoria', message: 'Configure e salve a Gemini API Key primeiro.' });
    }

    const result = await gemini.generateCopilotResponse({
      mode: 'suggest',
      conversation: { channel: 'whatsapp', contato_nome: 'Cliente Teste' },
      messages: [{ direction: 'incoming', type: 'text', content: sampleMessage, criado_em: Date.now() }],
      config: effectiveConfig,
      departments,
      automationSettings: autoSettings,
      fetchImpl: fetchOverrideForTest || global.fetch,
    });

    return res.json({ error: null, ok: true, ...result });
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : 502;
    return res.status(status).json({ error: 'erro_gemini', message: err.message || 'Erro ao testar Copiloto Gemini' });
  }
});

// POST /api/ai/conversation/:id/toggle — ativa/desativa o Copiloto em um atendimento específico
router.post('/conversation/:id/toggle', authorize('ai.use'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const convId = String(req.params.id);
    const conv = await db.conversations.getByIdWithRelations(convId);
    if (!conv) {
      return res.status(404).json({ error: 'nao_encontrado', message: 'Conversa não encontrada.' });
    }
    if (!podeVerConversa(req.user, conv)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Sem permissão para alterar esta conversa.' });
    }

    const nextDisabled = req.body && req.body.ai_disabled !== undefined
      ? Boolean(req.body.ai_disabled)
      : !Boolean(conv.ai_disabled);

    const hasAgent = conv.assigned_user_id != null && String(conv.assigned_user_id).trim() !== '';
    const stillInAutoTriage = Boolean(conv.triage_state && conv.triage_state.active);
    const shouldLeaveTriage = nextDisabled
      && Boolean(conv.ai_auto_reply)
      && !hasAgent
      && !stillInAutoTriage
      && (conv.status === 'em_triagem' || conv.status === 'em_atendimento');
    const nextStatus = shouldLeaveTriage ? 'pendente' : (conv.status || 'pendente');
    const nextAuto = nextDisabled ? false : Boolean(conv.ai_auto_reply);
    const nextManualAuto = nextDisabled ? false : Boolean(conv.ai_auto_reply_manual);
    const nextTriageSource = nextStatus === 'em_triagem'
      ? (nextAuto ? 'ia' : (stillInAutoTriage ? 'automacao' : null))
      : null;

    const patch = {
      ai_disabled: nextDisabled,
      ...(nextDisabled
        ? {
          ai_auto_reply: false,
          ai_auto_reply_manual: false,
          ai_auto_reply_activated_at: null,
          ai_auto_reply_last_activity_at: null,
        }
        : {}),
      ...(shouldLeaveTriage ? { status: nextStatus } : {}),
    };

    await db.conversations.update(convId, patch);
    if (nextDisabled) {
      aiAutoReply.cancelAutoReply(convId, global.__io || null);
      aiAutoReply.cancelInactivityFarewell(convId);
    }

    if (global.__io) {
      const { emitToAuthorizedSockets } = require('../sockets');
      const mergedConv = { ...conv, ...patch, status: nextStatus };
      const updPayload = {
        conversationId: convId,
        ai_disabled: nextDisabled,
        ai_auto_reply: nextAuto,
        ai_auto_reply_manual: nextManualAuto,
        status: nextStatus,
        triage_source: nextTriageSource,
      };
      const directUpd = emitToAuthorizedSockets(global.__io, mergedConv, 'conversation:updated', updPayload);
      if (directUpd < 0) {
        global.__io.emit('conversation:updated', updPayload);
      }
      if (shouldLeaveTriage) {
        const statusPayload = { conversationId: convId, status: nextStatus };
        const directSt = emitToAuthorizedSockets(global.__io, mergedConv, 'conversation:status_changed', statusPayload);
        if (directSt < 0) {
          global.__io.emit('conversation:status_changed', statusPayload);
        }
      }
    }

    return res.json({
      error: null,
      conversation_id: convId,
      ai_disabled: nextDisabled,
      ai_auto_reply: nextAuto,
      ai_auto_reply_manual: nextManualAuto,
      status: nextStatus,
      triage_source: nextTriageSource,
    });
  } catch (err) {
    console.error('[ai-copilot] Erro ao alternar IA na conversa:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao atualizar configuração da conversa.' });
  }
});

// POST /api/ai/conversation/:id/auto-reply — habilita/desabilita resposta automática do Copiloto nesta conversa (padrão OFF)
router.post('/conversation/:id/auto-reply', authorize('ai.use'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const convId = String(req.params.id);
    const conv = await db.conversations.getByIdWithRelations(convId);
    if (!conv) {
      return res.status(404).json({ error: 'nao_encontrado', message: 'Conversa não encontrada.' });
    }
    if (!podeVerConversa(req.user, conv)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Sem permissão para alterar esta conversa.' });
    }

    const nextAuto = req.body && req.body.ai_auto_reply !== undefined
      ? Boolean(req.body.ai_auto_reply)
      : !Boolean(conv.ai_auto_reply);

    if (nextAuto) {
      const savedConfig = (await db.channelConfigs.get(CONFIG_DOC_ID)) || {};
      const effectiveConfig = gemini.resolveEffectiveConfig(savedConfig);
      const check = gemini.isCopilotAllowedForConversation(effectiveConfig, {
        ...conv,
        ai_disabled: false,
        ai_auto_reply: true,
        ai_auto_reply_manual: true,
      });
      if (!check.allowed) {
        return res.status(400).json({ error: check.reason, message: check.message });
      }
    } else {
      aiAutoReply.cancelAutoReply(convId);
      aiAutoReply.cancelInactivityFarewell(convId);
    }

    const now = Date.now();
    const reopened = nextAuto && conv.status === 'resolvida';
    const hasAgent = conv.assigned_user_id != null && String(conv.assigned_user_id).trim() !== '';
    let nextStatus = conv.status || 'pendente';
    let nextAssignedUserId = conv.assigned_user_id ?? null;
    let nextAssignedUserNome = conv.assigned_user_nome ?? null;
    if (nextAuto) {
      // Atendimento pela IA é sempre tratado como "Em Triagem" (sem vínculo a atendente humano)
      nextStatus = 'em_triagem';
      nextAssignedUserId = null;
      nextAssignedUserNome = null;
    } else if (!hasAgent && (nextStatus === 'em_triagem' || nextStatus === 'em_atendimento')) {
      const stillInAutoTriage = Boolean(conv.triage_state && conv.triage_state.active);
      nextStatus = stillInAutoTriage ? 'em_triagem' : 'pendente';
    }
    const patch = {
      ai_auto_reply: nextAuto,
      ai_auto_reply_manual: nextAuto,
      ai_auto_reply_activated_at: nextAuto ? now : null,
      ai_auto_reply_last_activity_at: nextAuto ? now : null,
      status: nextStatus,
      ...(nextAuto ? { ai_disabled: false, bot_paused: true, triage_state: null, assigned_user_id: null } : {}),
      ...(reopened ? { fechado_em: null } : {}),
    };
    await db.conversations.update(convId, patch);

    if (global.__io) {
      const { emitToAuthorizedSockets } = require('../sockets');
      const mergedConv = { ...conv, ...patch, status: nextStatus, assigned_user_id: nextAssignedUserId, assigned_user_nome: nextAssignedUserNome };
      const payload = {
        conversationId: convId,
        ai_auto_reply: nextAuto,
        ai_auto_reply_manual: nextAuto,
        ai_disabled: nextAuto ? false : Boolean(conv.ai_disabled),
        bot_paused: nextAuto ? true : Boolean(conv.bot_paused),
        assigned_user_id: nextAssignedUserId,
        assigned_user_nome: nextAssignedUserNome,
        status: nextStatus,
        triage_source: nextAuto ? 'ia' : null,
        triage_active: nextAuto ? false : undefined,
      };
      const directUpd = emitToAuthorizedSockets(global.__io, mergedConv, 'conversation:updated', payload);
      if (directUpd < 0) {
        global.__io.emit('conversation:updated', payload);
      }
      if (reopened || nextStatus !== conv.status) {
        const statusPayload = { conversationId: convId, status: nextStatus };
        const directSt = emitToAuthorizedSockets(global.__io, mergedConv, 'conversation:status_changed', statusPayload);
        if (directSt < 0) {
          global.__io.emit('conversation:status_changed', statusPayload);
        }
      }
    }

    // Se acabou de ligar Automático ON e a última mensagem já é do cliente (últimos 5 min),
    // agenda o preview + envio automático imediatamente (cancelável pelo atendente).
    let triggeredPending = false;
    if (nextAuto && db.messages && typeof db.messages.listByConversationWithUsers === 'function') {
      try {
        const msgs = await db.messages.listByConversationWithUsers(convId);
        const last = msgs.length ? msgs[msgs.length - 1] : null;
        const recentMs = 5 * 60 * 1000;
        if (last && last.direction === 'incoming' && (Date.now() - Number(last.criado_em || 0)) <= recentMs) {
          const sched = await aiAutoReply.scheduleAutoReply({
            conversation: { ...conv, ...patch, status: nextStatus, assigned_user_id: nextAssignedUserId },
            db,
            wa,
            channels,
            io: global.__io || null,
            fetchImpl: fetchOverrideForTest || global.fetch,
            debounceMsOverride: 250,
          });
          triggeredPending = Boolean(sched && sched.scheduled);
        }
      } catch (e) { /* best-effort */ }
    }

    return res.json({
      error: null,
      conversation_id: convId,
      ai_auto_reply: nextAuto,
      ai_auto_reply_manual: nextAuto,
      ai_disabled: nextAuto ? false : Boolean(conv.ai_disabled),
      bot_paused: nextAuto ? true : Boolean(conv.bot_paused),
      assigned_user_id: nextAssignedUserId,
      assigned_user_nome: nextAssignedUserNome,
      status: nextStatus,
      triage_source: nextAuto ? 'ia' : null,
      reopened,
      triggered_pending: triggeredPending,
    });
  } catch (err) {
    console.error('[ai-copilot] Erro ao alternar modo automático na conversa:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao atualizar modo automático da IA.' });
  }
});

// GET /api/ai/conversation/:id/pending-preview — retorna preview pendente ao abrir conversa
router.get('/conversation/:id/pending-preview', authorize('ai.use'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const convId = String(req.params.id);
    const conv = await db.conversations.getByIdWithRelations(convId);
    if (!conv) return res.status(404).json({ error: 'nao_encontrado', message: 'Conversa não encontrada.' });
    if (!podeVerConversa(req.user, conv)) return res.status(403).json({ error: 'sem_permissao', message: 'Sem permissão.' });
    return res.json({ error: null, preview: aiAutoReply.getPendingPreview(convId) });
  } catch (err) {
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao consultar preview pendente.' });
  }
});

// POST /api/ai/conversation/:id/auto-cancel — cancela resposta automática agendada antes do envio
router.post('/conversation/:id/auto-cancel', authorize('ai.use'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const convId = String(req.params.id);
    const conv = await db.conversations.getByIdWithRelations(convId);
    if (!conv) return res.status(404).json({ error: 'nao_encontrado', message: 'Conversa não encontrada.' });
    if (!podeVerConversa(req.user, conv)) return res.status(403).json({ error: 'sem_permissao', message: 'Sem permissão.' });
    const cancelled = aiAutoReply.cancelAutoReply(convId, global.__io || null);
    return res.json({ error: null, cancelled });
  } catch (err) {
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao cancelar envio automático.' });
  }
});

// POST /api/ai/conversation/:id/auto-send-now — envia imediatamente o preview agendado
router.post('/conversation/:id/auto-send-now', authorize('ai.use'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const convId = String(req.params.id);
    const conv = await db.conversations.getByIdWithRelations(convId);
    if (!conv) return res.status(404).json({ error: 'nao_encontrado', message: 'Conversa não encontrada.' });
    if (!podeVerConversa(req.user, conv)) return res.status(403).json({ error: 'sem_permissao', message: 'Sem permissão.' });
    const result = await aiAutoReply.sendNow(convId);
    return res.json({ error: null, ...result });
  } catch (err) {
    return res.status(500).json({ error: 'erro_interno', message: err.message || 'Erro ao enviar resposta agora.' });
  }
});

// DELETE /api/ai/conversation/:id/briefing — limpa o painel de Repasse da IA nesta conversa
router.delete('/conversation/:id/briefing', authorize('ai.use'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const convId = String(req.params.id);
    const conv = await db.conversations.getByIdWithRelations(convId);
    if (!conv) return res.status(404).json({ error: 'nao_encontrado', message: 'Conversa não encontrada.' });
    if (!podeVerConversa(req.user, conv)) return res.status(403).json({ error: 'sem_permissao', message: 'Sem permissão.' });
    await db.conversations.update(convId, { ai_briefing: null });
    if (global.__io) {
      const { emitToAuthorizedSockets } = require('../sockets');
      const payload = { conversationId: convId, ai_briefing: null };
      const direct = emitToAuthorizedSockets(global.__io, conv, 'conversation:updated', payload);
      if (direct < 0) global.__io.emit('conversation:updated', payload);
    }
    return res.json({ error: null, cleared: true });
  } catch (err) {
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao limpar repasse da IA.' });
  }
});

// POST /api/ai/conversation/:id/briefing/save-note — salva o Repasse da IA nas anotações do Perfil do Cliente
router.post('/conversation/:id/briefing/save-note', authorize('ai.use'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const convId = String(req.params.id);
    const conv = await db.conversations.getByIdWithRelations(convId);
    if (!conv) return res.status(404).json({ error: 'nao_encontrado', message: 'Conversa não encontrada.' });
    if (!podeVerConversa(req.user, conv)) return res.status(403).json({ error: 'sem_permissao', message: 'Sem permissão.' });
    if (!conv.contact_id) return res.status(400).json({ error: 'sem_contato', message: 'Conversa sem contato vinculado.' });
    const brief = conv.ai_briefing;
    if (!brief || typeof brief !== 'object') {
      return res.status(400).json({ error: 'sem_repasse', message: 'Não há repasse da IA registrado nesta conversa.' });
    }
    const contact = await db.contacts.getById(conv.contact_id);
    if (!contact) return res.status(404).json({ error: 'nao_encontrado', message: 'Contato não encontrado.' });

    const stamp = new Date().toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    const lines = [`[Repasse IA · ${stamp}]`];
    if (brief.summary) lines.push(`Resumo: ${brief.summary}`);
    if (Array.isArray(brief.key_points) && brief.key_points.length) {
      lines.push(`Pontos: ${brief.key_points.join(' | ')}`);
    }
    if (brief.next_step) lines.push(`Pendência/Próximo passo: ${brief.next_step}`);
    if (brief.suggested_department_name) lines.push(`Setor sugerido: ${brief.suggested_department_name}`);
    if (brief.alert_message) lines.push(`Alerta: ${brief.alert_message}`);

    const block = lines.join('\n');
    const prevNotes = contact.anotacoes ? String(contact.anotacoes).trim() : '';
    const nextNotes = prevNotes ? `${prevNotes}\n\n${block}` : block;
    await db.contacts.update(contact.id, { anotacoes: nextNotes });
    if (global.__io) {
      global.__io.emit('contact:updated', { contactId: contact.id, anotacoes: nextNotes });
    }
    return res.json({ error: null, ok: true, anotacoes: nextNotes });
  } catch (err) {
    console.error('[ai-copilot] Erro ao salvar repasse nas anotações:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao salvar repasse nas anotações do cliente.' });
  }
});

// POST /api/ai/suggest — gera sugestão, humanização ou resumo sob demanda no chat
router.post('/suggest', authorize('ai.use'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const convId = body.conversation_id != null ? String(body.conversation_id).trim() : '';
    if (!convId) {
      return res.status(400).json({ error: 'conversa_obrigatoria', message: 'conversation_id é obrigatório.' });
    }

    const conv = await db.conversations.getByIdWithRelations(convId);
    if (!conv) {
      return res.status(404).json({ error: 'nao_encontrado', message: 'Conversa não encontrada.' });
    }
    if (!podeVerConversa(req.user, conv)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Você não tem permissão para acessar esta conversa.' });
    }

    const savedConfig = (await db.channelConfigs.get(CONFIG_DOC_ID)) || {};
    const effectiveConfig = gemini.resolveEffectiveConfig(savedConfig);
    const check = gemini.isCopilotAllowedForConversation(effectiveConfig, conv);
    if (!check.allowed) {
      return res.status(400).json({ error: check.reason, message: check.message });
    }

    const mode = ['suggest', 'suggest_no_route', 'humanize', 'summarize'].includes(String(body.mode || ''))
      ? String(body.mode)
      : 'suggest';
    const skipRouting = Boolean(body.skip_routing) || mode === 'suggest_no_route';

    const [msgs, departments, autoSettings] = await Promise.all([
      db.messages.listByConversationWithUsers(convId),
      db.departments && typeof db.departments.list === 'function' ? db.departments.list() : Promise.resolve([]),
      db.automationSettings && typeof db.automationSettings.get === 'function' ? db.automationSettings.get().catch(() => null) : Promise.resolve(null),
    ]);
    const result = await gemini.generateCopilotResponse({
      mode,
      conversation: conv,
      messages: msgs,
      draft: body.draft || '',
      tone: body.tone || null,
      config: effectiveConfig,
      departments,
      automationSettings: autoSettings,
      skipRouting,
      fetchImpl: fetchOverrideForTest || global.fetch,
    });

    const unifiedDelay = (autoSettings && autoSettings.delay_geral_max_segundos !== undefined)
      ? normalizeGlobalDelayMax(autoSettings.delay_geral_max_segundos, result.send_delay_seconds)
      : result.send_delay_seconds;

    return res.json({
      error: null,
      ok: true,
      ...result,
      send_delay_seconds: unifiedDelay,
      delay_geral_max_segundos: unifiedDelay,
    });
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : 502;
    return res.status(status).json({ error: 'erro_gemini', message: err.message || 'Erro ao gerar resposta com Gemini.' });
  }
});

// POST /api/ai/autocomplete — sugestões em tempo real enquanto o atendente digita no chat
router.post('/autocomplete', authorize('ai.use'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const convId = body.conversation_id != null ? String(body.conversation_id).trim() : '';
    const draft = String(body.draft || '').trim();
    if (!convId) {
      return res.status(400).json({ error: 'conversa_obrigatoria', message: 'conversation_id é obrigatório.' });
    }
    if (draft.length < 2) {
      return res.json({ error: null, ok: true, suggestions: [] });
    }

    const conv = await db.conversations.getByIdWithRelations(convId);
    if (!conv) {
      return res.status(404).json({ error: 'nao_encontrado', message: 'Conversa não encontrada.' });
    }
    if (!podeVerConversa(req.user, conv)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Você não tem permissão para acessar esta conversa.' });
    }

    const savedConfig = (await db.channelConfigs.get(CONFIG_DOC_ID)) || {};
    const cfg = gemini.resolveEffectiveConfig(savedConfig);
    if (!cfg.autocomplete_enabled) {
      return res.json({ error: null, ok: true, disabled: true, suggestions: [] });
    }
    const check = gemini.isCopilotAllowedForConversation(cfg, conv);
    if (!check.allowed) {
      return res.json({ error: null, ok: true, disabled: true, reason: check.reason, suggestions: [] });
    }

    const [msgs, autoSettings] = await Promise.all([
      db.messages.listByConversationWithUsers(convId),
      db.automationSettings && typeof db.automationSettings.get === 'function'
        ? db.automationSettings.get().catch(() => null)
        : Promise.resolve(null),
    ]);

    const result = await gemini.generateAutocompleteSuggestions({
      conversation: conv,
      messages: msgs,
      draft,
      config: cfg,
      automationSettings: autoSettings,
      fetchImpl: fetchOverrideForTest || global.fetch,
    });

    return res.json({
      error: null,
      ok: true,
      suggestions: result.suggestions || [],
      model: result.model,
      latency_ms: result.latency_ms,
    });
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : 502;
    return res.status(status).json({ error: 'erro_gemini', message: err.message || 'Erro ao gerar autocomplete com Gemini.' });
  }
});

// POST /api/ai/tts/preview — gera amostra de voz para o Estúdio de Voz (admin / ai.manage)
router.post('/tts/preview', authorize('ai.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const saved = (await db.channelConfigs.get(CONFIG_DOC_ID)) || {};
    const resolvedSaved = gemini.resolveEffectiveConfig(saved);

    const apiKey = (typeof body.api_key === 'string' && body.api_key.trim())
      ? body.api_key.trim()
      : String(resolvedSaved.api_key || '').trim();
    if (!apiKey) {
      return res.status(400).json({ error: 'chave_obrigatoria', message: 'Configure e salve uma Gemini API Key primeiro.' });
    }

    // Limpeza best-effort de amostras antigas (> 1h) para não acumular arquivos de teste em data/uploads/
    try {
      const dir = audioEncoder.DEFAULT_UPLOADS_DIR;
      if (fs.existsSync(dir)) {
        const cutoff = Date.now() - 60 * 60 * 1000;
        for (const name of fs.readdirSync(dir)) {
          if (!name.startsWith('ai-tts-preview-')) continue;
          const fp = path.join(dir, name);
          const st = fs.statSync(fp);
          if (st.isFile() && st.mtimeMs < cutoff) {
            fs.unlinkSync(fp);
          }
        }
      }
    } catch (e) { /* ignora falha de limpeza */ }

    const result = await geminiTts.generateVoiceSample({
      apiKey,
      ttsModel: body.tts_model !== undefined ? body.tts_model : resolvedSaved.tts_model,
      voice: body.tts_voice !== undefined ? body.tts_voice : resolvedSaved.tts_voice,
      style: body.tts_style !== undefined ? body.tts_style : (resolvedSaved.tts_style || resolvedSaved.tone),
      sampleText: body.sample_text || '',
      companyName: body.company_name !== undefined ? body.company_name : resolvedSaved.company_name,
      maxChars: body.tts_max_chars !== undefined ? body.tts_max_chars : resolvedSaved.tts_max_chars,
      prefix: 'ai-tts-preview',
      fetchImpl: fetchOverrideForTest || global.fetch,
    });

    return res.json({ error: null, ok: true, ...result });
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : 502;
    return res.status(status).json({ error: 'erro_gemini_tts', message: err.message || 'Erro ao gerar amostra de voz com Gemini.' });
  }
});

// POST /api/ai/audio — gera áudio contextual ou converte rascunho do atendente em nota de voz
router.post('/audio', authorize('ai.use'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const convId = body.conversation_id != null ? String(body.conversation_id).trim() : '';
    if (!convId) {
      return res.status(400).json({ error: 'conversa_obrigatoria', message: 'conversation_id é obrigatório.' });
    }

    const conv = await db.conversations.getByIdWithRelations(convId);
    if (!conv) {
      return res.status(404).json({ error: 'nao_encontrado', message: 'Conversa não encontrada.' });
    }
    if (!podeVerConversa(req.user, conv)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Você não tem permissão para acessar esta conversa.' });
    }

    const savedConfig = (await db.channelConfigs.get(CONFIG_DOC_ID)) || {};
    const effectiveConfig = gemini.resolveEffectiveConfig(savedConfig);
    const check = gemini.isCopilotAllowedForConversation(effectiveConfig, conv);
    if (!check.allowed) {
      return res.status(400).json({ error: check.reason, message: check.message });
    }
    if (!effectiveConfig.tts_enabled) {
      return res.status(400).json({
        error: 'tts_desativado',
        message: 'O recurso "Áudio com Gemini" está desativado. Ative-o em IA Humanizada → Voz & Híbrido.',
      });
    }

    if (String(conv.channel || '').toLowerCase() === 'olx') {
      const contact = conv.contact_id && db.contacts && typeof db.contacts.getById === 'function'
        ? await db.contacts.getById(conv.contact_id).catch(() => null)
        : null;
      if (!channels.olx.isSimulatedContact(contact, conv)) {
        return res.status(400).json({
          error: 'olx_audio_nao_suportado',
          message: 'A API oficial de chat da OLX aceita apenas respostas em texto.',
        });
      }
    }

    const mode = ['suggest_audio', 'draft_literal', 'draft_humanize'].includes(String(body.mode || ''))
      ? String(body.mode)
      : 'suggest_audio';

    const [msgs, departments, autoSettings] = await Promise.all([
      db.messages.listByConversationWithUsers(convId),
      db.departments && typeof db.departments.list === 'function' ? db.departments.list() : Promise.resolve([]),
      db.automationSettings && typeof db.automationSettings.get === 'function' ? db.automationSettings.get().catch(() => null) : Promise.resolve(null),
    ]);

    const hybridOverride = body.hybrid !== undefined ? Boolean(body.hybrid) : null;
    let result;
    if (mode === 'draft_literal' || mode === 'draft_humanize') {
      result = await geminiTts.synthesizeDraftToAudio({
        draft: body.draft || '',
        mode: mode === 'draft_humanize' ? 'humanize' : 'literal',
        conversation: conv,
        messages: msgs,
        config: effectiveConfig,
        automationSettings: autoSettings,
        voiceOverride: body.voice || null,
        styleOverride: body.style || null,
        hybridEnabled: hybridOverride,
        fetchImpl: fetchOverrideForTest || global.fetch,
      });
    } else {
      result = await geminiTts.generateContextAudioReply({
        conversation: conv,
        messages: msgs,
        config: effectiveConfig,
        departments,
        automationSettings: autoSettings,
        skipRouting: Boolean(body.skip_routing),
        voiceOverride: body.voice || null,
        styleOverride: body.style || null,
        hybridEnabled: hybridOverride,
        fetchImpl: fetchOverrideForTest || global.fetch,
      });
    }

    const unifiedDelay = (autoSettings && autoSettings.delay_geral_max_segundos !== undefined)
      ? normalizeGlobalDelayMax(autoSettings.delay_geral_max_segundos, result.send_delay_seconds)
      : result.send_delay_seconds;

    return res.json({
      error: null,
      ok: true,
      mode,
      ...result,
      send_delay_seconds: unifiedDelay,
      delay_geral_max_segundos: unifiedDelay,
    });
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : 502;
    return res.status(status).json({ error: 'erro_gemini_tts', message: err.message || 'Erro ao gerar áudio com Gemini.' });
  }
});

router.setFetchForTest = setFetchForTest;
router.podeVerConversa = podeVerConversa;
module.exports = router;
