/*
 * FITcomparer
 * Copyright (c) 2026 Tobias Scheipel
 * SPDX-License-Identifier: MIT
 * See the LICENSE file in the project root for the full license text.
 */

// Kleiner FIT-Decoder fuer den Stufentest. Die Vergleichs-App nutzt fit-file-parser; der behaelt
// aber nur den letzten workout_step, und genau die Stufen mit ihren Sollleistungen braucht der
// Stufentest. Dieser Decoder liest das Binaerformat direkt (Definitionen, Datensaetze,
// komprimierte Zeitstempel, Entwicklerfelder, verkettete Dateien) und gibt die wenigen benoetigten
// Nachrichten neutral zurueck. Rein und ohne Abhaengigkeiten, damit er auch in Node testbar ist.
//
// Feldnummern nach dem FIT-SDK-Profil (Profile.xlsx).

/** Sekunden zwischen 1970-01-01 und dem FIT-Nullpunkt 1989-12-31T00:00:00Z. */
export const FIT_EPOCH_OFFSET = 631065600;

const MESG = {
  fileId: 0,
  userProfile: 3,
  session: 18,
  lap: 19,
  record: 20,
  event: 21,
  workout: 26,
  workoutStep: 27,
  zonesTarget: 7,
  hrv: 78,
  timeInZone: 216,
};

const HR_ZONE_CALC = { 0: 'custom', 1: 'max', 2: 'reserve', 3: 'threshold' };

// Basistyp (untere 5 Bit) -> [Groesse, Leser, ungueltiger Wert]
const BASE_TYPES = {
  0: [1, 'getUint8', 0xff], // enum
  1: [1, 'getInt8', 0x7f],
  2: [1, 'getUint8', 0xff],
  3: [2, 'getInt16', 0x7fff],
  4: [2, 'getUint16', 0xffff],
  5: [4, 'getInt32', 0x7fffffff],
  6: [4, 'getUint32', 0xffffffff],
  7: [1, null, null], // string
  8: [4, 'getFloat32', null],
  9: [8, 'getFloat64', null],
  10: [1, 'getUint8', 0], // uint8z
  11: [2, 'getUint16', 0],
  12: [4, 'getUint32', 0],
  13: [1, 'getUint8', 0xff], // byte
  14: [8, 'getBigInt64', null],
  15: [8, 'getBigUint64', null],
  16: [8, 'getBigUint64', null],
};

const textDecoder = new TextDecoder('utf-8');

function readField(view, offset, size, baseType, littleEndian) {
  const [baseSize, reader, invalid] = BASE_TYPES[baseType & 0x1f] ?? [1, 'getUint8', null];
  if (!reader) {
    const bytes = new Uint8Array(view.buffer, view.byteOffset + offset, size);
    const zero = bytes.indexOf(0);
    const text = textDecoder.decode(zero >= 0 ? bytes.subarray(0, zero) : bytes);
    return text || null;
  }

  const count = Math.max(1, Math.floor(size / baseSize));
  const values = [];
  for (let index = 0; index < count; index++) {
    let value = view[reader](offset + index * baseSize, littleEndian);
    if (typeof value === 'bigint') {
      value = Number(value);
    }
    const isInvalid = invalid !== null ? value === invalid : Number.isNaN(value);
    values.push(isInvalid ? null : value);
  }
  if (count === 1) {
    return values[0];
  }
  return values.every((value) => value === null) ? null : values;
}

/**
 * Dekodiert eine FIT-Datei (auch mehrere verkettete) in { [globaleNummer]: [{ feldNummer: wert }] }.
 * Zeitstempel bleiben FIT-Sekunden (Feld 253). Wirft bei Dateien, die nicht mit ".FIT" beginnen.
 */
