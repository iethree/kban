import { basename, dirname } from "node:path";
import { ProjectApi } from "@kban/client/api";
import { KEY_RE } from "@kban/shared/keys";
import { DEFAULT_COLUMNS } from "@kban/shared/types";
import { parseProjectRef, projectPath } from "@kban/shared/urls";
import { toShortId } from "@kban/shared/ids";
import { newId } from "@kban/shared/validate";
import { ApiError, NetworkError } from "@kban/client/api";
import type { AddProjectRequest, AddProjectResult, DesktopProject, FolderInfo } from "../ipc/contract";
import type { SqlDatabase } from "./db";
import { ignoreLinkFile, isGitRepo, isTracked, readLinkFile, writeLinkFile, type LinkFile } from "./repo-link";

/** Seals keys at rest. In the app this is Electron's safeStorage, whose secret lives in the macOS Keychain. */
export interface Sealer {
  seal(plain: string): Promise<Uint8Array>;
  open(sealed: Uint8Array): Promise<string>;
}

interface Row {
  id: string;
  origin: string;
  title: string;
  repo_path: string;
  key_sealed: Uint8Array | null;
  settings: string;
  added_at: number;
}

/** A user-facing problem with what they asked for, such as a folder that isn't a repository. */
export class RegistryError extends Error {}

/** The projects this app works on: one kban board per local repository. */
export class ProjectRegistry {
  /** Unsealed keys by project id, read by `unsealKeys` at launch; unsealing is async, but connections ask for keys synchronously. */
  private readonly keys = new Map<string, string>();
  /** `protect` calls in flight, so a board gets one key however often it's asked. */
  private readonly protecting = new Map<string, Promise<boolean>>();
  /** Boards someone else protected (we have no key for them): not asked again until the app restarts. */
  private readonly protectedElsewhere = new Set<string>();

  constructor(
    private readonly db: SqlDatabase,
    private readonly sealer: Sealer,
    /** The server for new projects and bare ids. */
    private readonly defaultOrigin: string,
    /** The name agents use on the board, written to new link files. */
    private readonly agentName = "claude",
  ) {}

  list(): DesktopProject[] {
    const rows = this.db.prepare("SELECT * FROM projects ORDER BY title COLLATE NOCASE").all() as Row[];
    return rows.map(toProject);
  }

  get(id: string): DesktopProject | null {
    const row = this.row(id);
    return row ? toProject(row) : null;
  }

  /** Unseals every stored key. Call once before anything asks for a key. A key that won't unseal counts as none, so the user is asked for it again. */
  async unsealKeys() {
    const rows = this.db.prepare("SELECT id, key_sealed FROM projects WHERE key_sealed IS NOT NULL").all() as Pick<Row, "id" | "key_sealed">[];
    await Promise.all(
      rows.map(async ({ id, key_sealed }) => {
        try {
          this.keys.set(id, await this.sealer.open(key_sealed!));
        } catch (err) {
          console.error(`Couldn't unseal the key for project ${id}:`, err);
        }
      }),
    );
  }

  /** The project's key, unsealed, or null if it has none. */
  key(id: string): string | null {
    return this.keys.get(id) ?? null;
  }

  /** Takes effect at once; a new key is stored once it is sealed. */
  async setKey(id: string, key: string | null) {
    if (!key) {
      this.keys.delete(id);
      this.db.prepare("UPDATE projects SET key_sealed = NULL WHERE id = ?").run(id);
      return;
    }
    this.keys.set(id, key);
    let sealed: Uint8Array;
    try {
      sealed = await this.sealer.seal(key);
    } catch (err) {
      // The key still works until the app quits; it just isn't remembered.
      console.error(`Couldn't seal the key for project ${id}:`, err);
      return;
    }
    // A later setKey wins, even if this one finishes sealing after it.
    if (this.keys.get(id) === key) this.db.prepare("UPDATE projects SET key_sealed = ? WHERE id = ?").run(sealed, id);
  }

  /** What adding this folder would do: is it a repository, and is it linked to a board already? */
  inspect(path: string): FolderInfo {
    const link = readLinkFile(path);
    const existing = (this.db.prepare("SELECT id FROM projects WHERE repo_path = ?").get(path) as { id: string } | undefined)?.id;
    return {
      path,
      name: basename(path),
      isGitRepo: isGitRepo(path),
      link: link ? { project: link.project, hasKey: !!link.key } : null,
      alreadyAdded: !!existing,
    };
  }

