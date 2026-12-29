'use strict';

/**
 * channels/olx.js — Integração oficial com OLX Brasil Chat API
 * (OAuth 2.0 scope=chat, registro de webhook em apps.olx.com.br/autoservice/v1/chat
 * e envio de respostas por chatId) + suporte a simulador local (sim_olx_*).
 */

const { v4: uuidv4 } = require('uuid');
const defaultDb = require('../db');

const OLX_AUTH_URL = 'https://auth.olx.com.br/oauth';
const OLX_CHAT_WEBHOOK_ENDPOINT = 'https://apps.olx.com.br/autoservice/v1/chat';
const OLX_CHAT_SEND_ENDPOINT = 'https://apps.olx.com.br/autoservice/v1/chat/send';

let ioRef = null;

function setIo(io) {
  ioRef = io || null;
}

function isSimulatedContact(contato, conversation = null) {
  const chatId = String((conversation && conversation.olx_chat_id) || (contato && contato.olx_chat_id) || '');
  const userId = String((contato && contato.olx_user_id) || '');
  return chatId.startsWith('sim_olx_') || userId.startsWith('sim_olx_');
}

async function getConfig(db = defaultDb) {
  let saved = null;
  try {
    if (db && db.channelConfigs && typeof db.channelConfigs.get === 'function') {
      saved = await db.channelConfigs.get('olx');
    }
  } catch (e) {
    saved = null;
  }

  const clientId = (saved && saved.client_id) || process.env.OLX_CLIENT_ID || '';
  const clientSecret = (saved && saved.client_secret) || process.env.OLX_CLIENT_SECRET || '';
  const accessToken = (saved && saved.access_token) || process.env.OLX_ACCESS_TOKEN || '';
  const webhookSecret = (saved && saved.webhook_secret) || process.env.OLX_WEBHOOK_SECRET || '';
  const publicBaseUrl = (saved && saved.public_base_url) || process.env.OLX_PUBLIC_BASE_URL || '';
  const sendEndpoint = (saved && saved.send_endpoint) || process.env.OLX_CHAT_SEND_ENDPOINT || OLX_CHAT_SEND_ENDPOINT;
  const enabled = saved && saved.enabled !== undefined ? Boolean(saved.enabled) : Boolean(accessToken);

  return {
    enabled,
    client_id: String(clientId).trim(),
    client_secret: String(clientSecret).trim(),
    access_token: String(accessToken).trim(),
    webhook_secret: String(webhookSecret).trim(),
    public_base_url: String(publicBaseUrl).trim().replace(/\/+$/, ''),
    send_endpoint: String(sendEndpoint).trim() || OLX_CHAT_SEND_ENDPOINT,
    webhook_registered: Boolean(saved && saved.webhook_registered && accessToken),
    last_webhook_at: saved && saved.last_webhook_at ? Number(saved.last_webhook_at) : null,
    last_error: saved && saved.last_error ? String(saved.last_error) : null,
    updated_at: saved && saved.updated_at ? Number(saved.updated_at) : null,
  };
}

function buildOAuthUrl(clientId, redirectUri) {
  if (!clientId || !redirectUri) return null;
  const params = new URLSearchParams({
    client_id: String(clientId).trim(),
    redirect_uri: String(redirectUri).trim(),
    response_type: 'code',
    scope: 'chat',
  });
  return `${OLX_AUTH_URL}?${params.toString()}`;
}

async function getPublicStatus(db = defaultDb) {
  const cfg = await getConfig(db);
  let status = 'desconectado';
  if (cfg.enabled && cfg.access_token && cfg.webhook_registered) {
    status = 'conectado';
  } else if (cfg.access_token || cfg.client_id) {
    status = 'configurado';
  }
  return {
    channel: 'olx',
    status,
    enabled: cfg.enabled,
    client_id: cfg.client_id || null,
    has_client_secret: Boolean(cfg.client_secret),
    has_token: Boolean(cfg.access_token),
    has_webhook_secret: Boolean(cfg.webhook_secret),
    public_base_url: cfg.public_base_url || null,
    webhook_path: '/api/webhooks/olx',
    webhook_registered: cfg.webhook_registered,
    last_webhook_at: cfg.last_webhook_at,
    last_error: cfg.last_error,
    simulator_available: true,
  };
}

async function emitStatus(db = defaultDb) {
  const pub = await getPublicStatus(db);
  if (ioRef) ioRef.emit('olx:status', pub);
  return pub;
}

