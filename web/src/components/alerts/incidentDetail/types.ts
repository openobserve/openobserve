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

import type { I18nText } from "@/types/i18n";
import type { IncidentTab } from "./incidentTabs";

/** One mark of a timeline lane. */
export interface FiringMark {
  id: string;
  /** Microseconds since epoch. */
  at: number;
  tip: I18nText;
  /** Colours a people mark by how it went; the tip has to say it too. */
  tone?: "good" | "bad";
}

/** One row of the firing timeline, drawn on Overview, Alerts and Activity. */
export interface FiringLane {
  key: string;
  label: I18nText;
  sub?: I18nText;
  kind: "alert" | "people" | "ai";
  /** Index into the chart palette; unset for a lane that isn't an alert. */
  series?: number;
  marks: FiringMark[];
}

/** A brushed time range, microseconds since epoch. */
export interface FiringSelection {
  start: number;
  end: number;
}

/** Props of `IncidentFiringTimeline`; `start` and `end` are microseconds. */
export interface FiringTimelineProps {
  lanes: FiringLane[];
  start: number;
  end: number;
  zone: string;
  brush?: boolean;
  selection?: FiringSelection | null;
  activeMark?: string | null;
}

/** Emits of `IncidentFiringTimeline`. */
export interface FiringTimelineEmits {
  "update:selection": [selection: FiringSelection | null];
  select: [markId: string];
  hover: [markId: string | null];
}

export type TelemetrySignal = "logs" | "metrics" | "traces";
export type TelemetryState = "locked" | "loading" | "error" | "empty" | "ready";

/** The Logs tab's anchor for what the cluster did, beside the names of its streams. */
export const CLUSTER_EVENTS_ANCHOR = "cluster-events";

/** The Activity tab's anchor for where the incident began. */
export const FIRST_FIRING_ANCHOR = "first-firing";

/** Asks the page to open a tab, at one of its items when `anchor` names one. */
export interface OpenTabEmits {
  "open-tab": [tab: IncidentTab, anchor?: string];
}
