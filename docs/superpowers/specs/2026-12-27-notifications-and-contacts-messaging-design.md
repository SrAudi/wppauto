# Design Spec — Notificações Dark com Blur & Perfil/Mensagem Direta em Contatos

**Data:** 2026-12-27  
**Projeto:** Central de Atendimentos JC (`wpp-helpdesk`)  
**Branch:** `feat/firebase-auth-firestore`  
**Status:** Pronto para aprovação do usuário (revisão técnica concluída)

---

## 1. Intenção e Motivação

Hoje existem duas lacunas de operação na rotina de atendimento da Central JC:

1. **Ausência de aviso imediato de novas mensagens:** `src/wa.js` envia `message:new` apenas para a sala Socket.IO da conversa aberta na tela (`emitToConversation`). Se o atendente estiver no Dashboard, em Contatos, na Caixa de Atendimento ou respondendo outro cliente, novas mensagens chegam silenciosamente sem prévia visual ou sonora.
2. **Contatos sem ação direta de mensagem e edição incompleta:** Na tela **Contatos**, o botão "Ver atendimentos" apenas troca para a aba da Caixa sem abrir o chat daquele cliente (tornando impossível iniciar ou continuar uma conversa direto pelo contato), e o modal `#modalContato` é mais simples do que o painel lateral **Perfil do Cliente** criado no chat (não mostra avatar, atualização da foto do WhatsApp, dados Business, nem edição na aba de Grupos).

Este design resolve as duas frentes com uma experiência dark moderna, fluida, segura por setor e consistente em toda a SPA.

---

## 2. Objetivos, Não-Objetivos e Anti-Objetivos

### Objetivos
- Exibir notificações flutuantes (toasts) em tempo real para novas mensagens recebidas, no tema **dark JC** (`#0b0d11` / `#111318` / `#7138C8` / `#2563EB`), com vidro fosco (`backdrop-filter: blur`), animação de desfoque na entrada/saída e transição vertical suave.
- Tocar um **som discreto e silenciável** gerado no navegador (Web Audio API, sem arquivos externos), com controles rápidos no cabeçalho para **Som** (ligado por padrão) e **Grupos** (desligado por padrão, ativável com um clique), salvos em `localStorage`.
- Ativar o indicador `#badgeNaoLidas` no cabeçalho e permitir clicar em qualquer notificação para abrir a conversa diretamente.
- Garantir **privacidade/RBAC no servidor**: nenhum usuário recebe no WebSocket prévias de mensagens de conversas às quais não tem acesso.
- Em **Contatos**, substituir o modal simples por um **drawer completo de Perfil do Cliente/Grupo** (paridade com o painel do chat: avatar grande, "Atualizar foto do WhatsApp", informações Business, campos editáveis + anotações internas + botão **Enviar mensagem**) e adicionar botão **Enviar mensagem** direto em cada linha da lista.
- Em **Backups**, adicionar opção de **excluir backup local** com confirmação, validação contra path traversal (apenas `.zip` dentro de `backupDir`), permissão `backup.manage` e registro em auditoria (`DELETE_BACKUP`).

### Não-Objetivos
- Notificações nativas do sistema operacional (`window.Notification` API / Web Push / Service Worker) — explicitamente deixado de fora nesta entrega (opção 2 escolhida pelo usuário).
- Criação de contato manual para número novo que ainda não existe no banco (não solicitado; pode ser adicionado depois sem refatorar).
- Persistência de preferências de notificação ou contador de não lidas no Firestore (evita custos de escrita e índices compostos; estado fica em sessão + `localStorage`).

### Anti-Objetivos (o que configuraria falha)
- Vazar conteúdo de mensagem ou nome de cliente de outro departamento pelo WebSocket para atendentes sem permissão.
- Disparar notificação para mensagens enviadas pela própria equipe (`fromMe: true`) ou para a conversa que o atendente já está visualizando com a aba ativa.
- Poluir a tela com dezenas de cards empilhados quando um cliente envia várias mensagens seguidas.
- Quebrar testes existentes (`tests/unit/frontend-safety.test.js`, `npm run check`, `npm test`) ou introduzir bibliotecas externas de UI.

---

## 3. Restrições Técnicas

