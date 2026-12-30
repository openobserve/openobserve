// @vitest-environment jsdom
// Tests for useAgentScope — the single composable owning agent loading,
// selection, options, and resolution across all 4 AI pages. This task
// reproduces TODAY'S single grouped-dropdown behavior EXACTLY for BOTH page
// shapes (no Env→Agent→Version cascade — that is Plan 2).
//
// Shape 1 (Sessions / LLM): allAgents:true → ALL_AGENTS_VALUE sentinel default,
//   module-scoped agents/agentsLoaded injected refs, selectedAgent null on All.
// Shape 2 (Graph / Behavior): allAgents:false → first-agent default on load,
//   local agents/agentsLoaded refs, no All-Agents option.
//
// The one allowed change: effectiveStream normalized to `?? ""` (Behavior used
// `?? activeStream.value`). An equivalence test proves that normalization is
// invisible in practice for Behavior (first agent → non-empty source_stream).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount } from "@vue/test-utils";
import { ref } from "vue";
import type { Ref } from "vue";
import type { LocationQuery } from "vue-router";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";
import { ALL_AGENTS_VALUE } from "@/enterprise/components/onlineEvals/utils/agentFilterSql";
import { agentOptionKey, buildAgentTraceFilter } from "@/plugins/traces/llmAgentFilter";

const listAgents = vi.fn();

// The agents API is Enterprise/Cloud-only; CI has no .env to turn it on.
vi.mock("@/aws-exports", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/aws-exports")>();
  return { default: { ...mod.default, isEnterprise: "true" } };
});

vi.mock("@/services/gen-ai-agent-mapping.service", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    default: { ...actual.default, listAgents: (...a: any[]) => listAgents(...a) },
  };
});

import {
  useAgentScope,
  resolveScopeMode,
  UNSET,
  scopeUrlQuery,
  readUrlScope,
  explicitScopeMode,
  agentIdentityKey,
  rememberScope,
  rememberModeChoice,
  SCOPE_MODE_CHOICE_LS_KEY,
  SHARED_SCOPE_LS_KEY,
  storedScope,
} from "./useAgentScope";
import store from "@/stores";

const t = (k: string) => k;

const agentA: GenAiAgentListItem = {
  name: "alpha",
  id: "a1",
  source_stream: "stream_a",
  source_stream_type: "traces",
  env: "prod",
  version: "1",
};
const agentB: GenAiAgentListItem = {
  name: "beta",
  id: "b1",
  source_stream: "stream_b",
  source_stream_type: "traces",
  env: "dev",
  version: "2",
};

beforeEach(() => {
  listAgents.mockReset();
});

