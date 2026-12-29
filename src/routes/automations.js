'use strict';

/**
 * routes/automations.js — API REST de automações por eventos, triagem multinível,
 * horário de atendimento, logs e simulador dry-run.
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const {
  validateAutomationPayload,
  buildDefaultTriageRules,
  processIncomingEvent,
} = require('../automations/engine');

router.use(authenticate);

function normalizeHorarioDias(rawDias, fallbackDias) {
  const result = {};
  for (let d = 0; d <= 6; d += 1) {
    const key = String(d);
    const src = (rawDias && rawDias[key]) || (fallbackDias && fallbackDias[key]) || { ativo: d >= 1 && d <= 5, inicio: '08:00', fim: '18:00' };
    const inicio = /^\d{2}:\d{2}$/.test(String(src.inicio || '')) ? String(src.inicio) : '08:00';
    const fim = /^\d{2}:\d{2}$/.test(String(src.fim || '')) ? String(src.fim) : '18:00';
    result[key] = {
      ativo: Boolean(src.ativo),
      inicio,
      fim,
    };
  }
  return result;
}

async function writeAudit(db, req, action, entityId, details) {
  try {
    if (db && db.auditLogs && typeof db.auditLogs.create === 'function') {
      await db.auditLogs.create({
        user_id: req.user.id,
        action,
        entity: 'automations',
        entity_id: entityId || null,
        details: details ? JSON.stringify(details) : null,
        ip: req.ip,
        created_at: Date.now(),
      });
    }
  } catch (e) { /* ignora */ }
}

// GET /api/automations/settings
router.get('/settings', authorize('automations.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const settings = await db.automationSettings.get();
    return res.json({ error: null, settings });
  } catch (err) {
    console.error('[automations] Erro ao ler configurações:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao carregar configurações de automação' });
  }
});

// PUT /api/automations/settings
router.put('/settings', authorize('automations.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const current = await db.automationSettings.get();
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    const fuso = typeof body.fuso_horario === 'string' && body.fuso_horario.trim()
      ? body.fuso_horario.trim()
      : (current.fuso_horario || 'America/Sao_Paulo');
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: fuso });
    } catch (e) {
      return res.status(400).json({ error: 'fuso_invalido', message: `Fuso horário inválido: ${fuso}` });
    }

    const cooldownRaw = body.cooldown_fora_horario_min !== undefined
      ? Number(body.cooldown_fora_horario_min)
      : Number(current.cooldown_fora_horario_min ?? 60);
    const cooldown = Number.isFinite(cooldownRaw) ? Math.max(0, Math.min(1440, Math.round(cooldownRaw))) : 60;

    const hasDelayGeral = body.delay_geral_max_segundos !== undefined
      && body.delay_geral_max_segundos !== null
      && String(body.delay_geral_max_segundos).trim() !== '';
    const delayGeralRaw = hasDelayGeral
      ? Number(body.delay_geral_max_segundos)
      : Number(current.delay_geral_max_segundos ?? 5);
    const delayGeral = Number.isFinite(delayGeralRaw)
      ? Math.max(0, Math.min(120, Math.floor(delayGeralRaw)))
      : 5;

    const rawHorario = body.horario_atendimento && typeof body.horario_atendimento === 'object'
      ? body.horario_atendimento
      : current.horario_atendimento || {};

    const patch = {
      habilitado: body.habilitado !== undefined ? Boolean(body.habilitado) : Boolean(current.habilitado),
      pausar_quando_atribuida: body.pausar_quando_atribuida !== undefined
        ? Boolean(body.pausar_quando_atribuida)
        : (current.pausar_quando_atribuida !== false),
      fuso_horario: fuso,
      cooldown_fora_horario_min: cooldown,
      delay_geral_max_segundos: delayGeral,
      horario_atendimento: {
        habilitado: rawHorario.habilitado !== undefined
          ? Boolean(rawHorario.habilitado)
          : Boolean(current.horario_atendimento && current.horario_atendimento.habilitado),
        dias: normalizeHorarioDias(rawHorario.dias, current.horario_atendimento && current.horario_atendimento.dias),
      },
    };

    const saved = await db.automationSettings.save(patch);
    // Sincronização bidirecional do delay geral único com IA Humanizada
    if (db.channelConfigs && typeof db.channelConfigs.set === 'function') {
      try {
        await db.channelConfigs.set('gemini_copilot', { send_delay_seconds: saved.delay_geral_max_segundos });
      } catch (e) { /* best-effort */ }
    }
    await writeAudit(db, req, 'UPDATE_AUTOMATION_SETTINGS', 'global', {
      habilitado: saved.habilitado,
      horario_habilitado: saved.horario_atendimento && saved.horario_atendimento.habilitado,
      cooldown_fora_horario_min: saved.cooldown_fora_horario_min,
      delay_geral_max_segundos: saved.delay_geral_max_segundos,
    });
    return res.json({ error: null, settings: saved });
  } catch (err) {
    console.error('[automations] Erro ao salvar configurações:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao salvar configurações de automação' });
  }
});

