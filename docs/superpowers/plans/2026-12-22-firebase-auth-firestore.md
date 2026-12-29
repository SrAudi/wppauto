# Migração para Firebase Authentication e Cloud Firestore — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Substituir SQLite (`sql.js`) e autenticação local (`bcryptjs` + JWT) por Firebase Authentication (E-mail/senha) e Cloud Firestore no projeto Central de Atendimentos JC (`C:\Users\Sraudi\Desktop\WPPweb`), atualizar toda a documentação, revisar toda a sintaxe e iniciar o servidor abrindo no Microsoft Edge.

**Architecture:** Abordagem A (híbrida oficial): o frontend carrega um bundle gerado por `esbuild` a partir de `src/client/firebase-init.js` usando o SDK Web `firebase` (`initializeApp`, `getAnalytics` protegido por `isSupported()`, `getAuth`) para autenticar usuários e obter o *ID Token*. O backend Node.js/Express (CommonJS) usa `firebase-admin` com a chave Service Account de `jcatendimento` para emitir/validar *Firebase Session Cookies* (`httpOnly`, 7 dias), gerenciar contas no Firebase Auth e persistir todas as 10 coleções no Cloud Firestore via `src/db.js`.

**Tech Stack:** Node.js v26 (CommonJS, `node --test`, `node --check`), Express 4, Socket.IO 4, Baileys 6, `firebase` (Web SDK modular), `firebase-admin`, `esbuild`, Vanilla HTML/JS + Tailwind CDN.

**Spec:** `C:\Users\Sraudi\Desktop\WPPweb\docs\superpowers\specs\2026-12-22-firebase-auth-firestore-design.md`

## Global Constraints

- Projeto em `C:\Users\Sraudi\Desktop\WPPweb`, Node.js em `C:\Program Files\nodejs` (`npm.cmd` no PowerShell devido à política de execução de `.ps1`).
- Backend permanece CommonJS (`package.json` sem `"type": "module"`).
- `src/client/firebase-init.js` carrega `firebaseConfig` dinamicamente via `GET /api/auth/firebase-config` a partir das variáveis `FIREBASE_WEB_*` no `.env` (`FIREBASE_WEB_API_KEY`, `FIREBASE_WEB_AUTH_DOMAIN`, `FIREBASE_WEB_PROJECT_ID`, `FIREBASE_WEB_STORAGE_BUCKET`, `FIREBASE_WEB_MESSAGING_SENDER_ID`, `FIREBASE_WEB_APP_ID`, `FIREBASE_WEB_MEASUREMENT_ID`).
- `getAnalytics(app)` roda exclusivamente no navegador protegido por `isSupported()`, nunca no Node.js.
- Credencial Service Account (`data/firebase-service-account.json` e `*firebase-adminsdk*.json`) nunca pode ser exposta no git, em `public/`, em logs ou em respostas HTTP.
- Todas as consultas Firestore usam apenas índices automáticos de campo único (sem exigir índices compostos manuais).
- Anexos (`data/uploads/`) e sessão WhatsApp (`data/wpa-session/`) permanecem locais em disco.
- Todos os IDs de entidades são strings (IDs de documento Firestore / UIDs do Firebase Auth) — nenhum `parseInt` ou `Number(...)` em IDs e nenhum `${id}` sem aspas em atributos HTML `onclick`.
- Antes de concluir: revisar toda sintaxe JS (`node --check` em todos os `.js` de `src/` e `public/js/`), atualizar toda a documentação do projeto, rodar o servidor e abrir `http://localhost:3000` no Microsoft Edge.

## Review Focus