export function decodeFit(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const messages = {};
  let fileStart = 0;
  let files = 0;

  while (fileStart + 12 <= data.length) {
    const headerSize = data[fileStart];
    const signature = String.fromCharCode(...data.subarray(fileStart + 8, fileStart + 12));
    if (signature !== '.FIT' || headerSize < 12) {
      if (files === 0) {
        throw new Error('not-fit');
      }
      break;
    }
    const dataSize = view.getUint32(fileStart + 4, true);
    const end = Math.min(data.length, fileStart + headerSize + dataSize);
    decodeRecords(data, view, fileStart + headerSize, end, messages);
    files++;
    fileStart = end + 2;
  }
  return messages;
}

function decodeRecords(data, view, start, end, messages) {
  const definitions = new Map();
  let position = start;
  let lastTimestamp = null;

  while (position < end) {
    const header = data[position++];

    if (header & 0x80) {
      // Komprimierter Zeitstempel: lokaler Typ in Bit 5-6, 5-Bit-Offset zum letzten Zeitstempel.
      const definition = definitions.get((header >> 5) & 0x03);
      if (!definition) {
        throw new Error('fit-undefined-local-type');
      }
      const offset = header & 0x1f;
      const message = readMessage(view, position, definition);
      position += definition.size;
      if (lastTimestamp !== null) {
        let timestamp = (lastTimestamp & ~0x1f) + offset;
        if (offset < (lastTimestamp & 0x1f)) {
          timestamp += 0x20;
        }
        message[253] = timestamp;
        lastTimestamp = timestamp;
      }
      store(messages, definition.global, message);
      continue;
    }

    const localType = header & 0x0f;
    if (header & 0x40) {
      const littleEndian = data[position + 1] === 0;
      const global = view.getUint16(position + 2, littleEndian);
      const fieldCount = data[position + 4];
      position += 5;
      const fields = [];
      let size = 0;
      for (let index = 0; index < fieldCount; index++) {
        const field = { number: data[position], size: data[position + 1], baseType: data[position + 2], offset: size };
        fields.push(field);
        size += field.size;
        position += 3;
      }
      if (header & 0x20) {
        const developerCount = data[position++];
        for (let index = 0; index < developerCount; index++) {
          size += data[position + 1];
          position += 3;
        }
      }
      definitions.set(localType, { global, fields, size, littleEndian });
      continue;
    }

    const definition = definitions.get(localType);
    if (!definition) {
      throw new Error('fit-undefined-local-type');
    }
    const message = readMessage(view, position, definition);
    position += definition.size;
    if (typeof message[253] === 'number') {
      lastTimestamp = message[253];
    } else if (lastTimestamp !== null) {
      // Nachrichten ohne eigenen Zeitstempel (z. B. hrv) erben den des letzten Datensatzes davor;
      // die FIT-Datei schreibt sie in zeitlicher Reihenfolge zwischen die Messpunkte.
      message.precedingTimestamp = lastTimestamp;
    }
    store(messages, definition.global, message);
  }
}

function readMessage(view, position, definition) {
  const message = {};
  for (const field of definition.fields) {
    message[field.number] = readField(view, position + field.offset, field.size, field.baseType, definition.littleEndian);
  }
  return message;
}

function store(messages, global, message) {
  (messages[global] ??= []).push(message);
}

// ------------------------------------------------------------------ Aufbereitung fuer den Stufentest

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const scaled = (value, scale) => (num(value) === null ? null : value / scale);
const messageIndex = (value) => (num(value) === null ? null : value & 0x0fff);

const DURATION_TYPES = { 0: 'time', 1: 'distance', 2: 'hrLessThan', 3: 'hrGreaterThan', 4: 'calories', 5: 'open' };
const TARGET_TYPES = { 0: 'speed', 1: 'heartRate', 2: 'open', 3: 'cadence', 4: 'power', 5: 'grade', 6: 'resistance' };
const INTENSITIES = { 0: 'active', 1: 'rest', 2: 'warmup', 3: 'cooldown', 4: 'recovery', 5: 'interval', 6: 'other' };

/**
 * Liest eine Aktivitaet fuer die Stufentest-Auswertung. Alle Zeiten in Sekunden relativ zum ersten
 * Messpunkt (t = 0); `startTime` ist dessen absolute Zeit als Date.
 */
