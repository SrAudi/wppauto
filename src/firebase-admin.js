const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_SERVICE_ACCOUNT_PATH = 'data/firebase-service-account.json';

let cachedInstance = null;

function buildMissingCredentialError(targetPath, projectIdHint = '') {
  const projLabel = projectIdHint || 'seu projeto Firebase (FIREBASE_PROJECT_ID)';
  return new Error(
    `Credencial Firebase Service Account não encontrada (${targetPath}). ` +
    `No Console do Firebase (${projLabel}), acesse Configurações do projeto > Contas de serviço > Gerar nova chave privada, ` +
    `salve o arquivo em ${DEFAULT_SERVICE_ACCOUNT_PATH} (ou defina FIREBASE_SERVICE_ACCOUNT_JSON no .env) e reinicie o servidor.`
  );
}

function parseServiceAccountJson(raw, sourceLabel) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Arquivo de credencial Firebase contém JSON inválido (${sourceLabel}). ` +
      `Baixe uma nova chave privada em Configurações do projeto > Contas de serviço no Console do Firebase e salve em ${DEFAULT_SERVICE_ACCOUNT_PATH}.`
    );
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !parsed.project_id ||
    !parsed.client_email ||
    !parsed.private_key
  ) {
    throw new Error(
      `Credencial Firebase incompleta (${sourceLabel}): esperado objeto JSON com project_id, client_email e private_key. ` +
      `Verifique a chave em Configurações do projeto > Contas de serviço e salve em ${DEFAULT_SERVICE_ACCOUNT_PATH}.`
    );
  }

  if (typeof parsed.private_key === 'string' && parsed.private_key.includes('\\n')) {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }

  return parsed;
}

function readServiceAccountFile(filePath, projectIdHint = '') {
  if (!fs.existsSync(filePath)) {
    throw buildMissingCredentialError(filePath, projectIdHint);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  return {
    credentialObject: parseServiceAccountJson(raw, filePath),
    source: filePath
  };
}

function loadServiceAccount(env = process.env, baseDir = path.resolve(__dirname, '..')) {
  const projectIdHint = (env.FIREBASE_PROJECT_ID || '').trim();
  if (String(env.FIREBASE_DISCONNECTED || '').trim().toLowerCase() === 'true') {
    throw buildMissingCredentialError(path.resolve(baseDir, DEFAULT_SERVICE_ACCOUNT_PATH), projectIdHint);
  }
  const inlineJson = (env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (inlineJson) {
    return {
      credentialObject: parseServiceAccountJson(inlineJson, 'env:FIREBASE_SERVICE_ACCOUNT_JSON'),
      source: 'env:FIREBASE_SERVICE_ACCOUNT_JSON'
    };
  }

  const configuredPath = (env.FIREBASE_SERVICE_ACCOUNT_PATH || '').trim();
  if (configuredPath) {
    const resolved = path.resolve(baseDir, configuredPath);
    return readServiceAccountFile(resolved, projectIdHint);
  }

  const defaultPath = path.resolve(baseDir, DEFAULT_SERVICE_ACCOUNT_PATH);
  if (fs.existsSync(defaultPath)) {
    return readServiceAccountFile(defaultPath, projectIdHint);
  }

  const gacPath = (env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  if (gacPath) {
    const resolved = path.resolve(baseDir, gacPath);
    return readServiceAccountFile(resolved, projectIdHint);
  }

  throw buildMissingCredentialError(defaultPath, projectIdHint);
}

function initFirebaseAdmin(opts = {}) {
  const env = opts.env || process.env;
  const baseDir = opts.baseDir || path.resolve(__dirname, '..');

  const admin = require('firebase-admin');
  const { initializeApp, getApp, getApps, cert } = require('firebase-admin/app');
  const { getAuth } = require('firebase-admin/auth');
  const { getFirestore } = require('firebase-admin/firestore');

  const rawDatabaseId = (env.FIREBASE_DATABASE_ID || '').trim();
  const databaseId = rawDatabaseId && rawDatabaseId !== '(default)' ? rawDatabaseId : '(default)';

  let app;
  let projectId;

  if (getApps().length > 0) {
    app = getApp();
    projectId = app.options.projectId || (env.FIREBASE_PROJECT_ID || '').trim() || '';
  } else {
    const { credentialObject } = loadServiceAccount(env, baseDir);
    projectId = (env.FIREBASE_PROJECT_ID || '').trim() || credentialObject.project_id;
    app = initializeApp({
      credential: cert(credentialObject),
      projectId
    });
  }

  const auth = getAuth(app);
  const firestore = databaseId !== '(default)' ? getFirestore(app, databaseId) : getFirestore(app);

  cachedInstance = { admin, app, auth, firestore, projectId, databaseId };
  return cachedInstance;
}

function isFirebaseConfigured(env = process.env, baseDir = path.resolve(__dirname, '..')) {
  try {
    const { credentialObject, source } = loadServiceAccount(env, baseDir);
    const projectId = (env.FIREBASE_PROJECT_ID || '').trim() || credentialObject.project_id || '';
    return { configured: true, projectId, clientEmail: credentialObject.client_email || '', source };
  } catch (e) {
    return { configured: false, projectId: '', clientEmail: '', source: null, error: e.message };
  }
}

async function resetFirebaseAdmin() {
  cachedInstance = null;
  try {
    const { getApps, deleteApp } = require('firebase-admin/app');
    const apps = getApps();
    for (const app of apps) {
      await deleteApp(app).catch(() => {});
    }
  } catch (e) { /* ignora */ }
}

async function reinitFirebaseAdmin(opts = {}) {
  await resetFirebaseAdmin();
  return initFirebaseAdmin(opts);
}

function getFirebaseAdmin() {
  if (!cachedInstance) {
    return initFirebaseAdmin();
  }
  return cachedInstance;
}

module.exports = {
  DEFAULT_SERVICE_ACCOUNT_PATH,
  parseServiceAccountJson,
  loadServiceAccount,
  isFirebaseConfigured,
  initFirebaseAdmin,
  resetFirebaseAdmin,
  reinitFirebaseAdmin,
  getFirebaseAdmin
};
