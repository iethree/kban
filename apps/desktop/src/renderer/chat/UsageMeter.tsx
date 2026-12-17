import { useEffect } from "react";
import { contextPercent, formatTokens, type ContextUsage } from "../../ipc/usage";
import { UsageMeter, type UsageRow } from "../UsageGrid";

/**
 * A dot grid in the chat header for how full the session's context is. Hover or focus it for the tokens.
 * The plan's 5-hour and weekly limits are account-wide, so they're in the title bar (PlanUsageMeter).
 * `costUsd` adds what the session has spent under the tokens, for sessions that show it nowhere else.
 */
export function ContextMeter({ context, costUsd }: { context: ContextUsage | null; costUsd?: number }) {
  const row = contextRow(useKnownWindow(context));
  return <UsageMeter percent={row.percent} groups={[{ rows: [row] }]} note={costUsd ? `$${costUsd.toFixed(2)} spent` : undefined} />;
}

function contextRow(ctx: ContextUsage | null): UsageRow {
  const percent = contextPercent(ctx);
  const detail = !ctx ? "Fills as the chat goes on" : ctx.max ? `${formatTokens(ctx.used)} of ${formatTokens(ctx.max)} tokens` : `${formatTokens(ctx.used)} tokens`;
  return { label: "Context", percent, detail };
}

/**
 * A saved session's messages say which model it used but not how big its window is; a finished turn
 * does. Windows are remembered per model so reopened sessions can show a percentage too.
 */
function useKnownWindow(context: ContextUsage | null): ContextUsage | null {
  const key = context?.model ? `kban.contextWindow.${context.model}` : null;
  useEffect(() => {
    if (key && context?.max) localStorage.setItem(key, String(context.max));
  }, [key, context?.max]);
  if (!context || context.max || !key) return context;
  const known = Number(localStorage.getItem(key));
  return known > 0 ? { ...context, max: known } : context;
}
