'use strict';

/**
 * channels/instagram.js — Integração oficial gratuita com Instagram Direct
 * (Instagram API with Instagram Login — graph.instagram.com/v21.0) + suporte a
 * contatos simulados (prefixo sim_) para testes locais da Abordagem B.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const defaultDb = require('../db');
const { UPLOAD_DIR } = require('../middleware/upload');

const GRAPH_API_VERSION = 'v21.0';
const GRAPH_API_BASE = `https://graph.instagram.com/${GRAPH_API_VERSION}`;
const GRAPH_REFRESH_URL = 'https://graph.instagram.com/refresh_access_token';

const WINDOW_24H_MS = 24 * 60 * 60 * 1000;
const WINDOW_7D_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MEDIA_TTL_MS = 10 * 60 * 1000;
const TOKEN_REFRESH_THRESHOLD_MS = 10 * 24 * 60 * 60 * 1000;
const MAX_INCOMING_MEDIA_BYTES = parseInt(process.env.MAX_UPLOAD_MB || '10', 10) * 1024 * 1024;

const SUPPORTED_OUTGOING_MEDIA_TYPES = new Set(['image', 'audio', 'video']);

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.m4a',
  'audio/wav': '.wav',
  'audio/webm': '.webm',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
};

let ioRef = null;
let refreshIntervalHandle = null;

function setIo(io) {
  ioRef = io || null;
}

function isSimulatedContact(contato) {
  return Boolean(contato && String(contato.ig_user_id || '').startsWith('sim_'));
}

function isSafeFilename(filename) {
  if (!filename || typeof filename !== 'string') return false;
  if (filename.includes('\0') || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    return false;
  }
  return filename.trim().length > 0 && filename === filename.trim();
}

function extractFilenameFromMediaPath(mediaPath) {
  if (!mediaPath || typeof mediaPath !== 'string') return null;
  const clean = mediaPath.split('?')[0].split('#')[0].trim();
  if (clean.startsWith('/api/uploads/')) {
    try {
      const decoded = decodeURIComponent(clean.slice('/api/uploads/'.length));
      return isSafeFilename(decoded) ? decoded : null;
    } catch (e) {
      return null;
    }
  }
  return isSafeFilename(clean) ? clean : null;
}

function getWindowStatus(lastCustomerMessageAt, now = Date.now()) {
  if (lastCustomerMessageAt == null || !Number.isFinite(Number(lastCustomerMessageAt))) {
    return 'open_24h';
  }
  const diff = Number(now) - Number(lastCustomerMessageAt);
  if (diff <= WINDOW_24H_MS) return 'open_24h';
  if (diff <= WINDOW_7D_MS) return 'human_agent_7d';
  return 'expired';
}

function verifySignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret || !signatureHeader || rawBody == null) return false;
  const sigStr = String(signatureHeader).trim();
  if (!sigStr.startsWith('sha256=')) return false;
  const receivedHex = sigStr.slice('sha256='.length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(receivedHex)) return false;

  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  const expectedHex = crypto.createHmac('sha256', String(appSecret)).update(buf).digest('hex');

  try {
    return crypto.timingSafeEqual(Buffer.from(receivedHex, 'hex'), Buffer.from(expectedHex, 'hex'));
  } catch (e) {
    return false;
  }
}

function signMediaUrl(filename, { publicBaseUrl, appSecret, ttlMs = DEFAULT_MEDIA_TTL_MS, now = Date.now() } = {}) {
  if (!isSafeFilename(filename)) return null;
  if (!publicBaseUrl || !appSecret) return null;
  const base = String(publicBaseUrl).trim().replace(/\/+$/, '');
  if (!/^https:\/\//i.test(base)) return null;

  const exp = Number(now) + Math.max(1000, Number(ttlMs) || DEFAULT_MEDIA_TTL_MS);
  const sig = crypto.createHmac('sha256', String(appSecret)).update(`${filename}:${exp}`).digest('hex');
  return `${base}/api/webhooks/instagram/media/${encodeURIComponent(filename)}?exp=${exp}&sig=${sig}`;
}

function verifyMediaSignature(filename, exp, sig, appSecret, now = Date.now()) {
  if (!isSafeFilename(filename) || !appSecret || !sig) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum <= Number(now)) return false;
  const sigStr = String(sig).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sigStr)) return false;

  const expectedHex = crypto.createHmac('sha256', String(appSecret)).update(`${filename}:${expNum}`).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sigStr, 'hex'), Buffer.from(expectedHex, 'hex'));
  } catch (e) {
    return false;
  }
}

async function getConfig(db = defaultDb) {
  let saved = null;
  try {
    if (db && db.channelConfigs && typeof db.channelConfigs.get === 'function') {
      saved = await db.channelConfigs.get('instagram');
    }
  } catch (e) {
    saved = null;
  }

  const accessToken = (saved && saved.access_token) || process.env.IG_ACCESS_TOKEN || '';
  const igUserId = (saved && saved.ig_user_id) || process.env.IG_USER_ID || '';
  const igUsername = (saved && saved.ig_username) || process.env.IG_USERNAME || '';
  const appSecret = (saved && saved.app_secret) || process.env.IG_APP_SECRET || '';
  const verifyToken = (saved && saved.verify_token) || process.env.IG_VERIFY_TOKEN || '';
  const publicBaseUrl = (saved && saved.public_base_url) || process.env.IG_PUBLIC_BASE_URL || '';
  const enabled = saved && saved.enabled !== undefined ? Boolean(saved.enabled) : Boolean(accessToken);

  return {
    enabled,
    ig_user_id: String(igUserId).trim(),
    ig_username: String(igUsername).trim().replace(/^@+/, ''),
    access_token: String(accessToken).trim(),
    token_expires_at: saved && saved.token_expires_at ? Number(saved.token_expires_at) : null,
    app_secret: String(appSecret).trim(),
    verify_token: String(verifyToken).trim(),
    public_base_url: String(publicBaseUrl).trim().replace(/\/+$/, ''),
    connected: Boolean(saved && saved.connected && accessToken),
    last_webhook_at: saved && saved.last_webhook_at ? Number(saved.last_webhook_at) : null,
    last_error: saved && saved.last_error ? String(saved.last_error) : null,
    updated_at: saved && saved.updated_at ? Number(saved.updated_at) : null,
  };
}

async function getPublicStatus(db = defaultDb) {
  const cfg = await getConfig(db);
  let status = 'desconectado';
  if (cfg.enabled && cfg.access_token && cfg.connected) {
    status = 'conectado';
  } else if (cfg.access_token || cfg.verify_token || cfg.app_secret) {
    status = 'configurado';
  }
  return {
    channel: 'instagram',
    status,
    enabled: cfg.enabled,
    ig_user_id: cfg.ig_user_id || null,
    ig_username: cfg.ig_username || null,
    has_token: Boolean(cfg.access_token),
    has_app_secret: Boolean(cfg.app_secret),
    has_verify_token: Boolean(cfg.verify_token),
    public_base_url: cfg.public_base_url || null,
    webhook_path: '/api/webhooks/instagram',
    token_expires_at: cfg.token_expires_at,
    last_webhook_at: cfg.last_webhook_at,
    last_error: cfg.last_error,
    simulator_available: true,
  };
}

async function emitStatus(db = defaultDb) {
  const pub = await getPublicStatus(db);
  if (ioRef) {
    ioRef.emit('ig:status', pub);
  }
  return pub;
}

async function testConnection({ db = defaultDb, configOverride = null, fetchImpl = global.fetch } = {}) {
  const cfg = configOverride || (await getConfig(db));
  if (!cfg.access_token) {
    return { ok: false, error: 'ig_token_ausente', message: 'Access Token do Instagram não configurado.' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'fetch_indisponivel', message: 'Cliente HTTP (fetch) indisponível neste ambiente.' };
  }

  try {
    const res = await fetchImpl(`${GRAPH_API_BASE}/me?fields=id,username,name`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${cfg.access_token}` },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      const errMsg = (data.error && data.error.message) || `HTTP ${res.status}`;
      return { ok: false, error: 'ig_auth_invalida', message: errMsg };
    }
    return {
      ok: true,
      ig_user_id: data.id ? String(data.id) : cfg.ig_user_id,
      ig_username: data.username ? String(data.username).replace(/^@+/, '') : cfg.ig_username,
      name: data.name || null,
    };
  } catch (err) {
    return { ok: false, error: 'ig_rede_erro', message: err.message || 'Falha ao consultar a Graph API.' };
  }
}

async function sendText({
  contato,
  conversation = null,
  text,
  isAutomation = false,
  db = defaultDb,
  configOverride = null,
  fetchImpl = global.fetch,
  now = Date.now(),
} = {}) {
  if (!contato || !contato.ig_user_id) {
    return { ok: false, status: 'erro', error: 'ig_destinatario_invalido', message: 'Contato sem ig_user_id.' };
  }
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    return { ok: false, status: 'erro', error: 'mensagem_vazia', message: 'Texto da mensagem é obrigatório.' };
  }

  if (isSimulatedContact(contato)) {
    const simId = `sim_out_${uuidv4()}`;
    return {
      ok: true,
      simulated: true,
      status: 'enviado',
      igMessageId: simId,
      externalMessageId: simId,
    };
  }

  const windowStatus = getWindowStatus(conversation && conversation.last_customer_message_at, now);
  if (windowStatus === 'expired') {
    return {
      ok: false,
      status: 'erro',
      error: 'ig_window_expired',
      message: 'Janela de atendimento do Instagram expirada (> 7 dias desde a última mensagem do cliente).',
    };
  }
  if (windowStatus === 'human_agent_7d' && isAutomation) {
    return {
      ok: false,
      status: 'erro',
      error: 'ig_window_expired',
      message: 'Automações só podem enviar dentro da janela de 24h do Instagram.',
    };
  }

  const cfg = configOverride || (await getConfig(db));
  if (!cfg.enabled || !cfg.access_token) {
    return {
      ok: false,
      status: 'pendente_envio',
      error: 'ig_nao_conectado',
      message: 'Instagram Direct não está configurado/conectado.',
    };
  }

  const body = {
    recipient: { id: String(contato.ig_user_id) },
    message: { text: cleanText.slice(0, 1000) },
  };
  if (windowStatus === 'human_agent_7d') {
    body.messaging_type = 'MESSAGE_TAG';
    body.tag = 'HUMAN_AGENT';
  }

  try {
    const res = await fetchImpl(`${GRAPH_API_BASE}/me/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      const code = data.error && data.error.code;
      const subcode = data.error && data.error.error_subcode;
      const isWinErr = code === 10 || subcode === 2534022;
      return {
        ok: false,
        status: 'erro',
        error: isWinErr ? 'ig_window_expired' : 'ig_send_error',
        message: (data.error && data.error.message) || `Erro Meta Graph API (HTTP ${res.status})`,
      };
    }
    const mid = data.message_id || null;
    return {
      ok: true,
      status: 'enviado',
      igMessageId: mid,
      externalMessageId: mid,
    };
  } catch (err) {
    return { ok: false, status: 'erro', error: 'ig_rede_erro', message: err.message || 'Falha de rede ao enviar Direct.' };
  }
}

async function sendMedia({
  contato,
  conversation = null,
  type = 'image',
  mediaPath = null,
  filePath = null,
  content = '',
  db = defaultDb,
  configOverride = null,
  fetchImpl = global.fetch,
  now = Date.now(),
} = {}) {
  if (!SUPPORTED_OUTGOING_MEDIA_TYPES.has(type)) {
    return {
      ok: false,
      status: 'erro',
      error: 'ig_media_unsupported',
      message: 'O Instagram Direct aceita envio apenas de imagem, áudio e vídeo.',
    };
  }

  if (isSimulatedContact(contato)) {
    const simId = `sim_out_${uuidv4()}`;
    return {
      ok: true,
      simulated: true,
      status: 'enviado',
      igMessageId: simId,
      externalMessageId: simId,
    };
  }

  const windowStatus = getWindowStatus(conversation && conversation.last_customer_message_at, now);
  if (windowStatus === 'expired') {
    return {
      ok: false,
      status: 'erro',
      error: 'ig_window_expired',
      message: 'Janela de atendimento do Instagram expirada (> 7 dias).',
    };
  }

  const cfg = configOverride || (await getConfig(db));
  if (!cfg.enabled || !cfg.access_token) {
    return { ok: false, status: 'pendente_envio', error: 'ig_nao_conectado', message: 'Instagram Direct não está conectado.' };
  }

  const filename = extractFilenameFromMediaPath(mediaPath) || (filePath ? path.basename(filePath) : null);
  const signedUrl = signMediaUrl(filename, {
    publicBaseUrl: cfg.public_base_url,
    appSecret: cfg.app_secret,
    now,
  });
  if (!signedUrl) {
    return {
      ok: false,
      status: 'erro',
      error: 'ig_public_url_required',
      message: 'Configure a URL Pública HTTPS (túnel) e o App Secret na aba Instagram para enviar mídias reais.',
    };
  }

  const body = {
    recipient: { id: String(contato.ig_user_id) },
    message: {
      attachment: {
        type,
        payload: { url: signedUrl, is_reusable: false },
      },
    },
  };
  if (windowStatus === 'human_agent_7d') {
    body.messaging_type = 'MESSAGE_TAG';
    body.tag = 'HUMAN_AGENT';
  }

  try {
    const res = await fetchImpl(`${GRAPH_API_BASE}/me/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      return {
        ok: false,
        status: 'erro',
        error: 'ig_send_error',
        message: (data.error && data.error.message) || `Erro Meta Graph API (HTTP ${res.status})`,
      };
    }

    if (content && String(content).trim()) {
      await sendText({ contato, conversation, text: content, db, configOverride: cfg, fetchImpl, now });
    }

    const mid = data.message_id || null;
    return {
      ok: true,
      status: 'enviado',
      igMessageId: mid,
      externalMessageId: mid,
    };
  } catch (err) {
    return { ok: false, status: 'erro', error: 'ig_rede_erro', message: err.message || 'Falha de rede ao enviar mídia no Direct.' };
  }
}

async function sendOutgoing(params = {}) {
  if (params.mediaPath || params.filePath) {
    return sendMedia(params);
  }
  return sendText(params);
}

async function sendAutomationText({ db = defaultDb, conversation, contact, text, configOverride = null, fetchImpl = global.fetch } = {}) {
  const res = await sendText({
    contato: contact,
    conversation,
    text,
    isAutomation: true,
    db,
    configOverride,
    fetchImpl,
  });
  return res;
}

async function fetchUserProfile(igUserId, { db = defaultDb, configOverride = null, fetchImpl = global.fetch } = {}) {
  if (!igUserId || String(igUserId).startsWith('sim_')) return null;
  const cfg = configOverride || (await getConfig(db));
  if (!cfg.access_token || typeof fetchImpl !== 'function') return null;

  try {
    const res = await fetchImpl(`${GRAPH_API_BASE}/${encodeURIComponent(String(igUserId))}?fields=name,username,profile_pic`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${cfg.access_token}` },
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || data.error) return null;
    return {
      name: data.name || null,
      username: data.username ? String(data.username).replace(/^@+/, '') : null,
      avatar_url: data.profile_pic || null,
    };
  } catch (e) {
    return null;
  }
}

async function fetchAvatarBuffer(contato, { fetchImpl = global.fetch } = {}) {
  if (!contato || !contato.avatar_url || typeof fetchImpl !== 'function') return null;
  const url = String(contato.avatar_url).trim();
  if (!/^https:\/\//i.test(url)) return null;
  try {
    const res = await fetchImpl(url);
    if (!res.ok) return null;
    const contentType = res.headers && typeof res.headers.get === 'function'
      ? (res.headers.get('content-type') || 'image/jpeg')
      : 'image/jpeg';
    const arrBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrBuf);
    if (buffer.length === 0 || buffer.length > MAX_INCOMING_MEDIA_BYTES) return null;
    return { buffer, contentType };
  } catch (e) {
    return null;
  }
}

async function downloadIncomingMedia(url, attachmentType = 'image', { fetchImpl = global.fetch, uploadDir = UPLOAD_DIR } = {}) {
  if (!url || !/^https:\/\//i.test(String(url)) || typeof fetchImpl !== 'function') return null;
  try {
    const res = await fetchImpl(String(url));
    if (!res.ok) return null;
    const contentTypeRaw = (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '';
    const mime = contentTypeRaw.split(';')[0].trim().toLowerCase() || (
      attachmentType === 'video' ? 'video/mp4' : attachmentType === 'audio' ? 'audio/mp4' : 'image/jpeg'
    );
    const arrBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrBuf);
    if (buffer.length === 0 || buffer.length > MAX_INCOMING_MEDIA_BYTES) return null;

    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    const ext = MIME_TO_EXT[mime] || (attachmentType === 'video' ? '.mp4' : attachmentType === 'audio' ? '.m4a' : '.jpg');
    const filename = `ig-${Date.now()}-${uuidv4().slice(0, 8)}${ext}`;
    fs.writeFileSync(path.join(uploadDir, filename), buffer);
    return {
      media_path: `/api/uploads/${filename}`,
      media_mime: mime,
      media_name: filename,
    };
  } catch (e) {
    return null;
  }
}

async function refreshLongLivedTokenIfNeeded({ db = defaultDb, fetchImpl = global.fetch, now = Date.now() } = {}) {
  const cfg = await getConfig(db);
  if (!cfg.enabled || !cfg.access_token || !cfg.token_expires_at) return { refreshed: false };
  const remaining = cfg.token_expires_at - Number(now);
  if (remaining > TOKEN_REFRESH_THRESHOLD_MS) return { refreshed: false };
  if (typeof fetchImpl !== 'function') return { refreshed: false };

  try {
    const url = `${GRAPH_REFRESH_URL}?grant_type=ig_refresh_token&access_token=${encodeURIComponent(cfg.access_token)}`;
    const res = await fetchImpl(url, { method: 'GET' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      return { refreshed: false, error: (data.error && data.error.message) || `HTTP ${res.status}` };
    }
    const expiresInMs = (Number(data.expires_in) || 5184000) * 1000;
    await db.channelConfigs.set('instagram', {
      access_token: data.access_token,
      token_expires_at: Number(now) + expiresInMs,
      last_error: null,
    });
    return { refreshed: true, token_expires_at: Number(now) + expiresInMs };
  } catch (err) {
    return { refreshed: false, error: err.message };
  }
}

function startTokenRefreshScheduler(db = defaultDb) {
  if (refreshIntervalHandle) return;
  const TWELVE_HOURS = 12 * 60 * 60 * 1000;
  refreshIntervalHandle = setInterval(() => {
    refreshLongLivedTokenIfNeeded({ db }).catch((err) => {
      console.error('[instagram] Erro na renovação automática de token:', err.message);
    });
  }, TWELVE_HOURS);
  if (typeof refreshIntervalHandle.unref === 'function') {
    refreshIntervalHandle.unref();
  }
}

module.exports = {
  name: 'instagram',
  GRAPH_API_BASE,
  WINDOW_24H_MS,
  WINDOW_7D_MS,
  DEFAULT_MEDIA_TTL_MS,
  setIo,
  isSimulatedContact,
  isSafeFilename,
  extractFilenameFromMediaPath,
  getWindowStatus,
  verifySignature,
  signMediaUrl,
  verifyMediaSignature,
  getConfig,
  getPublicStatus,
  emitStatus,
  testConnection,
  sendText,
  sendMedia,
  sendOutgoing,
  sendAutomationText,
  fetchUserProfile,
  fetchAvatarBuffer,
  downloadIncomingMedia,
  refreshLongLivedTokenIfNeeded,
  startTokenRefreshScheduler,
};
