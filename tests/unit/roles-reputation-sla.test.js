'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const reputationService = require('../../src/services/reputation');
const slaMonitor = require('../../src/services/sla-monitor');
const db = require('../../src/db');

function createMockDbForReputation({ apiKey = 'AIza_test_key', config = {}, messages = [], existingEval = false } = {}) {
  const savedEvals = [];
  const savedConfigs = new Map();
  if (apiKey) savedConfigs.set('gemini_copilot', { api_key: apiKey });
  savedConfigs.set(reputationService.CONFIG_KEY, { ...reputationService.DEFAULT_REPUTATION_SLA_CONFIG, ...config });

  const mockDb = {
    channelConfigs: {
      async get(key) { return savedConfigs.get(key) || null; },
      async set(key, val) { savedConfigs.set(key, val); return val; },
    },
    messages: {
      async listByConversation() { return messages; },
    },
    agentEvaluations: {
      async hasForConversation() { return existingEval; },
      async recordEvaluationAndAggregate({ evaluation, userId }) {
        const rec = { id: `ev_${savedEvals.length + 1}`, user_id: userId, ...evaluation, reputation: { score_medio: evaluation.score, total_avaliacoes: 1 } };
        savedEvals.push(rec);
        return rec;
      },
    },
    automationSettings: {
      async get() { return { horario_atendimento: { ativo: false } }; },
    },
    savedEvals,
    savedConfigs,
  };
  return mockDb;
}

// =====================================================================
// 1. Reputação com IA Humanizada (Economia de Tokens + Fallback 0-Tokens)
// =====================================================================

test('reputation: buildCompactTranscript limita a 12 mensagens, trunca em 160 chars e substitui mídia sem base64', () => {
  const msgs = [];
  for (let i = 1; i <= 20; i++) {
    msgs.push({
      direction: i % 2 === 1 ? 'incoming' : 'outgoing',
      type: i === 20 ? 'image' : 'text',
      body: i === 19 ? 'X'.repeat(250) : `Mensagem ${i}`,
      is_automation: i === 18,
    });
  }
  const compact = reputationService.buildCompactTranscript(msgs);
  const lines = compact.split('\n');
  assert.equal(lines.length, 12, 'Deve manter no máximo 12 mensagens');
  assert.doesNotMatch(compact, /Mensagem 18/, 'Deve ignorar mensagens de automação');
  assert.ok(lines.some((l) => l.includes('[image]')), 'Mídia deve virar marcador curto');
  lines.forEach((l) => {
    assert.ok(l.length <= 165, `Linha excedeu limite compacto: ${l.length}`);
  });
});

test('reputation: ignora grupos, conversas sem humano e conversas com menos que min_human_messages (0 tokens)', async () => {
  reputationService.resetDailyAiUsageForTest();
  let fetchCalls = 0;
  const mockDb = createMockDbForReputation({
    messages: [
      { direction: 'incoming', type: 'text', body: 'Oi', criado_em: 1000 },
      { direction: 'outgoing', type: 'text', body: 'Olá', criado_em: 2000, is_automation: false },
    ],
  });

  const r1 = await reputationService.evaluateClosedConversation({
    conversation: { id: 'c1', is_group: true, assigned_user_id: 'u1' },
    db: mockDb,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('não deveria chamar'); },
  });
  assert.equal(r1.skipped, true);
  assert.equal(r1.reason, 'group_ignored');

  const r2 = await reputationService.evaluateClosedConversation({
    conversation: { id: 'c2', is_group: false, assigned_user_id: null },
    db: mockDb,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('não deveria chamar'); },
  });
  assert.equal(r2.skipped, true);
  assert.equal(r2.reason, 'no_human_agent');

  const r3 = await reputationService.evaluateClosedConversation({
    conversation: { id: 'c3', is_group: false, assigned_user_id: 'u1' },
    db: mockDb,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('não deveria chamar'); },
  });
  assert.equal(r3.skipped, true);
  assert.equal(r3.reason, 'insufficient_human_messages');
  assert.equal(fetchCalls, 0);
});

