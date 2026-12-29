# Automações por Eventos, Triagem Multinível e Exclusão de Conversas — Plano de Implementação

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Construir um motor configurável de automações por eventos com triagem multinível (submenus), encaminhamento automático/manual para departamentos, horário de atendimento, simulador dry-run e exclusão de conversas em cascata na Central de Atendimentos JC.

**Architecture:** Um motor puro e determinístico (`src/automations/engine.js`) avalia eventos recebidos pelo WhatsApp (`first_message`, `triage_step`, `triage_reply`, `message_received`, `out_of_hours`) usando adaptadores injetáveis para produção (Firestore + Baileys + Socket.IO) e para o simulador dry-run (`POST /api/automations/simulate`). O envio WhatsApp com fallback `@s.whatsapp.net` → `@lid` é centralizado em `src/utils/wa-send.js`, novas coleções sem índice composto (`automations`, `automation_settings`, `automation_logs`) são integradas em `src/db.js` e no backup/restore, e o painel dark admin em `public/js/automations.js` + `public/app.html` gerencia regras, submenus, expediente, histórico e simulação.

**Tech Stack:** Node.js (CommonJS, `node:test`), Express 4, Socket.IO 4, `@whiskeysockets/baileys` 6.7, Cloud Firestore (`firebase-admin` v14), HTML5 + Tailwind CDN + Vanilla JS (tema dark JC Informática).

**Spec:** `docs/superpowers/specs/2026-12-25-event-automations-triage-design.md`

---

## Global Constraints

- **Ambiente Windows/PowerShell:** executar comandos npm com `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; npm.cmd ...` e git com `"C:\Program Files\Git\cmd\git.exe"`.
- **Zero índice composto no Firestore:** toda consulta nova usa no máximo 1 `.where()` simples OU 1 `.orderBy()` simples; filtros compostos e ordenações secundárias ocorrem em memória.
- **IDs string seguros:** nunca usar `parseInt`/`Number` em IDs do Firestore nem interpolar `.id` em atributos `onclick` (usar handlers por índice + `encodeURIComponent`).
- **Tema Dark JC Informática:** manter paleta existente (`#0b0d11`, `#111318`, `#171a22`, `#7138C8`, `#2563EB`, `#F5F5F7`) sem bibliotecas de UI externas.
- **Segurança contra loops e colisão humana:** nunca disparar automações em `fromMe: true`, grupos (`@g.us`), `@newsletter`, `@broadcast`, conversas com `bot_paused: true` ou conversas atribuídas a humano (`assigned_user_id != null` / `status === 'em_atendimento'`).
- **Backup compatível:** incluir `automations`, `automation_settings` e `automation_logs` em `COLLECTIONS` de `src/db.js`, preservando restauração de snapshots antigos que omitam coleções novas.
- **Sem regressões:** `npm.cmd run check` (0 erros) e `npm.cmd test` (todos os testes antigos + novos passando) obrigatórios ao final de cada etapa.

## Review Focus

1. **Mensagem não-textual (áudio/imagem/figurinha com `content: ''`) recebida durante triagem ativa ou na primeira mensagem:** `first_message` com `match_type: 'any'` deve disparar normalmente sem quebrar; durante triagem ativa, texto vazio não pode casar com opção nem lançar erro, devendo contar como tentativa inválida (testado na Task 3).
2. **Expressão `regex` malformada ou excessivamente longa (> 200 caracteres) na regra:** a API deve rejeitar na criação/edição com `400`, e o motor deve capturar erros de `RegExp` sem derrubar o processamento (testado nas Tasks 3 e 5).
3. **Ciclo ou referência quebrada em submenu multinível (`proximo_step_id` apontando para si mesmo, para etapa já visitada ou para etapa excluída/inativa):** o motor nunca entra em loop infinito (`MAX_TRIAGE_DEPTH = 10`), executa fallback para `fallback_departamento_id` e registra o motivo em `automation_logs` (testado na Task 3).
4. **Fuso horário inválido ou faixa de horário fechada em `automation_settings`:** `isWithinBusinessHours` faz fallback seguro para `America/Sao_Paulo` e não lança exceção; dentro do cooldown de fora de horário, respeita `parar_fluxo: false` (continua para triagem) vs `parar_fluxo: true` (bloqueia passos 2–4 sem reenviar spam) (testado na Task 3).
5. **Exclusão de conversa com anexos e janela aberta por outro agente:** `DELETE /api/conversations/:id` remove mensagens e histórico em lotes `<= 400`, preserva o contato, ignora caminhos inválidos (*path traversal*) ao limpar arquivos locais e emite `conversation:deleted` para fechar a tela aberta no frontend (testado nas Tasks 2, 5 e 6).

---

## File Structure

