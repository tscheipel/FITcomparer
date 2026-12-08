/*
 * FITcomparer
 * Copyright (c) 2026 Tobias Scheipel
 * SPDX-License-Identifier: MIT
 * See the LICENSE file in the project root for the full license text.
 */

// Physiologische Schaetzmodelle fuer den Stufentest. Alle Funktionen sind rein: gleiche Eingabe,
// gleiches Ergebnis, kein Zustand, keine Rundung. Gerundet wird nur in der Anzeige (roundHalfUp).
// Formeln und Testfaelle stammen aus der Spezifikation "Cycling Ramp Test Analyzer" (Abschnitte 3-6).
//
// Leistungsbasis: Standard fuer alle VO2max-Modelle ist die nominelle MAP. Mit P60 gerechnete Werte
// sind eine Sensitivitaetsanalyse, weil die beste 60-s-Leistung nicht zwingend der
// Leistungsdefinition der jeweiligen Originalstudie entspricht.

/** Version der Modelle; steht in jedem Export, damit alte Auswertungen nachvollziehbar bleiben. */
export const MODEL_VERSION = '1.0.0';

export const DEFAULT_FTP_FACTOR = 0.75;
export const DEFAULT_FTP20_FACTOR = 0.95;
export const FTP_SENSITIVITY_FACTORS = [0.70, 0.72, 0.75, 0.78, 0.80];

/**
 * Nominale MAP nach ZwiftHacks: letzte volle Stufe plus der zeitliche Anteil der begonnenen Stufe.
 *   MAP = P_last - P_increment * (1 - T_last / T_stage)
 * Einheiten: W, W, s, s -> W. Basis: nur Sollleistungen und Stufenzeiten.
 * T_last == T_stage ergibt P_last, T_last == 0 die letzte volle Stufe.
 * Quelle: ZwiftHacks MAP and FTP Calculator, https://zwifthacks.com/app/map-ftp-calculator/
 */
export function mapNominal(lastStagePower, increment, stageSeconds, lastStageSeconds) {
  return lastStagePower - increment * (1 - lastStageSeconds / stageSeconds);
}

/**
 * FTP-Schaetzung als fester Anteil einer Maximalleistung.
 *   FTP = P * K_FTP  (K_FTP Standard 0,75)
 * Mit P = MAP: urspruengliches ZwiftHacks-Modell. Mit P = P60: TrainerRoad-Ramp-Test
 * (https://support.trainerroad.com/hc/en-us/articles/360006903031-Ramp-Test-FAQs).
 * 0,75 ist eine praktische Heuristik, keine physiologische Konstante.
 */
export function ftpFrom(power, factor = DEFAULT_FTP_FACTOR) {
  return power * factor;
}

/**
 * Zielleistung fuer einen 20-min-FTP-Test: FTP / K_20min (Standard 0,95).
 */
export function ftp20Target(ftp, factor = DEFAULT_FTP20_FACTOR) {
  return ftp / factor;
}

/**
 * Leistung pro kg Koerpergewicht (W/kg). null, wenn kein gueltiges Gewicht vorliegt.
 */
export function perKg(value, bodyWeight) {
  return Number.isFinite(value) && bodyWeight > 0 ? value / bodyWeight : null;
}

/**
 * Hawley & Noakes (1992), Originalmodell des ZwiftHacks-Rechners.
 *   VO2_abs [l/min] = 0,01141 * P + 0,435
 *   VO2_rel [ml/kg/min] = VO2_abs * 1000 / BW
 * Entwickelt an trainierten Radfahrern mit einem anderen Protokoll als 20 W/min.
 * Quelle: Peak power output predicts maximal oxygen uptake and performance time in trained cyclists.
 * https://pubmed.ncbi.nlm.nih.gov/1505544/
 */
export function vo2HawleyNoakes(power, bodyWeight) {
  const absolute = 0.01141 * power + 0.435;
  return { absolute, relative: bodyWeight > 0 ? (absolute * 1000) / bodyWeight : null };
}

/**
 * ACSM Cycle Ergometry Equation.
 *   VO2_rel [ml/kg/min] = 10,8 * P / BW + 7
 * Klassisches Referenzmodell, nicht fuer Wettkampfradfahrer entwickelt; unterschaetzt diese systematisch.
 */
export function vo2Acsm(power, bodyWeight) {
  if (!(bodyWeight > 0)) {
    return { absolute: null, relative: null };
  }
  const relative = (10.8 * power) / bodyWeight + 7;
  return { absolute: (relative * bodyWeight) / 1000, relative };
}

