'use strict';

/**
 * device-view.js — Roteamento estrito por tipo de dispositivo entre Desktop (/app.html)
 * e Mobile (/mobile.html), sem overrides manuais.
 *
 * Regra:
 *  - Dispositivos móveis (Android Mobile, iPhone, iPod, etc.) -> sempre 'mobile' (/mobile.html)
 *  - Dispositivos desktop -> 'desktop' (/app.html)
 */

const MOBILE_UA_RE = /Android.*Mobile|iPhone|iPod|Windows Phone|IEMobile|Opera Mini|BlackBerry|BB10|webOS|Mobile Safari/i;
const TABLET_ONLY_RE = /iPad|Tablet|PlayBook|Silk/i;

function isMobileUserAgent(userAgent) {
  const ua = String(userAgent || '');
  if (!ua) return false;
  if (TABLET_ONLY_RE.test(ua) && !/iPhone|Mobile/i.test(ua)) return false;
  return MOBILE_UA_RE.test(ua);
}

function resolveViewMode(req) {
  const ua = req && req.headers ? (req.headers['user-agent'] || '') : '';
  return isMobileUserAgent(ua) ? 'mobile' : 'desktop';
}

function resolveEntryHtmlFile(req) {
  return resolveViewMode(req) === 'mobile' ? 'mobile.html' : 'app.html';
}

module.exports = {
  MOBILE_UA_RE,
  isMobileUserAgent,
  resolveViewMode,
  resolveEntryHtmlFile,
};
