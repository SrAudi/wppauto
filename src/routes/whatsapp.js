'use strict';

/**
 * routes/whatsapp.js — Status, QR Code, conectar/desconectar (apenas admin).
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize } = require('../middleware/auth');
const wa = require('../wa');

router.use(authenticate);

// GET /api/whatsapp/status
router.get('/status', authorize('wa.view_status'), (req, res) => {
  return res.json({ error: null, ...wa.getStatus() });
});

// POST /api/whatsapp/connect
router.post('/connect', authorize('wa.manage'), async (req, res) => {
  try {
    // força nova tentativa caso esteja desconectado ou preso em conectando
    const force = wa.getStatus().status !== 'conectado';
    wa.connect(force);
    return res.json({ error: null, message: 'Conexão iniciada', ...wa.getStatus() });
  } catch (e) {
    return res.status(500).json({ error: 'erro_wa_connect', message: e.message });
  }
});

// POST /api/whatsapp/disconnect
router.post('/disconnect', authorize('wa.manage'), async (req, res) => {
  try {
    const clearSession = Boolean(req.body && req.body.limparSessao);
    await wa.disconnect(clearSession);
    return res.json({ error: null, message: 'Desconectado', ...wa.getStatus() });
  } catch (e) {
    return res.status(500).json({ error: 'erro_wa_disconnect', message: e.message });
  }
});

// GET /api/whatsapp/qr
router.get('/qr', authorize('wa.view_status'), (req, res) => {
  return res.json({ error: null, qr: wa.getStatus().qr, status: wa.getStatus().status });
});

module.exports = router;