- **Identidade visual:** Manter paleta Dark Tech JC (`--bg-canvas: #0b0d11`, `--jc-grafite: #111318`, `--bg-elevated: #171a22`, `--jc-roxo: #7138C8`, `--jc-azul: #2563EB`, `--jc-gelo: #F5F5F7`) e zero bibliotecas externas adicionais.
- **Segurança frontend:** Nunca interpolar `.id` em atributos `onclick` (usar índice em array ou `dataset` + listener); sempre escapar HTML (incluindo aspas) com `escapeHtml` e parâmetros de URL com `encodeURIComponent`; qualquer classe CSS customizada que defina `display: flex` ou `display: grid` deve usar `:not(.hidden)`.
- **Firestore:** Nenhuma consulta nova com índice composto.
- **Compatibilidade:** Manter `POST /api/conversations/group` funcionando sem quebra; scripts frontend devem ser null-safe para o ambiente VM enxuto de `tests/unit/frontend-safety.test.js`.

---

## 4. Abordagens Consideradas

| Abordagem | Resumo | Trade-offs | Decisão |
| :--- | :--- | :--- | :--- |
| **A (Escolhida)** | Evento Socket.IO dedicado `notification:message` filtrado por socket no servidor (`usuarioTemAcessoConversa`) + módulo `public/js/notifications.js` + `POST /api/conversations/open` + drawer lateral completo de perfil em Contatos. | Toca backend (`sockets/index.js`, `wa.js`, `routes/conversations.js`) além do front, mas garante privacidade real entre setores, entrega única sem duplicação e paridade visual total do perfil entre Chat e Contatos. | **Aprovada pelo usuário** |
| **B** | Anexar prévia nos eventos globais `conversation:new` / `group:updated` e filtrar no browser; manter modal simples `#modalContato`. | Menos código em `sockets/index.js`, mas vaza texto de conversas privadas no tráfego WebSocket de usuários sem permissão e mantém UX inconsistente de perfil. | Descartada |
| **C** | Salas fixas no Socket.IO (`role:admin`, `dept:<id>`, `user:<id>`, `groups`) + mesmo front da A. | Escala para milhares de sockets, mas exige deduplicação entre salas sobrepostas e manutenção de matriz de salas por perfil — complexidade desnecessária frente ao reuso direto de `usuarioTemAcessoConversa` na A. | Descartada |

---

## 5. Decisões do Usuário vs. Escolhas de Design (Nossa Proposta)

### Definido explicitamente pelo usuário
- Notificação de nova mensagem em estilo **dark moderno**, com **animação de desfoque** e **transição vertical suave**.
- Escopo: **Atendimentos individuais ativos por padrão + Grupos opcionais (silenciáveis com um clique)**.
- Alerta: **Toast visual + som discreto silenciável** (sem notificação nativa do navegador).
- Em **Contatos**: possibilitar **editar o perfil completo** (alinhado ao que já existe no chat) e **enviar mensagem diretamente** a partir do contato.
- Arquitetura: **Abordagem A**.
- Permissões de **Atendente** (confirmado como opção 1/A):
  - Ao clicar em **Enviar mensagem** em um contato individual que já possui conversa `pendente` (sem responsável) no setor, assumir automaticamente para quem clicou (`em_atendimento`, `bot_paused: true`).
  - Liberar a permissão `contacts.edit` também para **Atendentes** (incluindo migração aditiva idempotente no cargo `roles/atendente` no Firestore).

### Decisões técnicas tomadas por nós (para conferência)
1. **Agrupamento por conversa na pilha de toasts:** Se chegar uma 2ª mensagem da mesma conversa enquanto o toast dela ainda está na tela, atualiza o card existente com a nova prévia e exibe um contador discreto (`+2 msgs`) movendo-o para o topo, em vez de empilhar cards duplicados.
2. **Limite de 4 toasts simultâneos e duração de 5,5s:** Com barra de progresso fina na base e pausa automática ao passar o mouse (`mouseenter`/`mouseleave`).
3. **Botão "Testar notificação" no menu do sino:** Permite validar o visual, o volume e desbloquear o `AudioContext` do navegador com um clique.
4. **Nova conversa proativa criada a partir de Contatos:** Quando não houver conversa aberta para um contato individual, `POST /api/conversations/open` cria a conversa já atribuída a quem clicou (`assigned_user_id: req.user.id`), com `status: 'em_atendimento'` e `bot_paused: true`.
5. **Perfil de Grupos na aba Grupos:** O nome oficial do grupo (`group_subject` sincronizado do WhatsApp) é exibido em **somente leitura** para não divergir do WhatsApp; o drawer permite atualizar a foto do grupo, editar **Departamento** e **Anotações internas**, e clicar em **Enviar mensagem**.
6. **Bloco Business no drawer:** Exibe os campos Business já persistidos no Firestore (`is_business`, `business_name`, `business_category`), sem alterar o schema de `db.contacts` para `business_description`.
7. **Sessão de Socket.IO:** Alinhado ao comportamento existente de `join:conversation` em `src/sockets/index.js`, `emitNotificationForConversation` avalia `socket.user` autenticado no handshake (alterações de cargo/setor de um usuário passam a valer na reconexão).

