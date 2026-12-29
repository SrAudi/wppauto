# ARQUITETURA — Central de Atendimentos JC (WPP Helpdesk)

**Versão:** 2.0  
**Data:** 2026-12-23  
**Status:** Implementado (Firebase Authentication + Cloud Firestore)

---

## 1. Princípio arquitetural

**Monolito Node.js de processo único com serviços gerenciados do Firebase para identidade e dados.**  
O processo Node.js/Express (`src/server.js`) centraliza:

- API REST (`/api/*`) com RBAC obrigatório
- Frontend estático (`public/login.html`, `public/app.html`, `public/js/firebase-bundle.js`)
- Conexão WhatsApp (Baileys + sessão local `data/wpa-session/`)
- Upload e download autenticado de anexos (Multer + `data/uploads/`)
- Eventos em tempo real (Socket.IO autenticado)
- Validação de identidade e administração de usuários via `firebase-admin` v14 modular
- Persistência principal no **Cloud Firestore (`jcatendimento`)**

O navegador **não acessa o Firestore diretamente**. Toda regra de negócio, RBAC, auditoria e envio via WhatsApp permanece centralizada no backend Express.

---

## 2. Visão geral de componentes

```text
+-----------------------------------+    HTTP/REST + Socket.IO    +----------------------------------+
|     Navegador (Windows / LAN)     | <=========================> |     Node.js + Express + HTTP     |
| HTML + Tailwind CDN + JS puro     |                             |        src/server.js             |
| src/client/firebase-init.js       |                             +----------------+-----------------+
|   -> public/js/firebase-bundle.js |                                              |
| (SDK Web firebase + Analytics*)   |           +-----------------+----------------+----------------+-----------------+
+-----------------+-----------------+           |                 |                |                |                 |
                  |                     +-------v-------+ +-------v-------+ +------v------+ +-------v-------+ +-------v-------+
                  | signIn/signOut      | src/firebase- | |   src/db.js   | |  src/wa.js  | | src/routes/*  | | src/sockets/  |
                  | (E-mail/senha)      | admin.js      | | Firestore     | | Baileys     | | REST API      | | Socket.IO     |
                  v                     | Auth + Admin  | | 10 coleções   | | QR/sessão   | | RBAC/Upload   | | autenticado   |
     +-------------------------+        +-------+-------+ +-------+-------+ +------+------+ +-------+-------+ +-------+-------+
     | Firebase Authentication | <--------------+                 |                |                |
     | (Projeto: jcatendimento)|                                  |                |                |
     +-------------------------+                                  v                v                v
                                                        +------------------+  +------------------------+
                                                        | Cloud Firestore  |  | Armazenamento local    |
                                                        | (jcatendimento)  |  | data/uploads/          |
                                                        | 10 coleções      |  | data/wpa-session/      |
                                                        +------------------+  | data/backups/          |
                                                                              | data/firebase-service- |
                                                                              | account.json (privado) |
                                                                              +------------------------+
```

\* `getAnalytics(app)` é executado exclusivamente no navegador protegido por `isSupported()`.

---

## 3. Camadas e responsabilidades

### 3.1. Camada cliente (frontend)
- Páginas estáticas servidas de `public/`: `login.html` e `app.html`.
- `src/client/firebase-init.js` (ESM) inicializa o SDK Web `firebase` para o projeto `jcatendimento` (`initializeApp`, `getAuth` com `browserLocalPersistence`, `getAnalytics` protegido por `isSupported()`) e expõe `window.firebaseClient` (`app`, `auth`, `getAnalyticsInstance`, `signIn`, `signOut`, `getIdToken`, `mapAuthError`).
- Empacotado via `esbuild` (`npm.cmd run build:client`) em `public/js/firebase-bundle.js` (formato IIFE), evitando dependência de bare imports ou CDN externo do Firebase.
- Estilização via Tailwind CSS (CDN) + `public/css/style.css`.
- Comunicação REST via `window.api` (`credentials: 'same-origin'`) e tempo real via `window.socketIO`.
- Todos os IDs manipulados no frontend são tratados como **strings** (nunca `parseInt`), e `ativo` é avaliado como booleano (`Boolean(u.ativo)`).

