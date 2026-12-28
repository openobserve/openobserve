// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest";
import { raw } from "@/types/i18n";
import {
  activityFeed,
  categoryCounts,
  DEFAULT_SHOWN,
  type FeedOptions,
  type FeedRow,
} from "./activityFeed";
import { ACTIVITY_CATEGORIES, type ActivityCategory, type ActivityEntry } from "./activityTypes";

const at = (iso: string) => Date.parse(iso) * 1000;
const entry = (id: string, iso: string, category: ActivityCategory): ActivityEntry => ({
  id,
  at: at(iso),
  category,
  look: category === "firings" ? "firing" : "card",
  tone: "neutral",
  icon: "circle",
  title: raw(id),
});
const options = (over: Partial<FeedOptions> = {}): FeedOptions => ({
  shown: new Set(DEFAULT_SHOWN),
  newestFirst: true,
  limit: 40,
  openFolds: new Set(),
  closedDays: new Set(),
  zone: "UTC",
  ...over,
});
const keys = (rows: FeedRow[]) => rows.map((row) => row.key);

const entries = [
  entry("opened", "2026-12-09T16:03:00Z", "status"),
  entry("f1", "2026-12-09T17:03:00Z", "firings"),
  entry("note", "2026-12-09T17:30:00Z", "notes"),
  entry("f2", "2026-12-09T18:24:00Z", "firings"),
  entry("f3", "2026-12-09T23:40:00Z", "firings"),
  entry("f4", "2026-12-10T11:21:00Z", "firings"),
];

describe("activityFeed", () => {
  it("counts every category", () => {
    expect(categoryCounts(entries)).toEqual({ paging: 0, status: 1, notes: 1, ai: 0, firings: 4 });
  });

  it("puts the newest day and entry first and folds neighbouring firings", () => {
    const { days, shown } = activityFeed(entries, options());
    expect(days.map((day) => [day.start, day.keyEvents, day.firings])).toEqual([
      [at("2026-12-10T00:00:00Z"), 0, 1],
      [at("2026-12-09T00:00:00Z"), 2, 3],
    ]);
    expect(keys(days[1].rows)).toEqual(["fold-f2", "note", "fold-f1", "opened"]);
    expect(days[1].rows[0]).toMatchObject({
      at: at("2026-12-09T23:40:00Z"),
      fold: { count: 2, from: at("2026-12-09T18:24:00Z"), to: at("2026-12-09T23:40:00Z") },
    });
    expect(shown).toBe(2);
  });

  it("splits days at midnight in the reader's zone", () => {
    const { days } = activityFeed(entries, options({ zone: "Asia/Kolkata" }));
    expect(days.map((day) => [day.start, day.firings])).toEqual([
      [at("2026-12-09T18:30:00Z"), 2],
      [at("2026-12-08T18:30:00Z"), 2],
    ]);
  });

  it("keeps an opened fold open when the order turns or a newer firing joins it", () => {
    const openFolds = new Set(["fold-f2"]);
    const newest = activityFeed(entries, options({ openFolds }));
    expect(keys(newest.days[1].rows).slice(0, 3)).toEqual(["fold-f2", "f3", "f2"]);
    expect(newest.shown).toBe(4);

    const oldest = activityFeed(entries, options({ openFolds, newestFirst: false }));
    expect(keys(oldest.days[0].rows)).toEqual(["opened", "fold-f1", "note", "fold-f2", "f2", "f3"]);
  });

  it("lists firings one by one when their filter is on, and drops days nothing is left of", () => {
    const all = activityFeed(entries, options({ shown: new Set(ACTIVITY_CATEGORIES) }));
    expect(keys(all.days[1].rows)).toEqual(["f3", "f2", "note", "f1", "opened"]);

    const quiet = entries.filter(({ category }) => category !== "firings");
    expect(activityFeed(quiet, options({ shown: new Set(["ai"]) })).days).toEqual([]);
  });

  it("keeps a closed day's header and spends no rows on it", () => {
    const closedDays = new Set([at("2026-12-10T00:00:00Z")]);
    const feed = activityFeed(entries, options({ closedDays, limit: 4 }));
    expect(feed.days.map((day) => [day.closed, day.rows.length])).toEqual([
      [true, 0],
      [false, 4],
    ]);
    expect(feed.hidden).toBe(0);
  });

  it("says how many rows the limit left out", () => {
    const feed = activityFeed(entries, options({ limit: 2 }));
    expect(feed.days.flatMap((day) => keys(day.rows))).toEqual(["fold-f4", "fold-f2"]);
    expect(feed.hidden).toBe(3);
  });

  it("folds thousands of firings into one row", () => {
    const start = at("2026-12-09T00:00:00Z");
    const many = Array.from({ length: 20_000 }, (_, index) => ({
      ...entry(`f${index}`, "2026-12-09T00:00:00Z", "firings"),
      at: start + index * 1_000_000,
    }));
    const { days } = activityFeed(many, options());
    expect(days).toHaveLength(1);
    expect(days[0].rows).toHaveLength(1);
    expect(days[0].rows[0]).toMatchObject({ fold: { count: 20_000 } });
  });
});