1. **Escalação de privilégio e vazamento de senha em `PUT /api/users/:id`:** usuário não-admin editando o próprio perfil com `{ cargo_id: 'admin', departamento_id: 'x', ativo: true, senha: 'nova' }` não pode alterar `cargo_id`/`departamento_id`/`ativo`, e `senha` nunca deve ser gravada em `audit_logs.details` (testado na Task 4).
2. **IDs alfanuméricos do Firestore no backend e no frontend:** IDs como `"doc_Abc-123"` em rotas, eventos Socket.IO e handlers HTML de `users.js`, `conversations.js`, `chat.js`, `departments.js` e `quickreplies.js` não podem virar `NaN` nem gerar `ReferenceError` (testado nas Tasks 5 e 6).
3. **Chave Service Account ausente ou corrompida no boot:** `loadServiceAccount()` deve lançar erro amigável em português orientando onde salvar `data/firebase-service-account.json` sem vazar chaves nem travar silenciosamente (testado na Task 1).
4. **Rollback de usuário órfão em `POST /api/users` e bloqueio imediato de usuário inativo em `authenticate`:** falha ao salvar `users/{uid}` no Firestore após `auth.createUser` deve executar `auth.deleteUser(uid)`; cookie válido de usuário com `ativo: false` no Firestore deve retornar `401` imediatamente (testado nas Tasks 3 e 4).
5. **Backup legado SQLite e preservação do admin atual em `POST /api/backup/restore`:** `.zip` contendo apenas `database.sqlite` (sem `firestore-backup.json`) deve responder `400` sem apagar dados no Firestore; restauração de snapshot válido sem o admin logado deve preservar o documento `users/{req.user.id}` (testado na Task 5).

---

### Task 1: Dependências npm, Service Account e Inicialização dos SDKs Firebase (Client e Admin)

**Files:**
- Modify: `.gitignore`
- Modify: `.env`
- Create: `.env.example`
- Modify: `package.json`
- Move: `<seu-arquivo-firebase-adminsdk.json>` → `data/firebase-service-account.json`
- Create: `src/client/firebase-init.js`
- Generate: `public/js/firebase-bundle.js`
- Create: `src/firebase-admin.js`
- Test: `tests/unit/firebase-admin.test.js`

**Interfaces:**
- Produces (`src/firebase-admin.js`):
  - `loadServiceAccount(env?: NodeJS.ProcessEnv, baseDir?: string) => { credentialObject: object, source: string }`
  - `initFirebaseAdmin(opts?: { env?: NodeJS.ProcessEnv, baseDir?: string }) => { admin, app, auth, firestore, projectId, databaseId }`
  - `getFirebaseAdmin() => { admin, app, auth, firestore, projectId, databaseId }`
- Produces (`public/js/firebase-bundle.js` via `src/client/firebase-init.js`):
  - `window.firebaseClient = { app, auth, getAnalyticsInstance(), signIn(email, password), signOut(), getIdToken(forceRefresh?), mapAuthError(err) }`

- [ ] **Step 1: Proteger credenciais no `.gitignore` e mover Service Account JSON**
  - Adicionar `data/firebase-service-account.json`, `*firebase-adminsdk*.json` e `public/js/firebase-bundle.js` (ou manter bundle versionado apenas se desejado; aqui manter `public/js/firebase-bundle.js` gerado localmente e ignorado se recriável, ou versionado — manter gerado pelo `build:client` e não ignorado para funcionar mesmo sem rebuild). Garantir `data/firebase-service-account.json` e `*firebase-adminsdk*.json` no `.gitignore`.
  - Mover `<seu-arquivo-firebase-adminsdk.json>` para `data/firebase-service-account.json` sem imprimir o conteúdo da chave privada.

