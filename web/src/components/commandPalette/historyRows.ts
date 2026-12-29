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

import type { I18nKey, TranslateFn } from "@/types/i18n";
import { RECENT_SEARCHES_ACTION } from "@/composables/queryHistory/recentSearchesIntent";
import { checkFeatureAccess } from "@/utils/enterpriseFeatures";
import { editionSection, type SectionAccess } from "@/utils/sectionAccess";
import type { PaletteEnv } from "./pageTable";
import type { OptionRow } from "./optionRows";

const key = (name: I18nKey) => (t: TranslateFn) => t(name);

const RECENT_WORDS = ["history", "recent", "previous", "past", "queries", "searches"];
const RECENT_TOPICS = ["recent searches", "query history", "past queries", "search history"];

// The same switch useRecentSearches reads; each page's drawer only exists while it is on.
const historyOn = (env: PaletteEnv): SectionAccess => ({
  visible: env.zoConfig.query_history_enabled === true,
});

// Metrics keeps its drawer in Visualize mode only, so that row opens that mode.
const RECENT_HOSTS: [string, Record<string, string>][] = [
  ["logs:", {}],
  ["traces:", {}],
  ["metrics:", { mode: "visualize" }],
];

const patternsAccess = (env: PaletteEnv): SectionAccess => {
  const access = checkFeatureAccess("logPatterns", env.featureContext);
  return { ...editionSection(access, access.visible), feature: "logPatterns" };
};

// Timechart is a toolbar toggle only while the server has it on.
const timechartOn = (env: PaletteEnv): SectionAccess => ({
  visible: !!env.zoConfig.timechart_enabled,
});

const LOGS_VIEWS: [string, I18nKey, string[], OptionRow["when"]][] = [
  ["visualize", "search.visualize", ["visualize", "time chart", "chart", "graph"], timechartOn],
  ["build", "search.buildQuery", ["build query", "query builder", "chart", "graph"], undefined],
  ["patterns", "search.showPatternsLabel", ["log patterns", "pattern", "cluster"], patternsAccess],
];

const INCIDENT_STATUSES: [string, I18nKey][] = [
  ["active", "alerts.incidents.filterActive"],
  ["open", "alerts.incidents.statusOpen"],
  ["resolved", "alerts.incidents.statusResolved"],
  ["all", "alerts.incidents.filterAll"],
];

// The ids utils/downtimes/listOrder.ts STAT_KEYS reads from `?status=`.
const DOWNTIME_STATUSES: [string, I18nKey][] = [
  ["active", "alerts.downtimes.stats.active"],
  ["scheduled", "alerts.downtimes.stats.scheduled"],
  ["recurring", "alerts.downtimes.stats.recurring"],
  ["ended", "alerts.downtimes.stats.ended"],
  ["ended_early", "alerts.downtimes.stats.endedEarly"],
  ["cancelled", "alerts.downtimes.stats.cancelled"],
];

/** Options that open a drawer, a view or a filter of a listed page, each through a query that page reads. */
export const HISTORY_ROWS: OptionRow[] = [
  ...RECENT_HOSTS.map(([host, query]): OptionRow => ({
    host,
    label: key("recentSearches.title"),
    query: { ...query, action: RECENT_SEARCHES_ACTION },
    intent: true,
    keywords: RECENT_WORDS,
    topics: RECENT_TOPICS,
    when: historyOn,
  })),
  ...LOGS_VIEWS.map(([id, label, words, when]): OptionRow => ({
    host: "logs:",
    label: key(label),
    query: { logs_visualize_toggle: id },
    intent: true,
    keywords: words,
    when,
  })),
  ...INCIDENT_STATUSES.map(([id, label]): OptionRow => ({
    host: "incidentList:",
    label: key(label),
    query: { status: id },
    intent: true,
    keywords: ["incident", "incidents", "status", "filter"],
  })),
  ...DOWNTIME_STATUSES.map(([id, label]): OptionRow => ({
    host: "downtimes:",
    label: key(label),
    query: { status: id },
    keywords: ["downtime", "downtimes", "maintenance", "status", "filter"],
  })),
];
