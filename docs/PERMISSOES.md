# PERMISSÕES — Central de Atendimentos JC (WPP Helpdesk)

**Versão:** 2.0  
**Data:** 2026-12-23  
**Modelo:** Firebase Authentication + RBAC no backend Express e Socket.IO (Cloud Firestore)

---

## 1. Modelo de autenticação e autorização

- **Autenticação:** e-mail e senha validados pelo **Firebase Authentication** (`window.firebaseClient.signIn()`). O backend (`src/middleware/auth.js`) valida o **Firebase Session Cookie** `httpOnly` (`wpp_session`, 7 dias por padrão) ou `Authorization: Bearer <idToken>`, sempre com verificação de revogação (`checkRevoked: true`) e perfil `users/{uid}` com `ativo === true` no Cloud Firestore.
- **Autorização obrigatória no backend:** aplicada em todas as rotas protegidas da API REST e no Socket.IO (`src/sockets/index.js`). Ocultar botões no frontend é apenas UX, nunca controle de segurança.
- **Modelo RBAC:** cada documento em `users/{uid}` referencia um `cargo_id` na coleção `roles`; cada cargo armazena um `nivel` hierárquico e o array `permissions: string[]`.
- **Admin irrestrito:** usuários com `cargo_nivel >= 3` passam automaticamente pelo middleware `authorize(codigo)`.

---

## 2. Cargos padrão (seed em `roles`)

| ID do documento | Nome | Nível | Permissões atribuídas por padrão |
|-----------------|------|-------|----------------------------------|
| `admin` | Administrador | 3 | Todas as **24 permissões** |
| `supervisor` | Supervisor | 2 | **15 permissões:** `users.view`, `roles.view`, `departments.view`, `conversations.view`, `conversations.assign`, `conversations.transfer`, `conversations.close`, `messages.send`, `messages.view`, `contacts.view`, `contacts.edit`, `quickreplies.view`, `quickreplies.manage`, `wa.view_status`, `audit.view` |
| `atendente` | Atendente | 1 | **12 permissões:** `users.view`, `users.manage_own`, `roles.view`, `departments.view`, `conversations.view`, `conversations.transfer`, `conversations.close`, `messages.send`, `messages.view`, `contacts.view`, `quickreplies.view`, `wa.view_status` |

---

## 3. Permissões granulares (24 permissões em `permissions`)

### 3.1. Usuários (`usuarios`)
| Código | Descrição |
|--------|-----------|
| `users.view` | Ver lista de usuários |
| `users.create` | Criar usuário (Firebase Auth + Firestore) |
| `users.edit` | Editar usuário (incluindo senha, cargo, departamento e ativo) |
| `users.delete` | Desativar usuário (`disabled: true` + revogação de tokens + `ativo: false`) |
| `users.manage_own` | Gerenciar próprio perfil |

### 3.2. Cargos (`cargos`)
| Código | Descrição |
|--------|-----------|
| `roles.view` | Ver cargos |
| `roles.manage` | Gerenciar cargos e permissões |

### 3.3. Departamentos (`departamentos`)
| Código | Descrição |
|--------|-----------|
| `departments.view` | Ver departamentos |
| `departments.manage` | Gerenciar departamentos |

### 3.4. Conversas (`conversas`)
| Código | Descrição |
|--------|-----------|
| `conversations.view` | Ver conversas (filtradas por regra de visibilidade) |
| `conversations.assign` | Atribuir conversa |
| `conversations.transfer` | Transferir conversa |
| `conversations.close` | Encerrar/reabrir conversa |

### 3.5. Mensagens (`mensagens`)
| Código | Descrição |
|--------|-----------|
| `messages.send` | Enviar mensagem (e fazer upload de anexo) |
| `messages.view` | Ver mensagens |

### 3.6. Contatos (`contatos`)
| Código | Descrição |
|--------|-----------|
| `contacts.view` | Ver contatos |
| `contacts.edit` | Editar contato |
| `contacts.import` | Importar histórico (`.txt`) |

### 3.7. Respostas rápidas (`respostas`)
| Código | Descrição |
|--------|-----------|
| `quickreplies.view` | Ver respostas rápidas |
| `quickreplies.manage` | Gerenciar respostas rápidas |

### 3.8. WhatsApp (`whatsapp`)
| Código | Descrição |
|--------|-----------|
| `wa.view_status` | Ver status do WhatsApp (e QR) |
| `wa.manage` | Gerenciar sessão WhatsApp (conectar/desconectar) |

### 3.9. Auditoria (`auditoria`)
| Código | Descrição |
|--------|-----------|
| `audit.view` | Ver log de auditoria e estatísticas do dashboard |

### 3.10. Backup (`backup`)
| Código | Descrição |
|--------|-----------|
| `backup.manage` | Gerar, listar, baixar e restaurar backups |

---

## 4. Regras de visibilidade e proteção de dados

