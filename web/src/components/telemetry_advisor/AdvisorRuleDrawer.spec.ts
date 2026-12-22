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

import { ref, shallowRef } from "vue";
import { shallowMount } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OButton from "@/lib/core/Button/OButton.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import i18n from "@/locales";
import type { PreviewBody, RulePreview, RuleTarget } from "@/services/telemetry_advisor";
import AdvisorConditionEditor from "./AdvisorConditionEditor.vue";
import AdvisorRuleDrawer from "./AdvisorRuleDrawer.vue";
import AdvisorRuleRows from "./AdvisorRuleRows.vue";
import { dropRequest, openDrop, toCondition, type EditableTerm } from "./advisorRule";

const { previewRule, applyRule, trackRule, push, search } = vi.hoisted(() => ({
  previewRule: vi.fn(),
  applyRule: vi.fn(),
  trackRule: vi.fn(),
  push: vi.fn(),
  search: { current: null as unknown as Record<string, unknown> },
}));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/composables/telemetryAdvisor/useAdvisorLiveSearch", () => ({
  useAdvisorSearch: () => search.current,
}));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push }),
}));
vi.mock("@/services/telemetry_advisor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/telemetry_advisor")>();
  const fields = vi.fn().mockResolvedValue({ data: { fields: { items: [] } } });
  return {
    ...actual,
    default: { ...actual.default, previewRule, applyRule, trackRule, fields },
  };
});

const term = (value: string): EditableTerm => ({ column: "message", operator: "re_match", value });
const target = (value: string): RuleTarget => ({
  kind: "rows",
  stream_type: "logs",
  stream_name: "app",
  condition: toCondition([term(value)]),
});
const valueOf = (rule: RuleTarget) => rule.condition?.conditions[0].value;
const previewOf = (rule: RuleTarget, change: Partial<RulePreview> = {}) =>
  ({
    rule_id: `id-${valueOf(rule)}`,
    target: rule,
    condition_text: "",
    existing: null,
    count: { sql: `count ${valueOf(rule)}`, start_time: 1, end_time: 2 },
    stored: { bytes_per_day: 100, rows_per_day: 10 },
    dependencies: {},
    collector: { snippets: [], not_translatable: "no sender equivalent", keys: {}, notes: [] },
    pipeline: {
      kept_condition: null,
      kept_text: null,
      vrl: null,
      not_offered: null,
      auto: { action: "create", pipeline_id: null, pipeline_name: "p", function_name: null },
      auto_blocked: null,
    },
    ...change,
  }) as unknown as RulePreview;
const refusal = (message: string) =>
  Object.assign(new Error(message), { response: { data: { message } } });
const BAD_REGEX =
  "Condition on 'message': invalid regex: regex parse error:\n    ([\n     ^\nerror: unclosed character class";

const id = (name: string) => `[data-test="telemetry-advisor-rule-${name}"]`;

