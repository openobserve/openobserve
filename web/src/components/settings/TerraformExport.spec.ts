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

import JSZip from "jszip";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import TerraformExport from "./TerraformExport.vue";
import TerraformResourcePanel from "./terraformExport/TerraformResourcePanel.vue";
import TerraformFileTree from "./terraformExport/TerraformFileTree.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import { downloadFile } from "@/utils/dom";
import productAnalytics from "@/services/product_analytics";

vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => ({
    state: {
      selectedOrganization: { identifier: "default", label: "Default" },
      API_ENDPOINT: "https://o2.example.com/",
      zoConfig: {},
    },
  }),
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));

vi.mock("@/utils/dom", () => ({ downloadFile: vi.fn(() => true) }));

const { streamList, alertMap, roleGate, roleList } = vi.hoisted(() => ({
  roleList: vi.fn(async (): Promise<string[]> => ["admin", "viewer"]),
  streamList: vi.fn(async () => [{ name: "app", stream_type: "logs", settings: {} }]),
  alertMap: vi.fn(),
  // When set, role detail reads wait on these, one per read, in order.
  roleGate: {
    pending: null as null | ((value: unknown) => void)[],
    waiting: [] as Promise<unknown>[],
  },
}));

// Real types whose reads are replaced: two readable, one the role cannot list, one counted only.
vi.mock("@/utils/terraformExport/resourceTypes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/terraformExport/resourceTypes")>();
  const real = (type: string) => actual.RESOURCE_TYPES.find((d) => d.type === type)!;
  return {
    ...actual,
    RESOURCE_TYPES: [
      {
        ...real("alert"),
        map: alertMap.mockImplementation(real("alert").map),
        list: async () => [
          {
            alert_id: "a1",
            name: "High error rate",
            folder_id: "default",
            alert_type: "scheduled",
          },
        ],
        detail: async () => ({
          name: "High error rate",
          stream_type: "logs",
          stream_name: "app",
          enabled: true,
          query_condition: { type: "sql", sql: "SELECT count(*) FROM app" },
          trigger_condition: { period: 5, operator: ">=", threshold: 1, frequency: 5 },
        }),
      },
      {
        ...real("function"),
        list: async () => {
          throw Object.assign(new Error("forbidden"), { response: { status: 403 } });
        },
      },
      {
        ...real("role"),
        list: roleList,
        detail: async (_ctx: unknown, item: { id: string }) => {
          if (roleGate.pending) await new Promise((resolve) => roleGate.pending!.push(resolve));
          return {
            name: item.id,
            permissions: [{ object: "stream", permission: "AllowGet" }],
            users: [],
          };
        },
      },
      { ...real("stream"), count: async () => 1200, list: streamList },
    ],
  };
});

const mountPage = async () => {
  const wrapper = mount(TerraformExport, { global: { plugins: [i18n] } });
  await flushPromises();
  return wrapper;
};

type Wrapper = Awaited<ReturnType<typeof mountPage>>;

const select = async (wrapper: Wrapper, type: string) => {
  await wrapper.find(`[data-test="terraform-export-type-${type}-checkbox"]`).trigger("click");
  await flushPromises();
};

const filePaths = (wrapper: Wrapper): string[] => {
  const walk = (nodes: any[]): string[] =>
    nodes.flatMap((n) => (n.kind === "folder" ? walk(n.children) : [n.path]));
  return walk(wrapper.findComponent(TerraformFileTree).props("nodes") as any[]);
};

afterEach(() => {
  vi.clearAllMocks();
  roleGate.pending = null;
});

