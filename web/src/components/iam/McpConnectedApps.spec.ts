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
import i18n from "@/locales";
import { queryClient } from "@/composables/query/queryClient";
import { ConfirmDialogStub, axiosError } from "@/test/unit/helpers/slack";
import type { McpRegionNote } from "@/types/mcpOAuth";
import McpConnectedApps from "./McpConnectedApps.vue";

const { get, del, patch } = vi.hoisted(() => ({ get: vi.fn(), del: vi.fn(), patch: vi.fn() }));
vi.mock("@/services/http", () => ({ default: () => ({ get, delete: del, patch }) }));

const OTableToolbarStub = {
  template: "<div><slot name='toolbar' /><slot name='toolbar-trailing' /></div>",
};
const rowStubs = {
  OTable: {
    props: ["data"],
    template:
      "<div><slot name='toolbar' /><slot v-for='row in data' name='cell-actions' :row='row' /></div>",
  },
  ODropdown: { template: "<div><slot name='trigger' /><slot /></div>" },
  ODropdownItem: {
    emits: ["select"],
    template: "<button @click=\"$emit('select')\"><slot /></button>",
  },
  ConfirmDialog: ConfirmDialogStub,
};

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  del.mockRejectedValue(axiosError(500));
});

describe("McpConnectedApps", () => {
  it("every column but the actions can be resized", async () => {
    get.mockResolvedValue({ data: { grants: [], next_cursor: null, region: null } });
    const w = mount(McpConnectedApps, {
      props: { org: "acme", orgName: "Acme Prod" },
      global: { plugins: [i18n], stubs: { ConfirmDialog: ConfirmDialogStub } },
    });
    await flushPromises();
    const resizable = w.findAll("th").filter((th) => th.find(".resizer").exists());
    expect(resizable.map((th) => th.text())).toEqual([
      "Person",
      "Type",
      "Access",
      "Connected",
      "Last used",
    ]);
  });

  const eu1 = { name: "eu1", web_url: "https://eu1.example.com" };
  it.each([
    { name: "outside a super cluster", region: null, links: null },
    { name: "with no other region", region: { name: "us1", others: [] }, links: null },
    {
      name: "with one other region, linked to its admin tab",
      region: { name: "us1", others: [eu1] },
      links: ["https://eu1.example.com/web/iam/mcpServer?org_identifier=acme&tab=connected"],
    },
    {
      name: "while a revoke failure holds the slot",
      region: { name: "us1", others: [eu1] },
      revokeAllFails: true,
      links: null,
    },
  ])(
    "the region note $name",
    async (row: {
      region: McpRegionNote | null;
      links: string[] | null;
      revokeAllFails?: boolean;
    }) => {
      get.mockResolvedValue({ data: { grants: [], next_cursor: null, region: row.region } });
      const w = mount(McpConnectedApps, {
        props: { org: "acme", orgName: "Acme Prod" },
        global: {
          plugins: [i18n],
          stubs: { OTable: OTableToolbarStub, ConfirmDialog: ConfirmDialogStub },
        },
      });
      await flushPromises();
      if (row.revokeAllFails) {
        await w.get('[data-test="mcp-oauth-revoke-all"]').trigger("click");
        await w.get('[data-test-stub="confirm-ok"]').trigger("click");
        await flushPromises();
      }

      expect(w.find('[data-test="mcp-admin-revoke-failed"]').exists()).toBe(!!row.revokeAllFails);
      const note = w.find('[data-test="mcp-admin-region-note"]');
      expect(note.exists()).toBe(!!row.links);
      if (!row.links) return;
      expect(note.findAll("a").map((a) => [a.attributes("href"), a.attributes("target")])).toEqual(
        row.links.map((href) => [href, "_blank"]),
      );
    },
  );

  const full = { access: "role", admin_read_only: false };
  const ownReadOnly = { access: "read", admin_read_only: false };
  const limited = { access: "read", admin_read_only: true };
  it.each([
    { action: "make-read-only", row: full, access: "read", answer: null, failure: null },
    { action: "make-read-only", row: ownReadOnly, access: "read", answer: null, failure: null },
    {
      action: "make-read-only",
      row: full,
      access: "read",
      answer: 500,
      failure: "Couldn't make Ana's apps read-only",
    },
    { action: "allow-full", row: limited, access: "role", answer: null, failure: null },
    {
      action: "allow-full",
      row: limited,
      access: "role",
      answer: 500,
      failure: "Couldn't allow full access for Ana's apps",
    },
  ])("$action ($row.access, $answer) covers every app, once confirmed", async (given) => {
    // Both people connected the same app, so their grants share an id.
    const grant = (user_id: string, row: typeof full) => ({
      id: "g1",
      user_id,
      name: "Ana",
      client_name: "Code Agent",
      ...row,
    });
    const other = given.row === limited ? full : limited;
    get.mockResolvedValue({
      data: {
        grants: [grant("u1", given.row), grant("u2", other)],
        next_cursor: null,
        region: null,
      },
    });
    patch.mockImplementation(() =>
      given.answer ? Promise.reject(axiosError(given.answer)) : Promise.resolve({}),
    );
    const w = mount(McpConnectedApps, {
      props: { org: "acme", orgName: "Acme Prod" },
      global: { plugins: [i18n], stubs: rowStubs },
    });
    await flushPromises();
    expect(w.find(`[data-test="mcp-admin-${given.action}-u2-g1"]`).exists()).toBe(false);
    await w.get(`[data-test="mcp-admin-${given.action}-u1-g1"]`).trigger("click");
    expect(patch).not.toHaveBeenCalled();
    await w.get('[data-test-stub="confirm-ok"]').trigger("click");
    await flushPromises();

    expect(patch).toHaveBeenCalledWith("/api/acme/mcp_oauth/grants/u1/g1", {
      access: given.access,
    });
    const failed = w.find('[data-test="mcp-admin-revoke-failed"]');
    expect(failed.exists()).toBe(!!given.failure);
    if (given.failure) expect(failed.text()).toContain(given.failure);
  });

  it("an org switch drops a pending person revoke, so it never runs in the new org", async () => {
    const grant = { id: "g1", user_id: "u1", email: "ana@acme.example", name: "Ana" };
    get.mockResolvedValue({ data: { grants: [grant], next_cursor: null, region: null } });
    const w = mount(McpConnectedApps, {
      props: { org: "acme", orgName: "Acme Prod" },
      global: { plugins: [i18n], stubs: rowStubs },
    });
    await flushPromises();
    await w.get('[data-test="mcp-admin-revoke-person-u1-g1"]').trigger("click");
    expect(w.find('[data-test-stub="confirm-dialog"]').exists()).toBe(true);

    await w.setProps({ org: "lab", orgName: "Lab" });
    w.findComponent({ name: "ConfirmDialog" }).vm.$emit("update:ok");
    await flushPromises();

    expect(w.find('[data-test-stub="confirm-dialog"]').exists()).toBe(false);
    expect(del).not.toHaveBeenCalled();
  });
});
