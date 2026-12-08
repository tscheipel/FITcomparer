/*
 * FITcomparer
 * Copyright (c) 2026 Tobias Scheipel
 * SPDX-License-Identifier: MIT
 * See the LICENSE file in the project root for the full license text.
 */

// Erkennt das Stufenprotokoll in einer Aktivitaet (Ergebnis von readRampActivity).
// Reihenfolge nach Spezifikation Abschnitt 7: gespeicherte Workout-Stufen vor Laps vor Heuristik.
// Alles, was hier erkannt wird, ist ein Vorschlag; die Oberflaeche laesst jeden Wert ueberschreiben.

import { findGaps, findLoadEnd, meanOver } from './power-analysis.js?v=18';

/** Eine Stufe gilt als begonnen, wenn darin mindestens so lange Last anlag (s). */
export const MIN_ATTEMPT_SECONDS = 2;
/** Last gilt als getreten ab diesem Anteil der Sollleistung der Stufe. */
export const LOAD_THRESHOLD_SHARE = 0.5;
/** So nah an der Stufendauer gilt eine Stufe als vollstaendig (s, Lap-Zeiten schwanken um +-0,5 s). */
export const COMPLETE_TOLERANCE_SECONDS = 1.5;
/** Abweichung der Lap-Mittelwerte von den Sollwerten, ab der die Sollwerte als unsicher gelten. */
export const TARGET_MISMATCH_SHARE = 0.15;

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

/**
 * Ergebnis:
 * {
 *   source: 'workout' | 'laps' | 'none', unit, workoutName, protocol: { startPower, increment, stageSeconds },
 *   lastStagePower, lastStageSeconds, testStart, testEnd, lapEnd,
 *   lastCompleted: { target, avgPower } | null, lastStarted: { target, avgPower, seconds } | null,
 *   stages: [{ target, start, end, duration, attempted, complete }],
 *   warnings: [{ key, params }]
 * }
 */
export function detectProtocol(activity) {
  const warnings = [];
  const workoutName = activity.workout?.name ?? null;
  const hasPower = activity.records.some((record) => Number.isFinite(record.power));
  if (!hasPower) {
    warnings.push({ key: 'warn.noPower' });
  }

  const plan = stagesFromWorkout(activity, warnings) ?? stagesFromLaps(activity, warnings);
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
  const lapEnd = last.start + last.duration;
  if (!complete && last.duration - loadedSeconds > 0.5) {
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
