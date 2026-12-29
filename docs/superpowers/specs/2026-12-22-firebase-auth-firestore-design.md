# Design — Migração para Firebase Authentication e Cloud Firestore

**Data:** 2026-12-22  
**Projeto:** Central de Atendimentos JC (`wpp-helpdesk`) — `C:\Users\Sraudi\Desktop\WPPweb`  
**Projeto Firebase:** `jcatendimento`  
**Status:** Rascunho para revisão e aprovação

---

## 1. Intenção e motivação

Substituir a camada local atual de autenticação (`bcryptjs` + JWT próprio) e persistência (`sql.js` / SQLite em arquivo `data/database.sqlite`) pelo **Firebase** como solução principal de **autenticação (Firebase Authentication)** e **banco de dados (Cloud Firestore)**, mantendo toda a operação da Central de Atendimentos JC (WhatsApp via Baileys, caixa compartilhada, RBAC, respostas rápidas, auditoria, dashboard e backup) funcionando de forma segura e consistente.

---

## 2. Objetivos, não-objetivos e anti-objetivos

### Objetivos
- Instalar o SDK Web `firebase` via `npm` e inicializá-lo a partir da configuração de referência fornecida (`jcatendimento`), incluindo `getAnalytics(app)` rodando com segurança no navegador.
- Usar **Firebase Authentication (E-mail/senha)** como autoridade principal de identidade e senhas, com validação no servidor via `firebase-admin` (Firebase Session Cookie `httpOnly` + suporte a `Authorization: Bearer <idToken>`).
- Usar **Cloud Firestore** como banco de dados principal para todas as entidades do sistema, substituindo integralmente o `sql.js`.
- Preservar 100% das funcionalidades e regras de autorização RBAC (Administrador, Supervisor, Atendente) no backend Express e no Socket.IO.
- Atualizar toda a documentação e metadados do projeto (`README.md`, `package.json`, `start.bat`, `.env`, `docs/`).
- Revisar toda a sintaxe JavaScript antes de finalizar, iniciar o servidor e abrir a aplicação no Microsoft Edge.

### Não-objetivos
- Migração de dados históricos do `data/database.sqlite` (verificado que contém apenas o seed inicial: 1 usuário admin e 0 contatos/conversas/mensagens).
- Migração de anexos (`data/uploads/`) para Firebase Storage ou da sessão Baileys (`data/wpa-session/`) para a nuvem — permanecem locais em disco.
- Reescrita do frontend para framework SPA (React/Vue) ou acesso direto do navegador ao Firestore.
- Adição de login social (Google/OAuth) ou cadastro público aberto.

### Anti-objetivos (o que seria falha mesmo se tecnicamente funcionar)
- Expor a chave privada de Service Account no git, na pasta `public/` ou em logs/respostas HTTP.
- Exigir abertura permissiva das regras de segurança do Firestore para clientes externos.
- Quebrar consultas em produção por falta de índices compostos no Firestore em telas de uso diário.
- Quebrar botões/ações do frontend por IDs string do Firestore sem aspas ou convertidos via `parseInt`/`Number`.
- Registrar senhas em texto puro em `audit_logs`.

---

## 3. Restrições

- **Ambiente Windows local (LAN):** Node.js em `C:\Program Files\nodejs` (`v26.15.1`), PowerShell com execução de `.ps1` restrita (usar `npm.cmd`).
- **Backend CommonJS:** `package.json` sem `"type": "module"`, mantendo compatibilidade com Baileys, Express e Socket.IO.
- **Frontend HTML/JS puro:** sem servidor de desenvolvimento de bundler (Vite/Webpack); arquivos servidos estaticamente de `public/` pelo Express.
- **Analytics apenas no navegador:** `getAnalytics(app)` falha em Node.js e pode ser bloqueado por extensões/navegadores; deve rodar exclusivamente no browser protegido por `isSupported()`.
- **Serviços no Console `jcatendimento`:** Authentication (E-mail/senha) e Cloud Firestore já confirmados como ativos. Requer chave JSON de **Service Account** do projeto `jcatendimento` para o `firebase-admin` no servidor.
- **Sem perda de compatibilidade visual/UX:** a interface de `login.html` e `app.html` permanece visualmente idêntica, adaptando apenas os fluxos de autenticação e IDs string.

