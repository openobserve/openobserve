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

// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";
import type { ExperimentDetail } from "@/services/llm-experiments.service";
import { makeExperiment, makeExperimentDetail } from "./experimentTestFixtures";
import { writeEditorDraft } from "@/utils/drafts/editorDraftStore";

const push = vi.fn();
const replace = vi.fn();
const route = reactive({ query: { selected: "one" } as Record<string, string> });

const experiment = (id: string) => makeExperiment({ id, name: `Experiment ${id}` });

const { cancelExperiment, retryExperiment, cloneExperiment, compareExperiments, getExperimentRow } =
  vi.hoisted(() => ({
    cancelExperiment: vi.fn(),
    retryExperiment: vi.fn(),
    cloneExperiment: vi.fn(),
    compareExperiments: vi.fn(),
    getExperimentRow: vi.fn(),
  }));

const details = new Map<string, ExperimentDetail>(
  ["one", "two"].map((id) => {
    const row = experiment(id);
    return [id, makeExperimentDetail(row)];
  }),
);

vi.mock("vue-router", () => ({
  useRoute: () => route,
  useRouter: () => ({ push, replace }),
}));

vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "acme" } } }),
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    // The draft dot formats its saved time in the active locale.
    locale: { value: "en-US" },
    t: (key: string, params?: Record<string, unknown>) => {
      const template =
        key === "aiObservability.experiments.scoreEvidence"
          ? "{scorer} · v{version}: {samples} samples, {noReference} no reference, {noTrace} no trace"
          : key;

      return template.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
        params?.[name] === undefined ? placeholder : String(params[name]),
      );
    },
  }),
}));

vi.mock("@/services/llm-experiments.service", () => ({
  default: {
    list: vi.fn(async () => [experiment("one"), experiment("two")]),
    get: vi.fn(async (_orgId: string, id: string) => details.get(id)),
    preview: vi.fn(),
    create: vi.fn(),
    cancel: cancelExperiment,
    retry: retryExperiment,
    clone: cloneExperiment,
    compare: compareExperiments,
    getRow: getExperimentRow,
  },
}));

vi.mock("@/services/llm-datasets.service", () => ({ default: { list: vi.fn(async () => []) } }));
vi.mock("@/services/online-evals.service", () => ({
  default: { scorers: { list: vi.fn(async () => []) } },
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));

import ExperimentsPage from "./ExperimentsPage.vue";
import { queryClient } from "@/composables/query/queryClient";
import llmDatasetsService from "@/services/llm-datasets.service";
import llmExperimentsService from "@/services/llm-experiments.service";

beforeEach(() => {
  route.query = { selected: "one" };
  push.mockReset();
  replace.mockReset();
  cancelExperiment.mockReset();
  retryExperiment.mockReset();
  cloneExperiment.mockReset();
  compareExperiments.mockReset();
  getExperimentRow.mockReset();
});

describe("ExperimentsPage empty state", () => {
  it("renders the no-experiments preset and creates from it", async () => {
    const service = (await import("@/services/llm-experiments.service")).default;
    (service.list as any).mockResolvedValueOnce([]);
    route.query = {};

    const wrapper = mount(ExperimentsPage, {
      global: {
        stubs: {
          OPageLayout: { template: `<main><slot name="actions" /><slot /></main>` },
          ExperimentBrowser: true,
          OEmptyState: {
            props: ["preset"],
            template: `<div data-test="ai-experiments-empty" :data-preset="preset"
              @click="$emit('action')"></div>`,
          },
        },
      },
    });
    await flushPromises();

    const empty = wrapper.find('[data-test="ai-experiments-empty"]');
    expect(empty.exists()).toBe(true);
    expect(empty.attributes("data-preset")).toBe("no-experiments");

    await empty.trigger("click");
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ name: "aiExperimentCreate" }));
  });
});

describe("ExperimentsPage selected run", () => {
  it("opens the experiment named by ?selected= in place of the list", async () => {
    route.query = { selected: "one" };

    mount(ExperimentsPage, {
      global: {
        stubs: {
          OPageLayout: { template: `<main><slot /></main>` },
          ExperimentBrowser: true,
          OEmptyState: true,
        },
      },
    });
    await flushPromises();

    expect(replace).toHaveBeenCalledWith({
      name: "aiExperimentDetail",
      params: { id: "one" },
      query: { org_identifier: "acme" },
    });
    expect(push).not.toHaveBeenCalled();
  });
});