describe("TerraformExport", () => {
  it("counts each type on open, marks a forbidden one, and lists none in full", async () => {
    const wrapper = await mountPage();
    expect(wrapper.find('[data-test="terraform-export-type-alert-count"]').text()).toBe("1");
    expect(wrapper.find('[data-test="terraform-export-type-role-count"]').text()).toBe("2");
    expect(wrapper.find('[data-test="terraform-export-type-stream-count"]').text()).toBe("1200");
    expect(streamList).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="terraform-export-type-function-detail"]').text()).toContain(
      "permission",
    );
    expect(wrapper.find('[data-test="terraform-export-type-function-count"]').exists()).toBe(false);
    expect([
      ...(wrapper.findComponent(TerraformResourcePanel).props("selected") as Set<string>),
    ]).toEqual([]);
    expect(wrapper.find('[data-test="terraform-export-no-selection"]').exists()).toBe(true);
    expect(
      wrapper.find('[data-test="terraform-export-download"]').attributes("disabled"),
    ).toBeDefined();
    expect(productAnalytics.track).toHaveBeenCalledWith("terraform_export_opened");
  });

  it("reads full objects for a selected type and builds its resource files", async () => {
    const wrapper = await mountPage();
    await select(wrapper, "alert");
    await select(wrapper, "role");
    expect(filePaths(wrapper)).toEqual([
      "providers.tf",
      "imports.tf",
      "access.tf",
      "alerts.tf",
      "README.md",
      "import.sh",
    ]);
    await wrapper.find('[data-test="terraform-export-file-alerts.tf"]').trigger("click");
    const code = wrapper.find('[data-test="terraform-export-code"]').text();
    expect(code).toContain('resource "openobserve_alert" "high_error_rate"');
    expect(code).toContain("SELECT count(*) FROM app");
    expect(wrapper.find('[data-test="terraform-export-summary"]').text()).toContain("3 resources");
    await select(wrapper, "role");
    expect(filePaths(wrapper)).not.toContain("access.tf");
    expect(wrapper.find('[data-test="terraform-export-root"]').text()).toBe("default-openobserve");
  });

  it("keeps the file tree and the code viewer as separate fixed-height scroll panes", async () => {
    const wrapper = await mountPage();
    await select(wrapper, "alert");
    const tree = wrapper.find('[data-test="terraform-export-files"] ul').classes();
    expect(tree).toEqual(expect.arrayContaining(["min-h-0", "flex-1", "overflow-y-auto"]));
    const code = wrapper.find('[data-test="terraform-export-code"]').classes();
    expect(code).toEqual(
      expect.arrayContaining(["min-h-0", "flex-1", "[&_.o2-code-pre]:overflow-auto"]),
    );
    const pane = wrapper.find('[data-test="terraform-export-code"]').element.parentElement!;
    expect(pane.className).toContain("min-h-0");
    expect(pane.className).not.toContain("overflow-auto");
  });

  it("exports only the objects picked inside an expanded type", async () => {
    const wrapper = await mountPage();
    await wrapper.find('[data-test="terraform-export-type-role-expand"]').trigger("click");
    await flushPromises();
    await wrapper
      .find('[data-test="terraform-export-object-role-viewer-checkbox"]')
      .trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="terraform-export-type-role-count"]').text()).toBe("1/2");
    await wrapper.find('[data-test="terraform-export-file-access.tf"]').trigger("click");
    const code = wrapper.find('[data-test="terraform-export-code"]').text();
    expect(code).toContain('resource "openobserve_role" "viewer"');
    expect(code).not.toContain('"admin"');
    expect(wrapper.find('[data-test="terraform-export-summary"]').text()).toContain("1 resource");
    expect(wrapper.find('[data-test="terraform-export-selected-footer"]').text()).toContain(
      "1 resource selected",
    );
  });

  it("lists an expanded count-only type again after a refresh", async () => {
    const wrapper = await mountPage();
    await wrapper.find('[data-test="terraform-export-type-stream-expand"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="terraform-export-object-stream-logs/app"]').exists()).toBe(
      true,
    );
    await wrapper.find('[data-test="terraform-export-refresh"]').trigger("click");
    await flushPromises();
    await flushPromises();
    expect(streamList).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-test="terraform-export-object-stream-logs/app"]').exists()).toBe(
      true,
    );
    expect(wrapper.find('[data-test="terraform-export-objects-stream-loading"]').exists()).toBe(
      false,
    );
  });

  it("lists a count-only type in full once it is selected", async () => {
    const wrapper = await mountPage();
    await select(wrapper, "stream");
    expect(streamList).toHaveBeenCalledTimes(1);
    expect(filePaths(wrapper)).toContain("streams.tf");
  });

  it("selects a whole group and filters types by search", async () => {
    const wrapper = await mountPage();
    await wrapper.find('[data-test="terraform-export-area-access-all"]').trigger("click");
    await flushPromises();
    expect(filePaths(wrapper)).toContain("access.tf");
    await wrapper.find('[data-test="terraform-export-search"] input').setValue("stream");
    await flushPromises();
    expect(wrapper.find('[data-test="terraform-export-type-stream"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="terraform-export-type-alert"]').exists()).toBe(false);
  });

  it("switches the README and run instructions to OpenTofu", async () => {
    const wrapper = await mountPage();
    await select(wrapper, "alert");
    await wrapper.find('[data-test="terraform-export-file-README.md"]').trigger("click");
    expect(wrapper.find('[data-test="terraform-export-code"]').text()).toContain("terraform init");
    wrapper.findComponent(OToggleGroup).vm.$emit("update:modelValue", "tofu");
    await flushPromises();
    const readme = wrapper.find('[data-test="terraform-export-code"]').text();
    expect(readme).toContain("tofu init");
    expect(readme).not.toContain("terraform init");
    wrapper.findComponent(OTabs).vm.$emit("update:modelValue", "run");
    await flushPromises();
    expect(wrapper.find('[data-test="terraform-export-run-plan"]').text()).toContain("tofu plan");
    expect(wrapper.find('[data-test="terraform-export-run-plan"]').text()).toContain("1 to import");
  });

  it("downloads a zip holding the generated project", async () => {
    const wrapper = await mountPage();
    await select(wrapper, "alert");
    await select(wrapper, "role");
    await wrapper.find('[data-test="terraform-export-download"]').trigger("click");
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalled());
    const [name, blob] = vi.mocked(downloadFile).mock.calls[0];
    expect(name).toBe("default-openobserve.zip");
    const zip = await JSZip.loadAsync(blob as Blob);
    const paths = Object.values(zip.files)
      .filter((f) => !f.dir)
      .map((f) => f.name)
      .sort();
    expect(paths).toEqual([
      "default-openobserve/README.md",
      "default-openobserve/access.tf",
      "default-openobserve/alerts.tf",
      "default-openobserve/import.sh",
      "default-openobserve/imports.tf",
      "default-openobserve/providers.tf",
    ]);
    const providers = await zip.file("default-openobserve/providers.tf")!.async("string");
    expect(providers).toContain('endpoint = "https://o2.example.com"');
    await flushPromises();
    expect(productAnalytics.track).toHaveBeenCalledWith("terraform_export_downloaded", {
      tool: "terraform",
      types: 2,
      count: 3,
    });
  });

  it("does not regenerate a completed type's files while another type is still being read", async () => {
    const wrapper = await mountPage();
    await select(wrapper, "alert");
    expect(filePaths(wrapper)).toContain("alerts.tf");
    roleGate.pending = [];
    await select(wrapper, "role");
    await flushPromises();
    const before = alertMap.mock.calls.length;
    // The first role read lands while the second is still pending.
    await vi.waitFor(() => expect(roleGate.pending!.length).toBeGreaterThan(0));
    roleGate.pending!.shift()!(undefined);
    await flushPromises();
    expect(alertMap.mock.calls.length).toBe(before);
    await vi.waitFor(() => expect(roleGate.pending!.length).toBeGreaterThan(0));
    roleGate.pending!.shift()!(undefined);
    await flushPromises();
    // Completing the role type is the one change that rebuilds the project.
    expect(filePaths(wrapper)).toContain("access.tf");
    expect(alertMap.mock.calls.length).toBe(before + 1);
  });

  it("blocks the download when a picked type's relisting fails, even with its row collapsed", async () => {
    const wrapper = await mountPage();
    await select(wrapper, "alert");
    await select(wrapper, "stream");
    expect(filePaths(wrapper)).toContain("streams.tf");
    streamList.mockRejectedValueOnce(new Error("listing failed"));
    await wrapper.find('[data-test="terraform-export-refresh"]').trigger("click");
    await flushPromises();
    await flushPromises();
    expect(wrapper.find('[data-test="terraform-export-objects-stream"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="terraform-export-type-stream-detail"]').text()).toContain(
      "listing failed",
    );
    expect(wrapper.find('[data-test="terraform-export-type-stream-retry"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="terraform-export-blocked"]').text()).toContain("Streams");
    expect(
      wrapper.find('[data-test="terraform-export-download"]').attributes("disabled"),
    ).toBeDefined();
    await wrapper.find('[data-test="terraform-export-type-stream-retry"]').trigger("click");
    await flushPromises();
    await flushPromises();
    expect(wrapper.find('[data-test="terraform-export-blocked"]').exists()).toBe(false);
    expect(filePaths(wrapper)).toContain("streams.tf");
  });

  it("shows the files as loading, not blocked, while a refresh is still relisting", async () => {
    const wrapper = await mountPage();
    await select(wrapper, "stream");
    let release!: (rows: unknown[]) => void;
    streamList.mockImplementationOnce(() => new Promise((resolve) => (release = resolve as any)));
    await wrapper.find('[data-test="terraform-export-refresh"]').trigger("click");
    await flushPromises();
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(wrapper.find('[data-test="terraform-export-blocked"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="terraform-export-summary"]').text()).not.toContain(
      "could not be read",
    );
    expect(wrapper.find('[data-test="terraform-export-files-loading"]').exists()).toBe(true);
    release([{ name: "app", stream_type: "logs", settings: {} }]);
    await flushPromises();
    await flushPromises();
    expect(filePaths(wrapper)).toContain("streams.tf");
  });

  it("lets the user drop just the picks of a type that became unavailable on refresh", async () => {
    const wrapper = await mountPage();
    await select(wrapper, "alert");
    await select(wrapper, "role");
    roleList.mockRejectedValueOnce(
      Object.assign(new Error("forbidden"), { response: { status: 403 } }),
    );
    await wrapper.find('[data-test="terraform-export-refresh"]').trigger("click");
    await flushPromises();
    await flushPromises();
    expect(wrapper.find('[data-test="terraform-export-type-role-detail"]').text()).toContain(
      "remove them",
    );
    expect(wrapper.find('[data-test="terraform-export-type-role-retry"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="terraform-export-blocked"]').exists()).toBe(true);
    await wrapper.find('[data-test="terraform-export-type-role-drop"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="terraform-export-blocked"]').exists()).toBe(false);
    expect(
      wrapper.find('[data-test="terraform-export-type-alert-checkbox"]').attributes("data-state") ??
        "",
    ).not.toBe("unchecked");
    expect(filePaths(wrapper)).toContain("alerts.tf");
    expect(
      wrapper.find('[data-test="terraform-export-download"]').attributes("disabled"),
    ).toBeUndefined();
  });
});
