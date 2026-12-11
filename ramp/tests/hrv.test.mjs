// HRV-Schwellen (DFA-alpha1): Bausteine mit synthetischen Daten, Einlesen aus einer geschriebenen FIT-Datei.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { detectProtocol } from '../detect.js';
import { readRampActivity } from '../fit-decode.js';
import {
  alpha1Series,
  analyzeHrv,
  correctArtifacts,
  dfaAlpha1,
  thresholdsFromSeries,
  threeZones,
} from '../hrv.js';
import { gaussian, syntheticRampSamples, writeFit } from './fit-writer.mjs';

test('DFA-alpha1: weisses Rauschen ~0,5, Zufallsweg deutlich ueber 1', () => {
  const random = gaussian(3);
  const white = Array.from({ length: 4000 }, () => 0.8 + 0.03 * random());
  const alphaWhite = dfaAlpha1(white);
  assert.ok(Math.abs(alphaWhite - 0.5) < 0.12, `weiss ${alphaWhite}`);

  let level = 0;
  const walk = Array.from({ length: 4000 }, () => {
    level += 0.004 * random();
    return 0.8 + level;
  });
  assert.ok(dfaAlpha1(walk) > 1.2, `Zufallsweg ${dfaAlpha1(walk)}`);
  assert.equal(dfaAlpha1(white.slice(0, 40)), null, 'zu kurz');
});

test('Artefakte: Extrasystole und ausgelassener Schlag werden erkannt und ersetzt', () => {
  const random = gaussian(9);
  const beats = Array.from({ length: 60 }, (value, index) => ({ t: index * 0.8, rr: 0.8 + 0.01 * random() }));
  beats[20].rr = 0.45;
  beats[40].rr = 1.6;
  beats[50].rr = 2.5;
  const corrected = correctArtifacts(beats);
  assert.deepEqual(corrected.map((beat, index) => (beat.artifact ? index : null)).filter((index) => index !== null), [20, 40, 50]);
  for (const index of [20, 40, 50]) {
    assert.ok(Math.abs(corrected[index].rr - 0.8) < 0.05, `ersetzt ${corrected[index].rr}`);
  }
});

test('Fenster: Luecken und zu viele Artefakte werden verworfen', () => {
  const random = gaussian(4);
  const beats = [];
  let t = 0;
  for (let index = 0; index < 1200; index++) {
    const rr = 0.6 + 0.02 * random();
    t += rr + (index === 600 ? 30 : 0);
    beats.push({ t, rr, artifact: index >= 900 && index % 10 === 0 });
  }
  const { points, rejected } = alpha1Series(beats);
  assert.ok(points.length > 0 && rejected > 0);
  for (const point of points) {
    const spansGap = point.t - 60 <= beats[599].t && point.t + 60 >= beats[600].t;
    assert.ok(!spansGap, `kein Fenster ueber die Luecke (Mitte ${point.t})`);
    assert.ok(point.artifactShare <= 0.05);
  }
});

test('Schwellen aus der Regression alpha1 ~ HF', () => {
  const points = [];
  for (let heartRate = 100; heartRate <= 180; heartRate += 1) {
    points.push({ t: heartRate, heartRate, alpha1: 1.2 - 0.018 * (heartRate - 100) });
  }
  const result = thresholdsFromSeries(points, 'heartRate');
  assert.ok(Math.abs(result.vt1.value - 125) < 1e-6);
  assert.ok(Math.abs(result.vt2.value - (100 + 0.7 / 0.018)) < 1e-6);
  assert.equal(result.vt2.extrapolated, false);
  assert.ok(result.r2 > 0.999);
  // alpha1 steigt mit der HF: keine Schwelle
  assert.equal(thresholdsFromSeries(points.map((point) => ({ ...point, alpha1: 2 - point.alpha1 })), 'heartRate'), null);
});

test('Drei Zonen nach Seiler aus HRVT1/HRVT2', () => {
  assert.deepEqual(threeZones(145.4, 166.6, { top: 190 }), [
    { id: '1', from: null, to: 144 },
    { id: '2', from: 145, to: 166 },
    { id: '3', from: 167, to: 190 },
  ]);
  assert.equal(threeZones(170, 150), null);
});

test('RR-Daten aus einer FIT-Datei: Einlesen, Zeitanker, ganze Kette', () => {
  const samples = syntheticRampSamples();
  const activity = readRampActivity(writeFit(samples));
  const total = samples.reduce((sum, sample) => sum + sample.rr.length, 0);
  assert.equal(activity.beats.length, total);
  assert.ok(Math.abs(activity.beats[activity.beats.length - 1].t - samples[samples.length - 1].t) < 1.5);
  assert.ok(activity.beats.every((beat, index) => index === 0 || beat.t > activity.beats[index - 1].t));

  const detection = detectProtocol(activity);
  assert.equal(detection.source, 'power');
  const hrv = analyzeHrv(activity.beats, { from: detection.testStart, to: detection.testEnd });
  assert.ok(hrv.windows > 100, `${hrv.windows} Fenster`);
  assert.ok(hrv.artifactShare < 0.01);
  assert.ok(hrv.heartRate, 'Schwellen gefunden');
  assert.ok(hrv.heartRate.slope < 0);
  assert.ok(hrv.heartRate.vt1.value < hrv.heartRate.vt2.value, 'VT1 unter VT2');
  assert.ok(hrv.heartRate.vt1.value > 110 && hrv.heartRate.vt2.value < 190);
});

test('Ohne hrv-Nachrichten: keine RR-Daten', () => {
  const samples = syntheticRampSamples().map(({ rr, ...rest }) => rest);
  assert.equal(readRampActivity(writeFit(samples)).beats, null);
  assert.equal(analyzeHrv(null), null);
});
