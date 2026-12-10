#!/usr/bin/env node
/* Fails when app files changed but the service worker's cache name did not.
   Without a new cache name, phones keep running the old copy of the app.
   Usage: node scripts/check-cache-bump.mjs <base-ref>     (default origin/main) */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const base = process.argv[2] || 'origin/main';
const sh = c => execSync(c, { encoding: 'utf8' }).trim();
const APP = /^(index\.html|manifest\.webmanifest|css\/|js\/|fonts\/|vendor\/|img\/|icons\/)/;

const changed = sh(`git diff --name-only ${base}...HEAD`).split('\n').filter(Boolean);
const appFiles = changed.filter(f => APP.test(f));
if (!appFiles.length) { console.log('No app files changed; cache name need not change.'); process.exit(0); }

const cacheOf = src => /const CACHE = '([^']+)'/.exec(src)?.[1];
const now = cacheOf(readFileSync('sw.js', 'utf8'));
let before; try { before = cacheOf(sh(`git show ${base}:sw.js`)); } catch { before = null; }
if (now && now !== before) { console.log(`OK: cache name ${before} → ${now}.`); process.exit(0); }
console.error(`App files changed (${appFiles.slice(0, 5).join(', ')}${appFiles.length > 5 ? ', …' : ''}) but the cache name in sw.js is still ${now}.\nRun: node scripts/bump-cache.mjs`);
process.exit(1);
