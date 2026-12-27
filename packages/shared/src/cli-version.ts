/** The kban CLI's version. The Worker serves it at /kban.version so installed CLIs can tell when to update. */
export const CLI_VERSION = "1.10.0";

/**
 * Where a deployment serves a version of the CLI exactly as built, for installed CLIs to update from;
 * its signature is at the same path plus ".sig". The Worker's /kban.js is this file with the origin filled in.
 */
export function cliReleasePath(version: string): string {
  return `/cli/kban-${version}.js`;
}
