/*
 * FITcomparer
 * Copyright (c) 2026 Tobias Scheipel
 * SPDX-License-Identifier: MIT
 * See the LICENSE file in the project root for the full license text.
 */

// Zeitgewichtete Auswertung von Messreihen (Spezifikation Abschnitt 7).
//
// Ein Messpunkt gilt bis zum naechsten (Smart Recording schreibt nur bei Aenderungen). Daraus
// entsteht eine stueckweise konstante Kurve, gemittelt wird ueber echte Sekunden, nicht ueber
// eine Anzahl von Punkten. Die Kurve reisst ab
//   - bei einer Luecke ueber maxGap Sekunden,
//   - an einer Timer-Pause,
//   - an einem Aussetzer (Punkt ohne Wert) ueber DROPOUT_BRIDGE_SECONDS. Fehlend ist nicht 0 W; eine
//     gemessene 0 dagegen zaehlt. Kuerzere Aussetzer werden wie ein fehlender Punkt bei Smart Recording
//     behandelt: der letzte Wert gilt weiter. Sonst druecke eine einzige verlorene Sekunde in der letzten
//     Minute P60 um rund 10 W.
// Kein Mittelungsfenster reicht ueber einen solchen Abriss.

// Smart Recording schreibt bei gleichmaessiger Last nur alle paar Sekunden; erst laengere Abstaende
// gelten als Luecke.
export const DEFAULT_MAX_GAP_SECONDS = 10;
export const DROPOUT_BRIDGE_SECONDS = 5;

const hasValue = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * Aussetzer: zusammenhaengende Punkte ohne Wert fuer key, zwischen gemessenen Punkten.
 * seconds reicht vom ersten fehlenden bis zum naechsten gemessenen Punkt. Aussetzer am Anfang oder
 * Ende der Aufzeichnung haben keinen Nachfolger und gelten als offen (seconds = Infinity).
 */
export function findDropouts(samples, key, { from = -Infinity, to = Infinity } = {}) {
  const dropouts = [];
  let first = null;
  for (let index = 0; index <= samples.length; index++) {
    const sample = samples[index];
    if (sample && !hasValue(sample[key])) {
      first ??= index;
      continue;
    }
    if (first !== null) {
      const start = samples[first].t;
      const seconds = sample && first > 0 ? sample.t - start : Infinity;
      if (start >= from && start <= to) {
        dropouts.push({ start, seconds, first, last: index - 1 });
      }
      first = null;
    }
  }
  return dropouts;
}

// Kurze Aussetzer entfernen, damit der letzte Wert ueber sie hinweg gilt.
function bridgeShortDropouts(samples, key) {
  const bridged = findDropouts(samples, key).filter((dropout) => dropout.seconds <= DROPOUT_BRIDGE_SECONDS);
  if (!bridged.length) {
    return samples;
  }
  const skip = new Set();
  for (const dropout of bridged) {
    for (let index = dropout.first; index <= dropout.last; index++) {
      skip.add(index);
    }
  }
  return samples.filter((sample, index) => !skip.has(index));
}

/** Typischer Abstand der Messpunkte (Median der positiven Abstaende bis maxGap), sonst 1 s. */
function nominalStep(samples, maxGap) {
  const steps = [];
  for (let index = 1; index < samples.length; index++) {
    const step = samples[index].t - samples[index - 1].t;
    if (step > 0 && step <= maxGap) {
      steps.push(step);
    }
  }
  if (!steps.length) {
    return 1;
  }
  steps.sort((a, b) => a - b);
  return steps[Math.floor(steps.length / 2)];
}

function pauseStartsIn(pauses, from, to) {
  return pauses.some((pause) => pause.start >= from && pause.start < to);
}

/**
 * Zerlegt die Messreihe in zusammenhaengende Abschnitte, beschnitten auf [from, to].
 * Abschnitt: { start, end, times, values, cumulative } mit times[k] Beginn des k-ten Intervalls,
 * times[n] Ende des Abschnitts, cumulative[k] Integral bis times[k].
 */