- [ ] **Step 2: Atualizar `package.json`, `.env`, `.env.example` e instalar/remover pacotes npm**
  - Instalar via `npm.cmd`: `firebase` e `firebase-admin` em `dependencies`; `esbuild` em `devDependencies`.
  - Remover via `npm.cmd uninstall`: `sql.js`, `bcryptjs`, `jsonwebtoken`.
  - Atualizar scripts em `package.json`: `"build:client"`, `"start"`, `"dev"`, `"test": "node --test tests/unit/*.test.js"`, `"check": "node scripts/check-syntax.js"`.
  - Atualizar `.env` e criar `.env.example` com `FIREBASE_PROJECT_ID=jcatendimento`, `FIREBASE_SERVICE_ACCOUNT_PATH=data/firebase-service-account.json`, `FIREBASE_DATABASE_ID=`, `SEED_ADMIN_EMAIL=admin@wpp.local`, `SEED_ADMIN_PASSWORD=admin123`, `SESSION_COOKIE_NAME=wpp_session`, `SESSION_EXPIRES_DAYS=7`, mantendo `PORT`, `HOST`, `NODE_ENV`, `MAX_UPLOAD_MB`, `UPLOAD_ALLOWED_EXTENSIONS`.

- [ ] **Step 3: Escrever teste que falha para `src/firebase-admin.js`**
  - Em `tests/unit/firebase-admin.test.js`, usando `node:test` e `node:assert/strict`:
    - `test('loadServiceAccount lança erro amigável em português quando arquivo não existe')`: passa `FIREBASE_SERVICE_ACCOUNT_PATH: 'data/inexistente.json'`, afirma que lança erro contendo `"data/firebase-service-account.json"` e `"Contas de serviço"`.
    - `test('loadServiceAccount lança erro amigável quando JSON está malformado')`: cria JSON inválido em pasta temp, afirma erro contendo `"JSON inválido"`.
    - `test('loadServiceAccount carrega credencial via FIREBASE_SERVICE_ACCOUNT_JSON')`: passa JSON válido com `project_id: 'jcatendimento'`, `client_email`, `private_key`, afirma retorno `{ credentialObject, source: 'env:FIREBASE_SERVICE_ACCOUNT_JSON' }`.

- [ ] **Step 4: Rodar o teste para confirmar falha**
  - Executar: `node --test tests/unit/firebase-admin.test.js`
  - Esperado: FAIL (`Cannot find module '../../src/firebase-admin'`).

- [ ] **Step 5: Implementar `src/firebase-admin.js` e `src/client/firebase-init.js` e gerar bundle**
  - Implementar `loadServiceAccount`, `initFirebaseAdmin` (suportando `getFirestore(app, databaseId)` quando `FIREBASE_DATABASE_ID` estiver definido e diferente de `(default)`) e `getFirebaseAdmin` (singleton lazy) em `src/firebase-admin.js`.
  - Implementar `src/client/firebase-init.js` usando o `firebaseConfig` exato de `jcatendimento`, `initializeApp`, `getAnalytics` protegido por `isSupported()`, `getAuth` com `browserLocalPersistence`, e `window.firebaseClient` com `mapAuthError(err)` em português.
  - Rodar `npm.cmd run build:client` para gerar `public/js/firebase-bundle.js`.

- [ ] **Step 6: Rodar teste e checagem de sintaxe para confirmar sucesso**
  - Executar: `node --test tests/unit/firebase-admin.test.js` e `node --check src/firebase-admin.js` e `node --check public/js/firebase-bundle.js`
  - Esperado: PASS em todos os testes e saída 0 no `node --check`.

---

### Task 2: Camada de Dados Assíncrona no Cloud Firestore (`src/db.js`)

**Files:**
- Rewrite: `src/db.js`
- Test: `tests/unit/db-layer.test.js`

