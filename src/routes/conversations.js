'use strict';

/**
 * routes/conversations.js — Caixa compartilhada, atribuição, transferência, encerramento.
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const router = express.Router();
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const { UPLOAD_DIR } = require('../middleware/upload');
const aiAutoReply = require('../services/ai-auto-reply');
const reputationService = require('../services/reputation');
const slaMonitor = require('../services/sla-monitor');

let customUploadDir = null;
function setUploadDirForTest(dir) {
  customUploadDir = dir || null;
}

function extractSafeUploadFilename(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const withoutQuery = raw.split('?')[0].split('#')[0].trim();
  if (!withoutQuery) return null;

  let candidate = null;
  if (withoutQuery.startsWith('/api/uploads/')) {
    const tail = withoutQuery.slice('/api/uploads/'.length);
    if (!tail) return null;
    try {
      candidate = decodeURIComponent(tail);
    } catch (e) {
      return null;
    }
  } else if (path.isAbsolute(withoutQuery) || withoutQuery.startsWith('/')) {
    return null;
  } else {
    candidate = withoutQuery;
  }

  if (!candidate || candidate.includes('\0') || candidate.includes('..') || candidate.includes('/') || candidate.includes('\\')) {
    return null;
  }
  return candidate;
}

function removeMediaFilesBestEffort(mediaPaths) {
  if (!Array.isArray(mediaPaths) || mediaPaths.length === 0) return;
  const baseDir = path.resolve(customUploadDir || UPLOAD_DIR);
  const basePrefix = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  for (const raw of mediaPaths) {
    const filename = extractSafeUploadFilename(raw);
    if (!filename) continue;
    const resolved = path.resolve(baseDir, filename);
    if (path.dirname(resolved) !== baseDir || !resolved.startsWith(basePrefix)) continue;
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        fs.unlinkSync(resolved);
      }
    } catch (e) { /* best-effort */ }
  }
}

router.use(authenticate);

// GET /api/conversations/counts — contadores leves por canal em 1 única chamada (economia de leituras Firestore)
router.get('/counts', authorize('conversations.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const all = await db.conversations.listWithRelations({});
    const counts = { whatsapp: 0, instagram: 0, facebook: 0, olx: 0, total: 0 };
    for (const c of all) {
      if (!c || c.status === 'resolvida') continue;
      const unread = Math.max(0, Math.floor(Number(c.unread_count) || 0));
      if (unread <= 0) continue;
      const ch = getConvChannel(c);
      if (Object.prototype.hasOwnProperty.call(counts, ch)) {
        counts[ch] += unread;
      }
      counts.total += unread;
    }
    return res.json({ error: null, counts });
  } catch (err) {
    console.error('[conversations] Erro ao carregar contadores:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao carregar contadores' });
  }
});

function sameId(a, b) {
  return a != null && b != null && String(a) === String(b);
}

const VALID_CHANNELS = new Set(['whatsapp', 'instagram', 'facebook', 'olx']);

function getConvChannel(c) {
  const ch = String((c && c.channel) || '').trim().toLowerCase();
  return VALID_CHANNELS.has(ch) ? ch : 'whatsapp';
}

function isGroupConversation(c) {
  if (getConvChannel(c) !== 'whatsapp') return false;
  return Boolean(c && (c.is_group || String(c.wa_jid || c.wa_id || '').endsWith('@g.us')));
}

function getConversationDedupKeys(c) {
  const ch = getConvChannel(c);
  const keys = [];
  if (c && c.contact_id != null && String(c.contact_id).trim() !== '') {
    keys.push(`${ch}:cid:${String(c.contact_id).trim()}`);
  }
  if (ch === 'whatsapp' && c && !isGroupConversation(c)) {
    const rawTel = String(c.telefone || '').trim();
    const digits = rawTel.replace(/\D/g, '');
    if (digits.length >= 8 && digits.length <= 15) {
      keys.push(`whatsapp:tel:${digits}`);
    }
  }
  if (ch === 'instagram' && c && c.ig_user_id != null && String(c.ig_user_id).trim() !== '') {
    keys.push(`instagram:ig:${String(c.ig_user_id).trim()}`);
  }
  if (ch === 'facebook' && c && c.fb_psid != null && String(c.fb_psid).trim() !== '') {
    keys.push(`facebook:fb:${String(c.fb_psid).trim()}`);
  }
  if (ch === 'olx' && c && c.olx_chat_id != null && String(c.olx_chat_id).trim() !== '') {
    keys.push(`olx:olx:${String(c.olx_chat_id).trim()}`);
  }
  if (keys.length === 0 && c && c.id != null) {
    keys.push(`${ch}:conv:${String(c.id)}`);
  }
  return keys;
}

