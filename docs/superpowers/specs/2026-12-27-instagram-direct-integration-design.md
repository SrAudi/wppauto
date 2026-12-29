# Design — Integração Instagram Direct (Abordagem B: API Oficial Meta + Simulador Local)

**Data:** 2026-12-27  
**Branch:** `feat/instagram-direct` (baseada em `master` @ `a467ba7`)  
**Status:** Rascunho para revisão (Builder Check + aprovação do usuário)

---

## 1. Intenção e Motivação

Expandir a **Central de Atendimentos JC (`WPPweb`)** — hoje exclusivamente WhatsApp via Baileys — para receber e responder mensagens do **Instagram Direct** a **custo zero de API**, mantendo a operação de WhatsApp 100% isolada e livre de regressões.

O usuário precisa atender clientes que chegam pelo Direct do Instagram dentro da mesma plataforma (com controle de departamentos, atribuição, histórico, perfis/anotações, notificações dark-blur e automações), porém em uma **caixa separada** da Caixa de Atendimento do WhatsApp e com um **badge visual claro identificando o canal Instagram**. Além disso, deseja poder testar e validar todo o fluxo ponta a ponta imediatamente no ambiente local, mesmo antes de finalizar a configuração do App da Meta e do App Review.

---

## 2. Objetivos, Não-Objetivos e Anti-Objetivos

### Objetivos
1. **Recebimento e envio de mensagens do Instagram Direct** via API Oficial da Meta (**Instagram API with Instagram Login**, `graph.instagram.com`), 100% gratuita ($0 por mensagem/webhook), incluindo texto e mídias suportadas (imagem, áudio, vídeo).
2. **Caixa separada no menu lateral (`Instagram Direct`)** — seguindo o mesmo padrão estrutural já usado para *Grupos*, mantendo a **Caixa de Atendimento** exclusiva para conversas individuais do WhatsApp.
3. **Badge visual próprio do Instagram** identificando o canal nos cards da lista, cabeçalho do chat, lista/perfil de contatos e toasts de notificação dark-blur.
4. **Simulador local de Direct (restrito a Admin)** embutido na tela de configuração do Instagram para testar recebimento de DMs (texto e mídia), abertura de conversa, badge glowing de não lidas, notificações e automações sem depender ainda do túnel HTTPS ou do App Review da Meta.
5. **Gestão de conexão e saúde do canal Instagram** na UI: configuração de credenciais (`IG User ID`, `Access Token`, `App Secret`, `Webhook Verify Token`), URL de webhook pronta para copiar, indicador de status na topbar, renovação automática do token de longa duração (60 dias) e controle da janela de 24h da Meta.
6. **100% de retrocompatibilidade** com todos os documentos existentes no Firestore, toda a experiência atual de WhatsApp e todos os 143 testes unitários existentes.

### Não-Objetivos (fora de escopo nesta entrega)
- Comentários em posts/Reels, *Private Replies*, menções em Stories ou reações a Stories.
- Múltiplas contas Instagram simultâneas (suporte a 1 conta profissional conectada, igual à arquitetura single-account do WhatsApp).
- Unificação automática de um mesmo cliente entre WhatsApp e Instagram no mesmo documento de contato/conversa (cada canal mantém seu contato e conversa próprios, sem colisão).
- Provisionamento automático de túnel HTTPS (`cloudflared`, `tailscale funnel` ou `ngrok`) pelo Node.js — o sistema fornece a rota `/api/webhooks/instagram` e instruções claras na UI de configuração.

### Anti-Objetivos (o que faria a entrega falhar mesmo funcionando)
- Qualquer regressão na Caixa de Atendimento do WhatsApp, Grupos, envio/recebimento Baileys ou quebra dos 143 testes unitários.
- Misturar mensagens do Instagram Direct na Caixa de Atendimento do WhatsApp ou fazer contatos Instagram colidirem com contatos WhatsApp na deduplicação por telefone.
- Usar bibliotecas não-oficiais de engenharia reversa/automação de navegador que exponham a conta comercial a bloqueio ou banimento.
- Expor rotas administrativas `/api/*` sem autenticação Firebase ou aceitar webhooks do Instagram sem validar assinatura HMAC-SHA256.
- Introduzir queries no Cloud Firestore que exijam índices compostos manuais.

---

## 3. Restrições Técnicas e de Negócio

