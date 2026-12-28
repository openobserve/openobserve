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

import { toValue, type MaybeRefOrGetter } from "vue";
import { useDowntimeLookup } from "@/composables/downtimes/useDowntimeLookup";
import type { Incident } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";

/** The status and Muted tags of a list row. */
export function useIncidentRowTags(rows: MaybeRefOrGetter<Incident[]>) {
  const { t } = useI18nTyped();
  // The downtimes list is read only to name a muted row's downtime.
  const downtimes = useDowntimeLookup(() =>
    toValue(rows).some((row) => !!row.muted_by_downtime_id),
  );

  const statusLabel = (status: Incident["status"]) => {
    switch (status) {
      case "open":
        return t("alerts.incidents.statusOpen");
      case "acknowledged":
        return t("alerts.incidents.statusAcknowledged");
      case "resolved":
        return t("alerts.incidents.statusResolved");
      default:
        return raw(status);
    }
  };

  const mutedTag = (id: string | null | undefined) => {
    if (!id) return null;
    const unnamed = downtimes.notLoaded(id);
    const name = unnamed ? t("alerts.downtimes.incident.notLoaded") : downtimes.nameOf(id);
    const label = t("alerts.downtimes.incident.mutedBy", { name });
    return {
      label,
      tooltip: unnamed ? t("alerts.downtimes.incident.notLoadedTooltip", { id }) : label,
      to: downtimes.detailRoute(id),
    };
  };

  return { statusLabel, mutedTag };
}
