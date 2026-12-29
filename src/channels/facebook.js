'use strict';

/**
 * channels/facebook.js — Integração oficial gratuita com Facebook Messenger (Página)
 * via Meta Graph API (graph.facebook.com/v21.0) + suporte a contatos simulados
 * (prefixo sim_fb_) para testes locais da Abordagem B.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const defaultDb = require('../db');
const { UPLOAD_DIR } = require('../middleware/upload');

const GRAPH_API_VERSION = 'v21.0';
const GRAPH_API_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;

const WINDOW_24H_MS = 24 * 60 * 60 * 1000;
const WINDOW_7D_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MEDIA_TTL_MS = 10 * 60 * 1000;
const MAX_INCOMING_MEDIA_BYTES = parseInt(process.env.MAX_UPLOAD_MB || '10', 10) * 1024 * 1024;
const SUPPORTED_OUTGOING_MEDIA_TYPES = new Set(['image', 'audio', 'video', 'file']);

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.m4a',
  'audio/wav': '.wav',
  'audio/webm': '.webm',
  'video/mp4': '.mp4',
  'application/pdf': '.pdf',
};

let ioRef = null;

function setIo(io) {
  ioRef = io || null;
}

function isSimulatedContact(contato) {
  return Boolean(contato && String(contato.fb_psid || '').startsWith('sim_fb_'));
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
  if (!isSafeFilename(filename) || !publicBaseUrl || !appSecret) return null;
  const base = String(publicBaseUrl).trim().replace(/\/+$/, '');
  if (!/^https:\/\//i.test(base)) return null;

  const exp = Number(now) + Math.max(1000, Number(ttlMs) || DEFAULT_MEDIA_TTL_MS);
  const sig = crypto.createHmac('sha256', String(appSecret)).update(`fb:${filename}:${exp}`).digest('hex');
  return `${base}/api/webhooks/facebook/media/${encodeURIComponent(filename)}?exp=${exp}&sig=${sig}`;
}

function verifyMediaSignature(filename, exp, sig, appSecret, now = Date.now()) {
  if (!isSafeFilename(filename) || !appSecret || !sig) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum <= Number(now)) return false;
  const sigStr = String(sig).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sigStr)) return false;

  const expectedHex = crypto.createHmac('sha256', String(appSecret)).update(`fb:${filename}:${expNum}`).digest('hex');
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
      saved = await db.channelConfigs.get('facebook');
    }
  } catch (e) {
    saved = null;
  }

  const pageAccessToken = (saved && saved.page_access_token) || process.env.FB_PAGE_ACCESS_TOKEN || '';
  const pageId = (saved && saved.page_id) || process.env.FB_PAGE_ID || '';
  const pageName = (saved && saved.page_name) || process.env.FB_PAGE_NAME || '';
  const appSecret = (saved && saved.app_secret) || process.env.FB_APP_SECRET || '';
  const verifyToken = (saved && saved.verify_token) || process.env.FB_VERIFY_TOKEN || '';
  const publicBaseUrl = (saved && saved.public_base_url) || process.env.FB_PUBLIC_BASE_URL || '';
  const enabled = saved && saved.enabled !== undefined ? Boolean(saved.enabled) : Boolean(pageAccessToken);

  return {
    enabled,
    page_id: String(pageId).trim(),
    page_name: String(pageName).trim(),
    page_access_token: String(pageAccessToken).trim(),
    app_secret: String(appSecret).trim(),
    verify_token: String(verifyToken).trim(),
    public_base_url: String(publicBaseUrl).trim().replace(/\/+$/, ''),
    connected: Boolean(saved && saved.connected && pageAccessToken),
    last_webhook_at: saved && saved.last_webhook_at ? Number(saved.last_webhook_at) : null,
    last_error: saved && saved.last_error ? String(saved.last_error) : null,
    updated_at: saved && saved.updated_at ? Number(saved.updated_at) : null,
  };
}

async function getPublicStatus(db = defaultDb) {
  const cfg = await getConfig(db);
  let status = 'desconectado';
  if (cfg.enabled && cfg.page_access_token && cfg.connected) {
    status = 'conectado';
  } else if (cfg.page_access_token || cfg.verify_token || cfg.app_secret) {
    status = 'configurado';
  }
  return {
    channel: 'facebook',
    status,
    enabled: cfg.enabled,
    page_id: cfg.page_id || null,
    page_name: cfg.page_name || null,
    has_token: Boolean(cfg.page_access_token),
    has_app_secret: Boolean(cfg.app_secret),
    has_verify_token: Boolean(cfg.verify_token),
    public_base_url: cfg.public_base_url || null,
    webhook_path: '/api/webhooks/facebook',
    last_webhook_at: cfg.last_webhook_at,
    last_error: cfg.last_error,
    simulator_available: true,
  };
}

async function emitStatus(db = defaultDb) {
  const pub = await getPublicStatus(db);
  if (ioRef) ioRef.emit('fb:status', pub);
  return pub;
}

async function testConnection({ db = defaultDb, configOverride = null, fetchImpl = global.fetch } = {}) {
  const cfg = configOverride || (await getConfig(db));
  if (!cfg.page_access_token) {
    return { ok: false, error: 'fb_token_ausente', message: 'Page Access Token do Facebook não configurado.' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'fetch_indisponivel', message: 'Cliente HTTP (fetch) indisponível.' };
  }
  try {
    const res = await fetchImpl(`${GRAPH_API_BASE}/me?fields=id,name&access_token=${encodeURIComponent(cfg.page_access_token)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      return { ok: false, error: 'fb_auth_invalida', message: (data.error && data.error.message) || `HTTP ${res.status}` };
    }
    return {
      ok: true,
      page_id: data.id ? String(data.id) : cfg.page_id,
      page_name: data.name ? String(data.name) : cfg.page_name,
    };
  } catch (err) {
    return { ok: false, error: 'fb_rede_erro', message: err.message || 'Falha ao consultar Graph API.' };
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
  if (!contato || !contato.fb_psid) {
    return { ok: false, status: 'erro', error: 'fb_destinatario_invalido', message: 'Contato sem PSID do Facebook.' };
  }
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    return { ok: false, status: 'erro', error: 'mensagem_vazia', message: 'Texto da mensagem é obrigatório.' };
  }

  if (isSimulatedContact(contato)) {
    const simId = `sim_fb_out_${uuidv4()}`;
    return { ok: true, simulated: true, status: 'enviado', fbMessageId: simId, externalMessageId: simId };
  }

  const win = getWindowStatus(conversation && conversation.last_customer_message_at, now);
  if (win === 'expired') {
    return { ok: false, status: 'erro', error: 'fb_window_expired', message: 'Janela de atendimento do Facebook Messenger expirada (> 7 dias).' };
  }
  if (win === 'human_agent_7d' && isAutomation) {
    return { ok: false, status: 'erro', error: 'fb_window_expired', message: 'Automações no Facebook só podem enviar dentro de 24h.' };
  }

  const cfg = configOverride || (await getConfig(db));
  if (!cfg.enabled || !cfg.page_access_token) {
    return { ok: false, status: 'pendente_envio', error: 'fb_nao_conectado', message: 'Facebook Messenger não conectado.' };
  }

  const body = {
    recipient: { id: String(contato.fb_psid) },
    message: { text: cleanText.slice(0, 2000) },
    messaging_type: win === 'human_agent_7d' ? 'MESSAGE_TAG' : 'RESPONSE',
  };
  if (win === 'human_agent_7d') body.tag = 'HUMAN_AGENT';

  try {
    const res = await fetchImpl(`${GRAPH_API_BASE}/me/messages?access_token=${encodeURIComponent(cfg.page_access_token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      return { ok: false, status: 'erro', error: 'fb_send_error', message: (data.error && data.error.message) || `HTTP ${res.status}` };
    }
    const mid = data.message_id || null;
    return { ok: true, status: 'enviado', fbMessageId: mid, externalMessageId: mid };
  } catch (err) {
    return { ok: false, status: 'erro', error: 'fb_rede_erro', message: err.message || 'Erro de rede ao enviar Messenger.' };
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
  const fbType = type === 'document' ? 'file' : type;
  if (!SUPPORTED_OUTGOING_MEDIA_TYPES.has(fbType)) {
    return { ok: false, status: 'erro', error: 'fb_media_unsupported', message: 'Tipo de mídia não suportado no Facebook Messenger.' };
  }

  if (isSimulatedContact(contato)) {
    const simId = `sim_fb_out_${uuidv4()}`;
    return { ok: true, simulated: true, status: 'enviado', fbMessageId: simId, externalMessageId: simId };
  }

  const win = getWindowStatus(conversation && conversation.last_customer_message_at, now);
  if (win === 'expired') {
    return { ok: false, status: 'erro', error: 'fb_window_expired', message: 'Janela de atendimento do Facebook expirada (> 7 dias).' };
  }

  const cfg = configOverride || (await getConfig(db));
  if (!cfg.enabled || !cfg.page_access_token) {
    return { ok: false, status: 'pendente_envio', error: 'fb_nao_conectado', message: 'Facebook Messenger não conectado.' };
  }

  const filename = extractFilenameFromMediaPath(mediaPath) || (filePath ? path.basename(filePath) : null);
  const signedUrl = signMediaUrl(filename, { publicBaseUrl: cfg.public_base_url, appSecret: cfg.app_secret, now });
  if (!signedUrl) {
    return {
      ok: false,
      status: 'erro',
      error: 'fb_public_url_required',
      message: 'Configure a URL Pública HTTPS (túnel) e o App Secret na aba Facebook para enviar mídias reais.',
    };
  }

  const body = {
    recipient: { id: String(contato.fb_psid) },
    message: { attachment: { type: fbType, payload: { url: signedUrl, is_reusable: false } } },
    messaging_type: win === 'human_agent_7d' ? 'MESSAGE_TAG' : 'RESPONSE',
  };
  if (win === 'human_agent_7d') body.tag = 'HUMAN_AGENT';

  try {
    const res = await fetchImpl(`${GRAPH_API_BASE}/me/messages?access_token=${encodeURIComponent(cfg.page_access_token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      return { ok: false, status: 'erro', error: 'fb_send_error', message: (data.error && data.error.message) || `HTTP ${res.status}` };
    }
    if (content && String(content).trim()) {
      await sendText({ contato, conversation, text: content, db, configOverride: cfg, fetchImpl, now });
    }
    const mid = data.message_id || null;
    return { ok: true, status: 'enviado', fbMessageId: mid, externalMessageId: mid };
  } catch (err) {
    return { ok: false, status: 'erro', error: 'fb_rede_erro', message: err.message || 'Erro de rede ao enviar mídia no Messenger.' };
  }
}

async function sendOutgoing(params = {}) {
  if (params.mediaPath || params.filePath) return sendMedia(params);
  return sendText(params);
}

async function sendAutomationText({ db = defaultDb, conversation, contact, text, configOverride = null, fetchImpl = global.fetch } = {}) {
  return sendText({ contato: contact, conversation, text, isAutomation: true, db, configOverride, fetchImpl });
}

async function fetchUserProfile(psid, { db = defaultDb, configOverride = null, fetchImpl = global.fetch } = {}) {
  if (!psid || String(psid).startsWith('sim_fb_')) return null;
  const cfg = configOverride || (await getConfig(db));
  if (!cfg.page_access_token || typeof fetchImpl !== 'function') return null;
  try {
    const res = await fetchImpl(`${GRAPH_API_BASE}/${encodeURIComponent(String(psid))}?fields=first_name,last_name,profile_pic&access_token=${encodeURIComponent(cfg.page_access_token)}`);
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || data.error) return null;
    const fullName = [data.first_name, data.last_name].filter(Boolean).join(' ').trim() || null;
    return { name: fullName, avatar_url: data.profile_pic || null };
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
    const contentType = (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || 'image/jpeg';
    const buffer = Buffer.from(await res.arrayBuffer());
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
    const mime = ((res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase() || 'image/jpeg';
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length === 0 || buffer.length > MAX_INCOMING_MEDIA_BYTES) return null;
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    const ext = MIME_TO_EXT[mime] || (attachmentType === 'video' ? '.mp4' : attachmentType === 'audio' ? '.m4a' : '.jpg');
    const filename = `fb-${Date.now()}-${uuidv4().slice(0, 8)}${ext}`;
    fs.writeFileSync(path.join(uploadDir, filename), buffer);
    return { media_path: `/api/uploads/${filename}`, media_mime: mime, media_name: filename };
  } catch (e) {
    return null;
  }
}

module.exports = {
  name: 'facebook',
  GRAPH_API_BASE,
  setIo,
  isSimulatedContact,
  isSafeFilename,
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
};