/**
 * FRIEND, Kokkinos et al. (2018), allgemeine Gleichung (nicht die geschlechtsspezifischen Varianten).
 *   VO2_rel [ml/kg/min] = 1,74 * (P * 6,12 / BW) + 3,5
 * Grosse allgemeine Studienpopulation. https://doi.org/10.1177/2047487318772667
 * Eignung fuer Wettkampfradfahrer: https://doi.org/10.3389/fphys.2023.987006
 */
export function vo2Friend(power, bodyWeight) {
  if (!(bodyWeight > 0)) {
    return { absolute: null, relative: null };
  }
  const relative = 1.74 * ((power * 6.12) / bodyWeight) + 3.5;
  return { absolute: (relative * bodyWeight) / 1000, relative };
}

/**
 * Jurov et al. (2023), 580 Wettkampfradfahrer, Protokolle 100 W + 20 W/min bzw. 60 W + 15 W/min.
 *   maennlich:   VO2_rel = 0,10 * P - 0,60 * BW + 64,21
 *   weiblich:    VO2_rel = 0,13 * P - 0,83 * BW + 64,02
 *   unbestimmt:  VO2_rel = 0,12 * P - 0,65 * BW + 59,78
 * Einschraenkungen: Altersverteilung, Population, Uebertragbarkeit auf andere Protokolle.
 * https://doi.org/10.3390/life13010160
 */
export function vo2Jurov(power, bodyWeight, sex = 'unspecified') {
  if (!(bodyWeight > 0)) {
    return { absolute: null, relative: null, variant: jurovVariant(sex) };
  }
  const variant = jurovVariant(sex);
  const [a, b, c] = JUROV_COEFFICIENTS[variant];
  const relative = a * power - b * bodyWeight + c;
  return { absolute: (relative * bodyWeight) / 1000, relative, variant };
}

const JUROV_COEFFICIENTS = {
  male: [0.10, 0.60, 64.21],
  female: [0.13, 0.83, 64.02],
  unspecified: [0.12, 0.65, 59.78],
};

function jurovVariant(sex) {
  return sex === 'male' || sex === 'female' ? sex : 'unspecified';
}

/** Alle VO2max-Modelle mit Metadaten, in der Reihenfolge der Ergebnistabelle. */
export const VO2_MODELS = [
  { id: 'hawleyNoakes', compute: (p, bw) => vo2HawleyNoakes(p, bw), source: 'https://pubmed.ncbi.nlm.nih.gov/1505544/',
    formula: 'VO2_abs = 0.01141 * P + 0.435 [l/min]; VO2_rel = VO2_abs * 1000 / BW', year: 1992 },
  { id: 'acsm', compute: (p, bw) => vo2Acsm(p, bw), source: 'ACSM Guidelines for Exercise Testing and Prescription',
    formula: 'VO2_rel = 10.8 * P / BW + 7', year: null },
  { id: 'friend', compute: (p, bw) => vo2Friend(p, bw), source: 'https://doi.org/10.1177/2047487318772667',
    formula: 'VO2_rel = 1.74 * (P * 6.12 / BW) + 3.5', year: 2018 },
  { id: 'jurov', compute: (p, bw, sex) => vo2Jurov(p, bw, sex), source: 'https://doi.org/10.3390/life13010160',
    formula: 'male: 0.10*P - 0.60*BW + 64.21; female: 0.13*P - 0.83*BW + 64.02; unspecified: 0.12*P - 0.65*BW + 59.78', year: 2023 },
];

/**
 * Spannweite der VO2max-Schaetzungen (ml/kg/min). Das ist eine Modellstreuung und ausdruecklich
 * kein Konfidenzintervall. Ein Mittelwert der Modelle wird bewusst nicht gebildet.
 */
export function modelSpread(values) {
  const finite = values.filter(Number.isFinite);
  if (!finite.length) {
    return null;
  }
  const min = Math.min(...finite);
  const max = Math.max(...finite);
  return { min, max, spread: max - min };
}

/**
 * Kaufmaennisch runden (halbe Stelle weg von null), robust gegen Binaerdarstellung:
 * 262.5 -> 263, 1.005 (2 Stellen) -> 1.01, -2.5 -> -3.
 */
export function roundHalfUp(value, decimals = 0) {
  if (!Number.isFinite(value)) {
    return value;
  }
  const sign = value < 0 ? -1 : 1;
  const text = String(Math.abs(value));
  // Der Exponent-Trick schiebt das Komma im Dezimaltext statt im Binaerwert; Zahlen, die JS
  // selbst schon in Exponentschreibweise ausgibt, werden klassisch gerundet.
  const shifted = text.includes('e')
    ? Math.round(Math.abs(value) * 10 ** decimals)
    : Math.round(Number(`${text}e${decimals}`));
  return sign * (shifted / 10 ** decimals);
}