test('reputation: avalia atendimento humano via Gemini Structured Output, respeita teto diário e faz fallback 0-tokens', async () => {
  reputationService.resetDailyAiUsageForTest();
  const messages = [
    { direction: 'incoming', type: 'text', body: 'Olá, meu notebook não liga', criado_em: 10000 },
    { direction: 'outgoing', type: 'text', body: 'Olá! Vou te ajudar agora mesmo.', criado_em: 40000 },
    { direction: 'incoming', type: 'text', body: 'Obrigado!', criado_em: 50000 },
    { direction: 'outgoing', type: 'text', body: 'Pode trazer hoje até 18h que fazemos o orçamento grátis.', criado_em: 70000 },
  ];
  const mockDb = createMockDbForReputation({
    config: { daily_ai_limit: 1, min_human_messages: 2 },
    messages,
  });

  const emitted = [];
  const fakeIo = {
    sockets: {
      sockets: new Map([
        ['s_mgr', { user: { id: 'm1', cargo_nivel: 2, permissions: ['reputation.view'] }, emit: (ev, p) => emitted.push({ to: 'mgr', ev, p }) }],
        ['s_agt', { user: { id: 'a1', cargo_nivel: 1, permissions: ['conversations.view'] }, emit: (ev, p) => emitted.push({ to: 'agt', ev, p }) }],
      ]),
    },
  };

  let geminiCalls = 0;
  const fakeFetch = async () => {
    geminiCalls += 1;
    return {
      ok: true,
      async json() {
        return {
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  score: 94,
                  cordialidade: 96,
                  clareza: 92,
                  resolucao: 94,
                  agilidade: 95,
                  classificacao: 'excelente',
                  resumo: 'Atendimento cordial, rápido e objetivo.',
                  pontos_fortes: ['Cordialidade', 'Agilidade'],
                  pontos_melhoria: [],
                  alerta_conduta: false,
                  alerta_motivo: '',
                }),
              }],
            },
          }],
        };
      },
    };
  };

  // 1ª avaliação -> usa IA (dentro do teto diário = 1)
  const res1 = await reputationService.evaluateClosedConversation({
    conversation: { id: 'c_ai_1', assigned_user_id: 'u1', assigned_user_nome: 'Lucas', contato_nome: 'Maria', criado_em: 10000, fechado_em: 130000 },
    db: mockDb,
    io: fakeIo,
    fetchImpl: fakeFetch,
  });
  assert.equal(res1.skipped, false);
  assert.equal(res1.evaluation.source, 'ai');
  assert.equal(res1.evaluation.score, 94);
  assert.equal(geminiCalls, 1);
  // Apenas o gestor recebeu reputation:updated (RBAC preservado)
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].to, 'mgr');
  assert.equal(emitted[0].ev, 'reputation:updated');

  // 2ª avaliação no mesmo dia -> teto diário atingido, cai para cálculo determinístico (0 tokens!)
  const res2 = await reputationService.evaluateClosedConversation({
    conversation: { id: 'c_det_2', assigned_user_id: 'u1', assigned_user_nome: 'Lucas', contato_nome: 'João', criado_em: 10000, fechado_em: 130000 },
    db: mockDb,
    io: fakeIo,
    fetchImpl: fakeFetch,
  });
  assert.equal(res2.skipped, false);
  assert.equal(res2.evaluation.source, 'deterministic');
  assert.equal(geminiCalls, 1, 'Não deve chamar Gemini após atingir teto diário');
});

// =====================================================================
// 2. Monitor Contínuo de Espera (SLA) — 0 leituras extras + Escalonamento
// =====================================================================

