/* Bulk collection import and payroll-deduction export. Pure functions only (no DOM, no network) so they are easy to test;
   the Collections view wires them to the screen and posts through domain.recordContribution, exactly like the meeting sheet. */

import { parsePesos } from './ui.js';

/** Minimal RFC-4180 CSV reader. Detects comma, semicolon or tab; handles quotes, BOM and blank lines. */
export function parseCSV(text) {
  const src = String(text ?? '').replace(/^﻿/, '');
  const first = src.split(/\r?\n/).find(l => l.trim()) || '';
  const delim = [',', '\t', ';'].map(d => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && src[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some(x => x.trim())) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some(x => x.trim())) rows.push(row);
  return rows.map(r => r.map(x => x.trim()));
}

const HEAD = {
  memberNo: ['memberno', 'memberno.', 'member', 'memberid', 'no', 'id', 'number', 'membernumber', 'memberno'],
  amount: ['amount', 'contribution', 'savings', 'deduction', 'paid'],
  date: ['date', 'paymentdate', 'paidon'],
  method: ['method', 'mode', 'paymentmethod', 'channel'],
  ref: ['reference', 'ref', 'referenceno', 'refno'],
  social: ['social', 'socialfund', 'socialfundamount'],
  note: ['note', 'notes', 'remarks'],
};
const norm = s => String(s).toLowerCase().replace(/[^a-z0-9.]/g, '');

/** Works out which column is which. A file with no recognisable header is read as: member no, amount, date, method, reference. */
export function mapColumns(rows) {
  if (!rows.length) return { cols: {}, body: [], header: false };
  const names = rows[0].map(norm);
  const cols = {}; let hits = 0;
  for (const [key, aliases] of Object.entries(HEAD)) { const i = names.findIndex(n => aliases.includes(n)); if (i >= 0) { cols[key] = i; hits++; } }
  const header = hits >= 2 || (cols.memberNo !== undefined && cols.amount !== undefined);
  if (header) return { cols, body: rows.slice(1), header };
  return { cols: { memberNo: 0, amount: 1, date: 2, method: 3, ref: 4 }, body: rows, header: false };
}

export function parseDate(s, fallback) {
  const v = String(s ?? '').trim(); if (!v) return fallback;
  let y, m, d, x;
  if ((x = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) [, y, m, d] = x;
  else if ((x = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) [, m, d, y] = x;          // MM/DD/YYYY (Philippine spreadsheets)
  else return null;
  const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const t = new Date(iso + 'T00:00:00Z');
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === iso ? iso : null;
}

/**
 * Turns CSV text into rows ready to preview and post. Each result has `status`: 'ok' | 'dup' | 'error' and a plain-language `msg`.
 * ctx: { members, savings (existing, un-reversed), policy, today, defaultDate }
 */
export function validateImport(text, ctx) {
  const { cols, body, header } = mapColumns(parseCSV(text));
  const byNo = new Map(ctx.members.map(m => [m.memberNo.trim().toLowerCase(), m]));
  const seen = new Set(), out = [];
  const channels = new Map((ctx.policy.digitalMethods || []).map(c => [c.toLowerCase(), c]));
  body.forEach((r, i) => {
    const get = k => (cols[k] === undefined ? '' : (r[cols[k]] ?? '')).trim();
    const row = { line: i + 1 + (header ? 1 : 0), raw: r, memberNo: get('memberNo'), status: 'ok', msg: '' };
    const fail = msg => { row.status = 'error'; row.msg = row.msg || msg; };
    const m = byNo.get(row.memberNo.toLowerCase());
    if (!row.memberNo) fail('Member number is missing.');
    else if (!m) fail(`No member numbered “${row.memberNo}”.`);
    else if (m.status !== 'active') fail(`${m.name} is not an active member.`);
    row.member = m || null;
    const rawAmt = get('amount'), rawSoc = get('social');
    row.cents = rawAmt ? parsePesos(rawAmt) : 0;
    row.socCents = rawSoc ? parsePesos(rawSoc) : 0;
    if (rawAmt && row.cents === null) fail(`“${rawAmt}” is not a valid amount.`);
    else if (rawSoc && row.socCents === null) fail(`“${rawSoc}” is not a valid Social Fund amount.`);
    else if (!row.cents && !row.socCents) fail('No amount to record.');
    else if (row.cents && row.cents < ctx.policy.minContribution) fail(`Below the minimum contribution.`);
    else if (row.cents && row.cents > ctx.policy.maxContribution) fail(`Above the maximum contribution.`);
    row.date = parseDate(get('date'), ctx.defaultDate);
    if (row.date === null) fail('Date must look like 2026-12-03 or 12/03/2026.');
    else if (row.date > ctx.today) fail('Date is in the future.');
    const mRaw = get('method').toLowerCase();
    if (!mRaw || mRaw === 'cash') { row.method = 'cash'; row.channel = null; }
    else if (mRaw === 'digital') { row.method = 'digital'; row.channel = ctx.policy.digitalMethods?.[0] || null; }
    else if (channels.has(mRaw)) { row.method = 'digital'; row.channel = channels.get(mRaw); }
    else fail(`Unknown payment method “${get('method')}”.`);
    row.ref = get('ref'); row.note = get('note') || 'Imported collection';
    if (row.method === 'digital' && ctx.policy.requireDigitalReference && !row.ref) fail('A reference number is required for digital payments.');
    if (row.status === 'ok' && m) {
      const sig = `${m.id}|${row.date}|${row.cents}|${row.socCents}`;
      if (seen.has(sig)) { row.status = 'dup'; row.msg = 'Repeated earlier in this file.'; }
      else if (row.cents && ctx.savings.some(s => s.memberId === m.id && s.type === 'contribution' && s.date === row.date && s.amount === row.cents)) { row.status = 'dup'; row.msg = 'Already recorded for this date.'; }
      seen.add(sig);
    }
    out.push(row);
  });
  return { rows: out, header };
}

export const importTemplate = () =>
  'member_no,amount,date,method,reference,social_fund\nM-001,500.00,2026-12-03,cash,,50.00\nM-002,1000.00,2026-12-03,GCash,GC123456,50.00\n';

/**
 * Deduction list for the disbursing officer. For each active member:
 *   savings   = their latest contribution (or the minimum if they have none), loan = instalments due on or before month end
 *   (including anything overdue), social = the policy's Social Fund amount.
 * `month` is 'YYYY-MM'.
 */
export function payrollRows({ members, savings, loans, policy, month }) {
  const end = `${month}-31`;
  const lastBy = new Map();
  for (const s of [...savings].filter(s => s.type === 'contribution' && !s.reversedAt).sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt))) lastBy.set(s.memberId, s.amount);
  const loanBy = new Map();
  for (const l of loans) {
    if (l.status !== 'active') continue;
    for (const r of l.schedule) {
      const owed = Math.max(0, r.principal - r.paidPrincipal) + Math.max(0, r.interest - r.paidInterest);
      if (owed > 0 && r.dueDate <= end) loanBy.set(l.memberId, (loanBy.get(l.memberId) || 0) + owed);
    }
  }
  return members.filter(m => m.status === 'active').map(m => {
    const savingsDue = lastBy.get(m.id) ?? policy.minContribution, social = policy.socialFundAmount || 0, loan = loanBy.get(m.id) || 0;
    return { memberNo: m.memberNo, name: m.name, savings: savingsDue, social, loan, total: savingsDue + social + loan };
  });
}