| Arquivo | Ação | Responsabilidade única |
|---------|------|------------------------|
| `src/utils/wa-send.js` | Criar | Resolução de JIDs candidatos (`@s.whatsapp.net` → `@lid`), envio com fallback/autoaprendizado de `wa_jid` e envio deduplicado de mensagens de automação |
| `src/routes/messages.js` | Modificar | Reaproveitar `wa-send.js` e pausar bot (`bot_paused: true, triage_state: null`) em respostas manuais humanas |
| `src/db.js` | Modificar | Coleções `automations`, `automation_settings`, `automation_logs`, migração aditiva de permissões, `conversations.removeCascade`, campos `bot_paused`/`triage_state`/`last_out_of_hours_at`/`is_automation` |
| `src/automations/engine.js` | Criar | Motor determinístico de eventos, triagem multinível, horário comercial, validação de regras, gerador padrão de triagem e execução dry-run |
| `src/wa.js` | Modificar | Sinalizar `isNewConversation`, pausar bot em resposta humana via celular (`fromMe: true`) e invocar `automationsEngine` isolado em `handleIncomingMessage` |
| `src/routes/automations.js` | Criar | API REST `/api/automations` (CRUD, reorder, generate-triage, settings, simulate, logs) com RBAC e auditoria |
| `src/routes/conversations.js` | Modificar | Endpoints `POST /:id/department`, `POST /:id/bot`, `DELETE /:id` (cascata + limpeza segura de anexos) e reset de triagem em `/close` |
| `src/server.js` | Modificar | Montar `/api/automations` |
| `public/js/socket.js` | Modificar | Encaminhar eventos `conversation:updated` e `conversation:deleted` |
| `public/js/app.js` | Modificar | Registrar aba `#nav-automacoes` (admin-only), seção `automacoes` e listeners de `conversation:updated` / `conversation:deleted` |
| `public/js/conversations.js` | Modificar | Filtro por departamento, badge de setor/triagem e botão admin de apagar conversa (`excluirIdx`) |
| `public/js/chat.js` | Modificar | Trocar setor manual, pausar/retomar bot, apagar conversa, rótulo `Automação` em mensagens do bot e reação a `conversation:updated`/`conversation:deleted` |
| `public/js/automations.js` | Criar | UI completa de gestão de automações, editor de menus multinível, configuração de expediente, histórico de logs e simulador interativo |
| `public/app.html` & `public/css/style.css` | Modificar | Seção `#secao-automacoes`, modais `#modalAutomacao`/`#modalSimulador`, controles no cabeçalho do chat/caixa e estilos dark JC |

---

### Task 1: Helper compartilhado de envio WhatsApp (`src/utils/wa-send.js`) e pausa humana em `src/routes/messages.js`

**Files:**
- Create: `src/utils/wa-send.js`
- Modify: `src/routes/messages.js`
- Test: `tests/unit/wa-send.test.js`

**Interfaces:**
- Consumes: `src/wa.js` (`isConnected`, `sendMessage`, `sendRaw`), `src/db.js` (`contacts.update`, `messages.create`, `messages.update`, `messages.getByIdWithUser`, `conversations.update`)
- Produces:
  - `getCandidateJids(contato) -> string[]`
  - `sendWithLidFallback({ contato, sendFn, db }) -> Promise<{ ok: boolean, result: any, usedJid: string | null, waMessageId: string | null, error: Error | null }>`
  - `sendAutomationText({ conversationId, contato, text, automationId, db, wa, io }) -> Promise<object>` (persiste mensagem `is_automation: true, automation_id`, envia via WhatsApp com fallback `@lid`, atualiza `wa_message_id`/`status` e emite `message:sent`)

- [ ] **Step 1: Write the failing test in `tests/unit/wa-send.test.js`**

