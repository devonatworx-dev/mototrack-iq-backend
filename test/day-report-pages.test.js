import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { buildDayProgress, generateDayReport } from '../lib/dayReport.js';
import { normalizeSetup } from '../lib/sessionSetup.js';

// A day report with a track map and several sessions that carry rider setup text
// pushes the AM/PM best boxes close to the bottom margin. Before the fix those
// blocks had no page-break check, so pdfkit auto-added one page per text call
// and the report came out with a run of header-only pages.

function pdfPages(buf) {
  const raw = Buffer.from(buf);
  const latin = raw.toString('latin1');
  const pages = latin.match(/\/Type\s*\/Page[^s]/g) || [];
  return pages.length;
}

function pageTextLengths(buf) {
  const raw = Buffer.from(buf);
  const latin = raw.toString('latin1');
  const out = [];
  const marker = /stream\r?\n/g;
  let found;
  while ((found = marker.exec(latin))) {
    const start = found.index + found[0].length;
    const end = latin.indexOf('endstream', start);
    if (end < 0) break;
    try {
      const s = zlib.inflateSync(raw.subarray(start, end)).toString('latin1');
      if (s.includes('BT') && s.includes('TJ')) {
        // hex strings inside TJ/Tj, count decoded glyph bytes
        let n = 0;
        for (const m of s.matchAll(/<([0-9A-Fa-f]{2,})>/g)) n += m[1].length / 2;
        out.push(n);
      }
    } catch { /* image or font stream */ }
  }
  return out;
}

function oval() {
  const path = [];
  for (let i = 0; i < 60; i += 1) {
    const a = (i / 60) * Math.PI * 2;
    path.push({ x: 500 + 300 * Math.cos(a), y: 400 + 180 * Math.sin(a), speed: 80 + 80 * Math.abs(Math.sin(a * 2)), t: i / 60 });
  }
  return { path, sectors: [] };
}

function fixture(i) {
  const at = `2026-07-04T${String(9 + i).padStart(2, '0')}:00:00-04:00`;
  const best = 92 - i * 0.5;
  const setup = normalizeSetup({
    conditions: { surface: 'dry', sessionType: 'practice', trackTempC: 18 + i * 2, airTempC: 16, notes: 'Example conditions note long enough to wrap onto a second line in the report.' },
    tires: { compound: 'SC1', front: { coldPsi: 30, hotPsi: 31 + i }, rear: { coldPsi: 28, hotPsi: 29 }, notes: 'Example tire note long enough to wrap onto a second line in the report.' },
    suspension: { front: { preload: 4, compression: 8, rebound: 8 }, rear: { preload: 6, compression: 10, rebound: 8 }, notes: 'Example suspension note long enough to wrap onto a second line in the report.' },
  }).setup;
  return {
    id: `s${i}`,
    name: `Sample session ${i + 1}`,
    date: '2026-07-04',
    createdAt: at,
    setup,
    analysisData: {
      summary: { trackName: 'Shannonville', sessionDate: at },
      lapStats: { best, count: 3, consistency: '0.4s' },
      laps: [{ lap: 1, time: best, maxSpeed: 160, maxG: 1.1, sectors: [] }],
      metrics: { maxSpeed: 160, avgSpeed: 110, maxG: 1.1 },
      visualizations: { trackMap: oval() },
    },
  };
}

for (const count of [2, 3, 4, 5]) {
  test(`day report with ${count} sessions and setup has no near-empty pages`, async () => {
    const day = buildDayProgress(Array.from({ length: count }, (_, i) => fixture(i)));
    const pdf = await generateDayReport(day, { riderName: 'Sample Rider', bikeName: 'SV650' });
    assert.equal(pdf.slice(0, 5).toString(), '%PDF-');
    const pages = pdfPages(pdf);
    // One page per roughly 40 lines of content; never a run of header-only pages.
    assert.ok(pages <= 3, `expected at most 3 pages, got ${pages}`);
    const lengths = pageTextLengths(pdf);
    assert.equal(lengths.length, pages);
    for (const [i, n] of lengths.entries()) {
      assert.ok(n > 120, `page ${i + 1} has almost no text (${n} glyphs)`);
    }
  });
}
