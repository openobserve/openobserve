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

import { useStore } from "vuex";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { ackShortName } from "@/utils/alerts/ackState";

/** "You", else the person's name as the list and the activity show it, else the part before the "@". */
export function usePersonName() {
  const store = useStore();
  const { t } = useI18nTyped();
  const { nameOf } = useOrgUserNames();
  return (email: string): I18nText => {
    if (email === store.state.userInfo?.email) return t("oncall.onCallYou");
    const name = nameOf(email);
    return raw(name === email ? ackShortName(email) : name);
  };
}
