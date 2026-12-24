import { mount, flushPromises } from "@vue/test-utils";
import { createRouter, createMemoryHistory } from "vue-router";
import { defineComponent, h } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import { queryClient } from "@/composables/query/queryClient";
import { raw } from "@/types/i18n";
import resources from "@/services/resources";
import common from "@/services/common";
import template from "@/services/alert_templates";
import type { ResourceSearchResponse } from "@/ts/interfaces/resources";
import config from "@/aws-exports";
import { templatesQuery } from "@/services/alert_templates.queries";
import { fullConfigLoad } from "@/composables/useFullConfigLoad";
import CommandPalette from "./CommandPalette.vue";
import enUS from "@/locales/languages/en-US.json";

vi.mock("@/services/resources", () => ({ default: { search: vi.fn() } }));
vi.mock("@/services/common", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/common")>();
  return { ...actual, default: { ...actual.default, list_Folders: vi.fn() } };
});
vi.mock("@/services/alert_templates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/alert_templates")>();
  return { ...actual, default: { ...actual.default, list: vi.fn() } };
});
// Whether the user has the assistant; the composable's own rule is pinned in its spec.
const autobot = vi.hoisted(() => ({ available: true, open: vi.fn() }));
vi.mock("@/composables/useAutobotAvailable", async () => {
  const { computed, reactive } = await import("vue");
  const state = reactive(autobot);
  return { useAutobotAvailable: () => computed(() => state.available) };
});
vi.mock("@/composables/useHomeAiTab", async () => {
  const { computed, reactive } = await import("vue");
  const state = reactive(autobot);
  return {
    useHomeAiTab: () => computed(() => ({ visible: state.available, locked: false })),
  };
});
vi.mock("@/composables/assistant", () => ({ openAssistant: autobot.open }));
const orgSwitch = vi.hoisted(() => ({ confirmed: vi.fn() }));
vi.mock("@/utils/organizationSwitch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/organizationSwitch")>()),
  switchOrganizationConfirmed: orgSwitch.confirmed,
}));
// The trial's own rule is pinned in its spec; here the palette only has to ask it.
const trial = vi.hoisted(() => ({ blocked: new Set<string>() }));
vi.mock("@/composables/useTrialPaywall", () => ({
  useTrialPaywall: () => ({
    isPaywalled: (to: { name?: string }) => trial.blocked.has(String(to.name)),
  }),
}));
const recents = vi.hoisted(() => ({ items: [] as unknown[] }));
vi.mock("./useRecentlyViewed", async (importOriginal) => {
  const { computed, ref } = await import("vue");
  return {
    ...(await importOriginal<typeof import("./useRecentlyViewed")>()),
    useRecentlyViewed: () => ({
      items: computed(() => recents.items),
      storageFailed: ref(false),
      clear: vi.fn(),
    }),
  };
});
const wrappers: ReturnType<typeof mount>[] = [];
const result: ResourceSearchResponse = {
  hits: Array.from({ length: 6 }, (_, i) => ({
    type: "function",
    id: `payment${i}`,
    name: `payment ${i}`,
    route_ref: { function_name: `payment${i}` },
  })),
  sources: [{ type: "function", status: "complete", has_more: true }],
  took_ms: 1,
};
const resourceRouteNames = [
  "logs",
  "metrics",
  "traces",
  "dashboards",
  "alertList",
  "pipelines",
  "synthetics",
  "users",
  "serviceAccounts",
  "functionList",
];
async function setup(routeNames = resourceRouteNames) {
  const view = defineComponent({ setup: () => () => h("div") });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      ...routeNames.map((name) => ({
        path: name === "functionList" ? "/functions" : `/${name}`,
        name,
        component: view,
      })),
      { path: "/", name: "home", component: view },
      { path: "/dashboards/view", name: "viewDashboard", component: view },
    ],
  });
  await router.push("/");
  await router.isReady();
  const wrapper = mount(CommandPalette, {
    attachTo: document.body,
    props: {
      open: true,
      flat: true,
      links: [{ name: "functionList", title: raw("Functions"), icon: "code", link: "/functions" }],
    },
    global: { plugins: [store, i18n, router] },
  });
  wrappers.push(wrapper);
  await flushPromises();
  return { wrapper, router };
}
const typeChip = (kind: string) =>
  document.querySelector<HTMLElement>(`[data-test="command-type-${kind}"]`)!;
const activeOption = () =>
  document.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
