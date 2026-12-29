# Design — Automações Configuráveis por Eventos e Triagem Multinível para Departamentos

**Data:** 2026-12-25  
**Projeto:** Central de Atendimentos JC (`wpp-helpdesk`) — `C:\Users\Sraudi\Desktop\WPPweb`  
**Status:** Aprovado pelo usuário (revisado via Builder Check)

---

## 1. Intenção e motivação

Permitir que o administrador configure **automações orientadas a eventos** disparadas quando clientes interagem pelo WhatsApp, com foco principal em realizar **triagem automática (inclusive em múltiplos níveis/submenus)** e **encaminhar a conversa para o departamento (setor) correto** sem intervenção manual prévia.

Hoje toda conversa recebida em `src/wa.js` cai no departamento padrão (`atendimento`) ou no último departamento do contato, exigindo triagem manual na caixa compartilhada. Com o motor de automações, o cliente recebe boas-vindas e navega pelos menus/submenus configurados (ou é encaminhado diretamente por palavra-chave), inclusive fora do horário comercial (recebendo aviso de expediente e já escolhendo o setor para a fila amanhecer organizada), e a conversa aparece imediatamente na fila do departamento certo — respeitando as regras de visibilidade por setor já implementadas em `src/routes/conversations.js` e `src/sockets/index.js`.

---

## 2. Objetivos, não-objetivos e anti-objetivos

### Objetivos
- Criar um **motor determinístico de automações por eventos** (`src/automations/engine.js`) conectado ao recebimento de mensagens em `src/wa.js`, compartilhado entre produção e modo de simulação (*dry-run*).
- Suportar **regras configuráveis pelo admin** com prioridade, ativação/desativação, gatilhos de evento, condições e ações encadeadas:
  - **Eventos:** `first_message`, `message_received`, `triage_reply`, `triage_step` (sub-etapa de menu multinível) e `out_of_hours`.
  - **Condições:** correspondência de texto (`any`, `equals`, `contains`, `starts_with`, `menu_option`, `regex`), filtro opcional por departamento atual e restrição padrão a conversas sem atendente humano.
  - **Ações:** enviar mensagem com variáveis dinâmicas (`send_message`), iniciar/avançar menu de triagem com opções de departamento ou submenu (`start_triage_menu`), encaminhar para departamento (`route_department`), alterar status da conversa (`set_status`) e registrar anotação no contato (`append_contact_note`).
- Suportar **triagem multinível (submenus encadeados)** com proteção contra ciclos/referências quebradas e navegação de retorno (`"0"` / `"voltar"` para voltar ao menu anterior).
- Configurar **horário de atendimento** por dia da semana e fuso horário, com cooldown contra repetição excessiva do aviso fora de horário e comportamento padrão **"avisar e já fazer a triagem"** (`parar_fluxo: false` na regra `out_of_hours` gerada, alternável pelo admin para `parar_fluxo: true` caso queira segurar a triagem enquanto fechado).
- Disponibilizar um **gerador rápido (1 clique)** que monta um fluxo inicial pronto (`Menu de Boas-vindas` + `Aviso Fora do Horário`) a partir dos departamentos já cadastrados.
- Disponibilizar um **simulador de triagem integrado** na aba **Automações** para testar fluxos completos (inclusive submenus e fora de horário) sem enviar ao WhatsApp nem gravar no Firestore.
- Adicionar **transferência manual de departamento** no chat, **filtro por departamento** na Caixa Compartilhada, controle para **pausar/retomar automações** por conversa e **botão para apagar conversa** (removendo a conversa, suas mensagens e histórico de atribuição, preservando o contato).
- Persistir tudo no **Cloud Firestore** sem índices compostos, integrado ao backup/restore (`db.backup`) e protegido por RBAC e auditoria (`audit_logs`).

### Não-objetivos
- Construtor visual drag-and-drop por nós/canvas (estilo Typebot/Manychat).
- Integração com LLMs/IA externa ou webhooks HTTP para serviços de terceiros nesta etapa.
- Uso de botões interativos nativos do WhatsApp (instáveis em contas comuns via Baileys; menus de texto numerados + palavras-chave funcionam em 100% dos dispositivos).
- Disparos ativos em massa (campanhas/marketing) ou agendamentos proativos sem interação do cliente.

