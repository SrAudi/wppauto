'use strict';

/**
 * routes/backup.js — Backup e restauração de snapshot do Cloud Firestore + arquivos locais (apenas admin).
 */

const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const { upload } = require('../middleware/upload');

const DEFAULT_DATA_DIR = path.join(__dirname, '..', '..', 'data');
const DEFAULT_BACKUP_DIR = path.join(DEFAULT_DATA_DIR, 'backups');
const BACKUP_JSON_NAME = 'firestore-backup.json';

let pathsConfig = {
  dataDir: DEFAULT_DATA_DIR,
  backupDir: DEFAULT_BACKUP_DIR,
};

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function getPaths() {
  return {
    dataDir: pathsConfig.dataDir,
    backupDir: pathsConfig.backupDir,
    uploadsDir: path.join(pathsConfig.dataDir, 'uploads'),
    sessionDir: path.join(pathsConfig.dataDir, 'wpa-session'),
  };
}

function setPathsForTest(customPaths) {
  if (!customPaths) {
    pathsConfig = { dataDir: DEFAULT_DATA_DIR, backupDir: DEFAULT_BACKUP_DIR };
    return;
  }
  pathsConfig = {
    dataDir: customPaths.dataDir || DEFAULT_DATA_DIR,
    backupDir: customPaths.backupDir || path.join(customPaths.dataDir || DEFAULT_DATA_DIR, 'backups'),
  };
}

function createHttpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isSafeFilename(filename) {
  return Boolean(
    filename &&
    typeof filename === 'string' &&
    !filename.includes('..') &&
    !filename.includes('/') &&
    !filename.includes('\\') &&
    !filename.includes('\0')
  );
}

function addTopLevelFilesToZip(zip, folderName, sourceDir) {
  if (!fs.existsSync(sourceDir)) return;
  const folder = zip.folder(folderName);
  for (const name of fs.readdirSync(sourceDir)) {
    const full = path.join(sourceDir, name);
    if (fs.statSync(full).isFile()) {
      folder.file(name, fs.readFileSync(full));
    }
  }
}

async function extractFolderSafely(zip, folderName, targetDir) {
  const prefix = `${folderName}/`;
  const entries = [];
  zip.forEach((entryPath, file) => {
    if (file.dir) return;
    if (!entryPath.startsWith(prefix)) return;
    const relPath = entryPath.slice(prefix.length);
    if (!isSafeFilename(relPath) || relPath === '.') return;
    entries.push({ safeName: relPath, file });
  });
  if (entries.length === 0) return;
  const resolvedTarget = path.resolve(targetDir);
  ensureDir(resolvedTarget);
  await Promise.all(entries.map(async ({ safeName, file }) => {
    const dest = path.resolve(resolvedTarget, safeName);
    if (path.dirname(dest) !== resolvedTarget) return;
    const buf = await file.async('nodebuffer');
    fs.writeFileSync(dest, buf);
  }));
}

async function reconcileAuthUsersBestEffort(auth, usersEntries, preserveUserId) {
  if (!Array.isArray(usersEntries)) return;
  const preserveUid = preserveUserId !== null && preserveUserId !== undefined && preserveUserId !== ''
    ? String(preserveUserId)
    : null;
  for (const entry of usersEntries) {
    if (!entry || entry.id === null || entry.id === undefined || entry.id === '' || !isPlainObject(entry.data)) {
      continue;
    }
    const uid = String(entry.id);
    const disabled = entry.data.ativo !== true;
    if (preserveUid !== null && uid === preserveUid && disabled) {
      continue;
    }
    const updatePayload = {
      disabled,
    };
    if (entry.data.nome !== undefined && entry.data.nome !== null) {
      updatePayload.displayName = String(entry.data.nome);
    }
    try {
      await auth.updateUser(uid, updatePayload);
    } catch (authErr) {
      console.warn(`[backup] Reconciliação Auth ignorada para UID ${uid}:`, authErr && authErr.message ? authErr.message : authErr);
    }
  }
}

ensureDir(DEFAULT_BACKUP_DIR);

router.use(authenticate);

// GET /api/backup
router.get('/', authorize('backup.manage'), (req, res) => {
  const { backupDir } = getPaths();
  const arquivos = fs.existsSync(backupDir)
    ? fs.readdirSync(backupDir).filter((f) => f.endsWith('.zip')).sort().reverse()
    : [];
  return res.json({ error: null, backups: arquivos });
});

// GET /api/backup/:filename (download do zip)
router.get('/:filename', authorize('backup.manage'), (req, res) => {
  const filename = req.params.filename;
  if (!isSafeFilename(filename)) {
    return res.status(400).json({ error: 'nome_invalido', message: 'Nome de arquivo inválido' });
  }
  const { backupDir } = getPaths();
  const resolvedBackupDir = path.resolve(backupDir);
  const filePath = path.resolve(resolvedBackupDir, filename);
  if (path.dirname(filePath) !== resolvedBackupDir) {
    return res.status(400).json({ error: 'nome_invalido', message: 'Nome de arquivo inválido' });
  }
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'não_encontrado', message: 'Backup não encontrado' });
  }
  return res.download(filePath);
});

