/*
 * FITcomparer
 * Copyright (c) 2026 Tobias Scheipel
 * SPDX-License-Identifier: MIT
 * See the LICENSE file in the project root for the full license text.
 */

// Trainingszonen aus Stufentest-Werten. Rein und ohne Abhaengigkeiten ausser der Rundung.
//
// Alle Modelle sind feste Prozentsaetze einer Bezugsgroesse (FTP, max. HF, HF-Reserve, Schwellen-HF).
// Sie sind Orientierung, keine individuell gemessenen Schwellen: Laut Meixner et al. (2025) streuen
// solche Grenzen zwischen Personen stark (https://pubmed.ncbi.nlm.nih.gov/40225831/).
//
// Zonen werden ueber ihre Untergrenzen definiert (ganze Prozent wie in den Original-Tabellen,
// z. B. Coggan Z2 = 56-75 %). Jede Zone reicht bis eine Einheit unter die naechste Untergrenze, so dass
// die Watt- bzw. bpm-Bereiche lueckenlos sind, wie Garmin sie erwartet. Zone 1 beginnt bei 0 W bzw.
// bei 50 % der max. HF (Garmins Standard fuer Zone 1).

import { roundHalfUp } from './models.js?v=20';

export const ZONES_VERSION = '1.0.0';

/** Coggan, Power Training Levels: Untergrenzen in Anteilen der FTP. Level 7 ist nach oben offen. */
export const COGGAN_LEVELS = [
  { id: 'activeRecovery', lower: 0 },
  { id: 'endurance', lower: 0.56 },
  { id: 'tempo', lower: 0.76 },
  { id: 'threshold', lower: 0.91 },
  { id: 'vo2max', lower: 1.06 },
  { id: 'anaerobic', lower: 1.21 },
  { id: 'neuromuscular', lower: 1.51 },
];

/** 5 HF-Zonen in Anteilen der max. HF bzw. der HF-Reserve (Garmin-Standard 50/60/70/80/90 %). */
export const FIVE_ZONE_LOWER = [0.5, 0.6, 0.7, 0.8, 0.9];

/** Friel, Rad-Zonen in Anteilen der Schwellen-HF (LTHR); Z1 hat bei Friel keine Untergrenze. */
export const FRIEL_ZONES = [
  { id: '1', lower: null },
  { id: '2', lower: 0.81 },
  { id: '3', lower: 0.90 },
  { id: '4', lower: 0.94 },
  { id: '5a', lower: 1.00 },
  { id: '5b', lower: 1.03 },
  { id: '5c', lower: 1.07 },
];

/** Untergrenze von Zone 1, wenn das Modell selbst keine hat: 50 % der max. HF. */
export const ZONE1_FLOOR_SHARE_OF_MAX = 0.5;

export const HEART_RATE_BASES = ['max', 'reserve', 'threshold'];

const valid = (value, low = 0, high = Infinity) => typeof value === 'number' && Number.isFinite(value) && value > low && value <= high;

// Aus aufsteigenden Untergrenzen lueckenlose Bereiche [from, to]; die letzte Zone endet bei top (oder offen).
function fromLowerBounds(ids, lowers, top = null) {
  return ids.map((id, index) => {
    const from = lowers[index];
    const next = lowers[index + 1];
    const to = next !== undefined ? next - 1 : top;
    return { id, from, to: to !== null && from !== null && to < from ? from : to };
  });
}

/** Leistungszonen nach Coggan aus der FTP (W). null ohne gueltige FTP. */
export function powerZones(ftp) {
  if (!valid(ftp)) {
    return null;
  }
  return fromLowerBounds(
    COGGAN_LEVELS.map((level) => level.id),
    COGGAN_LEVELS.map((level, index) => (index === 0 ? 0 : roundHalfUp(ftp * level.lower))),
  );
}

/** 5 Zonen in % der max. HF (bpm). */
export function heartRateZonesByMax(maxHeartRate) {
  if (!valid(maxHeartRate, 0, 260)) {
    return null;
  }
  return fromLowerBounds(['1', '2', '3', '4', '5'], FIVE_ZONE_LOWER.map((share) => roundHalfUp(maxHeartRate * share)), roundHalfUp(maxHeartRate));
}