### Anti-objetivos (falha grave mesmo que tecnicamente funcione)
- **Bot atropelar atendente humano:** disparar automações em conversas já assumidas por humano (`assigned_user_id != null` ou `status === 'em_atendimento'`) ou após resposta manual humana no chat/celular.
- **Loop infinito de mensagens ou submenus:** mensagem enviada pela automação voltar via `messages.upsert` (`fromMe: true`) e acionar novas regras, ou submenu circular travar a triagem.
- **Spam de fora de horário / opção inválida:** repetir aviso fora do horário dentro da janela de cooldown ou deixar o cliente preso em opção inválida sem fallback.
- **Conversa "sumir" após transferência manual de setor:** mudar `departamento_id` deixando o antigo `assigned_user_id` e impedindo que a equipe do setor de destino veja a conversa.
- **Erro de índice composto no Firestore:** toda consulta nova usa no máximo 1 `where` simples OU 1 `orderBy` simples (ordenando/filtrando em memória).
- **Regressão de segurança ou testes:** expor gestão de automações a não-admins ou quebrar os 100 testes unitários existentes.

---

## 3. Restrições

- **Stack local Windows (LAN):** Node.js CommonJS, Express 4, Socket.IO 4, Baileys 6.7 (`@lid` + `@s.whatsapp.net`), Cloud Firestore (`firebase-admin`), SPA dark vanilla JS (`public/app.html`, `public/css/style.css`, `public/js/*.js`).
- **Identidade visual:** manter integralmente o tema dark tech JC Informática (`#0b0d11`, `#111318`, `#7138C8`, `#2563EB`, `#F5F5F7`).
- **IDs string do Firestore:** nunca usar `parseInt`/`Number` em IDs nem interpolar IDs em atributos `onclick` (usar handlers por índice + `encodeURIComponent`).
- **Envio WhatsApp compartilhado:** extrair o envio com fallback `@s.whatsapp.net` → `@lid` + persistência de `wa_jid` de `src/routes/messages.js` para um helper compartilhado (`src/utils/wa-send.js`), usado tanto por `routes/messages.js` quanto pelo motor de automações.
- **Resiliência de backup:** incluir `automations`, `automation_settings` e `automation_logs` em `COLLECTIONS` (`src/db.js`), preservando compatibilidade com backups antigos que omitam essas coleções (já suportado por `restoreSnapshot`).

---

## 4. Abordagens consideradas

### Abordagem A (Escolhida) — Motor de Regras por Eventos + Triagem Multinível por Etapas
- **Como funciona:** Coleção `automations` com regras ordenadas por prioridade (`prioridade ASC`), cobrindo eventos (`first_message`, `message_received`, `triage_reply`, `triage_step`, `out_of_hours`), condições de texto/menu e ações encadeadas (mensagem, menu de triagem com opções de setor ou submenu, encaminhamento, status e anotação). Inclui gerador automático de fluxo inicial, configuração de horário comercial e simulador dry-run.
- **Trade-offs:** Cobre tanto triagem multinível quanto regras livres por palavra-chave e fora de horário, encaixando no padrão CRUD/Firestore da aplicação sem bibliotecas pesadas. Menos visual que um canvas drag-and-drop para árvores gigantes com dezenas de ramos.

### Abordagem B (Descartada) — Menu Fixo de Triagem (URA Simples)
- **Por que foi descartada:** Engessada em um único menu estático, impedindo automações livres baseadas em eventos e palavras-chave.

### Abordagem C (Descartada) — Construtor Visual de Fluxos por Nós (Canvas Drag-and-Drop)
- **Por que foi descartada:** Complexidade muito alta na SPA vanilla JS atual sem framework de UI, atrasando a entrega de triagem funcional.

**Decisões explícitas do usuário:**
1. **Abordagem A** (motor por eventos + triagem).
2. **Triagem multinível (submenus)** incluída já na v1.
3. **Fora do horário padrão:** avisar o cliente e já permitir a triagem (`parar_fluxo: false` por padrão no modelo gerado, configurável pelo admin por regra).

---

## 5. Modelo de dados (Cloud Firestore)

Todas as consultas seguem a regra de **no máximo 1 `where` ou 1 `orderBy` simples**, com filtros compostos e ordenação em memória.

### 5.1. Nova coleção `automations`
Cada documento representa uma regra ou uma sub-etapa de triagem configurada pelo admin:

