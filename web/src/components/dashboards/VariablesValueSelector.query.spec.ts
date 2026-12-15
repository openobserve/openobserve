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

import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "vuex";
import i18n from "@/locales";
import { b64DecodeUnicode } from "@/utils/zincutils";
import { qLayoutInjections } from "@/test/unit/helpers/layout-injections";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import {
  useVariablesManager,
  type VariableConfig,
} from "@/composables/dashboard/useVariablesManager";
import {
  QUERY_VARIABLE_NO_VALUES,
  resolveQueryVariableValue,
} from "@/utils/dashboard/variables/queryVariableUtils";
import { clearMetricScanCache } from "@/utils/dashboard/variables/queryVariableLoader";

const { labelValues, streamMock } = vi.hoisted(() => ({
  labelValues: vi.fn(),
  streamMock: vi.fn(),
}));

vi.mock("@/services/metrics", () => ({ default: { labelValues, labels: vi.fn() } }));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: streamMock,
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

import VariablesValueSelector from "./VariablesValueSelector.vue";

const store = createStore({
  state: {
    theme: "light",
    selectedOrganization: { identifier: "org" },
    zoConfig: { timestamp_column: "_timestamp" },
  },
});

const selectedTimeDate = {
  start_time: new Date(1_700_000_000_000),
  end_time: new Date(1_700_003_600_000),
};

const regionVariable = {
  name: "region",
  type: "custom",
  options: [{ label: "EU", value: "eu", selected: true }],
  multiSelect: false,
};

const sqlServiceVariable = {
  name: "service",
  label: "Service",
  type: "query_values",
  multiSelect: false,
  query_data: {
    stream_type: "logs",
    query: "SELECT svc, display FROM logs WHERE region = '$region'",
    value_field: "svc",
    label_field: "display",
    max_record_size: 5,
  },
};

const sentSql = () => b64DecodeUnicode(streamMock.mock.calls.at(-1)[0].queryReq.query.sql);

const streamReturns = (rows: Record<string, unknown>[]) =>
  streamMock.mockImplementation((payload: any, handlers: any) => {
    handlers.data(payload, { type: "search_response_hits", content: { results: { hits: rows } } });
    handlers.data(payload, { type: "end" });
  });

const streamFails = (message: string) =>
  streamMock.mockImplementation((payload: any, handlers: any) => {
    handlers.data(payload, { type: "error", content: { message } });
  });

const mountSelector = (props: Record<string, unknown>) =>
  mount(VariablesValueSelector, {
    props: { selectedTimeDate, ...props },
    global: { plugins: [i18n, store], provide: qLayoutInjections() },
    attachTo: document.body,
  });

const findVariable = (wrapper: any, name: string) =>
  wrapper.vm.variablesData.values.find((v: any) => v.name === name);