describe("useAgentScope — Shape 1 (allAgents:true, Sessions/LLM)", () => {
  function makeScope(filterMode: Ref<"stream" | "agent">, activeStream: Ref<string>) {
    const agents = ref<GenAiAgentListItem[]>([]);
    const agentsLoaded = ref(false);
    const scope = useAgentScope({
      filterMode,
      activeStream,
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      allAgents: true,
      agents,
      agentsLoaded,
      t,
    });
    return { scope, agents, agentsLoaded };
  }

  it("defaults selection to ALL_AGENTS_VALUE and selectedAgent is null", () => {
    const { scope } = makeScope(ref("agent"), ref(""));
    expect(scope.activeAgent.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.selectedAgent.value).toBeNull();
  });

  it("options include an All-Agents entry", async () => {
    const { scope } = makeScope(ref("agent"), ref(""));
    listAgents.mockResolvedValue({ agents: [agentA, agentB] });
    await scope.loadAgents();
    const values = scope.agentSelectOptions.value.map((o: any) => o.value);
    expect(values).toContain(ALL_AGENTS_VALUE);
  });

  it("picking an agent key resolves the matching agent", async () => {
    const { scope } = makeScope(ref("agent"), ref(""));
    listAgents.mockResolvedValue({ agents: [agentA, agentB] });
    await scope.loadAgents();
    scope.activeAgent.value = agentOptionKey(agentB);
    expect(scope.selectedAgent.value).toEqual(agentB);
  });

  it("loadAgents writes into the injected (module-scoped) refs", async () => {
    const { scope, agents, agentsLoaded } = makeScope(ref("agent"), ref(""));
    listAgents.mockResolvedValue({ agents: [agentA] });
    await scope.loadAgents();
    // same ref instance the page owns
    expect(agents.value).toEqual([agentA]);
    expect(agentsLoaded.value).toBe(true);
  });

  it("loadAgents calls listAgents(org, start, end) from getWindow", async () => {
    const { scope } = makeScope(ref("agent"), ref(""));
    listAgents.mockResolvedValue({ agents: [] });
    await scope.loadAgents();
    expect(listAgents).toHaveBeenCalledWith("org1", 100, 200);
  });

  it("does NOT auto-select the first agent (keeps All-Agents sentinel)", async () => {
    const { scope } = makeScope(ref("agent"), ref(""));
    listAgents.mockResolvedValue({ agents: [agentA, agentB] });
    await scope.loadAgents();
    expect(scope.activeAgent.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.selectedAgent.value).toBeNull();
  });

  it("effectiveStream in agent mode = selectedAgent.source_stream, else activeStream", async () => {
    const activeStream = ref("live_stream");
    const filterMode = ref<"stream" | "agent">("agent");
    const { scope } = makeScope(filterMode, activeStream);
    listAgents.mockResolvedValue({ agents: [agentA] });
    await scope.loadAgents();
    // All-Agents (null) → source_stream ?? "" → ""
    expect(scope.effectiveStream.value).toBe("");
    scope.activeAgent.value = agentOptionKey(agentA);
    expect(scope.effectiveStream.value).toBe("stream_a");
    filterMode.value = "stream";
    expect(scope.effectiveStream.value).toBe("live_stream");
  });

  it("effectiveAgent is selectedAgent in agent mode, null in stream mode", async () => {
    const filterMode = ref<"stream" | "agent">("agent");
    const { scope } = makeScope(filterMode, ref(""));
    listAgents.mockResolvedValue({ agents: [agentA] });
    await scope.loadAgents();
    scope.activeAgent.value = agentOptionKey(agentA);
    expect(scope.effectiveAgent.value).toEqual(agentA);
    filterMode.value = "stream";
    expect(scope.effectiveAgent.value).toBeNull();
  });

  it("agentEmpty = agent-mode && loaded && no agents", async () => {
    const filterMode = ref<"stream" | "agent">("agent");
    const { scope } = makeScope(filterMode, ref(""));
    listAgents.mockResolvedValue({ agents: [] });
    await scope.loadAgents();
    expect(scope.agentEmpty.value).toBe(true);
    filterMode.value = "stream";
    expect(scope.agentEmpty.value).toBe(false);
  });

  it("uses an injected activeAgent ref as-is (page owns localStorage init)", async () => {
    // Sessions injects its own localStorage-initialized selection ref. The
    // composable must adopt that exact ref instead of seeding a local one.
    const agents = ref<GenAiAgentListItem[]>([agentA, agentB]);
    const agentsLoaded = ref(true);
    const injectedActiveAgent = ref<string>(agentOptionKey(agentB));
    const scope = useAgentScope({
      filterMode: ref("agent"),
      activeStream: ref(""),
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      allAgents: true,
      agents,
      agentsLoaded,
      activeAgent: injectedActiveAgent,
      t,
    });
    // Same instance — not re-seeded to the sentinel.
    expect(scope.activeAgent).toBe(injectedActiveAgent);
    expect(scope.activeAgent.value).toBe(agentOptionKey(agentB));
    // Resolution reads through the injected ref.
    expect(scope.selectedAgent.value).toEqual(agentB);
    // Mutating the page's ref flows into the composable's derived state.
    injectedActiveAgent.value = ALL_AGENTS_VALUE;
    expect(scope.selectedAgent.value).toBeNull();
  });

  it("on listAgents rejection: empties agents, resets selection to All-Agents, marks loaded", async () => {
    const { scope, agents } = makeScope(ref("agent"), ref(""));
    listAgents.mockRejectedValue(new Error("boom"));
    await scope.loadAgents();
    expect(agents.value).toEqual([]);
    expect(scope.activeAgent.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.agentsLoaded.value).toBe(true);
  });

  it("a failed load is an error, not 'no agents': no empty state, no identity banner", async () => {
    const filterMode = ref<"stream" | "agent">("stream");
    const scope = useAgentScope({
      filterMode,
      activeStream: ref("stream_a"),
      availableStreams: ref(["stream_a"]),
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      allAgents: true,
      t,
    });
    listAgents.mockRejectedValue(
      Object.assign(new Error("boom"), { isAxiosError: true, response: { status: 500 } }),
    );
    await scope.loadAgents();
    expect(scope.agentsError.value).toBe("failed");
    expect(scope.noAgentIdentity.value).toBe(false);
    filterMode.value = "agent";
    expect(scope.agentEmpty.value).toBe(false);
    expect(scope.agentsLoadFailed.value).toBe(true);

    // A load that succeeds clears the error; an empty list is then "no agents".
    listAgents.mockResolvedValue({ agents: [] });
    await scope.loadAgents(undefined, undefined, true);
    expect(scope.agentsError.value).toBeNull();
    expect(scope.agentsLoadFailed.value).toBe(false);
    expect(scope.agentEmpty.value).toBe(true);
    filterMode.value = "stream";
    expect(scope.noAgentIdentity.value).toBe(true);
  });

  it("a 403 is reported as forbidden", async () => {
    const { scope } = makeScope(ref("agent"), ref(""));
    listAgents.mockRejectedValue(
      Object.assign(new Error("Forbidden"), { isAxiosError: true, response: { status: 403 } }),
    );
    await scope.loadAgents();
    expect(scope.agentsError.value).toBe("forbidden");
  });

  it("drops an agents response or failure that lands after the org changed", async () => {
    const org = ref("org-switch-old");
    const agents = ref<GenAiAgentListItem[]>([]);
    const agentsLoaded = ref(false);
    const scope = useAgentScope({
      filterMode: ref("agent"),
      activeStream: ref(""),
      orgId: () => org.value,
      getWindow: () => ({ start: 100, end: 200 }),
      allAgents: true,
      agents,
      agentsLoaded,
      t,
    });
    const ok = Promise.withResolvers<unknown>();
    listAgents.mockReturnValue(ok.promise);
    const pending = scope.loadAgents();
    org.value = "org-switch-new";
    ok.resolve({ agents: [agentA] });
    await pending;
    expect(agents.value).toEqual([]);
    expect(agentsLoaded.value).toBe(false);

    // The error path is dropped the same way.
    org.value = "org-switch-old-2";
    const fail = Promise.withResolvers<unknown>();
    listAgents.mockReturnValue(fail.promise);
    agents.value = [agentB];
    const failing = scope.loadAgents();
    org.value = "org-switch-new";
    fail.reject(
      Object.assign(new Error("Forbidden"), { isAxiosError: true, response: { status: 403 } }),
    );
    await failing;
    expect(agents.value).toEqual([agentB]);
    expect(scope.agentsError.value).toBeNull();
    expect(agentsLoaded.value).toBe(false);
  });

  it.each(["success", "failure"])(
    "keeps the newer window after an older request finishes with %s",
    async (outcome) => {
      const scope = useAgentScope({
        filterMode: ref("agent"),
        activeStream: ref(""),
        orgId: () => `window-race-${outcome}`,
        getWindow: () => ({ start: 60_000_000, end: 120_000_000 }),
        allAgents: true,
        t,
      });
      const old = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
      const latest = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
      listAgents.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
      const oldLoad = scope.loadAgents();
      const latestLoad = scope.loadAgents(180_000_000, 240_000_000);
      await vi.waitFor(() => expect(listAgents).toHaveBeenCalledTimes(2));
      latest.resolve({ agents: [agentB] });
      await latestLoad;
      if (outcome === "success") old.resolve({ agents: [agentA] });
      else old.reject(new Error("old window failed"));
      await oldLoad;
      expect(scope.agents.value).toEqual([agentB]);
      expect(scope.agentsError.value).toBeNull();
      expect(scope.agentsLoaded.value).toBe(true);
    },
  );

  it("keeps the newer page's agents when an unmounted page's request lands late", async () => {
    const shared = { agents: ref<GenAiAgentListItem[]>([]), agentsLoaded: ref(false) };
    const mountScope = (start: number) => {
      let scope!: ReturnType<typeof useAgentScope>;
      const wrapper = mount({
        setup() {
          scope = useAgentScope({
            filterMode: ref("agent"),
            activeStream: ref(""),
            orgId: () => "shared-refs-remount",
            getWindow: () => ({ start, end: start + 60_000_000 }),
            allAgents: true,
            ...shared,
            t,
          });
          return () => null;
        },
      });
      return { wrapper, scope };
    };
    const old = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    const latest = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    listAgents.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
    const first = mountScope(60_000_000);
    const oldLoad = first.scope.loadAgents();
    first.wrapper.unmount();
    const second = mountScope(180_000_000);
    const latestLoad = second.scope.loadAgents();
    await vi.waitFor(() => expect(listAgents).toHaveBeenCalledTimes(2));

    old.resolve({ agents: [agentA] });
    await oldLoad;
    expect(shared.agents.value).toEqual([]);
    expect(shared.agentsLoaded.value).toBe(false);
    latest.resolve({ agents: [agentB] });
    await latestLoad;
    expect(shared.agents.value).toEqual([agentB]);
    expect(shared.agentsLoaded.value).toBe(true);
    second.wrapper.unmount();
  });

  it("refreshes after an in-flight cached load rather than reusing its response", async () => {
    const scope = useAgentScope({
      filterMode: ref("agent"),
      activeStream: ref(""),
      orgId: () => "forced-load-after-entry",
      getWindow: () => ({ start: 60_000_000, end: 120_000_000 }),
      allAgents: true,
      t,
    });
    const entry = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    listAgents.mockReturnValueOnce(entry.promise).mockResolvedValueOnce({ agents: [agentB] });
    const initialLoad = scope.loadAgents();
    await vi.waitFor(() => expect(listAgents).toHaveBeenCalledTimes(1));
    const refresh = scope.loadAgents(undefined, undefined, true);
    entry.resolve({ agents: [agentA] });
    await Promise.all([initialLoad, refresh]);
    expect(listAgents).toHaveBeenCalledTimes(2);
    expect(scope.agents.value).toEqual([agentB]);
  });

  it("a dropped load writes nothing, and the next load shares its request", async () => {
    const scope = useAgentScope({
      filterMode: ref("agent"),
      activeStream: ref(""),
      orgId: () => "dropped-load",
      getWindow: () => ({ start: 60_000_000, end: 120_000_000 }),
      allAgents: true,
      t,
    });
    listAgents.mockResolvedValueOnce({ agents: [agentA] });
    await scope.loadAgents();
    const late = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    listAgents.mockReturnValueOnce(late.promise);
    const dropped = scope.loadAgents(180_000_000, 240_000_000);
    await vi.waitFor(() => expect(listAgents).toHaveBeenCalledTimes(2));
    scope.cancelAgents();
    const next = scope.loadAgents(180_000_000, 240_000_000);
    scope.cancelAgents();
    late.resolve({ agents: [agentB] });
    await Promise.all([dropped, next]);
    expect(scope.agents.value).toEqual([agentA]);

    await scope.loadAgents(180_000_000, 240_000_000);
    expect(scope.agents.value).toEqual([agentB]);
    expect(listAgents).toHaveBeenCalledTimes(2);
  });

  it("a forced load dropped while it waits for the request before it asks for nothing", async () => {
    const scope = useAgentScope({
      filterMode: ref("agent"),
      activeStream: ref(""),
      orgId: () => "dropped-forced-load",
      getWindow: () => ({ start: 60_000_000, end: 120_000_000 }),
      allAgents: true,
      t,
    });
    const running = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    listAgents.mockReturnValueOnce(running.promise);
    const loads = [scope.loadAgents(), scope.loadAgents(undefined, undefined, true)];
    await vi.waitFor(() => expect(listAgents).toHaveBeenCalledTimes(1));
    scope.cancelAgents();
    running.resolve({ agents: [agentA] });
    await Promise.all(loads);
    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(scope.agents.value).toEqual([]);

    listAgents.mockResolvedValueOnce({ agents: [agentB] });
    await scope.loadAgents(undefined, undefined, true);
    expect(scope.agents.value).toEqual([agentB]);
  });

  it("leaves another page's agent request alone when this page cancels", async () => {
    const shared = {
      agents: ref<GenAiAgentListItem[]>([]),
      agentsLoaded: ref(false),
      agentsWindow: ref(""),
    };
    const scopeFor = (start: number) =>
      useAgentScope({
        filterMode: ref("agent"),
        activeStream: ref(""),
        orgId: () => "cancel-on-another-page",
        getWindow: () => ({ start, end: start + 60_000_000 }),
        allAgents: true,
        ...shared,
        t,
      });
    const answer = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    listAgents.mockReturnValueOnce(new Promise(() => {})).mockReturnValueOnce(answer.promise);
    const left = scopeFor(60_000_000);
    void left.loadAgents();
    const shown = scopeFor(180_000_000);
    const load = shown.loadAgents();
    await vi.waitFor(() => expect(listAgents).toHaveBeenCalledTimes(2));

    left.cancelAgents();
    answer.resolve({ agents: [agentB] });
    await load;
    expect(shared.agents.value).toEqual([agentB]);
    expect(shown.agentsLoadedFor(180_000_000, 240_000_000)).toBe(true);
  });

  it.each(["cancelled by this page", "sent by another page"])(
    "a forced refresh reads again after a request %s",
    async (kind) => {
      const scopeFor = () =>
        useAgentScope({
          filterMode: ref("agent"),
          activeStream: ref(""),
          orgId: () => `refresh-after-${kind}`,
          getWindow: () => ({ start: 60_000_000, end: 120_000_000 }),
          allAgents: true,
          t,
        });
      const running = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
      listAgents.mockReturnValueOnce(running.promise).mockResolvedValueOnce({ agents: [agentB] });
      const sender = scopeFor();
      void sender.loadAgents();
      sender.cancelAgents();
      const shown = kind === "cancelled by this page" ? sender : scopeFor();
      const refresh = shown.loadAgents(undefined, undefined, true);
      running.resolve({ agents: [agentA] });
      await refresh;
      expect(listAgents).toHaveBeenCalledTimes(2);
      expect(shown.agents.value).toEqual([agentB]);
    },
  );

  it("shows the running request's agents when an ordinary load follows Cancel", async () => {
    const scope = useAgentScope({
      filterMode: ref("agent"),
      activeStream: ref(""),
      orgId: () => "load-after-cancel",
      getWindow: () => ({ start: 60_000_000, end: 120_000_000 }),
      allAgents: true,
      t,
    });
    const running = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    listAgents.mockReturnValueOnce(running.promise);
    void scope.loadAgents();
    scope.cancelAgents();
    const load = scope.loadAgents();
    running.resolve({ agents: [agentA] });
    await load;
    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(scope.agents.value).toEqual([agentA]);
  });

  it("starts no request once its page is gone", async () => {
    let scope!: ReturnType<typeof useAgentScope>;
    const wrapper = mount({
      setup() {
        scope = useAgentScope({
          filterMode: ref("agent"),
          activeStream: ref(""),
          orgId: () => "gone-before-forced",
          getWindow: () => ({ start: 60_000_000, end: 120_000_000 }),
          allAgents: true,
          t,
        });
        return () => null;
      },
    });
    const entry = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    listAgents.mockReturnValueOnce(entry.promise).mockResolvedValue({ agents: [agentB] });
    const load = scope.loadAgents();
    const forced = scope.loadAgents(undefined, undefined, true);
    await vi.waitFor(() => expect(listAgents).toHaveBeenCalledTimes(1));
    wrapper.unmount();
    entry.resolve({ agents: [agentA] });
    await Promise.all([load, forced]);
    await scope.loadAgents(180_000_000, 240_000_000);
    expect(listAgents).toHaveBeenCalledTimes(1);
  });

  it("the starter and joiners of a load wait for a forced refresh started after them", async () => {
    const scope = useAgentScope({
      filterMode: ref("agent"),
      activeStream: ref(""),
      orgId: () => "joiner-waits-for-forced",
      getWindow: () => ({ start: 60_000_000, end: 120_000_000 }),
      allAgents: true,
      t,
    });
    const entry = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    const forced = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    listAgents.mockReturnValueOnce(entry.promise).mockReturnValueOnce(forced.promise);
    const seen: Record<string, GenAiAgentListItem[]> = {};
    const starter = scope.loadAgents().then(() => {
      seen.starter = scope.agents.value;
    });
    await vi.waitFor(() => expect(listAgents).toHaveBeenCalledTimes(1));
    const joiner = scope.loadAgents().then(() => {
      seen.joiner = scope.agents.value;
    });
    const refresh = scope.loadAgents(undefined, undefined, true);
    entry.resolve({ agents: [agentA] });
    await vi.waitFor(() => expect(listAgents).toHaveBeenCalledTimes(2));
    expect(seen).toEqual({});
    forced.resolve({ agents: [agentB] });
    await Promise.all([starter, joiner, refresh]);
    expect(seen).toEqual({ starter: [agentB], joiner: [agentB] });
  });
});

