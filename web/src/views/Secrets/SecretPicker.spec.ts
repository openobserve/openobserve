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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import SecretPicker from "./SecretPicker.vue";
import secrets, { type SecretPickerItem } from "@/services/secrets";
import { queryClient } from "@/composables/query/queryClient";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";

vi.mock("@/services/secrets", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, default: { picker: vi.fn(), status: vi.fn() } };
});

const item = (over: Partial<SecretPickerItem>): SecretPickerItem => ({
  id: over.name ?? "x",
  name: "X",
  kind: "secret",
  pin_mode: "hosts",
  private_locations: "off",
  allowed_here: true,
  ...over,
});

const mountOpen = async (
  items: SecretPickerItem[],
  fga: "on" | "off" = "on",
  props: Record<string, unknown> = { consumerType: "alert_destination", consumerId: "pd-checkout" },
) => {
  vi.mocked(secrets.picker).mockResolvedValue({ data: { items } } as any);
  vi.mocked(secrets.status).mockResolvedValue({
    data: { mode: "single_cluster", region: "", store_ready: true, fga },
  } as any);
  const w: any = mount(SecretPicker, {
    props,
    global: {
      plugins: [i18n, store, router],
      provide: { store },
      stubs: {
        OPopover: { template: "<div><slot name='trigger' /><slot /></div>" },
        RouterLink: { template: "<a><slot /></a>" },
      },
    },
  });
  w.vm.$.setupState.open = true;
  await flushPromises();
  return w;
};

