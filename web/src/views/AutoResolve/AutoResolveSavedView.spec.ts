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
import AutoResolveRemoveLinkDialog from "@/components/autoresolve/AutoResolveRemoveLinkDialog.vue";
import { relativeTimeText } from "@/lib/core/Table/cells/relativeTime";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";

// vi.mock is hoisted above the imports, so its factory has to load the helper itself.
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { getSaved: vi.fn() } });
});
vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { listByFolderId: vi.fn() } });
});

import autoresolve, {
  type AutoResolveSaved,
  type AutoResolveSummary,
} from "@/services/autoresolve";
import alerts from "@/services/alerts";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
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
  template: "<div><slot name='actions' /><slot name='actions-overflow' /><slot /></div>",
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
const UNSEEN = autoresolveSavedTrigger({
  id: "t-unseen",
  alert_id: "a-unseen",
  alert_name: null,
  alert_enabled: null,
  alert_hidden: true,
});
const SAVED = autoresolveSaved({ triggers: [FIRES, SUGGESTED, PAUSED, DELETED] });
const SAVED_BY_ME = autoresolveSaved({
  triggers: [FIRES, DELETED],
  connections: [
    { id: "c1", name: "Cluster" },
    { id: "c8", name: "Old pager", removed: true },
  ],
});

const ALERTS = [
  { alert_id: "a-5xx", name: "Gateway 5xx", is_real_time: false },
  { alert_id: "a-disk", name: "Disk full", is_real_time: false },
  { alert_id: "a-live", name: "Live errors", is_real_time: true },
];

const row = (id: string) => wrapper!.find(`[data-test="autoresolve-starts-from-link-${id}"]`);
const sel = (name: string) => `[data-test="autoresolve-starts-from-${name}"]`;
const switchOf = (id: string) => row(id).find(`${sel("switch")} button`);
const APPROVAL = '[data-test="autoresolve-saved-approval-asked"]';
const RUN_PAGE =
  "Approvals show on the run page in OpenObserve. Set up Slack to get them in Slack too.";
const refusal = (status: number, message: string) => ({
  response: { status, data: { code: status, message } },
});

let wrapper: VueWrapper | undefined;

