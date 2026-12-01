// ArduPilot Log Viewer: page logic. Parsing happens in parser.js (a Web Worker).
'use strict';

const $ = (s) => document.querySelector(s);
const COLORS = ['#4e79a7', '#f28e2b', '#e15759', '#59a14f', '#b07aa1', '#edc948', '#76b7b2', '#ff9da7'];
const MAX_POINTS = 120000;        // per series, after decimation
const SYNC = uPlot.sync('log');   // shared cursor across every chart

let log = null;                   // { tables, t0, params, modes, fileName, fileSize }
const charts = [];                // live uPlot instances, for resizing

// ---------- file loading ----------

const drop = $('#drop');
$('#file').addEventListener('change', (e) => e.target.files[0] && load(e.target.files[0]));
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault(); drop.classList.remove('over');
  if (e.dataTransfer.files[0]) load(e.dataTransfer.files[0]);
});

function load(file) {
  $('#error').hidden = true;
  const bar = $('#progress');
  bar.hidden = false; bar.value = 0;
  $('#dropText').textContent = `Reading ${file.name}…`;
  file.arrayBuffer().then((buf) => {
    const worker = new Worker('parser.js?v=8');
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.progress !== undefined) { bar.value = m.progress; return; }
      worker.terminate();
      bar.hidden = true;
      if (m.error) return fail(`Could not read this log: ${m.error}`);
      if (!Object.keys(m.tables).length) return fail('No ArduPilot DataFlash records found. Is this a .bin log?');
      $('#dropText').innerHTML = `<strong>${esc(file.name)}</strong> loaded. Choose another log to replace it.`;
      drop.classList.add('loaded');
      show(m.tables, file);
    };
    worker.postMessage(buf, [buf]);
  }).catch((err) => fail(String(err)));
}

function fail(msg) {
  $('#progress').hidden = true;
  $('#dropText').innerHTML = '<strong>Choose a .bin log</strong> or drop it here';
  $('#error').textContent = msg; $('#error').hidden = false;
}

// ---------- log helpers ----------

function show(tables, file) {
  let t0 = Infinity;
  for (const t of Object.values(tables)) {
    const us = t.cols.TimeUS, ms = t.cols.TimeMS;
    for (let i = 0; i < t.count && i < 50; i++) {
      const v = us ? us[i] : ms ? ms[i] * 1000 : NaN;
      if (v > 0) { t0 = Math.min(t0, v); break; }
    }
  }
  const params = {};
  const P = tables.PARM;
  if (P) for (let i = 0; i < P.count; i++) params[P.cols.Name[i]] = P.cols.Value[i];

  log = { tables, t0: isFinite(t0) ? t0 : 0, params, fileName: file.name, fileSize: file.size };
  log.vehicle = detectVehicle();
  log.modes = modeChanges();

  $('#results').hidden = false;
  $('#live').hidden = true;
  $('#help').hidden = true;
  $('#btnShowLive').hidden = !(typeof live !== 'undefined' && live);
  renderSummary();
  buildOutputMap();
  renderOutputs();
  renderOverview();
  renderRC();
  buildImuSelect();
  renderImu();
  renderTemps();
  buildExplorer();
  selectTab(currentTab);
}

// Seconds since the start of the log, for every record of a table.
function timeOf(t) {
  if (t._time) return t._time;
  const x = new Float64Array(t.count);
  const us = t.cols.TimeUS, ms = t.cols.TimeMS;
  for (let i = 0; i < t.count; i++) x[i] = us ? (us[i] - log.t0) / 1e6 : ms ? (ms[i] * 1000 - log.t0) / 1e6 : i;
  return (t._time = x);
}

// Rows of a table whose `field` equals `value`, as a smaller table.
function subset(t, field, value) {
  const idx = [];
  const col = t.cols[field];
  for (let i = 0; i < t.count; i++) if (col[i] === value) idx.push(i);
  const cols = {};
  for (const f of t.fields) {
    const src = t.cols[f];
    if (src instanceof Float64Array) { const d = new Float64Array(idx.length); idx.forEach((j, k) => (d[k] = src[j])); cols[f] = d; }
    else cols[f] = idx.map((j) => src[j]);
  }
  return { count: idx.length, fields: t.fields, cols };
}

