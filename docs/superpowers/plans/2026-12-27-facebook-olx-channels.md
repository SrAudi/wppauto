# Facebook Messenger & OLX Chat Implementation Plan

**Goal:** Add official-API Facebook Messenger and OLX Brasil Chat channels with admin local simulators, separate side-menu inboxes, channel badges, dark-blur notifications, and channel-filtered automations without breaking WhatsApp or Instagram Direct.

**Spec:** `docs/superpowers/specs/2026-12-27-facebook-olx-channels-design.md`

- [ ] Task 1: Expand `src/db.js` (`normalizeChannel`, `contacts`, `conversations`, `messages`, additive permissions `fb.*` / `olx.*`).
- [ ] Task 2: Implement `src/channels/facebook.js`, `src/channels/olx.js`, and extend `src/channels/ingest.js` & `src/channels/index.js`.
- [ ] Task 3: Add `src/routes/facebook-webhook.js`, `src/routes/facebook.js`, `src/routes/olx-webhook.js`, `src/routes/olx.js` and wire `src/server.js`, `conversations.js`, `messages.js`, `contacts.js`, `automations/engine.js`, `routes/automations.js`.
- [ ] Task 4: Add frontend modules (`public/js/facebook-olx-inbox.js`, `public/js/facebook-olx-config.js`) and update `app.html`, `style.css`, `socket.js`, `chat-helpers.js`, `conversations.js`, `chat.js`, `contacts.js`, `notifications.js`, `automations.js`, `app.js`.
- [ ] Task 5: Add unit tests in `tests/unit/facebook-olx-channels.test.js`, update `tests/unit/db-layer.test.js`, verify `npm run check` and `npm test`, commit, and restart live server.
