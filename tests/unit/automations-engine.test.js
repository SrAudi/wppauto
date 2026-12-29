'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../../src/automations/engine');

function createDepartments() {
  return [
    { id: 'atendimento', nome: 'Atendimento' },
    { id: 'dept_suporte', nome: 'Suporte Técnico' },
    { id: 'dept_impressoras', nome: 'Impressoras & Rede' },
    { id: 'dept_financeiro', nome: 'Financeiro' },
    { id: 'dept_comercial', nome: 'Comercial' },
  ];
}

function createBaseSettings(overrides = {}) {
  return {
    habilitado: true,
    fuso_horario: 'America/Sao_Paulo',
    pausar_quando_atribuida: true,
    cooldown_fora_horario_min: 60,
    horario_atendimento: {
      habilitado: false,
      dias: {
        '0': { ativo: false, inicio: '08:00', fim: '12:00' },
        '1': { ativo: true, inicio: '08:00', fim: '18:00' },
        '2': { ativo: true, inicio: '08:00', fim: '18:00' },
        '3': { ativo: true, inicio: '08:00', fim: '18:00' },
        '4': { ativo: true, inicio: '08:00', fim: '18:00' },
        '5': { ativo: true, inicio: '08:00', fim: '18:00' },
        '6': { ativo: true, inicio: '08:00', fim: '12:00' },
      },
    },
    ...overrides,
  };
}

function createMultilevelRules() {
  return [
    {
      id: 'rule_menu_main',
      nome: 'Menu Principal',
      ativo: true,
      prioridade: 10,
      evento: 'first_message',
      condicoes: { match_type: 'any', valores: [] },
      parar_fluxo: true,
      acoes: [
        {
          tipo: 'start_triage_menu',
          step_id: 'menu_principal',
          mensagem: 'Olá {{nome}}! Escolha:\n1 - Suporte\n2 - Comercial',
          mensagem_invalida: 'Opção inválida. Digite 1 ou 2.',
          max_tentativas: 2,
          fallback_departamento_id: 'atendimento',
          fallback_mensagem: 'Encaminhando para Atendimento Geral.',
          opcoes: [
            {
              chave: '1',
              apelidos: ['suporte', 'tecnico'],
              rotulo: 'Suporte',
              acao_opcao: 'next_step',
              proximo_step_id: 'sub_suporte',
              departamento_id: null,
              mensagem_confirmacao: '',
              anotacao: 'Triagem: Suporte',
            },
            {
              chave: '2',
              apelidos: ['comercial', 'vendas'],
              rotulo: 'Comercial',
              acao_opcao: 'route_department',
              proximo_step_id: null,
              departamento_id: 'dept_comercial',
              mensagem_confirmacao: 'Indo para {{departamento}}!',
              anotacao: 'Triagem: Comercial',
            },
          ],
        },
      ],
    },
    {
      id: 'rule_sub_suporte',
      nome: 'Submenu Suporte',
      ativo: true,
      prioridade: 20,
      evento: 'triage_step',
      condicoes: { match_type: 'any', valores: [] },
      parar_fluxo: true,
      acoes: [
        {
          tipo: 'start_triage_menu',
          step_id: 'sub_suporte',
          mensagem: 'Qual equipamento?\n1 - Notebook\n2 - Impressora\n0 - Voltar',
          mensagem_invalida: 'Digite 1, 2 ou 0.',
          max_tentativas: 2,
          fallback_departamento_id: 'dept_suporte',
          fallback_mensagem: 'Fallback Suporte.',
          opcoes: [
            {
              chave: '1',
              apelidos: ['notebook', 'pc'],
              rotulo: 'Notebook',
              acao_opcao: 'route_department',
              departamento_id: 'dept_suporte',
              mensagem_confirmacao: 'Encaminhado para {{departamento}}.',
              anotacao: 'Item: Notebook',
            },
            {
              chave: '2',
              apelidos: ['impressora', 'rede'],
              rotulo: 'Impressora',
              acao_opcao: 'route_department',
              departamento_id: 'dept_impressoras',
              mensagem_confirmacao: 'Encaminhado para {{departamento}}.',
              anotacao: 'Item: Impressora',
            },
          ],
        },
      ],
    },
    {
      id: 'rule_kw_financeiro',
      nome: 'Escape Financeiro',
      ativo: true,
      prioridade: 30,
      evento: 'message_received',
      condicoes: { match_type: 'contains', valores: ['boleto', 'pix'] },
      parar_fluxo: true,
      acoes: [
        { tipo: 'route_department', departamento_id: 'dept_financeiro' },
        { tipo: 'send_message', mensagem: 'Direcionando para {{departamento}}!' },
      ],
    },
  ];
}

