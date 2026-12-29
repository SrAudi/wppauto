# PLANO MVP — Central de Atendimentos JC (WPP Helpdesk)

**Versão:** 2.0 (Migração Firebase Auth + Cloud Firestore concluída)  
**Data:** 2026-12-23  
**Projeto Firebase:** `jcatendimento`

---

## 1. Objetivo

Plataforma de atendimento multiusuário para **uma única conta WhatsApp**, executada localmente na máquina Windows do cliente com **Firebase Authentication** (identidade e senhas) e **Cloud Firestore** (persistência principal das 10 coleções), preservando anexos (`data/uploads/`), sessão Baileys (`data/wpa-session/`) e backups `.zip` (`data/backups/`) em disco local.

---

## 2. Escopo entregue

| # | Funcionalidade | Status |
|---|----------------|--------|
| 1 | Login/logout via Firebase Authentication (`signInWithEmailAndPassword` → Session Cookie `httpOnly` + Bearer ID Token) | Entregue |
| 2 | CRUD de usuários sincronizado entre Firebase Auth e Firestore (com rollback, bloqueio de auto-elevação e revogação de tokens) | Entregue |
| 3 | Cargos (`admin`, `supervisor`, `atendente`) e 24 permissões granulares (RBAC no Express e Socket.IO) | Entregue |
| 4 | Departamentos (seed padrão `'atendimento'`) | Entregue |
| 5 | Caixa compartilhada com busca e filtros por status (`pendente`, `em_atendimento`, `aguardando_cliente`, `resolvida`) | Entregue |
| 6 | Contatos e conversas persistidos no Cloud Firestore (`jcatendimento`) | Entregue |
| 7 | Atribuição e transferência transacionais (`firestore.runTransaction` + `conversation_assignment_history`) | Entregue |
| 8 | Envio e recebimento de mensagens via Baileys em tempo real (Socket.IO) | Entregue |
| 9 | Autoria de cada mensagem enviada vinculada ao `uid` do atendente | Entregue |
| 10 | Estratégia de queries com índices de campo único (zero índices compostos manuais) | Entregue |
| 11 | Importação de histórico de chat do WhatsApp (`.txt`) | Entregue |
| 12 | Upload e download autenticado de anexos (Multer + `data/uploads/`) | Entregue |
| 13 | Respostas rápidas (próprias, do departamento e compartilhadas) | Entregue |
| 14 | Auditoria (`audit_logs`) com redação de campos de senha | Entregue |
| 15 | Dashboard administrativo (conversas por status, mensagens 24h, atendentes ativos, status WA) | Entregue |
| 16 | Backup e restauração `.zip` (`firestore-backup.json` + `uploads/` + `wpa-session/`, rejeita SQLite legado) | Entregue |
| 17 | Verificação de sintaxe automatizada (`scripts/check-syntax.js`) e testes unitários (`node --test`) | Entregue |

---

## 3. Fora do escopo atual

- Migração de dados históricos do antigo `data/database.sqlite` (continha apenas o seed inicial).
- Migração de `data/uploads/` para Firebase Storage ou de `data/wpa-session/` para a nuvem.
- Acesso direto do navegador ao Cloud Firestore.
- Múltiplas contas WhatsApp simultâneas ou multi-tenant.
- Login social (Google/OAuth) ou cadastro público aberto.
- Reescrita do frontend para SPA framework (React/Vue).
- Chatbot / IA / webhooks externos.

---

## 4. Stack adotada

| Camada | Tecnologia |
|--------|------------|
| Runtime / Backend | Node.js (CommonJS) |
| API REST | Express |
| WhatsApp | `@whiskeysockets/baileys` (sessão local em `data/wpa-session/`) |
| Autenticação | Firebase Authentication (E-mail/senha) + Session Cookie `httpOnly` + Bearer ID Token |
| Banco de dados | Cloud Firestore (`jcatendimento`, 10 coleções) |
| SDK Web (cliente) | `firebase` (`src/client/firebase-init.js` empacotado com `esbuild` em `public/js/firebase-bundle.js`, `getAnalytics` protegido por `isSupported()`) |
| SDK Servidor | `firebase-admin` v14 modular (`src/firebase-admin.js`, credencial `data/firebase-service-account.json`) |
| Tempo real | Socket.IO autenticado |
| Frontend | HTML, CSS e JavaScript puro + Tailwind CSS (CDN) |
| Uploads | Multer (`data/uploads/`) |
| Backup | JSZip (`firestore-backup.json` + `uploads/` + `wpa-session/`) |

---

## 5. Riscos e mitigações

| Risco | Mitigação |
|-------|-----------|
| Baileys não oficial (possível bloqueio de linha) | Utilizar número secundário e documentar o risco |
| Exposição da chave de Service Account | `data/firebase-service-account.json` e `*firebase-adminsdk*.json` no `.gitignore`, fora de `public/` |
| Índices compostos ausentes no Firestore | Consultas limitadas a 1 filtro ou 1 ordenação simples; joins/filtros compostos em memória |
| IDs string do Firestore quebrando handlers no frontend | Handlers escapados/entre aspas e remoção de `parseInt` em IDs |
| Vazamento de senhas em logs de auditoria | `sanitizeAuditDetails()` remove `senha`, `password`, `senha_hash` e `passwordhash` |
| Restauração de backup sem contas no Auth | Backup reconcilia `displayName`/`disabled` de contas existentes (best-effort) e preserva o admin atual |

---

## 6. Critérios de aceite

- [x] `npm.cmd run build:client` gera `public/js/firebase-bundle.js` sem erros
- [x] `npm.cmd run check` verifica todos os arquivos `.js` (CJS/ESM) e scripts inline HTML com 0 erros
- [x] `npm.cmd test` executa e aprova toda a suíte unitária em `tests/unit/*.test.js`
- [x] Autenticação real contra Firebase Authentication (`jcatendimento`) + criação de cookie `wpp_session` em `/api/auth/session`
- [x] CRUD e estatísticas reais contra Cloud Firestore (`jcatendimento`)
- [x] Documentação (`README.md` e `docs/*.md`) atualizada para a stack Firebase
- [ ] Validação manual em rede local com número WhatsApp real conectado via QR Code