/**
 * Garante no máximo uma entrada por contato na Caixa de Atendimento / Grupos:
 * - Conversas abertas (status !== 'resolvida') têm prioridade sobre 'resolvida'.
 * - Dentro do mesmo grupo, prevalece a mais recente (ultimo_atendimento_em DESC).
 */
function deduplicarConversasPorContato(rows) {
  if (!Array.isArray(rows) || rows.length <= 1) return rows || [];
  const ranked = [...rows].sort((a, b) => {
    const aOpen = a && a.status !== 'resolvida' ? 1 : 0;
    const bOpen = b && b.status !== 'resolvida' ? 1 : 0;
    if (aOpen !== bOpen) return bOpen - aOpen;
    return Number((b && (b.ultimo_atendimento_em || b.criado_em)) || 0)
      - Number((a && (a.ultimo_atendimento_em || a.criado_em)) || 0);
  });

  const seenKeys = new Set();
  const kept = [];
  for (const row of ranked) {
    const keys = getConversationDedupKeys(row);
    if (keys.some((k) => seenKeys.has(k))) continue;
    keys.forEach((k) => seenKeys.add(k));
    kept.push(row);
  }

  return kept.sort((a, b) => (
    Number((b && (b.ultimo_atendimento_em || b.criado_em)) || 0)
    - Number((a && (a.ultimo_atendimento_em || a.criado_em)) || 0)
  ));
}

/** Verifica se o usuário pode ver uma conversa (regra de visibilidade). */
function podeVerConversa(user, conversation) {
  if (user.cargo_nivel >= 3) return true; // admin
  if (isGroupConversation(conversation)) return true; // grupos compartilhados
  if (user.cargo_nivel >= 2 && sameId(conversation.departamento_id, user.departamento_id)) return true; // supervisor do depto
  if (sameId(conversation.assigned_user_id, user.id)) return true; // responsável
  // atendente vê pendentes, em triagem ou aguardando resposta do seu departamento (caixa compartilhada)
  if (user.cargo_nivel === 1 && sameId(conversation.departamento_id, user.departamento_id) && (conversation.status === 'pendente' || conversation.status === 'em_triagem' || conversation.status === 'aguardando_resposta')) return true;
  return false;
}

/** Verifica se o usuário pode atribuir/transferir uma conversa. */
function podeGerirAtribuicao(user, conversation) {
  if (user.cargo_nivel >= 3) return true;
  if (user.cargo_nivel >= 2 && sameId(conversation.departamento_id, user.departamento_id)) return true;
  // atendente pode assumir conversa pendente/em triagem/aguardando resposta do seu departamento ou transferir sua própria conversa
  if (user.cargo_nivel === 1 && sameId(conversation.assigned_user_id, user.id)) return true;
  const unassigned = conversation.assigned_user_id == null || conversation.assigned_user_id === '';
  if (user.cargo_nivel === 1 && unassigned && sameId(conversation.departamento_id, user.departamento_id) && (conversation.status === 'pendente' || conversation.status === 'em_triagem' || conversation.status === 'aguardando_resposta')) return true;
  return false;
}

