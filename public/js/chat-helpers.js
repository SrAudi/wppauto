/**
 * chat-helpers.js — Utilitários compartilhados de formatação de contato, grupos, Business, telefone, avatares e mídias.
 */

(function (global) {
  function escapeHtml(t) {
    const d = document.createElement('div');
    d.textContent = t == null ? '' : String(t);
    return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function isGroupItem(obj) {
    if (!obj) return false;
    if (obj.is_group) return true;
    const raw = String(obj.wa_jid || obj.wa_id || '');
    return raw.endsWith('@g.us');
  }

  function stripJid(raw) {
    if (raw == null) return '';
    return String(raw).trim().replace(/@s\.whatsapp\.net$|@lid$|@c\.us$|@g\.us$/i, '').split(':')[0];
  }

  function formatPhoneNumber(raw) {
    if (raw && String(raw).endsWith('@g.us')) return '';
    const cleaned = stripJid(raw);
    if (!cleaned) return '';
    const digits = cleaned.replace(/\D/g, '');
    if (!digits) return cleaned;

    // Brasil com DDI 55 + DDD + celular (13 dígitos)
    if (digits.length === 13 && digits.startsWith('55')) {
      return `+55 (${digits.slice(2, 4)}) ${digits.slice(4, 9)}-${digits.slice(9)}`;
    }
    // Brasil com DDI 55 + DDD + fixo (12 dígitos)
    if (digits.length === 12 && digits.startsWith('55')) {
      return `+55 (${digits.slice(2, 4)}) ${digits.slice(4, 8)}-${digits.slice(8)}`;
    }
    // Brasil sem DDI: DDD + celular (11 dígitos)
    if (digits.length === 11) {
      return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
    }
    // Brasil sem DDI: DDD + fixo (10 dígitos)
    if (digits.length === 10) {
      return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
    }
    // Número internacional padrão (8 a 13 dígitos)
    if (digits.length >= 8 && digits.length <= 13) {
      return `+${digits}`;
    }
    // Identificador longo (ex.: LID) mantém limpo sem inventar "+"
    return digits;
  }

  function hasRealContactName(nome, telefone, waId) {
    if (!nome || typeof nome !== 'string') return false;
    const trimmed = nome.trim();
    if (!trimmed) return false;
    const low = trimmed.toLowerCase();
    if (low === 'contato' || low === 'sem nome' || low === 'desconhecido') return false;

    const nameDigits = trimmed.replace(/\D/g, '');
    const telDigits = stripJid(telefone || '').replace(/\D/g, '');
    const idDigits = stripJid(waId || '').replace(/\D/g, '');
    const onlyPhoneChars = /^[\d\s+\-().]+$/.test(trimmed);

    if (onlyPhoneChars && nameDigits && (nameDigits === telDigits || nameDigits === idDigits || nameDigits.length >= 8)) {
      return false;
    }
    return true;
  }

  /**
   * Regra de exibição de contato/grupo:
   * - Grupo (@g.us): title = assunto do grupo, subtitle = "Grupo · N participantes" (nunca formata como telefone).
   * - Contato com nome real (ou business_name): title = nome, subtitle = número formatado.
   * - Contato sem nome: title = apenas o número de contato formatado, subtitle = ''.
   */
  function getContactDisplay(item) {
    const obj = item || {};
    const isInstagram = String(obj.channel || '').toLowerCase() === 'instagram' || Boolean(obj.ig_user_id && !obj.wa_id);
    if (isInstagram) {
      const handleRaw = String(obj.ig_username || '').trim().replace(/^@+/, '');
      const handle = handleRaw ? `@${handleRaw}` : '';
      const rawName = String((obj.contato_nome !== undefined ? obj.contato_nome : obj.nome) || '').trim();
      const hasRealName = Boolean(rawName && rawName !== handle && rawName !== handleRaw);
      const title = hasRealName ? rawName : (handle || 'Instagram');
      const subtitle = hasRealName ? handle : '';
      return {
        title,
        subtitle,
        hasName: Boolean(hasRealName || handle),
        isGroup: false,
        isBusiness: false,
        isInstagram: true,
        channel: 'instagram',
        initial: title.replace(/^@/, '').charAt(0).toUpperCase() || 'I',
        phoneFormatted: '',
      };
    }

    const isFacebook = String(obj.channel || '').toLowerCase() === 'facebook' || Boolean(obj.fb_psid && !obj.wa_id);
    if (isFacebook) {
      const title = String((obj.contato_nome !== undefined ? obj.contato_nome : obj.nome) || 'Cliente Facebook').trim() || 'Cliente Facebook';
      return {
        title,
        subtitle: 'Facebook Messenger',
        hasName: true,
        isGroup: false,
        isBusiness: false,
        isFacebook: true,
        channel: 'facebook',
        initial: title.charAt(0).toUpperCase() || 'F',
        phoneFormatted: '',
      };
    }

    const isOlx = String(obj.channel || '').toLowerCase() === 'olx' || Boolean((obj.olx_chat_id || obj.olx_user_id) && !obj.wa_id);
    if (isOlx) {
      const title = String((obj.contato_nome !== undefined ? obj.contato_nome : obj.nome) || 'Comprador OLX').trim() || 'Comprador OLX';
      const adTitle = String(obj.olx_ad_title || '').trim();
      return {
        title,
        subtitle: adTitle ? `Anúncio: ${adTitle}` : 'OLX Chat',
        hasName: true,
        isGroup: false,
        isBusiness: false,
        isOlx: true,
        channel: 'olx',
        initial: title.charAt(0).toUpperCase() || 'O',
        phoneFormatted: '',
      };
    }

    if (isGroupItem(obj)) {
      const subject = String(obj.group_subject || obj.contato_nome || obj.nome || 'Grupo do WhatsApp').trim() || 'Grupo do WhatsApp';
      const count = obj.participants_count != null ? Number(obj.participants_count) : null;
      const subtitle = count && count > 0
        ? `Grupo · ${count} ${count === 1 ? 'participante' : 'participantes'}`
        : 'Grupo do WhatsApp';
      return {
        title: subject,
        subtitle,
        hasName: true,
        isGroup: true,
        isBusiness: false,
        initial: subject.charAt(0).toUpperCase(),
        phoneFormatted: '',
      };
    }

    const rawName = obj.contato_nome !== undefined ? obj.contato_nome : obj.nome;
    const bizName = obj.contato_business_name || obj.business_name || '';
    const rawPhone = obj.telefone || obj.wa_id || '';
    const rawWaId = obj.wa_id || obj.telefone || '';
    const formattedPhone = formatPhoneNumber(rawPhone) || formatPhoneNumber(rawWaId);
    const isBusiness = Boolean(obj.is_business || obj.contato_is_business || bizName);

    const bestName = hasRealContactName(rawName, rawPhone, rawWaId)
      ? String(rawName).trim()
      : (hasRealContactName(bizName, rawPhone, rawWaId) ? String(bizName).trim() : '');

    if (bestName) {
      return {
        title: bestName,
        subtitle: formattedPhone || '',
        hasName: true,
        isGroup: false,
        isBusiness,
        initial: bestName.charAt(0).toUpperCase(),
        phoneFormatted: formattedPhone || '',
      };
    }

    const fallbackNumber = formattedPhone || stripJid(rawWaId) || 'Sem número';
    return {
      title: fallbackNumber,
      subtitle: '',
      hasName: false,
      isGroup: false,
      isBusiness,
      initial: '',
      phoneFormatted: formattedPhone || '',
    };
  }

  function renderAvatarHtml(opts = {}) {
    const contactId = opts.contactId || opts.contact_id || opts.id || null;
    const display = getContactDisplay({
      channel: opts.channel,
      nome: opts.nome !== undefined ? opts.nome : opts.contato_nome,
      ig_username: opts.ig_username,
      ig_user_id: opts.ig_user_id,
      fb_psid: opts.fb_psid,
      olx_chat_id: opts.olx_chat_id,
      olx_ad_title: opts.olx_ad_title,
      group_subject: opts.group_subject,
      participants_count: opts.participants_count,
      is_group: opts.is_group,
      is_business: opts.is_business || opts.contato_is_business,
      business_name: opts.business_name || opts.contato_business_name,
      telefone: opts.telefone,
      wa_id: opts.waId !== undefined ? opts.waId : opts.wa_id,
      wa_jid: opts.wa_jid,
    });
    const sizeClass = opts.sizeClass || 'w-10 h-10';
    const textClass = opts.textClass || 'text-sm';
    const version = opts.avatarVersion || opts.contato_avatar_em || '';
    const vQuery = version ? `?v=${encodeURIComponent(String(version))}` : '';

    let fallbackInner;
    if (display.isGroup) {
      fallbackInner = `<svg class="w-5 h-5 text-[#93c5fd] avatar-fallback" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.127-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.127-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z"></path></svg>`;
    } else if (display.hasName && display.initial) {
      fallbackInner = `<span class="avatar-fallback ${textClass} font-semibold select-none">${escapeHtml(display.initial)}</span>`;
    } else {
      fallbackInner = `<svg class="w-5 h-5 text-wpp-300/80 avatar-fallback" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"></path></svg>`;
    }

    const imgHtml = contactId
      ? `<img src="/api/contacts/${encodeURIComponent(String(contactId))}/avatar${vQuery}" alt="" loading="lazy" class="avatar-img opacity-0" onload="this.classList.remove('opacity-0')" onerror="this.remove()">`
      : '';

    const shellTone = display.isInstagram
      ? 'bg-pink-500/15 border-pink-400/35 text-pink-300'
      : (display.isFacebook
        ? 'bg-blue-500/15 border-blue-400/35 text-blue-300'
        : (display.isOlx
          ? 'bg-orange-500/15 border-orange-400/35 text-orange-300'
          : (display.isGroup
            ? 'bg-[#2563EB]/15 border-[#2563EB]/30 text-[#93c5fd]'
            : 'bg-wpp-600/15 border-wpp-500/25 text-wpp-300')));

    return `<div class="avatar-shell ${sizeClass} rounded-full ${shellTone} border flex items-center justify-center shrink-0 relative overflow-hidden">${fallbackInner}${imgHtml}</div>`;
  }

  function formatDuration(seconds) {
    const total = Number.isFinite(Number(seconds)) && Number(seconds) >= 0
      ? Math.floor(Number(seconds))
      : 0;
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }

  function formatFileSize(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  global.chatHelpers = {
    escapeHtml,
    isGroupItem,
    stripJid,
    formatPhoneNumber,
    hasRealContactName,
    getContactDisplay,
    renderAvatarHtml,
    formatDuration,
    formatFileSize,
  };
})(window);