test('fluxo multinível completo: menu_principal -> sub_suporte -> voltar (0) -> sub_suporte -> encaminha setor e grava anotação', async () => {
  const rules = createMultilevelRules();
  const departments = createDepartments();
  const settings = createBaseSettings();
  let conv = { id: 'conv_1', contact_id: 'c_1', departamento_id: 'atendimento', assigned_user_id: null, status: 'pendente', bot_paused: false, triage_state: null };
  let contact = { id: 'c_1', nome: 'Ana', telefone: '5511999990001', anotacoes: '' };

  // Turno 1: primeira mensagem abre menu_principal
  let r = await engine.processIncomingEvent(
    { isNewConversation: true, conversation: conv, contact, message: { direction: 'incoming', content: 'Oi' }, now: 1000 },
    { dryRun: true, rules, settings, departments }
  );
  assert.equal(r.outboundMessages.length, 1);
  assert.match(r.outboundMessages[0].text, /Olá Ana!/);
  assert.equal(r.resultingConversation.triage_state.active, true);
  assert.equal(r.resultingConversation.triage_state.step_id, 'menu_principal');
  conv = r.resultingConversation;

  // Turno 2: digita "1" -> abre sub_suporte e empilha step_history
  r = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: conv, contact, message: { direction: 'incoming', content: '1' }, now: 2000 },
    { dryRun: true, rules, settings, departments }
  );
  assert.match(r.outboundMessages[0].text, /Qual equipamento/);
  assert.equal(r.resultingConversation.triage_state.step_id, 'sub_suporte');
  assert.deepEqual(r.resultingConversation.triage_state.step_history, ['menu_principal']);
  assert.ok(r.addedNotes.includes('Triagem: Suporte'));
  conv = r.resultingConversation;

  // Turno 3: digita "0" -> volta para menu_principal
  r = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: conv, contact, message: { direction: 'incoming', content: '0' }, now: 3000 },
    { dryRun: true, rules, settings, departments }
  );
  assert.match(r.outboundMessages[0].text, /Escolha:/);
  assert.equal(r.resultingConversation.triage_state.step_id, 'menu_principal');
  assert.deepEqual(r.resultingConversation.triage_state.step_history, []);
  conv = r.resultingConversation;

  // Turno 4: digita "suporte" (apelido) -> entra novamente em sub_suporte
  r = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: conv, contact, message: { direction: 'incoming', content: 'Suporte' }, now: 4000 },
    { dryRun: true, rules, settings, departments }
  );
  assert.equal(r.resultingConversation.triage_state.step_id, 'sub_suporte');
  conv = r.resultingConversation;

  // Turno 5: digita "2" -> encaminha para dept_impressoras e limpa triage_state
  r = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: conv, contact, message: { direction: 'incoming', content: '2.' }, now: 5000 },
    { dryRun: true, rules, settings, departments }
  );
  assert.equal(r.resultingConversation.departamento_id, 'dept_impressoras');
  assert.equal(r.resultingConversation.triage_state, null);
  assert.match(r.outboundMessages[0].text, /Impressoras & Rede/);
  assert.ok(r.addedNotes.includes('Item: Impressora'));
});

