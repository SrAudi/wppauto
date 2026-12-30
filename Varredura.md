# Varredura de Segurança, Vazamento de Segredos e Performance (sem alterações de código)

**Data:** 2026-12-29  
**Escopo:** workspace `C:\Users\Sraudi\Desktop\maisatt` (análise estática + inspeção local de arquivos/configuração)  
**Restrição atendida:** nenhuma alteração de código/funcionalidade; este arquivo é apenas diagnóstico e plano.

## Resumo executivo

- **Não foi encontrado segredo hardcoded no código-fonte versionável** (busca por padrões como `AIza...`, `BEGIN PRIVATE KEY`, tokens GitHub/Slack/OpenAI, `firebase-adminsdk` em `src/`, `public/`, `scripts/`, `tests/`, `docs/`, `.env.example`, `package.json`, `README.md`).
- **Existem segredos/artefatos sensíveis locais no workspace** (ignorados por `.gitignore`, mas presentes no disco): `.env`, `data/firebase-service-account.json` (chave privada de service account), `data/.local-session-secret`, `data/wpa-session/creds.json` e sessão WhatsApp, backups `.zip`, `data/database.sqlite` legado e `data/uploads/` com volume relevante.
- **Controles recentes de requisições ao Firebase (cache/invalidação/contadores de quota)** estão implementados e, no desenho atual, **não quebram o tempo real do chat**: o chat continua em tempo real por Socket.IO (`message:new`, `message:sent`, `message:status` etc.) e há fallback de sincronização a cada 5s quando a tela do chat está ativa/visível.
- Principais riscos a tratar: **gestão/rotação de segredos locais**, **endurecimento HTTP (rate limit/headers/CORS)**, **superfície administrativa poderosa (backup/update/config)** e **higiene de artefatos locais pesados/antigos**.

## Metodologia (5 varreduras completas, abordagens diferentes)

### Varredura 1 — Segredos, credenciais e arquivos sensíveis (código + workspace)
**Objetivo:** localizar chaves/senhas/tokens/JSONs sensíveis e risco de exposição.

**Evidências coletadas:**
- `.gitignore` ignora corretamente: `.env`, `.env.*` (exceto exemplo), `data/firebase-service-account.json`, `data/wpa-session/`, `data/uploads/`, `data/database.sqlite`, `data/*.json` etc. (`.gitignore` linhas 1-18).
- Arquivos locais sensíveis encontrados (presentes no disco):
  - `.env` (1667 bytes) — contém variáveis definidas (valores não reproduzidos neste relatório): `FIREBASE_WEB_API_KEY=<set>`, `GEMINI_API_KEY=<set>`, `SEED_ADMIN_PASSWORD=<set>`, `SESSION_COOKIE_NAME=<set>`, configs Firebase web/project etc.
  - `data/firebase-service-account.json` (2379 bytes) — **contém chave privada de service account** (`"type": "service_account"`, `"project_id": "jcatendimento"`, `"private_key": "-----BEGIN PRIVATE KEY-----..."`). **Segredo crítico local.**
  - `data/.local-session-secret` (64 bytes) — segredo HMAC local para sessão local.
  - `data/wpa-session/` (100 arquivos, ~97 KB total, inclui `creds.json` e `app-state-sync-key-*.json`) — credenciais/sessão WhatsApp.
  - `data/database.sqlite` (102400 bytes) — artefato legado (projeto atual usa Firestore).
  - `data/backups/*.zip` (2 arquivos) — backups locais (podem conter snapshot/dados sensíveis).
- Busca por padrões de segredo no código/docs/exemplo:
  - `rg` por `AIza|BEGIN PRIVATE KEY|firebase-adminsdk|ghp_|github_pat_|xoxb-|xoxp-|sk-|GEMINI_API_KEY|FIREBASE_WEB_API_KEY|password|senha|api_key|secret|token` retornou ocorrências principalmente em:
    - `.env.example` (placeholders/chaves de configuração, sem segredo real)
    - `README.md` / `docs/*` (documentação)
    - código de tratamento/validação de campos (`api_key`, `private_key`, `github_token`, etc.) em `src/routes/ai-copilot.js`, `src/routes/system-update.js`, `src/routes/firebase-config.js`, `src/services/gemini-copilot.js`, `src/services/updater.js`, `src/firebase-admin.js`, `src/middleware/auth.js`
  - **Sem evidência de chave/token real hardcoded no código-fonte** nesta busca.
