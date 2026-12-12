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

import { useI18nTyped, type I18nText } from "@/types/i18n";
import type { QuerySource } from "./queryRows";

export function useQuerySourceLabel(): (source: QuerySource) => I18nText {
  const { t } = useI18nTyped();

  const labels: Record<QuerySource, I18nText> = {
    ui: t("queries.sourceTypes.ui"),
    dashboards: t("queries.sourceTypes.dashboards"),
    public_dashboard: t("queries.sourceTypes.publicDashboard"),
    alerts: t("queries.sourceTypes.alerts"),
    reports: t("queries.sourceTypes.reports"),
    derived_stream: t("queries.sourceTypes.derivedStream"),
    search_job: t("queries.sourceTypes.searchJob"),
    download: t("queries.sourceTypes.download"),
    values: t("queries.sourceTypes.values"),
    rum: t("queries.sourceTypes.rum"),
    insights: t("queries.sourceTypes.insights"),
    telemetry_advisor: t("queries.sourceTypes.telemetryAdvisor"),
    other: t("queries.sourceTypes.other"),
  };

  return (source) => labels[source];
}
