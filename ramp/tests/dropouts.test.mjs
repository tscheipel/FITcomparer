// Aussetzer bei Leistung und Herzfrequenz.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { test } from 'node:test';

import { detectProtocol } from '../detect.js';
import { readRampActivity } from '../fit-decode.js';
import { bestRollingMean, filterHeartRate, findDropouts } from '../power-analysis.js';
import { evaluateParticipant, measureActivity } from '../result.js';

// 60 s bei 300 W nach 60 s bei 200 W; Aussetzer [from, to] als fehlender Wert.
function withDropout(from, to) {
  const samples = [];
  for (let t = 0; t < 120; t++) {
    const power = t < 60 ? 200 : 300;
    samples.push({ t, power: t >= from && t <= to ? null : power });
  }
  return samples;
}

test('Leistungsaussetzer bis 5 s: ueberbrueckt, letzter Wert gilt weiter', () => {
  assert.equal(bestRollingMean(withDropout(90, 90), 60).value, 300, '1 s');
  assert.equal(bestRollingMean(withDropout(80, 84), 60).value, 300, '5 s');
  // Aussetzer direkt nach dem Wechsel auf 300 W: der letzte Wert (200 W) gilt weiter, nicht 0 W.
  const early = bestRollingMean(withDropout(60, 62), 60);
  assert.ok(early.value > 290 && early.value < 300, `${early.value}`);
});

test('Leistungsaussetzer ueber 5 s: Fenster reisst ab', () => {
  const best = bestRollingMean(withDropout(80, 85), 60);
  assert.ok(best.end <= 80, `Fenster endet vor dem Aussetzer (${best.start}-${best.end})`);
  assert.ok(best.value < 300, 'die 300-W-Minute ist durch den Aussetzer geteilt');
});

test('Aussetzer finden: Anzahl, Dauer bis zum naechsten Messwert, offene Enden', () => {
  const samples = withDropout(80, 82);
  samples[119].power = null;
  const dropouts = findDropouts(samples, 'power');
  assert.deepEqual(dropouts.map(({ start, seconds }) => ({ start, seconds })), [{ start: 80, seconds: 3 }, { start: 119, seconds: Infinity }]);
  assert.equal(findDropouts(samples, 'power', { from: 0, to: 100 }).length, 1);
});

test('HF-Plausibilitaet: Spitzen, zu schnelle Spruenge und Artefakt-Plateaus fallen heraus', () => {
  const samples = [];
  for (let t = 0; t < 40; t++) {
    let heartRate = 150 + Math.floor(t / 4);
    if (t === 10) heartRate = 251; // einzelne Spitze
    if (t >= 20 && t < 25) heartRate = 210; // Sprung auf ein Plateau (Kadenz-Lock)
    if (t === 30) heartRate = null; // Aussetzer
    samples.push({ t, heartRate });
  }
  const { samples: filtered, rejected } = filterHeartRate(samples);
  assert.equal(rejected, 6);
  assert.equal(filtered[10].heartRate, null);
  assert.ok(filtered.slice(20, 25).every((sample) => sample.heartRate === null));
  assert.equal(filtered[25].heartRate, 156, 'danach wieder angenommen');
  assert.equal(filtered[30].heartRate, null, 'Aussetzer bleibt Aussetzer');
  const maxHeartRate = Math.max(...filtered.map((sample) => sample.heartRate).filter(Number.isFinite));
  assert.equal(maxHeartRate, 159);
});

test('HF-Werte ueber 230 bpm zaehlen nie', () => {
  assert.equal(filterHeartRate([{ t: 0, heartRate: 240 }, { t: 1, heartRate: 238 }]).rejected, 2);
});

// ------------------------------------------------------------------ Echte Datei vom 08.12.2026

const SAMPLE = fileURLToPath(new URL('../../fit/25329653498.zip', import.meta.url));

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

test('08.12.2026: HF-Aussetzer im Test werden gemeldet, HFmax bleibt 190', { skip: !existsSync(SAMPLE) && 'fit/25329653498.zip fehlt' }, () => {
  const activity = readRampActivity(firstFitFromZip(readFileSync(SAMPLE)));
  const measured = measureActivity(activity, detectProtocol(activity));
  assert.deepEqual(measured.heartRateDropouts, { count: 5, totalSeconds: 14, longestSeconds: 6, bridged: 4 });
  assert.equal(measured.powerDropouts, null);
  assert.equal(measured.heartRateRejected, 0);
  assert.equal(measured.maxHeartRate, 190);
  assert.equal(Math.round(measured.p60.value * 10) / 10, 346.7);

  const result = evaluateParticipant({ startPower: 60, increment: 20, stageSeconds: 60, lastStagePower: 360, lastStageSeconds: 33, bodyWeight: 67, sex: 'male' },
    measured, { ftpFactor: 0.75, ftp20Factor: 0.95 });
  const note = result.warnings.find((warning) => warning.key === 'info.heartRateDropouts');
  assert.deepEqual(note, { key: 'info.heartRateDropouts', params: { count: 5, total: 14, longest: 6, bridgeSeconds: 5 }, level: 'info' });
});
