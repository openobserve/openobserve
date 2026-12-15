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

import { nextTick } from "vue";
import type { AlertSectionId } from "@/components/alerts/alertFormSections";
import {
  ALERT_FIND_ENTRIES,
  type AlertFindEntry,
  type AlertFindId,
} from "@/components/alerts/alertSettingFind";
import type { AlertSettingId } from "@/components/alerts/alertSettingTiers";
import type { AlertSettingTiers } from "./useAlertSettingTiers";

export interface AlertSettingFind {
  select: (id: string) => Promise<void>;
}

const FOCUSABLE =
  'input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), button:not([disabled]), [role="combobox"], [tabindex]:not([tabindex="-1"])';

const onScreen = (el: Element): boolean => el.getClientRects().length > 0;

/** The first of the entry's controls that is rendered and visible. */
export function findControl(
  entry: Pick<AlertFindEntry, "targets">,
  root: ParentNode = document,
): HTMLElement | null {
  for (const id of entry.targets) {
    const hit = Array.from(root.querySelectorAll<HTMLElement>(`[data-test="${id}"]`)).find(
      onScreen,
    );
    if (hit) return hit;
  }
  return null;
}

/** How long a jump's landing row stays tinted. */
export const LANDED_MS = 2000;

/** Focus the control itself, or the first focusable element inside its wrapper. */
export function focusControl(el: HTMLElement): void {
  const target = el.matches(FOCUSABLE) ? el : (el.querySelector<HTMLElement>(FOCUSABLE) ?? el);
  target.focus({ preventScroll: true });
}

/** The jump to a setting's control in the sectioned alert editor, from a link or a suggestion. */
export function useAlertSettingFind(opts: {
  tiers: AlertSettingTiers;
  goToSection: (id: AlertSectionId) => void;
  /** Opens the tab the setting lives on before the jump. */
  showTab: (tab: "condition" | "advanced") => void;
  reveal: (el: HTMLElement) => void;
}): AlertSettingFind {
  // A link in one step can open a setting in another; the tint shows where the jump went.
  let landed: { row: HTMLElement; timer: ReturnType<typeof setTimeout> } | null = null;
  const markLanded = (control: HTMLElement): void => {
    if (landed) {
      clearTimeout(landed.timer);
      landed.row.removeAttribute("data-landed");
    }
    const row = control.closest<HTMLElement>("[data-o-setting-row]") ?? control;
    row.setAttribute("data-landed", "");
    landed = { row, timer: setTimeout(() => row.removeAttribute("data-landed"), LANDED_MS) };
  };

  const select = async (id: string): Promise<void> => {
    if (!Object.hasOwn(ALERT_FIND_ENTRIES, id)) return;
    const entry = ALERT_FIND_ENTRIES[id as AlertFindId];
    // The tiers count an id they do not hold, such as destinations, as always shown in Alert Rules.
    const setting = id as AlertSettingId;
    opts.showTab(opts.tiers.inAdvanced(setting) ? "advanced" : "condition");
    if (!opts.tiers.isVisible(setting)) opts.tiers.reveal(setting);
    // One tick renders the revealed block, the next lets teleported slices land in their slots.
    await nextTick();
    await nextTick();
    const control = findControl(entry);
    if (!control) {
      opts.goToSection(entry.section);
      return;
    }
    opts.reveal(control);
    focusControl(control);
    markLanded(control);
  };

  return { select };
}
