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

export type ComfortMode = "off" | "auto" | "on";

const KEY = "lightComfort";
const NIGHT_START_HOUR = 19;
const NIGHT_END_HOUR = 7;
const REFRESH_MS = 5 * 60 * 1000;

export const getComfortMode = (): ComfortMode => {
  try {
    const v = localStorage.getItem(KEY);
    return v === "on" || v === "auto" ? v : "off";
  } catch {
    return "off";
  }
};

export const setComfortMode = (mode: ComfortMode): void => {
  try {
    localStorage.setItem(KEY, mode);
  } catch {
    // Storage blocked: the mode still applies for this page.
  }
};

export const isNightHour = (date: Date = new Date()): boolean => {
  const h = date.getHours();
  return h >= NIGHT_START_HOUR || h < NIGHT_END_HOUR;
};

export const comfortActive = (mode: ComfortMode = getComfortMode(), date?: Date): boolean =>
  mode === "on" || (mode === "auto" && isNightHour(date));

/** Toggles the root `comfort` class; the stylesheet scopes it to light mode, so dark is untouched. */
export const applyLightComfort = (): void => {
  document.documentElement.classList.toggle("comfort", comfortActive());
};

export const watchComfortSchedule = (): (() => void) => {
  const id = window.setInterval(applyLightComfort, REFRESH_MS);
  return () => window.clearInterval(id);
};
