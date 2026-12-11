/* Business operations. Every write is ONE rpc_* call: the database validates, posts the journal, updates the
   sub-ledger and writes the audit record in a single transaction, or none of it happens. */
import { BRAND } from './brand.js';
import { all, get, byIndex, uid, invalidate } from './db.js';
import { rpc } from './supa.js';
import { today, balances, resetLedgerCache } from './ledger.js';
import { session } from './auth.js';

/* ---------------- Policy (versioned, effective-dated, two-person approval) ---------------- */
const POLICY_MAP = {                 // UI name           → stored name
  orgName: 'org_name', shareValue: 'share_value', minContribution: 'min_contribution', maxContribution: 'max_contribution',
  cycleMonths: 'cycle_months', loanInterestRatePct: 'loan_rate_pct', loanInterestMethod: 'loan_interest_method', loanMaxMultiplier: 'loan_multiplier', loanTermMonths: 'loan_term_months',
  loanGraceDays: 'grace_days', emergencyLoanMax: 'emergency_loan_max', socialFundAmount: 'social_fund_amount', penaltyRatePct: 'penalty_rate_pct', dividendPayoutPct: 'payout_pct',
  dualControlThreshold: 'dual_control_threshold', digitalMethods: 'digital_methods', requireDigitalReference: 'require_digital_ref',
};
export const DEFAULT_POLICY = {
  orgName: BRAND.defaultAssociationName, currency: 'PHP', shareValue: 10000, minContribution: 5000, maxContribution: 5_000_000,
  cycleMonths: 12, loanInterestRatePct: 2, loanInterestMethod: 'flat', socialFundAmount: 5000, loanMaxMultiplier: 3, loanTermMonths: 12, loanGraceDays: 15, penaltyRatePct: 1,
  dividendPayoutPct: 70, emergencyLoanMax: 3_000_000, dualControlThreshold: 500_000, digitalMethods: ['GCash', 'Maya', 'Bank Transfer'], requireDigitalReference: true,
};
export const toStoredPolicy = patch => Object.fromEntries(Object.entries(patch).filter(([k]) => POLICY_MAP[k]).map(([k, v]) => [POLICY_MAP[k], v]));
const fromStored = v => { const out = { ...DEFAULT_POLICY }; for (const [ui, st] of Object.entries(POLICY_MAP)) if (v && v[st] !== undefined) out[ui] = v[st]; return out; };

/** The policy in force today. Staff read the version table; members get the public subset. */
export async function getPolicy() {
  const role = session()?.role;
  if (role && role !== 'member') {
    const now = today();
    const cur = (await all('policies')).filter(p => p.status === 'approved' && p.effectiveFrom <= now).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom) || b.version - a.version)[0];
    if (cur) return fromStored(cur.values);
  }
  return fromStored(await rpc('rpc_public_policy'));
}
export const listPolicyVersions = async () => (await all('policies')).sort((a, b) => b.version - a.version);
export async function proposePolicy(patch, effectiveFrom, note) {
  const id = await rpc('rpc_propose_policy', { p_values: toStoredPolicy(patch), p_effective: effectiveFrom, p_note: note || null }); invalidate(); return id;
}
export async function decidePolicy(id, approve, note) { await rpc('rpc_decide_policy', { p_id: id, p_approve: approve, p_note: note || null }); invalidate(); }

/* ---------------- Cycles ---------------- */
export function addMonths(isoDate, n) {
  const d = new Date(isoDate + 'T00:00:00'); const day = d.getDate();
  d.setMonth(d.getMonth() + n); if (d.getDate() < day) d.setDate(0);
  return d.toLocaleDateString('en-CA');
}
export const listCycles = async () => (await all('cycles')).sort((a, b) => b.startDate.localeCompare(a.startDate));
export const activeCycle = async () => (await all('cycles')).find(c => c.status === 'active') || null;
export async function createCycle({ name, startDate, months }) { const id = await rpc('rpc_start_cycle', { p_name: name, p_start: startDate, p_months: months }); invalidate(); return id; }
export async function updateCycle(cycleId, { name, startDate, months }) { await rpc('rpc_update_cycle', { p_id: cycleId, p_name: name, p_start: startDate, p_months: months }); invalidate(); }
export async function closeCycle(cycleId) {
  const r = await rpc('rpc_close_cycle', { p_cycle: cycleId }); invalidate(); resetLedgerCache();
  return { netIncome: Number(r.net_income), pool: Number(r.pool), recipients: r.recipients };
}
export async function isSetupComplete() { return Boolean(await rpc('rpc_is_setup')); }

