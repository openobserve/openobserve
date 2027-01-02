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

import { formatShare } from "@/components/telemetry_advisor/advisorFormat";
import type { SegmentedBarSegment } from "@/lib/data/SegmentedBar/OSegmentedBar.types";
import type { IncidentInsights, IncidentInsightsDays } from "@/services/incidentInsights";
import type { Incident, IncidentAiFilter } from "@/services/incidents";
import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import type { IncidentListLink } from "./insightLinks";

export const INSIGHT_RANGES: readonly IncidentInsightsDays[] = [7, 30, 90];
export const DEFAULT_RANGE: IncidentInsightsDays = 7;
/** The server sends at most this many alerts and clusters. */
export const TOP_GROUPS = 10;
const DAYS_PER_WEEK = 7;

export const parseRange = (value: unknown): IncidentInsightsDays =>
  INSIGHT_RANGES.find((days) => String(days) === value) ?? DEFAULT_RANGE;

/** One part of a whole, as the stacked bars and their legends draw it. */
export interface ShareRow {
  id: string;
  label: I18nText;
  count: number;
  /** Of the whole, 0 to 100. */
  pct: number;
  share: I18nText;
  colour: Pick<SegmentedBarSegment, "variant" | "series">;
  /** Where the row leads; absent when the list has no filter for it. */
  link?: IncidentListLink;
}

interface SharePart {
  id: string;
  label: I18nText;
  count: number;
  colour: ShareRow["colour"];
  link?: IncidentListLink;
}

const ORANGE = 3;
const YELLOW = 12;
const BLUE = 1;

const SEVERITIES: readonly {
  id: Incident["severity"];
  labelKey: I18nKey;
  colour: ShareRow["colour"];
}[] = [
  { id: "P1", labelKey: "alerts.incidents.severityCritical", colour: { variant: "danger" } },
  { id: "P2", labelKey: "alerts.incidents.severityHigh", colour: { series: ORANGE } },
  { id: "P3", labelKey: "alerts.incidents.severityMedium", colour: { series: YELLOW } },
  { id: "P4", labelKey: "alerts.incidents.severityLow", colour: { series: BLUE } },
];

const AI_GROUPS: readonly {
  id: IncidentAiFilter;
  labelKey: I18nKey;
  colour: ShareRow["colour"];
  /** Shown at zero too, so the three outcomes always read together. */
  always?: boolean;
}[] = [
  {
    id: "root_cause",
    labelKey: "alerts.incidents.aiAnalysis.outcome.rootCauseIdentified",
    colour: { variant: "success" },
    always: true,
  },
  {
    id: "inconclusive",
    labelKey: "alerts.incidents.aiAnalysis.outcome.inconclusive",
    colour: { series: YELLOW },
    always: true,
  },
  {
    id: "failed",
    labelKey: "alerts.incidents.aiAnalysis.failed",
    colour: { variant: "danger" },
    always: true,
  },
  {
    id: "running",
    labelKey: "alerts.incidents.aiAnalysis.investigating",
    colour: { variant: "info" },
  },
  {
    id: "not_run",
    labelKey: "alerts.incidents.aiAnalysis.notAnalyzed",
    colour: { variant: "muted" },
  },
];

const toShares = (parts: readonly SharePart[], total: number): ShareRow[] =>
  parts.map((part) => {
    const ratio = total > 0 ? part.count / total : 0;
    return { ...part, pct: ratio * 100, share: shareText(part.count, total) };
  });

/** "31%", or a dash when there is nothing to take a share of. */
export const shareText = (count: number, total: number): I18nText =>
  raw(total <= 0 ? "—" : count === 0 ? "0%" : formatShare(count / total));

export const severityShares = (t: TranslateFn, open: IncidentInsights["open"]): ShareRow[] =>
  toShares(
    SEVERITIES.map(({ id, labelKey, colour }) => ({
      id,
      label: t(labelKey),
      count: open.by_severity[id] ?? 0,
      colour,
      link: { status: "active", severity: id },
    })),
    open.total,
  );

/** What the outcomes leave of the open total, an old report without one, is said to be not recorded. */
export function aiShares(t: TranslateFn, open: IncidentInsights["open"]): ShareRow[] {
  const parts: SharePart[] = AI_GROUPS.map(({ id, labelKey, colour, always }) => ({
    id,
    label: t(labelKey),
    count: open.by_ai[id] ?? 0,
    colour,
    always,
    link: { status: "active" as const, ai: id },
  })).filter((part) => part.always || part.count > 0);
  const counted = parts.reduce((sum, part) => sum + part.count, 0);
  if (open.total > counted) parts.push(notRecorded(t, open.total - counted));
  return toShares(parts, open.total);
}

export function resolvedShares(t: TranslateFn, resolved: IncidentInsights["resolved"]): ShareRow[] {
  const parts: SharePart[] = [
    {
      id: "automatic",
      label: t("alerts.incidents.v8.insights.resolvedAutomatic"),
      count: resolved.automatic,
      colour: { variant: "default" },
    },
    {
      id: "by_person",
      label: t("alerts.incidents.v8.insights.resolvedPerson"),
      count: resolved.by_person,
      colour: { variant: "success" },
    },
  ];
  if (resolved.not_recorded > 0) parts.push(notRecorded(t, resolved.not_recorded));
  return toShares(parts, resolved.total);
}

const notRecorded = (t: TranslateFn, count: number): SharePart => ({
  id: "not_recorded",
  label: t("alerts.incidents.v8.insights.notRecorded"),
  count,
  colour: { variant: "neutral" },
});

/** One column: a UTC day, or the week that starts on it. */
export interface NewIncidentsPoint {
  start: number;
  count: number;
}

export const isWeekly = (days: IncidentInsightsDays) => days === 90;

/** Days as they came, or summed to weeks that end today, so only the oldest week can be short. */
export function newIncidentsPoints(
  days: IncidentInsights["new_per_day"],
  range: IncidentInsightsDays,
): NewIncidentsPoint[] {
  if (!isWeekly(range)) return days.map(({ day_start, count }) => ({ start: day_start, count }));
  const weeks: NewIncidentsPoint[] = [];
  for (let end = days.length; end > 0; end -= DAYS_PER_WEEK) {
    const week = days.slice(Math.max(0, end - DAYS_PER_WEEK), end);
    weeks.unshift({
      start: week[0].day_start,
      count: week.reduce((sum, day) => sum + day.count, 0),
    });
  }
  return weeks;
}
