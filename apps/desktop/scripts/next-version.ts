// The version for the next desktop release. CI runs this on every merge to main that touches the app
// (.github/workflows/desktop-build.yml) and tags the release desktop-v<version>.
//
// The patch number is bumped from the newest desktop-v* tag. package.json's version is the floor:
// raise it there to start a new minor or major series (e.g. 0.2.0), and the next release uses it as is.
//
//   bun scripts/next-version.ts        prints e.g. 0.1.7 (reads git tags; run from apps/desktop)

export const TAG_PREFIX = "desktop-v";

type Version = [number, number, number];

export function parseVersion(text: string): Version | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

const compare = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** The next release after the given tags (any names; only desktop-v<x.y.z> count), never below `floor`. */
export function nextVersion(floor: string, tags: string[]): string {
  const base = parseVersion(floor);
  if (!base) throw new Error(`package.json version "${floor}" isn't x.y.z`);
  const released = tags
    .filter((t) => t.startsWith(TAG_PREFIX))
    .map((t) => parseVersion(t.slice(TAG_PREFIX.length)))
    .filter((v): v is Version => v !== null)
    .sort(compare)
    .at(-1);
  if (!released || compare(base, released) > 0) return base.join(".");
  return [released[0], released[1], released[2] + 1].join(".");
}

if (import.meta.main) {
  const pkg = await Bun.file(new URL("../package.json", import.meta.url)).json();
  const tags = (await Bun.$`git tag --list ${TAG_PREFIX + "*"}`.text()).split("\n").filter(Boolean);
  console.log(nextVersion(pkg.version, tags));
}