### 3.2. Camada Firebase Admin (`src/firebase-admin.js`)
- Usa **`firebase-admin` v14 modular** (`firebase-admin/app`, `firebase-admin/auth`, `firebase-admin/firestore`).
- Ordem de resolução das credenciais de Service Account:
  1. `FIREBASE_SERVICE_ACCOUNT_JSON` (JSON inline)
  2. `FIREBASE_SERVICE_ACCOUNT_PATH` (caminho configurado)
  3. `data/firebase-service-account.json` (padrão local)
  4. `GOOGLE_APPLICATION_CREDENTIALS` (fallback padrão Google)
- Banco Firestore alvo: `(default)` por padrão, ou `FIREBASE_DATABASE_ID` caso definido.
- Se a credencial não existir ou for inválida, lança erro explícito em português orientando onde baixar e salvar a chave.

### 3.3. Camada de autenticação e autorização (`src/middleware/auth.js` e `src/routes/auth.js`)
- `POST /api/auth/session`: valida o `idToken` via `auth.verifyIdToken(idToken, true)`, confirma `users/{uid}` com `ativo === true`, gera **Firebase Session Cookie** (`auth.createSessionCookie`, validade padrão de 7 dias, configurável de 1 a 14 dias em `SESSION_EXPIRES_DAYS`), grava cookie `wpp_session` (`httpOnly`, `sameSite: 'lax'`, `secure` quando `NODE_ENV=production`) e registra `LOGIN` em `audit_logs`.
- `POST /api/auth/login`: rota legada desativada (retorna `400 use_firebase_auth`).
- `POST /api/auth/logout`: registra `LOGOUT` (best-effort), revoga refresh tokens via `auth.revokeRefreshTokens(uid)` (best-effort) e limpa `wpp_session`.
- `authenticate`: valida cookie `wpp_session` via `verifySessionCookie(token, true)` (prioritário) ou header `Authorization: Bearer <idToken>` via `verifyIdToken(token, true)`. Rejeita com `401` se usuário inexistente ou `ativo !== true`.
- `authorize(codigo)`: libera automaticamente para `cargo_nivel >= 3` (`admin`) ou se `codigo` estiver presente em `roles/{cargo_id}.permissions` (com cache leve de 60s em memória).
- `ownOrManage(permissionCode)`: libera se `String(req.user.id) === String(req.params.userId || req.params.id)`; caso contrário delega a `authorize(permissionCode)`.

### 3.4. Camada de API (Express)
Rotas registradas em `src/server.js`:
- `/api/auth`, `/api/users`, `/api/departments`, `/api/roles`
- `/api/conversations`, `/api/messages`, `/api/contacts`
- `/api/uploads`, `/api/quick-replies`, `/api/audit`
- `/api/dashboard`, `/api/whatsapp`, `/api/backup`
- `/api/health` (pública)
- Middleware global de erro retorna JSON limpo sem expor stack traces.

### 3.5. Camada de dados (`src/db.js` — Cloud Firestore)
- Repositório assíncrono sobre 10 coleções do Cloud Firestore (detalhes em [BANCO_DE_DADOS.md](BANCO_DE_DADOS.md)).
- Todas as queries usam no máximo **1 filtro simples OU 1 ordenação simples** (cobertos automaticamente por índices de campo único do Firestore), realizando filtros combinados, ordenações secundárias e joins de exibição em memória no Node.js.
- Cache em memória de `roles` (TTL 60s), invalidado em atualizações, no `init()` e no `finally` de `restoreSnapshot()`.
- `assignTransactional` usa `firestore.runTransaction` para atualizar `conversations/{id}` e gravar `conversation_assignment_history` atomicamente.
- `db.init()` executa seed idempotente de cargos, 24 permissões, departamento padrão (`atendimento`) e administrador inicial (`SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`).