// GET /api/conversations  (?tipo=atendimento [padrão WA] | grupos | instagram | facebook | olx | todos, ?channel=...)
router.get('/', authorize('conversations.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const { status, departamento } = req.query;
    const rawChannel = req.query.channel ? String(req.query.channel).trim().toLowerCase() : '';
    const tipo = String(req.query.tipo || (VALID_CHANNELS.has(rawChannel) && rawChannel !== 'whatsapp' ? rawChannel : 'atendimento')).toLowerCase();

    let rows = await db.conversations.listWithRelations({ status, departamento });
    if (rawChannel && VALID_CHANNELS.has(rawChannel) && rawChannel !== 'whatsapp') {
      rows = rows.filter((c) => getConvChannel(c) === rawChannel);
    } else if (tipo === 'instagram' || tipo === 'facebook' || tipo === 'olx') {
      rows = rows.filter((c) => getConvChannel(c) === tipo);
    } else if (tipo === 'grupos') {
      rows = rows.filter((c) => isGroupConversation(c));
    } else if (tipo !== 'todos') {
      rows = rows.filter((c) => !isGroupConversation(c) && getConvChannel(c) === 'whatsapp');
    }
    // Aplica regra de visibilidade no backend (ocultar botões não basta)
    rows = rows.filter((c) => podeVerConversa(req.user, c));
    if (tipo !== 'todos' && String(req.query.incluir_historico || '') !== '1') {
      rows = deduplicarConversasPorContato(rows);
    }
    return res.json({ error: null, conversations: rows });
  } catch (err) {
    console.error('[conversations] Erro ao listar conversas:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar conversas' });
  }
});

/** Abre conversa aberta existente ou cria uma nova para o contato informado (individual ou grupo). */
async function openOrCreateConversationForContact(req, rawContactId, { requireGroup = false } = {}) {
  const { db } = getAuthDeps();
  const contactId = rawContactId != null ? String(rawContactId).trim() : '';
  if (!contactId) {
    return {
      status: 400,
      body: { error: 'contact_id_obrigatorio', message: 'Informe contact_id do contato ou grupo.' },
    };
  }
  const contact = await db.contacts.getById(contactId);
  if (!contact) {
    return {
      status: 404,
      body: { error: 'nao_encontrado', message: requireGroup ? 'Grupo não encontrado' : 'Contato não encontrado' },
    };
  }
  const isGroup = isGroupConversation(contact);
  if (requireGroup && !isGroup) {
    return {
      status: 400,
      body: { error: 'nao_e_grupo', message: 'O contato informado não é um grupo do WhatsApp.' },
    };
  }

  let conv = await db.conversations.findOpenByContactId(contact.id);
  let created = false;

  if (conv) {
    if (!podeVerConversa(req.user, conv)) {
      return {
        status: 403,
        body: {
          error: 'sem_permissao',
          message: 'Esta conversa está em atendimento em outro setor ou com outro atendente.',
        },
      };
    }

    // Conversa individual pendente/em triagem sem responsável: assume automaticamente para quem clicou em "Enviar mensagem",
    // EXCETO quando o modo automático manual (absoluto) está ativo na conversa.
    const isUnassigned = conv.assigned_user_id == null || conv.assigned_user_id === '';
    const isManualAuto = Boolean(conv.ai_auto_reply && conv.ai_auto_reply_manual);
    if (!isGroup && !isManualAuto && isUnassigned && (conv.status === 'pendente' || conv.status === 'em_triagem' || conv.status === 'aguardando_resposta')) {
      aiAutoReply.cancelAutoReply(conv.id, global.__io || null);
      aiAutoReply.cancelInactivityFarewell(conv.id);
      const assigned = typeof db.conversations.assignTransactional === 'function'
        ? await db.conversations.assignTransactional(conv.id, req.user.id, 'assumir', { requireUnassignedPending: true })
        : await db.conversations.update(conv.id, {
          assigned_user_id: req.user.id,
          status: 'em_atendimento',
          bot_paused: true,
          ai_auto_reply: false,
          ai_auto_reply_manual: false,
          ai_auto_reply_activated_at: null,
          ai_auto_reply_last_activity_at: null,
          triage_state: null,
          ultimo_atendimento_em: Date.now(),
        });

      if (assigned && assigned._assignConflict) {
        const { _assignConflict, ...currentConv } = assigned;
        void _assignConflict;
        if (!podeVerConversa(req.user, currentConv)) {
          return {
            status: 403,
            body: {
              error: 'sem_permissao',
              message: 'Esta conversa está em atendimento em outro setor ou com outro atendente.',
            },
          };
        }
        conv = currentConv;
      } else {
        if (assigned) conv = assigned;

        try {
          await db.auditLogs.create({
            user_id: req.user.id,
            action: 'ASSIGN_CONVERSATION',
            entity: 'conversations',
            entity_id: String(conv.id),
            details: JSON.stringify({ acao: 'assumir', assigned_user_id: req.user.id, origem: 'contatos_open' }),
            ip: req.ip,
            created_at: Date.now(),
          });
        } catch (e) { /* best-effort */ }

        if (global.__io) {
          const assignPayload = {
            conversationId: String(conv.id),
            assigned_user_id: conv.assigned_user_id,
            status: conv.status || 'em_atendimento',
            bot_paused: true,
            triage_state: null,
            triage_active: false,
          };
          global.__io.to(String(conv.id)).emit('conversation:assigned', assignPayload);
          global.__io.emit('conversation:assigned', assignPayload);
        }
      }
    }
  } else {
    const now = Date.now();
    const defaultDeptId = await db.departments.getDefaultId();
    const deptId = isGroup
      ? (contact.departamento_id || defaultDeptId)
      : (req.user.cargo_nivel >= 3
        ? (contact.departamento_id || req.user.departamento_id || defaultDeptId)
        : (req.user.departamento_id || contact.departamento_id || defaultDeptId));

    conv = await db.conversations.create({
      contact_id: contact.id,
      departamento_id: deptId,
      assigned_user_id: isGroup ? null : req.user.id,
      status: isGroup ? 'pendente' : 'em_atendimento',
      is_group: isGroup,
      bot_paused: true,
      ultimo_atendimento_em: now,
      criado_em: now,
    });
    created = true;

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'OPEN_CONVERSATION',
        entity: 'conversations',
        entity_id: String(conv.id),
        details: JSON.stringify({ contact_id: contact.id, is_group: isGroup, departamento_id: deptId }),
        ip: req.ip,
        created_at: now,
      });
    } catch (e) { /* best-effort */ }

    if (global.__io) {
      global.__io.emit(isGroup ? 'group:updated' : 'conversation:new', {
        conversation: { ...conv, is_group: isGroup },
      });
    }
  }

  const full = (typeof db.conversations.getByIdWithRelations === 'function'
    ? await db.conversations.getByIdWithRelations(conv.id)
    : null) || {
    ...conv,
    is_group: isGroup,
    wa_id: contact.wa_id,
    wa_jid: contact.wa_jid || contact.wa_id,
    telefone: contact.telefone || '',
    contato_nome: contact.nome || (isGroup ? (contact.group_subject || 'Grupo do WhatsApp') : ''),
    group_subject: isGroup ? (contact.group_subject || contact.nome || 'Grupo do WhatsApp') : null,
    participants_count: isGroup ? (contact.participants_count ?? null) : null,
    contato_is_business: Boolean(contact.is_business),
    contato_business_name: contact.business_name || null,
  };

  return {
    status: 200,
    body: { error: null, conversation: { ...full, is_group: isGroup }, created },
  };
}

