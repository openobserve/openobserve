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

import type { IncidentEvent } from "@/services/incidents.queries";
import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import type { ActivityEntry, ActivityStep, ActivityTone } from "./activityTypes";
import { analysisRuns } from "./analysisRuns";

/** A finished run's one-line answer, which its events do not carry. */
export interface RunHeadline {
  endedAt: number;
  text: string;
}

const SAME_END_US = 120_000_000;

const words = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const stepOf = (
  t: TranslateFn,
  event: IncidentEvent,
  nameOf: (user: string) => string,
): ActivityStep => {
  const { data = {} } = event;
  const who = words(data.user_id) ? nameOf(words(data.user_id)) : undefined;
  const step = (text: I18nText, detail?: string): ActivityStep => ({
    at: event.timestamp,
    text,
    who,
    detail: detail || undefined,
  });
  switch (event.type) {
    case "ai_analysis_begin":
      return step(t("alerts.incidents.timeline.aiStarted"));
    case "ai_analysis_complete":
      return step(t("alerts.incidents.timeline.aiFinished"));
    case "ai_analysis_failed":
      return step(
        words(data.reason)
          ? raw(words(data.reason))
          : t("alerts.incidents.timeline.analysisFailed"),
        words(data.error_details),
      );
    case "ai_analysis_cancelled":
      return step(
        who
          ? t("alerts.incidents.timeline.userCancelledAnalysis")
          : t("alerts.incidents.timeline.analysisCancelled"),
      );
    case "ai_analysis_steered":
      return step(
        data.kind === "answer"
          ? t("alerts.incidents.timeline.userAnsweredAnalysis")
          : t("alerts.incidents.timeline.userSteeredAnalysis"),
      );
    default:
      return step(
        words(data.need)
          ? t("alerts.incidents.timeline.analysisNeedsInput", { need: raw(words(data.need)) })
          : t("alerts.incidents.timeline.analysisNeedsInputNoNeed"),
      );
  }
};

/** How a run reads by its last step; one still going reads as in progress. */
const RUN_TEXT: Record<string, I18nKey> = {
  ai_analysis_failed: "alerts.incidents.timeline.analysisFailed",
  ai_analysis_cancelled: "alerts.incidents.timeline.analysisCancelled",
  ai_analysis_needs_input: "alerts.incidents.timeline.analysisNeedsInputNoNeed",
};

/** One card per analysis run, at the time of its last step. */
export function analysisEntries(
  t: TranslateFn,
  events: readonly IncidentEvent[],
  nameOf: (user: string) => string,
  headlines: readonly RunHeadline[],
): ActivityEntry[] {
  const { keys, replaced } = analysisRuns(events);
  const runs = new Map<string, IncidentEvent[]>();
  for (const [event, key] of keys) runs.set(key, [...(runs.get(key) ?? []), event]);

  return [...runs].map(([key, steps], ordinal) => {
    const last = steps[steps.length - 1];
    const complete = last.type === "ai_analysis_complete";
    const failed = last.type === "ai_analysis_failed" && !replaced.has(key);
    const headline = complete
      ? headlines.find(({ endedAt }) => Math.abs(endedAt - last.timestamp) <= SAME_END_US)
      : undefined;
    const reads = () => {
      if (replaced.has(key)) return t("alerts.incidents.timeline.runReplaced");
      if (headline) return raw(headline.text);
      if (complete) {
        return ordinal === 0
          ? t("alerts.incidents.timeline.runAnalyzed")
          : t("alerts.incidents.timeline.runAnalyzedAgain");
      }
      return t(RUN_TEXT[last.type] ?? "alerts.incidents.timeline.runAnalyzing");
    };
    const reason = failed ? words(last.data?.reason) : "";
    const tone: ActivityTone = failed ? "critical" : "ai";
    return {
      id: key,
      at: last.timestamp,
      category: "ai",
      look: "card",
      tone,
      icon: "psychology",
      title: t("alerts.incidents.v8.activity.aiAnalysis"),
      text: reads(),
      details: reason ? [raw(reason)] : undefined,
      steps: steps.map((step) => stepOf(t, step, nameOf)),
    };
  });
}
