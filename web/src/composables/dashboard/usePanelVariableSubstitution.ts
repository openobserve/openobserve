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

import {
  addLabelToPromQlQuery,
  escapeRegExp,
  promqlEscape,
  promqlStringContextAt,
  type PromqlStringContext,
} from "@/utils/query/promQLUtils";
import { addLabelsToSQlQuery, getStreamFromQuery } from "@/utils/query/sqlUtils";
import {
  formatDateVariable,
  formatInterval,
  formatRateInterval,
  getTimeInSecondsBasedOnUnit,
  getVariablesReferencedInQueries,
  normalizeVariableSyntax,
  replaceSqlVariablePlaceholders,
  replaceVariablePlaceholders,
  type VariableFormat,
  type VariablePlaceholder,
} from "@/utils/dashboard/variables/variablesUtils";
import { escapeSqlLiteral, type SqlLiteralSides } from "@/utils/queryUtils";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import { MIN_PERCENTILE_SAMPLES } from "@/utils/metrics/metricDefaults";
import {
  isQueryVariableAllPending,
  resolveQueryVariableValue,
} from "@/utils/dashboard/variables/queryVariableUtils";

/** Fallback for the server row cap (`ZO_QUERY_DEFAULT_LIMIT`) applied to dashboard SQL sent with `size: -1`. */
export const SQL_PANEL_ROW_LIMIT = 1000;

const formattedIntervalMs = (interval: { value: number; unit: string }): number =>
  getTimeInSecondsBasedOnUnit(interval.value, interval.unit) * 1000;

/** Rounds to a nice interval that is never below `floorMs`, since formatInterval rounds to the nearest step. */
const formatIntervalAtLeast = (rawMs: number, floorMs: number) => {
  let input = Math.max(rawMs, floorMs);
  let formatted = formatInterval(input);
  for (let step = 0; step < 200 && formattedIntervalMs(formatted) < floorMs; step++) {
    input *= 1.1;
    formatted = formatInterval(input);
  }
  return formatted;
};

/** A null context formats the raw values, as the variable metadata reports them. */
const formatPanelVariableValue = (
  variable: any,
  format: VariableFormat | undefined,
  queryType: any,
  context: PromqlStringContext | null,
  sides?: SqlLiteralSides,
): string => {
  const isPromql = queryType === "promql";
  // values picked from data are literals; custom and textbox values may be regex on purpose
  const regexLiteral = variable.type === "query_values" && context?.inRegexMatcher === true;
  const sqlEscape = (value: unknown) => escapeSqlLiteral(String(value));
  // the author's custom defaults copied into the value may be regex on purpose
  const keptRegex = new Set<unknown>(variable.customMultiSelectValue ?? []);
  const promqlValue = (value: unknown) => {
    // a null list entry joins as "", the way Array.join writes it
    const text = value === null || value === undefined ? "" : String(value);
    const literal =
      regexLiteral && text !== SELECT_ALL_VALUE && !keptRegex.has(text) ? escapeRegExp(text) : text;
    const quote = context?.quote;
    return quote === '"' || quote === "'" ? promqlEscape(literal, quote) : literal;
  };
  const escape = (value: unknown) =>
    isPromql ? promqlValue(value) : escapeSqlLiteral(String(value), sides);
  const resolved = resolveQueryVariableValue(variable);

  if (!Array.isArray(resolved)) {
    // a date variable prints in its effective format; a null value is the All sentinel
    const dateText = formatDateVariable(variable, format);
    return escape(dateText ?? (resolved === null ? SELECT_ALL_VALUE : resolved));
  }

  // If no data found (empty array), use SELECT_ALL_VALUE
  const values = resolved.length === 0 ? [SELECT_ALL_VALUE] : resolved;
  const singleQuoted = values.map((value: unknown) => `'${sqlEscape(value)}'`).join(",") || "''";
  switch (format) {
    case "csv":
      return values.join(",");
    case "pipe":
      return values.join("|");
    case "doublequote":
      return (
        values
          .map((value: unknown) =>
            isPromql && context ? `"${promqlEscape(String(value))}"` : `"${String(value)}"`,
          )
          .join(",") || '""'
      );
    case "singlequote":
      return singleQuoted;
    default:
      if (queryType === "sql") return singleQuoted;
      return isPromql ? values.map(promqlValue).join("|") : values.join("|");
  }
};

