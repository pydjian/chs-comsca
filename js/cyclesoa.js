/* End-of-cycle statement of account (SOA) for one member: what they saved, borrowed and repaid in the cycle, their share-out,
   and where they stand when the cycle ended. Printable, with a verification code and signature lines.
   A member reads their own (the database limits the rows); officers can print one or everyone's. */

import { esc, money, icon, drawer, fmtDate, printPage, alertBox } from './ui.js';
import { getPolicy, listCycles, listMembers, listSavings, listLoans, listSocialContributions, listSocialShares, loanOutstanding } from './domain.js';
import { all } from './db.js';
import { sha256Hex } from './crypto.js';
import { today } from './ledger.js';
import { signatoryNames } from './loanform.js';

const sum = (rows, f) => rows.reduce((s, r) => s + f(r), 0);
const inCycle = (d, c) => !!d && d >= c.startDate && d <= c.endDate;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = ym => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

/** Pure: every figure on one member's SOA, so the screen, the printout and the tests agree. */
export function cycleSoaModel({ cycle, policy, member, savings, loans, repayments, dividends, socialContribs, socialShares, asOf = today() }) {
  const signed = s => s.type === 'withdrawal' ? -s.amount : s.amount;
  const mine = savings.filter(s => s.memberId === member.id && !s.reversedAt && s.date <= cycle.endDate)
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.createdAt).localeCompare(String(b.createdAt)));
  const opening = sum(mine.filter(s => s.date < cycle.startDate), signed);
  let run = opening;
  const lines = mine.filter(s => s.date >= cycle.startDate).map(s => ({ date: s.date, type: s.type, amount: s.amount, ref: s.ref || '', method: s.method, balance: (run += signed(s)) }));
  const contributions = lines.filter(l => l.type === 'contribution'), withdrawals = lines.filter(l => l.type === 'withdrawal');
  const byMonth = new Map(); for (const c of contributions) byMonth.set(c.date.slice(0, 7), (byMonth.get(c.date.slice(0, 7)) || 0) + c.amount);
  const months = [...byMonth.entries()].sort().map(([ym, amount]) => ({ label: monthLabel(ym), amount }));
  const myRep = repayments.filter(r => r.memberId === member.id && inCycle(r.date, cycle));
  const myLoans = loans.filter(l => l.memberId === member.id && ['active', 'closed'].includes(l.status)
    && (inCycle(String(l.disbursedAt || '').slice(0, 10), cycle) || myRep.some(r => r.loanId === l.id) || l.status === 'active'))
    .sort((a, b) => String(a.disbursedAt).localeCompare(String(b.disbursedAt)))
    .map(l => { const rs = myRep.filter(r => r.loanId === l.id);
      return { id: l.id, releasedOn: String(l.disbursedAt || '').slice(0, 10), principal: l.principal, termMonths: l.termMonths, ratePct: l.ratePct, method: l.interestMethod, emergency: !!l.emergency,
        paidPrincipal: sum(rs, r => r.principalPaid), paidInterest: sum(rs, r => r.interestPaid), paidPenalty: sum(rs, r => r.penaltyPaid), paidTotal: sum(rs, r => r.amount), status: l.status,
        balance: l.status === 'active' ? loanOutstanding(l) : 0 }; });
  const div = dividends.find(d => d.cycleId === cycle.id && d.memberId === member.id) || null;
  const soc = socialShares.find(s => s.cycleId === cycle.id && s.memberId === member.id) || null;
  const socialPaid = sum(socialContribs.filter(s => s.memberId === member.id && s.cycleId === cycle.id), s => s.amount);
  const loanBalance = sum(myLoans, l => l.balance);
  const m = {
    org: policy.orgName, cycle, closed: cycle.status === 'closed', asOf, member: { id: member.id, no: member.memberNo, name: member.name },
    savings: { opening, contributed: sum(contributions, l => l.amount), withdrawn: sum(withdrawals, l => l.amount), closing: run, lines, months, count: contributions.length },
    loans: myLoans, loanBalance, loanPaid: sum(myLoans, l => l.paidTotal),
    dividend: div ? { average: div.averageBalance, rate: div.rate, share: div.share, paid: !!div.paidAt } : null,
    social: { contributed: socialPaid, share: soc ? soc.share : null, paid: soc ? !!soc.paidAt : null },
  };
  m.net = m.savings.closing + (m.dividend?.share || 0) + (m.social.share || 0) - loanBalance;
  return m;
}

