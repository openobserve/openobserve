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

import { zonedMidnight } from "@/utils/oncall";
import { ACTIVITY_CATEGORIES, type ActivityCategory, type ActivityEntry } from "./activityTypes";

export const FEED_FIRST = 40;
export const FEED_STEP = 50;

/** Firings outnumber everything else, so they start folded. */
export const DEFAULT_SHOWN: readonly ActivityCategory[] = ACTIVITY_CATEGORIES.filter(
  (category) => category !== "firings",
);

export interface FeedOptions {
  shown: ReadonlySet<ActivityCategory>;
  newestFirst: boolean;
  /** How many rows to draw. */
  limit: number;
  openFolds: ReadonlySet<string>;
  closedDays: ReadonlySet<number>;
  zone: string;
}

/** A run of firings the filter hides, next to each other in the list. */
export interface FeedFold {
  key: string;
  count: number;
  from: number;
  to: number;
  open: boolean;
}

export type FeedRow =
  | { kind: "entry"; key: string; at: number; entry: ActivityEntry }
  | { kind: "fold"; key: string; at: number; fold: FeedFold };

export interface FeedDay {
  /** The day's first instant, microseconds. */
  start: number;
  keyEvents: number;
  firings: number;
  closed: boolean;
  rows: FeedRow[];
}

export interface ActivityFeed {
  days: FeedDay[];
  /** Entries the filters and opened folds let through, drawn or not. */
  shown: number;
  /** Rows past the limit. */
  hidden: number;
}

export type CategoryCounts = Record<ActivityCategory, number>;

export function categoryCounts(entries: readonly ActivityEntry[]): CategoryCounts {
  const counts: CategoryCounts = { paging: 0, status: 0, notes: 0, ai: 0, firings: 0 };
  for (const entry of entries) counts[entry.category] += 1;
  return counts;
}

/** Splits time-ordered entries by day; the zone is asked once a day, not once an entry. */
function byDay(entries: readonly ActivityEntry[], zone: string) {
  const days: { start: number; entries: ActivityEntry[] }[] = [];
  let end = -Infinity;
  for (const entry of entries) {
    if (entry.at >= end) {
      days.push({ start: zonedMidnight(entry.at, zone), entries: [] });
      end = zonedMidnight(entry.at, zone, 1);
    }
    days[days.length - 1].entries.push(entry);
  }
  return days;
}

const entryRow = (entry: ActivityEntry): FeedRow => ({
  kind: "entry",
  key: entry.id,
  at: entry.at,
  entry,
});

/** One fold row for a run of firings, followed by the firings once it is open. */
function foldRows(run: readonly ActivityEntry[], openFolds: ReadonlySet<string>): FeedRow[] {
  const [first, last] = [run[0], run[run.length - 1]];
  const oldest = first.at <= last.at ? first : last;
  const newest = oldest === first ? last : first;
  // Keyed by its oldest firing, so a new firing or the other order keeps an opened fold open.
  const key = `fold-${oldest.id}`;
  const open = openFolds.has(key);
  const fold = { key, count: run.length, from: oldest.at, to: newest.at, open };
  return [{ kind: "fold", key, at: first.at, fold }, ...(open ? run.map(entryRow) : [])];
}

function dayRows(
  entries: readonly ActivityEntry[],
  shown: ReadonlySet<ActivityCategory>,
  openFolds: ReadonlySet<string>,
): FeedRow[] {
  const rows: FeedRow[] = [];
  let run: ActivityEntry[] = [];
  const endRun = () => {
    if (run.length) for (const row of foldRows(run, openFolds)) rows.push(row);
    run = [];
  };
  for (const entry of entries) {
    if (shown.has(entry.category)) {
      endRun();
      rows.push(entryRow(entry));
    } else if (entry.category === "firings") {
      run.push(entry);
    }
  }
  endRun();
  return rows;
}

/** The list as it is drawn; `entries` must be oldest first. */
export function activityFeed(
  entries: readonly ActivityEntry[],
  { shown, newestFirst, limit, openFolds, closedDays, zone }: FeedOptions,
): ActivityFeed {
  const days = byDay(entries, zone);
  if (newestFirst) days.reverse();

  const feed: ActivityFeed = { days: [], shown: 0, hidden: 0 };
  let left = limit;
  for (const { start, entries: ofDay } of days) {
    const rows = dayRows(newestFirst ? [...ofDay].reverse() : ofDay, shown, openFolds);
    if (!rows.length) continue;
    feed.shown += rows.filter((row) => row.kind === "entry").length;
    const closed = closedDays.has(start);
    const drawn = closed ? [] : rows.slice(0, left);
    if (!closed) {
      left -= drawn.length;
      feed.hidden += rows.length - drawn.length;
      if (!drawn.length) continue;
    } else if (left <= 0) {
      continue;
    }
    const firings = ofDay.filter((entry) => entry.category === "firings").length;
    feed.days.push({
      start,
      keyEvents: ofDay.filter((entry) => entry.category !== "firings" && shown.has(entry.category))
        .length,
      firings,
      closed,
      rows: drawn,
    });
  }
  return feed;
}
