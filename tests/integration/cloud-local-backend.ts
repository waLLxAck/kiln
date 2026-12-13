/**
 * A disposable Kiln Cloud deployment on this computer, for tests/integration/cloud-local.test.ts: Convex's own local backend
 * binary running the real convex/ functions, a stand-in Clerk issuer on loopback, and an admin view of the stored documents.
 * Nothing here talks to a live Convex or Clerk service or reads anyone's credentials (docs/KILN_CLOUD_LOCAL_TEST.md).
 *
 * Safeguards:
 * - Everything lives in one fresh temporary folder (mode 0700): the backend's database and file storage, the Convex CLI's HOME and
 *   XDG folders, and a disposable copy of convex/ that is pushed and code-generated, so the repository is never written to.
 *   The folder is deleted on close, on a crash and on Ctrl-C (unless KILN_CLOUD_LOCAL_KEEP=1).
 * - The backend and every Convex CLI process get an environment built from nothing but PATH and the throwaway deployment's own
 *   URL and admin key: no CONVEX_DEPLOYMENT, deploy key, access token or real HOME, so a logged-in Convex account is invisible.
 * - The instance secret, admin key, device-session key and stand-in Clerk key are generated for this run, kept in memory (the
 *   device key reaches the CLI only on standard input, through scripts/cloud-device-key.mjs) and die with the folder.
 * - Every URL is checked to be loopback; the backend binds 127.0.0.1 with its beacon off and its control plane pointed at a
 *   closed loopback port; the CLI processes load loopback-guard.mjs, which refuses any connection off this computer.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { isLoopbackHost } from './loopback-guard.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(here, '..', '..');
const GUARD = path.join(here, 'loopback-guard.mjs');
const CLI = path.join(REPO, 'node_modules', 'convex', 'bin', 'main.js');

/** Why the run can't happen on this computer (missing prerequisite); the test reports it as skipped. */
export class Unavailable extends Error {}

/** The newest cached local backend binary, or the one KILN_CONVEX_LOCAL_BACKEND names. */
export function findBackendBinary(): string {
  const named = process.env.KILN_CONVEX_LOCAL_BACKEND;
  if (named) { if (!fs.existsSync(named)) throw new Unavailable(`KILN_CONVEX_LOCAL_BACKEND points at ${named}, which doesn't exist.`); return named; }
  const cache = path.join(os.homedir(), '.cache', 'convex', 'binaries');
  const found = (fs.existsSync(cache) ? fs.readdirSync(cache) : []).filter(d => d.startsWith('precompiled-')).sort()
    .map(d => path.join(cache, d, process.platform === 'win32' ? 'convex-local-backend.exe' : 'convex-local-backend')).filter(f => fs.existsSync(f));
  if (!found.length) throw new Unavailable(`No Convex local backend binary in ${cache}. Run \`npx convex dev --local\` once anywhere (it downloads one), or set KILN_CONVEX_LOCAL_BACKEND.`);
  return found.at(-1)!;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address() as net.AddressInfo; server.close(() => resolve(port)); });
  });
}
const loopback = (url: string) => { const u = new URL(url); if (!isLoopbackHost(u.hostname)) throw new Error(`Refusing a non-loopback URL in the local Cloud test: ${url}`); return url; };

// ---------------------------------------------------------------------------------------------------------------------------
// The stand-in Clerk issuer

export type ClerkTokenOptions = {
  /** Clerk session ID (`sid`); `sess_<subject>` unless given. */
  session?: string;
  /** Minutes since [first, second] factor verification, -1 for none. Default: first factor just now. */
  fva?: unknown;
  email?: string;
  issuedAgo?: number; expiresIn?: number;
  claims?: Record<string, unknown>;
};
export type StandInClerk = { issuer: string; requests: Map<string, number>; token(subject: string, options?: ClerkTokenOptions): string; close(): Promise<void> };
const b64json = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

/**
 * Serves `/.well-known/openid-configuration` and `/.well-known/jwks.json` like a Clerk Frontend API, and signs RS256 session tokens
 * the way Clerk's Convex integration does (audience `convex`, `sid`, `fva`). The key exists only in this process.
 */
