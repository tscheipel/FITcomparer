/*
 * FITcomparer
 * Copyright (c) 2026 Tobias Scheipel
 * SPDX-License-Identifier: MIT
 * See the LICENSE file in the project root for the full license text.
 */

// Individuelle Schwellen aus der Herzfrequenzvariabilitaet: DFA-alpha1 (Kurzzeit-Skalenexponent der
// trendbereinigten Fluktuationsanalyse) ueber den Stufentest. Rein und ohne Oberflaeche.
//
// Methode nach Rogers et al.:
//   - RR-Intervalle mit Artefaktkorrektur; Fenster mit mehr als 5 % Artefakten zaehlen nicht.
//   - alpha1 in 2-min-Fenstern, alle 5 s neu, Boxgroessen 4 bis 16 Schlaege.
//   - alpha1 faellt mit steigender Belastung von etwa 1,0 (korreliert) gegen 0,5 (unkorreliert).
//     HRVT1 bei alpha1 = 0,75 entspricht etwa der ersten ventilatorischen Schwelle (VT1),
//     HRVT2 bei alpha1 = 0,5 etwa der zweiten (VT2).
//   - Schwelle per linearer Regression alpha1 ~ HF (bzw. ~ Leistung) ueber den Test.
// Quellen: https://pmc.ncbi.nlm.nih.gov/articles/PMC7845545 (VT1), https://pmc.ncbi.nlm.nih.gov/articles/PMC8167649
// (VT2), Radrampe https://pmc.ncbi.nlm.nih.gov/articles/PMC9894976, Rampensteigung
// https://pmc.ncbi.nlm.nih.gov/articles/PMC10406567.
//
// Grenzen: braucht RR-Daten eines Brustgurts (optische Sensoren reichen nicht), ist empfindlich fuer
// Artefakte und ein Schaetzverfahren, keine Gasanalyse.

export const HRV_VERSION = '1.0.0';
export const ALPHA1_VT1 = 0.75;
export const ALPHA1_VT2 = 0.5;
export const WINDOW_SECONDS = 120;
export const STEP_SECONDS = 5;
export const MIN_BOX = 4;
export const MAX_BOX = 16;
/** Fenster mit hoeherem Artefaktanteil werden verworfen. */
export const MAX_ARTIFACT_SHARE = 0.05;
/** Physiologisch moegliche RR-Intervalle (s): 30 bis 200 bpm. */
export const RR_MIN = 0.3;
export const RR_MAX = 2.0;
/** Abweichung vom lokalen Median, ab der ein Intervall als Artefakt gilt. */
export const ARTIFACT_DEVIATION = 0.2;
const LOCAL_MEDIAN_HALF_WIDTH = 5;
/** In die Regression gehen alpha1-Werte aus diesem Bereich ein (darueber/darunter: Sattigung, Rauschen). */
export const FIT_RANGE = [0.25, 1.25];
const MIN_FIT_POINTS = 12;

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * Artefaktkorrektur: Intervalle ausserhalb RR_MIN..RR_MAX oder mehr als 20 % neben dem Median der
 * 5 Schlaege davor und danach gelten als Artefakt und werden linear aus den Nachbarn ersetzt.
 * Liefert [{ t, rr, artifact }] in gleicher Laenge.
 */
export function correctArtifacts(beats) {
  const raw = beats.map((beat) => beat.rr);
  const isArtifact = raw.map((rr, index) => {
    if (!(rr >= RR_MIN && rr <= RR_MAX)) {
      return true;
    }
    const neighbours = [];
    for (let offset = -LOCAL_MEDIAN_HALF_WIDTH; offset <= LOCAL_MEDIAN_HALF_WIDTH; offset++) {
      const value = raw[index + offset];
      if (offset !== 0 && value >= RR_MIN && value <= RR_MAX) {
        neighbours.push(value);
      }
    }
    return neighbours.length >= 3 && Math.abs(rr - median(neighbours)) > ARTIFACT_DEVIATION * median(neighbours);
  });

  return beats.map((beat, index) => {
    if (!isArtifact[index]) {
      return { t: beat.t, rr: beat.rr, artifact: false };
    }
    let before = index - 1;
    while (before >= 0 && isArtifact[before]) {
      before--;
    }
    let after = index + 1;
    while (after < beats.length && isArtifact[after]) {
      after++;
    }
    const left = before >= 0 ? raw[before] : null;
    const right = after < beats.length ? raw[after] : null;
    let rr = left ?? right;
    if (left !== null && right !== null) {
      rr = left + ((right - left) * (index - before)) / (after - before);
    }
    return { t: beat.t, rr: rr ?? beat.rr, artifact: true };
  });
}

