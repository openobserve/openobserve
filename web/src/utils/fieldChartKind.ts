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

import { computed, ref, type Ref } from "vue";

export type FieldChartKind = "categorical" | "numeric";

export interface FieldChartScope {
  org: string;
  streamType: string;
  stream: string;
}

const INTEGER_TYPE = /^u?int/i;
const NUMERIC_TYPE = /^(u?int|float|double|decimal)/i;
// Integers that name a code, level or enum read better as values than as a histogram.
const CODE_LIKE_NAME = [
  /(^|_)code$/i,
  /^status/i,
  /_status$/i,
  /level/i,
  /^severity/i,
  /port$/i,
  /_type$/i,
  /^method$/i,
  /kind$/i,
  /_number$/i,
];

/** Schema-only default, so the same field charts the same way whatever the data holds. */
export function defaultFieldChartKind(field: { name: string; type?: string }): FieldChartKind {
  const type = (field.type ?? "").trim();
  if (!NUMERIC_TYPE.test(type)) return "categorical";
  if (INTEGER_TYPE.test(type) && CODE_LIKE_NAME.some((re) => re.test(field.name))) {
    return "categorical";
  }
  return "numeric";
}

export const fieldChartStorageKey = (scope: FieldChartScope): string =>
  `o2.fieldChartKind.${scope.org}.${scope.streamType}.${scope.stream}`;

// Storage can be absent or throw (private mode, blocked site data), so every access is guarded.
const storage = (): Storage | null => {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
};

const isKind = (value: unknown): value is FieldChartKind =>
  value === "categorical" || value === "numeric";

const readStorage = (key: string): Record<string, FieldChartKind> => {
  try {
    const text = storage()?.getItem(key);
    if (!text) return {};
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, FieldChartKind> = {};
    for (const [field, kind] of Object.entries(parsed)) if (isKind(kind)) out[field] = kind;
    return out;
  } catch {
    return {};
  }
};

const writeStorage = (key: string, value: Record<string, FieldChartKind>) => {
  try {
    if (Object.keys(value).length === 0) storage()?.removeItem(key);
    else storage()?.setItem(key, JSON.stringify(value));
  } catch {
    // A full or blocked storage only loses persistence; the in-memory choice still applies.
  }
};

// Module scope so every panel and the analysis that charts a stream see one choice.
const loaded = ref<Record<string, Record<string, FieldChartKind>>>({});

// Read-only so computed getters can call it; only set() fills the cache.
const overridesFor = (key: string): Record<string, FieldChartKind> =>
  loaded.value[key] ?? readStorage(key);

/** Current overrides for a stream, outside a component. */
export const readFieldChartOverrides = (
  scope: FieldChartScope,
): Record<string, FieldChartKind> => ({
  ...overridesFor(fieldChartStorageKey(scope)),
});

/** Drops the in-memory copies so the next read goes back to storage. */
export const resetFieldChartOverrides = () => {
  loaded.value = {};
};

export function useFieldChartOverrides(scope: () => FieldChartScope): {
  get(field: string): FieldChartKind | null;
  set(field: string, kind: FieldChartKind | null): void;
  overrides: Readonly<Ref<Record<string, FieldChartKind>>>;
} {
  const key = computed(() => fieldChartStorageKey(scope()));
  const overrides = computed<Record<string, FieldChartKind>>(() => overridesFor(key.value));

  const get = (field: string): FieldChartKind | null => overridesFor(key.value)[field] ?? null;

  const set = (field: string, kind: FieldChartKind | null) => {
    const next = { ...overridesFor(key.value) };
    if (kind === null) delete next[field];
    else next[field] = kind;
    loaded.value[key.value] = next;
    writeStorage(key.value, next);
  };

  return { get, set, overrides };
}
