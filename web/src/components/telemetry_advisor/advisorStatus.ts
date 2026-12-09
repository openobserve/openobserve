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

import type { AdvisorSummary } from "@/services/telemetry_advisor";

const DAY_MICROS = 86_400_000_000;

export type RunNotice =
  | { id: "region"; variant: "info"; region: string }
  | { id: "noRun"; variant: "info" }
  | { id: "failed"; variant: "warning"; error: string }
  | { id: "drawLeft"; variant: "info"; count: number }
  | { id: "shortHistory"; variant: "warning"; count: number };

/** What the page must say about the last run before any result; a run with an error is never clean. */
export function runNotices(summary: AdvisorSummary, superCluster: boolean): RunNotice[] {
  const run = summary.last_run;
  if (!run) return [{ id: "noRun", variant: "info" }];
  const notices: RunNotice[] = [];
  if (superCluster && run.region)
    notices.push({ id: "region", variant: "info", region: run.region });
  if (run.error) notices.push({ id: "failed", variant: "warning", error: run.error });
  if (run.draw_left) notices.push({ id: "drawLeft", variant: "info", count: run.draw_left });
  const days = historyDays(summary);
  if (days !== null && days < summary.window_days) {
    notices.push({ id: "shortHistory", variant: "warning", count: days });
  }
  return notices;
}

/** Whole days of query history read so far, or null before the first chunk. */
export function historyDays(summary: AdvisorSummary): number | null {
  if (summary.history_from == null || summary.history_to == null) return null;
  return Math.max(0, Math.round((summary.history_to - summary.history_from) / DAY_MICROS));
}
