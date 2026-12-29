'use strict';

/**
 * utils/anti-ban-delay.js — Delay geral aleatório (0 até N segundos) anti-ban.
 *
 * Configuração única definida pelo administrador em `automation_settings/global`
 * (`delay_geral_max_segundos`) e aplicada tanto nas Automações quanto na IA Humanizada.
 * A cada envio, sorteia um tempo aleatório entre 0 e N segundos para simular
 * comportamento humano e reduzir o risco de bloqueio no WhatsApp (Baileys).
 */

const MAX_GLOBAL_DELAY_SECONDS = 120;
const DEFAULT_GLOBAL_DELAY_SECONDS = 5;

function normalizeGlobalDelayMax(raw, fallback = 0) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(MAX_GLOBAL_DELAY_SECONDS, Math.floor(n)));
}

/**
 * Sorteia um intervalo aleatório entre 0 e maxSeconds segundos.
 * Ex.: maxSeconds = 5 -> sorteia de 0ms até 5000ms (0.0s até 5.0s).
 */
function rollRandomDelay(maxSeconds, randFn = Math.random) {
  const max = normalizeGlobalDelayMax(maxSeconds, 0);
  if (max <= 0) {
    return { maxSeconds: 0, delaySeconds: 0, delayMs: 0 };
  }
  const rawRand = typeof randFn === 'function' ? Number(randFn()) : Math.random();
  const clampedRand = Number.isFinite(rawRand) ? Math.max(0, Math.min(1, rawRand)) : Math.random();
  const delayMs = Math.round(clampedRand * max * 1000);
  const delaySeconds = Math.round(delayMs / 100) / 10;
  return { maxSeconds: max, delaySeconds, delayMs };
}

module.exports = {
  MAX_GLOBAL_DELAY_SECONDS,
  DEFAULT_GLOBAL_DELAY_SECONDS,
  normalizeGlobalDelayMax,
  rollRandomDelay,
};
