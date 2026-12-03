/* Printable member statement: savings, loans, dividends and Social Fund in one page, with a verification code.
   The code is a SHA-256 fingerprint of the figures shown. Regenerating the statement later gives the same code only
   if the underlying records are unchanged, so an officer can check a printed copy. It is a checksum, not a signature. */

import { esc, money, icon, drawer, printPage, fmtDate, badgeForStatus, toCSV, download, pesosPlain, initials } from './ui.js';
import { memberStatement, getPolicy, loanOutstanding, listSocialContributions } from './domain.js';
import { byIndex } from './db.js';
import { sha256Hex } from './crypto.js';
import { today } from './ledger.js';

export async function statementData(memberId) {
  const [stmt, policy, divs] = await Promise.all([memberStatement(memberId), getPolicy(), byIndex('dividends', 'memberId', memberId).catch(() => [])]);
  const social = await listSocialContributions({ memberId }).catch(() => []);
  const loans = [...stmt.loans].filter(l => !['rejected', 'cancelled'].includes(l.status)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { ...stmt, loans, policy, divs, social, socialTotal: social.reduce((s, r) => s + r.amount, 0) };
}

/** Deterministic fingerprint of the figures on the statement (no issue date, so it can be re-derived). */
export async function fingerprint(d) {
  const parts = [d.member.memberNo, d.balance, d.ledger.map(t => `${t.id}:${t.type}:${t.amount}`).join(','),
    d.loans.map(l => `${l.id}:${l.status}:${l.principal}:${l.status === 'active' ? loanOutstanding(l) : 0}`).join(','),
    d.divs.map(x => `${x.id}:${x.share}:${x.paidAt ? 1 : 0}`).join(','), d.socialTotal];
  const hex = (await sha256Hex(parts.join('|'))).slice(0, 12).toUpperCase();
  return hex.match(/.{4}/g).join('-');
}

export function statementHtml(d, code) {
  const m = d.member, ledger = [...d.ledger].reverse();
  const divTotal = d.divs.reduce((s, x) => s + x.share, 0);
  return `
    <div class="statement">
      <div class="st-head"><div class="st-org"><h2>${esc(d.policy.orgName)}</h2><p>Member statement · issued ${fmtDate(today())}</p></div>
        <div class="st-code"><span>Verification code</span><code>${esc(code)}</code></div></div>
      <div class="st-member"><div class="avatar" aria-hidden="true">${esc(initials(m.name))}</div>
        <div><h3>${esc(m.name)}</h3><span class="hint">${esc(m.memberNo)} · member since ${fmtDate(m.joinedAt)}</span></div></div>
      <dl class="st-kpis">
        <div><dt>Savings balance</dt><dd>${money(d.balance)}</dd></div>
        <div><dt>Total contributed</dt><dd>${money(d.totalContributed)}</dd></div>
        <div><dt>Loan balance</dt><dd>${money(d.outstanding)}</dd></div>
        <div><dt>Social Fund paid</dt><dd>${money(d.socialTotal)}</dd></div>
      </dl>
      <h4>Savings</h4>
      ${ledger.length ? `<div class="tbl-wrap"><table><thead><tr><th>Date</th><th>Type</th><th>Method</th><th class="num">Amount</th><th class="num">Balance</th></tr></thead><tbody>
        ${ledger.map(t => `<tr><td>${fmtDate(t.date)}</td><td>${badgeForStatus(t.type)}</td><td>${esc(t.method === 'cash' ? 'Cash' : (t.channel || 'Digital'))}${t.ref ? ` · ${esc(t.ref)}` : ''}</td>
          <td class="num ${t.type === 'withdrawal' ? 'neg' : ''}">${t.type === 'withdrawal' ? '−' : ''}${money(t.amount)}</td><td class="num">${money(t.balance)}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="hint">No savings recorded yet.</p>'}
      <h4>Loans</h4>
      ${d.loans.length ? `<div class="tbl-wrap"><table><thead><tr><th>Taken</th><th>Term</th><th>Rate</th><th class="num">Principal</th><th class="num">Outstanding</th><th>Status</th></tr></thead><tbody>
        ${d.loans.map(l => `<tr><td>${fmtDate(l.createdAt.slice(0, 10))}</td><td>${l.termMonths} mo</td><td>${l.ratePct}%/mo ${l.interestMethod === 'declining' ? 'declining' : 'flat'}</td>
          <td class="num">${money(l.principal)}</td><td class="num">${l.status === 'active' ? money(loanOutstanding(l)) : '—'}</td><td>${badgeForStatus(l.status)}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="hint">No loans.</p>'}
      ${d.divs.length ? `<h4>Dividends</h4><p class="hint">${money(divTotal)} declared · ${money(d.divs.filter(x => !x.paidAt).reduce((s, x) => s + x.share, 0))} not yet paid out.</p>` : ''}
      <p class="st-foot hint">Figures reflect the association’s records at the time of issue. The verification code lets an officer confirm this copy matches the records.</p>
    </div>`;
}

export async function openStatement(memberId) {
  const d = await statementData(memberId); const code = await fingerprint(d);
  const dr = drawer({
    title: `Statement · ${d.member.name}`, subtitle: `${esc(d.member.memberNo)} · code ${esc(code)}`,
    body: statementHtml(d, code),
    footer: `<button class="btn primary" data-print>${icon('printer', 16)}Print / save as PDF</button><button class="btn" data-csv>${icon('download', 16)}CSV</button>`,
  });
  dr.foot.querySelector('[data-print]').addEventListener('click', () => printPage());
  dr.foot.querySelector('[data-csv]').addEventListener('click', () => download(`statement-${d.member.memberNo}-${today()}.csv`, toCSV(d.ledger, [
    { label: 'Date', value: r => r.date }, { label: 'Type', value: r => r.type }, { label: 'Amount', value: r => pesosPlain(r.amount) },
    { label: 'Balance', value: r => pesosPlain(r.balance) }, { label: 'Method', value: r => r.method }, { label: 'Reference', value: r => r.ref || '' },
  ]), 'text/csv'));
  return dr;
}
