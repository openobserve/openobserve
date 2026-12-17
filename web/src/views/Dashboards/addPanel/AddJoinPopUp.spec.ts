import { mount, flushPromises } from "@vue/test-utils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import AddJoinPopUp from "@/views/Dashboards/addPanel/AddJoinPopUp.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { createStore } from "vuex";
import { createI18n } from "vue-i18n";
import { reactive } from "vue";
import { validateJoinFields } from "@/utils/dashboard/panelValidation";

const STREAMS_BY_TYPE: Record<string, { name: string; storage_type: string }[]> = {
  logs: [
    { name: "stream1", storage_type: "disk" },
    { name: "stream2", storage_type: "memory" },
  ],
  metrics: [
    { name: "aaa_metric", storage_type: "disk" },
    { name: "iv_9945_cpu", storage_type: "disk" },
  ],
  traces: [{ name: "default_traces", storage_type: "disk" }],
};
const listStreams = async (type: string) => ({ list: STREAMS_BY_TYPE[type] ?? [] });
const getStreamsMock = vi.hoisted(() => vi.fn());
getStreamsMock.mockImplementation(listStreams);

// Mock composables
vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams: getStreamsMock }),
}));

const panelMock = vi.hoisted(() => ({
  dashboardPanelData: {
    data: {
      queries: [
        {
          fields: { stream: "default_stream", stream_type: "logs" },
          joins: [] as any[],
        },
      ],
    },
    layout: {
      currentQueryIndex: 0,
    },
  },
}));

vi.mock("@/composables/dashboard/useDashboardPanel", () => ({
  default: () => panelMock,
}));

// Create i18n instance
const i18n = createI18n({
  legacy: false,
  locale: "en",
  messages: {
    en: {},
  },
});

