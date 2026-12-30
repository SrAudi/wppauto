'use strict';

/**
 * channels/ingest.js — Pipeline compartilhado de ingestão para mensagens
 * recebidas do Instagram Direct (tanto via webhook oficial Meta quanto via
 * simulador admin da Abordagem B).
 */

const defaultDb = require('../db');
const defaultAutomationEngine = require('../automations/engine');
const { emitNotificationForConversation } = require('../sockets');
const slaMonitor = require('../services/sla-monitor');

function normalizeType(rawType) {
  const t = String(rawType || 'text').trim().toLowerCase();
  if (t === 'image' || t === 'audio' || t === 'video') return t;
  return 'text';
}

async function ingestInstagramDirect({
  db = defaultDb,
  io = null,
  channels = null,
  automationEngine = defaultAutomationEngine,
  igUserId,
  username = null,
  name = null,
  avatarUrl = null,
  messageId = null,
  type = 'text',
  text = '',
  mediaPath = null,
  mediaName = null,
  mediaMime = null,
  timestamp = Date.now(),
  simulated = false,
} = {}) {
  if (!igUserId || String(igUserId).trim() === '') {
    throw new Error('igUserId obrigatório para ingestão Instagram Direct');
  }

  const cleanIgUserId = String(igUserId).trim();
  const cleanUsername = username ? String(username).trim().replace(/^@+/, '') : null;
  const cleanName = name ? String(name).trim() : null;
  const now = Number(timestamp) || Date.now();

  // Deduplicação idempotente por mid (retries do webhook da Meta)
  if (messageId) {
    const dup = await db.messages.getByIgMessageId(String(messageId));
    if (dup) {
      return { deduplicated: true, message: dup };
    }
  }

  // 1. Contato Instagram (sempre channel: 'instagram' e is_group: false)
  let contact = await db.contacts.getByIgUserId(cleanIgUserId);
  if (!contact) {
    const defaultDeptId = await db.departments.getDefaultId();
    contact = await db.contacts.create({
      channel: 'instagram',
      wa_id: null,
      wa_jid: null,
      ig_user_id: cleanIgUserId,
      ig_username: cleanUsername,
      nome: cleanName || (cleanUsername ? `@${cleanUsername}` : null),
      nome_manual: false,
      avatar_url: avatarUrl || null,
      is_group: false,
      departamento_id: defaultDeptId,
    });
  } else {
    const patch = {};
    if (cleanUsername && contact.ig_username !== cleanUsername) patch.ig_username = cleanUsername;
    if (cleanName && !contact.nome_manual && contact.nome !== cleanName) patch.nome = cleanName;
    if (avatarUrl && contact.avatar_url !== avatarUrl) patch.avatar_url = avatarUrl;
    if (Object.keys(patch).length > 0) {
      contact = await db.contacts.update(contact.id, patch);
    }
  }

  // 2. Conversa aberta ou nova conversa Instagram Direct
  let conv = await db.conversations.findOpenByContactId(contact.id);
  let isNewConversation = false;
  if (!conv) {
    const defaultDeptId = contact.departamento_id || (await db.departments.getDefaultId());
    conv = await db.conversations.create({
      channel: 'instagram',
      contact_id: contact.id,
      departamento_id: defaultDeptId,
      status: 'pendente',
      is_group: false,
      bot_paused: false,
      unread_count: 1,
      last_customer_message_at: now,
      ultimo_atendimento_em: now,
    });
    isNewConversation = true;
  } else {
    const nextUnread = Math.max(0, Math.floor(Number(conv.unread_count) || 0)) + 1;
    conv = await db.conversations.update(conv.id, {
      channel: 'instagram',
      unread_count: nextUnread,
      last_customer_message_at: now,
      ultimo_atendimento_em: now,
      ...(conv.ai_auto_reply ? { ai_auto_reply_last_activity_at: now } : {}),
    });
  }

  // 3. Mensagem
  const resolvedType = normalizeType(type);
  const contentStr = String(text || '').trim() || (
    resolvedType === 'image' ? '[Imagem]'
      : resolvedType === 'audio' ? '[Áudio]'
        : resolvedType === 'video' ? '[Vídeo]' : ''
  );

  const msg = await db.messages.create({
    channel: 'instagram',
    conversation_id: conv.id,
    ig_message_id: messageId ? String(messageId) : null,
    external_message_id: messageId ? String(messageId) : null,
    direction: 'incoming',
    sender_name: cleanName || (cleanUsername ? `@${cleanUsername}` : contact.nome || null),
    content: contentStr,
    type: resolvedType,
    media_path: mediaPath || null,
    media_name: mediaName || null,
    media_mime: mediaMime || null,
    status: 'recebido',
    criado_em: now,
  });

  const convFull = await db.conversations.getByIdWithRelations(conv.id);

  // 4. Tempo real + Notificação dark-blur RBAC-scoped
  if (io) {
    if (isNewConversation) {
      io.emit('conversation:new', convFull);
    } else {
      io.emit('conversation:updated', convFull);
    }
    io.emit('message:new', { conversationId: conv.id, message: msg });
    slaMonitor.trackConversation(convFull);
    emitNotificationForConversation(io, convFull, {
      channel: 'instagram',
      conversationId: conv.id,
      messageId: msg.id,
      contactId: contact.id,
      contactName: contact.nome || (contact.ig_username ? `@${contact.ig_username}` : 'Instagram'),
      igUsername: contact.ig_username || null,
      isGroup: false,
      type: msg.type,
      preview: contentStr,
      timestamp: now,
      simulated: Boolean(simulated),
    });
  }

  // 5. Automações (se não estiver pausado e sem IA automática ativa)
  let automationResult = null;
  if (automationEngine && typeof automationEngine.processIncomingEvent === 'function' && !conv.bot_paused && !conv.ai_auto_reply) {
    try {
      automationResult = await automationEngine.processIncomingEvent(
        {
          isNewConversation,
          conversation: convFull || conv,
          contact,
          message: msg,
          now,
        },
        {
          db,
          io,
          channels,
        }
      );
    } catch (err) {
      console.error('[instagram-ingest] Erro ao executar automações:', err.message);
    }
  }
  if (conv && conv.ai_auto_reply) {
    try {
      const aiAutoReply = require('../services/ai-auto-reply');
      aiAutoReply.cancelInactivityFarewell(String(conv.id));
      await aiAutoReply.scheduleAutoReply({ conversation: convFull || conv, db, channels, io });
    } catch (aiErr) {
      console.error('[instagram-ingest] Erro ao agendar resposta automática IA:', aiErr && aiErr.message ? aiErr.message : aiErr);
    }
  }

  return {
    deduplicated: false,
    isNewConversation,
    contact,
    conversation: convFull || conv,
    message: msg,
    automationResult,
  };
}

