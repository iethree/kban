/**
 * What scripts/package.ts records about a packaged build, in the `kban` field of the app's
 * package.json. Builds without it, and runs from source, have no update feed and never check.
 */
export type BuildInfo = {
  updates: UpdateFeed | null;
};

/** Where releases are found (see src/main/updates.ts). In the templates, "{version}" stands for a release's version. */
export type UpdateFeed = {
  /** The newest release's latest-mac.yml. */
  latest: string;
  /** The folder holding a release's files, ending in "/". */
  files: string;
  /** A release's page, for people. */
  page: string;
};

const https = (value: unknown): value is string => typeof value === "string" && /^https:\/\//.test(value);

export function parseBuildInfo(packageJson: string): BuildInfo {
  try {
    const updates = JSON.parse(packageJson)?.kban?.updates;
    if (!https(updates?.latest) || !https(updates.files) || !updates.files.endsWith("/") || !https(updates.page)) return { updates: null };
    return { updates: { latest: updates.latest, files: updates.files, page: updates.page } };
  } catch {
    return { updates: null };
  }
}

/** The feed for a repository's GitHub releases, tagged `<tagPrefix><version>`. */
export function githubFeed(repo: string, tagPrefix: string): UpdateFeed {
  const base = `https://github.com/${repo}/releases`;
  return {
    latest: `${base}/latest/download/latest-mac.yml`,
    files: `${base}/download/${tagPrefix}{version}/`,
    page: `${base}/tag/${tagPrefix}{version}`,
  };
}

/** The feed for a folder holding the newest release's latest-mac.yml, zip and dmg. */
export function folderFeed(url: string): UpdateFeed {
  const base = url.replace(/\/?$/, "/");
  return { latest: `${base}latest-mac.yml`, files: base, page: `${base}kban-{version}-arm64.dmg` };
}
