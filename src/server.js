'use strict';

/**
 * server.js — Ponto de entrada único da aplicação.
 *
 * Express (API REST) + Socket.IO (tempo real) + Baileys (WhatsApp) + Cloud Firestore + Firebase Auth.
 * Escuta em 0.0.0.0:3000 para acesso na rede local (LAN).
 */

const dns = require('dns');
if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const { Server } = require('socket.io');
const { loadEnv } = require('./utils/load-env');

// --- carrega .env e .env.local centralizadamente antes dos demais módulos ---
loadEnv({ rootDir: path.join(__dirname, '..') });

const parsedPort = parseInt(process.env.PORT || '3000', 10);
const PORT = Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 3000;
const HOST = String(process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';
const RAW_CORS_ORIGIN = String(process.env.CORS_ORIGIN || '*').trim() || '*';
const parsedCorsOrigins = RAW_CORS_ORIGIN === '*'
  ? null
  : RAW_CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);
const CORS_ORIGIN = parsedCorsOrigins && parsedCorsOrigins.length > 0 ? parsedCorsOrigins : '*';

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: CORS_ORIGIN,
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

// expõe io para rotas e para o módulo wa
global.__io = io;

// --- middlewares express ---
app.use(cookieParser());
app.use(express.json({
  limit: '2mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  },
}));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(cors({ origin: CORS_ORIGIN, credentials: true }));

// --- arquivos estáticos (frontend) ---
app.use(express.static(path.join(__dirname, '..', 'public')));

// --- rotas da API ---
app.use('/api/webhooks/instagram', require('./routes/instagram-webhook'));
app.use('/api/instagram', require('./routes/instagram'));
app.use('/api/webhooks/facebook', require('./routes/facebook-webhook'));
app.use('/api/facebook', require('./routes/facebook'));
app.use('/api/webhooks/olx', require('./routes/olx-webhook'));
app.use('/api/olx', require('./routes/olx'));
app.use('/api/auth', require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/departments', require('./routes/departments'));
app.use('/api/roles', require('./routes/roles'));
app.use('/api/conversations', require('./routes/conversations'));
app.use('/api/messages', require('./routes/messages'));
app.use('/api/contacts', require('./routes/contacts'));
app.use('/api/uploads', require('./routes/uploads'));
app.use('/api/quick-replies', require('./routes/quick-replies'));
app.use('/api/automations', require('./routes/automations'));
app.use('/api/ai', require('./routes/ai-copilot'));
app.use('/api/audit', require('./routes/audit'));
app.use('/api/dashboard', require('./routes/dashboard'));
app.use('/api/whatsapp', require('./routes/whatsapp'));
app.use('/api/backup', require('./routes/backup'));

// health check
app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'wpp-helpdesk', time: new Date().toISOString() });
});

// qualquer rota /api/* não mapeada devolve 404 JSON (nunca HTML app.html)
app.use('/api', (req, res) => {
  return res.status(404).json({
    error: 'rota_nao_encontrada',
    message: `Rota da API não encontrada (${req.method} ${req.originalUrl}). Se o sistema foi atualizado, reinicie o servidor.`,
  });
});

// fallback: qualquer rota desconhecida devolve o app.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'app.html'));
});

// --- middleware global de erro JSON (sem expor stack traces) ---
app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }
  if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400 && 'body' in err))) {
    return res.status(400).json({ error: 'json_invalido', message: 'Corpo da requisição JSON inválido.' });
  }
  if (err && (err.name === 'MulterError' || (typeof err.message === 'string' && err.message.startsWith('extensão_nao_permitida:')))) {
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? 'Arquivo excede o limite de tamanho permitido.'
      : (err.message || 'Erro no upload do arquivo.');
    return res.status(400).json({ error: 'upload_invalido', message });
  }
  console.error('[express] Erro não tratado:', err && err.stack ? err.stack : err);
  return res.status(500).json({ error: 'erro_interno', message: 'Erro interno do servidor.' });
});

// --- Socket.IO (tempo real autenticado) ---
require('./sockets')(io);

async function iniciar() {
  // inicializa o banco (Cloud Firestore) + seed idempotente
  const db = require('./db');
  await db.init();

  // inicializa WhatsApp (Baileys)
  const wa = require('./wa');
  wa.setIo(io);
  wa.connect();

  // inicializa canais externos (Instagram, Facebook, OLX)
  const channels = require('./channels');
  channels.instagram.setIo(io);
  channels.instagram.startTokenRefreshScheduler();
  channels.facebook.setIo(io);
  channels.olx.setIo(io);

  // inicializa monitor de inatividade do modo Automático da IA Humanizada (despedida automática)
  const aiAutoReply = require('./services/ai-auto-reply');
  aiAutoReply.startInactivityMonitor({ db, wa, channels, io });

  // sobe o servidor HTTP
  server.listen(PORT, HOST, () => {
    const ips = [];
    try {
      const { networkInterfaces } = require('os');
      for (const iface of Object.values(networkInterfaces())) {
        for (const addr of (iface || [])) {
          if (addr.family === 'IPv4' && !addr.internal) ips.push(addr.address);
        }
      }
    } catch (e) { /* ignora */ }
    let projectId = process.env.FIREBASE_PROJECT_ID || process.env.FIREBASE_WEB_PROJECT_ID || '';
    if (!projectId) {
      try {
        projectId = require('./firebase-admin').getFirebaseAdmin().projectId || '';
      } catch (e) { /* ignora */ }
    }
    projectId = projectId || 'não definido';
    console.log('===============================================');
    console.log('  Central de Atendimentos JC — http://localhost:' + PORT);
    if (ips.length) console.log('  Rede local (LAN): http://' + ips.join(', ') + ':' + PORT);
    console.log('  Banco: Cloud Firestore (' + projectId + ')');
    console.log('  Autenticação: Firebase Authentication');
    console.log('  Sessão WhatsApp: data/wpa-session/');
    console.log('  Anexo: data/uploads/');
    console.log('  Atenção: não exponha à internet. Use apenas na rede local.');
    console.log('===============================================');
  });
}

function shutdown(signal) {
  console.log(`[server] Recebido ${signal}, encerrando...`);
  try {
    require('./services/ai-auto-reply').stopInactivityMonitor();
  } catch (e) { /* ignora */ }
  try {
    require('./utils/presence').clearAll();
  } catch (e) { /* ignora */ }
  try {
    io.close();
  } catch (e) { /* ignora */ }
  server.close(() => {
    process.exit(0);
  });
}

if (require.main === module) {
  iniciar().catch((err) => {
    console.error('[fatal] Erro ao iniciar:', err);
    process.exit(1);
  });

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err && err.stack ? err.stack : err);
});

module.exports = { app, server, io, iniciar };
