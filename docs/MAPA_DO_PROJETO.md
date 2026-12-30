# Mapa Vivo do Projeto — Central de Atendimentos JC (`wpp-helpdesk`)

> **Última atualização:** 2026-12-30  
> **Escopo:** Varredura completa de arquitetura, funcionalidades, rotas REST, eventos Socket.IO, coleções Firestore, RBAC, canais, IA Humanizada, automações, frontend e testes.  
> **Regra de manutenção:** Este mapa e o [GUIA_DO_AGENTE.md](./GUIA_DO_AGENTE.md) são documentos vivos e **devem ser atualizados sempre** que funcionalidades, rotas, coleções, eventos, módulos ou decisões arquiteturais forem adicionados, modificados ou removidos (ver diretriz em [AGENTS.md](../AGENTS.md)).

---

## 1. Visão Geral & Stack

Plataforma local **omnichannel** de atendimento multiusuário para **Central de Atendimentos JC**, executada na máquina Windows do cliente (LAN `0.0.0.0:3000`):

- **Runtime & HTTP:** Node.js (CommonJS no backend; ESM apenas em `src/client/firebase-init.js`), Express 4, Socket.IO 4, Multer, JSZip, `esbuild`.
- **Banco & Autenticação:** Cloud Firestore + Firebase Authentication (`firebase-admin` v14 modular + SDK Web `firebase` v13 empacotado em `public/js/firebase-bundle.js`).
- **Canais:** WhatsApp (`@whiskeysockets/baileys` 6.7.24), Instagram Direct (Meta Graph API v21.0), Facebook Messenger (Meta Graph API v21.0) e OLX Chat (OAuth 2.0 + Webhook).
- **Automação & IA:** Motor determinístico de eventos/triagem multinível (`src/automations/engine.js`) + Copiloto/IA Humanizada multimodal via Google Gemini Flash REST API (`v1beta`, Structured Output JSON).
- **Frontend Dual View (Desktop + Mobile):** Duas telas dedicadas compartilhando os 29 módulos em `public/js/`:
  - **Desktop Completo:** `public/app.html` + `public/css/style.css` (sidebar completa, todas as 23 seções);
  - **Mobile Clean & Premium:** `public/mobile.html` + `public/css/mobile.css` + `public/js/mobile-ui.js` (Design System de formulários/modais-as-sheets, Bottom Nav 4 abas, Chat full-screen slim `100dvh`, balões dedicados da IA Humanizada — Repasse colapsado em pílula, Autocomplete Dark/Navy/Purple sem `Tab`, Auto-Preview slim, Copiloto Sheet com rodapé fixo, máx. 2 toasts slim — proteção anti-overflow de badges/textos, Drawer "Mais" com RBAC, PWA `public/manifest.json`);
  - **Restrição Estrita por Dispositivo:** `src/utils/device-view.js` (`GET /` e bloqueio `302` em `GET /app.html` para UA mobile) + `public/js/view-switcher.js` (sem troca manual nem overrides, mantém mobile em `/mobile.html` e desktop em `/app.html` com guarda anti-loop);
  - **Identidade Visual:** Logomarca oficial **Ninja com Headset** (origem: `futuralogo.png` na raiz) exportada em `public/assets/logo-ninja.png` (512 transparente), `logo-ninja-192.png`, `logo-ninja-maskable.png` (PWA, fundo `#080B14`), `favicon-32.png`, `favicon-64.png` e `apple-touch-icon.png` (180, fundo `#080B14`), na paleta dark + azul marinho (`--jc-navy`) + roxo (`--jc-roxo`) + azul (`--jc-azul`), aplicada em `login.html`, `app.html`, `mobile.html`, favicon e PWA.

