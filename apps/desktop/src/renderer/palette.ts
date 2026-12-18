import type { Card } from "@kban/shared/types";
import type { DesktopProject } from "../ipc/contract";
import type { Command } from "./commands";
import { PANES, type Pane } from "./panes";

export type PaletteAction = { label: string } & (
  | { kind: "Project"; id: string | null }
  | { kind: "Pane"; id: Pane }
  | { kind: "Settings" }
  | { kind: "Command"; command: Command }
  | { kind: "Card"; id: string; number: number }
);

export function paletteActions(
  projects: Pick<DesktopProject, "id" | "title">[],
  project?: {
    panes: Record<Pane, { label: string }>;
    commands: Command[];
    cards: Pick<Card, "id" | "number" | "title">[];
  },
): PaletteAction[] {
  const actions: PaletteAction[] = [];
  for (const p of projects) actions.push({ kind: "Project", id: p.id, label: p.title });
  if (projects.length) actions.push({ kind: "Project", id: null, label: "All projects" });
  if (project) {
    for (const id of PANES) actions.push({ kind: "Pane", id, label: project.panes[id].label });
  }
  actions.push({ kind: "Settings", label: "Open settings" });
  if (project) {
    for (const command of project.commands) actions.push({ kind: "Command", command, label: command.name });
    for (const card of project.cards) {
      actions.push({ kind: "Card", id: card.id, number: card.number, label: card.title || "Untitled" });
    }
  }
  return actions;
}

// Lower is better. Prefer whole names, then prefixes and substrings, then tighter subsequences.
function rank(text: string, query: string): number {
  if (text === query) return 0;
  if (text.startsWith(query)) return 1;
  if (text.includes(query)) return 2;
  let end = 0;
  for (const char of query) {
    const at = text.indexOf(char, end);
    if (at < 0) return Infinity;
    end = at + char.length;
  }
  return 3 + (end - query.length) / end;
}

export function searchPalette(actions: PaletteAction[], query: string): PaletteAction[] {
  const q = query.trim().toLowerCase();
  if (!q) return actions;
  // An explicit # restricts results to cards. Bare digits also match names.
  const byNumber = /^#\d*$/.test(q);
  const number = byNumber ? q.slice(1) : q;
  const hits: { action: PaletteAction; score: number }[] = [];
  for (const action of actions) {
    let score = byNumber ? Infinity : rank(action.label.toLowerCase(), q);
    if (action.kind === "Card" && String(action.number).startsWith(number)) {
      score = String(action.number) === number ? -2 : -1;
    }
    // Category names and familiar alternatives also work, e.g. "chat" for Agents.
    if (action.kind.toLowerCase().startsWith(q)) score = Math.min(score, 1.5);
    if (action.kind === "Pane") score = Math.min(score, rank(action.id, q));
    if (Number.isFinite(score)) hits.push({ action, score });
  }
  return hits.sort((a, b) => a.score - b.score).map((hit) => hit.action);
}
