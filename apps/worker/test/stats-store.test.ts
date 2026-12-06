import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DAY_MS, SERIES_DAYS, dayOf, formatBytes, rollingActive, type ProjectReport } from "@kban/shared/site-stats";
import { StatsStore, type Sql } from "../src/stats-store";

/** bun:sqlite behind the slice of a Durable Object's SqlStorage the store uses. */
function memorySql(): Sql {
  const db = new Database(":memory:");
  // Like SqlStorage, run the statement right away; toArray() just hands over the rows.
  return {
    exec: (query, ...bindings) => {
      const rows = db.query(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

const NOW = Date.UTC(2026, 11, 6, 15);
const TODAY = dayOf(NOW);

const report = (id: string, over: Partial<ProjectReport> = {}): ProjectReport => ({
  id,
  initialized: true,
  createdAt: NOW - 100 * DAY_MS,
  bytes: 10_000,
  cards: 3,
  documents: 1,
  protected: false,
  days: {},
  ...over,
});

describe("rollingActive", () => {
  test("counts each project once per day its window covers", () => {
    const days = new Map([
      ["a", [10, 11]],
      ["b", [12]],
    ]);
    // Days 10..16 with a 3-day window: a covers 10..13, b covers 12..14.
    expect(rollingActive(days, 10, 16, 3)).toEqual([1, 1, 2, 2, 1, 0, 0]);
  });

  test("activity before the range still counts inside its window", () => {
    expect(rollingActive(new Map([["a", [5]]]), 8, 12, 7)).toEqual([1, 1, 1, 1, 0]);
  });
});

describe("StatsStore", () => {
  test("an empty registry gives zeros and a full series", () => {
    const stats = new StatsStore(memorySql()).snapshot(NOW);
    expect(stats.projects).toBe(0);
    expect(stats.trackingSince).toBeNull();
    expect(stats.series).toHaveLength(SERIES_DAYS);
    expect(stats.series.at(-1)!.day).toBe(TODAY * DAY_MS);
    expect(stats.largest).toEqual([]);
  });

  test("adds up uploaded media", () => {
    const store = new StatsStore(memorySql());
    expect(store.snapshot(NOW)).toMatchObject({ mediaBytes: 0, mediaFiles: 0 });
    store.addMedia(1_500);
    store.addMedia(2_000_000_000);
    store.addMedia(-5);
    expect(store.snapshot(NOW)).toMatchObject({ mediaBytes: 2_000_001_500, mediaFiles: 3 });
  });

  test("counts projects, active projects and edits", () => {
    const store = new StatsStore(memorySql());
    store.report(report("aaaaaaaaaaaa", { days: { [TODAY]: { user: 3, agent: 2, requests: 40 } } }), NOW);
    store.report(report("bbbbbbbbbbbb", { days: { [TODAY - 10]: { user: 1, agent: 0, requests: 5 } } }), NOW);
    store.report(report("cccccccccccc", { createdAt: NOW - 2 * DAY_MS, days: { [TODAY - 40]: { user: 0, agent: 0, requests: 2 } } }), NOW);
    store.report(report("dddddddddddd", { initialized: false, createdAt: 0, cards: 0, documents: 0, days: { [TODAY]: { user: 0, agent: 0, requests: 1 } } }), NOW);

    const stats = store.snapshot(NOW);
    expect(stats.trackingSince).toBe(NOW);
    expect(stats.projects).toBe(3);
    // A room nobody made a project in isn't recorded, nor are its requests.
    expect(stats.emptyRooms).toBe(0);
    expect(stats.emptyRooms7).toBe(0);
    expect(stats.active1).toBe(1);
    expect(stats.active7).toBe(1);
    expect(stats.active30).toBe(2);
    expect(stats.new7).toBe(1);
    expect(stats.new30).toBe(1);
    expect(stats.cards).toBe(9);
    expect(stats.bytes).toBe(30_000);
    expect(stats.userEdits7).toBe(3);
    expect(stats.agentEdits7).toBe(2);
    expect(stats.requests1).toBe(40);
    expect(stats.requests7).toBe(40);

    const last = stats.series.at(-1)!;
    expect(last).toMatchObject({ projects: 3, active7: 1, active30: 2, edits: 5, requests: 40 });
    // c was created two days ago, so the running total steps up then.
    expect(stats.series.at(-3)!.projects).toBe(3);
    expect(stats.series.at(-4)!.projects).toBe(2);
    // b's edit ten days ago kept it in the 7-day count for a week.
    expect(stats.series.at(-11)!.active7).toBe(1);
    expect(stats.series.at(-5)!.active7).toBe(1);
    expect(stats.series.at(-4)!.active7).toBe(0);
  });

  test("reports add up per day and the latest size wins", () => {
    const store = new StatsStore(memorySql());
    store.report(report("aaaaaaaaaaaa", { bytes: 1_000, days: { [TODAY]: { user: 1, agent: 0, requests: 2 } } }), NOW);
    store.report(report("aaaaaaaaaaaa", { bytes: 5_000, days: { [TODAY]: { user: 2, agent: 1, requests: 3 } } }), NOW + 1000);
    const stats = store.snapshot(NOW + 2000);
    expect(stats.projects).toBe(1);
    expect(stats.bytes).toBe(5_000);
    expect(stats.series.at(-1)).toMatchObject({ edits: 4, requests: 5 });
    expect(stats.trackingSince).toBe(NOW);
  });

  test("ranks the largest and busiest projects by a short tag only", () => {
    const store = new StatsStore(memorySql());
    for (let i = 0; i < 7; i++) {
      store.report(report(`${i}`.repeat(16), { bytes: (i + 1) * 1000, days: { [TODAY]: { user: 0, agent: 0, requests: 100 - i * 10 } } }), NOW);
    }
    const stats = store.snapshot(NOW);
    expect(stats.largest.map((p) => p.tag)).toEqual(["66666666", "55555555", "44444444", "33333333", "22222222"]);
    expect(stats.busiest.map((p) => p.tag)).toEqual(["00000000", "11111111", "22222222", "33333333", "44444444"]);
    expect(stats.busiest[0]).toMatchObject({ requests7: 100, bytes: 1000 });
    expect(stats.maxBytes).toBe(7000);
  });

  test("ignores days far outside the present and junk numbers", () => {
    const store = new StatsStore(memorySql());
    store.report(
      report("aaaaaaaaaaaa", {
        bytes: -5,
        days: { [TODAY + 50]: { user: 9, agent: 9, requests: 9 }, [TODAY]: { user: Number.NaN, agent: 1, requests: 1 } },
      }),
      NOW,
    );
    const stats = store.snapshot(NOW);
    expect(stats.bytes).toBe(0);
    expect(stats.series.at(-1)).toMatchObject({ edits: 1, requests: 1 });
  });
});

test("formatBytes", () => {
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(1536)).toBe("1.5 KB");
  expect(formatBytes(50 * 1024 * 1024)).toBe("50 MB");
});
