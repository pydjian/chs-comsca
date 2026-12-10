/* First-run setup wizard and sign-in screen. */

import { openHelp, openPrivacy } from '../about.js';
import { esc, toast, icon, moneyField, parsePesos, centsToInput, alertBox, codeField, wireCodeField } from '../ui.js';
import { completeMfaLogin, completeEnrollLogin, mfaEnroll, mfaCancelEnroll, login, logout, bootstrapAdmin } from '../auth.js';
import { toStoredPolicy, DEFAULT_POLICY } from '../domain.js';
import { today } from '../ledger.js';
import { isConfigured, rememberDevice, setRememberDevice } from '../supa.js';

const pwdField = (name, label, extra = '') => `
  <label>${label}
    <span class="pwd"><input name="${name}" type="password" required autocomplete="${name === 'pin' ? 'new-password' : 'current-password'}" ${extra}>
      <button type="button" data-toggle="${name}" aria-label="Show ${label.toLowerCase()}">${icon('eye', 18)}</button></span></label>`;

function bindToggles(root) {
  root.querySelectorAll('[data-toggle]').forEach(b => b.addEventListener('click', () => {
    const input = root.querySelector(`[name="${b.dataset.toggle}"]`);
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    b.innerHTML = icon(show ? 'eyeoff' : 'eye', 18);
    b.setAttribute('aria-label', (show ? 'Hide ' : 'Show ') + b.getAttribute('aria-label').replace(/^(Show|Hide) /, ''));
  }));
}

/* ---------------- Setup wizard ---------------- */

const STEPS = ['Association', 'Financial rules', 'Administrator'];

