/*
 * FITcomparer
 * Copyright (c) 2026 Tobias Scheipel
 * SPDX-License-Identifier: MIT
 * See the LICENSE file in the project root for the full license text.
 */

// Stufenprotokoll: Presets, Validierung (Spezifikation Abschnitt 9) und die abgeleiteten
// Kennzahlen aus Abschnitt 3.3. Rein und ohne Abhaengigkeiten.

/** Schreibweise Start/Steigerung/Stufendauer: Watt / Watt / Minuten. */
export const PRESETS = [
  { id: '60/20/1', startPower: 60, increment: 20, stageSeconds: 60 },
  { id: '50/15/1', startPower: 50, increment: 15, stageSeconds: 60 },
  { id: '100/20/1', startPower: 100, increment: 20, stageSeconds: 60 },
  { id: '60/15/1', startPower: 60, increment: 15, stageSeconds: 60 },
  { id: '100/25/1', startPower: 100, increment: 25, stageSeconds: 60 },
];

export const CUSTOM_PRESET = 'custom';

/** Sollleistung darf hoechstens so weit neben dem Stufenraster liegen (W). */
export const GRID_TOLERANCE_WATTS = 0.5;

export function presetFor({ startPower, increment, stageSeconds }) {
  const preset = PRESETS.find((entry) => entry.startPower === startPower
    && entry.increment === increment && entry.stageSeconds === stageSeconds);
  return preset ? preset.id : CUSTOM_PRESET;
}

export function findPreset(id) {
  return PRESETS.find((entry) => entry.id === id) ?? null;
}

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * Prueft die Protokolleingaben. Liefert Fehler als { key, params } (Texte macht die Oberflaeche).
 * Ohne Fehler ist die nominelle MAP-Auswertung moeglich.
 */
export function validateProtocol({ startPower, increment, stageSeconds, lastStagePower, lastStageSeconds }) {
  const errors = [];
  const fields = { startPower, increment, stageSeconds, lastStagePower, lastStageSeconds };
  for (const [field, value] of Object.entries(fields)) {
    if (value === null || value === undefined || value === '') {
      errors.push({ key: 'err.missing', params: { field } });
    } else if (!isNumber(value)) {
      errors.push({ key: 'err.notNumber', params: { field } });
    }
  }
  if (errors.length) {
    return errors;
  }

  if (startPower <= 0) {
    errors.push({ key: 'err.positive', params: { field: 'startPower' } });
  }
  if (increment <= 0) {
    errors.push({ key: 'err.positive', params: { field: 'increment' } });
  }
  if (stageSeconds <= 0) {
    errors.push({ key: 'err.positive', params: { field: 'stageSeconds' } });
  }
  if (errors.length) {
    return errors;
  }

  if (lastStagePower < startPower) {
    errors.push({ key: 'err.lastBelowStart', params: {} });
  } else {
    const steps = (lastStagePower - startPower) / increment;
    const offset = Math.abs(steps - Math.round(steps)) * increment;
    if (offset > GRID_TOLERANCE_WATTS) {
      const lower = startPower + Math.floor(steps) * increment;
      errors.push({ key: 'err.offGrid', params: { lower, upper: lower + increment } });
    }
  }
  if (lastStageSeconds < 0 || lastStageSeconds > stageSeconds) {
    errors.push({ key: 'err.lastSecondsRange', params: { max: stageSeconds } });
  }
  if (!errors.length && completedStages({ startPower, increment, stageSeconds, lastStagePower, lastStageSeconds }) < 1) {
    errors.push({ key: 'err.noCompleteStage', params: {} });
  }
  return errors;
}

/**
 * Prueft das Koerpergewicht. Ein fehlendes Gewicht ist kein Fehler, nur fallen alle
 * gewichtsabhaengigen Werte weg; ein unsinniges Gewicht ist ein Fehler.
 */
export function validateWeight(bodyWeight) {
  if (bodyWeight === null || bodyWeight === undefined || bodyWeight === '') {
    return { error: null, missing: true };
  }
  if (!isNumber(bodyWeight) || bodyWeight <= 0) {
    return { error: { key: 'err.weight', params: {} }, missing: true };
  }
  return { error: null, missing: false };
}

/**
 * Anzahl vollstaendiger Stufen (Spez. 3.3):
 *   N = round((P_last - P_start) / P_increment), +1 wenn T_last == T_stage
 */
export function completedStages({ startPower, increment, stageSeconds, lastStagePower, lastStageSeconds }) {
  let count = Math.round((lastStagePower - startPower) / increment);
  if (lastStageSeconds === stageSeconds) {
    count += 1;
  }
  return count;
}

/**
 * Dauer des eigentlichen Stufentests ohne Auf- und Abwaermen (s):
 *   T_test = ((P_last - P_start) / P_increment) * T_stage + T_last
 */
export function testDuration({ startPower, increment, stageSeconds, lastStagePower, lastStageSeconds }) {
  return ((lastStagePower - startPower) / increment) * stageSeconds + lastStageSeconds;
}

/** Rampensteigung in W/min: P_increment * 60 / T_stage. */
export function rampRate({ increment, stageSeconds }) {
  return (increment * 60) / stageSeconds;
}