describe("resolveScopeMode", () => {
  it("an explicit choice wins; else agents decide; a failed load never picks Stream", () => {
    expect(resolveScopeMode("stream", 3)).toBe("stream");
    expect(resolveScopeMode(null, 3)).toBe("agent");
    expect(resolveScopeMode(null, 0)).toBe("stream");
    expect(resolveScopeMode(null, 0, "failed")).toBe("agent");
    expect(resolveScopeMode(null, 0, "forbidden")).toBe("agent");
    expect(resolveScopeMode("stream", 0, "failed")).toBe("stream");
  });
});

describe("scopeUrlQuery", () => {
  const agent = { name: "support-bot", env: "prod", version: "v2" };

  beforeEach(() => localStorage.clear());

  it("leaves an auto-picked agent out of the URL, so a reload with no agents ends in Stream", () => {
    const query = scopeUrlQuery(
      { from: "1" },
      { mode: "agent", explicit: false, stream: "", agent },
    );
    expect(query).toEqual({ from: "1" });
    const reloaded = readUrlScope(query as LocationQuery);
    expect(resolveScopeMode(explicitScopeMode(reloaded), 0)).toBe("stream");
  });

  it("writes an explicit agent scope, which a reload keeps", () => {
    const query = scopeUrlQuery({}, { mode: "agent", explicit: true, stream: "", agent });
    expect(query).toEqual({ type: "agent", agent: "support-bot", env: "prod", version: "v2" });
    const reloaded = readUrlScope(query as LocationQuery);
    expect(resolveScopeMode(explicitScopeMode(reloaded), 0)).toBe("agent");
  });

  it("leaves every-version out of the URL", () => {
    const query = scopeUrlQuery(
      {},
      { mode: "agent", explicit: true, stream: "", agent: { ...agent, version: ALL_AGENTS_VALUE } },
    );
    expect(query).toEqual({ type: "agent", agent: "support-bot", env: "prod" });
  });
});

