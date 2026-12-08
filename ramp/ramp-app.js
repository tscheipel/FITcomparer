/*
 * FITcomparer
 * Copyright (c) 2026 Tobias Scheipel
 * SPDX-License-Identifier: MIT
 * See the LICENSE file in the project root for the full license text.
 */

// Oberflaeche der Stufentest-Seite (ramptest.html). Eigenstaendig: teilt mit der Vergleichs-App nur
// Stil (styles.css) und die ?-Erklaerungen (tooltips.js). Die Rechnung steckt in den reinen Modulen
// models.js, protocol.js, power-analysis.js, detect.js und result.js.

import { gunzipSync, unzipSync } from 'https://esm.sh/fflate@0.8.2';
import { initTooltips, registerHelp } from '../tooltips.js?v=19';
import { COMPLETE_TOLERANCE_SECONDS, DEFAULT_PROTOCOL, MIN_ATTEMPT_SECONDS, detectProtocol, lastStageFromWindow } from './detect.js?v=19';
import { readRampActivity } from './fit-decode.js?v=19';
import { DEFAULT_FTP20_FACTOR, DEFAULT_FTP_FACTOR, FTP_SENSITIVITY_FACTORS, MODEL_VERSION, roundHalfUp } from './models.js?v=19';
import { trailingMeanSeries } from './power-analysis.js?v=19';
import { CUSTOM_PRESET, PRESETS, findPreset, presetFor } from './protocol.js?v=19';
import { HELP_RAMP, LANG, LOCALE, MODEL_DOCS, t } from './ramp-i18n.js?v=19';
import { HEART_RATE_AFTER_SECONDS, buildExport, evaluateParticipant, measureActivity, normalizeFactors } from './result.js?v=19';

const APP_VERSION = new URL(import.meta.url).searchParams.get('v') ?? 'dev';
const TRACK_COLORS = ['#4de1c1', '#78a6ff', '#ff9f5c', '#f4d35e', '#d6a7ff', '#ff8fa3'];
const MIN_PARTICIPANTS = 1;
const MAX_PARTICIPANTS = TRACK_COLORS.length;
const INITIAL_PARTICIPANTS = 2;

const PROTOCOL_FIELDS = ['startPower', 'increment', 'stageSeconds', 'lastStagePower', 'lastStageSeconds'];
const NUMBER_FIELDS = ['weight', ...PROTOCOL_FIELDS];
const WINDOW_FIELDS = ['testStart', 'testEnd'];
const STATUS_FIELDS = [...NUMBER_FIELDS, 'sex', ...WINDOW_FIELDS];

const STORE_ATHLETES = 'fitcomparer-ramp-athletes';
const STORE_SETTINGS = 'fitcomparer-ramp-settings';
const OVERLAY_TAIL_SECONDS = 30;
const OVERLAY_SMOOTHING_SECONDS = 5;
const BASES = ['recommended', 'nominal', 'measured'];
const DECIMAL_SEPARATOR = (0.5).toLocaleString(LOCALE).charAt(1);
const OVERLAY_METRICS = ['power', 'heartRate', 'cadence'];

const state = {
  participants: [],
  nextId: 1,
  settings: { ftpFactor: DEFAULT_FTP_FACTOR, ftp20Factor: DEFAULT_FTP20_FACTOR, basis: 'recommended' },
  factorErrors: [],
  overlayMetric: 'power',
  detailId: null,
  overlayChart: null,
  detailChart: null,
  chartFrame: 0,
};

const $ = (id) => document.getElementById(id);
const el = {
  cards: $('participantCards'),
  add: $('addParticipant'),
  template: $('participantTemplate'),
  ftpFactor: $('ftpFactor'),
  ftp20Factor: $('ftp20Factor'),
  basisSwitch: $('basisSwitch'),
  resultsPanel: $('resultsPanel'),
  resultsTable: $('resultsTable'),
  sensitivityTable: $('sensitivityTable'),
  resultsNote: $('resultsNote'),
  exportCsv: $('exportCsv'),
  exportJson: $('exportJson'),
  chartPanel: $('chartPanel'),
  overlayMetric: $('overlayMetric'),
  overlayChart: $('overlayChart'),
  detailSelect: $('detailParticipant'),
  detailChart: $('detailChart'),
  detailWrap: $('detailWrap'),
  modelDocs: $('modelDocs'),
};

init();

function init() {
  registerHelp(HELP_RAMP);
  initTooltips();
  applyStaticTexts(document);
  restoreSettings();
  buildSettings();
  renderModelDocs();
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => event.preventDefault());
  el.add.addEventListener('click', () => {
    addParticipant();
    refresh();
  });
  el.exportCsv.addEventListener('click', exportCsv);
  el.exportJson.addEventListener('click', exportJson);
  el.detailSelect.addEventListener('change', () => {
    state.detailId = Number(el.detailSelect.value);
    scheduleCharts();
  });
  for (let index = 0; index < INITIAL_PARTICIPANTS; index++) {
    addParticipant();
  }
  refresh();
}

// Texte, die im HTML auf Deutsch stehen, fuer die englische Seite tauschen:
// data-i18n="schluessel" setzt den Text, data-i18n-attr="aria-label:schluessel;title:schluessel" Attribute.
function applyStaticTexts(root) {
  for (const node of root.querySelectorAll('[data-i18n]')) {
    node.textContent = t(node.dataset.i18n);
  }
  for (const node of root.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of node.dataset.i18nAttr.split(';')) {
      const [attribute, key] = pair.split(':');
      node.setAttribute(attribute, t(key));
    }
  }
  for (const template of root.querySelectorAll('template')) {
    applyStaticTexts(template.content);
  }
}

// ------------------------------------------------------------------ Teilnehmer

function pickFreeColor() {
  const used = new Set(state.participants.map((participant) => participant.color));
  return TRACK_COLORS.find((color) => !used.has(color)) ?? TRACK_COLORS[state.participants.length % TRACK_COLORS.length];
}

function defaultValues() {
  const preset = PRESETS[0];
  return {
    weight: null,
    sex: 'unspecified',
    startPower: preset.startPower,
    increment: preset.increment,
    stageSeconds: preset.stageSeconds,
    lastStagePower: null,
    lastStageSeconds: null,
    testStart: null,
    testEnd: null,
  };
}

function addParticipant() {
  if (state.participants.length >= MAX_PARTICIPANTS) {
    return null;
  }
  const participant = {
    id: state.nextId++,
    color: pickFreeColor(),
    name: '',
    file: null,
    detected: {},
    values: defaultValues(),
    restored: false,
    loading: false,
    error: null,
    measured: null,
    result: null,
    el: {},
  };
  state.participants.push(participant);
  buildCard(participant);
  return participant;
}

function removeParticipant(participant) {
  if (state.participants.length <= MIN_PARTICIPANTS) {
    return;
  }
  participant.el.card.remove();
  state.participants.splice(state.participants.indexOf(participant), 1);
  refresh();
}

function participantIndex(participant) {
  return state.participants.indexOf(participant);
}

function displayName(participant) {
  return participant.name.trim() || t('participant.n', { n: participantIndex(participant) + 1 });
}

