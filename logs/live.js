// Live mode: chart MAVLink telemetry as it arrives. The ground station (Mission Planner,
// QGroundControl or MAVProxy) keeps the vehicle link and forwards a copy to mavlink_bridge.py,
// which relays it to this page over a WebSocket.
// Uses globals from app.js: $, COLORS, SYNC, charts, scheduleFit, MODE_NAMES, esc.
'use strict';

// ---------- MAVLink codec ----------

const MAV_BY_NAME = {};
for (const d of Object.values(MAVLINK_DEFS)) MAV_BY_NAME[d.name] = d;
const MAV_SIZE = { char: 1, uint8_t: 1, int8_t: 1, uint16_t: 2, int16_t: 2, uint32_t: 4, int32_t: 4,
  float: 4, uint64_t: 8, int64_t: 8, double: 8 };

function x25(bytes, crc = 0xFFFF) {
  for (let i = 0; i < bytes.length; i++) {
    let tmp = bytes[i] ^ (crc & 0xFF);
    tmp = (tmp ^ (tmp << 4)) & 0xFF;
    crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xFFFF;
  }
  return crc;
}

function mavRead(dv, type, off) {
  switch (type) {
    case 'uint8_t': return dv.getUint8(off);
    case 'int8_t': return dv.getInt8(off);
    case 'uint16_t': return dv.getUint16(off, true);
    case 'int16_t': return dv.getInt16(off, true);
    case 'uint32_t': return dv.getUint32(off, true);
    case 'int32_t': return dv.getInt32(off, true);
    case 'float': return dv.getFloat32(off, true);
    case 'double': return dv.getFloat64(off, true);
    case 'uint64_t': return Number(dv.getBigUint64(off, true));
    case 'int64_t': return Number(dv.getBigInt64(off, true));
  }
}

function mavWrite(dv, type, off, v) {
  switch (type) {
    case 'uint8_t': case 'char': return dv.setUint8(off, v);
    case 'int8_t': return dv.setInt8(off, v);
    case 'uint16_t': return dv.setUint16(off, v, true);
    case 'int16_t': return dv.setInt16(off, v, true);
    case 'uint32_t': return dv.setUint32(off, v, true);
    case 'int32_t': return dv.setInt32(off, v, true);
    case 'float': return dv.setFloat32(off, v, true);
    case 'double': return dv.setFloat64(off, v, true);
    case 'uint64_t': return dv.setBigUint64(off, BigInt(v), true);
    case 'int64_t': return dv.setBigInt64(off, BigInt(v), true);
  }
}

// MAVLink 2 trims trailing zero bytes from payloads, so pad back to the full length.
function mavDecode(def, payload) {
  const buf = new Uint8Array(def.len);
  buf.set(payload.subarray(0, def.len));
  const dv = new DataView(buf.buffer);
  const o = {};
  for (const [name, type, n, off] of def.fields) {
    if (type === 'char') {
      let s = '';
      for (let i = 0; i < Math.max(1, n); i++) { const c = buf[off + i]; if (!c) break; s += String.fromCharCode(c); }
      o[name] = s;
    } else if (n) {
      o[name] = Array.from({ length: n }, (_, i) => mavRead(dv, type, off + i * MAV_SIZE[type]));
    } else o[name] = mavRead(dv, type, off);
  }
  return o;
}

const GCS_SYSID = 253, GCS_COMPID = 190;   // not 255, so we never clash with Mission Planner
let mavSeq = 0;
function mavEncode(name, values) {
  const def = MAV_BY_NAME[name];
  const pkt = new Uint8Array(10 + def.len + 2);
  pkt.set([0xFD, def.len, 0, 0, mavSeq++ & 0xFF, GCS_SYSID, GCS_COMPID, def.id & 0xFF, (def.id >> 8) & 0xFF, def.id >> 16]);
  const dv = new DataView(pkt.buffer, 10, def.len);
  for (const [fname, type, n, off] of def.fields) {
    const v = values[fname];
    if (v === undefined) continue;
    if (type === 'char') { for (let i = 0; i < Math.min(n, v.length); i++) dv.setUint8(off + i, v.charCodeAt(i)); }
    else if (n) v.forEach((x, i) => mavWrite(dv, type, off + i * MAV_SIZE[type], x));
    else mavWrite(dv, type, off, v);
  }
  const crc = x25([def.crc], x25(pkt.subarray(1, 10 + def.len)));
  pkt[10 + def.len] = crc & 0xFF;
  pkt[11 + def.len] = crc >> 8;
  return pkt;
}

