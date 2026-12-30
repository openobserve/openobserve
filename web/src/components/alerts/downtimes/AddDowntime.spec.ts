// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import store from "@/test/unit/helpers/store";
import AddDowntime from "./AddDowntime.vue";
import downtimes from "@/services/downtimes";
import common from "@/services/common";
import { queryClient } from "@/composables/query/queryClient";
import AlertDestinationsField from "@/components/alerts/AlertDestinationsField.vue";
import DowntimeConditionSection from "./DowntimeConditionSection.vue";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import stage8 from "@/test/unit/fixtures/serviceVersions/stage8.json";
import alertsService from "@/services/alerts";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";

// The route guard opens this page only with downtimes on.
vi.mock("@/composables/downtimes/useDowntimesEnabled", async () => {
  const { computed } = await import("vue");
  return { useDowntimesEnabled: () => computed(() => true) };
});

vi.mock("@/services/downtimes", () => ({
  default: {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    cancel: vi.fn(),
    remove: vi.fn(),
    move: vi.fn(),
    preview: vi.fn(),
    resources: vi.fn(),
    values: vi.fn(() => Promise.resolve({ data: { values: [], partial: false } })),
  },
}));

vi.mock("@/services/alert_destination", () => ({
  default: {
    list: vi.fn(() => Promise.resolve({ data: [{ name: "slack-oncall", type: "http" }] })),
    test: vi.fn(),
  },
}));

vi.mock("@/utils/commons", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getFoldersListByType: vi.fn(() => Promise.resolve([])),
}));

vi.mock("@/services/common", async (importOriginal) => {
  const actual = await importOriginal<{ default: Record<string, unknown> }>();
  return {
    ...actual,
    default: {
      ...actual.default,
      list_Folders: vi.fn(() => Promise.resolve({ data: { list: [] } })),
    },
  };
});

const EMPTY_PREVIEW = {
  alerts: [],
  resolved_at_fire_time: [],
  anomalies: [],
  synthetics: [],
  slos: [],
  alerts_total: 0,
  anomalies_total: 0,
  synthetics_total: 0,
  slos_total: 0,
};

const makeRouter = () =>
  createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/downtimes", name: "downtimes", component: { template: "<div />" } },
      { path: "/downtimes/add", name: "addDowntime", component: AddDowntime },
      { path: "/downtimes/:id/edit", name: "editDowntime", component: AddDowntime },
      { path: "/downtimes/:id", name: "downtimeDetail", component: { template: "<div />" } },
    ],
  });

const mountPage = async () => {
  const router = makeRouter();
  await router.push({ name: "addDowntime", query: { org_identifier: "default" } });
  await router.isReady();
  const wrapper = mount(AddDowntime, {
    global: { plugins: [store, router] },
    attachTo: document.body,
  });
  await flushPromises();
  return { wrapper, router };
};

// A click on the submit button runs the tab jump, then jsdom submits the page form.
const save = async (wrapper: ReturnType<typeof mount>) => {
  await wrapper.get('[data-test="add-downtime-save"]').trigger("click");
  await flushPromises();
  // The submit can land a macrotask after the click, so a microtask flush alone may miss it.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushPromises();
};

// The first Save on a new downtime stops on an unseen schedule, so these open it first.
const seeSchedule = async (wrapper: ReturnType<typeof mount>) => {
  await wrapper.get('[data-test="add-downtime-tab-schedule"]').trigger("click");
  await flushPromises();
};

const draftOptions = vi.hoisted(() => ({ last: null as any }));
vi.mock("@/composables/useEditorDraft", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    useEditorDraft: (options: any) => {
      draftOptions.last = options;
      return actual.useEditorDraft(options);
    },
  };
});