---

## 4. Abordagens consideradas

### Abordagem A (Escolhida) — SDK Web (`firebase`) no frontend + `firebase-admin` no backend Node.js
- **Como funciona:** `firebase` é instalado via `npm`, inicializado com o `firebaseConfig` de referência (`initializeApp`, `getAnalytics`, `getAuth`) em um ponto de entrada modular (`src/client/firebase-init.js`) empacotado com `esbuild` para `public/js/firebase-bundle.js`. O login autentica via `signInWithEmailAndPassword`, envia o *ID Token* para o Express criar um **Firebase Session Cookie** (`httpOnly`), e o backend usa `firebase-admin` (Service Account JSON) para validar sessões/tokens, gerenciar contas no Firebase Auth e ler/gravar no Cloud Firestore (incluindo eventos em segundo plano do `wa.js`).
- **Trade-offs:** exige baixar 1 arquivo JSON de Conta de Serviço no console do Firebase (`data/firebase-service-account.json`, ignorado no git). Em troca, oferece segurança real com Firestore fechado para clientes, CRUD completo de usuários/senhas pelo admin e zero dependência de sessão de usuário para o recebimento de mensagens do WhatsApp.

### Abordagem B (Descartada) — Somente SDK Web (`firebase`) no frontend e no backend
- **Como funciona:** usa apenas o pacote `firebase` sem `firebase-admin`, validando ID Tokens pelas chaves públicas do Google e gravando no Firestore via SDK Web.
- **Trade-offs:** dispensa Service Account, mas impede que administradores alterem senha/email de outros atendentes no Firebase Auth e força autenticação de conta de serviço no cliente ou regras mais abertas no Firestore para o `wa.js` funcionar.

### Abordagem C (Descartada) — Frontend acessando Firestore diretamente
- **Por que foi descartada:** quebraria a arquitetura atual que centraliza RBAC, validação, envio via Baileys e auditoria no backend Express (`docs/PERMISSOES.md` determina que o frontend nunca é fonte de verdade de autorização).

**Decisão do usuário:** **Abordagem A** (com **Cloud Firestore** e **Firebase Authentication E-mail/senha**).

---

## 5. Desenho técnico

### 5.1. Inicialização do Firebase no Frontend (`firebase` via npm)
- **Pacotes npm:**
  - `dependencies`: adicionar `firebase` e `firebase-admin`; remover `sql.js`, `bcryptjs` e `jsonwebtoken` (não mais utilizados).
  - `devDependencies`: adicionar `esbuild`.
- **Módulo fonte `src/client/firebase-init.js`** *(decisão do implementador: embutir o `firebaseConfig` público diretamente neste arquivo para manter o build zero-config)*:
  - Usa exatamente o padrão modular de referência enviado pelo usuário:
    ```js
    import { initializeApp } from "firebase/app";
    import { getAnalytics, isSupported } from "firebase/analytics";
    import { getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged, setPersistence, browserLocalPersistence } from "firebase/auth";

    const firebaseConfig = {
      apiKey: "<FIREBASE_WEB_API_KEY>",
      authDomain: "<FIREBASE_WEB_AUTH_DOMAIN>",
      projectId: "<FIREBASE_WEB_PROJECT_ID>",
      storageBucket: "<FIREBASE_WEB_STORAGE_BUCKET>",
      messagingSenderId: "<FIREBASE_WEB_MESSAGING_SENDER_ID>",
      appId: "<FIREBASE_WEB_APP_ID>",
      measurementId: "<FIREBASE_WEB_MEASUREMENT_ID>"
    };
    ```
  - Inicializa `app = initializeApp(firebaseConfig)`.
  - Inicializa `analytics` de forma segura via `isSupported().then((ok) => { if (ok) analytics = getAnalytics(app); })`.
  - Inicializa `auth = getAuth(app)` com persistência local no navegador (`browserLocalPersistence`).
  - Expõe `window.firebaseClient` com `app`, `auth`, `getAnalyticsInstance()`, `signIn(email, password)`, `signOut()`, `getIdToken(forceRefresh)`.