// GET /api/automations/logs
router.get('/logs', authorize('automations.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 100));
    const conversationId = req.query.conversation_id ? String(req.query.conversation_id) : undefined;
    const automationId = req.query.automation_id ? String(req.query.automation_id) : undefined;
    const evento = req.query.evento ? String(req.query.evento) : undefined;
    const logs = await db.automationLogs.list({ limit, conversationId, automationId, evento });
    return res.json({ error: null, logs });
  } catch (err) {
    console.error('[automations] Erro ao listar logs:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar histórico de automações' });
  }
});

// POST /api/automations/reorder
router.post('/reorder', authorize('automations.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const ids = req.body && Array.isArray(req.body.ids)
      ? req.body.ids.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    if (ids.length === 0) {
      return res.status(400).json({ error: 'dados_invalidos', message: 'Informe a lista ordenada de IDs.' });
    }
    const automations = await db.automations.reorder(ids);
    await writeAudit(db, req, 'UPDATE_AUTOMATION', 'reorder', { ids });
    return res.json({ error: null, automations });
  } catch (err) {
    console.error('[automations] Erro ao reordenar automações:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao reordenar automações' });
  }
});

// POST /api/automations/generate-triage
router.post('/generate-triage', authorize('automations.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const departments = await db.departments.list();
    const templates = buildDefaultTriageRules(departments);
    const created = [];
    for (const tpl of templates) {
      const check = validateAutomationPayload(tpl);
      if (!check.ok) continue;
      const saved = await db.automations.create({
        ...check.normalized,
        criado_por: req.user.id,
      });
      created.push(saved);
    }
    await writeAudit(db, req, 'GENERATE_TRIAGE', null, {
      created_ids: created.map((c) => c.id),
      departments_count: departments.length,
    });
    const automations = await db.automations.list();
    return res.status(201).json({ error: null, created, automations });
  } catch (err) {
    console.error('[automations] Erro ao gerar triagem padrão:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao gerar triagem padrão' });
  }
});

