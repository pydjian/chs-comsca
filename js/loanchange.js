/* Loan extension screens, shared by the member portal (ask) and the officers' loan drawer (review).
   The new schedule shown is computed by the database, and the same figures are applied on approval. */
import { esc, money, modal, toast, fmtDate, alertBox } from './ui.js';
import { previewLoanChange, requestLoanChange, cancelLoanChange, decideLoanChange, getPolicy } from './domain.js';

function previewTable(pv) {
  return `<div class="tbl-wrap" style="max-height:220px"><table class="rtable"><thead><tr><th>#</th><th>Due</th><th class="num">Principal</th><th class="num">Interest</th><th class="num">Total</th></tr></thead><tbody>
    ${pv.rows.map((r, i) => `<tr><td data-label="#">${i + 1}</td><td data-label="Due">${fmtDate(r.dueDate)}</td><td data-label="Principal" class="num">${money(r.principal)}</td><td data-label="Interest" class="num">${money(r.interest)}</td><td data-label="Total" class="num">${money(r.total)}</td></tr>`).join('')}</tbody></table></div>`;
}
function summary(pv) {
  return `<dl class="kv"><dt>Still to repay (principal)</dt><dd>${money(pv.remaining)}</dd>
    ${pv.carried ? `<dt>Interest already due</dt><dd>${money(pv.carried)} (added to the first payment)</dd>` : ''}
    ${pv.penalties ? `<dt>Late penalties</dt><dd>${money(pv.penalties)} (waived on approval)</dd>` : ''}
    <dt>Interest on the new schedule</dt><dd>${money(pv.newInterest)}</dd></dl>`;
}

/** A member (or an officer for a member) asks to spread what is left over more months. */
export async function openExtendRequest(loan) {
  const policy = await getPolicy();
  let sent = false; let pv = null;
  await modal({
    title: 'Ask for more time', size: 'sm', subtitle: 'The council will review your request. Nothing changes until it is approved.',
    body: `<label>New number of months to repay what is left<input name="term" type="number" min="1" max="${policy.loanTermMonths}" value="${Math.min(policy.loanTermMonths, Math.max(2, loan.termMonths + 3))}" required></label>
      <label>Why do you need more time?<textarea name="reason" rows="3" required placeholder="e.g. harvest was delayed"></textarea></label>
      <div id="lcPrev" class="hint" aria-live="polite">Change the months to see your new payments.</div>`,
    onOpen: api => {
      const f = api.form.elements, box = api.form.querySelector('#lcPrev');
      const run = async () => {
        const t = Number(f.term.value); if (!t) return;
        try { pv = await previewLoanChange(loan.id, t); box.innerHTML = summary(pv) + previewTable(pv); } catch (e) { pv = null; box.textContent = e.message; }
      };
      f.term.addEventListener('change', run); run();
    },
    actions: [{ label: 'Cancel', value: false }, { label: 'Send request', kind: 'primary', onClick: async api => {
      const f = api.form.elements; await requestLoanChange(loan.id, Number(f.term.value), f.reason.value); sent = true;
      toast('Request sent to the council.', 'success'); return true;
    } }],
  });
  return sent;
}

/** Officers: review a waiting request, see the new schedule, approve (waiving penalties) or decline. */
export async function openChangeReview(change, loan, { dualBlocked = false } = {}) {
  const pv = await previewLoanChange(loan.id, change.newTerm).catch(e => ({ error: e.message }));
  let done = false;
  await modal({
    title: 'Extension request', size: '', subtitle: `${esc(change.reason)}`,
    body: pv.error ? alertBox('danger', esc(pv.error)) : `
      ${dualBlocked ? alertBox('warn', '<b>Second officer required.</b> You made this request, so another officer must decide it.') : ''}
      <p>Spread the unpaid balance over <b>${change.newTerm} months</b>. Payments already made are kept as they are.</p>
      ${summary(pv)}${previewTable(pv)}
      ${pv.penalties ? `<label class="check"><input type="checkbox" name="waive"> <span><b>Waive the ${money(pv.penalties)} in late penalties</b><small class="hint" style="display:block">Required to approve. The waiver is recorded.</small></span></label>` : ''}
      <label>Note<input name="note" autocomplete="off" placeholder="Required if you decline"></label>`,
    actions: [{ label: 'Close', value: false },
      { label: 'Decline', kind: 'danger', onClick: async api => { await decideLoanChange(change.id, false, { note: api.form.elements.note.value }); done = true; toast('Request declined.', 'success'); return true; } },
      ...(pv.error ? [] : [{ label: 'Approve extension', kind: 'primary', onClick: async api => {
        const f = api.form.elements; await decideLoanChange(change.id, true, { waive: !!f.waive?.checked, note: f.note.value }); done = true; toast('Extension approved. The new schedule is in place.', 'success'); return true; } }])],
  });
  return done;
}

export async function cancelChange(change) { await cancelLoanChange(change.id); toast('Request withdrawn.', 'success'); }
