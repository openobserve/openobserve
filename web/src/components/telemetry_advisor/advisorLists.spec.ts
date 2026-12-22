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

import { nextTick, ref, type Component } from "vue";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ONameLinkCell from "@/lib/core/Table/cells/ONameLinkCell.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { queryClient } from "@/composables/query/queryClient";
import { telemetryAdvisorKeys } from "@/services/telemetry_advisor.querykeys";
import TelemetryAdvisor from "@/views/TelemetryAdvisor.vue";
import AdvisorApplied from "./AdvisorApplied.vue";
import AdvisorIgnoreDialog from "./AdvisorIgnoreDialog.vue";
import AdvisorOverview from "./AdvisorOverview.vue";
import AdvisorRedactionDialog from "./AdvisorRedactionDialog.vue";
import AdvisorSensitiveTable from "./AdvisorSensitiveTable.vue";
import AdvisorStreamDetail from "./AdvisorStreamDetail.vue";
import AdvisorStreamList from "./AdvisorStreamList.vue";

const { api, toast, route } = vi.hoisted(() => ({
  route: { query: {} as Record<string, string> },
  api: {
    getConfig: vi.fn(),
    summary: vi.fn(),
    findings: vi.fn(),
    streams: vi.fn(),
    rules: vi.fn(),
    ignore: vi.fn(),
  },
  toast: vi.fn(),
}));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/composables/telemetryAdvisor/useAdvisorRights", () => ({
  useAdvisorRights: () => ({ canPost: ref(true) }),
}));
vi.mock("@/composables/telemetryAdvisor/useTelemetryAdvisorEnabled", () => ({
  useLeaveIfTelemetryAdvisorOff: vi.fn(),
}));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRoute: () => route,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/services/telemetry_advisor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/telemetry_advisor")>();
  return { ...actual, default: { ...actual.default, ...api } };
});

const TABLE_WITH_ROWS = {
  props: ["data", "rowActions"],
  template: `<div><div v-for="row in data" :key="row.stream_name">
    <slot name="cell-name" :row="row" />
    <slot name="cell-lastQueried" :row="row" />
    <button
      v-for="a in (rowActions || []).filter((x) => (x.visible?.(row) ?? true) && (!x.items || x.items(row).length))"
      :key="a.id"
      :data-test="'o2-table-row-action-' + a.id"
      :disabled="!!a.disabled?.(row)"
      @click="a.onSelect(row)"
    >{{ typeof a.label === "function" ? a.label(row) : a.label }}</button>
  </div></div>`,
};

let cleanup: (() => void) | undefined;

function mountList(component: Component, props = {}, stubs = {}) {
  const wrapper = shallowMount(component, {
    props,
    global: { stubs },
  });
  cleanup = () => {
    wrapper.unmount();
    queryClient.clear();
  };
  return { wrapper };
}

beforeEach(() => {
  route.query = {};
  api.summary.mockResolvedValue({ data: { last_run: null, window_days: 7, open_by_kind: {} } });
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.clearAllMocks();
});