```mermaid
flowchart LR
  subgraph Canais Externos
    WA["WhatsApp (Baileys)"]
    IG["Instagram Direct (Meta API)"]
    FB["Facebook Messenger (Meta API)"]
    OLX["OLX Chat (OAuth/Webhook)"]
  end

  subgraph Backend Node.js
    SRV["src/server.js (Express + Socket.IO)"]
    ROUTES["src/routes/* (21 módulos REST)"]
    CH["src/channels/* (Adapters + ingest.js)"]
    AUTO["src/automations/engine.js"]
    AI["src/services/gemini-copilot.js + ai-auto-reply.js"]
    SOCK["src/sockets/index.js (RBAC Socket.IO)"]
    DB["src/db.js (Cloud Firestore)"]
    AUTH["src/middleware/auth.js (Firebase Auth + RBAC)"]
  end

  subgraph Armazenamento & Serviços
    FS[("Cloud Firestore (14 coleções)")]
    FA["Firebase Auth"]
    GEM["Google Gemini Flash API"]
    LOCAL[("data/ (uploads, avatars, backups, wpa-session)")]
  end

  subgraph Frontend SPA
    UI["public/app.html + public/js/* (21 seções)"]
  end

  WA <--> CH
  IG <--> CH
  FB <--> CH
  OLX <--> CH
  CH --> AUTO
  CH --> AI
  CH --> DB
  CH --> SOCK
  ROUTES --> AUTH --> DB
  ROUTES --> AI
  ROUTES --> CH
  AI <--> GEM
  DB <--> FS
  AUTH <--> FA
  WA <--> LOCAL
  ROUTES <--> LOCAL
  UI <--> ROUTES
  UI <--> SOCK
```

---

## 2. Mapa Funcional Completo (Módulo a Módulo)