function buildCard(participant) {
  const card = el.template.content.firstElementChild.cloneNode(true);
  const pick = (role) => card.querySelector(`[data-role="${role}"]`);
  participant.el = { card };
  for (const role of ['kicker', 'name', 'color', 'status', 'remove', 'file', 'meta', 'messages', 'details', 'detailsSummary',
    'facts', 'preset', 'sex', ...NUMBER_FIELDS, ...WINDOW_FIELDS]) {
    participant.el[role] = pick(role);
  }
  participant.el.labels = Object.fromEntries(STATUS_FIELDS.map((field) => [field, card.querySelector(`[data-field="${field}"]`)]));

  if (window.matchMedia('(pointer: coarse)').matches) {
    // Wie in der Vergleichs-App: Touch-Systeme grauen .fit sonst aus.
    participant.el.file.removeAttribute('accept');
  }

  participant.el.preset.innerHTML = [...PRESETS.map((preset) => `<option value="${preset.id}">${preset.id}</option>`),
    `<option value="${CUSTOM_PRESET}">${escapeHtml(t('preset.custom'))}</option>`].join('');
  participant.el.color.value = participant.color;
  writeInputs(participant);
  el.cards.appendChild(card);
  bindCard(participant);
}

function bindCard(participant) {
  const { el: nodes } = participant;
  nodes.remove.addEventListener('click', () => removeParticipant(participant));
  nodes.color.addEventListener('input', () => {
    participant.color = nodes.color.value;
    refresh();
  });
  nodes.name.addEventListener('input', () => {
    participant.name = nodes.name.value;
    rememberAthlete(participant);
    refresh();
  });
  nodes.file.addEventListener('change', () => {
    const file = nodes.file.files?.[0];
    if (file) {
      loadFile(participant, file);
    }
  });
  bindDrop(participant);

  for (const field of NUMBER_FIELDS) {
    nodes[field].addEventListener('input', () => {
      participant.values[field] = readNumber(nodes[field]);
      if (['startPower', 'increment', 'stageSeconds'].includes(field)) {
        nodes.preset.value = presetFor(participant.values);
        applyProtocolToLastStage(participant);
      }
      if (field === 'weight') {
        rememberAthlete(participant);
      }
      refresh();
    });
  }
  nodes.sex.addEventListener('change', () => {
    participant.values.sex = nodes.sex.value;
    rememberAthlete(participant);
    refresh();
  });
  nodes.preset.addEventListener('change', () => {
    const preset = findPreset(nodes.preset.value);
    if (preset) {
      Object.assign(participant.values, { startPower: preset.startPower, increment: preset.increment, stageSeconds: preset.stageSeconds });
      applyProtocolToLastStage(participant);
      writeInputs(participant, ['startPower', 'increment', 'stageSeconds', 'lastStagePower', 'lastStageSeconds']);
    }
    refresh();
  });
  for (const field of WINDOW_FIELDS) {
    nodes[field].addEventListener('change', () => {
      const parsed = parseClock(nodes[field].value);
      if (parsed !== null || nodes[field].value.trim() === '') {
        participant.values[field] = parsed;
        applyWindowToLastStage(participant);
      }
      writeInputs(participant, [field, 'lastStagePower', 'lastStageSeconds']);
      refresh();
    });
    nodes[field].addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        nodes[field].blur();
      }
    });
  }
  // Zuruecksetzen auf den erkannten Wert (Knopf erscheint nur bei geaenderten Feldern).
  nodes.card.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-reset]');
    if (!button) {
      return;
    }
    event.preventDefault();
    const field = button.dataset.reset;
    participant.values[field] = participant.detected[field];
    if (WINDOW_FIELDS.includes(field)) {
      applyWindowToLastStage(participant);
    }
    writeInputs(participant);
    refresh();
  });
}

function bindDrop(participant) {
  const card = participant.el.card;
  let depth = 0;
  card.addEventListener('dragenter', (event) => {
    event.preventDefault();
    depth++;
    card.classList.add('is-dragover');
  });
  card.addEventListener('dragover', (event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  card.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) {
      card.classList.remove('is-dragover');
    }
  });
  card.addEventListener('drop', (event) => {
    event.preventDefault();
    depth = 0;
    card.classList.remove('is-dragover');
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      loadFile(participant, file);
    }
  });
}

/** Werte aus participant.values in die Eingabefelder schreiben (ohne die gerade bearbeiteten). */
function writeInputs(participant, fields = [...NUMBER_FIELDS, ...WINDOW_FIELDS, 'sex']) {
  const { el: nodes, values } = participant;
  for (const field of fields) {
    if (field === 'sex') {
      nodes.sex.value = values.sex;
    } else if (WINDOW_FIELDS.includes(field)) {
      nodes[field].value = Number.isFinite(values[field]) ? formatClock(values[field]) : '';
    } else {
      const value = values[field];
      nodes[field].value = Number.isFinite(value)
        ? String(roundHalfUp(value, field === 'lastStageSeconds' || field === 'weight' ? 1 : 2)).replace('.', DECIMAL_SEPARATOR)
        : '';
    }
  }
  nodes.preset.value = presetFor(values);
  nodes.name.value = participant.name;
}

