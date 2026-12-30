'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '../..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const JS_DIR = path.join(PUBLIC_DIR, 'js');

const deviceView = require('../../src/utils/device-view');
const { auditAll } = require('../../scripts/audit-ui-integrity');

function httpRequest(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'GET',
      agent: false,
      headers: { Connection: 'close', ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, buffer: buf, text: buf.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function createFakeEl(tag = 'div', id = '', classes = [], attrs = {}) {
  const cls = new Set(classes);
  const attrMap = new Map(Object.entries(attrs));
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    value: '',
    checked: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    src: '',
    style: {},
    dataset: {},
    children: [],
    classList: {
      add: (...names) => names.forEach((n) => cls.add(n)),
      remove: (...names) => names.forEach((n) => cls.delete(n)),
      contains: (n) => cls.has(n),
      toggle: (n, force) => {
        if (force === undefined) {
          if (cls.has(n)) { cls.delete(n); return false; }
          cls.add(n); return true;
        }
        if (force) cls.add(n); else cls.delete(n);
        return Boolean(force);
      },
    },
    get className() { return [...cls].join(' '); },
    set className(v) {
      cls.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach((n) => cls.add(n));
    },
    getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
    setAttribute(k, v) { attrMap.set(k, String(v)); },
    removeAttribute(k) { attrMap.delete(k); },
    pause() {},
    load() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    focus() {},
    scrollTo() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  return el;
}

function createMobileSandbox() {
  const mobileHtml = fs.readFileSync(path.join(PUBLIC_DIR, 'mobile.html'), 'utf8');
  const elements = new Map();
  const sections = [];
  const navBtns = [];
  const adminOnlyEls = [];
  const statusChips = [];

  // Registra todos os IDs reais de mobile.html no DOM simulado
  const idTagRe = /<([a-z0-9]+)\b([^>]*)\bid\s*=\s*["']([^"']+)["']([^>]*)>/gi;
  let m;
  while ((m = idTagRe.exec(mobileHtml)) !== null) {
    const tag = m[1];
    const fullAttrs = (m[2] || '') + ' ' + (m[4] || '');
    const id = m[3];
    const clsMatch = fullAttrs.match(/\bclass\s*=\s*["']([^"']+)["']/i);
    const classes = clsMatch ? clsMatch[1].split(/\s+/).filter(Boolean) : [];
    const attrs = {};
    const dataStatus = fullAttrs.match(/\bdata-status\s*=\s*["']([^"']*)["']/i);
    if (dataStatus) attrs['data-status'] = dataStatus[1];
    if (/data-mobile-admin-only\s*=\s*["']true["']/i.test(fullAttrs)) attrs['data-mobile-admin-only'] = 'true';

    const el = createFakeEl(tag, id, classes, attrs);
    elements.set(id, el);
    if (classes.includes('secao')) sections.push(el);
    if (classes.includes('m-nav-btn')) navBtns.push(el);
    if (attrs['data-mobile-admin-only'] === 'true') adminOnlyEls.push(el);
  }

  // Chips de status
  for (const st of ['', 'pendente', 'aguardando_resposta', 'em_triagem', 'em_atendimento', 'resolvida']) {
    statusChips.push(createFakeEl('button', '', st === '' ? ['m-chip', 'active'] : ['m-chip'], { 'data-status': st }));
  }

  const body = createFakeEl('body', '', ['mobile-body']);
  const document = {
    body,
    cookie: '',
    visibilityState: 'visible',
    addEventListener() {},
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return createFakeEl(tag); },
    querySelectorAll(sel) {
      if (sel === '.secao') return sections;
      if (sel === '.m-nav-btn') return navBtns;
      if (sel === '.nav-item') return [];
      if (sel === '[data-mobile-admin-only="true"]') return adminOnlyEls;
      if (sel === '#mFiltroStatusChips .m-chip') return statusChips;
      return [];
    },
  };

  const windowObj = {
    document,
    location: { pathname: '/mobile.html', href: '/mobile.html', search: '', replace(u) { this.href = u; }, assign(u) { this.href = u; } },
    addEventListener() {},
  };

  const sandbox = {
    window: windowObj,
    document,
    console: { log() {}, warn() {}, error() {} },
    alert() {},
    confirm: () => true,
    setTimeout: (fn) => { return { unref() {} }; },
    clearTimeout() {},
    setInterval: () => ({ unref() {} }),
    clearInterval() {},
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    Date,
    Promise,
    Set,
    Map,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Math,
    JSON,
    RegExp,
  };
  vm.createContext(sandbox);
  return { sandbox, windowObj, document, elements, statusChips, adminOnlyEls };
}

function loadJs(sandbox, file) {
  const src = fs.readFileSync(path.join(JS_DIR, file), 'utf8');
  vm.runInContext(src, sandbox, { filename: file });
}

// =====================================================================
// 1. Testes do utilitário backend src/utils/device-view.js
// =====================================================================

test('device-view: detecta User-Agent mobile vs desktop corretamente', () => {
  assert.equal(deviceView.isMobileUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'), true);
  assert.equal(deviceView.isMobileUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36'), true);
  assert.equal(deviceView.isMobileUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'), false);
  assert.equal(deviceView.isMobileUserAgent('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1'), false);
});

test('device-view: aplica restrição estrita por User-Agent ignorando query ?view e cookie jc_view', () => {
  const mobileUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148';
  const desktopUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0';

  assert.equal(deviceView.resolveEntryHtmlFile({ headers: { 'user-agent': mobileUa } }), 'mobile.html');
  assert.equal(deviceView.resolveEntryHtmlFile({ headers: { 'user-agent': desktopUa } }), 'app.html');
  // Mesmo tentando forçar desktop via cookie ou query, celular permanece restrito a mobile.html
  assert.equal(deviceView.resolveEntryHtmlFile({ headers: { 'user-agent': mobileUa }, cookies: { jc_view: 'desktop' } }), 'mobile.html');
  assert.equal(deviceView.resolveEntryHtmlFile({ headers: { 'user-agent': mobileUa }, query: { view: 'desktop' } }), 'mobile.html');
  // Mesmo tentando forçar mobile via cookie ou query, desktop permanece restrito a app.html
  assert.equal(deviceView.resolveEntryHtmlFile({ headers: { 'user-agent': desktopUa }, cookies: { jc_view: 'mobile' } }), 'app.html');
  assert.equal(deviceView.resolveEntryHtmlFile({ headers: { 'user-agent': desktopUa }, query: { view: 'mobile' } }), 'app.html');
});

// =====================================================================
// 2. Testes de Integração HTTP em src/server.js (Restrição Estrita + Assets)
// =====================================================================

test('HTTP Express: GET / serve tela do dispositivo e GET /app.html bloqueia Mobile com 302 -> /mobile.html', async () => {
  const { app } = require('../../src/server');
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();

  try {
    const mobileUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148';
    const desktopUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0 Safari/537.36';

    const mobileRes = await httpRequest(port, '/', { 'User-Agent': mobileUa });
    assert.equal(mobileRes.status, 200);
    assert.match(mobileRes.text, /Central de Atendimentos JC — Mobile/);
    assert.match(mobileRes.text, /id="mobileBottomNav"/);
    assert.doesNotMatch(mobileRes.text, /btnSwitchToDesktop/);

    const desktopRes = await httpRequest(port, '/', { 'User-Agent': desktopUa });
    assert.equal(desktopRes.status, 200);
    assert.match(desktopRes.text, /id="sidebar"/);
    assert.doesNotMatch(desktopRes.text, /id="mobileBottomNav"/);
    assert.doesNotMatch(desktopRes.text, /btnSwitchToMobile/);

    // Celular tentando acessar /app.html diretamente (mesmo com cookie/query) recebe 302 -> /mobile.html
    const blockedAppRes = await httpRequest(port, '/app.html?view=desktop', {
      'User-Agent': mobileUa,
      Cookie: 'jc_view=desktop',
    });
    assert.equal(blockedAppRes.status, 302);
    assert.equal(blockedAppRes.headers.location, '/mobile.html');

    // Celular em GET / com cookie jc_view=desktop continua recebendo mobile.html
    const mobileWithCookie = await httpRequest(port, '/', {
      'User-Agent': mobileUa,
      Cookie: 'jc_view=desktop',
    });
    assert.equal(mobileWithCookie.status, 200);
    assert.match(mobileWithCookie.text, /id="mobileBottomNav"/);

    // Assets da logomarca oficial (futuralogo) + favicons PNG + manifest PWA + mobile.css
    for (const asset of ['/assets/logo-ninja.png', '/assets/logo-ninja-192.png', '/assets/logo-ninja-maskable.png', '/assets/favicon-32.png', '/assets/favicon-64.png', '/assets/apple-touch-icon.png']) {
      const res = await httpRequest(port, asset);
      assert.equal(res.status, 200, `${asset} deve ser servido`);
      assert.equal(res.buffer.subarray(0, 4).toString('hex'), '89504e47', `${asset} deve ter assinatura binária PNG válida`);
    }

    const svgRes = await httpRequest(port, '/assets/logo-ninja.svg');
    assert.notEqual(svgRes.headers['content-type'] || '', 'image/svg+xml', 'Logomarca antiga em SVG não deve mais existir');

    const manifestRes = await httpRequest(port, '/manifest.json');
    assert.equal(manifestRes.status, 200);
    const manifest = JSON.parse(manifestRes.text);
    assert.equal(manifest.start_url, '/mobile.html');
    assert.equal(manifest.theme_color, '#080B14');
    assert.ok(manifest.icons.some((i) => i.src === '/assets/logo-ninja.png'));
    assert.ok(manifest.icons.some((i) => i.src === '/assets/logo-ninja-maskable.png' && i.purpose === 'maskable'));

    const mobileCssRes = await httpRequest(port, '/css/mobile.css');
    assert.equal(mobileCssRes.status, 200);
    assert.match(mobileCssRes.text, /\.m-bottom-nav/);
  } finally {
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    await new Promise((resolve) => srv.close(resolve));
  }
});

// =====================================================================
// 3. Testes do public/js/view-switcher.js (Restrição Estrita & Anti-loop)
// =====================================================================

test('view-switcher.js: restringe Mobile a /mobile.html e Desktop a /app.html sem troca manual e com guarda anti-loop', () => {
  const store = new Map([['jc_view_mode', 'desktop']]);
  const sess = new Map();
  const replaced = [];

  const createSwitcherCtx = ({ width = 1280, ua = null } = {}) => {
    const document = { cookie: 'jc_view=desktop' };
    const windowObj = {
      innerWidth: width,
      matchMedia: (q) => ({ matches: width <= 820 && q.includes('820px') }),
      addEventListener() {},
      location: {
        search: '?view=desktop',
        href: '/app.html',
        replace(u) { replaced.push(u); this.href = u; },
      },
    };
    const sandbox = {
      window: windowObj,
      document,
      navigator: { userAgent: ua || (width <= 820 ? 'iPhone Mobile' : 'Windows NT Chrome') },
      localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
      },
      sessionStorage: {
        getItem: (k) => (sess.has(k) ? sess.get(k) : null),
        setItem: (k, v) => sess.set(k, String(v)),
      },
      setTimeout,
      clearTimeout,
      Date,
      RegExp,
    };
    vm.createContext(sandbox);
    loadJs(sandbox, 'view-switcher.js');
    return { switcher: windowObj.viewSwitcher, document };
  };

  // 1. Celular (mesmo com cookie/localStorage antigo 'desktop' e ?view=desktop) é redirecionado para /mobile.html
  {
    const { switcher } = createSwitcherCtx({ width: 390 });
    assert.equal(typeof switcher.switchTo, 'undefined', 'Não deve expor troca manual switchTo');
    assert.equal(switcher.getTargetUrl(), '/mobile.html');
    assert.equal(switcher.enforceView('desktop'), true);
    assert.equal(replaced[replaced.length - 1], '/mobile.html');
    assert.equal(store.has('jc_view_mode'), false, 'Deve limpar resquício antigo de jc_view_mode');

    // Segunda chamada imediata (< 2s) é bloqueada pela guarda anti-loop
    assert.equal(switcher.enforceView('desktop'), false);
  }

  // 2. Celular em modo paisagem (width 844 > 820, mas UA Mobile) continua restrito a /mobile.html
  {
    sess.clear();
    const { switcher } = createSwitcherCtx({ width: 844, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Mobile/15E148' });
    assert.equal(switcher.detectMobileDevice(), true);
    assert.equal(switcher.enforceView('desktop'), true);
    assert.equal(replaced[replaced.length - 1], '/mobile.html');
  }

  // 3. Desktop normal (1440px, UA Desktop) tentando abrir /mobile.html é redirecionado para /app.html
  {
    sess.clear();
    const { switcher } = createSwitcherCtx({ width: 1440, ua: 'Windows NT Chrome' });
    assert.equal(switcher.detectMobileDevice(), false);
    assert.equal(switcher.enforceView('mobile'), true);
    assert.equal(replaced[replaced.length - 1], '/app.html');
    assert.equal(switcher.enforceView('desktop'), false);
  }
});

// =====================================================================
// 4. Testes comportamentais em VM sobre o DOM real de public/mobile.html
// =====================================================================

test('mobile.html + app.js + mobile-ui.js: aplica RBAC corretamente (Admin vs Atendente)', async () => {
  // Caso 1: Atendente (cargo_nivel = 1) -> oculta grupo admin no Drawer Mais
  {
    const { sandbox, windowObj, elements, adminOnlyEls } = createMobileSandbox();
    loadJs(sandbox, 'mobile-ui.js');
    loadJs(sandbox, 'app.js');
    windowObj.app.usuario = { id: 'u1', nome: 'Ana', cargo_nome: 'Atendente', cargo_nivel: 1 };
    windowObj.app.renderShell();

    assert.equal(elements.get('mobileMoreAdminGroup').classList.contains('hidden'), true);
    assert.ok(adminOnlyEls.length >= 7);
    adminOnlyEls.forEach((el) => assert.equal(el.classList.contains('hidden'), true));
    assert.equal(elements.get('mobileMoreUser').textContent, 'Ana · Atendente');
  }

  // Caso 2: Admin (cargo_nivel = 3) -> libera grupo admin
  {
    const { sandbox, windowObj, elements, adminOnlyEls } = createMobileSandbox();
    loadJs(sandbox, 'mobile-ui.js');
    loadJs(sandbox, 'app.js');
    windowObj.app.usuario = { id: 'u2', nome: 'Admin', cargo_nome: 'Administrador', cargo_nivel: 3 };
    windowObj.app.renderShell();

    assert.equal(elements.get('mobileMoreAdminGroup').classList.contains('hidden'), false);
    adminOnlyEls.forEach((el) => assert.equal(el.classList.contains('hidden'), false));
  }
});

test('mobile.html + chat.js + ai-copilot.js + mobile-ui.js: fluxo completo Chat + Bottom Sheet IA + Áudio Híbrido', async () => {
  const { sandbox, windowObj, document, elements, statusChips } = createMobileSandbox();
  const apiCalls = [];

  windowObj.socketIO = {
    conectar() {},
    on() {},
    joinConversation() {},
    leaveConversation() {},
    sendPresence() {},
  };
  windowObj.notificacoes = {
    init() {},
    sincronizarLista() {},
    getUnreadCount: () => 0,
    marcarComoLida() {},
  };
  windowObj.api = async (url, opts = {}) => {
    apiCalls.push({ url, opts });
    if (url.startsWith('/api/conversations?')) {
      return {
        conversations: [{
          id: 'conv_m1',
          contact_id: 'ct_1',
          contato_nome: 'Carlos Silva',
          telefone: '5511999991234',
          status: 'pendente',
          channel: 'whatsapp',
          ultimo_atendimento_em: Date.now(),
        }],
      };
    }
    if (url === '/api/conversations/conv_m1') {
      return {
        conversation: {
          id: 'conv_m1',
          contact_id: 'ct_1',
          contato_nome: 'Carlos Silva',
          telefone: '5511999991234',
          status: 'pendente',
          channel: 'whatsapp',
        },
      };
    }
    if (url.startsWith('/api/messages?')) return { messages: [] };
    if (url === '/api/departments') return { departments: [{ id: 'atendimento', nome: 'Atendimento' }] };
    if (url === '/api/quick-replies') return { quick_replies: [] };
    if (url === '/api/ai/status') {
      return { status: { enabled: true, configured: true, tts_enabled: true, tts_hybrid_copyable: true, model: 'gemini-3.5-flash-lite' } };
    }
    if (url === '/api/ai/suggest') {
      return {
        text: 'Olá Carlos! Posso te ajudar agora mesmo. [[ROUTING_JSON]{"handoff_recommended":false}[[/ROUTING_JSON]]',
        model: 'gemini-3.5-flash-lite',
      };
    }
    if (url === '/api/ai/audio') {
      return {
        audio: { filename: 'tts-1.ogg', mime: 'audio/ogg; codecs=opus', url: '/api/uploads/tts-1.ogg', duration: 6, voice: 'Aoede' },
        transcript: 'Oi Carlos, já te enviei nossa chave PIX logo abaixo para facilitar!',
        copyable_text: 'PIX CNPJ: 12.345.678/0001-99',
        has_copyable_data: true,
        model: 'gemini-3.5-flash-lite',
        tts_model: 'gemini-3.8-flash-lite-tts',
      };
    }
    return { ok: true };
  };

  loadJs(sandbox, 'mobile-ui.js');
  loadJs(sandbox, 'app.js');
  loadJs(sandbox, 'conversations.js');
  loadJs(sandbox, 'chat.js');
  loadJs(sandbox, 'ai-copilot.js');
  loadJs(sandbox, 'whatsapp.js');

  windowObj.app.usuario = { id: 'admin', nome: 'Admin', cargo_nome: 'Administrador', cargo_nivel: 3 };
  windowObj.app.renderShell();
  windowObj.app.mostrarSecao('caixa');

  // 1. Chip de status sincroniza filtroStatus e dispara carga
  windowObj.mobileUI.selecionarStatus('pendente');
  assert.equal(elements.get('filtroStatus').value, 'pendente');
  assert.equal(statusChips.find((c) => c.getAttribute('data-status') === 'pendente').classList.contains('active'), true);

  // 2. Carrega lista e abre conversa -> entra no modo Chat Full-Screen (mobile-in-chat)
  await windowObj.conversations.carregar();
  await windowObj.conversations.abrirIdx(0);
  assert.equal(document.body.classList.contains('mobile-in-chat'), true);
  assert.equal(elements.get('chatCabecalhoNome').textContent, 'Carlos Silva');

  // 3. Abre Bottom Sheet de ações da conversa e ferramentas +
  windowObj.mobileUI.toggleChatActionsSheet(true);
  assert.equal(elements.get('mobileChatActionsSheet').classList.contains('hidden'), false);
  assert.equal(elements.get('mobileSheetBackdrop').classList.contains('hidden'), false);

  windowObj.mobileUI.toggleComposerToolsSheet(true);
  assert.equal(elements.get('mobileComposerToolsSheet').classList.contains('hidden'), false);
  assert.equal(elements.get('mobileChatActionsSheet').classList.contains('hidden'), true);

  // 4. Abre Bottom Sheet do Copiloto IA Humanizada -> sincroniza backdrop e fecha outros sheets
  await windowObj.aiCopilot.togglePainelChat();
  assert.equal(elements.get('painelCopilotoIA').classList.contains('hidden'), false);
  assert.equal(elements.get('mobileIaBackdrop').classList.contains('hidden'), false);
  assert.equal(elements.get('mobileComposerToolsSheet').classList.contains('hidden'), true);

  // 5. Gera sugestão de texto -> sanitizada sem [[ROUTING_JSON]]
  await windowObj.aiCopilot.executarNoChat('suggest');
  const txt = elements.get('iaChatResultText').textContent;
  assert.match(txt, /Olá Carlos!/);
  assert.doesNotMatch(txt, /ROUTING_JSON/);

  // 6. Gera Áudio com Gemini + Modo Híbrido no Mobile
  await windowObj.aiCopilot.executarAudioNoChat('suggest_audio');
  assert.equal(elements.get('iaChatAudioWrap').classList.contains('hidden'), false);
  assert.equal(elements.get('iaChatHybridBox').classList.contains('hidden'), false);
  assert.match(elements.get('iaChatHybridText').value, /PIX CNPJ/);

  // 7. Fecha Copiloto e volta para Caixa -> sai de mobile-in-chat
  windowObj.aiCopilot.fecharPainelChat();
  assert.equal(elements.get('painelCopilotoIA').classList.contains('hidden'), true);
  assert.equal(elements.get('mobileIaBackdrop').classList.contains('hidden'), true);

  windowObj.app.mostrarSecao('caixa');
  assert.equal(document.body.classList.contains('mobile-in-chat'), false);

  // 8. Status do WhatsApp sincroniza dots mobile
  windowObj.whatsapp.atualizarStatus({ status: 'conectado' });
  assert.equal(elements.get('mDotWaTop').classList.contains('is-online'), true);
  assert.equal(elements.get('mLabelWaTop').textContent, 'Online');
});

test('Balões mobile da IA: Repasse inicia em pílula slim, Autocomplete omite Tab, exclusividade mútua sem sobreposição e limite de 2 toasts', async () => {
  const { sandbox, windowObj, document, elements } = createMobileSandbox();
  windowObj.socketIO = { conectar() {}, on() {}, joinConversation() {}, leaveConversation() {}, sendPresence() {} };
  windowObj.api = async () => ({ ok: true });

  loadJs(sandbox, 'mobile-ui.js');
  loadJs(sandbox, 'chat.js');
  loadJs(sandbox, 'ai-copilot.js');
  loadJs(sandbox, 'notifications.js');

  const convComRepasse = {
    id: 'conv_brief_1',
    status: 'aguardando_resposta',
    departamento_id: 'atendimento',
    ai_briefing: {
      alert_type: 'unable_to_answer',
      alert_message: 'Cliente pediu orçamento personalizado de servidor.',
      summary: 'Consulta de servidor dedicado.',
      key_points: ['Servidor', 'Orçamento'],
      next_step: 'Enviar cotação comercial',
      suggested_department_id: 'vendas',
      suggested_department_name: 'Vendas',
      updated_at: Date.now(),
    },
  };
  windowObj.chat.conversaId = convComRepasse.id;
  windowObj.chat.conversaAtual = convComRepasse;

  // 1. Repasse no mobile inicia colapsado em barra slim (sem esmagar o chat)
  windowObj.aiCopilot.renderBriefing(convComRepasse);
  const briefEl = elements.get('iaBriefingPanel');
  assert.equal(briefEl.classList.contains('hidden'), false);
  assert.equal(briefEl.classList.contains('is-briefing-collapsed'), true);
  assert.match(briefEl.innerHTML, /m-brief-pill-row/);
  assert.match(briefEl.innerHTML, /Ver ▾/);

  // 2. Ao expandir Repasse, exibe todos os detalhes e ações (Encaminhar + Salvar nas notas)
  windowObj.aiCopilot.toggleBriefingCollapsed();
  assert.equal(briefEl.classList.contains('is-briefing-expanded'), true);
  assert.match(briefEl.innerHTML, /Consulta de servidor dedicado/);
  assert.match(briefEl.innerHTML, /Encaminhar p\/ Vendas/);
  assert.match(briefEl.innerHTML, /Salvar nas notas/);

  // 3. Exclusividade mútua: abrir Copiloto IA recolhe o Repasse expandido automaticamente (zero sobreposição)
  await windowObj.aiCopilot.togglePainelChat();
  assert.equal(elements.get('painelCopilotoIA').classList.contains('hidden'), false);
  assert.equal(briefEl.classList.contains('is-briefing-collapsed'), true);

  // 4. Abrir painel de respostas rápidas fecha Copiloto IA automaticamente
  windowObj.chat.toggleRapido();
  assert.equal(elements.get('painelRapido').classList.contains('hidden'), false);
  assert.equal(elements.get('painelCopilotoIA').classList.contains('hidden'), true);

  // 5. Autocomplete no mobile omite badge "Tab ↵" e mantém chips limpos
  windowObj.aiCopilot._acSugestoes = ['Olá! Já estou verificando para você.', 'Pode me passar o modelo?'];
  windowObj.aiCopilot._acIdx = 0;
  windowObj.aiCopilot._renderAutocomplete(false);
  const acHtml = elements.get('iaAutocompleteList').innerHTML;
  assert.match(acHtml, /Olá! Já estou verificando para você\./);
  assert.doesNotMatch(acHtml, /ia-ac-tab-tag|Tab ↵/);

  // 6. Limite de toasts no mobile: máximo 2 cards ativos (evita empilhar sobre a tela pequena)
  const toastContainer = elements.get('toastNotificacoes');
  toastContainer.prepend = (child) => { toastContainer.children.unshift(child); };
  toastContainer.appendChild = (child) => { toastContainer.children.push(child); };
  windowObj.notificacoes.init();
  windowObj.notificacoes.exibirToast({ conversationId: 'c1', contato_nome: 'Cliente 1', preview: 'Msg 1' });
  windowObj.notificacoes.exibirToast({ conversationId: 'c2', contato_nome: 'Cliente 2', preview: 'Msg 2' });
  windowObj.notificacoes.exibirToast({ conversationId: 'c3', contato_nome: 'Cliente 3', preview: 'Msg 3' });
  const activeToasts = Array.from(windowObj.notificacoes._toasts.values()).filter((t) => !t.leaving);
  assert.equal(activeToasts.length, 2, 'Mobile deve manter no máximo 2 toasts simultâneos');

  // 7. Verifica que mobile.css possui Design System de formulários, modais-as-sheets, balões slim e proteção anti-overflow de badges/textos
  const mobileCss = fs.readFileSync(path.join(PUBLIC_DIR, 'css', 'mobile.css'), 'utf8');
  assert.match(mobileCss, /\.m-brief-pill-row/);
  assert.match(mobileCss, /\.m-ia-sheet-footer/);
  assert.match(mobileCss, /#modalAutomacao > \.card/);
  assert.match(mobileCss, /\.mobile-body \.ia-ac-bubble/);
  assert.match(mobileCss, /\.mobile-body #chatStatusConv/);
  assert.match(mobileCss, /\.mobile-body #listaConversas \.conversa-item/);
  assert.match(mobileCss, /\.mobile-body #autoGradeHorarios label/);
});

// =====================================================================
// 5. Integridade Estrutural & Branding (Auditoria Tipo 1 integrada no Tipo 2)
// =====================================================================

test('Auditoria estrutural completa (audit-ui-integrity): 0 erros, 0 IDs duplicados, paridade total Desktop/Mobile e paleta Dark+Navy+Purple', () => {
  const report = auditAll();
  assert.equal(report.ok, true, `Erros na auditoria estrutural:\n${report.errors.join('\n')}`);
  assert.ok(report.parityChecked >= 300, `Esperado >= 300 contratos DOM verificados, obteve ${report.parityChecked}`);
  assert.equal(report.sectionsCount, 24, 'Desktop e Mobile devem possuir todas as 24 seções');

  const styleCss = fs.readFileSync(path.join(PUBLIC_DIR, 'css', 'style.css'), 'utf8');
  assert.match(styleCss, /--jc-navy:\s*#0D1630/i);
  assert.match(styleCss, /--jc-roxo:\s*#7138C8/i);
  assert.match(styleCss, /--jc-azul:\s*#2563EB/i);
  assert.match(styleCss, /\.jc-ninja-mark/);
});
