import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbFile = path.join(os.tmpdir(), `mtiq-report-${process.pid}.db`);

process.env.JWT_SECRET = ['test-jwt-secret', 'not-for-production', '0123456789'].join('-');
process.env.DB_PATH = dbFile;
process.env.TURNSTILE_ENABLED = 'false';
process.env.FRONTEND_URL = 'http://127.0.0.1:43131';

const { analyzeCSV } = await import('../lib/analyzer.js');
const { initDb, createRider, createSession } = await import('../lib/db.js');
const { signReportUrl } = await import('../lib/reportLink.js');
const deviceReports = (await import('../routes/device-reports.js')).default;

const HEADER = 'Record,Time,Latitude,Longitude,Altitude,Speed,GForceX,GForceZ,Lap,LeanAngle,GyroX,GyroY,GyroZ';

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

function raceboxWithLeanAndPit() {
  const rows = [HEADER];
  const t0 = Date.parse('2026-10-03T14:00:00.000Z');
  let i = 0;
  let ms = 0;
  const push = (n, lap, speed, gLat, gLon, lean, alt, step) => {
    for (let k = 0; k < n; k++) {
      ms += 1000;
      const iso = new Date(t0 + ms).toISOString();
      const lat = 44.22 + i * step;
      const lon = -77.15 - i * step;
      rows.push(`${i},${iso},${lat.toFixed(7)},${lon.toFixed(7)},${alt},${speed},${gLat},${gLon},${lap},${lean},0,0,0`);
      i++;
    }
  };
  push(15, 0, 20, 0.1, 0.05, 0, 100, 0.0002);
  push(20, 1, 120, 1.15, -0.92, 35, 120, 0.002);
  push(20, 2, 120, 1.15, -0.92, 35, 140, 0.002);
  push(20, 3, 120, 1.15, -0.92, 35, 150, 0.002);
  push(12, 4, 40, 0.4, -0.3, 8, 110, 0.00002);
  return rows.join('\n');
}

test('a lean-column CSV sets the lean flag and lap-only speed excludes pit', () => {
  const analysis = analyzeCSV(raceboxWithLeanAndPit());
  assert.equal(analysis.summary.hasLeanAngle, true);
  assert.equal(analysis.summary.format, 'racebox');
  assert.ok(analysis.summary.peakLean >= 35);
  assert.equal(analysis.laps.some((lap) => lap.maxLean >= 35), true);
  assert.equal(analysis.summary.hasElevation, true);
  assert.ok(analysis.metrics.maxAltitude >= 140);
  assert.ok(analysis.metrics.elevationGain > 0);

  assert.equal(analysis.laps.length, 4);
  assert.equal(analysis.metrics.timedLapCount, 3);
  assert.equal(typeof analysis.metrics.avgSpeed, 'number');
  assert.equal(typeof analysis.metrics.totalDistance, 'number');
  assert.equal(analysis.metrics.lapAvgSpeed, 120);
  assert.notEqual(analysis.metrics.avgSpeed, analysis.metrics.lapAvgSpeed);
  assert.ok(analysis.metrics.lapDistance > 0);
  assert.ok(analysis.metrics.lapDistance < analysis.metrics.totalDistance);

  assert.equal(analysis.metrics.gSplitMeasured, true);
  assert.equal(analysis.metrics.maxGForces.measured, true);
  assert.ok(Math.abs(analysis.metrics.maxGForces.braking - 0.92) < 0.02);
  assert.ok(Math.abs(analysis.metrics.maxGForces.cornering - 1.15) < 0.02);
  const quoted = (analysis.coaching.notes || []).map((n) => `${n.title} ${n.text}`).join('\n');
  assert.match(quoted, /1\.15G/);
  assert.match(quoted, /0\.92G/);
  assert.equal(/scaled from that peak/.test(quoted), false);

  const zeros = [HEADER, '1,2026-10-03T14:00:00.000Z,44.2,-77.1,0,10,0,0,0,0,0,0,0', '2,2026-10-03T14:00:01.000Z,44.201,-77.101,0,11,0,0,0,0,0,0,0'].join('\n');
  const flat = analyzeCSV(zeros);
  assert.equal(flat.summary.hasLeanAngle, false);
  assert.equal(flat.summary.hasElevation, false);
  assert.equal(flat.metrics.maxAltitude, undefined);
  assert.equal(flat.metrics.gSplitMeasured, false);

  const totalOnly = ['Lat,Lon,Speed,TotalG', '44.2,-77.1,100,1.4', '44.201,-77.101,110,1.2', '44.202,-77.102,108,1.3', '44.203,-77.103,112,1.1', '44.204,-77.104,109,1.0'].join('\n');
  const estimated = analyzeCSV(totalOnly);
  assert.equal(estimated.summary.hasLeanAngle, false);
  assert.equal(estimated.metrics.gSplitMeasured, false);
  assert.equal(estimated.metrics.maxGForces.measured, false);
  const estimateText = (estimated.coaching.notes || []).map((n) => n.text).join('\n');
  assert.match(estimateText, /not quoted as a measurement/);
  assert.equal(/Peak braking of/.test(estimateText), false);
  assert.equal(/Peak lateral load of/.test(estimateText), false);
});

