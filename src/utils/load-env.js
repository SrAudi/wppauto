'use strict';

/**
 * utils/load-env.js — Carregador centralizado de variáveis de ambiente (.env e .env.local).
 *
 * - Sem dependências externas, compatível com CRLF/LF, prefixo `export`, comentários e aspas.
 * - Nunca sobrescreve variáveis já definidas no ambiente do sistema operacional (a menos que override=true).
 * - `.env.local` (se existir) complementa/sobrescreve apenas chaves vindas do `.env`.
 */

const fs = require('fs');
const path = require('path');

function unquoteValue(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';

  if (trimmed.startsWith('"')) {
    let out = '';
    let i = 1;
    let closed = false;
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (ch === '\\' && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === '"') out += '"';
        else if (next === '\\') out += '\\';
        else out += '\\' + next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        i += 1;
        break;
      }
      out += ch;
      i += 1;
    }
    if (closed) {
      const rest = trimmed.slice(i).trim();
      if (!rest || rest.startsWith('#')) {
        return out;
      }
    }
  }

  if (trimmed.startsWith("'")) {
    const closeIdx = trimmed.indexOf("'", 1);
    if (closeIdx > 0) {
      const rest = trimmed.slice(closeIdx + 1).trim();
      if (!rest || rest.startsWith('#')) {
        return trimmed.slice(1, closeIdx);
      }
    }
  }

  // Remove comentário inline apenas quando precedido por espaço fora de aspas
  return trimmed.replace(/\s+#.*$/, '').trim();
}

function parseEnvContent(content) {
  const parsed = {};
  if (!content || typeof content !== 'string') return parsed;
  const normalized = content.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.replace(/^export\s+/, '');
    const match = cleaned.match(/^([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    const value = unquoteValue(match[2]);
    parsed[key] = value;
  }
  return parsed;
}

function loadEnv({ rootDir = path.resolve(__dirname, '..', '..'), env = process.env, override = false } = {}) {
  const preExistingKeys = new Set(Object.keys(env).filter((k) => env[k] !== undefined && env[k] !== ''));
  const files = [path.join(rootDir, '.env'), path.join(rootDir, '.env.local')];
  const loadedFiles = [];
  const loadedKeys = [];

  for (const filePath of files) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = fs.readFileSync(filePath, 'utf8');
      const entries = parseEnvContent(raw);
      for (const [key, value] of Object.entries(entries)) {
        if (!override && preExistingKeys.has(key)) continue;
        env[key] = value;
        if (!loadedKeys.includes(key)) loadedKeys.push(key);
      }
      loadedFiles.push(filePath);
    } catch (e) { /* ignora erro de leitura de arquivo opcional */ }
  }

  return { loadedFiles, loadedKeys };
}

module.exports = {
  parseEnvContent,
  loadEnv,
};