describe("useAgentScope — Shape 2 (allAgents:false, Graph/Behavior)", () => {
  function makeScope(filterMode: Ref<"stream" | "agent">, activeStream: Ref<string>) {
    const scope = useAgentScope({
      filterMode,
      activeStream,
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      allAgents: false,
      t,
    });
    return { scope };
  }

  it("creates local agents/agentsLoaded refs when none injected", () => {
    const { scope } = makeScope(ref("agent"), ref(""));
    expect(scope.agents.value).toEqual([]);
    expect(scope.agentsLoaded.value).toBe(false);
  });

  it("auto-selects the first agent after loadAgents", async () => {
    const { scope } = makeScope(ref("agent"), ref(""));
    listAgents.mockResolvedValue({ agents: [agentA, agentB] });
    await scope.loadAgents();
    expect(scope.activeAgent.value).toBe(agentOptionKey(agentA));
    expect(scope.selectedAgent.value).toEqual(agentA);
  });

  it("options do NOT include an All-Agents entry", async () => {
    const { scope } = makeScope(ref("agent"), ref(""));
    listAgents.mockResolvedValue({ agents: [agentA] });
    await scope.loadAgents();
    const values = scope.agentSelectOptions.value.map((o: any) => o.value);
    expect(values).not.toContain(ALL_AGENTS_VALUE);
  });

  it('Behavior-equivalence: effectiveStream resolves to the first agent\'s source_stream (?? "" invisible)', async () => {
    const activeStream = ref("live_stream");
    const filterMode = ref<"stream" | "agent">("agent");
    const { scope } = makeScope(filterMode, activeStream);
    listAgents.mockResolvedValue({ agents: [agentA] });
    await scope.loadAgents();
    // With a first-agent default, source_stream is non-empty so the `?? ""`
    // (normalized from Behavior's `?? activeStream.value`) never triggers.
    expect(scope.selectedAgent.value).toEqual(agentA);
    expect(scope.effectiveStream.value).toBe("stream_a");
    expect(scope.effectiveStream.value).not.toBe("");
  });

  it("does not re-default the first agent if a selection already exists", async () => {
    const { scope } = makeScope(ref("agent"), ref(""));
    listAgents.mockResolvedValue({ agents: [agentA, agentB] });
    await scope.loadAgents();
    scope.activeAgent.value = agentOptionKey(agentB);
    listAgents.mockResolvedValue({ agents: [agentA, agentB] });
    await scope.loadAgents();
    expect(scope.activeAgent.value).toBe(agentOptionKey(agentB));
  });
});