export function renderSetup(root, onComplete) {
  const state = {
    step: 0,
    orgName: DEFAULT_POLICY.orgName,
    cycleName: `Cycle ${new Date().getFullYear()}`,
    startDate: today(), months: 12,
    shareValue: DEFAULT_POLICY.shareValue,
    minContribution: DEFAULT_POLICY.minContribution,
    maxContribution: DEFAULT_POLICY.maxContribution,
    rate: DEFAULT_POLICY.loanInterestRatePct,
    multiplier: DEFAULT_POLICY.loanMaxMultiplier,
    adminName: '', username: '', pin: '', setupCode: '',
  };

  const stepper = () => `<ol class="steps" aria-label="Setup progress" style="list-style:none;padding:0">${STEPS.map((s, i) => `
    <li class="step ${i === state.step ? 'active' : i < state.step ? 'done' : ''}" ${i === state.step ? 'aria-current="step"' : ''}>
      <span class="bubble">${i < state.step ? icon('check', 14) : i + 1}</span><span class="lbl">${s}</span><span class="bar"></span></li>`).join('')}</ol>`;

  const panes = [
    () => `
      <div class="form-grid">
        <label class="full">Association name<input name="orgName" required value="${esc(state.orgName)}"></label>
        <label>First savings cycle<input name="cycleName" required value="${esc(state.cycleName)}"><span class="hint">Example: “Cycle 2026–27”</span></label>
        <label>Start date<input name="startDate" type="date" required value="${esc(state.startDate)}"></label>
        <label>Duration (months)<input name="months" type="number" min="1" max="60" required value="${state.months}"><span class="hint">You can use any length from 1 to 60 months.</span></label>
      </div>`,
    () => `
      ${alertBox('info', 'These are starting values. An administrator can change them later in <b>Settings → Policy</b>; loans already released keep the terms they were approved with.')}
      <div class="form-grid">
        ${moneyField({ name: 'shareValue', label: 'Share value', value: state.shareValue })}
        ${moneyField({ name: 'minContribution', label: 'Minimum contribution', value: state.minContribution })}
        ${moneyField({ name: 'maxContribution', label: 'Maximum contribution', value: state.maxContribution })}
        <label>Loan interest (% per month)<input name="rate" type="number" step="0.01" min="0" max="20" required value="${state.rate}"></label>
        <label>Borrowing limit (× member savings)<input name="multiplier" type="number" step="0.5" min="0.5" max="100" required value="${state.multiplier}"><span class="hint">A member with ₱10,000 saved can borrow up to ₱10,000 × this number.</span></label>
      </div>`,
    () => `
      <div class="form-grid">
        <label class="full">Setup code<input name="setupCode" required autocomplete="off" autocapitalize="none" spellcheck="false" value="${esc(state.setupCode)}"><span class="hint">The one-time code you stored in Supabase during installation (see README, step 4). It stops anyone else from claiming the administrator account.</span></label>
        <label class="full">Full name<input name="adminName" required autocomplete="name" value="${esc(state.adminName)}" placeholder="e.g. Juana Dela Cruz"></label>
        <label>Username<input name="username" required minlength="3" autocomplete="username" autocapitalize="none" value="${esc(state.username)}" placeholder="e.g. juana"></label>
        <span></span>
        ${pwdField('pin', 'Password', 'minlength="10" aria-describedby="pinHint"')}
        ${pwdField('pin2', 'Confirm password', 'minlength="10"')}
      </div>
      <p class="hint" id="pinHint">At least 10 characters. Use a passphrase of several words and keep it somewhere safe.</p>
      <div class="card tint"><h4 style="margin-bottom:.4rem">You are about to create</h4>
        <p class="hint" style="font-size:.86rem;color:var(--ink-2)"><b>${esc(state.orgName)}</b> · ${esc(state.cycleName)} (${state.months} months from ${esc(state.startDate)})<br>
        Contributions ${esc(centsToInput(state.minContribution))}–${esc(centsToInput(state.maxContribution))} PHP · ${state.rate}% monthly interest · ${state.multiplier}× borrowing limit</p></div>`,
  ];

  function paint() {
    root.innerHTML = `
      <main class="auth-wrap"><form class="card auth-card wide" id="setupForm" novalidate>
        <div class="auth-brand"><img class="seal" src="icons/logo-128.png" alt="" width="72" height="72"><h1>Set up CoMSCA</h1><small>Cabalinadan High School · Community Managed Savings &amp; Credit Association</small></div>
        ${stepper()}
        <div class="form-section" style="gap:1rem">${panes[state.step]()}</div>
        <p class="err" id="setupErr" role="alert"></p>
        <div class="row" style="justify-content:space-between">
          <button class="btn" type="button" id="back" ${state.step === 0 ? 'style="visibility:hidden"' : ''}>${icon('left', 16)}Back</button>
          <button class="btn primary lg" type="submit">${state.step === STEPS.length - 1 ? 'Create association' : 'Continue'}${state.step < STEPS.length - 1 ? icon('right', 16) : ''}</button>
        </div>
        <p class="auth-foot">${icon('database', 14)}Records are stored securely online, with every change logged.</p>
      </form></main>`;
    bindToggles(root);
    const form = root.querySelector('#setupForm');
    const err = root.querySelector('#setupErr');
    root.querySelector('#back').addEventListener('click', () => { collect(form); state.step--; paint(); });
    form.addEventListener('submit', async e => {
      e.preventDefault(); err.textContent = '';
      collect(form);
      const problem = validate();
      if (problem) { err.textContent = problem; return; }
      if (state.step < STEPS.length - 1) { state.step++; paint(); return; }
      await finish(form, err);
    });
    form.querySelector('input:not([type=hidden])')?.focus();
  }

  function collect(form) {
    const d = new FormData(form);
    const text = k => d.has(k) ? String(d.get(k)).trim() : undefined;
    if (state.step === 0) {
      state.orgName = text('orgName'); state.cycleName = text('cycleName');
      state.startDate = text('startDate'); state.months = Number(d.get('months'));
    } else if (state.step === 1) {
      state.shareValue = parsePesos(d.get('shareValue')); state.minContribution = parsePesos(d.get('minContribution'));
      state.maxContribution = parsePesos(d.get('maxContribution'));
      state.rate = Number(d.get('rate')); state.multiplier = Number(d.get('multiplier'));
    } else {
      state.adminName = text('adminName'); state.username = text('username'); state.setupCode = text('setupCode');
      state.pin = String(d.get('pin') || ''); state.pin2 = String(d.get('pin2') || '');
    }
  }

  function validate() {
    if (state.step === 0) {
      if (!state.orgName) return 'Enter the association name.';
      if (!state.cycleName) return 'Give the first cycle a name.';
      if (!state.startDate) return 'Choose a start date.';
      if (!(state.months >= 1 && state.months <= 60)) return 'Cycle duration must be between 1 and 60 months.';
    } else if (state.step === 1) {
      if ([state.shareValue, state.minContribution, state.maxContribution].some(v => v == null || v <= 0)) return 'Enter valid peso amounts, e.g. 50.00.';
      if (state.minContribution > state.maxContribution) return 'The minimum contribution cannot be higher than the maximum.';
      if (!(state.rate >= 0 && state.rate <= 20)) return 'Interest must be between 0% and 20% per month.';
      if (!(state.multiplier >= 0.5 && state.multiplier <= 10)) return 'Borrowing limit must be between 0.5× and 10×.';
    } else {
      if (!state.setupCode) return 'Enter the setup code.';
      if (!state.adminName) return 'Enter the administrator’s full name.';
      if (!state.username || state.username.length < 3) return 'Username must be at least 3 characters.';
      if (state.pin.length < 10) return 'Password must be at least 10 characters.';
      if (state.pin !== state.pin2) return 'The two passwords do not match.';
    }
    return '';
  }

  async function finish(form, err) {
    const submit = form.querySelector('button[type=submit]');
    submit.disabled = true; submit.innerHTML = '<span class="spinner"></span>Creating…';
    try {
      const admin = await bootstrapAdmin({
        setupCode: state.setupCode, username: state.username, name: state.adminName, password: state.pin,
        cycleName: state.cycleName, startDate: state.startDate, months: state.months,
        policy: toStoredPolicy({ orgName: state.orgName, shareValue: state.shareValue, minContribution: state.minContribution, maxContribution: state.maxContribution,
          loanInterestRatePct: state.rate, loanMaxMultiplier: state.multiplier }),
      });
      location.hash = '#/dashboard';
      toast(`Association created. Welcome, ${admin.name}.`, 'success');
      onComplete();
    } catch (e) {
      err.textContent = e.message;
      submit.disabled = false; submit.textContent = 'Create association';
    }
  }

  paint();
}

