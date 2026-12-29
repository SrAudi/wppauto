const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { deleteApp } = require('firebase-admin/app');
const { loadServiceAccount, initFirebaseAdmin, getFirebaseAdmin } = require('../../src/firebase-admin');

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wpp-firebase-admin-test-'));
}

test('loadServiceAccount lança erro amigável em português quando arquivo não existe', () => {
  const tmpDir = createTempDir();
  try {
    assert.throws(
      () => loadServiceAccount({ FIREBASE_SERVICE_ACCOUNT_PATH: 'data/inexistente.json' }, tmpDir),
      (err) => {
        assert.match(err.message, /data\/firebase-service-account\.json/);
        assert.match(err.message, /Contas de serviço/);
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadServiceAccount lança erro amigável quando JSON está malformado', () => {
  const tmpDir = createTempDir();
  try {
    const badPath = path.join(tmpDir, 'bad-sa.json');
    fs.writeFileSync(badPath, '{ invalido', 'utf8');

    assert.throws(
      () => loadServiceAccount({ FIREBASE_SERVICE_ACCOUNT_PATH: badPath }, tmpDir),
      (err) => {
        assert.match(err.message, /JSON inválido/);
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadServiceAccount carrega credencial via FIREBASE_SERVICE_ACCOUNT_JSON', () => {
  const sample = {
    project_id: 'jcatendimento',
    client_email: 'firebase-adminsdk@jcatendimento.iam.gserviceaccount.com',
    private_key: 'REDACTED'
  };

  const result = loadServiceAccount({
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(sample)
  });

  assert.equal(result.source, 'env:FIREBASE_SERVICE_ACCOUNT_JSON');
  assert.deepEqual(result.credentialObject, sample);
});

test('loadServiceAccount carrega credencial via FIREBASE_SERVICE_ACCOUNT_PATH', () => {
  const tmpDir = createTempDir();
  try {
    const saPath = path.join(tmpDir, 'sa.json');
    const sample = {
      project_id: 'jcatendimento',
      client_email: 'firebase-adminsdk@jcatendimento.iam.gserviceaccount.com',
      private_key: 'REDACTED'
    };
    fs.writeFileSync(saPath, JSON.stringify(sample), 'utf8');

    const result = loadServiceAccount({ FIREBASE_SERVICE_ACCOUNT_PATH: saPath }, tmpDir);

    assert.equal(result.source, saPath);
    assert.deepEqual(result.credentialObject, sample);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadServiceAccount usa GOOGLE_APPLICATION_CREDENTIALS como fallback', () => {
  const tmpDir = createTempDir();
  try {
    const saPath = path.join(tmpDir, 'gac.json');
    const sample = {
      project_id: 'jcatendimento',
      client_email: 'firebase-adminsdk@jcatendimento.iam.gserviceaccount.com',
      private_key: 'REDACTED'
    };
    fs.writeFileSync(saPath, JSON.stringify(sample), 'utf8');

    const result = loadServiceAccount({ GOOGLE_APPLICATION_CREDENTIALS: saPath }, tmpDir);

    assert.equal(result.source, saPath);
    assert.deepEqual(result.credentialObject, sample);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('initFirebaseAdmin inicializa SDK modular v14, reutiliza app existente e suporta databaseId nomeado', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });

  const sample = {
    project_id: 'jcatendimento',
    client_email: 'firebase-adminsdk@jcatendimento.iam.gserviceaccount.com',
    private_key: privateKey
  };

  let initializedApp;
  try {
    const first = initFirebaseAdmin({
      env: {
        FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(sample),
        FIREBASE_PROJECT_ID: 'jcatendimento',
        FIREBASE_DATABASE_ID: ''
      }
    });
    initializedApp = first.app;

    assert.equal(first.projectId, 'jcatendimento');
    assert.equal(first.databaseId, '(default)');
    assert.equal(typeof first.auth.verifySessionCookie, 'function');
    assert.equal(typeof first.firestore.collection, 'function');
    assert.equal(getFirebaseAdmin().app, first.app);

    const second = initFirebaseAdmin({
      env: {
        FIREBASE_PROJECT_ID: 'jcatendimento',
        FIREBASE_DATABASE_ID: 'named-db'
      }
    });
    assert.equal(second.app, first.app);
    assert.equal(second.databaseId, 'named-db');
    assert.equal(typeof second.firestore.collection, 'function');
  } finally {
    if (initializedApp) {
      await deleteApp(initializedApp);
    }
  }
});
