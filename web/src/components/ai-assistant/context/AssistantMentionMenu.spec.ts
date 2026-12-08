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

import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeAssistant, fakeVuex } from "@/components/ai-assistant/__tests__/fakeAssistant";
import { composerUi } from "@/components/ai-assistant/composer/composerUi";
import type { CapabilityAgent, ContextChip } from "@/composables/assistant";
import { queryClient } from "@/composables/query/queryClient";
import resources from "@/services/resources";
import type { ResourceHit, ResourceSearchParams, ResourceSource } from "@/ts/interfaces/resources";

import AssistantMentionMenu, {
  MAX_MENTION_QUERY,
  MENTION_GROUP_LIMIT,
  MENTION_SEARCH_LIMIT,
  type MentionOption,
} from "./AssistantMentionMenu.vue";

import brandLocale from "@/locales/languages/en-US.json";

const brandNames = brandLocale.brand;

const { breakpoint, fake, catalog } = vi.hoisted(() => ({
  breakpoint: { md: true },
  fake: { current: null as any },
  catalog: {
    hits: [] as any[],
    sources: {} as Record<string, Partial<ResourceSource>>,
    fail: null as unknown,
  },
}));

vi.mock("@/composables/assistant", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/assistant")>();
  return {
    ...actual,
    useAssistantStore: () => fake.current?.store ?? actual.useAssistantStore(),
    useAssistantCapability: () => fake.current?.handle ?? actual.useAssistantCapability(),
  };
});

vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  return {
    default: () => ({ mdUp: computed(() => breakpoint.md), lgUp: computed(() => breakpoint.md) }),
  };
});

// Answers as GET /resources/_search does: substring or word prefixes of the name, sorted, `limit` per kind.
vi.mock("@/services/resources", () => ({
  default: {
    search: vi.fn(async (_org: string, params: ResourceSearchParams) => {
      if (catalog.fail) throw catalog.fail;
      const q = params.q.toLowerCase().trim();
      const words = q.split(/\s+/).filter(Boolean);
      const matches = (name: string) => {
        const n = name.toLowerCase();
        if (!q || n.includes(q)) return true;
        const starts = [...n.matchAll(/(?:^|[\s\-_./])([^\s\-_./])/g)].map(
          (m) => m.index + m[0].length - 1,
        );
        return words.every((word) => starts.some((start) => n.startsWith(word, start)));
      };
      const limit = params.limit ?? 20;
      const hits: ResourceHit[] = [];
      const sources = (params.types ?? []).map((type) => {
        const override = catalog.sources[type];
        const found = override
          ? []
          : catalog.hits
              .filter((hit) => hit.type === type)
              .filter((hit) => matches(hit.name))
              .sort((a, b) => a.name.localeCompare(b.name));
        hits.push(...found.slice(0, limit));
        return { type, status: "complete", has_more: found.length > limit, ...override };
      });
      return { hits, sources, took_ms: 1 };
    }),
  },
}));

enableAutoUnmount(afterEach);

const ORG = "acme-prod";
const DEBOUNCE_MS = 200;

const stream = (name: string, type: "logs" | "metrics" | "traces" = "logs"): ResourceHit => ({
  type: "stream",
  id: `${type}/${name}`,
  name,
  route_ref: { stream_type: type, stream_name: name },
});
const dashboard = (id: string, name: string): ResourceHit => ({
  type: "dashboard",
  id,
  name,
  folder_id: "f2",
  route_ref: { dashboard_id: id, folder_id: "f2" },
});
const alert = (id: string, name: string): ResourceHit => ({
  type: "alert",
  id,
  name,
  route_ref: { alert_id: id, folder_id: "default", alert_type: "scheduled" },
});
const pipeline = (id: string, name: string): ResourceHit => ({
  type: "pipeline",
  id,
  name,
  route_ref: { pipeline_id: id },
});

function seed(hits?: ResourceHit[]) {
  queryClient.clear();
  vi.mocked(resources.search).mockClear();
  catalog.sources = {};
  catalog.fail = null;
  catalog.hits = hits ?? [
    stream("checkout"),
    ...Array.from({ length: 9 }, (_, i) => stream(`stream-${i + 1}`)),
    dashboard("d1", "Checkout"),
    dashboard("d2", "Payments SLOs"),
    alert("a1", "checkout-latency"),
    pipeline("p1", "ingest-k8s"),
  ];
}

