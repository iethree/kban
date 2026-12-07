import { existsSync } from "node:fs";
import type { Doc } from "@kban/shared/types";
import { doneColumnOf } from "@kban/shared/workflow";
import type { WorktreeView } from "../../ipc/worktrees";
import type { TrackedWorktree } from "./store";
import { hasWork, type Found } from "./worktrees";

/** Names a found worktree for the renderer: by branch for a card's, else by folder. */
export function worktreeId(f: Pick<Found, "kind" | "branch" | "path">): string {
  return f.kind === "card" && f.branch ? `branch:${f.branch}` : `path:${f.path}`;
}

/** The card a worktree is for, as the board has it now; null for a stray or a folder. */
export function cardOf(f: Pick<Found, "cardNumber">, doc: Doc | null): WorktreeView["card"] {
  if (f.cardNumber === null) return null;
  if (!doc?.initialized) return { number: f.cardNumber, id: null, title: null, state: "unknown" };
  const card = Object.values(doc.cards).find((c) => c.number === f.cardNumber);
  if (!card) return { number: f.cardNumber, id: null, title: null, state: "deleted" };
  const done = doneColumnOf(doc.columns)?.cardIds.includes(card.id);
  return { number: card.number, id: card.id, title: card.title, state: done ? "done" : "open" };
}

/** Why cleaning up leaves it, or null when it would be removed. */
export function keptBecause(f: Found, inUse: boolean): string | null {
  if (inUse) return "A worker is using it.";
  if (f.elsewhere) return "It's checked out outside the app's worktrees, so the app leaves it alone.";
  if (f.kind === "folder" && f.dirty) return "It holds files git doesn't know about any more.";
  const held = [
    f.commits ? `${f.commits} commit${f.commits === 1 ? "" : "s"} that ${f.commits === 1 ? "hasn't" : "haven't"} landed` : "",
    f.dirty ? "uncommitted changes" : "",
  ].filter(Boolean);
  return held.length ? `It has ${held.join(" and ")}.` : null;
}

/** What the worktrees list shows for one thing `Worktrees.inventory` found. */
export function describeWorktree(f: Found, ctx: { doc: Doc | null; tracked: TrackedWorktree[]; inUse: boolean }): WorktreeView {
  const record = f.branch ? ctx.tracked.find((t) => t.branch === f.branch) : undefined;
  const why = keptBecause(f, ctx.inUse);
  return {
    id: worktreeId(f),
    kind: f.kind,
    path: f.path,
    onDisk: f.checkedOut || (f.kind === "folder" && existsSync(f.path)),
    branch: f.branch,
    target: record?.target ?? null,
    card: cardOf(f, ctx.doc),
    commits: f.commits,
    dirty: f.dirty,
    inUse: ctx.inUse,
    createdAt: record?.createdAt ?? null,
    lastUsedAt: record?.lastUsedAt ?? null,
    landedAt: record?.landedAt ?? null,
    removable: !ctx.inUse && !f.elsewhere && !hasWork(f),
    keptBecause: why,
    deletable: !ctx.inUse && !f.elsewhere && hasWork(f),
  };
}