test('proteção contra ciclo e proximo_step_id quebrado em submenu faz fallback seguro sem loop', async () => {
  const brokenRules = [
    {
      id: 'r_cycle',
      nome: 'Menu com link quebrado',
      ativo: true,
      prioridade: 10,
      evento: 'first_message',
      condicoes: { match_type: 'any', valores: [] },
      parar_fluxo: true,
      acoes: [
        {
          tipo: 'start_triage_menu',
          step_id: 'step_a',
          mensagem: 'Menu A',
          mensagem_invalida: 'Inválida',
          max_tentativas: 2,
          fallback_departamento_id: 'dept_suporte',
          fallback_mensagem: 'Indo para fallback seguro.',
          opcoes: [
            { chave: '1', acao_opcao: 'next_step', proximo_step_id: 'step_inexistente', rotulo: 'Quebrado' },
            { chave: '2', acao_opcao: 'next_step', proximo_step_id: 'step_a', rotulo: 'Ciclo' },
          ],
        },
      ],
    },
  ];
  const convStart = {
    id: 'conv_c',
    contact_id: 'c_1',
    departamento_id: 'atendimento',
    assigned_user_id: null,
    status: 'pendente',
    bot_paused: false,
    triage_state: {
      active: true,
      automation_id: 'r_cycle',
      step_id: 'step_a',
      step_history: [],
      attempts: 0,
      max_tentativas: 2,
      mensagem_invalida: 'Inválida',
      fallback_departamento_id: 'dept_suporte',
      fallback_mensagem: 'Indo para fallback seguro.',
      opcoes: brokenRules[0].acoes[0].opcoes,
    },
  };

  // Link inexistente -> fallback
  const rMissing = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: convStart, contact: { id: 'c_1', nome: '' }, message: { direction: 'incoming', content: '1' }, now: 1000 },
    { dryRun: true, rules: brokenRules, settings: createBaseSettings(), departments: createDepartments() }
  );
  assert.equal(rMissing.resultingConversation.departamento_id, 'dept_suporte');
  assert.equal(rMissing.resultingConversation.triage_state, null);

  // Auto-ciclo -> fallback
  const rCycle = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: convStart, contact: { id: 'c_1', nome: '' }, message: { direction: 'incoming', content: '2' }, now: 1000 },
    { dryRun: true, rules: brokenRules, settings: createBaseSettings(), departments: createDepartments() }
  );
  assert.equal(rCycle.resultingConversation.departamento_id, 'dept_suporte');
  assert.equal(rCycle.resultingConversation.triage_state, null);
});

test('escape inteligente por palavra-chave durante triagem e fallback por opção inválida / áudio sem texto', async () => {
  const rules = createMultilevelRules();
  const departments = createDepartments();
  const settings = createBaseSettings();
  const contact = { id: 'c_1', nome: '', telefone: '5511999990001' };

  // Primeira mensagem com mídia sem texto (content: '') ainda dispara first_message 'any' com fallback 'cliente'
  const rAudioFirst = await engine.processIncomingEvent(
    { isNewConversation: true, conversation: { id: 'conv_2', departamento_id: 'atendimento', status: 'pendente', assigned_user_id: null, bot_paused: false, triage_state: null }, contact, message: { direction: 'incoming', content: '', type: 'audio' }, now: 1000 },
    { dryRun: true, rules, settings, departments }
  );
  assert.match(rAudioFirst.outboundMessages[0].text, /Olá cliente!/);
  const convInMenu = rAudioFirst.resultingConversation;

  // Escape inteligente: cliente digita "quero meu boleto" durante o menu -> vai para Financeiro e limpa triagem
  const rEscape = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: convInMenu, contact, message: { direction: 'incoming', content: 'Quero meu boleto' }, now: 2000 },
    { dryRun: true, rules, settings, departments }
  );
  assert.equal(rEscape.resultingConversation.departamento_id, 'dept_financeiro');
  assert.equal(rEscape.resultingConversation.triage_state, null);

  // Opção inválida (mídia vazia '' -> tentativa 1, depois 'xyz' -> tentativa 2 = max -> fallback)
  const rInv1 = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: convInMenu, contact, message: { direction: 'incoming', content: '', type: 'sticker' }, now: 2500 },
    { dryRun: true, rules, settings, departments }
  );
  assert.equal(rInv1.resultingConversation.triage_state.attempts, 1);
  assert.match(rInv1.outboundMessages[0].text, /Opção inválida/);

  const rInv2 = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: rInv1.resultingConversation, contact, message: { direction: 'incoming', content: 'xyz' }, now: 3000 },
    { dryRun: true, rules, settings, departments }
  );
  assert.equal(rInv2.resultingConversation.triage_state, null);
  assert.equal(rInv2.resultingConversation.departamento_id, 'atendimento');
  assert.match(rInv2.outboundMessages[0].text, /Atendimento Geral/);
});

