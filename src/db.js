'use strict';

/**
 * db.js — Camada de dados assíncrona sobre Cloud Firestore (Firebase Admin v14 modular).
 *
 * Regras estruturais:
 *  - Toda query usa no máximo 1 where simples OU 1 orderBy simples (zero índice composto).
 *  - Filtros combinados, ordenações secundárias e joins de exibição são feitos em memória.
 *  - Cache em memória leve para roles (incluindo permissions[] de cada cargo), invalidado por clearCache() e restoreSnapshot().
 *  - Suporta injeção de { firestore, auth } via setDepsForTest() ou init(deps) para testes unitários.
 */

const crypto = require('crypto');
const { getFirebaseAdmin } = require('./firebase-admin');
const { computeDashboardMetrics } = require('./utils/dashboard-metrics');

const COLLECTIONS = [
  'roles',
  'permissions',
  'departments',
  'users',
  'contacts',
  'conversations',
  'messages',
  'quick_replies',
  'audit_logs',
  'conversation_assignment_history',
  'automations',
  'automation_settings',
  'automation_logs',
  'agent_evaluations',
];

const DEFAULT_DEPARTMENT_ID = 'atendimento';
const CACHE_TTL_MS = 5 * 60 * 1000;          // 5 min: roles, departments, users, channel_configs, automation_settings, dashboard
const SHORT_CACHE_TTL_MS = 2 * 60 * 1000;    // 2 min: contacts, automations, quick_replies, messages LRU
const CONV_LIST_CACHE_TTL_MS = 30 * 1000;    // 30s: listagem de conversas (absorve F5 e rajadas)
const MAX_MESSAGES_CACHE_CONVS = 25;         // LRU máximo de conversas em cache
const MAX_BATCH_OPS = 400;

const defaultPermissions = [
  { codigo: 'users.view', descricao: 'Ver lista de usuários', modulo: 'usuarios' },
  { codigo: 'users.create', descricao: 'Criar usuário', modulo: 'usuarios' },
  { codigo: 'users.edit', descricao: 'Editar usuário', modulo: 'usuarios' },
  { codigo: 'users.delete', descricao: 'Desativar/excluir usuário', modulo: 'usuarios' },
  { codigo: 'users.manage_own', descricao: 'Gerenciar próprio perfil', modulo: 'usuarios' },
  { codigo: 'roles.view', descricao: 'Ver cargos', modulo: 'cargos' },
  { codigo: 'roles.manage', descricao: 'Gerenciar cargos e permissões', modulo: 'cargos' },
  { codigo: 'departments.view', descricao: 'Ver departamentos', modulo: 'departamentos' },
  { codigo: 'departments.manage', descricao: 'Gerenciar departamentos', modulo: 'departamentos' },
  { codigo: 'conversations.view', descricao: 'Ver conversas', modulo: 'conversas' },
  { codigo: 'conversations.assign', descricao: 'Atribuir conversa', modulo: 'conversas' },
  { codigo: 'conversations.transfer', descricao: 'Transferir conversa', modulo: 'conversas' },
  { codigo: 'conversations.close', descricao: 'Encerrar/reabrir conversa', modulo: 'conversas' },
  { codigo: 'conversations.delete', descricao: 'Apagar conversa e histórico', modulo: 'conversas' },
  { codigo: 'messages.send', descricao: 'Enviar mensagem', modulo: 'mensagens' },
  { codigo: 'messages.view', descricao: 'Ver mensagens', modulo: 'mensagens' },
  { codigo: 'contacts.view', descricao: 'Ver contatos', modulo: 'contatos' },
  { codigo: 'contacts.edit', descricao: 'Editar contato', modulo: 'contatos' },
  { codigo: 'contacts.import', descricao: 'Importar histórico (.txt)', modulo: 'contatos' },
  { codigo: 'quickreplies.view', descricao: 'Ver respostas rápidas', modulo: 'respostas' },
  { codigo: 'quickreplies.manage', descricao: 'Gerenciar respostas rápidas', modulo: 'respostas' },
  { codigo: 'wa.view_status', descricao: 'Ver status do WhatsApp', modulo: 'whatsapp' },
  { codigo: 'wa.manage', descricao: 'Gerenciar sessão WhatsApp (QR)', modulo: 'whatsapp' },
  { codigo: 'ig.view_status', descricao: 'Ver status do Instagram Direct', modulo: 'instagram' },
  { codigo: 'ig.manage', descricao: 'Configurar Instagram Direct e simulador', modulo: 'instagram' },
  { codigo: 'fb.view_status', descricao: 'Ver status do Facebook Messenger', modulo: 'facebook' },
  { codigo: 'fb.manage', descricao: 'Configurar Facebook Messenger e simulador', modulo: 'facebook' },
  { codigo: 'olx.view_status', descricao: 'Ver status do OLX Chat', modulo: 'olx' },
  { codigo: 'olx.manage', descricao: 'Configurar OLX Chat e simulador', modulo: 'olx' },
  { codigo: 'audit.view', descricao: 'Ver log de auditoria', modulo: 'auditoria' },
  { codigo: 'backup.manage', descricao: 'Backup e restauração', modulo: 'backup' },
  { codigo: 'automations.view', descricao: 'Ver automações e logs', modulo: 'automacoes' },
  { codigo: 'automations.manage', descricao: 'Gerenciar automações e horários', modulo: 'automacoes' },
  { codigo: 'ai.use', descricao: 'Usar Copiloto IA Humanizada no chat', modulo: 'ia' },
  { codigo: 'ai.manage', descricao: 'Configurar IA Humanizada (Gemini Flash)', modulo: 'ia' },
  { codigo: 'reputation.view', descricao: 'Ver reputação e desempenho da equipe', modulo: 'reputacao' },
  { codigo: 'reputation.manage', descricao: 'Configurar reputação IA e alertas de espera (SLA)', modulo: 'reputacao' },
  { codigo: 'system.update', descricao: 'Gerenciar atualizações do sistema via GitHub', modulo: 'sistema' },
];

const supervisorPerms = [
  'users.view', 'roles.view', 'departments.view', 'conversations.view',
  'conversations.assign', 'conversations.transfer', 'conversations.close',
  'messages.send', 'messages.view', 'contacts.view', 'contacts.edit',
  'quickreplies.view', 'quickreplies.manage', 'wa.view_status', 'ig.view_status', 'fb.view_status', 'olx.view_status', 'audit.view', 'ai.use',
  'reputation.view', 'reputation.manage',
];

const atendentePerms = [
  'users.view', 'users.manage_own', 'roles.view', 'departments.view',
  'conversations.view', 'conversations.transfer', 'conversations.close',
  'messages.send', 'messages.view', 'contacts.view', 'contacts.edit',
  'quickreplies.view', 'wa.view_status', 'ig.view_status', 'fb.view_status', 'olx.view_status', 'ai.use',
];

const defaultRoles = [
  {
    id: 'admin',
    nome: 'Administrador',
    descricao: 'Acesso total ao sistema',
    nivel: 3,
    permissions: defaultPermissions.map((p) => p.codigo),
  },
  {
    id: 'supervisor',
    nome: 'Supervisor',
    descricao: 'Gerencia departamento e atendentes',
    nivel: 2,
    permissions: [...supervisorPerms],
  },
  {
    id: 'atendente',
    nome: 'Atendente',
    descricao: 'Atende conversas atribuídas',
    nivel: 1,
    permissions: [...atendentePerms],
  },
];

let injectedDeps = null;
let rolesCache = null;
let departmentsCache = null;
let usersCache = null;
let contactsCache = null;
let automationsCache = null;
let quickRepliesCache = null;
let conversationsListCache = new Map();
let messagesByConvCache = new Map();
let dashboardStatsCache = new Map();
let channelConfigsCache = new Map();
let automationSettingsCache = null;
let evaluationsByUserCache = new Map();
let quotaStats = { reads: 0, cacheHits: 0, startedAt: Date.now() };

function recordRead(count = 1) {
  const n = Math.max(0, Number(count) || 0);
  quotaStats.reads += n;
}

function recordCacheHit(count = 1) {
  const n = Math.max(0, Number(count) || 0);
  quotaStats.cacheHits += n;
}

function getQuotaStats() {
  const total = quotaStats.reads + quotaStats.cacheHits;
  const cacheHitRate = total > 0 ? Math.round((quotaStats.cacheHits / total) * 100) : 0;
  return {
    reads: quotaStats.reads,
    cacheHits: quotaStats.cacheHits,
    cacheHitRate,
    startedAt: quotaStats.startedAt,
  };
}

function resetQuotaStats() {
  quotaStats = { reads: 0, cacheHits: 0, startedAt: Date.now() };
}

function setDepsForTest(deps) {
  if (!deps) {
    injectedDeps = null;
  } else {
    injectedDeps = {
      firestore: deps.firestore || null,
      auth: deps.auth || null,
    };
  }
  clearCache();
}

function getDeps() {
  if (injectedDeps && injectedDeps.firestore) {
    return injectedDeps;
  }
  const { firestore, auth } = getFirebaseAdmin();
  return {
    firestore,
    auth: injectedDeps && injectedDeps.auth ? injectedDeps.auth : auth,
  };
}

function getFirestore() {
  const { firestore } = getDeps();
  if (!firestore) {
    throw new Error('Cloud Firestore não inicializado.');
  }
  return firestore;
}

function getAuth() {
  const { auth } = getDeps();
  if (!auth) {
    throw new Error('Firebase Authentication não inicializado.');
  }
  return auth;
}

function col(name) {
  return getFirestore().collection(name);
}

function clearCache() {
  rolesCache = null;
  departmentsCache = null;
  usersCache = null;
  contactsCache = null;
  automationsCache = null;
  quickRepliesCache = null;
  conversationsListCache = new Map();
  messagesByConvCache = new Map();
  dashboardStatsCache = new Map();
  channelConfigsCache = new Map();
  automationSettingsCache = null;
  evaluationsByUserCache = new Map();
}

function isCacheFresh(entry, ttlMs = CACHE_TTL_MS) {
  return Boolean(entry && (Date.now() - entry.loadedAt) < ttlMs);
}

function invalidateConversationCaches(convId = null) {
  conversationsListCache.clear();
  dashboardStatsCache.clear();
  if (convId != null && convId !== '') {
    messagesByConvCache.delete(String(convId));
  }
}

function docToObject(doc) {
  if (!doc || !doc.exists) return null;
  return { id: doc.id, ...doc.data() };
}

function clonePlainValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(clonePlainValue);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = clonePlainValue(v);
  }
  return out;
}

function compareTextAsc(a, b) {
  return String(a ?? '').localeCompare(String(b ?? ''), 'pt-BR');
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function toIdOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  return String(value);
}

function cloneRole(role) {
  if (!role) return null;
  return {
    ...role,
    permissions: Array.isArray(role.permissions) ? [...role.permissions] : [],
  };
}

function sanitizeUserDoc(id, raw) {
  return {
    id,
    uid: id,
    nome: raw.nome ?? null,
    email: raw.email ?? null,
    cargo_id: raw.cargo_id ?? null,
    departamento_id: raw.departamento_id ?? null,
    ativo: Boolean(raw.ativo),
    criado_em: raw.criado_em ?? null,
    atualizado_em: raw.atualizado_em ?? null,
  };
}

function formatUserWithRelations(id, raw, rolesMap, deptsMap) {
  const base = sanitizeUserDoc(id, raw);
  const cargo = base.cargo_id != null ? rolesMap.get(String(base.cargo_id)) : null;
  const depto = base.departamento_id != null ? deptsMap.get(String(base.departamento_id)) : null;
  return {
    ...base,
    cargo_nome: cargo ? cargo.nome : null,
    cargo_nivel: cargo ? cargo.nivel : 0,
    departamento_nome: depto ? depto.nome : null,
  };
}

const VALID_CHANNELS = new Set(['whatsapp', 'instagram', 'facebook', 'olx']);

function normalizeChannel(value) {
  const norm = String(value || '').trim().toLowerCase();
  return VALID_CHANNELS.has(norm) ? norm : 'whatsapp';
}

/**
 * Garante as regras de domínio de status das conversas:
 *  - 'em_atendimento' é EXCLUSIVO para conversas vinculadas a um atendente humano (assigned_user_id preenchido).
 *  - Conversas atendidas pela IA (ai_auto_reply) ou por Automação (triage_state.active) sem atendente humano são tratadas como 'em_triagem'.
 */
