/** Whether a link printed in the terminal may be opened: only web pages, never file:, javascript: or app schemes. */
export function isWebLink(uri: string): boolean {
  return webUrl(uri) !== null;
}

/** The link as a normalised http(s) URL (lower-case scheme, as main's guard expects), or null if it isn't one. */
function webUrl(uri: string): string | null {
  try {
    const url = new URL(uri);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Opens a web link from the terminal in the user's browser. The main window turns `window.open` for http(s)
 * into `shell.openExternal` and denies everything else, so this only has to drop what isn't a web link.
 */
export function openWebLink(uri: string, open: (url: string) => unknown = (url) => window.open(url, "_blank")): boolean {
  const url = webUrl(uri);
  if (!url) return false;
  open(url);
  return true;
}