| # | Funcionalidade | Backend / Serviços | Rotas REST | Frontend (Seção + JS) | Testes |
|---|---|---|---|---|---|
| 1 | **Autenticação & Sessão** | `src/firebase-admin.js`, `src/middleware/auth.js`, `src/client/firebase-init.js` | `/api/auth` (`routes/auth.js`) | `public/login.html`, `public/js/firebase-bundle.js`, `public/js/api.js`, `public/js/app.js` | `auth-middleware.test.js`, `firebase-admin.test.js`, `env-config.test.js` |
| 2 | **RBAC (Cargos & Permissões Simples — 38 permissões)** | `src/db.js` (roles/permissions CRUD + trava admin), `src/middleware/auth.js`, `src/sockets/index.js` | `/api/roles` (`routes/roles.js`: `GET`, `GET /permissions`, `POST`, `PUT`, `DELETE`) | `secao-usuarios` (sub-aba Cargos: `roles.js`, `users.js`), `public/js/app.js` | `auth-middleware.test.js`, `routes-core.test.js`, `roles-reputation-sla.test.js` |
| 3 | **Usuários & Meu Perfil** | `src/db.js` (users) + Firebase Auth sync + rollback | `/api/users` (`routes/users.js`) | `secao-usuarios` (`users.js`), `secao-perfil` (`perfil.js`) | `routes-core.test.js` |
| 4 | **Departamentos** | `src/db.js` (departments, padrão `atendimento`) | `/api/departments` (`routes/departments.js`) | `secao-departamentos` (`departments.js`) | `routes-core.test.js` |
| 5 | **Caixa Compartilhada (WhatsApp)** | `src/db.js` (conversations, `resolveEffectiveStatus`), transações de atribuição | `/api/conversations` (`routes/conversations.js`) | `secao-caixa` (`conversations.js`) | `routes-messaging-backup.test.js`, `notifications-and-open-conversation.test.js` |
| 6 | **Grupos do WhatsApp (separado)** | `src/wa.js` (`@g.us`, sync participantes), `src/routes/conversations.js` | `POST /api/conversations/group`, `GET /api/conversations` | `secao-grupos` (`groups.js`) | `groups-and-business.test.js` |
| 7 | **Chat Individual & Mídias** | `src/routes/messages.js`, `src/routes/uploads.js`, `src/middleware/upload.js`, `src/utils/webm-to-ogg.js`, `src/utils/wa-send.js`, `src/utils/presence.js` | `/api/messages`, `/api/uploads`, Socket `chat:presence` | `secao-chat` (`chat.js`, `chat-helpers.js`, `emoji-picker.js`, `socket.js`) | `chat-media-avatar.test.js`, `chat-ui-features.test.js`, `incoming-media-and-profile.test.js`, `webm-to-ogg.test.js`, `wa-send.test.js`, `presence-typing.test.js` |
| 8 | **Contatos, Business, Avatares & Engajamento** | `src/db.js` (contacts), `src/utils/contact-engagement.js`, `src/wa.js` (Business/Avatar) | `/api/contacts` (`routes/contacts.js`) | `secao-contatos` (`contacts.js`, `contact-engagement.js`) | `contact-engagement.test.js`, `groups-and-business.test.js`, `chat-media-avatar.test.js` |
| 9 | **Importação de Histórico `.txt`** | `src/routes/contacts.js` (`POST /import`) | `POST /api/contacts/import` | `public/js/contacts.js` | `routes-messaging-backup.test.js` |
| 10 | **Respostas Rápidas (Texto + Áudio IA)** | `src/db.js` (quick_replies: próprias, depto, compartilhadas, `audio_*`), `src/services/gemini-tts.js` | `/api/quick-replies` (`routes/quick-replies.js`, `/:id/generate-audio`, `/:id/audio`) | `secao-respostas` (`quickreplies.js`), compositor (`chat.js`) | `routes-core.test.js`, `gemini-tts.test.js` |
| 11 | **Conexão WhatsApp (Baileys)** | `src/wa.js` (QR, reconexão, flush guard do `event-buffer`, `append` offline, mídia, acks) | `/api/whatsapp` (`routes/whatsapp.js`) | `secao-whatsapp` (`whatsapp.js`) | `wa-automations-hook.test.js`, `wa-send.test.js`, `incoming-media-and-profile.test.js` |
| 12 | **Instagram Direct (Oficial + Simulador)** | `src/channels/instagram.js`, `src/channels/ingest.js` | `/api/instagram`, `/api/webhooks/instagram` | `secao-instagram-direct` (`instagram-inbox.js`), `secao-instagram` (`instagram-config.js`) | `instagram-channel.test.js` |
| 13 | **Facebook Messenger (Oficial + Simulador)** | `src/channels/facebook.js`, `src/channels/ingest.js` | `/api/facebook`, `/api/webhooks/facebook` | `secao-facebook-messenger` (`facebook-olx-inbox.js`), `secao-facebook` (`facebook-olx-config.js`) | `facebook-olx-channels.test.js` |
| 14 | **OLX Chat (OAuth + Webhook + Simulador)** | `src/channels/olx.js`, `src/channels/ingest.js` | `/api/olx`, `/api/webhooks/olx` | `secao-olx-chat` (`facebook-olx-inbox.js`), `secao-olx` (`facebook-olx-config.js`) | `facebook-olx-channels.test.js` |
| 15 | **Automações, Triagem Multinível & Horários** | `src/automations/engine.js`, `src/utils/anti-ban-delay.js`, `src/db.js` (automations*) | `/api/automations` (`routes/automations.js`) | `secao-automacoes` (`automations.js`) | `automations-engine.test.js`, `automations-ui.test.js`, `db-automations.test.js`, `routes-automations.test.js` |
| 16 | **IA Humanizada & Áudio com Gemini (Copiloto, Modo Híbrido, Auto-Reply, Estúdio de Voz, Autocomplete, Repasse)** | `src/services/gemini-copilot.js`, `src/services/gemini-tts.js`, `src/services/ai-auto-reply.js`, `src/utils/audio-encoder.js` (`ffmpeg-static`), `src/utils/anti-ban-delay.js` | `/api/ai` (`routes/ai-copilot.js`: `/suggest`, `/audio`, `/tts/preview`, `/autocomplete`, etc.) | `secao-ia-humanizada` (Estúdio de Voz) + painel chat/áudio/híbrido/preview/autocomplete/repasse (`ai-copilot.js`) | `ai-copilot.test.js`, `gemini-tts.test.js` |
| 17 | **Notificações em Tempo Real** | `src/sockets/index.js` (`emitNotificationForConversation`) | Socket `notification:message`, `POST /api/conversations/:id/read` | `public/js/notifications.js`, `public/js/socket.js` | `notifications-and-open-conversation.test.js` |
| 18 | **Dashboard Operacional** | `src/utils/dashboard-metrics.js`, `src/db.js` (`stats`) | `GET /api/dashboard/stats` (`routes/dashboard.js`) | `secao-dashboard` (`dashboard.js`) | `dashboard-metrics.test.js`, `routes-core.test.js` |
| 19 | **Auditoria (`audit_logs`)** | `src/db.js` (`auditLogs`, redação de campos de senha) | `GET /api/audit` (`routes/audit.js`) | `secao-auditoria` (`audit.js`) | `routes-core.test.js` |
| 20 | **Backup & Restauração (`.zip`)** | `src/db.js` (`backup`), JSZip, reconciliação Auth | `/api/backup` (`routes/backup.js`) | `secao-backup` (`backup.js`) | `routes-messaging-backup.test.js` |
| 21 | **Auto-Atualização via GitHub** | `src/services/updater.js`, supervisor `EXIT_CODE=75` (`start.bat`, `Iniciar-Central-JC.bat`) | `/api/system/update` (`routes/system-update.js`) | `secao-atualizacoes` (`system-update.js`) | `system-update.test.js` |
| 22 | **Banco de Dados (BYO Firebase) & Login Local `admin`** | `src/firebase-admin.js` (`reinitFirebaseAdmin`), `src/middleware/auth.js` (HMAC `local.*`), `src/db.js` (cache TTL/LRU + `getQuotaStats`) | `/api/system/firebase` (`routes/firebase-config.js`), `POST /api/auth/local-login`, `GET /api/conversations/counts` | `secao-firebase` (`firebase-config.js`), `public/login.html` | `local-auth-and-firestore-cache.test.js` |
| 23 | **Suporte e Tutoriais** | — (estático) | — | `secao-suporte` (`support.js`) | `frontend-safety.test.js` |
| 24 | **Responsividade Dual View (Desktop + Mobile) & Logo Ninja** | `src/utils/device-view.js`, `src/server.js` (`GET /` inteligente) | `GET /`, `/app.html`, `/mobile.html`, `/manifest.json`, `/assets/logo-ninja.*` | `public/app.html`, `public/mobile.html`, `public/login.html`, `public/css/mobile.css`, `public/js/mobile-ui.js`, `public/js/view-switcher.js` | `mobile-responsive-and-branding.test.js`, `scripts/audit-ui-integrity.js` |
| 25 | **Sistema de Reputação (IA Humanizada) & Alertas Contínuos de Espera (SLA)** | `src/services/reputation.js` (Gemini Flash Lite econômico + fallback 0-tokens), `src/services/sla-monitor.js` (índice em memória 60s, 0 leituras extras), `src/db.js` (`agent_evaluations` + `users/{uid}.reputation`) | `/api/reputation` (`routes/reputation.js`: `/summary`, `/agent/:userId`, `/alerts`, `/sla/waiting`, `/config`), Socket `sla:waiting_alert` e `reputation:updated` | `secao-reputacao` (`reputation.js`), alertas urgentes em `notifications.js` | `roles-reputation-sla.test.js` |

