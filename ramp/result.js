/*
 * FITcomparer
 * Copyright (c) 2026 Tobias Scheipel
 * SPDX-License-Identifier: MIT
 * See the LICENSE file in the project root for the full license text.
 */

// Ergebnismodell je Teilnehmer: Messwerte aus dem Testfenster, nominelle und gemessene
// Leistungsbasis mit allen Modellen, und der Export. Rein, ohne Oberflaeche.

import { DROPOUT_BRIDGE_SECONDS, bestRollingMean, filterHeartRate, findDropouts, maxOver } from './power-analysis.js?v=20';
import {
  DEFAULT_FTP20_FACTOR,
  DEFAULT_FTP_FACTOR,
  FTP_SENSITIVITY_FACTORS,
  MODEL_VERSION,
  VO2_MODELS,
  ftp20Target,
  ftpFrom,
  mapNominal,
  modelSpread,
  perKg,
} from './models.js?v=20';
import { completedStages, rampRate, testDuration, validateProtocol, validateWeight } from './protocol.js?v=20';

/** Die Herzfrequenz laeuft der Leistung nach; ihre Spitze liegt oft kurz nach dem Abbruch. */
export const HEART_RATE_AFTER_SECONDS = 60;

/**
 * Messwerte im Testfenster [testStart, testEnd] (s relativ zum Dateibeginn). Ohne gueltiges
 * Fenster wird ueber die ganze Datei gerechnet und das im Ergebnis vermerkt (window: null).
 */
export function measureActivity(activity, { testStart, testEnd } = {}) {
  const records = activity.records;
  const pauses = activity.pauses ?? [];
  const hasWindow = Number.isFinite(testStart) && Number.isFinite(testEnd) && testEnd > testStart;
  const from = hasWindow ? testStart : -Infinity;
  const to = hasWindow ? testEnd : Infinity;
  const options = { from, to, pauses };
  const has = (key) => records.some((record) => Number.isFinite(record[key]));
  // Das Geraet tastet intern feiner ab als es aufzeichnet; sein Lap-Maximum liegt deshalb oft ueber
  // dem hoechsten Sekundenwert. Es wird nur zur Information mitgefuehrt.
  const deviceMax = (activity.laps ?? [])
    .filter((lap) => Number.isFinite(lap.maxPower) && lap.end > from && lap.start < to)
    .reduce((best, lap) => Math.max(best ?? -Infinity, lap.maxPower), null);
  // HFmax nur aus plausiblen Werten; die Diagramme zeigen weiter die Rohwerte.
  const heartRateTo = hasWindow ? to + HEART_RATE_AFTER_SECONDS : to;
  const heartRate = filterHeartRate(records);
  const heartRateRejected = heartRate.samples
    .filter((sample, index) => sample.t >= from && sample.t <= heartRateTo && sample.heartRate === null && Number.isFinite(records[index].heartRate))
    .length;
  return {
    window: hasWindow ? { start: testStart, end: testEnd } : null,
    duration: hasWindow ? testEnd - testStart : null,
    hasPower: has('power'),
    hasHeartRate: has('heartRate'),
    hasCadence: has('cadence'),
    p60: bestRollingMean(records, 60, options),
    p300: bestRollingMean(records, 300, options),
    maxPower: maxOver(records, 'power', from, to),
    deviceMaxPower: deviceMax,
    maxHeartRate: maxOver(heartRate.samples, 'heartRate', from, heartRateTo),
    heartRateRejected,
    maxCadence: maxOver(records, 'cadence', from, to),
    powerDropouts: has('power') ? summarizeDropouts(findDropouts(records, 'power', { from, to })) : null,
    heartRateDropouts: has('heartRate') ? summarizeDropouts(findDropouts(records, 'heartRate', { from, to })) : null,
  };
}

/** Anzahl, Gesamtdauer und laengster Aussetzer (s); null ohne Aussetzer. */
function summarizeDropouts(dropouts) {
  if (!dropouts.length) {
    return null;
  }
  const known = dropouts.map((dropout) => dropout.seconds).filter(Number.isFinite);
  return {
    count: dropouts.length,
    totalSeconds: known.reduce((sum, seconds) => sum + seconds, 0),
    longestSeconds: known.length ? Math.max(...known) : null,
    bridged: known.filter((seconds) => seconds <= DROPOUT_BRIDGE_SECONDS).length,
  };
}

/** Alle abgeleiteten Werte fuer eine Leistungsbasis (MAP oder P60). */
export function evaluateBasis(power, { bodyWeight = null, sex = 'unspecified', ftpFactor = DEFAULT_FTP_FACTOR, ftp20Factor = DEFAULT_FTP20_FACTOR } = {}) {
  const ftp = ftpFrom(power, ftpFactor);
  const vo2 = {};
  for (const model of VO2_MODELS) {
    vo2[model.id] = model.compute(power, bodyWeight, sex);
  }
  return {
    power,
    perKg: perKg(power, bodyWeight),
    ftp,
    ftpPerKg: perKg(ftp, bodyWeight),
    ftp20: ftp20Target(ftp, ftp20Factor),
    vo2,
    vo2Spread: modelSpread(Object.values(vo2).map((entry) => entry.relative)),
    sensitivity: FTP_SENSITIVITY_FACTORS.map((factor) => {
      const value = ftpFrom(power, factor);
      return { factor, ftp: value, ftpPerKg: perKg(value, bodyWeight) };
    }),
  };
}