---

## 6. Arquitetura Detalhada

### 6.1 Backend — Emissão Escopada de Notificações

#### `src/sockets/index.js`
- Atualizar `usuarioTemAcessoConversa(user, conversation)` para tratar grupos de forma idêntica a `src/routes/conversations.js` (`Boolean(conversation && (conversation.is_group || String(conversation.wa_jid || conversation.wa_id || '').endsWith('@g.us')))`).
- Exportar funções auxiliares anexadas ao módulo (mantendo compatibilidade com `require('./sockets')(io)`):
  - `initSockets.usuarioTemAcessoConversa = usuarioTemAcessoConversa`
  - `initSockets.emitNotificationForConversation = function emitNotificationForConversation(io, conversation, payload)`:
    - Se `!io || !conversation || !payload`, retorna `0`.
    - Percorre `io.sockets.sockets.values()` (Map de sockets conectados do Socket.IO; se indisponível, retorna `0` sem broadcast global).
    - Para cada `socket` com `socket.user` (capturado no handshake, alinhado a `join:conversation`), verifica `usuarioTemAcessoConversa(socket.user, conversation)`.
    - Se autorizado, chama `socket.emit('notification:message', payload)` e incrementa o contador de destinatários.
    - Retorna o número de sockets notificados.

#### `src/wa.js`
- Em `handleIncomingMessage(m)`:
  - Somente quando `!isFromMe` (nunca notificar ecos ou mensagens enviadas pela equipe).
  - Após o bloco de `engineToRun.processIncomingEvent(...)` (para conversas individuais), se o engine foi executado e `db.conversations.getById` estiver disponível, recarregar `latestConversation` (fallback para `conversation`) para garantir que um redirecionamento automático de departamento (`route_department`) já reflita no destinatário da notificação.
  - Montar payload enxuto e autossuficiente para `emitNotificationForConversation(ioRef.io, notifConversation, payload)`:
    ```js
    {
      id: savedMsg.id,
      conversationId: convIdStr,
      contactId: contact.id,
      is_group: isGroup,
      departamento_id: notifConversation.departamento_id ?? null,
      assigned_user_id: notifConversation.assigned_user_id ?? null,
      status: notifConversation.status || 'pendente',
      sender_name: senderName || null,
      contact: {
        id: contact.id,
        wa_id: waId,
        wa_jid: contact.wa_jid || remoteJid,
        nome: contact.nome || '',
        group_subject: contact.group_subject || null,
        participants_count: contact.participants_count ?? null,
        business_name: contact.business_name || null,
        is_business: Boolean(contact.is_business),
        is_group: isGroup,
        telefone: contact.telefone || (isGroup ? '' : waId),
        avatar_updated_at: contact.avatar_updated_at || null,
      },
      message: {
        id: savedMsg.id,
        type,
        content: String(content || '').slice(0, 240),
        media_name: mediaInfo ? mediaInfo.media_name : null,
        ptt: Boolean(ptt),
        ptv: Boolean(ptv),
        gif_playback: Boolean(gifPlayback),
        criado_em: now,
      },
    }
    ```
  - Envolver a emissão em `try/catch` para nunca interromper o fluxo de recebimento caso um socket falhe.

---

### 6.2 Backend — Abertura/Criação de Conversa por Contato

