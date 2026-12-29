# Notificações Dark com Blur & Perfil/Mensagem Direta em Contatos — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implementar notificações em tempo real estilo dark glassmorphism com animação de desfoque, transição vertical suave e som discreto silenciável (filtradas por RBAC no servidor), além de evoluir a tela de Contatos com drawer completo de Perfil do Cliente/Grupo e envio direto de mensagem.

**Architecture:** `src/sockets/index.js` expõe `emitNotificationForConversation` reutilizando `usuarioTemAcessoConversa` para emitir `notification:message` somente a sockets autorizados, acionado por `src/wa.js` após automações em mensagens recebidas (`!isFromMe`). No frontend, `public/js/notifications.js` gerencia pilha de toasts dark com blur (`backdrop-filter` + `filter: blur` + `translateY`), agrupamento por conversa, som via Web Audio API, `#badgeNaoLidas` e preferências em `localStorage`. Para Contatos, `POST /api/conversations/open` unifica abertura/criação de conversas (auto-assumindo pendentes individuais e liberando `contacts.edit` para Atendentes), alimentando o drawer `#drawerPerfilContato` e o botão **Enviar mensagem** em `public/js/contacts.js`.

**Tech Stack:** Node.js, Express, Socket.IO, Baileys, Cloud Firestore (`src/db.js`), Vanilla JS SPA, Tailwind CDN + CSS customizado (`public/css/style.css`), Web Audio API, `node:test`.

**Spec:** [docs/superpowers/specs/2026-12-27-notifications-and-contacts-messaging-design.md](../specs/2026-12-27-notifications-and-contacts-messaging-design.md)

## Global Constraints

- Manter tema Dark Tech JC (`--bg-canvas: #0b0d11`, `--jc-grafite: #111318`, `--bg-elevated: #171a22`, `--jc-roxo: #7138C8`, `--jc-azul: #2563EB`, `--jc-gelo: #F5F5F7`) e zero novas bibliotecas externas.
- Nunca interpolar `.id` em atributos `onclick` no HTML gerado; usar índices de array ou `dataset` + event listeners.
- Sempre escapar conteúdo dinâmico com `escapeHtml` (incluindo `"` e `'`) e parâmetros de URL com `encodeURIComponent`.
- Toda classe CSS customizada que defina `display: flex` ou `display: grid` deve usar `:not(.hidden)` para que a classe `.hidden` do Tailwind sempre vença.
- Nenhuma nova consulta Firestore que exija índice composto.
- Manter retrocompatibilidade de `POST /api/conversations/group` (incluindo retorno `400 nao_e_grupo` para contatos individuais).
- Scripts frontend devem ser null-safe para o ambiente VM enxuto de `tests/unit/frontend-safety.test.js`.
- Comandos no shell Windows PowerShell 5.1: usar `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; npm.cmd ...` e `& "C:\Program Files\Git\cmd\git.exe" ...`.

## Review Focus

- **Sockets sem `user` ou `io.sockets` ausente:** `emitNotificationForConversation` deve pular sockets sem `socket.user` e retornar `0` sem lançar erro nem fazer broadcast global irrestrito (coberto na Task 1).
- **Rajada de mensagens da mesma conversa e corrida de remoção:** múltiplas mensagens seguidas para o mesmo `conversationId` (inclusive se o card anterior já estiver saindo) não podem duplicar toasts nem quebrar o DOM, e o som deve respeitar throttle mínimo de `1200ms` (coberto na Task 4).
- **Clique em toast de conversa excluída ou sem permissão (`403`/`404`):** `notificacoes.abrirConversa` deve capturar o erro silenciosamente, dispensar o toast obsoleto e limpar `#badgeNaoLidas` sem rejeição não tratada (coberto na Task 4).
- **Edição de perfil de grupo e abertura de conversa já atribuída a outro atendente:** `POST /api/conversations/open` deve bloquear com `403` quando a conversa aberta pertence a outro setor/atendente, e `contatos.salvarDrawer` em modo grupo NÃO deve enviar `nome` no `PUT /api/contacts/:id` para preservar o `group_subject` oficial (coberto nas Tasks 2 e 5).
- **Ambiente sem `AudioContext`, `localStorage` bloqueado ou elementos DOM opcionais ausentes:** `notifications.js` e `contacts.js` devem degradar sem lançar exceções (coberto nas Tasks 4 e 5).

---

## File Structure

- `src/sockets/index.js` — Helper `isGroupConversation`, `usuarioTemAcessoConversa` e `emitNotificationForConversation(io, conversation, payload)` exportados no módulo.
- `src/wa.js` — Emissão escopada de `notification:message` em `handleIncomingMessage` após `processIncomingEvent`, somente para `!isFromMe`.
- `src/db.js` — Inclusão de `'contacts.edit'` em `atendentePerms` e migração aditiva idempotente para `roles/atendente` em `seedRolesAndPermissions`.
- `src/routes/conversations.js` — Helper `openOrCreateConversationForContact`, novo endpoint `POST /api/conversations/open` e refatoração de `POST /api/conversations/group`.
- `public/css/style.css` — Estilos dark glassmorphism + blur + transição vertical para toasts, popover do sino e drawer de perfil de Contatos (com `:not(.hidden)` e `prefers-reduced-motion`).
- `public/app.html` — Container `#toastNotificacoes`, sino `#btnNotifPrefs` + `#popoverNotifPrefs`, `#badgeNaoLidas` clicável, `<script src="/js/notifications.js">`, e drawer `#drawerPerfilContatoOverlay` / `#drawerPerfilContato` substituindo `#modalContato`.
- `public/js/notifications.js` — Novo módulo `window.notificacoes` (toasts, blur/vertical lifecycle, agrupamento por conversa, Web Audio chime com throttle, `#badgeNaoLidas`, preferências em `localStorage`).
- `public/js/socket.js` — Encaminhamento do evento `notification:message`.
- `public/js/app.js` — Inicialização de `notificacoes.init()` e listeners `notification:message` / `conversation:deleted`.
- `public/js/chat.js` — Limpeza do unread em `chat.abrir` via `notificacoes.marcarComoLida`.
- `public/js/contacts.js` — Drawer completo de perfil (individual e grupo), atualização de foto do WhatsApp e envio direto via `POST /api/conversations/open`.
- `src/routes/backup.js` & `public/js/backup.js` — Endpoint `DELETE /api/backup/:filename` e botão/fluxo de exclusão por índice na lista de backups.
- `tests/unit/notifications-and-open-conversation.test.js` — Novos testes unitários de backend (Tasks 1, 2 e 6).
- `tests/unit/frontend-safety.test.js` — Novos testes de CSS, HTML, `notifications.js` e `contacts.js` (Tasks 3, 4 e 5).