/* ---------------- Members ---------------- */
export async function listMembers({ status = null } = {}) {
  const rows = status ? await byIndex('members', 'status', status) : await all('members');
  return rows.sort((a, b) => a.memberNo.localeCompare(b.memberNo, undefined, { numeric: true }));
}
export const nextMemberNo = () => rpc('rpc_next_member_no');
export async function createMember(input) {
  const id = await rpc('rpc_create_member', { p_member_no: input.memberNo, p_name: input.name, p_contact: input.contact || null, p_address: input.address || null, p_joined: input.joinedAt || null });
  invalidate(); return id;
}
export async function updateMember(id, patch) {
  const m = await get('members', id); if (!m) throw new Error('Member not found.');
  if (patch.name !== undefined || patch.contact !== undefined || patch.address !== undefined)
    await rpc('rpc_update_member', { p_id: id, p_name: patch.name ?? m.name, p_contact: patch.contact ?? m.contact, p_address: patch.address ?? m.address });
  if (patch.status && patch.status !== m.status) await rpc('rpc_set_member_status', { p_id: id, p_status: patch.status });
  invalidate();
}

/* ---------------- Savings ---------------- */
const keyOf = input => input.key || uid();
const channelOf = i => (i.method === 'cash' ? null : i.channel || null);
export async function recordContribution(input) {
  const id = await rpc('rpc_record_contribution', { p_member: input.memberId, p_amount: Math.round(Number(input.amount)), p_method: input.method, p_channel: channelOf(input),
    p_reference: input.ref || null, p_date: input.date || today(), p_note: input.note || null, p_key: keyOf(input) });
  invalidate(); resetLedgerCache(); return id;
}
export async function recordWithdrawal(input) {
  const id = await rpc('rpc_record_withdrawal', { p_member: input.memberId, p_amount: Math.round(Number(input.amount)), p_method: input.method, p_channel: channelOf(input),
    p_reference: input.ref || null, p_date: input.date || today(), p_note: input.note || null, p_key: keyOf(input) });
  invalidate(); resetLedgerCache(); return id;
}
export async function reverseSavings(id, reason) { await rpc('rpc_reverse_savings', { p_id: id, p_reason: reason }); invalidate(); resetLedgerCache(); }
export async function recordExpense({ amount, method, memo, date, key }) {
  const id = await rpc('rpc_record_expense', { p_amount: Math.round(Number(amount)), p_method: method, p_memo: memo, p_date: date || today(), p_key: key || uid() });
  invalidate(); resetLedgerCache(); return id;
}
export async function listSavings({ cycleId = null, memberId = null } = {}) {
  let rows = (await all('savings')).filter(r => !r.reversedAt);
  if (cycleId) rows = rows.filter(r => r.cycleId === cycleId);
  if (memberId) rows = rows.filter(r => r.memberId === memberId);
  return rows.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
}
export async function memberSavingsBalance(memberId) {
  return (await all('savings')).filter(r => r.memberId === memberId && !r.reversedAt).reduce((s, r) => s + (r.type === 'withdrawal' ? -r.amount : r.amount), 0);
}

/* ---------------- Expenses ---------------- */
export const listExpenses = async () => (await all('expenses')).sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
export async function decideExpense(id, approve, note) { await rpc('rpc_decide_expense', { p_id: id, p_approve: approve, p_note: note || null }); invalidate(); resetLedgerCache(); }
export async function reverseExpense(id, reason) { await rpc('rpc_reverse_expense', { p_id: id, p_reason: reason }); invalidate(); resetLedgerCache(); }