#### `src/db.js` (Permissão `contacts.edit` para Atendentes)
- Adicionar `'contacts.edit'` em `atendentePerms`.
- Em `seedRolesAndPermissions(now)`, após a migração aditiva de `roles/admin`, adicionar migração aditiva idempotente equivalente para `roles/atendente`: caso o documento exista no Firestore e ainda não contenha `'contacts.edit'`, incluir `'contacts.edit'` em `permissions` sem sobrescrever outras permissões customizadas.

#### `src/routes/conversations.js`
- Extrair helper interno `openOrCreateConversationForContact(req, contact, { requireGroup = false })`:
  1. Valida `contact` existente (`404 nao_encontrado`).
  2. Determina `isGroup = Boolean(contact.is_group || String(contact.wa_jid || contact.wa_id || '').endsWith('@g.us'))`.
  3. Se `requireGroup && !isGroup`, retorna `400 nao_e_grupo`.
  4. Busca conversa aberta: `let conv = await db.conversations.findOpenByContactId(contact.id)`.
  5. **Se já existir conversa aberta:**
     - Verifica `podeVerConversa(req.user, conv)`. Se falso, retorna `403 sem_permissao` com mensagem `"Esta conversa está em atendimento em outro setor ou com outro atendente."`.
     - **Auto-atribuição de `pendente` sem responsável (apenas individual):** Se `!isGroup && !conv.assigned_user_id && conv.status === 'pendente'`, assume automaticamente para `req.user.id` usando `db.conversations.assignTransactional(conv.id, req.user.id, 'assumir')` (que define `assigned_user_id`, `status: 'em_atendimento'`, `bot_paused: true`, `triage_state: null` e registra histórico; com fallback seguro para `db.conversations.update` se ausente em mocks), emite `conversation:assigned` via `global.__io` (para sala da conversa e global) e registra auditoria `ASSIGN_CONVERSATION` (best-effort).
     - Busca conversa enriquecida com `db.conversations.getByIdWithRelations(conv.id)` (fallback para objeto combinado com dados do contato) e retorna `{ status: 200, body: { error: null, conversation: full, created: false } }`.
  6. **Se não existir conversa aberta:**
     - `const now = Date.now();`
     - `const defaultDeptId = await db.departments.getDefaultId();`
     - Para **grupo**: `departamento_id = contact.departamento_id || defaultDeptId`, `assigned_user_id = null`, `status = 'pendente'`, `is_group = true`, `bot_paused = true`.
     - Para **contato individual**:
       - `departamento_id = req.user.cargo_nivel >= 3 ? (contact.departamento_id || defaultDeptId) : (req.user.departamento_id || contact.departamento_id || defaultDeptId)`
       - `assigned_user_id = req.user.id`
       - `status = 'em_atendimento'`
       - `is_group = false`
       - `bot_paused = true`
     - Cria via `db.conversations.create(...)`.
     - Registra auditoria `OPEN_CONVERSATION` (best-effort).
     - Emite no `global.__io`: `isGroup ? 'group:updated' : 'conversation:new'` com `{ conversation: { ...conv, is_group: isGroup } }`.
     - Retorna `{ status: 200, body: { error: null, conversation: full, created: true } }`.
- Novo endpoint: **`POST /api/conversations/open`** (`authorize('conversations.view')`), aceitando `{ contact_id }`.
- Endpoint existente **`POST /api/conversations/group`** passa a delegar para o mesmo helper com `{ requireGroup: true }` (100% retrocompatível).

---

### 6.3 Frontend — Sistema de Notificações Dark com Blur & Som

#### Arquivos afetados
- **Novo:** `public/js/notifications.js` (`window.notificacoes`)
- **Editados:** `public/js/socket.js`, `public/js/app.js`, `public/js/chat.js`, `public/app.html`, `public/css/style.css`

#### Regras de comportamento (`public/js/notifications.js`)
- **Preferências (`localStorage` chave `wpp_notif_prefs_v1`):**
  - Padrão: `{ soundEnabled: true, notifyGroups: false }`.
  - Métodos: `getPrefs()`, `setPref(key, value)`, `toggleSound()`, `toggleGroups()`.
- **Filtragem no cliente:**
  - Ignora se `payload` inválido ou sem `conversationId`.
  - Se `payload.is_group` e `!prefs.notifyGroups`, ignora (não exibe toast, não toca som, não incrementa `#badgeNaoLidas`).
  - Se `window.app && window.app.secaoAtual === 'chat'` e `window.chat && String(window.chat.conversaId) === String(payload.conversationId)` e `document.visibilityState !== 'hidden'`, ignora (usuário já está lendo esta conversa agora).
