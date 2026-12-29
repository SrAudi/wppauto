# Design — IA Humanizada (Copiloto Multimodal com Google Gemini Flash)

**Data:** 2026-12-27
**Projeto:** Central de Atendimentos JC (`wpp-helpdesk`)
**Status:** Aguardando aprovação do usuário

---

## 1. Intenção e Porquê

Ativar a seção **IA Humanizada** no WPPweb como um **Copiloto de Atendimento Multimodal** alimentado pelo **Google Gemini Flash** (API REST oficial `v1beta`), funcionando de maneira unificada nos 4 canais existentes (**WhatsApp**, **Instagram Direct**, **Facebook Messenger** e **OLX Chat**).

O Copiloto atua **100% sob demanda**: ele nunca envia mensagens automaticamente ao cliente. O atendente clica quando quiser ajuda para gerar uma resposta natural, humanizar um rascunho curto ou resumir uma conversa longa — inclusive entendendo **áudios e imagens** enviados pelo cliente. Isso entrega produtividade imediata, tom de voz consistente, zero risco de alucinação enviada sem revisão, zero risco extra de bloqueio no WhatsApp e consumo mínimo da API (ideal para o plano gratuito/econômico do Gemini).

---

## 2. Objetivos, Não-Objetivos e Anti-Objetivos

### Objetivos
- **Configuração amigável para leigo** na aba **IA Humanizada**, incluindo passo a passo visual para gerar a API Key gratuita no Google AI Studio (`aistudio.google.com/apikey`) e botão de **Testar Conexão**.
- **Personalização completa:** nome da empresa, tom de voz padrão (`acolhedor`, `profissional`, `direto`, `vendedor`), regras/restrições adicionais, base de conhecimento (FAQ, produtos, horários, políticas) e toggle para análise multimodal (áudio/foto).
- **Área de Teste integrada:** permite ao administrador simular uma mensagem de cliente direto na tela **IA Humanizada** para calibrar o tom e o FAQ antes de usar em atendimentos reais.
- **Copiloto direto no Chat** (WhatsApp, Instagram, Facebook e OLX) com 3 ações em um clique:
  1. **Sugerir resposta:** lê as últimas mensagens, dados/anotações do perfil do cliente, canal e (quando ativo) áudios/imagens recentes para redigir uma resposta humanizada pronta para revisão.
  2. **Humanizar rascunho:** transforma um texto curto/seco digitado no campo do chat em uma resposta cordial e clara mantendo a intenção original.
  3. **Resumir conversa:** gera um resumo objetivo em tópicos (assunto, o que já foi combinado e próximo passo) — útil ao assumir conversas transferidas.
- **Zero nova dependência pesada npm:** integração via `fetch` nativo do Node.js contra a REST API oficial do Gemini.

### Não-Objetivos
- Envio automático de mensagens pela IA sem aprovação do atendente (modo autônomo fica fora deste escopo).
- Integração com outros provedores (Ollama, Groq, OpenAI) nesta entrega (arquitetura modular permite expansão futura).
- Persistência de histórico de sugestões da IA no Firestore (sugestões são efêmeras na sessão do chat).
- Análise de vídeos longos ou PDFs pesados (apenas `audio/*` e `image/*` dentro do limite seguro).

### Anti-Objetivos
- **Nunca** enviar mensagens automaticamente ao cliente a partir do Copiloto.
- **Nunca** expor `api_key` do Gemini em respostas HTTP, frontend, logs de erro ou backup ZIP (`channel_configs` já está fora de `COLLECTIONS`).
- **Nunca** introduzir índices compostos no Firestore (manter no máximo 1 `.where()` simples por consulta).
- **Nunca** alterar `src/wa.js`, `src/utils/wa-send.js` ou o isolamento dos canais existentes.

---

## 3. Abordagens Consideradas

### Abordagem A — Copiloto Enxuto (Texto sob demanda)
- Apenas configuração de chave/persona/FAQ + botão de sugerir resposta textual no chat.
- *Trade-off:* Mais rápido de implementar, mas desperdiça o maior diferencial do Gemini Flash (compreensão nativa de áudios e imagens enviados por clientes) e não oferece resumo de conversa nem área de teste na tela de configuração.