```json
{
  "id": "auto_menu_principal",
  "nome": "Triagem Inicial — Menu Principal",
  "descricao": "Boas-vindas com escolha de setor ou submenu de suporte",
  "ativo": true,
  "prioridade": 10,
  "evento": "first_message",
  "condicoes": {
    "match_type": "any",
    "valores": [],
    "departamento_id": null,
    "apenas_sem_atendente": true,
    "apenas_horario_comercial": false,
    "triage_step_id": null
  },
  "acoes": [
    {
      "tipo": "start_triage_menu",
      "step_id": "menu_principal",
      "mensagem": "Olá {{nome}}! Bem-vindo à Central de Atendimentos JC.\nEscolha uma opção:\n1 - Suporte Técnico\n2 - Comercial\n3 - Financeiro",
      "mensagem_invalida": "Opção não reconhecida. Digite apenas o número da opção desejada.",
      "max_tentativas": 3,
      "fallback_departamento_id": "atendimento",
      "fallback_mensagem": "Vou te encaminhar para nossa equipe de Atendimento Geral. Aguarde um instante!",
      "opcoes": [
        {
          "chave": "1",
          "apelidos": ["suporte", "tecnico", "manutencao"],
          "rotulo": "Suporte Técnico",
          "acao_opcao": "next_step",
          "proximo_step_id": "sub_suporte",
          "departamento_id": null,
          "mensagem_confirmacao": "",
          "anotacao": "Triagem: Suporte Técnico"
        },
        {
          "chave": "2",
          "apelidos": ["comercial", "vendas", "orcamento"],
          "rotulo": "Comercial",
          "acao_opcao": "route_department",
          "proximo_step_id": null,
          "departamento_id": "dept_comercial",
          "mensagem_confirmacao": "Perfeito! Encaminhando você para o setor {{departamento}}.",
          "anotacao": "Triagem: Comercial"
        }
      ]
    }
  ],
  "parar_fluxo": true,
  "criado_em": 1766700000000,
  "atualizado_em": 1766700000000
}
```

Exemplo de **sub-etapa multinível** (`evento: "triage_step"`):
```json
{
  "id": "auto_sub_suporte",
  "nome": "Submenu — Suporte Técnico",
  "descricao": "Detalha o tipo de atendimento técnico antes de encaminhar",
  "ativo": true,
  "prioridade": 20,
  "evento": "triage_step",
  "condicoes": { "match_type": "any", "valores": [] },
  "acoes": [
    {
      "tipo": "start_triage_menu",
      "step_id": "sub_suporte",
      "mensagem": "Sobre qual equipamento é o suporte?\n1 - Notebook / PC\n2 - Impressora / Rede\n0 - Voltar ao menu anterior",
      "mensagem_invalida": "Digite 1, 2 ou 0 para voltar.",
      "max_tentativas": 3,
      "fallback_departamento_id": "dept_suporte",
      "fallback_mensagem": "Encaminhando para o Suporte Técnico.",
      "opcoes": [
        {
          "chave": "1",
          "apelidos": ["notebook", "pc", "computador"],
          "rotulo": "Notebook / PC",
          "acao_opcao": "route_department",
          "departamento_id": "dept_suporte_pc",
          "proximo_step_id": null,
          "mensagem_confirmacao": "Certo! Encaminhando para {{departamento}}.",
          "anotacao": "Equipamento: Notebook/PC"
        }
      ]
    }
  ],
  "parar_fluxo": true
}
```

**Valores válidos de `evento`:**
- `first_message` — primeira mensagem recebida em conversa recém-criada (ou nova conversa aberta após encerramento da anterior).
- `triage_step` — sub-etapa de menu multinível; **nunca dispara espontaneamente** por eventos comuns — é invocada exclusivamente quando uma opção de menu transita via `proximo_step_id` (ou retorno de histórico `"0"`/`"voltar"`).
- `triage_reply` — regra explícita avaliada enquanto a conversa está em triagem ativa (`triage_state.active === true`, opcionalmente filtrada por `condicoes.triage_step_id`).
- `message_received` — qualquer mensagem recebida do cliente (ex.: palavras-chave como `"boleto"`, `"pix"`, `"garantia"`, `"falar com atendente"`).
- `out_of_hours` — mensagem recebida fora do horário comercial configurado em `automation_settings`.