export async function standInClerk(port: number): Promise<StandInClerk> {
  const issuer = loopback(`http://127.0.0.1:${port}`);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 }) as { privateKey: KeyObject; publicKey: KeyObject };
  const kid = `ins_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  const requests = new Map<string, number>();
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', issuer).pathname;
    requests.set(pathname, (requests.get(pathname) ?? 0) + 1);
    const json = (body: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (pathname === '/.well-known/openid-configuration') return json({ issuer, jwks_uri: `${issuer}/.well-known/jwks.json`, authorization_endpoint: `${issuer}/oauth/authorize`, response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] });
    if (pathname === '/.well-known/jwks.json') return json({ keys: [jwk] });
    res.writeHead(404); res.end('not found');
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve()); });
  return {
    issuer, requests,
    token(subject, options = {}) {
      const now = Math.floor(Date.now() / 1000), iat = now - (options.issuedAgo ?? 1);
      const claims = { azp: 'http://127.0.0.1:5175', exp: iat + (options.expiresIn ?? 60), fva: options.fva ?? [0, -1], iat, iss: issuer, jti: randomUUID().replace(/-/g, '').slice(0, 20), nbf: iat - 10, sid: options.session ?? `sess_${subject}`, sub: subject, v: 2, aud: 'convex', email: options.email ?? `${subject}@example.com`, email_verified: true, ...options.claims };
      const input = `${b64json({ alg: 'RS256', kid, typ: 'JWT' })}.${b64json(claims)}`;
      return `${input}.${createSign('RSA-SHA256').update(input).sign(privateKey).toString('base64url')}`;
    },
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// The deployment

export type LocalCloud = {
  /** Convex deployment URL (client API) and HTTP actions URL. */
  url: string; siteUrl: string;
  clerk: StandInClerk;
  binary: string; root: string;
  /** Files of the checked-in convex/_generated that code generation produced differently (empty when they match). */
  generatedDrift: string[];
  /** Every document of every table, read with the throwaway admin key. */
  tables(): Promise<Record<string, Record<string, unknown>[]>>;
  /** The backend's recent output, for failure messages (no secrets are passed to it on the command line except the instance secret). */
  output(): string;
  /** Simulate an outage without changing the deployment URL, database or device sessions. */
  whileOffline<T>(work: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

type Run = { code: number | null; out: string; err: string };
function run(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; input?: string; timeoutMs?: number }): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); err += `\n[timed out after ${options.timeoutMs ?? 120_000} ms]`; }, options.timeoutMs ?? 120_000);
    child.stdout!.on('data', chunk => { out += chunk; });
    child.stderr!.on('data', chunk => { err += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, out, err }); });
    if (options.input !== undefined) child.stdin!.end(options.input);
  });
}

function copyTree(from: string, to: string, skip: (name: string) => boolean = () => false) {
  fs.cpSync(from, to, { recursive: true, filter: source => !skip(path.basename(source)) });
}
function digestTree(folder: string) {
  const out = new Map<string, string>();
  if (!fs.existsSync(folder)) return out;
  for (const name of fs.readdirSync(folder).sort()) out.set(name, createHash('sha256').update(fs.readFileSync(path.join(folder, name))).digest('hex'));
  return out;
}

const live = new Set<{ child: ChildProcess; root: string; keep: boolean }>();
let exitHooked = false;
/** On a crash or Ctrl-C the backend is killed and the folder (which holds the throwaway admin key and database) deleted. */
function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  const cleanup = () => {
    for (const entry of live) {
      try { entry.child.kill('SIGKILL'); } catch { /* already gone */ }
      if (!entry.keep) try { fs.rmSync(entry.root, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    live.clear();
  };
  process.once('exit', cleanup);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { cleanup(); process.exit(130); });
}

/**
 * Starts the backend, sets CLERK_JWT_ISSUER_DOMAIN (the stand-in) and KILN_DEVICE_JWT_KEY (through the repository's own
 * scripts/cloud-device-key.mjs, so the key only ever travels on a pipe), and pushes a disposable copy of convex/ with the
 * Convex CLI's type check and code generation.
 */
export async function startLocalCloud(log: (line: string) => void = () => {}, options: { env?: Record<string, string>; port?: number } = {}): Promise<LocalCloud> {
  if (process.platform === 'win32') throw new Unavailable('The local Cloud test runs on Linux and macOS.');
  const binary = findBackendBinary();
  const keep = process.env.KILN_CLOUD_LOCAL_KEEP === '1';
  const root = fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), 'kiln-cloud-local-'));
  fs.chmodSync(root, 0o700);
  const dirs = { home: path.join(root, 'home'), tmp: path.join(root, 'tmp'), backend: path.join(root, 'backend'), project: path.join(root, 'project') };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  hookExit();

  // The shipped desktop derives the loopback HTTP actions port from the API port (shareSiteUrl).
  const [port, sitePort, clerkPort, deadPort] = await Promise.all([
    options.port ?? freePort(), options.port === undefined ? freePort() : options.port + 1, freePort(), freePort(),
  ]);
  const url = loopback(`http://127.0.0.1:${port}`), siteUrl = loopback(`http://127.0.0.1:${sitePort}`), dead = loopback(`http://127.0.0.1:${deadPort}`);
  const clerk = await standInClerk(clerkPort);

  // A minimal environment: nothing from the person's shell that could name a real deployment, account or credential.
  const base: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: dirs.home, USERPROFILE: dirs.home, TMPDIR: dirs.tmp,
    XDG_CONFIG_HOME: path.join(dirs.home, '.config'), XDG_CACHE_HOME: path.join(dirs.home, '.cache'), XDG_DATA_HOME: path.join(dirs.home, '.local', 'share'), XDG_STATE_HOME: path.join(dirs.home, '.local', 'state'),
    LANG: 'C.UTF-8', NO_COLOR: '1',
  };
  const instanceName = `kiln-local-${randomBytes(4).toString('hex')}`, instanceSecret = randomBytes(32).toString('hex');
  const adminKey = execFileSync(binary, ['keygen', 'admin-key', '--instance-name', instanceName, '--instance-secret', instanceSecret], { env: base, encoding: 'utf8' }).trim();
  if (!adminKey) throw new Error('The local backend generated no admin key.');

  let output = '';
  const child = spawn(binary, [
    path.join(dirs.backend, 'convex.sqlite3'),
    '--instance-name', instanceName, '--instance-secret', instanceSecret,
    '--interface', '127.0.0.1', '--port', String(port), '--site-proxy-port', String(sitePort),
    '--convex-origin', url, '--convex-site', siteUrl,
    '--local-storage', path.join(dirs.backend, 'storage'),
    '--disable-beacon', '--control-plane-url', dead,
  ], { cwd: dirs.backend, env: { ...base, DISABLE_BEACON: '1', RUST_LOG: process.env.KILN_CLOUD_LOCAL_RUST_LOG ?? 'warn' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const entry = { child, root, keep };
  live.add(entry);
  const append = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-20_000); };
  child.stdout!.on('data', append); child.stderr!.on('data', append);
  let exited: number | null | undefined;
  child.on('exit', code => { exited = code; });

  const close = async () => {
    live.delete(entry);
    await clerk.close().catch(() => {});
    if (exited === undefined) {
      child.kill('SIGTERM');
      await new Promise<void>(resolve => { const t = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000); child.once('exit', () => { clearTimeout(t); resolve(); }); });
    }
    if (keep) log(`KILN_CLOUD_LOCAL_KEEP=1: kept ${root} (it holds this run's throwaway admin key; delete it when done).`);
    else fs.rmSync(root, { recursive: true, force: true });
  };

  try {
    const started = Date.now();
    for (;;) {
      if (exited !== undefined) throw new Error(`The local backend exited (${exited}):\n${output}`);
      try { const response = await fetch(`${url}/version`); if (response.ok) break; } catch { /* not up yet */ }
      if (Date.now() - started > 60_000) throw new Error(`The local backend didn't start within a minute:\n${output}`);
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    log(`local backend ${path.basename(path.dirname(binary))} on ${url} (HTTP actions ${siteUrl}), stand-in Clerk issuer ${clerk.issuer}`);

    // The disposable project: convex/ and what it imports, with the repository's node_modules linked (read only).
    copyTree(path.join(REPO, 'convex'), path.join(dirs.project, 'convex'));
    copyTree(path.join(REPO, 'packages', 'protocol'), path.join(dirs.project, 'packages', 'protocol'));
    // The few domain modules the protocol imports (shares.ts: portable path rules), and only those.
    fs.mkdirSync(path.join(dirs.project, 'packages', 'domain'), { recursive: true });
    for (const file of ['portable-paths.ts', 'relative-path.ts']) fs.copyFileSync(path.join(REPO, 'packages', 'domain', file), path.join(dirs.project, 'packages', 'domain', file));
    for (const file of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(REPO, file), path.join(dirs.project, file));
    fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dirs.project, 'node_modules'), 'dir');

    const cliEnv: NodeJS.ProcessEnv = {
      ...base, CI: '1',
      CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey,
      // The CLI's version check and provisioning host, pointed at a closed loopback port; the guard refuses anything else.
      CONVEX_VERSION_API_ORIGIN: dead, CONVEX_PROVISION_HOST: dead,
      NODE_OPTIONS: `--import=${pathToFileURL(GUARD).href}`,
    };
    const cli = async (args: string[], what: string, input?: string) => {
      const result = await run(process.execPath, [CLI, ...args], { cwd: dirs.project, env: cliEnv, input });
      if (/\[kiln loopback guard\] refused/.test(result.err)) throw new Error(`${what}: the Convex CLI tried to leave this computer:\n${result.err}`);
      if (result.code !== 0) throw new Error(`${what} failed (${result.code}):\n${result.out}\n${result.err}`);
      return result;
    };
    await cli(['env', 'set', 'CLERK_JWT_ISSUER_DOMAIN', clerk.issuer], 'Setting CLERK_JWT_ISSUER_DOMAIN');
    // More settings for this run (tests/integration/billing-local.test.ts), each value on standard input, never on a command line.
    for (const [name, value] of Object.entries(options.env ?? {})) await cli(['env', 'set', name], `Setting ${name}`, value);
    const key = await run(process.execPath, [path.join(REPO, 'scripts', 'cloud-device-key.mjs')], { cwd: dirs.project, env: cliEnv });
    if (key.code !== 0 || /refused a connection/.test(key.err)) throw new Error(`scripts/cloud-device-key.mjs failed (${key.code}):\n${key.out}\n${key.err}`);
    log(key.out.trim().split('\n').at(-1) ?? '');
    const pushStarted = Date.now();
    await cli(['dev', '--once', '--typecheck', process.env.KILN_CLOUD_LOCAL_TYPECHECK ?? 'enable', '--tail-logs', 'disable'], 'Pushing convex/');
    log(`pushed convex/ with type check and code generation in ${((Date.now() - pushStarted) / 1000).toFixed(1)} s`);

    const generated = digestTree(path.join(dirs.project, 'convex', '_generated')), checkedIn = digestTree(path.join(REPO, 'convex', '_generated'));
    const generatedDrift = [...new Set([...generated.keys(), ...checkedIn.keys()])].filter(name => generated.get(name) !== checkedIn.get(name)).sort();

    const admin = new ConvexHttpClient(url);
    (admin as unknown as { setAdminAuth(key: string): void }).setAdminAuth(adminKey);
    const page = async (name: string, args: Record<string, unknown>) => {
      const all: Record<string, unknown>[] = [];
      let cursor: string | null = null;
      for (;;) {
        const result = await admin.query(makeFunctionReference<'query'>(name), { ...args, paginationOpts: { cursor, numItems: 1000 } }) as { page: Record<string, unknown>[]; isDone: boolean; continueCursor: string };
        all.push(...result.page);
        if (result.isDone) return all;
        cursor = result.continueCursor;
      }
    };
    return {
      url, siteUrl, clerk, binary, root, generatedDrift,
      async tables() {
        const names = (await page('_system/cli/tables', {})).map(t => String(t.name)).filter(n => !n.startsWith('_')).sort();
        const out: Record<string, Record<string, unknown>[]> = {};
        for (const table of names) out[table] = await page('_system/cli/tableData', { table, order: 'asc' });
        return out;
      },
      output: () => output,
      async whileOffline(work) {
        if (!child.kill('SIGSTOP')) throw new Error('Could not pause the disposable backend.');
        try { return await work(); }
        finally { child.kill('SIGCONT'); }
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
