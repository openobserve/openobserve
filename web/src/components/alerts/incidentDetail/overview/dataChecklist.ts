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

import type { IncidentCorrelationView } from "../composables/useIncidentCorrelation";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import type { IncidentAlertDefinition } from "@/services/incidents";
import { incidentRunbooks } from "./incidentRunbooks";
import type { ChangeSourceState, IncidentChangesView } from "./useIncidentChanges";

/** `unknown`: nobody looked yet, or looking failed; it is not a "no". */
export type DataState = "yes" | "no" | "unknown";

export interface DataItem {
  key: "metrics" | "logs" | "events" | "traces" | "deploys" | "runbook";
  label: I18nText;
  state: DataState;
  text: I18nText;
}

type Correlation = Pick<IncidentCorrelationView, "state" | "data">;
type Answer = Pick<DataItem, "state" | "text">;

function streamAnswer(
  t: TranslateFn,
  correlation: Correlation | undefined,
  signal: "metricStreams" | "logStreams" | "traceStreams",
): Answer {
  const key = "alerts.incidents.v8.overview.data";
  switch (correlation?.state) {
    case "locked":
      return { state: "unknown", text: t(`${key}.notLicensed`) };
    case "loading":
      return { state: "unknown", text: t(`${key}.checking`) };
    case "error":
      return { state: "unknown", text: t(`${key}.unreadable`) };
  }
  // The streams are read when a telemetry tab first opens; until then nobody has looked.
  if (!correlation?.data) return { state: "unknown", text: t(`${key}.notChecked`) };
  const count = correlation.data[signal]?.length ?? 0;
  return count
    ? { state: "yes", text: t(`${key}.streams`, { count }, count) }
    : { state: "no", text: t(`${key}.notFound`) };
}

function changeAnswer(
  t: TranslateFn,
  state: ChangeSourceState,
  count: number,
  emptyIsYes: boolean,
): Answer {
  const key = "alerts.incidents.v8.overview.data";
  if (state === "loading") return { state: "unknown", text: t(`${key}.checking`) };
  if (state === "failed") return { state: "unknown", text: t(`${key}.unreadable`) };
  if (state === "unavailable") return { state: "unknown", text: t(`${key}.notChecked`) };
  if (state === "none" || (!count && !emptyIsYes))
    return { state: "no", text: t(`${key}.notFound`) };
  return { state: "yes", text: t(`${key}.found`, { count }, count) };
}

function runbookAnswer(t: TranslateFn, alerts: readonly IncidentAlertDefinition[]): Answer {
  const key = "alerts.incidents.v8.overview.data";
  const runbooks = incidentRunbooks(alerts);
  const count = runbooks.length;
  if (!count) return { state: "no", text: t(`${key}.notSet`) };
  return {
    state: "yes",
    text:
      count === 1
        ? t(`${key}.setOn`, { alert: raw(runbooks[0].alertName) })
        : t(`${key}.setOnCount`, { count }, count),
  };
}

/** The six kinds of data an investigation can use, and which of them this incident has. */
export function dataChecklist(
  t: TranslateFn,
  input: {
    correlation: Correlation | undefined;
    changes: Pick<IncidentChangesView, "eventsState" | "deploysState" | "rows">;
    alerts: readonly IncidentAlertDefinition[];
  },
): DataItem[] {
  const { correlation, changes, alerts } = input;
  const found = (source: "event" | "deploy") =>
    changes.rows.filter((row) => row.source === source).length;
  return [
    {
      key: "metrics",
      label: t("alerts.incidents.v8.overview.data.metrics"),
      ...streamAnswer(t, correlation, "metricStreams"),
    },
    {
      key: "logs",
      label: t("alerts.incidents.v8.overview.data.logs"),
      ...streamAnswer(t, correlation, "logStreams"),
    },
    {
      key: "events",
      label: t("alerts.incidents.v8.overview.data.events"),
      // The stream is there even when it was quiet before the first firing.
      ...changeAnswer(t, changes.eventsState, found("event"), true),
    },
    {
      key: "traces",
      label: t("alerts.incidents.v8.overview.data.traces"),
      ...streamAnswer(t, correlation, "traceStreams"),
    },
    {
      key: "deploys",
      label: t("alerts.incidents.v8.overview.data.deploys"),
      ...changeAnswer(t, changes.deploysState, found("deploy"), false),
    },
    {
      key: "runbook",
      label: t("alerts.incidents.v8.overview.data.runbook"),
      ...runbookAnswer(t, alerts),
    },
  ];
}