function resolveEffectiveStatus(c = {}) {
  const rawStatus = String((c && c.status) || 'pendente');
  if (rawStatus === 'resolvida') return 'resolvida';
  const hasAgent = c && c.assigned_user_id != null && String(c.assigned_user_id).trim() !== '';
  if (c && c.is_group) {
    return rawStatus === 'em_atendimento' && !hasAgent ? 'pendente' : rawStatus;
  }
  if (rawStatus === 'aguardando_resposta') {
    return hasAgent ? 'em_atendimento' : 'aguardando_resposta';
  }
  const handledByAi = Boolean(c && c.ai_auto_reply);
  const handledByAuto = Boolean(c && c.triage_state && c.triage_state.active);
  const inAutomatedTriage = handledByAi || handledByAuto;

  if (inAutomatedTriage && !hasAgent) return 'em_triagem';
  if (rawStatus === 'em_atendimento') {
    if (hasAgent) return 'em_atendimento';
    return inAutomatedTriage ? 'em_triagem' : 'pendente';
  }
  if (rawStatus === 'em_triagem') {
    if (hasAgent) return 'em_atendimento';
    return inAutomatedTriage ? 'em_triagem' : 'pendente';
  }
  return rawStatus;
}

function resolveTriageSource(c = {}, effectiveStatus = null) {
  const st = effectiveStatus || resolveEffectiveStatus(c);
  if (st !== 'em_triagem') return null;
  if (c && c.ai_auto_reply) return 'ia';
  if (c && c.triage_state && c.triage_state.active) return 'automacao';
  return 'automacao';
}

function formatConversationWithRelations(c, deptsMap, contactsMap, usersMap) {
  const depto = c.departamento_id != null ? deptsMap.get(String(c.departamento_id)) : null;
  const contact = c.contact_id != null ? contactsMap.get(String(c.contact_id)) : null;
  const assigned = c.assigned_user_id != null ? usersMap.get(String(c.assigned_user_id)) : null;
  const channel = normalizeChannel(c.channel || (contact && contact.channel));
  const isGroup = channel !== 'whatsapp' ? false : Boolean(
    c.is_group
    || (contact && contact.is_group)
    || String((contact && (contact.wa_jid || contact.wa_id)) || '').endsWith('@g.us')
  );
  const effectiveStatus = resolveEffectiveStatus({ ...c, is_group: isGroup });
  const triageSource = resolveTriageSource({ ...c, is_group: isGroup }, effectiveStatus);
  return {
    id: c.id,
    channel,
    contact_id: c.contact_id ?? null,
    departamento_id: c.departamento_id ?? null,
    assigned_user_id: c.assigned_user_id ?? null,
    status: effectiveStatus,
    triage_source: triageSource,
    is_group: isGroup,
    bot_paused: Boolean(c.bot_paused),
    ai_disabled: Boolean(c.ai_disabled),
    ai_auto_reply: Boolean(c.ai_auto_reply),
    ai_auto_reply_manual: Boolean(c.ai_auto_reply_manual),
    ai_auto_reply_activated_at: c.ai_auto_reply_activated_at ?? null,
    ai_auto_reply_last_activity_at: c.ai_auto_reply_last_activity_at ?? null,
    ai_briefing: c.ai_briefing ?? null,
    triage_state: c.triage_state ?? null,
    last_out_of_hours_at: c.last_out_of_hours_at ?? null,
    last_customer_message_at: c.last_customer_message_at ?? null,
    unread_count: Math.max(0, Math.floor(Number(c.unread_count) || 0)),
    ultimo_atendimento_em: c.ultimo_atendimento_em ?? null,
    criado_em: c.criado_em ?? null,
    fechado_em: c.fechado_em ?? null,
    departamento_nome: depto ? depto.nome : null,
    assigned_user_nome: assigned ? assigned.nome : null,
    wa_id: contact ? (contact.wa_id ?? null) : null,
    wa_jid: contact ? (contact.wa_jid ?? null) : null,
    ig_user_id: contact ? (contact.ig_user_id ?? null) : null,
    ig_username: contact ? (contact.ig_username ?? null) : null,
    fb_psid: contact ? (contact.fb_psid ?? null) : null,
    olx_user_id: contact ? (contact.olx_user_id ?? null) : null,
    olx_chat_id: c.olx_chat_id ?? (contact ? (contact.olx_chat_id ?? null) : null),
    olx_ad_id: c.olx_ad_id ?? (contact ? (contact.olx_ad_id ?? null) : null),
    olx_ad_title: c.olx_ad_title ?? (contact ? (contact.olx_ad_title ?? null) : null),
    contato_nome: contact ? contact.nome : null,
    telefone: contact ? contact.telefone : null,
    contato_email: contact ? (contact.email ?? null) : null,
    contato_empresa: contact ? (contact.empresa ?? null) : null,
    contato_anotacoes: contact ? (contact.anotacoes ?? null) : null,
    contato_is_business: Boolean(contact && contact.is_business),
    contato_business_name: contact ? (contact.business_name ?? null) : null,
    contato_business_category: contact ? (contact.business_category ?? null) : null,
    group_subject: contact ? (contact.group_subject ?? contact.nome ?? null) : null,
    participants_count: contact && contact.participants_count != null ? Number(contact.participants_count) : null,
    contato_has_avatar: Boolean(contact && contact.has_avatar),
    contato_avatar_em: contact ? (contact.avatar_updated_at ?? null) : null,
  };
}

function formatMessage(id, raw, usuarioNome = null) {
  return {
    id,
    channel: normalizeChannel(raw.channel),
    conversation_id: raw.conversation_id ?? null,
    wa_message_id: raw.wa_message_id ?? null,
    ig_message_id: raw.ig_message_id ?? null,
    fb_message_id: raw.fb_message_id ?? null,
    olx_message_id: raw.olx_message_id ?? null,
    external_message_id: raw.external_message_id ?? raw.wa_message_id ?? raw.ig_message_id ?? raw.fb_message_id ?? raw.olx_message_id ?? null,
    direction: raw.direction ?? 'incoming',
    user_id: raw.user_id ?? null,
    sender_name: raw.sender_name ?? null,
    sender_jid: raw.sender_jid ?? null,
    content: raw.content ?? '',
    type: raw.type ?? 'text',
    media_path: raw.media_path ?? null,
    media_name: raw.media_name ?? null,
    media_mime: raw.media_mime ?? null,
    ptt: Boolean(raw.ptt),
    ptv: Boolean(raw.ptv),
    gif_playback: Boolean(raw.gif_playback),
    audio_duration: raw.audio_duration ?? null,
    audio_waveform: Array.isArray(raw.audio_waveform) ? raw.audio_waveform : null,
    is_automation: Boolean(raw.is_automation),
    automation_id: raw.automation_id ?? null,
    status: raw.status ?? 'enviado',
    wa_timestamp: raw.wa_timestamp ?? null,
    criado_em: raw.criado_em ?? null,
    usuario_nome: usuarioNome,
  };
}

async function loadRolesMap() {
  if (!isCacheFresh(rolesCache)) {
    const snap = await col('roles').get();
    recordRead(Math.max(1, snap.docs.length));
    const map = new Map();
    for (const doc of snap.docs) {
      const data = doc.data();
      map.set(doc.id, {
        id: doc.id,
        nome: data.nome ?? null,
        descricao: data.descricao ?? null,
        nivel: Number(data.nivel ?? 0),
        permissions: Array.isArray(data.permissions) ? [...data.permissions] : [],
        criado_em: data.criado_em ?? null,
      });
    }
    rolesCache = { map, loadedAt: Date.now() };
  } else {
    recordCacheHit(1);
  }
  return rolesCache.map;
}

async function loadDepartmentsMap() {
  if (!isCacheFresh(departmentsCache)) {
    const snap = await col('departments').get();
    recordRead(Math.max(1, snap.docs.length));
    const map = new Map();
    for (const doc of snap.docs) {
      map.set(doc.id, { id: doc.id, ...doc.data() });
    }
    departmentsCache = { map, loadedAt: Date.now() };
  } else {
    recordCacheHit(1);
  }
  return departmentsCache.map;
}

async function loadUsersMap() {
  if (!isCacheFresh(usersCache)) {
    const snap = await col('users').get();
    recordRead(Math.max(1, snap.docs.length));
    const map = new Map();
    for (const doc of snap.docs) {
      map.set(doc.id, sanitizeUserDoc(doc.id, doc.data()));
    }
    usersCache = { map, loadedAt: Date.now() };
  } else {
    recordCacheHit(1);
  }
  return usersCache.map;
}

async function loadContactsMap() {
  if (!isCacheFresh(contactsCache, SHORT_CACHE_TTL_MS)) {
    const snap = await col('contacts').get();
    recordRead(Math.max(1, snap.docs.length));
    const map = new Map();
    for (const doc of snap.docs) {
      map.set(doc.id, { id: doc.id, ...doc.data() });
    }
    contactsCache = { map, loadedAt: Date.now() };
  } else {
    recordCacheHit(1);
  }
  return contactsCache.map;
}

const SYSTEM_ROLE_IDS = new Set(['admin', 'supervisor', 'atendente']);
const ADMIN_PROTECTED_PERMS = ['users.view', 'users.create', 'users.edit', 'users.delete', 'roles.view', 'roles.manage', 'system.update'];
const VALID_PERM_CODES = new Set(defaultPermissions.map((p) => p.codigo));