// Splits a byte stream into MAVLink 1 and 2 frames and checks each one's CRC.
class MavParser {
  constructor(onFrame) { this.buf = new Uint8Array(0); this.onFrame = onFrame; this.bad = 0; }
  push(chunk) {
    const b = new Uint8Array(this.buf.length + chunk.length);
    b.set(this.buf); b.set(chunk, this.buf.length);
    let p = 0;
    while (p < b.length) {
      const magic = b[p];
      if (magic !== 0xFD && magic !== 0xFE) { p++; continue; }
      if (b.length - p < 3) break;
      const v2 = magic === 0xFD;
      if (v2 && (b[p + 2] & ~1)) { p++; continue; }               // only "signed" is a defined flag
      const hdr = v2 ? 10 : 6;
      const len = b[p + 1];
      const total = hdr + len + 2 + (v2 && (b[p + 2] & 1) ? 13 : 0);
      if (b.length - p < total) break;
      const id = v2 ? b[p + 7] | (b[p + 8] << 8) | (b[p + 9] << 16) : b[p + 5];
      const raw = b.subarray(p, p + total);
      const def = MAVLINK_DEFS[id];
      if (!def) {
        // A message we don't chart: its CRC can't be checked, so only trust the length when
        // the next frame starts right after it; otherwise this was noise.
        const next = b[p + total];
        if (p + total < b.length && next !== 0xFD && next !== 0xFE) { p++; continue; }
        this.onFrame(null, raw); p += total; continue;
      }
      const crc = x25([def.crc], x25(b.subarray(p + 1, p + hdr + len)));
      if ((crc & 0xFF) !== b[p + hdr + len] || (crc >> 8) !== b[p + hdr + len + 1]) { this.bad++; p++; continue; }
      this.onFrame({ def, sys: b[p + (v2 ? 5 : 3)], comp: b[p + (v2 ? 6 : 4)],
        msg: mavDecode(def, b.subarray(p + hdr, p + hdr + len)) }, raw);
      p += total;
    }
    this.buf = b.slice(p);
  }
}

// ---------- live state ----------

// Messages to ask the vehicle for, and how often (Hz).
const LIVE_STREAMS = { SERVO_OUTPUT_RAW: 20, RC_CHANNELS: 20, RAW_IMU: 25, SCALED_IMU2: 10, SCALED_IMU3: 10,
  VIBRATION: 10, SCALED_PRESSURE: 5, ESC_TELEMETRY_1_TO_4: 10, MCU_STATUS: 1, SYS_STATUS: 2 };
const LIVE_PARAMS = [...Array.from({ length: 16 }, (_, i) => `SERVO${i + 1}_FUNCTION`),
  'RCMAP_ROLL', 'RCMAP_PITCH', 'RCMAP_THROTTLE', 'RCMAP_YAW'];
const KEEP_S = 130;

let live = null;

function liveNow() { return (performance.now() - live.t0) / 1000; }

function startLive(link) {
  if (live) stopLive();
  live = { link, t0: performance.now(), target: null, params: {}, paramTries: 0, bufs: {}, frames: [],
    tlogBytes: 0, count: 0, rate: 0, lastCount: 0, status: {}, cards: {}, timers: [], connected: true };
  live.parser = new MavParser(onLiveFrame);
  $('#results').hidden = true;
  $('#live').hidden = false;
  $('#help').hidden = true;
  clearCharts($('#liveCharts'));
  drop.classList.add('loaded');
  setLiveButtons(true);
  live.timers.push(setInterval(sendGcsHeartbeat, 1000));
  live.timers.push(setInterval(renderLive, 200));
  live.timers.push(setInterval(maintainLive, 5000));
  sendGcsHeartbeat();
  renderLive();
}

async function stopLive(reason) {
  if (!live) return;
  live.timers.forEach(clearInterval);
  live.connected = false;
  try { await live.link.close(); } catch (e) { /* already closed */ }
  live.status.note = reason || 'Disconnected';
  renderLive();
  setLiveButtons(false);
}

function setLiveButtons(on) {
  $('#btnBridge').hidden = on; $('#bridgeUrl').hidden = on;
  $('#btnDisconnect').hidden = !on;
  $('#btnTlog').hidden = !(live && live.frames.length);
}

function liveSend(name, values) {
  if (live && live.connected) live.link.send(mavEncode(name, values));
}

function sendGcsHeartbeat() {
  // MAV_TYPE_GCS, MAV_AUTOPILOT_INVALID, MAV_STATE_ACTIVE
  liveSend('HEARTBEAT', { type: 6, autopilot: 8, base_mode: 0, custom_mode: 0, system_status: 4, mavlink_version: 3 });
}

