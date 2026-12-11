// Trainingszonen und Geraetezonen aus der FIT-Datei.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { test } from 'node:test';

import { readRampActivity } from '../fit-decode.js';
import {
  availableHeartRateBases,
  checkHeartRateInputs,
  frielToGarmin,
  garminHeartRateZones,
  heartRateZonesByMax,
  heartRateZonesByReserve,
  heartRateZonesByThreshold,
  powerZones,
} from '../zones.js';

const ranges = (zones) => zones.map((zone) => [zone.from, zone.to]);

test('Coggan-Leistungszonen aus FTP 260 W: lueckenlos, Z7 offen', () => {
  assert.deepEqual(ranges(powerZones(260)), [[0, 145], [146, 197], [198, 236], [237, 275], [276, 314], [315, 392], [393, null]]);
  assert.equal(powerZones(null), null);
  assert.equal(powerZones(0), null);
});

test('HF-Zonen nach % max. HF (190 bpm)', () => {
  assert.deepEqual(ranges(heartRateZonesByMax(190)), [[95, 113], [114, 132], [133, 151], [152, 170], [171, 190]]);
});

test('HF-Zonen nach Karvonen (max. 190, Ruhe 50)', () => {
  // 50 + 140 x 0,5/0,6/0,7/0,8/0,9 = 120, 134, 148, 162, 176
  assert.deepEqual(ranges(heartRateZonesByReserve(190, 50)), [[120, 133], [134, 147], [148, 161], [162, 175], [176, 190]]);
  assert.equal(heartRateZonesByReserve(190, null), null);
  assert.equal(heartRateZonesByReserve(150, 160), null, 'Ruhe-HF ueber max. HF');
});

test('Friel-Zonen nach Schwellen-HF 162 und Abbildung auf Garmins 5 Zonen', () => {
  const friel = heartRateZonesByThreshold(162, 189);
  assert.deepEqual(friel.map((zone) => zone.id), ['1', '2', '3', '4', '5a', '5b', '5c']);
  // 81/90/94/100/103/107 % von 162 = 131, 146, 152, 162, 167, 173; Z1 ab 50 % von 189 = 95
  assert.deepEqual(ranges(friel), [[95, 130], [131, 145], [146, 151], [152, 161], [162, 166], [167, 172], [173, 189]]);
  assert.deepEqual(ranges(frielToGarmin(friel)), [[95, 130], [131, 145], [146, 151], [152, 161], [162, 189]]);
  const withoutMax = heartRateZonesByThreshold(162);
  assert.equal(withoutMax[0].from, null);
  assert.equal(withoutMax[6].to, null);
});

test('Garmin-HF-Zonen: Basis waehlbar, nur moeglich mit den noetigen Werten', () => {
  assert.deepEqual(availableHeartRateBases({ maxHeartRate: 190 }), ['max']);
  assert.deepEqual(availableHeartRateBases({ maxHeartRate: 190, restingHeartRate: 50, thresholdHeartRate: 165 }), ['max', 'reserve', 'threshold']);
  assert.equal(garminHeartRateZones({ basis: 'threshold', maxHeartRate: 190 }), null);
  assert.equal(garminHeartRateZones({ basis: 'reserve', maxHeartRate: 190, restingHeartRate: 50 }).length, 5);
});

test('HF-Eingaben pruefen', () => {
  assert.deepEqual(checkHeartRateInputs({ maxHeartRate: 190, restingHeartRate: 50, thresholdHeartRate: 165 }), []);
  assert.deepEqual(checkHeartRateInputs({ maxHeartRate: 190, thresholdHeartRate: 195 }).map((note) => note.key), ['zones.warn.thresholdAboveMax']);
  assert.deepEqual(checkHeartRateInputs({ maxHeartRate: 300 }).map((note) => note.key), ['zones.err.maxHeartRate']);
  assert.deepEqual(checkHeartRateInputs({ maxHeartRate: 190, restingHeartRate: 10 }).map((note) => note.key), ['zones.err.restingHeartRate']);
});

// ------------------------------------------------------------------ Geraetezonen aus echten Dateien

function firstFitFromZip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let entry = buffer.readUInt32LE(end + 16);
  for (let index = 0; index < buffer.readUInt16LE(end + 10); index++) {
    const method = buffer.readUInt16LE(entry + 10);
    const size = buffer.readUInt32LE(entry + 20);
    const nameLength = buffer.readUInt16LE(entry + 28);
    const local = buffer.readUInt32LE(entry + 42);
    if (/\.fit$/i.test(buffer.toString('utf8', entry + 46, entry + 46 + nameLength))) {
      const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const data = buffer.subarray(dataStart, dataStart + size);
      return method === 8 ? inflateRawSync(data) : data;
    }
    entry += 46 + nameLength + buffer.readUInt16LE(entry + 30) + buffer.readUInt16LE(entry + 32);
  }
  throw new Error('keine FIT-Datei im ZIP');
}

const sample = (name) => fileURLToPath(new URL(`../../fit/${name}`, import.meta.url));

test('Geraetezonen 12.01.2023 (Garmin-Uhr)', { skip: !existsSync(sample('12012023.zip')) && 'fit/12012023.zip fehlt' }, () => {
  const { deviceZones } = readRampActivity(firstFitFromZip(readFileSync(sample('12012023.zip'))));
  assert.deepEqual(deviceZones, {
    maxHeartRate: 189,
    restingHeartRate: null,
    thresholdHeartRate: 162,
    ftp: 225,
    heartRateBasis: 'max',
    heartRateBoundaries: [105, 130, 144, 154, 162, 189],
    powerBoundaries: null,
  });
});

test('Geraetezonen 08.12.2026 (Tacx): nur die FTP aus der Session', { skip: !existsSync(sample('25329653498.zip')) && 'fit/25329653498.zip fehlt' }, () => {
  const { deviceZones } = readRampActivity(firstFitFromZip(readFileSync(sample('25329653498.zip'))));
  assert.equal(deviceZones.ftp, 260);
  assert.equal(deviceZones.maxHeartRate, null);
  assert.equal(deviceZones.heartRateBoundaries, null);
});