describe("Advisor lists", () => {
  it("marks every never-queried stream and no stream link as the current page", async () => {
    const stream = { stream_type: "metrics", open_findings: 0, open_by_kind: {}, unused: false };
    api.streams.mockResolvedValue({
      data: {
        items: [
          { ...stream, stream_name: "unused", unused: true, query_count: 0, last_queried_at: 0 },
          { ...stream, stream_name: "kept", query_count: 0, last_queried_at: 0 },
          {
            ...stream,
            stream_name: "used",
            query_count: 3,
            last_queried_at: 1_700_000_000_000_000,
          },
        ],
        total: 3,
      },
    });
    const { wrapper } = mountList(
      AdvisorStreamList,
      { streamType: "metrics" },
      { OTable: TABLE_WITH_ROWS },
    );
    await flushPromises();
    const marked = (name: string) =>
      wrapper.find(`[data-test="telemetry-advisor-unused-${name}"]`).exists();
    expect([marked("unused"), marked("kept"), marked("used")]).toEqual([true, true, false]);
    const links = wrapper.findAllComponents(ONameLinkCell);
    expect(links.map((link) => link.attributes("aria-current"))).toEqual([
      "false",
      "false",
      "false",
    ]);
  });

  it("disables Redact once the redaction is saved, until a newer sample", async () => {
    const finding = {
      kind: "sensitive_field",
      finding_key: "sensitive_field/logs/app/email",
      stream_type: "logs",
      stream_name: "app",
      field: "email",
      evidence: "",
      measured_at: 1,
    };
    api.findings.mockResolvedValue({ data: { items: [finding], total: 1 } });
    const { wrapper } = mountList(AdvisorSensitiveTable, {}, { OTable: TABLE_WITH_ROWS });
    await flushPromises();
    const redact = () => wrapper.find('[data-test="o2-table-row-action-redact"]');

    expect(redact().exists()).toBe(true);
    expect(redact().attributes("disabled")).toBeUndefined();
    await redact().trigger("click");
    wrapper.getComponent(AdvisorRedactionDialog).vm.$emit("saved", finding);
    await nextTick();
    expect(redact().attributes("disabled")).toBeDefined();

    api.findings.mockResolvedValue({
      data: { items: [{ ...finding, measured_at: 2 }], total: 1 },
    });
    await queryClient.invalidateQueries({ queryKey: telemetryAdvisorKeys.results("acme") });
    await flushPromises();
    expect(redact().attributes("disabled")).toBeUndefined();
  });

  it("shows one row per stream, with the actions that stream can use", async () => {
    const finding = (kind: string, stream_type: string, stream_name: string, field = "f") => ({
      kind,
      stream_type,
      stream_name,
      finding_key: `${kind}/${stream_type}/${stream_name}/${field}`,
      field,
      evidence: "",
      est_bytes_per_day: 0,
      ignore: null,
      measured_at: 1,
    });
    api.findings.mockResolvedValue({
      data: {
        items: [
          finding("unused_stream", "metrics", "m"),
          finding("unused_stream", "logs", "l"),
          finding("unused_stream", "logs", "l"),
          finding("index_remove", "logs", "i"),
          finding("sensitive_field", "logs", "s", "email"),
          finding("sensitive_field", "logs", "s", "phone"),
        ],
        total: 6,
      },
    });
    const { wrapper } = mountList(AdvisorOverview, {}, { OTable: TABLE_WITH_ROWS });
    await flushPromises();
    const table = wrapper.findComponent(OTable);
    const names = (table.props("data") as { stream_name: string }[]).map((r) => r.stream_name);
    expect(names.sort()).toEqual(["i", "l", "m", "s"]);
    const actions = wrapper
      .findAll('[data-test^="o2-table-row-action-"]')
      .map((el) => el.attributes("data-test")!.replace("o2-table-row-action-", ""));
    expect(actions.sort()).toEqual(
      [
        ...["drop", "retention", "open", "ignore"],
        ...["retention", "open", "ignore"],
        ...["open", "ignore"],
        ...["redact", "open", "ignore"],
      ].sort(),
    );
  });

  it("offers every old action per finding kind, as items where a row holds several", async () => {
    const finding = (kind: string, stream_type: string, stream_name: string, field = "") => ({
      kind,
      stream_type,
      stream_name,
      finding_key: `${kind}/${stream_name}/${field}`,
      field,
      evidence: "",
      est_bytes_per_day: 1024,
      ignore: null,
      measured_at: 1,
    });
    api.findings.mockResolvedValue({
      data: {
        items: [
          finding("unused_stream", "metrics", "m"),
          finding("unused_field", "logs", "l", "a"),
          finding("unused_field", "logs", "l", "b"),
          finding("sensitive_field", "logs", "l", "email"),
          finding("sensitive_field", "logs", "l", "phone"),
        ],
        total: 5,
      },
    });
    const { wrapper } = mountList(AdvisorOverview, {}, { OTable: TABLE_WITH_ROWS });
    await flushPromises();
    const actions = wrapper.findComponent(OTable).props("rowActions") as any[];
    const items = (stream: string, id: string) => {
      const row = (wrapper.findComponent(OTable).props("data") as any[]).find(
        (r) => r.stream_name === stream,
      );
      return actions
        .find((a) => a.id === id)
        .items(row)
        .map((i: any) => i.id);
    };

    expect(items("m", "drop")).toEqual(["unused_stream/m/"]);
    expect(items("l", "drop")).toEqual(["unused_field/l/a", "unused_field/l/b"]);
    expect(items("l", "redact")).toHaveLength(2);
    expect(items("l", "ignore")).toHaveLength(4);
    expect(items("l", "open")).toEqual(["sensitive", "fields"]);
    expect(items("m", "open")).toEqual(["usage"]);
    expect(actions.map((a) => a.id)).toEqual(["redact", "drop", "retention", "open", "ignore"]);
    const table = wrapper.findComponent(OTable);
    const stream = (table.props("data") as any[]).find((r) => r.stream_name === "l");
    expect(stream.findings).toHaveLength(4);
  });

  it("pages every finding and notes when the cap cut the list", async () => {
    const item = (n: number) => ({
      kind: "unused_stream",
      stream_type: "logs",
      stream_name: `s${n}`,
    });
    api.findings
      .mockResolvedValueOnce({ data: { items: [item(1)], total: 3 } })
      .mockResolvedValueOnce({ data: { items: [item(2), item(3)], total: 3 } });
    const { wrapper } = mountList(AdvisorOverview, {}, { OTable: TABLE_WITH_ROWS });
    await flushPromises();
    expect(api.findings).toHaveBeenCalledTimes(2);
    expect(api.findings.mock.calls[1][1]).toMatchObject({ page: 2, page_size: 500 });
    expect(wrapper.findComponent(OTable).props("data")).toHaveLength(3);
  });

  it.each([
    [403, false],
    [200, true],
  ])("when the findings answer %s, shows the zero count: %s", async (status, shown) => {
    if (status === 200) api.findings.mockResolvedValue({ data: { items: [], total: 0 } });
    else api.findings.mockRejectedValue({ response: { status } });
    const { wrapper } = mountList(
      AdvisorOverview,
      {},
      { OTable: { template: '<div><slot name="toolbar" /></div>' } },
    );
    await flushPromises();
    expect(wrapper.find('[data-test="telemetry-advisor-overview-kind"]').exists()).toBe(shown);
  });

  it("filters the tracked rules by the search text", async () => {
    const rule = {
      kind: "field",
      path: "pipeline",
      condition_text: null,
      registered_by: null,
      labels: [] as string[],
    };
    api.rules.mockResolvedValue({
      data: [
        { ...rule, id: "1", stream_name: "shop", field: "email" },
        { ...rule, id: "2", stream_name: "jobs", field: "debug" },
        { ...rule, id: "3", stream_name: "hits", kind: "aggregation", labels: ["pod"] },
      ],
    });
    const { wrapper } = mountList(
      AdvisorApplied,
      {},
      {
        OTable: {
          name: "OTable",
          props: ["data"],
          template: '<div><slot name="toolbar" /><slot name="empty" /></div>',
        },
      },
    );
    await flushPromises();
    const shown = () =>
      (wrapper.getComponent({ name: "OTable" }).props("data") as { id: string }[]).map((r) => r.id);
    const search = wrapper.getComponent(OSearchInput);
    search.vm.$emit("update:modelValue", "EMAIL");
    await nextTick();
    expect(shown()).toEqual(["1"]);
    search.vm.$emit("update:modelValue", "pod");
    await nextTick();
    expect(shown()).toEqual(["3"]);
    search.vm.$emit("update:modelValue", "nothing");
    await nextTick();
    expect(shown()).toEqual([]);
    expect(wrapper.getComponent(OEmptyState).props("filtered")).toBe(true);
  });

  it("shows the header and pager while rules load, and neither over an empty list", async () => {
    let finish!: (value: { data: never[] }) => void;
    api.rules.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const { wrapper } = mountList(AdvisorApplied);
    const table = wrapper.getComponent(OTable);
    expect([table.props("showHeader"), table.props("pagination")]).toEqual([true, "client"]);
    finish({ data: [] });
    await flushPromises();
    expect([table.props("showHeader"), table.props("pagination")]).toEqual([false, "none"]);
  });
});