describe("useAgentScope — Env→Agent→Version cascade (Plan 2)", () => {
  // 3 in production (a@v1, a@v2, b@v1), 1 in staging (a@v1), 1 with null env/version.
  const CASCADE_AGENTS: GenAiAgentListItem[] = [
    {
      name: "a",
      id: "a",
      source_stream: "s",
      source_stream_type: "traces",
      env: "production",
      version: "v1",
    },
    {
      name: "a",
      id: "a",
      source_stream: "s",
      source_stream_type: "traces",
      env: "production",
      version: "v2",
    },
    {
      name: "b",
      id: "b",
      source_stream: "s",
      source_stream_type: "traces",
      env: "production",
      version: "v1",
    },
    {
      name: "a",
      id: "a",
      source_stream: "s",
      source_stream_type: "traces",
      env: "staging",
      version: "v1",
    },
    {
      name: "x",
      id: "x",
      source_stream: "s",
      source_stream_type: "traces",
      env: null,
      version: null,
    },
  ];
  const SINGLE_ENV_AGENTS: GenAiAgentListItem[] = [
    {
      name: "a",
      id: "a",
      source_stream: "s",
      source_stream_type: "traces",
      env: "production",
      version: "v1",
    },
    {
      name: "b",
      id: "b",
      source_stream: "s",
      source_stream_type: "traces",
      env: "production",
      version: "v2",
    },
  ];

  function makeCascade(list: GenAiAgentListItem[]) {
    return useAgentScope({
      filterMode: ref<"stream" | "agent">("agent"),
      activeStream: ref(""),
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      cascade: true,
      agents: ref<GenAiAgentListItem[]>(list),
      agentsLoaded: ref(true),
      t,
    });
  }

  it("exposes a stable UNSET sentinel", () => {
    expect(UNSET).toBe("__unset__");
    expect(UNSET).not.toBe("");
  });

  it("derives Env→Agent→Version cascade with auto-select + unset", () => {
    const scope = makeCascade(CASCADE_AGENTS);
    // envs: production, staging, UNSET
    expect(scope.envs.value.map((e) => e.value)).toEqual([
      ALL_AGENTS_VALUE,
      "production",
      "staging",
      UNSET,
    ]);
    scope.selectedEnv.value = "production";
    // agentNames within production: a, b
    expect(scope.agentNames.value.map((a: any) => a.value)).toEqual(["a", "b"]);
    scope.selectedAgentName.value = "a";
    // versions within production+a: All, v1, v2
    expect(scope.versions.value.map((v) => v.value)).toEqual([ALL_AGENTS_VALUE, "v1", "v2"]);
    scope.selectedVersion.value = "v2";
    expect(scope.selectedAgent.value).toMatchObject({
      name: "a",
      env: "production",
      version: "v2",
    });
  });

  it("opens on the first real env and scopes an agent across every env on All", () => {
    const scope = makeCascade(CASCADE_AGENTS);
    expect(scope.selectedEnv.value).toBe("production");
    scope.selectedEnv.value = ALL_AGENTS_VALUE;
    expect(scope.agentNames.value.map((a) => a.value)).toEqual([
      ...new Set(CASCADE_AGENTS.map((a) => a.name)),
    ]);
    expect(scope.selectAgentByScope(ALL_AGENTS_VALUE, "a", "")).toBe(true);
    expect(scope.selectedEnv.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.selectedAgent.value).toMatchObject({ name: "a", env: ALL_AGENTS_VALUE });
  });

  it("defaults to every version: the newest row stands in with no version, so the filter has no version clause", () => {
    const list: GenAiAgentListItem[] = [
      {
        name: "cc",
        id: "cc",
        source_stream: "default",
        source_stream_type: "traces",
        env: null,
        version: "2.1.280",
        last_seen: 100,
      },
      {
        name: "cc",
        id: "cc",
        source_stream: "default",
        source_stream_type: "traces",
        env: null,
        version: "unknown",
        last_seen: 300,
      },
      {
        name: "cc",
        id: "cc",
        source_stream: "default",
        source_stream_type: "traces",
        env: null,
        version: "2.1.346",
        last_seen: 200,
      },
    ];
    const scope = useAgentScope({
      filterMode: ref<"stream" | "agent">("agent"),
      activeStream: ref(""),
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      cascade: true,
      agents: ref<GenAiAgentListItem[]>(list),
      agentsLoaded: ref(true),
      filterBuilder: buildAgentTraceFilter,
      t,
    });
    expect(scope.selectedVersion.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.selectedAgent.value).toMatchObject({ name: "cc", version: null, last_seen: 300 });
    expect(scope.agentFilterClause.value).not.toContain("gen_ai_agent_version");
    scope.selectedVersion.value = "unknown";
    expect(scope.agentFilterClause.value).toContain("gen_ai_agent_version = 'unknown'");
  });

  it("selectAgentByScope keeps a given version and otherwise means every version", () => {
    const scope = makeCascade(CASCADE_AGENTS);
    expect(scope.selectAgentByScope("production", "a", "v2")).toBe(true);
    expect(scope.selectedVersion.value).toBe("v2");
    expect(scope.selectAgentByScope("production", "a", "")).toBe(true);
    expect(scope.selectedVersion.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.selectAgentByScope("production", "a", "gone")).toBe(true);
    expect(scope.selectedVersion.value).toBe(ALL_AGENTS_VALUE);
  });

  it("auto-selects a dimension with a single value", () => {
    const scope = makeCascade(SINGLE_ENV_AGENTS);
    // Only one env → auto-selected.
    expect(scope.selectedEnv.value).toBe("production");
  });

  it("resets lower levels when a higher level changes", () => {
    const scope = makeCascade(CASCADE_AGENTS);
    scope.selectedEnv.value = "production";
    scope.selectedAgentName.value = "a";
    scope.selectedVersion.value = "v2";
    scope.selectedEnv.value = "staging"; // change env
    // staging has no v2 for agent a → version must not stay v2.
    expect(scope.selectedVersion.value).not.toBe("v2");
  });

  it("represents null env/version as the UNSET option", () => {
    const scope = makeCascade([
      {
        name: "x",
        id: "x",
        source_stream: "s",
        source_stream_type: "traces",
        env: null,
        version: null,
      },
    ]);
    expect(scope.envs.value.some((e: any) => e.value === UNSET)).toBe(true);
    // Single env (UNSET) auto-selects; then agent x auto-selects; version UNSET auto-selects.
    scope.selectedEnv.value = UNSET;
    scope.selectedAgentName.value = "x";
    expect(scope.versions.value.some((v: any) => v.value === UNSET)).toBe(true);
    scope.selectedVersion.value = UNSET;
    expect(scope.selectedAgent.value).toMatchObject({
      name: "x",
      env: null,
      version: null,
    });
  });

  it("versionAgnostic auto-picks the first version so selectedAgent resolves from env + name alone (Agent Graph)", () => {
    // Graph hides the Version dropdown; with several versions, a version-aware
    // cascade would leave selectedVersion "" → no agent. versionAgnostic must
    // auto-select the first version so an agent still resolves.
    const scope = useAgentScope({
      filterMode: ref<"stream" | "agent">("agent"),
      activeStream: ref(""),
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      cascade: true,
      versionAgnostic: true,
      agents: ref<GenAiAgentListItem[]>(CASCADE_AGENTS),
      agentsLoaded: ref(true),
      t,
    });
    scope.selectedEnv.value = "production";
    scope.selectedAgentName.value = "a";
    // production+a has v1, v2 — the default is every version, so an agent resolves.
    expect(scope.selectedVersion.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.selectedAgent.value).toMatchObject({
      name: "a",
      env: "production",
      version: null,
    });
  });

  it("cascade is off by default — envs/agentNames/versions are empty, selectedAgent uses activeAgent", async () => {
    const scope = useAgentScope({
      filterMode: ref<"stream" | "agent">("agent"),
      activeStream: ref(""),
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      allAgents: false,
      t,
    });
    expect(scope.envs.value).toEqual([]);
    expect(scope.agentNames.value).toEqual([]);
    expect(scope.versions.value).toEqual([]);
    listAgents.mockResolvedValue({ agents: [agentA, agentB] });
    await scope.loadAgents();
    // Single-dropdown path still resolves the first agent unchanged.
    expect(scope.selectedAgent.value).toEqual(agentA);
  });

  it("selectAgentByScope pins the exact env+name+version triple, not just the first name match", () => {
    const scope = makeCascade(CASCADE_AGENTS);
    // "a" exists in production@v1, production@v2 and staging@v1 — an exact
    // triple must resolve the SPECIFIC one, not whichever comes first.
    expect(scope.selectAgentByScope("production", "a", "v2")).toBe(true);
    expect(scope.selectedEnv.value).toBe("production");
    expect(scope.selectedAgentName.value).toBe("a");
    expect(scope.selectedVersion.value).toBe("v2");
  });

  it("selectAgentByScope falls back to selectAgentByName when the exact triple no longer exists", () => {
    const scope = makeCascade(CASCADE_AGENTS);
    // No agent "a" in a "decommissioned" env at all — falls back to the
    // first "a" match anywhere (production@v1) rather than resolving nothing.
    expect(scope.selectAgentByScope("decommissioned", "a", "v1")).toBe(true);
    expect(scope.selectedAgent.value).toMatchObject({
      name: "a",
      env: "production",
      version: "v1",
    });
  });
});

