import { describe, it, expect, vi, beforeEach } from "vitest";
import { flushPromises, mount, shallowMount } from "@vue/test-utils";
import { createStore } from "vuex";
import { createI18n } from "vue-i18n";
import { ref } from "vue";
import ImportAlert from "./ImportAlert.vue";

// Mock all external dependencies
vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      create_by_alert_id: vi.fn(),
      listByFolderId: vi.fn().mockResolvedValue({
        data: { list: [] },
      }),
    },
  });
});

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: vi.fn().mockResolvedValue({ list: [{ name: "test-stream" }] }),
  }),
}));

vi.mock("vue-router", () => ({
  useRouter: vi.fn(() => ({
    push: vi.fn(),
    back: vi.fn(),
    currentRoute: {
      value: {
        query: { folder: "default" },
      },
    },
  })),
  useRoute: vi.fn(() => ({
    query: { folder: "default" },
  })),
}));

vi.mock("@/router", () => ({
  default: {
    currentRoute: {
      value: {
        query: { folder: "default" },
      },
    },
  },
}));

vi.mock("@/services/alert_templates", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: {} });
});
vi.mock("@/services/alert_destination", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: {} });
});
const anomalyCreate = vi.fn().mockResolvedValue({ data: { anomaly_id: "a1" } });
vi.mock("@/services/anomaly_detection", () => ({
  default: {
    create: (...args: any[]) => anomalyCreate(...args),
    update: vi.fn(),
  },
}));

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: mockToast }));

vi.mock("axios", () => ({
  default: {
    get: vi.fn().mockResolvedValue({
      data: { test: "data" },
      headers: { "content-type": "application/json" },
    }),
  },
}));

