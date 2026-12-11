/* About CoMSCA: version, who to contact, the privacy notice and the Help page.
   These open as pop-ups so they work on the sign-in screen too (no account needed). */
import { BRAND } from './brand.js';
import { VERSION, DB_VERSION } from './version.js';
import { esc, modal, icon, printPage } from './ui.js';

export const DEVELOPER = { name: 'Wilfred John C. Ortinero', phone: '+639263930728', phoneShown: '+63 926 393 0728', email: 'pydjian@gmail.com', facebook: 'facebook.com/pydjian' };
export const SCHOOL = BRAND.orgName;

/** The build number is the service worker's cache name (comsca-chs-v67 → 67), so it can never drift from what is installed. */
export async function appBuild() {
  try {
    const names = await caches.keys();
    const n = Math.max(0, ...names.map(k => Number((/^comsca-chs-v(\d+)$/.exec(k) || [])[1]) || 0));
    return n ? String(n) : 'dev';
  } catch { return 'dev'; }
}

const contactBlock = () => `<div class="contact-card">
  <div class="contact-head"><img class="contact-photo" src="img/developer.jpg" width="56" height="56" alt="Photo of ${esc(DEVELOPER.name)}" decoding="async"><div><b>${esc(DEVELOPER.name)}</b><small>Developer</small></div></div>
  <a class="contact-row" href="tel:${esc(DEVELOPER.phone)}">${icon('phone', 18)}<span><small>Call or text</small>${esc(DEVELOPER.phoneShown)}</span></a>
  <a class="contact-row" href="mailto:${esc(DEVELOPER.email)}">${icon('mail', 18)}<span><small>Email</small>${esc(DEVELOPER.email)}</span></a>
  <a class="contact-row" href="https://${esc(DEVELOPER.facebook)}" target="_blank" rel="noopener noreferrer">${icon('messenger', 18)}<span><small>Messenger / Facebook</small>${esc(DEVELOPER.facebook)}</span></a>
</div>`;

export async function openPrivacy() {
  await modal({
    title: 'Privacy notice', size: 'lg', subtitle: `${SCHOOL} · CoMSCA`,
    body: `<div class="stack prose">
      <p>CoMSCA is the savings and credit association system of ${esc(SCHOOL)}. This notice explains, in plain words, what it keeps about you and why. It follows the Philippine Data Privacy Act of 2012 (Republic Act 10173).</p>
      <h4>What we keep</h4>
      <ul>
        <li><b>Member details:</b> name, member number, contact number and address (if given), date joined and status.</li>
        <li><b>Money records:</b> your savings, withdrawals, loans, payments, penalties, dividends and Social Fund contributions, with dates and the officer who recorded them.</li>
        <li><b>Sign-in details:</b> your username, your role, and a protected (encrypted) form of your password. If you turn on two-step verification, the authenticator link. Passwords are never visible to anyone, including administrators.</li>
        <li><b>Activity log:</b> a permanent record of who did what and when (for example “loan approved”), so the association can prove its books are honest.</li>
        <li><b>Phone alerts (optional):</b> if you allow notifications, an address your phone gives us so we can send them. You can turn this off at any time.</li>
      </ul>
      <h4>Why we keep it</h4>
      <p>To run the association: record what each member saves and borrows, prepare statements and reports, check that the books balance, and let officers approve loans fairly. We do not use it for advertising and we do not sell it.</p>
      <h4>Who can see it</h4>
      <ul>
        <li><b>You</b> see your own savings, loans and statements.</li>
        <li><b>Officers</b> (administrators, treasurers) see the records they need to do their work. <b>Auditors</b> can read but not change.</li>
        <li>Information is shown in the Assembly page only in the form the officers choose to share.</li>
        <li>We do not share your information with anyone else, unless the law requires it.</li>
      </ul>
      <h4>Where it is stored</h4>
      <p>Records are stored in an online database (Supabase) with access limited by role, and the app itself is served from GitHub Pages. Nothing is sent to advertising or tracking services, and the app does not use analytics. Your phone keeps a small sign-in token and your display preferences (for example, dark mode) on the device only. A fingerprint or face unlock, if you use it, stays on your phone.</p>
      <h4>How long we keep it</h4>
      <p>Money records and the activity log are kept permanently, because the system is built so that entries cannot be edited or deleted. This protects every member. Mistakes are fixed with a visible correction entry instead.</p>
      <h4>Your rights</h4>
      <p>You may ask to see the information we hold about you, to correct a wrong detail (such as a contact number), to object to or ask us to stop using your information for a purpose other than running the association, and to ask questions or complain. Corrections of personal details are made by an officer. Money entries stay on record, with a correcting entry beside them.</p>
      <h4>Questions or concerns</h4>
      ${contactBlock()}
      <p class="hint">You may also raise a concern with the National Privacy Commission (privacy.gov.ph).</p>
    </div>`,
    actions: [{ label: 'Close', kind: 'primary', value: true }],
  });
}