---

### Task 1: Backend Scoped Socket.IO Notifications (`sockets/index.js` + `wa.js`)

**Files:**
- Modify: `src/sockets/index.js:35-55,100-109`
- Modify: `src/wa.js:35-45,1350-1380`
- Test: `tests/unit/notifications-and-open-conversation.test.js` (create)

**Interfaces:**
- Consumes: `usuarioTemAcessoConversa(user, conversation)` em `src/sockets/index.js`; `handleIncomingMessage(m)` e `ioRef.io` em `src/wa.js`.
- Produces:
  - `socketsModule.usuarioTemAcessoConversa(user, conversation) -> boolean`
  - `socketsModule.emitNotificationForConversation(io, conversation, payload) -> number` (envia evento Socket.IO `'notification:message'` apenas aos sockets autorizados em `io.sockets.sockets`)
  - Emissão automática em `wa.handleIncomingMessage` do payload `{ id, conversationId, contactId, is_group, departamento_id, assigned_user_id, status, sender_name, contact, message }` apenas quando `!isFromMe`.

- [ ] **Step 1: Write failing backend unit tests for `emitNotificationForConversation` and `wa.handleIncomingMessage` notification emission**

Criar `tests/unit/notifications-and-open-conversation.test.js` com os casos:
1. `emitNotificationForConversation` respeita RBAC completo:
   - `admin` (`cargo_nivel: 3`) recebe de qualquer departamento/status;
   - `supervisor` (`cargo_nivel: 2`, `departamento_id: 'suporte'`) recebe do seu setor e NÃO recebe de `'financeiro'`;
   - `atendente` (`cargo_nivel: 1`, `departamento_id: 'suporte'`) recebe conversa `pendente` do seu setor e conversa `em_atendimento` atribuída a ele, mas NÃO recebe conversa `em_atendimento` de outro atendente nem de outro setor;
   - grupo (`is_group: true` ou `wa_jid` terminando em `@g.us`) chega a todos os sockets autenticados;
   - socket sem `socket.user` é ignorado sem erro;
   - `io` nulo ou sem `io.sockets.sockets` retorna `0` e NÃO chama `io.emit`.
2. `wa.handleIncomingMessage`:
   - mensagem recebida individual (`fromMe: false`) emite `'notification:message'` somente para sockets autorizados, contendo `conversationId`, `contactId`, `is_group: false`, `contact.nome`, `contact.is_business`, `message.type`, `message.content`;
   - mensagem de grupo (`@g.us`, `fromMe: false`) emite `'notification:message'` com `is_group: true`, `sender_name` e `contact.group_subject`;
   - mensagem própria (`fromMe: true`) NÃO emite `'notification:message'`;
   - quando uma automação (`engineToRun.processIncomingEvent`) altera `departamento_id` da conversa para `'financeiro'`, `wa.handleIncomingMessage` recarrega a conversa e notifica o socket de `'financeiro'` (e NÃO o socket do departamento inicial `'atendimento'`).

- [ ] **Step 2: Run test to verify it fails**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/notifications-and-open-conversation.test.js
```
Expected: FAIL (`emitNotificationForConversation is not a function` / assertions failing).

- [ ] **Step 3: Implement `isGroupConversation` parity and `emitNotificationForConversation` in `src/sockets/index.js`**

- Adicionar `isGroupConversation(conversation)`: `Boolean(conversation && (conversation.is_group || String(conversation.wa_jid || conversation.wa_id || '').endsWith('@g.us')))`.
- Atualizar `usuarioTemAcessoConversa(user, conversation)` para validar `!user || !conversation` e usar `isGroupConversation(conversation)`.
- Implementar `emitNotificationForConversation(io, conversation, payload)`:
  - Validar `io && io.sockets && io.sockets.sockets && typeof io.sockets.sockets.values === 'function' && conversation && payload`; caso contrário retornar `0` sem fallback global.
  - Iterar `for (const socket of io.sockets.sockets.values())`: se `!socket || !socket.user` continuar; se `usuarioTemAcessoConversa(socket.user, conversation)`, chamar `socket.emit('notification:message', payload)` em `try/catch` e incrementar `sent`.
  - Retornar `sent`.
- Atribuir `initSockets.usuarioTemAcessoConversa = usuarioTemAcessoConversa` e `initSockets.emitNotificationForConversation = emitNotificationForConversation` mantendo `module.exports = initSockets`.

- [ ] **Step 4: Emit `notification:message` in `src/wa.js`**

- Importar `{ emitNotificationForConversation } = require('./sockets')` no topo de `src/wa.js`.
- Em `handleIncomingMessage(m)`, logo após o bloco `if (!isGroup && !isFromMe) { ... engineToRun.processIncomingEvent ... }` (e antes do fim da função):
  - Se `!isFromMe && ioRef.io`:
    - Determinar `notifConversation = conversation`; se `!isGroup && typeof db.conversations.getById === 'function'`, recarregar `const refreshed = await db.conversations.getById(convIdStr).catch(() => null)` e usar `{ ...conversation, ...refreshed, is_group: isGroup }` quando `refreshed` existir.
    - Montar o payload exato definido na §6.1 da spec (`content` truncado em 240 chars) e chamar `emitNotificationForConversation(ioRef.io, notifConversation, payload)` protegido por `try/catch`.

- [ ] **Step 5: Run tests to verify they pass**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/notifications-and-open-conversation.test.js tests/unit/groups-and-business.test.js tests/unit/wa-automations-hook.test.js
```
Expected: PASS (0 failures).