// The menu waits out the search debounce before it asks the server.
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS + 10));
  await flushPromises();
};

function mountMenu(query = "", sid: string | null = null) {
  return mount(AssistantMentionMenu, {
    props: { open: true, query, org: ORG, listboxId: "lb", sid },
    global: { plugins: [fakeVuex()] },
    attachTo: document.body,
  });
}

async function open(query = "", sid: string | null = null, hits?: ResourceHit[]) {
  seed(hits);
  const wrapper = mountMenu(query, sid ?? fakeActiveSid());
  await settle();
  const options = () => [
    ...document.body.querySelectorAll<HTMLElement>('[data-test="assistant-mention-option"]'),
  ];
  return { wrapper, options };
}

const lastParams = () => vi.mocked(resources.search).mock.calls.at(-1)?.[1];

beforeEach(() => {
  breakpoint.md = true;
  fake.current = null;
});

const ROSTER: CapabilityAgent[] = [
  { id: "o2-ai", pickable: true, available: true },
  { id: "sre", pickable: true, available: true },
  { id: "generate-query", pickable: true, available: false, reason: "role" },
];

function withAgents(roster: CapabilityAgent[] = ROSTER) {
  fake.current = fakeAssistant("available", { agents: roster });
  const { store } = fake.current;
  const sid = store.createSession({
    origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
  });
  store.state.shell.activeSid = sid;
  return { store, sid };
}

const fakeActiveSid = (): string | null => fake.current?.store.state.shell.activeSid ?? null;

const agentRows = (wrapper: {
  findAll(q: string): { attributes(n: string): string | undefined }[];
}) =>
  wrapper
    .findAll('[data-test="assistant-mention-agent"]')
    .map((row) => row.attributes("data-agent"));

