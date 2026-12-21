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

import { ref } from "vue";

import type { CustomChartRun } from "./customChartSandbox";

// Single-panel refresh targets, each mapped to whether its load has settled; emptied once all have.
export const panelRefreshTargets = new Map<string, boolean>();

// Bumped when a single-panel refresh ends, so charts that skipped a run meanwhile can replay it.
export const panelRefreshEpoch = ref(0);

/** Read-only dashboard state handed to custom chart code as `context`. */
export interface CustomChartContext {
  variables: Record<string, unknown>;
  timeRange: { start: number; end: number };
  timezone: string;
  theme: "light" | "dark";
}

/** Rejects a run skipped because another panel is being refreshed; the caller keeps its current chart. */
export class CustomChartSkippedError extends Error {}

/** True while a single-panel refresh is in flight that did not target this panel. */
export const isSkippedByPanelRefresh = (panelId: string | undefined) =>
  panelRefreshTargets.size > 0 && !(panelId && panelRefreshTargets.has(panelId));

/** Marks a target's load as settled; the refresh ends once every target has settled. */
export const settlePanelRefresh = (panelId: string | undefined) => {
  if (!panelId || !panelRefreshTargets.has(panelId)) return;
  panelRefreshTargets.set(panelId, true);
  if ([...panelRefreshTargets.values()].every(Boolean)) {
    panelRefreshTargets.clear();
    panelRefreshEpoch.value++;
  }
};

/** Builds a panel run for the sandbox renderer; throws CustomChartSkippedError while another panel refreshes. */
export const prepareCustomChartRun = (
  panelSchema: { id?: string; customChartContent?: string },
  searchQueryData: unknown,
  context?: CustomChartContext,
): CustomChartRun => {
  if (isSkippedByPanelRefresh(panelSchema.id)) throw new CustomChartSkippedError();
  return {
    code: panelSchema.customChartContent ?? "",
    data: searchQueryData,
    context,
    panelId: panelSchema.id,
  };
};