**Valores válidos de `acoes[].tipo`:**
- `send_message`: `{ tipo, mensagem }`
- `route_department`: `{ tipo, departamento_id, atualizar_contato?: false }` *(decisão técnica: `atualizar_contato` padrão `false` para que conversas futuras, após encerramento, passem novamente pela triagem em vez de pular direto para o último setor)*
- `start_triage_menu`: `{ tipo, step_id, mensagem, mensagem_invalida, max_tentativas, fallback_departamento_id, fallback_mensagem, opcoes: [...] }`
- `set_status`: `{ tipo, status: 'pendente' | 'aguardando_cliente' | 'resolvida' }`
- `append_contact_note`: `{ tipo, texto }`

### 5.2. Nova coleção `automation_settings` (documento único `global`)
```json
{
  "id": "global",
  "habilitado": true,
  "fuso_horario": "America/Sao_Paulo",
  "pausar_quando_atribuida": true,
  "cooldown_fora_horario_min": 60,
  "horario_atendimento": {
    "habilitado": false,
    "dias": {
      "0": { "ativo": false, "inicio": "08:00", "fim": "12:00" },
      "1": { "ativo": true,  "inicio": "08:00", "fim": "18:00" },
      "2": { "ativo": true,  "inicio": "08:00", "fim": "18:00" },
      "3": { "ativo": true,  "inicio": "08:00", "fim": "18:00" },
      "4": { "ativo": true,  "inicio": "08:00", "fim": "18:00" },
      "5": { "ativo": true,  "inicio": "08:00", "fim": "18:00" },
      "6": { "ativo": true,  "inicio": "08:00", "fim": "12:00" }
    }
  },
  "atualizado_em": 1766700000000
}
```
*(Decisão técnica: dias `0..6` correspondem a `Date.getDay()`, `0 = domingo` a `6 = sábado`; `horario_atendimento.habilitado` inicia `false` até o admin ativar o expediente.)*

### 5.3. Nova coleção `automation_logs`
Consultada via `orderBy('criado_em', 'desc').limit(200)`:
```json
{
  "id": "alog_1",
  "conversation_id": "conv_1",
  "contact_id": "cont_1",
  "automation_id": "auto_menu_principal",
  "automation_nome": "Triagem Inicial — Menu Principal",
  "evento": "first_message",
  "mensagem_recebida": "Oi, bom dia",
  "acoes_executadas": ["start_triage_menu:menu_principal"],
  "departamento_destino_id": null,
  "erro": null,
  "criado_em": 1766700000000
}
```

### 5.4. Campos adicionais em coleções existentes
- **`conversations`:**
  - `bot_paused` (`boolean`, padrão `false`) — pausa automações nesta conversa (ativado automaticamente em intervenção humana ou manualmente pelo botão no chat).
  - `triage_state` (`object | null`, padrão `null`):
    ```json
    {
      "active": true,
      "automation_id": "auto_menu_principal",
      "step_id": "menu_principal",
      "step_history": [],
      "attempts": 0,
      "max_tentativas": 3,
      "mensagem_invalida": "...",
      "fallback_departamento_id": "atendimento",
      "fallback_mensagem": "...",
      "opcoes": [...],
      "started_em": 1766700000000
    }
    ```
  - `last_out_of_hours_at` (`number | null`) — timestamp do último aviso fora do horário enviado nesta conversa (para controle de cooldown).
- **`messages`:**
  - `is_automation` (`boolean`, padrão `false`) — exibe rótulo `Automação` na bolha do chat.
  - `automation_id` (`string | null`) — ID da regra que disparou o envio.

---

## 6. Arquitetura do Motor de Eventos (`src/automations/engine.js`)

### 6.1. Ponto de disparo e intervenção humana (`src/wa.js`, `src/routes/messages.js`, `src/db.js`)
- **Intervenção humana automática** *(decisão técnica para impedir qualquer colisão entre bot e atendente)*:
  - Ao assumir/transferir conversa (`db.conversations.assignTransactional`): limpa `triage_state: null` e define `bot_paused: true`.
  - Ao enviar resposta manual em conversa ainda não atribuída (`POST /api/messages` por humano) OU ao responder diretamente pelo celular conectado (`wa.js` com `isFromMe === true` cuja mensagem não possui `is_automation` / deduplicada): define `bot_paused: true` e `triage_state: null`.
- **Elegibilidade para disparo (`handleIncomingMessage` em `src/wa.js`):**
  1. Só dispara quando `!isFromMe` e a mensagem foi persistida.
  2. Exige `settings.habilitado === true`, `!conversation.bot_paused` e (quando `settings.pausar_quando_atribuida` for `true`) `conversation.assigned_user_id == null` e `conversation.status !== 'em_atendimento'`.
  3. Executa `automationsEngine.processIncomingEvent({ isNewConversation, conversation, contact, message, now }, deps)` dentro de `try/catch` isolado — falha no motor nunca impede o salvamento nem a entrega em tempo real da mensagem recebida.