- [ ] **Step 6: Commit**

```powershell
& "C:\Program Files\Git\cmd\git.exe" add src/sockets/index.js src/wa.js tests/unit/notifications-and-open-conversation.test.js
& "C:\Program Files\Git\cmd\git.exe" commit -m "feat: emit RBAC-scoped incoming message notifications over Socket.IO"
```

---

### Task 2: Backend `contacts.edit` for Atendentes & `POST /api/conversations/open`

**Files:**
- Modify: `src/db.js:72-78,1485-1500`
- Modify: `src/routes/conversations.js:115-165`
- Test: `tests/unit/notifications-and-open-conversation.test.js`

**Interfaces:**
- Consumes: `podeVerConversa(user, conversation)`, `isGroupConversation(c)`, `db.conversations.findOpenByContactId`, `db.conversations.assignTransactional`, `db.conversations.create`, `db.conversations.getByIdWithRelations`, `db.contacts.getById`, `db.departments.getDefaultId`.
- Produces:
  - `POST /api/conversations/open` (`authorize('conversations.view')`, body `{ contact_id }`) -> `200 { error: null, conversation, created: boolean }`, `400 contact_id_obrigatorio`, `403 sem_permissao`, `404 nao_encontrado`.
  - `POST /api/conversations/group` (mantido retrocompatível delegando ao mesmo helper com `{ requireGroup: true }`).
  - `atendentePerms` incluindo `'contacts.edit'` + migração aditiva idempotente em `seedRolesAndPermissions` para `roles/atendente`.

- [ ] **Step 1: Add failing tests in `tests/unit/notifications-and-open-conversation.test.js`**

Adicionar testes verificando:
1. `POST /api/conversations/open` com `contact_id` vazio retorna `400 contact_id_obrigatorio`, e contato inexistente retorna `404`.
2. Contato individual sem conversa aberta: cria conversa com `assigned_user_id: req.user.id`, `status: 'em_atendimento'`, `bot_paused: true`, `is_group: false`, departamento do usuário (para atendente/supervisor) ou do contato/padrão (para admin), emite `conversation:new`, retorna `created: true`.
3. Contato individual com conversa `pendente` sem responsável no setor do atendente: chama `assignTransactional(conv.id, req.user.id, 'assumir')`, atualiza para `em_atendimento` + `bot_paused: true`, emite `conversation:assigned`, retorna `created: false`.
4. Contato individual com conversa aberta em outro departamento ou atribuída a outro atendente: retorna `403 sem_permissao` para atendente (`cargo_nivel: 1`).
5. Contato grupo via `POST /api/conversations/open`: abre/cria grupo com `is_group: true`, `assigned_user_id: null`, `status: 'pendente'`, `bot_paused: true`, emite `group:updated`; e `POST /api/conversations/group` continua rejeitando contato individual com `400 nao_e_grupo`.
6. `src/db.js` inclui `'contacts.edit'` na definição de `atendentePerms` e possui bloco de migração aditiva para `roles/atendente` em `seedRolesAndPermissions` (verificar via inspeção/export ou teste unitário direto no mock de Firestore em `db-layer.test.js` / novo teste).

- [ ] **Step 2: Run test to verify it fails**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/notifications-and-open-conversation.test.js
```
Expected: FAIL (`404` em `POST /api/conversations/open` e `contacts.edit` ausente em `atendentePerms`).

- [ ] **Step 3: Update `src/db.js` to grant `contacts.edit` to Atendente (default + additive migration)**

- Em `atendentePerms` (`src/db.js:72-77`), incluir `'contacts.edit'`.
- Em `seedRolesAndPermissions(now)` (`src/db.js:1494`), logo após a migração aditiva de `roles/admin`, ler `col('roles').doc('atendente').get()`: se existir e não contiver `'contacts.edit'`, atualizar `permissions` fazendo merge único `[...currentPerms, 'contacts.edit']`.

- [ ] **Step 4: Implement `openOrCreateConversationForContact` and `POST /api/conversations/open` in `src/routes/conversations.js`**

- Extrair `async function openOrCreateConversationForContact(req, contactId, { requireGroup = false } = {})` seguindo exatamente os passos da §6.2 da spec:
  - Validar `contactId` não vazio (`400 contact_id_obrigatorio`).
  - Carregar contato (`404 nao_encontrado`).
  - Checar `isGroup = isGroupConversation(contact)`; se `requireGroup && !isGroup` -> `400 nao_e_grupo`.
  - Buscar `let conv = await db.conversations.findOpenByContactId(contact.id)`.
  - Se `conv` existir:
    - Validar `podeVerConversa(req.user, conv)` -> se falso, `403 sem_permissao` (`'Esta conversa está em atendimento em outro setor ou com outro atendente.'`).
    - Se `!isGroup && !conv.assigned_user_id && conv.status === 'pendente'`: assumir para `req.user.id` via `db.conversations.assignTransactional(conv.id, req.user.id, 'assumir')` (fallback `db.conversations.update`), emitir `conversation:assigned` em `global.__io` (sala `String(conv.id)` e global) e gravar audit `ASSIGN_CONVERSATION` best-effort.
  - Se `!conv`:
    - Calcular `departamento_id` (grupo: `contact.departamento_id || defaultDeptId`; individual: admin usa `contact.departamento_id || req.user.departamento_id || defaultDeptId`, não-admin usa `req.user.departamento_id || contact.departamento_id || defaultDeptId`).
    - Criar conversa (`assigned_user_id: isGroup ? null : req.user.id`, `status: isGroup ? 'pendente' : 'em_atendimento'`, `is_group: isGroup`, `bot_paused: true`).
    - Gravar audit `OPEN_CONVERSATION` best-effort e emitir `isGroup ? 'group:updated' : 'conversation:new'` em `global.__io`.
  - Carregar `full` via `db.conversations.getByIdWithRelations(conv.id)` (com fallback estruturado contendo campos do contato) e retornar `{ status: 200, body: { error: null, conversation: { ...full, is_group: isGroup }, created } }`.
- Registrar `router.post('/open', authorize('conversations.view'), ...)` e refatorar `router.post('/group', authorize('conversations.view'), ...)` para delegar ao helper com `{ requireGroup: true }`.

- [ ] **Step 5: Run tests to verify they pass**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/notifications-and-open-conversation.test.js tests/unit/groups-and-business.test.js tests/unit/routes-core.test.js tests/unit/db-layer.test.js
```
Expected: PASS (0 failures).

