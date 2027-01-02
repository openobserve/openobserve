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

import { DateTime } from "luxon";
import { raw, type I18nText } from "@/types/i18n";
import { formatTimestampInTimezone } from "@/utils/date";
import { timezoneAbbr } from "@/utils/formatters";
import type { FiringLane, FiringMark, FiringSelection } from "./types";

const MINUTE_US = 60_000_000;
const DAY_US = 24 * 60 * MINUTE_US;
const HOUR_MINUTES = 60;
const STEP_MINUTES = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 720];
const STEP_DAYS = [1, 2, 3, 7, 14, 30, 60, 90, 180, 365];

/** Marks closer than this share one drawn mark, so a lane never draws more than its width allows. */
const GROUP_PX = 4;
/** A drag or an edge step never leaves a range narrower than this share of the axis. */
export const MIN_RANGE = 0.01;

/** The axis, microseconds. */
export interface TimelineDomain {
  start: number;
  end: number;
}

/** Marks drawn as one: usually a single mark, more when they fall on the same pixels. */
export interface MarkGroup {
  /** The first mark's id. */
  id: string;
  marks: FiringMark[];
  from: number;
  to: number;
  /** Place on the axis, 0 to 1. */
  x: number;
}

export interface TimelineTick {
  at: number;
  x: number;
  label: string;
}

/** One line of the hover box: equal tips of one lane count together. */
export interface HoverLine {
  lane: string;
  tip: I18nText;
  count: number;
}

export interface HoverContent {
  nearest: FiringMark | null;
  lines: HoverLine[];
  /** Lines left out. */
  more: number;
}

export type RangeEdge = "start" | "end";

/** An axis is at least a minute wide, so a single firing sits in the middle of one. */
export function timelineDomain(start: number, end: number): TimelineDomain {
  if (end - start >= MINUTE_US) return { start, end };
  const middle = (start + Math.max(start, end)) / 2;
  return { start: Math.round(middle - MINUTE_US / 2), end: Math.round(middle + MINUTE_US / 2) };
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export const positionOf = (at: number, { start, end }: TimelineDomain) =>
  clamp((at - start) / (end - start), 0, 1);

export const timeAt = (x: number, { start, end }: TimelineDomain) =>
  Math.round(start + clamp(x, 0, 1) * (end - start));

export const sortedMarks = (marks: readonly FiringMark[]) => [...marks].sort((a, b) => a.at - b.at);

/** Groups sorted marks that would overlap at this width; every group keeps all its marks. */
export function groupMarks(
  sorted: readonly FiringMark[],
  domain: TimelineDomain,
  widthPx: number,
): MarkGroup[] {
  const groups: MarkGroup[] = [];
  for (const mark of sorted) {
    if (mark.at < domain.start || mark.at > domain.end) continue;
    const x = positionOf(mark.at, domain);
    const last = groups[groups.length - 1];
    if (last && (x - last.x) * widthPx < GROUP_PX) {
      last.marks.push(mark);
      last.to = mark.at;
    } else {
      groups.push({ id: mark.id, marks: [mark], from: mark.at, to: mark.at, x });
    }
  }
  return groups;
}

const firstAtOrAfter = (sorted: readonly FiringMark[], at: number) => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle].at < at) low = middle + 1;
    else high = middle;
  }
  return low;
};

/** Equal tips of a lane fold into one line with a count. */
export function hoverLines(lane: string, marks: readonly FiringMark[]): HoverLine[] {
  const counts = new Map<I18nText, number>();
  for (const mark of marks) counts.set(mark.tip, (counts.get(mark.tip) ?? 0) + 1);
  return [...counts].map(([tip, count]) => ({ lane, tip, count }));
}

