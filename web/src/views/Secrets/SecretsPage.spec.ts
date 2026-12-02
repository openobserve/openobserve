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
import SecretsPage from "./SecretsPage.vue";
import secrets, { type OrgStoreStatus, type SecretListItem } from "@/services/secrets";
import { queryClient } from "@/composables/query/queryClient";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import users from "@/services/users";
import router from "@/test/unit/helpers/router";

vi.mock("@/services/secrets", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    default: {
      list: vi.fn(),
      status: vi.fn(),
      prescan: vi.fn(),
    },
  };
});

vi.mock("@/services/users", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, default: { ...actual.default, orgUsers: vi.fn() } };
});

const row = (over: Partial<SecretListItem>): SecretListItem => ({
  id: "id-1",
  name: "PAGERDUTY_ROUTING_KEY",
  kind: "secret",
  description: "PagerDuty service: checkout",
  state: "active",
  allowed_types: ["alert_destination"],
  selected_count: 0,
  allowed_hosts: ["events.pagerduty.com"],
  pin_mode: "hosts",
  private_locations: "off",
  envs: [{ env: "_org", state: "set", value_version: 1 }],
  usage_count: 2,
  source: "local",
  updated_at: Date.now() * 1000,
  updated_by: "priya@acme.io",
  ...over,
});

const OTableStub = {
  name: "OTableStub",
  props: ["data", "columns"],
  template: `<div data-test="table-stub">
    <slot name="toolbar" />
    <div v-for="r in data" :key="r.id" :data-test="'row-' + r.name">
      <slot name="cell-name" :row="r" />
      <slot name="cell-allowed" :row="r" />
      <slot name="cell-envs" :row="r" />
      <slot name="cell-pin" :row="r" />
      <slot name="cell-value" :row="r" />
      <slot name="cell-updated" :row="r" />
    </div>
    <slot v-if="!data.length" name="empty" />
  </div>`,
};

const mountPage = () =>
  mount(SecretsPage, {
    global: {
      plugins: [i18n, store, router],
      provide: { store },
      stubs: { OTable: OTableStub, ORefreshButton: true },
    },
  });

const mockStore = (opts: {
  secrets?: SecretListItem[];
  variables?: SecretListItem[];
  fga?: "on" | "off";
  ready?: boolean;
  prescan?: any[] | "forbidden";
  canCreate?: boolean;
  notReadyReason?: OrgStoreStatus["not_ready_reason"];
  mode?: OrgStoreStatus["mode"];
}) => {
  vi.mocked(secrets.list).mockImplementation(
    async (_org, params) =>
      ({
        data: {
          items: params?.kind === "variable" ? (opts.variables ?? []) : (opts.secrets ?? []),
        },
      }) as any,
  );
  vi.mocked(secrets.status).mockResolvedValue({
    data: {
      mode: opts.mode ?? "single_cluster",
      region: "",
      store_ready: opts.ready ?? true,
      not_ready_reason: opts.notReadyReason ?? "",
      fga: opts.fga ?? "on",
      can_create: opts.canCreate ?? true,
    },
  } as any);
  if (opts.prescan === "forbidden") {
    vi.mocked(secrets.prescan).mockRejectedValue({ response: { status: 403 } });
  } else {
    vi.mocked(secrets.prescan).mockResolvedValue({ data: { items: opts.prescan ?? [] } } as any);
  }
};

