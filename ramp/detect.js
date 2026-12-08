/*
 * FITcomparer
 * Copyright (c) 2026 Tobias Scheipel
 * SPDX-License-Identifier: MIT
 * See the LICENSE file in the project root for the full license text.
 */

// Erkennt das Stufenprotokoll in einer Aktivitaet (Ergebnis von readRampActivity).
// Reihenfolge nach Spezifikation Abschnitt 7: gespeicherte Workout-Stufen vor Laps vor Heuristik:
//   1. Workout-Stufen mit Sollleistung          (source 'workout')
//   2. gleich lange Runden mit steigender Leistung (source 'laps')
//   3. Treppe aus den Leistungsspruengen         (source 'power')
//   4. ohne Leistungsdaten: eine Runde als Testfenster, Stufen aus dem gewaehlten Protokoll (source 'lap')
// Alles, was hier erkannt wird, ist ein Vorschlag; die Oberflaeche laesst jeden Wert ueberschreiben.

import { bestRollingMean, findGaps, findLoadEnd, meanOver, resampleSeconds } from './power-analysis.js?v=18';
import { PRESETS } from './protocol.js?v=18';

/** Eine Stufe gilt als begonnen, wenn darin mindestens so lange Last anlag (s). */
export const MIN_ATTEMPT_SECONDS = 2;
/** Last gilt als getreten ab diesem Anteil der Sollleistung der Stufe. */
export const LOAD_THRESHOLD_SHARE = 0.5;
/** So nah an der Stufendauer gilt eine Stufe als vollstaendig (s, Lap-Zeiten schwanken um +-0,5 s). */
export const COMPLETE_TOLERANCE_SECONDS = 1.5;
/** Abweichung der Lap-Mittelwerte von den Sollwerten, ab der die Sollwerte als unsicher gelten. */
export const TARGET_MISMATCH_SHARE = 0.15;
/** Protokoll fuer Dateien, die selbst keines verraten (Standard-Preset). */
export const DEFAULT_PROTOCOL = { startPower: 60, increment: 20, stageSeconds: 60 };

// Treppe aus dem Leistungsverlauf (stagesFromPower): gepruefte Stufendauern, Mindestzahl Stufen im
// Anstieg, und um wie viel besser die Treppe als eine gerade Rampe passen muss (Anteil der Fehlerquadrate).
const POWER_STAIR_DURATIONS = [30, 60, 90, 120, 150, 180, 240, 300];
const POWER_STAIR_MIN_STAGES = 5;
const POWER_STAIR_MIN_GAIN = 0.05;
const round5 = (value) => Math.round(value / 5) * 5;

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};

/** "Stufentest 60/20/1 ..." -> { startPower: 60, increment: 20, stageSeconds: 60 } */
export function parseProtocolName(name) {
  const match = /(\d{2,3})\s*\/\s*(\d{1,3})\s*\/\s*(\d{1,2})(?!\d)/.exec(name ?? '');
  return match ? { startPower: Number(match[1]), increment: Number(match[2]), stageSeconds: Number(match[3]) * 60 } : null;
}

// Laengste Folge aufeinanderfolgender Workout-Stufen mit Leistungsziel, gleicher Dauer und
// gleichmaessiger Steigerung.
function findStepRamp(steps) {
  const candidates = steps.filter((step) => step.targetType === 'power' && step.durationType === 'time'
    && step.durationSeconds > 0 && !step.targetValue && Number.isFinite(step.targetLow) && Number.isFinite(step.targetHigh));
  let best = [];
  let run = [];
  const flush = () => {
    if (run.length > best.length) {
      best = run;
    }
  };
  for (const step of candidates) {
    const mid = (step.targetLow + step.targetHigh) / 2;
    const previous = run[run.length - 1];
    const beforePrevious = run[run.length - 2];
    const fits = previous && step.index === previous.index + 1
      && Math.abs(step.durationSeconds - previous.durationSeconds) < 0.5
      && mid > previous.mid
      && (!beforePrevious || Math.abs((mid - previous.mid) - (previous.mid - beforePrevious.mid)) <= 1);
    if (!fits) {
      flush();
      run = previous && step.index === previous.index + 1 && mid > previous.mid
        && Math.abs(step.durationSeconds - previous.durationSeconds) < 0.5 ? [previous] : [];
    }
    run.push({ ...step, mid });
  }
  flush();
  return best.length >= 3 ? best : null;
}

