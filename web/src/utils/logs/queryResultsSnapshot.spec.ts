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

import { describe, expect, it } from "vitest";
import { isReactive, reactive, watchEffect } from "vue";
import { snapshotQueryResults } from "./queryResultsSnapshot";

describe("snapshotQueryResults", () => {
  it("shares the rows but not the arrays or the other fields", () => {
    const row = { _timestamp: 1, body: "a" };
    const live = reactive<any>({ hits: [row], filteredHit: [row], aggs: [{ n: 1 }], total: 1 });

    const saved = snapshotQueryResults(live);
    live.hits.push({ _timestamp: 2 });
    live.aggs[0].n = 9;

    expect(saved).toEqual({ hits: [row], filteredHit: [row], aggs: [{ n: 1 }], total: 1 });
    expect(saved.hits[0]).toBe(row);
  });

  it("keeps the restored hits reactive to rows added later, without proxying a row", () => {
    const state = reactive<any>({ results: snapshotQueryResults({ hits: [{ id: 1 }] }) });
    let shown = 0;
    watchEffect(() => (shown = state.results.hits.length), { flush: "sync" });

    state.results.hits.push({ id: 2 });

    expect(shown).toBe(2);
    expect(isReactive(state.results.hits[0])).toBe(false);
  });

  it.each([undefined, null, {}, []])("gives an empty result for %s", (results) => {
    expect(snapshotQueryResults(results)).toEqual({});
  });
});
