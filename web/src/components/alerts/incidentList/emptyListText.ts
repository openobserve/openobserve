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

import type { I18nText, TranslateFn } from "@/types/i18n";
import { RECURRING_DAYS, hasFilters, type IncidentListState } from "./incidentListState";

const LIST = "alerts.incidents.v8.list";

export interface EmptyListText {
  /** Something the reader set hides every row, so clearing it is offered. */
  filtered: boolean;
  /** Absent for "no incidents yet", which the table's own preset says. */
  title?: I18nText;
  description?: I18nText;
}

/** What an empty list says; `othersExist` when another view of this org has incidents. */
export function emptyListText(
  t: TranslateFn,
  state: IncidentListState,
  othersExist: boolean,
): EmptyListText {
  if (hasFilters(state) || state.q.trim()) {
    const titles = {
      active: t(`${LIST}.emptyActive`),
      open: t(`${LIST}.emptyOpen`),
      acknowledged: t(`${LIST}.emptyAcknowledged`),
      resolved: t(`${LIST}.emptyResolved`),
      all: t(`${LIST}.emptyAll`),
      recurring: t(`${LIST}.emptyRecurring`),
    };
    return {
      filtered: true,
      title: titles[state.view],
      description: t(`${LIST}.emptyFilteredBody`),
    };
  }
  if (!othersExist) return { filtered: false };
  switch (state.view) {
    case "active":
      return { filtered: false, description: t("alerts.incidents.noActiveDescription") };
    case "open":
      return {
        filtered: false,
        title: t(`${LIST}.noOpen`),
        description: t(`${LIST}.noOpenBody`),
      };
    case "acknowledged":
      return {
        filtered: false,
        title: t(`${LIST}.noAcknowledged`),
        description: t(`${LIST}.noAcknowledgedBody`),
      };
    case "resolved":
      return {
        filtered: false,
        title: t(`${LIST}.noResolved`),
        description: t(`${LIST}.noResolvedBody`),
      };
    case "recurring":
      return {
        filtered: false,
        title: t(`${LIST}.noRecurring`),
        description: t(`${LIST}.noRecurringBody`, { days: RECURRING_DAYS }),
      };
    default:
      return { filtered: false };
  }
}
