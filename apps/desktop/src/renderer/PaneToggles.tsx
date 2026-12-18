import { Bot, CodeXml, Command, GitPullRequest, SquareKanban, SquareTerminal } from "lucide-react";
import type { Pane, Panes } from "./panes";

// Same order as the View menu's ⌃⌘1–6 shortcuts.
const PANE_BUTTONS = [
  { pane: "board", label: "the board", icon: SquareKanban },
  { pane: "chat", label: "agents", icon: Bot },
  { pane: "terminal", label: "the terminal", icon: SquareTerminal },
  { pane: "code", label: "the code", icon: CodeXml },
  { pane: "github", label: "GitHub pull requests", icon: GitPullRequest },
  { pane: "commands", label: "commands", icon: Command },
] as const;

export function PaneToggles({ panes, showPane }: { panes: Panes; showPane: (pane: Pane, open: boolean) => void }) {
  return (
    <div className="desk-pane-toggles" role="group" aria-label="Panes">
      {PANE_BUTTONS.map(({ pane, label, icon: Icon }, index) => {
        const open = panes[pane];
        const tooltip = `${open ? "Hide" : "Show"} ${label} (⌃⌘${index + 1})`;
        return (
          <button
            key={pane}
            type="button"
            className={`btn btn-sm btn-ghost${open ? " is-active" : ""}`}
            onClick={() => showPane(pane, !open)}
            aria-pressed={open}
            aria-label={tooltip}
            data-tooltip={tooltip}
          >
            <Icon size={14} />
          </button>
        );
      })}
    </div>
  );
}
