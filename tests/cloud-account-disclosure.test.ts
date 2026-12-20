/** Render the account and enrollment disclosures with synthetic data, without Clerk, Convex or a browser. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { ApprovedView, EnrollFacts, FirstMachine, KeptData, NotConfigured, removalPrompt, type ApprovedMachine, type Device } from '../apps/account/src/App';
import { DELETION_FACTS } from '../apps/account/src/Closing';

const text = (html: string) => html.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, '').replace(/&#x27;/g, '’').replace(/&amp;/g, '&');
const kept = text(renderToString(createElement(KeptData, { hint: 'a•••@example.com' })));

test('the disclosure distinguishes encrypted content from visible metadata, optional reports and publishing', () => {
  for (const [what, pattern] of [
    ['account encryption', /encrypt account content before upload.*can’t open those files or read your reports or synced values/],
    ['identity and history', /Clerk manages sign-in.*masked email \(a•••@example\.com\).*180 days/],
    ['machine metadata', /Public keys, fingerprints, linking and removal records, connection times/],
    ['machine encryption', /encrypted names, platforms and Kiln versions.*Private device keys stay on each machine/],
    ['recovery limits', /library key is sealed to linked machines.*public key and a sealed copy.*recovery file stays with you.*Support can’t unlock/],
    ['optional reports', /Optional reports.*selected skills.*file fingerprints.*wanted locations, approved revision IDs, ownership and removals.*encrypted and contain no file contents or local paths.*no access can’t open them.*doesn’t know what your machines allow each other.*no permission/],
    ['publication', /Published skills.*encrypted files you publish.*IDs, sizes.*publisher/],
    ['retained releases', /Withdrawn versions still count toward storage.*waiting versions.*three earlier versions/],
    ['per-setting consent', /Optional settings.*theme and distillation choices separately.*which setting changed.*value is encrypted/],
    ['billing', /Stripe handles card and bank details.*Stripe IDs for customers, subscriptions, prices and payments.*status and dates/],
    ['abuse and metering', /abuse counters and daily usage totals/],
    ['export and deletion', /30 days of read-only access to export.*linked machine.*Export….*readable files private.*Stripe confirms cancellation.*Local files and GitHub stay intact.*backups can outlast deletion/],
  ] as const) assert.match(kept, pattern, what);
  assert.doesNotMatch(kept, /[;:]/);
  assert.doesNotMatch(text(renderToString(createElement(KeptData, { hint: null }))), /masked email \(/);
});

test('remote permissions are directional and do not grant autonomous installs', () => {
  assert.match(kept, /receiver grants one machine time-limited, one-way permission and confirms each refresh or install/);
  assert.match(kept, /verified signed builds on both machines.*exact revision already approved at the destination/);
  assert.match(kept, /Configured preview builds allow only refresh requests.*No unattended installs or arbitrary commands/);
  assert.match(kept, /sees the machines, permissions, action, times and outcome.*details are encrypted for the two machines/);
  assert.doesNotMatch(kept, /once Kiln offers them|doesn’t send any yet|none can change another/i);
});

test('guests can decrypt a separate copy, and restricted delivery passes through the deployment and email provider', () => {
  assert.match(kept, /linked machine can share a separate encrypted copy of one approved skill/);
  assert.match(kept, /Anyone with an unrestricted link can decrypt it without an account.*key stays in the link.*link verifier/);
  assert.match(kept, /Revoking stops new downloads.*Saved copies remain/);
  assert.match(kept, /restricted link.*inbox code.*briefly processes the address and code.*queues them encrypted.*keyed checks/);
  assert.match(kept, /Resend, the email provider, receives the address and code.*delivery logs.*no link, key or skill/);
  assert.doesNotMatch(kept, /Only your (trusted|linked) machines and your recovery key file|never sees the address/i);
});

test('onboarding distinguishes returning to Kiln from a separate code request, older versions and self-managed servers', () => {
  const first = text(renderToString(createElement(FirstMachine)));
  assert.match(first, /invite-only hosted pilot.*Kiln 0\.26\.1 or later.*Connect to Kiln Cloud.*welcome screen.*sidebar.*invited Google account.*browser on this computer/);
  assert.match(first, /Kiln connects when you’re done and shows the account\. Kiln 0\.31 and earlier ask you to choose Add this machine first\. No code needed/);
  assert.match(first, /Use a code instead in Kiln to start a new request.*Kiln 0\.26\.0 and self-managed servers also use codes.*fingerprint.*code from Kiln/);
  assert.match(first, /No GitHub needed.*self-managed server.*Connect to your own server.*verify the addresses.*restart Kiln.*Machines → Add this machine to Kiln Cloud.*Continue in browser/);
  const missing = text(renderToString(createElement(NotConfigured, { missing: ['VITE_CONVEX_URL'] })));
  assert.match(missing, /can’t sign in or add a machine here.*locally or with GitHub for free/);
});

const request = { keyId: 'ABCD-EFGH-JKMN-PQRS', expiresAt: Date.UTC(2026, 11, 12, 10, 10), devices: 2 };

test('approval describes linking separately from consent to report, publish, share or accept requests', () => {
  const facts = (over: { founder: boolean; locked?: boolean }) => text(renderToString(createElement(EnrollFacts, { details: { ...request, ...over } })));
  const founder = facts({ founder: true }), locked = facts({ founder: false, locked: true }), member = facts({ founder: false });
  assert.match(founder, /first linked machine.*creates your library key/);
  assert.match(locked, /library is locked.*recovery key file, or start a new, empty one/);
  assert.match(member, /links by itself when Kiln is open on one of them.*require approval.*approve it there/);
  for (const shown of [founder, locked, member]) {
    assert.match(shown, /read your library, reports and synced settings.*publish or withdraw skills.*create or revoke guest links.*link other machines.*can’t change another machine until you allow that there/);
    assert.match(shown, /public keys and activity times.*choose what to report, publish or sync separately/);
    assert.match(shown, /Remote requests are off by default.*receiving machine must give permission and confirm each request/);
    assert.match(shown, /machine you’re adding shows ABCD-EFGH-JKMN-PQRS/);
  }
});

test('after approving, each machine gets a concrete next step', () => {
  const approved = (over: Partial<ApprovedMachine>) => text(renderToString(createElement(ApprovedView, { approved: { ok: true, role: 'member', keyId: request.keyId, accountHint: 'a•••@example.com', locked: false, ...over }, email: 'ada@example.com' })));
  const member = approved({}), locked = approved({ locked: true }), founder = approved({ role: 'founder' });
  assert.match(member, /links by itself.*approve only a machine that shows ABCD-EFGH\. Kiln 0\.31 and earlier.*Trust….*Confirm….*ABCD-EFGH-JKMN-PQRS/);
  assert.match(locked, /library is locked.*Allow recovery.*ABCD-EFGH-JKMN-PQRS.*recovery key file in Kiln.*permanently discards/);
  assert.doesNotMatch(locked, /Trust…/);
  assert.match(founder, /creates your library key.*Recovery key….*offline.*Publish….*approved skill.*approve the same version before Sync here…/);
  for (const shown of [member, locked, founder]) assert.match(shown, /keep it online.*ada@example\.com.*a•••@example\.com/);
});

test('removal names what survives and warns before the last linked machine is removed', () => {
  const device: Device = { id: 'a', keyId: request.keyId, status: 'trusted', createdAt: 0, revokedAt: null, lastSeenAt: null };
  const waiting: Device = { ...device, id: 'b', status: 'pending' };
  const account = { hint: '', createdAt: 0, encrypted: true, rotationNeeded: false };
  const overview = { account, devices: [device, waiting], offlineAfterMs: 180_000 };
  const last = removalPrompt(device, overview);
  assert.match(last, /ABCD-EFGH-JKMN-PQRS.*last linked machine.*no recovery key.*unrecoverable/s);
  assert.match(last, /report and permissions are removed.*links it created stop working.*Published skills, local files and downloaded copies remain/);
  const withFile = (current: boolean) => removalPrompt(device, { ...overview, account: { ...account, recovery: { recoveryId: 'r', createdAt: 0, current } } });
  assert.match(withFile(true), /locks the library.*recovery key file and account verification/);
  assert.match(withFile(false), /may not cover the newest library key/);
  assert.doesNotMatch(removalPrompt(waiting, overview), /last linked/);
  assert.doesNotMatch(removalPrompt(device, { ...overview, devices: [device, { ...device, id: 'c' }] }), /last linked/);
});

test('deleting promises no more about billing than the code does', () => {
  const facts = DELETION_FACTS.join(' ');
  assert.doesNotMatch(facts, /no further charges/);
  assert.match(facts, /cancelled now, without a final invoice, once Stripe confirms it/);
  assert.match(facts, /Published skills, share links, machine reports, synced settings/);
});
