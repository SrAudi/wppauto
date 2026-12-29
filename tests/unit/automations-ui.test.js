'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const JS_DIR = path.resolve(__dirname, '../../public/js');

function createFakeEl(tag = 'div', initial = {}) {
  const classes = new Set(initial.classes || []);
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id: initial.id || '',
    value: initial.value ?? '',
    checked: Boolean(initial.checked),
    disabled: false,
    scrollTop: 0,
    scrollHeight: 0,
    style: {},
    children: [],
    className: '',
    dataset: {},
    classList: {
      add: (...n) => n.forEach((x) => classes.add(x)),
      remove: (...n) => n.forEach((x) => classes.delete(x)),
      contains: (x) => classes.has(x),
      toggle: (x, force) => {
        if (force === undefined) {
          if (classes.has(x)) { classes.delete(x); return false; }
          classes.add(x); return true;
        }
        if (force) classes.add(x); else classes.delete(x);
        return Boolean(force);
      },
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        el.dataset[camel] = String(v);
      }
    },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    appendChild(child) { el.children.push(child); return child; },
    addEventListener(t, fn) {
      if (!listeners.has(t)) listeners.set(t, []);
      listeners.get(t).push(fn);
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };
  Object.defineProperty(el, 'innerHTML', {
    get() {
      if (el._textValue !== undefined && !el._innerHTML) {
        return String(el._textValue).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      }
      return el._innerHTML || '';
    },
    set(val) {
      el._innerHTML = String(val);
      el._textValue = undefined;
      el.children = [];
    },
  });
  Object.defineProperty(el, 'textContent', {
    get() { return el._textValue !== undefined ? el._textValue : ''; },
    set(val) { el._textValue = val == null ? '' : String(val); el._innerHTML = ''; },
  });
  return el;
}