// The instances of a sensor: by an instance column when the log has one,
// otherwise by the older numbered message names (IMU, IMU2, IMU3).
function instances(name, altNames = []) {
  const out = [];
  const t = log.tables[name];
  const instField = t && ['I', 'Instance', 'Inst', 'IMU'].find((f) => t.cols[f] instanceof Float64Array);
  if (t && instField) {
    const ids = [...new Set(t.cols[instField])].sort((a, b) => a - b);
    for (const id of ids) out.push({ id, label: `${name}[${id}]`, table: subset(t, instField, id) });
  } else if (t) out.push({ id: 0, label: name, table: t });
  altNames.forEach((n, k) => { if (log.tables[n]) out.push({ id: k + 1, label: n, table: log.tables[n] }); });
  return out;
}

function series(table, field, label) {
  if (!table || !(table.cols[field] instanceof Float64Array)) return null;
  return { label, x: timeOf(table), y: table.cols[field] };
}

function hasData(s) {
  if (!s) return false;
  for (let i = 0; i < s.y.length; i++) if (s.y[i] !== 0 && !Number.isNaN(s.y[i])) return true;
  return false;
}

function detectVehicle() {
  const texts = [];
  const M = log.tables.MSG;
  if (M) for (let i = 0; i < Math.min(M.count, 40); i++) texts.push(M.cols.Message[i]);
  const V = log.tables.VER;
  const hit = texts.find((s) => /Ardu|Copter|Plane|Rover|Sub|Blimp|Tracker/i.test(s || ''));
  return { firmware: hit || (V && V.cols.FWS ? V.cols.FWS[0] : ''), messages: texts,
    kind: /Plane/i.test(hit || '') ? 'plane' : /Copter|Heli/i.test(hit || '') ? 'copter' : '' };
}

const MODE_NAMES = {
  copter: { 0: 'Stabilize', 1: 'Acro', 2: 'AltHold', 3: 'Auto', 4: 'Guided', 5: 'Loiter', 6: 'RTL', 7: 'Circle',
    9: 'Land', 11: 'Drift', 13: 'Sport', 14: 'Flip', 15: 'AutoTune', 16: 'PosHold', 17: 'Brake', 18: 'Throw',
    19: 'Avoid_ADSB', 20: 'Guided_NoGPS', 21: 'Smart_RTL', 22: 'FlowHold', 23: 'Follow', 24: 'ZigZag',
    25: 'SystemID', 26: 'Autorotate', 27: 'Auto_RTL', 28: 'Turtle' },
  plane: { 0: 'Manual', 1: 'Circle', 2: 'Stabilize', 3: 'Training', 4: 'Acro', 5: 'FBWA', 6: 'FBWB', 7: 'Cruise',
    8: 'Autotune', 10: 'Auto', 11: 'RTL', 12: 'Loiter', 13: 'Takeoff', 14: 'Avoid_ADSB', 15: 'Guided',
    17: 'QStabilize', 18: 'QHover', 19: 'QLoiter', 20: 'QLand', 21: 'QRTL', 22: 'QAutotune', 23: 'QAcro',
    24: 'Thermal', 25: 'Loiter→QLand' },
};

function modeChanges() {
  const M = log.tables.MODE;
  if (!M) return [];
  const t = timeOf(M);
  const num = M.cols.ModeNum || M.cols.Mode;
  const names = MODE_NAMES[log.vehicle.kind] || {};
  const out = [];
  for (let i = 0; i < M.count; i++) out.push({ t: t[i], name: names[num[i]] || `Mode ${num[i]}` });
  return out;
}

// ---------- charts ----------

function decimate(x, ys) {
  const n = x.length;
  if (n <= MAX_POINTS) return [Array.from(x), ...ys.map((y) => Array.from(y))];
  const step = Math.ceil(n / MAX_POINTS);
  const keep = (a) => { const o = []; for (let i = 0; i < n; i += step) o.push(a[i]); return o; };
  return [keep(x), ...ys.map(keep)];
}

