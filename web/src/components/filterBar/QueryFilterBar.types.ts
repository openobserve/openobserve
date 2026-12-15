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

import type { InjectionKey } from "vue";
import type { I18nText } from "@/types/i18n";
import type { FilterTokenPart } from "@/lib/core/Badge/OFilterToken.types";
import type { ChipInputSuggestion } from "@/lib/forms/ChipInput/OChipInput.types";
import type {
  FilterConnector,
  FilterDialect,
  FilterField,
  FilterGroup,
  FilterNode,
  FilterOperatorId,
} from "@/utils/query/filterBar";
import type {
  FilterConnectorMode,
  FilterIssue,
  FilterLayout,
  FilterProfileName,
} from "./filterProfiles";

export type FilterBarExtraRow = Omit<ChipInputSuggestion, "section" | "selected">;

/** A host's own words for the two buttons that add a line. */
export interface FilterAddLabels {
  add: I18nText;
  addBelow: I18nText;
}

/** A stored value's display name; the value itself is still what is saved and shown in the chip. */
export interface FilterValueLabel {
  label: string;
  /** Secondary text on the value row's end edge. */
  detail?: I18nText;
}

export interface LoadedFieldValues {
  values: string[];
  /** Set when the lookup covered only the latest `cappedToHours` of the page's range. */
  cappedToHours?: number;
}

/** Rows from the host, not filters; each picks through `extra-select` with its own key. */
export interface FilterBarExtraSection {
  title: I18nText;
  rows: FilterBarExtraRow[];
}

export interface QueryFilterBarProps {
  modelValue: FilterGroup;
  fields: FilterField[];
  /** `sql` joins chips with AND/OR and groups; `promql` ANDs label matchers, with OR groups. */
  dialect?: FilterDialect;
  /** Offer a "search all text" row for typed words that match no field. */
  freeText?: boolean;
  /** Let the user name a field that is not in `fields` (labels not loaded yet). */
  allowCustomFields?: boolean;
  /** Edit by a named profile's rules; `dialect`, `freeText` and `allowCustomFields` are then ignored. */
  profile?: FilterProfileName;
  /** Overrides the profile's layout. */
  layout?: FilterLayout;
  /** Suggested values for a field; `search` is the typed needle, empty for the first page. */
  loadValues?: (field: string, search: string) => Promise<string[] | LoadedFieldValues>;
  /** Values listed first for every field, e.g. dashboard `$variables`. */
  extraValueSuggestions?: (field: string) => string[];
  /** Listed above the fields while the bar is empty and nothing is typed. */
  extraSuggestions?: FilterBarExtraSection;
  /** Problems to mark on their chips, from FilterBuilder's validation. */
  issues?: FilterIssue[];
  /** A soft warning for a chip's value, e.g. one not seen in recent data. */
  valueHint?: (
    field: string,
    values: string[],
    operator?: FilterOperatorId,
  ) => I18nText | undefined;
  /** Replaces a field row's type word in the field list, e.g. to say the field had no values lately. */
  fieldDetail?: (field: string) => I18nText | undefined;
  /** What the value list says for a field when it has nothing to offer. */
  valueEmptyText?: (field: string) => I18nText | undefined;
  /** A line under the value list, e.g. the range its counts cover. */
  valueNote?: I18nText;
  /** A display name for a stored value: its value row reads as the label, and a vertical row shows it beside the chip. */
  valueLabel?: (field: string, value: string) => FilterValueLabel | undefined;
  fieldsLoading?: boolean;
  placeholder?: I18nText;
  /** Replaces "Add condition" / "Add condition below" where a host calls a line something else. */
  addLabels?: FilterAddLabels;
  disabled?: boolean;
  size?: "sm" | "md";
  /** `plain` blends the bar into the editor surface it replaces. */
  appearance?: "field" | "plain";
  /** Lines of chips shown before the bar scrolls inside itself; it grows freely when unset. */
  maxRows?: number;
  dataTest?: string;
}