### 6.2. Ordem determinística de avaliação (por mensagem recebida)

1. **Verificação de horário comercial (`isWithinBusinessHours(settings, now)`):**
   - Usa `Intl.DateTimeFormat('en-US', { timeZone: settings.fuso_horario, weekday, hour, minute, hour12: false })` (nativo do Node.js).
   - Se `horario_atendimento.habilitado === true` e estiver **fora do horário**:
     - Avalia regras ativas com `evento === 'out_of_hours'` (ordenadas por `prioridade ASC`).
     - Verifica cooldown (`now - last_out_of_hours_at < cooldown_fora_horario_min * 60_000`):
       - **Fora do cooldown:** executa todas as ações da regra e atualiza `last_out_of_hours_at = now`.
       - **Dentro do cooldown:** pula as ações da regra (evitando spam) — **mas ainda honra `parar_fluxo: true`** *(decisão técnica: garante que, se o admin configurar `parar_fluxo: true` para bloquear atendimento fechado, uma 2ª mensagem do cliente dentro do cooldown não vaze para a triagem)*.
     - Com o padrão escolhido pelo usuário (**avisar e já fazer a triagem**, `parar_fluxo: false`), envia o aviso uma única vez e **segue normalmente para os passos 2–4**!

2. **Menu de triagem ativo (`conversation.triage_state?.active === true`):**
   - Normaliza o texto recebido (trim, minúsculas, sem acentos; extrai opção numérica de formatos como `"1"`, `"1."`, `"1 - suporte"`, `"opção 1"`).
   - **2a. Navegação de retorno (`"0"` ou `"voltar"`):** se `step_history.length > 0` e `"0"` não for chave explícita das opções atuais, desempilha o `step_id` anterior, reativa aquela etapa de menu (rebuscando a regra correspondente) e reenvia a mensagem da etapa anterior.
   - **2b. Opção reconhecida em `triage_state.opcoes`** (bate com `chave` ou `apelidos`):
     - Se `anotacao` estiver preenchida, acrescenta ao campo `anotacoes` do contato.
     - Se `mensagem_confirmacao` estiver preenchida, envia a mensagem interpolada.
     - **Se `acao_opcao === 'next_step'` e `proximo_step_id` definido:**
       - Proteção contra ciclos: verifica se `step_history.length >= 10` ou se `proximo_step_id` já está no caminho atual; se estiver ou se a etapa alvo não existir/estiver inativa, executa fallback seguro para `fallback_departamento_id` (ou departamento padrão) registrando o motivo em `automation_logs`.
       - Caso válido: empilha `triage_state.step_id` em `step_history`, ativa a nova etapa (`start_triage_menu` alvo) com `attempts: 0` e envia o texto do submenu!
     - **Se `acao_opcao === 'route_department'` (ou `departamento_id` definido):**
       - Move a conversa para `departamento_id`, limpa `triage_state = null`, emite `conversation:updated` via Socket.IO e encerra o ciclo.
   - **2c. Escapes inteligentes antes de opção inválida** *(decisão técnica)*:
     - Verifica primeiro regras ativas `triage_reply` compatíveis com o `step_id` atual (ordenadas por `prioridade ASC`).
     - Em seguida, verifica regras ativas `message_received` **específicas** (`match_type !== 'any'`, ex.: `"boleto"`, `"pix"`, `"atendente"`) para permitir que o cliente vá direto ao setor mesmo digitando uma frase em vez do número.
     - Se um escape executar `route_department`, limpa `triage_state = null`; se apenas enviar uma mensagem (sem rotear nem abrir outro menu), mantém `triage_state` ativo sem incrementar `attempts`.
   - **2d. Opção inválida:**
     - Incrementa `triage_state.attempts`.
     - Se `attempts < max_tentativas`: envia `mensagem_invalida` mantendo o menu ativo.
     - Se `attempts >= max_tentativas`: envia `fallback_mensagem`, encaminha para `fallback_departamento_id` (ou `departments.getDefaultId()`), limpa `triage_state = null` e registra em `automation_logs`.
     - Encerra o ciclo.