- **Badge de não lidas (`#badgeNaoLidas`):**
  - Mantém `Set` de `conversationId`s não lidos na sessão (`_naoLidas`).
  - Ao receber notificação aceita: adiciona `String(payload.conversationId)` ao `Set` e atualiza `#badgeNaoLidas` (exibe número até `99+`; remove classe `hidden` quando `size > 0`, adiciona `hidden` quando `0`).
  - Expor `marcarComoLida(conversationId)` — chamado automaticamente em `chat.abrir(conversa)` e ao clicar em um toast; também chamado em `conversation:deleted`.
- **Formatação da prévia:**
  - Contato/título: usa `window.chatHelpers.getContactDisplay(payload.contact)` e `window.chatHelpers.renderAvatarHtml(...)`.
  - Selo discreto: `Business` (quando `contact.is_business`) ou `Grupo` (quando `is_group`).
  - Prévia da mensagem:
    - Se houver texto real (não placeholder vazio), usa o texto (truncado visualmente em 2 linhas com `line-clamp-2`).
    - Caso contrário, mapeia por `message.type`:
      - `image` → `📷 Foto`
      - `sticker` → `🎭 Figurinha`
      - `audio` → `message.ptt ? '🎤 Mensagem de voz' : '🎵 Áudio'`
      - `video` → `message.ptv ? '📹 Nota de vídeo' : (message.gif_playback ? '🎞️ GIF' : '🎬 Vídeo')`
      - `document` → `📄 ${media_name || 'Documento'}`
      - fallback → `Nova mensagem`
    - Em grupos com `sender_name`, prefixa `"{sender_name}: {prévia}"`.
- **Pilha de toasts (`#toastNotificacoes`):**
  - Container fixo no canto superior direito (`top: 4.75rem; right: 1.25rem; width: min(370px, calc(100vw - 1.5rem)); z-index: 60`).
  - **Deduplicação por conversa:** Se já existe um toast ativo para o mesmo `conversationId`, incrementa seu contador (`count += 1`), atualiza prévia/horário, reinicia o timer de `5500ms` e a barra de progresso, e move o elemento para o topo da pilha com pulso suave.
  - **Máximo de 4 toasts ativos:** Ao inserir um 5º de conversa diferente, dispensa o mais antigo com animação de saída.
  - **Auto-fechamento + pausa no hover:** Timer de `5500ms` pausado em `mouseenter` (congelando também a barra de progresso CSS) e retomado em `mouseleave` pelo tempo restante.
  - **Clique no toast:** Busca `GET /api/conversations/:id`, abre via `window.chat.abrir(res.conversation)`, chama `window.app.mostrarSecao('chat')`, marca conversa como lida e dispensa o toast. (Se retornar `403`/`404`, apenas dispensa o toast sem quebrar a tela.)
  - **Botão fechar (`✕`):** `event.stopPropagation()` + dispensa imediata com animação de saída.
- **Som discreto (Web Audio API):**
  - Desbloqueia/retoma `AudioContext` na primeira interação do usuário (`pointerdown`/`keydown`).
  - Quando `prefs.soundEnabled === true`, toca chime suave de 2 notas em onda senoidal (`587.33 Hz` por 75ms seguido de `880 Hz` por 120ms, ganho pico `0.07` com ataque rápido e decaimento exponencial).
  - Throttle de `1200ms` entre sons para evitar ruído em rajadas de mensagens.