- **Build estático leve:** script `"build:client": "esbuild src/client/firebase-init.js --bundle --format=iife --outfile=public/js/firebase-bundle.js"` (executado na instalação, antes de subir o servidor e verificado no `start.bat`). Evita dependência de CDN externo do Firebase e evita erros de bare imports no Edge.

### 5.2. Inicialização do Firebase Admin no Backend (`src/firebase-admin.js`)
- Carrega credenciais na seguinte ordem de prioridade:
  1. `process.env.FIREBASE_SERVICE_ACCOUNT_JSON` (JSON inline opcional)
  2. `process.env.FIREBASE_SERVICE_ACCOUNT_PATH` (padrão: `data/firebase-service-account.json`)
  3. `process.env.GOOGLE_APPLICATION_CREDENTIALS` (padrão do SDK Google)
- **Banco Firestore alvo** *(decisão do implementador)*: usa o banco `(default)` por padrão, aceitando `process.env.FIREBASE_DATABASE_ID` opcional via `getFirestore(app, databaseId)` caso o projeto utilize banco nomeado.
- Se o arquivo/credencial não existir, lança erro explícito e amigável em português orientando onde baixar a chave no console do Firebase (`jcatendimento`) e onde salvá-la (`data/firebase-service-account.json`), encerrando o boot de forma limpa.
- Exporta `{ admin, auth, firestore, projectId, databaseId }`.
- `.gitignore` atualizado para ignorar `data/firebase-service-account.json` e `*firebase-adminsdk*.json`.

### 5.3. Fluxo de Autenticação, Sessão e RBAC

1. **Login (`public/login.html` → `POST /api/auth/session`):**
   - Frontend chama `window.firebaseClient.signIn(email, senha)` (Firebase Auth).
   - Em caso de erro, mapeia códigos do Firebase Auth (`auth/invalid-credential`, `auth/wrong-password`, `auth/user-not-found`, `auth/user-disabled`, `auth/too-many-requests`, `auth/invalid-email`) para mensagens claras em português.
   - Em caso de sucesso, obtém `idToken` e envia `POST /api/auth/session` com `{ idToken }`.
   - Backend valida com `auth.verifyIdToken(idToken, true)`, busca perfil em Firestore `users/{uid}`, valida `ativo === true`, gera **Session Cookie** via `auth.createSessionCookie(idToken, { expiresIn: 7 dias })`, grava no cookie `wpp_session` (`httpOnly`, `sameSite: 'lax'`), registra `LOGIN` em `audit_logs` e retorna `{ error: null, user, deveTrocarSenha }`.
   - Mantém `POST /api/auth/login` apenas respondendo `400` informativo (ou redirecionando a documentação para `/api/auth/session`) — evitando fluxo paralelo sem Firebase Auth.

2. **Verificação em rotas (`src/middleware/auth.js`):**
   - `authenticate` (async):
     - Tenta cookie `wpp_session` via `auth.verifySessionCookie(cookie, true)`.
     - Fallback para header `Authorization: Bearer <token>` via `auth.verifyIdToken(token, true)`.
     - Busca `users/{uid}` e o cargo em `roles/{cargo_id}` (com cache em memória para `roles` e `permissions` de curta duração ou invalidável).
     - Bloqueia com `401` se usuário não existir ou `ativo !== true`.
     - Popula `req.user` com `{ id: uid, uid, nome, email, cargo_id, departamento_id, ativo, cargo_nome, cargo_nivel }`.
   - `authorize(codigo)` (async): verifica `cargo_nivel >= 3` (Admin) ou presença de `codigo` na lista `permissions` do cargo.
   - `ownOrManage(permissionCode)`: compara `String(req.user.id) === String(req.params.userId || req.params.id || '')`; senão delega a `authorize(permissionCode)`.

3. **Socket.IO (`src/sockets/index.js`):**
   - Middleware `io.use(async (socket, next) => ...)` aceita tanto o cookie `httpOnly` `wpp_session` do handshake quanto `socket.handshake.auth.token` (Firebase ID Token), validando via `verifySessionCookie` ou `verifyIdToken`, carregando o perfil do Firestore e aplicando as mesmas regras de visibilidade em `join:conversation`.

