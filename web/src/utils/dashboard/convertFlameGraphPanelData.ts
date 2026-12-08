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

import { drawnQueryIndex, undrawnQueryCount } from "./chartTypeGroups";
import { firstTopLevelOrderBy, hasTopLevelOffset } from "./sqlOrderBy";

/** Column names that usually hold folded stacks, most likely first. */
export const STACK_FIELD_NAMES = ["stack", "stacktrace", "stack_trace", "folded", "frames"];
/** Column names that usually hold a stack's weight, most likely first. */
export const VALUE_FIELD_NAMES = ["value", "samples", "count", "total", "self"];

/** Folded stack frames are separated by ";", root first, as in Brendan Gregg's collapsed format. */
export const FOLDED_STACK_SEPARATOR = ";";

/** The tree shape FlameGraphView draws. */
export interface FlameGraphNode {
  name: string;
  total: number;
  children?: FlameGraphNode[];
}

/** What the panel header says about the drawn query: the rows it skipped, the stacks it drew and how they were picked. */
export interface FlameGraphNotice {
  /** Rows of the drawn query left out: no stack column was found, or the stack was empty or the value not a positive number. */
  skippedRows: number;
  stackField: string | null;
  valueField: string | null;
  /** Rows of the drawn query that made it into the graph. */
  drawnRows: number;
  /** The SQL sorts by the value column, largest first, so a capped result keeps the largest stacks. */
  largestFirst: boolean;
  /** Visible queries after the first, which the graph does not draw. */
  ignoredQueries: number;
  /** Index of the drawn query among the queries the converter was given. */
  queryIndex: number;
  /** The drawn query stopped at the server's row limit; set by the renderer from that query's diagnostics. */
  capped?: boolean;
}

export interface FlameGraphPanelData {
  root: FlameGraphNode | null;
  stackField: string | null;
  valueField: string | null;
  extras: { flameGraphNotice: FlameGraphNotice };
}

interface MutableNode {
  name: string;
  total: number;
  children: Map<string, MutableNode>;
}

const setField = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const toNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return null;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
};

const pickStackField = (rows: Record<string, unknown>[]): string | null => {
  const sample = rows.slice(0, 50);
  const named = STACK_FIELD_NAMES.find((name) =>
    sample.some((row) => typeof row[name] === "string"),
  );
  if (named) return named;
  const keys = Object.keys(sample[0] ?? {});
  return (
    keys.find((key) =>
      sample.some((row) => typeof row[key] === "string" && String(row[key]).includes(";")),
    ) ?? null
  );
};

const pickValueField = (rows: Record<string, unknown>[], stackField: string | null) => {
  const sample = rows.slice(0, 50);
  const numeric = (key: string) =>
    key !== stackField && sample.some((row) => toNumber(row[key]) !== null);
  const named = VALUE_FIELD_NAMES.find(numeric);
  if (named) return named;
  return Object.keys(sample[0] ?? {}).find((key) => !key.startsWith("_") && numeric(key)) ?? null;
};

// A loop, not recursion: a stack thousands of frames deep would exhaust the call stack.
const toTree = (root: MutableNode): FlameGraphNode => {
  const built: FlameGraphNode = { name: root.name, total: root.total };
  const pending: [MutableNode, FlameGraphNode][] = [[root, built]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [source, target] = next;
    if (!source.children.size) continue;
    target.children = [];
    for (const child of source.children.values()) {
      const node: FlameGraphNode = { name: child.name, total: child.total };
      target.children.push(node);
      pending.push([child, node]);
    }
  }
  return built;
};

// The server folds an unquoted alias to lower case; an OFFSET skips the largest rows it sorted first.
const sortsLargestFirst = (sql: unknown, valueField: string | null): boolean => {
  if (typeof sql !== "string" || !valueField || hasTopLevelOffset(sql)) return false;
  const order = firstTopLevelOrderBy(sql);
  return !!order?.descending && order.key.toLowerCase() === valueField.toLowerCase();
};

/** Merges folded stacks (`a;b;c`) and their values into one call tree; equal paths add up. */
export const buildFoldedStackTree = (
  rows: Record<string, unknown>[],
  stackField: string,
  valueField: string | null,
): { root: FlameGraphNode | null; skipped: number } => {
  const root: MutableNode = { name: "root", total: 0, children: new Map() };
  let skipped = 0;
  rows.forEach((row) => {
    const frames = String(row?.[stackField] ?? "")
      .split(FOLDED_STACK_SEPARATOR)
      .map((frame) => frame.trim())
      .filter(Boolean);
    const value = valueField ? toNumber(row?.[valueField]) : 1;
    if (!frames.length || value === null || value <= 0) {
      skipped += 1;
      return;
    }
    root.total += value;
    let current = root;
    frames.forEach((frame) => {
      let child = current.children.get(frame);
      if (!child) {
        child = { name: frame, total: 0, children: new Map() };
        current.children.set(frame, child);
      }
      child.total += value;
      current = child;
    });
  });
  return { root: root.total > 0 ? toTree(root) : null, skipped };
};

/** The flame graph tree of the first visible query: configured columns first, else detected ones. */
export const convertFlameGraphPanelData = (panelSchema: any, data: any): FlameGraphPanelData => {
  const queryIndex = drawnQueryIndex(panelSchema?.queries);
  const raw = queryIndex >= 0 && Array.isArray(data?.[queryIndex]) ? data[queryIndex] : [];
  const rows = raw.filter((row: unknown) => row && typeof row === "object");
  const config = panelSchema?.config;
  const stackField = setField(config?.flame_graph_stack_field) ?? pickStackField(rows);
  const valueField = setField(config?.flame_graph_value_field) ?? pickValueField(rows, stackField);
  const { root, skipped } = stackField
    ? buildFoldedStackTree(rows, stackField, valueField)
    : { root: null, skipped: rows.length };
  const flameGraphNotice: FlameGraphNotice = {
    skippedRows: skipped,
    stackField,
    valueField,
    drawnRows: rows.length - skipped,
    largestFirst: sortsLargestFirst(panelSchema?.queries?.[queryIndex]?.query, valueField),
    ignoredQueries: undrawnQueryCount(panelSchema?.queries),
    queryIndex,
  };
  return { root, stackField, valueField, extras: { flameGraphNotice } };
};
