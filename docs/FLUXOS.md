# FLUXOS — Central de Atendimentos JC (WPP Helpdesk)

**Versão:** 2.0  
**Data:** 2026-12-23  
**Base:** Firebase Authentication + Cloud Firestore (`jcatendimento`) + Baileys + Socket.IO

---

## 1. Fluxo de inicialização (`src/server.js`)

1. Carrega variáveis do `.env` (sem dependência `dotenv`, compatível com CRLF).
2. Inicializa Express, servidor HTTP e Socket.IO autenticado (`src/sockets/index.js`).
3. Executa `db.init()`:
   - Carrega credenciais de Service Account via `src/firebase-admin.js` (padrão `data/firebase-service-account.json`).
   - Executa seed idempotente de `roles` (3), `permissions` (24), `departments` (`'atendimento'`) e administrador inicial (`SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`) no Firebase Auth + `users/{uid}`.
4. Inicializa Baileys (`wa.connect()`):
   - Se houver sessão válida em `data/wpa-session/`, reconecta automaticamente (`status: 'conectado'`).
   - Se não houver sessão, gera QR Code e emite `wa:status` via Socket.IO.
5. Sobe o servidor em `HOST:PORT` (padrão `0.0.0.0:3000`).

### Eventos Socket.IO de status do WhatsApp
| Evento | Direção | Payload | Quando ocorre |
|--------|---------|---------|---------------|
| `wa:status` | servidor → cliente | `{ status: 'conectando' \| 'conectado' \| 'desconectado' \| 'qr', qr: string \| null, error: string \| null }` | Mudança de status ou geração de QR Code da sessão Baileys |

---

## 2. Fluxo de autenticação (`login.html` → `/api/auth/session` → logout)

### Login
1. Usuário acessa `/login.html` (ou é redirecionado por `app.js` se `/api/auth/me` retornar `401`).
2. Preenche e-mail e senha; `login.html` chama `window.firebaseClient.signIn(email, senha)` (bundle `public/js/firebase-bundle.js`, SDK Web `firebase`).
3. Em caso de erro no Firebase Auth, `window.firebaseClient.mapAuthError(err)` exibe mensagem em português (`auth/invalid-credential`, `auth/wrong-password`, `auth/user-not-found`, `auth/user-disabled`, `auth/too-many-requests`, `auth/invalid-email`, `auth/network-request-failed`, etc.).
4. Em caso de sucesso, o cliente obtém o `idToken` e envia `POST /api/auth/session` com `{ idToken }`.
5. Backend (`src/routes/auth.js`):
   - Valida o `idToken` via `auth.verifyIdToken(idToken, true)`.
   - Busca `users/{uid}` no Firestore e confirma `ativo === true`.
   - Cria **Firebase Session Cookie** via `auth.createSessionCookie(idToken, { expiresIn })` (7 dias por padrão, configurável 1–14 dias via `SESSION_EXPIRES_DAYS`).
   - Define o cookie `wpp_session` (`httpOnly`, `sameSite: 'lax'`, `secure` apenas quando `NODE_ENV=production`).
   - Grava `LOGIN` em `audit_logs` (best-effort) e retorna `{ error: null, user, deveTrocarSenha }`.
6. Se `POST /api/auth/session` falhar ou estiver sem rede, o cliente executa `window.firebaseClient.signOut()` e exibe o erro.
7. Se suceder, redireciona para `/app.html`.

> A rota legada `POST /api/auth/login` retorna `400` (`use_firebase_auth`), orientando o uso de Firebase Auth + `POST /api/auth/session`.

### Requisições subsequentes e Socket.IO
- REST: `window.api` usa `credentials: 'same-origin'` (envia cookie `wpp_session`). Clientes programáticos também podem enviar `Authorization: Bearer <idToken>`.
- Socket.IO: `public/js/socket.js` envia `auth.token` (quando `firebaseClient.getIdToken()` está disponível) além do cookie `httpOnly` `wpp_session` enviado automaticamente pelo navegador.

### Logout
1. Usuário clica em **Sair** (`app.logout()` em `public/js/app.js`).
2. Frontend chama `window.firebaseClient.signOut()`.
3. Frontend chama `POST /api/auth/logout`.
4. Backend identifica o usuário (cookie ou bearer), grava `LOGOUT` em `audit_logs` (best-effort), chama `auth.revokeRefreshTokens(uid)` (best-effort) e limpa o cookie `wpp_session`.
5. Frontend limpa o cookie local e redireciona para `/login.html`.

