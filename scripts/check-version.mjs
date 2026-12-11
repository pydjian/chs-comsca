#!/usr/bin/env node
// Fails when js/version.js, the newest migration and CHANGELOG.md disagree.
import { readFileSync, readdirSync } from 'node:fs';
const src = readFileSync('js/version.js', 'utf8');
const VERSION = /VERSION = '([^']+)'/.exec(src)?.[1];
const DB = /DB_VERSION = '([^']+)'/.exec(src)?.[1];
const newest = readdirSync('supabase/migrations').filter(f => /^\d{4}_.*\.sql$/.test(f)).sort().pop().slice(0, 4);
const log = readFileSync('CHANGELOG.md', 'utf8');
const errs = [];
if (DB !== newest) errs.push(`js/version.js says database ${DB} but the newest migration is ${newest}.`);
if (!new RegExp(`^## ${VERSION.replace(/\./g, '\\.')}\\b`, 'm').test(log)) errs.push(`CHANGELOG.md has no "## ${VERSION}" section.`);
if (errs.length) { console.error(errs.join('\n')); process.exit(1); }
console.log(`OK: version ${VERSION}, database ${DB}.`);
