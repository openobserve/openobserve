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

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Router } from "vue-router";

import i18n from "@/locales";
import { toast } from "@/lib/feedback/Toast/useToast";
import secrets from "@/services/secrets";
import { createTestQueryClient, withQueryClient } from "@/test/unit/helpers/queryClient";
import store from "@/test/unit/helpers/store";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import SecretBackendDrawer from "./SecretBackendDrawer.vue";
import SecretDeleteDialog from "./SecretDeleteDialog.vue";
import SecretDrawer from "./SecretDrawer.vue";
import SecretsPage from "./SecretsPage.vue";
import { backendItem, secretItem } from "./secretStore.fixtures";
import { makePaletteRouter } from "@/test/unit/helpers/paletteRouter";

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/services/secrets", () => ({
  default: {
    list: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    listBackends: vi.fn(),
    createBackend: vi.fn(),
    updateBackend: vi.fn(),
    removeBackend: vi.fn(),
    testBackend: vi.fn(),
  },
}));

const api = vi.mocked(secrets);
const failure = (status: number, data: unknown = {}) => ({ response: { status, data } });
const ok = <T>(data: T) => ({ data }) as never;

let client = createTestQueryClient();
// A page left mounted would react to a later test's org change after its DOM is gone.
let mounted: VueWrapper[] = [];

const q = <E extends HTMLElement = HTMLElement>(id: string) =>
  document.querySelector<E>(`[data-test="${id}"]`);
const text = (id: string) => q(id)?.textContent?.replace(/\s+/g, " ").trim() ?? "";

