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

import { describe, expect, it, afterEach, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import i18n from "@/locales";

import CreateAlertFromSourceDialog from "@/components/alerts/CreateAlertFromSourceDialog.vue";
import { ALERT_PREFILL_VERSION, type AlertPrefill } from "@/ts/interfaces/alertPrefill";
import { buildPrefillFromPanel, panelQueryChoices } from "@/utils/alerts/prefill/fromPanel";
import { normalizePrefill } from "@/utils/alerts/alertPrefill";

const { copyToClipboard } = vi.hoisted(() => ({ copyToClipboard: vi.fn() }));
vi.mock("@/utils/clipboard", () => ({ copyToClipboard }));
// Monaco's tokenizer does not run in jsdom; the markup it yields is all this dialog renders.
const colorized = async (query: string, lang: string) =>
  `<span class="text-query-syntax-keyword" data-lang="${lang}">${query}</span><script>x</script>`;
const { colorizeQuery } = vi.hoisted(() => ({ colorizeQuery: vi.fn() }));
vi.mock("@/utils/query/colorizeQuery", () => ({ colorizeQuery }));
colorizeQuery.mockImplementation(colorized);

// ODialog and OCodeBlock are portal/highlighter heavy — stub them down to what
// this component's own logic needs.
const ODialogStub = {
  name: "ODialog",
  props: ["open", "primaryButtonDisabled"],
  emits: ["update:open", "click:primary", "click:secondary"],
  template: `<div data-test="dialog-stub"><slot /></div>`,
};

const stubs = {
  ODialog: ODialogStub,
  OCodeBlock: {
    name: "OCodeBlock",
    props: ["code", "wrap", "maxLines"],
    template: `<pre>{{ code }}</pre>`,
  },
  ORadioGroup: { name: "ORadioGroup", template: `<div><slot /></div>` },
  ORadio: { name: "ORadio", props: ["value", "label"], template: `<label>{{ label }}</label>` },
  OToggleGroup: {
    name: "OToggleGroup",
    props: ["modelValue", "type"],
    emits: ["update:modelValue"],
    template: `<div><slot /></div>`,
  },
  OSelect: {
    name: "OSelect",
    props: ["modelValue", "options", "dropdownStyle"],
    emits: ["update:modelValue"],
    template: `<div data-test="query-select-stub" />`,
  },
  OToggleGroupItem: {
    name: "OToggleGroupItem",
    props: ["value"],
    template: `<button><slot /></button>`,
  },
};

const prefill = (overrides: Partial<AlertPrefill> = {}): AlertPrefill => ({
  version: ALERT_PREFILL_VERSION,
  source: "logs",
  sourceLabel: "k8s_logs",
  streamType: "logs",
  streamName: "k8s_logs",
  queryType: "sql",
  sql: 'SELECT * FROM "k8s_logs"',
  periodMinutes: 15,
  warnings: [],
  ...overrides,
});

const mountDialog = (p: AlertPrefill | null, open = true) =>
  mount(CreateAlertFromSourceDialog, {
    props: { open, prefill: p },
    global: { plugins: [i18n], stubs },
  });

let wrapper: ReturnType<typeof mount> | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("CreateAlertFromSourceDialog", () => {
  it("renders the resolved query", () => {
    wrapper = mountDialog(prefill());
    expect(wrapper.find('[data-test="create-alert-query-preview"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("k8s_logs");
  });

  it("formats the SQL for reading without changing what gets saved", () => {
    const oneLiner = `SELECT * FROM "k8s_logs" WHERE code = 500 AND ns = 'prod'`;
    wrapper = mountDialog(prefill({ sql: oneLiner }));

    // Displayed across lines...
    const shown = wrapper.findComponent({ name: "OCodeBlock" }).props("code") as string;
    expect(shown.split("\n").length).toBeGreaterThan(1);

    // ...but the prefill still carries the query verbatim.
    expect((wrapper.props("prefill") as AlertPrefill).sql).toBe(oneLiner);
  });

  it("leaves a promql query alone — the SQL formatter would mangle it", () => {
    wrapper = mountDialog(
      prefill({ queryType: "promql", sql: undefined, promql: "rate(cpu[5m])" }),
    );
    expect(wrapper.findComponent({ name: "OCodeBlock" }).props("code")).toBe("rate(cpu[5m])");
  });

  it("shows the promql query for a promql prefill", () => {
    wrapper = mountDialog(
      prefill({ queryType: "promql", sql: undefined, promql: "rate(cpu[5m])" }),
    );
    expect(wrapper.text()).toContain("rate(cpu[5m])");
  });

  it("hides the stream picker when there is only one stream", () => {
    wrapper = mountDialog(prefill());
    expect(wrapper.find('[data-test="create-alert-stream-picker"]').exists()).toBe(false);
  });

  it("shows the stream picker when the surface offered a choice", () => {
    wrapper = mountDialog(
      prefill({
        streamCandidates: [
          { name: "a", type: "logs" },
          { name: "b", type: "logs" },
        ],
      }),
    );
    expect(wrapper.find('[data-test="create-alert-stream-picker"]').exists()).toBe(true);
  });

  it("renders one banner per warning", () => {
    wrapper = mountDialog(
      prefill({
        warnings: [
          { key: "limitStripped", level: "warning" },
          { key: "absoluteToRolling", level: "warning", params: { minutes: 30 } },
        ],
      }),
    );
    expect(wrapper.find('[data-test="create-alert-warning-limitStripped"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="create-alert-warning-absoluteToRolling"]').exists()).toBe(
      true,
    );
  });

  it("names an unsupported panel type by its chart label in the banner", () => {
    wrapper = mountDialog(
      prefill({
        warnings: [
          { key: "unsupportedPanelType", level: "warning", params: { type: "flame-graph" } },
        ],
      }),
    );
    expect(wrapper.find('[data-test="create-alert-warning-unsupportedPanelType"]').text()).toBe(
      "Flame graph panels have no row count to alert on; check the query before saving.",
    );
  });

  it("disables Continue when the prefill is blocked", () => {
    wrapper = mountDialog(prefill({ warnings: [{ key: "noStream", level: "blocking" }] }));
    expect(wrapper.findComponent(ODialogStub).props("primaryButtonDisabled")).toBe(true);
  });

  describe("a source whose condition is inside its query (T2-23)", () => {
    it("asks no Alert on question, and says the window is the alert's own", async () => {
      const config = (await import("@/aws-exports")).default;
      const was = config.isEnterprise;
      config.isEnterprise = "true";
      try {
        wrapper = mountDialog(
          prefill({ source: "autoobserve", periodMinutes: 15, triggerThreshold: 1 }),
        );
        expect(wrapper.find('[data-test="create-alert-threshold-shape"]').exists()).toBe(false);
        expect(wrapper.find('[data-test="create-alert-window"]').text()).toBe("Last 15 minutes");
      } finally {
        config.isEnterprise = was;
      }
    });
  });

  describe("a threshold the source could not measure (F1)", () => {
    const asking = (value: number | null) =>
      prefill({
        source: "autoobserve",
        sql: 'SELECT count(*) AS errors FROM "app_traces"',
        thresholdInput: {
          label: "Fire above",
          suffix: "errors an hour",
          reason: "AutoObserve found no usual error count for svc-a over the last 7 days.",
          value,
        },
      });

    it("asks for it with the reason and keeps Continue off until it is set", async () => {
      wrapper = mountDialog(asking(null));
      const field = wrapper.find('[data-test="create-alert-threshold-value"]');
      expect(field.exists()).toBe(true);
      expect(wrapper.text()).toContain("errors an hour");
      expect(wrapper.text()).toContain("no usual error count for svc-a");
      expect(wrapper.findComponent(ODialogStub).props("primaryButtonDisabled")).toBe(true);
      await wrapper.findComponent(ODialogStub).vm.$emit("click:primary");
      expect(wrapper.emitted("confirm")).toBeUndefined();
    });

    it("asks the source to rebuild with the typed threshold", async () => {
      wrapper = mountDialog(asking(null));
      await wrapper.find('[data-test="create-alert-threshold-value"] input').setValue("40");
      expect(wrapper.emitted("rebuild")?.at(-1)).toEqual([{ threshold: 40 }]);
    });

    it("lets Continue through on a drafted 0 and shows why it fires on any error", () => {
      wrapper = mountDialog(
        prefill({
          source: "autoobserve",
          sql: 'SELECT count(*) AS errors FROM "app_traces" HAVING count(*) > 0',
          thresholdInput: {
            label: "Fire above",
            suffix: "errors an hour",
            reason: "AutoObserve found no usual error count for svc-a over the last 7 days.",
            note: "This alert fires on any error.",
            value: 0,
          },
        }),
      );
      expect(wrapper.findComponent(ODialogStub).props("primaryButtonDisabled")).toBe(false);
      expect(wrapper.text()).toContain("This alert fires on any error.");
      expect(
        (
          wrapper.find('[data-test="create-alert-threshold-value"] input')
            .element as HTMLInputElement
        ).value,
      ).toBe("0");
    });

    it("asks the source to rebuild with a cleared field as cleared, not as 0", async () => {
      wrapper = mountDialog(asking(0));
      await wrapper.find('[data-test="create-alert-threshold-value"] input').setValue("");
      const [options] = wrapper.emitted("rebuild")!.at(-1) as [{ threshold: number }];
      expect(options.threshold).toBeNaN();
    });

    it("lets Continue through once the rebuilt prefill carries the threshold", () => {
      wrapper = mountDialog(asking(40));
      expect(wrapper.findComponent(ODialogStub).props("primaryButtonDisabled")).toBe(false);
    });

    it("shows no threshold field for a source that set its own", () => {
      wrapper = mountDialog(prefill());
      expect(wrapper.find('[data-test="create-alert-threshold-value"]').exists()).toBe(false);
    });
  });

  it("emits the prefill with the chosen threshold shape on confirm", async () => {
    wrapper = mountDialog(prefill());
    await wrapper.findComponent(ODialogStub).vm.$emit("click:primary");

    const emitted = wrapper.emitted("confirm");
    expect(emitted).toHaveLength(1);
    expect((emitted![0][0] as AlertPrefill).thresholdShape).toBe("matching-rows");
  });

  it("confirms the picked stream with that stream's own query", async () => {
    const group = (column: string) => ({
      filterType: "group" as const,
      logicalOperator: "AND",
      groupId: "g",
      conditions: [{ filterType: "condition", id: "c", column, operator: "=", value: "x" }],
    });
    wrapper = mountDialog(
      prefill({
        streamName: "a",
        queryType: "custom",
        sql: undefined,
        conditions: group("level") as any,
        streamCandidates: [
          {
            name: "a",
            type: "logs",
            query: { queryType: "custom", conditions: group("level") as any },
          },
          {
            name: "b",
            type: "logs",
            query: {
              queryType: "sql",
              sql: 'SELECT count(*) AS matches FROM "b" HAVING count(*) >= 1',
              triggerThreshold: 1,
              triggerOperator: ">=",
            },
          },
        ],
      }),
    );
    await wrapper.findComponent({ name: "ORadioGroup" }).vm.$emit("update:modelValue", "b");
    await wrapper.findComponent(ODialogStub).vm.$emit("click:primary");

    const confirmed = wrapper.emitted("confirm")![0][0] as AlertPrefill;
    expect(confirmed.streamName).toBe("b");
    expect(confirmed.queryType).toBe("sql");
    expect(confirmed.sql).toBe('SELECT count(*) AS matches FROM "b" HAVING count(*) >= 1');
    expect(confirmed.conditions).toBeUndefined();
  });

  it("defaults the threshold shape from the source registry", async () => {
    wrapper = mountDialog(prefill({ source: "patterns" }));
    await wrapper.findComponent(ODialogStub).vm.$emit("click:primary");

    const emitted = wrapper.emitted("confirm");
    expect((emitted![0][0] as AlertPrefill).thresholdShape).toBe("count");
  });

  it("does not emit confirm when the prefill is blocked", async () => {
    wrapper = mountDialog(prefill({ warnings: [{ key: "noStream", level: "blocking" }] }));
    await wrapper.findComponent(ODialogStub).vm.$emit("click:primary");
    expect(wrapper.emitted("confirm")).toBeUndefined();
  });

  it("emits cancel and closes on the secondary button", async () => {
    wrapper = mountDialog(prefill());
    await wrapper.findComponent(ODialogStub).vm.$emit("click:secondary");

    expect(wrapper.emitted("cancel")).toHaveLength(1);
    expect(wrapper.emitted("update:open")?.at(-1)).toEqual([false]);
  });

  describe("pattern filter", () => {
    const withPatterns = (overrides = {}) =>
      prefill({
        source: "patterns",
        patternFilter: { mode: "exclude", visibleCount: 6, totalCount: 15, filtered: true },
        ...overrides,
      });

    it("is hidden for a source that has no patterns to fold in", () => {
      wrapper = mountDialog(prefill());
      expect(wrapper.find('[data-test="create-alert-pattern-mode"]').exists()).toBe(false);
    });

    it("appears when the source declares it can fold patterns in", () => {
      wrapper = mountDialog(withPatterns());
      expect(wrapper.find('[data-test="create-alert-pattern-mode"]').exists()).toBe(true);
    });

    it("states the severity-filter dependency rather than leaving it implicit", () => {
      wrapper = mountDialog(withPatterns());
      const scope = wrapper.find('[data-test="create-alert-pattern-scope"]').text();

      expect(scope).toContain("6");
      expect(scope).toContain("15");
    });

    it("says so plainly when no severity filter is applied", () => {
      wrapper = mountDialog(
        withPatterns({
          patternFilter: { mode: "exclude", visibleCount: 15, totalCount: 15, filtered: false },
        }),
      );
      expect(wrapper.find('[data-test="create-alert-pattern-scope"]').text()).toContain("15");
    });

    it("asks the SOURCE to rebuild on mode change rather than editing SQL itself", async () => {
      wrapper = mountDialog(withPatterns());
      await wrapper
        .findComponent({ name: "OToggleGroup" })
        .vm.$emit("update:modelValue", "include");

      expect(wrapper.emitted("rebuild")).toHaveLength(1);
      expect(wrapper.emitted("rebuild")![0][0]).toEqual({ patternMode: "include" });
    });

    it("does not rebuild when the mode did not actually change", async () => {
      wrapper = mountDialog(withPatterns());
      await wrapper
        .findComponent({ name: "OToggleGroup" })
        .vm.$emit("update:modelValue", "exclude");

      expect(wrapper.emitted("rebuild")).toBeUndefined();
    });
  });

  describe("query choice", () => {
    const twoQueries = (queryIndex = 0) =>
      prefill({
        source: "panel",
        queryType: "promql",
        sql: undefined,
        promql: queryIndex ? "sum(rate(io_ops[1m]))" : "avg(disk_used)",
        queryIndex,
        queryChoices: [
          { index: 0, query: "avg(disk_used)" },
          { index: 1, tabName: "IO", query: "sum(rate(io_ops[1m]))" },
        ],
      });

    it("offers a query select when the panel has two queries", () => {
      wrapper = mountDialog(twoQueries());
      const select = wrapper.findComponent({ name: "OSelect" });
      expect(select.exists()).toBe(true);
      expect(select.props("modelValue")).toBe(0);
      expect(select.props("options").map((o: any) => [o.value, String(o.label)])).toEqual([
        [0, "A: avg(disk_used)"],
        [1, "IO: sum(rate(io_ops[1m]))"],
      ]);
    });

    it("names a query by its legend, else its formula letter", () => {
      wrapper = mountDialog(
        prefill({
          queryType: "promql",
          sql: undefined,
          promql: "sum(rate(requests[5m]))",
          queryIndex: 0,
          queryChoices: [
            { index: 0, legend: "requests", ref: "A", query: "sum(rate(requests[5m]))" },
            { index: 1, ref: "C", query: "sum(rate(errors[5m]))" },
          ],
        }),
      );
      const labels = wrapper
        .findComponent({ name: "OSelect" })
        .props("options")
        .map((o: any) => String(o.label));
      expect(labels).toEqual(["requests: sum(rate(requests[5m]))", "C: sum(rate(errors[5m]))"]);
    });

    it("keeps the whole query in its option label, collapsed to one line, for the select to cut", () => {
      const long = `SELECT histogram(_timestamp, '1 minute') as "x_axis_1",\n  sum(${"a".repeat(80)}) as "y_axis_1"`;
      wrapper = mountDialog(
        prefill({
          queryIndex: 0,
          queryChoices: [
            { index: 0, tabName: "Total retries", query: long },
            { index: 1, query: "SELECT 1" },
          ],
        }),
      );
      const select = wrapper.findComponent({ name: "OSelect" });
      expect(String(select.props("options")[0].label)).toBe(
        `Total retries: ${long.replace(/\s+/g, " ")}`,
      );
      expect(select.props("dropdownStyle")).toEqual({ width: "var(--reka-select-trigger-width)" });
    });

    it("rebuilds the prefill for the chosen query", async () => {
      wrapper = mountDialog(twoQueries());
      await wrapper.findComponent({ name: "OSelect" }).vm.$emit("update:modelValue", 1);

      expect(wrapper.emitted("rebuild")![0][0]).toEqual({ queryIndex: 1 });

      await wrapper.setProps({ prefill: twoQueries(1) });
      expect(wrapper.findComponent({ name: "OSelect" }).props("modelValue")).toBe(1);
    });

    it("has no query select for a single query", () => {
      wrapper = mountDialog(prefill());
      expect(wrapper.findComponent({ name: "OSelect" }).exists()).toBe(false);
    });
  });

  describe("dashboard panel with several queries", () => {
    const choices = [
      { index: 0, query: "avg(disk_used)" },
      { index: 1, tabName: "IO", query: "sum(rate(io_ops[1m]))" },
    ];
    const panelPick = (overrides: Partial<AlertPrefill> = {}) =>
      prefill({
        source: "panel",
        queryType: "promql",
        sql: undefined,
        promql: "sum(rate(io_ops[1m]))",
        queryIndex: 1,
        queryChoices: choices,
        warnings: [{ key: "absoluteToRolling", level: "warning", params: { minutes: 30 } }],
        ...overrides,
      });
    const has = (dataTest: string) => wrapper!.find(`[data-test="${dataTest}"]`).exists();

    it("asks only which query, with the one line of context", () => {
      wrapper = mountDialog(panelPick());

      expect(wrapper.find('[data-test="create-alert-query-picker-intro"]').text()).toBe(
        "There are multiple queries. Select which one to create the alert from.",
      );
      const select = wrapper.findComponent({ name: "OSelect" });
      expect(select.props("modelValue")).toBe(1);
      expect(has("create-alert-threshold-shape")).toBe(false);
      expect(has("create-alert-window")).toBe(false);
      expect(has("create-alert-query-preview")).toBe(false);
      expect(has("create-alert-warning-absoluteToRolling")).toBe(false);
    });

    it("shows the whole picked query, colorized like the Query Inspector, and copies it", async () => {
      const multiLine = "sum by (instance) (\n  rate(io_ops[1m])\n)";
      wrapper = mountDialog(
        panelPick({
          queryChoices: [choices[0], { ...choices[1], query: multiLine }],
        }),
      );
      await flushPromises();

      const block = wrapper.find('[data-test="create-alert-picked-query"]');
      expect(block.text()).toContain("Query");
      const text = wrapper.find('[data-test="create-alert-picked-query-text"]');
      expect(text.classes()).toEqual(
        expect.arrayContaining(["font-mono", "whitespace-pre-wrap", "break-all", "max-h-40"]),
      );
      const keyword = text.find(".text-query-syntax-keyword");
      expect(keyword.attributes("data-lang")).toBe("promql");
      expect(keyword.element.textContent).toBe(multiLine);
      expect(text.find("script").exists()).toBe(false);

      await wrapper.find('[data-test="create-alert-picked-query-copy"]').trigger("click");
      expect(copyToClipboard).toHaveBeenCalledWith(multiLine, expect.any(Function));
    });

    it("follows the pick, showing the newly chosen query", async () => {
      wrapper = mountDialog(panelPick());
      await flushPromises();
      expect(wrapper.find('[data-test="create-alert-picked-query-text"]').text()).toBe(
        "sum(rate(io_ops[1m]))",
      );

      await wrapper.setProps({ prefill: panelPick({ queryIndex: 0, promql: "avg(disk_used)" }) });
      await flushPromises();
      expect(wrapper.find('[data-test="create-alert-picked-query-text"]').text()).toBe(
        "avg(disk_used)",
      );
    });

    it("keeps the plain query when the colorizer fails to load", async () => {
      colorizeQuery.mockRejectedValueOnce(new Error("chunk failed"));
      wrapper = mountDialog(
        panelPick({ queryChoices: [choices[0], { ...choices[1], query: "a < b" }] }),
      );
      await flushPromises();

      const text = wrapper.find('[data-test="create-alert-picked-query-text"]');
      expect(text.text()).toBe("a < b");
      expect(text.find(".text-query-syntax-keyword").exists()).toBe(false);
    });

    it("keeps the latest coloring when an earlier run for the same text finishes last", async () => {
      let finishFirst: (html: string) => void = () => {};
      colorizeQuery.mockImplementationOnce(
        () => new Promise<string>((resolve) => (finishFirst = resolve)),
      );
      wrapper = mountDialog(panelPick());
      await flushPromises();
      await wrapper.setProps({ prefill: panelPick({ queryType: "sql" }) });
      await flushPromises();

      finishFirst('<span class="stale">sum(rate(io_ops[1m]))</span>');
      await flushPromises();
      const text = wrapper.find('[data-test="create-alert-picked-query-text"]');
      expect(text.find(".stale").exists()).toBe(false);
      expect(text.find(".text-query-syntax-keyword").attributes("data-lang")).toBe("sql");
    });

    it("hands the hidden non-blocking warnings on to the form", async () => {
      wrapper = mountDialog(panelPick());
      await wrapper.findComponent(ODialogStub).vm.$emit("click:primary");

      const confirmed = wrapper.emitted("confirm")![0][0] as AlertPrefill;
      expect(confirmed.warnings.map((w) => w.key)).toEqual(["absoluteToRolling"]);
      expect(confirmed.queryIndex).toBe(1);
    });

    it("still states a blocking warning and keeps Continue disabled", () => {
      wrapper = mountDialog(
        panelPick({
          warnings: [
            { key: "absoluteToRolling", level: "warning", params: { minutes: 30 } },
            { key: "unresolvedQuery", level: "blocking" },
          ],
        }),
      );

      expect(has("create-alert-warning-unresolvedQuery")).toBe(true);
      expect(has("create-alert-warning-absoluteToRolling")).toBe(false);
      expect(wrapper.findComponent(ODialogStub).props("primaryButtonDisabled")).toBe(true);
    });

    it("is minimal for a metrics-explorer chart too", () => {
      wrapper = mountDialog(panelPick({ source: "explorer" }));
      expect(has("create-alert-query-picker-intro")).toBe(true);
      expect(has("create-alert-query-preview")).toBe(false);
    });

    it("leaves a single-query panel's dialog as it was", () => {
      wrapper = mountDialog(
        panelPick({
          queryChoices: undefined,
          queryIndex: undefined,
          warnings: [{ key: "unresolvedQuery", level: "blocking" }],
        }),
      );
      expect(has("create-alert-query-picker-intro")).toBe(false);
      expect(has("create-alert-picked-query")).toBe(false);
      expect(has("create-alert-threshold-shape")).toBe(true);
      expect(has("create-alert-query-preview")).toBe(true);
    });

    it("leaves other sources' query choice dialog unchanged", () => {
      wrapper = mountDialog(panelPick({ source: "logs" }));
      expect(has("create-alert-picked-query")).toBe(false);
      expect(has("create-alert-query-picker-intro")).toBe(false);
      expect(has("create-alert-threshold-shape")).toBe(true);
      expect(has("create-alert-window")).toBe(true);
      expect(has("create-alert-query-preview")).toBe(true);
      expect(has("create-alert-warning-absoluteToRolling")).toBe(true);
    });

    it("labels the real query select with the intro and shows the preselected query", async () => {
      const queries = [
        { query: "avg(disk_used)", fields: { stream: "disk_used", stream_type: "metrics" } },
        {
          query: "sum(rate(io_ops[1m]))",
          tabName: "IO",
          fields: { stream: "io_ops", stream_type: "metrics" },
        },
      ];
      const built = normalizePrefill(
        buildPrefillFromPanel({
          panelTitle: "Disk and IO",
          queries,
          queryType: "promql",
          queryIndex: 1,
          queryChoices: panelQueryChoices(queries, undefined),
          executedQuery: "sum(rate(io_ops[1m]))",
          timeRange: { value_type: "relative", relative_value: 15, relative_period: "Minutes" },
        }),
      );
      const { OSelect: _select, ...withoutSelectStub } = stubs;
      wrapper = mount(CreateAlertFromSourceDialog, {
        props: { open: true, prefill: built },
        global: { plugins: [i18n], stubs: withoutSelectStub },
      });

      await flushPromises();

      const intro = wrapper.find('[data-test="create-alert-query-picker-intro"]');
      const trigger = wrapper.find(`#${intro.attributes("for")}`);
      expect(trigger.exists()).toBe(true);
      expect(trigger.text()).toContain("IO: sum(rate(io_ops[1m]))");
      expect(trigger.find('[data-test="o-truncated-text"]').text()).toBe(
        "IO: sum(rate(io_ops[1m]))",
      );
    });
  });

  it("renders nothing but the shell when there is no prefill", () => {
    wrapper = mountDialog(null);
    expect(wrapper.find('[data-test="create-alert-query-preview"]').exists()).toBe(false);
  });

  it("reseeds its controls when a new prefill arrives", async () => {
    wrapper = mountDialog(prefill({ source: "logs" }));
    await wrapper.setProps({ prefill: prefill({ source: "patterns", streamName: "other" }) });
    await wrapper.findComponent(ODialogStub).vm.$emit("click:primary");

    const confirmed = wrapper.emitted("confirm")![0][0] as AlertPrefill;
    expect(confirmed.streamName).toBe("other");
    expect(confirmed.thresholdShape).toBe("count");
  });
});
