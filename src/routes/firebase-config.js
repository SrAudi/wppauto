'use strict';

/**
 * routes/firebase-config.js — Assistente "Anexar Meu Firebase" (BYO Firebase),
 * diagnóstico Firestore/Auth, bootstrap do zero, criação do 1º Admin e telemetria Spark.
 * Montado em /api/system/firebase.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const { authenticate, authorize, getAuthDeps, getLocalAdminCredentials } = require('../middleware/auth');
const firebaseAdmin = require('../firebase-admin');
const aiAutoReply = require('../services/ai-auto-reply');

const ROOT_DIR = path.join(__dirname, '..', '..');
const ENV_LOCAL_PATH = path.join(ROOT_DIR, '.env.local');
const SERVICE_ACCOUNT_PATH = path.join(ROOT_DIR, firebaseAdmin.DEFAULT_SERVICE_ACCOUNT_PATH);

const FIREBASE_ALL_ENV_KEYS = [
  'FIREBASE_DISCONNECTED',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_DATABASE_ID',
  'FIREBASE_SERVICE_ACCOUNT_PATH',
  'FIREBASE_SERVICE_ACCOUNT_JSON',
  'FIREBASE_WEB_API_KEY',
  'FIREBASE_WEB_AUTH_DOMAIN',
  'FIREBASE_WEB_PROJECT_ID',
  'FIREBASE_WEB_STORAGE_BUCKET',
  'FIREBASE_WEB_MESSAGING_SENDER_ID',
  'FIREBASE_WEB_APP_ID',
  'FIREBASE_WEB_MEASUREMENT_ID',
];

const FIREBASE_WEB_ONLY_KEYS = [
  'FIREBASE_WEB_API_KEY',
  'FIREBASE_WEB_AUTH_DOMAIN',
  'FIREBASE_WEB_PROJECT_ID',
  'FIREBASE_WEB_STORAGE_BUCKET',
  'FIREBASE_WEB_MESSAGING_SENDER_ID',
  'FIREBASE_WEB_APP_ID',
  'FIREBASE_WEB_MEASUREMENT_ID',
];

let diagnosticRunnerForTest = null;
function setDiagnosticRunnerForTest(fn) {
  diagnosticRunnerForTest = typeof fn === 'function' ? fn : null;
}

function parseEnvFile(content) {
  const lines = String(content || '').split(/\r?\n/);
  const map = new Map();
  const order = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!map.has(key)) order.push(key);
    map.set(key, val);
  }
  return { map, order };
}

/**
 * Grava chaves em .env.local. Quando val é null/undefined/'', grava explicitamente `KEY=`
 * para garantir que .env.local SEMPRE sobrescreva qualquer valor antigo do .env ao reiniciar.
 */
function writeEnvLocalPatch(updates = {}, { envPath = ENV_LOCAL_PATH, env = process.env } = {}) {
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const { map, order } = parseEnvFile(existing);

  for (const [key, val] of Object.entries(updates)) {
    const isCleared = val === null || val === undefined || String(val).trim() === '';
    if (!map.has(key)) order.push(key);
    if (isCleared) {
      map.set(key, '');
      if (env) env[key] = '';
    } else {
      const clean = String(val).trim().replace(/[\r\n]/g, '');
      map.set(key, clean);
      if (env) env[key] = clean;
    }
  }

  const outLines = ['# Configuração local do Firebase (gerada pelo painel Admin — não versionar no Git)'];
  for (const key of order) {
    if (!map.has(key)) continue;
    outLines.push(`${key}=${map.get(key)}`);
  }
  fs.writeFileSync(envPath, outLines.join('\n') + '\n', 'utf8');
}

function readCurrentWebConfig(env = process.env) {
  return {
    apiKey: String(env.FIREBASE_WEB_API_KEY || '').trim(),
    authDomain: String(env.FIREBASE_WEB_AUTH_DOMAIN || '').trim(),
    projectId: String(env.FIREBASE_WEB_PROJECT_ID || env.FIREBASE_PROJECT_ID || '').trim(),
    storageBucket: String(env.FIREBASE_WEB_STORAGE_BUCKET || '').trim(),
    messagingSenderId: String(env.FIREBASE_WEB_MESSAGING_SENDER_ID || '').trim(),
    appId: String(env.FIREBASE_WEB_APP_ID || '').trim(),
    measurementId: String(env.FIREBASE_WEB_MEASUREMENT_ID || '').trim(),
  };
}