### Abordagem B — Copiloto Completo Multimodal *(Escolhida pelo usuário)*
- Inclui toda a base da Abordagem A **+** leitura segura de áudios e imagens recentes da conversa, 3 ações rápidas no chat (*Sugerir resposta*, *Humanizar rascunho*, *Resumir conversa*), guia para leigos e área de teste integrada na aba **IA Humanizada**.
- *Trade-off:* Escopo moderadamente maior (leitura segura de mídia local em base64 com limites rígidos + 3 prompts especializados), mantendo 100% de execução sob demanda e zero impacto no fluxo atual de envio.

---

## 4. Arquitetura Técnica

### 4.1 Persistência e Permissões (`src/db.js`)
- **Documento de configuração:** reutiliza `db.channelConfigs` (coleção `channel_configs`, já excluída do backup ZIP `COLLECTIONS`), usando o documento `channel_configs/gemini_copilot`:
  ```js
  {
    enabled: false,
    api_key: '',                 // nunca retornada em texto plano ao frontend
    model: 'gemini-2.5-flash',   // whitelist: gemini-2.5-flash, gemini-2.5-flash-lite, gemini-2.0-flash
    company_name: '',
    tone: 'acolhedor',           // acolhedor | profissional | direto | vendedor
    custom_instructions: '',     // ex: "Nunca invente preços; use emojis com moderação"
    knowledge_base: '',          // FAQ, catálogo, horários, políticas (até 12.000 caracteres)
    include_media: true,         // envia áudios/imagens recentes como inlineData
    max_history_messages: 15,    // clamp 5..30
    updated_at: 0,
    updated_by: null,
  }
  ```
- **Permissões aditivas:**
  - `ai.use` (`modulo: 'ia'`): concedida a `admin`, `supervisor` e `atendente` — permite consultar `/api/ai/status` e chamar `/api/ai/suggest`. Incluir `'ai.use'` em `roleAdditiveMigrations` dentro de `seedRolesAndPermissions()` para que bancos já inicializados recebam a permissão automaticamente no `init()`.
  - `ai.manage` (`modulo: 'ia'`): concedida a `admin` — permite ler/salvar `/api/ai/config`, testar conexão e testar prompt.
  - *Nota de testes:* atualizar contagens esperadas em `tests/unit/db-layer.test.js` (`35` permissões totais, `19` supervisor, `17` atendente).

### 4.2 Serviço Gemini (`src/services/gemini-copilot.js`)
- **Endpoint oficial:** `POST https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent` com header `x-goog-api-key: ${apiKey}` (nunca na query string da URL, evitando vazamento em logs de proxy/rede).
- **Timeout e injeção para testes:** timeout de `25000 ms` via `AbortController`; aceita `fetchImpl` injetável para testes unitários 100% offline.
- **Modelos suportados (whitelist validada em todas as rotas, incluindo `/test-connection` e `/test-prompt`):**
  - `gemini-2.5-flash` (padrão recomendado)
  - `gemini-2.5-flash-lite` (mais rápido e econômico)
  - `gemini-2.0-flash` (compatibilidade)
