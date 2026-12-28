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

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { ref } from "vue";
import { mount, flushPromises } from "@vue/test-utils";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import {
  useDependencyGraph as realUseDependencyGraph,
  type DepGraph,
} from "@/composables/alerts/useDependencyGraph";

const { buildGraph } = realUseDependencyGraph();

// slack: used by 3 alerts (one paused) and a pipeline, uses tpl-http.
// pager: used only by a synthetic check — no alerts at all.
// idle: used by nothing at all.
const graph: DepGraph = buildGraph(
  [
    { alert_id: "a1", name: "cpu", destinations: ["slack"], enabled: true },
    { alert_id: "a2", name: "mem", destinations: ["slack"], enabled: false },
    { alert_id: "a3", name: "disk", destinations: ["slack"], enabled: true },
  ],
  [
    {
      name: "slack",
      type: "http",
      template: "tpl-http",
      uses: [{ consumer: "pipeline", id: "p1", name: "ingest-pipe" }],
    },
    {
      name: "pager",
      type: "http",
      uses: [{ consumer: "synthetic_check", id: "c1", name: "checkout-journey" }],
    },
    {
      name: "escal",
      type: "http",
      uses: [
        { consumer: "oncall_policy", id: "pol1", name: "team01" },
        { consumer: "oncall_team_channel", id: "team01", name: "Platform" },
        { consumer: "downtime", id: "dt1", name: "nightly", folder_id: "f1" },
        { consumer: "incident_integration", id: "ii1", name: "pager-hook" },
        { consumer: "synthetic_check", id: "c9", name: "login-check", folder_id: "f2" },
        { consumer: "composite_alert", id: "ca1", name: "combo", folder_id: "f3" },
        { consumer: "anomaly_detection", id: "an1", name: "spike", folder_id: "f4" },
      ],
    },
    { name: "idle", type: "http" },
  ],
  [{ name: "tpl-http", type: "http" }],
);

const loadGraph = vi.fn();
const listTeams = vi.fn(() => Promise.resolve({ data: [{ id: "team01", name: "Platform" }] }));
vi.mock("@/services/oncall", () => ({
  default: { listTeams: (...args: unknown[]) => listTeams(...(args as [])) },
}));
const deleteAlert = vi.fn(() => Promise.resolve({ data: {} }));
vi.mock("@/services/alerts", () => ({
  default: { delete_by_alert_id: (...args: unknown[]) => deleteAlert(...args) },
}));
// Replace only the composable's fetch; keep the real graph-building helpers
// (buildFocusChain / focusSummary / kind helpers) so behaviour stays honest.
vi.mock("@/composables/alerts/useDependencyGraph", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/alerts/useDependencyGraph")>();
  return {
    ...actual,
    default: () => ({
      graph: ref(graph),
      loading: ref(false),
      error: ref<string | null>(null),
      loadGraph,
      buildGraph: actual.useDependencyGraph().buildGraph,
    }),
  };
});

import DependencyImpactDialog from "./DependencyImpactDialog.vue";

const rowNames = () =>
  [...document.querySelectorAll('[data-test^="dependency-impact-row-"]')].map((el) =>
    el.getAttribute("data-test"),
  );

let wrapper: ReturnType<typeof mount> | null = null;
const mountDialog = (focus: any) => {
  wrapper = mount(DependencyImpactDialog, {
    props: { open: true, focus },
    attachTo: document.body,
    global: { provide: { store }, plugins: [i18n, router] },
  });
  return wrapper;
};

