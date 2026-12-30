'use strict';

/**
 * scripts/audit-ui-integrity.js — Checagem Tipo 1 (Auditoria Estática, Estrutural & Contratos DOM).
 *
 * Verifica:
 *  1. Balanceamento de tags HTML críticas em login.html, app.html e mobile.html.
 *  2. Ausência total de IDs duplicados dentro de cada arquivo HTML.
 *  3. Paridade de contratos DOM: todos os IDs referenciados por public/js/*.js que existem em
 *     app.html também existem em mobile.html (exceto elementos exclusivamente da sidebar Desktop).
 *  4. Integridade de referências locais (src/href) e presença da logomarca Ninja Dark Shadow + manifest.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const JS_DIR = path.join(PUBLIC_DIR, 'js');

const HTML_FILES = ['login.html', 'app.html', 'mobile.html'];
const BALANCED_TAGS = ['section', 'div', 'aside', 'form', 'select', 'details', 'header', 'main', 'nav'];

// Elementos estruturais exclusivos da sidebar Desktop (substituídos por Bottom Nav + Drawer no mobile.html)
const DESKTOP_ONLY_IDS = new Set([
  'sidebar',
  'sidebarOverlay',
  'btnMenu',
  'nav-caixa',
  'nav-whatsapp',
]);

function stripScriptsAndComments(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
}

function extractIds(html) {
  const clean = stripScriptsAndComments(html);
  const counts = new Map();
  const re = /\bid\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const id = m[1].trim();
    if (!id) continue;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts;
}

function checkTagBalance(html, fileName) {
  const clean = stripScriptsAndComments(html);
  const errors = [];
  for (const tag of BALANCED_TAGS) {
    const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
    const closeRe = new RegExp(`<\\/${tag}\\s*>`, 'gi');
    const opens = (clean.match(openRe) || []).length;
    const closes = (clean.match(closeRe) || []).length;
    if (opens !== closes) {
      errors.push(`${fileName}: tag <${tag}> desbalanceada (abertas=${opens}, fechadas=${closes})`);
    }
  }
  return errors;
}

function checkLocalAssetRefs(html, fileName) {
  const clean = stripScriptsAndComments(html);
  const errors = [];
  const re = /\b(?:src|href)\s*=\s*["'](\/[^"']+)["']/gi;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const ref = m[1].split('?')[0].split('#')[0];
    if (ref === '/socket.io/socket.io.js') continue;
    if (ref.startsWith('/api/')) continue;
    const diskPath = path.join(PUBLIC_DIR, ref.replace(/^\/+/, ''));
    if (!fs.existsSync(diskPath)) {
      errors.push(`${fileName}: referência local ausente em disco -> ${ref}`);
    }
  }
  return errors;
}

function collectJsReferencedIds() {
  const refs = new Map(); // id -> Set(files)
  const files = fs.readdirSync(JS_DIR).filter((f) => f.endsWith('.js') && f !== 'firebase-bundle.js');
  const re = /getElementById\(\s*['"]([A-Za-z0-9_-]+)['"]\s*\)/g;
  for (const file of files) {
    const src = fs.readFileSync(path.join(JS_DIR, file), 'utf8');
    let m;
    while ((m = re.exec(src)) !== null) {
      const id = m[1];
      if (!refs.has(id)) refs.set(id, new Set());
      refs.get(id).add(file);
    }
  }
  return refs;
}

const KNOWN_GLOBAL_HANDLERS = new Set([
  'app', 'chat', 'aiCopilot', 'conversations', 'grupos', 'instagramInbox', 'facebookInbox', 'olxInbox',
  'dashboard', 'usuarios', 'departamentos', 'automacoes', 'contatos', 'quickreplies', 'audit',
  'whatsapp', 'instagramConfig', 'facebookConfig', 'olxConfig', 'backup', 'firebaseConfigUI',
  'systemUpdate', 'suporte', 'perfil', 'notificacoes', 'mobileUI', 'viewSwitcher', 'rolesUI', 'reputationUI',
  'event', 'this', 'window', 'document', 'navigator', 'if',
]);

function checkInlineHandlers(html, fileName) {
  const clean = stripScriptsAndComments(html);
  const errors = [];
  const re = /\bon(?:click|change)\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const expr = m[1].trim();
    const calls = expr.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g);
    for (const c of calls) {
      const rootObj = c[1];
      if (!KNOWN_GLOBAL_HANDLERS.has(rootObj)) {
        errors.push(`${fileName}: handler inline referencia objeto global desconhecido "${rootObj}.${c[2]}()"`);
      }
    }
  }
  return errors;
}

function auditAll() {
  const errors = [];
  const stats = {};
  const htmlIds = {};

  for (const file of HTML_FILES) {
    const fullPath = path.join(PUBLIC_DIR, file);
    if (!fs.existsSync(fullPath)) {
      errors.push(`Arquivo ausente: public/${file}`);
      continue;
    }
    const html = fs.readFileSync(fullPath, 'utf8');
    errors.push(...checkTagBalance(html, file));
    errors.push(...checkLocalAssetRefs(html, file));
    errors.push(...checkInlineHandlers(html, file));

    const idMap = extractIds(html);
    htmlIds[file] = new Set(idMap.keys());
    const dupes = [...idMap.entries()].filter(([, n]) => n > 1);
    for (const [id, n] of dupes) {
      errors.push(`${file}: ID duplicado #${id} (${n} ocorrências)`);
    }

    // Verifica presença da logomarca oficial (futuralogo) e favicons PNG
    if (!html.includes('/assets/logo-ninja.png') || !html.includes('/assets/favicon-32.png') || !html.includes('/assets/apple-touch-icon.png')) {
      errors.push(`${file}: faltando referência à logomarca oficial (/assets/logo-ninja.png, /assets/favicon-32.png e /assets/apple-touch-icon.png)`);
    }
    if (html.includes('logo-ninja.svg')) {
      errors.push(`${file}: ainda referencia a logomarca antiga (/assets/logo-ninja.svg)`);
    }
    if (!html.includes('/manifest.json')) {
      errors.push(`${file}: faltando link para /manifest.json`);
    }
    if (file === 'app.html' || file === 'mobile.html') {
      if (html.includes('btnSwitchToDesktop') || html.includes('btnSwitchToMobile') || html.includes('viewSwitcher.switchTo')) {
        errors.push(`${file}: botão/opção de troca manual entre Desktop e Mobile não deve existir (restrição estrita por dispositivo)`);
      }
    }

    stats[file] = { uniqueIds: idMap.size, duplicates: dupes.length };
  }

  // Verifica paridade de contratos DOM (Desktop -> Mobile)
  const jsIds = collectJsReferencedIds();
  const appSet = htmlIds['app.html'] || new Set();
  const mobileSet = htmlIds['mobile.html'] || new Set();
  let parityChecked = 0;

  for (const [id, files] of jsIds.entries()) {
    if (!appSet.has(id)) continue;
    if (DESKTOP_ONLY_IDS.has(id)) continue;
    parityChecked += 1;
    if (!mobileSet.has(id)) {
      errors.push(`Paridade DOM quebrada: #${id} existe em app.html (usado por ${[...files].join(', ')}) mas está ausente em mobile.html`);
    }
  }

  // Verifica todas as 23 seções presentes tanto em app.html quanto em mobile.html
  const appSections = [...appSet].filter((id) => id.startsWith('secao-'));
  for (const sec of appSections) {
    if (!mobileSet.has(sec)) {
      errors.push(`Seção ausente em mobile.html: #${sec}`);
    }
  }

  // Verifica assets obrigatórios
  const requiredAssets = [
    'assets/logo-ninja.png',
    'assets/logo-ninja-192.png',
    'assets/logo-ninja-maskable.png',
    'assets/favicon-32.png',
    'assets/favicon-64.png',
    'assets/apple-touch-icon.png',
    'manifest.json',
    'css/style.css',
    'css/mobile.css',
    'js/view-switcher.js',
    'js/mobile-ui.js',
  ];
  for (const rel of requiredAssets) {
    const p = path.join(PUBLIC_DIR, rel);
    if (!fs.existsSync(p) || fs.statSync(p).size === 0) {
      errors.push(`Asset obrigatório ausente ou vazio: public/${rel}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    stats,
    parityChecked,
    sectionsCount: appSections.length,
  };
}

if (require.main === module) {
  const report = auditAll();
  console.log('=== Auditoria Estática & Contratos DOM (Checagem Tipo 1) ===');
  for (const [file, info] of Object.entries(report.stats)) {
    console.log(`  OK  public/${file}: ${info.uniqueIds} IDs únicos, ${info.duplicates} duplicados`);
  }
  console.log(`  OK  Paridade DOM Desktop ↔ Mobile verificada: ${report.parityChecked} contratos JS + ${report.sectionsCount} seções`);
  if (!report.ok) {
    console.error(`\nFALHA (${report.errors.length} problema(s)):`);
    for (const err of report.errors) console.error('  - ' + err);
    process.exit(1);
  }
  console.log('\nResultado Tipo 1: 100% íntegro (0 erros).');
}

module.exports = { auditAll, extractIds, checkTagBalance, checkLocalAssetRefs, collectJsReferencedIds };