describe("VariablesValueSelector — custom and PromQL query_values variables", () => {
  beforeEach(() => {
    streamMock.mockReset();
    labelValues.mockReset();
    clearMetricScanCache();
  });

  it("runs the SQL with the parent value and shows the label of the selected option", async () => {
    streamReturns([
      { svc: "checkout", display: "Checkout" },
      { svc: "cart", display: "Cart" },
      { svc: "checkout", display: "Checkout (dup)" },
    ]);
    const wrapper = mountSelector({
      variablesConfig: { list: [regionVariable, sqlServiceVariable] },
      initialVariableValues: { value: {} },
    });
    await flushPromises();

    expect(sentSql()).toBe("SELECT svc, display FROM logs WHERE region = 'eu'");
    const service = findVariable(wrapper, "service");
    expect(service.options).toEqual([
      { label: "Checkout", value: "checkout" },
      { label: "Cart", value: "cart" },
    ]);
    expect(service.value).toBe("checkout");
    expect(wrapper.find('[data-test="variable-selector-service-inner-value"]').text()).toBe(
      "Checkout",
    );
    wrapper.unmount();
  });

  it("keeps the last good options and shows an error indicator when a reload fails", async () => {
    streamReturns([{ svc: "checkout", display: "Checkout" }]);
    const wrapper = mountSelector({
      variablesConfig: { list: [regionVariable, sqlServiceVariable] },
      initialVariableValues: { value: {} },
    });
    await flushPromises();
    const service = findVariable(wrapper, "service");

    streamFails("table logs not found");
    await (wrapper.vm as any).loadVariableOptions(service);
    await flushPromises();

    expect(service.options).toEqual([{ label: "Checkout", value: "checkout" }]);
    expect(service.value).toBe("checkout");
    expect(service.isLoading).toBe(false);
    expect(service.isVariablePartialLoaded).toBe(true);
    expect(service.queryError).toBe("table logs not found");
    const error = wrapper.find('[data-test="variable-query-error-service"]');
    expect(error.exists()).toBe(true);
    expect(error.classes()).toEqual(expect.arrayContaining(["w-0", "min-w-full"]));
    wrapper.unmount();
  });

  it("shows the capped hint when the query has more rows than max records", async () => {
    streamReturns([{ svc: "a" }, { svc: "b" }, { svc: "c" }]);
    const wrapper = mountSelector({
      variablesConfig: {
        list: [
          regionVariable,
          {
            ...sqlServiceVariable,
            query_data: { ...sqlServiceVariable.query_data, max_record_size: 2 },
          },
        ],
      },
      initialVariableValues: { value: {} },
    });
    await flushPromises();
    expect(findVariable(wrapper, "service").options).toHaveLength(2);
    expect(wrapper.find('[data-test="variable-query-capped-service"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("keeps All unfiltered on a capped list and says it also matches values not listed", async () => {
    streamReturns([{ svc: "a" }, { svc: "b" }, { svc: "c" }]);
    const wrapper = mountSelector({
      variablesConfig: {
        list: [
          regionVariable,
          {
            ...sqlServiceVariable,
            multiSelect: true,
            selectAllValueForMultiSelect: "all",
            query_data: { ...sqlServiceVariable.query_data, max_record_size: 2 },
          },
        ],
      },
      initialVariableValues: { value: {} },
    });
    await flushPromises();
    expect(resolveQueryVariableValue(findVariable(wrapper, "service"))).toEqual([SELECT_ALL_VALUE]);
    const hint = wrapper.find('[data-test="variable-query-all-capped-service"]');
    expect(hint.text()).toBe("All also matches values not listed");
    expect(hint.classes()).toContain("text-text-secondary");
    expect(wrapper.find('[data-test="variable-query-capped-service"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("searches a custom variable on the server without changing the list behind 'All'", async () => {
    streamReturns([{ svc: "a" }, { svc: "b" }, { svc: "c" }]);
    const wrapper = mountSelector({
      variablesConfig: {
        list: [
          {
            name: "service",
            type: "query_values",
            multiSelect: true,
            selectAllValueForMultiSelect: "all",
            query_data: { stream_type: "logs", query: "SELECT svc FROM logs", max_record_size: 2 },
          },
        ],
      },
      initialVariableValues: { value: {} },
    });
    await flushPromises();
    const service = findVariable(wrapper, "service");
    const streamsBefore = streamMock.mock.calls.length;

    streamReturns([{ svc: "host15" }]);
    await (wrapper.vm as any).onVariableSearch(0, { variableItem: service, filterText: "host15" });
    await flushPromises();

    expect(sentSql()).toBe(`SELECT * FROM (SELECT svc FROM logs) WHERE str_match("svc", 'host15')`);
    expect(streamMock.mock.calls.length).toBe(streamsBefore + 1);
    expect(service.querySearch).toEqual({
      text: "host15",
      options: [{ label: "host15", value: "host15" }],
    });
    expect(service.options.map((o: any) => o.value)).toEqual(["a", "b"]);
    expect(resolveQueryVariableValue(service)).toEqual([SELECT_ALL_VALUE]);

    await (wrapper.vm as any).onVariableSearch(0, { variableItem: service, filterText: "" });
    expect(service.querySearch).toBeUndefined();
    expect(streamMock.mock.calls.length).toBe(streamsBefore + 1);
    wrapper.unmount();
  });

  describe("with the variables manager", () => {
    const promNamespace = {
      name: "namespace",
      type: "query_values",
      scope: "global",
      multiSelect: false,
      query_data: {
        stream_type: "metrics",
        query_type: "promql",
        query: 'label_values(kube_pod_info{region="$region"}, namespace)',
      },
    };

    const mountWithManager = async () => {
      const manager = useVariablesManager(i18n.global.t);
      await manager.initialize([{ ...regionVariable, scope: "global" }, promNamespace] as any, {
        tabs: [],
      });
      const wrapper = mountSelector({ variablesManager: manager, scope: "global" });
      await flushPromises();
      await flushPromises();
      return { manager, wrapper };
    };

    it("treats a query variable as loading until its values arrive, then releases panels", async () => {
      let resolveValues!: (value: unknown) => void;
      labelValues.mockReturnValue(new Promise((resolve) => (resolveValues = resolve)));
      const { manager, wrapper } = await mountWithManager();

      expect(manager.isLoading.value).toBe(true);
      expect(labelValues).toHaveBeenCalledWith(
        expect.objectContaining({ label: "namespace", match: 'kube_pod_info{region="eu"}' }),
      );

      resolveValues({ data: { status: "success", data: ["default", "monitoring"] } });
      await flushPromises();

      const namespace = manager.getVariable("namespace", "global")!;
      expect(namespace.value).toBe("default");
      expect(manager.isLoading.value).toBe(false);
      wrapper.unmount();
    });

    const mountWith = async (variables: any[], query: Record<string, string> = {}) => {
      const manager = useVariablesManager(i18n.global.t);
      await manager.initialize(variables, { tabs: [] });
      manager.loadFromUrl({ query });
      manager.commitAll();
      const wrapper = mountSelector({ variablesManager: manager, scope: "global" });
      await flushPromises();
      await flushPromises();
      return { manager, wrapper };
    };
    const promValues = (values: string[]) => ({ data: { status: "success", data: values } });

    it("aborts a PromQL load's requests when a newer load starts or the selector closes", async () => {
      labelValues.mockReturnValue(new Promise(() => {}));
      const { wrapper } = await mountWith([{ ...regionVariable, scope: "global" }, promNamespace]);
      const first = labelValues.mock.calls.at(-1)[0].signal;
      expect(first.aborted).toBe(false);

      await wrapper.setProps({
        selectedTimeDate: {
          start_time: new Date(1_700_003_300_000),
          end_time: new Date(1_700_003_600_000),
        },
      });
      await flushPromises();
      const second = labelValues.mock.calls.at(-1)[0].signal;
      expect(second).not.toBe(first);
      expect(first.aborted).toBe(true);

      wrapper.unmount();
      expect(second.aborted).toBe(true);
    });

    it("reloads on a new time range and drops a value the range no longer has", async () => {
      labelValues.mockResolvedValue(promValues(["default", "monitoring"]));
      const { manager, wrapper } = await mountWith([
        { ...regionVariable, scope: "global" },
        promNamespace,
      ]);
      expect(manager.getVariable("namespace", "global")!.value).toBe("default");

      labelValues.mockClear();
      labelValues.mockResolvedValue(promValues([]));
      await wrapper.setProps({
        selectedTimeDate: {
          start_time: new Date(1_700_003_300_000),
          end_time: new Date(1_700_003_600_000),
        },
      });
      await flushPromises();

      expect(labelValues).toHaveBeenCalledWith(
        expect.objectContaining({ start_time: 1_700_003_300, end_time: 1_700_003_600 }),
      );
      const namespace = manager.getVariable("namespace", "global") as any;
      expect(namespace.value).toBeNull();
      expect(namespace.options).toEqual([]);
      const committed = manager.committedVariablesData.global.find(
        (v: any) => v.name === "namespace",
      );
      expect(committed?.value).toBeNull();
      wrapper.unmount();
    });

    const multiNamespace = {
      ...promNamespace,
      multiSelect: true,
      selectAllValueForMultiSelect: "all",
    };
    const moveRange = (wrapper: any, start: number) =>
      wrapper.setProps({
        selectedTimeDate: { start_time: new Date(start), end_time: new Date(start + 300_000) },
      });
    const committedNamespace = (manager: any) =>
      manager.committedVariablesData.global.find((v: any) => v.name === "namespace");

    it("commits the new list behind 'All' after an empty range, and never leaves it unfiltered", async () => {
      labelValues.mockResolvedValue(promValues([]));
      const { manager, wrapper } = await mountWith([
        { ...regionVariable, scope: "global" },
        multiNamespace,
      ]);
      manager.commitAll();
      expect(resolveQueryVariableValue(committedNamespace(manager))).toEqual([
        QUERY_VARIABLE_NO_VALUES,
      ]);
      expect(wrapper.find('[data-test="variable-selector-namespace-inner-value"]').text()).toBe(
        "(No Data Found)",
      );

      labelValues.mockResolvedValue(promValues(["default", "monitoring"]));
      await moveRange(wrapper, 1_700_002_700_000);
      await flushPromises();

      const committed = committedNamespace(manager);
      expect(committed.value).toEqual(["_o2_all_"]);
      expect(resolveQueryVariableValue(committed)).toEqual(["default", "monitoring"]);
      wrapper.unmount();
    });

    it("lists the latest range when the range changes again before the earlier reload answers", async () => {
      const svc = {
        name: "svc",
        type: "query_values",
        scope: "global",
        multiSelect: false,
        query_data: { stream_type: "logs", query: "SELECT DISTINCT svc FROM logs" },
      };
      streamReturns([{ svc: "new_svc" }]);
      const { manager, wrapper } = await mountWith([svc]);
      const opened = wrapper.vm.variablesData.values.find((v: any) => v.name === "svc");
      await (wrapper.vm as any).loadVariableOptions(opened);
      await flushPromises();

      let answerEarlier!: () => void;
      streamMock.mockImplementationOnce((payload: any, handlers: any) => {
        answerEarlier = () => {
          handlers.data(payload, {
            type: "search_response_hits",
            content: { results: { hits: [{ svc: "old_svc" }, { svc: "new_svc" }] } },
          });
          handlers.data(payload, { type: "end" });
        };
      });
      await moveRange(wrapper, 1_699_980_000_000);
      await flushPromises();
      await moveRange(wrapper, 1_700_003_300_000);
      await flushPromises();
      answerEarlier();
      await flushPromises();

      const lastQuery = streamMock.mock.calls.at(-1)[0].queryReq.query;
      expect(lastQuery.start_time).toBe(1_700_003_300_000);
      const variable = manager.getVariable("svc", "global") as any;
      expect(variable.options).toEqual([{ label: "new_svc", value: "new_svc" }]);
      expect(variable.isLoading).toBe(false);
      wrapper.unmount();
    });

    it("restores an explicit pick once a later range lists its values again", async () => {
      labelValues.mockResolvedValue(promValues(["default", "monitoring", "kube"]));
      const { manager, wrapper } = await mountWith(
        [{ ...regionVariable, scope: "global" }, multiNamespace],
        { "var-namespace": ["default", "monitoring"] as any },
      );
      const namespace = manager.getVariable("namespace", "global") as any;
      expect(namespace.value).toEqual(["default", "monitoring"]);

      labelValues.mockResolvedValue(promValues([]));
      await moveRange(wrapper, 1_700_003_300_000);
      await flushPromises();
      expect(namespace.value).toEqual(["_o2_all_"]);

      labelValues.mockResolvedValue(promValues(["monitoring", "kube"]));
      await moveRange(wrapper, 1_700_002_700_000);
      await flushPromises();
      expect(namespace.value).toEqual(["monitoring"]);

      labelValues.mockResolvedValue(promValues(["default", "monitoring", "kube"]));
      await moveRange(wrapper, 1_700_000_000_000);
      await flushPromises();
      expect(namespace.value).toEqual(["default", "monitoring"]);
      expect(committedNamespace(manager).value).toEqual(["default", "monitoring"]);
      wrapper.unmount();
    });

    it("treats a URL pick on an empty range like an in-page change, and restores it later", async () => {
      labelValues.mockResolvedValue(promValues([]));
      const { manager, wrapper } = await mountWith(
        [{ ...regionVariable, scope: "global" }, multiNamespace],
        { "var-namespace": ["default", "monitoring"] as any },
      );
      const namespace = manager.getVariable("namespace", "global") as any;
      expect(namespace.value).toEqual(["_o2_all_"]);
      expect(namespace.options).toEqual([]);
      expect(committedNamespace(manager).value).toEqual(["_o2_all_"]);

      labelValues.mockResolvedValue(promValues(["default", "monitoring", "kube"]));
      await moveRange(wrapper, 1_700_000_000_000);
      await flushPromises();
      expect(namespace.value).toEqual(["default", "monitoring"]);
      wrapper.unmount();
    });

    it("loads the options behind an 'All' default before panels may run, and keeps All", async () => {
      let resolveValues!: (value: unknown) => void;
      labelValues.mockReturnValue(new Promise((resolve) => (resolveValues = resolve)));
      const { manager, wrapper } = await mountWith([
        { ...regionVariable, scope: "global" },
        { ...promNamespace, multiSelect: true, selectAllValueForMultiSelect: "all" },
      ]);

      const namespace = manager.getVariable("namespace", "global") as any;
      expect(namespace.isVariablePartialLoaded).toBe(false);
      expect(manager.isLoading.value).toBe(true);

      resolveValues(promValues(["default", "monitoring"]));
      await flushPromises();

      expect(namespace.value).toEqual(["_o2_all_"]);
      expect(namespace.options.map((o: any) => o.value)).toEqual(["default", "monitoring"]);
      expect(namespace.isVariablePartialLoaded).toBe(true);
      expect(manager.isLoading.value).toBe(false);
      wrapper.unmount();
    });

    it("shows the unchecked-metrics hint alongside the 'All' hint on a capped scan", async () => {
      const names = Array.from({ length: 201 }, (_, i) => `m${i}`);
      labelValues.mockImplementation(
        async ({ label, match }: { label: string; match?: string }) => {
          if (label === "__name__") return promValues(names);
          if (!match) return { data: { status: "error", error: "match[] must specify a metric" } };
          return promValues([`ns-${match}`]);
        },
      );
      const { wrapper } = await mountWith([
        {
          ...promNamespace,
          multiSelect: true,
          selectAllValueForMultiSelect: "all",
          query_data: {
            ...promNamespace.query_data,
            query: "label_values(namespace)",
            max_record_size: 2,
          },
        },
      ]);
      await vi.waitFor(() =>
        expect(wrapper.find('[data-test="variable-query-all-capped-namespace"]').exists()).toBe(
          true,
        ),
      );
      const truncated = wrapper.find('[data-test="variable-query-metrics-truncated-namespace"]');
      expect(truncated.exists()).toBe(true);
      expect(truncated.classes()).toContain("text-text-secondary");
      wrapper.unmount();
    });

    it("fetches a URL-restored query variable so its label shows, keeping the URL value", async () => {
      streamReturns([
        { svc: "svc-0", display: "checkout" },
        { svc: "svc-1", display: "payments" },
      ]);
      const { manager, wrapper } = await mountWith(
        [
          { ...regionVariable, scope: "global" },
          { ...sqlServiceVariable, scope: "global" },
        ],
        { "var-service": "svc-1" },
      );

      expect(streamMock).toHaveBeenCalled();
      expect(manager.getVariable("service", "global")!.value).toBe("svc-1");
      expect(wrapper.find('[data-test="variable-selector-service-inner-value"]').text()).toBe(
        "payments",
      );
      wrapper.unmount();
    });

    it("ignores saved placeholder options and states why a failing query failed", async () => {
      streamFails("Schema error: No field named service_idd");
      const { manager, wrapper } = await mountWith([
        { ...regionVariable, scope: "global" },
        {
          ...sqlServiceVariable,
          scope: "global",
          options: [{ label: "", value: "", selected: true }],
        },
      ]);

      expect((manager.getVariable("service", "global") as any).options).toEqual([]);
      expect(wrapper.find('[data-test="variable-query-error-service"]').text()).toContain(
        "No field named service_idd",
      );
      wrapper.unmount();
    });

    const autoPromNamespace = {
      name: "namespace",
      type: "query_values",
      scope: "global",
      multiSelect: false,
      query_data: {
        stream_type: "metrics",
        stream: "kube_pod_info",
        field: "namespace",
        query_type: "promql",
        filter: [{ name: "region", operator: "=", value: "$region" }],
      },
    };

    it("runs an auto PromQL variable as label_values with its filters as matchers", async () => {
      labelValues.mockResolvedValue(promValues(["default", "monitoring"]));
      const { manager, wrapper } = await mountWith([
        { ...regionVariable, scope: "global" },
        autoPromNamespace,
      ]);

      expect(labelValues).toHaveBeenCalledWith(
        expect.objectContaining({ label: "namespace", match: 'kube_pod_info{region=~"eu"}' }),
      );
      expect(streamMock).not.toHaveBeenCalled();
      expect(manager.getVariable("namespace", "global")!.value).toBe("default");
      wrapper.unmount();
    });

    it("keeps the '_o2_all_' placeholder for an auto PromQL 'All', even over an empty list", async () => {
      labelValues.mockResolvedValue(promValues([]));
      const { manager, wrapper } = await mountWith([
        { ...regionVariable, scope: "global" },
        { ...autoPromNamespace, multiSelect: true, selectAllValueForMultiSelect: "all" },
      ]);

      const namespace = manager.getVariable("namespace", "global") as any;
      expect(namespace.value).toEqual(["_o2_all_"]);
      expect(resolveQueryVariableValue(namespace)).toEqual(["_o2_all_"]);
      expect(manager.isLoading.value).toBe(false);
      wrapper.unmount();
    });

    const multiCluster = {
      name: "cluster",
      type: "custom",
      scope: "global",
      multiSelect: true,
      options: [
        { label: "prod-eu", value: "prod-eu", selected: true },
        { label: "prod-us", value: "prod-us", selected: true },
      ],
    };
    const valuesSql = () =>
      streamMock.mock.calls
        .filter(([payload]: any) => payload.type === "values")
        .map(([payload]: any) => b64DecodeUnicode(payload.queryReq.sql));

    it("filters an auto SQL variable on a multi-select parent with IN, not an invalid =", async () => {
      const { wrapper } = await mountWith([
        multiCluster,
        {
          name: "namespace",
          type: "query_values",
          scope: "global",
          multiSelect: false,
          query_data: {
            stream_type: "logs",
            stream: "default",
            field: "namespace",
            filter: [
              { name: "cluster", operator: "=", value: "$cluster" },
              { name: "region", operator: "!=", value: "$cluster" },
            ],
          },
        },
      ]);
      // The auto query is built with the lazily loaded SQL parser.
      await vi.waitFor(() => expect(valuesSql()).toHaveLength(1), { timeout: 5000 });
      const sql = valuesSql()[0];
      expect(sql).toContain("\"cluster\" IN ('prod-eu', 'prod-us')");
      expect(sql).toContain("\"region\" NOT IN ('prod-eu', 'prod-us')");
      wrapper.unmount();
    });

    it("filters an auto SQL child on the listed options of a custom parent set to 'All'", async () => {
      streamReturns([{ svc: "checkout" }, { svc: "payments" }]);
      const { wrapper } = await mountWith([
        {
          name: "svc",
          type: "query_values",
          scope: "global",
          multiSelect: true,
          selectAllValueForMultiSelect: "all",
          query_data: { stream_type: "logs", query: "SELECT svc FROM logs", value_field: "svc" },
        },
        {
          name: "pod",
          type: "query_values",
          scope: "global",
          multiSelect: false,
          query_data: {
            stream_type: "logs",
            stream: "default",
            field: "pod",
            filter: [
              { name: "service", operator: "=", value: "$svc" },
              { name: "owner", operator: "IN", value: "$svc" },
            ],
          },
        },
      ]);
      await vi.waitFor(() => expect(valuesSql()).toHaveLength(1), { timeout: 5000 });
      const sql = valuesSql()[0];
      expect(sql).toContain("\"service\" IN ('checkout', 'payments')");
      expect(sql).toContain("\"owner\" IN ('checkout', 'payments')");
      expect(sql).not.toContain("_o2_all_");
      wrapper.unmount();
    });

    it("writes each filter_group leaf exactly as the flat filter rows write it", async () => {
      const env = {
        name: "env",
        type: "custom",
        scope: "global",
        multiSelect: false,
        options: [{ label: "prod", value: "prod", selected: true }],
      };
      const every = { ...multiCluster, name: "every", selectAllValueForMultiSelect: "all" };
      const rows = [
        { name: "k8s-ns", operator: "=", value: "07" },
        { name: "Level", operator: "IN", value: "$env" },
        { name: "a.b", operator: "IN", value: "$cluster" },
        { name: "zone", operator: "=", value: "$cluster" },
        { name: "tier", operator: "=", value: "$every" },
      ];
      const leaves = (connector: string) =>
        rows.map((row) => ({
          type: "condition",
          column: { field: row.name },
          filterType: "condition",
          operator: row.operator,
          value: row.value,
          logicalOperator: connector,
          values: [],
        }));
      const auto = (field: string, extra: Record<string, unknown>) => ({
        name: field,
        type: "query_values",
        scope: "global",
        multiSelect: false,
        query_data: { stream_type: "logs", stream: "default", field, ...extra },
      });
      const group = (connector: string) => ({
        filterType: "group",
        logicalOperator: "AND",
        conditions: leaves(connector),
      });
      const { wrapper } = await mountWith([
        env,
        multiCluster,
        every,
        auto("flat", { filter: rows }),
        auto("anded", { filter_group: group("AND") }),
        auto("ored", { filter_group: group("OR") }),
      ]);
      const sqlFor = (field: string) =>
        streamMock.mock.calls
          .filter(([payload]: any) => payload.queryReq?.fields?.[0] === field)
          .map(([payload]: any) => b64DecodeUnicode(payload.queryReq.sql))[0];
      await vi.waitFor(() => expect(sqlFor("ored")).toBeDefined(), { timeout: 5000 });

      const flat = sqlFor("flat");
      // The flat rows keep main's SQL; only `= $multi` becomes IN.
      expect(flat).toBe(
        `SELECT _timestamp FROM "default" WHERE "k8s-ns" = '07' AND "Level" IN ('prod') AND ` +
          `"a.b" IN ('prod-eu', 'prod-us') AND "zone" IN ('prod-eu', 'prod-us') AND ` +
          `"tier" IN ('prod-eu', 'prod-us')`,
      );
      expect(sqlFor("anded")).toBe(flat);
      expect(sqlFor("ored")).toBe(flat.replaceAll(" AND ", " OR "));
      wrapper.unmount();
    });

    it("matches a multi-select parent with a regex in an auto PromQL variable", async () => {
      labelValues.mockResolvedValue(promValues(["default"]));
      const { wrapper } = await mountWith([
        multiCluster,
        {
          ...autoPromNamespace,
          query_data: {
            ...autoPromNamespace.query_data,
            filter: [{ name: "cluster", operator: "=", value: "$cluster" }],
          },
        },
      ]);
      expect(labelValues).toHaveBeenCalledWith(
        expect.objectContaining({ match: 'kube_pod_info{cluster=~"prod-eu|prod-us"}' }),
      );
      wrapper.unmount();
    });

    it("still loads a legacy auto SQL variable from the field values stream", async () => {
      const { wrapper } = await mountWith([
        { ...regionVariable, scope: "global" },
        {
          name: "host",
          type: "query_values",
          scope: "global",
          multiSelect: false,
          query_data: { stream_type: "logs", stream: "default", field: "host" },
        },
      ]);

      expect(labelValues).not.toHaveBeenCalled();
      expect(streamMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: "values" }),
        expect.anything(),
      );
      wrapper.unmount();
    });

    it("never holds panels when the query fails", async () => {
      labelValues.mockRejectedValue({ response: { data: { message: "bad matcher" } } });
      const { manager, wrapper } = await mountWithManager();

      const namespace = manager.getVariable("namespace", "global") as any;
      expect(namespace.queryError).toBe("bad matcher");
      expect(namespace.isVariablePartialLoaded).toBe(true);
      expect(manager.isLoading.value).toBe(false);
      wrapper.unmount();
    });
  });
});

describe("VariablesValueSelector — variables in a dependency loop", () => {
  const loopVariable = (name: string, query: string): VariableConfig => ({
    name,
    type: "query_values",
    scope: "global",
    value: null,
    query_data: { stream_type: "logs", stream: "app", field: "", query, filter: [] },
  });

  it("shows the loop under each variable in it, naming both", async () => {
    const manager = useVariablesManager(i18n.global.t);
    await manager
      .initialize(
        [
          loopVariable("a", "SELECT x FROM app WHERE y = '$b'"),
          loopVariable("b", "SELECT y FROM app WHERE x = '$a'"),
          { ...regionVariable, type: "custom", scope: "global", value: "eu" },
        ],
        { tabs: [] },
      )
      .catch(() => undefined);
    const wrapper = mountSelector({ variablesManager: manager, scope: "global" });
    await flushPromises();

    for (const name of ["a", "b"]) {
      const message = wrapper.find(`[data-test="variable-cycle-error-${name}"]`);
      expect(message.isVisible()).toBe(true);
      expect(message.text()).toBe("a and b depend on each other.");
    }
    expect(wrapper.find('[data-test="variable-cycle-error-region"]').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe("VariablesValueSelector — a load asked for before the time range is set", () => {
  const fieldVariable = (name: string, filter: unknown[] = []) =>
    ({
      name,
      type: "query_values",
      scope: "global",
      multiSelect: false,
      query_data: { stream_type: "logs", stream: "app", field: name, filter },
    }) as VariableConfig;
  const level = fieldVariable("level");
  const service = fieldVariable("service", [{ name: "level", operator: "=", value: "$level" }]);
  // The panel editor's dateTime before its picker sets a range.
  const noRange = { start_time: "", end_time: "" };

  const valuesByField: Record<string, string[]> = {
    level: ["warn", "debug", "error"],
    service: ["api", "worker"],
  };
  const fieldOf = (payload: any) => payload.queryReq.fields[0];
  const valuesCalls = (field: string) =>
    streamMock.mock.calls.filter((call) => call[0].type === "values" && fieldOf(call[0]) === field);
  // A filtered child builds its query with the lazily loaded SQL parser.
  const waitForServiceLoad = () =>
    vi.waitFor(() => expect(valuesCalls("service")).toHaveLength(1), { timeout: 5000 });

  beforeEach(() => {
    streamMock.mockReset();
    streamMock.mockImplementation((payload: any, handlers: any) => {
      const field = fieldOf(payload);
      const values = (valuesByField[field] ?? []).map((value) => ({ zo_sql_key: value }));
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { hits: [{ field, values }] } },
      });
      handlers.data(payload, { type: "end" });
    });
  });

  // The restore dialog lets the editor mount its selector before the manager has variables.
  const mountBeforeVariables = async (variables: VariableConfig[], range: unknown) => {
    const manager = useVariablesManager(i18n.global.t);
    const wrapper = mountSelector({
      variablesManager: manager,
      showAllVisible: true,
      selectedTimeDate: range,
    });
    await flushPromises();
    await manager.initialize(variables, { tabs: [] });
    manager.loadFromUrl({ query: {} });
    manager.commitAll();
    await flushPromises();
    return { manager, wrapper };
  };

  it("keeps the variable pending without a range, then loads it once when the range is set", async () => {
    const { manager, wrapper } = await mountBeforeVariables([level], noRange);

    expect(streamMock).not.toHaveBeenCalled();
    expect(manager.getVariable("level", "global")!.isVariableLoadingPending).toBe(true);

    await wrapper.setProps({ selectedTimeDate });
    await flushPromises();

    expect(valuesCalls("level")).toHaveLength(1);
    expect(valuesCalls("level")[0][0].queryReq.start_time).toBe(1_700_000_000_000);
    expect(manager.getVariable("level", "global")!.value).toBe("debug");
    expect(wrapper.find('[data-test="variable-selector-level-inner-value"]').text()).toBe("debug");
    wrapper.unmount();
  });

  it("loads a chained child with its parent's value once the range is set", async () => {
    const { manager, wrapper } = await mountBeforeVariables([level, service], noRange);
    expect(streamMock).not.toHaveBeenCalled();

    await wrapper.setProps({ selectedTimeDate });
    await flushPromises();
    expect(valuesCalls("level")).toHaveLength(1);
    await waitForServiceLoad();
    await flushPromises();

    expect(b64DecodeUnicode(valuesCalls("service")[0][0].queryReq.sql)).toContain("'debug'");
    expect(manager.getVariable("service", "global")!.value).toBe("api");
    expect(valuesCalls("service")).toHaveLength(1);
    expect(streamMock).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it("loads at once when the range is already set, and a later range adds no field load", async () => {
    const { manager, wrapper } = await mountBeforeVariables([level, service], selectedTimeDate);
    await waitForServiceLoad();
    await flushPromises();
    expect(valuesCalls("level")).toHaveLength(1);
    expect(manager.getVariable("service", "global")!.value).toBe("api");

    await wrapper.setProps({
      selectedTimeDate: {
        start_time: new Date(1_700_003_300_000),
        end_time: new Date(1_700_003_600_000),
      },
    });
    await flushPromises();

    expect(streamMock).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it("loads once when the selector mounts after the variables and the range, as the dashboard and a draftless editor do", async () => {
    const manager = useVariablesManager(i18n.global.t);
    await manager.initialize([level, service], { tabs: [] });
    manager.loadFromUrl({ query: {} });
    manager.commitAll();
    const wrapper = mountSelector({ variablesManager: manager, scope: "global" });
    await waitForServiceLoad();
    await flushPromises();

    expect(valuesCalls("level")).toHaveLength(1);
    expect(manager.getVariable("level", "global")!.value).toBe("debug");
    expect(manager.getVariable("service", "global")!.value).toBe("api");
    expect(valuesCalls("service")).toHaveLength(1);
    expect(streamMock).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });
});
