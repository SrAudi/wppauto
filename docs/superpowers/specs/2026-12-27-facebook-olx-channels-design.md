# Design — Integração Facebook Messenger & OLX Brasil Chat (Abordagem B)

**Data:** 2026-12-27  
**Branch:** `feat/instagram-direct` (evolução multicanal sobre `master` @ `a467ba7`)  
**Status:** Aprovado pelo usuário

## 1. Objetivo
Adicionar **Facebook Messenger (Página)** e **OLX Brasil Chat** ao `WPPweb` seguindo exatamente o mesmo padrão arquitetural validado no Instagram Direct:
- **Duas caixas separadas** no menu lateral (**Facebook Messenger** e **OLX Chat**), mantendo a *Caixa de Atendimento* exclusiva do WhatsApp e os testes existentes intactos.
- **Badges próprios** (`Facebook` azul e `OLX` roxo/laranja) nos cards, cabeçalho do chat (incluindo título do anúncio na OLX), contatos e notificações dark-blur.
- **APIs oficiais sem custo de API** + **Simuladores locais (Admin)** embutidos em cada tela de configuração para teste imediato.
- **Automações por canal** (`Todos | WhatsApp | Instagram | Facebook | OLX`).

## 2. Arquitetura
- **Banco (`src/db.js`):** `normalizeChannel` suportando `'whatsapp' | 'instagram' | 'facebook' | 'olx'`; campos `fb_psid`, `olx_user_id`, `olx_chat_id`, `olx_ad_title`, `olx_ad_id`, `fb_message_id`, `olx_message_id`; `channel_configs/facebook` e `channel_configs/olx` fora de `COLLECTIONS` (excluídos do backup ZIP); permissões aditivas `fb.view_status`, `fb.manage`, `olx.view_status`, `olx.manage`.
- **Adapters (`src/channels/`):**
  - `facebook.js`: Meta Graph API `v21.0` (`graph.facebook.com/v21.0/me/messages` via Page Access Token), HMAC-SHA256, janela 24h / `HUMAN_AGENT` 7d, mídia assinada HMAC (10 min TTL), bypass local para `sim_fb_*`.
  - `olx.js`: API oficial OLX Brasil (OAuth 2.0 `scope=chat`, registro de webhook em `apps.olx.com.br/autoservice/v1/chat`, envio por `chatId`, validação opcional de token de webhook), bypass local para `sim_olx_*`.
  - `ingest.js`: `ingestFacebookMessenger` e `ingestOlxChat` compartilhando deduplicação por ID externo, `unread_count`, Socket.IO, notificações dark-blur e automações.
- **Rotas:** `/api/webhooks/facebook` (+ `/media/:filename`), `/api/facebook/*`, `/api/webhooks/olx`, `/api/olx/*`; isolamento de canal em `GET /api/conversations` e `POST /api/messages`.
- **Frontend:** novas seções `#secao-facebook-messenger`, `#secao-olx-chat`, `#secao-facebook`, `#secao-olx`; contadores glowing `#badgeNaoLidasFB` e `#badgeNaoLidasOLX`; pills `#statusFB` e `#statusOLX`; classes `.badge-facebook`, `.badge-olx`, `.jc-toast-facebook`, `.jc-toast-olx`.
