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
import { flushPromises, mount } from "@vue/test-utils";
import { nextTick, ref, type Ref } from "vue";
import type { Incident, RcaEvidenceEntry } from "@/services/incidents";
import type { IncidentAnalysisState } from "../composables/useIncidentAnalysis";
import { aiMetricNames, useAiMetrics } from "./aiMetrics";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/services/http", () => ({ default: () => ({ get }) }));

const evidence = (link: Partial<RcaEvidenceEntry["link"]>) =>
  ({ link: { signal: "metrics", streams: [], ...link } }) as unknown as RcaEvidenceEntry;
const metrics = new Set(["cpu_usage", "mem_usage", "http_errors", "rate"]);

describe("aiMetricNames", () => {
  it("finds the metrics of PromQL, SQL and named streams that exist", () => {
    expect(
      aiMetricNames(
        [
          evidence({ promql: 'sum by (pod) (rate(cpu_usage{job="mem_usage"}[5m]))' }),
          evidence({ sql: `SELECT avg(value) FROM "http_errors" WHERE a = 'mem_usage'` }),
          evidence({ streams: ["gone"] }),
        ],
        new Set(["cpu_usage", "mem_usage", "http_errors"]),
      ),
    ).toEqual(["cpu_usage", "http_errors"]);
  });

  it("ignores what other signals read", () => {
    expect(aiMetricNames([evidence({ signal: "logs", streams: ["cpu_usage"] })], metrics)).toEqual(
      [],
    );
  });
});

describe("useAiMetrics", () => {
  beforeEach(() => {
    get.mockReset();
  });
  const incident = ref({ id: "i1", rca: { run_id: "r2", state: "completed" } } as Incident);
  const use = (analysis?: unknown) => {
    let names!: Ref<string[]>;
    mount({
      setup() {
        names = useAiMetrics({
          org: ref("acme"),
          incident,
          analysis: ref(analysis) as Ref<IncidentAnalysisState | undefined>,
          metrics: ref(metrics),
        });
        return () => null;
      },
    });
    return names;
  };

  it("uses the run the page already holds", async () => {
    const names = use({
      record: incident.value,
      rca: { runSummary: { run_id: "r2", evidence: [evidence({ promql: "cpu_usage" })] } },
    });
    await nextTick();
    expect(names.value).toEqual(["cpu_usage"]);
    expect(get).not.toHaveBeenCalled();
  });

  it("reads the latest run itself when the page holds another one", async () => {
    get.mockResolvedValue({
      data: { run_id: "r2", evidence: [evidence({ promql: "mem_usage" })] },
    });
    const names = use({
      record: incident.value,
      rca: { runSummary: { run_id: "r1", evidence: [evidence({ promql: "cpu_usage" })] } },
    });
    await flushPromises();
    expect(get.mock.calls[0][0]).toBe("/api/v2/acme/alerts/incidents/i1/rca/runs/r2/summary");
    expect(names.value).toEqual(["mem_usage"]);
  });

  it("names none when the run can't be read", async () => {
    get.mockRejectedValue({ response: { status: 403 } });
    const names = use();
    await flushPromises();
    expect(names.value).toEqual([]);
  });
});