### 3.6. Camada de WhatsApp (`src/wa.js` — Baileys)
- Auth state salvo localmente em `data/wpa-session/`.
- Reconecta automaticamente se houver sessão válida; senão gera QR Code e emite `wa:status` via Socket.IO.
- Mensagens recebidas são gravadas no Cloud Firestore e emitidas para a sala `String(conversationId)` via Socket.IO.
- Atualiza status de entrega/leitura via `handleMessagesUpdate` e emite `message:status`.

### 3.7. Camada de tempo real (`src/sockets/index.js`)
- Middleware `io.use` autentica handshake via cookie `wpp_session` ou `socket.handshake.auth.token` (Firebase ID Token), reutilizando `verifyAuthToken`.
- Evento `join:conversation` valida existência da conversa e aplica `usuarioTemAcessoConversa(user, conversation)` antes de executar `socket.join(String(conversationId))`.

### 3.8. Camada de arquivos locais (`data/uploads/` e `data/backups/`)
- Uploads gerenciados por Multer (`src/middleware/upload.js`) com UUID + extensão sanitizada, limite de `MAX_UPLOAD_MB` e allowlist `UPLOAD_ALLOWED_EXTENSIONS`.
- Download somente via `GET /api/uploads/:filename` autenticado e protegido contra path traversal.
- Backups gerenciados por JSZip (`src/routes/backup.js`) em `data/backups/`.

---

## 4. Fluxos de exemplo

### Envio de mensagem (`POST /api/messages`)
1. `authenticate` + `authorize('messages.send')`.
2. Valida acesso de envio (admin, supervisor do departamento ou responsável atribuído).
3. Persiste a mensagem no Firestore com `direction: 'outgoing'`, `user_id: req.user.id`, `status: 'enviado'`.
4. Envia via Baileys (`wa.sendMessage` / `wa.sendRaw`) se conectado; atualiza status para `entregue` (com `wa_message_id`) ou `erro`.
5. Atualiza `ultimo_atendimento_em` da conversa e emite `message:sent` para a sala `conversationId`.

### Recebimento de mensagem (WhatsApp → interface)
1. Baileys recebe evento de mensagem.
2. Busca/cria contato (`wa_id`) e conversa aberta (usando `departamento_id` do contato ou `departments.getDefaultId()`).
3. Grava mensagem em `messages` (`direction: 'incoming'`) e emite `message:new` para os clientes na sala `String(conversationId)`.

---

## 5. Segurança na arquitetura

| Camada | Controle |
|--------|----------|
| Identidade | Firebase Authentication (E-mail/senha); sem `senha_hash` no Firestore |
| Sessão | Session Cookie `wpp_session` (`httpOnly`, `sameSite: 'lax'`, `secure` em produção) + Bearer ID Token, ambos com `checkRevoked: true` |
| Credenciais do servidor | Service Account em `data/firebase-service-account.json` (gitignored, fora de `public/`) |
| Autorização | RBAC no Express e no Socket.IO; bloqueio de auto-elevação em `PUT /api/users/:id` |
| Auditoria | `audit_logs` remove campos `senha`, `password`, `senha_hash` e `passwordhash` |
| Uploads e sessão WA | Fora de `public/`; validação de extensão/tamanho; proteção contra path traversal |
| Erros | Respostas JSON padronizadas sem stack traces |
| Rede | Uso exclusivo em LAN (TCP 3000 apenas em Rede privada) |

---

## 6. Decisão de single-instance

A aplicação continua operando como uma única instância Node.js em uma única máquina devido ao estado local do Baileys em `data/wpa-session/` e dos anexos em `data/uploads/`. O banco e a autenticação ficam na nuvem do Firebase (`jcatendimento`), eliminando a dependência de arquivo local `database.sqlite`.
