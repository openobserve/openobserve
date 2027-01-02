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

import { onBeforeUnmount, onMounted } from "vue";

const OPEN_OVERLAY_SELECTOR = ["dialog", "alertdialog", "menu", "listbox"]
  .map((role) => `[role="${role}"]:not([data-state="closed"]):not([hidden])`)
  .join(", ");
const TEXT_FIELD_SELECTOR =
  'textarea, select, input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"])';

const isEscape = (event: KeyboardEvent) => event.key === "Escape" || event.key === "Esc";

/** A focused text field or an open overlay keeps Esc for itself. */
const escapeOwnedElsewhere = () => {
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    (active.isContentEditable || active.matches(TEXT_FIELD_SELECTOR))
  ) {
    return true;
  }
  return document.querySelector(OPEN_OVERLAY_SELECTOR) !== null;
};

/** Esc leaves the page when nothing on it owns the key and `blocked` does not hold it. */
export function useEscapeToLeave(leave: () => void, blocked: () => boolean) {
  // Overlays close on Esc by themselves, so whether one was open is read before their handlers run.
  let capturedAsOwned = false;

  const capture = (event: KeyboardEvent) => {
    if (isEscape(event)) capturedAsOwned = escapeOwnedElsewhere();
  };
  const handle = (event: KeyboardEvent) => {
    if (!isEscape(event)) return;
    const owned = capturedAsOwned || event.defaultPrevented || blocked() || escapeOwnedElsewhere();
    capturedAsOwned = false;
    if (!owned) leave();
  };

  onMounted(() => {
    window.addEventListener("keydown", capture, true);
    window.addEventListener("keydown", handle);
  });
  onBeforeUnmount(() => {
    window.removeEventListener("keydown", capture, true);
    window.removeEventListener("keydown", handle);
  });
}
