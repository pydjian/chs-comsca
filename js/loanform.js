/* Printable loan application form. Opens from the member portal, the Members drawer and a loan's detail drawer.
   Pre-filled from the member's record and the association's policy; the amount, term and purpose can be typed in when the form
   is not tied to a request. Signatories are the Chairman, the Record-keeper and the Treasurer. Their printed names are optional and
   remembered on this device only (the app has no "chairman" account, so we do not pretend to know who holds the office). */

import { esc, money, icon, drawer, printPage, fmtDate, parsePesos, moneyField } from './ui.js';
import { memberStatement, getPolicy, buildSchedule, addMonths, listMembers } from './domain.js';
import { today } from './ledger.js';

const SIG_KEY = 'comsca.loanform.signatories.v1';
export const sigStore = {
  get() { try { return JSON.parse(localStorage.getItem(SIG_KEY) || '{}') || {}; } catch { return {}; } },
  set(v) { try { localStorage.setItem(SIG_KEY, JSON.stringify(v)); } catch { /* private mode: names just are not remembered */ } },
};

/** Names for the signature lines: the people holding each council office (Settings → People), else whatever was last typed on this device. */
export async function signatoryNames() {
  const names = { chairman: '', recorder: '', treasurer: '', ...sigStore.get() };
  try { const { all } = await import('./db.js'); for (const u of await all('users')) if (u.office && u.status === 'active' && u.name) names[u.office] = u.name; } catch { /* not staff: typed names only */ }
  return names;
}

const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const below1000 = n => (n < 20 ? ONES[n] : n < 100 ? TENS[Math.floor(n / 10)] + (n % 10 ? '-' + ONES[n % 10] : '') : ONES[Math.floor(n / 100)] + ' hundred' + (n % 100 ? ' ' + below1000(n % 100) : ''));

