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
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount } from "@vue/test-utils";
import { computed, ref } from "vue";
import type * as I18n from "@/types/i18n";
import AiScopeBar from "./AiScopeBar.vue";
import {
  AGENT_SCOPE_CONTEXT,
  rememberScope,
  type AgentScopeContext,
} from "@/enterprise/composables/useAgentScope";
import { ALL_AGENTS_VALUE } from "@/plugins/traces/llmAgentFilter";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";

const locked = ref(false);

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof I18n>();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

vi.mock("@/composables/useFeatureLock", () => ({
  useLicenseLock: () => ({
    locked: computed(() => locked.value),
    lockedReason: computed(() => "locked"),
  }),
}));

const openUpgrade = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useEnterpriseUpgradeDialog", () => ({
  useEnterpriseUpgradeDialog: () => ({ open: openUpgrade }),
}));

interface StubOption {
  label: string;
  value: string;
}

const OSelect = {
  name: "OSelect",
  props: {
    modelValue: { type: String, default: "" },
    label: { type: String, default: "" },
    options: { type: Array, default: () => [] },
    disabled: Boolean,
    dataTest: { type: String, default: "" },
  },
  emits: ["update:modelValue", "open"],
  methods: { close: () => undefined },
  template:
    '<div class="o-select" :data-test="dataTest" :data-label="label" :data-value="modelValue" :data-disabled="disabled"><span v-for="o in options" :key="o.value" class="opt" :data-opt="o.value">{{ o.label }}</span></div>',
};
const OSkeleton = { name: "OSkeleton", template: '<div class="o-skeleton" />' };
const OTooltip = { name: "OTooltip", props: ["content"], template: "<div><slot /></div>" };

const OToggleGroup = {
  name: "OToggleGroup",
  props: { modelValue: { type: String, default: "" }, dataTest: { type: String, default: "" } },
  emits: ["update:modelValue"],
  template:
    '<div class="o-toggle-group" :data-test="dataTest" :data-value="modelValue"><slot /></div>',
};
const OToggleGroupItem = {
  name: "OToggleGroupItem",
  props: ["value", "disabled", "iconRight", "tooltip"],
  template:
    '<button class="o-toggle-item" :data-value="value" :data-icon="iconRight"><slot /></button>',
};
const StreamAgentCountBadge = {
  name: "StreamAgentCountBadge",
  props: ["count", "dataTest"],
  template: '<span class="count-badge" :data-test="dataTest">{{ count }}</span>',
};

const stubs = {
  OSelect,
  OSkeleton,
  OTooltip,
  OToggleGroup,
  OToggleGroupItem,
  StreamAgentCountBadge,
};

const agent = (
  name: string,
  env: string | null,
  version: string | null,
  last_seen: number,
  source_stream = "llm",
): GenAiAgentListItem => ({
  name,
  env,
  version,
  last_seen,
  source_stream,
  source_stream_type: "traces",
});

const AGENTS = [
  agent("checkout", "prod", "2.1", 30),
  agent("checkout", "prod", "2.0", 20),
  agent("checkout", "staging", "2.2", 10),
  agent("search", "prod", "1.0", 5),
  agent("search", "prod", "1.0", 40, "llm_b"),
  agent("triage", "prod", "1.0", 50, "llm_b"),
];

function makeScope(overrides: Partial<AgentScopeContext> = {}): AgentScopeContext {
  return {
    agents: ref(AGENTS),
    selectedAgent: computed(() => null),
    selectAgentByScope: vi.fn(() => true),
    ...overrides,
  };
}

const baseProps = {
  dataTest: "sessions-list",
  modeToggle: false,
  filterMode: "stream" as const,
  activeStream: "llm",
  streamSelectOptions: [{ label: "llm", value: "llm" }],
  streamsLoaded: true,
  agentsLoaded: true,
  selectedEnv: "",
  selectedAgentName: "",
  selectedVersion: "",
};

function mountBar(
  props: Record<string, unknown> = {},
  scope: AgentScopeContext = makeScope(),
  slots: Record<string, string> = {},
) {
  return mount(AiScopeBar, {
    props: { ...baseProps, ...props },
    slots,
    global: { stubs, provide: { [AGENT_SCOPE_CONTEXT as symbol]: scope } },
  });
}

const select = (w: ReturnType<typeof mountBar>, label: string) =>
  w.findAllComponents(OSelect).find((s) => s.props("label") === label);

const optionValues = (w: ReturnType<typeof mountBar>, label: string) =>
  (select(w, label)?.props("options") as StubOption[]).map((o) => o.value);

