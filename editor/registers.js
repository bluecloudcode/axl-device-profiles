// Device profiles (F-18): a profile is a list of REGISTERS as a data sheet lists them -
// table, address, type, scaling - and this engine works out the Modbus requests.
//
//   { format: 2, id, name, vendor, model, version, source,
//     device: { unitId, baud, databits, parity, stopbits,       defaults for a device node
//               maxRegisters, maxBits, maxGap, writeFunction },  limits of the device
//     order: { byte, word } | 'ABCD' | 'CDAB' | 'BADC' | 'DCBA', default for all registers
//     registers: [ { name, label, table, address, type, access, unit, scale, offset,
//                    decimals, order, enum, labels, bit, bits, length, invalid,
//                    min, max, allowed, value } ] }
//
// (The first format - reads/decode blocks with offsets, plus commands - is gone; it was
// never released. "format": 2 marks the register list.)
//
// No Node-RED and no file access in here. A plain script: Node.js loads it with require,
// the profile editor in the browser with a script tag (window.AxlRegisters, after
// output-value.js) - one set of rules for the runtime and the editor.
(function (root) {
'use strict';
const outputValue = (typeof module !== 'undefined' && module.exports) ? require('./output-value') : root.AxlOutputValue;

const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
// table -> read function code, bit table?, write function codes
const TABLES = {
    coil: { read: 1, bit: true, write: true },
    discrete: { read: 2, bit: true, write: false },
    input: { read: 4, bit: false, write: false },
    holding: { read: 3, bit: false, write: true }
};
// type -> number of 16-bit registers (string: its `length`)
const TYPE_WORDS = { bool: 1, int16: 1, uint16: 1, hex: 1, enum: 1, flags: 1, bit: 1, bits: 1, bcd16: 1,
    int32: 2, uint32: 2, float32: 2, bcd32: 2, int64: 4, uint64: 4, float64: 4, string: 0 };
const TYPES = Object.keys(TYPE_WORDS);
// types a value can be WRITTEN as (a single bit of a register would need read-modify-write)
const WRITE_TYPES = ['bool', 'int16', 'uint16', 'enum', 'bcd16', 'int32', 'uint32', 'float32', 'bcd32', 'int64', 'uint64', 'float64'];
const SCALED = ['int16', 'uint16', 'int32', 'uint32', 'int64', 'uint64', 'float32', 'float64', 'bcd16', 'bcd32', 'bits'];
const ORDERS = { ABCD: { byte: 'big', word: 'big' }, CDAB: { byte: 'big', word: 'little' }, BADC: { byte: 'little', word: 'big' }, DCBA: { byte: 'little', word: 'little' } };
const PARITIES = ['none', 'odd', 'even'];
const INT_RANGE = { int16: [-32768, 32767], uint16: [0, 65535], enum: [0, 65535], int32: [-2147483648, 2147483647], uint32: [0, 4294967295],
    bcd16: [0, 9999], bcd32: [0, 99999999] };

const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const isNum = (v) => typeof v === 'number' && isFinite(v);

function wordsOf(reg) { return reg.type === 'string' ? reg.length : TYPE_WORDS[reg.type || 'uint16']; }
function typeOf(reg) { return reg.type || (TABLES[reg.table] && TABLES[reg.table].bit ? 'bool' : 'uint16'); }
function accessOf(reg) { return reg.access || 'r'; }
function normOrder(o) {
    if (typeof o === 'string') return ORDERS[o] || null;
    if (isObj(o)) return { byte: o.byte || 'big', word: o.word || 'big' };
    return null;
}
function orderOf(profile, reg) { return normOrder(reg.order) || normOrder(profile.order) || ORDERS.ABCD; }

// ------------------------------------------------------------------ validation
// -> null, or the first problem as text
function validateProfile(p) {
    if (!isObj(p)) return 'not an object';
    if (p.format !== 2) {
        return Array.isArray(p.reads) ? 'this profile is in the old format (reads / decode blocks), which is no longer supported: describe it as a register list ("format": 2)'
            : '"format" must be 2';
    }
    if (!p.id || typeof p.id !== 'string') return 'missing "id"';
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(p.id) || /^\.+$/.test(p.id)) return '"id" may only contain letters, digits, ".", "_" and "-"';
    if (p.order !== undefined && !validOrder(p.order)) return '"order": byte and word must be "big" or "little" (or ABCD / CDAB / BADC / DCBA)';
    const d = p.device;
    if (d !== undefined) {
        if (!isObj(d)) return '"device" must be an object';
        if (d.unitId !== undefined && !isInt(d.unitId, 1, 247)) return 'device.unitId must be 1..247';
        if (d.baud !== undefined && !isInt(d.baud, 300, 1000000)) return 'device.baud must be a baud rate (e.g. 19200)';
        if (d.databits !== undefined && !isInt(d.databits, 5, 8)) return 'device.databits must be 5..8';
        if (d.parity !== undefined && PARITIES.indexOf(d.parity) < 0) return 'device.parity must be none, odd or even';
        if (d.stopbits !== undefined && !isInt(d.stopbits, 1, 2)) return 'device.stopbits must be 1 or 2';
        if (d.maxRegisters !== undefined && !isInt(d.maxRegisters, 1, 125)) return 'device.maxRegisters must be 1..125';
        if (d.maxBits !== undefined && !isInt(d.maxBits, 1, 2000)) return 'device.maxBits must be 1..2000';
        if (d.maxGap !== undefined && !isInt(d.maxGap, 0, 124)) return 'device.maxGap must be 0..124';
        if (d.writeFunction !== undefined && ['auto', '6', '16'].indexOf(d.writeFunction) < 0) return 'device.writeFunction must be "auto", "6" or "16"';
    }
    if (!Array.isArray(p.registers) || !p.registers.length) return 'needs a non-empty "registers" list';
    const maxRegs = (d && d.maxRegisters) || 125;
    const names = new Set(), spans = [];
    for (let i = 0; i < p.registers.length; i++) {
        const r = p.registers[i];
        if (!isObj(r)) return 'register ' + (i + 1) + ': must be an object';
        if (typeof r.name !== 'string' || !NAME_RE.test(r.name)) return 'register ' + (i + 1) + ' "' + String(r.name).slice(0, 40) + '": names may only use letters, digits, _ . - (at most 64)';
        const w = 'register "' + r.name + '": ';
        if (names.has(r.name)) return w + 'the name is used twice';
        names.add(r.name);
        const t = TABLES[r.table];
        if (!t) return w + 'table must be coil, discrete, input or holding';
        if (!isInt(r.address, 0, 65535)) return w + 'address must be 0..65535 (the address on the wire, 0-based)';
        const type = typeOf(r);
        if (TYPES.indexOf(type) < 0) return w + 'unknown type "' + type + '" (' + TYPES.join(', ') + ')';
        if (t.bit && type !== 'bool') return w + 'a ' + r.table + ' is one bit: type must be bool';
        if (type === 'string' && !isInt(r.length, 1, maxRegs)) return w + 'a string needs length (registers, 2 characters each) 1..' + maxRegs;
        const n = wordsOf(Object.assign({}, r, { type: type }));
        if (r.address + n > 65536) return w + 'runs past address 65535';
        if (!t.bit && n > maxRegs) return w + 'needs ' + n + ' registers, more than one request may read (' + maxRegs + ')';
        const access = accessOf(r);
        if (['r', 'rw', 'w'].indexOf(access) < 0) return w + 'access must be r, rw or w';
        if (access !== 'r') {
            if (!t.write) return w + 'a ' + r.table + ' register can\'t be written: access must be r';
            if (WRITE_TYPES.indexOf(type) < 0) return w + 'type ' + type + ' can only be read: access must be r';
        }
        if (r.value !== undefined) {
            if (access !== 'w') return w + 'a fixed value makes it a command: access must be w';
            if (t.bit ? typeof r.value !== 'boolean' && r.value !== 0 && r.value !== 1 : !isNum(r.value)) return w + 'value must be ' + (t.bit ? 'true or false' : 'a number');
        }
        if (r.order !== undefined && !validOrder(r.order)) return w + 'order: byte and word must be "big" or "little" (or ABCD / CDAB / BADC / DCBA)';
        if (r.scale !== undefined && (!isNum(r.scale) || r.scale === 0)) return w + 'scale must be a number, not 0';
        if (r.offset !== undefined && !isNum(r.offset)) return w + 'offset must be a number';
        if ((r.scale !== undefined || r.offset !== undefined) && SCALED.indexOf(type) < 0) return w + 'type ' + type + ' has no scaling';
        if (r.decimals !== undefined && !isInt(r.decimals, 0, 20)) return w + 'decimals must be 0..20';
        for (const k of ['min', 'max']) if (r[k] !== undefined && !isNum(r[k])) return w + k + ' must be a number';
        if (r.min !== undefined && r.max !== undefined && r.min > r.max) return w + 'min is above max';
        if (r.allowed !== undefined && (!Array.isArray(r.allowed) || !r.allowed.every(isNum))) return w + 'allowed must be a list of numbers';
        if (type === 'enum' && r.enum !== undefined && !isObj(r.enum)) return w + 'enum must map codes to labels';
        if (type === 'flags' && r.labels !== undefined && !Array.isArray(r.labels)) return w + 'labels must be a list (bit 0 first)';
        if (type === 'bit' && !isInt(r.bit, 0, 15)) return w + 'type bit needs bit 0..15';
        if (type === 'bits' && (!isInt(r.bit, 0, 15) || !isInt(r.bits, 1, 16) || r.bit + r.bits > 16)) return w + 'type bits needs bit (first bit, 0..15) and bits (how many), inside one register';
        if (r.invalid !== undefined && ![].concat(r.invalid).every((x) => rawCode(x) !== null)) return w + 'invalid must be a raw value (or a list), e.g. 65535 or "0xFFFFFFFF"';
        // two registers may share addresses only as two views of exactly the same span (a
        // flag word shown as hex and as flags, single bits of one register), or when one
        // of them is a command (write only)
        for (const s of spans) {
            if (s.table !== r.table || r.address + n <= s.from || s.from + s.n <= r.address) continue;
            const same = s.from === r.address && s.n === n;
            if (!same && s.access !== 'w' && access !== 'w') return w + 'overlaps "' + s.name + '" (' + r.table + ' ' + s.from + (s.n > 1 ? '-' + (s.from + s.n - 1) : '') + ')';
        }
        spans.push({ table: r.table, from: r.address, n: n, name: r.name, access: access });
    }
    return null;
}
function validOrder(o) {
    if (typeof o === 'string') return !!ORDERS[o];
    return isObj(o) && ['big', 'little', undefined].indexOf(o.byte) >= 0 && ['big', 'little', undefined].indexOf(o.word) >= 0;
}
// an "invalid" code: a non-negative integer, or a string for values above 2^53 ("0xFFFF...")
function rawCode(x) {
    try {
        if (typeof x === 'number') return Number.isInteger(x) && x >= 0 ? BigInt(x) : null;
        if (typeof x === 'string' && /^(0x[0-9a-f]+|\d+)$/i.test(x)) return BigInt(x);
    } catch (e) { /* not a number */ }
    return null;
}

// ------------------------------------------------------------------ read plan
// The requests that read every readable register: per table sorted by address, joined
// while the gap is at most device.maxGap (default 0: never read a register the profile
// doesn't list - a device may answer exception 2 for it) and the request fits.
// -> [{ key, table, fc, address, quantity }]
function readPlan(profile) {
    const d = profile.device || {}, gap = d.maxGap || 0, plan = [];
    Object.keys(TABLES).forEach((table) => {
        const t = TABLES[table], lim = t.bit ? (d.maxBits || 2000) : (d.maxRegisters || 125);
        const spans = (profile.registers || []).filter((r) => r.table === table && accessOf(r) !== 'w')
            .map((r) => [r.address, r.address + wordsOf(Object.assign({}, r, { type: typeOf(r) })) - 1]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        let cur = null;
        spans.forEach(([a, e]) => {
            if (cur && a <= cur.to + 1 + gap && Math.max(e, cur.to) - cur.from + 1 <= lim) cur.to = Math.max(cur.to, e);
            else { cur = { table: table, fc: t.read, from: a, to: e }; plan.push(cur); }
        });
    });
    return plan.map((b) => ({ key: b.table + ':' + b.from, table: b.table, fc: b.fc, address: b.from, quantity: b.to - b.from + 1 }));
}

// ------------------------------------------------------------------ decode
// the value's bytes, most significant first, from its registers in the device's order
function valueBytes(words, ord) {
    const ws = ord.word === 'little' ? words.slice().reverse() : words;
    const out = [];
    ws.forEach((w) => { const hi = (w >> 8) & 0xFF, lo = w & 0xFF; if (ord.byte === 'little') out.push(lo, hi); else out.push(hi, lo); });
    return out;
}
function bytesToBig(bytes) { let v = 0n; bytes.forEach((b) => { v = (v << 8n) | BigInt(b); }); return v; }
function bcd(raw, digits) {
    let v = 0, mul = 1;
    for (let i = 0; i < digits; i++) { const n = Number((raw >> BigInt(4 * i)) & 0xFn); if (n > 9) return null; v += n * mul; mul *= 10; }
    return v;
}
// one register entry -> { value, code?, invalid? }
function decodeRegister(profile, reg, words) {
    const type = typeOf(reg), ord = orderOf(profile, reg);
    if (type === 'string') {
        const bytes = [];
        words.forEach((w) => { const hi = (w >> 8) & 0xFF, lo = w & 0xFF; if (ord.byte === 'little') bytes.push(lo, hi); else bytes.push(hi, lo); });
        const end = bytes.indexOf(0);
        return { value: String.fromCharCode.apply(null, end >= 0 ? bytes.slice(0, end) : bytes).replace(/[^\x20-\x7e\xa0-\xff]/g, '').trim() };
    }
    const bytes = valueBytes(words, ord), raw = bytesToBig(bytes);
    if (reg.invalid !== undefined && [].concat(reg.invalid).some((x) => rawCode(x) === raw)) {
        return { value: null, invalid: 'not available (the device reports the code for "no value")' };
    }
    const bitsN = BigInt(8 * bytes.length);
    let v;
    switch (type) {
        case 'bool': return { value: raw !== 0n };
        case 'hex': return { value: raw.toString(16).toUpperCase().padStart(4, '0') };   // "00A0"
        case 'enum': {
            const code = Number(raw), label = (reg.enum || {})[code];
            return { value: label === undefined ? 'unknown (' + code + ')' : label, code: code };
        }
        case 'flags': return { value: (reg.labels || []).filter((l, i) => l && (Number(raw) & (1 << i))) };
        case 'bit': return { value: !!(Number(raw) & (1 << reg.bit)) };
        case 'bits': v = (Number(raw) >> reg.bit) & ((1 << reg.bits) - 1); break;
        case 'int16': case 'int32': case 'int64': v = Number(BigInt.asIntN(Number(bitsN), raw)); break;
        case 'float32': case 'float64': {
            const dv = new DataView(new ArrayBuffer(bytes.length));
            bytes.forEach((b, i) => dv.setUint8(i, b));
            v = type === 'float32' ? dv.getFloat32(0) : dv.getFloat64(0);
            if (!isFinite(v)) return { value: null, invalid: 'invalid value (' + (isNaN(v) ? 'NaN' : 'infinite') + ')' };
            break;
        }
        case 'bcd16': case 'bcd32':
            v = bcd(raw, type === 'bcd16' ? 4 : 8);
            if (v === null) return { value: null, invalid: 'not a BCD value (0x' + raw.toString(16).toUpperCase() + ')' };
            break;
        default: v = Number(raw);                       // uint16 / uint32 / uint64
    }
    if (reg.scale !== undefined) v = v * reg.scale;
    if (reg.offset !== undefined) v = v + reg.offset;
    if (reg.decimals !== undefined) v = Number(v.toFixed(reg.decimals));
    return { value: v };
}

// results: { planKey: registers[] | bits[] }; refused: { planKey: reason } for requests
// the device answered with an exception. -> { fields, state, invalid, commands }, the
// what the device node sends and publishes
function decode(profile, results, refused) {
    const plan = readPlan(profile), fields = [], state = {}, invalid = {};
    (profile.registers || []).forEach((reg) => {
        if (accessOf(reg) === 'w') return;
        const type = typeOf(reg), n = wordsOf(Object.assign({}, reg, { type: type }));
        const blk = plan.find((b) => b.table === reg.table && reg.address >= b.address && reg.address + n <= b.address + b.quantity);
        let out;
        if (!blk) out = { value: null, invalid: 'not read' };
        else if (refused && refused[blk.key]) out = { value: null, invalid: refused[blk.key] };
        else {
            const data = (results || {})[blk.key], part = data && data.slice(reg.address - blk.address, reg.address - blk.address + n);
            if (!part || part.length !== n || part.some((x) => x === undefined)) out = { value: null, invalid: 'no data for this register' };
            else if (TABLES[reg.table].bit) out = { value: !!part[0] };
            else out = decodeRegister(profile, reg, part);
        }
        if (out.code !== undefined) state[reg.name + 'Code'] = out.code;
        state[reg.name] = out.value;
        if (out.invalid) invalid[reg.name] = out.invalid;
        if (reg.label) fields.push(Object.assign({ field: reg.name, label: reg.label, value: out.value, unit: reg.unit || '' }, out.invalid ? { invalid: out.invalid } : {}));
    });
    return { fields: fields, state: state, invalid: invalid, commands: commands(profile) };
}

// ------------------------------------------------------------------ writes
function findWritable(profile, name) {
    return (profile.registers || []).find((r) => accessOf(r) !== 'r' && r.name === name) || null;
}
// name -> { label, fixed } of everything that can be written (for the device node's messages)
function commands(profile) {
    const out = {};
    (profile.registers || []).forEach((r) => { if (accessOf(r) !== 'r') out[r.name] = { label: r.label || r.name, fixed: r.value !== undefined }; });
    return out;
}
function bigToWords(big, n, ord) {
    const words = [];
    for (let i = n - 1; i >= 0; i--) words.push(Number((big >> BigInt(16 * i)) & 0xFFFFn));
    const ws = ord.byte === 'little' ? words.map((w) => ((w & 0xFF) << 8) | (w >> 8)) : words;
    return ord.word === 'little' ? ws.reverse() : ws;
}
// the Modbus request that writes `payload` to the register / runs the command `name`.
// -> { request: { fc, address, values }, value: what goes on the wire, input: the value
//      written (engineering), limited?: { asked, to, limit, text } when min/max cut it }
function buildWrite(profile, name, payload) {
    const reg = findWritable(profile, name);
    if (!reg) throw new Error('the profile has nothing to write named "' + name + '"');
    const type = typeOf(reg), fixed = reg.value !== undefined;
    if (TABLES[reg.table].bit) {
        const on = fixed ? !!reg.value : outputValue(true, payload);
        return { request: { fc: 5, address: reg.address, values: [on] }, value: on, input: on, fixed: fixed, register: reg.name };
    }
    const ord = orderOf(profile, reg), n = wordsOf(Object.assign({}, reg, { type: type }));
    let v, raw, limited = null;
    if (fixed) { v = reg.value; raw = reg.value; } else {
        if (type === 'enum' && typeof payload === 'string' && isNaN(Number(payload))) {
            const code = Object.keys(reg.enum || {}).find((k) => String(reg.enum[k]).toLowerCase() === payload.trim().toLowerCase());
            if (code === undefined) throw new Error('"' + name + '": no value named "' + payload + '" (' + Object.keys(reg.enum || {}).map((k) => reg.enum[k]).join(', ') + ')');
            v = Number(code);
        } else if (type === 'bool') v = outputValue(true, payload) ? 1 : 0;
        else {
            try { v = outputValue(false, payload); } catch (e) { throw new Error('"' + name + '" needs a numeric value'); }
        }
        if (reg.allowed && reg.allowed.indexOf(v) < 0) throw new Error('"' + name + '": value must be one of ' + reg.allowed.join(', '));
        if (type === 'enum' && reg.enum && !reg.allowed && reg.enum[v] === undefined) throw new Error('"' + name + '": ' + v + ' is not one of ' + Object.keys(reg.enum).join(', '));
        // a value outside min..max is written as the limit, and the caller is told: the
        // user must see that what was asked isn't what was set
        const asked = v, u = reg.unit ? ' ' + reg.unit : '';
        if (reg.min !== undefined && v < reg.min) { v = reg.min; limited = { asked: asked, to: v, limit: 'min', text: asked + u + ' is below the minimum: ' + v + u + ' written' }; }
        if (reg.max !== undefined && v > reg.max) { v = reg.max; limited = { asked: asked, to: v, limit: 'max', text: asked + u + ' is above the maximum: ' + v + u + ' written' }; }
        raw = (v - (reg.offset || 0)) / (reg.scale || 1);
    }
    let words;
    if (type === 'float32' || type === 'float64') {
        const dv = new DataView(new ArrayBuffer(n * 2));
        if (type === 'float32') dv.setFloat32(0, raw); else dv.setFloat64(0, raw);
        if (type === 'float32' && !isFinite(dv.getFloat32(0))) throw new Error('"' + name + '": value ' + v + ' does not fit a float32');
        let big = 0n; for (let i = 0; i < n * 2; i++) big = (big << 8n) | BigInt(dv.getUint8(i));
        words = bigToWords(big, n, ord);
    } else {
        raw = Math.round(raw);
        if (!isFinite(raw)) throw new Error('"' + name + '" needs a numeric value');
        const rng = type === 'bool' ? [0, 1] : INT_RANGE[type];
        let big;
        if (rng) {
            if (raw < rng[0] || raw > rng[1]) throw new Error('"' + name + '": value ' + v + ' gives ' + raw + ', outside ' + type + ' (' + rng[0] + ' … ' + rng[1] + ')');
            big = BigInt(raw);
        } else {                                                   // int64 / uint64
            big = BigInt(raw);
            const lo = type === 'int64' ? -(1n << 63n) : 0n, hi = type === 'int64' ? (1n << 63n) - 1n : (1n << 64n) - 1n;
            if (big < lo || big > hi) throw new Error('"' + name + '": value ' + v + ' does not fit ' + type);
        }
        if (type === 'bcd16' || type === 'bcd32') {
            let b = 0n; String(raw).split('').reverse().forEach((ch, i) => { b |= BigInt(Number(ch)) << BigInt(4 * i); });
            big = b;
        }
        words = bigToWords(BigInt.asUintN(16 * n, big), n, ord);
    }
    const wf = (profile.device && profile.device.writeFunction) || 'auto';
    if (wf === '6' && n > 1) throw new Error('"' + name + '" needs ' + n + ' registers, but the profile says the device only takes function 6 (one register)');
    const fc = n === 1 && wf !== '16' ? 6 : 16;
    return Object.assign({ request: { fc: fc, address: reg.address, values: words }, value: words.length === 1 ? words[0] : words, input: v, fixed: fixed, register: reg.name },
        limited ? { limited: limited } : {});
}

// what a user interface needs to offer a write: a command button, on/off, a list of the
// enum's values, or a number with its limits
function writeControl(r) {
    const type = typeOf(r);
    if (r.value !== undefined) return { kind: 'command' };
    if (TABLES[r.table].bit || type === 'bool') return { kind: 'bool' };
    if (type === 'enum' && isObj(r.enum) && Object.keys(r.enum).length) {
        const codes = Object.keys(r.enum).map(Number).filter((c) => !r.allowed || r.allowed.indexOf(c) >= 0);
        return { kind: 'enum', options: codes.map((c) => ({ value: c, label: String(r.enum[c]) })) };
    }
    const w = { kind: 'number' };
    if (r.min !== undefined) w.min = r.min;
    if (r.max !== undefined) w.max = r.max;
    if (r.allowed) w.allowed = r.allowed;
    return w;
}

// ------------------------------------------------------------------ for the device node
// what a register offers as a channel: in (read), inout (read + write), out (write only)
function channelsOf(profile) {
    const out = [];
    (profile.registers || []).forEach((r) => {
        const a = accessOf(r);
        if (a === 'r' && !r.label) return;                         // in the state only
        const ch = { channel: r.name, label: r.label || r.name, unit: r.unit || '', dir: a === 'r' ? 'in' : a === 'rw' ? 'inout' : 'out', writable: a !== 'r' };
        if (a !== 'r') ch.write = writeControl(r);
        out.push(ch);
    });
    return out;
}

const api = { validateProfile, readPlan, decode, decodeRegister, buildWrite, commands, channelsOf, findWritable,
    TABLES, TYPES, TYPE_WORDS, WRITE_TYPES, SCALED, wordsOf, typeOf };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.AxlRegisters = api;
})(typeof window !== 'undefined' ? window : this);
