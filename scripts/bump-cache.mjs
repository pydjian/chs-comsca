#!/usr/bin/env node
/* Raises the service worker cache number (comsca-chs-v71 → v72) so phones fetch the new version. */
import { readFileSync, writeFileSync } from 'node:fs';
const s = readFileSync('sw.js', 'utf8');
const m = /const CACHE = 'comsca-chs-v(\d+)'/.exec(s);
if (!m) { console.error("Could not find the CACHE line in sw.js"); process.exit(1); }
const next = Number(m[1]) + 1;
writeFileSync('sw.js', s.replace(m[0], `const CACHE = 'comsca-chs-v${next}'`));
console.log(`Cache name is now comsca-chs-v${next}`);
