'use strict';

/**
 * routes/contacts.js — Contatos e importação de histórico (.txt).
 */

const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const { upload } = require('../middleware/upload');
const wa = require('../wa');
const channels = require('../channels');
const { computeContactEngagement } = require('../utils/contact-engagement');

const DEFAULT_AVATAR_DIR = path.join(__dirname, '..', '..', 'data', 'avatars');
const AVATAR_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 horas
const AVATAR_MISS_TTL_MS = 15 * 60 * 1000; // 15 minutos para contatos sem foto / privacidade

let avatarOptionsOverride = null;
const avatarMissCache = new Map();

function getAvatarDir() {
  const dir = (avatarOptionsOverride && avatarOptionsOverride.avatarDir) || DEFAULT_AVATAR_DIR;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getAvatarCachePath(contactId) {
  const hash = crypto.createHash('sha1').update(String(contactId)).digest('hex');
  return path.join(getAvatarDir(), `${hash}.jpg`);
}

function setAvatarOptionsForTest(opts) {
  avatarOptionsOverride = opts || null;
  avatarMissCache.clear();
}

router.use(authenticate);

function isChannelOrBroadcast(c) {
  const raw = String((c && (c.wa_jid || c.wa_id)) || '');
  return raw === 'status@broadcast' || raw.endsWith('@newsletter') || raw.endsWith('@broadcast');
}

function isGroupContact(c) {
  return Boolean(c && (c.is_group || String(c.wa_jid || c.wa_id || '').endsWith('@g.us')));
}

function deduplicateGroupContacts(rows) {
  if (!Array.isArray(rows) || rows.length <= 1) return rows || [];
  const byGroupKey = new Map();
  const out = [];

  for (const c of rows) {
    if (!isGroupContact(c)) {
      out.push(c);
      continue;
    }
    const key = String(c.wa_jid || c.wa_id || c.id || '').trim().toLowerCase();
    if (!key) {
      out.push(c);
      continue;
    }
    const existing = byGroupKey.get(key);
    if (!existing) {
      byGroupKey.set(key, c);
      continue;
    }
    // Prefere o registro mais rico/recente (com anotações, nome real, participantes ou atualizado_em maior)
    const score = (item) => (
      (item.anotacoes ? 40 : 0)
      + (item.avatar_updated_at ? 20 : 0)
      + (item.participants_count != null ? 15 : 0)
      + (item.group_subject && item.group_subject !== 'Grupo do WhatsApp' ? 10 : 0)
    );
    const sCur = score(c);
    const sPrev = score(existing);
    if (sCur > sPrev || (sCur === sPrev && Number(c.atualizado_em || c.criado_em || 0) > Number(existing.atualizado_em || existing.criado_em || 0))) {
      byGroupKey.set(key, c);
    }
  }

  for (const g of byGroupKey.values()) {
    out.push(g);
  }
  return out;
}

// GET /api/contacts  (?tipo=todos [padrão] | individual | grupos, ?channel=whatsapp|instagram)
router.get('/', authorize('contacts.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const tipo = String(req.query.tipo || 'todos').toLowerCase();
    const channelFilter = req.query.channel ? String(req.query.channel).trim().toLowerCase() : '';
    let rows = await db.contacts.listWithDepartments();
    rows = rows.filter((c) => !isChannelOrBroadcast(c));
    rows = deduplicateGroupContacts(rows);
    if (['whatsapp', 'instagram', 'facebook', 'olx'].includes(channelFilter)) {
      rows = rows.filter((c) => channels.normalizeChannel(c.channel) === channelFilter);
    }
    if (tipo === 'grupos') {
      rows = rows.filter((c) => isGroupContact(c));
    } else if (tipo === 'individual') {
      rows = rows.filter((c) => !isGroupContact(c));
    }
    return res.json({ error: null, contacts: rows });
  } catch (err) {
    console.error('[contacts] Erro ao listar contatos:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao listar contatos' });
  }
});

// POST /api/contacts/sync-whatsapp — sincroniza grupos participantes e nomes Business sob demanda
router.post('/sync-whatsapp', authorize('contacts.view'), async (req, res) => {
  try {
    if (typeof wa.syncGroupsAndBusinessContacts !== 'function') {
      return res.json({ error: null, syncedGroups: 0, updatedBusinessContacts: 0 });
    }
    const result = await wa.syncGroupsAndBusinessContacts(true);
    return res.json({ error: null, ...result });
  } catch (err) {
    console.error('[contacts] Erro ao sincronizar WhatsApp:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao sincronizar contatos e grupos do WhatsApp' });
  }
});