describe("useAgentScope — cascade with the All option (Quality)", () => {
  const AGENTS: GenAiAgentListItem[] = [
    {
      name: "a",
      id: "a",
      source_stream: "s",
      source_stream_type: "traces",
      env: "prod",
      version: "v1",
    },
    {
      name: "a",
      id: "a",
      source_stream: "s",
      source_stream_type: "traces",
      env: "prod",
      version: "v2",
    },
    {
      name: "b",
      id: "b",
      source_stream: "s",
      source_stream_type: "traces",
      env: "dev",
      version: "v1",
    },
    {
      name: "x",
      id: "x",
      source_stream: "s",
      source_stream_type: "traces",
      env: null,
      version: null,
    },
  ];

  function makeScope(allOption?: boolean) {
    return useAgentScope({
      filterMode: ref<"stream" | "agent">("agent"),
      activeStream: ref(""),
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      cascade: true,
      allOption,
      agents: ref<GenAiAgentListItem[]>(AGENTS),
      agentsLoaded: ref(true),
      t,
    });
  }

  it("starts every level on All and lists it first", () => {
    const scope = makeScope(true);
    expect(scope.selectedEnv.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.selectedAgentName.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.selectedVersion.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.envs.value.map((o) => o.value)).toEqual([ALL_AGENTS_VALUE, "prod", "dev"]);
    expect(scope.agentNames.value.map((o) => o.value)).toEqual([ALL_AGENTS_VALUE, "a", "b", "x"]);
    expect(scope.versions.value.map((o) => o.value)).toEqual([ALL_AGENTS_VALUE, "v1", "v2"]);
    expect(scope.envs.value[0].label).toBe("common.all");
    expect(scope.agentNames.value[0].label).toBe("traces.allAgents");
    expect(scope.selectedAgent.value).toBeNull();
  });

  it("narrows the lower levels without picking a value, and resets them to All", () => {
    const scope = makeScope(true);
    scope.selectedEnv.value = "prod";
    expect(scope.agentNames.value.map((o) => o.value)).toEqual([ALL_AGENTS_VALUE, "a"]);
    expect(scope.selectedAgentName.value).toBe(ALL_AGENTS_VALUE);
    scope.selectedAgentName.value = "a";
    scope.selectedVersion.value = "v2";
    scope.selectedEnv.value = "dev";
    expect(scope.selectedAgentName.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.selectedVersion.value).toBe(ALL_AGENTS_VALUE);
  });

  it("without the option opens on the first real env and agent, with All offered first", () => {
    const scope = makeScope();
    expect(scope.selectedEnv.value).toBe("prod");
    expect(scope.selectedAgentName.value).toBe("a");
    expect(scope.selectedVersion.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.envs.value.map((o) => o.value)).toEqual([ALL_AGENTS_VALUE, "prod", "dev", UNSET]);
  });
});

describe("useAgentScope — stream options", () => {
  it("counts each stream's distinct agent names, as the Agent picker lists them", async () => {
    const activeStream = ref("stream_a");
    const availableStreams = ref<string[]>(["stream_a", "stream_b"]);
    const scope = useAgentScope({
      filterMode: ref("stream"),
      activeStream,
      availableStreams,
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      allAgents: true,
      t,
    });
    // The same agent seen with and without an id, plus a second agent.
    listAgents.mockResolvedValue({
      agents: [agentA, { ...agentA, id: null }, { ...agentA, name: "gamma", id: "g1" }],
    });
    await scope.loadAgents();
    const streamA = scope.streamSelectOptions.value.find((o: any) => o.value === "stream_a");
    expect(streamA?.agentCount).toBe(2);
    expect(scope.selectedStreamCount.value).toBe(2);
  });
});