// POST /api/conversations/open  (abre conversa aberta ou inicia nova conversa com contato individual ou grupo)
router.post('/open', authorize('conversations.view'), async (req, res) => {
  try {
    const result = await openOrCreateConversationForContact(req, req.body && req.body.contact_id, { requireGroup: false });
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error('[conversations] Erro ao abrir conversa:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao abrir conversa' });
  }
});

// POST /api/conversations/group  (abre ou cria a conversa de um grupo sincronizado)
router.post('/group', authorize('conversations.view'), async (req, res) => {
  try {
    const result = await openOrCreateConversationForContact(req, req.body && req.body.contact_id, { requireGroup: true });
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error('[conversations] Erro ao abrir grupo:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao abrir conversa do grupo' });
  }
});

// GET /api/conversations/:id
router.get('/:id', authorize('conversations.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const c = await db.conversations.getByIdWithRelations(id);
    if (!c) return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });
    if (!podeVerConversa(req.user, c)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Sem acesso a esta conversa' });
    }
    return res.json({ error: null, conversation: c });
  } catch (err) {
    console.error('[conversations] Erro ao buscar conversa:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao buscar conversa' });
  }
});

// POST /api/conversations/:id/read  (marca mensagens da conversa como visualizadas)
router.post('/:id/read', authorize('conversations.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const c = await db.conversations.getById(id);
    if (!c) return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });
    if (!podeVerConversa(req.user, c)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Sem acesso a esta conversa' });
    }
    if (Number(c.unread_count) > 0 && typeof db.conversations.update === 'function') {
      await db.conversations.update(id, { unread_count: 0 });
    }
    if (global.__io) {
      const payload = { conversationId: id, unread_count: 0 };
      global.__io.to(id).emit('conversation:read', payload);
      global.__io.emit('conversation:read', payload);
    }
    return res.json({ error: null, conversationId: id, unread_count: 0 });
  } catch (err) {
    console.error('[conversations] Erro ao marcar conversa como lida:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao marcar conversa como lida' });
  }
});

