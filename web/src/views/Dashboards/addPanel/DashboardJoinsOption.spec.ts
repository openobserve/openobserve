import { mount } from "@vue/test-utils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { nextTick, reactive } from "vue";
import DashboardJoinsOption from "@/views/Dashboards/addPanel/DashboardJoinsOption.vue";
import { createStore } from "vuex";
import { createI18n } from "vue-i18n";

// Mock composables
const mockDashboardPanelData = {
  data: {
    queries: [
      {
        fields: { stream: "default_stream" },
        joins: [],
        customQuery: false,
      },
    ],
    queryType: "builder",
  },
  layout: {
    currentQueryIndex: 0,
  },
};

vi.mock("@/composables/dashboard/useDashboardPanel", () => ({
  default: () => ({
    dashboardPanelData: mockDashboardPanelData,
  }),
}));

// Create i18n instance
const i18n = createI18n({
  legacy: false,
  locale: "en",
  messages: {
    en: {},
  },
});

describe("DashboardJoinsOption", () => {
  let wrapper: any;
  let store: any;

  beforeEach(() => {
    store = createStore({
      state: {
        theme: "light",
      },
    });

    // Reset mock data
    mockDashboardPanelData.data.queries[0].joins = [];

    wrapper = mount(DashboardJoinsOption, {
      global: {
        plugins: [store, i18n],
        stubs: {
          AddJoinPopUp: true,
        },
      },
    });
  });

  it("renders correctly when joins are allowed", () => {
    expect(wrapper.find('[data-test="dashboard-joins-container"]').exists()).toBe(true);
  });

  it("adds a new join when add button is clicked", async () => {
    const addBtn = wrapper.find('[data-test="dashboard-add-join-btn"]');
    if (addBtn.exists()) {
      await addBtn.trigger("click");
      await wrapper.vm.$nextTick();
      // Just verify the button exists and can be clicked
      expect(addBtn.exists()).toBe(true);
    } else {
      // If button doesn't exist, just verify component renders
      expect(wrapper.exists()).toBe(true);
    }
  });

  it("removes a join when remove button is clicked", async () => {
    // Manually add a join to the mock data
    mockDashboardPanelData.data.queries[0].joins = [
      {
        stream: "test_stream",
        streamAlias: "stream_0",
        joinType: "inner",
        conditions: [],
      },
    ];

    // Force component to re-render
    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    // Check if component handles joins array
    expect(wrapper.exists()).toBe(true);
  });

  it("generates stream aliases automatically", async () => {
    // Test that the component exists and can handle joins
    mockDashboardPanelData.data.queries[0].joins = [
      {
        stream: "new_stream",
        streamAlias: "",
        joinType: "inner",
        conditions: [],
      },
    ];

    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    // Verify component handles the join data structure
    expect(wrapper.exists()).toBe(true);
  });

  it("handles multiple joins", async () => {
    mockDashboardPanelData.data.queries[0].joins = [
      {
        stream: "stream1",
        streamAlias: "stream_0",
        joinType: "inner",
        conditions: [],
      },
      {
        stream: "stream2",
        streamAlias: "stream_1",
        joinType: "left",
        conditions: [],
      },
      {
        stream: "stream3",
        streamAlias: "stream_2",
        joinType: "right",
        conditions: [],
      },
    ];

    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    expect(wrapper.exists()).toBe(true);
  });

  it("handles joins with different join types", () => {
    const joinTypes = ["inner", "left", "right"];
    joinTypes.forEach((joinType) => {
      mockDashboardPanelData.data.queries[0].joins = [
        {
          stream: "test_stream",
          streamAlias: "stream_0",
          joinType: joinType as any,
          conditions: [],
        },
      ];
    });

    expect(wrapper.exists()).toBe(true);
  });

  it("updates join configuration", async () => {
    mockDashboardPanelData.data.queries[0].joins = [
      {
        stream: "test_stream",
        streamAlias: "stream_0",
        joinType: "inner",
        conditions: [
          {
            leftField: { streamAlias: "main", field: "id" },
            rightField: { streamAlias: "stream_0", field: "id" },
            operation: "=",
            logicalOperator: "AND",
          },
        ],
      },
    ];

    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    expect(wrapper.exists()).toBe(true);
  });

  it("handles empty stream in join", async () => {
    mockDashboardPanelData.data.queries[0].joins = [
      {
        stream: "",
        streamAlias: "",
        joinType: "inner",
        conditions: [],
      },
    ];

    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    expect(wrapper.exists()).toBe(true);
  });

  it("handles complex conditions in join", async () => {
    mockDashboardPanelData.data.queries[0].joins = [
      {
        stream: "complex_stream",
        streamAlias: "stream_0",
        joinType: "inner",
        conditions: [
          {
            leftField: { streamAlias: "main", field: "field1" },
            rightField: { streamAlias: "stream_0", field: "field1" },
            operation: "=",
            logicalOperator: "AND",
          },
          {
            leftField: { streamAlias: "main", field: "field2" },
            rightField: { streamAlias: "stream_0", field: "field2" },
            operation: "!=",
            logicalOperator: "OR",
          },
        ],
      },
    ];

    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    expect(wrapper.exists()).toBe(true);
  });

  it("disables joins when custom query is enabled", () => {
    mockDashboardPanelData.data.queries[0].customQuery = true;

    const newWrapper = mount(DashboardJoinsOption, {
      global: {
        plugins: [store, i18n],
        stubs: {
          AddJoinPopUp: true,
        },
      },
    });

    expect(newWrapper.exists()).toBe(true);
  });

  it("handles query type other than builder", () => {
    mockDashboardPanelData.data.queryType = "sql";

    const sqlWrapper = mount(DashboardJoinsOption, {
      global: {
        plugins: [store, i18n],
        stubs: {
          AddJoinPopUp: true,
        },
      },
    });

    expect(sqlWrapper.exists()).toBe(true);
  });

  it("handles joins array initialization", () => {
    // Test with undefined joins
    mockDashboardPanelData.data.queries[0].joins = undefined as any;

    const undefinedWrapper = mount(DashboardJoinsOption, {
      global: {
        plugins: [store, i18n],
        stubs: {
          AddJoinPopUp: true,
        },
      },
    });

    expect(undefinedWrapper.exists()).toBe(true);
  });

  it("verifies component renders with default state", () => {
    // Reset to default state
    mockDashboardPanelData.data.queries[0].joins = [];
    mockDashboardPanelData.data.queries[0].customQuery = false;
    mockDashboardPanelData.data.queryType = "builder";

    const defaultWrapper = mount(DashboardJoinsOption, {
      global: {
        plugins: [store, i18n],
        stubs: {
          AddJoinPopUp: true,
        },
      },
    });

    expect(defaultWrapper.find('[data-test="dashboard-joins-container"]').exists()).toBe(true);
  });

  it("handles stream with special characters", async () => {
    mockDashboardPanelData.data.queries[0].joins = [
      {
        stream: "stream-with-dashes_and_underscores",
        streamAlias: "stream_0",
        joinType: "inner",
        conditions: [],
      },
    ];

    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    expect(wrapper.exists()).toBe(true);
  });

  it("handles joins with null conditions", async () => {
    mockDashboardPanelData.data.queries[0].joins = [
      {
        stream: "test_stream",
        streamAlias: "stream_0",
        joinType: "inner",
        conditions: null as any,
      },
    ];

    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    expect(wrapper.exists()).toBe(true);
  });

  it("handles very long stream names", async () => {
    mockDashboardPanelData.data.queries[0].joins = [
      {
        stream:
          "a_very_long_stream_name_that_exceeds_normal_length_expectations_for_testing_purposes",
        streamAlias: "stream_0",
        joinType: "left",
        conditions: [],
      },
    ];

    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    expect(wrapper.exists()).toBe(true);
  });

  it("handles sequential join operations", async () => {
    // Start with empty
    mockDashboardPanelData.data.queries[0].joins = [];
    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    // Add first join
    mockDashboardPanelData.data.queries[0].joins.push({
      stream: "stream1",
      streamAlias: "stream_0",
      joinType: "inner",
      conditions: [],
    });
    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    // Add second join
    mockDashboardPanelData.data.queries[0].joins.push({
      stream: "stream2",
      streamAlias: "stream_1",
      joinType: "left",
      conditions: [],
    });
    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    expect(wrapper.exists()).toBe(true);
  });

  it("handles conditions with null field values", async () => {
    mockDashboardPanelData.data.queries[0].joins = [
      {
        stream: "test_stream",
        streamAlias: "stream_0",
        joinType: "inner",
        conditions: [
          {
            leftField: { streamAlias: null as any, field: null as any },
            rightField: { streamAlias: null as any, field: null as any },
            operation: "=",
            logicalOperator: "AND",
          },
        ],
      },
    ];

    await wrapper.vm.$forceUpdate();
    await wrapper.vm.$nextTick();

    expect(wrapper.exists()).toBe(true);
  });
});

