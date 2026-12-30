'use strict';

/**
 * routes/reputation.js — API do Sistema de Reputação de Atendentes & Monitor SLA.
 *
 *  - GET /api/reputation/summary         (reputation.view)   -> ranking da equipe (0 leituras extras: usa cache de users)
 *  - GET /api/reputation/agent/:userId   (reputation.view)   -> histórico detalhado de avaliações do atendente (cache LRU)
 *  - GET /api/reputation/alerts          (reputation.view)   -> alertas de conduta recentes
 *  - GET /api/reputation/sla/waiting     (conversations.view)-> fila em espera atual (100% em memória)
 *  - GET /api/reputation/config          (reputation.view)   -> configuração de Reputação IA + SLA
 *  - PUT /api/reputation/config          (reputation.manage) -> salva configuração de Reputação IA + SLA
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const reputationService = require('../services/reputation');
const slaMonitor = require('../services/sla-monitor');

router.use(authenticate);

// GET /api/reputation/summary — lê apenas users (cache 5 min = 0 leituras extras!)
router.get('/summary', authorize('reputation.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const [allUsers, cfg] = await Promise.all([
      db.users.listWithRelations(),
      reputationService.getConfig(db),
    ]);

    const userNivel = Number(req.user && req.user.cargo_nivel) || 1;
    const userDept = req.user && req.user.departamento_id ? String(req.user.departamento_id) : null;

    // Supervisor vê seu departamento; Admin vê toda a empresa
    const filteredUsers = (allUsers || []).filter((u) => {
      if (!u || !u.ativo) return false;
      if (userNivel < 3 && userDept && u.departamento_id && String(u.departamento_id) !== userDept) {
        return false;
      }
      return true;
    });

    const agents = filteredUsers.map((u) => {
      const rep = (u.reputation && typeof u.reputation === 'object') ? u.reputation : null;
      const total = rep ? (Number(rep.total_avaliacoes) || 0) : 0;
      const scoreMedio = rep && total > 0 ? Number(rep.score_medio) || 0 : null;
      return {
        user_id: u.id,
        nome: u.nome,
        email: u.email,
        cargo_nome: u.cargo_nome || '',
        departamento_id: u.departamento_id || null,
        departamento_nome: u.departamento_nome || '',
        score_medio: scoreMedio,
        classificacao: scoreMedio !== null ? reputationService.classifyScore(scoreMedio) : 'sem_dados',
        total_avaliacoes: total,
        media_cordialidade: rep && total > 0 ? (Number(rep.media_cordialidade) || 0) : null,
        media_clareza: rep && total > 0 ? (Number(rep.media_clareza) || 0) : null,
        media_resolucao: rep && total > 0 ? (Number(rep.media_resolucao) || 0) : null,
        media_agilidade: rep && total > 0 ? (Number(rep.media_agilidade) || 0) : null,
        alertas_conduta: rep ? (Number(rep.alertas_conduta) || 0) : 0,
        sla_estouros: rep ? (Number(rep.sla_estouros) || 0) : 0,
        ultimo_resumo: rep ? (rep.ultimo_resumo || '') : '',
        ultima_avaliacao_em: rep ? (rep.ultima_avaliacao_em || null) : null,
      };
    }).sort((a, b) => {
      if ((b.total_avaliacoes > 0) !== (a.total_avaliacoes > 0)) return b.total_avaliacoes > 0 ? 1 : -1;
      return (b.score_medio || 0) - (a.score_medio || 0);
    });

    const evaluated = agents.filter((a) => a.total_avaliacoes > 0);
    const totalAvaliacoes = evaluated.reduce((acc, a) => acc + a.total_avaliacoes, 0);
    const mediaGeral = evaluated.length > 0
      ? Math.round(evaluated.reduce((acc, a) => acc + (a.score_medio || 0), 0) / evaluated.length)
      : null;
    const totalAlertasConduta = evaluated.reduce((acc, a) => acc + a.alertas_conduta, 0);

    const waitingNow = slaMonitor.getWaitingSnapshot(Date.now(), cfg);
    const overdueNow = waitingNow.filter((w) => w.severity === 'warning' || w.severity === 'critical');

    return res.json({
      error: null,
      overview: {
        media_geral: mediaGeral,
        classificacao_geral: mediaGeral !== null ? reputationService.classifyScore(mediaGeral) : 'sem_dados',
        total_avaliacoes: totalAvaliacoes,
        total_alertas_conduta: totalAlertasConduta,
        daily_ai_used: reputationService.getDailyAiUsage(),
        daily_ai_limit: cfg.daily_ai_limit,
        overdue_waiting_count: overdueNow.length,
        critical_waiting_count: overdueNow.filter((w) => w.severity === 'critical').length,
      },
      agents,
      waiting_overdue: overdueNow.slice(0, 15),
      config: cfg,
    });
  } catch (err) {
    console.error('[reputation] Erro ao carregar resumo:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao carregar reputação da equipe' });
  }
});

// GET /api/reputation/agent/:userId
router.get('/agent/:userId', authorize('reputation.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const userId = String(req.params.userId || '').trim();
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 25));
    const evaluations = await db.agentEvaluations.listByUser(userId, { limit });
    return res.json({ error: null, user_id: userId, evaluations });
  } catch (err) {
    console.error('[reputation] Erro ao listar avaliações do atendente:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar avaliações' });
  }
});

// GET /api/reputation/alerts
router.get('/alerts', authorize('reputation.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const alerts = await db.agentEvaluations.listRecentAlerts({ limit: 20 });
    return res.json({ error: null, alerts });
  } catch (err) {
    console.error('[reputation] Erro ao listar alertas de conduta:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar alertas' });
  }
});

// GET /api/reputation/sla/waiting — 100% em memória (0 leituras Firestore)
router.get('/sla/waiting', authorize('conversations.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const cfg = await reputationService.getConfig(db);
    const list = slaMonitor.getWaitingSnapshot(Date.now(), cfg);
    const userNivel = Number(req.user && req.user.cargo_nivel) || 1;
    const userDept = req.user && req.user.departamento_id ? String(req.user.departamento_id) : null;
    const visible = list.filter((w) => {
      if (w.severity === 'ok') return false;
      if (userNivel >= 2) return true;
      return !w.departamento_id || !userDept || w.departamento_id === userDept;
    });
    return res.json({ error: null, waiting: visible, config: cfg });
  } catch (err) {
    console.error('[reputation] Erro ao listar espera SLA:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao verificar fila em espera' });
  }
});

// GET /api/reputation/config
router.get('/config', authorize('reputation.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const config = await reputationService.getConfig(db);
    return res.json({ error: null, config, daily_ai_used: reputationService.getDailyAiUsage() });
  } catch (err) {
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao carregar configurações' });
  }
});

// PUT /api/reputation/config
router.put('/config', authorize('reputation.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const config = await reputationService.saveConfig(db, req.body || {});
    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'UPDATE_REPUTATION_SLA_CONFIG',
        entity: 'channel_configs',
        entity_id: reputationService.CONFIG_KEY,
        details: config,
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora */ }
    return res.json({ error: null, config });
  } catch (err) {
    console.error('[reputation] Erro ao salvar configuração:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao salvar configurações' });
  }
});

module.exports = router;