/** 5 Zonen in % der HF-Reserve nach Karvonen: Ruhe-HF + Anteil x (max. HF - Ruhe-HF). */
export function heartRateZonesByReserve(maxHeartRate, restingHeartRate) {
  if (!valid(maxHeartRate, 0, 260) || !valid(restingHeartRate, 0, 150) || restingHeartRate >= maxHeartRate) {
    return null;
  }
  const reserve = maxHeartRate - restingHeartRate;
  return fromLowerBounds(['1', '2', '3', '4', '5'],
    FIVE_ZONE_LOWER.map((share) => roundHalfUp(restingHeartRate + reserve * share)), roundHalfUp(maxHeartRate));
}

/**
 * 7 Zonen nach Friel in % der Schwellen-HF. Zone 1 beginnt bei 50 % der max. HF, wenn diese bekannt ist;
 * Zone 5c endet bei der max. HF (sonst offen).
 */
export function heartRateZonesByThreshold(thresholdHeartRate, maxHeartRate = null) {
  if (!valid(thresholdHeartRate, 0, 260)) {
    return null;
  }
  const hasMax = valid(maxHeartRate, 0, 260);
  const lowers = FRIEL_ZONES.map((zone) => (zone.lower === null
    ? (hasMax ? roundHalfUp(maxHeartRate * ZONE1_FLOOR_SHARE_OF_MAX) : null)
    : roundHalfUp(thresholdHeartRate * zone.lower)));
  return fromLowerBounds(FRIEL_ZONES.map((zone) => zone.id), lowers, hasMax ? roundHalfUp(maxHeartRate) : null);
}

/** Friels 7 Zonen auf Garmins 5: Z1-Z4 bleiben, Z5a-c werden eine Zone 5. */
export function frielToGarmin(zones) {
  if (!zones) {
    return null;
  }
  const top = zones[zones.length - 1].to;
  return [...zones.slice(0, 4), { id: '5', from: zones[4].from, to: top }];
}

/**
 * HF-Zonen fuer Garmin (immer 5) nach der gewaehlten Basis. Fehlt die Bezugsgroesse der Basis, ist das
 * Ergebnis null und die Oberflaeche faellt auf % max. HF zurueck.
 */
export function garminHeartRateZones({ basis = 'max', maxHeartRate, restingHeartRate, thresholdHeartRate }) {
  if (basis === 'reserve') {
    return heartRateZonesByReserve(maxHeartRate, restingHeartRate);
  }
  if (basis === 'threshold') {
    return frielToGarmin(heartRateZonesByThreshold(thresholdHeartRate, maxHeartRate));
  }
  return heartRateZonesByMax(maxHeartRate);
}

/** Welche HF-Basen mit den vorhandenen Werten moeglich sind. */
export function availableHeartRateBases({ maxHeartRate, restingHeartRate, thresholdHeartRate }) {
  return HEART_RATE_BASES.filter((basis) => garminHeartRateZones({ basis, maxHeartRate, restingHeartRate, thresholdHeartRate }) !== null);
}

/** Plausibilitaet der HF-Eingaben; liefert Hinweise als { key, params }. */
export function checkHeartRateInputs({ maxHeartRate, restingHeartRate, thresholdHeartRate }) {
  const notes = [];
  if (maxHeartRate !== null && maxHeartRate !== undefined && !valid(maxHeartRate, 100, 240)) {
    notes.push({ key: 'zones.err.maxHeartRate' });
  }
  if (restingHeartRate !== null && restingHeartRate !== undefined
    && (!valid(restingHeartRate, 25, 120) || (valid(maxHeartRate) && restingHeartRate >= maxHeartRate))) {
    notes.push({ key: 'zones.err.restingHeartRate' });
  }
  if (thresholdHeartRate !== null && thresholdHeartRate !== undefined) {
    if (!valid(thresholdHeartRate, 80, 230)) {
      notes.push({ key: 'zones.err.thresholdHeartRate' });
    } else if (valid(maxHeartRate) && thresholdHeartRate >= maxHeartRate) {
      notes.push({ key: 'zones.warn.thresholdAboveMax' });
    }
  }
  return notes;
}