- **Multimodalidade segura (`readMediaInlineParts`):**
  - Quando `include_media` está ativo, seleciona no máximo os **2 anexos mais recentes** das mensagens da conversa com `media_path` e MIME normalizado (`String(media_mime).split(';')[0].trim().toLowerCase()`, lidando com valores como `audio/ogg; codecs=opus`) presente na whitelist (`audio/ogg`, `audio/mpeg`, `audio/mp4`, `audio/wav`, `audio/webm`, `image/jpeg`, `image/png`, `image/webp`).
  - Resolve o arquivo seguindo o padrão de `extractSafeUploadFilename` (`src/routes/conversations.js`): remove querystring/hash, valida prefixo `/api/uploads/`, aplica `decodeURIComponent`, bloqueia `..`, `/`, `\`, `\0`, e garante `path.dirname(resolved) === path.resolve(UPLOADS_DIR)`. Valida tamanho máximo de **4 MB** por arquivo antes de converter para `inline_data` (`{ mime_type, data }`).
  - Se o arquivo não existir ou ultrapassar 4 MB, ignora silenciosamente sem falhar a geração textual.
- **Construção de Prompt e Proteção:**
  - `systemInstruction` define claramente: papel de copiloto de atendimento em português do Brasil, nome da empresa, tom de voz, regras personalizadas, base de conhecimento e diretriz anti-alucinação ("nunca invente preços, prazos ou políticas que não estejam na base de conhecimento; quando faltar informação, formule uma resposta educada pedindo um instante ou mais detalhes").
  - Contexto da conversa delimitado em texto estruturado (canal, nome do cliente, anotações do perfil, título do anúncio OLX se houver, últimas `N` mensagens rotuladas como `[Cliente]` e `[Atendente]`).
  - **3 modos:**
    - `suggest`: retorna apenas o texto pronto para o atendente enviar ao cliente (sem aspas, sem prefácios como "Aqui está a sugestão:").
    - `humanize`: recebe `draft` (obrigatório, até 2000 caracteres) e reescreve no tom escolhido preservando integralmente os fatos/valores do rascunho.
    - `summarize`: retorna resumo estruturado curto (3 a 5 bullets: Assunto, Pontos principais, Próximo passo sugerido).
- **Mapeamento de erros amigáveis em PT-BR:**
  - `400` / `401` / `403` → `"Chave da API Gemini inválida ou sem permissão. Verifique em IA Humanizada."`
  - `429` → `"Limite temporário do plano Gemini atingido. Aguarde alguns segundos e tente novamente."`
  - `404` → `"Modelo Gemini selecionado indisponível. Selecione outro modelo em IA Humanizada."`
  - `AbortError` → `"Tempo limite esgotado ao consultar o Gemini. Tente novamente."`

### 4.3 Rotas HTTP (`src/routes/ai-copilot.js`)
Montada em `src/server.js` em `/api/ai` (usando `authenticate` e `authorize` de `src/middleware/auth.js`):
- `GET /api/ai/status` (`authorize('ai.use')`): retorna `{ enabled, configured, model, tone, include_media }`.
- `GET /api/ai/config` (`authorize('ai.manage')`): retorna configuração sanitizada (`has_api_key`, `api_key_masked` ex: `AIza••••9xQ2`, sem `api_key` crua).
- `PUT /api/ai/config` (`authorize('ai.manage')`): valida campos e whitelist de `model`; como `db.channelConfigs.set()` faz merge com o documento anterior, omite `api_key` quando vier vazia (preservando a atual) e envia `api_key: ''` se `clear_api_key === true`. Registra em `db.auditLogs.create(...)` dentro de `try/catch`.
- `POST /api/ai/test-connection` (`authorize('ai.manage')`): valida `model` contra a whitelist e testa a chave (enviada no body ou salva) com uma chamada mínima ao Gemini; retorna `{ ok, model, latency_ms, message }`.
- `POST /api/ai/test-prompt` (`authorize('ai.manage')`): valida `model` contra a whitelist e executa `suggest` com uma mensagem simulada de cliente usando a configuração atual (ou overrides temporários do formulário) para validação na tela.
- `POST /api/ai/suggest` (`authorize('ai.use')`):
  - Body: `{ conversation_id, mode: 'suggest' | 'humanize' | 'summarize', draft?, tone? }`.
  - Carrega a conversa via `db.conversations.getByIdWithRelations(conversation_id)` e valida permissão usando exatamente a mesma regra `podeVerConversa(req.user, conv)` de `src/routes/conversations.js` (admin `cargo_nivel >= 3` vê todas; supervisor `cargo_nivel >= 2` vê seu departamento, atribuídas ou grupos WA; atendente vê atribuídas, grupos WA ou pendentes do seu departamento).
  - Carrega histórico recente via `db.messages.listByConversationWithUsers(conversation_id)`, config do copiloto e chama o serviço Gemini.
  - Retorna `{ ok: true, mode, text, model, used_media_count, latency_ms }`.

### 4.4 Frontend
1. **Menu lateral e SPA (`public/app.html` + `public/js/app.js`):**
   - Em `#nav-ia-humanizada`, trocar o badge estático `Em breve` por `<span id="badgeMenuIA" class="badge-ia-gemini">Gemini</span>` (mostrando visual discreto roxo/azul).
   - Registrar `<script src="/js/ai-copilot.js"></script>` em `public/app.html` e despachar `id === 'ia-humanizada'` em `app.mostrarSecao(id)` (`public/js/app.js`).
   - Como `GET /api/auth/me` retorna `cargo_nivel` (sem array `permissions`), o frontend usa `cargo_nivel >= 3` para exibir o formulário de configuração completa (e exibe apenas visão resumida informativa para supervisores/atendentes, além da proteção real via `403` no backend).
