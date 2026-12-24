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

// @vitest-environment jsdom
//
// Render tests for CreateProtocolCheck.vue — protocol check (HTTP/TCP/TLS/SSH)
// creation/editing page.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";

const $t = (key: string) => key;

const {
  mockServiceGetLocations,
  mockServiceCreate,
  mockServiceUpdate,
  mockServiceGet,
  mockServiceListEnvironments,
  mockServiceListGlobalVariables,
  mockRouterPush,
  mockToast,
} = vi.hoisted(() => ({
  mockServiceGetLocations: vi.fn().mockResolvedValue({
    data: { locations: [] },
  }),
  mockServiceCreate: vi.fn().mockResolvedValue({ data: { id: "proto-check-1" } }),
  mockServiceUpdate: vi.fn().mockResolvedValue({}),
  mockServiceGet: vi.fn().mockResolvedValue({ data: {} }),
  mockServiceListEnvironments: vi.fn().mockResolvedValue({ data: [] }),
  mockServiceListGlobalVariables: vi.fn().mockResolvedValue({ data: [] }),
  mockRouterPush: vi.fn(),
  mockToast: vi.fn(),
}));

vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({ t: $t })),
}));

vi.mock("vue-router", () => ({
  useRoute: () => ({
    params: {},
    query: {},
  }),
  useRouter: () => ({
    push: mockRouterPush,
    replace: vi.fn(),
  }),
  onBeforeRouteLeave: vi.fn(),
  onBeforeRouteUpdate: vi.fn(),
}));

vi.mock("@/services/synthetics", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getLocations: mockServiceGetLocations,
      create: mockServiceCreate,
      update: mockServiceUpdate,
      get: mockServiceGet,
      listEnvironments: mockServiceListEnvironments,
      listGlobalVariables: mockServiceListGlobalVariables,
    },
  });
});

vi.mock("@/services/alert_destination", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn().mockResolvedValue({ data: [] }),
    },
  });
});

vi.mock("@/utils/commons", () => ({
  getFoldersListByType: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: mockToast,
}));

vi.mock("@/utils/synthetics/buildPayload", () => ({
  buildCreateProtocolCheckPayload: vi.fn((data: any) => data),
  defaultProtocolConfig: vi.fn((type: string) => ({
    [type]: { port: 443, username: "", secret: "", timeout_ms: 10000 },
  })),
  mapResponseToProtocolCheck: vi.fn((data: any) => data),
}));

import CreateProtocolCheck from "./CreateProtocolCheck.vue";
import destinationService from "@/services/alert_destination";
import { getFoldersListByType } from "@/utils/commons";
import { queryClient } from "@/composables/query/queryClient";

// ── Stubs ────────────────────────────────────────────────────────────────
const baseStubs = {
  OPageHeader: {
    template: '<div data-test="synthetics-header"><slot /></div>',
    props: ["title", "subtitle", "back"],
  },
  // Mirrors the real OButton slot contract (OButton.vue): only `icon-left`,
  // default and `icon-right` are rendered. Any other slot name (e.g. `suffix`)
  // is silently dropped — which is exactly the bug this stub must surface.
  OButton: {
    template:
      '<button :data-test="$attrs[\'data-test\']" :disabled="disabled"><slot name="icon-left" /><slot /><slot name="icon-right" /></button>',
    props: ["variant", "size", "disabled", "loading", "class", "iconLeft"],
    inheritAttrs: true,
  },
  // Renders an identifiable marker per icon name so slot placement is assertable.
  OIcon: {
    template: '<span :data-test="`icon-${name}`" />',
    props: ["name", "size", "class"],
  },
  ODialog: {
    template: '<div v-if="open" :data-test="$attrs[\'data-test\']"><slot /></div>',
    props: ["open", "size", "title", "primaryButtonLabel", "secondaryButtonLabel"],
    emits: ["click:primary", "click:secondary", "update:open"],
    inheritAttrs: true,
  },
  CheckConfigure: {
    name: "CheckConfigure",
    template: '<div data-test="synthetics-check-configure"><slot name="type-config" /></div>',
    props: [
      "check",
      "checkType",
      "locations",
      "destinations",
      "folders",
      "class",
      "validationErrors",
      "knownVariables",
    ],
  },
  CreateBrowserTestSkeleton: {
    template: '<div data-test="synthetics-loading-skeleton" />',
    props: ["rows"],
  },
  CheckHttpConfig: {
    template: '<div data-test="synthetics-http-config" />',
    props: ["check", "validationErrors"],
  },
  CheckTcpConfig: {
    template: '<div data-test="synthetics-tcp-config" />',
    props: ["check", "validationErrors"],
  },
  CheckTlsConfig: {
    template: '<div data-test="synthetics-tls-config" />',
    props: ["check", "validationErrors"],
  },
  CheckSshConfig: {
    template: '<div data-test="synthetics-ssh-config" />',
    props: ["check", "validationErrors"],
  },
};