---

## 3. Mapa Completo da API REST (`src/routes/`)

Todas as rotas sob `/api/*` retornam JSON (404 JSON para rotas inexistentes e middleware global de erro JSON em `src/server.js`).

| Prefixo | Arquivo | Endpoints Principais & Permissão |
|---|---|---|
| `/api/health` | `server.js` | `GET /api/health` (público) |
| `/api/auth` | `routes/auth.js` | `GET /firebase-config`, `POST /local-login`, `POST /login`, `POST /session`, `POST /logout`, `GET /me` |
| `/api/users` | `routes/users.js` | `GET /` (`users.view`), `GET /:id` (`users.view`), `POST /` (`users.create`), `PUT /:id` (`ownOrManage('users.edit')`), `DELETE /:id` (`users.delete`) |
| `/api/roles` | `routes/roles.js` | `GET /`, `GET /permissions` (`roles.view`); `POST /`, `PUT /:id`, `DELETE /:id` (`roles.manage`) |
| `/api/departments` | `routes/departments.js` | `GET /` (`departments.view`), `POST /`, `PUT /:id`, `DELETE /:id` (`departments.manage`) |
| `/api/conversations` | `routes/conversations.js` | `GET /counts`, `GET /`, `POST /open`, `POST /group`, `GET /:id`, `POST /:id/read`, `GET /:id/history` (`conversations.view`); `POST /:id/assign` (`conversations.assign`); `POST /:id/transfer`, `POST /:id/department`, `POST /:id/bot` (`conversations.transfer`); `POST /:id/close`, `POST /:id/reopen` (`conversations.close`); `DELETE /:id` (`conversations.delete`) |
| `/api/messages` | `routes/messages.js` | `GET /?conversationId=` (`messages.view`), `POST /` (`messages.send`) |
| `/api/uploads` | `routes/uploads.js` | `POST /` (`messages.send`, Multer + remux WebM→OGG), `GET /:filename` (autenticado, anti-path-traversal) |
| `/api/contacts` | `routes/contacts.js` | `GET /`, `POST /sync-whatsapp`, `GET /:id/engagement`, `GET /:id/avatar`, `GET /:id` (`contacts.view`); `PUT /:id` (`contacts.edit`); `POST /import` (`contacts.import`) |
| `/api/quick-replies` | `routes/quick-replies.js` | `GET /` (`quickreplies.view`); `POST /`, `PUT /:id`, `DELETE /:id`, `POST /:id/generate-audio`, `DELETE /:id/audio` (`quickreplies.manage`) |
| `/api/automations` | `routes/automations.js` | `GET /settings`, `GET /logs`, `GET /` (`automations.view`); `PUT /settings`, `POST /reorder`, `POST /generate-triage`, `POST /simulate`, `POST /`, `PUT /:id`, `DELETE /:id` (`automations.manage`) |
| `/api/ai` | `routes/ai-copilot.js` | `GET /status`, `POST /conversation/:id/toggle`, `POST /conversation/:id/auto-reply`, `GET /conversation/:id/pending-preview`, `POST /conversation/:id/auto-cancel`, `POST /conversation/:id/auto-send-now`, `DELETE /conversation/:id/briefing`, `POST /conversation/:id/briefing/save-note`, `POST /suggest`, `POST /audio`, `POST /autocomplete` (`ai.use`); `GET /config`, `PUT /config`, `POST /test-connection`, `POST /test-prompt`, `POST /tts/preview` (`ai.manage`) |
| `/api/whatsapp` | `routes/whatsapp.js` | `GET /status`, `GET /qr` (`wa.view_status`); `POST /connect`, `POST /disconnect` (`wa.manage`) |
| `/api/instagram` | `routes/instagram.js` | `GET /status` (`ig.view_status`); `PUT /config`, `POST /test-connection`, `POST /disconnect`, `POST /simulate` (`ig.manage`) |
| `/api/webhooks/instagram` | `routes/instagram-webhook.js` | `GET /` (verify Meta), `GET /media/:filename` (assinado HMAC), `POST /` (ingestão) |
| `/api/facebook` | `routes/facebook.js` | `GET /status` (`fb.view_status`); `PUT /config`, `POST /test-connection`, `POST /disconnect`, `POST /simulate` (`fb.manage`) |
| `/api/webhooks/facebook` | `routes/facebook-webhook.js` | `GET /`, `GET /media/:filename` (assinado HMAC), `POST /` |
| `/api/olx` | `routes/olx.js` | `GET /status` (`olx.view_status`); `PUT /config`, `POST /register-webhook`, `POST /disconnect`, `POST /simulate` (`olx.manage`) |
| `/api/webhooks/olx` | `routes/olx-webhook.js` | `GET /`, `POST /` |
| `/api/dashboard` | `routes/dashboard.js` | `GET /stats` (`audit.view`) |
| `/api/audit` | `routes/audit.js` | `GET /` (`audit.view`) |
| `/api/backup` | `routes/backup.js` | `GET /`, `GET /:filename`, `DELETE /:filename`, `POST /`, `POST /restore` (`backup.manage`) |
| `/api/reputation` | `routes/reputation.js` | `GET /summary`, `GET /agent/:userId`, `GET /alerts`, `GET /config` (`reputation.view`); `PUT /config` (`reputation.manage`); `GET /sla/waiting` (`conversations.view`) |
| `/api/system/update` | `routes/system-update.js` | `GET /status`, `PUT /config`, `POST /check`, `POST /apply`, `POST /rollback` (`system.update`) |
| `/api/system/firebase` | `routes/firebase-config.js` | `GET /status`, `POST /test`, `PUT /config`, `POST /create-admin`, `POST /disconnect` (`system.update`) |

