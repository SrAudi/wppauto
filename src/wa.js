'use strict';

/**
 * wa.js — Integração com WhatsApp via Baileys.
 *
 * Gerencia a sessão única da conta WhatsApp:
 *  - Restaura sessão salva em data/wpa-session/ (sem QR se válida).
 *  - Gera QR Code para vincular dispositivo quando não há sessão.
 *  - Escuta mensagens recebidas (incluindo download de imagens, áudios PTT, vídeos, documentos e figurinhas)
 *    -> grava no Cloud Firestore -> emite via Socket.IO.
 *  - Sincroniza nomes de contatos da agenda (contacts.upsert / contacts.update) e fotos de perfil.
 *  - Envia mensagens e mídias solicitadas pela API.
 */

const dns = require('dns');
if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { v4: uuidv4 } = require('uuid');
const {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  downloadMediaMessage,
  downloadContentFromMessage,
  extractMessageContent,
  proto,
  USyncQuery,
  USyncUser,
  getBinaryNodeChild,
} = require('@whiskeysockets/baileys');
const defaultDb = require('./db');
const defaultAutomationEngine = require('./automations/engine');
const { consumeAutomationEcho } = require('./utils/wa-send');
const { emitNotificationForConversation, emitToAuthorizedSockets } = require('./sockets');
const slaMonitor = require('./services/sla-monitor');
const { UPLOAD_DIR } = require('./middleware/upload');

let db = defaultDb;
let sock = null;
let testOverrides = null;
let qrCodeData = null; // data URL do QR Code atual
let status = 'desconectado'; // conectando | conectado | desconectado | qr
let lastError = null;
let reconnectTimer = null;
let deliberateDisconnect = false;
let connectingLock = false;

// Cache em memória com nomes da agenda sincronizados do WhatsApp (wa_id -> { name, notify, jid, phone })
const waContactsCache = new Map();

const SESSION_DIR = path.join(__dirname, '..', 'data', 'wpa-session');
if (!fs.existsSync(SESSION_DIR)) {
  fs.mkdirSync(SESSION_DIR, { recursive: true });
}

const MAX_INCOMING_MEDIA_BYTES = parseInt(process.env.MAX_UPLOAD_MB || '10', 10) * 1024 * 1024;

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/ogg': '.ogg',
  'audio/opus': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.m4a',
  'audio/amr': '.amr',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/webm': '.webm',
  'video/mp4': '.mp4',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
};

const ioRef = {}; // preenchido pelo server.js

function setDbForTest(customDb) {
  db = customDb || defaultDb;
}

function setTestOverrides(overrides) {
  testOverrides = overrides || null;
  if (!overrides) waContactsCache.clear();
}

function setStatus(novo, qr = null, err = null) {
  status = novo;
  qrCodeData = qr || null;
  lastError = err || null;
  if (ioRef.io) {
    ioRef.io.emit('wa:status', { status, qr: qrCodeData, error: lastError });
  }
  console.log(`[wa] status -> ${novo}${qr ? ' (qr gerado)' : ''}${err ? ' erro: ' + err : ''}`);
}

function getStatus() {
  return { status, qr: qrCodeData, error: lastError };
}

function isConnected() {
  if (testOverrides && typeof testOverrides.isConnected === 'function') {
    return Boolean(testOverrides.isConnected());
  }
  return sock !== null && status === 'conectado';
}

function normalizeWaJid(jidOrWaId) {
  if (!jidOrWaId) return null;
  const raw = String(jidOrWaId).trim();
  if (!raw) return null;
  if (raw.includes('@')) return raw;
  return `${raw}@s.whatsapp.net`;
}

function stripJidDomain(jid) {
  if (!jid) return '';
  const raw = String(jid).trim();
  if (raw.endsWith('@g.us')) return raw;
  return raw.replace(/@s\.whatsapp\.net$|@lid$|@c\.us$/, '').split(':')[0];
}

function isGroupJid(jid) {
  return Boolean(jid && String(jid).trim().endsWith('@g.us'));
}