/** What lies within `tolerance` of a moment, over every lane; each lane's marks must be sorted. */
export function marksNear(
  lanes: readonly Pick<FiringLane, "key" | "marks">[],
  at: number,
  tolerance: number,
  maxLines = 6,
): HoverContent {
  let nearest: FiringMark | null = null;
  const lines: HoverLine[] = [];
  for (const lane of lanes) {
    const near: FiringMark[] = [];
    for (let i = firstAtOrAfter(lane.marks, at - tolerance); i < lane.marks.length; i++) {
      const mark = lane.marks[i];
      if (mark.at > at + tolerance) break;
      near.push(mark);
      if (!nearest || Math.abs(mark.at - at) < Math.abs(nearest.at - at)) nearest = mark;
    }
    lines.push(...hoverLines(lane.key, near));
  }
  return { nearest, lines: lines.slice(0, maxLines), more: Math.max(0, lines.length - maxLines) };
}

// Inside an hour the wall clock and real time advance together, so plain minutes are exact.
const minuteTicks = ({ start, end }: TimelineDomain, zone: string, minutes: number) => {
  const ticks: number[] = [];
  const first =
    DateTime.fromMillis(start / 1000, { zone })
      .startOf("hour")
      .toMillis() * 1000;
  for (let at = first; at <= end; at += minutes * MINUTE_US) if (at >= start) ticks.push(at);
  return ticks;
};

// Hours are read off each local day, so a 23- or 25-hour day keeps its labels on the clock's hours.
const hourTicks = ({ start, end }: TimelineDomain, zone: string, hours: number) => {
  const ticks: number[] = [];
  let day = DateTime.fromMillis(start / 1000, { zone }).startOf("day");
  while (day.toMillis() * 1000 <= end) {
    for (let hour = 0; hour < 24; hour += hours) {
      const at = day.set({ hour }).toMillis() * 1000;
      const previous = ticks[ticks.length - 1] ?? -Infinity;
      if (at >= start && at <= end && at > previous) ticks.push(at);
    }
    day = day.plus({ days: 1 }).startOf("day");
  }
  return ticks;
};

const dayTicks = ({ start, end }: TimelineDomain, zone: string, days: number) => {
  const ticks: number[] = [];
  let day = DateTime.fromMillis(start / 1000, { zone }).startOf("day");
  while (day.toMillis() * 1000 <= end) {
    if (day.toMillis() * 1000 >= start) ticks.push(day.toMillis() * 1000);
    day = day.plus({ days }).startOf("day");
  }
  return ticks;
};

const tickTimes = (domain: TimelineDomain, zone: string, max: number) => {
  const span = domain.end - domain.start;
  const minutes = STEP_MINUTES.find((step) => span / (step * MINUTE_US) <= max);
  if (minutes && minutes < HOUR_MINUTES) return minuteTicks(domain, zone, minutes);
  if (minutes) return hourTicks(domain, zone, minutes / HOUR_MINUTES);
  const days = STEP_DAYS.find((step) => span / (step * DAY_US) <= max);
  return dayTicks(domain, zone, days ?? Math.ceil(span / DAY_US / max));
};

const sameIn = (format: string, a: number, b: number, zone: string) =>
  formatTimestampInTimezone(a, format, zone) === formatTimestampInTimezone(b, format, zone);

const tickFormat = ({ start, end }: TimelineDomain, zone: string, days: boolean) => {
  if (days) return sameIn("YYYY", start, end, zone) ? "MMM D" : "MMM D, YYYY";
  return sameIn("YYYY-MM-DD", start, end, zone) ? "HH:mm" : "MMM D, HH:mm";
};

/** Up to `max` labels on round times of the zone's own clock; both ends when no round time fits. */
export function timelineTicks(domain: TimelineDomain, zone: string, max: number): TimelineTick[] {
  const round = tickTimes(domain, zone, max);
  const times = round.length > 1 ? round : [domain.start, domain.end];
  // A day step can be 23 hours long, and no shorter step is over 12.
  const format = tickFormat(domain, zone, times[1] - times[0] > DAY_US / 2);
  return times.map((at) => ({
    at,
    x: positionOf(at, domain),
    label: formatTimestampInTimezone(at, format, zone),
  }));
}