// Rohwerte in Watt umrechnen. FIT-Konvention: < 1000 = %FTP, >= 1000 = W + 1000. Manche Geraete
// (z. B. Tacx) schreiben aber Watt direkt; entschieden wird am Vergleich mit den Lap-Mittelwerten.
function chooseTargetUnit(ramp, laps, thresholdPower) {
  const units = [];
  if (ramp.every((step) => step.targetLow >= 1000)) {
    units.push({ unit: 'wattsOffset', convert: (raw) => raw - 1000 });
  } else {
    units.push({ unit: 'watts', convert: (raw) => raw });
    if (thresholdPower > 0) {
      units.push({ unit: 'percentFtp', convert: (raw) => Math.round((raw * thresholdPower) / 100) });
    }
  }

  const comparable = ramp.flatMap((step) => laps
    .filter((lap) => lap.stepIndex === step.index && lap.timer >= 20 && Number.isFinite(lap.avgPower))
    .map((lap) => ({ raw: step.mid, avg: lap.avgPower })));

  let best = null;
  for (const candidate of units) {
    const error = comparable.length
      ? median(comparable.map(({ raw, avg }) => Math.abs(avg - candidate.convert(raw)) / Math.max(1, candidate.convert(raw))))
      : null;
    if (!best || (error !== null && (best.error === null || error < best.error))) {
      best = { ...candidate, error };
    }
  }
  return best;
}

function stagesFromWorkout(activity, warnings) {
  const ramp = findStepRamp(activity.steps ?? []);
  if (!ramp) {
    return null;
  }
  const unit = chooseTargetUnit(ramp, activity.laps, activity.thresholdPower);
  if (unit.error === null) {
    warnings.push({ key: 'warn.targetUnverified' });
  } else if (unit.error > TARGET_MISMATCH_SHARE) {
    warnings.push({ key: 'warn.targetMismatch', params: { percent: Math.round(unit.error * 100) } });
  }
  const targets = ramp.map((step) => unit.convert(step.mid));

  const stages = [];
  for (let index = 0; index < ramp.length; index++) {
    const laps = activity.laps.filter((lap) => lap.stepIndex === ramp[index].index);
    if (!laps.length) {
      break;
    }
    const first = laps[0];
    const last = laps[laps.length - 1];
    stages.push({
      target: targets[index],
      start: first.start,
      end: last.end,
      duration: laps.reduce((sum, lap) => sum + (lap.timer ?? lap.elapsed ?? 0), 0),
    });
  }
  if (!stages.length) {
    return null;
  }
  return {
    source: 'workout',
    unit: unit.unit,
    protocol: {
      startPower: targets[0],
      increment: targets[1] - targets[0],
      stageSeconds: ramp[0].durationSeconds,
    },
    stages,
  };
}

// Ohne Workout-Stufen: Folge gleich langer Laps mit stufig steigender Leistung. Die Sollwerte sind
// dann aus den Ist-Mittelwerten geschaetzt (auf 5 W gerundet) und muessen bestaetigt werden.
function stagesFromLaps(activity, warnings) {
  const laps = activity.laps.filter((lap) => Number.isFinite(lap.avgPower) && lap.timer > 0);
  let best = [];
  for (let first = 0; first < laps.length; first++) {
    const duration = laps[first].timer;
    if (duration < 20) {
      continue;
    }
    const run = [laps[first]];
    for (let next = first + 1; next < laps.length; next++) {
      const lap = laps[next];
      const previous = run[run.length - 1];
      if (Math.abs(lap.timer - duration) > 2 || lap.avgPower <= previous.avgPower) {
        break;
      }
      run.push(lap);
    }
    if (run.length > best.length) {
      best = run;
    }
  }
  if (best.length < 4) {
    return null;
  }

  const differences = best.slice(1).map((lap, index) => lap.avgPower - best[index].avgPower);
  const increment = Math.max(5, Math.round(median(differences) / 5) * 5);
  const startPower = Math.max(5, Math.round(best[0].avgPower / 5) * 5);
  const stageSeconds = Math.round(median(best.map((lap) => lap.timer)));
  const stages = best.map((lap, index) => ({
    target: startPower + index * increment,
    start: lap.start,
    end: lap.end,
    duration: lap.timer,
  }));
  // Die angefangene Stufe danach: kuerzerer Lap direkt im Anschluss.
  const following = laps[laps.indexOf(best[best.length - 1]) + 1];
  if (following && following.timer < stageSeconds - COMPLETE_TOLERANCE_SECONDS) {
    stages.push({ target: startPower + stages.length * increment, start: following.start, end: following.end, duration: following.timer });
  }
  warnings.push({ key: 'warn.protocolFromLaps' });
  return { source: 'laps', unit: null, protocol: { startPower, increment, stageSeconds }, stages };
}

