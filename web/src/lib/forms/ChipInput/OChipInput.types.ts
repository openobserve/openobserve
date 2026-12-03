// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import type { Component } from "vue";
import type { I18nText } from "@/types/i18n";
import type { IconName } from "@/lib/core/Icon/OIcon.types";

/** What opened the popover: a click or focus on the field, ArrowDown, or typing. */
export type ChipInputActivation = "pointer" | "key" | "type";

export interface ChipInputSuggestion {
  /** Stable identity; emitted by `select`. */
  key: string;
  label: I18nText;
  /** Secondary text on the end edge (a type, a count, a description). */
  detail?: I18nText;
  icon?: IconName;
  /** Marks the current choice, or a checked row when `multiple`. */
  selected?: boolean;
  /** Heading the row sits under; neighbouring rows sharing one form that section. */
  section?: I18nText;
  /** Sets the label in the monospace face, for code such as a query. */
  mono?: boolean;
}

export interface ChipInputProps {
  /** The text typed at the caret after the chips, or into the popover search while `searchInList`. */
  modelValue: string;
  /** Whether the suggestion popover is shown; the parent decides. */
  open: boolean;
  suggestions: ChipInputSuggestion[];
  /** Shown at the caret while the field is closed and empty. */
  placeholder?: I18nText;
  /** Names what is being picked; shown at the caret while the popover is open. */
  searchPlaceholder?: I18nText;
  /** Moves typing into a search box inside the popover, for a picker opened away from the caret. */
  searchInList?: boolean;
  /** Element the popover opens under; the caret after the chips when unset. */
  anchor?: HTMLElement | null;
  /** Shown instead of rows when there are no suggestions. */
  emptyText?: I18nText;
  loading?: boolean;
  /** Highlight the first row so Enter picks it; off when Enter should fall through to `enter`. */
  autoHighlight?: boolean;
  /** Rows toggle a checkbox and the popover stays open, for picking several values. */
  multiple?: boolean;
  disabled?: boolean;
  size?: "sm" | "md";
  /** `plain` drops the input frame, for a field that sits inside an editor surface. */
  appearance?: "field" | "plain";
  ariaLabel?: I18nText;
  /** The open list only offers a next pick and nothing is mid-edit; its listbox carries `data-list-resting` so watchers need not wait on it. */
  resting?: boolean;
  /** The default slot places the caret itself, by rendering its `caret` slot prop where typing should land. */
  inlineCaret?: boolean;
  /** Lines of chips shown before the field scrolls inside itself; it grows freely when unset. */
  maxRows?: number;
  /** One Tab stop: Left, Right, Home and End are handed to the parent, which walks over the chips' parts and gaps. */
  walkChips?: boolean;
  /** Tab in the list's search box emits `tab` instead of leaving the field. */
  tabSwitch?: boolean;
  /** Prefix for `data-test`: `-input` caret input, `-search` popover search box, `-suggest` popover, `-suggest-item-{key}` rows, `-suggest-section` section headings. */
  dataTest?: string;
}

export interface ChipInputEmits {
  (_e: "update:modelValue", _value: string): void;
  /** A row was picked; the event carries modifiers such as Shift. */
  (_e: "select", _key: string, _event: MouseEvent | KeyboardEvent): void;
  /** Enter with no suggestion highlighted. */
  (_e: "enter"): void;
  /** Backspace while the text is empty. */
  (_e: "backspace-empty"): void;
  /** Escape while the popover is open. */
  (_e: "escape"): void;
  /** A pointer or focus move outside the field and its popover. */
  (_e: "close"): void;
  /** The caret was clicked, typed into or arrowed down while the popover was shut, and which. */
  (_e: "activate", _how: ChipInputActivation): void;
  /** A comma typed into a `multiple` input, which the parent treats as a separator. */
  (_e: "separator", _char: string): void;
  /** Left or Right on an empty caret: move it one place among the chips. */
  (_e: "caret-move", _step: -1 | 1): void;
  /** Tab or Shift+Tab in the list's search box while `tabSwitch` is set. */
  (_e: "tab", _step: -1 | 1): void;
  /** Walk mode: Left, Right, Home or End from the caret or a chip's part; the parent moves focus. */
  (_e: "walk", _move: -1 | 1 | "home" | "end", _from: HTMLElement): void;
  /** Walk mode: a key typed while a chip's part has focus; the parent decides where it is typed. */
  (_e: "type-at", _from: HTMLElement, _key: string): void;
  /** Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z (or Ctrl+Y) and Ctrl/Cmd+Backspace while nothing is being typed. */
  (_e: "history", _action: "undo" | "redo" | "clear"): void;
  /** Delete on an empty caret. */
  (_e: "delete-empty"): void;
  /** Confirm what is picked, e.g. a multi-select: Ctrl/Cmd+Enter, or Enter on ticked rows only hovered. */
  (_e: "apply", _event: KeyboardEvent): void;
  /** A press on the field's own surface, before the caret is focused; the parent may move the caret there. */
  (_e: "press", _event: PointerEvent): void;
  /** Focus moved from the caret to another control inside the field while its list was open. */
  (_e: "dismiss"): void;
  /** Focus came into the field, on its caret or any of its chips. */
  (_e: "engage"): void;
  /** Focus left the field and its popover. */
  (_e: "leave"): void;
  /** The highlighted row changed; null while none is. */
  (_e: "highlight", _key: string | null): void;
}

export interface ChipInputSlots {
  /** Chips drawn before the caret; with `inlineCaret`, render `caret` where typing should land. */
  default?(_props: { caret: Component }): unknown;
  /** Controls on the end edge of the field. */
  trailing?(): unknown;
  /** Custom row content. */
  suggestion?(_props: { suggestion: ChipInputSuggestion; active: boolean }): unknown;
  /** Content pinned under the rows (a hint line). */
  footer?(): unknown;
  /** Above the list's search box, e.g. to switch what is being edited. */
  header?(): unknown;
}

export interface ChipInputExpose {
  /** Moves focus to the caret after the chips. */
  focus: () => void;
}
