'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const { parseEnvContent, loadEnv } = require('../../src/utils/load-env');
const authRouter = require('../../src/routes/auth');
const authMiddleware = require('../../src/middleware/auth');
const aiRouter = require('../../src/routes/ai-copilot');
const gemini = require('../../src/services/gemini-copilot');
const olx = require('../../src/channels/olx');

const ROOT = path.resolve(__dirname, '..', '..');

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function withEnvOverrides(overrides, fn) {
  const backup = {};
  for (const k of Object.keys(overrides)) {
    backup[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (overrides[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = overrides[k];
    }
  }
  const restore = () => {
    for (const [k, v] of Object.entries(backup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test('load-env: parseEnvContent suporta BOM, CRLF, comentários inline pós-aspas, export com tab e JSON escapado', () => {
  const raw = '\uFEFF' + [
    '# comentário',
    'PORT="3000" # porta comentada',
    'export\tHOST=127.0.0.1',
    'API_KEY="AIza123456" # secret',
    "SINGLE_QUOTED='valor # preservado' # comentario fora",
    'PASS="abc # 123" # comment',
    'DOUBLE_MULTILINE="linha1\\nlinha2"',
    'FIREBASE_SERVICE_ACCOUNT_JSON="{\\"project_id\\":\\"proj-test\\",\\"private_key\\":\\"-----BEGIN KEY-----\\\\nABC\\\\n-----END KEY-----\\\\n\\"}" # inline',
    'EMPTY_VAL=',
  ].join('\r\n');

  const parsed = parseEnvContent(raw);
  assert.equal(parsed.PORT, '3000');
  assert.equal(parsed.HOST, '127.0.0.1');
  assert.equal(parsed.API_KEY, 'AIza123456');
  assert.equal(parsed.SINGLE_QUOTED, 'valor # preservado');
  assert.equal(parsed.PASS, 'abc # 123');
  assert.equal(parsed.DOUBLE_MULTILINE, 'linha1\nlinha2');
  assert.equal(parsed.EMPTY_VAL, '');

  const sa = JSON.parse(parsed.FIREBASE_SERVICE_ACCOUNT_JSON);
  assert.equal(sa.project_id, 'proj-test');
  assert.equal(sa.private_key, '-----BEGIN KEY-----\nABC\n-----END KEY-----\n');
});

test('load-env: respeita precedência OS env > .env.local > .env (e override=true quando solicitado)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpp-env-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, '.env'), 'A=from_env\nB=from_env\nC=from_env\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.env.local'), 'B=from_local\nC=from_local\n', 'utf8');

    const fakeEnv = { C: 'from_os' };
    const result = loadEnv({ rootDir: tmpDir, env: fakeEnv });
    assert.equal(result.loadedFiles.length, 2);
    assert.equal(fakeEnv.A, 'from_env');
    assert.equal(fakeEnv.B, 'from_local');
    assert.equal(fakeEnv.C, 'from_os');

    const fakeEnvOverride = { C: 'from_os' };
    loadEnv({ rootDir: tmpDir, env: fakeEnvOverride, override: true });
    assert.equal(fakeEnvOverride.C, 'from_local');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /api/auth/firebase-config serve apenas config pública do .env com no-store e retorna 503 se ausente', async () => {
  const app = express();
  app.use('/api/auth', authRouter);

  await withEnvOverrides({
    FIREBASE_WEB_API_KEY: 'AIzaTestWebKey123456',
    FIREBASE_WEB_AUTH_DOMAIN: 'demo-proj.firebaseapp.com',
    FIREBASE_WEB_PROJECT_ID: '',
    FIREBASE_PROJECT_ID: 'demo-proj',
    FIREBASE_WEB_STORAGE_BUCKET: 'demo-proj.firebasestorage.app',
    FIREBASE_WEB_MESSAGING_SENDER_ID: '123456789012',
    FIREBASE_WEB_APP_ID: '1:123456789012:web:abcdef123456',
    FIREBASE_WEB_MEASUREMENT_ID: 'G-TEST12345',
    GEMINI_API_KEY: 'AIzaShouldNeverLeak999',
    SEED_ADMIN_PASSWORD: 'super-secret-password',
  }, async () => {
    await withServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/auth/firebase-config`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('cache-control') || '', /no-store/i);
      const body = await res.json();
      assert.equal(body.error, null);
      assert.deepEqual(body.config, {
        apiKey: 'AIzaTestWebKey123456',
        authDomain: 'demo-proj.firebaseapp.com',
        projectId: 'demo-proj',
        storageBucket: 'demo-proj.firebasestorage.app',
        messagingSenderId: '123456789012',
        appId: '1:123456789012:web:abcdef123456',
        measurementId: 'G-TEST12345',
      });
      const serialized = JSON.stringify(body);
      assert.equal(serialized.includes('AIzaShouldNeverLeak999'), false);
      assert.equal(serialized.includes('super-secret-password'), false);
    });
  });

  await withEnvOverrides({
    FIREBASE_WEB_API_KEY: '',
    FIREBASE_WEB_AUTH_DOMAIN: '',
    FIREBASE_WEB_PROJECT_ID: '',
    FIREBASE_PROJECT_ID: '',
    FIREBASE_WEB_APP_ID: '',
  }, async () => {
    await withServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/auth/firebase-config`);
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.error, 'firebase_web_nao_configurado');
    });
  });
});

test('isCookieSecure respeita SESSION_COOKIE_SECURE e faz fallback para NODE_ENV=production', () => {
  assert.equal(authMiddleware.isCookieSecure({ NODE_ENV: 'development', SESSION_COOKIE_SECURE: 'true' }), true);
  assert.equal(authMiddleware.isCookieSecure({ NODE_ENV: 'development', SESSION_COOKIE_SECURE: '1' }), true);
  assert.equal(authMiddleware.isCookieSecure({ NODE_ENV: 'production', SESSION_COOKIE_SECURE: 'false' }), false);
  assert.equal(authMiddleware.isCookieSecure({ NODE_ENV: 'production', SESSION_COOKIE_SECURE: '0' }), false);
  assert.equal(authMiddleware.isCookieSecure({ NODE_ENV: 'production', SESSION_COOKIE_SECURE: '' }), true);
  assert.equal(authMiddleware.isCookieSecure({ NODE_ENV: 'development' }), false);
});

test('Gemini resolveEffectiveConfig lê GEMINI_API_KEY e GEMINI_MODEL do .env, prioriza Firestore e respeita clear_api_key', async () => {
  // 1. Fallback puro para env
  const fromEnv = gemini.resolveEffectiveConfig(
    { enabled: true },
    { GEMINI_API_KEY: 'AIzaEnvGeminiKey9876', GEMINI_MODEL: 'gemini-3.5-flash' }
  );
  assert.equal(fromEnv.api_key, 'AIzaEnvGeminiKey9876');
  assert.equal(fromEnv.api_key_source, 'env');
  assert.equal(fromEnv.model, 'gemini-3.5-flash');
  assert.equal(fromEnv.env_api_key_available, true);

  const sanitizedEnv = gemini.sanitizeConfigForClient(fromEnv);
  assert.equal(sanitizedEnv.has_api_key, true);
  assert.equal(sanitizedEnv.api_key_source, 'env');
  assert.equal(sanitizedEnv.api_key_masked, 'AIza••••9876');
  assert.equal('api_key' in sanitizedEnv, false);

  // 2. Sobrescrita do Firestore tem precedência sobre env
  const fromFs = gemini.resolveEffectiveConfig(
    { enabled: true, api_key: 'AIzaFsOverride1111', model: 'gemini-3.5-flash-lite' },
    { GEMINI_API_KEY: 'AIzaEnvGeminiKey9876', GEMINI_MODEL: 'gemini-3.5-flash' }
  );
  assert.equal(fromFs.api_key, 'AIzaFsOverride1111');
  assert.equal(fromFs.api_key_source, 'firestore');
  assert.equal(fromFs.model, 'gemini-3.5-flash-lite');

  // 3. Admin limpou explicitamente -> não ressuscita env
  const cleared = gemini.resolveEffectiveConfig(
    { enabled: true, api_key: '', api_key_cleared: true },
    { GEMINI_API_KEY: 'AIzaEnvGeminiKey9876' }
  );
  assert.equal(cleared.api_key, '');
  assert.equal(cleared.api_key_source, 'none');

  // 4. Integração nas rotas /api/ai/status, /config e PUT clear_api_key / use_env_api_key
  const configs = new Map([['gemini_copilot', { enabled: true }]]);
  const fakeDb = {
    users: { getByIdWithRelations: async () => ({ id: 'u_adm', nome: 'Admin', cargo_id: 'admin', cargo_nivel: 3, ativo: true }) },
    roles: { getPermissions: async () => ['ai.use', 'ai.manage'] },
    channelConfigs: {
      get: async (id) => configs.get(id) || null,
      set: async (id, patch) => {
        const next = { ...(configs.get(id) || {}), ...patch };
        configs.set(id, next);
        return next;
      },
    },
    auditLogs: { create: async () => ({ id: 'a1' }) },
  };
  authMiddleware.setAuthDepsForTest({ db: fakeDb, auth: { verifyIdToken: async () => ({ uid: 'u_adm' }) } });

  try {
    await withEnvOverrides({ GEMINI_API_KEY: 'AIzaRouteEnvKey4321', GEMINI_MODEL: 'gemini-3.5-flash' }, async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/ai', aiRouter);

      await withServer(app, async (baseUrl) => {
        const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };

        const st = await (await fetch(`${baseUrl}/api/ai/status`, { headers })).json();
        assert.equal(st.status.configured, true);
        assert.equal(st.status.api_key_source, 'env');
        assert.equal(st.status.model, 'gemini-3.5-flash');

        const cfg = await (await fetch(`${baseUrl}/api/ai/config`, { headers })).json();
        assert.equal(cfg.config.has_api_key, true);
        assert.equal(cfg.config.api_key_source, 'env');
        assert.equal(cfg.config.api_key_masked, 'AIza••••4321');
        assert.equal('api_key' in cfg.config, false);

        const putClear = await (await fetch(`${baseUrl}/api/ai/config`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ clear_api_key: true }),
        })).json();
        assert.equal(putClear.config.has_api_key, false);
        assert.equal(putClear.config.api_key_source, 'none');
        assert.equal(putClear.config.env_api_key_available, true);
        assert.equal(putClear.config.model, 'gemini-3.5-flash'); // atualização parcial não sobrescreve GEMINI_MODEL do .env

        const putRestore = await (await fetch(`${baseUrl}/api/ai/config`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ use_env_api_key: true }),
        })).json();
        assert.equal(putRestore.config.has_api_key, true);
        assert.equal(putRestore.config.api_key_source, 'env');
        assert.equal(putRestore.config.model, 'gemini-3.5-flash');
      });
    });
  } finally {
    authMiddleware.setAuthDepsForTest(null);
  }
});