// Weder Workout-Stufen noch Stufen-Runden, aber Leistungsdaten (z. B. ein Stufentest im ERG-Modus,
// aufgezeichnet als eine einzige Runde): die Treppe an den Leistungsverlauf anpassen. Einzelne Spruenge
// sind im Rauschen (+-20 W von Sekunde zu Sekunde) nicht verlaesslich zu finden, eine Treppe ueber den
// ganzen Anstieg dagegen schon:
//   - Anstieg: vom letzten tiefen Stand (30-s-Mittel) bis zum Abfall nach der besten Minute.
//   - Fuer jede gepruefte Stufendauer und jeden Takt (sekundengenau) die Gerade Leistung ~ a + b * Stufe;
//     die Treppe mit den kleinsten Fehlerquadraten gewinnt, wenn sie klar besser passt als eine gerade Rampe.
//   - Steigerung und Startleistung auf 5 W gerundet. Davor liegende Plateaus, die zur Treppe passen
//     (+- halbe Steigerung), zaehlen als erste Stufen dazu.
//   - Der Beginn der letzten Stufe ist im Takt hochgerechnet, nicht gemessen.
export function stagesFromPower(activity, warnings = []) {
  const pauses = activity.pauses ?? [];
  const records = activity.records;
  const peak = bestRollingMean(records, 60, { pauses });
  if (!peak) {
    return null;
  }
  const loadEnd = findLoadEnd(records, { from: peak.start, to: Infinity, threshold: peak.value * LOAD_THRESHOLD_SHARE, pauses }) ?? peak.end;
  const { start, values } = resampleSeconds(records, 'power', { pauses });
  const endIndex = Math.min(values.length, Math.floor(loadEnd) - start);
  const meanOf = (from, to) => {
    if (from < 0 || to > values.length || to <= from) {
      return null;
    }
    let sum = 0;
    for (let index = from; index < to; index++) {
      if (values[index] === null) {
        return null;
      }
      sum += values[index];
    }
    return sum / (to - from);
  };

  // Beginn des Anstiegs: letzte Stelle vor dem Abfall, an der das 30-s-Mittel noch nahe am Tiefststand lag.
  let low = Infinity;
  for (let index = Math.max(30, endIndex - 3600); index <= endIndex - 60; index++) {
    const mean = meanOf(index - 30, index);
    if (mean !== null && mean < low) {
      low = mean;
    }
  }
  if (!Number.isFinite(low)) {
    return null;
  }
  const lowLimit = low + 0.15 * (peak.value - low);
  let rampIndex = null;
  for (let index = endIndex - 60; index >= 30; index--) {
    const mean = meanOf(index - 30, index);
    if (mean !== null && mean <= lowLimit) {
      rampIndex = index;
      break;
    }
  }
  if (rampIndex === null) {
    return null;
  }

  const times = [];
  const powers = [];
  for (let index = rampIndex; index < endIndex; index++) {
    if (values[index] !== null) {
      times.push(start + index);
      powers.push(values[index]);
    }
  }
  const span = times.length ? times[times.length - 1] - times[0] : 0;

  // Gerade y = a + b * x mit Fehlerquadratsumme.
  const fit = (xs) => {
    let n = 0;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    for (let index = 0; index < xs.length; index++) {
      const x = xs[index];
      const y = powers[index];
      n++;
      sx += x;
      sy += y;
      sxx += x * x;
      sxy += x * y;
      syy += y * y;
    }
    const denominator = n * sxx - sx * sx;
    if (!(denominator > 0)) {
      return null;
    }
    const b = (n * sxy - sx * sy) / denominator;
    const a = (sy - b * sx) / n;
    return { a, b, sse: syy - a * sy - b * sxy };
  };
  const linear = fit(times.map((time) => time - times[0]));
  if (!linear || linear.b <= 0) {
    return null;
  }

  let best = null;
  for (const stageSeconds of POWER_STAIR_DURATIONS) {
    if (span < POWER_STAIR_MIN_STAGES * stageSeconds) {
      continue;
    }
    for (let phase = 0; phase < stageSeconds; phase++) {
      // Stufe 0 beginnt bei times[0] + phase; davor liegende Sekunden gehoeren zu Stufe -1.
      const boundary = times[0] + phase;
      const stair = fit(times.map((time) => Math.floor((time + 0.5 - boundary) / stageSeconds)));
      if (stair && stair.b > 0 && (!best || stair.sse < best.sse)) {
        best = { ...stair, stageSeconds, boundary };
      }
    }
  }
  if (!best || best.sse > linear.sse * (1 - POWER_STAIR_MIN_GAIN)) {
    return null;
  }

  const { stageSeconds, boundary } = best;
  const increment = round5(best.b);
  if (increment <= 0) {
    return null;
  }
  // Leistung der Stufe ab `boundary` bei gerundeter Steigerung neu ausgleichen.
  let level = round5(powers.reduce((sum, power, index) =>
    sum + power - increment * Math.floor((times[index] + 0.5 - boundary) / stageSeconds), 0) / powers.length);

  // Davor liegende Plateaus, die zur Treppe passen, als fruehere Stufen uebernehmen.
  let testStart = boundary;
  while (level - increment > 0) {
    const from = Math.round(testStart - stageSeconds) - start + 3;
    const to = Math.round(testStart) - start - 2;
    const mean = meanOf(from, to);
    if (mean === null || Math.abs(mean - (level - increment)) > increment / 2) {
      break;
    }
    testStart -= stageSeconds;
    level -= increment;
  }
  // Die gemessene Leistung liegt oft ein paar Watt neben dem Soll (Messgeraet, Ermuedung). Passt ein
  // Preset mit derselben Steigerung und Stufendauer bis auf eine halbe Steigerung, gilt dessen Start.
  const preset = PRESETS.find((entry) => entry.increment === increment && entry.stageSeconds === stageSeconds
    && Math.abs(entry.startPower - level) <= increment / 2);
  if (preset) {
    level = preset.startPower;
  }
  if (level <= 0) {
    return null;
  }

  const lastStage = Math.floor((loadEnd - testStart) / stageSeconds + 1e-9);
  const stages = [];
  for (let index = 0; index <= lastStage; index++) {
    const stageStart = testStart + index * stageSeconds;
    stages.push({ target: level + index * increment, start: stageStart, end: stageStart + stageSeconds, duration: stageSeconds });
  }
  warnings.push({ key: 'warn.protocolFromPower' });
  return { source: 'power', unit: null, protocol: { startPower: level, increment, stageSeconds }, stages };
}