---

## 3. Fluxo de gestão de usuários (`src/routes/users.js`)

- **Criar (`POST /api/users`):** cria usuário no Firebase Auth (`auth.createUser`) e grava perfil em `users/{uid}` (sem `senha_hash`). Se falhar a gravação no Firestore, executa rollback (`auth.deleteUser(uid)`).
- **Editar (`PUT /api/users/:id`):**
  - Protegido por `ownOrManage('users.edit')`.
  - Não-admin sem `users.edit` editando o próprio perfil pode alterar apenas `nome`, `email` e `senha`.
  - Bloqueia autodesativação (`400 nao_pode_autodesativar`) quando `id === req.user.id` e `ativo: false`.
  - Sincroniza `displayName`, `email`, `password` e `disabled: !ativo` no Firebase Auth; se a atualização no Firestore falhar após o Auth, tenta compensação best-effort restaurando `email`, `displayName` e `disabled: !existing.ativo`.
  - Persiste no Firestore **antes** de chamar `auth.revokeRefreshTokens(id)` (best-effort) quando desativado.
  - Retorna `reauthRequired: isSelf && (emailChanged || Boolean(senha))` para que `perfil.js` encerre a sessão local e redirecione para `/login.html`.
  - Registra `UPDATE_USER` em `audit_logs` sem nenhum campo de senha.
- **Desativar (`DELETE /api/users/:id`):** bloqueia autodesativação, define `disabled: true` no Auth, atualiza `ativo: false` no Firestore e revoga refresh tokens (best-effort).

---

## 4. Fluxo de atendimento, atribuição e transferência

1. Mensagem chega via Baileys (`src/wa.js`).
2. Backend busca/cria contato em `contacts` por `wa_id`.
3. Busca conversa aberta para o contato ou cria nova em `conversations` com `departamento_id` do contato (ou `departments.getDefaultId()`, padrão `'atendimento'`) e `status: 'pendente'`.
4. Grava mensagem em `messages` (`direction: 'incoming'`) e emite `message:new` para a sala `String(conversationId)` (e `conversation:new` para nova conversa).
5. Atendente/supervisor/admin assume ou transfere via `POST /api/conversations/:id/assign` ou `POST /api/conversations/:id/transfer`.
6. Backend executa `db.conversations.assignTransactional(id, alvo, acao)` usando `firestore.runTransaction` (atualiza `assigned_user_id`, `status: 'em_atendimento'`, `ultimo_atendimento_em` e cria registro em `conversation_assignment_history`).
7. Emite `conversation:assigned` via Socket.IO e registra `ASSIGN_CONVERSATION` ou `TRANSFER_CONVERSATION` em `audit_logs`.
8. Encerramento (`POST /api/conversations/:id/close`) define `status: 'resolvida'` e `fechado_em`; reabertura (`POST /api/conversations/:id/reopen`) exige `podeGerirAtribuicao`, define `status: 'pendente'` e `fechado_em: null`, registra `REOPEN_CONVERSATION` em `audit_logs` e emite `conversation:status_changed`.

### Status válidos de conversa
`pendente` · `em_atendimento` · `aguardando_cliente` · `resolvida`

### Eventos Socket.IO de conversas e mensagens
| Evento | Direção | Payload | Quando ocorre |
|--------|---------|---------|---------------|
| `conversation:new` | servidor → cliente | `{ conversation }` | Nova conversa criada |
| `conversation:assigned` | servidor → cliente | `{ conversationId, assigned_user_id, status }` | Conversa assumida ou transferida |
| `conversation:status_changed` | servidor → cliente | `{ conversationId, status }` | Encerramento ou reabertura |
| `message:new` | servidor → cliente | mensagem recebida + `conversationId` | Mensagem recebida do WhatsApp |
| `message:sent` | servidor → cliente | mensagem enviada + `conversationId` | Mensagem enviada pela interface |
| `message:status` | servidor → cliente | `{ messageId, status }` | Confirmação de envio/entrega/leitura |
| `joined` | servidor → cliente | `{ conversationId }` | Cliente autorizado entrou na sala |
| `erro` | servidor → cliente | `{ codigo, message }` | Acesso negado ou conversa inexistente |

---