/** 150050 centavos -> "One thousand five hundred pesos and 50/100". */
export function pesosInWords(centavos) {
  const total = Math.max(0, Math.round(centavos || 0)); const pesos = Math.floor(total / 100), cts = total % 100;
  if (!pesos && !cts) return 'Zero pesos';
  const parts = []; let n = pesos;
  for (const [size, name] of [[1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']]) { if (n >= size) { parts.push(below1000(Math.floor(n / size)) + ' ' + name); n %= size; } }
  if (n) parts.push(below1000(n));
  const words = parts.join(' ') || 'zero';
  return `${words.charAt(0).toUpperCase()}${words.slice(1)} peso${pesos === 1 ? '' : 's'}${cts ? ` and ${String(cts).padStart(2, '0')}/100` : ''}`;
}

/** Everything the printed form shows, computed in one place so the preview and tests agree. */
export function loanFormModel({ member, policy, stmt, amount, term, purpose, emergency = false, loan = null, issued = today() }) {
  const principal = loan ? loan.principal : amount || 0, months = loan ? loan.termMonths : term || policy.loanTermMonths;
  const rate = loan ? loan.ratePct : policy.loanInterestRatePct, method = loan ? loan.interestMethod : policy.loanInterestMethod;
  const isEmergency = loan ? !!loan.emergency : !!emergency;
  const capacity = Math.max(0, stmt.balance * policy.loanMaxMultiplier - stmt.outstanding), emgMax = policy.emergencyLoanMax || 0;
  const sched = principal > 0 && months > 0 ? buildSchedule(principal, months, rate, issued, 0, method) : [];
  const interest = sched.reduce((s, r) => s + r.interest, 0);
  return { member, org: policy.orgName, issued, appNo: loan ? loan.id.slice(0, 8).toUpperCase() : '', principal, months, rate, method,
    purpose: loan ? loan.purpose || '' : purpose || '', balance: stmt.balance, outstanding: stmt.outstanding, capacity, multiplier: policy.loanMaxMultiplier,
    interest, total: principal + interest, instalment: sched[0]?.total ?? 0, firstDue: sched[0]?.dueDate || (months ? addMonths(issued, 1) : ''), emergency: isEmergency, emgMax,
    overLimit: isEmergency ? principal > emgMax : principal > capacity };
}

const line = (v, w = '') => `<span class="lf-line ${w}">${v ? esc(v) : '&nbsp;'}</span>`;
const row = (label, value, wide = false) => `<div class="lf-row ${wide ? 'wide' : ''}"><span class="lf-l">${esc(label)}</span>${value}</div>`;

export function loanFormHtml(m, names) {
  const sig = (title, key) => `<div class="lf-sig"><div class="lf-sigline"></div><b>${line(names[key] || '', 'name')}</b><span>${title}</span><span class="lf-date">Date: ____________</span></div>`;
  return `<div class="loan-form">
    <header><div class="lf-org">${esc(m.org)}</div><h2>LOAN APPLICATION FORM</h2>
      <div class="lf-meta"><span>Application No.: <b>${m.appNo || '__________'}</b></span><span>Date: <b>${fmtDate(m.issued)}</b></span></div></header>

    <section><h3>1. Applicant</h3>
      <div class="lf-grid">${row('Name', line(m.member.name))}${row('Member No.', line(m.member.memberNo))}
        ${row('Contact', line(m.member.contact))}${row('Member since', line(m.member.joinedAt ? fmtDate(m.member.joinedAt) : ''))}
        ${row('Address', line(m.member.address), true)}</div></section>

    <section><h3>2. Savings and existing loans</h3>
      <div class="lf-grid">${row('Savings balance', line(money(m.balance)))}${row('Outstanding loan balance', line(money(m.outstanding)))}
        ${row(`Maximum loanable (${m.multiplier}× savings, less loans)`, line(money(m.capacity)), true)}</div></section>

    <section><h3>3. Loan applied for</h3>
      <div class="lf-boxes"><span><i class="${m.emergency ? '' : 'on'}"></i> Regular loan</span><span><i class="${m.emergency ? 'on' : ''}"></i> Emergency loan (once per cycle, up to ${money(m.emgMax)})</span></div>
      <div class="lf-grid">${row('Amount (figures)', line(m.principal ? money(m.principal) : ''))}${row('Term', line(m.months ? `${m.months} month${m.months === 1 ? '' : 's'}` : ''))}
        ${row('Amount (in words)', line(m.principal ? pesosInWords(m.principal) : ''), true)}
        ${row('Purpose', line(m.purpose), true)}
        ${row('Interest', line(`${m.rate}% per month (${m.method === 'declining' ? 'declining balance' : 'flat'})`))}${row('First payment due', line(m.firstDue ? fmtDate(m.firstDue) : ''))}
        ${row('Monthly instalment (approx.)', line(m.instalment ? money(m.instalment) : ''))}${row('Total to repay', line(m.principal ? money(m.total) : ''))}</div>
      ${m.overLimit ? `<p class="lf-warn">The amount applied for is more than the ${m.emergency ? 'emergency loan limit' : 'maximum loanable'}. The council may reduce it.</p>` : ''}
      ${m.emergency ? '<p class="lf-text" style="margin:.4rem 0 0">Emergency loans are limited to one per member per cycle and may be more than the usual borrowing limit. Please state the emergency under Purpose.</p>' : ''}</section>

    <section><h3>4. Applicant’s statement</h3>
      <p class="lf-text">I certify that the information above is true and correct. I agree to repay this loan in monthly instalments, with interest, according to the repayment schedule and the policies of the association, and I understand that late payments may incur a penalty.</p>
      <div class="lf-sigs one"><div class="lf-sig"><div class="lf-sigline"></div><b>${line(m.member.name, 'name')}</b><span>Applicant’s signature over printed name</span><span class="lf-date">Date: ____________</span></div></div></section>

    <section><h3>5. For council use</h3>
      <div class="lf-boxes"><span><i></i> Approved</span><span><i></i> Approved with changes</span><span><i></i> Deferred</span><span><i></i> Disapproved</span></div>
      <div class="lf-grid">${row('Amount approved', line(''))}${row('Term approved', line(''))}${row('Remarks', line(''), true)}<div class="lf-row wide"><span class="lf-l"></span>${line('')}</div></div>
      <div class="lf-sigs">${sig('Chairman', 'chairman')}${sig('Record-keeper', 'recorder')}${sig('Treasurer', 'treasurer')}</div></section>
    <footer>Prepared with the ${esc(m.org)} app. A loan is released only after approval and recorded in the association’s books.</footer>
  </div>`;
}

/** Opens the form. `loan` ties it to an existing request; otherwise the amount, term and purpose are typed in. */
export async function openLoanForm({ memberId, loan = null, amount = null, term = null, purpose = '', emergency = false }) {
  const [policy, stmt, members] = await Promise.all([getPolicy(), memberStatement(memberId), listMembers().catch(() => [])]);
  const member = stmt.member || members.find(x => x.id === memberId);
  const state = { amount, emergency: !!emergency, term: term || policy.loanTermMonths, purpose, names: await signatoryNames() };
  const inputs = loan ? '' : `<div class="lf-inputs no-print">${(policy.emergencyLoanMax || 0) > 0 ? `<label class="check emergency-opt"><input type="checkbox" name="emergency" ${emergency ? 'checked' : ''}> <span><b>Emergency loan</b><small class="hint" style="display:block">Once per cycle, up to ${money(policy.emergencyLoanMax)}.</small></span></label>` : ''}<div class="form-grid">
      ${moneyField({ name: 'amount', label: 'Amount applied for', required: false, value: amount })}
      <label>Term (months)<input name="term" type="number" min="1" max="${policy.loanTermMonths}" value="${state.term}"></label></div>
      <label>Purpose<input name="purpose" maxlength="200" value="${esc(purpose)}" placeholder="e.g. school fees, home repairs"></label></div>`;
  const dr = drawer({
    title: 'Loan application form', subtitle: esc(member.name),
    body: `<div class="stack">${inputs}
      <details class="lf-names no-print"><summary>Signatory names (optional, printed under the signature line)</summary>
        <div class="form-grid"><label>Chairman<input name="chairman" value="${esc(state.names.chairman)}"></label><label>Record-keeper<input name="recorder" value="${esc(state.names.recorder)}"></label>
        <label>Treasurer<input name="treasurer" value="${esc(state.names.treasurer)}"></label></div><p class="hint">Remembered on this device only.</p></details>
      <div id="lfPreview"></div></div>`,
    footer: `<button class="btn primary" data-print>${icon('printer', 16)}Print / save as PDF</button>`,
  });
  const root = dr.body, pv = root.querySelector('#lfPreview');
  const paint = () => pv.innerHTML = loanFormHtml(loanFormModel({ member, policy, stmt, amount: state.amount, term: state.term, purpose: state.purpose, emergency: state.emergency, loan }), state.names);
  const read = () => {
    const f = n => root.querySelector(`[name=${n}]`);
    if (!loan) { const c = f('amount').value.trim() ? parsePesos(f('amount').value) : null; state.amount = c; state.term = Math.min(policy.loanTermMonths, Math.max(1, Number(f('term').value) || policy.loanTermMonths)); state.purpose = f('purpose').value; state.emergency = !!f('emergency')?.checked; }
    for (const k of ['chairman', 'recorder', 'treasurer']) state.names[k] = f(k).value.trim();
    sigStore.set(state.names); paint();
  };
  root.addEventListener('input', read); paint();
  dr.foot.querySelector('[data-print]').addEventListener('click', () => printPage());
  return dr;
}
