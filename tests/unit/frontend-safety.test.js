'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '../..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const JS_DIR = path.join(PUBLIC_DIR, 'js');

function readPublic(relPath) {
  return fs.readFileSync(path.join(PUBLIC_DIR, relPath), 'utf8');
}

function extractInlineScripts(html) {
  const scripts = [];
  const regex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    const attrs = match[1] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    scripts.push(match[2]);
  }
  return scripts;
}

function createFakeElement(tag = 'div', initial = {}) {
  const classes = new Set(initial.classes || []);
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id: initial.id || '',
    value: initial.value ?? '',
    checked: Boolean(initial.checked),
    required: false,
    disabled: false,
    readOnly: false,
    focused: false,
    parentNode: null,
    textContent: '',
    _innerHTML: '',
    scrollTop: 0,
    scrollHeight: 0,
    style: {
      setProperty(k, v) { this[k] = v; },
    },
    children: [],
    className: '',
    dataset: {},
    focus() { el.focused = true; },
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        if (force === undefined) {
          if (classes.has(name)) { classes.delete(name); return false; }
          classes.add(name); return true;
        }
        if (force) classes.add(name); else classes.delete(name);
        return Boolean(force);
      },
    },
    setAttribute(name, val) {
      const str = String(val);
      attrs.set(name, str);
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        el.dataset[camel] = str;
      }
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    appendChild(child) {
      if (child && child.parentNode && child.parentNode !== el && Array.isArray(child.parentNode.children)) {
        child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
      }
      el.children = el.children.filter((c) => c !== child);
      if (child) child.parentNode = el;
      el.children.push(child);
      return child;
    },
    prepend(child) {
      if (child && child.parentNode && child.parentNode !== el && Array.isArray(child.parentNode.children)) {
        child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
      }
      el.children = el.children.filter((c) => c !== child);
      if (child) child.parentNode = el;
      el.children.unshift(child);
      return child;
    },
    remove() {
      if (el.parentNode && Array.isArray(el.parentNode.children)) {
        el.parentNode.children = el.parentNode.children.filter((c) => c !== el);
        el.parentNode = null;
      }
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async trigger(type, event = { preventDefault() {} }) {
      const fns = listeners.get(type) || [];
      for (const fn of fns) {
        await fn(event);
      }
    },
    querySelector(selector) {
      const results = el.querySelectorAll(selector);
      return results[0] || null;
    },
    querySelectorAll(selector) {
      const attrOnly = selector.match(/^\[([a-z0-9-]+)\]$/i);
      if (attrOnly) {
        const attrName = attrOnly[1];
        const found = [];
        const walk = (node) => {
          for (const child of node.children || []) {
            if (child.getAttribute && child.getAttribute(attrName) !== null) {
              found.push(child);
            }
            walk(child);
          }
        };
        walk(el);
        return found;
      }
      const attrExact = selector.match(/^\[([a-z0-9-]+)="([\s\S]*)"\]$/i);
      if (attrExact) {
        // Detecta seletor CSS inválido com aspas não escapadas no valor
        if (attrExact[2].includes('"') || attrExact[2].includes('\n')) {
          throw new SyntaxError(`Invalid selector: ${selector}`);
        }
        const attrName = attrExact[1];
        const expected = attrExact[2];
        const found = [];
        const walk = (node) => {
          for (const child of node.children || []) {
            if (child.getAttribute && child.getAttribute(attrName) === expected) {
              found.push(child);
            }
            walk(child);
          }
        };
        walk(el);
        return found;
      }
      if (selector.startsWith('.')) {
        const cls = selector.slice(1);
        if (/[:.\[\]"\\]/.test(cls)) {
          throw new SyntaxError(`Invalid selector: ${selector}`);
        }
        const found = [];
        const walk = (node) => {
          for (const child of node.children || []) {
            const clsList = String(child.className || '').split(/\s+/);
            if (clsList.includes(cls)) found.push(child);
            walk(child);
          }
        };
        walk(el);
        return found;
      }
      return [];
    },
  };

  Object.defineProperty(el, 'innerHTML', {
    get() {
      if (el.tagName === 'DIV' && el._textValue !== undefined && !el._innerHTML) {
        return String(el._textValue)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
      }
      return el._innerHTML;
    },
    set(val) {
      el._innerHTML = String(val);
      el._textValue = undefined;
      el.children = [];
      // Extrai <span data-msg-status-id="...">texto</span> para permitir testes comportamentais de status
      const spanRegex = /<span\b[^>]*data-msg-status-id="([^"]*)"[^>]*>([^<]*)<\/span>/gi;
      let m;
      while ((m = spanRegex.exec(el._innerHTML)) !== null) {
        const span = createFakeElement('span');
        const decodedId = m[1]
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&amp;/g, '&');
        span.setAttribute('data-msg-status-id', decodedId);
        span.textContent = m[2];
        el.children.push(span);
      }
    },
  });

  Object.defineProperty(el, 'textContent', {
    get() {
      return el._textValue !== undefined ? el._textValue : '';
    },
    set(val) {
      el._textValue = val == null ? '' : String(val);
      el._innerHTML = '';
    },
  });

  return el;
}

function createDomSandbox(elementsById = {}, extraGlobals = {}) {
  const getEl = (id) => {
    if (!elementsById[id]) elementsById[id] = createFakeElement('div', { id });
    return elementsById[id];
  };
  const document = {
    cookie: '',
    getElementById: (id) => getEl(id),
    createElement: (tag) => createFakeElement(tag),
    querySelector: (selector) => {
      for (const node of Object.values(elementsById)) {
        const hit = node.querySelector(selector);
        if (hit) return hit;
      }
      return null;
    },
    querySelectorAll: (selector) => {
      const hits = [];
      for (const node of Object.values(elementsById)) {
        hits.push(...node.querySelectorAll(selector));
      }
      return hits;
    },
  };
  const windowObj = {
    location: {
      href: '/login.html',
      pathname: '/login.html',
      replacedTo: null,
      replace(url) {
        this.replacedTo = url;
        this.href = url;
      },
    },
    document,
    ...extraGlobals,
  };
  const sandbox = {
    window: windowObj,
    document,
    console: { log() {}, warn() {}, error() {} },
    alert: () => {},
    confirm: () => true,
    URLSearchParams,
    FormData: class FakeFormData { append() {} },
    encodeURIComponent,
    Date,
    Promise,
    Set,
    Map,
    ...extraGlobals,
  };
  vm.createContext(sandbox);
  return { sandbox, windowObj, document, getEl };
}

function loadFrontendScript(sandbox, relName) {
  const code = fs.readFileSync(path.join(JS_DIR, relName), 'utf8');
  vm.runInContext(code, sandbox, { filename: relName });
}

// --- Verificações estáticas e de sintaxe ---

test('scripts inline de login.html e app.html possuem sintaxe JavaScript válida', () => {
  for (const file of ['login.html', 'app.html']) {
    const html = readPublic(file);
    const scripts = extractInlineScripts(html);
    assert.ok(scripts.length > 0, `${file} deve possuir ao menos um script inline`);
    scripts.forEach((code, idx) => {
      assert.doesNotThrow(() => new vm.Script(code, { filename: `${file}#inline-${idx}` }));
    });
  }
});

test('login.html e app.html carregam /js/firebase-bundle.js na ordem correta', () => {
  const loginHtml = readPublic('login.html');
  const appHtml = readPublic('app.html');

  const loginBundleIdx = loginHtml.indexOf('<script src="/js/firebase-bundle.js"></script>');
  const loginFormScriptIdx = loginHtml.indexOf("getElementById('loginForm')");
  assert.ok(loginBundleIdx !== -1, 'login.html deve carregar /js/firebase-bundle.js');
  assert.ok(loginBundleIdx < loginFormScriptIdx, 'login.html deve carregar firebase-bundle.js antes do script do formulário');

  const appBundleIdx = appHtml.indexOf('<script src="/js/firebase-bundle.js"></script>');
  const appApiIdx = appHtml.indexOf('<script src="/js/api.js"></script>');
  assert.ok(appBundleIdx !== -1, 'app.html deve carregar /js/firebase-bundle.js');
  assert.ok(appApiIdx !== -1, 'app.html deve carregar /js/api.js');
  assert.ok(appBundleIdx < appApiIdx, 'app.html deve carregar firebase-bundle.js antes de /js/api.js');
});

