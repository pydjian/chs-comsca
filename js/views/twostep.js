/* "Two-step verification" dialog: turn the authenticator-app code check on or off for your own account. */
import { icon, modal, toast, esc, confirmDialog, codeField, wireCodeField } from '../ui.js';
import { mfaStatus, mfaEnroll, mfaConfirmEnroll, mfaCancelEnroll, mfaDisable } from '../auth.js';

export async function openTwoStep() {
  const st = await mfaStatus();
  if (!st.available) { toast('Two-step verification is not available on this server.', 'error'); return false; }
  return st.enabled ? manage(st) : enroll();
}

async function manage(st) {
  const off = await modal({
    title: 'Two-step verification', subtitle: 'On. Signing in needs a code from your authenticator app.', size: 'sm',
    body: `<div class="alert ok" role="note">${icon('circlecheck', 18)}<div>Your account is protected: a password alone cannot open it.</div></div>
      <p class="hint">Lost your phone? Ask an administrator to reset your two-step verification, then set it up again.</p>`,
    actions: [{ label: 'Close', value: false }, { label: 'Turn off', kind: 'danger', value: true }],
  });
  if (!off) return false;
  if (!await confirmDialog('Anyone with your password will be able to sign in as you.', { title: 'Turn off two-step verification?', danger: true, confirmLabel: 'Turn off' })) return false;
  try { await mfaDisable(st.factorId); toast('Two-step verification is off.', 'info'); return true; } catch (e) { toast(e.message, 'error'); return false; }
}

async function enroll() {
  let e;
  try { e = await mfaEnroll(); } catch (err) { toast(err.message, 'error'); return false; }
  const ok = await modal({
    title: 'Turn on two-step verification', size: 'sm', subtitle: 'Works with Google Authenticator, Microsoft Authenticator, Authy and similar apps.',
    body: `<ol class="steps">
        <li>Open your authenticator app and add an account by scanning this code.</li></ol>
      <div class="qr"><img src="${esc(e.qr)}" alt="QR code for the authenticator app" width="176" height="176"></div>
      <details><summary>Can’t scan? Enter the key by hand</summary><p><code class="secret">${esc(e.secret)}</code></p></details>
      ${codeField('Then enter the 6-digit code it shows')}`,
    onOpen: api => { wireCodeField(api.form, () => api.form.closest('.modal')?.querySelector('.btn.primary')); api.form.elements.code.focus(); },
    actions: [{ label: 'Cancel', value: false }, { label: 'Turn on', kind: 'primary', onClick: async api => { await mfaConfirmEnroll(e.factorId, api.form.elements.code.value); } }],
  });
  if (!ok) { await mfaCancelEnroll(e.factorId); return false; }
  toast('Two-step verification is on. You will be asked for a code each time you sign in.', 'success');
  return true;
}