test('device report PDF matches stored analysis and keeps the signed token', async () => {
  fs.rmSync(dbFile, { force: true });
  await initDb();
  createRider({ id: 'rider-pdf', firstName: 'Jordan', lastName: 'Lee', email: 'jordan@example.test', passwordHash: 'x' });
  const analysis = {
    summary: {
      trackName: 'Shannonville',
      sessionDate: '2026-10-03T02:30:00.000Z',
      lapCount: 2,
      hasLeanAngle: false,
      hasElevation: false,
    },
    metrics: { maxSpeed: 164, avgSpeed: 48, totalDistance: 12.5, maxG: 1.1 },
    laps: [
      { lapNumber: 1, time: 95, maxSpeed: 150, maxG: 1.1, avgSpeed: 100, distance: 3.2 },
      { lapNumber: 2, time: 96, maxSpeed: 155, maxG: 1.1, avgSpeed: 140, distance: 3.4 },
    ],
    lapStats: { best: 90, average: 92.5, count: 2, consistency: 'High' },
    coaching: { summary: 'Stored session notes.', notes: [{ title: 'Steady', text: 'Lap times stayed close.', iconPdf: '[*]' }] },
  };
  createSession({
    id: 'sess-pdf',
    riderId: 'rider-pdf',
    name: 'Saturday',
    track: 'Shannonville',
    bike: 'R6',
    date: '2026-10-03',
    analysisData: analysis,
    setup: { v: 1, displayUnits: { temp: 'C' }, conditions: { surface: 'dry' }, tires: { compound: 'SC1' } },
  });

  const app = express();
  app.use('/api/device', deviceReports);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const bare = await fetch(`${base}/api/device/sessions/sess-pdf/report`);
    assert.equal(bare.status, 403);
    assert.equal((await bare.json()).reason, 'missing');

    const bad = await fetch(`${base}/api/device/sessions/sess-pdf/report?token=not-a-token`);
    assert.equal(bad.status, 403);
    assert.equal((await bad.json()).reason, 'malformed');

    const url = signReportUrl('sess-pdf');
    const res = await fetch(base + url);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /application\/pdf/);
    const pdf = Buffer.from(await res.arrayBuffer());
    assert.equal(pdf.subarray(0, 5).toString('ascii'), '%PDF-');
    const text = pdfText(pdf);

    assert.ok(text.includes('1:30.000'), 'best lap');
    assert.ok(text.includes('1:32.500'), 'avg lap');
    assert.ok(text.includes('164 km/h'), 'top speed');
    assert.ok(text.includes('1.10G'), 'peak G to 2 decimals');
    assert.ok(text.includes('Sat, Oct 3, 2026'), 'formatted session day');
    assert.equal(text.includes('2026-10-03T'), false);
    assert.equal(/\bAI\b/i.test(text), false);
    assert.equal(/AI-/i.test(text), false);
    assert.ok(text.includes('Rule-based insights'));
    assert.ok(text.includes('Jordan Lee'));
    assert.ok(text.includes('R6'));
    assert.ok(text.includes('SC1'));
    assert.ok(text.includes('TIMED LAPS'));
    assert.ok(text.includes('6.60'));
    assert.equal(text.includes('48 km/h'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dbFile, { force: true });
  }
});