```js
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getCandidateJids, sendWithLidFallback, sendAutomationText } = require('../../src/utils/wa-send');

test('getCandidateJids prioriza wa_jid salvo e gera fallback @s.whatsapp.net -> @lid para contato legado', () => {
  assert.deepEqual(getCandidateJids({ wa_jid: '123@lid', wa_id: '123' }), ['123@lid']);
  assert.deepEqual(getCandidateJids({ wa_id: '5511999990001' }), ['5511999990001@s.whatsapp.net', '5511999990001@lid']);
  assert.deepEqual(getCandidateJids({ wa_id: '999@lid' }), ['999@lid']);
  assert.deepEqual(getCandidateJids(null), []);
});

test('sendWithLidFallback faz retry em @lid após bad-request e persiste wa_jid no contato', async () => {
  const updated = [];
  const calls = [];
  const res = await sendWithLidFallback({
    contato: { id: 'c_1', wa_id: '233959938072653' },
    sendFn: async (jid) => {
      calls.push(jid);
      if (jid.endsWith('@s.whatsapp.net')) throw new Error('bad-request');
      return { key: { id: 'wa_ok_1' } };
    },
    db: { contacts: { async update(id, patch) { updated.push({ id, patch }); } } },
  });
  assert.equal(res.ok, true);
  assert.equal(res.usedJid, '233959938072653@lid');
  assert.equal(res.waMessageId, 'wa_ok_1');
  assert.deepEqual(calls, ['233959938072653@s.whatsapp.net', '233959938072653@lid']);
  assert.deepEqual(updated, [{ id: 'c_1', patch: { wa_jid: '233959938072653@lid' } }]);
});

test('sendAutomationText persiste mensagem is_automation, envia pelo WhatsApp e emite message:sent', async () => {
  const msgs = new Map();
  const roomEmits = [];
  const db = {
    contacts: { async update() {} },
    conversations: { async update() {} },
    messages: {
      async create(d) { const m = { id: 'm_auto_1', ...d }; msgs.set(m.id, m); return m; },
      async update(id, p) { const m = { ...msgs.get(id), ...p }; msgs.set(id, m); return m; },
      async getByIdWithUser(id) { return { ...msgs.get(id), usuario_nome: null }; },
    },
  };
  const wa = {
    isConnected: () => true,
    sendMessage: async (jid, text) => ({ key: { id: `wa_${jid}_${text.length}` } }),
  };
  const io = { to: (room) => ({ emit: (ev, payload) => roomEmits.push({ room, ev, payload }) }) };

  const saved = await sendAutomationText({
    conversationId: 'conv_1',
    contato: { id: 'c_1', wa_jid: '5511999990001@s.whatsapp.net' },
    text: 'Olá! Escolha 1 ou 2',
    automationId: 'auto_1',
    db,
    wa,
    io,
  });

  assert.equal(saved.is_automation, true);
  assert.equal(saved.automation_id, 'auto_1');
  assert.equal(saved.status, 'entregue');
  assert.equal(roomEmits.length, 1);
  assert.equal(roomEmits[0].room, 'conv_1');
  assert.equal(roomEmits[0].ev, 'message:sent');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/wa-send.test.js`  
Expected: FAIL (`Cannot find module '../../src/utils/wa-send'`).

- [ ] **Step 3: Implement `src/utils/wa-send.js` and refactor `src/routes/messages.js`**

- Criar `src/utils/wa-send.js` exportando `getCandidateJids`, `sendWithLidFallback` e `sendAutomationText`.
- Em `src/routes/messages.js`, substituir a lógica duplicada de fallback `@lid` por `sendWithLidFallback`, e ao enviar mensagem manual humana (`POST /api/messages`), atualizar a conversa com `{ ultimo_atendimento_em: Date.now(), bot_paused: true, triage_state: null }` para pausar automações imediatamente após intervenção humana.

- [ ] **Step 4: Run tests to verify PASS**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/wa-send.test.js tests/unit/chat-media-avatar.test.js tests/unit/routes-messaging-backup.test.js`  
Expected: PASS (0 falhas).

- [ ] **Step 5: Commit**

Run: `& "C:\Program Files\Git\cmd\git.exe" add src/utils/wa-send.js src/routes/messages.js tests/unit/wa-send.test.js; & "C:\Program Files\Git\cmd\git.exe" commit -m "refactor: extract shared wa-send helper and pause bot on human replies"`

---

### Task 2: Camada de dados Firestore para Automações, Horários, Logs, Permissões e Exclusão em Cascata (`src/db.js`)

**Files:**
- Modify: `src/db.js`
- Test: `tests/unit/db-automations.test.js`

**Interfaces:**
- Consumes: `src/db.js` (`col`, `docToObject`, `toIdOrNull`, `MAX_BATCH_OPS`, `clearCache`, `setDepsForTest`)
- Produces:
  - `COLLECTIONS` incluindo `'automations'`, `'automation_settings'`, `'automation_logs'`
  - Permissões `'automations.view'`, `'automations.manage'`, `'conversations.delete'` (seed + migração aditiva idempotente em `init()`)
  - `db.conversations.removeCascade(id) -> Promise<{ deleted: boolean, contact_id: string | null, deleted_messages: number, media_paths: string[] } | null>`
  - `db.conversations.assignTransactional` limpando `triage_state: null` e gravando `bot_paused: true` na transação
  - `db.conversations.addHistory({ conversation_id, user_id, action, criado_em }) -> Promise<object>`
  - `db.automations`: `{ list(), getById(id), create(data), update(id, fields), remove(id), reorder(ids) }`
  - `db.automationSettings`: `{ get(), save(data), getDefaultSettings() }`
  - `db.automationLogs`: `{ create(entry), list({ limit, automationId, evento }) }`

- [ ] **Step 1: Write the failing test in `tests/unit/db-automations.test.js`**

Testar (usando o mesmo mock em memória de Firestore de `tests/unit/db-layer.test.js`):
1. `COLLECTIONS` contém `'automations'`, `'automation_settings'`, `'automation_logs'`.
2. `db.init()` em banco já populado (com `roles/admin` legado de 24 permissões) adiciona idempotentemente `'automations.view'`, `'automations.manage'` e `'conversations.delete'` sem duplicar ou apagar permissões existentes.
3. `db.automations` executa `create`, `list` (ordenado por `prioridade ASC`), `update`, `reorder(ids)` (gravando prioridades `10, 20, 30...`) e `remove`.
4. `db.automationSettings.get()` retorna defaults (`habilitado: true`, `fuso_horario: 'America/Sao_Paulo'`, `cooldown_fora_horario_min: 60`, `horario_atendimento.habilitado: false`) e `save()` persiste no doc `global`.
5. `db.automationLogs.create()` e `list()` respeitam limite e filtro em memória sem índice composto.
6. `db.conversations.assignTransactional()` grava `bot_paused: true` e `triage_state: null` atomicamente.
7. `db.conversations.removeCascade(convId)` apaga conversa + todas as mensagens + todo `conversation_assignment_history` em lotes `<= 400`, retorna `media_paths` e preserva o documento do contato em `contacts`.

- [ ] **Step 2: Run test to verify it fails**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/db-automations.test.js`  
Expected: FAIL (`db.automations` e `db.conversations.removeCascade` indefinidos).