- Exposição de config pública Firebase (por design): `GET /api/auth/firebase-config` retorna config web pública para o frontend (`src/routes/auth.js`), e o frontend busca isso em `src/client/firebase-init.js` / `public/js/firebase-bundle.js`.
- Mascaramento presente (bom): `src/services/gemini-copilot.js` (`maskApiKey`), `src/services/updater.js` (`maskToken`, `sanitizeSecretText`), UI admin de Firebase mostra status mascarado (`src/routes/firebase-config.js`).

**Achados (Varredura 1):**
- **P0 (Crítico, local):** `data/firebase-service-account.json` com private key real no workspace local.
- **P0 (Crítico, local):** `.env` com segredos reais locais (Gemini API key, Firebase web API key, senha seed/admin local). Risco alto se compartilhado, versionado acidentalmente, copiado para backup público ou máquina comprometida.
- **P1 (Alto, local):** sessão WhatsApp (`data/wpa-session/creds.json`) e segredo de sessão local (`data/.local-session-secret`) presentes localmente.
- **P1 (Médio/Operacional):** backups `.zip` e `data/uploads/` podem conter dados pessoais/operacionais sensíveis sem criptografia em repouso.

### Varredura 2 — Autenticação, autorização, exposição de rotas e superfície HTTP
**Objetivo:** validar riscos de acesso indevido, vazamento por endpoint e endurecimento básico.

**Evidências coletadas:**
- API protegida por `authenticate` + `authorize(...)` nas rotas de negócio/admin (padrão consistente em `src/routes/*.js`; ex.: `messages.js`, `conversations.js`, `uploads.js`, `backup.js`, `ai-copilot.js`, `system-update.js`, `firebase-config.js`).
- Sessão:
  - Cookie httpOnly sameSite=lax (`src/middleware/auth.js`), nome padrão `wpp_session`.
  - `SESSION_COOKIE_SECURE` controlado por env (`src/middleware/auth.js`), default efetivo `false` se não setado.
  - Login local admin (`/api/auth/local-login`) com comparação timing-safe (`safeEqual`) contra credenciais de env (`src/middleware/auth.js`, `src/routes/auth.js`).
  - Sessão local usa HMAC com segredo (`LOCAL_SESSION_SECRET` ou `data/.local-session-secret`).
- CORS/Socket CORS:
  - `src/server.js`: `CORS_ORIGIN` default `*`; `app.use(cors({ origin: CORS_ORIGIN, credentials: true }))`; Socket.IO também usa `cors: { origin: CORS_ORIGIN, credentials: true }`.
  - `.env` atual define `CORS_ORIGIN=*`.
- Sem middlewares de hardening observados:
  - Sem `helmet`, sem rate limit (`express-rate-limit`/similar) em `src/server.js` / `src/middleware` / `src/routes`.
- Endpoints sensíveis (admin): backup download/restore/delete, system update (git pull/npm install/restart), firebase config attach, AI config/test, etc. Todos com auth+permissão (bom), mas alto impacto se conta admin for comprometida.
- Upload serving:
  - `POST /api/uploads` exige `authenticate` + `authorize('messages.send')` e valida extensão/tamanho (`src/middleware/upload.js`, `src/routes/uploads.js`).
  - `GET /api/uploads/:filename` exige `authenticate` + `authorize('messages.view')`, valida nome, bloqueia traversal e serve arquivo com `X-Content-Type-Options: nosniff` (`src/routes/uploads.js`).
  - Uploads **não** são expostos via `express.static` de `data/`; apenas `public/` é estático (`src/server.js`).
- Limites de payload JSON/urlencoded: `2mb` (`src/server.js`).