export async function soaCode(m) {
  const parts = [m.member.no, m.cycle.id, m.savings.opening, m.savings.closing, m.savings.lines.map(l => `${l.date}:${l.type}:${l.amount}`).join(','),
    m.loans.map(l => `${l.id}:${l.principal}:${l.paidTotal}:${l.balance}`).join(','), m.dividend?.share ?? '', m.social.share ?? '', m.net];
  return (await sha256Hex(parts.join('|'))).slice(0, 12).toUpperCase().match(/.{4}/g).join('-');
}

const row = (label, value, strong = false) => `<tr class="${strong ? 'yr-total' : ''}"><td>${label}</td><td class="num">${value}</td></tr>`;
const sig = (v, title) => `<div class="lf-sig"><div class="lf-sigline"></div><b><span class="lf-line name">${v ? esc(v) : '&nbsp;'}</span></b><span>${title}</span><span class="lf-date">Date: ____________</span></div>`;

export function cycleSoaHtml(m, code, names = {}) {
  const c = m.cycle, s = m.savings;
  const status = m.closed ? `Cycle closed ${c.closedAt ? fmtDate(String(c.closedAt).slice(0, 10)) : ''}` : `Cycle still open. Figures are as of ${fmtDate(m.asOf)}`;
  return `<div class="loan-form soa soa-page">
    <header><div class="lf-org">${esc(m.org)}</div><h2>STATEMENT OF ACCOUNT</h2>
      <div class="lf-meta"><span>Member: <b>${esc(m.member.name)}</b> (${esc(m.member.no)})</span><span>Cycle: <b>${esc(c.name)}</b> (${fmtDate(c.startDate)} to ${fmtDate(c.endDate)})</span></div>
      <div class="lf-meta"><span>${esc(status)}</span><span>Verification code: <code>${esc(code)}</code></span></div></header>

    <section><h3>1. Savings</h3>
      <table class="yr"><tbody>${row('Balance at start of cycle', money(s.opening))}${row(`Contributions (${s.count})`, money(s.contributed))}${row('Withdrawals', s.withdrawn ? '−' + money(s.withdrawn) : money(0))}${row('Balance at end of cycle', money(s.closing), true)}</tbody></table>
      ${s.lines.length ? `<p class="yr-sub">Transactions</p><table class="yr"><thead><tr><th>Date</th><th>Type</th><th>Reference</th><th class="num">Amount</th><th class="num">Balance</th></tr></thead><tbody>
        ${s.lines.map(l => `<tr><td>${fmtDate(l.date)}</td><td>${l.type === 'withdrawal' ? 'Withdrawal' : 'Contribution'}</td><td>${esc(l.ref || (l.method === 'cash' ? 'Cash' : ''))}</td><td class="num">${l.type === 'withdrawal' ? '−' : ''}${money(l.amount)}</td><td class="num">${money(l.balance)}</td></tr>`).join('')}</tbody></table>` : '<p class="hint">No savings transactions in this cycle.</p>'}</section>

    <section><h3>2. Loans</h3>
      ${m.loans.length ? `<table class="yr"><thead><tr><th>Released</th><th class="num">Principal</th><th>Terms</th><th class="num">Paid this cycle</th><th class="num">Balance</th></tr></thead><tbody>
        ${m.loans.map(l => `<tr><td>${l.releasedOn ? fmtDate(l.releasedOn) : '—'}${l.emergency ? ' (emergency)' : ''}</td><td class="num">${money(l.principal)}</td><td>${l.termMonths} mo · ${l.ratePct}%/mo ${l.method === 'declining' ? 'declining' : 'flat'}</td>
          <td class="num">${money(l.paidTotal)}<br><small>principal ${money(l.paidPrincipal)} · interest ${money(l.paidInterest)}${l.paidPenalty ? ` · penalty ${money(l.paidPenalty)}` : ''}</small></td><td class="num">${l.status === 'active' ? money(l.balance) : 'Paid in full'}</td></tr>`).join('')}</tbody></table>
        <table class="yr"><tbody>${row('Total paid on loans this cycle', money(m.loanPaid))}${row('Loan balance still owing', money(m.loanBalance), true)}</tbody></table>` : '<p class="hint">No loans in this cycle.</p>'}</section>

    <section><h3>3. Share-out</h3>
      ${m.dividend ? `<table class="yr"><tbody>${row('Average savings balance used', money(m.dividend.average))}${row('Dividend', money(m.dividend.share))}${row('Dividend status', m.dividend.paid ? 'Paid out' : 'Not yet paid out')}</tbody></table>` : '<p class="hint">No dividend has been declared for this cycle yet.</p>'}
      <table class="yr"><tbody>${row('Social Fund contributed this cycle', money(m.social.contributed))}${m.social.share != null ? row('Social Fund share-out', money(m.social.share) + (m.social.paid ? '' : ' (not yet paid out)')) : ''}</tbody></table></section>

    <section><h3>4. Where you stand</h3>
      <table class="yr"><tbody>${row('Savings at end of cycle', money(s.closing))}${m.dividend ? row('Plus dividend', money(m.dividend.share)) : ''}${m.social.share != null ? row('Plus Social Fund share-out', money(m.social.share)) : ''}${row('Less loan balance still owing', '−' + money(m.loanBalance))}${row('Net position', money(m.net), true)}</tbody></table>
      <p class="hint">This statement shows your records only. Amounts already paid out to you are not deducted here, so check the “paid out” notes above. The verification code lets an officer confirm this copy matches the association’s records.</p></section>

    <div class="lf-sigs">${sig(m.member.name, 'Member · Received')}${sig(names.treasurer, 'Treasurer · Prepared by')}${sig(names.chairman, 'Chairman · Noted by')}</div>
  </div>`;
}

