// The device profile editor (F-18): one plain script, no framework, no build step. It runs
// inside Node-RED (the edit tray, see plugins/axl-sidebar.html) and as a standalone page.
// It needs window.AxlRegisters (lib/registers.js - the same rules as the runtime) and
// window.PasteRules (lib/paste-rules.js).
//
//   const ed = AxlProfileEditor.create(container, {
//       profile,                      the profile to edit (a copy is taken), or null = new
//       host: {                       optional, what the page around it can do
//           targets(),                -> Promise<[{ id, label }]> devices to try on
//           read(profile, targetId),  -> Promise<{ results, refused }> (by read-plan key)
//           write(profile, targetId, name, value) -> Promise<{ input, limited? }>
//           sources(),                -> Promise<[{ id, label, group?, name? }]> existing profiles
//           loadSource(id)            -> Promise<profile>
//           catalog()                 -> Promise<{ repo, branch, ids }> the GitHub catalog a
//                                        profile can be submitted to (ids: what it holds)
//       },
//       showSources: true,            list the host's profiles in a panel on the left: click
//                                     opens one, "copy" starts a new profile from it
//                                     (without it: only a "Start from…" list in the bar)
//       onChange(profile, error)      after every edit
//   });
//   ed.getProfile(), ed.error(), ed.setProfile(p), ed.destroy()
//
// Everything a user or a file supplies goes into the page as text (textContent / value),
// never as HTML.
(function (root) {
    'use strict';

    const TABLES = ['holding', 'input', 'coil', 'discrete'];
    const TABLE_TEXT = { holding: 'holding register', input: 'input register', coil: 'coil', discrete: 'discrete input' };
    const TABLE_DIGIT = { coil: 0, discrete: 1, input: 3, holding: 4 };
    const ACCESS = [['r', 'read'], ['rw', 'read / write'], ['w', 'write only']];
    const ORDERS = [['ABCD', 'ABCD · big-endian (Modbus default)'], ['CDAB', 'CDAB · words swapped'], ['BADC', 'BADC · bytes swapped'], ['DCBA', 'DCBA · little-endian']];
    const BLANK = { format: 2, id: 'my-device', name: 'My device', vendor: '', version: '1.0.0', device: {}, registers: [] };

    // ------------------------------------------------------------------ small DOM helpers
    function el(tag, attrs, kids) {
        const e = document.createElement(tag);
        Object.keys(attrs || {}).forEach((k) => {
            const v = attrs[k];
            if (k === 'text') e.textContent = v;
            else if (k === 'class') e.className = v;
            else if (k === 'value') e.value = v;
            else if (k.indexOf('on') === 0) e.addEventListener(k.slice(2), v);
            else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
        });
        (kids || []).forEach((c) => { if (c != null && c !== false) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
        return e;
    }
    function clear(e) { e.textContent = ''; return e; }
    function select(options, value, onchange) {
        const s = el('select', { onchange: function () { onchange(s.value); } });
        options.forEach((o) => { const op = el('option', { value: o[0], text: o[1] }); if (String(o[0]) === String(value)) op.selected = true; s.appendChild(op); });
        s.value = value == null ? '' : String(value);
        return s;
    }
    function input(value, onchange, attrs) {
        const i = el('input', Object.assign({ type: 'text', value: value == null ? '' : String(value) }, attrs));
        i.addEventListener('change', function () { onchange(i.value.trim(), i); });
        return i;
    }
    const numOrUndef = (t) => (t === '' || isNaN(Number(t.replace(',', '.'))) ? undefined : Number(t.replace(',', '.')));
    const hex4 = (w) => ('000' + (w & 0xFFFF).toString(16).toUpperCase()).slice(-4);
    const fmt = (v) => (v === null || v === undefined ? '' : Array.isArray(v) ? (v.join(', ') || 'none') : typeof v === 'number' ? String(Number(v.toPrecision(10))) : String(v));

    // ------------------------------------------------------------------ addresses as the data sheet writes them
    // mode: 'wire' (0-based, as sent), 'one' (1-based), 'modicon' (40001 = holding 0)
    function showAddress(reg, mode) {
        if (mode === 'one') return String(reg.address + 1);
        if (mode === 'modicon') { const n = reg.address + 1; return String(TABLE_DIGIT[reg.table]) + (n > 9999 ? ('00000' + n).slice(-5) : ('0000' + n).slice(-4)); }
        return String(reg.address);
    }
    // -> { address, table? } or null. Hex (0x07D4, 07D4h) is always the wire address.
    function parseAddress(text, mode) {
        const t = String(text).trim();
        let m;
        if ((m = t.match(/^0x([0-9a-f]{1,4})$/i)) || (m = t.match(/^([0-9a-f]{1,4})h$/i))) return { address: parseInt(m[1], 16) };
        if (!/^\d{1,6}$/.test(t)) return null;
        const n = parseInt(t, 10);
        if (mode === 'modicon') {
            if (t.length < 5) return null;
            const table = Object.keys(TABLE_DIGIT).find((k) => String(TABLE_DIGIT[k]) === t[0]);
            const a = parseInt(t.slice(1), 10) - 1;
            return table && a >= 0 && a <= 65535 ? { address: a, table: table } : null;
        }
        const a = mode === 'one' ? n - 1 : n;
        return a >= 0 && a <= 65535 ? { address: a } : null;
    }

    // ------------------------------------------------------------------ the editor
    function create(container, opts) {
        opts = opts || {};
        const R = root.AxlRegisters, host = opts.host || {};
        if (!R) throw new Error('AxlRegisters (lib/registers.js) is not loaded');
        const st = {
            p: JSON.parse(JSON.stringify(opts.profile || BLANK)),
            sel: -1, addrMode: 'wire', view: 'table',
            raw: {},                    // test values: 'table:address' -> word | bit
            refused: {},                // read-plan key -> reason (from the device)
            targets: [], target: '', tryMsg: '', tryBusy: false,
            sources: [], srcMsg: '',    // existing profiles to start from
            catalog: null,              // { repo, branch, ids }: where "Submit to catalog" goes
            dirty: false, openId: opts.openId || null   // edited since it was opened; the source it was opened from
        };
        if (!st.p.device || typeof st.p.device !== 'object') st.p.device = {};
        if (!Array.isArray(st.p.registers)) st.p.registers = [];
        injectStyle();
        const rootEl = el('div', { class: 'axl-pe' });
        clear(container).appendChild(rootEl);

        function error() { return R.validateProfile(cleaned()); }
        // the profile as it is saved: no empty fields
        function cleaned() {
            const p = JSON.parse(JSON.stringify(st.p));
            Object.keys(p).forEach((k) => { if (p[k] === '' || p[k] == null) delete p[k]; });
            Object.keys(p.device || {}).forEach((k) => { if (p.device[k] === '' || p.device[k] == null) delete p.device[k]; });
            if (p.device && !Object.keys(p.device).length) delete p.device;
            p.format = 2;
            p.registers = (p.registers || []).map((r) => { const o = {}; Object.keys(r).forEach((k) => { if (r[k] !== '' && r[k] != null && !(k === 'access' && r[k] === 'r')) o[k] = r[k]; }); return o; });
            return p;
        }
        function changed() { st.dirty = true; render(); if (opts.onChange) opts.onChange(cleaned(), error()); }

        // --- test values -> decoded values, through the same engine as the runtime
        function decoded() {
            const p = cleaned();
            if (R.validateProfile(p)) return null;
            const results = {};
            R.readPlan(p).forEach((b) => {
                const a = []; let any = false;
                for (let i = 0; i < b.quantity; i++) { const v = st.raw[b.table + ':' + (b.address + i)]; a.push(v); if (v !== undefined) any = true; }
                if (any) results[b.key] = a;
            });
            return R.decode(p, results, st.refused);
        }
        function rawText(reg) {
            const n = R.TABLES[reg.table] && R.TABLES[reg.table].bit ? 1 : (R.wordsOf(Object.assign({}, reg, { type: R.typeOf(reg) })) || 1);
            const ws = [];
            for (let i = 0; i < n; i++) { const v = st.raw[reg.table + ':' + (reg.address + i)]; if (v === undefined) return ''; ws.push(v); }
            return R.TABLES[reg.table].bit ? (ws[0] ? '1' : '0') : ws.map(hex4).join(' ');
        }
        function setRaw(reg, text) {
            const bit = R.TABLES[reg.table].bit;
            const parts = text.replace(/0x/gi, '').split(/[\s,;]+/).filter(Boolean);
            const n = bit ? 1 : (R.wordsOf(Object.assign({}, reg, { type: R.typeOf(reg) })) || 1);
            for (let i = 0; i < n; i++) delete st.raw[reg.table + ':' + (reg.address + i)];
            if (!parts.length) return null;
            if (bit) { st.raw[reg.table + ':' + reg.address] = /^(1|true|on)$/i.test(parts[0]); return null; }
            // "44158000" as well as "4415 8000"
            const words = parts.length === 1 && parts[0].length > 4 ? parts[0].match(/.{1,4}/g) : parts;
            if (words.length !== n || !words.every((w) => /^[0-9a-f]{1,4}$/i.test(w))) return 'needs ' + n + ' register(s) in hex, e.g. ' + new Array(n).fill('0000').join(' ');
            words.forEach((w, i) => { st.raw[reg.table + ':' + (reg.address + i)] = parseInt(w, 16); });
            return null;
        }

        // ------------------------------------------------------------ render
        function render() {
            const err = error();
            clear(rootEl);
            // with the profile list: [ list | editor ], else the editor alone
            let main = rootEl;
            if (opts.showSources && host.loadSource) {
                main = el('div', { class: 'axl-pe-main' });
                rootEl.appendChild(el('div', { class: 'axl-pe-cols' }, [sourcePanel(), main]));
            }
            main.appendChild(toolbar(err));
            if (st.view === 'json') { main.appendChild(jsonView()); return; }
            if (st.view === 'paste') { main.appendChild(pasteView()); return; }
            if (st.view === 'submit') { main.appendChild(submitView()); return; }
            main.appendChild(header());
            main.appendChild(tablePart(err));
            if (st.sel >= 0 && st.p.registers[st.sel]) main.appendChild(detail(st.p.registers[st.sel]));
        }

        // put a loaded profile into the editor: as it is, or as a copy under a new id
        function take(p, asCopy, srcId) {
            const copy = JSON.parse(JSON.stringify(p));
            if (asCopy) {
                const taken = st.sources.map((x) => x.profileId);
                let nid = String(copy.id || 'profile') + '-copy', n = 2;
                while (taken.indexOf(nid) >= 0) nid = String(copy.id) + '-copy' + (n++);
                copy.id = nid; if (copy.name) copy.name = copy.name + ' (copy)';
            }
            st.p = copy; if (!st.p.device || typeof st.p.device !== 'object') st.p.device = {}; if (!Array.isArray(st.p.registers)) st.p.registers = [];
            st.sel = -1; st.raw = {}; st.refused = {}; st.view = 'table'; st.srcMsg = '';
            st.openId = asCopy ? null : srcId;
            if (asCopy) changed(); else { st.dirty = false; render(); if (opts.onChange) opts.onChange(cleaned(), error()); }
        }
        function openSource(src, asCopy) {
            const what = asCopy ? 'a copy of "' : '"';
            if (st.dirty && !root.confirm('Replace what is in the editor by ' + what + (src.name || src.label) + '"? Changes that are not saved are lost.')) return;
            host.loadSource(src.id).then(function (p) { take(p, asCopy, src.id); },
                function (e) { st.srcMsg = 'could not open "' + (src.name || src.label) + '": ' + ((e && e.message) || e); render(); });
        }
        // the host's profiles, by group (installed, catalog): click = open, copy = start from it
        function sourcePanel() {
            const box = el('div', { class: 'axl-pe-side' });
            const groups = [];
            st.sources.forEach((x) => { const g = x.group || 'Profiles'; if (groups.indexOf(g) < 0) groups.push(g); });
            if (!st.sources.length) box.appendChild(el('div', { class: 'axl-pe-muted', text: st.srcLoaded ? 'No profiles found.' : 'loading…' }));
            groups.forEach((g) => {
                box.appendChild(el('b', { text: g }));
                st.sources.filter((x) => (x.group || 'Profiles') === g).forEach((x) => {
                    box.appendChild(el('div', { class: 'axl-pe-item' + (x.id === st.openId ? ' on' : ''), title: 'open ' + (x.name || x.label), onclick: function () { openSource(x, false); } }, [
                        el('span', { text: x.name || x.label }),
                        el('button', { type: 'button', title: 'start a new profile from a copy of this one', text: 'copy', onclick: function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); openSource(x, true); } })
                    ]));
                });
            });
            if (st.srcMsg) box.appendChild(el('div', { class: 'axl-pe-bad', text: st.srcMsg }));
            return box;
        }

        function toolbar(err) {
            const views = [['table', 'Registers'], ['paste', 'Paste from data sheet'], ['json', 'JSON']].concat(st.catalog ? [['submit', 'Submit to catalog']] : []);
            const tabs = el('span', { class: 'axl-pe-seg' }, views.map((v) =>
                el('button', { type: 'button', class: st.view === v[0] ? 'on' : '', text: v[1], onclick: function () { st.view = v[0]; render(); } })));
            return el('div', { class: 'axl-pe-bar' }, [tabs, startFrom(),
                el('span', { class: err ? 'axl-pe-bad' : 'axl-pe-ok', text: err ? '✕ ' + err : '✓ valid · ' + st.p.registers.length + ' register(s)' })]);
        }
        // start from an existing profile (local store, catalog): everything is copied, under
        // a new id - the profile it came from is not changed
        function startFrom() {
            if (opts.showSources) return null;                  // the panel on the left does this
            if (!host.loadSource || !st.sources.length) return st.srcMsg ? el('span', { class: 'axl-pe-bad', text: st.srcMsg }) : null;
            const sel = select([['', 'Start from an existing profile…']].concat(st.sources.map((x) => [x.id, x.label])), '', function (id) {
                const src = st.sources.find((x) => x.id === id);
                if (!src) return;
                if (st.p.registers.length && !root.confirm('Replace what is in the editor by a copy of "' + src.label + '"?')) { render(); return; }
                st.srcMsg = '';
                host.loadSource(id).then(function (p) { take(p, true, id); },
                    function (e) { st.srcMsg = 'could not open "' + src.label + '": ' + ((e && e.message) || e); render(); });
            });
            return el('span', {}, [sel, st.srcMsg ? el('span', { class: 'axl-pe-bad', text: ' ' + st.srcMsg }) : null]);
        }

        function field(label, control, hint) {
            return el('label', { class: 'axl-pe-f' }, [el('span', { text: label }), control, hint ? el('small', { text: hint }) : null]);
        }
        function header() {
            const p = st.p, d = p.device;
            const set = (obj, k) => function (v) { obj[k] = v; changed(); };
            const setNum = (obj, k) => function (v) { const n = numOrUndef(v); if (n === undefined) delete obj[k]; else obj[k] = n; changed(); };
            const ord = typeof p.order === 'string' ? p.order : 'ABCD';
            return el('div', { class: 'axl-pe-hdr' }, [
                el('div', { class: 'axl-pe-grid' }, [
                    field('Id (file name)', input(p.id, set(p, 'id'))),
                    field('Name', input(p.name, set(p, 'name'))),
                    field('Vendor', input(p.vendor, set(p, 'vendor'))),
                    field('Model', input(p.model, set(p, 'model'))),
                    field('Version', input(p.version, set(p, 'version'))),
                    field('Source document', input(p.source, set(p, 'source'), { placeholder: 'manual, table …' })),
                    field('Byte / word order', select(ORDERS, ord, function (v) { if (v === 'ABCD') delete p.order; else p.order = v; changed(); }), 'for values of more than one register')
                ]),
                el('details', { class: 'axl-pe-dev', open: Object.keys(d).length > 0 }, [
                    el('summary', { text: 'Device: serial settings and limits' }),
                    el('div', { class: 'axl-pe-grid' }, [
                        field('Unit id (factory)', input(d.unitId, setNum(d, 'unitId'), { placeholder: '1…247' })),
                        field('Baud rate', input(d.baud, setNum(d, 'baud'), { placeholder: 'e.g. 19200' })),
                        field('Data bits', select([['', '-'], ['7', '7'], ['8', '8']], d.databits || '', function (v) { if (v) d.databits = Number(v); else delete d.databits; changed(); })),
                        field('Parity', select([['', '-'], ['none', 'none'], ['odd', 'odd'], ['even', 'even']], d.parity || '', function (v) { if (v) d.parity = v; else delete d.parity; changed(); })),
                        field('Stop bits', select([['', '-'], ['1', '1'], ['2', '2']], d.stopbits || '', function (v) { if (v) d.stopbits = Number(v); else delete d.stopbits; changed(); })),
                        field('Registers per request', input(d.maxRegisters, setNum(d, 'maxRegisters'), { placeholder: '125' }), 'the most one read may ask for'),
                        field('Read across gaps of', input(d.maxGap, setNum(d, 'maxGap'), { placeholder: '0' }), 'registers not in the profile; 0 = never'),
                        field('Write with', select([['', 'automatic (6 for one register, 16 for more)'], ['16', 'function 16 only'], ['6', 'function 6 only']], d.writeFunction || '',
                            function (v) { if (v) d.writeFunction = v; else delete d.writeFunction; changed(); }))
                    ])
                ])
            ]);
        }

        function planText() {
            const p = cleaned();
            if (R.validateProfile(p)) return '';
            const plan = R.readPlan(p);
            return plan.length + ' request(s): ' + plan.map((b) => b.table + ' ' + b.address + (b.quantity > 1 ? '-' + (b.address + b.quantity - 1) : '')).join(' · ');
        }
        function tablePart(err) {
            const regs = st.p.registers, dec = decoded();
            const bad = err && (err.match(/^register (?:\d+ )?"([^"]+)"/) || [])[1];
            const tbl = el('table', { class: 'axl-pe-tbl' });
            tbl.appendChild(el('tr', {}, ['Address', 'Table', 'Name', 'Label', 'Type', 'Scale', 'Unit', 'Access', 'Raw', 'Value'].map((h) => el('th', { text: h }))));
            regs.forEach((r, i) => {
                const type = R.typeOf(r), val = dec && r.access !== 'w' ? dec.state[r.name] : undefined, inv = dec && dec.invalid[r.name];
                const hasRaw = rawText(r) !== '' || (inv && inv !== 'no data for this register');
                tbl.appendChild(el('tr', { class: (i === st.sel ? 'sel ' : '') + (r.name === bad ? 'err' : ''), onclick: function () { st.sel = i; render(); } }, [
                    el('td', { text: showAddress(r, st.addrMode) }),
                    el('td', {}, [el('span', { class: 'axl-pe-tag ' + r.table, text: r.table })]),
                    el('td', { text: r.name }), el('td', { text: r.label || '' }),
                    el('td', { text: r.value !== undefined ? 'command = ' + r.value : type + (type === 'string' ? ' (' + (r.length || '?') + ')' : type === 'bit' ? ' ' + r.bit : type === 'bits' ? ' ' + r.bit + '+' + r.bits : '') }),
                    el('td', { text: r.scale !== undefined || r.offset !== undefined ? '×' + (r.scale === undefined ? 1 : r.scale) + (r.offset ? (r.offset > 0 ? ' +' : ' ') + r.offset : '') : '' }),
                    el('td', { text: r.unit || '' }), el('td', { text: r.access || 'r' }),
                    el('td', { class: 'axl-pe-mono', text: rawText(r) }),
                    el('td', { class: inv && hasRaw ? 'axl-pe-bad' : 'axl-pe-ok', text: !hasRaw ? '' : inv ? inv : fmt(val) + (r.unit && typeof val === 'number' ? ' ' + r.unit : '') })
                ]));
            });
            if (!regs.length) tbl.appendChild(el('tr', {}, [el('td', { colspan: 10, class: 'axl-pe-muted', text: 'No registers yet: add one, or paste a table from the data sheet.' })]));
            const addrSel = select([['wire', 'as sent (0-based)'], ['one', '1-based'], ['modicon', 'Modicon (40001 = holding 0)']], st.addrMode, function (v) { st.addrMode = v; render(); });
            return el('div', {}, [
                el('div', { class: 'axl-pe-bar' }, [
                    el('button', { type: 'button', text: '+ Register', onclick: addRegister }),
                    el('button', { type: 'button', text: 'Sort by address', onclick: function () {
                        const cur = st.p.registers[st.sel];
                        st.p.registers.sort((a, b) => TABLES.indexOf(a.table) - TABLES.indexOf(b.table) || a.address - b.address);
                        st.sel = st.p.registers.indexOf(cur); changed();
                    } }),
                    el('label', {}, ['Addresses shown ', addrSel]),
                    el('span', { class: 'axl-pe-muted axl-pe-grow', text: planText() })
                ]),
                tryBar(),
                el('div', { class: 'axl-pe-scroll' }, [tbl])
            ]);
        }

        // --- try on a device (Node-RED), or with values typed into "Test raw"
        function tryBar() {
            if (!host.read) {
                return el('div', { class: 'axl-pe-muted axl-pe-try', text: 'To check the decoding, select a register and type the raw value you read from the device into "Test raw".' });
            }
            const sel = select([['', st.targets.length ? '- pick a device -' : '- no AXL device nodes deployed -']].concat(st.targets.map((t) => [t.id, t.label])), st.target, function (v) { st.target = v; render(); });
            return el('div', { class: 'axl-pe-bar axl-pe-try' }, [
                el('b', { text: 'Try on device' }), sel,
                el('button', { type: 'button', text: st.tryBusy ? 'reading…' : 'Read', disabled: !st.target || st.tryBusy || !!error(), onclick: doRead }),
                el('span', { class: /fail|refus|error|not /i.test(st.tryMsg) ? 'axl-pe-bad' : 'axl-pe-muted', text: st.tryMsg })
            ]);
        }
        function doRead() {
            st.tryBusy = true; st.tryMsg = ''; render();
            const p = cleaned(), t0 = Date.now();
            host.read(p, st.target).then(function (res) {
                st.raw = {}; st.refused = res.refused || {};
                R.readPlan(p).forEach((b) => { (res.results[b.key] || []).forEach((v, i) => { st.raw[b.table + ':' + (b.address + i)] = v; }); });
                const nr = Object.keys(st.refused).length;
                st.tryMsg = Object.keys(res.results || {}).length + ' request(s) answered in ' + (Date.now() - t0) + ' ms' + (nr ? ', ' + nr + ' refused by the device' : '');
            }, function (e) { st.tryMsg = 'failed: ' + ((e && e.message) || e); }).then(function () { st.tryBusy = false; render(); });
        }

        function addRegister() {
            const regs = st.p.registers, last = regs[regs.length - 1];
            let n = 1; while (regs.some((r) => r.name === 'register' + n)) n++;
            regs.push({ name: 'register' + n, label: '', table: last ? last.table : 'holding',
                address: last ? last.address + (R.TABLES[last.table].bit ? 1 : (R.wordsOf(Object.assign({}, last, { type: R.typeOf(last) })) || 1)) : 0, type: last && R.TABLES[last.table].bit ? 'bool' : 'uint16' });
            st.sel = regs.length - 1; changed();
        }

        // --- one register
        function detail(r) {
            const type = R.typeOf(r), bit = R.TABLES[r.table] && R.TABLES[r.table].bit;
            const set = (k) => function (v) { if (v === '') delete r[k]; else r[k] = v; changed(); };
            const setNum = (k) => function (v) { const n = numOrUndef(v); if (n === undefined) delete r[k]; else r[k] = n; changed(); };
            const words = bit ? 1 : (R.wordsOf(Object.assign({}, r, { type: type })) || 1);
            const writable = R.TABLES[r.table].write && R.WRITE_TYPES.indexOf(type) >= 0;
            const f = [];
            f.push(field('Table', select(TABLES.map((t) => [t, TABLE_TEXT[t]]), r.table, function (v) {
                r.table = v;
                if (R.TABLES[v].bit) { r.type = 'bool'; ['scale', 'offset', 'decimals', 'order', 'enum', 'labels', 'bit', 'bits', 'length', 'invalid', 'min', 'max', 'allowed'].forEach((k) => delete r[k]); if (typeof r.value === 'number') r.value = !!r.value; } else if (r.type === 'bool' && typeof r.value === 'boolean') delete r.value;
                if (!R.TABLES[v].write) { delete r.access; delete r.value; }
                changed();
            })));
            const addrMsg = el('small', { class: 'axl-pe-bad' });
            f.push(field('Address', input(showAddress(r, st.addrMode), function (v) {
                const a = parseAddress(v, st.addrMode);
                if (!a) { addrMsg.textContent = st.addrMode === 'modicon' ? 'e.g. 40005 (or hex 0x07D4 for the address as sent)' : 'a number, or hex 0x07D4'; return; }
                r.address = a.address; if (a.table) r.table = a.table;
                changed();
            }), 'as sent: ' + r.table + ' ' + r.address + ' (0x' + hex4(r.address) + ')'));
            f[f.length - 1].appendChild(addrMsg);
            f.push(field('Name', input(r.name, function (v) { r.name = v; changed(); }), 'letters, digits, _ . - : the channel is named after it'));
            f.push(field('Label', input(r.label, set('label')), r.access === 'w' || r.label ? '' : 'without a label it is read, but not shown as a channel'));
            if (!bit) {
                f.push(field('Type', select(R.TYPES.map((t) => [t, t + (R.TYPE_WORDS[t] > 1 ? ' · ' + R.TYPE_WORDS[t] + ' registers' : '')]), type, function (v) {
                    r.type = v;
                    if (R.SCALED.indexOf(v) < 0) { delete r.scale; delete r.offset; delete r.decimals; }
                    if (v !== 'enum') delete r.enum;
                    if (v !== 'flags') delete r.labels;
                    if (v !== 'bit' && v !== 'bits') { delete r.bit; delete r.bits; } else if (r.bit === undefined) r.bit = 0;
                    if (v === 'bits' && r.bits === undefined) r.bits = 1;
                    if (v === 'bit') delete r.bits;
                    if (v !== 'string') delete r.length; else if (!r.length) r.length = 8;
                    if (R.WRITE_TYPES.indexOf(v) < 0) { delete r.access; delete r.value; }
                    changed();
                })));
                if (type === 'string') f.push(field('Length (registers)', input(r.length, setNum('length')), '2 characters per register'));
                if (type === 'bit' || type === 'bits') f.push(field(type === 'bit' ? 'Bit' : 'First bit', input(r.bit, setNum('bit')), '0 = lowest bit … 15'));
                if (type === 'bits') f.push(field('Number of bits', input(r.bits, setNum('bits'))));
                if (R.SCALED.indexOf(type) >= 0) {
                    f.push(field('Scale', input(r.scale, setNum('scale'), { placeholder: '1' }), 'value = raw × scale + offset'));
                    f.push(field('Offset', input(r.offset, setNum('offset'), { placeholder: '0' })));
                    f.push(field('Decimals', input(r.decimals, setNum('decimals'))));
                }
                f.push(field('Unit', input(r.unit, set('unit'))));
                // also for one register: some devices swap the two bytes
                f.push(field('Byte / word order', select([['', 'as the profile']].concat(ORDERS), typeof r.order === 'string' ? r.order : '', function (v) { if (v) r.order = v; else delete r.order; changed(); })));
                if (type !== 'string' && type !== 'flags' && type !== 'bit') {
                    f.push(field('"No value" codes', input(r.invalid === undefined ? '' : [].concat(r.invalid).join(', '), function (v) {
                        const list = v.split(/[\s,;]+/).filter(Boolean).map((x) => (/^0x/i.test(x) && x.length > 10 ? x : Number(x)));
                        if (!list.length) delete r.invalid; else r.invalid = list.length === 1 ? list[0] : list;
                        changed();
                    }, { placeholder: 'e.g. 65535 or 0x8000' }), 'raw values that mean "not available"'));
                }
            }
            if (R.TABLES[r.table].write) {
                f.push(field('Access', select(ACCESS.filter((a) => a[0] === 'r' || writable), r.access || 'r', function (v) {
                    if (v === 'r') delete r.access; else r.access = v;
                    if (v !== 'w') delete r.value;
                    changed();
                }), writable ? '' : 'type ' + type + ' can only be read'));
            }
            if (r.access === 'w') {
                f.push(field('Fixed value (command)', input(r.value === undefined ? '' : String(r.value), function (v) {
                    if (v === '') delete r.value; else r.value = bit ? /^(1|true|on)$/i.test(v) : numOrUndef(v);
                    changed();
                }, { placeholder: bit ? 'true / false' : 'raw value, e.g. 160' }), 'with a value it is a command button; empty = a value is written'));
            }
            if (r.access === 'rw' || (r.access === 'w' && r.value === undefined)) {
                if (!bit && type !== 'enum') { f.push(field('Minimum', input(r.min, setNum('min')), 'a lower value is written as this, and reported')); f.push(field('Maximum', input(r.max, setNum('max')))); }
                if (!bit) f.push(field('Allowed values', input((r.allowed || []).join(', '), function (v) { const l = v.split(/[\s,;]+/).filter(Boolean).map(Number).filter((x) => !isNaN(x)); if (l.length) r.allowed = l; else delete r.allowed; changed(); }), 'empty = any value in range'));
            }
            const box = el('div', { class: 'axl-pe-detail' }, [
                el('div', { class: 'axl-pe-bar' }, [el('b', { text: 'Register: ' + r.name }), el('span', { class: 'axl-pe-grow' }),
                    el('button', { type: 'button', text: 'Duplicate', onclick: function () {
                        const c = JSON.parse(JSON.stringify(r)); let n = 2; while (st.p.registers.some((x) => x.name === r.name + n)) n++;
                        c.name = r.name + n; c.address = r.address + words; st.p.registers.splice(st.sel + 1, 0, c); st.sel++; changed();
                    } }),
                    el('button', { type: 'button', text: 'Delete', onclick: function () { st.p.registers.splice(st.sel, 1); st.sel = Math.min(st.sel, st.p.registers.length - 1); changed(); } }),
                    el('button', { type: 'button', text: 'Close', onclick: function () { st.sel = -1; render(); } })]),
                el('div', { class: 'axl-pe-grid' }, f)
            ]);
            if (type === 'enum') box.appendChild(listEditor('Values (one per line: code = label)', Object.keys(r.enum || {}).map((k) => k + ' = ' + r.enum[k]).join('\n'), function (text) {
                const map = {}; text.split('\n').forEach((l) => { const m = l.match(/^\s*(0x[0-9a-f]+|-?\d+)\s*[=:]\s*(.+?)\s*$/i); if (m) map[/^0x/i.test(m[1]) ? parseInt(m[1], 16) : Number(m[1])] = m[2]; });
                if (Object.keys(map).length) r.enum = map; else delete r.enum; changed();
            }));
            if (type === 'flags') box.appendChild(listEditor('Bit labels (one per line, bit 0 first; an empty line skips a bit)', (r.labels || []).join('\n'), function (text) {
                const l = text.split('\n').map((x) => x.trim()); while (l.length && !l[l.length - 1]) l.pop();
                if (l.length) r.labels = l; else delete r.labels; changed();
            }));
            if (r.access !== 'w') box.appendChild(testBox(r, type, words, bit));
            if (host.write && st.target && (r.access === 'rw' || r.access === 'w')) box.appendChild(writeBox(r));
            return box;
        }
        function listEditor(label, text, apply) {
            const ta = el('textarea', { rows: 5, spellcheck: 'false' }); ta.value = text;
            ta.addEventListener('change', function () { apply(ta.value); });
            return el('label', { class: 'axl-pe-f axl-pe-wide' }, [el('span', { text: label }), ta]);
        }
        // the raw value of this register, and what each byte order makes of it
        function testBox(r, type, words, bit) {
            const msg = el('small', { class: 'axl-pe-bad' });
            const dec = decoded();
            const inv = dec && dec.invalid[r.name], val = dec ? dec.state[r.name] : undefined, has = rawText(r) !== '';
            const kids = [field('Test raw' + (bit ? ' (0 / 1)' : ' (hex)'), input(rawText(r), function (v) { const e = setRaw(r, v); if (e) { msg.textContent = e; return; } st.refused = {}; render(); },
                { placeholder: bit ? '1' : new Array(words).fill('0000').join(' '), class: 'axl-pe-mono' }), 'what the device sends for this register'),
            el('span', { class: 'axl-pe-f' }, [el('span', { text: 'Decodes to' }), el('b', { class: has && inv ? 'axl-pe-bad' : '', text: !has ? '-' : inv || (fmt(val) + (r.unit && typeof val === 'number' ? ' ' + r.unit : '')) })])];
            const box = el('div', { class: 'axl-pe-test' }, [el('div', { class: 'axl-pe-grid' }, kids), msg]);
            // more than one register: show the value in every byte order, to find the right one
            if (has && words > 1 && type !== 'string') {
                const cur = typeof r.order === 'string' ? r.order : (typeof st.p.order === 'string' ? st.p.order : 'ABCD');
                const ws = []; for (let i = 0; i < words; i++) ws.push(st.raw[r.table + ':' + (r.address + i)]);
                box.appendChild(el('div', { class: 'axl-pe-orders' }, [el('span', { class: 'axl-pe-muted', text: 'In each byte order (click the one that matches the device\'s display): ' })].concat(ORDERS.map((o) => {
                    const d = R.decodeRegister({ order: o[0] }, Object.assign({}, r, { order: o[0] }), ws);
                    return el('button', { type: 'button', class: o[0] === cur ? 'on' : '', title: o[1], text: o[0] + ': ' + (d.invalid ? 'no value' : fmt(d.value)),
                        onclick: function () { if (o[0] === (typeof st.p.order === 'string' ? st.p.order : 'ABCD')) delete r.order; else r.order = o[0]; changed(); } });
                }))));
            }
            return box;
        }
        // a write to the real device: only on a click, and after a confirmation
        function writeBox(r) {
            const fixed = r.value !== undefined, msg = el('span', { class: 'axl-pe-muted' });
            const inp = fixed ? null : el('input', { type: 'text', placeholder: 'value' + (r.unit ? ' in ' + r.unit : '') });
            const btn = el('button', { type: 'button', text: fixed ? 'Send "' + (r.label || r.name) + '"' : 'Write', onclick: function () {
                const v = fixed ? null : inp.value.trim();
                if (!fixed && v === '') { msg.textContent = 'enter a value'; return; }
                const what = fixed ? 'Send the command "' + (r.label || r.name) + '"' : 'Write ' + v + (r.unit ? ' ' + r.unit : '') + ' to "' + (r.label || r.name) + '"';
                if (!root.confirm(what + ' on the real device?')) return;
                msg.className = 'axl-pe-muted'; msg.textContent = 'writing…';
                host.write(cleaned(), st.target, r.name, v).then(function (res) {
                    msg.className = res && res.limited ? 'axl-pe-bad' : 'axl-pe-ok';
                    msg.textContent = res && res.limited ? res.limited.text : 'written' + (res && res.input !== undefined && !fixed ? ': ' + res.input : '');
                }, function (e) { msg.className = 'axl-pe-bad'; msg.textContent = 'failed: ' + ((e && e.message) || e); });
            } });
            return el('div', { class: 'axl-pe-bar axl-pe-test' }, [el('b', { text: 'Write to the device' }), inp, btn, msg]);
        }

        // --- JSON view
        function jsonView() {
            const ta = el('textarea', { class: 'axl-pe-json axl-pe-mono', spellcheck: 'false' });
            ta.value = JSON.stringify(cleaned(), null, 2);
            const msg = el('span', { class: 'axl-pe-bad' });
            ta.addEventListener('change', function () {
                let p;
                try { p = JSON.parse(ta.value); } catch (e) { msg.textContent = 'not valid JSON: ' + e.message; return; }
                if (!p || typeof p !== 'object' || Array.isArray(p)) { msg.textContent = 'a profile is an object { … }'; return; }
                st.p = p; if (!st.p.device || typeof st.p.device !== 'object') st.p.device = {}; if (!Array.isArray(st.p.registers)) st.p.registers = [];
                st.sel = -1; st.view = 'json'; changed();
            });
            return el('div', {}, [el('div', { class: 'axl-pe-muted', text: 'The profile as it is saved. Edits here are taken over when you leave the field.' }), msg, ta]);
        }

        // --- submit to the catalog on GitHub: GitHub's own editor, with the file filled in.
        // No token here: the user signs in at GitHub, and commits or - without write access -
        // GitHub makes a pull request. Too long for a link, or already in the catalog: copy
        // the profile and paste it there.
        function submitView() {
            const cat = st.catalog, err = error();
            const box = el('div', { class: 'axl-pe-submit' });
            if (err) { box.appendChild(el('b', { text: 'Submit to the catalog' })); box.appendChild(el('div', { class: 'axl-pe-bad', text: 'Not yet: the profile is not valid - ' + err })); return box; }
            const p = cleaned(), file = String(p.id).replace(/[^A-Za-z0-9._-]/g, '_') + '.json', path = 'profiles/' + file;
            const body = JSON.stringify(p, null, 2) + '\n', gh = 'https://github.com/' + cat.repo + '/';
            const exists = (cat.ids || []).indexOf(p.id) >= 0;
            const link = gh + 'new/' + cat.branch + '?filename=' + encodeURIComponent(path) + '&value=' + encodeURIComponent(body);
            const fits = !exists && link.length <= 6000;      // longer links are not reliable
            const open = exists ? gh + 'edit/' + cat.branch + '/' + path : (fits ? link : gh + 'new/' + cat.branch + '?filename=' + encodeURIComponent(path));
            const note = el('span', { class: 'axl-pe-ok' });
            box.appendChild(el('b', { text: (exists ? 'Update "' : 'Add "') + p.id + (exists ? '" in the catalog' : '" to the catalog') }));
            box.appendChild(el('div', { class: 'axl-pe-ok', text: '✓ the profile is valid (the same rules as Node-RED and the catalog\'s own check)' }));
            const steps = el('ol');
            if (fits) steps.appendChild(el('li', { text: 'Press the button: GitHub\'s editor opens with the file name and the profile filled in.' }));
            else {
                // GitHub takes content from a link only for a NEW file that is short enough: here
                // the profile travels on the clipboard
                steps.appendChild(el('li', { text: 'Press the button: the profile is copied, and GitHub\'s editor opens ' + (exists ? 'on the file as it is in the catalog now - your changes are not in it yet.' : 'with the file name filled in (the profile is too long to pass in a link).') }));
                steps.appendChild(el('li', { text: 'In GitHub\'s editor: click in the file text, ' + (exists ? 'select everything (Ctrl+A) and paste (Ctrl+V): your version replaces the old one.' : 'and paste (Ctrl+V).') }));
            }
            steps.appendChild(el('li', { text: 'Sign in to GitHub if asked, describe the change and press "Commit changes" or "Propose changes" (GitHub makes a pull request when you can\'t write to the catalog).' }));
            steps.appendChild(el('li', { text: 'The catalog checks the file and adds it to its list by itself: nothing else to edit.' }));
            box.appendChild(steps);
            // copy: the clipboard API (needs https or localhost), else the old way through a text box
            const copyText = function () {
                const nav = root.navigator;
                if (nav && nav.clipboard && nav.clipboard.writeText) return nav.clipboard.writeText(body).then(function () { return true; }, function () { return oldCopy(); });
                return Promise.resolve(oldCopy());
            };
            const oldCopy = function () {
                try {
                    const ta = el('textarea'); ta.value = body; box.appendChild(ta); ta.select();
                    const ok = document.execCommand && document.execCommand('copy');
                    box.removeChild(ta);
                    return !!ok;
                } catch (e) { return false; }
            };
            const go = function () { root.open(open, '_blank', 'noopener'); };
            box.appendChild(el('div', { class: 'axl-pe-bar' }, [
                fits ? el('button', { type: 'button', class: 'axl-pe-pri', text: 'Open GitHub', onclick: go })
                    : el('button', { type: 'button', class: 'axl-pe-pri', text: 'Copy the profile and open GitHub', onclick: function () {
                        copyText().then(function (ok) {
                            note.className = ok ? 'axl-pe-ok' : 'axl-pe-bad';
                            note.textContent = ok ? 'copied - now paste it in GitHub\'s editor' + (exists ? ' over the old text (Ctrl+A, Ctrl+V)' : ' (Ctrl+V)')
                                : 'copying is blocked in this browser: copy the text from the JSON tab, then paste it in GitHub\'s editor';
                            go();
                        });
                    } }),
                note
            ]));
            box.appendChild(el('div', { class: 'axl-pe-muted', text: 'File in the catalog: ' + cat.repo + '/' + path + '. The profile in the editor is submitted as it is now - also when it is not saved yet.' }));
            return box;
        }

        // --- paste a register table from a data sheet (lib/paste-rules.js)
        const paste = { text: '', style: 'auto', table: 'holding', roles: null, res: null, rows: [] };
        function runPaste(keepRoles) {
            const P = root.PasteRules;
            if (!keepRoles) paste.roles = null;
            paste.res = paste.text.trim() ? P.parse(paste.text, { style: paste.style, table: paste.table, roles: paste.roles || undefined }) : null;
            paste.rows = paste.res ? paste.res.registers.map((r) => Object.assign({}, r, { accepted: r.suggestions.map((s) => s.sure) })) : [];
        }
        function pasteApplied(r) {
            const o = { name: r.name, label: r.label, table: r.table, address: r.address, type: r.type };
            if (r.unit) o.unit = r.unit;
            if (r.type === 'string') o.length = r.length || 8;
            r.suggestions.forEach((s, k) => {
                if (!r.accepted[k]) return;
                if (s.kind === 'scale') { o.scale = s.value; if (s.offset) o.offset = s.offset; }
                if (s.kind === 'enum') { o.enum = s.value; o.type = 'enum'; }
                if (s.kind === 'bits') { o.labels = s.value.map((x) => x || ''); o.type = 'flags'; }
                if (s.kind === 'range') { o.min = s.min; o.max = s.max; }
                if (s.kind === 'merge32') { o.type = 'uint32'; o.label = String(o.label).replace(/\s*\(?\s*high[^)]*\)?/i, ' ').trim(); }
            });
            // what the profile allows: a bit table is bool; only writable tables and types get rw
            if (R.TABLES[o.table].bit) { o.type = 'bool'; delete o.scale; delete o.offset; delete o.enum; delete o.labels; delete o.unit; }
            if (r.access !== 'r' && R.TABLES[o.table].write && R.WRITE_TYPES.indexOf(o.type) >= 0) o.access = r.access === 'w' ? 'w' : 'rw';
            if (o.access === undefined || o.type === 'enum') { delete o.min; delete o.max; }
            if (R.SCALED.indexOf(o.type) < 0) { delete o.scale; delete o.offset; }
            return o;
        }
        function pasteView() {
            if (!root.PasteRules) return el('div', { class: 'axl-pe-bad', text: 'The paste rules (lib/paste-rules.js) are not loaded.' });
            const P = root.PasteRules, res = paste.res;
            const ta = el('textarea', { class: 'axl-pe-paste axl-pe-mono', spellcheck: 'false', placeholder: 'Paste the register table here: from a spreadsheet, a web page, or a PDF data sheet (whole table at once)…' });
            ta.value = paste.text;
            ta.addEventListener('change', function () { paste.text = ta.value; runPaste(false); render(); });
            ta.addEventListener('paste', function () { setTimeout(function () { paste.text = ta.value; runPaste(false); render(); }, 0); });
            const out = [el('div', { class: 'axl-pe-muted', text: 'Plain rules in this page: nothing is sent anywhere. The rules guess, you check every row, then import.' }), ta];
            if (!res) return el('div', {}, out);
            const info = res.info;
            out.push(el('div', { class: 'axl-pe-bar' }, [
                el('span', { text: res.registers.length + ' register(s) found' + (info.continued ? ', ' + info.continued + ' continuation line(s) attached' : '') }),
                el('label', {}, ['Address style ', select([['auto', 'automatic'], ['hex', 'hex (07 D4)'], ['asis', 'decimal, as written'], ['onebased', 'decimal, 1-based'], ['modicon', 'Modicon (40001)']], paste.style, function (v) { paste.style = v; runPaste(true); render(); })]),
                el('label', {}, ['Table ', select(TABLES.map((t) => [t, t]), paste.table, function (v) { paste.table = v; runPaste(true); render(); })])
            ]));
            (info.notes || []).forEach((n) => out.push(el('div', { class: 'axl-pe-note', text: n })));
            if (info.roles && info.mode !== 'words') {
                out.push(el('div', { class: 'axl-pe-bar' }, [el('span', { text: 'Columns: ' })].concat(info.roles.map((role, c) =>
                    el('label', {}, [(info.headers && info.headers[c] ? info.headers[c] : 'column ' + (c + 1)) + ' ', select(P.ROLES.map((x) => [x, x]), role, function (v) { paste.roles = info.roles.slice(); paste.roles[c] = v; runPaste(true); render(); })])))));
            }
            const tbl = el('table', { class: 'axl-pe-tbl' });
            tbl.appendChild(el('tr', {}, ['', 'Address', 'Table', 'Name', 'Label', 'Type', 'Unit', 'Access', 'Suggestions from the text', 'Check'].map((h) => el('th', { text: h }))));
            const existing = new Set(st.p.registers.map((r) => r.name));
            paste.rows.forEach((r) => {
                const dup = existing.has(r.name);
                const sug = el('td', {}, r.suggestions.map((s, k) => {
                    const text = s.kind === 'scale' ? 'scale ' + fmt(s.value) + (s.offset ? ', offset ' + fmt(s.offset) : '')
                        : s.kind === 'enum' ? 'enum: ' + Object.keys(s.value).map((x) => x + ' = ' + s.value[x]).join(', ')
                            : s.kind === 'bits' ? 'bit labels: ' + s.value.map((l, b) => (l ? b + ' = ' + l : null)).filter(Boolean).join(', ')
                                : s.kind === 'range' ? 'limits ' + s.min + ' … ' + s.max
                                    : s.kind === 'merge32' ? 'one uint32 with ' + s.with + ' (high word first)' : s.kind;
                    return el('label', { class: 'axl-pe-sug' + (s.sure ? '' : ' axl-pe-warn'), title: s.why || '' }, [el('input', { type: 'checkbox', checked: r.accepted[k], onchange: function () {
                        r.accepted[k] = this.checked;
                        if (s.kind === 'merge32') { const o = paste.rows.find((x) => x.name === s.with); if (o) o.include = !this.checked; if (this.checked) r.include = true; }
                        render();
                    } }), ' ' + text + (s.sure ? '' : ' ?')]);
                }));
                tbl.appendChild(el('tr', { class: r.include ? '' : 'off' }, [
                    el('td', {}, [el('input', { type: 'checkbox', checked: r.include, onchange: function () { r.include = this.checked; render(); } })]),
                    el('td', { text: String(r.address) + (r.original && r.original !== String(r.address) ? ' (' + r.original + ')' : '') }),
                    el('td', {}, [select(TABLES.map((t) => [t, t]), r.table, function (v) { r.table = v; render(); })]),
                    el('td', {}, [input(r.name, function (v) { r.name = v; render(); })]),
                    el('td', { text: r.label }),
                    el('td', {}, [select(R.TYPES.map((t) => [t, t]), r.type, function (v) { r.type = v; render(); })]),
                    el('td', {}, [input(r.unit || '', function (v) { r.unit = v; render(); }, { size: 5 })]),
                    el('td', {}, [select(ACCESS, r.access, function (v) { r.access = v; render(); })]),
                    sug,
                    el('td', {}, r.issues.map((x) => el('div', { class: x.level === 'bad' ? 'axl-pe-bad' : 'axl-pe-warn', text: x.text })).concat(dup ? [el('div', { class: 'axl-pe-bad', text: 'name already in the profile' })] : []))
                ]));
            });
            out.push(el('div', { class: 'axl-pe-scroll' }, [tbl]));
            const take = paste.rows.filter((r) => r.include && !existing.has(r.name));
            out.push(el('div', { class: 'axl-pe-bar' }, [
                el('button', { type: 'button', class: 'axl-pe-pri', text: 'Import ' + take.length + ' register(s)', disabled: !take.length, onclick: function () {
                    take.forEach((r) => st.p.registers.push(pasteApplied(r)));
                    paste.text = ''; paste.res = null; paste.rows = []; st.view = 'table'; st.sel = -1; changed();
                } }),
                el('span', { class: 'axl-pe-muted', text: 'Rows with an uncertain scale or an error start unticked. After the import every register can be edited and tried.' })
            ]));
            return el('div', {}, out);
        }

        if (host.catalog) Promise.resolve(host.catalog()).then(function (cat) { st.catalog = cat && cat.repo ? cat : null; render(); }, function () { /* no catalog: no submit */ });
        if (host.sources) host.sources().then(function (l) { st.sources = l || []; st.srcLoaded = true; render(); }, function () { st.srcLoaded = true; render(); });
        if (host.targets) host.targets().then(function (t) { st.targets = t || []; if (st.targets.length === 1) st.target = st.targets[0].id; render(); }, function () { /* no targets */ });
        render();
        return {
            getProfile: cleaned, error: error,
            setProfile: function (p) { st.p = JSON.parse(JSON.stringify(p || BLANK)); if (!st.p.device) st.p.device = {}; if (!Array.isArray(st.p.registers)) st.p.registers = []; st.sel = -1; st.raw = {}; st.refused = {}; st.dirty = false; st.openId = null; render(); },
            saved: function () { st.dirty = false; },
            openedFrom: function () { return st.openId; },      // the source id it was opened from (null: new or a copy)
            reloadSources: function () { if (host.sources) host.sources().then(function (l) { st.sources = l || []; render(); }, function () {}); },
            destroy: function () { clear(container); },
            show: function (view) { if (view !== 'submit' || st.catalog) { st.view = view; render(); } },
            _state: st, _paste: paste, _runPaste: runPaste          // for tests
        };
    }

    // ------------------------------------------------------------------ style (once per page)
    function injectStyle() {
        if (document.getElementById('axl-pe-style')) return;
        const css = [
            '.axl-pe{font:13px/1.4 "Helvetica Neue",Arial,sans-serif;color:#333;--pe-line:#ccc;--pe-ok:#2e7d32;--pe-bad:#c62828;--pe-warn:#b26a00}',
            '.axl-pe *{box-sizing:border-box}',
            '.axl-pe-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0}',
            '.axl-pe-grow{flex:1}',
            '.axl-pe button{font:inherit;padding:3px 10px;border:1px solid #999;background:#fff;border-radius:3px;cursor:pointer}',
            '.axl-pe button:disabled{opacity:.5;cursor:default}',
            '.axl-pe button.axl-pe-pri{background:#0070c0;border-color:#0070c0;color:#fff}',
            '.axl-pe-seg{display:inline-flex}',
            '.axl-pe-seg button{border-radius:0;border-right-width:0}',
            '.axl-pe-seg button:first-child{border-radius:3px 0 0 3px}',
            '.axl-pe-seg button:last-child{border-radius:0 3px 3px 0;border-right-width:1px}',
            '.axl-pe button.on{background:#444;border-color:#444;color:#fff}',
            '.axl-pe input[type=text],.axl-pe select,.axl-pe textarea{font:inherit;padding:2px 5px;border:1px solid #bbb;background:#fff;color:#222;width:100%;margin:0;height:auto;min-height:24px;box-shadow:none}',
            '.axl-pe td input[type=text],.axl-pe td select,.axl-pe-bar select,.axl-pe-bar input[type=text]{width:auto}',
            '.axl-pe input[type=checkbox]{width:auto;margin:0 3px 0 0;vertical-align:middle}',
            '.axl-pe-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:6px 12px}',
            '.axl-pe-f{display:block;margin:0;font-weight:normal}',
            '.axl-pe-f>span{display:block;font-size:11px;color:#777}',
            '.axl-pe-f small{display:block;font-size:11px;color:#888}',
            '.axl-pe-wide{margin-top:8px}',
            '.axl-pe-hdr{border:1px solid var(--pe-line);padding:8px 10px;background:#fafafa}',
            '.axl-pe-dev{margin-top:8px}',
            '.axl-pe-dev summary{cursor:pointer;color:#555;margin-bottom:6px}',
            '.axl-pe-scroll{overflow:auto;max-height:46vh;border:1px solid var(--pe-line)}',
            '.axl-pe-tbl{border-collapse:collapse;width:100%;font-size:12px}',
            '.axl-pe-tbl th{position:sticky;top:0;text-align:left;background:#f1f1f1;border-bottom:1px solid var(--pe-line);padding:4px 6px;white-space:nowrap;font-weight:600}',
            '.axl-pe-tbl td{border-bottom:1px solid #eee;padding:3px 6px;vertical-align:top}',
            '.axl-pe-tbl tr{cursor:pointer}',
            '.axl-pe-tbl tr.sel td{background:#fff3d6}',
            '.axl-pe-tbl tr.err td:first-child{box-shadow:inset 3px 0 var(--pe-bad)}',
            '.axl-pe-tbl tr.off td{color:#aaa}',
            '.axl-pe-tag{display:inline-block;padding:0 6px;border-radius:8px;font-size:11px;background:#e3f2fd}',
            '.axl-pe-tag.input{background:#f3e5f5}.axl-pe-tag.coil{background:#e8f5e9}.axl-pe-tag.discrete{background:#fff3e0}',
            '.axl-pe-mono{font-family:Menlo,Consolas,monospace!important;font-size:12px}',
            '.axl-pe-ok{color:var(--pe-ok)}.axl-pe-bad{color:var(--pe-bad)}.axl-pe-warn{color:var(--pe-warn)}.axl-pe-muted{color:#777}',
            '.axl-pe-detail{border:1px solid var(--pe-line);border-top:3px solid #f0c060;padding:6px 10px 10px;margin-top:8px;background:#fffdf7}',
            '.axl-pe-test{border-top:1px dashed var(--pe-line);margin-top:8px;padding-top:8px}',
            '.axl-pe-try{background:#f5f9ff;border:1px solid #d5e3f5;padding:5px 8px}',
            '.axl-pe-orders{margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
            '.axl-pe-json{height:60vh}',
            '.axl-pe-paste{height:180px;white-space:pre}',
            '.axl-pe-note{background:#fffbe6;border:1px solid #f0e0a0;padding:5px 8px;margin:6px 0}',
            '.axl-pe-sug{display:block;font-weight:normal;margin:0}',
            '.axl-pe-submit{border:1px solid var(--pe-line);border-top:3px solid #0070c0;padding:8px 12px;background:#fff}',
            '.axl-pe-submit ol{margin:6px 0 8px 18px;padding:0}',
            '.axl-pe-cols{display:flex;gap:12px;align-items:flex-start}',
            '.axl-pe-main{flex:1;min-width:0}',
            '.axl-pe-side{flex:none;width:210px;border:1px solid var(--pe-line);background:#fafafa;padding:6px 8px;max-height:80vh;overflow:auto}',
            '.axl-pe-side b{display:block;margin:6px 0 2px;font-size:12px}',
            '.axl-pe-side b:first-child{margin-top:0}',
            '.axl-pe-item{display:flex;gap:4px;align-items:center;padding:2px 4px;border-radius:3px;cursor:pointer}',
            '.axl-pe-item:hover{background:#eee}',
            '.axl-pe-item.on{background:#fff3d6}',
            '.axl-pe-item span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
            '.axl-pe-item button{padding:0 5px;font-size:11px}'
        ].join('\n');
        document.head.appendChild(el('style', { id: 'axl-pe-style', text: css }));
    }

    root.AxlProfileEditor = { create: create, showAddress: showAddress, parseAddress: parseAddress };
})(typeof window !== 'undefined' ? window : this);