**Interfaces:**
- Consumes: `getFirebaseAdmin()` de `src/firebase-admin.js`.
- Produces (`src/db.js`):
  - `COLLECTIONS`: `['roles','permissions','departments','users','contacts','conversations','messages','quick_replies','audit_logs','conversation_assignment_history']`
  - `DEFAULT_DEPARTMENT_ID = 'atendimento'`
  - `init(deps?) => Promise<void>` (idempotente: cria roles, 24 permissions, departamento `'atendimento'`, e cria/vincula admin inicial no Firebase Auth + `users/{uid}` sem sobrescrever existentes)
  - `clearCache() => void`
  - `roles`: `list()`, `getById(id)`, `getPermissions(roleId)`
  - `departments`: `list()`, `getById(id)`, `getDefaultId()`, `create({ nome, descricao })`, `update(id, { nome, descricao })`, `remove(id)`, `countUsers(id)`
  - `users`: `listWithRelations()`, `getById(id)`, `getByIdWithRelations(id)`, `getByEmail(email)`, `create(uid, data)`, `update(id, fields)`
  - `contacts`: `listWithDepartments()`, `getById(id)`, `getByWaId(waId)`, `create(data)`, `update(id, fields)`
  - `conversations`: `listWithRelations({ status?, departamento? })`, `getById(id)`, `getByIdWithRelations(id)`, `findOpenByContactId(contactId)`, `findLatestByContactId(contactId)`, `create(data)`, `update(id, fields)`, `assignTransactional(id, assignedUserId, action)` (`firestore.runTransaction`), `getHistoryWithUsers(conversationId)`
  - `messages`: `listByConversationWithUsers(conversationId)`, `getById(id)`, `getByIdWithUser(id)`, `getByWaMessageId(waMessageId)`, `create(data)`, `update(id, fields)`
  - `quickReplies`: `listVisibleWithRelations(userId, departamentoId)`, `getById(id)`, `create(data)`, `update(id, fields)`, `remove(id)`
  - `auditLogs`: `create({ user_id, action, entity, entity_id, details, ip, created_at? })`, `listWithUsers({ usuario?, action?, limit? })`
  - `stats`: `getDashboardStats()`
  - `backup`: `exportSnapshot()`, `restoreSnapshot(snapshot, { preserveUserId? })` (snapshot replace em lotes de 400 operações, preservando `users/{preserveUserId}` se ausente no snapshot)

- [ ] **Step 1: Escrever testes unitários com Firestore/Auth mockados em `tests/unit/db-layer.test.js`**
  - Testar `init()` idempotente (cria 3 roles, 24 permissions, 1 department `'atendimento'` e 1 admin; chamar `init()` uma segunda vez não duplica nem sobrescreve).
  - Testar `conversations.assignTransactional()` (atualiza `assigned_user_id`, `status: 'em_atendimento'` e cria registro em `conversation_assignment_history`).
  - Testar `messages.listByConversationWithUsers()` ordenando por `criado_em ASC` usando apenas query de campo único (`where('conversation_id', '==', ...)`).
  - Testar `backup.exportSnapshot()` e `backup.restoreSnapshot()` removendo documentos excedentes e preservando `users/{preserveUserId}` quando ausente no snapshot.

- [ ] **Step 2: Rodar teste para confirmar falha**
  - Executar: `node --test tests/unit/db-layer.test.js`
  - Esperado: FAIL (antigo `src/db.js` ainda exporta apenas API SQLite).

- [ ] **Step 3: Implementar `src/db.js` sobre Cloud Firestore**
  - Suportar injeção opcional de `{ firestore, auth }` via `setDepsForTest` / `init(deps)` para testabilidade pura sem tocar no banco real nos testes unitários.
  - Garantir que toda query Firestore use no máximo 1 `where` simples ou 1 `orderBy` simples (zero necessidade de índice composto).
  - Implementar cache em memória leve para `roles` e `permissions` com `clearCache()` chamado no `restoreSnapshot`.
  - No `restoreSnapshot`, executar gravações e deleções em chunks de no máximo 400 operações por `WriteBatch`.

- [ ] **Step 4: Rodar teste e checagem de sintaxe**
  - Executar: `node --test tests/unit/db-layer.test.js` e `node --check src/db.js`
  - Esperado: PASS.

---

### Task 3: Autenticação Firebase (`middleware/auth.js`, `routes/auth.js` e `sockets/index.js`)

**Files:**
- Rewrite: `src/middleware/auth.js`
- Rewrite: `src/routes/auth.js`
- Rewrite: `src/sockets/index.js`
- Test: `tests/unit/auth-middleware.test.js`

