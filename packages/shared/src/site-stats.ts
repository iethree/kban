/**
 * Site-wide usage numbers for the public /stats page. Projects report to one
 * registry (see apps/worker/src/stats-room.ts); nothing here names a project
 * or carries its link.
 */

export const DAY_MS = 86_400_000;

/** Days since the Unix epoch, in UTC. */
export const dayOf = (ms: number) => Math.floor(ms / DAY_MS);

/** Days of history the charts show. */
export const SERIES_DAYS = 90;

/** What one project has done on one day since its last report. */
export interface DayCounts {
  /** Edits made in the browser or desktop app. */
  user: number;
  /** Edits made over the HTTP API (agents, the CLI, scripts). */
  agent: number;
  /** HTTP requests and WebSocket messages that reached the project. */
  requests: number;
}

/** Sent by a project to the registry, at most every few minutes while it's in use. */
export interface ProjectReport {
  /** The project's Durable Object id. It can't be turned back into the project's link. */
  id: string;
  initialized: boolean;
  createdAt: number;
  bytes: number;
  cards: number;
  documents: number;
  protected: boolean;
  /** Counts since the last report, keyed by dayOf(). */
  days: Record<number, DayCounts>;
}

export interface SeriesPoint {
  /** Start of the day (UTC), in ms. */
  day: number;
  projects: number;
  active7: number;
  active30: number;
  created: number;
  edits: number;
  requests: number;
}

/** One project in a top-N list, identified only by a short tag. */
export interface ProjectRank {
  tag: string;
  bytes: number;
  cards: number;
  documents: number;
  edits7: number;
  requests7: number;
  protected: boolean;
}

export interface SiteStats {
  generatedAt: number;
  /** When the registry first heard from a project; earlier activity isn't counted. */
  trackingSince: number | null;
  projects: number;
  active1: number;
  active7: number;
  active30: number;
  new7: number;
  new30: number;
  /** Projects that were opened but never set up (a visit to a fresh link). */
  emptyRooms: number;
  emptyRooms7: number;
  protected: number;
  cards: number;
  documents: number;
  /** Storage across every project that has reported, in bytes. */
  bytes: number;
  maxBytes: number;
  /** Images and videos in the media bucket, in bytes, and how many files. */
  mediaBytes: number;
  mediaFiles: number;
  userEdits7: number;
  agentEdits7: number;
  requests1: number;
  requests7: number;
  series: SeriesPoint[];
  largest: ProjectRank[];
  busiest: ProjectRank[];
}

/**
 * For each day in [first, last], how many projects had activity in the
 * `window` days ending that day. `activeDays` maps a project to the days
 * (dayOf) it was active.
 */
export function rollingActive(activeDays: Map<string, number[]>, first: number, last: number, window: number): number[] {
  const counts = new Array<number>(Math.max(0, last - first + 1)).fill(0);
  for (const days of activeDays.values()) {
    const covered = new Set<number>();
    for (const d of days) {
      for (let k = Math.max(d, first); k <= Math.min(d + window - 1, last); k++) covered.add(k);
    }
    for (const k of covered) counts[k - first]!++;
  }
  return counts;
}

/** 1.2 KB, 3.4 MB, … */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 ? Math.round(n) : n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}