test('sla-monitor: notifica repetidamente o setor em warning e escala para Gestores em critical até alguém assumir', async () => {
  slaMonitor.clearAll();
  const baseNow = 1_700_000_000_000;
  const mockDb = createMockDbForReputation({
    config: {
      sla_enabled: true,
      sla_wait_minutes: 5,
      sla_repeat_minutes: 3,
      sla_escalate_minutes: 10,
      sla_respect_business_hours: false,
    },
  });

  const received = [];
  const fakeIo = {
    sockets: {
      sockets: new Map([
        ['agt_suporte', { user: { id: 'a1', cargo_nivel: 1, departamento_id: 'suporte' }, emit: (ev, p) => received.push({ who: 'agt_suporte', ev, p }) }],
        ['agt_vendas', { user: { id: 'a2', cargo_nivel: 1, departamento_id: 'vendas' }, emit: (ev, p) => received.push({ who: 'agt_vendas', ev, p }) }],
        ['gestor', { user: { id: 'g1', cargo_nivel: 2, departamento_id: 'vendas' }, emit: (ev, p) => received.push({ who: 'gestor', ev, p }) }],
      ]),
    },
  };

  slaMonitor.trackConversation({
    id: 'conv_sla_1',
    contato_nome: 'Cliente Esperando',
    channel: 'whatsapp',
    departamento_id: 'suporte',
    status: 'pendente',
    assigned_user_id: null,
    ultimo_atendimento_em: baseNow,
  });

  // +3 min (< 5 min) -> ainda não dispara
  let r = await slaMonitor.checkWaitingQueue({ db: mockDb, io: fakeIo, now: baseNow + 3 * 60 * 1000 });
  assert.equal(r.alerted, 0);

  // +6 min (>= 5 min) -> warning apenas para setor suporte
  r = await slaMonitor.checkWaitingQueue({ db: mockDb, io: fakeIo, now: baseNow + 6 * 60 * 1000 });
  assert.equal(r.alerted, 1);
  assert.deepEqual(received.map((x) => `${x.who}:${x.p.severity}`), ['agt_suporte:warning']);

  // +7 min (apenas 1 min depois, < repeat 3 min) -> não repete ainda
  received.length = 0;
  r = await slaMonitor.checkWaitingQueue({ db: mockDb, io: fakeIo, now: baseNow + 7 * 60 * 1000 });
  assert.equal(r.alerted, 0);

  // +9 min (3 min depois) -> repete warning constantemente para suporte!
  r = await slaMonitor.checkWaitingQueue({ db: mockDb, io: fakeIo, now: baseNow + 9 * 60 * 1000 });
  assert.equal(r.alerted, 1);
  assert.equal(received[0].p.alertCount, 2);

  // +11 min (>= 10 min) -> escala para CRITICAL e notifica também o Gestor (mesmo de outro setor)!
  received.length = 0;
  r = await slaMonitor.checkWaitingQueue({ db: mockDb, io: fakeIo, now: baseNow + 11 * 60 * 1000 });
  assert.equal(r.alerted, 1);
  const targets = received.map((x) => `${x.who}:${x.p.severity}`).sort();
  assert.deepEqual(targets, ['agt_suporte:critical', 'gestor:critical']);

  // Assim que humano assume (untrack), para de alertar
  received.length = 0;
  slaMonitor.untrackConversation('conv_sla_1');
  r = await slaMonitor.checkWaitingQueue({ db: mockDb, io: fakeIo, now: baseNow + 20 * 60 * 1000 });
  assert.equal(r.alerted, 0);
});

// =====================================================================
// 3. Sistema de Cargos & Permissões (Proteção Admin + Catálogo)
// =====================================================================

test('db.roles: expõe catálogo com 38 permissões (incluindo reputation.view e reputation.manage) e identifica cargos do sistema', () => {
  const catalog = db.roles.listPermissionsCatalog();
  assert.equal(catalog.length, 38);
  assert.ok(catalog.some((p) => p.codigo === 'roles.manage'));
  assert.ok(catalog.some((p) => p.codigo === 'reputation.view'));
  assert.ok(catalog.some((p) => p.codigo === 'reputation.manage'));
  assert.equal(db.roles.isSystemRole('admin'), true);
  assert.equal(db.roles.isSystemRole('supervisor'), true);
  assert.equal(db.roles.isSystemRole('atendente'), true);
  assert.equal(db.roles.isSystemRole('gestor_comercial'), false);
});