- [ ] **Step 3: Implement additions in `src/db.js`**

- Atualizar `COLLECTIONS`, `defaultPermissions`, `defaultRoles` e adicionar `ensureNewPermissionsUpserted()` em `seedRolesAndPermissions` (upsert apenas de permissões faltantes em `permissions` e em `roles/admin`, limpando cache ao atualizar).
- Adicionar `bot_paused`, `triage_state`, `last_out_of_hours_at` em `conversations` (`create`, `update`, `formatConversationWithRelations`, `getByIdWithRelations`, `assignTransactional`) e `is_automation`, `automation_id` em `messages` (`create`, `update`, `formatMessage`).
- Implementar `conversations.removeCascade(id)`, `conversations.addHistory(...)`, `automations`, `automationSettings` e `automationLogs` e exportá-los em `module.exports`.
- Revisar `tests/unit/db-layer.test.js` para garantir que a contagem de `defaultPermissions` / `COLLECTIONS` continue alinhada (atualizar expectativa de 24 → 27 permissões se houver asserção fixa).

- [ ] **Step 4: Run tests to verify PASS**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/db-automations.test.js tests/unit/db-layer.test.js`  
Expected: PASS (0 falhas).

- [ ] **Step 5: Commit**

Run: `& "C:\Program Files\Git\cmd\git.exe" add src/db.js tests/unit/db-automations.test.js tests/unit/db-layer.test.js; & "C:\Program Files\Git\cmd\git.exe" commit -m "feat: add Firestore layer for automations, settings, logs, and cascade conversation delete"`

---

### Task 3: Motor de Automações por Eventos e Triagem Multinível (`src/automations/engine.js`)

**Files:**
- Create: `src/automations/engine.js`
- Test: `tests/unit/automations-engine.test.js`

**Interfaces:**
- Consumes: `src/utils/wa-send.js` (`sendAutomationText`), `src/db.js` (`automations`, `automationSettings`, `automationLogs`, `departments`, `conversations`, `contacts`)
- Produces:
  - `VALID_EVENTS = ['first_message', 'triage_step', 'triage_reply', 'message_received', 'out_of_hours']`
  - `VALID_MATCH_TYPES = ['any', 'equals', 'contains', 'starts_with', 'menu_option', 'regex']`
  - `VALID_ACTION_TYPES = ['send_message', 'route_department', 'start_triage_menu', 'set_status', 'append_contact_note']`
  - `MAX_TRIAGE_DEPTH = 10`
  - `normalizeText(str) -> string`
  - `extractMenuChoice(text) -> string`
  - `isWithinBusinessHours(settings, nowMs) -> boolean`
  - `formatBusinessHoursSummary(settings) -> string`
  - `interpolateVariables(template, ctx) -> string`
  - `validateAutomationPayload(payload) -> { ok: boolean, errors: string[], normalized: object | null }`
  - `buildDefaultTriageRules(departments) -> object[]`
  - `processIncomingEvent({ isNewConversation, conversation, contact, message, now }, deps) -> Promise<EngineResult>` (suporta `deps.dryRun = true` sem tocar Firestore/WhatsApp)

- [ ] **Step 1: Write the failing tests in `tests/unit/automations-engine.test.js`**

Cobrir obrigatoriamente todos os fluxos da spec e todos os itens de **Review Focus**:
1. **Fluxo multinível completo:** `first_message` abre `menu_principal` → cliente digita `"1"` abre `sub_suporte` (empilhando `step_history: ['menu_principal']`) → cliente digita `"0"` (ou `"voltar"`) retorna ao `menu_principal` → cliente digita `"1"` novamente → cliente digita `"2"` encaminha para `dept_impressoras`, limpa `triage_state`, envia confirmação com `{{departamento}}` e grava anotação no contato.
2. **Proteção contra ciclo e `proximo_step_id` quebrado (Review Focus #3):** submenu apontando para etapa inexistente ou já presente em `step_history` (ou profundidade `>= 10`) nunca entra em loop — encaminha para `fallback_departamento_id` e registra erro/aviso no log.
3. **Escape inteligente durante triagem ativa:** cliente no menu digita `"quero meu boleto"` → regra `message_received` (`contains: ['boleto', 'pix']`) encaminha para Financeiro e limpa `triage_state` sem contar como opção inválida; regra escape só com `send_message` mantém `triage_state` sem incrementar `attempts`.
4. **Opção inválida + fallback após `max_tentativas` e mensagem não-textual vazia (Review Focus #1):** cliente envia áudio/figurinha (`content: ''`) na primeira mensagem (`first_message` `any` dispara normalmente); durante triagem ativa, texto vazio ou opção desconhecida incrementa `attempts` e ao atingir `max_tentativas` encaminha para `fallback_departamento_id`.
5. **Fora do horário + cooldown + fuso inválido (Review Focus #4):**
   - Com `parar_fluxo: false` (padrão escolhido pelo usuário): 1ª mensagem fora do expediente envia aviso fora do horário **e** dispara triagem (`first_message`); 2ª mensagem dentro de 60 min pula o reenvio do aviso fora do horário (cooldown) e processa normalmente a resposta do menu!
   - Com `parar_fluxo: true`: 1ª mensagem envia aviso e bloqueia triagem; 2ª mensagem dentro do cooldown pula o aviso **mas continua bloqueando passos 2–4**.
   - Fuso horário inválido faz fallback seguro para `America/Sao_Paulo` sem lançar erro.
6. **Elegibilidade e proteção anti-loop (Review Focus #5):** ignora quando `settings.habilitado === false`, `conversation.bot_paused === true`, `conversation.assigned_user_id != null`, `conversation.status === 'em_atendimento'` ou `message.direction === 'outgoing'`.
7. **Validação de regex insegura/inválida (Review Focus #2):** `validateAutomationPayload` rejeita `regex` com sintaxe inválida ou > 200 caracteres; `matchesCondition` nunca lança exceção em regex inválida.
8. **Variáveis e `buildDefaultTriageRules`:** interpola `{{nome}}` (com fallback `'cliente'` quando sem nome), `{{numero}}`, `{{departamento}}`, `{{horario_atendimento}}`; `buildDefaultTriageRules` gera `Menu Principal` + `Aviso Fora do Horário` (`parar_fluxo: false`).
9. **Modo simulação (`dryRun: true`):** retorna `matchedRules`, `outboundMessages`, `resultingConversation`, `addedNotes` sem chamar nenhuma escrita real.

- [ ] **Step 2: Run test to verify it fails**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/automations-engine.test.js`  
Expected: FAIL (`Cannot find module '../../src/automations/engine'`).