export async function openStatementGuide() {
  await modal({
    title: 'How to read your statement', size: 'lg', subtitle: `${SCHOOL} · CoMSCA`,
    body: `<div class="stack prose">
      <p>Your statement is a copy of what the association has recorded for you. Everything on it was entered by an officer and can be traced in the audit trail. Nothing is ever edited or erased; a mistake is fixed by a visible correcting entry.</p>
      <h4>The four boxes at the top</h4>
      <ul>
        <li><b>Savings balance:</b> what you have saved and can still withdraw (contributions minus withdrawals).</li>
        <li><b>Total contributed:</b> everything you have ever put in, including this cycle’s deposits.</li>
        <li><b>Loan balance:</b> what you still owe on active loans, including interest not yet paid.</li>
        <li><b>Social Fund paid:</b> your contributions to the shared welfare fund. This is not part of your savings.</li>
      </ul>
      <h4>The Savings table</h4>
      <ul>
        <li><b>Date, Type, Method:</b> when it happened, what it was (contribution, withdrawal, interest…) and how it was paid (cash, or the digital channel and reference number).</li>
        <li><b>Amount:</b> the money moved. Withdrawals show with a minus sign.</li>
        <li><b>Balance:</b> your savings after that line. Read down the column and each line should follow from the one before.</li>
      </ul>
      <h4>The Loans table</h4>
      <ul>
        <li><b>Taken, Term, Rate:</b> when the loan started, how many months, and the monthly interest rate (<i>flat</i> is charged on the original amount; <i>declining</i> on what is still owed).</li>
        <li><b>Principal:</b> the amount you borrowed. <b>Outstanding:</b> what remains to pay. A dash means the loan is not active (paid, pending or declined).</li>
      </ul>
      <h4>Dividends</h4>
      <p>At the end of a cycle the association’s earnings are shared according to how much, and for how long, each member saved. “Declared” is your share; “not yet paid out” is the part you have not received.</p>
      <h4>Is my copy genuine?</h4>
      <p>Each statement has a <b>verification code</b>. An officer can generate the statement again and compare codes: if the figures were changed on a copy, the code will not match. Individual payment receipts have their own code, which you can check under <b>Check a receipt</b>.</p>
      <h4>If something looks wrong</h4>
      <p>Note the date and amount, and show your receipt to the treasurer. Do not wait for the next cut-off. Corrections are quick and are recorded openly.</p>
    </div>`,
    actions: [{ label: 'Print this guide', onClick: () => { printPage(); return false; } }, { label: 'Close', kind: 'primary', value: true }],
  });
}

export async function openHelp() {
  const build = await appBuild();
  await modal({
    title: 'Help', size: 'lg', subtitle: `${SCHOOL} · CoMSCA`,
    onOpen: () => document.getElementById('helpStmt')?.addEventListener('click', () => openStatementGuide()),
    body: `<div class="stack prose">
      <h4>Put CoMSCA on your phone</h4>
      <ul>
        <li><b>Android (Chrome):</b> open the app’s web address, tap <b>⋮</b> (top right) → <b>Install app</b> or <b>Add to Home screen</b>. If you have the CoMSCA app file, open it to install.</li>
        <li><b>iPhone (Safari):</b> tap <b>Share</b> → <b>Add to Home Screen</b>.</li>
        <li><b>Computer:</b> in Chrome or Edge, click the install icon at the right end of the address bar, or use <b>Install app</b> in the side menu.</li>
      </ul>
      <h4>Signing in</h4>
      <ul>
        <li>Use the username and password given to you by the treasurer. Choose <b>Keep me signed in</b> only on your own phone.</li>
        <li><b>Forgot your password?</b> Ask the Council to reset it, then change it after you sign in (<b>Account &amp; password</b>).</li>
        <li><b>Two-step verification</b> adds a 6-digit code from an authenticator app. Lost your phone? An administrator can reset it so you can set it up again.</li>
        <li>For safety the app signs you out after 10 minutes without use.</li>
      </ul>
      <h4>Common questions</h4>
      <ul>
        <li><b>How do I read my statement?</b> <button type="button" class="linkbtn" id="helpStmt" style="padding:0">Open the guide</button></li>
        <li><b>I can’t see my loan or savings.</b> You only see your own records. If something looks missing, show the treasurer your statement and the date of the payment.</li>
        <li><b>I paid but it isn’t listed.</b> Entries appear once an officer records them. Ask for your receipt; each has a code you can check under <b>Check a receipt</b>.</li>
        <li><b>The app says I’m offline.</b> You can open the app without internet, but nothing can be saved until you reconnect.</li>
        <li><b>The screen looks old after an update.</b> Close the app and open it again, or tap <b>Reload</b> when the “new version” message appears.</li>
      </ul>
      <h4>Need a person?</h4>
      <p>For your savings or loans, ask your treasurer. For app problems or privacy questions, contact the developer:</p>
      ${contactBlock()}
      <p class="hint">Version ${esc(VERSION)} · build ${esc(build)} · database ${esc(DB_VERSION)}. Please mention this when you report a problem.</p>
    </div>`,
    actions: [{ label: 'Close', kind: 'primary', value: true }],
  });
}
