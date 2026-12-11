// Minimaler FIT-Schreiber nur fuer Tests: file_id, record (Zeit, HF, Leistung) und hrv (RR-Intervalle).
// Reicht, um das Einlesen von RR-Daten ohne echte Aufnahme zu pruefen. CRCs bleiben 0 (der Decoder prueft sie nicht).

const FIT_EPOCH_OFFSET = 631065600;

const LOCAL = { fileId: 0, record: 1, hrv: 2 };
const DEFINITIONS = {
  fileId: { global: 0, fields: [[0, 1, 0x00], [1, 2, 0x84], [4, 4, 0x86]] },
  record: { global: 20, fields: [[253, 4, 0x86], [3, 1, 0x02], [7, 2, 0x84]] },
  hrv: { global: 78, fields: [[0, 10, 0x84]] },
};

/**
 * samples: [{ t (s), heartRate, power, rr: [s, ...] }] - rr sind die Schlaege seit dem letzten Messpunkt,
 * die als hrv-Nachrichten (je bis zu 5 Werte) direkt nach dem Messpunkt geschrieben werden.
 */
export function writeFit(samples, { start = new Date('2026-12-08T10:00:00Z') } = {}) {
  const bytes = [];
  const u8 = (value) => bytes.push(value & 0xff);
  const u16 = (value) => {
    u8(value);
    u8(value >> 8);
  };
  const u32 = (value) => {
    u16(value & 0xffff);
    u16(Math.floor(value / 65536));
  };
  const define = (name) => {
    const definition = DEFINITIONS[name];
    u8(0x40 | LOCAL[name]);
    u8(0);
    u8(0);
    u16(definition.global);
    u8(definition.fields.length);
    for (const [number, size, type] of definition.fields) {
      u8(number);
      u8(size);
      u8(type);
    }
  };
  const base = Math.round(start.getTime() / 1000) - FIT_EPOCH_OFFSET;

  for (const name of Object.keys(LOCAL)) {
    define(name);
  }
  u8(LOCAL.fileId);
  u8(4);
  u16(1);
  u32(base);
  for (const sample of samples) {
    u8(LOCAL.record);
    u32(base + sample.t);
    u8(sample.heartRate ?? 0xff);
    u16(sample.power ?? 0xffff);
    const rr = sample.rr ?? [];
    for (let index = 0; index < rr.length; index += 5) {
      u8(LOCAL.hrv);
      for (let slot = 0; slot < 5; slot++) {
        const value = rr[index + slot];
        u16(value === undefined ? 0xffff : Math.round(value * 1000));
      }
    }
  }

  const header = [14, 0x10, 0x34, 0x08];
  const size = bytes.length;
  header.push(size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, (size >> 24) & 0xff);
  header.push(...'.FIT'.split('').map((char) => char.charCodeAt(0)), 0, 0);
  return new Uint8Array([...header, ...bytes, 0, 0]);
}

// Reproduzierbare Normalverteilung (Box-Muller ueber eine LCG).
export function gaussian(seed = 1) {
  let state = seed;
  const uniform = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return (state + 1) / 2147483649;
  };
  return () => Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
}

/**
 * Synthetischer Stufentest 60/20/1 mit RR-Daten: HF steigt mit der Leistung, die RR-Schwankung geht
 * von stark korreliert (AR(1) mit phi nahe 1, alpha1 hoch) zu antikorreliert (phi negativ, alpha1 tief).
 * Fuer Tests der Kette, nicht als physiologisches Modell.
 */
export function syntheticRampSamples({ warmup = 300, stages = 16, lastSeconds = 30, seed = 5 } = {}) {
  const random = gaussian(seed);
  const end = warmup + (stages - 1) * 60 + lastSeconds;
  const samples = [];
  let noise = 0;
  let beatClock = 0;
  for (let t = 0; t < end + 120; t++) {
    const inTest = t >= warmup && t < end;
    const power = t < warmup ? 100 : inTest ? 60 + 20 * Math.floor((t - warmup) / 60) : 0;
    const progress = Math.min(1, Math.max(0, (t - warmup) / (end - warmup)));
    const heartRate = t < warmup ? 110 : inTest ? 110 + 75 * progress : 185 - (t - end) * 0.4;
    const phi = t < warmup ? 0.95 : inTest ? 0.95 - 1.35 * progress : 0.5;
    const rr = [];
    beatClock += 1;
    while (beatClock > 0) {
      noise = phi * noise + random() * 0.012;
      const interval = 60 / heartRate + noise;
      rr.push(interval);
      beatClock -= interval;
    }
    samples.push({ t, heartRate: Math.round(heartRate), power, rr });
  }
  return samples;
}
