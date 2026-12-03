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

import type { FilterField } from "@/utils/query/filterBar";
import type { FilterBarExtraSection, LoadedFieldValues } from "./QueryFilterBar.types";

export interface SqlFilterBuilderProps {
  /** The page's WHERE text; the builder parses it and writes it back. */
  query: string;
  fields: FilterField[];
  loadValues?: (field: string, search: string) => Promise<string[] | LoadedFieldValues>;
  fieldsLoading?: boolean;
  /** Offer `match_all` full-text search for typed words. */
  freeText?: boolean;
  /** Listed above the fields while the bar is empty and nothing is typed. */
  extraSuggestions?: FilterBarExtraSection;
  /** Lines of chips shown before the bar scrolls; 0 lifts the cap. */
  maxRows?: number;
  /** `plain` blends the bar into the editor surface it replaces; `field` draws its own border. */
  appearance?: "field" | "plain";
  dataTest?: string;
}

export interface SqlFilterBuilderExpose {
  /** Focuses the bar and opens its list, as a click on it does. */
  activate: () => void;
  /** Undo, redo or clear the filter; false when there was nothing to do. */
  undo: () => boolean;
  redo: () => boolean;
  clear: () => boolean;
}

export interface SqlFilterBuilderEmits {
  (_e: "update:query", _value: string): void;
  (_e: "submit"): void;
  /** Enter turned the typed text into a chip; fires after `update:query`. */
  (_e: "enter-commit"): void;
  /** The field list is about to be shown. */
  (_e: "focus"): void;
  (_e: "extra-select", _key: string, _event: MouseEvent | KeyboardEvent): void;
}