function readNumber(input) {
  const raw = input.value.trim().replace(',', '.');
  if (raw === '') {
    return null;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : Number.NaN;
}

// ------------------------------------------------------------------ Datei laden

async function loadFile(participant, file) {
  participant.loading = true;
  participant.error = null;
  renderCard(participant);
  try {
    const { name, activity } = await readActivityFile(file);
    // Verraet die Datei kein Protokoll (z. B. Uhr ohne Leistung), gilt das auf der Karte gewaehlte.
    const { startPower, increment, stageSeconds } = participant.values;
    const chosen = [startPower, increment, stageSeconds].every((value) => value > 0) ? { startPower, increment, stageSeconds } : DEFAULT_PROTOCOL;
    const detection = detectProtocol(activity, { fallbackProtocol: chosen });
    participant.file = { name, activity, detection };
    const detected = {
      weight: activity.weightKg,
      sex: activity.sex,
      startPower: detection.protocol?.startPower ?? null,
      increment: detection.protocol?.increment ?? null,
      stageSeconds: detection.protocol?.stageSeconds ?? null,
      lastStagePower: detection.lastStagePower,
      lastStageSeconds: detection.lastStageSeconds,
      testStart: detection.testStart,
      testEnd: detection.testEnd,
    };
    participant.detected = detected;
    const values = participant.values;
    // Erkanntes uebernehmen. Was die Datei nicht hergibt, bleibt wie eingetragen; nur letzte Stufe
    // und Testfenster gehoeren zur Datei und werden bei einer neuen Datei geleert.
    for (const [field, value] of Object.entries(detected)) {
      if (value !== null && value !== undefined) {
        values[field] = value;
      } else if (['lastStagePower', 'lastStageSeconds', ...WINDOW_FIELDS].includes(field)) {
        values[field] = null;
      }
    }

    // Gemerkte Angaben zu genau dieser Aktivitaet (Name, Gewicht, Geschlecht).
    const remembered = readStore(STORE_ATHLETES)?.[activity.fileKey];
    participant.restored = false;
    if (remembered) {
      if (!participant.name.trim() && remembered.name) {
        participant.name = remembered.name;
        participant.restored = true;
      }
      if (Number.isFinite(remembered.weight) && (values.weight === null || values.weight === detected.weight)) {
        values.weight = remembered.weight;
        participant.restored = true;
      }
      if (remembered.sex && remembered.sex !== 'unspecified') {
        values.sex = remembered.sex;
        participant.restored = true;
      }
    }
    if (state.detailId === null || !state.participants.some((entry) => entry.id === state.detailId && entry.file)) {
      state.detailId = participant.id;
    }
  } catch (error) {
    console.error(error);
    participant.error = errorText(error);
  } finally {
    participant.loading = false;
    participant.el.file.value = '';
  }
  writeInputs(participant);
  refresh();
}

function errorText(error) {
  const key = `fileErr.${error.message}`;
  const text = t(key);
  return text === key ? t('fileErr.generic', { message: error.message }) : text;
}

async function readActivityFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const candidates = [];
  if (bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    let entries;
    try {
      entries = unzipSync(bytes, {
        filter: (entry) => !/(^|\/)(__MACOSX\/|\._)/.test(entry.name) && /\.fit(\.gz)?$/i.test(entry.name),
      });
    } catch (error) {
      throw new Error('zip');
    }
    for (const [name, data] of Object.entries(entries)) {
      candidates.push({ name: name.split('/').pop(), bytes: data });
    }
    if (!candidates.length) {
      throw new Error('zipEmpty');
    }
  } else {
    candidates.push({ name: file.name, bytes });
  }

  // Mehrere FIT-Dateien im ZIP: die mit Stufen-Workout bzw. den meisten Leistungswerten.
  let best = null;
  let lastError = null;
  for (const candidate of candidates) {
    try {
      let data = candidate.bytes;
      let name = candidate.name;
      if (data.length > 2 && data[0] === 0x1f && data[1] === 0x8b) {
        data = gunzipSync(data);
        name = name.replace(/\.gz$/i, '');
      }
      const activity = readRampActivity(data);
      const score = (activity.steps.some((step) => step.targetType === 'power') ? 1e7 : 0)
        + activity.records.filter((record) => Number.isFinite(record.power)).length;
      if (!best || score > best.score) {
        best = { name, activity, score };
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (!best) {
    throw lastError?.message === 'not-fit' ? new Error('notFit') : lastError ?? new Error('notFit');
  }
  if (!best.activity.records.length) {
    throw new Error('noRecords');
  }
  return best;
}

// Nach einer Aenderung des Testfensters die letzte Stufe neu ableiten, solange der Nutzer sie nicht
// selbst ueberschrieben hat. Der abgeleitete Wert gilt dann als "aus der Datei".
function applyWindowToLastStage(participant) {
  const { file, values, detected } = participant;
  if (!file) {
    return;
  }
  const untouched = (field) => values[field] === null || values[field] === detected[field];
  if (!untouched('lastStagePower') || !untouched('lastStageSeconds')) {
    return;
  }
  const derived = deriveLastStage(participant);
  if (!derived) {
    return;
  }
  detected.lastStagePower = derived.lastStagePower;
  detected.lastStageSeconds = derived.lastStageSeconds;
  values.lastStagePower = derived.lastStagePower;
  values.lastStageSeconds = derived.lastStageSeconds;
}

// Stammt die letzte Stufe nur aus Testfenster und Protokoll (keine Stufen in der Datei), folgt sie
// einem geaenderten Protokoll.
function applyProtocolToLastStage(participant) {
  if (participant.file && !participant.file.detection.stages.length) {
    applyWindowToLastStage(participant);
    writeInputs(participant, ['lastStagePower', 'lastStageSeconds']);
  }
}

function deriveLastStage(participant) {
  const { file, values } = participant;
  const { testStart, testEnd, stageSeconds, startPower, increment } = values;
  if (!Number.isFinite(testEnd) || !(stageSeconds > 0)) {
    return null;
  }
  const stages = file.detection.stages;
  if (stages.length) {
    let index = -1;
    stages.forEach((stage, position) => {
      if (stage.start < testEnd) {
        index = position;
      }
    });
    if (index < 0) {
      return null;
    }
    const secondsIn = (stage) => Math.min(testEnd - stage.start, stage.duration);
    // Kaum begonnen (z. B. die 0,8-s-Runde nach dem Abbruch): dann zaehlt die Stufe davor, mit
    // ihrer tatsaechlichen Dauer, nicht pauschal als voll absolviert.
    if (secondsIn(stages[index]) < MIN_ATTEMPT_SECONDS && index > 0) {
      index--;
    }
    let seconds = secondsIn(stages[index]);
    if (seconds >= stageSeconds - COMPLETE_TOLERANCE_SECONDS) {
      seconds = stageSeconds;
    }
    return { lastStagePower: stages[index].target, lastStageSeconds: seconds };
  }
  // Ohne Stufen aus der Datei (Runde als Testfenster oder selbst eingetragenes Fenster): exakt aus
  // Fensterlaenge und Protokoll.
  return lastStageFromWindow({ testStart, testEnd, pauses: file.activity.pauses, startPower, increment, stageSeconds });
}

// ------------------------------------------------------------------ Einstellungen

function buildSettings() {
  el.ftpFactor.value = String(state.settings.ftpFactor);
  el.ftp20Factor.value = String(state.settings.ftp20Factor);
  for (const [input, key] of [[el.ftpFactor, 'ftpFactor'], [el.ftp20Factor, 'ftp20Factor']]) {
    input.addEventListener('input', () => {
      state.settings[key] = readNumber(input);
      saveSettings();
      refresh();
    });
  }
  el.basisSwitch.innerHTML = BASES
    .map((basis) => `<button type="button" role="radio" data-basis="${basis}">${escapeHtml(t(`basis.${basis}`))}</button>`)
    .join('');
  el.basisSwitch.addEventListener('click', (event) => {
    const button = event.target.closest('[data-basis]');
    if (button) {
      state.settings.basis = button.dataset.basis;
      saveSettings();
      refresh();
    }
  });
  el.overlayMetric.innerHTML = OVERLAY_METRICS
    .map((metric) => `<button type="button" data-metric="${metric}">${escapeHtml(t(`overlay.${metric}`))}</button>`)
    .join('');
  el.overlayMetric.addEventListener('click', (event) => {
    const button = event.target.closest('[data-metric]');
    if (button) {
      state.overlayMetric = button.dataset.metric;
      scheduleCharts();
      syncSwitches();
    }
  });
}

function syncSwitches() {
  for (const button of el.basisSwitch.querySelectorAll('[data-basis]')) {
    const active = button.dataset.basis === state.settings.basis;
    button.classList.toggle('active', active);
    button.setAttribute('aria-checked', String(active));
  }
  for (const button of el.overlayMetric.querySelectorAll('[data-metric]')) {
    button.classList.toggle('active', button.dataset.metric === state.overlayMetric);
  }
}

function factors() {
  return normalizeFactors(state.settings);
}

// ------------------------------------------------------------------ Speicher (pro Browser)

function readStore(key) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch (error) {
    return null;
  }
}

function writeStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    // Privater Modus oder voller Speicher: dann eben ohne Merken.
  }
}

function rememberAthlete(participant) {
  const key = participant.file?.activity.fileKey;
  if (!key) {
    return;
  }
  const store = readStore(STORE_ATHLETES) ?? {};
  store[key] = {
    name: participant.name.trim(),
    weight: Number.isFinite(participant.values.weight) ? participant.values.weight : null,
    sex: participant.values.sex,
    savedAt: new Date().toISOString(),
  };
  writeStore(STORE_ATHLETES, store);
}