/** Lógica central de atribuição/transferência (usada por assign e transfer). */
async function handleAssign(rawId, assigned_user_id, req, res) {
  const { db } = getAuthDeps();
  const id = String(rawId);
  const c = await db.conversations.getById(id);
  if (!c) return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });
  if (!podeGerirAtribuicao(req.user, c)) {
    return res.status(403).json({ error: 'sem_permissao', message: 'Não pode atribuir esta conversa' });
  }

  const alvo = (assigned_user_id !== undefined && assigned_user_id !== null && String(assigned_user_id).trim() !== '')
    ? String(assigned_user_id).trim()
    : String(req.user.id);

  // se atendente tentando atribuir a outro, exige conversations.transfer
  if (alvo !== String(req.user.id) && req.user.cargo_nivel === 1) {
    const perms = await db.roles.getPermissions(req.user.cargo_id);
    if (!Array.isArray(perms) || !perms.includes('conversations.transfer')) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Somente administrador/supervisor pode atribuir a outro atendente' });
    }
  }

  const antes = c.assigned_user_id ?? null;
  const acao = (antes === null || antes === '') ? 'assumir' : 'transferir';
  aiAutoReply.cancelAutoReply(id, global.__io || null);
  aiAutoReply.cancelInactivityFarewell(id);
  slaMonitor.untrackConversation(id);
  const atualizada = await db.conversations.assignTransactional(id, alvo, acao);
  if (!atualizada) {
    return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });
  }

  let assignedUserNome = null;
  if (String(alvo) === String(req.user.id)) {
    assignedUserNome = req.user.nome || null;
  } else if (db.users && typeof db.users.getById === 'function') {
    try {
      const targetUser = await db.users.getById(alvo);
      assignedUserNome = targetUser ? (targetUser.nome || null) : null;
    } catch (e) { /* ignora */ }
  }

  try {
    await db.auditLogs.create({
      user_id: req.user.id,
      action: acao === 'assumir' ? 'ASSIGN_CONVERSATION' : 'TRANSFER_CONVERSATION',
      entity: 'conversations',
      entity_id: id,
      details: JSON.stringify({ antes, depois: alvo }),
      ip: req.ip,
      created_at: Date.now(),
    });
  } catch (e) { /* ignora */ }

  if (global.__io) {
    const payload = { conversationId: id, assigned_user_id: alvo, status: atualizada.status };
    global.__io.emit('conversation:assigned', payload);
    global.__io.to(id).emit('conversation:assigned', payload);
  }

  return res.json({ error: null, conversation: { ...atualizada, assigned_user_nome: assignedUserNome } });
}

// POST /api/conversations/:id/assign  (assume/atribuir responsável)
router.post('/:id/assign', authorize('conversations.assign'), async (req, res) => {
  try {
    return await handleAssign(String(req.params.id), req.body && req.body.assigned_user_id, req, res);
  } catch (err) {
    console.error('[conversations] Erro ao atribuir conversa:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao atribuir conversa' });
  }
});

// POST /api/conversations/:id/transfer  (transferência explícita para outro atendente)
router.post('/:id/transfer', authorize('conversations.transfer'), async (req, res) => {
  try {
    return await handleAssign(String(req.params.id), req.body && req.body.assigned_user_id, req, res);
  } catch (err) {
    console.error('[conversations] Erro ao transferir conversa:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao transferir conversa' });
  }
});