async function loadSource() {
  const [policy, cycles, members, savings, loans, repayments, dividends, socialContribs, socialShares] = await Promise.all([
    getPolicy(), listCycles(), listMembers().catch(() => []), listSavings(), listLoans(), all('repayments'), all('dividends'), listSocialContributions().catch(() => []), listSocialShares().catch(() => [])]);
  return { policy, cycles, members, savings, loans, repayments, dividends, socialContribs, socialShares };
}
const pickCycle = (cycles, id) => cycles.find(c => c.id === id) || cycles.find(c => c.status === 'closed') || cycles[0];

/** One member's SOA (the member themself, or an officer). With no cycle given, the latest closed cycle, else the current one. */
export async function openCycleSoa(memberId, cycleId = '') {
  const src = await loadSource(); const cycle = pickCycle(src.cycles, cycleId);
  if (!cycle) throw new Error('There is no cycle yet.');
  const member = src.members.find(m => m.id === memberId) || (await import('./domain.js').then(d => d.memberStatement(memberId))).member;
  const [m, names] = await Promise.all([Promise.resolve(cycleSoaModel({ ...src, cycle, member })), signatoryNames()]);
  const code = await soaCode(m);
  const dr = drawer({ title: 'Statement of account', subtitle: `${esc(m.member.name)} · ${esc(cycle.name)}`,
    body: `${m.closed ? '' : alertBox('info', 'This cycle is still open, so these figures are as of today. Print again after the cycle closes for the final statement.')}${cycleSoaHtml(m, code, names)}`,
    footer: `<button class="btn primary" data-print>${icon('printer', 16)}Print / save as PDF</button>` });
  dr.foot.querySelector('[data-print]').addEventListener('click', () => printPage());
  return dr;
}

/** Officers: every member's SOA for a cycle, one per page. */
export async function openCycleSoaAll(cycleId = '') {
  const src = await loadSource(); const cycle = pickCycle(src.cycles, cycleId);
  if (!cycle) throw new Error('There is no cycle yet.');
  const names = await signatoryNames();
  const models = src.members.filter(x => x.status === 'active').map(member => cycleSoaModel({ ...src, cycle, member }))
    .filter(m => m.savings.lines.length || m.savings.closing || m.loans.length || m.dividend)
    .sort((a, b) => String(a.member.no).localeCompare(String(b.member.no), undefined, { numeric: true }));
  const pages = []; for (const m of models) pages.push(cycleSoaHtml(m, await soaCode(m), names));
  const dr = drawer({ title: 'Member statements', subtitle: `${esc(cycle.name)} · ${models.length} member${models.length === 1 ? '' : 's'}`,
    body: pages.length ? `${cycle.status === 'closed' ? '' : alertBox('info', 'This cycle is still open, so these figures are as of today.')}${pages.join('')}` : '<p class="hint">No members have activity in this cycle.</p>',
    footer: pages.length ? `<button class="btn primary" data-print>${icon('printer', 16)}Print all (${pages.length}) / save as PDF</button>` : '' });
  dr.foot.querySelector('[data-print]')?.addEventListener('click', () => printPage());
  return dr;
}