describe("AiScopeBar", () => {
  beforeEach(() => {
    locked.value = false;
    localStorage.clear();
  });

  it("renders the stream and agent selects under the page's data-test prefix", () => {
    const w = mountBar({ dataTest: "agent-graph" });
    expect(w.find('[data-test="agent-graph-stream-selector"]').exists()).toBe(true);
    expect(w.find('[data-test="agent-graph-agent-selector"]').exists()).toBe(true);
    expect(w.find('[data-test="agent-graph-cascade-agent"]').exists()).toBe(true);
  });

  it("lists All agents first, then each agent name newest first", () => {
    const w = mountBar();
    expect(optionValues(w, "aiObservability.scope.agent")).toEqual([
      ALL_AGENTS_VALUE,
      "checkout",
      "search",
    ]);
    expect(select(w, "aiObservability.scope.agent")?.props("modelValue")).toBe(ALL_AGENTS_VALUE);
  });

  it("hides the stream select when the page cannot filter by stream", () => {
    const w = mountBar({ showStream: false });
    expect(w.find('[data-test="sessions-list-stream-selector"]').exists()).toBe(false);
  });

  it("gates the stream select behind a skeleton until streams load", () => {
    const w = mountBar({ showStreamSkeleton: true, streamsLoaded: false });
    const selector = w.find('[data-test="sessions-list-stream-selector"]');
    expect(selector.find(".o-skeleton").exists()).toBe(true);
    expect(selector.find(".o-select").exists()).toBe(false);
  });

  it("does not gate the stream select when showStreamSkeleton is off", () => {
    const w = mountBar({ showStreamSkeleton: false, streamsLoaded: false });
    const selector = w.find('[data-test="sessions-list-stream-selector"]');
    expect(selector.find(".o-skeleton").exists()).toBe(false);
    expect(selector.find(".o-select").exists()).toBe(true);
  });

  it("gates the agent select behind a skeleton until agents load", () => {
    const w = mountBar({ agentSkeleton: true, agentsLoaded: false });
    const selector = w.find('[data-test="sessions-list-agent-selector"]');
    expect(selector.find(".o-skeleton").exists()).toBe(true);
  });

  it("shows a fixed All agents select that opens the upgrade dialog when agent scoping is unavailable", async () => {
    openUpgrade.mockClear();
    const w = mountBar({
      showAgentToggle: false,
      filterMode: "agent",
      selectedAgentName: "checkout",
    });
    const agentSelect = select(w, "aiObservability.scope.agent");
    expect(agentSelect?.props("disabled")).toBe(false);
    expect(agentSelect?.props("options")).toHaveLength(1);
    agentSelect?.vm.$emit("open");
    await w.vm.$nextTick();
    expect(openUpgrade).toHaveBeenCalledTimes(1);
    expect(agentSelect?.props("modelValue")).toBe(ALL_AGENTS_VALUE);
    expect(w.find('[data-test="sessions-list-cascade-agent"]').exists()).toBe(false);
  });

  it("shows the locked agent select, not a skeleton, while agents never load on a locked page", () => {
    const w = mountBar({ showAgentToggle: false, agentSkeleton: true, agentsLoaded: false });
    const selector = w.find('[data-test="sessions-list-agent-selector"]');
    expect(selector.find(".o-skeleton").exists()).toBe(false);
    expect(w.find('[data-test="sessions-list-agent-locked"]').exists()).toBe(true);
  });

  it("locks the agent select when the license locks AI observability", () => {
    locked.value = true;
    const w = mountBar();
    expect(select(w, "aiObservability.scope.agent")?.props("disabled")).toBe(true);
  });

  it("picking an agent keeps the shown All envs on every version and switches to agent mode", async () => {
    const scope = makeScope();
    const w = mountBar({}, scope);
    select(w, "aiObservability.scope.agent")?.vm.$emit("update:modelValue", "checkout");
    await w.vm.$nextTick();
    expect(scope.selectAgentByScope).toHaveBeenCalledWith(ALL_AGENTS_VALUE, "checkout", "", "llm");
    expect(w.emitted("update:selectedAgentStream")?.at(-1)).toEqual(["llm"]);
    expect(w.emitted("agent-pick")).toHaveLength(1);
    expect(w.emitted("update:filterMode")?.at(-1)).toEqual(["agent"]);
    expect(w.emitted("filter-mode-change")?.at(-1)).toEqual(["agent"]);
  });

  it("picking All agents returns to stream mode on the shown stream", async () => {
    const w = mountBar({ filterMode: "agent", selectedAgentName: "checkout", selectedEnv: "prod" });
    select(w, "aiObservability.scope.agent")?.vm.$emit("update:modelValue", ALL_AGENTS_VALUE);
    await w.vm.$nextTick();
    expect(w.emitted("update:activeStream")?.at(-1)).toEqual(["llm"]);
    expect(w.emitted("update:filterMode")?.at(-1)).toEqual(["stream"]);
  });

  it("a stream pick in agent mode asks the whole-stream question again", async () => {
    const w = mountBar({ filterMode: "agent", selectedAgentName: "checkout", selectedEnv: "prod" });
    select(w, "aiObservability.scope.stream")?.vm.$emit("update:modelValue", "other");
    await w.vm.$nextTick();
    expect(w.emitted("update:activeStream")?.at(-1)).toEqual(["other"]);
    expect(w.emitted("update:filterMode")?.at(-1)).toEqual(["stream"]);
    expect(w.emitted("stream-change")).toBeUndefined();
  });

  it("a stream pick in stream mode emits stream-change", async () => {
    const w = mountBar();
    select(w, "aiObservability.scope.stream")?.vm.$emit("update:modelValue", "other");
    await w.vm.$nextTick();
    expect(w.emitted("stream-change")?.at(-1)).toEqual(["other"]);
    expect(w.emitted("update:filterMode")).toBeUndefined();
  });

  it("remembers the picked scope for the other AI pages", async () => {
    const w = mountBar();
    select(w, "aiObservability.scope.stream")?.vm.$emit("update:modelValue", "other");
    await w.vm.$nextTick();
    expect(JSON.parse(localStorage.getItem("aiObservability_scope") ?? "{}")).toMatchObject({
      stream: "other",
      agent: "",
    });
  });

  describe("a stream the page opened on without a pick (a link, the default)", () => {
    const saved = () => JSON.parse(localStorage.getItem("aiObservability_scope") ?? "{}");

    it("becomes the stream the next AI page opens on", () => {
      rememberScope({ stream: "old", agent: "", env: "", version: "" });
      mountBar({ activeStream: "linked" });
      expect(saved()).toMatchObject({ stream: "linked", agent: "" });
    });

    it("leaves the saved agent alone when it is already the saved stream", () => {
      rememberScope({ stream: "llm", agent: "checkout", env: "prod", version: "" });
      mountBar();
      expect(saved()).toMatchObject({ stream: "llm", agent: "checkout", env: "prod" });
    });

    it("saves nothing while the stream is still unknown", () => {
      mountBar({ activeStream: "" });
      expect(localStorage.getItem("aiObservability_scope")).toBeNull();
    });
  });

  describe("an env pick on a page whose env is its own filter (Quality)", () => {
    const saved = () => JSON.parse(localStorage.getItem("aiObservability_scope") ?? "{}");
    const mountQuality = () =>
      mountBar(
        { filterMode: "agent", selectedAgentName: "checkout" },
        makeScope({ scopeEnv: ref(ALL_AGENTS_VALUE), envIndependent: true }),
      );

    it("keeps the picked agent in the shared scope when it reports in that env", async () => {
      const w = mountQuality();
      select(w, "aiObservability.scope.env")?.vm.$emit("update:modelValue", "staging");
      await w.vm.$nextTick();
      expect(saved()).toMatchObject({ stream: "llm", agent: "checkout", env: "staging" });
      expect(w.emitted("update:filterMode")).toBeUndefined();
    });

    it("drops the agent from the shared scope when it has no spans in that env", async () => {
      const w = mountQuality();
      select(w, "aiObservability.scope.env")?.vm.$emit("update:modelValue", "dev");
      await w.vm.$nextTick();
      expect(saved()).toMatchObject({ agent: "", env: "dev" });
      expect(w.emitted("update:filterMode")?.at(-1)).toEqual(["stream"]);
    });
  });

  it("shows Env only in agent mode on a page without its own env filter", () => {
    const stream = mountBar();
    expect(select(stream, "aiObservability.scope.env")).toBeUndefined();
    const agentMode = mountBar({
      filterMode: "agent",
      selectedAgentName: "checkout",
      selectedEnv: "prod",
    });
    expect(optionValues(agentMode, "aiObservability.scope.env")).toEqual(["prod", "staging"]);
  });

  it("shows Env in stream mode when the page filters by env", () => {
    const w = mountBar({}, makeScope({ scopeEnv: ref(ALL_AGENTS_VALUE) }));
    expect(optionValues(w, "aiObservability.scope.env")).toEqual([
      ALL_AGENTS_VALUE,
      "prod",
      "staging",
    ]);
  });

  it("keeps Env and Version for an agent with a single env and version", () => {
    const scope = makeScope({ agents: ref([agent("solo", "prod", "1", 1)]) });
    const w = mountBar(
      { filterMode: "agent", selectedAgentName: "solo", selectedEnv: "prod" },
      scope,
    );
    expect(optionValues(w, "aiObservability.scope.env")).toEqual(["prod"]);
    expect(optionValues(w, "aiObservability.scope.version")).toEqual([ALL_AGENTS_VALUE, "1"]);
  });

  it("shows Version in agent mode unless the page opts out", () => {
    const props = { filterMode: "agent", selectedAgentName: "checkout", selectedEnv: "prod" };
    expect(optionValues(mountBar(props), "aiObservability.scope.version")).toEqual([
      ALL_AGENTS_VALUE,
      "2.1",
      "2.0",
    ]);
    expect(
      select(mountBar({ ...props, showVersion: false }), "aiObservability.scope.version"),
    ).toBe(undefined);
    expect(select(mountBar(), "aiObservability.scope.version")).toBeUndefined();
  });

  it("an env pick on the picked agent moves to that env on every version", async () => {
    const scope = makeScope();
    const w = mountBar(
      { filterMode: "agent", selectedAgentName: "checkout", selectedEnv: "prod" },
      scope,
    );
    select(w, "aiObservability.scope.env")?.vm.$emit("update:modelValue", "staging");
    await w.vm.$nextTick();
    expect(scope.selectAgentByScope).toHaveBeenCalledWith("staging", "checkout", "", "llm");
    expect(w.emitted("agent-pick")).toHaveLength(1);
  });

  it("a version pick is forwarded as an explicit agent pick", async () => {
    const w = mountBar({ filterMode: "agent", selectedAgentName: "checkout", selectedEnv: "prod" });
    select(w, "aiObservability.scope.version")?.vm.$emit("update:modelValue", "2.0");
    await w.vm.$nextTick();
    expect(w.emitted("update:selectedVersion")?.at(-1)).toEqual(["2.0"]);
    expect(w.emitted("agent-pick")).toHaveLength(1);
  });

  it("shows the agent's own stream in agent mode", () => {
    const w = mountBar({
      filterMode: "agent",
      selectedAgentName: "checkout",
      selectedAgentStream: "llm_b",
      activeStream: "llm",
    });
    expect(select(w, "aiObservability.scope.stream")?.props("modelValue")).toBe("llm_b");
  });

  it("renders the badges slot only in agent mode", () => {
    const slots = { badges: '<span class="scope-badges" />' };
    expect(mountBar({}, makeScope(), slots).find(".scope-badges").exists()).toBe(false);
    const agentMode = mountBar(
      { filterMode: "agent", selectedAgentName: "checkout" },
      makeScope(),
      slots,
    );
    expect(agentMode.find(".scope-badges").exists()).toBe(true);
  });

  it("renders #trailing content at the end of the row in every mode", () => {
    const slots = { trailing: '<div class="page-search">search</div>' };
    for (const filterMode of ["stream", "agent"]) {
      const w = mountBar({ filterMode }, makeScope(), slots);
      const row = w.element;
      expect(row.lastElementChild?.classList.contains("page-search")).toBe(true);
    }
  });

  it("draws its divider unless the page layout draws one", () => {
    expect(mountBar().classes()).toContain("border-b");
    expect(mountBar({ bordered: false }).classes()).not.toContain("border-b");
  });

  describe("with the Agent | Stream toggle", () => {
    const toggleBar = (props: Record<string, unknown> = {}, scope = makeScope()) =>
      mountBar({ modeToggle: true, ...props }, scope);
    const saved = () => JSON.parse(localStorage.getItem("aiObservability_scope") ?? "{}");

    it("shows the toggle, the stream select and the stream's agent count in stream mode", () => {
      const w = toggleBar();
      const toggle = w.findComponent(OToggleGroup);
      expect(toggle.props("dataTest")).toBe("sessions-list-filter-mode");
      expect(toggle.props("modelValue")).toBe("stream");
      expect(w.findAll(".o-toggle-item").map((b) => b.attributes("data-value"))).toEqual([
        "agent",
        "stream",
      ]);
      expect(w.find('[data-test="sessions-list-stream-selector"]').exists()).toBe(true);
      expect(w.find('[data-test="sessions-list-stream-count"]').text()).toBe("2");
      expect(w.find('[data-test="sessions-list-cascade-agent"]').exists()).toBe(false);
    });

    it("takes the badge's data-test from the page", () => {
      const w = toggleBar({ countDataTest: "sessions-stream-count" });
      expect(w.find('[data-test="sessions-stream-count"]').exists()).toBe(true);
    });

    it("lists every agent on any stream in agent mode, newest first, without All agents", () => {
      const w = toggleBar({ filterMode: "agent", selectedAgentName: "checkout" });
      expect(optionValues(w, "aiObservability.scope.agent")).toEqual([
        "triage",
        "search",
        "checkout",
      ]);
      expect(w.find('[data-test="sessions-list-stream-selector"]').exists()).toBe(false);
      expect(w.find('[data-test="sessions-list-stream-count"]').exists()).toBe(false);
    });

    it("runs Env → Agent → Version → Stream in agent mode, the env narrowing the agents", () => {
      const w = toggleBar({
        filterMode: "agent",
        selectedAgentName: "search",
        selectedEnv: "prod",
      });
      const order = w
        .findAll('[data-test^="sessions-list-cascade-"]')
        .map((e) => e.attributes("data-test"));
      expect(order).toEqual([
        "sessions-list-cascade-env",
        "sessions-list-cascade-agent",
        "sessions-list-cascade-version",
        "sessions-list-cascade-stream",
      ]);
      expect(optionValues(w, "aiObservability.scope.env")).toEqual([
        ALL_AGENTS_VALUE,
        "prod",
        "staging",
      ]);
      const staging = toggleBar({
        filterMode: "agent",
        selectedAgentName: "checkout",
        selectedEnv: "staging",
      });
      expect(optionValues(staging, "aiObservability.scope.agent")).toEqual(["checkout"]);
    });

    it("offers the agent's streams only when it writes to more than one", () => {
      expect(
        toggleBar({ filterMode: "agent", selectedAgentName: "checkout" })
          .find('[data-test="sessions-list-cascade-stream"]')
          .exists(),
      ).toBe(false);
      const w = toggleBar({ filterMode: "agent", selectedAgentName: "search" });
      expect(optionValues(w, "aiObservability.scope.stream")).toEqual(["llm_b", "llm"]);
    });

    it("a pick of the agent's other stream re-picks the agent there", async () => {
      const scope = makeScope();
      const w = toggleBar(
        { filterMode: "agent", selectedAgentName: "search", selectedEnv: "prod" },
        scope,
      );
      select(w, "aiObservability.scope.stream")?.vm.$emit("update:modelValue", "llm_b");
      await w.vm.$nextTick();
      expect(scope.selectAgentByScope).toHaveBeenCalledWith("prod", "search", "", "llm_b");
      expect(w.emitted("update:selectedAgentStream")?.at(-1)).toEqual(["llm_b"]);
      expect(w.emitted("agent-pick")).toHaveLength(1);
    });

    it("a toggle to Stream switches mode, remembers the choice and drops the carried agent", async () => {
      rememberScope({ stream: "llm", agent: "checkout", env: "prod", version: "2.1" });
      const w = toggleBar({ filterMode: "agent", selectedAgentName: "checkout" });
      w.findComponent(OToggleGroup).vm.$emit("update:modelValue", "stream");
      await w.vm.$nextTick();
      expect(w.emitted("update:filterMode")?.at(-1)).toEqual(["stream"]);
      expect(w.emitted("filter-mode-change")?.at(-1)).toEqual(["stream"]);
      expect(localStorage.getItem("aiObservability_scopeModeChoice")).toBe("stream");
      expect(saved()).toMatchObject({ stream: "llm", agent: "" });
    });

    it("keeps the mode when the active item is clicked again", async () => {
      const w = toggleBar();
      w.findComponent(OToggleGroup).vm.$emit("update:modelValue", undefined);
      await w.vm.$nextTick();
      expect(w.emitted("update:filterMode")).toBeUndefined();
    });

    it("opens the upgrade dialog instead of Agent mode when agent scoping is unavailable", async () => {
      openUpgrade.mockClear();
      const w = toggleBar({ showAgentToggle: false, agentToggleLockedMessage: "locked" });
      expect(w.find('.o-toggle-item[data-value="agent"]').attributes("data-icon")).toBe("lock");
      w.findComponent(OToggleGroup).vm.$emit("update:modelValue", "agent");
      await w.vm.$nextTick();
      expect(openUpgrade).toHaveBeenCalledTimes(1);
      expect(w.emitted("update:filterMode")).toBeUndefined();
      expect(w.find('[data-test="sessions-list-stream-count"]').exists()).toBe(false);
    });

    it("omits the toggle when agent scoping is unavailable and nothing is offered", () => {
      const w = toggleBar({ showAgentToggle: false, filterMode: "agent" });
      expect(w.findComponent(OToggleGroup).exists()).toBe(false);
      expect(w.find('[data-test="sessions-list-stream-selector"]').exists()).toBe(true);
    });
  });
});
