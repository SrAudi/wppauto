# Design — Gráfico de Acessos e Níveis de Engajamento no Perfil do Contato

**Data:** 2026-12-27
**Projeto:** Central de Atendimentos JC (`wpp-helpdesk`)
**Status:** Aguardando aprovação do usuário

---

## 1. Intenção e Porquê

Permitir que atendentes e gestores identifiquem rapidamente o histórico de procura e a fidelidade de cada cliente diretamente no **Perfil do Contato** (tanto na aba **Contatos** quanto no painel lateral do **Chat**), através de um **gráfico de acessos/sessões** e um **sistema de níveis de engajamento** (Nível 1 a Nível 5).

Como todas as conversas e mensagens já são salvas no Cloud Firestore com timestamp (`criado_em`), a métrica funciona **retroativamente** sobre todo o histórico existente, sem depender de novos eventos do WhatsApp e sem alterar o funcionamento atual dos canais.

---

## 2. Definição de Sessão e Níveis

### 2.1 O que conta como "1 sessão de atendimento"
Cada vez que o cliente procura a empresa (`direction === 'incoming'`):
- A primeira mensagem recebida em uma conversa abre uma sessão.
- Dentro da mesma conversa, se houver uma nova mensagem do cliente após um intervalo maior que **6 horas** (`SESSION_GAP_MS = 6 * 60 * 60 * 1000`) desde a última mensagem recebida, conta-se uma **nova sessão** (novo acesso em busca de atendimento).
- Mensagens enviadas em sequência dentro da mesma janela de 6h pertencem à mesma sessão, evitando que mensagens picadas distorçam o gráfico ou inflam o nível.

### 2.2 Tabela de Níveis (1 a 5)

| Nível | Título | Faixa (sessões) | Cor / Destaque |
| :---: | :--- | :--- | :--- |
| **1** | Novo | 0 a 1 sessão | Cinza/Slate (`#94a3b8`) |
| **2** | Ocasional | 2 a 4 sessões | Azul (`#60a5fa`) |
| **3** | Recorrente | 5 a 9 sessões | Violeta (`#a87ff0`) |
| **4** | Frequente | 10 a 19 sessões | Esmeralda (`#34d399`) |
| **5** | VIP | 20+ sessões | Dourado (`#fbbf24`) |

- Exibe **barra de progresso** até o próximo nível (ex.: `3 / 5 sessões para Recorrente`), ou `Nível máximo atingido` no Nível 5.

---

## 3. Arquitetura Técnica

### 3.1 Camada de Dados (`src/db.js`)
- Adicionar método simples e sem índice composto em `conversations`:
  - `db.conversations.listByContactId(contactId)`: consulta `col('conversations').where('contact_id', '==', String(contactId)).get()` e ordena em memória por `criado_em`.
- Adicionar método auxiliar em `messages`:
  - `db.messages.listIncomingByConversationIds(conversationIds)`: busca mensagens por `conversation_id` (1 `.where()` simples por conversa, via `Promise.all`) e filtra em memória `direction === 'incoming'`.

### 3.2 Motor de Cálculo Puro (`src/utils/contact-engagement.js`)
Módulo puro (fácil de testar unitariamente):
- `computeContactEngagement({ messages, now, range })`:
  - Agrupa mensagens `incoming` em sessões (nova `conversation_id` ou gap > 6h).
  - Calcula:
    - `total_sessions`, `total_incoming_messages`, `first_interaction_at`, `last_interaction_at`
    - `level` (`{ number: 1..5, label, color, current_sessions, next_level_at, progress_pct, sessions_to_next }`)
    - `series_30d`: 30 pontos diários (label `DD/MM`, `date`, `count`)
    - `series_6m`: 6 pontos mensais (label `MMM/AA`, `month`, `count`)
    - `peak_weekday` (dia da semana em que o cliente mais procura)

### 3.3 Endpoint REST (`src/routes/contacts.js`)
- `GET /api/contacts/:id/engagement` (`authorize('contacts.view')`):
  - Valida existência do contato (`404` se não existir).
  - Carrega conversas via `db.conversations.listByContactId(contact.id)` e mensagens recebidas via `db.messages.listIncomingByConversationIds(convIds)`.
  - Retorna `{ error: null, contact_id, engagement }`.
- *Sem alterar nenhuma rota existente de contatos, conversas ou WhatsApp.*

### 3.4 Frontend (`public/js/contact-engagement.js` + `public/app.html` + `public/js/contacts.js` + `public/js/chat.js`)
- Novo módulo reutilizável `window.contactEngagement`:
  - `loadAndRender(containerId, contactId)` com cache curto em memória e alternância de período (**30 dias** / **6 meses**) sem nova requisição (já vem ambas as séries no payload).
  - **Card Dark Moderno** renderizado no:
    1. **Drawer de Perfil em Contatos** (`#cEngagementCard` em `#drawerPerfilContato`, oculto para grupos).
    2. **Painel lateral de Perfil no Chat** (`#chatEngagementCard` em `#painelContato`, oculto para grupos).
  - **Conteúdo do Card:**
    - Header com badge do nível (`Nível 3 · Recorrente`) + total de sessões.
    - Barra de progresso animada até o próximo nível.
    - Toggle `30 dias` / `6 meses`.
    - **Gráfico SVG responsivo** (barras com gradiente roxo→azul, eixos limpos e tooltip com data + quantidade de acessos).
    - Rodapé compacto com **Último acesso** e **Dia mais frequente**.

---

## 4. Verificação e Testes
- Novo arquivo `tests/unit/contact-engagement.test.js`:
  - Agrupamento correto de sessões (mensagens dentro de 6h contam 1 sessão; gap > 6h ou nova conversa contam nova sessão).
  - Faixas de todos os 5 níveis + cálculo de progresso.
  - Séries `30d` e `6m` com datas e somatórios exatos.
  - Teste de rota `GET /api/contacts/:id/engagement` (200 e 404).
- Rodar `npm.cmd run check` e `npm.cmd test` para garantir 0 regressões nos 154 testes atuais.
