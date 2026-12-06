/* Read-model cache over Supabase. Views keep asking for "stores"; rows come back in the shapes they already use.
   Reads are cached per page-view; every write (and every navigation) calls invalidate(). Nothing is written from here —
   all writes are rpc_* calls in domain.js, which run as one database transaction each. */
import { selectAll } from './supa.js';

export const uid = () => crypto.randomUUID();
const cache = new Map();
const inflight = new Map();
let gen = 0;   // bumped on every invalidate(), so a load that started before a save can never put its older rows back into the cache
export function invalidate() { gen++; cache.clear(); inflight.clear(); }

const n = v => (v == null ? 0 : Number(v));   // bigint columns arrive as numbers; centavo totals stay far below 2^53

const mappers = {
  announcements: r => ({ id: r.id, title: r.title, body: r.body, pinned: r.pinned, expiresOn: r.expires_on, createdAt: r.created_at, archivedAt: r.archived_at }),
  meetings: r => ({ id: r.id, title: r.title, kind: r.kind, heldOn: r.held_on, location: r.location || '', attendeeIds: r.attendee_ids || [], agenda: r.agenda || '', minutes: r.minutes || '', status: r.status, createdAt: r.created_at, updatedAt: r.updated_at, finalizedAt: r.finalized_at }),
  polls: r => ({ id: r.id, question: r.question, description: r.description || '', options: r.options, status: r.status, closesOn: r.closes_on, meetingId: r.meeting_id, createdAt: r.created_at, closedAt: r.closed_at }),
  votes: r => ({ pollId: r.poll_id, optionIdx: r.option_idx, castAt: r.cast_at }),
  members: r => ({ id: r.id, memberNo: r.member_no, name: r.name, contact: r.contact || '', address: r.address || '', joinedAt: r.joined_at, status: r.status, createdAt: r.created_at }),
  users: r => ({ id: r.id, username: r.username, name: r.full_name, role: r.role, memberId: r.member_id, status: r.status, createdAt: r.created_at, office: r.office || null }),
  cycles: r => ({ id: r.id, name: r.name, startDate: r.start_date, endDate: r.end_date, months: r.months, status: r.status, closedAt: r.closed_at, netIncome: r.net_income == null ? null : n(r.net_income), dividendPool: r.dividend_pool == null ? null : n(r.dividend_pool) }),
  savings: r => ({ id: r.id, type: r.kind, memberId: r.member_id, cycleId: r.cycle_id, amount: n(r.amount), method: r.method, channel: r.channel, ref: r.reference, date: r.tx_date, note: r.note || '', journalId: r.journal_id, createdAt: r.created_at, createdBy: r.created_by, reversedAt: r.reversed_at, reversalReason: r.reversal_reason, reversalJournalId: r.reversal_journal_id }),
  expenses: r => ({ id: r.id, amount: n(r.amount), method: r.method, memo: r.memo, date: r.exp_date, cycleId: r.cycle_id, status: r.status, requestedBy: r.requested_by, requestedAt: r.requested_at, decidedBy: r.decided_by, decisionNote: r.decision_note, reversedAt: r.reversed_at, reversalReason: r.reversal_reason }),
  repayments: r => ({ id: r.id, loanId: r.loan_id, memberId: r.member_id, amount: n(r.amount), principalPaid: n(r.principal_paid), interestPaid: n(r.interest_paid), penaltyPaid: n(r.penalty_paid), waivedInterest: n(r.waived_interest), method: r.method, ref: r.reference, date: r.pay_date, journalId: r.journal_id, createdAt: r.created_at, createdBy: r.created_by }),
  dividends: r => ({ id: r.id, cycleId: r.cycle_id, memberId: r.member_id, averageBalance: n(r.avg_balance), rate: Number(r.rate), share: n(r.share), createdAt: r.created_at, paidAt: r.paid_at, paidMethod: r.paid_method }),
  socialContributions: r => ({ id: r.id, memberId: r.member_id, cycleId: r.cycle_id, amount: n(r.amount), method: r.method, channel: r.channel, ref: r.reference, date: r.tx_date, note: r.note || '', journalId: r.journal_id, createdAt: r.created_at, reversedAt: r.reversed_at, reversalReason: r.reversal_reason }),
  socialRequests: r => ({ id: r.id, cycleId: r.cycle_id, kind: r.kind, purpose: r.purpose, beneficiary: r.beneficiary || '', amount: n(r.amount), status: r.status, requestedAt: r.requested_at, membersTotal: r.members_total, votesYes: r.votes_yes, votesNo: r.votes_no, voteNote: r.vote_note || '', decidedAt: r.decided_at, paidAt: r.paid_at, method: r.method, reference: r.reference || '' }),
  socialShares: r => ({ id: r.id, cycleId: r.cycle_id, memberId: r.member_id, contributed: n(r.contributed), share: n(r.share), method: r.method, paidAt: r.paid_at }),
  audit: r => ({ id: r.seq, seq: r.seq, type: r.action, detail: r.detail, at: r.at, by: r.actor_id, byName: r.actor_name, hash: r.hash, prevHash: r.prev_hash }),
  policies: r => ({ id: r.id, version: r.version, effectiveFrom: r.effective_from, status: r.status, values: r.values, note: r.note, proposedBy: r.proposed_by, proposedAt: r.proposed_at, decidedBy: r.decided_by, decidedAt: r.decided_at, decisionNote: r.decision_note }),
};

