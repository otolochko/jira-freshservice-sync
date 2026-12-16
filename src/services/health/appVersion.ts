import { readFileSync } from 'node:fs';

// package.json is three levels up from both src/services/health and dist/services/health.
const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };

/**
 * The running version: `version` from package.json, and `build`, the `git describe` text the image was built with
 * (build argument APP_BUILD), or null when it was not given, so such a build is never shown as a release.
 */
export function appVersion(): { version: string; build: string | null } {
  return { version, build: process.env.APP_BUILD?.trim() || null };
}