// DELETE /api/backup/:filename (exclui arquivo .zip de backup local)
router.delete('/:filename', authorize('backup.manage'), async (req, res) => {
  try {
    const filename = req.params.filename;
    if (!isSafeFilename(filename) || !filename.toLowerCase().endsWith('.zip')) {
      return res.status(400).json({ error: 'nome_invalido', message: 'Nome de arquivo inválido' });
    }
    const { backupDir } = getPaths();
    const resolvedBackupDir = path.resolve(backupDir);
    const filePath = path.resolve(resolvedBackupDir, filename);
    if (path.dirname(filePath) !== resolvedBackupDir) {
      return res.status(400).json({ error: 'nome_invalido', message: 'Nome de arquivo inválido' });
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return res.status(404).json({ error: 'nao_encontrado', message: 'Backup não encontrado' });
    }

    fs.unlinkSync(filePath);

    try {
      const { db } = getAuthDeps();
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'DELETE_BACKUP',
        entity: 'backup',
        entity_id: filename,
        details: filename,
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* best-effort */ }

    return res.json({ error: null, message: 'Backup excluído com sucesso.', deleted: filename });
  } catch (e) {
    return res.status(500).json({ error: 'erro_excluir_backup', message: e.message });
  }
});

// POST /api/backup
router.post('/', authorize('backup.manage'), async (req, res) => {
  try {
    const { db } = getAuthDeps();
    const { backupDir, uploadsDir, sessionDir } = getPaths();
    ensureDir(backupDir);

    const snapshot = await db.backup.exportSnapshot();
    const zip = new JSZip();
    zip.file(BACKUP_JSON_NAME, JSON.stringify(snapshot, null, 2));
    addTopLevelFilesToZip(zip, 'uploads', uploadsDir);
    addTopLevelFilesToZip(zip, 'wpa-session', sessionDir);

    const nome = `backup-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.zip`;
    const outPath = path.join(backupDir, nome);
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    fs.writeFileSync(outPath, buffer);

    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'BACKUP',
        entity: 'backup',
        entity_id: nome,
        details: nome,
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora */ }

    return res.json({ error: null, backup: nome });
  } catch (e) {
    return res.status(500).json({ error: 'erro_backup', message: e.message });
  }
});

async function restoreFromBuffer(data, label, req) {
  let zip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch (e) {
    throw createHttpError(400, 'backup_invalido', 'Arquivo .zip inválido ou corrompido.');
  }

  const jsonEntry = zip.file(BACKUP_JSON_NAME);
  if (!jsonEntry) {
    const hasLegacySqlite = Boolean(zip.file('database.sqlite'));
    const msg = hasLegacySqlite
      ? 'Backup legado (SQLite / database.sqlite) incompatível com Cloud Firestore. Gere um novo backup.'
      : `Arquivo de backup inválido: ${BACKUP_JSON_NAME} não encontrado no .zip.`;
    throw createHttpError(400, 'backup_incompativel', msg);
  }

  let snapshot;
  try {
    const rawJson = await jsonEntry.async('string');
    snapshot = JSON.parse(rawJson);
  } catch (e) {
    throw createHttpError(400, 'backup_invalido', `${BACKUP_JSON_NAME} contém JSON inválido.`);
  }

  if (!isPlainObject(snapshot) || !isPlainObject(snapshot.collections)) {
    throw createHttpError(400, 'backup_invalido', `Estrutura de ${BACKUP_JSON_NAME} inválida: campo "collections" ausente.`);
  }

  const { auth, db } = getAuthDeps();
  const { uploadsDir, sessionDir } = getPaths();

  const result = await db.backup.restoreSnapshot(snapshot, { preserveUserId: req.user.id });
  await reconcileAuthUsersBestEffort(auth, snapshot.collections.users, req.user.id);
  await extractFolderSafely(zip, 'uploads', uploadsDir);
  await extractFolderSafely(zip, 'wpa-session', sessionDir);

  try {
    await db.auditLogs.create({
      user_id: req.user.id,
      action: 'RESTORE',
      entity: 'backup',
      entity_id: label,
      details: label,
      ip: req.ip,
      created_at: Date.now(),
    });
  } catch (e) { /* ignora */ }

  return result;
}

// POST /api/backup/restore (aceita JSON { arquivo } ou multipart upload .zip)
router.post('/restore', authorize('backup.manage'), (req, res, next) => {
  const ct = req.headers['content-type'] || '';
  if (ct.includes('multipart/form-data')) {
    return upload.single('arquivo')(req, res, next);
  }
  return next();
}, async (req, res) => {
  try {
    let buffer;
    let label;

    if (req.file) {
      buffer = fs.readFileSync(req.file.path);
      label = req.file.originalname;
    } else {
      const { arquivo } = req.body || {};
      if (!isSafeFilename(arquivo)) {
        return res.status(400).json({ error: 'arquivo_obrigatorio', message: 'Informe um arquivo de backup válido' });
      }
      const { backupDir } = getPaths();
      const resolvedBackupDir = path.resolve(backupDir);
      const zipPath = path.resolve(resolvedBackupDir, arquivo);
      if (path.dirname(zipPath) !== resolvedBackupDir) {
        return res.status(400).json({ error: 'arquivo_obrigatorio', message: 'Informe um arquivo de backup válido' });
      }
      if (!fs.existsSync(zipPath)) {
        return res.status(404).json({ error: 'não_encontrado', message: 'Arquivo de backup não encontrado' });
      }
      buffer = fs.readFileSync(zipPath);
      label = arquivo;
    }

    const result = await restoreFromBuffer(buffer, label, req);
    return res.json({
      error: null,
      message: 'Restauração concluída com sucesso.',
      reiniciarNecessario: false,
      detalhes: result,
    });
  } catch (e) {
    if (e && (e.code === 'backup_invalido' || (Number.isInteger(e.status) && e.status >= 400 && e.status < 500))) {
      return res.status(Number.isInteger(e.status) ? e.status : 400).json({ error: e.code || 'backup_invalido', message: e.message });
    }
    return res.status(500).json({ error: 'erro_restore', message: e.message });
  } finally {
    try {
      if (req.file && req.file.path && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
    } catch (e) { /* ignora */ }
  }
});

router.setPathsForTest = setPathsForTest;

module.exports = router;
