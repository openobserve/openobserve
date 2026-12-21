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
import { getGroup, getGroups, updateGroup } from "@/services/iam";
import { byTest, click } from "@/test/unit/helpers/draftDom";
import EditGroup from "./EditGroup.vue";

vi.setConfig({ testTimeout: 20000 });

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/aws-exports", () => ({ default: { isCloud: "false", isEnterprise: "true" } }));
vi.mock("@/services/iam", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    getGroups: vi.fn(async () => ({ data: ["dev", "ops"] })),
    getGroup: vi.fn(async (name: string) => ({ data: { name, users: [], roles: [] } })),
    updateGroup: vi.fn(async () => ({ data: {} })),
  });
});
vi.mock("./GroupRoles.vue", () => ({ default: { render: () => null } }));
vi.mock("./GroupUsers.vue", () => ({ default: { render: () => null } }));
vi.mock("./GroupServiceAccounts.vue", () => ({ default: { render: () => null } }));

let router: Router;
let wrapper: VueWrapper | null = null;

const mountEditor = async (group: string) => {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/iam/groups/edit/:group_name", name: "editGroup", component: EditGroup },
      {
        path: "/iam/groups",
        name: "groups",
        component: defineComponent({ render: () => h("div") }),
      },
    ],
  });
  await router.push(`/iam/groups/edit/${group}`);
  wrapper = mount(
    { render: () => h(RouterView) },
    { attachTo: document.body, global: { plugins: [i18n, store, router] } },
  );
  await flushPromises();
  await flushPromises();
};

const EDITOR_CONTROLS = ["edit-group-submit-btn", "edit-group-cancel-btn", "edit-group-tabs"];

describe("EditGroup for a group name that is not in the org", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.mocked(getGroups).mockClear();
    vi.mocked(getGroup).mockClear();
    vi.mocked(updateGroup).mockClear();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = "";
  });

  it("shows a not-found state naming the group instead of a savable editor", async () => {
    await mountEditor("ghost");

    const notFound = byTest("edit-group-not-found");
    expect(notFound).not.toBeNull();
    expect(notFound?.textContent).toContain("ghost");
    EDITOR_CONTROLS.forEach((id) => expect(byTest(id), id).toBeNull());
    expect(updateGroup).not.toHaveBeenCalled();
  });

  it("the button goes back to the groups list", async () => {
    await mountEditor("ghost");

    click("o2-empty-state-action-primary");
    await flushPromises();

    expect(router.currentRoute.value.name).toBe("groups");
  });

  it("renders the editor unchanged for a group in the list", async () => {
    await mountEditor("dev");

    expect(byTest("edit-group-not-found")).toBeNull();
    EDITOR_CONTROLS.forEach((id) => expect(byTest(id), id).not.toBeNull());
  });

  it("does not flash not-found while the group list is still loading", async () => {
    let release: (value: unknown) => void = () => undefined;
    vi.mocked(getGroups).mockImplementationOnce(
      () => new Promise((resolve) => (release = resolve)) as never,
    );
    await mountEditor("ghost");
    expect(byTest("edit-group-not-found")).toBeNull();

    release({ data: ["dev"] });
    await flushPromises();
    await flushPromises();
    expect(byTest("edit-group-not-found")).not.toBeNull();
  });

  it("a failed group-list fetch is not shown as not-found", async () => {
    vi.mocked(getGroups).mockRejectedValueOnce({ response: { status: 500 }, message: "boom" });
    await mountEditor("ghost");

    expect(byTest("edit-group-not-found")).toBeNull();
    EDITOR_CONTROLS.forEach((id) => expect(byTest(id), id).not.toBeNull());
  });

  it("the page header names the requested group, never a placeholder", async () => {
    await mountEditor("ghost");

    const header = document.body.querySelector("h1");
    expect(header?.textContent).toContain("ghost");
    expect(header?.textContent).not.toContain("dev");
  });

  it("the header names the requested group while the group is still loading", async () => {
    vi.mocked(getGroup).mockImplementationOnce(() => new Promise(() => undefined) as never);
    await mountEditor("ops");

    const header = document.body.querySelector("h1");
    expect(header?.textContent).toContain("ops");
    expect(header?.textContent).not.toContain("dev");
  });
});