// GET /api/contacts/:id/engagement — gráfico de sessões de acesso e nível de engajamento
router.get('/:id/engagement', authorize('contacts.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const contact = await db.contacts.getById(id);
    if (!contact) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Contato não encontrado' });
    }

    const convs = typeof db.conversations.listByContactId === 'function'
      ? await db.conversations.listByContactId(contact.id)
      : [];
    const convIds = convs.map((c) => c.id).filter(Boolean);

    let incomingMessages = [];
    if (convIds.length > 0 && typeof db.messages.listIncomingByConversationIds === 'function') {
      incomingMessages = await db.messages.listIncomingByConversationIds(convIds);
    }

    const engagement = computeContactEngagement({ messages: incomingMessages });
    return res.json({
      error: null,
      contact_id: contact.id,
      engagement,
    });
  } catch (err) {
    console.error('[contacts] Erro ao calcular engajamento do contato:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao calcular engajamento do contato' });
  }
});

// GET /api/contacts/:id/avatar — foto de perfil do WhatsApp com cache em disco
router.get('/:id/avatar', authorize('contacts.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const contact = await db.contacts.getById(id);
    if (!contact) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Contato não encontrado' });
    }

    const cachePath = getAvatarCachePath(contact.id);
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const now = Date.now();

    let hasCache = false;
    let cacheFresh = false;
    if (fs.existsSync(cachePath)) {
      hasCache = true;
      try {
        const stat = fs.statSync(cachePath);
        cacheFresh = !forceRefresh && (now - stat.mtimeMs) < AVATAR_CACHE_TTL_MS;
      } catch (e) { /* ignora */ }
    }

    if (hasCache && cacheFresh) {
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.type('image/jpeg');
      return res.sendFile(cachePath);
    }

    const isWaConnected = avatarOptionsOverride && typeof avatarOptionsOverride.isWaConnected === 'function'
      ? avatarOptionsOverride.isWaConnected
      : () => wa.isConnected();
    const fetchAvatarBuffer = avatarOptionsOverride && typeof avatarOptionsOverride.fetchAvatarBuffer === 'function'
      ? avatarOptionsOverride.fetchAvatarBuffer
      : (jid) => wa.fetchProfilePictureBuffer(jid);

    const missAt = avatarMissCache.get(contact.id);
    const inMissCooldown = !forceRefresh && missAt && (now - missAt) < AVATAR_MISS_TTL_MS;
    const contactChannel = channels.normalizeChannel(contact.channel);
    const isExternalChannel = contactChannel !== 'whatsapp';

    if (isExternalChannel && contact.avatar_url && !inMissCooldown) {
      try {
        const fetched = await channels.fetchAvatarBuffer({ channel: contactChannel, contato: contact });
        if (fetched && Buffer.isBuffer(fetched.buffer) && fetched.buffer.length > 0) {
          fs.writeFileSync(cachePath, fetched.buffer);
          avatarMissCache.delete(contact.id);
          try {
            await db.contacts.update(contact.id, { has_avatar: true, avatar_updated_at: now });
          } catch (e) { /* ignora */ }
          res.setHeader('Cache-Control', 'private, max-age=3600');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.type(fetched.contentType || 'image/jpeg');
          return res.send(fetched.buffer);
        }
        avatarMissCache.set(contact.id, now);
      } catch (e) {
        avatarMissCache.set(contact.id, now);
      }
    }

    const jid = contact.wa_jid || contact.wa_id || null;

    if (!isExternalChannel && jid && isWaConnected() && !inMissCooldown) {
      try {
        const fetched = await fetchAvatarBuffer(jid);
        if (fetched && Buffer.isBuffer(fetched.buffer) && fetched.buffer.length > 0) {
          fs.writeFileSync(cachePath, fetched.buffer);
          avatarMissCache.delete(contact.id);
          try {
            const patch = { has_avatar: true, avatar_updated_at: now };
            if (!contact.wa_jid && fetched.resolvedJid) {
              patch.wa_jid = fetched.resolvedJid;
            }
            await db.contacts.update(contact.id, patch);
          } catch (e) { /* ignora */ }
          res.setHeader('Cache-Control', 'private, max-age=3600');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.type(fetched.contentType || 'image/jpeg');
          return res.send(fetched.buffer);
        }
        avatarMissCache.set(contact.id, now);
      } catch (e) {
        avatarMissCache.set(contact.id, now);
      }
    }

    if (hasCache) {
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.type('image/jpeg');
      return res.sendFile(cachePath);
    }

    return res.status(404).json({ error: 'sem_foto', message: 'Contato sem foto de perfil disponível' });
  } catch (err) {
    console.error('[contacts] Erro ao buscar avatar:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao buscar foto de perfil' });
  }
});