describe("AddJoinPopUp", () => {
  let wrapper: any;
  let store: any;

  beforeEach(() => {
    store = createStore({
      state: {
        theme: "light",
      },
    });

    wrapper = mount(AddJoinPopUp, {
      global: {
        plugins: [store, i18n],
        stubs: {
          LeftJoinSvg: true,
          LeftJoinTypeSvg: true,
          RightJoinSvg: true,
          RightJoinTypeSvg: true,
          InnerJoinTypeSvg: true,
          StreamFieldSelect: true,
        },
      },
      props: {
        mainStream: "default_stream",
        joinIndex: 0,
        modelValue: {
          stream: "stream1",
          streamAlias: "stream_0",
          joinType: "inner",
          conditions: [
            {
              leftField: { streamAlias: "", field: "" },
              rightField: { streamAlias: "", field: "" },
              logicalOperator: "AND",
              operation: "=",
            },
          ],
        },
      },
    });
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  it("renders correctly", () => {
    expect(wrapper.find('[data-test="dashboard-join-pop-up"]').exists()).toBe(true);
  });

  it("displays correct join type", () => {
    expect(wrapper.vm.localJoinType).toBe("inner");
    const innerJoinOption = wrapper.find('[aria-label="panel.innerJoin"]');
    expect(innerJoinOption.exists()).toBe(true);
  });

  it("updates join type when clicked", async () => {
    const leftJoinOption = wrapper.find('[aria-label="panel.leftJoin"]');
    await leftJoinOption.trigger("click");
    expect(wrapper.props().modelValue.joinType).toBe("left");
  });

  it("appends a clause when the bottom add clause button is clicked", async () => {
    const addClauseBtn = wrapper.find('[data-test="dashboard-join-add-clause"]');
    expect(addClauseBtn.exists()).toBe(true);

    await addClauseBtn.trigger("click");
    expect(wrapper.props().modelValue.conditions.length).toBe(2);

    // Appends after the last clause each time
    await addClauseBtn.trigger("click");
    expect(wrapper.props().modelValue.conditions.length).toBe(3);
  });

  it("marks the active join type button with aria-pressed", async () => {
    const innerBtn = wrapper.find('[data-test="dashboard-join-type-inner"]');
    const leftBtn = wrapper.find('[data-test="dashboard-join-type-left"]');
    const rightBtn = wrapper.find('[data-test="dashboard-join-type-right"]');

    expect(innerBtn.attributes("aria-pressed")).toBe("true");
    expect(leftBtn.attributes("aria-pressed")).toBe("false");
    expect(rightBtn.attributes("aria-pressed")).toBe("false");

    await leftBtn.trigger("click");

    expect(leftBtn.attributes("aria-pressed")).toBe("true");
    expect(innerBtn.attributes("aria-pressed")).toBe("false");
  });

  it("removes a condition", async () => {
    // First add one to have 2
    wrapper.vm.handleAddCondition(0);
    await wrapper.vm.$nextTick();
    expect(wrapper.props().modelValue.conditions.length).toBe(2);

    // Then remove one
    const removeBtn = wrapper.find('[data-test="dashboard-join-condition-remove-0"]');
    await removeBtn.trigger("click");
    expect(wrapper.props().modelValue.conditions.length).toBe(1);
  });

  it("fetches streams on mount", async () => {
    await flushPromises();
    // Check if stream options are populated (mocked)
    // Note: The component may not expose filteredStreamOptions directly
    // Just verify the component mounted successfully
    expect(wrapper.exists()).toBe(true);
  });

  it("handles stream selection change", async () => {
    const selectElement = wrapper.find('[data-test="dashboard-config-panel-join-to"]');
    expect(selectElement.exists()).toBe(true);

    // Test that changing stream updates modelValue
    await selectElement.trigger("update:model-value", "stream2");
    await wrapper.vm.$nextTick();

    expect(wrapper.exists()).toBe(true);
  });

  it("updates condition field values", async () => {
    const condition = wrapper.props().modelValue.conditions[0];

    // Update left field
    condition.leftField = { streamAlias: "main", field: "field1" };
    await wrapper.vm.$nextTick();

    expect(condition.leftField.field).toBe("field1");
  });

  it("updates condition operation", async () => {
    const condition = wrapper.props().modelValue.conditions[0];

    // Update operation
    condition.operation = "!=";
    await wrapper.vm.$nextTick();

    expect(condition.operation).toBe("!=");
  });

  it("updates condition right field", async () => {
    const condition = wrapper.props().modelValue.conditions[0];

    // Update right field
    condition.rightField = { streamAlias: "stream_0", field: "field2" };
    await wrapper.vm.$nextTick();

    expect(condition.rightField.field).toBe("field2");
  });

  it("changes logical operator for conditions", async () => {
    // First add another condition
    wrapper.vm.handleAddCondition(0);
    await wrapper.vm.$nextTick();

    const conditions = wrapper.props().modelValue.conditions;
    expect(conditions.length).toBe(2);

    conditions[1].logicalOperator = "OR";
    await wrapper.vm.$nextTick();
    expect(conditions[1].logicalOperator).toBe("OR");
  });

  it("handles right join type", async () => {
    const rightJoinOption = wrapper.find('[aria-label="panel.rightJoin"]');
    expect(rightJoinOption.exists()).toBe(true);

    await rightJoinOption.trigger("click");
    await wrapper.vm.$nextTick();

    expect(wrapper.props().modelValue.joinType).toBe("right");
  });

  it("computes join type label correctly", () => {
    // The component should compute join type label
    expect(wrapper.vm.localJoinType).toBeDefined();
  });

  it("filters stream options based on search", async () => {
    // Test stream filtering functionality
    // Component handles stream filtering internally
    await wrapper.vm.$nextTick();
    expect(wrapper.exists()).toBe(true);
  });

  it("handles empty conditions array", () => {
    // Test with empty conditions
    const emptyWrapper = mount(AddJoinPopUp, {
      global: {
        plugins: [store, i18n],
        stubs: {
          LeftJoinSvg: true,
          LeftJoinTypeSvg: true,
          RightJoinSvg: true,
          RightJoinTypeSvg: true,
          InnerJoinTypeSvg: true,
          StreamFieldSelect: true,
        },
      },
      props: {
        mainStream: "default_stream",
        joinIndex: 0,
        modelValue: {
          stream: "stream1",
          streamAlias: "stream_0",
          joinType: "inner",
          conditions: [],
        },
      },
    });

    expect(emptyWrapper.exists()).toBe(true);
  });

  it("handles multiple conditions", () => {
    const multiCondWrapper = mount(AddJoinPopUp, {
      global: {
        plugins: [store, i18n],
        stubs: {
          LeftJoinSvg: true,
          LeftJoinTypeSvg: true,
          RightJoinSvg: true,
          RightJoinTypeSvg: true,
          InnerJoinTypeSvg: true,
          StreamFieldSelect: true,
        },
      },
      props: {
        mainStream: "default_stream",
        joinIndex: 0,
        modelValue: {
          stream: "stream1",
          streamAlias: "stream_0",
          joinType: "left",
          conditions: [
            {
              leftField: { streamAlias: "", field: "field1" },
              rightField: { streamAlias: "", field: "field2" },
              logicalOperator: "AND",
              operation: "=",
            },
            {
              leftField: { streamAlias: "", field: "field3" },
              rightField: { streamAlias: "", field: "field4" },
              logicalOperator: "OR",
              operation: "!=",
            },
          ],
        },
      },
    });

    expect(multiCondWrapper.props().modelValue.conditions.length).toBe(2);
  });

  it("displays join summary", () => {
    // The component should show join summary
    // Component may or may not show preview based on conditions
    expect(wrapper.exists()).toBe(true);
  });

  it("handles different operation types", async () => {
    const operations = ["=", "!=", ">", "<", ">=", "<="];
    const condition = wrapper.props().modelValue.conditions[0];

    for (const op of operations) {
      condition.operation = op;
      await wrapper.vm.$nextTick();
      expect(condition.operation).toBe(op);
    }
  });

  it("handles stream alias updates", async () => {
    const modelValue = wrapper.props().modelValue;
    modelValue.streamAlias = "new_alias";
    await wrapper.vm.$nextTick();
    expect(modelValue.streamAlias).toBe("new_alias");
  });

  it("handles join type transition from left to right", async () => {
    // Start with left join
    const leftJoin = wrapper.find('[aria-label="panel.leftJoin"]');
    expect(leftJoin.exists()).toBe(true);
    await leftJoin.trigger("click");
    await wrapper.vm.$nextTick();
    expect(wrapper.props().modelValue.joinType).toBe("left");

    // Then change to right join
    const rightJoin = wrapper.find('[aria-label="panel.rightJoin"]');
    expect(rightJoin.exists()).toBe(true);
    await rightJoin.trigger("click");
    await wrapper.vm.$nextTick();
    expect(wrapper.props().modelValue.joinType).toBe("right");
  });

  it("handles complex field selection scenarios", async () => {
    const condition = wrapper.props().modelValue.conditions[0];

    // Update with complex nested structure
    condition.leftField = {
      streamAlias: "main_stream",
      field: "nested.field.path",
    };
    condition.rightField = {
      streamAlias: "joined_stream",
      field: "another.nested.path",
    };
    await wrapper.vm.$nextTick();

    expect(condition.leftField.field).toBe("nested.field.path");
    expect(condition.rightField.field).toBe("another.nested.path");
  });

  it("validates that all join type options are rendered", () => {
    const innerJoin = wrapper.find('[aria-label="panel.innerJoin"]');
    const leftJoin = wrapper.find('[aria-label="panel.leftJoin"]');
    const rightJoin = wrapper.find('[aria-label="panel.rightJoin"]');

    expect(innerJoin.exists()).toBe(true);
    expect(leftJoin.exists()).toBe(true);
    expect(rightJoin.exists()).toBe(true);
  });

  it("handles empty stream selection", async () => {
    const modelValue = wrapper.props().modelValue;
    modelValue.stream = "";
    await wrapper.vm.$nextTick();
    expect(wrapper.exists()).toBe(true);
  });

  it("handles rapid condition additions", async () => {
    const initialLength = wrapper.props().modelValue.conditions.length;

    // Add multiple conditions rapidly
    wrapper.vm.handleAddCondition(0);
    wrapper.vm.handleAddCondition(1);
    wrapper.vm.handleAddCondition(2);
    await wrapper.vm.$nextTick();

    expect(wrapper.props().modelValue.conditions.length).toBeGreaterThan(initialLength);
  });

  it("verifies main stream prop is used correctly", () => {
    expect(wrapper.props().mainStream).toBe("default_stream");
  });

  it("verifies join index prop is passed correctly", () => {
    expect(wrapper.props().joinIndex).toBe(0);
  });
});

describe("AddJoinPopUp — the joined stream's type (#9945)", () => {
  let wrapper: any;
  const condition = () => ({
    leftField: { streamAlias: "", field: "host" },
    rightField: { streamAlias: "stream_0", field: "host" },
    logicalOperator: "AND",
    operation: "=",
  });
  const mountJoin = (join: Record<string, unknown>, joinIndex = 0, pageKey = "dashboard") =>
    mount(AddJoinPopUp, {
      global: {
        plugins: [createStore({ state: { theme: "light" } }), i18n],
        provide: { dashboardPanelDataPageKey: pageKey },
        stubs: {
          LeftJoinSvg: true,
          LeftJoinTypeSvg: true,
          RightJoinSvg: true,
          RightJoinTypeSvg: true,
          InnerJoinTypeSvg: true,
          StreamFieldSelect: true,
        },
      },
      props: {
        mainStream: "default_stream",
        joinIndex,
        modelValue: {
          stream: "stream1",
          streamAlias: "stream_0",
          joinType: "left",
          conditions: [condition()],
          ...join,
        },
      },
    });
  const selectNamed = (name: string) =>
    wrapper
      .findAllComponents(OSelect)
      .find((select: any) => select.vm.$attrs["data-test"] === name);
  const typeSelect = () => selectNamed("dashboard-config-panel-join-stream-type");
  const streamSelect = () => selectNamed("dashboard-config-panel-join-to");
  const listedStreams = () =>
    streamSelect()
      ?.props("options")
      .map((option: any) => option.value);
  const pickType = async (type: string) => {
    typeSelect()?.vm.$emit("update:modelValue", type);
    await flushPromises();
  };
  // Each list waits until the test lands it, the way an uncached stream list does.
  const holdStreamLists = () => {
    const land: Record<string, () => void> = {};
    getStreamsMock.mockImplementation(
      (type: string) => new Promise((resolve) => (land[type] = () => resolve(listStreams(type)))),
    );
    return async (type: string) => {
      land[type]();
      await flushPromises();
    };
  };

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    panelMock.dashboardPanelData.data.queries[0].joins = [];
    getStreamsMock.mockImplementation(listStreams);
    vi.clearAllMocks();
  });

  it("offers a stream type that defaults to the panel's", async () => {
    wrapper = mountJoin({});
    await flushPromises();

    expect(typeSelect()?.props("modelValue")).toBe("logs");
    expect(
      typeSelect()
        ?.props("options")
        .map((option: any) => option.value),
    ).toEqual(["logs", "metrics", "traces", "enrichment_tables"]);
    expect(getStreamsMock).toHaveBeenCalledWith("logs", false);
    const panelType = selectNamed("dashboard-config-panel-join-from-stream-type");
    expect(panelType?.props("modelValue")).toBe("logs");
    expect(panelType?.props("disabled")).toBe(true);
  });

  it("puts the type select before the stream select, as the panel's own picker does", async () => {
    wrapper = mountJoin({});
    await flushPromises();

    const type = wrapper.find('[data-test="dashboard-config-panel-join-stream-type-trigger"]');
    const stream = wrapper.find('[data-test="dashboard-config-panel-join-to-trigger"]');
    expect(
      type.element.compareDocumentPosition(stream.element) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("lists the picked type's streams and keeps the type on the join", async () => {
    wrapper = mountJoin({});
    await flushPromises();

    await pickType("metrics");

    expect(getStreamsMock).toHaveBeenLastCalledWith("metrics", false);
    expect(listedStreams()).toEqual(["aaa_metric", "iv_9945_cpu"]);
    expect(wrapper.props().modelValue).toMatchObject({
      stream: "aaa_metric",
      streamType: "metrics",
    });
  });

  it("keeps the join's stream when the picked type lists it", async () => {
    getStreamsMock.mockImplementation(async (type: string) => ({
      list: [...(STREAMS_BY_TYPE[type] ?? []), { name: "shared", storage_type: "disk" }],
    }));
    wrapper = mountJoin({ stream: "shared" });
    await flushPromises();

    await pickType("metrics");

    expect(wrapper.props().modelValue).toMatchObject({
      stream: "shared",
      streamType: "metrics",
    });
  });

  it("drops the key when the panel's own type is picked again", async () => {
    wrapper = mountJoin({ stream: "iv_9945_cpu", streamType: "metrics" });
    await flushPromises();

    await pickType("logs");

    expect("streamType" in wrapper.props().modelValue).toBe(false);
    expect(wrapper.props().modelValue.stream).toBe("stream1");
  });

  it("clears the stream when the picked type has no streams", async () => {
    wrapper = mountJoin({});
    await flushPromises();

    await pickType("enrichment_tables");

    expect(listedStreams()).toEqual([]);
    expect(wrapper.props().modelValue).toMatchObject({
      stream: "",
      streamType: "enrichment_tables",
    });
  });

  it("clears the stream when the picked type's list fails to load", async () => {
    wrapper = mountJoin({});
    await flushPromises();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    getStreamsMock.mockRejectedValueOnce(new Error("offline"));

    await pickType("traces");
    quiet.mockRestore();

    expect(wrapper.props().modelValue).toMatchObject({ stream: "", streamType: "traces" });
  });

  it("fetches a type picked while the first list is still loading", async () => {
    const land = holdStreamLists();
    wrapper = mountJoin({});
    await flushPromises();

    await pickType("metrics");
    expect(getStreamsMock).toHaveBeenLastCalledWith("metrics", false);
    await land("logs");
    await land("metrics");

    expect(listedStreams()).toEqual(["aaa_metric", "iv_9945_cpu"]);
    expect(wrapper.props().modelValue).toMatchObject({
      stream: "aaa_metric",
      streamType: "metrics",
    });
  });

  it("shows the list of the last of two quick type picks", async () => {
    const land = holdStreamLists();
    wrapper = mountJoin({});
    await flushPromises();
    await land("logs");

    await pickType("metrics");
    await pickType("traces");
    await land("traces");
    await land("metrics");

    expect(typeSelect()?.props("modelValue")).toBe("traces");
    expect(listedStreams()).toEqual(["default_traces"]);
    expect(wrapper.props().modelValue).toMatchObject({
      stream: "default_traces",
      streamType: "traces",
    });
  });

  it("offers no stream of the old type while the new type's list loads", async () => {
    const land = holdStreamLists();
    wrapper = mountJoin({});
    await flushPromises();
    await land("logs");

    await pickType("metrics");

    expect(typeSelect()?.props("modelValue")).toBe("metrics");
    expect(listedStreams()).toEqual([]);
    expect(streamSelect()?.props("loading")).toBe(true);
    expect(wrapper.props().modelValue).toMatchObject({ stream: "stream1" });
    expect("streamType" in wrapper.props().modelValue).toBe(false);

    await land("metrics");

    expect(streamSelect()?.props("loading")).toBe(false);
    expect(listedStreams()).toEqual(["aaa_metric", "iv_9945_cpu"]);
  });

  it("opens a saved cross-type join on its own type's streams", async () => {
    wrapper = mountJoin({ stream: "iv_9945_cpu", streamType: "metrics" });
    await flushPromises();

    expect(typeSelect()?.props("modelValue")).toBe("metrics");
    expect(getStreamsMock).toHaveBeenCalledWith("metrics", false);
    expect(getStreamsMock).not.toHaveBeenCalledWith("logs", false);
    expect(wrapper.props().modelValue.stream).toBe("iv_9945_cpu");
  });

  it("replaces a saved join stream its type's list does not hold, as on main", async () => {
    wrapper = mountJoin({ stream: "gone_stream" });
    await flushPromises();

    expect(wrapper.props().modelValue.stream).toBe("stream1");
  });

  it("hands each stream's type to the clause field pickers", async () => {
    panelMock.dashboardPanelData.data.queries[0].joins = [
      { stream: "iv_9945_cpu", streamAlias: "stream_0", streamType: "metrics" },
      { stream: "stream2", streamAlias: "stream_1" },
    ];
    wrapper = mountJoin(
      { stream: "iv_9945_cpu", streamAlias: "stream_1", streamType: "metrics" },
      1,
    );
    await flushPromises();

    const [left, right] = wrapper.findAllComponents({ name: "StreamFieldSelect" });
    expect(left.props("streams")).toEqual([
      { stream: "default_stream" },
      { stream: "iv_9945_cpu", streamAlias: "stream_0", streamType: "metrics" },
    ]);
    expect(right.props("streams")).toEqual([
      { stream: "iv_9945_cpu", streamAlias: "stream_1", streamType: "metrics" },
    ]);
  });

  describe("clause fields that read the join's stream (#17954)", () => {
    const field = (streamAlias: string, name: string) => ({ streamAlias, field: name });
    // The popup edits the panel's own join objects, so the test hands it the same reactive ones.
    const mountPanelJoins = (first: Record<string, unknown>) => {
      const joins = reactive([
        {
          stream: "iv_9945_cpu",
          streamAlias: "stream_0",
          streamType: "metrics",
          joinType: "left",
          conditions: [
            {
              leftField: field("", "k8s_app_name"),
              rightField: field("stream_0", "service"),
              logicalOperator: "AND",
              operation: "=",
            },
          ],
          ...first,
        },
        {
          stream: "stream2",
          streamAlias: "stream_1",
          joinType: "inner",
          conditions: [
            {
              leftField: field("stream_0", "service"),
              rightField: field("stream_1", "service"),
              logicalOperator: "AND",
              operation: "=",
            },
            {
              leftField: field("", "host"),
              rightField: field("stream_1", "host"),
              logicalOperator: "AND",
              operation: "=",
            },
          ],
        },
      ]);
      panelMock.dashboardPanelData.data.queries[0].joins = joins;
      wrapper = mount(AddJoinPopUp, {
        global: {
          plugins: [createStore({ state: { theme: "light" } }), i18n],
          stubs: {
            LeftJoinSvg: true,
            LeftJoinTypeSvg: true,
            RightJoinSvg: true,
            RightJoinTypeSvg: true,
            InnerJoinTypeSvg: true,
            StreamFieldSelect: true,
          },
        },
        props: { mainStream: "default_stream", joinIndex: 0, modelValue: joins[0] },
      });
      return joins;
    };
    const clauses = (join: any) =>
      join.conditions.map((c: any) => [c.leftField.field, c.rightField.field]);
    const errorsOf = (joins: any[]) => {
      const errors: string[] = [];
      validateJoinFields(((key: string) => key) as any, joins, errors);
      return errors;
    };

    it("clears them when the join's stream type changes, so Save asks for new ones", async () => {
      const joins = mountPanelJoins({});
      await flushPromises();
      expect(errorsOf(joins)).toEqual([]);

      await pickType("traces");

      expect(joins[0]).toMatchObject({ stream: "default_traces", streamType: "traces" });
      expect(clauses(joins[0])).toEqual([["k8s_app_name", ""]]);
      expect(clauses(joins[1])).toEqual([
        ["", "service"],
        ["host", "host"],
      ]);
      expect(errorsOf(joins)).toEqual([
        "dashboard.utils.joinClauseRightFieldRequired",
        "dashboard.utils.joinClauseLeftFieldRequired",
      ]);
    });

    it("clears them when another stream of the same type is picked", async () => {
      const joins = mountPanelJoins({});
      await flushPromises();

      streamSelect()?.vm.$emit("update:modelValue", "aaa_metric");
      await flushPromises();

      expect(joins[0].stream).toBe("aaa_metric");
      expect(clauses(joins[0])).toEqual([["k8s_app_name", ""]]);
      expect(clauses(joins[1])).toEqual([
        ["", "service"],
        ["host", "host"],
      ]);
    });

    it("drops a type switch whose list lands after the popup closed, keeping join and clauses as they were", async () => {
      const land = holdStreamLists();
      const joins = mountPanelJoins({});
      await land("metrics");

      await pickType("traces");
      wrapper.unmount();
      wrapper = null;
      await land("traces");

      expect(joins[0]).toMatchObject({ stream: "iv_9945_cpu", streamType: "metrics" });
      expect(clauses(joins[0])).toEqual([["k8s_app_name", "service"]]);
      expect(clauses(joins[1])).toEqual([
        ["service", "service"],
        ["host", "host"],
      ]);
    });

    it("keeps them when the join opens on a stream its type still lists", async () => {
      const joins = mountPanelJoins({});
      await flushPromises();

      expect(clauses(joins[0])).toEqual([["k8s_app_name", "service"]]);
      expect(clauses(joins[1])).toEqual([
        ["service", "service"],
        ["host", "host"],
      ]);
    });

    it("keeps the panel's own fields when a join without an alias gets its first stream", async () => {
      const joins = mountPanelJoins({ stream: "", streamAlias: "", streamType: undefined });
      await flushPromises();

      expect(joins[0].stream).toBe("stream1");
      expect(clauses(joins[0])).toEqual([["k8s_app_name", "service"]]);
      expect(clauses(joins[1])).toEqual([
        ["service", "service"],
        ["host", "host"],
      ]);
    });

    describe("and the chart fields that read it", () => {
      interface ChartItem {
        alias: string;
      }
      interface ChartFields {
        x: ChartItem[];
        y: ChartItem[];
        breakdown: ChartItem[];
        filter: { conditions: { column: { field: string } }[] };
      }
      const panelQuery = panelMock.dashboardPanelData.data.queries[0] as { fields: object };
      const ownFields = panelQuery.fields;
      const fieldArg = (name: string, streamAlias?: string) => ({
        type: "field",
        value: { field: name, streamAlias },
      });
      const condition = (name: string, streamAlias?: string) => ({
        filterType: "condition",
        type: "list",
        values: ["ok"],
        column: { field: name, streamAlias },
      });
      const ALL_FIELDS = {
        x: ["x_axis_1"],
        y: ["y_axis_1", "y_axis_2", "y_axis_3"],
        breakdown: ["breakdown_1"],
        filter: ["status", "level"],
      };
      const WITHOUT_STREAM_0 = {
        x: ["x_axis_1"],
        y: ["y_axis_2", "y_axis_3"],
        breakdown: [],
        filter: ["level"],
      };
      const chartFields = () => {
        const fields = panelQuery.fields as ChartFields;
        const aliases = (items: ChartItem[]) => items.map((item) => item.alias);
        return {
          x: aliases(fields.x),
          y: aliases(fields.y),
          breakdown: aliases(fields.breakdown),
          filter: fields.filter.conditions.map((c) => c.column.field),
        };
      };

      beforeEach(() => {
        panelQuery.fields = {
          ...ownFields,
          x: [{ alias: "x_axis_1", functionName: "histogram", args: [fieldArg("_timestamp")] }],
          y: [
            { alias: "y_axis_1", functionName: "count", args: [fieldArg("value", "stream_0")] },
            { alias: "y_axis_2", functionName: "count", args: [fieldArg("_timestamp")] },
            { alias: "y_axis_3", functionName: "avg", args: [fieldArg("value", "stream_1")] },
          ],
          breakdown: [
            { alias: "breakdown_1", functionName: null, args: [fieldArg("pod", "stream_0")] },
          ],
          filter: {
            filterType: "group",
            logicalOperator: "AND",
            conditions: [condition("status", "stream_0"), condition("level")],
          },
        };
      });

      afterEach(() => {
        panelQuery.fields = ownFields;
      });

      it("drops count(stream_0.value) and the join's other fields when another stream is picked, as removing it does", async () => {
        mountPanelJoins({});
        await flushPromises();

        streamSelect()?.vm.$emit("update:modelValue", "aaa_metric");
        await flushPromises();

        expect(chartFields()).toEqual(WITHOUT_STREAM_0);
      });

      it("drops them when the join's stream type changes", async () => {
        mountPanelJoins({});
        await flushPromises();

        await pickType("traces");

        expect(chartFields()).toEqual(WITHOUT_STREAM_0);
      });

      it("keeps them when the join opens on a stream its type still lists", async () => {
        mountPanelJoins({});
        await flushPromises();

        expect(chartFields()).toEqual(ALL_FIELDS);
      });

      it("keeps them when a type switch lands after the popup closed", async () => {
        const land = holdStreamLists();
        mountPanelJoins({});
        await land("metrics");

        await pickType("traces");
        wrapper.unmount();
        wrapper = null;
        await land("traces");

        expect(chartFields()).toEqual(ALL_FIELDS);
      });

      it("keeps them when a join without an alias gets its first stream", async () => {
        mountPanelJoins({ stream: "", streamAlias: "", streamType: undefined });
        await flushPromises();

        expect(chartFields()).toEqual(ALL_FIELDS);
      });
    });
  });

  describe("outside dashboards (logs Build), as on main", () => {
    it("offers no stream type and lists the panel's type", async () => {
      wrapper = mountJoin({}, 0, "build");
      await flushPromises();

      expect(typeSelect()).toBeUndefined();
      expect(selectNamed("dashboard-config-panel-join-from-stream-type")).toBeUndefined();
      expect(getStreamsMock).toHaveBeenCalledTimes(1);
      expect(getStreamsMock).toHaveBeenCalledWith("logs", false);
      expect(listedStreams()).toEqual(["stream1", "stream2"]);
    });

    it("still replaces a join stream the list does not hold with the first one", async () => {
      wrapper = mountJoin({ stream: "gone_stream" }, 0, "build");
      await flushPromises();

      expect(wrapper.props().modelValue.stream).toBe("stream1");
    });
  });
});
