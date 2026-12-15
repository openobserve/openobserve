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

import { computed, inject, ref, watch, type Ref } from "vue";
import { storeKey } from "vuex";
import { isTimestampColumn } from "@/utils/query/sqlCompletion";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import type { ChipInputSuggestion } from "@/lib/forms/ChipInput/OChipInput.types";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import {
  countConditions,
  findNode,
  findParent,
  groupLevel,
  groupNodes,
  insertNode,
  liftAutoGroups,
  makeCondition,
  nestLeftToRight,
  newFilterId,
  OPERATORS,
  removeNode,
  replaceNode,
  canUngroupNode,
  setGroupConnector,
  ungroupNode,
  type FilterCondition,
  type FilterConnector,
  type FilterDialect,
  type FilterField,
  type FilterFieldType,
  type FilterGroup,
  type FilterNode,
  type FilterOperatorId,
  NUMBER_PATTERN,
} from "@/utils/query/filterBar";
import {
  flattenedFieldName,
  parseShorthand,
  type ShorthandFilter,
} from "@/utils/query/filterBarParser";
import { leafConditions } from "./codecs/types";
import { PLACEHOLDER } from "./codecs/dashboardFilterCodec";
import { arityFor, type FilterEditorConfig } from "./filterProfiles";
import type {
  FilterBarExtraSection,
  FilterValueLabel,
  LoadedFieldValues,
} from "./QueryFilterBar.types";

export type FilterBarStep = "field" | "operator" | "value";

/** The operator as dashboards and alerts name it; PromQL keeps its own regex symbols, and a profile may keep its page's own names. */
export const operatorName = (
  id: FilterOperatorId,
  dialect: FilterDialect,
  t: TranslateFn,
  names?: FilterEditorConfig["operatorNames"],
): I18nText => {
  const op = OPERATORS[id];
  const own = names?.[id];
  if (own) return t(own);
  if (dialect === "promql" && op.promqlSymbol) return raw(op.promqlSymbol);
  if (op.nameKey) return t(op.nameKey);
  return raw(op.symbol);
};

export interface FilterBarDraft {
  field: string;
  operator: FilterOperatorId | null;
  values: string[];
}

export interface FilterBarEditorOptions {
  tree: Ref<FilterGroup>;
  fields: Ref<FilterField[]>;
  config: Ref<FilterEditorConfig>;
  loadValues: Ref<
    ((field: string, search: string) => Promise<string[] | LoadedFieldValues>) | undefined
  >;
  /** Values offered before the loaded ones for every field, e.g. dashboard `$variables`. */
  extraValues?: Ref<((field: string) => string[]) | undefined>;
  valueLabel?: Ref<((field: string, value: string) => FilterValueLabel | undefined) | undefined>;
  /** Host rows listed above the fields while the bar is empty and nothing is typed. */
  extraSuggestions?: Ref<FilterBarExtraSection | undefined>;
  selectExtra?: (key: string, event: MouseEvent | KeyboardEvent) => void;
  t: TranslateFn;
  commit: (next: FilterGroup) => void;
  submit: () => void;
  /** Enter itself turned the typed text or ticked values into a chip, after the tree was committed. */
  enterCommit?: () => void;
}

const MAX_ROWS = 100;
const VALUE_DEBOUNCE_MS = 200;
const FREE_TEXT_KEY = "\u0000free-text";
const SHORTHAND_KEY = "\u0000shorthand";
const CUSTOM_KEY = "\u0000custom";
const CUSTOM_FIELD_KEY = "\u0000custom-field";
const GROUP_KEY = "\u0000group";
const FUNCTION_KEY_PREFIX = "\u0000fn:";
const FUNCTION_START_PREFIX = "\u0000fn-start:";
const JOIN_KEY_PREFIX = "\u0000join:";
const EXTRA_KEY_PREFIX = "extra-";
// The search functions a typed word offers, and the chip operator each becomes.
const SEARCH_FUNCTIONS: [string, FilterOperatorId][] = [
  ["str_match", "contains"],
  ["str_match_ignore_case", "contains_ci"],
  ["re_match", "regex"],
  ["re_not_match", "not_regex"],
];
const PROMQL_LABEL_NAME = /^[A-Za-z_]\w*$/;
// Engine pages take dotted payload paths (a workflow's `meta.severity`), so SQL names allow what the shorthand parser does.
const SQL_FIELD_NAME = /^[A-Za-z_@][\w.@-]*$/;
const EXACT_VALUE_OPERATORS = new Set<FilterOperatorId>(["eq", "neq", "in", "not_in"]);
// Pattern and text operators take any text on a number column, so only these compare against a number.
const NUMERIC_OPERATORS = new Set<FilterOperatorId>([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "not_in",
]);

const TYPE_ICONS: Record<FilterFieldType, IconName> = {
  string: "text-fields",
  number: "tag",
  boolean: "toggle-off",
};