**Achados (Varredura 2):**
- **P1:** Ausência de rate limiting/bruteforce protection em login (`/api/auth/session`, `/api/auth/local-login`) e endpoints sensíveis.
- **P1:** CORS padrão permissivo (`*`) com credenciais habilitadas no código; em produção/rede exposta aumenta risco de configuração insegura.
- **P1:** Cookie de sessão sem `Secure` por padrão (depende de env); em HTTP/LAN isso é comum, mas precisa ser explícito em deploy com HTTPS.
- **P2:** Sem headers de segurança (Helmet/CSP) — risco moderado para app interna, maior se exposta.
- **P2:** Superfície administrativa de alto impacto (`/api/system/update` executa git/npm/restart; `/api/backup/restore` restaura snapshot/sessão/uploads) depende totalmente da proteção da conta admin e da higiene de segredos.

### Varredura 3 — Firestore (controle de requisições) x usabilidade/tempo real do chat
**Objetivo:** avaliar a implementação recente de controle de requisições ao Firebase e impacto no chat em tempo real.

**Evidências coletadas (backend):**
- `src/db.js` implementa:
  - Cache em memória com TTL: `CACHE_TTL_MS=5min` (roles/departments/users/channel_configs/automation_settings/dashboard), `SHORT_CACHE_TTL_MS=2min` (contacts/automations/quick_replies/messages), `CONV_LIST_CACHE_TTL_MS=30s` (lista de conversas).
  - Cache LRU de mensagens por conversa (`MAX_MESSAGES_CACHE_CONVS=25`).
  - Contadores de quota (`reads`, `cacheHits`, `startedAt`) + `getQuotaStats()`.
  - Invalidação de caches em escritas/updates relevantes (`invalidateConversationCaches`, limpeza de caches de contatos/automações/etc., `messages.create/update` invalidam cache da conversa).
  - Regra estrutural documentada no próprio arquivo: 1 `where` simples OU 1 `orderBy` simples por query; composição em memória.
- `messages.listByConversationWithUsers()`:
  - Em cache hit: **não relê mensagens do Firestore** (`recordCacheHit(1)`), reutiliza docs cacheados e só resolve mapa de usuários (que também é cacheado).
  - Em cache miss: faz 2 leituras paralelas (`messages` por `conversation_id` + `users` map) e registra leituras.
- `messages.create()` / `messages.update()` invalidam `invalidateConversationCaches(conversationId)` (limpa lista de conversas e cache de mensagens daquela conversa) — favorece consistência.
- `conversations.listWithRelations()` usa cache por chave de filtro por 30s.
- `/api/conversations/counts` usa `db.conversations.listWithRelations({})` (aproveita cache de 30s) e calcula contadores em memória.
- Emissão realtime no backend:
  - Socket.IO autenticado/autorizado por conversa (`src/sockets/index.js`, `emitToAuthorizedSockets` / `usuarioTemAcessoConversa`).
  - Ingestão de canais emite `conversation:new/updated` e `message:new` (`src/channels/ingest.js`).
  - Envio manual emite `message:sent` (com fallback para sala/emit direto) e `conversation:updated` quando necessário (`src/routes/messages.js`).
  - `wa.js` também emite atualizações de contato/conversa/status (busca mostrou emits).

**Evidências coletadas (frontend):**
- `public/js/socket.js` conecta com cookie de sessão (e token opcional), faz `join:conversation` após conectar/reconectar.
- `public/js/app.js` registra listeners realtime para `message:new`, `message:sent`, `message:status`, `conversation:*`, `contact:updated`, status de canais etc., e recarrega caixas/listas quando apropriado.
- `public/js/chat.js`:
  - Ao abrir conversa: junta na sala socket, carrega mensagens via API (`carregarMensagens()` -> `/api/messages?conversationId=...`), marca leitura, inicia sync de segurança.
  - **Realtime:** `receberMensagem()` insere mensagem recebida/enviada em tempo real quando o evento chega.
  - **Fallback de consistência:** `_iniciarSyncSeguranca()` faz polling a cada **5 segundos** (`sincronizarMensagensNovas()` -> `/api/messages?conversationId=...`) somente quando há conversa aberta, seção chat ativa e aba visível.
  - Sync incremental evita duplicatas por `data-msg-id` e atualiza status.

**Conclusão da análise (chat em tempo real):**
- **O chat permanece em tempo real.** A entrega imediata depende do Socket.IO (push), não do cache do Firestore.
- O cache de mensagens no Firestore **não impede atualização em tempo real**, porque:
  1. novas mensagens/updates invalidam cache da conversa no backend;
  2. a UI recebe eventos socket em tempo real;
  3. há fallback de polling de 5s na conversa aberta para recuperar eventuais perdas de evento/reconexão.
