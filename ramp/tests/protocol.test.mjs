import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mapNominal } from '../models.js';
import { CUSTOM_PRESET, PRESETS, completedStages, presetFor, rampRate, testDuration, validateProtocol } from '../protocol.js';
import { evaluateParticipant } from '../result.js';

const base = { startPower: 60, increment: 20, stageSeconds: 60 };
const keys = (errors) => errors.map((error) => error.key);

test('Presets: 60/20/1 zuerst, 50/15/1 an zweiter Stelle', () => {
  assert.deepEqual(PRESETS.map((preset) => preset.id), ['60/20/1', '50/15/1', '100/20/1', '60/15/1', '100/25/1']);
  assert.equal(presetFor({ startPower: 50, increment: 15, stageSeconds: 60 }), '50/15/1');
  assert.equal(presetFor({ startPower: 50, increment: 15, stageSeconds: 30 }), CUSTOM_PRESET);
});

test('letzte Stufe vollstaendig absolviert: MAP = P_last, N + 1', () => {
  const inputs = { ...base, lastStagePower: 300, lastStageSeconds: 60 };
  assert.deepEqual(validateProtocol(inputs), []);
  assert.equal(mapNominal(300, 20, 60, 60), 300);
  assert.equal(completedStages(inputs), 13);
  assert.equal(testDuration(inputs), 13 * 60);
});

test('letzte Stufe gerade begonnen: zaehlt nicht', () => {
  const inputs = { ...base, lastStagePower: 300, lastStageSeconds: 0 };
  assert.deepEqual(validateProtocol(inputs), []);
  assert.equal(mapNominal(300, 20, 60, 0), 280);
  assert.equal(completedStages(inputs), 12);
});

test('erste Stufe nicht vollstaendig: keine Auswertung', () => {
  assert.deepEqual(keys(validateProtocol({ ...base, lastStagePower: 60, lastStageSeconds: 45 })), ['err.noCompleteStage']);
  assert.deepEqual(validateProtocol({ ...base, lastStagePower: 60, lastStageSeconds: 60 }), []);
});

test('Stufendauer ungleich 60 s', () => {
  const inputs = { startPower: 100, increment: 25, stageSeconds: 120, lastStagePower: 300, lastStageSeconds: 90 };
  assert.deepEqual(validateProtocol(inputs), []);
  assert.equal(mapNominal(300, 25, 120, 90), 293.75);
  assert.equal(testDuration(inputs), 8 * 120 + 90);
  assert.equal(rampRate(inputs), 12.5);
  const result = evaluateParticipant({ ...inputs, bodyWeight: 70 }, { window: { start: 0, end: 1 }, hasPower: true, p60: { value: 310 } },
    { ftpFactor: 0.75, ftp20Factor: 0.95 });
  assert.ok(result.warnings.some((warning) => warning.key === 'warn.stageNot60'));
});

test('Sollleistung ausserhalb des Stufenrasters', () => {
  const errors = validateProtocol({ ...base, lastStagePower: 350, lastStageSeconds: 30 });
  assert.deepEqual(keys(errors), ['err.offGrid']);
  assert.deepEqual(errors[0].params, { lower: 340, upper: 360 });
  assert.deepEqual(validateProtocol({ ...base, lastStagePower: 360.3, lastStageSeconds: 30 }), [], 'Toleranz 0,5 W');
});

test('ungueltige Eingaben', () => {
  assert.deepEqual(keys(validateProtocol({ ...base, lastStagePower: 40, lastStageSeconds: 30 })), ['err.lastBelowStart']);
  assert.deepEqual(keys(validateProtocol({ ...base, lastStagePower: 360, lastStageSeconds: 61 })), ['err.lastSecondsRange']);
  assert.deepEqual(keys(validateProtocol({ ...base, increment: 0, lastStagePower: 360, lastStageSeconds: 30 })), ['err.positive']);
  assert.deepEqual(keys(validateProtocol({ ...base, lastStagePower: null, lastStageSeconds: 30 })), ['err.missing']);
  assert.deepEqual(keys(validateProtocol({ ...base, lastStagePower: Number.NaN, lastStageSeconds: 30 })), ['err.notNumber']);
  assert.deepEqual(keys(validateProtocol({ ...base, lastStagePower: Infinity, lastStageSeconds: 30 })), ['err.notNumber']);
});

test('fehlendes oder ungueltiges Koerpergewicht', () => {
  const inputs = { ...base, lastStagePower: 360, lastStageSeconds: 30, sex: 'male' };
  const missing = evaluateParticipant({ ...inputs, bodyWeight: null }, null, { ftpFactor: 0.75, ftp20Factor: 0.95 });
  assert.deepEqual(missing.errors, []);
  assert.ok(missing.warnings.some((warning) => warning.key === 'warn.noWeight'));
  assert.equal(missing.map, 350);
  assert.equal(missing.nominal.perKg, null);
  assert.equal(missing.nominal.vo2.acsm.relative, null);
  assert.ok(missing.nominal.vo2.hawleyNoakes.absolute > 0);

  const invalid = evaluateParticipant({ ...inputs, bodyWeight: -5 }, null, { ftpFactor: 0.75, ftp20Factor: 0.95 });
  assert.deepEqual(keys(invalid.errors), ['err.weight']);
  assert.equal(invalid.map, 350, 'Protokoll bleibt auswertbar');
  assert.equal(invalid.nominal.ftpPerKg, null);
});

test('ungueltige Faktoren fallen auf die Standardwerte zurueck', () => {
  const result = evaluateParticipant({ ...base, lastStagePower: 360, lastStageSeconds: 30, bodyWeight: 67 }, null, { ftpFactor: 0, ftp20Factor: Number.NaN });
  assert.equal(result.nominal.ftp, 350 * 0.75);
  assert.equal(result.nominal.ftp20, (350 * 0.75) / 0.95);
});