function sanitizePermissionsList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const code = String(item || '').trim();
    if (!code || !VALID_PERM_CODES.has(code) || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

function slugifyRoleId(nome) {
  const base = String(nome || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return base || `cargo_${Date.now().toString(36)}`;
}

const roles = {
  async list() {
    const map = await loadRolesMap();
    return Array.from(map.values())
      .map(cloneRole)
      .sort((a, b) => {
        if (b.nivel !== a.nivel) return b.nivel - a.nivel;
        return compareTextAsc(a.nome, b.nome);
      });
  },

  async getById(id) {
    if (id === null || id === undefined || id === '') return null;
    const map = await loadRolesMap();
    return cloneRole(map.get(String(id)) || null);
  },

  async getPermissions(roleId) {
    const role = await roles.getById(roleId);
    return role ? [...role.permissions] : [];
  },

  listPermissionsCatalog() {
    return defaultPermissions.map((p) => ({ ...p }));
  },

  isSystemRole(id) {
    return SYSTEM_ROLE_IDS.has(String(id || ''));
  },

  async create({ id, nome, descricao = '', nivel = 1, permissions = [] } = {}) {
    const cleanNome = String(nome || '').trim();
    if (!cleanNome) throw new Error('Nome do cargo é obrigatório');
    const cleanNivel = Math.max(1, Math.min(3, Math.floor(Number(nivel) || 1)));
    const map = await loadRolesMap();
    let roleId = id ? slugifyRoleId(id) : slugifyRoleId(cleanNome);
    if (map.has(roleId)) {
      roleId = `${roleId}_${crypto.randomBytes(2).toString('hex')}`;
    }
    const cleanPerms = sanitizePermissionsList(permissions);
    const payload = {
      nome: cleanNome,
      descricao: String(descricao || '').trim() || null,
      nivel: cleanNivel,
      permissions: cleanPerms,
      is_system: false,
      criado_em: Date.now(),
    };
    await col('roles').doc(roleId).set(payload);
    rolesCache = null;
    return cloneRole({ id: roleId, ...payload });
  },

  async update(id, { nome, descricao, nivel, permissions } = {}) {
    const roleId = String(id || '').trim();
    if (!roleId) return null;
    const ref = col('roles').doc(roleId);
    const snap = await ref.get();
    if (!snap.exists) return null;
    const current = snap.data() || {};
    const patch = {};
    if (nome !== undefined) {
      const cleanNome = String(nome || '').trim();
      if (cleanNome) patch.nome = cleanNome;
    }
    if (descricao !== undefined) {
      patch.descricao = String(descricao || '').trim() || null;
    }
    if (nivel !== undefined && roleId !== 'admin') {
      patch.nivel = Math.max(1, Math.min(3, Math.floor(Number(nivel) || 1)));
    }
    if (permissions !== undefined) {
      const cleanPerms = sanitizePermissionsList(permissions);
      if (roleId === 'admin') {
        const merged = new Set([...cleanPerms, ...ADMIN_PROTECTED_PERMS]);
        patch.permissions = Array.from(merged);
      } else {
        patch.permissions = cleanPerms;
      }
    }
    patch.atualizado_em = Date.now();
    await ref.update(patch);
    rolesCache = null;
    return cloneRole({ id: roleId, ...current, ...patch });
  },

  async remove(id) {
    const roleId = String(id || '').trim();
    if (!roleId || SYSTEM_ROLE_IDS.has(roleId)) return false;
    await col('roles').doc(roleId).delete();
    rolesCache = null;
    return true;
  },

  async countUsers(id) {
    const snap = await col('users').where('cargo_id', '==', String(id)).get();
    recordRead(snap.docs.length || 1);
    return typeof snap.size === 'number' ? snap.size : snap.docs.length;
  },
};

const agentEvaluations = {
  async hasForConversation(conversationId) {
    if (!conversationId) return false;
    const snap = await col('agent_evaluations')
      .where('conversation_id', '==', String(conversationId))
      .limit(1)
      .get();
    recordRead(snap.docs.length || 1);
    return snap.docs.length > 0;
  },

  async recordEvaluationAndAggregate({ evaluation, userId }) {
    const uid = String(userId || '').trim();
    if (!uid || !evaluation) return null;

    const now = Number(evaluation.evaluated_at) || Date.now();
    const evalId = `ev_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const clampScore = (v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));

    const score = clampScore(evaluation.score);
    const cordialidade = clampScore(evaluation.cordialidade !== undefined ? evaluation.cordialidade : score);
    const clareza = clampScore(evaluation.clareza !== undefined ? evaluation.clareza : score);
    const resolucao = clampScore(evaluation.resolucao !== undefined ? evaluation.resolucao : score);
    const agilidade = clampScore(evaluation.agilidade !== undefined ? evaluation.agilidade : score);
    const alertaConduta = Boolean(evaluation.alerta_conduta);
    const slaBreached = Boolean(evaluation.sla_breached);

    const evalDoc = {
      conversation_id: String(evaluation.conversation_id || ''),
      user_id: uid,
      user_nome: String(evaluation.user_nome || '').slice(0, 80),
      contact_name: String(evaluation.contact_name || '').slice(0, 80),
      channel: normalizeChannel(evaluation.channel),
      departamento_id: evaluation.departamento_id ? String(evaluation.departamento_id) : null,
      score,
      cordialidade,
      clareza,
      resolucao,
      agilidade,
      classificacao: String(evaluation.classificacao || (score >= 85 ? 'excelente' : (score >= 70 ? 'bom' : (score >= 50 ? 'atencao' : 'critico')))),
      resumo: String(evaluation.resumo || '').slice(0, 220),
      pontos_fortes: Array.isArray(evaluation.pontos_fortes) ? evaluation.pontos_fortes.slice(0, 3).map((s) => String(s).slice(0, 60)) : [],
      pontos_melhoria: Array.isArray(evaluation.pontos_melhoria) ? evaluation.pontos_melhoria.slice(0, 3).map((s) => String(s).slice(0, 60)) : [],
      alerta_conduta: alertaConduta,
      alerta_motivo: alertaConduta ? String(evaluation.alerta_motivo || '').slice(0, 160) : null,
      source: evaluation.source === 'ai' ? 'ai' : 'deterministic',
      first_response_sec: Number.isFinite(Number(evaluation.first_response_sec)) ? Math.max(0, Math.round(Number(evaluation.first_response_sec))) : null,
      duration_min: Number.isFinite(Number(evaluation.duration_min)) ? Math.max(0, Math.round(Number(evaluation.duration_min))) : null,
      sla_breached: slaBreached,
      evaluated_at: now,
    };

    // Reaproveita o usuário do cache (se disponível) ou lê 1 doc para atualizar o resumo pré-agregado
    let currentRep = null;
    if (usersCache && usersCache.expiresAt > Date.now() && usersCache.map && usersCache.map.has(uid)) {
      const cachedUser = usersCache.map.get(uid);
      currentRep = (cachedUser && cachedUser.reputation) || null;
      recordCacheHit(1);
    } else {
      const uSnap = await col('users').doc(uid).get();
      recordRead(1);
      if (uSnap.exists) {
        currentRep = (uSnap.data() && uSnap.data().reputation) || null;
      }
    }

    const prev = (currentRep && typeof currentRep === 'object') ? currentRep : {};
    const total = (Number(prev.total_avaliacoes) || 0) + 1;
    const somaScores = (Number(prev.soma_scores) || 0) + score;
    const somaCord = (Number(prev.soma_cordialidade) || 0) + cordialidade;
    const somaClar = (Number(prev.soma_clareza) || 0) + clareza;
    const somaRes = (Number(prev.soma_resolucao) || 0) + resolucao;
    const somaAgil = (Number(prev.soma_agilidade) || 0) + agilidade;

    const nextRep = {
      score_medio: Math.round(somaScores / total),
      media_cordialidade: Math.round(somaCord / total),
      media_clareza: Math.round(somaClar / total),
      media_resolucao: Math.round(somaRes / total),
      media_agilidade: Math.round(somaAgil / total),
      total_avaliacoes: total,
      soma_scores: somaScores,
      soma_cordialidade: somaCord,
      soma_clareza: somaClar,
      soma_resolucao: somaRes,
      soma_agilidade: somaAgil,
      alertas_conduta: (Number(prev.alertas_conduta) || 0) + (alertaConduta ? 1 : 0),
      sla_estouros: (Number(prev.sla_estouros) || 0) + (slaBreached ? 1 : 0),
      ultimo_resumo: evalDoc.resumo,
      ultima_classificacao: evalDoc.classificacao,
      ultima_avaliacao_em: now,
    };

    // 1 único batch com apenas 2 escritas (avaliação + resumo no usuário)
    const batch = getFirestore().batch();
    batch.set(col('agent_evaluations').doc(evalId), evalDoc);
    const userRef = col('users').doc(uid);
    if (typeof batch.update === 'function') {
      try {
        batch.set(userRef, { reputation: nextRep }, { merge: true });
      } catch (e) {
        batch.update(userRef, { reputation: nextRep });
      }
    } else {
      batch.set(userRef, { reputation: nextRep }, { merge: true });
    }
    await batch.commit();

    evaluationsByUserCache.delete(uid);
    usersCache = null;

    return { id: evalId, ...evalDoc, reputation: nextRep };
  },

  async listByUser(userId, { limit = 25 } = {}) {
    const uid = String(userId || '').trim();
    if (!uid) return [];
    const lim = Math.max(1, Math.min(100, Number(limit) || 25));
    const now = Date.now();
    const cached = evaluationsByUserCache.get(uid);
    if (cached && cached.expiresAt > now) {
      recordCacheHit(1);
      return cached.list.slice(0, lim);
    }

    const snap = await col('agent_evaluations').where('user_id', '==', uid).get();
    recordRead(snap.docs.length || 1);
    const list = snap.docs
      .map(docToObject)
      .sort((a, b) => (Number(b.evaluated_at) || 0) - (Number(a.evaluated_at) || 0));

    if (evaluationsByUserCache.size >= 25) {
      const oldestKey = evaluationsByUserCache.keys().next().value;
      if (oldestKey) evaluationsByUserCache.delete(oldestKey);
    }
    evaluationsByUserCache.set(uid, { list, expiresAt: now + 3 * 60 * 1000 });
    return list.slice(0, lim);
  },

  async listRecentAlerts({ limit = 20 } = {}) {
    const lim = Math.max(1, Math.min(50, Number(limit) || 20));
    const snap = await col('agent_evaluations').where('alerta_conduta', '==', true).get();
    recordRead(snap.docs.length || 1);
    return snap.docs
      .map(docToObject)
      .sort((a, b) => (Number(b.evaluated_at) || 0) - (Number(a.evaluated_at) || 0))
      .slice(0, lim);
  },
};

const departments = {
  async list() {
    const map = await loadDepartmentsMap();
    return Array.from(map.values()).sort((a, b) => compareTextAsc(a.nome, b.nome));
  },

  async getById(id) {
    if (id === null || id === undefined || id === '') return null;
    const snap = await col('departments').doc(String(id)).get();
    return docToObject(snap);
  },

  async getDefaultId() {
    const list = await departments.list();
    if (list.some((d) => d.id === DEFAULT_DEPARTMENT_ID)) {
      return DEFAULT_DEPARTMENT_ID;
    }
    if (list.length > 0) {
      return list[0].id;
    }
    return DEFAULT_DEPARTMENT_ID;
  },

  async create({ nome, descricao = null }) {
    const payload = {
      nome,
      descricao: descricao || null,
      criado_em: Date.now(),
    };
    const ref = await col('departments').add(payload);
    departmentsCache = null;
    return { id: ref.id, ...payload };
  },

  async update(id, { nome, descricao } = {}) {
    const ref = col('departments').doc(String(id));
    const snap = await ref.get();
    if (!snap.exists) return null;
    const patch = {};
    if (nome !== undefined) patch.nome = nome;
    if (descricao !== undefined) patch.descricao = descricao || null;
    if (Object.keys(patch).length > 0) {
      await ref.update(patch);
      departmentsCache = null;
    }
    return { id: snap.id, ...snap.data(), ...patch };
  },

  async remove(id) {
    await col('departments').doc(String(id)).delete();
    departmentsCache = null;
    return true;
  },

  async countUsers(id) {
    const snap = await col('users').where('departamento_id', '==', String(id)).get();
    return typeof snap.size === 'number' ? snap.size : snap.docs.length;
  },
};

const users = {
  async listWithRelations() {
    const [usersSnap, rolesMap, deptsMap] = await Promise.all([
      col('users').get(),
      loadRolesMap(),
      loadDepartmentsMap(),
    ]);
    return usersSnap.docs
      .map((doc) => formatUserWithRelations(doc.id, doc.data(), rolesMap, deptsMap))
      .sort((a, b) => compareTextAsc(a.nome, b.nome));
  },

  async getById(id) {
    if (id === null || id === undefined || id === '') return null;
    const snap = await col('users').doc(String(id)).get();
    if (!snap.exists) return null;
    return sanitizeUserDoc(snap.id, snap.data());
  },

  async getByIdWithRelations(id) {
    if (id === null || id === undefined || id === '') return null;
    const key = String(id);
    if (isCacheFresh(usersCache) && usersCache.map.has(key)) {
      recordCacheHit(1);
      const [rolesMap, deptsMap] = await Promise.all([loadRolesMap(), loadDepartmentsMap()]);
      return formatUserWithRelations(key, usersCache.map.get(key), rolesMap, deptsMap);
    }
    const [snap, rolesMap, deptsMap] = await Promise.all([
      col('users').doc(key).get(),
      loadRolesMap(),
      loadDepartmentsMap(),
    ]);
    recordRead(1);
    if (!snap.exists) return null;
    const raw = snap.data();
    if (isCacheFresh(usersCache)) {
      usersCache.map.set(snap.id, sanitizeUserDoc(snap.id, raw));
    }
    return formatUserWithRelations(snap.id, raw, rolesMap, deptsMap);
  },

  async getByEmail(email) {
    const normalized = normalizeEmail(email);
    if (!normalized) return null;
    const snap = await col('users').where('email', '==', normalized).limit(1).get();
    if (snap.empty) return null;
    const doc = snap.docs[0];
    return sanitizeUserDoc(doc.id, doc.data());
  },

  async create(uid, data) {
    const docId = String(uid);
    const now = Date.now();
    const payload = {
      nome: data.nome,
      email: normalizeEmail(data.email),
      cargo_id: String(data.cargo_id),
      departamento_id: toIdOrNull(data.departamento_id),
      ativo: data.ativo !== undefined ? Boolean(data.ativo) : true,
      criado_em: data.criado_em ?? now,
      atualizado_em: data.atualizado_em ?? now,
    };
    await col('users').doc(docId).set(payload);
    usersCache = null;
    return sanitizeUserDoc(docId, payload);
  },

  async update(id, fields = {}) {
    const ref = col('users').doc(String(id));
    const snap = await ref.get();
    if (!snap.exists) return null;
    const patch = {};
    if (fields.nome !== undefined) patch.nome = fields.nome;
    if (fields.email !== undefined) patch.email = normalizeEmail(fields.email);
    if (fields.cargo_id !== undefined) patch.cargo_id = String(fields.cargo_id);
    if (fields.departamento_id !== undefined) patch.departamento_id = toIdOrNull(fields.departamento_id);
    if (fields.ativo !== undefined) patch.ativo = Boolean(fields.ativo);
    patch.atualizado_em = Date.now();
    await ref.update(patch);
    usersCache = null;
    return sanitizeUserDoc(snap.id, { ...snap.data(), ...patch });
  },
};

const contacts = {
  async listWithDepartments() {
    const [snap, deptsMap] = await Promise.all([
      col('contacts').get(),
      loadDepartmentsMap(),
    ]);
    return snap.docs
      .map((doc) => {
        const data = doc.data();
        const depto = data.departamento_id != null ? deptsMap.get(String(data.departamento_id)) : null;
        return {
          id: doc.id,
          ...data,
          is_group: Boolean(data.is_group || String(data.wa_jid || data.wa_id || '').endsWith('@g.us')),
          is_business: Boolean(data.is_business),
          departamento_nome: depto ? depto.nome : null,
        };
      })
      .sort((a, b) => {
        const byName = compareTextAsc(a.nome, b.nome);
        if (byName !== 0) return byName;
        return compareTextAsc(a.wa_id, b.wa_id);
      });
  },

  async getById(id) {
    if (id === null || id === undefined || id === '') return null;
    const snap = await col('contacts').doc(String(id)).get();
    return docToObject(snap);
  },

  async getByWaId(waId) {
    if (waId === null || waId === undefined || waId === '') return null;
    const snap = await col('contacts').where('wa_id', '==', String(waId)).limit(1).get();
    if (snap.empty) return null;
    return docToObject(snap.docs[0]);
  },

  async getByIgUserId(igUserId) {
    if (igUserId === null || igUserId === undefined || igUserId === '') return null;
    const snap = await col('contacts').where('ig_user_id', '==', String(igUserId)).limit(1).get();
    if (snap.empty) return null;
    return docToObject(snap.docs[0]);
  },

  async getByFbPsid(fbPsid) {
    if (fbPsid === null || fbPsid === undefined || fbPsid === '') return null;
    const snap = await col('contacts').where('fb_psid', '==', String(fbPsid)).limit(1).get();
    if (snap.empty) return null;
    return docToObject(snap.docs[0]);
  },

  async getByOlxChatId(olxChatId) {
    if (olxChatId === null || olxChatId === undefined || olxChatId === '') return null;
    const snap = await col('contacts').where('olx_chat_id', '==', String(olxChatId)).limit(1).get();
    if (snap.empty) return null;
    return docToObject(snap.docs[0]);
  },

  async getByTelefone(telefone) {
    if (telefone === null || telefone === undefined || telefone === '') return null;
    const snap = await col('contacts').where('telefone', '==', String(telefone)).limit(1).get();
    if (snap.empty) return null;
    return docToObject(snap.docs[0]);
  },

  async create(data) {
    const now = Date.now();
    const inferredChannel = data.channel
      || (data.ig_user_id ? 'instagram' : (data.fb_psid ? 'facebook' : (data.olx_chat_id || data.olx_user_id ? 'olx' : 'whatsapp')));
    const channel = normalizeChannel(inferredChannel);
    const isGroup = channel !== 'whatsapp'
      ? false
      : Boolean(data.is_group || String(data.wa_jid || data.wa_id || '').endsWith('@g.us'));
    const payload = {
      channel,
      wa_id: data.wa_id != null && data.wa_id !== '' ? String(data.wa_id) : null,
      wa_jid: data.wa_jid ?? null,
      ig_user_id: data.ig_user_id != null && data.ig_user_id !== '' ? String(data.ig_user_id) : null,
      ig_username: data.ig_username != null && String(data.ig_username).trim() !== ''
        ? String(data.ig_username).trim().replace(/^@+/, '')
        : null,
      fb_psid: data.fb_psid != null && data.fb_psid !== '' ? String(data.fb_psid) : null,
      olx_user_id: data.olx_user_id != null && data.olx_user_id !== '' ? String(data.olx_user_id) : null,
      olx_chat_id: data.olx_chat_id != null && data.olx_chat_id !== '' ? String(data.olx_chat_id) : null,
      olx_ad_id: data.olx_ad_id != null && data.olx_ad_id !== '' ? String(data.olx_ad_id) : null,
      olx_ad_title: data.olx_ad_title ?? null,
      avatar_url: data.avatar_url ?? null,
      nome: data.nome ?? null,
      nome_manual: Boolean(data.nome_manual),
      telefone: data.telefone ?? null,
      email: data.email ?? null,
      empresa: data.empresa ?? null,
      anotacoes: data.anotacoes ?? null,
      is_group: isGroup,
      group_subject: data.group_subject ?? (isGroup ? (data.nome ?? null) : null),
      participants_count: data.participants_count != null ? Number(data.participants_count) : null,
      is_business: Boolean(data.is_business),
      business_name: data.business_name ?? null,
      business_category: data.business_category ?? null,
      departamento_id: toIdOrNull(data.departamento_id),
      has_avatar: Boolean(data.has_avatar),
      avatar_updated_at: data.avatar_updated_at ?? null,
      criado_em: data.criado_em ?? now,
      atualizado_em: data.atualizado_em ?? now,
    };
    const ref = await col('contacts').add(payload);
    contactsCache = null;
    conversationsListCache.clear();
    return { id: ref.id, ...payload };
  },

  async update(id, fields = {}) {
    const ref = col('contacts').doc(String(id));
    const snap = await ref.get();
    if (!snap.exists) return null;
    const patch = {};
    if (fields.channel !== undefined) patch.channel = normalizeChannel(fields.channel);
    if (fields.wa_id !== undefined) patch.wa_id = fields.wa_id != null && fields.wa_id !== '' ? String(fields.wa_id) : null;
    if (fields.wa_jid !== undefined) patch.wa_jid = fields.wa_jid ?? null;
    if (fields.ig_user_id !== undefined) patch.ig_user_id = fields.ig_user_id != null && fields.ig_user_id !== '' ? String(fields.ig_user_id) : null;
    if (fields.ig_username !== undefined) {
      patch.ig_username = fields.ig_username != null && String(fields.ig_username).trim() !== ''
        ? String(fields.ig_username).trim().replace(/^@+/, '')
        : null;
    }
    if (fields.fb_psid !== undefined) patch.fb_psid = fields.fb_psid != null && fields.fb_psid !== '' ? String(fields.fb_psid) : null;
    if (fields.olx_user_id !== undefined) patch.olx_user_id = fields.olx_user_id != null && fields.olx_user_id !== '' ? String(fields.olx_user_id) : null;
    if (fields.olx_chat_id !== undefined) patch.olx_chat_id = fields.olx_chat_id != null && fields.olx_chat_id !== '' ? String(fields.olx_chat_id) : null;
    if (fields.olx_ad_id !== undefined) patch.olx_ad_id = fields.olx_ad_id != null && fields.olx_ad_id !== '' ? String(fields.olx_ad_id) : null;
    if (fields.olx_ad_title !== undefined) patch.olx_ad_title = fields.olx_ad_title ?? null;
    if (fields.avatar_url !== undefined) patch.avatar_url = fields.avatar_url ?? null;
    if (fields.nome !== undefined) patch.nome = fields.nome ?? null;
    if (fields.nome_manual !== undefined) patch.nome_manual = Boolean(fields.nome_manual);
    if (fields.telefone !== undefined) patch.telefone = fields.telefone ?? null;
    if (fields.email !== undefined) patch.email = fields.email ?? null;
    if (fields.empresa !== undefined) patch.empresa = fields.empresa ?? null;
    if (fields.anotacoes !== undefined) patch.anotacoes = fields.anotacoes ?? null;
    if (fields.is_group !== undefined) patch.is_group = Boolean(fields.is_group);
    if (fields.group_subject !== undefined) patch.group_subject = fields.group_subject ?? null;
    if (fields.participants_count !== undefined) patch.participants_count = fields.participants_count != null ? Number(fields.participants_count) : null;
    if (fields.is_business !== undefined) patch.is_business = Boolean(fields.is_business);
    if (fields.business_name !== undefined) patch.business_name = fields.business_name ?? null;
    if (fields.business_category !== undefined) patch.business_category = fields.business_category ?? null;
    if (fields.departamento_id !== undefined) patch.departamento_id = toIdOrNull(fields.departamento_id);
    if (fields.has_avatar !== undefined) patch.has_avatar = Boolean(fields.has_avatar);
    if (fields.avatar_updated_at !== undefined) patch.avatar_updated_at = fields.avatar_updated_at ?? null;
    if (fields.criado_em !== undefined) patch.criado_em = fields.criado_em;
    patch.atualizado_em = fields.atualizado_em ?? Date.now();
    await ref.update(patch);
    contactsCache = null;
    conversationsListCache.clear();
    return { id: snap.id, ...snap.data(), ...patch };
  },
};

const conversations = {
  async listWithRelations({ status, departamento, channel } = {}) {
    const cacheKey = `${status || ''}|${departamento || ''}|${channel || ''}`;
    const cached = conversationsListCache.get(cacheKey);
    if (isCacheFresh(cached, CONV_LIST_CACHE_TTL_MS)) {
      recordCacheHit(1);
      return clonePlainValue(cached.items);
    }

    let query = col('conversations');
    if (departamento) {
      query = query.where('departamento_id', '==', String(departamento));
    } else if (status && String(status) === 'resolvida') {
      query = query.where('status', '==', 'resolvida');
    } else if (channel) {
      query = query.where('channel', '==', normalizeChannel(channel));
    }

    const [snap, deptsMap, contactsMap, usersMap] = await Promise.all([
      query.get(),
      loadDepartmentsMap(),
      loadContactsMap(),
      loadUsersMap(),
    ]);
    recordRead(Math.max(1, snap.docs.length));

    const items = snap.docs.map(docToObject);
    let formatted = items.map((c) => formatConversationWithRelations(c, deptsMap, contactsMap, usersMap));
    if (status) {
      const targetStatus = String(status);
      formatted = formatted.filter((c) => c.status === targetStatus);
    }
    if (channel) {
      const targetChannel = normalizeChannel(channel);
      formatted = formatted.filter((c) => normalizeChannel(c.channel) === targetChannel);
    }

    const sorted = formatted.sort((a, b) => (Number(b.ultimo_atendimento_em || 0) - Number(a.ultimo_atendimento_em || 0)));
    conversationsListCache.set(cacheKey, { items: clonePlainValue(sorted), loadedAt: Date.now() });
    return sorted;
  },

  async listActiveAutoReply() {
    const snap = await col('conversations').where('ai_auto_reply', '==', true).get();
    return snap.docs
      .map(docToObject)
      .filter((c) => c && c.status !== 'resolvida');
  },

  async getById(id) {
    if (id === null || id === undefined || id === '') return null;
    const snap = await col('conversations').doc(String(id)).get();
    return docToObject(snap);
  },

  async getByIdWithRelations(id) {
    if (id === null || id === undefined || id === '') return null;
    const snap = await col('conversations').doc(String(id)).get();
    if (!snap.exists) return null;
    const conv = docToObject(snap);

    const [depto, contact, assigned] = await Promise.all([
      conv.departamento_id != null ? departments.getById(conv.departamento_id) : Promise.resolve(null),
      conv.contact_id != null ? contacts.getById(conv.contact_id) : Promise.resolve(null),
      conv.assigned_user_id != null ? users.getById(conv.assigned_user_id) : Promise.resolve(null),
    ]);

    const channel = normalizeChannel(conv.channel || (contact && contact.channel));
    const isGroup = channel !== 'whatsapp' ? false : Boolean(
      conv.is_group
      || (contact && contact.is_group)
      || String((contact && (contact.wa_jid || contact.wa_id)) || '').endsWith('@g.us')
    );

    const effectiveStatus = resolveEffectiveStatus({ ...conv, is_group: isGroup });
    const triageSource = resolveTriageSource({ ...conv, is_group: isGroup }, effectiveStatus);

    return {
      id: conv.id,
      channel,
      contact_id: conv.contact_id ?? null,
      departamento_id: conv.departamento_id ?? null,
      assigned_user_id: conv.assigned_user_id ?? null,
      status: effectiveStatus,
      triage_source: triageSource,
      is_group: isGroup,
      bot_paused: Boolean(conv.bot_paused),
      ai_disabled: Boolean(conv.ai_disabled),
      ai_auto_reply: Boolean(conv.ai_auto_reply),
      ai_auto_reply_manual: Boolean(conv.ai_auto_reply_manual),
      ai_auto_reply_activated_at: conv.ai_auto_reply_activated_at ?? null,
      ai_auto_reply_last_activity_at: conv.ai_auto_reply_last_activity_at ?? null,
      ai_briefing: conv.ai_briefing ?? null,
      triage_state: conv.triage_state ?? null,
      last_out_of_hours_at: conv.last_out_of_hours_at ?? null,
      last_customer_message_at: conv.last_customer_message_at ?? null,
      unread_count: Math.max(0, Math.floor(Number(conv.unread_count) || 0)),
      ultimo_atendimento_em: conv.ultimo_atendimento_em ?? null,
      criado_em: conv.criado_em ?? null,
      fechado_em: conv.fechado_em ?? null,
      departamento_nome: depto ? depto.nome : null,
      assigned_user_nome: assigned ? assigned.nome : null,
      wa_id: contact ? (contact.wa_id ?? null) : null,
      wa_jid: contact ? (contact.wa_jid ?? null) : null,
      ig_user_id: contact ? (contact.ig_user_id ?? null) : null,
      ig_username: contact ? (contact.ig_username ?? null) : null,
      fb_psid: contact ? (contact.fb_psid ?? null) : null,
      olx_user_id: contact ? (contact.olx_user_id ?? null) : null,
      olx_chat_id: conv.olx_chat_id ?? (contact ? (contact.olx_chat_id ?? null) : null),
      olx_ad_id: conv.olx_ad_id ?? (contact ? (contact.olx_ad_id ?? null) : null),
      olx_ad_title: conv.olx_ad_title ?? (contact ? (contact.olx_ad_title ?? null) : null),
      contato_nome: contact ? contact.nome : null,
      telefone: contact ? contact.telefone : null,
      contato_email: contact ? (contact.email ?? null) : null,
      contato_empresa: contact ? (contact.empresa ?? null) : null,
      contato_anotacoes: contact ? (contact.anotacoes ?? null) : null,
      contato_is_business: Boolean(contact && contact.is_business),
      contato_business_name: contact ? (contact.business_name ?? null) : null,
      contato_business_category: contact ? (contact.business_category ?? null) : null,
      group_subject: contact ? (contact.group_subject ?? contact.nome ?? null) : null,
      participants_count: contact && contact.participants_count != null ? Number(contact.participants_count) : null,
      contato_has_avatar: Boolean(contact && contact.has_avatar),
      contato_avatar_em: contact ? (contact.avatar_updated_at ?? null) : null,
    };
  },

  async findOpenByContactId(contactId) {
    if (contactId === null || contactId === undefined || contactId === '') return null;
    const snap = await col('conversations').where('contact_id', '==', String(contactId)).get();
    const open = snap.docs
      .map(docToObject)
      .filter((c) => c.status !== 'resolvida')
      .sort((a, b) => (Number(b.ultimo_atendimento_em || 0) - Number(a.ultimo_atendimento_em || 0)));
    return open[0] || null;
  },

  async findLatestByContactId(contactId) {
    if (contactId === null || contactId === undefined || contactId === '') return null;
    const snap = await col('conversations').where('contact_id', '==', String(contactId)).get();
    const items = snap.docs
      .map(docToObject)
      .sort((a, b) => (Number(b.criado_em || 0) - Number(a.criado_em || 0)));
    return items[0] || null;
  },

  async listByContactId(contactId) {
    if (contactId === null || contactId === undefined || contactId === '') return [];
    const snap = await col('conversations').where('contact_id', '==', String(contactId)).get();
    return snap.docs.map(docToObject);
  },

  async create(data) {
    const now = Date.now();
    const channel = normalizeChannel(data.channel);
    const isGroup = channel !== 'whatsapp' ? false : Boolean(data.is_group);
    const payload = {
      channel,
      contact_id: String(data.contact_id),
      departamento_id: toIdOrNull(data.departamento_id) || DEFAULT_DEPARTMENT_ID,
      assigned_user_id: toIdOrNull(data.assigned_user_id),
      status: data.status || 'pendente',
      is_group: isGroup,
      bot_paused: Boolean(data.bot_paused || isGroup),
      ai_disabled: Boolean(data.ai_disabled),
      ai_auto_reply: Boolean(data.ai_auto_reply), // padrão: false (desabilitado)
      ai_auto_reply_manual: Boolean(data.ai_auto_reply_manual),
      ai_auto_reply_activated_at: data.ai_auto_reply_activated_at ?? null,
      ai_auto_reply_last_activity_at: data.ai_auto_reply_last_activity_at ?? null,
      ai_briefing: data.ai_briefing ?? null,
      triage_state: data.triage_state ?? null,
      last_out_of_hours_at: data.last_out_of_hours_at ?? null,
      last_customer_message_at: data.last_customer_message_at ?? null,
      olx_chat_id: data.olx_chat_id ?? null,
      olx_ad_id: data.olx_ad_id ?? null,
      olx_ad_title: data.olx_ad_title ?? null,
      unread_count: Math.max(0, Math.floor(Number(data.unread_count) || 0)),
      ultimo_atendimento_em: data.ultimo_atendimento_em ?? now,
      criado_em: data.criado_em ?? now,
      fechado_em: data.fechado_em ?? null,
    };
    const ref = await col('conversations').add(payload);
    invalidateConversationCaches();
    return { id: ref.id, ...payload };
  },

  async update(id, fields = {}) {
    const ref = col('conversations').doc(String(id));
    const snap = await ref.get();
    if (!snap.exists) return null;
    const patch = {};
    if (fields.channel !== undefined) patch.channel = normalizeChannel(fields.channel);
    if (fields.contact_id !== undefined) patch.contact_id = String(fields.contact_id);
    if (fields.departamento_id !== undefined) patch.departamento_id = toIdOrNull(fields.departamento_id);
    if (fields.assigned_user_id !== undefined) patch.assigned_user_id = toIdOrNull(fields.assigned_user_id);
    if (fields.status !== undefined) patch.status = fields.status;
    if (fields.is_group !== undefined) patch.is_group = Boolean(fields.is_group);
    if (fields.bot_paused !== undefined) patch.bot_paused = Boolean(fields.bot_paused);
    if (fields.ai_disabled !== undefined) patch.ai_disabled = Boolean(fields.ai_disabled);
    if (fields.ai_auto_reply !== undefined) patch.ai_auto_reply = Boolean(fields.ai_auto_reply);
    if (fields.ai_auto_reply_manual !== undefined) patch.ai_auto_reply_manual = Boolean(fields.ai_auto_reply_manual);
    if (fields.ai_auto_reply_activated_at !== undefined) patch.ai_auto_reply_activated_at = fields.ai_auto_reply_activated_at ?? null;
    if (fields.ai_auto_reply_last_activity_at !== undefined) patch.ai_auto_reply_last_activity_at = fields.ai_auto_reply_last_activity_at ?? null;
    if (fields.ai_briefing !== undefined) patch.ai_briefing = fields.ai_briefing ?? null;
    if (fields.triage_state !== undefined) patch.triage_state = fields.triage_state ?? null;
    if (fields.last_out_of_hours_at !== undefined) patch.last_out_of_hours_at = fields.last_out_of_hours_at ?? null;
    if (fields.last_customer_message_at !== undefined) patch.last_customer_message_at = fields.last_customer_message_at ?? null;
    if (fields.olx_chat_id !== undefined) patch.olx_chat_id = fields.olx_chat_id ?? null;
    if (fields.olx_ad_id !== undefined) patch.olx_ad_id = fields.olx_ad_id ?? null;
    if (fields.olx_ad_title !== undefined) patch.olx_ad_title = fields.olx_ad_title ?? null;
    if (fields.unread_count !== undefined) patch.unread_count = Math.max(0, Math.floor(Number(fields.unread_count) || 0));
    if (fields.ultimo_atendimento_em !== undefined) patch.ultimo_atendimento_em = fields.ultimo_atendimento_em;
    if (fields.criado_em !== undefined) patch.criado_em = fields.criado_em;
    if (fields.fechado_em !== undefined) patch.fechado_em = fields.fechado_em;
    if (Object.keys(patch).length > 0) {
      await ref.update(patch);
      invalidateConversationCaches();
    }
    return { id: snap.id, ...snap.data(), ...patch };
  },

  async assignTransactional(id, assignedUserId, action, options = {}) {
    const firestore = getFirestore();
    const convId = String(id);
    const convRef = firestore.collection('conversations').doc(convId);
    const historyRef = firestore.collection('conversation_assignment_history').doc();
    const requireUnassignedPending = Boolean(options && options.requireUnassignedPending);

    return firestore.runTransaction(async (tx) => {
      const convSnap = await tx.get(convRef);
      if (!convSnap.exists) return null;
      const before = convSnap.data();
      if (requireUnassignedPending) {
        const alreadyAssigned = before.assigned_user_id != null && before.assigned_user_id !== '';
        const beforeEffective = resolveEffectiveStatus(before);
        if (alreadyAssigned || (beforeEffective !== 'pendente' && beforeEffective !== 'em_triagem' && beforeEffective !== 'aguardando_resposta')) {
          return { id: convSnap.id, ...before, _assignConflict: true };
        }
      }
      const now = Date.now();
      const resolvedUserId = toIdOrNull(assignedUserId);
      const resolvedAction = action || (before.assigned_user_id == null ? 'assumir' : 'transferir');
      const updates = {
        assigned_user_id: resolvedUserId,
        status: resolvedUserId ? 'em_atendimento' : 'pendente',
        bot_paused: true,
        ai_auto_reply: false,
        ai_auto_reply_manual: false,
        ai_auto_reply_activated_at: null,
        ai_auto_reply_last_activity_at: null,
        triage_state: null,
        ultimo_atendimento_em: now,
      };
      tx.update(convRef, updates);
      tx.set(historyRef, {
        conversation_id: convId,
        user_id: resolvedUserId,
        action: resolvedAction,
        criado_em: now,
      });
      invalidateConversationCaches();
      return { id: convSnap.id, ...before, ...updates };
    });
  },

  async addHistory({ conversation_id, user_id = null, action, criado_em }) {
    const payload = {
      conversation_id: String(conversation_id),
      user_id: toIdOrNull(user_id),
      action: String(action || 'atualizar'),
      criado_em: criado_em ?? Date.now(),
    };
    const ref = await col('conversation_assignment_history').add(payload);
    return { id: ref.id, ...payload };
  },

  async removeCascade(id) {
    if (id === null || id === undefined || id === '') return null;
    const convId = String(id);
    const firestore = getFirestore();
    const convRef = firestore.collection('conversations').doc(convId);
    const convSnap = await convRef.get();
    if (!convSnap.exists) return null;

    const convData = convSnap.data() || {};
    const [msgsSnap, histSnap] = await Promise.all([
      col('messages').where('conversation_id', '==', convId).get(),
      col('conversation_assignment_history').where('conversation_id', '==', convId).get(),
    ]);

    const mediaPaths = [];
    const refsToDelete = [];
    for (const doc of msgsSnap.docs) {
      const d = doc.data();
      if (d && d.media_path) mediaPaths.push(String(d.media_path));
      refsToDelete.push(doc.ref);
    }
    for (const doc of histSnap.docs) {
      refsToDelete.push(doc.ref);
    }
    refsToDelete.push(convRef);

    for (let i = 0; i < refsToDelete.length; i += MAX_BATCH_OPS) {
      const chunk = refsToDelete.slice(i, i + MAX_BATCH_OPS);
      const batch = firestore.batch();
      for (const ref of chunk) {
        batch.delete(ref);
      }
      await batch.commit();
    }
    invalidateConversationCaches(convId);

    return {
      deleted: true,
      contact_id: convData.contact_id ?? null,
      deleted_messages: msgsSnap.docs.length,
      deleted_history: histSnap.docs.length,
      media_paths: mediaPaths,
    };
  },

  async getHistoryWithUsers(conversationId) {
    if (conversationId === null || conversationId === undefined || conversationId === '') return [];
    const [snap, usersMap] = await Promise.all([
      col('conversation_assignment_history').where('conversation_id', '==', String(conversationId)).get(),
      loadUsersMap(),
    ]);
    return snap.docs
      .map((doc) => {
        const data = doc.data();
        const user = data.user_id != null ? usersMap.get(String(data.user_id)) : null;
        return {
          id: doc.id,
          conversation_id: data.conversation_id ?? null,
          user_id: data.user_id ?? null,
          action: data.action ?? null,
          criado_em: data.criado_em ?? null,
          usuario_nome: user ? user.nome : null,
        };
      })
      .sort((a, b) => (Number(a.criado_em || 0) - Number(b.criado_em || 0)));
  },
};

const messages = {
  async listByConversationWithUsers(conversationId) {
    if (conversationId === null || conversationId === undefined || conversationId === '') return [];
    const convKey = String(conversationId);
    const cached = messagesByConvCache.get(convKey);
    if (isCacheFresh(cached, SHORT_CACHE_TTL_MS)) {
      recordCacheHit(1);
      const usersMap = await loadUsersMap();
      return cached.docs
        .map((d) => {
          const user = d.user_id != null ? usersMap.get(String(d.user_id)) : null;
          return formatMessage(d.id, d, user ? user.nome : null);
        })
        .sort((a, b) => (Number(a.criado_em || 0) - Number(b.criado_em || 0)));
    }

    const [snap, usersMap] = await Promise.all([
      col('messages').where('conversation_id', '==', convKey).get(),
      loadUsersMap(),
    ]);
    recordRead(Math.max(1, snap.docs.length));

    const rawDocs = snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    if (messagesByConvCache.size >= MAX_MESSAGES_CACHE_CONVS) {
      const oldestKey = messagesByConvCache.keys().next().value;
      if (oldestKey !== undefined) messagesByConvCache.delete(oldestKey);
    }
    messagesByConvCache.set(convKey, { docs: clonePlainValue(rawDocs), loadedAt: Date.now() });

    return rawDocs
      .map((data) => {
        const user = data.user_id != null ? usersMap.get(String(data.user_id)) : null;
        return formatMessage(data.id, data, user ? user.nome : null);
      })
      .sort((a, b) => (Number(a.criado_em || 0) - Number(b.criado_em || 0)));
  },

  async listIncomingByConversationIds(conversationIds) {
    if (!Array.isArray(conversationIds) || conversationIds.length === 0) return [];
    const uniqueIds = Array.from(new Set(conversationIds.filter((id) => id !== null && id !== undefined && id !== '').map(String)));
    if (uniqueIds.length === 0) return [];
    const snaps = await Promise.all(
      uniqueIds.map((convId) => col('messages').where('conversation_id', '==', convId).get())
    );
    const out = [];
    for (const snap of snaps) {
      for (const doc of snap.docs) {
        const data = doc.data();
        if (data && data.direction === 'incoming') {
          out.push({
            id: doc.id,
            conversation_id: data.conversation_id ?? null,
            direction: data.direction,
            type: data.type ?? 'text',
            criado_em: Number(data.criado_em || data.wa_timestamp || 0),
          });
        }
      }
    }
    return out.sort((a, b) => a.criado_em - b.criado_em);
  },

  async getById(id) {
    if (id === null || id === undefined || id === '') return null;
    const snap = await col('messages').doc(String(id)).get();
    return docToObject(snap);
  },

  async getByIdWithUser(id) {
    if (id === null || id === undefined || id === '') return null;
    const snap = await col('messages').doc(String(id)).get();
    if (!snap.exists) return null;
    const data = snap.data();
    const user = data.user_id != null ? await users.getById(data.user_id) : null;
    return formatMessage(snap.id, data, user ? user.nome : null);
  },

  async getByWaMessageId(waMessageId) {
    if (waMessageId === null || waMessageId === undefined || waMessageId === '') return null;
    const snap = await col('messages').where('wa_message_id', '==', String(waMessageId)).limit(1).get();
    if (snap.empty) return null;
    return docToObject(snap.docs[0]);
  },

  async getByIgMessageId(igMessageId) {
    if (igMessageId === null || igMessageId === undefined || igMessageId === '') return null;
    const snap = await col('messages').where('ig_message_id', '==', String(igMessageId)).limit(1).get();
    if (snap.empty) return null;
    return docToObject(snap.docs[0]);
  },

  async getByFbMessageId(fbMessageId) {
    if (fbMessageId === null || fbMessageId === undefined || fbMessageId === '') return null;
    const snap = await col('messages').where('fb_message_id', '==', String(fbMessageId)).limit(1).get();
    if (snap.empty) return null;
    return docToObject(snap.docs[0]);
  },

  async getByOlxMessageId(olxMessageId) {
    if (olxMessageId === null || olxMessageId === undefined || olxMessageId === '') return null;
    const snap = await col('messages').where('olx_message_id', '==', String(olxMessageId)).limit(1).get();
    if (snap.empty) return null;
    return docToObject(snap.docs[0]);
  },

  async create(data) {
    const now = Date.now();
    const inferredChannel = data.channel
      || (data.ig_message_id ? 'instagram' : (data.fb_message_id ? 'facebook' : (data.olx_message_id ? 'olx' : 'whatsapp')));
    const channel = normalizeChannel(inferredChannel);
    const payload = {
      channel,
      conversation_id: String(data.conversation_id),
      wa_message_id: data.wa_message_id ?? null,
      ig_message_id: data.ig_message_id ?? null,
      fb_message_id: data.fb_message_id ?? null,
      olx_message_id: data.olx_message_id ?? null,
      external_message_id: data.external_message_id ?? data.wa_message_id ?? data.ig_message_id ?? data.fb_message_id ?? data.olx_message_id ?? null,
      direction: data.direction || 'incoming',
      user_id: toIdOrNull(data.user_id),
      sender_name: data.sender_name ?? null,
      sender_jid: data.sender_jid ?? null,
      content: data.content ?? '',
      type: data.type || 'text',
      media_path: data.media_path ?? null,
      media_name: data.media_name ?? null,
      media_mime: data.media_mime ?? null,
      ptt: Boolean(data.ptt),
      ptv: Boolean(data.ptv),
      gif_playback: Boolean(data.gif_playback),
      audio_duration: data.audio_duration ?? null,
      audio_waveform: Array.isArray(data.audio_waveform) ? data.audio_waveform : null,
      is_automation: Boolean(data.is_automation),
      automation_id: data.automation_id ?? null,
      status: data.status || 'enviado',
      wa_timestamp: data.wa_timestamp ?? null,
      criado_em: data.criado_em ?? now,
    };
    const ref = await col('messages').add(payload);
    invalidateConversationCaches(payload.conversation_id);
    return { id: ref.id, ...payload };
  },

  async update(id, fields = {}) {
    const ref = col('messages').doc(String(id));
    const snap = await ref.get();
    if (!snap.exists) return null;
    const patch = {};
    if (fields.channel !== undefined) patch.channel = normalizeChannel(fields.channel);
    if (fields.conversation_id !== undefined) patch.conversation_id = String(fields.conversation_id);
    if (fields.wa_message_id !== undefined) patch.wa_message_id = fields.wa_message_id ?? null;
    if (fields.ig_message_id !== undefined) patch.ig_message_id = fields.ig_message_id ?? null;
    if (fields.fb_message_id !== undefined) patch.fb_message_id = fields.fb_message_id ?? null;
    if (fields.olx_message_id !== undefined) patch.olx_message_id = fields.olx_message_id ?? null;
    if (fields.external_message_id !== undefined) patch.external_message_id = fields.external_message_id ?? null;
    if (fields.direction !== undefined) patch.direction = fields.direction;
    if (fields.user_id !== undefined) patch.user_id = toIdOrNull(fields.user_id);
    if (fields.sender_name !== undefined) patch.sender_name = fields.sender_name ?? null;
    if (fields.sender_jid !== undefined) patch.sender_jid = fields.sender_jid ?? null;
    if (fields.content !== undefined) patch.content = fields.content;
    if (fields.type !== undefined) patch.type = fields.type;
    if (fields.media_path !== undefined) patch.media_path = fields.media_path ?? null;
    if (fields.media_name !== undefined) patch.media_name = fields.media_name ?? null;
    if (fields.media_mime !== undefined) patch.media_mime = fields.media_mime ?? null;
    if (fields.ptt !== undefined) patch.ptt = Boolean(fields.ptt);
    if (fields.audio_duration !== undefined) patch.audio_duration = fields.audio_duration ?? null;
    if (fields.audio_waveform !== undefined) patch.audio_waveform = Array.isArray(fields.audio_waveform) ? fields.audio_waveform : null;
    if (fields.is_automation !== undefined) patch.is_automation = Boolean(fields.is_automation);
    if (fields.automation_id !== undefined) patch.automation_id = fields.automation_id ?? null;
    if (fields.status !== undefined) patch.status = fields.status;
    if (fields.wa_timestamp !== undefined) patch.wa_timestamp = fields.wa_timestamp ?? null;
    if (fields.criado_em !== undefined) patch.criado_em = fields.criado_em;
    if (Object.keys(patch).length > 0) {
      await ref.update(patch);
      const prevData = snap.data() || {};
      invalidateConversationCaches(patch.conversation_id || prevData.conversation_id || null);
    }
    return { id: snap.id, ...snap.data(), ...patch };
  },
};

// Configurações sensíveis de canais (ex.: tokens do Instagram) — fora de COLLECTIONS (não entra em backup ZIP)
const channelConfigs = {
  async get(channelName) {
    const id = String(channelName || '').trim().toLowerCase();
    if (!id) return null;
    const cached = channelConfigsCache.get(id);
    if (isCacheFresh(cached)) {
      return cached.value ? clonePlainValue(cached.value) : null;
    }
    const snap = await col('channel_configs').doc(id).get();
    const obj = docToObject(snap);
    channelConfigsCache.set(id, { value: obj ? clonePlainValue(obj) : null, loadedAt: Date.now() });
    return obj;
  },

  async set(channelName, data = {}) {
    const id = String(channelName || '').trim().toLowerCase();
    if (!id) throw new Error('channelName obrigatório');
    const ref = col('channel_configs').doc(id);
    const snap = await ref.get();
    const prev = snap.exists ? (snap.data() || {}) : {};
    const next = {
      ...prev,
      ...data,
      updated_at: Date.now(),
    };
    await ref.set(next);
    const result = { id, ...next };
    channelConfigsCache.set(id, { value: clonePlainValue(result), loadedAt: Date.now() });
    return result;
  },
};

const quickReplies = {
  async listVisibleWithRelations(userId, departamentoId) {
    const [snap, usersMap, deptsMap] = await Promise.all([
      col('quick_replies').get(),
      loadUsersMap(),
      loadDepartmentsMap(),
    ]);
    const uid = toIdOrNull(userId);
    const deptId = toIdOrNull(departamentoId);

    return snap.docs
      .map(docToObject)
      .filter((qr) => {
        const hasUser = toIdOrNull(qr.user_id) !== null;
        const hasDept = toIdOrNull(qr.departamento_id) !== null;
        if (!hasUser && !hasDept) return true;
        if (uid !== null && hasUser && String(qr.user_id) === uid) return true;
        if (deptId !== null && hasDept && String(qr.departamento_id) === deptId) return true;
        return false;
      })
      .map((qr) => {
        const user = qr.user_id != null ? usersMap.get(String(qr.user_id)) : null;
        const depto = qr.departamento_id != null ? deptsMap.get(String(qr.departamento_id)) : null;
        return {
          ...qr,
          usuario_nome: user ? user.nome : null,
          departamento_nome: depto ? depto.nome : null,
        };
      })
      .sort((a, b) => compareTextAsc(a.nome, b.nome));
  },

  async getById(id) {
    if (id === null || id === undefined || id === '') return null;
    const snap = await col('quick_replies').doc(String(id)).get();
    return docToObject(snap);
  },

  async create(data) {
    const payload = {
      user_id: toIdOrNull(data.user_id),
      departamento_id: toIdOrNull(data.departamento_id),
      nome: data.nome,
      texto: data.texto,
      uso_count: Number(data.uso_count ?? 0),
      audio_path: data.audio_path || null,
      audio_mime: data.audio_mime || null,
      audio_duration: data.audio_duration != null ? Number(data.audio_duration) : null,
      audio_waveform: Array.isArray(data.audio_waveform) ? data.audio_waveform : null,
      audio_voice: data.audio_voice || null,
      criado_em: data.criado_em ?? Date.now(),
    };
    const ref = await col('quick_replies').add(payload);
    return { id: ref.id, ...payload };
  },

  async update(id, fields = {}) {
    const ref = col('quick_replies').doc(String(id));
    const snap = await ref.get();
    if (!snap.exists) return null;
    const patch = {};
    if (fields.user_id !== undefined) patch.user_id = toIdOrNull(fields.user_id);
    if (fields.departamento_id !== undefined) patch.departamento_id = toIdOrNull(fields.departamento_id);
    if (fields.nome !== undefined) patch.nome = fields.nome;
    if (fields.texto !== undefined) patch.texto = fields.texto;
    if (fields.uso_count !== undefined) patch.uso_count = Number(fields.uso_count);
    if (fields.audio_path !== undefined) patch.audio_path = fields.audio_path || null;
    if (fields.audio_mime !== undefined) patch.audio_mime = fields.audio_mime || null;
    if (fields.audio_duration !== undefined) patch.audio_duration = fields.audio_duration != null ? Number(fields.audio_duration) : null;
    if (fields.audio_waveform !== undefined) patch.audio_waveform = Array.isArray(fields.audio_waveform) ? fields.audio_waveform : null;
    if (fields.audio_voice !== undefined) patch.audio_voice = fields.audio_voice || null;
    if (Object.keys(patch).length > 0) {
      await ref.update(patch);
    }
    return { id: snap.id, ...snap.data(), ...patch };
  },

  async remove(id) {
    await col('quick_replies').doc(String(id)).delete();
    return true;
  },
};

const DEFAULT_AUTOMATION_SETTINGS = {
  id: 'global',
  habilitado: true,
  fuso_horario: 'America/Sao_Paulo',
  pausar_quando_atribuida: true,
  cooldown_fora_horario_min: 60,
  delay_geral_max_segundos: 5,
  horario_atendimento: {
    habilitado: false,
    dias: {
      '0': { ativo: false, inicio: '08:00', fim: '12:00' },
      '1': { ativo: true, inicio: '08:00', fim: '18:00' },
      '2': { ativo: true, inicio: '08:00', fim: '18:00' },
      '3': { ativo: true, inicio: '08:00', fim: '18:00' },
      '4': { ativo: true, inicio: '08:00', fim: '18:00' },
      '5': { ativo: true, inicio: '08:00', fim: '18:00' },
      '6': { ativo: true, inicio: '08:00', fim: '12:00' },
    },
  },
};

function mergeAutomationSettings(raw) {
  const base = clonePlainValue(DEFAULT_AUTOMATION_SETTINGS);
  if (!raw || typeof raw !== 'object') return base;
  const out = {
    ...base,
    habilitado: raw.habilitado !== undefined ? Boolean(raw.habilitado) : base.habilitado,
    fuso_horario: typeof raw.fuso_horario === 'string' && raw.fuso_horario.trim() ? raw.fuso_horario.trim() : base.fuso_horario,
    pausar_quando_atribuida: raw.pausar_quando_atribuida !== undefined ? Boolean(raw.pausar_quando_atribuida) : base.pausar_quando_atribuida,
    cooldown_fora_horario_min: Number.isFinite(Number(raw.cooldown_fora_horario_min)) && Number(raw.cooldown_fora_horario_min) >= 0
      ? Math.round(Number(raw.cooldown_fora_horario_min))
      : base.cooldown_fora_horario_min,
    delay_geral_max_segundos: raw.delay_geral_max_segundos !== undefined
      && raw.delay_geral_max_segundos !== null
      && String(raw.delay_geral_max_segundos).trim() !== ''
      && Number.isFinite(Number(raw.delay_geral_max_segundos))
      ? Math.max(0, Math.min(120, Math.floor(Number(raw.delay_geral_max_segundos))))
      : base.delay_geral_max_segundos,
    atualizado_em: raw.atualizado_em ?? null,
  };
  const rawHorario = raw.horario_atendimento && typeof raw.horario_atendimento === 'object' ? raw.horario_atendimento : {};
  out.horario_atendimento = {
    habilitado: rawHorario.habilitado !== undefined ? Boolean(rawHorario.habilitado) : base.horario_atendimento.habilitado,
    dias: { ...base.horario_atendimento.dias },
  };
  if (rawHorario.dias && typeof rawHorario.dias === 'object') {
    for (let d = 0; d <= 6; d += 1) {
      const key = String(d);
      const dayRaw = rawHorario.dias[key];
      if (dayRaw && typeof dayRaw === 'object') {
        out.horario_atendimento.dias[key] = {
          ativo: Boolean(dayRaw.ativo),
          inicio: typeof dayRaw.inicio === 'string' && /^\d{2}:\d{2}$/.test(dayRaw.inicio) ? dayRaw.inicio : base.horario_atendimento.dias[key].inicio,
          fim: typeof dayRaw.fim === 'string' && /^\d{2}:\d{2}$/.test(dayRaw.fim) ? dayRaw.fim : base.horario_atendimento.dias[key].fim,
        };
      }
    }
  }
  return out;
}

const automations = {
  async list() {
    if (isCacheFresh(automationsCache, SHORT_CACHE_TTL_MS)) {
      recordCacheHit(1);
      return clonePlainValue(automationsCache.items);
    }
    const snap = await col('automations').get();
    recordRead(Math.max(1, snap.docs.length));
    const items = snap.docs
      .map(docToObject)
      .sort((a, b) => {
        const pa = Number(a.prioridade ?? 100);
        const pb = Number(b.prioridade ?? 100);
        if (pa !== pb) return pa - pb;
        return Number(a.criado_em || 0) - Number(b.criado_em || 0);
      });
    automationsCache = { items: clonePlainValue(items), loadedAt: Date.now() };
    return items;
  },

  async getById(id) {
    if (id === null || id === undefined || id === '') return null;
    const snap = await col('automations').doc(String(id)).get();
    return docToObject(snap);
  },

  async create(data) {
    const now = Date.now();
    const payload = {
      nome: String(data.nome || '').trim(),
      descricao: data.descricao ? String(data.descricao).trim() : null,
      ativo: data.ativo !== undefined ? Boolean(data.ativo) : true,
      prioridade: Number.isFinite(Number(data.prioridade)) ? Number(data.prioridade) : 100,
      evento: String(data.evento || 'message_received'),
      condicoes: clonePlainValue(data.condicoes || { match_type: 'any', valores: [] }),
      acoes: clonePlainValue(Array.isArray(data.acoes) ? data.acoes : []),
      parar_fluxo: data.parar_fluxo !== undefined ? Boolean(data.parar_fluxo) : true,
      criado_em: data.criado_em ?? now,
      atualizado_em: data.atualizado_em ?? now,
    };
    const ref = await col('automations').add(payload);
    automationsCache = null;
    return { id: ref.id, ...payload };
  },

  async update(id, fields = {}) {
    const ref = col('automations').doc(String(id));
    const snap = await ref.get();
    if (!snap.exists) return null;
    const patch = {};
    if (fields.nome !== undefined) patch.nome = String(fields.nome || '').trim();
    if (fields.descricao !== undefined) patch.descricao = fields.descricao ? String(fields.descricao).trim() : null;
    if (fields.ativo !== undefined) patch.ativo = Boolean(fields.ativo);
    if (fields.prioridade !== undefined && Number.isFinite(Number(fields.prioridade))) patch.prioridade = Number(fields.prioridade);
    if (fields.evento !== undefined) patch.evento = String(fields.evento);
    if (fields.condicoes !== undefined) patch.condicoes = clonePlainValue(fields.condicoes || {});
    if (fields.acoes !== undefined) patch.acoes = clonePlainValue(Array.isArray(fields.acoes) ? fields.acoes : []);
    if (fields.parar_fluxo !== undefined) patch.parar_fluxo = Boolean(fields.parar_fluxo);
    patch.atualizado_em = Date.now();
    await ref.update(patch);
    automationsCache = null;
    return { id: snap.id, ...snap.data(), ...patch };
  },

  async remove(id) {
    await col('automations').doc(String(id)).delete();
    automationsCache = null;
    return true;
  },

  async reorder(ids = []) {
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const firestore = getFirestore();
    const now = Date.now();
    const cleanIds = ids.map((x) => String(x)).filter(Boolean);
    for (let i = 0; i < cleanIds.length; i += MAX_BATCH_OPS) {
      const chunk = cleanIds.slice(i, i + MAX_BATCH_OPS);
      const batch = firestore.batch();
      chunk.forEach((docId, offset) => {
        const prio = (i + offset + 1) * 10;
        const ref = firestore.collection('automations').doc(docId);
        batch.update(ref, { prioridade: prio, atualizado_em: now });
      });
      await batch.commit();
    }
    automationsCache = null;
    return automations.list();
  },
};

const automationSettings = {
  getDefaultSettings() {
    return clonePlainValue(DEFAULT_AUTOMATION_SETTINGS);
  },

  async get() {
    if (isCacheFresh(automationSettingsCache)) {
      return clonePlainValue(automationSettingsCache.value);
    }
    const snap = await col('automation_settings').doc('global').get();
    const merged = snap.exists ? mergeAutomationSettings(snap.data()) : mergeAutomationSettings(null);
    automationSettingsCache = { value: clonePlainValue(merged), loadedAt: Date.now() };
    return merged;
  },

  async save(data = {}) {
    automationSettingsCache = null;
    const existing = await automationSettings.get();
    const merged = mergeAutomationSettings({
      ...existing,
      ...data,
      horario_atendimento: data.horario_atendimento
        ? { ...existing.horario_atendimento, ...data.horario_atendimento }
        : existing.horario_atendimento,
      atualizado_em: Date.now(),
    });
    const toStore = { ...merged };
    delete toStore.id;
    await col('automation_settings').doc('global').set(toStore);
    automationSettingsCache = { value: clonePlainValue(merged), loadedAt: Date.now() };
    return merged;
  },
};

const automationLogs = {
  async create(entry = {}) {
    const payload = {
      conversation_id: toIdOrNull(entry.conversation_id),
      contact_id: toIdOrNull(entry.contact_id),
      automation_id: toIdOrNull(entry.automation_id),
      automation_nome: entry.automation_nome ?? null,
      evento: entry.evento ? String(entry.evento) : null,
      mensagem_recebida: entry.mensagem_recebida != null ? String(entry.mensagem_recebida).slice(0, 300) : '',
      acoes_executadas: Array.isArray(entry.acoes_executadas) ? entry.acoes_executadas.map(String) : [],
      departamento_destino_id: toIdOrNull(entry.departamento_destino_id),
      erro: entry.erro ? String(entry.erro) : null,
      criado_em: entry.criado_em ?? Date.now(),
    };
    const ref = await col('automation_logs').add(payload);
    return { id: ref.id, ...payload };
  },

  async list({ limit = 200, automationId = null, evento = null, conversationId = null } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 200, 500));
    const hasFilter = Boolean(automationId || evento || conversationId);
    const fetchLimit = hasFilter ? Math.max(safeLimit * 5, 500) : safeLimit;
    const snap = await col('automation_logs').orderBy('criado_em', 'desc').limit(fetchLimit).get();
    let items = snap.docs.map(docToObject);
    if (automationId) {
      items = items.filter((l) => String(l.automation_id) === String(automationId));
    }
    if (evento) {
      items = items.filter((l) => l.evento === String(evento));
    }
    if (conversationId) {
      items = items.filter((l) => String(l.conversation_id) === String(conversationId));
    }
    return items.slice(0, safeLimit);
  },
};

const auditLogs = {
  async create({ user_id = null, action, entity = null, entity_id = null, details = null, ip = null, created_at }) {
    let normalizedDetails = null;
    if (details !== null && details !== undefined) {
      normalizedDetails = typeof details === 'string' ? details : JSON.stringify(details);
    }
    const payload = {
      user_id: toIdOrNull(user_id),
      action: String(action),
      entity: entity ?? null,
      entity_id: toIdOrNull(entity_id),
      details: normalizedDetails,
      ip: ip ?? null,
      created_at: created_at ?? Date.now(),
    };
    const ref = await col('audit_logs').add(payload);
    return { id: ref.id, ...payload };
  },

  async listWithUsers({ usuario, action, limit = 500 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 500, 1000));
    const usuarioFilter = toIdOrNull(usuario);
    const actionFilter = action ? String(action) : null;

    let query = col('audit_logs').orderBy('created_at', 'desc');
    if (!usuarioFilter && !actionFilter) {
      query = query.limit(safeLimit);
    }

    const [snap, usersMap] = await Promise.all([
      query.get(),
      loadUsersMap(),
    ]);

    let items = snap.docs.map(docToObject);
    if (usuarioFilter) {
      items = items.filter((l) => String(l.user_id) === usuarioFilter);
    }
    if (actionFilter) {
      items = items.filter((l) => l.action === actionFilter);
    }

    return items.slice(0, safeLimit).map((l) => {
      const user = l.user_id != null ? usersMap.get(String(l.user_id)) : null;
      return {
        id: l.id,
        user_id: l.user_id ?? null,
        action: l.action ?? null,
        entity: l.entity ?? null,
        entity_id: l.entity_id ?? null,
        details: l.details ?? null,
        ip: l.ip ?? null,
        created_at: l.created_at ?? null,
        usuario_nome: user ? user.nome : null,
      };
    });
  },
};

const stats = {
  async getDashboardStats({ period = 'all', now = Date.now() } = {}) {
    const periodKey = String(period || 'all');
    const cached = dashboardStatsCache.get(periodKey);
    if (isCacheFresh(cached, CACHE_TTL_MS)) {
      recordCacheHit(1);
      return clonePlainValue(cached.value);
    }

    // Economia de leituras Spark: para períodos finitos (today/7d/30d), filtra mensagens e logs por criado_em >= startMs (1 where simples, zero índice composto)
    let periodStartMs = 0;
    if (periodKey === 'today') periodStartMs = now - (2 * 24 * 60 * 60 * 1000);
    else if (periodKey === '7d') periodStartMs = now - (8 * 24 * 60 * 60 * 1000);
    else if (periodKey === '30d') periodStartMs = now - (31 * 24 * 60 * 60 * 1000);

    const msgsQuery = periodStartMs > 0
      ? col('messages').where('criado_em', '>=', periodStartMs)
      : col('messages');
    const autoLogsQuery = periodStartMs > 0
      ? col('automation_logs').where('criado_em', '>=', periodStartMs)
      : col('automation_logs');

    const [convsSnap, msgsSnap, usersMap, deptsMap, histSnap, autoLogsSnap] = await Promise.all([
      col('conversations').get(),
      msgsQuery.get(),
      loadUsersMap(),
      loadDepartmentsMap(),
      col('conversation_assignment_history').get(),
      autoLogsQuery.get(),
    ]);
    recordRead(
      Math.max(1, convsSnap.docs.length)
      + Math.max(1, msgsSnap.docs.length)
      + Math.max(1, histSnap.docs.length)
      + Math.max(1, autoLogsSnap.docs.length)
    );

    const result = computeDashboardMetrics({
      conversations: convsSnap.docs.map(docToObject),
      messages: msgsSnap.docs.map(docToObject),
      users: Array.from(usersMap.values()),
      departments: Array.from(deptsMap.values()),
      assignmentHistory: histSnap.docs.map(docToObject),
      automationLogs: autoLogsSnap.docs.map(docToObject),
      period,
      now,
      resolveEffectiveStatus,
    });
    dashboardStatsCache.set(periodKey, { value: clonePlainValue(result), loadedAt: Date.now() });
    return result;
  },
};

const backup = {
  async exportSnapshot() {
    const collections = {};
    for (const name of COLLECTIONS) {
      const snap = await col(name).get();
      collections[name] = snap.docs.map((doc) => ({
        id: doc.id,
        data: clonePlainValue(doc.data()),
      }));
    }
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      collections,
    };
  },

  async restoreSnapshot(snapshot, { preserveUserId } = {}) {
    const createValidationError = (message) => {
      const err = new Error(message);
      err.status = 400;
      err.code = 'backup_invalido';
      return err;
    };

    const isPlainObj = (value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const proto = Object.getPrototypeOf(value);
      return proto === Object.prototype || proto === null;
    };

    if (!isPlainObj(snapshot) || !isPlainObj(snapshot.collections)) {
      throw createValidationError('Snapshot de backup inválido: campo "collections" ausente.');
    }

    const validatedCollections = new Map();
    let validCollectionCount = 0;

    for (const name of COLLECTIONS) {
      if (!Object.prototype.hasOwnProperty.call(snapshot.collections, name)) {
        continue;
      }
      const rawList = snapshot.collections[name];
      if (!Array.isArray(rawList)) {
        throw createValidationError(`Snapshot de backup inválido: coleção "${name}" deve ser um array.`);
      }
      validCollectionCount += 1;

      const deduped = new Map();
      for (let idx = 0; idx < rawList.length; idx += 1) {
        const entry = rawList[idx];
        if (!isPlainObj(entry)) {
          throw createValidationError(`Snapshot de backup inválido: entrada ${idx} da coleção "${name}" deve ser um objeto.`);
        }
        const rawId = entry.id;
        const validPrimitiveId = (
          typeof rawId === 'string'
          || (typeof rawId === 'number' && Number.isFinite(rawId))
          || typeof rawId === 'boolean'
        );
        if (!validPrimitiveId || String(rawId).trim() === '') {
          throw createValidationError(`Snapshot de backup inválido: entrada ${idx} da coleção "${name}" possui "id" inválido.`);
        }
        if (!isPlainObj(entry.data)) {
          throw createValidationError(`Snapshot de backup inválido: entrada ${idx} da coleção "${name}" possui "data" inválido.`);
        }
        deduped.set(String(rawId), clonePlainValue(entry.data));
      }

      validatedCollections.set(name, deduped);
    }

    if (validCollectionCount === 0) {
      throw createValidationError('Snapshot de backup inválido: nenhuma coleção válida encontrada.');
    }

    const firestore = getFirestore();
    const preserveUid = toIdOrNull(preserveUserId);
    const operations = [];
    let restored = 0;
    let deleted = 0;
    let preserved = false;

    for (const [name, incomingMap] of validatedCollections.entries()) {
      const existingSnap = await col(name).get();

      for (const [docId, data] of incomingMap.entries()) {
        operations.push({
          type: 'set',
          ref: firestore.collection(name).doc(docId),
          data,
        });
        restored += 1;
      }

      for (const doc of existingSnap.docs) {
        if (incomingMap.has(doc.id)) continue;
        if (name === 'users' && preserveUid !== null && doc.id === preserveUid) {
          preserved = true;
          continue;
        }
        operations.push({
          type: 'delete',
          ref: firestore.collection(name).doc(doc.id),
        });
        deleted += 1;
      }
    }

    let batches = 0;
    try {
      for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
        const chunk = operations.slice(i, i + MAX_BATCH_OPS);
        const batch = firestore.batch();
        for (const op of chunk) {
          if (op.type === 'set') {
            batch.set(op.ref, op.data);
          } else {
            batch.delete(op.ref);
          }
        }
        await batch.commit();
        batches += 1;
      }
    } finally {
      clearCache();
    }
    return { restored, deleted, batches, preservedUser: preserved };
  },
};

async function seedRolesAndPermissions(now) {
  const firestore = getFirestore();
  const created = { roles: 0, permissions: 0, department: false, automation_settings: false };
  const batchOps = [];

  const [rolesSnap, permsSnap, deptsSnap, autoSettingsSnap] = await Promise.all([
    col('roles').get(),
    col('permissions').get(),
    col('departments').limit(1).get(),
    col('automation_settings').doc('global').get(),
  ]);

  const existingRoles = new Map();
  for (const doc of rolesSnap.docs) {
    existingRoles.set(doc.id, doc.data() || {});
  }

  if (existingRoles.size === 0) {
    for (const role of defaultRoles) {
      batchOps.push({
        type: 'set',
        ref: col('roles').doc(role.id),
        data: {
          nome: role.nome,
          descricao: role.descricao,
          nivel: role.nivel,
          permissions: [...role.permissions],
          criado_em: now,
        },
      });
      created.roles += 1;
    }
  } else {
    // Migração aditiva idempotente: garante que roles/admin possua todas as permissões padrão
    const adminData = existingRoles.get('admin');
    if (adminData) {
      const currentPerms = Array.isArray(adminData.permissions) ? adminData.permissions : [];
      const mergedPerms = Array.from(new Set([...currentPerms, ...defaultPermissions.map((p) => p.codigo)]));
      if (mergedPerms.length !== currentPerms.length) {
        batchOps.push({
          type: 'update',
          ref: col('roles').doc('admin'),
          data: { permissions: mergedPerms },
        });
      }
    }

    const roleAdditiveMigrations = [
      { roleId: 'supervisor', required: ['ig.view_status', 'fb.view_status', 'olx.view_status', 'ai.use'] },
      { roleId: 'atendente', required: ['contacts.edit', 'ig.view_status', 'fb.view_status', 'olx.view_status', 'ai.use'] },
    ];
    for (const mig of roleAdditiveMigrations) {
      const rData = existingRoles.get(mig.roleId);
      if (rData) {
        const currentPerms = Array.isArray(rData.permissions) ? rData.permissions : [];
        const missing = mig.required.filter((p) => !currentPerms.includes(p));
        if (missing.length > 0) {
          const mergedPerms = Array.from(new Set([...currentPerms, ...missing]));
          batchOps.push({
            type: 'update',
            ref: col('roles').doc(mig.roleId),
            data: { permissions: mergedPerms },
          });
        }
      }
    }
  }

  const existingPermIds = new Set(permsSnap.docs.map((d) => d.id));
  for (const perm of defaultPermissions) {
    if (!existingPermIds.has(perm.codigo)) {
      batchOps.push({
        type: 'set',
        ref: col('permissions').doc(perm.codigo),
        data: {
          codigo: perm.codigo,
          descricao: perm.descricao,
          modulo: perm.modulo,
        },
      });
      created.permissions += 1;
    }
  }

  if (deptsSnap.empty) {
    batchOps.push({
      type: 'set',
      ref: col('departments').doc(DEFAULT_DEPARTMENT_ID),
      data: {
        nome: 'Atendimento',
        descricao: 'Departamento padrão',
        criado_em: now,
      },
    });
    created.department = true;
  }

  if (!autoSettingsSnap.exists) {
    const autoSeed = clonePlainValue(DEFAULT_AUTOMATION_SETTINGS);
    delete autoSeed.id;
    autoSeed.atualizado_em = now;
    batchOps.push({
      type: 'set',
      ref: col('automation_settings').doc('global'),
      data: autoSeed,
    });
    created.automation_settings = true;
  }

  if (batchOps.length > 0) {
    if (typeof firestore.batch === 'function') {
      const deferredUpdates = [];
      for (let i = 0; i < batchOps.length; i += MAX_BATCH_OPS) {
        const chunk = batchOps.slice(i, i + MAX_BATCH_OPS);
        const batch = firestore.batch();
        let hasBatchOps = false;
        for (const op of chunk) {
          if (op.type === 'update') {
            if (typeof batch.update === 'function') {
              batch.update(op.ref, op.data);
              hasBatchOps = true;
            } else {
              deferredUpdates.push(op);
            }
          } else {
            batch.set(op.ref, op.data);
            hasBatchOps = true;
          }
        }
        if (hasBatchOps) await batch.commit();
      }
      for (const op of deferredUpdates) {
        await op.ref.update(op.data);
      }
    } else {
      for (const op of batchOps) {
        if (op.type === 'update') await op.ref.update(op.data);
        else await op.ref.set(op.data);
      }
    }
  }

  return {
    seeded_fresh: existingRoles.size === 0 && existingPermIds.size === 0 && deptsSnap.empty,
    created,
  };
}

async function seedInitialAdmin(now) {
  const adminEmail = normalizeEmail(process.env.SEED_ADMIN_EMAIL || 'admin@wpp.local');
  const configuredPassword = typeof process.env.SEED_ADMIN_PASSWORD === 'string'
    ? process.env.SEED_ADMIN_PASSWORD.trim()
    : '';
  const adminName = (process.env.SEED_ADMIN_NAME || 'Administrador').trim() || 'Administrador';

  const usersSnap = await col('users').get();
  const existingUsers = usersSnap.docs.map(docToObject);
  const hasActiveAdmin = existingUsers.some((u) => u.cargo_id === 'admin' && Boolean(u.ativo));
  if (hasActiveAdmin) {
    return { created: false, warning: null };
  }

  const emailAlreadyInFirestore = existingUsers.some((u) => normalizeEmail(u.email) === adminEmail);
  if (emailAlreadyInFirestore) {
    return { created: false, warning: null };
  }

  const auth = getAuth();
  let authUser;
  try {
    authUser = await auth.getUserByEmail(adminEmail);
  } catch (err) {
    const code = err && err.code ? String(err.code) : '';
    if (code === 'auth/configuration-not-found' || code === 'auth/operation-not-allowed') {
      return {
        created: false,
        warning: 'Firebase Authentication (E-mail/Senha) ainda não está ativado neste projeto. Ative em Console do Firebase → Authentication → Sign-in method → E-mail/Senha.',
      };
    }
    if (code === 'auth/user-not-found') {
      const adminPassword = configuredPassword || crypto.randomBytes(16).toString('base64url');
      if (!configuredPassword && process.env.NODE_ENV !== 'test') {
        console.warn('[db] SEED_ADMIN_PASSWORD não definida no .env; senha aleatória temporária gerada para o admin inicial. Use o login local admin@admin.com ou crie seu usuário em Banco de Dados.');
      }
      try {
        authUser = await auth.createUser({
          email: adminEmail,
          password: adminPassword,
          displayName: adminName,
          disabled: false,
        });
      } catch (createErr) {
        const cCode = createErr && createErr.code ? String(createErr.code) : '';
        if (cCode === 'auth/configuration-not-found' || cCode === 'auth/operation-not-allowed') {
          return {
            created: false,
            warning: 'Firebase Authentication (E-mail/Senha) ainda não está ativado neste projeto. Ative em Console do Firebase → Authentication → Sign-in method → E-mail/Senha.',
          };
        }
        throw createErr;
      }
    } else {
      throw err;
    }
  }

  const userRef = col('users').doc(String(authUser.uid));
  const userSnap = await userRef.get();
  if (!userSnap.exists) {
    const defaultDeptId = await departments.getDefaultId();
    await userRef.set({
      nome: adminName,
      email: adminEmail,
      cargo_id: 'admin',
      departamento_id: defaultDeptId,
      ativo: true,
      criado_em: now,
      atualizado_em: now,
    });
    return { created: true, warning: null };
  }
  return { created: false, warning: null };
}

async function init(deps) {
  if (deps !== undefined) {
    setDepsForTest(deps);
  }
  const now = Date.now();
  const baseRes = await seedRolesAndPermissions(now);
  clearCache();
  const adminRes = await seedInitialAdmin(now);
  clearCache();
  const warnings = [];
  if (adminRes && adminRes.warning) warnings.push(adminRes.warning);
  return {
    seeded_fresh: Boolean(baseRes && baseRes.seeded_fresh),
    created: {
      ...(baseRes ? baseRes.created : {}),
      admin: Boolean(adminRes && adminRes.created),
    },
    warnings,
  };
}

module.exports = {
  COLLECTIONS,
  DEFAULT_DEPARTMENT_ID,
  normalizeChannel,
  resolveEffectiveStatus,
  resolveTriageSource,
  setDepsForTest,
  init,
  clearCache,
  getQuotaStats,
  resetQuotaStats,
  roles,
  departments,
  users,
  contacts,
  conversations,
  messages,
  channelConfigs,
  quickReplies,
  automations,
  automationSettings,
  automationLogs,
  auditLogs,
  agentEvaluations,
  stats,
  backup,
};
