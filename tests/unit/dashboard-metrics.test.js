'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { computeDashboardMetrics, normalizePeriod } = require('../../src/utils/dashboard-metrics');

test('computeDashboardMetrics calcula fila, espera, ranking, resolução/transbordo IA, canais e horários de pico', () => {
  // Base temporal fixa: 2026-12-27 17:00:00 UTC = 14:00 BRT (America/Sao_Paulo)
  const now = Date.UTC(2026, 11, 27, 17, 0, 0);
  const MIN = 60 * 1000;

  const departments = [
    { id: 'atendimento', nome: 'Atendimento' },
    { id: 'suporte', nome: 'Suporte Técnico' },
  ];
  const users = [
    { id: 'u1', nome: 'Ana', ativo: true, departamento_id: 'suporte' },
    { id: 'u2', nome: 'Bruno', ativo: true, departamento_id: 'atendimento' },
    { id: 'u3', nome: 'Inativo', ativo: false, departamento_id: 'atendimento' },
  ];

  const conversations = [
    // 1. Pendente esperando há 10 minutos
    {
      id: 'c_pend',
      channel: 'whatsapp',
      departamento_id: 'atendimento',
      assigned_user_id: null,
      status: 'pendente',
      criado_em: now - 10 * MIN,
      ultimo_atendimento_em: now - 10 * MIN,
      last_customer_message_at: now - 10 * MIN,
    },
    // 2. Resolvida pela IA sozinha (sem humano) -> entra na Taxa de Resolução!
    {
      id: 'c_ia_res',
      channel: 'whatsapp',
      departamento_id: 'atendimento',
      assigned_user_id: null,
      status: 'resolvida',
      criado_em: now - 60 * MIN,
      fechado_em: now - 55 * MIN,
      ultimo_atendimento_em: now - 55 * MIN,
    },
    // 3. Iniciada por IA/Automação e transbordada para humano (Ana) + resolvida -> Taxa de Transbordo + Ranking Ana!
    {
      id: 'c_transb',
      channel: 'instagram',
      departamento_id: 'suporte',
      assigned_user_id: 'u1',
      status: 'resolvida',
      criado_em: now - 40 * MIN,
      fechado_em: now - 20 * MIN,
      ultimo_atendimento_em: now - 20 * MIN,
    },
    // 4. Em atendimento humano agora com Ana
    {
      id: 'c_atend',
      channel: 'whatsapp',
      departamento_id: 'suporte',
      assigned_user_id: 'u1',
      status: 'em_atendimento',
      criado_em: now - 15 * MIN,
      ultimo_atendimento_em: now - 5 * MIN,
    },
    // 5. Grupo (deve ser ignorado na contagem individual)
    {
      id: 'c_grp',
      channel: 'whatsapp',
      is_group: true,
      status: 'pendente',
      criado_em: now - 5 * MIN,
    },
  ];

  const messages = [
    // c_pend: cliente mandou há 10 min (13h50 BRT -> hora 13)
    { id: 'm1', conversation_id: 'c_pend', channel: 'whatsapp', direction: 'incoming', criado_em: now - 10 * MIN },
    // c_ia_res: cliente mandou há 60 min (13h00 BRT), IA respondeu em 1 min
    { id: 'm2', conversation_id: 'c_ia_res', channel: 'whatsapp', direction: 'incoming', criado_em: now - 60 * MIN },
    { id: 'm3', conversation_id: 'c_ia_res', channel: 'whatsapp', direction: 'outgoing', is_automation: true, automation_id: 'ai_copilot_auto', criado_em: now - 59 * MIN },
    // c_transb: cliente mandou há 40 min (13h20 BRT), automação respondeu em 1 min, Ana respondeu 4 min depois
    { id: 'm4', conversation_id: 'c_transb', channel: 'instagram', direction: 'incoming', criado_em: now - 40 * MIN },
    { id: 'm5', conversation_id: 'c_transb', channel: 'instagram', direction: 'outgoing', is_automation: true, automation_id: 'rule_1', criado_em: now - 39 * MIN },
    { id: 'm6', conversation_id: 'c_transb', channel: 'instagram', direction: 'outgoing', user_id: 'u1', is_automation: false, criado_em: now - 35 * MIN },
    // c_atend: cliente mandou há 5 min (13h55 BRT), Ana respondeu em 2 min
    { id: 'm7', conversation_id: 'c_atend', channel: 'whatsapp', direction: 'incoming', criado_em: now - 5 * MIN },
    { id: 'm8', conversation_id: 'c_atend', channel: 'whatsapp', direction: 'outgoing', user_id: 'u1', is_automation: false, criado_em: now - 3 * MIN },
  ];

  const res = computeDashboardMetrics({
    conversations,
    messages,
    users,
    departments,
    assignmentHistory: [{ conversation_id: 'c_transb', user_id: 'u1', action: 'assumir', criado_em: now - 36 * MIN }],
    automationLogs: [],
    period: '24h',
    now,
    timeZone: 'America/Sao_Paulo',
  });

  // Retrocompatibilidade + KPIs de fila
  assert.equal(normalizePeriod('invalido'), 'all');
  assert.equal(res.period, '24h');
  assert.equal(res.totalConversas, 4);
  assert.equal(res.fila.pendentes, 1);
  assert.equal(res.fila.emAtendimento, 1);
  assert.equal(res.fila.resolvidas, 2);
  assert.equal(res.fila.tempoMedioEsperaFilaMs, 10 * MIN);
  assert.equal(res.fila.maiorEsperaFilaMs, 10 * MIN);
  assert.ok(res.fila.tempoMedioPrimeiraRespostaMs > 0);

  // IA & Automações: 2 automatizadas -> 1 resolvida sem humano (50%), 1 transbordada (50%)
  assert.equal(res.iaAutomacao.totalAutomatizadas, 2);
  assert.equal(res.iaAutomacao.resolvidasSemHumano, 1);
  assert.equal(res.iaAutomacao.transbordadas, 1);
  assert.equal(res.iaAutomacao.taxaResolucaoPct, 50);
  assert.equal(res.iaAutomacao.taxaTransbordoPct, 50);
  assert.equal(res.iaAutomacao.mensagensIA, 1);
  assert.equal(res.iaAutomacao.mensagensAutomacao, 1);

  // Ranking da equipe: Ana (#1) com 1 resolvida, 1 em atendimento, 2 msgs enviadas
  assert.equal(res.rankingEquipe.length, 2);
  assert.equal(res.rankingEquipe[0].nome, 'Ana');
  assert.equal(res.rankingEquipe[0].resolvidas, 1);
  assert.equal(res.rankingEquipe[0].emAtendimento, 1);
  assert.equal(res.rankingEquipe[0].mensagensEnviadas, 2);

  // Canais: WhatsApp (5 msgs) e Instagram (3 msgs)
  const wpp = res.porCanal.find((c) => c.channel === 'whatsapp');
  const ig = res.porCanal.find((c) => c.channel === 'instagram');
  assert.equal(wpp.mensagens, 5);
  assert.equal(ig.mensagens, 3);

  // Horários de pico: todas as 4 mensagens recebidas ocorreram entre 13h00 e 13h55 BRT -> pico 13h
  assert.equal(res.horariosPico.length, 24);
  assert.equal(res.picoHora.hora, 13);
  assert.equal(res.picoHora.label, '13h');
  assert.equal(res.picoHora.recebidas, 4);

  // HTML e JS do Dashboard contêm todos os novos blocos operacionais (sem satisfação)
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'app.html'), 'utf8');
  assert.ok(html.includes('id="dashPeriodBtns"'));
  assert.ok(html.includes('id="dashIaAutomacao"'));
  assert.ok(html.includes('id="dashPorCanal"'));
  assert.ok(html.includes('id="dashHorariosPico"'));
  assert.ok(html.includes('id="dashPorDepartamento"'));
  assert.ok(html.includes('id="statEsperaFila"'));
});