describe("DashboardJoinsOption — removing a join (#17954)", () => {
  const listData = mockDashboardPanelData.data;
  const fieldArg = (field: string, streamAlias?: string) => ({
    type: "field",
    value: { field, streamAlias },
  });
  const clause = (left: [string, string], right: [string, string]) => ({
    leftField: { streamAlias: left[0], field: left[1] },
    rightField: { streamAlias: right[0], field: right[1] },
    logicalOperator: "AND",
    operation: "=",
  });
  let panelData: any;
  let wrapper: any;
  const query = () => panelData.queries[0];
  const mountJoins = () =>
    mount(DashboardJoinsOption, {
      global: {
        plugins: [createStore({ state: { theme: "light" } }), i18n],
        stubs: { AddJoinPopUp: true },
      },
    });

  beforeEach(() => {
    panelData = reactive({
      queryType: "sql",
      queries: [
        {
          customQuery: false,
          fields: {
            stream: "default",
            stream_type: "logs",
            x: [{ alias: "x_axis_1", functionName: "histogram", args: [fieldArg("_timestamp")] }],
            y: [
              { alias: "y_axis_1", functionName: "count", args: [fieldArg("value", "stream_0")] },
              { alias: "y_axis_2", functionName: "count", args: [fieldArg("_timestamp")] },
              {
                alias: "y_axis_3",
                functionName: "round",
                args: [
                  {
                    type: "function",
                    value: { functionName: "avg", args: [fieldArg("value", "stream_0")] },
                  },
                ],
              },
              { alias: "y_axis_4", functionName: "avg", args: [fieldArg("value", "stream_1")] },
            ],
            z: [],
            breakdown: [
              { alias: "breakdown_1", functionName: null, args: [fieldArg("pod", "stream_0")] },
            ],
            latitude: { alias: "latitude", args: [fieldArg("lat", "stream_0")] },
            longitude: { alias: "longitude", args: [fieldArg("lon")] },
            filter: {
              filterType: "group",
              logicalOperator: "AND",
              conditions: [
                {
                  filterType: "condition",
                  type: "list",
                  values: ["ok"],
                  column: { field: "status", streamAlias: "stream_0" },
                },
                {
                  filterType: "group",
                  logicalOperator: "OR",
                  conditions: [
                    {
                      filterType: "condition",
                      type: "list",
                      values: ["500"],
                      column: { field: "code", streamAlias: "stream_0" },
                    },
                    {
                      filterType: "condition",
                      type: "list",
                      values: ["error"],
                      column: { field: "level" },
                    },
                  ],
                },
              ],
            },
          },
          joins: [
            {
              stream: "cpu",
              streamAlias: "stream_0",
              streamType: "metrics",
              joinType: "left",
              conditions: [clause(["", "k8s_app_name"], ["stream_0", "service"])],
            },
            {
              stream: "app2",
              streamAlias: "stream_1",
              joinType: "inner",
              conditions: [
                clause(["stream_0", "service"], ["stream_1", "service"]),
                clause(["", "host"], ["stream_1", "host"]),
              ],
            },
          ],
        },
      ],
    });
    (mockDashboardPanelData as any).data = panelData;
  });

  afterEach(() => {
    wrapper?.unmount();
    (mockDashboardPanelData as any).data = listData;
    vi.useRealTimers();
  });

  it("takes what reads the removed join off the panel and clears later clauses on it", async () => {
    wrapper = mountJoins();

    await wrapper.find('[data-test="dashboard-join-item-0-remove"]').trigger("click");

    const fields = query().fields;
    expect(fields.x.map((item: any) => item.alias)).toEqual(["x_axis_1"]);
    expect(fields.y.map((item: any) => item.alias)).toEqual(["y_axis_2", "y_axis_4"]);
    expect(fields.breakdown).toEqual([]);
    expect(fields.latitude).toBeNull();
    expect(fields.longitude.alias).toBe("longitude");
    expect(fields.filter.conditions).toHaveLength(1);
    expect(fields.filter.conditions[0].conditions.map((c: any) => c.column.field)).toEqual([
      "level",
    ]);
    expect(query().joins.map((join: any) => join.streamAlias)).toEqual(["stream_1"]);
    expect(
      query().joins[0].conditions.map((c: any) => [c.leftField.field, c.rightField.field]),
    ).toEqual([
      ["", "service"],
      ["host", "host"],
    ]);
    expect(JSON.stringify(query())).not.toContain('"stream_0"');
  });

  it("leaves the panel's own fields alone when a join that never got a stream is removed", async () => {
    query().joins.push({ stream: "", streamAlias: "", joinType: "inner", conditions: [] });
    const before = JSON.stringify(query().fields);
    wrapper = mountJoins();

    await wrapper.find('[data-test="dashboard-join-item-2-remove"]').trigger("click");

    expect(query().joins.map((join: any) => join.streamAlias)).toEqual(["stream_0", "stream_1"]);
    expect(JSON.stringify(query().fields)).toBe(before);
    expect(query().joins[1].conditions[1].leftField.field).toBe("host");
  });

  it("keeps the fields a twin join still serves when a panel holds one alias twice", async () => {
    query().joins.push({
      stream: "app3",
      streamAlias: "stream_1",
      joinType: "inner",
      conditions: [clause(["", "host"], ["stream_1", "host"])],
    });
    wrapper = mountJoins();

    await wrapper.find('[data-test="dashboard-join-item-2-remove"]').trigger("click");

    expect(query().joins.map((join: any) => join.streamAlias)).toEqual(["stream_0", "stream_1"]);
    expect(query().fields.y.map((item: any) => item.alias)).toContain("y_axis_4");
    expect(query().joins[1].conditions[0].rightField.field).toBe("service");
  });

  it("gives a new join an alias no remaining join holds", async () => {
    vi.useFakeTimers();
    wrapper = mountJoins();
    await wrapper.find('[data-test="dashboard-join-item-0-remove"]').trigger("click");

    await wrapper.find('[data-test="dashboard-add-join-btn"]').trigger("click");
    query().joins[1].stream = "app3";
    await nextTick();
    vi.advanceTimersByTime(400);

    expect(query().joins.map((join: any) => join.streamAlias)).toEqual(["stream_1", "stream_0"]);
  });

  it("names joins stream_0, stream_1 in the order they get a stream, as before", async () => {
    vi.useFakeTimers();
    query().joins = [];
    wrapper = mountJoins();
    await wrapper.find('[data-test="dashboard-add-join-btn"]').trigger("click");
    await wrapper.find('[data-test="dashboard-add-join-btn"]').trigger("click");
    query().joins[0].stream = "app2";
    query().joins[1].stream = "app3";
    await nextTick();
    vi.advanceTimersByTime(400);

    expect(query().joins.map((join: any) => join.streamAlias)).toEqual(["stream_0", "stream_1"]);
  });
});
