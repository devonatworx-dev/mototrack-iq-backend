import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import initSqlJs from 'sql.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbFile = path.join(os.tmpdir(), `mtiq-setup-${process.pid}.db`);

process.env.JWT_SECRET = ['test-jwt-secret', 'not-for-production', '0123456789'].join('-');
process.env.DB_PATH = dbFile;
process.env.TURNSTILE_ENABLED = 'false';
process.env.FRONTEND_URL = 'http://127.0.0.1:43129';

const require = createRequire(path.join(root, 'package.json'));
const jwt = require('jsonwebtoken');

const db = await import('../lib/db.js');
const { normalizeSetup } = await import('../lib/sessionSetup.js');
const { analyzeCSV } = await import('../lib/analyzer.js');
const { buildDayProgress } = await import('../lib/dayReport.js');
const { generateDayReport } = await import('../lib/dayReport.js');
const { generateReport } = await import('../lib/reportGenerator.js');
const { app } = await import('../server.js');

const CSV = [
  'Record,Time,Latitude,Longitude,Altitude,Speed,GForceX,GForceZ,Lap,LeanAngle,GyroX,GyroY,GyroZ',
  '1,2026-07-04T14:00:00Z,44.2,-77.1,100,80,0.1,0.1,1,5,0,0,0',
  '2,2026-07-04T14:00:01Z,44.201,-77.101,100,90,0.1,0.1,1,6,0,0,0',
].join('\n');