async function render(
  list: unknown = ok({ secrets: [secretItem()] }),
  backends: unknown = ok({ backends: [backendItem()] }),
  router?: Router,
) {
  if ((list as { response?: unknown }).response) api.list.mockRejectedValue(list);
  else api.list.mockResolvedValue(list as never);
  if ((backends as { response?: unknown }).response) api.listBackends.mockRejectedValue(backends);
  else api.listBackends.mockResolvedValue(backends as never);
  client = createTestQueryClient();
  const wrapper = mount(SecretsPage, {
    global: { plugins: [i18n, store, withQueryClient(client), ...(router ? [router] : [])] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

async function openDrawer(wrapper: VueWrapper, row: ReturnType<typeof secretItem> | null) {
  (wrapper.vm as any).openSecret(row);
  await flushPromises();
  return wrapper.findComponent(SecretDrawer).vm as any;
}

describe("SecretsPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The shared test store selects its meta org; these cases are an ordinary org's page.
    store.state.zoConfig.meta_org = "_meta";
  });
  afterEach(() => {
    mounted.forEach((w) => w.unmount());
    mounted = [];
    document.body.innerHTML = "";
  });

  describe("page states", () => {
    it("lists secrets with source and an add button", async () => {
      await render();
      expect(text("secrets-row-pagerduty_routing_key")).toBe("pagerduty_routing_key");
      expect(text("secrets-row-pagerduty_routing_key-source")).toBe("OpenObserve");
      expect(q("secrets-add-btn")).not.toBeNull();
    });

    it("puts each add button at the end of its table toolbar, not in the header", async () => {
      const wrapper = await render();
      const last = () =>
        q("o2-table-toolbar")?.querySelector(":scope > div:last-child > :last-child");
      expect(last()?.getAttribute("data-test")).toBe("secrets-add-btn");
      q("secrets-add-btn")!.click();
      await flushPromises();
      expect(wrapper.findComponent(SecretDrawer).exists()).toBe(true);
      (wrapper.vm as any).tab = "backends";
      await flushPromises();
      expect(last()?.getAttribute("data-test")).toBe("secret-backends-add-btn");
      expect(
        q("secrets-page-title")?.closest("header")?.querySelector('[data-test$="add-btn"]'),
      ).toBeNull();
    });

    it("replaces the whole page when the store is disabled", async () => {
      await render(failure(403, { code: "store_disabled", message: "" }));
      expect(q("secrets-store-disabled")).not.toBeNull();
      expect(q("secrets-tabs")).toBeNull();
      expect(q("secrets-add-btn")).toBeNull();
    });

    it("shows the empty state with no secrets", async () => {
      await render(ok({ secrets: [] }));
      expect(q("secrets-empty-state")).not.toBeNull();
      expect(q("secrets-empty-add")).not.toBeNull();
    });

    it("hides the toolbar add button when the list says the caller cannot create", async () => {
      await render(ok({ secrets: [secretItem()], can_create: false }));
      expect(q("secrets-row-pagerduty_routing_key")).not.toBeNull();
      expect(q("secrets-add-btn")).toBeNull();
    });

    it("hides the empty state's add card when the caller cannot create", async () => {
      await render(ok({ secrets: [], can_create: false }));
      expect(q("secrets-empty-state")).not.toBeNull();
      expect(q("secrets-empty-add")).toBeNull();
    });

    it("shows no add button while the list is still loading", async () => {
      api.list.mockReturnValue(new Promise(() => {}) as never);
      api.listBackends.mockResolvedValue(ok({ backends: [] }));
      client = createTestQueryClient();
      mounted.push(
        mount(SecretsPage, {
          global: { plugins: [i18n, store, withQueryClient(client)] },
          attachTo: document.body,
        }),
      );
      await flushPromises();
      expect(q("secrets-add-btn")).toBeNull();
    });

    it("hides Add backend and shows no-access when backends are refused", async () => {
      const wrapper = await render(undefined, failure(403, ""));
      (wrapper.vm as any).tab = "backends";
      await flushPromises();
      expect(q("secret-backends-add-btn")).toBeNull();
      expect(q("secret-backends-forbidden")).not.toBeNull();
    });

    it("drops cached rows once a refetch is refused", async () => {
      const wrapper = await render();
      api.list.mockRejectedValue(failure(403, ""));
      await (wrapper.vm as any).$.setupState.retrySecrets();
      await flushPromises();
      expect(q("secrets-row-pagerduty_routing_key")).toBeNull();
      expect(q("secrets-forbidden")).not.toBeNull();
    });

    it("lets both tables scroll sideways instead of clipping columns", async () => {
      const wrapper = await render();
      expect(wrapper.findComponent(OTable).props("horizontalScroll")).toBe(true);
      (wrapper.vm as any).tab = "backends";
      await flushPromises();
      expect(wrapper.findComponent(OTable).attributes("data-test")).toBe("secret-backends-table");
      expect(wrapper.findComponent(OTable).props("horizontalScroll")).toBe(true);
    });

    it("tests a backend from its row and reports the result", async () => {
      const wrapper = await render();
      api.testBackend.mockResolvedValue(ok({ ok: false, error_class: "denied" }));
      await (wrapper.vm as any).testFromRow(backendItem());
      expect(api.testBackend).toHaveBeenCalledWith(expect.any(String), "b1");
      expect(vi.mocked(toast).mock.calls[0][0]).toMatchObject({ variant: "error" });
    });
  });

  describe("list frame", () => {
    const two = () =>
      ok({
        secrets: [
          secretItem(),
          secretItem({
            id: "s2",
            name: "slack_token",
            description: "Chat alerts",
          }),
        ],
      });
    const search = async (wrapper: VueWrapper, value: string) => {
      wrapper.findComponent(OSearchInput).vm.$emit("update:modelValue", value);
      await flushPromises();
    };

    it("filters rows by search and clears back to the full list", async () => {
      const wrapper = await render(two());
      await search(wrapper, "SLACK");
      expect(q("secrets-row-pagerduty_routing_key")).toBeNull();
      expect(q("secrets-row-slack_token")).not.toBeNull();
      await search(wrapper, "chat");
      expect(q("secrets-row-slack_token")).not.toBeNull();
      await search(wrapper, "nothing-matches");
      expect(q("secrets-empty-add")).toBeNull();
      expect(text("secrets-empty-state")).toContain(i18n.global.t("emptyState.filtered.action"));
      wrapper.findComponent(OEmptyState).vm.$emit("action", "clear-filters");
      await flushPromises();
      expect(q("secrets-row-pagerduty_routing_key")).not.toBeNull();
      expect(q("secrets-row-slack_token")).not.toBeNull();
    });

    it("hides Used by, names the actions column and pages on the client", async () => {
      const wrapper = await render(two());
      const table = wrapper.findComponent(OTable);
      expect(table.props("pagination")).toBe("client");
      expect(table.props("sorting")).toBe("client");
      expect(table.props("persistColumns")).toBe(true);
      expect(table.props("tableId")).toBe("settings-secrets");
      expect(table.props("columnVisibility")).toEqual({ used_by: false });
      const headers = text("secrets-table");
      expect(headers).toContain(i18n.global.t("common.actions"));
      expect(headers).not.toContain(i18n.global.t("secrets.colUsedBy"));
    });

    it("shows edit and delete only where the row allows them", async () => {
      await render(
        ok({
          secrets: [
            secretItem(),
            secretItem({ id: "s2", name: "no_update", can_update: false }),
            secretItem({ id: "s3", name: "no_delete", can_delete: false }),
            secretItem({
              id: "s4",
              name: "old_server",
              can_update: undefined,
              can_delete: undefined,
            }),
          ],
        }),
      );
      const has = (id: string) => q(id) !== null || q(`${id}-menu`) !== null;
      expect(has("secrets-row-pagerduty_routing_key-edit")).toBe(true);
      expect(has("secrets-row-pagerduty_routing_key-delete")).toBe(true);
      expect(has("secrets-row-no_update-edit")).toBe(false);
      expect(has("secrets-row-no_update-delete")).toBe(true);
      expect(has("secrets-row-no_delete-edit")).toBe(true);
      expect(has("secrets-row-no_delete-delete")).toBe(false);
      expect(has("secrets-row-old_server-edit")).toBe(false);
      expect(has("secrets-row-old_server-delete")).toBe(false);
    });

    it("opens Edit from the name link", async () => {
      const wrapper = await render();
      q("secrets-row-pagerduty_routing_key")!.click();
      await flushPromises();
      expect(wrapper.findComponent(SecretDrawer).props("secret")).toMatchObject({ id: "s1" });
    });

    it("refreshes secrets and backends together", async () => {
      await render();
      expect(api.list).toHaveBeenCalledTimes(1);
      q("secrets-refresh-btn")!.click();
      await flushPromises();
      expect(api.list).toHaveBeenCalledTimes(2);
      expect(api.listBackends).toHaveBeenCalledTimes(2);
    });

    it("gives the external vaults tab the same frame", async () => {
      const wrapper = await render(
        undefined,
        ok({
          backends: [
            backendItem(),
            backendItem({ id: "b2", name: "gcp_main", provider: "gcp", config: {} }),
          ],
        }),
      );
      (wrapper.vm as any).tab = "backends";
      await flushPromises();
      expect(text("secret-backends-add-btn")).toBe(i18n.global.t("secrets.addBackend"));
      expect(wrapper.findComponent(OTable).props("tableId")).toBe("settings-secret-backends");
      await search(wrapper, "gcp secret");
      expect(q("secret-backends-row-prod_aws")).toBeNull();
      q("secret-backends-row-gcp_main")!.click();
      await flushPromises();
      expect(wrapper.findComponent(SecretBackendDrawer).props("backend")).toMatchObject({
        id: "b2",
      });
    });
  });

  describe("secret drawer", () => {
    it("offers show and hide only on a typed value", async () => {
      const s = secretItem();
      const wrapper = await render(ok({ secrets: [s] }));
      await openDrawer(wrapper, null);
      expect(q("secret-drawer-value-input-visibility")).not.toBeNull();
      (wrapper.vm as any).$.setupState.secretDrawer.mounted = false;
      await flushPromises();
      const drawer = await openDrawer(wrapper, s);
      expect(q("secret-drawer-value-input-visibility")).toBeNull();
      drawer.valueState = "replacing";
      await flushPromises();
      expect(q("secret-drawer-value-input-visibility")).not.toBeNull();
    });

    it("drops an open form with its typed value when the org changes", async () => {
      const wrapper = await render();
      const drawer = await openDrawer(wrapper, null);
      drawer.form.setFieldValue("value", "xoxb-1234");
      const org = store.state.selectedOrganization;
      store.state.selectedOrganization = { ...org, identifier: "other_org" };
      await flushPromises();
      expect((wrapper.vm as any).$.setupState.secretDrawer.mounted).toBe(false);
      store.state.selectedOrganization = org;
      await flushPromises();
      const reopened = await openDrawer(wrapper, null);
      expect(reopened.form.state.values.value ?? "").toBe("");
    });

    it("shows no field errors on a pristine form after a source switch", async () => {
      const wrapper = await render();
      const drawer = await openDrawer(wrapper, null);
      q("secret-drawer-source-pointer")!.click();
      await flushPromises();
      expect(drawer.form.state.values.source).toBe("pointer");
      drawer.form.setFieldValue("name", "a");
      await flushPromises();
      expect(drawer.form.state.values.name).toBe("A");
      drawer.form.setFieldValue("name", "");
      await flushPromises();
      const drawerText = document.getElementById("secret-drawer-form")?.textContent ?? "";
      expect(drawerText).not.toContain(i18n.global.t("common.nameRequired"));
      expect(drawerText).not.toContain(i18n.global.t("secrets.errors.backendRequired"));
      expect(drawerText).not.toContain(i18n.global.t("secrets.errors.locatorRequired"));
    });

    it("names the locator in its required error", async () => {
      const wrapper = await render();
      const drawer = await openDrawer(wrapper, null);
      q("secret-drawer-source-pointer")!.click();
      await flushPromises();
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(document.getElementById("secret-drawer-form")?.textContent).toContain(
        i18n.global.t("secrets.errors.locatorRequired"),
      );
    });

    it("shows the saved source as a disabled input on edit", async () => {
      const s = secretItem();
      const wrapper = await render(ok({ secrets: [s] }));
      await openDrawer(wrapper, s);
      const input = document.querySelector<HTMLInputElement>(
        '[data-test="secret-drawer-source"] input, input[data-test="secret-drawer-source"]',
      );
      expect(input?.disabled).toBe(true);
      expect(input?.value).toBe("OpenObserve");
    });

    it("creates a local secret with the value only in the request", async () => {
      const wrapper = await render();
      const drawer = await openDrawer(wrapper, null);
      api.create.mockResolvedValue(ok({}));
      drawer.form.setFieldValue("name", "slack_token");
      await flushPromises();
      expect(drawer.form.state.values.name).toBe("SLACK_TOKEN");
      drawer.form.setFieldValue("value", "xoxb-1234");
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(api.create).toHaveBeenCalledWith(expect.any(String), {
        name: "SLACK_TOKEN",
        description: "",
        local: { value: "xoxb-1234" },
      });
      expect(vi.mocked(toast).mock.calls[0][0]).toMatchObject({ variant: "success" });
      expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    });

    it("saves a value under 4 bytes and warns that it is not masked", async () => {
      const wrapper = await render();
      const drawer = await openDrawer(wrapper, null);
      api.create.mockResolvedValue(ok({}));
      drawer.form.setFieldValue("name", "pin");
      drawer.form.setFieldValue("value", "é1");
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(api.create).toHaveBeenCalledTimes(1);
      expect(vi.mocked(toast).mock.calls.map((c) => c[0])).toEqual([
        expect.objectContaining({ variant: "success" }),
        {
          variant: "warning",
          message: i18n.global.t("secrets.drawer.shortValueWarning", { name: "PIN" }),
        },
      ]);
    });

    it("does not warn for a 4-byte value", async () => {
      const wrapper = await render();
      const drawer = await openDrawer(wrapper, null);
      api.create.mockResolvedValue(ok({}));
      drawer.form.setFieldValue("name", "pin");
      drawer.form.setFieldValue("value", "é12");
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(vi.mocked(toast).mock.calls.map((c) => c[0].variant)).toEqual(["success"]);
    });

    it("blocks an external vault secret without backend-manage", async () => {
      const wrapper = await render(undefined, failure(403, ""));
      await openDrawer(wrapper, null);
      const item = q("secret-drawer-source-pointer");
      expect(item).not.toBeNull();
      expect(item!.hasAttribute("data-disabled") || item!.hasAttribute("disabled")).toBe(true);
      expect(document.body.textContent).toContain(
        i18n.global.t("secrets.drawer.sourceNoManageHelp"),
      );
    });

    it("edits only the changed keys and never pre-fills the value", async () => {
      const s = secretItem();
      const wrapper = await render(ok({ secrets: [s] }));
      const drawer = await openDrawer(wrapper, s);
      expect(drawer.form.state.values.value).toBeNull();
      api.update.mockResolvedValue(ok({}));
      drawer.form.setFieldValue("description", "Rotated");
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(api.update).toHaveBeenCalledWith(expect.any(String), "s1", {
        description: "Rotated",
      });
    });

    it("refuses an empty value after Replace instead of reporting it saved", async () => {
      const s = secretItem();
      const wrapper = await render(ok({ secrets: [s] }));
      const drawer = await openDrawer(wrapper, s);
      drawer.valueState = "replacing";
      await flushPromises();
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(api.update).not.toHaveBeenCalled();
      expect(toast).not.toHaveBeenCalled();
      expect(q("secret-drawer")).not.toBeNull();
    });

    it("keeps no value in the mutation cache after a failed save", async () => {
      const wrapper = await render();
      const drawer = await openDrawer(wrapper, null);
      api.create.mockRejectedValue(failure(500, ""));
      drawer.form.setFieldValue("name", "slack_token");
      drawer.form.setFieldValue("value", "xoxb-1234");
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(q("secret-drawer-error")).not.toBeNull();
      const held = client
        .getMutationCache()
        .getAll()
        .map((m) => m.state.variables);
      expect(JSON.stringify(held)).not.toContain("xoxb-1234");
      const observed = drawer.$.setupState.create.variables;
      expect(JSON.stringify(observed)).not.toContain("xoxb-1234");
    });

    it("shows a 403 on save as a banner, not a field error", async () => {
      const wrapper = await render();
      const drawer = await openDrawer(wrapper, null);
      api.create.mockRejectedValue(failure(403, ""));
      drawer.form.setFieldValue("name", "slack_token");
      drawer.form.setFieldValue("value", "xoxb-1234");
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(text("secret-drawer-error")).toContain(i18n.global.t("secrets.errors.forbiddenLead"));
    });

    it("opens a row without update rights read-only, with no Save", async () => {
      const s = secretItem({ can_update: false });
      const wrapper = await render(ok({ secrets: [s] }));
      await openDrawer(wrapper, s);
      expect(text("secret-drawer-readonly")).toContain(
        i18n.global.t("secrets.errors.forbiddenLead"),
      );
      expect(q("secret-drawer-save")).toBeNull();
      const description = document.querySelector<HTMLInputElement>(
        '[data-test="secret-drawer-description-input"] input, input[data-test="secret-drawer-description-input"]',
      );
      expect(description?.disabled).toBe(true);
      expect(q<HTMLButtonElement>("secret-drawer-value-input-replace")?.disabled).toBe(true);
      expect(text("secret-drawer-title")).toBe(i18n.global.t("secrets.drawer.viewTitle"));
    });

    it("locks an external vault row's fields for a backend manager without update rights", async () => {
      const s = secretItem({
        source: "pointer",
        backend_id: "b1",
        locator: "arn:aws:secretsmanager:us-east-1:1:secret:pd",
        has_value: false,
        can_update: false,
      });
      const wrapper = await render(ok({ secrets: [s] }));
      await openDrawer(wrapper, s);
      expect(q("secret-drawer-readonly")).not.toBeNull();
      expect(q("secret-drawer-save")).toBeNull();
      for (const id of [
        "secret-drawer-locator-input",
        "secret-drawer-version-input",
        "secret-drawer-json-key-input",
      ]) {
        const input = document.querySelector<HTMLInputElement>(
          `[data-test="${id}"] input, input[data-test="${id}"]`,
        );
        expect(input, id).not.toBeNull();
        expect(input?.disabled, id).toBe(true);
      }
      expect(text("secret-drawer-title")).toBe(i18n.global.t("secrets.drawer.viewTitle"));
    });

    it("keeps Save and editable fields when the row allows update", async () => {
      const s = secretItem({ can_update: true });
      const wrapper = await render(ok({ secrets: [s] }));
      await openDrawer(wrapper, s);
      expect(q("secret-drawer-readonly")).toBeNull();
      expect(q("secret-drawer-save")).not.toBeNull();
      expect(text("secret-drawer-title")).toBe(i18n.global.t("secrets.drawer.editTitle"));
      const description = document.querySelector<HTMLInputElement>(
        '[data-test="secret-drawer-description-input"] input, input[data-test="secret-drawer-description-input"]',
      );
      expect(description?.disabled).toBe(false);
    });

    it("puts a taken name on the name field", async () => {
      const wrapper = await render();
      const drawer = await openDrawer(wrapper, null);
      api.create.mockRejectedValue(failure(409, { code: "secret_name_taken", message: "" }));
      drawer.form.setFieldValue("name", "slack_token");
      drawer.form.setFieldValue("value", "xoxb-1234");
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(document.body.textContent).toContain(i18n.global.t("secrets.errors.nameTaken"));
    });
  });

  describe("backend drawer", () => {
    it("offers show and hide on a new credential", async () => {
      const wrapper = await render();
      (wrapper.vm as any).openBackend(null);
      await flushPromises();
      expect(q("backend-drawer-secret-access-key-input-visibility")).not.toBeNull();
    });

    it("replaces the whole AWS credential together", async () => {
      const b = backendItem();
      const wrapper = await render();
      (wrapper.vm as any).openBackend(b);
      await flushPromises();
      const drawer = wrapper.findComponent(SecretBackendDrawer).vm as any;
      api.updateBackend.mockResolvedValue(ok({}));
      drawer.credentialState = "replacing";
      drawer.form.setFieldValue("access_key_id", "AKIA1");
      drawer.form.setFieldValue("secret_access_key", "SECRET1");
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(api.updateBackend).toHaveBeenCalledWith(expect.any(String), "b1", {
        credential: { access_key_id: "AKIA1", secret_access_key: "SECRET1" },
      });
    });

    it("shows a provider refusal on save without the provider body", async () => {
      const wrapper = await render();
      (wrapper.vm as any).openBackend(null);
      await flushPromises();
      const drawer = wrapper.findComponent(SecretBackendDrawer).vm as any;
      api.createBackend.mockRejectedValue(
        failure(502, { code: "fetch_failed:denied", message: "AccessDenied: raw body" }),
      );
      drawer.form.setFieldValue("name", "prod");
      drawer.form.setFieldValue("region", "us-east-1");
      drawer.form.setFieldValue("access_key_id", "AK");
      drawer.form.setFieldValue("secret_access_key", "SK");
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(q("backend-drawer-error")).not.toBeNull();
      expect(text("backend-drawer-error")).not.toContain("raw body");
    });

    it("clears the save error when the provider changes", async () => {
      const wrapper = await render();
      (wrapper.vm as any).openBackend(null);
      await flushPromises();
      const drawer = wrapper.findComponent(SecretBackendDrawer).vm as any;
      api.createBackend.mockRejectedValue(failure(502, { code: "fetch_failed:denied" }));
      drawer.form.setFieldValue("name", "prod");
      drawer.form.setFieldValue("region", "us-east-1");
      drawer.form.setFieldValue("access_key_id", "AK");
      drawer.form.setFieldValue("secret_access_key", "SK");
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(q("backend-drawer-error")).not.toBeNull();
      drawer.form.setFieldValue("provider", "azure");
      await flushPromises();
      expect(q("backend-drawer-error")).toBeNull();
    });
  });

  describe("mapped AWS backend", () => {
    const ROLE = "arn:aws:iam::123456789012:role/o2-reader";
    const mapped = backendItem({
      id: "b9",
      name: "roles",
      auth_mode: "mapped",
      config: {},
      has_credential: false,
      external_id: "Ab12Cd34Ef56Gh78Ij90Kl12Mn34Op56",
      principal_arn: "arn:aws:iam::210987654321:role/openobserve-node",
    });

    it("flags a mapped backend without a role as a warning badge", async () => {
      const attached = backendItem({
        ...mapped,
        id: "b10",
        name: "attached",
        config: { region: "us-east-1", role_arn: ROLE },
      });
      const wrapper = await render(undefined, ok({ backends: [mapped, attached] }));
      (wrapper.vm as any).tab = "backends";
      await flushPromises();
      expect(text("secret-backends-row-roles-role-not-attached")).toBe(
        i18n.global.t("secrets.backends.roleNotAttached"),
      );
      expect(q("secret-backends-row-attached-role-not-attached")).toBeNull();
    });

    it("reopens a new mapped backend on its external ID and trust policy", async () => {
      const wrapper = await render();
      (wrapper.vm as any).openBackend(null);
      await flushPromises();
      const drawer = wrapper.findComponent(SecretBackendDrawer).vm as any;
      api.createBackend.mockResolvedValue(ok(mapped));
      drawer.form.setFieldValue("name", "roles");
      drawer.form.setFieldValue("auth_mode", "mapped");
      await flushPromises();
      expect(q("backend-drawer-credential")).toBeNull();
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(api.createBackend).toHaveBeenCalledWith(expect.any(String), {
        name: "roles",
        provider: "aws",
        auth_mode: "mapped",
        config: {},
        credential: {},
      });
      await flushPromises();
      expect(text("backend-drawer-external-id-value")).toContain(mapped.external_id);
      expect(text("backend-drawer-trust-policy")).toContain(mapped.principal_arn);
      expect(q("backend-drawer-test")).toBeNull();
    });

    it("attaches a role and shows a trust policy that ignores the external ID", async () => {
      const wrapper = await render();
      (wrapper.vm as any).openBackend(mapped);
      await flushPromises();
      const drawer = wrapper.findComponent(SecretBackendDrawer).vm as any;
      api.updateBackend.mockRejectedValue(
        failure(400, { code: "trust_policy_missing_external_id", message: "" }),
      );
      drawer.form.setFieldValue("region", "us-east-1");
      drawer.form.setFieldValue("role_arn", ROLE);
      await drawer.form.handleSubmit();
      await flushPromises();
      expect(api.updateBackend).toHaveBeenCalledWith(expect.any(String), "b9", {
        config: { region: "us-east-1", role_arn: ROLE },
      });
      expect(text("backend-drawer-error")).toContain(
        i18n.global.t("secrets.backends.fetch.trustPolicyMissingExternalId"),
      );
    });
  });

  describe("delete", () => {
    it("lists who still uses a secret after a 409", async () => {
      const s = secretItem();
      const wrapper = await render(ok({ secrets: [s] }));
      (wrapper.vm as any).$.setupState.deletingSecret = s;
      await flushPromises();
      api.remove.mockRejectedValue(
        failure(409, {
          code: "secret_in_use",
          message: "",
          used_by: { names: ["cpu_alert"], others: 2 },
        }),
      );
      await (wrapper.findComponent(SecretDeleteDialog).vm as any).confirm();
      await flushPromises();
      expect(text("secret-delete-used-by")).toBe("cpu_alert");
      expect(q("secret-delete-used-by-others")).not.toBeNull();
    });
  });

  describe("_meta organization", () => {
    beforeEach(() => {
      store.state.zoConfig.meta_org = store.state.selectedOrganization.identifier;
    });

    it("relabels the same page Platform secrets, with the env line to set", async () => {
      await render();
      expect(text("secrets-page-title")).toBe("Platform secrets");
      expect(text("secrets-tab-secrets")).toBe("Platform secrets");
      expect(document.body.textContent).toContain("ZO_SMTP_PASSWORD={{secrets.smtp_password}}");
      expect(q("secrets-tab-backends")).not.toBeNull();
    });

    it("closes the whole page on the list's 403", async () => {
      await render(failure(403, ""));
      expect(q("secrets-platform-forbidden")).not.toBeNull();
      expect(q("secrets-tabs")).toBeNull();
    });

    it("warns that env-var uses are not tracked before a delete", async () => {
      const s = secretItem();
      const wrapper = await render(ok({ secrets: [s] }));
      (wrapper.vm as any).$.setupState.deletingSecret = s;
      await flushPromises();
      expect(q("secret-delete-platform-note")).not.toBeNull();
    });
  });

  describe("Command K picks", () => {
    const ORG = "default";
    const vault = (provider: string, intent: string) => ({
      name: "secrets",
      query: {
        org_identifier: ORG,
        tab: "backends",
        action: "add",
        provider,
        palette_intent: intent,
      },
    });
    const open = async (
      query: Record<string, string> = { org_identifier: ORG },
      backends?: unknown,
    ) => {
      const router = makePaletteRouter("secrets");
      await router.push({ name: "secrets", query });
      const wrapper = await render(undefined, backends, router);
      return { router, wrapper };
    };

    it("opens on External vaults for a tab pick, and again after the user left the tab", async () => {
      const { router, wrapper } = await open();
      expect((wrapper.vm as any).tab).toBe("secrets");
      for (const intent of ["a", "b"]) {
        await router.push({
          name: "secrets",
          query: { org_identifier: ORG, tab: "backends", palette_intent: intent },
        });
        await flushPromises();
        expect((wrapper.vm as any).tab).toBe("backends");
        expect(router.currentRoute.value.query.palette_intent).toBeUndefined();
        (wrapper.vm as any).tab = "secrets";
        await flushPromises();
      }
    });

    it("opens the new vault drawer on the picked provider and drops the pick from the URL", async () => {
      const { router, wrapper } = await open();
      await router.push(vault("gcp", "a"));
      await flushPromises();
      expect((wrapper.vm as any).tab).toBe("backends");
      const drawer = wrapper.findComponent(SecretBackendDrawer).vm as any;
      expect(drawer.form.state.values.provider).toBe("gcp");
      const query = router.currentRoute.value.query;
      expect([query.action, query.provider, query.tab, query.palette_intent]).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    });

    it("opens the drawer when the page loads with the pick", async () => {
      const { wrapper } = await open(vault("azure", "a").query);
      expect(wrapper.findComponent(SecretBackendDrawer).exists()).toBe(true);
      expect(
        (wrapper.findComponent(SecretBackendDrawer).vm as any).form.state.values.provider,
      ).toBe("azure");
    });

    it("keeps a half-filled vault form when the same pick arrives again", async () => {
      const { router, wrapper } = await open();
      await router.push(vault("gcp", "a"));
      await flushPromises();
      const first = wrapper.findComponent(SecretBackendDrawer).vm as any;
      first.form.setFieldValue("name", "typed");
      await router.push(vault("gcp", "b"));
      await flushPromises();
      expect((wrapper.findComponent(SecretBackendDrawer).vm as any).form.state.values.name).toBe(
        "typed",
      );
    });

    it("opens no drawer when the account may not manage vaults", async () => {
      const { router, wrapper } = await open(undefined, failure(403, {}));
      await router.push(vault("aws", "a"));
      await flushPromises();
      expect(wrapper.findComponent(SecretBackendDrawer).exists()).toBe(false);
    });

    it("ignores a pick that carries the page to another one, and leaves that page's URL alone", async () => {
      const { router, wrapper } = await open();
      const query = { org_identifier: ORG, tab: "backends", action: "add", palette_intent: "a" };
      await router.push({ name: "elsewhere", query });
      await flushPromises();
      expect((wrapper.vm as any).tab).toBe("secrets");
      expect(wrapper.findComponent(SecretBackendDrawer).exists()).toBe(false);
      expect(router.currentRoute.value.query).toEqual(query);
    });

    describe("while the vaults are still loading", () => {
      const pending = async () => {
        const router = makePaletteRouter("secrets");
        await router.push({ name: "secrets", query: { org_identifier: ORG } });
        let release = () => {};
        const gate = new Promise((resolve) => {
          release = () => resolve(ok({ backends: [backendItem()] }));
        });
        const wrapper = await render(undefined, gate, router);
        await router.push(vault("gcp", "a"));
        await flushPromises();
        return { router, wrapper, release };
      };

      it("opens the drawer once they arrive, when the user stayed on the page", async () => {
        const { wrapper, release } = await pending();
        expect(wrapper.findComponent(SecretBackendDrawer).exists()).toBe(false);
        release();
        await flushPromises();
        expect(wrapper.findComponent(SecretBackendDrawer).exists()).toBe(true);
      });

      it("keeps the drawer closed when the user left the page meanwhile", async () => {
        const { router, wrapper, release } = await pending();
        await router.push({ name: "elsewhere" });
        release();
        await flushPromises();
        expect(wrapper.findComponent(SecretBackendDrawer).exists()).toBe(false);
      });

      it("keeps the drawer closed when the organization changed meanwhile", async () => {
        const { wrapper, release } = await pending();
        const org = store.state.selectedOrganization;
        store.state.selectedOrganization = { ...org, identifier: "other_org" };
        try {
          await flushPromises();
          release();
          await flushPromises();
          expect(wrapper.findComponent(SecretBackendDrawer).exists()).toBe(false);
        } finally {
          store.state.selectedOrganization = org;
        }
      });
    });

    describe("a New secret pick", () => {
      const newSecret = (intent: string) => ({
        name: "secrets",
        query: { org_identifier: ORG, tab: "secrets", action: "add", palette_intent: intent },
      });

      it("opens the empty secret drawer on the Secrets tab and drops the pick from the URL", async () => {
        const { router, wrapper } = await open();
        (wrapper.vm as any).tab = "backends";
        await router.push(newSecret("a"));
        await flushPromises();
        expect((wrapper.vm as any).tab).toBe("secrets");
        expect(wrapper.findComponent(SecretDrawer).props("secret")).toBeNull();
        const query = router.currentRoute.value.query;
        expect([query.action, query.tab, query.palette_intent]).toEqual([
          undefined,
          undefined,
          undefined,
        ]);
      });

      it("opens the drawer when the page loads with the pick", async () => {
        const { wrapper } = await open(newSecret("a").query);
        expect(wrapper.findComponent(SecretDrawer).exists()).toBe(true);
      });

      it("keeps a half-filled secret form when the same pick arrives again", async () => {
        const { router, wrapper } = await open();
        await router.push(newSecret("a"));
        await flushPromises();
        const first = wrapper.findComponent(SecretDrawer).vm as any;
        first.form.setFieldValue("name", "TYPED");
        await router.push(newSecret("b"));
        await flushPromises();
        expect((wrapper.findComponent(SecretDrawer).vm as any).form.state.values.name).toBe(
          "TYPED",
        );
      });

      it("opens no drawer when the list answers 403", async () => {
        const router = makePaletteRouter("secrets");
        await router.push({ name: "secrets", query: { org_identifier: ORG } });
        const wrapper = await render(failure(403, {}), undefined, router);
        await router.push(newSecret("a"));
        await flushPromises();
        expect(wrapper.findComponent(SecretDrawer).exists()).toBe(false);
      });

      it("opens the drawer once the list arrives, when the user stayed on the page", async () => {
        const router = makePaletteRouter("secrets");
        await router.push({ name: "secrets", query: { org_identifier: ORG } });
        let release = () => {};
        const list = new Promise((resolve) => {
          release = () => resolve(ok({ secrets: [secretItem()] }));
        });
        const wrapper = await render(list, undefined, router);
        await router.push(newSecret("a"));
        await flushPromises();
        expect(wrapper.findComponent(SecretDrawer).exists()).toBe(false);
        release();
        await flushPromises();
        expect(wrapper.findComponent(SecretDrawer).exists()).toBe(true);
      });
    });

    it("opens the new vault drawer on its default provider when the pick names none", async () => {
      const { router, wrapper } = await open();
      await router.push({
        name: "secrets",
        query: { org_identifier: ORG, tab: "backends", action: "add", palette_intent: "a" },
      });
      await flushPromises();
      expect((wrapper.vm as any).tab).toBe("backends");
      expect(wrapper.findComponent(SecretBackendDrawer).exists()).toBe(true);
    });

    it("ignores a pick that carries no tab or action", async () => {
      const { router, wrapper } = await open();
      await router.push({ name: "secrets", query: { org_identifier: ORG, palette_intent: "a" } });
      await flushPromises();
      expect((wrapper.vm as any).tab).toBe("secrets");
      expect(wrapper.findComponent(SecretBackendDrawer).exists()).toBe(false);
    });
  });
});