- **Animação Dark + Blur + Transição Vertical (`public/css/style.css`):**
  - Superfície do toast (`.jc-toast`):
    - Fundo escuro translúcido: `rgba(17, 19, 24, 0.84)` com `backdrop-filter: blur(18px) saturate(145%)` (`-webkit-backdrop-filter` incluído).
    - Borda sutil `1px solid rgba(245, 245, 247, 0.12)` + leve brilho radial interno no topo em `--jc-roxo` (`#7138C8`) para atendimentos individuais e `--jc-azul` (`#2563EB`) para grupos, com `box-shadow: 0 18px 45px -12px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(113, 56, 200, 0.22)`.
  - **Entrada (`.jc-toast-enter` → `.jc-toast-visible`):**
    - Estado inicial: `opacity: 0; transform: translateY(-20px) scale(0.96); filter: blur(10px);`
    - Estado visível: `opacity: 1; transform: translateY(0) scale(1); filter: blur(0px);`
    - Transição: `380ms cubic-bezier(0.22, 1, 0.36, 1)`.
  - **Saída (`.jc-toast-leaving`):**
    - Estado final: `opacity: 0; transform: translateY(-14px) scale(0.96); filter: blur(8px);` + colapso suave de altura/margem (`280ms cubic-bezier(0.4, 0, 1, 1)`) antes de remover do DOM, para que os cards abaixo deslizem suavemente para cima.
  - **Barra de progresso (`.jc-toast-progress`):** Gradiente `#7138C8 → #2563EB` (`2px` de altura na base) animada via `scaleX(1 → 0)`, pausada com `.jc-toast-paused .jc-toast-progress { animation-play-state: paused; }`.
  - **Acessibilidade (`@media (prefers-reduced-motion: reduce)`):** Remove `translateY` e `filter: blur`, mantendo fade simples de opacidade.
- **Controle no Cabeçalho (`public/app.html`):**
  - Botão de sino `#btnNotifPrefs` ao lado de `#statusWA` com ponto indicador (roxo quando ativo, cinza quando mudo).
  - Popover dark glassmorphic `#popoverNotifPrefs` (fecha ao clicar fora ou `Escape`) contendo:
    - Toggle **Som de notificação** (`#notifToggleSound`)
    - Toggle **Notificar grupos** (`#notifToggleGroups`)
    - Botão discreto **Testar notificação** (dispara um toast de exemplo local + som se ativo).
  - `#badgeNaoLidas` clicável (leva para `Caixa de Atendimento`).

---

### 6.4 Frontend — Contatos: Perfil Completo (Drawer) + Envio Direto

#### Arquivos afetados
- `public/app.html` (seção `#secao-contatos`)
- `public/js/contacts.js`
- `public/css/style.css`

#### Mudanças na tela de Contatos
- **Ações na tabela `Contatos Individuais`:**
  - Botão **Enviar mensagem** (`onclick="contatos.enviarMensagemIdx(${idx})"`) — destaque discreto violeta/roxo.
  - Botão **Editar perfil** (`onclick="contatos.editarIdx(${idx})"`).
  - Substitui o antigo botão "Ver atendimentos" que apenas abria a aba Caixa.
- **Ações na tabela `Grupos` (dentro de Contatos):**
  - Botão **Editar perfil** (`onclick="contatos.editarGrupoIdx(${idx})"`).
  - Botão **Enviar mensagem** (`onclick="contatos.abrirGrupoIdx(${idx})"`).
- **Drawer lateral `#drawerPerfilContato` (substituindo `#modalContato`):**
  - Overlay escuro com `backdrop-blur-sm` (`#drawerPerfilContatoOverlay`) + drawer lateral direito dark (paridade visual com `#painelContato` do chat, classe `.contact-profile-drawer:not(.hidden)` com transição suave).
  - **Cabeçalho do drawer:** Título ("Perfil do Cliente" ou "Perfil do Grupo") + botão fechar (`✕`).
  - **Bloco de identidade:**
    - Avatar grande (`w-20 h-20`) renderizado com `chatHelpers.renderAvatarHtml`.
    - Título (nome/assunto) + selo `Business` ou `Grupo` + número formatado / contagem de participantes.
    - Botão **Atualizar foto do WhatsApp** (recarrega `/api/contacts/:id/avatar?refresh=1&v=<ts>`).
    - Se `is_business` e houver `business_name` ou `business_category`, exibe bloco informativo compacto (somente leitura) com selo **WhatsApp Business** e categoria.
    - **CTA principal no topo:** botão largo **Enviar mensagem** (`onclick="contatos.enviarMensagemDoDrawer()"`), que chama `enviarMensagemPorContato(id)`.
  - **Formulário completo (paridade com chat):**
    - Nome do contato (`#cEditNome` — em modo grupo, exibido como somente leitura com o `group_subject` oficial do WhatsApp e não enviado no `PUT`)
    - Telefone (`#cEditTelefone` — ocultado em modo grupo)
    - E-mail (`#cEditEmail` — ocultado em modo grupo)
    - Empresa / Referência (`#cEditEmpresa` — ocultado em modo grupo)
    - Departamento (`#cEditDepto`)
    - Anotações internas (`#cEditNotas`)
    - Botão **Salvar perfil e anotações** + mensagem inline `#drawerContatoMsg`.
  - Ao abrir o drawer, busca `GET /api/contacts/:id` e `GET /api/departments` em paralelo para exibir dados sempre atualizados (incluindo `business_name`, `business_category`, `anotacoes` recentes).