test('OLX channel suporta OLX_CLIENT_SECRET via variável de ambiente sem expor segredo em getPublicStatus', async () => {
  await withEnvOverrides({
    OLX_CLIENT_ID: 'olx-client-env',
    OLX_CLIENT_SECRET: 'olx-secret-env-999',
    OLX_ACCESS_TOKEN: 'olx-token-env-123',
  }, async () => {
    const emptyDb = { channelConfigs: { get: async () => null } };
    const cfg = await olx.getConfig(emptyDb);
    assert.equal(cfg.client_id, 'olx-client-env');
    assert.equal(cfg.client_secret, 'olx-secret-env-999');

    const pub = await olx.getPublicStatus(emptyDb);
    assert.equal(pub.has_client_secret, true);
    assert.equal(pub.has_token, true);
    assert.equal(JSON.stringify(pub).includes('olx-secret-env-999'), false);
    assert.equal(JSON.stringify(pub).includes('olx-token-env-123'), false);
  });
});

test('Segurança estática: código-fonte, bundle cliente, login.html e .env.example não contêm chaves ou senhas fixas', () => {
  const filesToAudit = [
    'src/client/firebase-init.js',
    'public/js/firebase-bundle.js',
    'public/login.html',
    '.env.example',
    'src/firebase-admin.js',
    'src/server.js',
    'src/db.js',
    'README.md',
    'start.bat',
    'docs/INSTALACAO.md',
  ];

  for (const rel of filesToAudit) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(content, /AIza[0-9A-Za-z_-]{20,}/, `${rel} não deve conter chave Google/Firebase fixa`);
    assert.doesNotMatch(content, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, `${rel} não deve conter chave privada`);
    assert.doesNotMatch(content, /admin123/i, `${rel} não deve conter senha padrão fixa admin123`);
    assert.doesNotMatch(content, /jcatendimento/i, `${rel} não deve conter ID de projeto fixo jcatendimento`);
  }

  const appHtml = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.ok(appHtml.includes('id="btnIaUseEnvKey"'), 'app.html deve conter botão para reativar chave Gemini do .env');
  const aiClientJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'ai-copilot.js'), 'utf8');
  assert.ok(aiClientJs.includes('usarChaveEnv'), 'ai-copilot.js deve implementar usarChaveEnv()');
  assert.ok(aiClientJs.includes('use_env_api_key: true'), 'ai-copilot.js deve enviar use_env_api_key: true');

  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(gitignore, /^\.env$/m);
  assert.match(gitignore, /^\.env\.local$/m);
  assert.match(gitignore, /firebase-service-account\.json/);
});