describe("SecretPicker", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
  });

  it("sends the typed search to the server", async () => {
    const w = await mountOpen([item({ name: "PAGERDUTY_ROUTING_KEY" })]);
    w.vm.$.setupState.search = "PAGER";
    await vi.waitFor(() =>
      expect(secrets.picker).toHaveBeenCalledWith("default", "alert_destination", "pd-checkout", {
        q: "PAGER",
      }),
    );
  });

  it("sends an unsaved check's locations so the server judges them, not the saved ones", async () => {
    await mountOpen([], "on", {
      consumerType: "synthetics_check",
      locations: ["us-east-1", "loc_private"],
    });
    expect(secrets.picker).toHaveBeenCalledWith("default", "synthetics_check", undefined, {
      locations: "us-east-1,loc_private",
    });
  });

  it("asks for usable_by with this consumer and lists names with pin state only", async () => {
    const w = await mountOpen([
      item({ name: "PAGERDUTY_ROUTING_KEY" }),
      item({ name: "SNOW_CHANGES_BASIC", pin_mode: "none" }),
      item({ name: "SERVICENOW_INSTANCE", kind: "variable" }),
    ]);
    expect(secrets.picker).toHaveBeenCalledWith("default", "alert_destination", "pd-checkout", {});
    expect(w.find("[data-test='secret-picker-item-PAGERDUTY_ROUTING_KEY-badge']").text()).toBe(
      "Pinned",
    );
    expect(w.find("[data-test='secret-picker-item-SNOW_CHANGES_BASIC-badge']").text()).toBe(
      "Pin on first use",
    );
    expect(w.text()).toContain("Variables");
  });

  it.each([
    [{ manage: true }, false],
    [{ manage_access: true }, true],
  ])("enables an any-host secret only for a manage-access holder (%j)", async (rights, enabled) => {
    const w = await mountOpen([item({ name: "SERVICENOW_BASIC", pin_mode: "any", rights })]);
    const btn = w.find("[data-test='secret-picker-item-SERVICENOW_BASIC']");
    expect(btn.attributes("disabled") === undefined).toBe(enabled);
    expect(w.find("[data-test='secret-picker-item-SERVICENOW_BASIC-badge']").text()).toBe(
      "Any host",
    );
    await btn.trigger("click");
    expect(!!w.emitted("pick")).toBe(enabled);
  });

  it("with requireManage, disables a secret the caller can't manage", async () => {
    const w = await mountOpen([
      item({ name: "OPENAI_KEY", rights: { manage: false } }),
      item({ name: "GITHUB_TOKEN", rights: { manage: true } }),
    ]);
    await w.setProps({ requireManage: true });
    const off = w.find("[data-test='secret-picker-item-OPENAI_KEY']");
    expect(off.attributes("disabled")).toBeDefined();
    expect(off.attributes("title")).toContain("Needs manage");
    expect(
      w.find("[data-test='secret-picker-item-GITHUB_TOKEN']").attributes("disabled"),
    ).toBeUndefined();
  });

  it.each([
    [undefined, false],
    [{ manage_access: true }, true],
  ])(
    "enables a secret not allowed here only for a manage-access holder (%j)",
    async (rights, enabled) => {
      const w = await mountOpen([
        item({ name: "SLACK_WEBHOOK_PATH", allowed_here: false, ...(rights ? { rights } : {}) }),
      ]);
      expect(
        w.find("[data-test='secret-picker-item-SLACK_WEBHOOK_PATH']").attributes("disabled") ===
          undefined,
      ).toBe(enabled);
    },
  );

  it("is empty with the FGA-off copy when nothing is usable", async () => {
    const w = await mountOpen([], "off");
    expect(w.find("[data-test='secret-picker-empty']").text()).toContain(
      "Only org admins can use secrets",
    );
  });

  it("offers store variables everywhere except in a synthetics check", async () => {
    const items = [
      item({ name: "API_TOKEN" }),
      item({ name: "REGION", kind: "variable" }),
      item({ name: "STAGE", kind: "variable" }),
    ];
    const check = await mountOpen(items, "on", { consumerType: "synthetics_check" });
    expect(check.find("[data-test='secret-picker-item-API_TOKEN']").exists()).toBe(true);
    expect(check.find("[data-test='secret-picker-item-REGION']").exists()).toBe(false);
    expect(check.text()).not.toContain("Variables");
    expect(check.find("[data-test='secret-picker-search'] input").attributes("placeholder")).toBe(
      "Search secrets",
    );
    expect(check.find("[data-test='secret-picker-trigger']").attributes("aria-label")).toBe(
      "Insert a secret",
    );
    expect(check.find("[data-test='secret-picker']").attributes("aria-label")).toBe("Secrets");
    check.unmount();

    for (const consumerType of ["alert_destination", "pipeline_destination", "ai_toolset"]) {
      queryClient.clear();
      const w = await mountOpen(items, "on", { consumerType });
      expect(w.find("[data-test='secret-picker-item-REGION']").exists()).toBe(true);
      await w.find("[data-test='secret-picker-item-REGION']").trigger("click");
      expect(w.emitted("pick")?.[0]).toEqual([items[1]]);
      expect(w.find("[data-test='secret-picker-trigger']").attributes("aria-label")).toBe(
        "Insert a secret or variable",
      );
      expect(w.find("[data-test='secret-picker']").attributes("aria-label")).toBe(
        "Secrets and variables",
      );
      w.unmount();
    }
  });

  it("shows the empty state in a check when the org has only variables", async () => {
    const w = await mountOpen([item({ name: "REGION", kind: "variable" })], "on", {
      consumerType: "synthetics_check",
    });
    expect(w.find("[data-test='secret-picker-empty']").exists()).toBe(true);
    expect(w.find("[data-test='secret-picker-item-REGION']").exists()).toBe(false);
  });

  it("marks a secret allowed on private locations in a check's picker, not a destination's", async () => {
    const items = [
      item({ name: "API_TOKEN", private_locations: "on" }),
      item({ name: "DEPLOY_TOKEN" }),
    ];
    const w = await mountOpen(items, "on", { consumerType: "synthetics_check" });
    expect(w.find("[data-test='secret-picker-item-API_TOKEN-private-locations']").text()).toBe(
      "Private locations",
    );
    expect(w.find("[data-test='secret-picker-item-DEPLOY_TOKEN-private-locations']").exists()).toBe(
      false,
    );
    w.unmount();
    queryClient.clear();
    const dest = await mountOpen(items);
    expect(dest.find("[data-test='secret-picker-item-API_TOKEN-private-locations']").exists()).toBe(
      false,
    );
  });
});