// Vertical lines for flight-mode changes.
function modePlugin() {
  return { hooks: { draw: (u) => {
    if (!log.modes.length) return;
    const { ctx } = u;
    const { top, height, left, width } = u.bbox;
    ctx.save();
    ctx.font = `${11 * devicePixelRatio}px system-ui, sans-serif`;
    ctx.fillStyle = ctx.strokeStyle = 'rgba(128,128,128,0.75)';
    ctx.setLineDash([4, 4]);
    for (const m of log.modes) {
      const px = u.valToPos(m.t, 'x', true);
      if (px < left || px > left + width) continue;
      ctx.beginPath(); ctx.moveTo(px, top); ctx.lineTo(px, top + height); ctx.stroke();
      ctx.fillText(m.name, px + 4, top + 12 * devicePixelRatio);
    }
    ctx.restore();
  } } };
}

function chart(container, title, unit, list) {
  list = list.filter(Boolean);
  const card = document.createElement('div');
  card.className = 'card';
  const h = document.createElement('h3');
  h.textContent = title;
  card.appendChild(h);
  container.appendChild(card);
  if (!list.length) {
    card.insertAdjacentHTML('beforeend', '<p class="empty">This log has no data for this chart.</p>');
    return;
  }

  // Series sharing a time base go into one table; uPlot.join aligns the tables.
  const groups = new Map();
  for (const s of list) {
    if (!groups.has(s.x)) groups.set(s.x, []);
    groups.get(s.x).push(s);
  }
  const ordered = [];
  const tables = [];
  for (const [x, ss] of groups) { tables.push(decimate(x, ss.map((s) => s.y))); ordered.push(...ss); }
  const data = tables.length === 1 ? tables[0] : uPlot.join(tables);

  const btn = document.createElement('button');
  btn.textContent = 'CSV';
  btn.title = 'Download this chart’s data as CSV';
  btn.onclick = () => downloadCsv(title, ['time_s', ...ordered.map((s) => s.label)], data);
  h.appendChild(btn);

  const opts = {
    width: Math.max(200, card.clientWidth - 24), height: 200,
    cursor: { sync: { key: SYNC.key }, drag: { x: true, y: false } },
    scales: { x: { time: false } },
    axes: [
      { stroke: getComputedStyle(document.body).color, size: 30 },
      { label: unit, stroke: getComputedStyle(document.body).color, size: 52, labelSize: 18 },
    ],
    series: [{ label: 't (s)', value: (u, v) => (v == null ? '–' : v.toFixed(2)) },
      ...ordered.map((s, i) => ({ label: s.label, stroke: COLORS[i % COLORS.length], width: 1.25,
        spanGaps: true, value: (u, v) => (v == null ? '–' : +v.toFixed(3)) }))],
    plugins: [modePlugin()],
  };
  const div = document.createElement('div');
  card.appendChild(div);
  const u = new uPlot(opts, data, div);
  u._card = card;
  charts.push(u);
  scheduleFit();
}

// Size the visible tab's charts so the whole tab fits the window without
// scrolling (two columns on a laptop), down to a minimum readable height.
const MIN_PLOT = 90, BOTTOM_GAP = 8;
let fitPending = false;
function scheduleFit() {
  if (fitPending) return;
  fitPending = true;
  setTimeout(() => { fitPending = false; fitCharts(); }, 0);
}

function fitCharts() {
  const box = [...document.querySelectorAll('.charts')].find((el) => el.offsetParent !== null);   // the visible grid
  if (!box) return;
  const list = charts.filter((u) => box.contains(u.root));
  if (!list.length) return;
  const cols = getComputedStyle(box).gridTemplateColumns.split(' ').length;
  const rows = Math.ceil(box.children.length / cols);
  const gap = parseFloat(getComputedStyle(box).rowGap) || 0;
  const top = box.getBoundingClientRect().top + window.scrollY;
  const perRow = (window.innerHeight - top - BOTTOM_GAP - gap * (rows - 1)) / rows;
  for (const u of list) {
    const width = Math.max(200, u._card.clientWidth - 24);
    u.setSize({ width, height: u.height });             // width first: the legend may rewrap
    const chrome = u._card.offsetHeight - u.height;      // title, legend, padding
    u.setSize({ width, height: Math.max(MIN_PLOT, Math.floor(perRow - chrome)) });
  }
}