/* ---------------- Loans ---------------- */
/** Preview only (the database builds the real schedule at release, with the same rules). */
export function buildSchedule(principal, termMonths, monthlyRatePct, startDate, graceDays = 0, method = 'flat') {
  // flat:      interest = principal x monthly rate x term, spread evenly (last instalment absorbs rounding).
  // declining: monthly rate x the balance still owed that month.
  const rows = []; const base = Math.floor(principal / termMonths); let outstanding = principal, allocated = 0, intAllocated = 0;
  const totalInterest = Math.round(principal * monthlyRatePct / 100 * termMonths); const baseInt = Math.floor(totalInterest / termMonths);
  for (let n = 1; n <= termMonths; n++) {
    const interest = method === 'declining' ? Math.round(outstanding * monthlyRatePct / 100) : n === termMonths ? totalInterest - intAllocated : baseInt; intAllocated += interest;
    const part = n === termMonths ? principal - allocated : base; allocated += part;
    const due = addMonths(startDate, n); const g = new Date(due + 'T00:00:00'); g.setDate(g.getDate() + graceDays);
    rows.push({ n, dueDate: due, graceUntil: g.toLocaleDateString('en-CA'), principal: part, interest, total: part + interest, balanceAfter: outstanding - part, paidPrincipal: 0, paidInterest: 0, paidPenalty: 0 });
    outstanding -= part;
  }
  return rows;
}
export async function listLoans({ memberId = null, status = null } = {}) {
  let rows = await all('loans');
  if (memberId) rows = rows.filter(r => r.memberId === memberId);
  if (status) rows = rows.filter(r => r.status === status);
  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
/** Staff pass memberId; a member's own request ignores it (the database uses their linked record). */
export async function createLoan(input) {
  const id = await rpc('rpc_request_loan', { p_member: input.memberId || null, p_principal: Math.round(Number(input.principal)), p_term: input.termMonths || null, p_purpose: input.purpose || null, p_key: keyOf(input), ...(input.emergency ? { p_emergency: true } : {}) });
  invalidate(); return id;
}
/** Officer sends a payment reminder to one member now. Resolves { queued, devices, reason }. */
export const sendReminder = loanId => rpc('rpc_send_reminder', { p_loan: loanId });

/** Emergency loan: once per member per cycle, up to the policy's limit, even above the usual x-savings limit. */
export function emergencyInfo(memberLoans, cycle, policy) {
  const max = policy.emergencyLoanMax || 0;
  const used = !!cycle && memberLoans.some(l => l.emergency && l.status !== 'rejected' && l.cycleId === cycle.id);
  return { max, used, available: !!cycle && max > 0 && !used };
}
export const OFFICES = { chairman: 'Chairman', recorder: 'Record-keeper', treasurer: 'Treasurer' };
export async function setOffice(userId, office) { await rpc('rpc_set_office', { p_user: userId, p_office: office || null }); invalidate(); }
export async function approveLoan(id) { await rpc('rpc_decide_loan', { p_id: id, p_approve: true, p_reason: null }); invalidate(); }
export async function rejectLoan(id, reason) { await rpc('rpc_decide_loan', { p_id: id, p_approve: false, p_reason: reason }); invalidate(); }
export async function disburseLoan(id, { method = 'cash' } = {}) { await rpc('rpc_release_loan', { p_id: id, p_method: method }); invalidate(); resetLedgerCache(); }
export async function reverseRepayment(id, reason) { await rpc('rpc_reverse_repayment', { p_id: id, p_reason: reason }); invalidate(); resetLedgerCache(); }
export async function recordRepayment({ loanId, amount, method = 'cash', date, ref, key }) {
  const id = await rpc('rpc_record_repayment', { p_loan: loanId, p_amount: Math.round(Number(amount)), p_method: method, p_reference: ref || null, p_date: date || today(), p_key: key || uid() });
  invalidate(); resetLedgerCache(); return id;
}
/** Early payoff of the whole loan: interest only for the months used (rounded up, minimum 1). Server-computed. */
export async function payoffQuote(loanId, date) {
  const q = await rpc('rpc_loan_payoff_quote', { p_loan: loanId, p_date: date || null });
  return { monthsUsed: q.months_used, term: q.term, principal: Number(q.principal), interest: Number(q.interest), penalty: Number(q.penalty), waived: Number(q.waived), total: Number(q.total) };
}
export async function payoffLoan({ loanId, method = 'cash', date, ref, key }) {
  const id = await rpc('rpc_payoff_loan', { p_loan: loanId, p_method: method, p_reference: ref || null, p_date: date || today(), p_key: key || uid() });
  invalidate(); resetLedgerCache(); return id;
}
/** What is owed on a loan today, including penalties on late instalments (server-computed). */
export async function loanDue(loanId) {
  const rows = await rpc('rpc_loan_schedule', { p_loan: loanId });
  const out = rows.map(r => ({ n: r.n, dueDate: r.due_date, penalty: Number(r.penalty), interest: Number(r.interest), principal: Number(r.principal) }));
  return { rows: out, total: out.reduce((s, r) => s + r.penalty + r.interest + r.principal, 0), penalty: out.reduce((s, r) => s + r.penalty, 0) };
}
/* ---- Loan extension (restructuring) ---- */
export async function previewLoanChange(loanId, term, firstDue) {
  const r = await rpc('rpc_preview_loan_change', { p_loan: loanId, p_term: term, p_first_due: firstDue || null });
  return { remaining: Number(r.remaining_principal), carried: Number(r.carried_interest), penalties: Number(r.penalties), firstDue: r.first_due, term: r.term, newInterest: Number(r.new_interest), oldInterestLeft: Number(r.old_interest_left),
    rows: r.rows.map(x => ({ n: x.n, dueDate: x.due_date, principal: Number(x.principal), interest: Number(x.interest), total: Number(x.principal) + Number(x.interest) })) };
}
export async function requestLoanChange(loanId, term, reason) { const id = await rpc('rpc_request_loan_change', { p_loan: loanId, p_new_term: term, p_reason: reason }); invalidate(); return id; }
export async function cancelLoanChange(id) { await rpc('rpc_cancel_loan_change', { p_id: id }); invalidate(); }
export async function decideLoanChange(id, approve, { firstDue, waive, note } = {}) {
  await rpc('rpc_decide_loan_change', { p_id: id, p_approve: approve, p_first_due: firstDue || null, p_waive_penalties: !!waive, p_note: note || null }); invalidate(); resetLedgerCache();
}
export function loanOutstanding(loan) {
  if (loan.status !== 'active') return 0;
  return loan.schedule.reduce((s, r) => s + Math.max(0, r.principal - r.paidPrincipal) + Math.max(0, r.interest - r.paidInterest), 0);
}

/* ---------------- Statements ---------------- */
export async function memberStatement(memberId) {
  const member = await get('members', memberId); if (!member) throw new Error('Member not found.');
  const savings = (await byIndex('savings', 'memberId', memberId)).filter(t => !t.reversedAt);
  const loans = await byIndex('loans', 'memberId', memberId);
  const tx = savings.sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt));
  let running = 0; const ledger = tx.map(t => { running += t.type === 'withdrawal' ? -t.amount : t.amount; return { ...t, balance: running }; });
  return { member, ledger, balance: running,
    totalContributed: tx.filter(t => t.type === 'contribution').reduce((s, t) => s + t.amount, 0),
    totalWithdrawn: tx.filter(t => t.type === 'withdrawal').reduce((s, t) => s + t.amount, 0), loans,
    outstanding: loans.filter(l => l.status === 'active').reduce((s, l) => s + loanOutstanding(l), 0) };
}

