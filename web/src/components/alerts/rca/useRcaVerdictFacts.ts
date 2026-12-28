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
import { useNowMicros } from "@/composables/downtimes/useNowMicros";
import { getIntlLocale } from "@/locales";
import type { RcaChangeKind, RcaRunSummary, RcaSummarySuspectChange } from "@/services/incidents";
import { raw, useI18nTyped, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import { formatTimestampInTimezone } from "@/utils/date";
import { timezoneAbbr } from "@/utils/formatters";
import { incidentLiveWords, unfoldDuration } from "@/utils/incidents/incidentUnfold";
import {
  RCA_OUTCOME_PILL,
  rcaHypothesisStatusLabel,
  type RcaVerdictView,
} from "@/utils/incidents/rcaSummary";
import { rcaImpactFact, rcaOpenFindings, type RcaAlertsNow, type RcaFiringScope } from "./rcaLight";
import { rcaRunTime } from "./rcaRunLabel";

/** What the facts of a graded run are read from. */
export interface RcaVerdictFactsSource {
  summary: RcaRunSummary;
  headline?: I18nText;
  verdictDetails: RcaVerdictView | null;
  reportText: string;
  firingScope: RcaFiringScope | null;
  alertsNow: RcaAlertsNow | null;
  timezone: string;
}

const DASH = raw("—");

const CHANGE_KIND: Record<RcaChangeKind, I18nKey> = {
  deploy: "alerts.incidents.rcaSummary.changeKind.deploy",
  commit: "alerts.incidents.rcaSummary.changeKind.commit",
  config_change: "alerts.incidents.rcaSummary.changeKind.configChange",
  feature_flag: "alerts.incidents.rcaSummary.changeKind.featureFlag",
  infra: "alerts.incidents.rcaSummary.changeKind.infra",
};

/** "Deploy" */
export const rcaChangeKindLabel = (t: TranslateFn, kind: RcaChangeKind): I18nText =>
  t(CHANGE_KIND[kind]);

/** "(diff not read) (from a.rao)", as far as the run recorded them. */
export const rcaChangeRemarks = (t: TranslateFn, change: RcaSummarySuspectChange): I18nText[] => [
  ...(change.shown_state === "not_read" ? [t("alerts.incidents.rcaSummary.diffNotRead")] : []),
  ...(change.lead_author
    ? [t("alerts.incidents.rcaSummary.fromAuthor", { author: change.lead_author })]
    : []),
];

/** The facts of a graded run, worded for its verdict. `props` must be reactive. */
export function useRcaVerdictFacts(props: Readonly<RcaVerdictFactsSource>) {
  const { t } = useI18nTyped();

  const card = computed(() => props.summary.card);
  const outcomePill = computed(() => RCA_OUTCOME_PILL[card.value.outcome ?? "inconclusive"]);

  const openFindings = computed(() => rcaOpenFindings(props.summary.hypotheses));
  const openFindingsLabel = computed(() => {
    const count = openFindings.value.length;
    if (!count) return raw("");
    const status = rcaHypothesisStatusLabel(openFindings.value[0].status, card.value.outcome);
    return t("alerts.incidents.rcaLight.openFindings", { count, status }, count);
  });

  const formatCount = (value: number) => value.toLocaleString(getIntlLocale());
  const listOf = (items: string[]) => new Intl.ListFormat(getIntlLocale()).format(items);

  const unverifiedLabel = computed<I18nText | null>(() => {
    const count = props.summary.unverified.length;
    return count > 0
      ? t("alerts.incidents.rcaSummary.unverifiedCount", { count: formatCount(count) }, count)
      : null;
  });

  const pageAdvice = computed(() => props.verdictDetails?.pageRecommendation ?? null);
  const pageWord = computed<I18nText>(() => {
    switch (pageAdvice.value?.action) {
      case "page":
        return t("alerts.incidents.rcaLight.pageAction.page");
      case "suppress":
        return t("alerts.incidents.rcaLight.pageAction.suppress");
      default:
        return t("alerts.incidents.rcaLight.pageAction.downgrade");
    }
  });

  const headline = computed<I18nText>(
    () =>
      props.headline ??
      (card.value.headline
        ? raw(card.value.headline)
        : t("alerts.incidents.rcaRun.headline.analyzed")),
  );

  const zone = (us: number) => timezoneAbbr(props.timezone, new Date(us / 1000));
  const clock = (us: number) => formatTimestampInTimezone(us, "HH:mm", props.timezone);
  const day = (us: number) => formatTimestampInTimezone(us, "MMM D", props.timezone);

  const impact = computed(() =>
    rcaImpactFact(
      props.reportText,
      card.value.impact,
      props.verdictDetails?.impactedServices ?? [],
    ),
  );
  const impactText = computed<I18nText>(() => {
    const value = impact.value;
    if (value.kind === "services") {
      const locale = getIntlLocale();
      const more = value.services.length - 2;
      if (more <= 0) return raw(new Intl.ListFormat(locale).format(value.services));
      const list = new Intl.ListFormat(locale, { type: "unit", style: "short" }).format(
        value.services.slice(0, 2),
      );
      return t("alerts.incidents.rcaLight.servicesMore", { list, count: formatCount(more) });
    }
    if (value.kind === "customer") {
      return t("alerts.incidents.rcaLight.customerImpact", { text: value.short });
    }
    if (value.kind === "summary") return raw(value.short);
    return t("alerts.incidents.rcaLight.noServiceImpact");
  });
  const peakText = computed<I18nText>(() =>
    card.value.impact?.peak
      ? t("alerts.incidents.rcaLight.peak", { peak: card.value.impact.peak })
      : t("alerts.incidents.rcaLight.noPeak"),
  );
  const impactWindow = computed<I18nText | null>(() => {
    const window = card.value.impact?.window;
    if (!window) return null;
    return t("alerts.incidents.rcaLight.span", {
      start: `${day(window.start)}, ${clock(window.start)}`,
      end: clock(window.end),
      zone: zone(window.start),
    });
  });
  /** The rows behind the impact's info button. */
  const impactDetails = computed<{ label: I18nText; text: string }[]>(() => {
    const rows: { label: I18nText; text: string }[] = [];
    const { summary, peak } = card.value.impact ?? {};
    if (summary) rows.push({ label: t("alerts.incidents.rcaSummary.impact"), text: summary });
    if (peak) rows.push({ label: t("alerts.incidents.rcaLight.peakLabel"), text: peak });
    if (impactWindow.value) {
      rows.push({ label: t("alerts.incidents.rcaLight.windowLabel"), text: impactWindow.value });
    }
    if (impact.value.kind === "services") {
      rows.push({
        label: t("alerts.incidents.rcaLight.servicesLabel"),
        text: listOf(impact.value.services),
      });
    }
    if (impact.value.kind === "customer") {
      rows.push({
        label: t("alerts.incidents.rcaLight.customerImpactLabel"),
        text: impact.value.full,
      });
    }
    return rows;
  });

  const scopeText = computed<I18nText>(() => {
    const scope = props.firingScope;
    if (!scope) return DASH;
    if (scope.firings === 1) return t("alerts.incidents.rcaLight.firedOnce");
    return t("alerts.incidents.firingsAlerts", {
      firings: t(
        "alerts.incidents.unfold.firings",
        { count: formatCount(scope.firings) },
        scope.firings,
      ),
      alerts: t(
        "alerts.incidents.unfold.alerts",
        { count: formatCount(scope.alerts) },
        scope.alerts,
      ),
    });
  });
  const scopeSpan = computed<I18nText | null>(() => {
    const scope = props.firingScope;
    if (!scope) return null;
    const sameDay = day(scope.firstAt) === day(scope.lastAt);
    const at = (us: number) => (sameDay ? clock(us) : `${day(us)}, ${clock(us)}`);
    if (scope.firings === 1 || scope.firstAt === scope.lastAt) {
      return t("alerts.incidents.rcaLight.spanOne", {
        time: at(scope.firstAt),
        zone: zone(scope.firstAt),
      });
    }
    return t("alerts.incidents.rcaLight.span", {
      start: at(scope.firstAt),
      end: at(scope.lastAt),
      zone: zone(scope.lastAt),
    });
  });

  const nowMicros = useNowMicros();
  const firingNow = computed(() => (props.alertsNow?.firing ?? 0) > 0);
  const nowText = computed<I18nText>(() => {
    const live = props.alertsNow;
    return (live && incidentLiveWords(t, live, getIntlLocale())?.label) || DASH;
  });
  const nowDetail = computed<I18nText | null>(() => {
    const last = props.alertsNow?.lastFiring;
    if (last === undefined) return null;
    return t("alerts.incidents.liveLastFired", {
      duration: unfoldDuration(t, nowMicros.value - last),
    });
  });

  /** The change the run suspects; null when it named none. */
  const suspectChange = computed<{ title: I18nText; detail: I18nText } | null>(() => {
    const change = card.value.suspect_change;
    if (!change) return null;
    return {
      title: raw(
        `${rcaChangeKindLabel(t, change.kind)} · ${rcaRunTime(change.occurred_at, props.timezone)}`,
      ),
      detail: raw([change.reference, ...rcaChangeRemarks(t, change)].join(" ")),
    };
  });

  const actions = computed(() => props.verdictDetails?.proposedActions ?? []);
  const blindSpots = computed(() => props.summary.blind_spots);

  return {
    card,
    outcomePill,
    openFindings,
    openFindingsLabel,
    unverifiedLabel,
    pageAdvice,
    pageWord,
    headline,
    formatCount,
    impact,
    impactText,
    impactDetails,
    peakText,
    scopeText,
    scopeSpan,
    firingNow,
    nowText,
    nowDetail,
    suspectChange,
    actions,
    blindSpots,
  };
}
