// Copyright 2026 OpenObserve Inc.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, shallowMount, type VueWrapper } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import { withQueryClient } from "@/test/unit/helpers/queryClient";

const push = vi.hoisted(() => vi.fn());
const replace = vi.hoisted(() => vi.fn());
const detection = vi.hoisted(() => vi.fn());
const clusters = vi.hoisted(() => ({ value: [] as object[] }));
const found = vi.hoisted(() => ({ cves: [] as object[], images: [] as object[] }));
const goneLists = vi.hoisted(() => ({ value: null as object | null }));
const query = vi.hoisted(() => ({ value: {} as Record<string, string> }));
const lineWidth = vi.hoisted(() => ({ value: 0 }));
const author = vi.hoisted(() => ({ value: true }));

vi.mock("vue-router", () => ({
  useRoute: () => ({ name: "securityVulnerabilities", query: query.value }),
  useRouter: () => ({ push, replace, resolve: () => ({ href: "/" }) }),
}));
vi.mock("@vueuse/core", async (original) => ({
  ...(await original<object>()),
  useElementSize: () => ({ width: lineWidth }),
}));
vi.mock("@/utils/dashboard/chartDimensionUtils", () => ({
  calculateWidthText: (text: string) => text.length * 7,
}));
vi.mock("@/composables/security/useSecurityAccess", async (original) => ({
  ...(await original<object>()),
  useSecurityAccess: () => ({ canAuthor: author }),
}));
vi.mock("@/services/securityVulnerabilities.queries", () => ({
  vulnerabilitiesQuery: () => ({
    queryKey: ["page"],
    queryFn: async () => ({
      state: "ready",
      snapshot: { newest: 1, end: 1 },
      lists: { ...found, clusters: clusters.value, capped: false, partial: false },
    }),
  }),
  goneVulnerabilitiesQuery: () => ({ queryKey: ["gone"], queryFn: async () => goneLists.value }),
  vulnDetectionQuery: () => ({ queryKey: ["detection"], queryFn: detection }),
}));

import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import SecurityVulnClusters from "@/components/security/SecurityVulnClusters.vue";
import SecurityVulnCveDrawer from "@/components/security/SecurityVulnCveDrawer.vue";
import SecurityNotices, { type SecurityNotice } from "@/components/security/SecurityNotices.vue";
import SecurityVulnerabilities from "./SecurityVulnerabilities.vue";

const LONG = "payments-production-eu-central-1";
const silent = { id: "d1", folderId: "default", enabled: true, hasDestination: false };

const stopped = (id: string) => ({ id, last: 1_796_000_000_000_000, images: 0, stopped: true });

let wrapper: VueWrapper;
async function notices(): Promise<SecurityNotice[]> {
  wrapper = shallowMount(SecurityVulnerabilities, {
    global: {
      plugins: [store, withQueryClient()],
      stubs: {
        OPageLayout: { template: '<div><slot name="subnav" /><slot /></div>' },
        OTabs: { template: "<div><slot /></div>" },
        OTab: { template: "<div><slot /></div>" },
        OTable: {
          template: `<div><slot name="toolbar" /><slot name="subheader" />
            <slot v-for="row in $attrs.data" name="cell-clusters" :row="row" /></div>`,
        },
      },
    },
  });
  await flushPromises();
  return wrapper.findComponent(SecurityNotices).props("notices");
}

function listTwoClusters() {
  const row = (id: string, names: string[]) => ({ id, title: "", packages: [], clusters: names });
  found.cves = [row("CVE-1", ["dev", "prod"]), row("CVE-2", ["dev"])].map((r) => ({
    ...r,
    sev: 4,
    clusters: r.clusters.map((name) => ({ name, images: 1 })),
  }));
  found.images = [row("a:1", ["dev", "prod"]), row("b:1", ["dev"])].map((r) => ({
    ...r,
    clusters: r.clusters.map((name) => ({ name })),
  }));
}
const tableOf = (view: string) =>
  wrapper.findComponent<any>(`[data-test="security-vulnerabilities-${view}"]`).vm.$attrs;
const rowsOf = (view: string) => tableOf(view).data.map((r: { id: string }) => r.id);
const tabCounts = () => wrapper.findAllComponents(OTab).map((tab) => tab.text().match(/\d+$/)![0]);