describe("AssistantMentionMenu: Agents group (MULTI-AGENT-02)", () => {
  it("leads with Agents, filters by name prefix and id, and highlights the match", async () => {
    withAgents();
    const { wrapper } = await open();
    expect(wrapper.findAll('[role="group"]')[0].attributes("data-test")).toBe(
      "assistant-mention-group-agents",
    );
    expect(agentRows(wrapper)).toEqual(["o2-ai", "sre", "generate-query"]);
    for (const query of ["sre", `${brandNames.autoInvestigate}`]) {
      await wrapper.setProps({ query });
      expect(agentRows(wrapper)).toEqual(["sre"]);
      expect(wrapper.vm.current()?.agent).toBe("sre");
    }
  });

  it("says a policy every agent shares once in the header, and lists agents by name only (K10)", async () => {
    withAgents([
      { id: "o2-ai", pickable: true, available: true, readOnly: true },
      { id: "sre", pickable: true, available: true, readOnly: true },
      { id: "generate-query", pickable: true, available: true, readOnly: true },
    ]);
    const { wrapper } = await open();
    const group = wrapper.get('[data-test="assistant-mention-group-agents"]');
    const note = group.get('[data-test="assistant-mention-group-note"]');
    expect(note.text()).toBe("Read-only");
    expect(group.attributes("aria-describedby")).toBe(note.attributes("id"));
    expect(group.find('[data-test="assistant-mention-group-count"]').exists()).toBe(false);
    const clauses = group
      .findAll('[data-test="assistant-mention-agent-clause"]')
      .map((c) => c.text());
    expect(clauses).toEqual([]);
  });

  it("never words a policy or a purpose for agents that are not read-only", async () => {
    withAgents([
      { id: "o2-ai", pickable: true, available: true },
      { id: "sre", pickable: true, available: true },
    ]);
    const { wrapper } = await open();
    const group = wrapper.get('[data-test="assistant-mention-group-agents"]');
    expect(group.find('[data-test="assistant-mention-group-note"]').exists()).toBe(false);
    expect(
      group.findAll('[data-test="assistant-mention-agent-clause"]').map((c) => c.text()),
    ).toEqual([]);
  });

  it("renders no group for one agent or without a roster", async () => {
    withAgents([ROSTER[0]]);
    const one = await open();
    expect(one.wrapper.find('[data-test="assistant-mention-group-agents"]').exists()).toBe(false);
    fake.current = fakeAssistant("available");
    const none = await open();
    expect(none.wrapper.find('[data-test="assistant-mention-group-agents"]').exists()).toBe(false);
  });

  it("lists no agents with hideAgents, so Home's menu holds context only", async () => {
    withAgents();
    const { wrapper } = await open("sre");
    await wrapper.setProps({ hideAgents: true });
    expect(wrapper.find('[data-test="assistant-mention-group-agents"]').exists()).toBe(false);
    expect(agentRows(wrapper)).toEqual([]);
    await wrapper.setProps({ query: "" });
    expect(wrapper.findAll('[role="group"]')[0].attributes("data-test")).toBe(
      "assistant-mention-group-streams",
    );
    expect(wrapper.vm.current()?.agent).toBeUndefined();
  });

  it("hands a pick to the composer, sets the agent and speaks once, with no chip", async () => {
    const { store, sid } = withAgents();
    const { wrapper } = await open("sre");
    wrapper.vm.choose(wrapper.vm.current()!);
    const [picked] = wrapper.emitted("select")![0] as [MentionOption];
    expect(picked.chip).toBeUndefined();
    expect(store.state.sessions[sid].agentId).toBe("sre");
    expect(composerUi(sid).status?.text).toBe(`${brandNames.autoInvestigate} will answer.`);
  });

  it("sets the agent of the chat it was typed in, not the active sidebar chat", async () => {
    const { store, sid: sidebar } = withAgents();
    const floating = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "window" },
      detached: true,
    });
    expect(store.state.shell.activeSid).toBe(sidebar);
    const { wrapper } = await open("sre", floating);
    wrapper.vm.choose(wrapper.vm.current()!);
    expect(store.state.sessions[floating].agentId).toBe("sre");
    expect(store.state.sessions[sidebar].agentId).toBeUndefined();
    expect(composerUi(floating).status?.text).toBe(`${brandNames.autoInvestigate} will answer.`);
    const disabled = await open("query", floating);
    disabled.wrapper.vm.choose(disabled.wrapper.vm.current()!);
    expect(composerUi(floating).status?.text).toBe("Not available · Ask an admin");
  });

  it("draws a disabled agent muted with its own glyph, never a lock, and names its reason", async () => {
    withAgents();
    const { wrapper } = await open("query");
    const row = wrapper.get('[data-agent="generate-query"]');
    expect(row.classes()).toContain("cursor-not-allowed");
    expect(row.find('[data-test="assistant-mention-agent-clause"]').exists()).toBe(false);
    expect(row.attributes("aria-label")).toContain("Not available");
    expect(wrapper.html()).not.toContain('name="lock"');
  });

  it("keeps a disabled agent reachable: Enter reads the reason and chooses nothing", async () => {
    const { store, sid } = withAgents();
    const { wrapper } = await open("query");
    const row = wrapper.vm.current()!;
    expect(row.agent).toBe("generate-query");
    expect(row.disabled).toBe(true);
    wrapper.vm.choose(row);
    expect(wrapper.emitted("select")).toBeUndefined();
    expect(store.state.sessions[sid].agentId).toBeUndefined();
    expect(composerUi(sid).status?.text).toBe("Not available · Ask an admin");
  });
});