/**
 * DFA-alpha1 einer RR-Folge (s): integrierte, mittelwertfreie Reihe, nicht ueberlappende Boxen der
 * Groesse n = 4..16, je Box lineare Trendbereinigung, F(n) = Wurzel aus dem mittleren Restquadrat;
 * alpha1 = Steigung von log F(n) ueber log n. null, wenn die Folge zu kurz ist.
 */
export function dfaAlpha1(intervals, { minBox = MIN_BOX, maxBox = MAX_BOX } = {}) {
  const count = intervals.length;
  if (count < maxBox * 4) {
    return null;
  }
  const mean = intervals.reduce((sum, value) => sum + value, 0) / count;
  const profile = new Float64Array(count);
  let running = 0;
  for (let index = 0; index < count; index++) {
    running += intervals[index] - mean;
    profile[index] = running;
  }

  const logN = [];
  const logF = [];
  for (let size = minBox; size <= maxBox; size++) {
    const boxes = Math.floor(count / size);
    let squared = 0;
    // x = 0..size-1: Summen fuer die Regressionsgerade je Box vorab.
    const sx = (size * (size - 1)) / 2;
    const sxx = ((size - 1) * size * (2 * size - 1)) / 6;
    const denominator = size * sxx - sx * sx;
    for (let box = 0; box < boxes; box++) {
      const offset = box * size;
      let sy = 0;
      let sxy = 0;
      for (let x = 0; x < size; x++) {
        const y = profile[offset + x];
        sy += y;
        sxy += x * y;
      }
      const slope = (size * sxy - sx * sy) / denominator;
      const intercept = (sy - slope * sx) / size;
      for (let x = 0; x < size; x++) {
        const residual = profile[offset + x] - (intercept + slope * x);
        squared += residual * residual;
      }
    }
    const fluctuation = Math.sqrt(squared / (boxes * size));
    if (fluctuation > 0) {
      logN.push(Math.log(size));
      logF.push(Math.log(fluctuation));
    }
  }
  const line = linearFit(logN, logF);
  return line ? line.slope : null;
}

/** Kleinste-Quadrate-Gerade y = intercept + slope * x mit Bestimmtheitsmass r2. */
export function linearFit(xs, ys) {
  const count = xs.length;
  if (count < 2) {
    return null;
  }
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let index = 0; index < count; index++) {
    sx += xs[index];
    sy += ys[index];
    sxx += xs[index] * xs[index];
    sxy += xs[index] * ys[index];
    syy += ys[index] * ys[index];
  }
  const denominator = count * sxx - sx * sx;
  if (!(denominator > 0)) {
    return null;
  }
  const slope = (count * sxy - sx * sy) / denominator;
  const intercept = (sy - slope * sx) / count;
  const totalVariance = count * syy - sy * sy;
  const r2 = totalVariance > 0 ? ((count * sxy - sx * sy) ** 2) / (denominator * totalVariance) : 0;
  return { slope, intercept, r2, count };
}

/**
 * alpha1 ueber die Zeit: Fenster von WINDOW_SECONDS, alle STEP_SECONDS, Fenstermitte in [from, to].
 * Fenster mit Luecken (Summe der Intervalle unter 90 % der Fensterlaenge) oder mehr als 5 % Artefakten
 * werden verworfen. Ergebnis: { points: [{ t, alpha1, heartRate, artifactShare }], rejected }.
 */
