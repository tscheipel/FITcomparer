import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { test } from 'node:test';

import { detectProtocol, parseProtocolName } from '../detect.js';
import { readRampActivity } from '../fit-decode.js';
import { mapNominal } from '../models.js';
import { bestRollingMean, findLoadEnd, meanOver } from '../power-analysis.js';
import { measureActivity } from '../result.js';

const series = (from, to, value, step = 1) => {
  const samples = [];
  for (let t = from; t <= to; t += step) {
    samples.push({ t, power: typeof value === 'function' ? value(t) : value });
  }
  return samples;
};

test('beste 60-s-Leistung: zeitgewichtet, exakt 60 s', () => {
  const samples = [...series(0, 119, 200), ...series(120, 179, 300), ...series(180, 240, 100)];
  const best = bestRollingMean(samples, 60);
  assert.equal(best.value, 300);
  assert.equal(best.start, 120);
});

test('unregelmaessiges Sampling (Smart Recording): Werte gelten bis zum naechsten Punkt', () => {
  const samples = [{ t: 0, power: 100 }, { t: 2, power: 400 }, { t: 8, power: 100 }, ...series(9, 70, 100)];
  const best = bestRollingMean(samples, 6);
  assert.equal(best.value, 400);
  assert.equal(best.start, 2);
  // Ein Mittel ueber Punkte statt Zeit kaeme hier auf (100 + 400 + 100) / 3 = 200.
  assert.equal(meanOver(samples, 0, 10), (2 * 100 + 6 * 400 + 2 * 100) / 10);
});

test('kein Fenster ueber eine Datenluecke', () => {
  const samples = [...series(0, 40, 300), ...series(100, 140, 300)];
  assert.equal(bestRollingMean(samples, 60), null);
  assert.equal(bestRollingMean(samples, 30).value, 300);
});

test('kein Fenster ueber eine Timer-Pause, auch wenn die Luecke kurz ist', () => {
  const samples = [...series(0, 49, 300), ...series(53, 102, 300)];
  assert.ok(bestRollingMean(samples, 60), 'ohne Pause gilt eine 4-s-Luecke als durchgehend');
  assert.equal(bestRollingMean(samples, 60, { pauses: [{ start: 50, end: 53 }] }), null);
});

test('gemessene 0 W zaehlen, fehlende Werte nicht', () => {
  const zeros = series(0, 69, (t) => (t >= 30 && t < 40 ? 0 : 300));
  assert.equal(bestRollingMean(zeros, 60).value, 250);
  const missing = series(0, 69, (t) => (t >= 30 && t < 40 ? null : 300));
  assert.equal(bestRollingMean(missing, 60), null);
  assert.equal(meanOver(missing, 0, 70), 300);
});

test('Testende aus der Belastung: Abfall statt Lap-Ende, Ausreisser zaehlt nicht', () => {
  const samples = series(0, 45, (t) => (t <= 33 ? 300 : t === 34 ? 260 : t === 40 ? 400 : 0));
  assert.equal(findLoadEnd(samples, { from: 0, to: 45, threshold: 180 }), 35);
});

// ------------------------------------------------------------------ Erkennung mit synthetischen Aktivitaeten

function syntheticActivity({ rawTarget = (watts) => watts, lastSeconds = 30, stages = 10, withSteps = true, thresholdPower = null, actual = (watts) => watts } = {}) {
  const steps = [{ index: 0, durationType: 'open', targetType: 'open', intensity: 'warmup' }];
  const laps = [{ index: 0, start: 0, elapsed: 300, timer: 300, end: 300, avgPower: 100, stepIndex: 0 }];
  const records = series(0, 299, 100);
  for (let stage = 0; stage < stages; stage++) {
    const watts = 60 + stage * 20;
    const raw = rawTarget(watts);
    steps.push({ index: stage + 1, durationType: 'time', durationSeconds: 60, targetType: 'power', targetValue: 0,
      targetLow: raw - 5, targetHigh: raw + 5, intensity: 'active' });
    const start = 300 + stage * 60;
    const last = stage === stages - 1;
    const duration = last ? lastSeconds + 2 : 60;
    laps.push({ index: stage + 1, start, elapsed: duration, timer: duration, end: start + duration,
      avgPower: actual(watts), stepIndex: withSteps ? stage + 1 : null });
    for (let t = start; t < start + duration; t++) {
      records.push({ t, power: last && t >= start + lastSeconds ? 0 : actual(watts) });
    }
  }
  const end = laps[laps.length - 1].end;
  laps.push({ index: stages + 1, start: end, elapsed: 120, timer: 120, end: end + 120, avgPower: 80, stepIndex: withSteps ? stages + 1 : null });
  records.push(...series(Math.ceil(end), end + 120, 80));
  return { records, laps, pauses: [], steps: withSteps ? steps : [], workout: { name: 'Ramp 60/20/1' }, thresholdPower };
}

test('Erkennung aus Workout-Stufen (Watt direkt, wie Tacx)', () => {
  const detection = detectProtocol(syntheticActivity());
  assert.equal(detection.source, 'workout');
  assert.equal(detection.unit, 'watts');
  assert.deepEqual(detection.protocol, { startPower: 60, increment: 20, stageSeconds: 60 });
  assert.equal(detection.lastStagePower, 240);
  assert.equal(detection.lastStageSeconds, 30);
  assert.equal(detection.testStart, 300);
  assert.equal(detection.testEnd, 300 + 9 * 60 + 30);
  assert.ok(detection.warnings.some((warning) => warning.key === 'warn.endFromLoad'));
  assert.deepEqual(detection.lastCompleted, { target: 220, avgPower: 220 });
});

