/* Acknowledgement Receipts. One numbered receipt per payment, opened from any button marked data-receipt="kind:id".
   The number and check code are issued by the database the first time a receipt is opened and never change. The receipt always shows
   the live record, so a payment that was reversed later reads VOID. It is an acknowledgement that the payment was received, not a BIR official receipt. */

import { esc, money, icon, modal, printPage, fmtDate, toast } from './ui.js';
import { rpc } from './supa.js';
import { pesosInWords, signatoryNames } from './loanform.js';
import { getPolicy } from './domain.js';

const OFFICE = { chairman: 'Chairman', recorder: 'Record-keeper', treasurer: 'Treasurer' };
const TITLE = { contribution: 'Savings contribution', withdrawal: 'Savings withdrawal', repayment: 'Loan payment', social: 'Social Fund contribution', dividend: 'Dividend payout' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const stamp = iso => { const d = new Date(new Date(iso).getTime() + 8 * 3600_000); return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };
const line = v => `<span class="lf-line">${v ? esc(v) : '&nbsp;'}</span>`;
const row = (label, value, wide = false) => `<div class="lf-row ${wide ? 'wide' : ''}"><span class="lf-l">${esc(label)}</span>${value}</div>`;

/** The wording for what the money was for. */
export function receiptPurpose(r) {
  if (r.kind === 'repayment') return r.payoff ? 'Loan paid off early' : 'Loan instalment payment';
  if (r.kind === 'withdrawal') return 'Savings withdrawal paid out to the member';
  return TITLE[r.kind] || 'Payment';
}

/** The printable paper. `org` is the association's name; `names` the council signatories. */
export function receiptHtml(r, { org = '', names = {} } = {}) {
  const paidIn = r.kind === 'withdrawal' || r.kind === 'dividend';
  const how = r.method === 'cash' ? 'Cash' : `Digital${r.reference ? ` (ref ${r.reference})` : ''}`;
  const extra = [];
  if (r.kind === 'repayment') {
    extra.push(row('Applied to principal', line(money(r.principal_paid))), row('Applied to interest', line(money(r.interest_paid))));
    if (Number(r.penalty_paid)) extra.push(row('Applied to penalty', line(money(r.penalty_paid))));
    if (Number(r.waived)) extra.push(row('Interest waived (early payoff)', line(money(r.waived))));
    extra.push(row('Loan principal left', line(money(r.principal_balance_after)), true));
  }
  if (r.kind === 'contribution' || r.kind === 'withdrawal') extra.push(row('Savings balance after', line(money(r.balance_after)), true));
  if (r.kind === 'dividend' && r.cycle) extra.push(row('Cycle', line(r.cycle), true));
  const officer = r.received_by ? `${r.received_by}${r.received_office ? ` · ${OFFICE[r.received_office] || ''}` : ''}` : '';
  const sig = (title, name, sub = '') => `<div class="lf-sig"><div class="lf-sigline"></div><b>${line(name)}</b><span>${esc(title)}</span>${sub ? `<span class="lf-sub">${esc(sub)}</span>` : ''}</div>`;
  const noted = names.chairman || names.treasurer || '';
  return `<div class="loan-form ar${r.void ? ' is-void' : ''}">
    ${r.void ? `<div class="ar-void" aria-label="Void">VOID</div>` : ''}
    <header><div class="lf-org">${esc(org)}</div><h2>ACKNOWLEDGEMENT RECEIPT</h2>
      <div class="lf-meta"><span>No.: <b>${esc(r.no)}</b></span><span>Date: <b>${fmtDate(String(r.tx_date).slice(0, 10))}</b></span></div></header>
    ${r.void ? `<p class="lf-warn"><b>This payment was reversed${r.void_at ? ' on ' + fmtDate(String(r.void_at).slice(0, 10)) : ''}.</b> This receipt is no longer valid.${r.void_reason ? ' Reason: ' + esc(r.void_reason) : ''}</p>` : ''}
    <section><div class="lf-grid">
      ${row(paidIn ? 'Paid to' : 'Received from', line(r.member_name))}${row('Member No.', line(r.member_no))}
      ${row('Amount (figures)', line(money(r.amount)))}${row('Paid by', line(how))}
      ${row('Amount (in words)', line(pesosInWords(Number(r.amount))), true)}
      ${row('For', line(receiptPurpose(r)), true)}
      ${r.note ? row('Note', line(r.note), true) : ''}${extra.join('')}</div></section>
    <p class="lf-text">${paidIn ? 'The member acknowledges receiving the amount stated above from the association.' : 'The association acknowledges receiving the amount stated above from the member, to be recorded in its books.'}</p>
    <div class="lf-sigs">${sig('Received by · signature over printed name', officer)}${sig('Paid by · member’s signature over printed name', r.member_name)}${sig('Noted by · Chairman', noted)}</div>
    <footer>Check code <b>${esc(r.code)}</b> · Issued ${esc(stamp(r.issued_at))} · Keep this receipt for your records. This is an acknowledgement receipt, not an official receipt for tax purposes.</footer>
  </div>`;
}

const textSummary = (r, org) => `${org}\nAcknowledgement Receipt ${r.no}\n${r.member_name} · ${r.member_no}\n${money(r.amount)} · ${receiptPurpose(r)}\nDate: ${fmtDate(String(r.tx_date).slice(0, 10))}\nCheck code: ${r.code}${r.void ? '\n*** VOID: this payment was reversed ***' : ''}`;

/** Fetches (and, the first time, numbers) the receipt, then shows it with Print / Save as PDF / Share. */
export async function openReceipt(kind, id) {
  let r; try { r = await rpc('rpc_receipt', { p_kind: kind, p_ref: id }); } catch (e) { toast(/function|schema|0028/i.test(e.message) ? 'Receipts need database migration 0028_receipts.sql.' : e.message, 'error'); return; }
  const org = (await getPolicy().catch(() => null))?.orgName || 'CoMSCA';
  const names = await signatoryNames().catch(() => ({}));
  const html = receiptHtml(r, { org, names });
  await modal({ title: `Receipt ${r.no}`, subtitle: `${esc(r.member_name)} · ${money(r.amount)}`, size: 'lg', body: html,
    actions: [{ label: 'Close', value: false },
      ...(navigator.share ? [{ label: 'Share', onClick: async () => { try { await navigator.share({ title: `Receipt ${r.no}`, text: textSummary(r, org) }); } catch { /* cancelled */ } return false; } }] : []),
      { label: 'Print / Save as PDF', kind: 'primary', onClick: async api => { printPage(api.root.querySelector('.loan-form')); return false; } }] });
}

/** Officers: type the number and check code from a paper receipt to see whether it is genuine. */
export async function openCheckReceipt() {
  await modal({ title: 'Check a receipt', size: 'sm', subtitle: 'Type the number and the check code printed at the bottom of the receipt.',
    body: `<label>Receipt number<input name="no" autocomplete="off" placeholder="AR-2026-000123" required></label>
      <label>Check code<input name="code" autocomplete="off" placeholder="6 characters" maxlength="6" required></label><div id="chkOut" role="status" style="margin-top:.6rem"></div>`,
    actions: [{ label: 'Close', value: false }, { label: 'Check', kind: 'primary', onClick: async api => {
      const f = api.form.elements, out = api.root.querySelector('#chkOut');
      try {
        const r = await rpc('rpc_check_receipt', { p_no: f.no.value, p_code: f.code.value });
        out.innerHTML = !r.valid ? `<div class="alert danger">No receipt matches that number and code. Treat it as not genuine.</div>`
          : `<div class="alert ${r.void ? 'warn' : 'ok'}"><b>${r.void ? 'Genuine, but VOID' : 'Genuine receipt'}</b><br>${esc(r.member_name)} (${esc(r.member_no)}) · ${money(r.amount)} · ${esc(TITLE[r.kind] || '')} · ${fmtDate(String(r.tx_date).slice(0, 10))}${r.void ? `<br>The payment was reversed${r.void_reason ? ': ' + esc(r.void_reason) : ''}.` : ''}</div>`;
      } catch (e) { out.innerHTML = `<div class="alert danger">${esc(e.message)}</div>`; }
      return false;
    } }] });
}

/* Any button marked data-receipt="kind:id" opens that payment's receipt. */
document.addEventListener('click', e => {
  const b = e.target.closest?.('[data-receipt]'); if (!b) return;
  e.preventDefault(); const [kind, id] = b.dataset.receipt.split(':'); if (kind && id) openReceipt(kind, id);
});
export const receiptBtn = (kind, id, label = 'Receipt') => `<button type="button" class="btn sm" data-receipt="${kind}:${id}" title="Acknowledgement receipt">${icon('file', 14)}${esc(label)}</button>`;
