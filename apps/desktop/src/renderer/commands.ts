/** One prompt library for the desktop, independent of the project on screen. */
const KEY = "kban.commands";

export interface Folder {
  id: string;
  name: string;
}

export interface Command {
  id: string;
  name: string;
  prompt: string;
  folderId: string | null;
  starred: boolean;
}

export interface Library {
  folders: Folder[];
  commands: Command[];
}

function examples(): Library {
  return {
    folders: [],
    commands: [
      {
        id: "review",
        name: "Code review",
        prompt: "Review the current branch's changes for bugs, regressions and missing tests. Report findings with file and line references. Leave the code unchanged.",
        folderId: null,
        starred: false,
      },
      {
        id: "pr",
        name: "Open PR",
        prompt: "Open a pull request for the current branch with a concise summary of the changes and the tests run. Share the link when it's ready.",
        folderId: null,
        starred: false,
      },
    ],
  };
}

const nonempty = (s: unknown): s is string => typeof s === "string" && !!s.trim();

export function loadCommands(storage: Pick<Storage, "getItem">): Library {
  try {
    const saved = JSON.parse(storage.getItem(KEY) ?? "null");
    if (!Array.isArray(saved?.folders) || !Array.isArray(saved.commands)) return examples();
    // Keep valid entries from a damaged library. Orphaned commands go at the top level.
    const ids = new Set<string>();
    const folders: Folder[] = [];
    const commands: Command[] = [];
    for (const f of saved.folders) {
      if (!nonempty(f?.id) || !nonempty(f.name) || ids.has(f.id)) continue;
      ids.add(f.id);
      folders.push({ id: f.id, name: f.name });
    }
    for (const c of saved.commands) {
      if (!nonempty(c?.id) || !nonempty(c.name) || !nonempty(c.prompt) || ids.has(c.id)) continue;
      ids.add(c.id);
      const folderId = folders.some((f) => f.id === c.folderId) ? c.folderId : null;
      commands.push({ id: c.id, name: c.name, prompt: c.prompt, folderId, starred: c.starred === true });
    }
    return { folders, commands };
  } catch {
    return examples();
  }
}

export function saveCommands(storage: Pick<Storage, "setItem">, library: Library) {
  storage.setItem(KEY, JSON.stringify(library));
}

/** Swap visible neighbours without disturbing other folders or commands hidden by the star filter. */
export function swap<T>(items: T[], item: T, neighbour: T): T[] {
  const from = items.indexOf(item);
  const to = items.indexOf(neighbour);
  if (from < 0 || to < 0) return items;
  const next = [...items];
  next[from] = neighbour;
  next[to] = item;
  return next;
}

export function removeFolder(library: Library, id: string): Library {
  return {
    folders: library.folders.filter((f) => f.id !== id),
    commands: library.commands.map((c) => c.folderId === id ? { ...c, folderId: null } : c),
  };
}