/* ---------------- Sign in ---------------- */

export function renderLogin(root, onSuccess) {
  let notice = ''; try { notice = sessionStorage.getItem('comsca.notice') || ''; sessionStorage.removeItem('comsca.notice'); } catch { /* ignore */ }
  root.innerHTML = `
    <main class="auth-wrap"><form class="card auth-card" id="loginForm" novalidate>
      <div class="auth-brand"><img class="seal" src="icons/logo-128.png" alt="" width="72" height="72"><h1>CoMSCA</h1><small>Cabalinadan High School</small></div>
      ${notice ? `<div class="alert info" role="status">${esc(notice)}</div>` : ''}
      <label>Username<input name="username" autocomplete="username" required autocapitalize="none" spellcheck="false" autofocus></label>
      ${pwdField('pin', 'Password')}
      <label class="check" style="margin-top:.2rem"><input type="checkbox" name="remember" ${rememberDevice() ? 'checked' : ''}> <span>Keep me signed in on this device<small class="hint" style="display:block">The two-step code is then only asked when you sign in here. Untick this on a shared computer.</small></span></label>
      <p class="err" id="loginErr" role="alert"></p>
      <button class="btn primary lg block" type="submit">Sign in</button>
      <p class="hint" style="text-align:center">Forgot your password? Ask the treasurer or an administrator to reset it.<br>Repeated wrong attempts are slowed down automatically.</p>
      <p class="auth-foot" id="loginConn"></p>
      <p class="auth-links"><button type="button" class="linkbtn" id="authHelp">Help</button><span aria-hidden="true"> · </span><button type="button" class="linkbtn" id="authPrivacy">Privacy notice</button></p>
    </form></main>`;
  const form = root.querySelector('#loginForm');
  form.querySelector('#authHelp').addEventListener('click', () => openHelp());
  form.querySelector('#authPrivacy').addEventListener('click', () => openPrivacy());
  const err = form.querySelector('#loginErr');
  bindToggles(root);
  // login uses autocomplete current-password for the toggle field
  root.querySelector('[name=pin]').setAttribute('autocomplete', 'current-password');
  const paint = () => { const el = root.querySelector('#loginConn'); if (el) el.innerHTML = navigator.onLine ? `${icon('database', 14)}Secure online records` : `${icon('wifioff', 14)}You are offline — connect to the internet to sign in`; };
  paint();
  if (!isConfigured()) err.textContent = 'This site is not connected to a database yet. Fill in js/config.js (see README).';

  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (form.dataset.step === 'code') return;      // the code step has its own handler
    err.textContent = '';
    const data = new FormData(form);
    if (!String(data.get('username')).trim() || !data.get('pin')) { err.textContent = 'Enter your username and password.'; return; }
    const submit = form.querySelector('button[type=submit]');
    submit.disabled = true; submit.innerHTML = '<span class="spinner"></span>Signing in…';
    try {
      setRememberDevice(!!data.get('remember'));
      let user = await login(data.get('username'), data.get('pin'));
      if (user.mfaRequired) user = await askCode(form, user.factorId);
      else if (user.enrollRequired) user = await askEnroll(form);
      toast(`Welcome, ${user.name}.`, 'success');
      location.hash = user.role === 'member' ? '#/me' : '#/dashboard';
      onSuccess();
    } catch (ex) {
      err.textContent = ex.message;
      form.querySelector('[name=pin]').value = '';
      form.querySelector('[name=pin]').focus();
      submit.disabled = false; submit.textContent = 'Sign in';
    }
  });
}