describe("SecretsPage", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
  });

  it("lists secrets with their pin and private-location badges and who updated them", async () => {
    mockStore({
      secrets: [
        row({}),
        row({
          id: "2",
          name: "SERVICENOW_BASIC",
          pin_mode: "any",
          pin_override_reason: "migrating",
        }),
        row({ id: "3", name: "SNOW_CHANGES_BASIC", pin_mode: "none", allowed_hosts: [] }),
        row({ id: "4", name: "API_TOKEN", private_locations: "on" }),
        row({ id: "5", name: "O2S__DB_PASSWORD", pin_mode: "legacy", private_locations: "legacy" }),
      ],
    });
    const w = mountPage();
    await flushPromises();

    expect(secrets.list).toHaveBeenCalledWith("default", { kind: "secret", limit: 100 });
    expect(w.find("[data-test='row-PAGERDUTY_ROUTING_KEY']").text()).toContain(
      "events.pagerduty.com",
    );
    expect(w.find("[data-test='row-PAGERDUTY_ROUTING_KEY']").text()).toContain(
      "All alert destinations",
    );
    expect(
      w.find("[data-test='secrets-page-row-SERVICENOW_BASIC-badge-any-host']").text(),
    ).toContain("Any host");
    expect(
      w.find("[data-test='secrets-page-row-SNOW_CHANGES_BASIC-badge-not-pinned']").text(),
    ).toContain("can't be used yet");
    expect(
      w.find("[data-test='secrets-page-row-API_TOKEN-badge-private-locations']").exists(),
    ).toBe(true);
    expect(w.find("[data-test='secrets-page-row-O2S__DB_PASSWORD-badge-legacy']").text()).toContain(
      "Legacy · no pin",
    );
    expect(w.find("[data-test='row-PAGERDUTY_ROUTING_KEY']").text()).toContain("priya@acme.io");
    expect(
      w
        .find("[data-test='secrets-page-row-O2S__DB_PASSWORD-badge-private-locations-legacy']")
        .exists(),
    ).toBe(true);
    w.unmount();
  });

  it("asks the server for deleted rows only when Show deleted is on", async () => {
    mockStore({ secrets: [row({})] });
    vi.mocked(secrets.list).mockImplementation(
      async (_org, params) =>
        ({
          data: {
            items: params?.deleted
              ? [row({ id: "2", name: "OLD_KEY", state: "deleted" })]
              : params?.kind === "secret"
                ? [row({})]
                : [],
          },
        }) as any,
    );
    const w: any = mountPage();
    await flushPromises();
    expect(secrets.list).not.toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ deleted: true }),
    );
    expect(w.find("[data-test='row-OLD_KEY']").exists()).toBe(false);
    w.vm.$.setupState.showDeleted = true;
    await flushPromises();
    expect(secrets.list).toHaveBeenCalledWith("default", {
      kind: "secret",
      limit: 100,
      deleted: true,
    });
    expect(w.find("[data-test='secrets-page-row-OLD_KEY-badge-deleted']").exists()).toBe(true);
    w.unmount();
  });

  it("shows variable values but never a secret value", async () => {
    mockStore({
      secrets: [row({ value: undefined })],
      variables: [
        row({ id: "v", name: "BASE_URL", kind: "variable", value: "https://shop.acme.io" }),
      ],
    });
    const w: any = mountPage();
    await flushPromises();
    expect(w.text()).not.toContain("https://shop.acme.io");
    w.vm.activeKind = "variable";
    await flushPromises();
    expect(w.find("[data-test='row-BASE_URL']").text()).toContain("https://shop.acme.io");
    w.unmount();
  });

  it.each([
    [{ ready: false }, ["getting ready"]],
    [
      { ready: false, notReadyReason: "refs_disabled" as const },
      ["not enabled on this cluster", "admin", "O2_SECRET_STORE_REFS_ENABLED"],
    ],
    [
      { ready: false, notReadyReason: "super_cluster" as const },
      ["not available in super-cluster deployments yet"],
    ],
    [
      { ready: false, mode: "super_cluster" as const },
      ["not available in super-cluster deployments yet"],
    ],
    [
      { ready: false, notReadyReason: "fga_mode_mismatch" as const },
      ["Nodes disagree", "permission (OpenFGA) mode", "Ask an admin to align"],
    ],
    [{ ready: false, notReadyReason: "upgrading" as const }, ["cluster upgrade in progress"]],
  ])("explains why the store is not ready for %j", async (opts, expected) => {
    mockStore(opts);
    const w = mountPage();
    await flushPromises();
    const banner = w.find("[data-test='secrets-page-not-ready-banner']").text();
    for (const text of expected) {
      expect(banner).toContain(text);
    }
    if (!expected.some((text) => /getting ready|upgrade/.test(text))) {
      expect(banner).not.toContain("upgrade in progress");
    }
    w.unmount();
  });

  it("shows the FGA-off banner only when fga is off, and no not-ready banner when ready", async () => {
    mockStore({ fga: "off", ready: true });
    const off = mountPage();
    await flushPromises();
    expect(off.find("[data-test='secrets-page-fga-off-banner']").text()).toContain(
      "Only org admins can create, use or manage secrets",
    );
    expect(off.find("[data-test='secrets-page-not-ready-banner']").exists()).toBe(false);
    off.unmount();
    queryClient.clear();
    mockStore({ fga: "on" });
    const on = mountPage();
    await flushPromises();
    expect(on.find("[data-test='secrets-page-fga-off-banner']").exists()).toBe(false);
    on.unmount();
  });

  it("shows the prescan banner and lists the hits on demand", async () => {
    mockStore({
      prescan: [
        {
          consumer_type: "alert_destination",
          consumer_id: "2bX9kq",
          consumer_name: "pd-checkout",
          field: "headers.Authorization",
          token: "{{secrets.PD_KEY}}",
        },
      ],
    });
    const w = mountPage();
    await flushPromises();
    expect(w.find("[data-test='secrets-page-prescan-banner']").text()).toContain(
      "1 consumer field holds secret or variable reference text",
    );
    expect(w.find("[data-test='secrets-page-prescan-list']").exists()).toBe(false);
    await w.find("[data-test='secrets-page-prescan-toggle']").trigger("click");
    expect(w.find("[data-test='secrets-page-prescan-list']").text()).toContain(
      "pd-checkout · headers.Authorization · {{secrets.PD_KEY}}",
    );
    w.unmount();
  });

  it("shows no prescan banner when the caller may not read prescan rows", async () => {
    mockStore({ prescan: "forbidden" });
    const w = mountPage();
    await flushPromises();
    expect(w.find("[data-test='secrets-page-prescan-banner']").exists()).toBe(false);
    w.unmount();
  });

  it("never names a region in a single cluster", async () => {
    mockStore({ secrets: [row({})], fga: "off" });
    const w = mountPage();
    await flushPromises();
    expect(w.text().toLowerCase()).not.toContain("region");
    w.unmount();
  });

  it.each([
    ["root", true],
    ["user", false],
  ])("shows Connect backend to an org-list role %s: %s", async (role, shown) => {
    store.state.currentuser.role = "";
    vi.mocked(users.orgUsers).mockResolvedValue({
      data: { data: [{ email: "example@gmail.com", role }] },
    } as any);
    mockStore({});
    const w: any = mountPage();
    await flushPromises();
    w.vm.tab = "backends";
    await flushPromises();
    expect(w.find("[data-test='secrets-page-connect-backend-btn']").exists()).toBe(shown);
    w.unmount();
  });

  it("offers no create to a member without a create grant and says rows may be hidden", async () => {
    store.state.currentuser.role = "";
    vi.mocked(users.orgUsers).mockResolvedValue({
      data: { data: [{ email: "example@gmail.com", role: "user" }] },
    } as any);
    mockStore({ canCreate: false });
    const w = mountPage();
    await flushPromises();
    expect(w.find("[data-test='secrets-page-new-btn']").exists()).toBe(false);
    const empty = w.find("[data-test='secrets-page-empty']");
    expect(empty.text()).not.toContain("No secrets yet");
    expect(empty.text()).toContain("No secrets you can see");
    expect(empty.text()).not.toContain("New secret");
    expect(empty.text()).not.toContain("New variable");
    w.unmount();
  });

  it("offers create to a member with a create grant", async () => {
    store.state.currentuser.role = "";
    vi.mocked(users.orgUsers).mockResolvedValue({
      data: { data: [{ email: "example@gmail.com", role: "user" }] },
    } as any);
    mockStore({ canCreate: true });
    const w = mountPage();
    await flushPromises();
    expect(w.find("[data-test='secrets-page-new-btn']").exists()).toBe(true);
    expect(w.find("[data-test='secrets-page-empty']").text()).toContain("New secret");
    w.unmount();
  });
});