describe("SecurityVulnerabilities", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    author.value = true;
    clusters.value = [];
    goneLists.value = null;
    Object.assign(found, { cves: [], images: [] });
    query.value = {};
  });

  it.each(["cves", "images"])("finds the %s of a cluster by its name", async (view) => {
    detection.mockResolvedValue(null);
    listTwoClusters();
    query.value = { view, q: "PROD" };
    await notices();
    expect(rowsOf(view)).toEqual([view === "cves" ? "CVE-1" : "a:1"]);
    const line = wrapper.findComponent(SecurityVulnClusters).props("clusters");
    expect(line.map((c) => c.name)).toEqual(["prod", "dev"]);
  });

  it.each([
    ["", [], []],
    ["1", ["CVE-2"], ["b:1"]],
  ])(
    "finds what a stopped cluster shared with one that reports: gone=%s",
    async (gone, cves, images) => {
      detection.mockResolvedValue(null);
      listTwoClusters();
      const left = [{ name: "staging", images: 1, goneSince: 1 }];
      const seenIn = { cves: new Map([["CVE-2", left]]), images: new Map([["b:1", left]]) };
      goneLists.value = { cves: [], images: [], seenIn };
      query.value = { q: "staging", gone };
      await notices();
      expect(rowsOf("cves")).toEqual(cves);
      expect(tabCounts()).toEqual([cves, images].map((rows) => String(rows.length)));
      wrapper.findComponent<any>(OTabs).vm.$emit("update:model-value", "images");
      await flushPromises();
      expect(rowsOf("images")).toEqual(images);
    },
  );

  it.each([
    ["draws what fits", 110, ["dev", "prod"], ["dev", "prod"], undefined],
    ["counts the rest", 180, ["dev", "prod", LONG], ["dev", "prod"], "+1 more"],
    ["leaves room for that count", 170, ["dev", "prod", LONG], ["dev"], "+2 more"],
    ["never cuts two names to one start", 300, [LONG, LONG + 2], [LONG], "+1 more"],
  ])("puts clusters on one line: %s", (_what, width, names, chips, more) => {
    lineWidth.value = width;
    const line = mount(SecurityVulnClusters, {
      props: { clusters: names.map((name) => ({ name })), oneLine: true },
      global: { plugins: [store] },
    });
    const texts = line.findAllComponents(ODimensionChip).map((c) => c.text());
    expect(texts).toEqual(chips);
    const rest = line.find('[data-test="security-vulnerability-clusters-more"]');
    expect(rest.exists() ? rest.text() : undefined).toBe(more);
  });

  it("counts in the tabs and tiles what the search finds, whatever tile is picked", async () => {
    detection.mockResolvedValue(null);
    listTwoClusters();
    clusters.value = [{ id: "dev" }, { id: "prod" }];
    query.value = { q: "prod", severity: "high" };
    await notices();
    expect(rowsOf("cves")).toEqual([]);
    const tiles = wrapper.findComponent<any>('[data-test="security-vulnerabilities-stats"]');
    expect(tiles.props("items").map((s: { value: number }) => s.value)).toEqual([0, 1, 0, 0]);
    expect(tabCounts()).toEqual(["1", "1", "2"]);
  });

  it("keeps a search from CVEs to Images and drops it on Clusters, which has no search box", async () => {
    detection.mockResolvedValue(null);
    listTwoClusters();
    clusters.value = [{ id: "dev" }, { id: "prod" }];
    query.value = { q: "prod" };
    await notices();
    const open = async (view: string) => {
      wrapper.findComponent<any>(OTabs).vm.$emit("update:model-value", view);
      await flushPromises();
    };
    await open("images");
    expect(rowsOf("images")).toEqual(["a:1"]);
    await open("clusters");
    expect(tabCounts()).toEqual(["2", "2", "2"]);
  });

  it("opens a cluster's images from its row, and Back returns to the row", async () => {
    detection.mockResolvedValue(null);
    listTwoClusters();
    const other = {
      id: "c:1",
      title: "",
      packages: [],
      clusters: [{ name: "prod-eu", images: 1 }],
    };
    found.images.push(other);
    found.cves.push({ ...other, id: "CVE-3" });
    clusters.value = [{ id: "dev" }, { id: "prod" }, { id: "prod-eu" }];
    query.value = { view: "clusters" };
    await notices();
    const table = wrapper.findComponent<any>('[data-test="security-vulnerabilities-clusters"]');
    table.vm.$emit("row-click", clusters.value[1]);
    await flushPromises();
    expect(rowsOf("images")).toEqual(["a:1"]);
    expect(tabCounts()).toEqual(["1", "1", "3"]);
    expect(push).toHaveBeenCalledWith({ query: expect.objectContaining({ view: "images" }) });
  });

  it.each([
    ["keeps a search that finds the record", "prod", ["a:1"]],
    ["clears a search that would hide it", "CVE-1", ["a:1", "b:1"]],
  ])("follows a CVE to its image: %s", async (_what, q, images) => {
    detection.mockResolvedValue(null);
    listTwoClusters();
    query.value = { q, cve: "CVE-1" };
    await notices();
    wrapper.findComponent<any>(SecurityVulnCveDrawer).vm.$emit("image", "a:1");
    await flushPromises();
    expect(rowsOf("images")).toEqual(images);
    expect(push).toHaveBeenCalledWith({ query: expect.objectContaining({ image: "a:1" }) });
  });

  it.each([
    ["", false],
    ["1", true],
  ])("shows when a CVE was last seen only beside older ones: gone=%s", async (gone, shown) => {
    detection.mockResolvedValue(null);
    query.value = { gone };
    await notices();
    expect(tableOf("cves").columns.some((c: { id: string }) => c.id === "last")).toBe(shown);
  });

  it("names the clusters that stopped, and drops the offer once their images are listed", async () => {
    detection.mockResolvedValue(null);
    clusters.value = [{ id: "dev", last: 1, images: 1, stopped: false }, stopped("prod")];
    const [one] = await notices();
    expect(one.text).toMatch(/^prod has sent no scan results since /);
    one.onAction!();
    await flushPromises();
    expect(wrapper.findComponent(SecurityNotices).props("notices")[0].onAction).toBeUndefined();
  });

  it("names a few of many stopped clusters", async () => {
    detection.mockResolvedValue(null);
    clusters.value = ["a", "b", "c", "d", "e"].map(stopped);
    const [many] = await notices();
    expect(many.text).toMatch(/^5 clusters .*a \(since .*c \(since .* and 2 more/);
  });

  it.each([
    [200, false],
    [400, true],
  ])("repeats a notice %i px wide in a 300 px row in a tooltip: %s", async (width, repeats) => {
    vi.useFakeTimers();
    const row = mount(SecurityNotices, {
      attachTo: document.body,
      props: { notices: [{ key: "stopped", tone: "warning", text: "prod stopped" }] },
    });
    const text = row.findAll("span").find((s) => s.text() === "prod stopped")!.element;
    Object.defineProperty(text, "scrollWidth", { value: width });
    Object.defineProperty(text, "clientWidth", { value: 300 });
    text.dispatchEvent(new MouseEvent("mouseenter"));
    await vi.advanceTimersByTimeAsync(700);
    expect(!!document.querySelector('[data-test="o-tooltip-content"]')).toBe(repeats);
    row.unmount();
    vi.useRealTimers();
  });

  it("holds the first rows until the detection has answered", async () => {
    let answer: (v: unknown) => void = () => {};
    detection.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    expect(await notices()).toEqual([]);
    const table = () => wrapper.findComponent('[data-test="security-vulnerabilities-cves"]');
    expect(table().attributes("loading")).toBe("true");
    answer(silent);
    await flushPromises();
    expect(table().attributes("loading")).toBe("false");
    expect(wrapper.findComponent(SecurityNotices).props("notices")).toHaveLength(1);
  });

  it("links an author to a detection that has no destination", async () => {
    detection.mockResolvedValue(silent);
    const [notice] = await notices();
    expect(notice.key).toBe("no-destination");
    notice.onAction!();
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({ name: "editAlert", params: { alert_id: "d1" } }),
    );
  });

  it.each([
    ["it has a destination", true, { ...silent, hasDestination: true }],
    ["someone turned it off", true, { ...silent, enabled: false }],
    ["setup has not made it yet", true, null],
    ["the reader cannot edit it", false, silent],
  ])("says nothing when %s", async (_why, canAuthor, answer) => {
    author.value = canAuthor;
    detection.mockResolvedValue(answer);
    expect(await notices()).toEqual([]);
  });
});