### 4.1. Conversas (`routes/conversations.js`, `routes/messages.js` e `sockets/index.js`)
- **Admin (`cargo_nivel >= 3`):** vê, gerencia e envia mensagens em todas as conversas.
- **Supervisor (`cargo_nivel >= 2`):** vê, gerencia e envia mensagens em conversas do seu `departamento_id` (ou atribuídas a si).
- **Atendente (`cargo_nivel === 1`):**
  - Vê conversas atribuídas a ele (`assigned_user_id === user.id`) e conversas com status `pendente` do seu `departamento_id`.
  - Pode enviar mensagens apenas em conversas atribuídas a ele (ou precisa assumir/atribuir antes).
  - No Socket.IO, `join:conversation` aplica a mesma regra `usuarioTemAcessoConversa(user, conversation)` antes de entrar na sala `String(conversationId)`.

### 4.2. Respostas rápidas (`routes/quick-replies.js`)
- `GET /api/quick-replies`: retorna respostas próprias (`user_id === req.user.id`), do departamento do usuário e compartilhadas (sem `user_id` e sem `departamento_id`).
- `PUT` / `DELETE`: apenas o autor ou admin (`cargo_nivel >= 3`).

### 4.3. Edição de perfil e prevenção de auto-elevação (`routes/users.js`)
- `PUT /api/users/:id` usa `ownOrManage('users.edit')`.
- **Bloqueio de auto-elevação:** quando um usuário **não-admin sem permissão `users.edit`** edita o próprio perfil, apenas `nome`, `email` e `senha` podem ser alterados; campos `cargo_id`, `departamento_id` e `ativo` são ignorados no servidor.
- **Autodesativação bloqueada:** tanto `PUT /api/users/:id` (`ativo: false`) quanto `DELETE /api/users/:id` retornam `400 nao_pode_autodesativar` se `id === req.user.id`.
- **Desativação imediata:** ao definir `ativo: false` (via `PUT` ou `DELETE`), o backend marca `disabled: true` no Firebase Auth, atualiza `ativo: false` no Firestore e chama `auth.revokeRefreshTokens(id)` (best-effort).

---

## 5. Middlewares em `src/middleware/auth.js`

1. `authenticate`: valida cookie `wpp_session` (prioritário) ou header `Authorization: Bearer <idToken>`, carrega perfil fresco em `users/{uid}` com relação de cargo/departamento, exige `ativo === true` (senão `401`).
2. `authorize(codigo)`: libera se `cargo_nivel >= 3` ou se `codigo` estiver em `roles/{cargo_id}.permissions` (senão `403`).
3. `ownOrManage(permissionCode)`: compara `String(req.user.id) === String(req.params.userId || req.params.id)`; se diferente, delega a `authorize(permissionCode)`.

Exemplos reais das rotas:
```text
GET    /api/auth/me                  → authenticate
GET    /api/users                    → authenticate + authorize('users.view')
POST   /api/users                    → authenticate + authorize('users.create')
PUT    /api/users/:id                → authenticate + ownOrManage('users.edit')
DELETE /api/users/:id                → authenticate + authorize('users.delete')
GET    /api/roles                    → authenticate + authorize('roles.view')
POST   /api/departments              → authenticate + authorize('departments.manage')
GET    /api/conversations            → authenticate + authorize('conversations.view')
POST   /api/conversations/:id/assign → authenticate + authorize('conversations.assign')
POST   /api/conversations/:id/transfer → authenticate + authorize('conversations.transfer')
POST   /api/messages                 → authenticate + authorize('messages.send')
POST   /api/uploads                  → authenticate + authorize('messages.send')
POST   /api/contacts/import          → authenticate + authorize('contacts.import')
GET    /api/audit                    → authenticate + authorize('audit.view')
GET    /api/dashboard/stats          → authenticate + authorize('audit.view')
POST   /api/whatsapp/connect         → authenticate + authorize('wa.manage')
POST   /api/backup                   → authenticate + authorize('backup.manage')
POST   /api/backup/restore           → authenticate + authorize('backup.manage')
```

---

## 6. Auditoria e redação de senhas (`audit_logs`)

Ações sensíveis (`LOGIN`, `LOGOUT`, `CREATE_USER`, `UPDATE_USER`, `DELETE_USER`, `CREATE_DEPARTMENT`, `ASSIGN_CONVERSATION`, `TRANSFER_CONVERSATION`, `CLOSE_CONVERSATION`, `REOPEN_CONVERSATION`, `UPLOAD_ATTACHMENT`, `IMPORT_HISTORY`, `BACKUP`, `RESTORE`) são gravadas em `audit_logs`.

Em `src/routes/users.js`, `sanitizeAuditDetails()` remove explicitamente as chaves `senha`, `password`, `senha_hash` e `passwordhash` antes de serializar `details`, garantindo que nenhuma senha seja persistida na auditoria.
