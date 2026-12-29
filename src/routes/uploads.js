'use strict';

/**
 * routes/uploads.js — Upload de anexos (Multer), remux automático WebM/Opus -> OGG/Opus e entrega inline/download.
 */

const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { authenticate, authorize, getAuthDeps } = require('../middleware/auth');
const { upload, UPLOAD_DIR } = require('../middleware/upload');
const { remuxWebmToOgg } = require('../utils/webm-to-ogg');

router.use(authenticate);

const INLINE_MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
  '.mp4': 'video/mp4',
  '.pdf': 'application/pdf',
};

// POST /api/uploads  (single file, campo "arquivo")
router.post('/', authorize('messages.send'), upload.single('arquivo'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'arquivo_obrigatorio', message: 'Nenhum arquivo enviado' });
    }

    let finalFilename = req.file.filename;
    let finalOriginal = req.file.originalname;
    let finalSize = req.file.size;
    let finalMime = req.file.mimetype;
    let duration = null;

    const ext = path.extname(finalFilename).toLowerCase();
    const isPtt = req.body && String(req.body.ptt).toLowerCase() === 'true';
    const isAudioWebm = ext === '.webm' && (isPtt || (finalMime && finalMime.toLowerCase().startsWith('audio/')));

    if (isAudioWebm && req.file.path && fs.existsSync(req.file.path)) {
      try {
        const rawBuf = fs.readFileSync(req.file.path);
        const converted = remuxWebmToOgg(rawBuf);
        if (converted.ok && converted.buffer) {
          const oggName = finalFilename.replace(/\.webm$/i, '.ogg');
          const oggPath = path.join(UPLOAD_DIR, oggName);
          fs.writeFileSync(oggPath, converted.buffer);
          try { fs.unlinkSync(req.file.path); } catch (e) { /* ignora */ }
          finalFilename = oggName;
          finalOriginal = finalOriginal.replace(/\.webm$/i, '.ogg');
          finalSize = converted.buffer.length;
          finalMime = 'audio/ogg';
          if (typeof converted.durationSeconds === 'number' && Number.isFinite(converted.durationSeconds)) {
            duration = converted.durationSeconds;
          }
        }
      } catch (convErr) {
        console.warn('[uploads] Falha ao remuxar WebM -> OGG (mantendo original):', convErr.message);
      }
    }

    const { db } = getAuthDeps();
    const url = `/api/uploads/${encodeURIComponent(finalFilename)}`;
    try {
      await db.auditLogs.create({
        user_id: req.user.id,
        action: 'UPLOAD_ATTACHMENT',
        entity: 'uploads',
        entity_id: finalFilename,
        details: finalOriginal,
        ip: req.ip,
        created_at: Date.now(),
      });
    } catch (e) { /* ignora */ }

    return res.json({
      error: null,
      arquivo: {
        nome: finalFilename,
        original: finalOriginal,
        tamanho: finalSize,
        url,
        mime: finalMime,
        duration,
      },
    });
  } catch (err) {
    console.error('[uploads] Erro no upload:', err);
    return res.status(500).json({ error: 'erro_interno', message: 'Erro ao processar upload' });
  }
});

// GET /api/uploads/:filename  (mídia inline com suporte a Range ou ?download=1 para anexo)
router.get('/:filename', (req, res) => {
  const filename = req.params.filename;
  if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\') || filename.includes('\0')) {
    return res.status(400).json({ error: 'nome_invalido', message: 'Nome de arquivo inválido' });
  }
  const resolvedUploadDir = path.resolve(UPLOAD_DIR);
  const filePath = path.resolve(resolvedUploadDir, filename);
  if (path.dirname(filePath) !== resolvedUploadDir) {
    return res.status(400).json({ error: 'nome_invalido', message: 'Nome de arquivo inválido' });
  }
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'não_encontrado', message: 'Arquivo não encontrado' });
  }

  const forceDownload = req.query.download === '1' || req.query.download === 'true';
  const ext = path.extname(filePath).toLowerCase();
  const inlineMime = INLINE_MIME_BY_EXT[ext];

  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (forceDownload || !inlineMime) {
    const customName = typeof req.query.name === 'string' && req.query.name.trim()
      ? path.basename(req.query.name.trim())
      : undefined;
    return customName ? res.download(filePath, customName) : res.download(filePath);
  }

  res.setHeader('Content-Type', inlineMime);
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  return res.sendFile(filePath);
});

module.exports = router;
