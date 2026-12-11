#!/usr/bin/env node
// Copies the BRAND block of js/config.js into the static files that JavaScript cannot reach:
// index.html (title, description, canonical, link-preview tags) and manifest.webmanifest.
// Usage: node scripts/apply-brand.mjs        (safe to run repeatedly)
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve, dirname } from 'node:path';
const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
const { BRAND: B } = await import(pathToFileURL(resolve(root, 'js/config.js')).href);
if (!B || !B.orgName) { console.error('js/config.js has no BRAND block.'); process.exit(1); }
const cfgSrc = readFileSync(resolve(root, 'js/config.js'), 'utf8');
if (/szotpwvnrpocokebfwpw/.test(cfgSrc) && !/Cabalinadan/.test(B.orgName)) console.warn('WARNING: js/config.js still points to the original developer\'s Supabase project. Put THIS school\'s SUPABASE_URL and SUPABASE_ANON_KEY there.');
const esc = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const title = `${B.appName} · ${B.orgName}`;
const desc = `Savings, loans and collections for the ${B.defaultAssociationName}.`;
const ogDesc = `Savings, loans and collections for the ${B.orgName} savings and credit association.`;
let html = readFileSync(resolve(root, 'index.html'), 'utf8');
const set = (re, val) => { if (!re.test(html)) throw new Error('pattern not found: ' + re); html = html.replace(re, val); };
set(/<title>.*?<\/title>/, `<title>${esc(title)}</title>`);
set(/(<meta name="description" content=").*?(">)/, `$1${esc(desc)}$2`);
set(/(<meta property="og:title" content=").*?(">)/, `$1${esc(title)}$2`);
set(/(<meta property="og:description" content=").*?(">)/, `$1${esc(ogDesc)}$2`);
if (B.siteUrl) {
  set(/(<link rel="canonical" href=").*?(">)/, `$1${esc(B.siteUrl)}$2`);
  set(/(<meta property="og:url" content=").*?(">)/, `$1${esc(B.siteUrl)}$2`);
  set(/(<meta property="og:image" content=").*?(">)/, `$1${esc(B.siteUrl)}icons/icon-512.png$2`);
}
writeFileSync(resolve(root, 'index.html'), html);
const mp = resolve(root, 'manifest.webmanifest');
let man = readFileSync(mp, 'utf8');
const j = v => JSON.stringify(v);
const setM = (key, val) => { man = man.replace(new RegExp(`^(  "${key}": ).*?(,?)$`, "m"), (_, a, c) => `${a}${j(val)}${c}`); };
setM('name', `${B.appName} — ${B.orgName}`);
setM('short_name', B.appName);
setM('description', `${B.assocName}: savings, loans, collections and reports for ${B.orgName}.`);
JSON.parse(man);
writeFileSync(mp, man);
console.log('Applied branding:', title);
