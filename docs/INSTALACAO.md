# INSTALAÇÃO — Central de Atendimentos JC (Windows)

**Versão:** 2.0  
**Data:** 2026-12-23  
**Ambiente:** Windows 10/11 (PowerShell)

---

## 1. Pré-requisitos

| Item | Requisito | Como obter |
|------|-----------|------------|
| Node.js | LTS | https://nodejs.org/ ou `winget install OpenJS.NodeJS.LTS` |
| npm | Acompanha Node.js | No PowerShell restrito, use `npm.cmd` |
| Projeto Firebase | Seu projeto Firebase | Console do Firebase com **Authentication (E-mail/senha)** e **Cloud Firestore** ativos |
| Service Account JSON | Chave privada do seu projeto Firebase | Console do Firebase → Configurações do projeto → Contas de serviço → Gerar nova chave privada |
| WhatsApp | App móvel ativo | Número secundário recomendado para uso com Baileys |
| Internet | Necessária | Firebase Auth, Cloud Firestore, WhatsApp (Baileys), `npm.cmd install` e Tailwind CSS CDN |

---

## 2. Passos de instalação

### Passo 1 — Verificar Node.js
```powershell
node --version
npm.cmd --version
```

### Passo 2 — Entrar na pasta do projeto e instalar dependências
```powershell
cd C:\Users\Sraudi\Desktop\WPPweb
npm.cmd install
```
Principais pacotes instalados: `express`, `socket.io`, `@whiskeysockets/baileys`, `firebase`, `firebase-admin` (v14 modular), `jszip`, `multer`, `qrcode`, `cookie-parser`, `cors`, `uuid` e `esbuild` (`devDependencies`).

### Passo 3 — Configurar a Service Account do Firebase
1. Abra o **Console do Firebase** do seu projeto.
2. Acesse **Configurações do projeto** → **Contas de serviço**.
3. Clique em **Gerar nova chave privada** e baixe o arquivo `.json`.
4. Renomeie e mova o arquivo para:
   ```text
   C:\Users\Sraudi\Desktop\WPPweb\data\firebase-service-account.json
   ```
5. Confirme que o arquivo **não** está rastreado pelo Git (já listado em `.gitignore`). Nunca coloque esse arquivo dentro de `public/`.

Ordem de prioridade de carregamento em `src/firebase-admin.js`:
1. `FIREBASE_SERVICE_ACCOUNT_JSON` (JSON inline opcional)
2. `FIREBASE_SERVICE_ACCOUNT_PATH` (caminho configurado)
3. `data/firebase-service-account.json` (padrão)
4. `GOOGLE_APPLICATION_CREDENTIALS` (fallback do SDK Google)

### Passo 4 — Configurar `.env`
Copie `.env.example` para `.env` e ajuste os valores conforme necessário:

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

# Admin inicial (seed)
SEED_ADMIN_EMAIL=admin@suaempresa.local
SEED_ADMIN_PASSWORD=DEFINA_UMA_SENHA_FORTE_AQUI
SEED_ADMIN_NAME=Administrador

# Sessão
SESSION_COOKIE_NAME=wpp_session
SESSION_EXPIRES_DAYS=7
SESSION_COOKIE_SECURE=

# Uploads
MAX_UPLOAD_MB=10
UPLOAD_ALLOWED_EXTENSIONS=jpg,jpeg,png,webp,gif,pdf,doc,docx,xls,xlsx,ppt,pptx,csv,mp3,ogg,m4a,wav,webm,mp4,zip,txt

