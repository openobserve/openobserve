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

// Builder fields and join clauses name their stream by join alias; no alias is the panel's own stream.

const AXIS_SLOTS = ["x", "y", "z", "breakdown"] as const;

const SINGLE_FIELD_SLOTS = [
  "latitude",
  "longitude",
  "weight",
  "name",
  "value_for_maps",
  "source",
  "target",
  "value",
] as const;

interface StreamFieldRef {
  field?: string | null;
  streamAlias?: string | null;
}

/** Empties every join clause field that reads `alias`; "" stands for the panel's own stream. */
export function clearJoinClauseFields(joins: any[] | null | undefined, alias: string): void {
  for (const join of joins ?? []) {
    for (const clause of join?.conditions ?? []) {
      if (readsAlias(clause?.leftField, alias)) clause.leftField = { streamAlias: "", field: "" };
      if (readsAlias(clause?.rightField, alias)) clause.rightField = { streamAlias: "", field: "" };
    }
  }
}

/** Takes the builder fields and filters that read a removed join's `alias` off `query`, and clears join clauses on it. */
export function dropJoinAliasFields(query: any, alias: string): void {
  // A join without an alias has nothing reading it, and "" would name the panel's own stream.
  if (!alias) return;
  const fields = query?.fields;
  if (fields) {
    for (const slot of AXIS_SLOTS) {
      if (!Array.isArray(fields[slot])) continue;
      fields[slot] = fields[slot].filter((item: any) => !builderFieldReadsAlias(item, alias));
    }
    for (const slot of SINGLE_FIELD_SLOTS) {
      if (builderFieldReadsAlias(fields[slot], alias)) fields[slot] = null;
    }
    dropFilterConditions(fields.filter, alias);
  }
  clearJoinClauseFields(query?.joins, alias);
}

function readsAlias(ref: StreamFieldRef | null | undefined, alias: string): boolean {
  return !!ref?.field && (ref.streamAlias || "") === alias;
}

// A function argument holds a whole builder field, so a nested function can read the alias too.
function builderFieldReadsAlias(item: any, alias: string): boolean {
  for (const arg of item?.args ?? []) {
    if (arg?.type === "field" && readsAlias(arg.value, alias)) return true;
    if (arg?.type === "function" && builderFieldReadsAlias(arg.value, alias)) return true;
  }
  return false;
}

function dropFilterConditions(group: any, alias: string): void {
  if (!Array.isArray(group?.conditions)) return;
  group.conditions = group.conditions.filter(
    (condition: any) => !readsAlias(condition?.column, alias),
  );
  for (const condition of group.conditions) dropFilterConditions(condition, alias);
}