- [ ] **Step 6: Commit**

```powershell
& "C:\Program Files\Git\cmd\git.exe" add src/db.js src/routes/conversations.js tests/unit/notifications-and-open-conversation.test.js
& "C:\Program Files\Git\cmd\git.exe" commit -m "feat: add POST /api/conversations/open and grant contacts.edit to attendants"
```

---

### Task 3: Dark Glassmorphism Blur CSS & Header Notification Controls HTML

**Files:**
- Modify: `public/css/style.css` (append dedicated notification toast, bell popover & contact profile drawer styles)
- Modify: `public/app.html:98-115,1060-1094`
- Test: `tests/unit/frontend-safety.test.js`

**Interfaces:**
- Produces DOM hooks consumed by Task 4 (`public/js/notifications.js`):
  - `#toastNotificacoes` (pilha fixa no canto superior direito)
  - `#badgeNaoLidas` (clicável -> `app.mostrarSecao('caixa')`)
  - `#btnNotifPrefs` (sino no cabeçalho com `#notifStatusDot`)
  - `#popoverNotifPrefs` (com `#notifToggleSound`, `#notifToggleGroups`, botão `notificacoes.testar()`)
  - Classes CSS `.jc-toast`, `.jc-toast-group`, `.jc-toast-enter`, `.jc-toast-visible`, `.jc-toast-leaving`, `.jc-toast-paused`, `.jc-toast-progress`, `.notif-popover:not(.hidden)`.
- Produces CSS hooks consumed by Task 5 (`public/js/contacts.js`):
  - `.contact-profile-backdrop:not(.hidden)` e `.contact-profile-drawer:not(.hidden)`.

- [ ] **Step 1: Add failing CSS & HTML structure assertions in `tests/unit/frontend-safety.test.js`**

Adicionar teste em `tests/unit/frontend-safety.test.js` verificando:
- `public/app.html` contém `#toastNotificacoes`, `#btnNotifPrefs`, `#popoverNotifPrefs`, `#notifToggleSound`, `#notifToggleGroups` e `<script src="/js/notifications.js"></script>`.
- `public/css/style.css` define `.jc-toast` com `backdrop-filter`, `.jc-toast-enter` com `filter: blur(` e `translateY(`, `.jc-toast-leaving` com `filter: blur(` e `translateY(`, `@media (prefers-reduced-motion: reduce)`, e TODA regra customizada `.jc-toast-stack`, `.notif-popover`, `.contact-profile-backdrop`, `.contact-profile-drawer` que usar `display: flex`/`grid` inclui `:not(.hidden)` quando controlável por `.hidden`.