function mountPage(checkType: "http" | "tcp" | "tls" | "ssh" = "http", editId?: string) {
  return mount(CreateProtocolCheck, {
    props: {
      checkType,
      editId,
    },
    global: {
      plugins: [store],
      stubs: baseStubs,
    },
  });
}

/** Fields that satisfy the save rules, whatever the type. */
const validFields = (type = "http") => ({
  name: "Health",
  url: type === "http" ? "https://app.test" : "app.test",
  locations: ["us-east"],
  schedule: { type: "interval", intervalValue: 5, intervalUnit: "minutes" },
  [type]: { port: 443, username: "probe", secret: "", timeout_ms: 10000 },
});

async function edit(wrapper: VueWrapper, patch: Record<string, unknown>) {
  const configure = wrapper.findComponent({ name: "CheckConfigure" });
  configure.vm.$emit("update:check", { ...configure.props("check"), ...patch });
  await flushPromises();
}

async function save(wrapper: VueWrapper) {
  await wrapper.find('[data-test="synthetics-create-save-btn"]').trigger("click");
  await flushPromises();
}

describe("CreateProtocolCheck", () => {
  let wrapper: VueWrapper;

  beforeEach(() => {
    vi.clearAllMocks();
    mockServiceGetLocations.mockResolvedValue({
      data: { locations: [] },
    });
    mockServiceCreate.mockResolvedValue({ data: { id: "proto-check-1" } });
    mockServiceUpdate.mockResolvedValue({});
    mockServiceGet.mockResolvedValue({ data: {} });
  });

  it("selects the first listable folder when default is unavailable", async () => {
    vi.mocked(getFoldersListByType).mockResolvedValueOnce([{ folderId: "team", name: "Team" }]);
    wrapper = mountPage();
    await flushPromises();
    expect(
      wrapper.findComponent('[data-test="synthetics-check-configure"]').props("check").folder,
    ).toBe("team");
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  describe("locations fetch failure", () => {
    it("should stay silent when the endpoint 403s (community build)", async () => {
      mockServiceGetLocations.mockRejectedValue({ response: { status: 403 } });
      wrapper = mountPage();
      await flushPromises();
      expect(mockToast).not.toHaveBeenCalled();
    });

    it("should toast on a real fetch failure", async () => {
      mockServiceGetLocations.mockRejectedValue({ response: { status: 500 } });
      wrapper = mountPage();
      await flushPromises();
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "synthetics.locations.fetchFailed",
        }),
      );
    });
  });

  describe("destinations refresh", () => {
    // A destination made in another tab never expires this tab's cache, so only a forced read shows it.
    it("should re-read the destinations from the server when the picker asks for a refresh", async () => {
      wrapper = mountPage("http");
      await flushPromises();
      expect(destinationService.list).toHaveBeenCalledTimes(1);

      wrapper
        .findComponent('[data-test="synthetics-check-configure"]')
        .vm.$emit("refresh:destinations");
      await flushPromises();

      expect(destinationService.list).toHaveBeenCalledTimes(2);
    });
  });

  describe("initial render", () => {
    it("should render the protocol check form with check type HTTP", async () => {
      wrapper = mountPage("http");
      await flushPromises();

      expect(wrapper.exists()).toBe(true);
      expect(wrapper.find('[data-test="synthetics-check-configure"]').exists()).toBe(true);
    });

    it("should render the cancel and save buttons in the footer", async () => {
      wrapper = mountPage("http");
      await flushPromises();

      expect(wrapper.find('[data-test="synthetics-create-cancel-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="synthetics-create-save-btn"]').exists()).toBe(true);
    });

    // The footer actions are deliberately text-only — no leading or trailing
    // icons. The stub renders OButton's real slots, so a stray icon would show.
    it("should render the footer save button without an icon", async () => {
      wrapper = mountPage("http");
      await flushPromises();

      const saveBtn = wrapper.find('[data-test="synthetics-create-save-btn"]');
      expect(saveBtn.exists()).toBe(true);
      expect(saveBtn.find('[data-test^="icon-"]').exists()).toBe(false);
    });
  });

  describe("type-specific config", () => {
    it("should render HTTP config when checkType is http", async () => {
      wrapper = mountPage("http");
      await flushPromises();

      expect(wrapper.find('[data-test="synthetics-http-config"]').exists()).toBe(true);
    });

    it("should render TCP config when checkType is tcp", async () => {
      wrapper = mountPage("tcp");
      await flushPromises();

      expect(wrapper.find('[data-test="synthetics-tcp-config"]').exists()).toBe(true);
    });

    it("should render TLS config when checkType is tls", async () => {
      wrapper = mountPage("tls");
      await flushPromises();

      expect(wrapper.find('[data-test="synthetics-tls-config"]').exists()).toBe(true);
    });

    it("should render SSH config when checkType is ssh", async () => {
      wrapper = mountPage("ssh");
      await flushPromises();

      expect(wrapper.find('[data-test="synthetics-ssh-config"]').exists()).toBe(true);
    });
  });

  it("passes the names the target may use, and still saves with an undefined one", async () => {
    mockToast.mockReturnValue(() => {});
    mockServiceListGlobalVariables.mockResolvedValueOnce({ data: [{ name: "HOST" }] });
    wrapper = mountPage("tcp");
    await flushPromises();
    await edit(wrapper, { ...validFields("tcp"), url: "{{NOPE}}:443" });
    const configure = wrapper.findComponent({ name: "CheckConfigure" });
    expect(configure.props("knownVariables")).toEqual(new Set(["HOST"]));

    await save(wrapper);
    expect(configure.props("validationErrors")).toEqual({});
    expect(mockServiceCreate).toHaveBeenCalledTimes(1);
  });

  describe("save functionality", () => {
    it.each(["http", "tcp", "tls", "ssh"] as const)(
      "marks every blank %s field at once instead of sending the check",
      async (type) => {
        wrapper = mountPage(type);
        await flushPromises();
        await save(wrapper);

        expect(mockServiceCreate).not.toHaveBeenCalled();
        expect(mockToast).toHaveBeenCalledTimes(1);
        expect(mockToast).toHaveBeenCalledWith({
          variant: "error",
          message: "synthetics.validation.fixHighlightedFields",
        });
        const errors = wrapper.findComponent({ name: "CheckConfigure" }).props("validationErrors");
        expect(Object.keys(errors)).toEqual(expect.arrayContaining(["name", "url", "locations"]));
        expect(wrapper.find(`[data-test="synthetics-${type}-config"]`).exists()).toBe(true);
        expect(
          wrapper
            .findComponent(`[data-test="synthetics-${type}-config"]`)
            .props("validationErrors"),
        ).toEqual(errors);
      },
    );

    it("clears only the error of the field the user edits", async () => {
      wrapper = mountPage("ssh");
      await flushPromises();
      await save(wrapper);
      const errors = () =>
        wrapper.findComponent({ name: "CheckConfigure" }).props("validationErrors");
      expect(errors()).toHaveProperty(["ssh.username"]);

      await edit(wrapper, { ssh: { ...(validFields("ssh") as any).ssh } });
      expect(errors()).not.toHaveProperty(["ssh.username"]);
      expect(errors()).toHaveProperty("name");

      await edit(wrapper, { name: "Health" });
      expect(errors()).not.toHaveProperty("name");
      expect(errors()).toHaveProperty("url");
    });

    it("drops a refused schedule's error when the schedule type changes", async () => {
      wrapper = mountPage("tcp");
      await flushPromises();
      const errors = () =>
        wrapper.findComponent({ name: "CheckConfigure" }).props("validationErrors");
      const cron = { type: "cron", cron: "" };
      const interval = { type: "interval", intervalValue: 0, intervalUnit: "minutes", cron: "" };
      await edit(wrapper, { ...validFields("tcp"), schedule: cron });
      await save(wrapper);
      expect(errors()).toHaveProperty(["schedule.cron"]);

      await edit(wrapper, { schedule: interval });
      await edit(wrapper, { schedule: cron });
      expect(errors()).toEqual({});

      await edit(wrapper, { schedule: interval });
      await save(wrapper);
      expect(errors()).toEqual({ schedule: "synthetics.validation.wholeNumberMin" });
      expect(mockServiceCreate).not.toHaveBeenCalled();
    });

    it("saves an SSH check with no password", async () => {
      mockToast.mockReturnValue(() => {});
      wrapper = mountPage("ssh");
      await flushPromises();
      await edit(wrapper, validFields("ssh"));
      await save(wrapper);
      expect(mockServiceCreate).toHaveBeenCalledTimes(1);
    });

    it("should call syntheticsService.create on save when not editing", async () => {
      wrapper = mountPage("http");
      await flushPromises();
      await edit(wrapper, validFields());

      const saveBtn = wrapper.find('[data-test="synthetics-create-save-btn"]');
      await saveBtn.trigger("click");
      await flushPromises();

      expect(mockServiceCreate).toHaveBeenCalled();
    });

    it("should call syntheticsService.update on save when editing", async () => {
      // A direct grant reaches the check, so its unlisted folder stays its folder.
      mockServiceGet.mockResolvedValue({
        data: { ...validFields(), folder: "direct-grant-folder" },
      });
      vi.mocked(getFoldersListByType).mockResolvedValueOnce([{ folderId: "team", name: "Team" }]);
      wrapper = mountPage("http", "edit-id-123");
      await flushPromises();

      const saveBtn = wrapper.find('[data-test="synthetics-create-save-btn"]');
      await saveBtn.trigger("click");
      await flushPromises();

      expect(mockServiceUpdate).toHaveBeenCalled();
      // The second argument should be the edit ID
      const callArgs = mockServiceUpdate.mock.calls[0];
      expect(callArgs[1]).toBe("edit-id-123");
      expect(callArgs[2].folder).toBe("direct-grant-folder");
      expect(callArgs[3]).toBe("direct-grant-folder");
      expect(
        wrapper.findComponent('[data-test="synthetics-check-configure"]').props("folders"),
      ).toEqual([
        { folderId: "team", name: "Team" },
        { folderId: "direct-grant-folder", name: "dashboard.currentFolderLabel" },
      ]);
    });

    it("does not send an SSH check whose password or key holds a secret ref", async () => {
      mockToast.mockReturnValue(() => {});
      wrapper = mountPage("ssh");
      await flushPromises();
      const configure = wrapper.findComponent({ name: "CheckConfigure" });
      const check = configure.props("check");
      await configure.vm.$emit("update:check", {
        ...check,
        ssh: { ...check.ssh, secret: "{{secrets.box_pw}}" },
      });
      await flushPromises();
      await wrapper.find('[data-test="synthetics-create-save-btn"]').trigger("click");
      await flushPromises();

      expect(mockServiceCreate).not.toHaveBeenCalled();
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error", message: "secrets.ref.error.fieldRefused" }),
      );
    });

    // B5: the save sent null for the hidden override, so the local name is dropped too.
    it("drops a hidden override from the form after a save with no destination", async () => {
      mockToast.mockReturnValue(() => {});
      wrapper = mountPage("http");
      await flushPromises();
      await edit(wrapper, validFields());
      const configure = wrapper.findComponent({ name: "CheckConfigure" });
      await configure.vm.$emit("update:check", {
        ...configure.props("check"),
        template: "ops-card",
      });
      await flushPromises();
      await wrapper.find('[data-test="synthetics-create-save-btn"]').trigger("click");
      await flushPromises();

      expect(mockServiceCreate).toHaveBeenCalledTimes(1);
      expect(configure.props("check").template).toBeNull();
    });

    it("logs a failed save without the request body the user typed", async () => {
      mockToast.mockReturnValue(() => {});
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      mockServiceCreate.mockRejectedValue({
        config: { data: '{"password":"hunter2"}' },
        response: { status: 500, data: { code: "boom" } },
      });
      wrapper = mountPage("http");
      await flushPromises();
      await edit(wrapper, validFields());
      await wrapper.find('[data-test="synthetics-create-save-btn"]').trigger("click");
      await flushPromises();
      const saveLog = log.mock.calls.find((c) => c[0] === "[synthetics] save failed");
      expect(saveLog?.[1]).toEqual({ status: 500, code: "boom" });
      expect(JSON.stringify(log.mock.calls)).not.toContain("hunter2");
      log.mockRestore();
    });

    it.each([
      ["saved", () => Promise.resolve({ data: { id: "proto-check-1" } })],
      ["refused", () => Promise.reject({ response: { status: 400, data: { code: "x" } } })],
    ])("keeps no submitted credential in the mutation cache once %s", async (_label, reply) => {
      mockToast.mockReturnValue(() => {});
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      mockServiceCreate.mockImplementation(reply as any);
      wrapper = mountPage("http");
      await flushPromises();
      await edit(wrapper, validFields());
      const configure = wrapper.findComponent({ name: "CheckConfigure" });
      await configure.vm.$emit("update:check", {
        ...configure.props("check"),
        password: "pr0be-s3cret",
      });
      await flushPromises();
      await wrapper.find('[data-test="synthetics-create-save-btn"]').trigger("click");
      await flushPromises();
      expect(JSON.stringify(mockServiceCreate.mock.calls)).toContain("pr0be-s3cret");
      await new Promise((resolve) => setTimeout(resolve, 5));
      const cached = queryClient
        .getMutationCache()
        .getAll()
        .map((m) => m.state);
      expect(JSON.stringify(cached)).not.toContain("pr0be-s3cret");
      log.mockRestore();
    });

    // B1: the picker shows the server's template refusal through validationErrors.template.
    it("puts a refused template's reason under the picker and clears it on a new pick", async () => {
      // The loading toast's dismiss runs in the catch, so the mock must return one.
      mockToast.mockReturnValue(() => {});
      mockServiceCreate.mockRejectedValue({
        response: {
          status: 400,
          data: { message: "template 'ops-card' does not apply to synthetics" },
        },
      });
      wrapper = mountPage("http");
      await flushPromises();
      await edit(wrapper, validFields());
      await wrapper.find('[data-test="synthetics-create-save-btn"]').trigger("click");
      await flushPromises();

      const configure = wrapper.findComponent({ name: "CheckConfigure" });
      expect(configure.props("validationErrors").template).toBe(
        "template 'ops-card' does not apply to synthetics",
      );

      await configure.vm.$emit("update:check", { ...configure.props("check"), template: "other" });
      await flushPromises();
      expect(configure.props("validationErrors").template).toBeUndefined();
    });

    it.each([
      [
        "maps a secret_error code to its message",
        { secret_error: "ref_follows_redirects", message: "raw server text" },
        "secrets.ref.error.followsRedirects",
      ],
      [
        "falls back to the server message for an unknown code",
        { secret_error: "something_new", message: "raw server text" },
        "raw server text",
      ],
    ])("%s on a failed save", async (_label, data, expected) => {
      mockToast.mockReturnValue(() => {});
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      mockServiceCreate.mockRejectedValue({ response: { status: 400, data } });
      wrapper = mountPage("http");
      await flushPromises();
      await edit(wrapper, validFields());
      await wrapper.find('[data-test="synthetics-create-save-btn"]').trigger("click");
      await flushPromises();
      expect(mockToast).toHaveBeenCalledWith({ variant: "error", message: expected });
      log.mockRestore();
    });
  });
});