- [ ] **Step 3: Implement `src/automations/engine.js`**

Implementar o motor seguindo rigorosamente a ordem determinística da Seção 6.2 da spec, com adaptadores limpos para `dryRun` e produção, validação completa em `validateAutomationPayload` e gerador `buildDefaultTriageRules`.

- [ ] **Step 4: Run test to verify PASS**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/automations-engine.test.js`  
Expected: PASS (0 falhas).

- [ ] **Step 5: Commit**

Run: `& "C:\Program Files\Git\cmd\git.exe" add src/automations/engine.js tests/unit/automations-engine.test.js; & "C:\Program Files\Git\cmd\git.exe" commit -m "feat: implement event-driven automation engine with multilevel triage and dry-run simulator"`

---

### Task 4: Integração do Motor de Automações e Intervenção Humana no `src/wa.js`

**Files:**
- Modify: `src/wa.js`
- Test: `tests/unit/wa-automations-hook.test.js`

**Interfaces:**
- Consumes: `src/automations/engine.js` (`processIncomingEvent`), `src/db.js` (`conversations.update`)
- Produces: `src/wa.js` `handleIncomingMessage` chamando `automationsEngine.processIncomingEvent` com `{ isNewConversation, conversation, contact, message, now }` para `!isFromMe`, e pausando bot (`bot_paused: true, triage_state: null`) + emitindo `conversation:updated` para `isFromMe: true` (resposta humana pelo celular). Suporta `wa.setTestOverrides({ automationEngine })` para injeção em testes.

- [ ] **Step 1: Write the failing test in `tests/unit/wa-automations-hook.test.js`**

Testar:
1. Mensagem recebida (`fromMe: false`) em conversa recém-criada invoca `automationEngine.processIncomingEvent` com `isNewConversation: true`.
2. Segunda mensagem recebida na mesma conversa aberta invoca `processIncomingEvent` com `isNewConversation: false`.
3. Falha lançada por `processIncomingEvent` é capturada sem impedir o salvamento da mensagem nem a emissão de `message:new`.
4. Mensagem enviada pelo celular conectado (`fromMe: true`, não deduplicada) **NÃO** invoca `processIncomingEvent`, atualiza a conversa com `bot_paused: true, triage_state: null` e emite `conversation:updated`.

- [ ] **Step 2: Run test to verify it fails**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/wa-automations-hook.test.js`  
Expected: FAIL (`processIncomingEvent` não chamado e `bot_paused` não atualizado).

