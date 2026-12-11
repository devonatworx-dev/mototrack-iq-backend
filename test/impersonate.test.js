import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbFile = path.join(os.tmpdir(), `mtiq-impersonate-${process.pid}.db`);

process.env.JWT_SECRET = ['test-jwt-secret', 'not-for-production', '0123456789'].join('-');
process.env.DB_PATH = dbFile;
process.env.ADMIN_KEY = ['impersonate', 'admin', 'key'].join('-');
process.env.FRONTEND_URL = 'http://127.0.0.1:43128';
process.env.TURNSTILE_ENABLED = 'false';

const require = createRequire(path.join(root, 'package.json'));
const jwt = require('jsonwebtoken');

const db = await import('../lib/db.js');
const { app } = await import('../server.js');

const ADMIN = process.env.ADMIN_KEY;
const RIDER = 'view-rider';
const SESSION = 'view-session';

let server;
let base;

before(async () => {
  fs.rmSync(dbFile, { force: true });
  await db.initDb();
  db.createRider({
    id: RIDER,
    firstName: 'Casey',
    lastName: 'Lane',
    email: 'casey@example.com',
    passwordHash: 'x',
  });
  db.updateRider(RIDER, { verified: 1 });
  db.createSession({
    id: SESSION,
    riderId: RIDER,
    name: 'Morning',
    track: 'Calabogie',
    date: '2026-07-04',
    analysisData: {
      summary: { trackName: 'Calabogie', sessionDate: '2026-07-04' },
      laps: [{ lap: 1, time: 90 }],
      lapStats: { count: 1, best: 90 },
    },
  });
  db.createPromoCode({ code: 'VIEWAS', creditsGranted: 3 });
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dbFile, { force: true });
});