async function ingestFacebookMessenger({
  db = defaultDb,
  io = null,
  channels = null,
  automationEngine = defaultAutomationEngine,
  psid,
  name = null,
  avatarUrl = null,
  messageId = null,
  type = 'text',
  text = '',
  mediaPath = null,
  mediaName = null,
  mediaMime = null,
  timestamp = Date.now(),
  simulated = false,
} = {}) {
  if (!psid || String(psid).trim() === '') {
    throw new Error('psid obrigatório para ingestão Facebook Messenger');
  }
  const cleanPsid = String(psid).trim();
  const cleanName = name ? String(name).trim() : null;
  const now = Number(timestamp) || Date.now();

  if (messageId && db.messages.getByFbMessageId) {
    const dup = await db.messages.getByFbMessageId(String(messageId));
    if (dup) return { deduplicated: true, message: dup };
  }

  let contact = db.contacts.getByFbPsid ? await db.contacts.getByFbPsid(cleanPsid) : null;
  if (!contact) {
    const defaultDeptId = await db.departments.getDefaultId();
    contact = await db.contacts.create({
      channel: 'facebook',
      wa_id: null,
      fb_psid: cleanPsid,
      nome: cleanName || 'Cliente Facebook',
      nome_manual: false,
      avatar_url: avatarUrl || null,
      is_group: false,
      departamento_id: defaultDeptId,
    });
  } else {
    const patch = {};
    if (cleanName && !contact.nome_manual && contact.nome !== cleanName) patch.nome = cleanName;
    if (avatarUrl && contact.avatar_url !== avatarUrl) patch.avatar_url = avatarUrl;
    if (Object.keys(patch).length > 0) contact = await db.contacts.update(contact.id, patch);
  }

  let conv = await db.conversations.findOpenByContactId(contact.id);
  let isNewConversation = false;
  if (!conv) {
    const defaultDeptId = contact.departamento_id || (await db.departments.getDefaultId());
    conv = await db.conversations.create({
      channel: 'facebook',
      contact_id: contact.id,
      departamento_id: defaultDeptId,
      status: 'pendente',
      is_group: false,
      bot_paused: false,
      unread_count: 1,
      last_customer_message_at: now,
      ultimo_atendimento_em: now,
    });
    isNewConversation = true;
  } else {
    const nextUnread = Math.max(0, Math.floor(Number(conv.unread_count) || 0)) + 1;
    conv = await db.conversations.update(conv.id, {
      channel: 'facebook',
      unread_count: nextUnread,
      last_customer_message_at: now,
      ultimo_atendimento_em: now,
      ...(conv.ai_auto_reply ? { ai_auto_reply_last_activity_at: now } : {}),
    });
  }

  const resolvedType = normalizeType(type);
  const contentStr = String(text || '').trim() || (
    resolvedType === 'image' ? '[Imagem]'
      : resolvedType === 'audio' ? '[Áudio]'
        : resolvedType === 'video' ? '[Vídeo]' : ''
  );

  const msg = await db.messages.create({
    channel: 'facebook',
    conversation_id: conv.id,
    fb_message_id: messageId ? String(messageId) : null,
    external_message_id: messageId ? String(messageId) : null,
    direction: 'incoming',
    sender_name: cleanName || contact.nome || 'Facebook',
    content: contentStr,
    type: resolvedType,
    media_path: mediaPath || null,
    media_name: mediaName || null,
    media_mime: mediaMime || null,
    status: 'recebido',
    criado_em: now,
  });

  const convFull = await db.conversations.getByIdWithRelations(conv.id);

  if (io) {
    if (isNewConversation) io.emit('conversation:new', convFull);
    else io.emit('conversation:updated', convFull);
    io.emit('message:new', { conversationId: conv.id, message: msg });
    slaMonitor.trackConversation(convFull);
    emitNotificationForConversation(io, convFull, {
      channel: 'facebook',
      conversationId: conv.id,
      messageId: msg.id,
      contactId: contact.id,
      contactName: contact.nome || 'Facebook',
      isGroup: false,
      type: msg.type,
      preview: contentStr,
      timestamp: now,
      simulated: Boolean(simulated),
    });
  }

  let automationResult = null;
  if (automationEngine && typeof automationEngine.processIncomingEvent === 'function' && !conv.bot_paused && !conv.ai_auto_reply) {
    try {
      automationResult = await automationEngine.processIncomingEvent(
        { isNewConversation, conversation: convFull || conv, contact, message: msg, now },
        { db, io, channels }
      );
    } catch (err) {
      console.error('[facebook-ingest] Erro ao executar automações:', err.message);
    }
  }
  if (conv && conv.ai_auto_reply) {
    try {
      const aiAutoReply = require('../services/ai-auto-reply');
      aiAutoReply.cancelInactivityFarewell(String(conv.id));
      await aiAutoReply.scheduleAutoReply({ conversation: convFull || conv, db, channels, io });
    } catch (aiErr) {
      console.error('[facebook-ingest] Erro ao agendar resposta automática IA:', aiErr && aiErr.message ? aiErr.message : aiErr);
    }
  }

  return { deduplicated: false, isNewConversation, contact, conversation: convFull || conv, message: msg, automationResult };
}

