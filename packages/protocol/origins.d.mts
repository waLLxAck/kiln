export type OriginProblem = 'missing' | 'malformed' | 'scheme' | 'credentials' | 'not-origin' | 'local' | 'convex-site';
export function checkCloudOrigin(value: unknown, options?: { publicBuild?: boolean; convex?: boolean }): { origin: string; problem?: undefined } | { problem: OriginProblem; origin?: undefined };
export function cloudHttpOrigin(convexUrl: string, httpUrl?: string): string | null;