async function call(method, urlPath, { token, admin, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  if (admin) headers['x-admin-key'] = admin === true ? ADMIN : admin;
  const res = await fetch(base + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed;
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed, text };
}

function riderToken() {
  return jwt.sign({ riderId: RIDER }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

async function impersonate(id = RIDER) {
  return call('POST', `/api/admin/riders/${id}/impersonate`, { admin: true, body: {} });
}

test('non-admin cannot mint a view token', async () => {
  const missing = await call('POST', `/api/admin/riders/${RIDER}/impersonate`, { body: {} });
  const wrong = await call('POST', `/api/admin/riders/${RIDER}/impersonate`, { admin: 'not-the-key', body: {} });
  const asRider = await call('POST', `/api/admin/riders/${RIDER}/impersonate`, { token: riderToken(), body: {} });
  for (const res of [missing, wrong, asRider]) {
    assert.ok(res.status === 401 || res.status === 403, JSON.stringify(res));
    assert.equal(res.body.token, undefined);
  }
  assert.equal(missing.body.error, 'Admin authentication required');
});

test('unknown rider is 404 and is not logged as an impersonation', async () => {
  const lines = [];
  const orig = console.info;
  console.info = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    const res = await impersonate('missing-rider');
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'Rider not found');
    assert.equal(res.body.token, undefined);
    assert.equal(lines.some((line) => line.includes('missing-rider') || line.includes('impersonate')), false);
  } finally {
    console.info = orig;
  }
});

test('admin receives a 15-minute read-only rider token', async () => {
  const lines = [];
  const orig = console.info;
  console.info = (...args) => { lines.push(args.map(String).join(' ')); };
  let res;
  try {
    res = await impersonate();
  } finally {
    console.info = orig;
  }
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(typeof res.body.token, 'string');
  assert.deepEqual(res.body.rider, {
    id: RIDER,
    firstName: 'Casey',
    lastName: 'Lane',
    email: 'casey@example.com',
  });

  const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
  assert.equal(decoded.riderId, RIDER);
  assert.equal(decoded.readOnly, true);
  assert.equal(decoded.impersonatedBy, 'admin');
  assert.equal(decoded.exp - decoded.iat, 15 * 60);
  assert.equal(res.body.expiresAt, new Date(decoded.exp * 1000).toISOString());

  const line = lines.find((entry) => entry.includes('[admin/impersonate]'));
  assert.ok(line, lines.join('\n'));
  assert.match(line, new RegExp(`rider=${RIDER}`));
  assert.match(line, /at=\d{4}-\d{2}-\d{2}T/);
  assert.equal(line.includes(res.body.token), false);
  assert.equal(line.includes('eyJ'), false);
});

test('the view token can read the rider dashboard', async () => {
  const issued = await impersonate();
  const token = issued.body.token;
  const creditsBefore = db.getRiderById(RIDER).reportCredits;

  const me = await call('GET', '/api/auth/me', { token });
  assert.equal(me.status, 200);
  assert.equal(me.body.rider.id, RIDER);
  assert.equal(me.body.rider.firstName, 'Casey');
  assert.equal(me.body.rider.email, 'casey@example.com');
  assert.equal(me.body.rider.passwordHash, undefined);

  const sessions = await call('GET', '/api/sessions', { token });
  assert.equal(sessions.status, 200);
  assert.equal(sessions.body.sessions.length, 1);
  assert.equal(sessions.body.sessions[0].id, SESSION);
  assert.equal(sessions.body.sessions[0].track, 'Calabogie');

  const entitlement = await call('GET', '/api/sessions/entitlement', { token });
  assert.equal(entitlement.status, 200);
  assert.equal(entitlement.body.entitlement.riderId, RIDER);
  assert.equal(entitlement.body.entitlement.reportCredits, creditsBefore);

  const promo = await call('GET', '/api/promo/entitlement', { token });
  assert.equal(promo.status, 200);
  assert.equal(promo.body.entitlement.reportCredits, creditsBefore);

  const link = await call('GET', `/api/sessions/${SESSION}/report-link`, { token });
  assert.equal(link.status, 200);
  assert.match(link.body.url, /^\/api\/device\/sessions\/view-session\/report\?token=/);
  assert.equal(db.getRiderById(RIDER).reportCredits, creditsBefore);
});

test('upload, checkout, promo redeem, and other writes are rejected', async () => {
  const issued = await impersonate();
  const token = issued.body.token;
  const before = db.getRiderById(RIDER);
  const sessionsBefore = db.getSessionsByRider(RIDER).length;
  const promoBefore = db.getPromoCode('VIEWAS');

  const writes = [
    ['POST', '/api/sessions', { csvContent: 'Record,Time\n1,2026-07-04T14:00:00Z', date: '2026-07-04' }],
    ['POST', '/api/analyze', { csv: 'Record,Time\n1,2026-07-04T14:00:00Z' }],
    ['POST', '/api/report', { csv: 'Record,Time\n1,2026-07-04T14:00:00Z', riderName: 'Casey' }],
    ['POST', `/api/sessions/${SESSION}/report`, {}],
    ['POST', '/api/sessions/day-report', { date: '2026-07-04' }],
    ['POST', '/api/checkout/single', {}],
    ['POST', '/api/promo/redeem', { code: 'VIEWAS' }],
    ['PUT', '/api/auth/profile', { firstName: 'Hacked' }],
    ['POST', '/api/auth/select-plan', { plan: 'per_event' }],
    ['POST', '/api/feedback', { rating: 5, comment: 'view-as should not save' }],
  ];

  for (const [method, urlPath, body] of writes) {
    const res = await call(method, urlPath, { token, body });
    assert.equal(res.status, 403, `${method} ${urlPath} ${JSON.stringify(res.body)}`);
    assert.deepEqual(res.body, { error: 'Read-only admin view' });
  }

  const after = db.getRiderById(RIDER);
  assert.equal(after.reportCredits, before.reportCredits);
  assert.equal(after.reportsGenerated, before.reportsGenerated);
  assert.equal(after.firstName, 'Casey');
  assert.equal(after.plan, before.plan);
  assert.equal(after.passwordHash, 'x');
  assert.equal(db.getSessionsByRider(RIDER).length, sessionsBefore);
  assert.equal(Number(db.getPromoCode('VIEWAS').usedCount), Number(promoBefore.usedCount));
  assert.equal(db.getAllFeedback().some((row) => row.comment === 'view-as should not save'), false);
});

test('a normal rider token is not treated as read-only', async () => {
  const res = await call('POST', '/api/promo/redeem', { token: riderToken(), body: {} });
  assert.equal(res.status, 400);
  assert.notEqual(res.body.error, 'Read-only admin view');
});

test('anonymous feedback still accepts a request with no token', async () => {
  const res = await call('POST', '/api/feedback', { body: { rating: 4, comment: 'anonymous still works' } });
  assert.equal(res.status, 201);
  assert.equal(res.body.success, true);
});

test('an expired view token is rejected', async () => {
  const expired = jwt.sign(
    { riderId: RIDER, readOnly: true, impersonatedBy: 'admin', exp: Math.floor(Date.now() / 1000) - 30 },
    process.env.JWT_SECRET,
  );
  const me = await call('GET', '/api/auth/me', { token: expired });
  assert.equal(me.status, 401);
  assert.equal(me.body.error, 'Invalid or expired token');
  const sessions = await call('GET', '/api/sessions', { token: expired });
  assert.equal(sessions.status, 401);
});

test('a view token cannot be exchanged for a normal session token', async () => {
  const issued = await impersonate();
  const token = issued.body.token;
  const setup = await call('POST', '/api/auth/set-password', {
    body: { setupToken: token, password: 'Newpass1' },
  });
  assert.equal(setup.status, 403);
  assert.equal(setup.body.token, undefined);
  assert.deepEqual(setup.body, { error: 'Read-only admin view' });
  assert.equal(db.getRiderById(RIDER).passwordHash, 'x');

  const refresh = await call('POST', '/api/auth/refresh', { token, body: {} });
  assert.equal(refresh.status, 404);
  assert.equal(refresh.body.token, undefined);

  const stillReadOnly = jwt.verify(token, process.env.JWT_SECRET);
  assert.equal(stillReadOnly.readOnly, true);
  assert.equal(stillReadOnly.exp - stillReadOnly.iat, 15 * 60);
});

test('a real setup token still mints a normal session token', async () => {
  const id = 'setup-rider';
  db.createRider({
    id, firstName: 'Set', lastName: 'Up', email: 'setup@example.com', passwordHash: null,
  });
  db.updateRider(id, { verified: 1 });
  const setupToken = jwt.sign({ riderId: id, purpose: 'setup' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const res = await call('POST', '/api/auth/set-password', {
    body: { setupToken, password: 'Newpass1' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
  assert.equal(decoded.riderId, id);
  assert.equal(decoded.readOnly, undefined);
  assert.equal(decoded.impersonatedBy, undefined);
  assert.ok(decoded.exp - decoded.iat > 15 * 60);
  assert.notEqual(db.getRiderById(id).passwordHash, null);
});
