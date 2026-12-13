/** Types for origins.mjs (plain JavaScript so plain `node` can run scripts/build.mjs with it). */
export { checkCloudOrigin, cloudHttpOrigin, type OriginProblem } from '../protocol/origins.mjs';
export class CloudConfigError extends Error {}
export type CloudConfig = { convexUrl: string; accountUrl: string; httpUrl?: string };
export type CloudOrigins = Readonly<Required<CloudConfig>>;
export function resolveCloudConfig(source: Partial<Record<keyof CloudConfig, unknown>>, options?: { publicBuild?: boolean }): CloudOrigins;
export function recordedCloudConfig(env: Record<string, string | undefined>): CloudConfig | null;
export function accountSiteConfig(env: Record<string, string | undefined>, options?: { publicBuild?: boolean }): { convexUrl?: string; httpUrl?: string; clerkKey?: string };
