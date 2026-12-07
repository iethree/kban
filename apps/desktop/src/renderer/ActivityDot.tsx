import { RunVisualizer } from "@kban/board-ui/ui";
import type { ProjectActivity } from "./sidebar";

export const DOT_LABEL: Record<Exclude<ProjectActivity, null>, string> = {
  "needs-you": "An agent needs you",
  failed: "An agent failed",
  running: "Agents working",
  unseen: "Finished work you haven't seen",
};

/**
 * A project's agent status in the sidebar (see `projectActivity`): a dot, or while its agents work, the board's
 * dot-matrix equalizer, the same mark a working card wears.
 */
export function ActivityDot({ activity }: { activity: ProjectActivity }) {
  if (!activity) return null;
  return (
    <span className={`desk-project-dot is-${activity}`} role="img" aria-label={DOT_LABEL[activity]} title={DOT_LABEL[activity]}>
      {activity === "running" && <RunVisualizer />}
    </span>
  );
}
