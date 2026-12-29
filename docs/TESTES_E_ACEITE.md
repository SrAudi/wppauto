# TESTES E ACEITE — Central de Atendimentos JC (WPP Helpdesk)

**Versão:** 2.0  
**Data:** 2026-12-23  
**Ambiente:** Windows 10/11 · Firebase Authentication + Cloud Firestore (`jcatendimento`)

---

## 1. Estratégia de verificação automatizada

O projeto possui três comandos oficiais de verificação executados com `npm.cmd`:

```powershell
# 1. Empacota src/client/firebase-init.js em public/js/firebase-bundle.js
npm.cmd run build:client

# 2. Valida sintaxe de todos os .js (src/, public/js/, scripts/, tests/) + scripts inline HTML
npm.cmd run check

# 3. Executa toda a suíte unitária (node --test tests/unit/*.test.js)
npm.cmd test
```

### Suítes unitárias em `tests/unit/`
- `firebase-admin.test.js`: carregamento de Service Account (prioridade de variáveis, JSON inválido, arquivo ausente, `FIREBASE_DATABASE_ID`).
- `db-layer.test.js`: camada Cloud Firestore (seed idempotente, CRUD das coleções, queries sem índice composto, atribuição transacional, `exportSnapshot` / `restoreSnapshot` e limpeza de cache).
- `auth-middleware.test.js`: `authenticate` (cookie e Bearer), `authorize`, `ownOrManage`, rotas `/api/auth/*` e Socket.IO autenticado.
- `routes-core.test.js`: `/api/users` (rollback/compensação Auth, bloqueio de auto-elevação e autodesativação, `reauthRequired`, ordenação Firestore antes de `revokeRefreshTokens`, redação de senha em `audit_logs`), `/api/roles`, `/api/departments`, `/api/quick-replies`, `/api/audit`, `/api/dashboard`.
- `routes-messaging-backup.test.js`: `/api/conversations` (incluindo autorização e auditoria em `reopen`), `/api/messages`, `/api/contacts`, `/api/backup` (exportação `firestore-backup.json`, validação pré-lote e deduplicação no restore *snapshot replace*, reconciliação Auth preservando admin atual, rejeição de `.zip` SQLite legado), `wa.js`.
- `frontend-safety.test.js`: proteção de IDs string, `Boolean(ativo)`, ausência de `parseInt` em IDs e integração `firebaseClient`.

---

## 2. Casos de teste funcionais

| ID | Cenário | Resultado esperado |
|----|---------|--------------------|
| CT-01 | Inicialização do servidor | `node src/server.js` inicializa `firebase-admin`, executa seed idempotente no Firestore (`jcatendimento`), responde `200` em `GET /api/health`. |
| CT-02 | Login via Firebase Auth | `login.html` autentica via `window.firebaseClient.signIn()` → envia `{ idToken }` para `POST /api/auth/session` → retorna `200` e define cookie `wpp_session` (`httpOnly`). Credenciais inválidas exibem erro amigável em português. |
| CT-03 | Bloqueio de rota legada | `POST /api/auth/login` retorna `400` (`use_firebase_auth`). |
| CT-04 | Sem senha em Firestore/auditoria | Documentos em `users/{uid}` não possuem `senha_hash`; `audit_logs.details` omite `senha`/`password`/`senha_hash`/`passwordhash`. |
| CT-05 | RBAC em rotas protegidas | Usuário sem permissão recebe `403` (ex.: atendente em `POST /api/users` ou `/api/backup`). |
| CT-06 | Auto-elevação bloqueada | Usuário não-admin editando o próprio perfil em `PUT /api/users/:id` não altera `cargo_id`, `departamento_id` ou `ativo`. |
| CT-07 | Logout e revogação | `POST /api/auth/logout` registra `LOGOUT`, revoga refresh tokens (best-effort) e limpa cookie `wpp_session`. |
| CT-08 | Conexão WhatsApp via QR | Na aba **WhatsApp**, clicar em **Conectar** exibe QR Code via evento `wa:status`; após leitura, status muda para `conectado`. |
| CT-09 | Recebimento e envio em tempo real | Mensagens gravadas em `messages` (Cloud Firestore) e transmitidas via Socket.IO (`message:new`, `message:sent`, `message:status`). |
| CT-10 | Atribuição/transferência transacional | `POST /api/conversations/:id/assign` e `/transfer` atualizam `conversations/{id}` e criam registro em `conversation_assignment_history` atomicamente. |
| CT-11 | Upload e download de anexos | `POST /api/uploads` grava em `data/uploads/`; `GET /api/uploads/:filename` exige autenticação e bloqueia path traversal. |
| CT-12 | Importação de histórico (`.txt`) | `POST /api/contacts/import` cria/reutiliza contato e conversa e grava mensagens em `messages`. |
| CT-13 | Respostas rápidas | `GET /api/quick-replies` retorna próprias, do departamento e compartilhadas; edição/exclusão restrita ao autor ou admin. |
| CT-14 | Dashboard e auditoria | `GET /api/dashboard/stats` retorna contadores das coleções + status WhatsApp; `GET /api/audit` lista logs ordenados por `created_at` desc. |
| CT-15 | Backup e restauração Firestore | `POST /api/backup` gera `.zip` com `firestore-backup.json` + `uploads/` + `wpa-session/`; `POST /api/backup/restore` restaura via *snapshot replace* (`reiniciarNecessario: false`); `.zip` legado com `database.sqlite` retorna `400 backup_incompativel`. |