4. **Logout (`POST /api/auth/logout` + `public/js/app.js`):**
   - Frontend faz `window.firebaseClient.signOut()` + `POST /api/auth/logout`.
   - Backend tenta identificar o usuário pelo cookie para gravar `LOGOUT` em `audit_logs`, revoga refresh tokens (best-effort) e limpa o cookie `wpp_session`.

5. **Gestão de Usuários (`src/routes/users.js`):**
   - `POST /api/users`: cria conta no Firebase Auth (`auth.createUser`) e grava perfil em Firestore `users/{uid}` (sem `senha_hash`). Se falhar a gravação no Firestore, exclui o usuário recém-criado no Firebase Auth (rollback).
   - `PUT /api/users/:id`:
     - Se editando o próprio perfil sem permissão `users.edit`, permite alterar apenas `nome`, `email` e `senha` (impede auto-elevação de `cargo_id`, `departamento_id` ou `ativo`).
     - Sincroniza `nome` (`displayName`), `email`, `senha` (`password`) e `ativo` (`disabled: !ativo`) no Firebase Auth e atualiza o documento no Firestore. Se desativado, chama `auth.revokeRefreshTokens(id)`.
     - Remove `senha` do objeto salvo em `audit_logs.details`.
   - `DELETE /api/users/:id`: impede autodesativação, define `disabled: true` no Firebase Auth, revoga tokens e define `ativo: false` no Firestore.

### 5.4. Modelo de Dados no Cloud Firestore (`src/db.js`)

Substitui `sql.js` por um módulo assíncrono de repositório sobre o Firestore, mantendo compatibilidade total com os payloads esperados pelo frontend:

| Coleção Firestore | ID do documento | Campos principais |
|---|---|---|
| `roles` | `'admin'`, `'supervisor'`, `'atendente'` | `nome`, `descricao`, `nivel`, `permissions: string[]`, `criado_em` |
| `permissions` | `codigo` (ex: `'users.view'`) | `codigo`, `descricao`, `modulo` |
| `departments` | `'atendimento'` (seed) / auto-ID | `nome`, `descricao`, `criado_em` |
| `users` | Firebase Auth `uid` | `nome`, `email`, `cargo_id`, `departamento_id`, `ativo: boolean`, `criado_em`, `atualizado_em` |
| `contacts` | auto-ID | `wa_id`, `nome`, `telefone`, `departamento_id`, `criado_em`, `atualizado_em` |
| `conversations` | auto-ID | `contact_id`, `departamento_id`, `assigned_user_id`, `status`, `ultimo_atendimento_em`, `criado_em`, `fechado_em` |
| `messages` | auto-ID | `conversation_id`, `wa_message_id`, `direction`, `user_id`, `content`, `type`, `media_path`, `status`, `wa_timestamp`, `criado_em` |
| `quick_replies` | auto-ID | `user_id`, `departamento_id`, `nome`, `texto`, `uso_count`, `criado_em` |
| `audit_logs` | auto-ID | `user_id`, `action`, `entity`, `entity_id`, `details`, `ip`, `created_at` |
| `conversation_assignment_history` | auto-ID | `conversation_id`, `user_id`, `action`, `criado_em` |

**Estratégia contra erros de índice composto:**
- Todas as consultas do Firestore usam no máximo um filtro simples ou uma ordenação simples (cobertos automaticamente pelos índices de campo único do Firestore), realizando filtros combinados/ordenações secundárias e enriquecimento (`usuario_nome`, `departamento_nome`, `contato_nome`, `cargo_nome`) em memória no Node.js. Assim o sistema funciona imediatamente em qualquer banco Firestore recém-criado sem depender de criação manual de índices compostos.

**Seed automático e idempotente em `db.init()`:**
- Verifica se `roles` está vazio; se estiver, cria os 3 cargos (`admin`, `supervisor`, `atendente`), as 24 permissões e o departamento padrão (`atendimento`) sem sobrescrever registros já existentes.
- Verifica se já existe algum administrador ativo em `users`; apenas se não houver (ou se o email `SEED_ADMIN_EMAIL`, padrão `admin@wpp.local`, ainda não estiver em `users`), vincula a conta existente no Firebase Auth ou cria a conta inicial (`SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`, padrão `admin@wpp.local` / `admin123`, configuráveis via `.env`) e grava o perfil correspondente em `users/{uid}` com `cargo_id: 'admin'` e `ativo: true`. Nunca sobrescreve usuários já cadastrados.
- Em `wa.js` e `contacts.js`, ao criar nova conversa sem departamento definido no contato, usa o ID do departamento padrão (`'atendimento'` ou primeiro departamento existente) em vez do inteiro fixo `1`.

