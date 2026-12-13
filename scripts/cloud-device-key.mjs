#!/usr/bin/env node
/**
 * Makes the private key a Kiln Cloud deployment signs device sessions with (convex/lib/jwt.ts): a P-256 JWK with a random `kid`,
 * and sets it on the deployment as KILN_DEVICE_JWT_KEY. The key exists only in this process and in the pipe to the Convex CLI's
 * standard input (`convex env set KILN_DEVICE_JWT_KEY` with no value reads it from there): it is never written to a file, put
 * on a command line, or printed.
 *
 *   npm run cloud:device-key                          # the deployment `npx convex dev` set up (CONVEX_DEPLOYMENT in .env.local)
 *   npm run cloud:device-key -- --prod                # this project's production deployment
 *   npm run cloud:device-key -- --deployment <name>   # a named deployment
 *   npm run cloud:device-key -- --rotate              # replace a key that is already set
 *
 * A self-hosted or local backend is chosen the Convex CLI's usual way, with CONVEX_SELF_HOSTED_URL and
 * CONVEX_SELF_HOSTED_ADMIN_KEY in the environment (never as arguments).
 *
 * Rotating ends every open device session once; desktops fetch a new one by themselves. Use a different key per deployment.
 */
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';

const NAME = 'KILN_DEVICE_JWT_KEY';
const usage = 'Usage: npm run cloud:device-key -- [--prod | --deployment <name>] [--rotate]';
const args = process.argv.slice(2), target = [];
let rotate = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--rotate') rotate = true;
  else if (args[i] === '--prod') target.push('--prod');
  else if (args[i] === '--deployment' && args[i + 1] && !args[i + 1].startsWith('-')) target.push('--deployment', args[++i]);
  else { console.error(args[i] === '--help' || args[i] === '-h' ? usage : `Unknown argument ${args[i]}.\n${usage}`); process.exit(args[i] === '--help' || args[i] === '-h' ? 0 : 1); }
}

// The repository's own Convex CLI, run with this Node: no npx, no shell, so nothing is re-parsed or logged on the way.
const cli = path.join(path.dirname(createRequire(import.meta.url).resolve('convex/package.json')), 'bin', 'main.js');
function convex(argv, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...argv], { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, out, err }));
    if (input !== undefined) child.stdin.end(input);
  });
}

// Is a key already set? `env get` prints the value; it is only tested for presence here, never shown. A missing variable is
// reported as "not found" (with exit code 0 in Convex 1.51), anything else unexpected stops the script.
const current = await convex(['env', 'get', NAME, ...target]);
const missing = /not found/i.test(current.err + current.out);
if (current.code !== 0 && !missing) {
  console.error(`Could not read the deployment's environment variables:\n${current.err.trim() || 'the Convex CLI failed.'}`);
  process.exit(1);
}
const isSet = !missing && current.code === 0 && current.out.trim().startsWith('{');
if (isSet && !rotate) {
  console.error(`${NAME} is already set on this deployment. Run again with --rotate to replace it (open device sessions end once).`);
  process.exit(1);
}

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = { ...privateKey.export({ format: 'jwk' }), kid: `kiln-device-${randomBytes(6).toString('hex')}`, alg: 'ES256' };
const result = await convex(['env', 'set', NAME, ...target], JSON.stringify(jwk));
// The CLI's own messages never contain the value it read from standard input; pass them on.
if (result.out.trim()) console.log(result.out.trim());
if (result.err.trim()) console.error(result.err.trim());
if (result.code !== 0) { console.error(`Setting ${NAME} failed; nothing was changed.`); process.exit(1); }
console.log(`${isSet ? 'Replaced' : 'Set'} ${NAME} (key ID ${jwk.kid}). The private key was never written to disk or shown.`);