function tokenFor(riderId) {
  return jwt.sign({ riderId }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

function pdfText(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const latin = raw.toString('latin1');
  const streams = [];
  const marker = /stream\r?\n/g;
  let found;
  while ((found = marker.exec(latin))) {
    const start = found.index + found[0].length;
    const end = latin.indexOf('endstream', start);
    if (end < 0) break;
    try { streams.push(zlib.inflateSync(raw.subarray(start, end)).toString('latin1')); } catch { /* image or raw */ }
  }
  let text = '';
  for (const stream of streams) {
    if (!stream.includes('BT')) continue;
    const hex = /<([0-9A-Fa-f]{2,})>/g;
    let piece;
    while ((piece = hex.exec(stream))) {
      const bytes = piece[1];
      if (bytes.length % 2) continue;
      for (let i = 0; i < bytes.length; i += 2) {
        const code = Number.parseInt(bytes.slice(i, i + 2), 16);
        text += code === 0xb0 ? '°' : (code >= 32 && code < 127 ? String.fromCharCode(code) : ' ');
      }
    }
  }
  return text;
}

function columnNames(database, table) {
  const info = database.exec(`PRAGMA table_info(${table})`);
  if (!info[0]) return [];
  const nameI = info[0].columns.indexOf('name');
  return info[0].values.map((row) => row[nameI]);
}

test('setupJson migration is additive and idempotent on an existing database', async () => {
  fs.rmSync(dbFile, { force: true });
  const SQL = await initSqlJs();
  const seed = new SQL.Database();
  seed.run(`
    CREATE TABLE riders (
      id TEXT PRIMARY KEY,
      firstName TEXT NOT NULL,
      lastName TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      phone TEXT,
      passwordHash TEXT,
      experience TEXT,
      riderType TEXT,
      bikes TEXT,
      primaryTrack TEXT,
      lapTimer TEXT,
      notes TEXT,
      verified INTEGER DEFAULT 0,
      verifyToken TEXT,
      verifyTokenExpiry TEXT,
      consentAt TEXT,
      ontarioAttestedAt TEXT,
      plan TEXT,
      resetToken TEXT,
      resetTokenExpiry TEXT,
      reportCredits INTEGER DEFAULT 1,
      reportsGenerated INTEGER DEFAULT 0,
      signupCreditGranted INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);
  seed.run(
    `INSERT INTO riders (id, firstName, lastName, email, passwordHash, verified, plan, reportCredits, reportsGenerated, signupCreditGranted, createdAt, updatedAt)
     VALUES ('rider-existing', 'Pat', 'Password', 'pat.setup@example.test', 'x', 1, 'free', 4, 2, 1, '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z')`,
  );
  seed.run(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      riderId TEXT,
      deviceName TEXT,
      riderName TEXT,
      slotId TEXT,
      name TEXT,
      track TEXT,
      bike TEXT,
      date TEXT,
      csvContent TEXT,
      analysisData TEXT,
      creditConsumed INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL
    )
  `);
  const analysis = JSON.stringify({ summary: { trackName: 'Shannonville', sessionDate: '2026-06-01' }, laps: [{ time: 90.5 }] });
  seed.run(
    `INSERT INTO sessions (id, riderId, name, track, bike, date, analysisData, creditConsumed, createdAt)
     VALUES ('old-session', 'rider-existing', 'Old', 'Shannonville', 'R6', '2026-06-01', ?, 1, '2026-06-01T12:00:00.000Z')`,
    [analysis],
  );
  fs.writeFileSync(dbFile, Buffer.from(seed.export()));
  seed.close();

  await db.initDb();
  db.persistDb();

  const kept = db.getRiderById('rider-existing');
  assert.equal(kept.reportCredits, 4);
  assert.equal(kept.reportsGenerated, 2);
  assert.equal(kept.updatedAt, '2026-06-02T00:00:00.000Z');
  assert.equal(kept.passwordHash, 'x');

  const old = db.getSessionById('old-session');
  assert.equal(old.setup, null);
  assert.equal(old.setupJson, undefined);
  assert.equal(old.analysisData.summary.trackName, 'Shannonville');
  assert.equal(old.analysisData.laps[0].time, 90.5);
  assert.equal(Number(old.creditConsumed), 1);

  const onDisk = new SQL.Database(fs.readFileSync(dbFile));
  const names = columnNames(onDisk, 'sessions');
  assert.equal(names.filter((name) => name === 'setupJson').length, 1);
  assert.equal(names.includes('analysisData'), true);
  onDisk.close();

  await db.initDb();
  const again = db.getSessionById('old-session');
  assert.equal(again.setup, null);
  assert.equal(again.analysisData.laps[0].time, 90.5);
  assert.equal(Number(again.creditConsumed), 1);
  assert.equal(db.getRiderById('rider-existing').reportCredits, 4);
  assert.equal(db.getRiderById('rider-existing').updatedAt, '2026-06-02T00:00:00.000Z');

  db.createSession({
    id: 'new-with-setup',
    riderId: 'rider-existing',
    name: 'New',
    track: 'Shannonville',
    bike: 'R6',
    date: '2026-07-01',
    analysisData: { summary: { trackName: 'Shannonville' }, laps: [{ time: 88 }] },
    setup: { v: 1, displayUnits: { temp: 'C' }, conditions: { surface: 'dry' } },
  });
  await db.initDb();
  assert.equal(db.getSessionById('old-session').setup, null);
  assert.equal(db.getSessionById('old-session').analysisData.laps[0].time, 90.5);
  assert.equal(db.getSessionById('new-with-setup').setup.conditions.surface, 'dry');
  assert.equal(db.getSessionById('new-with-setup').analysisData.laps[0].time, 88);

  fs.rmSync(dbFile, { force: true });
});

function raceboxCsv() {
  const header = 'Record,Time,Latitude,Longitude,Altitude,Speed,GForceX,GForceZ,Lap,LeanAngle,GyroX,GyroY,GyroZ';
  const rows = [header];
  const t0 = Date.parse('2026-07-04T14:00:00.000Z');
  const push = (i, ms, lap) => {
    const iso = new Date(t0 + ms).toISOString();
    const lat = (44.2 + i * 0.0001).toFixed(7);
    const lon = (-77.1 - i * 0.0001).toFixed(7);
    rows.push(`${i},${iso},${lat},${lon},100,120,0.2,0.1,${lap},8,0,0,0`);
  };
  for (let i = 0; i < 10; i++) push(i, i * 1000, 0);
  for (let i = 0; i < 20; i++) push(10 + i, 10000 + Math.round((i * 62000) / 19), 1);
  for (let i = 0; i < 20; i++) push(30 + i, 72000 + Math.round((i * 58000) / 19), 2);
  return rows.join('\n');
}

function syntheticGpx() {
  const t0 = Date.parse('2026-07-04T15:00:00.000Z');
  const pts = [];
  const add = (i, ms, speed) => {
    const iso = new Date(t0 + ms).toISOString();
    const lat = (44.21 + (i % 20) * 0.0002).toFixed(6);
    const lon = (-77.11 - (i % 20) * 0.0002).toFixed(6);
    pts.push(`<trkpt lat="${lat}" lon="${lon}"><time>${iso}</time><speed>${speed}</speed></trkpt>`);
  };
  for (let i = 0; i < 10; i++) add(i, i * 1000, 0);
  for (let i = 0; i < 40; i++) add(10 + i, 10000 + Math.round((i * 40000) / 39), 20);
  for (let i = 0; i < 5; i++) add(50 + i, 51000 + i * 1000, 0);
  for (let i = 0; i < 40; i++) add(55 + i, 56000 + Math.round((i * 36000) / 39), 20);
  for (let i = 0; i < 5; i++) add(95 + i, 93000 + i * 1000, 0);
  return `<?xml version="1.0"?><gpx><trk><trkseg>${pts.join('')}</trkseg></trk></gpx>`;
}

test('analyzeCSV counts laps on a synthetic RaceBox CSV and a synthetic GPX', () => {
  const racebox = analyzeCSV(raceboxCsv());
  assert.equal(racebox.laps.length, 2);
  assert.equal(racebox.lapStats.count, 2);
  assert.equal(racebox.lapStats.best, 58);
  assert.equal(racebox.summary.format, 'racebox');

  const gpx = analyzeCSV(syntheticGpx());
  assert.equal(gpx.laps.length, 2);
  assert.equal(gpx.lapStats.count, 2);
  assert.equal(gpx.lapStats.best, 36);
});

function sessionFixture({ id, name, at, best, setup = null }) {
  return {
    id,
    name,
    date: '2026-07-04',
    createdAt: at,
    setup,
    analysisData: {
      summary: { trackName: 'Shannonville', sessionDate: at },
      lapStats: { best, count: 3, consistency: '0.4s' },
      laps: [{ lap: 1, time: best, maxSpeed: 160, maxG: 1.1 }],
      metrics: { maxSpeed: 160, avgSpeed: 110, maxG: 1.1 },
    },
  };
}

test('day progress reports setup diffs as correlation, and stays the same with no setup', () => {
  const bare = buildDayProgress([
    sessionFixture({ id: 'a', name: 'Opener', at: '2026-07-04T10:00:00-04:00', best: 92 }),
    sessionFixture({ id: 'b', name: 'Next', at: '2026-07-04T11:00:00-04:00', best: 91 }),
  ]);
  assert.equal(bare.summary.throughTheDay.steps[0].setup, null);
  assert.equal(bare.summary.throughTheDay.steps[0].setupDiff, null);
  assert.equal(bare.summary.throughTheDay.steps[1].setup, null);
  assert.equal(bare.summary.throughTheDay.steps[1].setupDiff, null);
  assert.equal(bare.summary.throughTheDay.steps[0].deltaFromPrevious, null);
  assert.ok(bare.summary.throughTheDay.steps[1].deltaFromPrevious < 0);
  assert.match(bare.notes.map((note) => note.title).join(' '), /Session 2 was/);
  assert.doesNotMatch(bare.notes.map((note) => note.title).join(' '), /pressure|track temp/);

  const first = {
    v: 1,
    displayUnits: { temp: 'C', pressure: 'psi', weight: 'kg', speed: 'km/h', length: 'mm', fuel: 'pct' },
    conditions: { trackTempC: 28, surface: 'dry' },
    tires: { front: { hotPsi: 30 } },
  };
  const second = {
    v: 1,
    displayUnits: first.displayUnits,
    conditions: { trackTempC: 32, surface: 'dry' },
    tires: { front: { hotPsi: 31.5 } },
  };
  const progress = buildDayProgress([
    sessionFixture({ id: 's2', name: 'Second', at: '2026-07-04T11:00:00-04:00', best: 89.58, setup: second }),
    sessionFixture({ id: 's1', name: 'First', at: '2026-07-04T10:00:00-04:00', best: 90, setup: first }),
  ]);
  const steps = progress.summary.throughTheDay.steps;
  assert.equal(steps[0].setupDiff, null);
  assert.equal(steps[0].setup.conditions.trackTempC, 28);
  assert.equal(steps[0].deltaFromPrevious, null);
  assert.ok(Math.abs(steps[1].deltaFromPrevious - (89.58 - 90)) < 0.001);
  const hot = steps[1].setupDiff.changed.find((row) => row.path === 'tires.front.hotPsi');
  const track = steps[1].setupDiff.changed.find((row) => row.path === 'conditions.trackTempC');
  assert.equal(hot.delta, 1.5);
  assert.equal(hot.unit, 'psi');
  assert.equal(hot.from, 30);
  assert.equal(hot.to, 31.5);
  assert.equal(track.delta, 4);
  assert.equal(track.unit, '°C');
  assert.equal(progress.sessionDetails[1].setupDiff.changed.length, steps[1].setupDiff.changed.length);
  const titled = progress.notes.map((note) => note.title).join('\n');
  assert.match(titled, /Session 2 was 0\.42s faster than session 1; track temp \+4°C, front hot pressure \+1\.5 psi/);
  const body = progress.notes.map((note) => note.text).join('\n');
  assert.match(body, /correlation, not a cause and not an instruction/);
  assert.doesNotMatch(body, /because|caused|due to/i);
});

test('session setup API, last-setup, and PDFs', async (t) => {
  fs.rmSync(dbFile, { force: true });
  await db.initDb();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function api(urlPath, { method = 'GET', token, body } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    if (text && (res.headers.get('content-type') || '').includes('json')) json = JSON.parse(text);
    return { status: res.status, json, text, headers: res.headers };
  }

  try {
    await t.test('empty and missing setup save like a session with no setup', async () => {
      const id = 'rider-empty';
      db.createRider({ id, firstName: 'Em', lastName: 'Pty', email: 'empty@example.test', passwordHash: 'x' });
      db.addReportCredits(id, 4);
      const auth = tokenFor(id);
      const before = db.getRiderById(id).reportCredits;
      for (const setup of [undefined, null, {}, { displayUnits: { temp: 'F' }, mystery: 1 }]) {
        const body = { name: 'Plain', track: 'Shannonville', bike: 'R6', date: '2026-07-04', csvContent: CSV };
        if (setup !== undefined) body.setup = setup;
        const res = await api('/api/sessions', { method: 'POST', token: auth, body });
        assert.equal(res.status, 201, res.text);
        assert.equal(res.json.session.setup, null);
        assert.equal(res.json.session.setupJson, undefined);
      }
      const list = await api('/api/sessions', { token: auth });
      assert.equal(list.status, 200);
      assert.equal(list.json.sessions.length, 4);
      assert.ok(list.json.sessions.every((session) => session.setup === null));
      assert.equal(db.getRiderById(id).reportCredits, before - 4);
    });

    await t.test('a valid setup is converted, stored outside analysis, and returned', async () => {
      const id = 'rider-valid';
      db.createRider({ id, firstName: 'Val', lastName: 'Id', email: 'valid@example.test', passwordHash: 'x' });
      const auth = tokenFor(id);
      const setup = {
        displayUnits: { temp: 'F', pressure: 'kPa', weight: 'lb', fuel: 'L', fuelCapacityL: 16 },
        conditions: {
          surface: 'Dry',
          trackTempC: 86,
          airTempC: { value: 32, unit: 'F' },
          humidityPct: 40,
          windKph: 12,
          sessionType: 'practice',
          ignored: true,
        },
        tires: {
          brand: 'Pirelli',
          compound: 'SC1',
          ageHeatCycles: 2,
          front: { coldPsi: 200 },
          rear: { hotPsi: { value: 2, unit: 'bar' } },
        },
        bike: { fuelPct: 8, fuelType: '98', engineMap: 'A', gearing: { frontTeeth: 15, rearTeeth: 45 } },
        rider: { weightKg: 150, rating: 4 },
        notes: 'green first session',
        extra: { no: 'thanks' },
      };
      const res = await api('/api/sessions', {
        method: 'POST',
        token: auth,
        body: { name: 'With setup', track: 'Shannonville', bike: 'R6', date: '2026-07-04', csvContent: CSV, setup },
      });
      assert.equal(res.status, 201, res.text);
      const stored = res.json.session.setup;
      assert.equal(stored.v, 1);
      assert.equal(stored.conditions.surface, 'dry');
      assert.equal(stored.conditions.trackTempC, 30);
      assert.equal(stored.conditions.airTempC, 0);
      assert.equal(stored.conditions.sessionType, 'practice');
      assert.equal(stored.conditions.ignored, undefined);
      assert.equal(stored.extra, undefined);
      assert.equal(stored.tires.front.coldPsi, 29.01);
      assert.equal(stored.tires.rear.hotPsi, 29.01);
      assert.equal(stored.tires.compound, 'SC1');
      assert.equal(stored.bike.fuelPct, 50);
      assert.equal(stored.rider.weightKg, 68.04);
      assert.equal(stored.rider.rating, 4);
      assert.deepEqual(stored.displayUnits, {
        temp: 'F', pressure: 'kPa', weight: 'lb', speed: 'km/h', length: 'mm', fuel: 'L', fuelCapacityL: 16,
      });
      assert.equal(JSON.stringify(res.json.session.analysisData).includes('SC1'), false);
      assert.equal(JSON.stringify(res.json.analysis).includes('SC1'), false);

      const detail = await api(`/api/sessions/${res.json.session.id}`, { token: auth });
      assert.equal(detail.status, 200);
      assert.equal(detail.json.session.setup.tires.compound, 'SC1');
      const list = await api('/api/sessions', { token: auth });
      assert.equal(list.json.sessions[0].setup.notes, 'green first session');

      const rewritten = db.updateSessionAnalysis(res.json.session.id, {
        ...detail.json.session.analysisData,
        summary: { ...detail.json.session.analysisData.summary, trackName: 'Renamed Track' },
      });
      assert.equal(rewritten.analysisData.summary.trackName, 'Renamed Track');
      assert.equal(rewritten.setup.tires.compound, 'SC1');
      assert.equal(rewritten.setup.conditions.trackTempC, 30);
    });

    await t.test('out of range, bad enums, and oversized setup do not insert or charge', async () => {
      const id = 'rider-bad';
      db.createRider({ id, firstName: 'Bad', lastName: 'Data', email: 'bad@example.test', passwordHash: 'x' });
      const auth = tokenFor(id);
      const credits = db.getRiderById(id).reportCredits;
      const generated = db.getRiderById(id).reportsGenerated;
      const cases = [
        { setup: { conditions: { surface: 'ice' } }, match: /must be one of: dry, damp, wet, green/ },
        { setup: { tires: { front: { coldPsi: 2 } } }, match: /out of range/ },
        { setup: { rider: { rating: 9 } }, match: /out of range/ },
        { setup: { notes: 'n'.repeat(501) }, match: /too long/ },
        { setup: { padding: 'x'.repeat(9000) }, match: /too large/ },
        { setup: 'not-an-object', match: /must be an object/ },
      ];
      for (const one of cases) {
        const res = await api('/api/sessions', {
          method: 'POST',
          token: auth,
          body: { track: 'Shannonville', bike: 'R6', date: '2026-07-04', csvContent: CSV, setup: one.setup },
        });
        assert.equal(res.status, 400, JSON.stringify(one.setup).slice(0, 80));
        assert.match(res.json.error, one.match);
      }
      assert.equal(db.getSessionsByRider(id).length, 0);
      assert.equal(db.getRiderById(id).reportCredits, credits);
      assert.equal(db.getRiderById(id).reportsGenerated, generated);
    });

    await t.test('last-setup prefers track+bike, then bike, then most recent, and is owner-only', async () => {
      const owner = 'rider-last';
      const other = 'rider-other';
      db.createRider({ id: owner, firstName: 'Own', lastName: 'Er', email: 'owner@example.test', passwordHash: 'x' });
      db.createRider({ id: other, firstName: 'Ot', lastName: 'Her', email: 'other@example.test', passwordHash: 'x' });
      const setupFor = (notes) => ({ v: 1, displayUnits: { temp: 'C' }, notes });
      db.createSession({
        id: 'old-r6-shan', riderId: owner, track: 'Shannonville', bike: 'R6', date: '2026-07-01',
        createdAt: '2026-07-01T12:00:00.000Z', setup: setupFor('oldest-r6-shannonville'),
      });
      db.createSession({
        id: 'mid-r6-ctmp', riderId: owner, track: 'CTMP', bike: 'R6', date: '2026-07-02',
        createdAt: '2026-07-02T12:00:00.000Z', setup: setupFor('mid-r6-ctmp'),
      });
      db.createSession({
        id: 'new-r1-shan', riderId: owner, track: 'Shannonville', bike: 'R1', date: '2026-07-03',
        createdAt: '2026-07-03T12:00:00.000Z', setup: setupFor('newest-r1-shannonville'),
      });
      db.createSession({
        id: 'newer-no-setup', riderId: owner, track: 'Shannonville', bike: 'R6', date: '2026-07-04',
        createdAt: '2026-07-04T12:00:00.000Z',
      });
      db.createSession({
        id: 'other-newer', riderId: other, track: 'Shannonville', bike: 'R6', date: '2026-07-05',
        createdAt: '2026-07-05T12:00:00.000Z', setup: setupFor('someone-else'),
      });

      const auth = tokenFor(owner);
      const same = await api('/api/sessions/last-setup?track=shannonville&bike=r6', { token: auth });
      assert.equal(same.status, 200);
      assert.equal(same.json.matched, 'track+bike');
      assert.equal(same.json.sessionId, 'old-r6-shan');
      assert.equal(same.json.setup.notes, 'oldest-r6-shannonville');

      const bike = await api('/api/sessions/last-setup?bike=R6', { token: auth });
      assert.equal(bike.json.matched, 'bike');
      assert.equal(bike.json.sessionId, 'mid-r6-ctmp');

      const recent = await api('/api/sessions/last-setup?track=Nowhere&bike=Ghost', { token: auth });
      assert.equal(recent.json.matched, 'recent');
      assert.equal(recent.json.sessionId, 'new-r1-shan');

      const anon = await api('/api/sessions/last-setup');
      assert.equal(anon.status, 401);

      const theirs = await api('/api/sessions/last-setup?track=Shannonville&bike=R6', { token: tokenFor(other) });
      assert.equal(theirs.status, 200);
      assert.equal(theirs.json.setup.notes, 'someone-else');
      assert.notEqual(theirs.json.sessionId, 'old-r6-shan');
    });

    await t.test('only the owner can replace setup, and a bad edit does not write', async () => {
      const owner = 'rider-edit';
      const other = 'rider-edit-other';
      db.createRider({ id: owner, firstName: 'Ed', lastName: 'It', email: 'edit@example.test', passwordHash: 'x' });
      db.createRider({ id: other, firstName: 'No', lastName: 'Pe', email: 'edit-other@example.test', passwordHash: 'x' });
      const created = await api('/api/sessions', {
        method: 'POST',
        token: tokenFor(owner),
        body: {
          track: 'Shannonville', bike: 'R6', date: '2026-07-04', csvContent: CSV,
          setup: { conditions: { surface: 'dry' }, notes: 'original' },
        },
      });
      assert.equal(created.status, 201, created.text);
      const sessionId = created.json.session.id;
      const credits = db.getRiderById(owner).reportCredits;
      const analysisBefore = db.getSessionById(sessionId).analysisData;

      const forbidden = await api(`/api/sessions/${sessionId}`, {
        method: 'PATCH',
        token: tokenFor(other),
        body: { setup: { notes: 'stolen' } },
      });
      assert.equal(forbidden.status, 403);
      assert.equal(db.getSessionById(sessionId).setup.notes, 'original');

      const bad = await api(`/api/sessions/${sessionId}`, {
        method: 'PUT',
        token: tokenFor(owner),
        body: { setup: { conditions: { surface: 'ice' } } },
      });
      assert.equal(bad.status, 400);
      assert.equal(db.getSessionById(sessionId).setup.notes, 'original');
      assert.equal(db.getSessionById(sessionId).setup.conditions.surface, 'dry');

      const ok = await api(`/api/sessions/${sessionId}`, {
        method: 'PATCH',
        token: tokenFor(owner),
        body: { setup: { conditions: { surface: 'wet' }, notes: 'updated' } },
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.session.setup.conditions.surface, 'wet');
      assert.equal(ok.json.session.setup.notes, 'updated');
      assert.equal(db.getRiderById(owner).reportCredits, credits);
      assert.deepEqual(db.getSessionById(sessionId).analysisData.summary, analysisBefore.summary);

      const cleared = await api(`/api/sessions/${sessionId}`, {
        method: 'PUT',
        token: tokenFor(owner),
        body: { setup: null },
      });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.json.session.setup, null);
    });

    await t.test('progress and both PDFs still work when setup is absent, and show it when present', async () => {
      const id = 'rider-pdf';
      db.createRider({ id, firstName: 'Pdf', lastName: 'Rider', email: 'pdf@example.test', passwordHash: 'x' });
      const analysis = {
        summary: { trackName: 'Shannonville', sessionDate: '2026-07-04T10:00:00-04:00', lapCount: 1 },
        metrics: { maxSpeed: 140, avgSpeed: 100, maxG: 1.1 },
        laps: [{ lapNumber: 1, time: 90, maxSpeed: 140, maxG: 1.1, sectors: [] }],
        lapStats: { best: 90, count: 1, consistency: 'High' },
        coaching: { notes: [{ title: 'Steady', text: 'Lap times stayed close.', iconPdf: '[*]' }] },
      };
      db.createSession({
        id: 'pdf-early', riderId: id, name: 'Early', track: 'Shannonville', bike: 'R6', date: '2026-07-08',
        createdAt: '2026-07-08T14:00:00.000Z', analysisData: analysis,
      });
      db.createSession({
        id: 'pdf-late', riderId: id, name: 'Late', track: 'Shannonville', bike: 'R6', date: '2026-07-08',
        createdAt: '2026-07-08T16:00:00.000Z',
        analysisData: { ...analysis, summary: { ...analysis.summary, sessionDate: '2026-07-04T16:00:00-04:00' }, lapStats: { best: 89, count: 1, consistency: 'High' }, laps: [{ lapNumber: 1, time: 89, maxSpeed: 140, maxG: 1.1, sectors: [] }] },
      });
      const progress = await api('/api/sessions/progress?date=2026-07-08', { token: tokenFor(id) });
      assert.equal(progress.status, 200, progress.text);
      const steps = progress.json.progress.summary.throughTheDay.steps;
      assert.equal(steps[0].setup, null);
      assert.equal(steps[0].setupDiff, null);
      assert.equal(steps[1].setup, null);
      assert.equal(typeof steps[1].deltaFromPrevious, 'number');
      assert.ok(progress.json.progress.summary.dayBest);

      const barePdf = await generateReport(analysis, { riderName: 'Pdf', bikeName: 'R6' });
      assert.equal(barePdf.slice(0, 5).toString(), '%PDF-');
      assert.equal(pdfText(barePdf).includes('Conditions & setup'), false);
      const bareDay = await generateDayReport(progress.json.progress, { riderName: 'Pdf', bikeName: 'R6' });
      const bareDayText = pdfText(bareDay);
      assert.equal(bareDay.slice(0, 5).toString(), '%PDF-');
      assert.equal(bareDayText.includes('Conditions & setup'), false);
      assert.match(bareDayText, /Rule-based insights are generated from your historical data/);
      assert.match(bareDayText, /rider-supplied conditions or setup are correlation/);

      const withSetup = normalizeSetup({
        conditions: { surface: 'dry', trackTempC: 28 },
        tires: { compound: 'SC1', front: { hotPsi: 30 } },
      });
      assert.equal(withSetup.ok, true);
      const setupPdf = await generateReport(analysis, { riderName: 'Pdf', bikeName: 'R6', setup: withSetup.setup });
      const setupText = pdfText(setupPdf);
      assert.match(setupText, /Conditions & setup/);
      assert.match(setupText, /SC1/);
      assert.match(setupText, /Rule-based insights are generated from your historical data/);

      const day = buildDayProgress([
        sessionFixture({ id: 'd1', name: 'First', at: '2026-07-04T10:00:00-04:00', best: 90, setup: { ...withSetup.setup, tires: { front: { hotPsi: 30 } }, conditions: { trackTempC: 28 } } }),
        sessionFixture({ id: 'd2', name: 'Second', at: '2026-07-04T11:00:00-04:00', best: 89.58, setup: { ...withSetup.setup, tires: { front: { hotPsi: 31.5 } }, conditions: { trackTempC: 32 } } }),
      ]);
      const dayPdf = await generateDayReport(day, { riderName: 'Pdf', bikeName: 'R6' });
      const dayText = pdfText(dayPdf);
      assert.match(dayText, /Conditions & setup/);
      assert.match(dayText, /front hot pressure \+1\.5 psi/);
      assert.match(dayText, /track temp \+4/);
      assert.match(dayText, /Correlation only/);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dbFile, { force: true });
  }
});