async function registerWebhook({ db = defaultDb, configOverride = null, fetchImpl = global.fetch } = {}) {
  const cfg = configOverride || (await getConfig(db));
  if (!cfg.access_token) {
    return { ok: false, error: 'olx_token_ausente', message: 'Access Token OAuth (escopo chat) da OLX não configurado.' };
  }
  if (!cfg.public_base_url || !/^https:\/\//i.test(cfg.public_base_url)) {
    return { ok: false, error: 'olx_public_url_required', message: 'Informe a URL Pública HTTPS (túnel) antes de registrar o webhook na OLX.' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'fetch_indisponivel', message: 'Cliente HTTP (fetch) indisponível.' };
  }

  const secretQs = cfg.webhook_secret ? `?token=${encodeURIComponent(cfg.webhook_secret)}` : '';
  const webhookUrl = `${cfg.public_base_url}/api/webhooks/olx${secretQs}`;

  try {
    const res = await fetchImpl(OLX_CHAT_WEBHOOK_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ webhook: webhookUrl }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: 'olx_webhook_error', message: data.message || data.error || `HTTP ${res.status}` };
    }
    return { ok: true, webhook: webhookUrl, response: data };
  } catch (err) {
    return { ok: false, error: 'olx_rede_erro', message: err.message || 'Falha ao registrar webhook na OLX.' };
  }
}

async function sendText({
  contato,
  conversation = null,
  text,
  db = defaultDb,
  configOverride = null,
  fetchImpl = global.fetch,
} = {}) {
  const chatId = String((conversation && conversation.olx_chat_id) || (contato && contato.olx_chat_id) || '').trim();
  if (!chatId) {
    return { ok: false, status: 'erro', error: 'olx_chat_id_ausente', message: 'Conversa sem chatId da OLX.' };
  }
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    return { ok: false, status: 'erro', error: 'mensagem_vazia', message: 'Texto da mensagem é obrigatório.' };
  }

  if (isSimulatedContact(contato, conversation)) {
    const simId = `sim_olx_out_${uuidv4()}`;
    return { ok: true, simulated: true, status: 'enviado', olxMessageId: simId, externalMessageId: simId };
  }

  const cfg = configOverride || (await getConfig(db));
  if (!cfg.enabled || !cfg.access_token) {
    return { ok: false, status: 'pendente_envio', error: 'olx_nao_conectado', message: 'OLX Chat não está configurado/conectado.' };
  }

  try {
    const res = await fetchImpl(cfg.send_endpoint || OLX_CHAT_SEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        chatId,
        message: cleanText,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      return { ok: false, status: 'erro', error: 'olx_send_error', message: data.message || data.error || `HTTP ${res.status}` };
    }
    const mid = data.messageId || data.id || `olx_out_${uuidv4()}`;
    return { ok: true, status: 'enviado', olxMessageId: String(mid), externalMessageId: String(mid) };
  } catch (err) {
    return { ok: false, status: 'erro', error: 'olx_rede_erro', message: err.message || 'Falha de rede ao responder chat OLX.' };
  }
}

async function sendOutgoing(params = {}) {
  if (params.mediaPath || params.filePath) {
    if (isSimulatedContact(params.contato, params.conversation)) {
      const simId = `sim_olx_out_${uuidv4()}`;
      return { ok: true, simulated: true, status: 'enviado', olxMessageId: simId, externalMessageId: simId };
    }
    return {
      ok: false,
      status: 'erro',
      error: 'olx_media_unsupported',
      message: 'A API oficial de chat da OLX aceita apenas respostas em texto.',
    };
  }
  return sendText(params);
}

async function sendAutomationText({ db = defaultDb, conversation, contact, text, configOverride = null, fetchImpl = global.fetch } = {}) {
  return sendText({ contato: contact, conversation, text, db, configOverride, fetchImpl });
}

async function fetchAvatarBuffer() {
  return null;
}

module.exports = {
  name: 'olx',
  OLX_AUTH_URL,
  OLX_CHAT_WEBHOOK_ENDPOINT,
  OLX_CHAT_SEND_ENDPOINT,
  setIo,
  isSimulatedContact,
  buildOAuthUrl,
  getConfig,
  getPublicStatus,
  emitStatus,
  registerWebhook,
  sendText,
  sendOutgoing,
  sendAutomationText,
  fetchAvatarBuffer,
};