export function buildSegments(rawSamples, key, { from = -Infinity, to = Infinity, pauses = [], maxGap = DEFAULT_MAX_GAP_SECONDS } = {}) {
  const step = nominalStep(rawSamples, maxGap);
  const samples = bridgeShortDropouts(rawSamples, key);
  const segments = [];
  let current = null;

  const close = () => {
    if (current && current.values.length) {
      segments.push(current);
    }
    current = null;
  };

  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index];
    const value = sample[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      close();
      continue;
    }

    const next = samples[index + 1];
    let end = sample.t + step;
    let breaks = true;
    if (next && next.t > sample.t && next.t - sample.t <= maxGap) {
      end = next.t;
      breaks = false;
    }
    // Eine Pause im Intervall beendet es am Pausenbeginn.
    const pause = pauses.find((entry) => entry.start >= sample.t && entry.start < end);
    if (pause) {
      end = Math.max(sample.t, pause.start);
      breaks = true;
    }

    const start = Math.max(sample.t, from);
    const clippedEnd = Math.min(end, to);
    if (clippedEnd > start) {
      if (current && Math.abs(current.end - start) > 1e-9) {
        close();
      }
      if (!current) {
        current = { start, end: start, times: [start], values: [], cumulative: [0] };
      }
      current.values.push(value);
      current.cumulative.push(current.cumulative[current.cumulative.length - 1] + value * (clippedEnd - start));
      current.times.push(clippedEnd);
      current.end = clippedEnd;
    }
    if (breaks || end > to || (next && pauseStartsIn(pauses, sample.t, next.t))) {
      close();
    }
  }
  close();
  return segments;
}

/** Integral der Kurve vom Abschnittsbeginn bis x (x innerhalb des Abschnitts). */
function integralAt(segment, x) {
  const { times, values, cumulative } = segment;
  let low = 0;
  let high = values.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (times[middle] <= x) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return cumulative[low] + values[low] * (Math.min(x, times[low + 1]) - times[low]);
}

/**
 * Beste gleitende Durchschnittsleistung ueber genau windowSeconds (zeitgewichtet).
 * Das Maximum einer gleitenden Mittelung einer Treppenfunktion liegt dort, wo eine Fenstergrenze
 * auf eine Stufenkante faellt; nur diese Kandidaten werden geprueft.
 * Liefert { value, start, end } oder null, wenn kein zusammenhaengender Abschnitt lang genug ist.
 */
export function bestRollingMean(samples, windowSeconds, options = {}) {
  const key = options.key ?? 'power';
  let best = null;
  for (const segment of buildSegments(samples, key, options)) {
    if (segment.end - segment.start < windowSeconds - 1e-9) {
      continue;
    }
    const latestStart = segment.end - windowSeconds;
    const consider = (rawStart) => {
      const start = Math.min(Math.max(rawStart, segment.start), latestStart);
      const mean = (integralAt(segment, start + windowSeconds) - integralAt(segment, start)) / windowSeconds;
      if (!best || mean > best.value + 1e-12) {
        best = { value: mean, start, end: start + windowSeconds };
      }
    };
    for (const time of segment.times) {
      consider(time);
      consider(time - windowSeconds);
    }
  }
  return best;
}

/**
 * Nachlaufender gleitender Mittelwert ueber windowSeconds, an jedem Intervallende ausgewertet.
 * Punkte, deren Fenster nicht vollstaendig in einem Abschnitt liegt, bekommen y = null.
 * Ergebnis: [{ x, y }] (fuer Diagramme).
 */
export function trailingMeanSeries(samples, windowSeconds, options = {}) {
  const key = options.key ?? 'power';
  const points = [];
  for (const segment of buildSegments(samples, key, options)) {
    for (let index = 1; index < segment.times.length; index++) {
      const x = segment.times[index];
      const y = x - windowSeconds >= segment.start - 1e-9
        ? (integralAt(segment, x) - integralAt(segment, x - windowSeconds)) / windowSeconds
        : null;
      points.push({ x, y });
    }
    points.push({ x: segment.end + 1e-6, y: null });
  }
  return points;
}

/** Zeitgewichteter Mittelwert ueber [from, to], nur ueber die Zeit mit Messwerten. */
export function meanOver(samples, from, to, options = {}) {
  const key = options.key ?? 'power';
  let area = 0;
  let covered = 0;
  for (const segment of buildSegments(samples, key, { ...options, from, to })) {
    area += segment.cumulative[segment.cumulative.length - 1];
    covered += segment.end - segment.start;
  }
  return covered > 0 ? area / covered : null;
}

/** Groesster Einzelwert mit Zeitstempel in [from, to]; fehlende Werte zaehlen nicht. */
export function maxOver(samples, key, from = -Infinity, to = Infinity) {
  let best = null;
  for (const sample of samples) {
    const value = sample[key];
    if (sample.t >= from && sample.t <= to && typeof value === 'number' && Number.isFinite(value)
      && (best === null || value > best)) {
      best = value;
    }
  }
  return best;
}

