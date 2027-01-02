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

import { computed } from "vue";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import { useStore } from "vuex";
import type { RcaRunItem } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { buildFeatureGateContext, checkFeatureAccess } from "@/utils/enterpriseFeatures";
import { buildRcaAskAttachment, type RcaAskPayload } from "@/utils/incidents/rcaAskAttachment";
import type { RcaAnalysisSource } from "./rcaAnalysisProps";
import { rcaRunLabel, rcaRunTime } from "./rcaRunLabel";
import type { RcaRunFacts } from "./useRcaRunFacts";
import type { RcaThreadView } from "./useRcaThreadView";

/** "Ask about this analysis": whether it can be asked, and the chat it starts. `props` must be reactive. */
export function useRcaAsk(
  props: RcaAnalysisSource,
  { findRun }: RcaRunFacts,
  threadView: RcaThreadView,
) {
  const { t } = useI18nTyped();
  const store = useStore();

  /** AI chat is on for this user: the edition offers it and the server enabled it. */
  const aiEnabled = computed(
    () =>
      checkFeatureAccess("aiAssistant", buildFeatureGateContext(store.state.zoConfig)).allowed &&
      Boolean(store.state.zoConfig?.ai_enabled),
  );

  // Ask is about the run whose record shows, else the run whose report shows.
  const displayedRunId = computed(() => props.viewedRun?.run_id ?? props.reportRun?.run_id ?? null);
  const timezone = useViewerTimezone();
  const askRun = computed<RcaRunItem | null>(() => {
    if (threadView.recordSummary) return findRun(threadView.recordSummary.run_id);
    return props.reportText ? findRun(displayedRunId.value) : null;
  });

  const canAsk = computed(() => aiEnabled.value && askRun.value !== null);

  const askPayload = (): RcaAskPayload | null => {
    const run = askRun.value;
    if (!run) return null;
    const summary = threadView.recordSummary;
    const runLabel = rcaRunLabel(t, run, rcaRunTime(run.started_at, timezone.value));
    const query = buildRcaAskAttachment({
      incidentId: threadView.analysisId,
      incidentTitle: (props.fromCase ? props.fromCase.title : props.incidentTitle) || null,
      runLabel,
      run,
      summary: summary?.run_id === run.run_id ? summary : null,
      // The loaded report belongs to the displayed run only.
      report: displayedRunId.value === run.run_id ? props.reportText : "",
    });
    return {
      query,
      chipName: t("alerts.incidents.rcaAsk.chip", { run: runLabel }),
      newChat: true,
      autoSend: false,
      // A finished run takes no messages; the server gives Investigator this incident's analysis.
      agent: "sre",
      context: {
        currentPage: "incidents",
        org_id: props.orgId,
        incident_id: threadView.analysisId,
      },
    };
  };

  return { canAsk, askPayload };
}
