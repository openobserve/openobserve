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

import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { Incident, RcaBand, RcaSummary } from "@/services/incidents";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import {
  formatRcaLocalClock,
  humanizeElapsed,
  rcaCellModel,
  userLocalPart,
} from "@/utils/incidents/rcaCell";
import { RCA_OUTCOME_PILL, type RcaPillTone } from "@/utils/incidents/rcaSummary";

export interface CausePill {
  label: I18nText;
  tone: RcaPillTone;
  icon?: IconName;
  spinner?: boolean;
}

/** What the "Likely cause" card says about the latest analysis run. */
export interface CauseView {
  pill: CausePill | null;
  band: RcaBand | null;
  /** The agent's one-line answer; null when there is none. */
  answer: string | null;
  /** What to say instead of an answer. */
  text: I18nText;
  /** A quieter second line. */
  detail: I18nText | null;
  /** A live run's stage; `value` is null before the first one. */
  progress: { value: number | null; label: I18nText | null } | null;
  /** The answer of the run before this one. */
  earlier: string | null;
  /** Which button starts a run: the first one, another one, or none. */
  start: "first" | "again" | null;
}

export interface CauseInput {
  rca: RcaSummary | null;
  incident: Pick<Incident, "severity" | "rca_off_reason">;
  rcaEnabled: boolean;
  lockedReason?: I18nText;
  /** Milliseconds. */
  now: number;
  zone: string;
}

const EMPTY: CauseView = {
  pill: null,
  band: null,
  answer: null,
  text: raw(""),
  detail: null,
  progress: null,
  earlier: null,
  start: null,
};

const words = (value: string | null | undefined) => value?.trim() || null;

function notRun(t: TranslateFn, input: CauseInput): CauseView {
  const { incident, rcaEnabled, lockedReason, now } = input;
  const cell = rcaCellModel({ ...incident, rca: null }, { rcaEnabled, lockedReason, now });
  // Without a stored reason the list shows a button, so its label says nothing about why.
  const why = cell.kind === "state" ? cell.detail || cell.label : null;
  return {
    ...EMPTY,
    text: t("alerts.incidents.v8.overview.cause.notAnalyzed"),
    detail: why,
    start: rcaEnabled && !cell.locked ? "first" : null,
  };
}

function running(t: TranslateFn, rca: RcaSummary, now: number): CauseView {
  const { stage_index: index, stage_count: count, previous } = rca.summary;
  return {
    ...EMPTY,
    pill: {
      label: t("alerts.incidents.v8.overview.cause.running"),
      tone: rca.stale ? "warn" : "neutral",
      spinner: !rca.stale,
      icon: rca.stale ? "warning" : undefined,
    },
    text: t("alerts.incidents.v8.overview.cause.runningText"),
    detail: rca.stale
      ? t("alerts.incidents.aiAnalysis.noUpdateFor", {
          elapsed: humanizeElapsed(now - rca.updated_at / 1000),
        })
      : null,
    progress: {
      value: index && count ? index / count : null,
      label:
        index && count ? t("alerts.incidents.aiAnalysis.stageProgress", { index, count }) : null,
    },
    earlier: words(previous?.headline),
  };
}

function stopped(t: TranslateFn, rca: RcaSummary): CauseView {
  const { detail, cancelled_by: by, previous } = rca.summary;
  const failed = rca.state === "failed";
  const reason = words(detail);
  const who = by ? userLocalPart(by) : null;
  return {
    ...EMPTY,
    pill: failed
      ? { label: t("alerts.incidents.aiAnalysis.failed"), tone: "err", icon: "error-outline" }
      : { label: t("alerts.incidents.rcaRun.state.cancelled"), tone: "neutral", icon: "cancel" },
    text: t("alerts.incidents.v8.overview.cause.noneFound"),
    detail: reason
      ? raw(reason)
      : who && !failed
        ? t("alerts.incidents.v8.overview.cause.cancelledBy", { who })
        : null,
    earlier: words(previous?.headline),
    start: "again",
  };
}

function completed(t: TranslateFn, rca: RcaSummary): CauseView {
  const outcome = rca.outcome ? RCA_OUTCOME_PILL[rca.outcome] : null;
  const inconclusive = rca.outcome === "inconclusive" || rca.outcome === "blocked";
  const need = rca.outcome === "blocked" ? words(rca.summary.detail) : null;
  return {
    ...EMPTY,
    pill: outcome
      ? { label: t(outcome.key), tone: outcome.tone, icon: outcome.icon }
      : { label: t("alerts.incidents.aiAnalysis.analyzed"), tone: "ok" },
    band: rca.confidence,
    answer: words(rca.summary.headline),
    text: inconclusive
      ? t("alerts.incidents.v8.overview.cause.inconclusive")
      : t("alerts.incidents.v8.overview.cause.noHeadline"),
    detail: need ? raw(need) : null,
  };
}

export function causeView(t: TranslateFn, input: CauseInput): CauseView {
  const { rca, now, zone } = input;
  switch (rca?.state) {
    case undefined:
      return notRun(t, input);
    case "running":
      return running(t, rca!, now);
    case "waiting_input": {
      const { deadline_at: deadline, detail, previous } = rca!.summary;
      const until = deadline
        ? t("alerts.incidents.aiAnalysis.until", { time: formatRcaLocalClock(deadline, zone) })
        : null;
      const parts = [words(detail), until].filter(Boolean);
      return {
        ...EMPTY,
        pill: {
          label: t("alerts.incidents.rcaSummary.needsInput"),
          tone: "warn",
          icon: "help",
        },
        text: t("alerts.incidents.v8.overview.cause.needsInputText"),
        detail: parts.length ? raw(parts.join(" · ")) : null,
        earlier: words(previous?.headline),
      };
    }
    case "failed":
    case "cancelled":
      return stopped(t, rca!);
    default:
      return completed(t, rca!);
  }
}