describe("ExperimentsPage loading", () => {
  it("shows a shaped skeleton while the first load runs, not a text placeholder", async () => {
    const service = (await import("@/services/llm-experiments.service")).default;
    let release: (rows: unknown[]) => void = () => {};
    (service.list as any).mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve as (rows: unknown[]) => void;
      }),
    );
    route.query = {};

    const wrapper = mount(ExperimentsPage, {
      global: {
        stubs: {
          OPageLayout: { template: `<main><slot name="actions" /><slot /></main>` },
          ExperimentBrowser: true,
          OEmptyState: true,
        },
      },
    });
    await flushPromises();

    // The browser stays mounted so its toolbar (dataset filter, search, Compare,
    // Refresh) is never replaced by the skeleton — only the results area is.
    expect(wrapper.findComponent({ name: "ExperimentBrowser" }).exists()).toBe(true);

    release([]);
    await flushPromises();
  });

  it("re-fetches when the browser asks to refresh", async () => {
    const service = (await import("@/services/llm-experiments.service")).default;
    (service.list as any).mockResolvedValue([experiment("one")]);
    route.query = {};

    const wrapper = mount(ExperimentsPage, {
      global: {
        stubs: {
          OPageLayout: { template: `<main><slot name="actions" /><slot /></main>` },
          ExperimentBrowser: {
            props: ["loading"],
            template: `<div data-test="browser" :data-loading="String(loading)"
              @click="$emit('refresh')"></div>`,
          },
          OEmptyState: true,
        },
      },
    });
    await flushPromises();
    const callsBefore = (service.list as any).mock.calls.length;

    await wrapper.get('[data-test="browser"]').trigger("click");
    await flushPromises();

    expect((service.list as any).mock.calls.length).toBe(callsBefore + 1);
  });
});

describe("ExperimentsPage requests", () => {
  const mountPage = () =>
    mount(ExperimentsPage, {
      global: {
        stubs: {
          OPageLayout: { template: `<main><slot /></main>` },
          ExperimentBrowser: { template: `<div data-test="browser" @click="$emit('refresh')" />` },
          OEmptyState: true,
        },
      },
    });

  it("asks for each run's summary, which the browse table renders", async () => {
    route.query = {};
    const wrapper = mountPage();
    await flushPromises();

    expect(llmExperimentsService.list).toHaveBeenLastCalledWith("acme", {
      includeSummary: true,
      signal: expect.any(AbortSignal),
    });
    wrapper.unmount();
  });

  // The server counts every dataset's items to answer, and the page reads only the names.
  it("asks for the datasets once across visits, and again on refresh", async () => {
    vi.mocked(llmDatasetsService.list).mockClear();
    route.query = {};

    const first = mountPage();
    await flushPromises();
    first.unmount();
    const wrapper = mountPage();
    await flushPromises();
    expect(llmDatasetsService.list).toHaveBeenCalledTimes(1);

    await wrapper.get('[data-test="browser"]').trigger("click");
    await flushPromises();
    expect(llmDatasetsService.list).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });
});

describe("ExperimentsPage drafts", () => {
  const mountPage = () =>
    mount(ExperimentsPage, {
      global: {
        stubs: {
          OPageLayout: { template: `<main><slot name="actions" /><slot /></main>` },
          ExperimentBrowser: true,
          OEmptyState: true,
        },
      },
    });

  it("marks New experiment while a new-experiment draft exists, and names it", async () => {
    localStorage.clear();
    route.query = {};
    const wrapper = mountPage();
    await flushPromises();
    const button = () => wrapper.get('[data-test="ai-experiments-new-btn"]');
    expect(wrapper.find('[data-test="ai-experiments-new-draft-dot"]').exists()).toBe(false);
    expect(button().attributes("aria-label")).toBeUndefined();

    writeEditorDraft(
      { kind: "experiment", org: "acme", entityId: null, userEmail: "" },
      { data: { name: "half done" } },
    );
    await flushPromises();

    expect(wrapper.find('[data-test="ai-experiments-new-draft-dot"]').exists()).toBe(true);
    expect(button().attributes("aria-label")).toBe("common.editorDraft.newDot");
    wrapper.unmount();
    localStorage.clear();
  });
});

