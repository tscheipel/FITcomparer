// Erkennung fuer Dateien ohne Workout-Stufen: Treppe aus dem Leistungsverlauf und Runde als Testfenster.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { test } from 'node:test';

import { detectProtocol, lastStageFromWindow, stagesFromPower } from '../detect.js';
import { readRampActivity } from '../fit-decode.js';
import { mapNominal } from '../models.js';

// Reproduzierbares Rauschen (+-amplitude W).
function noise(seed, amplitude) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return (state / 2147483648 - 0.5) * 2 * amplitude;
  };
}

// Aufwaermen bei 60 W, dann 60/20/1 bis lastSeconds in die Stufe lastStage, danach Ausrollen.
function rampRecords({ warmup = 240, lastStage = 15, lastSeconds = 25, offset = -5, amplitude = 15, seed = 7 } = {}) {
  const random = noise(seed, amplitude);
  const records = [];
  const end = warmup + lastStage * 60 + lastSeconds;
  for (let t = 0; t < end + 120; t++) {
    let power;
    if (t < warmup) {
      power = 60;
    } else if (t < end) {
      power = 60 + 20 * Math.floor((t - warmup) / 60) + offset;
    } else {
      power = 0;
    }
    records.push({ t, power: Math.max(0, Math.round(power + (power ? random() : 0))) });
  }
  return records;
}

test('Letzte Stufe aus dem Testfenster: exakt, Pausen abgezogen', () => {
  assert.deepEqual(lastStageFromWindow({ testStart: 362, testEnd: 362 + 902.5, startPower: 60, increment: 20, stageSeconds: 60 }),
    { lastStagePower: 360, lastStageSeconds: 2.5 });
  assert.deepEqual(lastStageFromWindow({ testStart: 0, testEnd: 960, startPower: 60, increment: 20, stageSeconds: 60 }),
    { lastStagePower: 380, lastStageSeconds: 0 });
  assert.deepEqual(lastStageFromWindow({ testStart: 0, testEnd: 130, pauses: [{ start: 50, end: 60 }], startPower: 50, increment: 15, stageSeconds: 60 }),
    { lastStagePower: 80, lastStageSeconds: 0 });
  assert.equal(lastStageFromWindow({ testStart: 10, testEnd: 5, startPower: 60, increment: 20, stageSeconds: 60 }), null);
});

test('Treppe aus dem Leistungsverlauf: verrauscht, 5 W unter Soll, eine einzige Runde', () => {
  const activity = { records: rampRecords(), laps: [], pauses: [], steps: [], workout: null };
  const detection = detectProtocol(activity);
  assert.equal(detection.source, 'power');
  assert.deepEqual(detection.protocol, { startPower: 60, increment: 20, stageSeconds: 60 });
  assert.equal(detection.lastStagePower, 360);
  assert.ok(Math.abs(detection.testStart - 240) <= 3, `Teststart ${detection.testStart}`);
  assert.ok(Math.abs(detection.lastStageSeconds - 25) <= 4, `letzte Stufe ${detection.lastStageSeconds} s`);
  assert.ok(detection.warnings.some((warning) => warning.key === 'warn.protocolFromPower'));
  assert.ok(!detection.warnings.some((warning) => warning.key === 'warn.endFromLoad'), 'keine Runde, also kein Rundenvergleich');
});

test('Treppe: andere Stufendauer (100/25/2) wird erkannt', () => {
  const random = noise(3, 10);
  const records = [];
  for (let t = 0; t < 300 + 8 * 120 + 50 + 60; t++) {
    const inTest = t >= 300 && t < 300 + 8 * 120 + 50;
    const power = t < 300 ? 100 : inTest ? 100 + 25 * Math.floor((t - 300) / 120) : 0;
    records.push({ t, power: Math.round(power + (power ? random() : 0)) });
  }
  const detection = detectProtocol({ records, laps: [], pauses: [], steps: [], workout: null });
  assert.equal(detection.source, 'power');
  assert.equal(detection.protocol.increment, 25);
  assert.equal(detection.protocol.stageSeconds, 120);
  assert.equal(detection.lastStagePower, 300);
});

test('Gleichmaessige Rampe ohne Stufen und konstante Fahrt: keine Treppe erfinden', () => {
  const random = noise(11, 10);
  const smooth = [];
  for (let t = 0; t < 1400; t++) {
    smooth.push({ t, power: t < 1300 ? Math.round(60 + t * 0.25 + random()) : 0 });
  }
  assert.equal(stagesFromPower({ records: smooth, pauses: [] }), null);
  const steady = [];
  for (let t = 0; t < 1800; t++) {
    steady.push({ t, power: Math.round(180 + random()) });
  }
  assert.equal(detectProtocol({ records: steady, laps: [], pauses: [], steps: [], workout: null }).source, 'none');
});

