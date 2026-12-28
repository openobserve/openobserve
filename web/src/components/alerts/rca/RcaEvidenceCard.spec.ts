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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

const { push, toastMock, fetchStream, cancelStream } = vi.hoisted(() => ({
  push: vi.fn(),
  toastMock: vi.fn(),
  fetchStream: vi.fn(),
  cancelStream: vi.fn(),
}));
vi.mock("vue-router", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/composables/useStreamingSearch", async (importActual) => {
  const actual = await importActual<typeof import("@/composables/useStreamingSearch")>();
  return {
    default: () => ({
      ...actual.default(),
      fetchQueryDataWithHttpStream: fetchStream,
      cancelStreamQueryBasedOnRequestId: cancelStream,
    }),
  };
});
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: toastMock }));

import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import RcaEvidenceCard from "./RcaEvidenceCard.vue";
import type { RcaEvidenceEntry, RcaSummaryHypothesis } from "@/services/incidents";
import { rcaEvidenceLink } from "@/utils/incidents/rcaEvidenceLinks";
import { formatRcaDuration } from "@/utils/incidents/rcaThread";
import { rcaEvidenceEntry, rcaRunSummary } from "@/test/unit/fixtures/rcaThread";

const HYPOTHESES = rcaRunSummary().hypotheses;
const statementOf = (id: string) => HYPOTHESES.find((h) => h.id === id)!.statement;

const mountCard = (
  entry: RcaEvidenceEntry,
  withHeader = false,
  extra: { hypothesisId?: string; hypotheses?: RcaSummaryHypothesis[] } = {},
) =>
  mount(RcaEvidenceCard, {
    props: {
      entry,
      hypotheses: extra.hypotheses ?? HYPOTHESES,
      hypothesisId: extra.hypothesisId ?? null,
      org: "default",
      withHeader,
    },
    global: { plugins: [i18n] },
  });

const byTest = (wrapper: VueWrapper, id: string) => wrapper.find(`[data-test="${id}"]`);