1. **Custo zero de API:** usar exclusivamente a API oficial gratuita *Instagram API with Instagram Login* (`https://graph.instagram.com/v21.0`).
2. **Requisitos Meta:**
   - Conta Instagram Profissional (*Business* ou *Creator*); dispensa Página do Facebook no fluxo *Instagram Login*.
   - **Janela de 24h:** respostas livres somente até 24h após a última mensagem recebida do cliente (ou até 7 dias para atendente humano via tag `HUMAN_AGENT` quando aplicável). Não é permitido iniciar *cold DM*.
   - **Token de longa duração (60 dias):** precisa ser renovado automaticamente antes de expirar (`GET https://graph.instagram.com/refresh_access_token`) e persistido.
   - **Webhook HTTPS:** Meta exige `GET /api/webhooks/instagram` (verificação de `hub.verify_token` retornando `hub.challenge`) e `POST /api/webhooks/instagram` com validação obrigatória de assinatura `X-Hub-Signature-256` sobre o corpo bruto (`req.rawBody`).
   - **Standard vs. Advanced Access:** em desenvolvimento, apenas contas listadas como *Instagram Testers* disparam webhooks; clientes reais exigem *Business Verification* + *App Review* gratuitos na Meta.
3. **Cloud Firestore (regra do repositório):** no máximo 1 `.where()` simples por query; filtros combinados (ex.: `channel` + `status` + `departamento`) sempre em memória.
4. **Retrocompatibilidade de dados:** documentos antigos sem o campo `channel` são interpretados na leitura como `channel: 'whatsapp'`. Nenhuma migração destrutiva.
5. **Segurança:** tokens e `app_secret` do Instagram ficam armazenados em coleção própria `channel_configs` (ou `.env` como fallback), **excluídos** do export de backup ZIP (`COLLECTIONS` em `src/db.js`) e **nunca retornados em texto puro** para o frontend (apenas versão mascarada / indicador `configured: true`).

---

## 4. Abordagens Consideradas

| Abordagem | Descrição | Trade-offs | Decisão |
| :--- | :--- | :--- | :--- |
| **Bibliotecas não-oficiais** (`instagram-private-api`, `mautrix-meta`, Playwright) | Engenharia reversa do app/MQTT ou automação de navegador sem Meta App | Quebra constante em updates da Meta; risco extremo de checkpoint e **banimento definitivo da conta comercial**. Não existe equivalente seguro ao Baileys no Instagram. | **Descartada** |
| **Abordagem A — API Oficial direta** | Arquitetura multicanal + caixa separada + badges + webhook oficial Meta | Produção limpa sem código de simulação, mas exige configurar Meta App + túnel HTTPS antes de conseguir ver qualquer mensagem fluir pela UI. | Não escolhida |
| **Abordagem B — API Oficial + Simulador Local (Admin)** | Tudo da Abordagem A + endpoint/painel restrito a admin para simular recebimento de Directs (texto/mídia) localmente | Pequena superfície extra restrita a admin (auditada e claramente marcada), mas permite validar 100% da UI, caixa separada, badges, notificações e automações imediatamente, em paralelo à homologação na Meta. | **Escolhida pelo usuário** |

---

## 5. Decisões Definidas com o Usuário e Arquitetura Detalhada

### 5.1 Modelo de Dados Retrocompatível (`src/db.js`)

Helper central:
```js
const normalizeChannel = (v) => (v === 'instagram' ? 'instagram' : 'whatsapp');
```

- **Coleção `contacts`:**
  - `channel`: `'whatsapp' | 'instagram'` (default na leitura: `'whatsapp'`).
  - `wa_id`: passa a aceitar `null` quando `channel === 'instagram'` (`data.wa_id != null && data.wa_id !== '' ? String(data.wa_id) : null`), preservando comportamento idêntico quando informado.
  - `ig_user_id`: `string | null` (IGSID do usuário no Instagram).
  - `ig_username`: `string | null` (handle sem `@`, ex.: `cliente.teste`).
  - `avatar_url`: `string | null` (URL externa da foto de perfil do Instagram).
  - Novo método: `db.contacts.getByIgUserId(igUserId)` (1 `where` simples).
- **Coleção `conversations`:**
  - `channel`: `'whatsapp' | 'instagram'` (default `'whatsapp'`).
  - `last_customer_message_at`: `number | null` (timestamp ms da última mensagem recebida do cliente, usado para calcular a janela de 24h no Instagram).
  - `is_group`: sempre `false` para `channel === 'instagram'`.
  - `formatConversationWithRelations` / `getByIdWithRelations` passam a incluir `channel`, `ig_user_id`, `ig_username`, `last_customer_message_at`.
  - `listWithRelations({ status, departamento, channel })`: aplica filtro `channel` em memória.