test('Ohne Leistung: Runde mit der hoechsten HF als Testfenster, Protokoll waehlbar', () => {
  const records = [];
  for (let t = 0; t < 1625; t += 2) {
    records.push({ t, power: null, heartRate: t < 362 ? 110 : t < 1265 ? 120 + (t - 362) / 15 : 140, cadence: null });
  }
  const lap = (start, timer, maxHeartRate) => ({ start, timer, elapsed: timer, end: start + timer, maxHeartRate, avgPower: null, stepIndex: null });
  const activity = { records, pauses: [], steps: [], workout: null,
    laps: [lap(0, 182, 103), lap(182, 180, 115), lap(362, 902.5, 187), lap(1265, 177, 184), lap(1442, 183, 132)] };

  const detection = detectProtocol(activity);
  assert.equal(detection.source, 'lap');
  assert.equal(detection.testStart, 362);
  assert.equal(detection.testEnd, 362 + 902.5);
  assert.equal(detection.lastStagePower, 360);
  assert.equal(detection.lastStageSeconds, 2.5);
  assert.ok(detection.warnings.some((warning) => warning.key === 'warn.windowFromLap' && warning.params.n === 3));

  const other = detectProtocol(activity, { fallbackProtocol: { startPower: 50, increment: 15, stageSeconds: 60 } });
  assert.equal(other.lastStagePower, 50 + 15 * 15);
  assert.equal(other.lastStageSeconds, 2.5);

  // Eine einzige Runde ist die ganze Aufzeichnung, kein Testfenster.
  assert.equal(detectProtocol({ ...activity, laps: [lap(0, 1625, 187)] }).source, 'none');
});

// ------------------------------------------------------------------ Echte Dateien (nur lokal, fit/ ist nicht im Repo)

function firstFitFromZip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let entry = buffer.readUInt32LE(end + 16);
  for (let index = 0; index < buffer.readUInt16LE(end + 10); index++) {
    const method = buffer.readUInt16LE(entry + 10);
    const size = buffer.readUInt32LE(entry + 20);
    const nameLength = buffer.readUInt16LE(entry + 28);
    const local = buffer.readUInt32LE(entry + 42);
    if (/\.fit$/i.test(buffer.toString('utf8', entry + 46, entry + 46 + nameLength))) {
      const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const data = buffer.subarray(dataStart, dataStart + size);
      return method === 8 ? inflateRawSync(data) : data;
    }
    entry += 46 + nameLength + buffer.readUInt16LE(entry + 30) + buffer.readUInt16LE(entry + 32);
  }
  throw new Error('keine FIT-Datei im ZIP');
}

const sample = (name) => fileURLToPath(new URL(`../../fit/${name}`, import.meta.url));
const WATCH = sample('12012023.zip');
const POWER_ONLY = sample('19102023.zip');

test('12.01.2023 (Uhr ohne Leistung): Testrunde 15:02,6, exakt gerechnet', { skip: !existsSync(WATCH) && 'fit/12012023.zip fehlt' }, () => {
  const activity = readRampActivity(firstFitFromZip(readFileSync(WATCH)));
  assert.equal(activity.weightKg, 66.4);
  assert.equal(activity.sex, 'male');
  const detection = detectProtocol(activity);
  assert.equal(detection.source, 'lap');
  assert.equal(detection.testStart, 362);
  assert.ok(Math.abs(detection.testEnd - (362 + 902.557)) < 1e-6);
  assert.equal(detection.lastStagePower, 360);
  assert.ok(Math.abs(detection.lastStageSeconds - 2.557) < 1e-6);
  assert.equal(Math.round(mapNominal(360, 20, 60, detection.lastStageSeconds) * 10) / 10, 340.9);
});

test('19.10.2023 (Leistung, eine Runde): Treppe 60/20/1, Abbruch in der 360-W-Stufe', { skip: !existsSync(POWER_ONLY) && 'fit/19102023.zip fehlt' }, () => {
  const activity = readRampActivity(firstFitFromZip(readFileSync(POWER_ONLY)));
  const detection = detectProtocol(activity);
  assert.equal(detection.source, 'power');
  assert.deepEqual(detection.protocol, { startPower: 60, increment: 20, stageSeconds: 60 });
  assert.equal(detection.lastStagePower, 360);
  // Laut Aufzeichnung 30 s; der Stufenbeginn ist hochgerechnet.
  assert.ok(detection.lastStageSeconds >= 22 && detection.lastStageSeconds <= 32, `${detection.lastStageSeconds} s`);
  assert.ok(detection.testStart >= 238 && detection.testStart <= 250, `Teststart ${detection.testStart}`);
});