- **Impacto real do controle de requisições:** positivo para custo/leitura no Firestore (especialmente reabertura de conversa, renders repetidos e mapas de users/contacts/depts em cache). O polling de 5s gera chamadas à API enquanto o chat está aberto, mas muitas serão atendidas por cache quando não houve invalidação; quando há mensagem nova, a releitura é necessária para consistência.

**Pontos de atenção (sem quebrar realtime):**
- **P2:** `messages.create/update` invalidam `conversationsListCache` inteiro (global). Isso preserva consistência da caixa, mas aumenta leituras em cenários de alto volume.
- **P2:** sync de 5s por conversa aberta é um trade-off (consistência x leituras). Está razoável, mas pode ser ajustado por visibilidade/backoff se quiser "mais leve" ainda.
- **P2:** `GET /api/messages` sempre faz `loadUsersMap()` (cacheado) e, em miss, lê todas as mensagens da conversa (sem paginação). Em conversas muito longas, custo/latência cresce.
- **Info:** `/api/conversations/counts` e dashboard usam agregação em memória após listagem (compatível com regra "sem índice composto", mas custo cresce com volume).

### Varredura 4 — Uploads, backup, arquivos locais antigos e peso da aplicação
**Objetivo:** identificar riscos de vazamento via arquivos locais, vetores por upload/backup e oportunidades de leveza.

**Evidências coletadas:**
- Uploads (`src/middleware/upload.js`):
  - Armazena em `data/uploads/` com nome UUID + extensão.
  - Limite padrão `MAX_UPLOAD_MB=10` (env atual `10`).
  - Extensões permitidas por whitelist (`jpg,jpeg,png,webp,gif,pdf,doc,docx,xls,xlsx,ppt,pptx,csv,mp3,ogg,m4a,wav,webm,mp4,zip,txt`) + reforço de `webm/ogg/wav/gif`.
  - Sem varredura antivírus/magic-byte validation (comum, mas fica como risco residual).
- Servir uploads (`src/routes/uploads.js`):
  - Auth + `messages.view`.
  - Proteção contra path traversal (`basename` + `path.resolve` + verificação de diretório).
  - `X-Content-Type-Options: nosniff`, inline para tipos mapeados, download forçado para outros.
- Backups (`src/routes/backup.js`):
  - Admin-only (`backup.manage`).
  - Gera ZIP com `firestore-backup.json`, `uploads/`, `wpa-session/`.
  - Restore valida nome/estrutura, detecta backup SQLite legado e bloqueia, extrai com proteção contra ZipSlip/path traversal.
  - Exclui backup local com validação de nome.
  - **Observação:** backups contêm dados potencialmente sensíveis (mensagens/contatos/sessão WhatsApp) em arquivo local.
- Peso/artefatos locais:
  - `data/uploads/`: **624 arquivos, ~121.450.374 bytes (~115,8 MB)** (maior arquivo ~2,06 MB).
  - `public/js/firebase-bundle.js`: **372.759 bytes** (bundle grande no frontend).
  - `data/database.sqlite`: **102.400 bytes** (legado, não usado pelo runtime atual).
  - `data/backups/`: 2 ZIPs locais.
  - `data/wpa-session/`: 100 arquivos (sessão WhatsApp local).
- Frontend carrega `firebase-bundle.js` na tela de login (`public/login.html`) e scripts individuais no app (sem bundling/minificação unificada do app próprio).

**Achados (Varredura 4):**
- **P1:** Artefatos locais sensíveis/pesados acumulados (`uploads`, `backups`, sessão WA, sqlite legado) aumentam risco de vazamento em cópia de pasta e deixam o workspace "pesado".
- **P2:** `firebase-bundle.js` grande impacta carregamento inicial da tela de login (peso de frontend), embora seja local.
- **P2:** Upload valida extensão/MIME básico, mas não valida assinatura real do arquivo (magic bytes) nem faz scanning.
- **P3:** `data/database.sqlite` e possivelmente backups antigos são legado/rotina operacional; manter fora de deploy/cópias e com retenção definida.

