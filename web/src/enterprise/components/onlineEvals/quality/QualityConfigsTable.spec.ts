// @vitest-environment jsdom
import { defineComponent } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import store from "@/test/unit/helpers/store";
import type { ScoreConfig } from "@/services/online-evals.service";
import type { QualityRow } from "../utils/qualityFormat";
import QualityConfigsTable from "./QualityConfigsTable.vue";

const { push } = vi.hoisted(() => ({ push: vi.fn(() => Promise.resolve()) }));

vi.mock("vue-router", () => ({
  useRoute: () => ({ name: "aiEvaluations", query: { tab: "quality" } }),
  useRouter: () => ({ push, resolve: () => ({ href: "/web/ai/evaluations" }) }),
}));

const HAL_CONFIG: ScoreConfig = {
  id: "hal",
  entity_id: "hal",
  name: "hallucination",
  version: 1,
  data_type: "numeric",
  healthy_threshold: { value: 0.2, direction: "lte" },
};

// Records the prefill it would open, so no alert flow runs.
const CreateAlertActionStub = defineComponent({
  name: "CreateAlertAction",
  props: ["build", "disabledReason", "variant", "source"],
  template: `<button v-bind="$attrs" @click="$emit('built', build())" />`,
});

// Renders every cell slot inside a clickable row, like OTable, so a stopped click stays in its cell.
const OTableStub = defineComponent({
  name: "OTable",
  props: {
    data: { type: Array, default: () => [] },
    columns: { type: Array, default: () => [] },
  },
  emits: ["row-click"],
  template: `
    <div>
      <slot name="subheader" />
      <slot name="toolbar" />
      <div
        v-for="row in data"
        :key="row.configId"
        :data-test="'row-' + row.configId"
        @click="$emit('row-click', row)"
      >
        <template v-for="column in columns" :key="column.id">
          <slot :name="'cell-' + column.id" :row="row" />
        </template>
      </div>
      <slot v-if="!data.length" name="empty" />
    </div>
  `,
});

function row(overrides: Partial<QualityRow>): QualityRow {
  return {
    configId: "id",
    name: "name",
    dataType: "numeric",
    status: "healthy",
    total: 10,
    unhealthy: 0,
    average: 0.5,
    lastScoredAt: null,
    scopeCounts: { span: 0, trace: 10, session: 0 },
    topValue: null,
    description: "",
    version: 1,
    thresholdLabel: "",
    range: { min: 0, max: 1 },
    ...overrides,
  };
}

const ROWS: QualityRow[] = [
  row({
    configId: "ins",
    name: "instruction_following",
    dataType: "categorical",
    status: "attention",
    total: 37,
    unhealthy: 35,
    average: null,
    topValue: { key: "medium", count: 18 },
    thresholdLabel: "high",
    description: "Follows the instructions",
  }),
  row({ configId: "hal", name: "hallucination", status: "healthy", thresholdLabel: "≤ 0.2" }),
  row({ configId: "con", name: "conciseness", status: "unset", unhealthy: null }),
  row({
    configId: "gro",
    name: "groundedness_v2",
    status: "no_data",
    total: 0,
    average: null,
    scopeCounts: { span: 0, trace: 0, session: 0 },
  }),
];

function mountTable(props: Partial<InstanceType<typeof QualityConfigsTable>["$props"]> = {}) {
  return mount(QualityConfigsTable, {
    props: {
      rows: ROWS,
      tileFilter: null,
      loading: false,
      forbidden: false,
      loadError: false,
      agent: null,
      columnVisibility: {},
      scoreConfigs: [HAL_CONFIG],
      ...props,
    },
    global: {
      plugins: [store],
      stubs: { OTable: OTableStub, OEmptyState: true, CreateAlertAction: CreateAlertActionStub },
    },
  });
}

