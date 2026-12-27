import { existsSync } from "node:fs";
import { basename } from "node:path";
import { ProjectApi } from "@kban/client/api";
import { KEY_RE } from "@kban/shared/keys";
import { DEFAULT_COLUMNS } from "@kban/shared/types";
import { parseProjectRef, projectPath } from "@kban/shared/urls";
import { toShortId } from "@kban/shared/ids";
import { newId } from "@kban/shared/validate";
import { ApiError, NetworkError } from "@kban/client/api";
import type { AddProjectRequest, AddProjectResult, DesktopProject, FolderInfo } from "../ipc/contract";
import type { SqlDatabase } from "./db";
import { ignoreLinkFile, isGitRepo, LINK_FILE, readLinkFile, writeLinkFile, writeLinkKey, type LinkFile } from "./repo-link";

/**
 * Opens keys sealed by older versions of the app, which kept them in the database. In the app this
 * is Electron's safeStorage, whose secret lives in the macOS Keychain.
 */
export interface Sealer {
  open(sealed: Uint8Array): Promise<string>;
}

/** What `exportKeys` did with the keys an older version of the app kept in its database, by project id. */
export interface KeyExport {
  /** Written to the repository's link file (or already there) and cleared from the database. */
  exported: string[];
  /** The link file has a different key, or links to another board: the file is left as it is, and the database keeps its key. */
  conflicts: string[];
  /** The repository's folder is gone: the database keeps the key, for a later launch to export. */
  missing: string[];
  /** The key couldn't be unsealed, written or read back: the database keeps it, for a later launch to try again. */
  failed: string[];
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
  /**
   * Keys by project id that live only until the app quits, because they couldn't be written to the
   * repository's link file (its folder is gone, or the file links to another board). Every other key
   * is read from the link file, which is where keys are kept.
   */
  private readonly keys = new Map<string, string>();
  /** `protect` calls in flight, so a board gets one key however often it's asked. */
  private readonly protecting = new Map<string, Promise<boolean>>();
  /** Boards someone else protected (we have no key for them): not asked again until the app restarts. */
  private readonly protectedElsewhere = new Set<string>();

  constructor(
    private readonly db: SqlDatabase,
    /** Opens keys left in the database by older versions of the app, for `exportKeys`. */
    private readonly sealer: Sealer,
    /** The server for new projects and bare ids. */
    private readonly defaultOrigin: string,
    /** The name agents use on the board, written to new link files. */
    private readonly agentName = "claude",
  ) {}

  list(): DesktopProject[] {
    const rows = this.db.prepare("SELECT * FROM projects ORDER BY title COLLATE NOCASE").all() as Row[];
    return rows.map((row) => this.toProject(row));
  }

  get(id: string): DesktopProject | null {
    const row = this.row(id);
    return row ? this.toProject(row) : null;
  }

  /**
   * Moves the keys older versions of the app kept in the database (sealed) into each repository's
   * link file, where keys are kept now. Call once at launch, before anything asks for a key.
   *
   * A key is cleared from the database only once it has been written and read back. A link file
   * with a different key, or one that links to another board, is left as it is and reported. A key
   * whose folder is gone, or that couldn't be written, stays in the database for a later launch and
   * works until the app quits. Running it again only retries the keys still in the database.
   */
  async exportKeys(): Promise<KeyExport> {
    const result: KeyExport = { exported: [], conflicts: [], missing: [], failed: [] };
    const rows = this.db.prepare("SELECT * FROM projects WHERE key_sealed IS NOT NULL").all() as Row[];
    for (const row of rows) {
      const { id } = row;
      let key: string;
      try {
        key = await this.sealer.open(row.key_sealed!);
      } catch (err) {
        console.error(`kban: couldn't unseal the stored key for project ${id}:`, err);
        result.failed.push(id);
        continue;
      }
      if (!existsSync(row.repo_path)) {
        console.warn(`kban: the folder of project ${id} is gone (${row.repo_path}); its key stays in the app's database until it's back.`);
        this.keys.set(id, key);
        result.missing.push(id);
        continue;
      }
      const link = readLinkFile(row.repo_path);
      if (link && !this.linksTo(link, row)) {
        console.warn(`kban: ${link.path} links to another board than project ${id}; its key stays in the app's database.`);
        this.keys.set(id, key);
        result.conflicts.push(id);
        continue;
      }
      if (link?.key && link.key !== key) {
        // The file wins: it's what the CLI in that repository uses, and the app reads keys from it now.
        console.warn(`kban: ${link.path} has a different key than the one the app stored for project ${id}; keeping the file's key, and the stored one stays in the app's database.`);
        result.conflicts.push(id);
        continue;
      }
      try {
        if (link?.key === key) this.warnIfTracked(row.repo_path, basename(link.path), ignoreLinkFile(row.repo_path, basename(link.path)));
        else this.writeKey(row, key);
      } catch (err) {
        console.error(`kban: couldn't write the key for project ${id} to its link file:`, err);
      }
      if (this.fileKey(row) === key) {
        this.db.prepare("UPDATE projects SET key_sealed = NULL WHERE id = ?").run(id);
        result.exported.push(id);
      } else {
        this.keys.set(id, key);
        result.failed.push(id);
      }
    }
    return result;
  }