function requestStreams(onlyMissing) {
  const t = live.target;
  for (const [name, hz] of Object.entries(LIVE_STREAMS)) {
    if (onlyMissing && live.bufs[name] && live.bufs[name].t.length) continue;
    // MAV_CMD_SET_MESSAGE_INTERVAL: param1 message id, param2 interval in microseconds
    liveSend('COMMAND_LONG', { target_system: t.sys, target_component: t.comp, command: 511,
      param1: MAV_BY_NAME[name].id, param2: Math.round(1e6 / hz) });
  }
}

function requestParams() {
  const t = live.target;
  for (const p of LIVE_PARAMS) {
    if (!(p in live.params)) liveSend('PARAM_REQUEST_READ', { target_system: t.sys, target_component: t.comp, param_id: p, param_index: -1 });
  }
}

function maintainLive() {
  live.rate = (live.count - live.lastCount) / 5;
  live.lastCount = live.count;
  if (!live.target) return;
  requestStreams(true);
  if (live.paramTries++ < 4) requestParams();
}

function onLiveFrame(f, raw) {
  live.count++;
  // Keep every frame for the .tlog: 8-byte big-endian microsecond timestamp, then the frame.
  const rec = new Uint8Array(8 + raw.length);
  new DataView(rec.buffer).setBigUint64(0, BigInt(Date.now()) * 1000n);
  rec.set(raw, 8);
  live.frames.push(rec);
  live.tlogBytes += rec.length;
  if (live.frames.length === 1) setLiveButtons(true);
  if (!f) return;

  const { def, msg, sys, comp } = f;
  if (def.name === 'HEARTBEAT') {
    if (msg.type === 6 || msg.autopilot === 8) return;            // another ground station
    if (!live.target) {
      live.target = { sys, comp };
      requestStreams(false);
      requestParams();
    }
    if (sys !== live.target.sys) return;
    live.status.vehicle = msg.type;
    live.status.mode = msg.custom_mode;
    live.status.armed = (msg.base_mode & 128) !== 0;
    live.status.lastBeat = performance.now();
    return;
  }
  if (live.target && sys !== live.target.sys) return;
  if (def.name === 'PARAM_VALUE') { live.params[msg.param_id] = msg.param_value; return; }
  if (def.name === 'STATUSTEXT') { live.status.text = msg.text; return; }
  const b = live.bufs[def.name] || (live.bufs[def.name] = { t: [], m: [] });
  const now = liveNow();
  b.t.push(now); b.m.push(msg);
  while (b.t.length && b.t[0] < now - KEEP_S) { b.t.shift(); b.m.shift(); }
}

// ---------- live charts ----------

const VEHICLE_TYPES = { 1: 'Plane', 2: 'Quad', 3: 'Coax', 4: 'Heli', 10: 'Rover', 11: 'Boat', 12: 'Sub',
  13: 'Hexa', 14: 'Octo', 15: 'Tri', 19: 'VTOL', 20: 'VTOL', 21: 'VTOL', 22: 'VTOL', 23: 'VTOL', 24: 'VTOL', 25: 'VTOL', 29: 'Dodeca' };