- [ ] **Step 3: Wire `src/automations/engine.js` into `src/wa.js`**

- Em `handleIncomingMessage(m)`:
  - Registrar `const isNewConversation = !conversation;` antes da criação.
  - Quando `isFromMe === true` e a conversa estava com `!conversation.bot_paused || conversation.triage_state`: atualizar `db.conversations.update(conversation.id, { bot_paused: true, triage_state: null })` e emitir `conversation:updated`.
  - Quando `!isFromMe`: chamar `(testOverrides?.automationEngine || defaultAutomationEngine).processIncomingEvent({ isNewConversation, conversation, contact, message: savedMsg, now }, { db, wa: module.exports, io: ioRef.io })` dentro de `try/catch` (apenas quando `db.automations` existir, preservando mocks enxutos de testes antigos!).

- [ ] **Step 4: Run tests to verify PASS**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/wa-automations-hook.test.js tests/unit/chat-media-avatar.test.js tests/unit/incoming-media-and-profile.test.js tests/unit/routes-messaging-backup.test.js`  
Expected: PASS (0 falhas).

- [ ] **Step 5: Commit**

Run: `& "C:\Program Files\Git\cmd\git.exe" add src/wa.js tests/unit/wa-automations-hook.test.js; & "C:\Program Files\Git\cmd\git.exe" commit -m "feat: connect automation engine and phone human-takeover pause in wa.js"`

---

### Task 5: Rotas REST de Automações, Transferência de Setor, Pausa do Bot e Exclusão de Conversa

**Files:**
- Create: `src/routes/automations.js`
- Modify: `src/routes/conversations.js`, `src/server.js`
- Test: `tests/unit/routes-automations.test.js`

**Interfaces:**
- Consumes: `src/automations/engine.js` (`validateAutomationPayload`, `buildDefaultTriageRules`, `processIncomingEvent`), `src/db.js` (`automations`, `automationSettings`, `automationLogs`, `conversations.removeCascade`, `conversations.addHistory`, `departments`), `src/middleware/auth.js`, `src/middleware/upload.js` (`UPLOAD_DIR`)
- Produces:
  - `/api/automations`: `GET /`, `POST /`, `PUT /:id`, `DELETE /:id`, `POST /reorder`, `POST /generate-triage`, `GET /settings`, `PUT /settings`, `POST /simulate`, `GET /logs`
  - `/api/conversations`: `POST /:id/department`, `POST /:id/bot`, `DELETE /:id` + limpeza de `triage_state`/`bot_paused` em `POST /:id/close`

- [ ] **Step 1: Write the failing test in `tests/unit/routes-automations.test.js`**

Testar:
1. **RBAC em `/api/automations`:** `atendente` e `supervisor` sem `automations.manage` recebem `403`; `admin` executa CRUD completo (`POST`, `GET`, `PUT`, `DELETE`, `POST /reorder`), rejeitando regex inválida com `400`.
2. **`POST /api/automations/generate-triage`:** cria regras padrão a partir dos departamentos existentes (`Menu Principal` + `Aviso Fora do Horário` com `parar_fluxo: false`).
3. **`GET`/`PUT /api/automations/settings` e `GET /api/automations/logs`:** lê e atualiza expediente/cooldown e lista histórico.
4. **`POST /api/automations/simulate`:** executa 2 turnos em memória (primeira mensagem → escolha de submenu/setor) retornando respostas e `resultingConversation` sem gravar no Firestore nem acionar WhatsApp.
5. **`POST /api/conversations/:id/department`:** valida departamento existente, move `departamento_id`, limpa `assigned_user_id: null`, redefine `status: 'pendente'`, `triage_state: null`, `bot_paused: true`, preserva `contact.departamento_id`, grava histórico + auditoria e emite `conversation:updated`.
6. **`POST /api/conversations/:id/bot`:** permite pausar/retomar para `atendente`/`supervisor`/`admin` com `conversations.transfer` + `podeGerirAtribuicao`; retorna `400 conversa_atribuida` ao tentar `paused: false` em conversa atribuída/`em_atendimento`.
7. **`DELETE /api/conversations/:id` (Review Focus #5):** retorna `403` para `atendente` sem `conversations.delete`; `admin` apaga em cascata (chamando `removeCascade`), remove arquivo de anexo legítimo em `UPLOAD_DIR` ignorando `../` (*path traversal*), preserva o contato, grava auditoria `DELETE_CONVERSATION` e emite `conversation:deleted` global e na sala.

- [ ] **Step 2: Run test to verify it fails**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/routes-automations.test.js`  
Expected: FAIL (`Cannot find module '../../src/routes/automations'`).