- **Coleção `messages`:**
  - `channel`: `'whatsapp' | 'instagram'` (default `'whatsapp'`).
  - `external_message_id`: `string | null` (fallback `wa_message_id`).
  - `ig_message_id`: `string | null` (`mid` do webhook Meta, com `db.messages.getByIgMessageId(mid)` usando 1 `where` simples para deduplicação idempotente de retries da Meta).
- **Coleção `channel_configs` (nova, FORA de `COLLECTIONS` do backup ZIP):**
  - Documento `instagram`: `{ enabled, ig_user_id, ig_username, access_token, token_expires_at, app_secret, verify_token, public_base_url, updated_at, last_webhook_at, last_error }`.
  - Fallback para variáveis de ambiente (`IG_ACCESS_TOKEN`, `IG_USER_ID`, `IG_APP_SECRET`, `IG_VERIFY_TOKEN`, `IG_PUBLIC_BASE_URL`) caso não configurado via banco.
- **Permissões (`seedRolesAndPermissions` — migração aditiva idempotente):**
  - `ig.view_status` (concedida a `admin`, `supervisor`, `atendente`) e `ig.manage` (concedida a `admin`).

### 5.2 Deduplicação Segura por Canal

Em `src/routes/conversations.js` (`getConversationDedupKeys`) e `public/js/conversations.js` / `public/js/instagram-inbox.js`:
- Chaves prefixadas pelo canal:
  - `${ch}:cid:${contact_id}`
  - Apenas para `whatsapp` individual: `whatsapp:tel:${digits}`
  - Apenas para `instagram`: `instagram:ig:${ig_user_id}`
- Em `DELETE /api/conversations/:id`: ao buscar conversas irmãs do mesmo `contact_id`, filtrar também pelo mesmo `channel` e mesmo `isGroupConversation`.

### 5.3 Camada de Canais (`src/channels/`)

```text
src/channels/
  index.js       # Registry/roteador: getAdapter(channel), sendOutgoing, sendAutomationText, fetchAvatarBuffer
  whatsapp.js    # Adapter fino envolvendo src/wa.js e src/utils/wa-send.js (sem alterar suas assinaturas/exports)
  instagram.js   # Cliente Graph API (v21.0), validação HMAC, download de mídia/avatar, renovação de token 60d, janela 24h
  ingest.js      # Pipeline compartilhado de mensagem recebida do Instagram (contato -> conversa -> msg -> unread -> socket -> automações -> notificação)
```

- **Regra de ouro para testes existentes:** `src/wa.js` e `src/utils/wa-send.js` mantêm **exatamente** suas assinaturas e exports atuais. `src/channels/whatsapp.js` resolve `require('../wa')` diretamente para continuar compatível com mocks de `require.cache`.
- **`src/channels/instagram.js`:**
  - `isConfigured()` / `isConnected()` / `getStatus()` (emite `ig:status` via Socket.IO).
  - `verifySignature(rawBody, signatureHeader)` usando `crypto.timingSafeEqual` com `HMAC-SHA256` (`app_secret`).
  - `sendText({ contato, text, isAutomation, lastCustomerMessageAt })`:
    - Checa janela de 24h; se > 24h e `isAutomation`, bloqueia com erro claro `ig_window_expired`; se > 24h e <= 7 dias (atendimento humano), tenta envio com `tag: 'HUMAN_AGENT'`; se > 7 dias, retorna `ig_window_expired`.
    - Se a conversa for de contato **simulado** (`ig_user_id` com prefixo `sim_`), registra envio local com sucesso sem chamar a Graph API (permitindo testar ida e volta no chat!).
  - `sendMedia({ contato, type, filePath, mediaPath, mediaName, mediaMime, ... })`: suporta `image`, `audio`, `video` (e em modo simulado `sim_*` confirma localmente). Para envio real via Meta Graph API (que exige uma `attachment.payload.url` HTTPS pública), gera uma URL temporária assinada por HMAC-SHA256 com validade curta de **10 minutos** sobre `public_base_url` (`/api/webhooks/instagram/media/:filename?exp=...&sig=...`), usando `app_secret` + validação estrita de nome de arquivo (sem path traversal). Se `public_base_url` não estiver configurada, retorna erro amigável `ig_public_url_required` (sem afetar envio de texto nem o simulador). Para documentos/stickers não suportados no envio via API, retorna erro amigável `ig_media_unsupported`.
  - `fetchProfile(igUserId)` e `fetchAvatarBuffer(contato)` (usado por `GET /api/contacts/:id/avatar` quando `contact.channel === 'instagram'`).
  - `refreshLongLivedTokenIfNeeded()`: timer periódico (ex.: a cada 12h) que renova automaticamente o token quando faltarem menos de 10 dias para expirar e grava o novo `access_token` + `token_expires_at` em `channel_configs/instagram`.
