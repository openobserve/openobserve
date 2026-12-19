import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createStore } from "vuex";
import { createRouter, createWebHistory } from "vue-router";
import AddAlertView from "./AddAlertView.vue";
import destinationService from "@/services/alert_destination";
import alertsService from "@/services/alerts";
import templateService from "@/services/alert_templates";
import { queryClient } from "@/composables/query/queryClient";
import { fenceAlertWrite } from "@/services/alerts.readFence";
import { alertKeys } from "@/services/alerts.querykeys";
import { toast } from "@/lib/feedback/Toast/useToast";
import { ALERT_LIST_ALL_STATES } from "@/utils/alerts/alertListLink";
import { ALERT_LIST_SAVED_NEW } from "@/utils/alerts/alertListLanding";
import {
  readEditorDraft,
  writeEditorDraft,
  type EditorDraftScope,
} from "@/utils/drafts/editorDraftStore";
import {
  ALERT_PREFILL_KEY,
  clearAlertPrefill,
  writeAlertPrefill,
} from "@/utils/alerts/alertPrefillStorage";
import { formPrefillRevision, useAlertCreation } from "@/composables/alerts/useAlertCreation";
import { ALERT_PREFILL_VERSION, type AlertPrefill } from "@/ts/interfaces/alertPrefill";

vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: vi.fn(() => () => {}),
}));

vi.mock("@/services/alert_destination", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn(),
    },
  });
});

vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_by_alert_id: vi.fn(),
    },
  });
});

vi.mock("@/services/alert_templates", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn(),
    },
  });
});

