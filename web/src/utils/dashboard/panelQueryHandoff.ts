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

import { executedPanelQuery, type PanelQueryShape } from "@/utils/alerts/prefill/fromPanel";
import { buildMetricsUrl } from "@/utils/metrics/buildMetricsUrl";

interface HandoffPanel {
  queryType?: string;
  queries?: PanelQueryShape[];
}

/** What a panel's renderer reports it ran; times are microseconds. */
interface ExecutedQuery {
  query?: string;
  startTime?: number;
  endTime?: number;
}

export interface PanelQueryHandoff {
  /** The panel's queries as they ran, one per line. */
  text: string;
  /** The Metrics page on the same queries and time range; null for a panel of another stream type. */
  metricsUrl: string | null;
}

/** The queries a panel ran, to copy or to open elsewhere; null before it ran one. */
export function panelQueryHandoff(
  panel: HandoffPanel | undefined,
  executed: ExecutedQuery[] | undefined,
  orgId: string,
): PanelQueryHandoff | null {
  const { startTime, endTime } = executed?.[0] ?? {};
  if (!startTime || !endTime) return null;
  const slots = panel?.queries ?? [];
  const queries = slots.flatMap((slot, index) => {
    const query = executedPanelQuery(executed, index) ?? slot.query;
    return query?.trim() ? [{ stream: slot.fields?.stream, query }] : [];
  });
  if (!queries.length) return null;
  const isMetrics = slots.every((slot) => slot.fields?.stream_type === "metrics");
  return {
    text: queries.map(({ query }) => query).join("\n"),
    metricsUrl: isMetrics
      ? buildMetricsUrl({
          orgId,
          queryType: panel?.queryType === "promql" ? "promql" : "sql",
          queries,
          time: { from: startTime, to: endTime },
        }).toString()
      : null,
  };
}