describe("AdvisorIgnoreDialog", () => {
  const submitWith = async (status: number) => {
    api.ignore.mockRejectedValue({ response: { status } });
    const { wrapper } = mountList(
      AdvisorIgnoreDialog,
      {
        open: true,
        finding: { kind: "unused_stream", stream_type: "logs", stream_name: "app", field: "" },
      },
      { ODialog: { template: "<div><slot /></div>" } },
    );
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const form = wrapper.getComponent(OForm).props("form") as {
      handleSubmit: () => Promise<void>;
    };
    await form.handleSubmit();
    return { wrapper, invalidate };
  };

  it("closes and refreshes the lists when the finding is already ignored", async () => {
    const { wrapper, invalidate } = await submitWith(409);
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: telemetryAdvisorKeys.results("acme") });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "info" }));
  });

  it("stays open on any other failure", async () => {
    const { wrapper } = await submitWith(500);
    expect(wrapper.emitted("update:open")).toBeUndefined();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
  });
});

describe("TelemetryAdvisor tabs", () => {
  it.each([
    [false, false],
    [true, true],
  ])("with enabled=%s shows the tabs: %s", async (enabled, shown) => {
    api.getConfig.mockResolvedValue({ data: { enabled } });
    const { wrapper } = mountList(
      TelemetryAdvisor,
      {},
      {
        OPageLayout: { template: '<div><slot name="header-tabs" /><slot /></div>' },
        OTabs: { template: "<div><slot /></div>" },
      },
    );
    await flushPromises();
    expect(wrapper.find('[data-test="telemetry-advisor-tab-logs"]').exists()).toBe(shown);
  });

  it.each([
    [true, true],
    [false, false],
  ])(
    "with enabled=%s and a stream in the URL, opens only the stream page: %s",
    async (enabled, open) => {
      route.query = { tab: "logs", stream: "app" };
      api.getConfig.mockResolvedValue({ data: { enabled } });
      const { wrapper } = mountList(TelemetryAdvisor);
      await flushPromises();
      expect(wrapper.findComponent(AdvisorStreamDetail).exists()).toBe(open);
      expect(wrapper.findComponent(OPageLayout).exists()).toBe(!open);
    },
  );
});