// POST /api/automations/simulate  (dry-run 100% em memória)
router.post('/simulate', authorize('automations.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const messageText = typeof body.message === 'string' ? body.message : '';
    const rules = await db.automations.list({ onlyActive: true });
    const baseSettings = await db.automationSettings.get();
    const departments = await db.departments.list();
    const defaultDeptId = await db.departments.getDefaultId();

    const simSettings = {
      ...baseSettings,
      habilitado: true,
    };

    const isNewConversation = body.isNewConversation !== undefined
      ? Boolean(body.isNewConversation)
      : !body.conversation;

    const rawSimCh = String(body.channel || '').trim().toLowerCase();
    const simChannel = ['whatsapp', 'instagram', 'facebook', 'olx'].includes(rawSimCh) ? rawSimCh : 'whatsapp';
    const simConversation = body.conversation && typeof body.conversation === 'object'
      ? { channel: simChannel, ...body.conversation }
      : {
          id: 'sim_conv',
          channel: simChannel,
          contact_id: 'sim_contact',
          departamento_id: defaultDeptId,
          assigned_user_id: null,
          status: 'pendente',
          bot_paused: false,
          triage_state: null,
          last_out_of_hours_at: null,
        };

    const rawContact = body.contact && typeof body.contact === 'object' ? body.contact : {};
    const simContact = {
      id: 'sim_contact',
      nome: rawContact.nome != null ? String(rawContact.nome) : 'Cliente Teste',
      telefone: rawContact.telefone != null ? String(rawContact.telefone) : '5511999990000',
      wa_id: rawContact.wa_id != null ? String(rawContact.wa_id) : '5511999990000',
      anotacoes: rawContact.anotacoes != null ? String(rawContact.anotacoes) : '',
    };

    const forceWithinBusinessHours = typeof body.simulateOutOfHours === 'boolean'
      ? !body.simulateOutOfHours
      : undefined;

    const result = await processIncomingEvent(
      {
        isNewConversation,
        conversation: simConversation,
        contact: simContact,
        message: {
          id: `sim_msg_${Date.now()}`,
          direction: 'incoming',
          content: messageText,
          type: body.type || 'text',
        },
        now: Number.isFinite(Number(body.now)) ? Number(body.now) : Date.now(),
      },
      {
        dryRun: true,
        rules,
        settings: simSettings,
        departments,
        forceWithinBusinessHours,
      }
    );

    const deptMap = new Map(departments.map((d) => [String(d.id), d.nome]));
    const resultingDeptId = result.resultingConversation && result.resultingConversation.departamento_id;
    return res.json({
      error: null,
      result: {
        ...result,
        departamento_nome: resultingDeptId ? (deptMap.get(String(resultingDeptId)) || String(resultingDeptId)) : 'Atendimento',
      },
    });
  } catch (err) {
    console.error('[automations] Erro na simulação:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao executar simulação' });
  }
});

// GET /api/automations
router.get('/', authorize('automations.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const automations = await db.automations.list();
    return res.json({ error: null, automations });
  } catch (err) {
    console.error('[automations] Erro ao listar automações:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar automações' });
  }
});

// POST /api/automations
router.post('/', authorize('automations.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const check = validateAutomationPayload(req.body || {});
    if (!check.ok) {
      return res.status(400).json({
        error: 'dados_invalidos',
        message: check.errors[0] || 'Dados inválidos para automação.',
        errors: check.errors,
      });
    }
    const created = await db.automations.create({
      ...check.normalized,
      criado_por: req.user.id,
    });
    await writeAudit(db, req, 'CREATE_AUTOMATION', created.id, {
      nome: created.nome,
      evento: created.evento,
    });
    return res.status(201).json({ error: null, automation: created });
  } catch (err) {
    console.error('[automations] Erro ao criar automação:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao criar automação' });
  }
});

// PUT /api/automations/:id
router.put('/:id', authorize('automations.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const existing = await db.automations.getById(id);
    if (!existing) {
      return res.status(404).json({ error: 'nao_encontrado', message: 'Automação não encontrada' });
    }
    const merged = {
      ...existing,
      ...(req.body && typeof req.body === 'object' ? req.body : {}),
    };
    const check = validateAutomationPayload(merged);
    if (!check.ok) {
      return res.status(400).json({
        error: 'dados_invalidos',
        message: check.errors[0] || 'Dados inválidos para automação.',
        errors: check.errors,
      });
    }
    const updated = await db.automations.update(id, check.normalized);
    await writeAudit(db, req, 'UPDATE_AUTOMATION', id, {
      nome: updated.nome,
      ativo: updated.ativo,
      evento: updated.evento,
    });
    return res.json({ error: null, automation: updated });
  } catch (err) {
    console.error('[automations] Erro ao atualizar automação:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao atualizar automação' });
  }
});

// DELETE /api/automations/:id
router.delete('/:id', authorize('automations.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const existing = await db.automations.getById(id);
    if (!existing) {
      return res.status(404).json({ error: 'nao_encontrado', message: 'Automação não encontrada' });
    }
    await db.automations.remove(id);
    await writeAudit(db, req, 'DELETE_AUTOMATION', id, { nome: existing.nome });
    return res.json({ error: null, message: 'Automação excluída' });
  } catch (err) {
    console.error('[automations] Erro ao excluir automação:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao excluir automação' });
  }
});

module.exports = router;