- **`src/routes/messages.js` (`POST /api/messages`):**
  - Detecta `channel = normalizeChannel(c.channel || contato.channel)`.
  - Se `channel === 'whatsapp'`, executa exatamente o fluxo atual via `whatsapp` adapter.
  - Se `channel === 'instagram'`, delega para `instagram` adapter (incluindo checagem da janela de 24h e gravação de `ig_message_id` / `external_message_id`).
- **`src/automations/engine.js` e UI de Automações (`src/routes/automations.js`, `public/js/automations.js`, `public/app.html`):**
  - Adiciona suporte opcional a `condicoes.canal` (`null` = todos os canais [default retrocompatível], `'whatsapp'`, `'instagram'`) no `engine.js`, na validação/simulador de `src/routes/automations.js` e no formulário/lista/simulador de `public/js/automations.js` + `public/app.html`, permitindo ao admin restringir regras apenas ao WhatsApp ou apenas ao Instagram quando desejar.
  - Em `sendBotMessage`: se `deps.channels` estiver presente, usa `deps.channels.sendAutomationText({ channel, ... })`; caso contrário, faz fallback direto para `sendAutomationText` de `wa-send.js` com `deps.wa`.
  - `{{numero}}` usa `contact.telefone || contact.wa_id || (contact.ig_username ? '@' + contact.ig_username : '')`.

### 5.4 Rotas HTTP

1. **Webhook público e mídia assinada (`src/routes/instagram-webhook.js` montado em `/api/webhooks/instagram`):**
   - `src/server.js` captura `req.rawBody` no callback `verify` do `express.json({ limit: '2mb', verify: ... })`.
   - `GET /api/webhooks/instagram`: valida `hub.mode === 'subscribe'` e `hub.verify_token === config.verify_token`, retornando `200` com `hub.challenge` em texto puro (ou `403`).
   - `POST /api/webhooks/instagram`: valida `X-Hub-Signature-256` contra `app_secret` (se ausente/inválida, `403`). Processa **exclusivamente** `entry[].messaging[]` (mensagens com `text` ou `attachments` de `image`/`audio`/`video`); ignora silenciosamente `entry[].changes[]` (comentários/menções) e `is_echo` sem disparar automação/notificação; deduplica por `mid` (`getByIgMessageId`); retorna `200 OK` rápido.
   - `GET /api/webhooks/instagram/media/:filename`: endpoint dedicado exclusivamente ao fetch de mídia enviada pela Meta, exigindo assinatura HMAC-SHA256 válida (`?exp=<unixMs>&sig=<hex>`) não expirada (TTL 10 min) e nome de arquivo seguro dentro de `data/uploads/` (retorna `403` se inválido/expirado). Todas as demais rotas `/api/*` permanecem 100% protegidas por Firebase Auth.
2. **Gestão e Simulador (`src/routes/instagram.js` montado em `/api/instagram`, protegido por `authenticate`):**
   - `GET /api/instagram/status` (`ig.view_status`): retorna status (`conectado | configurado | desconectado | simulador`), `@ig_username`, `token_expires_at`, `last_webhook_at`, `webhook_path: '/api/webhooks/instagram'`, campos mascarados (`has_token`, `has_app_secret`, `has_verify_token`).
   - `PUT /api/instagram/config` (`ig.manage`): salva/atualiza credenciais em `channel_configs/instagram` (com registro no log de auditoria `IG_CONFIG_UPDATE`), testa conexão opcionalmente na Graph API e emite `ig:status`.
   - `POST /api/instagram/test-connection` (`ig.manage`): valida `access_token` chamando `GET /me?fields=id,username` na Graph API e atualiza status.
   - `POST /api/instagram/disconnect` (`ig.manage`): desativa/limpa token em `channel_configs/instagram` e emite `ig:status`.
   - `POST /api/instagram/simulate` (`ig.manage` — **Simulador da Abordagem B**): recebe `{ username, nome, texto, type, media_path }`, gera `ig_user_id` determinístico `sim_<username>` e `mid` único `sim_msg_<uuid>`, e injeta direto no mesmo pipeline `src/channels/ingest.js` (cria/atualiza contato Instagram, abre/reabre conversa, grava mensagem, incrementa `unread_count`, dispara automações, emite `message:new` e `notification:message`).
