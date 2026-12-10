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
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import i18n from "@/locales";
import enLocale from "@/locales/languages/en-US.json";
import IllustrationRbac from "./IllustrationRbac.vue";

const copy = enLocale.enterpriseFeature.lockedPage.illustration.rbac;
const prefix = "enterprise-feature-illustration";
const role = (id: string) => `[data-test="${prefix}-role-${id}"]`;
const perm = (module: string, action: string) =>
  `[data-test="${prefix}-perm-${module}-${action}"] button`;
const view = (mode: string) => `[data-test="${prefix}-view-${mode}"]`;
const count = (wrapper: ReturnType<typeof mountRbac>) =>
  wrapper.find(`[data-test="${prefix}-count"]`).text();

function mountRbac() {
  return mount(IllustrationRbac, { global: { plugins: [i18n] } });
}

describe("IllustrationRbac", () => {
  it("opens on the first role with its saved grants ticked", () => {
    const wrapper = mountRbac();
    expect(wrapper.find(role("sre_oncall")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(perm("stream", "list")).attributes("aria-checked")).toBe("true");
    expect(wrapper.find(perm("stream", "delete")).attributes("aria-checked")).toBe("false");
    expect(count(wrapper)).toBe("7 permissions");
    expect(wrapper.find(`[data-test="${prefix}-added"]`).exists()).toBe(false);
  });

  it("lists the custom roles with their user and service account counts", () => {
    const options = mountRbac().findAll('[data-test^="enterprise-feature-illustration-role-"]');
    expect(options).toHaveLength(3);
    expect(options[0]!.text()).toContain("sre_oncall");
    expect(options[0]!.text()).toContain("Users 6");
    expect(options[2]!.text()).toContain("Service accounts 3");
  });

  it("shows the table with the editor's action columns and module rows", () => {
    const wrapper = mountRbac();
    const headers = wrapper.findAll("thead th").map((th) => th.text());
    expect(headers).toEqual([
      copy.moduleColumn,
      copy.action.all,
      copy.action.list,
      copy.action.get,
      copy.action.create,
      copy.action.update,
      copy.action.delete,
    ]);
    expect(wrapper.findAll("tbody tr")).toHaveLength(5);
    expect(wrapper.find("tbody").text()).toContain(copy.module.dfolder);
  });

  it("toggles a permission locally and tracks the unsaved change", async () => {
    const wrapper = mountRbac();
    await wrapper.find(perm("stream", "delete")).trigger("click");
    expect(wrapper.find(perm("stream", "delete")).attributes("aria-checked")).toBe("true");
    expect(count(wrapper)).toBe("8 permissions");
    expect(wrapper.find(`[data-test="${prefix}-added"]`).text()).toBe("+1 unsaved");
    await wrapper.find(perm("stream", "list")).trigger("click");
    expect(wrapper.find(`[data-test="${prefix}-removed"]`).text()).toBe("-1 unsaved");
    await wrapper.find(perm("stream", "list")).trigger("click");
    expect(wrapper.find(`[data-test="${prefix}-removed"]`).exists()).toBe(false);
  });

  it("keeps each role's edits when switching roles", async () => {
    const wrapper = mountRbac();
    await wrapper.find(perm("function", "get")).trigger("click");
    await wrapper.find(role("dashboard_editor")).trigger("click");
    expect(wrapper.find(role("dashboard_editor")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(perm("dfolder", "all")).attributes("aria-checked")).toBe("true");
    expect(count(wrapper)).toBe("3 permissions");
    await wrapper.find(role("sre_oncall")).trigger("click");
    expect(wrapper.find(perm("function", "get")).attributes("aria-checked")).toBe("true");
  });

  it("switches to JSON and mirrors the ticked permissions", async () => {
    const wrapper = mountRbac();
    await wrapper.find(role("dashboard_editor")).trigger("click");
    await wrapper.find(view("json")).trigger("click");
    const parsed = JSON.parse(wrapper.find(`[data-test="${prefix}-panel-json"]`).text());
    expect(parsed).toEqual([
      { object: "stream:_all_default", permission: "AllowList" },
      { object: "stream:_all_default", permission: "AllowGet" },
      { object: "dfolder:_all_default", permission: "AllowAll" },
    ]);
    expect(wrapper.find("table").exists()).toBe(false);
    await wrapper.find(view("table")).trigger("click");
    expect(wrapper.find("table").exists()).toBe(true);
  });

  it("caps the JSON preview so it never scrolls and counts the rest", async () => {
    const wrapper = mountRbac();
    await wrapper.find(role("read_only")).trigger("click");
    await wrapper.find(view("json")).trigger("click");
    const pre = wrapper.find(`[data-test="${prefix}-panel-json"]`);
    expect(JSON.parse(pre.text())).toHaveLength(6);
    expect(pre.classes()).not.toContain("overflow-y-auto");
    expect(wrapper.find(`[data-test="${prefix}-panel-json-more"]`).text()).toBe("+4 more");
    await wrapper.find(role("dashboard_editor")).trigger("click");
    expect(wrapper.find(`[data-test="${prefix}-panel-json-more"]`).exists()).toBe(false);
  });

  it("uses keyboard-reachable controls", () => {
    const wrapper = mountRbac();
    expect(wrapper.find(role("read_only")).element.tagName).toBe("BUTTON");
    expect(wrapper.find(perm("alert", "get")).attributes("role")).toBe("checkbox");
    expect(wrapper.find(perm("alert", "get")).attributes("aria-label")).toBe("Alerts: Get");
    expect(wrapper.find(view("json")).element.tagName).toBe("BUTTON");
  });
});