function restoreSettings() {
  const saved = readStore(STORE_SETTINGS);
  if (!saved) {
    return;
  }
  for (const key of ['ftpFactor', 'ftp20Factor']) {
    if (Number.isFinite(saved[key])) {
      state.settings[key] = saved[key];
    }
  }
  if (BASES.includes(saved.basis)) {
    state.settings.basis = saved.basis;
  }
}

function saveSettings() {
  writeStore(STORE_SETTINGS, state.settings);
}

// ------------------------------------------------------------------ Rechnen und Anzeigen

function evaluate(participant) {
  const { values, file } = participant;
  participant.measured = file ? measureActivity(file.activity, { testStart: values.testStart, testEnd: values.testEnd }) : null;
  participant.result = evaluateParticipant({
    startPower: values.startPower,
    increment: values.increment,
    stageSeconds: values.stageSeconds,
    lastStagePower: values.lastStagePower,
    lastStageSeconds: values.lastStageSeconds,
    bodyWeight: values.weight,
    sex: values.sex,
  }, participant.measured, factors());
}

function refresh() {
  state.factorErrors = factors().errors;
  el.ftpFactor.classList.toggle('invalid', state.factorErrors.includes('ftpFactor'));
  el.ftp20Factor.classList.toggle('invalid', state.factorErrors.includes('ftp20Factor'));
  for (const participant of state.participants) {
    evaluate(participant);
    renderCard(participant);
  }
  el.add.disabled = state.participants.length >= MAX_PARTICIPANTS;
  const count = state.participants.length;
  el.cards.style.setProperty('--file-columns', String(count <= 3 ? count : count === 4 ? 2 : 3));
  syncSwitches();
  renderResults();
  scheduleCharts();
}

function hasData(participant) {
  return Boolean(participant.file) || Number.isFinite(participant.values.lastStagePower)
    || Number.isFinite(participant.values.lastStageSeconds);
}

function fieldStatus(participant, field) {
  const detected = participant.detected[field];
  const value = participant.values[field];
  if (participant.file && detected !== null && detected !== undefined) {
    const same = typeof detected === 'number' ? Number.isFinite(value) && Math.abs(value - detected) < 1e-6 : value === detected;
    return same ? 'file' : 'edited';
  }
  return 'manual';
}

function renderCard(participant) {
  const { el: nodes, file } = participant;
  const index = participantIndex(participant);
  nodes.card.style.setProperty('--slot-color', participant.color);
  nodes.color.value = participant.color;
  nodes.kicker.textContent = t('participant.n', { n: index + 1 });
  nodes.name.placeholder = t('participant.n', { n: index + 1 });
  const removable = state.participants.length > MIN_PARTICIPANTS;
  nodes.remove.disabled = !removable;

  nodes.status.textContent = participant.loading ? t('status.loading') : participant.error ? t('status.error')
    : file ? t('status.file') : t('status.manual');
  nodes.meta.textContent = file ? [
    file.name,
    file.activity.startTime.toLocaleString(LOCALE, { dateStyle: 'medium', timeStyle: 'short' }),
    file.detection.workoutName,
  ].filter(Boolean).join(' · ') : t('meta.noFile');

  for (const field of STATUS_FIELDS) {
    const label = nodes.labels[field];
    if (!label) {
      continue;
    }
    const status = fieldStatus(participant, field);
    label.classList.toggle('from-file', status === 'file');
    label.classList.toggle('edited', status === 'edited');
    const marker = label.querySelector('.ramp-field-status') ?? label.querySelector('span').appendChild(
      Object.assign(document.createElement('span'), { className: 'ramp-field-status' }));
    marker.innerHTML = status === 'file' ? `<em>${escapeHtml(t('field.fromFile'))}</em>`
      : status === 'edited' ? `<em>${escapeHtml(t('field.edited'))}</em> <button type="button" class="ramp-reset" data-reset="${field}" title="${
        escapeHtml(t('field.reset'))}" aria-label="${escapeHtml(t('field.reset'))}">↺</button>` : '';
  }

  renderMessages(participant);
  renderFacts(participant);
}

function messageText({ key, params = {} }) {
  const formatted = { ...params };
  if (params.field) {
    formatted.field = t(`field.${params.field}`);
  }
  for (const name of ['lap', 'load']) {
    if (Number.isFinite(params[name])) {
      formatted[name] = formatNumber(params[name], 1);
    }
  }
  if (Number.isFinite(params.duration)) {
    formatted.duration = formatClock(params.duration);
  }
  return t(key, formatted);
}

function renderMessages(participant) {
  const items = [];
  const { result, file, values } = participant;
  if (participant.error) {
    items.push({ type: 'error', text: participant.error });
  }
  if (!file && !hasData(participant) && !participant.loading && !participant.error) {
    items.push({ type: 'info', text: t('info.empty') });
  } else if (result) {
    const showMissing = file || Number.isFinite(values.lastStagePower) || Number.isFinite(values.lastStageSeconds);
    for (const error of result.errors) {
      if (error.key !== 'err.missing' || showMissing) {
        items.push({ type: 'error', text: messageText(error) });
      }
    }
    for (const warning of [...(file?.detection.warnings ?? []), ...result.warnings]) {
      items.push({ type: warning.level ?? 'warn', text: messageText(warning) });
    }
    if (file && participant.measured && !participant.measured.hasHeartRate) {
      items.push({ type: 'info', text: t('info.noHeartRate') });
    }
  }
  if (participant.restored) {
    items.push({ type: 'info', text: t('info.restored') });
  }
  participant.el.messages.innerHTML = items
    .map((item) => `<li class="${item.type}">${escapeHtml(item.text)}</li>`)
    .join('');
}

