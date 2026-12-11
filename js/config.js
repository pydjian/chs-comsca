// Fill these in from Supabase → Project Settings → API. The anon key is SAFE to publish:
// row-level security and the rpc_* functions are what protect the data. NEVER put the service_role key here.
export const SUPABASE_URL = 'https://szotpwvnrpocokebfwpw.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_XPU-JzoYWfyGEx5A4ECUEQ_D2QbOd0N';
// Usernames are mapped to a private pseudo-email so people can sign in with just a username.
export const USERNAME_DOMAIN = 'comsca.app';

// ── Branding ────────────────────────────────────────────────────────────────────────────────
// Everything school-specific that the app shows lives here. A new school edits ONLY this block
// (plus the logo files in icons/ — see docs/SETUP-FOR-ANOTHER-SCHOOL.md), then runs
//   node scripts/apply-brand.mjs
// to update the page title, link-preview tags and install name in index.html / manifest.webmanifest.
export const BRAND = {
  orgName: 'Cabalinadan High School',                              // institution name, shown in the sidebar, privacy notice, exports
  appName: 'CoMSCA',                                               // short name of the system
  assocName: 'Community-Managed Savings and Credit Association',   // long name, shown on the sign-in and setup screens
  defaultAssociationName: 'Cabalinadan High School CoMSCA',        // pre-filled in the setup wizard (editable there)
  siteUrl: 'https://pydjian.github.io/chs-comsca/',                // where this copy is hosted (used for link previews)
};