test('login.html usa firebaseClient.signIn, POST /api/auth/session e mapAuthError (sem /api/auth/login)', () => {
  const loginHtml = readPublic('login.html');
  assert.match(loginHtml, /firebaseClient\.signIn\(/);
  assert.match(loginHtml, /\/api\/auth\/session/);
  assert.match(loginHtml, /credentials:\s*['"]same-origin['"]/);
  assert.match(loginHtml, /mapAuthError\(/);
  assert.match(loginHtml, /firebaseClient\.signOut\(/);
  assert.doesNotMatch(loginHtml, /\/api\/auth\/login/);
});

test('módulos CRUD não interpolam IDs em onclick nem usam parseInt(cargo), u.id !== 1 ou u.ativo === 1', () => {
  const crudFiles = ['users.js', 'conversations.js', 'departments.js', 'quickreplies.js', 'automations.js'];
  for (const name of crudFiles) {
    const src = fs.readFileSync(path.join(JS_DIR, name), 'utf8');
    assert.doesNotMatch(src, /onclick="[^"]*\(\$\{[^}]*\.id\}[^"]*"/, `${name} não deve interpolar .id em onclick`);
    assert.match(src, /encodeURIComponent\(/, `${name} deve usar encodeURIComponent nas URLs com ID`);
  }

  const usersSrc = fs.readFileSync(path.join(JS_DIR, 'users.js'), 'utf8');
  assert.doesNotMatch(usersSrc, /parseInt\([^)]*uCargo/);
  assert.doesNotMatch(usersSrc, /u\.id\s*!==\s*1\b/);
  assert.doesNotMatch(usersSrc, /u\.ativo\s*===\s*1\b/);
  assert.match(usersSrc, /Boolean\(u\.ativo\)/);
  assert.match(usersSrc, /usuarios\.editarIdx\(/);
  assert.match(usersSrc, /usuarios\.toggleAtivoIdx\(/);

  const convSrc = fs.readFileSync(path.join(JS_DIR, 'conversations.js'), 'utf8');
  assert.match(convSrc, /conversations\.abrirIdx\(/);

  const deptSrc = fs.readFileSync(path.join(JS_DIR, 'departments.js'), 'utf8');
  assert.match(deptSrc, /departamentos\.excluirIdx\(/);

  const qrSrc = fs.readFileSync(path.join(JS_DIR, 'quickreplies.js'), 'utf8');
  assert.match(qrSrc, /quickreplies\.excluirIdx\(/);
});

test('chat.js compara conversationId como string e usa data-msg-status-id seguro', () => {
  const chatSrc = fs.readFileSync(path.join(JS_DIR, 'chat.js'), 'utf8');
  assert.doesNotMatch(chatSrc, /Number\(p\.conversationId\)/);
  assert.doesNotMatch(chatSrc, /Number\(this\.conversaId\)/);
  assert.doesNotMatch(chatSrc, /Number\(conversa\.conversationId\)/);
  assert.doesNotMatch(chatSrc, /status-\$\{m\.id\}/);
  assert.doesNotMatch(chatSrc, /querySelector\(['"`]\.status-/);
  assert.doesNotMatch(chatSrc, /querySelector\(`\[data-msg-id="\$\{/);
  assert.match(chatSrc, /data-msg-status-id/);
  assert.match(chatSrc, /String\(p\.conversationId\)/);
  assert.match(chatSrc, /encodeURIComponent\(this\.conversaId\)/);
});

// --- Testes comportamentais ---

test('login.html autentica via Firebase, cria sessão httpOnly e trata rejeição/erro amigavelmente', async () => {
  const loginHtml = readPublic('login.html');
  const scripts = extractInlineScripts(loginHtml);
  const loginScript = scripts[scripts.length - 1];

  const setup = ({ signInImpl, fetchImpl, signOutImpl }) => {
    const form = createFakeElement('form', { id: 'loginForm' });
    form.email = { value: '  user@jc.local ' };
    form.senha = { value: 'segredo' };
    const btn = createFakeElement('button', { id: 'btnLogin' });
    const msg = createFakeElement('p', { id: 'msgErro', classes: ['hidden'] });
    const signOutCalls = [];
    const fetchCalls = [];
    const firebaseClient = {
      signIn: signInImpl,
      signOut: async () => {
        signOutCalls.push(true);
        if (signOutImpl) return signOutImpl();
      },
      getIdToken: async () => 'token-fallback',
      mapAuthError: (err) => `Amigável: ${err && err.code}`,
    };
    const { sandbox, windowObj } = createDomSandbox(
      { loginForm: form, btnLogin: btn, msgErro: msg },
      {
        fetch: async (url, opts) => {
          fetchCalls.push({ url, opts });
          return fetchImpl(url, opts);
        },
      }
    );
    windowObj.firebaseClient = firebaseClient;
    vm.runInContext(loginScript, sandbox, { filename: 'login.html#inline' });
    return { form, btn, msg, signOutCalls, fetchCalls, windowObj };
  };

  // Sucesso
  {
    let capturedEmail;
    let capturedPass;
    const ctx = setup({
      signInImpl: async (email, pass) => {
        capturedEmail = email;
        capturedPass = pass;
        return { user: { getIdToken: async () => 'fb-id-token-123' } };
      },
      fetchImpl: async () => ({ ok: true, json: async () => ({ error: null, user: { id: 'uid_1' } }) }),
    });
    await ctx.form.trigger('submit');
    assert.equal(capturedEmail, 'user@jc.local');
    assert.equal(capturedPass, 'segredo');
    assert.equal(ctx.fetchCalls.length, 1);
    assert.equal(ctx.fetchCalls[0].url, '/api/auth/session');
    assert.equal(ctx.fetchCalls[0].opts.method, 'POST');
    assert.equal(ctx.fetchCalls[0].opts.credentials, 'same-origin');
    assert.deepEqual(JSON.parse(ctx.fetchCalls[0].opts.body), { idToken: 'fb-id-token-123' });
    assert.equal(ctx.windowObj.location.href, '/app.html');
    assert.equal(ctx.signOutCalls.length, 0);
  }

  // Erro no Firebase Auth
  {
    const ctx = setup({
      signInImpl: async () => { throw { code: 'auth/wrong-password' }; },
      fetchImpl: async () => { throw new Error('não deveria chamar fetch'); },
    });
    await ctx.form.trigger('submit');
    assert.equal(ctx.fetchCalls.length, 0);
    assert.equal(ctx.msg.textContent, 'Amigável: auth/wrong-password');
    assert.equal(ctx.msg.classList.contains('hidden'), false);
    assert.equal(ctx.btn.disabled, false);
    assert.equal(ctx.btn.textContent, 'Entrar');
  }

  // /api/auth/session rejeita (ex: usuário inativo) -> signOut best-effort
  {
    const ctx = setup({
      signInImpl: async () => ({ user: { getIdToken: async () => 'fb-id-token-inativo' } }),
      fetchImpl: async () => ({ ok: false, json: async () => ({ message: 'Usuário desativado' }) }),
    });
    await ctx.form.trigger('submit');
    assert.equal(ctx.signOutCalls.length, 1);
    assert.equal(ctx.msg.textContent, 'Usuário desativado');
    assert.equal(ctx.msg.classList.contains('hidden'), false);
    assert.equal(ctx.windowObj.location.href, '/login.html');
  }
});

test('app.js logout chama firebaseClient.signOut e POST /api/auth/logout mesmo se signOut falhar', async () => {
  const events = [];
  const { sandbox, windowObj } = createDomSandbox();
  windowObj.firebaseClient = {
    signOut: async () => {
      events.push('firebase:signOut');
      throw new Error('falha transitória');
    },
  };
  windowObj.api = async (url, opts) => {
    events.push(`${opts.method}:${url}`);
    return { error: null };
  };
  loadFrontendScript(sandbox, 'app.js');

  await windowObj.app.logout();

  assert.deepEqual(events, ['firebase:signOut', 'POST:/api/auth/logout']);
  assert.equal(windowObj.location.replacedTo, '/login.html');
});

test('socket.js envia idToken opcional, evita conexões duplicadas e faz fallback para cookie httpOnly', async () => {
  // Evita múltiplas conexões concorrentes com _connecting guard
  {
    let resolveToken;
    let ioCalls = [];
    const fakeSocket = { on() {}, emit() {} };
    const { sandbox, windowObj } = createDomSandbox({}, {
      io: (opts) => {
        ioCalls.push(opts);
        return fakeSocket;
      },
    });
    windowObj.firebaseClient = {
      getIdToken: () => new Promise((resolve) => { resolveToken = resolve; }),
    };
    loadFrontendScript(sandbox, 'socket.js');

    const p1 = windowObj.socketIO.conectar();
    const p2 = windowObj.socketIO.conectar();
    assert.equal(p1, p2);
    resolveToken('tok-abc-123');
    await p1;
    assert.equal(ioCalls.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(ioCalls[0])), { auth: { token: 'tok-abc-123' } });
    assert.equal(windowObj.socketIO.conectar(), fakeSocket);
    assert.equal(ioCalls.length, 1);
  }

  // Fallback quando getIdToken rejeita (cookie httpOnly no handshake)
  {
    const ioCalls = [];
    const { sandbox, windowObj } = createDomSandbox({}, {
      io: (opts) => {
        ioCalls.push(opts);
        return { on() {}, emit() {} };
      },
    });
    windowObj.firebaseClient = {
      getIdToken: async () => { throw new Error('offline'); },
    };
    loadFrontendScript(sandbox, 'socket.js');

    await windowObj.socketIO.conectar();
    assert.equal(ioCalls.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(ioCalls[0])), {});
  }
});

test('users.js gerencia IDs string, booleano ativo, cargo_id string e encodeURIComponent', async () => {
  const apiCalls = [];
  const tabela = createFakeElement('tbody', { id: 'tabelaUsuarios' });
  const modal = createFakeElement('div', { id: 'modalUsuario', classes: ['hidden'] });
  const uCargo = createFakeElement('select', { id: 'uCargo', value: 'role_admin' });
  const uDepto = createFakeElement('select', { id: 'uDepto', value: 'dept_sup-1' });
  const uAtivo = createFakeElement('input', { id: 'uAtivo', checked: false });
  const uNome = createFakeElement('input', { id: 'uNome' });
  const uEmail = createFakeElement('input', { id: 'uEmail' });
  const uSenha = createFakeElement('input', { id: 'uSenha' });

  const { sandbox, windowObj } = createDomSandbox({
    tabelaUsuarios: tabela,
    modalUsuario: modal,
    modalUsuarioTitulo: createFakeElement('h3', { id: 'modalUsuarioTitulo' }),
    uCargo,
    uDepto,
    uAtivo,
    uNome,
    uEmail,
    uSenha,
  });
  windowObj.app = { usuario: { id: 'uid_Self-999' } };
  windowObj.api = async (url, opts = {}) => {
    apiCalls.push({ url, opts });
    if (url === '/api/users') {
      return {
        users: [
          { id: 'uid_Abc-123/x', nome: 'Alice', email: 'a@jc.local', cargo_nome: 'Admin', cargo_nivel: 3, ativo: true },
          { id: 'uid_Self-999', nome: 'Eu', email: 'eu@jc.local', cargo_nome: 'Admin', cargo_nivel: 3, ativo: true },
        ],
      };
    }
    if (url === '/api/roles') return { roles: [{ id: 'role_admin', nome: 'Admin' }] };
    if (url === '/api/departments') return { departments: [{ id: 'dept_sup-1', nome: 'Suporte' }] };
    if (url === '/api/users/uid_Abc-123%2Fx' && !opts.method) {
      return {
        user: {
          id: 'uid_Abc-123/x',
          nome: 'Alice',
          email: 'a@jc.local',
          cargo_id: 'role_admin',
          departamento_id: 'dept_sup-1',
          ativo: true,
        },
      };
    }
    return { error: null };
  };

  loadFrontendScript(sandbox, 'users.js');
  await windowObj.usuarios.carregar();

  assert.match(tabela.innerHTML, /usuarios\.editarIdx\(0\)/);
  assert.match(tabela.innerHTML, /usuarios\.toggleAtivoIdx\(0\)/);
  assert.match(tabela.innerHTML, /usuarios\.editarIdx\(1\)/);
  assert.doesNotMatch(tabela.innerHTML, /usuarios\.toggleAtivoIdx\(1\)/);

  await windowObj.usuarios.editarIdx(0);
  assert.equal(uCargo.value, 'role_admin');
  assert.equal(uAtivo.checked, true);

  await windowObj.usuarios.salvar();
  const putSave = apiCalls.find((c) => c.opts.method === 'PUT' && c.url === '/api/users/uid_Abc-123%2Fx');
  assert.ok(putSave, 'salvar deve fazer PUT com encodeURIComponent(id)');
  assert.equal(putSave.opts.body.cargo_id, 'role_admin');
  assert.equal(putSave.opts.body.ativo, true);

  apiCalls.length = 0;
  await windowObj.usuarios.toggleAtivoIdx(0);
  const putToggle = apiCalls.find((c) => c.opts.method === 'PUT');
  assert.equal(putToggle.url, '/api/users/uid_Abc-123%2Fx');
  assert.equal(putToggle.opts.body.ativo, false);
});

test('conversations.js, departments.js e quickreplies.js usam handlers por índice e encodeURIComponent', async () => {
  // conversations.js
  {
    const apiCalls = [];
    const opened = [];
    const { sandbox, windowObj, getEl } = createDomSandbox({
      listaConversas: createFakeElement('div', { id: 'listaConversas' }),
      buscaConversa: createFakeElement('input', { id: 'buscaConversa', value: '' }),
      filtroStatus: createFakeElement('select', { id: 'filtroStatus', value: '' }),
    });
    windowObj.chat = { abrir: (c) => opened.push(c) };
    windowObj.app = { mostrarSecao: () => {} };
    windowObj.api = async (url) => {
      apiCalls.push(url);
      if (url.startsWith('/api/conversations?')) {
        return { conversations: [{ id: 'conv_XyZ-9/a', contato_nome: 'Bob', status: 'pendente' }] };
      }
      return { conversation: { id: 'conv_XyZ-9/a', contato_nome: 'Bob', status: 'pendente' } };
    };
    loadFrontendScript(sandbox, 'conversations.js');
    await windowObj.conversations.carregar();
    assert.match(getEl('listaConversas').innerHTML, /conversations\.abrirIdx\(0\)/);
    await windowObj.conversations.abrirIdx(0);
    assert.ok(apiCalls.includes('/api/conversations/conv_XyZ-9%2Fa'));
    assert.equal(opened[0].id, 'conv_XyZ-9/a');
  }

  // departments.js
  {
    const apiCalls = [];
    const { sandbox, windowObj, getEl } = createDomSandbox({
      tabelaDepartamentos: createFakeElement('tbody', { id: 'tabelaDepartamentos' }),
      modalDepto: createFakeElement('div', { id: 'modalDepto', classes: ['hidden'] }),
      dNome: createFakeElement('input', { id: 'dNome', value: 'Financeiro' }),
      dDesc: createFakeElement('input', { id: 'dDesc', value: 'Desc' }),
    });
    windowObj.api = async (url, opts = {}) => {
      apiCalls.push({ url, opts });
      if (url === '/api/departments' && !opts.method) {
        return { departments: [{ id: 'dept_Abc-123/z', nome: 'Financeiro', descricao: 'Desc' }] };
      }
      return { error: null };
    };
    loadFrontendScript(sandbox, 'departments.js');
    await windowObj.departamentos.carregar();
    assert.match(getEl('tabelaDepartamentos').innerHTML, /departamentos\.excluirIdx\(0\)/);
    windowObj.departamentos.editarIdx(0);
    await windowObj.departamentos.salvar();
    await windowObj.departamentos.excluirIdx(0);
    assert.ok(apiCalls.some((c) => c.url === '/api/departments/dept_Abc-123%2Fz' && c.opts.method === 'PUT'));
    assert.ok(apiCalls.some((c) => c.url === '/api/departments/dept_Abc-123%2Fz' && c.opts.method === 'DELETE'));
  }

  // quickreplies.js
  {
    const apiCalls = [];
    const { sandbox, windowObj, getEl } = createDomSandbox({
      listaRapidas: createFakeElement('div', { id: 'listaRapidas' }),
      modalRapido: createFakeElement('div', { id: 'modalRapido', classes: ['hidden'] }),
      qrNome: createFakeElement('input', { id: 'qrNome', value: 'Saudação' }),
      qrTexto: createFakeElement('textarea', { id: 'qrTexto', value: 'Olá!' }),
      qrDepto: createFakeElement('select', { id: 'qrDepto', value: '' }),
    });
    windowObj.api = async (url, opts = {}) => {
      apiCalls.push({ url, opts });
      if (url === '/api/quick-replies' && !opts.method) {
        return { quickReplies: [{ id: 'qr_Abc-123/q', nome: 'Saudação', texto: 'Olá!' }] };
      }
      if (url === '/api/departments') return { departments: [] };
      return { error: null };
    };
    loadFrontendScript(sandbox, 'quickreplies.js');
    await windowObj.quickreplies.carregar();
    assert.match(getEl('listaRapidas').innerHTML, /quickreplies\.excluirIdx\(0\)/);
    windowObj.quickreplies.editarIdx(0);
    await windowObj.quickreplies.salvar();
    await windowObj.quickreplies.excluirIdx(0);
    assert.ok(apiCalls.some((c) => c.url === '/api/quick-replies/qr_Abc-123%2Fq' && c.opts.method === 'PUT'));
    assert.ok(apiCalls.some((c) => c.url === '/api/quick-replies/qr_Abc-123%2Fq' && c.opts.method === 'DELETE'));
  }
});

test('chat.js compara conversationId como string, atualiza status via dataset seguro e faz encodeURIComponent', async () => {
  const apiCalls = [];
  const listaMensagens = createFakeElement('div', { id: 'listaMensagens' });
  const { sandbox, windowObj } = createDomSandbox({
    listaMensagens,
    chatCabecalhoNome: createFakeElement('div', { id: 'chatCabecalhoNome' }),
    'secao-chat': createFakeElement('section', { id: 'secao-chat', classes: ['hidden'] }),
    chatStatusConv: createFakeElement('span', { id: 'chatStatusConv' }),
    btnAssumirConv: createFakeElement('button', { id: 'btnAssumirConv' }),
    btnEncerrarConv: createFakeElement('button', { id: 'btnEncerrarConv' }),
    btnReabrirConv: createFakeElement('button', { id: 'btnReabrirConv' }),
    painelRapido: createFakeElement('div', { id: 'painelRapido' }),
  });
  windowObj.app = { usuario: { id: 'uid_Admin-1' }, secaoAtual: null };
  windowObj.socketIO = { joinConversation() {}, leaveConversation() {} };
  windowObj.api = async (url, opts = {}) => {
    apiCalls.push({ url, opts });
    if (url.startsWith('/api/messages?conversationId=')) {
      return { messages: [] };
    }
    if (url === '/api/quick-replies') return { quickReplies: [] };
    return { conversation: { id: 'conv_Abc-123/x', status: 'em_atendimento', assigned_user_id: 'uid_Admin-1' } };
  };

  loadFrontendScript(sandbox, 'chat.js');

  await windowObj.chat.abrir({ id: 'conv_Abc-123/x', contato_nome: 'Carlos', status: 'pendente' });
  assert.ok(apiCalls.some((c) => c.url === '/api/messages?conversationId=conv_Abc-123%2Fx'));

  const trickyMsgId = 'msg_Abc-123:"quoted".ok';
  windowObj.chat.receberMensagem({
    id: trickyMsgId,
    conversationId: 'conv_Other-999',
    content: 'ignorada',
    status: 'recebido',
  });
  assert.equal(listaMensagens.children.length, 0);

  windowObj.chat.receberMensagem({
    id: trickyMsgId,
    conversationId: 'conv_Abc-123/x',
    content: 'Oi!',
    direction: 'outgoing',
    status: 'enviado',
  });
  assert.equal(listaMensagens.children.length, 1);

  // Deduplicação + atualização de status sem seletor CSS inválido
  windowObj.chat.receberMensagem({
    id: trickyMsgId,
    conversationId: 'conv_Abc-123/x',
    content: 'Oi!',
    direction: 'outgoing',
    status: 'entregue',
  });
  assert.equal(listaMensagens.children.length, 1);
  const statusSpan = listaMensagens.querySelectorAll('[data-msg-status-id]')[0];
  assert.equal(statusSpan.textContent, 'entregue');

  windowObj.chat.atualizarStatus({ messageId: trickyMsgId, status: 'lido' });
  assert.equal(statusSpan.textContent, 'lido');

  windowObj.chat.atualizarConversa({ conversationId: 'conv_Other-999', assigned_user_id: 'uid_X', status: 'resolvida' });
  assert.equal(windowObj.chat.conversaAtual.status, 'pendente');

  windowObj.chat.atualizarConversa({ conversationId: 'conv_Abc-123/x', assigned_user_id: 'uid_Admin-1', status: 'em_atendimento' });
  assert.equal(windowObj.chat.conversaAtual.status, 'em_atendimento');

  await windowObj.chat.assumir();
  await windowObj.chat.encerrar();
  await windowObj.chat.reabrir();
  assert.ok(apiCalls.some((c) => c.url === '/api/conversations/conv_Abc-123%2Fx/assign'));
  assert.ok(apiCalls.some((c) => c.url === '/api/conversations/conv_Abc-123%2Fx/close'));
  assert.ok(apiCalls.some((c) => c.url === '/api/conversations/conv_Abc-123%2Fx/reopen'));
});

test('users.js desabilita uAtivo ao editar a si mesmo e reabilita para novo/outro usuário', async () => {
  const uAtivo = createFakeElement('input', { id: 'uAtivo', checked: true });
  const { sandbox, windowObj } = createDomSandbox({
    modalUsuario: createFakeElement('div', { id: 'modalUsuario', classes: ['hidden'] }),
    modalUsuarioTitulo: createFakeElement('h3', { id: 'modalUsuarioTitulo' }),
    uNome: createFakeElement('input', { id: 'uNome' }),
    uEmail: createFakeElement('input', { id: 'uEmail' }),
    uSenha: createFakeElement('input', { id: 'uSenha' }),
    uCargo: createFakeElement('select', { id: 'uCargo' }),
    uDepto: createFakeElement('select', { id: 'uDepto' }),
    uAtivo,
  });
  windowObj.app = { usuario: { id: 'uid_Self-1' } };
  windowObj.api = async (url) => {
    if (url === '/api/users/uid_Self-1') {
      return { user: { id: 'uid_Self-1', nome: 'Admin', email: 'a@jc.local', cargo_id: 'admin', ativo: true } };
    }
    return { user: { id: 'uid_Other-2', nome: 'Outro', email: 'o@jc.local', cargo_id: 'atendente', ativo: true } };
  };

  loadFrontendScript(sandbox, 'users.js');
  await windowObj.usuarios.editar('uid_Self-1');
  assert.equal(uAtivo.disabled, true);

  windowObj.usuarios.abrirModal();
  assert.equal(uAtivo.disabled, false);

  await windowObj.usuarios.editar('uid_Self-1');
  assert.equal(uAtivo.disabled, true);

  await windowObj.usuarios.editar('uid_Other-2');
  assert.equal(uAtivo.disabled, false);
});

test('perfil.js usa encodeURIComponent e faz logout + redirect ao alterar credenciais', async () => {
  const makeCtx = (putResponse) => {
    const events = [];
    const perfilNome = createFakeElement('input', { id: 'perfilNome', value: 'Ana' });
    const perfilEmail = createFakeElement('input', { id: 'perfilEmail', value: 'ana@jc.local' });
    const perfilSenha = createFakeElement('input', { id: 'perfilSenha', value: '' });
    const perfilMsg = createFakeElement('p', { id: 'perfilMsg' });
    const { sandbox, windowObj } = createDomSandbox(
      { perfilNome, perfilEmail, perfilSenha, perfilMsg },
      { setTimeout: (fn) => { events.push('timer'); fn(); } }
    );
    windowObj.location.pathname = '/app.html';
    windowObj.location.href = '/app.html';
    windowObj.app = {
      usuario: { id: 'uid_Ana/1', nome: 'Ana', email: 'ana@jc.local' },
      renderShell: () => events.push('renderShell'),
    };
    windowObj.firebaseClient = {
      signOut: async () => events.push('firebase:signOut'),
    };
    windowObj.api = async (url, opts = {}) => {
      events.push(`${opts.method || 'GET'}:${url}`);
      if (url.startsWith('/api/users/')) return putResponse;
      return { error: null };
    };
    loadFrontendScript(sandbox, 'perfil.js');
    return { windowObj, perfilEmail, perfilSenha, perfilMsg, events };
  };

  // Apenas nome alterado -> sem logout/redirect
  {
    const ctx = makeCtx({ error: null, reauthRequired: false });
    await ctx.windowObj.perfil.salvar();
    assert.deepEqual(ctx.events, ['PUT:/api/users/uid_Ana%2F1', 'renderShell']);
    assert.equal(ctx.perfilMsg.textContent, 'Salvo com sucesso.');
    assert.equal(ctx.windowObj.location.replacedTo, null);
  }

  // Senha ou reauthRequired -> mensagem clara, signOut, logout e redirect
  {
    const ctx = makeCtx({ error: null, reauthRequired: true });
    ctx.perfilSenha.value = 'nova-senha-123';
    await ctx.windowObj.perfil.salvar();
    assert.equal(ctx.perfilMsg.textContent, 'Credenciais atualizadas. Faça login novamente…');
    assert.deepEqual(ctx.events, [
      'PUT:/api/users/uid_Ana%2F1',
      'firebase:signOut',
      'POST:/api/auth/logout',
      'timer',
    ]);
    assert.equal(ctx.windowObj.location.replacedTo, '/login.html');
  }
});

test('api.js redireciona para /login.html em 401 fora da tela de login e propaga erro', async () => {
  const runCase = async (pathname) => {
    const { sandbox, windowObj } = createDomSandbox({}, {
      fetch: async () => ({
        ok: false,
        status: 401,
        json: async () => ({ message: 'Sessão expirada' }),
      }),
    });
    windowObj.location.pathname = pathname;
    windowObj.location.href = pathname;
    loadFrontendScript(sandbox, 'api.js');
    let caught = null;
    try {
      await windowObj.api('/api/auth/me');
    } catch (e) {
      caught = e;
    }
    return { caught, replacedTo: windowObj.location.replacedTo };
  };

  const inApp = await runCase('/app.html');
  assert.equal(inApp.caught && inApp.caught.status, 401);
  assert.equal(inApp.replacedTo, '/login.html');

  const inLogin = await runCase('/login.html');
  assert.equal(inLogin.caught && inLogin.caught.status, 401);
  assert.equal(inLogin.replacedTo, null);

  // Resposta HTML 200 (ex.: rota /api ausente em servidor desatualizado) não pode retornar {} silenciosamente
  {
    const { sandbox, windowObj } = createDomSandbox({}, {
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
        json: async () => { throw new SyntaxError('Unexpected token <'); },
      }),
    });
    loadFrontendScript(sandbox, 'api.js');
    let err = null;
    try {
      await windowObj.api('/api/automations');
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'api.js deve lançar erro quando resposta 200 de /api/* for HTML inválido');
  }
});

test('backup.js usa handlers por índice, escapa HTML e exclui backup com confirmação e encodeURIComponent', async () => {
  const listaBackups = createFakeElement('div', { id: 'listaBackups' });
  const backupMsg = createFakeElement('p', { id: 'backupMsg' });
  const { sandbox, windowObj } = createDomSandbox({ listaBackups, backupMsg });
  const rawName = `backup-'"><img src=x>.zip`;
  const calls = [];
  windowObj.api = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    if (opts.method === 'DELETE') return { error: null, deleted: rawName, message: 'Backup excluído com sucesso.' };
    return { backups: [rawName] };
  };
  loadFrontendScript(sandbox, 'backup.js');
  await windowObj.backup.listar();
  assert.doesNotMatch(listaBackups.innerHTML, /<img/i);
  assert.match(listaBackups.innerHTML, /backup\.downloadIdx\(0\)/);
  assert.match(listaBackups.innerHTML, /backup\.restaurarArquivoIdx\(0\)/);
  assert.match(listaBackups.innerHTML, /backup\.excluirIdx\(0\)/);

  await windowObj.backup.excluirIdx(0);
  const delCall = calls.find((c) => c.method === 'DELETE');
  assert.ok(delCall, 'excluirIdx deve enviar DELETE /api/backup/:filename');
  assert.equal(delCall.url, '/api/backup/' + encodeURIComponent(rawName));
  assert.match(backupMsg.textContent, /excluído/i);
});

test('contacts.js, audit.js, departments.js e quickreplies.js escapam HTML incluindo aspas', async () => {
  const xss = `<img src=x onerror="alert('1')">`;

  // contacts.js
  {
    const tabela = createFakeElement('tbody', { id: 'tabelaContatos' });
    const { sandbox, windowObj } = createDomSandbox({ tabelaContatos: tabela });
    windowObj.api = async () => ({
      contacts: [{ nome: xss, wa_id: xss, telefone: xss, departamento_nome: xss }],
    });
    loadFrontendScript(sandbox, 'contacts.js');
    await windowObj.contatos.carregar();
    assert.doesNotMatch(tabela.innerHTML, /<img/i);
    assert.match(tabela.innerHTML, /&lt;img/);
    assert.match(tabela.innerHTML, /&quot;/);
    assert.match(tabela.innerHTML, /&#39;/);
  }

  // audit.js
  {
    const tabela = createFakeElement('tbody', { id: 'tabelaAuditoria' });
    const { sandbox, windowObj } = createDomSandbox({ tabelaAuditoria: tabela });
    windowObj.api = async () => ({
      logs: [{
        created_at: Date.now(),
        usuario_nome: xss,
        action: xss,
        entity: xss,
        details: xss,
        ip: xss,
      }],
    });
    loadFrontendScript(sandbox, 'audit.js');
    await windowObj.audit.carregar();
    assert.doesNotMatch(tabela.innerHTML, /<img/i);
    assert.match(tabela.innerHTML, /&lt;img/);
    assert.match(tabela.innerHTML, /&quot;/);
    assert.match(tabela.innerHTML, /&#39;/);
  }

  // departments.js & quickreplies.js escapeHtml
  {
    const { sandbox, windowObj } = createDomSandbox();
    loadFrontendScript(sandbox, 'departments.js');
    loadFrontendScript(sandbox, 'quickreplies.js');
    for (const mod of [windowObj.departamentos, windowObj.quickreplies]) {
      const escaped = mod.escapeHtml(xss);
      assert.doesNotMatch(escaped, /<img/i);
      assert.match(escaped, /&quot;/);
      assert.match(escaped, /&#39;/);
    }
  }
});

test('start.bat verifica node_modules\\.package-lock.json e trata errorlevel apos install e build:client', () => {
  const bat = fs.readFileSync(path.join(ROOT, 'start.bat'), 'utf8');
  assert.match(bat, /node_modules\\\.package-lock\.json/);
  assert.doesNotMatch(bat, /node_modules\\package\.json/);
  const errorChecks = bat.match(/if errorlevel 1/gi) || [];
  assert.ok(errorChecks.length >= 2, 'start.bat deve checar errorlevel apos install e build:client');
  const exitChecks = bat.match(/exit \/b 1/gi) || [];
  assert.ok(exitChecks.length >= 2, 'start.bat deve abortar com exit /b 1 em caso de falha');
});

test('app.html e style.css definem notificações dark com blur, transição vertical suave e :not(.hidden)', () => {
  const html = readPublic('app.html');
  const css = readPublic('css/style.css');

  for (const id of ['toastNotificacoes', 'btnNotifPrefs', 'notifStatusDot', 'popoverNotifPrefs', 'notifToggleSound', 'notifToggleGroups']) {
    assert.match(html, new RegExp(`id="${id}"`), `app.html deve conter #${id}`);
  }
  assert.match(html, /<script\s+src="\/js\/notifications\.js"><\/script>/);
  assert.match(css, /\.jc-toast\s*\{[\s\S]*?backdrop-filter:\s*blur\(/);
  assert.match(css, /\.jc-toast-enter\s*\{[\s\S]*?translateY\([\s\S]*?filter:\s*blur\(/);
  assert.match(css, /\.jc-toast-leaving\s*\{[\s\S]*?translateY\([\s\S]*?filter:\s*blur\(/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /\.notif-popover:not\(\.hidden\)/);
  assert.match(css, /\.contact-profile-backdrop:not\(\.hidden\)/);
  assert.match(css, /\.contact-profile-drawer:not\(\.hidden\)/);
});

test('notifications.js gerencia preferências, XSS, deduplicação, limite de 4, som com throttle, #badgeNaoLidas e abertura segura', async () => {
  const storageMap = new Map();
  let soundCalls = 0;
  let nowMs = 10000;
  const timers = [];

  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
    }
    resume() { return Promise.resolve(); }
    createOscillator() {
      soundCalls += 1;
      return {
        type: 'sine',
        frequency: { setValueAtTime() {} },
        connect() {},
        start() {},
        stop() {},
      };
    }
    createGain() {
      return {
        gain: {
          setValueAtTime() {},
          exponentialRampToValueAtTime() {},
          linearRampToValueAtTime() {},
        },
        connect() {},
      };
    }
  }

  const toastNotificacoes = createFakeElement('div', { id: 'toastNotificacoes' });
  const badgeNaoLidas = createFakeElement('button', { id: 'badgeNaoLidas', classes: ['hidden'] });
  const notifToggleSound = createFakeElement('input', { id: 'notifToggleSound', checked: true });
  const notifToggleGroups = createFakeElement('input', { id: 'notifToggleGroups', checked: false });
  const notifStatusDot = createFakeElement('span', { id: 'notifStatusDot' });
  const popoverNotifPrefs = createFakeElement('div', { id: 'popoverNotifPrefs', classes: ['hidden'] });

  const openedChats = [];
  const shownSections = [];
  let apiResponder = async (url) => ({ conversation: { id: 'cv_1', contato_nome: 'Maria' }, url });

  const FakeDate = class extends Date {
    static now() { return nowMs; }
  };

  const { sandbox, windowObj, document } = createDomSandbox({
    toastNotificacoes,
    badgeNaoLidas,
    notifToggleSound,
    notifToggleGroups,
    notifStatusDot,
    popoverNotifPrefs,
  }, {
    Date: FakeDate,
    AudioContext: FakeAudioContext,
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
    requestAnimationFrame: (fn) => fn(),
    setTimeout: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
  });
  document.visibilityState = 'visible';
  windowObj.api = (url, opts) => apiResponder(url, opts);
  windowObj.app = {
    secaoAtual: 'caixa',
    mostrarSecao: (s) => { shownSections.push(s); windowObj.app.secaoAtual = s; },
  };
  windowObj.chat = {
    conversaId: null,
    abrir: async (conv) => { openedChats.push(conv); windowObj.chat.conversaId = conv.id; },
  };

  loadFrontendScript(sandbox, 'chat-helpers.js');
  loadFrontendScript(sandbox, 'notifications.js');
  windowObj.notificacoes.init();

  // 1. Preferências padrão
  assert.deepEqual({ ...windowObj.notificacoes.getPrefs() }, { soundEnabled: true, notifyGroups: false });

  // 2. Mensagem individual com XSS + som tocado
  windowObj.notificacoes.receber({
    conversationId: 'cv_1',
    is_group: false,
    contact: { id: 'c1', nome: '<img src=x onerror="alert(1)">', telefone: '5511999990001', is_business: true },
    message: { type: 'text', content: '<b>Oi</b> "teste"' },
  });
  assert.equal(toastNotificacoes.children.length, 1);
  assert.doesNotMatch(toastNotificacoes.children[0].innerHTML, /<img\s+src=x/i);
  assert.doesNotMatch(toastNotificacoes.children[0].innerHTML, /<b>Oi<\/b>/i);
  assert.match(toastNotificacoes.children[0].innerHTML, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(toastNotificacoes.children[0].innerHTML, /&lt;b&gt;Oi&lt;\/b&gt; &quot;teste&quot;/);
  assert.match(toastNotificacoes.children[0].innerHTML, /Business/);
  assert.equal(badgeNaoLidas.textContent, '1');
  assert.equal(badgeNaoLidas.classList.contains('hidden'), false);
  const callsAfterFirst = soundCalls;
  assert.ok(callsAfterFirst > 0, 'Deve sintetizar som ao receber mensagem');

  // 3. Deduplicação da mesma conversa (+2 msgs) + throttle de som (<1200ms não dispara novamente)
  nowMs += 400;
  windowObj.notificacoes.receber({
    conversationId: 'cv_1',
    is_group: false,
    contact: { id: 'c1', nome: 'Maria', telefone: '5511999990001' },
    message: { type: 'audio', ptt: true, content: '' },
  });
  assert.equal(toastNotificacoes.children.length, 1);
  assert.match(toastNotificacoes.children[0].innerHTML, /\+2/);
  assert.match(toastNotificacoes.children[0].innerHTML, /Mensagem de voz/);
  assert.equal(soundCalls, callsAfterFirst, 'Throttle de 1200ms deve evitar som repetido em rajada');

  // 4. Grupo ignorado quando notifyGroups=false, exibido quando notifyGroups=true com sender_name e mídia
  windowObj.notificacoes.receber({
    conversationId: 'cv_grp',
    is_group: true,
    sender_name: 'Carlos',
    contact: { id: 'cg1', group_subject: 'Equipe JC', is_group: true },
    message: { type: 'document', media_name: 'contrato.pdf', content: '' },
  });
  assert.equal(toastNotificacoes.children.length, 1);

  nowMs += 1500;
  windowObj.notificacoes.toggleGroups(true);
  assert.equal(JSON.parse(storageMap.get('wpp_notif_prefs_v1')).notifyGroups, true);
  windowObj.notificacoes.receber({
    conversationId: 'cv_grp',
    is_group: true,
    sender_name: 'Carlos',
    contact: { id: 'cg1', group_subject: 'Equipe JC', is_group: true },
    message: { type: 'document', media_name: 'contrato.pdf', content: '' },
  });
  assert.equal(toastNotificacoes.children.length, 2);
  assert.match(toastNotificacoes.children[0].innerHTML, /Carlos: .*contrato\.pdf/);
  assert.ok(soundCalls > callsAfterFirst, 'Após 1200ms deve voltar a tocar som');

  // 5. Supressão quando já está visualizando exatamente aquela conversa com aba visível
  windowObj.app.secaoAtual = 'chat';
  windowObj.chat.conversaId = 'cv_active';
  windowObj.notificacoes.receber({
    conversationId: 'cv_active',
    is_group: false,
    contact: { id: 'c_act', nome: 'Ativo' },
    message: { type: 'image', content: '' },
  });
  assert.equal(toastNotificacoes.children.length, 2);

  // 6. Limite de 4 toasts simultâneos (5ª conversa dispensa a mais antiga)
  windowObj.app.secaoAtual = 'caixa';
  for (const id of ['cv_3', 'cv_4', 'cv_5']) {
    nowMs += 400;
    windowObj.notificacoes.receber({
      conversationId: id,
      is_group: false,
      contact: { id: 'c_' + id, nome: 'Contato ' + id },
      message: { type: 'sticker', content: '' },
    });
  }
  const activeToasts = toastNotificacoes.children.filter((el) => !el.classList.contains('jc-toast-leaving'));
  assert.equal(activeToasts.length, 4);

  // 7. Clique em abrirConversa (sucesso + erro 403/404 tratado sem unhandled rejection)
  await windowObj.notificacoes.abrirConversa('cv_1');
  assert.equal(openedChats.length, 1);
  assert.equal(openedChats[0].id, 'cv_1');
  assert.equal(shownSections[shownSections.length - 1], 'chat');

  apiResponder = async () => {
    const err = new Error('Sem permissão');
    err.status = 403;
    throw err;
  };
  await windowObj.notificacoes.abrirConversa('cv_3');
  assert.equal(windowObj.notificacoes._naoLidas.has('cv_3'), false);

  // 8. Degradação segura sem AudioContext e com localStorage bloqueado
  {
    const { sandbox: sb2, windowObj: w2 } = createDomSandbox({}, {
      localStorage: {
        getItem() { throw new Error('SecurityError'); },
        setItem() { throw new Error('SecurityError'); },
      },
    });
    loadFrontendScript(sb2, 'notifications.js');
    w2.notificacoes.init();
    w2.notificacoes.toggleSound(false);
    w2.notificacoes.tocarSom(true);
    assert.equal(w2.notificacoes.getPrefs().soundEnabled, false);
  }
});

test('socket.js, app.js e chat.js integram notification:message e limpeza de não lidas', () => {
  const socketSrc = readPublic('js/socket.js');
  const appSrc = readPublic('js/app.js');
  const chatSrc = readPublic('js/chat.js');

  assert.match(socketSrc, /'notification:message'/);
  assert.match(appSrc, /window\.notificacoes\s*&&\s*window\.notificacoes\.init\(\)/);
  assert.match(appSrc, /'notification:message'/);
  assert.match(appSrc, /notificacoes\.receber/);
  assert.match(chatSrc, /notificacoes\.marcarComoLida/);
});

test('contatos: drawer completo de perfil (individual + grupo somente leitura) e envio direto via POST /api/conversations/open', async () => {
  const html = readPublic('app.html');
  for (const id of [
    'drawerPerfilContatoOverlay',
    'drawerPerfilContato',
    'contatoDrawerAvatar',
    'contatoDrawerBizBox',
    'cEditIndividualFields',
    'cEditNome',
    'cEditTelefone',
    'cEditEmail',
    'cEditEmpresa',
    'cEditDepto',
    'cEditNotas',
    'drawerContatoMsg',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `app.html deve conter #${id}`);
  }

  const tabelaContatos = createFakeElement('tbody', { id: 'tabelaContatos' });
  const tabelaContatosGrupos = createFakeElement('tbody', { id: 'tabelaContatosGrupos' });
  const drawerOverlay = createFakeElement('div', { id: 'drawerPerfilContatoOverlay', classes: ['hidden'] });
  const drawer = createFakeElement('aside', { id: 'drawerPerfilContato', classes: ['hidden'] });
  const contatoDrawerAvatar = createFakeElement('div', { id: 'contatoDrawerAvatar' });
  const contatoDrawerTitulo = createFakeElement('div', { id: 'contatoDrawerTitulo' });
  const contatoDrawerNomeTopo = createFakeElement('div', { id: 'contatoDrawerNomeTopo' });
  const contatoDrawerSubtitulo = createFakeElement('div', { id: 'contatoDrawerSubtitulo' });
  const contatoDrawerBizBox = createFakeElement('div', { id: 'contatoDrawerBizBox', classes: ['hidden'] });
  const cEditIndividualFields = createFakeElement('div', { id: 'cEditIndividualFields' });
  const cEditNome = createFakeElement('input', { id: 'cEditNome' });
  const cEditTelefone = createFakeElement('input', { id: 'cEditTelefone' });
  const cEditEmail = createFakeElement('input', { id: 'cEditEmail' });
  const cEditEmpresa = createFakeElement('input', { id: 'cEditEmpresa' });
  const cEditDepto = createFakeElement('select', { id: 'cEditDepto' });
  const cEditNotas = createFakeElement('textarea', { id: 'cEditNotas' });
  const drawerContatoMsg = createFakeElement('p', { id: 'drawerContatoMsg' });
  const contatosSyncMsg = createFakeElement('p', { id: 'contatosSyncMsg' });
  const inputMsg = createFakeElement('input', { id: 'inputMsg' });

  const calls = [];
  const openedChats = [];
  const shownSections = [];
  let failOpenWith403 = false;

  const sampleInd = {
    id: 'c_ind_1',
    nome: 'Loja JC',
    telefone: '5511988881111',
    wa_id: '5511988881111',
    email: 'contato@jc.com',
    empresa: 'JC Informática',
    departamento_id: 'suporte',
    anotacoes: 'Cliente VIP',
    is_group: false,
    is_business: true,
    business_name: 'Loja JC Oficial',
    business_category: 'Informática',
  };
  const sampleGrp = {
    id: 'c_grp_1',
    nome: 'Equipe Interna',
    group_subject: 'Equipe Interna',
    wa_id: '120363999@g.us',
    wa_jid: '120363999@g.us',
    is_group: true,
    participants_count: 8,
    departamento_id: 'atendimento',
    anotacoes: 'Grupo de avisos',
  };

  const { sandbox, windowObj } = createDomSandbox({
    tabelaContatos,
    tabelaContatosGrupos,
    drawerPerfilContatoOverlay: drawerOverlay,
    drawerPerfilContato: drawer,
    contatoDrawerAvatar,
    contatoDrawerTitulo,
    contatoDrawerNomeTopo,
    contatoDrawerSubtitulo,
    contatoDrawerBizBox,
    cEditIndividualFields,
    cEditNome,
    cEditTelefone,
    cEditEmail,
    cEditEmpresa,
    cEditDepto,
    cEditNotas,
    drawerContatoMsg,
    contatosSyncMsg,
    inputMsg,
  });

  windowObj.api = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body });
    if (url === '/api/contacts') return { contacts: [sampleInd, sampleGrp] };
    if (url === '/api/contacts/c_ind_1' && (!opts.method || opts.method === 'GET')) return { contact: sampleInd };
    if (url === '/api/contacts/c_grp_1' && (!opts.method || opts.method === 'GET')) return { contact: sampleGrp };
    if (url === '/api/departments') return { departments: [{ id: 'atendimento', nome: 'Atendimento' }, { id: 'suporte', nome: 'Suporte' }] };
    if (url.startsWith('/api/contacts/') && opts.method === 'PUT') return { contact: { id: 'ok', ...opts.body } };
    if (url === '/api/conversations/open' && opts.method === 'POST') {
      if (failOpenWith403) {
        const err = new Error('Esta conversa está em atendimento em outro setor ou com outro atendente.');
        err.status = 403;
        throw err;
      }
      return { conversation: { id: 'cv_open_1', contact_id: opts.body.contact_id, is_group: opts.body.contact_id === 'c_grp_1' }, created: true };
    }
    return {};
  };
  windowObj.app = { mostrarSecao: (s) => shownSections.push(s) };
  windowObj.chat = { abrir: async (cv) => openedChats.push(cv) };

  loadFrontendScript(sandbox, 'chat-helpers.js');
  loadFrontendScript(sandbox, 'contacts.js');

  await windowObj.contatos.carregar();
  assert.match(tabelaContatos.innerHTML, /contatos\.enviarMensagemIdx\(0\)/);
  assert.match(tabelaContatos.innerHTML, /contatos\.editarIdx\(0\)/);
  assert.doesNotMatch(tabelaContatos.innerHTML, /Ver atendimentos/);
  assert.doesNotMatch(tabelaContatos.innerHTML, /onclick="[^"]*c_ind_1/);
  assert.match(tabelaContatosGrupos.innerHTML, /contatos\.editarGrupoIdx\(0\)/);
  assert.match(tabelaContatosGrupos.innerHTML, /contatos\.abrirGrupoIdx\(0\)/);

  // Abrir drawer de contato individual (Business) e salvar
  await windowObj.contatos.editarIdx(0);
  assert.equal(drawer.classList.contains('hidden'), false);
  assert.equal(drawerOverlay.classList.contains('hidden'), false);
  assert.equal(contatoDrawerBizBox.classList.contains('hidden'), false);
  assert.match(contatoDrawerBizBox.innerHTML, /Informática/);
  assert.equal(cEditNome.readOnly, false);
  assert.equal(cEditIndividualFields.classList.contains('hidden'), false);
  assert.equal(cEditNotas.value, 'Cliente VIP');

  cEditNotas.value = 'Nota atualizada';
  await windowObj.contatos.salvarDrawer();
  const putInd = calls.find((c) => c.method === 'PUT' && c.url === '/api/contacts/c_ind_1');
  assert.ok(putInd);
  assert.equal(putInd.body.nome, 'Loja JC');
  assert.equal(putInd.body.anotacoes, 'Nota atualizada');

  // Enviar mensagem pelo botão do drawer -> POST /api/conversations/open -> abre chat + foca inputMsg
  await windowObj.contatos.enviarMensagemDoDrawer();
  assert.equal(drawer.classList.contains('hidden'), true);
  assert.equal(openedChats.length, 1);
  assert.equal(openedChats[0].id, 'cv_open_1');
  assert.equal(shownSections[shownSections.length - 1], 'chat');
  assert.equal(inputMsg.focused, true);

  // Abrir drawer de grupo -> nome oficial somente leitura, campos individuais ocultos, PUT sem nome
  await windowObj.contatos.editarGrupoIdx(0);
  assert.equal(cEditNome.readOnly, true);
  assert.equal(cEditNome.value, 'Equipe Interna');
  assert.equal(cEditIndividualFields.classList.contains('hidden'), true);
  cEditNotas.value = 'Notas do grupo';
  await windowObj.contatos.salvarDrawer();
  const putGrp = calls.find((c) => c.method === 'PUT' && c.url === '/api/contacts/c_grp_1');
  assert.ok(putGrp);
  assert.equal('nome' in putGrp.body, false, 'PUT de grupo não pode sobrescrever nome oficial do grupo');
  assert.equal(putGrp.body.anotacoes, 'Notas do grupo');

  // Erro 403 ao enviar mensagem com drawer aberto -> exibe no drawer; com drawer fechado -> exibe no topo da página
  failOpenWith403 = true;
  await windowObj.contatos.enviarMensagemDoDrawer();
  assert.match(drawerContatoMsg.textContent, /outro setor|atendente/i);

  windowObj.contatos.fecharDrawer();
  await windowObj.contatos.enviarMensagemIdx(0);
  assert.match(contatosSyncMsg.textContent, /outro setor|atendente/i);
});

test('review fixes: hover-pause em toast agrupado, ordem mostrarSecao->chat.abrir e preservação de departamento/edição no drawer de contatos', async () => {
  // 1. Hover-pause em toast agrupado + ordem mostrarSecao('chat') antes de chat.abrir
  {
    const toastNotificacoes = createFakeElement('div', { id: 'toastNotificacoes' });
    const badgeNaoLidas = createFakeElement('button', { id: 'badgeNaoLidas', classes: ['hidden'] });
    const timers = [];
    const callOrder = [];

    const { sandbox, windowObj, document } = createDomSandbox({ toastNotificacoes, badgeNaoLidas }, {
      requestAnimationFrame: (fn) => fn(),
      setTimeout: (fn, ms) => {
        const t = { id: timers.length + 1, fn, ms, cleared: false };
        timers.push(t);
        return t.id;
      },
      clearTimeout: (id) => {
        const t = timers.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
    });
    document.visibilityState = 'visible';
    windowObj.api = async () => ({ conversation: { id: 'cv_hover' } });
    windowObj.app = {
      secaoAtual: 'caixa',
      mostrarSecao: (s) => { callOrder.push(`mostrarSecao:${s}`); windowObj.app.secaoAtual = s; },
    };
    windowObj.chat = {
      conversaId: null,
      abrir: async (cv) => { callOrder.push(`chat.abrir:${cv.id}`); windowObj.chat.conversaId = cv.id; },
    };

    loadFrontendScript(sandbox, 'chat-helpers.js');
    loadFrontendScript(sandbox, 'notifications.js');
    windowObj.notificacoes.init();

    windowObj.notificacoes.receber({
      conversationId: 'cv_hover',
      is_group: false,
      contact: { id: 'c1', nome: 'Maria' },
      message: { type: 'text', content: 'Msg 1' },
    });
    // Exibe a 2ª diretamente (simulando intervalo normal > STAGGER_MS) para testar posição durante hover
    windowObj.notificacoes.exibirToast({
      conversationId: 'cv_other',
      is_group: false,
      contact: { id: 'c2', nome: 'Pedro' },
      message: { type: 'text', content: 'Outra' },
    });
    const hoveredCard = toastNotificacoes.children.find((el) => el.getAttribute('data-toast-conv-id') === 'cv_hover');
    assert.ok(hoveredCard);
    const idxBeforeHover = toastNotificacoes.children.indexOf(hoveredCard);

    await hoveredCard.trigger('mouseenter');
    assert.equal(hoveredCard.classList.contains('jc-toast-paused'), true);
    const timersBeforeBurst = timers.length;

    // 2ª mensagem para o card em hover NÃO pode reagendar timer nem mover o card da posição
    windowObj.notificacoes.receber({
      conversationId: 'cv_hover',
      is_group: false,
      contact: { id: 'c1', nome: 'Maria' },
      message: { type: 'text', content: 'Msg 2 durante hover' },
    });
    assert.equal(timers.length, timersBeforeBurst, 'Toast pausado em hover não deve agendar timer ao agrupar mensagem');
    assert.equal(toastNotificacoes.children.indexOf(hoveredCard), idxBeforeHover, 'Toast pausado não deve mudar de posição sob o cursor');
    assert.match(hoveredCard.innerHTML, /Msg 2 durante hover/);

    // Ao sair do hover, agenda nova contagem cheia de 5500ms
    await hoveredCard.trigger('mouseleave');
    assert.equal(hoveredCard.classList.contains('jc-toast-paused'), false);
    assert.equal(timers.length, timersBeforeBurst + 1);
    assert.equal(timers[timers.length - 1].ms, 5500);

    // Clique abre chat chamando mostrarSecao('chat') ANTES de chat.abrir
    await windowObj.notificacoes.abrirConversa('cv_hover');
    assert.deepEqual(callOrder, ['mostrarSecao:chat', 'chat.abrir:cv_hover']);
  }

  // 2. contacts.js: falha de /api/departments não zera departamento_id, edição antes do fetch não é sobrescrita e mostrarSecao vem antes de chat.abrir
  {
    const tabelaContatos = createFakeElement('tbody', { id: 'tabelaContatos' });
    const drawerOverlay = createFakeElement('div', { id: 'drawerPerfilContatoOverlay', classes: ['hidden'] });
    const drawer = createFakeElement('aside', { id: 'drawerPerfilContato', classes: ['hidden'] });
    const cEditNome = createFakeElement('input', { id: 'cEditNome' });
    const cEditDepto = createFakeElement('select', { id: 'cEditDepto' });
    const cEditNotas = createFakeElement('textarea', { id: 'cEditNotas' });
    const drawerContatoMsg = createFakeElement('p', { id: 'drawerContatoMsg' });
    const inputMsg = createFakeElement('input', { id: 'inputMsg' });

    const putCalls = [];
    const callOrder = [];
    let resolveContactFetch;
    const contactFetchPromise = new Promise((resolve) => { resolveContactFetch = resolve; });

    const { sandbox, windowObj } = createDomSandbox({
      tabelaContatos,
      drawerPerfilContatoOverlay: drawerOverlay,
      drawerPerfilContato: drawer,
      cEditNome,
      cEditDepto,
      cEditNotas,
      drawerContatoMsg,
      inputMsg,
    });

    windowObj.api = async (url, opts = {}) => {
      if (url === '/api/contacts') {
        return { contacts: [{ id: 'c_dept', nome: 'Ana', departamento_id: 'suporte', anotacoes: 'Antiga', is_group: false }] };
      }
      if (url === '/api/contacts/c_dept' && (!opts.method || opts.method === 'GET')) {
        return contactFetchPromise;
      }
      if (url === '/api/departments') {
        throw new Error('Falha temporária de departamentos');
      }
      if (url === '/api/contacts/c_dept' && opts.method === 'PUT') {
        putCalls.push(opts.body);
        return { contact: { id: 'c_dept', ...opts.body } };
      }
      if (url === '/api/conversations/open' && opts.method === 'POST') {
        return { conversation: { id: 'cv_c1' } };
      }
      return {};
    };
    windowObj.app = { mostrarSecao: (s) => callOrder.push(`mostrarSecao:${s}`) };
    windowObj.chat = { abrir: async (cv) => callOrder.push(`chat.abrir:${cv.id}`) };

    loadFrontendScript(sandbox, 'chat-helpers.js');
    loadFrontendScript(sandbox, 'contacts.js');
    await windowObj.contatos.carregar();

    // Inicia abertura do drawer (GET /api/contacts/c_dept ainda pendente)
    const openPromise = windowObj.contatos.editarIdx(0);
    // Usuário já começa a digitar nota antes do fetch terminar
    cEditNotas.value = 'Nota digitada rápido';
    await cEditNotas.trigger('input');

    // Agora fetch do contato resolve com anotação antiga e /api/departments falhou
    resolveContactFetch({ contact: { id: 'c_dept', nome: 'Ana', departamento_id: 'suporte', anotacoes: 'Antiga', is_group: false } });
    await openPromise;

    assert.equal(cEditNotas.value, 'Nota digitada rápido', 'Fetch atrasado não pode sobrescrever campo editado pelo usuário');

    // Salvar sem departamentos carregados NÃO pode enviar departamento_id: null
    await windowObj.contatos.salvarDrawer();
    assert.equal(putCalls.length, 1);
    assert.equal('departamento_id' in putCalls[0], false, 'Sem /api/departments carregado, departamento_id deve ser omitido no PUT');
    assert.equal(putCalls[0].anotacoes, 'Nota digitada rápido');

    // Enviar mensagem chama mostrarSecao('chat') antes de chat.abrir
    await windowObj.contatos.enviarMensagemDoDrawer();
    assert.deepEqual(callOrder, ['mostrarSecao:chat', 'chat.abrir:cv_c1']);
  }
});

test('notificações sequenciais lentas (stagger + blur suave) e badge glowing de não visualizadas na Caixa/Grupos', async () => {
  const css = readPublic('css/style.css');
  assert.match(css, /\.jc-toast-enter\s*\{[\s\S]*?filter:\s*blur\(14px\)/);
  assert.match(css, /\.jc-toast-visible\s*\{[\s\S]*?720ms/);
  assert.match(css, /\.jc-toast-leaving\s*\{[\s\S]*?520ms/);
  assert.match(css, /@keyframes\s+jcUnreadGlow/);
  assert.match(css, /\.badge-unread-glow\s*\{[\s\S]*?jcUnreadGlow/);
  assert.match(css, /\.conversa-item\.has-unread/);

  // 1. Stagger sequencial em notifications.js quando múltiplas notificações chegam juntas
  {
    const toastNotificacoes = createFakeElement('div', { id: 'toastNotificacoes' });
    const badgeNaoLidas = createFakeElement('button', { id: 'badgeNaoLidas', classes: ['hidden'] });
    const scheduled = [];
    let nowMs = 50000;
    const FakeDate = class extends Date {
      static now() { return nowMs; }
    };

    const { sandbox, windowObj, document } = createDomSandbox({ toastNotificacoes, badgeNaoLidas }, {
      Date: FakeDate,
      requestAnimationFrame: (fn) => fn(),
      setTimeout: (fn, ms) => {
        const entry = { id: scheduled.length + 1, fn, ms, cleared: false };
        scheduled.push(entry);
        return entry.id;
      },
      clearTimeout: (id) => {
        const t = scheduled.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
    });
    document.visibilityState = 'visible';
    windowObj.app = { secaoAtual: 'dashboard' };
    windowObj.chat = { conversaId: null };

    loadFrontendScript(sandbox, 'chat-helpers.js');
    loadFrontendScript(sandbox, 'notifications.js');
    windowObj.notificacoes.init();

    // 3 notificações distintas chegam no mesmo instante -> 1ª aparece já, 2ª e 3ª entram em sequência escalonada
    windowObj.notificacoes.receber({ conversationId: 'seq_1', is_group: false, unread_count: 1, contact: { id: 'c1', nome: 'Um' }, message: { type: 'text', content: 'Oi 1' } });
    windowObj.notificacoes.receber({ conversationId: 'seq_2', is_group: false, unread_count: 2, contact: { id: 'c2', nome: 'Dois' }, message: { type: 'text', content: 'Oi 2' } });
    windowObj.notificacoes.receber({ conversationId: 'seq_3', is_group: false, unread_count: 1, contact: { id: 'c3', nome: 'Três' }, message: { type: 'text', content: 'Oi 3' } });

    assert.equal(toastNotificacoes.children.length, 1, '1ª notificação aparece imediatamente');
    const staggerTimers = scheduled.filter((t) => !t.cleared && t.ms >= 250 && t.ms <= 1000);
    assert.ok(staggerTimers.length >= 2, '2ª e 3ª notificações devem ser agendadas em sequência suave');
    assert.ok(staggerTimers[1].ms > staggerTimers[0].ms, 'Cada notificação seguinte deve ter atraso maior que a anterior');

    // Executa fila sequencial
    staggerTimers.forEach((t) => t.fn());
    assert.equal(toastNotificacoes.children.length, 3, 'Após a fila sequencial, todas as 3 notificações aparecem');
    assert.equal(windowObj.notificacoes.getUnreadCount('seq_2'), 2);
  }

  // 2. conversations.js renderiza badge glowing de não lidas e não duplica o mesmo contato
  {
    const listaConversas = createFakeElement('div', { id: 'listaConversas' });
    const { sandbox, windowObj } = createDomSandbox({ listaConversas });
    windowObj.app = { usuario: { cargo_nivel: 3 } };
    windowObj.notificacoes = {
      getUnreadCount: (id) => (id === 'cv_u1' ? 4 : 0),
      sincronizarLista: () => {},
    };
    windowObj.api = async (url) => {
      if (url === '/api/departments') return { departments: [] };
      return {
        conversations: [
          { id: 'cv_u1', contact_id: 'c1', contato_nome: 'Sraudi', telefone: '559882248759', status: 'em_atendimento', unread_count: 3, ultimo_atendimento_em: 2000 },
          { id: 'cv_u1_old', contact_id: 'c1', contato_nome: 'Sraudi', telefone: '559882248759', status: 'resolvida', unread_count: 0, ultimo_atendimento_em: 1000 },
          { id: 'cv_read', contact_id: 'c2', contato_nome: 'Maria', telefone: '5511988887777', status: 'pendente', unread_count: 0, ultimo_atendimento_em: 1500 },
        ],
      };
    };

    loadFrontendScript(sandbox, 'chat-helpers.js');
    loadFrontendScript(sandbox, 'conversations.js');
    await windowObj.conversations.carregar();

    assert.equal(windowObj.conversations._lista.length, 2, 'Caixa deve deduplicar mesmo contato');
    assert.match(listaConversas.innerHTML, /has-unread/);
    assert.match(listaConversas.innerHTML, /badge-unread-glow/);
    assert.match(listaConversas.innerHTML, />4</);
  }

  // 3. socket.js, app.js e chat.js integram conversation:read e POST /api/conversations/:id/read
  const socketSrc = readPublic('js/socket.js');
  const appSrc = readPublic('js/app.js');
  const chatSrc = readPublic('js/chat.js');
  assert.match(socketSrc, /'conversation:read'/);
  assert.match(appSrc, /'conversation:read'/);
  assert.match(chatSrc, /\/read/);

  // Revisão de bugs semelhantes: conversation:deleted limpa deletedIds/grupos/dashboard e quickreplies invalida cache #painelRapido
  assert.match(appSrc, /deletedIds/);
  assert.match(readPublic('js/quickreplies.js'), /painelRapido/);
});
