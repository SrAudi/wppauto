import { initializeApp, getApps, getApp } from "firebase/app";
import { getAnalytics, isSupported } from "firebase/analytics";
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
  setPersistence,
  browserLocalPersistence
} from "firebase/auth";

let app = null;
let auth = null;
let analytics = null;
let initPromise = null;

async function fetchFirebaseWebConfig() {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 10000) : null;
  let res;
  try {
    res = await fetch("/api/auth/firebase-config", {
      credentials: "same-origin",
      cache: "no-store",
      ...(controller ? { signal: controller.signal } : {})
    });
  } catch (netErr) {
    const err = new Error("Falha ao buscar configuração de autenticação no servidor.");
    err.code = "auth/network-request-failed";
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
  let data = {};
  try {
    data = await res.json();
  } catch (_) {
    data = {};
  }
  if (!res.ok || !data || !data.config || !data.config.apiKey) {
    const err = new Error(data.message || "Configuração Firebase Web não encontrada no servidor.");
    err.code = "auth/firebase-config-missing";
    throw err;
  }
  return data.config;
}

function ensureInitialized() {
  if (auth) {
    return Promise.resolve({ app, auth });
  }
  if (!initPromise) {
    initPromise = fetchFirebaseWebConfig()
      .then((firebaseConfig) => {
        app = getApps().length ? getApp() : initializeApp(firebaseConfig);
        auth = getAuth(app);
        setPersistence(auth, browserLocalPersistence).catch(() => {});

        if (firebaseConfig.measurementId) {
          isSupported()
            .then((ok) => {
              if (ok) {
                analytics = getAnalytics(app);
              }
            })
            .catch(() => {});
        }
        return { app, auth };
      })
      .catch((err) => {
        initPromise = null;
        throw err;
      });
  }
  return initPromise;
}

const AUTH_ERROR_MESSAGES = {
  "auth/invalid-credential": "E-mail ou senha inválidos.",
  "auth/wrong-password": "E-mail ou senha inválidos.",
  "auth/user-not-found": "E-mail ou senha inválidos.",
  "auth/user-disabled": "Usuário desativado. Procure o administrador.",
  "auth/too-many-requests": "Muitas tentativas de login. Aguarde alguns instantes e tente novamente.",
  "auth/invalid-email": "Informe um e-mail válido.",
  "auth/missing-email": "Informe o e-mail.",
  "auth/missing-password": "Informe a senha.",
  "auth/network-request-failed": "Falha de conexão com o Firebase. Verifique sua internet.",
  "auth/firebase-config-missing": "Autenticação Firebase não configurada no servidor (.env). Contate o administrador."
};

function mapAuthError(err) {
  const code = err && typeof err.code === "string" ? err.code : "";
  return AUTH_ERROR_MESSAGES[code] || "Não foi possível realizar o login. Tente novamente.";
}

function getAnalyticsInstance() {
  return analytics;
}

async function signIn(email, password) {
  const ready = await ensureInitialized();
  return signInWithEmailAndPassword(ready.auth, email, password);
}

async function signOut() {
  try {
    const ready = await ensureInitialized();
    return await firebaseSignOut(ready.auth);
  } catch (_) {
    return undefined;
  }
}

async function getIdToken(forceRefresh = false) {
  try {
    const ready = await ensureInitialized();
    if (!ready.auth.currentUser && typeof ready.auth.authStateReady === "function") {
      await Promise.race([
        ready.auth.authStateReady(),
        new Promise((resolve) => setTimeout(resolve, 1500))
      ]);
    }
    if (!ready.auth.currentUser) {
      return null;
    }
    return ready.auth.currentUser.getIdToken(Boolean(forceRefresh));
  } catch (_) {
    return null;
  }
}

if (typeof window !== "undefined") {
  // Pré-carrega a configuração pública do .env do servidor em segundo plano (sem chaves fixas no bundle)
  ensureInitialized().catch(() => {});

  window.firebaseClient = {
    get app() { return app; },
    get auth() { return auth; },
    ensureInitialized,
    getAnalyticsInstance,
    signIn,
    signOut,
    getIdToken,
    mapAuthError
  };
}