test('fora do horário com cooldown respeita parar_fluxo: false (padrão avisa e tria) vs true (bloqueia) e fuso inválido', async () => {
  const departments = createDepartments();
  // Domingo 2026-12-27 15:00 UTC = 12:00 BRT (domingo ativo=false -> fora do horário!)
  const sundayNoonBrt = Date.parse('2026-12-27T15:00:00Z');
  const settings = createBaseSettings({
    fuso_horario: 'America/Sao_Paulo',
    cooldown_fora_horario_min: 60,
    horario_atendimento: {
      ...createBaseSettings().horario_atendimento,
      habilitado: true,
    },
  });

  // 1) Padrão escolhido: parar_fluxo: false -> envia aviso fora do horário E já inicia menu!
  const rulesAllowTriage = [
    {
      id: 'r_ooh',
      nome: 'Fora do Horário',
      ativo: true,
      prioridade: 5,
      evento: 'out_of_hours',
      condicoes: { match_type: 'any', valores: [] },
      parar_fluxo: false,
      acoes: [{ tipo: 'send_message', mensagem: 'Estamos fora do horário ({{horario_atendimento}}), mas escolha seu setor:' }],
    },
    ...createMultilevelRules(),
  ];

  const conv0 = { id: 'conv_ooh', departamento_id: 'atendimento', status: 'pendente', assigned_user_id: null, bot_paused: false, triage_state: null, last_out_of_hours_at: null };
  const r1 = await engine.processIncomingEvent(
    { isNewConversation: true, conversation: conv0, contact: { id: 'c_1', nome: 'Lucas' }, message: { direction: 'incoming', content: 'Oi' }, now: sundayNoonBrt },
    { dryRun: true, rules: rulesAllowTriage, settings, departments }
  );
  assert.equal(r1.outboundMessages.length, 2, 'Deve enviar aviso fora do horário + menu de triagem');
  assert.match(r1.outboundMessages[0].text, /fora do horário/i);
  assert.match(r1.outboundMessages[1].text, /Olá Lucas!/);
  assert.equal(r1.resultingConversation.last_out_of_hours_at, sundayNoonBrt);

  // 2ª mensagem 5 min depois (em cooldown): NÃO repete aviso fora do horário, mas processa escolha "2" no menu!
  const r2 = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: r1.resultingConversation, contact: { id: 'c_1', nome: 'Lucas' }, message: { direction: 'incoming', content: '2' }, now: sundayNoonBrt + 5 * 60_000 },
    { dryRun: true, rules: rulesAllowTriage, settings, departments }
  );
  assert.equal(r2.outboundMessages.length, 1);
  assert.equal(r2.resultingConversation.departamento_id, 'dept_comercial');

  // 2) Modo bloqueio: parar_fluxo: true -> 2ª mensagem em cooldown ainda bloqueia passos 2-4!
  const rulesBlock = [{ ...rulesAllowTriage[0], parar_fluxo: true }, ...createMultilevelRules()];
  const b1 = await engine.processIncomingEvent(
    { isNewConversation: true, conversation: conv0, contact: { id: 'c_1', nome: 'Lucas' }, message: { direction: 'incoming', content: 'Oi' }, now: sundayNoonBrt },
    { dryRun: true, rules: rulesBlock, settings, departments }
  );
  assert.equal(b1.outboundMessages.length, 1);
  assert.equal(b1.resultingConversation.triage_state, null);

  const b2 = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: b1.resultingConversation, contact: { id: 'c_1', nome: 'Lucas' }, message: { direction: 'incoming', content: 'boleto' }, now: sundayNoonBrt + 5 * 60_000 },
    { dryRun: true, rules: rulesBlock, settings, departments }
  );
  assert.equal(b2.outboundMessages.length, 0, 'Em cooldown com parar_fluxo:true não reenvia spam nem dispara regras seguintes');

  // 3) Fuso inválido não lança erro
  assert.equal(typeof engine.isWithinBusinessHours({ ...settings, fuso_horario: 'Invalid/Timezone' }, sundayNoonBrt), 'boolean');
});

