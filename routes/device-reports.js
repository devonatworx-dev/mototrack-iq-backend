import express from 'express';
import { getSessionById, getRiderById } from '../lib/db.js';
import { verifyReportToken } from '../lib/reportLink.js';
import { generateReport } from '../lib/reportGenerator.js';
import { backfillTrackMap, hasTrackMap } from '../lib/trackMapBackfill.js';

const router = express.Router();

// Browser download for a report that was already generated.
// The rider portal mints the URL from GET /api/sessions/:id/report-link
// (rider JWT plus session ownership). The admin panel mints it from
// GET /api/admin/sessions/:id/report-link (admin key). The browser then
// opens this URL with no Authorization header, so the signed token is the
// credential. Pit-wall list, end-of-day, and BLE upload routes are not mounted.
//
// The PDF is the full session report (track map, charts, lap table, setup,
// rule-based insights), the same generator the portal analysis is built from.

function reportRiderName(session) {
  const onSession = session.riderName && String(session.riderName).trim();
  if (onSession) return onSession;
  if (session.riderId) {
    const rider = getRiderById(session.riderId);
    if (rider) {
      const name = [rider.firstName, rider.lastName].filter(Boolean).join(' ').trim();
      if (name) return name;
    }
  }
  return 'Rider';
}

function filePart(value, fallback) {
  const s = String(value || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return s || fallback;
}

// GET /api/device/sessions/:id/report?token=<signed> — stream PDF.
// Browser navigation can't send auth headers, so this route is protected by a
// short-lived signed token minted by an authed endpoint (rider or admin). A bare
// request with no valid token is rejected (closes the open-report privacy hole).
// Admin key in the X-Admin-Key/Bearer header also grants access (for the admin panel).
router.get('/sessions/:id/report', async (req, res) => {
  try {
    // Accept EITHER a valid signed token OR a valid admin key.
    const adminKey = req.headers['x-admin-key']
      || (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')
          ? req.headers.authorization.slice(7) : null);
    const isAdmin = !!process.env.ADMIN_KEY && adminKey === process.env.ADMIN_KEY;
    if (!isAdmin) {
      const v = verifyReportToken(req.params.id, req.query.token);
      if (!v.ok) {
        const status = v.reason === 'expired' ? 410 : 403;
        return res.status(status).json({
          error: v.reason === 'expired' ? 'This report link has expired' : 'A valid report link is required',
          reason: v.reason
        });
      }
    }

    const session = getSessionById(req.params.id);
    if (!session) return res.status(404).json({ error: 'Session not found' });

    // Legacy sessions have no map in their stored analysis. Regenerate it from
    // the stored CSV the same way POST /api/sessions/:id/report does. A failed
    // backfill still returns the rest of the report.
    if (!hasTrackMap(session.analysisData)) {
      try {
        const bf = backfillTrackMap(session);
        if (bf.session) session.analysisData = bf.session.analysisData;
      } catch (err) {
        console.error('[device-report] track map backfill failed:', err.message);
      }
    }

    const pdf = await generateReport(session.analysisData, {
      riderName: reportRiderName(session),
      bikeName: session.bike || '',
      setup: session.setup || null,
      sessionDate: session.date || null,
    });

    const day = (/^(\d{4}-\d{2}-\d{2})/.exec(String(session.date || '')) || [])[1] || 'report';
    const riderFile = filePart(reportRiderName(session), 'session');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="MotoTrackIQ-${riderFile}-${day}.pdf"`);
    res.send(pdf);
  } catch (err) {
    console.error('[device-report]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Report failed' });
  }
});

export default router;
