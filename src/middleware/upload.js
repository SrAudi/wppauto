'use strict';

/**
 * middleware/upload.js — Configuração do Multer para anexos.
 * Arquivos salvos em data/uploads/ com nome sanitizado (UUID + extensão).
 */

const multer = require('multer');
const path = require('path');
const fs = require('fs');

const UPLOAD_DIR = path.join(__dirname, '..', '..', 'data', 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const MAX_MB = parseInt(process.env.MAX_UPLOAD_MB || '10', 10);
const DEFAULT_ALLOWED = 'jpg,jpeg,png,webp,gif,pdf,doc,docx,xls,xlsx,ppt,pptx,csv,mp3,ogg,m4a,wav,webm,mp4,zip,txt';
const ALLOWED = new Set((process.env.UPLOAD_ALLOWED_EXTENSIONS || DEFAULT_ALLOWED).split(',').map((e) => e.trim().toLowerCase()).filter(Boolean));
// Garante suporte a gravação de áudio (webm/ogg/wav) mesmo em ambientes com .env legado
['webm', 'ogg', 'wav', 'gif'].forEach((ext) => ALLOWED.add(ext));

function extname(filename) {
  return path.extname(filename).toLowerCase();
}

const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) => {
    const { v4: uuidv4 } = require('uuid');
    const ext = extname(file.originalname);
    cb(null, `${uuidv4()}${ext}`);
  },
});

function fileFilter(req, file, cb) {
  const ext = extname(file.originalname).replace('.', '');
  if (!ALLOWED.has(ext)) {
    return cb(new Error(`extensão_nao_permitida: ${ext}`), false);
  }
  cb(null, true);
}

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: MAX_MB * 1024 * 1024 },
});

module.exports = { upload, UPLOAD_DIR };