### Varredura 5 — Configuração, dependências, operação e riscos de manutenção
**Objetivo:** identificar riscos operacionais que afetam segurança/estabilidade/"leveza".

**Evidências coletadas:**
- Dependências (`package.json`): `express`, `socket.io`, `firebase-admin`, `@whiskeysockets/baileys`, `multer`, `jszip`, `qrcode`, etc. Sem dependências de segurança HTTP (helmet/rate-limit). Scripts de check/test/build existentes.
- `npm audit`/verificação online de vulnerabilidades **não executada** nesta varredura (modo diagnóstico local; sem alterações). Recomendada na correção.
- `src/server.js`: sem `helmet`, sem trust proxy explícito, sem compressão, CORS padrão `*`.
- `src/services/updater.js`: funcionalidade de auto-update via GitHub com execução de `git`/`npm` e restart (admin-only). Possui sanitização de token em logs/erros e uso de header extra para token (bom). Ainda assim é superfície de alto privilégio.
- `src/routes/firebase-config.js`: salva `.env.local` e `data/firebase-service-account.json` (admin-only). Bom para BYO Firebase, porém reforça necessidade de proteger acesso admin e armazenamento local.
- `src/middleware/auth.js`: fallback de login local admin por env (útil para bootstrap), mas requer senha forte e rotação; ausência de rate limit aumenta risco de brute force.
- Logs: há `console.log/error/warn` em vários módulos (normal), e masking em pontos sensíveis de token; não foi observada impressão deliberada de segredos do `.env`.
- Workspace sem `.git/` detectado pelo ambiente desta execução (não é prova de ausência de versionamento externo, mas afeta rastreabilidade local nesta cópia).

**Achados (Varredura 5):**
- **P1:** Falta de controles de hardening padrão (rate limit, Helmet, política CORS restrita por ambiente).
- **P2:** Superfície de atualização automática (git/npm/restart) é poderosa; precisa governança operacional (admin forte, auditoria, ambiente controlado).
- **P2:** Ausência de rotina documentada de rotação/revogação de segredos locais e limpeza de artefatos.
- **P3:** Sem evidência de varredura de vulnerabilidades de dependências nesta execução (pendente).

## Análise específica: controle de requisições Firebase vs. usabilidade (chat em tempo real)

### O que foi implementado (controle de requisições)
- Cache em memória no `src/db.js` para entidades e listas (TTL curto/médio).
- Cache de lista de conversas por 30s.
- Cache de mensagens por conversa por 2min com LRU (25 conversas).
- Invalidação de cache em operações de escrita (create/update/delete/assign/restore etc.).
- Contadores de quota (`reads`, `cacheHits`, `cacheHitRate`) para observabilidade.

### Impacto observado no design
- **Positivo:** reduz leituras repetidas do Firestore em navegação, refresh e chamadas auxiliares (maps de usuários/departamentos/contatos/configs).
- **Sem quebra de realtime do chat:** o chat usa Socket.IO para eventos em tempo real (`message:new`, `message:sent`, `message:status`, `conversation:*`). O frontend insere mensagens ao receber evento.
- **Fallback de consistência:** quando a conversa está aberta, há sync silencioso a cada 5s via `/api/messages?conversationId=...` (somente com aba visível). Isso ajuda a recuperar perda de evento/reconexão.
- **Compatibilidade cache x realtime:** `messages.create()` e `messages.update()` invalidam o cache de mensagens da conversa, então uma nova leitura não fica presa em dado velho.

### Risco residual de usabilidade (baixo/médio, a monitorar)
- Em cenários de alto volume, a invalidação global de `conversationsListCache` em updates de contato/mensagem pode gerar picos de releitura da lista (não afeta realtime do chat aberto, mas afeta custo/latência da caixa).
- Conversas muito longas podem ficar mais pesadas porque `listByConversationWithUsers()` retorna histórico completo da conversa (sem paginação). Isso é um ponto de performance/leveza, não de realtime.

### Conclusão
**A implementação recente de controle de requisições ao Firebase, no estado atual, é compatível com o requisito de chat em tempo real.** Não há evidência de que o cache esteja substituindo o push realtime; ele atua como otimização de leitura + fallback de consistência.