/** Prueft die globalen Faktoren; ungueltige werden durch die Standardwerte ersetzt und gemeldet. */
export function normalizeFactors({ ftpFactor, ftp20Factor } = {}) {
  const errors = [];
  const valid = (value, low, high) => typeof value === 'number' && Number.isFinite(value) && value > low && value <= high;
  if (!valid(ftpFactor, 0, 1.5)) {
    errors.push('ftpFactor');
  }
  if (!valid(ftp20Factor, 0, 1.5)) {
    errors.push('ftp20Factor');
  }
  return {
    ftpFactor: errors.includes('ftpFactor') ? DEFAULT_FTP_FACTOR : ftpFactor,
    ftp20Factor: errors.includes('ftp20Factor') ? DEFAULT_FTP20_FACTOR : ftp20Factor,
    errors,
  };
}

/**
 * Wertet einen Teilnehmer aus. inputs: { startPower, increment, stageSeconds, lastStagePower,
 * lastStageSeconds, bodyWeight, sex }, measured: Ergebnis von measureActivity oder null.
 * Fehler im Protokoll verhindern nur die nominelle Basis; die gemessene bleibt moeglich.
 */
export function evaluateParticipant(inputs, measured, factors) {
  const { ftpFactor, ftp20Factor } = normalizeFactors(factors);
  const errors = validateProtocol(inputs);
  const warnings = [];
  const weight = validateWeight(inputs.bodyWeight);
  if (weight.error) {
    errors.push(weight.error);
  } else if (weight.missing) {
    warnings.push({ key: 'warn.noWeight' });
  }
  const bodyWeight = weight.missing ? null : inputs.bodyWeight;
  const options = { bodyWeight, sex: inputs.sex, ftpFactor, ftp20Factor };
  const protocolOk = !errors.some((error) => error.key !== 'err.weight');

  const map = protocolOk ? mapNominal(inputs.lastStagePower, inputs.increment, inputs.stageSeconds, inputs.lastStageSeconds) : null;
  const p60 = measured?.p60?.value ?? null;
  if (protocolOk && inputs.stageSeconds !== 60 && p60 !== null) {
    warnings.push({ key: 'warn.stageNot60', params: { seconds: inputs.stageSeconds } });
  }
  if (measured && !measured.window) {
    warnings.push({ key: 'warn.noTestWindow' });
  }
  if (measured && measured.hasPower && p60 === null) {
    warnings.push({ key: 'warn.noP60' });
  }
  const dropoutParams = (summary) => ({
    count: summary.count,
    total: Math.round(summary.totalSeconds),
    longest: Math.round(summary.longestSeconds ?? 0),
    bridgeSeconds: DROPOUT_BRIDGE_SECONDS,
  });
  if (measured?.powerDropouts) {
    const summary = measured.powerDropouts;
    // Alle kurz und ueberbrueckt: nur zur Information. Laengere druecken P60/P300 moeglicherweise.
    const allBridged = summary.bridged === summary.count;
    warnings.push({
      key: allBridged ? 'warn.powerDropoutsBridged' : 'warn.powerDropouts',
      params: dropoutParams(summary),
      ...(allBridged ? { level: 'info' } : {}),
    });
  }
  if (measured?.heartRateDropouts) {
    warnings.push({ key: 'info.heartRateDropouts', params: dropoutParams(measured.heartRateDropouts), level: 'info' });
  }
  if (measured?.heartRateRejected) {
    warnings.push({ key: 'info.heartRateRejected', params: { count: measured.heartRateRejected }, level: 'info' });
  }

  return {
    errors,
    warnings,
    bodyWeight,
    map,
    p60,
    p300: measured?.p300?.value ?? null,
    deviation: map !== null && p60 !== null ? { watts: p60 - map, percent: 100 * (p60 / map - 1) } : null,
    completedStages: protocolOk ? completedStages(inputs) : null,
    testDuration: protocolOk ? testDuration(inputs) : null,
    rampRate: protocolOk ? rampRate(inputs) : null,
    nominal: map !== null ? evaluateBasis(map, options) : null,
    measured: p60 !== null ? evaluateBasis(p60, options) : null,
  };
}

/**
 * Exportobjekt (JSON) mit allem, was eine Auswertung reproduzierbar macht: Eingaben je Feld mit
 * Herkunft, Faktoren, Modellversion und Formeln, unrunde Ergebnisse.
 */
export function buildExport({ participants, factors, basis, appVersion, exportedAt = new Date() }) {
  return {
    tool: 'FITcomparer ramp test',
    appVersion,
    modelVersion: MODEL_VERSION,
    exportedAt: exportedAt.toISOString(),
    settings: { ftpFactor: factors.ftpFactor, ftp20Factor: factors.ftp20Factor, basis },
    models: VO2_MODELS.map(({ id, formula, source, year }) => ({ id, formula, source, year })),
    notes: [
      'FTP and VO2max are estimates. The VO2max spread is a model spread, not a confidence interval.',
      'MAP_nominal = P_last - P_increment * (1 - T_last / T_stage); P60 = best time-weighted 60 s mean power within the test window.',
    ],
    participants: participants.map((participant) => ({
      name: participant.name,
      file: participant.file,
      inputs: participant.inputs,
      inputSources: participant.inputSources,
      detection: participant.detection,
      measured: participant.measured,
      result: participant.result,
      zones: participant.zones ?? null,
      hrv: participant.hrv ?? null,
    })),
  };
}
