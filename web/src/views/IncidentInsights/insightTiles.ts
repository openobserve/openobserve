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

import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import type { IncidentInsights, IncidentInsightsDays } from "@/services/incidentInsights";
import type { DeliveryAnalytics } from "@/ts/interfaces/oncall";
import { type I18nText, type TranslateFn } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import type { IncidentListLink } from "./insightLinks";
import { shareText } from "./insightsModel";

/** Where each tile leads; a tile without an entry is a plain number. */
export const TILE_LINKS: Partial<Record<string, IncidentListLink>> = {
  open: { status: "active" },
  no_owner: { status: "active", owner: "none" },
  p1: { status: "active", severity: "P1" },
  acknowledged: { status: "acknowledged" },
  resolved: { status: "resolved", sort: "resolved", order: "desc" },
};

/** The Resolved tile counts from `resolvedFrom` (µs), so its list starts there too. */
export const tileLink = (key: string, resolvedFrom?: number): IncidentListLink | undefined =>
  key === "resolved" && resolvedFrom
    ? { ...TILE_LINKS.resolved!, resolved_since: resolvedFrom }
    : TILE_LINKS[key];

export interface PagesReading {
  hidden: boolean;
  loading: boolean;
  failed: boolean;
  data?: Pick<DeliveryAnalytics, "pages" | "delivered" | "not_recorded">;
}

interface TilesInput {
  open?: IncidentInsights["open"];
  /** Absent while the numbers of the chosen range load. */
  resolved?: IncidentInsights["resolved"];
  pages: PagesReading;
  days: IncidentInsightsDays;
}

/** OStatCard draws this as "no data", unlike a real 0. */
const UNREAD = "—";

/** The tiles keep their order and labels while nothing is read, so the strip never shifts. */
export function insightTiles(
  t: TranslateFn,
  { open, resolved, pages, days }: TilesInput,
): StatItem[] {
  const p1 = open?.by_severity.P1 ?? 0;
  const tiles: StatItem[] = [
    {
      key: "open",
      label: t("alerts.incidents.statusOpen"),
      value: open?.total ?? UNREAD,
      sub: t("alerts.incidents.v8.insights.openNote"),
    },
    {
      key: "no_owner",
      label: t("alerts.incidents.v8.insights.noOwner"),
      value: open?.unowned ?? UNREAD,
      max: open?.total,
      sub: open && ownedNote(t, open.total - open.unowned),
      tone: open?.unowned ? "error" : "neutral",
    },
    {
      key: "p1",
      label: t("alerts.incidents.severityCritical"),
      value: open ? p1 : UNREAD,
      max: open?.total,
      sub:
        open && t("alerts.incidents.v8.insights.shareOfOpen", { share: shareText(p1, open.total) }),
      tone: p1 ? "error" : "neutral",
    },
    {
      key: "acknowledged",
      label: t("alerts.incidents.statusAcknowledged"),
      value: open?.acknowledged ?? UNREAD,
      max: open?.total,
      sub:
        open &&
        t("alerts.incidents.v8.insights.notAcknowledged", {
          count: formatCount(open.total - open.acknowledged),
        }),
    },
  ];
  if (!pages.hidden) tiles.push(pagesTile(t, pages, days));
  tiles.push({
    key: "resolved",
    label: t("alerts.incidents.v8.insights.resolvedInDays", { days }),
    value: resolved?.total ?? UNREAD,
    sub: resolved && resolvedNote(t, resolved),
  });
  return tiles.map((tile) => ({
    ...tile,
    selectable: !!TILE_LINKS[tile.key],
    dataTest: `incident-insights-tile-${tile.key}`,
  }));
}

const ownedNote = (t: TranslateFn, owned: number) =>
  t("alerts.incidents.v8.insights.noOwnerNote", { count: formatCount(owned) }, owned);

function pagesTile(t: TranslateFn, pages: PagesReading, days: IncidentInsightsDays): StatItem {
  const label = t("alerts.incidents.v8.insights.pagesDelivered");
  const tile = { key: "pages", label };
  if (pages.failed)
    return { ...tile, value: UNREAD, sub: t("alerts.incidents.v8.insights.pagesFailed") };
  if (pages.loading || !pages.data) return { ...tile, value: UNREAD };
  const { pages: sent, delivered, not_recorded } = pages.data;
  if (!sent)
    return { ...tile, value: UNREAD, sub: t("alerts.incidents.v8.insights.pagesNone", { days }) };
  const ofSent = t("alerts.incidents.v8.insights.pagesSent", { count: formatCount(sent), days });
  return {
    ...tile,
    value: delivered,
    max: sent,
    sub: not_recorded
      ? t("alerts.incidents.v8.insights.pagesNotRecorded", {
          sent: ofSent,
          count: formatCount(not_recorded),
        })
      : ofSent,
    // A page whose delivery nobody recorded is unknown, so only a known miss is an error.
    tone: sent - delivered - not_recorded > 0 ? "error" : "neutral",
  };
}

function resolvedNote(t: TranslateFn, resolved: IncidentInsights["resolved"]): I18nText {
  const people = t("alerts.incidents.v8.insights.resolvedByPerson", {
    count: formatCount(resolved.by_person),
  });
  if (!resolved.not_recorded) return people;
  return t("alerts.incidents.v8.insights.resolvedNotRecorded", {
    people,
    count: formatCount(resolved.not_recorded),
  });
}