### 5.5. Adaptação das Rotas, `wa.js`, Backup e Frontend
- **Todas as rotas (`src/routes/*.js`) e `src/wa.js`:** migradas para handlers `async` com `try/catch` e tratamento uniforme de erro, eliminando `parseInt(..., 10)` de IDs de entidades (IDs passam a ser strings) e usando a nova API assíncrona do `src/db.js`.
- **Atribuição transacional (`routes/conversations.js`):** usa `firestore.runTransaction` para atualizar `conversations/{id}` e gravar `conversation_assignment_history` atomicamente.
- **Backup e restauração (`src/routes/backup.js`)** *(decisão do implementador quanto à semântica de restore)*:
  - `POST /api/backup`: serializa todas as 10 coleções do Firestore em `firestore-backup.json` dentro do `.zip` junto com `uploads/` e `wpa-session/`. Não exporta hashes de senha do Firebase Auth para o `.zip` local (mantém o arquivo seguro).
  - `POST /api/backup/restore`: lê `firestore-backup.json` do `.zip`, realiza **substituição completa (snapshot replace)** das 10 coleções em lotes de até 400 operações (grava todos os documentos do snapshot e remove documentos excedentes que não pertencem ao snapshot, preservando o acesso do admin atual caso seu documento não conste no backup), reconcilia `displayName` e `disabled: !ativo` das contas já existentes no Firebase Auth (best-effort, sem derrubar o restore se um UID antigo não existir mais no Auth), restaura `uploads/` e `wpa-session/`, e invalida caches em memória. Se o `.zip` for um backup legado apenas com `database.sqlite`, retorna mensagem clara informando a incompatibilidade.
- **Frontend (`public/js/*.js`):**
  - `users.js`, `conversations.js`, `departments.js`, `quickreplies.js`: usar handlers por índice ou IDs string escapados/entre aspas (nunca `${id}` sem aspas em `onclick`), `Boolean(u.ativo)` em vez de `u.ativo === 1`, remover `parseInt` em `cargo_id`, e checar autodesativação por `u.id !== window.app.usuario.id` em vez de `u.id !== 1`.
  - `chat.js`: comparar `String(p.conversationId) !== String(this.conversaId)` e usar `data-msg-status-id` em vez de classe CSS concatenada com ID.
  - `login.html`: usar `window.firebaseClient.signIn(...)` → `POST /api/auth/session`.
  - `app.js`: no logout chamar `window.firebaseClient.signOut()` antes/junto do `POST /api/auth/logout`.
  - `socket.js`: enviar `idToken` atual se disponível no `auth` do handshake (além do cookie `httpOnly` já enviado automaticamente).

### 5.6. Atualização de Documentação, Validação e Execução
- Atualizar `README.md`, `package.json`, `.env`, `.env.example`, `.gitignore`, `start.bat`, `docs/ARQUITETURA.md`, `docs/BANCO_DE_DADOS.md`, `docs/INSTALACAO.md`, `docs/PERMISSOES.md`.
- Revisar a sintaxe de **todos** os arquivos `.js` do projeto (`src/` e `public/js/`) com `node --check` e validar o build do bundle client (`npm.cmd run build:client`).
- Subir o servidor (`node src/server.js`), executar verificações funcionais **isoladas e com limpeza automática** de qualquer registro de teste (health check, login via Firebase Auth, `/api/auth/me`, CRUD básico no Firestore, RBAC) — exigindo que `data/firebase-service-account.json` esteja disponível no ambiente — e abrir `http://localhost:3000` no **Microsoft Edge**.

---

## 6. O que fica a critério do implementador

- Organização interna dos helpers de cache/enriquecimento dentro de `src/db.js`.
- Estrutura exata das mensagens de erro amigáveis em português para códigos do Firebase Auth.
- Formato interno do `firestore-backup.json` (versão do schema, timestamp de exportação, mapa `colecao -> [{ id, data }]`).
- Detalhes dos scripts de verificação/smoke test durante a validação final.