const key = (target: Element, key: string, init: KeyboardEventInit = {}) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
async function search(q: string) {
  const input = document.querySelector<HTMLInputElement>("input")!;
  input.value = q;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await flushPromises();
  await vi.advanceTimersByTimeAsync(200);
  await flushPromises();
  return input;
}
beforeEach(() => {
  vi.useFakeTimers();
  Element.prototype.scrollIntoView = vi.fn();
  store.state.zoConfig.synthetics_enabled = true;
  store.state.zoConfig.features = {};
  store.state.selectedOrganization.identifier = "acme";
  fullConfigLoad.loadedOrg = "acme";
  fullConfigLoad.failedOrg = "";
  store.state.userInfo = { ...store.state.userInfo, email: "alice@example.invalid" };
  vi.mocked(resources.search).mockResolvedValue(result);
  vi.mocked(common.list_Folders).mockResolvedValue({ data: { list: [] } });
  vi.mocked(template.list).mockResolvedValue({ data: [{ name: "default" }] } as never);
  autobot.available = true;
  trial.blocked.clear();
  recents.items = [];
});
afterEach(() => {
  wrappers.splice(0).forEach((w) => w.unmount());
  vi.useRealTimers();
  vi.clearAllMocks();
  document.body.innerHTML = "";
});
describe("Command K palette", () => {
  it("keeps license-locked pages discoverable without advertising creation", async () => {
    const { wrapper } = await setup();
    store.state.zoConfig.features = { pipelines: "locked" };
    await wrapper.setProps({
      flat: false,
      links: [
        { name: "pipeline", title: raw("Pipelines"), icon: "account-tree", link: "/pipeline" },
        {
          name: "functionList",
          title: raw("Functions"),
          icon: "code",
          link: "/functions",
          licenseLocked: true,
        },
      ],
    });
    await flushPromises();
    expect(document.querySelector('[data-test="command-entry-pipelines:"]')).not.toBeNull();
    expect(document.querySelector('[data-test="command-entry-create:pipeline"]')).toBeNull();
    expect(document.querySelector('[data-test="command-entry-functionList:"]')).not.toBeNull();
    expect(document.querySelector('[data-test="command-entry-create:function"]')).toBeNull();
  });

  it("renders All, then every enabled resource type as a filter chip in order", async () => {
    await setup();
    expect(
      [...document.querySelectorAll('[data-test^="command-type-"]')].map((element) =>
        element.getAttribute("data-test"),
      ),
    ).toEqual(
      [
        "all",
        "stream",
        "dashboard",
        "alert",
        "pipeline",
        "function",
        "synthetic",
        "user",
        "service_account",
      ].map((kind) => `command-type-${kind}`),
    );
    expect(typeChip("all").getAttribute("aria-pressed")).toBe("true");
  });
  it("draws All as selected at first open, after a query, after unpicking and after reopening", async () => {
    const { wrapper } = await setup();
    const drawn = (kind: string) => typeChip(kind).classList.contains("border-accent");
    const lit = () => ({ all: drawn("all"), function: drawn("function") });
    expect(typeChip("all").getAttribute("aria-pressed")).toBe("true");
    expect(lit()).toEqual({ all: true, function: false });
    await search("payment");
    expect(lit()).toEqual({ all: true, function: false });
    typeChip("function").click();
    await flushPromises();
    expect(lit()).toEqual({ all: false, function: true });
    typeChip("function").click();
    await flushPromises();
    expect(lit()).toEqual({ all: true, function: false });
    typeChip("function").click();
    await flushPromises();
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(lit()).toEqual({ all: true, function: false });
  });
  it("shows match counts on the chips only once there is a query", async () => {
    await setup();
    expect(typeChip("function").querySelector('[data-test="o-stat-card-value"]')).toBeNull();
    await search("payment");
    expect(typeChip("function").textContent).toContain("6+");
    expect(typeChip("dashboard").textContent).toContain("—");
    expect(typeChip("all").textContent).toContain("6+");
  });
  it("filters the loaded results by several types without a new request, and back to every type", async () => {
    await setup();
    await search("payment");
    const calls = vi.mocked(resources.search).mock.calls.length;
    const total = typeChip("all").textContent;
    vi.advanceTimersByTime(1);
    typeChip("function").click();
    await flushPromises();
    typeChip("dashboard").click();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    expect(vi.mocked(resources.search).mock.calls).toHaveLength(calls);
    expect(document.querySelector('[data-test="command-entry-functionList:"]')).toBeNull();
    expect(typeChip("function").getAttribute("aria-pressed")).toBe("true");
    expect(typeChip("dashboard").getAttribute("aria-pressed")).toBe("true");
    expect(typeChip("all").getAttribute("aria-pressed")).toBe("false");
    expect(typeChip("all").textContent).toBe(total);
    expect(document.querySelectorAll('[data-test^="command-entry-function:"]')).toHaveLength(6);
    typeChip("all").click();
    await flushPromises();
    expect(typeChip("all").getAttribute("aria-pressed")).toBe("true");
    expect(typeChip("function").getAttribute("aria-pressed")).toBe("false");
    expect(vi.mocked(resources.search).mock.calls).toHaveLength(calls);
  });
  it("moves focus between type chips with the arrow keys without changing the filter, and ↑ returns to the search", async () => {
    await setup();
    const input = await search("payment");
    typeChip("all").focus();
    key(typeChip("all"), "ArrowRight");
    await flushPromises();
    expect(document.activeElement).toBe(typeChip("stream"));
    expect(typeChip("stream").getAttribute("aria-pressed")).toBe("false");
    expect(typeChip("all").getAttribute("aria-pressed")).toBe("true");
    expect(typeChip("all").getAttribute("tabindex")).toBe("-1");
    key(typeChip("stream"), "End");
    await flushPromises();
    expect(document.activeElement).toBe(typeChip("service_account"));
    key(typeChip("service_account"), "ArrowUp");
    await flushPromises();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("payment");
  });
  it("goes down from the chips into the results, and back up to the chips from the first row", async () => {
    await setup();
    const input = await search("payment");
    const results = document.querySelector<HTMLElement>('[data-test="command-palette-results"]')!;
    const first = activeOption();
    typeChip("all").focus();
    key(typeChip("all"), "ArrowDown");
    await flushPromises();
    expect(document.activeElement).toBe(results);
    expect(results.getAttribute("aria-activedescendant")).toBe(first?.id);
    key(results, "ArrowDown");
    await flushPromises();
    expect(activeOption()).not.toBe(first);
    expect(results.getAttribute("aria-activedescendant")).toBe(activeOption()?.id);
    key(results, "ArrowUp");
    await flushPromises();
    expect(activeOption()).toBe(first);
    key(results, "ArrowUp");
    await flushPromises();
    expect(document.activeElement).toBe(typeChip("all"));
    key(typeChip("all"), "ArrowDown");
    await flushPromises();
    key(results, "x");
    await flushPromises();
    expect(document.activeElement).toBe(input);
  });
  it("opens the highlighted result with Enter from the focused results", async () => {
    const { router } = await setup();
    await search("payment");
    const results = document.querySelector<HTMLElement>('[data-test="command-palette-results"]')!;
    typeChip("all").focus();
    key(typeChip("all"), "ArrowDown");
    await flushPromises();
    const href = activeOption()?.getAttribute("href");
    key(results, "Enter");
    await flushPromises();
    expect(href).toContain("org_identifier=acme");
    expect(router.currentRoute.value.fullPath).toBe(href!.replace(/^\/web/, ""));
  });
  it("drops the latest type pick with each Backspace in an empty search", async () => {
    await setup();
    vi.advanceTimersByTime(1);
    typeChip("function").click();
    await flushPromises();
    typeChip("dashboard").click();
    await flushPromises();
    const input = document.querySelector<HTMLInputElement>("input")!;
    key(input, "Backspace");
    await flushPromises();
    expect(typeChip("dashboard").getAttribute("aria-pressed")).toBe("false");
    expect(typeChip("function").getAttribute("aria-pressed")).toBe("true");
    key(input, "Backspace");
    await flushPromises();
    expect(typeChip("all").getAttribute("aria-pressed")).toBe("true");
  });
  it("preserves the selected resource identity when a preceding group arrives", async () => {
    vi.mocked(resources.search)
      .mockResolvedValueOnce(result)
      .mockResolvedValue({
        ...result,
        hits: [
          {
            type: "dashboard",
            id: "d",
            name: "payment dashboard",
            route_ref: { dashboard_id: "d", folder_id: "default" },
          },
          ...result.hits,
        ],
        sources: [{ type: "dashboard", status: "complete", has_more: false }, ...result.sources],
      });
    await setup();
    const input = await search("payment");
    vi.useRealTimers();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await flushPromises();
    const selected = input.getAttribute("aria-activedescendant");
    await queryClient.invalidateQueries({ queryKey: ["org", "acme", "resource-search"] });
    await flushPromises();
    expect(input.getAttribute("aria-activedescendant")).toBe(selected);
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain(
      "payment 1",
    );
  });

  it("moves the selection only on real pointer motion, not when rows slide under the pointer", async () => {
    await setup();
    const input = await search("payment");
    const target = document.querySelector<HTMLElement>(
      '[data-test="command-entry-function:payment2"]',
    )!;
    const selected = input.getAttribute("aria-activedescendant");
    expect(selected).not.toBe(target.id);
    target.dispatchEvent(new MouseEvent("mouseenter"));
    await flushPromises();
    expect(input.getAttribute("aria-activedescendant")).toBe(selected);
    target.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    await flushPromises();
    expect(input.getAttribute("aria-activedescendant")).toBe(target.id);
  });

  it("opens on local pages without a request, navigates options and restores the opener", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const { wrapper } = await setup();
    const input = document.querySelector<HTMLInputElement>("input")!;
    expect(document.activeElement).toBe(input);
    expect(resources.search).not.toHaveBeenCalled();
    expect(document.querySelector('[data-test="command-entry-functionList:"]')).not.toBeNull();
    vi.useRealTimers();
    const first = input.getAttribute("aria-activedescendant");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await flushPromises();
    expect(input.getAttribute("aria-activedescendant")).not.toBe(first);
    await wrapper.setProps({ open: false });
    await flushPromises();
    expect(document.activeElement).toBe(opener);
  });
  it("browses only the picked types while the search is empty", async () => {
    await setup();
    vi.advanceTimersByTime(1);
    typeChip("dashboard").click();
    await flushPromises();
    typeChip("function").click();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    expect(vi.mocked(resources.search).mock.calls.at(-1)?.[1]).toMatchObject({
      q: "",
      types: ["dashboard", "function"],
    });
  });
  it("holds placeholder rows where the first answer will land, so the list never empties", async () => {
    let answer!: (value: typeof result) => void;
    vi.mocked(resources.search).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await setup();
    await search("payment");
    expect(document.querySelector('[data-test="command-palette-searching"]')).not.toBeNull();
    answer(result);
    await flushPromises();
    expect(document.querySelector('[data-test="command-palette-searching"]')).toBeNull();
    expect(document.querySelectorAll('[data-test^="command-entry-function:"]')).toHaveLength(3);
  });
  it("keeps the last answer up between keystrokes, narrowed to the new text", async () => {
    await setup();
    await search("payment");
    vi.mocked(resources.search).mockReturnValueOnce(new Promise(() => {}));
    const input = document.querySelector<HTMLInputElement>("input")!;
    input.value = "payment 4";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPromises();
    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    expect(vi.mocked(resources.search).mock.calls.at(-1)?.[1]).toMatchObject({ q: "payment 4" });
    const held = [...document.querySelectorAll('[data-test^="command-entry-function:"]')];
    expect(held.map((row) => row.getAttribute("data-test"))).toEqual([
      "command-entry-function:payment4",
    ]);
    expect(document.querySelector('[data-test="command-palette-searching"]')).toBeNull();
  });
  it("shows placeholder rows when a later search leaves nothing visible", async () => {
    await setup();
    await search("payment");
    vi.mocked(resources.search).mockReturnValueOnce(new Promise(() => {}));
    await search("zzz");
    expect(document.querySelector('[data-test^="command-entry-function:"]')).toBeNull();
    expect(document.querySelector('[data-test="command-palette-searching"]')).not.toBeNull();
  });
  it("starts a reopened palette without the previous session's results", async () => {
    const { wrapper } = await setup();
    await search("payment");
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await flushPromises();
    vi.mocked(resources.search).mockReturnValueOnce(new Promise(() => {}));
    await search("payment 4");
    expect(document.querySelector('[data-test^="command-entry-function:"]')).toBeNull();
    expect(document.querySelector('[data-test="command-palette-searching"]')).not.toBeNull();
  });
  it("drops the held results once the next search fails", async () => {
    await setup();
    await search("payment");
    vi.mocked(resources.search).mockRejectedValue(new Error("offline"));
    await search("payment 4");
    await vi.advanceTimersByTimeAsync(5000);
    await flushPromises();
    expect(document.querySelector('[data-test="command-palette-retry"]')).not.toBeNull();
    expect(document.querySelector('[data-test^="command-entry-function:"]')).toBeNull();
  });
  it("shows no type chips when every resource type is hidden", async () => {
    await setup([]);
    expect(document.querySelector('[data-test="command-palette-types"]')).toBeNull();
    expect(document.querySelector('[data-test="command-type-all"]')).toBeNull();
  });
  it("keeps the browser's saved-entry suggestions off the search field", async () => {
    await setup();
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-controls="command-palette-results"]',
    );
    expect(input?.getAttribute("autocomplete")).toBe("off");
  });
  it("highlights the first result as soon as a search answers", async () => {
    await setup();
    await search("payment");
    expect(activeOption()?.getAttribute("data-test")).toBe("command-entry-function:payment0");
    await search("payment 2");
    expect(activeOption()?.getAttribute("data-test")).toBe("command-entry-function:payment0");
  });
  it("jumps between groups with Page Down and Page Up", async () => {
    vi.mocked(resources.search).mockResolvedValue({
      ...result,
      hits: [
        ...result.hits,
        {
          type: "dashboard",
          id: "d",
          name: "payment dashboard",
          route_ref: { dashboard_id: "d", folder_id: "default" },
        },
      ],
      sources: [{ type: "dashboard", status: "complete", has_more: false }, ...result.sources],
    });
    await setup();
    const input = await search("payment");
    expect(activeOption()?.getAttribute("data-test")).toBe("command-entry-dashboard:d");
    key(input, "PageDown");
    await flushPromises();
    expect(activeOption()?.getAttribute("data-test")).toBe("command-entry-function:payment0");
    key(input, "ArrowDown");
    key(input, "PageUp");
    await flushPromises();
    expect(activeOption()?.getAttribute("data-test")).toBe("command-entry-function:payment0");
    key(input, "PageUp");
    await flushPromises();
    expect(activeOption()?.getAttribute("data-test")).toBe("command-entry-dashboard:d");
  });
  it("opens the highlighted result in a new tab with Ctrl or Cmd and Enter", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { wrapper } = await setup();
    const input = await search("payment");
    key(input, "Enter", { ctrlKey: true });
    await flushPromises();
    expect(open).toHaveBeenCalledWith(activeOption()?.getAttribute("href"), "_blank", "noopener");
    expect(wrapper.emitted("update:open")).toBeUndefined();
  });
  it("previews three per type with no show more, leaving the type filter to see the rest", async () => {
    await setup();
    await search("payment");
    expect(document.querySelectorAll('[data-test^="command-entry-function:"]')).toHaveLength(3);
    expect(document.body.textContent).not.toContain("Show more");
  });
  it("lists every match of a selected type and says when more are left", async () => {
    await setup();
    await search("payment");
    vi.advanceTimersByTime(1);
    typeChip("function").click();
    await flushPromises();
    expect(document.querySelectorAll('[data-test^="command-entry-function:"]')).toHaveLength(6);
    expect(document.querySelector('[data-test="command-palette-capped"]')?.textContent).toContain(
      "first 6 matches",
    );
  });
  it("gives a failed search the whole footer for its retry, so the hints never wrap", async () => {
    await setup();
    expect(document.querySelector('[data-test="command-palette-hints"]')).not.toBeNull();
    vi.mocked(resources.search).mockRejectedValue(new Error("offline"));
    await search("payment");
    await vi.advanceTimersByTimeAsync(5000);
    await flushPromises();
    expect(document.querySelector('[data-test="command-palette-retry"]')).not.toBeNull();
    expect(document.querySelector('[data-test="command-palette-hints"]')).toBeNull();
  });
  it("keeps the key hints on a partial answer and offers Retry for the failed types", async () => {
    vi.mocked(resources.search).mockResolvedValue({
      hits: result.hits,
      sources: [
        { type: "function", status: "complete", has_more: false },
        { type: "dashboard", status: "unavailable", has_more: null, reason: "source_unavailable" },
      ],
      took_ms: 0,
    });
    await setup();
    await search("payment");
    expect(document.querySelector('[data-test="command-palette-hints"]')).not.toBeNull();
    const retry = document.querySelector<HTMLElement>('[data-test="command-palette-retry"]')!;
    expect(retry.textContent).toContain("Some results are unavailable");
    const calls = vi.mocked(resources.search).mock.calls.length;
    retry.click();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    expect(vi.mocked(resources.search).mock.calls.length).toBeGreaterThan(calls);
  });
  it("treats a denied source as settled, not as partial results to retry", async () => {
    vi.mocked(resources.search).mockResolvedValue({
      hits: [],
      sources: [
        { type: "function", status: "complete", has_more: false },
        { type: "user", status: "unavailable", has_more: null, reason: "permission_denied" },
      ],
      took_ms: 0,
    });
    await setup();
    await search("nothing");
    const text = document.body.textContent ?? "";
    expect(text).toContain("No matches");
    expect(text).not.toContain("Some results are unavailable");
    expect(text).not.toContain("This resource type is currently unavailable");
  });
  describe("a question nothing matches", () => {
    const noHits: ResourceSearchResponse = {
      hits: [],
      sources: [{ type: "function", status: "complete", has_more: false }],
      took_ms: 0,
    };
    const askRow = () =>
      document.querySelector<HTMLElement>('[data-test="command-entry-ask-autobot"]');

    it("offers to ask the assistant with the typed text, and Enter opens a new chat with it staged once the palette has closed", async () => {
      vi.mocked(resources.search).mockResolvedValue(noHits);
      const { wrapper } = await setup();
      const input = await search("why is checkout slow");
      expect(askRow()?.textContent?.trim()).toBe(`Ask ${enUS.brand.autobot}: why is checkout slow`);
      expect(activeOption()).toBe(askRow());
      expect(document.body.textContent).toContain("No matches");
      key(input, "Enter");
      await flushPromises();
      expect(wrapper.emitted("update:open")?.at(-1)).toEqual([false]);
      expect(autobot.open).not.toHaveBeenCalled();
      await wrapper.setProps({ open: false });
      await flushPromises();
      expect(autobot.open).toHaveBeenCalledWith({
        entryKind: "go_to_palette",
        entryVerb: "ask",
        objectKind: "none",
        intent: "stage",
        thread: "new",
        payload: { chips: [], text: "why is checkout slow" },
      });
    });

    it("asks from a click on the row too", async () => {
      vi.mocked(resources.search).mockResolvedValue(noHits);
      const { wrapper } = await setup();
      await search("  top errors today ");
      askRow()!.click();
      await wrapper.setProps({ open: false });
      await flushPromises();
      expect(autobot.open).toHaveBeenCalledWith(
        expect.objectContaining({ payload: { chips: [], text: "top errors today" } }),
      );
    });

    it("offers no Ask row to a user without the assistant", async () => {
      autobot.available = false;
      vi.mocked(resources.search).mockResolvedValue(noHits);
      await setup();
      await search("why is checkout slow");
      expect(askRow()).toBeNull();
      expect(document.body.textContent).toContain("No matches");
    });

    it("offers the Ask row beside matches for a question that does not open with how or why", async () => {
      await setup();
      for (const typed of [
        "is payment slow",
        "which payment failed",
        "should payment retry",
        "show me payment errors",
        "payment slow?",
      ]) {
        await search(typed);
        expect(
          document.querySelector('[data-test="command-entry-function:payment0"]'),
          typed,
        ).not.toBeNull();
        expect(askRow()?.textContent?.trim(), typed).toBe(`Ask ${enUS.brand.autobot}: ${typed}`);
      }
    });

    it("keeps short page searches that start with a question or request word as searches", async () => {
      await setup();
      for (const typed of ["is", "show", "list", "find", "show logs", "list users"]) {
        await search(typed);
        expect(askRow(), typed).toBeNull();
      }
    });

    it("offers no Ask row while something matches, or before anything is typed", async () => {
      await setup();
      expect(askRow()).toBeNull();
      await search("payment");
      expect(
        document.querySelector('[data-test="command-entry-function:payment0"]'),
      ).not.toBeNull();
      expect(askRow()).toBeNull();
    });
  });
  describe("a question addressed to the assistant's @ handle", () => {
    const handle = `@${enUS.brand.autobot}`;
    const askRow = () =>
      document.querySelector<HTMLElement>('[data-test="command-entry-ask-autobot"]');
    const options = () => document.querySelectorAll('[role="option"]');

    it("lists only the Ask row, searches nothing, and Enter stages the question in a new chat", async () => {
      const { wrapper } = await setup();
      const input = await search(`${handle.toLowerCase()}   why is checkout slow `);
      expect(askRow()?.textContent?.trim()).toBe(`Ask ${enUS.brand.autobot}: why is checkout slow`);
      expect(options()).toHaveLength(1);
      expect(activeOption()).toBe(askRow());
      expect(resources.search).not.toHaveBeenCalled();
      expect(document.body.textContent).not.toContain("No matches");
      key(input, "Enter");
      await wrapper.setProps({ open: false });
      await flushPromises();
      expect(autobot.open).toHaveBeenCalledWith({
        entryKind: "go_to_palette",
        entryVerb: "ask",
        objectKind: "none",
        intent: "stage",
        thread: "new",
        payload: { chips: [], text: "why is checkout slow" },
      });
    });

    it("offers the row while the handle is typed, and with no question it just opens the assistant", async () => {
      const { wrapper } = await setup();
      let input: HTMLInputElement | undefined;
      for (const partial of ["@", handle.slice(0, 4), handle]) {
        input = await search(partial);
        expect(askRow()?.textContent?.trim()).toBe(enUS.brand.askAutobot);
        expect(options()).toHaveLength(1);
        expect(activeOption()).toBe(askRow());
      }
      key(input!, "Enter");
      await wrapper.setProps({ open: false });
      await flushPromises();
      expect(autobot.open).toHaveBeenCalledWith({
        entryKind: "go_to_palette",
        entryVerb: "ask",
        objectKind: "none",
        intent: "open",
        thread: "current",
      });
      expect(resources.search).not.toHaveBeenCalled();
    });

    it("lists the assistant among the pages when its name is typed, and opens it from there", async () => {
      const { wrapper } = await setup();
      const pageRow = () =>
        document.querySelector<HTMLElement>('[data-test="command-entry-autobot:"]');
      expect(pageRow()).toBeNull();
      await search(enUS.brand.autobot.slice(0, 5).toLowerCase());
      expect(pageRow()?.textContent?.trim()).toBe(enUS.brand.askAutobot);
      expect(pageRow()?.closest('[role="group"]')?.getAttribute("aria-label")).toBe("Pages");
      expect(askRow()).toBeNull();
      pageRow()!.click();
      await wrapper.setProps({ open: false });
      await flushPromises();
      expect(autobot.open).toHaveBeenCalledWith(
        expect.objectContaining({ intent: "open", thread: "current" }),
      );
    });

    it("ranks the assistant among the pages by relevance, not always first", async () => {
      const { wrapper } = await setup([...resourceRouteNames, "autoobserve", "autoresolve"]);
      await wrapper.setProps({
        links: [
          { name: "functionList", title: raw("Functions"), icon: "code", link: "/functions" },
          { name: "autoobserve", title: raw("AutoObserve"), icon: "radar", link: "/autoobserve" },
          { name: "autoresolve", title: raw("AutoResolve"), icon: "bolt", link: "/autoresolve" },
        ],
      });
      await flushPromises();
      const pageIds = () =>
        [...document.querySelectorAll<HTMLElement>('[data-test^="command-entry-"]')].map((el) =>
          el.getAttribute("data-test"),
        );
      await search("auto");
      const ids = pageIds();
      const ask = ids.indexOf("command-entry-autobot:");
      expect(ids).toContain("command-entry-autoobserve:");
      expect(ids).toContain("command-entry-autoresolve:");
      expect(ask).toBeGreaterThan(ids.indexOf("command-entry-autoobserve:"));
      expect(ask).toBeGreaterThan(ids.indexOf("command-entry-autoresolve:"));
      await search("a");
      expect(pageIds()[0]).not.toBe("command-entry-autobot:");
      for (const typed of ["autobot", "ask", "ask auto"]) {
        await search(typed);
        expect(pageIds()[0], typed).toBe("command-entry-autobot:");
      }
    });

    it("still leads with the Ask row for a question and when nothing else matches", async () => {
      await setup();
      await search("how do I connect cursor");
      expect(askRow()).not.toBeNull();
      expect(options()[0]).toBe(askRow());
      vi.mocked(resources.search).mockResolvedValue({
        hits: [],
        sources: [{ type: "function", status: "complete", has_more: false }],
        took_ms: 0,
      });
      await search("zzzqqq");
      expect(askRow()).not.toBeNull();
    });

    it("searches as usual for other @ words", async () => {
      await setup();
      await search(`${handle.slice(0, 4)} slow`);
      expect(resources.search).toHaveBeenCalledTimes(1);
      expect(askRow()).toBeNull();
      await search(`${handle}x`);
      expect(resources.search).toHaveBeenCalledTimes(2);
      expect(askRow()).toBeNull();
    });

    it("searches as usual for a user without the assistant", async () => {
      autobot.available = false;
      await setup();
      await search(`${handle} why`);
      expect(resources.search).toHaveBeenCalledTimes(1);
      expect(askRow()).toBeNull();
      await search(enUS.brand.autobot.toLowerCase());
      expect(document.querySelector('[data-test="command-entry-autobot:"]')).toBeNull();
    });

    it("drops the stale type counts and brings the search back once the handle is erased", async () => {
      await setup();
      await search("payment");
      expect(typeChip("function").textContent).toContain("6+");
      await search(`${handle} why`);
      expect(typeChip("function").querySelector('[data-test="o-stat-card-value"]')).toBeNull();
      await search("payment");
      expect(
        document.querySelector('[data-test="command-entry-function:payment0"]'),
      ).not.toBeNull();
      expect(askRow()).toBeNull();
    });
  });
  describe("asking the assistant by what people call it", () => {
    const askRow = () =>
      document.querySelector<HTMLElement>('[data-test="command-entry-ask-autobot"]');
    const pageRow = () =>
      document.querySelector<HTMLElement>('[data-test="command-entry-autobot:"]');
    const options = () => document.querySelectorAll('[role="option"]');

    it.each(["ai", "ask ai", "assistant", "chat", "copilot"])(
      "finds the assistant row for %s and keeps its visible name",
      async (typed) => {
        await setup();
        await search(typed);
        expect(pageRow()?.textContent?.trim(), typed).toBe(enUS.brand.askAutobot);
      },
    );

    it.each(["ask ai", `ASK ${enUS.brand.autobot}`, "ask   ai  "])(
      "opens the plain assistant, with nothing staged, for %s",
      async (typed) => {
        const { wrapper } = await setup();
        await search(typed);
        expect(askRow()).toBeNull();
        pageRow()!.click();
        await wrapper.setProps({ open: false });
        await flushPromises();
        expect(autobot.open).toHaveBeenCalledWith(
          expect.objectContaining({ intent: "open", thread: "current" }),
        );
      },
    );

    it.each([
      ["ask ai why is checkout slow", "why is checkout slow"],
      [`Ask ${enUS.brand.autobot}  top errors today`, "top errors today"],
      ["ask how do i connect cursor", "how do i connect cursor"],
    ])("stages the question after a leading ask in %s", async (typed, question) => {
      const { wrapper } = await setup();
      const input = await search(typed);
      expect(askRow()?.textContent?.trim()).toBe(`Ask ${enUS.brand.autobot}: ${question}`);
      expect(options()).toHaveLength(1);
      expect(resources.search).not.toHaveBeenCalled();
      key(input, "Enter");
      await wrapper.setProps({ open: false });
      await flushPromises();
      expect(autobot.open).toHaveBeenCalledWith(
        expect.objectContaining({ intent: "stage", payload: { chips: [], text: question } }),
      );
    });

    it("searches as usual when ask is followed by a word that is not a question", async () => {
      await setup();
      await search("ask logs");
      expect(resources.search).toHaveBeenCalledTimes(1);
      expect(askRow()).toBeNull();
    });

    it("searches as usual for a user without the assistant", async () => {
      autobot.available = false;
      await setup();
      await search("ask ai why is checkout slow");
      expect(resources.search).toHaveBeenCalledTimes(1);
      expect(askRow()).toBeNull();
      expect(pageRow()).toBeNull();
    });

    it("keeps the Ask row for a question under a type chip and drops the plain page row", async () => {
      await setup();
      await search("ask");
      typeChip("function").click();
      await flushPromises();
      expect(pageRow()).toBeNull();
      await search("how do i create an alert");
      expect(askRow()).not.toBeNull();
    });
  });
  it("keeps focus and state when a destination guard cancels navigation", async () => {
    const { wrapper, router } = await setup();
    router.beforeEach(() => false);
    document.querySelector<HTMLElement>('[data-test="command-entry-functionList:"]')!.click();
    await flushPromises();
    expect(wrapper.emitted("update:open")).toBeUndefined();
    expect(router.currentRoute.value.name).toBe("home");
  });
  it("closes the palette when the picked row is the page already open", async () => {
    const { wrapper, router } = await setup();
    const row = () =>
      document.querySelector<HTMLElement>('[data-test="command-entry-functionList:"]')!;
    row().click();
    await flushPromises();
    expect(router.currentRoute.value.name).toBe("functionList");
    expect(wrapper.emitted("update:open")).toHaveLength(1);
    row().click();
    await flushPromises();
    expect(wrapper.emitted("update:open")).toHaveLength(2);
    expect(wrapper.emitted("update:open")?.at(-1)).toEqual([false]);
  });
});

