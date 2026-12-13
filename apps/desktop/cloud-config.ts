/** Public origins only. All clients in one process use the same immutable selection, even after a change is saved. */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { CloudConfigError, recordedCloudConfig, resolveCloudConfig, type CloudConfig, type CloudOrigins } from '../../packages/cloud/origins.mjs';
import { invariant, WorkbenchError } from '../../packages/domain/errors';
import { noLinks, readJson, writeJson } from '../../packages/storage/files';

declare const __KILN_PUBLIC_BUILD__: boolean;
const isPublic = (env: NodeJS.ProcessEnv) => typeof __KILN_PUBLIC_BUILD__ === 'undefined' ? env.KILN_PUBLIC_BUILD === '1' : __KILN_PUBLIC_BUILD__;
type Recorded = Partial<Record<keyof CloudConfig, unknown>> | undefined;
type Log = (event: string, fields?: Record<string, unknown>) => void;

/** The environment replaces the entire build default. A partial override never borrows another server's origins. */
export function cloudConfig(env: NodeJS.ProcessEnv, recorded: Recorded, log: Log): CloudConfig | null {
  const publicBuild = isPublic(env);
  try {
    if (env.KILN_CLOUD_CONVEX_URL || env.KILN_CLOUD_ACCOUNT_URL || env.KILN_CLOUD_HTTP_URL) {
      return recordedCloudConfig({ KILN_CLOUD_CONVEX_URL: env.KILN_CLOUD_CONVEX_URL, KILN_CLOUD_ACCOUNT_URL: env.KILN_CLOUD_ACCOUNT_URL,
        KILN_CLOUD_HTTP_URL: env.KILN_CLOUD_HTTP_URL, KILN_PUBLIC_BUILD: publicBuild ? '1' : '0' });
    }
    if (!recorded) return null;
    const { convexUrl, httpUrl, accountUrl } = resolveCloudConfig(recorded, { publicBuild });
    return { convexUrl, accountUrl, ...(recorded.httpUrl === undefined ? {} : { httpUrl }) };
  } catch { log('cloud.config.invalid'); return null; }
}

const origin = z.string().max(300);
const saved = z.strictObject({ convexUrl: origin, httpUrl: origin, accountUrl: origin });
const selection = z.union([saved.extend({ mode: z.literal('custom') }), z.strictObject({ mode: z.literal('default') })]);
export type ServerView = { active: CloudOrigins | null; custom: boolean; restart: boolean; hostedPilot?: true };
export type ServerReview = { message: string; detail: string; button: string };

/** A saved choice wins over build and environment defaults. Never reconnect to a default if that choice can't be read. */
export class CloudConnection {
  readonly active: CloudOrigins | null;
  private readonly fallback: CloudOrigins | null;
  private readonly file: string;
  private readonly publicBuild: boolean;
  private readonly custom: boolean;
  private reviewing = false;
  private restart = false;

  constructor(folder: string, env: NodeJS.ProcessEnv, recorded: Recorded, log: Log) {
    this.file = path.join(folder, 'server.json');
    this.publicBuild = isPublic(env);
    const config = cloudConfig(env, recorded, log);
    this.fallback = config && resolveCloudConfig(config);
    try {
      noLinks(this.file);
      const stat = fs.lstatSync(this.file, { throwIfNoEntry: false });
      this.custom = Boolean(stat);
      if (stat && (!stat.isFile() || stat.size > 2048)) throw new Error();
      this.active = stat ? resolveCloudConfig(saved.parse(readJson(this.file)), { publicBuild: this.publicBuild }) : this.fallback;
    } catch {
      this.custom = true;
      this.active = null;
      log('cloud.server.invalid');
    }
  }

  view(): ServerView | undefined {
    if (!this.active && !this.custom && !this.restart) return;
    // Match all three active origins. A saved server still needs review, even if it points to the pilot.
    const hostedPilot = this.active?.convexUrl === 'https://energized-chihuahua-510.convex.cloud' &&
      this.active.httpUrl === 'https://energized-chihuahua-510.convex.site' &&
      this.active.accountUrl === 'https://kiln-cloud-account.vercel.app';
    return { active: this.active, custom: this.custom, restart: this.restart, ...(hostedPilot ? { hostedPilot: true } : {}) };
  }

  get changing() { return this.reviewing || this.restart; }

  /** Native, cancel-by-default confirmation always names the resolved origins, including a return to the default. */
  async choose(input: unknown, confirm: (review: ServerReview) => Promise<boolean>) {
    invariant(!this.reviewing && !this.restart, 'CLOUD_STATE', 'Finish reviewing the server or restart Kiln to apply the saved choice.');
    const parsed = selection.safeParse(input);
    invariant(parsed.success, 'INVALID_INPUT', 'Enter only the API, HTTP actions and account origins.');
    const choice = parsed.data;
    let target = this.fallback;
    if (choice.mode === 'custom') {
      try {
        target = resolveCloudConfig({ ...choice, httpUrl: choice.httpUrl || undefined }, { publicBuild: this.publicBuild });
      } catch (error) {
        const message = error instanceof CloudConfigError ? error.message.replaceAll('KILN_CLOUD_CONVEX_URL', 'API origin')
          .replaceAll('KILN_CLOUD_HTTP_URL', 'HTTP actions origin').replaceAll('KILN_CLOUD_ACCOUNT_URL', 'Account origin') : 'Check the server origins.';
        throw new WorkbenchError('INVALID_INPUT', message);
      }
    } else invariant(this.custom, 'CLOUD_STATE', 'Kiln already uses the default connection.');
    this.reviewing = true;
    try {
      const approved = await confirm(target ? {
        message: 'Use these servers after restarting Kiln?',
        detail: [
          `API and device enrollment\n${target.convexUrl}`,
          `HTTP actions and file transfers\n${target.httpUrl}`,
          `Account sign-in and guest links\n${target.accountUrl}`,
          'Check all three addresses with your server operator. The API and HTTP actions receive device session tokens. The account site handles sign-in and opens private share links.',
          'This session stays unchanged until you quit. Kiln resumes a previous enrollment and sharing choices only for this exact set of addresses. Otherwise, add this machine after restarting.',
        ].join('\n\n'),
        button: choice.mode === 'default' ? 'Use default' : 'Save server',
      } : {
        message: 'Return to local use after restarting Kiln?',
        detail: 'This build has no default server. Kiln will keep your previous device keys and sharing choices separate. Your local library stays on this machine.',
        button: 'Use default',
      });
      if (!approved) return false;
      try {
        noLinks(this.file);
        if (choice.mode === 'default') fs.rmSync(this.file, { force: true });
        else writeJson(this.file, target);
      } catch { throw new WorkbenchError('CLOUD_SETTINGS', 'Kiln couldn’t save the server choice. Check access to local storage.'); }
      this.restart = true;
      return true;
    } finally { this.reviewing = false; }
  }
}