function liveSpecs() {
  const p = live.params;
  const fn = (ch) => p[`SERVO${ch}_FUNCTION`];
  const chs = Array.from({ length: 16 }, (_, i) => i + 1);
  const motors = [1, 2, 3, 4].map((m) => chs.find((c) => fn(c) === 32 + m) ?? m);
  const isMotor = (f) => (f >= 33 && f <= 40) || (f >= 82 && f <= 85);
  const servoChs = chs.filter((c) => fn(c) > 0 && !isMotor(fn(c)) && !motors.includes(c));
  const servos = [servoChs[0] ?? 5, servoChs[1] ?? 6];
  const rc = [['Roll', p.RCMAP_ROLL ?? 1], ['Pitch', p.RCMAP_PITCH ?? 2], ['Thr', p.RCMAP_THROTTLE ?? 3], ['Yaw', p.RCMAP_YAW ?? 4]];
  const G = 9.80665 / 1000;   // milli-g to m/s²
  const temp = (m) => (m.temperature ? m.temperature / 100 : null);   // 0 means "no sensor"
  return [
    { title: 'Motors', unit: 'PWM (µs)', series: motors.map((c, k) => ({ msg: 'SERVO_OUTPUT_RAW', label: `M${k + 1} (C${c})`, get: (m) => m[`servo${c}_raw`] })) },
    { title: 'Servos', unit: 'PWM (µs)', series: servos.map((c, k) => ({ msg: 'SERVO_OUTPUT_RAW', label: `S${k + 1} (C${c})`, get: (m) => m[`servo${c}_raw`] })) },
    { title: 'RC input', unit: 'PWM (µs)', series: rc.map(([n, c]) => ({ msg: 'RC_CHANNELS', label: n, get: (m) => (m[`chan${c}_raw`] === 65535 ? null : m[`chan${c}_raw`]) })) },
    { title: 'Gyro (IMU 0)', unit: 'rad/s', series: ['x', 'y', 'z'].map((a) => ({ msg: 'RAW_IMU', label: a.toUpperCase(), get: (m) => m[`${a}gyro`] / 1000 })) },
    { title: 'Accel (IMU 0)', unit: 'm/s²', series: ['x', 'y', 'z'].map((a) => ({ msg: 'RAW_IMU', label: a.toUpperCase(), get: (m) => m[`${a}acc`] * G })) },
    { title: 'Vibration', unit: 'm/s²', series: ['x', 'y', 'z'].map((a) => ({ msg: 'VIBRATION', label: a.toUpperCase(), get: (m) => m[`vibration_${a}`] })) },
    { title: 'Motor RPM', unit: 'RPM', series: [0, 1, 2, 3].map((k) => ({ msg: 'ESC_TELEMETRY_1_TO_4', label: `M${k + 1}`, get: (m) => m.rpm[k] })) },
    { title: 'Temperatures', unit: '°C', series: [
      { msg: 'RAW_IMU', label: 'IMU0', get: temp, optional: true },
      { msg: 'SCALED_IMU2', label: 'IMU1', get: temp, optional: true },
      { msg: 'SCALED_IMU3', label: 'IMU2', get: temp, optional: true },
      { msg: 'SCALED_PRESSURE', label: 'Baro', get: temp, optional: true },
      { msg: 'MCU_STATUS', label: 'MCU', get: (m) => (m.MCU_temperature ? m.MCU_temperature / 100 : null), optional: true }] },
    { title: 'ESC temperatures', unit: '°C', series: [0, 1, 2, 3].map((k) => ({ msg: 'ESC_TELEMETRY_1_TO_4', label: `ESC${k + 1}`, get: (m) => m.temperature[k] || null, optional: true })) },
  ];
}

function liveData(spec) {
  // Optional series (sensors a board may not have) appear once they report a value.
  const shown = spec.series.filter((s) => {
    const b = live.bufs[s.msg];
    if (!b || !b.m.length) return false;
    return !s.optional || b.m.some((m) => s.get(m) != null);
  });
  const groups = new Map();
  for (const s of shown) { if (!groups.has(s.msg)) groups.set(s.msg, []); groups.get(s.msg).push(s); }
  const tables = [];
  const ordered = [];
  for (const [msg, ss] of groups) {
    const b = live.bufs[msg];
    tables.push([b.t.slice(), ...ss.map((s) => b.m.map((m) => s.get(m) ?? null))]);
    ordered.push(...ss);
  }
  const data = tables.length === 0 ? null : tables.length === 1 ? tables[0] : uPlot.join(tables);
  return { series: ordered, data };
}

function liveCard(spec) {
  let c = live.cards[spec.title];
  if (!c) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `<h3>${esc(spec.title)}</h3><p class="empty">Waiting for data…</p>`;
    $('#liveCharts').appendChild(card);
    c = live.cards[spec.title] = { card, u: null, sig: '' };
  }
  return c;
}

function renderLive() {
  if (!live) return;
  renderLiveStatus();
  const now = live.connected ? liveNow() : (live.frozenAt ??= liveNow());
  const win = +$('#liveWindow').value;
  for (const spec of liveSpecs()) {
    const c = liveCard(spec);
    const { series, data } = liveData(spec);
    if (!data) continue;
    const sig = series.map((s) => s.label).join('|');
    if (c.sig !== sig) {
      if (c.u) { charts.splice(charts.indexOf(c.u), 1); c.u.destroy(); }
      c.card.querySelector('.empty')?.remove();
      const div = document.createElement('div');
      c.card.appendChild(div);
      c.u = new uPlot({
        width: Math.max(200, c.card.clientWidth - 24), height: 150,
        cursor: { sync: { key: SYNC.key } },
        scales: { x: { time: false, range: () => [c.now - c.win, c.now] } },
        axes: [{ stroke: getComputedStyle(document.body).color, size: 30 },
          { label: spec.unit, stroke: getComputedStyle(document.body).color, size: 52, labelSize: 18 }],
        series: [{ label: 't (s)' }, ...series.map((s, i) => ({ label: s.label, stroke: COLORS[i % COLORS.length],
          width: 1.25, spanGaps: true, value: (u, v) => (v == null ? '–' : +v.toFixed(2)) }))],
      }, data, div);
      c.u._card = c.card;
      charts.push(c.u);
      c.sig = sig;
      scheduleFit();
    }
    c.now = now; c.win = win;
    c.u.setData(data);
  }
}

