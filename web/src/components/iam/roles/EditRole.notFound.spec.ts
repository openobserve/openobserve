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
import { queryClient } from "@/composables/query/queryClient";
import { getAllRolePermissions, getRoles, getRoleUsers, updateRole } from "@/services/iam";
import { byTest, click } from "@/test/unit/helpers/draftDom";
import { hasEditorDraft, writeEditorDraft } from "@/utils/drafts/editorDraftStore";
import EditRole from "./EditRole.vue";

vi.setConfig({ testTimeout: 20000 });

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/aws-exports", () => ({ default: { isCloud: "false", isEnterprise: "true" } }));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams: vi.fn(async () => ({ list: [] })) }),
}));
vi.mock("@/services/iam", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    getResources: vi.fn(async () => ({
      data: [
        {
          key: "function",
          display_name: "Functions",
          has_entities: false,
          top_level: true,
          visible: true,
          parent: "",
          order: 1,
        },
      ],
    })),
    getRoles: vi.fn(async () => ({ data: ["Admin", "viewer"] })),
    getAllRolePermissions: vi.fn(async () => ({ data: [] })),
    getRoleUsers: vi.fn(async () => ({ data: [] })),
    updateRole: vi.fn(async () => ({ data: { code: 200 } })),
  });
});
vi.mock("@/services/users", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { orgUsers: vi.fn(async () => ({ data: { data: [] } })) },
  });
});
vi.mock("@/services/service_accounts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { list: vi.fn(async () => ({ data: { data: [] } })) },
  });
});

let router: Router;
let wrapper: VueWrapper | null = null;

const mountEditor = async (role: string) => {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/iam/roles/edit/:role_name", name: "editRole", component: EditRole },
      { path: "/iam/roles", name: "roles", component: defineComponent({ render: () => h("div") }) },
    ],
  });
  await router.push(`/iam/roles/edit/${role}`);
  wrapper = mount(
    { render: () => h(RouterView) },
    {
      attachTo: document.body,
      global: {
        plugins: [i18n, store, router],
        stubs: { QueryEditor: true, CodeQueryEditor: true },
      },
    },
  );
  await flushPromises();
  await flushPromises();
};

const EDITOR_CONTROLS = [
  "edit-role-save-btn",
  "edit-role-review-changes-btn",
  "edit-role-cancel-btn",
  "edit-role-tabs",
  "edit-role-permissions-section",
];

describe("EditRole for a role name that is not in the org", () => {
  beforeEach(() => {
    localStorage.clear();
    queryClient.clear();
    vi.mocked(getRoles).mockClear();
    vi.mocked(getAllRolePermissions).mockClear();
    vi.mocked(getRoleUsers).mockClear();
    vi.mocked(updateRole).mockClear();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = "";
  });

  it("shows a not-found state naming the role instead of a savable editor", async () => {
    await mountEditor("ghost");

    const notFound = byTest("edit-role-not-found");
    expect(notFound).not.toBeNull();
    expect(notFound?.textContent).toContain("ghost");
    EDITOR_CONTROLS.forEach((id) => expect(byTest(id), id).toBeNull());
  });

  it("loads nothing of the role and stores no draft for it", async () => {
    await mountEditor("ghost");

    expect(getAllRolePermissions).not.toHaveBeenCalled();
    expect(getRoleUsers).not.toHaveBeenCalled();
    expect(updateRole).not.toHaveBeenCalled();
    expect(Object.keys(localStorage).filter((key) => key.includes("ghost"))).toEqual([]);
  });

  it("drops the saved edit draft of the missing role", async () => {
    const scope = {
      kind: "iam_role" as const,
      org: "default",
      entityId: "ghost",
      userEmail: "example@gmail.com",
    };
    writeEditorDraft(scope, { data: { added: [], removed: [] }, baseHash: "x" });
    expect(hasEditorDraft(scope)).toBe(true);

    await mountEditor("ghost");

    expect(hasEditorDraft(scope)).toBe(false);
  });

  it("the button goes back to the roles list", async () => {
    await mountEditor("ghost");

    click("o2-empty-state-action-primary");
    await flushPromises();

    expect(router.currentRoute.value.name).toBe("roles");
  });

  it("renders the editor unchanged for a role in the list", async () => {
    await mountEditor("Admin");

    expect(byTest("edit-role-not-found")).toBeNull();
    EDITOR_CONTROLS.forEach((id) => expect(byTest(id), id).not.toBeNull());
    expect(getAllRolePermissions).toHaveBeenCalledTimes(1);
  });

  it("does not flash not-found while the role list is still loading", async () => {
    let release: (value: unknown) => void = () => undefined;
    vi.mocked(getRoles).mockImplementationOnce(
      () => new Promise((resolve) => (release = resolve)) as never,
    );
    await mountEditor("ghost");
    expect(byTest("edit-role-not-found")).toBeNull();

    release({ data: ["Admin"] });
    await flushPromises();
    await flushPromises();
    expect(byTest("edit-role-not-found")).not.toBeNull();
  });

  it("a failed role-list fetch is not shown as not-found", async () => {
    vi.mocked(getRoles).mockRejectedValueOnce({ response: { status: 500 }, message: "boom" });
    await mountEditor("ghost");

    expect(byTest("edit-role-not-found")).toBeNull();
    expect(byTest("edit-role-save-btn")).not.toBeNull();
  });
});
