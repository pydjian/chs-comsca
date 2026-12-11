/* Turns the association's records into the sheets of one Excel workbook. Pure: give it the data sets, get rows back. */
const peso = c => (c == null ? null : { money: Number(c) / 100 });
import { BRAND } from './brand.js';
const day = s => (s ? String(s).slice(0, 10) : '');
const nz = v => (v == null ? '' : v);

export function workbookSheets(d, { exportedAt = new Date(), by = '' } = {}) {
  const members = d.members || [], mm = new Map(members.map(m => [m.id, m])), cyc = new Map((d.cycles || []).map(c => [c.id, c.name]));
  const mNo = id => mm.get(id)?.memberNo ?? '', mName = id => mm.get(id)?.name ?? '';
  const live = r => !r.reversedAt;
  const savings = d.savings || [], loans = d.loans || [], reps = d.repayments || [], sc = d.socialContributions || [];

  // Per-member summary: savings balance and loan position at a glance
  const bal = new Map(), soc = new Map(), out = new Map();
  for (const t of savings.filter(live)) bal.set(t.memberId, (bal.get(t.memberId) || 0) + (t.type === 'withdrawal' ? -t.amount : t.amount));
  for (const t of sc.filter(live)) soc.set(t.memberId, (soc.get(t.memberId) || 0) + t.amount);
  for (const l of loans.filter(l => ['active', 'disbursed', 'open'].includes(l.status))) out.set(l.memberId, (out.get(l.memberId) || 0) + Math.max(0, l.principal - l.paidPrincipal));

  const sheets = [];
  sheets.push({ name: 'About', widths: [28, 70], rows: [
    ['CoMSCA records export', ''],
    [BRAND.orgName, ''],
    ['Exported', exportedAt.toISOString().replace('T', ' ').slice(0, 19) + ' UTC'], ['Exported by', by],
    ['Amounts', 'Pesos. Savings “withdrawal” rows reduce a balance. Reversed entries are listed and marked.'],
    ['Sheets', 'Members, Member summary, Savings, Loans, Loan schedule, Loan payments, Social Fund, Social Fund requests, Expenses, Dividends, Cycles, Ledger, Audit trail'],
    ['Handle with care', 'This file contains members’ personal and financial records. Store it securely.'],
  ] });
  sheets.push({ name: 'Members', widths: [12, 30, 10, 12, 20, 36], rows: [['Member No', 'Name', 'Status', 'Joined', 'Contact', 'Address'], ...members.map(m => [m.memberNo, m.name, m.status, day(m.joinedAt), m.contact, m.address])] });
  sheets.push({ name: 'Member summary', widths: [12, 30, 10, 16, 18, 18], rows: [['Member No', 'Name', 'Status', 'Savings balance', 'Social Fund paid', 'Loan principal outstanding'],
    ...members.map(m => [m.memberNo, m.name, m.status, peso(bal.get(m.id) || 0), peso(soc.get(m.id) || 0), peso(out.get(m.id) || 0)])] });
  sheets.push({ name: 'Savings', widths: [12, 12, 30, 12, 14, 12, 18, 24, 12, 30], rows: [['Date', 'Member No', 'Name', 'Type', 'Amount', 'Method', 'Reference', 'Cycle', 'Reversed', 'Note'],
    ...savings.map(t => [t.date, mNo(t.memberId), mName(t.memberId), t.type, peso(t.amount), t.method, nz(t.ref), cyc.get(t.cycleId) || '', day(t.reversedAt), nz(t.note)])] });
  sheets.push({ name: 'Loans', widths: [12, 30, 12, 14, 8, 10, 14, 14, 14, 14, 12, 12, 12, 30], rows: [['Member No', 'Name', 'Status', 'Principal', 'Months', 'Rate %/mo', 'Paid principal', 'Paid interest', 'Paid penalty', 'Requested', 'Released', 'Closed', 'Emergency', 'Purpose'],
    ...loans.map(l => [mNo(l.memberId), mName(l.memberId), l.status, peso(l.principal), l.termMonths, l.ratePct, peso(l.paidPrincipal), peso(l.paidInterest), peso(l.paidPenalty), day(l.createdAt), day(l.disbursedAt), day(l.closedAt), l.emergency ? 'Yes' : '', l.purpose])] });
  sheets.push({ name: 'Loan schedule', widths: [12, 30, 8, 12, 14, 14, 14, 14, 14, 14], rows: [['Member No', 'Name', 'No.', 'Due date', 'Principal', 'Interest', 'Total', 'Paid principal', 'Paid interest', 'Paid penalty'],
    ...loans.flatMap(l => (l.schedule || []).map(s => [mNo(l.memberId), mName(l.memberId), s.n, s.dueDate, peso(s.principal), peso(s.interest), peso(s.total), peso(s.paidPrincipal), peso(s.paidInterest), peso(s.paidPenalty)]))] });
  const ln = new Map(loans.map(l => [l.id, l]));
  sheets.push({ name: 'Loan payments', widths: [12, 12, 30, 14, 14, 14, 14, 14, 12, 18], rows: [['Date', 'Member No', 'Name', 'Amount', 'Principal', 'Interest', 'Penalty', 'Interest waived', 'Method', 'Reference'],
    ...reps.map(r => [r.date, mNo(r.memberId ?? ln.get(r.loanId)?.memberId), mName(r.memberId ?? ln.get(r.loanId)?.memberId), peso(r.amount), peso(r.principalPaid), peso(r.interestPaid), peso(r.penaltyPaid), peso(r.waivedInterest), r.method, nz(r.ref)])] });
  sheets.push({ name: 'Social Fund', widths: [12, 12, 30, 14, 12, 18, 24, 12, 30], rows: [['Date', 'Member No', 'Name', 'Amount', 'Method', 'Reference', 'Cycle', 'Reversed', 'Note'],
    ...sc.map(t => [t.date, mNo(t.memberId), mName(t.memberId), peso(t.amount), t.method, nz(t.ref), cyc.get(t.cycleId) || '', day(t.reversedAt), nz(t.note)])] });
  sheets.push({ name: 'Social Fund requests', widths: [12, 14, 36, 24, 14, 12, 8, 8, 12], rows: [['Requested', 'Kind', 'Purpose', 'Beneficiary', 'Amount', 'Status', 'Yes', 'No', 'Paid'],
    ...(d.socialRequests || []).map(r => [day(r.requestedAt), r.kind, r.purpose, r.beneficiary, peso(r.amount), r.status, nz(r.votesYes), nz(r.votesNo), day(r.paidAt)])] });
  sheets.push({ name: 'Expenses', widths: [12, 14, 40, 12, 12, 12], rows: [['Date', 'Amount', 'Memo', 'Method', 'Status', 'Reversed'],
    ...(d.expenses || []).map(e => [e.date, peso(e.amount), e.memo, e.method, e.status, day(e.reversedAt)])] });
  sheets.push({ name: 'Dividends', widths: [24, 12, 30, 16, 10, 14, 12], rows: [['Cycle', 'Member No', 'Name', 'Average balance', 'Rate', 'Share', 'Paid'],
    ...(d.dividends || []).map(x => [cyc.get(x.cycleId) || '', mNo(x.memberId), mName(x.memberId), peso(x.averageBalance), x.rate, peso(x.share), day(x.paidAt)])] });
  sheets.push({ name: 'Cycles', widths: [24, 12, 12, 8, 10, 16, 16], rows: [['Cycle', 'Start', 'End', 'Months', 'Status', 'Net income', 'Dividend pool'],
    ...(d.cycles || []).map(c => [c.name, c.startDate, c.endDate, c.months, c.status, peso(c.netIncome), peso(c.dividendPool)])] });
  sheets.push({ name: 'Ledger', widths: [10, 12, 44, 10, 14, 14], rows: [['Entry #', 'Date', 'Memo', 'Account', 'Debit', 'Credit'],
    ...(d.journal || []).flatMap(e => e.lines.map(l => [e.seq, e.date, e.memo, l.code, peso(l.dr), peso(l.cr)]))] });
  sheets.push({ name: 'Audit trail', widths: [8, 20, 22, 28, 70], rows: [['#', 'When', 'Who', 'Action', 'Detail'],
    ...(d.audit || []).map(a => [a.seq, String(a.at || '').replace('T', ' ').slice(0, 19), a.byName || '', a.type, JSON.stringify(a.detail ?? {})])] });
  return sheets;
}
export const WORKBOOK_STORES = ['members', 'cycles', 'journal', 'savings', 'loans', 'repayments', 'expenses', 'dividends', 'socialContributions', 'socialRequests', 'audit'];