function isRealContactName(name, phoneOrId) {
  if (!name || typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  const nameDigits = trimmed.replace(/\D/g, '');
  const idDigits = String(phoneOrId || '').replace(/\D/g, '');
  if (nameDigits && idDigits && nameDigits === idDigits && /^[\d\s+\-().]+$/.test(trimmed)) {
    return false;
  }
  return true;
}

function isIgnoredJid(jid) {
  if (!jid) return true;
  const s = String(jid);
  return s === 'status@broadcast' || s.endsWith('@newsletter') || s.endsWith('@broadcast');
}

/** Busca URL da foto de perfil e o JID resolvido (@s.whatsapp.net ou @lid). */
async function fetchProfilePictureInfo(jidOrWaId) {
  if (testOverrides && typeof testOverrides.fetchProfilePictureUrl === 'function') {
    const url = await testOverrides.fetchProfilePictureUrl(jidOrWaId);
    return url ? { url, resolvedJid: normalizeWaJid(jidOrWaId) } : null;
  }
  if (!sock || status !== 'conectado') return null;
  const raw = String(jidOrWaId || '').trim();
  if (!raw || isIgnoredJid(raw)) return null;
  const candidates = raw.includes('@')
    ? [raw]
    : [`${raw}@s.whatsapp.net`, `${raw}@lid`];

  for (const jid of candidates) {
    for (const sizeType of ['image', 'preview']) {
      try {
        const url = await sock.profilePictureUrl(jid, sizeType, 8000);
        if (url && typeof url === 'string') return { url, resolvedJid: jid };
      } catch (e) {
        // 401/404/item-not-found quando contato restringe foto de perfil
      }
    }
  }
  return null;
}

/** Busca URL da foto de perfil do contato no WhatsApp (tenta alta resolução e faz fallback para preview e @lid). */
async function fetchProfilePictureUrl(jidOrWaId) {
  const info = await fetchProfilePictureInfo(jidOrWaId);
  return info ? info.url : null;
}

/** Baixa os bytes da foto de perfil do contato no WhatsApp para cache local no servidor. */
async function fetchProfilePictureBuffer(jidOrWaId) {
  if (testOverrides && typeof testOverrides.fetchProfilePictureBuffer === 'function') {
    return testOverrides.fetchProfilePictureBuffer(jidOrWaId);
  }
  const info = await fetchProfilePictureInfo(jidOrWaId);
  if (!info || !info.url) return null;
  try {
    const res = await fetch(info.url);
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    const buffer = Buffer.from(arr);
    if (!buffer.length) return null;
    const contentType = res.headers.get('content-type') || 'image/jpeg';
    return { buffer, contentType, resolvedJid: info.resolvedJid };
  } catch (e) {
    return null;
  }
}

/** Envia evento para a sala de uma conversa */
function emitToConversation(conversationId, event, payload) {
  if (!ioRef.io || conversationId == null) return;
  ioRef.io.to(String(conversationId)).emit(event, payload);
}

function clearSessionDir() {
  try {
    if (fs.existsSync(SESSION_DIR)) {
      for (const f of fs.readdirSync(SESSION_DIR)) {
        fs.rmSync(path.join(SESSION_DIR, f), { recursive: true, force: true });
      }
    }
    console.log('[wa] Sessão local limpa em', SESSION_DIR);
  } catch (e) {
    console.error('[wa] Erro ao limpar sessão:', e.message);
  }
}

/** Processa atualizações de status (ack: enviado/entregue/lido). */
async function handleMessagesUpdate(updates) {
  const statusMap = { 2: 'enviado', 3: 'entregue', 4: 'lido', 5: 'lido' };
  for (const u of updates) {
    const waId = u?.key?.id;
    const rawStatus = u?.update?.status;
    const mapped = statusMap[rawStatus];
    if (waId && mapped) {
      try {
        const row = await db.messages.getByWaMessageId(waId);
        if (row) {
          await db.messages.update(row.id, { status: mapped });
          emitToConversation(row.conversation_id, 'message:status', {
            messageId: row.id,
            status: mapped,
          });
        }
      } catch (e) {
        console.error('[wa] Erro atualizando status:', e.message);
      }
    }
  }
}

// Cache negativo temporário de consultas Business para evitar spam ao WhatsApp
const businessLookupCooldown = new Map();
const BUSINESS_LOOKUP_COOLDOWN_MS = 10 * 60 * 1000;

/** Decodifica o nome verificado (VerifiedNameCertificate) de um nó binary <verified_name>. */
function decodeVerifiedNameNode(node) {
  if (!node) return null;
  const raw = node.content;
  if (!(raw instanceof Uint8Array) && !Buffer.isBuffer(raw)) return null;
  try {
    if (proto && proto.VerifiedNameCertificate && typeof proto.VerifiedNameCertificate.decode === 'function') {
      const cert = proto.VerifiedNameCertificate.decode(raw);
      if (cert && cert.details && proto.VerifiedNameCertificate.Details) {
        const details = proto.VerifiedNameCertificate.Details.decode(cert.details);
        if (details && details.verifiedName && String(details.verifiedName).trim()) {
          return String(details.verifiedName).trim();
        }
      }
    }
  } catch (e) { /* ignora erro de decodificação */ }
  return null;
}

/** Busca nome verificado Business (via USync business/verified_name) e perfil comercial (getBusinessProfile). */
async function fetchBusinessInfo(contactOrJid) {
  if (testOverrides && typeof testOverrides.fetchBusinessInfo === 'function') {
    return await testOverrides.fetchBusinessInfo(contactOrJid);
  }
  if (!sock || status !== 'conectado') return null;

  const candidates = [];
  if (typeof contactOrJid === 'string') {
    const j = normalizeWaJid(contactOrJid);
    if (j && !isGroupJid(j) && !isIgnoredJid(j)) candidates.push(j);
  } else if (contactOrJid && typeof contactOrJid === 'object') {
    const telDigits = String(contactOrJid.telefone || '').replace(/\D/g, '');
    if (telDigits && telDigits.length >= 8 && telDigits.length <= 14) {
      candidates.push(`${telDigits}@s.whatsapp.net`);
    }
    if (contactOrJid.wa_jid && !isGroupJid(contactOrJid.wa_jid) && !candidates.includes(contactOrJid.wa_jid)) {
      candidates.push(contactOrJid.wa_jid);
    }
    const rawWa = String(contactOrJid.wa_id || '').trim();
    if (rawWa && !isGroupJid(rawWa)) {
      const asPn = rawWa.includes('@') ? rawWa : `${rawWa}@s.whatsapp.net`;
      if (!candidates.includes(asPn)) candidates.push(asPn);
    }
  }

  if (!candidates.length) return null;

  let verifiedName = null;
  let profile = null;

  // 1. Consulta USync protocolo business -> verified_name (nome comercial oficial)
  if (USyncQuery && USyncUser && typeof sock.executeUSyncQuery === 'function') {
    for (const jid of candidates) {
      try {
        const usync = new USyncQuery().withContext('interactive').withMode('query');
        usync.protocols.push({
          name: 'business',
          getQueryElement: () => ({
            tag: 'business',
            attrs: {},
            content: [{ tag: 'verified_name', attrs: {} }],
          }),
          getUserElement: () => null,
          parser: (bizNode) => {
            if (!bizNode || bizNode.tag !== 'business') return null;
            const vnNode = typeof getBinaryNodeChild === 'function'
              ? getBinaryNodeChild(bizNode, 'verified_name')
              : null;
            const vn = decodeVerifiedNameNode(vnNode);
            return vn ? { verifiedName: vn } : null;
          },
        });
        usync.withUser(new USyncUser().withId(jid));
        const res = await sock.executeUSyncQuery(usync);
        const entry = res && Array.isArray(res.list) ? res.list.find((x) => x && x.business && x.business.verifiedName) : null;
        if (entry && entry.business && entry.business.verifiedName) {
          verifiedName = entry.business.verifiedName;
          break;
        }
      } catch (e) { /* tenta próximo candidato */ }
    }
  }

  // 2. Consulta getBusinessProfile (descrição, categoria, email, site)
  if (typeof sock.getBusinessProfile === 'function') {
    for (const jid of candidates) {
      try {
        const bp = await sock.getBusinessProfile(jid);
        if (bp && (bp.description || bp.category || bp.email || bp.address || (bp.website && bp.website.length))) {
          profile = bp;
          break;
        }
      } catch (e) { /* conta comum ou perfil restrito */ }
    }
  }

  if (!verifiedName && !profile) return null;
  return {
    isBusiness: true,
    verifiedName: verifiedName || null,
    category: (profile && profile.category) || null,
    description: (profile && profile.description) || null,
    email: (profile && profile.email) || null,
    website: (profile && Array.isArray(profile.website) && profile.website[0]) || null,
    address: (profile && profile.address) || null,
  };
}

/** Enriquece um contato individual com dados Business oficiais (nome verificado, categoria, email). */
async function enrichBusinessContact(contact, force = false) {
  if (!contact || !contact.id || contact.is_group || isGroupJid(contact.wa_jid || contact.wa_id)) return false;
  if (!db || !db.contacts || typeof db.contacts.update !== 'function') return false;

  const key = String(contact.id);
  const lastAt = businessLookupCooldown.get(key);
  if (!force && lastAt && (Date.now() - lastAt) < BUSINESS_LOOKUP_COOLDOWN_MS) return false;
  businessLookupCooldown.set(key, Date.now());

  const info = await fetchBusinessInfo(contact);
  if (!info) return false;

  const patch = {};
  if (!contact.is_business) patch.is_business = true;
  if (info.verifiedName && contact.business_name !== info.verifiedName) {
    patch.business_name = info.verifiedName;
  }
  if (info.category && contact.business_category !== info.category) {
    patch.business_category = info.category;
  }
  if (info.email && !contact.email) {
    patch.email = info.email;
  }
  if (!contact.empresa && (info.verifiedName || info.category)) {
    patch.empresa = info.verifiedName || info.category;
  }
  const hasName = isRealContactName(contact.nome, contact.telefone || contact.wa_id);
  if (info.verifiedName && !contact.nome_manual && (!hasName || contact.nome !== info.verifiedName)) {
    patch.nome = info.verifiedName;
  }

  if (Object.keys(patch).length === 0) return false;
  const updated = await db.contacts.update(contact.id, patch);
  if (ioRef.io && updated) {
    ioRef.io.emit('contact:updated', {
      contactId: updated.id,
      wa_id: updated.wa_id,
      nome: updated.nome || '',
      telefone: updated.telefone || '',
      email: updated.email || '',
      empresa: updated.empresa || '',
      is_business: Boolean(updated.is_business),
      business_name: updated.business_name || '',
      business_category: updated.business_category || '',
      has_avatar: Boolean(updated.has_avatar),
    });
  }
  return true;
}

const pendingGroupUpserts = new Map();

/** Sincroniza grupos participantes (groups.upsert / groups.update / groupFetchAllParticipating). */
async function handleGroupsUpsert(waGroups) {
  if (!Array.isArray(waGroups) || waGroups.length === 0) return 0;
  if (!db || !db.contacts || typeof db.contacts.getByWaId !== 'function') return 0;
  let synced = 0;

  for (const g of waGroups) {
    if (!g || !g.id || !isGroupJid(g.id)) continue;
    const groupJid = String(g.id).trim();
    const subject = (g.subject && String(g.subject).trim()) || '';
    const participantsCount = Array.isArray(g.participants) ? g.participants.length : (g.size != null ? Number(g.size) : null);

    const prevLock = pendingGroupUpserts.get(groupJid) || Promise.resolve();
    const runTask = prevLock.then(async () => {
      try {
        const existing = await db.contacts.getByWaId(groupJid);
        if (!existing) {
          const now = Date.now();
          const created = await db.contacts.create({
            wa_id: groupJid,
            wa_jid: groupJid,
            nome: subject || 'Grupo do WhatsApp',
            telefone: '',
            is_group: true,
            group_subject: subject || 'Grupo do WhatsApp',
            participants_count: participantsCount,
            criado_em: now,
            atualizado_em: now,
          });
          synced += 1;
          if (ioRef.io && created) {
            ioRef.io.emit('group:updated', { contactId: created.id, wa_id: groupJid, nome: created.nome, participants_count: created.participants_count });
          }
        } else {
          const patch = {};
          if (!existing.is_group) patch.is_group = true;
          if (!existing.wa_jid) patch.wa_jid = groupJid;
          if (subject && existing.group_subject !== subject) {
            patch.group_subject = subject;
            if (!existing.nome_manual) patch.nome = subject;
          }
          if (participantsCount != null && existing.participants_count !== participantsCount) {
            patch.participants_count = participantsCount;
          }
          if (Object.keys(patch).length > 0) {
            const updated = await db.contacts.update(existing.id, patch);
            if (ioRef.io && updated) {
              ioRef.io.emit('group:updated', { contactId: updated.id, wa_id: groupJid, nome: updated.nome, participants_count: updated.participants_count });
              ioRef.io.emit('contact:updated', { contactId: updated.id, wa_id: groupJid, nome: updated.nome || '', is_group: true, participants_count: updated.participants_count });
            }
          }
          synced += 1;
        }
      } catch (e) {
        // tolera erro individual de sincronização de grupo
      }
    });
    const tracked = runTask.finally(() => {
      if (pendingGroupUpserts.get(groupJid) === tracked) {
        pendingGroupUpserts.delete(groupJid);
      }
    });
    pendingGroupUpserts.set(groupJid, tracked);
    await tracked;
  }
  return synced;
}

/** Busca todos os grupos do WhatsApp conectado + enriquece contatos Business sem nome completo. */
async function syncGroupsAndBusinessContacts(forceBusiness = false) {
  let syncedGroups = 0;
  let updatedBusinessContacts = 0;

  if (!isConnected() && !(testOverrides && (testOverrides.groupFetchAllParticipating || testOverrides.fetchBusinessInfo))) {
    return { syncedGroups, updatedBusinessContacts };
  }

  // 1. Grupos participantes
  try {
    const fetchGroupsFn = (testOverrides && typeof testOverrides.groupFetchAllParticipating === 'function')
      ? testOverrides.groupFetchAllParticipating
      : (sock && typeof sock.groupFetchAllParticipating === 'function' ? () => sock.groupFetchAllParticipating() : null);
    if (fetchGroupsFn) {
      const map = await fetchGroupsFn();
      const list = Array.isArray(map) ? map : Object.values(map || {});
      syncedGroups = await handleGroupsUpsert(list);
    }
  } catch (e) {
    console.warn('[wa] Não foi possível sincronizar grupos:', e.message);
  }

  // 2. Contatos individuais sem nome real ou Business para enriquecer
  if (db && db.contacts && typeof db.contacts.listWithDepartments === 'function') {
    try {
      const allContacts = await db.contacts.listWithDepartments();
      const targets = allContacts
        .filter((c) => {
          if (!c || c.is_group || isGroupJid(c.wa_jid || c.wa_id) || isIgnoredJid(c.wa_jid || c.wa_id)) return false;
          const hasName = isRealContactName(c.nome, c.telefone || c.wa_id);
          return !hasName || (forceBusiness && !c.business_name);
        })
        .slice(0, 30);

      for (const c of targets) {
        try {
          const changed = await enrichBusinessContact(c, forceBusiness);
          if (changed) updatedBusinessContacts += 1;
        } catch (e) { /* ignora falha individual */ }
      }
    } catch (e) {
      console.warn('[wa] Erro ao enriquecer contatos Business:', e.message);
    }
  }

  return { syncedGroups, updatedBusinessContacts };
}

/** Sincroniza contatos da agenda / eventos contacts.upsert e contacts.update do WhatsApp. */
async function handleContactsUpsert(waContacts) {
  if (!Array.isArray(waContacts) || waContacts.length === 0) return;

  for (const item of waContacts) {
    if (!item) continue;
    const primaryJid = item.id || item.lid || '';
    if (isIgnoredJid(primaryJid) || isGroupJid(primaryJid)) continue;

    const waId = stripJidDomain(primaryJid);
    if (!waId) continue;

    const agendaRaw = (item.name && String(item.name).trim()) || '';
    const verifiedRaw = (item.verifiedName && String(item.verifiedName).trim()) || '';
    const notifyRaw = (item.notify && String(item.notify).trim()) || '';

    const agendaName = isRealContactName(agendaRaw, waId) ? agendaRaw : '';
    const verifiedName = isRealContactName(verifiedRaw, waId) ? verifiedRaw : '';
    const notifyName = isRealContactName(notifyRaw, waId) ? notifyRaw : '';
    const bestName = agendaName || verifiedName || notifyName || '';

    const phone = primaryJid.endsWith('@s.whatsapp.net')
      ? waId
      : (item.phoneNumber ? stripJidDomain(item.phoneNumber) : '');

    const prevCache = waContactsCache.get(waId) || (phone ? waContactsCache.get(phone) : null) || {};
    const cacheEntry = {
      name: agendaName || prevCache.name || '',
      verifiedName: verifiedName || prevCache.verifiedName || '',
      notify: notifyName || prevCache.notify || '',
      jid: primaryJid || prevCache.jid || '',
      phone: phone || prevCache.phone || '',
    };
    waContactsCache.set(waId, cacheEntry);
    if (item.lid) {
      const lidId = stripJidDomain(item.lid);
      if (lidId) waContactsCache.set(lidId, cacheEntry);
    }
    if (phone) {
      waContactsCache.set(phone, cacheEntry);
    }

    // Atualiza contato já persistido no Firestore (busca por wa_id, lid OU telefone!)
    if (!db || !db.contacts || typeof db.contacts.getByWaId !== 'function') continue;
    try {
      let existing = await db.contacts.getByWaId(waId);
      if (!existing && item.lid) {
        existing = await db.contacts.getByWaId(stripJidDomain(item.lid));
      }
      if (!existing && phone && typeof db.contacts.getByTelefone === 'function') {
        existing = await db.contacts.getByTelefone(phone);
      }
      if (!existing) continue;

      const patch = {};
      if (!existing.wa_jid && primaryJid) {
        patch.wa_jid = primaryJid;
      }
      if ((!existing.telefone || existing.telefone === existing.wa_id) && phone && phone !== existing.telefone) {
        patch.telefone = phone;
      }
      if (verifiedName) {
        if (!existing.is_business) patch.is_business = true;
        if (existing.business_name !== verifiedName) patch.business_name = verifiedName;
      }

      if (!existing.nome_manual) {
        const existingHasName = isRealContactName(existing.nome, existing.telefone || existing.wa_id);
        const authoritative = agendaName || verifiedName;
        if (authoritative && existing.nome !== authoritative) {
          patch.nome = authoritative;
        } else if (!existingHasName && bestName) {
          patch.nome = bestName;
        }
      }

      if (Object.keys(patch).length > 0) {
        const updated = await db.contacts.update(existing.id, patch);
        if (ioRef.io && updated) {
          ioRef.io.emit('contact:updated', {
            contactId: updated.id,
            wa_id: updated.wa_id,
            nome: updated.nome || '',
            telefone: updated.telefone || '',
            is_business: Boolean(updated.is_business),
            business_name: updated.business_name || '',
            has_avatar: Boolean(updated.has_avatar),
          });
        }
      }
    } catch (e) {
      // tolera falha individual na sincronização de contato
    }
  }
}

async function connect(force = false) {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (status === 'conectado' && sock && !force) {
    return;
  }

  if (connectingLock && !force) {
    return;
  }

  if (sock) {
    deliberateDisconnect = true;
    try {
      sock.ev.removeAllListeners();
      sock.end();
    } catch (e) { /* ignora */ }
    sock = null;
  }

  deliberateDisconnect = false;
  connectingLock = true;
  setStatus('conectando');

  try {
    if (!fs.existsSync(SESSION_DIR)) {
      fs.mkdirSync(SESSION_DIR, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);

    let version;
    try {
      const latest = await Promise.race([
        fetchLatestBaileysVersion(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout_versao_wa')), 5000)),
      ]);
      version = latest.version;
      console.log('[wa] Usando WhatsApp Web versão:', version.join('.'));
    } catch (e) {
      console.warn('[wa] Não foi possível buscar versão mais recente do WA, usando padrão:', e.message);
    }

    const socketConfig = {
      printQRInTerminal: false,
      auth: state,
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
    };
    if (version) socketConfig.version = version;

    const currentSock = makeWASocket(socketConfig);
    sock = currentSock;
    connectingLock = false;

    // Workaround para bug do Baileys 6.7.24:
    // createBufferedFunction (usado em upsertMessage e resyncAppState) chama ev.buffer()
    // sem chamar ev.flush() no finally, prendendo messages.upsert e messages.update no buffer.
    let flushGuardTimer = null;
    const scheduleBufferFlush = (delayMs = 80) => {
      if (flushGuardTimer || !currentSock.ev || typeof currentSock.ev.flush !== 'function') return;
      flushGuardTimer = setTimeout(() => {
        flushGuardTimer = null;
        if (sock === currentSock && typeof currentSock.ev.isBuffering === 'function' && currentSock.ev.isBuffering()) {
          try {
            currentSock.ev.flush();
          } catch (e) { /* ignora erro de flush */ }
        }
      }, delayMs);
      if (typeof flushGuardTimer.unref === 'function') flushGuardTimer.unref();
    };
    if (
      currentSock.ev
      && typeof currentSock.ev.emit === 'function'
      && typeof currentSock.ev.isBuffering === 'function'
      && typeof currentSock.ev.flush === 'function'
    ) {
      const origEmit = currentSock.ev.emit.bind(currentSock.ev);
      currentSock.ev.emit = (event, evData) => {
        const res = origEmit(event, evData);
        if (currentSock.ev.isBuffering()) {
          scheduleBufferFlush(80);
        }
        return res;
      };
    }

    currentSock.ev.on('creds.update', saveCreds);

    currentSock.ev.on('connection.update', (update) => {
      if (sock !== currentSock) return;
      const { connection, lastDisconnect, qr, receivedPendingNotifications } = update;

      if (qr) {
        QRCode.toDataURL(qr, { width: 256, margin: 2 }).then((dataUrl) => {
          if (sock !== currentSock) return;
          setStatus('qr', dataUrl);
        }).catch((e) => {
          console.error('[wa] Erro gerando QR:', e.message);
          setStatus('qr', qr);
        });
        return;
      }

      if (receivedPendingNotifications) {
        scheduleBufferFlush(250);
      }

      if (connection === 'open') {
        setStatus('conectado');
        console.log('[wa] WhatsApp conectado');
        scheduleBufferFlush(500);
        // Sincroniza grupos participantes e perfis Business sem bloquear o boot
        setTimeout(() => {
          if (sock !== currentSock || status !== 'conectado') return;
          if (currentSock.ev && typeof currentSock.ev.isBuffering === 'function' && currentSock.ev.isBuffering()) {
            try { currentSock.ev.flush(); } catch (e) { /* ignora */ }
          }
          syncGroupsAndBusinessContacts(false).then((res) => {
            if (res && (res.syncedGroups || res.updatedBusinessContacts)) {
              console.log(`[wa] Sync inicial concluído: ${res.syncedGroups} grupo(s), ${res.updatedBusinessContacts} contato(s) Business atualizado(s).`);
            }
          }).catch(() => {});
        }, 2500);
      } else if (connection === 'close') {
        if (flushGuardTimer) {
          clearTimeout(flushGuardTimer);
          flushGuardTimer = null;
        }
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const rawErrMsg = lastDisconnect?.error?.message || null;
        const isDnsOrNet = rawErrMsg && /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|WebSocket Error/i.test(rawErrMsg);
        const errMsg = isDnsOrNet
          ? 'Sem conexão com a internet ou falha de DNS ao acessar web.whatsapp.com. Reconectando automaticamente…'
          : rawErrMsg;
        sock = null;
        connectingLock = false;

        if (deliberateDisconnect) {
          deliberateDisconnect = false;
          setStatus('desconectado');
          return;
        }

        if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
          console.log('[wa] Sessão encerrada (loggedOut). Limpando credenciais...');
          clearSessionDir();
          setStatus('desconectado', null, 'Sessão encerrada no celular. Clique em Conectar para gerar novo QR Code.');
          return;
        }

        setStatus('desconectado', null, errMsg);
        if (!reconnectTimer) {
          const delay = statusCode === DisconnectReason.restartRequired ? 1500 : 5000;
          console.log(`[wa] Conexão fechada (code=${statusCode || 'n/a'}). Tentando reconectar em ${delay / 1000}s...`);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect(false);
          }, delay);
        }
      }
    });

    // Sincronização de nomes e metadados de contatos e grupos
    currentSock.ev.on('contacts.upsert', async (list) => {
      await handleContactsUpsert(list);
    });
    currentSock.ev.on('contacts.update', async (list) => {
      await handleContactsUpsert(list);
    });
    currentSock.ev.on('groups.upsert', async (list) => {
      await handleGroupsUpsert(list);
    });
    currentSock.ev.on('groups.update', async (list) => {
      await handleGroupsUpsert(list);
    });
    currentSock.ev.on('messaging-history.set', async ({ contacts: histContacts } = {}) => {
      if (Array.isArray(histContacts) && histContacts.length) {
        await handleContactsUpsert(histContacts);
      }
    });

    // Mensagens recebidas em tempo real (notify) e entregues após período offline (append)
    currentSock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;
      const isAppend = type === 'append';
      for (const m of messages) {
        try {
          await handleIncomingMessage(m, { isAppend });
        } catch (e) {
          console.error('[wa] Erro processando mensagem recebida:', e.message);
        }
      }
    });

    // Acks / atualização de status (entregue/lido)
    currentSock.ev.on('messages.update', async (updates) => {
      await handleMessagesUpdate(updates);
    });
  } catch (e) {
    connectingLock = false;
    console.error('[wa] Erro ao conectar:', e.message);
    setStatus('desconectado', null, e.message);
    sock = null;
  }
}

