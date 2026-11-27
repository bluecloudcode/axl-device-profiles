// F-18 prototype: read a register table pasted from a data sheet. Plain rules, no AI,
// no network. Runs in the browser (window.PasteRules) and in Node.js (require) so the
// rules can be tested against real data sheet text.
(function (root) {
    'use strict';

    // ------------------------------------------------------------------ vocabulary
    const ROLES = ['label', 'address', 'type', 'access', 'length', 'unit', 'scale', 'description', 'ignore'];
    const HEADER_WORDS = [
        ['address', /regist|addr|adres|offset/i],
        ['type', /type|format|datatyp|data ?type/i],
        ['access', /access|zugriff|toegang|^r\s*\/\s*w$|^rw$|read.?write/i],
        ['length', /length|^len|size|count|words|regs\b|quantity|anzahl|lengte|l[äa]nge/i],
        ['scale', /scale|factor|faktor|resolution|multiplier|aufl[öo]sung/i],
        ['unit', /^unit|^einheit|^eenheid|^dim/i],
        ['label', /name|param|function|signal|definition|bezeichnung|omschrijving|benaming|object|variable|description/i],
        ['description', /range|bereich|value|remark|comment|note|bemerk|wert|meaning|bedeutung/i]
    ];
    // type words seen in data sheets -> profile type
    const TYPE_WORDS = [
        [/^(u?int|s?int|signed|unsigned)?\s*bool(ean)?$|^bit$|^coil$/i, 'bool'],
        [/^(int|sint|s)16$|^short$|^int$|^signed(16)?$|^integer$|^s16$/i, 'int16'],
        [/^(uint|u|unsigned)\s*16$|^word$|^ushort$|^unsigned$|^u16$|^uint$/i, 'uint16'],
        [/^(int|sint|s)32$|^dint$|^long$|^s32$/i, 'int32'],
        [/^(uint|u|unsigned)\s*32$|^udint$|^dword$|^ulong$|^u32$/i, 'uint32'],
        [/^(int|sint|s)64$|^lint$/i, 'int64'],
        [/^(uint|u|unsigned)\s*64$|^ulint$|^lword$/i, 'uint64'],
        [/^float(32)?$|^real$|^ieee\s*754$|^f32$|^single$/i, 'float32'],
        [/^float64$|^double$|^lreal$|^f64$/i, 'float64'],
        [/^bcd(16)?$/i, 'bcd16'],
        [/^bcd32$/i, 'bcd32'],
        [/^enum(eration)?$/i, 'enum'],
        [/^(string|ascii|char|text|str)\b/i, 'string'],
        [/^bit\s*field$|^bits$|^bitmap$|^flags?$|^bit\s*code$/i, 'flags']
    ];
    const TYPE_REGS = { bool: 1, int16: 1, uint16: 1, enum: 1, flags: 1, bcd16: 1, int32: 2, uint32: 2, float32: 2, bcd32: 2, int64: 4, uint64: 4, float64: 4 };
    const ACCESS_WORDS = [[/^(r|ro|read|read only|readonly|lesen|lezen)$/i, 'r'], [/^(r\s*\/\s*w|rw|read\s*\/?\s*write|w\s*\/\s*r|l\s*\/\s*s)$/i, 'rw'], [/^(w|wo|write|write only|schreiben)$/i, 'w']];
    // units, longest first; plain "m" and "h" only in safe places (see findUnit)
    const UNITS = ['m³/h', 'm3/h', 'l/min', 'l/h', 'kVArh', 'kvarh', 'kWh', 'MWh', 'Wh', 'kVAr', 'kvar', 'VAr', 'var', 'kVA', 'VA', 'kW', 'MW', 'W', 'mA', 'kV', 'mV', 'V', 'A', 'Hz', '°C', '°F', 'mbar', 'bar', 'kPa', 'Pa', 'rpm', '1/min', 'min', 'ms', '%'];
    const UNIT_NORMAL = { 'm3/h': 'm³/h', kvarh: 'kVArh', kvar: 'kVAr', var: 'VAr', '1/min': 'rpm' };

    function clean(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }

    // ------------------------------------------------------------------ split into rows/cells
    // -> { mode, lines: [{ cells: [], blank }], ncols }
    function splitTable(text) {
        const raw = String(text || '').replace(/\r\n?/g, '\n').replace(/ /g, ' ');
        const lines = raw.split('\n');
        const filled = lines.filter((l) => l.trim());
        const tabbed = filled.filter((l) => l.indexOf('\t') >= 0).length;
        if (filled.length && tabbed / filled.length >= 0.3) return splitDelimited(raw, '\t', 'tabs');
        const semi = filled.filter((l) => (l.match(/;/g) || []).length >= 2).length;
        if (filled.length && semi / filled.length >= 0.5) return splitDelimited(raw, ';', 'semicolons');
        const layout = splitLayout(lines);
        // one row per line but single spaces between the cells (a common PDF copy): read
        // each line by what its words look like
        if (layout.ncols <= 2) {
            const words = splitWords(lines);
            if (words) return words;
        }
        return layout;
    }

    // ------------------------------------------------------------------ single-spaced rows
    // Columns of this mode, in this order; parse() takes them as the column roles.
    const WORD_COLS = ['label', 'address', 'length', 'type', 'access', 'description', 'ignore'];
    const WORD_HEADS = ['Label', 'Address', 'Length', 'Type', 'Access', 'Description / range', 'Other values (e.g. factory setting)'];
    const T_ACCESS = /^(r|w|ro|wo|rw|r\/w|w\/r|read|write)$/i;
    const T_RANGE = /^-?\d+(?:[.,]\d+)?[-–]-?\d+(?:[.,]\d+)?\*?$/;
    const T_ENUM = /^(?:0x[0-9a-f]+|-?\d+)[:=]\S*$/i;
    const T_LONE = /^(?:-?\d+(?:[.,]\d+)?\*?|[-–]|n\/a)$/i;
    const isWord = (t) => /[a-z(]/i.test(t) && !T_ENUM.test(t) && !T_RANGE.test(t) && !HEXPAIR.test(t) && !/^0x[0-9a-f]+$/i.test(t);
    // "07 D4" arrives as two words: join pairs of 2-digit hex words
    function joinHexPairs(tok) {
        const out = [];
        for (let i = 0; i < tok.length; i++) {
            if (/^[0-9a-f]{2}$/i.test(tok[i]) && /^[0-9a-f]{2}$/i.test(tok[i + 1] || '')) { out.push(tok[i] + ' ' + tok[i + 1]); i++; } else out.push(tok[i]);
        }
        return out;
    }
    const isAddrTok = (t) => HEXPAIR.test(t) || /^0x[0-9a-f]{1,4}$/i.test(t) || /^\d{1,6}$/.test(t);
    // a register line -> { address, label, length, type, access, description, other, labelFirst }
    function readWordLine(line) {
        const tok = joinHexPairs(line.trim().split(/\s+/).filter(Boolean));
        if (!tok.length) return null;
        // "1 = Pump in operation", "0xA0 = pump start", "3:9600,": an enum item, not a register
        if (/^[=:]/.test(tok[1] || '') || T_ENUM.test(tok[0])) return null;
        let at = -1;
        if (isAddrTok(tok[0]) && tok.length >= 2) at = 0;
        else {
            // the label first: words, then the address, then at least a type, access or length
            const k = tok.findIndex((t) => !isWord(t));
            if (k >= 1 && isAddrTok(tok[k]) && tok.slice(k + 1).some((t) => parseType(t) || T_ACCESS.test(t) || HEXPAIR.test(t))) at = k;
        }
        if (at < 0) return null;
        const r = { address: tok[at], label: '', length: '', type: '', access: '', description: '', other: '', labelFirst: at > 0 };
        let rest = tok.slice(at + 1);
        if (r.labelFirst) r.label = tok.slice(0, at).join(' ');
        if (rest.length && HEXPAIR.test(rest[0])) r.length = rest.shift();
        // access and type words standing on their own
        rest = rest.filter((t, i) => {
            if (!r.access && T_ACCESS.test(t) && (i === 0 || i === rest.length - 1 || r.labelFirst)) { r.access = t; return false; }
            if (!r.type && parseType(t) && !/^bit$/i.test(t)) { r.type = t; return false; }
            return true;
        });
        if (r.labelFirst) {
            if (rest.length && T_ACCESS.test(rest[rest.length - 1]) && !r.access) r.access = rest.pop();
            r.description = rest.join(' ');
            return r;
        }
        splitRest(rest, r);
        return r;
    }
    // after the address: the label words, then values (ranges, enum items), then the rest
    function splitRest(rest, r) {
        let last = -1;
        rest.forEach((t, i) => { if (isWord(t)) last = i; });
        // words after the first enum item are part of the enum, not the label
        const firstEnum = rest.findIndex((t) => T_ENUM.test(t));
        if (firstEnum >= 0 && firstEnum < last) last = rest.slice(0, firstEnum).reduce((a, t, i) => (isWord(t) ? i : a), -1);
        r.label = [r.label].concat(rest.slice(0, last + 1)).filter(Boolean).join(' ');
        const vals = rest.slice(last + 1);
        // description: an enum list, or the first range; anything after that is "other"
        const desc = [], other = [];
        let done = false;
        vals.forEach((t) => {
            if (done) { other.push(t); return; }
            if (T_ENUM.test(t) || (desc.length && /,$/.test(desc[desc.length - 1]))) { desc.push(t); return; }
            if (T_RANGE.test(t) && !desc.length) { desc.push(t); done = true; return; }
            if (desc.length) { other.push(t); done = true; return; }
            other.push(t);
        });
        r.description = desc.join(' ');
        r.other = other.join(' ');
    }
    function splitWords(lines) {
        const regs = lines.map((l) => (l.trim() ? readWordLine(l) : null));
        const withText = regs.filter((r) => r && (r.label || r.type || r.access || r.description));
        if (withText.length < 3) return null;
        const first = regs.findIndex((r) => r);
        const labelFirst = withText.filter((r) => r.labelFirst).length > withText.length / 2;
        const cells = (r) => [r.label, r.address, r.length, r.type, r.access, r.description, r.other];
        return { mode: 'words', ncols: WORD_COLS.length, fixedRoles: WORD_COLS, fixedHeads: WORD_HEADS, firstData: first, lines: lines.map((l, i) => {
            if (!l.trim()) return { cells: WORD_COLS.map(() => ''), blank: true };
            if (regs[i]) return { cells: cells(regs[i]), blank: false };
            if (i < first) return { cells: [clean(l), '', '', '', '', '', ''], blank: false, header: true };
            // a line without an address: continues the register above. Enum / bit items go
            // to the description; other text to the label when the label comes after the
            // address (Entes), else to the description (Calio)
            const tok = line2tok(l), r = { label: '', address: '', length: '', type: '', access: '', description: '', other: '' };
            if (/[=:]/.test(l) || labelFirst) {
                // "3:9600, 4:19200, 5:38400 3": a lone value after the last enum item is "other"
                const lone = tok.length > 1 && T_LONE.test(tok[tok.length - 1]) && T_ENUM.test(tok[tok.length - 2]);
                r.description = (lone ? tok.slice(0, -1) : tok).join(' ');
                r.other = lone ? tok[tok.length - 1] : '';
            } else splitRest(tok, r);
            return { cells: cells(r), blank: false };
        }) };
    }
    const line2tok = (l) => l.trim().split(/\s+/).filter(Boolean);
    // spreadsheet / web / Word copies: one cell per separator, "quoted" cells may hold newlines
    function splitDelimited(raw, sep, mode) {
        const rows = [];
        let cur = [], cell = '', q = false;
        for (let i = 0; i < raw.length; i++) {
            const c = raw[i];
            if (q) {
                if (c === '"' && raw[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
            } else if (c === '"' && cell === '') q = true;
            else if (c === sep) { cur.push(cell); cell = ''; } else if (c === '\n') { cur.push(cell); rows.push(cur); cur = []; cell = ''; } else cell += c;
        }
        cur.push(cell); rows.push(cur);
        const ncols = Math.max.apply(null, rows.map((r) => r.length));
        return { mode: mode, ncols: ncols, lines: rows.map((r) => {
            const cells = []; for (let i = 0; i < ncols; i++) cells.push(clean(r[i] || ''));
            return { cells: cells, blank: !cells.some(Boolean) };
        }) };
    }
    // a PDF copy with the layout kept: columns are where text starts in many lines
    function splitLayout(lines) {
        const starts = [];
        lines.forEach((l) => { const re = /\S+(?: \S+)*/g; let m; while ((m = re.exec(l))) starts.push(m.index); });
        starts.sort((a, b) => a - b);
        const clusters = [];
        starts.forEach((p) => {
            const c = clusters[clusters.length - 1];
            if (c && p - c.last <= 3) { c.last = p; c.n++; } else clusters.push({ min: p, last: p, n: 1 });
        });
        const textLines = lines.filter((l) => l.trim()).length;
        const cols = clusters.filter((c) => c.n >= Math.max(2, Math.round(textLines * 0.12))).map((c) => c.min);
        if (!cols.length || cols[0] > 0) cols.unshift(0);
        const colOf = (pos) => { let k = 0; for (let i = 0; i < cols.length; i++) if (pos >= cols[i] - 1) k = i; return k; };
        return { mode: 'layout', ncols: cols.length, starts: cols, lines: lines.map((l) => {
            const cells = cols.map(() => '');
            const re = /\S+/g; let m;
            while ((m = re.exec(l))) { const k = colOf(m.index); cells[k] = cells[k] ? cells[k] + ' ' + m[0] : m[0]; }
            return { cells: cells, blank: !l.trim() };
        }) };
    }

    // ------------------------------------------------------------------ addresses
    const HEXPAIR = /^[0-9a-f]{2}\s[0-9a-f]{2}$/i;
    function looksAddress(s) {
        s = clean(s);
        return HEXPAIR.test(s) || /^0x[0-9a-f]{1,4}$/i.test(s) || /^[0-9a-f]{1,4}h$/i.test(s) || /^\d{1,6}$/.test(s) || /^[0-9a-f]{4}$/i.test(s);
    }
    function addressStyleOf(cells) {
        const v = cells.map(clean).filter(Boolean);
        if (v.some((s) => HEXPAIR.test(s) || /^0x/i.test(s) || /h$/i.test(s) || /[a-f]/i.test(s))) return 'hex';
        // Modicon: 5 or 6 digits, the first one names the table (0 coil, 1 discrete, 3 input,
        // 4 holding); at least one 3xxxx/4xxxx so plain numbers like 10001 alone don't count
        if (v.length && v.every((s) => /^[0134]\d{4,5}$/.test(s) && Number(s.slice(1)) >= 1) && v.some((s) => /^[34]/.test(s))) return 'modicon';
        return 'asis';
    }
    // -> { address, table? } or null
    function parseAddress(s, style) {
        s = clean(s);
        if (!s) return null;
        if (style === 'hex') {
            const h = s.replace(/^0x/i, '').replace(/h$/i, '').replace(/\s/g, '');
            return /^[0-9a-f]{1,4}$/i.test(h) ? { address: parseInt(h, 16) } : null;
        }
        if (!/^\d{1,6}$/.test(s)) return null;
        const n = parseInt(s, 10);
        if (style === 'modicon') {
            const big = s.length === 6, d = s[0], base = big ? 100001 : 10001;
            const table = { 0: 'coil', 1: 'discrete', 3: 'input', 4: 'holding' }[d];
            if (!table) return null;
            const off = n - Number(d) * (base - 1) - 1;
            return off >= 0 && off <= 65535 ? { address: off, table: table } : null;
        }
        if (style === 'onebased') return n >= 1 && n <= 65536 ? { address: n - 1 } : null;
        return n <= 65535 ? { address: n } : null;
    }

    // ------------------------------------------------------------------ words in cells
    function parseType(s) {
        s = clean(s).replace(/[()]/g, '').replace(/\s*\/\s*format$/i, '');
        if (!s) return null;
        for (const [re, t] of TYPE_WORDS) if (re.test(s)) return t;
        const m = s.match(/^(u?int|float|string)\s*\(?(\d+)\)?/i);   // e.g. "STRING(16)"
        if (m && /string/i.test(m[1])) return 'string';
        return undefined;
    }
    function parseAccess(s) {
        s = clean(s);
        for (const [re, a] of ACCESS_WORDS) if (re.test(s)) return a;
        return null;
    }
    function findUnit(text) {
        const t = ' ' + text.replace(/\n/g, ' ') + ' ';
        for (const u of UNITS) {
            const esc = u.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
            const re = new RegExp('(?:[\\s(\\[]|\\dx|\\d\\s?x\\s?|\\d)' + esc + '(?=[\\s)\\],.;:]|$)', u === 'A' || u === 'V' || u === 'W' ? '' : 'i');
            if (re.test(t)) return UNIT_NORMAL[u.toLowerCase()] || UNIT_NORMAL[u] || u;
        }
        const words = [[/\bwatts?\b/i, 'W'], [/\bkilowatts?\b/i, 'kW'], [/\bvolts?\b/i, 'V'], [/\bamp(ere)?s?\b/i, 'A'], [/\bhertz\b/i, 'Hz'],
            [/\bpercent\b|\bprozent\b|\bprocent\b/i, '%'], [/\bdegrees? c(elsius)?\b|\bgrad celsius\b/i, '°C']];
        for (const [re, u] of words) if (re.test(t)) return u;
        if (/\bin m\b|\bm x \d|\(m\)/.test(t)) return 'm';
        if (/\bhours?\b|\(h\)/i.test(t)) return 'h';
        return '';
    }

    // suggestions from the free text (label + unit + description): never applied silently
    function suggest(text) {
        const out = [];
        const t = text.replace(/\n/g, ' ');
        let m;
        // scaling: the register holds value x N  ->  scale 1/N
        if ((m = t.match(/\(\s*(10|100|1000|10000)\s*x\s*[a-zA-Z%°]*\s*\)/)) || (m = t.match(/\b(10|100|1000|10000)\s*x\s*[a-zA-Z%°(]/))) {
            out.push({ kind: 'scale', value: 1 / Number(m[1]), why: '"' + clean(m[0]) + '": the register holds the value x ' + m[1], sure: true });
        } else if ((m = t.match(/[a-zA-Z³%)]\s*[x×*]\s*(10|100|1000|10000)\b/))) {
            out.push({ kind: 'scale', value: 1 / Number(m[1]), why: '"' + clean(m[0]) + '": the register holds the value x ' + m[1], sure: true });
        } else if ((m = t.match(/(?:[x×*]|resolution:?|aufl[öo]sung:?)\s*(0[.,]\d+)/i))) {
            out.push({ kind: 'scale', value: Number(m[1].replace(',', '.')), why: '"' + clean(m[0]) + '"', sure: true });
        } else if ((m = t.match(/(?:\/|divided? by)\s*(10|100|1000|10000)\b/i))) {
            out.push({ kind: 'scale', value: 1 / Number(m[1]), why: '"' + clean(m[0]) + '"', sure: true });
        } else if ((m = t.match(/(-?\d+)\s*[-–]\s*(-?\d+)\s*(?:equals|=|corresponds to|entspricht|komt overeen met)\s*(-?\d+(?:[.,]\d+)?)\s*[-–]\s*(-?\d+(?:[.,]\d+)?)/i))) {
            const r1 = Number(m[1]), r2 = Number(m[2]), o1 = Number(m[3].replace(',', '.')), o2 = Number(m[4].replace(',', '.'));
            if (r2 !== r1) out.push({ kind: 'scale', value: Number(((o2 - o1) / (r2 - r1)).toPrecision(6)), offset: o1 - r1 * (o2 - o1) / (r2 - r1), why: '"' + clean(m[0]) + '": a range, not a factor - check', sure: false });
        }
        // enum: "1 = text" / "0:text, 1:text"
        const items = [];
        text.split('\n').forEach((line) => {
            const parts = (line.match(/(?:0x[0-9a-f]+|-?\d+)\s*[=:]/gi) || []).length > 1 ? line.split(/,\s*(?=(?:0x[0-9a-f]+|-?\d+)\s*[=:])/i) : [line];
            parts.forEach((p) => {
                const e = p.match(/^\s*(0x[0-9a-f]+|-?\d+)\s*[=:]\s*(.+?)\s*,?\s*$/i);
                if (e && !/^bit\b/i.test(p.trim())) items.push([e[1], e[2]]);
                else if (items.length && p.trim() && !/^bit\s*\d/i.test(p.trim()) && !/[=:]/.test(p)) items[items.length - 1][1] += ' ' + p.trim();
            });
        });
        if (items.length >= 2 && !/bit\s*\d+\s*[=:]/i.test(t)) {
            const map = {};
            items.forEach((i) => { map[/^0x/i.test(i[0]) ? parseInt(i[0], 16) : Number(i[0])] = clean(i[1]); });
            out.push({ kind: 'enum', value: map, why: items.length + ' values', sure: true });
        }
        // bit labels: "Bit 0 = text"
        const bits = [];
        t.replace(/bit\s*(\d+)\s*[=:]\s*(.+?)(?=\s*bit\s*\d+\s*[=:]|\(|$)/gi, (all, n, l) => { bits[Number(n)] = clean(l); return all; });
        if (bits.filter(Boolean).length) out.push({ kind: 'bits', value: bits, why: bits.filter(Boolean).length + ' bit labels', sure: true });
        // a value range that isn't just the type's own range
        if ((m = t.match(/(?:^|\s)(-?\d+)\s*[-–]\s*(-?\d+)(?=\s|;|$)/)) && !/equals|=|corresponds|entspricht/i.test(t.slice(m.index, m.index + m[0].length + 12))) {
            const lo = Number(m[1]), hi = Number(m[2]);
            const full = (lo === 0 && (hi === 65535 || hi === 255)) || (lo === -32768 && hi === 32767);
            if (!full && hi > lo) out.push({ kind: 'range', min: lo, max: hi, why: '"' + clean(m[0]) + '"', sure: false });
        }
        return out;
    }

    function camel(label) {
        const s = clean(String(label).replace(/\(\s*\d+\s*x\s*[^)]*\)/gi, ' ').replace(/[()[\],.;:/]/g, ' '))
            .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 ]/g, ' ');
        const w = s.split(' ').filter(Boolean).slice(0, 6);
        let n = w.map((x, i) => (i ? x[0].toUpperCase() + x.slice(1).toLowerCase() : x.toLowerCase())).join('');
        if (!/^[A-Za-z]/.test(n)) n = 'reg' + n;
        return n.slice(0, 48) || 'register';
    }

    // ------------------------------------------------------------------ column roles
    function guessRoles(table, headerLines) {
        const n = table.ncols, data = table.lines.filter((l) => !l.blank);
        const head = [];
        for (let c = 0; c < n; c++) head.push(clean(headerLines.map((l) => l.cells[c]).join(' ')));
        const roles = new Array(n).fill(null), why = new Array(n).fill('');
        const col = (c) => data.map((l) => l.cells[c]).filter(Boolean);
        // address: the column with the most address-like cells; a header word decides a tie
        let best = -1, bestScore = 0;
        for (let c = 0; c < n; c++) {
            const v = col(c); if (!v.length) continue;
            const score = v.filter(looksAddress).length / v.length * Math.min(1, v.filter(looksAddress).length / 3)
                + (/regist|addr|adres/i.test(head[c]) ? 0.5 : 0) - (/length|len|size|count/i.test(head[c]) ? 0.5 : 0);
            if (score > bestScore + 0.05) { best = c; bestScore = score; }
        }
        if (best >= 0 && bestScore >= 0.5) { roles[best] = 'address'; why[best] = head[best] ? 'header "' + head[best] + '"' : 'numbers'; }
        // header words for the rest
        for (let c = 0; c < n; c++) {
            if (roles[c] || !head[c]) continue;
            for (const [r, re] of HEADER_WORDS) {
                if (r === 'address') continue;
                if (re.test(head[c]) && roles.indexOf(r) < 0) { roles[c] = r; why[c] = 'header "' + head[c] + '"'; break; }
            }
        }
        // content
        for (let c = 0; c < n; c++) {
            if (roles[c]) continue;
            const v = col(c); if (!v.length) { roles[c] = 'ignore'; continue; }
            const share = (f) => v.filter(f).length / v.length;
            if (roles.indexOf('type') < 0 && share((s) => parseType(s)) >= 0.5) { roles[c] = 'type'; why[c] = 'type words'; continue; }
            if (roles.indexOf('access') < 0 && share((s) => parseAccess(s)) >= 0.5) { roles[c] = 'access'; why[c] = 'R, R/W'; continue; }
            if (share((s) => /[a-z]{3}/i.test(s)) >= 0.5) {
                if (roles.indexOf('label') < 0) { roles[c] = 'label'; why[c] = 'first text column'; } else { roles[c] = 'description'; why[c] = 'text'; }
                continue;
            }
            roles[c] = 'description'; why[c] = 'other';
        }
        // a "unit" column full of sentences is a description
        for (let c = 0; c < n; c++) {
            if (roles[c] !== 'unit') continue;
            const v = col(c);
            if (v.length && v.reduce((a, s) => a + s.length, 0) / v.length > 10) { roles[c] = 'description'; why[c] = 'header "' + head[c] + '", but sentences: description (units taken from it)'; }
        }
        return { roles: roles, why: why, headers: head };
    }

    // ------------------------------------------------------------------ rows -> registers
    // opts: { roles?: [], style?: 'auto'|'hex'|'asis'|'onebased'|'modicon', table?: 'holding' }
    function parse(text, opts) {
        opts = opts || {};
        const table = splitTable(text);
        const info = { mode: table.mode, columns: table.ncols, ignored: [], notes: [] };
        // header lines: before the first line with an address in the guessed address column
        let g0 = table.fixedRoles ? { roles: table.fixedRoles } : guessRoles(table, []);
        let ac = g0.roles.indexOf('address');
        let first = table.fixedRoles ? table.firstData : (ac < 0 ? -1 : table.lines.findIndex((l) => looksAddress(l.cells[ac])));
        const headerLines = first > 0 ? table.lines.slice(0, first).filter((l) => !l.blank) : [];
        const g = table.fixedRoles
            ? { roles: table.fixedRoles.slice(), headers: table.fixedHeads.slice(), why: table.fixedRoles.map(() => 'what the words look like') }
            : guessRoles({ ncols: table.ncols, lines: table.lines.slice(Math.max(first, 0)) }, headerLines);
        if (table.fixedRoles && headerLines.length) info.notes.push('Header line(s) skipped: ' + headerLines.map((l) => l.cells[0]).join(' / '));
        const roles = (opts.roles && opts.roles.length === table.ncols) ? opts.roles.slice() : g.roles;
        ac = roles.indexOf('address');
        info.headers = g.headers; info.guessed = g.roles; info.why = g.why; info.roles = roles; info.headerLines = headerLines.length;
        if (ac < 0) {
            const alone = table.lines.filter((l) => !l.blank && looksAddress(l.cells.filter(Boolean).join(' '))).length;
            info.notes.push(table.ncols === 1 && alone >= 3
                ? 'Every line holds a single value and ' + alone + ' of them are addresses: this looks like a PDF copy that came out column by column. Use "per column" instead.'
                : 'No address column found: pick one in the column row.');
            return { info: info, registers: [] };
        }
        const body = table.lines.slice(Math.max(first, 0));
        const addrCells = body.map((l) => l.cells[ac]).filter(looksAddress);
        const style = !opts.style || opts.style === 'auto' ? addressStyleOf(addrCells) : opts.style;
        info.style = style; info.autoStyle = addressStyleOf(addrCells);

        // the address lines are the registers; every other line is attached to one of them
        const regs = [];
        body.forEach((l, i) => {
            if (l.blank) return;
            const a = parseAddress(l.cells[ac], style);
            if (a) regs.push({ line: i, cells: l.cells.slice(), own: l.cells.map(Boolean), addr: a });
        });
        const textRoles = { label: 1, description: 1, unit: 1, type: 1, scale: 1, access: 1, length: 1 };
        const nonBlankBetween = (a, b) => body.slice(Math.min(a, b) + 1, Math.max(a, b)).filter((l) => !l.blank).length + 1;
        let continued = 0;
        body.forEach((l, i) => {
            if (l.blank || regs.some((r) => r.line === i)) return;
            const above = regs.filter((r) => r.line < i).pop(), below = regs.find((r) => r.line > i);
            // after the last register: only until the first blank line (footnotes, next section)
            if (!below && above && body.slice(above.line + 1, i).some((x) => x.blank)) { info.ignored.push(clean(l.cells.join(' '))); return; }
            if (!above && !below) return;
            let used = false;
            l.cells.forEach((v, c) => {
                if (!v || !textRoles[roles[c]]) return;
                // a cell goes to the register above, unless the one below has nothing in this
                // column on its own line and is closer (cells centred vertically, e.g. Entes)
                let target = above;
                if (table.mode !== 'words' && below && !below.own[c] && (!above || above.own[c] || nonBlankBetween(i, below.line) < nonBlankBetween(above.line, i))) target = below;
                if (!target) return;
                if (target === above && nonBlankBetween(above.line, i) > 8) return;
                target.cells[c] = target.cells[c] ? (target.line > i ? v + '\n' + target.cells[c] : target.cells[c] + '\n' + v) : v;
                used = true;
            });
            if (used) continued++; else info.ignored.push(clean(l.cells.join(' ')));
        });
        info.continued = continued;

        const get = (r, role) => roles.map((x, c) => (x === role ? r.cells[c] : '')).filter(Boolean).join('\n');
        // the length is in bytes when its header says so (in the single-spaced mode the
        // header line can't be split into columns: then any "byte" in it counts)
        const lengthInBytes = roles.some((x, c) => x === 'length' && /byte/i.test(g.headers[c] || ''))
            || (!!table.fixedRoles && headerLines.some((l) => /\bbytes?\b|\[byte\]/i.test(l.cells.join(' '))));
        const names = {};
        const out = regs.map((r) => {
            const label = clean(get(r, 'label'));
            const typeText = clean(get(r, 'type'));
            const unitCell = get(r, 'unit'), descr = get(r, 'description'), scaleCell = get(r, 'scale');
            const issues = [];
            let type = typeText ? parseType(typeText) : null;
            if (type === undefined) { issues.push({ level: 'bad', text: 'unknown type "' + typeText + '"' }); type = 'uint16'; }
            if (type === null) { type = 'uint16'; issues.push({ level: 'warn', text: 'no type in the table: uint16 assumed' }); }
            let len = null;
            const sl = type === 'string' && typeText.match(/\((\d+)\)/);
            if (sl) { len = Number(sl[1]); issues.push({ level: 'warn', text: typeText + ': ' + len + ' registers assumed - some data sheets count characters (2 per register)' }); }
            const lt = clean(get(r, 'length'));
            if (lt && !sl) {
                const v = HEXPAIR.test(lt) ? parseInt(lt.replace(/\s/g, ''), 16) : Number(lt);
                if (isFinite(v)) len = lengthInBytes ? Math.ceil(v / 2) : v;
                if (len && TYPE_REGS[type] && len !== TYPE_REGS[type] && type !== 'string') {
                    issues.push({ level: 'warn', text: 'length ' + lt + (lengthInBytes ? ' bytes' : '') + ' does not match ' + type + ': the type decides' });
                }
            }
            const all = [label, unitCell, descr, scaleCell].filter(Boolean).join('\n');
            const sug = suggest(all);
            let unit = clean(unitCell) && clean(unitCell).length <= 8 ? clean(unitCell).replace(/^[\d.,]+\s*/, '') : findUnit(all);
            if (unit) unit = UNIT_NORMAL[unit.toLowerCase()] || UNIT_NORMAL[unit] || unit;
            if (clean(scaleCell) && isFinite(Number(clean(scaleCell).replace(',', '.')))) {
                sug.unshift({ kind: 'scale', value: Number(clean(scaleCell).replace(',', '.')), why: 'scale column', sure: true });
            } else if (clean(unitCell) && (/^([\d.,]+)\s*\S/).test(clean(unitCell))) {
                const v = Number(clean(unitCell).match(/^([\d.,]+)/)[1].replace(',', '.'));
                if (isFinite(v) && v !== 1) sug.unshift({ kind: 'scale', value: v, why: 'unit "' + clean(unitCell) + '"', sure: true });
            }
            // a type word inside the description wins over nothing (e.g. "ENUM" missing)
            if (sug.some((s) => s.kind === 'enum') && (type === 'uint16' || type === 'int16') && !typeText) type = 'enum';
            if (sug.some((s) => s.kind === 'bits') && (type === 'uint16' || type === 'int16')) type = 'flags';
            let name = camel(label || ('reg ' + r.addr.address));
            if (names[name]) { let k = 2; while (names[name + k]) k++; name = name + k; }
            names[name] = true;
            if (!label) issues.push({ level: 'warn', text: 'no name in the table' });
            return {
                // an uncertain SCALE would give wrong values: that row waits for a tick
                include: !issues.some((x) => x.level === 'bad') && !sug.some((s) => !s.sure && s.kind === 'scale'),
                original: clean(r.cells[ac]).split('\n')[0], address: r.addr.address,
                table: r.addr.table || opts.table || 'holding', name: name, label: label,
                type: type, typeText: typeText, unit: unit, access: parseAccess(clean(get(r, 'access'))) || (get(r, 'access') ? null : 'r'),
                accessText: clean(get(r, 'access')), length: len, suggestions: sug, issues: issues,
                text: all
            };
        });
        // a 32-bit value split over two registers: "... high ..." followed by "... low ..."
        out.forEach((r, i) => {
            const n = out[i + 1];
            if (n && n.address === r.address + 1 && /high|hi\b|msw|upper/i.test(r.text) && /low|lo\b|lsw|lower/i.test(n.text)) {
                r.suggestions.push({ kind: 'merge32', with: n.name, why: '"high" + "low" in the next register: one uint32, high word first', sure: false });
            }
            if (r.access === null) r.issues.push({ level: 'warn', text: 'access "' + r.accessText + '" not understood: read assumed' });
            if (r.access === null) r.access = 'r';
        });
        // overlaps (a 32-bit value runs into the next register)
        out.forEach((r) => {
            const end = r.address + (TYPE_REGS[r.type] || 1) - 1;
            const hit = out.find((x) => x !== r && x.table === r.table && x.address > r.address && x.address <= end);
            if (hit) r.issues.push({ level: 'warn', text: r.type + ' needs ' + (TYPE_REGS[r.type]) + ' registers; ' + hit.address + ' (' + hit.name + ') overlaps' });
        });
        // a copy that fell apart column by column: many address lines without anything else
        const lonely = regs.filter((r) => r.own.filter(Boolean).length === 1).length;
        if (regs.length >= 3 && lonely / regs.length > 0.6) info.notes.push('Most addresses stand alone on their line: this looks like a PDF copy that came out column by column. Use "per column" instead.');
        if (!regs.length) info.notes.push('No register lines found. Is the address column right, and the address style?');
        return { info: info, registers: out };
    }

    // per column: one box per role, combined line by line
    function parseColumns(boxes, opts) {
        const keys = Object.keys(boxes).filter((k) => clean(boxes[k]));
        const cols = keys.map((k) => String(boxes[k]).replace(/\r/g, '').split('\n').map(clean).filter(Boolean));
        const counts = keys.map((k, i) => k + ': ' + cols[i].length);
        const n = Math.max.apply(null, cols.map((c) => c.length).concat([0]));
        const same = cols.every((c) => c.length === n);
        const rows = [];
        for (let i = 0; i < n; i++) rows.push(keys.map((k, j) => (cols[j][i] || '').replace(/\t/g, ' ')).join('\t'));
        const res = parse(rows.join('\n'), Object.assign({}, opts, { roles: keys }));
        if (!same) res.info.notes.unshift('The boxes have a different number of lines (' + counts.join(', ') + '): check them before importing - a value spread over two lines in the PDF shifts everything below it.');
        res.info.counts = counts;
        return res;
    }

    // ------------------------------------------------------------------ result
    // gap: how many registers that are not in the profile may be read along (0 = none: a
    // register that doesn't exist answers exception 2)
    function readPlan(regs, max, gap) {
        max = max || 125; gap = gap || 0;
        const plan = [];
        ['coil', 'discrete', 'input', 'holding'].forEach((t) => {
            const lim = t === 'coil' || t === 'discrete' ? 2000 : max;
            const rs = regs.filter((r) => r.table === t).map((r) => [r.address, r.address + (TYPE_REGS[r.type] || r.length || 1) - 1]).sort((a, b) => a[0] - b[0]);
            let cur = null;
            rs.forEach(([a, e]) => {
                if (cur && a <= cur.to + 1 + gap && e - cur.from + 1 <= lim) cur.to = Math.max(cur.to, e);
                else { cur = { table: t, from: a, to: e }; plan.push(cur); }
            });
        });
        return plan;
    }
    function toProfile(regs, meta) {
        return Object.assign({ format: 2 }, meta || {}, {
            registers: regs.map((r) => {
                const o = { name: r.name };
                if (r.label) o.label = r.label;
                o.table = r.table; o.address = r.address; o.type = r.type;
                if (r.type === 'string' && r.length) o.length = r.length;
                if (r.scale !== undefined && r.scale !== 1) o.scale = r.scale;
                if (r.offset) o.offset = r.offset;
                if (r.unit) o.unit = r.unit;
                o.access = r.access;
                if (r.enum) o.enum = r.enum;
                if (r.bits) o.labels = r.bits;
                if (r.min !== undefined) { o.min = r.min; o.max = r.max; }
                return o;
            })
        });
    }

    const api = { ROLES, splitTable, parse, parseColumns, parseAddress, parseType, suggest, readPlan, toProfile, camel };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.PasteRules = api;
})(typeof window !== 'undefined' ? window : this);