3. **Separação das Caixas em `GET /api/conversations` (`src/routes/conversations.js`):**
   - `?tipo=atendimento` (default): apenas `!isGroupConversation(c)` **E** `normalizeChannel(c.channel) === 'whatsapp'`.
   - `?tipo=grupos`: apenas `isGroupConversation(c)` (WhatsApp).
   - `?channel=instagram` (ou `?tipo=instagram`): apenas `normalizeChannel(c.channel) === 'instagram'` (mesmas regras RBAC `podeVerConversa`, filtros `status`/`departamento`, deduplicação por canal).
   - `?tipo=todos`: retorna todos os canais/grupos.

### 5.5 Interface (UI), Caixa Separada e Badge do Instagram

1. **Menu lateral (`public/app.html`):**
   - Em *Atendimento*, logo após *Caixa de Atendimento* e *Grupos*: novo item `#nav-instagram-direct` (**Instagram Direct**) com ícone próprio e badge `#badgeNaoLidasIG` (estilo glowing quando > 0).
   - Em *Gestão*: novo item `#nav-instagram` (**Instagram**) ao lado de *WhatsApp*, mantendo `#nav-whatsapp` e `#secao-whatsapp` intactos.
   - Na topbar: novo pill `#statusIG` ao lado de `#statusWA`.
2. **Nova seção `#secao-instagram-direct` + módulo `public/js/instagram-inbox.js`:**
   - Busca (`#buscaConversaIG` por nome, `@ig_username`, setor), filtro de departamento (`#filtroDepartamentoIG`), filtro de status (`#filtroStatusIG`) e lista `#listaConversasIG`.
   - Cada card exibe o **badge próprio do Instagram** (`.badge-instagram` com gradiente característico rosa/roxo/laranja), nome ou `@ig_username`, subtítulo `@ig_username`, status, departamento, responsável, badge glowing de não lidas e ação de excluir (admin).
   - Clicar abre o mesmo `window.chat.abrir(conv)` reaproveitando todo o chat.
3. **Badge do Instagram nos 3 pontos-chave:**
   - **Lista Instagram Direct & Contatos:** `.badge-instagram` nos cards e linhas de contatos Instagram.
   - **Cabeçalho do Chat (`public/js/chat.js`):** `#chatBadgeCanal` exibindo `Instagram` quando `conversa.channel === 'instagram'`; `chat.voltar()` retorna para `'instagram-direct'` (em vez de `'caixa'`); aviso discreto na barra de envio quando a janela de 24h estiver expirada (ou modo `HUMAN_AGENT` até 7d); drawer de perfil exibe `@ig_username` sem tentar formatar `ig_user_id` como telefone.
   - **Notificações dark-blur (`public/js/notifications.js`):** payload `notification:message` carrega `channel`; quando `channel === 'instagram'`, exibe o badge `.badge-instagram` ao lado do remetente e destaque visual `.jc-toast-instagram`. Clicar na notificação abre a conversa corretamente.
4. **Nova seção `#secao-instagram` + módulo `public/js/instagram-config.js`:**
   - Card 1 — **Conexão Oficial (API Meta):** status, URL do webhook (`/api/webhooks/instagram`) com botão copiar, formulário seguro para `IG User ID`, `Access Token`, `App Secret`, `Verify Token` e `URL Pública HTTPS (túnel)` (opcional, usada para envio de mídias reais à Meta), botão **Salvar e Testar Conexão**, data de expiração do token e guia resumido de túnel HTTPS gratuito (Tailscale Funnel / Cloudflare Tunnel / ngrok).
   - Card 2 — **Simulador de Instagram Direct (Admin):** formulário rápido (`@usuario`, nome opcional, texto ou tipo de mídia) + botão **Simular Mensagem Recebida** para testar o fluxo completo localmente em segundos.

---

## 6. O Que Fica a Critério do Implementador (Builder)

- Paleta exata do gradiente CSS da classe `.badge-instagram` e borda `.jc-toast-instagram` (desde que harmônica com o tema dark atual).
- Estrutura exata dos mocks/fixtures nos novos arquivos de testes unitários (`tests/unit/instagram-channel.test.js`, `tests/unit/instagram-routes-ui.test.js`).
- Intervalo exato de retry/backoff leve em falhas transitórias de rede na chamada à Graph API e tratamento de formatos de mídia baixados de URLs temporárias da Meta.