export interface QueryFilterBarEmits {
  (_e: "update:modelValue", _value: FilterGroup): void;
  /** Enter on an empty bar: run the query. */
  (_e: "submit"): void;
  /** Enter turned the typed text into a chip; fires after `update:modelValue`. */
  (_e: "enter-commit"): void;
  /** The field list is about to be shown; lazy pages load fields here. */
  (_e: "focus"): void;
  /** A row of `extraSuggestions` was picked; the event carries modifiers such as Shift. */
  (_e: "extra-select", _key: string, _event: MouseEvent | KeyboardEvent): void;
}

export interface QueryFilterBarExpose {
  focus: () => void;
  /** Focuses the caret and opens its list, as a click on the bar does. */
  activate: () => void;
}

export interface FilterBarNodesProps {
  items: FilterNode[];
  /** The group these items belong to; the tail slot renders inside the matching group. */
  groupId: string;
  /** Index path of the group, `-` joined, empty for the root; test ids carry it. */
  path?: string;
  /** `and-only` draws no AND/OR between nodes. */
  connectorMode: FilterConnectorMode;
  editingId?: string | null;
  editPart?: FilterTokenPart | null;
  armedId?: string | null;
  /** The group the caret is in, and where among its items; the `caret` slot renders there. */
  caretGroupId?: string | null;
  /** Null keeps the caret out of these nodes. */
  caretIndex?: number | null;
  /** Ids of chips that have a validation problem. */
  invalidIds?: Set<string>;
  /** Picks PromQL's own spelling of the regex operators. */
  dialect?: FilterDialect;
  disabled?: boolean;
  /** Whether group `id` can be ungrouped without changing what the filter matches. */
  canUngroup?: (_id: string) => boolean;
  dataTest: string;
}

export interface FilterBarNodesEmits {
  (_e: "edit", _id: string, _part: FilterTokenPart, _element: HTMLElement): void;
  (_e: "remove", _id: string): void;
  (_e: "toggle-connector", _id: string): void;
  (_e: "toggle-negate", _id: string): void;
  /** Lift a group's items into its parent. */
  (_e: "ungroup", _id: string): void;
  (_e: "add-condition", _groupId: string): void;
}

export interface FilterBarRowsProps extends FilterBarNodesProps {
  /** Group level of these items, the root being 1. */
  level?: number;
  /** Whether a group may be added inside the group `id`. */
  canGroupIn: (_id: string) => boolean;
  /** Why no more conditions can be added; adding is disabled while set. */
  limitReason?: I18nText;
  /** Connector a new line in this group takes, shown on the half-built line. */
  nextConnector?: FilterConnector;
  /** Groups drawn as one summary line instead of their lines. */
  foldedIds?: Set<string>;
  addLabels?: FilterAddLabels;
}

export interface FilterBarRowsEmits extends FilterBarNodesEmits {
  (_e: "add-group", _groupId: string): void;
  /** Start a new condition on the line after node `id`. */
  (_e: "add-after", _id: string): void;
  /** Fold or unfold group `id`. */
  (_e: "toggle-fold", _groupId: string): void;
}

export interface FilterBarCaretSlotProps {
  groupId: string;
  /** The caret's place among the group's items. */
  index: number;
}

/** What a chip reads from the bar it sits in, without threading props through every nested group. */
export interface FilterBarChipContext {
  fieldLabel: (field: string) => string | undefined;
  valueHint: (field: string, values: string[], operator?: FilterOperatorId) => I18nText | undefined;
  valueLabel?: (field: string, value: string) => FilterValueLabel | undefined;
  issueMessage: (nodeId: string) => I18nText | undefined;
  operatorName: (id: FilterOperatorId) => I18nText;
}

export const FILTER_BAR_CHIP_CONTEXT: InjectionKey<FilterBarChipContext> =
  Symbol("filterBarChipContext");
