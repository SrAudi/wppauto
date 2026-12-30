'use strict';

/**
 * scripts/check-syntax.js — Verificação completa de sintaxe JS e scripts inline HTML.
 *
 * Percorre recursivamente src/, public/js/, scripts/ e tests/:
 *  - src/client/firebase-init.js (ESM) -> `node --input-type=module --check` via stdin
 *  - demais arquivos .js -> `node --check <arquivo>`
 *  - blocos <script> inline (sem src=) de public/login.html e public/app.html -> vm.Script
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const TARGET_DIRS = ['src', 'public/js', 'scripts', 'tests'];
const TARGET_HTML_FILES = ['public/login.html', 'public/app.html', 'public/mobile.html'];
const ESM_FILES = new Set(['src/client/firebase-init.js']);

function toPosixRelative(filePath) {
  return path.relative(ROOT_DIR, filePath).split(path.sep).join('/');
}

function collectJsFiles(dirPath, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(fullPath);
    }
  }
  return out;
}

function checkJsFile(filePath) {
  const relPath = toPosixRelative(filePath);
  if (ESM_FILES.has(relPath)) {
    const source = fs.readFileSync(filePath, 'utf8');
    const result = spawnSync(process.execPath, ['--input-type=module', '--check'], {
      input: source,
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || '').trim() || `exit code ${result.status}`;
      return { ok: false, label: relPath, error: detail };
    }
    return { ok: true, label: `${relPath} (ESM)` };
  }

  const result = spawnSync(process.execPath, ['--check', filePath], {
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim() || `exit code ${result.status}`;
    return { ok: false, label: relPath, error: detail };
  }
  return { ok: true, label: relPath };
}

function extractInlineScripts(htmlContent) {
  const blocks = [];
  const regex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = regex.exec(htmlContent)) !== null) {
    const attrs = match[1] || '';
    const code = match[2] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    if (!code.trim()) continue;
    const lineOffset = htmlContent.slice(0, match.index).split(/\r?\n/).length - 1;
    blocks.push({ code, lineOffset });
  }
  return blocks;
}

function checkHtmlInlineScripts(relPath) {
  const fullPath = path.join(ROOT_DIR, relPath);
  if (!fs.existsSync(fullPath)) {
    return [{ ok: false, label: relPath, error: 'Arquivo HTML nao encontrado.' }];
  }
  const html = fs.readFileSync(fullPath, 'utf8');
  const blocks = extractInlineScripts(html);
  const results = [];
  blocks.forEach((block, idx) => {
    const label = `${relPath}#inline-script-${idx + 1}`;
    try {
      new vm.Script(block.code, { filename: label, lineOffset: block.lineOffset });
      results.push({ ok: true, label });
    } catch (err) {
      results.push({ ok: false, label, error: err && err.stack ? err.stack : String(err) });
    }
  });
  return results;
}

function main() {
  const jsFiles = [];
  for (const relDir of TARGET_DIRS) {
    collectJsFiles(path.join(ROOT_DIR, relDir), jsFiles);
  }
  jsFiles.sort((a, b) => toPosixRelative(a).localeCompare(toPosixRelative(b)));

  const results = [];
  for (const filePath of jsFiles) {
    results.push(checkJsFile(filePath));
  }

  let inlineCount = 0;
  for (const relHtml of TARGET_HTML_FILES) {
    const htmlResults = checkHtmlInlineScripts(relHtml);
    inlineCount += htmlResults.length;
    results.push(...htmlResults);
  }

  const failures = [];
  for (const r of results) {
    if (r.ok) {
      console.log(`  OK  ${r.label}`);
    } else {
      console.error(`  ERR ${r.label}\n${r.error}\n`);
      failures.push(r);
    }
  }

  console.log(
    `\nVerificados ${jsFiles.length} arquivos .js e ${inlineCount} blocos <script> inline ` +
    `(${results.length - failures.length} OK, ${failures.length} erro(s)).`
  );

  if (failures.length > 0) {
    process.exit(1);
  }
}

main();