test('Erkennung: FIT-Konvention W + 1000 und %FTP', () => {
  assert.equal(detectProtocol(syntheticActivity({ rawTarget: (watts) => watts + 1000 })).unit, 'wattsOffset');
  const percent = detectProtocol(syntheticActivity({ rawTarget: (watts) => (watts / 200) * 100, thresholdPower: 200 }));
  assert.equal(percent.unit, 'percentFtp');
  assert.equal(percent.protocol.startPower, 60);
});

test('Erkennung: Sollwerte passen nicht zur Ist-Leistung -> Warnung', () => {
  const detection = detectProtocol(syntheticActivity({ actual: (watts) => watts * 1.5 }));
  assert.ok(detection.warnings.some((warning) => warning.key === 'warn.targetMismatch'));
});

test('Erkennung ohne Workout-Stufen ueber die Laps (mit Hinweis)', () => {
  const detection = detectProtocol(syntheticActivity({ withSteps: false, actual: (watts) => watts + 2 }));
  assert.equal(detection.source, 'laps');
  assert.deepEqual(detection.protocol, { startPower: 60, increment: 20, stageSeconds: 60 });
  assert.equal(detection.lastStagePower, 240);
  assert.ok(detection.warnings.some((warning) => warning.key === 'warn.protocolFromLaps'));
});

test('ohne Sollleistungen und Stufen-Laps: nichts erfinden', () => {
  const activity = { records: series(0, 600, 150), laps: [], pauses: [], steps: [], workout: null };
  const detection = detectProtocol(activity);
  assert.equal(detection.source, 'none');
  assert.equal(detection.lastStagePower, null);
  assert.ok(detection.warnings.some((warning) => warning.key === 'warn.noProtocol'));
  const measured = measureActivity(activity, {});
  assert.equal(measured.window, null);
  assert.equal(measured.p60.value, 150);
});

test('Datei ohne Herzfrequenz', () => {
  const activity = syntheticActivity();
  const detection = detectProtocol(activity);
  const measured = measureActivity(activity, detection);
  assert.equal(measured.hasHeartRate, false);
  assert.equal(measured.maxHeartRate, null);
  assert.equal(measured.p60.value, 220 * 0.5 + 240 * 0.5);
});

test('Protokoll aus dem Workout-Namen', () => {
  assert.deepEqual(parseProtocolName('Stufentest 60/20/1 380W max v2'), { startPower: 60, increment: 20, stageSeconds: 60 });
  assert.equal(parseProtocolName('Sweet Spot 3x10'), null);
});

// ------------------------------------------------------------------ Echte Beispieldatei (nur lokal, fit/ ist nicht im Repo)

const SAMPLE = fileURLToPath(new URL('../../fit/25329653498.zip', import.meta.url));

function firstFitFromZip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let entry = buffer.readUInt32LE(end + 16);
  const count = buffer.readUInt16LE(end + 10);
  for (let index = 0; index < count; index++) {
    const method = buffer.readUInt16LE(entry + 10);
    const size = buffer.readUInt32LE(entry + 20);
    const nameLength = buffer.readUInt16LE(entry + 28);
    const extraLength = buffer.readUInt16LE(entry + 30);
    const commentLength = buffer.readUInt16LE(entry + 32);
    const local = buffer.readUInt32LE(entry + 42);
    const name = buffer.toString('utf8', entry + 46, entry + 46 + nameLength);
    if (/\.fit$/i.test(name)) {
      const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const data = buffer.subarray(dataStart, dataStart + size);
      return method === 8 ? inflateRawSync(data) : data;
    }
    entry += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error('keine FIT-Datei im ZIP');
}

test('Beispieldatei 25329653498: Protokoll, Abbruch, P60/P300', { skip: !existsSync(SAMPLE) && 'fit/25329653498.zip fehlt' }, () => {
  const activity = readRampActivity(firstFitFromZip(readFileSync(SAMPLE)));
  assert.equal(activity.workout.name, 'Stufentest 60/20/1 380W max v2');
  assert.equal(activity.weightKg, null, 'kein Gewicht in der Datei');
  assert.deepEqual(activity.pauses, [{ start: 361, end: 412 }]);

  const detection = detectProtocol(activity);
  assert.equal(detection.source, 'workout');
  assert.equal(detection.unit, 'watts', 'Tacx schreibt Watt direkt, nicht %FTP (threshold_power 260)');
  assert.deepEqual(detection.protocol, { startPower: 60, increment: 20, stageSeconds: 60 });
  assert.equal(detection.lastStagePower, 360);
  assert.equal(detection.testStart, 420);
  // Lap 16 endet nach 34,086 s, die Leistung faellt aber schon nach 33 s unter 50 % von 360 W.
  assert.ok(Math.abs(detection.lapEnd - (1322 + 34.086)) < 1e-6);
  assert.equal(detection.testEnd, 1355);
  assert.equal(detection.lastStageSeconds, 33);
  assert.equal(detection.stages.filter((stage) => stage.complete).length, 15);

  const measured = measureActivity(activity, detection);
  assert.equal(Math.round(measured.p60.value * 10) / 10, 346.7);
  assert.equal(Math.round(measured.p300.value * 10) / 10, 307.5);
  assert.equal(measured.maxPower, 373, 'hoechster aufgezeichneter Sekundenwert');
  assert.equal(measured.deviceMaxPower, 377, 'Lap-Maximum des Geraets (feinere interne Abtastung)');
  assert.equal(measured.maxHeartRate, 190);
  assert.equal(Math.round(mapNominal(360, 20, 60, detection.lastStageSeconds) * 10) / 10, 351);
});
