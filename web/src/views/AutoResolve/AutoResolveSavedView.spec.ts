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
import { createMemoryHistory, createRouter } from "vue-router";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { queryClient } from "@/composables/query/queryClient";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";

// vi.mock is hoisted above the imports, so its factory has to load the helper itself.
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { getSaved: vi.fn() } });
});
vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { listByFolderId: vi.fn() } });
});

import autoresolve, { type AutoResolveSaved } from "@/services/autoresolve";
import alerts from "@/services/alerts";
import {
  autoresolveSaved,
  autoresolveSavedTrigger,
  autoresolveVersion,
  autoresolveVersionRow,
} from "@/test/unit/fixtures/autoresolveSaved";
import AutoResolveSavedStartsFrom from "@/components/autoresolve/AutoResolveSavedStartsFrom.vue";
import AutoResolveSavedView from "./AutoResolveSavedView.vue";

const service = vi.mocked(autoresolve);

// A push on the app's router does not settle in a spec, so the page gets a router of its own.
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { name: "autoresolve", path: "/autoresolve", component: { render: () => null } },
    { name: "autoresolveSaved", path: "/autoresolve/saved/:id", component: { render: () => null } },
  ],
});

const PageLayoutStub = {
  props: ["title", "back", "icon"],
  template: "<div><slot name='actions' /><slot /></div>",
};

const FIRES = autoresolveSavedTrigger({ id: "t-fires" });
const SUGGESTED = autoresolveSavedTrigger({
  id: "t-suggested",
  kind: "incident",
  alert_id: "a-checkout",
  alert_name: "Checkout errors",
  approved_by: null,
  approved_at_us: null,
});
const PAUSED = autoresolveSavedTrigger({
  id: "t-paused",
  alert_id: "a-p99",
  alert_name: "Latency p99",
  enabled: false,
});
const DELETED = autoresolveSavedTrigger({
  id: "t-deleted",
  alert_id: "a-gone",
  alert_name: null,
  alert_enabled: null,
});
const SAVED = autoresolveSaved({ triggers: [FIRES, SUGGESTED, PAUSED, DELETED] });

const ALERTS = [
  { alert_id: "a-5xx", name: "Gateway 5xx", is_real_time: false },
  { alert_id: "a-disk", name: "Disk full", is_real_time: false },
  { alert_id: "a-live", name: "Live errors", is_real_time: true },
];

const row = (id: string) => wrapper!.find(`[data-test="autoresolve-starts-from-link-${id}"]`);
const sel = (name: string) => `[data-test="autoresolve-starts-from-${name}"]`;
const switchOf = (id: string) => row(id).find(`${sel("switch")} button`);
const refusal = (status: number, message: string) => ({
  response: { status, data: { code: status, message } },
});

let wrapper: VueWrapper | undefined;

const mountView = async (
  saved: AutoResolveSaved = SAVED,
  summary: { slack_approval_available?: boolean; has_slack_channel?: boolean } = {},
) => {
  // Only the first read answers, so what the page shows after a change is the change's own answer.
  service.getSaved.mockReturnValue(new Promise(() => {}));
  service.getSaved.mockResolvedValueOnce(axiosReply(saved));
  service.getSummary.mockResolvedValue(
    axiosReply({
      connections: [],
      region: "local",
      triggers_fire_here: true,
      slack_approval_available: true,
      has_slack_channel: true,
      max_connections: 20,
      ...summary,
    }),
  );
  service.listCorrections.mockResolvedValue(
    axiosReply({ corrections: [], total: 0, can_remove: false }),
  );
  vi.mocked(alerts.listByFolderId).mockResolvedValue(axiosReply({ list: ALERTS }));
  await router.push({ name: "autoresolveSaved", params: { id: saved.id } });
  wrapper = mount(AutoResolveSavedView, {
    attachTo: document.body,
    global: {
      plugins: [i18n, store, router],
      provide: { store },
      stubs: {
        OPageLayout: PageLayoutStub,
        AutoResolveRunsTable: true,
        AutoResolveSavedCorrections: true,
      },
    },
  });
  await flushPromises();
  return wrapper;
};

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  vi.clearAllMocks();
});