/**
 * Composable that encapsulates all panel-level variable substitution logic.
 * Handles replacing $VAR tokens in queries, tracking variable snapshots,
 * and detecting when variables have changed enough to trigger a re-fetch.
 */
export const usePanelVariableSubstitution = ({
  panelSchema,
  variablesData,
  chartPanelRef,
  store,
  log,
}: {
  panelSchema: any;
  variablesData: any;
  chartPanelRef: any;
  store: any;
  log: (...args: any[]) => void;
}) => {
  // currently dependent variables data snapshot (mirrors the initialisation in usePanelDataLoader)
  let currentDependentVariablesData = JSON.parse(
    JSON.stringify(
      getVariablesReferencedInQueries(variablesData?.value?.values, panelSchema.value.queries) ??
        [],
    ),
  );

  let currentDynamicVariablesData = variablesData?.value?.values
    ? JSON.parse(
        JSON.stringify(
          variablesData.value?.values
            ?.filter((it: any) => it.type === "dynamic_filters")
            ?.map((it: any) => it?.value)
            ?.flat()
            ?.filter((it: any) => it?.operator && it?.name && it?.value),
        ),
      )
    : [];

  // Getters for the snapshots (used by the variables watcher in usePanelDataLoader)

  const getCurrentDependentVariablesData = () => currentDependentVariablesData;

  const getCurrentDynamicVariablesData = () => currentDynamicVariablesData;

  // Data accessors

  const getDependentVariablesData = () =>
    getVariablesReferencedInQueries(variablesData.value?.values, panelSchema.value.queries);

  const getDynamicVariablesData = () => {
    const adHocVariables = variablesData.value?.values
      ?.filter((it: any) => it.type === "dynamic_filters")
      ?.map((it: any) => it?.value)
      ?.flat()
      ?.filter((it: any) => it?.operator && it?.name && it?.value);
    log("getDynamicVariablesData: adHocVariables", adHocVariables);
    return adHocVariables;
  };

  // Snapshot updaters

  const updateCurrentDependentVariablesData = (newDependentVariablesData: any) => {
    currentDependentVariablesData = JSON.parse(JSON.stringify(newDependentVariablesData));
  };

  const updateCurrentDynamicVariablesData = (newDynamicVariablesData: any) => {
    currentDynamicVariablesData = JSON.parse(JSON.stringify(newDynamicVariablesData));
  };

  // Loading-state checks

  const areDynamicVariablesStillLoading = () =>
    variablesData.value?.values?.some(
      (it: any) => it.type === "dynamic_filters" && (it.isLoading || it.isVariableLoadingPending),
    );

  const areDependentVariablesStillLoadingWith = (newDependentVariablesData: any) => {
    const result = newDependentVariablesData?.some((it: any) => {
      const hasNullValue = it.value == null;
      const hasEmptyArray = Array.isArray(it.value) && it.value.length === 0;

      // CRITICAL FIX: Only block if variable has NEVER been loaded (isVariablePartialLoaded=false)
      // If isVariablePartialLoaded=true but value=null, that's VALID (query returned no results)
      // Don't check isLoading or isVariableLoadingPending - those flags can be stale in committed state
      const hasNeverBeenLoaded = !it.isVariablePartialLoaded;

      // Block only if: (null/empty value) AND (never been loaded)
      const shouldBlock =
        ((hasNullValue || hasEmptyArray) && hasNeverBeenLoaded) || isQueryVariableAllPending(it);

      log(`[areDependentVariablesStillLoading] Variable ${it.name}:`, {
        value: it.value,
        hasNullValue,
        hasEmptyArray,
        isVariablePartialLoaded: it.isVariablePartialLoaded,
        hasNeverBeenLoaded,
        shouldBlock,
      });

      return shouldBlock;
    });

    log(`[areDependentVariablesStillLoading] Final result: ${result}`);
    return result;
  };

  // Value-change comparators

  const areArraysEqual = (array1: any, array2: any) => {
    // Check if both arrays have the same length
    if (array1?.length !== array2?.length) {
      return false;
    }

    // Sort both arrays
    const sortedArray1 = array1?.slice()?.sort();
    const sortedArray2 = array2?.slice()?.sort();

    // Compare sorted arrays element by element
    for (let i = 0; i < sortedArray1?.length; i++) {
      if (sortedArray1[i] !== sortedArray2[i]) {
        return false;
      }
    }

    // If all elements are equal, return true
    return true;
  };

  // No value queries as SELECT_ALL (formatPanelVariableValue), so [], null and [ALL] run the same SQL.
  const asQueriedMultiValue = (value: any) => {
    if (Array.isArray(value)) return value.length > 0 ? value : [SELECT_ALL_VALUE];
    return [value ?? SELECT_ALL_VALUE];
  };

  const isAllRegularVariablesValuesSameWith = (newDependentVariablesData: any) =>
    newDependentVariablesData.every((it: any) => {
      const oldValue = currentDependentVariablesData.find((it2: any) => it2.name == it.name);
      return it.multiSelect
        ? areArraysEqual(
            asQueriedMultiValue(resolveQueryVariableValue(it)),
            asQueriedMultiValue(oldValue ? resolveQueryVariableValue(oldValue) : undefined),
          )
        : it.value == oldValue?.value && oldValue?.value != "";
    });

  const isAllDynamicVariablesValuesSameWith = (newDynamicVariablesData: any) =>
    newDynamicVariablesData.every((it: any) => {
      const oldValue = currentDynamicVariablesData?.find((it2: any) => it2.name == it.name);
      return (
        oldValue?.value != "" && it.value == oldValue?.value && it.operator == oldValue?.operator
      );
    });

  // Orchestrators

  const ifPanelVariablesCompletedLoading = () => {
    // STEP 1: Check if there are any dynamic variables that are still loading
    log("Step1: checking if dynamic variables are loading, starting...");
    getDynamicVariablesData();

    if (areDynamicVariablesStillLoading()) {
      log("Step1: dynamic variables still loading..., returning false");
      return false;
    }

    // STEP 2: Check if any regular dependent variables are still loading

    log("Step2: checking if dependent variables are loading, starting...");

    const newDependentVariablesData = getDependentVariablesData();

    if (areDependentVariablesStillLoadingWith(newDependentVariablesData)) {
      log("Step2: regular variables still loading..., returning false");
      return false;
    }

    return true;
  };

  const variablesDataUpdated = () => {
    // STEP 1: Check if there are any dynamic variables that are still loading
    log("Step1: checking if dynamic variables are loading, starting...");
    const newDynamicVariablesData = getDynamicVariablesData();

    if (areDynamicVariablesStillLoading()) {
      log("Step1: dynamic variables still loading..., returning false");
      return false;
    }

    // STEP 2: Check if any regular dependent variables are still loading

    log("Step2: checking if dependent variables are loading, starting...");

    const newDependentVariablesData = getDependentVariablesData();

    if (areDependentVariablesStillLoadingWith(newDependentVariablesData)) {
      log("Step2: regular variables still loading..., returning false");
      return false;
    }

    // STEP 3: Check if any of the regular and dynamic variables count have changed
    // if count have changed, that means the variables are added or removed
    // so we need to fire the query
    log("Step3: checking if no of variables have changed, starting...");

    log("Step3: newDependentVariablesData,", JSON.stringify(newDependentVariablesData, null, 2));
    log("Step3: newDynamicVariablesData...", JSON.stringify(newDynamicVariablesData, null, 2));

    // if the length of the any of the regular and old dynamic data has changed,
    // we need to fire the query
    log("Step3: newDependentVariablesData?.length", newDependentVariablesData?.length);
    log("Step3: newDynamicVariablesData?.length", newDynamicVariablesData?.length);
    log("Step3: currentDependentVariablesData?.length", currentDependentVariablesData?.length);
    log("Step3: currentAdHocVariablesData?.length", currentDynamicVariablesData?.length);

    if (
      newDependentVariablesData?.length != currentDependentVariablesData?.length ||
      newDynamicVariablesData?.length != currentDynamicVariablesData?.length
    ) {
      updateCurrentDependentVariablesData(newDependentVariablesData);
      updateCurrentDynamicVariablesData(newDynamicVariablesData);

      log(
        "Step3: length of the any of the regular and old dynamic data has changed, we need to fire the query",
      );
      return true;
    }

    log("Step3: finished...");
    // STEP 4: Now we know same number of variables are there and have updated,
    // we have to perform different action based on different combinations of variables types
    // 1. regular variables
    // 2. dynamic variables
    log("Step4: starting...");

    // now we have to check for different combinations for the count of regular and dynamic variables
    // 1. Regular variables  = 0 and Dynamic variables  = 0
    // 2. Regular variables >= 1 and Dynamic variables  = 0
    // 3. Regular variables  = 0 and Dynamic variables >= 1
    // 4. Regular variables >= 1 and Dynamic variables >= 1

    log("Step4: newDependentVariablesData.length", newDependentVariablesData?.length);
    log("Step4: newDynamicVariablesData.length", newDynamicVariablesData?.length);

    // execute different scenarios based on the count of variables
    if (!newDependentVariablesData?.length && !newDynamicVariablesData?.length) {
      // 1. Regular variables  = 0 and Dynamic variables  = 0
      // go ahead and bravly load the data
      !newDependentVariablesData?.length && !newDynamicVariablesData?.length;

      log("Step4: 1: no variables are there, no waiting, can call the api, returning true...");

      return true;
    } else if (newDependentVariablesData?.length && !newDynamicVariablesData?.length) {
      log("Step4: 2: Regular variables >= 1 and Dynamic variables  = 0");
      // 2. Regular variables >= 1 and Dynamic variables  = 0

      // log(
      //   "Step4: 2: checking against old values, currentDependentVariablesData",
      //   JSON.stringify(currentDependentVariablesData, null, 2)
      // );

      // check if the values have changed or not
      const isAllRegularVariablesValuesSame =
        isAllRegularVariablesValuesSameWith(newDependentVariablesData);

      if (isAllRegularVariablesValuesSame) {
        log("Step4: 2: regular variables has same old value, returning false");
        return false;
      }

      updateCurrentDependentVariablesData(newDependentVariablesData);

      log("Step4: 2: regular variables values has changed, returning true");
      return true;
    } else if (!newDependentVariablesData?.length && newDynamicVariablesData?.length) {
      // 3. Regular variables  = 0 and Dynamic variables >= 1
      log("Step4: 3: Regular variables  = 0 and Dynamic variables >= 1");

      // check if dynamic variables are same or changed
      const isAllDynamicVariablesValuesSame =
        isAllDynamicVariablesValuesSameWith(newDynamicVariablesData);

      // check if values are changed or not
      if (isAllDynamicVariablesValuesSame) {
        log("Step4: 3: dynamic variables has same old value, returning false");
        return false;
      }

      updateCurrentDynamicVariablesData(newDynamicVariablesData);

      log("Step4: 3: dynamic variables values has changed, returning true");
      return true;
    } else if (newDependentVariablesData?.length && newDynamicVariablesData?.length) {
      // 4. Regular variables >= 1 and Dynamic variables >= 1
      log("Step4: 4: Regular variables >= 1 and Dynamic variables >= 1");

      // if any of the value has changed, we need to trigger the query
      // check if the values have changed or not
      const isAllRegularVariablesValuesSame =
        isAllRegularVariablesValuesSameWith(newDependentVariablesData);

      const isAllDynamicVariablesValuesSame =
        isAllDynamicVariablesValuesSameWith(newDynamicVariablesData);

      log("Step4: 4: isAllRegularVariablesValuesSame", isAllRegularVariablesValuesSame);
      log("Step4: 4: isAllDynamicVariablesValuesSame", isAllDynamicVariablesValuesSame);

      // if any has changed
      if (isAllRegularVariablesValuesSame && isAllDynamicVariablesValuesSame) {
        log("Step4: 4: regular and dynamic variables has same old value, returning false");
        return false;
      }

      // values have changed
      // let's update and fire the query
      updateCurrentDynamicVariablesData(newDynamicVariablesData);
      updateCurrentDependentVariablesData(newDependentVariablesData);

      log("Step4: 4: variables values has changed, returning true");
      return true;
    }
    return;
  };

  // Query substitution

  /**
   * Replaces the query with the corresponding variable values.
   *
   * @param {any} query - The query to be modified.
   * @return {any} The modified query with replaced values.
   */
  const replaceQueryValue = (
    query: any,
    startISOTimestamp: any,
    endISOTimestamp: any,
    queryType: any,
  ) => {
    // Normalize spaces inside variable syntax before replacement
    query = normalizeVariableSyntax(query);

    const metadata: any[] = [];

    //fixed variables value calculations
    //scrape interval by default 15 seconds
    const scrapeInterval = store.state.organizationData.organizationSettings.scrape_interval ?? 15;

    // timestamp in seconds / chart panel width
    const __interval =
      (endISOTimestamp - startISOTimestamp) / (chartPanelRef.value?.offsetWidth ?? 1000) / 1000;

    // if less than 1, set it to 1
    // minimum will be 15000 millisecond
    // __interval = Math.max(15000, __interval);

    // One under the cap because a histogram's first bucket starts before the range start.
    const rangeMs = (endISOTimestamp - startISOTimestamp) / 1000;
    const configuredRowLimit = Number(store.state.zoConfig?.query_default_limit);
    // A cap of 1 or less leaves no room for buckets, so the floor falls back to the default cap.
    const rowLimit = configuredRowLimit > 1 ? configuredRowLimit : SQL_PANEL_ROW_LIMIT;
    const minIntervalMs =
      queryType !== "promql" && Number.isFinite(rangeMs) && rangeMs > 0
        ? rangeMs / (rowLimit - 1)
        : 0;

    const formattedInterval = formatIntervalAtLeast(__interval, minIntervalMs);

    // calculate rate interval in seconds
    // we need formatted interval value in seconds
    const __rate_interval: any = Math.max(
      getTimeInSecondsBasedOnUnit(formattedInterval.value, formattedInterval.unit) + scrapeInterval,
      4 * scrapeInterval,
    );

    //get interval in ms
    const __interval_ms =
      getTimeInSecondsBasedOnUnit(formattedInterval.value, formattedInterval.unit) * 1000;

    // calculate range in seconds (total time range of the dashboard)
    // Note: startISOTimestamp and endISOTimestamp are in microseconds (from API)
    const __range_micros = endISOTimestamp - startISOTimestamp;
    const __range_seconds = __range_micros / 1000000; // Convert microseconds to seconds

    // `quantile_over_time`'s window — the same three bounds as the explorer's
    // `computePercentileWindow`, so a card and the panel it drills into smooth
    // the metric identically:
    //   FLOOR  the rate interval (no gaps between evaluation points)
    //   TARGET MIN_PERCENTILE_SAMPLES x scrape, so p90 and p99 stop interpolating
    //          between the same top pair and drawing as one line
    //   CAP    a quarter of the range, or the window flattens the whole chart
    // A non-finite range must not reach the cap: Math.max/min propagate NaN, and
    // formatRateInterval(NaN) is "", which would emit the unparseable `x[]`.
    const cappableRange = Number.isFinite(__range_seconds) ? Math.max(0, __range_seconds) : 0;
    const __percentile_interval: any = Math.min(
      Math.max(__rate_interval, MIN_PERCENTILE_SAMPLES * scrapeInterval),
      Math.max(__rate_interval, cappableRange / 4),
    );

    // format range, ensuring it's never empty (minimum 1s for PromQL compatibility)
    const formattedRange = formatRateInterval(__range_seconds) || "1s";

    const fixedVariables = [
      {
        name: "__interval_ms",
        value: `${__interval_ms}ms`,
      },
      {
        name: "__interval",
        value: `${formattedInterval.value}${formattedInterval.unit}`,
      },
      {
        name: "__rate_interval",
        value: `${formatRateInterval(__rate_interval)}`,
      },
      {
        name: "__percentile_interval",
        value: `${formatRateInterval(__percentile_interval)}`,
      },
      {
        name: "__range",
        value: formattedRange,
      },
      {
        name: "__range_s",
        value: `${Math.floor(__range_seconds)}`,
      },
      {
        name: "__range_ms",
        value: `${Math.floor(__range_seconds * 1000)}`,
      },
    ];

    const fixedValues = new Map<string, string>(fixedVariables.map((it) => [it.name, it.value]));
    const dependentVariables = new Map<string, any>();
    currentDependentVariablesData?.forEach((variable: any) => {
      if (!dependentVariables.has(variable.name)) dependentVariables.set(variable.name, variable);
    });

    const reported = new Set<string>();
    const report = (type: string, name: string, value: any) => {
      if (reported.has(`${type}:${name}`)) return;
      reported.add(`${type}:${name}`);
      metadata.push({ type, name, value });
    };

    const text = query;
    const names = [...fixedValues.keys(), ...dependentVariables.keys()];
    const resolve = ({ name, format, offset, sides }: VariablePlaceholder) => {
      // fixed variables shadow a dashboard variable of the same name
      if (fixedValues.has(name)) {
        if (format) return undefined;
        report("fixed", name, fixedValues.get(name));
        return fixedValues.get(name);
      }

      const variable = dependentVariables.get(name);
      const context = queryType === "promql" ? promqlStringContextAt(text, offset) : null;
      const isScalar = !Array.isArray(variable.value);
      report(
        "variable",
        name,
        isScalar
          ? (variable.value ?? SELECT_ALL_VALUE)
          : formatPanelVariableValue(variable, format, queryType, null),
      );
      return formatPanelVariableValue(variable, format, queryType, context, sides);
    };
    query =
      queryType === "promql"
        ? replaceVariablePlaceholders(text, names, resolve)
        : replaceSqlVariablePlaceholders(text, names, resolve);

    return { query, metadata };
  };

  const applyDynamicVariables = async (query: any, queryType: any) => {
    const metadata: any[] = [];
    const adHocVariables = variablesData.value?.values
      ?.filter((it: any) => it.type === "dynamic_filters")
      ?.map((it: any) => it?.value)
      .flat()
      ?.filter((it: any) => it?.operator && it?.name && it?.value);

    if (!adHocVariables?.length) {
      return { query, metadata };
    }

    // continue if there are any adhoc queries
    if (queryType === "promql") {
      adHocVariables.forEach((variable: any) => {
        metadata.push({
          type: "dynamicVariable",
          name: variable.name,
          value: variable.value,
          operator: variable.operator,
        });

        query = addLabelToPromQlQuery(query, variable.name, variable.value, variable.operator);
      });
    }

    if (queryType === "sql") {
      await getStreamFromQuery(query);

      const applicableAdHocVariables = adHocVariables;
      // .filter((it: any) => {
      //   return it?.streams?.find((it: any) => it.name == queryStream);
      // });

      applicableAdHocVariables.forEach((variable: any) => {
        metadata.push({
          type: "dynamicVariable",
          name: variable.name,
          value: variable.value,
          operator: variable.operator,
        });
      });
      query = await addLabelsToSQlQuery(query, applicableAdHocVariables);
    }

    return { query, metadata };
  };

  return {
    // Snapshot getters (needed by the variables watcher in usePanelDataLoader)
    getCurrentDependentVariablesData,
    getCurrentDynamicVariablesData,
    // Data accessors
    getDependentVariablesData,
    getDynamicVariablesData,
    // Snapshot updaters
    updateCurrentDependentVariablesData,
    updateCurrentDynamicVariablesData,
    // Loading-state checks
    areDynamicVariablesStillLoading,
    areDependentVariablesStillLoadingWith,
    // Value-change comparators
    areArraysEqual,
    isAllRegularVariablesValuesSameWith,
    isAllDynamicVariablesValuesSameWith,
    // Orchestrators
    ifPanelVariablesCompletedLoading,
    variablesDataUpdated,
    // Query substitution
    replaceQueryValue,
    applyDynamicVariables,
  };
};