3. **Regras de `first_message` (quando `isNewConversation === true`):**
   - Avalia regras ativas com `evento === 'first_message'` em ordem de `prioridade ASC`.
   - Executa ações em sequência; se `regra.parar_fluxo !== false` (ou se iniciou um `start_triage_menu`), encerra o ciclo.

4. **Regras de `message_received`:**
   - Avalia regras ativas com `evento === 'message_received'` em ordem de `prioridade ASC`.
   - Respeita `parar_fluxo` e limite máximo de 3 regras executadas por mensagem recebida (proteção anti-loop).

### 6.3. Interpolação de variáveis, envio deduplicado e simulador
- **Variáveis:** `{{nome}}` (nome do contato ou `"cliente"` se não cadastrado), `{{numero}}`, `{{departamento}}`, `{{horario_atendimento}}`.
- **Envio WhatsApp deduplicado:** grava mensagem em `messages` (`direction: 'outgoing'`, `is_automation: true`, `automation_id`, `status: 'enviado'`), envia via helper compartilhado `src/utils/wa-send.js` (com fallback `@s.whatsapp.net` → `@lid`), atualiza `wa_message_id` + `status: 'entregue'` e emite `message:sent` na sala da conversa.
- **Simulador (`simulate`):** roda o **exatamente mesmo motor** com adaptador *dry-run* em memória (sem gravar no Firestore nem enviar ao WhatsApp), aceitando o estado anterior da conversa simulada para testar fluxos completos em múltiplos turnos (incluindo submenus, voltar `"0"`, palavras-chave, opção inválida e horário comercial vs. fechado)!

---

## 7. API REST, RBAC, Socket.IO e Auditoria

### 7.1. RBAC e migração aditiva idempotente (`src/db.js`)
- Novas permissões: `automations.view`, `automations.manage` (`modulo: 'automacoes'`) e `conversations.delete` (`modulo: 'conversas'`).
- **Aba Automações e exclusão de conversas restritas a Administradores (`cargo_nivel >= 3`) por padrão** *(decisão técnica: mantém consistência com as demais abas de Gestão e impede que atendentes apaguem histórico de clientes acidentalmente)*.
- `db.init()` faz upsert aditivo idempotente das novas permissões em `permissions` e no array `permissions` de `roles/admin` mesmo em bancos já inicializados (sem sobrescrever customizações existentes).

### 7.2. Rotas de Automações (`src/routes/automations.js`, montado em `/api/automations`)
| Método | Rota | Permissão | Função |
|--------|------|-----------|--------|
| `GET` | `/api/automations` | `automations.view` | Lista regras e sub-etapas ordenadas por `prioridade ASC` |
| `POST` | `/api/automations` | `automations.manage` | Cria regra/sub-etapa com validação de evento, condições, ações e regex |
| `PUT` | `/api/automations/:id` | `automations.manage` | Atualiza regra/sub-etapa (incluindo `ativo` e `prioridade`) |
| `DELETE` | `/api/automations/:id` | `automations.manage` | Exclui regra/sub-etapa |
| `POST` | `/api/automations/reorder` | `automations.manage` | Reordena prioridades em lote (`{ ids: [...] }`) |
| `POST` | `/api/automations/generate-triage` | `automations.manage` | Gera modelo inicial pronto (`Menu Principal` + `Aviso Fora do Horário` com `parar_fluxo: false`) a partir dos departamentos cadastrados |
| `GET` | `/api/automations/settings` | `automations.view` | Lê configuração global e horário de atendimento |
| `PUT` | `/api/automations/settings` | `automations.manage` | Salva configuração global e horário de atendimento |
| `POST` | `/api/automations/simulate` | `automations.manage` | Executa 1 turno de simulação dry-run com estado em memória |
| `GET` | `/api/automations/logs` | `automations.view` | Lista últimas 200 execuções do motor |

### 7.3. Rotas adicionais em Conversas (`src/routes/conversations.js`)
- **`POST /api/conversations/:id/department`** — exige `authorize('conversations.transfer')` **E** `podeGerirAtribuicao(req.user, c)` *(decisão técnica alinhada ao `atendentePerms` atual)*:
  - Valida que `departamento_id` existe em `db.departments`.
  - Atualiza a conversa: `departamento_id`, `assigned_user_id: null`, `status: 'pendente'`, `triage_state: null`, `bot_paused: true`, `ultimo_atendimento_em: now` *(garante que a equipe do departamento destino passe a ver e poder assumir a conversa, sem o bot re-disparar)*.
  - Mantém `contact.departamento_id` inalterado para que futuros atendimentos após encerramento passem pela triagem.
  - Registra `transferir_departamento` em `conversation_assignment_history` e `CHANGE_DEPARTMENT` em `audit_logs`.
  - Emite `conversation:updated` via Socket.IO.