---

## 3. Casos de teste de segurança

| ID | Teste | Esperado |
|----|-------|----------|
| SEG-01 | Acessar `GET /api/auth/me` sem sessão | `401 Unauthorized` |
| SEG-02 | Acessar `/api/backup` ou `/api/users` sem permissão | `403 Forbidden` |
| SEG-03 | Enviar anexo com extensão fora de `UPLOAD_ALLOWED_EXTENSIONS` | `400 upload_invalido` |
| SEG-04 | Tentar path traversal em `/api/uploads/:filename` ou `/api/backup/:filename` | `400 nome_invalido` |
| SEG-05 | Verificar `data/firebase-service-account.json` no Git e em `public/` | Ignorado pelo `.gitignore`, nunca servido via HTTP |
| SEG-06 | `DELETE /api/users/:id` no próprio UID | `400 nao_pode_autodesativar` |

---

## 4. Teste ao vivo (smoke test em `jcatendimento`)

Roteiro executado contra o projeto real `jcatendimento` (sem deixar dados de teste residuais):
1. Subir `node src/server.js` e confirmar `GET /api/health` (`200`).
2. Confirmar `GET /api/auth/me` sem autenticação (`401`).
3. Autenticar conta admin seedada (`SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`) no Firebase Authentication e obter `idToken`.
4. Trocar `idToken` em `POST /api/auth/session` (`200` + cookie `wpp_session` `httpOnly`).
5. Verificar `GET /api/auth/me`, `GET /api/roles`, `GET /api/departments`, `GET /api/users` e `GET /api/dashboard/stats` (`200`).
6. Criar departamento temporário (`POST /api/departments` → `201` com ID string) e removê-lo em seguida (`DELETE /api/departments/:id` → `200`).

---

## 5. Critérios de aceitação da migração Firebase

- [x] `firebase-admin` v14 modular + `firebase` SDK Web instalados e `sql.js`/`bcryptjs`/`jsonwebtoken` removidos
- [x] `npm.cmd run build:client` concluído sem erros
- [x] `npm.cmd run check` concluído com 0 erros de sintaxe em todo o projeto
- [x] `npm.cmd test` concluído com 100% dos testes unitários passando
- [x] Smoke test ao vivo contra `jcatendimento` aprovado com limpeza completa
- [x] `README.md`, `start.bat` e todos os 7 arquivos em `docs/` atualizados
- [ ] Validação manual em LAN com conta WhatsApp real conectada via QR Code