/* ---------------- Dividends ---------------- */
/* ---------------- Social Fund ---------------- */
export async function listSocialContributions({ cycleId = null, memberId = null } = {}) {
  let rows = (await all('socialContributions')).filter(r => !r.reversedAt);
  if (cycleId) rows = rows.filter(r => r.cycleId === cycleId);
  if (memberId) rows = rows.filter(r => r.memberId === memberId);
  return rows.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
}
export const listSocialRequests = async () => (await all('socialRequests')).sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
export const listSocialShares = async () => all('socialShares');
const refreshSocial = () => { invalidate(); resetLedgerCache(); };
export async function recordSocialContribution(input) {
  const id = await rpc('rpc_record_social_contribution', { p_member: input.memberId, p_amount: Math.round(Number(input.amount)), p_method: input.method, p_channel: channelOf(input),
    p_reference: input.ref || null, p_date: input.date || today(), p_note: input.note || null, p_key: keyOf(input) });
  refreshSocial(); return id;
}
export async function reverseSocialContribution(id, reason) { await rpc('rpc_reverse_social_contribution', { p_id: id, p_reason: reason }); refreshSocial(); }
export async function createSocialRequest({ kind, purpose, beneficiary, amount, key }) {
  const id = await rpc('rpc_create_social_request', { p_kind: kind, p_purpose: purpose, p_beneficiary: beneficiary || null, p_amount: Math.round(Number(amount)), p_key: key || uid() });
  refreshSocial(); return id;
}
export async function recordSocialVote(id, { yes, no, note }) { const r = await rpc('rpc_record_social_vote', { p_id: id, p_yes: yes, p_no: no, p_note: note }); refreshSocial(); return r; }
export async function paySocialRequest(id, { method, reference }) { await rpc('rpc_pay_social_request', { p_id: id, p_method: method, p_reference: reference || null }); refreshSocial(); }
export async function socialShareOut(cycleId, method) { const r = await rpc('rpc_social_shareout', { p_cycle: cycleId, p_method: method }); refreshSocial(); return r; }