function clearCharts(container) {
  for (let i = charts.length - 1; i >= 0; i--) {
    if (container.contains(charts[i].root)) { charts[i].destroy(); charts.splice(i, 1); }
  }
  container.innerHTML = '';
}

function downloadCsv(title, header, data) {
  const rows = [header.join(',')];
  for (let i = 0; i < data[0].length; i++) rows.push(data.map((col) => (col[i] == null ? '' : col[i])).join(','));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([rows.join('\n')], { type: 'text/csv' }));
  a.download = `${log.fileName.replace(/\.bin$/i, '')}-${title.replace(/\W+/g, '_')}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

window.addEventListener('resize', scheduleFit);

// ---------- tabs ----------

let currentTab = 'overview';
$('#tabs').addEventListener('click', (e) => { if (e.target.dataset.tab) selectTab(e.target.dataset.tab); });
function selectTab(name) {
  currentTab = name;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('[data-panel]').forEach((p) => (p.hidden = p.dataset.panel !== name));
  fitCharts();   // charts drawn while hidden need their size
}

// ---------- summary ----------

function renderSummary() {
  const T = log.tables;
  let end = 0;
  for (const t of Object.values(T)) if (t.count && (t.cols.TimeUS || t.cols.TimeMS)) end = Math.max(end, timeOf(t)[t.count - 1]);
  const total = Object.values(T).reduce((a, t) => a + t.count, 0);
  const fmtDur = (s) => { const r = Math.round(s); return `${Math.floor(r / 60)} min ${r % 60} s`; };

  const info = [
    ['File', esc(log.fileName)],
    ['Size', `${(log.fileSize / 1048576).toFixed(1)} MB`],
    ['Duration', fmtDur(end)],
    ['Firmware', esc(log.vehicle.firmware || 'unknown')],
    ['Records', total.toLocaleString()],
    ['Message types', Object.keys(T).length],
    ['Parameters', Object.keys(log.params).length],
  ];
  const modes = log.modes.map((m) => `<tr><td>${m.t.toFixed(1)} s</td><td>${esc(m.name)}</td></tr>`).join('');
  const msgs = (() => {
    const M = T.MSG; if (!M) return '';
    const t = timeOf(M); let r = '';
    for (let i = 0; i < M.count; i++) r += `<tr><td>${t[i].toFixed(1)}</td><td>${esc(M.cols.Message[i])}</td></tr>`;
    return r;
  })();
  const errs = (() => {
    const E = T.ERR; if (!E) return '';
    const t = timeOf(E); let r = '';
    for (let i = 0; i < E.count; i++) r += `<tr><td>${t[i].toFixed(1)}</td><td>${E.cols.Subsys[i]}</td><td>${E.cols.ECode[i]}</td></tr>`;
    return r;
  })();

  $('#summary').innerHTML = `
    <div class="card"><h3>Log</h3><table>${info.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join('')}</table></div>
    <div class="card"><h3>Flight modes</h3>${modes ? `<div class="scroll"><table>${modes}</table></div>` : '<p class="empty">No mode changes logged.</p>'}</div>
    <div class="card"><h3>Messages</h3>${msgs ? `<div class="scroll"><table><tr><th>s</th><th>Text</th></tr>${msgs}</table></div>` : '<p class="empty">None.</p>'}</div>
    <div class="card"><h3>Errors (ERR)</h3>${errs ? `<div class="scroll"><table><tr><th>s</th><th>Subsystem</th><th>Code</th></tr>${errs}</table></div>` : '<p class="empty">No errors logged.</p>'}</div>`;
}

// ---------- motors & servos ----------

const SLOTS = ['Motor 1', 'Motor 2', 'Motor 3', 'Motor 4', 'Servo 1', 'Servo 2'];
const MOTOR_FN = (f) => (f >= 33 && f <= 40) || (f >= 82 && f <= 85);

// Every logged output channel: C1–C14 in RCOU, C15+ in RCO2/RCO3.
function outputChannels() {
  const chans = {};
  for (const name of ['RCOU', 'RCO2', 'RCO3']) {
    const t = log.tables[name];
    if (!t) continue;
    for (const f of t.fields) { const m = /^C(\d+)$/.exec(f); if (m) chans[+m[1]] = { table: t, field: f }; }
  }
  return chans;
}

function buildOutputMap() {
  const chans = outputChannels();
  const nums = Object.keys(chans).map(Number).sort((a, b) => a - b);
  const fn = (ch) => log.params[`SERVO${ch}_FUNCTION`];

  // Defaults from the vehicle's own SERVOn_FUNCTION: 33–36 are Motor 1–4.
  const pick = [];
  for (let m = 1; m <= 4; m++) pick.push(nums.find((ch) => fn(ch) === 32 + m) ?? nums[m - 1]);
  const servos = nums.filter((ch) => fn(ch) !== undefined && fn(ch) > 0 && !MOTOR_FN(fn(ch)) && !pick.includes(ch));
  pick.push(servos[0] ?? nums.find((c) => c === 5), servos[1] ?? nums.find((c) => c === 6));

  const box = $('#outputMap');
  box.innerHTML = '';
  SLOTS.forEach((slot, k) => {
    const sel = document.createElement('select');
    sel.innerHTML = '<option value="">—</option>' + nums.map((ch) =>
      `<option value="${ch}">C${ch}${fn(ch) !== undefined ? ` (fn ${fn(ch)})` : ''}</option>`).join('');
    sel.value = pick[k] ?? '';
    sel.onchange = () => { renderOutputs(); renderOverview(); };
    const lab = document.createElement('label');
    lab.append(`${slot} `, sel);
    box.appendChild(lab);
  });
  $('#outputHint').textContent = nums.length
    ? (Object.keys(log.params).some((p) => /^SERVO\d+_FUNCTION$/.test(p))
      ? 'Channels picked from the log’s SERVOn_FUNCTION parameters (33–36 = Motor 1–4). Change any of them above.'
      : 'This log has no SERVOn_FUNCTION parameters, so channels 1–4 are shown as motors and 5–6 as servos.')
    : 'This log has no RCOU (servo output) records.';
}

function renderOutputs() {
  const chans = outputChannels();
  const sel = [...$('#outputMap').querySelectorAll('select')].map((s) => s.value && +s.value);
  const out = (k) => { const ch = sel[k]; const c = ch && chans[ch]; return c && series(c.table, c.field, `${SLOTS[k]} (C${ch})`); };
  const box = $('#motorCharts');
  clearCharts(box);
  chart(box, 'Motor outputs', 'PWM (µs)', [0, 1, 2, 3].map(out));
  chart(box, 'Servo outputs', 'PWM (µs)', [4, 5].map(out));

  const escs = instances('ESC');
  if (escs.length) {
    chart(box, 'Motor RPM (ESC telemetry)', 'RPM', escs.map((e) => series(e.table, 'RPM', `ESC ${e.id + 1}`)));
    const cur = escs.map((e) => series(e.table, 'Curr', `ESC ${e.id + 1}`)).filter(hasData);
    if (cur.length) chart(box, 'Motor current (ESC telemetry)', 'A', cur);
  }
}

// ---------- overview: every key chart on one screen ----------

function renderOverview() {
  const box = $('#overviewCharts');
  clearCharts(box);
  const T = log.tables;
  const p = log.params;

  // Motors and servos, from the same channel picks as the Motors & servos tab.
  const chans = outputChannels();
  const picks = [...$('#outputMap').querySelectorAll('select')].map((s) => s.value && +s.value);
  const out = (k, label) => { const c = picks[k] && chans[picks[k]]; return c && series(c.table, c.field, label); };
  chart(box, 'Motors', 'PWM (µs)', [0, 1, 2, 3].map((k) => out(k, `M${k + 1}`)));
  chart(box, 'Servos', 'PWM (µs)', [4, 5].map((k) => out(k, `S${k - 3} (C${picks[k]})`)));

  const sticks = [['Roll', p.RCMAP_ROLL ?? 1], ['Pitch', p.RCMAP_PITCH ?? 2], ['Thr', p.RCMAP_THROTTLE ?? 3], ['Yaw', p.RCMAP_YAW ?? 4]];
  chart(box, 'RC input', 'PWM (µs)', T.RCIN ? sticks.map(([name, ch]) => series(T.RCIN, `C${ch}`, name)) : []);

  const imu = instances('IMU', ['IMU2', 'IMU3'])[0];
  chart(box, 'Gyro (IMU 0)', 'rad/s', imu ? ['GyrX', 'GyrY', 'GyrZ'].map((f) => series(imu.table, f, f.slice(3))) : []);
  chart(box, 'Accel (IMU 0)', 'm/s²', imu ? ['AccX', 'AccY', 'AccZ'].map((f) => series(imu.table, f, f.slice(3))) : []);
  const vibe = instances('VIBE')[0];
  chart(box, 'Vibration', 'm/s²', vibe ? ['VibeX', 'VibeY', 'VibeZ'].map((f) => series(vibe.table, f, f.slice(4))) : []);

  const escs = instances('ESC');
  if (escs.length) chart(box, 'Motor RPM', 'RPM', escs.map((e) => series(e.table, 'RPM', `M${e.id + 1}`)));

  const tempField = (t) => ['T', 'Temp', 'TempC'].find((f) => t.cols[f] instanceof Float64Array);
  const temps = [];
  instances('IMU', ['IMU2', 'IMU3']).forEach((m, k) => { const f = tempField(m.table); if (f) temps.push(series(m.table, f, `IMU${k}`)); });
  instances('BARO', ['BAR2', 'BAR3']).forEach((m, k) => { const f = tempField(m.table); if (f) temps.push(series(m.table, f, `Baro${k}`)); });
  temps.push(series(T.POWR, 'MTemp', 'MCU'), series(T.MCU, 'MTemp', 'MCU'));
  chart(box, 'Temperatures', '°C', temps.filter(hasData));
  const escT = escs.map((e) => series(e.table, 'Temp', `ESC${e.id + 1}`)).filter(hasData);
  if (escT.length) chart(box, 'ESC temperatures', '°C', escT);
}

// ---------- RC input ----------

function renderRC() {
  const box = $('#rcCharts');
  clearCharts(box);
  const T = log.tables.RCIN;
  const p = log.params;
  const role = { [p.RCMAP_ROLL ?? 1]: 'Roll', [p.RCMAP_PITCH ?? 2]: 'Pitch', [p.RCMAP_THROTTLE ?? 3]: 'Throttle', [p.RCMAP_YAW ?? 4]: 'Yaw' };
  const ch = (n) => series(T, `C${n}`, role[n] ? `Ch ${n} ${role[n]}` : `Ch ${n}`);
  const sticks = [p.RCMAP_ROLL ?? 1, p.RCMAP_PITCH ?? 2, p.RCMAP_THROTTLE ?? 3, p.RCMAP_YAW ?? 4];
  chart(box, 'RC input: sticks', 'PWM (µs)', T ? sticks.map(ch) : []);
  if (T) {
    const aux = [];
    for (let n = 1; n <= 16; n++) if (!sticks.includes(n)) { const s = ch(n); if (hasData(s)) aux.push(s); }
    chart(box, 'RC input: other channels', 'PWM (µs)', aux.slice(0, 8));
  }
  const rssi = log.tables.RSSI;
  if (rssi) chart(box, 'RC signal strength', 'RSSI', [series(rssi, 'RXRSSI', 'RSSI'), series(rssi, 'RXLQ', 'Link quality')].filter(hasData));
}

// ---------- IMU ----------

function buildImuSelect() {
  const sel = $('#imuSel');
  const list = instances('IMU', ['IMU2', 'IMU3']);
  sel.innerHTML = list.map((m, k) => `<option value="${k}">${m.label}</option>`).join('');
  sel.onchange = renderImu;
}

function renderImu() {
  const box = $('#imuCharts');
  clearCharts(box);
  const list = instances('IMU', ['IMU2', 'IMU3']);
  const k = +$('#imuSel').value || 0;
  const m = list[k];
  const t = m && m.table;
  chart(box, 'Gyro', 'rad/s', t ? ['GyrX', 'GyrY', 'GyrZ'].map((f) => series(t, f, f)) : []);
  chart(box, 'Accelerometer', 'm/s²', t ? ['AccX', 'AccY', 'AccZ'].map((f) => series(t, f, f)) : []);

  const vibe = instances('VIBE');
  const v = vibe.length > 1 ? (vibe.find((x) => x.id === (m ? m.id : 0)) || vibe[0]) : vibe[0];
  if (v) {
    chart(box, `Vibration${vibe.length > 1 ? ` (IMU ${v.id})` : ''}`, 'm/s²', ['VibeX', 'VibeY', 'VibeZ'].map((f) => series(v.table, f, f)));
    const clips = Object.keys(v.table.cols).filter((f) => /^Clip/.test(f)).map((f) => series(v.table, f, f));
    if (clips.length) chart(box, 'Accelerometer clipping (cumulative)', 'count', clips);
  }
}

// ---------- temperatures ----------

function renderTemps() {
  const box = $('#tempCharts');
  clearCharts(box);
  const tempField = (t) => ['T', 'Temp', 'TempC'].find((f) => t.cols[f] instanceof Float64Array);
  const fromSensor = (name, alt, label) => instances(name, alt).map((m) => {
    const f = tempField(m.table);
    return f && series(m.table, f, `${label} ${m.label.replace(/^\D+/, '').replace(/[[\]]/g, '') || '0'}`);
  }).filter(hasData);

  chart(box, 'IMU temperature', '°C', fromSensor('IMU', ['IMU2', 'IMU3'], 'IMU'));
  chart(box, 'Barometer temperature', '°C', fromSensor('BARO', ['BAR2', 'BAR3'], 'Baro'));
  const escT = instances('ESC').map((e) => series(e.table, 'Temp', `ESC ${e.id + 1}`)).filter(hasData);
  if (escT.length) chart(box, 'ESC / motor temperature', '°C', escT);
  const board = [series(log.tables.POWR, 'MTemp', 'MCU (POWR)'), series(log.tables.MCU, 'MTemp', 'MCU')].filter(hasData);
  if (board.length) chart(box, 'Flight controller temperature', '°C', board);
  const bat = fromSensor('BAT', [], 'Battery');
  if (bat.length) chart(box, 'Battery temperature', '°C', bat);
}

// ---------- all data ----------

function buildExplorer() {
  const sel = $('#msgSel');
  const names = Object.keys(log.tables).filter((n) => log.tables[n].count > 1).sort();
  sel.innerHTML = names.map((n) => `<option>${n}</option>`).join('');
  sel.value = names.includes('ATT') ? 'ATT' : names[0];
  sel.onchange = () => { buildFields(); renderExplore(); };
  buildFields();
  renderExplore();
}

function buildFields() {
  const t = log.tables[$('#msgSel').value];
  const numeric = t.fields.filter((f) => t.cols[f] instanceof Float64Array && !/^Time(US|MS)$/.test(f));
  $('#fieldBoxes').innerHTML = numeric.map((f, i) =>
    `<label><input type="checkbox" value="${esc(f)}" ${i < 3 ? 'checked' : ''}> ${esc(f)}</label>`).join('');
  $('#fieldBoxes').onchange = renderExplore;
}

function renderExplore() {
  const name = $('#msgSel').value;
  const t = log.tables[name];
  const fields = [...$('#fieldBoxes').querySelectorAll('input:checked')].map((c) => c.value);
  const box = $('#exploreCharts');
  clearCharts(box);
  chart(box, `${name} (${t.count.toLocaleString()} records)`, '', fields.map((f) => series(t, f, f)));
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
