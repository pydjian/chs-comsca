/* Administrators: remove a member entered by mistake, or merge a duplicate into the real member. The database refuses anything
   that would touch permanent records and explains why in plain words. */
import { esc, modal, toast, alertBox } from './ui.js';
import { rpc } from './supa.js';
import { invalidate } from './db.js';
import { listMembers } from './domain.js';

export async function deleteMember(id, confirmName) { await rpc('rpc_delete_member', { p_id: id, p_confirm: confirmName }); invalidate(); }
export async function mergeMember(dupId, keepId, confirmNo) { const r = await rpc('rpc_merge_member', { p_dup: dupId, p_keep: keepId, p_confirm: confirmNo }); invalidate(); return r || {}; }

const WHAT = { savings_transactions: 'savings entries', social_contributions: 'Social Fund contributions', social_requests: 'Social Fund requests', loans: 'rejected loans' };

/** Returns true when the member record was removed or merged away. */
export async function openMemberCleanup(m) {
  const others = (await listMembers({ status: 'active' })).filter(x => x.id !== m.id);
  let done = false;
  await modal({
    title: 'Fix a member entry', size: 'sm', subtitle: `${esc(m.name)} (${esc(m.memberNo)})`,
    body: `<label>What happened?
        <select name="mode"><option value="remove">This was entered by mistake. Remove it.</option><option value="merge">This is a duplicate of another member. Merge it.</option></select></label>
      <div data-mode="remove">${alertBox('info', 'Only possible when the member has no records at all and their login has never been used. The login is removed with the entry. Otherwise, merge it into the real member or deactivate them.')}</div>
      <div data-mode="merge" hidden>
        <label>Real member to keep<select name="keep">${others.map(o => `<option value="${o.id}">${esc(o.name)} (${esc(o.memberNo)})</option>`).join('')}</select></label>
        ${alertBox('info', 'Moves this entry’s savings, Social Fund contributions and requests onto the member you keep. A login that was never used is removed with the entry. A login that has been used is switched off and the entry stays on file, marked as merged, so past records keep their history. Not possible if it has loan payments, an active loan, a dividend or share-out, or votes. Deactivate it instead.')}</div>
      <label><span data-lbl="remove">Type the member’s full name to confirm</span><span data-lbl="merge" hidden>Type this entry’s member number (${esc(m.memberNo)}) to confirm</span>
        <input name="confirm" autocomplete="off" required></label>
      <p class="hint">This can’t be undone. It is recorded in the audit trail.</p>`,
    onOpen: api => {
      const f = api.form, sync = () => { const mode = f.elements.mode.value; f.querySelectorAll('[data-mode],[data-lbl]').forEach(e => { e.hidden = (e.dataset.mode || e.dataset.lbl) !== mode; }); };
      f.elements.mode.addEventListener('change', sync); sync();
    },
    actions: [{ label: 'Cancel', value: false }, { label: 'Continue', kind: 'danger', onClick: async api => {
      const f = api.form.elements;
      if (f.mode.value === 'remove') { await deleteMember(m.id, f.confirm.value); toast(`${m.name} was removed.`, 'success'); }
      else {
        if (!f.keep.value) throw new Error('There is no other member to merge into.');
        const moved = await mergeMember(m.id, f.keep.value, f.confirm.value);
        const parts = Object.entries(moved).filter(([k, n]) => !k.startsWith('_') && n).map(([k, n]) => `${n} ${WHAT[k] || k}`);
        toast(`Merged. ${parts.length ? 'Moved ' + parts.join(', ') + '.' : 'Nothing needed moving.'}${moved._login === 'retired' ? ' Its login was switched off and the entry kept as merged.' : ''}`, 'success');
      }
      done = true; return true;
    } }],
  });
  return done;
}