/**
 * Ende der tatsaechlichen Belastung in [from, to]: das spaeteste Intervallende, an dem sowohl das
 * Intervall selbst als auch der Mittelwert der letzten smoothingSeconds (innerhalb des Bereichs)
 * mindestens threshold erreichen. Die Glaettung allein liefe dem Abbruch um bis zu smoothingSeconds
 * hinterher; das Intervall allein liesse einen einzelnen Ausreisser nach dem Stopp als Belastung gelten.
 * null, wenn die Schwelle nie erreicht wird.
 */
export function findLoadEnd(samples, { from, to, threshold, smoothingSeconds = 3, pauses = [], maxGap } = {}) {
  let end = null;
  for (const segment of buildSegments(samples, 'power', { from, to, pauses, maxGap })) {
    for (let index = 1; index < segment.times.length; index++) {
      const x = segment.times[index];
      const windowStart = Math.max(segment.start, x - smoothingSeconds);
      const mean = (integralAt(segment, x) - integralAt(segment, windowStart)) / (x - windowStart);
      if (segment.values[index - 1] >= threshold && mean >= threshold && (end === null || x > end)) {
        end = x;
      }
    }
  }
  return end;
}

/**
 * Zeitgewichtete Mittel je voller Sekunde [t, t + 1) ab der ersten ganzen Sekunde: { start, values }.
 * Sekunden, die nicht ganz in einem zusammenhaengenden Abschnitt liegen, sind null.
 */
export function resampleSeconds(samples, key = 'power', options = {}) {
  const segments = buildSegments(samples, key, options);
  if (!segments.length) {
    return { start: 0, values: [] };
  }
  const start = Math.ceil(segments[0].start - 1e-9);
  const end = Math.floor(segments[segments.length - 1].end + 1e-9);
  const values = new Array(Math.max(0, end - start)).fill(null);
  for (const segment of segments) {
    for (let t = Math.ceil(segment.start - 1e-9); t + 1 <= segment.end + 1e-9; t++) {
      values[t - start] = integralAt(segment, t + 1) - integralAt(segment, t);
    }
  }
  return { start, values };
}

// Gurt-Artefakte: ueber 230 bpm, oder mehr als 25 bpm Sprung gegenueber dem letzten plausiblen Wert.
// Liegt dieser weiter zurueck, kommen je weiterer Sekunde 3 bpm dazu (so schnell steigt oder faellt
// die HF auch im Sprint kaum). Ein Artefakt-Plateau bleibt so verworfen, statt nach wenigen Sekunden
// als "langsame" Aenderung durchzurutschen.
export const HEART_RATE_MAX_PLAUSIBLE = 230;
export const HEART_RATE_MAX_JUMP = 25;
export const HEART_RATE_MAX_DRIFT_PER_SECOND = 3;

/**
 * Herzfrequenz ohne unplausible Werte: Liefert die Messpunkte mit heartRate = null fuer verworfene
 * Werte und deren Anzahl. Verglichen wird mit dem letzten angenommenen Wert, damit auch ein
 * Artefakt-Plateau verworfen bleibt, bis die Kurve wieder dort anschliesst.
 */
export function filterHeartRate(samples) {
  let last = null;
  let rejected = 0;
  const filtered = samples.map((sample) => {
    const value = sample.heartRate;
    if (!hasValue(value)) {
      return sample;
    }
    const tooHigh = value > HEART_RATE_MAX_PLAUSIBLE;
    const tooFast = last !== null && sample.t > last.t
      && Math.abs(value - last.value) > HEART_RATE_MAX_JUMP + HEART_RATE_MAX_DRIFT_PER_SECOND * (sample.t - last.t - 1);
    if (tooHigh || tooFast || value <= 0) {
      rejected++;
      return { ...sample, heartRate: null };
    }
    last = { t: sample.t, value };
    return sample;
  });
  return { samples: filtered, rejected };
}

/** Datenluecken (Abstand > maxGap) und Pausen innerhalb [from, to]. */
export function findGaps(samples, { from, to, pauses = [], maxGap = DEFAULT_MAX_GAP_SECONDS } = {}) {
  const gaps = [];
  for (let index = 1; index < samples.length; index++) {
    const previous = samples[index - 1].t;
    const current = samples[index].t;
    if (current - previous > maxGap && current > from && previous < to) {
      gaps.push({ start: previous, end: current, seconds: current - previous });
    }
  }
  const relevantPauses = pauses.filter((pause) => pause.end > from && pause.start < to);
  return { gaps, pauses: relevantPauses };
}
