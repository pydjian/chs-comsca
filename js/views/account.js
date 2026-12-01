/* "Change password" dialog — available to every signed-in user (staff and members). */
import { icon, modal, toast } from '../ui.js';
import { changeOwnPassword } from '../auth.js';

const field = (name, label, auto, extra = '') => `
  <label>${label}
    <span class="pwd"><input name="${name}" type="password" required autocomplete="${auto}" ${extra}>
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

export async function openChangePassword() {
  const done = await modal({
    title: 'Change password', subtitle: 'Use at least 10 characters. Don’t reuse a password from another account.', size: 'sm',
    body: `<div class="stack-sm">
      ${field('current', 'Current password', 'current-password', 'autofocus')}
      ${field('next', 'New password', 'new-password', 'minlength="10"')}
      ${field('again', 'Confirm new password', 'new-password', 'minlength="10"')}</div>`,
    onOpen: api => bindToggles(api.root),
    actions: [
      { label: 'Cancel', value: false },
      { label: 'Change password', kind: 'primary', onClick: async api => {
        const f = api.form.elements;
        if (!f.current.value) throw new Error('Enter your current password.');
        if (f.next.value.length < 10) throw new Error('The new password must be at least 10 characters.');
        if (f.next.value !== f.again.value) throw new Error('The two new passwords do not match.');
        await changeOwnPassword(f.current.value, f.next.value);
      } },
    ],
  });
  if (done) toast('Password changed. Use it the next time you sign in.', 'success');
  return done;
}