const mountView = async (
  saved: AutoResolveSaved = SAVED,
  summary: Partial<AutoResolveSummary> = {},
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

  it("a link to an alert the person cannot see says so, with no switch and no Remove", async () => {
    await mountView(autoresolveSaved({ triggers: [UNSEEN, DELETED] }));

    expect(row("t-unseen").find(sel("alert-name")).text()).toBe("An alert you cannot see");
    expect(row("t-unseen").find(sel("line")).text()).toContain("When it fires");
    expect(row("t-unseen").find(sel("switch")).exists()).toBe(false);
    expect(row("t-unseen").find(sel("remove")).exists()).toBe(false);
    expect(row("t-deleted").find(sel("alert-name")).text()).toBe("Alert deleted");
    expect(row("t-deleted").find(sel("remove")).exists()).toBe(true);
  });

  it.each([
    [
      "an MCP the person may not change through",
      autoresolveSaved({
        connections: [
          { id: "c1", name: "Cluster" },
          { id: "c9", name: "Deploys" },
        ],
      }),
      "To delete this, you need permission to make changes through the Deploys MCP.",
    ],
    [
      "an alert the person cannot see",
      autoresolveSaved({ triggers: [FIRES, UNSEEN] }),
      "To delete this, you need permission to update every alert it starts from.",
    ],
    ["every right, and an MCP that was removed", SAVED_BY_ME, null],
  ])("Delete is held, with the reason, by %s", async (_case, saved, reason) => {
    const mine = [{ id: "c1", name: "Cluster", can_approve: true }];
    const w = await mountView(saved, { connections: mine });

    const remove = w.get('[data-test="autoresolve-saved-delete"]');
    expect(remove.attributes("disabled")).toBe(reason === null ? undefined : "");
    const held = w.get('[data-test="autoresolve-saved-delete-wrap"]').findComponent(OTooltip);
    expect(held.exists()).toBe(reason !== null);
    if (reason !== null) expect(held.props("content")).toBe(reason);
  });

  it("an AutoResolve without links says a person starts it and offers Add an alert", async () => {
    const w = await mountView(autoresolveSaved({ triggers_fire_here: false }));

    expect(w.find(sel("person")).text()).toBe("A person starts it");
    expect(w.find(sel("add")).attributes("disabled")).toBeUndefined();
    expect(w.find(sel("hint")).exists()).toBe(false);
    expect(w.find('[data-test="autoresolve-saved-region-notice"]').exists()).toBe(false);
  });

  it("a paused link says who paused it and when; without a name it reads as before", async () => {
    const pausedAt = Date.now() - 5 * 60_000;
    const byPriya = autoresolveSavedTrigger({
      id: "t-priya",
      alert_id: "a-disk",
      alert_name: "Disk full",
      enabled: false,
      paused_by: "priya@example.com",
      paused_at_us: pausedAt * 1000,
    });
    await mountView(autoresolveSaved({ triggers: [byPriya, PAUSED] }));

    const line = row("t-priya").find(sel("line")).text();
    expect(line).toContain("When it fires");
    expect(line).toContain(
      `Paused by priya@example.com, ${relativeTimeText(pausedAt, Date.now())}`,
    );
    expect(line).toContain("attached by ada@example.com on ");
    expect(row("t-priya").find(sel("paused")).text()).toBe("Paused");

    expect(row("t-paused").find(sel("line")).text()).toContain(
      "When it fires · Attached by ada@example.com on ",
    );
    expect(row("t-paused").find(sel("line")).text()).not.toContain("Paused by");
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
    const confirm = w
      .findComponent(AutoResolveSavedStartsFrom)
      .findComponent(AutoResolveRemoveLinkDialog);

    await row("t-paused").find(sel("remove")).trigger("click");
    expect(confirm.props()).toMatchObject({
      open: true,
      name: "Restart payments pods",
      alertName: "Latency p99",
      others: ["Gateway 5xx", "Checkout errors"],
    });
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();

    confirm.vm.$emit("confirm");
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
    ["Slack approval is off", { slack_approval_available: false }],
    ["no Slack channel is chosen", { has_slack_channel: false }],
  ])("attaches and resumes, with approvals on the run page, when %s", async (_case, summary) => {
    service.setSavedTriggerEnabled.mockResolvedValue(
      axiosReply({ ...SAVED, triggers: [FIRES, SUGGESTED, { ...PAUSED, enabled: true }, DELETED] }),
    );
    const w = await mountView(SAVED, summary);

    expect(w.find(sel("add")).attributes("disabled")).toBeUndefined();
    expect(w.find(APPROVAL).text()).toBe(RUN_PAGE);
    // The Approval row says it once alerts are attached.
    expect(w.find(sel("hint")).exists()).toBe(false);

    await switchOf("t-paused").trigger("click");
    await flushPromises();
    expect(service.setSavedTriggerEnabled.mock.calls).toEqual([
      ["default", "s1", "t-paused", true],
    ]);
    expect(row("t-paused").find(sel("paused")).exists()).toBe(false);
  });

  it("says approvals are asked in Slack when Slack approval is on with a channel", async () => {
    const w = await mountView();

    expect(w.find(APPROVAL).text()).toBe("Asked in the Slack channel for approvals.");
    expect(w.find(sel("hint")).exists()).toBe(false);
  });

  it("says approvals show on the run page beside Add an alert before the first alert", async () => {
    const w = await mountView(autoresolveSaved(), { slack_approval_available: false });

    expect(w.find(sel("hint")).text()).toBe(RUN_PAGE);
    expect(w.find(APPROVAL).exists()).toBe(false);
    expect(w.find(sel("add")).attributes("disabled")).toBeUndefined();
  });
});