// GET /api/contacts/:id
router.get('/:id', authorize('contacts.view'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const c = await db.contacts.getById(String(req.params.id));
    if (!c) return res.status(404).json({ error: 'não_encontrado', message: 'Contato não encontrado' });
    return res.json({ error: null, contact: c });
  } catch (err) {
    console.error('[contacts] Erro ao buscar contato:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao buscar contato' });
  }
});

// PUT /api/contacts/:id — atualização parcial de perfil do cliente e anotações internas
router.put('/:id', authorize('contacts.edit'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const id = String(req.params.id);
    const body = req.body || {};
    const existing = await db.contacts.getById(id);
    if (!existing) {
      return res.status(404).json({ error: 'não_encontrado', message: 'Contato não encontrado' });
    }

    const patch = {};
    if (body.nome !== undefined) {
      const cleanNome = String(body.nome || '').trim() || null;
      patch.nome = cleanNome;
      patch.nome_manual = Boolean(cleanNome);
    }
    if (body.telefone !== undefined) patch.telefone = String(body.telefone || '').trim() || null;
    if (body.email !== undefined) patch.email = String(body.email || '').trim() || null;
    if (body.empresa !== undefined) patch.empresa = String(body.empresa || '').trim() || null;
    if (body.departamento_id !== undefined) patch.departamento_id = body.departamento_id || null;
    const rawNotas = body.anotacoes !== undefined ? body.anotacoes : body.observacoes;
    if (rawNotas !== undefined) patch.anotacoes = String(rawNotas || '').trim() || null;

    const updated = await db.contacts.update(id, patch);

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'UPDATE_CONTACT',
        entity: 'contacts',
        entity_id: id,
        details: JSON.stringify(patch),
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora */ }

    if (global.__io && updated) {
      global.__io.emit('contact:updated', {
        contactId: updated.id,
        wa_id: updated.wa_id || null,
        nome: updated.nome || '',
        telefone: updated.telefone || '',
        email: updated.email || '',
        empresa: updated.empresa || '',
        departamento_id: updated.departamento_id || null,
        anotacoes: updated.anotacoes || '',
        has_avatar: Boolean(updated.has_avatar),
      });
    }

    return res.json({ error: null, message: 'Contato atualizado', contact: updated });
  } catch (err) {
    console.error('[contacts] Erro ao atualizar contato:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao atualizar contato' });
  }
});