// POST /api/conversations/:id/close  (encerrar)
router.post('/:id/close', authorize('conversations.close'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const c = await db.conversations.getById(id);
    if (!c) return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });
    if (!podeGerirAtribuicao(req.user, c)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Não pode encerrar esta conversa' });
    }

    const now = Date.now();
    aiAutoReply.cancelAutoReply(id, global.__io || null);
    aiAutoReply.cancelInactivityFarewell(id);
    slaMonitor.untrackConversation(id);
    await db.conversations.update(id, {
      status: 'resolvida',
      fechado_em: now,
      ultimo_atendimento_em: now,
      triage_state: null,
      bot_paused: false,
      ai_auto_reply: false,
      ai_auto_reply_manual: false,
      ai_auto_reply_activated_at: null,
      ai_auto_reply_last_activity_at: null,
    });

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'CLOSE_CONVERSATION',
        entity: 'conversations',
        entity_id: id,
        details: null,
        ip: req.ip,
        created_at: now,
      });
    } catch (e) { /* ignora */ }

    if (global.__io) {
      const payload = { conversationId: id, status: 'resolvida' };
      global.__io.emit('conversation:status_changed', payload);
      global.__io.to(id).emit('conversation:status_changed', payload);
    }

    // Dispara avaliação de reputação em segundo plano (assíncrona, econômica em tokens/Firestore)
    setImmediate(() => {
      reputationService.evaluateClosedConversation({
        conversation: { ...c, status: 'resolvida', fechado_em: now },
        closedBy: req.user,
        db,
        io: global.__io || null,
      }).catch((err) => {
        console.warn('[reputation] Falha ao avaliar conversa encerrada:', err && err.message ? err.message : err);
      });
    });

    return res.json({ error: null, message: 'Conversa encerrada' });
  } catch (err) {
    console.error('[conversations] Erro ao encerrar conversa:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao encerrar conversa' });
  }
});

// POST /api/conversations/:id/reopen  (reabrir)
router.post('/:id/reopen', authorize('conversations.close'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const c = await db.conversations.getById(id);
    if (!c) return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });
    if (!podeGerirAtribuicao(req.user, c)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Não pode reabrir esta conversa' });
    }

    const now = Date.now();
    aiAutoReply.cancelAutoReply(id, global.__io || null);
    aiAutoReply.cancelInactivityFarewell(id);
    await db.conversations.update(id, {
      status: 'pendente',
      assigned_user_id: null,
      ai_auto_reply: false,
      ai_auto_reply_manual: false,
      ai_auto_reply_activated_at: null,
      ai_auto_reply_last_activity_at: null,
      triage_state: null,
      fechado_em: null,
      ultimo_atendimento_em: now,
    });
    slaMonitor.trackConversation({
      ...c,
      status: 'pendente',
      assigned_user_id: null,
      ai_auto_reply: false,
      ultimo_atendimento_em: now,
    });

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'REOPEN_CONVERSATION',
        entity: 'conversations',
        entity_id: id,
        details: null,
        ip: req.ip,
        created_at: now,
      });
    } catch (e) { /* ignora */ }

    if (global.__io) {
      const payload = { conversationId: id, status: 'pendente' };
      global.__io.emit('conversation:status_changed', payload);
      global.__io.to(id).emit('conversation:status_changed', payload);
    }

    return res.json({ error: null, message: 'Conversa reaberta' });
  } catch (err) {
    console.error('[conversations] Erro ao reabrir conversa:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao reabrir conversa' });
  }
});