/** Sign-in step 2: swap the form for a code box. Resolves with the profile; rejects only if the person gives up (reload). */
function askCode(form, factorId) {
  return new Promise((resolve) => {
    form.dataset.step = 'code';
    form.innerHTML = `
      <div class="auth-brand"><img class="seal" src="icons/logo-128.png" alt="" width="72" height="72"><h1>Two-step check</h1><small>Enter the 6-digit code from your authenticator app</small></div>
      ${codeField('Authenticator code')}
      <p class="err" id="codeErr" role="alert"></p>
      <button class="btn primary lg block" type="submit">Verify</button>
      <button class="btn block" type="button" id="codeBack">Use a different account</button>`;
    const err = form.querySelector('#codeErr'), input = form.elements.code, sync = wireCodeField(form, () => form.querySelector('button[type=submit]')); input.focus();
    form.querySelector('#codeBack').addEventListener('click', () => location.reload());
    form.onsubmit = async ev => {
      ev.preventDefault(); err.textContent = '';
      const btn = form.querySelector('button[type=submit]'); btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>Checking…';
      try { resolve(await completeMfaLogin(factorId, input.value)); }
      catch (ex) { err.textContent = ex.message; input.value = ''; btn.textContent = 'Verify'; sync(); input.focus(); }
    };
  });
}


/** Sign-in step for an administrator or treasurer who must set up two-step verification before going further. */
async function askEnroll(form) {
  const e = await mfaEnroll();
  return new Promise(resolve => {
    form.dataset.step = 'code';
    form.innerHTML = `
      <div class="auth-brand"><img class="seal" src="icons/logo-128.png" alt="" width="72" height="72"><h1>Set up two-step verification</h1><small>Required for administrators and treasurers, to protect the association's money</small></div>
      <ol class="steps"><li>Install an authenticator app (Google Authenticator, Microsoft Authenticator, Authy) on your phone.</li><li>In the app, add an account by scanning this code.</li></ol>
      <div class="qr"><img src="${esc(e.qr)}" alt="QR code for the authenticator app" width="176" height="176"></div>
      <details><summary>Can’t scan? Enter the key by hand</summary><p><code class="secret">${esc(e.secret)}</code></p></details>
      ${codeField('Then enter the 6-digit code it shows')}
      <p class="err" id="codeErr" role="alert"></p>
      <button class="btn primary lg block" type="submit">Turn on and sign in</button>
      <button class="btn block" type="button" id="codeBack">Not now — sign out</button>`;
    const err = form.querySelector('#codeErr'), input = form.elements.code, sync = wireCodeField(form, () => form.querySelector('button[type=submit]')); input.focus();
    form.querySelector('#codeBack').addEventListener('click', async () => { await mfaCancelEnroll(e.factorId); await logout().catch(() => {}); location.reload(); });
    form.onsubmit = async ev => {
      ev.preventDefault(); err.textContent = '';
      const btn = form.querySelector('button[type=submit]'); btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>Checking…';
      try { resolve(await completeEnrollLogin(e.factorId, input.value)); }
      catch (ex) { err.textContent = ex.message; input.value = ''; btn.textContent = 'Turn on and sign in'; sync(); input.focus(); }
    };
  });
}