- [ ] **Step 3: Implement `src/routes/automations.js`, update `src/routes/conversations.js` and mount in `src/server.js`**

- Criar `src/routes/automations.js` com todas as 10 rotas e registros em `audit_logs` (`CREATE_AUTOMATION`, `UPDATE_AUTOMATION`, `DELETE_AUTOMATION`, `UPDATE_AUTOMATION_SETTINGS`, `GENERATE_TRIAGE`).
- Atualizar `src/routes/conversations.js` com `POST /:id/department`, `POST /:id/bot`, `DELETE /:id` (com helper seguro de remoção de arquivos em `UPLOAD_DIR` + `setUploadDirForTest` para testes isolados) e limpeza de `triage_state: null, bot_paused: false` em `POST /:id/close`.
- Montar `app.use('/api/automations', require('./routes/automations'))` em `src/server.js`.

- [ ] **Step 4: Run tests to verify PASS**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/routes-automations.test.js tests/unit/routes-messaging-backup.test.js`  
Expected: PASS (0 falhas).

- [ ] **Step 5: Commit**

Run: `& "C:\Program Files\Git\cmd\git.exe" add src/routes/automations.js src/routes/conversations.js src/server.js tests/unit/routes-automations.test.js; & "C:\Program Files\Git\cmd\git.exe" commit -m "feat: add REST endpoints for automations, manual department transfer, bot toggle, and conversation delete"`

---

### Task 6: UI da Caixa Compartilhada e do Chat (Filtro por Setor, Trocar Setor, Pausar/Retomar Bot, Badge Automação e Apagar Conversa)

**Files:**
- Modify: `public/js/socket.js`, `public/js/app.js`, `public/js/conversations.js`, `public/js/chat.js`, `public/app.html`, `public/css/style.css`
- Test: `tests/unit/automations-ui.test.js`, `tests/unit/frontend-safety.test.js`

**Interfaces:**
- Consumes: `POST /api/conversations/:id/department`, `POST /api/conversations/:id/bot`, `DELETE /api/conversations/:id`, eventos Socket.IO `conversation:updated` e `conversation:deleted`
- Produces:
  - `conversations.excluirIdx(idx)` + filtro `#filtroDepartamento` + badge de departamento/triagem
  - `chat.trocarDepartamento(deptId)`, `chat.toggleBot()`, `chat.excluir()`, `chat.handleConversaAtualizada(p)`, `chat.handleConversaExcluida(p)`
  - Rótulo `Automação` em bolhas com `m.is_automation === true`

- [ ] **Step 1: Write the failing UI tests in `tests/unit/automations-ui.test.js`**

Testar no sandbox DOM (mesmo padrão de `chat-ui-features.test.js`):
1. `conversations.js` renderiza badge do departamento, filtra por `filtroDepartamento`, exibe botão `conversations.excluirIdx(0)` apenas para admin (`cargo_nivel >= 3`), chama `DELETE /api/conversations/<encoded>` após `confirm()` e nunca interpola `.id` em `onclick`.
2. `chat.js` renderiza bolha com `is_automation: true` mostrando rótulo `Automação`, chama `POST /api/conversations/<encoded>/department`, chama `POST /api/conversations/<encoded>/bot`, chama `DELETE /api/conversations/<encoded>` em `chat.excluir()`, e ao receber `conversation:deleted` para a conversa aberta volta para `caixa`.

- [ ] **Step 2: Run test to verify it fails**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/automations-ui.test.js`  
Expected: FAIL (`conversations.excluirIdx` / `chat.excluir` / `chat.toggleBot` indefinidos).

- [ ] **Step 3: Implement updates in `socket.js`, `app.js`, `conversations.js`, `chat.js`, `app.html`, `style.css`**

- Em `public/js/socket.js`: adicionar `'conversation:updated'` e `'conversation:deleted'`.
- Em `public/js/app.js`: ouvir `conversation:updated` e `conversation:deleted` atualizando `conversations` e `chat`; incluir `'nav-automacoes'` em `adminOnly` e `automacoes: 'Automações'` nos títulos/carregamento.
- Em `public/js/conversations.js`: carregar opções de `#filtroDepartamento` (visível para admin/supervisor), enviar `departamento` na query de `/api/conversations`, renderizar badge do departamento + indicador `Triagem` quando `c.triage_state?.active` e botão de lixeira (`conversations.excluirIdx(idx)` com `event.stopPropagation()`) apenas para `cargo_nivel >= 3`.
- Em `public/js/chat.js` e `public/app.html`: adicionar seletor/controle de departamento no cabeçalho do chat (ou painel lateral), botão **Pausar/Retomar Bot** (`#btnToggleBot`), botão **Apagar conversa** (`#btnExcluirConv`, visível para admin), rótulo `Automação` + badge sutil em `m.is_automation`, e redirecionamento seguro de volta à `caixa` quando a conversa atual for excluída ou transferida fora do escopo do atendente.

