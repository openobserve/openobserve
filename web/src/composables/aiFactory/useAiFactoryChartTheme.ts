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

import { computed, type ComputedRef } from "vue";
import { useStore } from "vuex";

import { chartColor } from "@/utils/chartTheme";
import { STATE_COLOR_TOKEN } from "@/utils/aiFactory/format";
import type { AiFactoryChartTheme } from "@/utils/aiFactory/charts";

/** Resolved on every theme flip: the canvas cannot read CSS custom properties. */
export const useAiFactoryChartTheme = (): ComputedRef<AiFactoryChartTheme> => {
  const store = useStore();
  return computed(() => {
    // Read, not used: this is what reruns the resolution when the theme flips.
    void store.state.theme;
    return {
      states: {
        fault: chartColor(STATE_COLOR_TOKEN.fault),
        throttled: chartColor(STATE_COLOR_TOKEN.throttled),
        idle: chartColor(STATE_COLOR_TOKEN.idle),
        productive: chartColor(STATE_COLOR_TOKEN.productive),
      },
      series: [
        chartColor("--color-chart-series-1"),
        chartColor("--color-chart-series-2"),
        chartColor("--color-chart-series-3"),
      ],
      axisLabel: chartColor("--color-text-secondary"),
      splitLine: chartColor("--color-chart-gridline"),
      tooltipBg: chartColor("--color-tooltip-bg"),
      tooltipBorder: chartColor("--color-tooltip-border"),
      tooltipText: chartColor("--color-tooltip-text"),
      cell: chartColor("--color-surface-base"),
    };
  });
};
