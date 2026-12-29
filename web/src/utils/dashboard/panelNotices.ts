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

import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import { addCommasToNumber } from "@/utils/formatters";
import type { RegionJoinInfo } from "./convertMapsData";
import type { SankeyNotice } from "./convertSankeyData";
import type { TreemapNotice } from "./convertTreemapData";
import type { FunnelNotice } from "./convertFunnelData";
import type { FlameGraphNotice } from "./convertFlameGraphPanelData";
import type { BoxplotNotice } from "./convertBoxplotData";
import type { HostmapNotice } from "./convertHostmapData";
import type { HeatmapNotice } from "./heatmapDefaults";
import type { PanelDiagnostics, SeriesLimitInfo } from "./panelDiagnostics";

export type PanelNoticeId =
  | "query-failed"
  | "function-error"
  | "series-cap"
  | "heatmap-limit"
  | "duplicate-rows"
  | "unmatched-regions"
  | "unmapped-text"
  | "ignored-queries"
  | "return-links"
  | "skipped-rows"
  | "capped-stacks"
  | "boxplot-capped"
  | "partial"
  | "interrupted";

export type PanelNoticeActionId = "use-top-n" | "edit-function" | "refresh";

export interface PanelNotice {
  id: PanelNoticeId;
  tone: "warning" | "error";
  icon: IconName;
  chipLabel: I18nText;
  title: I18nText;
  body: I18nText;
  /** Server-authored text shown verbatim under the body. */
  details: string[];
  action?: { id: PanelNoticeActionId; label: I18nText };
  /** Text the "Copy error" action puts on the clipboard. */
  copyText?: string;
}

export interface PanelNoticeInput {
  seriesLimit?: SeriesLimitInfo | null;
  seriesLimitMessage?: string;
  seriesTotalBound?: SeriesTotalBound;
  sankeyNotice?: SankeyNotice | null;
  treemapNotice?: TreemapNotice | null;
  funnelNotice?: FunnelNotice | null;
  flameGraphNotice?: FlameGraphNotice | null;
  boxplotNotice?: BoxplotNotice | null;
  hostmapNotice?: HostmapNotice | null;
  heatmapNotice?: HeatmapNotice | null;
  serverPartial?: boolean;
  partialReasons?: string[];
  interrupted?: boolean;
  functionErrors?: string[];
  queryFailures?: string[];
  regionJoin?: RegionJoinInfo | null;
  canEdit?: boolean;
  canRefresh?: boolean;
}

/** Why a series total is only a lower bound: the rows stopped at the server's row limit, or arrived partial. */
export type SeriesTotalBound = "capped" | "partial";

/** Chip label and sentence for a series cap; a bounded total reads "1,000+" / "at least 1,000". */
export const describeSeriesLimit = (
  limit: SeriesLimitInfo,
  bound: SeriesTotalBound | undefined,
  t: TranslateFn,
): { chipLabel: I18nText; body: I18nText } => {
  const params = {
    shown: addCommasToNumber(limit.shown),
    total: addCommasToNumber(limit.total),
    cap: addCommasToNumber(limit.cap),
  };
  if (!bound) {
    return {
      chipLabel: t("dashboard.panelErrorButtons.seriesCapChip", params),
      body: t(
        limit.perQuery
          ? "dashboard.panelErrorButtons.seriesCapBodyPerQuery"
          : "dashboard.panelErrorButtons.seriesCapBody",
        params,
      ),
    };
  }
  return {
    chipLabel: t("dashboard.panelErrorButtons.seriesCapChipLowerBound", params),
    body:
      bound === "capped"
        ? t("dashboard.panelErrorButtons.seriesCapBodyCapped", params)
        : t("dashboard.panelErrorButtons.seriesCapBodyPartial", params),
  };
};

const displayCapNotice = (message: string, t: TranslateFn): PanelNotice => ({
  id: "series-cap",
  tone: "warning",
  icon: "stacked-line-chart",
  chipLabel: t("dashboard.panelErrorButtons.displayCapChip"),
  title: t("dashboard.panelErrorButtons.displayCapTitle"),
  body: raw(message),
  details: [],
});