async function disconnect(clearSession = false) {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  deliberateDisconnect = true;
  connectingLock = false;
  try {
    if (sock) {
      if (clearSession && status === 'conectado') {
        try { await sock.logout(); } catch (e) { /* ignora */ }
      }
      sock.ev.removeAllListeners();
      sock.end();
      sock = null;
    }
  } catch (e) {
    console.error('[wa] Erro ao desconectar:', e.message);
  }
  if (clearSession) {
    clearSessionDir();
  }
  setStatus('desconectado');
}

function unwrapMessageContent(rawMsg) {
  if (!rawMsg) return null;
  let cur = typeof extractMessageContent === 'function' ? (extractMessageContent(rawMsg) || rawMsg) : rawMsg;
  for (let i = 0; i < 6 && cur; i += 1) {
    if (cur.ephemeralMessage && cur.ephemeralMessage.message) {
      cur = cur.ephemeralMessage.message;
    } else if (cur.viewOnceMessage && cur.viewOnceMessage.message) {
      cur = cur.viewOnceMessage.message;
    } else if (cur.viewOnceMessageV2 && cur.viewOnceMessageV2.message) {
      cur = cur.viewOnceMessageV2.message;
    } else if (cur.viewOnceMessageV2Extension && cur.viewOnceMessageV2Extension.message) {
      cur = cur.viewOnceMessageV2Extension.message;
    } else if (cur.documentWithCaptionMessage && cur.documentWithCaptionMessage.message) {
      cur = cur.documentWithCaptionMessage.message;
    } else if (cur.deviceSentMessage && cur.deviceSentMessage.message) {
      cur = cur.deviceSentMessage.message;
    } else if (cur.associatedChildMessage && cur.associatedChildMessage.message) {
      cur = cur.associatedChildMessage.message;
    } else if (cur.lottieStickerMessage && cur.lottieStickerMessage.message) {
      cur = cur.lottieStickerMessage.message;
    } else if (cur.editedMessage && cur.editedMessage.message) {
      const inner = cur.editedMessage.message;
      cur = (inner.protocolMessage && inner.protocolMessage.editedMessage) ? inner.protocolMessage.editedMessage : inner;
    } else if (cur.protocolMessage && cur.protocolMessage.editedMessage) {
      cur = cur.protocolMessage.editedMessage;
    } else {
      break;
    }
  }
  return cur;
}