- [ ] **Step 2: Run test to verify it fails**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/frontend-safety.test.js
```
Expected: FAIL (novos seletores/IDs ainda não existem em `app.html` e `style.css`).

- [ ] **Step 3: Add dark glassmorphism blur & smooth vertical transition CSS to `public/css/style.css`**

Adicionar bloco `/* Notificações Dark Blur & Drawer de Perfil em Contatos */` no final de `public/css/style.css` (antes do `@media (max-width: 1023px)` ou junto com responsividade mobile):
- `.jc-toast-stack`: `position: fixed; top: 4.75rem; right: 1.25rem; z-index: 60; width: min(370px, calc(100vw - 1.5rem)); display: flex; flex-direction: column; gap: 0.65rem; pointer-events: none;`
- `.jc-toast`: `position: relative; overflow: hidden; pointer-events: auto; cursor: pointer; border-radius: 16px; padding: 0.85rem 0.95rem 0.95rem; background: linear-gradient(135deg, rgba(113, 56, 200, 0.14) 0%, rgba(17, 19, 24, 0.86) 45%, rgba(17, 19, 24, 0.9) 100%); backdrop-filter: blur(18px) saturate(145%); -webkit-backdrop-filter: blur(18px) saturate(145%); border: 1px solid rgba(245, 245, 247, 0.12); box-shadow: 0 18px 44px -12px rgba(0, 0, 0, 0.78), 0 0 0 1px rgba(113, 56, 200, 0.22); max-height: 160px; will-change: transform, opacity, filter;`
- `.jc-toast-group`: acento azul (`rgba(37, 99, 235, 0.16)` e ring `rgba(37, 99, 235, 0.28)`).
- `.jc-toast-enter`: `opacity: 0; transform: translateY(-20px) scale(0.96); filter: blur(10px);`
- `.jc-toast-visible`: `opacity: 1; transform: translateY(0) scale(1); filter: blur(0px); transition: opacity 380ms cubic-bezier(0.22, 1, 0.36, 1), transform 380ms cubic-bezier(0.22, 1, 0.36, 1), filter 380ms cubic-bezier(0.22, 1, 0.36, 1), border-color 180ms ease, box-shadow 180ms ease;`
- `.jc-toast:hover`: leve realce de borda roxa/azul e elevação sutil.
- `.jc-toast-leaving`: `opacity: 0; transform: translateY(-14px) scale(0.96); filter: blur(8px); max-height: 0; padding-top: 0; padding-bottom: 0; margin: 0; border-width: 0; pointer-events: none; transition: opacity 260ms cubic-bezier(0.4, 0, 1, 1), transform 260ms cubic-bezier(0.4, 0, 1, 1), filter 260ms cubic-bezier(0.4, 0, 1, 1), max-height 260ms ease, padding 260ms ease, margin 260ms ease;`
- `.jc-toast-pulse`: micro-pulso de borda quando um card existente recebe nova mensagem agrupada.
- `.jc-toast-progress`: barra `2px` na base (`background: linear-gradient(90deg, var(--jc-roxo), var(--jc-azul))`), `transform-origin: left center`, `@keyframes jcToastProgress { from { transform: scaleX(1); } to { transform: scaleX(0); } }`, pausada por `.jc-toast-paused .jc-toast-progress { animation-play-state: paused; }`.
- `.notif-popover:not(.hidden)`: popover dark glassmorphic com `backdrop-filter: blur(18px)` e borda sutil.
- `.contact-profile-backdrop:not(.hidden)` e `.contact-profile-drawer:not(.hidden)`: drawer lateral direito com `display: flex; flex-direction: column;` e transição suave.
- `@media (prefers-reduced-motion: reduce)`: neutralizar `transform` e `filter: blur`, mantendo transição simples de opacidade.

- [ ] **Step 4: Update `public/app.html` with header bell/popover, clickable `#badgeNaoLidas`, `#toastNotificacoes`, and script tag**

- Em `<header>` (`public/app.html:105-113`):
  - Tornar `#badgeNaoLidas` um botão/pill clicável (`onclick="app.mostrarSecao('caixa')"` com `title="Ir para Caixa de Atendimento"`).
  - Adicionar wrapper `relative` ao lado de `#statusWA` contendo `#btnNotifPrefs` (`onclick="notificacoes.togglePopover(event)"` + SVG de sino + `<span id="notifStatusDot">`) e `#popoverNotifPrefs` (`hidden notif-popover`) com checkboxes `#notifToggleSound` (`onchange="notificacoes.toggleSound(this.checked)"`), `#notifToggleGroups` (`onchange="notificacoes.toggleGroups(this.checked)"`) e botão **Testar notificação** (`onclick="notificacoes.testar()"`).
- Antes do `</body>`, adicionar `<div id="toastNotificacoes" class="jc-toast-stack" aria-live="polite" aria-atomic="false"></div>` e `<script src="/js/notifications.js"></script>` logo após `/js/chat-helpers.js` (antes de `app.init()`).

- [ ] **Step 5: Run frontend-safety test to verify Step 1 passes**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/frontend-safety.test.js
```
Expected: PASS (0 failures).

- [ ] **Step 6: Commit**

```powershell
& "C:\Program Files\Git\cmd\git.exe" add public/css/style.css public/app.html tests/unit/frontend-safety.test.js
& "C:\Program Files\Git\cmd\git.exe" commit -m "feat: add dark blur toast CSS and header notification controls markup"
```

---

### Task 4: Frontend Notification Manager (`public/js/notifications.js`) & SPA/Socket Wiring

**Files:**
- Create: `public/js/notifications.js`
- Modify: `public/js/socket.js:20-25`
- Modify: `public/js/app.js:14-45`
- Modify: `public/js/chat.js:115-132`
- Test: `tests/unit/frontend-safety.test.js`

**Interfaces:**
- Consumes: evento Socket.IO `'notification:message'` (Task 1), `window.chatHelpers`, `window.api('/api/conversations/:id')`, `window.chat.abrir`, `window.app.mostrarSecao`, DOM hooks da Task 3.
- Produces: `window.notificacoes` com métodos:
  - `init()`, `getPrefs()`, `setPref(key, value)`, `toggleSound(force)`, `toggleGroups(force)`, `togglePopover(ev)`, `fecharPopover()`, `receber(payload)`, `exibirToast(payload, opts)`, `dispensar(conversationId, immediate)`, `abrirConversa(conversationId)`, `marcarComoLida(conversationId)`, `testar()`, `tocarSom(force)`.

- [ ] **Step 1: Add failing VM tests in `tests/unit/frontend-safety.test.js` for `notifications.js` and socket/app/chat wiring**

Adicionar testes em `tests/unit/frontend-safety.test.js` cobrindo:
1. Preferências padrão (`soundEnabled: true, notifyGroups: false`), persistência em `localStorage` (`wpp_notif_prefs_v1`) e degradação segura quando `localStorage.getItem`/`setItem` lança `SecurityError`.
2. `receber(payload)`:
   - escapa XSS no nome do contato e conteúdo da mensagem (`<img onerror=...>` vira `&lt;img`);
   - formata prévia por tipo de mídia (`image` -> `📷 Foto`, `audio` + `ptt: true` -> `🎤 Mensagem de voz`, `document` -> `📄 contrato.pdf`, `sticker` -> `🎭 Figurinha`) e prefixa `sender_name` em grupos;
   - suprime notificação quando `app.secaoAtual === 'chat' && chat.conversaId === payload.conversationId` e `document.visibilityState === 'visible'`;
   - ignora `is_group: true` quando `notifyGroups === false`, e exibe quando `toggleGroups(true)`;
   - deduplica/agrupa 2ª mensagem da mesma `conversationId` atualizando o card existente com contador (`+2 msgs`) sem criar 2º card;
   - limita pilha a no máximo `4` toasts simultâneos (removendo o mais antigo na 5ª conversa diferente);
   - atualiza `#badgeNaoLidas` (remove `hidden`, exibe contagem e `99+` acima de 99) e limpa ao chamar `marcarComoLida(id)`;
   - throttle de som (`tocarSom`) não dispara mais de uma vez em `< 1200ms`, e não lança erro quando `AudioContext` é ausente.