describe("AssistantMentionMenu", () => {
  it("lists every kind for a bare @ through one resources search with an empty query", async () => {
    const { options } = await open();
    expect(resources.search).toHaveBeenCalledTimes(1);
    expect(vi.mocked(resources.search).mock.calls[0][0]).toBe(ORG);
    expect(lastParams()).toEqual({
      q: "",
      types: ["stream", "dashboard", "alert", "pipeline"],
      limit: 20,
    });
    const kinds = new Set(options().map((o) => o.dataset.kind));
    expect([...kinds]).toEqual(["stream", "panel", "alert"]);
  });

  it("never offers streams O2 writes itself and finds a name by any of its parts (BUG-015)", async () => {
    const { wrapper } = await open("", null, [
      stream("_o2_alert_calibration_digests"),
      stream("_anomalies"),
      stream("triggers"),
      stream("traces_service_graph_edges", "traces"),
      stream("_rumdata"),
      stream("cart_api_errors"),
    ]);
    const streamLabels = () =>
      wrapper
        .findAll('[data-test="assistant-mention-option"][data-kind="stream"]')
        .map((option) => option.text());
    expect(streamLabels().join(" ")).not.toMatch(/_o2_|_anomalies|triggers|traces_service_graph_/);
    expect(streamLabels().join(" ")).toContain("_rumdata");
    for (const query of ["errors", "cart err", "cart-err", "cart_api.err"]) {
      await wrapper.setProps({ query });
      expect(streamLabels()).toEqual([expect.stringContaining("cart_api_errors")]);
      await settle();
      expect(streamLabels()).toEqual([expect.stringContaining("cart_api_errors")]);
    }
    expect(lastParams()?.q).toBe("cart api err");
    await wrapper.setProps({ query: "digests" });
    await settle();
    expect(streamLabels()).toEqual([]);
  });

  it("debounces keystrokes into one search and narrows the held answer meanwhile", async () => {
    const { wrapper, options } = await open();
    await wrapper.setProps({ query: "c" });
    await wrapper.setProps({ query: "ch" });
    await wrapper.setProps({ query: "che" });
    const narrowed = ["stream", "panel", "alert"];
    expect(resources.search).toHaveBeenCalledTimes(1);
    expect(options().map((o) => o.dataset.kind)).toEqual(narrowed);
    await settle();
    expect(resources.search).toHaveBeenCalledTimes(2);
    expect(lastParams()?.q).toBe("che");
    expect(options().map((o) => o.dataset.kind)).toEqual(narrowed);
  });

  it("cancels the search in flight when the query changes", async () => {
    seed();
    let answer!: (value: unknown) => void;
    vi.mocked(resources.search).mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve)) as never,
    );
    const wrapper = mountMenu("che");
    await settle();
    const signal = vi.mocked(resources.search).mock.calls[0][2];
    await wrapper.setProps({ query: "slo" });
    expect(signal?.aborted).toBe(true);
    answer({ hits: [stream("checkout")], sources: [], took_ms: 1 });
    await settle();
    expect(lastParams()?.q).toBe("slo");
    const labels = [...document.body.querySelectorAll('[data-test="assistant-mention-option"]')];
    expect(labels.map((o) => o.textContent)).toEqual([expect.stringContaining("Payments SLOs")]);
  });

  it("sends no search for a query longer than the server accepts", async () => {
    const { wrapper } = await open("😀".repeat(MAX_MENTION_QUERY));
    expect(lastParams()?.q).toBe("😀".repeat(MAX_MENTION_QUERY));
    await wrapper.setProps({ query: "😀".repeat(MAX_MENTION_QUERY + 1) });
    await settle();
    expect(resources.search).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[aria-busy="true"]')).toBeNull();
    expect((wrapper.vm as unknown as { empty: boolean }).empty).toBe(true);
  });

  it("builds each chip from the hit's route_ref with the ids the wire reads (CT-05 AC 3, 12)", async () => {
    const { wrapper, options } = await open("", null, [
      stream("checkout", "traces"),
      dashboard("d1", "Checkout"),
      alert("a1", "checkout-latency"),
      pipeline("p1", "checkout-ingest"),
    ]);
    await wrapper.setProps({ query: "checkout" });
    await settle();
    for (const node of options()) node.click();
    const chips = (wrapper.emitted("select") as [MentionOption][]).map(([o]) => o.chip!);
    const common = { org: ORG };
    expect(
      chips.map(({ id, kind, ref, provenance, sent }) => ({ id, kind, ref, provenance, sent })),
    ).toEqual([
      {
        id: "mention:stream:traces:checkout",
        kind: "stream",
        ref: {
          type: "stream",
          ...common,
          id: "checkout",
          stream: "checkout",
          streamType: "traces",
        },
        provenance: "mention",
        sent: "whitelist",
      },
      {
        id: "mention:panel:d1",
        kind: "panel",
        ref: { type: "dashboard", ...common, id: "d1" },
        provenance: "mention",
        sent: "whitelist",
      },
      {
        id: "mention:alert:a1",
        kind: "alert",
        ref: { type: "alert", ...common, id: "a1" },
        provenance: "mention",
        sent: "whitelist",
      },
      {
        id: "mention:pipeline_node:p1",
        kind: "pipeline_node",
        ref: { type: "pipeline_node", ...common, id: "p1" },
        provenance: "mention",
        sent: "whitelist",
      },
    ]);
  });

  it("shows a still-indexing kind as loading and asks only that kind again each second", async () => {
    seed();
    catalog.sources = { alert: { status: "partial", has_more: null, reason: "loading" } };
    const wrapper = mountMenu();
    await settle();
    const group = () => document.body.querySelector('[data-test="assistant-mention-group-alerts"]');
    expect(group()?.getAttribute("aria-busy")).toBe("true");
    expect((wrapper.vm as unknown as { loading: boolean }).loading).toBe(true);
    catalog.sources = {};
    await new Promise((resolve) => setTimeout(resolve, 1_010));
    await flushPromises();
    expect(lastParams()?.types).toEqual(["alert"]);
    expect(group()?.getAttribute("aria-busy")).toBeNull();
    expect(group()?.textContent).toContain("checkout-latency");
    expect((wrapper.vm as unknown as { loading: boolean }).loading).toBe(false);
  });

  it("lists nothing, and no error, for a kind the user may not read", async () => {
    seed();
    catalog.sources = {
      dashboard: { status: "unavailable", has_more: null, reason: "permission_denied" },
      alert: { status: "unavailable", has_more: null, reason: "disabled" },
    };
    mountMenu();
    await settle();
    const groups = [...document.body.querySelectorAll('[role="group"]')].map((g) =>
      g.getAttribute("aria-label"),
    );
    expect(groups).toEqual(["Streams"]);
    expect(document.body.querySelector('[data-test="assistant-mention-retry"]')).toBeNull();
  });

  it("offers Retry for a kind that answered incompletely, and asks only that kind again", async () => {
    seed();
    catalog.sources = {
      alert: { status: "unavailable", has_more: null, reason: "source_unavailable" },
    };
    const wrapper = mountMenu();
    await settle();
    const retry = document.body.querySelector<HTMLElement>('[data-test="assistant-mention-retry"]');
    expect(retry?.textContent).toContain("alerts");
    expect((wrapper.vm as unknown as { empty: boolean }).empty).toBe(false);
    catalog.sources = {};
    retry!.click();
    await flushPromises();
    expect(lastParams()?.types).toEqual(["alert"]);
    expect(document.body.querySelector('[data-test="assistant-mention-retry"]')).toBeNull();
    expect(
      document.body.querySelector('[data-test="assistant-mention-group-alerts"]')?.textContent,
    ).toContain("checkout-latency");
  });

  it("offers Retry when the search fails, and searches again on it (CT-05 AC 11)", async () => {
    seed();
    catalog.fail = new Error("offline");
    const wrapper = mountMenu();
    await settle();
    const retry = document.body.querySelector<HTMLElement>('[data-test="assistant-mention-retry"]');
    expect(retry?.textContent).toContain("streams");
    expect((wrapper.vm as unknown as { empty: boolean }).empty).toBe(false);
    catalog.fail = null;
    retry!.click();
    await flushPromises();
    expect(resources.search).toHaveBeenCalledTimes(2);
    expect(wrapper.findAll('[data-test="assistant-mention-option"]').length).toBeGreaterThan(0);
  });

  it("scrolls the active row into view as the arrows move it", async () => {
    const { wrapper, options } = await open();
    const scrolled: string[] = [];
    HTMLElement.prototype.scrollIntoView ??= () => {};
    const spy = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (
      this: HTMLElement,
      arg?: boolean | ScrollIntoViewOptions,
    ) {
      expect(arg).toEqual({ block: "nearest" });
      scrolled.push(this.id);
    });
    wrapper.vm.move(1);
    await flushPromises();
    expect(scrolled.at(-1)).toBe(options()[1].id);
    wrapper.vm.move(-2);
    await flushPromises();
    expect(scrolled.at(-1)).toBe(wrapper.vm.activeId);
    HTMLElement.prototype.scrollTo ??= () => {};
    const top = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(() => {});
    wrapper.vm.move(1);
    await flushPromises();
    expect(top).toHaveBeenCalledWith({ top: 0 });
    expect(top.mock.contexts[0]).toBe(wrapper.get('[data-test="assistant-mention-panel"]').element);
    top.mockRestore();
    spy.mockRestore();
  });

  it("lists the groups as a listbox with the first option active, and no time group (CT-05 AC 1, 9)", async () => {
    const { wrapper, options } = await open();
    const listbox = document.body.querySelector('[data-test="assistant-mention-menu"]')!;
    expect(listbox.getAttribute("role")).toBe("listbox");
    expect(listbox.id).toBe("lb");
    const groups = [...document.body.querySelectorAll('[role="group"]')].map((g) =>
      g.getAttribute("aria-label"),
    );
    expect(groups).toEqual(["Streams", "Dashboards", "Alerts"]);
    expect(options()[0].getAttribute("aria-selected")).toBe("true");
    expect((wrapper.vm as unknown as { activeId: string }).activeId).toBe(options()[0].id);
    expect(options()[0].getAttribute("aria-label")).toContain("Streams, ");
  });

  it("names two streams of one name apart by their type", async () => {
    const { options } = await open("checkout", null, [
      stream("checkout"),
      stream("checkout", "traces"),
    ]);
    const names = options()
      .filter((row) => row.dataset.kind === "stream")
      .map((row) => row.getAttribute("aria-label"));
    expect(names).toEqual(["Streams, checkout, logs", "Streams, checkout, traces"]);
  });

  it("marks every option with its kind's glyph and its type, and keeps Show all as plain link text", async () => {
    const { options } = await open();
    for (const row of options())
      expect(row.querySelector('[data-test="assistant-mention-glyph"]')).not.toBeNull();
    const stream = options().find((o) => o.dataset.kind === "stream")!;
    expect(stream.textContent).toContain("logs");
    const more = document.body.querySelector<HTMLElement>('[data-test="assistant-mention-more"]')!;
    expect(more.querySelector('[data-test="assistant-mention-glyph"]')).toBeNull();
    expect(more.className).toContain("text-text-link");
    const groups = [...document.body.querySelectorAll<HTMLElement>('[role="group"]')];
    expect(groups.some((g) => g.className.includes("border-t"))).toBe(false);
  });

  it("filters across groups, a query showing more per group, with Show all (CT-05 AC 2)", async () => {
    const first = await open("che");
    expect(first.options().map((o) => o.textContent?.trim().split("\n")[0].trim())).toEqual([
      expect.stringContaining("checkout"),
      expect.stringContaining("Checkout"),
      expect.stringContaining("checkout-latency"),
    ]);
    first.wrapper.unmount();
    const all = await open("stream");
    expect(all.options().filter((o) => o.dataset.kind === "stream")).toHaveLength(
      MENTION_SEARCH_LIMIT,
    );
    expect(
      document.body.querySelector('[data-test="assistant-mention-more"]')?.textContent,
    ).toContain("Show all");
    all.wrapper.unmount();
    const plain = await open();
    expect(plain.options().filter((o) => o.dataset.kind === "stream")).toHaveLength(
      MENTION_GROUP_LIMIT,
    );
  });

  it("shows pipelines only for a typed mention", async () => {
    const { wrapper } = await open();
    expect(wrapper.find('[data-test="assistant-mention-group-pipelines"]').exists()).toBe(false);
    await wrapper.setProps({ query: "ingest" });
    await settle();
    expect(wrapper.find('[data-test="assistant-mention-group-pipelines"]').exists()).toBe(true);
  });

  it("counts a kind the server holds more of with a +, and Show all asks for up to 100", async () => {
    const many = Array.from({ length: 25 }, (_, i) => stream(`s-${String(i).padStart(2, "0")}`));
    const { wrapper, options } = await open("", null, many);
    const count = () =>
      wrapper
        .get('[data-test="assistant-mention-group-streams"]')
        .get('[data-test="assistant-mention-group-count"]');
    expect(count().text()).toBe("20+");
    (wrapper.vm as unknown as { choose(o: unknown): void }).choose({
      id: "more:streams",
      action: "more",
      groupId: "streams",
      kind: "field",
      label: "Show all",
    });
    await settle();
    expect(lastParams()?.limit).toBe(100);
    expect(options()).toHaveLength(25);
    expect(count().text()).toBe("25");
  });

  it("M2: gives streams whose names differ only by punctuation distinct option ids", async () => {
    const { wrapper } = await open("app", null, [stream("app.log"), stream("app_log")]);
    const ids = wrapper
      .findAll('[data-test="assistant-mention-option"][data-kind="stream"]')
      .map((row) => row.attributes("id"));
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("emits the chosen chip with the ids the wire reads (CT-05 AC 3, 12)", async () => {
    const { wrapper, options } = await open("che");
    options()[2].click();
    const [[option]] = wrapper.emitted("select") as [[{ chip: { ref: unknown; kind: string } }]];
    expect(option.chip).toMatchObject({
      kind: "alert",
      short: "checkout-latency",
      ref: { type: "alert", id: "a1", org: ORG },
      provenance: "mention",
    });
  });

  it("gives each mentioned object its name, never its id, as the phone text (F12)", async () => {
    const { wrapper, options } = await open();
    for (const node of options()) node.click();
    const picked = (wrapper.emitted("select") as [{ chip?: ContextChip }][])
      .map(([option]) => option.chip)
      .filter((chip): chip is ContextChip => !!chip);
    expect(picked.length).toBeGreaterThan(3);
    for (const chip of picked) {
      expect(["a1", "d1", "p1"]).not.toContain(chip.short);
      if (chip.short) expect(chip.label).toContain(chip.short);
    }
    expect(picked.find((chip) => chip.kind === "panel")?.short).toBe("Checkout");
    expect(picked.find((chip) => chip.kind === "alert")?.short).toBe("checkout-latency");
  });

  it("moves the highlight from the textbox and hands Enter the current option", async () => {
    const { wrapper } = await open();
    const vm = wrapper.vm as unknown as { move(d: number): void; current(): { id: string } | null };
    vm.move(1);
    expect(vm.current()?.id).toMatch(/^mention:stream:/);
    vm.move(-2);
    expect(vm.current()).not.toBeNull();
  });

  it("says nothing matches and has nothing for Enter (CT-05 AC 5)", async () => {
    const { wrapper } = await open("zzz");
    expect(
      document.body.querySelector('[data-test="assistant-mention-empty"]')?.textContent,
    ).toContain('Nothing matches "zzz"');
    expect((wrapper.vm as unknown as { current(): unknown }).current()).toBeNull();
  });

  it("renders in place above the textbox, with 2.75 rem rows below md and on touch (CT-05 AC 10)", async () => {
    const { wrapper, options } = await open();
    expect(wrapper.get('[data-test="assistant-mention-panel"]').attributes("data-dd-privacy")).toBe(
      "mask",
    );
    expect(options()[0].className).toContain("max-md:min-h-11");
    expect(options()[0].className).toContain("pointer-coarse:min-h-11");
  });

  it("puts Show all and Retry in the arrow cycle, acted on by Enter (CT-05 AC 2, 11)", async () => {
    const { wrapper } = await open("stream");
    const vm = wrapper.vm as unknown as {
      move(d: number): void;
      current(): { action?: string } | null;
      choose(o: unknown): void;
    };
    vm.move(-1);
    expect(vm.current()?.action).toBe("more");
    vm.choose(vm.current());
    await settle();
    expect(
      document.body.querySelectorAll('[data-test="assistant-mention-option"][data-kind="stream"]'),
    ).toHaveLength(9);
    expect(wrapper.emitted("select")).toBeUndefined();
  });

  it("drops the held answer when a later search fails, rather than showing it as current", async () => {
    const { wrapper, options } = await open();
    expect(options().length).toBeGreaterThan(0);
    catalog.fail = new Error("offline");
    await wrapper.setProps({ query: "che" });
    await settle();
    expect(options()).toEqual([]);
    expect(document.body.querySelector('[data-test="assistant-mention-retry"]')).not.toBeNull();
    catalog.fail = { response: { status: 403 } };
    await wrapper.setProps({ query: "chec" });
    await settle();
    expect(options()).toEqual([]);
    expect(document.body.querySelector('[data-test="assistant-mention-retry"]')).toBeNull();
  });

  it("keeps the highlighted row when the server's answer re-ranks the held one", async () => {
    const { wrapper } = await open("", null, [stream("checkout-api"), stream("checkout")]);
    const vm = wrapper.vm as unknown as { move(d: number): void; current(): { id: string } | null };
    vm.move(1);
    expect(vm.current()?.id).toBe("mention:stream:logs:checkout-api");
    catalog.hits = [stream("checkout-api"), stream("checkout"), stream("checkout-a")];
    await (wrapper.vm as unknown as { choose(o: unknown): void }).choose({
      id: "more:streams",
      action: "more",
      groupId: "streams",
      kind: "field",
      label: "Show all",
    });
    await settle();
    expect(vm.current()?.id).toBe("mention:stream:logs:checkout-api");
  });
});
