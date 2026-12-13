/**
 * The guest share page (docs/KILN_CLOUD_SHARING.md): opens a Kiln share link in any browser, without an account, Clerk, analytics
 * or anything third-party. A separate entry of the account site (vite.config.ts), served at /share/ under a strict CSP.
 *
 * The URL fragment is cleared before opening the link. The capability, any requested email verification and a short-lived
 * grant go to this deployment only. Decryption happens here. No HTML, image or link in the skill is rendered or fetched.
 */
import { encodeSharedSkill, parseShareFragment, shareLink, type SharedSkill } from '../../../packages/protocol/shares';
import { GuestLink, convexGuestApi, guestCallError } from '../../../packages/cloud/share-guest';
import { zip } from './zip';
import './share.css';

const root = document.getElementById('share')!;
type Child = Node | string | null | undefined | false;
/** Elements with text only: never innerHTML, so nothing from a shared skill can become markup. */
function h(tag: string, props: Record<string, string | boolean | ((event: Event) => void)> = {}, ...children: Child[]) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (typeof value === 'function') element.addEventListener(name, value);
    else if (typeof value === 'boolean') { if (value) element.setAttribute(name, ''); }
    else element.setAttribute(name, value);
  }
  for (const child of children) if (child !== null && child !== undefined && child !== false) element.append(child instanceof Node ? child : document.createTextNode(child));
  return element;
}
function show(...children: Child[]) {
  root.replaceChildren(h('header', { class: 'brand' }, h('span', { class: 'mark', 'aria-hidden': 'true' }), 'Kiln'), ...children.filter(Boolean) as Node[]);
  const heading = root.querySelector('h1');
  if (heading) { heading.setAttribute('tabindex', '-1'); heading.focus(); }
}
const card = (...children: Child[]) => h('section', { class: 'card' }, ...children);
const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const convexUrl = import.meta.env.VITE_CONVEX_URL ?? '';
const siteUrl = import.meta.env.VITE_CONVEX_HTTP_URL;
let current: GuestLink | undefined;
let countdown: ReturnType<typeof setInterval> | undefined;

function leave() {
  clearInterval(countdown);
  current?.close();
  current = undefined;
}
function cancel() {
  leave();
  show(card(h('h1', {}, 'Shared skill closed'), h('p', {}, 'Open the original link to start again.')));
}
const cancelButton = () => h('button', { type: 'button', class: 'button', click: cancel }, 'Cancel');

