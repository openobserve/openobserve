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

const BOOT_ID = "o2-boot";

export const bootLoaderActive = (): boolean =>
  typeof document !== "undefined" && !!document.getElementById(BOOT_ID);

/** Two frames later, so whatever replaces the first-paint loader has painted before it goes. */
export const dismissBootLoader = (): void => {
  if (!bootLoaderActive()) return;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => document.getElementById(BOOT_ID)?.remove()),
  );
};