function renderFacts(participant) {
  const { file, measured } = participant;
  participant.el.details.classList.toggle('hidden', !file);
  if (!file) {
    return;
  }
  const { detection, activity } = file;
  const window = measured?.window;
  participant.el.detailsSummary.textContent = window
    ? t('facts.summary', { start: formatClock(window.start), end: formatClock(window.end), duration: formatDuration(window.end - window.start) })
    : t('facts.summaryNoWindow');

  const watts = (value, decimals = 0) => (Number.isFinite(value) ? `${formatNumber(value, decimals)} W` : '—');
  const rows = [
    [t('facts.source'), t(`source.${detection.source}`) + (detection.unit ? ` (${t(`unit.${detection.unit}`)})` : '')],
    [t('facts.workout'), detection.workoutName ?? '—'],
    [t('facts.duration'), window ? formatDuration(window.end - window.start) : '—'],
    [t('facts.stages'), detection.stages.length ? String(detection.stages.filter((stage) => stage.complete).length) : '—'],
    [t('facts.lastCompleted'), detection.lastCompleted
      ? `${watts(detection.lastCompleted.target)} / ${watts(detection.lastCompleted.avgPower, 1)}` : '—'],
    [t('facts.lastStarted'), detection.lastStarted
      ? `${watts(detection.lastStarted.target)} / ${watts(detection.lastStarted.avgPower, 1)} · ${formatNumber(detection.lastStarted.seconds, 1)} s`
      : '—'],
    [t('facts.lapEnd'), Number.isFinite(detection.lapEnd) ? formatClock(detection.lapEnd) : '—'],
    [t('facts.p60'), measured?.p60 ? `${watts(measured.p60.value, 1)} (${formatClock(measured.p60.start)}–${formatClock(measured.p60.end)})` : '—'],
    [t('facts.p300'), measured?.p300 ? watts(measured.p300.value, 1) : '—'],
    [t('facts.maxPower'), measured ? `${watts(measured.maxPower)}${Number.isFinite(measured.deviceMaxPower) && measured.deviceMaxPower !== measured.maxPower
      ? ` · ${t('facts.deviceMax', { value: watts(measured.deviceMaxPower) })}` : ''}` : '—'],
    [t('facts.maxHeartRate', { seconds: HEART_RATE_AFTER_SECONDS }), Number.isFinite(measured?.maxHeartRate) ? `${measured.maxHeartRate} bpm` : '—'],
    [t('facts.maxCadence'), Number.isFinite(measured?.maxCadence) ? `${measured.maxCadence} rpm` : '—'],
    [t('facts.weight'), Number.isFinite(activity.weightKg) ? `${formatNumber(activity.weightKg, 1)} kg` : t('facts.notInFile')],
  ];
  participant.el.facts.innerHTML = rows
    .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`)
    .join('');
  if (document.activeElement !== participant.el.testStart && document.activeElement !== participant.el.testEnd) {
    writeInputs(participant, WINDOW_FIELDS);
  }
}

// ------------------------------------------------------------------ Ergebnistabelle

// Welche Leistungsbasis eine Spalte fuer FTP bzw. VO2max nutzt. "Empfohlen" folgt Spez. Abschnitt 6:
// FTP aus P60, wenn eine Datei da ist, sonst aus der MAP; VO2max immer aus der MAP.
function basisFor(participant, kind) {
  const { result } = participant;
  const basis = state.settings.basis;
  const wantsMeasured = kind === 'ftp' ? basis !== 'nominal' : basis === 'measured';
  if (wantsMeasured && result.measured) {
    return { values: result.measured, tag: 'P60', fallback: false };
  }
  if (result.nominal) {
    return { values: result.nominal, tag: 'MAP', fallback: wantsMeasured && basis === 'measured' };
  }
  return null;
}

function tagHtml(basis) {
  return basis ? ` <span class="ramp-tag${basis.fallback ? ' fallback' : ''}" title="${escapeHtml(t(`tag.${basis.tag}`))}">${basis.tag}</span>` : '';
}

// Zellen tragen Zahl, Basis-Kuerzel und Unterzeile; die Einheit kommt beim Zeichnen aus der Zeile.
function numberCell(value, decimals, { sub = '', basis = null, signed = false } = {}) {
  if (!Number.isFinite(value)) {
    return { value: null };
  }
  return { value: roundHalfUp(value, decimals), text: `${signed && value > 0 ? '+' : ''}${formatNumber(value, decimals)}`, basis, sub };
}

function textCell(text) {
  return text ? { value: text, text } : { value: null };
}

function cellHtml(cell, unit) {
  if (cell.value === null) {
    return '—';
  }
  return `${escapeHtml(unit ? `${cell.text} ${unit}` : cell.text)}${tagHtml(cell.basis)}${
    cell.sub ? `<small class="ramp-sub">${escapeHtml(cell.sub)}</small>` : ''}`;
}

function protocolLabel(values) {
  const { startPower, increment, stageSeconds } = values;
  if (![startPower, increment, stageSeconds].every(Number.isFinite)) {
    return null;
  }
  return `${formatNumber(startPower, 0)}/${formatNumber(increment, 0)}/${formatNumber(stageSeconds / 60, stageSeconds % 60 ? 2 : 0)}`;
}

function buildRows(columns) {
  const rows = [];
  const section = (key) => rows.push({ section: t(key) });
  const row = (id, label, unit, cell, csvDecimals = null) => rows.push({ id, label, unit, cells: columns.map(cell), csvDecimals });

  section('sec.power');
  row('map', t('row.map'), 'W', (p) => numberCell(p.result.map, 1));
  row('mapPerKg', t('row.mapPerKg'), 'W/kg', (p) => numberCell(p.result.nominal?.perKg, 2));
  row('p60', t('row.p60'), 'W', (p) => numberCell(p.result.p60, 1));
  row('p60PerKg', t('row.p60PerKg'), 'W/kg', (p) => numberCell(p.result.measured?.perKg, 2));
  row('deviation', t('row.deviation'), 'W', (p) => numberCell(p.result.deviation?.watts, 1, {
    signed: true, sub: p.result.deviation ? `${p.result.deviation.percent > 0 ? '+' : ''}${formatNumber(p.result.deviation.percent, 1)} %` : '',
  }));
  row('deviationPercent', t('row.deviationPercent'), '%', (p) => numberCell(p.result.deviation?.percent, 1, { signed: true }));
  row('p300', t('row.p300'), 'W', (p) => numberCell(p.result.p300, 0));
  row('maxPower', t('row.maxPower'), 'W', (p) => numberCell(p.measured?.maxPower, 0));

  section('sec.ftp');
  row('ftp', t('row.ftp'), 'W', (p) => {
    const basis = basisFor(p, 'ftp');
    return numberCell(basis?.values.ftp, 0, { basis });
  });
  row('ftpPerKg', t('row.ftpPerKg'), 'W/kg', (p) => {
    const basis = basisFor(p, 'ftp');
    return numberCell(basis?.values.ftpPerKg, 2, { basis });
  });
  row('ftp20', t('row.ftp20'), 'W', (p) => {
    const basis = basisFor(p, 'ftp');
    return numberCell(basis?.values.ftp20, 0, { basis });
  });

  section('sec.vo2');
  for (const model of ['hawleyNoakes', 'acsm', 'friend', 'jurov']) {
    row(`vo2.${model}`, t(`model.${model}`), 'ml/kg/min', (p) => {
      const basis = basisFor(p, 'vo2');
      const estimate = basis?.values.vo2[model];
      const variant = model === 'jurov' && estimate ? ` · ${t(`jurov.${estimate.variant}`)}` : '';
      return numberCell(estimate?.relative, 1, {
        basis,
        sub: Number.isFinite(estimate?.absolute) ? `${formatNumber(estimate.absolute, 2)} l/min${variant}` : variant.replace(' · ', ''),
      });
    });
    row(`vo2abs.${model}`, `${t(`model.${model}`)} (${t('row.absolute')})`, 'l/min', (p) => {
      const estimate = basisFor(p, 'vo2')?.values.vo2[model];
      return numberCell(estimate?.absolute, 2);
    });
  }
  row('vo2Spread', t('row.vo2Spread'), 'ml/kg/min', (p) => {
    const spread = basisFor(p, 'vo2')?.values.vo2Spread;
    if (!spread) {
      return { value: null };
    }
    const text = `${formatNumber(spread.min, 1)}–${formatNumber(spread.max, 1)}`;
    return { value: text, text, sub: t('row.spreadWidth', { value: formatNumber(spread.spread, 1) }) };
  });

  section('sec.test');
  row('protocol', t('row.protocol'), '', (p) => textCell(protocolLabel(p.values)));
  row('rampRate', t('row.rampRate'), 'W/min', (p) => numberCell(p.result.rampRate, Number.isInteger(p.result.rampRate) ? 0 : 1));
  row('completedStages', t('row.completedStages'), '', (p) => numberCell(p.result.completedStages, 0));
  row('lastStage', t('row.lastStage'), '', (p) => textCell(Number.isFinite(p.values.lastStagePower) && Number.isFinite(p.values.lastStageSeconds)
    ? `${formatNumber(p.values.lastStagePower, 0)} W · ${formatNumber(p.values.lastStageSeconds, 1)} s` : null));
  row('testDuration', t('row.testDuration'), '', (p) => textCell(Number.isFinite(p.result.testDuration) ? formatDuration(p.result.testDuration) : null));
  row('weight', t('row.weight'), 'kg', (p) => numberCell(p.result.bodyWeight, 1));
  row('maxHeartRate', t('row.maxHeartRate'), 'bpm', (p) => numberCell(p.measured?.maxHeartRate, 0));
  row('maxCadence', t('row.maxCadence'), 'rpm', (p) => numberCell(p.measured?.maxCadence, 0));
  return rows;
}

// In der Tabelle stecken absolute VO2-Werte und die Prozent-Abweichung als Unterzeile in der
// Hauptzeile; als eigene Zeilen gibt es sie nur im CSV.
const CSV_ONLY_ROWS = (id) => id === 'deviationPercent' || id.startsWith('vo2abs.');

function renderResults() {
  const columns = state.participants.filter(hasData);
  el.resultsPanel.classList.toggle('hidden', !columns.length);
  if (!columns.length) {
    return;
  }
  const header = columns.map((participant) => {
    const blocked = participant.result.errors.length && participant.result.map === null;
    return `<th scope="col" style="color: ${participant.color}">${escapeHtml(displayName(participant))}${
      blocked ? ` <span class="ramp-warn-dot" title="${escapeHtml(t('table.hasErrors'))}">!</span>` : ''}</th>`;
  }).join('');
  const body = buildRows(columns)
    .filter((row) => row.section || !CSV_ONLY_ROWS(row.id))
    .map((row) => (row.section
      ? `<tr class="ramp-section"><th scope="rowgroup" colspan="${columns.length + 1}">${escapeHtml(row.section)}</th></tr>`
      : `<tr><th scope="row">${escapeHtml(row.label)}</th>${row.cells.map((cell) => `<td>${cellHtml(cell, row.unit)}</td>`).join('')}</tr>`))
    .join('');
  el.resultsTable.innerHTML = `<table class="comparison-table ramp-table">
    <thead><tr><th scope="col">${escapeHtml(t('table.metric'))}</th>${header}</tr></thead>
    <tbody>${body}</tbody></table>`;

  const ftpFactor = factors().ftpFactor;
  const sensitivity = FTP_SENSITIVITY_FACTORS.map((factor, index) => {
    const cells = columns.map((participant) => {
      const basis = basisFor(participant, 'ftp');
      const entry = basis?.values.sensitivity[index];
      return numberCell(entry?.ftp, 0, { basis, sub: Number.isFinite(entry?.ftpPerKg) ? `${formatNumber(entry.ftpPerKg, 2)} W/kg` : '' });
    });
    const current = Math.abs(factor - ftpFactor) < 1e-9 ? ' class="ramp-current"' : '';
    return `<tr${current}><th scope="row">${formatNumber(factor, 2)}</th>${cells.map((cell) => `<td>${cellHtml(cell, 'W')}</td>`).join('')}</tr>`;
  }).join('');
  el.sensitivityTable.innerHTML = `<table class="comparison-table ramp-table">
    <thead><tr><th scope="col">${escapeHtml(t('table.factor'))}</th>${columns.map((participant) =>
    `<th scope="col" style="color: ${participant.color}">${escapeHtml(displayName(participant))}</th>`).join('')}</tr></thead>
    <tbody>${sensitivity}</tbody></table>`;

  const notes = [t('note.estimates', { ftp: formatNumber(ftpFactor, 2), ftp20: formatNumber(factors().ftp20Factor, 2) }), t(`note.basis.${state.settings.basis}`)];
  if (state.factorErrors.length) {
    notes.unshift(t('note.factorInvalid'));
  }
  if (columns.some((participant) => basisFor(participant, 'vo2')?.fallback || basisFor(participant, 'ftp')?.fallback)) {
    notes.push(t('note.fallback'));
  }
  el.resultsNote.innerHTML = notes.map((note) => `<span>${escapeHtml(note)}</span>`).join(' ');
}

// ------------------------------------------------------------------ Diagramme

const markerPlugin = {
  id: 'rampMarkers',
  beforeDatasetsDraw(chart, args, options) {
    const { ctx, chartArea, scales } = chart;
    for (const band of options.bands ?? []) {
      const left = Math.max(chartArea.left, scales.x.getPixelForValue(band.from));
      const right = Math.min(chartArea.right, scales.x.getPixelForValue(band.to));
      if (right > left) {
        ctx.save();
        ctx.fillStyle = band.color;
        ctx.fillRect(left, chartArea.top, right - left, chartArea.bottom - chartArea.top);
        ctx.restore();
      }
    }
  },
  afterDatasetsDraw(chart, args, options) {
    const { ctx, chartArea, scales } = chart;
    (options.lines ?? []).forEach((line, index) => {
      const x = scales.x.getPixelForValue(line.x);
      if (x < chartArea.left || x > chartArea.right) {
        return;
      }
      ctx.save();
      ctx.strokeStyle = line.color;
      ctx.lineWidth = 1.5;
      ctx.setLineDash(line.dash ?? [5, 4]);
      ctx.beginPath();
      ctx.moveTo(x, chartArea.top);
      ctx.lineTo(x, chartArea.bottom);
      ctx.stroke();
      if (line.label) {
        ctx.setLineDash([]);
        ctx.fillStyle = line.color;
        ctx.font = '12px "IBM Plex Sans", system-ui, sans-serif';
        ctx.textAlign = x > chartArea.right - 140 ? 'right' : 'left';
        ctx.fillText(line.label, x + (ctx.textAlign === 'right' ? -6 : 6), chartArea.top + 14 + (index % 3) * 15);
      }
      ctx.restore();
    });
  },
};

function baseChartOptions(yTitle) {
  const axis = (title) => ({
    grid: { color: 'rgba(255, 255, 255, 0.08)' },
    ticks: { color: '#9fb1c9' },
    title: { display: Boolean(title), text: title, color: '#9fb1c9' },
  });
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    parsing: false,
    normalized: true,
    interaction: { mode: 'nearest', axis: 'x', intersect: false },
    plugins: {
      legend: { labels: { color: '#eff5ff', usePointStyle: true, boxHeight: 6 } },
      tooltip: {
        callbacks: {
          title: (items) => formatSignedDuration(items[0]?.parsed?.x ?? 0),
          label: (item) => `${item.dataset.label}: ${Number.isFinite(item.parsed.y) ? formatNumber(item.parsed.y, item.dataset.decimals ?? 0) : '—'}`,
        },
      },
      rampMarkers: { lines: [], bands: [] },
    },
    scales: {
      x: { ...axis(t('axis.time')), type: 'linear', ticks: { color: '#9fb1c9', callback: (value) => formatSignedDuration(Number(value)) } },
      y: axis(yTitle),
    },
  };
}

function scheduleCharts() {
  cancelAnimationFrame(state.chartFrame);
  state.chartFrame = requestAnimationFrame(renderCharts);
}

function renderCharts() {
  const withFile = state.participants.filter((participant) => participant.file);
  const plottable = state.participants.filter((participant) => participant.file || participant.result?.map !== null);
  el.chartPanel.classList.toggle('hidden', !plottable.length || typeof Chart === 'undefined');
  if (!plottable.length || typeof Chart === 'undefined') {
    return;
  }
  renderOverlay(plottable);

  el.detailWrap.classList.toggle('hidden', !withFile.length);
  el.detailSelect.innerHTML = withFile
    .map((participant) => `<option value="${participant.id}">${escapeHtml(displayName(participant))}</option>`).join('');
  if (!withFile.some((participant) => participant.id === state.detailId)) {
    state.detailId = withFile[0]?.id ?? null;
  }
  if (state.detailId !== null) {
    el.detailSelect.value = String(state.detailId);
    renderDetail(withFile.find((participant) => participant.id === state.detailId));
  }
}

function testWindow(participant) {
  const window = participant.measured?.window;
  return window ? window : null;
}

// Treppe der Sollleistung von 0 s bis zum Abbruch (aus dem Protokoll).
function targetSteps(values, offset = 0) {
  const { startPower, increment, stageSeconds, lastStagePower, lastStageSeconds } = values;
  if (![startPower, increment, stageSeconds, lastStagePower, lastStageSeconds].every(Number.isFinite) || increment <= 0) {
    return [];
  }
  const stages = Math.round((lastStagePower - startPower) / increment);
  const points = [];
  for (let stage = 0; stage <= stages; stage++) {
    points.push({ x: offset + stage * stageSeconds, y: startPower + stage * increment });
  }
  points.push({ x: offset + stages * stageSeconds + lastStageSeconds, y: lastStagePower });
  return points;
}

function renderOverlay(participants) {
  const metric = state.overlayMetric;
  const datasets = [];
  const lines = [];
  for (const participant of participants) {
    const window = testWindow(participant);
    const label = displayName(participant);
    // Ohne Leistungsdaten (z. B. Uhr allein) zeigt die Leistungsansicht die Soll-Treppe wie bei manueller Eingabe.
    const measuredPower = participant.file && window && (metric !== 'power' || participant.measured?.hasPower);
    if (measuredPower) {
      const { records, pauses } = participant.file.activity;
      const to = window.end + OVERLAY_TAIL_SECONDS;
      const data = metric === 'power'
        ? trailingMeanSeries(records, OVERLAY_SMOOTHING_SECONDS, { from: window.start, to, pauses })
        : records.filter((record) => record.t >= window.start && record.t <= to).map((record) => ({ x: record.t, y: record[metric] }));
      datasets.push({
        label,
        data: data.map((point) => ({ x: point.x - window.start, y: point.y })),
        borderColor: participant.color,
        backgroundColor: participant.color,
        borderWidth: 1.8,
        pointRadius: 0,
        spanGaps: false,
      });
      lines.push({ x: window.end - window.start, color: participant.color });
    } else if (metric === 'power') {
      const steps = targetSteps(participant.values);
      if (steps.length) {
        datasets.push({
          label: `${label} (${t('overlay.nominal')})`,
          data: steps,
          stepped: 'before',
          borderColor: participant.color,
          backgroundColor: participant.color,
          borderDash: [6, 4],
          borderWidth: 1.6,
          pointRadius: 0,
        });
        lines.push({ x: steps[steps.length - 1].x, color: participant.color });
      }
    }
  }

  const yTitle = t(`overlay.axis.${metric}`);
  if (!state.overlayChart) {
    state.overlayChart = new Chart(el.overlayChart, { type: 'line', data: { datasets }, options: baseChartOptions(yTitle), plugins: [markerPlugin] });
  } else {
    state.overlayChart.data.datasets = datasets;
    state.overlayChart.options.scales.y.title.text = yTitle;
  }
  state.overlayChart.options.plugins.rampMarkers.lines = lines;
  state.overlayChart.update('none');
}

function renderDetail(participant) {
  if (!participant) {
    return;
  }
  const { activity, detection } = participant.file;
  const { records, pauses } = activity;
  const window = testWindow(participant);
  const origin = window ? window.start : 0;
  const shift = (points) => points.map((point) => ({ x: point.x - origin, y: point.y }));
  const sampleSeries = (key) => records.map((record) => ({ x: record.t - origin, y: record[key] }));

  const targetPoints = detection.stages.length
    ? (() => {
      const attempted = detection.stages.filter((stage) => stage.attempted);
      const points = attempted.map((stage) => ({ x: stage.start - origin, y: stage.target }));
      if (window && attempted.length) {
        points.push({ x: window.end - origin, y: attempted[attempted.length - 1].target });
      }
      return points;
    })()
    : window ? targetSteps(participant.values, 0) : [];

  const color = participant.color;
  const datasets = [
    { label: t('detail.target'), data: targetPoints, stepped: 'before', borderColor: '#ffffff', borderDash: [4, 4], borderWidth: 1.4, pointRadius: 0, yAxisID: 'y' },
    { label: t('detail.power'), data: sampleSeries('power'), borderColor: hexAlpha(color, 0.45), backgroundColor: color, borderWidth: 1, pointRadius: 0, yAxisID: 'y' },
    { label: t('detail.p60'), data: shift(trailingMeanSeries(records, 60, { pauses })), borderColor: color, backgroundColor: color, borderWidth: 2.2, pointRadius: 0, yAxisID: 'y', decimals: 1 },
    { label: t('detail.p300'), data: shift(trailingMeanSeries(records, 300, { pauses })), borderColor: '#f4d35e', backgroundColor: '#f4d35e', borderWidth: 2, pointRadius: 0, yAxisID: 'y', decimals: 1 },
    { label: t('detail.heartRate'), data: sampleSeries('heartRate'), borderColor: '#ff8fa3', backgroundColor: '#ff8fa3', borderWidth: 1.4, pointRadius: 0, yAxisID: 'y1' },
    { label: t('detail.cadence'), data: sampleSeries('cadence'), borderColor: '#9fb1c9', backgroundColor: '#9fb1c9', borderWidth: 1, pointRadius: 0, yAxisID: 'y1', hidden: true },
  ];

  const lines = [];
  const bands = [];
  if (window) {
    bands.push({ from: 0, to: window.end - origin, color: 'rgba(77, 225, 193, 0.06)' });
    lines.push({ x: 0, color: '#9fb1c9', label: t('detail.start') });
    const { lastStageSeconds, stageSeconds } = participant.values;
    if (Number.isFinite(lastStageSeconds) && lastStageSeconds < stageSeconds) {
      lines.push({ x: window.end - origin - lastStageSeconds, color: '#9fb1c9', label: t('detail.lastComplete') });
    }
    lines.push({ x: window.end - origin, color: '#ff9f5c', label: t('detail.end'), dash: [] });
  }

  if (!state.detailChart) {
    const options = baseChartOptions(t('detail.axisPower'));
    options.scales.y1 = { position: 'right', grid: { drawOnChartArea: false }, ticks: { color: '#9fb1c9' },
      title: { display: true, text: t('detail.axisRight'), color: '#9fb1c9' } };
    state.detailChart = new Chart(el.detailChart, { type: 'line', data: { datasets }, options, plugins: [markerPlugin] });
  } else {
    // Ein-/ausgeblendete Kurven (Legende) beim Neuzeichnen beibehalten.
    const hidden = state.detailChart.data.datasets.map((dataset, index) => !state.detailChart.isDatasetVisible(index));
    datasets.forEach((dataset, index) => {
      dataset.hidden = hidden[index] ?? dataset.hidden;
    });
    state.detailChart.data.datasets = datasets;
  }
  state.detailChart.options.plugins.rampMarkers.lines = lines;
  state.detailChart.options.plugins.rampMarkers.bands = bands;
  state.detailChart.update('none');
}

function hexAlpha(hex, alpha) {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

// ------------------------------------------------------------------ Modelle und Quellen

function renderModelDocs() {
  const docs = MODEL_DOCS[LANG];
  el.modelDocs.innerHTML = `
    <div class="ramp-model-grid">${docs.models.map((model) => `
      <article class="ramp-model">
        <h3>${escapeHtml(model.title)}</h3>
        <code>${escapeHtml(model.formula)}</code>
        <dl>
          ${model.rows.map(([label, text]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(text)}</dd>`).join('')}
        </dl>
        <p class="ramp-model-source">${model.sources.map((source) =>
    `<a href="${escapeHtml(source.url)}" rel="noopener" target="_blank">${escapeHtml(source.label)}</a>`).join(' · ')}</p>
      </article>`).join('')}
    </div>
    <p class="ramp-disclaimer">${escapeHtml(docs.disclaimer)} ${escapeHtml(t('docs.version', { version: MODEL_VERSION }))}</p>`;
}