/** The signed-in member's own view of the Social Fund (rows are limited to them by the database; totals come from one small RPC). */
export async function mySocialFund() {
  const memberId = session()?.memberId;
  const [sum, mine, shares, cycle] = await Promise.all([rpc('rpc_my_social_summary'), listSocialContributions({ memberId }), all('socialShares'), activeCycle()]);
  const fund = Number(sum.fund) || 0, cycleTotal = Number(sum.cycle_total) || 0;
  const myCycle = cycle ? mine.filter(c => c.cycleId === cycle.id).reduce((s, c) => s + c.amount, 0) : 0;
  return {
    fund, cycleTotal, myCycle, myAll: mine.reduce((s, c) => s + c.amount, 0), contributions: mine,
    spent: (sum.spent || []).map(r => ({ kind: r.kind, purpose: r.purpose, amount: Number(r.amount), paidAt: r.paid_at })),
    shares: shares.filter(s => s.memberId === memberId).sort((a, b) => b.paidAt.localeCompare(a.paidAt)),
    estimate: cycleTotal > 0 ? Math.floor(fund * myCycle / cycleTotal) : null,
  };
}

export async function payDividend(id, { method = 'cash' } = {}) { await rpc('rpc_pay_dividend', { p_id: id, p_method: method }); invalidate(); resetLedgerCache(); }

/* ---------------- Dashboard ---------------- */
export async function dashboardStats() {
  const b = await balances(); const cycle = await activeCycle(); const loans = await all('loans');
  const members = await byIndex('members', 'status', 'active'); const active = loans.filter(l => l.status === 'active');
  const now = Date.now(); const start = cycle ? new Date(cycle.startDate + 'T00:00:00').getTime() : now; const end = cycle ? new Date(cycle.endDate + 'T00:00:00').getTime() : now;
  const t = today();
  return {
    cycle, progress: cycle ? Math.max(0, Math.min(100, Math.round(((now - start) / (end - start)) * 100))) : 0,
    cash: b.get('1000') || 0, digital: b.get('1010') || 0, totalCash: (b.get('1000') || 0) + (b.get('1010') || 0),
    savingsLiability: b.get('2000') || 0, loansOutstanding: active.reduce((s, l) => s + loanOutstanding(l), 0),
    interestIncome: b.get('4000') || 0, penaltyIncome: b.get('4200') || 0, retainedEarnings: b.get('3000') || 0, dividendsPayable: b.get('2100') || 0, socialFund: b.get('2200') || 0,
    activeMemberCount: members.length, activeLoanCount: active.length, pendingLoans: loans.filter(l => l.status === 'pending').length,
    overdueLoans: active.filter(l => l.schedule.some(r => (r.principal - r.paidPrincipal) + (r.interest - r.paidInterest) > 0 && t > r.graceUntil)).length,
    lendable: Math.max(0, (b.get('1000') || 0) + (b.get('1010') || 0) - (b.get('2200') || 0)),
  };
}
