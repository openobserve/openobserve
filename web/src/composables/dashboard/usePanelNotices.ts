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

import { computed, ref, shallowRef } from "vue";
import { processQueryMetadataErrors } from "@/utils/queryUtils";
import {
  omitFunctionErrorMessages,
  type PanelDiagnostics,
  type SeriesLimitInfo,
} from "@/utils/dashboard/panelDiagnostics";
import type { RegionJoinInfo } from "@/utils/dashboard/convertMapsData";
import type { SankeyNotice } from "@/utils/dashboard/convertSankeyData";
import type { TreemapNotice } from "@/utils/dashboard/convertTreemapData";
import type { FunnelNotice } from "@/utils/dashboard/convertFunnelData";
import type { FlameGraphNotice } from "@/utils/dashboard/convertFlameGraphPanelData";
import type { BoxplotNotice } from "@/utils/dashboard/convertBoxplotData";
import type { HostmapNotice } from "@/utils/dashboard/convertHostmapData";
import type { HeatmapNotice } from "@/utils/dashboard/heatmapDefaults";

/**
 * The notice state a PanelSchemaRenderer host keeps for PanelErrorButtons: server diagnostics,
 * the series cap, and the legacy range warning without the messages the chips already show.
 */
export const usePanelNotices = (timezone: () => string) => {
  const resultMetadata = shallowRef<unknown>(null);
  const panelDiagnostics = shallowRef<PanelDiagnostics | null>(null);
  const seriesLimit = shallowRef<SeriesLimitInfo | null>(null);
  const regionJoin = shallowRef<RegionJoinInfo | null>(null);
  const sankeyNotice = shallowRef<SankeyNotice | null>(null);
  const treemapNotice = shallowRef<TreemapNotice | null>(null);
  const funnelNotice = shallowRef<FunnelNotice | null>(null);
  const flameGraphNotice = shallowRef<FlameGraphNotice | null>(null);
  const boxplotNotice = shallowRef<BoxplotNotice | null>(null);
  const hostmapNotice = shallowRef<HostmapNotice | null>(null);
  const heatmapNotice = shallowRef<HeatmapNotice | null>(null);
  // Writable, so a host can still clear it with its other warnings.
  const maxQueryRangeWarning = ref("");

  const recomputeRangeWarning = (tz: string) => {
    maxQueryRangeWarning.value = processQueryMetadataErrors(
      omitFunctionErrorMessages(resultMetadata.value, [
        ...(panelDiagnostics.value?.functionErrors ?? []),
        ...(panelDiagnostics.value?.partialReasons ?? []),
      ]),
      tz,
    );
  };

  const handleResultMetadataUpdate = (metadata: unknown) => {
    resultMetadata.value = metadata;
    recomputeRangeWarning(timezone());
  };

  const handlePanelDiagnosticsUpdate = (diagnostics: PanelDiagnostics | null) => {
    panelDiagnostics.value = diagnostics;
    recomputeRangeWarning(timezone());
  };

  const handleSeriesLimitUpdate = (limit: SeriesLimitInfo | null) => {
    seriesLimit.value = limit;
  };

  const handleRegionJoinUpdate = (join: RegionJoinInfo | null) => {
    regionJoin.value = join;
  };

  const handleSankeyNoticeUpdate = (notice: SankeyNotice | null) => {
    sankeyNotice.value = notice;
  };

  const handleTreemapNoticeUpdate = (notice: TreemapNotice | null) => {
    treemapNotice.value = notice;
  };

  const handleFunnelNoticeUpdate = (notice: FunnelNotice | null) => {
    funnelNotice.value = notice;
  };

  const handleFlameGraphNoticeUpdate = (notice: FlameGraphNotice | null) => {
    flameGraphNotice.value = notice;
  };

  const handleBoxplotNoticeUpdate = (notice: BoxplotNotice | null) => {
    boxplotNotice.value = notice;
  };

  const handleHostmapNoticeUpdate = (notice: HostmapNotice | null) => {
    hostmapNotice.value = notice;
  };

  const handleHeatmapNoticeUpdate = (notice: HeatmapNotice | null) => {
    heatmapNotice.value = notice;
  };

  const resetNotices = () => {
    resultMetadata.value = null;
    panelDiagnostics.value = null;
    seriesLimit.value = null;
    regionJoin.value = null;
    sankeyNotice.value = null;
    treemapNotice.value = null;
    funnelNotice.value = null;
    flameGraphNotice.value = null;
    boxplotNotice.value = null;
    hostmapNotice.value = null;
    heatmapNotice.value = null;
    maxQueryRangeWarning.value = "";
  };

  /** The PanelErrorButtons props these notices drive, bound with `v-bind`. */
  const noticeProps = computed(() => ({
    seriesLimit: seriesLimit.value,
    regionJoin: regionJoin.value,
    sankeyNotice: sankeyNotice.value,
    treemapNotice: treemapNotice.value,
    funnelNotice: funnelNotice.value,
    flameGraphNotice: flameGraphNotice.value,
    boxplotNotice: boxplotNotice.value,
    hostmapNotice: hostmapNotice.value,
    heatmapNotice: heatmapNotice.value,
    serverPartial: panelDiagnostics.value?.serverPartial ?? false,
    rowsCapped: panelDiagnostics.value?.rowsCapped ?? false,
    serverPartialReasons: panelDiagnostics.value?.partialReasons ?? [],
    functionErrors: panelDiagnostics.value?.functionErrors ?? [],
    queryFailures: panelDiagnostics.value?.queryFailures ?? [],
  }));

  return {
    panelDiagnostics,
    seriesLimit,
    sankeyNotice,
    treemapNotice,
    funnelNotice,
    flameGraphNotice,
    boxplotNotice,
    hostmapNotice,
    heatmapNotice,
    maxQueryRangeWarning,
    noticeProps,
    handleResultMetadataUpdate,
    handlePanelDiagnosticsUpdate,
    handleSeriesLimitUpdate,
    handleRegionJoinUpdate,
    handleSankeyNoticeUpdate,
    handleTreemapNoticeUpdate,
    handleFunnelNoticeUpdate,
    handleFlameGraphNoticeUpdate,
    handleBoxplotNoticeUpdate,
    handleHostmapNoticeUpdate,
    handleHeatmapNoticeUpdate,
    resetNotices,
  };
};
