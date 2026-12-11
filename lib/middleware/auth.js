'use strict';

import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import config from '../config.js';

// No hardcoded fallback: JWT_SECRET is required and the process refuses to
// start without it. The previous fallback was a literal committed
// to a public repo, so it was a well-known constant that
// let anyone forge valid rider tokens.
const JWT_SECRET = config.jwtSecret;

// Admin "view as rider" tokens are normal rider JWTs plus readOnly: true.
// Safe methods only. Credit spends live on POST /api/sessions,
// POST /api/sessions/:id/report, POST /api/report, and POST /api/report/email.
// GET /api/sessions/:id/report-link and the signed PDF download do not
// consume credits, so a view token can open them.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function applyRider(req, res, decoded) {
  req.riderId = decoded.riderId;
  if (decoded.readOnly === true) {
    req.readOnly = true;
    if (!SAFE_METHODS.has(req.method)) {
      res.status(403).json({ error: 'Read-only admin view' });
      return false;
    }
  }
  return true;
}

export function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const token = authHeader.slice(7);
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!applyRider(req, res, decoded)) return;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// Constant-time string comparison. Hashing to a fixed width first lets
// timingSafeEqual handle inputs of different lengths without throwing.
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Admin gate: requires a shared secret in the X-Admin-Key header (or Bearer) that
// matches the ADMIN_KEY env var. Fails closed if ADMIN_KEY is unset.
export function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_KEY;
  if (!expected) {
    return res.status(503).json({ error: 'Admin access not configured' });
  }
  const provided =
    req.headers['x-admin-key'] ||
    (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null);
  if (!provided || !safeEqual(provided, expected)) {
    return res.status(401).json({ error: 'Admin authentication required' });
  }
  next();
}

export function optionalAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      // A valid view token must not submit feedback or any other optional-auth write.
      if (!applyRider(req, res, decoded)) return;
    } catch (err) {
      // ignore invalid token for optional auth
    }
  }
  next();
}