export function alpha1Series(correctedBeats, { from = -Infinity, to = Infinity, windowSeconds = WINDOW_SECONDS, stepSeconds = STEP_SECONDS } = {}) {
  const points = [];
  let rejected = 0;
  if (!correctedBeats?.length) {
    return { points, rejected };
  }
  const half = windowSeconds / 2;
  const first = Math.max(correctedBeats[0].t + half, from);
  const last = Math.min(correctedBeats[correctedBeats.length - 1].t - half, to);
  let startIndex = 0;
  for (let center = Math.ceil(first / stepSeconds) * stepSeconds; center <= last; center += stepSeconds) {
    while (startIndex < correctedBeats.length && correctedBeats[startIndex].t < center - half) {
      startIndex++;
    }
    const window = [];
    let artifacts = 0;
    for (let index = startIndex; index < correctedBeats.length && correctedBeats[index].t <= center + half; index++) {
      window.push(correctedBeats[index].rr);
      if (correctedBeats[index].artifact) {
        artifacts++;
      }
    }
    const covered = window.reduce((sum, rr) => sum + rr, 0);
    const artifactShare = window.length ? artifacts / window.length : 1;
    const alpha1 = covered >= 0.9 * windowSeconds && artifactShare <= MAX_ARTIFACT_SHARE ? dfaAlpha1(window) : null;
    if (alpha1 === null) {
      rejected++;
      continue;
    }
    points.push({ t: center, alpha1, heartRate: (60 * window.length) / covered, artifactShare });
  }
  return { points, rejected };
}

/**
 * Schwellen aus der alpha1-Reihe: Regression alpha1 ~ x (HF oder Leistung) ueber die Punkte mit alpha1
 * im FIT_RANGE; x bei alpha1 = 0,75 (HRVT1) und 0,5 (HRVT2). Werte ausserhalb des beobachteten
 * Bereichs von x gelten als hochgerechnet (extrapolated). null, wenn keine fallende Gerade passt.
 */
export function thresholdsFromSeries(points, key) {
  const usable = points.filter((point) => Number.isFinite(point[key])
    && point.alpha1 >= FIT_RANGE[0] && point.alpha1 <= FIT_RANGE[1]);
  if (usable.length < MIN_FIT_POINTS) {
    return null;
  }
  const xs = usable.map((point) => point[key]);
  const line = linearFit(xs, usable.map((point) => point.alpha1));
  if (!line || !(line.slope < 0)) {
    return null;
  }
  const low = Math.min(...xs);
  const high = Math.max(...xs);
  const at = (alpha) => {
    const value = (alpha - line.intercept) / line.slope;
    return { value, extrapolated: value < low || value > high };
  };
  return { vt1: at(ALPHA1_VT1), vt2: at(ALPHA1_VT2), slope: line.slope, intercept: line.intercept, r2: line.r2, count: line.count };
}

/**
 * Gesamtauswertung fuer einen Teilnehmer. beats: [{ t, rr }] aus der FIT-Datei; powerAt(t): mittlere
 * Leistung im 2-min-Fenster um t (oder null). Ergebnis mit Qualitaetsangaben fuer die Anzeige.
 */
export function analyzeHrv(beats, { from, to, powerAt = null } = {}) {
  if (!beats?.length) {
    return null;
  }
  const corrected = correctArtifacts(beats);
  const inRange = corrected.filter((beat) => (from === undefined || beat.t >= from) && (to === undefined || beat.t <= to));
  const artifactShare = inRange.length ? inRange.filter((beat) => beat.artifact).length / inRange.length : null;
  const { points, rejected } = alpha1Series(corrected, { from, to });
  if (powerAt) {
    for (const point of points) {
      point.power = powerAt(point.t);
    }
  }
  return {
    version: HRV_VERSION,
    beats: inRange.length,
    artifactShare,
    windows: points.length,
    rejectedWindows: rejected,
    points,
    heartRate: thresholdsFromSeries(points, 'heartRate'),
    power: powerAt ? thresholdsFromSeries(points, 'power') : null,
  };
}

/**
 * Drei Zonen nach Seiler aus zwei Schwellen (bpm oder W): Z1 bis unter VT1, Z2 VT1 bis unter VT2,
 * Z3 ab VT2 (bis top oder offen). null, wenn die Schwellen fehlen oder nicht aufsteigen.
 */
export function threeZones(vt1, vt2, { bottom = null, top = null } = {}) {
  if (!Number.isFinite(vt1) || !Number.isFinite(vt2) || vt2 <= vt1) {
    return null;
  }
  const first = Math.round(vt1);
  const second = Math.round(vt2);
  return [
    { id: '1', from: bottom, to: first - 1 },
    { id: '2', from: first, to: second - 1 },
    { id: '3', from: second, to: top },
  ];
}