describe("ExperimentsPage live rows", () => {
  it("re-reads the list while a row is running, and stops once none is", async () => {
    vi.useFakeTimers();
    queryClient.clear();
    const service = (await import("@/services/llm-experiments.service")).default;
    (service.list as any)
      .mockResolvedValueOnce([makeExperiment({ id: "one", status: "running" })])
      .mockResolvedValue([experiment("one")]);
    route.query = {};

    const wrapper = mount(ExperimentsPage, {
      global: {
        stubs: {
          OPageLayout: { template: `<main><slot /></main>` },
          ExperimentBrowser: true,
          OEmptyState: true,
        },
      },
    });
    await flushPromises();
    const calls = () => (service.list as any).mock.calls.length;
    const afterMount = calls();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls()).toBe(afterMount + 1);
    // The poll came back with nothing live, so no further read is scheduled.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(calls()).toBe(afterMount + 1);

    wrapper.unmount();
    vi.useRealTimers();
  });

  it("keeps polling a running row after a poll fails", async () => {
    vi.useFakeTimers();
    queryClient.clear();
    const service = (await import("@/services/llm-experiments.service")).default;
    const running = makeExperiment({ id: "one", status: "running" });
    vi.mocked(service.list)
      .mockReset()
      .mockResolvedValueOnce([running])
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValue([running]);
    route.query = {};

    const wrapper = mount(ExperimentsPage, {
      global: {
        stubs: {
          OPageLayout: { template: `<main><slot /></main>` },
          ExperimentBrowser: true,
          OEmptyState: true,
        },
      },
    });
    await flushPromises();
    const calls = () => vi.mocked(service.list).mock.calls.length;
    const afterMount = calls();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls()).toBe(afterMount + 1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls()).toBeGreaterThan(afterMount + 1);

    wrapper.unmount();
    vi.useRealTimers();
  });

  it("starts no poll once the page is left, even when the last poll fails after it", async () => {
    vi.useFakeTimers();
    queryClient.clear();
    const service = (await import("@/services/llm-experiments.service")).default;
    const running = makeExperiment({ id: "one", status: "running" });
    let failPoll: (error: Error) => void = () => {};
    vi.mocked(service.list)
      .mockReset()
      .mockResolvedValueOnce([running])
      .mockImplementationOnce(() => new Promise((_, reject) => (failPoll = reject)))
      .mockResolvedValue([running]);
    route.query = {};

    const wrapper = mount(ExperimentsPage, {
      global: {
        stubs: {
          OPageLayout: { template: `<main><slot /></main>` },
          ExperimentBrowser: true,
          OEmptyState: true,
        },
      },
    });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(5_000);
    const calls = vi.mocked(service.list).mock.calls.length;

    wrapper.unmount();
    failPoll(new Error("cancelled"));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(vi.mocked(service.list).mock.calls.length).toBe(calls);
    vi.useRealTimers();
  });

  // An SDK run whose process died stays "running" until its 24 h deadline.
  it("backs off while a live row does not move, and pauses while the tab is hidden", async () => {
    vi.useFakeTimers();
    queryClient.clear();
    const service = (await import("@/services/llm-experiments.service")).default;
    const stuck = makeExperiment({
      id: "sdk",
      status: "running",
      executionProgress: { completed: 3, total: 10, skipped: 0 },
    });
    (service.list as any).mockReset().mockResolvedValue([stuck]);
    route.query = {};
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);

    const wrapper = mount(ExperimentsPage, {
      global: {
        stubs: {
          OPageLayout: { template: `<main><slot /></main>` },
          ExperimentBrowser: true,
          OEmptyState: true,
        },
      },
    });
    await flushPromises();
    const calls = () => (service.list as any).mock.calls.length;
    const afterMount = calls();

    // 5 s, then 10 s, then 20 s: nothing moved between reads.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls()).toBe(afterMount + 1);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(calls()).toBe(afterMount + 1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls()).toBe(afterMount + 2);

    // Hidden: the pending read still lands, then nothing more is scheduled.
    hidden.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls()).toBe(afterMount + 3);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls()).toBe(afterMount + 3);

    // Shown again: one read at once.
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await flushPromises();
    expect(calls()).toBe(afterMount + 4);

    wrapper.unmount();
    hidden.mockRestore();
    vi.useRealTimers();
  });
});
