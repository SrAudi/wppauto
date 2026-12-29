# BANCO DE DADOS — Cloud Firestore (`jcatendimento`)

**Versão:** 2.0  
**Data:** 2026-12-23  
**Serviço:** Google Cloud Firestore (projeto Firebase `jcatendimento`, banco `(default)` ou `FIREBASE_DATABASE_ID`)  
**SDK no servidor:** `firebase-admin` v14 modular (`src/firebase-admin.js` + `src/db.js`)

> O antigo SQLite (`sql.js` / `data/database.sqlite`) foi integralmente substituído pelo Cloud Firestore. Todas as entidades usam **IDs em formato `string`** (IDs fixos de seed, Firebase Auth `uid` ou auto-ID do Firestore). Datas são armazenadas como **timestamp Unix em milissegundos (`number`)**.

---

## 1. Coleções do Firestore (10 coleções)

As 10 coleções exportadas em `COLLECTIONS` (`src/db.js`):

| # | Coleção | Estratégia de ID | Campos principais |
|---|---------|------------------|-------------------|
| 1 | `roles` | ID fixo (`'admin'`, `'supervisor'`, `'atendente'`) | `nome: string`, `descricao: string`, `nivel: number`, `permissions: string[]`, `criado_em: number` |
| 2 | `permissions` | `codigo` (ex.: `'users.view'`) | `codigo: string`, `descricao: string`, `modulo: string` |
| 3 | `departments` | `'atendimento'` (seed) ou auto-ID | `nome: string`, `descricao: string \| null`, `criado_em: number` |
| 4 | `users` | Firebase Auth `uid` | `nome: string`, `email: string`, `cargo_id: string`, `departamento_id: string \| null`, `ativo: boolean`, `criado_em: number`, `atualizado_em: number` |
| 5 | `contacts` | auto-ID | `wa_id: string`, `nome: string \| null`, `telefone: string \| null`, `departamento_id: string \| null`, `criado_em: number`, `atualizado_em: number` |
| 6 | `conversations` | auto-ID | `contact_id: string`, `departamento_id: string`, `assigned_user_id: string \| null`, `status: string`, `ultimo_atendimento_em: number`, `criado_em: number`, `fechado_em: number \| null` |
| 7 | `messages` | auto-ID | `conversation_id: string`, `wa_message_id: string \| null`, `direction: 'incoming' \| 'outgoing'`, `user_id: string \| null`, `content: string`, `type: string`, `media_path: string \| null`, `status: string`, `wa_timestamp: number \| null`, `criado_em: number` |
| 8 | `quick_replies` | auto-ID | `user_id: string \| null`, `departamento_id: string \| null`, `nome: string`, `texto: string`, `uso_count: number`, `criado_em: number` |
| 9 | `audit_logs` | auto-ID | `user_id: string \| null`, `action: string`, `entity: string \| null`, `entity_id: string \| null`, `details: string \| null`, `ip: string \| null`, `created_at: number` |
| 10 | `conversation_assignment_history` | auto-ID | `conversation_id: string`, `user_id: string`, `action: 'assumir' \| 'transferir'`, `criado_em: number` |

### Diferenças estruturais em relação ao modelo SQLite legado
- **Removidas as tabelas** `role_permissions` (permissões ficam no array `roles/{id}.permissions`) e `sessions` (sessões são gerenciadas via Firebase Session Cookie stateless com verificação de revogação no Firebase Auth).
- **Removido o campo `senha_hash`** de `users` (credenciais residem exclusivamente no Firebase Authentication).
- **`users.ativo`** passou a ser `boolean` (`true` / `false`) em vez de inteiro `1` / `0`.
- **`conversations.status`** usa exatamente: `'pendente'`, `'em_atendimento'`, `'aguardando_cliente'`, `'resolvida'`.
- **Adicionada** explicitamente a coleção `conversation_assignment_history` para o histórico de responsáveis, gravada transacionalmente.

---

## 2. Estratégia de consultas e índices (zero índices compostos manuais)

Para garantir que a aplicação funcione imediatamente em qualquer banco Firestore recém-criado sem exigir configuração manual de índices compostos:

- Toda consulta em `src/db.js` executa **no máximo 1 filtro simples (`where`) OU 1 ordenação simples (`orderBy`)** — atendidos automaticamente pelos índices de campo único nativos do Firestore.
- Filtros combinados (ex.: `conversations` por `status` + `departamento`, `audit_logs` por `usuario` + `action`), ordenações secundárias e joins de exibição (`cargo_nome`, `departamento_nome`, `assigned_user_nome`, `contato_nome`, `usuario_nome`) são executados em memória no Node.js.
- `roles` e suas listas `permissions[]` possuem cache em memória com TTL de 60 segundos (`clearCache()` em alterações, no `init()` e no `finally` do `restoreSnapshot()`).

---

## 3. Transações e consistência

- **Atribuição/transferência de conversas (`conversations.assignTransactional`):** utiliza `firestore.runTransaction` para ler a conversa, atualizar `assigned_user_id`, `status: 'em_atendimento'` e `ultimo_atendimento_em`, e inserir o registro correspondente em `conversation_assignment_history` de forma atômica.
- **Criação de usuários (`POST /api/users`):** cria primeiro no Firebase Auth (`auth.createUser`) e grava o perfil em `users/{uid}`; se a escrita no Firestore falhar, executa rollback via `auth.deleteUser(uid)`.
- **Exclusão de departamentos (`DELETE /api/departments/:id`):** verifica se há usuários vinculados (`countUsers`) antes de remover o documento.
- **Desativação de usuários (`DELETE /api/users/:id`):** impede autodesativação, define `disabled: true` no Auth, revoga refresh tokens e marca `ativo: false` no Firestore.
- **Redação de auditoria:** `routes/users.js` remove os campos `senha`, `password`, `senha_hash` e `passwordhash` antes de gravar `audit_logs.details`.

---

## 4. Seed automático e idempotente (`db.init()`)

Executado automaticamente na inicialização do servidor (`src/server.js`):

1. **`roles`:** se a coleção estiver vazia, cria `admin` (`nivel: 3`, 24 permissões), `supervisor` (`nivel: 2`, 15 permissões) e `atendente` (`nivel: 1`, 12 permissões).
2. **`permissions`:** se a coleção estiver vazia, cria os 24 documentos de permissão indexados pelo `codigo`.
3. **`departments`:** se a coleção estiver vazia, cria o documento `'atendimento'` (`nome: 'Atendimento'`, `descricao: 'Departamento padrão'`).
4. **Admin inicial (`users` + Firebase Auth):** se não houver nenhum administrador ativo em `users` e `SEED_ADMIN_EMAIL` (padrão `admin@wpp.local`) ainda não estiver em `users`, vincula a conta existente no Firebase Auth ou cria a conta com `SEED_ADMIN_PASSWORD` (padrão `admin123`) e `SEED_ADMIN_NAME` (padrão `'Administrador'`), gravando `users/{uid}` com `cargo_id: 'admin'`, `departamento_id` padrão e `ativo: true`. Nunca sobrescreve usuários existentes.

---

## 5. Formato de backup (`firestore-backup.json`)

Gerado por `db.backup.exportSnapshot()` e empacotado em `data/backups/backup-YYYY-MM-DDTHH-mm-ss.zip`:

```json
{
  "version": 1,
  "exportedAt": "2026-12-23T00:00:00.000Z",
  "collections": {
    "roles": [{ "id": "admin", "data": { "...": "..." } }],
    "permissions": [{ "id": "users.view", "data": { "...": "..." } }],
    "departments": [],
    "users": [],
    "contacts": [],
    "conversations": [],
    "messages": [],
    "quick_replies": [],
    "audit_logs": [],
    "conversation_assignment_history": []
  }
}
```

### Restauração (`restoreSnapshot`)
- Executa **snapshot replace** nas 10 coleções em lotes (`firestore.batch()`) de até **400 operações** cada.
- Preserva o documento do usuário que está executando o restore (`preserveUserId`) caso seu UID não esteja presente no snapshot, evitando auto-bloqueio.
- Reconcilia `displayName` e `disabled: !ativo` das contas existentes no Firebase Auth (best-effort).
- Limpa o cache em memória de cargos no bloco `finally`.
- Não armazena senhas nem hashes no arquivo `.zip`.
- Backups legados contendo `database.sqlite` são rejeitados com erro `400 backup_incompativel`.

---

## 6. Regras de segurança recomendadas no Firestore

Como **todo acesso ao banco ocorre via `firebase-admin` no backend**, mantenha as Firestore Security Rules **fechadas para clientes diretos** no Console do Firebase (bloqueando leitura/escrita externa via SDK cliente).