const loaders = {
  members: async () => (await selectAll('members', 'member_no')).map(mappers.members),
  announcements: async () => (await selectAll('announcements', 'created_at')).map(mappers.announcements),
  meetings: async () => (await selectAll('meetings', 'held_on')).map(mappers.meetings),
  polls: async () => (await selectAll('polls', 'created_at')).map(mappers.polls),
  myVotes: async () => (await selectAll('votes')).map(mappers.votes),
  users: async () => (await selectAll('profiles', 'username')).map(mappers.users),
  cycles: async () => (await selectAll('cycles', 'start_date')).map(mappers.cycles),
  savings: async () => (await selectAll('savings_transactions', 'created_at')).map(mappers.savings),
  repayments: async () => {   // reversed payments are hidden here; the audit trail and ledger keep them
    const [rows, revs] = await Promise.all([selectAll('repayments', 'created_at'), selectAll('repayment_reversals')]);
    const gone = new Set(revs.map(r => r.repayment_id));
    return rows.filter(r => !gone.has(r.id)).map(mappers.repayments);
  },
  expenses: async () => (await selectAll('expenses', 'requested_at')).map(mappers.expenses),
  dividends: async () => (await selectAll('dividends', 'created_at')).map(mappers.dividends),
  socialContributions: async () => (await selectAll('social_contributions', 'created_at')).map(mappers.socialContributions),
  socialRequests: async () => (await selectAll('social_requests', 'requested_at')).map(mappers.socialRequests),
  socialShares: async () => (await selectAll('social_shares', 'paid_at')).map(mappers.socialShares),
  loanSignoffs: async () => (await selectAll('loan_signoffs', 'signed_at')).map(r => ({ loanId: r.loan_id, office: r.office, profileId: r.profile_id, at: r.signed_at })),
  loanChanges: async () => (await selectAll('loan_changes', 'requested_at')).map(r => ({ id: r.id, loanId: r.loan_id, newTerm: r.new_term, reason: r.reason, status: r.status, requestedBy: r.requested_by, byMember: !!r.requested_by_member,
    requestedAt: r.requested_at, decidedAt: r.decided_at, decisionNote: r.decision_note, firstDue: r.first_due, remaining: n(r.remaining_principal), waived: n(r.penalties_waived) })),
  audit: async () => (await selectAll('audit_log', 'seq')).map(mappers.audit),
  policies: async () => (await selectAll('policy_versions', 'version')).map(mappers.policies),
  loans: async () => {
    const [loans, inst, profiles] = await Promise.all([selectAll('loans', 'requested_at'), selectAll('loan_installments', 'due_date'), loaders.users().catch(() => [])]);
    const names = new Map(profiles.map(p => [p.id, p.name]));
    const by = new Map();
    for (const i of inst) {
      const principal = n(i.principal), interest = n(i.interest);
      const row = { n: i.n, dueDate: i.due_date, graceUntil: i.grace_until, principal, interest, total: principal + interest,
        paidPrincipal: n(i.paid_principal), paidInterest: n(i.paid_interest), paidPenalty: n(i.paid_penalty), restructured: !!i.restructured };
      if (row.restructured && !principal && !interest) continue;   // a replaced instalment with nothing paid: kept in the database, hidden here
      (by.get(i.loan_id) || by.set(i.loan_id, []).get(i.loan_id)).push(row);
    }
    return loans.map(l => {
      const schedule = (by.get(l.id) || []).sort((a, b) => a.n - b.n);
      let bal = n(l.principal); for (const s of schedule) { bal -= s.principal; s.balanceAfter = bal; }
      return { id: l.id, memberId: l.member_id, cycleId: l.cycle_id, policyId: l.policy_id, principal: n(l.principal), termMonths: l.term_months,
        ratePct: Number(l.rate_pct), interestMethod: l.interest_method || 'flat', graceDays: l.grace_days, penaltyRatePct: Number(l.penalty_rate_pct), purpose: l.purpose || '', emergency: !!l.is_emergency, status: l.status, schedule,
        paidPrincipal: schedule.reduce((s, r) => s + r.paidPrincipal, 0), paidInterest: schedule.reduce((s, r) => s + r.paidInterest, 0),
        paidPenalty: schedule.reduce((s, r) => s + r.paidPenalty, 0), createdAt: l.requested_at, createdBy: l.requested_by,
        createdByName: names.get(l.requested_by) || '', requestedByMember: l.requested_by_member,
        approvedBy: l.status === 'rejected' ? null : l.decided_by, approvedAt: l.status === 'rejected' ? null : l.decided_at,
        rejectionReason: l.rejection_reason, rejectedAt: l.status === 'rejected' ? l.decided_at : null,
        disbursedAt: l.disbursed_at, disbursementMethod: l.disbursement_method, closedAt: l.closed_at };
    });
  },
  journal: async () => {
    const [entries, lines] = await Promise.all([selectAll('journal_entries', 'seq'), selectAll('journal_lines', 'line_no')]);
    const by = new Map();
    for (const l of lines) (by.get(l.entry_id) || by.set(l.entry_id, []).get(l.entry_id)).push({ code: l.account_code, dr: n(l.debit), cr: n(l.credit), no: l.line_no });
    return entries.map(e => ({ id: e.id, seq: e.seq, date: e.entry_date, memo: e.memo, cycleId: e.cycle_id, refType: e.ref_type, refId: e.ref_id,
      reversesId: e.reverses_id, lines: (by.get(e.id) || []).sort((a, b) => a.no - b.no), hash: e.hash, prevHash: e.prev_hash, createdAt: e.created_at, createdBy: e.created_by }));
  },
};

export async function all(store) {
  if (cache.has(store)) return cache.get(store).slice();
  if (!loaders[store]) throw new Error(`Unknown data set: ${store}`);
  if (!inflight.has(store)) {
    const g = gen;
    const p = loaders[store]().then(
      rows => { if (g === gen) cache.set(store, rows); if (inflight.get(store) === p) inflight.delete(store); return rows; },
      e => { if (inflight.get(store) === p) inflight.delete(store); throw e; });
    inflight.set(store, p);
  }
  return (await inflight.get(store)).slice();
}
export async function get(store, key) { return (await all(store)).find(r => r.id === key || r.k === key) || null; }
export async function byIndex(store, field, value) { return (await all(store)).filter(r => r[field] === value); }
export async function count(store) { return (await all(store)).length; }
