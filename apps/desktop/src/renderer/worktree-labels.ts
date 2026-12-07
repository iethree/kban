import type { WorktreeView } from "../ipc/worktrees";

/** The row's name: its card, or what kind of leftover it is. */
export function worktreeTitle(w: WorktreeView): string {
  if (w.card) return w.card.title ? `#${w.card.number} ${w.card.title}` : `#${w.card.number}`;
  if (w.kind === "stray") return w.branch ? `Worktree on ${w.branch}` : "Detached worktree";
  return "Folder git doesn't know";
}

export type Tone = "busy" | "warn" | "ok" | "muted";

/** Short tags for the row: whether it's in use, its card's state, and what it holds. */
export function worktreeTags(w: WorktreeView): { label: string; tone: Tone }[] {
  const tags: { label: string; tone: Tone }[] = [];
  if (w.inUse) tags.push({ label: "In use", tone: "busy" });
  if (w.card?.state === "open") tags.push({ label: "Card open", tone: "muted" });
  if (w.card?.state === "done") tags.push({ label: "Card done", tone: "muted" });
  if (w.card?.state === "deleted") tags.push({ label: "Card deleted", tone: "muted" });
  if (w.kind !== "card") tags.push({ label: w.kind === "stray" ? "Stray" : "Orphan folder", tone: "muted" });
  if (w.kind === "card" && !w.onDisk) tags.push({ label: "Branch only", tone: "muted" });
  if (w.commits) tags.push({ label: `${w.commits} unlanded commit${w.commits === 1 ? "" : "s"}`, tone: "warn" });
  if (w.dirty) tags.push({ label: w.kind === "folder" ? "Has files" : "Uncommitted changes", tone: "warn" });
  if (w.landedAt) tags.push({ label: "Landed", tone: "ok" });
  else if (!w.commits && !w.dirty) tags.push({ label: "Nothing unlanded", tone: "ok" });
  return tags;
}

/** "just now", "5 min ago", "3 h ago", "2 days ago", then a date. */
export function ago(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  const days = Math.round(s / 86_400);
  if (days < 14) return `${days} day${days === 1 ? "" : "s"} ago`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** What a clean-up did, in a sentence. */
export function cleanUpSummary(r: { removed: string[]; kept: { id: string; reason: string }[] }): string {
  const removed = r.removed.length ? `Removed ${r.removed.length}.` : "Nothing to remove.";
  const kept = r.kept.length ? ` Kept ${r.kept.length}: ${[...new Set(r.kept.map((k) => k.reason))].join(" ")}` : "";
  return removed + kept;
}