function renderLiveStatus() {
  const s = live.status;
  const beat = s.lastBeat && performance.now() - s.lastBeat < 3000;
  const kind = [19, 20, 21, 22, 23, 24, 25, 1].includes(s.vehicle) ? 'plane' : 'copter';
  const mode = s.mode === undefined ? '' : (MODE_NAMES[kind] || {})[s.mode] || `Mode ${s.mode}`;
  const parts = [];
  if (!live.connected) parts.push(`<span class="dot off"></span>${esc(s.note || 'Disconnected')}`);
  else if (!live.target) parts.push(`<span class="dot wait"></span>Connected (${esc(live.link.name)}), waiting for a vehicle heartbeat…`);
  else parts.push(`<span class="dot ${beat ? 'on' : 'wait'}"></span>${esc(live.link.name)}`);
  if (live.target) {
    parts.push(`${VEHICLE_TYPES[s.vehicle] || 'Vehicle'} (sys ${live.target.sys})`);
    if (mode) parts.push(`<strong>${esc(mode)}</strong>`);
    parts.push(s.armed ? '<strong class="armed">ARMED</strong>' : 'Disarmed');
  }
  parts.push(`${Math.round(live.rate)} msg/s`);
  if (live.parser.bad) parts.push(`<span class="warn">${live.parser.bad} bad frames</span>`);
  if (live.frames.length) parts.push(`.tlog ${(live.tlogBytes / 1048576).toFixed(1)} MB`);
  if (s.text) parts.push(`<span class="muted">“${esc(s.text)}”</span>`);
  $('#liveStatus').innerHTML = parts.join(' · ');
}

// ---------- connecting ----------

function connectBridge() {
  const url = $('#bridgeUrl').value.trim();
  let opened = false;
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    opened = true;
    startLive({ name: `bridge ${url.replace(/^ws:\/\//, '')}`, send: (b) => ws.readyState === 1 && ws.send(b),
      close: async () => ws.close() });
  };
  ws.onmessage = (e) => live && live.parser.push(new Uint8Array(e.data));
  $('#error').hidden = true;
  ws.onclose = () => {
    if (opened) { if (live && live.connected) stopLive('Bridge closed the connection'); }
    else bridgeFailed(url);
  };
}

// Chrome asks before a public site may reach programs on this computer ("local network access").
// When that is refused, say so; the page the bridge serves itself never needs the permission.
async function bridgeFailed(url) {
  let blocked = false;
  if (location.protocol === 'https:') {
    for (const name of ['local-network-access', 'loopback-network']) {
      try { if ((await navigator.permissions.query({ name })).state === 'denied') blocked = true; } catch (e) { /* unknown permission */ }
    }
  }
  const local = url.replace(/^ws:/, 'http:').replace(/\/?$/, '/');
  const e = $('#error');
  e.innerHTML = blocked
    ? `Your browser is blocking this site from reaching the bridge on your computer. Either open
       <a href="${esc(local)}">${esc(local)}</a> (the same viewer, served by the bridge), or allow it: click the
       icon left of the address bar, then Site settings, and allow access to apps on this device.`
    : `Could not reach the bridge at ${esc(url)}. Is <code>mavlink_bridge.py</code> running? If it is, open
       <a href="${esc(local)}">${esc(local)}</a> instead. See the <a href="#help" onclick="$('#help').hidden = false; return false;">live setup guide</a>.`;
  e.hidden = false;
}

function saveTlog() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(live.frames, { type: 'application/octet-stream' }));
  a.download = `live-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.tlog`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

$('#btnBridge').onclick = connectBridge;
// Served by the bridge itself (http://127.0.0.1:<port>/): talk to that same bridge.
if (location.protocol === 'http:' && /^(127\.0\.0\.1|localhost)$/.test(location.hostname) && location.port === '14552') {
  $('#bridgeUrl').value = `ws://${location.host}`;
}
$('#btnDisconnect').onclick = () => stopLive();
$('#btnTlog').onclick = saveTlog;
$('#btnShowLive').onclick = () => { $('#results').hidden = true; $('#live').hidden = false; $('#btnShowLive').hidden = true; scheduleFit(); };
$('#helpLink').onclick = (e) => { e.preventDefault(); const d = $('#help'); d.hidden = !d.hidden; if (!d.hidden) d.scrollIntoView({ behavior: 'smooth' }); scheduleFit(); };
