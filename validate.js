#!/usr/bin/env node
'use strict';
// The catalog's own check. Every profiles/<id>.json must be a valid device profile - by
// the SAME rules file the Node-RED runtime and the editor use (editor/registers.js) - and
// be named after its id. index.json is not written by hand: it is built from the
// profile files.
//
//   node validate.js                 check the profiles; say whether index.json is current
//   node validate.js --write-index   also rewrite index.json from the profile files
//
// Exit non-zero on an invalid profile (used by CI on pull requests).
const fs = require('fs');
const path = require('path');
const { validateProfile } = require('./editor/registers.js');

const ROOT = __dirname, DIR = path.join(ROOT, 'profiles'), INDEX = path.join(ROOT, 'index.json');
const write = process.argv.indexOf('--write-index') >= 0;
function fail(msg) { console.error('✗ ' + msg); process.exitCode = 1; }

const entries = [];
for (const f of fs.readdirSync(DIR).filter((x) => /\.json$/i.test(x)).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
    let p;
    try { p = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch (e) { fail('profiles/' + f + ': not valid JSON (' + e.message + ')'); continue; }
    const err = validateProfile(p);
    if (err) { fail('profiles/' + f + ': ' + err); continue; }
    if (p.id + '.json' !== f) { fail('profiles/' + f + ': the file must be named after its id ("' + p.id + '.json")'); continue; }
    const e = { id: p.id, name: p.name || p.id };
    for (const k of ['vendor', 'model', 'version', 'description']) if (p[k]) e[k] = p[k];
    e.registers = p.registers.length;
    e.file = 'profiles/' + f;
    entries.push(e);
    console.log('✓ ' + p.id + '  (' + p.registers.length + ' registers)');
}
if (process.exitCode) { console.error('\nCatalog validation FAILED'); process.exit(); }
if (!entries.length) { fail('no profiles'); process.exit(); }

// index.json: { version, updated, profiles: [...] } - "updated" only moves when the list does
let old = null;
try { old = JSON.parse(fs.readFileSync(INDEX, 'utf8')); } catch (e) { /* missing or broken: rewritten */ }
const same = old && JSON.stringify(old.profiles) === JSON.stringify(entries) && old.version === 2;
if (same) console.log('\nCatalog OK - ' + entries.length + ' profiles, index.json is current');
else if (write) {
    fs.writeFileSync(INDEX, JSON.stringify({ version: 2, updated: new Date().toISOString().slice(0, 10), profiles: entries }, null, 2) + '\n');
    console.log('\nCatalog OK - ' + entries.length + ' profiles, index.json rewritten');
} else console.log('\nCatalog OK - ' + entries.length + ' profiles. index.json is not current: it is rebuilt on main (node validate.js --write-index)');
