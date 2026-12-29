# Instagram Direct Integration (Approach B) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (Native execution chosen) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add zero-API-cost Instagram Direct messaging to `WPPweb` via the official Meta Instagram API (`graph.instagram.com`) plus an admin-only local Direct simulator, with a separate **Instagram Direct** inbox, distinct **Instagram** badges across UI & notifications, channel-aware automations, and 100% backwards-compatibility with existing WhatsApp functionality and all 143 unit tests.

**Architecture:** Introduce a thin `src/channels/` adapter layer (`whatsapp.js` wrapping `src/wa.js` without changing its exports/signatures, `instagram.js` for Meta Graph API + HMAC-verified webhook/media + 24h window + 60d token auto-refresh, and shared `ingest.js` for incoming Instagram Direct messages). Persist optional `channel` (`'whatsapp' | 'instagram'`, default `'whatsapp'` on read) and Instagram identifiers (`ig_user_id`, `ig_username`, `ig_message_id`) in Firestore while isolating sensitive tokens in `channel_configs` (excluded from ZIP backups).

**Tech Stack:** Node.js, Express, Socket.IO, Cloud Firestore (Firebase Admin v14, 1-`where` rule), Meta Graph API (`graph.instagram.com/v21.0`), native `crypto` HMAC-SHA256, vanilla JS + HTML/CSS frontend, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-27-instagram-direct-integration-design.md`

## Global Constraints

- Zero API cost: official Meta Instagram API (`graph.instagram.com/v21.0`) only — no unofficial scraping/MQTT libraries.
- Zero regression on WhatsApp: `src/wa.js` and `src/utils/wa-send.js` keep exact signatures/exports; all 143 existing unit tests stay green.
- Cloud Firestore rule: at most 1 simple `.where()` per query; combined filters (`status`, `departamento`, `channel`) happen in memory.
- Backwards-compatibility: missing `channel` on existing docs defaults to `'whatsapp'`; missing `condicoes.canal` on automations defaults to `null` (all channels).
- Security: `channel_configs` excluded from `COLLECTIONS` ZIP backup; tokens/secrets never returned in plain text; `/api/webhooks/instagram` validates `X-Hub-Signature-256` over `req.rawBody`; `/api/webhooks/instagram/media/:filename` requires non-expired HMAC signature (10 min TTL) + strict filename sanitization.

## Review Focus

1. **Webhook HMAC forgery or missing `rawBody`**: `POST /api/webhooks/instagram` must reject missing/invalid `X-Hub-Signature-256` with `403` using `crypto.timingSafeEqual`, and ignore `entry[].changes[]` (comments/mentions) and `is_echo` without creating conversations or firing automations.
2. **Duplicate Meta webhook retries (`mid`)**: re-delivering the same `mid` must be deduplicated via `db.messages.getByIgMessageId(mid)` without duplicating messages, incrementing `unread_count`, or re-triggering automations.
3. **24h / 7d Meta messaging window enforcement**: sending via real API after 24h must block automations (`ig_window_expired`), allow human replies up to 7d with `tag: 'HUMAN_AGENT'`, and reject >7d (`ig_window_expired`); simulated contacts (`sim_*`) bypass external Graph API calls cleanly.
4. **Channel deduplication isolation**: an Instagram contact whose manually edited phone matches a WhatsApp contact must never collide or hide either conversation in `Caixa` or `Instagram Direct`, and `GET /api/conversations?tipo=atendimento` must strictly exclude Instagram conversations.
5. **Signed media URL traversal & expiration**: `GET /api/webhooks/instagram/media/:filename` must reject expired `exp`, bad `sig`, or `..` / path separators with `403`.

---

### Task 1: Multichannel Data Layer & Permissions (`src/db.js`)

**Files:**
- Modify: `src/db.js` (`defaultPermissions`, `supervisorPerms`, `atendentePerms`, `formatConversationWithRelations`, `formatMessage`, `contacts`, `conversations`, `messages`, `channelConfigs`, `seedRolesAndPermissions`, exports)
- Test: `tests/unit/instagram-channel.test.js`

**Interfaces:**
- Produces:
  - `db.normalizeChannel(v)` -> `'whatsapp' | 'instagram'`
  - `db.contacts.getByIgUserId(igUserId)` -> contact or `null`
  - `db.contacts.create(data)` supporting `channel`, nullable `wa_id`, `ig_user_id`, `ig_username`, `avatar_url`
  - `db.conversations.listWithRelations({ status, departamento, channel })` & `db.conversations.getByIdWithRelations(id)` returning `channel`, `ig_user_id`, `ig_username`, `last_customer_message_at`
  - `db.messages.getByIgMessageId(mid)` & `db.messages.create(data)` supporting `channel`, `ig_message_id`, `external_message_id`
  - `db.channelConfigs.get(channel)` / `db.channelConfigs.set(channel, data)` (collection `channel_configs`, NOT in `COLLECTIONS`)
  - Additive permissions `ig.view_status` (admin, supervisor, atendente) and `ig.manage` (admin)

- [ ] **Step 1:** Update `src/db.js` with multichannel fields, `channelConfigs` repository, and additive `ig.view_status` / `ig.manage` permissions.
- [ ] **Step 2:** Verify `npm.cmd run check` and `npm.cmd test` (all 143 existing tests pass).

---

### Task 2: Channel Abstraction, Instagram Adapter & Shared Ingest (`src/channels/`)

**Files:**
- Create: `src/channels/whatsapp.js`
- Create: `src/channels/instagram.js`
- Create: `src/channels/ingest.js`
- Create: `src/channels/index.js`
- Test: `tests/unit/instagram-channel.test.js`

**Interfaces:**
- Consumes: `src/db.js`, `src/wa.js`, `src/utils/wa-send.js`, `src/automations/engine.js`, `src/sockets/index.js`
- Produces:
  - `channels.getAdapter(channel)`
  - `channels.sendOutgoing({ channel, contato, conversation, type, content, filePath, mediaPath, mediaName, mediaMime, ptt, audioDuration, audioWaveform })`
  - `channels.sendAutomationText({ channel, contato, conversation, text, db, wa })`
  - `channels.fetchAvatarBuffer({ channel, contato })`
  - `instagram.verifySignature(rawBody, signatureHeader, appSecret)`
  - `instagram.signMediaUrl(filename, { publicBaseUrl, appSecret, ttlMs })` & `instagram.verifyMediaSignature(filename, exp, sig, appSecret)`
  - `instagram.getWindowStatus(lastCustomerMessageAt, now)` -> `'open_24h' | 'human_agent_7d' | 'expired'`
  - `ingest.ingestInstagramDirect({ db, io, channels, igUserId, username, name, avatarUrl, messageId, type, text, mediaPath, mediaName, mediaMime, timestamp })`

- [ ] **Step 1:** Implement `src/channels/whatsapp.js`, `src/channels/instagram.js`, `src/channels/ingest.js`, and `src/channels/index.js`.
- [ ] **Step 2:** Write unit tests in `tests/unit/instagram-channel.test.js` covering HMAC verification, signed media URL TTL/traversal, 24h/7d window logic, simulated send, `ingestInstagramDirect` dedup/unread/notification/automation flow.
- [ ] **Step 3:** Run `node --test tests/unit/instagram-channel.test.js` and verify PASS.

---

### Task 3: HTTP Routes, Webhook, Simulator & Conversations/Messages/Contacts Updates

**Files:**
- Create: `src/routes/instagram-webhook.js`
- Create: `src/routes/instagram.js`
- Modify: `src/server.js` (capture `req.rawBody`, mount `/api/webhooks/instagram` and `/api/instagram`, initialize Instagram token refresher)
- Modify: `src/routes/conversations.js` (channel-scoped `GET /api/conversations`, channel-prefixed dedup keys, channel-aware cascade delete)
- Modify: `src/routes/messages.js` (route `POST /api/messages` via `src/channels`)
- Modify: `src/routes/contacts.js` (optional `?channel=` filter and Instagram avatar fetch via `src/channels`)
- Test: `tests/unit/instagram-routes-ui.test.js`

**Interfaces:**
- Produces:
  - `GET /api/webhooks/instagram`, `POST /api/webhooks/instagram`, `GET /api/webhooks/instagram/media/:filename`
  - `GET /api/instagram/status`, `PUT /api/instagram/config`, `POST /api/instagram/test-connection`, `POST /api/instagram/disconnect`, `POST /api/instagram/simulate`
  - `GET /api/conversations?channel=instagram` (and `?tipo=atendimento` strictly WhatsApp individual)

- [ ] **Step 1:** Create `src/routes/instagram-webhook.js` and `src/routes/instagram.js`.
- [ ] **Step 2:** Update `src/server.js`, `src/routes/conversations.js`, `src/routes/messages.js`, and `src/routes/contacts.js`.
- [ ] **Step 3:** Verify `npm.cmd run check` and `npm.cmd test`.

---

### Task 4: Channel-Aware Automations (`engine.js`, `routes/automations.js`, UI)

**Files:**
- Modify: `src/automations/engine.js` (`condicoes.canal`, `deps.channels` with `deps.wa` fallback, `{{numero}}` fallback to `@ig_username`)
- Modify: `src/routes/automations.js` (validate/persist `condicoes.canal`, accept `canal` in `/simulate`)
- Modify: `public/app.html` & `public/js/automations.js` (add optional `#autoCanal` selector + simulator channel selector + rule list badge)