export function readRampActivity(bytes) {
  const messages = decodeFit(bytes);
  const get = (number) => messages[number] ?? [];

  const rawRecords = get(MESG.record)
    .filter((record) => num(record[253]) !== null)
    .sort((a, b) => a[253] - b[253]);
  const session = get(MESG.session)[0] ?? null;
  const base = rawRecords[0]?.[253] ?? num(session?.[2]) ?? num(get(MESG.fileId)[0]?.[4]);
  if (base === null || base === undefined) {
    throw new Error('fit-no-time');
  }
  const rel = (value) => (num(value) === null ? null : value - base);

  // Gleiche Zeitstempel (z. B. nach einer Pause) zusammenfassen; der spaetere Wert gewinnt.
  const records = [];
  for (const record of rawRecords) {
    const sample = {
      t: record[253] - base,
      power: num(record[7]),
      heartRate: num(record[3]),
      cadence: num(record[4]),
    };
    const previous = records[records.length - 1];
    if (previous && previous.t === sample.t) {
      for (const key of ['power', 'heartRate', 'cadence']) {
        previous[key] = sample[key] ?? previous[key];
      }
    } else {
      records.push(sample);
    }
  }

  const laps = get(MESG.lap)
    .map((lap, order) => {
      const start = rel(lap[2]) ?? (rel(lap[253]) !== null && num(lap[7]) !== null ? rel(lap[253]) - lap[7] / 1000 : null);
      const elapsed = scaled(lap[7], 1000);
      return {
        index: messageIndex(lap[254]) ?? order,
        start,
        elapsed,
        timer: scaled(lap[8], 1000) ?? elapsed,
        end: start !== null && elapsed !== null ? start + elapsed : rel(lap[253]),
        avgPower: num(lap[19]),
        maxPower: num(lap[20]),
        avgHeartRate: num(lap[15]),
        maxHeartRate: num(lap[16]),
        avgCadence: num(lap[17]),
        maxCadence: num(lap[18]),
        stepIndex: messageIndex(lap[71]),
      };
    })
    .filter((lap) => lap.start !== null)
    .sort((a, b) => a.start - b.start);

  const workoutMessage = get(MESG.workout)[0] ?? null;
  const steps = get(MESG.workoutStep)
    .map((step, order) => {
      const durationType = DURATION_TYPES[step[1]] ?? (num(step[1]) === null ? null : `type${step[1]}`);
      return {
        index: messageIndex(step[254]) ?? order,
        name: typeof step[0] === 'string' ? step[0] : null,
        durationType,
        durationSeconds: durationType === 'time' ? scaled(step[2], 1000) : null,
        targetType: TARGET_TYPES[step[3]] ?? null,
        targetValue: num(step[4]),
        targetLow: num(step[5]),
        targetHigh: num(step[6]),
        intensity: INTENSITIES[step[7]] ?? null,
      };
    })
    .sort((a, b) => a.index - b.index);

  // Timer-Pausen: stop/stop_all bis zum naechsten start.
  const pauses = [];
  let stoppedAt = null;
  for (const event of get(MESG.event).filter((entry) => entry[0] === 0 && num(entry[253]) !== null)
    .sort((a, b) => a[253] - b[253])) {
    const type = event[1];
    if ((type === 1 || type === 4) && stoppedAt === null) {
      stoppedAt = rel(event[253]);
    } else if (type === 0 && stoppedAt !== null) {
      const resumedAt = rel(event[253]);
      if (resumedAt > stoppedAt) {
        pauses.push({ start: stoppedAt, end: resumedAt });
      }
      stoppedAt = null;
    }
  }

  const user = get(MESG.userProfile)[0] ?? null;
  const fileId = get(MESG.fileId)[0] ?? {};
  const gender = num(user?.[1]);
  const timeCreated = num(fileId[4]);

  // Zonen, die das Geraet beim Aufzeichnen eingestellt hatte: zones_target und time_in_zone
  // (bevorzugt der Eintrag zur Session, reference_mesg 18). 0 bedeutet bei Garmin "nicht gesetzt".
  const positive = (value) => (num(value) !== null && value > 0 ? value : null);
  const target = get(MESG.zonesTarget)[0] ?? {};
  const inZone = get(MESG.timeInZone);
  const zoneInfo = inZone.find((entry) => entry[0] === MESG.session) ?? inZone[inZone.length - 1] ?? {};
  const boundaries = (value) => (Array.isArray(value) ? value.filter((entry) => num(entry) !== null && entry > 0) : null);
  const deviceZones = {
    maxHeartRate: positive(target[1]) ?? positive(zoneInfo[11]),
    restingHeartRate: positive(zoneInfo[12]) ?? positive(user?.[8]),
    thresholdHeartRate: positive(target[2]) ?? positive(zoneInfo[13]),
    ftp: positive(target[3]) ?? positive(zoneInfo[15]) ?? positive(session?.[45]),
    heartRateBasis: HR_ZONE_CALC[target[5] ?? zoneInfo[10]] ?? null,
    heartRateBoundaries: boundaries(zoneInfo[6]),
    powerBoundaries: boundaries(zoneInfo[9]),
  };
  const hasDeviceZones = Object.values(deviceZones).some((value) => value !== null && !(Array.isArray(value) && !value.length));

  return {
    startTime: new Date((base + FIT_EPOCH_OFFSET) * 1000),
    fileKey: [fileId[1] ?? 'x', fileId[3] ?? fileId[2] ?? 'x', timeCreated ?? base].join('-'),
    records,
    laps,
    pauses,
    workout: workoutMessage ? { name: typeof workoutMessage[8] === 'string' ? workoutMessage[8] : null } : null,
    steps,
    weightKg: scaled(user?.[4], 10),
    sex: gender === 1 ? 'male' : gender === 0 ? 'female' : null,
    thresholdPower: num(session?.[45]),
    deviceZones: hasDeviceZones ? deviceZones : null,
    beats: readBeats(get(MESG.hrv), rel),
    session: session ? {
      maxHeartRate: num(session[17]),
      maxPower: num(session[21]),
      maxCadence: num(session[19]),
    } : null,
  };
}

