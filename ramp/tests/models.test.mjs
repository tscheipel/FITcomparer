// Aufruf im Projektordner:  node --test ramp/tests/
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  FTP_SENSITIVITY_FACTORS,
  ftp20Target,
  ftpFrom,
  mapNominal,
  modelSpread,
  perKg,
  roundHalfUp,
  vo2Acsm,
  vo2Friend,
  vo2HawleyNoakes,
  vo2Jurov,
} from '../models.js';
import { evaluateParticipant } from '../result.js';

const near = (actual, expected, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);

test('Testfall A: historischer ZwiftHacks-Screenshot', () => {
  const map = mapNominal(360, 20, 60, 30);
  assert.equal(map, 350);
  const ftp = ftpFrom(map, 0.75);
  assert.equal(ftp, 262.5);
  assert.equal(roundHalfUp(ftp), 263);
  assert.equal(roundHalfUp(ftp20Target(ftp, 0.95)), 276);
  assert.equal(roundHalfUp(perKg(ftp, 67), 2), 3.92);
  const vo2 = vo2HawleyNoakes(map, 67);
  assert.equal(roundHalfUp(vo2.absolute, 2), 4.43);
  assert.equal(roundHalfUp(vo2.relative, 1), 66.1);
});

test('Testfall B: Stufentest vom 08.12.2026 (nominal und gemessen)', () => {
  const inputs = { startPower: 60, increment: 20, stageSeconds: 60, lastStagePower: 360, lastStageSeconds: 34.1, bodyWeight: 67, sex: 'male' };
  const measured = { window: { start: 0, end: 1 }, hasPower: true, p60: { value: 346.7 }, p300: { value: 307.5 } };
  const result = evaluateParticipant(inputs, measured, { ftpFactor: 0.75, ftp20Factor: 0.95 });
  assert.deepEqual(result.errors, []);

  const expected = {
    nominal: { power: 351.4, perKg: 5.24, ftp: 264, ftpPerKg: 3.93, ftp20: 277, hn: 66.3, acsm: 63.6, friend: 59.3, jurov: 59.1 },
    measured: { power: 346.7, perKg: 5.17, ftp: 260, ftpPerKg: 3.88, ftp20: 274, hn: 65.5, acsm: 62.9, friend: 58.6, jurov: 58.7 },
  };
  for (const [basisName, values] of Object.entries(expected)) {
    const basis = result[basisName];
    assert.equal(roundHalfUp(basis.power, 1), values.power, `${basisName} power`);
    assert.equal(roundHalfUp(basis.perKg, 2), values.perKg, `${basisName} W/kg`);
    assert.equal(roundHalfUp(basis.ftp), values.ftp, `${basisName} FTP`);
    assert.equal(roundHalfUp(basis.ftpPerKg, 2), values.ftpPerKg, `${basisName} FTP W/kg`);
    assert.equal(roundHalfUp(basis.ftp20), values.ftp20, `${basisName} 20 min`);
    assert.equal(roundHalfUp(basis.vo2.hawleyNoakes.relative, 1), values.hn, `${basisName} H&N`);
    assert.equal(roundHalfUp(basis.vo2.acsm.relative, 1), values.acsm, `${basisName} ACSM`);
    assert.equal(roundHalfUp(basis.vo2.friend.relative, 1), values.friend, `${basisName} FRIEND`);
    assert.equal(roundHalfUp(basis.vo2.jurov.relative, 1), values.jurov, `${basisName} Jurov`);
    assert.equal(basis.vo2.jurov.variant, 'male');
  }
  near(result.deviation.watts, 346.7 - mapNominal(360, 20, 60, 34.1));
  assert.equal(result.completedStages, 15);
  near(result.testDuration, 15 * 60 + 34.1);
  assert.equal(result.rampRate, 20);
});

test('Jurov: alle drei Varianten', () => {
  near(vo2Jurov(350, 70, 'male').relative, 0.10 * 350 - 0.60 * 70 + 64.21);
  near(vo2Jurov(350, 70, 'female').relative, 0.13 * 350 - 0.83 * 70 + 64.02);
  near(vo2Jurov(350, 70, 'unspecified').relative, 0.12 * 350 - 0.65 * 70 + 59.78);
  assert.equal(vo2Jurov(350, 70, 'unknown').variant, 'unspecified');
  near(vo2Jurov(350, 70, 'male').absolute, vo2Jurov(350, 70, 'male').relative * 70 / 1000);
});

test('ACSM und FRIEND: Formeln und absolute Werte', () => {
  near(vo2Acsm(300, 75).relative, 10.8 * 300 / 75 + 7);
  near(vo2Friend(300, 75).relative, 1.74 * (300 * 6.12 / 75) + 3.5);
  near(vo2Friend(300, 75).absolute, vo2Friend(300, 75).relative * 75 / 1000);
});

test('ohne Koerpergewicht keine gewichtsabhaengigen Werte', () => {
  assert.equal(vo2HawleyNoakes(300, null).relative, null);
  assert.ok(vo2HawleyNoakes(300, null).absolute > 0, 'H&N absolut braucht kein Gewicht');
  assert.deepEqual(vo2Acsm(300, 0), { absolute: null, relative: null });
  assert.equal(vo2Friend(300, undefined).relative, null);
  assert.equal(vo2Jurov(300, null, 'male').relative, null);
  assert.equal(perKg(300, null), null);
});

test('kaufmaennisch runden: Grenzfaelle', () => {
  assert.equal(roundHalfUp(262.5), 263);
  assert.equal(roundHalfUp(263.5), 264);
  assert.equal(roundHalfUp(0.5), 1);
  assert.equal(roundHalfUp(-2.5), -3);
  assert.equal(roundHalfUp(1.005, 2), 1.01);
  assert.equal(roundHalfUp(2.675, 2), 2.68);
  assert.equal(roundHalfUp(66.05, 1), 66.1);
  assert.equal(roundHalfUp(66.049999, 1), 66);
  assert.equal(roundHalfUp(1e-7, 2), 0);
  assert.ok(Number.isNaN(roundHalfUp(Number.NaN)));
});

test('Modellstreuung ist min/max, kein Mittelwert', () => {
  assert.deepEqual(modelSpread([60, 66.3, null, 59.1]), { min: 59.1, max: 66.3, spread: 66.3 - 59.1 });
  assert.equal(modelSpread([null, undefined]), null);
});

test('FTP-Sensitivitaet nutzt die dokumentierten Faktoren', () => {
  assert.deepEqual(FTP_SENSITIVITY_FACTORS, [0.70, 0.72, 0.75, 0.78, 0.80]);
  const result = evaluateParticipant(
    { startPower: 60, increment: 20, stageSeconds: 60, lastStagePower: 360, lastStageSeconds: 30, bodyWeight: 67, sex: 'male' },
    null, { ftpFactor: 0.75, ftp20Factor: 0.95 });
  assert.deepEqual(result.nominal.sensitivity.map((entry) => entry.ftp), FTP_SENSITIVITY_FACTORS.map((factor) => 350 * factor));
  assert.equal(result.measured, null, 'ohne FIT keine gemessene Basis');
});