// ------------------------------------------------------------------ Export

function exportColumns() {
  return state.participants.filter(hasData);
}

function exportCsv() {
  const columns = exportColumns();
  if (!columns.length) {
    return;
  }
  const separator = LANG === 'de' ? ';' : ',';
  const decimalComma = LANG === 'de';
  const cellText = (value) => {
    if (value === null || value === undefined) {
      return '';
    }
    const text = typeof value === 'number' ? (decimalComma ? String(value).replace('.', ',') : String(value)) : String(value);
    return text.includes(separator) || /["\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const line = (cells) => cells.map(cellText).join(separator);

  const lines = [
    line([t('csv.title')]),
    line([t('csv.exportedAt'), new Date().toISOString()]),
    line([t('csv.appVersion'), APP_VERSION, t('csv.modelVersion'), MODEL_VERSION]),
    line(['K_FTP', factors().ftpFactor, 'K_20min', factors().ftp20Factor, t('csv.basis'), t(`basis.${state.settings.basis}`)]),
    '',
    line([t('table.metric'), t('csv.unit'), ...columns.map(displayName)]),
    line([t('csv.file'), '', ...columns.map((participant) => participant.file?.name ?? t('csv.manual'))]),
    ...PROTOCOL_FIELDS.map((field) => line([t(`field.${field}`), field.endsWith('Seconds') ? 's' : 'W',
      ...columns.map((participant) => participant.values[field])])),
    line([t('field.weight'), 'kg', ...columns.map((participant) => participant.values.weight)]),
    line([t('field.sex'), '', ...columns.map((participant) => t(`sex.${participant.values.sex}`))]),
    line([t('field.testStart'), 's', ...columns.map((participant) => participant.measured?.window ? roundHalfUp(participant.measured.window.start, 1) : null)]),
    line([t('field.testEnd'), 's', ...columns.map((participant) => participant.measured?.window ? roundHalfUp(participant.measured.window.end, 1) : null)]),
  ];
  for (const row of buildRows(columns)) {
    if (row.section) {
      lines.push(line([row.section]));
    } else {
      const basisNote = row.id.startsWith('ftp') ? (participant) => basisFor(participant, 'ftp')?.tag
        : row.id.startsWith('vo2') ? (participant) => basisFor(participant, 'vo2')?.tag : null;
      lines.push(line([row.label + (basisNote ? ` [${t('csv.basisPerColumn')}: ${columns.map(basisNote).map((tag) => tag ?? '—').join('/')}]` : ''),
        row.unit, ...row.cells.map((cell) => cell.value)]));
    }
  }
  FTP_SENSITIVITY_FACTORS.forEach((factor, index) => {
    lines.push(line([`${t('csv.sensitivity')} ${formatNumber(factor, 2)}`, 'W',
      ...columns.map((participant) => {
        const value = basisFor(participant, 'ftp')?.values.sensitivity[index].ftp;
        return Number.isFinite(value) ? roundHalfUp(value, 0) : null;
      })]));
  });
  download(`﻿${lines.join('\r\n')}\r\n`, 'text/csv;charset=utf-8', `${t('csv.fileName')}-${dateStamp()}.csv`);
}

function exportJson() {
  const columns = exportColumns();
  if (!columns.length) {
    return;
  }
  const data = buildExport({
    appVersion: APP_VERSION,
    factors: factors(),
    basis: state.settings.basis,
    participants: columns.map((participant) => ({
      name: displayName(participant),
      file: participant.file ? {
        name: participant.file.name,
        startTime: participant.file.activity.startTime.toISOString(),
        workout: participant.file.detection.workoutName,
      } : null,
      inputs: { ...participant.values },
      inputSources: Object.fromEntries(STATUS_FIELDS.map((field) => [field, fieldStatus(participant, field)])),
      detection: participant.file ? (({ stages, ...rest }) => ({ ...rest, stageCount: stages.length }))(participant.file.detection) : null,
      measured: participant.measured,
      result: {
        ...participant.result,
        ftpBasis: basisFor(participant, 'ftp')?.tag ?? null,
        vo2Basis: basisFor(participant, 'vo2')?.tag ?? null,
      },
    })),
  });
  download(JSON.stringify(data, null, 2), 'application/json', `${t('csv.fileName')}-${dateStamp()}.json`);
}

function download(content, type, fileName) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = Object.assign(document.createElement('a'), { href: url, download: fileName });
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function dateStamp() {
  return new Date().toISOString().slice(0, 10);
}

// ------------------------------------------------------------------ Formatierung

function formatNumber(value, decimals = 0) {
  const rounded = roundHalfUp(value, decimals);
  // Typografisches Minus statt Bindestrich; -0,0 nach dem Runden ohne Vorzeichen.
  return (rounded === 0 ? 0 : rounded)
    .toLocaleString(LOCALE, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
    .replace(/^-/, '−');
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

function formatSignedDuration(seconds) {
  return seconds < 0 ? `−${formatDuration(-seconds)}` : formatDuration(seconds);
}

/** Zeit in der Datei: m:ss, mit Zehntel, wenn sie nicht ganzzahlig ist. */
function formatClock(seconds) {
  const tenths = roundHalfUp(seconds, 1);
  const whole = Math.floor(tenths);
  const fraction = Math.round((tenths - whole) * 10);
  return formatDuration(whole) + (fraction ? `${DECIMAL_SEPARATOR}${fraction}` : '');
}

/** "22:35", "22:35,4", "1:02:03" oder Sekunden ("1355") -> Sekunden; sonst null. */
function parseClock(text) {
  const trimmed = text.trim().replace(',', '.');
  if (!trimmed) {
    return null;
  }
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  const match = /^(?:(\d+):)?(\d{1,3}):(\d{1,2}(?:\.\d+)?)$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const [, hours, minutes, seconds] = match;
  return Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