describe("AddAlertView.vue", () => {
  let store: any;
  let router: any;

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    vi.mocked(templateService.list).mockResolvedValue({ data: [] } as any);

    store = createStore({
      state: {
        selectedOrganization: {
          identifier: "test-org",
        },
        userInfo: { email: "me@example.com" },
        organizationData: {
          allAlertsListByFolderId: {},
        },
      },
      actions: {
        setAllAlertsListByFolderId: vi.fn(),
      },
    });

    router = createRouter({
      history: createWebHistory(),
      routes: [
        { path: "/", component: { template: "<div>Home</div>" } },
        { path: "/alerts", name: "alertList", component: { template: "<div>Alerts</div>" } },
        {
          path: "/alerts/edit/:alert_id",
          name: "editAlert",
          component: { template: "<div>Edit</div>" },
        },
      ],
    });
  });

  it("should render AddAlert component when destinations are loaded", async () => {
    vi.mocked(destinationService.list).mockResolvedValue({
      data: [{ id: 1, name: "Destination 1" }],
    } as any);

    const wrapper = mount(AddAlertView, {
      global: {
        plugins: [store, router],
        stubs: {
          AddAlert: {
            name: "AddAlert",
            template: '<div class="add-alert-stub"></div>',
          },
        },
      },
    });

    await flushPromises();

    expect(wrapper.find(".add-alert-stub").exists()).toBe(true);
  });

  it("should fetch destinations on mount", async () => {
    vi.mocked(destinationService.list).mockResolvedValue({
      data: [{ id: 1, name: "Destination 1" }],
    } as any);

    mount(AddAlertView, {
      global: {
        plugins: [store, router],
        stubs: {
          AddAlert: true,
        },
      },
    });

    await flushPromises();

    expect(destinationService.list).toHaveBeenCalledWith(
      expect.objectContaining({ org_identifier: "test-org", module: "alert" }),
    );
  });

  it("passes the org templates to the form so the override select has options", async () => {
    vi.mocked(destinationService.list).mockResolvedValue({ data: [] } as any);
    vi.mocked(templateService.list).mockResolvedValue({
      data: [{ name: "slack_alert" }, { name: "email_alert" }],
    } as any);

    const wrapper = mount(AddAlertView, {
      global: {
        plugins: [store, router],
        stubs: {
          AddAlert: {
            name: "AddAlert",
            props: ["templates"],
            template: '<div class="add-alert-stub"></div>',
          },
        },
      },
    });

    await flushPromises();

    expect(templateService.list).toHaveBeenCalledWith(
      expect.objectContaining({ org_identifier: "test-org" }),
    );
    expect(wrapper.findComponent({ name: "AddAlert" }).props("templates")).toEqual([
      { name: "slack_alert" },
      { name: "email_alert" },
    ]);
  });

  it("renders AddAlert even when the org has no destinations", async () => {
    vi.mocked(destinationService.list).mockResolvedValue({
      data: [],
    } as any);

    const wrapper = mount(AddAlertView, {
      global: {
        plugins: [store, router],
        stubs: {
          AddAlert: {
            name: "AddAlert",
            template: '<div class="add-alert-stub"></div>',
          },
        },
      },
    });

    await flushPromises();

    expect(wrapper.find(".add-alert-stub").exists()).toBe(true);
  });

  it("should handle getDestinations error", async () => {
    vi.mocked(destinationService.list).mockRejectedValue(new Error("Network error"));

    const wrapper = mount(AddAlertView, {
      global: {
        plugins: [store, router],
        stubs: {
          AddAlert: true,
        },
      },
    });

    await flushPromises();

    // The component should handle the error gracefully
    // We can verify that destinations list is empty
    expect(wrapper.vm.destinations).toEqual([]);
  });

  it.each([
    ["update:list", ALERT_LIST_SAVED_NEW],
    ["cancel:hideform", undefined],
  ])("opens the unfiltered alert list on %s, so the alert is in view", async (event, saved) => {
    vi.mocked(destinationService.list).mockResolvedValue({
      data: [{ id: 1, name: "Destination 1" }],
    } as any);

    const pushSpy = vi.spyOn(router, "push");

    const wrapper = mount(AddAlertView, {
      global: {
        plugins: [store, router],
        stubs: { AddAlert: { name: "AddAlert", template: '<div class="add-alert-stub"></div>' } },
      },
    });

    await flushPromises();

    wrapper.findComponent({ name: "AddAlert" }).vm.$emit(event);
    await flushPromises();

    expect(pushSpy).toHaveBeenCalledWith({
      name: "alertList",
      query: {
        org_identifier: "test-org",
        folder: "default",
        tab: "all",
        state: ALERT_LIST_ALL_STATES,
        saved,
      },
    });
  });

  describe("cancel from a prefilled form", () => {
    const dashboardPath = "/dashboards/view?org_identifier=test-org&dashboard=d1&folder=f1&tab=t1";
    const panelPrefill = (overrides: Partial<AlertPrefill> = {}): AlertPrefill => ({
      version: ALERT_PREFILL_VERSION,
      source: "panel",
      sourceLabel: "CPU",
      streamType: "logs",
      streamName: "k8s_logs",
      queryType: "sql",
      sql: 'SELECT * FROM "k8s_logs"',
      warnings: [],
      returnTo: dashboardPath,
      ...overrides,
    });

    const cancelAt = async (url: string) => {
      vi.mocked(destinationService.list).mockResolvedValue({ data: [] } as unknown as Awaited<
        ReturnType<typeof destinationService.list>
      >);
      router.addRoute({
        path: "/alerts/add",
        name: "addAlert",
        component: { template: "<div />" },
      });
      router.addRoute({ path: "/dashboards/view", component: { template: "<div />" } });
      await router.push(url);
      const pushSpy = vi.spyOn(router, "push");
      const wrapper = mount(AddAlertView, {
        global: {
          plugins: [store, router],
          stubs: { AddAlert: { name: "AddAlert", template: '<div class="add-alert-stub"></div>' } },
        },
      });
      await flushPromises();
      wrapper.findComponent({ name: "AddAlert" }).vm.$emit("cancel:hideform");
      await flushPromises();
      return pushSpy;
    };

    const alertListPush = {
      name: "alertList",
      query: {
        org_identifier: "test-org",
        folder: "default",
        tab: "all",
        state: ALERT_LIST_ALL_STATES,
      },
    };

    beforeEach(() => clearAlertPrefill());

    it("returns to the dashboard the panel alert was started from", async () => {
      writeAlertPrefill(panelPrefill());
      const pushSpy = await cancelAt("/alerts/add?prefill=panel");
      expect(pushSpy).toHaveBeenCalledWith(dashboardPath);
      expect(pushSpy).not.toHaveBeenCalledWith(alertListPush);
    });

    it("opens the alert list when the prefill names no return path", async () => {
      writeAlertPrefill(panelPrefill({ returnTo: undefined }));
      const pushSpy = await cancelAt("/alerts/add?prefill=panel");
      expect(pushSpy).toHaveBeenCalledWith(alertListPush);
    });

    it("ignores a stored return path when the URL carries no prefill", async () => {
      writeAlertPrefill(panelPrefill());
      const pushSpy = await cancelAt("/alerts/add");
      expect(pushSpy).toHaveBeenCalledWith(alertListPush);
    });

    it("never follows a return path that leaves the app", async () => {
      writeAlertPrefill(panelPrefill({ returnTo: "//evil.example/x" }));
      const pushSpy = await cancelAt("/alerts/add?prefill=panel");
      expect(pushSpy).toHaveBeenCalledWith(alertListPush);
    });
  });

  it("should refresh destinations when event is emitted", async () => {
    vi.mocked(destinationService.list).mockResolvedValue({
      data: [{ id: 1, name: "Destination 1" }],
    } as any);

    const wrapper = mount(AddAlertView, {
      global: {
        plugins: [store, router],
        stubs: {
          AddAlert: {
            name: "AddAlert",
            template:
              '<div class="add-alert-stub" @refresh:destinations="$emit(\'refresh:destinations\')"></div>',
          },
        },
      },
    });

    await flushPromises();

    // Clear previous calls
    vi.mocked(destinationService.list).mockClear();

    wrapper.findComponent({ name: "AddAlert" }).vm.$emit("refresh:destinations");
    await flushPromises();

    expect(destinationService.list).toHaveBeenCalledTimes(1);
  });

  it("should pass correct props to AddAlert", async () => {
    const mockDestinations = [
      { id: 1, name: "Destination 1" },
      { id: 2, name: "Destination 2" },
    ];

    vi.mocked(destinationService.list).mockResolvedValue({
      data: mockDestinations,
    } as any);

    const wrapper = mount(AddAlertView, {
      global: {
        plugins: [store, router],
        stubs: {
          AddAlert: {
            name: "AddAlert",
            template: '<div class="add-alert-stub"></div>',
            props: ["destinations", "isUpdated"],
          },
        },
      },
    });

    await flushPromises();

    const addAlert = wrapper.findComponent({ name: "AddAlert" });
    expect(addAlert.props("destinations")).toEqual(mockDestinations);
    expect(addAlert.props("isUpdated")).toBe(false);
  });

  describe("templates", () => {
    const TemplatesStub = {
      name: "AddAlert",
      props: ["templates"],
      emits: ["refresh:templates"],
      template: '<div class="add-alert-stub"></div>',
    };
    const mountWithTemplates = async () => {
      vi.mocked(destinationService.list).mockResolvedValue({ data: [] } as any);
      const wrapper = mount(AddAlertView, {
        global: { plugins: [store, router], stubs: { AddAlert: TemplatesStub } },
      });
      await flushPromises();
      return wrapper;
    };

    beforeEach(() => queryClient.clear());

    it("hands the org's templates to the form so Template Override has options", async () => {
      vi.mocked(templateService.list).mockResolvedValue({
        data: [{ name: "pagerduty_default" }],
      } as any);
      const wrapper = await mountWithTemplates();

      expect(wrapper.findComponent({ name: "AddAlert" }).props("templates")).toEqual([
        { name: "pagerduty_default" },
      ]);
    });

    it("reads the templates from the server again when the form asks for a refresh", async () => {
      vi.mocked(templateService.list).mockResolvedValue({ data: [{ name: "a" }] } as any);
      const wrapper = await mountWithTemplates();
      vi.mocked(templateService.list).mockResolvedValue({
        data: [{ name: "a" }, { name: "b" }],
      } as any);

      wrapper.findComponent({ name: "AddAlert" }).vm.$emit("refresh:templates");
      await flushPromises();

      expect(wrapper.findComponent({ name: "AddAlert" }).props("templates")).toHaveLength(2);
    });
  });

  describe("edit mode", () => {
    const AddAlertStub = {
      name: "AddAlert",
      props: ["modelValue", "isUpdated", "destinations"],
      template: '<div class="add-alert-stub"></div>',
    };

    const mountEditing = async (alertId = "alert-1", query: Record<string, string> = {}) => {
      await router.push({ name: "editAlert", params: { alert_id: alertId }, query });
      await router.isReady();

      const wrapper = mount(AddAlertView, {
        global: { plugins: [store, router], stubs: { AddAlert: AddAlertStub } },
      });
      await flushPromises();
      return wrapper;
    };

    it("loads the alert itself instead of routing through the list", async () => {
      // The whole point: pressing Edit on the detail page used to mount the
      // list and refetch everything before the form appeared.
      vi.mocked(destinationService.list).mockResolvedValue({ data: [{ id: 1 }] } as any);
      vi.mocked(alertsService.get_by_alert_id).mockResolvedValue({
        data: { name: "my-alert", stream_name: "k8s_logs", stream_type: "logs" },
      } as any);

      const wrapper = await mountEditing();

      expect(alertsService.get_by_alert_id).toHaveBeenCalledWith("test-org", "alert-1", undefined);

      const form = wrapper.findComponent(AddAlertStub);
      expect(form.props("isUpdated")).toBe(true);

      // The whole fetched alert reaches the form, not just its name — the form
      // takes its entire edit prefill from this one object.
      const seeded = form.props("modelValue") as any;
      expect(seeded.name).toBe("my-alert");
      expect(seeded.stream_name).toBe("k8s_logs");
      expect(seeded.stream_type).toBe("logs");
    });

    it("loads the alert when the new-alert form moves on to edit what it just saved", async () => {
      router.addRoute({ path: "/alerts/add", name: "addAlert", component: { template: "<i />" } });
      vi.mocked(destinationService.list).mockResolvedValue({ data: [{ id: 1 }] } as any);
      vi.mocked(alertsService.get_by_alert_id).mockResolvedValue({
        data: { id: "a-new", name: "just-saved" },
      } as any);
      await router.push({ name: "addAlert" });
      const wrapper = mount(AddAlertView, {
        global: { plugins: [store, router], stubs: { AddAlert: AddAlertStub } },
      });
      await flushPromises();
      expect(wrapper.findComponent(AddAlertStub).props("isUpdated")).toBe(false);

      await router.replace({ name: "editAlert", params: { alert_id: "a-new" } });
      await flushPromises();

      expect(alertsService.get_by_alert_id).toHaveBeenCalledWith("test-org", "a-new", undefined);
      const form = wrapper.findComponent(AddAlertStub);
      expect(form.props("isUpdated")).toBe(true);
      expect(form.props("modelValue")).toMatchObject({ name: "just-saved" });

      await router.push({ name: "addAlert" });
      await flushPromises();

      const fresh = wrapper.findComponent(AddAlertStub);
      expect(fresh.props("isUpdated")).toBe(false);
      expect(fresh.props("modelValue")).toBeUndefined();
    });

    it("fetches the alert with the folder it was opened from", async () => {
      // The server checks folder-scoped grants against this folder; without it they never match.
      vi.mocked(destinationService.list).mockResolvedValue({ data: [{ id: 1 }] } as any);
      vi.mocked(alertsService.get_by_alert_id).mockResolvedValue({ data: { name: "a" } } as any);

      await mountEditing("alert-1", { folder: "team-a" });

      expect(alertsService.get_by_alert_id).toHaveBeenCalledWith("test-org", "alert-1", "team-a");
    });

    it("does not fetch an alert when creating one", async () => {
      vi.mocked(destinationService.list).mockResolvedValue({ data: [{ id: 1 }] } as any);
      await router.push({ name: "alertList" });

      mount(AddAlertView, {
        global: { plugins: [store, router], stubs: { AddAlert: AddAlertStub } },
      });
      await flushPromises();

      expect(alertsService.get_by_alert_id).not.toHaveBeenCalled();
    });

    it("holds the form back until the alert has arrived", async () => {
      vi.mocked(destinationService.list).mockResolvedValue({ data: [{ id: 1 }] } as any);
      let resolveAlert: (value: any) => void = () => {};
      vi.mocked(alertsService.get_by_alert_id).mockReturnValue(
        new Promise((resolve) => {
          resolveAlert = resolve;
        }) as any,
      );

      await router.push({ name: "editAlert", params: { alert_id: "alert-1" } });
      const wrapper = mount(AddAlertView, {
        global: { plugins: [store, router], stubs: { AddAlert: AddAlertStub } },
      });
      await flushPromises();

      // Rendering the form early would flash an empty create-form first; a static outline stands in, Save off.
      expect(wrapper.find(".add-alert-stub").exists()).toBe(false);
      const skeleton = () => wrapper.find('[data-test="add-alert-skeleton"]');
      expect(skeleton().exists()).toBe(true);
      expect(skeleton().get('[data-test="add-alert-skeleton-save"]').attributes()).toHaveProperty(
        "disabled",
      );

      resolveAlert({ data: { name: "my-alert" } });
      await vi.waitFor(() => expect(wrapper.find(".add-alert-stub").exists()).toBe(true));
      expect(skeleton().exists()).toBe(false);
    });

    it("an alert read answered after an AutoObserve Apply or Undo is read again, so the form gets the new values (F2)", async () => {
      vi.mocked(destinationService.list).mockResolvedValue({ data: [{ id: 1 }] } as any);
      let answerLate: (value: any) => void = () => {};
      vi.mocked(alertsService.get_by_alert_id)
        .mockReturnValueOnce(new Promise((resolve) => (answerLate = resolve)) as any)
        .mockResolvedValue({
          data: { name: "my-alert", trigger_condition: { period: 15 } },
        } as any);
      await router.push({ name: "editAlert", params: { alert_id: "alert-1" } });
      const wrapper = mount(AddAlertView, {
        global: { plugins: [store, router], stubs: { AddAlert: AddAlertStub } },
      });
      await flushPromises();
      await fenceAlertWrite(queryClient, "test-org", async () => "undone");
      answerLate({ data: { name: "my-alert", trigger_condition: { period: 5 } } });
      await flushPromises();
      const seeded = wrapper.findComponent(AddAlertStub).props("modelValue") as any;
      expect(seeded.trigger_condition.period).toBe(15);
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });

    it("an alert that keeps changing while it loads shows the load failure, never an older copy (F2)", async () => {
      vi.mocked(destinationService.list).mockResolvedValue({ data: [{ id: 1 }] } as any);
      const key = alertKeys.detail("test-org", "alert-1");
      queryClient.setQueryData(key, { name: "my-alert", version: 0 });
      await queryClient.invalidateQueries({ queryKey: key, refetchType: "none" });
      let version = 0;
      vi.mocked(alertsService.get_by_alert_id).mockImplementation((() => {
        version += 1;
        void fenceAlertWrite(queryClient, "test-org", async () => "applied");
        return Promise.resolve({ data: { name: "my-alert", version } });
      }) as any);
      const wrapper = await mountEditing();
      await flushPromises();
      expect(wrapper.find(".add-alert-stub").exists()).toBe(false);
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });

    it("sends the user back to the list when the alert cannot be loaded", async () => {
      vi.mocked(destinationService.list).mockResolvedValue({ data: [{ id: 1 }] } as any);
      vi.mocked(alertsService.get_by_alert_id).mockRejectedValue(new Error("404"));
      const replaceSpy = vi.spyOn(router, "replace");

      await mountEditing("missing");

      // An empty form here would save as a NEW alert.
      expect(replaceSpy).toHaveBeenCalledWith(expect.objectContaining({ name: "alertList" }));
    });

    describe("drafts", () => {
      const missingScope: EditorDraftScope = {
        kind: "alert",
        org: "test-org",
        entityId: "missing",
        userEmail: "me@example.com",
      };

      beforeEach(() => {
        localStorage.clear();
        vi.mocked(destinationService.list).mockResolvedValue({ data: [{ id: 1 }] } as never);
        writeEditorDraft(missingScope, { data: { values: {}, tab: "condition" } });
      });

      it("drops the draft of a deleted alert with an info toast and never shows the form", async () => {
        vi.mocked(alertsService.get_by_alert_id).mockRejectedValue({ response: { status: 404 } });

        const wrapper = await mountEditing("missing");

        expect(readEditorDraft(missingScope)).toBeNull();
        expect(toast).toHaveBeenCalledWith({
          variant: "info",
          message: "This alert no longer exists, so its unsaved draft was discarded.",
        });
        expect(wrapper.find(".add-alert-stub").exists()).toBe(false);
      });

      it("keeps the draft when the alert fails to load for another reason", async () => {
        vi.mocked(alertsService.get_by_alert_id).mockRejectedValue({ response: { status: 500 } });

        await mountEditing("missing");

        expect(readEditorDraft(missingScope)).not.toBeNull();
        expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
      });
    });

    // An edit link without ?folder= returns to the alert's folder; a composite names it `folderId`.
    it.each([
      ["scheduled", { name: "a", folder_id: "f-pay" }, "f-pay"],
      ["composite", { name: "c", alert_type: "composite", folderId: "f-ops" }, "f-ops"],
    ])("Cancel on a %s edit returns to the alert's own folder", async (_, alert, folder) => {
      vi.mocked(destinationService.list).mockResolvedValue({ data: [{ id: 1 }] } as never);
      vi.mocked(alertsService.get_by_alert_id).mockResolvedValue({ data: alert } as never);
      const wrapper = await mountEditing();
      const pushSpy = vi.spyOn(router, "push");

      wrapper.findComponent(AddAlertStub).vm.$emit("cancel:hideform");
      await flushPromises();

      expect(pushSpy).toHaveBeenCalledWith(
        expect.objectContaining({ name: "alertList", query: expect.objectContaining({ folder }) }),
      );
    });

    it("stays put when the leave dialog's Save reports the save", async () => {
      vi.mocked(destinationService.list).mockResolvedValue({ data: [{ id: 1 }] } as never);
      vi.mocked(alertsService.get_by_alert_id).mockResolvedValue({
        data: { name: "my-alert" },
      } as never);
      const wrapper = await mountEditing();
      const pushSpy = vi.spyOn(router, "push");

      wrapper.findComponent(AddAlertStub).vm.$emit("update:list", "default", { navigate: false });
      await flushPromises();

      expect(pushSpy).not.toHaveBeenCalled();
    });

    it("still opens the editor when the org has no destinations left", async () => {
      // The alert already exists; refusing to open it would be absurd.
      vi.mocked(destinationService.list).mockResolvedValue({ data: [] } as any);
      vi.mocked(alertsService.get_by_alert_id).mockResolvedValue({
        data: { name: "my-alert" },
      } as any);
      const pushSpy = vi.spyOn(router, "push");

      const wrapper = await mountEditing();

      expect(wrapper.findComponent(AddAlertStub).exists()).toBe(true);
      expect(pushSpy).not.toHaveBeenCalledWith(expect.objectContaining({ name: "alertList" }));
    });
  });

  describe("applying a library alert on the open form", () => {
    const mountOnForm = async (confirmLeave: () => Promise<boolean>) => {
      vi.mocked(destinationService.list).mockResolvedValue({ data: [] } as unknown as Awaited<
        ReturnType<typeof destinationService.list>
      >);
      router.addRoute({
        path: "/alerts/add",
        name: "addAlert",
        component: { template: "<div />" },
      });
      await router.push("/alerts/add?prefill=library&folder=f1");
      writeAlertPrefill({
        version: ALERT_PREFILL_VERSION,
        source: "library",
        sourceLabel: "Lib",
        streamType: "logs",
        streamName: "s",
        queryType: "sql",
        sql: "SELECT 1",
        warnings: [],
      } as AlertPrefill);
      const wrapper = mount(AddAlertView, {
        global: {
          plugins: [store, router],
          stubs: {
            AddAlert: {
              name: "AddAlert",
              props: ["draftKept"],
              methods: { confirmLeave },
              template: '<div class="add-alert-stub"></div>',
            },
          },
        },
      });
      await flushPromises();
      return wrapper;
    };

    it("forgets a declined library alert so a reload keeps the user's edits", async () => {
      await mountOnForm(async () => false);
      formPrefillRevision.value += 1;
      await flushPromises();
      expect(sessionStorage.getItem(ALERT_PREFILL_KEY)).toBeNull();
      expect(router.currentRoute.value.query.prefill).toBeUndefined();
      expect(router.currentRoute.value.query.folder).toBe("f1");
    });

    it("tells the remade form its kept draft is already answered", async () => {
      const wrapper = await mountOnForm(async () => true);
      expect(wrapper.findComponent({ name: "AddAlert" }).props("draftKept")).toBe(false);
      formPrefillRevision.value += 1;
      await flushPromises();
      expect(wrapper.findComponent({ name: "AddAlert" }).props("draftKept")).toBe(true);
    });
  });

  describe("arriving from the list-hosted form", () => {
    const mountFresh = async () => {
      vi.mocked(destinationService.list).mockResolvedValue({ data: [] } as unknown as Awaited<
        ReturnType<typeof destinationService.list>
      >);
      const wrapper = mount(AddAlertView, {
        global: {
          plugins: [store, router],
          stubs: { AddAlert: { name: "AddAlert", props: ["draftKept"], template: "<div />" } },
        },
      });
      await flushPromises();
      return wrapper;
    };
    const keepDraftFromList = async () => {
      useAlertCreation({
        router: {
          push: vi.fn().mockResolvedValue(undefined),
          currentRoute: {
            value: { name: "alertList", query: { action: "add" }, fullPath: "/alerts" },
          },
        },
        store: { state: { selectedOrganization: { identifier: "acme" } } },
      }).openAlertCreation({
        version: ALERT_PREFILL_VERSION,
        source: "library",
        sourceLabel: "Lib",
        streamType: "logs",
        streamName: "s",
        queryType: "sql",
        sql: "SELECT 1",
        warnings: [],
      } as AlertPrefill);
      await flushPromises();
    };

    it("does not offer the restore dialog again after Keep draft", async () => {
      await keepDraftFromList();
      const wrapper = await mountFresh();
      expect(wrapper.findComponent({ name: "AddAlert" }).props("draftKept")).toBe(true);
    });

    it("offers the restore dialog on a later ordinary visit", async () => {
      await keepDraftFromList();
      (await mountFresh()).unmount();
      const wrapper = await mountFresh();
      expect(wrapper.findComponent({ name: "AddAlert" }).props("draftKept")).toBe(false);
    });
  });
});
