import { DurableObject } from "cloudflare:workers";
import type { ProjectReport, SiteStats } from "@kban/shared/site-stats";
import { StatsStore } from "./stats-store";

/** The one registry every project reports to. */
export const STATS_ROOM = "all";

/**
 * A single instance that collects usage reports from every ProjectRoom, since
 * Durable Objects can't be listed. It's reached only over RPC from the Worker:
 * projects call report(), and GET /api/stats calls snapshot().
 */
export class StatsRoom extends DurableObject<Env> {
  private store: StatsStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new StatsStore(ctx.storage.sql);
  }

  report(report: ProjectReport): void {
    this.store.report(report, Date.now());
  }

  /** Counts a file uploaded to the media bucket. */
  addMedia(bytes: number): void {
    this.store.addMedia(bytes);
  }

  snapshot(): SiteStats {
    return this.store.snapshot(Date.now());
  }
}

export const statsRoom = (env: Env) => env.STATS.get(env.STATS.idFromName(STATS_ROOM));