- **`POST /api/conversations/:id/bot`** — exige `authorize('conversations.transfer')` **E** `podeGerirAtribuicao(req.user, c)`:
  - Recebe `{ paused: boolean }`.
  - Se `paused === true`: grava `bot_paused: true`, `triage_state: null`.
  - Se `paused === false`: exige `assigned_user_id == null && status !== 'em_atendimento'` (senão retorna `400 conversa_atribuida`, preservando o anti-objetivo de nunca rodar bot em chat assumido por humano); grava `bot_paused: false`.
  - Emite `conversation:updated` via Socket.IO.
- **Ao encerrar conversa (`POST /api/conversations/:id/close`):** limpa `triage_state: null` e `bot_paused: false`.
- **`DELETE /api/conversations/:id`** — exige `authorize('conversations.delete')` **E** `podeGerirAtribuicao(req.user, c)`:
  - Executa `db.conversations.removeCascade(id)`: remove em lotes (`<= 400` ops) todas as `messages` (`where('conversation_id', '==', id)`), todo o `conversation_assignment_history` (`where('conversation_id', '==', id)`) e o documento `conversations/{id}`.
  - **Preserva o contato** (`contacts/{contact_id}` com nome, telefone, foto e anotações permanece intacto; se o cliente enviar nova mensagem depois, uma nova conversa nasce limpa e entra na triagem).
  - Remove de forma *best-effort* os arquivos locais em `data/uploads/` pertencentes às mensagens apagadas (com validação contra *path traversal*).
  - Registra `DELETE_CONVERSATION` em `audit_logs` (`{ contact_id, deleted_messages }`) e emite `conversation:deleted` (`{ conversationId: id }`) via Socket.IO.

### 7.4. Novos eventos Socket.IO
- `conversation:updated` (`{ conversationId, departamento_id, departamento_nome, assigned_user_id, status, bot_paused, triage_active }`) — escutado por `socket.js`, `app.js`, `conversations.js` e `chat.js` (se um atendente transferir a conversa para outro setor e perder visibilidade, `chat.js` retorna à Caixa Compartilhada com aviso limpo).
- `conversation:deleted` (`{ conversationId }`) — escutado por `socket.js`, `app.js`, `conversations.js` e `chat.js`: atualiza a Caixa Compartilhada e, se a conversa apagada estiver aberta no chat, encerra gravação/áudio, sai da sala e volta para a caixa.

---

## 8. Interface (Tema Dark JC Informática)

### 8.1. Nova aba **Automações** no menu *Gestão* (`public/app.html` + `public/js/automations.js`)
```text
┌──────────────────────────────────────────────────────────────────────┐
│ Automações & Triagem     [● Motor Ativo]  [⚡ Gerar triagem padrão]  │
│                          [▶ Simular]      [+ Nova automação]         │
├──────────────────────────────────────────────────────────────────────┤
│ [ Regras & Menus (4) ]  [ Horário de Atendimento ]  [ Histórico ]   │
├──────────────────────────────────────────────────────────────────────┤
│ #1  [●] Triagem Inicial — Menu Principal           [↑] [↓] [Editar] │
│     Evento: Primeira mensagem → Menu (step: menu_principal)         │
│     • 1 → Submenu: sub_suporte   • 2 → Comercial   • 3 → Financeiro │
│                                                                      │
│ #2  [●] Submenu — Suporte Técnico                  [↑] [↓] [Editar] │
│     Evento: Sub-etapa (step: sub_suporte)                           │
│     • 1 → Suporte PC/Notebook   • 2 → Impressoras   • 0 → Voltar   │
│                                                                      │
│ #3  [●] Palavras-chave Financeiro                  [↑] [↓] [Editar] │
│     Evento: Mensagem contém "boleto, pix" → Setor Financeiro        │
│                                                                      │
│ #4  [●] Aviso Fora do Horário (continua triagem)   [↑] [↓] [Editar] │
│     Evento: Fora do expediente → Mensagem + cooldown 60 min         │
└──────────────────────────────────────────────────────────────────────┘
```