describe("AutoResolveSavedView", () => {
  it("lists every link under Starts from: alert, incident, paused and deleted alert", async () => {
    const w = await mountView();

    expect(w.find(sel("person")).exists()).toBe(false);
    expect(row("t-fires").find(sel("alert-name")).text()).toBe("Gateway 5xx");
    expect(row("t-fires").find(sel("line")).text()).toContain(
      "When it fires · Attached by ada@example.com on ",
    );
    expect(row("t-fires").find(sel("paused")).exists()).toBe(false);
    expect(row("t-suggested").find(sel("line")).text()).toBe("Suggested in Slack");
    expect(row("t-paused").find(sel("paused")).text()).toBe("Paused");
    expect(switchOf("t-paused").attributes("aria-checked")).toBe("false");
    expect(row("t-deleted").find(sel("alert-name")).text()).toBe("Alert deleted");
    expect(row("t-deleted").find(sel("switch")).exists()).toBe(false);
    expect(row("t-deleted").find(sel("remove")).exists()).toBe(true);
  });

  it("an AutoResolve without links says a person starts it and offers Add an alert", async () => {
    const w = await mountView(autoresolveSaved({ triggers_fire_here: false }));

    expect(w.find(sel("person")).text()).toBe("A person starts it");
    expect(w.find(sel("add")).attributes("disabled")).toBeUndefined();
    expect(w.find('[data-test="autoresolve-saved-region-notice"]').exists()).toBe(false);
  });

  it("says alerts do not start it in a region that does not run them", async () => {
    const w = await mountView(autoresolveSaved({ triggers: [FIRES], triggers_fire_here: false }));

    expect(w.find('[data-test="autoresolve-saved-region-notice"]').text()).toContain(
      i18n.global.t("autoresolve.saved.regionNotice"),
    );
  });

  it("the switch pauses one link at once and shows the returned view", async () => {
    service.setSavedTriggerEnabled.mockResolvedValue(
      axiosReply({
        ...SAVED,
        triggers: [{ ...FIRES, enabled: false }, SUGGESTED, PAUSED, DELETED],
      }),
    );
    await mountView();

    await switchOf("t-fires").trigger("click");
    await flushPromises();
    expect(service.setSavedTriggerEnabled.mock.calls).toEqual([
      ["default", "s1", "t-fires", false],
    ]);
    expect(row("t-fires").find(sel("paused")).exists()).toBe(true);
  });

  it("Remove asks first, then removes the link", async () => {
    service.removeSavedTrigger.mockResolvedValue(
      axiosReply({ ...SAVED, triggers: [FIRES, SUGGESTED, DELETED] }),
    );
    const w = await mountView();
    const confirm = w.findComponent(AutoResolveSavedStartsFrom).findComponent(ConfirmDialog);

    await row("t-paused").find(sel("remove")).trigger("click");
    expect(confirm.props("modelValue")).toBe(true);
    expect(confirm.props("message")).toContain("Latency p99");
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();

    confirm.vm.$emit("update:ok");
    await flushPromises();
    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s1", "t-paused"]]);
    expect(row("t-paused").exists()).toBe(false);
    expect(row("t-fires").exists()).toBe(true);
  });

  it("Add an alert attaches the chosen alert as kind alert", async () => {
    const added = autoresolveSavedTrigger({
      id: "t-new",
      alert_id: "a-disk",
      alert_name: "Disk full",
    });
    service.addSavedTrigger.mockResolvedValue(
      axiosReply({ ...SAVED, triggers: [...SAVED.triggers, added] }),
    );
    const w = await mountView();

    await w.find(sel("add")).trigger("click");
    await flushPromises();
    const picker = w.findComponent(AutoResolveSavedStartsFrom).findComponent(OSelect);
    // Real-time alerts cannot start an AutoResolve, and Gateway 5xx is attached already.
    expect(picker.props("options")).toEqual([{ label: "Disk full", value: "a-disk" }]);
    expect(w.find(sel("add-confirm")).attributes("disabled")).toBeDefined();

    picker.vm.$emit("update:modelValue", "a-disk");
    await flushPromises();
    await w.find(sel("add-confirm")).trigger("click");
    await flushPromises();
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s1", { alert_id: "a-disk", kind: "alert" }],
    ]);
    expect(row("t-new").find(sel("alert-name")).text()).toBe("Disk full");
    expect(w.find(sel("add-form")).exists()).toBe(false);
  });

  it("says so in the picker when the organization has no alerts", async () => {
    const w = await mountView();
    vi.mocked(alerts.listByFolderId).mockResolvedValue(axiosReply({ list: [] }));

    await w.find(sel("add")).trigger("click");
    await flushPromises();
    expect(w.find(sel("add-form")).text()).toContain(
      i18n.global.t("autoresolve.saved.form.alertsNone"),
    );
  });

  it("shows the server's sentence when a change is refused", async () => {
    const taken =
      "Page the payments lead already starts when this alert fires. An alert that opens incidents can start only one AutoResolve.";
    service.addSavedTrigger.mockRejectedValue(refusal(409, taken));
    service.setSavedTriggerEnabled.mockRejectedValue(refusal(403, "You cannot update this alert."));
    const w = await mountView();

    await w.find(sel("add")).trigger("click");
    await flushPromises();
    w.findComponent(AutoResolveSavedStartsFrom)
      .findComponent(OSelect)
      .vm.$emit("update:modelValue", "a-disk");
    await flushPromises();
    await w.find(sel("add-confirm")).trigger("click");
    await flushPromises();
    expect(w.find(sel("refusal")).text()).toBe(taken);
    expect(w.find(sel("add-form")).exists()).toBe(true);

    await switchOf("t-paused").trigger("click");
    await flushPromises();
    expect(w.find(sel("refusal")).text()).toBe("You cannot update this alert.");
    expect(switchOf("t-paused").attributes("aria-checked")).toBe("false");
  });

  it.each([
    ["Slack approval is unavailable", { slack_approval_available: false }, "slackUnavailable"],
    ["no Slack channel is chosen", { has_slack_channel: false }, "noSlackChannel"],
  ] as const)("cannot attach or resume while %s", async (_case, summary, key) => {
    const w = await mountView(SAVED, summary);

    expect(w.find(sel("add")).attributes("disabled")).toBeDefined();
    expect(w.find(sel("blocked")).text()).toBe(i18n.global.t(`autoresolve.saved.${key}`));
    // Pausing and removing need no Slack, so only the paused link's switch is held.
    expect(switchOf("t-paused").attributes("disabled")).toBeDefined();
    expect(switchOf("t-fires").attributes("disabled")).toBeUndefined();
    expect(row("t-fires").find(sel("remove")).attributes("disabled")).toBeUndefined();
  });
});