/**
 * RR-Intervalle aus den hrv-Nachrichten (Feld 0, s mit Skala 1000, 1-5 Werte je Nachricht), mit dem
 * Zeitpunkt jedes Schlags in s relativ zum ersten Messpunkt: [{ t, rr }] oder null ohne RR-Daten.
 * Die Nachrichten haben keinen eigenen Zeitstempel. Der letzte Schlag einer Nachricht liegt auf dem
 * Zeitstempel des Messpunkts davor, die frueheren rueckwaerts aufaddiert. Passt die fortlaufende Summe
 * der Intervalle bis auf 1,5 s dazu, gilt sie (glatter); groessere Abweichungen sind Luecken.
 */
function readBeats(messages, rel) {
  const beats = [];
  for (const message of messages) {
    const raw = message[0];
    const intervals = (Array.isArray(raw) ? raw : [raw])
      .filter((value) => num(value) !== null && value > 0)
      .map((value) => value / 1000);
    if (!intervals.length || num(message.precedingTimestamp) === null) {
      continue;
    }
    const anchored = [];
    let time = rel(message.precedingTimestamp);
    for (let index = intervals.length - 1; index >= 0; index--) {
      anchored[index] = time;
      time -= intervals[index];
    }
    intervals.forEach((rr, index) => {
      const previous = beats[beats.length - 1];
      const continued = previous ? previous.t + rr : null;
      const t = continued !== null && Math.abs(continued - anchored[index]) <= 1.5 ? continued : anchored[index];
      if (!previous || t > previous.t) {
        beats.push({ t, rr });
      }
    });
  }
  return beats.length ? beats : null;
}