---

## 4. Persistência — Cloud Firestore (`src/db.js`)

**Regra estrutural crítica:** Zero índices compostos manuais — toda query usa no máximo 1 `where` simples **ou** 1 `orderBy` simples; filtros combinados, joins e ordenações secundárias ocorrem em memória.

### 15 Coleções
1. `roles` — cargos (`admin` nível 3, `supervisor` nível 2, `atendente` nível 1 + customizados) + array `permissions[]` (cache em memória TTL 5 min).
2. `permissions` — catálogo das 38 permissões RBAC (inclui `roles.manage`, `reputation.view`, `reputation.manage`, `system.update`).
3. `departments` — setores (padrão `atendimento`).
4. `users` — perfis sincronizados por UID do Firebase Auth (nunca armazena senha/hash).
5. `contacts` — contatos individuais, WhatsApp Business, grupos (`is_group`), Instagram (`ig_user_id`), Facebook (`fb_psid`), OLX (`olx_chat_id`).
6. `conversations` — atendimentos com `channel`, `status`, `assigned_user_id`, `departamento_id`, `bot_paused`, `triage_state`, `ai_disabled`, `ai_auto_reply`, `ai_auto_reply_manual`, `ai_briefing`, `unread_count`.
7. `messages` — mensagens (`direction`, `type`, `status`, `media_*`, `ptt`, `audio_waveform`, `is_automation`, `automation_id`, IDs externos por canal).
8. `quick_replies` — respostas rápidas (com suporte opcional a áudio PTT pré-gerado via Gemini TTS: `audio_path`, `audio_mime`, `audio_duration`, `audio_waveform`, `audio_voice`).
9. `audit_logs` — auditoria de ações sensíveis.
10. `conversation_assignment_history` — histórico transacional de atribuições/transferências.
11. `automations` — regras de automação por evento (`first_message`, `message_received`, `out_of_hours`, `triage_reply`).
12. `automation_settings` — doc `global` (habilitado, horário comercial, fuso, cooldown, `delay_geral_max_segundos` unificado com IA).
13. `automation_logs` — histórico de execução das regras.
14. `channel_configs` — configs de integrações (`gemini_copilot`, `instagram`, `facebook`, `olx`, `system_update`, `reputation_sla`) — **excluído do backup ZIP por segurança**.
15. `agent_evaluations` — avaliações compactas de reputação por atendimento encerrado (`user_id`, `conversation_id`, notas `0–100`, `resumo`, `alerta_conduta`), pré-agregadas em `users/{uid}.reputation` em 1 único `batch.commit()` (cache LRU 3 min por atendente).

