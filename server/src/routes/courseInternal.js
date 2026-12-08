// Internal course routes, called by fsa-webhook-listener with the shared secret.
const crypto = require('crypto');
const express = require('express');
const rewrites = require('../services/course/rewrites');
const { HttpError } = require('../services/course/attempts');

const router = express.Router();

function requireInternalSecret(req, res, next) {
  const secret = process.env.INTERNAL_SECRET;
  const given = req.headers['x-internal-secret'];
  const h = x => crypto.createHash('sha256').update(String(x)).digest();
  if (!secret || typeof given !== 'string' || !crypto.timingSafeEqual(h(given), h(secret))) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return next();
}

router.post('/final-rewrite-paid', requireInternalSecret, async (req, res) => {
  try {
    res.json(await rewrites.recordStripeRewrite(req.body || {}));
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json(err.body);
    console.error('final-rewrite-paid failed:', err.message);
    return res.status(500).json({ error: 'Could not record the rewrite' });
  }
});

module.exports = router;