test('elegibilidade anti-loop, validação de regex insegura e buildDefaultTriageRules', async () => {
  const rules = createMultilevelRules();
  const settings = createBaseSettings();
  const departments = createDepartments();

  // Conversa atribuída ou pausada ou mensagem outgoing -> nunca dispara
  for (const convCase of [
    { id: 'c', assigned_user_id: 'u_1', status: 'em_atendimento', bot_paused: false },
    { id: 'c', assigned_user_id: null, status: 'pendente', bot_paused: true },
  ]) {
    const res = await engine.processIncomingEvent(
      { isNewConversation: true, conversation: convCase, contact: { id: 'c1' }, message: { direction: 'incoming', content: 'oi' }, now: 1000 },
      { dryRun: true, rules, settings, departments }
    );
    assert.equal(res.outboundMessages.length, 0);
    assert.equal(res.matchedRules.length, 0);
  }

  const outRes = await engine.processIncomingEvent(
    { isNewConversation: true, conversation: { id: 'c', assigned_user_id: null, status: 'pendente', bot_paused: false }, contact: { id: 'c1' }, message: { direction: 'outgoing', content: 'oi' }, now: 1000 },
    { dryRun: true, rules, settings, departments }
  );
  assert.equal(outRes.outboundMessages.length, 0);

  // Validação de regex inválida e muito longa
  const badRegex = engine.validateAutomationPayload({
    nome: 'Regra Regex Inválida',
    evento: 'message_received',
    condicoes: { match_type: 'regex', valores: ['[unclosed'] },
    acoes: [{ tipo: 'send_message', mensagem: 'ok' }],
  });
  assert.equal(badRegex.ok, false);

  const longRegex = engine.validateAutomationPayload({
    nome: 'Regra Regex Longa',
    evento: 'message_received',
    condicoes: { match_type: 'regex', valores: ['a'.repeat(205)] },
    acoes: [{ tipo: 'send_message', mensagem: 'ok' }],
  });
  assert.equal(longRegex.ok, false);

  // buildDefaultTriageRules gera Menu Principal + Aviso Fora do Horário com parar_fluxo: false
  const generated = engine.buildDefaultTriageRules(departments);
  assert.equal(generated.length, 2);
  const oohRule = generated.find((x) => x.evento === 'out_of_hours');
  const menuRule = generated.find((x) => x.evento === 'first_message');
  assert.ok(oohRule && oohRule.parar_fluxo === false);
  assert.ok(menuRule && menuRule.acoes[0].tipo === 'start_triage_menu');
  assert.equal(menuRule.acoes[0].opcoes.length, departments.length);
});