### Domínio de Status de Conversa (`resolveEffectiveStatus` em `src/db.js`)
- `pendente`: na fila do departamento sem atendente humano e sem triagem ativa.
- `em_triagem`: atendida pela IA (`ai_auto_reply: true`, `triage_source: 'ia'`) ou por Automação (`triage_state.active`, `triage_source: 'automacao'`), **sem** `assigned_user_id`.
- `aguardando_resposta`: IA atingiu limite de mensagens, encontrou erro ou marcou `unable_to_answer: true` — exige atenção humana (exibido com destaque no Dashboard e no painel de Repasse).
- `em_atendimento`: **exclusivo** para conversa com atendente humano atribuído (`assigned_user_id` preenchido).
- `aguardando_cliente`: atendente humano aguardando retorno do cliente (volta automaticamente para `em_atendimento` quando o cliente responde).
- `resolvida`: conversa encerrada (`fechado_em`).

---

## 5. Eventos em Tempo Real (`src/sockets/index.js` & `public/js/socket.js`)

Autenticação obrigatória via Session Cookie `wpp_session` ou Firebase ID Token (`auth.token`). Entrega sensível sempre filtrada por RBAC via `emitToAuthorizedSockets(io, conversation, event, payload)`.

| Categoria | Eventos |
|---|---|
| Salas | `join:conversation`, `leave:conversation`, `joined`, `erro` |
| Presença (WhatsApp) | `chat:presence` (`composing`, `recording`, `paused` — cliente → servidor, RBAC `messages.send`) |
| Mensagens | `message:new`, `message:sent`, `message:status` |
| Conversas | `conversation:new`, `conversation:assigned`, `conversation:status_changed`, `conversation:updated`, `conversation:read`, `conversation:deleted` |
| Contatos & Grupos | `contact:updated`, `group:updated` |
| Notificações & SLA | `notification:message`, `sla:waiting_alert` (recorrente por setor + escalonamento Gestor), `reputation:updated` (`reputation.view`) |
| IA Humanizada | `ai:auto_preview` (`generating`, `scheduled`, `sent`, `cancelled`, `error`) |
| Status de Canais | `wa:status`, `ig:status`, `fb:status`, `olx:status` |
| Sistema | `system:update_status` (progresso de verificação/atualização/reinício — somente Admins) |