  /** The project's key, or null if it has none: from the repository's link file, unless the key couldn't be written there. */
  key(id: string): string | null {
    const kept = this.keys.get(id);
    if (kept) return kept;
    const row = this.row(id);
    return row ? this.fileKey(row) : null;
  }

  /**
   * Writes the project's key into the repository's link file, making the file if there is none, or
   * removes the key the app uses when `key` is null. A key that can't be written still works until
   * the app quits.
   */
  setKey(id: string, key: string | null) {
    const row = this.row(id);
    if (!row) return;
    // No key is kept in the database any more, so one left there by an older version can't come back.
    this.db.prepare("UPDATE projects SET key_sealed = NULL WHERE id = ?").run(id);
    if (!key) {
      // Only the key in use goes: one kept until quitting, or else the file's.
      if (this.keys.delete(id)) return;
      const link = readLinkFile(row.repo_path);
      if (link?.key && this.linksTo(link, row)) {
        try {
          writeLinkKey(link, null);
        } catch (err) {
          console.error(`kban: couldn't remove the key from ${link.path}:`, err);
        }
      }
      return;
    }
    try {
      this.writeKey(row, key);
      this.keys.delete(id);
    } catch (err) {
      // The key still works until the app quits; it just isn't remembered.
      console.error(`kban: couldn't write the key for project ${id} to its link file:`, err);
      this.keys.set(id, key);
    }
  }

  /** The key in the repository's link file, if the file links to this project's board. */
  private fileKey(row: Row): string | null {
    const link = readLinkFile(row.repo_path);
    return link?.key && this.linksTo(link, row) ? link.key : null;
  }

  private linksTo(link: LinkFile, row: Row): boolean {
    return parseProjectRef(link.project, row.origin)?.id === row.id;
  }

  /**
   * Writes `key` into the repository's link file, or makes a link file for the project if there is
   * none. Throws if the folder is gone or its link file links to another board.
   */
  private writeKey(row: Row, key: string) {
    if (!existsSync(row.repo_path)) throw new Error(`The folder ${row.repo_path} is gone.`);
    const link = readLinkFile(row.repo_path);
    if (link && !this.linksTo(link, row)) throw new Error(`${link.path} links to another board.`);
    if (link) {
      this.warnIfTracked(row.repo_path, basename(link.path), writeLinkKey(link, key));
      return;
    }
    const tracked = ignoreLinkFile(row.repo_path);
    writeLinkFile(row.repo_path, { project: `${row.origin}${projectPath(row.id, row.title)}`, agent: this.agentName, key });
    this.warnIfTracked(row.repo_path, LINK_FILE, tracked);
  }

  private warnIfTracked(dir: string, name: string, { tracked }: { tracked: boolean }) {
    if (tracked) console.warn(`kban: git tracks ${dir}/${name}, which holds the board's key. Run "git rm --cached ${name}" there, and make a new key.`);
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
      if (made) key = made;
    }
    if (this.row(id)) throw alreadyLinked();

    // The key lives in the link file. Keep the folder's own link file when that is what we used,
    // adding the key if it lacks it; otherwise write one for the CLI.
    const usedLinkFile = !!link && request.projectUrl === undefined && request.newTitle === undefined;
    const { tracked } = ignoreLinkFile(path, usedLinkFile ? basename(link.path) : undefined);
    if (!usedLinkFile) {
      const project = `${origin}${projectPath(id, title)}`;
      writeLinkFile(path, { project, agent: link?.agent ?? this.agentName, ...(key ? { key } : {}) });
    } else if (key && link.key !== key) {
      writeLinkKey(link, key);
    }
    if (tracked && key) this.warnIfTracked(path, usedLinkFile ? basename(link.path) : LINK_FILE, { tracked });

    this.db.prepare("INSERT INTO projects (id, origin, title, repo_path, key_sealed, added_at) VALUES (?, ?, ?, ?, NULL, ?)").run(id, origin, title, path, Date.now());
    return { project: this.get(id)!, keyInHistory: tracked && !!key };
  }

  /**
   * Protects a project's board if it has no keys yet, for projects added before every board got
   * one: makes a key, writes it into the repository's .kban file, and lets people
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
    if (!row || this.key(id) || this.protectedElsewhere.has(id)) return false;
    // The key is written into the repository's link file as soon as it exists.
    const key = await protectBoard(row.origin, id, (key) => this.setKey(id, key));
    if (!key) {
      this.protectedElsewhere.add(id);
      return false;
    }
    return true;
  }

  /** Forgets the project. The board and the repository's .kban file, key and all, stay as they are. */
  remove(id: string) {
    this.keys.delete(id);
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  /** Keeps the stored title in step with the board's. */
  rename(id: string, title: string) {
    this.db.prepare("UPDATE projects SET title = ? WHERE id = ? AND title != ?").run(title, id, title);
  }

  private toProject(row: Row): DesktopProject {
    return {
      id: row.id,
      origin: row.origin,
      title: row.title,
      repoPath: row.repo_path,
      hasKey: this.key(row.id) !== null,
      url: `${row.origin}${projectPath(row.id, row.title)}`,
    };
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