// POST /api/conversations/:id/department  (transferência manual para outro departamento)
router.post('/:id/department', authorize('conversations.transfer'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const c = await db.conversations.getById(id);
    if (!c) return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });
    if (!podeGerirAtribuicao(req.user, c)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Não pode transferir o departamento desta conversa' });
    }

    const departamentoId = req.body && req.body.departamento_id != null ? String(req.body.departamento_id).trim() : '';
    if (!departamentoId) {
      return res.status(400).json({ error: 'departamento_obrigatorio', message: 'Informe o departamento de destino' });
    }
    const dept = await db.departments.getById(departamentoId);
    if (!dept) {
      return res.status(400).json({ error: 'departamento_invalido', message: 'Departamento de destino não encontrado' });
    }

    const now = Date.now();
    const antesDept = c.departamento_id || null;
    const preserveManualAuto = Boolean(c.ai_auto_reply && c.ai_auto_reply_manual);
    if (!preserveManualAuto) {
      aiAutoReply.cancelAutoReply(id, global.__io || null);
      aiAutoReply.cancelInactivityFarewell(id);
    }
    const nextStatus = preserveManualAuto ? 'em_triagem' : 'pendente';
    const atualizada = await db.conversations.update(id, {
      departamento_id: String(dept.id),
      assigned_user_id: null,
      status: nextStatus,
      triage_state: null,
      ai_auto_reply: preserveManualAuto,
      ai_auto_reply_manual: preserveManualAuto,
      ...(!preserveManualAuto ? { ai_auto_reply_activated_at: null, ai_auto_reply_last_activity_at: null } : {}),
      bot_paused: true,
      ultimo_atendimento_em: now,
    });

    try {
      if (typeof db.conversations.addHistory === 'function') {
        await db.conversations.addHistory({
          conversation_id: id,
          user_id: req.user.id,
          action: 'transferir_departamento',
          criado_em: now,
        });
      }
    } catch (e) { /* ignora */ }

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'CHANGE_DEPARTMENT',
        entity: 'conversations',
        entity_id: id,
        details: JSON.stringify({ antes: antesDept, depois: dept.id, antes_responsavel: c.assigned_user_id || null }),
        ip: req.ip,
        created_at: now,
      });
    } catch (e) { /* ignora */ }

    if (global.__io) {
      const payload = {
        conversationId: id,
        departamento_id: String(dept.id),
        departamento_nome: dept.nome,
        assigned_user_id: null,
        assigned_user_nome: null,
        status: nextStatus,
        bot_paused: true,
        ai_auto_reply: preserveManualAuto,
        ai_auto_reply_manual: preserveManualAuto,
        triage_source: preserveManualAuto ? 'ia' : null,
        triage_active: false,
      };
      global.__io.emit('conversation:updated', payload);
      global.__io.to(id).emit('conversation:updated', payload);
    }

    return res.json({ error: null, conversation: { ...atualizada, departamento_nome: dept.nome } });
  } catch (err) {
    console.error('[conversations] Erro ao transferir departamento:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao transferir departamento' });
  }
});

// POST /api/conversations/:id/bot  (pausar/retomar automações na conversa)
router.post('/:id/bot', authorize('conversations.transfer'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const c = await db.conversations.getById(id);
    if (!c) return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });
    if (!podeGerirAtribuicao(req.user, c)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Não pode alterar o bot desta conversa' });
    }

    if (!req.body || typeof req.body.paused !== 'boolean') {
      return res.status(400).json({
        error: 'dados_invalidos',
        message: 'Informe o campo booleano "paused".',
      });
    }
    const paused = req.body.paused;
    if (!paused) {
      const isAssigned = (c.assigned_user_id != null && c.assigned_user_id !== '') || c.status === 'em_atendimento';
      if (isAssigned) {
        return res.status(400).json({
          error: 'conversa_atribuida',
          message: 'Não é possível retomar automações enquanto a conversa estiver atribuída a um atendente.',
        });
      }
    }

    const hasAgent = c.assigned_user_id != null && String(c.assigned_user_id).trim() !== '';
    const leaveTriageStatus = paused && !hasAgent && !c.ai_auto_reply && c.status === 'em_triagem'
      ? { status: 'pendente' }
      : {};
    const patch = paused ? { bot_paused: true, triage_state: null, ...leaveTriageStatus } : { bot_paused: false };
    const atualizada = await db.conversations.update(id, patch);

    if (global.__io) {
      const payload = {
        conversationId: id,
        departamento_id: atualizada.departamento_id || null,
        assigned_user_id: atualizada.assigned_user_id ?? null,
        status: atualizada.status,
        bot_paused: Boolean(atualizada.bot_paused),
        triage_active: Boolean(atualizada.triage_state && atualizada.triage_state.active),
      };
      global.__io.emit('conversation:updated', payload);
      global.__io.to(id).emit('conversation:updated', payload);
    }

    return res.json({ error: null, conversation: atualizada });
  } catch (err) {
    console.error('[conversations] Erro ao alterar pausa do bot:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao alterar estado do bot' });
  }
});