describe("AdvisorRuleDrawer", () => {
  let wrapper: ReturnType<typeof mountDrawer>;
  let queryClient: QueryClient;
  const run = vi.fn();

  const mountDrawer = () =>
    shallowMount(AdvisorRuleDrawer, {
      global: {
        plugins: [i18n, [VueQueryPlugin, { queryClient }]],
        stubs: {
          ODrawer: { template: '<div><slot /><slot name="footer" /></div>' },
          OBanner: { template: '<div><slot /><slot name="actions" /></div>' },
          OText: { template: "<p><slot /></p>" },
          OTruncatedText: { template: "<p><slot /></p>" },
          AdvisorSectionTitle: { template: '<h3><slot /><slot name="info" /></h3>' },
          AdvisorConditionEditor: {
            props: ["modelValue", "fields", "errors"],
            template: '<div><slot name="actions" /></div>',
          },
          OButton: {
            props: ["disabled", "loading"],
            template: '<button :disabled="disabled"><slot /></button>',
          },
        },
      },
    });
  const settle = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(1);
  };
  const editor = () => wrapper.getComponent(AdvisorConditionEditor);
  const edit = async (...terms: EditableTerm[]) => {
    editor().vm.$emit("update:modelValue", terms);
    await settle();
  };
  const commit = () => wrapper.get(id("track"));
  const commitDisabled = () =>
    wrapper
      .findAllComponents(OButton)
      .find((button) => button.attributes("data-test") === "telemetry-advisor-rule-track")!
      .props("disabled");
  const open = async (value: string) => {
    openDrop(target(value));
    await settle();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    const state = ref("idle");
    const hits = shallowRef<Record<string, unknown>[]>([]);
    run.mockImplementation(() => {
      hits.value = [{ day: 0, total: 10, matched: 5 }];
      state.value = "done";
    });
    search.current = { state, hits, partial: ref(false), error: ref(""), run, cancel: vi.fn() };
    previewRule.mockImplementation(async (_org: string, body: PreviewBody) => {
      if (valueOf(body.target) === "([") throw refusal(BAD_REGEX);
      return { data: previewOf(body.target) };
    });
    applyRule.mockResolvedValue({ data: {} });
    trackRule.mockResolvedValue({ data: {} });
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    wrapper = mountDrawer();
  });

  afterEach(() => {
    wrapper.unmount();
    queryClient.clear();
    dropRequest.open = false;
    dropRequest.target = null;
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("lists the dropped and kept rows for a rows rule only", async () => {
    await open("a");
    expect(wrapper.findComponent(AdvisorRuleRows).props("conditionColumns")).toEqual(["message"]);

    openDrop({ ...target("b"), kind: "field", field: "message", condition: null });
    await settle();
    expect(wrapper.findComponent(AdvisorRuleRows).exists()).toBe(false);

    openDrop({ ...target("c"), kind: "stream", condition: null });
    await settle();
    expect(wrapper.findComponent(AdvisorRuleRows).exists()).toBe(false);
  });

  it("puts a bad regex under its own value and keeps the figures and the button", async () => {
    await open("a");
    const label = commit().text();
    expect(commitDisabled()).toBe(false);

    await edit(term("(["));
    await wrapper.get(id("rerun")).trigger("click");
    await settle(0);

    expect(previewRule).toHaveBeenCalledTimes(2);
    expect(editor().props("errors")?.[0]).toBeTruthy();
    expect(wrapper.find(id("error")).exists()).toBe(false);
    expect(wrapper.find(id("count")).exists()).toBe(true);
    expect(commit().text()).toBe(label);
    expect(commitDisabled()).toBe(true);
  });

  it("shows any other preview failure as a banner that can retry", async () => {
    previewRule.mockRejectedValueOnce(refusal("no such stream"));
    await open("a");
    expect(wrapper.get(id("error")).text()).toContain("no such stream");
    expect(commit().text()).toBe("Drop");
    expect(editor().props("errors")).toEqual([undefined]);

    await wrapper.get(id("retry")).trigger("click");
    await settle();
    expect(wrapper.find(id("error")).exists()).toBe(false);
    expect(commitDisabled()).toBe(false);
  });

  it("asks for a value only after the box is left or the user tries to continue", async () => {
    await open("a");
    await edit(term(""));
    await settle(800);
    expect(editor().props("errors")).toEqual([undefined]);
    expect(wrapper.find(id("blocked")).exists()).toBe(true);
    expect(previewRule).toHaveBeenCalledTimes(1);

    await edit({ ...term(""), visited: true });
    expect(editor().props("errors")?.[0]).toBeTruthy();

    await edit({ ...term(""), visited: false });
    expect(editor().props("errors")).toEqual([undefined]);
  });

  it("never commits old figures, and commits the edited condition once it is counted", async () => {
    await open("a");
    await edit(term("b"));
    expect(commitDisabled()).toBe(true);
    await commit().trigger("click");
    expect(applyRule).not.toHaveBeenCalled();

    let answer!: (value: { data: RulePreview }) => void;
    previewRule.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await wrapper.get(id("rerun")).trigger("click");
    await settle(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(commitDisabled()).toBe(true);

    answer({ data: previewOf(target("b")) });
    await settle();
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ sql: "count b" }));
    await commit().trigger("click");
    await settle();
    expect(applyRule).toHaveBeenCalledExactlyOnceWith(
      "acme",
      expect.objectContaining({ id: "id-b", path: "pipeline", target: target("b") }),
    );
    expect(trackRule).not.toHaveBeenCalled();
  });

  it("names the button after what it does on the chosen path", async () => {
    await open("a");
    expect(commit().text()).toBe("Drop");

    const manual = previewOf(target("b"));
    manual.pipeline.auto = null;
    previewRule.mockResolvedValue({ data: manual });
    await open("b");
    expect(commit().text()).toBe("I've applied it");
    await commit().trigger("click");
    await settle();
    expect(applyRule).not.toHaveBeenCalled();
    expect(trackRule).toHaveBeenCalledOnce();
  });

  it("starts over when the same target is opened again", async () => {
    const same = target("a");
    openDrop(same);
    await settle();
    await edit(term("b"));
    await wrapper.get(id("rerun")).trigger("click");
    await settle(0);
    dropRequest.open = false;
    await settle();
    openDrop(same);
    await settle();
    expect(editor().props("modelValue")).toEqual([term("a")]);
  });

  describe("path refusal, footer and pipeline panel", () => {
    const toSender = async () => {
      wrapper
        .getComponent('[data-test="telemetry-advisor-rule-path"]')
        .vm.$emit("update:modelValue", "collector_manual");
      await settle();
    };
    const footerText = () =>
      [id("blocked"), id("permanent")].filter((q) => wrapper.find(q).exists());

    it("puts the refusal in the body with a button, and keeps the footer on one line", async () => {
      await open("a");
      await toSender();
      expect(wrapper.get(id("path-refusal")).text()).toContain(
        "The sender cannot apply this condition. Drop these rows in a pipeline instead.",
      );
      expect(wrapper.find(id("path-refusal")).find(id("use-pipeline")).exists()).toBe(true);
      expect(footerText()).toEqual([id("permanent")]);
      expect(wrapper.get(id("permanent")).text()).toContain("Applies to new data only");
      expect(commitDisabled()).toBe(true);

      await wrapper.get(id("use-pipeline")).trigger("click");
      await settle();
      expect(wrapper.find(id("path-refusal")).exists()).toBe(false);
      expect(wrapper.find(id("pipeline-auto")).exists()).toBe(true);
    });

    it("shows exactly one footer text in every state", async () => {
      await open("a");
      expect(footerText()).toEqual([id("permanent")]);
      await edit(term(""));
      expect(footerText()).toEqual([id("blocked")]);
      expect(wrapper.get(id("blocked")).attributes("role")).toBe("status");
    });

    it("shows only the banner when the Advisor writes the pipeline itself", async () => {
      previewRule.mockResolvedValue({
        data: previewOf(target("a"), {
          pipeline: {
            kept_condition: { conditions: [{ column: "m", operator: "=", value: "x" }] },
            vrl: "del(.m)",
            not_offered: null,
            auto: { action: "create", pipeline_id: null, pipeline_name: "p", function_name: null },
            auto_blocked: null,
          },
        } as unknown as Partial<RulePreview>),
      });
      await open("a");
      expect(wrapper.get(id("pipeline-auto")).text()).toBe(
        "The Advisor creates the pipeline p to drop these rows. It takes the stream's only pipeline slot. Ingest is still metered.",
      );
      expect(wrapper.find(id("kept")).exists()).toBe(false);
      expect(wrapper.findComponent(OCodeBlock).exists()).toBe(false);
    });

    it("still shows the condition table and code when the pipeline is by hand", async () => {
      previewRule.mockResolvedValue({
        data: previewOf(target("a"), {
          pipeline: {
            kept_condition: { conditions: [{ column: "m", operator: "=", value: "x" }] },
            vrl: "del(.m)",
            not_offered: null,
            auto: null,
            auto_blocked: null,
          },
        } as unknown as Partial<RulePreview>),
      });
      await open("a");
      expect(wrapper.find(id("pipeline-auto")).exists()).toBe(false);
      expect(wrapper.find(id("kept")).exists()).toBe(true);
      expect(wrapper.findComponent(OCodeBlock).props("code")).toBe("del(.m)");
    });

    it("keeps the volume note in an info icon next to the title", async () => {
      await open("a");
      expect(wrapper.find(id("period-info")).exists()).toBe(true);
      expect(wrapper.find(id("figures")).text()).not.toContain("Counted now over the last");
    });
  });

  it("opens the tracked rule instead of offering a commit", async () => {
    previewRule.mockImplementation(async (_org: string, body: PreviewBody) => ({
      data: previewOf(body.target, {
        existing: { registered_by: "u", registered_at: 1 } as RulePreview["existing"],
      }),
    }));
    await open("a");
    expect(wrapper.find(id("track")).exists()).toBe(false);
    await wrapper.get(id("open")).trigger("click");
    expect(dropRequest.open).toBe(false);
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ tab: "applied" }) }),
    );
  });

  describe("a dropped metric", () => {
    const metric: RuleTarget = {
      kind: "stream",
      stream_type: "metrics",
      stream_name: "queue_depth",
    };
    const snippet = (sender: "otel_collector" | "prometheus") => ({
      sender,
      yaml: `yaml ${sender}`,
    });
    const openMetric = async (senders: ("otel_collector" | "prometheus")[]) => {
      const preview = previewOf(metric, {
        rule_id: "r1",
        stored: { bytes_per_day: 2048, rows_per_day: 864 } as RulePreview["stored"],
        collector: {
          snippets: senders.map(snippet),
          not_translatable: null,
          keys: { queue_depth: "queue.depth" },
          notes: ["a backend note"],
        },
      });
      previewRule.mockResolvedValue({ data: preview });
      openDrop(metric);
      await settle();
    };
    const toggle = () => wrapper.find(id("sender"));
    const block = (sender: string) => `[datatest="telemetry-advisor-rule-snippet-${sender}"]`;

    it("opens on one line instead of the reason and the figures", async () => {
      await openMetric(["otel_collector"]);
      expect(wrapper.get(id("stored")).text()).toBe(
        "New data for this metric will no longer be stored. This saves 2 KB (864 samples) a day.",
      );
      expect(wrapper.find(id("figures")).exists()).toBe(false);
    });

    it("shows one block and its note for the chosen sender", async () => {
      await openMetric(["otel_collector", "prometheus"]);
      expect(wrapper.find(block("otel_collector")).exists()).toBe(true);
      expect(wrapper.find(block("prometheus")).exists()).toBe(false);
      expect(wrapper.get(id("sender-note")).text()).toBe(
        "Then add filter/o2_advisor_r1 to each metrics pipeline that exports to OpenObserve.",
      );

      wrapper
        .getComponent('[data-test="telemetry-advisor-rule-sender"]')
        .vm.$emit("update:modelValue", "prometheus");
      await settle();
      expect(wrapper.find(block("otel_collector")).exists()).toBe(false);
      expect(wrapper.find(block("prometheus")).exists()).toBe(true);
      expect(wrapper.get(id("sender-note")).text()).toBe(
        "Add the relabel rule to the remote_write that sends here.",
      );
      expect(wrapper.text()).not.toContain("a backend note");
    });

    it("has no toggle when the sender has one snippet", async () => {
      await openMetric(["prometheus"]);
      expect(toggle().exists()).toBe(false);
      expect(wrapper.find(block("prometheus")).exists()).toBe(true);
    });
  });
});