3. `abrirConversa(id)`:
   - chama `GET /api/conversations/<encodedId>`, `chat.abrir(res.conversation)`, `app.mostrarSecao('chat')`, limpa `#badgeNaoLidas` e dispensa o toast;
   - quando `GET /api/conversations/:id` falha com `403`/`404`, dispensa o toast, limpa `#badgeNaoLidas` e não lança rejeição não tratada.
4. Verificação de integração: `socket.js` registra `'notification:message'`, `app.js` liga `'notification:message'` → `notificacoes.receber`, `'conversation:deleted'` → `notificacoes.marcarComoLida` e `notificacoes.init()`, e `chat.js` chama `notificacoes.marcarComoLida(conversa.id)` em `chat.abrir`.

- [ ] **Step 2: Run test to verify it fails**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/frontend-safety.test.js
```
Expected: FAIL (`public/js/notifications.js` não existe ainda).

- [ ] **Step 3: Implement `public/js/notifications.js`**

Criar `public/js/notifications.js` implementando `window.notificacoes` com:
- Constantes: `STORAGE_KEY = 'wpp_notif_prefs_v1'`, `MAX_VISIBLE = 4`, `DURATION_MS = 5500`, `SOUND_THROTTLE_MS = 1200`.
- Leitura/gravação resiliente de `localStorage` em `try/catch`.
- Listeners únicos (`_uiBound`) para fechar `#popoverNotifPrefs` em clique externo / tecla `Escape` e desbloquear `AudioContext` no primeiro `pointerdown`/`keydown`.
- Renderização de toast usando `chatHelpers.getContactDisplay` + `chatHelpers.renderAvatarHtml` + `escapeHtml`, sem interpolar IDs em `onclick` (usar `addEventListener('click', ...)` no card e no botão fechar `✕` com `stopPropagation()`, mais `mouseenter`/`mouseleave` para pausar/retomar timer e `.jc-toast-paused`).
- Entrada suave via classe inicial `.jc-toast-enter` promovida para `.jc-toast-visible` no próximo frame (`requestAnimationFrame` com fallback síncrono/timeout); saída via `.jc-toast-leaving` removendo do DOM após `280ms` (rastreando estado `leaving: true` para nunca tentar reutilizar um card em saída durante rajada).
- Síntese Web Audio suave (duas notas senoidais `587.33 Hz` -> `880 Hz`, ganho pico `0.07`, decaimento exponencial curto, throttle `1200ms`).
- `testar()` disparando toast de exemplo local (sem incrementar `#badgeNaoLidas` de conversas reais e sem chamar `/api/conversations/` no clique) + chime se `soundEnabled`.

- [ ] **Step 4: Wire `socket.js`, `app.js`, and `chat.js`**

- `public/js/socket.js:21`: incluir `'notification:message'` na lista de eventos repassados para `this.dispatch`.
- `public/js/app.js`:
  - Em `init()`, chamar `window.notificacoes && window.notificacoes.init()`.
  - Registrar `window.socketIO.on('notification:message', (p) => window.notificacoes && window.notificacoes.receber(p))`.
  - Em `conversation:deleted`, chamar também `window.notificacoes && p && p.conversationId && window.notificacoes.marcarComoLida(p.conversationId)`.
- `public/js/chat.js`:
  - Em `abrir(conversa)`, chamar `if (window.notificacoes && typeof window.notificacoes.marcarComoLida === 'function') window.notificacoes.marcarComoLida(conversa.id);`.

- [ ] **Step 5: Run tests to verify they pass**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/frontend-safety.test.js
```
Expected: PASS (0 failures).

- [ ] **Step 6: Commit**

```powershell
& "C:\Program Files\Git\cmd\git.exe" add public/js/notifications.js public/js/socket.js public/js/app.js public/js/chat.js tests/unit/frontend-safety.test.js
& "C:\Program Files\Git\cmd\git.exe" commit -m "feat: add dark blur toast notification manager with audio chime and unread badge"
```

---

### Task 5: Frontend Contacts Complete Profile Drawer & Direct Messaging (`app.html` + `contacts.js`)

**Files:**
- Modify: `public/app.html:600-628`
- Modify: `public/js/contacts.js`
- Test: `tests/unit/frontend-safety.test.js`

**Interfaces:**
- Consumes: `GET /api/contacts/:id`, `PUT /api/contacts/:id`, `GET /api/contacts/:id/avatar?refresh=1`, `GET /api/departments`, `POST /api/conversations/open` (Task 2), `window.chat.abrir`, `window.app.mostrarSecao`, `window.chatHelpers`.
- Produces:
  - Drawer `#drawerPerfilContatoOverlay` / `#drawerPerfilContato` em `#secao-contatos` (paridade com `#painelContato` do chat).
  - Métodos em `window.contatos`: `editarIdx(idx)`, `editarGrupoIdx(idx)`, `abrirDrawer(contact, isGroup)`, `fecharDrawer()`, `atualizarFotoDrawer()`, `salvarDrawer()`, `enviarMensagemIdx(idx)`, `enviarMensagemDoDrawer()`, `enviarMensagemPorContato(contactId)`.

- [ ] **Step 1: Add failing VM & safety tests in `tests/unit/frontend-safety.test.js` for Contacts drawer & direct messaging**