describe("RcaEvidenceCard (03 VE23–VE29)", () => {
  const writeText = vi.mocked(navigator.clipboard.writeText);

  beforeEach(() => {
    push.mockReset();
    toastMock.mockReset();
    writeText.mockReset().mockResolvedValue(undefined);
    fetchStream.mockReset();
    cancelStream.mockReset();
  });

  afterEach(() => vi.restoreAllMocks());

  it("shows the query, each citation's weight and polarity with its hypothesis as a link, the agent's reading, and the result line", () => {
    const wrapper = mountCard(
      rcaEvidenceEntry({
        citations: [
          ...rcaEvidenceEntry().citations,
          {
            hypothesis_id: "h4",
            evidence_id: "e1",
            polarity: "rules_out",
            strength: "supporting",
            observation: "No CPU spike in the window.",
          },
        ],
      }),
    );

    expect(byTest(wrapper, "rca-evidence-query").exists()).toBe(false);
    const citations = wrapper.findAll('[data-test="rca-evidence-citation"]');
    const links = citations.map((c) => c.find('[data-test="rca-evidence-citation-hypothesis"]'));
    // The sole root cause is named by its role; the statement stays in the tooltip.
    const rootStatement = statementOf(rcaEvidenceEntry().citations[0].hypothesis_id);
    expect(links[0].text()).not.toBe(rootStatement);
    expect(links[0].attributes("title")).toBe(rootStatement);
    expect(citations[0].text()).toContain(
      `Agent's reading: ${rcaEvidenceEntry().citations[0].observation}`,
    );
    // A ruled-out hypothesis has no role name: the link is its statement.
    expect(links[1].text()).toBe(statementOf("h4"));
    // The result summary carries the query time; the card does not add the call's duration again.
    const result = byTest(wrapper, "rca-evidence-result").text();
    const entry = rcaEvidenceEntry();
    expect(result.split(entry.result_summary)).toHaveLength(2);
    expect(result).toContain(entry.link.streams[0]);
    expect(result).not.toContain(formatRcaDuration(entry.duration_ms));
  });

  it("a role two hypotheses share names the statement instead", () => {
    const wrapper = mountCard(rcaEvidenceEntry(), false, {
      hypotheses: HYPOTHESES.map((h) => (h.id === "h2" ? { ...h, status: "root_cause" } : h)),
    });

    expect(byTest(wrapper, "rca-evidence-citation-hypothesis").text()).toBe(
      statementOf(rcaEvidenceEntry().citations[0].hypothesis_id),
    );
  });

  it("a hypothesis link emits open-hypothesis; under its own hypothesis the citation has no link", async () => {
    const entry = rcaEvidenceEntry({
      citations: [
        ...rcaEvidenceEntry().citations,
        {
          hypothesis_id: "h4",
          evidence_id: "e1",
          polarity: "rules_out",
          strength: "supporting",
          observation: "No CPU spike in the window.",
        },
      ],
    });
    const wrapper = mountCard(entry, true, { hypothesisId: "h1" });

    const citations = wrapper.findAll('[data-test="rca-evidence-citation"]');
    expect(citations[0].find('[data-test="rca-evidence-citation-hypothesis"]').exists()).toBe(
      false,
    );
    expect(citations[0].text()).toContain(entry.citations[0].observation);
    await citations[1].find('[data-test="rca-evidence-citation-hypothesis"]').trigger("click");
    expect(wrapper.emitted("open-hypothesis")).toEqual([["h4"]]);
  });

  it("the header carries the number, kind and a strong pill for decisive evidence", () => {
    const wrapper = mountCard(rcaEvidenceEntry({ number: 3 }), true);

    const text = wrapper.text();
    expect(text).toContain("3");
    expect(text).toContain("SQL");
    expect(wrapper.findComponent({ name: "RcaPill" }).props("tone")).toBe("strong");
    expect(mountCard(rcaEvidenceEntry()).findComponent({ name: "RcaPill" }).exists()).toBe(false);
  });

  it.each([
    ["SQL", rcaEvidenceEntry()],
    [
      "PromQL",
      rcaEvidenceEntry({
        kind: "PromQL",
        target: "metrics",
        link: { signal: "metrics", streams: [], promql: "up" },
      }),
    ],
    [
      "Traces",
      rcaEvidenceEntry({
        kind: "Traces",
        target: "traces",
        link: { signal: "traces", streams: ["default"], filter: "status_code=500" },
      }),
    ],
  ])("%s: the open button pushes the evidence route", async (_kind, entry) => {
    const wrapper = mountCard(entry);
    const open = byTest(wrapper, "rca-evidence-open");

    await open.trigger("click");
    expect(push).toHaveBeenCalledWith(rcaEvidenceLink(entry.link, "default")!.route);
  });

  it.each([
    ["logs", rcaEvidenceEntry()],
    ["metrics", rcaEvidenceEntry({ link: { signal: "metrics", streams: [], promql: "up" } })],
    [
      "traces",
      rcaEvidenceEntry({ link: { signal: "traces", streams: ["default"], filter: "a=1" } }),
    ],
  ] as const)("%s locked: the open button is disabled with a lock", async (feature, entry) => {
    store.state.zoConfig.features = { [feature]: "locked" };
    try {
      const wrapper = mount(RcaEvidenceCard, {
        props: { entry, hypotheses: HYPOTHESES, org: "default" },
        global: { plugins: [i18n, store] },
      });
      const open = byTest(wrapper, "rca-evidence-open");
      expect(open.attributes("disabled")).toBeDefined();
      expect(byTest(wrapper, "rca-evidence-open-lock").exists()).toBe(true);
      await open.trigger("click");
      expect(push).not.toHaveBeenCalled();
    } finally {
      delete store.state.zoConfig.features;
    }
  });

  it("another signal locked: the open button stays live", async () => {
    store.state.zoConfig.features = { traces: "locked" };
    try {
      const wrapper = mount(RcaEvidenceCard, {
        props: { entry: rcaEvidenceEntry(), hypotheses: HYPOTHESES, org: "default" },
        global: { plugins: [i18n, store] },
      });
      expect(byTest(wrapper, "rca-evidence-open-lock").exists()).toBe(false);
      await byTest(wrapper, "rca-evidence-open").trigger("click");
      expect(push).toHaveBeenCalled();
    } finally {
      delete store.state.zoConfig.features;
    }
  });

  it.each([
    ["change", { signal: "change", streams: [] }],
    ["infra", { signal: "infra", streams: ["prod"] }],
    ["context", { signal: "context", streams: ["checkout_api"] }],
  ] as const)("%s has no link and no query to copy", (signal, link) => {
    const wrapper = mountCard(
      rcaEvidenceEntry({
        kind: "gh",
        target: signal,
        link: { ...link, streams: [...link.streams] },
      }),
    );

    expect(byTest(wrapper, "rca-evidence-open").exists()).toBe(false);
    expect(byTest(wrapper, "rca-evidence-copy").exists()).toBe(false);
  });

  it.each([
    ["change", "gh pr diff 812"],
    ["infra", "kubectl get pods -n checkout"],
  ] as const)(
    "%s with a command: shows it and copies it, still no explorer link",
    async (signal, command) => {
      const wrapper = mountCard(
        rcaEvidenceEntry({ kind: "shell", target: signal, link: { signal, streams: [], command } }),
      );

      expect(byTest(wrapper, "rca-evidence-open").exists()).toBe(false);
      expect(byTest(wrapper, "rca-evidence-show-result").exists()).toBe(false);
      await byTest(wrapper, "rca-evidence-show-query").trigger("click");
      expect(byTest(wrapper, "rca-evidence-query").text()).toBe(command);
      await byTest(wrapper, "rca-evidence-copy").trigger("click");
      await flushPromises();
      expect(writeText).toHaveBeenCalledWith(command);
    },
  );

  it("Copy query copies the stored query and confirms", async () => {
    const wrapper = mountCard(rcaEvidenceEntry());
    await byTest(wrapper, "rca-evidence-copy").trigger("click");
    await flushPromises();

    expect(writeText).toHaveBeenCalledWith(
      "SELECT count(*) FROM \"checkout_api\" WHERE level = 'error'",
    );
    expect(toastMock).toHaveBeenCalledWith({ variant: "success", message: "Query copied" });
  });

  it("a clipboard failure shows the failure toast", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    writeText.mockRejectedValue(new Error("denied"));
    const wrapper = mountCard(rcaEvidenceEntry());
    await byTest(wrapper, "rca-evidence-copy").trigger("click");
    await flushPromises();

    expect(toastMock).toHaveBeenCalledWith({
      variant: "error",
      message: "Could not copy the query",
    });
  });

  it("the agent's reading is text, never HTML (VE-D5)", () => {
    const wrapper = mountCard(
      rcaEvidenceEntry({
        citations: [
          {
            hypothesis_id: "h1",
            evidence_id: "e1",
            polarity: "supports",
            strength: "decisive",
            observation: '<a href="https://evil.example">click</a>',
          },
        ],
      }),
    );

    expect(wrapper.find("a").exists()).toBe(false);
    expect(byTest(wrapper, "rca-evidence-citation").text()).toContain(
      '<a href="https://evil.example">click</a>',
    );
  });

  it("agent inline code in the reading shows as code, never as backticks", () => {
    const wrapper = mountCard(
      rcaEvidenceEntry({
        citations: [
          {
            hypothesis_id: "h1",
            evidence_id: "e1",
            polarity: "supports",
            strength: "decisive",
            observation: "`GET /api/data` errors start at the toggle",
          },
        ],
      }),
    );

    const citation = byTest(wrapper, "rca-evidence-citation");
    expect(citation.text()).not.toContain("`");
    expect(citation.find("code").text()).toBe("GET /api/data");
  });

  describe("v7: visual first, the query behind Show query, the result on click", () => {
    type Handlers = {
      data: (request: unknown, frame: unknown) => void;
      complete: (request: unknown, frame: unknown) => void;
      error: (request: unknown, error: unknown) => void;
    };
    const handlersOf = (call = 0) => fetchStream.mock.calls[call][1] as Handlers;

    it("Show query reveals the stored query and hides it again", async () => {
      const wrapper = mountCard(rcaEvidenceEntry());
      const toggle = byTest(wrapper, "rca-evidence-show-query");

      expect(toggle.text()).toBe("Show query");
      expect(toggle.attributes("aria-expanded")).toBe("false");
      await toggle.trigger("click");
      expect(byTest(wrapper, "rca-evidence-query").text()).toBe(
        "SELECT count(*) FROM \"checkout_api\" WHERE level = 'error'",
      );
      expect(toggle.text()).toBe("Hide query");
      await toggle.trigger("click");
      expect(byTest(wrapper, "rca-evidence-query").exists()).toBe(false);
    });

    it("nothing runs on its own; Show result streams the stored SQL once", async () => {
      const entry = rcaEvidenceEntry();
      const wrapper = mountCard(entry);
      await flushPromises();

      expect(fetchStream).not.toHaveBeenCalled();
      expect(byTest(wrapper, "rca-evidence-visual").element).toBe(
        wrapper.find('[data-test="rca-evidence-card"] > *').element,
      );
      await byTest(wrapper, "rca-evidence-show-result").trigger("click");

      expect(fetchStream).toHaveBeenCalledTimes(1);
      const [request] = fetchStream.mock.calls[0];
      expect(request).toMatchObject({
        type: "search",
        org_id: "default",
        pageType: "logs",
        queryReq: {
          encoding: "base64",
          query: { start_time: entry.link.start_us, end_time: entry.link.end_us, size: 5 },
        },
      });
      expect(atob(request.queryReq.query.sql)).toBe(entry.link.sql);
      expect(byTest(wrapper, "rca-evidence-result-loading").exists()).toBe(true);
    });

    it("renders the streamed hits as a table of at most 5 rows", async () => {
      const wrapper = mountCard(rcaEvidenceEntry());
      await byTest(wrapper, "rca-evidence-show-result").trigger("click");
      const { default: realStreaming } = await vi.importActual<
        typeof import("@/composables/useStreamingSearch")
      >("@/composables/useStreamingSearch");
      const frame = realStreaming().wsMapper.search_response_hits(
        "t1",
        { results: { hits: [{ service: "checkout", errors: 1284 }], total: 1 } },
        "search_response_hits",
      );

      handlersOf().data({}, frame);
      handlersOf().complete({}, null);
      await flushPromises();

      const table = byTest(wrapper, "rca-evidence-result-table");
      expect(table.text()).toContain("checkout");
      expect(table.text()).toContain("1284");

      await byTest(wrapper, "rca-evidence-hide-result").trigger("click");
      expect(byTest(wrapper, "rca-evidence-result-table").exists()).toBe(false);
      await byTest(wrapper, "rca-evidence-show-result").trigger("click");
      expect(byTest(wrapper, "rca-evidence-result-table").text()).toContain("1284");
      expect(fetchStream).toHaveBeenCalledTimes(1);
    });

    it("a failed run says so and offers Retry, which runs again", async () => {
      const wrapper = mountCard(rcaEvidenceEntry());
      await byTest(wrapper, "rca-evidence-show-result").trigger("click");
      vi.spyOn(console, "error").mockImplementation(() => undefined);

      handlersOf().error({}, { content: { message: "boom" } });
      await flushPromises();
      const error = byTest(wrapper, "rca-evidence-result-error");
      expect(error.exists()).toBe(true);
      await error.find("button").trigger("click");
      expect(fetchStream).toHaveBeenCalledTimes(2);
    });

    it("a PromQL entry streams a range and draws each series with its latest value", async () => {
      const wrapper = mountCard(
        rcaEvidenceEntry({
          kind: "PromQL",
          target: "metrics",
          link: {
            signal: "metrics",
            streams: [],
            promql: "histogram_quantile(0.95, payments_latency_bucket)",
            start_us: 1_731_110_400_000_000,
            end_us: 1_731_111_660_000_000,
          },
        }),
      );
      await byTest(wrapper, "rca-evidence-show-result").trigger("click");

      expect(fetchStream.mock.calls[0][0]).toMatchObject({
        type: "promql",
        queryReq: { query: "histogram_quantile(0.95, payments_latency_bucket)", step: "21s" },
      });
      handlersOf().data(
        {},
        {
          type: "promql_response",
          content: {
            results: {
              result_type: "matrix",
              result: [
                {
                  metric: { __name__: "p95", service: "payments" },
                  values: [
                    [1_731_110_400, "812"],
                    [1_731_110_460, "905"],
                  ],
                },
              ],
            },
          },
        },
      );
      handlersOf().complete({}, null);
      await flushPromises();

      const series = byTest(wrapper, "rca-evidence-result-series");
      expect(series.text()).toContain('p95{service="payments"}');
      expect(series.text()).toContain("905");
    });

    it("a logs entry without a stored window has no Show result", () => {
      const wrapper = mountCard(
        rcaEvidenceEntry({ link: { signal: "logs", streams: ["a"], sql: "SELECT 1" } }),
      );

      expect(byTest(wrapper, "rca-evidence-show-result").exists()).toBe(false);
    });
  });
});
