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

import { computed, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { getIntlLocale } from "@/locales";
import { useI18nTyped } from "@/types/i18n";
import { toast } from "@/lib/feedback/Toast/useToast";
import { copyToClipboard } from "@/utils/clipboard";
import { formatTimestampInTimezone } from "@/utils/date";
import {
  rcaRenumberCitations,
  rcaReportExecutiveFirst,
  renderRcaReport,
} from "@/utils/incidents/rcaReportMarkdown";
import {
  RCA_OUTCOME_PILL,
  rcaEvidenceClaim,
  rcaHypothesisStatusWord,
} from "@/utils/incidents/rcaSummary";
import type { RcaAnalysisSource } from "./rcaAnalysisProps";
import { rcaOpenFindings } from "./rcaLight";
import { rcaRunLabel } from "./rcaRunLabel";
import type { RcaRunFacts } from "./useRcaRunFacts";
import type { RcaThreadView } from "./useRcaThreadView";

// The agent writes its report in UTC, so the copy states its own times in UTC too, once.
const COPY_ZONE = "UTC";

/** The shown run's report: as rendered, copied and downloaded. `props` must be reactive. */
export function useRcaReportText(
  props: RcaAnalysisSource,
  { cardRunId, cardState, findRun }: RcaRunFacts,
  threadView: RcaThreadView,
) {
  const { t } = useI18nTyped();
  const router = useRouter();

  /** The loaded report belongs to the shown run; an earlier run's report never shows for it. */
  const ownsReport = computed(
    () => (props.viewedRun ?? props.reportRun)?.run_id === cardRunId.value,
  );
  const ownReport = computed(() => (ownsReport.value ? props.reportText : ""));
  const ownReportLoading = computed(() => ownsReport.value && props.reportLoading);
  const ownReportFailed = computed(() => ownsReport.value && props.reportFailed);
  /** The shown completed run's impacted services and proposed actions (inert text). */
  const ownVerdict = computed(() =>
    ownsReport.value && cardState.value === "analyzed" ? props.reportVerdict : null,
  );

  /** The record, when it is the shown run's own. */
  const record = computed(() =>
    threadView.recordSummary?.run_id === cardRunId.value ? threadView.recordSummary : null,
  );

  /** The report as shown and copied: Executive Summary first, citations as the page numbers them. */
  const readableReport = computed(() =>
    ownReport.value
      ? rcaRenumberCitations(
          rcaReportExecutiveFirst(ownReport.value),
          record.value ? threadView.evidenceNumbers : null,
          () => t("alerts.incidents.rcaLight.notVerifiedCite"),
        )
      : "",
  );

  const formattedReport = computed(() =>
    readableReport.value ? renderRcaReport(readableReport.value) : "",
  );

  const runLabel = (): string => {
    const run = findRun(cardRunId.value);
    if (!run) return "";
    return rcaRunLabel(
      t,
      run,
      formatTimestampInTimezone(run.started_at, "MMM D, HH:mm", COPY_ZONE),
    );
  };

  const incidentLink = (): string => {
    try {
      const href = router.resolve({
        name: "incidentDetail",
        params: { id: props.incidentId },
        query: { org_identifier: props.orgId },
      }).href;
      return new URL(href, window.location.origin).toString();
    } catch {
      return window.location.href;
    }
  };

  /** The title, the link and the verdict, one line each. */
  const verdictLines = (): string[] => {
    const lines = [
      `# ${t("alerts.incidents.rcaLight.copyHeading", { title: props.incidentTitle || props.incidentId })}`,
      t("alerts.incidents.rcaLight.copyLink", { url: incidentLink() }),
    ];
    const card = record.value?.card ?? null;
    const verdict: string[] = [runLabel()];
    if (card?.outcome) verdict.push(t(RCA_OUTCOME_PILL[card.outcome].key));
    if (card?.band && card.confidence) {
      verdict.push(
        t("alerts.incidents.rcaLight.copyConfidence", {
          band: t(`alerts.incidents.aiAnalysis.band.${card.band}`),
          reason: card.confidence.evidence_reason,
        }),
      );
    }
    lines.push(verdict.filter(Boolean).join(" · "));
    const advice = ownVerdict.value?.pageRecommendation;
    if (advice) {
      lines.push(
        t("alerts.incidents.rcaLight.copySuggests", {
          action: t(`alerts.incidents.rcaLight.pageAction.${advice.action}`),
        }),
      );
    }
    const open = record.value ? rcaOpenFindings(record.value.hypotheses)[0] : undefined;
    if (open) {
      lines.push(
        t("alerts.incidents.rcaLight.copyOpenFinding", {
          status: rcaHypothesisStatusWord(open.status),
          statement: open.statement,
        }),
      );
    }
    const spots = record.value?.blind_spots ?? [];
    if (spots.length > 0) {
      lines.push(
        t("alerts.incidents.rcaLight.copyBlindSpots", {
          list: new Intl.ListFormat(getIntlLocale()).format(spots.map((spot) => spot.title)),
        }),
      );
    }
    lines.push(t("alerts.incidents.rcaLight.copyTimes", { zone: COPY_ZONE }));
    return lines;
  };

  /** What Copy report and Download save: the verdict lines first, then the readable report. */
  const reportMarkdown = computed(() => {
    if (!readableReport.value) return "";
    const body = readableReport.value.replace(/^#\s[^\n]*\n+/, "");
    const evidence = record.value?.evidence ?? [];
    const list = evidence.length
      ? `\n\n## ${t("alerts.incidents.rcaLight.copyEvidence")}\n\n${evidence
          .map((entry) => `${entry.number}. ${rcaEvidenceClaim(entry)}`)
          .join("\n")}`
      : "";
    return `${verdictLines().join("\n")}\n\n${body.replace(/\n+$/, "")}${list}`;
  });

  /** What Copy summary puts on the clipboard: the verdict lines and the answer, without the report. */
  const summaryText = computed(() => {
    const card = record.value?.card;
    if (!card?.headline) return "";
    return [...verdictLines(), "", card.headline, card.impact?.summary]
      .filter((line) => line !== undefined)
      .join("\n");
  });

  const copyPreview = ref<string | null>(null);
  let copyGeneration = 0;
  watch(
    [cardRunId, () => props.incidentId],
    () => {
      copyGeneration++;
      copyPreview.value = null;
    },
    { flush: "sync" },
  );

  const copyReport = async (preview: boolean) => {
    const text = reportMarkdown.value;
    const generation = copyGeneration;
    if (!text) return;
    const copied = await copyToClipboard(text, t, {
      successMessage: t("alerts.incidents.rcaCopied"),
      errorMessage: t("alerts.incidents.rcaCopyFailed"),
    });
    if (copied && preview && generation === copyGeneration) copyPreview.value = text;
  };

  const copySummary = async () => {
    if (!summaryText.value) return;
    await copyToClipboard(summaryText.value, t, {
      successMessage: t("alerts.incidents.v8.analysis.summaryCopied"),
      errorMessage: t("alerts.incidents.v8.analysis.summaryCopyFailed"),
    });
  };

  const downloadReport = () => {
    if (!reportMarkdown.value) return;
    const blob = new Blob([reportMarkdown.value], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    // The run is in the name, so downloads of different runs do not collide.
    const number = findRun(cardRunId.value)?.run_number;
    const run = number ? `run-${number}` : cardRunId.value;
    link.download = `incident-${props.incidentId}-rca-${run}.md`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    toast({ variant: "success", message: t("alerts.incidents.rcaDownloaded") });
  };

  return {
    ownReport,
    ownReportLoading,
    ownReportFailed,
    ownVerdict,
    formattedReport,
    summaryText,
    copyPreview,
    copyReport,
    copySummary,
    downloadReport,
  };
}
