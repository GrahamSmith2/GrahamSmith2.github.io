// ArduPilot DataFlash (.bin) log parser, run as a Web Worker.
// The log never leaves the browser: the main page posts the file's bytes here,
// and this worker posts back one columnar table per message type.

const SIZES = { a: 64, b: 1, B: 1, h: 2, H: 2, i: 4, I: 4, f: 4, d: 8, n: 4, N: 16, Z: 64,
  c: 2, C: 2, e: 4, E: 4, L: 4, M: 1, q: 8, Q: 8 };
const STRINGS = new Set(['n', 'N', 'Z']);
const HEAD1 = 0xA3, HEAD2 = 0x95, FMT_ID = 128;

function readStr(u8, off, len) {
  let s = '';
  for (let k = 0; k < len; k++) {
    const c = u8[off + k];
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s.trim();
}

function makeFmt(id, name, len, format, labels) {
  let size = 3;
  const offsets = [];
  for (const ch of format) {
    if (!(ch in SIZES)) return { id, name, len, valid: false };
    offsets.push(size);
    size += SIZES[ch];
  }
  const valid = size === len && labels.length === format.length;
  return { id, name, len, format, labels, offsets, valid };
}

function readField(u8, dv, off, ch) {
  switch (ch) {
    case 'b': return dv.getInt8(off);
    case 'B': case 'M': return u8[off];
    case 'h': return dv.getInt16(off, true);
    case 'H': return dv.getUint16(off, true);
    case 'i': return dv.getInt32(off, true);
    case 'I': return dv.getUint32(off, true);
    case 'f': return dv.getFloat32(off, true);
    case 'd': return dv.getFloat64(off, true);
    case 'c': return dv.getInt16(off, true) / 100;
    case 'C': return dv.getUint16(off, true) / 100;
    case 'e': return dv.getInt32(off, true) / 100;
    case 'E': return dv.getUint32(off, true) / 100;
    case 'L': return dv.getInt32(off, true) / 1e7;
    case 'q': return Number(dv.getBigInt64(off, true));
    case 'Q': return Number(dv.getBigUint64(off, true));
    case 'n': return readStr(u8, off, 4);
    case 'N': return readStr(u8, off, 16);
    case 'Z': return readStr(u8, off, 64);
    default: return NaN; // 'a' (int16 array) is not plotted
  }
}

// Walk every record in the file, calling visit(fmt, bodyOffset) for each one.
function walk(u8, fmts, visit, onProgress) {
  const n = u8.length;
  let p = 0, nextReport = 0, skipped = 0;
  while (p + 3 <= n) {
    if (u8[p] !== HEAD1 || u8[p + 1] !== HEAD2) { p++; skipped++; continue; }
    const f = fmts[u8[p + 2]];
    if (!f || p + f.len > n) { p++; skipped++; continue; }
    visit(f, p);
    p += f.len;
    if (p >= nextReport) { onProgress(p / n); nextReport = p + (n >> 6); }
  }
  return skipped;
}

function parse(buf, report) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  const fmts = {};
  fmts[FMT_ID] = makeFmt(FMT_ID, 'FMT', 89, 'BBnNZ', ['Type', 'Length', 'Name', 'Format', 'Columns']);
  const counts = {};

  // Pass 1: learn the formats and count the records of each type.
  walk(u8, fmts, (f, p) => {
    if (f.id === FMT_ID) {
      const b = p + 3;
      const type = u8[b], len = u8[b + 1];
      const name = readStr(u8, b + 2, 4), format = readStr(u8, b + 6, 16);
      const labels = readStr(u8, b + 22, 64).split(',').filter(Boolean);
      if (type !== FMT_ID) fmts[type] = makeFmt(type, name, len, format, labels);
    }
    counts[f.id] = (counts[f.id] || 0) + 1;
  }, (x) => report(x * 0.5));

  // Allocate one column per field: Float64Array for numbers, plain arrays for text.
  const tables = {};
  for (const id in counts) {
    const f = fmts[id];
    if (!f.valid || f.id === FMT_ID) continue;
    const cols = {};
    f.labels.forEach((lab, k) => {
      cols[lab] = STRINGS.has(f.format[k]) ? new Array(counts[id]) : new Float64Array(counts[id]);
    });
    tables[f.name] = { count: 0, fields: f.labels.slice(), cols };
    f.table = tables[f.name];
  }

  // Pass 2: fill the columns.
  const skipped = walk(u8, fmts, (f, p) => {
    const t = f.table;
    if (!t) return;
    const i = t.count++;
    for (let k = 0; k < f.labels.length; k++) {
      t.cols[f.labels[k]][i] = readField(u8, dv, p + f.offsets[k], f.format[k]);
    }
  }, (x) => report(0.5 + x * 0.5));

  return { tables, skipped };
}

self.onmessage = (e) => {
  try {
    const { tables, skipped } = parse(e.data, (x) => self.postMessage({ progress: x }));
    const transfer = [];
    for (const t of Object.values(tables)) {
      for (const c of Object.values(t.cols)) if (c instanceof Float64Array) transfer.push(c.buffer);
    }
    self.postMessage({ done: true, tables, skipped }, transfer);
  } catch (err) {
    self.postMessage({ error: String(err && err.message || err) });
  }
};