---

## 6. Detalhamento dos Subsistemas Críticos

### 6.1 IA Humanizada & Áudio com Gemini (`gemini-copilot.js` + `gemini-tts.js` + `ai-auto-reply.js` + `audio-encoder.js` + `public/js/ai-copilot.js`)
- **Modelos permitidos (Texto):** `gemini-3.5-flash-lite` (padrão/fallback em 503/404), `gemini-3.5-flash`, `gemini-flash-lite-latest`, `gemini-flash-latest`, `gemini-3.1-flash-lite`.
- **Modelos permitidos (TTS):** `gemini-3.8-flash-lite-tts` (padrão) e `gemini-2.5-flash-preview-tts` (fallback), com 6 vozes (`Aoede`, `Kore`, `Zephyr`, `Puck`, `Charon`, `Fenrir`) e transcodificação WAV/PCM → OGG/Opus (`ffmpeg-static`) com waveform real de 64 barras. O motor TTS recebe exclusivamente o texto falado puro (`spokenText`), sem prefixos de instrução.
- **Modos sob demanda:**
  - `POST /api/ai/suggest`: `suggest` (Structured Output JSON com `COPILOT_METADATA_SCHEMA` + margem de `+350` tokens), `suggest_no_route`, `humanize`, `summarize`.
  - `POST /api/ai/audio`: `suggest_audio` (Structured Output com `AUDIO_SCRIPT_SCHEMA` + **Modo Híbrido Inteligente** que separa dados copiáveis como PIX, links, CEP/endereço e preços em `copyable_text`), `draft_literal`, `draft_humanize` (bloqueado em conversas OLX oficiais que só suportam texto).
  - `POST /api/ai/tts/preview`: amostra de voz no Estúdio de Voz Admin (com limpeza automática de previews antigos > 1h).
- **Sanitização em 3 camadas:** Structured Output nativo (`responseMimeType: 'application/json'`) → `parseRoutingBlock` tolerante + `sanitizeCustomerText` (backend) → `dispatchGeneratedReply` (auto-reply) → `_sanitizeClientText` (frontend).
- **Modo Automático (`ai_auto_reply`):**
  - *Manual absoluto (`ai_auto_reply_manual: true`):* acionado no botão ⚡ do chat; mantém `em_triagem`, ignora filtro de departamento e limite de mensagens, não troca setor sozinho (registra sugestão no Repasse `ai_briefing`), encerra por inatividade ou desligamento manual.
  - *Via Automação (`ai_auto_reply_manual: false`):* respeita `max_auto_replies_per_conversation`, aplica roteamento/transbordo humano automático e é pausado se um humano responder pelo painel ou celular (`isFromMe`).
- **Monitor de inatividade:** varre a cada 60s com backoff de 5 min em erro de cota Firestore (`startInactivityMonitor` em `server.js`), envia despedida interpolada (`{{nome}}`, `{{departamento}}`, `{{minutos}}`) e aplica ação `pending` ou `close`.
- **Autocomplete (`POST /api/ai/autocomplete`):** Structured Output (`AUTOCOMPLETE_SCHEMA`), debounce 650ms, aceito via `Tab` / setas `↑↓` / `Esc`.
- **Isolamento no Chat:** `limparResultadoChat()` chamado ao abrir/trocar/sair de conversa; requisições controladas por `_reqSeq` + `AbortController`.

