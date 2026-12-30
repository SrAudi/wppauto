# Guia Operacional Vivo do Agente — Central de Atendimentos JC

> **Última atualização:** 2026-12-30  
> **Par obrigatório:** [MAPA_DO_PROJETO.md](./MAPA_DO_PROJETO.md) · **Diretriz ativa:** [AGENTS.md](../AGENTS.md)

---

## 1. Rotina de Orientação Inicial (Sempre ao Iniciar uma Tarefa)

1. **Consultar o Mapa:** Leia [MAPA_DO_PROJETO.md](./MAPA_DO_PROJETO.md) para localizar imediatamente rotas, serviços, coleções Firestore, eventos Socket.IO, módulos de frontend e suítes de testes afetados antes de sair varrendo o repositório inteiro.
2. **Validar contexto real:** Ao investigar bugs em produção/runtime, inspecione apenas os módulos apontados pelo mapa, os logs do servidor e (se necessário, somente leitura) o estado relevante no Firestore.
3. **Respeitar o escopo:** Nunca vaze chaves/segredos (`.env`, `data/firebase-service-account.json`, `api_key`) em logs, código, respostas ou commits.

---

## 2. Comandos Padrão no Ambiente Windows (PowerShell 5.1)

> **Importante:** No PowerShell do Windows, use sempre `npm.cmd` (em vez de `npm`) e `;` (em vez de `&&`).

| Ação | Comando |
|---|---|
| Verificar sintaxe (119 `.js` + 8 `<script>` inline) | `npm.cmd run check` |
| Auditar integridade HTML & paridade DOM Desktop↔Mobile | `npm.cmd run audit:ui` |
| Rodar toda a suíte unitária (227 testes) | `npm.cmd test` |
| Rodar uma suíte específica | `node --test tests/unit/ai-copilot.test.js` |
| Reempacotar SDK Web Firebase (`src/client/firebase-init.js` → `public/js/firebase-bundle.js`) | `npm.cmd run build:client` |
| Iniciar servidor | `node src/server.js` (ou `npm.cmd start` / `start.bat`) |
| Verificar saúde do servidor | `Invoke-RestMethod -Uri "http://localhost:3000/api/health"` |
| Git local (caso fora do `PATH`) | `& "C:\Users\Sraudi\AppData\Local\Programs\Git\cmd\git.exe" <subcomando>` |

---

## 3. Convenções e Invariantes Arquiteturais Obrigatórias

1. **Cloud Firestore — Zero Índice Composto:**
   - Toda consulta em `src/db.js` deve usar **no máximo 1 `where` simples OU 1 `orderBy` simples**.
   - Combinações de filtros, joins e ordenações secundárias devem ser feitas em memória.
   - Coleções quentes (`roles`, `departments`, `users`, `contacts`, `channel_configs`, `automation_settings`, `automations`, `conversations` 30s, `messages` LRU 25 conversas, `dashboardStats` 5 min) possuem cache em memória com invalidação automática em escritas, `clearCache()` e `restoreSnapshot()`, mais telemetria `getQuotaStats()`.
   - Login local administrativo (`admin@admin.com` / `19022022`, configurável via `LOCAL_ADMIN_USER`/`LOCAL_ADMIN_PASSWORD`) usa sessão HMAC (`local.*`) com 0 leituras no Firestore, permitindo Modo Setup limpo e troca atômica de Firebase em **Banco de Dados** (`/api/system/firebase`) com criação do banco do zero em 1 `batch.commit()`.
2. **Segurança & RBAC:**
   - Toda rota protegida precisa de `authenticate` + `authorize('<permissao>')` (ou `ownOrManage`).
   - Todo evento Socket.IO com dados de conversa/mensagem/preview deve usar `emitToAuthorizedSockets` (nunca broadcast global irrestrito).
   - `data/uploads/` e `data/wpa-session/` ficam fora de `public/`; downloads em `/api/uploads/:filename` validam path traversal; `channel_configs` não entra no backup ZIP.
   - Campos de senha nunca são salvos no Firestore nem em `audit_logs`.
3. **Domínio de Status de Conversas (`src/db.js`):**
   - `em_atendimento` é **exclusivo** para conversas com `assigned_user_id` preenchido (atendente humano).
   - Atendimento por IA (`ai_auto_reply`) ou menu (`triage_state.active`) sem atendente humano usa `em_triagem` (`triage_source: 'ia' | 'automacao'`).
   - Falhas da IA, limite de respostas ou `unable_to_answer` movem para `aguardando_resposta` com registro em `ai_briefing`.