/**
 * Letzte Stufe aus einem Testfenster und dem Protokoll, exakt gerechnet: vergangene Zeit (ohne Pausen)
 * geteilt durch die Stufendauer. Liefert null, wenn etwas fehlt.
 */
export function lastStageFromWindow({ testStart, testEnd, pauses = [], startPower, increment, stageSeconds }) {
  if (![testStart, testEnd, startPower, increment, stageSeconds].every(Number.isFinite)
    || increment <= 0 || stageSeconds <= 0 || testEnd <= testStart) {
    return null;
  }
  const paused = pauses.reduce((sum, pause) => sum + Math.max(0, Math.min(pause.end, testEnd) - Math.max(pause.start, testStart)), 0);
  const elapsed = testEnd - testStart - paused;
  const stage = Math.floor(elapsed / stageSeconds + 1e-9);
  const seconds = Math.max(0, elapsed - stage * stageSeconds);
  return { lastStagePower: startPower + stage * increment, lastStageSeconds: seconds < 1e-6 ? 0 : seconds };
}

// Ohne Leistungsdaten: die Runde, die am ehesten der Test ist. Kandidaten sind Runden ueber mindestens
// drei Stufen; bevorzugt die mit der hoechsten Herzfrequenz, sonst die laengste.
function findTestLap(activity, stageSeconds) {
  const candidates = activity.laps
    .map((lap, order) => ({ ...lap, order }))
    .filter((lap) => lap.timer >= 3 * stageSeconds);
  if (activity.laps.length < 2 || !candidates.length) {
    return null;
  }
  const hasHeartRate = candidates.some((lap) => Number.isFinite(lap.maxHeartRate));
  return candidates.reduce((best, lap) => {
    if (!best) {
      return lap;
    }
    if (hasHeartRate && (lap.maxHeartRate ?? -1) !== (best.maxHeartRate ?? -1)) {
      return (lap.maxHeartRate ?? -1) > (best.maxHeartRate ?? -1) ? lap : best;
    }
    return lap.timer > best.timer ? lap : best;
  }, null);
}