Adicionar testes em `tests/unit/frontend-safety.test.js` cobrindo:
1. `public/app.html` possui `#drawerPerfilContatoOverlay`, `#drawerPerfilContato`, `#contatoDrawerAvatar`, `#contatoDrawerBizBox`, `#cEditNome`, `#cEditTelefone`, `#cEditEmail`, `#cEditEmpresa`, `#cEditDepto`, `#cEditNotas`, `#drawerContatoMsg`.
2. `_renderIndividuais` renderiza botões `contatos.enviarMensagemIdx(0)` e `contatos.editarIdx(0)` (sem interpolar `.id` em `onclick` e sem o botão antigo `Ver atendimentos`).
3. `_renderGrupos` renderiza botões `contatos.editarGrupoIdx(0)` e `contatos.abrirGrupoIdx(0)`.
4. `editarIdx(0)` busca `GET /api/contacts/:id` e `GET /api/departments`, popula o drawer com avatar, badge/categoria Business (`is_business: true`), campos e anotações, e remove `.hidden` do drawer e overlay.
5. `salvarDrawer()` para contato individual envia `PUT /api/contacts/:id` com `{ nome, telefone, email, empresa, departamento_id, anotacoes }`.
6. `editarGrupoIdx(0)` + `salvarDrawer()` em modo grupo exibe `#cEditNome` como `readOnly = true` com `group_subject`, oculta campos individuais (`telefone`, `email`, `empresa`) e envia `PUT /api/contacts/:id` contendo APENAS `{ departamento_id, anotacoes }` (sem sobrescrever `nome` do grupo).
7. `enviarMensagemIdx(0)` e `enviarMensagemDoDrawer()` chamam `POST /api/conversations/open` com `{ contact_id }`, fecham o drawer, abrem `chat.abrir(res.conversation)`, trocam para `app.mostrarSecao('chat')` e focam `#inputMsg`; quando o backend retorna `403`, exibem mensagem de erro sem lançar exceção.

- [ ] **Step 2: Run test to verify it fails**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/frontend-safety.test.js
```
Expected: FAIL (drawer IDs e métodos `enviarMensagemIdx` / `editarGrupoIdx` / `salvarDrawer` ainda não existem).

- [ ] **Step 3: Replace `#modalContato` with `#drawerPerfilContato` in `public/app.html`**

Em `#secao-contatos` (`public/app.html:603-625`), substituir `#modalContato` por:
- `#drawerPerfilContatoOverlay` (`fixed inset-0 bg-black/65 backdrop-blur-sm z-40 hidden contact-profile-backdrop`, `onclick="contatos.fecharDrawer()"`)
- `#drawerPerfilContato` (`fixed inset-y-0 right-0 w-full max-w-md bg-[#111318] border-l border-white/[0.08] shadow-2xl z-50 hidden contact-profile-drawer`):
  - Cabeçalho com `#contatoDrawerTitulo` ("Perfil do Cliente" / "Perfil do Grupo") e botão fechar (`onclick="contatos.fecharDrawer()"`).
  - Bloco de identidade: `#contatoDrawerAvatar`, `#contatoDrawerNomeTopo`, `#contatoDrawerSubtitulo`, botão `Atualizar foto do WhatsApp` (`onclick="contatos.atualizarFotoDrawer()"`), bloco Business `#contatoDrawerBizBox` (`hidden`), e botão largo **Enviar mensagem** (`btn-primary w-full`, `onclick="contatos.enviarMensagemDoDrawer()"`).
  - Formulário: `#cEditNome`, wrapper `#cEditIndividualFields` (`#cEditTelefone`, `#cEditEmail`, `#cEditEmpresa`), `#cEditDepto`, `#cEditNotas`, `#drawerContatoMsg`, e rodapé com `Fechar` + `Salvar perfil e anotações` (`onclick="contatos.salvarDrawer()"`).

- [ ] **Step 4: Update `public/js/contacts.js` with full drawer & direct messaging**

- Atualizar `_renderIndividuais()`: trocar botões da coluna Ações para **Enviar mensagem** (`onclick="contatos.enviarMensagemIdx(${idx})"`) e **Editar perfil** (`onclick="contatos.editarIdx(${idx})"`).
- Atualizar `_renderGrupos()`: botões **Editar perfil** (`onclick="contatos.editarGrupoIdx(${idx})"`) e **Enviar mensagem** (`onclick="contatos.abrirGrupoIdx(${idx})"`).
- Implementar `editarIdx(idx)` e `editarGrupoIdx(idx)` -> `abrirDrawer(contact, isGroup)`:
  - Guarda `_editandoId`, `_editandoGrupo`, `_editandoContato`.
  - Renderiza avatar inicial e abre drawer/overlay; busca em paralelo `GET /api/contacts/${encodeURIComponent(id)}` e `GET /api/departments`.
  - Preenche cabeçalho, bloco Business (`#contatoDrawerBizBox` visível se `!isGroup && (c.is_business || c.business_name || c.business_category)`), campos (em modo grupo: `#cEditNome.readOnly = true` com `group_subject || nome`, `#cEditIndividualFields` com classe `hidden`; em modo individual: `readOnly = false`, `#cEditIndividualFields` visível).
- Implementar `atualizarFotoDrawer()` usando `chatHelpers.renderAvatarHtml({ ..., contato_avatar_em: Date.now(), sizeClass: 'w-20 h-20', textClass: 'text-2xl' }).replace('/avatar?v=', '/avatar?refresh=1&v=')` (mesmo padrão de `chat.recarregarAvatar(true)` em `public/js/chat.js`).
- Implementar `fecharDrawer()` (manter alias `fecharModal()` chamando `fecharDrawer()` para retrocompatibilidade).
- Implementar `salvarDrawer()` (manter alias `salvarModal()`):
  - Em modo grupo: envia `{ departamento_id, anotacoes }` em `PUT /api/contacts/:id`.
  - Em modo individual: envia `{ nome, telefone, email, empresa, departamento_id, anotacoes }` em `PUT /api/contacts/:id`.
  - Exibe feedback inline em `#drawerContatoMsg` e recarrega lista via `this.carregar()`.