describe("Command K pages table and create rows", () => {
  const railNames = ["home", "logs", "alertList", "sloList", "iam", "settings", "synthetics"];
  const hostRoutes = [
    "alertDestinations",
    "alertTemplates",
    "cipherKeys",
    "secrets",
    "nodes",
    "roles",
    "organizations",
    "serviceAccounts",
    "groups",
    "quota",
    "synthetics-add",
    "addSlo",
    "functionList",
    "organizationSettings",
    "regexPatterns",
    "domainManagement",
    "orgDomainMapping",
    "announcementBanners",
    "passwordPolicy",
    "pipelineDestinations",
    "telephonySettings",
    "slack",
    "storageSettings",
    "correlationSettings",
    "query_management",
    "syntheticsLocations",
    "license",
    "orgnizationManagement",
    "aiToolsets",
    "aiMemory",
    "userManagement",
  ];
  const saved = { enterprise: config.isEnterprise, cloud: config.isCloud };
  const pageRows = () =>
    [
      ...document.querySelectorAll<HTMLElement>(
        `section[aria-label="${enUS.commandPalette.pages}"] [role="option"]`,
      ),
    ].map((option) => option.textContent?.trim() ?? "");
  const createRows = () =>
    [
      ...document.querySelectorAll<HTMLElement>(
        `section[aria-label="${enUS.commandPalette.actions}"] [role="option"]`,
      ),
    ].map((option) => option.textContent?.trim() ?? "");
  async function setupRail(names = [...railNames, ...hostRoutes], linkNames = railNames) {
    const view = defineComponent({ setup: () => () => h("div") });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        ...[...new Set(names)].map((name) => ({ path: `/${name}`, name, component: view })),
        { path: "/", name: "home", component: view },
      ],
    });
    await router.push("/");
    await router.isReady();
    const wrapper = mount(CommandPalette, {
      attachTo: document.body,
      props: {
        open: true,
        links: linkNames.map((name) => ({
          name,
          title: raw(name),
          icon: "home",
          link: `/${name}`,
        })),
      },
      global: { plugins: [store, i18n, router] },
    });
    wrappers.push(wrapper);
    await flushPromises();
    return { wrapper, router };
  }
  beforeEach(() => {
    config.isEnterprise = "true";
    config.isCloud = "false";
    store.state.zoConfig.meta_org = "acme";
    store.state.zoConfig.cipher_keys_enabled = true;
    vi.mocked(resources.search).mockResolvedValue({
      hits: [],
      sources: [{ type: "function", status: "complete", has_more: false }],
      took_ms: 1,
    });
  });
  afterEach(() => {
    config.isEnterprise = saved.enterprise;
    config.isCloud = saved.cloud;
    delete store.state.zoConfig.meta_org;
    delete store.state.zoConfig.cipher_keys_enabled;
  });

  it("opens on the same five pages in rail order, with only the original create rows", async () => {
    await setupRail();
    expect(pageRows()).toHaveLength(5);
    expect(pageRows()[0]).toBe("home");
    expect(createRows()).toEqual([enUS.alerts.add]);
  });

  it("finds a Settings page by its child name and labels it Parent › Child", async () => {
    await setupRail();
    await search("cipher");
    expect(pageRows()).toEqual([`${enUS.menu.settings} › ${enUS.settings.cipherKeys}`]);
    expect(
      document.querySelector('[data-test="command-entry-cipherKeys:"]')?.getAttribute("href"),
    ).toContain("org_identifier=acme");
  });

  it("ranks matches and shows at most eight page rows, and the All count agrees", async () => {
    await setupRail();
    await search("se");
    const rows = pageRows();
    expect(rows).toHaveLength(8);
    expect(typeChip("all").textContent).toContain(`${rows.length + createRows().length}+`);
  });

  it("shows the whole section when the query is its title, with an exact count", async () => {
    await setupRail();
    await search("settings");
    const rows = pageRows();
    expect(rows.length).toBeGreaterThan(8);
    expect(rows[0]).toBe(`${enUS.menu.settings} › ${enUS.menu.allSettings}`);
    expect(rows).toContain(`${enUS.menu.settings} › ${enUS.settings.cipherKeys}`);
    expect(typeChip("all").textContent).toContain(String(rows.length + createRows().length));
    expect(typeChip("all").textContent).not.toContain("+");
  });

  it("opens the Settings page for settings and the alerts list for alerts, not a tab of either", async () => {
    const { router } = await setupRail();
    await search("alerts");
    expect(pageRows()[0]).toBe(`${enUS.menu.reliability} › ${enUS.alerts.allAlerts}`);
    const input = await search("settings");
    key(input, "Enter");
    await flushPromises();
    expect(router.currentRoute.value.name).toBe("settings");
  });

  it("counts the rows shown in the All chip, with a plus when more page matches are cut", async () => {
    await setupRail();
    const value = () =>
      typeChip("all").querySelector('[data-test="o-stat-card-value"]')?.textContent?.trim();
    await search("se");
    expect(value()).toBe(`${pageRows().length + createRows().length}+`);
    await search("cipher");
    expect(value()).toBe(String(pageRows().length + createRows().length));
  });

  it("offers the cheap create rows only while the page that hosts them is listed", async () => {
    await setupRail();
    await search("destination");
    expect(createRows()).toEqual([
      enUS.commandPalette.newAlertDestination,
      enUS.commandPalette.newPipelineDestination,
      enUS.commandPalette.importAlertDestination,
    ]);
    await wrappers[0].unmount();
    wrappers.pop();
    await setupRail(undefined, ["home", "iam", "settings"]);
    await search("destination");
    expect(createRows()).toEqual([enUS.commandPalette.newPipelineDestination]);
  });

  it("keeps the dialog create rows listed on their own page, as a pick there re-opens the dialog", async () => {
    const { router } = await setupRail();
    for (const [name, shown] of [
      ["alertTemplates", enUS.commandPalette.newAlertTemplate],
      ["pipelineDestinations", enUS.commandPalette.newPipelineDestination],
    ]) {
      await router.push({ name });
      await search(shown);
      expect(createRows()).toContain(shown);
    }
  });

  it("lists a create command for each module whose host page is listed", async () => {
    const hosts = [
      "logstreams",
      "users",
      "groups",
      "serviceAccounts",
      "ingestionTokens",
      "regexPatterns",
      "organizations",
      "alertSources",
      "incidentList",
      "dashboards",
      "reports",
    ];
    store.state.zoConfig.user_defined_schemas_enabled = true;
    try {
      await setupRail(
        [...railNames, ...hostRoutes, ...hosts],
        [...railNames, "dashboards", "reports", "streams", "alerts", "incidentList"],
      );
      const labels: Record<string, string> = {
        newStream: enUS.logStream.add,
        newUser: enUS.user.add,
        newServiceAccount: enUS.serviceAccounts.add,
        newUserGroup: enUS.iam.addGroup,
        newIngestionToken: enUS.commandPalette.newIngestionToken,
        newDashboardFolder: enUS.commandPalette.newDashboardFolder,
        newAlertFolder: enUS.commandPalette.newAlertFolder,
        newReportFolder: enUS.commandPalette.newReportFolder,
        newRegexPattern: enUS.commandPalette.newRegexPattern,
        newExternalAlertSource: enUS.commandPalette.newExternalAlertSource,
        newOrganization: enUS.organization.add,
      };
      for (const [key, label] of Object.entries(labels)) {
        await search(label);
        expect(createRows(), key).toContain(label);
      }
    } finally {
      delete store.state.zoConfig.user_defined_schemas_enabled;
    }
  });

  it("finds a create row by the noun people type for it", async () => {
    const hosts = [
      "regexPatterns",
      "alertSources",
      "incidentList",
      "organizations",
      "serviceAccounts",
      "dashboards",
    ];
    store.state.zoConfig.composite_alerts_available = true;
    try {
      await setupRail(
        [...railNames, ...hostRoutes, ...hosts],
        [...railNames, "dashboards", "incidentList"],
      );
      const probes: [string, string][] = [
        ["redact", enUS.commandPalette.newRegexPattern],
        ["webhook", enUS.commandPalette.newExternalAlertSource],
        ["tenant", enUS.organization.add],
        ["bot", enUS.serviceAccounts.add],
        ["directory", enUS.commandPalette.newDashboardFolder],
        ["correlate", enUS.commandPalette.newCompositeAlert],
      ];
      for (const [word, label] of probes) {
        await search(word);
        expect(createRows(), word).toContain(label);
      }
    } finally {
      delete store.state.zoConfig.composite_alerts_available;
    }
  });

  it("drops New stream and New composite alert while the server has them off", async () => {
    await setupRail([...railNames, ...hostRoutes, "logstreams"], [...railNames, "streams"]);
    await search("new stream");
    expect(createRows()).not.toContain(enUS.logStream.add);
    await search("new composite");
    expect(createRows()).not.toContain(enUS.commandPalette.newCompositeAlert);
  });

  it("points New alert destination at New alert template while the cached template list is empty", async () => {
    queryClient.setQueryData(templatesQuery("acme").queryKey, []);
    try {
      await setupRail();
      await search("new destination");
      const template = document.querySelector<HTMLElement>(
        '[data-test="command-entry-create:alert:template"]',
      )!;
      expect(template.closest('section[aria-label="Create"]')).not.toBeNull();
      expect(template.textContent).toContain(enUS.commandPalette.newAlertTemplate);
      expect(template.textContent).toContain(enUS.commandPalette.createTemplateFirst);
      expect(template.getAttribute("href")).toContain("alertTemplates");
      expect(template.getAttribute("href")).toContain("action=add");
      expect(
        document.querySelector('[data-test="command-entry-create:alert:destination"]'),
      ).toBeNull();
      expect(
        document.querySelectorAll('[data-test="command-entry-create:alert:template"]'),
      ).toHaveLength(1);
    } finally {
      queryClient.clear();
    }
  });

  it("offers New alert template once, without the hint, when templates exist", async () => {
    await setupRail();
    await search("new destination");
    const destination = document.querySelector(
      '[data-test="command-entry-create:alert:destination"]',
    );
    expect(destination?.textContent).toContain(enUS.commandPalette.newAlertDestination);
    await search("new template");
    const template = document.querySelector('[data-test="command-entry-create:alert:template"]');
    expect(template?.textContent).not.toContain(enUS.commandPalette.createTemplateFirst);
  });

  it("finds the fallback by the words of every create row it stands in for", async () => {
    queryClient.setQueryData(templatesQuery("acme").queryKey, []);
    try {
      await setupRail();
      for (const typed of ["new alert", "scheduled alert", "alert destination", "new template"]) {
        await search(typed);
        expect(
          document.querySelector('[data-test="command-entry-create:alert:template"]'),
          typed,
        ).not.toBeNull();
      }
    } finally {
      queryClient.clear();
    }
  });

  describe("alert templates the palette has to learn", () => {
    const destinationRow = () =>
      document.querySelector('[data-test="command-entry-create:alert:destination"]');
    const templateRow = () =>
      document.querySelector<HTMLElement>('[data-test="command-entry-create:alert:template"]');
    beforeEach(() => queryClient.clear());
    afterEach(() => queryClient.clear());

    it("reads the template list itself on a fresh session and falls back to New alert template", async () => {
      vi.mocked(template.list).mockResolvedValue({ data: [] } as never);
      await setupRail();
      await search("new destination");
      expect(templateRow()?.textContent).toContain(enUS.commandPalette.createTemplateFirst);
      expect(destinationRow()).toBeNull();
      await search("new alert");
      expect(templateRow()).not.toBeNull();
      expect(createRows()).not.toContain(enUS.alerts.add);
      expect(template.list).toHaveBeenCalledTimes(1);
      expect(template.list).toHaveBeenCalledWith(
        expect.objectContaining({ org_identifier: "acme", skipAccessToast: true }),
      );
    });

    it("holds the template rows while the first read is pending, then offers or swaps them", async () => {
      let answer: (value: unknown) => void = () => {};
      vi.mocked(template.list).mockReturnValue(
        new Promise((resolve) => (answer = resolve)) as never,
      );
      await setupRail();
      await search("new destination");
      expect(destinationRow()).toBeNull();
      expect(templateRow()).toBeNull();
      await search("new alert");
      expect(createRows()).not.toContain(enUS.alerts.add);
      answer({ data: [{ name: "default" }] });
      await flushPromises();
      await search("new destination");
      expect(destinationRow()).not.toBeNull();
      await search("new alert");
      expect(createRows()).toContain(enUS.alerts.add);
    });

    it("swaps to the template fallback when the pending read answers empty", async () => {
      let answer: (value: unknown) => void = () => {};
      vi.mocked(template.list).mockReturnValue(
        new Promise((resolve) => (answer = resolve)) as never,
      );
      await setupRail();
      await search("new destination");
      expect(templateRow()).toBeNull();
      answer({ data: [] });
      await flushPromises();
      await search("new destination");
      expect(templateRow()?.textContent).toContain(enUS.commandPalette.createTemplateFirst);
      expect(destinationRow()).toBeNull();
    });

    it("fetches when the palette opens, not before and not per keystroke", async () => {
      vi.mocked(template.list).mockResolvedValue({ data: [] } as never);
      const { wrapper } = await setupRail();
      await wrapper.setProps({ open: false });
      queryClient.clear();
      vi.mocked(template.list).mockClear();
      await vi.advanceTimersByTimeAsync(500);
      expect(template.list).not.toHaveBeenCalled();
      await wrapper.setProps({ open: true });
      await flushPromises();
      expect(template.list).toHaveBeenCalledTimes(1);
      await search("n");
      await search("ne");
      await search("new alert");
      expect(template.list).toHaveBeenCalledTimes(1);
    });

    it("offers the rows when templates exist", async () => {
      await setupRail();
      await search("new destination");
      expect(destinationRow()).not.toBeNull();
      expect(templateRow()?.textContent ?? "").not.toContain(
        enUS.commandPalette.createTemplateFirst,
      );
    });

    it("keeps offering the rows when the read fails or is refused", async () => {
      for (const status of [500, 403]) {
        queryClient.clear();
        vi.mocked(template.list).mockRejectedValue(
          Object.assign(new Error("no"), { response: { status } }),
        );
        const { wrapper } = await setupRail();
        await search("new destination");
        expect(destinationRow(), String(status)).not.toBeNull();
        expect(document.body.textContent).not.toContain(enUS.commandPalette.createTemplateFirst);
        wrapper.unmount();
        document.body.innerHTML = "";
      }
    });

    it("drops the fallback once a template exists and the palette is reopened", async () => {
      vi.mocked(template.list).mockResolvedValue({ data: [] } as never);
      const { wrapper } = await setupRail();
      await search("new destination");
      expect(destinationRow()).toBeNull();
      vi.mocked(template.list).mockResolvedValue({ data: [{ name: "made-elsewhere" }] } as never);
      await wrapper.setProps({ open: false });
      await vi.advanceTimersByTimeAsync(15_000);
      await wrapper.setProps({ open: true });
      await flushPromises();
      await search("new destination");
      expect(destinationRow()).not.toBeNull();
    });

    it("does not read templates for an org whose rail has no alert pages", async () => {
      await setupRail(["home", "logs"], ["home", "logs"]);
      await search("new");
      expect(template.list).not.toHaveBeenCalled();
    });
  });

  it("shows a plus on the All count when the create rows were cut", async () => {
    await setupRail();
    const value = () =>
      typeChip("all").querySelector('[data-test="o-stat-card-value"]')?.textContent?.trim();
    await search("new");
    expect(createRows().length).toBe(8);
    expect(pageRows().length).toBeLessThanOrEqual(8);
    expect(value()).toBe(`${pageRows().length + createRows().length}+`);
  });

  it("tells the synthetic check types apart and lists the role row", async () => {
    await setupRail();
    await search("check");
    expect(createRows()).toHaveLength(5);
    await search("new role");
    expect(createRows()).toEqual([enUS.iam.addRole]);
    await search("new organization");
    expect(createRows()).toEqual([enUS.organization.add]);
  });

  it("finds a page by the name of a choice inside it, with the host's parent as sub text", async () => {
    const { router } = await setupRail([...railNames, ...hostRoutes, "mcpServer"]);
    const input = await search("antigravity");
    const row = document.querySelector<HTMLElement>(
      '[data-test="command-entry-mcpServer:client=antigravity"]',
    );
    expect(pageRows()[0]).toContain("MCP Server › Antigravity");
    expect(row?.textContent).toContain("IAM");
    expect(row?.getAttribute("href")).toContain("client=antigravity");
    key(input, "Enter");
    await flushPromises();
    expect(router.currentRoute.value).toMatchObject({
      name: "mcpServer",
      query: { client: "antigravity" },
    });
  });

  // jsdom's selector engine drops an attribute value holding `&`, so the entry is found by scan.
  const entryById = (id: string) =>
    [...document.querySelectorAll("[data-test]")].find(
      (el) => el.getAttribute("data-test") === `command-entry-${id}`,
    ) ?? null;

  it("hides the destination types while the cached template list is empty", async () => {
    const { queryClient } = await import("@/composables/query/queryClient");
    const names = [...railNames, ...hostRoutes];
    await setupRail(names);
    await search("pagerduty");
    expect(entryById("alertDestinations:action=add&type=pagerduty")).not.toBeNull();
    queryClient.setQueryData(templatesQuery("acme").queryKey, []);
    try {
      wrappers.splice(0).forEach((w) => w.unmount());
      document.body.innerHTML = "";
      await setupRail(names);
      await search("pagerduty");
      expect(entryById("alertDestinations:action=add&type=pagerduty")).toBeNull();
    } finally {
      queryClient.clear();
    }
  });

  describe("search intelligence", () => {
    const withMcp = () => setupRail([...railNames, ...hostRoutes, "mcpServer", "alertList"]);
    const askRow = () =>
      document.querySelector<HTMLElement>('[data-test="command-entry-ask-autobot"]');
    const groupOrder = () =>
      [...document.querySelectorAll<HTMLElement>('[role="group"]')].map((g) =>
        g.getAttribute("aria-label"),
      );

    it("reads a leading verb of intent as the noun that follows it", async () => {
      await withMcp();
      await search("connect claude");
      expect(pageRows()[0]).toContain("MCP Server › Claude Code");
      for (const verb of ["make", "setup", "set up", "add", "create", "new"]) {
        await search(`${verb} alert`);
        expect(createRows(), verb).toContain(enUS.alerts.add);
      }
    });

    it("keeps the folder and filters of the page when a create row is picked on that page", async () => {
      const { router } = await withMcp();
      await router.push("/alertList?org_identifier=acme&folder=X&page=2&search=cpu");
      await search("new alert folder");
      const row = document.querySelector<HTMLElement>(
        '[data-test="command-entry-create:folder:alerts"]',
      );
      expect(row?.textContent).toContain(enUS.commandPalette.newAlertFolder);
      expect(row?.getAttribute("href")).toContain("folder=X");
      row!.click();
      await flushPromises();
      expect(router.currentRoute.value).toMatchObject({
        name: "alertList",
        query: {
          org_identifier: "acme",
          folder: "X",
          page: "2",
          search: "cpu",
          action: "addFolder",
        },
      });
      expect(typeof router.currentRoute.value.query.palette_intent).toBe("string");
    });

    it("keeps the page number when an option that opens a create form is picked on that page", async () => {
      const { router } = await withMcp();
      await router.push("/alertDestinations?org_identifier=acme&page=3");
      await search("new alert destination slack");
      const row = [...document.querySelectorAll<HTMLElement>('[data-test^="command-entry-"]')].find(
        (el) =>
          el.textContent?.includes("Slack") && el.getAttribute("href")?.includes("action=add"),
      );
      expect(row).toBeDefined();
      expect(row!.getAttribute("href")).toContain("page=3");
      row!.click();
      await flushPromises();
      expect(router.currentRoute.value.query).toMatchObject({
        page: "3",
        action: "add",
        type: "slack",
      });
    });

    it("keeps a half-typed handle with a separator a search, not a question for the assistant", async () => {
      await withMcp();
      await search("@auto/");
      const row = document.querySelector('[data-test="command-entry-ask-autobot"]');
      expect(row?.textContent).toContain("@auto/");
    });

    it("opens a create row from another page with only its own query", async () => {
      const { router } = await withMcp();
      await router.push("/logs?org_identifier=acme&folder=X");
      await search("new alert folder");
      const row = document.querySelector<HTMLElement>(
        '[data-test="command-entry-create:folder:alerts"]',
      );
      row!.click();
      await flushPromises();
      expect(router.currentRoute.value.query.folder).toBeUndefined();
      expect(router.currentRoute.value.query.action).toBe("addFolder");
    });

    it("reads slashes, dashes and arrows between words as spaces", async () => {
      await withMcp();
      await search("alerts destinations");
      const expected = pageRows();
      expect(expected.length).toBeGreaterThan(0);
      for (const typed of [
        "alerts/destinations",
        "alerts-destinations",
        "alerts > destinations",
        "alerts › destinations",
        "alerts_destinations",
        "alerts\\destinations",
        "alerts / destinations /",
        "alerts:destinations",
      ]) {
        await search(typed);
        expect(pageRows(), typed).toEqual(expected);
      }
      await search("alerts/");
      const bare = pageRows();
      await search("alerts");
      expect(bare).toEqual(pageRows());
    });

    it("finds a page by its id typed with or without the separator", async () => {
      await withMcp();
      await search("alertDestinations");
      const byName = pageRows();
      expect(byName.length).toBeGreaterThan(0);
      await search("alertDestinations:");
      expect(pageRows()).toEqual(byName);
      await search("query-management");
      const hyphen = pageRows();
      await search("query management");
      expect(pageRows()).toEqual(hyphen);
      await search("query_management");
      expect(pageRows()).toEqual(hyphen);
    });

    it("shows nothing for a query made only of separators", async () => {
      await withMcp();
      await search("/ - >");
      expect(pageRows()).toEqual([]);
    });

    it("lists the create actions ahead of the pages while a verb leads the query", async () => {
      await withMcp();
      await search("make alert");
      expect(groupOrder().slice(0, 2)).toEqual([
        enUS.commandPalette.actions,
        enUS.commandPalette.pages,
      ]);
      await search("alert");
      expect(groupOrder().slice(0, 2)).toEqual([
        enUS.commandPalette.pages,
        enUS.commandPalette.actions,
      ]);
    });

    it("finds the toolset creation and the MCP page for add mcp", async () => {
      await withMcp();
      await search("add mcp");
      expect(createRows()).toContain(enUS.assistant.toolsets.add);
      expect(pageRows()[0]).toContain("MCP Server");
    });

    it("lists every row of the mcp topic, naming the page a bare tab belongs to", async () => {
      await withMcp();
      await search("mcp");
      const rows = pageRows();
      expect(rows.length).toBeGreaterThanOrEqual(14);
      const policy = document.querySelector<HTMLElement>(
        '[data-test="command-entry-mcpServer:policy"]',
      );
      expect(policy?.textContent).toContain("IAM › Policy");
      expect(policy?.textContent).toContain("MCP Server");
      await search("polic");
      expect(
        document.querySelector('[data-test="command-entry-mcpServer:policy"]')?.textContent,
      ).not.toContain("MCP Server");
    });

    it("tolerates one typo when nothing else matched", async () => {
      await withMcp();
      await search("allerts");
      expect(pageRows()).toContain(`${enUS.menu.reliability} › ${enUS.alerts.allAlerts}`);
      await search("zzzzzz");
      expect(pageRows()).toEqual([]);
    });

    it("puts the Ask row first for a question, even while pages match", async () => {
      await withMcp();
      await search("how do I add a service account");
      expect(document.querySelector('[role="option"]')).toBe(askRow());
      expect(activeOption()).toBe(askRow());
      await search("serviceaccounts");
      expect(askRow()).toBeNull();
      await search("alerts");
      expect(askRow()).toBeNull();
    });

    it("does not read a command of four words as a question to the assistant", async () => {
      await withMcp();
      await search("create a new alert");
      expect(createRows()).toContain(enUS.alerts.add);
      expect(askRow()).toBeNull();
      expect(document.querySelector('[role="option"]')).not.toBe(askRow());
      expect(activeOption()).not.toBe(askRow());
    });

    it("lists the actions first only when the noun after the verb found an action", async () => {
      await withMcp();
      await search("add zzz");
      expect(groupOrder()).not.toContain(enUS.commandPalette.actions);
      await search("add alert");
      expect(groupOrder()[0]).toBe(enUS.commandPalette.actions);
    });

    it("keeps the Ask row off while the assistant is unavailable", async () => {
      autobot.available = false;
      await withMcp();
      await search("how do I add a service account");
      expect(askRow()).toBeNull();
    });
  });

  it("hides New alert while the cached template list is empty", async () => {
    const { queryClient } = await import("@/composables/query/queryClient");
    queryClient.setQueryData(templatesQuery("acme").queryKey, []);
    try {
      await setupRail();
      await search("alert");
      expect(createRows()).not.toContain(enUS.alerts.add);
      expect(createRows()).toContain(enUS.alerts.importAlert);
    } finally {
      queryClient.clear();
    }
  });

  describe("pages only the meta org shows", () => {
    const metaRows = ["license", "nodes", "quota"];
    const hostsWithBanner = [...railNames, ...hostRoutes, "announcementBannerEditor"];
    let admin: boolean | undefined = true;
    const memberOf = (...identifiers: string[]) => {
      store.state.organizations = identifiers.map((identifier) => ({
        identifier,
        name: identifier,
        is_org_admin: identifier === "acme" ? admin : undefined,
      }));
    };
    const row = (name: string) =>
      document.querySelector<HTMLElement>(`[data-test="command-entry-${name}:"]`);
    beforeEach(() => {
      store.state.zoConfig.meta_org = "_meta";
      orgSwitch.confirmed.mockResolvedValue("switched");
    });
    afterEach(() => {
      delete store.state.organizations;
      admin = true;
    });

    it("hides the IAM pages the meta org opens from a member who is not known to be an admin", async () => {
      for (const role of [false, undefined]) {
        admin = role;
        memberOf("acme", "_meta");
        await setupRail(hostsWithBanner);
        await search("quota");
        expect(row("quota"), String(role)).toBeNull();
        await search("license");
        expect(row("license"), String(role)).not.toBeNull();
        wrappers.splice(0).forEach((w) => w.unmount());
      }
    });

    it("lists them for a meta-org member in another org, with the hint and a meta-org link", async () => {
      memberOf("acme", "_meta");
      await setupRail(hostsWithBanner);
      for (const name of metaRows) {
        await search(name);
        expect(row(name), name).not.toBeNull();
        expect(row(name)?.textContent).toContain("Opens in the _meta organization");
        expect(row(name)?.getAttribute("href")).toContain("org_identifier=_meta");
      }
    });

    it("names the meta org as the switcher does, and falls back to its identifier", async () => {
      store.state.organizations = [
        { identifier: "acme", name: "Acme" },
        { identifier: "_meta", name: "Platform team" },
      ];
      await setupRail(hostsWithBanner);
      await search("license");
      expect(row("license")?.textContent).toContain("Opens in the Platform team organization");
      wrappers.splice(0).forEach((w) => w.unmount());
      document.body.innerHTML = "";
      store.state.organizations = [{ identifier: "acme", name: "Acme" }, { identifier: "_meta" }];
      await setupRail(hostsWithBanner);
      await search("license");
      expect(row("license")?.textContent).toContain("Opens in the _meta organization");
    });

    it("hides them from a user who does not belong to the meta org", async () => {
      memberOf("acme");
      await setupRail(hostsWithBanner);
      for (const name of metaRows) {
        await search(name);
        expect(row(name), name).toBeNull();
      }
    });

    it("hides them while no meta org is configured", async () => {
      memberOf("acme", "_meta");
      store.state.zoConfig.meta_org = "";
      await setupRail(hostsWithBanner);
      await search("license");
      expect(row("license")).toBeNull();
    });

    it("lists them as plain rows inside the meta org", async () => {
      memberOf("acme", "_meta");
      store.state.selectedOrganization.identifier = "_meta";
      fullConfigLoad.loadedOrg = "_meta";
      await setupRail(hostsWithBanner);
      await search("license");
      expect(row("license")).not.toBeNull();
      expect(row("license")?.textContent).not.toContain("Opens in the");
      expect(row("license")?.getAttribute("href")).toContain("org_identifier=_meta");
    });

    it("switches through the full flow and goes on to the page, closing the palette first", async () => {
      memberOf("acme", "_meta");
      const { wrapper } = await setupRail(hostsWithBanner);
      await search("license");
      row("license")!.click();
      await flushPromises();
      expect(wrapper.emitted("update:open")?.at(-1)).toEqual([false]);
      expect(orgSwitch.confirmed).toHaveBeenCalledTimes(1);
      const [, org, target, options] = orgSwitch.confirmed.mock.calls[0];
      expect(org).toMatchObject({ identifier: "_meta" });
      expect(target).toMatchObject({ name: "license", query: { org_identifier: "_meta" } });
      expect(options).toEqual({ followTarget: true });
    });

    it("opens a new tab at the meta-org URL on Ctrl+Enter, without switching", async () => {
      memberOf("acme", "_meta");
      await setupRail(hostsWithBanner);
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const input = await search("license");
      key(input, "Enter", { ctrlKey: true });
      await flushPromises();
      expect(open).toHaveBeenCalledTimes(1);
      expect(String(open.mock.calls[0][0])).toContain("org_identifier=_meta");
      expect(orgSwitch.confirmed).not.toHaveBeenCalled();
      open.mockRestore();
    });

    it("opens a Recent visit to such a page in the meta org, as its table row does", async () => {
      store.state.organizations = [
        { identifier: "acme", name: "acme", is_org_admin: false },
        { identifier: "_meta", name: "_meta", is_org_admin: true },
      ];
      recents.items = [
        {
          kind: "page",
          id: "serviceAccounts",
          name: "Service Accounts",
          route_ref: { page: "serviceAccounts" },
          visited_at_us: 1,
        },
      ];
      await setupRail(undefined, ["home", "iam", "settings"]);
      const recent = document.querySelector<HTMLElement>(
        '[data-test="command-entry-recent:page:serviceAccounts"]',
      );
      expect(recent?.textContent).toContain("Opens in the _meta organization");
      expect(recent?.getAttribute("href")).toContain("org_identifier=_meta");
      recent!.click();
      await flushPromises();
      expect(orgSwitch.confirmed).toHaveBeenCalledTimes(1);
      const [, org, target] = orgSwitch.confirmed.mock.calls[0];
      expect(org).toMatchObject({ identifier: "_meta" });
      expect(target).toMatchObject({ name: "serviceAccounts", query: { org_identifier: "_meta" } });
    });

    it("carries the hint to the create command its page hosts", async () => {
      memberOf("acme", "_meta");
      await setupRail(hostsWithBanner);
      await search("banner");
      const create = document.querySelector<HTMLElement>(
        '[data-test="command-entry-create:banner"]',
      );
      expect(create).not.toBeNull();
      expect(create?.textContent).toContain("Opens in the _meta organization");
      expect(create?.getAttribute("href")).toContain("org_identifier=_meta");
    });
  });

  describe("roles", () => {
    it("drops New team once the on-call page has seen a 403, as that page does", async () => {
      const { useOnCallPermissions, resetOnCallPermissions } =
        await import("@/composables/useOnCallPermissions");
      let perms!: ReturnType<typeof useOnCallPermissions>;
      wrappers.push(
        mount(
          defineComponent({
            setup() {
              perms = useOnCallPermissions();
              return () => h("div");
            },
          }),
          { global: { plugins: [store] } },
        ),
      );
      store.state.zoConfig.oncall_enabled = true;
      const names = [...railNames, ...hostRoutes, "onCallTeams"];
      try {
        await setupRail(names);
        await search(enUS.commandPalette.newOnCallTeam);
        expect(createRows()).toEqual([enUS.commandPalette.newOnCallTeam]);
        perms.noteConfigurationDenied({ response: { status: 403 } });
        await search(enUS.commandPalette.newOnCallTeam);
        expect(createRows()).toEqual([]);
      } finally {
        resetOnCallPermissions();
        delete store.state.zoConfig.oncall_enabled;
      }
    });

    it("lists New routing rule with the on-call write permission and New composite alert when licensed", async () => {
      store.state.zoConfig.oncall_enabled = true;
      store.state.zoConfig.composite_alerts_available = true;
      try {
        await setupRail([...railNames, ...hostRoutes, "onCallRouting"], [...railNames, "onCall"]);
        await search(enUS.commandPalette.newOnCallRoutingRule);
        expect(createRows()).toContain(enUS.commandPalette.newOnCallRoutingRule);
        await search(enUS.commandPalette.newCompositeAlert);
        expect(createRows()).toEqual([enUS.commandPalette.newCompositeAlert]);
      } finally {
        delete store.state.zoConfig.oncall_enabled;
        delete store.state.zoConfig.composite_alerts_available;
      }
    });
  });

  describe("trial paywall", () => {
    it("locks the rows of a page the expired trial redirects, and drops the create rows it hosts", async () => {
      trial.blocked.add("cipherKeys");
      await setupRail();
      await search("cipher");
      const locked = document.querySelector<HTMLElement>('[data-test="command-entry-cipherKeys:"]');
      expect(locked?.getAttribute("aria-disabled")).toBeNull();
      expect(locked?.querySelector('[data-test="o-listbox-option-meta"]')?.textContent).toContain(
        "needs a plan",
      );
      expect(createRows()).not.toContain(enUS.cipherKey.add);
      await wrappers.pop()!.unmount();
      trial.blocked.clear();
      await setupRail();
      await search("cipher");
      expect(createRows()).toContain(enUS.cipherKey.add);
    });

    it("opens a trial-paywalled row on its own page, which the route guard redirects to the plans", async () => {
      trial.blocked.add("cipherKeys");
      const { router } = await setupRail([...railNames, ...hostRoutes, "enterpriseFeatures"]);
      const input = await search("cipher");
      key(input, "Enter");
      await flushPromises();
      expect(router.currentRoute.value.name).toBe("cipherKeys");
    });

    it("opens a license-locked row on its own page, which shows the lock itself", async () => {
      store.state.zoConfig.features = { rbac: "locked" };
      const { router } = await setupRail([...railNames, ...hostRoutes, "enterpriseFeatures"]);
      const input = await search("roles");
      expect(document.querySelector('[data-test="command-entry-roles:"]')).not.toBeNull();
      key(input, "Enter");
      await flushPromises();
      expect(router.currentRoute.value.name).toBe("roles");
    });

    it("drops a create row whose own destination is redirected while its host page is open", async () => {
      const names = [...railNames, ...hostRoutes, "importFunction"];
      const links = [...railNames, "functionList"];
      await setupRail(names, links);
      await search("import function");
      expect(createRows()).toContain(enUS.commandPalette.importFunction);
      await wrappers.pop()!.unmount();
      trial.blocked.add("importFunction");
      await setupRail(names, links);
      await search("import function");
      expect(createRows()).not.toContain(enUS.commandPalette.importFunction);
    });
  });

  describe("recent visits", () => {
    const visit = (id: string, name: string) => ({
      kind: "page",
      id,
      name,
      route_ref: { page: id },
      visited_at_us: 1,
    });
    const recentRows = () => [
      ...document.querySelectorAll<HTMLElement>(
        `section[aria-label="${enUS.commandPalette.recent}"] [role="option"]`,
      ),
    ];

    it("keeps only the visits whose page the palette still lists and unlocked", async () => {
      recents.items = [
        visit("logs", "Logs"),
        visit("dashboards", "Dashboards"),
        visit("users", "Users"),
      ];
      await setupRail(undefined, ["home", "logs", "alertList"]);
      expect(recentRows().map((row) => row.textContent?.trim())).toEqual(["Logs"]);
      await wrappers[0].unmount();
      wrappers.pop();
      trial.blocked.add("logs");
      await setupRail(undefined, ["home", "logs", "alertList"]);
      expect(recentRows()).toHaveLength(0);
    });

    it("resolves the Users visit through the IAM row", async () => {
      recents.items = [visit("users", "Users")];
      await setupRail([...railNames, ...hostRoutes, "users"], ["home", "iam", "settings"]);
      const [row] = recentRows();
      expect(row.textContent?.trim()).toBe("Users");
      expect(row.querySelector("svg, [data-test*=icon]")).not.toBeNull();
    });
  });

  describe("states of the page list", () => {
    it("lists nothing, and resolves no route, while the palette is closed", async () => {
      const { router } = await setupRail();
      await wrappers[0].setProps({ open: false });
      await flushPromises();
      const resolve = vi.spyOn(router, "resolve");
      store.state.zoConfig.cipher_keys_enabled = true;
      await flushPromises();
      expect(resolve).not.toHaveBeenCalled();
    });

    it("waits for the selected org's config before listing pages", async () => {
      fullConfigLoad.loadedOrg = "other";
      await setupRail();
      expect(document.querySelector('[data-test="command-palette-pages-loading"]')).not.toBeNull();
      expect(pageRows()).toEqual([]);
      fullConfigLoad.loadedOrg = "acme";
      await flushPromises();
      expect(document.querySelector('[data-test="command-palette-pages-loading"]')).toBeNull();
      expect(pageRows().length).toBeGreaterThan(0);
    });

    it("lists pages after a failed config load, with whatever config there is", async () => {
      fullConfigLoad.loadedOrg = "";
      fullConfigLoad.failedOrg = "acme";
      await setupRail();
      expect(pageRows().length).toBeGreaterThan(0);
    });

    it("shows a loading row while the rail has no links yet", async () => {
      await setupRail(undefined, []);
      expect(
        document.querySelector('[data-test="command-palette-pages-loading"]')?.textContent,
      ).toBe(enUS.commandPalette.pagesLoading);
      expect(document.body.textContent).not.toContain(enUS.commandPalette.emptyHelp);
    });

    it("says No matches offline when the local sections have none", async () => {
      const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      try {
        vi.mocked(resources.search).mockRejectedValue(new Error("offline"));
        await setupRail();
        await search("zzzqqq");
        expect(document.body.textContent).toContain(enUS.commandPalette.offline);
        expect(document.body.textContent).toContain("No matches");
      } finally {
        online.mockRestore();
      }
    });
  });

  describe("locked rows", () => {
    it("reads the reason out next to the lock icon", async () => {
      const view = defineComponent({ setup: () => () => h("div") });
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: "/functions", name: "functionList", component: view },
          { path: "/", name: "home", component: view },
        ],
      });
      await router.push("/");
      await router.isReady();
      const wrapper = mount(CommandPalette, {
        attachTo: document.body,
        props: {
          open: true,
          flat: true,
          links: [
            {
              name: "functionList",
              title: raw("Functions"),
              icon: "code",
              link: "/functions",
              locked: true,
              lockedMessage: raw("Needs the enterprise edition"),
            },
          ],
        },
        global: { plugins: [store, i18n, router] },
      });
      wrappers.push(wrapper);
      await flushPromises();
      const locked = document.querySelector<HTMLElement>(
        '[data-test="command-entry-functionList:"]',
      );
      expect(locked?.querySelector('[data-test="o-listbox-option-meta"]')?.textContent).toBe(
        "Needs the enterprise edition",
      );
    });

    it("takes the keyboard and the click to the enterprise features page, and keeps the lock mark", async () => {
      const view = defineComponent({ setup: () => () => h("div") });
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: "/functions", name: "functionList", component: view },
          { path: "/enterprise", name: "enterpriseFeatures", component: view },
          { path: "/", name: "home", component: view },
        ],
      });
      await router.push("/");
      await router.isReady();
      const wrapper = mount(CommandPalette, {
        attachTo: document.body,
        props: {
          open: true,
          flat: true,
          links: [
            {
              name: "functionList",
              title: raw("Functions"),
              icon: "code",
              link: "/functions",
              locked: true,
              lockedMessage: raw("Needs the enterprise edition"),
            },
          ],
        },
        global: { plugins: [store, i18n, router] },
      });
      wrappers.push(wrapper);
      await flushPromises();
      const entry = () =>
        document.querySelector<HTMLElement>('[data-test="command-entry-functionList:"]');
      expect(entry()?.getAttribute("aria-disabled")).toBeNull();
      expect(entry()?.getAttribute("href")).toContain("/enterprise");
      expect(entry()?.querySelector('[data-test="o-listbox-option-meta"]')?.textContent).toBe(
        "Needs the enterprise edition",
      );
      const input = await search("functions");
      expect(entry()?.getAttribute("aria-selected")).toBe("true");
      key(input, "Enter");
      await flushPromises();
      expect(router.currentRoute.value.name).toBe("enterpriseFeatures");
      expect(wrapper.emitted("update:open")?.at(-1)).toEqual([false]);
    });

    it("says why a license-locked row is locked, without a message of its own", async () => {
      const { wrapper } = await setup();
      store.state.zoConfig.features = { pipelines: "locked" };
      await wrapper.setProps({
        flat: false,
        links: [
          {
            name: "functionList",
            title: raw("Functions"),
            icon: "code",
            link: "/functions",
            licenseLocked: true,
          },
        ],
      });
      await flushPromises();
      const locked = document.querySelector<HTMLElement>(
        '[data-test="command-entry-functionList:"]',
      );
      expect(locked?.querySelector('[data-test="o-listbox-option-meta"]')?.textContent).toBe(
        enUS.featureLock.bannerMessageGeneric,
      );
    });
  });

  describe("create rows with an add flow of their own", () => {
    it("lists the toolset and online-eval rows with their host page", async () => {
      store.state.zoConfig.online_evals_enabled = true;
      try {
        const names = [...railNames, ...hostRoutes, "aiEvaluations", "ai"];
        await setupRail(names, [...railNames, "aiObservability"]);
        await search("toolset");
        expect(createRows()).toEqual([enUS.assistant.toolsets.add]);
        await search("eval job");
        expect(createRows()).toEqual([enUS.onlineEvals.job.createTitle]);
        await search("score config");
        expect(createRows()).toEqual([enUS.onlineEvals.scoreConfig.createTitle]);
        await search("scorer");
        expect(createRows()).toEqual([enUS.commandPalette.newScorer]);
      } finally {
        delete store.state.zoConfig.online_evals_enabled;
      }
    });
  });
});