**Interfaces:**
- Consumes: `getFirebaseAdmin()` (`auth.verifySessionCookie`, `auth.verifyIdToken`, `auth.createSessionCookie`, `auth.revokeRefreshTokens`), `db.users`, `db.roles`, `db.conversations`, `db.auditLogs`.
- Produces:
  - `src/middleware/auth.js`: `{ authenticate, authorize, ownOrManage, verifyAuthToken, setSessionCookie, clearSessionCookie, SESSION_EXPIRES_MS, COOKIE_NAME }`
  - `src/routes/auth.js`: `POST /api/auth/session`, `POST /api/auth/logout`, `GET /api/auth/me`, `POST /api/auth/login` (400 informativo direcionando ao fluxo Firebase Auth)
  - `src/sockets/index.js`: `function(io)` autenticando handshake via Session Cookie ou Firebase ID Token e autorizando `join:conversation` via `await db.conversations.getById(String(conversationId))`

- [ ] **Step 1: Escrever testes unitários em `tests/unit/auth-middleware.test.js`**
  - Testar `authenticate`: retorna `401` sem cookie/header; aceita Session Cookie válido e popula `req.user`; aceita `Authorization: Bearer <idToken>` como fallback; retorna `401` imediatamente quando usuário está com `ativo: false` no Firestore mesmo com cookie válido.
  - Testar `authorize`: admin (`cargo_nivel >= 3`) sempre passa; atendente com permissão passa; atendente sem permissão recebe `403`.
  - Testar `ownOrManage`: aceita quando `String(req.user.id) === String(req.params.id)` (inclusive IDs string como `"uid_Abc123"`) e exige permissão quando IDs diferem.

- [ ] **Step 2: Rodar teste para confirmar falha**
  - Executar: `node --test tests/unit/auth-middleware.test.js`
  - Esperado: FAIL.

- [ ] **Step 3: Implementar `src/middleware/auth.js`, `src/routes/auth.js` e `src/sockets/index.js`**
  - Em `src/middleware/auth.js`: implementar `verifyAuthToken({ cookieToken, bearerToken })` com `verifySessionCookie(cookieToken, true)` / `verifyIdToken(bearerToken, true)`, carregamento de perfil fresco do Firestore (`db.users.getByIdWithRelations(uid)`), checagem de `ativo === true`, `authorize` assíncrono usando `db.roles.getPermissions(req.user.cargo_id)`, e `ownOrManage` com comparação string.
  - Em `src/routes/auth.js`: `POST /api/auth/session` recebe `{ idToken }` (ou Bearer), valida `verifyIdToken(idToken, true)`, verifica usuário ativo no Firestore, cria Session Cookie de 7 dias (`createSessionCookie`), seta cookie `httpOnly`, grava `LOGIN` em `audit_logs` e retorna `{ error: null, user, deveTrocarSenha }`. `POST /api/auth/logout` identifica usuário via cookie (best-effort), registra `LOGOUT`, revoga refresh tokens (best-effort) e limpa cookie.
  - Em `src/sockets/index.js`: middleware `io.use(async (socket, next) => ...)` usando `verifyAuthToken`, e `join:conversation` assíncrono usando `String(conversationId)` nas salas.

- [ ] **Step 4: Rodar testes e checagem de sintaxe**
  - Executar: `node --test tests/unit/auth-middleware.test.js` e `node --check src/middleware/auth.js` `src/routes/auth.js` `src/sockets/index.js`
  - Esperado: PASS.

---

### Task 4: Rotas Administrativas e de Gestão (`users`, `departments`, `roles`, `quick-replies`, `audit`, `dashboard`)

**Files:**
- Rewrite: `src/routes/users.js`
- Rewrite: `src/routes/departments.js`
- Rewrite: `src/routes/roles.js`
- Rewrite: `src/routes/quick-replies.js`
- Rewrite: `src/routes/audit.js`
- Rewrite: `src/routes/dashboard.js`
- Test: `tests/unit/routes-core.test.js`