function resolveIncomingExt(mimetype, fileName, fallbackExt) {
  if (fileName) {
    const ext = path.extname(String(fileName)).toLowerCase();
    if (ext && /^\.[a-z0-9]{2,6}$/.test(ext)) return ext;
  }
  const cleanMime = String(mimetype || '').split(';')[0].trim().toLowerCase();
  if (cleanMime && MIME_TO_EXT[cleanMime]) return MIME_TO_EXT[cleanMime];
  return fallbackExt;
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function downloadDecryptedMediaBuffer(m, mediaObj, mediaType) {
  if (testOverrides && typeof testOverrides.downloadMediaBuffer === 'function') {
    return await testOverrides.downloadMediaBuffer(m, { mediaObj, mediaType });
  }
  if (!sock || !mediaObj) return null;
  if (!mediaObj.mediaKey || mediaObj.mediaKey.length === 0) return null;

  const tryDirect = async (targetObj) => {
    if (typeof downloadContentFromMessage === 'function' && (targetObj.url || targetObj.directPath)) {
      const stream = await downloadContentFromMessage(targetObj, mediaType);
      return await streamToBuffer(stream);
    }
    return await downloadMediaMessage(
      m,
      'buffer',
      {},
      { logger: sock.logger, reuploadRequest: sock.updateMediaMessage }
    );
  };

  try {
    return await tryDirect(mediaObj);
  } catch (err) {
    const statusCode = err && err.response && err.response.status;
    if ((statusCode === 404 || statusCode === 410) && typeof sock.updateMediaMessage === 'function') {
      const refreshed = await sock.updateMediaMessage(m);
      const refreshedUnwrapped = unwrapMessageContent(refreshed && refreshed.message);
      const refreshedMedia = refreshedUnwrapped && (
        refreshedUnwrapped[`${mediaType}Message`] ||
        refreshedUnwrapped.ptvMessage ||
        refreshedUnwrapped.stickerMessage ||
        mediaObj
      );
      return await tryDirect(refreshedMedia);
    }
    throw err;
  }
}

async function downloadAndSaveIncomingMedia(m, { mimetype, fileName, fallbackExt, mediaObj, mediaType }) {
  try {
    let buffer = await downloadDecryptedMediaBuffer(m, mediaObj, mediaType);
    let usedThumbFallback = false;

    if ((!Buffer.isBuffer(buffer) || buffer.length === 0) && mediaObj && mediaObj.jpegThumbnail && (mediaType === 'image' || mediaType === 'sticker')) {
      const thumb = Buffer.isBuffer(mediaObj.jpegThumbnail)
        ? mediaObj.jpegThumbnail
        : Buffer.from(mediaObj.jpegThumbnail);
      if (thumb.length > 0) {
        buffer = thumb;
        usedThumbFallback = true;
      }
    }

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    if (buffer.length > MAX_INCOMING_MEDIA_BYTES) {
      console.warn('[wa] Mídia recebida excede o limite de upload, ignorando download.');
      return null;
    }
    if (!fs.existsSync(UPLOAD_DIR)) {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    }
    const ext = usedThumbFallback ? '.jpg' : resolveIncomingExt(mimetype, fileName, fallbackExt);
    const savedName = `${uuidv4()}${ext}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, savedName), buffer);
    return {
      media_path: `/api/uploads/${encodeURIComponent(savedName)}`,
      media_name: fileName || savedName,
      media_mime: usedThumbFallback ? 'image/jpeg' : (String(mimetype || '').split(';')[0].trim() || null),
    };
  } catch (e) {
    console.warn(`[wa] Não foi possível baixar mídia recebida (${mediaType || 'desconhecido'}):`, e.message);
    return null;
  }
}

function extractWaveformArray(rawWaveform) {
  if (!rawWaveform) return null;
  let arr;
  if (Buffer.isBuffer(rawWaveform) || rawWaveform instanceof Uint8Array) {
    arr = Array.from(rawWaveform);
  } else if (Array.isArray(rawWaveform)) {
    arr = rawWaveform;
  } else {
    return null;
  }
  if (!arr.length) return null;
  return arr.slice(0, 64).map((v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0))));
}

/** Processa uma mensagem recebida do WhatsApp. */
async function handleIncomingMessage(m, opts = {}) {
  if (!m.message || !m.key || !m.key.remoteJid) return;
  const isAppend = Boolean(opts && opts.isAppend);

  const remoteJid = m.key.remoteJid;
  if (isIgnoredJid(remoteJid)) return;

  const waMessageId = m.key.id || null;
  const isFromMe = m.key.fromMe === true;

  const rawTsSec = m.messageTimestamp ? Number(m.messageTimestamp) : 0;
  const earlyWaTimestamp = rawTsSec > 0 ? rawTsSec * 1000 : Date.now();
  if (isAppend && (Date.now() - earlyWaTimestamp) > 24 * 60 * 60 * 1000) {
    return; // ignora histórico muito antigo em append
  }

  if (waMessageId) {
    if (isFromMe && consumeAutomationEcho({ waMessageId })) return;
    const existente = await db.messages.getByWaMessageId(waMessageId);
    if (existente) return;
  }

  const msg = unwrapMessageContent(m.message);
  if (!msg) return;

  // Verificação antecipada de eco fromMe antes de baixar mídia do servidor WhatsApp,
  // evitando download órfão e duplicação de áudios/anexos enviados pelo painel ou IA.
  if (isFromMe) {
    const earlyWaId = stripJidDomain(remoteJid);
    const earlyType = msg.audioMessage ? 'audio'
      : msg.imageMessage ? 'image'
        : (msg.videoMessage || msg.ptvMessage) ? 'video'
          : msg.documentMessage ? 'document'
            : msg.stickerMessage ? 'sticker'
              : (msg.conversation || msg.extendedTextMessage) ? 'text' : null;
    const earlyText = msg.conversation
      || (msg.extendedTextMessage && msg.extendedTextMessage.text)
      || (msg.imageMessage && msg.imageMessage.caption)
      || (msg.videoMessage && msg.videoMessage.caption)
      || (msg.documentMessage && msg.documentMessage.caption)
      || '';
    if (earlyType && consumeAutomationEcho({ waMessageId, waId: earlyWaId, remoteJid, content: earlyText, type: earlyType })) {
      return;
    }
  }

  let content = '';
  let type = 'text';
  let mediaInfo = null;
  let ptt = false;
  let ptv = false;
  let gifPlayback = false;
  let audioDuration = null;
  let audioWaveform = null;

  if (msg.conversation) {
    content = msg.conversation;
  } else if (msg.extendedTextMessage) {
    content = msg.extendedTextMessage.text || '';
  } else if (msg.imageMessage) {
    type = 'image';
    mediaInfo = await downloadAndSaveIncomingMedia(m, {
      mimetype: msg.imageMessage.mimetype || 'image/jpeg',
      fallbackExt: '.jpg',
      mediaObj: msg.imageMessage,
      mediaType: 'image',
    });
    content = msg.imageMessage.caption || (mediaInfo ? '' : '[Imagem]');
  } else if (msg.stickerMessage) {
    type = 'sticker';
    mediaInfo = await downloadAndSaveIncomingMedia(m, {
      mimetype: msg.stickerMessage.mimetype || 'image/webp',
      fallbackExt: '.webp',
      mediaObj: msg.stickerMessage,
      mediaType: 'sticker',
    });
    content = mediaInfo ? '' : '[Figurinha]';
  } else if (msg.documentMessage) {
    type = 'document';
    mediaInfo = await downloadAndSaveIncomingMedia(m, {
      mimetype: msg.documentMessage.mimetype || 'application/octet-stream',
      fileName: msg.documentMessage.fileName || null,
      fallbackExt: '.bin',
      mediaObj: msg.documentMessage,
      mediaType: 'document',
    });
    content = msg.documentMessage.caption || (mediaInfo ? '' : (msg.documentMessage.fileName || '[Documento]'));
  } else if (msg.audioMessage) {
    type = 'audio';
    ptt = Boolean(msg.audioMessage.ptt);
    audioDuration = Number.isFinite(Number(msg.audioMessage.seconds)) && Number(msg.audioMessage.seconds) > 0
      ? Math.round(Number(msg.audioMessage.seconds))
      : null;
    audioWaveform = extractWaveformArray(msg.audioMessage.waveform);
    mediaInfo = await downloadAndSaveIncomingMedia(m, {
      mimetype: msg.audioMessage.mimetype || 'audio/ogg',
      fallbackExt: '.ogg',
      mediaObj: msg.audioMessage,
      mediaType: 'audio',
    });
    content = mediaInfo ? '' : '[Áudio]';
  } else if (msg.videoMessage) {
    type = 'video';
    gifPlayback = Boolean(msg.videoMessage.gifPlayback);
    mediaInfo = await downloadAndSaveIncomingMedia(m, {
      mimetype: msg.videoMessage.mimetype || 'video/mp4',
      fallbackExt: '.mp4',
      mediaObj: msg.videoMessage,
      mediaType: 'video',
    });
    content = msg.videoMessage.caption || (mediaInfo ? '' : '[Vídeo]');
  } else if (msg.ptvMessage) {
    type = 'video';
    ptv = true;
    mediaInfo = await downloadAndSaveIncomingMedia(m, {
      mimetype: msg.ptvMessage.mimetype || 'video/mp4',
      fallbackExt: '.mp4',
      mediaObj: msg.ptvMessage,
      mediaType: 'video',
    });
    content = mediaInfo ? '' : '[Nota de vídeo]';
  } else if (msg.reactionMessage) {
    const emoji = (msg.reactionMessage.text || '').trim();
    if (!emoji) return; // remoção de reação
    content = `Reagiu com ${emoji}`;
  } else if (msg.locationMessage || msg.liveLocationMessage) {
    const loc = msg.locationMessage || msg.liveLocationMessage;
    const parts = [loc.name, loc.address].filter(Boolean);
    const coords = (loc.degreesLatitude != null && loc.degreesLongitude != null)
      ? `(${Number(loc.degreesLatitude).toFixed(5)}, ${Number(loc.degreesLongitude).toFixed(5)})`
      : '';
    content = `📍 Localização${parts.length ? ': ' + parts.join(' — ') : ''}${coords ? ' ' + coords : ''}`.trim();
  } else if (msg.contactMessage) {
    content = `👤 Contato: ${msg.contactMessage.displayName || 'Sem nome'}`;
  } else if (msg.contactsArrayMessage) {
    const names = (msg.contactsArrayMessage.contacts || []).map((c) => c.displayName).filter(Boolean);
    content = `👤 Contatos: ${names.join(', ') || 'Lista de contatos'}`;
  } else if (msg.pollCreationMessage || msg.pollCreationMessageV2 || msg.pollCreationMessageV3) {
    const poll = msg.pollCreationMessage || msg.pollCreationMessageV2 || msg.pollCreationMessageV3;
    content = `📊 Enquete: ${poll.name || 'Enquete'}`;
  } else {
    const ignoredKeys = new Set([
      'protocolMessage',
      'senderKeyDistributionMessage',
      'messageContextInfo',
      'pinInChatMessage',
      'keepInChatMessage',
      'encReactionMessage',
      'pollUpdateMessage',
      'ephemeralSetting',
      'call',
      'bcallMessage',
    ]);
    const keys = Object.keys(msg).filter((k) => msg[k] !== undefined && msg[k] !== null);
    if (keys.length === 0 || keys.every((k) => ignoredKeys.has(k))) {
      return;
    }
    console.log('[wa] Tipo de mensagem não mapeado:', keys.join(', '));
    content = '[Mensagem sem suporte]';
  }

  const waTimestamp = m.messageTimestamp ? Number(m.messageTimestamp) * 1000 : Date.now();
  const isGroup = isGroupJid(remoteJid);
  const waId = stripJidDomain(remoteJid);
  if (isFromMe && consumeAutomationEcho({ waMessageId, waId, remoteJid, content, type })) {
    return;
  }

  let contact = null;
  let senderName = null;
  let senderJid = null;

  if (isGroup) {
    // Mensagem de grupo (@g.us) — mantém separado das conversas de atendimento individual
    const participantJid = !isFromMe ? (m.key.participant || m.key.participantAlt || null) : null;
    senderJid = participantJid;
    if (!isFromMe) {
      const partWaId = participantJid ? stripJidDomain(participantJid) : '';
      const partAlt = m.key.participantAlt ? stripJidDomain(m.key.participantAlt) : '';
      const partCached = (partWaId && waContactsCache.get(partWaId)) || (partAlt && waContactsCache.get(partAlt)) || null;
      const rawBiz = m.verifiedBizName ? String(m.verifiedBizName).trim() : '';
      const rawPush = m.pushName ? String(m.pushName).trim() : '';
      senderName = (partCached && (partCached.name || partCached.verifiedName))
        || (isRealContactName(rawBiz, partWaId) ? rawBiz : '')
        || (isRealContactName(rawPush, partWaId) ? rawPush : '')
        || (partCached && partCached.notify)
        || partAlt
        || partWaId
        || 'Participante';
    }

    contact = await db.contacts.getByWaId(waId);
    let fetchedMeta = null;
    if (!contact || !contact.group_subject || contact.nome === 'Grupo do WhatsApp') {
      try {
        const metaFn = (testOverrides && typeof testOverrides.groupMetadata === 'function')
          ? testOverrides.groupMetadata
          : (sock && typeof sock.groupMetadata === 'function' ? (jid) => sock.groupMetadata(jid) : null);
        if (metaFn) fetchedMeta = await metaFn(remoteJid);
      } catch (e) { /* ignora falha de metadata */ }
    }

    const groupSubject = (fetchedMeta && fetchedMeta.subject && String(fetchedMeta.subject).trim())
      || (contact && (contact.group_subject || contact.nome))
      || 'Grupo do WhatsApp';
    const participantsCount = fetchedMeta && Array.isArray(fetchedMeta.participants)
      ? fetchedMeta.participants.length
      : (contact && contact.participants_count != null ? contact.participants_count : null);

    if (!contact) {
      const now = Date.now();
      contact = await db.contacts.create({
        wa_id: waId,
        wa_jid: remoteJid,
        nome: groupSubject,
        telefone: '',
        is_group: true,
        group_subject: groupSubject,
        participants_count: participantsCount,
        criado_em: now,
        atualizado_em: now,
      });
    } else {
      const groupPatch = {};
      if (!contact.is_group) groupPatch.is_group = true;
      if (!contact.wa_jid) groupPatch.wa_jid = remoteJid;
      if (fetchedMeta && fetchedMeta.subject && contact.group_subject !== fetchedMeta.subject) {
        groupPatch.group_subject = fetchedMeta.subject;
        if (!contact.nome_manual) groupPatch.nome = fetchedMeta.subject;
      }
      if (participantsCount != null && contact.participants_count !== participantsCount) {
        groupPatch.participants_count = participantsCount;
      }
      if (Object.keys(groupPatch).length > 0) {
        contact = await db.contacts.update(contact.id, groupPatch);
      }
    }
  } else {
    // Mensagem individual (atendimento)
    const altJid = m.key.remoteJidAlt || m.key.senderPn || null;
    const rawPhone = remoteJid.endsWith('@s.whatsapp.net')
      ? waId
      : (altJid && String(altJid).includes('@s.whatsapp.net') ? stripJidDomain(altJid) : '');
    const cachedContact = waContactsCache.get(waId) || (rawPhone ? waContactsCache.get(rawPhone) : null) || null;
    const resolvedPhone = rawPhone || (cachedContact && cachedContact.phone) || '';

    const rawVerifiedBizName = !isFromMe && m.verifiedBizName ? String(m.verifiedBizName).trim() : '';
    const verifiedBizName = isRealContactName(rawVerifiedBizName, resolvedPhone || waId)
      ? rawVerifiedBizName
      : (cachedContact && cachedContact.verifiedName ? cachedContact.verifiedName : '');
    const rawPushName = !isFromMe && m.pushName ? m.pushName.trim() : '';
    const candidateName = (cachedContact && cachedContact.name)
      || verifiedBizName
      || (isRealContactName(rawPushName, resolvedPhone || waId) ? rawPushName : '')
      || (cachedContact && cachedContact.notify)
      || '';

    contact = await db.contacts.getByWaId(waId);
    if (!contact && resolvedPhone && typeof db.contacts.getByTelefone === 'function') {
      contact = await db.contacts.getByTelefone(resolvedPhone);
    }

    if (!contact) {
      const now = Date.now();
      contact = await db.contacts.create({
        wa_id: waId,
        wa_jid: remoteJid,
        nome: candidateName,
        telefone: resolvedPhone || waId,
        is_group: false,
        is_business: Boolean(verifiedBizName),
        business_name: verifiedBizName || null,
        criado_em: now,
        atualizado_em: now,
      });
    } else {
      const contactPatch = {};
      if (!contact.wa_jid && remoteJid) contactPatch.wa_jid = remoteJid;
      if ((!contact.telefone || contact.telefone === waId) && resolvedPhone && resolvedPhone !== contact.telefone) {
        contactPatch.telefone = resolvedPhone;
      }
      if (verifiedBizName) {
        if (!contact.is_business) contactPatch.is_business = true;
        if (contact.business_name !== verifiedBizName) contactPatch.business_name = verifiedBizName;
      }
      if (!contact.nome_manual) {
        const hasName = isRealContactName(contact.nome, contact.telefone || contact.wa_id);
        const authoritative = (cachedContact && cachedContact.name) || verifiedBizName;
        if (authoritative && contact.nome !== authoritative) {
          contactPatch.nome = authoritative;
        } else if (!hasName && candidateName) {
          contactPatch.nome = candidateName;
        }
      }
      if (Object.keys(contactPatch).length > 0) {
        contactPatch.atualizado_em = Date.now();
        contact = await db.contacts.update(contact.id, contactPatch);
      }
    }

    // Se ainda não tem nome real, tenta buscar perfil Business oficial em segundo plano
    if (!isFromMe && contact && !isRealContactName(contact.nome, contact.telefone || contact.wa_id)) {
      enrichBusinessContact(contact, false).catch(() => {});
    }
  }

  let conversation = await db.conversations.findOpenByContactId(contact.id);
  const isNewConversation = !conversation;
  if (!conversation) {
    const now = Date.now();
    const deptId = contact.departamento_id || await db.departments.getDefaultId();
    conversation = await db.conversations.create({
      contact_id: contact.id,
      departamento_id: deptId,
      assigned_user_id: null,
      status: 'pendente',
      is_group: isGroup,
      bot_paused: isGroup,
      ultimo_atendimento_em: now,
      criado_em: now,
    });
  }

  const direction = isFromMe ? 'outgoing' : 'incoming';
  const msgStatus = isFromMe ? 'enviado' : 'recebido';
  const now = Date.now();
  const msgTime = isAppend && waTimestamp > 0 && waTimestamp <= now ? waTimestamp : now;
  const isStaleAppend = isAppend && (now - msgTime) > 5 * 60 * 1000;

  const savedMsg = await db.messages.create({
    conversation_id: conversation.id,
    wa_message_id: waMessageId,
    direction,
    user_id: null,
    sender_name: senderName,
    sender_jid: senderJid,
    content,
    type,
    media_path: mediaInfo ? mediaInfo.media_path : null,
    media_name: mediaInfo ? mediaInfo.media_name : null,
    media_mime: mediaInfo ? mediaInfo.media_mime : null,
    ptt,
    ptv,
    gif_playback: gifPlayback,
    audio_duration: audioDuration,
    audio_waveform: audioWaveform,
    status: msgStatus,
    wa_timestamp: waTimestamp,
    criado_em: msgTime,
  });

  const disableNonManualAiOnPhoneReply = Boolean(
    !isGroup
    && isFromMe
    && conversation.ai_auto_reply
    && !conversation.ai_auto_reply_manual
  );
  const keepAiAutoAfterMsg = Boolean(conversation.ai_auto_reply && !disableNonManualAiOnPhoneReply);

  const convPatch = {
    ultimo_atendimento_em: now,
    unread_count: isFromMe ? 0 : (Math.max(0, Math.floor(Number(conversation.unread_count) || 0)) + 1),
    ...(!isFromMe ? { last_customer_message_at: now } : {}),
    ...(keepAiAutoAfterMsg ? { ai_auto_reply_last_activity_at: now } : {}),
  };
  let phonePausedBot = false;
  if (!isGroup && isFromMe && (!conversation.bot_paused || conversation.triage_state || disableNonManualAiOnPhoneReply)) {
    convPatch.bot_paused = true;
    convPatch.triage_state = null;
    if (disableNonManualAiOnPhoneReply) {
      convPatch.ai_auto_reply = false;
      convPatch.ai_auto_reply_manual = false;
      convPatch.ai_auto_reply_activated_at = null;
      convPatch.ai_auto_reply_last_activity_at = null;
      if (!conversation.assigned_user_id && conversation.status === 'em_triagem') {
        convPatch.status = 'pendente';
      }
    }
    phonePausedBot = true;
  }
  if (isFromMe) {
    try {
      const aiAutoReply = require('./services/ai-auto-reply');
      aiAutoReply.cancelAutoReply(String(conversation.id), ioRef.io);
      if (conversation.ai_auto_reply) {
        aiAutoReply.cancelInactivityFarewell(String(conversation.id));
      }
    } catch (e) { /* ignora */ }
  } else if (conversation.ai_auto_reply) {
    try {
      const aiAutoReply = require('./services/ai-auto-reply');
      aiAutoReply.cancelInactivityFarewell(String(conversation.id));
    } catch (e) { /* ignora */ }
  }

  await db.conversations.update(conversation.id, convPatch);
  conversation = { ...conversation, ...convPatch, is_group: isGroup };

  const convIdStr = String(conversation.id);

  const messageNewPayload = {
    id: savedMsg.id,
    conversationId: convIdStr,
    contact_id: contact.id,
    direction,
    sender_name: senderName,
    sender_jid: senderJid,
    is_group: isGroup,
    content,
    type,
    media_path: mediaInfo ? mediaInfo.media_path : null,
    media_name: mediaInfo ? mediaInfo.media_name : null,
    media_mime: mediaInfo ? mediaInfo.media_mime : null,
    ptt,
    ptv,
    gif_playback: gifPlayback,
    audio_duration: audioDuration,
    audio_waveform: audioWaveform,
    status: msgStatus,
    criado_em: now,
    contact: {
      id: contact.id,
      waId,
      nome: contact.nome || '',
      telefone: contact.telefone || (isGroup ? '' : waId),
      is_group: isGroup,
      is_business: Boolean(contact.is_business),
    },
  };
  const directDelivered = emitToAuthorizedSockets(ioRef.io, conversation, 'message:new', messageNewPayload);
  if (directDelivered < 0) {
    emitToConversation(convIdStr, 'message:new', messageNewPayload);
  }

  if (ioRef.io) {
    ioRef.io.emit(isGroup ? 'group:updated' : 'conversation:new', { conversation });
  }

  if (phonePausedBot) {
    const updatedPayload = {
      conversationId: convIdStr,
      departamento_id: conversation.departamento_id,
      assigned_user_id: conversation.assigned_user_id ?? null,
      status: conversation.status,
      bot_paused: true,
      ai_auto_reply: Boolean(conversation.ai_auto_reply),
      ai_auto_reply_manual: Boolean(conversation.ai_auto_reply_manual),
      triage_source: (conversation.status === 'em_triagem' && conversation.ai_auto_reply) ? 'ia' : null,
      triage_state: null,
      triage_active: false,
    };
    emitToConversation(convIdStr, 'conversation:updated', updatedPayload);
    if (ioRef.io) {
      ioRef.io.emit('conversation:updated', updatedPayload);
      if (disableNonManualAiOnPhoneReply && convPatch.status) {
        ioRef.io.emit('conversation:status_changed', {
          conversationId: convIdStr,
          status: convPatch.status,
        });
      }
    }
  }

  if (!isGroup && !isFromMe && conversation.status === 'aguardando_cliente' && conversation.assigned_user_id) {
    await db.conversations.update(convIdStr, { status: 'em_atendimento' });
    conversation = { ...conversation, status: 'em_atendimento' };
    emitToConversation(convIdStr, 'conversation:status_changed', {
      conversationId: convIdStr,
      status: 'em_atendimento',
    });
    if (ioRef.io) {
      ioRef.io.emit('conversation:status_changed', {
        conversationId: convIdStr,
        status: 'em_atendimento',
      });
    }
  }

  if (!isGroup && !isFromMe && !conversation.ai_auto_reply && !isStaleAppend) {
    const engineToRun = (testOverrides && testOverrides.automationEngine)
      || (db && db.automations ? defaultAutomationEngine : null);
    if (engineToRun && typeof engineToRun.processIncomingEvent === 'function') {
      try {
        await engineToRun.processIncomingEvent(
          {
            isNewConversation,
            conversation,
            contact,
            message: savedMsg,
            now,
          },
          {
            db,
            wa: module.exports,
            io: ioRef.io,
          }
        );
      } catch (err) {
        console.error('[wa] Erro ao processar automações:', err && err.message ? err.message : err);
      }
    }
  }

  // Copiloto IA em modo automático (desabilitado por padrão; só roda se habilitado pelo atendente na conversa)
  if (!isFromMe && !isStaleAppend && conversation && conversation.ai_auto_reply) {
    try {
      const aiAutoReply = require('./services/ai-auto-reply');
      await aiAutoReply.scheduleAutoReply({
        conversation,
        db,
        wa: module.exports,
        io: ioRef.io,
      });
    } catch (aiErr) {
      console.error('[wa] Erro ao agendar resposta automática IA:', aiErr && aiErr.message ? aiErr.message : aiErr);
    }
  }

  if (!isFromMe && ioRef.io) {
    try {
      let notifConversation = conversation;
      if (!isGroup && db && db.conversations && typeof db.conversations.getById === 'function') {
        const refreshed = await db.conversations.getById(convIdStr).catch(() => null);
        if (refreshed) {
          notifConversation = { ...conversation, ...refreshed, is_group: isGroup };
        }
      }
      slaMonitor.trackConversation(notifConversation);
      emitNotificationForConversation(ioRef.io, notifConversation, {
        id: savedMsg.id,
        conversationId: convIdStr,
        contactId: contact.id,
        is_group: isGroup,
        departamento_id: notifConversation.departamento_id ?? null,
        assigned_user_id: notifConversation.assigned_user_id ?? null,
        status: notifConversation.status || 'pendente',
        unread_count: Math.max(1, Math.floor(Number(notifConversation.unread_count) || 1)),
        sender_name: senderName || null,
        contact: {
          id: contact.id,
          wa_id: waId,
          wa_jid: contact.wa_jid || remoteJid,
          nome: contact.nome || '',
          group_subject: contact.group_subject || null,
          participants_count: contact.participants_count ?? null,
          business_name: contact.business_name || null,
          is_business: Boolean(contact.is_business),
          is_group: isGroup,
          telefone: contact.telefone || (isGroup ? '' : waId),
          avatar_updated_at: contact.avatar_updated_at || null,
        },
        message: {
          id: savedMsg.id,
          type,
          content: String(content || '').slice(0, 240),
          media_name: mediaInfo ? mediaInfo.media_name : null,
          ptt: Boolean(ptt),
          ptv: Boolean(ptv),
          gif_playback: Boolean(gifPlayback),
          criado_em: now,
        },
      });
    } catch (err) {
      console.warn('[wa] Falha ao emitir notificação de mensagem:', err && err.message ? err.message : err);
    }
  }
}

const VALID_PRESENCE_TYPES = new Set(['composing', 'recording', 'paused']);

/** Envia indicador de presença ('composing' | 'recording' | 'paused') no WhatsApp. Best-effort. */
async function sendPresenceUpdate(toJid, type = 'composing') {
  const safeType = VALID_PRESENCE_TYPES.has(String(type || '').trim()) ? String(type).trim() : null;
  const jid = normalizeWaJid(toJid);
  if (!safeType || !jid || isIgnoredJid(jid)) return false;
  if (testOverrides && typeof testOverrides.sendPresenceUpdate === 'function') {
    await testOverrides.sendPresenceUpdate(jid, safeType);
    return true;
  }
  if (!isConnected() || !sock || typeof sock.sendPresenceUpdate !== 'function') {
    return false;
  }
  try {
    await sock.sendPresenceUpdate(safeType, jid);
    return true;
  } catch (e) {
    return false;
  }
}

/** Envia uma mensagem de texto pelo WhatsApp. */
async function sendMessage(toJid, text, options = {}) {
  if (testOverrides && typeof testOverrides.sendMessage === 'function') {
    return await testOverrides.sendMessage(toJid, text, options);
  }
  if (!isConnected()) {
    throw new Error('whatsapp_nao_conectado');
  }
  return await sock.sendMessage(toJid, { text }, options);
}

async function sendRaw(toJid, content) {
  if (testOverrides && typeof testOverrides.sendRaw === 'function') {
    return await testOverrides.sendRaw(toJid, content);
  }
  if (!isConnected()) throw new Error('whatsapp_nao_conectado');
  return await sock.sendMessage(toJid, content);
}

module.exports = {
  connect,
  disconnect,
  getStatus,
  isConnected,
  setIo: (io) => { ioRef.io = io || null; },
  emitToConversation,
  sendMessage,
  sendRaw,
  sendPresenceUpdate,
  fetchProfilePictureUrl,
  fetchProfilePictureBuffer,
  fetchBusinessInfo,
  enrichBusinessContact,
  syncGroupsAndBusinessContacts,
  handleIncomingMessage,
  handleContactsUpsert,
  handleGroupsUpsert,
  handleMessagesUpdate,
  isGroupJid,
  setDbForTest,
  setTestOverrides,
};