- Implementar `enviarMensagemIdx(idx)`, `enviarMensagemDoDrawer()`, `abrirGrupoIdx(idx)` e `enviarMensagemPorContato(contactId)`:
  - Chama `POST /api/conversations/open` com `{ contact_id: contactId }`.
  - Fecha drawer, chama `await window.chat.abrir(res.conversation)`, `window.app.mostrarSecao('chat')`, e `inputMsg.focus()` se existir.
  - Em erro, mostra mensagem amigável em `#drawerContatoMsg` (se drawer aberto) ou `#contatosSyncMsg` / `alert`.
- Adicionar listener `Escape` único (`_uiBound`) para fechar o drawer quando aberto.

- [ ] **Step 5: Run tests to verify they pass**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/frontend-safety.test.js tests/unit/groups-and-business.test.js
```
Expected: PASS (0 failures).

- [ ] **Step 6: Commit**

```powershell
& "C:\Program Files\Git\cmd\git.exe" add public/app.html public/js/contacts.js tests/unit/frontend-safety.test.js
& "C:\Program Files\Git\cmd\git.exe" commit -m "feat: add full contact profile drawer and direct messaging from Contatos"
```

---

### Task 6: Backup Deletion (`DELETE /api/backup/:filename` + `public/js/backup.js`)

**Files:**
- Modify: `src/routes/backup.js:145-165`
- Modify: `public/js/backup.js:20-66`
- Test: `tests/unit/notifications-and-open-conversation.test.js`, `tests/unit/frontend-safety.test.js`

**Interfaces:**
- Consumes: `authorize('backup.manage')`, `isSafeFilename`, `getPaths()` em `src/routes/backup.js`; `window.api` em `public/js/backup.js`.
- Produces:
  - `DELETE /api/backup/:filename` -> `200 { error: null, message, deleted }` | `400 nome_invalido` | `403 sem_permissao` | `404 nao_encontrado`.
  - `window.backup.excluirIdx(idx)` e `window.backup.excluir(nome)`.

- [ ] **Step 1: Add failing backend & frontend tests for backup deletion**

- Backend (`tests/unit/notifications-and-open-conversation.test.js`): admin exclui `.zip` existente (arquivo removido do disco + audit `DELETE_BACKUP`), bloqueia path traversal (`../fora.zip`) e extensão não-`.zip` (`notas.txt`) com `400`, retorna `404` para inexistente, retorna `403` sem `backup.manage`.
- Frontend (`tests/unit/frontend-safety.test.js`): `backup.listar()` renderiza `backup.excluirIdx(0)` escapando XSS, e `backup.excluirIdx(0)` confirmado envia `DELETE /api/backup/<encoded>` e recarrega a lista.

- [ ] **Step 2: Run tests to verify they fail**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/notifications-and-open-conversation.test.js tests/unit/frontend-safety.test.js
```
Expected: FAIL (`404` em `DELETE /api/backup/:filename` e `backup.excluirIdx` ausente).

- [ ] **Step 3: Implement `DELETE /api/backup/:filename` in `src/routes/backup.js` and `excluirIdx`/`excluir` in `public/js/backup.js`**

- Em `src/routes/backup.js`: adicionar `router.delete('/:filename', authorize('backup.manage'), async (req, res) => { ... })` validando `isSafeFilename(filename) && filename.toLowerCase().endsWith('.zip')`, `path.dirname(filePath) === resolvedBackupDir`, existência de arquivo regular, `fs.unlinkSync(filePath)`, log `DELETE_BACKUP` best-effort e resposta JSON.
- Em `public/js/backup.js`: adicionar botão **Excluir** chamando `backup.excluirIdx(${idx})`, além dos métodos `excluirIdx(idx)` e `excluir(nome)` com `confirm(...)`, `window.api('/api/backup/' + encodeURIComponent(nome), { method: 'DELETE' })`, feedback em `#backupMsg` e `this.listar()`.

- [ ] **Step 4: Run tests to verify they pass**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/notifications-and-open-conversation.test.js tests/unit/frontend-safety.test.js tests/unit/routes-messaging-backup.test.js
```
Expected: PASS (0 failures).

- [ ] **Step 5: Commit**

```powershell
& "C:\Program Files\Git\cmd\git.exe" add src/routes/backup.js public/js/backup.js tests/unit/notifications-and-open-conversation.test.js tests/unit/frontend-safety.test.js
& "C:\Program Files\Git\cmd\git.exe" commit -m "feat: add backup deletion endpoint and UI action"
```

---

### Task 7: Full Suite Verification & Live Server Refresh

**Files:**
- Verify all modified/created files across repository (no new product files).

- [ ] **Step 1: Run full syntax check and complete unit test suite**

Run:
```powershell
$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; npm.cmd run check; if ($LASTEXITCODE -eq 0) { npm.cmd test }
```
Expected: `npm.cmd run check` com **0 erros** e `npm.cmd test` com **100% dos testes passando** (0 falhas).

- [ ] **Step 2: Commit design spec and plan docs (if not yet committed) and verify clean git status**

Run:
```powershell
& "C:\Program Files\Git\cmd\git.exe" status --short
```
Expected: apenas os arquivos esperados (ou working tree limpa após commit dos docs).

- [ ] **Step 3: Restart running server daemon and smoke-check `/api/health`**

Reiniciar o servidor daemon em execução para carregar o novo código em memória e validar `GET http://localhost:3000/api/health` retornando `{"ok":true,"service":"wpp-helpdesk"}`.