## 5. Fluxo de envio de mensagens (`POST /api/messages`)

1. Middleware valida `authenticate`, `authorize('messages.send')` e permissão de envio na conversa.
2. Persiste imediatamente em `messages` (`direction: 'outgoing'`, `user_id: req.user.id`, `status: 'enviado'`).
3. Se WhatsApp estiver conectado, envia via `wa.sendMessage` (texto) ou `wa.sendRaw` (mídia de `data/uploads/`) e atualiza status para `entregue` (com `wa_message_id`) ou `erro`.
4. Atualiza `ultimo_atendimento_em` na conversa e emite `message:sent` para a sala `String(conversationId)`.

---

## 6. Fluxo de upload e download de anexos

1. Upload via `POST /api/uploads` (multipart, campo `arquivo`, exige `messages.send`).
2. Multer valida extensão (`UPLOAD_ALLOWED_EXTENSIONS`) e tamanho (`MAX_UPLOAD_MB`) e grava em `data/uploads/` com nome `UUID + extensão`.
3. Download apenas via `GET /api/uploads/:filename` autenticado, com validação contra path traversal.

---

## 7. Fluxo de importação de histórico (`.txt`)

1. Admin envia arquivo `.txt` exportado pelo WhatsApp para `POST /api/contacts/import` (exige `contacts.import`).
2. Backend interpreta linhas `DD/MM/AAAA, HH:MM - Remetente: mensagem`, cria/atualiza `contact` e `conversation` (com `departments.getDefaultId()` quando necessário) e grava as mensagens em `messages`.
3. Remove o arquivo temporário no bloco `finally` e registra `IMPORT_HISTORY` em `audit_logs`.

---

## 8. Fluxo de respostas rápidas

1. `GET /api/quick-replies` retorna respostas próprias, do departamento do usuário e compartilhadas.
2. `POST /api/quick-replies`, `PUT /api/quick-replies/:id` e `DELETE /api/quick-replies/:id` exigem `quickreplies.manage` (edição/exclusão restrita ao autor ou admin).

---

## 9. Fluxo de auditoria e dashboard

- **Auditoria (`GET /api/audit`):** exige `audit.view`, consulta `audit_logs` ordenado por `created_at` desc (índice de campo único), aplica filtros de `usuario`/`action` em memória e enriquece `usuario_nome`.
- **Dashboard (`GET /api/dashboard/stats`):** exige `audit.view`, consolida contadores das coleções `conversations`, `messages` e `users` em memória (total, por status, mensagens totais e nas últimas 24h, atendentes ativos, usuários ativos) junto com o status atual do WhatsApp (`wa.getStatus()`).

---

## 10. Fluxo de backup e restauração (`src/routes/backup.js`)

### Backup (`POST /api/backup` — exige `backup.manage`)
1. Chama `db.backup.exportSnapshot()`, serializando as 10 coleções do Firestore em `firestore-backup.json` (`{ version: 1, exportedAt, collections }`, sem hashes de senha).
2. Empacota `firestore-backup.json` + arquivos de `data/uploads/` + arquivos de `data/wpa-session/` em `data/backups/backup-YYYY-MM-DDTHH-mm-ss.zip`.
3. Registra `BACKUP` em `audit_logs` e retorna `{ error: null, backup: nome }`.

### Restauração (`POST /api/backup/restore` — exige `backup.manage`)
1. Aceita JSON `{ arquivo }` (de `data/backups/`) ou upload multipart `.zip` (campo `arquivo`).
2. Rejeita backups legados que contenham `database.sqlite` sem `firestore-backup.json` (`400 backup_incompativel`).
3. Executa `db.backup.restoreSnapshot(snapshot, { preserveUserId: req.user.id })`: valida previamente todas as coleções conhecidas presentes e suas entradas (retornando `400 backup_invalido` antes de qualquer lote), deduplica IDs repetidos (last-write-wins), ignora coleções omitidas e substitui as coleções presentes em lotes de até 400 operações, preservando o UID do admin atual caso ausente no snapshot e limpando o cache de `roles` no `finally`.
4. Reconcilia `displayName` e `disabled: !ativo` das contas existentes no Firebase Auth (best-effort), nunca desativando `preserveUserId`.
5. Extrai `uploads/` e `wpa-session/` com validação contra path traversal, registra `RESTORE` em `audit_logs` e responde com `reiniciarNecessario: false`.
