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
    selectionStart: initial.selectionStart ?? 0,
    selectionEnd: initial.selectionEnd ?? 0,
    scrollTop: 0,
    scrollHeight: 0,
    style: {},
    children: [],
    className: '',
    dataset: {},
    focused: false,
    focus() { el.focused = true; },
    setSelectionRange(a, b) { el.selectionStart = a; el.selectionEnd = b; },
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

function createSandbox(elements = {}) {
  const getEl = (id) => {
    if (!elements[id]) elements[id] = createFakeEl('div', { id });
    return elements[id];
  };
  const storage = new Map();
  const document = {
    getElementById: (id) => getEl(id),
    createElement: (tag) => createFakeEl(tag),
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const windowObj = {
    document,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
  };
  const sandbox = {
    window: windowObj,
    document,
    localStorage: windowObj.localStorage,
    console: { log() {}, warn() {}, error() {} },
    alert() {},
    confirm: () => true,
    encodeURIComponent,
    URLSearchParams,
    FormData: class FakeFormData { append() {} },
    Date,
    Math,
    Promise,
    Set,
    Map,
    Array,
    JSON,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.createContext(sandbox);
  return { sandbox, windowObj, getEl };
}

function loadScript(sandbox, name) {
  const code = fs.readFileSync(path.join(JS_DIR, name), 'utf8');
  vm.runInContext(code, sandbox, { filename: name });
}

test('chat-helpers formata telefone brasileiro, aplica regra nome vs número e gera avatar seguro', () => {
  const { sandbox, windowObj } = createSandbox();
  loadScript(sandbox, 'chat-helpers.js');

  const h = windowObj.chatHelpers;
  assert.ok(h, 'window.chatHelpers deve existir');

  assert.equal(h.formatPhoneNumber('5511999990001'), '+55 (11) 99999-0001');
  assert.equal(h.formatPhoneNumber('551133334444'), '+55 (11) 3333-4444');
  assert.equal(h.formatPhoneNumber('11988887777'), '(11) 98888-7777');

  // Com nome real: mostra o nome e subtítulo com número formatado
  const withName = h.getContactDisplay({ contato_nome: 'Maria Silva', telefone: '5511999990001', wa_id: '5511999990001' });
  assert.equal(withName.hasName, true);
  assert.equal(withName.title, 'Maria Silva');
  assert.equal(withName.subtitle, '+55 (11) 99999-0001');

  // Sem nome: informa apenas o número de contato formatado
  const withoutName = h.getContactDisplay({ contato_nome: '', telefone: '5511999990001', wa_id: '5511999990001' });
  assert.equal(withoutName.hasName, false);
  assert.equal(withoutName.title, '+55 (11) 99999-0001');
  assert.equal(withoutName.subtitle, '');

  // Nome igual ao número cru: trata como sem nome (informa apenas o número formatado)
  const numericName = h.getContactDisplay({ contato_nome: '5511999990001', telefone: '5511999990001', wa_id: '5511999990001' });
  assert.equal(numericName.hasName, false);
  assert.equal(numericName.title, '+55 (11) 99999-0001');
  assert.equal(numericName.subtitle, '');

  // Avatar HTML inclui endpoint /api/contacts/:id/avatar com encodeURIComponent
  const avatarHtml = h.renderAvatarHtml({ contactId: 'cont_A/1', nome: 'Maria', telefone: '5511999990001' });
  assert.match(avatarHtml, /\/api\/contacts\/cont_A%2F1\/avatar/);
  assert.match(avatarHtml, /<img\b/);
});

test('emoji-picker busca em português e insere emoji selecionado mantendo recentes', () => {
  const { sandbox, windowObj, getEl } = createSandbox({
    painelEmoji: createFakeEl('div', { id: 'painelEmoji' }),
  });
  loadScript(sandbox, 'chat-helpers.js');
  loadScript(sandbox, 'emoji-picker.js');

  const picked = [];
  windowObj.emojiPicker.mount('painelEmoji', (emoji) => picked.push(emoji));

  const results = windowObj.emojiPicker.search('coracao');
  assert.ok(results.length > 0, 'Busca por "coracao" deve retornar emojis');
  assert.ok(results.some((e) => e.char === '❤️'));

  windowObj.emojiPicker.select('❤️');
  assert.deepEqual(picked, ['❤️']);
  assert.equal(windowObj.emojiPicker.getRecents()[0], '❤️');
  assert.match(getEl('painelEmoji').innerHTML, /emoji-grid/);
});

test('chat.js exibe nome ou apenas número, renderiza imagem/áudio PTT/documento inline e insere emoji no cursor', async () => {
  const listaMensagens = createFakeEl('div', { id: 'listaMensagens' });
  const inputMsg = createFakeEl('input', { id: 'inputMsg', value: 'Olá mundo', selectionStart: 4, selectionEnd: 4 });
  const chatCabecalhoNome = createFakeEl('div', { id: 'chatCabecalhoNome' });
  const chatCabecalhoSubtitulo = createFakeEl('div', { id: 'chatCabecalhoSubtitulo' });
  const chatCabecalhoAvatar = createFakeEl('div', { id: 'chatCabecalhoAvatar' });
  const btnEnviar = createFakeEl('button', { id: 'btnEnviar', classes: ['hidden'] });
  const btnMicrofone = createFakeEl('button', { id: 'btnMicrofone' });

  const { sandbox, windowObj } = createSandbox({
    listaMensagens,
    inputMsg,
    chatCabecalhoNome,
    chatCabecalhoSubtitulo,
    chatCabecalhoAvatar,
    btnEnviar,
    btnMicrofone,
    'secao-chat': createFakeEl('section', { id: 'secao-chat', classes: ['hidden'] }),
    chatStatusConv: createFakeEl('span', { id: 'chatStatusConv' }),
    btnAssumirConv: createFakeEl('button', { id: 'btnAssumirConv' }),
    btnEncerrarConv: createFakeEl('button', { id: 'btnEncerrarConv' }),
    btnReabrirConv: createFakeEl('button', { id: 'btnReabrirConv' }),
    painelRapido: createFakeEl('div', { id: 'painelRapido', classes: ['hidden'] }),
  });

  windowObj.app = { usuario: { id: 'u1' }, secaoAtual: null };
  windowObj.socketIO = { joinConversation() {}, leaveConversation() {} };
  windowObj.api = async (url) => {
    if (url.startsWith('/api/messages')) {
      return {
        messages: [
          {
            id: 'm_img',
            direction: 'incoming',
            type: 'image',
            content: 'Foto teste',
            media_path: '/api/uploads/foto.jpg',
            status: 'recebido',
          },
          {
            id: 'm_ptt',
            direction: 'outgoing',
            type: 'audio',
            content: '',
            media_path: '/api/uploads/voz.ogg',
            ptt: true,
            audio_duration: 14,
            audio_waveform: [20, 60, 90, 40],
            status: 'entregue',
          },
          {
            id: 'm_doc',
            direction: 'incoming',
            type: 'document',
            content: '',
            media_path: '/api/uploads/manual.pdf',
            media_name: 'manual.pdf',
            status: 'recebido',
          },
        ],
      };
    }
    if (url === '/api/quick-replies') return { quickReplies: [] };
    return {};
  };

  loadScript(sandbox, 'chat-helpers.js');
  loadScript(sandbox, 'emoji-picker.js');
  loadScript(sandbox, 'chat.js');

  // Abre conversa SEM nome -> deve exibir apenas o número formatado e esconder subtítulo
  await windowObj.chat.abrir({
    id: 'conv_1',
    contact_id: 'cont_1',
    contato_nome: '',
    telefone: '5511999990001',
    wa_id: '5511999990001',
    status: 'em_atendimento',
  });
  assert.equal(chatCabecalhoNome.textContent, '+55 (11) 99999-0001');
  assert.equal(chatCabecalhoSubtitulo.textContent, '');
  assert.equal(chatCabecalhoSubtitulo.classList.contains('hidden'), true);
  assert.match(chatCabecalhoAvatar.innerHTML, /\/api\/contacts\/cont_1\/avatar/);

  // Verifica renderização inline das 3 mídias
  assert.equal(listaMensagens.children.length, 3);
  assert.match(listaMensagens.children[0].innerHTML, /<img\b[^>]*src="\/api\/uploads\/foto\.jpg"/);
  assert.match(listaMensagens.children[1].innerHTML, /wa-audio-player/);
  assert.match(listaMensagens.children[1].innerHTML, /0:14/);
  assert.match(listaMensagens.children[2].innerHTML, /manual\.pdf/);
  assert.match(listaMensagens.children[2].innerHTML, /download=1/);

  // Insere emoji na posição do cursor
  windowObj.chat.inserirEmoji('😊');
  assert.equal(inputMsg.value, 'Olá 😊mundo');
  assert.equal(btnEnviar.classList.contains('hidden'), false);
  assert.equal(btnMicrofone.classList.contains('hidden'), true);
});

test('chat.js renderiza figurinha sem borda, GIF em loop e edita perfil + anotações do cliente no painel lateral', async () => {
  const apiCalls = [];
  const listaMensagens = createFakeEl('div', { id: 'listaMensagens' });
  const painelContato = createFakeEl('aside', { id: 'painelContato', classes: ['hidden'] });
  const badgeNotasContato = createFakeEl('span', { id: 'badgeNotasContato', classes: ['hidden'] });
  const chatCabecalhoNome = createFakeEl('div', { id: 'chatCabecalhoNome' });
  const chatCabecalhoSubtitulo = createFakeEl('div', { id: 'chatCabecalhoSubtitulo' });
  const chatCabecalhoAvatar = createFakeEl('div', { id: 'chatCabecalhoAvatar' });
  const contatoEditNome = createFakeEl('input', { id: 'contatoEditNome' });
  const contatoEditTelefone = createFakeEl('input', { id: 'contatoEditTelefone' });
  const contatoEditEmail = createFakeEl('input', { id: 'contatoEditEmail' });
  const contatoEditEmpresa = createFakeEl('input', { id: 'contatoEditEmpresa' });
  const contatoEditDepto = createFakeEl('select', { id: 'contatoEditDepto' });
  const contatoEditNotas = createFakeEl('textarea', { id: 'contatoEditNotas' });
  const contatoEditMsg = createFakeEl('p', { id: 'contatoEditMsg' });

  const { sandbox, windowObj } = createSandbox({
    listaMensagens,
    painelContato,
    badgeNotasContato,
    chatCabecalhoNome,
    chatCabecalhoSubtitulo,
    chatCabecalhoAvatar,
    contatoEditNome,
    contatoEditTelefone,
    contatoEditEmail,
    contatoEditEmpresa,
    contatoEditDepto,
    contatoEditNotas,
    contatoEditMsg,
    contatoPerfilAvatar: createFakeEl('div', { id: 'contatoPerfilAvatar' }),
    contatoPerfilNumero: createFakeEl('div', { id: 'contatoPerfilNumero' }),
    'secao-chat': createFakeEl('section', { id: 'secao-chat', classes: ['hidden'] }),
    chatStatusConv: createFakeEl('span', { id: 'chatStatusConv' }),
    btnAssumirConv: createFakeEl('button', { id: 'btnAssumirConv' }),
    btnEncerrarConv: createFakeEl('button', { id: 'btnEncerrarConv' }),
    btnReabrirConv: createFakeEl('button', { id: 'btnReabrirConv' }),
    painelRapido: createFakeEl('div', { id: 'painelRapido', classes: ['hidden'] }),
  });

  windowObj.app = { usuario: { id: 'u1' }, secaoAtual: null };
  windowObj.socketIO = { joinConversation() {}, leaveConversation() {} };
  windowObj.api = async (url, opts = {}) => {
    apiCalls.push({ url, opts });
    if (url.startsWith('/api/messages')) {
      return {
        messages: [
          {
            id: 'm_stk',
            direction: 'incoming',
            type: 'sticker',
            content: '',
            media_path: '/api/uploads/fig.webp',
            status: 'recebido',
          },
          {
            id: 'm_gif',
            direction: 'incoming',
            type: 'video',
            gif_playback: true,
            content: '',
            media_path: '/api/uploads/anim.mp4',
            status: 'recebido',
          },
        ],
      };
    }
    if (url === '/api/quick-replies') return { quickReplies: [] };
    if (url === '/api/departments') return { departments: [{ id: 'atendimento', nome: 'Atendimento' }] };
    if (url === '/api/contacts/cont_A%2F1' && !opts.method) {
      return {
        contact: {
          id: 'cont_A/1',
          wa_id: '5511999990001',
          nome: 'Sraudi',
          telefone: '5511999990001',
          email: 'sraudi@jc.local',
          empresa: 'JC',
          departamento_id: 'atendimento',
          anotacoes: 'Observação inicial',
        },
      };
    }
    if (url === '/api/contacts/cont_A%2F1' && opts.method === 'PUT') {
      return {
        error: null,
        contact: {
          id: 'cont_A/1',
          wa_id: '5511999990001',
          ...opts.body,
        },
      };
    }
    return {};
  };

  loadScript(sandbox, 'chat-helpers.js');
  loadScript(sandbox, 'emoji-picker.js');
  loadScript(sandbox, 'chat.js');

  await windowObj.chat.abrir({
    id: 'conv_1',
    contact_id: 'cont_A/1',
    contato_nome: 'Sraudi',
    telefone: '5511999990001',
    wa_id: '5511999990001',
    contato_anotacoes: 'Observação inicial',
    status: 'em_atendimento',
  });

  // Sticker e GIF renderizados corretamente
  assert.equal(listaMensagens.children.length, 2);
  assert.match(listaMensagens.children[0].className, /msg-sticker/);
  assert.match(listaMensagens.children[0].innerHTML, /msg-sticker-img/);
  assert.match(listaMensagens.children[1].innerHTML, /autoplay[^>]*loop|loop[^>]*autoplay/);

  // Indicador de anotações deve aparecer quando contato já tem anotações
  assert.equal(badgeNotasContato.classList.contains('hidden'), false);

  // Abre painel lateral de perfil e preenche dados
  await windowObj.chat.togglePerfilContato(true);
  assert.equal(painelContato.classList.contains('hidden'), false);
  assert.equal(contatoEditNome.value, 'Sraudi');
  assert.equal(contatoEditNotas.value, 'Observação inicial');

  // Edita nome e anotação e salva
  contatoEditNome.value = 'Sraudi VIP';
  contatoEditNotas.value = 'Prioridade máxima — computador na bancada';
  await windowObj.chat.salvarPerfilContato();

  const putCall = apiCalls.find((c) => c.opts.method === 'PUT' && c.url === '/api/contacts/cont_A%2F1');
  assert.ok(putCall, 'Deve enviar PUT para /api/contacts/:id com encodeURIComponent');
  assert.equal(putCall.opts.body.nome, 'Sraudi VIP');
  assert.equal(putCall.opts.body.anotacoes, 'Prioridade máxima — computador na bancada');
  assert.equal(chatCabecalhoNome.textContent, 'Sraudi VIP');
});