- **Fluxo de `enviarMensagemPorContato(contactId)`:**
  - Chama `POST /api/conversations/open` com `{ contact_id: contactId }`.
  - Se sucesso: fecha o drawer (se aberto), executa `await window.chat.abrir(res.conversation)`, chama `window.app.mostrarSecao('chat')`, e foca `#inputMsg` para digitar imediatamente.
  - Se erro (ex.: `403` conversa em outro setor), exibe mensagem amigável sem quebrar o estado da tela.

---

### 6.5 Backups — Exclusão de Backup Local

- **Backend (`src/routes/backup.js`):** Novo endpoint `DELETE /api/backup/:filename` protegido por `authorize('backup.manage')`. Valida `isSafeFilename(filename)` e extensão `.zip` (`400 nome_invalido`), valida `path.dirname(filePath) === resolvedBackupDir`, retorna `404 nao_encontrado` se ausente, remove o arquivo via `fs.unlinkSync`, grava auditoria `DELETE_BACKUP` (best-effort) e retorna `{ error: null, message: 'Backup excluído com sucesso.', deleted: filename }`.
- **Frontend (`public/js/backup.js`):** Botão **Excluir** em estilo destrutivo sutil dark em cada item de `#listaBackups` usando handler por índice (`backup.excluirIdx(idx)`), confirmação via `confirm(...)`, chamada `DELETE /api/backup/${encodeURIComponent(nome)}`, feedback em `#backupMsg` e recarga da lista.

---

## 7. O que Fica a Cargo do Implementador

- Escolha exata das frequências/durações finas do chime Web Audio (mantendo som discreto, curto e não intrusivo).
- Detalhes exatos de espaçamento, ícones SVG inline e responsividade mobile do popover de preferências e do drawer em telas `< 640px`.
- Estrutura interna de mocks nos testes unitários seguindo os padrões já usados em `tests/unit/`.

---

## 8. Plano de Verificação e Testes

1. **Testes unitários de backend** (`tests/unit/notifications-and-open-conversation.test.js`):
   - `emitNotificationForConversation`: valida RBAC completo (admin, supervisor, atendente próprio, atendente pendente mesmo setor, bloqueio de outro setor/outro atendente, grupos compartilhados).
   - `wa.js` `handleIncomingMessage`: emite `notification:message` em mensagens recebidas (individual e grupo), ignora `fromMe: true`, usa o departamento atualizado após automação `route_department`.
   - `POST /api/conversations/open`: reabre conversa existente quando autorizado, auto-atribui conversa `pendente` sem responsável ao solicitante (`em_atendimento`, `bot_paused: true`, emite `conversation:assigned`), retorna `403` quando aberta em outro setor/atendente, cria nova conversa individual com `assigned_user_id: req.user.id`, `status: 'em_atendimento'`, `bot_paused: true`, funciona para grupos e mantém `POST /api/conversations/group` íntegro.
   - `db.js`: garante `contacts.edit` em `atendentePerms` e migração aditiva idempotente em `seedRolesAndPermissions`.
2. **Testes de segurança e comportamento frontend** (`tests/unit/frontend-safety.test.js`):
   - `notifications.js`: escape XSS em nome/mensagem, supressão na conversa ativa, respeito a `notifyGroups: false`, deduplicação/incremento para mesma conversa, limite de 4 toasts, atualização e limpeza de `#badgeNaoLidas`, persistência em `localStorage`.
   - `contacts.js`: ausência de interpolação de `.id` em `onclick`, abertura do drawer com dados completos, salvamento `PUT /api/contacts/:id`, abertura de chat via `POST /api/conversations/open`.
   - CSS: validação de `:not(.hidden)` em classes com `display: flex`/`grid`.
3. **Qualidade geral:** `npm.cmd run check` (0 erros) e `npm.cmd test` (100% aprovado).