- [ ] **Step 1:** Update `src/automations/engine.js` and `src/routes/automations.js`.
- [ ] **Step 2:** Update `public/app.html` and `public/js/automations.js` with optional Canal selector (`Todos | WhatsApp | Instagram`).
- [ ] **Step 3:** Run existing automations tests + verify zero regressions.

---

### Task 5: Frontend — Separate Instagram Direct Inbox, Badges, Notifications & Config/Simulator UI

**Files:**
- Create: `public/js/instagram-inbox.js`
- Create: `public/js/instagram-config.js`
- Modify: `public/app.html` (sidebar `#nav-instagram-direct` + `#badgeNaoLidasIG`, `#nav-instagram`, topbar `#statusIG`, sections `#secao-instagram-direct` & `#secao-instagram`, chat header `#chatBadgeCanal`, Instagram window notice banner, script includes)
- Modify: `public/css/style.css` (`.badge-instagram`, `.jc-toast-instagram`, `#statusIG` styles, window notice styles)
- Modify: `public/js/socket.js` (listen to `ig:status`)
- Modify: `public/js/chat-helpers.js` (`getContactDisplay` Instagram `@ig_username` handling)
- Modify: `public/js/conversations.js` (channel-prefixed dedup keys)
- Modify: `public/js/chat.js` (`#chatBadgeCanal`, `voltar()` to `'instagram-direct'`, 24h window banner, profile drawer `@ig_username`)
- Modify: `public/js/contacts.js` (Instagram badge & `@ig_username` display)
- Modify: `public/js/notifications.js` (Instagram badge `.badge-instagram` & `.jc-toast-instagram` on dark-blur toasts)
- Modify: `public/js/app.js` (register sections `instagram-direct` & `instagram`, refresh `instagramInbox` on socket events, update `#statusIG` and `#badgeNaoLidasIG`)

- [ ] **Step 1:** Create `public/js/instagram-inbox.js` and `public/js/instagram-config.js`.
- [ ] **Step 2:** Update `public/app.html`, `public/css/style.css`, and frontend JS modules.
- [ ] **Step 3:** Write comprehensive route & UI tests in `tests/unit/instagram-routes-ui.test.js`.
- [ ] **Step 4:** Run `npm.cmd run check` and `npm.cmd test`, restart server daemon so live server runs the new code, verify `/api/health` and commit cleanly.
