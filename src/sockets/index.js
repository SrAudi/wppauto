'use strict';

/**
 * sockets/index.js — Socket.IO autenticado (Firebase Session Cookie / ID Token) e autorizado.
 *
 * - Verifica Session Cookie ou Firebase ID Token no handshake.
 * - Clientes entram em salas por conversa (socket.join(String(conversationId))).
 * - Somente recebem eventos de conversas/departamentos aos quais têm acesso.
 */

const { verifyAuthToken, getAuthDeps, COOKIE_NAME } = require('../middleware/auth');
const presence = require('../utils/presence');

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extrairCookie(socket, cookieName) {
  const cookieHeader = (socket.handshake && socket.handshake.headers && socket.handshake.headers.cookie) || '';
  if (!cookieHeader) return null;
  const regex = new RegExp(`(?:^|;\\s*)${escapeRegex(cookieName)}=([^;]*)`);
  const match = cookieHeader.match(regex);
  if (!match || !match[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch (e) {
    return match[1];
  }
}

function extrairBearerToken(socket) {
  const auth = (socket.handshake && socket.handshake.auth) || {};
  return auth.token ? String(auth.token) : null;
}

function isGroupConversation(conversation) {
  return Boolean(conversation && (conversation.is_group || String(conversation.wa_jid || conversation.wa_id || '').endsWith('@g.us')));
}

function usuarioTemAcessoConversa(user, conversation) {
  if (!user || !conversation) return false;
  if (user.cargo_nivel >= 3) return true; // admin
  if (isGroupConversation(conversation)) return true; // grupos compartilhados
  const sameDept = (
    conversation.departamento_id != null &&
    user.departamento_id != null &&
    String(conversation.departamento_id) === String(user.departamento_id)
  );
  const isAssigned = (
    conversation.assigned_user_id != null &&
    user.id != null &&
    String(conversation.assigned_user_id) === String(user.id)
  );
  if (user.cargo_nivel >= 2 && sameDept) return true; // supervisor
  if (isAssigned) return true; // responsável
  if (user.cargo_nivel === 1 && sameDept && (conversation.status === 'pendente' || conversation.status === 'em_triagem' || conversation.status === 'aguardando_resposta')) return true;
  return false;
}

/**
 * Emite um evento em tempo real apenas para sockets autenticados autorizados a ver a conversa.
 * Garante entrega instantânea mesmo se o socket ainda não concluiu join:conversation ou reconectou.
 * Retorna o número de sockets atingidos (ou -1 quando io não expõe sockets.sockets, ex.: mock de teste).
 */
function emitToAuthorizedSockets(io, conversation, event, payload) {
  if (!io || !conversation || !event || !payload) return -1;
  const connected = io.sockets && io.sockets.sockets;
  if (!connected || typeof connected.values !== 'function') return -1;

  let sent = 0;
  for (const socket of connected.values()) {
    if (!socket || !socket.user || typeof socket.emit !== 'function') continue;
    if (!usuarioTemAcessoConversa(socket.user, conversation)) continue;
    try {
      socket.emit(event, payload);
      sent += 1;
    } catch (err) {
      console.warn(`[socket] Falha ao emitir ${event} para socket:`, err && err.message ? err.message : err);
    }
  }
  return sent;
}

/**
 * Emite 'notification:message' apenas para sockets autenticados autorizados a ver a conversa.
 * Nunca realiza broadcast global irrestrito.
 */
function emitNotificationForConversation(io, conversation, payload) {
  const sent = emitToAuthorizedSockets(io, conversation, 'notification:message', payload);
  return sent < 0 ? 0 : sent;
}

function initSockets(io) {
  io.use(async (socket, next) => {
    try {
      const cookieToken = extrairCookie(socket, COOKIE_NAME);
      const bearerToken = extrairBearerToken(socket);
      const result = await verifyAuthToken({ cookieToken, bearerToken });
      if (!result.ok) {
        return next(new Error(result.error));
      }
      socket.user = result.user;
      return next();
    } catch (err) {
      console.error('[socket] Erro ao autenticar handshake:', err);
      return next(new Error('erro_interno'));
    }
  });

  io.on('connection', (socket) => {
    const u = socket.user;
    const activePresenceConvs = new Set();
    console.log(`[socket] conectado: ${u.email} (${u.cargo_nome}) id=${socket.id}`);

    socket.on('join:conversation', async (conversationId) => {
      try {
        if (conversationId === null || conversationId === undefined || conversationId === '') {
          socket.emit('erro', { codigo: 'não_encontrado', message: 'Conversa não encontrada' });
          return;
        }
        const { db } = getAuthDeps();
        const convId = String(conversationId);
        const c = await db.conversations.getById(convId);
        if (!c) {
          socket.emit('erro', { codigo: 'não_encontrado', message: 'Conversa não encontrada' });
          return;
        }
        if (!usuarioTemAcessoConversa(u, c)) {
          socket.emit('erro', { codigo: 'sem_permissao', message: 'Sem acesso a esta conversa' });
          return;
        }
        socket.join(convId);
        socket.emit('joined', { conversationId: c.id });
      } catch (err) {
        console.error('[socket] Erro ao entrar na conversa:', err);
        socket.emit('erro', { codigo: 'erro_interno', message: 'Erro ao entrar na conversa' });
      }
    });

    socket.on('leave:conversation', (conversationId) => {
      if (conversationId === null || conversationId === undefined || conversationId === '') return;
      const convId = String(conversationId);
      socket.leave(convId);
      if (activePresenceConvs.has(convId)) {
        activePresenceConvs.delete(convId);
        presence.stopPresence(convId).catch(() => {});
      }
    });

    socket.on('chat:presence', async (payload) => {
      try {
        if (!payload || payload.conversationId == null || payload.conversationId === '') return;
        const state = String(payload.state || '').trim();
        if (!presence.VALID_STATES.has(state)) return;

        const convId = String(payload.conversationId);
        const { db } = getAuthDeps();
        if (!db || !db.conversations) return;

        // Verifica permissão de envio de mensagens
        let canSend = Number(u && u.cargo_nivel) >= 3;
        if (!canSend && db.roles && typeof db.roles.getPermissions === 'function') {
          const perms = await db.roles.getPermissions(u.cargo_id);
          canSend = Array.isArray(perms) && perms.includes('messages.send');
        }
        if (!canSend) return;

        const c = await db.conversations.getById(convId);
        if (!c || !usuarioTemAcessoConversa(u, c)) return;
        if (!presence.isWhatsAppConversation(c)) return;

        if (state === 'paused') {
          activePresenceConvs.delete(convId);
          await presence.stopPresence(convId, { conversation: c, db });
        } else {
          activePresenceConvs.add(convId);
          await presence.setPresence({
            conversationId: convId,
            conversation: c,
            state,
            db,
          });
        }
      } catch (err) { /* best-effort */ }
    });

    socket.on('disconnect', () => {
      if (activePresenceConvs.size > 0) {
        for (const convId of activePresenceConvs) {
          presence.stopPresence(convId).catch(() => {});
        }
        activePresenceConvs.clear();
      }
      console.log(`[socket] desconectado: ${u.email} id=${socket.id}`);
    });
  });
}

initSockets.isGroupConversation = isGroupConversation;
initSockets.usuarioTemAcessoConversa = usuarioTemAcessoConversa;
initSockets.emitToAuthorizedSockets = emitToAuthorizedSockets;
initSockets.emitNotificationForConversation = emitNotificationForConversation;

module.exports = initSockets;