test('regex com vírgula, frase "2 via de boleto" sem falso menu, alias curto com fronteira de palavra e depto excluído', async () => {
  const departments = [
    { id: 'atendimento', nome: 'Atendimento' },
    { id: 'comercial', nome: 'Comercial' },
    { id: 'financeiro', nome: 'Financeiro' },
    { id: 'suporte', nome: 'Suporte PC' },
  ];
  const settings = {
    habilitado: true,
    pausar_quando_atribuida: true,
    fuso_horario: 'America/Sao_Paulo',
    cooldown_fora_horario_min: 60,
    horario_atendimento: { habilitado: false },
  };

  // 1. Regex com quantificador {4,8} passado como string não pode ser quebrado por vírgula
  const regexOk = engine.validateAutomationPayload({
    nome: 'Protocolo',
    evento: 'message_received',
    condicoes: { match_type: 'regex', valores: '\\b\\d{4,8}\\b' },
    acoes: [{ tipo: 'send_message', mensagem: 'Protocolo recebido' }],
  });
  assert.equal(regexOk.ok, true);
  assert.deepEqual(regexOk.normalized.condicoes.valores, ['\\b\\d{4,8}\\b']);

  // 2. "2 via de boleto" durante triagem ativa NÃO pode bater na opção 2 (Comercial); deve escapar para Financeiro!
  const rules = [
    {
      id: 'r_menu',
      nome: 'Menu',
      ativo: true,
      prioridade: 10,
      evento: 'first_message',
      parar_fluxo: true,
      condicoes: { match_type: 'any', valores: [] },
      acoes: [{
        tipo: 'start_triage_menu',
        step_id: 'menu_principal',
        mensagem: '1 - Suporte\n2 - Comercial',
        mensagem_invalida: 'Inválida',
        max_tentativas: 3,
        fallback_departamento_id: 'atendimento',
        opcoes: [
          { chave: '1', apelidos: ['pc', 'ti'], rotulo: 'Suporte PC', acao_opcao: 'route_department', departamento_id: 'suporte' },
          { chave: '2', apelidos: ['vendas'], rotulo: 'Comercial', acao_opcao: 'route_department', departamento_id: 'comercial' },
          { chave: '3', apelidos: ['antigo'], rotulo: 'Setor Excluído', acao_opcao: 'route_department', departamento_id: 'dept_apagado' },
        ],
      }],
    },
    {
      id: 'r_boleto',
      nome: 'Escape Boleto',
      ativo: true,
      prioridade: 20,
      evento: 'message_received',
      parar_fluxo: true,
      condicoes: { match_type: 'contains', valores: ['boleto', 'pix'] },
      acoes: [{ tipo: 'route_department', departamento_id: 'financeiro' }],
    },
  ];

  const t1 = await engine.processIncomingEvent(
    { isNewConversation: true, conversation: { id: 'c1', departamento_id: 'atendimento', status: 'pendente', bot_paused: false, triage_state: null }, contact: { id: 'ct1', nome: 'Ana' }, message: { direction: 'incoming', content: 'Oi' }, now: 1000 },
    { dryRun: true, rules, settings, departments }
  );

  const tBoleto = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: t1.resultingConversation, contact: { id: 'ct1', nome: 'Ana' }, message: { direction: 'incoming', content: '2 via de boleto' }, now: 2000 },
    { dryRun: true, rules, settings, departments }
  );
  assert.equal(tBoleto.resultingConversation.departamento_id, 'financeiro', '"2 via de boleto" deve ir para Financeiro e não para opção 2');

  // 3. "falar com a recepcao" contém "pc" como substring mas NÃO como palavra — não pode rotear para suporte!
  const tRecepcao = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: t1.resultingConversation, contact: { id: 'ct1', nome: 'Ana' }, message: { direction: 'incoming', content: 'quero falar com a recepcao' }, now: 2500 },
    { dryRun: true, rules, settings, departments }
  );
  assert.equal(tRecepcao.resultingConversation.departamento_id, 'atendimento');
  assert.equal(tRecepcao.resultingConversation.triage_state.attempts, 1);

  // Mas "preciso de ajuda no pc" bate na palavra "pc"
  const tPc = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: t1.resultingConversation, contact: { id: 'ct1', nome: 'Ana' }, message: { direction: 'incoming', content: 'preciso de ajuda no pc' }, now: 2600 },
    { dryRun: true, rules, settings, departments }
  );
  assert.equal(tPc.resultingConversation.departamento_id, 'suporte');

  // 4. Opção apontando para departamento excluído faz fallback seguro para departamento padrão
  const tDeleted = await engine.processIncomingEvent(
    { isNewConversation: false, conversation: t1.resultingConversation, contact: { id: 'ct1', nome: 'Ana' }, message: { direction: 'incoming', content: '3' }, now: 3000 },
    { dryRun: true, rules, settings, departments }
  );
  assert.equal(tDeleted.resultingConversation.departamento_id, 'atendimento');
});