describe("Command K folders", () => {
  const modules = [
    ["dashboards", "dashboards", "dashboards"],
    ["alerts", "alertList", "alertList"],
    ["reports", "reports", "reports"],
    ["synthetics", "synthetics", "synthetics"],
    ["downtimes", "downtimes", "downtimes"],
    ["prompts", "aiPrompts", "aiPrompts"],
  ] as const;
  const folderData = (rows: Record<string, { folderId: string; name: string }[]>) =>
    vi.mocked(common.list_Folders).mockImplementation(
      async (_org: string, type: string) =>
        ({
          data: { list: rows[type] ?? [] },
        }) as never,
    );
  async function setupFolders(linkNames: string[]) {
    const view = defineComponent({ setup: () => () => h("div") });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        ...[...new Set([...modules.map((m) => m[1]), ...linkNames])].map((name) => ({
          path: `/${name}`,
          name,
          component: view,
        })),
        { path: "/", name: "home", component: view },
      ],
    });
    await router.push("/");
    await router.isReady();
    const wrapper = mount(CommandPalette, {
      attachTo: document.body,
      props: {
        open: true,
        flat: true,
        links: linkNames.map((name) => ({
          name,
          title: raw(name),
          icon: "home",
          link: `/${name}`,
        })),
      },
      global: { plugins: [store, i18n, router] },
    });
    wrappers.push(wrapper);
    await flushPromises();
    return { wrapper, router };
  }
  const folderRows = () =>
    [
      ...document.querySelectorAll<HTMLElement>(
        `section[aria-label="${enUS.commandPalette.folders}"] [role="option"]`,
      ),
    ].map((option) => ({
      id: option.getAttribute("data-test"),
      text: option.textContent?.trim() ?? "",
      href: option.getAttribute("href") ?? "",
    }));
  const everyModule = modules.map((m) => m[1]);
  const edition = { enterprise: config.isEnterprise, cloud: config.isCloud };
  beforeEach(() => {
    config.isEnterprise = "true";
    config.isCloud = "false";
    store.state.zoConfig.downtimes_enabled = true;
    queryClient.clear();
    vi.mocked(resources.search).mockResolvedValue({
      hits: [],
      sources: [{ type: "function", status: "complete", has_more: false }],
      took_ms: 1,
    });
  });
  afterEach(() => {
    config.isEnterprise = edition.enterprise;
    config.isCloud = edition.cloud;
    delete store.state.zoConfig.downtimes_enabled;
  });

  it("finds a folder by name in every module and opens that module's list on it", async () => {
    folderData(
      Object.fromEntries(
        modules.map(([type]) => [type, [{ folderId: `${type}-1`, name: `Payments ${type}` }]]),
      ),
    );
    await setupFolders(everyModule);
    await search("payments");
    const rows = folderRows();
    expect(rows.map((row) => row.id)).toEqual(
      modules.map(([type]) => `command-entry-folder:${type}:${type}-1`),
    );
    for (const [type, route] of modules) {
      const row = rows.find((candidate) => candidate.id?.includes(`:${type}:`))!;
      expect(row.text, type).toContain(`Payments ${type}`);
      expect(row.href, type).toContain(`/${route}?`);
      expect(row.href, type).toContain("org_identifier=acme");
      expect(row.href, type).toContain(`folder=${type}-1`);
    }
  });

  it("lists no folder of a module whose page the palette does not list", async () => {
    folderData({
      dashboards: [{ folderId: "d1", name: "Payments" }],
      downtimes: [{ folderId: "m1", name: "Payments windows" }],
    });
    await setupFolders(everyModule.filter((name) => name !== "downtimes"));
    await search("payments");
    expect(folderRows().map((row) => row.id)).toEqual(["command-entry-folder:dashboards:d1"]);
    expect(vi.mocked(common.list_Folders).mock.calls.map((call) => call[1])).not.toContain(
      "downtimes",
    );
  });

  it("fetches nothing while closed or before anything is typed", async () => {
    folderData({ dashboards: [{ folderId: "d1", name: "Payments" }] });
    const { wrapper } = await setupFolders(everyModule);
    await vi.advanceTimersByTimeAsync(500);
    expect(common.list_Folders).not.toHaveBeenCalled();
    await wrapper.setProps({ open: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(common.list_Folders).not.toHaveBeenCalled();
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(common.list_Folders).not.toHaveBeenCalled();
    await search("payments");
    expect(common.list_Folders).toHaveBeenCalled();
    expect(folderRows()).toHaveLength(1);
  });

  it("matches the name regardless of case and accents, every typed word", async () => {
    folderData({
      alerts: [
        { folderId: "a1", name: "Équipe Payments EU" },
        { folderId: "a2", name: "Payments" },
        { folderId: "a3", name: "Billing" },
      ],
    });
    await setupFolders(everyModule);
    await search("EQUIPE eu");
    expect(folderRows().map((row) => row.text)).toEqual([
      expect.stringContaining("Équipe Payments EU"),
    ]);
    await search("payments");
    expect(folderRows().map((row) => row.id)).toEqual([
      "command-entry-folder:alerts:a2",
      "command-entry-folder:alerts:a1",
    ]);
  });

  it("shows at most three folders per module and eight in all", async () => {
    const many = (type: string) =>
      Array.from({ length: 5 }, (_, i) => ({ folderId: `${type}${i}`, name: `Team ${i}` }));
    folderData(Object.fromEntries(modules.map(([type]) => [type, many(type)])));
    await setupFolders(everyModule);
    await search("team");
    const rows = folderRows();
    expect(rows).toHaveLength(8);
    for (const [type] of modules)
      expect(rows.filter((row) => row.id?.includes(`:${type}:`)).length).toBeLessThanOrEqual(3);
  });

  it("offers an alert folder on the SLO list too, labelled by the page it opens", async () => {
    folderData({ alerts: [{ folderId: "a1", name: "Payments" }] });
    await setupFolders([...everyModule, "sloList"]);
    await search("payments");
    const rows = folderRows();
    expect(rows.map((row) => row.id)).toEqual([
      "command-entry-folder:alerts:a1",
      "command-entry-folder:slos:a1",
    ]);
    expect(rows[0].href).toContain("/alertList?");
    expect(rows[1].href).toContain("/sloList?");
    for (const row of rows) {
      expect(row.href).toContain("org_identifier=acme");
      expect(row.href).toContain("folder=a1");
      expect(row.text).toContain("Payments");
    }
    expect(rows[0].text).toContain("All Alerts");
    expect(rows[1].text).toContain("SLO");
    expect(rows[0].text).not.toEqual(rows[1].text);
    expect(
      vi.mocked(common.list_Folders).mock.calls.filter((call) => call[1] === "alerts"),
    ).toHaveLength(1);
  });

  it("lets the SLO twin of an alert folder fill only the slots the other modules leave", async () => {
    const team = (type: string, count: number) =>
      Array.from({ length: count }, (_, i) => ({ folderId: `${type}${i}`, name: `Team ${i}` }));
    folderData({ dashboards: team("dashboards", 3), alerts: team("alerts", 3) });
    await setupFolders([...everyModule, "sloList"]);
    await search("team");
    expect(folderRows().map((row) => row.id)).toEqual([
      "command-entry-folder:dashboards:dashboards0",
      "command-entry-folder:alerts:alerts0",
      "command-entry-folder:dashboards:dashboards1",
      "command-entry-folder:alerts:alerts1",
      "command-entry-folder:dashboards:dashboards2",
      "command-entry-folder:alerts:alerts2",
      "command-entry-folder:slos:alerts0",
      "command-entry-folder:slos:alerts1",
    ]);
  });

  it("drops the SLO twin when the other modules already fill the row cap", async () => {
    const team = (type: string, count: number) =>
      Array.from({ length: count }, (_, i) => ({ folderId: `${type}${i}`, name: `Team ${i}` }));
    folderData({
      dashboards: team("dashboards", 5),
      alerts: team("alerts", 5),
      reports: team("reports", 5),
    });
    await setupFolders([...everyModule, "sloList"]);
    await search("team");
    const ids = folderRows().map((row) => row.id);
    expect(ids).toHaveLength(8);
    expect(ids.filter((id) => id?.includes(":slos:"))).toEqual([]);
  });

  it("offers no SLO folder when the SLO page is not listed", async () => {
    folderData({ alerts: [{ folderId: "a1", name: "Payments" }] });
    await setupFolders(everyModule);
    await search("payments");
    expect(folderRows().map((row) => row.id)).toEqual(["command-entry-folder:alerts:a1"]);
  });

  it("shows every module that matches once before any module a second folder", async () => {
    const team = (type: string, count: number) =>
      Array.from({ length: count }, (_, i) => ({ folderId: `${type}${i}`, name: `Team ${i}` }));
    folderData({
      dashboards: team("dashboards", 5),
      alerts: team("alerts", 5),
      reports: team("reports", 5),
      synthetics: team("synthetics", 1),
      prompts: team("prompts", 1),
    });
    await setupFolders(everyModule);
    await search("team");
    expect(folderRows().map((row) => row.id)).toEqual([
      "command-entry-folder:dashboards:dashboards0",
      "command-entry-folder:alerts:alerts0",
      "command-entry-folder:reports:reports0",
      "command-entry-folder:synthetics:synthetics0",
      "command-entry-folder:prompts:prompts0",
      "command-entry-folder:dashboards:dashboards1",
      "command-entry-folder:alerts:alerts1",
      "command-entry-folder:reports:reports1",
    ]);
  });

  it("shows no folder error when a list fails or is refused, and still lists the others", async () => {
    vi.mocked(common.list_Folders).mockImplementation((async (_org: string, type: string) => {
      if (type === "alerts") throw Object.assign(new Error("boom"), { response: { status: 500 } });
      if (type === "reports") throw Object.assign(new Error("no"), { response: { status: 403 } });
      return { data: { list: [{ folderId: `${type}-1`, name: "Payments" }] } };
    }) as never);
    await setupFolders(everyModule);
    await search("payments");
    const ids = folderRows().map((row) => row.id);
    expect(ids).toContain("command-entry-folder:dashboards:dashboards-1");
    expect(ids.join()).not.toContain("alerts");
    expect(ids.join()).not.toContain("reports");
    expect(document.body.textContent).not.toContain(enUS.commandPalette.failed);
  });

  it("leaves folders out while a type chip is picked", async () => {
    folderData({ dashboards: [{ folderId: "d1", name: "Payments" }] });
    await setupFolders(everyModule);
    await search("payments");
    expect(folderRows()).toHaveLength(1);
    typeChip("dashboard").click();
    await flushPromises();
    expect(folderRows()).toEqual([]);
  });
});