describe("AutoResolveSavedView versions", () => {
  const BEHIND = autoresolveSavedTrigger({ id: "t-behind", version_n: 2 });
  const MOVED = autoresolveSavedTrigger({
    id: "t-moved",
    kind: "incident",
    alert_id: "a-p99",
    alert_name: "Latency p99",
    version_n: 3,
    version_moved_by: "sam@example.com",
    version_moved_at_us: (Date.now() - 600_000) * 1000,
  });
  const GONE = autoresolveSavedTrigger({
    id: "t-gone",
    alert_id: "a-gone",
    alert_name: null,
    alert_enabled: null,
  });
  const VERSIONED = autoresolveSaved({ version_n: 3, triggers: [BEHIND, MOVED, GONE] });

  const CLUSTER = { id: "c1", name: "Cluster" };
  const NEW_GOAL = "Restart the payments pods and roll back the last deploy";
  const VERSIONS = [
    autoresolveVersion(),
    autoresolveVersion({ n: 2, connections: [CLUSTER, { id: "c-git", name: "github" }] }),
    autoresolveVersion({
      n: 3,
      goal: NEW_GOAL,
      connections: [CLUSTER, { id: "c-argo", name: "argocd-prod" }],
    }),
  ];
  const ROWS = [
    autoresolveVersionRow({
      n: 3,
      saved_by: "ada@example.com",
      alerts: 1,
      last_move: { by: "sam@example.com", at_us: 1_700_000_900_000_000 },
    }),
    autoresolveVersionRow({ n: 2, alerts: 2 }),
    autoresolveVersionRow(),
  ];

  const versionRow = (n: number) => wrapper!.find(`[data-test="autoresolve-saved-version-${n}"]`);
  const changes = (n: number, part: string) =>
    versionRow(n).find(`[data-test="autoresolve-version-${part}"]`);
  const openChanges = async (n: number) => {
    await versionRow(n)
      .find('[data-test="autoresolve-saved-version-see-changes"]')
      .trigger("click");
    await flushPromises();
  };
  const mountVersioned = (saved: AutoResolveSaved = VERSIONED) => {
    service.listSavedVersions.mockResolvedValue(axiosReply(ROWS));
    service.getSavedVersion.mockImplementation((_org, _id, n) =>
      Promise.resolve(axiosReply(VERSIONS[n - 1])),
    );
    return mountView(saved);
  };

  it("each link shows its version, and a moved link says who moved it", async () => {
    await mountVersioned();

    expect(row("t-behind").find(sel("version")).text()).toBe("v2");
    expect(row("t-moved").find(sel("version")).text()).toBe("v3");
    expect(row("t-gone").find(sel("version")).text()).toBe("v1");
    expect(row("t-behind").find(sel("line")).text()).toContain(
      "When it fires · Attached by ada@example.com on ",
    );
    expect(row("t-moved").find(sel("line")).text()).toMatch(
      /^Suggested in Slack · Moved to v3 by sam@example\.com, 10 min/,
    );
  });

  it("offers Use v3 only on a link that is behind, and moves it to the latest", async () => {
    service.setSavedTriggerVersion.mockResolvedValue(
      axiosReply({
        ...VERSIONED,
        triggers: [
          { ...BEHIND, version_n: 3, version_moved_by: "root@example.com", version_moved_at_us: 1 },
          MOVED,
          GONE,
        ],
      }),
    );
    await mountVersioned();

    expect(row("t-moved").find(sel("use-latest")).exists()).toBe(false);
    expect(row("t-behind").find(sel("use-latest")).text()).toBe("Use v3");

    await row("t-behind").find(sel("use-latest")).trigger("click");
    await flushPromises();
    expect(service.setSavedTriggerVersion.mock.calls).toEqual([["default", "s1", "t-behind", 3]]);
    expect(row("t-behind").find(sel("version")).text()).toBe("v3");
    expect(row("t-behind").find(sel("use-latest")).exists()).toBe(false);
  });

  it("Change version lists every other version and moves the link to the chosen one", async () => {
    service.setSavedTriggerVersion.mockResolvedValue(
      axiosReply({ ...VERSIONED, triggers: [BEHIND, { ...MOVED, version_n: 1 }, GONE] }),
    );
    await mountVersioned();

    await row("t-moved").find(sel("change-version")).trigger("keydown", { key: "Enter" });
    await flushPromises();
    const options = document.body.querySelectorAll<HTMLElement>(
      '[data-test^="autoresolve-starts-from-version-option-"]',
    );
    const shown = Array.from(options, (option) => option.textContent?.trim());
    expect(shown).toEqual(["v2", "v1"]);

    document.body
      .querySelector<HTMLElement>('[data-test="autoresolve-starts-from-version-option-1"]')!
      .click();
    await flushPromises();
    expect(service.setSavedTriggerVersion.mock.calls).toEqual([["default", "s1", "t-moved", 1]]);
    expect(row("t-moved").find(sel("version")).text()).toBe("v1");
  });

  it("gives no version controls to a deleted alert's link, or while there is one version", async () => {
    await mountVersioned();
    expect(row("t-gone").find(sel("use-latest")).exists()).toBe(false);
    expect(row("t-gone").find(sel("change-version")).exists()).toBe(false);
    expect(row("t-gone").find(sel("remove")).exists()).toBe(true);
    wrapper!.unmount();
    queryClient.clear();

    await mountView();
    expect(row("t-fires").find(sel("version")).text()).toBe("v1");
    expect(wrapper!.find(sel("change-version")).exists()).toBe(false);
    expect(wrapper!.find(sel("use-latest")).exists()).toBe(false);
  });

  it("shows the server's sentence when a move is refused", async () => {
    const removed = "An MCP of version 3 was removed. Move this alert to version 4 instead.";
    service.setSavedTriggerVersion.mockRejectedValue(refusal(400, removed));
    const w = await mountVersioned();

    await row("t-behind").find(sel("use-latest")).trigger("click");
    await flushPromises();
    expect(w.find(sel("refusal")).text()).toBe(removed);
    expect(row("t-behind").find(sel("version")).text()).toBe("v2");
  });

  it("lists the versions newest first, with who saved each and the alerts on it", async () => {
    const w = await mountVersioned();

    expect(service.listSavedVersions.mock.calls).toEqual([["default", "s1"]]);
    const rows = w.findAll('li[data-test^="autoresolve-saved-version-"]');
    expect(rows.map((r) => r.attributes("data-test"))).toEqual([
      "autoresolve-saved-version-3",
      "autoresolve-saved-version-2",
      "autoresolve-saved-version-1",
    ]);
    const by = '[data-test="autoresolve-saved-version-by"]';
    const alerts = '[data-test="autoresolve-saved-version-alerts"]';
    const latest = '[data-test="autoresolve-saved-version-latest"]';
    expect(versionRow(3).find(latest).text()).toBe("Latest");
    expect(versionRow(3).find(by).text()).toContain("ada@example.com, ");
    expect(versionRow(3).find(alerts).text()).toBe("1 alert · moved by sam@example.com");
    expect(versionRow(2).find(latest).exists()).toBe(false);
    expect(versionRow(2).find(alerts).text()).toBe("2 alerts");
    expect(versionRow(1).find(alerts).text()).toBe("no alerts");
    // The first version has nothing before it to compare with.
    expect(versionRow(1).find('[data-test="autoresolve-saved-version-see-changes"]').exists()).toBe(
      false,
    );
  });

  it("an AutoResolve with one version shows no Versions row", async () => {
    const w = await mountView();

    expect(w.find('[data-test="autoresolve-saved-versions"]').exists()).toBe(false);
    expect(service.listSavedVersions).not.toHaveBeenCalled();
  });

  it("See changes shows the goal before and after, and the MCPs added and removed", async () => {
    await mountVersioned();
    expect(service.getSavedVersion).not.toHaveBeenCalled();

    await openChanges(3);
    expect(service.getSavedVersion.mock.calls).toEqual(
      expect.arrayContaining([
        ["default", "s1", 3],
        ["default", "s1", 2],
      ]),
    );
    expect(changes(3, "goal-before").text()).toBe(VERSIONS[1].goal);
    expect(changes(3, "goal-after").text()).toBe(NEW_GOAL);
    expect(changes(3, "mcps-added").text()).toContain("argocd-prod");
    expect(changes(3, "mcps-added").text()).not.toContain("Cluster");
    expect(changes(3, "mcps-removed").text()).toContain("github");

    // Version 2 only added an MCP, so it shows no goal and nothing removed.
    await openChanges(2);
    expect(changes(2, "mcps-added").text()).toContain("github");
    expect(changes(2, "goal-before").exists()).toBe(false);
    expect(changes(2, "mcps-removed").exists()).toBe(false);

    await openChanges(3);
    expect(changes(3, "changes").exists()).toBe(false);
  });
});