function parseWebConfigSnippet(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  const str = String(raw).trim();
  if (!str) return null;
  try {
    return JSON.parse(str);
  } catch (e) { /* extrai pares chave: "valor" do snippet JS */ }

  const out = {};
  const keys = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId', 'measurementId'];
  for (const k of keys) {
    const m = str.match(new RegExp(`["']?${k}["']?\\s*:\\s*["']([^"']+)["']`));
    if (m && m[1]) out[k] = m[1].trim();
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Testa conectividade real em app temporário (Firestore + Firebase Auth) sem alterar o app principal.
 */
async function runFirebaseDiagnostics(credObj, databaseId = '(default)') {
  if (diagnosticRunnerForTest) {
    return diagnosticRunnerForTest(credObj, databaseId);
  }
  const { initializeApp, deleteApp, cert } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  const { getAuth } = require('firebase-admin/auth');

  const tempName = `firebase-diag-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const startedAt = Date.now();
  let tempApp = null;
  try {
    tempApp = initializeApp({
      credential: cert(credObj),
      projectId: credObj.project_id,
    }, tempName);

    const dbId = databaseId && databaseId !== '(default)' ? databaseId : '(default)';
    const fsDb = dbId !== '(default)' ? getFirestore(tempApp, dbId) : getFirestore(tempApp);
    const fbAuth = getAuth(tempApp);

    let firestoreOk = false;
    let firestoreEmpty = false;
    let firestoreError = null;
    let quotaExceeded = false;

    try {
      const snap = await fsDb.collection('roles').limit(1).get();
      firestoreOk = true;
      firestoreEmpty = snap.empty;
    } catch (fsErr) {
      const msg = fsErr && fsErr.message ? String(fsErr.message) : 'Erro desconhecido no Firestore';
      if ((fsErr && fsErr.code === 8) || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('Quota exceeded')) {
        quotaExceeded = true;
        firestoreError = `Cota diária do Cloud Firestore esgotada para "${credObj.project_id}" (Quota exceeded).`;
      } else if ((fsErr && fsErr.code === 5) || msg.includes('NOT_FOUND') || msg.includes('does not exist')) {
        firestoreError = `O banco Cloud Firestore (${dbId}) ainda não foi criado no projeto "${credObj.project_id}". Crie-o no Console do Firebase → Criação → Firestore Database.`;
      } else {
        firestoreError = `Falha ao acessar Cloud Firestore: ${msg}`;
      }
    }

    let authOk = false;
    let authWarning = null;
    try {
      await fbAuth.listUsers(1);
      authOk = true;
    } catch (authErr) {
      const code = authErr && authErr.code ? String(authErr.code) : '';
      if (code === 'auth/configuration-not-found') {
        authWarning = 'Firebase Authentication ainda não foi ativado no Console (Authentication → Primeiros passos → E-mail/Senha).';
      } else {
        authWarning = `Firebase Auth retornou aviso: ${(authErr && authErr.message) || code || 'indisponível'}`;
      }
    }

    return {
      ok: firestoreOk,
      quotaExceeded,
      project_id: credObj.project_id,
      client_email: credObj.client_email,
      database_id: dbId,
      latency_ms: Date.now() - startedAt,
      firestore_ok: firestoreOk,
      firestore_empty: firestoreEmpty,
      firestore_error: firestoreError,
      auth_ok: authOk,
      auth_warning: authWarning,
    };
  } finally {
    if (tempApp) {
      await deleteApp(tempApp).catch(() => {});
    }
  }
}

router.use(authenticate);
router.use(authorize('system.update'));

// GET /api/system/firebase/status
router.get('/status', (req, res) => {
  try {
    const { db } = getAuthDeps();
    const adminInfo = firebaseAdmin.isFirebaseConfigured(process.env, ROOT_DIR);
    const webCfg = readCurrentWebConfig(process.env);
    const webConfigured = Boolean(webCfg.apiKey && webCfg.authDomain && webCfg.projectId && webCfg.appId);
    const localCreds = getLocalAdminCredentials(process.env);
    const quotaStats = db && typeof db.getQuotaStats === 'function' ? db.getQuotaStats() : null;

    return res.json({
      error: null,
      firebase: {
        admin_configured: adminInfo.configured,
        project_id: adminInfo.projectId || webCfg.projectId || '',
        client_email: adminInfo.clientEmail || '',
        database_id: String(process.env.FIREBASE_DATABASE_ID || '').trim() || '(default)',
        web_configured: webConfigured,
        web_config: webCfg,
      },
      local_admin: {
        enabled: localCreds.enabled,
        username: localCreds.username,
      },
      quota_stats: quotaStats,
    });
  } catch (err) {
    console.error('[firebase-config] Erro ao carregar status:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao carregar status do Firebase.' });
  }
});

// POST /api/system/firebase/test — testa credencial Admin (Firestore + Auth + estado zerado/populado)
router.post('/test', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  let credObj = null;
  try {
    if (body.service_account_json) {
      const raw = typeof body.service_account_json === 'string'
        ? body.service_account_json
        : JSON.stringify(body.service_account_json);
      credObj = firebaseAdmin.parseServiceAccountJson(raw, 'upload');
    } else {
      credObj = firebaseAdmin.loadServiceAccount(process.env, ROOT_DIR).credentialObject;
    }
  } catch (err) {
    return res.status(400).json({ error: 'credencial_invalida', message: err.message });
  }

  const webParsed = parseWebConfigSnippet(body.web_config_snippet || body.web_config);
  if (webParsed && webParsed.projectId && String(webParsed.projectId).trim() !== String(credObj.project_id).trim()) {
    return res.status(400).json({
      error: 'projeto_divergente',
      message: `Os projetos não coincidem: Service Account é "${credObj.project_id}", mas a Configuração Web é "${webParsed.projectId}". Use credenciais do mesmo projeto Firebase.`,
    });
  }

  const databaseId = String(body.database_id || process.env.FIREBASE_DATABASE_ID || '(default)').trim() || '(default)';
  const diag = await runFirebaseDiagnostics(credObj, databaseId);

  if (!diag.ok) {
    return res.status(diag.quotaExceeded ? 503 : 502).json({
      error: diag.quotaExceeded ? 'firestore_quota_exceeded' : 'falha_conexao_firebase',
      ...diag,
      message: diag.firestore_error || `Falha ao conectar no Firebase (${credObj.project_id}).`,
    });
  }

  const dbLabel = diag.firestore_empty
    ? 'Banco zerado (a estrutura será criada automaticamente ao salvar)'
    : 'Banco já inicializado';
  const authLabel = diag.auth_ok ? 'Auth OK' : 'Auth pendente (ative E-mail/Senha no Console)';
  return res.json({
    error: null,
    ...diag,
    message: `Conexão validada com "${diag.project_id}" em ${diag.latency_ms}ms · ${dbLabel} · ${authLabel}.`,
  });
});

// PUT /api/system/firebase/config — valida atomicamente, salva em data/ + .env.local, reconecta e cria o banco do zero
router.put('/config', async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const prevAdminInfo = firebaseAdmin.isFirebaseConfigured(process.env, ROOT_DIR);
    let parsedSa = null;

    if (body.service_account_json) {
      const raw = typeof body.service_account_json === 'string'
        ? body.service_account_json
        : JSON.stringify(body.service_account_json);
      parsedSa = firebaseAdmin.parseServiceAccountJson(raw, 'formulário');
    }

    const webParsed = parseWebConfigSnippet(body.web_config_snippet || body.web_config);
    const targetProjectId = parsedSa
      ? parsedSa.project_id
      : (prevAdminInfo.configured ? prevAdminInfo.projectId : (webParsed && webParsed.projectId ? String(webParsed.projectId).trim() : ''));

    // Validação cruzada: impede misturar Service Account do Projeto A com Web Config do Projeto B
    if (parsedSa && webParsed && webParsed.projectId && String(webParsed.projectId).trim() !== String(parsedSa.project_id).trim()) {
      return res.status(400).json({
        error: 'projeto_divergente',
        message: `Os projetos não coincidem: Service Account é "${parsedSa.project_id}", mas a Configuração Web é "${webParsed.projectId}". Corrija para o mesmo projeto.`,
      });
    }

    const databaseId = body.database_id !== undefined
      ? String(body.database_id || '').trim()
      : String(process.env.FIREBASE_DATABASE_ID || '').trim();

    // Pré-validação atômica ANTES de sobrescrever os arquivos em disco!
    let diag = null;
    if (parsedSa && body.skip_test !== true) {
      diag = await runFirebaseDiagnostics(parsedSa, databaseId || '(default)');
      if (!diag.ok && !diag.quotaExceeded) {
        return res.status(400).json({
          error: 'falha_validacao_firebase',
          ...diag,
          message: diag.firestore_error || 'Não foi possível validar a conexão com o novo Firebase. A configuração anterior foi preservada.',
        });
      }
    }

    const projectChanged = Boolean(parsedSa && prevAdminInfo.projectId && parsedSa.project_id !== prevAdminInfo.projectId);

    // 1. Grava service-account.json
    if (parsedSa) {
      fs.mkdirSync(path.dirname(SERVICE_ACCOUNT_PATH), { recursive: true });
      fs.writeFileSync(SERVICE_ACCOUNT_PATH, JSON.stringify(parsedSa, null, 2), 'utf8');
    }

    // 2. Monta patch explícito para .env.local (sobrescrevendo chaves antigas do .env)
    const envPatch = {
      FIREBASE_DISCONNECTED: 'false',
      FIREBASE_SERVICE_ACCOUNT_JSON: '',
      FIREBASE_SERVICE_ACCOUNT_PATH: firebaseAdmin.DEFAULT_SERVICE_ACCOUNT_PATH,
    };
    if (targetProjectId) {
      envPatch.FIREBASE_PROJECT_ID = targetProjectId;
    }
    if (body.database_id !== undefined || projectChanged) {
      envPatch.FIREBASE_DATABASE_ID = databaseId && databaseId !== '(default)' ? databaseId : '';
    }

    if (webParsed && typeof webParsed === 'object') {
      envPatch.FIREBASE_WEB_API_KEY = webParsed.apiKey || '';
      envPatch.FIREBASE_WEB_AUTH_DOMAIN = webParsed.authDomain || '';
      envPatch.FIREBASE_WEB_PROJECT_ID = webParsed.projectId || targetProjectId || '';
      envPatch.FIREBASE_WEB_STORAGE_BUCKET = webParsed.storageBucket || '';
      envPatch.FIREBASE_WEB_MESSAGING_SENDER_ID = webParsed.messagingSenderId || '';
      envPatch.FIREBASE_WEB_APP_ID = webParsed.appId || '';
      envPatch.FIREBASE_WEB_MEASUREMENT_ID = webParsed.measurementId || '';
    } else if (projectChanged) {
      // Trocou de projeto sem enviar novo firebaseConfig: limpa o Web Config do projeto antigo para não misturar
      for (const k of FIREBASE_WEB_ONLY_KEYS) envPatch[k] = '';
    }

    writeEnvLocalPatch(envPatch);

    // 3. Limpa caches/jobs em memória e reconecta Firebase Admin a quente
    const { db } = getAuthDeps();
    if (db && typeof db.clearCache === 'function') db.clearCache();
    if (db && typeof db.resetQuotaStats === 'function') db.resetQuotaStats();
    if (typeof aiAutoReply.clearAllPending === 'function') aiAutoReply.clearAllPending();
    if (typeof aiAutoReply.resetQuotaBackoff === 'function') aiAutoReply.resetQuotaBackoff();

    let bootstrap = null;
    const warnings = [];
    if (diag && diag.auth_warning) warnings.push(diag.auth_warning);
    if (projectChanged && !webParsed) {
      warnings.push('Configuração Web do projeto anterior foi limpa. Cole o firebaseConfig do novo projeto para habilitar login por e-mail.');
    }

    if (firebaseAdmin.isFirebaseConfigured(process.env, ROOT_DIR).configured) {
      await firebaseAdmin.reinitFirebaseAdmin({ env: process.env, baseDir: ROOT_DIR });
      if (db && typeof db.init === 'function') {
        try {
          bootstrap = await db.init();
          if (bootstrap && Array.isArray(bootstrap.warnings)) {
            for (const w of bootstrap.warnings) {
              if (!warnings.includes(w)) warnings.push(w);
            }
          }
        } catch (initErr) {
          const msg = initErr && initErr.message ? String(initErr.message) : '';
          if ((initErr && initErr.code === 8) || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('Quota exceeded')) {
            warnings.push('Firebase anexado, mas a cota diária do Cloud Firestore está esgotada no momento.');
          } else {
            warnings.push(`Firebase anexado, mas o bootstrap inicial retornou aviso: ${msg}`);
          }
        }
      }
      if (typeof global.__startFirebaseSchedulers === 'function') {
        try { global.__startFirebaseSchedulers(); } catch (e) { /* ignora */ }
      }
    }

    const adminInfo = firebaseAdmin.isFirebaseConfigured(process.env, ROOT_DIR);
    let summaryMsg = 'Firebase anexado e conectado com sucesso!';
    if (bootstrap && bootstrap.seeded_fresh) {
      summaryMsg = `Projeto "${adminInfo.projectId}" conectado! Banco criado do zero com sucesso (${bootstrap.created.roles} cargos, ${bootstrap.created.permissions} permissões e departamento Atendimento).`;
    } else if (warnings.length > 0) {
      summaryMsg = warnings[0];
    }

    return res.json({
      error: null,
      ok: true,
      project_id: adminInfo.projectId || readCurrentWebConfig(process.env).projectId || '',
      bootstrap,
      warnings,
      warning: warnings[0] || null,
      reload_recommended: true,
      message: summaryMsg,
    });
  } catch (err) {
    return res.status(400).json({ error: 'erro_salvar_firebase', message: err.message || 'Erro ao salvar configuração do Firebase.' });
  }
});

// POST /api/system/firebase/create-admin — cria o 1º usuário administrador no Firebase Auth + Firestore
router.post('/create-admin', async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const nome = String(body.nome || 'Administrador').trim() || 'Administrador';
    const email = String(body.email || '').trim().toLowerCase();
    const senha = String(body.senha || '');

    if (!email || !email.includes('@')) {
      return res.status(400).json({ error: 'email_invalido', message: 'Informe um e-mail válido.' });
    }
    if (senha.length < 6) {
      return res.status(400).json({ error: 'senha_curta', message: 'A senha deve ter pelo menos 6 caracteres.' });
    }
    if (!firebaseAdmin.isFirebaseConfigured(process.env, ROOT_DIR).configured) {
      return res.status(400).json({ error: 'firebase_nao_configurado', message: 'Anexe e salve um projeto Firebase antes de criar usuários.' });
    }

    const { auth, db } = getAuthDeps();
    let fbUser;
    try {
      fbUser = await auth.getUserByEmail(email);
      await auth.updateUser(fbUser.uid, { password: senha, displayName: nome, disabled: false });
    } catch (err) {
      if (err && err.code === 'auth/user-not-found') {
        fbUser = await auth.createUser({ email, password: senha, displayName: nome, disabled: false });
      } else {
        throw err;
      }
    }

    const deptId = await db.departments.getDefaultId();
    const existing = await db.users.getById(fbUser.uid);
    if (existing) {
      await db.users.update(fbUser.uid, { nome, email, cargo_id: 'admin', departamento_id: deptId, ativo: true });
    } else {
      await db.users.create(fbUser.uid, { nome, email, cargo_id: 'admin', departamento_id: deptId, ativo: true });
    }

    return res.status(201).json({
      error: null,
      ok: true,
      user: { id: fbUser.uid, nome, email, cargo_id: 'admin' },
      message: `Administrador "${email}" criado/atualizado com sucesso no Firebase!`,
    });
  } catch (err) {
    const code = err && err.code ? String(err.code) : '';
    const msg = code === 'auth/configuration-not-found' || code === 'auth/operation-not-allowed'
      ? 'Ative o provedor E-mail/Senha em Firebase Console → Authentication → Sign-in method antes de criar usuários.'
      : (err.message || 'Erro ao criar usuário administrador no Firebase.');
    return res.status(400).json({ error: 'erro_criar_admin', message: msg });
  }
});

// POST /api/system/firebase/disconnect — desanexa completamente o Firebase atual (inclusive sobrescrevendo .env!)
router.post('/disconnect', async (req, res) => {
  try {
    if (fs.existsSync(SERVICE_ACCOUNT_PATH)) {
      fs.unlinkSync(SERVICE_ACCOUNT_PATH);
    }
    const clearPatch = {};
    for (const k of FIREBASE_ALL_ENV_KEYS) clearPatch[k] = '';
    clearPatch.FIREBASE_DISCONNECTED = 'true';
    writeEnvLocalPatch(clearPatch);

    await firebaseAdmin.resetFirebaseAdmin();
    const { db } = getAuthDeps();
    if (db && typeof db.clearCache === 'function') db.clearCache();
    if (db && typeof db.resetQuotaStats === 'function') db.resetQuotaStats();
    if (typeof aiAutoReply.clearAllPending === 'function') aiAutoReply.clearAllPending();
    if (typeof aiAutoReply.stopInactivityMonitor === 'function') aiAutoReply.stopInactivityMonitor();

    return res.json({
      error: null,
      ok: true,
      message: 'Firebase desanexado completamente (inclusive bloqueando recarga do .env anterior). O sistema continua acessível via login local admin@admin.com.',
    });
  } catch (err) {
    console.error('[firebase-config] Erro ao desanexar Firebase:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao desanexar Firebase.' });
  }
});

router.parseWebConfigSnippet = parseWebConfigSnippet;
router.writeEnvLocalPatch = writeEnvLocalPatch;
router.runFirebaseDiagnostics = runFirebaseDiagnostics;
router.setDiagnosticRunnerForTest = setDiagnosticRunnerForTest;
module.exports = router;
