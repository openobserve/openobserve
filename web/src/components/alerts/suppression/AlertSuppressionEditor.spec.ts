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

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { queryClient } from "@/composables/query/queryClient";
import type { SuppressionFormValue } from "@/ts/interfaces/alert";

const { evaluateMock } = vi.hoisted(() => ({ evaluateMock: vi.fn() }));

vi.mock("@/services/alert_suppression.queries", async () => {
  const kit = await import("./suppressionTestKit");
  return {
    suppressionFunctionsQuery: (org: string) => ({
      queryKey: ["test", org, "suppression-functions"],
      queryFn: async () => kit.CATALOG,
    }),
    suppressionEvaluateMutation: () => ({ mutationFn: evaluateMock }),
  };
});
vi.mock("@/services/alerts.queries", async () => {
  const kit = await import("./suppressionTestKit");
  return {
    firingAlertsQuery: (org: string) => ({
      queryKey: ["test", org, "alerts"],
      queryFn: async () => ({ list: kit.ALERTS }),
    }),
  };
});
vi.mock("@/services/common.queries", async () => {
  const kit = await import("./suppressionTestKit");
  return {
    foldersQuery: (org: string) => ({
      queryKey: ["test", org, "folders"],
      queryFn: async () => kit.FOLDERS,
    }),
  };
});
vi.mock("@/components/QueryEditor.vue", () => ({
  default: {
    props: ["query"],
    emits: ["update:query"],
    template:
      '<textarea data-test="stub-sql" :value="query" @input="$emit(\'update:query\', $event.target.value)" />',
  },
}));
vi.mock("@/components/alerts/QueryEditorDialog.vue", () => ({
  default: { props: ["modelValue", "sqlQuery"], template: '<div data-test="stub-dialog" />' },
}));

import AlertSuppressionEditor from "./AlertSuppressionEditor.vue";
import SuppressionConditionRow from "./SuppressionConditionRow.vue";
import SuppressionAlertPicker from "./SuppressionAlertPicker.vue";
import { TEST_RECORD } from "./suppressionTestKit";

const sel = (name: string) => `[data-test="alert-suppression-${name}"]`;
const SQL = "SELECT 1 FROM \"deployments\" WHERE service = 'checkout'";

let wrapper: VueWrapper<any> | undefined;

const mountEditor = async (
  modelValue: SuppressionFormValue | null,
  props: Record<string, unknown> = {},
) => {
  wrapper = mount(AlertSuppressionEditor, {
    props: { modelValue, alertId: "self", streamType: "logs", periodMinutes: 15, ...props },
    global: { plugins: [i18n, store], provide: { store } },
  });
  await flushPromises();
  return wrapper;
};

/** Follows v-model the way a parent does, so a second action sees the first one's value. */
const lastValue = (w: VueWrapper<any>) => {
  const events = w.emitted("update:modelValue") ?? [];
  return events[events.length - 1]?.[0] as SuppressionFormValue | null;
};

const rule = (over: Partial<SuppressionFormValue> = {}): SuppressionFormValue => ({
  match: "any",
  items: [{ fn: "alert_firing", args: { alert_id: "a1" }, negate: false }],
  query: null,
  combine: "or",
  ...over,
});

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  vi.clearAllMocks();
});

