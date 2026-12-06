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

import { inject, reactive, shallowReactive, watchEffect, type InjectionKey } from "vue";
import type { AlertSectionId } from "@/components/alerts/alertFormSections";
import {
  ADVANCED_GROUPS,
  ALERT_SETTING_TIERS,
  isAdvancedHome,
  isTierVisible,
  sectionTierView,
  type AdvancedGroupId,
  type AlertSectionTierView,
  type AlertSettingId,
  type AlertTierState,
} from "@/components/alerts/alertSettingTiers";

export interface AlertSettingTiers {
  isVisible: (id: AlertSettingId) => boolean;
  view: (section: AlertSectionId) => AlertSectionTierView;
  /** An Advanced tab card's rows that apply to this alert, in row order. */
  advancedRows: (group: AdvancedGroupId) => AlertSettingId[];
  /** Added by the user or shown for its value. */
  isRevealed: (id: AlertSettingId) => boolean;
  reveal: (id: AlertSettingId) => void;
  conceal: (id: AlertSettingId) => void;
  toggle: (section: AlertSectionId) => void;
  /** Lives on the Advanced tab: its fixed home, whatever its value. */
  inAdvanced: (id: AlertSettingId) => boolean;
  setAdvancedSlot: (id: AlertSettingId, el: Element | null) => void;
  advancedSlotFor: (id: AlertSettingId) => Element | null;
}

export const ALERT_SETTING_TIERS_KEY: InjectionKey<AlertSettingTiers> = Symbol("alertSettingTiers");

/** Tier state for the sectioned alert editor; `available`/`isSet` read the live form. */
export function useAlertSettingTiers(opts: {
  available: (id: AlertSettingId) => boolean;
  isSet: (id: AlertSettingId) => boolean;
}): AlertSettingTiers {
  const revealed = reactive(new Set<AlertSettingId>());
  const expanded = reactive<Partial<Record<AlertSectionId, boolean>>>({});
  const advancedSlots = shallowReactive(new Map<AlertSettingId, Element>());
  const state: AlertTierState = {
    available: opts.available,
    isSet: opts.isSet,
    revealed,
    expanded: (section) => expanded[section] === true,
  };
  // Once shown for its value, a setting stays: clearing or breaking the value must not unmount it under the cursor.
  watchEffect(() => {
    for (const def of ALERT_SETTING_TIERS)
      if (!revealed.has(def.id) && opts.isSet(def.id)) revealed.add(def.id);
  });
  return {
    isVisible: (id) => isTierVisible(id, state),
    view: (section) => sectionTierView(section, state),
    advancedRows: (group) => ADVANCED_GROUPS[group].filter((id) => opts.available(id)),
    isRevealed: (id) => revealed.has(id),
    reveal: (id) => {
      revealed.add(id);
    },
    conceal: (id) => {
      revealed.delete(id);
    },
    toggle: (section) => {
      expanded[section] = !expanded[section];
    },
    inAdvanced: (id) => {
      const def = ALERT_SETTING_TIERS.find((d) => d.id === id);
      return !!def && isAdvancedHome(def) && opts.available(id);
    },
    setAdvancedSlot: (id, el) => {
      if (el) advancedSlots.set(id, el);
      else advancedSlots.delete(id);
    },
    advancedSlotFor: (id) => advancedSlots.get(id) ?? null,
  };
}

/** For step components: without the sectioned editor every control shows, as before. */
export function useTierVisibility(): (id: AlertSettingId) => boolean {
  const tiers = inject(ALERT_SETTING_TIERS_KEY, null);
  return (id) => !tiers || tiers.isVisible(id) || tiers.inAdvanced(id);
}