const zoneName = (us: number, zone: string) => timezoneAbbr(zone, new Date(us / 1000));

/** "Dec 9, 18:24 UTC"; a mark's exact time also has seconds. */
export const timelineMoment = (us: number, zone: string, seconds = false): I18nText =>
  raw(
    `${formatTimestampInTimezone(us, seconds ? "MMM D, HH:mm:ss" : "MMM D, HH:mm", zone)} ${zoneName(us, zone)}`,
  );

/** "Dec 9, 17:01 – 22:06 UTC"; both dates and both zone names show only when they differ. */
export function timelineRange({ start, end }: FiringSelection, zone: string): I18nText {
  const oneDay = sameIn("YYYY-MM-DD", start, end, zone);
  const oneZone = zoneName(start, zone) === zoneName(end, zone);
  const from = formatTimestampInTimezone(start, "MMM D, HH:mm", zone);
  const to = formatTimestampInTimezone(end, oneDay ? "HH:mm" : "MMM D, HH:mm", zone);
  return raw(
    `${oneZone ? from : `${from} ${zoneName(start, zone)}`} – ${to} ${zoneName(end, zone)}`,
  );
}

/** The range between two places on the axis, in either order; null when it is only a click. */
export function rangeBetween(a: number, b: number, domain: TimelineDomain): FiringSelection | null {
  const [from, to] = [clamp(Math.min(a, b), 0, 1), clamp(Math.max(a, b), 0, 1)];
  if (to - from < MIN_RANGE) return null;
  return { start: timeAt(from, domain), end: timeAt(to, domain) };
}

const EDGE_STEPS: Record<string, number> = {
  ArrowLeft: -0.01,
  ArrowDown: -0.01,
  ArrowRight: 0.01,
  ArrowUp: 0.01,
  PageDown: -0.1,
  PageUp: 0.1,
  Home: -1,
  End: 1,
};

/** The range after a key on one of its edges; undefined for another key, null for the whole axis. */
export function moveRangeEdge(
  selection: FiringSelection | null,
  edge: RangeEdge,
  key: string,
  domain: TimelineDomain,
): FiringSelection | null | undefined {
  const step = EDGE_STEPS[key];
  if (step === undefined) return undefined;
  let from = selection ? positionOf(selection.start, domain) : 0;
  let to = selection ? positionOf(selection.end, domain) : 1;
  if (edge === "start") from = clamp(from + step, 0, to - MIN_RANGE);
  else to = clamp(to + step, from + MIN_RANGE, 1);
  if (from <= 0 && to >= 1) return null;
  return { start: timeAt(from, domain), end: timeAt(to, domain) };
}

export interface MarkPlace {
  lane: number;
  group: number;
}

const nearestGroup = (groups: readonly MarkGroup[], x: number) =>
  groups.reduce(
    (best, group, i) => (Math.abs(group.x - x) < Math.abs(groups[best].x - x) ? i : best),
    0,
  );

/** Where an arrow key goes from a mark: along its lane, or to the nearest mark of the next lane. */
export function moveFocus(
  lanes: readonly (readonly MarkGroup[])[],
  { lane, group }: MarkPlace,
  key: string,
): MarkPlace | null {
  const last = lanes[lane].length - 1;
  switch (key) {
    case "ArrowLeft":
      return { lane, group: Math.max(0, group - 1) };
    case "ArrowRight":
      return { lane, group: Math.min(last, group + 1) };
    case "Home":
      return { lane, group: 0 };
    case "End":
      return { lane, group: last };
    case "ArrowUp":
    case "ArrowDown": {
      const step = key === "ArrowUp" ? -1 : 1;
      let next = lane + step;
      while (lanes[next] && !lanes[next].length) next += step;
      if (!lanes[next]) return { lane, group };
      return { lane: next, group: nearestGroup(lanes[next], lanes[lane][group].x) };
    }
    default:
      return null;
  }
}