### 6.2 WhatsApp / Baileys (`src/wa.js` + `src/utils/wa-send.js`)
- Sessão multi-arquivo em `data/wpa-session/`.
- **Workaround crítico (Baileys `6.7.24`):** `ev.createBufferedFunction` ativa `ev.buffer()` sem chamar `ev.flush()` no `finally`. `src/wa.js` envolve `currentSock.ev.emit` com `scheduleBufferFlush(80ms)` e flush na abertura da conexão para impedir travamento de `messages.upsert` e `messages.update`.
- Processa `type === 'notify'` (tempo real) e `type === 'append'` (mensagens offline das últimas 24h, sem acionar IA/automações se > 5 min).
- Resolução de JID com fallback automático `@s.whatsapp.net` → `@lid` e deduplicação de eco `fromMe` em `src/utils/wa-send.js`.
- **Presença ("digitando..." / "gravando áudio...") exclusivo para WhatsApp (`src/utils/presence.js` + `wa.sendPresenceUpdate`):**
  - Atendente digitando no chat (`composing` com throttle 4s + auto-pausa 3,5s), gravando áudio (`recording` com renovação 8s) ou enviando sugestão do Copiloto com delay anti-ban (`composing`).
  - IA Humanizada automática (`ai-auto-reply.js`) durante geração + delay anti-ban + despedida, e Automações (`engine.js`) durante delay anti-ban.
  - Watchdog servidor (10s) + limpeza automática no `disconnect`/`leave:conversation` e envio de mensagem; canais Instagram/Facebook/OLX são ignorados.

### 6.3 Armazenamento Local (`data/`) & Variáveis de Ambiente (`.env`)
- `data/firebase-service-account.json`: chave privada Firebase Admin (ignorada pelo Git).
- `data/wpa-session/`: credenciais e chaves Signal do Baileys (nunca exposta via HTTP).
- `data/uploads/`: anexos servidos apenas via `/api/uploads/:filename` autenticado.
- `data/avatars/`: cache local de fotos de perfil dos contatos.
- `data/backups/`: snapshots `.zip` locais (`firestore-backup.json` + `uploads/` + `wpa-session/`).
- `data/database.sqlite`: resquício legado anterior à migração Firestore (não utilizado em runtime).
- Variáveis carregadas por `src/utils/load-env.js` (`.env` e `.env.local`).

---

## 7. Cobertura de Testes (`tests/unit/` — 30 suítes, 227 testes + Auditoria UI)

Execução: `npm.cmd run check` (127 alvos: 119 `.js` + 8 `<script>` inline em `login.html`, `app.html` e `mobile.html`), `npm.cmd run audit:ui` (`scripts/audit-ui-integrity.js` — tags, IDs duplicados, handlers, ausência de troca manual Desktop↔Mobile e paridade de 346 contratos DOM + 24 seções Desktop↔Mobile) e `npm.cmd test` (`node --test tests/unit/*.test.js`).

- **IA, Reputação, SLA & Automações:** `ai-copilot.test.js` (25), `gemini-tts.test.js` (7), `automations-engine.test.js` (7), `routes-automations.test.js` (6), `roles-reputation-sla.test.js` (5), `automations-ui.test.js` (3), `db-automations.test.js` (3), `wa-automations-hook.test.js` (2).
- **Core, Auth, Banco & Sistema:** `auth-middleware.test.js` (20), `routes-core.test.js` (20), `routes-messaging-backup.test.js` (10), `db-layer.test.js` (9), `env-config.test.js` (7), `firebase-admin.test.js` (6), `local-auth-and-firestore-cache.test.js` (6), `system-update.test.js` (4).
- **Chat, Mídia, Notificações, Dual View & Frontend:** `frontend-safety.test.js` (23), `chat-media-avatar.test.js` (8), `notifications-and-open-conversation.test.js` (8), `mobile-responsive-and-branding.test.js` (8), `contact-engagement.test.js` (5), `presence-typing.test.js` (5), `chat-ui-features.test.js` (4), `groups-and-business.test.js` (4), `webm-to-ogg.test.js` (4), `incoming-media-and-profile.test.js` (3), `wa-send.test.js` (3), `dashboard-metrics.test.js` (1).
- **Canais Externos:** `instagram-channel.test.js` (7), `facebook-olx-channels.test.js` (4).