function start() {
  const fragment = location.hash;
  if (fragment) history.replaceState(null, '', location.pathname + location.search);
  leave();
  const secrets = parseShareFragment(fragment);
  if (!secrets) return show(card(h('h1', {}, 'This link is incomplete'), h('p', {}, 'A Kiln share link ends with a long part after “#”. Copy the whole link from where you got it and open it again.')));
  if (!convexUrl || !siteUrl) return show(card(h('h1', {}, 'This site isn’t set up for shared skills'), h('p', {}, 'Ask the person who shared the skill to send it another way.')));
  const api = convexGuestApi(convexUrl, siteUrl);
  const link = new GuestLink(secrets);
  current = link;
  const active = () => current === link && !location.hash;
  const linkText = shareLink(location.origin, secrets);
  let email = '';

  function gone(state: 'expired' | 'revoked' | 'unavailable', message: string) {
    leave();
    show(card(h('h1', {}, state === 'revoked' ? 'This link was turned off' : state === 'expired' ? 'This link has expired' : 'This link isn’t available'), h('p', { role: 'alert' }, message)));
  }

  function fail(error: unknown, field?: HTMLElement) {
    if (!active()) return;
    const fault = guestCallError(error);
    if (fault.ended) return gone(fault.ended, fault.message);
    if (fault.code === 'UNAUTHENTICATED' && field) return askEmail(true, fault.message);
    if (field) { field.textContent = fault.message; return; }
    show(card(h('h1', {}, 'This shared skill couldn’t be opened'), h('p', { role: 'alert' }, fault.message),
      h('p', { class: 'muted small' }, 'No file was created. Retry here or ask the sender for a new link.'),
      h('div', { class: 'actions' }, cancelButton(), h('button', { type: 'button', class: 'button primary', click: open }, 'Retry download'))));
  }

  // This step owns its own failures, whether reached from the link, a successful code exchange or a retry.
  async function open() {
    if (!active()) return;
    clearInterval(countdown);
    const progress = h('p', { class: 'muted', role: 'status' }, 'Checking the link…');
    show(card(h('h1', {}, 'Opening a shared skill…'), progress, h('div', { class: 'actions' }, cancelButton())));
    try {
      const result = await link.open(api, (done, total) => {
        progress.textContent = done === total ? 'Checking the skill…' : total > 1 ? `Downloading part ${done + 1} of ${total}…` : 'Downloading…';
      });
      if (!active()) return;
      if (result.state === 'code') return askEmail(result.emailCodes, result.reverify ? 'Please confirm your email again with a new code.' : '');
      if (result.state !== 'ready') return gone(result.state, result.message);
      preview(result.skill, result.expiresAt, result.restricted, email, linkText);
    } catch (error) { fail(error); }
  }

  function askEmail(emailCodes: boolean, notice = '') {
    clearInterval(countdown);
    if (!emailCodes) return show(card(h('h1', {}, 'Email codes aren’t available'), h('p', { role: 'alert' }, 'This link needs email confirmation. Try again later or contact the sender.'),
      h('div', { class: 'actions' }, cancelButton(), h('button', { type: 'button', class: 'button primary', click: open }, 'Try again'))));
    const input = h('input', { type: 'email', id: 'email', autocomplete: 'email', maxlength: '254', spellcheck: 'false', required: true, value: email }) as HTMLInputElement;
    const error = h('p', { class: 'error', role: 'alert' }, notice);
    const button = h('button', { type: 'submit', class: 'button primary' }, 'Email me a code') as HTMLButtonElement;
    const form = h('form', { class: 'stack', submit: async (event: Event) => {
      event.preventDefault();
      if (button.disabled || !active()) return;
      const address = input.value.trim();
      input.disabled = button.disabled = true;
      button.textContent = 'Requesting code…';
      error.textContent = '';
      try {
        const sent = await link.request(api, address);
        if (active()) { email = address; askCode(sent.retryAfterMs); }
      } catch (e) {
        input.disabled = button.disabled = false;
        button.textContent = 'Email me a code';
        fail(e, error);
      }
    } }, h('label', { for: 'email' }, 'Your email address'), input, error, h('div', { class: 'actions' }, button, cancelButton()));
    show(card(h('h1', {}, 'Confirm your email address'), h('p', {}, 'This skill was shared with one email address. You don’t need a Kiln account.'),
      h('p', { class: 'muted small' }, 'Kiln Cloud checks the address you enter. If it matches, its email provider can send you a one-time code. The email won’t include the link or the skill.'), form));
    input.focus();
  }

  function askCode(retryAfterMs: number) {
    clearInterval(countdown);
    const input = h('input', { id: 'code', autocomplete: 'one-time-code', spellcheck: 'false', maxlength: '12', required: true, class: 'code' }) as HTMLInputElement;
    const error = h('p', { class: 'error', role: 'alert' });
    const button = h('button', { type: 'submit', class: 'button primary' }, 'Confirm') as HTMLButtonElement;
    const again = h('button', { type: 'button', class: 'button' }) as HTMLButtonElement;
    const change = h('button', { type: 'button', class: 'button', click: () => { email = ''; askEmail(true); } }, 'Use another address') as HTMLButtonElement;
    const retryAt = Date.now() + retryAfterMs;
    const update = () => {
      const left = Math.ceil((retryAt - Date.now()) / 1000);
      again.disabled = button.disabled || left > 0;
      again.textContent = left > 0 ? `Send again in ${left} s` : 'Send a new code';
      if (left <= 0) clearInterval(countdown);
    };
    countdown = setInterval(update, 500);
    update();
    const submit = async (resend: boolean) => {
      if (!active() || button.disabled || (resend && again.disabled)) return;
      input.disabled = button.disabled = change.disabled = again.disabled = true;
      error.textContent = '';
      if (resend) again.textContent = 'Requesting code…';
      else button.textContent = 'Confirming…';
      try {
        if (resend) {
          const sent = await link.request(api, email);
          if (active()) askCode(sent.retryAfterMs);
        } else {
          await link.verify(api, input.value);
          input.value = '';
          if (active()) void open();
        }
      } catch (e) {
        if (!active()) return;
        input.disabled = button.disabled = change.disabled = false;
        button.textContent = 'Confirm';
        update();
        fail(e, error);
      }
    };
    again.addEventListener('click', () => void submit(true));
    const form = h('form', { class: 'stack', submit: (event: Event) => { event.preventDefault(); void submit(false); } },
      h('label', { for: 'code' }, 'Code from the email'), input, h('p', { class: 'muted small' }, 'Eight characters, like ABCD-1234. Codes expire after 10 minutes.'), error,
      h('div', { class: 'actions' }, button, again, change, cancelButton()));
    show(card(h('h1', {}, 'Check your email'), h('p', { role: 'status' }, `If ${email} is the address this link is for, look for the latest code from Kiln. Check your spam folder too.`), form));
    input.focus();
  }

  void open();
}

const SCRIPT = /\.(?:sh|bash|zsh|fish|ps1|psm1|cmd|bat|py|js|mjs|cjs|ts|rb|pl|php|lua|exe|dll|so|dylib|msi|com|scr|bin)$/i;
const TEXT = /\.(?:md|txt|json|ya?ml|toml|csv|tsv|xml|html?|css|sh|bash|zsh|fish|ps1|psm1|cmd|bat|py|js|mjs|cjs|ts|tsx|jsx|rb|pl|php|lua|ini|cfg|conf|env\.example|sql|go|rs|java|kt|c|h|cpp|hpp|cs|swift)$/i;
const slug = (title: string) => title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'shared-skill';
function download(name: string, bytes: Uint8Array, type: string) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const a = h('a', { href: url, download: name, rel: 'noopener' });
  try { document.body.append(a); a.click(); }
  finally { a.remove(); setTimeout(() => URL.revokeObjectURL(url), 30_000); }
}