- **Modal de Regra / Submenu (`#modalAutomacao`):**
  - Nome, descrição, ativo, prioridade, `Parar outras regras após executar`.
  - Seletor de **Evento:** `Primeira mensagem`, `Sub-etapa de menu (multinível)`, `Mensagem recebida`, `Resposta de triagem`, `Fora do horário`.
  - Bloco de **Condições** (ocultado automaticamente em `Sub-etapa de menu`, exibido nos demais): tipo de correspondência, palavras-chave, departamento opcional.
  - Bloco dinâmico de **Ações**:
    - **Editor de Menu de Triagem (`start_triage_menu`):** ID da etapa (`step_id`), texto do menu (com pílulas de variáveis `{{nome}}`, `{{departamento}}`, `{{horario_atendimento}}`), mensagem de opção inválida, limite de tentativas, setor/mensagem de fallback e **lista dinâmica de opções**, onde cada opção escolhe entre:
      - **Encaminhar para departamento** (seleciona setor) **OU**
      - **Abrir sub-menu** (seleciona `step_id` de qualquer etapa `start_triage_menu` cadastrada)
      + apelidos/sinônimos, mensagem de confirmação e anotação opcional!
    - **Ações simples:** enviar mensagem, encaminhar para departamento, alterar status, adicionar anotação no cliente.
- **Modal Simulador (`#modalSimulador`):**
  - Mini-chat dark à esquerda + diagnóstico à direita (alternar **Horário Comercial / Fora do Horário**, departamento atual, etapa/histórico de triagem, regras disparadas em cada turno e botão **Reiniciar conversa**).

### 8.2. Melhorias na Caixa Compartilhada e no Chat
- **Caixa Compartilhada (`conversations.js`):**
  - Novo `<select id="filtroDepartamento">` ao lado do filtro de status + badge discreto do departamento em cada item da lista (e ícone discreto quando a conversa está em triagem automática).
  - Botão discreto de **Apagar conversa** (ícone de lixeira com confirmação e handler seguro `conversations.excluirIdx(idx)` + `event.stopPropagation()`) visível para administradores.
- **Chat (`chat.js`):**
  - Seletor/botão para **Trocar setor** (chama `POST /api/conversations/:id/department`), botão **Pausar/Retomar Bot** (`POST /api/conversations/:id/bot`, exibindo Retomar somente em conversas sem atendente humano) e botão **Apagar conversa** (`#btnExcluirConv`, com confirmação, visível para administradores).
  - Bolhas enviadas pelo motor (`m.is_automation === true`) exibem rótulo `Automação` com destaque discreto.

---

## 9. Escopo de testes e decisões deixadas ao implementador

### Testes obrigatórios (TDD)
- `tests/unit/automations-engine.test.js`: todos os 5 eventos (`first_message`, `triage_step`, `triage_reply`, `message_received`, `out_of_hours`), **fluxo multinível completo** (menu principal → submenu → voltar `"0"` → encaminhar setor), proteção contra ciclos e `proximo_step_id` quebrado, escapes por palavra-chave durante triagem ativa, opção inválida + fallback após `max_tentativas`, pausa por atribuição ou resposta humana (`fromMe` / `POST /api/messages`), cooldown de fora do horário com `parar_fluxo: false` (padrão) e `parar_fluxo: true` (bloqueio), interpolação de variáveis e deduplicação anti-loop.
- `tests/unit/routes-automations.test.js`: CRUD `/api/automations`, RBAC (`403` para não-admin), `/reorder`, `/generate-triage`, `/settings`, `/simulate` (zero escrita no Firestore/WhatsApp), `/logs`, `POST /api/conversations/:id/department` + `/bot` (incluindo `400 conversa_atribuida` ao tentar retomar bot em chat atribuído) e `DELETE /api/conversations/:id` (exclusão em cascata de mensagens/histórico preservando o contato, RBAC `403` para atendente e emissão de `conversation:deleted`).
- `tests/unit/automations-ui.test.js` + `tests/unit/frontend-safety.test.js`: handlers por índice, `encodeURIComponent`, criação de menu multinível, troca de departamento no chat e simulador.

### Decisões deixadas ao implementador
- Detalhes visuais finos de CSS dos cards, pills e simulador dentro das variáveis dark existentes em `public/css/style.css`.
- Sanitização/limite de tamanho de expressões `regex` (capturando `SyntaxError` na validação e execução).
- Política de retenção de `automation_logs` (exibindo os 200 mais recentes na tela).