describe("useAgentScope — agent stream (one variant in several streams)", () => {
  // The registry returns rows newest `last_seen` first, so `stray` precedes `main`.
  const row = (
    stream: string,
    firstSeen: number | null,
    over: Partial<GenAiAgentListItem> = {},
  ): GenAiAgentListItem => ({
    name: "support",
    id: "support",
    source_stream: stream,
    source_stream_type: "traces",
    env: "prod",
    version: "v1",
    first_seen: firstSeen,
    last_seen: 1_000,
    ...over,
  });
  const MULTI = [row("stray", 900), row("main", 100), row("side", 500)];

  function makeScope(list: GenAiAgentListItem[]) {
    const agents = ref<GenAiAgentListItem[]>(list);
    const scope = useAgentScope({
      filterMode: ref<"stream" | "agent">("agent"),
      activeStream: ref("main"),
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      cascade: true,
      agents,
      agentsLoaded: ref(true),
      t,
    });
    return { scope, agents };
  }

  it("defaults to the stream the agent has lived in longest, not the newest registry row", () => {
    const { scope } = makeScope(MULTI);
    expect(scope.agentStreams.value.map((o) => o.value)).toEqual(["main", "side", "stray"]);
    expect(scope.selectedAgentStream.value).toBe("");
    expect(scope.effectiveStream.value).toBe("main");
  });

  it("a row without first_seen is never the default over one with it", () => {
    const { scope } = makeScope([row("unknown", null), row("main", 100)]);
    expect(scope.effectiveStream.value).toBe("main");
  });

  it("reads the picked stream, and its agent identity changes so pages reload", () => {
    const { scope } = makeScope(MULTI);
    const before = agentIdentityKey(scope.selectedAgent.value);
    scope.selectedAgentStream.value = "stray";
    expect(scope.effectiveStream.value).toBe("stray");
    expect(scope.selectedAgent.value?.source_stream).toBe("stray");
    expect(agentIdentityKey(scope.selectedAgent.value)).not.toBe(before);
  });

  it("offers one stream (no picker) when the variant sends to one stream", () => {
    const { scope } = makeScope([row("main", 100), row("other", 50, { version: "v2" })]);
    scope.selectedVersion.value = "v1";
    expect(scope.agentStreams.value.map((o) => o.value)).toEqual(["main"]);
    expect(scope.effectiveStream.value).toBe("main");
  });

  it("honours a deep link's stream, and ignores one the agent does not send to", () => {
    const { scope } = makeScope(MULTI);
    expect(scope.selectAgentByScope("prod", "support", "v1", "side")).toBe(true);
    expect(scope.effectiveStream.value).toBe("side");
    expect(scope.selectAgentByScope("prod", "support", "v1", "gone")).toBe(true);
    expect(scope.selectedAgentStream.value).toBe("");
    expect(scope.effectiveStream.value).toBe("main");
  });

  it("re-resolves the stream on an agent change: a pick the new agent lacks falls back", () => {
    const { scope } = makeScope([
      ...MULTI,
      row("billing_main", 300, { name: "billing", id: "billing" }),
      row("stray", 400, { name: "billing", id: "billing" }),
    ]);
    scope.selectedAgentStream.value = "side";
    scope.selectedAgentName.value = "billing";
    expect(scope.selectedAgentStream.value).toBe("");
    expect(scope.effectiveStream.value).toBe("billing_main");
    // A pick the new agent also sends to is kept.
    scope.selectedAgentStream.value = "stray";
    scope.selectedAgentName.value = "support";
    expect(scope.selectedAgentStream.value).toBe("stray");
    expect(scope.effectiveStream.value).toBe("stray");
  });

  it("drops a pick the reloaded agents list no longer carries", () => {
    const { scope, agents } = makeScope(MULTI);
    scope.selectedAgentStream.value = "stray";
    agents.value = [row("main", 100), row("side", 500)];
    expect(scope.selectedAgentStream.value).toBe("");
    expect(scope.effectiveStream.value).toBe("main");
  });
});

describe("scopeUrlQuery / readUrlScope — agent stream", () => {
  const agent = { name: "support", env: "prod", version: "v1" };

  it("writes the agent's picked stream as `stream`, and a reload reads it back for the agent", () => {
    const query = scopeUrlQuery(
      {},
      { mode: "agent", explicit: true, stream: "picker", agent: { ...agent, stream: "side" } },
    );
    expect(query).toEqual({
      type: "agent",
      agent: "support",
      env: "prod",
      version: "v1",
      stream: "side",
    });
    const reloaded = readUrlScope(query as LocationQuery);
    expect(reloaded.agentStream).toBe("side");
    // Agent mode's `stream` is not the Stream-mode picker's stream.
    expect(reloaded.stream).toBe("");
  });

  it("leaves `stream` out of an agent URL when the default stream was kept", () => {
    const query = scopeUrlQuery({}, { mode: "agent", explicit: true, stream: "picker", agent });
    expect(query.stream).toBeUndefined();
  });

  it("keeps a Stream-mode `stream` for the picker", () => {
    const reloaded = readUrlScope({ type: "stream", stream: "s1" });
    expect(reloaded).toMatchObject({ stream: "s1", agentStream: "" });
  });
});

