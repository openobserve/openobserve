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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { RouterView, createMemoryHistory, createRouter, type Router } from "vue-router";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { autoresolveRefusal, autoresolveSummary } from "@/test/unit/helpers/alertAutoResolve";
import { autoresolveSaved } from "@/test/unit/fixtures/autoresolveSaved";
import alertsService from "@/services/alerts";
import autoresolve from "@/services/autoresolve";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { queryClient } from "@/composables/query/queryClient";
import { toast } from "@/lib/feedback/Toast/useToast";
import { raw } from "@/types/i18n";
import { normalizePrefill } from "@/utils/alerts/alertPrefill";
import { writeAlertPrefill } from "@/utils/alerts/alertPrefillStorage";
import { noDataAlert } from "@/utils/alerts/prefill/fromAutoObserve";
import { takeAutoResolveNotSaved } from "@/utils/autoresolve/alertAutoResolve";
import AddAlert from "./AddAlert.vue";

vi.mock("@/aws-exports", async (importOriginal) => {
  const actual = (await importOriginal<{ default: Record<string, unknown> }>()).default;
  return { default: { ...actual, isEnterprise: "true" } };
});
vi.mock("@/services/config", () => ({ default: { get_config_full: vi.fn() } }));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStream: vi.fn(() => Promise.resolve({ schema: [{ name: "service_name", type: "Utf8" }] })),
    getStreams: vi.fn(() => Promise.resolve({ list: [{ name: "default" }, { name: "ingest_b" }] })),
  }),
}));
vi.mock("@/composables/useFunctions", () => ({
  default: () => ({ getAllFunctions: vi.fn().mockResolvedValue({ functions: [] }) }),
}));
vi.mock("@/composables/useParser", () => ({
  default: () => ({
    sqlParser: async () => ({
      astify: vi.fn(() => ({ columns: [] })),
      parse: vi.fn(),
      sqlify: vi.fn(),
    }),
  }),
}));
vi.mock("@/utils/zincutils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/zincutils")>()),
  getTimezonesByOffset: vi.fn(() => Promise.resolve(["UTC"])),
}));
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: vi.fn(() => () => {}),
}));
// vi.mock is hoisted above the imports, so each factory has to load the helper itself.
vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      create_by_alert_id: vi.fn(() => Promise.resolve({ data: { code: 200, id: "a-new" } })),
      listByFolderId: vi.fn(() => Promise.resolve({ data: { list: [] } })),
    },
  });
});
vi.mock("@/services/alert_destination", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { list: vi.fn(() => Promise.resolve({ data: [{ name: "ops-webhook" }] })) },
  });
});
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { getSummary: vi.fn() } });
});
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/reodotdev_analytics", () => ({ useReo: () => ({ track: vi.fn() }) }));

const service = vi.mocked(autoresolve);

const GOAL = "Restart the ingest pods that stopped sending data.";
const BOX = '[data-test="alert-autoresolve-add-goal"] textarea';

const typeFix = async (w: VueWrapper) => {
  await w.find(BOX).setValue(GOAL);
  await w.find('[data-test="alert-autoresolve-add-name"] input').setValue("Roll back last deploy");
  w.findAllComponents(OSelect)
    .find((one) => one.attributes("data-test") === "alert-autoresolve-add-connections")
    ?.vm.$emit("update:modelValue", ["c1"]);
  await flushPromises();
};

const stubs = {
  QueryConfig: true,
  AlertSettings: true,
  CompareWithPast: true,
  Advanced: true,
  PreviewAlert: true,
  AlertSummary: true,
  AnomalyDetectionConfig: true,
  AnomalyAlerting: true,
  AnomalySummary: true,
  AnomalyDataPreview: true,
  JsonEditor: true,
  InlineSelectFolderDropdown: true,
  OPageHeader: true,
  CompositeAlertForm: true,
};

let wrapper: VueWrapper | null = null;
let router: Router;
let configBefore: Record<string, unknown>;

const EditorRoute = defineComponent({
  setup: () => () => h(AddAlert, { modelValue: {}, isUpdated: false, destinations: [] }),
});

