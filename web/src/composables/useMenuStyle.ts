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

import { ref } from "vue";

export type MenuStyle = "modern" | "classic";

export const MENU_STYLE_STORAGE_KEY = "o2-menu-style";

function readStored(): MenuStyle {
  try {
    return localStorage.getItem(MENU_STYLE_STORAGE_KEY) === "classic" ? "classic" : "modern";
  } catch {
    return "modern";
  }
}

const menuStyle = ref<MenuStyle>(readStored());

/** Which left-menu component renders; a per-browser preference. */
export function useMenuStyle() {
  const setMenuStyle = (next: MenuStyle) => {
    menuStyle.value = next;
    try {
      localStorage.setItem(MENU_STYLE_STORAGE_KEY, next);
    } catch {
      // Storage can be blocked; the choice then lasts for the session only.
    }
  };
  const toggleMenuStyle = () => setMenuStyle(menuStyle.value === "classic" ? "modern" : "classic");
  return { menuStyle, setMenuStyle, toggleMenuStyle };
}