2. **Aba IA Humanizada (`#secao-ia-humanizada` + `public/js/ai-copilot.js`):**
   - **Card 1 — Guia Rápido para Leigos (colapsável):** 4 passos numerados com link direto para `https://aistudio.google.com/apikey` explicando como criar a chave gratuita, colar no sistema e testar.
   - **Card 2 — Conexão Gemini Flash:** toggle `Ativar Copiloto no Chat`, input `API Key` (tipo password com indicador `Chave salva: AIza••••xxxx`), seletor de modelo, botão **Testar Conexão** e botão **Salvar Configurações**.
   - **Card 3 — Persona & Base de Conhecimento:** Nome da empresa, Tom de voz padrão, toggle `Analisar áudios e fotos recentes do cliente`, Instruções personalizadas e textarea `Base de Conhecimento (FAQ, serviços, horários e políticas)`.
   - **Card 4 — Testar Copiloto Agora:** input para digitar uma pergunta fictícia de cliente + botão **Gerar resposta de teste** exibindo o resultado e o tempo de resposta.
3. **Copiloto no Chat (`public/app.html` + `public/js/chat.js` + `public/js/ai-copilot.js`):**
   - Botão ✨ (`#btnCopilotoIA`) em `#composerNormal` logo após `#btnRapido`.
   - Painel `#painelCopilotoIA` acima do compositor (coordenado com `chat.fecharPopovers()`, `abrir()` e `_sairDaConversaAtual()` para fechar automaticamente ao trocar/sair da conversa ou abrir outros popovers):
     - Header com título `Copiloto Gemini Flash`, seletor rápido de tom e botão fechar.
     - 3 botões de ação: **✨ Sugerir resposta**, **🪄 Humanizar meu texto**, **📋 Resumir conversa**.
     - Área de resposta com estado de carregamento, selo opcional `Analisou N mídia(s)` e ações:
       - Nos modos `suggest` e `humanize`: **Usar no campo** (coloca no `#inputMsg`, normalizando quebras de linha em espaço para o `<input type="text">`, atualiza o botão Enviar e foca o input), **Regerar** e **Copiar**.
       - No modo `summarize`: exibe os tópicos com quebra de linha preservada e oferece **Copiar** e **Regerar** (sem "Usar no campo", para não colar resumo interno por engano na mensagem do cliente).
     - Se o Copiloto não estiver configurado/ativado, exibe aviso amigável com botão para abrir **IA Humanizada** (para admins).
4. **Aba Suporte (`public/js/support.js`):**
   - Adicionar um cartão/seção rápida mencionando o guia da **IA Humanizada (Gemini Flash)** com botão de atalho para a aba.

---

## 5. Decisões Tomadas pelo Arquiteto (para validação)

1. **API REST nativa (`fetch`)** em vez de instalar `@google/genai` — mantém o `package.json` leve, evita problemas de ESM/CommonJS no projeto e facilita mocks nos testes unitários.
2. **Chave via header `x-goog-api-key`** — mais seguro do que `?key=...` na URL.
3. **Limite multimodal de 2 anexos / 4 MB por arquivo** — protege memória do servidor e mantém respostas rápidas no chat.
4. **Armazenamento em `channel_configs/gemini_copilot`** — reaproveita a coleção já isolada do backup ZIP e testada pelos canais externos.

---

## 6. Estratégia de Verificação e Testes

- **Novos testes unitários (`tests/unit/ai-copilot.test.js`):**
  - Construção de prompts nos 3 modos (`suggest`, `humanize`, `summarize`) com contexto de canal, contato e anotações.
  - Leitura multimodal segura (anexa `image/png` e `audio/ogg` válidos, bloqueia path traversal, ignora arquivos > 4 MB ou MIME não suportado).
  - Mapeamento de erros HTTP do Gemini (401/403, 429, 404, timeout).
  - Mascaramento de `api_key` e preservação de chave ao salvar config sem alterar a senha.
  - Verificação estrutural de rotas/permissões (`ai.use`, `ai.manage`) e presença dos elementos no frontend.
- **Regressão completa:** `npm.cmd run check` e `npm.cmd test` passando 100% sem quebrar nenhum dos 154 testes existentes.