**Interfaces:**
- Consumes: `getFirebaseAdmin().auth`, `db.*`, `middleware/auth` (`authenticate`, `authorize`, `ownOrManage`).
- Produces: rotas REST assíncronas preservando contratos JSON `{ error: null, ... }` esperados pelo frontend.

- [ ] **Step 1: Escrever testes em `tests/unit/routes-core.test.js`**
  - Testar `POST /api/users`: cria usuário no Firebase Auth + Firestore; quando Firestore falha, executa rollback chamando `auth.deleteUser(uid)` e responde `500`.
  - Testar `PUT /api/users/:id`:
    - Usuário não-admin (`cargo_nivel: 1`) editando o próprio ID não consegue alterar `cargo_id`, `departamento_id` ou `ativo` (esses campos são ignorados).
    - `audit_logs.create` nunca recebe `senha` em `details`.
    - Admin alterando `ativo: false` chama `auth.updateUser(id, { disabled: true })` e `auth.revokeRefreshTokens(id)`.
  - Testar `DELETE /api/departments/:id`: bloqueia exclusão (`400`) se `countUsers(id) > 0`; exclui quando vazio usando ID string.

- [ ] **Step 2: Rodar teste para confirmar falha**
  - Executar: `node --test tests/unit/routes-core.test.js`
  - Esperado: FAIL.

- [ ] **Step 3: Implementar as 6 rotas assíncronas sobre `src/db.js` e `firebase-admin`**
  - Em `src/routes/users.js`: CRUD completo Firebase Auth + Firestore com rollback no `POST`, proteção contra auto-escalação de privilégio e sanitização de `senha` nos logs de auditoria no `PUT`, e desativação com `disabled: true` + `revokeRefreshTokens` no `DELETE`. Sem `parseInt` em IDs.
  - Em `src/routes/departments.js`, `roles.js`, `quick-replies.js`, `audit.js`, `dashboard.js`: converter todos os handlers para `async` com `try/catch`, IDs string e chamadas `await db.*`.

- [ ] **Step 4: Rodar testes e checagem de sintaxe**
  - Executar: `node --test tests/unit/routes-core.test.js` e `node --check` nos 6 arquivos.
  - Esperado: PASS.

---

### Task 5: Rotas de Atendimento, Backup, WhatsApp (`wa.js`) e `server.js`

**Files:**
- Rewrite: `src/routes/conversations.js`
- Rewrite: `src/routes/messages.js`
- Rewrite: `src/routes/contacts.js`
- Rewrite: `src/routes/uploads.js`
- Rewrite: `src/routes/backup.js`
- Rewrite: `src/wa.js`
- Modify: `src/server.js`
- Test: `tests/unit/routes-messaging-backup.test.js`

**Interfaces:**
- Consumes: `db.*`, `getFirebaseAdmin().auth`, `middleware/auth`, `middleware/upload`, `src/wa.js`.
- Produces: rotas REST assíncronas de atendimento/backup com IDs string, `wa.js` persistindo no Firestore, `server.js` com middleware global de erro JSON.

- [ ] **Step 1: Escrever testes em `tests/unit/routes-messaging-backup.test.js`**
  - Testar `conversations.js` e `messages.js` com IDs alfanuméricos Firestore (ex: `"conv_Abc-9"`, `"user_X1"`): atribuição transacional emite `conversationId: "conv_Abc-9"` (sem `Number(...)`/`NaN`) e `GET /api/messages?conversationId=conv_Abc-9` funciona.
  - Testar `POST /api/backup`: gera `.zip` contendo `firestore-backup.json` (sem hashes de senha).
  - Testar `POST /api/backup/restore`:
    - Rejeita `.zip` legado com apenas `database.sqlite` retornando `400` sem chamar `restoreSnapshot`.
    - Restaura `.zip` com `firestore-backup.json` passando `preserveUserId: req.user.id` e reconciliando `displayName`/`disabled` no Firebase Auth (best-effort).