const seriesCapNotice = (input: PanelNoticeInput, t: TranslateFn): PanelNotice => {
  if (input.seriesLimit?.displayCapMessage) {
    return displayCapNotice(input.seriesLimit.displayCapMessage, t);
  }
  const described = input.seriesLimit
    ? describeSeriesLimit(input.seriesLimit, input.seriesTotalBound, t)
    : {
        chipLabel: t("dashboard.panelErrorButtons.seriesCapChipFallback"),
        body: raw(input.seriesLimitMessage),
      };
  return {
    id: "series-cap",
    tone: "warning",
    icon: "stacked-line-chart",
    chipLabel: described.chipLabel,
    title: t("dashboard.panelErrorButtons.seriesCapTitle"),
    body: described.body,
    details: [],
    action: input.canEdit
      ? { id: "use-top-n", label: t("dashboard.panelErrorButtons.useTopN") }
      : undefined,
  };
};

const unmatchedRegionsNotice = (join: RegionJoinInfo, t: TranslateFn): PanelNotice => {
  const details: string[] = [];
  if (join.unmatched.length) {
    const more = join.unmatchedTotal - join.unmatched.length;
    details.push(
      more > 0
        ? t("dashboard.panelErrorButtons.unmatchedRegionsListMore", {
            names: join.unmatched.join(", "),
            count: addCommasToNumber(more),
          })
        : join.unmatched.join(", "),
    );
  }
  if (join.missingLabel) {
    details.push(
      t(
        "dashboard.panelErrorButtons.unmatchedRegionsMissingLabel",
        { count: addCommasToNumber(join.missingLabel.count), label: join.missingLabel.label },
        join.missingLabel.count,
      ),
    );
  }
  // Unmatched names and unlabeled series are different units, so the chip counts only one.
  const missingOnly = join.unmatchedTotal ? undefined : join.missingLabel;
  const count = missingOnly ? missingOnly.count : join.unmatchedTotal;
  return {
    id: "unmatched-regions",
    tone: "warning",
    icon: "public",
    chipLabel: missingOnly
      ? t(
          "dashboard.panelErrorButtons.unlabeledSeriesChip",
          { count: addCommasToNumber(count) },
          count,
        )
      : t(
          "dashboard.panelErrorButtons.unmatchedRegionsChip",
          { count: addCommasToNumber(count) },
          count,
        ),
    title: missingOnly
      ? t("dashboard.panelErrorButtons.unlabeledSeriesTitle")
      : t("dashboard.panelErrorButtons.unmatchedRegionsTitle"),
    body: missingOnly
      ? t("dashboard.panelErrorButtons.unlabeledSeriesBody")
      : t("dashboard.panelErrorButtons.unmatchedRegionsBody"),
    details,
  };
};

const skippedRowsNotice = (count: number, body: I18nText, t: TranslateFn): PanelNotice => ({
  id: "skipped-rows",
  tone: "warning",
  icon: "visibility-off",
  chipLabel: t(
    "dashboard.panelErrorButtons.skippedRowsChip",
    { count: addCommasToNumber(count) },
    count,
  ),
  title: t("dashboard.panelErrorButtons.skippedRowsTitle"),
  body,
  details: [],
});

const flameGraphSkippedBody = (notice: FlameGraphNotice, t: TranslateFn): I18nText => {
  const count = notice.skippedRows;
  const params = {
    count: addCommasToNumber(count),
    stackField: notice.stackField ?? "",
    valueField: notice.valueField ?? "",
  };
  if (!notice.stackField) {
    return t("dashboard.panelErrorButtons.flameGraphNoStackBody", params, count);
  }
  return notice.valueField
    ? t("dashboard.panelErrorButtons.flameGraphSkippedRowsBody", params, count)
    : t("dashboard.panelErrorButtons.flameGraphSkippedRowsCountBody", params, count);
};