function createSandbox(elements = {}, extra = {}) {
  const map = { ...elements };
  const getEl = (id) => {
    if (!map[id]) map[id] = createFakeEl('div', { id });
    return map[id];
  };
  const document = {
    getElementById: (id) => getEl(id),
    createElement: (tag) => createFakeEl(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const windowObj = { document, ...extra };
  const sandbox = {
    window: windowObj,
    document,
    console: { log() {}, warn() {}, error() {} },
    alert: () => {},
    confirm: () => true,
    URLSearchParams,
    encodeURIComponent,
    Date,
    Promise,
    Set,
    Map,
    ...extra,
  };
  vm.createContext(sandbox);
  return { sandbox, windowObj, getEl };
}

function loadScript(sandbox, filename) {
  const code = fs.readFileSync(path.join(JS_DIR, filename), 'utf8');
  vm.runInContext(code, sandbox, { filename });
}

test('conversations.js: filtroDepartamento, badges de setor/triagem, excluirIdx apenas para admin', async () => {
  const apiCalls = [];
  const listaConversas = createFakeEl('div', { id: 'listaConversas' });
  const filtroDepartamento = createFakeEl('select', { id: 'filtroDepartamento', value: 'suporte' });
  const { sandbox, windowObj } = createSandbox({
    listaConversas,
    buscaConversa: createFakeEl('input', { id: 'buscaConversa', value: '' }),
    filtroStatus: createFakeEl('select', { id: 'filtroStatus', value: '' }),
    filtroDepartamento,
  });

  windowObj.app = { usuario: { id: 'u_admin', cargo_nivel: 3, departamento_id: 'atendimento' }, mostrarSecao() {} };
  windowObj.api = async (url, opts = {}) => {
    apiCalls.push({ url, opts });
    if (url === '/api/departments') {
      return { departments: [{ id: 'suporte', nome: 'Suporte Técnico' }, { id: 'financeiro', nome: 'Financeiro' }] };
    }
    if (url.startsWith('/api/conversations?')) {
      return {
        conversations: [
          {
            id: 'conv_A/1',
            contato_nome: 'João',
            status: 'pendente',
            departamento_id: 'suporte',
            departamento_nome: 'Suporte Técnico',
            triage_state: { active: true, step_id: 'menu_principal' },
          },
        ],
      };
    }
    return { error: null };
  };

  loadScript(sandbox, 'conversations.js');
  await windowObj.conversations.carregar();

  assert.ok(apiCalls.some((c) => c.url.includes('departamento=suporte')), 'Deve enviar filtro departamento na query');
  assert.match(listaConversas.innerHTML, /Suporte Técnico/);
  assert.match(listaConversas.innerHTML, /Triagem/);
  assert.match(listaConversas.innerHTML, /conversations\.excluirIdx\(0\)/);
  assert.doesNotMatch(listaConversas.innerHTML, /conv_A\/1/);

  await windowObj.conversations.excluirIdx(0);
  assert.ok(
    apiCalls.some((c) => c.url === '/api/conversations/conv_A%2F1' && c.opts.method === 'DELETE'),
    'excluirIdx deve chamar DELETE com encodeURIComponent'
  );

  // Atendente (cargo_nivel 1) não deve ver botão excluirIdx
  windowObj.app.usuario = { id: 'u_atend', cargo_nivel: 1, departamento_id: 'suporte' };
  await windowObj.conversations.carregar();
  assert.doesNotMatch(listaConversas.innerHTML, /conversations\.excluirIdx/);
});

test('chat.js: rótulo Automação, trocarDepartamento, toggleBot, excluir e eventos conversation:updated/deleted', async () => {
  const apiCalls = [];
  const navCalls = [];
  const leftRooms = [];
  const listaMensagens = createFakeEl('div', { id: 'listaMensagens' });
  const chatSelectDepto = createFakeEl('select', { id: 'chatSelectDepto' });
  const btnToggleBot = createFakeEl('button', { id: 'btnToggleBot' });
  const btnExcluirConv = createFakeEl('button', { id: 'btnExcluirConv' });

  const { sandbox, windowObj } = createSandbox({
    listaMensagens,
    chatSelectDepto,
    btnToggleBot,
    btnExcluirConv,
    chatCabecalhoNome: createFakeEl('div', { id: 'chatCabecalhoNome' }),
    'secao-chat': createFakeEl('section', { id: 'secao-chat', classes: ['hidden'] }),
    chatStatusConv: createFakeEl('span', { id: 'chatStatusConv' }),
    btnAssumirConv: createFakeEl('button', { id: 'btnAssumirConv' }),
    btnEncerrarConv: createFakeEl('button', { id: 'btnEncerrarConv' }),
    btnReabrirConv: createFakeEl('button', { id: 'btnReabrirConv' }),
    painelRapido: createFakeEl('div', { id: 'painelRapido' }),
  });

  windowObj.app = {
    usuario: { id: 'u_admin', cargo_nivel: 3, departamento_id: 'atendimento' },
    secaoAtual: 'chat',
    mostrarSecao(sec) { navCalls.push(sec); },
  };
  windowObj.socketIO = {
    joinConversation() {},
    leaveConversation(id) { leftRooms.push(id); },
  };
  windowObj.api = async (url, opts = {}) => {
    apiCalls.push({ url, opts });
    if (url.startsWith('/api/messages?')) {
      return {
        messages: [
          {
            id: 'm_auto_1',
            direction: 'outgoing',
            content: 'Escolha uma opção',
            is_automation: true,
            status: 'entregue',
            criado_em: Date.now(),
          },
        ],
      };
    }
    if (url === '/api/departments') {
      return { departments: [{ id: 'suporte', nome: 'Suporte' }, { id: 'financeiro', nome: 'Financeiro' }] };
    }
    if (url === '/api/quick-replies') return { quickReplies: [] };
    if (url.endsWith('/department')) {
      return { conversation: { id: 'conv_X/9', departamento_id: 'financeiro', assigned_user_id: null, status: 'pendente', bot_paused: true, triage_state: null } };
    }
    if (url.endsWith('/bot')) {
      return { conversation: { id: 'conv_X/9', departamento_id: 'financeiro', assigned_user_id: null, status: 'pendente', bot_paused: Boolean(opts.body && opts.body.paused) } };
    }
    return { error: null };
  };

  loadScript(sandbox, 'chat.js');

  await windowObj.chat.abrir({
    id: 'conv_X/9',
    contato_nome: 'Maria',
    departamento_id: 'suporte',
    assigned_user_id: null,
    status: 'pendente',
    bot_paused: false,
  });

  assert.equal(listaMensagens.children.length, 1);
  assert.match(listaMensagens.children[0].innerHTML, /Automação/);
  assert.equal(btnExcluirConv.classList.contains('hidden'), false, 'Admin vê botão apagar conversa');

  // Trocar departamento
  await windowObj.chat.trocarDepartamento('financeiro');
  assert.ok(apiCalls.some((c) => c.url === '/api/conversations/conv_X%2F9/department' && c.opts.body.departamento_id === 'financeiro'));

  // Toggle bot (estava paused: true após trocarDepartamento -> pede paused: false)
  await windowObj.chat.toggleBot();
  assert.ok(apiCalls.some((c) => c.url === '/api/conversations/conv_X%2F9/bot' && c.opts.body.paused === false));
  assert.equal(windowObj.chat.conversaAtual.bot_paused, false);

  // Envio manual de texto atualiza bot_paused=true e sincroniza botão na UI imediatamente
  const inputMsg = createFakeEl('input', { id: 'inputMsg', value: 'Olá Maria!' });
  sandbox.document.getElementById = ((orig) => (id) => (id === 'inputMsg' ? inputMsg : orig(id)))(sandbox.document.getElementById);
  await windowObj.chat.enviarTexto();
  assert.equal(windowObj.chat.conversaAtual.bot_paused, true);
  assert.equal(btnToggleBot.textContent, 'Retomar bot');

  // Atualização em tempo real
  windowObj.chat.handleConversaAtualizada({
    conversationId: 'conv_X/9',
    departamento_id: 'suporte',
    bot_paused: true,
    status: 'pendente',
  });
  assert.equal(windowObj.chat.conversaAtual.departamento_id, 'suporte');
  assert.equal(windowObj.chat.conversaAtual.bot_paused, true);

  // Excluir via botão no chat
  await windowObj.chat.excluir();
  assert.ok(apiCalls.some((c) => c.url === '/api/conversations/conv_X%2F9' && c.opts.method === 'DELETE'));
  assert.ok(navCalls.includes('caixa'));
  assert.ok(leftRooms.includes('conv_X/9'));

  // Reabre e recebe evento conversation:deleted de outro admin
  navCalls.length = 0;
  await windowObj.chat.abrir({ id: 'conv_Y/2', contato_nome: 'Ana', status: 'pendente' });
  windowObj.chat.handleConversaExcluida({ conversationId: 'conv_Y/2' });
  assert.ok(navCalls.includes('caixa'));
  assert.equal(windowObj.chat.conversaId, null);
});

test('automations.js: carrega regras/deptos, renderiza handlers por índice, salva menu multinível, gera triagem e executa simulador', async () => {
  const apiCalls = [];
  const listaAutomacoes = createFakeEl('div', { id: 'listaAutomacoes' });
  const modalAutomacao = createFakeEl('div', { id: 'modalAutomacao', classes: ['hidden'] });
  const modalSimulador = createFakeEl('div', { id: 'modalSimulador', classes: ['hidden'] });
  const simMensagens = createFakeEl('div', { id: 'simMensagens' });
  const simEstado = createFakeEl('div', { id: 'simEstado' });
  const simInput = createFakeEl('input', { id: 'simInput', value: 'Oi' });
  const simForaHorario = createFakeEl('input', { id: 'simForaHorario', checked: false });
  const autoNome = createFakeEl('input', { id: 'autoNome', value: '' });
  const autoDesc = createFakeEl('input', { id: 'autoDesc', value: '' });
  const autoEvento = createFakeEl('select', { id: 'autoEvento', value: 'first_message' });
  const autoPrioridade = createFakeEl('input', { id: 'autoPrioridade', value: '10' });
  const autoAtivo = createFakeEl('input', { id: 'autoAtivo', checked: true });
  const autoPararFluxo = createFakeEl('input', { id: 'autoPararFluxo', checked: true });
  const autoMatchType = createFakeEl('select', { id: 'autoMatchType', value: 'any' });
  const autoValores = createFakeEl('input', { id: 'autoValores', value: '' });
  const autoCondDepto = createFakeEl('select', { id: 'autoCondDepto', value: '' });
  const autoCondStepId = createFakeEl('input', { id: 'autoCondStepId', value: '' });
  const autoAcaoTipo = createFakeEl('select', { id: 'autoAcaoTipo', value: 'start_triage_menu' });
  const autoMenuStepId = createFakeEl('input', { id: 'autoMenuStepId', value: 'menu_principal' });
  const autoMenuMensagem = createFakeEl('textarea', { id: 'autoMenuMensagem', value: '1 - Suporte\n2 - Financeiro' });
  const autoMenuInvalida = createFakeEl('input', { id: 'autoMenuInvalida', value: 'Opção inválida' });
  const autoMenuMaxTent = createFakeEl('input', { id: 'autoMenuMaxTent', value: '3' });
  const autoMenuFallbackDepto = createFakeEl('select', { id: 'autoMenuFallbackDepto', value: 'atendimento' });
  const autoMenuFallbackMsg = createFakeEl('input', { id: 'autoMenuFallbackMsg', value: 'Encaminhando...' });

  const { sandbox, windowObj } = createSandbox({
    listaAutomacoes,
    modalAutomacao,
    modalSimulador,
    simMensagens,
    simEstado,
    simInput,
    simForaHorario,
    autoNome,
    autoDesc,
    autoEvento,
    autoPrioridade,
    autoAtivo,
    autoPararFluxo,
    autoMatchType,
    autoValores,
    autoCondDepto,
    autoCondStepId,
    autoAcaoTipo,
    autoMenuStepId,
    autoMenuMensagem,
    autoMenuInvalida,
    autoMenuMaxTent,
    autoMenuFallbackDepto,
    autoMenuFallbackMsg,
  });

  const existingRule = {
    id: 'auto_ID/1',
    nome: 'Submenu Suporte',
    descricao: 'Nível 2',
    ativo: true,
    prioridade: 20,
    evento: 'triage_step',
    parar_fluxo: true,
    condicoes: { match_type: 'any', valores: [] },
    acoes: [{
      tipo: 'start_triage_menu',
      step_id: 'sub_suporte',
      mensagem: '1 - PC\n0 - Voltar',
      opcoes: [{ chave: '1', rotulo: 'PC', acao_opcao: 'route_department', departamento_id: 'suporte' }],
    }],
  };

  windowObj.api = async (url, opts = {}) => {
    apiCalls.push({ url, opts });
    if (url === '/api/automations' && !opts.method) return { automations: [existingRule] };
    if (url === '/api/departments') {
      return { departments: [{ id: 'atendimento', nome: 'Atendimento' }, { id: 'suporte', nome: 'Suporte' }, { id: 'financeiro', nome: 'Financeiro' }] };
    }
    if (url === '/api/automations/settings' && !opts.method) {
      return {
        settings: {
          habilitado: true,
          pausar_quando_atribuida: true,
          fuso_horario: 'America/Sao_Paulo',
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
        },
      };
    }
    if (url.startsWith('/api/automations/logs')) return { logs: [] };
    if (url === '/api/automations/simulate') {
      return {
        result: {
          executed: true,
          matchedRules: [{ id: 'auto_1', nome: 'Menu Principal', evento: 'first_message' }],
          outboundMessages: [{ text: 'Olá! Escolha 1 ou 2' }],
          resultingConversation: { id: 'sim_conv', departamento_id: 'atendimento', triage_state: { active: true, step_id: 'menu_principal', step_history: [] } },
          departamento_nome: 'Atendimento',
        },
      };
    }
    return { error: null, automation: { id: 'auto_new' }, created: [existingRule], automations: [existingRule] };
  };

  loadScript(sandbox, 'automations.js');
  await windowObj.automacoes.carregar();

  assert.match(listaAutomacoes.innerHTML, /automacoes\.editarIdx\(0\)/);
  assert.match(listaAutomacoes.innerHTML, /automacoes\.excluirIdx\(0\)/);
  assert.match(listaAutomacoes.innerHTML, /automacoes\.toggleAtivoIdx\(0\)/);
  assert.doesNotMatch(listaAutomacoes.innerHTML, /auto_ID\/1/);

  // Toggle ativo usa encodeURIComponent
  await windowObj.automacoes.toggleAtivoIdx(0);
  assert.ok(apiCalls.some((c) => c.url === '/api/automations/auto_ID%2F1' && c.opts.method === 'PUT' && c.opts.body.ativo === false));

  // Criar regra multinível apontando para proximo_step_id: 'sub_suporte'
  windowObj.automacoes.abrirModal();
  autoNome.value = 'Menu Principal';
  autoEvento.value = 'first_message';
  autoAcaoTipo.value = 'start_triage_menu';
  autoMenuStepId.value = 'menu_principal';
  autoMenuMensagem.value = '1 - Suporte\n2 - Financeiro';
  windowObj.automacoes._opcoesForm = [
    { chave: '1', rotulo: 'Suporte', acao_opcao: 'next_step', proximo_step_id: 'sub_suporte', departamento_id: null, apelidos: 'suporte', mensagem_confirmacao: '', anotacao: '' },
    { chave: '2', rotulo: 'Financeiro', acao_opcao: 'route_department', departamento_id: 'financeiro', proximo_step_id: null, apelidos: 'boleto', mensagem_confirmacao: 'Indo ao financeiro', anotacao: '' },
  ];
  await windowObj.automacoes.salvar();
  const postCreate = apiCalls.find((c) => c.url === '/api/automations' && c.opts.method === 'POST');
  assert.ok(postCreate, 'Deve enviar POST /api/automations');
  assert.equal(postCreate.opts.body.evento, 'first_message');
  assert.equal(postCreate.opts.body.acoes[0].opcoes[0].acao_opcao, 'next_step');
  assert.equal(postCreate.opts.body.acoes[0].opcoes[0].proximo_step_id, 'sub_suporte');

  // Gerar triagem padrão
  await windowObj.automacoes.gerarTriagemPadrao();
  assert.ok(apiCalls.some((c) => c.url === '/api/automations/generate-triage' && c.opts.method === 'POST'));

  // Simulador dry-run
  windowObj.automacoes.abrirSimulador();
  simInput.value = 'Oi';
  await windowObj.automacoes.enviarSimulacao();
  assert.ok(apiCalls.some((c) => c.url === '/api/automations/simulate' && c.opts.method === 'POST'));
  assert.match(simMensagens.innerHTML, /Escolha 1 ou 2/);
  assert.match(simEstado.innerHTML, /menu_principal/);

  // Regex com vírgula não é quebrado ao salvar
  apiCalls.length = 0;
  windowObj.automacoes.abrirModal();
  autoNome.value = 'Regex Protocolo';
  autoEvento.value = 'message_received';
  autoMatchType.value = 'regex';
  autoValores.value = '\\b\\d{4,8}\\b';
  autoAcaoTipo.value = 'send_message';
  windowObj.document.getElementById('autoSimplesMensagem').value = 'Recebido!';
  await windowObj.automacoes.salvar();
  const postRegex = apiCalls.find((c) => c.url === '/api/automations' && c.opts.method === 'POST');
  assert.deepEqual(Array.from(postRegex.opts.body.condicoes.valores), ['\\b\\d{4,8}\\b']);

  // Editar regra multi-ação [send_message, set_status] preserva a ação secundária set_status ao salvar
  apiCalls.length = 0;
  windowObj.automacoes.abrirModal({
    id: 'auto_multi/2',
    nome: 'Multi Ação',
    evento: 'message_received',
    prioridade: 15,
    ativo: true,
    parar_fluxo: true,
    condicoes: { match_type: 'contains', valores: ['aguarde'] },
    acoes: [
      { tipo: 'send_message', mensagem: 'Aguarde um momento' },
      { tipo: 'set_status', status: 'aguardando_cliente' },
    ],
  });
  await windowObj.automacoes.salvar();
  const putMulti = apiCalls.find((c) => c.url === '/api/automations/auto_multi%2F2' && c.opts.method === 'PUT');
  assert.ok(putMulti);
  assert.ok(putMulti.opts.body.acoes.some((a) => a.tipo === 'set_status' && a.status === 'aguardando_cliente'), 'Deve preservar ações secundárias');

  // Prioridade 0 é preservada (não convertida em 100) e evento triage_step trava autoAcaoTipo
  apiCalls.length = 0;
  windowObj.automacoes.abrirModal();
  autoNome.value = 'Submenu Prioridade Zero';
  autoEvento.value = 'triage_step';
  windowObj.automacoes.onEventoChange();
  assert.equal(autoAcaoTipo.disabled, true);
  autoPrioridade.value = '0';
  autoMenuStepId.value = 'sub_zero';
  autoMenuMensagem.value = '1 - Suporte';
  windowObj.automacoes._opcoesForm = [{ chave: '1', rotulo: 'Suporte', acao_opcao: 'route_department', departamento_id: 'suporte' }];
  await windowObj.automacoes.salvar();
  const postZero = apiCalls.find((c) => c.url === '/api/automations' && c.opts.method === 'POST');
  assert.equal(postZero.opts.body.prioridade, 0);

  // Delay de envio configurável na UI (menu, opção de menu, send_message e simulador dry-run)
  const html = fs.readFileSync(path.resolve(__dirname, '../../public/app.html'), 'utf8');
  assert.match(html, /id="autoMenuDelay"/);
  assert.match(html, /id="autoSimplesDelay"/);

  apiCalls.length = 0;
  windowObj.automacoes.abrirModal();
  autoNome.value = 'Menu Delay UI';
  autoEvento.value = 'first_message';
  autoAcaoTipo.value = 'start_triage_menu';
  autoMenuStepId.value = 'menu_ui_delay';
  autoMenuMensagem.value = 'Olá!';
  windowObj.document.getElementById('autoMenuDelay').value = '6';
  windowObj.automacoes._opcoesForm = [
    { chave: '1', rotulo: 'Suporte', acao_opcao: 'route_department', departamento_id: 'suporte', apelidos: '', mensagem_confirmacao: 'Indo!', delay_segundos: 3, anotacao: '' },
  ];
  await windowObj.automacoes.salvar();
  const postDelayMenu = apiCalls.find((c) => c.url === '/api/automations' && c.opts.method === 'POST');
  assert.equal(postDelayMenu.opts.body.acoes[0].delay_segundos, 6);
  assert.equal(postDelayMenu.opts.body.acoes[0].opcoes[0].delay_segundos, 3);

  apiCalls.length = 0;
  windowObj.automacoes.abrirModal();
  autoNome.value = 'Msg Delay UI';
  autoEvento.value = 'message_received';
  autoAcaoTipo.value = 'send_message';
  windowObj.document.getElementById('autoSimplesMensagem').value = 'Resposta com atraso';
  windowObj.document.getElementById('autoSimplesDelay').value = '8';
  await windowObj.automacoes.salvar();
  const postDelayMsg = apiCalls.find((c) => c.url === '/api/automations' && c.opts.method === 'POST');
  assert.equal(postDelayMsg.opts.body.acoes[0].delay_segundos, 8);

  const resumoComDelay = windowObj.automacoes._resumoRegra({
    evento: 'message_received',
    acoes: [{ tipo: 'send_message', mensagem: 'Oi', delay_segundos: 8 }],
  });
  assert.match(resumoComDelay, /8s/);

  windowObj.automacoes._simHistorico = [{ from: 'bot', text: 'Oi atrasado', delay_segundos: 5 }];
  windowObj.automacoes._renderSimulador(null);
  assert.match(simMensagens.innerHTML, /5s/);
});