// A prefill from AutoObserve is a whole alert that saves as it stands, with a destination.
const openNewAlert = async () => {
  const prefill = noDataAlert(
    {
      service: "svc-ingest-b",
      cluster: null,
      namespace: null,
      stream: { type: "logs", name: "ingest_b" },
      schema: ["service_name"],
    },
    {
      team: { name: "ops", folderId: "ops", folderName: "ops", source: "folder", reason: raw("") },
      notify: { destinations: ["ops-webhook"], reason: raw("") },
      now: 1_793_966_400_000_000,
    },
  )!;
  writeAlertPrefill(normalizePrefill(prefill));
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/alerts/edit/:alert_id", name: "editAlert", component: EditorRoute },
      { path: "/alerts/add", name: "addAlert", component: EditorRoute },
    ],
  });
  await router.push("/alerts/add?prefill=autoobserve&folder=ops");
  wrapper = mount(
    { render: () => h(RouterView) },
    { attachTo: document.body, global: { plugins: [i18n, router], provide: { store }, stubs } },
  );
  await flushPromises();
  await flushPromises();
  return wrapper;
};

const save = async () => {
  await wrapper!.findComponent({ name: "OForm" }).find("form").trigger("submit");
  await vi.waitFor(() => expect(alertsService.create_by_alert_id).toHaveBeenCalledTimes(1));
  await flushPromises();
  await flushPromises();
};

const listUpdates = () => wrapper!.findComponent(AddAlert).emitted("update:list") ?? [];

describe("AddAlert saves the AutoResolve typed in How should we fix it?", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    queryClient.clear();
    vi.clearAllMocks();
    configBefore = store.state.zoConfig;
    store.state.zoConfig = {
      ...configBefore,
      autoresolve_enabled: true,
      incidents_enabled: true,
      oncall_enabled: true,
    };
    service.getSummary.mockResolvedValue(
      axiosReply(
        autoresolveSummary({ connections: [{ id: "c1", name: "Cluster", can_approve: true }] }),
      ),
    );
    service.listSaved.mockResolvedValue(axiosReply({ autoresolve: [] }));
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    store.state.zoConfig = configBefore;
    takeAutoResolveNotSaved("a-new");
  });

  it("creates it for the id the alert's save answered with, then shows the list", async () => {
    service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved({ id: "s-new" })));
    const w = await openNewAlert();
    await typeFix(w);
    expect(w.find('[data-test="add-alert-autoresolve-save-line"]').text()).toContain(
      "saves with the alert",
    );

    await save();

    expect(service.createSaved).toHaveBeenCalledTimes(1);
    expect(service.createSaved.mock.calls[0][1]).toMatchObject({
      goal: GOAL,
      connection_ids: ["c1"],
      triggers: [{ alert_id: "a-new", kind: "alert" }],
    });
    // Nothing of the AutoResolve rides in the alert's own payload.
    const [, payload] = vi.mocked(alertsService.create_by_alert_id).mock.calls[0];
    expect(payload).not.toHaveProperty("_ui");
    expect(listUpdates().at(-1)).toEqual(["ops", { navigate: true }]);
    expect(router.currentRoute.value.name).toBe("addAlert");
  });

  it("with an empty box, saves the alert and creates no AutoResolve", async () => {
    await openNewAlert();

    await save();

    expect(service.createSaved).not.toHaveBeenCalled();
    expect(listUpdates().at(-1)).toEqual(["ops", { navigate: true }]);
  });

  it("when the AutoResolve is refused, opens the saved alert to edit with the text kept", async () => {
    service.createSaved.mockRejectedValue(
      autoresolveRefusal(422, "Cluster was removed. Take it out of this AutoResolve."),
    );
    const w = await openNewAlert();
    await typeFix(w);

    await save();

    expect(listUpdates().at(-1)).toEqual(["ops", { navigate: false }]);
    expect(router.currentRoute.value.name).toBe("editAlert");
    expect(router.currentRoute.value.params.alert_id).toBe("a-new");
    expect(vi.mocked(toast).mock.calls.map(([shown]) => shown)).toContainEqual({
      variant: "warning",
      message: "Alert saved, but an AutoResolve was not saved.",
    });
    expect(takeAutoResolveNotSaved("a-new")).toMatchObject({
      fixes: [
        {
          draft: { goal: GOAL, connectionIds: ["c1"], name: "Roll back last deploy" },
          refusal: "Cluster was removed. Take it out of this AutoResolve.",
        },
      ],
    });
  });
});