# IA Humanizada (Google Gemini Flash — opcional)
GEMINI_API_KEY=
GEMINI_MODEL=gemini-3.5-flash-lite
```

- `FIREBASE_DATABASE_ID`: deixe vazio para usar o banco `(default)`.
- `FIREBASE_WEB_*`: credenciais públicas do aplicativo Web do Firebase (copiadas de Configurações do projeto → Seus aplicativos → App da Web), servidas dinamicamente via `GET /api/auth/firebase-config`.
- `SEED_ADMIN_NAME` *(opcional)*: nome do administrador inicial criado pelo seed (padrão: `Administrador`).
- `SESSION_EXPIRES_DAYS`: número de dias de validade do Session Cookie (limitado entre 1 e 14; padrão: 7).
- `SESSION_COOKIE_SECURE` *(opcional)*: `true` ou `false` (quando vazio, segue `NODE_ENV=production`).
- `GEMINI_API_KEY` / `GEMINI_MODEL` *(opcionais)*: chave e modelo padrão da IA Humanizada via `.env`.
- `IG_*`, `FB_*`, `OLX_*` *(opcionais)*: veja `.env.example` para credenciais de Instagram, Facebook e OLX via `.env`.

### Passo 5 — Gerar o bundle cliente Firebase
```powershell
npm.cmd run build:client
```
Isso executa `esbuild src/client/firebase-init.js --bundle --format=iife --outfile=public/js/firebase-bundle.js`.

> O arquivo `src/client/firebase-init.js` não contém chaves fixas; ele carrega a configuração pública do SDK Web via `GET /api/auth/firebase-config` (a partir de `FIREBASE_WEB_*` no `.env`) e protege `getAnalytics(app)` com `isSupported()`.

### Passo 6 — Validar sintaxe e testes unitários
```powershell
npm.cmd run check
npm.cmd test
```

### Passo 7 — Iniciar o servidor
Duplo-clique em **`start.bat`** (também instala `node_modules` e gera `public\js\firebase-bundle.js` se estiverem ausentes), ou execute:
```powershell
npm.cmd start
```

Acesse:
- Local: `http://localhost:3000`
- Rede local (LAN): `http://<IP-DO-SERVIDOR>:3000`

---

## 3. Primeira execução — Admin inicial e WhatsApp

1. No primeiro boot, `db.init()` cria automaticamente (de forma idempotente) os 3 cargos, as 24 permissões, o departamento padrão (`atendimento`) e o usuário administrador inicial (`SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`) no Firebase Authentication e na coleção `users/{uid}`.
2. Faça login em `http://localhost:3000` com as credenciais configuradas no `.env`.
3. Altere a senha padrão do administrador em **Perfil**.
4. Vá em **WhatsApp** → **Conectar** e escaneie o QR Code no aplicativo móvel.

---

## 4. Parar, fazer backup e desinstalar

- **Parar:** pressione `Ctrl+C` no terminal ou execute `stop.bat`.
- **Backup antes de remover:** acesse **Backup** → **Gerar backup** (gera `.zip` em `data/backups/`).
- **Limpeza local:** exclua a pasta do projeto (dados em `data/` e `node_modules/`). Os dados na nuvem permanecem no seu projeto Firebase até exclusão explícita no Console do Firebase.

---

## 5. Solução de problemas comuns

| Problema | Causa provável | Solução |
|----------|----------------|---------|
| `Credencial Firebase Service Account não encontrada` | `data/firebase-service-account.json` ausente | Baixe a chave privada no Console do Firebase e salve em `data/firebase-service-account.json` (ou defina `FIREBASE_SERVICE_ACCOUNT_JSON` no `.env`). |
| `Configuração Firebase Web não encontrada` (`HTTP 503`) | Variáveis `FIREBASE_WEB_*` ausentes no `.env` | Preencha `FIREBASE_WEB_API_KEY`, `FIREBASE_WEB_AUTH_DOMAIN`, `FIREBASE_WEB_PROJECT_ID` e `FIREBASE_WEB_APP_ID` no `.env` e reinicie o servidor. |
| `Arquivo de credencial Firebase contém JSON inválido` | Arquivo corrompido ou incompleto | Gere uma nova chave privada contendo `project_id`, `client_email` e `private_key`. |
| Erro de script bloqueado ao rodar `npm` | ExecutionPolicy do PowerShell | Use `npm.cmd` em vez de `npm`. |
| `public/js/firebase-bundle.js` não encontrado | Build cliente não executado | Execute `npm.cmd run build:client` (ou use `start.bat`). |
| `auth/user-disabled` ou `401` após login | Conta desativada no Auth ou `ativo: false` no Firestore | Reative o usuário via painel de administração ou Console do Firebase. |
| Porta `3000` em uso | Outro processo na porta | Altere `PORT` no `.env` ou execute `stop.bat`. |
| WhatsApp não conecta | Sessão expirada ou sem internet | Gere novo QR Code em **WhatsApp** e escaneie novamente. |
| Tailwind não carrega | Sem acesso ao CDN | Verifique internet ou hospede o bundle CSS localmente. |
