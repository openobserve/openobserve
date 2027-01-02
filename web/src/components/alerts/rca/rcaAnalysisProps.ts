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

import type { RcaReadStatus, RcaRefusal } from "@/composables/useIncidentRca";
import type {
  RcaRunError,
  RcaRunItem,
  RcaRunSummary,
  RcaSteering,
  RcaSummary,
  RcaThread,
} from "@/services/incidents";
import type { IncidentUnfoldInput } from "@/utils/incidents/incidentUnfold";
import type { RcaVerdictView } from "@/utils/incidents/rcaSummary";
import type { RcaAlertsNow, RcaFromCase, RcaIncidentDimension, RcaIncidentEvent } from "./rcaLight";

/** Props of `IncidentRCAAnalysis`. */
export interface RcaAnalysisProps {
  orgId: string;
  incidentId: string;
  /** Run summary of the latest run with the detail fields, or null when none ran. */
  rca: RcaSummary | null;
  /** Newest completed run; its report shows for that run only, never under a later run. */
  reportRun?: RcaRunItem | null;
  /** A completed run picked from the history, or null to follow the latest run. */
  viewedRun?: RcaRunItem | null;
  /** Runs of this incident, newest first. */
  history?: RcaRunItem[];
  /** Server flag: the live run has had no update past the stale threshold. */
  stale?: boolean;
  /** The latest run's failure, or null when it did not fail. */
  error?: RcaRunError | null;
  /** Markdown of the shown report. */
  reportText?: string;
  /** Impacted services, proposed actions and paging advice of the shown report's stored verdict. */
  reportVerdict?: RcaVerdictView | null;
  reportLoading?: boolean;
  /** The shown report could not be read; Retry reads it again. */
  reportFailed?: boolean;
  /** The run whose thread shows: the picked run, else the latest. */
  threadRunId?: string | null;
  /** The thread's run is the latest and live. */
  threadLive?: boolean;
  /** The thread's run is a pre-upgrade report with no thread, record or steering. */
  threadRunIsV1?: boolean;
  /** The thread, summary and steering of the thread's run, from the live stream. */
  thread?: RcaThread | null;
  threadStatus?: RcaReadStatus;
  runSummary?: RcaRunSummary | null;
  runSummaryStatus?: RcaReadStatus;
  steering?: RcaSteering | null;
  steeringStatus?: RcaReadStatus;
  triggering?: boolean;
  cancelling?: boolean;
  resumeRunId?: string | null;
  resuming?: boolean;
  /** The incident's title, for the Ask attachment header. */
  incidentTitle?: string;
  /** A refused trigger or resume (AI credits, paid usage declined); no run records it. */
  refusal?: RcaRefusal | null;
  /** AI credits an analysis and a re-analysis use; unset outside cloud, where no cost shows. */
  analyzeCreditCost?: number | null;
  reanalyzeCreditCost?: number | null;
  /** `page` is the incident's Analysis tab; `assistant` is one column inside the assistant. */
  layout?: "page" | "assistant";
  /** `report`: the shown run's report alone. */
  view?: "analysis" | "report";
  /** This incident's own firings (its trigger rows). */
  firings?: IncidentUnfoldInput["triggers"];
  /** The live state of the incident's alerts; null while unknown. */
  alertsNow?: RcaAlertsNow | null;
  /** The incident's events, for analyses that failed before any run was stored. */
  incidentEvents?: RcaIncidentEvent[] | null;
  /** Set when a case's escalation opened this incident: the analysis shown is the case's. */
  fromCase?: RcaFromCase | null;
  /** Cases linked into this existing incident; it keeps its own analysis. */
  linkedCases?: RcaFromCase[];
  /** The page's count of requests to open the AutoResolve new-run box. */
  autoresolveCompose?: number;
  /** The page shows the thread itself, so this leaves it out and asks for it with `focus-thread`. */
  hideThread?: boolean;
  /** With `hideThread`: the page's thread shows now, so nothing here offers to open it. */
  threadOpen?: boolean;
  /** The incident's labels, beside the affected services. */
  dimensions?: RcaIncidentDimension[];
  /** The page has a Service map tab to open. */
  serviceMap?: boolean;
  /** How many earlier incidents had the same alert; null when that is not known. */
  seenBefore?: number | null;
}

/** The same props with their defaults in place, as the composables read them. */
export type RcaAnalysisSource = Readonly<Required<RcaAnalysisProps>>;