4. **IA Humanizada & Áudio com Gemini (`src/services/gemini-copilot.js`, `gemini-tts.js`, `ai-auto-reply.js`, `utils/audio-encoder.js`):**
   - Sempre usar **Structured Output** (`responseMimeType: 'application/json'` + `responseSchema`) quando houver metadados de roteamento/repasse, roteiro falado/híbrido (`AUDIO_SCRIPT_SCHEMA`) ou autocomplete, somando margem extra de tokens para o envelope JSON.
   - Nunca retornar/enviar texto ao cliente sem passar por `sanitizeCustomerText` (backend) e `_sanitizeClientText` (frontend), prevenindo vazamento de `[[ROUTING_JSON]]`.
   - Ao abrir/trocar/sair de conversa no chat, sempre chamar `aiCopilot.limparResultadoChat()` para evitar vazamento de sugestões/áudios entre clientes.
   - Síntese de voz usa Gemini TTS (`gemini-3.8-flash-lite-tts` com fallback para `gemini-2.5-flash-preview-tts`) e transcodificação WAV/PCM → OGG/Opus via `ffmpeg-static` com waveform real de 64 barras para WhatsApp PTT. No **Modo Híbrido**, dados copiáveis (PIX, links, endereços, preços) são separados em `copyable_text` e enviados como texto limpo logo após o áudio.
5. **WhatsApp / Baileys (`src/wa.js`):**
   - Manter o **flush guard** em `currentSock.ev.emit` (contorna o bug do `event-buffer.js` no Baileys `6.7.24` que prende `messages.upsert`/`messages.update`).
   - Manter suporte a `type === 'notify'` e `type === 'append'` (deduplicado por `wa_message_id`, sem disparar IA/automações em mensagens offline antigas > 5 min).
   - Resposta humana via celular (`isFromMe`) desativa `ai_auto_reply` não-manual para não atropelar o atendente; envios pelo painel (`POST /api/messages`) e IA (`sendAutomationText` / `sendAiChannelAudio`) registram `registerPendingAutoSend(contato, text, type)` + `registerAutoWaMessageId` e são filtrados em `src/wa.js` antes do download de mídia para impedir ecos duplicados e arquivos órfãos.
   - Indicador de presença (`composing` / `recording` / `paused`) via `src/utils/presence.js` é **exclusivo para WhatsApp**, sempre best-effort, com throttle (4s) e auto-expiração (10s).
6. **Auto-Atualização via GitHub (`src/services/updater.js` + `src/routes/system-update.js`):**
   - Exclusiva de administradores (`system.update`); token PAT opcional salvo em `channel_configs/system_update` (mascarado na API, injetado apenas em memória via `http.extraHeader` no `git fetch`, nunca em `.git/config` ou logs).
   - `start.bat` e `Iniciar-Central-JC.bat` executam `node src/server.js` em loop supervisor (`WPP_SUPERVISED=1`) reiniciando automaticamente quando o processo encerra com `EXIT_CODE=75` (com rollback automático antes de reiniciar se `npm install`, `build:client` ou `check-syntax` falhar).
7. **Frontend Dual View (`public/app.html` + `public/mobile.html` + `public/js/`):**
   - Vanilla JS modular em objetos globais (`window.app`, `window.chat`, `window.aiCopilot`, `window.mobileUI`, `window.viewSwitcher`, etc.) sem etapa de build além de `npm.cmd run build:client`.
   - Sempre manter paridade de IDs entre `app.html` (Desktop) e `mobile.html` (Mobile) ao adicionar ou renomear controles — validar sempre com `npm.cmd run audit:ui`.
   - Sempre escapar texto dinâmico inserido em `innerHTML` (`escapeHtml` / `_esc`).

---

## 4. Checklist de Entrega & Manutenção Contínua

Ao finalizar qualquer alteração relevante no projeto:

1. [ ] Adicionar ou atualizar testes unitários em `tests/unit/` cobrindo o novo comportamento ou regressão.
2. [ ] Executar `npm.cmd run check` (0 erros), `npm.cmd run audit:ui` (paridade Desktop↔Mobile 0 erros) e `npm.cmd test` (100% passando).
3. [ ] Se `src/client/firebase-init.js` foi alterado, executar `npm.cmd run build:client`.
4. [ ] Se o servidor estiver em execução e houve alteração no backend, reiniciar o servidor e validar `/api/health`.
5. [ ] **Atualizar [MAPA_DO_PROJETO.md](./MAPA_DO_PROJETO.md) e [GUIA_DO_AGENTE.md](./GUIA_DO_AGENTE.md)** sempre que houver mudança em funcionalidades, rotas, coleções, eventos Socket.IO, módulos de frontend, configurações, testes ou regras operacionais (atualizando também a data de revisão no topo).