// The row limit keeps the first rows, so they are the top stacks only when sorted by value, largest first.
const cappedStacksNotice = (notice: FlameGraphNotice, t: TranslateFn): PanelNotice => {
  const count = notice.drawnRows;
  const params = { count: addCommasToNumber(count) };
  return {
    id: "capped-stacks",
    tone: "warning",
    icon: "filter-list",
    chipLabel: notice.largestFirst
      ? t("dashboard.panelErrorButtons.flameGraphTopStacksChip", params, count)
      : t("dashboard.panelErrorButtons.flameGraphQueryOrderStacksChip", params, count),
    title: t("dashboard.panelErrorButtons.flameGraphCappedTitle"),
    body: notice.largestFirst
      ? t("dashboard.panelErrorButtons.flameGraphTopStacksBody", params, count)
      : t("dashboard.panelErrorButtons.flameGraphQueryOrderStacksBody", params, count),
    details: [],
  };
};

/** The header notices in severity order: errors first, then what was hidden, then what was cut short. */
export const buildPanelNotices = (input: PanelNoticeInput, t: TranslateFn): PanelNotice[] => {
  const notices: PanelNotice[] = [];
  const refresh = input.canRefresh
    ? { id: "refresh" as const, label: t("dashboard.panelErrorButtons.refresh") }
    : undefined;

  const failures = input.queryFailures ?? [];
  if (failures.length) {
    notices.push({
      id: "query-failed",
      tone: "error",
      icon: "error-outline",
      chipLabel: t(
        "dashboard.panelErrorButtons.queryFailedChip",
        { count: failures.length },
        failures.length,
      ),
      title: t("dashboard.panelErrorButtons.queryFailedTitle"),
      body: t("dashboard.panelErrorButtons.queryFailedBody"),
      details: [...new Set(failures)],
      copyText: [...new Set(failures)].join("\n"),
    });
  }

  if (input.functionErrors?.length) {
    notices.push({
      id: "function-error",
      tone: "error",
      icon: "error-outline",
      chipLabel: t("dashboard.panelErrorButtons.functionErrorChip"),
      title: t("dashboard.panelErrorButtons.functionErrorTitle"),
      body: t("dashboard.panelErrorButtons.functionErrorBody"),
      details: input.functionErrors,
      action: input.canEdit
        ? { id: "edit-function", label: t("dashboard.panelErrorButtons.editFunction") }
        : undefined,
      copyText: input.functionErrors.join("\n"),
    });
  }

  if (input.seriesLimit || input.seriesLimitMessage) notices.push(seriesCapNotice(input, t));

  const heatmapLimits = input.heatmapNotice?.limits ?? [];
  if (heatmapLimits.length) {
    notices.push({
      id: "heatmap-limit",
      tone: "warning",
      icon: "grid-on",
      chipLabel: t("dashboard.panelErrorButtons.displayCapChip"),
      title: t("dashboard.panelErrorButtons.displayCapTitle"),
      body: raw(heatmapLimits.join(". ")),
      details: [],
    });
  }

  const duplicateRows = input.heatmapNotice?.duplicateRows ?? 0;
  if (duplicateRows) {
    notices.push({
      id: "duplicate-rows",
      tone: "warning",
      icon: "content-copy",
      chipLabel: t("dashboard.panelErrorButtons.duplicateRowsTitle"),
      title: t("dashboard.panelErrorButtons.duplicateRowsTitle"),
      body: t("dashboard.utils.heatmapDuplicateCells", {
        count: addCommasToNumber(duplicateRows),
      }),
      details: [],
    });
  }

  if (input.regionJoin) notices.push(unmatchedRegionsNotice(input.regionJoin, t));

  const unmappedText = input.hostmapNotice?.unmappedText ?? 0;
  if (unmappedText) {
    const count = addCommasToNumber(unmappedText);
    notices.push({
      id: "unmapped-text",
      tone: "warning",
      icon: "text-fields",
      chipLabel: t("dashboard.panelErrorButtons.unmappedTextChip", { count }, unmappedText),
      title: t("dashboard.panelErrorButtons.unmappedTextTitle"),
      body: t("dashboard.panelErrorButtons.unmappedTextBody", { count }, unmappedText),
      details: [],
    });
  }

  const ignoredQueries =
    (input.funnelNotice?.ignoredQueries ?? 0) +
    (input.treemapNotice?.ignoredQueries ?? 0) +
    (input.flameGraphNotice?.ignoredQueries ?? 0);
  if (ignoredQueries) {
    const count = addCommasToNumber(ignoredQueries);
    notices.push({
      id: "ignored-queries",
      tone: "warning",
      icon: "code-off",
      chipLabel: t("dashboard.panelErrorButtons.ignoredQueriesChip", { count }, ignoredQueries),
      title: t("dashboard.panelErrorButtons.ignoredQueriesTitle"),
      body: t("dashboard.panelErrorButtons.ignoredQueriesBody", { count }, ignoredQueries),
      details: [],
    });
  }

  const returnLinks = input.sankeyNotice?.returnLinks ?? 0;
  if (returnLinks) {
    notices.push({
      id: "return-links",
      tone: "warning",
      icon: "alt-route",
      chipLabel: t(
        "dashboard.panelErrorButtons.returnLinksChip",
        { count: returnLinks },
        returnLinks,
      ),
      title: t("dashboard.panelErrorButtons.returnLinksTitle"),
      body: t("dashboard.panelErrorButtons.returnLinksBody", { count: returnLinks }, returnLinks),
      details: [],
    });
  }

  const skippedRows = input.sankeyNotice?.skippedRows ?? 0;
  if (skippedRows) {
    const count = addCommasToNumber(skippedRows);
    notices.push(
      skippedRowsNotice(
        skippedRows,
        t("dashboard.panelErrorButtons.skippedRowsBody", { count }, skippedRows),
        t,
      ),
    );
  }

  const skippedTiles = input.treemapNotice?.skippedRows ?? 0;
  if (skippedTiles) {
    const count = addCommasToNumber(skippedTiles);
    notices.push(
      skippedRowsNotice(
        skippedTiles,
        t("dashboard.panelErrorButtons.treemapSkippedRowsBody", { count }, skippedTiles),
        t,
      ),
    );
  }

  const funnelSkippedRows = input.funnelNotice?.skippedRows ?? 0;
  if (funnelSkippedRows) {
    const count = addCommasToNumber(funnelSkippedRows);
    notices.push(
      skippedRowsNotice(
        funnelSkippedRows,
        t("dashboard.panelErrorButtons.funnelSkippedRowsBody", { count }, funnelSkippedRows),
        t,
      ),
    );
  }

  const flame = input.flameGraphNotice;
  if (flame?.skippedRows) {
    notices.push(skippedRowsNotice(flame.skippedRows, flameGraphSkippedBody(flame, t), t));
  }
  if (flame?.capped && flame.drawnRows > 0) notices.push(cappedStacksNotice(flame, t));

  const boxplotRows = input.boxplotNotice?.capped ? input.boxplotNotice.rawRows : 0;
  if (boxplotRows) {
    const count = addCommasToNumber(boxplotRows);
    notices.push({
      id: "boxplot-capped",
      tone: "warning",
      icon: "query-stats",
      chipLabel: t("dashboard.panelErrorButtons.boxplotCappedChip"),
      title: t("dashboard.panelErrorButtons.boxplotCappedTitle"),
      body: t("dashboard.panelErrorButtons.boxplotCappedBody", { count }, boxplotRows),
      details: [],
    });
  }

  if (input.serverPartial) {
    notices.push({
      id: "partial",
      tone: "warning",
      icon: "sync-problem",
      chipLabel: t("dashboard.panelErrorButtons.partialChip"),
      title: t("dashboard.panelErrorButtons.partialTitle"),
      body: t("dashboard.panelErrorButtons.partialBody"),
      details: input.partialReasons ?? [],
      action: refresh,
    });
  }

  if (input.interrupted) {
    notices.push({
      id: "interrupted",
      tone: "warning",
      icon: "clock-loader-20",
      chipLabel: t("dashboard.panelErrorButtons.interruptedChip"),
      title: t("dashboard.panelErrorButtons.interruptedTitle"),
      body: t("dashboard.panelErrorButtons.interruptedBody"),
      details: [],
      action: refresh,
    });
  }

  return notices;
};

/** The series total counts only the rows that arrived, so a capped or partial result makes it a floor. */
export const seriesTotalBoundOf = (
  diagnostics: Pick<PanelDiagnostics, "rowsCapped" | "serverPartial"> | null | undefined,
): SeriesTotalBound | undefined => {
  if (diagnostics?.rowsCapped) return "capped";
  if (diagnostics?.serverPartial) return "partial";
  return undefined;
};