// DELETE /api/conversations/:id  (exclusão em cascata de mensagens/histórico preservando o contato;
// por padrão apaga todas as conversas do mesmo contato/tipo para evitar ressurgimento de antigas resolvidas na Caixa;
// passe ?escopo=unica para apagar somente o documento informado)
router.delete('/:id', authorize('conversations.delete'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const c = await db.conversations.getById(id);
    if (!c) return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });
    if (!podeGerirAtribuicao(req.user, c)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Não pode excluir esta conversa' });
    }

    const singleOnly = String(req.query.escopo || '').toLowerCase() === 'unica';
    const targetIsGroup = isGroupConversation(c);
    const targetChannel = getConvChannel(c);
    let targets = [c];
    if (!singleOnly && c.contact_id != null && String(c.contact_id).trim() !== '' && typeof db.conversations.listByContactId === 'function') {
      const siblings = await db.conversations.listByContactId(c.contact_id);
      const seen = new Set([id]);
      for (const s of (siblings || [])) {
        if (!s || s.id == null) continue;
        const sid = String(s.id);
        if (seen.has(sid)) continue;
        if (isGroupConversation(s) !== targetIsGroup) continue;
        if (getConvChannel(s) !== targetChannel) continue;
        if (!podeGerirAtribuicao(req.user, s)) continue;
        seen.add(sid);
        targets.push(s);
      }
    }

    const deletedIds = [];
    const allMediaPaths = [];
    let totalMessages = 0;
    let totalHistory = 0;

    for (const target of targets) {
      const tid = String(target.id);
      aiAutoReply.cancelAutoReply(tid, global.__io || null);
      aiAutoReply.cancelInactivityFarewell(tid);
      const result = await db.conversations.removeCascade(tid);
      if (!result) continue;
      deletedIds.push(tid);
      totalMessages += Number(result.deleted_messages) || 0;
      totalHistory += Number(result.deleted_history) || 0;
      if (Array.isArray(result.media_paths) && result.media_paths.length) {
        allMediaPaths.push(...result.media_paths);
      }
    }

    if (deletedIds.length === 0) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });
    }

    removeMediaFilesBestEffort(allMediaPaths);

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'DELETE_CONVERSATION',
        entity: 'conversations',
        entity_id: id,
        details: JSON.stringify({
          contact_id: c.contact_id || null,
          deleted_conversations: deletedIds.length,
          deleted_ids: deletedIds,
          deleted_messages: totalMessages,
          deleted_history: totalHistory,
        }),
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora */ }

    if (global.__io) {
      const payload = { conversationId: id, deletedIds, contactId: c.contact_id || null };
      global.__io.emit('conversation:deleted', payload);
      for (const tid of deletedIds) {
        global.__io.to(tid).emit('conversation:deleted', { conversationId: tid, deletedIds, contactId: c.contact_id || null });
      }
    }

    return res.json({
      error: null,
      message: 'Conversa excluída com sucesso',
      deleted_conversations: deletedIds.length,
      deleted_ids: deletedIds,
      deleted_messages: totalMessages,
    });
  } catch (err) {
    console.error('[conversations] Erro ao excluir conversa:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao excluir conversa' });
  }
});

// GET /api/conversations/:id/history  (histórico de responsáveis)
router.get('/:id/history', authorize('conversations.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const c = await db.conversations.getById(id);
    if (!c) return res.status(404).json({ error: 'não_encontrado', message: 'Conversa não encontrada' });
    if (!podeVerConversa(req.user, c)) {
      return res.status(403).json({ error: 'sem_permissao', message: 'Sem acesso a esta conversa' });
    }
    const rows = await db.conversations.getHistoryWithUsers(id);
    return res.json({ error: null, history: rows });
  } catch (err) {
    console.error('[conversations] Erro ao buscar histórico:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao buscar histórico' });
  }
});

router.setUploadDirForTest = setUploadDirForTest;

module.exports = router;