const rankByMatch = (
  names: string[],
  needle: string,
  labelOf: (name: string) => string | undefined = () => undefined,
): string[] => {
  if (!needle) return names;
  const lower = needle.toLowerCase();
  const prefix: string[] = [];
  const inner: string[] = [];
  for (const name of names) {
    const hits = [name, labelOf(name) ?? ""]
      .map((text) => text.toLowerCase().indexOf(lower))
      .filter((at) => at >= 0);
    const index = hits.length ? Math.min(...hits) : -1;
    if (index === 0) prefix.push(name);
    else if (index > 0) inner.push(name);
  }
  return [...prefix, ...inner];
};

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Whole-word description hits rank above substring ones, so the "in" inside "contains" stays behind IN.
// Substring hits stay last for partial words and for CJK, which has no spaces between words.
const operatorTier = (needle: string, names: string[], description: string): number => {
  const lower = names.map((name) => name.toLowerCase());
  if (lower.some((name) => name.startsWith(needle))) return 0;
  if (lower.some((name) => name.split(/[\s()]+/).some((word) => word.startsWith(needle)))) return 1;
  const text = description.toLowerCase();
  const word = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(needle)}($|[^\\p{L}\\p{N}])`, "u");
  if (word.test(text)) return 2;
  return text.includes(needle) ? 3 : -1;
};

/** A variable in any form the dashboard codec substitutes, or wrapped as `(${x})`. */
export const isVariable = (value: string): boolean => {
  const bare = value.startsWith("(") && value.endsWith(")") ? value.slice(1, -1) : value;
  return PLACEHOLDER.test(bare);
};

/** A number the SQL writer leaves unquoted, or a variable where the bar has variables. */
export const isNumberOrVariable = (value: string, variables: boolean): boolean =>
  NUMBER_PATTERN.test(value) || (variables && isVariable(value));

export function useFilterBarEditor(options: FilterBarEditorOptions) {
  const { tree, fields, config, t } = options;
  const dialect = computed<FilterDialect>(() => config.value.dialect);
  // Absent in a bare mount, where only the literal `_timestamp` is known.
  const store = inject<{ state: { zoConfig?: { timestamp_column?: string } } } | null>(
    storeKey,
    null,
  );

  const text = ref("");
  const open = ref(false);
  const step = ref<FilterBarStep>("field");
  const draft = ref<FilterBarDraft | null>(null);
  const editingId = ref<string | null>(null);
  // The one part of an existing chip being changed; null while a whole condition is built.
  const editPart = ref<FilterBarStep | null>(null);
  const pendingConnector = ref<FilterConnector>("AND");
  // The caret sits in group `openGroupId` (the root when null), before node `caretBeforeId` (at the end when null).
  const openGroupId = ref<string | null>(null);
  const caretBeforeId = ref<string | null>(null);
  const armedId = ref<string | null>(null);
  const values = ref<string[]>([]);
  const valuesLoading = ref(false);
  // Hours the last lookup was narrowed to, when it covered only part of the page's range.
  const valuesCappedToHours = ref<number | null>(null);
  // The value of a chip being edited, until the user types over it.
  const editedValue = ref<string | null>(null);

  let valueTimer: ReturnType<typeof setTimeout> | undefined;
  let valueRequest = 0;

  const advanced = computed(
    () => config.value.connectors !== "and-only" && config.value.connectors !== "any-of-groups",
  );
  const fieldMap = computed(() => new Map(fields.value.map((field) => [field.name, field])));
  const typeOf = (field: string): FilterFieldType => fieldMap.value.get(field)?.type ?? "string";
  const draftType = computed<FilterFieldType>(() => typeOf(draft.value?.field ?? ""));
  // A host that lists `$variables` substitutes them; elsewhere a `$x` reaches the query as text.
  const variables = computed(() => Boolean(options.extraValues?.value));
  const fitsField = (field: string, operator: FilterOperatorId | null, value: string) =>
    typeOf(field) !== "number" ||
    !operator ||
    !NUMERIC_OPERATORS.has(operator) ||
    isNumberOrVariable(value, variables.value);
  // Only typed text is checked; a value picked from the list, a saved one included, is taken as listed.
  const acceptsTyped = (value: string) =>
    fitsField(draft.value?.field ?? "", draft.value?.operator ?? null, value);
  // An operator the field does not offer is picked again, so only an allowed one checks its value.
  const shorthandFits = ({ field, operator, value }: ShorthandFilter) =>
    !allows(field, operator) || fitsField(field, operator, value);
  // `http.req-id` is stored as `http_req_id`; a name typed as-is wins when the stream has it.
  const readShorthand = (input: string): ShorthandFilter | null => {
    const parsed = parseShorthand(input);
    if (!parsed || fieldMap.value.has(parsed.field)) return parsed;
    const stored = flattenedFieldName(parsed.field);
    return fieldMap.value.has(stored) ? { ...parsed, field: stored } : parsed;
  };
  const numberHint = () =>
    t(variables.value ? "filterBar.numberOrVariable" : "filterBar.numberOnly");
  const arityOf = (id: FilterOperatorId) => arityFor(config.value, id);
  const multiValue = computed(() =>
    draft.value?.operator ? arityOf(draft.value.operator) === "many" : false,
  );
  const operatorIdsOf = (field: string): FilterOperatorId[] => {
    const own = fieldMap.value.get(field)?.operators;
    const byType = config.value.operators[typeOf(field)];
    return own ? byType.filter((id) => own.includes(id)) : byType;
  };
  const allows = (field: string, id: FilterOperatorId) => operatorIdsOf(field).includes(id);

  const groupIn = (base: FilterGroup): FilterGroup => {
    const group = openGroupId.value ? findNode(base, openGroupId.value) : undefined;
    return group?.kind === "group" ? group : base;
  };
  const indexIn = (group: FilterGroup): number => {
    const at = caretBeforeId.value
      ? group.items.findIndex((item) => item.id === caretBeforeId.value)
      : -1;
    return at < 0 ? group.items.length : at;
  };

  const targetGroup = computed<FilterGroup>(() => groupIn(tree.value));
  /** Where in the caret's group a new node lands. */
  const caretIndex = computed(() => indexIn(targetGroup.value));

  const maxConditions = computed(() => config.value.limits.maxConditions);
  const maxValues = computed(() => config.value.limits.maxValues);
  /** Adding another condition would pass the profile's limit. */
  const atConditionLimit = computed(
    () => maxConditions.value !== undefined && countConditions(tree.value) >= maxConditions.value,
  );
  const valuesAtLimit = computed(
    () =>
      multiValue.value &&
      maxValues.value !== undefined &&
      (draft.value?.values.length ?? 0) >= maxValues.value,
  );

  /** A new group may open inside `groupId` (the root when null) without passing the depth limit. */
  function canGroupIn(groupId: string | null): boolean {
    const max = config.value.maxDepth;
    if (max === null) return true;
    return groupLevel(tree.value, groupId ?? tree.value.id) < max;
  }

  const usedFields = computed(
    () => new Set(leafConditions(tree.value).map((node: FilterCondition) => node.field)),
  );

  // A label may repeat across OR groups but not within one, the group being edited or the caret's.
  const usedInGroup = computed<Set<string>>(() => {
    if (config.value.connectors !== "any-of-groups") return new Set();
    const group = editingId.value
      ? (findParent(tree.value, editingId.value) ?? tree.value)
      : targetGroup.value;
    return new Set(group.items.flatMap((item) => (item.kind === "condition" ? [item.field] : [])));
  });

  // Per-group connectors: a group's AND/OR is set once its second item exists, and later items follow it.
  const groupConnector = (group: FilterGroup): FilterConnector | null =>
    config.value.connectors === "per-group" && group.items.length > 1
      ? group.items[1].connector
      : null;

  const nextConnector = computed<FilterConnector>(() => {
    if (!advanced.value) return "AND";
    return groupConnector(targetGroup.value) ?? pendingConnector.value;
  });

  function reset() {
    editedValue.value = null;
    text.value = "";
    step.value = "field";
    draft.value = null;
    editingId.value = null;
    editPart.value = null;
    armedId.value = null;
  }

  const editedNode = computed(() => {
    const node = editingId.value ? findNode(tree.value, editingId.value) : undefined;
    return node?.kind === "condition" ? node : undefined;
  });

  const quoted = (value: string) => `'${value.replace(/'/g, "''")}'`;

  // A word that starts a function's name is that function, offered empty; any other word fills each one.
  function searchFunctionRows(needle: string): ChipInputSuggestion[] {
    const section = t("filterBar.functions");
    const offered: [string, FilterOperatorId][] = [
      ...(config.value.freeText ? [["match_all", "match_all"] as [string, FilterOperatorId]] : []),
      ...SEARCH_FUNCTIONS.filter(([, id]) => fields.value.some((field) => allows(field.name, id))),
    ];
    const word = needle.toLowerCase();
    const named = offered.filter(([fn]) => fn.startsWith(word));
    const icon = (id: FilterOperatorId): IconName => (id === "match_all" ? "search" : "function");
    if (named.length) {
      return named.map(([fn, id]) => ({
        key: `${FUNCTION_START_PREFIX}${id}`,
        label: raw(id === "match_all" ? `${fn}(…)` : `${fn}(…, …)`),
        detail: t(OPERATORS[id].labelKey),
        icon: icon(id),
        section,
      }));
    }
    return offered.map(([fn, id]) => ({
      key: id === "match_all" ? FREE_TEXT_KEY : `${FUNCTION_KEY_PREFIX}${id}`,
      label: raw(id === "match_all" ? `${fn}(${quoted(needle)})` : `${fn}(…, ${quoted(needle)})`),
      detail: t(OPERATORS[id].labelKey),
      icon: icon(id),
      section,
    }));
  }

  // Typed `and` / `or` switch the next join once Space follows; this row says so, and picking it does the same.
  function joinRow(needle: string): ChipInputSuggestion | null {
    const word = needle.toLowerCase();
    if ((word !== "and" && word !== "or") || !advanced.value || step.value !== "field") return null;
    if (editingId.value || draft.value || !targetGroup.value.items.length) return null;
    const connector = word.toUpperCase();
    return {
      key: `${JOIN_KEY_PREFIX}${connector}`,
      label: t("filterBar.joinWith", { connector }),
      detail: t("filterBar.joinKey"),
    };
  }

  const fieldSuggestions = computed<ChipInputSuggestion[]>(() => {
    const needle = text.value.trim();
    const rows: ChipInputSuggestion[] = [];
    if (!editingId.value && atConditionLimit.value) return rows;
    const join = joinRow(needle);
    if (join) rows.push(join);
    const editedField = editedNode.value?.field;
    const unique = config.value.limits.uniqueFields;
    // Every way to name a field honours one-condition-per-field, not just the picked list.
    const taken = (name: string) => unique && name !== editedField && usedFields.value.has(name);
    // A picked search function waits for its field, so only fields that take its operator are listed.
    const pending = !editingId.value ? (draft.value?.operator ?? null) : null;
    const shorthand = pending ? null : readShorthand(needle);
    if (shorthand && fieldMap.value.has(shorthand.field) && !taken(shorthand.field)) {
      rows.push({
        key: SHORTHAND_KEY,
        label: raw(
          `${shorthand.field} ${operatorName(shorthand.operator, dialect.value, t, config.value.operatorNames)} ${shorthand.value}`,
        ),
        // Picking it is refused while the value does not fit, so the row says why.
        detail: shorthandFits(shorthand) ? t("filterBar.addFilter") : numberHint(),
        icon: "filter-list",
      });
    }
    const names = rankByMatch(
      fields.value
        .map((field) => field.name)
        .filter((name) => !taken(name) && (!pending || allows(name, pending)))
        // Suggested never, but a name typed in full or being edited stays reachable.
        .filter(
          (name) =>
            name === editedField ||
            name === needle ||
            !isTimestampColumn(name, store?.state?.zoConfig?.timestamp_column),
        )
        // A label typed in full stays reachable, for matchers like job!="a", job!="b".
        .filter((name) => name === editedField || name === needle || !usedInGroup.value.has(name)),
      needle,
      (name) => fieldMap.value.get(name)?.label,
    ).slice(0, MAX_ROWS);
    for (const name of names) {
      const type = fieldMap.value.get(name)!.type;
      rows.push({
        key: name,
        label: raw(fieldMap.value.get(name)!.label ?? name),
        detail: t(`filterBar.types.${type}`),
        icon: TYPE_ICONS[type],
        selected: editPart.value === "field" && editedNode.value?.field === name,
      });
    }
    if (
      needle &&
      config.value.allowCustomFields &&
      !fieldMap.value.has(needle) &&
      !taken(needle) &&
      (
        config.value.customFieldPattern ??
        (dialect.value === "promql" ? PROMQL_LABEL_NAME : SQL_FIELD_NAME)
      ).test(needle)
    ) {
      rows.push({
        key: CUSTOM_FIELD_KEY,
        label: t(dialect.value === "promql" ? "filterBar.useLabel" : "filterBar.useField", {
          field: needle,
        }),
        icon: "add",
      });
    }
    if (needle && config.value.searchFunctions && !editingId.value && !shorthand) {
      if (!pending) rows.push(...searchFunctionRows(needle));
    } else if (needle && config.value.freeText && dialect.value === "sql" && !shorthand) {
      const row: ChipInputSuggestion = {
        key: FREE_TEXT_KEY,
        label: t("filterBar.searchText", { text: needle }),
        icon: "search",
      };
      if (names.length) rows.push(row);
      else rows.unshift(row);
    }
    if (!needle && !editingId.value && !draft.value && canGroupIn(openGroupId.value)) {
      rows.push({ key: GROUP_KEY, label: t("filterBar.startGroup"), icon: "data-object" });
    }
    return rows;
  });

  const operatorSuggestions = computed<ChipInputSuggestion[]>(() => {
    const needle = text.value.trim().toLowerCase();
    const ops = operatorIdsOf(draft.value?.field ?? "").map((id) => OPERATORS[id]);
    const ranked = needle
      ? ops
          .map((op) => ({
            op,
            tier: operatorTier(
              needle,
              [operatorName(op.id, dialect.value, t, config.value.operatorNames), op.symbol],
              t(op.labelKey),
            ),
          }))
          .filter(({ tier }) => tier >= 0)
          .sort((a, b) => a.tier - b.tier)
          .map(({ op }) => op)
      : ops;
    return ranked.map((op) => ({
      key: op.id,
      label: operatorName(op.id, dialect.value, t, config.value.operatorNames),
      detail: t(op.labelKey),
      selected: editPart.value === "operator" && editedNode.value?.operator === op.id,
    }));
  });

  const valueSuggestions = computed<ChipInputSuggestion[]>(() => {
    const needle = editedValue.value === null ? text.value.trim() : "";
    const extras = options.extraValues?.value?.(draft.value?.field ?? "") ?? [];
    const fetched = draftType.value === "boolean" ? ["true", "false"] : values.value;
    const loaded = [...extras, ...fetched.filter((value) => !extras.includes(value))];
    const chosen = new Set(draft.value?.values ?? []);
    // A picked value missing from the loaded list stays listed, so it can still be unticked.
    const typedPicks = multiValue.value ? [...chosen].filter((v) => !loaded.includes(v)) : [];
    const pinned = editedValue.value !== null ? [editedValue.value] : typedPicks;
    const source = [...pinned, ...loaded.filter((v) => !pinned.includes(v))];
    const matched = rankByMatch(source, needle);
    // `Error` and `error` are different values; the one typed exactly comes first and takes Enter.
    const ranked = (
      needle && source.includes(needle) ? [needle, ...matched.filter((v) => v !== needle)] : matched
    ).slice(0, MAX_ROWS);
    const named = (value: string) => options.valueLabel?.value?.(draft.value?.field ?? "", value);
    const rows: ChipInputSuggestion[] = ranked.map((value) => {
      const name = named(value);
      return {
        key: value,
        label: raw(name?.label || (value === "" ? t("filterBar.emptyValue") : value)),
        ...(name?.detail ? { detail: name.detail } : {}),
        selected: multiValue.value && chosen.has(value),
      };
    });
    if (needle && !source.includes(needle) && acceptsTyped(needle)) {
      const row: ChipInputSuggestion = {
        key: CUSTOM_KEY,
        label: t("filterBar.useValue", { value: needle }),
        icon: "add",
      };
      // Typed text is a pattern or bound for other operators, so only exact text matches defer to a known value.
      const exact =
        draftType.value === "string" && EXACT_VALUE_OPERATORS.has(draft.value!.operator!);
      const lower = needle.toLowerCase();
      const caseOnly = ranked.some((value) => value.toLowerCase() === lower);
      if (valuesAtLimit.value && !chosen.has(needle)) return rows;
      if (exact && rows.length && !caseOnly) rows.push(row);
      else rows.unshift(row);
    }
    return rows;
  });

  /** One line in place of the list while typed text cannot be committed. */
  const valueHint = computed<I18nText | undefined>(() => {
    if (step.value !== "value" || editedValue.value !== null) return undefined;
    const typed = text.value.trim();
    return typed && !acceptsTyped(typed) ? numberHint() : undefined;
  });

  const extraRows = computed<ChipInputSuggestion[]>(() => {
    const extra = options.extraSuggestions?.value;
    if (!extra || text.value.trim() || editingId.value || draft.value || tree.value.items.length)
      return [];
    return extra.rows.map((row) => ({
      ...row,
      key: `${EXTRA_KEY_PREFIX}${row.key}`,
      section: extra.title,
    }));
  });

  const suggestions = computed(() => {
    if (step.value === "operator") return operatorSuggestions.value;
    if (step.value === "value") return valueSuggestions.value;
    return [...extraRows.value, ...fieldSuggestions.value];
  });

  const autoHighlight = computed(() => {
    if (step.value === "field") return text.value.trim() !== "";
    if (step.value === "value" && multiValue.value) {
      return text.value.trim() !== "" || !draft.value?.values.length;
    }
    return true;
  });

  const fieldEmptyText = computed<I18nText | undefined>(() =>
    !editingId.value && atConditionLimit.value
      ? t(
          "filterBar.limits.conditions",
          { count: maxConditions.value ?? 0 },
          maxConditions.value ?? 0,
        )
      : undefined,
  );

  const searchPlaceholder = computed<I18nText>(() => {
    if (step.value === "operator") return t("filterBar.searchOperators");
    if (step.value === "value") {
      return multiValue.value ? t("filterBar.searchValues") : t("filterBar.searchValue");
    }
    return t(dialect.value === "promql" ? "filterBar.searchLabels" : "filterBar.searchFields");
  });

  // An answer still in flight belongs to the step being left, so it must not land in the next one.
  function dropValues() {
    clearTimeout(valueTimer);
    valueRequest++;
    values.value = [];
    valuesLoading.value = false;
    valuesCappedToHours.value = null;
  }

  // Not cached here: a host's loader reads its stream, metric or time range at call time, and caches by them itself.
  async function fetchValues(field: string, search: string) {
    const loader = options.loadValues.value;
    if (!loader || draftType.value === "boolean") {
      dropValues();
      return;
    }
    const request = ++valueRequest;
    valuesLoading.value = true;
    try {
      const result = await loader(field, search);
      if (request === valueRequest) {
        valuesCappedToHours.value = Array.isArray(result) ? null : (result.cappedToHours ?? null);
        values.value = Array.isArray(result) ? result : result.values;
      }
    } catch {
      if (request === valueRequest) {
        values.value = [];
        valuesCappedToHours.value = null;
      }
    } finally {
      if (request === valueRequest) valuesLoading.value = false;
    }
  }

  // A typed needle is passed to the loader so high-cardinality fields search server side; a new loader reloads.
  watch(
    [step, () => draft.value?.field, text, options.loadValues],
    ([currentStep, field, typed]) => {
      if (currentStep !== "value" || !field) return;
      clearTimeout(valueTimer);
      const search = editedValue.value === null ? typed.trim() : "";
      valueTimer = setTimeout(() => fetchValues(field, search), search ? VALUE_DEBOUNCE_MS : 0);
    },
  );

  function startDraft(field: string) {
    dropValues();
    draft.value = { field, operator: null, values: [] };
    text.value = "";
    step.value = "operator";
  }

  // Counts chips committed, so a key handler can tell whether its Enter produced one.
  let commitSeq = 0;
  const isEnter = (event: MouseEvent | KeyboardEvent) =>
    "key" in event && event.key === "Enter" && !event.metaKey && !event.ctrlKey;
  const reportEnterCommit = (seq: number, event: MouseEvent | KeyboardEvent) => {
    if (commitSeq !== seq && isEnter(event)) options.enterCommit?.();
  };

  function commitDraft() {
    const current = draft.value;
    if (!current?.operator) return;
    const filled = current.values;
    if (arityOf(current.operator) !== "none" && !filled.length) return;
    commitSeq++;
    let next: FilterGroup;
    if (editingId.value) {
      const previous = findNode(tree.value, editingId.value);
      const edited = { field: current.field, operator: current.operator, values: filled };
      // The saved payload rides along, so the codec merges the edit onto it.
      let merged: FilterCondition | null = null;
      if (previous?.kind === "condition") {
        merged = { ...previous, ...edited };
        // An `IS TRUE` spelling only fits the field and `=` / `!=` it was typed with.
        if (previous.field !== current.field || previous.operator !== current.operator)
          delete merged.isSpelling;
      }
      next = merged
        ? replaceNode(tree.value, editingId.value, merged)
        : replaceNode(tree.value, editingId.value, {
            ...makeCondition(current.field, current.operator, filled),
            id: editingId.value,
          });
    } else {
      const condition = makeCondition(current.field, current.operator, filled, nextConnector.value);
      next = nestUpFrom(place(tree.value, condition), targetGroup.value.id);
    }
    const wasEditing = Boolean(editingId.value);
    pendingConnector.value = "AND";
    reset();
    options.commit(next);
    open.value = !wasEditing;
  }

  // A new condition keeps the chip's value when it still takes one.
  function changeOperator(id: FilterOperatorId) {
    const kept = draft.value!.values;
    const arity = arityOf(id);
    const values = arity === "none" ? [] : arity === "one" ? kept.slice(0, 1) : kept;
    draft.value = { ...draft.value!, operator: id, values };
    text.value = "";
    if (arity === "none" || values.length) return commitDraft();
    editPart.value = null;
    step.value = "value";
  }

  // A new field keeps the condition and value when the condition still fits its type.
  function changeField(field: string) {
    const current = draft.value!;
    if (current.operator && allows(field, current.operator)) {
      // Values typed for a text field may not fit a number one; those are asked for again.
      const fits = current.values.every((value) => fitsField(field, current.operator, value));
      draft.value = { ...current, field, values: fits ? current.values : [] };
      // A function picked by name has no value yet, so it is asked for next.
      if (fits && (current.values.length || arityOf(current.operator) === "none"))
        return commitDraft();
      dropValues();
      text.value = "";
      editPart.value = null;
      step.value = "value";
      return;
    }
    editPart.value = null;
    startDraft(field);
  }

  function pickOperator(id: FilterOperatorId) {
    if (!draft.value) return;
    if (editPart.value === "operator") return changeOperator(id);
    draft.value = { ...draft.value, operator: id, values: [] };
    text.value = "";
    if (arityOf(id) === "none") commitDraft();
    else step.value = "value";
  }

  function addValue(value: string) {
    if (!draft.value) return;
    if (!multiValue.value) {
      draft.value = { ...draft.value, values: [value] };
      commitDraft();
      return;
    }
    const chosen = draft.value.values;
    if (!chosen.includes(value) && valuesAtLimit.value) return;
    draft.value = {
      ...draft.value,
      values: chosen.includes(value) ? chosen.filter((v) => v !== value) : [...chosen, value],
    };
    text.value = "";
  }

  function addShorthand() {
    const shorthand = readShorthand(text.value.trim());
    if (!shorthand || !shorthandFits(shorthand)) return;
    const allowed = allows(shorthand.field, shorthand.operator);
    startDraft(shorthand.field);
    if (!allowed) return;
    draft.value = {
      field: shorthand.field,
      operator: shorthand.operator,
      values: [shorthand.value],
    };
    commitDraft();
  }

  function selectField(key: string) {
    if (key === GROUP_KEY) return startGroup();
    if (key.startsWith(JOIN_KEY_PREFIX))
      return chooseConnector(key.slice(JOIN_KEY_PREFIX.length) as FilterConnector);
    if (key === SHORTHAND_KEY) return addShorthand();
    const named = key.startsWith(FUNCTION_START_PREFIX);
    if (named || key.startsWith(FUNCTION_KEY_PREFIX)) {
      dropValues();
      const prefix = named ? FUNCTION_START_PREFIX : FUNCTION_KEY_PREFIX;
      const operator = key.slice(prefix.length) as FilterOperatorId;
      draft.value = { field: "", operator, values: named ? [] : [text.value.trim()] };
      text.value = "";
      // match_all takes no field, so its text comes next.
      if (operator === "match_all") step.value = "value";
      // Picking the field then goes through changeField, which keeps the operator and value.
      else editPart.value = "field";
      return;
    }
    if (key === FREE_TEXT_KEY) {
      draft.value = { field: "", operator: "match_all", values: [text.value.trim()] };
      return commitDraft();
    }
    const field = key === CUSTOM_FIELD_KEY ? text.value.trim() : key;
    if (editPart.value === "field" && draft.value) return changeField(field);
    startDraft(field);
  }

  function select(key: string, event: MouseEvent | KeyboardEvent) {
    const seq = commitSeq;
    selectRow(key, event);
    reportEnterCommit(seq, event);
  }

  function selectRow(key: string, event: MouseEvent | KeyboardEvent) {
    armedId.value = null;
    if (extraRows.value.some((row) => row.key === key)) {
      open.value = false;
      return options.selectExtra?.(key.slice(EXTRA_KEY_PREFIX.length), event);
    }
    if (step.value === "field") return selectField(key);
    if (step.value === "operator") return pickOperator(key as FilterOperatorId);
    addValue(key === CUSTOM_KEY ? text.value.trim() : key);
  }

  function onEnter() {
    const seq = commitSeq;
    enterOnCaret();
    if (commitSeq !== seq) options.enterCommit?.();
  }

  function enterOnCaret() {
    if (step.value === "value") {
      const typed = text.value.trim();
      if (typed) return acceptsTyped(typed) ? addValue(typed) : undefined;
      if (multiValue.value && draft.value?.values.length) return commitDraft();
      return;
    }
    if (step.value === "field" && !text.value.trim() && !draft.value) {
      open.value = false;
      options.submit();
    }
  }

  function applyValues() {
    const seq = commitSeq;
    if (multiValue.value && draft.value?.values.length) commitDraft();
    if (commitSeq !== seq) options.enterCommit?.();
  }

  /** Applies what a half-built chip already holds, so leaving the bar never drops a filter unseen. */
  function commitPending() {
    if (editingId.value || !draft.value?.operator) return;
    const typed = step.value === "value" ? text.value.trim() : "";
    if (typed && (!multiValue.value || !draft.value.values.includes(typed))) addValue(typed);
    if (draft.value) commitDraft();
  }

  /** Ctrl/Cmd+Enter: what is typed or ticked becomes a condition too, so the run that follows includes it. */
  function commitForRun() {
    const typed = text.value.trim();
    if (step.value === "value" && draft.value) {
      if (typed && !draft.value.values.includes(typed)) addValue(typed);
      if (multiValue.value && draft.value?.values.length) commitDraft();
    } else if (step.value === "field" && typed && !draft.value) {
      const offered = fieldSuggestions.value.map((row) => row.key);
      if (offered.includes(SHORTHAND_KEY)) addShorthand();
      else if (offered.includes(FREE_TEXT_KEY)) selectField(FREE_TEXT_KEY);
    }
    open.value = false;
  }

  function onSeparator() {
    const typed = text.value.trim();
    if (step.value === "value" && multiValue.value && typed && acceptsTyped(typed)) addValue(typed);
  }

  /** Puts `node` at the caret; at the front of a group the old first item takes the connector typed for the join. */
  function place(base: FilterGroup, node: FilterNode): FilterGroup {
    const group = groupIn(base);
    const index = indexIn(group);
    const first = group.items[0];
    if (index > 0 || !first) return insertNode(base, node, group.id, index);
    const moved =
      first.connector === node.connector
        ? base
        : replaceNode(base, first.id, { ...first, connector: node.connector });
    return insertNode(moved, { ...node, connector: first.connector }, group.id, 0);
  }

  // A per-item group never mixes AND and OR, so the chips read left to right exactly as the SQL runs.
  function nestMixed(base: FilterGroup, groupId: string): FilterGroup {
    if (config.value.connectors !== "per-item") return base;
    const group = groupId === base.id ? base : findNode(base, groupId);
    if (group?.kind !== "group") return base;
    const items = nestLeftToRight(group.items);
    if (items === group.items) return base;
    const next =
      group.id === base.id ? { ...base, items } : replaceNode(base, group.id, { ...group, items });
    followCaret(next);
    return next;
  }

  // A group started empty joins its level only when its first condition lands, so nest every level above too.
  function nestUpFrom(base: FilterGroup, groupId: string): FilterGroup {
    let next = base;
    for (let id: string | undefined = groupId; id; id = findParent(next, id)?.id)
      next = nestMixed(next, id);
    return next;
  }

  // The chip after the caret may now sit in another group; the caret goes with it.
  function followCaret(next: FilterGroup) {
    const holder = caretBeforeId.value ? findParent(next, caretBeforeId.value) : undefined;
    if (holder) openGroupId.value = holder.id === next.id ? null : holder.id;
  }

  /** Drops the empty group the caret leaves, and any parent that empties with it, but never `keepId`. */
  function dropAbandoned(base: FilterGroup, fromId: string, keepId: string): FilterGroup {
    let id: string | undefined = fromId;
    let next = base;
    while (id && id !== keepId && id !== next.id) {
      const group = findNode(next, id);
      if (group?.kind !== "group" || group.items.length) break;
      const parent = findParent(next, id);
      if (!parent) break;
      // Only this group goes; removeNode would also prune empty groups the user never touched.
      const items = parent.items.filter((item) => item.id !== id);
      next =
        parent.id === next.id
          ? { ...next, items }
          : replaceNode(next, parent.id, { ...parent, items });
      id = parent.id;
    }
    return next;
  }

  /** Moves the caret to group `groupId` before node `beforeId`; returns the tree without the group it abandoned. */
  function moveTo(base: FilterGroup, groupId: string, beforeId: string | null): FilterGroup {
    const from = openGroupId.value;
    const next = from && from !== groupId ? dropAbandoned(base, from, groupId) : base;
    openGroupId.value = groupId === base.id ? null : groupId;
    caretBeforeId.value = beforeId;
    armedId.value = null;
    pendingConnector.value = "AND";
    // Typed text belongs to where it was typed.
    text.value = "";
    return next;
  }

  function moveCaretTo(groupId: string | null, beforeId: string | null = null) {
    const next = moveTo(tree.value, groupId ?? tree.value.id, beforeId);
    if (next !== tree.value) options.commit(next);
  }

  /** Opens a new group at the caret (or at the end of `parentId`), so the next conditions land in it. */
  function startGroup(parentId?: string | null) {
    const parent = parentId === undefined ? openGroupId.value : parentId;
    if (!canGroupIn(parent) || atConditionLimit.value) return;
    let next = tree.value;
    if ((parent ?? next.id) !== (openGroupId.value ?? next.id)) {
      next = moveTo(next, parent ?? next.id, null);
    }
    const siblings = groupIn(next);
    const group: FilterNode = {
      kind: "group",
      id: newFilterId(),
      connector: advanced.value ? (groupConnector(siblings) ?? pendingConnector.value) : "AND",
      items: [],
    };
    // Nesting waits for the group's first condition, so a group left empty leaves the row as it was.
    next = place(next, group);
    pendingConnector.value = "AND";
    text.value = "";
    openGroupId.value = group.id;
    caretBeforeId.value = null;
    options.commit(next);
  }

  /** Steps out of the open group to just after it; an empty one is dropped. */
  function closeGroup() {
    const id = openGroupId.value;
    if (!id) return;
    const parent = findParent(tree.value, id);
    if (!parent) return moveCaretTo(null);
    const at = parent.items.findIndex((item) => item.id === id);
    moveCaretTo(parent.id, parent.items[at + 1]?.id ?? null);
  }

  /** Drops every open group that is still empty and puts the caret back at the end of the root. */
  function leaveGroups() {
    moveCaretTo(null);
  }

  /** Starts a new condition at the end of group `groupId` (the root when null). */
  function addIn(groupId: string | null) {
    reset();
    moveCaretTo(groupId && groupId !== tree.value.id ? groupId : null);
    dropValues();
    open.value = true;
  }

  /** Starts a new condition right after node `id`, in the same group. */
  function addAfter(id: string) {
    const parent = findParent(tree.value, id);
    if (!parent) return;
    reset();
    const at = parent.items.findIndex((item) => item.id === id);
    moveCaretTo(parent.id, parent.items[at + 1]?.id ?? null);
    dropValues();
    open.value = true;
  }

  /** Steps the caret one place left or right through the tree, entering and leaving groups. */
  function moveCaret(step: -1 | 1): boolean {
    if (draft.value || editingId.value) return false;
    const group = targetGroup.value;
    const index = caretIndex.value;
    const near = group.items[step > 0 ? index : index - 1];
    if (near?.kind === "group") {
      moveCaretTo(near.id, step > 0 ? (near.items[0]?.id ?? null) : null);
      return true;
    }
    if (near) {
      moveCaretTo(group.id, step > 0 ? (group.items[index + 1]?.id ?? null) : near.id);
      return true;
    }
    const parent = openGroupId.value ? findParent(tree.value, group.id) : undefined;
    if (!parent) return false;
    const at = parent.items.findIndex((item) => item.id === group.id);
    // An empty group is dropped on the way out, so the caret lands where it stood.
    const after = parent.items[at + 1]?.id ?? null;
    const before = group.items.length ? group.id : after;
    moveCaretTo(parent.id, step > 0 ? after : before);
    return true;
  }

  function toggleConnector(id: string) {
    const node = findNode(tree.value, id);
    if (!node) return;
    const next: FilterConnector = node.connector === "AND" ? "OR" : "AND";
    const parent = findParent(tree.value, id);
    if (config.value.connectors === "per-group" && parent)
      return options.commit(setGroupConnector(tree.value, parent.id, next));
    const flipped = replaceNode(tree.value, id, { ...node, connector: next });
    if (!parent) return options.commit(flipped);
    // A flip back undoes the nesting the first flip made, so the row reads as it did.
    const lifted = liftAutoGroups(flipped, parent.id);
    if (lifted !== flipped) followCaret(lifted);
    options.commit(nestMixed(lifted, parent.id));
  }

  function toggleNegate(id: string) {
    const node = findNode(tree.value, id);
    if (node?.kind !== "group") return;
    const { negate, ...rest } = node;
    options.commit(replaceNode(tree.value, id, negate ? rest : { ...rest, negate: true }));
  }

  function togglePendingConnector() {
    const next: FilterConnector = nextConnector.value === "AND" ? "OR" : "AND";
    if (groupConnector(targetGroup.value)) {
      return options.commit(setGroupConnector(tree.value, targetGroup.value.id, next));
    }
    pendingConnector.value = next;
  }

  // Advanced mode reads `(`, `)`, `and ` and `or ` as tokens the moment they are typed.
  function onTextChange(value: string) {
    text.value = value;
    editedValue.value = null;
    armedId.value = null;
    if (step.value !== "field" || config.value.connectors === "and-only") return;
    const typed = value.trimStart().toLowerCase();
    if (typed === "(" && canGroupIn(openGroupId.value)) {
      text.value = "";
      return startGroup();
    }
    if (typed === ")" && openGroupId.value) {
      text.value = "";
      return closeGroup();
    }
    const connector = /^(and|or)\s$/.exec(typed)?.[1];
    if (connector && advanced.value && targetGroup.value.items.length)
      chooseConnector(connector.toUpperCase() as FilterConnector);
  }

  function chooseConnector(chosen: FilterConnector) {
    text.value = "";
    if (groupConnector(targetGroup.value) && chosen !== nextConnector.value)
      togglePendingConnector();
    else pendingConnector.value = chosen;
  }

  function backspaceDraft(): boolean {
    if (step.value === "value" && draft.value?.operator === "match_all") {
      reset();
      return true;
    }
    if (step.value === "value") {
      if (multiValue.value && draft.value?.values.length) {
        draft.value = { ...draft.value, values: draft.value.values.slice(0, -1) };
      } else {
        draft.value = { ...draft.value!, operator: null, values: [] };
        step.value = "operator";
      }
      return true;
    }
    if (step.value === "operator") {
      const field = draft.value?.field ?? "";
      const wasEditing = editingId.value;
      reset();
      if (!wasEditing) text.value = field;
      return true;
    }
    if (draft.value && !editingId.value) {
      const typed = draft.value.values[0] ?? "";
      reset();
      text.value = typed;
      return true;
    }
    return false;
  }

  function onBackspace() {
    if (backspaceDraft()) return;
    if (pendingConnector.value === "OR") {
      pendingConnector.value = "AND";
      return;
    }
    const group = targetGroup.value;
    if (openGroupId.value && !group.items.length) return closeGroup();
    const previous = group.items[caretIndex.value - 1];
    if (!previous) return;
    // Like deleting a closing bracket, Backspace after a group steps into it.
    if (previous.kind === "group") return moveCaretTo(previous.id);
    if (armedId.value === previous.id) {
      armedId.value = null;
      options.commit(removeNode(tree.value, previous.id, openGroupId.value));
    } else armedId.value = previous.id;
  }

  function onDelete() {
    if (draft.value) return;
    const group = targetGroup.value;
    const index = caretIndex.value;
    const following = group.items[index];
    if (!following) return;
    if (following.kind === "group")
      return moveCaretTo(following.id, following.items[0]?.id ?? null);
    if (armedId.value === following.id) {
      armedId.value = null;
      caretBeforeId.value = group.items[index + 1]?.id ?? null;
      options.commit(removeNode(tree.value, following.id, openGroupId.value));
    } else armedId.value = following.id;
  }

  function onEscape() {
    if (draft.value) reset();
    // An empty group goes with its connector, as when the caret leaves it, so the row reads as before.
    if (openGroupId.value && !targetGroup.value.items.length) closeGroup();
  }

  function editCondition(id: string, part: FilterBarStep) {
    const node = findNode(tree.value, id);
    if (node?.kind !== "condition") return;
    reset();
    editingId.value = id;
    dropValues();
    open.value = true;
    if (node.operator === "match_all") {
      step.value = "field";
      text.value = node.values[0] ?? "";
      return;
    }
    const arity = arityOf(node.operator);
    const target: FilterBarStep = part === "value" && arity === "none" ? "operator" : part;
    editPart.value = target;
    step.value = target;
    if (target !== "value") {
      draft.value = {
        field: node.field,
        operator: target === "field" ? node.operator : null,
        values: [...node.values],
      };
      return;
    }
    draft.value = {
      field: node.field,
      operator: node.operator,
      values: arity === "many" ? [...node.values] : [],
    };
    if (arity === "one") {
      text.value = node.values[0] ?? "";
      editedValue.value = text.value;
    }
  }

  function removeCondition(id: string) {
    if (editingId.value === id) reset();
    if (caretBeforeId.value === id) {
      const parent = findParent(tree.value, id);
      const at = parent?.items.findIndex((item) => item.id === id) ?? -1;
      caretBeforeId.value = parent?.items[at + 1]?.id ?? null;
    }
    options.commit(removeNode(tree.value, id, openGroupId.value));
  }

  function setPendingConnector(connector: FilterConnector) {
    pendingConnector.value = connector;
  }

  const perGroup = computed(() => config.value.connectors === "per-group");

  /** Only offered where dropping the brackets leaves the filter meaning the same. */
  function canUngroup(id: string): boolean {
    if (config.value.connectors === "any-of-groups") return false;
    return canUngroupNode(tree.value, id);
  }

  // The node joined by connector `id`'s AND/OR and the one before it; null when nothing precedes it.
  function joinedPair(id: string) {
    const parent = findParent(tree.value, id);
    const index = parent?.items.findIndex((item) => item.id === id) ?? -1;
    if (!parent || index < 1) return null;
    return { parent, index, before: parent.items[index - 1], after: parent.items[index] };
  }

  /** What the ( ) on the AND/OR before node `id` does: join a group already there, or make a new one. */
  function canGroupAround(id: string): "group" | "join" | null {
    if (config.value.connectors === "any-of-groups") return null;
    const pair = joinedPair(id);
    if (!pair) return null;
    if ((pair.before.kind === "group") !== (pair.after.kind === "group")) return "join";
    return canGroupIn(pair.parent.id === tree.value.id ? null : pair.parent.id) ? "group" : null;
  }

  /** Brackets the two nodes either side of node `id`'s AND/OR; one already a group takes the other in. */
  function groupAround(id: string) {
    const pair = joinedPair(id);
    const mode = canGroupAround(id);
    if (!pair || !mode) return;
    const { parent, index, before, after } = pair;
    reset();
    if (mode === "group")
      return options.commit(groupNodes(tree.value, parent.id, index - 1, index + 1));
    // The joining node keeps the AND/OR it had with its neighbour, now inside the group.
    const group = (before.kind === "group" ? before : after) as FilterGroup;
    const items =
      before.kind === "group"
        ? [...group.items, after]
        : [
            { ...before, connector: after.connector },
            ...group.items.map((item, at) =>
              at === 0 ? { ...item, connector: after.connector } : item,
            ),
          ];
    const joined: FilterGroup = { ...group, connector: before.connector, items };
    const siblings = [
      ...parent.items.slice(0, index - 1),
      joined,
      ...parent.items.slice(index + 1),
    ];
    const next = { ...parent, items: siblings };
    options.commit(parent.id === tree.value.id ? next : replaceNode(tree.value, parent.id, next));
  }

  function ungroup(id: string) {
    if (!canUngroup(id)) return;
    const parent = findParent(tree.value, id);
    const group = findNode(tree.value, id);
    const after = parent?.items[parent.items.findIndex((item) => item.id === id) + 1]?.id ?? null;
    // The lifted items keep their ids, so a caret inside or before the group stays where it was.
    if (openGroupId.value === id) {
      openGroupId.value = parent && parent.id !== tree.value.id ? parent.id : null;
      caretBeforeId.value ??= after;
    } else if (caretBeforeId.value === id && group?.kind === "group") {
      caretBeforeId.value = group.items[0]?.id ?? after;
    }
    let next = ungroupNode(tree.value, id);
    if (perGroup.value && parent && group?.kind === "group") {
      const own = groupConnector(group) ?? groupConnector(parent);
      if (own) next = setGroupConnector(next, parent.id, own);
    }
    options.commit(next);
  }

  return {
    text,
    open,
    step,
    draft,
    editingId,
    editPart,
    pendingConnector,
    openGroupId,
    caretBeforeId,
    caretIndex,
    armedId,
    advanced,
    multiValue,
    suggestions,
    autoHighlight,
    searchPlaceholder,
    valuesLoading,
    valuesCappedToHours,
    targetGroup,
    select,
    onEnter,
    onSeparator,
    applyValues,
    commitPending,
    commitForRun,
    onTextChange,
    onBackspace,
    onDelete,
    onEscape,
    editCondition,
    removeCondition,
    startGroup,
    closeGroup,
    leaveGroups,
    addIn,
    addAfter,
    moveCaret,
    moveCaretTo,
    groupAround,
    canGroupAround,
    ungroup,
    canUngroup,
    canGroupIn,
    toggleConnector,
    toggleNegate,
    togglePendingConnector,
    setPendingConnector,
    nextConnector,
    atConditionLimit,
    valuesAtLimit,
    fieldEmptyText,
    valueHint,
    arityOf,
    reset,
  };
}