function preview(skill: SharedSkill, expiresAt: number, restricted: boolean, email: string, linkText: string) {
  const name = slug(skill.title), decoder = new TextDecoder('utf-8', { fatal: true });
  const runnable = skill.files.filter(f => SCRIPT.test(f.path) || (f.bytes[0] === 0x23 && f.bytes[1] === 0x21));
  const files = skill.files.map(file => {
    let text: string | null = null;
    if (TEXT.test(file.path) && file.bytes.length <= 256 * 1024) { try { text = decoder.decode(file.bytes); } catch { text = null; } }
    return h('li', {}, h('code', {}, file.path), h('span', { class: 'muted small' }, ` ${size(file.bytes.length)}`), runnable.includes(file) && h('span', { class: 'flag' }, 'can run'),
      text !== null ? h('details', {}, h('summary', {}, 'Show'), h('pre', { tabindex: '0' }, text)) : h('span', { class: 'muted small' }, ' (not shown)'));
  });
  const status = h('p', { class: 'muted small', role: 'status' });
  function save(format: 'kilnskill' | 'zip') {
    try {
      if (format === 'kilnskill') {
        download(`${name}.kilnskill`, encodeSharedSkill(skill), 'application/octet-stream');
        status.textContent = 'Download requested. In Kiln, choose Settings → Open a shared skill → Open a .kilnskill file.';
      } else {
        const entries = [{ name: `${name}/SKILL.md`, bytes: new TextEncoder().encode(skill.content) }, ...skill.files.map(f => ({ name: `${name}/${f.path}`, bytes: f.bytes }))];
        download(`${name}.zip`, zip(entries), 'application/zip');
        status.textContent = 'Download requested. Check your downloads for the ZIP folder with SKILL.md.';
      }
    } catch { status.textContent = 'Couldn’t prepare the download. Try again or copy the link to open it in Kiln.'; }
  }
  show(
    card(
      h('p', { class: 'eyebrow' }, 'A Kiln skill shared with you'),
      h('h1', {}, skill.title),
      skill.description && h('p', { class: 'lede' }, skill.description),
      h('dl', { class: 'meta' },
        h('dt', {}, 'Licence'), h('dd', {}, skill.licence || 'Unknown'),
        skill.source && h('dt', {}, 'Source'), skill.source && h('dd', {}, h('code', {}, skill.source)),
        skill.tags.length > 0 && h('dt', {}, 'Tags'), skill.tags.length > 0 && h('dd', {}, skill.tags.join(', ')),
        h('dt', {}, 'Shared'), h('dd', {}, when(skill.sharedAt)),
        h('dt', {}, 'Link expires'), h('dd', {}, when(expiresAt)),
        restricted && h('dt', {}, 'For'), restricted && h('dd', {}, email || 'your confirmed address')),
      runnable.length > 0 && h('p', { class: 'warn', role: 'note' }, `It includes ${runnable.length === 1 ? 'a file' : `${runnable.length} files`} that can run on a computer (${runnable.map(f => f.path).join(', ')}). Read ${runnable.length === 1 ? 'it' : 'them'} before you use the skill.`),
      h('div', { class: 'actions wrap' },
        h('button', { type: 'button', class: 'button primary', click: () => save('kilnskill') }, 'Download for Kiln'),
        h('button', { type: 'button', class: 'button', click: () => save('zip') }, 'Download as a folder (.zip)'),
        h('button', { type: 'button', class: 'button', click: async () => { try { await navigator.clipboard.writeText(linkText); status.textContent = 'Link copied. Paste it into Kiln to open it there.'; } catch { status.textContent = 'Couldn’t copy. Use Download for Kiln instead.'; } } }, 'Copy link for Kiln')),
      status,
      h('p', { class: 'muted small' }, restricted ? 'The link requires email confirmation. ' : 'Anyone with this link can open the skill until it expires or is revoked. ',
        'The sender can see counts of opens and download attempts.'),
      h('p', { class: 'muted small' }, 'Both downloads contain the unencrypted skill. Anyone with a copy can read it, even after the link expires or is revoked. In Kiln, you can review it before saving a draft.'),
    ),
    card(h('h2', {}, 'SKILL.md'), h('pre', { class: 'skill', tabindex: '0' }, skill.content)),
    skill.files.length > 0 && card(h('h2', {}, `Files (${skill.files.length})`), h('ul', { class: 'files' }, ...files)),
  );
}

// A second link in this tab may only change the fragment. Drop the old session and its UI without reloading the site.
window.addEventListener('hashchange', () => { if (location.hash) start(); });
window.addEventListener('pagehide', cancel);
start();
