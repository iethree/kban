/**
 * What scripts/package.ts records about a packaged build, in the `kban` field of the app's
 * package.json. Builds from before it existed, and runs from source, read as unsigned with no link.
 */
export type BuildInfo = {
  /** Signed with a Developer ID. macOS installs updates only into signed apps. */
  signed: boolean;
  /** Where to download a version by hand; "{version}" stands for the version. */
  download: string | null;
};

export function parseBuildInfo(packageJson: string): BuildInfo {
  try {
    const field = JSON.parse(packageJson)?.kban;
    return {
      signed: field?.signed === true,
      download: typeof field?.download === "string" && /^https:\/\//.test(field.download) ? field.download : null,
    };
  } catch {
    return { signed: false, download: null };
  }
}

/** The download link for `version`, or null without a template. */
export function downloadLink(info: BuildInfo, version: string): string | null {
  return info.download ? info.download.replaceAll("{version}", encodeURIComponent(version)) : null;
}
