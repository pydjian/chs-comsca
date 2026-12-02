# CoMSCA CHS — UI/UX Audit & Rework (Phase 1 build)

Scope: UI, layout, workflows. Domain / ledger / db / crypto / auth modules were **not modified**.
Verified with Playwright (setup → seeded data → every screen, all four roles, 390px mobile): no console errors.

## 1. Audit findings (original build)

### Critical
| # | Finding | Fix |
|---|---|---|
| 1 | **Members saw everyone's finances.** Nav showed Members/Savings/Loans/Settings to every role, so a member (and the auditor) could open the full member list, all savings and all loans. Violates "members must never access another member's records". | Role-aware routes + guards. Members get a single **My Account** page scoped to their own `memberId`; auditors see only Dashboard/Reports/Audit; treasurers don't see Settings. Forbidden URLs redirect home. |
| 2 | **Restore wiped the setup flag.** `wipeAll()` clears `meta`, backups omit it, so after a restore the app reopened the *Setup wizard*. | Restore re-sets `setup.complete`, validates the file before wiping, runs the integrity check afterwards and rolls back automatically on failure. |
| 3 | **Overpayment silently lost.** `recordRepayment` posts only the applied amount; any excess cash handed over was neither booked nor flagged. | Receipt now shows "₱X was not applied — return it to the member". |
| 4 | **No dividend payout UI.** `payDividend` existed but nothing called it; share-out could be computed and never paid. | Cycles tab → Share-out panel with per-member and bulk pay, cash-availability check. |
| 5 | **Loan release could drive cash negative.** | Release dialog shows cash/digital on hand and blocks insufficient funds. |

### Workflow / pipeline
- Collections were one member at a time through a dropdown (unusable at 500 members). → **Meeting collection sheet** (all members, Enter-to-next-row, fill-all chips, duplicate detection, per-row validation, sequential posting with partial-failure handling, cash-count check) + **Single entry** (searchable member picker, live before/after balance, digital fields only when needed) + **History** (filters, CSV).
- Loans were one flat table with tiny buttons. → **Pipeline tabs** (Needs approval → Ready to release → Active → Closed) with counts and a badge in the nav for what *you* must act on; detail drawer with lifecycle stepper; request form with live borrowing-limit check and repayment preview; dual-control explained, not just a hidden button.
- Cycle close was a typed-word modal with no preview. → **Guided close**: pre-flight checklist (integrity, end date, unfinished loans, backup age), income/pool preview, per-member dividend table, then confirm.
- Settings was one 600-line scroll mixing policy, users, backup and *Factory reset*. → Tabs: Policy · Cycles & share-out · Users · Data & backup; policy save shows a diff; danger zone isolated with typed confirmation.
- Dashboard was KPIs only. → "Needs attention" queue (role-filtered), cash/savings/loans/net, contribution trend, integrity, recent transactions.
- Setup was one long form → 3-step wizard; admin password ≥ 8; signs in automatically.

### Scalability
- Members screen ran one `memberStatement()` query *per row* (N+1). → `queries.js` does one pass; search, filter, sort, pagination (25/page); all lists paginated.

### UX / accessibility / mobile
- Unicode glyph icons → inline SVG icon set (works offline).
- No connectivity indicator (spec §H) → Online/Offline pill; update-available toast.
- Idle lock was silent → 60-second warning with "Stay signed in".
- Modals: no Esc, focus trap or focus restore; Enter submitted blindly; errors were inconsistent → one accessible modal (dialog roles, trap, restore), inline errors, buttons lock while posting.
- Tables overflowed on phones → stacked-card tables, bottom tab bar + More sheet, bottom-sheet dialogs.
- Added skip link, `aria-current`, tab keyboard support, focus-visible, reduced motion, print styles (statements/reports), CSV formula-injection guard, empty/loading/error states everywhere.
- Money inputs: text fields with exact peso→centavo string parsing (no float maths, no scroll-wheel edits).

## 2. Issues found that need domain/architecture work (NOT changed)
1. **Stack deviation.** Spec calls for React/Fastify/SQLite/Argon2id/server sessions; this build is vanilla JS + IndexedDB + PBKDF2 on one device. Role checks and member privacy are therefore enforced **in the browser only** — anyone with devtools can read the database. True enforcement needs the Phase-1 server.
2. **Rounding leak in `closeCycle`.** Dividend liability is posted as the pool, but member shares are individually rounded and can sum to a different amount (seen: ₱10.82 pool vs ₱10.81 allocated). The wizard now warns; the domain should assign the remainder.
3. **Policy is not versioned, effective-dated or approved** (spec §G), and the late-penalty rate is read at payment time, so changing it affects existing loans. Settings now says so.
4. No **reversal/compensating entries**, no **idempotency keys**; the UI guards double-submits and flags duplicates, but the domain doesn't.
5. **Members cannot submit loan applications or digital-payment proofs** (spec §E): `createLoan` requires `loan.prepare`. Portal offers a read-only estimator instead of pretending.
6. Dual control covers loan approval only; the 2-person rule is not applied to cycle close, policy change or restore.
7. Shares per meeting, social fund, savings-cycle share-out methods, announcements, approvals queue are not in Phase 1.

## 3. Files
New: `js/icons.js`, `js/queries.js`, `js/views/{auth,dashboard,portal,members,collections,loans,reports,audit,settings}.js`
Rewritten: `css/app.css`, `js/ui.js`, `js/main.js`, `sw.js` (cache v2, new precache list)
Removed: `js/views/{core,money,admin}.js`
Untouched: `db.js`, `crypto.js`, `auth.js`, `ledger.js`, `domain.js`, `index.html`, manifest.

---

## Dashboard audit (staff) — findings and what changed

| # | Finding | Fix |
|---|---------|-----|
| 1 | "Needs attention" only covered loans and the cycle. Expenses awaiting a second approver, policy proposals, unpaid dividends and Social Fund requests were invisible. | Queue now covers every pipeline, shows only what the signed-in role can act on, is sorted urgent → action → info, and each row deep-links to the right tab. Rows for the user's own pending items say "awaiting another officer" instead of offering an action they cannot take. |
| 2 | The dashboard waited for a full ledger verification (`rpc_verify_integrity`) on every load. | Page paints first; verification loads after, is cached 5 min, has a "Verify again" button, and adds an urgent queue row only if it fails. |
| 3 | Overdue count on the KPI and the queue used different rules (principal-only vs principal + interest). | One definition everywhere (an instalment with anything unpaid past its grace date). |
| 4 | Reversed savings entries were still counted in the monthly chart and in member balances (`queries.js`). | Reversed rows are skipped. |
| 5 | "Net income this cycle" showed lifetime interest/penalty totals underneath. | Sub-text now comes from the same cycle income statement. |
| 6 | "Funds held" tooltip text mixed in Social Fund and lendable figures. | Separate "Lendable funds" (cash + digital − Social Fund, the same rule the database enforces) and "Social Fund" tiles. |
| 7 | Recent transactions labelled expenses, dividends and Social Fund entries as a generic "Entry". | Full label set, plus a "Reversal" badge. |
| 8 | No quick action for expenses; no view of who still has to pay this month. | "Record expense" action; "This week" card with instalments due in 7 days, overdue total, pending approvals and members still to collect from. |
| 9 | Layout: cycle card, integrity card and chart competed in a two-column split with large empty gaps. | Queue full width → six-tile KPI row → chart + recent transactions beside cycle / this week / integrity. On phones the side cards come first. |
| 10 | A missing table (migration not run) would break the whole page. | Optional readers fail soft (the page loads, that item is simply absent). |