describe("AddDowntime", () => {
  beforeEach(() => {
    // An earlier test's unsaved form leaves a draft, whose restore dialog would cover the next page.
    localStorage.clear();
    queryClient.clear();
    vi.mocked(common.list_Folders).mockImplementation(
      (_org: string, type: string) =>
        Promise.resolve({
          data: { list: type === "downtimes" ? [{ folderId: "default", name: "default" }] : [] },
        }) as any,
    );
    vi.mocked(downtimes.preview).mockResolvedValue({ data: EMPTY_PREVIEW } as any);
    vi.mocked(downtimes.create).mockResolvedValue({ data: { id: "2f9K" } } as any);
    vi.mocked(downtimes.create).mockClear();
    vi.mocked(downtimes.preview).mockClear();
    store.state.selectedOrganization = {
      ...store.state.selectedOrganization,
      identifier: "default",
    };
  });

  const dialog = () =>
    document.body.querySelector<HTMLElement>('[data-test="add-downtime-mute-all-dialog"]');
  const dialogButton = async (which: "primary" | "secondary") => {
    dialog()!.querySelector<HTMLButtonElement>(`[data-test="o-dialog-${which}-btn"]`)!.click();
    await flushPromises();
  };

  it("locks the license-locked target modules and reads no synthetics folders", async () => {
    vi.mocked(common.list_Folders).mockClear();
    store.state.zoConfig.features = { synthetics: "locked", anomaly_detection: "locked" };
    try {
      const { wrapper } = await mountPage();
      for (const module of ["synthetics", "anomaly_detections", "slos"]) {
        const item = wrapper.get(`[data-test="add-downtime-module-${module}"]`);
        expect(item.attributes("disabled")).toBeDefined();
      }
      expect(
        wrapper.get('[data-test="add-downtime-module-alerts"]').attributes("disabled"),
      ).toBeUndefined();
      const types = vi.mocked(common.list_Folders).mock.calls.map((call) => call[1]);
      expect(types).not.toContain("synthetics");
      wrapper.unmount();
    } finally {
      delete store.state.zoConfig.features;
    }
  });

  it("drops a prefilled module when a late config locks it", async () => {
    const router = makeRouter();
    await router.push({
      name: "addDowntime",
      query: { org_identifier: "default", module: "synthetics" },
    });
    await router.isReady();
    const wrapper = mount(AddDowntime, {
      global: { plugins: [store, router] },
      attachTo: document.body,
    });
    await flushPromises();
    expect(wrapper.find('[data-test="downtime-target-synthetics"]').exists()).toBe(true);
    try {
      store.state.zoConfig.features = { synthetics: "locked" };
      await flushPromises();
      expect(wrapper.find('[data-test="downtime-target-synthetics"]').exists()).toBe(false);
    } finally {
      delete store.state.zoConfig.features;
      wrapper.unmount();
    }
  });

  it("leaves every target module open while the features are enabled", async () => {
    const { wrapper } = await mountPage();
    for (const module of ["alerts", "synthetics", "anomaly_detections", "slos"]) {
      const item = wrapper.get(`[data-test="add-downtime-module-${module}"]`);
      expect(item.attributes("disabled")).toBeUndefined();
    }
    wrapper.unmount();
  });

  it("counts the reason against the server's 1,000-character cap", async () => {
    const { wrapper } = await mountPage();
    const field = wrapper.get('[data-test="add-downtime-reason"]');
    const textarea = field.element.matches("textarea") ? field : field.get("textarea");
    expect(textarea.attributes("maxlength")).toBe("1000");
    expect(wrapper.text()).toContain("0/1000");
    wrapper.unmount();
  });

  it("asks before muting a whole module and names the impact", async () => {
    vi.mocked(downtimes.preview).mockResolvedValue({
      data: { ...EMPTY_PREVIEW, alerts_total: 12 },
    } as any);
    const { wrapper } = await mountPage();
    await new Promise((resolve) => setTimeout(resolve, 350));
    await flushPromises();
    await seeSchedule(wrapper);
    await save(wrapper);
    expect(downtimes.create).not.toHaveBeenCalled();
    expect(dialog()?.textContent).toContain("Mute every alert in this org?");
    expect(dialog()?.textContent).toContain("Every alert in this organization");
    expect(dialog()?.textContent).toContain("12 alerts today");
    expect(dialog()?.textContent).toContain("Mute all");
    wrapper.unmount();
  });

  it("saves nothing when the dialog is cancelled", async () => {
    const { wrapper } = await mountPage();
    await seeSchedule(wrapper);
    await save(wrapper);
    await dialogButton("secondary");
    expect(downtimes.create).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    wrapper.unmount();
  });

  it("creates the downtime once Mute all is confirmed", async () => {
    const { wrapper } = await mountPage();
    await seeSchedule(wrapper);
    await save(wrapper);
    await dialogButton("primary");
    expect(downtimes.create).toHaveBeenCalledTimes(1);
    const [, body] = vi.mocked(downtimes.create).mock.calls[0];
    expect(body.targets).toEqual([{ module: "alerts", folders: { kind: "all" } }]);
    expect(body.schedule.repeat).toBe("none");
    wrapper.unmount();
  });

  it("targets alerts by tag, offering the alerts' own tags, without asking to mute all", async () => {
    const listed = vi.spyOn(alertsService, "listByFolderId").mockResolvedValue({
      data: {
        list: [
          {
            alert_id: "a1",
            name: "payments-latency",
            folder_id: "default",
            tags: ["component:payments"],
          },
          { alert_id: "a2", name: "ops-disk", folder_id: "default", tags: [] },
        ],
      },
    } as any);
    const { wrapper } = await mountPage();
    await wrapper.get('[data-test="downtime-target-alerts-add-tags"]').trigger("click");
    await flushPromises();
    const picker = () =>
      wrapper
        .findAllComponents(OFormSelect)
        .find((select) => select.props("name") === "targets.alerts.tags")!;
    await vi.waitFor(() =>
      expect(picker().props("options")).toEqual([
        { label: "component:payments", value: "component:payments" },
      ]),
    );
    picker().vm.$emit("create", "component:payments");
    await flushPromises();
    await seeSchedule(wrapper);
    await save(wrapper);
    expect(dialog()).toBeNull();
    expect(downtimes.create).toHaveBeenCalledTimes(1);
    const [, body] = vi.mocked(downtimes.create).mock.calls[0];
    expect(body.targets).toEqual([
      { module: "alerts", folders: { kind: "all" }, tags: ["component:payments"] },
    ]);
    listed.mockRestore();
    wrapper.unmount();
  });

  it("files a new downtime in the first folder a folder-scoped user may use", async () => {
    vi.mocked(common.list_Folders).mockImplementation(
      (_org: string, type: string) =>
        Promise.resolve({
          data: {
            list:
              type === "downtimes" ? [{ folderId: "payments", name: "Payments maintenance" }] : [],
          },
        }) as any,
    );
    const { wrapper } = await mountPage();
    await new Promise((resolve) => setTimeout(resolve, 350));
    await flushPromises();
    const folders = vi.mocked(downtimes.preview).mock.calls.map((call) => call[2]);
    expect(folders.length).toBeGreaterThan(0);
    expect(folders.every((f) => f === "payments")).toBe(true);
    await seeSchedule(wrapper);
    await save(wrapper);
    await dialogButton("primary");
    const [, body] = vi.mocked(downtimes.create).mock.calls[0];
    expect(body.folder_id).toBe("payments");
    wrapper.unmount();
  });

  it("says there is no folder to file in and disables Save when the user may use none", async () => {
    vi.mocked(common.list_Folders).mockImplementation(
      () => Promise.resolve({ data: { list: [] } }) as any,
    );
    const { wrapper } = await mountPage();
    expect(wrapper.get('[data-test="add-downtime-no-folder"]').text()).toContain(
      "No folder you can file a downtime in",
    );
    expect(wrapper.get('[data-test="add-downtime-save"]').attributes("disabled")).toBeDefined();
    await seeSchedule(wrapper);
    await save(wrapper);
    expect(downtimes.create).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("keeps the last preview and asks to finish the condition while a row is incomplete", async () => {
    vi.mocked(downtimes.preview).mockResolvedValue({
      data: {
        ...EMPTY_PREVIEW,
        alerts: [{ id: "a1", name: "payments-api-errors" }],
        alerts_total: 1,
      },
    } as any);
    // Fake timers run the 300 ms preview debounce without spending the test's time budget.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { wrapper } = await mountPage();
      await vi.advanceTimersByTimeAsync(350);
      await flushPromises();
      expect(wrapper.text()).toContain("payments-api-errors");
      const calls = vi.mocked(downtimes.preview).mock.calls.length;
      await wrapper.get('[data-test="downtime-condition-add"]').trigger("click");
      await flushPromises();
      await vi.advanceTimersByTimeAsync(350);
      await flushPromises();
      expect(wrapper.find('[data-test="add-downtime-preview-incomplete"]').text()).toBe(
        "Finish the condition to see a preview.",
      );
      expect(wrapper.text()).toContain("payments-api-errors");
      expect(vi.mocked(downtimes.preview).mock.calls.length).toBe(calls);
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("notifies nobody until a destination is picked", async () => {
    const { wrapper } = await mountPage();
    const section = wrapper.get('[data-test="downtime-notify"]');
    expect(section.text()).toContain("Notify");
    expect(section.text()).toContain("Before it ends");
    expect(wrapper.find('[data-test="downtime-notify-lead"]').exists()).toBe(false);
    await seeSchedule(wrapper);
    await save(wrapper);
    await dialogButton("primary");
    const [, body] = vi.mocked(downtimes.create).mock.calls[0];
    expect(body.notifications).toBeUndefined();
    wrapper.unmount();
  });

  it("turns on the reminder and the end with the first destination and saves them", async () => {
    const { wrapper } = await mountPage();
    wrapper.findComponent(AlertDestinationsField).vm.$emit("update:destinations", ["slack-oncall"]);
    await flushPromises();
    expect(wrapper.find('[data-test="downtime-notify-lead"]').exists()).toBe(true);
    await seeSchedule(wrapper);
    await save(wrapper);
    await dialogButton("primary");
    const [, body] = vi.mocked(downtimes.create).mock.calls[0];
    expect(body.notifications).toEqual({
      destinations: ["slack-oncall"],
      events: { started: false, ending_soon: true, ended: true, cancelled: false, extended: false },
      ending_soon_lead_secs: 600,
    });
    wrapper.unmount();
  });

  it("shows the condition rule under the builder when the block is empty", async () => {
    const { wrapper } = await mountPage();
    await wrapper.get('[data-test="downtime-condition-add"]').trigger("click");
    await flushPromises();
    await save(wrapper);
    expect(downtimes.create).not.toHaveBeenCalled();
    expect(wrapper.get('[data-test="downtime-condition-builder-issues"]').text()).toContain(
      "Add a condition, or remove the condition block.",
    );
    wrapper.unmount();
  });

  it("states a star rule once after a refused save", async () => {
    vi.mocked(downtimes.get).mockResolvedValue({
      data: {
        id: "d1",
        org: "default",
        folder_id: "default",
        name: "Stars",
        targets: [{ module: "alerts", folders: { kind: "all" }, ids: ["a1"] }],
        condition: {
          type: "group",
          op: "and",
          items: [{ type: "pair", key: "host", operator: "=", value: "*" }],
        },
        schedule: {
          repeat: "none",
          starts_at: (Date.now() + 3_600_000) * 1000,
          ends_at: (Date.now() + 7_200_000) * 1000,
          timezone: "UTC",
          duration_secs: 3600,
          weekdays: [],
        },
        show_banner: true,
        version: 1,
        status: "scheduled",
        affected: {
          alerts: [],
          resolved_at_fire_time: [],
          anomalies: [],
          synthetics: [],
          slos: [],
        },
      },
    } as any);
    vi.mocked(downtimes.update).mockReset();
    const router = makeRouter();
    await router.push({
      name: "editDowntime",
      params: { id: "d1" },
      query: { org_identifier: "default", folder: "default" },
    });
    await router.isReady();
    const wrapper = mount(AddDowntime, {
      global: { plugins: [store, router] },
      attachTo: document.body,
    });
    await flushPromises();
    await save(wrapper);
    expect(downtimes.update).not.toHaveBeenCalled();
    // The chip's own copy is for screen readers; the visible alerts are what a user reads.
    const shown = wrapper
      .findAll('[data-test="downtime-condition"] [role="alert"]')
      .filter((alert) => alert.text().includes("A value cannot be a lone *."));
    expect(shown).toHaveLength(1);
    wrapper.unmount();
  });

  it("saves nothing on two Enters in the name field", async () => {
    const { wrapper } = await mountPage();
    await seeSchedule(wrapper);
    await wrapper.get('[data-test="add-downtime-name-trigger"]').trigger("click");
    await wrapper.get('[data-test="add-downtime-name-input"]').setValue("Deploy");
    await wrapper.get('[data-test="add-downtime-name-input"]').trigger("keydown.enter");
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 0));
    (document.activeElement as HTMLElement | null)?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await flushPromises();
    expect(dialog()).toBeNull();
    expect(downtimes.create).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  // jsdom has no implicit submission, so the press submits the form unless the page cancelled it.
  const pressEnter = async (wrapper: ReturnType<typeof mount>, dataTest: string) => {
    const field = wrapper.get(`[data-test="${dataTest}"]`);
    const input = (
      field.element.matches("input") ? field.element : field.get("input").element
    ) as HTMLInputElement;
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    input.dispatchEvent(enter);
    if (!enter.defaultPrevented) input.form?.requestSubmit();
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await flushPromises();
    return enter;
  };

  it("saves nothing on Enter in the duration field or the lead field", async () => {
    const { wrapper } = await mountPage();
    await seeSchedule(wrapper);
    await wrapper.get('[data-test="downtime-schedule-repeat-daily"]').trigger("click");
    wrapper.findComponent(AlertDestinationsField).vm.$emit("update:destinations", ["slack-oncall"]);
    await flushPromises();
    for (const field of ["downtime-schedule-duration", "downtime-notify-lead"]) {
      expect((await pressEnter(wrapper, field)).defaultPrevented).toBe(true);
    }
    expect(dialog()).toBeNull();
    expect(downtimes.create).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("focuses Cancel in the mute-all dialog, so Enter there saves nothing", async () => {
    const { wrapper } = await mountPage();
    await seeSchedule(wrapper);
    await save(wrapper);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await flushPromises();
    const cancel = dialog()!.querySelector('[data-test="o-dialog-secondary-btn"]');
    expect(document.activeElement).toBe(cancel);
    wrapper.unmount();
  });

  it("shows the unseen schedule on the first Save and its window in the dialog", async () => {
    const { wrapper } = await mountPage();
    await save(wrapper);
    expect(dialog()).toBeNull();
    expect(downtimes.create).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="add-downtime-check-schedule"]').exists()).toBe(true);
    expect(wrapper.get('[data-tab-pane="schedule"]').isVisible()).toBe(true);
    await save(wrapper);
    expect(
      dialog()?.querySelector('[data-test="add-downtime-mute-all-window"]')?.textContent,
    ).toMatch(/^\s*Window: Once · /);
    wrapper.unmount();
  });

  it("titles and summarises a service condition by the service's display name", async () => {
    vi.mocked(downtimes.values).mockResolvedValue({ data: stage8.downtime_values } as never);
    const { wrapper } = await mountPage();
    const section = wrapper.findComponent(DowntimeConditionSection);
    const form = (section.vm.$ as unknown as { provides: Record<symbol, any> }).provides[
      FORM_CONTEXT_KEY as symbol
    ];
    form.setFieldValue("condition_open", true);
    await flushPromises();
    form.setFieldValue("condition", {
      type: "pair",
      key: "service",
      operator: "=",
      value: "checkoutservice",
    });
    await flushPromises();
    expect(wrapper.get('[data-test="add-downtime-name-value"]').text()).toMatch(
      /^service=CheckoutService · once /,
    );
    expect(wrapper.text()).toContain("alerts with service=CheckoutService stop notifying.");
    // The condition chip keeps the stored key; only the title and summary use the display name.
    const builder = wrapper.get('[data-test="downtime-condition"]').text();
    expect(wrapper.text().replace(builder, "")).not.toContain("service=checkoutservice");
    wrapper.unmount();
  });

  it("titles a new downtime with its generated name as soon as it has a target", async () => {
    const { wrapper } = await mountPage();
    expect(wrapper.get('[data-test="add-downtime-name-value"]').text()).toMatch(
      /^All alerts · once /,
    );
    wrapper.unmount();
  });

  it("selects no weekday and shows Starts on when the repeat becomes weekly", async () => {
    const { wrapper } = await mountPage();
    await seeSchedule(wrapper);
    await wrapper.get('[data-test="downtime-schedule-repeat-weekly"]').trigger("click");
    await flushPromises();
    for (const day of [1, 2, 3, 4, 5, 6, 7]) {
      const item = wrapper.get(`[data-test="downtime-schedule-weekday-${day}"]`);
      expect(item.attributes("data-state")).toBe("off");
    }
    expect(wrapper.find('[data-test="downtime-schedule-starts-on"]').exists()).toBe(true);
    wrapper.unmount();
  });
  it("sends the loaded version on an edit and offers a reload when the row moved meanwhile", async () => {
    const stored = (version: number, name: string) => ({
      id: "d1",
      org: "default",
      folder_id: "default",
      name,
      targets: [{ module: "alerts", folders: { kind: "all" }, ids: ["a1"] }],
      schedule: {
        repeat: "none",
        starts_at: (Date.now() + 3_600_000) * 1000,
        ends_at: (Date.now() + 7_200_000) * 1000,
        timezone: "UTC",
        duration_secs: 3600,
        weekdays: [],
      },
      show_banner: true,
      created_by: "lin",
      created_at: 1,
      updated_by: "lin",
      updated_at: version,
      version,
      status: "scheduled",
      current_window: null,
      next_window: null,
      matched_alerts: 1,
      matched_anomalies: 0,
      matched_synthetics: 0,
      matched_slos: 0,
      affected: { alerts: [], resolved_at_fire_time: [], anomalies: [], synthetics: [], slos: [] },
    });
    vi.mocked(downtimes.get).mockResolvedValue({ data: stored(3, "Mine") } as any);
    vi.mocked(downtimes.update).mockReset();
    vi.mocked(downtimes.update).mockRejectedValueOnce({
      response: {
        status: 409,
        data: {
          message: "Someone changed this downtime since you loaded it. Reload and try again.",
        },
      },
    });
    const router = makeRouter();
    await router.push({
      name: "editDowntime",
      params: { id: "d1" },
      query: { org_identifier: "default", folder: "default" },
    });
    await router.isReady();
    const wrapper = mount(AddDowntime, {
      global: { plugins: [store, router] },
      attachTo: document.body,
    });
    await flushPromises();

    await save(wrapper);
    expect(downtimes.update).toHaveBeenCalledTimes(1);
    expect(vi.mocked(downtimes.update).mock.calls[0][2].version).toBe(3);
    const banner = wrapper.get('[data-test="add-downtime-stale-banner"]');
    expect(banner.text()).toContain("Someone changed this downtime since you loaded it.");

    vi.mocked(downtimes.get).mockResolvedValue({ data: stored(4, "Theirs") } as any);
    vi.mocked(downtimes.update).mockResolvedValueOnce({ data: {} } as any);
    await wrapper.get('[data-test="add-downtime-reload"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="add-downtime-stale-banner"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="add-downtime-name-value"]').text()).toBe("Theirs");

    await save(wrapper);
    expect(downtimes.update).toHaveBeenCalledTimes(2);
    expect(vi.mocked(downtimes.update).mock.calls[1][2].version).toBe(4);
    wrapper.unmount();
  });
  describe("group scope of a loaded mute", () => {
    const scopedRow = () => ({
      id: "d1",
      org: "default",
      folder_id: "default",
      name: "Quick mute · payments-latency",
      reason: "flaky",
      targets: [{ module: "alerts", folders: { kind: "all" }, ids: ["a1"] }],
      schedule: {
        repeat: "none",
        starts_at: (Date.now() - 600_000) * 1000,
        ends_at: (Date.now() + 3_000_000) * 1000,
        timezone: "UTC",
        duration_secs: 3600,
        weekdays: [],
      },
      alert_groups: [{ alert_id: "a1", group_key: "k1", group_labels: { region: "pune" } }],
      end_on_clear: { alert_id: "a1", group_key: "k1" },
      show_banner: false,
      created_by: "lin",
      created_at: 1,
      updated_by: "lin",
      updated_at: 1,
      version: 2,
      status: "active",
      current_window: null,
      next_window: null,
      matched_alerts: 1,
      matched_anomalies: 0,
      matched_synthetics: 0,
      matched_slos: 0,
      affected: { alerts: [], resolved_at_fire_time: [], anomalies: [], synthetics: [], slos: [] },
    });

    const mountEdit = async (row = scopedRow()) => {
      vi.mocked(downtimes.get).mockResolvedValue({ data: row } as any);
      vi.mocked(downtimes.update).mockReset();
      vi.mocked(downtimes.update).mockResolvedValue({ data: {} } as any);
      const router = makeRouter();
      await router.push({
        name: "editDowntime",
        params: { id: "d1" },
        query: { org_identifier: "default", folder: "default" },
      });
      await router.isReady();
      const wrapper = mount(AddDowntime, {
        global: { plugins: [store, router] },
        attachTo: document.body,
      });
      await flushPromises();
      return wrapper;
    };

    it("shows the scope note and keeps the groups and the end on save", async () => {
      const wrapper = await mountEdit();
      const note = wrapper.get('[data-test="downtime-form-group-scope"]');
      expect(note.text()).toContain("Mutes only 1 group");
      expect(note.text()).toContain("region=pune");
      expect(note.text()).toContain("Ends when this group stops firing.");
      await save(wrapper);
      expect(downtimes.update).toHaveBeenCalledTimes(1);
      const body = vi.mocked(downtimes.update).mock.calls[0][2];
      expect(body.alert_groups).toEqual(scopedRow().alert_groups);
      expect(body.end_on_clear).toEqual(scopedRow().end_on_clear);
      wrapper.unmount();
    });

    it("clears both fields with Mute all groups and saves explicit nulls", async () => {
      const wrapper = await mountEdit();
      await wrapper.get('[data-test="downtime-form-group-scope-clear"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="downtime-form-group-scope"]').exists()).toBe(false);
      await save(wrapper);
      expect(downtimes.update).toHaveBeenCalledTimes(1);
      const body = vi.mocked(downtimes.update).mock.calls[0][2];
      expect(body.alert_groups).toBeNull();
      expect(body.end_on_clear).toBeNull();
      wrapper.unmount();
    });

    it("shows the group-limit error in the note when the items block is closed", async () => {
      const wrapper = await mountEdit();
      expect(wrapper.find('[data-test="downtime-form-group-scope-error"]').exists()).toBe(false);
      await wrapper.get('[data-test="downtime-target-alerts-ids-remove"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="downtime-target-alerts-ids-block"]').exists()).toBe(false);
      const error = wrapper.get('[data-test="downtime-form-group-scope-error"]');
      expect(error.text()).toContain("Mute all groups");
      expect(wrapper.find('[data-test="downtime-form-group-scope-clear"]').exists()).toBe(true);
      await save(wrapper);
      expect(downtimes.update).not.toHaveBeenCalled();
      wrapper.unmount();
    });

    it("describes only the scope that Save sends, one line per alert", async () => {
      const row = {
        ...scopedRow(),
        targets: [{ module: "alerts", folders: { kind: "all" }, ids: ["a1", "a2"] }],
        alert_groups: [
          { alert_id: "a1", group_key: "k1", group_labels: { region: "pune" } },
          { alert_id: "a2", group_key: "k2", group_labels: { region: "oslo" } },
        ],
        // The end names an alert that is not a target, so Save drops it.
        end_on_clear: { alert_id: "a3", group_key: "k3" },
      };
      const wrapper = await mountEdit(row as any);
      const note = wrapper.get('[data-test="downtime-form-group-scope"]');
      expect(note.text().match(/Mutes only 1 group of/g)).toHaveLength(2);
      expect(note.text()).toContain("region=pune");
      expect(note.text()).toContain("region=oslo");
      expect(note.text()).not.toContain("stops firing");
      await save(wrapper);
      const body = vi.mocked(downtimes.update).mock.calls[0][2];
      expect(body.alert_groups).toEqual(row.alert_groups);
      expect(body.end_on_clear).toBeNull();
      wrapper.unmount();
    });

    it("keeps the loaded scope when a restored draft has no scope keys", async () => {
      const wrapper = await mountEdit();
      const drafted = { ...draftOptions.last.snapshot(), reason: "from an old draft" };
      delete drafted.alert_groups;
      delete drafted.end_on_clear;
      await draftOptions.last.apply(drafted, { notKeptPaths: [] });
      await flushPromises();
      await save(wrapper);
      expect(downtimes.update).toHaveBeenCalledTimes(1);
      const body = vi.mocked(downtimes.update).mock.calls[0][2];
      expect(body.reason).toBe("from an old draft");
      expect(body.alert_groups).toEqual(scopedRow().alert_groups);
      expect(body.end_on_clear).toEqual(scopedRow().end_on_clear);
      wrapper.unmount();
    });

    it("lets a restored draft clear the scope with explicit nulls", async () => {
      const wrapper = await mountEdit();
      const drafted = { ...draftOptions.last.snapshot(), alert_groups: null, end_on_clear: null };
      await draftOptions.last.apply(drafted, { notKeptPaths: [] });
      await flushPromises();
      await save(wrapper);
      const body = vi.mocked(downtimes.update).mock.calls[0][2];
      expect(body.alert_groups).toBeNull();
      expect(body.end_on_clear).toBeNull();
      wrapper.unmount();
    });
  });

  it("locks the schedule of a started downtime and keeps its end editable", async () => {
    const started = (startOffsetMs: number) => ({
      id: "d1",
      org: "default",
      folder_id: "default",
      name: "Started",
      targets: [{ module: "alerts", folders: { kind: "all" }, ids: ["a1"] }],
      schedule: {
        repeat: "none",
        starts_at: (Date.now() + startOffsetMs) * 1000,
        ends_at: (Date.now() + 7_200_000) * 1000,
        timezone: "UTC",
        duration_secs: 3600,
        weekdays: [],
      },
      show_banner: true,
      created_by: "lin",
      created_at: 1,
      updated_by: "lin",
      updated_at: 1,
      version: 1,
      status: startOffsetMs < 0 ? "active" : "scheduled",
      current_window: null,
      next_window: null,
      matched_alerts: 1,
      matched_anomalies: 0,
      matched_synthetics: 0,
      matched_slos: 0,
      affected: { alerts: [], resolved_at_fire_time: [], anomalies: [], synthetics: [], slos: [] },
    });
    const open = async (row: ReturnType<typeof started>) => {
      queryClient.clear();
      vi.mocked(downtimes.get).mockResolvedValue({ data: row } as any);
      const router = makeRouter();
      await router.push({
        name: "editDowntime",
        params: { id: "d1" },
        query: { org_identifier: "default", folder: "default" },
      });
      await router.isReady();
      const wrapper = mount(AddDowntime, {
        global: { plugins: [store, router] },
        attachTo: document.body,
      });
      await flushPromises();
      await wrapper.get('[data-test="add-downtime-tab-schedule"]').trigger("click");
      await flushPromises();
      return wrapper;
    };
    const disabled = (wrapper: ReturnType<typeof mount>, dataTest: string) =>
      wrapper.get(`[data-test="${dataTest}"]`).find("input, button").attributes("disabled") !==
      undefined;

    const active = await open(started(-600_000));
    expect(active.find('[data-test="downtime-schedule-locked"]').exists()).toBe(true);
    expect(disabled(active, "downtime-schedule-start-date")).toBe(true);
    expect(disabled(active, "downtime-schedule-end-date")).toBe(false);
    active.unmount();

    const scheduled = await open(started(3_600_000));
    expect(scheduled.find('[data-test="downtime-schedule-locked"]').exists()).toBe(false);
    expect(disabled(scheduled, "downtime-schedule-start-date")).toBe(false);
    scheduled.unmount();
  });
});
