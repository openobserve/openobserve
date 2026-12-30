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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { flushPromises, mount, VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import SearchBar from "@/plugins/logs/SearchBar.vue";

const FROM_A = 'SELECT * FROM "stream_a"';
const FROM_B = 'SELECT * FROM "stream_b"';
const WITH_A =
  'WITH e AS (SELECT service, count(*) AS c FROM "stream_a" GROUP BY service) SELECT service, c FROM e';

describe("SearchBar — the stream selection follows the typed SQL", () => {
  let wrapper: VueWrapper<any>;
  const selected = () => wrapper.vm.searchObj.data.stream.selectedStream;
  const error = () => wrapper.vm.searchObj.data.filterErrMsg;
  const type = (sql: string, origin?: { fromUser: boolean }) => {
    // A stream switch ignores the editor until its schema loads, which is over by the next edit.
    wrapper.vm.searchObj.loadingStream = false;
    wrapper.vm.updateQueryValue(sql, origin);
  };

  beforeEach(() => {
    wrapper = mount(SearchBar, {
      global: {
        provide: { store },
        plugins: [i18n, router],
        stubs: { QueryEditor: true },
      },
    });

    wrapper.vm.searchObj.meta.sqlMode = true;
    wrapper.vm.searchObj.data.query = "";
    wrapper.vm.searchObj.data.editorValue = "";
    wrapper.vm.searchObj.data.filterErrMsg = "";
    wrapper.vm.searchObj.data.stream.selectedStream = ["stream_a"];
    wrapper.vm.searchObj.data.streamResults = {
      list: [{ name: "stream_a" }, { name: "stream_b" }],
    };
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  it("selects the CTE's stream for a WITH query after SQL switched streams", () => {
    type(FROM_B);
    expect(selected()).toEqual(["stream_b"]);

    type(WITH_A);

    expect(selected()).toEqual(["stream_a"]);
    expect(error()).toBe("");
  });

  it("selects every stream the CTEs read", () => {
    type(FROM_B);

    type(
      'WITH x AS (SELECT service FROM "stream_a"), y AS (SELECT service FROM "stream_b") SELECT x.service FROM x JOIN y ON x.service = y.service',
    );

    expect([...selected()].sort()).toEqual(["stream_a", "stream_b"]);
  });

  it("keeps the selection when a CTE reads a stream that is not listed", () => {
    type(FROM_B);

    type('WITH e AS (SELECT * FROM "nope") SELECT * FROM e');

    expect(selected()).toEqual(["stream_b"]);
    expect(error()).toBe("");
  });

  it.each(["enrich", "enrichment_tables", '"metrics"', '"traces"'])(
    "does not take a %s table joined in a CTE for a log stream",
    (schema) => {
      type(
        `WITH e AS (SELECT a.service FROM "stream_a" AS a JOIN ${schema}.owners AS o ON a.service = o.service) SELECT * FROM e`,
      );

      expect(selected()).toEqual(["stream_a"]);
      expect(error()).toBe("");
    },
  );

  it("reads a CTE name whatever its case, as the backend does", () => {
    type('WITH Err AS (SELECT * FROM "stream_a") SELECT * FROM err');

    expect(selected()).toEqual(["stream_a"]);
    expect(error()).toBe("");
  });

  it("reads through a WITH nested in a FROM subquery", () => {
    type(FROM_B);

    type('SELECT * FROM (WITH e AS (SELECT * FROM "stream_a") SELECT * FROM e) AS t');

    expect(selected()).toEqual(["stream_a"]);
    expect(error()).toBe("");
  });

  it("leaves a restored WITH query's saved selection alone when it shares a stream", () => {
    const join =
      'WITH e AS (SELECT a.service FROM "stream_a" AS a JOIN "stream_b" AS b ON a.service = b.host) SELECT * FROM e';

    type(join, { fromUser: false });

    expect(selected()).toEqual(["stream_a"]);
  });

  it("resolves an unquoted upper-case stream name as the backend does", () => {
    type("WITH e AS (SELECT * FROM STREAM_A) SELECT * FROM e");

    expect(selected()).toEqual(["stream_a"]);
    expect(error()).toBe("");
  });

  it("leaves a restored WITH query's saved selection alone when it shares no stream", () => {
    wrapper.vm.searchObj.data.stream.selectedStream = ["stream_b"];

    type(WITH_A, { fromUser: false });

    expect(selected()).toEqual(["stream_b"]);
  });

  const JOIN = 'SELECT a.x FROM "stream_a" AS a JOIN "stream_b" AS b ON a.x = b.x';

  it("selects every stream of a typed JOIN, and leaves a restored one's selection alone", () => {
    type(JOIN, { fromUser: false });
    expect(selected()).toEqual(["stream_a"]);

    type(JOIN);
    expect([...selected()].sort()).toEqual(["stream_a", "stream_b"]);
  });

  it("drops the other streams when a typed JOIN is edited down to one, and gives the histogram back", async () => {
    const { meta } = wrapper.vm.searchObj;
    meta.showHistogram = true;
    type(JOIN);
    await flushPromises();
    meta.showHistogram = false;

    type(FROM_A);

    expect(selected()).toEqual(["stream_a"]);
    expect(meta.showHistogram).toBe(true);
  });

  it("drops a stream removed from a typed three-stream JOIN", () => {
    wrapper.vm.searchObj.data.streamResults.list.push({ name: "stream_c" });
    type(`${JOIN} JOIN "stream_c" AS c ON a.x = c.x`);
    expect(selected()).toHaveLength(3);
    selected().sort().reverse();

    type(JOIN);

    expect([...selected()].sort()).toEqual(["stream_a", "stream_b"]);
  });

  it("keeps streams the user picked when the SQL names one of them", () => {
    wrapper.vm.searchObj.data.stream.selectedStream = ["stream_a", "stream_b"];

    type(FROM_A);

    expect(selected()).toEqual(["stream_a", "stream_b"]);
  });

  it("does not store typed columns as the stream's starred fields", () => {
    localStorage.setItem("interestingFields", JSON.stringify({ default_stream_a: ["level"] }));
    const { meta, data } = wrapper.vm.searchObj;
    meta.quickMode = true;
    data.stream.selectedStreamFields = [{ name: "code", isSchemaField: true }];

    type('SELECT code FROM "stream_a"');

    expect(JSON.parse(localStorage.getItem("interestingFields")!)).toEqual({
      default_stream_a: ["level"],
    });
    meta.quickMode = false;
    localStorage.removeItem("interestingFields");
  });

  it("keeps the selection for a subquery join that has no WITH", () => {
    type(
      'SELECT * FROM (SELECT * FROM "stream_a") AS s JOIN "stream_b" AS b ON s.service = b.host',
    );

    expect(selected()).toEqual(["stream_a"]);
  });

  it("keeps the selection when the query is too deep to read every stream", () => {
    wrapper.vm.searchObj.data.stream.selectedStream = ["stream_b"];
    const arms = Array(201).fill('SELECT * FROM "stream_a"').join(" UNION ALL ");

    type(`WITH e AS (${arms} UNION ALL SELECT * FROM "stream_b") SELECT * FROM e`);

    expect(selected()).toEqual(["stream_b"]);
  });

  it("does not select for a restored WITH query whose saved streams are still loading", () => {
    wrapper.vm.searchObj.data.stream.selectedStream = [];

    type(WITH_A, { fromUser: false });

    expect(selected()).toEqual([]);
  });

  it("keeps the selection for a doubly nested subquery", () => {
    type('SELECT * FROM (SELECT * FROM (SELECT * FROM "stream_b") AS s) AS t');

    expect(selected()).toEqual(["stream_a"]);
  });

  it("follows the SQL back to a stream it named before the dropdown changed it", () => {
    type(FROM_B);
    wrapper.vm.searchObj.data.stream.selectedStream = ["stream_a"];

    type(`${FROM_B} WHERE level = 'error'`);

    expect(selected()).toEqual(["stream_b"]);
  });

  it("keeps a multi-stream selection that already covers the query", () => {
    wrapper.vm.searchObj.data.stream.selectedStream = ["stream_a", "stream_b"];

    type(FROM_A);

    expect(selected()).toEqual(["stream_a", "stream_b"]);
  });
});