async function ingestOlxChat({
  db = defaultDb,
  io = null,
  channels = null,
  automationEngine = defaultAutomationEngine,
  chatId,
  userId = null,
  name = null,
  adId = null,
  adTitle = null,
  messageId = null,
  text = '',
  timestamp = Date.now(),
  simulated = false,
} = {}) {
  if (!chatId || String(chatId).trim() === '') {
    throw new Error('chatId obrigatório para ingestão OLX Chat');
  }
  const cleanChatId = String(chatId).trim();
  const cleanName = name ? String(name).trim() : null;
  const cleanAdTitle = adTitle ? String(adTitle).trim() : null;
  const now = Number(timestamp) || Date.now();

  if (messageId && db.messages.getByOlxMessageId) {
    const dup = await db.messages.getByOlxMessageId(String(messageId));
    if (dup) return { deduplicated: true, message: dup };
  }

  let contact = db.contacts.getByOlxChatId ? await db.contacts.getByOlxChatId(cleanChatId) : null;
  if (!contact) {
    const defaultDeptId = await db.departments.getDefaultId();
    contact = await db.contacts.create({
      channel: 'olx',
      wa_id: null,
      olx_chat_id: cleanChatId,
      olx_user_id: userId ? String(userId).trim() : cleanChatId,
      olx_ad_id: adId ? String(adId).trim() : null,
      olx_ad_title: cleanAdTitle,
      nome: cleanName || 'Comprador OLX',
      nome_manual: false,
      is_group: false,
      departamento_id: defaultDeptId,
    });
  } else {
    const patch = {};
    if (cleanName && !contact.nome_manual && contact.nome !== cleanName) patch.nome = cleanName;
    if (cleanAdTitle && contact.olx_ad_title !== cleanAdTitle) patch.olx_ad_title = cleanAdTitle;
    if (adId && contact.olx_ad_id !== String(adId)) patch.olx_ad_id = String(adId);
    if (Object.keys(patch).length > 0) contact = await db.contacts.update(contact.id, patch);
  }

  let conv = await db.conversations.findOpenByContactId(contact.id);
  let isNewConversation = false;
  if (!conv) {
    const defaultDeptId = contact.departamento_id || (await db.departments.getDefaultId());
    conv = await db.conversations.create({
      channel: 'olx',
      contact_id: contact.id,
      departamento_id: defaultDeptId,
      status: 'pendente',
      is_group: false,
      bot_paused: false,
      olx_chat_id: cleanChatId,
      olx_ad_id: adId ? String(adId).trim() : (contact.olx_ad_id || null),
      olx_ad_title: cleanAdTitle || contact.olx_ad_title || null,
      unread_count: 1,
      last_customer_message_at: now,
      ultimo_atendimento_em: now,
    });
    isNewConversation = true;
  } else {
    const nextUnread = Math.max(0, Math.floor(Number(conv.unread_count) || 0)) + 1;
    conv = await db.conversations.update(conv.id, {
      channel: 'olx',
      olx_chat_id: cleanChatId,
      olx_ad_title: cleanAdTitle || conv.olx_ad_title || null,
      unread_count: nextUnread,
      last_customer_message_at: now,
      ultimo_atendimento_em: now,
      ...(conv.ai_auto_reply ? { ai_auto_reply_last_activity_at: now } : {}),
    });
  }

  const contentStr = String(text || '').trim();
  const msg = await db.messages.create({
    channel: 'olx',
    conversation_id: conv.id,
    olx_message_id: messageId ? String(messageId) : null,
    external_message_id: messageId ? String(messageId) : null,
    direction: 'incoming',
    sender_name: cleanName || contact.nome || 'Comprador OLX',
    content: contentStr,
    type: 'text',
    status: 'recebido',
    criado_em: now,
  });

  const convFull = await db.conversations.getByIdWithRelations(conv.id);

  if (io) {
    if (isNewConversation) io.emit('conversation:new', convFull);
    else io.emit('conversation:updated', convFull);
    io.emit('message:new', { conversationId: conv.id, message: msg });
    slaMonitor.trackConversation(convFull);
    emitNotificationForConversation(io, convFull, {
      channel: 'olx',
      conversationId: conv.id,
      messageId: msg.id,
      contactId: contact.id,
      contactName: contact.nome || 'Comprador OLX',
      olxAdTitle: convFull && convFull.olx_ad_title ? convFull.olx_ad_title : cleanAdTitle,
      isGroup: false,
      type: 'text',
      preview: contentStr,
      timestamp: now,
      simulated: Boolean(simulated),
    });
  }

  let automationResult = null;
  if (automationEngine && typeof automationEngine.processIncomingEvent === 'function' && !conv.bot_paused && !conv.ai_auto_reply) {
    try {
      automationResult = await automationEngine.processIncomingEvent(
        { isNewConversation, conversation: convFull || conv, contact, message: msg, now },
        { db, io, channels }
      );
    } catch (err) {
      console.error('[olx-ingest] Erro ao executar automações:', err.message);
    }
  }
  if (conv && conv.ai_auto_reply) {
    try {
      const aiAutoReply = require('../services/ai-auto-reply');
      aiAutoReply.cancelInactivityFarewell(String(conv.id));
      await aiAutoReply.scheduleAutoReply({ conversation: convFull || conv, db, channels, io });
    } catch (aiErr) {
      console.error('[olx-ingest] Erro ao agendar resposta automática IA:', aiErr && aiErr.message ? aiErr.message : aiErr);
    }
  }

  return { deduplicated: false, isNewConversation, contact, conversation: convFull || conv, message: msg, automationResult };
}

module.exports = {
  ingestInstagramDirect,
  ingestFacebookMessenger,
  ingestOlxChat,
};
