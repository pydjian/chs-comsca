/* Fingerprint (or face / screen-lock) unlock for this device. Optional, per person, per device.

   How it works: the phone's own security chip does the fingerprint check (WebAuthn, "platform" authenticator, user verification
   required). The fingerprint never leaves the phone and the app never sees it. This is a LOCK on the app on this phone: it keeps a
   signed-in app closed to anyone else who picks the phone up. It does not replace the password. "Use password instead" signs out,
   and the password is always the way back in. Turning it off, or signing out of the device from Settings, removes the key. */

const KEY = id => `comsca.bio.${id}`;
const SEEN = id => `comsca.bio.seen.${id}`;
const LOCK_AFTER_MS = 60_000;      // locks again when the app has been in the background this long

const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const rand = n => crypto.getRandomValues(new Uint8Array(n));
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* blocked */ } }, del: k => { try { localStorage.removeItem(k); } catch { /* blocked */ } } };

let supported = null;
/** True when this device can check a fingerprint (or face / screen lock) for the app. Cached after the first answer. */
export async function bioSupported() {
  if (supported !== null) return supported;
  try { supported = Boolean(window.PublicKeyCredential && window.isSecureContext && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()); }
  catch { supported = false; }
  return supported;
}
export const bioSupportedNow = () => supported === true;
export const bioEnabled = userId => Boolean(userId && store.get(KEY(userId)));
export const bioNoticeSeen = userId => store.get(SEEN(userId)) === '1';
export const markBioNoticeSeen = userId => store.set(SEEN(userId), '1');

/** Asks the phone to create a fingerprint-protected key for this person. Resolves true when the person touched the sensor. */
export async function enableBio(user) {
  if (!await bioSupported()) throw new Error('This phone cannot check fingerprints for the app. Make sure a fingerprint is set up in the phone’s settings.');
  const cred = await navigator.credentials.create({ publicKey: {
    challenge: rand(32), rp: { name: 'CoMSCA', id: location.hostname },
    user: { id: new TextEncoder().encode(String(user.id)), name: user.username || user.name, displayName: user.name },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
    timeout: 60_000, attestation: 'none',
  } });
  if (!cred) throw new Error('Fingerprint was not set up.');
  store.set(KEY(user.id), b64(cred.rawId)); markBioNoticeSeen(user.id);
  return true;
}
export const disableBio = userId => store.del(KEY(userId));

/** Shows the phone's fingerprint prompt. Resolves true on success, false when cancelled or not recognised. */
export async function verifyBio(userId) {
  const id = store.get(KEY(userId)); if (!id) return false;
  try {
    const a = await navigator.credentials.get({ publicKey: { challenge: rand(32), rpId: location.hostname, userVerification: 'required', timeout: 60_000, allowCredentials: [{ type: 'public-key', id: unb64(id), transports: ['internal'] }] } });
    return Boolean(a);
  } catch { return false; }
}

/* ---------------- Lock screen ---------------- */
let lockEl = null, hiddenAt = 0;
export const isLocked = () => Boolean(lockEl);

/** Covers the app until the fingerprint matches. `onPassword` runs when the person chooses to sign in with the password instead. */
export function showLock(user, { onPassword, esc = s => String(s), iconSvg = () => '' }) {
  if (lockEl) return;
  lockEl = document.createElement('div');
  lockEl.className = 'bio-lock'; lockEl.setAttribute('role', 'dialog'); lockEl.setAttribute('aria-modal', 'true'); lockEl.setAttribute('aria-label', 'App locked');
  lockEl.innerHTML = `<div class="bio-card"><img class="seal" src="icons/logo-128.png" alt="" width="64" height="64">
    <h2>CoMSCA is locked</h2><p class="hint">${esc(user.name)}</p>
    <button type="button" class="bio-btn" id="bioGo" aria-label="Unlock with fingerprint">${iconSvg('fingerprint', 44)}</button>
    <p class="hint" id="bioMsg" role="status">Touch the fingerprint sensor to unlock.</p>
    <button type="button" class="btn ghost" id="bioPw">Use password instead</button></div>`;
  document.body.appendChild(lockEl); document.body.style.overflow = 'hidden';
  const msg = lockEl.querySelector('#bioMsg');
  const attempt = async () => {
    msg.textContent = 'Waiting for your fingerprint…';
    if (await verifyBio(user.id)) { hideLock(); return; }
    msg.textContent = 'Not recognised. Tap the fingerprint to try again, or use your password.';
  };
  lockEl.querySelector('#bioGo').addEventListener('click', attempt);
  lockEl.querySelector('#bioPw').addEventListener('click', () => { hideLock(); onPassword?.(); });
  setTimeout(attempt, 250);
}
export function hideLock() { lockEl?.remove(); lockEl = null; document.body.style.overflow = ''; }

/** Re-locks when the app comes back after being in the background for a minute or more. */
export function watchBackground(getUser, lock) {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    const u = getUser();
    if (u && hiddenAt && Date.now() - hiddenAt >= LOCK_AFTER_MS && bioEnabled(u.id)) lock(u);
    hiddenAt = 0;
  });
}