// POST /api/contacts/import  — importa .txt de exportação de chat do WhatsApp (multipart)
router.post('/import', authorize('contacts.import'), upload.single('arquivo'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'arquivo_obrigatorio', message: 'Envie o arquivo .txt no campo "arquivo"' });
  }

  try {
    let conteudo;
    try {
      conteudo = fs.readFileSync(req.file.path, 'utf8');
    } catch (e) {
      return res.status(400).json({ error: 'arquivo_nao_encontrado', message: 'Não foi possível ler o arquivo' });
    }

    const { db } = getAuthDeps();
    // Formato esperado do WhatsApp: "DD/MM/AAAA, HH:MM - Remetente: mensagem"
    // ou "DD/MM/AAAA, HH:MM - Remetente: mídia omitida"
    const linhaRegex = /^(\d{1,2}\/\d{1,2}\/\d{4}),\s+(\d{1,2}:\d{2})\s*-\s*([^:]+):\s*(.*)$/;
    const linhas = conteudo.split(/\r?\n/);
    let mensagensImportadas = 0;
    let contatoAtual = null;
    let conversaAtual = null;
    let defaultDeptId = null;

    const isOutgoingSender = (name) => {
      const low = name.toLowerCase();
      return low === 'você' || low === 'voce' || low === 'you' || low.includes('você');
    };

    const parseTimestamp = (data, hora) => {
      const [dd = '01', mm = '01', yyyy = '1970'] = data.split('/');
      const [hh = '00', min = '00'] = hora.split(':');
      const iso = `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}T${hh.padStart(2, '0')}:${min.padStart(2, '0')}:00`;
      const parsedTs = new Date(iso).getTime();
      return Number.isFinite(parsedTs) ? parsedTs : Date.now();
    };

    const ensureContactConversation = async (remetenteTrim, dataHora) => {
      const waId = remetenteTrim.replace(/\D/g, '') || remetenteTrim.toLowerCase().replace(/\s+/g, '_');
      if (!contatoAtual || contatoAtual.wa_id !== waId) {
        contatoAtual = await db.contacts.getByWaId(waId);
        if (!contatoAtual) {
          contatoAtual = await db.contacts.create({
            wa_id: waId,
            nome: remetenteTrim,
            telefone: waId,
            criado_em: dataHora,
            atualizado_em: dataHora,
          });
        }
        // busca conversa mais recente ou cria nova para o contato
        conversaAtual = await db.conversations.findLatestByContactId(contatoAtual.id);
        if (!conversaAtual) {
          if (!defaultDeptId) {
            defaultDeptId = await db.departments.getDefaultId();
          }
          conversaAtual = await db.conversations.create({
            contact_id: contatoAtual.id,
            departamento_id: contatoAtual.departamento_id || defaultDeptId,
            assigned_user_id: null,
            status: 'pendente',
            ultimo_atendimento_em: dataHora,
            criado_em: dataHora,
          });
        }
      }
    };

    // Caso o arquivo comece com mensagem de "Você", localiza o primeiro remetente externo
    let primeiroContatoExterno = null;
    for (const linha of linhas) {
      const m = linha.match(linhaRegex);
      if (!m) continue;
      const remetenteTrim = m[3].trim();
      if (!isOutgoingSender(remetenteTrim)) {
        primeiroContatoExterno = { remetente: remetenteTrim, dataHora: parseTimestamp(m[1], m[2]) };
        break;
      }
    }

    for (const linha of linhas) {
      const m = linha.match(linhaRegex);
      if (!m) continue;
      const [, data, hora, remetente, texto] = m;
      const remetenteTrim = remetente.trim();
      const dataHora = parseTimestamp(data, hora);
      const outgoing = isOutgoingSender(remetenteTrim);

      if (!outgoing) {
        await ensureContactConversation(remetenteTrim, dataHora);
      } else if (!conversaAtual) {
        if (primeiroContatoExterno) {
          await ensureContactConversation(primeiroContatoExterno.remetente, primeiroContatoExterno.dataHora);
        } else {
          await ensureContactConversation(remetenteTrim, dataHora);
        }
      }

      const direcao = outgoing ? 'outgoing' : 'incoming';
      await db.messages.create({
        conversation_id: conversaAtual.id,
        wa_message_id: null,
        direction: direcao,
        user_id: null, // importação não tem usuário da aplicação
        content: texto.trim() || '[Mídia]',
        type: 'text',
        status: outgoing ? 'enviado' : 'recebido',
        wa_timestamp: dataHora,
        criado_em: dataHora,
      });
      mensagensImportadas++;
    }

    if (conversaAtual) {
      await db.conversations.update(conversaAtual.id, { ultimo_atendimento_em: Date.now() });
    }

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'IMPORT_HISTORY',
        entity: 'contacts',
        entity_id: contatoAtual ? contatoAtual.id : null,
        details: JSON.stringify({ importadas: mensagensImportadas }),
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora */ }

    return res.json({ error: null, importadas: mensagensImportadas });
  } catch (err) {
    console.error('[contacts] Erro ao importar histórico:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao importar histórico' });
  } finally {
    try {
      if (req.file && req.file.path && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
    } catch (e) { /* ignora */ }
  }
});

router.setAvatarOptionsForTest = setAvatarOptionsForTest;
router.getAvatarCachePath = getAvatarCachePath;
module.exports = router;
