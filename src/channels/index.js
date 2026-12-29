'use strict';

/**
 * channels/index.js — Registry e roteador multicanal (WhatsApp, Instagram, Facebook, OLX).
 */

const whatsapp = require('./whatsapp');
const instagram = require('./instagram');
const facebook = require('./facebook');
const olx = require('./olx');
const ingest = require('./ingest');

const ADAPTERS = {
  whatsapp,
  instagram,
  facebook,
  olx,
};

function normalizeChannel(channel) {
  const norm = String(channel || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(ADAPTERS, norm) ? norm : 'whatsapp';
}

function getAdapter(channel) {
  return ADAPTERS[normalizeChannel(channel)];
}

async function sendOutgoing(params = {}) {
  const adapter = getAdapter(params.channel);
  return adapter.sendOutgoing(params);
}

async function sendAutomationText(params = {}) {
  const channel = normalizeChannel(
    params.channel
    || (params.conversation && params.conversation.channel)
    || (params.contact && params.contact.channel)
  );
  const adapter = getAdapter(channel);
  return adapter.sendAutomationText(params);
}

async function fetchAvatarBuffer({ channel, contato, fetchImpl } = {}) {
  const adapter = getAdapter(channel || (contato && contato.channel));
  return adapter.fetchAvatarBuffer(contato, { fetchImpl });
}

module.exports = {
  normalizeChannel,
  getAdapter,
  whatsapp,
  instagram,
  facebook,
  olx,
  ingest,
  sendOutgoing,
  sendAutomationText,
  fetchAvatarBuffer,
};