describe("DependencyImpactDialog", () => {
  beforeEach(() => {
    loadGraph.mockClear();
    deleteAlert.mockClear();
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = "";
  });

  it("loads the graph when opened", async () => {
    mountDialog({ kind: "destination", name: "slack" });
    await flushPromises();
    expect(loadGraph).toHaveBeenCalled();
  });

  it("destination focus: only the alerts lane (no self or destination lane)", async () => {
    mountDialog({ kind: "destination", name: "slack" });
    await flushPromises();
    expect(document.querySelector('[data-test="dependency-impact-lane-alert"]')).toBeTruthy();
    // Neither the removed self/focus lane nor a destinations lane is shown.
    expect(document.querySelector('[data-test="dependency-impact-lane-destination"]')).toBeFalsy();
    expect(document.querySelector('[data-test="dependency-impact-lane-template"]')).toBeFalsy();
    expect(rowNames()).toEqual(
      expect.arrayContaining([
        "dependency-impact-row-cpu",
        "dependency-impact-row-mem",
        "dependency-impact-row-disk",
      ]),
    );
  });

  it("destination focus: lists the non-alert consumers the delete guard would name", async () => {
    mountDialog({ kind: "destination", name: "slack" });
    await flushPromises();
    const other = document.querySelector('[data-test="dependency-impact-blocker-pipeline"]');
    expect(other?.textContent).toContain("1");
  });

  it("destination used only by a synthetic check never says 'No alerts'", async () => {
    mountDialog({ kind: "destination", name: "pager" });
    await flushPromises();
    // The alerts lane does not render at all — there is nothing to say "No alerts" about.
    expect(document.querySelector('[data-test="dependency-impact-lane-alert"]')).toBeFalsy();
    expect(document.querySelector('[data-test="dependency-impact-no-consumers"]')).toBeFalsy();
    const section = document.querySelector(
      '[data-test="dependency-impact-blocker-synthetic_check"]',
    );
    expect(section?.textContent).toContain("checkout-journey");
    expect(document.body.textContent).not.toContain("No alerts");
  });

  it("destination used only by a synthetic check counts it in the header, not '0 alerts'", async () => {
    mountDialog({ kind: "destination", name: "pager" });
    await flushPromises();
    const subtitle = document.querySelector('[data-test="dependency-impact-subtitle"]');
    expect(subtitle?.textContent).not.toContain("0 alert");
    expect(subtitle?.textContent).toContain("1 synthetic check");
  });

  it("destination used by nothing at all shows the blanket empty state", async () => {
    mountDialog({ kind: "destination", name: "idle" });
    await flushPromises();
    expect(document.querySelector('[data-test="dependency-impact-no-consumers"]')).toBeTruthy();
  });

  it("template focus: destinations → alerts grouped by destination (no template lane)", async () => {
    mountDialog({ kind: "template", name: "tpl-http" });
    await flushPromises();
    // The self/template lane is gone; the flow starts at Destinations.
    expect(document.querySelector('[data-test="dependency-impact-lane-template"]')).toBeFalsy();
    expect(document.querySelector('[data-test="dependency-impact-lane-destination"]')).toBeTruthy();
    // The alerts lane carries a box grouped by the destination.
    expect(document.querySelector('[data-test="dependency-impact-group-slack"]')).toBeTruthy();
  });

  it("hovering a destination highlights its alert group; leaving clears it", async () => {
    mountDialog({ kind: "template", name: "tpl-http" });
    await flushPromises();
    const group = document.querySelector(
      '[data-test="dependency-impact-group-slack"]',
    ) as HTMLElement;
    const card = document.querySelector(
      '[data-test="dependency-impact-lane-destination"] [data-test="dependency-impact-card-slack"]',
    ) as HTMLElement;
    expect(group.className).not.toContain("bg-surface-accent");
    card.dispatchEvent(new MouseEvent("mouseenter"));
    await flushPromises();
    expect(group.className).toContain("bg-surface-accent");
    // Nothing stays highlighted once the cursor leaves.
    card.dispatchEvent(new MouseEvent("mouseleave"));
    await flushPromises();
    expect(group.className).not.toContain("bg-surface-accent");
  });

  it("hovering an alert highlights its destination card, not the box", async () => {
    mountDialog({ kind: "template", name: "tpl-http" });
    await flushPromises();
    const card = document.querySelector(
      '[data-test="dependency-impact-lane-destination"] [data-test="dependency-impact-card-slack"]',
    ) as HTMLElement;
    const group = document.querySelector(
      '[data-test="dependency-impact-group-slack"]',
    ) as HTMLElement;
    const alertRow = document.querySelector(
      '[data-test="dependency-impact-group-slack"] [data-test="dependency-impact-row-cpu"]',
    ) as HTMLElement;
    alertRow.dispatchEvent(new MouseEvent("mouseenter"));
    await flushPromises();
    // The alert's destination card lights up…
    expect(card.className).toContain("bg-surface-accent");
    // …but the box it sits in is NOT filled (that's reserved for hovering the dest).
    expect(group.className).not.toContain("bg-surface-accent");
  });

  it("clicking a destination scrolls its alert group into view", async () => {
    mountDialog({ kind: "template", name: "tpl-http" });
    await flushPromises();
    const group = document.querySelector(
      '[data-test="dependency-impact-group-slack"]',
    ) as HTMLElement;
    // jsdom doesn't implement scrollIntoView, so provide it as a mock.
    const scrollSpy = vi.fn();
    group.scrollIntoView = scrollSpy;
    (
      document.querySelector(
        '[data-test="dependency-impact-lane-destination"] [data-test="dependency-impact-card-slack"]',
      ) as HTMLElement
    ).click();
    await flushPromises();
    expect(scrollSpy).toHaveBeenCalled();
  });

  it("search keeps the Destinations and Alerts lanes in sync", async () => {
    // slack has alert 'cpu'; a search matching that alert must keep slack visible
    // in BOTH the destinations lane and as an alerts box.
    mountDialog({ kind: "template", name: "tpl-http" });
    await flushPromises();
    const input = document.querySelector(
      '[data-test="dependency-impact-search"] input',
    ) as HTMLInputElement;
    input.value = "cpu";
    input.dispatchEvent(new Event("input"));
    await flushPromises();
    expect(
      document.querySelector(
        '[data-test="dependency-impact-lane-destination"] [data-test="dependency-impact-card-slack"]',
      ),
    ).toBeTruthy();
    expect(document.querySelector('[data-test="dependency-impact-group-slack"]')).toBeTruthy();
  });

  it("filters rows by the search box", async () => {
    mountDialog({ kind: "destination", name: "slack" });
    await flushPromises();
    const input = document.querySelector(
      '[data-test="dependency-impact-search"] input',
    ) as HTMLInputElement;
    input.value = "cpu";
    input.dispatchEvent(new Event("input"));
    await flushPromises();
    expect(rowNames()).toContain("dependency-impact-row-cpu");
    expect(rowNames()).not.toContain("dependency-impact-row-mem");
  });

  it("opens a redirect in a new browser tab", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    mountDialog({ kind: "destination", name: "slack" });
    await flushPromises();
    (document.querySelector('[data-test="dependency-impact-open-cpu"]') as HTMLElement).click();
    expect(openSpy).toHaveBeenCalledWith(expect.any(String), "_blank", "noopener,noreferrer");
    openSpy.mockRestore();
  });

  it("emits update:open=false when Close is clicked", async () => {
    const w = mountDialog({ kind: "destination", name: "slack" });
    await flushPromises();
    (document.querySelector('[data-test="dependency-impact-close"]') as HTMLElement).click();
    expect(w.emitted("update:open")?.at(-1)).toEqual([false]);
  });

  const confirmDelete = async (name: string) => {
    (
      document.querySelector(`[data-test="dependency-impact-delete-${name}"]`) as HTMLElement
    ).click();
    await flushPromises();
    (
      document.querySelector(
        '[data-test="confirm-dialog"] [data-test="o-dialog-primary-btn"]',
      ) as HTMLElement
    ).click();
    await flushPromises();
  };

  const openDeleteConfirm = async (name: string) => {
    (
      document.querySelector(`[data-test="dependency-impact-delete-${name}"]`) as HTMLElement
    ).click();
    await flushPromises();
    return wrapper!.findComponent({ name: "ConfirmDialog" });
  };

  it("names the alert and its kind in the delete confirm, with a destructive button", async () => {
    mountDialog({ kind: "destination", name: "slack" });
    await flushPromises();
    const confirm = await openDeleteConfirm("cpu");
    expect(confirm.props("messageKeypath")).toBe("alert_dependencies.deleteAlertMessage");
    expect(confirm.props("messageName")).toBe("cpu");
    expect(confirm.props("okVariant")).toBe("destructive");
  });

  it("names a destination as a destination in the delete confirm", async () => {
    mountDialog({ kind: "template", name: "tpl-http" });
    await flushPromises();
    const confirm = await openDeleteConfirm("slack");
    expect(confirm.props("messageKeypath")).toBe("alert_dependencies.deleteDestinationMessage");
    expect(confirm.props("messageName")).toBe("slack");
  });

  it("names a template as a template in the delete confirm", async () => {
    const w = mountDialog({ kind: "alert", alertId: "a1" });
    await flushPromises();
    // No lane lists templates today, so the request goes straight to the handler.
    (w.vm as any).$.setupState.requestDelete({
      id: "t:tpl-http",
      kind: "template",
      name: "tpl-http",
    });
    await flushPromises();
    const confirm = w.findComponent({ name: "ConfirmDialog" });
    expect(confirm.props("messageKeypath")).toBe("alert_dependencies.deleteTemplateMessage");
    expect(confirm.props("messageName")).toBe("tpl-http");
  });

  it("keeps the name and kind in the confirm after cancel, while it fades out", async () => {
    mountDialog({ kind: "template", name: "tpl-http" });
    await flushPromises();
    const confirm = await openDeleteConfirm("slack");
    (
      document.querySelector(
        '[data-test="confirm-dialog"] [data-test="o-dialog-secondary-btn"]',
      ) as HTMLElement
    ).click();
    await flushPromises();
    expect(confirm.props("modelValue")).toBe(false);
    expect(confirm.props("messageName")).toBeUndefined();
    // The real ConfirmDialog keeps what it showed while open, so the fade-out still reads right.
    const shown = (confirm.vm as any).shown;
    expect(shown.messageKeypath).toBe("alert_dependencies.deleteDestinationMessage");
    expect(shown.messageName).toBe("slack");
    expect(confirm.findComponent({ name: "ODialog" }).props("title")).toContain("slack");
  });

  it("closes when the row deleted IS the entity the dialog is focused on", async () => {
    const w = mountDialog({ kind: "alert", alertId: "a1" });
    await flushPromises();

    await confirmDelete("cpu");

    // The focus id has to be read before the prune: afterwards the focused entity
    // is out of the graph, so re-deriving it finds nothing to match on.
    expect(w.emitted("update:open")).toEqual([[false]]);
  });

  it("holds each in-flight row disabled when a second delete starts", async () => {
    let finishFirst!: (value: unknown) => void;
    deleteAlert.mockImplementationOnce(
      () => new Promise((resolve) => (finishFirst = resolve)) as Promise<{ data: object }>,
    );
    mountDialog({ kind: "destination", name: "slack" });
    await flushPromises();

    await confirmDelete("cpu");
    await confirmDelete("mem");

    // mem's delete has landed; cpu's has not, so cpu must not offer its button
    // again — a second DELETE would 404 and error-toast a delete that worked.
    expect(rowNames()).not.toContain("dependency-impact-row-mem");
    expect(document.querySelector('[data-test="dependency-impact-delete-cpu"]')).toBeFalsy();

    finishFirst({ data: {} });
    await flushPromises();
    expect(rowNames()).not.toContain("dependency-impact-row-cpu");
  });

  it("deleting an alert prunes it in place — no refetch, no reload of the lanes", async () => {
    const w = mountDialog({ kind: "destination", name: "slack" });
    await flushPromises();
    loadGraph.mockClear();

    (document.querySelector('[data-test="dependency-impact-delete-cpu"]') as HTMLElement).click();
    await flushPromises();
    (
      document.querySelector(
        '[data-test="confirm-dialog"] [data-test="o-dialog-primary-btn"]',
      ) as HTMLElement
    ).click();
    await flushPromises();

    expect(deleteAlert).toHaveBeenCalled();
    // The row leaves the lane without the graph being fetched again.
    expect(loadGraph).not.toHaveBeenCalled();
    expect(rowNames()).not.toContain("dependency-impact-row-cpu");
    expect(rowNames()).toContain("dependency-impact-row-mem");
    // The host is told what went, so a list only reloads when its own kind did.
    expect(w.emitted("deleted")).toEqual([["alert"]]);
    expect(w.emitted("update:open")).toBeUndefined();
  });

  describe("consumer rows", () => {
    const click = async (name: string) => {
      const row = document.querySelector(
        `[data-test="dependency-impact-row-${name}"]`,
      ) as HTMLElement;
      row.click();
      await flushPromises();
      return row;
    };

    it.each([
      ["Platform", "/oncall/teams/team01/escalation", {}],
      ["team01", "/oncall/teams/team01/escalation", {}],
      ["nightly", "/downtimes/dt1", { folder: "f1" }],
      ["ingest-pipe", "/pipeline/pipelines/edit", { id: "p1" }],
      ["combo", "/alerts/detail/ca1", { folder: "f3" }],
      ["login-check", "/synthetics/c9/results", { folder: "f2" }],
      ["spike", "/alerts/anomaly/edit/an1", { folder: "f4" }],
      ["pager-hook", "/alert-sources", { search: "pager-hook" }],
    ])("%s row opens its page in a new tab and keeps the dialog", async (name, path, query) => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const w = mountDialog({
        kind: "destination",
        name: name === "ingest-pipe" ? "slack" : "escal",
      });
      await flushPromises();
      await click(name);
      const [href, target, features] = open.mock.calls[0] as string[];
      const u = new URL(href, "http://x");
      expect(u.pathname).toContain(path);
      expect(Object.fromEntries(u.searchParams)).toMatchObject({
        org_identifier: "default",
        ...query,
      });
      expect([target, features]).toEqual(["_blank", "noopener,noreferrer"]);
      expect(w.emitted("update:open")).toBeUndefined();
      open.mockRestore();
    });

    it("shows the team name for a policy row instead of its id", async () => {
      mountDialog({ kind: "destination", name: "escal" });
      await flushPromises();
      expect(
        document.querySelector('[data-test="dependency-impact-blocker-oncall_policy"]')
          ?.textContent,
      ).toContain("Platform");
    });

    it("refetches team names when the dialog opens again", async () => {
      const w = mountDialog({ kind: "destination", name: "escal" });
      await flushPromises();
      listTeams.mockResolvedValueOnce({ data: [{ id: "team01", name: "Core" }] });
      await w.setProps({ open: false });
      await w.setProps({ open: true });
      await flushPromises();
      expect(
        document.querySelector('[data-test="dependency-impact-blocker-oncall_policy"]')
          ?.textContent,
      ).toContain("Core");
    });

    const typeSearch = async (term: string) => {
      const input = document.querySelector(
        '[data-test="dependency-impact-search"] input',
      ) as HTMLInputElement;
      input.value = term;
      input.dispatchEvent(new Event("input"));
      await flushPromises();
    };
    const section = (kind: string) =>
      document.querySelector(`[data-test="dependency-impact-blocker-${kind}"]`);

    it("search hides non-matching consumer rows and empty sections", async () => {
      mountDialog({ kind: "destination", name: "escal" });
      await flushPromises();
      await typeSearch("night");
      expect(rowNames()).toEqual(["dependency-impact-row-nightly"]);
      expect(section("synthetic_check")).toBeFalsy();
      // No alert matches, but a consumer row does: the empty alerts lane is not shown above it.
      expect(document.querySelector('[data-test="dependency-impact-lane-alert"]')).toBeFalsy();
      await typeSearch("zzz");
      expect(rowNames()).toEqual([]);
      expect(document.querySelector('[data-test="dependency-impact-no-matches"]')).toBeTruthy();
    });

    it("search matches a policy row by its team name", async () => {
      mountDialog({ kind: "destination", name: "escal" });
      await flushPromises();
      await typeSearch("platf");
      expect(section("oncall_policy")).toBeTruthy();
      expect(section("downtime")).toBeFalsy();
    });
  });
});