/**
 * Ergebnis:
 * {
 *   source: 'workout' | 'laps' | 'power' | 'lap' | 'none', unit, workoutName, protocol: { startPower, increment, stageSeconds },
 *   lastStagePower, lastStageSeconds, testStart, testEnd, lapEnd,
 *   lastCompleted: { target, avgPower } | null, lastStarted: { target, avgPower, seconds } | null,
 *   stages: [{ target, start, end, duration, attempted, complete }],
 *   warnings: [{ key, params }]
 * }
 */
export function detectProtocol(activity, { fallbackProtocol = DEFAULT_PROTOCOL } = {}) {
  const warnings = [];
  const workoutName = activity.workout?.name ?? null;
  const hasPower = activity.records.some((record) => Number.isFinite(record.power));
  if (!hasPower) {
    warnings.push({ key: 'warn.noPower' });
  }

  const plan = stagesFromWorkout(activity, warnings) ?? stagesFromLaps(activity, warnings)
    ?? (hasPower ? stagesFromPower(activity, warnings) : null);

  // Ohne Leistung bleibt nur die Zeit: eine Runde als Testfenster, Stufen aus dem gewaehlten Protokoll.
  const testLap = !plan && !hasPower ? findTestLap(activity, fallbackProtocol.stageSeconds) : null;
  if (testLap) {
    const testStart = testLap.start;
    const testEnd = testLap.start + testLap.timer;
    const last = lastStageFromWindow({ testStart, testEnd, pauses: activity.pauses ?? [], ...fallbackProtocol });
    return {
      source: 'lap', unit: null, workoutName, protocol: null, stages: [],
      lastStagePower: last.lastStagePower, lastStageSeconds: last.lastStageSeconds, testStart, testEnd, lapEnd: testEnd,
      lastCompleted: { target: last.lastStagePower - fallbackProtocol.increment, avgPower: null },
      lastStarted: { target: last.lastStagePower, avgPower: null, seconds: last.lastStageSeconds },
      warnings: [...warnings, { key: 'warn.windowFromLap', params: {
        n: testLap.order + 1,
        duration: testLap.timer,
        protocol: `${fallbackProtocol.startPower}/${fallbackProtocol.increment}/${fallbackProtocol.stageSeconds / 60}`,
      } }],
    };
  }

  if (!plan) {
    return {
      source: 'none', unit: null, workoutName, protocol: null, stages: [],
      lastStagePower: null, lastStageSeconds: null, testStart: null, testEnd: null, lapEnd: null,
      lastCompleted: null, lastStarted: null,
      warnings: [...warnings, { key: 'warn.noProtocol' }],
    };
  }

  const { protocol, stages } = plan;
  const pauses = activity.pauses ?? [];

  // Letzte Stufe, in der tatsaechlich Last anlag (eine 0,8-s-Stufe ohne Tritt zaehlt nicht).
  let lastIndex = -1;
  let loadedSeconds = 0;
  for (let index = stages.length - 1; index >= 0; index--) {
    const stage = stages[index];
    const loadEnd = hasPower
      ? findLoadEnd(activity.records, { from: stage.start, to: stage.end, threshold: stage.target * LOAD_THRESHOLD_SHARE, pauses })
      : stage.end;
    const seconds = loadEnd === null ? 0 : Math.min(loadEnd - stage.start, stage.duration);
    if (seconds >= MIN_ATTEMPT_SECONDS) {
      lastIndex = index;
      loadedSeconds = seconds;
      break;
    }
  }
  if (lastIndex < 0) {
    return {
      source: plan.source, unit: plan.unit, workoutName, protocol, stages: [],
      lastStagePower: null, lastStageSeconds: null, testStart: stages[0].start, testEnd: null, lapEnd: null,
      lastCompleted: null, lastStarted: null,
      warnings: [...warnings, { key: 'warn.noLoad' }],
    };
  }

  const last = stages[lastIndex];
  const complete = loadedSeconds >= protocol.stageSeconds - COMPLETE_TOLERANCE_SECONDS;
  const lastStageSeconds = complete ? protocol.stageSeconds : loadedSeconds;
  const testStart = stages[0].start;
  const testEnd = last.start + Math.min(loadedSeconds, last.duration);
  // Bei der Treppe aus dem Leistungsverlauf gibt es keine Runden; das Ende kommt ohnehin aus der Last.
  const fromLaps = plan.source !== 'power';
  const lapEnd = fromLaps ? last.start + last.duration : null;
  if (fromLaps && !complete && last.duration - loadedSeconds > 0.5) {
    warnings.push({ key: 'warn.endFromLoad', params: { lap: last.duration, load: loadedSeconds } });
  }

  stages.forEach((stage, index) => {
    stage.attempted = index <= lastIndex;
    stage.complete = index < lastIndex || (index === lastIndex && complete);
  });
  const irregular = stages.slice(0, lastIndex)
    .map((stage, index) => ({ n: index + 1, seconds: stage.duration }))
    .filter((stage) => Math.abs(stage.seconds - protocol.stageSeconds) > COMPLETE_TOLERANCE_SECONDS + 1);
  if (irregular.length) {
    warnings.push({ key: 'warn.stageIrregular', params: { stages: irregular.map((stage) => stage.n).join(', ') } });
  }

  const nameProtocol = parseProtocolName(workoutName);
  if (nameProtocol && (nameProtocol.startPower !== protocol.startPower || nameProtocol.increment !== protocol.increment
    || nameProtocol.stageSeconds !== protocol.stageSeconds)) {
    warnings.push({ key: 'warn.nameMismatch', params: { name: workoutName } });
  }

  const { gaps, pauses: testPauses } = findGaps(activity.records, { from: testStart, to: testEnd, pauses });
  if (testPauses.length) {
    warnings.push({ key: 'warn.pauseInTest', params: { count: testPauses.length } });
  } else if (gaps.length) {
    warnings.push({ key: 'warn.gapInTest', params: { seconds: Math.round(Math.max(...gaps.map((gap) => gap.seconds))) } });
  }

  const stageMean = (stage, end) => (hasPower ? meanOver(activity.records, stage.start, end, { pauses }) : null);
  const completedStage = complete ? last : stages[lastIndex - 1] ?? null;
  return {
    source: plan.source,
    unit: plan.unit,
    workoutName,
    protocol,
    stages,
    lastStagePower: last.target,
    lastStageSeconds,
    testStart,
    testEnd,
    lapEnd,
    lastCompleted: completedStage ? { target: completedStage.target, avgPower: stageMean(completedStage, completedStage.start + completedStage.duration) } : null,
    lastStarted: { target: last.target, avgPower: stageMean(last, testEnd), seconds: lastStageSeconds },
    warnings,
  };
}
