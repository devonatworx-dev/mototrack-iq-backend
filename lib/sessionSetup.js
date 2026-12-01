'use strict';

// Rider-supplied conditions and bike setup.
// Stored as versioned JSON on sessions.setupJson, never inside analysisData.
// Numbers are stored in canonical units: °C, psi, kg, km/h, mm, fuel percent.
// Input may name the rider's display units, or tag a single value, and this
// module converts before anything is written.

export const SETUP_VERSION = 1;
export const MAX_SETUP_BYTES = 8192;
export const MAX_NOTES = 500;
const MAX_TEXT = 64;

const KPA_PER_PSI = 6.894757293168361;
const KG_PER_LB = 0.45359237;

const TEMP_UNITS = { c: 'C', '°c': 'C', celsius: 'C', f: 'F', '°f': 'F', fahrenheit: 'F' };
const PRESSURE_UNITS = { psi: 'psi', kpa: 'kPa', bar: 'bar' };
const WEIGHT_UNITS = { kg: 'kg', lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb' };
const SPEED_UNITS = { 'km/h': 'km/h', kmh: 'km/h', kph: 'km/h' };
const LENGTH_UNITS = { mm: 'mm' };
const FUEL_UNITS = { pct: 'pct', '%': 'pct', percent: 'pct', l: 'L', liter: 'L', litre: 'L', liters: 'L', litres: 'L' };

const UNIT_TABLES = {
  temp: TEMP_UNITS,
  pressure: PRESSURE_UNITS,
  weight: WEIGHT_UNITS,
  speed: SPEED_UNITS,
  length: LENGTH_UNITS,
  fuel: FUEL_UNITS,
};

const CANONICAL_UNITS = {
  temp: 'C',
  pressure: 'psi',
  weight: 'kg',
  speed: 'km/h',
  length: 'mm',
  fuel: 'pct',
};

// Diff order is the API contract order. Notes stay last and out of the short clause.
const DIFF_FIELDS = [
  { path: 'conditions.surface', label: 'surface' },
  { path: 'conditions.trackTempC', label: 'track temp', unit: '°C' },
  { path: 'conditions.airTempC', label: 'air temp', unit: '°C' },
  { path: 'conditions.humidityPct', label: 'humidity', unit: '%' },
  { path: 'conditions.windKph', label: 'wind', unit: 'km/h' },
  { path: 'conditions.sessionType', label: 'session type' },
  { path: 'tires.brand', label: 'tire brand' },
  { path: 'tires.compound', label: 'tire compound' },
  { path: 'tires.ageHeatCycles', label: 'tire heat cycles', unit: 'cycles' },
  { path: 'tires.front.coldPsi', label: 'front cold pressure', unit: 'psi' },
  { path: 'tires.front.hotPsi', label: 'front hot pressure', unit: 'psi' },
  { path: 'tires.rear.coldPsi', label: 'rear cold pressure', unit: 'psi' },
  { path: 'tires.rear.hotPsi', label: 'rear hot pressure', unit: 'psi' },
  { path: 'bike.fuelPct', label: 'fuel', unit: '%' },
  { path: 'bike.fuelType', label: 'fuel type' },
  { path: 'bike.engineTempC', label: 'engine temp', unit: '°C' },
  { path: 'bike.engineMap', label: 'engine map' },
  { path: 'bike.rideHeightMm.front', label: 'front ride height', unit: 'mm' },
  { path: 'bike.rideHeightMm.rear', label: 'rear ride height', unit: 'mm' },
  { path: 'bike.gearing.frontTeeth', label: 'front sprocket', unit: 'teeth' },
  { path: 'bike.gearing.rearTeeth', label: 'rear sprocket', unit: 'teeth' },
  { path: 'bike.suspension.front.preload', label: 'front preload' },
  { path: 'bike.suspension.front.compression', label: 'front compression' },
  { path: 'bike.suspension.front.rebound', label: 'front rebound' },
  { path: 'bike.suspension.rear.preload', label: 'rear preload' },
  { path: 'bike.suspension.rear.compression', label: 'rear compression' },
  { path: 'bike.suspension.rear.rebound', label: 'rear rebound' },
  { path: 'rider.weightKg', label: 'rider weight', unit: 'kg' },
  { path: 'rider.rating', label: 'rider rating' },
  { path: 'notes', label: 'notes' },
];

function fail(error) {
  return { ok: false, error };
}

function round(n, places) {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

function parseUnit(dimension, raw) {
  if (raw == null || raw === '') return null;
  const table = UNIT_TABLES[dimension];
  if (!table) return null;
  const key = String(raw).trim().toLowerCase();
  return table[key] || null;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readDisplayUnits(raw) {
  const units = { ...CANONICAL_UNITS };
  let fuelCapacityL = null;
  if (raw == null) return { ok: true, units, fuelCapacityL };
  if (!isPlainObject(raw)) return fail('setup.displayUnits must be an object');
  for (const dim of Object.keys(CANONICAL_UNITS)) {
    if (raw[dim] == null || raw[dim] === '') continue;
    const parsed = parseUnit(dim, raw[dim]);
    if (!parsed) return fail(`setup.displayUnits.${dim} has an unknown unit`);
    units[dim] = parsed;
  }
  if (raw.fuelCapacityL != null && raw.fuelCapacityL !== '') {
    if (typeof raw.fuelCapacityL !== 'number' || !Number.isFinite(raw.fuelCapacityL)) {
      return fail('setup.displayUnits.fuelCapacityL must be a number');
    }
    if (raw.fuelCapacityL < 1 || raw.fuelCapacityL > 40) {
      return fail('setup.displayUnits.fuelCapacityL is out of range (1–40 L)');
    }
    fuelCapacityL = round(raw.fuelCapacityL, 2);
  }
  return { ok: true, units, fuelCapacityL };
}

function convert(dimension, value, unit) {
  if (dimension === 'temp') {
    if (unit === 'C') return value;
    if (unit === 'F') return (value - 32) * 5 / 9;
  } else if (dimension === 'pressure') {
    if (unit === 'psi') return value;
    if (unit === 'kPa') return value / KPA_PER_PSI;
    if (unit === 'bar') return (value * 100) / KPA_PER_PSI;
  } else if (dimension === 'weight') {
    if (unit === 'kg') return value;
    if (unit === 'lb') return value * KG_PER_LB;
  } else if (dimension === 'speed') {
    if (unit === 'km/h') return value;
  } else if (dimension === 'length') {
    if (unit === 'mm') return value;
  } else if (dimension === 'fuel') {
    if (unit === 'pct') return value;
  }
  return null;
}

// A measure is a finite number in displayUnits, or { value, unit } for one field.
// `capacityL` is only meaningful on a fuel field tagged in liters.
function readMeasure(raw, spec) {
  const path = `setup.${spec.path}`;
  if (raw == null || raw === '') return { ok: true, absent: true };
  let value;
  let unit = spec.units[spec.dimension];
  let capacityL = null;
  if (typeof raw === 'number') {
    value = raw;
  } else if (isPlainObject(raw)) {
    if (raw.value == null || raw.value === '') return { ok: true, absent: true };
    if (typeof raw.value !== 'number' || !Number.isFinite(raw.value)) {
      return fail(`${path} must be a number`);
    }
    value = raw.value;
    if (raw.unit != null && raw.unit !== '') {
      const parsed = parseUnit(spec.dimension, raw.unit);
      if (!parsed) return fail(`${path} has an unknown unit`);
      unit = parsed;
    }
    if (raw.capacityL != null && raw.capacityL !== '') {
      if (typeof raw.capacityL !== 'number' || !Number.isFinite(raw.capacityL)) {
        return fail(`${path} capacityL must be a number`);
      }
      capacityL = raw.capacityL;
    }
  } else {
    return fail(`${path} must be a number`);
  }
  if (!Number.isFinite(value)) return fail(`${path} must be a number`);
  if (spec.integer && !Number.isInteger(value)) return fail(`${path} must be an integer`);

  let canonical = value;
  if (spec.dimension === 'fuel' && unit === 'L') {
    const tank = capacityL != null ? capacityL : spec.fuelCapacityL;
    if (typeof tank !== 'number' || tank < 1 || tank > 40) {
      return fail(`${path} in liters needs a tank size (displayUnits.fuelCapacityL, 1–40 L)`);
    }
    canonical = (value / tank) * 100;
  } else if (spec.dimension) {
    canonical = convert(spec.dimension, value, unit);
    if (canonical == null) return fail(`${path} has an unknown unit`);
  }
  const rounded = spec.integer ? value : round(canonical, spec.places);
  if (rounded < spec.min || rounded > spec.max) {
    return fail(`${path} is out of range (${spec.min}–${spec.max} ${spec.unitName})`);
  }
  return { ok: true, value: rounded };
}

function readText(raw, path, max) {
  if (raw == null || raw === '') return { ok: true, absent: true };
  if (typeof raw !== 'string') return fail(`setup.${path} must be a string`);
  const text = raw.trim();
  if (!text) return { ok: true, absent: true };
  if (text.length > max) return fail(`setup.${path} is too long (max ${max} characters)`);
  return { ok: true, value: text };
}

function readEnum(raw, path, allowed) {
  if (raw == null || raw === '') return { ok: true, absent: true };
  if (typeof raw !== 'string') return fail(`setup.${path} must be one of: ${allowed.join(', ')}`);
  const value = raw.trim().toLowerCase();
  if (!value) return { ok: true, absent: true };
  if (!allowed.includes(value)) return fail(`setup.${path} must be one of: ${allowed.join(', ')}`);
  return { ok: true, value };
}

function readObject(raw, path) {
  if (raw == null) return { ok: true, empty: true, value: null };
  if (!isPlainObject(raw)) return fail(`setup.${path} must be an object`);
  return { ok: true, empty: false, value: raw };
}

function assign(parent, key, value) {
  if (value == null) return;
  parent[key] = value;
}

function childIf(obj) {
  return obj && Object.keys(obj).length ? obj : null;
}

/**
 * Validate and normalize a setup payload.
 * Missing, null, or an object that is empty after unknown keys are stripped
 * is a successful empty setup (`setup: null`) — the session saves as before.
 * A bad enum, a bad unit, or an out-of-range number is `{ ok: false, error }`.
 */
export function normalizeSetup(input) {
  if (input == null) return { ok: true, setup: null };
  if (!isPlainObject(input)) return fail('setup must be an object');

  let encoded;
  try {
    encoded = JSON.stringify(input);
  } catch {
    return fail('setup must be an object');
  }
  if (Buffer.byteLength(encoded) > MAX_SETUP_BYTES) return fail('setup is too large');

  const display = readDisplayUnits(input.displayUnits != null ? input.displayUnits : input.units);
  if (!display.ok) return display;

  const conditionsIn = readObject(input.conditions, 'conditions');
  if (!conditionsIn.ok) return conditionsIn;
  const tiresIn = readObject(input.tires, 'tires');
  if (!tiresIn.ok) return tiresIn;
  const bikeIn = readObject(input.bike, 'bike');
  if (!bikeIn.ok) return bikeIn;
  const riderIn = readObject(input.rider, 'rider');
  if (!riderIn.ok) return riderIn;

  const conditions = {};
  if (!conditionsIn.empty) {
    const surface = readEnum(conditionsIn.value.surface, 'conditions.surface', ['dry', 'damp', 'wet', 'green']);
    if (!surface.ok) return surface;
    assign(conditions, 'surface', surface.value);

    const sessionType = readEnum(conditionsIn.value.sessionType, 'conditions.sessionType', ['practice', 'qualifying', 'race', 'other']);
    if (!sessionType.ok) return sessionType;
    assign(conditions, 'sessionType', sessionType.value);

    const measures = [
      ['trackTempC', 'temp', 2, -20, 80, '°C'],
      ['airTempC', 'temp', 2, -30, 55, '°C'],
      ['humidityPct', null, 1, 0, 100, '%'],
      ['windKph', 'speed', 1, 0, 120, 'km/h'],
    ];
    for (const [key, dimension, places, min, max, unitName] of measures) {
      const read = readMeasure(conditionsIn.value[key], {
        path: `conditions.${key}`,
        dimension,
        units: display.units,
        places, min, max, unitName,
        fuelCapacityL: display.fuelCapacityL,
      });
      if (!read.ok) return read;
      assign(conditions, key, read.value);
    }
  }

  const tires = {};
  if (!tiresIn.empty) {
    const brand = readText(tiresIn.value.brand, 'tires.brand', MAX_TEXT);
    if (!brand.ok) return brand;
    assign(tires, 'brand', brand.value);
    const compound = readText(tiresIn.value.compound, 'tires.compound', MAX_TEXT);
    if (!compound.ok) return compound;
    assign(tires, 'compound', compound.value);
    const age = readMeasure(tiresIn.value.ageHeatCycles, {
      path: 'tires.ageHeatCycles',
      units: display.units,
      places: 0, min: 0, max: 40, integer: true, unitName: 'cycles',
    });
    if (!age.ok) return age;
    assign(tires, 'ageHeatCycles', age.value);

    for (const end of ['front', 'rear']) {
      const endIn = readObject(tiresIn.value[end], `tires.${end}`);
      if (!endIn.ok) return endIn;
      if (endIn.empty) continue;
      const axle = {};
      for (const [key, min, max] of [['coldPsi', 8, 45], ['hotPsi', 8, 55]]) {
        const read = readMeasure(endIn.value[key], {
          path: `tires.${end}.${key}`,
          dimension: 'pressure',
          units: display.units,
          places: 2, min, max, unitName: 'psi',
        });
        if (!read.ok) return read;
        assign(axle, key, read.value);
      }
      const axleOut = childIf(axle);
      if (axleOut) tires[end] = axleOut;
    }
  }

  const bike = {};
  if (!bikeIn.empty) {
    const fuel = readMeasure(bikeIn.value.fuelPct, {
      path: 'bike.fuelPct',
      dimension: 'fuel',
      units: display.units,
      places: 2, min: 0, max: 100, unitName: '%',
      fuelCapacityL: display.fuelCapacityL,
    });
    if (!fuel.ok) return fuel;
    assign(bike, 'fuelPct', fuel.value);

    const fuelType = readText(bikeIn.value.fuelType, 'bike.fuelType', MAX_TEXT);
    if (!fuelType.ok) return fuelType;
    assign(bike, 'fuelType', fuelType.value);

    const engineTemp = readMeasure(bikeIn.value.engineTempC, {
      path: 'bike.engineTempC',
      dimension: 'temp',
      units: display.units,
      places: 2, min: 0, max: 160, unitName: '°C',
    });
    if (!engineTemp.ok) return engineTemp;
    assign(bike, 'engineTempC', engineTemp.value);

    const engineMap = readText(bikeIn.value.engineMap, 'bike.engineMap', MAX_TEXT);
    if (!engineMap.ok) return engineMap;
    assign(bike, 'engineMap', engineMap.value);

    const heightIn = readObject(bikeIn.value.rideHeightMm, 'bike.rideHeightMm');
    if (!heightIn.ok) return heightIn;
    if (!heightIn.empty) {
      const height = {};
      for (const end of ['front', 'rear']) {
        const read = readMeasure(heightIn.value[end], {
          path: `bike.rideHeightMm.${end}`,
          dimension: 'length',
          units: display.units,
          places: 1, min: -50, max: 400, unitName: 'mm',
        });
        if (!read.ok) return read;
        assign(height, end, read.value);
      }
      const heightOut = childIf(height);
      if (heightOut) bike.rideHeightMm = heightOut;
    }

    const gearIn = readObject(bikeIn.value.gearing, 'bike.gearing');
    if (!gearIn.ok) return gearIn;
    if (!gearIn.empty) {
      const gearing = {};
      const teeth = [
        ['frontTeeth', 8, 30],
        ['rearTeeth', 20, 90],
      ];
      for (const [key, min, max] of teeth) {
        const read = readMeasure(gearIn.value[key], {
          path: `bike.gearing.${key}`,
          units: display.units,
          places: 0, min, max, integer: true, unitName: 'teeth',
        });
        if (!read.ok) return read;
        assign(gearing, key, read.value);
      }
      const gearOut = childIf(gearing);
      if (gearOut) bike.gearing = gearOut;
    }

    const susIn = readObject(bikeIn.value.suspension, 'bike.suspension');
    if (!susIn.ok) return susIn;
    if (!susIn.empty) {
      const suspension = {};
      for (const end of ['front', 'rear']) {
        const endIn = readObject(susIn.value[end], `bike.suspension.${end}`);
        if (!endIn.ok) return endIn;
        if (endIn.empty) continue;
        const clicks = {};
        for (const key of ['preload', 'compression', 'rebound']) {
          const read = readMeasure(endIn.value[key], {
            path: `bike.suspension.${end}.${key}`,
            units: display.units,
            places: 2, min: 0, max: 40, unitName: 'clicks',
          });
          if (!read.ok) return read;
          assign(clicks, key, read.value);
        }
        const clicksOut = childIf(clicks);
        if (clicksOut) suspension[end] = clicksOut;
      }
      const susOut = childIf(suspension);
      if (susOut) bike.suspension = susOut;
    }
  }

  const rider = {};
  if (!riderIn.empty) {
    const weight = readMeasure(riderIn.value.weightKg, {
      path: 'rider.weightKg',
      dimension: 'weight',
      units: display.units,
      places: 2, min: 30, max: 200, unitName: 'kg',
    });
    if (!weight.ok) return weight;
    assign(rider, 'weightKg', weight.value);
    const rating = readMeasure(riderIn.value.rating, {
      path: 'rider.rating',
      units: display.units,
      places: 0, min: 1, max: 5, integer: true, unitName: '1–5',
    });
    if (!rating.ok) return rating;
    assign(rider, 'rating', rating.value);
  }

  const notes = readText(input.notes, 'notes', MAX_NOTES);
  if (!notes.ok) return notes;

  const setup = { v: SETUP_VERSION, displayUnits: { ...display.units } };
  if (display.units.fuel === 'L') {
    if (display.fuelCapacityL == null) {
      // Liters were declared but no fuel value needed the tank. Still require
      // the capacity so the UI can convert the stored percent back to liters
      // if a later edit sends fuel in liters under this display preference.
      // An unused "L" preference with no tank size cannot be echoed, so reject
      // only when a fuel value was actually sent in liters. A bare preference
      // without a value falls back to percent so empty fuel does not 400.
      if (bike.fuelPct == null) setup.displayUnits.fuel = 'pct';
      else return fail('setup.bike.fuelPct in liters needs a tank size (displayUnits.fuelCapacityL, 1–40 L)');
    } else {
      setup.displayUnits.fuelCapacityL = display.fuelCapacityL;
    }
  }
  const conditionsOut = childIf(conditions);
  const tiresOut = childIf(tires);
  const bikeOut = childIf(bike);
  const riderOut = childIf(rider);
  if (conditionsOut) setup.conditions = conditionsOut;
  if (tiresOut) setup.tires = tiresOut;
  if (bikeOut) setup.bike = bikeOut;
  if (riderOut) setup.rider = riderOut;
  if (notes.value) setup.notes = notes.value;

  const meaningful = Object.keys(setup).some((key) => key !== 'v' && key !== 'displayUnits');
  if (!meaningful) return { ok: true, setup: null };

  const stored = JSON.stringify(setup);
  if (Buffer.byteLength(stored) > MAX_SETUP_BYTES) return fail('setup is too large');
  return { ok: true, setup };
}

function getPath(obj, path) {
  if (!obj) return undefined;
  let cur = obj;
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function valuesEqual(a, b) {
  if (a == null && b == null) return true;
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 0.001;
  return a === b;
}

/**
 * Changed fields from the previous session's setup to this one.
 * Returns null when the previous session has no setup (nothing to compare).
 * Deltas are canonical-unit differences (this minus previous).
 */
export function diffSetup(previous, current) {
  if (!previous || typeof previous !== 'object') return null;
  const changed = [];
  for (const field of DIFF_FIELDS) {
    const from = getPath(previous, field.path);
    const to = current && typeof current === 'object' ? getPath(current, field.path) : undefined;
    if (valuesEqual(from, to)) continue;
    const numeric = typeof from === 'number' && typeof to === 'number';
    changed.push({
      path: field.path,
      label: field.label,
      from: from == null ? null : from,
      to: to == null ? null : to,
      delta: numeric ? round(to - from, 2) : null,
      unit: numeric ? (field.unit || null) : null,
    });
  }
  return { changed };
}

export function formatSigned(delta, unit) {
  const n = round(delta, 2);
  const sign = n > 0 ? '+' : n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const num = Number.isInteger(abs) ? String(abs) : String(abs);
  const body = `${sign}${num}`;
  if (!unit) return body;
  if (unit === '°C' || unit === '%') return `${body}${unit}`;
  return `${body} ${unit}`;
}

function trimNum(n) {
  const r = round(n, 2);
  return Number.isInteger(r) ? String(r) : String(r);
}

function changePhrase(change) {
  if (change.path === 'notes') return null;
  if (typeof change.delta === 'number') return `${change.label} ${formatSigned(change.delta, change.unit)}`;
  if (change.from != null && change.to != null) return `${change.label} ${change.from} → ${change.to}`;
  if (change.to != null) return `${change.label} ${change.to}`;
  if (change.from != null) return `${change.label} cleared`;
  return null;
}

/** Short "; field +delta, field +delta" clause for a day-summary note. Empty when nothing changed. */
export function correlationClause(diff) {
  if (!diff || !Array.isArray(diff.changed) || !diff.changed.length) return '';
  const parts = [];
  for (const change of diff.changed) {
    const phrase = changePhrase(change);
    if (!phrase) continue;
    parts.push(phrase);
    if (parts.length >= 4) break;
  }
  return parts.length ? `; ${parts.join(', ')}` : '';
}

export function formatSetupDiffLine(diff) {
  const clause = correlationClause(diff);
  return clause.startsWith('; ') ? clause.slice(2) : '';
}

/** One line per group for the single-session and day-report PDFs. */
export function formatSetupLines(setup) {
  if (!setup || typeof setup !== 'object') return [];
  const lines = [];
  const c = setup.conditions || {};
  const conditionBits = [];
  if (c.surface) conditionBits.push(`surface ${c.surface}`);
  if (c.sessionType) conditionBits.push(c.sessionType);
  if (c.trackTempC != null) conditionBits.push(`track ${trimNum(c.trackTempC)}°C`);
  if (c.airTempC != null) conditionBits.push(`air ${trimNum(c.airTempC)}°C`);
  if (c.humidityPct != null) conditionBits.push(`humidity ${trimNum(c.humidityPct)}%`);
  if (c.windKph != null) conditionBits.push(`wind ${trimNum(c.windKph)} km/h`);
  if (conditionBits.length) lines.push(conditionBits.join(' · '));

  const t = setup.tires || {};
  const tireBits = [];
  if (t.brand) tireBits.push(t.brand);
  if (t.compound) tireBits.push(t.compound);
  if (t.ageHeatCycles != null) tireBits.push(`${t.ageHeatCycles} heat cycles`);
  for (const [end, label] of [['front', 'front'], ['rear', 'rear']]) {
    const axle = t[end] || {};
    if (axle.coldPsi != null) tireBits.push(`${label} cold ${trimNum(axle.coldPsi)} psi`);
    if (axle.hotPsi != null) tireBits.push(`${label} hot ${trimNum(axle.hotPsi)} psi`);
  }
  if (tireBits.length) lines.push(`Tires: ${tireBits.join(' · ')}`);

  const b = setup.bike || {};
  const bikeBits = [];
  if (b.fuelPct != null) bikeBits.push(`fuel ${trimNum(b.fuelPct)}%`);
  if (b.fuelType) bikeBits.push(b.fuelType);
  if (b.engineTempC != null) bikeBits.push(`engine ${trimNum(b.engineTempC)}°C`);
  if (b.engineMap) bikeBits.push(`map ${b.engineMap}`);
  if (b.rideHeightMm) {
    if (b.rideHeightMm.front != null) bikeBits.push(`ride height front ${trimNum(b.rideHeightMm.front)} mm`);
    if (b.rideHeightMm.rear != null) bikeBits.push(`ride height rear ${trimNum(b.rideHeightMm.rear)} mm`);
  }
  if (b.gearing) {
    if (b.gearing.frontTeeth != null) bikeBits.push(`front sprocket ${b.gearing.frontTeeth}`);
    if (b.gearing.rearTeeth != null) bikeBits.push(`rear sprocket ${b.gearing.rearTeeth}`);
  }
  const sus = b.suspension || {};
  for (const end of ['front', 'rear']) {
    const clicks = sus[end];
    if (!clicks) continue;
    const bits = ['preload', 'compression', 'rebound']
      .filter((key) => clicks[key] != null)
      .map((key) => `${key} ${trimNum(clicks[key])}`);
    if (bits.length) bikeBits.push(`${end} suspension ${bits.join('/')}`);
  }
  if (bikeBits.length) lines.push(`Bike: ${bikeBits.join(' · ')}`);

  const r = setup.rider || {};
  const riderBits = [];
  if (r.weightKg != null) riderBits.push(`${trimNum(r.weightKg)} kg`);
  if (r.rating != null) riderBits.push(`rating ${r.rating}/5`);
  if (riderBits.length) lines.push(`Rider: ${riderBits.join(' · ')}`);

  if (setup.notes) lines.push(`Notes: ${setup.notes}`);
  return lines;
}