test('delay_segundos por ação: valida intervalo 0..300, executa regra imediatamente, agenda envio em ordem e cancela se bot pausado', async () => {
  // 1. Validação aceita 0..300 e rejeita negativo ou > 300
  const okVal = engine.validateAutomationPayload({
    nome: 'Menu com Delay',
    evento: 'first_message',
    acoes: [{
      tipo: 'start_triage_menu',
      step_id: 'menu_delay',
      mensagem: 'Olá!',
      delay_segundos: 4,
      opcoes: [{
        chave: '1',
        rotulo: 'Suporte',
        acao_opcao: 'route_department',
        departamento_id: 'suporte',
        mensagem_confirmacao: 'Encaminhando...',
        delay_segundos: 2,
      }],
    }],
  });
  assert.equal(okVal.ok, true);
  assert.equal(okVal.normalized.acoes[0].delay_segundos, 4);
  assert.equal(okVal.normalized.acoes[0].opcoes[0].delay_segundos, 2);

  const badNeg = engine.validateAutomationPayload({
    nome: 'Negativo',
    evento: 'message_received',
    acoes: [{ tipo: 'send_message', mensagem: 'Oi', delay_segundos: -1 }],
  });
  assert.equal(badNeg.ok, false);

  const badHigh = engine.validateAutomationPayload({
    nome: 'Muito Alto',
    evento: 'message_received',
    acoes: [{ tipo: 'send_message', mensagem: 'Oi', delay_segundos: 301 }],
  });
  assert.equal(badHigh.ok, false);

  // 2. Execução imediata de estado + agendamento não-bloqueante do envio + cancelamento se bot_paused virar true
  const departments = [
    { id: 'atendimento', nome: 'Atendimento' },
    { id: 'suporte', nome: 'Suporte' },
  ];
  const settings = {
    habilitado: true,
    pausar_quando_atribuida: true,
    fuso_horario: 'America/Sao_Paulo',
    cooldown_fora_horario_min: 60,
    horario_atendimento: { habilitado: false },
  };
  const convStore = new Map([
    ['conv_d1', { id: 'conv_d1', contact_id: 'ct_d1', departamento_id: 'atendimento', assigned_user_id: null, status: 'pendente', bot_paused: false, triage_state: null }],
  ]);
  const sentToWa = [];
  const scheduled = [];

  const mockDb = {
    departments: { async list() { return departments; }, async getDefaultId() { return 'atendimento'; } },
    automationSettings: { async get() { return settings; } },
    automationLogs: { async create(e) { return e; } },
    conversations: {
      async getById(id) { return convStore.get(String(id)) || null; },
      async update(id, patch) {
        const next = { ...convStore.get(String(id)), ...patch };
        convStore.set(String(id), next);
        return next;
      },
    },
    messages: {
      async create(m) { return { id: `m_${sentToWa.length + 1}`, ...m }; },
      async update(id, patch) { return { id, ...patch }; },
    },
    contacts: {
      async update(id, patch) { return { id, ...patch }; },
    },
  };
  const mockWa = {
    isConnected: () => true,
    async sendMessage(jid, text) {
      sentToWa.push({ jid, text });
      return { key: { id: `wa_${sentToWa.length}` } };
    },
  };

  const rules = [
    {
      id: 'r_menu_d',
      nome: 'Menu Delay',
      ativo: true,
      prioridade: 10,
      evento: 'first_message',
      parar_fluxo: true,
      condicoes: { match_type: 'any', valores: [] },
      acoes: [{
        tipo: 'start_triage_menu',
        step_id: 'menu_d',
        mensagem: 'Bem-vindo! 1 - Submenu',
        delay_segundos: 5,
        opcoes: [{
          chave: '1',
          rotulo: 'Submenu',
          acao_opcao: 'next_step',
          proximo_step_id: 'sub_d',
          mensagem_confirmacao: 'Abrindo submenu...',
          delay_segundos: 2,
        }],
      }],
    },
    {
      id: 'r_sub_d',
      nome: 'Submenu Delay',
      ativo: true,
      prioridade: 20,
      evento: 'triage_step',
      parar_fluxo: true,
      condicoes: { match_type: 'any', valores: [] },
      acoes: [{
        tipo: 'start_triage_menu',
        step_id: 'sub_d',
        mensagem: 'Escolha: 1 - Suporte',
        delay_segundos: 3,
        opcoes: [{
          chave: '1',
          rotulo: 'Suporte',
          acao_opcao: 'route_department',
          departamento_id: 'suporte',
          mensagem_confirmacao: 'Indo para Suporte!',
          delay_segundos: 4,
        }],
      }],
    },
  ];

  // Turno 1: triagem já fica ativa no banco imediatamente, mas mensagem só vai ao WA quando o timer de 5000ms dispara
  const r1 = await engine.processIncomingEvent(
    {
      isNewConversation: true,
      conversation: convStore.get('conv_d1'),
      contact: { id: 'ct_d1', wa_id: '5511999998888', telefone: '5511999998888', nome: 'Carlos' },
      message: { direction: 'incoming', content: 'Oi' },
      now: 1000,
    },
    {
      db: mockDb,
      wa: mockWa,
      rules,
      settings,
      departments,
      scheduleSend: (fn, ms) => { scheduled.push({ fn, ms }); },
    }
  );
  assert.equal(r1.executed, true);
  assert.equal(convStore.get('conv_d1').triage_state.step_id, 'menu_d', 'Estado de triagem deve ser gravado imediatamente sem esperar o delay');
  assert.equal(sentToWa.length, 0, 'Mensagem não deve ser enviada antes do delay');
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 5000);
  assert.equal(r1.outboundMessages[0].delay_segundos, 5);

  // Dispara timer -> envia ao WA
  await scheduled[0].fn();
  assert.equal(sentToWa.length, 1);
  assert.match(sentToWa[0].text, /Bem-vindo/);

  // Turno 2: opção com confirmação (2s) + submenu (3s) -> agendados cumulativamente em 2000ms e 5000ms
  scheduled.length = 0;
  const r2 = await engine.processIncomingEvent(
    {
      isNewConversation: false,
      conversation: convStore.get('conv_d1'),
      contact: { id: 'ct_d1', wa_id: '5511999998888', telefone: '5511999998888', nome: 'Carlos' },
      message: { direction: 'incoming', content: '1' },
      now: 2000,
    },
    {
      db: mockDb,
      wa: mockWa,
      rules,
      settings,
      departments,
      scheduleSend: (fn, ms) => { scheduled.push({ fn, ms }); },
    }
  );
  assert.equal(r2.executed, true);
  assert.equal(convStore.get('conv_d1').triage_state.step_id, 'sub_d', 'Submenu já ativo imediatamente');
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[0].ms, 2000);
  assert.equal(scheduled[1].ms, 5000);

  // Se um atendente pausar o bot antes dos timers dispararem, o envio agendado é cancelado
  await mockDb.conversations.update('conv_d1', { bot_paused: true });
  const beforePausedCount = sentToWa.length;
  await scheduled[0].fn();
  await scheduled[1].fn();
  assert.equal(sentToWa.length, beforePausedCount, 'Envio pendente deve ser cancelado se bot_paused for true');

  // Dry-run nunca chama scheduleSend e inclui delay_segundos em outboundMessages
  scheduled.length = 0;
  const sim = await engine.processIncomingEvent(
    {
      isNewConversation: true,
      conversation: { id: 'sim_1', departamento_id: 'atendimento', status: 'pendente', bot_paused: false },
      contact: { id: 'ct_sim', nome: 'Teste' },
      message: { direction: 'incoming', content: 'Oi' },
      now: 3000,
    },
    {
      dryRun: true,
      rules,
      settings,
      departments,
      scheduleSend: (fn, ms) => { scheduled.push({ fn, ms }); },
    }
  );
  assert.equal(scheduled.length, 0);
  assert.equal(sim.outboundMessages[0].delay_segundos, 5);
});