- [ ] **Step 2: Rodar teste para confirmar falha**
  - Executar: `node --test tests/unit/routes-messaging-backup.test.js`
  - Esperado: FAIL.

- [ ] **Step 3: Implementar `conversations.js`, `messages.js`, `contacts.js`, `uploads.js`, `backup.js`, `wa.js` e `server.js`**
  - Eliminar todos os `parseInt(..., 10)` e `Number(conversationId)` em IDs de entidades.
  - Em `wa.js` e `contacts.js`: usar `await db.departments.getDefaultId()` em vez do inteiro `1` ao criar conversas.
  - Em `backup.js`: exportar/restaurar `firestore-backup.json` + `uploads/` + `wpa-session/`, reconciliar contas existentes no Firebase Auth (`updateUser({ displayName, disabled: !u.ativo })` em `try/catch` best-effort) e tratar `.zip` legado com `400`.
  - Em `server.js`: atualizar banner de boot (`Banco: Cloud Firestore (jcatendimento)` / `Autenticação: Firebase Authentication`), adicionar middleware de erro global Express `(err, req, res, next)` e manter shutdown limpo.

- [ ] **Step 4: Rodar testes e checagem de sintaxe**
  - Executar: `node --test tests/unit/routes-messaging-backup.test.js` e `node --check` nos 7 arquivos.
  - Esperado: PASS.

---

### Task 6: Integração do Frontend com Firebase Auth e Segurança para IDs String (`public/`)

**Files:**
- Modify: `public/login.html`
- Modify: `public/app.html`
- Modify: `public/js/app.js`
- Modify: `public/js/socket.js`
- Modify: `public/js/users.js`
- Modify: `public/js/conversations.js`
- Modify: `public/js/chat.js`
- Modify: `public/js/departments.js`
- Modify: `public/js/quickreplies.js`
- Test: `tests/unit/frontend-safety.test.js`

**Interfaces:**
- Consumes: `window.firebaseClient` (`public/js/firebase-bundle.js`), REST API `/api/auth/session`, `/api/auth/logout`, `/api/*` com IDs string.
- Produces: frontend SPA autenticando via Firebase Web SDK + Analytics no navegador e manipulando IDs string do Firestore com segurança.

- [ ] **Step 1: Escrever teste de verificação estática/comportamental em `tests/unit/frontend-safety.test.js`**
  - Verificar que `public/login.html` e `public/app.html` carregam `/js/firebase-bundle.js`.
  - Verificar que `public/login.html` usa `firebaseClient.signIn` e `POST /api/auth/session`.
  - Verificar que `public/js/users.js`, `conversations.js`, `departments.js`, `quickreplies.js` não contêm `onclick="...(${...id})"` sem aspas nem `parseInt(...uCargo...)` nem `u.id !== 1` nem `u.ativo === 1`.
  - Verificar que `public/js/chat.js` não usa `Number(p.conversationId)` nem `Number(this.conversaId)`.

- [ ] **Step 2: Rodar teste para confirmar falha**
  - Executar: `node --test tests/unit/frontend-safety.test.js`
  - Esperado: FAIL nos arquivos atuais do frontend.

- [ ] **Step 3: Atualizar `public/login.html`, `public/app.html` e os 7 módulos em `public/js/`**
  - `public/login.html`: incluir `<script src="/js/firebase-bundle.js"></script>`, autenticar com `window.firebaseClient.signIn(email, senha)`, obter `idToken` e enviar `POST /api/auth/session` com `{ idToken }`, exibindo mensagens amigáveis via `mapAuthError`.
  - `public/app.html`: incluir `<script src="/js/firebase-bundle.js"></script>` antes de `/js/api.js`.
  - `public/js/app.js`: no `logout()`, chamar `window.firebaseClient?.signOut()` + `POST /api/auth/logout`.
  - `public/js/socket.js`: obter `idToken` opcional do `window.firebaseClient` (se disponível) sem bloquear o handshake via cookie `httpOnly`.
  - `public/js/users.js`, `conversations.js`, `departments.js`, `quickreplies.js`: usar handlers por índice (`_lista[idx]`) e `Boolean(u.ativo)` e `u.id !== window.app.usuario?.id`.
  - `public/js/chat.js`: usar `String(...)` nas comparações de `conversationId` e atributo `data-msg-status-id` escapado para status.

