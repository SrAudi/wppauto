# Central de Atendimentos JC (WPP Helpdesk)

Plataforma local de atendimento multiusuário para **uma única conta WhatsApp**, executada na máquina Windows do cliente com **Firebase Authentication** e **Cloud Firestore**.

> **Status:** Migrado para Firebase Authentication + Cloud Firestore com chaves e segredos centralizados via `.env`.  
> **Stack:** Node.js · Express · Socket.IO · Baileys · Firebase Authentication · Cloud Firestore · SDK Web `firebase` (`esbuild`) · `firebase-admin` v14 modular · Google Gemini Flash · Multer · JSZip · HTML/JS puro · Tailwind CSS (CDN).

---

## Índice

1. [Pré-requisitos](#1-pré-requisitos)
2. [Instalação e configuração do Firebase](#2-instalação-e-configuração-do-firebase)
3. [Variáveis de ambiente (`.env`)](#3-variáveis-de-ambiente-env)
4. [Como iniciar, verificar e parar](#4-como-iniciar-verificar-e-parar)
5. [Acesso na rede local (LAN)](#5-acesso-na-rede-local-lan)
6. [Credenciais iniciais](#6-credenciais-iniciais)
7. [Primeira execução — conectar o WhatsApp](#7-primeira-execução--conectar-o-whatsapp)
8. [Funcionalidades implementadas](#8-funcionalidades-implementadas)
9. [Estrutura de pastas](#9-estrutura-de-pastas)
10. [Backup e restauração](#10-backup-e-restauração)
11. [Segurança e firewall](#11-segurança-e-firewall)
12. [Verificação e testes](#12-verificação-e-testes)
13. [Limitações e riscos](#13-limitações-e-riscos)
14. [Solução de problemas](#14-solução-de-problemas)

---

## 1. Pré-requisitos

- **Windows 10 ou 11**
- **Node.js LTS** instalado (https://nodejs.org/ ou `winget install OpenJS.NodeJS.LTS`)
- Projeto Firebase com **Authentication (E-mail/senha)** e **Cloud Firestore** habilitados
- Arquivo JSON de **Service Account** do seu projeto Firebase
- Uma linha de telefone com WhatsApp (número secundário recomendado — veja [Limitações e riscos](#13-limitações-e-riscos))
- Acesso à internet para comunicação com Firebase, WhatsApp (Baileys), `npm.cmd install` e carregamento do Tailwind CSS via CDN

> No PowerShell do Windows com política de execução restrita para `.ps1`, use sempre `npm.cmd` em vez de `npm`.

---

## 2. Instalação e configuração do Firebase

1. Copie a pasta `WPPweb` para o local desejado (ex.: `C:\Users\Sraudi\Desktop\WPPweb`).
2. Instale as dependências:
   ```powershell
   npm.cmd install
   ```
3. Baixe a chave privada da **Conta de Serviço** do Firebase:
   - Acesse o Console do Firebase do seu projeto → **Configurações do projeto** → **Contas de serviço** → **Gerar nova chave privada**.
   - Salve o arquivo baixado em **`data/firebase-service-account.json`** (este caminho é ignorado pelo `.gitignore`).
   - **Nunca** versione essa chave no Git nem a coloque dentro de `public/`.
4. Configure o arquivo **`.env`** copiando `.env.example` e preenchendo `FIREBASE_PROJECT_ID`, `FIREBASE_WEB_*` (API Key, Auth Domain, App ID, etc.) e `GEMINI_API_KEY` (opcional).
5. Gere o bundle cliente do SDK Web `firebase` (usado em `public/login.html` e `public/app.html`):
   ```powershell
   npm.cmd run build:client
   ```
   O `esbuild` empacota `src/client/firebase-init.js` em `public/js/firebase-bundle.js` sem chaves fixas — a configuração pública do SDK Web é carregada dinamicamente via `GET /api/auth/firebase-config` a partir das variáveis `FIREBASE_WEB_*` do `.env`.

Consulte detalhes completos em [docs/INSTALACAO.md](docs/INSTALACAO.md).

---

## 3. Variáveis de ambiente (`.env`)

Copie `.env.example` para `.env` e ajuste conforme necessário:

```env
NODE_ENV=development
PORT=3000
HOST=0.0.0.0
CORS_ORIGIN=*

# Firebase Admin (Backend)
FIREBASE_PROJECT_ID=seu-projeto-firebase
FIREBASE_SERVICE_ACCOUNT_PATH=data/firebase-service-account.json
FIREBASE_DATABASE_ID=

# Firebase Web SDK (Frontend carregado via GET /api/auth/firebase-config)
FIREBASE_WEB_API_KEY=SUA_FIREBASE_WEB_API_KEY
FIREBASE_WEB_AUTH_DOMAIN=seu-projeto-firebase.firebaseapp.com
FIREBASE_WEB_PROJECT_ID=seu-projeto-firebase
FIREBASE_WEB_STORAGE_BUCKET=seu-projeto-firebase.firebasestorage.app
FIREBASE_WEB_MESSAGING_SENDER_ID=000000000000
FIREBASE_WEB_APP_ID=1:000000000000:web:0000000000000000000000
FIREBASE_WEB_MEASUREMENT_ID=

# Admin inicial (seed automático idempotente)
SEED_ADMIN_EMAIL=admin@suaempresa.local
SEED_ADMIN_PASSWORD=DEFINA_UMA_SENHA_FORTE_AQUI
SEED_ADMIN_NAME=Administrador

# Sessão (Firebase Session Cookie httpOnly)
SESSION_COOKIE_NAME=wpp_session
SESSION_EXPIRES_DAYS=7
SESSION_COOKIE_SECURE=

# Uploads (Multer -> data/uploads/)
MAX_UPLOAD_MB=10
UPLOAD_ALLOWED_EXTENSIONS=jpg,jpeg,png,webp,gif,pdf,doc,docx,xls,xlsx,ppt,pptx,csv,mp3,ogg,m4a,wav,webm,mp4,zip,txt

# IA Humanizada (Google Gemini Flash — opcional via .env)
GEMINI_API_KEY=
GEMINI_MODEL=gemini-3.5-flash-lite
```

Variáveis opcionais adicionais suportadas pelo código (veja `.env.example` completo):
- `FIREBASE_SERVICE_ACCOUNT_JSON`: JSON inline da Service Account (tem prioridade sobre o arquivo em disco).
- `GOOGLE_APPLICATION_CREDENTIALS`: fallback padrão do SDK Google se não houver `FIREBASE_SERVICE_ACCOUNT_JSON`, `FIREBASE_SERVICE_ACCOUNT_PATH` nem `data/firebase-service-account.json`.
- `IG_*`, `FB_*`, `OLX_*`: tokens e segredos opcionais de Instagram Direct, Facebook Messenger e OLX Chat.

> A validade da sessão (`SESSION_EXPIRES_DAYS`) é limitada entre **1 e 14 dias** pelo backend (padrão: **7 dias**).

---

## 4. Como iniciar, verificar e parar

### Build, verificação de sintaxe e testes unitários
```powershell
npm.cmd run build:client
npm.cmd run check
npm.cmd test
```

### Iniciar
Dê duplo-clique em **`start.bat`** (ele instala dependências se necessário e gera `public\js\firebase-bundle.js` caso ausente), ou execute:
```powershell
npm.cmd start
```
O servidor escuta em `0.0.0.0:3000` (configurável via `HOST` e `PORT`).

### Parar
- Pressione **Ctrl+C** no terminal do servidor, **ou**
- Execute **`stop.bat`**.

---

## 5. Acesso na rede local (LAN)

Outros computadores da mesma rede acessam pelo IP local da máquina servidor:

```text
http://<IP-DO-SERVIDOR>:3000
```

- Recomenda-se IP estático (ou reserva de DHCP) no servidor.
- No Firewall do Windows, permita entrada em **TCP 3000** apenas para **Rede privada**.
- **Não abra portas no roteador** e **não exponha o sistema à internet**.

---

## 6. Credenciais iniciais

No primeiro boot (`db.init()`), se não houver nenhum administrador ativo na coleção `users` do Firestore (e o e-mail configurado não existir na coleção), o servidor vincula ou cria automaticamente a conta inicial no Firebase Authentication e o perfil correspondente em `users/{uid}`:

| Campo | Variável de ambiente (`.env`) |
|-------|-------------------------------|
| Email | `SEED_ADMIN_EMAIL` |
| Senha | `SEED_ADMIN_PASSWORD` (obrigatória para primeiro boot previsível; caso ausente, gera senha aleatória) |

> Altere a senha do administrador imediatamente após o primeiro login pela tela **Perfil** (ou via Firebase Console). Em produção, defina valores fortes no `.env` antes do primeiro boot.

---

## 7. Primeira execução — conectar o WhatsApp

1. Inicie o servidor (`start.bat` ou `npm.cmd start`).
2. Acesse `http://localhost:3000` e faça login como administrador.
3. Vá ao menu **WhatsApp** e clique em **Conectar** (se não houver sessão ativa).
4. Escaneie o **QR Code** no aplicativo WhatsApp do celular (**Dispositivos conectados → Conectar dispositivo**).
5. O status muda para **Conectado** e a sessão permanece em `data/wpa-session/` para reconexão automática.

---

## 8. Funcionalidades implementadas

1. **Autenticação Firebase (E-mail/senha):** login no cliente via `window.firebaseClient.signIn()`, troca de `idToken` por **Firebase Session Cookie** `httpOnly` (`wpp_session`, 7 dias) em `POST /api/auth/session`, suporte a `Authorization: Bearer <idToken>` e logout com revogação de refresh tokens (`POST /api/auth/logout`).
2. **Gestão de usuários (`users`):** criação sincronizada entre Firebase Auth e Firestore (com rollback no Auth em caso de falha no Firestore), atualização sincronizada (`displayName`, `email`, `password`, `disabled`), bloqueio de auto-elevação de privilégios para não-admins editando o próprio perfil, desativação lógica com revogação de tokens e impedimento de autodesativação.
3. **RBAC granular:** 3 cargos (`admin`, `supervisor`, `atendente`) e 24 permissões aplicadas no backend (`src/middleware/auth.js`) e no Socket.IO (`src/sockets/index.js`).
4. **Caixa compartilhada:** contatos, conversas, busca, filtros por status (`pendente`, `em_atendimento`, `aguardando_cliente`, `resolvida`).
5. **Atribuição transacional:** assumir, atribuir e transferir conversas via `firestore.runTransaction`, gravando atomicamente `conversation_assignment_history`.
6. **Envio e recebimento WhatsApp (Baileys):** mensagens em tempo real (Socket.IO) com autoria do atendente e rastreamento de status (`enviado`, `entregue`, `lido`, `erro`).
7. **Anexos (Multer):** upload e armazenamento local em `data/uploads/`, servidos apenas via rota autenticada `/api/uploads/:filename` com proteção contra path traversal.
8. **Persistência Cloud Firestore:** coleções com IDs string/UID e queries compatíveis com índices de campo único (zero índices compostos manuais).
9. **Importação de histórico `.txt`:** importação de exportação de conversa do WhatsApp via `POST /api/contacts/import`.
10. **Respostas rápidas:** próprias, do departamento e compartilhadas.
11. **Auditoria (`audit_logs`):** registro de ações sensíveis com sanitização de campos de senha (`senha`, `password`, `senha_hash`, `passwordhash`).
12. **Backup e restauração local (`.zip`):** snapshot completo das 10 coleções em `firestore-backup.json` + `uploads/` + `wpa-session/`, com restauração *snapshot replace* (rejeita backups legados SQLite).
13. **Dashboard administrativo:** totais de conversas por status, mensagens (total e últimas 24h), atendentes ativos e status do WhatsApp.
14. **Interface responsiva:** tema escuro com Tailwind CSS (CDN), `public/login.html` e `public/app.html`.

---

## 9. Estrutura de pastas

```text
WPPweb/
├── package.json
├── .env / .env.example
├── start.bat                  # build client se ausente + inicia servidor
├── stop.bat                   # encerra processo node
├── README.md
├── scripts/
│   └── check-syntax.js        # verificação de sintaxe (.js ESM/CJS + scripts inline HTML)
├── tests/
│   └── unit/*.test.js         # testes unitários (node --test)
├── docs/                      # documentação técnica e de aceite
├── data/
│   ├── firebase-service-account.json  # chave privada (ignorada pelo git)
│   ├── wpa-session/           # sessão WhatsApp (Baileys, local)
│   ├── uploads/               # anexos (Multer, local)
│   └── backups/               # arquivos .zip de backup (local)
├── src/
│   ├── server.js              # Express + Socket.IO + bootstrap
│   ├── firebase-admin.js      # inicialização modular do firebase-admin v14
│   ├── db.js                  # repositório assíncrono Cloud Firestore + seed idempotente
│   ├── wa.js                  # Baileys (WhatsApp)
│   ├── client/
│   │   └── firebase-init.js   # entrada ESM do SDK Web firebase (empacotada com esbuild)
│   ├── middleware/
│   │   ├── auth.js            # authenticate, authorize, ownOrManage, Session Cookie
│   │   └── upload.js          # configuração Multer
│   ├── routes/                # API REST (/api/*)
│   └── sockets/
│       └── index.js           # Socket.IO autenticado e autorizado por conversa
└── public/
    ├── login.html             # login via Firebase Auth -> POST /api/auth/session
    ├── app.html               # SPA principal
    ├── css/style.css
    └── js/
        ├── firebase-bundle.js # gerado por npm.cmd run build:client
        └── *.js               # módulos do frontend
```

---

## 10. Backup e restauração

No menu **Backup** (somente administrador com permissão `backup.manage`):

- **Gerar backup (`POST /api/backup`):** cria `data/backups/backup-YYYY-MM-DDTHH-mm-ss.zip` contendo:
  - `firestore-backup.json` (`{ version: 1, exportedAt, collections }` com as 10 coleções do Firestore — sem hashes de senha do Auth)
  - `uploads/` (arquivos locais em `data/uploads/`)
  - `wpa-session/` (arquivos locais em `data/wpa-session/`)
- **Restaurar (`POST /api/backup/restore`):** aceita um arquivo salvo em `data/backups/` ou upload `.zip`:
  - Executa **substituição completa (snapshot replace)** das 10 coleções em lotes de até 400 operações, preservando o documento do administrador conectado caso ele não exista no snapshot.
  - Reconcilia `displayName` e `disabled: !ativo` das contas existentes no Firebase Auth (best-effort).
  - Extrai `uploads/` e `wpa-session/` com validação contra path traversal e limpa o cache em memória de cargos (`reiniciarNecessario: false`).
  - Backups legados baseados em `database.sqlite` são rejeitados com HTTP `400` (`backup_incompativel`).

---

## 11. Segurança e firewall

- Credenciais e senhas gerenciadas exclusivamente pelo **Firebase Authentication** (nenhuma senha/hash é salva no Firestore ou em logs).
- `data/firebase-service-account.json`, `*firebase-adminsdk*.json` e `.env` estão no `.gitignore`.
- Sessão via cookie `wpp_session` (`httpOnly`, `sameSite: 'lax'`, `secure` quando `NODE_ENV=production`) validado com verificação de revogação (`checkRevoked: true`).
- RBAC obrigatório no backend em toda rota protegida e no Socket.IO (`join:conversation`).
- Bloqueio de auto-elevação em `PUT /api/users/:id` e redação de campos de senha em `audit_logs`.
- Anexos em `data/uploads/` fora da raiz estática `public/`, servidos apenas via `/api/uploads/:filename` autenticado.
- `data/wpa-session/` nunca exposto via HTTP.
- **Firewall:** libere TCP `3000` apenas na rede privada; nunca exponha à internet.

---

## 12. Verificação e testes

```powershell
# 1. Empacotar SDK Web Firebase
npm.cmd run build:client

# 2. Revisão completa de sintaxe (src/, public/js/, scripts/, tests/ e scripts inline HTML)
npm.cmd run check

# 3. Suíte unitária (node --test tests/unit/*.test.js)
npm.cmd test
```

Consulte os critérios completos de aceite em [docs/TESTES_E_ACEITE.md](docs/TESTES_E_ACEITE.md).

---

## 13. Limitações e riscos

- **Baileys é não oficial:** a conexão WhatsApp pode sofrer restrições ou banimento da linha. Use um **número secundário**.
- **Histórico anterior à vinculação:** não é sincronizado automaticamente pelo Baileys; use importação `.txt`.
- **Single instance:** rode apenas uma instância do servidor por sessão Baileys (`data/wpa-session/`).
- **Dependência de rede:** requer internet para Firebase Authentication, Cloud Firestore, WhatsApp (Baileys) e Tailwind CSS CDN.
- **Reconciliação de usuários no restore:** o backup local não exporta hashes de senha nem cria contas inexistentes no Firebase Auth; contas ausentes no Auth devem ser recriadas manualmente ou via painel.

---

## 14. Solução de problemas

| Problema | Solução |
|----------|---------|
| `Credencial Firebase Service Account não encontrada` | Baixe a chave privada no Console do Firebase e salve em `data/firebase-service-account.json` (ou informe `FIREBASE_SERVICE_ACCOUNT_JSON` no `.env`). |
| `public/js/firebase-bundle.js` ausente | Execute `npm.cmd run build:client` (ou use `start.bat`, que gera automaticamente). |
| Política de execução bloqueia `npm` no PowerShell | Use `npm.cmd` (ex.: `npm.cmd install`, `npm.cmd start`). |
| Porta `3000` em uso | Altere `PORT` no `.env` ou encerre o processo existente (`stop.bat`). |
| Backup antigo rejeitado (`backup_incompativel`) | Backups legados com `database.sqlite` não são compatíveis com Cloud Firestore; gere um novo backup. |
| Esqueceu a senha do admin | Redefina a senha no Console do Firebase (Authentication → Users). |
| WhatsApp não conecta | Clique em **Conectar** na tela **WhatsApp** e escaneie o novo QR Code. |