describe("ImportAlert Component - Comprehensive Function Tests", () => {
  let wrapper: any;
  let mockStore: any;
  let mockI18n: any;

  beforeEach(() => {
    vi.clearAllMocks();

    mockStore = createStore({
      state: {
        selectedOrganization: { identifier: "test-org" },
        organizations: [{ identifier: "test-org" }, { identifier: "other-org" }],
        userInfo: { email: "test@example.com" },
        timezone: "UTC",
        organizationData: {
          allAlertsListByNames: {},
        },
      },
      actions: {
        setAllAlertsListByNames: vi.fn(),
      },
      dispatch: vi.fn(),
    });

    mockI18n = createI18n({
      locale: "en",
      messages: {
        en: {
          function: { cancel: "Cancel" },
          dashboard: { import: "Import", addURL: "Add URL", dropFileMsg: "Drop file message" },
          alerts: { name: "Name", stream_name: "Stream Name", streamType: "Stream Type" },
        },
      },
    });

    wrapper = shallowMount(ImportAlert, {
      props: {
        destinations: [
          { name: "test-destination-1" },
          { name: "test-destination-2" },
          { name: "email-dest" },
        ],
        templates: [],
        alerts: [],
      },
      global: {
        plugins: [mockStore, mockI18n],
        stubs: {
          QueryEditor: { template: "<div></div>" },
          AppTabs: { template: "<div></div>" },
          SelectFolderDropDown: { template: "<div></div>" },
          BaseImport: {
            template: '<div><slot name="output-content"></slot></div>',
            props: ["title", "testPrefix", "isImporting", "editorHeights"],
            emits: ["back", "cancel", "import"],
            setup(_props: any, { expose }: any) {
              const jsonArrayOfObj = ref([]);
              const jsonStr = ref("");
              const isImportingLocal = ref(false);
              const updateJsonArray = (arr: any[]) => {
                jsonArrayOfObj.value = arr;
                jsonStr.value = JSON.stringify(arr, null, 2);
              };
              expose({
                jsonArrayOfObj,
                jsonStr,
                isImportingLocal,
                updateJsonArray,
              });
              return { jsonArrayOfObj, jsonStr, isImportingLocal, updateJsonArray };
            },
          },
        },
      },
    });
  });

  describe("legacy timezone names", () => {
    it("finds Asia/Kolkata by the old name Calcutta", () => {
      wrapper.vm.timezoneFilterFn("Calcutta");
      expect(wrapper.vm.filteredTimezone).toContain("Asia/Kolkata");
      const kolkata = wrapper.vm.timezoneSelectOptions.find(
        (o: { value: string }) => o.value === "Asia/Kolkata",
      );
      expect(kolkata.searchText).toContain("Asia/Calcutta");
    });

    it("files an alert without a timezone under the app's zone exactly as main did", async () => {
      const mockAlertsService = await import("@/services/alerts");
      vi.mocked(mockAlertsService.default.create_by_alert_id).mockResolvedValue(true as any);
      wrapper.vm.store.state.timezone = "Asia/Calcutta";
      const input: any = { name: "legacy-zone", trigger_condition: {} };
      await wrapper.vm.createAlert(input, 1, "folder1");
      const sent = vi.mocked(mockAlertsService.default.create_by_alert_id).mock.calls.at(-1)?.[1];
      expect(sent.trigger_condition.timezone).toBe("Asia/Calcutta");
    });
  });

  describe("org_id", () => {
    it("does not ask for an org id, whatever the export carries", async () => {
      for (const org_id of [undefined, "", "other-org"]) {
        wrapper.vm.alertErrorsToDisplay = [];
        await wrapper.vm.validateAlertInputs(
          {
            name: "a1",
            stream_type: "invalid",
            query_condition: {},
            trigger_condition: {},
            org_id,
          },
          1,
        );
        const errors = wrapper.vm.alertErrorsToDisplay.flat();
        expect(errors.length).toBeGreaterThan(0);
        expect(errors.some((e: any) => e?.field === "org_id")).toBe(false);
      }
    });
  });

  describe("1. Data Update Functions", () => {
    describe("updateStreams", () => {
      it("should fetch and update streamList", async () => {
        await wrapper.vm.updateStreams("logs", 0);

        expect(wrapper.vm.streamList).toEqual(["test-stream"]);
      });
    });
  });

  // TODO: filterDestinations and timezoneFilterFn internal APIs were removed when
  // the select was replaced with OSelect. Skipped until OSelect-based tests are written.
  describe("3. Array Management Functions", () => {
    describe("toggleDestination", () => {
      it("should add destination if not present", () => {
        wrapper.vm.userSelectedDestinations = [[]];

        wrapper.vm.toggleDestination("test-dest", 0);

        expect(wrapper.vm.userSelectedDestinations[0]).toContain("test-dest");
      });

      it("should remove destination if already present", () => {
        wrapper.vm.userSelectedDestinations = [["test-dest", "other-dest"]];

        wrapper.vm.toggleDestination("test-dest", 0);

        expect(wrapper.vm.userSelectedDestinations[0]).not.toContain("test-dest");
        expect(wrapper.vm.userSelectedDestinations[0]).toContain("other-dest");
      });
    });
  });

  describe("4. Validation Functions", () => {
    describe("checkDestinationInList", () => {
      it("should validate destination existence using component function", () => {
        const destinations = [{ name: "dest1" }, { name: "dest2" }];
        const destinationToCheck = "dest1";

        const result = wrapper.vm.checkDestinationInList(destinations, destinationToCheck);
        expect(result).toBe(true);
      });

      it("should handle non-existent destinations using component function", () => {
        const destinations = [{ name: "dest1" }, { name: "dest2" }];
        const destinationToCheck = "nonexistent";

        const result = wrapper.vm.checkDestinationInList(destinations, destinationToCheck);
        expect(result).toBe(false);
      });

      it("should be case sensitive using component function", () => {
        const destinations = [{ name: "dest1" }];
        const destinationToCheck = "DEST1";

        const result = wrapper.vm.checkDestinationInList(destinations, destinationToCheck);
        expect(result).toBe(false);
      });
    });

    describe("checkAlertsInList", () => {
      it("should validate alert existence using component function", () => {
        const alerts = ["alert1", "alert2", "critical-alert"];
        const alertToCheck = "alert1";

        const result = wrapper.vm.checkAlertsInList(alerts, alertToCheck);
        expect(result).toBe(true);
      });

      it("should handle non-existent alerts using component function", () => {
        const alerts = ["alert1", "alert2"];
        const alertToCheck = "nonexistent-alert";

        const result = wrapper.vm.checkAlertsInList(alerts, alertToCheck);
        expect(result).toBe(false);
      });
    });

    describe("validateAlertInputs", () => {
      describe("name already in the folder", () => {
        const nameErrors = async (name: string) => {
          wrapper.vm.alertErrorsToDisplay = [];
          await wrapper.vm.validateAlertInputs({ name, stream_type: "invalid" }, 1);
          return wrapper.vm.alertErrorsToDisplay
            .flat()
            .filter((error: any) => error?.field === "alert_name");
        };

        it("asks for a new name when the folder already has an alert with that name", async () => {
          wrapper.vm.activeFolderAlerts = ["cpu-high"];
          const errors = await nameErrors("cpu-high");
          expect(errors).toHaveLength(1);
          expect(errors[0].message).toBe("alerts.import.nameExists");
        });

        it("matches the name the way the server stores it, trimmed", async () => {
          wrapper.vm.activeFolderAlerts = ["cpu-high"];
          expect(await nameErrors(" cpu-high ")).toHaveLength(1);
        });

        it("waits for the folder's names before checking an import", async () => {
          const mockAlertsService = await import("@/services/alerts");
          vi.mocked(mockAlertsService.default.create_by_alert_id).mockClear();
          wrapper.vm.activeFolderAlerts = [];
          vi.mocked(mockAlertsService.default.listByFolderId).mockResolvedValueOnce({
            data: { list: [{ name: "cpu-high" }] },
          } as any);

          await wrapper.vm.importJson({ jsonStr: JSON.stringify([{ name: "cpu-high" }]) });

          expect(mockAlertsService.default.create_by_alert_id).not.toHaveBeenCalled();
          expect(
            wrapper.vm.alertErrorsToDisplay.flat().some((e: any) => e?.field === "alert_name"),
          ).toBe(true);
        });

        it("accepts a name the folder does not have", async () => {
          wrapper.vm.activeFolderAlerts = ["cpu-high"];
          expect(await nameErrors("cpu-low")).toEqual([]);
        });

        it("counts an alert this run created, so a repeat in the same file is caught", async () => {
          const mockAlertsService = await import("@/services/alerts");
          vi.mocked(mockAlertsService.default.create_by_alert_id).mockResolvedValue(true as any);
          wrapper.vm.activeFolderAlerts = [];

          await wrapper.vm.createAlert({ name: "cpu-high", trigger_condition: {} }, 1, "default");

          expect(await nameErrors("cpu-high")).toHaveLength(1);
        });
      });

      describe("destinations", () => {
        // Other fields are invalid on purpose: only the destination errors are read.
        const destinationErrors = async (destinations: unknown) => {
          wrapper.vm.alertErrorsToDisplay = [];
          await wrapper.vm.validateAlertInputs(
            {
              name: "a1",
              stream_type: "invalid",
              query_condition: { type: "custom" },
              trigger_condition: {},
              ...(destinations === undefined ? {} : { destinations }),
            },
            1,
          );
          return wrapper.vm.alertErrorsToDisplay
            .flat()
            .filter((error: any) => error?.field === "destination_name");
        };

        it.each([
          ["absent", undefined],
          ["empty", []],
          ["null", null],
        ])("imports an alert whose destinations are %s", async (_case, destinations) => {
          expect(await destinationErrors(destinations)).toEqual([]);
        });

        it("rejects destinations that are not a list", async () => {
          expect(await destinationErrors("ops-slack")).toHaveLength(1);
        });

        it("sends null destinations and recovery destinations as empty lists", async () => {
          const mockAlertsService = await import("@/services/alerts");
          vi.mocked(mockAlertsService.default.create_by_alert_id).mockResolvedValue(true as any);
          const input: any = {
            name: "a1",
            trigger_condition: {},
            destinations: null,
            recovery_destinations: null,
          };

          await wrapper.vm.createAlert(input, 1, "folder1");

          const sent = vi
            .mocked(mockAlertsService.default.create_by_alert_id)
            .mock.calls.at(-1)?.[1];
          expect(sent.destinations).toEqual([]);
          expect(sent.recovery_destinations).toEqual([]);
        });

        it("still rejects a destination this org does not have", async () => {
          expect(await destinationErrors(["no-such-destination"])).toHaveLength(1);
        });

        it.each([
          ["an unknown name", ["no-such-destination"], 1],
          ["a known name", ["email-dest"], 0],
        ])("checks a recovery destination with %s", async (_case, recovery, expected) => {
          wrapper.vm.alertErrorsToDisplay = [];
          await wrapper.vm.validateAlertInputs(
            {
              name: "a1",
              stream_type: "invalid",
              query_condition: { type: "custom" },
              trigger_condition: {},
              recovery_destinations: recovery,
            },
            1,
          );
          const errors = wrapper.vm.alertErrorsToDisplay
            .flat()
            .filter((error: any) => String(error).includes("destinationNotExist"));
          expect(errors).toHaveLength(expected);
        });

        // Leaving the fix-up picker as it is must import what it shows, so the
        // picker and the JSON have to hold the same value.
        it.each([
          ["an unknown name", ["no-such-destination"], []],
          ["a known and an unknown name", ["email-dest", "no-such-destination"], ["email-dest"]],
        ])(
          "puts what a retry imports into the picker and the JSON for %s",
          async (_case, destinations, expected) => {
            const baseImport = wrapper.vm.$refs.baseImportRef;
            baseImport.updateJsonArray([{ name: "a1", destinations }]);

            await destinationErrors(destinations);

            expect(wrapper.vm.userSelectedDestinations[0]).toEqual(expected);
            expect(JSON.parse(baseImport.jsonStr)[0].destinations).toEqual(expected);
          },
        );

        // A valid item earlier in the file has no error group, so group and item indexes differ.
        it("writes a fix-up into the item its error belongs to", async () => {
          const baseImport = wrapper.vm.$refs.baseImportRef;
          const invalid = {
            name: "",
            stream_type: "invalid",
            query_condition: { type: "custom" },
            trigger_condition: {},
            destinations: ["no-such-destination"],
          };
          baseImport.updateJsonArray([{ name: "valid", destinations: ["email-dest"] }, invalid]);
          wrapper.vm.alertErrorsToDisplay = [];
          await wrapper.vm.validateAlertInputs(baseImport.jsonArrayOfObj[1], 2);
          await wrapper.vm.$nextTick();

          const field = (component: string, dataTest: string) =>
            wrapper
              .findAllComponents({ name: component })
              .find((c: any) => c.attributes("data-test") === dataTest);
          field("OSelect", "alert-import-destination-name-input").vm.$emit("update:model-value", [
            "test-destination-1",
          ]);
          field("OInput", "alert-import-name-input").vm.$emit("update:model-value", "fixed");

          const items = JSON.parse(baseImport.jsonStr);
          expect(items[0]).toEqual({ name: "valid", destinations: ["email-dest"] });
          expect(items[1].destinations).toEqual(["test-destination-1"]);
          expect(items[1].name).toBe("fixed");
        });

        // Same wording as the alert form's Destination field: empty is a valid choice.
        it("tells the user the picker is optional only while it is empty", async () => {
          const helpText = () =>
            wrapper
              .findAllComponents({ name: "OSelect" })
              .find((c: any) => c.attributes("data-test") === "alert-import-destination-name-input")
              ?.props("helpText");
          wrapper.vm.alertErrorsToDisplay = [[{ message: "bad", field: "destination_name" }]];
          wrapper.vm.userSelectedDestinations = [[]];
          await wrapper.vm.$nextTick();
          expect(helpText()).toBe(wrapper.vm.t("alerts.alertSettings.noDestinationNote"));

          wrapper.vm.userSelectedDestinations = [["email-dest"]];
          await wrapper.vm.$nextTick();
          expect(helpText()).toBeUndefined();
        });
      });
    });
  });

  describe("validateAlertInputs rules the server shares", () => {
    const validAlert = (overrides: Record<string, any> = {}) => ({
      name: "a1",
      stream_type: "logs",
      stream_name: "test-stream",
      is_real_time: false,
      query_condition: { type: "sql", sql: "SELECT * FROM t" },
      trigger_condition: {
        period: 10,
        operator: ">=",
        frequency: 5,
        frequency_type: "minutes",
        threshold: 3,
        silence: 10,
        timezone: "UTC",
      },
      destinations: [],
      enabled: true,
      ...overrides,
    });
    const errorsFor = async (input: any) => {
      wrapper.vm.alertErrorsToDisplay = [];
      const valid = await wrapper.vm.validateAlertInputs(input, 1);
      const errors = wrapper.vm.alertErrorsToDisplay.flat().map((e: any) => e?.message ?? e);
      return { valid, errors };
    };
    const trigger = (overrides: Record<string, any>) =>
      validAlert({ trigger_condition: { ...validAlert().trigger_condition, ...overrides } });

    it("accepts the base alert", async () => {
      expect(await errorsFor(validAlert())).toEqual({ valid: true, errors: [] });
    });

    it.each([0, -330, 330, -1439, 1439, null, undefined])(
      "accepts tz_offset %s",
      async (tz_offset) => {
        expect((await errorsFor(validAlert({ tz_offset }))).errors).toEqual([]);
      },
    );

    it.each([-1440, 1440, 5.5, "60", ""])("rejects tz_offset %s", async (tz_offset) => {
      expect((await errorsFor(validAlert({ tz_offset }))).errors).toEqual([
        "alerts.import.tzOffsetNumber",
      ]);
    });

    it.each([0, -5, 1])("accepts threshold %s", async (threshold) => {
      expect((await errorsFor(trigger({ threshold }))).errors).toEqual([]);
    });

    it.each([1.5, "3", undefined])("rejects threshold %s", async (threshold) => {
      expect((await errorsFor(trigger({ threshold }))).errors).toEqual([
        "alerts.import.thresholdWholeNumber",
      ]);
    });

    it("accepts frequency 0 on a cron schedule", async () => {
      const input = trigger({ frequency_type: "cron", cron: "0 * * * * *", frequency: 0 });
      expect((await errorsFor(input)).errors).toEqual([]);
    });

    it("still rejects frequency 0 on an interval schedule", async () => {
      expect((await errorsFor(trigger({ frequency: 0 }))).errors).toEqual([
        "alerts.import.frequencyPositiveNumber",
      ]);
    });

    it("names a missing query_condition instead of throwing", async () => {
      const input: any = validAlert();
      delete input.query_condition;
      expect(await errorsFor(input)).toEqual({
        valid: false,
        errors: ["alerts.import.queryConditionRequired"],
      });
    });

    it("names a missing trigger_condition instead of throwing", async () => {
      const input: any = validAlert();
      delete input.trigger_condition;
      expect(await errorsFor(input)).toEqual({
        valid: false,
        errors: ["alerts.import.triggerConditionRequired"],
      });
    });

    it("names a cron schedule with no cron expression instead of throwing", async () => {
      const input = trigger({ frequency_type: "cron" });
      expect((await errorsFor(input)).errors).toEqual(["alerts.import.cronExpressionInvalid"]);
    });

    it("reports the specific error, not the generic import toast, for a missing condition", async () => {
      const input: any = validAlert();
      delete input.trigger_condition;
      await wrapper.vm.importJson({ jsonStr: JSON.stringify([input]) });
      expect(mockToast).not.toHaveBeenCalled();
      expect(wrapper.vm.alertErrorsToDisplay.flat()).toEqual([
        "alerts.import.triggerConditionRequired",
      ]);
    });
  });

  describe("5. Event Handler Functions", () => {
    describe("onSubmit", () => {
      it("should prevent default event", () => {
        const mockEvent = { preventDefault: vi.fn() };

        wrapper.vm.onSubmit(mockEvent);

        expect(mockEvent.preventDefault).toHaveBeenCalled();
      });
    });

    describe("updateActiveFolderId", () => {
      it("should update selectedFolderId with new value", () => {
        const newValue = { value: "new-folder-id" };

        wrapper.vm.updateActiveFolderId(newValue);

        expect(wrapper.vm.selectedFolderId).toBe("new-folder-id");
      });
    });

    describe("getActiveFolderAlerts", () => {
      it("should fetch alerts if not cached", async () => {
        const mockAlertsService = await import("@/services/alerts");
        const mockResponse = {
          data: {
            list: [{ name: "alert1" }, { name: "alert2" }],
          },
        };
        vi.mocked(mockAlertsService.default.listByFolderId).mockResolvedValue(mockResponse);

        await wrapper.vm.getActiveFolderAlerts("test-folder");

        expect(mockAlertsService.default.listByFolderId).toHaveBeenCalledWith(
          1,
          1000,
          "name",
          false,
          "",
          "test-org",
          "test-folder",
          "",
        );
      });

      it("refetches a cached folder, so an alert added since is seen", async () => {
        const mockAlertsService = await import("@/services/alerts");
        wrapper.vm.store.state.organizationData.allAlertsListByNames["cached-folder"] = [
          "cached-alert",
        ];
        vi.mocked(mockAlertsService.default.listByFolderId).mockResolvedValue({
          data: { list: [{ name: "cached-alert" }, { name: "new-alert" }] },
        } as any);

        await wrapper.vm.getActiveFolderAlerts("cached-folder");

        expect(wrapper.vm.activeFolderAlerts).toEqual(["cached-alert", "new-alert"]);
      });

      it("clears the names when the list cannot be read, so another folder's names never apply", async () => {
        const mockAlertsService = await import("@/services/alerts");
        wrapper.vm.activeFolderAlerts = ["from-previous-folder"];
        vi.mocked(mockAlertsService.default.listByFolderId).mockRejectedValueOnce(
          new Error("API Error"),
        );

        await wrapper.vm.getActiveFolderAlerts("error-folder");

        expect(wrapper.vm.activeFolderAlerts).toEqual([]);
      });

      it("keeps the newest folder's names when an older reply lands last", async () => {
        const mockAlertsService = await import("@/services/alerts");
        let resolveOld: (v: any) => void = () => {};
        vi.mocked(mockAlertsService.default.listByFolderId)
          .mockImplementationOnce(() => new Promise((r) => (resolveOld = r)) as any)
          .mockResolvedValueOnce({ data: { list: [{ name: "new-folder-alert" }] } } as any);

        const older = wrapper.vm.getActiveFolderAlerts("old-folder");
        await wrapper.vm.getActiveFolderAlerts("new-folder");
        resolveOld({ data: { list: [{ name: "old-folder-alert" }] } });
        await older;

        expect(wrapper.vm.activeFolderAlerts).toEqual(["new-folder-alert"]);
      });
    });
  });

  describe("7. Main Import Functions", () => {
    describe("importJson", () => {
      it("should reset BaseImport isImporting flag when JSON string is empty", async () => {
        const baseImportRef = wrapper.vm.$refs.baseImportRef;
        baseImportRef.isImportingLocal = true;

        await wrapper.vm.importJson({ jsonStr: "", jsonArray: [] });

        expect(baseImportRef.isImportingLocal).toBe(false);
      });

      it("should reset BaseImport isImporting flag when JSON is invalid", async () => {
        const baseImportRef = wrapper.vm.$refs.baseImportRef;
        baseImportRef.isImportingLocal = true;

        await wrapper.vm.importJson({ jsonStr: "{ invalid json }", jsonArray: [] });

        expect(baseImportRef.isImportingLocal).toBe(false);
      });

      it("imports nothing and reports no success for an empty list", async () => {
        const baseImportRef = wrapper.vm.$refs.baseImportRef;
        baseImportRef.isImportingLocal = true;

        await wrapper.vm.importJson({ jsonStr: "[]", jsonArray: [] });

        expect(mockToast).toHaveBeenCalledTimes(1);
        expect(mockToast).toHaveBeenCalledWith({
          variant: "error",
          message: "alerts.import.jsonStringEmpty",
        });
        expect(wrapper.vm.isAlertImporting).toBe(false);
        expect(baseImportRef.isImportingLocal).toBe(false);
      });

      it("should reset error arrays before processing", async () => {
        wrapper.vm.alertErrorsToDisplay = [["old error"]];
        wrapper.vm.templateErrorsToDisplay = [["old template error"]];
        wrapper.vm.destinationErrorsToDisplay = [["old dest error"]];

        const mockPayload = {
          jsonStr: '{"name": "alert1"}',
          jsonArray: [{ name: "alert1" }],
        };

        await wrapper.vm.importJson(mockPayload);

        expect(wrapper.vm.alertErrorsToDisplay.flat()).not.toContain("old error");
        expect(wrapper.vm.templateErrorsToDisplay).toEqual([]);
        expect(wrapper.vm.destinationErrorsToDisplay).toEqual([]);
      });
    });
  });

  describe("8. Computed Properties and Reactive Data", () => {
    describe("getFormattedDestinations computed property", () => {
      it("should extract destination names", () => {
        expect(wrapper.vm.getFormattedDestinations).toEqual([
          "test-destination-1",
          "test-destination-2",
          "email-dest",
        ]);
      });
    });
  });

  describe("10. Anomaly Config Import Payload", () => {
    // An exported anomaly config always carries anomaly_id; that is what routes the import here.
    const exportedAnomaly = (overrides: Record<string, any> = {}) => ({
      anomaly_id: "anomaly-1",
      alert_type: "anomaly_detection",
      name: "cpu_anomaly",
      stream_name: "test-stream",
      stream_type: "logs",
      detection_function: "avg(cpu)",
      histogram_interval: "5m",
      schedule_interval: "1h",
      detection_window_seconds: 10800,
      training_window_days: 14,
      ...overrides,
    });

    const submitAnomaly = async (jsonObj: Record<string, any>) => {
      anomalyCreate.mockClear();
      await wrapper.vm.importJson({ jsonStr: JSON.stringify([jsonObj]) });
      expect(anomalyCreate).toHaveBeenCalledTimes(1);
      return anomalyCreate.mock.calls[0][1];
    };

    it("asks for a new name when the folder already has one, like a regular alert", async () => {
      const mockAlertsService = await import("@/services/alerts");
      vi.mocked(mockAlertsService.default.listByFolderId).mockResolvedValueOnce({
        data: { list: [{ name: "cpu_anomaly" }] },
      } as any);
      anomalyCreate.mockClear();

      await wrapper.vm.importJson({ jsonStr: JSON.stringify([exportedAnomaly()]) });

      expect(anomalyCreate).not.toHaveBeenCalled();
      expect(wrapper.vm.alertErrorsToDisplay.flat()).toEqual([
        { message: "alerts.import.nameExists", field: "alert_name" },
      ]);
    });

    it("defaults an absent retrain_interval_days to the backend's 7, not to 0 (Never)", async () => {
      const payload = await submitAnomaly(exportedAnomaly());

      expect(payload.anomaly_config.retrain_interval_days).toBe(7);
    });

    it("preserves an explicit retrain_interval_days of 0, the operator's Never", async () => {
      const payload = await submitAnomaly(exportedAnomaly({ retrain_interval_days: 0 }));

      expect(payload.anomaly_config.retrain_interval_days).toBe(0);
    });

    it("sends alert_destinations at the top level, where the flattened Alert reads them", async () => {
      const payload = await submitAnomaly(
        exportedAnomaly({ alert_destinations: ["test-destination-1"] }),
      );

      expect(payload.destinations).toEqual(["test-destination-1"]);
      expect(payload.anomaly_config.alert_destinations).toBeUndefined();
    });

    it("sends an empty destination list when the export names none", async () => {
      const payload = await submitAnomaly(exportedAnomaly());

      expect(payload.destinations).toEqual([]);
    });

    it.each([
      ["absent", undefined, true],
      ["on", true, true],
      ["off", false, false],
    ])("imports a config whose enabled flag is %s", async (_c, enabled, expected) => {
      const payload = await submitAnomaly(exportedAnomaly({ enabled }));

      expect(payload.enabled).toBe(expected);
    });

    it("carries every user-set field the export writes", async () => {
      const payload = await submitAnomaly(
        exportedAnomaly({
          description: "cpu spikes",
          tags: ["prod"],
          priority: 2,
          template: "tpl",
          threshold: 95,
          alert_budget_per_day: null,
          band_width: 4,
          alert_direction: "above",
          alert_window_buckets: 6,
          alert_window_fire_pct: 50,
          alert_window_recover_pct: 20,
        }),
      );

      expect(payload).toMatchObject({ description: "cpu spikes", tags: ["prod"], priority: 2 });
      expect(payload.anomaly_config).toMatchObject({
        template: "tpl",
        threshold: 95,
        band_width: 4,
        alert_direction: "above",
        alert_window_buckets: 6,
        alert_window_fire_pct: 50,
        alert_window_recover_pct: 20,
      });
    });

    it("keeps a budget-mode config in budget mode", async () => {
      const payload = await submitAnomaly(
        exportedAnomaly({ alert_budget_per_day: 3, threshold: 97, band_width: null }),
      );

      expect(payload.anomaly_config.alert_budget_per_day).toBe(3);
      expect(payload.anomaly_config.threshold).toBeUndefined();
    });

    it("does not send seasonality, which create derives rather than accepts", async () => {
      const payload = await submitAnomaly(exportedAnomaly({ seasonality: "daily" }));

      expect(payload.anomaly_config.seasonality).toBeUndefined();
    });
  });

  describe("error list rendering", () => {
    it("colours a plain-string error like the ones with an inline fix-up", async () => {
      // Asserting the pushed value cannot catch a missing colour class; only the render can.
      wrapper.vm.alertErrorsToDisplay = [
        [
          { field: "alert_name", message: "Alert - 1: Name is mandatory" },
          "Alert - 1: Cron expression should be a valid cron expression.",
        ],
      ];
      await wrapper.vm.$nextTick();

      const classesOf = (errorIndex: number) =>
        wrapper.find(`[data-test="alert-import-error-0-${errorIndex}"]`).find("span").classes();

      expect(classesOf(1)).toContain("text-status-negative");
      // Same colour as the branch that does have an inline control.
      expect(classesOf(1)).toEqual(classesOf(0));
    });
  });

  // The real BaseImport and OFile: a refused file never reaches the editor, so Import sees no JSON.
  describe("a file the picker refused", () => {
    it("asks for a valid file on Import, rather than calling the refused file empty", async () => {
      const page = mount(ImportAlert, {
        props: { destinations: [], templates: [], alerts: [] },
        attachTo: document.body,
        global: {
          plugins: [mockStore, mockI18n],
          stubs: { QueryEditor: true, SelectFolderDropDown: true },
        },
      });
      const input = page.find('[data-test="alert-import-json-file-input-field"]');
      const file = new File(["{ name: 'r5_ent4122' }"], "bad.json", { type: "application/json" });
      Object.defineProperty(input.element, "files", { value: [file] });
      await input.trigger("change");
      await vi.waitFor(() =>
        expect(page.find('[data-test="o-file-chip-0"]').attributes("data-state")).toBe("error"),
      );

      await page.find('[data-test="alert-import-json-btn"]').trigger("click");
      await flushPromises();

      expect(mockToast).toHaveBeenCalledWith({
        variant: "error",
        message: "alerts.import.nothingToImport",
      });
      page.unmount();
    });
  });
});