- [ ] **Step 4: Rodar testes e checagem de sintaxe**
  - Executar: `node --test tests/unit/frontend-safety.test.js` e `node --check` em todos os arquivos de `public/js/`.
  - Esperado: PASS.

---

### Task 7: Atualização da Documentação, Revisão Completa de Sintaxe, Teste Ao Vivo e Abertura no Microsoft Edge

**Files:**
- Create: `scripts/check-syntax.js`
- Modify: `start.bat`
- Modify: `README.md`
- Modify: `docs/ARQUITETURA.md`
- Modify: `docs/BANCO_DE_DADOS.md`
- Modify: `docs/INSTALACAO.md`
- Modify: `docs/PERMISSOES.md`
- Modify: `docs/FLUXOS.md`
- Modify: `docs/PLANO_MVP.md`
- Modify: `docs/TESTES_E_ACEITE.md`

**Interfaces:**
- Consumes: toda a aplicação integrada das Tasks 1–6 e `data/firebase-service-account.json`.
- Produces: projeto documentado, sintaxe 100% verificada, testes unitários + smoke test ao vivo passando, servidor rodando em `http://localhost:3000` aberto no Microsoft Edge.

- [ ] **Step 1: Criar `scripts/check-syntax.js` e atualizar `start.bat`**
  - `scripts/check-syntax.js` percorre recursivamente `src/`, `public/js/`, `scripts/` e `tests/` e executa `node --check` em cada `.js` (e valida scripts inline de `public/login.html` e `public/app.html`), saindo com código `0` apenas se 100% estiverem válidos.
  - `start.bat`: garante rebuild de `public/js/firebase-bundle.js` se ausente e atualiza texto do banner para Firebase Authentication + Cloud Firestore.

- [ ] **Step 2: Atualizar todas as documentações do projeto**
  - Atualizar `README.md` e os 7 documentos em `docs/` (`ARQUITETURA.md`, `BANCO_DE_DADOS.md`, `INSTALACAO.md`, `PERMISSOES.md`, `FLUXOS.md`, `PLANO_MVP.md`, `TESTES_E_ACEITE.md`) refletindo a nova stack (Firebase Authentication, Cloud Firestore, `firebase` + `firebase-admin` + `esbuild`, Service Account, 10 coleções Firestore, backup `firestore-backup.json` e fluxo de login via `/api/auth/session`).

- [ ] **Step 3: Executar revisão completa de sintaxe, build do cliente e suíte unitária**
  - Executar:
    1. `npm.cmd run build:client`
    2. `npm.cmd run check`
    3. `npm.cmd test`
  - Esperado: build concluído, 0 erros de sintaxe em todo o projeto e 100% dos testes unitários passando.

- [ ] **Step 4: Subir o servidor, validar fluxo real no `jcatendimento` (com limpeza) e abrir no Microsoft Edge**
  - Iniciar `node src/server.js` (em background/daemon).
  - Verificar `GET /api/health` (`200 OK`), login real via Firebase Auth REST/SDK com admin seedado + `POST /api/auth/session` + `GET /api/auth/me` + `GET /api/dashboard/stats` + criação/remoção de departamento temporário de teste (limpando qualquer dado de teste criado!).
  - Abrir `http://localhost:3000` no Microsoft Edge (`Start-Process msedge "http://localhost:3000"`).
  - Confirmar processo do servidor ativo e respondendo.
