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
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import IncidentLogPatterns from "./IncidentLogPatterns.vue";
import { mergePatterns } from "./logPatterns";

const extract = vi.hoisted(() => vi.fn());
vi.mock("@/services/patterns", () => ({ default: { extractPatterns: extract } }));

const range = { startTime: 1000, endTime: 2000 };
const answer = (template: string, frequency: number, analyzed: number) => ({
  patterns: [{ pattern_id: "p", template, frequency }],
  statistics: { total_logs_analyzed: analyzed },
});

describe("mergePatterns", () => {
  it("lists every stream's patterns together, the most frequent first", () => {
    const { rows, analyzed } = mergePatterns([
      { stream: "app", answer: answer("started", 10, 60) },
      { stream: "web", answer: answer("connection refused", 30, 40) },
    ]);
    expect(analyzed).toBe(100);
    expect(rows.map((row) => [row.id, row.lines, row.share])).toEqual([
      ["web:p", 30, 0.3],
      ["app:p", 10, 0.1],
    ]);
  });

  it("survives an answer with nothing in it", () => {
    expect(mergePatterns([{ stream: "app", answer: {} }])).toEqual({ rows: [], analyzed: 0 });
    expect(mergePatterns([{ stream: "app", answer: { patterns: [{}] } }]).rows[0]).toMatchObject({
      id: "app:0",
      lines: 0,
      share: 0,
    });
  });
});

describe("IncidentLogPatterns", () => {
  let wrapper: VueWrapper;
  const render = (streams = ["app"]) => {
    wrapper = mount(IncidentLogPatterns, {
      props: {
        org: "acme",
        searches: streams.map((stream) => ({ stream, where: `"service" = 'api'` })),
        range,
      },
      global: { plugins: [i18n, store] },
    });
  };
  const find = (part: string) => wrapper.find(`[data-test="incident-log-patterns-${part}"]`);
  beforeEach(() => {
    extract.mockReset();
  });

  it("reads the lines the tab shows, and says how many there were", async () => {
    extract.mockResolvedValue({ data: answer("connection refused", 30, 40) });
    render();
    await flushPromises();
    expect(extract.mock.calls[0][0]).toMatchObject({
      org_identifier: "acme",
      stream_name: "app",
      query: {
        query: {
          sql: `SELECT * FROM "app" WHERE "service" = 'api'`,
          start_time: 1000,
          end_time: 2000,
        },
      },
    });
    expect(find("table").text()).toContain("connection refused");
    expect(find("table").text()).toContain("75%");
    expect(find("count").text()).toContain("40");
  });

  it("reads again for another range and drops the old read", async () => {
    extract.mockReturnValue(new Promise(() => undefined));
    render();
    await flushPromises();
    expect(find("loading").exists()).toBe(true);
    await wrapper.setProps({ range: { startTime: 1500, endTime: 2000 } });
    await flushPromises();
    expect(extract).toHaveBeenCalledTimes(2);
    expect(extract.mock.calls[0][0].signal.aborted).toBe(true);
  });

  it("names a stream it couldn't read next to those it could", async () => {
    extract.mockRejectedValueOnce(new Error("boom"));
    extract.mockResolvedValue({ data: answer("started", 1, 2) });
    render(["app", "web"]);
    await flushPromises();
    expect(find("count").text()).toContain("app");
  });

  it("says there are no patterns when the incident has no log stream to read", async () => {
    render([]);
    await flushPromises();
    expect(extract).not.toHaveBeenCalled();
    expect(find("loading").exists()).toBe(false);
    expect(find("empty").exists()).toBe(true);
  });

  it("offers a retry after a failure", async () => {
    extract.mockRejectedValueOnce(new Error("boom"));
    render();
    await flushPromises();
    expect(find("error").exists()).toBe(true);
    extract.mockResolvedValue({ data: { patterns: [] } });
    await find("retry").trigger("click");
    await flushPromises();
    expect(find("empty").exists()).toBe(true);
  });

  it("says so when the user may not read them", async () => {
    extract.mockRejectedValue({ response: { status: 403 } });
    render();
    await flushPromises();
    expect(find("refused").exists()).toBe(true);
    expect(find("retry").exists()).toBe(false);
  });
});