## Plano de correção (priorizado, sem quebrar funcionalidade)

### P0 — Contenção imediata de segredos locais (ação operacional)
1. **Rotacionar/revogar segredos expostos localmente** (presumir comprometidos se houve compartilhamento da pasta/backup):
   - chave do service account Firebase (`data/firebase-service-account.json`) e chave web/Gemini no `.env` conforme aplicável.
2. **Trocar senha local de bootstrap/admin** (`SEED_ADMIN_PASSWORD` / credenciais locais) e revisar usuários admin.
3. **Confirmar que `.env` e `data/firebase-service-account.json` nunca foram versionados** em histórico Git remoto/local (quando houver repositório `.git`). Se versionados: remover do histórico e revogar credenciais.
4. **Restringir acesso ao diretório `data/` e backups** (permissões de SO, criptografia de disco, pasta não compartilhada).

### P1 — Endurecimento de acesso (sem alterar fluxo funcional)
1. **Rate limiting** para `/api/auth/session`, `/api/auth/local-login`, e opcionalmente endpoints sensíveis/admin.
2. **CORS restrito por ambiente** (evitar `*` em produção; definir origem explícita da UI). Manter compatibilidade LAN documentando variável.
3. **Cookie seguro configurável por ambiente** (`SESSION_COOKIE_SECURE=true` atrás de HTTPS) e documentação de deploy.
4. **Política de segredos locais**: manter somente `.env.example` versionável; criar procedimento de rotação e armazenamento seguro.
5. **Revisar retenção de backups/sessões** (`data/backups`, `data/wpa-session`, `data/uploads`) com rotina administrativa segura.

### P2 — Hardening e leveza (melhorias incrementais)
1. **Adicionar headers de segurança** (Helmet) com CSP compatível com scripts atuais (Tailwind CDN/inline) em rollout cuidadoso.
2. **Observabilidade de quota Firebase no admin** (já existe base em `db.getQuotaStats()`/rota firebase): criar painel/alertas operacionais (sem polling agressivo).
3. **Paginação/limite incremental de mensagens** para conversas longas (preservando UX do chat e realtime).
4. **Reduzir custo de sync fallback**: backoff adaptativo (ex.: 5s -> 10s/20s quando ocioso), pausar em aba oculta (já há) e sincronizar por delta quando possível.
5. **Otimizar peso frontend**: avaliar carregamento sob demanda do `firebase-bundle.js` e assets pesados; manter compatibilidade.
6. **Higiene de artefatos**: remover/arquivar `data/database.sqlite` legado e backups antigos fora do runtime; definir política de limpeza de uploads órfãos.

### P3 — Governança contínua
1. Rodar `npm.cmd audit` e triagem de dependências (em janela de manutenção).
2. Criar checklist de release/backup incluindo "sem segredos no zip compartilhado" e validação de `.gitignore`.
3. Documentar procedimento de resposta a incidente para vazamento de chave (revogação, rotação, auditoria).

## Checklist de validação (quando houver correção futura)
> Não executado agora (pedido foi apenas diagnóstico). Antes de qualquer correção de código:
- `npm.cmd run check`
- `npm.cmd test`
- `npm.cmd run build:client` (se alterar `src/client/firebase-init.js`)

## Inventário rápido de evidências (paths)
- Config/segurança: `.env`, `.env.example`, `.gitignore`, `src/middleware/auth.js`, `src/firebase-admin.js`, `src/utils/load-env.js`, `src/server.js`
- Firebase/quota/cache: `src/db.js`, `src/routes/firebase-config.js`, `src/routes/conversations.js`, `src/routes/messages.js`
- Realtime chat: `src/sockets/index.js`, `public/js/socket.js`, `public/js/app.js`, `public/js/chat.js`, `src/channels/ingest.js`
- Upload/backup: `src/middleware/upload.js`, `src/routes/uploads.js`, `src/routes/backup.js`
- IA/config sensível: `src/routes/ai-copilot.js`, `src/services/gemini-copilot.js`, `src/services/updater.js`, `src/routes/system-update.js`
- Artefatos locais: `data/firebase-service-account.json`, `data/.local-session-secret`, `data/database.sqlite`, `data/wpa-session/`, `data/uploads/`, `data/backups/`