describe("readUrlScope — scope saved by another AI page", () => {
  beforeEach(() => localStorage.clear());

  it("opens on the saved stream when the URL names no scope, leaving the mode to decide", () => {
    rememberScope({ stream: "s1", agent: "", env: "", version: "" });
    expect(readUrlScope({ org_identifier: "acme" })).toEqual({
      type: null,
      stream: "s1",
      agent: "",
      env: "",
      version: "",
      agentStream: "",
      streamEnv: "",
      savedAgent: false,
    });
  });

  it("restores Stream mode with its env filter for an env saved without an agent", () => {
    rememberScope({ stream: "s1", agent: "", env: "prod", version: "" });
    rememberModeChoice("agent");
    const url = readUrlScope({});
    expect(url).toEqual({
      type: "stream",
      stream: "s1",
      agent: "",
      env: "",
      version: "",
      agentStream: "",
      streamEnv: "prod",
      savedAgent: false,
    });
    expect(explicitScopeMode(url)).toBe("stream");
  });

  it("keeps the saved Stream-mode env when the URL reopens the same stream", () => {
    rememberScope({ stream: "s1", agent: "", env: "prod", version: "" });
    expect(readUrlScope({ type: "stream", stream: "s1" })).toMatchObject({
      type: "stream",
      stream: "s1",
      env: "",
      streamEnv: "prod",
    });
    expect(readUrlScope({ stream: "s2" }).streamEnv).toBe("");
  });

  it("keeps an env or agent named in the URL agent-scoped", () => {
    rememberScope({ stream: "s1", agent: "", env: "prod", version: "" });
    const url = readUrlScope({ env: "dev" });
    expect(url).toMatchObject({ type: null, stream: "", env: "dev", streamEnv: "" });
    expect(explicitScopeMode(url)).toBe("agent");
    expect(explicitScopeMode(readUrlScope({ agent: "support" }))).toBe("agent");
  });

  it("opens on the saved agent, its stream as the agent's stream", () => {
    rememberScope({ stream: "side", agent: "support", env: "prod", version: "v1" });
    expect(readUrlScope({})).toEqual({
      type: null,
      stream: "",
      agent: "support",
      env: "prod",
      version: "v1",
      agentStream: "side",
      streamEnv: "",
      savedAgent: true,
    });
  });

  it("treats a saved agent as a hint, so an org without agents still resolves to Stream mode", () => {
    rememberScope({ stream: "side", agent: "support", env: "prod", version: "v1" });
    const url = readUrlScope({});
    expect(explicitScopeMode(url)).toBeNull();
    expect(resolveScopeMode(explicitScopeMode(url), 0)).toBe("stream");
    expect(resolveScopeMode(explicitScopeMode(url), 2)).toBe("agent");
  });

  it("keeps the remembered toggle choice over a saved agent", () => {
    rememberScope({ stream: "side", agent: "support", env: "prod", version: "v1" });
    rememberModeChoice("agent");
    expect(explicitScopeMode(readUrlScope({}))).toBe("agent");
  });

  it("lets any scope in the URL win over the saved one", () => {
    rememberScope({ stream: "s1", agent: "support", env: "", version: "" });
    expect(readUrlScope({ stream: "s2" })).toMatchObject({ type: null, stream: "s2", agent: "" });
  });

  it("ignores a saved scope without a stream, and unreadable storage", () => {
    rememberScope({ stream: "", agent: "support", env: "", version: "" });
    expect(readUrlScope({}).type).toBeNull();
    localStorage.setItem(SHARED_SCOPE_LS_KEY, "{not json");
    expect(readUrlScope({})).toMatchObject({ type: null, stream: "", agent: "" });
  });
});

describe("storedScope — scoped to the org it was saved in", () => {
  const org = store.state.selectedOrganization;
  beforeEach(() => {
    localStorage.clear();
    store.state.selectedOrganization = { ...org, identifier: "acme" };
  });
  afterEach(() => {
    store.state.selectedOrganization = org;
  });

  it("stamps the org and reads the scope back in the same org", () => {
    rememberScope({ stream: "s1", agent: "support", env: "prod", version: "v1" });
    expect(JSON.parse(localStorage.getItem(SHARED_SCOPE_LS_KEY) ?? "null")).toEqual({
      org: "acme",
      stream: "s1",
      agent: "support",
      env: "prod",
      version: "v1",
    });
    expect(storedScope()).toEqual({ stream: "s1", agent: "support", env: "prod", version: "v1" });
  });

  it("ignores a scope saved in another org, so its agent never pins this org's pages", () => {
    rememberScope({ stream: "s1", agent: "support", env: "prod", version: "v1" });
    store.state.selectedOrganization = { ...org, identifier: "other" };
    expect(storedScope()).toBeNull();
    expect(readUrlScope({})).toMatchObject({ stream: "", agent: "", savedAgent: false });
    expect(resolveScopeMode(explicitScopeMode(readUrlScope({})), 0)).toBe("stream");
  });

  it("ignores a scope saved without an org", () => {
    localStorage.setItem(
      SHARED_SCOPE_LS_KEY,
      JSON.stringify({ stream: "s1", agent: "support", env: "", version: "" }),
    );
    expect(storedScope()).toBeNull();
  });
});

describe("useAgentScope — carried-over Stream-mode env", () => {
  it("starts the stream-mode env filter on the carried-over env", () => {
    const scope = useAgentScope({
      filterMode: ref("stream"),
      activeStream: ref("s1"),
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      allAgents: true,
      cascade: true,
      envFilter: true,
      streamEnv: "prod",
      t,
    });
    expect(scope.scopeEnv.value).toBe("prod");
    expect(scope.envFilterClause.value).not.toBe("");
  });

  const carried = (start: number) =>
    useAgentScope({
      filterMode: ref("stream"),
      activeStream: ref("s1"),
      orgId: () => "org1",
      getWindow: () => ({ start, end: start + 100 }),
      allAgents: true,
      cascade: true,
      envFilter: true,
      streamEnv: "prod",
      t,
    });

  it("keeps the carried-over env once the window's agents report it", async () => {
    listAgents.mockResolvedValue({ agents: [agentA, agentB] });
    const scope = carried(7_000);
    await scope.loadAgents();
    expect(scope.scopeEnv.value).toBe("prod");
  });

  it("drops a carried-over env no agent reports, so no hidden filter empties the page", async () => {
    listAgents.mockResolvedValue({ agents: [agentB] });
    const scope = carried(8_000);
    await scope.loadAgents();
    expect(scope.scopeEnv.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.envFilterClause.value).toBe("");
  });

  it("shows every env when nothing was carried over", () => {
    const scope = useAgentScope({
      filterMode: ref("stream"),
      activeStream: ref("s1"),
      orgId: () => "org1",
      getWindow: () => ({ start: 100, end: 200 }),
      allAgents: true,
      cascade: true,
      envFilter: true,
      t,
    });
    expect(scope.scopeEnv.value).toBe(ALL_AGENTS_VALUE);
    expect(scope.envFilterClause.value).toBe("");
  });
});

describe("explicitScopeMode — the remembered toggle choice", () => {
  beforeEach(() => localStorage.clear());

  it("is the mode when the URL names none", () => {
    rememberModeChoice("stream");
    expect(localStorage.getItem(SCOPE_MODE_CHOICE_LS_KEY)).toBe("stream");
    expect(explicitScopeMode(readUrlScope({}))).toBe("stream");
  });

  it("loses to the URL's type and to an agent in the URL", () => {
    rememberModeChoice("stream");
    expect(explicitScopeMode(readUrlScope({ type: "agent" }))).toBe("agent");
    expect(explicitScopeMode(readUrlScope({ agent: "support" }))).toBe("agent");
  });

  it("is null without a choice, so the agents list decides", () => {
    expect(explicitScopeMode(readUrlScope({}))).toBeNull();
    localStorage.setItem(SCOPE_MODE_CHOICE_LS_KEY, "bogus");
    expect(explicitScopeMode(readUrlScope({}))).toBeNull();
  });
});