  /**
   * Adds a repository and its board. The board comes from the repository's .kban file, from a link
   * the user pasted, or is created with `newTitle`. Afterwards the repository has a .kban file that
   * git ignores, so the CLI there uses the same board.
   */
  async add(request: AddProjectRequest): Promise<{ project: DesktopProject; keyInHistory: boolean }> {
    const { path } = request;
    if (!isGitRepo(path)) throw new RegistryError(`${basename(path)} isn't a git repository.`);
    if (this.db.prepare("SELECT 1 FROM projects WHERE repo_path = ?").get(path)) {
      throw new RegistryError(`${basename(path)} is already in the app.`);
    }

    const link = readLinkFile(path);
    let origin: string;
    let id: string;
    let title: string;
    let key = request.key?.trim() || undefined;
    if (key && !KEY_RE.test(key)) throw new RegistryError("That isn't a project key. Keys are 16 letters and digits.");

    let createdKey = false;
    if (request.newTitle !== undefined) {
      origin = this.defaultOrigin;
      id = toShortId(crypto.randomUUID());
      title = request.newTitle.trim() || basename(path);
      await new ProjectApi({ origin, id }).ops([
        { type: "init", title, description: "", columns: DEFAULT_COLUMNS.map((name) => ({ id: newId(), name })) },
      ]);
    } else {
      const source = request.projectUrl ?? link?.project;
      if (!source) throw new RegistryError("Paste the board's link, or create a new board.");
      const ref = parseProjectRef(source, this.defaultOrigin);
      if (!ref) throw new RegistryError("That doesn't look like a kban project link.");
      ({ origin, id } = ref);
      key ??= request.projectUrl ? undefined : link?.key;
      // Reading the board checks the link and the key, and gives the title.
      title = (await new ProjectApi({ origin, id, key }).board()).project.title || basename(path);
    }
    const alreadyLinked = () => new RegistryError(`The board "${title}" is already linked to another folder in the app.`);
    if (!key) {
      if (this.row(id)) throw alreadyLinked();
      // Every board in the app has a key, so only its holders can add the cards agents here run.
      const made = await protectBoard(origin, id);
      if (made) {
        key = made;
        createdKey = true;
      }
    }
    // Sealed before the checks below, so nothing can add this board between them and the insert.
    const sealed = key ? await this.sealer.seal(key) : null;
    if (this.row(id)) throw alreadyLinked();

    // Keep the folder's own link file when that is what we used; otherwise write one for the CLI.
    const usedLinkFile = !!link && request.projectUrl === undefined && request.newTitle === undefined;
    if (!usedLinkFile) {
      const project = `${origin}${projectPath(id, title)}`;
      writeLinkFile(path, { project, agent: link?.agent ?? this.agentName, ...(key ? { key } : {}) });
    }
    const { tracked } = ignoreLinkFile(path, usedLinkFile ? basename(link.path) : undefined);
    // The key we just made goes into the folder's own link file, unless git tracks that file.
    if (usedLinkFile && createdKey && !tracked) writeLinkKey(link, key!);

    this.db
      .prepare("INSERT INTO projects (id, origin, title, repo_path, key_sealed, added_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, origin, title, path, sealed, Date.now());
    if (key) this.keys.set(id, key);
    return { project: this.get(id)!, keyInHistory: tracked && !!key && !(usedLinkFile && createdKey) };
  }

  /**
   * Protects a project's board if it has no keys yet, for projects added before every board got
   * one: makes a key, stores it, writes it into the repository's .kban file, and lets people
   * without a key only look. Returns true if it made a key; the board's connection, which the
   * server just closed, should then connect again with it.
   */
  protect(id: string): Promise<boolean> {
    const pending = this.protecting.get(id);
    if (pending) return pending;
    const run = this.protectNow(id).finally(() => this.protecting.delete(id));
    this.protecting.set(id, run);
    return run;
  }

  private async protectNow(id: string): Promise<boolean> {
    const row = this.row(id);
    if (!row || this.keys.has(id) || this.protectedElsewhere.has(id)) return false;
    const key = await protectBoard(row.origin, id, (key) => this.setKey(id, key));
    if (!key) {
      this.protectedElsewhere.add(id);
      return false;
    }
    const link = readLinkFile(row.repo_path);
    if (link && !link.key && parseProjectRef(link.project, row.origin)?.id === id && !isTracked(row.repo_path, basename(link.path))) {
      writeLinkKey(link, key);
    }
    return true;
  }

  /** Forgets the project. The board and the repository's .kban file stay as they are. */
  remove(id: string) {
    this.keys.delete(id);
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  /** Keeps the stored title in step with the board's. */
  rename(id: string, title: string) {
    this.db.prepare("UPDATE projects SET title = ? WHERE id = ? AND title != ?").run(title, id, title);
  }

  private row(id: string): Row | undefined {
    return (this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Row | undefined) ?? undefined;
  }
}

/**
 * Gives a board with no keys its first key, and lets people without a key view it but not change
 * it. Returns the key, or null if the board already had keys. `store` runs as soon as the key
 * exists: if a later step fails, the board is protected all the same, and nobody may lose its key.
 */
export async function protectBoard(origin: string, id: string, store?: (key: string) => unknown): Promise<string | null> {
  const open = new ProjectApi({ origin, id });
  if ((await open.access()).protected) return null;
  const { key } = await open.addKey();
  await store?.(key);
  try {
    await new ProjectApi({ origin, id, key }).setAccess("read");
  } catch (err) {
    // Then people without a key can't see the board either, which is safe; the Keys dialog can change it.
    console.error(`Couldn't make board ${id} readable without a key:`, err);
  }
  return key;
}

function writeLinkKey(link: LinkFile & { path: string }, key: string) {
  const { path, ...rest } = link;
  writeLinkFile(dirname(path), { ...rest, key }, basename(path));
}

function toProject(row: Row): DesktopProject {
  return {
    id: row.id,
    origin: row.origin,
    title: row.title,
    repoPath: row.repo_path,
    hasKey: !!row.key_sealed,
    url: `${row.origin}${projectPath(row.id, row.title)}`,
  };
}

/** `registry.add`, with failures turned into messages the window can show. */
export async function addProject(registry: ProjectRegistry, request: AddProjectRequest): Promise<AddProjectResult> {
  try {
    return { ok: true, ...(await registry.add(request)) };
  } catch (err) {
    if (err instanceof RegistryError || err instanceof NetworkError) return { ok: false, error: err.message };
    if (err instanceof ApiError) {
      if (err.code === "key_required" || err.code === "key_invalid") {
        const error = err.code === "key_required" ? "This board needs a key. Paste it below." : "That key doesn't open this board.";
        return { ok: false, error, needsKey: true };
      }
      if (err.status === 404) return { ok: false, error: "There's no board at that link." };
      return { ok: false, error: err.message };
    }
    throw err;
  }
}
