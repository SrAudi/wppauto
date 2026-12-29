'use strict';

/**
 * channels/whatsapp.js — Adapter fino para WhatsApp (Baileys).
 *
 * Delega integralmente para src/wa.js e src/utils/wa-send.js sem alterar
 * assinaturas nem exports, preservando 100% de compatibilidade com os testes.
 */

const fs = require('fs');
const path = require('path');
const wa = require('../wa');
const { getCandidateJids, sendWithLidFallback, sendAutomationText: sendWaAutomationText } = require('../utils/wa-send');

const AUDIO_MIME_BY_EXT = {
  '.ogg': 'audio/ogg; codecs=opus',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm; codecs=opus',
};

const DOC_MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.zip': 'application/zip',
};

function resampleWaveform64(arr) {
  if (!arr || arr.length === 0) return null;
  const out = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) {
    const idx = Math.min(arr.length - 1, Math.floor((i * arr.length) / 64));
    out[i] = arr[idx];
  }
  return out;
}

function isConnected() {
  return wa.isConnected();
}

function getStatus() {
  return { channel: 'whatsapp', ...wa.getStatus() };
}

async function sendOutgoing({
  contato,
  type = 'text',
  content = '',
  filePath = null,
  mediaName = null,
  mediaMime = null,
  ptt = false,
  audioDuration = null,
  audioWaveform = null,
} = {}) {
  const candidates = getCandidateJids(contato);
  if (!wa.isConnected() || candidates.length === 0) {
    return {
      ok: false,
      status: 'pendente_envio',
      error: !wa.isConnected() ? 'wa_desconectado' : 'destinatario_invalido',
      waMessageId: null,
      externalMessageId: null,
    };
  }

  let envio;
  if (filePath && fs.existsSync(filePath)) {
    const ext = path.extname(filePath).toLowerCase();
    if (type === 'image') {
      envio = await sendWithLidFallback(candidates, (jid) => wa.sendRaw(jid, {
        image: { url: filePath },
        caption: content || undefined,
      }));
    } else if (type === 'video') {
      envio = await sendWithLidFallback(candidates, (jid) => wa.sendRaw(jid, {
        video: { url: filePath },
        caption: content || undefined,
      }));
    } else if (type === 'audio') {
      const audioBuffer = fs.readFileSync(filePath);
      const mimetype = mediaMime || AUDIO_MIME_BY_EXT[ext] || 'audio/ogg; codecs=opus';
      const isPtt = ptt !== undefined ? Boolean(ptt) : (ext === '.ogg' || ext === '.webm');
      const payload = { audio: audioBuffer, mimetype, ptt: isPtt };
      if (audioDuration) payload.seconds = audioDuration;
      if (isPtt && audioWaveform) payload.waveform = resampleWaveform64(audioWaveform);
      envio = await sendWithLidFallback(candidates, (jid) => wa.sendRaw(jid, payload));
    } else {
      const mimetype = mediaMime || DOC_MIME_BY_EXT[ext] || 'application/octet-stream';
      const fileName = mediaName || path.basename(filePath);
      envio = await sendWithLidFallback(candidates, (jid) => wa.sendRaw(jid, {
        document: { url: filePath },
        mimetype,
        fileName,
        caption: content || undefined,
      }));
    }
  } else {
    envio = await sendWithLidFallback(candidates, (jid) => wa.sendMessage(jid, content));
  }

  if (envio && envio.ok) {
    return {
      ok: true,
      status: 'enviado',
      waMessageId: envio.waMessageId || null,
      externalMessageId: envio.waMessageId || null,
    };
  }

  return {
    ok: false,
    status: 'erro',
    error: (envio && envio.error) || 'erro_envio_whatsapp',
    waMessageId: null,
    externalMessageId: null,
  };
}

async function sendAutomationText(params = {}) {
  return sendWaAutomationText({
    ...params,
    wa: params.wa || wa,
  });
}

async function fetchAvatarBuffer(contato) {
  if (!contato || !wa.isConnected() || typeof wa.fetchProfilePictureBuffer !== 'function') {
    return null;
  }
  const jid = contato.wa_jid || contato.wa_id;
  if (!jid) return null;
  return wa.fetchProfilePictureBuffer(jid);
}

async function sendPresence({ contato, state = 'composing' } = {}) {
  if (!contato || !wa.isConnected() || typeof wa.sendPresenceUpdate !== 'function') {
    return { ok: false };
  }
  const candidates = getCandidateJids(contato);
  if (!candidates.length) return { ok: false };
  const ok = await wa.sendPresenceUpdate(candidates[0], state);
  return { ok: Boolean(ok) };
}

module.exports = {
  name: 'whatsapp',
  isConnected,
  getStatus,
  sendOutgoing,
  sendAutomationText,
  sendPresence,
  fetchAvatarBuffer,
};