- [ ] **Step 4: Run tests to verify PASS**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/automations-ui.test.js tests/unit/chat-ui-features.test.js tests/unit/frontend-safety.test.js`  
Expected: PASS (0 falhas).

- [ ] **Step 5: Commit**

Run: `& "C:\Program Files\Git\cmd\git.exe" add public/js/socket.js public/js/app.js public/js/conversations.js public/js/chat.js public/app.html public/css/style.css tests/unit/automations-ui.test.js; & "C:\Program Files\Git\cmd\git.exe" commit -m "feat: add department filter, manual transfer, bot toggle, automation badge, and delete conversation UI"`

---

### Task 7: Painel Admin de Automações Multinível, Horário de Atendimento, Logs e Simulador (`public/js/automations.js`) + Verificação Final

**Files:**
- Create: `public/js/automations.js`
- Modify: `public/app.html`, `public/css/style.css`, `tests/unit/automations-ui.test.js`, `tests/unit/frontend-safety.test.js`
- Test: `tests/unit/automations-ui.test.js`

**Interfaces:**
- Consumes: todas as rotas `/api/automations/*` e `GET /api/departments`
- Produces: `window.automacoes` (`carregar`, `mostrarAba`, `abrirModal`, `editarIdx`, `toggleAtivoIdx`, `moverIdx`, `excluirIdx`, `salvar`, `gerarTriagemPadrao`, `salvarConfiguracoes`, `abrirSimulador`, `enviarSimulacao`, `reiniciarSimulacao`)

- [ ] **Step 1: Add failing tests for `automations.js` in `tests/unit/automations-ui.test.js` and `frontend-safety.test.js`**

Testar:
1. `frontend-safety.test.js` inclui `'automations.js'` na verificação de segurança CRUD (sem interpolar `.id` em `onclick`, uso obrigatório de `encodeURIComponent`).
2. `automations.js` carrega lista de regras + departamentos, renderiza handlers por índice (`automacoes.editarIdx(0)`, `automacoes.excluirIdx(0)`, `automacoes.toggleAtivoIdx(0)`), monta payload multinível (`evento: 'first_message'` com opção `acao_opcao: 'next_step'` + `proximo_step_id: 'sub_suporte'`), salva via `POST /api/automations`, aciona `POST /api/automations/generate-triage` e envia turnos no simulador (`POST /api/automations/simulate`) atualizando o estado exibido.

- [ ] **Step 2: Run test to verify it fails**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; node --test tests/unit/automations-ui.test.js tests/unit/frontend-safety.test.js`  
Expected: FAIL (`ENOENT: public/js/automations.js`).

- [ ] **Step 3: Implement `public/js/automations.js`, `#secao-automacoes`, `#modalAutomacao`, `#modalSimulador` in `public/app.html` and styles in `public/css/style.css`**

- Em `public/app.html`: adicionar botão `#nav-automacoes` no menu *Gestão*, seção `#secao-automacoes` com 3 abas (`Regras & Menus`, `Horário de Atendimento`, `Histórico`), modal `#modalAutomacao` (com suporte aos 5 eventos incluindo `Sub-etapa de menu (multinível)`, editor dinâmico de opções de menu escolhendo **Encaminhar para departamento** ou **Abrir sub-menu**, pílulas de variáveis `{{nome}}`/`{{departamento}}`/`{{horario_atendimento}}`), modal `#modalSimulador` (mini-chat dark + toggle Horário Comercial / Fora do Horário + diagnóstico de departamento/etapa/regras) e tag `<script src="/js/automations.js"></script>`.
- Em `public/js/automations.js`: implementar todos os métodos de `window.automacoes` usando exclusivamente handlers por índice e `encodeURIComponent`.
- Em `public/css/style.css`: adicionar estilos dark JC para cards de automação, pills de variáveis, grade de horários e simulador (usando `:not(.hidden)` em qualquer classe com `display: flex/grid`).

- [ ] **Step 4: Run full verification suite (`npm run check` + `npm test`)**

Run: `$env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"; npm.cmd run check; if ($LASTEXITCODE -eq 0) { npm.cmd test }`  
Expected: `check` 0 erros e **100% dos testes unitários passando** (0 falhas).

- [ ] **Step 5: Restart live server and verify clean boot**

- Reiniciar `node src/server.js` em background e conferir no log startup limpo em `http://localhost:3000` com `WhatsApp conectado` e sem erros de boot.

- [ ] **Step 6: Commit**

Run: `& "C:\Program Files\Git\cmd\git.exe" add public/js/automations.js public/app.html public/css/style.css tests/unit/automations-ui.test.js tests/unit/frontend-safety.test.js; & "C:\Program Files\Git\cmd\git.exe" commit -m "feat: add dark admin UI for multilevel automations, business hours, logs, and simulator"`