describe("QualityConfigsTable", () => {
  // 1024px leaves 696px for the table; the pinned actions (alert + Config) take theirs.
  it("keeps Score config through Unhealthy clear of the pinned action at 1024px", () => {
    const columns = mountTable().findComponent(OTableStub).props("columns") as {
      id: string;
      size: number;
      minSize?: number;
      meta?: { flex?: boolean };
    }[];
    const through = columns.slice(0, columns.findIndex((c) => c.id === "unhealthy") + 1);
    const width = through.reduce((sum, c) => sum + (c.meta?.flex ? (c.minSize ?? 0) : c.size), 0);
    const actions = columns.find((c) => c.id === "actions")!.size;
    expect(width).toBeLessThanOrEqual(696 - actions);
  });

  it("alerts on one judge with its own healthy rule, and says why a judge without one cannot", async () => {
    const wrapper = mountTable();

    const alert = wrapper.findComponent<typeof CreateAlertActionStub>(
      '[data-test="quality-configs-alert-hal"]',
    );
    expect(alert.props("disabledReason")).toBeNull();
    const prefill = alert.props("build")();
    expect(prefill).toMatchObject({
      streamName: "_llm_scores",
      streamType: "logs",
      name: "hallucination_score_drop",
      meta: { kind: "score_drop", configId: "hal" },
    });
    expect(prefill.sql).toContain("score_config_id IN ('hal')");
    expect(prefill.sql).toContain("WHEN value_numeric > 0.2 THEN 1");
    // A click on it stays in its cell instead of opening the row.
    await wrapper.find('[data-test="quality-configs-alert-hal"]').trigger("click");
    expect(wrapper.emitted("open")).toBeUndefined();

    expect(
      wrapper
        .findComponent<typeof CreateAlertActionStub>('[data-test="quality-configs-alert-con"]')
        .props("disabledReason"),
    ).toBe("No healthy threshold set");
  });

  it("follows the page's score configs, so a new or edited threshold reaches the alert", async () => {
    const wrapper = mountTable({ scoreConfigs: [] });
    const conAlert = () =>
      wrapper.findComponent<typeof CreateAlertActionStub>(
        '[data-test="quality-configs-alert-con"]',
      );
    expect(conAlert().props("disabledReason")).toBe("No healthy threshold set");

    await wrapper.setProps({
      scoreConfigs: [
        HAL_CONFIG,
        { ...HAL_CONFIG, id: "con", entity_id: "con", name: "conciseness" },
      ],
    });
    expect(conAlert().props("disabledReason")).toBeNull();
    expect(conAlert().props("build")().sql).toContain("score_config_id IN ('con')");
  });

  it("shows the four statuses with the design labels and their rule line", () => {
    const text = mountTable().text();
    for (const label of ["Needs attention", "Healthy", "Threshold not set", "No score data"]) {
      expect(text).toContain(label);
    }
    expect(text).toContain("Healthy if high");
    expect(text).toContain("Healthy if ≤ 0.2");
    expect(text).toContain("Set a healthy threshold");
    expect(text).toContain("No scores in this window");
  });

  it("shows the typical score and the unhealthy count before the bold share", () => {
    const wrapper = mountTable();
    const ins = wrapper.find('[data-test="row-ins"]');
    expect(ins.text()).toContain("medium");
    expect(ins.text()).toContain("most common · 18 of 37");
    const unhealthy = wrapper.find('[data-test="quality-configs-unhealthy-ins"]');
    expect(unhealthy.text()).toMatch(/35 out of 37\s*94\.6%/);
    expect(wrapper.find('[data-test="row-hal"]').text()).toContain("average, 0 to 1");
    // No threshold or no scores: a dash instead of the button.
    expect(wrapper.find('[data-test="quality-configs-unhealthy-con"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="quality-configs-unhealthy-gro"]').exists()).toBe(false);
  });

  it("keeps the Unhealthy bar out of the accessible name, so its minimum sliver is never announced", () => {
    const wrapper = mountTable({
      rows: [row({ configId: "tiny", status: "attention", total: 5000, unhealthy: 1 })],
    });
    const cell = wrapper.find('[data-test="quality-configs-unhealthy-tiny"]');
    const bar = cell.find('[role="progressbar"]');
    expect(bar.attributes("aria-hidden")).toBe("true");
    expect(cell.text()).toContain("<0.1%");
  });

  it("colours the Unhealthy bar green, orange or red by share, and keeps the text and its colours", () => {
    const wrapper = mountTable({
      rows: [
        row({ configId: "low", status: "healthy", total: 10, unhealthy: 2 }),
        row({ configId: "mid", status: "attention", total: 10, unhealthy: 5 }),
        row({ configId: "high", status: "attention", total: 10, unhealthy: 9 }),
        row({ configId: "none", status: "unset", total: 10, unhealthy: null }),
      ],
    });
    const fills = {
      low: "bg-progress-bar-success",
      mid: "bg-progress-bar-warning",
      high: "bg-progress-bar-danger",
    };
    for (const [id, fill] of Object.entries(fills)) {
      const cell = wrapper.find(`[data-test="quality-configs-unhealthy-${id}"]`);
      expect(cell.find('[role="progressbar"] > div').classes()).toContain(fill);
      for (const other of Object.values(fills).filter((value) => value !== fill)) {
        expect(cell.find(`.${other}`).exists()).toBe(false);
      }
    }
    const mid = wrapper.find('[data-test="quality-configs-unhealthy-mid"]');
    expect(mid.find(".text-text-secondary").text()).toBe("5 out of 10");
    expect(mid.find(".text-text-heading.font-semibold").text()).toBe("50.0%");
    expect(wrapper.find('[data-test="quality-configs-unhealthy-none"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="row-none"]').find('[role="progressbar"]').exists()).toBe(
      false,
    );
  });

  it("opens the detail from a row click, and with the unhealthy filter from the Unhealthy cell only", async () => {
    const wrapper = mountTable();
    await wrapper.find('[data-test="row-hal"]').trigger("click");
    expect(wrapper.emitted("open")).toEqual([[ROWS[1], "all"]]);
    await wrapper.find('[data-test="quality-configs-unhealthy-ins"]').trigger("click");
    expect(wrapper.emitted("open")).toEqual([
      [ROWS[1], "all"],
      [ROWS[0], "unhealthy"],
    ]);
  });

  it("shows no failed-runs line or Eval Jobs link", () => {
    const wrapper = mountTable();
    expect(wrapper.text()).not.toContain("failed run");
    expect(wrapper.text()).not.toContain("Eval Jobs");
  });

  it("opens the Score Config in the same tab", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    push.mockClear();
    const wrapper = mountTable();
    const button = wrapper.findComponent('[data-test="quality-configs-config-link-hal"]');
    expect(button.props("size")).toBe("icon-sm");
    expect(button.text()).toBe("");
    expect(button.attributes("aria-label")).toBe("View score config");
    expect(button.findComponent({ name: "OTooltip" }).props("content")).toBe("View score config");
    await button.trigger("click");
    expect(push).toHaveBeenLastCalledWith({
      name: "aiEvaluations",
      query: { org_identifier: "default", tab: "scoreConfigs", action: "view", id: "hal" },
    });
    expect(wrapper.emitted("open")).toBeUndefined();
    expect(wrapper.emitted("update:tileFilter")).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  it("names the filtered agent in the empty state's one-click action and asks the page to open it", () => {
    const empty = mountTable({ rows: [], agent: "support-bot" });
    const state = empty.findComponent({ name: "OEmptyState" });
    const action = state.props("actions").find((a: { id: string }) => a.id === "one-click");
    expect(action.titleParams).toEqual({ agent: "support-bot" });
    state.vm.$emit("action", "one-click");
    expect(empty.emitted("one-click")).toHaveLength(1);
  });

  it("leaves the search, column picker and summary chips to the page's scope row", () => {
    const wrapper = mountTable();
    expect(wrapper.find('[data-test="quality-tiles"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="quality-configs-search"]').exists()).toBe(false);
    expect(wrapper.findComponent({ name: "OTableColumnToggle" }).exists()).toBe(false);
  });

  it("matches the search on name and description", async () => {
    const wrapper = mountTable({ search: "instructions" });
    await flushPromises();
    expect(wrapper.find('[data-test="row-ins"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="row-hal"]').exists()).toBe(false);
  });
});