describe("AlertSuppressionEditor", () => {
  it("an empty rule offers Add condition and Check a query", async () => {
    const w = await mountEditor(null);
    expect(w.find(sel("add-first-condition")).text()).toBe("Add condition");
    expect(w.find(sel("add-first-query")).text()).toBe("Check a query");
    expect(w.find(sel("summary")).exists()).toBe(false);
  });

  it("Add condition adds the catalog's first function with blank arguments", async () => {
    const w = await mountEditor(null);
    await w.find(sel("add-first-condition")).trigger("click");
    expect(lastValue(w)).toEqual(
      rule({ items: [{ fn: "alert_firing", args: { alert_id: "" }, negate: false }] }),
    );
  });

  it("Check a query opens a blank query box", async () => {
    const w = await mountEditor(null);
    await w.find(sel("add-first-query")).trigger("click");
    expect(lastValue(w)).toEqual(rule({ items: [], query: { sql: "" } }));
  });

  it("renders argument inputs from the catalog's arg types", async () => {
    const w = await mountEditor(
      rule({
        items: [
          { fn: "alert_firing", args: { alert_id: "a1" }, negate: false },
          { fn: "any_alert_firing_in_folder", args: { folder_id: "platform" }, negate: false },
          { fn: "label_equals", args: { label: "x", limit: 2, strict: true }, negate: false },
        ],
      }),
    );
    const rows = w.findAllComponents(SuppressionConditionRow);
    expect(rows).toHaveLength(3);
    expect(rows[0].findComponent(SuppressionAlertPicker).exists()).toBe(true);
    expect(rows[1].find('[data-test="alert-suppression-condition-1-folder_id"]').exists()).toBe(
      true,
    );
    expect(rows[1].findComponent(SuppressionAlertPicker).exists()).toBe(false);
    expect(rows[2].find('[data-test="alert-suppression-condition-2-label"]').exists()).toBe(true);
    expect(rows[2].find('[data-test="alert-suppression-condition-2-limit"]').exists()).toBe(true);
    expect(rows[2].find('[data-test="alert-suppression-condition-2-strict"]').exists()).toBe(true);
  });

  it("shows the summary sentence for the rule", async () => {
    const w = await mountEditor(rule({ query: { sql: SQL } }));
    expect(w.find(sel("summary")).text()).toContain(
      "Suppresses when upstream_down is firing, or when the query on deployments returns rows.",
    );
  });

  it("Not inverts a condition and remove drops it", async () => {
    const w = await mountEditor(rule());
    await w.find(sel("condition-0-not")).trigger("click");
    expect(lastValue(w)?.items[0].negate).toBe(true);
    await w.find(sel("condition-0-remove")).trigger("click");
    expect(lastValue(w)).toBeNull();
  });

  it("the combine line says when the query is skipped", async () => {
    const w = await mountEditor(rule({ query: { sql: SQL } }));
    expect(w.find(sel("combine-help")).text()).toContain(
      "If a condition above is already true, the query is not run.",
    );
    await w.setProps({ modelValue: rule({ query: { sql: SQL }, combine: "and" }) });
    expect(w.find(sel("combine-help")).text()).toContain("If no condition above is true");
  });

  it("no combine control without conditions", async () => {
    const w = await mountEditor(rule({ items: [], query: { sql: SQL } }));
    expect(w.find(sel("combine")).exists()).toBe(false);
    expect(w.find(sel("query")).exists()).toBe(true);
  });

  it("Add condition stops at ten", async () => {
    const items = Array.from({ length: 10 }, () => ({
      fn: "alert_firing",
      args: { alert_id: "a1" },
      negate: false,
    }));
    const w = await mountEditor(rule({ items }));
    expect(w.find(sel("add-condition")).attributes("aria-disabled")).toBe("true");
  });

  it("Test sends the stored shape and shows each part's result", async () => {
    evaluateMock.mockResolvedValue(TEST_RECORD);
    const w = await mountEditor(rule({ query: { sql: SQL } }));
    await w.find(sel("test")).trigger("click");
    await flushPromises();
    // "self" is not a KSUID, so it is left out, as for an alert not saved yet.
    expect(evaluateMock.mock.calls[0][0]).toEqual({
      stream_type: "logs",
      period_minutes: 15,
      suppression: {
        conditions: {
          match: "any",
          items: [{ fn: "alert_firing", args: { alert_id: "a1" }, negate: false }],
        },
        query: { sql: SQL },
        combine: "or",
      },
    });
    const result = w.find(sel("test-result"));
    expect(result.text()).toContain("upstream_down is firing");
    expect(result.text()).toContain("Query returned 2+ rows");
    expect(result.text()).toContain(
      "Suppresses: no condition is true, but the query returned rows.",
    );
  });

  it("Test sends a saved alert's KSUID", async () => {
    evaluateMock.mockResolvedValue(TEST_RECORD);
    const w = await mountEditor(rule(), { alertId: "2rXk9fQaZ1bCdEfGhIjKlMnOpQr" });
    await w.find(sel("test")).trigger("click");
    await flushPromises();
    expect(evaluateMock.mock.calls[0][0].alert_id).toBe("2rXk9fQaZ1bCdEfGhIjKlMnOpQr");
  });

  it("a Test the server refuses puts the reason on the part it names", async () => {
    evaluateMock.mockRejectedValue({
      response: {
        status: 400,
        data: {
          code: 400,
          message:
            "Invalid suppression rule: InvalidQuery: sql parser error: Expected an expression",
        },
      },
    });
    const w = await mountEditor(rule({ query: { sql: SQL } }));
    await w.find(sel("test")).trigger("click");
    await flushPromises();
    expect(w.find(sel("query-error")).text()).toBe(
      "Query does not parse: sql parser error: Expected an expression",
    );
    expect(w.find(sel("test-error")).exists()).toBe(false);
  });

  it("a Test whose query failed shows it under the query box too", async () => {
    evaluateMock.mockResolvedValue({
      ...TEST_RECORD,
      verdict: false,
      query: {
        ran: true,
        rows: null,
        error: { code: "InvalidQuery", message: 'Stream "deploys" not found in schema' },
      },
    });
    const w = await mountEditor(rule({ query: { sql: SQL } }));
    await w.find(sel("test")).trigger("click");
    await flushPromises();
    expect(w.find(sel("query-error")).text()).toBe(
      "Stream deploys not found in this organization.",
    );
  });

  it("names in the summary are bold", async () => {
    const w = await mountEditor(rule({ query: { sql: SQL } }));
    expect(w.findAll(`${sel("summary")} strong`).map((s) => s.text())).toEqual([
      "upstream_down",
      "deployments",
    ]);
  });

  it("an unfinished condition is not described as a rule", async () => {
    const w = await mountEditor(
      rule({ items: [{ fn: "alert_firing", args: { alert_id: "" }, negate: false }] }),
    );
    expect(w.find(sel("summary")).text()).toContain("Finish the conditions");
  });

  it("prints schema errors on the row and under the query", async () => {
    const w = await mountEditor(rule({ query: { sql: "" } }), {
      errors: {
        "suppression.items[0].args.alert_id": "Fill this in, or remove the condition.",
        "suppression.query.sql": "Write a query, or remove the query box.",
      },
    });
    expect(w.find(sel("condition-0-error")).text()).toContain("Fill this in");
    expect(w.find(sel("query-error")).text()).toContain("Write a query");
  });

  it("a deleted or real-time referenced alert is called out on its row", async () => {
    const w = await mountEditor(
      rule({
        items: [
          { fn: "alert_firing", args: { alert_id: "gone" }, negate: false },
          { fn: "alert_firing", args: { alert_id: "rt" }, negate: false },
        ],
      }),
    );
    expect(w.find(sel("condition-0-error")).text()).toContain("This alert no longer exists");
    expect(w.find(sel("condition-1-error")).text()).toContain(
      "checkout_ws_errors is a real-time alert",
    );
    const counts = w.emitted("update:referenceProblems") ?? [];
    expect(counts[counts.length - 1]).toEqual([2]);
  });

  it("disabled shows the two buttons unavailable and reads nothing", async () => {
    const w = await mountEditor(null, { disabled: true });
    expect(w.find(sel("add-first-condition")).attributes("disabled")).toBeDefined();
    expect(w.find(sel("add-first-query")).attributes("disabled")).toBeDefined();
  });
});
